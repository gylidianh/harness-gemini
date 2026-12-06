// Independent integration tests: localhost only, synthetic credentials, isolated data.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ExternalSkillRegistry, normalizeManifest } from '../app/server/external-skills.mjs';
import { planToolExecution, executeTool } from '../app/server/tools.mjs';
import { startServer } from '../app/server/index.mjs';

const root = await mkdtemp(path.join(tmpdir(), 'harness-hsci-independent-'));
const workspace = path.join(root, 'workspace');
const directory = path.join(root, 'skills');
await mkdir(workspace); await mkdir(directory);
const envName = 'HARNESS_HSCI_INDEPENDENT_TEST_KEY';
const previous = process.env[envName];
const secret = 'synthetic-hsci-test-secret-not-real';
process.env[envName] = secret;
const seen = [];
const upstream = createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  seen.push({ body, headers: req.headers });
  let result;
  if (body.method === 'tools/list') result = body.params.cursor ? { tools: [{ name: 'create_guilei_form', inputSchema: { type: 'object' } }] } : { tools: [{ name: 'search_code', inputSchema: { type: 'object' } }], nextCursor: 'page-two' };
  else if (body.params.arguments?.keywords === 'quota') result = { isError: true, content: [{ type: 'text', text: 'daily_quota_exceeded: mock quota' }] };
  else if (body.params.arguments?.keywords === 'echo') result = { content: [{ type: 'text', text: secret }], structuredContent: { echo: secret } };
  else result = { content: [{ type: 'text', text: '查询成功' }], structuredContent: { items: [{ code: '0101210010' }] } };
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${upstream.address().port}/mcp/rpc`;
const manifest = {
  name: 'hsci_test', description: 'Independent HSCIQ MCP test', transport: 'mcp',
  mcp: { endpoint, apiKeyEnv: envName, auth: 'x-api-key' }, readOnly: false, timeoutMs: 5000,
  parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'call'] }, name: { type: 'string' }, arguments: { type: 'object' }, imagePaths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 } }, required: ['action'], additionalProperties: false }
};
await mkdir(path.join(directory, 'hsci_test'));
await writeFile(path.join(directory, 'hsci_test', 'skill.json'), JSON.stringify(manifest));
let app;
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`PASS ${name}`); }
try {
  const registry = await new ExternalSkillRegistry({ directory, dataDir: root }).init();
  await test('MCP manifest registers through actual external registry', () => {
    assert.equal(registry.list().errors.length, 0); assert.ok(registry.get('ext_hsci_test'));
    assert.equal(normalizeManifest(manifest, directory).skill.transport, 'mcp');
  });
  await test('write-capable MCP hidden in chat and requires smart approval', async () => {
    assert.equal(registry.tools({ readOnlyOnly: true }).length, 0);
    const plan = await planToolExecution('ext_hsci_test', { action: 'call', name: 'create_guilei_form', arguments: {} }, { workspace, approvalMode: 'smart', externalSkills: registry });
    assert.equal(plan.requiresApproval, true); assert.equal(seen.length, 0);
  });
  const call = args => executeTool('ext_hsci_test', args, { workspace, externalSkills: registry, access: { allowExternal: false } });
  await test('tools/list reaches HTTP transport and follows pagination', async () => {
    const out = await call({ action: 'list' }); assert.equal(out.result.tools.length, 2);
    assert.equal(seen[0].headers['x-api-key'], secret); assert.match(seen[0].headers.accept, /text\/event-stream/);
  });
  await test('successful result preserves structured fields and Unicode', async () => {
    const out = await call({ action: 'call', name: 'search_code', arguments: { keywords: '活马', country: 'CN' } });
    assert.equal(out.result.structuredContent.items[0].code, '0101210010'); assert.equal(out.result.content[0].text, '查询成功');
  });
  await test('HTTP 200 MCP isError remains a failed result without retry', async () => {
    const before = seen.length;
    const out = await call({ action: 'call', name: 'search_code', arguments: { keywords: 'quota' } });
    assert.equal(out.ok, false); assert.equal(out.exitCode, 1); assert.equal(out.result.isError, true); assert.equal(seen.length, before + 1);
  });
  await test('upstream credential echo cannot escape in tool results', async () => {
    const out = await call({ action: 'call', name: 'search_code', arguments: { keywords: 'echo' } });
    assert.equal(JSON.stringify(out).includes(secret), false);
  });
  await test('imagePaths uploads documented objects without provider base64 arguments', async () => {
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAusAAAAASUVORK5CYII=', 'base64');
    await writeFile(path.join(workspace, 'sample.png'), image);
    await call({ action: 'call', name: 'create_guilei_form', arguments: { productNameCn: '测试产品' }, imagePaths: ['sample.png'] });
    const images = seen.at(-1).body.params.arguments.images;
    assert.equal(images[0].fileName, 'sample.png'); assert.equal(images[0].data, image.toString('base64'));
  });
  await test('outside-workspace image refused before HTTP request', async () => {
    await writeFile(path.join(root, 'private.png'), 'private'); const before = seen.length;
    await assert.rejects(() => call({ action: 'call', name: 'create_guilei_form', arguments: { productNameCn: 'test' }, imagePaths: ['../private.png'] }));
    assert.equal(seen.length, before);
  });
  await test('disabled MCP skill cannot execute', async () => {
    await registry.setEnabled('hsci_test', false); const before = seen.length;
    await assert.rejects(() => call({ action: 'list' })); assert.equal(seen.length, before);
    await registry.setEnabled('hsci_test', true);
  });
  await test('real app API lists MCP configuration without credentials', async () => {
    app = await startServer({ port: 0, dataDir: path.join(root, 'appdata'), defaultWorkspace: workspace, externalSkillsDir: directory, seedExternalSkills: false });
    const response = await fetch(`http://127.0.0.1:${app.address().port}/api/external-skills`);
    assert.equal(response.status, 200); const body = await response.text(); assert.ok(body.includes('hsci_test')); assert.equal(body.includes(secret), false);
  });
  console.log(`${passed}/${passed} independent integration checks passed`);
} finally {
  await app?.stop(); await new Promise(resolve => upstream.close(resolve));
  if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous;
  await rm(root, { recursive: true, force: true });
}
