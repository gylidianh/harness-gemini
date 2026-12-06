// Real chat/tool loop against isolated local mock model and MCP servers.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { startServer } from '../app/server/index.mjs';
const root = await mkdtemp(path.join(tmpdir(), 'hsci-chat-live-'));
const env = 'HSCI_CHAT_LIVE_TEST_KEY', old = process.env[env];
process.env[env] = 'synthetic-chat-live-key';
const requests = [], modelCalls = [];
const json = { 'Content-Type': 'application/json' };
const mcp = createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks)); requests.push(body);
  res.writeHead(200, json); res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '独立海关查询结果' }], structuredContent: { code: '0101210010' } } }));
});
const model = createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks)); modelCalls.push(body);
  const hasResult = body.messages.some(m => m.role === 'tool');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const delta = hasResult ? { content: '查询完成：0101210010' } : { tool_calls: [{ index: 0, id: 'call_hsci_live', type: 'function', function: { name: 'ext_hsci_query', arguments: JSON.stringify({ action: 'call', name: 'search_code', arguments: { keywords: '活马', country: 'CN' } }) } }] };
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: hasResult ? 'stop' : 'tool_calls' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
});
let server;
try {
  await Promise.all([new Promise(r => mcp.listen(0, '127.0.0.1', r)), new Promise(r => model.listen(0, '127.0.0.1', r))]);
  const skills = path.join(root, 'skills'), workspace = path.join(root, 'workspace');
  await mkdir(workspace); await mkdir(skills);
  for (const name of ['hsci_query', 'hsci_mcp']) {
    const manifest = JSON.parse(await readFile(new URL(`../app/server/external-skill-samples/${name}/skill.json`, import.meta.url), 'utf8'));
    manifest.mcp.endpoint = `http://127.0.0.1:${mcp.address().port}/mcp/rpc`; manifest.mcp.apiKeyEnv = env;
    await mkdir(path.join(skills, name)); await writeFile(path.join(skills, name, 'skill.json'), JSON.stringify(manifest));
  }
  server = await startServer({ port: 0, dataDir: path.join(root, 'data'), defaultWorkspace: workspace, externalSkillsDir: skills, seedExternalSkills: false });
  const base = `http://127.0.0.1:${server.address().port}`;
  const settings = await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ protocol: 'chat', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'fake-model-key', chatModel: 'mock-chat', agentModel: 'mock-chat', approvalMode: 'smart', workspace }) });
  assert.equal(settings.status, 200);
  const session = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: '{}' })).json();
  const response = await fetch(`${base}/api/sessions/${session.id ?? session.session.id}/messages`, { method: 'POST', headers: json, signal: AbortSignal.timeout(20000), body: JSON.stringify({ text: '用HSCIQ查询活马编码', mode: 'chat' }) });
  assert.equal(response.status, 200); const stream = await response.text();
  assert.match(stream, /event: done/); assert.match(stream, /0101210010/);
  assert.equal(requests.length, 1); assert.equal(requests[0].params.name, 'search_code');
  const names = modelCalls[0].tools.map(t => t.function.name);
  assert.ok(names.includes('ext_hsci_query')); assert.ok(!names.includes('ext_hsci_mcp'));
  const toolResult = modelCalls.at(-1).messages.find(m => m.role === 'tool');
  assert.match(JSON.stringify(toolResult), /独立海关查询结果/);
  assert.equal(JSON.stringify(modelCalls).includes(process.env[env]), false);
  console.log('PASS real chat: read-only discovery → model tool call → MCP HTTP → structured result → final answer; write tool hidden; no credential leakage');
} finally {
  await server?.stop(); await Promise.all([new Promise(r => mcp.close(r)), new Promise(r => model.close(r))]);
  if (old === undefined) delete process.env[env]; else process.env[env] = old;
  await rm(root, { recursive: true, force: true });
}
