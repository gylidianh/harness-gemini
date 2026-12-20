import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createApp } from '../app/server/app.mjs';
import { approvalSummary, executeTool, planToolExecution } from '../app/server/tools.mjs';
import { normalizeScanFilesArgs } from '../app/server/scan-files.mjs';

async function withTempEnv(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-scan-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const shared = path.join(root, 'shared-drive');
  await Promise.all([dataDir, workspace, shared].map(dir => fs.mkdir(dir, { recursive: true })));
  try {
    await fn({ root, dataDir, workspace, shared });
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

test('list_directory and read_file return size, mtimeMs, modifiedAt, modifiedLocal, and timeZone', async () => {
  await withTempEnv(async ({ workspace, shared }) => {
    const subDir = path.join(shared, 'docs');
    await fs.mkdir(subDir, { recursive: true });
    const textFile = path.join(shared, 'notes.txt');
    const emptyFile = path.join(shared, 'empty.txt');
    await fs.writeFile(textFile, 'hello timestamps', 'utf8');
    await fs.writeFile(emptyFile, '', 'utf8');
    const fixedTime = new Date('2026-12-10T08:15:30.000Z');
    await fs.utimes(textFile, fixedTime, fixedTime);
    await fs.utimes(emptyFile, fixedTime, fixedTime);

    const listed = await executeTool('list_directory', { path: shared }, {
      workspace,
      workspaceEditOnly: true,
      access: { allowExternal: true },
    });
    assert.match(listed.timeZone, /^UTC[+-]\d{2}:\d{2}$/);
    const noteEntry = listed.entries.find(e => e.name === 'notes.txt');
    const dirEntry = listed.entries.find(e => e.name === 'docs');
    assert.equal(noteEntry.size, 16);
    assert.equal(noteEntry.modifiedAt, '2026-12-10T08:15:30.000Z');
    assert.equal(noteEntry.mtimeMs, fixedTime.getTime());
    assert.match(noteEntry.modifiedLocal, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.ok(dirEntry.modifiedAt && Number.isFinite(dirEntry.mtimeMs));

    for (const args of [
      { path: textFile },
      { path: emptyFile },
      { path: textFile, offset: 999 },
    ]) {
      const readRes = await executeTool('read_file', args, {
        workspace,
        workspaceEditOnly: true,
        access: { allowExternal: true },
      });
      assert.equal(readRes.modifiedAt, '2026-12-10T08:15:30.000Z');
      assert.equal(readRes.mtimeMs, fixedTime.getTime());
      assert.match(readRes.modifiedLocal, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      assert.match(readRes.timeZone, /^UTC[+-]\d{2}:\d{2}$/);
      assert.equal(readRes.size, args.path === emptyFile ? 0 : 16);
    }
  });
});

test('scan_files filters, sorts before maxResults, skips symlinks, and enforces approval rules', async () => {
  await withTempEnv(async ({ workspace, shared }) => {
    const dirA = path.join(shared, '2026', 'reports');
    const dirB = path.join(shared, 'archive');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });

    const fOld = path.join(dirB, 'old.pdf');
    const fMid = path.join(dirA, 'mid.xlsx');
    const fNew = path.join(dirA, 'new.pdf');
    const fRoot = path.join(shared, 'top.txt');

    await fs.writeFile(fOld, 'a', 'utf8');
    await fs.writeFile(fMid, 'bbbbbbbbbb', 'utf8');
    await fs.writeFile(fNew, 'ccccc', 'utf8');
    await fs.writeFile(fRoot, 'dd', 'utf8');

    const tOld = new Date('2026-11-01T00:00:00.000Z');
    const tMid = new Date('2026-12-05T10:00:00.000Z');
    const tNew = new Date('2026-12-19T12:00:00.000Z');
    const tRoot = new Date('2026-12-15T06:00:00.000Z');
    await fs.utimes(fOld, tOld, tOld);
    await fs.utimes(fMid, tMid, tMid);
    await fs.utimes(fNew, tNew, tNew);
    await fs.utimes(fRoot, tRoot, tRoot);

    const hasLink = await tryLink(dirB, path.join(shared, 'sym-loop'), 'dir');

    // Validation errors.
    assert.throws(() => normalizeScanFilesArgs({ modifiedAfter: '2026-12-20', modifiedBefore: '2026-12-01' }), err => err.status === 400);
    assert.throws(() => normalizeScanFilesArgs({ sortBy: 'invalid' }), err => err.status === 400);
    assert.throws(() => normalizeScanFilesArgs({ sortOrder: 'up' }), err => err.status === 400);
    assert.throws(() => normalizeScanFilesArgs({ modifiedAfter: 'not-a-date' }), err => err.status === 400);
    await assert.rejects(
      () => planToolExecution('scan_files', { path: fRoot }, { workspace, approvalMode: 'full', workspaceEditOnly: true }),
      err => err.status === 400,
    );

    // Approval matrix: inside workspace auto-approved in all modes; outside asks in ask/smart and auto in full.
    for (const approvalMode of ['ask', 'smart', 'full']) {
      const innerPlan = await planToolExecution('scan_files', { path: '.' }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(innerPlan.requiresApproval, false);

      const outerPlan = await planToolExecution('scan_files', { path: shared, extensions: ['pdf'] }, { workspace, approvalMode, workspaceEditOnly: true });
      assert.equal(outerPlan.requiresApproval, approvalMode !== 'full');
      assert.match(approvalSummary('scan_files', { path: shared, extensions: ['pdf'] }, outerPlan), /只读递归扫描/);
    }

    // Default sort by modified desc, maxResults=1 MUST return the truly newest file (new.pdf).
    const newest = await executeTool('scan_files', { path: shared, maxResults: 1 }, {
      workspace,
      workspaceEditOnly: true,
      access: { allowExternal: true },
    });
    assert.equal(newest.totalMatched, 4);
    assert.equal(newest.returned, 1);
    assert.equal(newest.truncated, true);
    assert.equal(newest.entries[0].name, 'new.pdf');
    assert.equal(newest.entries[0].modifiedAt, '2026-12-19T12:00:00.000Z');
    assert.equal(newest.entries[0].relativePath, '2026/reports/new.pdf');
    if (hasLink) assert.ok(newest.skippedSymlinks >= 1);

    // Extension + modifiedAfter + modifiedBefore filter.
    const filtered = await executeTool('scan_files', {
      path: shared,
      extensions: ['.PDF', 'xlsx'],
      modifiedAfter: '2026-12-01T00:00:00.000Z',
      modifiedBefore: '2026-12-19T23:59:59.000Z',
      sortBy: 'size',
      sortOrder: 'desc',
    }, { workspace, workspaceEditOnly: true, access: { allowExternal: true } });
    assert.deepEqual(filtered.entries.map(e => e.name), ['mid.xlsx', 'new.pdf']);

    // Path substring match with '/'.
    const bySub = await executeTool('scan_files', { path: shared, nameContains: 'reports/' }, {
      workspace,
      workspaceEditOnly: true,
      access: { allowExternal: true },
    });
    assert.deepEqual(bySub.entries.map(e => e.name).sort(), ['mid.xlsx', 'new.pdf']);

    // maxDepth: 0 only inspects root children.
    const shallow = await executeTool('scan_files', { path: shared, maxDepth: 0, includeDirectories: true }, {
      workspace,
      workspaceEditOnly: true,
      access: { allowExternal: true },
    });
    assert.ok(shallow.entries.some(e => e.name === 'top.txt'));
    assert.ok(shallow.entries.some(e => e.name === '2026' && e.type === 'directory'));
    assert.ok(!shallow.entries.some(e => e.name === 'new.pdf'));

    // Date-only bounds parse in local time without crashing.
    const dateOnly = await executeTool('scan_files', { path: shared, modifiedAfter: '2026-12-10', modifiedBefore: '2026-12-20' }, {
      workspace,
      workspaceEditOnly: true,
      access: { allowExternal: true },
    });
    assert.deepEqual(dateOnly.entries.map(e => e.name), ['new.pdf', 'top.txt']);
  });
});

test('createApp exposes scan_files in both agent (workspaceEditOnly) and chat modes', async () => {
  await withTempEnv(async ({ dataDir, workspace, shared }) => {
    const sample = path.join(shared, 'share-doc.pdf');
    await fs.writeFile(sample, 'PDF', 'utf8');
    const fixedTime = new Date('2026-12-18T09:30:00.000Z');
    await fs.utimes(sample, fixedTime, fixedTime);

    const providerRequests = [];
    const providerServer = await makeServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      providerRequests.push(body);
      if (providerRequests.length === 1) {
        sseReply(res, [{
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_scan',
                type: 'function',
                function: { name: 'scan_files', arguments: JSON.stringify({ path: shared, extensions: ['pdf'] }) },
              }],
            },
            finish_reason: 'tool_calls',
          }],
        }]);
        return;
      }
      sseReply(res, [{ choices: [{ delta: { content: '扫描完成。' }, finish_reason: 'stop' }] }]);
    });

    const app = await createApp({ dataDir, defaultWorkspace: workspace, seedExternalSkills: false });
    const s = http.createServer(app);
    await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${s.address().port}`;
    try {
      const headers = { 'Content-Type': 'application/json' };
      const putRes = await fetch(`${origin}/api/settings`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          protocol: 'chat',
          baseUrl: `${providerServer.baseUrl}/v1`,
          apiKey: 'mock-key',
          chatModel: 'mock-chat',
          agentModel: 'mock-agent',
          approvalMode: 'full',
          workspaceEditOnly: true,
          workspace,
        }),
      });
      assert.equal(putRes.status, 200);
      const session = await (await fetch(`${origin}/api/sessions`, { method: 'POST', headers, body: '{}' })).json();

      // Agent mode turn.
      const agentRes = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
        method: 'POST', headers,
        body: JSON.stringify({ mode: 'agent', text: '扫描公盘上的 pdf 并查看修改时间' }),
      });
      assert.equal(agentRes.status, 200);
      await agentRes.text();

      const agentTools = providerRequests[0].tools.map(t => t.function.name);
      assert.ok(agentTools.includes('scan_files'));
      assert.ok(!agentTools.includes('run_command'));
      assert.match(providerRequests[0].messages[0].content, /scan_files/);
      assert.match(providerRequests[0].messages[0].content, /修改时间/);

      const toolMsg = providerRequests[1].messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_scan');
      const parsed = JSON.parse(toolMsg.content);
      assert.equal(parsed.returned, 1);
      assert.equal(parsed.entries[0].name, 'share-doc.pdf');
      assert.equal(parsed.entries[0].modifiedAt, '2026-12-18T09:30:00.000Z');

      // Chat mode also offers read-only scan_files.
      const chatRes = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
        method: 'POST', headers,
        body: JSON.stringify({ mode: 'chat', text: 'chat check' }),
      });
      await chatRes.text();
      assert.ok(providerRequests.at(-1).tools.map(t => t.function.name).includes('scan_files'));
    } finally {
      await new Promise(r => { s.closeAllConnections?.(); s.close(r); });
      await providerServer.close();
    }
  });
});
