import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDirectHost } from '../app/server/remote-direct.mjs';
import { deriveDeviceKey, randomSecret, seal, sealPlain, open, openPlain } from '../app/shared/relay-protocol.mjs';

const dir = await mkdtemp(path.join(tmpdir(), 'harness-http-rpc-'));
const deviceId = randomUUID(), sessionId = randomUUID(), approvalId = randomUUID();
const token = randomSecret(), pairSecret = randomSecret();
const key = await deriveDeviceKey(pairSecret, deviceId);
let writes = 0, delayed = false;
const config = { enabled: true, pairSecret, allowPlainLan: true, devices: [{ deviceId, token, transport: 'plain' }] };
const harness = {
  runs: new Map(),
  approvals: { pending: new Map([[approvalId, { runId: sessionId }]]) },
  questions: { pending: new Map() },
  store: { async listSessions() { if (delayed) await new Promise(r => setTimeout(r, 30)); return [{ id: sessionId, title: 'RPC-only session' }]; } },
};
const host = createDirectHost({ origin: 'http://127.0.0.1:1', harness, dataDir: dir, config, host: '127.0.0.1', pollMs: 100_000,
  fetchImpl: async () => { writes += 1; return new Response(JSON.stringify({ accepted: true }), { status: 200 }); },
});
let count = 0;
function check(name) { count += 1; console.log(`ok ${count} - ${name}`); }
try {
  await host.start({ listenPort: 0 });
  const base = `http://127.0.0.1:${host.describe().port}`;
  const health = await (await fetch(`${base}/healthz`)).json();
  assert.equal(health.mode, 'direct'); assert.equal(health.rpcVersion, 1); check('HTTP RPC capability advertised');
  async function request(envelope, options = {}) {
    const response = await fetch(`${base}/phone/invoke`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token ?? token}` },
      body: JSON.stringify({ deviceId, envelope, replyMode: 'http', ...options.body }) });
    return { response, data: await response.json() };
  }
  async function rpc(plain, action = 'sessions.list', params = {}) {
    const envelope = plain ? sealPlain('invoke', { action, params }) : await seal(key, 'invoke', { action, params });
    const { response, data } = await request(envelope);
    assert.equal(response.status, 200); assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(data.envelope.plain === true, plain);
    const result = plain ? openPlain(data.envelope) : await open(key, data.envelope);
    assert.equal(result.type, 'result'); assert.equal(result.payload.replyTo, envelope.id);
    return result.payload;
  }
  for (const plain of [true, false]) {
    const result = await rpc(plain);
    assert.equal(result.ok, true); assert.equal(result.data.sessions[0].sessionId, sessionId);
    assert.equal((await rpc(plain, 'pending.list')).ok, true);
    check(`${plain ? 'plain' : 'sealed'} sessions and snapshots work with no SSE connection`);
    const error = await rpc(plain, 'invalid.action');
    assert.equal(error.ok, false); assert.equal(typeof error.message, 'string');
    check(`${plain ? 'plain' : 'sealed'} business error is in result envelope`);
  }
  delayed = true;
  await Promise.all(Array.from({ length: 8 }, (_, i) => rpc(i % 2 === 0)));
  check('mixed concurrent requests retain their own framing');
  assert.equal(host.outboxDepths()[deviceId], 0); check('RPC does not enqueue SSE replies');
  const write = sealPlain('invoke', { action: 'approval.decide', params: { approvalId, approved: true } });
  assert.equal((await request(write)).response.status, 200);
  assert.equal((await request(write)).response.status, 409);
  assert.equal(writes, 1); check('write executes once; replay returns 409');
  assert.equal((await request(sealPlain('invoke', { action: 'pending.list' }), { token: randomSecret() })).response.status, 401);
  check('wrong token cannot read snapshot');
  const legacy = await request(sealPlain('invoke', { action: 'sessions.list' }), { body: { replyMode: undefined } });
  assert.equal(legacy.response.status, 202);
  await new Promise(r => setTimeout(r, 60)); assert.equal(host.outboxDepths()[deviceId], 1);
  check('legacy requests retain 202 and queued SSE results');
  config.allowPlainLan = false;
  for (const suffix of ['&transport=plain', '']) {
    const response = await fetch(`${base}/phone/stream?deviceId=${deviceId}${suffix}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 403); await response.text();
  }
  assert.equal((await request(sealPlain('invoke', { action: 'pending.list' }))).response.status, 400);
  assert.equal((await rpc(false)).ok, true); check('disabling plain rejects old plain SSE/invoke but permits sealed RPC');
  host.revoke(deviceId);
  assert.equal((await request(await seal(key, 'invoke', { action: 'sessions.list' }))).response.status, 401);
  check('revoked device returns 401');
  console.log(`PASS ${count} HTTP RPC checks`);
} finally { await host.stop(); await rm(dir, { recursive: true, force: true }); }
