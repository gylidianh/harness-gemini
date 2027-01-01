import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promises as fs } from 'node:fs';
import { createApp } from '../app/server/app.mjs';
import { FileChangeStore } from '../app/server/file-changes.mjs';
import { runSubagent } from '../app/server/subagent.mjs';
import {
  approvalSummary,
  executeTool,
  planToolExecution,
  WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
  WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
  WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR,
  WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR,
} from '../app/server/tools.mjs';
import {
  assertRemoteHostNotLocal,
  buildSshCloudSftpArgs,
  buildSshRunCommandArgs,
  executeSshDownload,
  executeSshManageFiles,
  executeSshRunCommand,
  isLoopbackOrLocalIp,
  normalizeSshDownloadArgs,
  normalizeSshManageArgs,
  normalizeSshRunCommandArgs,
  planSshManageFiles,
  planSshRunCommand,
} from '../app/server/ssh-cloud.mjs';
import { executeScpUpload, planScpUpload } from '../app/server/transfer-tools.mjs';

const SSH_FXP_INIT = 1;
const SSH_FXP_VERSION = 2;
const SSH_FXP_OPEN = 3;
const SSH_FXP_CLOSE = 4;
const SSH_FXP_READ = 5;
const SSH_FXP_WRITE = 6;
const SSH_FXP_LSTAT = 7;
const SSH_FXP_FSTAT = 8;
const SSH_FXP_OPENDIR = 11;
const SSH_FXP_READDIR = 12;
const SSH_FXP_REMOVE = 13;
const SSH_FXP_MKDIR = 14;
const SSH_FXP_RMDIR = 15;
const SSH_FXP_REALPATH = 16;
const SSH_FXP_STAT = 17;
const SSH_FXP_RENAME = 18;
const SSH_FXP_STATUS = 101;
const SSH_FXP_HANDLE = 102;
const SSH_FXP_DATA = 103;
const SSH_FXP_NAME = 104;
const SSH_FXP_ATTRS = 105;
const SSH_FXP_EXTENDED = 200;

const SSH_FX_OK = 0;
const SSH_FX_EOF = 1;
const SSH_FX_NO_SUCH_FILE = 2;
const SSH_FX_FAILURE = 4;

const SSH_FXF_CREAT = 0x08;
const SSH_FXF_TRUNC = 0x10;
const SSH_FXF_EXCL = 0x20;

const ATTR_SIZE = 0x01;
const ATTR_PERMS = 0x04;
const ATTR_ACMODTIME = 0x08;

function u32(n) { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function u64(n) { const b = Buffer.allocUnsafe(8); b.writeBigUInt64BE(BigInt(n), 0); return b; }
function wireStr(v) {
  const buf = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
  return Buffer.concat([u32(buf.length), buf]);
}
function packet(type, ...parts) {
  const body = parts.length ? Buffer.concat(parts) : Buffer.alloc(0);
  const head = Buffer.allocUnsafe(5);
  head.writeUInt32BE(1 + body.length, 0);
  head.writeUInt8(type, 4);
  return Buffer.concat([head, body]);
}
function encodeAttrs(node) {
  let flags = 0;
  const parts = [];
  const size = node.type === 'file' ? (node.data?.length ?? 0) : 0;
  flags |= ATTR_SIZE;
  parts.push(u64(size));
  flags |= ATTR_PERMS;
  parts.push(u32(node.mode ?? (node.type === 'dir' ? 0o040755 : node.type === 'symlink' ? 0o120777 : 0o100644)));
  flags |= ATTR_ACMODTIME;
  const mtime = node.mtimeSec ?? Math.floor(Date.parse('2026-12-20T12:00:00Z') / 1000);
  parts.push(u32(mtime), u32(mtime));
  return Buffer.concat([u32(flags), ...parts]);
}

function normPath(raw, home = '/home/user') {
  let p = raw;
  if (!p || p === '.') p = home;
  else if (!p.startsWith('/')) p = `${home.replace(/\/+$/, '')}/${p}`;
  const segs = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') segs.pop();
    else segs.push(s);
  }
  return `/${segs.join('/')}`;
}

function parentOf(p) {
  if (p === '/') return '/';
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx);
}

function createFullMockSftpServer(initialNodes, {
  home = '/home/user',
  advertisePosixRename = true,
  fragmentBytes = 19,
} = {}) {
  const fsMap = new Map();
  for (const [k, v] of Object.entries(initialNodes)) {
    fsMap.set(k, {
      ...v,
      ...(v.data !== undefined ? { data: Buffer.isBuffer(v.data) ? Buffer.from(v.data) : Buffer.from(v.data, 'utf8') } : {}),
    });
  }
  const calls = [];
  const posixRenameCalls = [];

  const childrenOf = dirPath => {
    const prefix = dirPath === '/' ? '/' : `${dirPath}/`;
    const names = [];
    for (const key of fsMap.keys()) {
      if (key === dirPath || !key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest.includes('/')) names.push(rest);
    }
    return names.sort();
  };

  const run = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.pid = 66666;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const handles = new Map();
    let nextH = 1;
    const finish = (code = 0) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', code, null);
      child.emit('close', code, null);
    };
    child.kill = () => finish(0);

    const send = buf => {
      if (!fragmentBytes || buf.length <= fragmentBytes) { child.stdout.write(buf); return; }
      for (let i = 0; i < buf.length; i += fragmentBytes) child.stdout.write(buf.subarray(i, i + fragmentBytes));
    };

    let rx = Buffer.alloc(0);
    const onPacket = pkt => {
      const type = pkt[0];
      if (type === SSH_FXP_INIT) {
        const parts = [u32(3)];
        if (advertisePosixRename) parts.push(wireStr('posix-rename@openssh.com'), wireStr('1'));
        send(packet(SSH_FXP_VERSION, ...parts));
        return;
      }
      let off = 1;
      const r32 = () => { const v = pkt.readUInt32BE(off); off += 4; return v; };
      const r64 = () => { const v = Number(pkt.readBigUInt64BE(off)); off += 8; return v; };
      const rStr = () => { const l = r32(); const s = pkt.toString('utf8', off, off + l); off += l; return s; };
      const rBuf = () => { const l = r32(); const b = Buffer.from(pkt.subarray(off, off + l)); off += l; return b; };
      const id = r32();
      const status = (code, msg = '') => send(packet(SSH_FXP_STATUS, u32(id), u32(code), wireStr(msg), wireStr('en')));

      if (type === SSH_FXP_REALPATH) {
        const target = normPath(rStr(), home);
        const node = fsMap.get(target);
        if (!node) { status(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        send(packet(SSH_FXP_NAME, u32(id), u32(1), wireStr(target), wireStr(target), encodeAttrs(node)));
        return;
      }
      if (type === SSH_FXP_STAT || type === SSH_FXP_LSTAT) {
        const target = normPath(rStr(), home);
        let node = fsMap.get(target);
        if (!node) { status(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        if (type === SSH_FXP_STAT && node.type === 'symlink' && node.target) node = fsMap.get(node.target) ?? node;
        send(packet(SSH_FXP_ATTRS, u32(id), encodeAttrs(node)));
        return;
      }
      if (type === SSH_FXP_FSTAT) {
        const h = handles.get(rBuf().toString('hex'));
        if (!h) { status(SSH_FX_FAILURE, 'Bad handle'); return; }
        const node = fsMap.get(h.path);
        if (!node) { status(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        send(packet(SSH_FXP_ATTRS, u32(id), encodeAttrs(node)));
        return;
      }
      if (type === SSH_FXP_OPEN) {
        const target = normPath(rStr(), home);
        const pflags = r32();
        const existing = fsMap.get(target);
        const parent = fsMap.get(parentOf(target));
        if (!existing) {
          if (!(pflags & SSH_FXF_CREAT)) { status(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
          if (!parent || parent.type !== 'dir') { status(SSH_FX_NO_SUCH_FILE, 'Parent missing'); return; }
          fsMap.set(target, { type: 'file', data: Buffer.alloc(0) });
        } else {
          if ((pflags & SSH_FXF_CREAT) && (pflags & SSH_FXF_EXCL)) { status(SSH_FX_FAILURE, 'Exists'); return; }
          if (existing.type === 'dir') { status(SSH_FX_FAILURE, 'Is a directory'); return; }
          if (pflags & SSH_FXF_TRUNC) existing.data = Buffer.alloc(0);
        }
        const hb = Buffer.from(`f${nextH++}`, 'ascii');
        handles.set(hb.toString('hex'), { kind: 'file', path: target });
        send(packet(SSH_FXP_HANDLE, u32(id), wireStr(hb)));
        return;
      }
      if (type === SSH_FXP_READ) {
        const h = handles.get(rBuf().toString('hex'));
        const offset = r64();
        const len = r32();
        if (!h || h.kind !== 'file') { status(SSH_FX_FAILURE, 'Bad handle'); return; }
        const node = fsMap.get(h.path);
        if (!node || offset >= node.data.length) { status(SSH_FX_EOF, 'EOF'); return; }
        const slice = node.data.subarray(offset, Math.min(node.data.length, offset + len));
        send(packet(SSH_FXP_DATA, u32(id), wireStr(slice)));
        return;
      }
      if (type === SSH_FXP_WRITE) {
        const h = handles.get(rBuf().toString('hex'));
        const offset = r64();
        const data = rBuf();
        if (!h || h.kind !== 'file') { status(SSH_FX_FAILURE, 'Bad handle'); return; }
        const node = fsMap.get(h.path);
        const needed = offset + data.length;
        if (needed > node.data.length) {
          const grown = Buffer.alloc(needed);
          node.data.copy(grown);
          node.data = grown;
        }
        data.copy(node.data, offset);
        status(SSH_FX_OK);
        return;
      }
      if (type === SSH_FXP_MKDIR) {
        const target = normPath(rStr(), home);
        if (fsMap.has(target)) { status(SSH_FX_FAILURE, 'Already exists'); return; }
        const parent = fsMap.get(parentOf(target));
        if (!parent || parent.type !== 'dir') { status(SSH_FX_NO_SUCH_FILE, 'Parent missing'); return; }
        fsMap.set(target, { type: 'dir' });
        status(SSH_FX_OK);
        return;
      }
      if (type === SSH_FXP_OPENDIR) {
        const target = normPath(rStr(), home);
        const node = fsMap.get(target);
        if (!node) { status(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        if (node.type !== 'dir') { status(SSH_FX_FAILURE, 'Not a dir'); return; }
        const names = ['.', '..', ...childrenOf(target)];
        const hb = Buffer.from(`d${nextH++}`, 'ascii');
        handles.set(hb.toString('hex'), { kind: 'dir', path: target, names, cursor: 0 });
        send(packet(SSH_FXP_HANDLE, u32(id), wireStr(hb)));
        return;
      }
      if (type === SSH_FXP_READDIR) {
        const h = handles.get(rBuf().toString('hex'));
        if (!h || h.kind !== 'dir') { status(SSH_FX_FAILURE, 'Bad handle'); return; }
        if (h.cursor >= h.names.length) { status(SSH_FX_EOF, 'EOF'); return; }
        const slice = h.names.slice(h.cursor, h.cursor + 2);
        h.cursor += slice.length;
        const parts = [u32(id), u32(slice.length)];
        for (const name of slice) {
          const childNode = name === '.' || name === '..' ? fsMap.get(h.path) : fsMap.get(h.path === '/' ? `/${name}` : `${h.path}/${name}`);
          parts.push(wireStr(name), wireStr(`- ${name}`), encodeAttrs(childNode));
        }
        send(packet(SSH_FXP_NAME, ...parts));
        return;
      }
      if (type === SSH_FXP_REMOVE) {
        const target = normPath(rStr(), home);
        const node = fsMap.get(target);
        if (!node) { status(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        if (node.type === 'dir') { status(SSH_FX_FAILURE, 'Is a dir'); return; }
        fsMap.delete(target);
        status(SSH_FX_OK);
        return;
      }
      if (type === SSH_FXP_RMDIR) {
        const target = normPath(rStr(), home);
        const node = fsMap.get(target);
        if (!node) { status(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        if (node.type !== 'dir' || childrenOf(target).length > 0) { status(SSH_FX_FAILURE, 'Dir not empty'); return; }
        fsMap.delete(target);
        status(SSH_FX_OK);
        return;
      }
      if (type === SSH_FXP_RENAME || type === SSH_FXP_EXTENDED) {
        let isPosix = false;
        if (type === SSH_FXP_EXTENDED) {
          const ext = rStr();
          if (ext !== 'posix-rename@openssh.com') { status(8, 'Unsupported ext'); return; }
          isPosix = true;
        }
        const from = normPath(rStr(), home);
        const to = normPath(rStr(), home);
        if (isPosix) posixRenameCalls.push({ from, to });
        const srcNode = fsMap.get(from);
        if (!srcNode) { status(SSH_FX_NO_SUCH_FILE, 'No such file'); return; }
        if (fsMap.has(to) && !isPosix) { status(SSH_FX_FAILURE, 'Target exists'); return; }
        if (srcNode.type === 'dir') {
          const prefix = `${from}/`;
          const moving = [...fsMap.entries()].filter(([k]) => k === from || k.startsWith(prefix));
          for (const [k] of moving) fsMap.delete(k);
          for (const [k, v] of moving) fsMap.set(k === from ? to : `${to}${k.slice(from.length)}`, v);
        } else {
          fsMap.delete(from);
          fsMap.set(to, srcNode);
        }
        status(SSH_FX_OK);
        return;
      }
      if (type === SSH_FXP_CLOSE) {
        handles.delete(rBuf().toString('hex'));
        status(SSH_FX_OK);
        return;
      }
      status(8, `Unknown opcode ${type}`);
    };

    child.stdin.on('data', chunk => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 4) {
        const len = rx.readUInt32BE(0);
        if (rx.length < 4 + len) break;
        const pkt = rx.subarray(4, 4 + len);
        rx = rx.subarray(4 + len);
        onPacket(pkt);
      }
    });
    child.stdin.once('end', () => finish(0));
    return child;
  };

  return { fsMap, calls, posixRenameCalls, run };
}

function fakeCommandSpawn({ exitCode = 0, stdout = '', stderr = '', error = null, delayMs = 0 } = {}) {
  const calls = [];
  const run = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.pid = 55555;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let done = false;
    const finish = (code, sig = null) => {
      if (done) return;
      done = true;
      child.exitCode = code;
      child.signalCode = sig;
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', code, sig);
      child.emit('close', code, sig);
    };
    child.kill = () => finish(null, 'SIGTERM');
    const fire = () => {
      if (done) return;
      if (error) { child.emit('error', error); return; }
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      finish(exitCode, null);
    };
    if (delayMs > 0) setTimeout(fire, delayMs).unref?.();
    else queueMicrotask(fire);
    return child;
  };
  return { calls, run };
}

async function withTempEnv(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-ssh-cloud-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  const siblingPrefix = path.join(root, 'workspace-evil');
  await Promise.all([dataDir, workspace, outside, siblingPrefix].map(d => fs.mkdir(d, { recursive: true })));
  try {
    await fn({ root, dataDir, workspace, outside, siblingPrefix });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function tryLink(target, linkPath, type = 'dir') {
  try {
    await fs.symlink(target, linkPath, process.platform === 'win32' && type === 'dir' ? 'junction' : type);
    return true;
  } catch {
    return false;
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
  for (const p of packets) res.write(`data: ${JSON.stringify(p)}\n\n`);
  res.end('data: [DONE]\n\n');
}

test('assertRemoteHostNotLocal blocks loopback, local interface IPs, DNS-to-loopback, and ssh-config loopback under workspaceEditOnly', async () => {
  await withTempEnv(async ({ workspace }) => {
    const sampleFile = path.join(workspace, 'a.txt');
    await fs.writeFile(sampleFile, 'hi', 'utf8');

    const fakeInterfaces = () => ({
      eth0: [{ address: '192.168.1.50', family: 'IPv4' }],
      lo: [{ address: '127.0.0.1', family: 'IPv4' }, { address: '::1', family: 'IPv6' }],
    });
    const guardOpts = {
      localInterfaces: fakeInterfaces,
      localHostname: () => 'my-workstation',
      lookup: async host => {
        if (host === 'local-dns.example') return [{ address: '127.0.0.1', family: 4 }];
        if (host === 'self-lan.example') return [{ address: '192.168.1.50', family: 4 }];
        return [{ address: '203.0.113.10', family: 4 }];
      },
      resolveConfigHost: async host => (host === 'alias_to_self' ? '127.0.0.1' : host),
    };

    assert.equal(isLoopbackOrLocalIp('::ffff:7f00:1'), true);
    assert.equal(isLoopbackOrLocalIp('127.42.0.9'), true);
    assert.equal(isLoopbackOrLocalIp('0.0.0.0'), true);
    assert.equal(isLoopbackOrLocalIp('192.168.1.50', new Set(['192.168.1.50'])), true);
    assert.equal(isLoopbackOrLocalIp('10.0.0.5', new Set(['192.168.1.50'])), false);

    for (const blocked of [
      'localhost',
      'sub.localhost',
      '127.0.0.1',
      '127.99.0.1',
      '::1',
      '[::1]',
      '0.0.0.0',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      'my-workstation',
      '192.168.1.50',
      'local-dns.example',
      'self-lan.example',
      'alias_to_self',
    ]) {
      await assert.rejects(
        () => assertRemoteHostNotLocal(blocked, { workspaceEditOnly: true, ...guardOpts }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR,
        `expected ${blocked} to be blocked`,
      );
    }

    // Real remote cloud / NAS hosts pass cleanly.
    for (const allowed of ['10.0.0.5', '192.168.1.200', 'cloud.example.com']) {
      await assertRemoteHostNotLocal(allowed, { workspaceEditOnly: true, ...guardOpts });
    }

    // Loopback is allowed when workspaceEditOnly=false.
    await assertRemoteHostNotLocal('127.0.0.1', { workspaceEditOnly: false, ...guardOpts });

    // Enforced by plan & execute on ssh_run_command, mutating ssh_manage_files, and scp_upload.
    await assert.rejects(
      () => planSshRunCommand({ host: '127.0.0.1', command: 'whoami' }, { workspace, approvalMode: 'full', workspaceEditOnly: true, hostGuardOptions: guardOpts }),
      err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR,
    );
    await assert.rejects(
      () => planSshManageFiles({ action: 'delete', host: 'localhost', remotePath: '/tmp/x' }, { workspace, approvalMode: 'full', workspaceEditOnly: true, hostGuardOptions: guardOpts }),
      err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR,
    );
    await assert.rejects(
      () => planScpUpload({ source: sampleFile, host: '127.0.0.1', remotePath: '/tmp/x' }, { workspace, approvalMode: 'full', workspaceEditOnly: true, hostGuardOptions: guardOpts }),
      err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR,
    );
    await assert.rejects(
      () => executeScpUpload({ source: sampleFile, host: '127.0.0.1', remotePath: '/tmp/x' }, { workspace, workspaceEditOnly: true, run: fakeCommandSpawn().run, executable: 'scp.exe', hostGuardOptions: guardOpts }),
      err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR,
    );
  });
});

test('ssh_manage_files performs full SFTP v3 mkdir, write_file, read_file, rename, and delete safely', async () => {
  await withTempEnv(async ({ workspace }) => {
    const mock = createFullMockSftpServer({
      '/': { type: 'dir' },
      '/home': { type: 'dir' },
      '/home/user': { type: 'dir' },
      '/home/user/cloud': { type: 'dir' },
      '/home/user/cloud/existing.txt': { type: 'file', data: 'old-text' },
      '/home/user/cloud/bin.dat': { type: 'file', data: Buffer.from([0x89, 0x50, 0x00, 0x01]) },
      '/home/user/cloud/target.txt': { type: 'file', data: 'keep-target' },
      '/home/user/cloud/link.txt': { type: 'symlink', target: '/home/user/cloud/target.txt' },
    });

    // Validation checks.
    assert.throws(() => normalizeSshManageArgs({ action: 'chmod', host: '10.0.0.5', remotePath: '/a' }), err => err.status === 400);
    assert.throws(() => normalizeSshManageArgs({ action: 'rename', host: '10.0.0.5', remotePath: '/a' }), err => err.status === 400);
    assert.throws(() => normalizeSshManageArgs({ action: 'write_file', host: '10.0.0.5', remotePath: '/a' }), err => err.status === 400);

    // 1. mkdir recursive + idempotent.
    const mk = await executeSshManageFiles({
      action: 'mkdir', host: '10.0.0.5', user: 'user', remotePath: '~/cloud/2027/q1',
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(mk.created, true);
    assert.deepEqual(mk.createdDirectories, ['/home/user/cloud/2027', '/home/user/cloud/2027/q1']);
    const mkAgain = await executeSshManageFiles({
      action: 'mkdir', host: '10.0.0.5', remotePath: '~/cloud/2027/q1',
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(mkAgain.alreadyExists, true);

    // 2. write_file multi-chunk (>32 KiB) with auto mkdirParents + overwrite protection.
    const bigChinese = '云端文件测试内容—'.repeat(2000); // > 50 KB UTF-8
    const written = await executeSshManageFiles({
      action: 'write_file', host: '10.0.0.5', remotePath: '~/cloud/2027/new-sub/报告.md', content: bigChinese,
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(written.written, true);
    assert.equal(written.bytes, Buffer.byteLength(bigChinese, 'utf8'));

    await assert.rejects(
      () => executeSshManageFiles({
        action: 'write_file', host: '10.0.0.5', remotePath: '~/cloud/2027/new-sub/报告.md', content: 'x', overwrite: false,
      }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' }),
      err => err.status === 409,
    );

    // 3. read_file full + UTF-8 boundary-safe pagination + binary rejection.
    const readFull = await executeSshManageFiles({
      action: 'read_file', host: '10.0.0.5', remotePath: '~/cloud/2027/new-sub/报告.md',
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(readFull.content, bigChinese);
    assert.equal(readFull.truncated, false);
    assert.match(readFull.modifiedLocal, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    const part1 = await executeSshManageFiles({
      action: 'read_file', host: '10.0.0.5', remotePath: '~/cloud/2027/new-sub/报告.md', offset: 0, limit: 10,
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(part1.truncated, true);
    assert.ok(part1.bytesRead <= 10 && part1.bytesRead >= 9);
    const part2 = await executeSshManageFiles({
      action: 'read_file', host: '10.0.0.5', remotePath: '~/cloud/2027/new-sub/报告.md', offset: part1.nextOffset, limit: 10,
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(bigChinese.startsWith(part1.content + part2.content), true);

    await assert.rejects(
      () => executeSshManageFiles({
        action: 'read_file', host: '10.0.0.5', remotePath: '~/cloud/bin.dat',
      }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' }),
      err => err.status === 415 && /ssh_download/.test(err.message),
    );

    // 4. rename: conflict without overwrite, posix-rename with overwrite, fallback remove+rename without extension.
    await assert.rejects(
      () => executeSshManageFiles({
        action: 'rename', host: '10.0.0.5', remotePath: '~/cloud/2027/new-sub/报告.md', destinationPath: '~/cloud/existing.txt',
      }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' }),
      err => err.status === 409,
    );
    const renamed = await executeSshManageFiles({
      action: 'rename', host: '10.0.0.5', remotePath: '~/cloud/2027/new-sub/报告.md', destinationPath: '~/cloud/existing.txt', overwrite: true,
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(renamed.renamed, true);
    assert.equal(mock.posixRenameCalls.length, 1);
    assert.equal(mock.fsMap.get('/home/user/cloud/existing.txt').data.toString('utf8'), bigChinese);

    const noExtMock = createFullMockSftpServer({
      '/': { type: 'dir' },
      '/data': { type: 'dir' },
      '/data/a.txt': { type: 'file', data: 'NEW' },
      '/data/b.txt': { type: 'file', data: 'OLD' },
    }, { advertisePosixRename: false });
    await executeSshManageFiles({
      action: 'rename', host: '10.0.0.5', remotePath: '/data/a.txt', destinationPath: '/data/b.txt', overwrite: true,
    }, { workspace, workspaceEditOnly: true, run: noExtMock.run, executable: 'ssh.exe' });
    assert.equal(noExtMock.fsMap.get('/data/b.txt').data.toString('utf8'), 'NEW');
    assert.equal(noExtMock.fsMap.has('/data/a.txt'), false);

    // 5. delete: symlink deletes link without touching target; non-empty dir requires recursive: true; refuses root/home.
    const delLink = await executeSshManageFiles({
      action: 'delete', host: '10.0.0.5', remotePath: '~/cloud/link.txt',
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(delLink.deleted, true);
    assert.equal(delLink.kind, 'symlink');
    assert.equal(mock.fsMap.has('/home/user/cloud/target.txt'), true, 'deleting symlink must not delete target');

    await assert.rejects(
      () => executeSshManageFiles({ action: 'delete', host: '10.0.0.5', remotePath: '~/cloud/2027' }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' }),
      err => err.status === 409 && /recursive/.test(err.message),
    );
    const delDir = await executeSshManageFiles({
      action: 'delete', host: '10.0.0.5', remotePath: '~/cloud/2027', recursive: true,
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(delDir.deleted, true);
    assert.equal(delDir.directoriesDeleted, 3);
    assert.equal(mock.fsMap.has('/home/user/cloud/2027'), false);

    for (const protectedPath of ['/', '~', '.']) {
      await assert.rejects(
        () => executeSshManageFiles({ action: 'delete', host: '10.0.0.5', remotePath: protectedPath, recursive: true }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' }),
        err => err.status === 400,
      );
    }
  });
});

test('ssh_download downloads cloud files and folders strictly into local workspace when workspaceEditOnly is enabled', async () => {
  await withTempEnv(async ({ dataDir, workspace, outside, siblingPrefix }) => {
    const binPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x11, 0x22]);
    const mock = createFullMockSftpServer({
      '/': { type: 'dir' },
      '/cloud': { type: 'dir' },
      '/cloud/single.bin': { type: 'file', data: binPayload },
      '/cloud/folder': { type: 'dir' },
      '/cloud/folder/a.txt': { type: 'file', data: '来自云端' },
      '/cloud/folder/sub': { type: 'dir' },
      '/cloud/folder/sub/b.bin': { type: 'file', data: binPayload },
      '/cloud/folder/sym': { type: 'symlink', target: '/cloud/single.bin' },
    });

    const escapeLink = path.join(workspace, 'escape');
    const hasEscapeLink = await tryLink(outside, escapeLink, 'dir');

    // Local destination outside workspace MUST fail in ALL approval modes when workspaceEditOnly=true.
    for (const badDest of [
      '../outside/dl.bin',
      path.join(outside, 'dl.bin'),
      path.join(siblingPrefix, 'dl.bin'),
      ...(hasEscapeLink ? [path.join('escape', 'dl.bin')] : []),
    ]) {
      await assert.rejects(
        () => planToolExecution('ssh_download', { host: '10.0.0.5', remotePath: '/cloud/single.bin', destination: badDest }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR,
      );
      await assert.rejects(
        () => executeSshDownload({ host: '10.0.0.5', remotePath: '/cloud/single.bin', destination: badDest }, {
          workspace, workspaceEditOnly: true, access: { allowExternal: true, workspaceEditOnly: true }, run: mock.run, executable: 'ssh.exe',
        }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR,
      );
    }

    // Approval matrix: ask/smart require approval; full auto-approves inside workspace.
    for (const approvalMode of ['ask', 'smart', 'full']) {
      const plan = await planToolExecution('ssh_download', { host: '10.0.0.5', remotePath: '/cloud/single.bin', destination: 'downloads/single.bin' }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(plan.requiresApproval, approvalMode !== 'full');
      assert.equal(plan.access.allowExternal, false);
    }

    // Single file download records fileChanges and supports revert.
    const fileChanges = new FileChangeStore({ dataDir });
    const sessionId = '77777777-7777-4777-8777-777777777777';
    const turnId = '88888888-8888-4888-8888-888888888888';
    const recorder = fileChanges.recorder(sessionId, { turnId, userText: 'ssh download' });
    const single = await executeSshDownload({
      host: '10.0.0.5', remotePath: '/cloud/single.bin', destination: 'downloads/single.bin',
    }, { workspace, workspaceEditOnly: true, fileChanges: recorder, run: mock.run, executable: 'ssh.exe' });
    assert.equal(single.downloaded, true);
    assert.deepEqual(await fs.readFile(path.join(workspace, 'downloads/single.bin')), binPayload);

    // Default overwrite=false rejects 409.
    await assert.rejects(
      () => executeSshDownload({ host: '10.0.0.5', remotePath: '/cloud/single.bin', destination: 'downloads/single.bin' }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' }),
      err => err.status === 409,
    );

    // Revert downloaded file cleanly.
    const reverted = await fileChanges.apply(sessionId, turnId, { action: 'revert', allowedRoot: workspace });
    assert.deepEqual(reverted.done, ['downloads/single.bin']);
    await assert.rejects(() => fs.stat(path.join(workspace, 'downloads/single.bin')));

    // Recursive directory download skips symlinks.
    const dirRes = await executeSshDownload({
      host: '10.0.0.5', remotePath: '/cloud/folder', destination: 'downloads/cloud-folder',
    }, { workspace, workspaceEditOnly: true, run: mock.run, executable: 'ssh.exe' });
    assert.equal(dirRes.downloaded, true);
    assert.equal(dirRes.kind, 'directory');
    assert.equal(dirRes.files, 2);
    assert.deepEqual(dirRes.skippedSymlinks, ['sym']);
    assert.equal(await fs.readFile(path.join(workspace, 'downloads/cloud-folder/a.txt'), 'utf8'), '来自云端');
    assert.deepEqual(await fs.readFile(path.join(workspace, 'downloads/cloud-folder/sub/b.bin')), binPayload);
  });
});

test('ssh_run_command builds hardened SSH args without local shell, captures remote output, and enforces approval rules', async () => {
  await withTempEnv(async ({ workspace, outside }) => {
    const keyFile = path.join(outside, 'id_ed25519');
    await fs.writeFile(keyFile, 'KEY', 'utf8');

    const norm = normalizeSshRunCommandArgs({ host: '10.0.0.5', user: 'deploy', port: 2222, command: 'mkdir -p /data/cloud/2027 && ls -la /data/cloud', identityFile: keyFile });
    const cliArgs = buildSshRunCommandArgs(norm, keyFile);
    assert.ok(cliArgs.includes('-T'));
    assert.ok(cliArgs.includes('BatchMode=yes'));
    assert.ok(cliArgs.includes('StrictHostKeyChecking=yes'));
    assert.ok(cliArgs.includes('PermitLocalCommand=no'));
    assert.ok(cliArgs.includes('ClearAllForwardings=yes'));
    assert.ok(cliArgs.includes('ForwardAgent=no'));
    assert.ok(cliArgs.includes('ControlMaster=no'));
    assert.deepEqual(cliArgs.slice(-3), ['--', '10.0.0.5', 'mkdir -p /data/cloud/2027 && ls -la /data/cloud']);

    const sftpCli = buildSshCloudSftpArgs(norm, keyFile);
    assert.deepEqual(sftpCli.slice(-4), ['-s', '--', '10.0.0.5', 'sftp']);

    for (const approvalMode of ['ask', 'smart', 'full']) {
      const plan = await planToolExecution('ssh_run_command', {
        host: '10.0.0.5', user: 'deploy', command: 'mv /data/a /data/b', identityFile: keyFile,
      }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(plan.requiresApproval, approvalMode !== 'full');
      const summary = approvalSummary('ssh_run_command', { host: '10.0.0.5', user: 'deploy', command: 'mv /data/a /data/b' }, plan);
      assert.match(summary, /云端\/远程 SSH 服务器执行命令/);
      assert.match(summary, /PermitLocalCommand=no/);
    }

    const okSpawn = fakeCommandSpawn({ exitCode: 0, stdout: 'moved ok\n' });
    const ran = await executeSshRunCommand({ host: '10.0.0.5', user: 'deploy', command: 'mv /data/a /data/b' }, {
      workspace, workspaceEditOnly: true, run: okSpawn.run, executable: 'ssh.exe',
    });
    assert.equal(okSpawn.calls[0].opts.shell, false);
    assert.equal(ran.exitCode, 0);
    assert.equal(ran.stdout, 'moved ok\n');

    // Non-zero remote command exit code is returned (not treated as SSH transport failure).
    const nonzero = await executeSshRunCommand({ host: '10.0.0.5', command: 'test -f /nope' }, {
      workspace, workspaceEditOnly: true, run: fakeCommandSpawn({ exitCode: 1, stderr: 'missing' }).run, executable: 'ssh.exe',
    });
    assert.equal(nonzero.exitCode, 1);

    // Exit 255 with SSH auth/host error maps cleanly to 502.
    await assert.rejects(
      () => executeSshRunCommand({ host: '10.0.0.5', command: 'ls' }, {
        workspace, workspaceEditOnly: true, run: fakeCommandSpawn({ exitCode: 255, stderr: 'Permission denied (publickey).' }).run, executable: 'ssh.exe',
      }),
      err => err.status === 502 && /SSH 认证被拒绝/.test(err.message),
    );
  });
});

test('createApp and subagent allow cloud modifications under workspaceEditOnly while keeping local locks and read-only chat', async () => {
  await withTempEnv(async ({ dataDir, workspace }) => {
    const providerRequests = [];
    const providerServer = await makeServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      providerRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      sseReply(res, [{ choices: [{ delta: { content: '云端工具就绪。' }, finish_reason: 'stop' }] }]);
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

      // Agent mode under workspaceEditOnly=true exposes all cloud edit tools while hiding local run_command & computer_act.
      const agentRes = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
        method: 'POST', headers,
        body: JSON.stringify({ mode: 'agent', text: '整理云端文件' }),
      });
      assert.equal(agentRes.status, 200);
      await agentRes.text();

      const req0 = providerRequests[0];
      const agentTools = req0.tools.map(t => t.function.name);
      for (const expected of ['ssh_scan_files', 'ssh_manage_files', 'ssh_download', 'ssh_run_command', 'scp_upload', 'upload_file', 'copy_to_workspace']) {
        assert.ok(agentTools.includes(expected), `agent should include ${expected}`);
      }
      assert.ok(!agentTools.includes('run_command'));
      assert.ok(!agentTools.includes('computer_act'));
      assert.match(req0.messages[0].content, /不限制修改云端/);
      assert.match(req0.messages[0].content, /ssh_manage_files/);
      assert.match(req0.messages[0].content, /ssh_run_command/);

      // Chat mode remains read-only without mutating cloud tools.
      const chatRes = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
        method: 'POST', headers,
        body: JSON.stringify({ mode: 'chat', text: 'chat check' }),
      });
      await chatRes.text();
      const chatTools = providerRequests.at(-1).tools.map(t => t.function.name);
      assert.ok(chatTools.includes('ssh_scan_files'));
      assert.ok(!chatTools.includes('ssh_manage_files'));
      assert.ok(!chatTools.includes('ssh_download'));
      assert.ok(!chatTools.includes('ssh_run_command'));
      assert.ok(!chatTools.includes('scp_upload'));

      // Subagent inherits cloud-unrestricted / local-locked system prompt.
      const subRequests = [];
      const subServer = await makeServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        subRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        sseReply(res, [{ choices: [{ delta: { content: 'sub ok' }, finish_reason: 'stop' }] }]);
      });
      try {
        await runSubagent({
          prompt: 'organize cloud files',
          label: 'cloud subagent',
          settings: {
            protocol: 'chat', baseUrl: `${subServer.baseUrl}/v1`, apiKey: 'mock', proxyMode: 'direct',
            approvalMode: 'full', workspaceEditOnly: true, maxToolRounds: 2,
          },
          model: 'mock-agent',
          workspace: session.workspace,
          tools: req0.tools,
          signal: new AbortController().signal,
        });
        assert.match(subRequests[0].messages[0].content, /不限制修改云端/);
        assert.match(subRequests[0].messages[0].content, /ssh_manage_files/);
        assert.match(subRequests[0].messages[0].content, /ssh_run_command/);
      } finally {
        await subServer.close();
      }

      // Local hard locks remain intact.
      await assert.rejects(
        () => planToolExecution('run_command', { command: 'whoami' }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
      );
      await assert.rejects(
        () => planToolExecution('computer_act', { action: 'click', x: 1, y: 1 }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
      );
      await assert.rejects(
        () => executeTool('ssh_run_command', { host: '127.0.0.1', command: 'whoami' }, { workspace, workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_LOOPBACK_ERROR,
      );
    } finally {
      await app.locals.harness.close();
      await new Promise(r => { s.closeAllConnections?.(); s.close(r); });
      await providerServer.close();
    }
  });
});
