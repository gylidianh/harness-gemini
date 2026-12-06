// Verification for Plan A remote session body reading:
//   - Keeps protocol 8 KiB plaintext / 12 KiB envelope limits unchanged (zero VPS relay changes).
//   - Reserves >= 300 bytes for the result wrapper (~7.5 KiB UTF-8 JSON body budget per chunk).
//   - Slices on Unicode code-point boundaries (never splits UTF-16 surrogate pairs / emoji).
//   - Covers history pagination, multi-chunk reconstruction, live streaming deltas, reasoning,
//     projection redaction, direct HTTP RPC, VPS relay E2E, and phone.html reader logic.
//
// Run: node tests/remote-session-content.mjs

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  ACTIONS,
  MAX_RESPONSE_DATA_BYTES,
  RESPONSE_WRAPPER_RESERVE,
  createControlPlane,
  sliceTextByJsonBytes,
} from '../app/server/control-plane.mjs';
import { createDirectHost } from '../app/server/remote-direct.mjs';
import { createRelayClient } from '../app/desktop/relay-client.mjs';
import { startRelay } from '../relay-server/server.mjs';
import * as protocol from '../app/shared/relay-protocol.mjs';

const {
  MAX_ENVELOPE_BYTES,
  MAX_PLAINTEXT_BYTES,
  deriveDeviceKey,
  envelopeBytes,
  open,
  openPlain,
  randomSecret,
  seal,
  sealPlain,
} = protocol;

const results = [];
const check = (name, ok, note = '') => {
  results.push({ name, ok: Boolean(ok), note: String(note ?? '') });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
};
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function waitFor(predicate, { timeout = 8_000, interval = 25 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  return false;
}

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
    } catch { /* closed */ }
  })();
  return { close: () => controller.abort() };
}

// --- 1. Protocol limits stay untouched (Plan A guarantee) --------------------------------------
check('protocol 8 KiB plaintext & 12 KiB envelope limits unchanged',
  MAX_PLAINTEXT_BYTES === 8 * 1024 && MAX_ENVELOPE_BYTES === 12 * 1024);
check('response wrapper reserves at least 300 bytes',
  RESPONSE_WRAPPER_RESERVE >= 300 && MAX_RESPONSE_DATA_BYTES === MAX_PLAINTEXT_BYTES - RESPONSE_WRAPPER_RESERVE);
check('control-plane exposes session.messages and session.message.read',
  ACTIONS.has('session.messages') && ACTIONS.has('session.message.read'));

// --- 2. Surrogate-safe UTF-8 JSON slicing ------------------------------------------------------
const emojiRich = Array.from({ length: 600 }, (_, i) => `段落${i}: 🚀😀🎉 "quoted\\line"\n`).join('');
for (const budget of [17, 64, 513, 7500]) {
  let offset = 0;
  let rebuilt = '';
  let chunks = 0;
  let anyLone = false;
  let anyOver = false;
  while (offset !== null) {
    const slice = sliceTextByJsonBytes(emojiRich, offset, budget);
    if (hasLoneSurrogate(slice.text)) anyLone = true;
    const jsonBytes = Buffer.byteLength(JSON.stringify(slice.text), 'utf8');
    if (jsonBytes > budget) anyOver = true;
    rebuilt += slice.text;
    chunks += 1;
    assert.ok(chunks < 5000, 'slicing must always make forward progress');
    if (slice.nextOffset !== null) assert.ok(slice.nextOffset > offset);
    offset = slice.nextOffset;
  }
  check(`sliceTextByJsonBytes(budget=${budget}) reconstructs exact text without splitting emoji`,
    rebuilt === emojiRich && !anyLone && !anyOver, `${chunks} chunks`);
}

// Mid-surrogate offset snaps cleanly without lone surrogate.
const pairSample = 'A😀B🚀C';
const snapped = sliceTextByJsonBytes(pairSample, 2, 100); // index 2 is low surrogate of 😀
check('mid-surrogate offset aligns cleanly to pair start',
  snapped.start === 1 && snapped.text === '😀B🚀C' && !hasLoneSurrogate(snapped.text), JSON.stringify(snapped));

// --- 3. Control-plane read, pagination, live streaming, redaction ------------------------------
const sessionId = randomUUID();
const m1 = randomUUID();
const m2 = randomUUID();
const m3 = randomUUID();
const m4 = randomUUID();
const longReply = [
  '# 详细分析报告 🚀',
  '',
  '```js',
  'const greeting = "hello\\nworld";',
  '```',
  '',
  ...Array.from({ length: 450 }, (_, i) => `第 ${i + 1} 行：中文正文与表情🔥✅ "引号" 和 \\反斜杠\\ 测试内容。`),
].join('\n');
const longReasoning = Array.from({ length: 300 }, (_, i) => `思考步骤 ${i + 1}：分析边界条件与性能权衡 🧠。`).join('\n');

const sessionRecord = {
  id: sessionId,
  title: '长回复与实时正文测试',
  updatedAt: '2026-11-28T10:00:00.000Z',
  messages: [
    { id: m1, role: 'user', text: '第一条历史问题', status: 'done', createdAt: '2026-11-28T09:50:00.000Z' },
    { id: m2, role: 'assistant', text: '第一条历史回答', status: 'done', createdAt: '2026-11-28T09:51:00.000Z' },
    {
      id: m3, role: 'user', text: '请输出一份超长带表情的报告', status: 'done',
      createdAt: '2026-11-28T09:52:00.000Z',
      attachments: [{ ref: 'a.pdf', name: 'a.pdf', data: 'SHOULD_NEVER_LEAK_BASE64' }],
    },
    {
      id: m4, role: 'assistant', text: longReply, reasoning: longReasoning, status: 'done',
      createdAt: '2026-11-28T09:53:00.000Z',
      tools: [{
        name: 'read_file', status: 'done',
        args: { path: 'secret.env', apiKey: 'sk-secret-key-9999' },
        output: 'TOP_SECRET_TOOL_OUTPUT_DO_NOT_LEAK',
      }],
      artifacts: [{ url: '/api/artifacts/0123456789abcdef0123456789abcdef0123.png' }],
      notice: '已保留完整输出',
    },
  ],
};

const liveSessionId = randomUUID();
const liveMsgId = randomUUID();
const liveAssistant = {
  id: liveMsgId, role: 'assistant', text: '正在流式生成第一段😀', reasoning: '先检查依赖',
  status: 'running', createdAt: '2026-11-28T10:05:00.000Z',
  tools: [{ name: 'run_command', status: 'running', output: 'SECRET_STDOUT' }],
  artifacts: [],
};
const liveRun = {
  id: liveSessionId,
  finished: false,
  mode: 'agent',
  assistant: liveAssistant,
  session: {
    id: liveSessionId,
    title: '实时流式会话',
    messages: [
      { id: randomUUID(), role: 'user', text: '实时跑一下', status: 'done', createdAt: '2026-11-28T10:04:59.000Z' },
      liveAssistant,
    ],
  },
};

const sessionsMap = new Map([
  [sessionId, sessionRecord],
  [liveSessionId, { id: liveSessionId, title: '旧磁盘副本', messages: [] }],
]);
const harness = {
  runs: new Map([[liveSessionId, liveRun]]),
  approvals: { pending: new Map() },
  questions: { pending: new Map() },
  store: {
    settings: { approvalMode: 'ask' },
    listSessions: async () => [
      { id: liveSessionId, title: '实时流式会话', updatedAt: '2026-11-28T10:05:00.000Z' },
      { id: sessionId, title: '长回复与实时正文测试', updatedAt: '2026-11-28T10:00:00.000Z' },
    ],
    getSession: async id => {
      const hit = sessionsMap.get(id);
      if (!hit) throw Object.assign(new Error('会话不存在。'), { status: 404 });
      return hit;
    },
  },
};

const dataDir = await mkdtemp(path.join(tmpdir(), 'harness-session-content-'));
const plane = createControlPlane({ harness, origin: 'http://127.0.0.1:9', dataDir });

const page1 = await plane.execute({ action: 'session.messages', params: { sessionId }, deviceId: 'dev-1' });
const page1Bytes = Buffer.byteLength(JSON.stringify(page1), 'utf8');
check('session.messages fits strictly inside MAX_RESPONSE_DATA_BYTES',
  page1Bytes <= MAX_RESPONSE_DATA_BYTES, `${page1Bytes}/${MAX_RESPONSE_DATA_BYTES} bytes`);
check('long latest message is sliced without lone surrogates and carries nextOffset',
  page1.messages.length >= 1
  && page1.messages.at(-1).id === m4
  && Number.isSafeInteger(page1.messages.at(-1).nextOffset)
  && !hasLoneSurrogate(page1.messages.at(-1).text),
  `loaded=${page1.messages.at(-1).text.length}/${page1.messages.at(-1).textLength}`);

// Reconstruct full long message chunk-by-chunk via session.message.read
const latestEntry = page1.messages.at(-1);
let reconstructed = latestEntry.text;
let nextOffset = latestEntry.nextOffset;
let readCalls = 0;
let maxChunkFrame = page1Bytes;
while (nextOffset !== null) {
  const chunk = await plane.execute({
    action: 'session.message.read',
    params: { sessionId, messageId: m4, offset: nextOffset, field: 'text' },
    deviceId: 'dev-1',
  });
  const bytes = Buffer.byteLength(JSON.stringify(chunk), 'utf8');
  maxChunkFrame = Math.max(maxChunkFrame, bytes);
  assert.ok(bytes <= MAX_RESPONSE_DATA_BYTES, `chunk exceeded budget: ${bytes}`);
  assert.ok(!hasLoneSurrogate(chunk.chunk), 'chunk must not contain lone surrogate');
  assert.equal(chunk.offset, reconstructed.length);
  reconstructed += chunk.chunk;
  nextOffset = chunk.nextOffset;
  readCalls += 1;
  assert.ok(readCalls < 50);
}
check('multi-chunk session.message.read reconstructs full long reply identically',
  reconstructed === longReply && readCalls >= 3, `${readCalls} follow-up chunks, max=${maxChunkFrame}B`);

// Reconstruct reasoning separately on demand
let reasoningRebuilt = '';
let rOffset = 0;
while (rOffset !== null) {
  const chunk = await plane.execute({
    action: 'session.message.read',
    params: { sessionId, messageId: m4, offset: rOffset, field: 'reasoning' },
    deviceId: 'dev-1',
  });
  assert.ok(Buffer.byteLength(JSON.stringify(chunk), 'utf8') <= MAX_RESPONSE_DATA_BYTES);
  reasoningRebuilt += chunk.chunk;
  rOffset = chunk.nextOffset;
}
check('reasoning is fetched on demand via field=reasoning', reasoningRebuilt === longReasoning);

// Backward pagination recovers earlier messages
const older = await plane.execute({
  action: 'session.messages',
  params: { sessionId, beforeIndex: page1.startIndex },
  deviceId: 'dev-1',
});
check('beforeIndex pagination loads earlier messages in chronological order',
  older.messages.length === page1.startIndex && older.messages[0].id === m1 && older.hasMoreBefore === false,
  `older=${older.messages.length}`);

// Projection redaction check
const combinedDump = JSON.stringify({ page1, older });
check('tool output, secrets, and attachment raw data are never exposed',
  !combinedDump.includes('TOP_SECRET_TOOL_OUTPUT')
  && !combinedDump.includes('sk-secret-key')
  && !combinedDump.includes('SHOULD_NEVER_LEAK_BASE64')
  && latestEntry.tools[0].name === 'read_file'
  && latestEntry.artifactCount === 1);

// Live streaming run reads in-memory text and incremental deltas
const livePage = await plane.execute({ action: 'session.messages', params: { sessionId: liveSessionId }, deviceId: 'dev-1' });
check('live running session prefers in-memory run.session over stale disk copy',
  livePage.running === true && livePage.messages.at(-1).text === '正在流式生成第一段😀');
liveAssistant.text += '\n第二段新增内容🚀';
const delta1 = await plane.execute({
  action: 'session.message.read',
  params: { sessionId: liveSessionId, messageId: liveMsgId, offset: livePage.messages.at(-1).text.length },
  deviceId: 'dev-1',
});
check('streaming delta returns only newly appended text',
  delta1.chunk === '\n第二段新增内容🚀' && delta1.running === true && delta1.hasMore === false);
liveAssistant.status = 'done';
liveRun.finished = true;
const delta2 = await plane.execute({
  action: 'session.message.read',
  params: { sessionId: liveSessionId, messageId: liveMsgId, offset: liveAssistant.text.length },
  deviceId: 'dev-1',
});
check('finished run reports running=false and empty delta when caught up',
  delta2.chunk === '' && delta2.running === false && delta2.status === 'done');

// Error validation
for (const [label, action, params, expectedStatus] of [
  ['invalid sessionId', 'session.messages', { sessionId: 'bad' }, 400],
  ['unknown session', 'session.messages', { sessionId: randomUUID() }, 404],
  ['bad beforeIndex', 'session.messages', { sessionId, beforeIndex: 999 }, 400],
  ['bad field', 'session.message.read', { sessionId, messageId: m4, field: 'tools' }, 400],
  ['negative offset', 'session.message.read', { sessionId, messageId: m4, offset: -1 }, 400],
  ['unknown messageId', 'session.message.read', { sessionId, messageId: randomUUID() }, 404],
]) {
  let err = null;
  try { await plane.execute({ action, params, deviceId: 'dev-1' }); }
  catch (e) { err = e; }
  check(`rejects ${label} with HTTP ${expectedStatus}`, err?.status === expectedStatus, err?.message ?? 'no error');
}

// --- 4. E2E over Direct HTTP RPC (sealed & plain) AND VPS Relay (unchanged server.mjs) ---------
const upstream = createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ accepted: true }));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${upstream.address().port}`;
const secret = randomSecret(32);

// 4a. Direct HTTP RPC (both sealed and plain)
const directDeviceId = randomUUID();
const directToken = randomSecret(32);
const directKey = await deriveDeviceKey(secret, directDeviceId);
const directHost = createDirectHost({
  origin, harness, dataDir, host: '127.0.0.1', pollMs: 100_000,
  config: { enabled: true, pairSecret: secret, allowPlainLan: true, devices: [{ deviceId: directDeviceId, token: directToken, transport: 'sealed' }] },
});
await directHost.start({ listenPort: 0 });
const directBase = `http://127.0.0.1:${directHost.describe().port}`;

async function directRpc(plain, action, params) {
  const env = plain ? sealPlain('invoke', { action, params }) : await seal(directKey, 'invoke', { action, params });
  const res = await fetch(`${directBase}/phone/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${directToken}` },
    body: JSON.stringify({ deviceId: directDeviceId, envelope: env, replyMode: 'http' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(envelopeBytes(body.envelope) <= MAX_ENVELOPE_BYTES, `envelope too large: ${envelopeBytes(body.envelope)}`);
  const opened = plain ? openPlain(body.envelope) : await open(directKey, body.envelope);
  assert.equal(opened.payload.ok, true);
  return opened.payload.data;
}

for (const plain of [false, true]) {
  const first = await directRpc(plain, 'session.messages', { sessionId });
  let full = first.messages.at(-1).text;
  let cursor = first.messages.at(-1).nextOffset;
  while (cursor !== null) {
    const part = await directRpc(plain, 'session.message.read', { sessionId, messageId: m4, offset: cursor });
    full += part.chunk;
    cursor = part.nextOffset;
  }
  check(`direct HTTP RPC (${plain ? 'plain' : 'sealed'}) transfers full long reply within 12 KiB envelopes`,
    full === longReply);
}
await directHost.stop();

// 4b. Unmodified VPS relay-server/server.mjs E2E
const relay = await startRelay({ port: 0, relayToken: 'relay-content-test', pairCodeHash: sha256(secret) });
const relayClient = createRelayClient({
  origin, harness, dataDir,
  config: { enabled: true, url: relay.url, relayToken: 'relay-content-test', pairSecret: secret, devices: [] },
});
relayClient.start();
await waitFor(() => relay.stats().desktop);

const paired = await (await fetch(new URL('/pair', relay.url), {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ codeHash: sha256(secret) }),
})).json();
const relayKey = await deriveDeviceKey(secret, paired.deviceId);
const relayReplies = new Map();
const relayStream = await openStream(
  new URL(`/phone/stream?deviceId=${paired.deviceId}`, relay.url),
  { authorization: `Bearer ${paired.token}`, accept: 'text/event-stream' },
  async (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    assert.ok(envelopeBytes(data.envelope) <= MAX_ENVELOPE_BYTES);
    const msg = await open(relayKey, data.envelope);
    if (msg.type === 'result') relayReplies.set(msg.payload.replyTo, msg.payload);
  },
);

async function relayInvoke(action, params) {
  const env = await seal(relayKey, 'invoke', { action, params });
  const res = await fetch(new URL('/phone/invoke', relay.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${paired.token}` },
    body: JSON.stringify({ deviceId: paired.deviceId, envelope: env }),
  });
  assert.equal(res.status, 202);
  assert.ok(await waitFor(() => relayReplies.has(env.id)));
  const reply = relayReplies.get(env.id);
  assert.equal(reply.ok, true, reply.message ?? '');
  return reply.data;
}

const relayFirst = await relayInvoke('session.messages', { sessionId });
let relayFull = relayFirst.messages.at(-1).text;
let relayCursor = relayFirst.messages.at(-1).nextOffset;
while (relayCursor !== null) {
  const part = await relayInvoke('session.message.read', { sessionId, messageId: m4, offset: relayCursor });
  relayFull += part.chunk;
  relayCursor = part.nextOffset;
}
check('unmodified VPS relay transfers full long reply end-to-end sealed within 12 KiB',
  relayFull === longReply);

relayStream.close();
relayClient.stop();
await relay.close();
await new Promise(resolve => upstream.close(resolve));

// --- 5. phone.html reader & XSS-safe markdown check --------------------------------------------
const phoneHtml = await readFile(new URL('../app/remote/phone.html', import.meta.url), 'utf8');
const relayHtml = await readFile(new URL('../relay-server/phone.html', import.meta.url), 'utf8');
check('app/remote/phone.html and relay-server/phone.html are byte-identical', phoneHtml === relayHtml);

const scriptSource = phoneHtml.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/^import .*;$/gm, '');
const logic = scriptSource.slice(0, scriptSource.lastIndexOf('transport = await detectTransport();'));
const mockNodes = new Map();
const makeNode = () => ({
  textContent: '', innerHTML: '', value: '', disabled: false, style: {}, dataset: {}, open: false,
  classList: { add() {}, remove() {}, toggle() {} },
  addEventListener() {}, querySelectorAll() { return []; }, replaceChildren() {}, remove() {},
  querySelector() { return makeNode(); },
});
const ctx = vm.createContext({
  ...protocol, console, crypto: globalThis.crypto, isSecureContext: true,
  AbortController, URLSearchParams, TextDecoderStream, fetch: async () => { throw new Error('unused'); },
  document: {
    hidden: false, documentElement: { scrollHeight: 1000 },
    getElementById(id) { if (!mockNodes.has(id)) mockNodes.set(id, makeNode()); return mockNodes.get(id); },
    querySelectorAll() { return []; }, addEventListener() {}, createElement: makeNode,
  },
  window: { addEventListener() {}, scrollTo() {}, innerHeight: 800, scrollY: 200 },
  navigator: {}, location: { hash: '', search: '', pathname: '/', reload() {} },
  history: { replaceState() {} }, localStorage: { getItem() { return null; } },
  clearDevice: async () => {}, readDevice: async () => null, writeDevice: async () => {},
  setTimeout, clearTimeout, setInterval, clearInterval,
});
vm.runInContext(logic, ctx);
const rendered = vm.runInContext(`renderMarkdownSafe('<script>alert(1)<\\/script> **粗体** \`code\`\\n\`\`\`js\\n<b>x</b>\\n\`\`\`\\n![img](/api/artifacts/0123456789abcdef0123456789abcdef0123.png)')`, ctx);
check('phone.html renderMarkdownSafe escapes HTML and formats markdown/artifacts safely',
  !rendered.includes('<script>')
  && rendered.includes('&lt;script&gt;')
  && rendered.includes('<strong>粗体</strong>')
  && rendered.includes('<code class="md-code">code</code>')
  && rendered.includes('&lt;b&gt;x&lt;/b&gt;')
  && rendered.includes('图片附件'),
  rendered.slice(0, 180));

await rm(dataDir, { recursive: true, force: true });

const failed = results.filter(item => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
