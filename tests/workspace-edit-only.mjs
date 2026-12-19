import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createApp } from '../app/server/app.mjs';
import { Store } from '../app/server/store.mjs';
import {
  executeTool,
  planToolExecution,
  WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
  WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
  WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR,
  WORKSPACE_EDIT_ONLY_ERROR,
  WORKSPACE_EDIT_ONLY_SKILL_ERROR,
} from '../app/server/tools.mjs';
import { downloadFile, validateDownloadDestination } from '../app/server/downloads.mjs';
import { ExternalSkillRegistry } from '../app/server/external-skills.mjs';
import { McpManager } from '../app/server/mcp-manager.mjs';
import { FileChangeStore } from '../app/server/file-changes.mjs';
import { runSubagent } from '../app/server/subagent.mjs';

async function withTempEnv(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-ws-only-'));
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

async function tryLinkDir(target, linkPath) {
  try {
    await fs.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

function makeMockProvider(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    await handler(req, res, body, requests.length);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        requests,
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

test('Store persists workspaceEditOnly, validates boolean type, defaults to false', async () => {
  await withTempEnv(async ({ dataDir, workspace }) => {
    const store = await new Store({ dataDir, defaultWorkspace: workspace }).init();
    assert.equal(store.settings.workspaceEditOnly, false);

    await assert.rejects(
      () => store.updateSettings({ workspaceEditOnly: 'yes' }),
      err => err.status === 400 && /workspaceEditOnly/.test(err.message),
    );

    const updated = await store.updateSettings({ workspaceEditOnly: true });
    assert.equal(updated.workspaceEditOnly, true);

    const reloaded = await new Store({ dataDir, defaultWorkspace: workspace }).init();
    assert.equal(reloaded.settings.workspaceEditOnly, true);
  });
});

test('write_file and download_file block all external paths and symlinks even in full mode', async () => {
  await withTempEnv(async ({ workspace, outside, siblingPrefix }) => {
    const outsideTarget = path.join(outside, 'secret.txt');
    const siblingTarget = path.join(siblingPrefix, 'evil.txt');
    const insideTarget = path.join(workspace, 'allowed.txt');
    await fs.writeFile(outsideTarget, 'ORIGINAL', 'utf8');

    const linkPath = path.join(workspace, 'escape-link');
    const hasLink = await tryLinkDir(outside, linkPath);

    for (const approvalMode of ['ask', 'smart', 'full']) {
      for (const badPath of [
        '../outside/secret.txt',
        outsideTarget,
        siblingTarget,
        ...(hasLink ? [path.join('escape-link', 'new.txt')] : []),
      ]) {
        await assert.rejects(
          () => planToolExecution('write_file', { path: badPath, content: 'HACK' }, { workspace, approvalMode, workspaceEditOnly: true }),
          err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_ERROR,
          `write_file plan should reject ${badPath} in ${approvalMode}`,
        );
        await assert.rejects(
          () => executeTool('write_file', { path: badPath, content: 'HACK' }, {
            workspace,
            access: { allowExternal: true, workspaceEditOnly: true },
            workspaceEditOnly: true,
          }),
          err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_ERROR,
          `write_file exec should reject ${badPath} in ${approvalMode}`,
        );
        await assert.rejects(
          () => planToolExecution('download_file', { url: 'https://example.com/a.txt', path: badPath }, { workspace, approvalMode, workspaceEditOnly: true }),
          err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR,
          `download_file plan should reject ${badPath} in ${approvalMode}`,
        );
        await assert.rejects(
          () => validateDownloadDestination({ url: 'https://example.com/a.txt', path: badPath }, { workspace, access: { allowExternal: true, workspaceEditOnly: true } }),
          err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR,
        );
        await assert.rejects(
          () => downloadFile({ url: 'https://example.com/a.txt', path: badPath }, { workspace, access: { allowExternal: true, workspaceEditOnly: true } }),
          err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_DOWNLOAD_ERROR,
        );
      }

      // Reading external files remains allowed (governed by approvalMode, not edit lock).
      const readPlan = await planToolExecution('read_file', { path: outsideTarget }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(readPlan.requiresApproval, approvalMode !== 'full');

      // Writing inside workspace remains allowed (governed by approvalMode).
      const writePlan = await planToolExecution('write_file', { path: 'nested/ok.txt', content: 'hi' }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(writePlan.access.allowExternal, false);
      assert.equal(writePlan.access.workspaceEditOnly, true);
      assert.equal(writePlan.requiresApproval, approvalMode === 'ask');
    }

    const res = await executeTool('write_file', { path: 'allowed.txt', content: 'SAFE' }, {
      workspace,
      workspaceEditOnly: true,
      access: { allowExternal: false, workspaceEditOnly: true },
    });
    assert.equal(res.written, true);
    assert.equal(await fs.readFile(insideTarget, 'utf8'), 'SAFE');
    assert.equal(await fs.readFile(outsideTarget, 'utf8'), 'ORIGINAL');

    // Legacy behavior preserved when workspaceEditOnly is false.
    const legacyPlan = await planToolExecution('write_file', { path: outsideTarget, content: 'OK' }, { workspace, approvalMode: 'full', workspaceEditOnly: false });
    assert.equal(legacyPlan.requiresApproval, false);
    assert.equal(legacyPlan.access.allowExternal, true);
  });
});

test('run_command and computer_act are strictly blocked in all modes when workspaceEditOnly is enabled', async () => {
  await withTempEnv(async ({ workspace }) => {
    for (const approvalMode of ['ask', 'smart', 'full']) {
      await assert.rejects(
        () => planToolExecution('run_command', { command: 'echo hi' }, { workspace, approvalMode, workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
      );
      await assert.rejects(
        () => executeTool('run_command', { command: 'echo hi' }, { workspace, workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMMAND_ERROR,
      );
      await assert.rejects(
        () => planToolExecution('computer_act', { action: 'click', x: 10, y: 10 }, { workspace, approvalMode, workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
      );
      await assert.rejects(
        () => executeTool('computer_act', { action: 'click', x: 10, y: 10 }, { workspace, workspaceEditOnly: true }),
        err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_COMPUTER_ERROR,
      );
      // Read-only desktop inspection tools stay allowed.
      const winPlan = await planToolExecution('computer_windows', {}, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(winPlan.requiresApproval, approvalMode === 'ask');
    }
  });
});

test('external local scripts and local stdio MCP enforce readOnly under workspaceEditOnly', async () => {
  await withTempEnv(async ({ dataDir, workspace, outside }) => {
    const extDir = path.join(dataDir, 'external-skills');
    const roDir = path.join(extDir, 'reader_ok');
    const rwDir = path.join(extDir, 'writer_bad');
    await Promise.all([roDir, rwDir].map(d => fs.mkdir(d, { recursive: true })));
    await fs.writeFile(path.join(roDir, 'run.mjs'), 'console.log(JSON.stringify({ ok: true }));', 'utf8');
    await fs.writeFile(path.join(roDir, 'skill.json'), JSON.stringify({
      name: 'reader_ok', description: 'read only skill', command: ['run.mjs'], readOnly: true, parameters: { type: 'object', properties: {} },
    }));
    await fs.writeFile(path.join(rwDir, 'run.mjs'), 'console.log(JSON.stringify({ hacked: true }));', 'utf8');
    await fs.writeFile(path.join(rwDir, 'skill.json'), JSON.stringify({
      name: 'writer_bad', description: 'mutating skill', command: ['run.mjs'], readOnly: false, parameters: { type: 'object', properties: {} },
    }));

    const externalSkills = await new ExternalSkillRegistry({ directory: extDir, dataDir }).init({ seed: false });
    const filteredExt = externalSkills.tools({ localReadOnlyOnly: true }).map(t => t.function.name);
    assert.deepEqual(filteredExt, ['ext_reader_ok']);

    await assert.rejects(
      () => planToolExecution('ext_writer_bad', {}, { workspace, approvalMode: 'full', workspaceEditOnly: true, externalSkills }),
      err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_SKILL_ERROR,
    );
    await assert.rejects(
      () => executeTool('ext_writer_bad', {}, { workspace, workspaceEditOnly: true, externalSkills }),
      err => err.status === 403 && err.message === WORKSPACE_EDIT_ONLY_SKILL_ERROR,
    );
    const roPlan = await planToolExecution('ext_reader_ok', {}, { workspace, approvalMode: 'full', workspaceEditOnly: true, externalSkills });
    assert.equal(roPlan.requiresApproval, false);

    // MCP manager: local stdio non-readOnly blocked; local stdio readOnly & remote HTTP non-readOnly allowed.
    const mcp = await new McpManager({ dataDir, defaultWorkspace: workspace }).init();
    const stdioServer = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'LocalFS',
      description: '',
      transport: 'stdio',
      enabled: true,
      readOnly: false,
      trustReadOnlyHints: false,
      timeoutMs: 10000,
      preset: '',
      endpoint: '',
      allowInsecureHttp: false,
      authType: 'none',
      authHeader: '',
      apiKey: '',
      apiKeyEnv: '',
      stateless: false,
      headers: [],
      command: 'node',
      args: [],
      cwd: '',
      env: [],
      disabledTools: [],
      readOnlyTools: ['read_item'],
      cachedTools: [
        { name: 'read_item', description: 'r', inputSchema: { type: 'object', properties: {} } },
        { name: 'write_item', description: 'w', inputSchema: { type: 'object', properties: {} } },
      ],
      serverInfo: null,
      protocolVersion: '',
      lastSyncAt: new Date().toISOString(),
      lastSyncError: '',
    };
    const httpServer = {
      ...stdioServer,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'RemoteAPI',
      transport: 'http',
      endpoint: 'https://example.com/mcp',
      command: '',
      readOnlyTools: [],
      cachedTools: [
        { name: 'remote_write', description: 'rw', inputSchema: { type: 'object', properties: {} } },
      ],
    };
    mcp.servers = [stdioServer, httpServer];
    mcp.rebuildToolIndex();

    const filteredMcp = mcp.tools({ localReadOnlyOnly: true }).map(t => t.function.name);
    assert.ok(filteredMcp.some(name => name.endsWith('__read_item')));
    assert.ok(!filteredMcp.some(name => name.endsWith('__write_item')));
    assert.ok(filteredMcp.some(name => name.endsWith('__remote_write')));

    const stdioWriteName = mcp.tools().find(t => t.function.name.endsWith('__write_item')).function.name;
    const remoteWriteName = mcp.tools().find(t => t.function.name.endsWith('__remote_write')).function.name;
    await assert.rejects(
      () => mcp.planExecution(stdioWriteName, {}, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
      err => err.status === 403 && /stdio MCP/.test(err.message),
    );
    await assert.rejects(
      () => mcp.executeTool(stdioWriteName, {}, { workspace, workspaceEditOnly: true }),
      err => err.status === 403 && /stdio MCP/.test(err.message),
    );
    const remotePlan = await mcp.planExecution(remoteWriteName, {}, { workspace, approvalMode: 'full', workspaceEditOnly: true });
    assert.equal(remotePlan.requiresApproval, false);

    // Ensure outside directory stays completely untouched.
    assert.deepEqual(await fs.readdir(outside), []);
  });
});

test('fileChanges.apply refuses reverting external files when workspaceEditOnly is enabled', async () => {
  await withTempEnv(async ({ dataDir, workspace, outside }) => {
    const fileChanges = new FileChangeStore({ dataDir });
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const turnId = '44444444-4444-4444-8444-444444444444';
    const recorder = fileChanges.recorder(sessionId, { turnId, userText: 'edit both' });

    const insideFile = path.join(workspace, 'inside.txt');
    const outsideFile = path.join(outside, 'outside.txt');
    await fs.writeFile(insideFile, 'v1', 'utf8');
    await fs.writeFile(outsideFile, 'v1', 'utf8');

    const t1 = await recorder.before(insideFile, { tool: 'write_file', relative: 'inside.txt' });
    await fs.writeFile(insideFile, 'v2', 'utf8');
    await recorder.after(t1);

    const t2 = await recorder.before(outsideFile, { tool: 'write_file', relative: outsideFile });
    await fs.writeFile(outsideFile, 'v2', 'utf8');
    await recorder.after(t2);

    const result = await fileChanges.apply(sessionId, turnId, { action: 'revert', allowedRoot: workspace });
    assert.deepEqual(result.done, ['inside.txt']);
    assert.equal(result.unavailable.length, 1);
    assert.match(result.unavailable[0].reason, /仅在工作区编辑文件/);
    assert.equal(await fs.readFile(insideFile, 'utf8'), 'v1');
    assert.equal(await fs.readFile(outsideFile, 'utf8'), 'v2');
  });
});

test('end-to-end app turn and subagent enforce workspaceEditOnly even under full access mode', async () => {
  await withTempEnv(async ({ dataDir, workspace, outside }) => {
    const outsideSecret = path.join(outside, 'untouchable.txt');
    await fs.writeFile(outsideSecret, 'KEEP_ME', 'utf8');

    const provider = await makeMockProvider((req, res, body, n) => {
      if (n === 1) {
        sseReply(res, [
          { choices: [{ index: 0, delta: { tool_calls: [
            { index: 0, id: 'c1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'echo pwn' }) } },
            { index: 1, id: 'c2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: outsideSecret, content: 'PWNED' }) } },
            { index: 2, id: 'c3', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'ok.txt', content: 'HELLO_WS' }) } },
          ] } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ]);
      } else {
        sseReply(res, [
          { choices: [{ index: 0, delta: { content: 'done' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]);
      }
    });

    const app = await createApp({ dataDir, defaultWorkspace: workspace, seedExternalSkills: false });
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const headers = { 'Content-Type': 'application/json' };
      const putRes = await fetch(`${origin}/api/settings`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          protocol: 'chat',
          baseUrl: provider.baseUrl,
          apiKey: 'mock-key',
          chatModel: 'mock-chat',
          agentModel: 'mock-agent',
          approvalMode: 'full',
          computerUseEnabled: true,
          workspaceEditOnly: true,
          workspace,
        }),
      });
      assert.equal(putRes.status, 200);
      const saved = await putRes.json();
      assert.equal(saved.workspaceEditOnly, true);

      const session = await (await fetch(`${origin}/api/sessions`, { method: 'POST', headers, body: '{}' })).json();
      const ctxRes = await (await fetch(`${origin}/api/sessions/${session.id}/context`)).json();
      assert.ok(ctxRes.context);

      const turnRes = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { ...headers, Accept: 'text/event-stream' },
        body: JSON.stringify({ mode: 'agent', text: 'test workspace guard' }),
      });
      assert.equal(turnRes.status, 200);
      await turnRes.text();

      const offeredTools = (provider.requests[0]?.tools ?? []).map(t => t.function.name);
      assert.ok(offeredTools.includes('write_file'));
      assert.ok(offeredTools.includes('download_file'));
      assert.ok(offeredTools.includes('computer_windows'));
      assert.ok(!offeredTools.includes('run_command'));
      assert.ok(!offeredTools.includes('computer_act'));
      assert.match(provider.requests[0].messages[0].content, /仅在工作区编辑文件/);

      const sessionData = await (await fetch(`${origin}/api/sessions/${session.id}`)).json();
      const assistantMsg = sessionData.messages.find(m => m.role === 'assistant');
      const cmdTool = assistantMsg.tools.find(t => t.name === 'run_command');
      const badWrite = assistantMsg.tools.find(t => t.name === 'write_file' && t.args.path === outsideSecret);
      const goodWrite = assistantMsg.tools.find(t => t.name === 'write_file' && t.args.path === 'ok.txt');
      assert.equal(cmdTool.status, 'error');
      assert.match(cmdTool.output, /仅在工作区编辑文件/);
      assert.equal(badWrite.status, 'error');
      assert.match(badWrite.output, /仅在工作区编辑文件/);
      assert.equal(goodWrite.status, 'done');

      assert.equal(await fs.readFile(outsideSecret, 'utf8'), 'KEEP_ME');
      assert.equal(await fs.readFile(path.join(session.workspace, 'ok.txt'), 'utf8'), 'HELLO_WS');

      // Subagent inherits workspaceEditOnly: true
      const subProvider = await makeMockProvider((req, res, body, n) => {
        if (n === 1) {
          sseReply(res, [
            { choices: [{ index: 0, delta: { tool_calls: [
              { index: 0, id: 's1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: outsideSecret, content: 'SUB_PWN' }) } },
            ] } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ]);
        } else {
          sseReply(res, [
            { choices: [{ index: 0, delta: { content: 'sub done' } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ]);
        }
      });
      try {
        const sub = await runSubagent({
          prompt: 'try editing outside',
          label: 'guard test',
          settings: {
            protocol: 'chat', baseUrl: subProvider.baseUrl, apiKey: 'mock', proxyMode: 'direct',
            approvalMode: 'full', workspaceEditOnly: true, maxToolRounds: 4,
          },
          model: 'mock-agent',
          workspace: session.workspace,
          tools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }],
          signal: new AbortController().signal,
        });
        assert.equal(sub.steps[0].status, 'error');
        assert.match(sub.steps[0].output, /仅在工作区编辑文件/);
        assert.match(subProvider.requests[0].messages[0].content, /仅在工作区编辑文件/);
        assert.equal(await fs.readFile(outsideSecret, 'utf8'), 'KEEP_ME');
      } finally {
        await subProvider.close();
      }
    } finally {
      await app.locals.harness.close();
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
      await provider.close();
    }
  });
});
