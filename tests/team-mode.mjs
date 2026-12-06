// 「团队」开关打开之后，这一轮必须从 team_run 开始。
//
// 1.9.2 之前，提示词里有两处、team_run 描述里有一处「一件小事自己做完更快」：模型只要判断
// 这件事不大，就有三处文字支持它一个人干完，开关看起来像没生效。这里把三处都钉住：
//
//   1. teamModeGuidance(开关打开) 里只有 Team 这一条路，例外只有两种；
//   2. 通用那段发现性提示在开关打开时不再追加（返回 ''）；
//   3. team_run 的描述随开关切换，且不再带「单件小事自己做」的尾巴；
//   4. 真正动手的工具在组队之前会被 teamWriteGate 拦住，读操作永远不拦。
//
// Usage: node tests/team-mode.mjs
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const {
  teamModeGuidance, teamWriteGate, teamRunDescription,
  TEAM_MODE_GUIDANCE, TEAM_MODE_CHAT_GUIDANCE, TEAM_GATED_TOOLS,
} = await import('../app/server/app.mjs');

const results = [];
const check = (name, ok, note = '') => results.push({ name, ok: Boolean(ok), note: String(note ?? '') });

// --- 1. 开关关着：一个字都不加 ---------------------------------------------------------------
check('开关关着时不追加任何团队指令', teamModeGuidance({ mode: 'agent' }) === '' && teamModeGuidance({ mode: 'chat' }) === '');

// --- 2. 开关打开（编程模式）：必须组队，且没有「自己做更快」的出口 ----------------------------
const agentOn = teamModeGuidance({ mode: 'agent', subagent: true });
check('开关打开时要求用 team_run 组队', agentOn.includes('必须用 team_run'), agentOn.slice(0, 40));
check('先建清单、再组队、最后用 team_wait 收',
  agentOn.includes('先用 update_tasks 建立任务清单 → 立刻调用一次 team_run') && agentOn.includes('用 team_wait 收'));
check('写明成员数量与每名成员要写什么', agentOn.includes('1–4 名成员') && agentOn.includes('期望产出'));
check('只留两种例外（打招呼/纯提问、上一轮团队还没结束）',
  agentOn.includes('打招呼') && agentOn.includes('上一轮团队还没结束'));
check('不再提供「任务太小就自己做」的出口',
  !/自己做更快|不要为了并行而并行|自己做完更快/.test(agentOn), agentOn.match(/自己做更快|不要为了并行而并行/)?.[0] ?? '');
check('明说这个开关就是为了不让模型一个人干完', agentOn.includes('不让模型自己一个人干完'));

// --- 3. 开关打开（聊天模式）：没有 team_run，只能只读并行 + 提示切模式 -----------------------
const chatOn = teamModeGuidance({ mode: 'chat', subagent: true });
check('聊天模式下指向「编程」模式', chatOn === TEAM_MODE_CHAT_GUIDANCE && chatOn.includes('编程'));
check('聊天模式只允许只读委派', chatOn.includes('spawn_subagent') && chatOn.includes('只读'));

// --- 4. 工具描述跟着开关走 --------------------------------------------------------------------
const base = '组建一个 Agent Team：把目标拆成几项互不依赖的工作，交给具名成员并行完成。';
const describedOn = teamRunDescription(base, { mode: 'agent', subagent: true });
const describedOff = teamRunDescription(base, { mode: 'agent' });
check('打开时描述要求从 team_run 开始', describedOn.startsWith(base) && describedOn.includes('本轮用户已打开「团队」开关'));
check('打开时不再劝人自己做', !/单件小事|自己做更快/.test(describedOn));
check('关着时保留「什么时候该用」的提示', describedOff.includes('只有确实能拆成') && !describedOff.includes('本轮用户已打开'));
check('team_run 描述里没有相反的两种建议同时出现',
  !describedOn.includes('只有确实能拆成') || !describedOn.includes('单件小事'));

// --- 5. 组队之前不动手：真正的闸门 ------------------------------------------------------------
const gated = toolName => teamWriteGate({ mode: 'agent', subagent: true, teamStarted: false, toolName });
check('动手类工具在组队前被拦下', TEAM_GATED_TOOLS.every(name => typeof gated(name) === 'string'), TEAM_GATED_TOOLS.join(','));
check('拦截说明里点名了这个工具，并让人先调用 team_run',
  gated('run_command').includes('run_command') && gated('run_command').includes('先调用 team_run'));
check('读文件和清单永远不拦',
  ['read_file', 'list_directory', 'fetch_url', 'web_search', 'update_tasks', 'ask_user', 'team_wait', 'team_status', 'team_message', 'team_stop']
    .every(name => gated(name) === null));
check('组过队之后放行', teamWriteGate({ mode: 'agent', subagent: true, teamStarted: true, toolName: 'write_file' }) === null);
check('开关关着时不拦', teamWriteGate({ mode: 'agent', subagent: false, teamStarted: false, toolName: 'write_file' }) === null);
check('聊天模式下不拦（那里本来就没有写工具）', teamWriteGate({ mode: 'chat', subagent: true, teamStarted: false, toolName: 'write_file' }) === null);

// --- 6. 接线：这三处必须真的被用上 ------------------------------------------------------------
const here = path.resolve(import.meta.dirname, '..');
const source = await readFile(path.join(here, 'src', 'server', 'app.mjs'), 'utf8');
check('提示词用的是 teamModeGuidance', source.includes('const delegationGuidance = teamModeGuidance({ mode, subagent });'));
check('通用提示在开关打开时被跳过', source.includes("const teamGuidance = mode === 'agent' && subagent !== true"));
check('工具描述走 teamRunDescription', source.includes('description: teamRunDescription(tool.function.description, { mode, subagent })'));
check('动手前先过 teamWriteGate', source.includes('const teamRefusal = teamWriteGate({ mode: run.mode, subagent: run.subagent === true, teamStarted, toolName: tool.name });'));
check('组队成功后置位 teamStarted', source.includes('if (!settled.failure) teamStarted = true;'));
check('只有 team_run 这一处置位', (source.match(/teamStarted = true/g) ?? []).length === 1);

const tools = await readFile(path.join(here, 'src', 'server', 'tools.mjs'), 'utf8');
check('team_run 描述里不再写死「单件小事自己做完更快」', !tools.includes('单件小事自己做完更快'));

const failed = results.filter(result => !result.ok);
for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.note ? ` — ${result.note}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
