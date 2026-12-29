import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promises as fs } from 'node:fs';
import { createApp } from '../app/server/app.mjs';
import { runSubagent } from '../app/server/subagent.mjs';
import {
  approvalSummary,
  executeTool,
  planToolExecution,
  WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
  WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
} from '../app/server/tools.mjs';
import {
  buildSshSftpArgs,
  executeSshScanFiles,
  normalizeSshScanArgs,
  resolveSshExecutable,
} from '../app/server/ssh-scan.mjs';

const SSH_FXP_INIT = 1;
const SSH_FXP_VERSION = 2;
const SSH_FXP_CLOSE = 4;
const SSH_FXP_LSTAT = 7;
const SSH_FXP_OPENDIR = 11;
const SSH_FXP_READDIR = 12;
const SSH_FXP_REALPATH = 16;
const SSH_FXP_STAT = 17;
const SSH_FXP_STATUS = 101;
const SSH_FXP_HANDLE = 102;
const SSH_FXP_NAME = 104;
const SSH_FXP_ATTRS = 105;

const SSH_FX_OK = 0;
const SSH_FX_EOF = 1;
const SSH_FX_NO_SUCH_FILE = 2;
const SSH_FX_PERMISSION_DENIED = 3;

const ATTR_SIZE = 0x01;
const ATTR_PERMS = 0x04;
const ATTR_ACMODTIME = 0x08;

function u32(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function u64(n) {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64BE(BigInt(n), 0);
  return b;
}

function wireStr(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return Buffer.concat([u32(buf.length), buf]);
}

function packet(type, ...parts) {
  const body = parts.length ? Buffer.concat(parts) : Buffer.alloc(0);
  const head = Buffer.allocUnsafe(5);
  head.writeUInt32BE(1 + body.length, 0);
  head.writeUInt8(type, 4);
  return Buffer.concat([head, body]);
}

function encodeAttrs(node, { omitPermissions = false } = {}) {
  let flags = 0;
  const parts = [];
  if (Number.isFinite(node.size)) {
    flags |= ATTR_SIZE;
    parts.push(u64(node.size));
  }
  if (!omitPermissions && Number.isInteger(node.mode)) {
    flags |= ATTR_PERMS;
    parts.push(u32(node.mode));
  }
  if (Number.isFinite(node.mtimeSec)) {
    flags |= ATTR_ACMODTIME;
    parts.push(u32(node.mtimeSec), u32(node.mtimeSec));
  }
  return Buffer.concat([u32(flags), ...parts]);
}

function createMockSftpRunner(tree, {
  home = '/home/user',
  fragmentBytes = 0,
  batchSize = 2,
  delayOnPathMs = {},
  omitReaddirPermsFor = new Set(),
  hangOnInit = false,
} = {}) {
  const calls = [];
  const receivedOpcodes = [];
  const openHandles = new Map();
  let nextHandleId = 1;

  function resolveVirtualPath(raw) {
    let p = raw;
    if (!p || p === '.') p = home;
    else if (!p.startsWith('/')) p = `${home.replace(/\/+$/, '')}/${p}`;
    const segments = [];
    for (const seg of p.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') segments.pop();
      else segments.push(seg);
    }
    return `/${segments.join('/')}`;
  }

  function sendChunks(stream, buf) {
    if (!fragmentBytes || buf.length <= fragmentBytes) {
      stream.write(buf);
      return;
    }
    for (let i = 0; i < buf.length; i += fragmentBytes) {
      stream.write(buf.subarray(i, i + fragmentBytes));
    }
  }

  const run = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.pid = 88888;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let killed = false;
    const finish = (code = 0) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', code, null);
      child.emit('close', code, null);
    };
    child.kill = () => {
      killed = true;
      finish(0);
    };

    let rx = Buffer.alloc(0);
    const handlePacket = async pkt => {
      const type = pkt[0];
      receivedOpcodes.push(type);
      if (type === SSH_FXP_INIT) {
        if (hangOnInit) return;
        sendChunks(child.stdout, packet(SSH_FXP_VERSION, u32(3)));
        return;
      }
      let offset = 1;
      const readU32 = () => { const v = pkt.readUInt32BE(offset); offset += 4; return v; };
      const readStr = () => { const len = readU32(); const s = pkt.toString('utf8', offset, offset + len); offset += len; return s; };
      const readBuf = () => { const len = readU32(); const b = Buffer.from(pkt.subarray(offset, offset + len)); offset += len; return b; };

      const id = readU32();
      const sendStatus = (code, msg = '') => {
        if (!killed) sendChunks(child.stdout, packet(SSH_FXP_STATUS, u32(id), u32(code), wireStr(msg), wireStr('en')));
      };

      if (type === SSH_FXP_REALPATH) {
        const requested = readStr();
        const canonical = resolveVirtualPath(requested);
        const node = tree[canonical];
        if (!node) { sendStatus(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        sendChunks(child.stdout, packet(
          SSH_FXP_NAME,
          u32(id),
          u32(1),
          wireStr(canonical),
          wireStr(canonical),
          encodeAttrs(node),
        ));
        return;
      }

      if (type === SSH_FXP_STAT || type === SSH_FXP_LSTAT) {
        const target = resolveVirtualPath(readStr());
        const node = tree[target];
        if (!node) { sendStatus(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        if (node.denyStat) { sendStatus(SSH_FX_PERMISSION_DENIED, 'Permission denied'); return; }
        const effective = type === SSH_FXP_STAT && node.symlinkTarget && tree[node.symlinkTarget]
          ? tree[node.symlinkTarget]
          : node;
        sendChunks(child.stdout, packet(SSH_FXP_ATTRS, u32(id), encodeAttrs(effective)));
        return;
      }

      if (type === SSH_FXP_OPENDIR) {
        const target = resolveVirtualPath(readStr());
        const delay = delayOnPathMs[target] ?? 0;
        if (delay > 0) await new Promise(r => setTimeout(r, delay));
        if (killed) return;
        const node = tree[target];
        if (!node) { sendStatus(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        if (node.denyOpen) { sendStatus(SSH_FX_PERMISSION_DENIED, 'Permission denied'); return; }
        if (node.type !== 'dir') { sendStatus(4, 'Not a directory'); return; }
        const handleBuf = Buffer.from(`h${nextHandleId++}`, 'ascii');
        const entries = [
          { name: '.', node },
          { name: '..', node },
          ...(node.children || []).map(name => {
            const childPath = target === '/' ? `/${name}` : `${target}/${name}`;
            return { name, childPath, node: tree[childPath] };
          }),
        ];
        openHandles.set(handleBuf.toString('hex'), { entries, cursor: 0 });
        sendChunks(child.stdout, packet(SSH_FXP_HANDLE, u32(id), wireStr(handleBuf)));
        return;
      }

      if (type === SSH_FXP_READDIR) {
        const handleBuf = readBuf();
        const state = openHandles.get(handleBuf.toString('hex'));
        if (!state) { sendStatus(4, 'Bad handle'); return; }
        if (state.cursor >= state.entries.length) {
          sendStatus(SSH_FX_EOF, 'EOF');
          return;
        }
        const slice = state.entries.slice(state.cursor, state.cursor + batchSize);
        state.cursor += slice.length;
        const parts = [u32(id), u32(slice.length)];
        for (const item of slice) {
          const omit = item.childPath && omitReaddirPermsFor.has(item.childPath);
          const longname = omit ? '' : `${item.node.type === 'dir' ? 'd' : item.node.type === 'symlink' ? 'l' : '-'}rwxr-xr-x 1 root root ${item.node.size ?? 0} Dec 19 12:00 ${item.name}`;
          parts.push(wireStr(item.name), wireStr(longname), encodeAttrs(item.node, { omitPermissions: omit }));
        }
        sendChunks(child.stdout, packet(SSH_FXP_NAME, ...parts));
        return;
      }

      if (type === SSH_FXP_CLOSE) {
        const handleBuf = readBuf();
        openHandles.delete(handleBuf.toString('hex'));
        sendStatus(SSH_FX_OK, 'OK');
        return;
      }

      sendStatus(8, `Unexpected opcode ${type}`);
    };

    child.stdin.on('data', chunk => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 4) {
        const len = rx.readUInt32BE(0);
        if (rx.length < 4 + len) break;
        const pkt = rx.subarray(4, 4 + len);
        rx = rx.subarray(4 + len);
        void handlePacket(pkt);
      }
    });
    child.stdin.once('end', () => finish(0));
    return child;
  };

  return { calls, receivedOpcodes, openHandles, run };
}

function fakeFailingSpawn({ exitCode = 255, stdout = '', stderr = '', error = null } = {}) {
  const calls = [];
  const run = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.pid = 77777;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.exitCode = exitCode; };
    queueMicrotask(() => {
      if (error) {
        child.emit('error', error);
        return;
      }
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      child.stdout.end();
      child.stderr.end();
      child.exitCode = exitCode;
      child.emit('exit', exitCode, null);
      child.emit('close', exitCode, null);
    });
    return child;
  };
  return { calls, run };
}

async function withTempEnv(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-ssh-scan-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  await Promise.all([dataDir, workspace, outside].map(dir => fs.mkdir(dir, { recursive: true })));
  try {
    await fn({ root, dataDir, workspace, outside });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function makeServer(handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
      });
    });
  });
}

function sseReply(res, packets) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  for (const packet of packets) res.write(`data: ${JSON.stringify(packet)}\n\n`);
  res.end('data: [DONE]\n\n');
}

test('normalizeSshScanArgs and buildSshSftpArgs validate strictly and build safe read-only SFTP args', async () => {
  await withTempEnv(async ({ workspace, outside }) => {
    const keyFile = path.join(outside, 'id_ed25519');
    const dir = path.join(outside, 'dir');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(keyFile, 'PRIVATE KEY', 'utf8');

    for (const bad of [
      { host: '-oProxyCommand=calc' },
      { host: 'example.com:22' },
      { host: 'bad host' },
      { host: 'user@example.com' },
      { host: 'example.com', user: '-bad' },
      { host: 'example.com', user: 'root@evil' },
      { host: 'example.com', port: 0 },
      { host: 'example.com', port: 65536 },
      { host: 'example.com', remotePath: '~otheruser/docs' },
      { host: 'example.com', remotePath: '/data\nrm -rf /' },
      { host: 'example.com', modifiedAfter: '2026-12-20', modifiedBefore: '2026-12-01' },
      { host: 'example.com', sortBy: 'owner' },
      { host: 'example.com', sortOrder: 'up' },
      { host: 'example.com', maxDepth: -1 },
      { host: 'example.com', maxResults: 0 },
    ]) {
      assert.throws(() => normalizeSshScanArgs(bad), err => err.status === 400, JSON.stringify(bad));
    }

    // Valid host formats: IPv6, bracketed IPv6, ~/.ssh/config alias with underscore, Windows drive path.
    const v6 = normalizeSshScanArgs({ host: '[::1]', user: 'ubuntu', port: 2222 });
    assert.equal(v6.host, '::1');
    assert.equal(v6.displayHost, '[::1]');
    assert.equal(v6.remotePath, '.');

    const alias = normalizeSshScanArgs({ host: 'my_cloud_nas', remotePath: 'D:\\Cloud\\Docs' });
    assert.equal(alias.host, 'my_cloud_nas');
    assert.equal(alias.remotePath, '/D:/Cloud/Docs');

    const cliArgs = buildSshSftpArgs(v6, keyFile);
    assert.ok(cliArgs.includes('-T'));
    assert.ok(cliArgs.includes('-s'));
    assert.ok(cliArgs.includes('BatchMode=yes'));
    assert.ok(cliArgs.includes('StrictHostKeyChecking=yes'));
    assert.ok(cliArgs.includes('ForwardAgent=no'));
    assert.ok(cliArgs.includes('ForwardX11=no'));
    assert.ok(cliArgs.includes('ClearAllForwardings=yes'));
    assert.ok(cliArgs.includes('PermitLocalCommand=no'));
    assert.ok(cliArgs.includes('RequestTTY=no'));
    assert.ok(cliArgs.includes('Tunnel=no'));
    assert.equal(cliArgs[cliArgs.indexOf('-p') + 1], '2222');
    assert.equal(cliArgs[cliArgs.indexOf('-l') + 1], 'ubuntu');
    assert.equal(cliArgs[cliArgs.indexOf('-i') + 1], keyFile);
    assert.deepEqual(cliArgs.slice(-3), ['--', '::1', 'sftp']);

    // Approval matrix under workspaceEditOnly=true: ask & smart ask; full auto-approves.
    for (const approvalMode of ['ask', 'smart', 'full']) {
      const plan = await planToolExecution('ssh_scan_files', {
        host: '10.0.0.5', user: 'deploy', port: 2222, remotePath: '/data/cloud', identityFile: keyFile, extensions: ['pdf'],
      }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(plan.requiresApproval, approvalMode !== 'full');
      assert.equal(plan.access.allowIdentityExternal, true);
      const summary = approvalSummary('ssh_scan_files', {
        host: '10.0.0.5', user: 'deploy', port: 2222, remotePath: '/data/cloud', identityFile: keyFile, extensions: ['pdf'],
      }, plan);
      assert.match(summary, /SSH\/SFTP 只读扫描/);
      assert.match(summary, /deploy@10\.0\.0\.5/);
      assert.match(summary, /BatchMode=yes/);
      assert.match(summary, /StrictHostKeyChecking=yes/);
    }

    // Rejects directory as identityFile.
    await assert.rejects(
      () => planToolExecution('ssh_scan_files', { host: '10.0.0.5', identityFile: dir }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
      err => err.status === 400,
    );

    // executeTool validates arguments and enforces regular-file check on identityFile under workspaceEditOnly.
    await assert.rejects(
      () => executeTool('ssh_scan_files', { host: '-oProxyCommand=calc' }, { workspace, workspaceEditOnly: true }),
      err => err.status === 400,
    );
    await assert.rejects(
      () => executeTool('ssh_scan_files', { host: '10.0.0.5', identityFile: dir }, { workspace, workspaceEditOnly: true, access: { allowIdentityExternal: true } }),
      err => err.status === 400,
    );
    const resolvedBin = await resolveSshExecutable();
    assert.ok(typeof resolvedBin === 'string' && resolvedBin.length > 0);
  });
});

test('executeSshScanFiles scans recursively over binary SFTP v3, handles fragmentation, filters, sorts before truncation, and skips symlinks', async () => {
  await withTempEnv(async ({ workspace }) => {
    const tOld = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
    const tMid = Math.floor(Date.parse('2026-12-05T10:00:00Z') / 1000);
    const tNew = Math.floor(Date.parse('2026-12-19T12:00:00Z') / 1000);
    const tRoot = Math.floor(Date.parse('2026-12-15T06:00:00Z') / 1000);

    const tree = {
      '/home/user': { type: 'dir', mode: 0o040755, mtimeSec: tRoot, children: ['cloud'] },
      '/home/user/cloud': {
        type: 'dir', mode: 0o040755, mtimeSec: tRoot,
        children: ['2026', 'archive', 'restricted', 'sym-loop', '说明文档.txt'],
      },
      '/home/user/cloud/2026': {
        type: 'dir', mode: 0o040755, mtimeSec: tNew,
        children: ['财务报表.xlsx', '最新合同.pdf'],
      },
      '/home/user/cloud/archive': {
        type: 'dir', mode: 0o040755, mtimeSec: tOld,
        children: ['old.pdf'],
      },
      '/home/user/cloud/restricted': {
        type: 'dir', mode: 0o040700, mtimeSec: tOld, denyOpen: true, children: [],
      },
      '/home/user/cloud/sym-loop': {
        type: 'symlink', mode: 0o120777, mtimeSec: tOld, symlinkTarget: '/home/user/cloud',
      },
      '/home/user/cloud/说明文档.txt': { type: 'file', mode: 0o100644, size: 120, mtimeSec: tRoot },
      '/home/user/cloud/2026/财务报表.xlsx': { type: 'file', mode: 0o100644, size: 5000, mtimeSec: tMid },
      '/home/user/cloud/2026/最新合同.pdf': { type: 'file', mode: 0o100644, size: 2500, mtimeSec: tNew },
      '/home/user/cloud/archive/old.pdf': { type: 'file', mode: 0o100644, size: 800, mtimeSec: tOld },
    };

    // Exercise 7-byte stream fragmentation + fallback LSTAT when READDIR omits permissions.
    const mock = createMockSftpRunner(tree, {
      fragmentBytes: 7,
      batchSize: 2,
      omitReaddirPermsFor: new Set(['/home/user/cloud/2026/最新合同.pdf']),
    });

    // 1. Default sort by modified desc with maxResults=1 MUST return the truly newest file even with ~/cloud expansion.
    const newest = await executeSshScanFiles({
      host: '10.0.0.5', user: 'deploy', remotePath: '~/cloud', maxResults: 1,
    }, { workspace, run: mock.run, executable: 'ssh.exe' });

    assert.equal(newest.protocol, 'sftp');
    assert.equal(newest.remotePath, '/home/user/cloud');
    assert.equal(newest.totalMatched, 4);
    assert.equal(newest.returned, 1);
    assert.equal(newest.truncated, true);
    assert.equal(newest.skippedSymlinks, 1);
    assert.equal(newest.errorCount, 1);
    assert.equal(newest.errors[0].path, 'restricted');
    assert.equal(newest.errors[0].reason, '无权限访问');
    assert.equal(newest.entries[0].name, '最新合同.pdf');
    assert.equal(newest.entries[0].relativePath, '2026/最新合同.pdf');
    assert.equal(newest.entries[0].remotePath, '/home/user/cloud/2026/最新合同.pdf');
    assert.equal(newest.entries[0].size, 2500);
    assert.equal(newest.entries[0].modifiedAt, '2026-12-19T12:00:00.000Z');
    assert.match(newest.entries[0].modifiedLocal, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(newest.timeZone, /^UTC[+-]\d{2}:\d{2}$/);
    assert.equal(mock.calls[0].opts.shell, false);
    assert.equal(mock.openHandles.size, 0, 'all SFTP directory handles must be closed');
    // Confirm strictly read-only opcodes only.
    const allowedOpcodes = new Set([SSH_FXP_INIT, SSH_FXP_REALPATH, SSH_FXP_STAT, SSH_FXP_LSTAT, SSH_FXP_OPENDIR, SSH_FXP_READDIR, SSH_FXP_CLOSE]);
    assert.ok(mock.receivedOpcodes.every(op => allowedOpcodes.has(op)));

    // 2. Extension + time window + size sort filter.
    const filtered = await executeSshScanFiles({
      host: '10.0.0.5',
      user: 'deploy',
      remotePath: '/home/user/cloud',
      extensions: ['.PDF', 'xlsx'],
      modifiedAfter: '2026-12-01T00:00:00Z',
      modifiedBefore: '2026-12-20T00:00:00Z',
      sortBy: 'size',
      sortOrder: 'desc',
    }, { workspace, run: createMockSftpRunner(tree).run, executable: 'ssh.exe' });
    assert.deepEqual(filtered.entries.map(e => e.name), ['财务报表.xlsx', '最新合同.pdf']);

    // 3. Relative path substring filter ('2026/') and maxDepth=0 with includeDirectories=true.
    const bySub = await executeSshScanFiles({
      host: '10.0.0.5', remotePath: '/home/user/cloud', nameContains: '2026/',
    }, { workspace, run: createMockSftpRunner(tree).run, executable: 'ssh.exe' });
    assert.deepEqual(bySub.entries.map(e => e.name).sort(), ['最新合同.pdf', '财务报表.xlsx']);

    const shallow = await executeSshScanFiles({
      host: '10.0.0.5', remotePath: '/home/user/cloud', maxDepth: 0, includeDirectories: true, sortBy: 'name',
    }, { workspace, run: createMockSftpRunner(tree).run, executable: 'ssh.exe' });
    assert.ok(shallow.entries.some(e => e.name === '说明文档.txt' && e.type === 'file'));
    assert.ok(shallow.entries.some(e => e.name === '2026' && e.type === 'directory'));
    assert.ok(!shallow.entries.some(e => e.name === '最新合同.pdf'));
    assert.equal(shallow.skippedSymlinks, 1);

    // 4. maxVisited caps traversal and flags truncated + visitLimitReached.
    const capped = await executeSshScanFiles({
      host: '10.0.0.5', remotePath: '/home/user/cloud', maxVisited: 2, includeDirectories: true,
    }, { workspace, run: createMockSftpRunner(tree).run, executable: 'ssh.exe' });
    assert.equal(capped.visited, 2);
    assert.equal(capped.visitLimitReached, true);
    assert.equal(capped.truncated, true);
  });
});

test('executeSshScanFiles maps OpenSSH failures, protocol errors, root errors, and mid-scan timeouts cleanly', async () => {
  await withTempEnv(async ({ workspace }) => {
    // OpenSSH stderr error mappings.
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '/data' }, {
        workspace,
        run: fakeFailingSpawn({ exitCode: 255, stderr: 'Host key verification failed.\n' }).run,
        executable: 'ssh.exe',
      }),
      err => err.status === 502 && /StrictHostKeyChecking=yes/.test(err.message),
    );
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '/data' }, {
        workspace,
        run: fakeFailingSpawn({ exitCode: 255, stderr: 'deploy@10.0.0.5: Permission denied (publickey,password).\n' }).run,
        executable: 'ssh.exe',
      }),
      err => err.status === 502 && /SSH 认证被拒绝/.test(err.message),
    );
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '/data' }, {
        workspace,
        run: fakeFailingSpawn({ exitCode: 255, stderr: 'subsystem request failed on channel 0\n' }).run,
        executable: 'ssh.exe',
      }),
      err => err.status === 502 && /SFTP 子系统/.test(err.message),
    );
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '/data' }, {
        workspace,
        run: fakeFailingSpawn({ error: Object.assign(new Error('not found'), { code: 'ENOENT' }) }).run,
        executable: 'missing-ssh',
      }),
      err => err.status === 501 && /未找到 ssh/.test(err.message),
    );
    // Remote shell startup script printing text to stdout before SFTP handshake.
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '/data' }, {
        workspace,
        run: fakeFailingSpawn({ exitCode: 0, stdout: 'Welcome to Ubuntu 24.04 LTS!\n' }).run,
        executable: 'ssh.exe',
      }),
      err => err.status === 502 && /非 SFTP 文本输出/.test(err.message),
    );

    // Root path missing (404) & root path is regular file (400).
    const t = Math.floor(Date.parse('2026-12-19T12:00:00Z') / 1000);
    const simpleTree = {
      '/home/user': { type: 'dir', mode: 0o040755, mtimeSec: t, children: ['only-file.txt', 'slow-sub'] },
      '/home/user/only-file.txt': { type: 'file', mode: 0o100644, size: 10, mtimeSec: t },
      '/home/user/slow-sub': { type: 'dir', mode: 0o040755, mtimeSec: t, children: ['late.pdf'] },
      '/home/user/slow-sub/late.pdf': { type: 'file', mode: 0o100644, size: 99, mtimeSec: t },
    };
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '/missing' }, {
        workspace, run: createMockSftpRunner(simpleTree).run, executable: 'ssh.exe',
      }),
      err => err.status === 404 && /不存在/.test(err.message),
    );
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '/home/user/only-file.txt' }, {
        workspace, run: createMockSftpRunner(simpleTree).run, executable: 'ssh.exe',
      }),
      err => err.status === 400 && /不是文件夹/.test(err.message),
    );

    // Connect/init timeout throws 504.
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '.', timeoutMs: 1000 }, {
        workspace,
        run: createMockSftpRunner(simpleTree, { hangOnInit: true }).run,
        executable: 'ssh.exe',
      }),
      err => err.status === 504 && /超时/.test(err.message),
    );

    // Mid-BFS timeout returns partial results with timedOut: true.
    const partial = await executeSshScanFiles({ host: '10.0.0.5', remotePath: '.', timeoutMs: 1000 }, {
      workspace,
      run: createMockSftpRunner(simpleTree, { delayOnPathMs: { '/home/user/slow-sub': 2500 } }).run,
      executable: 'ssh.exe',
    });
    assert.equal(partial.timedOut, true);
    assert.deepEqual(partial.entries.map(e => e.name), ['only-file.txt']);

    // AbortSignal cancels cleanly.
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      () => executeSshScanFiles({ host: '10.0.0.5', remotePath: '.', timeoutMs: 5000 }, {
        workspace,
        signal: controller.signal,
        run: createMockSftpRunner(simpleTree, { hangOnInit: true }).run,
        executable: 'ssh.exe',
      }),
      err => err.name === 'AbortError',
    );
  });
});

test('createApp and subagent expose ssh_scan_files under workspaceEditOnly and chat mode while preserving edit locks', async () => {
  await withTempEnv(async ({ dataDir, workspace }) => {
    const providerRequests = [];
    const providerServer = await makeServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      providerRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      sseReply(res, [{ choices: [{ delta: { content: '已确认可用 ssh_scan_files。' }, finish_reason: 'stop' }] }]);
    });

    const app = await createApp({ dataDir, defaultWorkspace: workspace, seedExternalSkills: false });
    const s = http.createServer(app);
    await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${s.address().port}`;
    try {
      const headers = { 'Content-Type': 'application/json' };
      const putRes = await fetch(`${origin}/api/settings`, {
        method: 'PUT', headers,
        body: JSON.stringify({
          protocol: 'chat',
          baseUrl: `${providerServer.baseUrl}/v1`,
          apiKey: 'mock-key',
          chatModel: 'mock-chat',
          agentModel: 'mock-agent',
          approvalMode: 'full',
          workspaceEditOnly: true,
          computerUseEnabled: true,
          workspace,
        }),
      });
      assert.equal(putRes.status, 200);
      const session = await (await fetch(`${origin}/api/sessions`, { method: 'POST', headers, body: '{}' })).json();

      // Agent mode under workspaceEditOnly=true.
      const agentRes = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
        method: 'POST', headers,
        body: JSON.stringify({ mode: 'agent', text: '扫描云盘现有文件清单' }),
      });
      assert.equal(agentRes.status, 200);
      await agentRes.text();

      const req0 = providerRequests[0];
      const agentTools = req0.tools.map(t => t.function.name);
      assert.ok(agentTools.includes('ssh_scan_files'));
      assert.ok(agentTools.includes('scan_files'));
      assert.ok(agentTools.includes('scp_upload'));
      assert.ok(!agentTools.includes('run_command'));
      assert.ok(!agentTools.includes('computer_act'));
      assert.match(req0.messages[0].content, /ssh_scan_files/);
      assert.match(req0.messages[0].content, /远程目录扫描/);

      const sshScanSchema = req0.tools.find(t => t.function.name === 'ssh_scan_files').function;
      const scpSchema = req0.tools.find(t => t.function.name === 'scp_upload').function;
      assert.match(sshScanSchema.description, /仅在工作区编辑文件/);
      assert.match(scpSchema.description, /ssh_scan_files/);

      // Chat mode also offers read-only ssh_scan_files without mutating transfer tools.
      const chatRes = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
        method: 'POST', headers,
        body: JSON.stringify({ mode: 'chat', text: '查看云盘目录' }),
      });
      await chatRes.text();
      const chatReq = providerRequests.at(-1);
      const chatTools = chatReq.tools.map(t => t.function.name);
      assert.ok(chatTools.includes('ssh_scan_files'));
      assert.ok(chatTools.includes('scan_files'));
      assert.ok(!chatTools.includes('scp_upload'));
      assert.match(chatReq.messages[0].content, /ssh_scan_files/);

      // Subagent system prompt under workspaceEditOnly=true also advertises ssh_scan_files.
      const subRequests = [];
      const subServer = await makeServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        subRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        sseReply(res, [{ choices: [{ delta: { content: 'sub ok' }, finish_reason: 'stop' }] }]);
      });
      try {
        await runSubagent({
          prompt: 'check remote files',
          label: 'ssh scan subagent',
          settings: {
            protocol: 'chat', baseUrl: `${subServer.baseUrl}/v1`, apiKey: 'mock', proxyMode: 'direct',
            approvalMode: 'full', workspaceEditOnly: true, maxToolRounds: 2,
          },
          model: 'mock-agent',
          workspace: session.workspace,
          tools: req0.tools,
          signal: new AbortController().signal,
        });
        assert.match(subRequests[0].messages[0].content, /ssh_scan_files/);
      } finally {
        await subServer.close();
      }

      // Edit-only locks remain intact.
      await assert.rejects(
        () => planToolExecution('run_command', { command: 'ls' }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
      );
      await assert.rejects(
        () => planToolExecution('computer_act', { action: 'click', x: 1, y: 1 }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
      );
    } finally {
      await app.locals.harness.close();
      await new Promise(r => { s.closeAllConnections?.(); s.close(r); });
      await providerServer.close();
    }
  });
});
