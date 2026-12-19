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
import {
  approvalSummary,
  executeTool,
  planToolExecution,
  WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
  WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
  WORKSPACE_EDIT_ONLY_ERROR,
} from '../app/server/tools.mjs';
import {
  buildScpArgs,
  executeScpUpload,
  executeUploadFile,
  normalizeScpUploadArgs,
  normalizeUploadArgs,
  redactUploadArgsForDisplay,
} from '../app/server/transfer-tools.mjs';

async function withTempEnv(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-transfer-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  const siblingPrefix = path.join(root, 'workspace-evil');
  await Promise.all([dataDir, workspace, outside, siblingPrefix].map(dir => fs.mkdir(dir, { recursive: true })));
  try {
    await fn({ root, dataDir, workspace, outside, siblingPrefix });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function tryLink(target, linkPath, type = 'file') {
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
        port: server.address().port,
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

function fakeSpawn({ exitCode = 0, stdout = '', stderr = '', error = null } = {}) {
  const calls = [];
  const run = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.pid = 99999;
    child.exitCode = null;
    child.signalCode = null;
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

test('copy_to_workspace copies files and recursive binary dirs, skips symlinks, and locks destination to workspace', async () => {
  await withTempEnv(async ({ dataDir, workspace, outside, siblingPrefix }) => {
    const srcFolder = path.join(outside, 'desktop-project');
    await fs.mkdir(path.join(srcFolder, 'sub'), { recursive: true });
    await fs.mkdir(path.join(srcFolder, 'empty-dir'), { recursive: true });
    const binPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x42]);
    await fs.writeFile(path.join(srcFolder, 'readme.txt'), '你好桌面文件', 'utf8');
    await fs.writeFile(path.join(srcFolder, 'sub', 'image.bin'), binPayload);
    const outsideSingle = path.join(outside, 'single.bin');
    await fs.writeFile(outsideSingle, binPayload);

    const linkedTarget = path.join(outside, 'linked.txt');
    await fs.writeFile(linkedTarget, 'DO_NOT_FOLLOW', 'utf8');
    const hasInnerLink = await tryLink(linkedTarget, path.join(srcFolder, 'skip-me.txt'), 'file');

    const escapeLink = path.join(workspace, 'escape');
    const hasEscapeLink = await tryLink(outside, escapeLink, 'dir');

    // Destination outside workspace must ALWAYS fail even when workspaceEditOnly=false and approvalMode=full.
    for (const workspaceEditOnly of [false, true]) {
      for (const badDest of [
        '../outside/copied',
        path.join(outside, 'copied'),
        path.join(siblingPrefix, 'copied'),
        ...(hasEscapeLink ? [path.join('escape', 'copied')] : []),
      ]) {
        await assert.rejects(
          () => planToolExecution('copy_to_workspace', { source: srcFolder, destination: badDest }, { workspace, approvalMode: 'full', workspaceEditOnly }),
          err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_ERROR,
        );
        await assert.rejects(
          () => executeTool('copy_to_workspace', { source: srcFolder, destination: badDest }, {
            workspace,
            access: { allowExternal: true, allowSourceExternal: true },
            workspaceEditOnly,
          }),
          err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_ERROR,
        );
      }
    }

    // Cannot copy a directory into itself / descendant.
    const nestedSelf = path.join(workspace, 'self-dir');
    await fs.mkdir(nestedSelf, { recursive: true });
    await assert.rejects(
      () => planToolExecution('copy_to_workspace', { source: nestedSelf, destination: 'self-dir/child' }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
      err => err.status === 400,
    );

    // Approval rules: external source requires approval in ask/smart, auto in full.
    for (const approvalMode of ['ask', 'smart', 'full']) {
      const plan = await planToolExecution('copy_to_workspace', { source: srcFolder, destination: 'imported/proj' }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(plan.requiresApproval, approvalMode !== 'full');
      assert.equal(plan.access.allowExternal, false);
      assert.equal(plan.access.allowSourceExternal, true);
    }

    // Execute directory copy.
    const dirResult = await executeTool('copy_to_workspace', { source: srcFolder, destination: 'imported/proj' }, {
      workspace,
      workspaceEditOnly: true,
      access: { allowExternal: false, allowSourceExternal: true },
    });
    assert.equal(dirResult.copied, true);
    assert.equal(dirResult.kind, 'directory');
    assert.equal(dirResult.files, 2);
    assert.equal(await fs.readFile(path.join(workspace, 'imported/proj/readme.txt'), 'utf8'), '你好桌面文件');
    assert.deepEqual(await fs.readFile(path.join(workspace, 'imported/proj/sub/image.bin')), binPayload);
    assert.equal((await fs.stat(path.join(workspace, 'imported/proj/empty-dir'))).isDirectory(), true);
    if (hasInnerLink) {
      assert.deepEqual(dirResult.skippedSymlinks, ['skip-me.txt']);
      await assert.rejects(() => fs.stat(path.join(workspace, 'imported/proj/skip-me.txt')));
    }

    // Overwrite protection: default false rejects 409 without touching file.
    await assert.rejects(
      () => executeTool('copy_to_workspace', { source: srcFolder, destination: 'imported/proj' }, {
        workspace,
        workspaceEditOnly: true,
        access: { allowExternal: false, allowSourceExternal: true },
      }),
      err => err.status === 409,
    );

    // Single file copy records fileChanges and supports overwrite=true.
    const fileChanges = new FileChangeStore({ dataDir });
    const sessionId = '55555555-5555-4555-8555-555555555555';
    const turnId = '66666666-6666-4666-8666-666666666666';
    const recorder = fileChanges.recorder(sessionId, { turnId, userText: 'copy file' });
    const singleRes = await executeTool('copy_to_workspace', { source: outsideSingle, destination: 'imported/single.bin' }, {
      workspace,
      workspaceEditOnly: true,
      fileChanges: recorder,
      access: { allowExternal: false, allowSourceExternal: true },
    });
    assert.equal(singleRes.kind, 'file');
    assert.deepEqual(await fs.readFile(path.join(workspace, 'imported/single.bin')), binPayload);
    const changes = await fileChanges.apply(sessionId, turnId, { action: 'revert', allowedRoot: workspace });
    assert.deepEqual(changes.done, ['imported/single.bin']);
    await assert.rejects(() => fs.stat(path.join(workspace, 'imported/single.bin')));

    // Original outside file remains untouched.
    assert.deepEqual(await fs.readFile(outsideSingle), binPayload);
  });
});

test('upload_file handles multipart/raw uploads, manual redirects, approval rules, and redacts secrets', async () => {
  await withTempEnv(async ({ workspace, outside }) => {
    const received = [];
    const server = await makeServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/never-follow' });
        res.end('redirecting');
        return;
      }
      if (req.url === '/echo-secret') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `bad token ${req.headers.authorization || ''}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, receivedBytes: body.length }));
    });
    try {
      const externalFile = path.join(outside, '报告.bin');
      const payload = Buffer.from([0x01, 0x02, 0x03, 0xff, 0xfe]);
      await fs.writeFile(externalFile, payload);
      const secret = 'Bearer SUPER_SECRET_UPLOAD_TOKEN_12345';

      // Validation checks.
      assert.throws(() => normalizeUploadArgs({ url: 'http://user:pass@127.0.0.1/up', path: externalFile }), err => err.status === 400);
      assert.throws(() => normalizeUploadArgs({ url: `${server.baseUrl}/up`, path: externalFile, headers: { 'X-Bad': 'a\r\nb' } }), err => err.status === 400);
      assert.throws(() => normalizeUploadArgs({ url: `${server.baseUrl}/up`, path: externalFile, headers: { Host: 'evil.com' } }), err => err.status === 400);
      assert.throws(() => normalizeUploadArgs({ url: `${server.baseUrl}/up`, path: externalFile, headers: { 'Content-Type': 'text/plain' } }), err => err.status === 400);
      await assert.rejects(
        () => planToolExecution('upload_file', { url: `${server.baseUrl}/up`, path: outside }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
        err => err.status === 400 && /scp_upload/.test(err.message),
      );

      // Approval required in ask and smart; auto in full.
      for (const approvalMode of ['ask', 'smart', 'full']) {
        const plan = await planToolExecution('upload_file', {
          url: `${server.baseUrl}/multipart`,
          path: externalFile,
          headers: { Authorization: secret },
        }, { workspace, approvalMode, workspaceEditOnly: true });
        assert.equal(plan.requiresApproval, approvalMode !== 'full');
        const summary = approvalSummary('upload_file', {
          url: `${server.baseUrl}/multipart`,
          path: externalFile,
          headers: { Authorization: secret },
        }, plan);
        assert.ok(summary.includes('Authorization'));
        assert.ok(!summary.includes('SUPER_SECRET_UPLOAD_TOKEN_12345'));
      }

      const masked = redactUploadArgsForDisplay('upload_file', {
        url: `${server.baseUrl}/multipart`,
        path: externalFile,
        headers: { Authorization: secret, 'X-API-Key': 'key-99999' },
      });
      assert.deepEqual(masked.headers, { Authorization: '[已隐藏]', 'X-API-Key': '[已隐藏]' });

      // Multipart upload.
      const multi = await executeTool('upload_file', {
        url: `${server.baseUrl}/multipart`,
        path: externalFile,
        headers: { Authorization: secret },
        fields: { folder: 'desktop' },
      }, { workspace, workspaceEditOnly: true, access: { allowSourceExternal: true } });
      assert.equal(multi.uploaded, true);
      assert.equal(multi.status, 200);
      assert.equal(multi.bytes, payload.length);
      assert.equal(received[0].method, 'POST');
      assert.equal(received[0].headers.authorization, secret);
      assert.ok(received[0].headers['content-type'].startsWith('multipart/form-data; boundary='));
      assert.ok(received[0].body.includes(payload));
      assert.ok(received[0].body.includes(Buffer.from('desktop')));
      assert.ok(received[0].body.includes(Buffer.from("UTF-8''")));

      // Raw PUT upload.
      const raw = await executeUploadFile({
        url: `${server.baseUrl}/raw`,
        path: externalFile,
        method: 'PUT',
        format: 'raw',
        contentType: 'application/octet-stream',
      }, { workspace, access: { allowSourceExternal: true } });
      assert.equal(raw.uploaded, true);
      assert.equal(received[1].method, 'PUT');
      assert.deepEqual(received[1].body, payload);

      // Redirect is not followed.
      const redir = await executeUploadFile({
        url: `${server.baseUrl}/redirect`,
        path: externalFile,
        headers: { Authorization: secret },
      }, { workspace, access: { allowSourceExternal: true } });
      assert.equal(redir.uploaded, false);
      assert.equal(redir.status, 302);
      assert.match(redir.note, /重定向/);

      // Echoed secret header in response body is redacted.
      const echoed = await executeUploadFile({
        url: `${server.baseUrl}/echo-secret`,
        path: externalFile,
        headers: { Authorization: secret },
      }, { workspace, access: { allowSourceExternal: true } });
      assert.equal(echoed.uploaded, false);
      assert.equal(echoed.status, 401);
      assert.ok(!echoed.responsePreview.includes('SUPER_SECRET_UPLOAD_TOKEN_12345'));
      assert.ok(echoed.responsePreview.includes('[已隐藏]'));
    } finally {
      await server.close();
    }
  });
});

test('scp_upload validates arguments strictly, invokes scp safely without shell, and maps errors', async () => {
  await withTempEnv(async ({ workspace, outside }) => {
    const file = path.join(outside, 'archive.zip');
    const dir = path.join(outside, 'my folder');
    const keyFile = path.join(outside, 'id_ed25519');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, 'ZIP', 'utf8');
    await fs.writeFile(keyFile, 'KEY', 'utf8');

    // Strict validation.
    for (const bad of [
      { source: file, host: '-oProxyCommand=calc', remotePath: '/tmp' },
      { source: file, host: 'example.com:22', remotePath: '/tmp' },
      { source: file, host: 'a', remotePath: '/tmp' },
      { source: file, host: 'example.com', user: '-bad', remotePath: '/tmp' },
      { source: file, host: 'example.com', user: 'root@evil', remotePath: '/tmp' },
      { source: file, host: 'example.com', remotePath: '-rf /' },
      { source: file, host: 'example.com', remotePath: '/tmp', port: 0 },
      { source: file, host: 'example.com', remotePath: '/tmp', port: 70000 },
    ]) {
      assert.throws(() => normalizeScpUploadArgs(bad), err => err.status === 400, JSON.stringify(bad));
    }

    // IPv6 bracketing.
    const v6 = normalizeScpUploadArgs({ source: file, host: '::1', user: 'ubuntu', remotePath: '/uploads/' });
    assert.equal(v6.target, 'ubuntu@[::1]:/uploads/');

    // Approval required in ask and smart; auto in full (allowed under workspaceEditOnly=true).
    for (const approvalMode of ['ask', 'smart', 'full']) {
      const plan = await planToolExecution('scp_upload', {
        source: dir, host: '10.0.0.5', user: 'deploy', remotePath: '/data/in/', port: 2222, identityFile: keyFile,
      }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(plan.requiresApproval, approvalMode !== 'full');
      assert.equal(plan.access.sourceKind, 'directory');
      assert.equal(plan.access.allowSourceExternal, true);
    }

    // Rejects directory as identityFile.
    await assert.rejects(
      () => planToolExecution('scp_upload', { source: file, host: '10.0.0.5', remotePath: '/tmp', identityFile: dir }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
      err => err.status === 400,
    );

    // Check args for file vs directory.
    const fileArgs = buildScpArgs(normalizeScpUploadArgs({ source: file, host: '10.0.0.5', remotePath: '/tmp/a.zip' }), file, false);
    assert.ok(!fileArgs.includes('-r'));
    assert.ok(fileArgs.includes('-B'));
    assert.ok(fileArgs.includes('--'));
    assert.ok(fileArgs.includes('StrictHostKeyChecking=yes'));
    assert.ok(fileArgs.includes('PermitLocalCommand=no'));
    assert.ok(fileArgs.includes('ForwardAgent=no'));
    assert.ok(fileArgs.includes('ClearAllForwardings=yes'));

    // Injected runner verifies shell:false and directory -r.
    const okSpawn = fakeSpawn({ exitCode: 0, stdout: 'done' });
    const res = await executeScpUpload({
      source: dir, host: '10.0.0.5', user: 'deploy', port: 2222, remotePath: '/data/my folder/', identityFile: keyFile,
    }, { workspace, access: { allowSourceExternal: true, allowIdentityExternal: true }, run: okSpawn.run, executable: 'scp.exe' });
    assert.equal(res.uploaded, true);
    assert.equal(res.recursive, true);
    assert.equal(okSpawn.calls[0].opts.shell, false);
    assert.ok(okSpawn.calls[0].args.includes('-r'));
    assert.ok(okSpawn.calls[0].args.includes('-P'));
    assert.ok(okSpawn.calls[0].args.includes('2222'));
    assert.ok(okSpawn.calls[0].args.includes('-i'));
    assert.equal(okSpawn.calls[0].args.at(-1), 'deploy@10.0.0.5:/data/my folder/');

    // Error mapping checks.
    await assert.rejects(
      () => executeScpUpload({ source: file, host: '10.0.0.5', remotePath: '/tmp' }, {
        workspace, run: fakeSpawn({ exitCode: 1, stderr: 'Host key verification failed.' }).run, executable: 'scp.exe',
      }),
      err => err.status === 502 && /StrictHostKeyChecking=yes/.test(err.message),
    );
    await assert.rejects(
      () => executeScpUpload({ source: file, host: '10.0.0.5', remotePath: '/tmp' }, {
        workspace, run: fakeSpawn({ exitCode: 255, stderr: 'deploy@10.0.0.5: Permission denied (publickey,password).' }).run, executable: 'scp.exe',
      }),
      err => err.status === 502 && /SSH 认证被拒绝/.test(err.message),
    );
    await assert.rejects(
      () => executeScpUpload({ source: file, host: '10.0.0.5', remotePath: '/tmp' }, {
        workspace, run: fakeSpawn({ error: Object.assign(new Error('not found'), { code: 'ENOENT' }) }).run, executable: 'missing-scp',
      }),
      err => err.status === 501 && /未找到 scp/.test(err.message),
    );
  });
});

test('createApp turn under workspaceEditOnly exposes transfer tools, clarifies external read, and masks upload headers', async () => {
  await withTempEnv(async ({ dataDir, workspace, outside }) => {
    const desktopDir = path.join(outside, 'DesktopDemo');
    await fs.mkdir(desktopDir, { recursive: true });
    await fs.writeFile(path.join(desktopDir, 'hello.txt'), 'desktop-content', 'utf8');

    const uploadHits = [];
    const uploadServer = await makeServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      uploadHits.push({ auth: req.headers.authorization, bytes: Buffer.concat(chunks).length });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const providerRequests = [];
    const secret = 'Bearer TURN_SECRET_HEADER_55566';
    const providerServer = await makeServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      providerRequests.push(body);
      if (providerRequests.length === 1) {
        sseReply(res, [
          {
            choices: [{
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_copy', type: 'function', function: { name: 'copy_to_workspace', arguments: JSON.stringify({ source: desktopDir, destination: 'imported/demo' }) } },
                  { index: 1, id: 'call_upload', type: 'function', function: { name: 'upload_file', arguments: JSON.stringify({ url: `${uploadServer.baseUrl}/up`, path: path.join(desktopDir, 'hello.txt'), headers: { Authorization: secret } }) } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
          },
        ]);
        return;
      }
      sseReply(res, [
        { choices: [{ delta: { content: '已完成复制并上传。' }, finish_reason: 'stop' }] },
      ]);
    });

    const app = await createApp({ dataDir, defaultWorkspace: workspace, seedExternalSkills: false });
    const s = http.createServer(app);
    await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
    const appServer = {
      url: `http://127.0.0.1:${s.address().port}`,
      close: () => new Promise(r => { s.closeAllConnections?.(); s.close(r); }),
    };

    try {
      const headers = { 'Content-Type': 'application/json' };
      const putRes = await fetch(`${appServer.url}/api/settings`, {
        method: 'PUT', headers,
        body: JSON.stringify({
          protocol: 'chat',
          baseUrl: `${providerServer.baseUrl}/v1`,
          apiKey: 'sk-test-1234567890',
          chatModel: 'mock-chat',
          agentModel: 'mock-agent',
          approvalMode: 'full',
          workspaceEditOnly: true,
          computerUseEnabled: true,
          workspace,
        }),
      });
      assert.equal(putRes.status, 200);

      const created = await fetch(`${appServer.url}/api/sessions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'agent' }),
      }).then(r => r.json());

      // Run agent turn.
      const sseRes = await fetch(`${appServer.url}/api/sessions/${created.id}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '复制桌面文件夹并上传到服务器', mode: 'agent' }),
      });
      assert.equal(sseRes.status, 200);
      await sseRes.text();

      const req0 = providerRequests[0];
      const toolNames = req0.tools.map(t => t.function.name);
      assert.ok(toolNames.includes('copy_to_workspace'));
      assert.ok(toolNames.includes('upload_file'));
      assert.ok(toolNames.includes('scp_upload'));
      assert.ok(!toolNames.includes('run_command'));
      assert.ok(!toolNames.includes('computer_act'));

      const systemMsg = req0.messages[0].content;
      assert.match(systemMsg, /不限制读取/);
      assert.match(systemMsg, /copy_to_workspace/);
      assert.match(systemMsg, /upload_file/);
      assert.match(systemMsg, /scp_upload/);

      const listDesc = req0.tools.find(t => t.function.name === 'list_directory').function.description;
      const readDesc = req0.tools.find(t => t.function.name === 'read_file').function.description;
      assert.match(listDesc, /不限制读取/);
      assert.match(readDesc, /不限制读取/);

      // Check real copy & upload succeeded.
      assert.equal(await fs.readFile(path.join(workspace, 'sessions', created.id, 'imported/demo/hello.txt'), 'utf8'), 'desktop-content');
      assert.equal(uploadHits.length, 1);
      assert.equal(uploadHits[0].auth, secret);

      // Verify persisted session masks header values.
      const sessionData = await fetch(`${appServer.url}/api/sessions/${created.id}`).then(r => r.json());
      const serialized = JSON.stringify(sessionData);
      assert.ok(!serialized.includes('TURN_SECRET_HEADER_55566'), 'upload_file secret header must not leak into session');
      const uploadCard = sessionData.messages.flatMap(m => m.tools || []).find(t => t.name === 'upload_file');
      assert.equal(uploadCard.args.headers.Authorization, '[已隐藏]');

      // Still hard-blocks run_command, computer_act, and external write_file.
      await assert.rejects(
        () => planToolExecution('run_command', { command: 'whoami' }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
      );
      await assert.rejects(
        () => planToolExecution('computer_act', { action: 'click', x: 1, y: 1 }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
      );

      // Chat mode remains read-only without copy/upload tools.
      const chatCtx = await fetch(`${appServer.url}/api/sessions/${created.id}/context?mode=chat`).then(r => r.json());
      assert.ok(chatCtx.ok !== false);
      const chatToolsTurn = await fetch(`${appServer.url}/api/sessions/${created.id}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'chat check', mode: 'chat' }),
      });
      await chatToolsTurn.text();
      const chatNames = providerRequests.at(-1).tools.map(t => t.function.name);
      assert.ok(!chatNames.includes('copy_to_workspace'));
      assert.ok(!chatNames.includes('upload_file'));
      assert.ok(!chatNames.includes('scp_upload'));
    } finally {
      await appServer.close();
      await providerServer.close();
      await uploadServer.close();
    }
  });
});
