// Regression: 免服务器直连（局域网 http://192.168.x.x:8791）时手机页必须能拿到会话列表。
//
// 1.9.4 及更早的症状：局域网 http 不是安全上下文，页面没有 WebCrypto，begin() 里 key 只能是
// null；而 invoke()/refreshSessions()/refreshAll() 当时用 `!device || !key` 判断就绪，于是这一页
// 一条请求都发不出去，会话列表、待办、派发全部停在「暂无会话」。
//
// 这个测试不从「服务端能不能回明文」入手（tests/remote-direct.mjs 第 9d 段已经证明了那一点），
// 而是钉住页面这一侧：
//   1. 两份 phone.html 逐字节相同，不会改了一份忘了另一份；
//   2. 页面用 ready() 表示「能不能发请求」，invoke/refreshSessions/refreshAll 三处都用它，
//      不再出现 `!key` 这类把「明文没密钥」当成「没配对」的写法 —— 并且真的执行页面里那段
//      ready()，确认明文 + 无 key 为 true、密封 + 无 key 仍为 false；
//   3. 拿改回旧写法的页面源码跑同一个 lint，必须报错（证明这条测试抓得住这个 bug）；
//   4. 真起一个 createDirectHost，用 transport:'plain' 配对，按页面同样的明文流程发一次
//      sessions.list，必须从 SSE 收到明文 result，且条数与 harness.store.listSessions() 一致；
//   5. 没令牌的明文设备拿到 401。
//
// Run: node tests/remote-plain-page.mjs

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDirectHost } from '../app/server/remote-direct.mjs';
import { Store } from '../app/server/store.mjs';
import {
  isPlainEnvelope, openPlain, randomSecret, sealPlain,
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

/** Minimal SSE consumer; same shape as the one in tests/remote-direct.mjs. */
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

// --- the page, as source ----------------------------------------------------------------------
const here = path.resolve(import.meta.dirname, '..');
const pageFile = path.join(here, 'src', 'remote', 'phone.html');
const relayFile = path.join(here, 'relay-server', 'phone.html');
const page = await readFile(pageFile, 'utf8');
const pageRelay = await readFile(relayFile, 'utf8');

check('两份 phone.html 逐字节相同', page === pageRelay,
  `${sha256(page).slice(0, 16)} / ${sha256(pageRelay).slice(0, 16)}`);
check('phone.html 里带着本次修复的说明', /明文传输本来就没有密钥|局域网 http 不是安全上下文/.test(page));

/** Top-level function body straight out of the page module. */
function topLevelFunction(source, name) {
  const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
  if (!match) return null;
  const rest = source.slice(match.index);
  const end = /^\}/m.exec(rest);
  return end ? rest.slice(0, end.index + 1) : rest;
}

/** Problems the page would have had before 1.9.5; empty means "the plaintext page can send". */
function lintPage(source) {
  const problems = [];
  const ready = topLevelFunction(source, 'ready');
  if (!ready) problems.push('页面没有定义 ready()');
  for (const name of ['invoke', 'refreshSessions', 'refreshAll']) {
    const body = topLevelFunction(source, name);
    if (!body) { problems.push(`页面缺少 ${name}()`); continue; }
    if (!/if \(!ready\(\)\)/.test(body)) problems.push(`${name}() 不用 ready() 判断就绪`);
    if (/(!key\b|!\s*device\s*\|\|\s*!key)/.test(body)) problems.push(`${name}() 仍然用 !key 判断（明文下 key 恒为 null）`);
  }
  const invokeBody = topLevelFunction(source, 'invoke') ?? '';
  if (!/sealPlain\(/.test(invokeBody)) problems.push('invoke() 在明文传输下没有用 sealPlain 封包');
  if (!/transport === 'plain'/.test(invokeBody)) problems.push('invoke() 没有按 transport 选择明文/密封');
  if (!/\/phone\/stream\?[^`'"]*transport=\$\{encodeURIComponent\(transport\)\}/.test(source)) {
    problems.push('连接 /phone/stream 时没有声明 transport，主机会按配对时的封装回帧');
  }
  return problems;
}

const pageProblems = lintPage(page);
check('页面不再被空的 key 拦住（ready() + 三处使用 + 明文封包）', pageProblems.length === 0, pageProblems.join('；'));

// ready() 本身真的跑一遍：明文无 key 算就绪，密封无 key 仍然不算。
const readyBody = (topLevelFunction(page, 'ready') ?? '').replace(/^[^{]*\{/, '').replace(/\}\s*$/, '');
let ready = null;
try { ready = new Function('device', 'transport', 'key', readyBody); }
catch (error) { check('ready() 可以被独立执行', false, error.message); }
if (ready) {
  check('明文传输 + 无密钥 = 就绪', ready({ deviceId: 'd' }, 'plain', null) === true);
  check('密封传输 + 无密钥 = 未就绪', ready({ deviceId: 'd' }, 'sealed', null) === false);
  check('没有配对记录 = 未就绪（明文也不行）', ready(null, 'plain', null) === false);
  check('密封传输 + 有密钥 = 就绪', ready({ deviceId: 'd' }, 'sealed', {}) === true);
}

// =============================================================================================
// relay / 旧直连 SSE 兼容分支：等 hello，有硬超时，仅列表读取允许重发。
// 新直连 HTTP RPC 由 remote-http-page.mjs 覆盖；以下保留旧分支真实函数行为覆盖。

/** Take one top-level function out of the page and run it with the globals it expects. */
function loadPageFunction(source, name, inject = {}) {
  const body = topLevelFunction(source, name);
  if (!body) throw new Error(`页面里没有 ${name}()`);
  const names = Object.keys(inject);
  return new Function(...names, `return (${body});`)(...names.map(key => inject[key]));
}

/** 「15_000」这种带下划线的毫秒字面量 → 数字。 */
function millis(match) {
  return match ? Number(match[1].replace(/_/g, '')) : Number.NaN;
}

// --- 等流就绪：必须有这个动作，而且上限是有限值 ------------------------------------------------
check('页面有 waitForStream()，拿到流之后先等 hello', Boolean(topLevelFunction(page, 'waitForStream')));
const streamCap = millis(/const STREAM_READY_MS = ([\d_]+)/.exec(page));
check('等 hello 的上限是有限的毫秒常量，不是无超时 await',
  Number.isFinite(streamCap) && streamCap > 0 && streamCap <= 10_000, `${streamCap}ms`);

const silentGate = loadPageFunction(page, 'streamGate')();
const silentStarted = Date.now();
const silentWait = await loadPageFunction(page, 'waitForStream', { streamReady: silentGate, STREAM_READY_MS: 300 })(300);
check('等不到 hello 就按时放弃，不会把 begin() 永久挂住',
  silentWait === false && Date.now() - silentStarted < 2_000, `${Date.now() - silentStarted}ms`);

const helloGate = loadPageFunction(page, 'streamGate')();
setTimeout(() => helloGate.arrive(), 40);
const helloWait = await loadPageFunction(page, 'waitForStream', { streamReady: helloGate, STREAM_READY_MS: 2_000 })();
check('收到 hello 时等待立即放行', helloWait === true);

// --- begin() 的顺序：connect → 等 hello → 第一次 invoke → refreshSessions ----------------------
const beginBody = topLevelFunction(page, 'begin') ?? '';
const beginOrder = ['void connect();', 'await waitForStream(', "await invoke('pending.list'", 'void refreshSessions();']
  .map(needle => beginBody.indexOf(needle));
check('begin() 里第一次 invoke/refreshSessions 都在等待流就绪之后',
  beginOrder.every(at => at >= 0) && beginOrder.every((at, index) => index === 0 || at > beginOrder[index - 1]),
  `connect=${beginOrder[0]} wait=${beginOrder[1]} invoke=${beginOrder[2]} refresh=${beginOrder[3]}`);

// --- invoke()：提示重发、重发同一信封、409 当「已收到」、最后有硬超时 --------------------------
const retryMs = millis(/const INVOKE_RETRY_MS = ([\d_]+)/.exec(page));
const timeoutMs = millis(/const INVOKE_TIMEOUT_MS = ([\d_]+)/.exec(page));
check('invoke 有「提示重发」和「彻底放弃」两个有限的毫秒常量',
  Number.isFinite(retryMs) && Number.isFinite(timeoutMs) && retryMs >= 1_000 && timeoutMs > retryMs,
  `retry=${retryMs}ms timeout=${timeoutMs}ms`);

const postEnvelope409 = loadPageFunction(page, 'postEnvelope', {
  device: { deviceId: 'd', token: 't' },
  generation: 0, assertGeneration() {}, INVOKE_TIMEOUT_MS: 15000,
  fetchJson: async () => ({ response: { ok: false, status: 409 }, body: { error: '重复或过期的中继消息。' } }),
});
const replayOutcome = await postEnvelope409({ id: 'env-409' })
  .then(value => ({ ok: true, value }), error => ({ ok: false, error: error.message }));
check('409 被当成「电脑已经收到、在等回包」，而不是失败',
  replayOutcome.ok === true && replayOutcome.value?.replayed === true, JSON.stringify(replayOutcome));

const postEnvelope429 = loadPageFunction(page, 'postEnvelope', {
  device: { deviceId: 'd', token: 't' },
  generation: 0, assertGeneration() {}, INVOKE_TIMEOUT_MS: 15000,
  fetchJson: async () => ({ response: { ok: false, status: 429 }, body: { error: '操作过于频繁。' } }),
});
check('真正的中继拒绝（429）仍然报错，没有被 409 的宽容吃掉',
  await postEnvelope429({ id: 'env-429' }).then(() => false, error => error.message.includes('操作过于频繁')));

const resends = [];
const retrySaid = [];
const retryPending = new Map();
const expectResult = loadPageFunction(page, 'expectResult', {
  pending: retryPending,
  say: text => retrySaid.push(text),
  postEnvelope: async envelope => { resends.push(envelope.id); return { accepted: false, replayed: true }; },
  INVOKE_RETRY_MS: 60,
  INVOKE_TIMEOUT_MS: 400,
});
const retryStarted = Date.now();
const lostEnvelope = { id: 'env-lost' };
const lostFailure = await expectResult(lostEnvelope, 'sessions.list').promise
  .then(data => ({ data }), error => ({ error: error.message }));
check('没有回包时先提示「电脑没有回应，正在重试」',
  retrySaid.some(text => text.includes('没有回应')), retrySaid.join('|'));
check('列表读取重发的是同一个信封 id',
  resends.length === 1 && resends[0] === lostEnvelope.id, resends.join(','));
check('彻底等不到回包时明确报错，不会永久挂起',
  typeof lostFailure.error === 'string' && lostFailure.error.includes('没有回应') && Date.now() - retryStarted < 3_000,
  lostFailure.error ?? '没有 reject');
check('等待结束后不留残渣', retryPending.size === 0);


for (const action of ['approval.decide', 'question.answer', 'run.stop', 'task.dispatch']) {
  resends.length = 0;
  retrySaid.length = 0;
  await expectResult({ id: `write-${action}` }, action).promise.catch(() => {});
  check(`${action} 等待超时不得自动重发`, resends.length === 0 && retrySaid.some(text => text.includes('请勿重复提交')) && retryPending.size === 0);
}

const happyPending = new Map();
const expectHappy = loadPageFunction(page, 'expectResult', {
  pending: happyPending,
  say: () => {},
  postEnvelope: async () => ({ accepted: true }),
  INVOKE_RETRY_MS: 5_000,
  INVOKE_TIMEOUT_MS: 8_000,
});
const happy = expectHappy({ id: 'env-happy' });
setTimeout(() => happy.waiter.resolve({ sessions: [] }), 30);
check('正常回包直接放行：不提示、不重发',
  JSON.stringify(await happy.promise) === JSON.stringify({ sessions: [] }) && happyPending.size === 0);

// --- 「发不出去」和「电脑没有回应」必须分开说 ---------------------------------------------------
const unpostable = loadPageFunction(page, 'invoke', {
  ready: () => true,
  directHttp: false, generation: 0, assertGeneration() {},
  waitForStream: async () => true,
  transport: 'plain',
  key: null,
  sealPlain: () => ({ id: 'env-401' }),
  seal: async () => { throw new Error('明文下不该走密封'); },
  device: { deviceId: 'd', token: 't' },
  pending: new Map(),
  expectResult,
  postEnvelope: async () => { throw new Error('设备令牌不正确，请重新扫码配对。'); },
});
check('中继说令牌不对时原样报出来，不说成「电脑没有回应」',
  await unpostable('sessions.list', {}).then(() => false, error => error.message.includes('设备令牌不正确')));

// --- refreshSessions()：失败/超时后还能再点一次 -------------------------------------------------
const refreshBody = topLevelFunction(page, 'refreshSessions') ?? '';
check('会话列表读失败时给出可再试的提示，且没把按钮锁死',
  refreshBody.includes('再点一次') && !/disabled\s*=\s*true/.test(refreshBody)
  && page.includes("$('refreshBtn').onclick"),
  refreshBody.includes('再点一次') ? '' : '提示里没有「再点一次」');

// 把页面改回旧写法，同一个 lint 必须红：这条测试抓得住 1.9.4 的 bug。
const oldPage = page
  .split("if (!ready()) throw new Error('尚未配对。');").join("if (!device || !key) throw new Error('尚未配对。');")
  .split('if (!ready()) return;').join('if (!device || !key) return;');
check('旧写法（!device || !key）被同一个 lint 判红', oldPage !== page && lintPage(oldPage).length >= 3,
  lintPage(oldPage).slice(0, 3).join('；'));

// --- a harness that looks like the real one ---------------------------------------------------
const sessionId = randomUUID();
const secondId = randomUUID();
const sessions = new Map([
  [sessionId, { id: sessionId, title: '整理报关单', messages: [] }],
  [secondId, { id: secondId, title: '空会话', messages: [] }],
]);
const harness = {
  runs: new Map(),
  approvals: { pending: new Map() },
  questions: { pending: new Map() },
  store: {
    get settings() { return { approvalMode: 'ask' }; },
    getSession: async id => {
      const session = sessions.get(id);
      if (!session) throw Object.assign(new Error('会话不存在。'), { status: 404 });
      return session;
    },
    // The real one lives at src/server/store.mjs (listSessions) and is mounted on
    // app.locals.harness.store (src/server/app.mjs); the control plane calls exactly this.
    listSessions: async () => [...sessions.values()],
  },
};
const localSessions = await harness.store.listSessions();
check('假 harness 的 listSessions 返回 id/title/updatedAt 形状', localSessions.length === 2
  && typeof localSessions[0].id === 'string' && typeof localSessions[0].title === 'string',
  JSON.stringify(localSessions[0]));

const upstream = createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ accepted: true }));
  });
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${upstream.address().port}`;

const dataDir = await mkdtemp(path.join(tmpdir(), 'harness-plain-page-'));
const secret = randomSecret(32);
const config = { enabled: true, mode: 'direct', pairSecret: secret, devices: [], dispatchEnabled: false, allowPlainLan: true };
const host = createDirectHost({
  origin, harness, dataDir,
  config: () => config,
  onPaired: async device => { config.devices.push(device); },
  log: () => {},
});
await host.start({ listenPort: 0 });
const base = `http://127.0.0.1:${host.describe().port}`;

// --- pairing exactly like the page (plaintext, no WebCrypto) ----------------------------------
const pairResponse = await fetch(`${base}/pair`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ codeHash: sha256(secret), transport: 'plain' }),
});
const device = await pairResponse.json();
check('明文配对成功', pairResponse.status === 201 && device.transport === 'plain', `status ${pairResponse.status}`);

const health = await (await fetch(`${base}/healthz`, { cache: 'no-store' })).json();
check('明文页面能从 /healthz 认出直连', health.mode === 'direct' && health.plainText === true);

// --- the page's own plaintext flow: connect, then sessions.list --------------------------------
const auth = token => ({ authorization: `Bearer ${token}`, accept: 'text/event-stream' });
const framing = [];
const replies = new Map();
let snapshot = null;
const stream = await openStream(
  `${base}/phone/stream?deviceId=${encodeURIComponent(device.deviceId)}&transport=plain`,
  auth(device.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    const plain = isPlainEnvelope(data.envelope);
    framing.push(plain ? 'plain' : 'sealed');
    if (!plain) return;
    const message = openPlain(data.envelope);
    if (message.type === 'pending.snapshot') snapshot = message.payload;
    if (message.type === 'result') replies.set(message.payload.replyTo, { payload: message.payload, envelope: data.envelope });
  },
);
check('明文设备先收到可读的 snapshot', await waitFor(() => snapshot !== null));
check('明文字节里没有密文帧', framing.length > 0 && framing.every(kind => kind === 'plain'), framing.join(','));

// invoke(): transport === 'plain' → sealPlain('invoke', { action, params })
const listEnvelope = sealPlain('invoke', { action: 'sessions.list', params: {} });
const accepted = await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
  body: JSON.stringify({ deviceId: device.deviceId, envelope: listEnvelope }),
});
check('页面同样的明文 invoke 被接受', accepted.status === 202, `status ${accepted.status}`);
check('sessions.list 的 result 回到明文设备', await waitFor(() => replies.has(listEnvelope.id)));

const reply = replies.get(listEnvelope.id);
check('result 回包是明文信封，不是密文', Boolean(reply) && isPlainEnvelope(reply.envelope));
check('result 是成功的', reply?.payload?.ok === true, reply?.payload?.message ?? '');

const listed = reply?.payload?.data?.sessions ?? [];
check('会话数量与 harness.store.listSessions() 一致', listed.length === localSessions.length,
  `${listed.length}/${localSessions.length}`);
check('会话 id 与 store 返回的一致',
  listed.map(item => item.sessionId).sort().join() === localSessions.map(item => item.id.toLowerCase()).sort().join());
check('每行都带 title 与 updatedAt 字段',
  listed.every(item => typeof item.title === 'string' && typeof item.updatedAt === 'string' && typeof item.busy === 'boolean'));
check('会话 id 是派发路由要求的 UUID 形状',
  listed.every(item => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(item.sessionId)));
check('snapshot 之后再查一次也还是明文', framing.filter(kind => kind === 'sealed').length === 0, framing.join(','));

// 同一台明文设备再发一次（页面切标签页会重发）：列表仍然拿得到，不是只灵一次。
const again = sealPlain('invoke', { action: 'sessions.list', params: {} });
await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
  body: JSON.stringify({ deviceId: device.deviceId, envelope: again }),
});
check('刷新第二次仍然拿得到会话列表',
  await waitFor(() => replies.get(again.id)?.payload?.data?.sessions?.length === localSessions.length));

// --- an unpaired plaintext device gets nothing -------------------------------------------------
const anonEnvelope = sealPlain('invoke', { action: 'sessions.list', params: {} });
const noToken = await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ deviceId: randomUUID(), envelope: anonEnvelope }),
});
check('没有令牌的明文设备 invoke 得到 401', noToken.status === 401, `status ${noToken.status}`);
const wrongDevice = await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${'A'.repeat(43)}` },
  body: JSON.stringify({ deviceId: randomUUID(), envelope: anonEnvelope }),
});
check('未见过的设备号 + 令牌得到 401', wrongDevice.status === 401, `status ${wrongDevice.status}`);
check('没有令牌的明文设备连不上事件流',
  (await fetch(`${base}/phone/stream?deviceId=${encodeURIComponent(device.deviceId)}&transport=plain`)).status === 401);

stream.close();
// --- 真序列：先 invoke 后建流 vs 先等 hello 再 invoke ------------------------------------------
await new Promise(resolve => setTimeout(resolve, 250)); // 让服务端先看见上一条流真的关了

// 用户看到的那一幕：页面先发请求、后建流。服务端 deliver() 在没有流时直接 return，回包没人接。
const earlyEnvelope = sealPlain('invoke', { action: 'sessions.list', params: {} });
const earlyPost = await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
  body: JSON.stringify({ deviceId: device.deviceId, envelope: earlyEnvelope }),
});
check('没有事件流时中继照样回 202（202 只代表「收到」，不代表页面拿到了结果）',
  earlyPost.status === 202, `status ${earlyPost.status}`);

// 页面 connect() 重建：新信号 → 开流 → 等 hello，然后照 begin() 的顺序发第一次请求。
const liveGate = loadPageFunction(page, 'streamGate')();
const replyById = new Map();
let helloAt = 0;
const backfilled = [];
const earlyStream = await openStream(
  `${base}/phone/stream?deviceId=${encodeURIComponent(device.deviceId)}&transport=plain`,
  auth(device.token),
  (event, data) => {
    if (event === 'hello') { helloAt = Date.now(); liveGate.arrive(); return; }
    if (event !== 'message' || !data.envelope) return;
    try {
      const message = openPlain(data.envelope);
      if (message.type !== 'result') return;
      replyById.set(message.payload.replyTo, message.payload);
      if (message.payload.replyTo === earlyEnvelope.id) backfilled.push(Date.now());
    } catch { /* 不是明文帧，与这一页无关 */ }
  },
);
const liveReady = await loadPageFunction(page, 'waitForStream', { streamReady: liveGate, STREAM_READY_MS: 2_000 })();
check('页面在真实连接上等到 hello 才继续往下走',
  liveReady === true && helloAt > 0, `hello at ${helloAt}`);

const orderedEnvelope = sealPlain('invoke', { action: 'sessions.list', params: {} });
const orderedResponse = await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
  body: JSON.stringify({ deviceId: device.deviceId, envelope: orderedEnvelope }),
});
const orderedArrived = await waitFor(() => replyById.has(orderedEnvelope.id), { timeout: 4_000 });
check('按页面顺序（等 hello 之后再 invoke）一次就拿到会话列表',
  orderedResponse.status === 202 && orderedArrived
  && replyById.get(orderedEnvelope.id)?.data?.sessions?.length === localSessions.length,
  `status ${orderedResponse.status} sessions=${replyById.get(orderedEnvelope.id)?.data?.sessions?.length}`);

// 页面 8 秒没回包会重发同一个信封：服务端 ReplayGuard 回 409，页面把它当「已收到、继续等回包」。
const replaySameEnvelope = await fetch(`${base}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${device.token}` },
  body: JSON.stringify({ deviceId: device.deviceId, envelope: orderedEnvelope }),
});
check('重发同一个信封得到 409（ReplayGuard），页面据此判定「已收到」而不是报错',
  replaySameEnvelope.status === 409, `status ${replaySameEnvelope.status}`);

// 早于建流的那一次：回包要么被丢掉，要么在重连后补投（服务端的 outbox）。两种都不可能早于 hello。
// 有补投时内容必须和第一次请求的一模一样（同一封信封、同一份会话列表），否则「补投」只是补了个空壳。
const earlyReply = replyById.get(earlyEnvelope.id) ?? null;
check('早于建流的请求：重连后的补投内容完整（没有 outbox 时则确实丢了，页面靠等 hello 兜底）',
  backfilled.every(at => at >= helloAt)
  && (earlyReply === null ? backfilled.length === 0 : earlyReply.data?.sessions?.length === localSessions.length),
  earlyReply
    ? `服务端在重连后补投了 ${earlyReply.data?.sessions?.length} 个会话`
    : '服务端没有补投（没有 outbox）—— 这正是页面必须先等 hello 的原因');

earlyStream.close();

await host.stop();
stream.close();
await host.stop();
await rm(dataDir, { recursive: true, force: true });
await new Promise(resolve => upstream.close(resolve));

// --- the real store, not a stand-in -----------------------------------------------------------
// 同一个问题再问一次会真的进包的那份代码：src/server/store.mjs 的 listSessions()（挂在
// app.locals.harness.store 上）能不能把会话喂到明文手机页。上面用的是假 harness，这里是真的。
const realDir = await mkdtemp(path.join(tmpdir(), 'harness-plain-store-'));
const realStore = new Store({ dataDir: realDir, defaultWorkspace: path.join(realDir, 'workspace') });
await realStore.init();
const realSessionId = randomUUID();
const realTime = new Date().toISOString();
await writeFile(path.join(realDir, 'sessions', `${realSessionId}.json`), JSON.stringify({
  id: realSessionId,
  title: '真实的直连会话',
  createdAt: realTime,
  updatedAt: realTime,
  messages: [{ role: 'user', content: '整理报关单' }],
}, null, 2));
const realListed = await realStore.listSessions();
check('真实 store.listSessions() 读得出一条会话',
  realListed.length === 1 && realListed[0].id === realSessionId.toLowerCase(),
  JSON.stringify(realListed[0] ?? {}).slice(0, 120));

const realConfig = { enabled: true, mode: 'direct', pairSecret: secret, devices: [], dispatchEnabled: false, allowPlainLan: true };
const realHost = createDirectHost({
  origin,
  harness: { runs: new Map(), approvals: { pending: new Map() }, questions: { pending: new Map() }, store: realStore },
  dataDir: realDir,
  config: () => realConfig,
  onPaired: async device => { realConfig.devices.push(device); },
  log: () => {},
});
await realHost.start({ listenPort: 0 });
const realBase = `http://127.0.0.1:${realHost.describe().port}`;
const realPair = await (await fetch(`${realBase}/pair`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ codeHash: sha256(secret), transport: 'plain' }),
})).json();
let realSnapshot = null;
const realReplies = new Map();
const realFrames = [];
const realStream = await openStream(
  `${realBase}/phone/stream?deviceId=${encodeURIComponent(realPair.deviceId)}&transport=plain`,
  auth(realPair.token),
  (event, data) => {
    if (event !== 'message' || !data.envelope) return;
    const plain = isPlainEnvelope(data.envelope);
    realFrames.push(plain ? 'plain' : 'sealed');
    if (!plain) return;
    const message = openPlain(data.envelope);
    if (message.type === 'pending.snapshot') realSnapshot = message.payload;
    if (message.type === 'result') realReplies.set(message.payload.replyTo, message.payload);
  },
);
check('真实 store 下明文设备也收到可读的 snapshot', await waitFor(() => realSnapshot !== null));
const realEnvelope = sealPlain('invoke', { action: 'sessions.list', params: {} });
await fetch(`${realBase}/phone/invoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${realPair.token}` },
  body: JSON.stringify({ deviceId: realPair.deviceId, envelope: realEnvelope }),
});
check('真实 store 的会话列表回到明文设备', await waitFor(() => realReplies.has(realEnvelope.id)));
const realRows = realReplies.get(realEnvelope.id)?.data?.sessions ?? [];
check('真实 store 的会话原样出现在手机页', realRows.length === 1
  && realRows[0].sessionId === realSessionId.toLowerCase()
  && realRows[0].title === '真实的直连会话', JSON.stringify(realRows[0] ?? {}).slice(0, 140));
check('真实 store 的行带可解析的 updatedAt，手机页能显示时间',
  typeof realRows[0]?.updatedAt === 'string' && !Number.isNaN(Date.parse(realRows[0].updatedAt)));
check('真实 store 下也没有密文帧', realFrames.length > 0 && realFrames.every(kind => kind === 'plain'), realFrames.join(','));
realStream.close();
await realHost.stop();
await rm(realDir, { recursive: true, force: true });
const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
