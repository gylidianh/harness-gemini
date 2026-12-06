// The tool contract for Agent Teams: what the leader is offered, what is refused, and what the
// generic executor will not run on its own. No model, no network.
//
// Run: node tests/teams-tools.mjs

import {
  AGENT_TOOLS, approvalSummary, executeTool, planToolExecution, validateTool,
} from '../app/server/tools.mjs';
import { TEAM_MEMBER_TOOL_NAMES, teamMemberTools } from '../app/server/teams.mjs';

const checks = [];
function check(name, ok, note = '') {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
}

async function rejects(fn, pattern) {
  try { await fn(); return false; } catch (error) { return pattern ? pattern.test(error.message) : true; }
}

const byName = name => AGENT_TOOLS.find(tool => tool.function.name === name);

const teamRun = byName('team_run');
check('team_run is offered to the agent', Boolean(teamRun));
check('team_run is described as a team of named members', /成员/.test(teamRun.function.description) && /看板/.test(teamRun.function.description));
const parameters = teamRun.function.parameters;
check('team_run requires a goal and members', parameters.required.join(',') === 'goal,members');
check('a team is capped at four members', parameters.properties.members.maxItems === 4 && parameters.properties.members.minItems === 1);
check('a member requires a name and a task', parameters.properties.members.items.required.join(',') === 'name,task');
check('members are closed to extra keys', parameters.properties.members.items.additionalProperties === false);
check('team_run does not ask for a model', !('model' in parameters.properties));

const memberToolNames = teamMemberTools().map(tool => tool.function.name);
check('the three board tools exist', memberToolNames.length === 3);
check('note and task stay member-only', ['team_note', 'team_task'].every(name => !byName(name)));
// 1.8.3: the leader has a team_message too, but it is the *leader* shape — it can name a team,
// and it can decide whether a member that already returned is started again.
check('the leader gets its own team_message with a wake switch', byName('team_message')?.function.parameters.properties.wake?.type === 'boolean');
check('the member team_message is the simpler one', !('wake' in teamMemberTools().find(tool => tool.function.name === 'team_message').function.parameters.properties));
check('the board tool set matches the interceptor list', memberToolNames.every(name => TEAM_MEMBER_TOOL_NAMES.has(name)) && TEAM_MEMBER_TOOL_NAMES.size === 3);

const good = { goal: '把落地页重做一版', members: [{ name: '前端', task: '重写首屏' }, { name: '接口', task: '整理接口' }] };
check('a valid team validates', await validateTool('team_run', good, process.cwd()).then(() => true, () => false));
check('no goal is refused by validation', await rejects(() => validateTool('team_run', { members: good.members }, process.cwd()), /goal/));
check('no members is refused by validation', await rejects(() => validateTool('team_run', { goal: 'g', members: [] }, process.cwd()), /至少一名成员/));
check('five members is refused by validation', await rejects(() => validateTool('team_run', {
  goal: 'g', members: Array.from({ length: 5 }, (_, index) => ({ name: `m${index}`, task: 't' })),
}, process.cwd()), /最多/));
check('a member without a task is refused by validation', await rejects(() => validateTool('team_run', { goal: 'g', members: [{ name: 'a' }] }, process.cwd()), /task/));
check('a non-object argument is refused', await rejects(() => validateTool('team_run', 'nope', process.cwd()), /对象/));

const plan = await planToolExecution('team_run', good, { workspace: process.cwd(), approvalMode: 'ask' });
check('starting a team needs no approval of its own', plan.requiresApproval === false, plan.reason);
check('a team cannot widen the workspace access', plan.access?.allowExternal === false);
check('the plan explains where approval really happens', /成员/.test(plan.reason) && /批准/.test(plan.reason));

const summary = approvalSummary('team_run', good, plan);
check('the approval card names the team and its members', summary.includes('团队') && summary.includes('前端') && summary.includes('接口'));
check('the approval card survives a broken spec', /团队|Agent Team/.test(approvalSummary('team_run', {}, plan)));

check('the generic executor refuses to start a team', await rejects(
  () => executeTool('team_run', good, { workspace: process.cwd(), signal: new AbortController().signal }),
  /只能由主代理/,
));


/* ------------------------------------------- 1.8.2 background + team controls */

const waitTool = AGENT_TOOLS.find(tool => tool.function.name === 'team_wait');
const statusTool = AGENT_TOOLS.find(tool => tool.function.name === 'team_status');
const stopTool = AGENT_TOOLS.find(tool => tool.function.name === 'team_stop');
check('team_wait is offered', Boolean(waitTool));
check('team_status is offered', Boolean(statusTool));
check('team_stop is offered', Boolean(stopTool));
check('the controls need no required argument', [waitTool, statusTool, stopTool].every(tool => !(tool.function.parameters.required ?? []).length));
check('team_wait bounds its wait', waitTool.function.parameters.properties.timeoutMs.maximum === 300_000);
check('team_run offers a background switch', parameters.properties.background.type === 'boolean');
const memberProps = parameters.properties.members.items.properties;
check('a member can name a model', memberProps.model.type === 'string');
check('a member can narrow its tools', memberProps.tools.type === 'array' && memberProps.tools.maxItems === 12);
check('a member still needs a name and a task', JSON.stringify(parameters.properties.members.items.required) === JSON.stringify(['name', 'task']));
check('a specified member model validates', (await rejects(() => validateTool('team_run', {
  goal: 'g', members: [{ name: 'a', task: 't', model: 'member-model', tools: ['read_file'] }],
}, process.cwd()))) === false);

for (const [name, summary] of [['team_wait', '等待团队'], ['team_status', '查看团队'], ['team_stop', '停止团队']]) {
  check(`${name} needs no approval`, (await planToolExecution(name, {}, { workspace: process.cwd(), approvalMode: 'ask' })).requiresApproval === false);
  check(`${name} cannot widen access`, (await planToolExecution(name, {}, { workspace: process.cwd(), approvalMode: 'ask' })).access.allowExternal === false);
  check(`${name} explains itself on the approval card`, approvalSummary(name, {}).includes(summary));
  check(`${name} is refused by the generic executor`, await rejects(
    () => executeTool(name, {}, { workspace: process.cwd(), signal: new AbortController().signal }), /只能由主代理/,
  ));
}
check('a team id is bounded', await rejects(() => validateTool('team_wait', { teamId: 'x'.repeat(400) }, process.cwd()), /团队 id/));
// 1.7.6: an over-limit wait is clamped, not rejected — a rejected call reads to the model as
// "this tool does not work here".
const clampedWait = { timeoutMs: 999_999 };
check('an over-limit wait is accepted', (await rejects(() => validateTool('team_wait', clampedWait, process.cwd()))) === false);
check('an over-limit wait is clamped to 300 s', clampedWait.timeoutMs === 300_000, String(clampedWait.timeoutMs));
check('a short wait is accepted', (await rejects(() => validateTool('team_wait', { timeoutMs: 5_000 }, process.cwd()))) === false);

/* ------------------------------------------- 1.8.3 wake + another connection */

const messageTool = byName('team_message');
check('team_message needs a recipient and text', JSON.stringify(messageTool.function.parameters.required) === JSON.stringify(['to', 'text']));
check('team_message can be aimed at a team', messageTool.function.parameters.properties.teamId.type === 'string');
check('a member can be given another connection', byName('team_run').function.parameters.properties.members.items.properties.profile.type === 'string');
check('sending needs no approval', (await planToolExecution('team_message', { to: '甲', text: '继续' }, { approvalMode: 'ask', workspace: process.cwd() })).requiresApproval === false);
check('a message cannot widen access', (await planToolExecution('team_message', { to: '甲', text: '继续' }, { approvalMode: 'ask', workspace: process.cwd() })).access.allowExternal === false);
check('the approval card names the recipient', approvalSummary('team_message', { to: '甲', text: '补充一下' }).includes('甲'));
check('a message to a member validates', !(await rejects(() => validateTool('team_message', { to: '甲', text: '看到请回' }, process.cwd()))));
check('an over-long message is refused', await rejects(() => validateTool('team_message', { to: '甲', text: 'x'.repeat(1300) }, process.cwd()), /留言内容/));
check('a non-boolean wake is refused', await rejects(() => validateTool('team_message', { to: '甲', text: 'x', wake: 'yes' }, process.cwd()), /wake/));
check('a message without a recipient is refused', await rejects(() => validateTool('team_message', { text: 'x' }, process.cwd()), /收件成员/));
check('team_message is refused by the generic executor', await rejects(
  () => executeTool('team_message', { to: '甲', text: 'x' }, { workspace: process.cwd(), signal: new AbortController().signal }),
  /只能由主代理/,
));

const failed = checks.filter(item => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exit(1);
