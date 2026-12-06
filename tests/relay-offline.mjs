// Offline proof for the remote relay batch: no model, no network, no Electron.
//
// Covers the four things that decide whether this is safe to ship:
//   1. a paired phone sees a bounded snapshot and nothing else;
//   2. an approval travels back and reaches the same loopback route the desktop uses;
//   3. a replayed frame cannot approve twice;
//   4. the dispatch gates refuse by default, refuse in full-access mode, and accept otherwise.
//
// Run: node tests/relay-offline.mjs

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startRelay } from '../relay-server/server.mjs';
import { createControlPlane } from '../app/server/control-plane.mjs';
import { createRelayClient } from '../app/desktop/relay-client.mjs';
import {
  MAX_ENVELOPE_BYTES, deriveDeviceKey, envelopeBytes, open, randomSecret, seal,
} from '../app/shared/relay-protocol.mjs';

const checks = [];
function check(name, ok, note = '') {
  checks.push({ name, ok: Boolean(ok), ...(note ? { note: String(note).slice(0, 300) } : {}) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function waitFor(predicate, { timeout = 8_000, interval = 25 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  return false;
}

/** Minimal SSE consumer; the desktop and the phone page have their own copies. */
async function openStream(url, headers, onEvent) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let split;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          let event = 'message';
          const data = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          if (data.length) onEvent(event, JSON.parse(data.join('\n')));
        }
      }
    } catch { /* aborted by the test */ }
  })();
  return { close: () => controller.abort() };
}

const sessionId = randomUUID();
const approvalId = randomUUID();
const questionId = randomUUID();
const calls = [];
let approvalMode = 'ask';
let dispatchText = '';

const idleSessionId = randomUUID();
const sessions = new Map([
  [sessionId, { id: sessionId, title: '整理报关单', messages: [] }],
  [idleSessionId, { id: idleSessionId, title: '空会话', messages: [] }],
]);
const harness = {
  runs: new Map([[sessionId, {
    id: sessionId,
    messageId: randomUUID(),
    text: '整理一下报关单',
    mode: 'agent',
    finished: false,
    assistant: {
      status: 'running',
      tools: [{
        name: 'run_command',
        args: { command: 'node --check policy.mjs' },
        status: 'waiting',
        approvalId,
        approvalReason: '在项目目录运行命令',
      }],
    },
  }]]),
  approvals: { pending: new Map([[approvalId, { id: approvalId, runId: sessionId, decide() {} }]]) },
  questions: {
    pending: new Map([[questionId, {
      item: { id: questionId, sessionId, question: '用哪个箱型？', options: ['40HQ', '20GP'], status: 'pending' },
    }]]),
  },
  store: {
    get settings() { return { approvalMode }; },
    getSession: async id => {
      const session = sessions.get(id);
      if (!session) throw Object.assign(new Error('会话不存在。'), { status: 404 });
      return session;
    },
  },
};

// --- fake loopback service: the same four routes the desktop interface calls ---------------
const upstream = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    calls.push({ route: req.url, body });
    if (/^\/api\/approvals\//.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ accepted: true })); return; }
    if (/\/questions\/[0-9a-f-]+\/answer$/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ accepted: true })); return; }
    if (/\/stop$/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ stopped: true })); return; }
    if (/\/messages$/.test(req.url)) {
      dispatchText = body.text ?? '';
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: '没有这个接口。' }));
  });
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${upstream.address().port}`;

const dataDir = await mkdtemp(path.join(tmpdir(), 'relay-audit-'));

// --- relay + desktop ------------------------------------------------------------------------
const secret = randomSecret(32);
const relay = await startRelay({ port: 0, relayToken: 'relay-token-for-tests', pairCodeHash: sha256(secret) });

const client = createRelayClient({
  origin,
  harness,
  dataDir,
  config: { enabled: true, url: relay.url, relayToken: 'relay-token-for-tests', pairSecret: secret, devices: [] },
});
client.start();
check('desktop opens the outbound link', await waitFor(() => relay.stats().desktop));

// --- phone: pair, then read the snapshot ----------------------------------------------------
const paired = await fetch(new URL('/pair', relay.url), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ codeHash: sha256(secret) }),
});
const device = await paired.json();
check('pairing accepts the secret digest', paired.status === 201 && Boolean(device.deviceId), `status ${paired.status}`);

const key = await deriveDeviceKey(secret, device.deviceId);
let snapshot = null;
const phoneStream = await openStream(
  new URL(`/phone/stream?deviceId=${device.deviceId}`, relay.url),
  { authorization: `Bearer ${device.token}`, accept: 'text/event-stream' },
  async (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    try {
      const message = await open(key, data.envelope);
      if (message.type === 'pending.snapshot') snapshot = message.payload;
    } catch { /* asserted separately */ }
  },
);
check('phone receives a sealed snapshot', await waitFor(() => snapshot !== null));

if (snapshot) {
  check('snapshot carries the pending approval', snapshot.approvals.length === 1, JSON.stringify(snapshot.approvals[0] ?? {}).slice(0, 200));
  check('snapshot carries the waiting question', snapshot.questions.length === 1);
  check('snapshot carries the live run', snapshot.live.length === 1 && snapshot.live[0].state === 'waiting');
  check('approval preview is the command, not an argument dump', snapshot.approvals[0].preview === 'node --check policy.mjs');
}

async function invoke(envelope) {
  const response = await fetch(new URL('/phone/invoke', relay.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ deviceId: device.deviceId, envelope }),
  });
  return response.status;
}

// A reply arrives on the same stream the snapshot used.
const replies = new Map();
phoneStream.close();
const phone2 = await openStream(
  new URL(`/phone/stream?deviceId=${device.deviceId}`, relay.url),
  { authorization: `Bearer ${device.token}`, accept: 'text/event-stream' },
  async (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    try {
      const message = await open(key, data.envelope);
      if (message.type === 'result') replies.set(message.payload.replyTo, message.payload);
      if (message.type === 'pending.snapshot') snapshot = message.payload;
    } catch { /* asserted separately */ }
  },
);

const approvalEnvelope = await seal(key, 'invoke', {
  action: 'approval.decide',
  params: { approvalId, sessionId, approved: true },
});
await invoke(approvalEnvelope);
check('approval reaches the loopback route', await waitFor(() => calls.some(call => call.route === `/api/approvals/${approvalId}`)));
check('approval decision is passed through', calls.find(call => call.route === `/api/approvals/${approvalId}`)?.body.approved === true);
check('phone gets a result', await waitFor(() => replies.get(approvalEnvelope.id)?.ok === true));

// --- replay: the same sealed bytes a second time --------------------------------------------
const before = calls.filter(call => call.route === `/api/approvals/${approvalId}`).length;
await invoke(approvalEnvelope);
const replayed = await waitFor(() => [...replies.values()].some(reply => reply.replyTo === approvalEnvelope.id && reply.ok === false));
check('a replayed frame is refused', replayed);
await new Promise(resolve => setTimeout(resolve, 200));
check('a replayed frame never reaches the app twice',
  calls.filter(call => call.route === `/api/approvals/${approvalId}`).length === before);

// --- wrong key ------------------------------------------------------------------------------
const foreign = await deriveDeviceKey(randomSecret(32), device.deviceId);
let foreignFailed = false;
try { await open(foreign, approvalEnvelope); } catch { foreignFailed = true; }
check('a device without the pairing secret cannot open a frame', foreignFailed);

// --- relay refuses oversized bodies ---------------------------------------------------------
const huge = { v: 1, id: randomUUID(), ts: new Date().toISOString(), type: 'invoke', iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(MAX_ENVELOPE_BYTES) };
check('an oversized envelope is rejected at the relay', (await invoke(huge)) === 400);

// --- dispatch gates, exercised on the control plane directly --------------------------------
const planeOff = createControlPlane({ harness, origin, dataDir, dispatchEnabled: false });
let refusedOff = '';
try { await planeOff.execute({ action: 'task.dispatch', params: { sessionId, text: '跑一下' }, deviceId: 'test' }); }
catch (error) { refusedOff = error.message; }
check('dispatch is refused while it is switched off', /未开启/.test(refusedOff), refusedOff);

const planeOn = createControlPlane({ harness, origin, dataDir, dispatchEnabled: true });
approvalMode = 'full';
let refusedFull = '';
try { await planeOn.execute({ action: 'task.dispatch', params: { sessionId: idleSessionId, text: '跑一下' }, deviceId: 'test' }); }
catch (error) { refusedFull = error.message; }
check('dispatch is refused in full-access mode', /完整访问模式/.test(refusedFull), refusedFull);

approvalMode = 'ask';
let accepted = null;
try { accepted = await planeOn.execute({ action: 'task.dispatch', params: { sessionId: idleSessionId, text: '把报关单核对一遍', mode: 'agent' }, deviceId: 'test' }); }
catch (error) { refusedFull = error.message; }
check('dispatch is accepted in ask mode', accepted?.accepted === true, refusedFull);
check('dispatch reaches the messages route', await waitFor(() => dispatchText === '把报关单核对一遍'));

let unknownSession = '';
try { await planeOn.execute({ action: 'task.dispatch', params: { sessionId: randomUUID(), text: 'x' }, deviceId: 'test' }); }
catch (error) { unknownSession = error.message; }
check('dispatch to an unknown session is refused', /会话不存在/.test(unknownSession), unknownSession);

// --- audit trail ----------------------------------------------------------------------------
await new Promise(resolve => setTimeout(resolve, 200));
let audit = '';
try { audit = await readFile(path.join(dataDir, 'remote-audit.jsonl'), 'utf8'); } catch { /* reported below */ }
check('audit trail is written locally', audit.includes('approval.decide') && audit.includes('task.dispatch'));
check('audit trail keeps no api key or tool output', !/sk-|apiKey|Authorization/i.test(audit));

// --- protocol cap ----------------------------------------------------------------------------
const sealedSnapshot = await seal(key, 'pending.snapshot', snapshot ?? {});
check('a snapshot fits one envelope', envelopeBytes(sealedSnapshot) <= MAX_ENVELOPE_BYTES, `${envelopeBytes(sealedSnapshot)} bytes`);

phone2.close();
client.stop();
await relay.close();
await new Promise(resolve => upstream.close(resolve));

const failed = checks.filter(item => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) { console.log(JSON.stringify(failed, null, 2)); process.exit(1); }
process.exit(0);
