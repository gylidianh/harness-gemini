import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeMcpConfig, mcpRequest, listMcpTools, runMcpSkill } from '../app/server/mcp-client.mjs';
import { normalizeManifest, validateExternalArgs, ExternalSkillRegistry } from '../app/server/external-skills.mjs';

const envName = 'HARNESS_MCP_TEST_KEY';
process.env[envName] = 'fake-test-secret-do-not-use';
const config = { endpoint: 'http://127.0.0.1:12345/rpc', apiKeyEnv: envName, auth: 'x-api-key' };
const reply = (request, result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(request.body).id, result }), { headers: { 'content-type': 'application/json' } });
const skill = { name: 'test_mcp', mcp: config, timeoutMs: 1000 };

test('configuration rejects credentials, query strings, plaintext keys, remote HTTP', () => {
  for (const endpoint of ['http://example.com/mcp', 'https://user:secret@example.com/mcp', 'https://example.com/mcp?key=secret', 'https://example.com/mcp#secret']) assert.throws(() => normalizeMcpConfig({ ...config, endpoint }));
  assert.throws(() => normalizeMcpConfig({ ...config, apiKey: 'fake' }));
  assert.equal(normalizeMcpConfig(config).auth, 'x-api-key');
});

test('JSON request uses correct headers, unique matching ID, redacts nested echoed credential', async () => {
  const result = await mcpRequest(config, 'tools/list', {}, { fetchImpl: async (url, req) => {
    assert.equal(url, config.endpoint); assert.equal(req.redirect, 'error'); assert.equal(req.headers['X-API-Key'], process.env[envName]);
    assert.equal(req.headers.Accept, 'application/json, text/event-stream');
    return reply(req, { tools: [], nested: [process.env[envName]] });
  } });
  assert.deepEqual(result.nested, ['[REDACTED]']);
});

test('SSE handles byte chunks, UTF8, CRLF, multi-data, notifications and unrelated IDs', async () => {
  let cancelled = false;
  const result = await mcpRequest({ ...config, auth: 'bearer' }, 'tools/list', {}, { fetchImpl: async (url, req) => {
    assert.equal(req.headers.Authorization, `Bearer ${process.env[envName]}`);
    const id = JSON.parse(req.body).id;
    const text = ': keepalive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: {"jsonrpc":"2.0","id":"other","result":{}}\r\n\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":' + JSON.stringify(id) + ',"result":{"message":"中文"}}\r\n\r\n';
    const bytes = new TextEncoder().encode(text); let n = 0;
    return new Response(new ReadableStream({ pull(controller) { if (n < bytes.length) controller.enqueue(bytes.subarray(n, ++n)); }, cancel() { cancelled = true; } }), { headers: { 'content-type': 'text/event-stream' } });
  } });
  assert.equal(result.message, '中文'); assert.equal(cancelled, true);
});

test('pagination preserves schemas, filters query whitelist, rejects repeating cursors', async () => {
  let n = 0;
  const options = { fetchImpl: async (url, req) => { n++; return reply(req, { tools: [{ name: n === 1 ? 'search_code' : 'create_guilei_form', inputSchema: { type: 'object' } }], ...(n === 1 ? { nextCursor: 'two' } : {}) }); } };
  const result = await listMcpTools({ ...config, readOnly: true }, options);
  assert.equal(n, 2); assert.deepEqual(result.tools.map(t => t.name), ['search_code']);
  await assert.rejects(listMcpTools(config, { fetchImpl: async (url, req) => reply(req, { tools: [], nextCursor: 'repeat' }) }), /游标/);
});

test('HTTP, RPC, invalid ID and malformed tool success fail; no retry or key leak', async () => {
  for (const mode of ['http', 'rpc', 'id', 'invalid']) {
    let n = 0;
    await assert.rejects(mcpRequest(config, 'tools/call', {}, { fetchImpl: async (url, req) => {
      n++; if (mode === 'http') return new Response(process.env[envName], { status: 401 });
      const packet = mode === 'rpc' ? { jsonrpc: '2.0', id: JSON.parse(req.body).id, error: { code: -32602, message: process.env[envName] } } : mode === 'id' ? { jsonrpc: '2.0', id: 'wrong', result: {} } : {};
      return new Response(JSON.stringify(packet), { headers: { 'content-type': 'application/json' } });
    } }), e => !e.message.includes(process.env[envName]));
    assert.equal(n, 1);
  }
  await assert.rejects(runMcpSkill(skill, { action: 'call', name: 'search_code' }, { fetchImpl: async (url, req) => reply(req, {}) }), /结构/);
});

test('isError preserves MCP result and marks failure; writes never retried', async () => {
  let count = 0;
  const value = { content: [{ type: 'text', text: 'daily_quota_exceeded' }], structuredContent: { reason: 'quota' }, isError: true };
  const result = await runMcpSkill(skill, { action: 'call', name: 'create_guilei_form', arguments: {} }, { fetchImpl: async (url, req) => { count++; return reply(req, value); } });
  assert.equal(count, 1); assert.equal(result.ok, false); assert.equal(result.exitCode, 1); assert.deepEqual(result.result, value);
});

test('read-only whitelist rejects write and unknown before fetch', async () => {
  for (const name of ['create_guilei_form', 'add_guilei_dialog_message', 'unknown']) await assert.rejects(mcpRequest({ ...config, readOnly: true }, 'tools/call', { name }, { fetchImpl: () => assert.fail('must not fetch') }), /只读/);
});

test('abort and timeout do not retry', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(mcpRequest(config, 'tools/list', {}, { signal: controller.signal, fetchImpl: () => assert.fail('must not fetch') }));
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(mcpRequest(config, 'tools/list', {}, { timeoutMs: 10, fetchImpl: (url, req) => new Promise((resolve, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted')))) }), /超时/); }
  finally { clearTimeout(keepAlive); }
});

test('imagePaths encodes object-array with filename; rejects outside, invalid, large images', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-mcp-'));
  try {
    const image = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(300000)]);
    await fs.writeFile(path.join(root, 'front.png'), image);
    let count = 0;
    const options = { workspace: root, fetchImpl: async (url, req) => { count++; const args = JSON.parse(req.body).params.arguments; assert.equal(args.images[0].fileName, 'front.png'); assert.equal(Buffer.from(args.images[0].data, 'base64').length, image.length); return reply(req, { content: [] }); } };
    await runMcpSkill(skill, { action: 'call', name: 'create_guilei_form', imagePaths: ['front.png'] }, options);
    assert.equal(count, 1);
    for (const imagePaths of [[], ['../outside.png'], ['front.png','front.png','front.png','front.png']]) await assert.rejects(runMcpSkill(skill, { action: 'call', name: 'create_guilei_form', imagePaths }, options));
    await fs.writeFile(path.join(root, 'text.png'), 'not-image');
    await assert.rejects(runMcpSkill(skill, { action: 'call', name: 'create_guilei_form', imagePaths: ['text.png'] }, options), /图片/);
    await fs.writeFile(path.join(root, 'large.png'), Buffer.alloc(1048577));
    await assert.rejects(runMcpSkill(skill, { action: 'call', name: 'create_guilei_form', imagePaths: ['large.png'] }, options), /MiB/);
    assert.equal(count, 1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('bundled registry registers both tools, chat only query, no credentials in public lists; edits retained', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-mcp-registry-'));
  try {
    const registry = await new ExternalSkillRegistry({ directory: path.join(root, 'skills'), dataDir: root }).init({ seed: true });
    const full = registry.get('ext_hsci_mcp'); const query = registry.get('ext_hsci_query');
    assert.ok(full); assert.ok(query); assert.equal(full.readOnly, false); assert.equal(query.readOnly, true);
    assert.ok(registry.tools({ readOnlyOnly: true }).some(t => t.function.name === 'ext_hsci_query'));
    assert.ok(!registry.tools({ readOnlyOnly: true }).some(t => t.function.name === 'ext_hsci_mcp'));
    assert.ok(!JSON.stringify(registry.list()).includes(process.env[envName]));
    validateExternalArgs(full, { action: 'call', name: 'create_guilei_form', arguments: { images: [{ data: 'x'.repeat(300000) }] } });
    const plain = normalizeManifest({ name: 'plain_test', description: 'test', command: ['node'], parameters: { type: 'object' } }, root).skill;
    assert.throws(() => validateExternalArgs(plain, { data: 'x'.repeat(300000) }), /200000/);
    await registry.setEnabled('hsci_query', false); assert.equal(registry.get('ext_hsci_query'), null);
    const file = path.join(root, 'skills', 'hsci_mcp', 'README.md'); await fs.writeFile(file, 'user edit');
    await registry.init({ seed: true }); assert.equal(await fs.readFile(file, 'utf8'), 'user edit');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});


test('oversized responses, invalid content types, truncated SSE and missing key fail safely', async () => {
  await assert.rejects(mcpRequest(config, 'tools/list', {}, { fetchImpl: async () => new Response('x'.repeat(8 * 1024 * 1024 + 1), { headers: { 'content-type': 'application/json' } }) }), /8 MiB/);
  await assert.rejects(mcpRequest(config, 'tools/list', {}, { fetchImpl: async () => new Response('<html>error</html>', { headers: { 'content-type': 'text/html' } }) }), /JSON 或 SSE/);
  await assert.rejects(mcpRequest(config, 'tools/list', {}, { fetchImpl: async () => new Response(': heartbeat\n\n', { headers: { 'content-type': 'text/event-stream' } }) }), /最终响应/);
  await assert.rejects(mcpRequest({ ...config, apiKeyEnv: 'HARNESS_MCP_NONEXISTENT_TEST_KEY_77' }, 'tools/list', {}, { fetchImpl: () => assert.fail('no key means no fetch') }), /环境变量/);
});

test('direct base64 images enforce documented object-array, magic and size before request', async () => {
  const params = { name: 'create_guilei_form', arguments: {} };
  for (const images of [[], ['eA=='], [{ fileName: '../secret.png', data: 'eA==' }], [{ fileName: 'x.png', data: 'eA==' }], [{ fileName: 'x.png', data: 'x'.repeat(1400000) }]]) {
    await assert.rejects(mcpRequest(config, 'tools/call', { ...params, arguments: { images } }, { fetchImpl: () => assert.fail('invalid image must not upload') }));
  }
});
