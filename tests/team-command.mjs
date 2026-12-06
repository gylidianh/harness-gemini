// Offline proof that the composer's `/team` shortcut really turns team mode on.
//
// 1.8.5 renamed the command from「调用子代理」/`/subagent` to「团队」/`/team` in five places and
// missed one: the prefix parser that strips the command from the message and flips the switch.
// Typing `/team 帮我拆一下` therefore sent the literal text and left the switch off — which reads
// as "团队模式，调用不生效".
//
// This test reads the shipped bundle, lifts the real `Tw` function out of it (no copy, no
// re-implementation) and runs it against the strings a person would actually type. It then checks
// that the five places that name this command still agree, so the next rename cannot quietly go
// half-done again.
//
// Run: node tests/team-command.mjs
import { readFileSync } from 'node:fs';
import path from 'node:path';

const BUNDLE = path.join(import.meta.dirname, '..', 'src', 'dist', 'assets', 'index-BWW8q4t7.js');
const bundle = readFileSync(BUNDLE, 'utf8');

const results = [];
function check(name, ok, note = '') {
  results.push({ name, ok: Boolean(ok), note: String(note) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
}

/** Cuts `function Tw(e){...}` out of the bundle by brace matching (the body has no strings with braces). */
function liftFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`bundle 里找不到 ${name}`);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`${name} 没有闭合`);
}

const twSource = liftFunction(bundle, 'Tw');
const Tw = new Function('aw', `return (${twSource});`)([
  { id: 'subagent', name: 'team', label: '/team', aliases: ['团队', '组建团队', 'team', 'subagent'], action: 'toggle-subagent' },
]);

const cases = [
  ['/team 帮我把官网拆成三块', '帮我把官网拆成三块'],
  ['/team', ''],
  ['/team   ', ''],
  ['/TEAM 大小写也认', '大小写也认'],
  ['/团队 中文别名', '中文别名'],
  ['/组建团队 另一个别名', '另一个别名'],
  ['/subagent 旧写法仍然可用', '旧写法仍然可用'],
  ['/team，中文逗号后面就是正文', '中文逗号后面就是正文'],
  ['/team/斜杠也算分隔', '斜杠也算分隔'],
];
for (const [input, rest] of cases) {
  const parsed = Tw(input);
  check(`「${input}」被认成团队命令`, parsed !== null && parsed.rest === rest, parsed === null ? 'null' : JSON.stringify(parsed.rest));
}

for (const input of ['/teams 不是这条命令', '/teamx', '你好 /team', '/teammate 你好', '/tea']) {
  check(`「${input}」不会被误认`, Tw(input) === null, JSON.stringify(Tw(input)));
}

// A command table without that action must not throw: an old bundle, or a future rename, still
// has to leave the message alone rather than crash the composer.
const TwWithoutCommand = new Function('aw', `return (${liftFunction(bundle, 'Tw')});`)([]);
check('命令表里没有这条时返回 null 而不是抛错', TwWithoutCommand('/team x') === null);

// --- the five places must name the same thing ----------------------------------------------
const command = /{id:`subagent`,name:`team`[^}]*action:`toggle-subagent`}/.exec(bundle)?.[0] ?? '';
check('命令表里是 /team 和团队别名', command.includes('label:`/team`') && command.includes('团队'), command.slice(0, 80));
check('前缀解析从命令表取名字，不再写死', twSource.includes('action===`toggle-subagent`') && !twSource.includes('\\/subagent(?='), twSource.slice(0, 90));
check('芯片写着「团队」', bundle.includes('className:`subagent-chip-name`,children:`团队`'));
check('开关提示讲团队', bundle.includes('团队模式已开启：让队长用 team_run 组队'));
check('空状态指向 /team', bundle.includes('或输入 /team，让队长把活拆给成员'));
check('菜单扫到的是中文别名而不是旧名', bundle.includes('aliases:[`团队`,`组建团队`,`team`,`subagent`]'));

// The chip is what the user sees once the switch is on; it must exist in the same bundle.
check('芯片渲染函数还在', bundle.includes('className:`skill-chip subagent-chip'));
check('关闭按钮的说明也改了', bundle.includes('`关闭团队模式`'));

// The server side has to be saying the same thing, or the switch would only change a label.
const server = readFileSync(path.join(import.meta.dirname, '..', 'src', 'server', 'app.mjs'), 'utf8');
check('提示词让模型用 team_run 组队', server.includes('用 team_run 组建一个小团队'));
check('聊天模式说明了团队只在编程模式', server.includes('团队只在「编程」模式提供'));

const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
