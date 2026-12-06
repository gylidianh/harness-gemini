// 回归：局域网明文（非安全上下文）里，协议模块必须还能造出消息 id。
//
// 这是 1.9.5 那次「手机上就是看不到会话」的真根因：手机打开的是 http://192.168.x.x:8791，
// 浏览器在这种源上把 crypto.randomUUID 和 crypto.subtle 都藏起来，只留 crypto.getRandomValues。
// 而 newId() 当时是裸调用 crypto.randomUUID()，于是 sealPlain() 直接抛 TypeError，页面连一个
// invoke 都发不出去 —— 配对成功、显示「已连接」、会话列表永远是「暂无会话」。
//
// Run: node tests/relay-plain-id.mjs

import { isId, newId, openPlain, sealPlain, ReplayGuard } from '../app/shared/relay-protocol.mjs';

const results = [];
const check = (name, ok, note = '') => {
  results.push({ name, ok: Boolean(ok), note: String(note ?? '') });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
};

// ---------------------------------------------------------------- 正常的 Node 环境
const normalId = newId();
check('Node 里 newId() 给出合法 id', isId(normalId), normalId);
check('Node 里连续两个 id 不同', newId() !== newId());

// ------------------------------------------------- 模拟局域网 http：没有 randomUUID，没有 subtle
const realCrypto = globalThis.crypto;
const insecure = { getRandomValues: array => realCrypto.getRandomValues(array) };
const install = () => Object.defineProperty(globalThis, 'crypto', { value: insecure, configurable: true, writable: true });
const restore = () => Object.defineProperty(globalThis, 'crypto', { value: realCrypto, configurable: true, writable: true });

install();
try {
  check('模拟环境确实没有 randomUUID', typeof globalThis.crypto.randomUUID === 'undefined');
  check('模拟环境确实没有 subtle', typeof globalThis.crypto.subtle === 'undefined');
  check('模拟环境保留了 getRandomValues', typeof globalThis.crypto.getRandomValues === 'function');

  const id = newId();
  check('非安全上下文里 newId() 不再抛错', typeof id === 'string', String(id));
  check('非安全上下文里 newId() 仍是合法 UUID', isId(id), String(id));
  check('是 UUIDv4（第 13 位为 4）', id[14] === '4', id);
  check('变体位正确（第 17 位属于 8/9/a/b）', '89ab'.includes(id[19]), id);

  const many = new Set();
  for (let index = 0; index < 2_000; index++) many.add(newId());
  check('2000 个 id 无重复', many.size === 2_000, `unique=${many.size}`);

  // 这才是真正的症状：明文信封造不出来，页面一个请求都发不出去。
  const envelope = sealPlain('invoke', { action: 'sessions.list', params: {} });
  check('明文信封能造出来（sealPlain）', Boolean(envelope?.plain === true), JSON.stringify(envelope).slice(0, 96));
  check('信封 id 合法', isId(envelope.id), envelope.id);
  check('信封能被自己打开（openPlain）', openPlain(envelope).payload.action === 'sessions.list');

  const guard = new ReplayGuard();
  check('ReplayGuard 接受这个信封的 id', guard.accept(envelope.id, envelope.ts) === true);
  check('同一个 id 再来一次被拒（重放）', guard.accept(envelope.id, envelope.ts) === false);
} finally {
  restore();
}

// ---------------------------------------------------------------------------- 源码层
const { readFile } = await import('node:fs/promises');
const source = await readFile(new URL('../app/shared/relay-protocol.mjs', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('export function newId()'), source.indexOf('export function utf8('));
check('newId() 里有 getRandomValues 回退', body.includes('getRandomValues'));
check('newId() 不再裸调用 randomUUID', !/return\s+globalThis\.crypto\.randomUUID\(\)/.test(body));
check('回退路径写的是 version 4 位', body.includes('0x40') && body.includes('0x80'));

const failed = results.filter(item => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  for (const item of failed) console.log(`FAILED: ${item.name} — ${item.note}`);
  process.exit(1);
}
