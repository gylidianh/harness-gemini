// 1.7.6: run_command must not fail because of the timeout value.
//   - a long timeout (build-sized) is accepted, up to the 10-minute ceiling
//   - an over-ceiling / under-floor / string value is clamped, not rejected
//   - only a non-numeric value is a real error
// Run: node tests/command-timeout.mjs
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src', 'server', 'tools.mjs')).href);
const { planToolExecution, executeTool } = mod;

let passed = 0, failed = 0;
const check = (name, ok, note = '') => { if (ok) { passed++; console.log(`ok   ${name}`); } else { failed++; console.log(`FAIL ${name}${note ? ' — ' + note : ''}`); } };

const workspace = await mkdtemp(path.join(tmpdir(), 'hg-cmd-timeout-'));
const signal = new AbortController().signal;
const command = process.platform === 'win32' ? "Write-Output ok" : "echo ok";

async function call(args) {
  const plan = await planToolExecution('run_command', args, { workspace, approvalMode: 'full' });
  return executeTool('run_command', args, { workspace, signal, access: plan.access });
}

try {
  // 1. 构建级别的长时限不再被拒
  const a = { command, timeoutMs: 120000 };
  const ra = await call(a);
  check('timeoutMs=120000 被接受并执行', ra.exitCode === 0, JSON.stringify(ra));
  check('timeoutMs=120000 原样保留', a.timeoutMs === 120000, String(a.timeoutMs));

  // 2. 5 分钟（现在在允许范围内）原样通过 —— 这正是旧版会拒绝的值
  const b = { command, timeoutMs: 300000 };
  const rb = await call(b);
  check('timeoutMs=300000 现在被接受且原样保留', rb.exitCode === 0 && b.timeoutMs === 300000, `${rb.exitCode}/${b.timeoutMs}`);

  // 3. 超过 10 分钟上限 → 夹到 600000
  const c = { command, timeoutMs: 900000 };
  await call(c);
  check('timeoutMs=900000 夹到 600000', c.timeoutMs === 600000, String(c.timeoutMs));

  // 4. 低于下限 → 夹到 1 秒
  const d = { command, timeoutMs: 200 };
  await call(d);
  check('timeoutMs=200 夹到 1000', d.timeoutMs === 1000, String(d.timeoutMs));

  // 5. 数字字符串按数字处理
  const e = { command, timeoutMs: '45000' };
  const re = await call(e);
  check('timeoutMs="45000"（字符串）被接受', re.exitCode === 0 && e.timeoutMs === 45000, `${re.exitCode}/${e.timeoutMs}`);

  // 6. 省略 → 默认照常
  const f = { command };
  const rf = await call(f);
  check('省略 timeoutMs 默认执行', rf.exitCode === 0, String(rf.exitCode));

  // 7. 非数字才是真错误
  let threw = null;
  try { await call({ command, timeoutMs: 'abc' }); } catch (error) { threw = error; }
  check('timeoutMs="abc" 报错', Boolean(threw) && /整数毫秒/.test(String(threw.message)), String(threw && threw.message));

  // 8. 旧的硬拒绝文案已不复存在
  let old = null;
  try { await call({ command, timeoutMs: 120000 }); } catch (error) { old = error; }
  check('120000 不再触发「命令时限必须在 1 到 60 秒之间」', old === null);
} finally {
  await rm(workspace, { recursive: true, force: true });
}
console.log(`\n${passed}/${passed + failed} checks passed`);
if (failed) process.exit(1);
