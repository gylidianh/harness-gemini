// The reply that used to be thrown away: a request that lands before the phone's event stream.
//
// The phone cannot await a socket it is still opening, so `begin()` sends `pending.list` and
// `sessions.list` while `/phone/stream` is still in flight. The host used to answer those
// requests with `202` and then drop the reply on the floor because there was no stream to write
// to — which is why the session tab stayed on "暂无会话" until a revoke forced the page to
// reconnect and ask again. This file pins the fix down:
//
//   (a) a reply produced with no stream is queued and delivered when the stream opens;
//   (b) several queued replies are replayed in the order they were produced;
//   (c) the queue is bounded at 32 and drops the oldest, with a log line, without throwing;
//   (d) a phone that paired over the tunnel and then opens the LAN address gets *plaintext*
//       frames (re-sealed at delivery time), never an envelope it cannot open;
//   (e) revoking a device clears its queue — nothing leaks to whoever pairs next;
//   (f) with a live stream nothing changes: the reply goes out once and is not left queued.
//
// Run: node tests/remote-plain-reply.mjs

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDirectHost } from '../app/server/remote-direct.mjs';
import {
  deriveDeviceKey, isPlainEnvelope, openPlain, randomSecret, seal, sealPlain,
} from '../app/shared/relay-protocol.mjs';

const results = [];
const check = (name, ok, note = '') => {
  results.push({ name, ok: Boolean(ok), note: String(note ?? '') });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
};

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

async function waitFor(predicate, { timeout = 8_000, interval = 25 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  return false;
}

/** Minimal SSE consumer, the same shape the phone page uses: hello, message, ping. */
async function openStream(url, headers, onEvent) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const events = [];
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
          if (!data.length) continue;
          events.push(event);
          await onEvent(event, JSON.parse(data.join('\n')));
        }
      }
    } catch { /* aborted by the test */ }
  })();
  return { events, close: () => controller.abort() };
}

// --- a harness that looks like the real one ---------------------------------------------------
const firstSession = randomUUID();
const secondSession = randomUUID();
const harness = {
  runs: new Map(),
  approvals: { pending: new Map() },
  questions: { pending: new Map() },
  store: {
    get settings() { return { approvalMode: 'ask' }; },
    listSessions: async () => [
      { id: firstSession, title: '整理报关单', updatedAt: '2026-02-01T10:00:00.000Z' },
      { id: secondSession, title: '核对提单', updatedAt: '2026-02-01T09:00:00.000Z' },
    ],
    getSession: async () => { throw Object.assign(new Error('会话不存在。'), { status: 404 }); },
  },
};

const upstream = createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ accepted: true }));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${upstream.address().port}`;

const dataDir = await mkdtemp(path.join(tmpdir(), 'harness-reply-'));
const secret = randomSecret(32);

/** One listener with its own config, its own device table and its own pairing limiter. */
async function startHost() {
  const config = {
    enabled: true, mode: 'direct', pairSecret: secret, devices: [],
    dispatchEnabled: false, allowPlainLan: true,
  };
  const logs = [];
  const host = createDirectHost({
    origin, harness, dataDir,
    config: () => config,
    onPaired: async device => { config.devices.push(device); },
    log: entry => { logs.push(String(entry)); },
  });
  await host.start({ listenPort: 0 });
  return { config, host, logs, base: `http://127.0.0.1:${host.describe().port}` };
}

const auth = token => ({ authorization: `Bearer ${token}`, accept: 'text/event-stream' });

const pairDevice = async (base, transport) => (await fetch(`${base}/pair`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ codeHash: sha256(secret), transport }),
})).json();

const sendInvoke = async (base, device, envelope) => (await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
  body: JSON.stringify({ deviceId: device.deviceId, envelope }),
})).status;

const plainRequest = (action, params = {}) => sealPlain('invoke', { action, params });

const lan = await startHost();
const { host, base } = lan;

// --- (a) a reply produced before the stream exists --------------------------------------------
const deviceA = await pairDevice(base, 'plain');
check('(a) a LAN phone pairs on the plaintext transport', deviceA.transport === 'plain' && Boolean(deviceA.deviceId));
check('(a) a freshly paired phone starts with an empty queue',
  host.outboxDepths()[deviceA.deviceId] === 0, JSON.stringify(host.outboxDepths()));

const aEnvelope = plainRequest('sessions.list');
check('(a) a request with no stream is answered 202 at once', (await sendInvoke(base, deviceA, aEnvelope)) === 202);
check('(a) the reply waits in the queue instead of being dropped',
  await waitFor(() => host.outboxDepths()[deviceA.deviceId] === 1), `depth ${host.outboxDepths()[deviceA.deviceId]}`);

const repliesA = new Map();
const seenA = new Map();
const framingA = [];
const streamA = await openStream(
  `${base}/phone/stream?deviceId=${deviceA.deviceId}&transport=plain`,
  auth(deviceA.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    const plain = isPlainEnvelope(data.envelope);
    framingA.push(plain ? 'plain' : 'sealed');
    if (!plain) return;
    const message = openPlain(data.envelope);
    if (message.type !== 'result') return;
    repliesA.set(message.payload.replyTo, message.payload);
    seenA.set(message.payload.replyTo, (seenA.get(message.payload.replyTo) ?? 0) + 1);
  },
);
check('(a) the queued reply arrives once the stream is up',
  await waitFor(() => repliesA.has(aEnvelope.id)), `got ${repliesA.size}`);
check('(a) hello is the first frame, ahead of the replayed reply',
  streamA.events[0] === 'hello' && streamA.events[1] === 'message', streamA.events.join(','));
const replyA = repliesA.get(aEnvelope.id);
check('(a) the reply is the conversation list the page needs',
  replyA?.ok === true && replyA.data?.sessions?.length === 2,
  JSON.stringify(replyA?.data?.sessions ?? []).slice(0, 160));
check('(a) the reply points back at the request id', replyA?.replyTo === aEnvelope.id);
check('(a) every replayed frame is one this page can open',
  framingA.length > 0 && framingA.every(kind => kind === 'plain'), framingA.join(','));
check('(a) the queue is empty once it has been replayed',
  await waitFor(() => host.outboxDepths()[deviceA.deviceId] === 0), `depth ${host.outboxDepths()[deviceA.deviceId]}`);

// --- (b) two requests before the stream, replayed in order ------------------------------------
const deviceB = await pairDevice(base, 'plain');
const bFirst = plainRequest('sessions.list');
check('(b) the first offline request is accepted', (await sendInvoke(base, deviceB, bFirst)) === 202);
check('(b) the first reply is queued', await waitFor(() => host.outboxDepths()[deviceB.deviceId] === 1));
const bSecond = plainRequest('pending.list');
check('(b) the second offline request is accepted', (await sendInvoke(base, deviceB, bSecond)) === 202);
check('(b) both replies are queued', await waitFor(() => host.outboxDepths()[deviceB.deviceId] === 2),
  `depth ${host.outboxDepths()[deviceB.deviceId]}`);

const orderB = [];
const repliesB = new Map();
const streamB = await openStream(
  `${base}/phone/stream?deviceId=${deviceB.deviceId}&transport=plain`,
  auth(deviceB.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope || !isPlainEnvelope(data.envelope)) return;
    const message = openPlain(data.envelope);
    if (message.type !== 'result') return;
    orderB.push(message.payload.replyTo);
    repliesB.set(message.payload.replyTo, message.payload);
  },
);
check('(b) both queued replies arrive', await waitFor(() => repliesB.size === 2), `got ${repliesB.size}`);
check('(b) they arrive in the order they were produced',
  orderB.join(',') === [bFirst.id, bSecond.id].join(','), orderB.join(','));
check('(b) the first one is still the conversation list',
  repliesB.get(bFirst.id)?.data?.sessions?.length === 2);
check('(b) the second one is still the pending set',
  repliesB.get(bSecond.id)?.ok === true && Array.isArray(repliesB.get(bSecond.id)?.data?.live));

// --- (c) the queue is bounded ------------------------------------------------------------------
const deviceC = await pairDevice(base, 'plain');
const sentC = [];
const acceptedC = [];
for (let index = 0; index < 40; index += 1) {
  const envelope = plainRequest('pending.list');
  sentC.push(envelope.id);
  acceptedC.push(await sendInvoke(base, deviceC, envelope));
}
check('(c) forty requests with no stream are all accepted',
  acceptedC.length === 40 && acceptedC.every(status => status === 202), acceptedC.join(','));
check('(c) the queue stops at 32 entries', await waitFor(() => host.outboxDepths()[deviceC.deviceId] === 32),
  `depth ${host.outboxDepths()[deviceC.deviceId]}`);
await new Promise(resolve => setTimeout(resolve, 200));
check('(c) it stays at 32, and nothing threw', host.outboxDepths()[deviceC.deviceId] === 32,
  `depth ${host.outboxDepths()[deviceC.deviceId]}`);
check('(c) dropping the oldest is written to the log',
  lan.logs.some(line => /outbox full/.test(line)), lan.logs.filter(line => /outbox/.test(line)).slice(-1).join(''));

const replayedC = [];
const streamC = await openStream(
  `${base}/phone/stream?deviceId=${deviceC.deviceId}&transport=plain`,
  auth(deviceC.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope || !isPlainEnvelope(data.envelope)) return;
    const message = openPlain(data.envelope);
    if (message.type === 'result') replayedC.push(message.payload.replyTo);
  },
);
check('(c) exactly the 32 newest replies are replayed', await waitFor(() => replayedC.length === 32),
  `got ${replayedC.length}`);
check('(c) the oldest replies are the ones that went', !replayedC.includes(sentC[0]) && !replayedC.includes(sentC[7]),
  `kept ${replayedC.length}, oldest present: ${replayedC.includes(sentC[0])}`);
check('(c) the newest reply survived', replayedC.includes(sentC[sentC.length - 1]));

// --- (d) a phone that moves from the tunnel to the LAN ------------------------------------------
const lan2 = await startHost();
const deviceD = await pairDevice(lan2.base, 'sealed');
check('(d) a phone can pair on the sealed transport', deviceD.transport === 'sealed');
const sealedKey = await deriveDeviceKey(secret, deviceD.deviceId);
const dEnvelope = await seal(sealedKey, 'invoke', { action: 'sessions.list', params: {} });
check('(d) a sealed request with no stream is accepted', (await sendInvoke(lan2.base, deviceD, dEnvelope)) === 202);
check('(d) its reply waits in the queue', await waitFor(() => lan2.host.outboxDepths()[deviceD.deviceId] === 1),
  `depth ${lan2.host.outboxDepths()[deviceD.deviceId]}`);

const framingD = [];
const repliesD = new Map();
const streamD = await openStream(
  // The same phone, now on http://192.168…: the page tells the host it can only read plaintext.
  `${lan2.base}/phone/stream?deviceId=${deviceD.deviceId}&transport=plain`,
  auth(deviceD.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    const plain = isPlainEnvelope(data.envelope);
    framingD.push(plain ? 'plain' : 'sealed');
    if (!plain) return;
    const message = openPlain(data.envelope);
    if (message.type === 'result') repliesD.set(message.payload.replyTo, message.payload);
  },
);
check('(d) the replayed frames are plaintext, not unopenable sealed envelopes',
  await waitFor(() => framingD.length > 0) && framingD.every(kind => kind === 'plain'), framingD.join(','));
check('(d) the LAN phone can read the reply queued under the old transport',
  await waitFor(() => repliesD.has(dEnvelope.id)), `got ${repliesD.size}`);
check('(d) the re-framed reply carries the conversation list',
  repliesD.get(dEnvelope.id)?.data?.sessions?.length === 2,
  JSON.stringify(repliesD.get(dEnvelope.id)?.data ?? {}).slice(0, 120));

// --- (e) revoking drops the queue with the token ------------------------------------------------
const deviceE = await pairDevice(lan2.base, 'plain');
const eEnvelope = plainRequest('sessions.list');
check('(e) a reply queues for the phone about to be revoked',
  (await sendInvoke(lan2.base, deviceE, eEnvelope)) === 202
  && await waitFor(() => lan2.host.outboxDepths()[deviceE.deviceId] === 1),
  `depth ${lan2.host.outboxDepths()[deviceE.deviceId]}`);
check('(e) revoke takes the queue with the device',
  lan2.host.revoke(deviceE.deviceId) === true
  && lan2.host.outboxDepths()[deviceE.deviceId] === undefined,
  JSON.stringify(lan2.host.outboxDepths()));
const revokedStream = await fetch(
  `${lan2.base}/phone/stream?deviceId=${deviceE.deviceId}&transport=plain`,
  { headers: auth(deviceE.token) },
);
check('(e) the revoked token cannot open a stream', revokedStream.status === 401, `status ${revokedStream.status}`);
check('(e) the revoked token cannot invoke either',
  (await sendInvoke(lan2.base, deviceE, plainRequest('sessions.list'))) === 401);
const deviceE2 = await pairDevice(lan2.base, 'plain');
check('(e) a re-paired phone inherits nothing from the old queue',
  deviceE2.deviceId !== deviceE.deviceId && lan2.host.outboxDepths()[deviceE2.deviceId] === 0,
  JSON.stringify(lan2.host.outboxDepths()));

// --- (f) with a live stream nothing changed -----------------------------------------------------
const fEnvelope = plainRequest('pending.list');
check('(f) a request with a live stream is accepted', (await sendInvoke(base, deviceA, fEnvelope)) === 202);
check('(f) the reply arrives over the stream', await waitFor(() => repliesA.has(fEnvelope.id)));
check('(f) a delivered reply is not also left in the queue',
  host.outboxDepths()[deviceA.deviceId] === 0, `depth ${host.outboxDepths()[deviceA.deviceId]}`);
check('(f) and it is delivered exactly once', seenA.get(fEnvelope.id) === 1, String(seenA.get(fEnvelope.id)));
check('(f) the earlier reply was not replayed a second time', seenA.get(aEnvelope.id) === 1);

// --- teardown -----------------------------------------------------------------------------------
streamA.close();
streamB.close();
streamC.close();
streamD.close();
await host.stop();
await lan2.host.stop();
await rm(dataDir, { recursive: true, force: true });
await new Promise(resolve => upstream.close(resolve));

const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
