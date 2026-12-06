// Offline proof for the no-VPS remote link: no model, no network, no Electron, no VPS.
//
// What it pins down:
//   1. the LAN host serves the same phone page and protocol the relay does, and nothing else;
//   2. pairing, the device list and revocation work the same in both directions;
//   3. a phone on http:// (no WebCrypto) is served plaintext, and refused when the user says no;
//   4. a phone on https:// is served sealed envelopes, exactly like against the relay;
//   5. replay, wrong tokens, the dispatch gates and the live config getter all still hold;
//   6. a restart keeps the phones paired, because the token is persisted with the device.
//
// Run: node tests/remote-direct.mjs

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDirectHost, lanUrls } from '../app/server/remote-direct.mjs';
import {
  deriveDeviceKey, isPlainEnvelope, open, openPlain, randomSecret, seal, sealPlain,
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

/** Minimal SSE consumer; the phone page and the desktop have their own copies. */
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
          if (data.length) await onEvent(event, JSON.parse(data.join('\n')));
        }
      }
    } catch { /* aborted by the test */ }
  })();
  return { close: () => controller.abort() };
}

// --- a harness that looks like the real one --------------------------------------------------
const sessionId = randomUUID();
const idleSessionId = randomUUID();
const approvalId = randomUUID();
const questionId = randomUUID();
const sessions = new Map([
  [sessionId, { id: sessionId, title: '整理报关单', messages: [] }],
  [idleSessionId, { id: idleSessionId, title: '空会话', messages: [] }],
]);
let approvalMode = 'ask';
let dispatched = '';
const calls = [];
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
    listSessions: async () => [...sessions.values()],
  },
};

// --- the loopback routes the control plane is allowed to call --------------------------------
const upstream = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    calls.push({ route: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (/\/messages$/.test(req.url)) dispatched = body.text ?? '';
    res.end(JSON.stringify({ accepted: true }));
  });
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${upstream.address().port}`;

const dataDir = await mkdtemp(path.join(tmpdir(), 'harness-direct-'));
const secret = randomSecret(32);

// The config is a live object read through a getter, exactly like the settings page edits it.
const config = { enabled: true, mode: 'direct', pairSecret: secret, devices: [], dispatchEnabled: false, allowPlainLan: true };
const pairedDevices = [];
let host = createDirectHost({
  origin, harness, dataDir,
  config: () => config,
  onPaired: async device => { pairedDevices.push(device); config.devices.push(device); },
  log: () => {},
});
const started = await host.start({ listenPort: 0 });
const port = host.describe().port;
const base = `http://127.0.0.1:${port}`;
check('the LAN host starts on a real port', started.state === 'listening' && port > 0, `port ${port}`);

// --- 1. static surface -----------------------------------------------------------------------
const page = await fetch(`${base}/`);
const pageText = await page.text();
check('serves the phone page', page.ok && pageText.includes('<title>Harness 远程</title>'));
check('the page can ask for the plaintext transport', pageText.includes("fetchJson('/healthz'") && pageText.includes('sealPlain'));
const protocol = await fetch(`${base}/phone/relay-protocol.mjs`);
const protocolText = await protocol.text();
check('serves the shared protocol module', protocol.ok && protocolText.includes('export async function seal'));
check('serves the device store', (await fetch(`${base}/phone/device-store.mjs`)).ok);
check('serves the service worker', (await fetch(`${base}/sw.js`)).ok);
check('serves no other file', (await fetch(`${base}/server/app.mjs`)).status === 404);
check('answers a favicon without a body', (await fetch(`${base}/favicon.ico`)).status === 204);

const health = await (await fetch(`${base}/healthz`)).json();
check('health reports a direct host that accepts plaintext', health.mode === 'direct' && health.plainText === true);

// --- 2. pairing -------------------------------------------------------------------------------
const pair = body => fetch(`${base}/pair`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
check('a wrong pairing code is refused', (await pair({ codeHash: sha256('nope') })).status === 401);

const plainPair = await pair({ codeHash: sha256(secret), transport: 'plain' });
const plainDevice = await plainPair.json();
check('pairing accepts the secret digest', plainPair.status === 201 && Boolean(plainDevice.deviceId), `status ${plainPair.status}`);
check('the phone is paired on the plaintext transport', plainDevice.transport === 'plain');
check('the device token has the shape the phone stores', /^[A-Za-z0-9_-]{32,128}$/.test(plainDevice.token));
check('the pairing callback saw the token', pairedDevices.some(device => device.deviceId === plainDevice.deviceId && device.token === plainDevice.token));

// --- 3. snapshot over SSE, plaintext ----------------------------------------------------------
const auth = token => ({ authorization: `Bearer ${token}`, accept: 'text/event-stream' });
let snapshot = null;
let replies = new Map();
const stream = await openStream(
  `${base}/phone/stream?deviceId=${plainDevice.deviceId}`,
  auth(plainDevice.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    if (!isPlainEnvelope(data.envelope)) throw new Error('a plaintext device got a sealed frame');
    const message = openPlain(data.envelope);
    if (message.type === 'pending.snapshot') snapshot = message.payload;
    if (message.type === 'result') replies.set(message.payload.replyTo, message.payload);
  },
);
check('a plaintext phone receives a snapshot', await waitFor(() => snapshot !== null));
check('the snapshot carries the pending approval', snapshot?.approvals?.length === 1, JSON.stringify(snapshot?.approvals?.[0] ?? {}).slice(0, 160));
check('the snapshot carries the waiting question', snapshot?.questions?.length === 1);
check('the snapshot carries the live run', snapshot?.live?.length === 1 && snapshot.live[0].state === 'waiting');
check('the preview is the command, not an argument dump', snapshot?.approvals?.[0]?.preview === 'node --check policy.mjs');

const invoke = async (device, envelope) => {
  const response = await fetch(`${base}/phone/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
    body: JSON.stringify({ deviceId: device.deviceId, envelope }),
  });
  return response.status;
};

const approvalEnvelope = sealPlain('invoke', {
  action: 'approval.decide',
  params: { approvalId, sessionId, approved: true },
});
check('a plaintext invoke is accepted', (await invoke(plainDevice, approvalEnvelope)) === 202);
check('the approval reaches the loopback route', await waitFor(() => calls.some(call => call.route === `/api/approvals/${approvalId}`)));
check('the decision is passed through unchanged', calls.find(call => call.route === `/api/approvals/${approvalId}`)?.body.approved === true);
check('the phone gets a result', await waitFor(() => replies.get(approvalEnvelope.id)?.ok === true));

// --- 4. replay and credentials ----------------------------------------------------------------
check('a replayed frame is refused', (await invoke(plainDevice, approvalEnvelope)) === 409);
await new Promise(resolve => setTimeout(resolve, 150));
check('a replayed frame never reaches the app twice',
  calls.filter(call => call.route === `/api/approvals/${approvalId}`).length === 1);

const wrongToken = await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${'A'.repeat(43)}` },
  body: JSON.stringify({ deviceId: plainDevice.deviceId, envelope: approvalEnvelope }),
});
check('a wrong device token is refused', wrongToken.status === 401);
check('an unauthenticated snapshot stream is refused',
  (await fetch(`${base}/phone/stream?deviceId=${plainDevice.deviceId}`)).status === 401);

// --- 5. a sealed phone, exactly like the relay -----------------------------------------------
const sealedPair = await pair({ codeHash: sha256(secret), transport: 'sealed' });
const sealedDevice = await sealedPair.json();
check('a second phone can pair on the sealed transport', sealedPair.status === 201 && sealedDevice.transport === 'sealed');
const sealedKey = await deriveDeviceKey(secret, sealedDevice.deviceId);

let sealedSnapshot = null;
const sealedReplies = new Map();
const sealedStream = await openStream(
  `${base}/phone/stream?deviceId=${sealedDevice.deviceId}`,
  auth(sealedDevice.token),
  async (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    if (isPlainEnvelope(data.envelope)) throw new Error('a sealed device got a plaintext frame');
    const message = await open(sealedKey, data.envelope);
    if (message.type === 'pending.snapshot') sealedSnapshot = message.payload;
    if (message.type === 'result') sealedReplies.set(message.payload.replyTo, message.payload);
  },
);
check('a sealed phone receives a sealed snapshot', await waitFor(() => sealedSnapshot !== null));
const questionEnvelope = await seal(sealedKey, 'invoke', {
  action: 'question.answer',
  params: { sessionId, questionId, answer: '40HQ' },
});
check('a sealed invoke is accepted', (await invoke(sealedDevice, questionEnvelope)) === 202);
check('the answer reaches the loopback route', await waitFor(() => calls.some(call => call.route.includes('/questions/'))));
check('the sealed phone gets a result', await waitFor(() => sealedReplies.get(questionEnvelope.id)?.ok === true));

// --- 6. the user turns the LAN plaintext transport off ---------------------------------------
config.allowPlainLan = false;
const offHealth = await (await fetch(`${base}/healthz`)).json();
check('health stops advertising plaintext', offHealth.plainText === false);
const refusedPlain = await pair({ codeHash: sha256(secret), transport: 'plain' });
const refusedDevice = await refusedPlain.json();
check('a plaintext request is paired as sealed instead', refusedPlain.status === 201 && refusedDevice.transport === 'sealed');
check('a plaintext invoke is refused while plaintext is off',
  (await invoke(plainDevice, sealPlain('invoke', { action: 'pending.list', params: {} }))) === 400);
config.allowPlainLan = true;

// --- 7. the dispatch gates, through the same host --------------------------------------------
const offEnvelope = await seal(sealedKey, 'invoke', {
  action: 'task.dispatch',
  params: { sessionId: idleSessionId, text: '核对一下提单', mode: 'agent' },
});
await invoke(sealedDevice, offEnvelope);
await waitFor(() => sealedReplies.get(offEnvelope.id) !== undefined);
const offReply = sealedReplies.get(offEnvelope.id);
check('dispatch is refused while the switch is off', offReply?.ok === false && /未开启/.test(offReply?.message ?? ''), offReply?.message);

// The switch is read live: the same running host must see it flip, without a restart.
config.dispatchEnabled = true;
const dispatchEnvelope = await seal(sealedKey, 'invoke', {
  action: 'task.dispatch',
  params: { sessionId: idleSessionId, text: '核对一下提单', mode: 'agent' },
});
await invoke(sealedDevice, dispatchEnvelope);
check('dispatch is accepted once the switch is on', await waitFor(() => sealedReplies.get(dispatchEnvelope.id)?.ok === true));
check('dispatch reaches the messages route', await waitFor(() => dispatched === '核对一下提单'));

approvalMode = 'full';
const fullEnvelope = await seal(sealedKey, 'invoke', {
  action: 'task.dispatch',
  params: { sessionId: idleSessionId, text: '再跑一遍', mode: 'agent' },
});
await invoke(sealedDevice, fullEnvelope);
check('dispatch is refused in full-access mode', await waitFor(() => /完整访问模式/.test(sealedReplies.get(fullEnvelope.id)?.message ?? '')));
approvalMode = 'ask';

// --- 8. no push service behind a LAN socket --------------------------------------------------
const pushKey = await fetch(`${base}/push/key`);
const pushBody = await pushKey.json();
check('push is refused with a reason instead of a silent failure', pushKey.status === 501 && /直连模式没有后台推送/.test(pushBody.error));

// --- 9. revoke, then a restart keeps the other phone ----------------------------------------
check('revoke drops the device from the live link', host.revoke(plainDevice.deviceId) === true);
check('a revoked device is refused at once', (await invoke(plainDevice, sealPlain('invoke', { action: 'pending.list', params: {} }))) === 401);
config.devices = config.devices.filter(device => device.deviceId !== plainDevice.deviceId);
stream.close();
sealedStream.close();

await host.stop();
const restarted = createDirectHost({
  origin, harness, dataDir,
  config: () => config,
  onPaired: async device => { config.devices.push(device); },
  log: () => {},
});
await restarted.start({ listenPort: 0 });
const secondBase = `http://127.0.0.1:${restarted.describe().port}`;
let afterRestart = null;
const restartedStream = await openStream(
  `${secondBase}/phone/stream?deviceId=${sealedDevice.deviceId}`,
  auth(sealedDevice.token),
  async (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    const message = await open(sealedKey, data.envelope);
    if (message.type === 'pending.snapshot') afterRestart = message.payload;
  },
);
check('a paired phone keeps working after a restart', await waitFor(() => afterRestart !== null));
restartedStream.close();
await restarted.stop();

// --- 9d. 同一台手机改用局域网地址打开（配对记录仍然是 sealed）----------------------------------
// 1.9.0/1.9.1 的症状：手机页在 http://192.168.x.x 下没有 crypto.subtle，只能读明文帧；主机却按
// 配对时的 transport（sealed）加封回包，于是每一条回复都被 `handle()` 当成「无法验证的消息」丢掉——
// 会话列表永远停在「暂无会话」，审批也一起不刷新。
const lanHost = createDirectHost({
  origin, harness, dataDir,
  config: () => config,
  onPaired: async device => { pairedDevices.push(device); config.devices.push(device); },
  log: () => {},
});
await lanHost.start({ listenPort: 0 });
const lanBase = `http://127.0.0.1:${lanHost.describe().port}`;
const lanPair = await (await fetch(`${lanBase}/pair`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ codeHash: sha256(secret), transport: 'sealed' }),
})).json();
check('a phone can pair over the tunnel transport', lanPair.transport === 'sealed');

let lanSnapshot = null;
const lanReplies = new Map();
const lanFraming = [];
await openStream(
  `${lanBase}/phone/stream?deviceId=${lanPair.deviceId}&transport=plain`,
  auth(lanPair.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    const plain = isPlainEnvelope(data.envelope);
    lanFraming.push(plain ? 'plain' : 'sealed');
    const message = plain ? openPlain(data.envelope) : null;
    if (message?.type === 'pending.snapshot') lanSnapshot = message.payload;
    if (message?.type === 'result') lanReplies.set(message.payload.replyTo, message.payload);
  },
);
check('the LAN page tells the host which framing it can read',
  await waitFor(() => lanFraming.length > 0) && lanFraming.every(kind => kind === 'plain'), lanFraming.join(','));
check('a phone that paired sealed still gets a readable snapshot', await waitFor(() => lanSnapshot !== null));

const lanInvoke = async envelope => (await fetch(`${lanBase}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${lanPair.token}` },
  body: JSON.stringify({ deviceId: lanPair.deviceId, envelope }),
})).status;
const listEnvelope = sealPlain('invoke', { action: 'sessions.list', params: {} });
check('a plaintext session request is accepted', (await lanInvoke(listEnvelope)) === 202);
check('the session list comes back in the framing the phone can read',
  await waitFor(() => lanReplies.has(listEnvelope.id)), lanFraming.join(','));
const listedSessions = lanReplies.get(listEnvelope.id)?.data?.sessions ?? [];
check('the phone sees the desktop conversations', listedSessions.length === sessions.size, `${listedSessions.length}/${sessions.size}`);
check('the session list keeps the ids the dispatch route validates',
  listedSessions.every(item => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(item.sessionId)));

// 反方向也要成立：同一台手机回到 https（有 WebCrypto）时，密封帧照旧能读。
const backToSealed = await deriveDeviceKey(secret, lanPair.deviceId);
let sealedAgain = null;
await openStream(
  `${lanBase}/phone/stream?deviceId=${lanPair.deviceId}&transport=sealed`,
  auth(lanPair.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope || isPlainEnvelope(data.envelope)) return;
    void open(backToSealed, data.envelope).then(message => {
      if (message.type === 'pending.snapshot') sealedAgain = message.payload;
    }).catch(() => {});
  },
);
check('the same phone can switch back to sealed frames', await waitFor(() => sealedAgain !== null));
await lanHost.stop();

// --- 10. addresses, assets and parity --------------------------------------------------------
const fakeInterfaces = {
  'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  'Wi-Fi': [{ address: '10.0.0.14', family: 'IPv4', internal: false }],
  Ethernet: [
    { address: '192.168.1.20', family: 'IPv4', internal: false },
    { address: 'fe80::1', family: 'IPv6', internal: false },
  ],
  'vEthernet (WSL)': [{ address: '172.20.0.1', family: 'IPv4', internal: false }],
  'Unknown': [{ address: '169.254.10.5', family: 'IPv4', internal: false }],
};
const urls = lanUrls(8791, fakeInterfaces);
check('the home address is offered first', urls[0] === 'http://192.168.1.20:8791', urls.join(', '));
check('loopback, IPv6 and link-local addresses are skipped', urls.length === 3, urls.join(', '));
check('every address carries the port', urls.every(url => url.endsWith(':8791')));

const here = path.resolve(import.meta.dirname, '..');
const pageHere = await readFile(path.join(here, 'src', 'remote', 'phone.html'), 'utf8');
const pageRelay = await readFile(path.join(here, 'relay-server', 'phone.html'), 'utf8');
check('the phone page is one file, not two copies that drift', pageHere === pageRelay);
for (const name of ['device-store.mjs', 'sw.js']) {
  const left = await readFile(path.join(here, 'src', 'remote', name), 'utf8');
  const right = await readFile(path.join(here, 'relay-server', name), 'utf8');
  check(`${name} is served identically in both modes`, left === right);
}

await rm(dataDir, { recursive: true, force: true });
await new Promise(resolve => upstream.close(resolve));

const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
