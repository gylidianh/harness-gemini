// Agent Teams, offline proof: no model, no network, no Electron.
//
// Covers the four things that decide whether the board is trustworthy:
//   1. a team specification is bounded, de-duplicated and rejected before anything starts;
//   2. the board keeps one card per member, resolves dependencies and never exceeds its caps;
//   3. a member's inbox delivers exactly once, and only to members that are still working;
//   4. members really run at the same time, one failure does not hide the others' conclusions,
//      and stopping the turn stops every member.
//
// Run: node tests/teams-board.mjs

import {
  MAX_MEMBER_PROFILE_CHARS, MAX_MEMBER_TOOLS, MAX_MEMBER_WAKES, MAX_TEAM_MEMBERS, MAX_TEAM_MESSAGES,
  MAX_TEAM_TASKS, TeamBoard, createPublisher, filterMemberTools, memberPrompt, normalizeMemberToolArgs,
  normalizeTeamArgs, runMember, runTeam, teamMemberTools, teamProgressResult, teamToolResult,
} from '../app/server/teams.mjs';

const checks = [];
function check(name, ok, note = '') {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
}

function throws(fn, pattern) {
  try { fn(); return false; } catch (error) { return pattern ? pattern.test(error.message) : true; }
}

async function rejects(fn, pattern) {
  try { await fn(); return false; } catch (error) { return pattern ? pattern.test(error.message) : true; }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/* ------------------------------------------------------- specification */

const normalized = normalizeTeamArgs({
  name: '  官网改版  ',
  goal: '  把落地页重做一版  ',
  members: [
    { name: '前端', role: '页面实现', task: '重写首屏' },
    { name: '前端', task: '测量性能' },
    { task: '整理文案' },
  ],
});
check('names are trimmed and de-duplicated', normalized.members.map(member => member.name).join(',') === '前端,前端2,成员3', normalized.members.map(member => member.name).join(','));
check('goal and team name are trimmed', normalized.name === '官网改版' && normalized.goal === '把落地页重做一版');
check('a missing role defaults to 成员', normalized.members[0].role === '页面实现' && normalized.members[1].role === '成员');
check('a missing team name gets one', normalizeTeamArgs({ goal: 'g', members: [{ task: 't' }] }).name === '团队 · 1 人');
check('no goal is refused', throws(() => normalizeTeamArgs({ members: [{ task: 't' }] }), /goal/));
check('no members is refused', throws(() => normalizeTeamArgs({ goal: 'g', members: [] }), /至少一名成员/));
check('a member without a task is refused', throws(() => normalizeTeamArgs({ goal: 'g', members: [{ name: 'a' }] }), /缺少 task/));
check(`more than ${MAX_TEAM_MEMBERS} members is refused`, throws(() => normalizeTeamArgs({
  goal: 'g', members: Array.from({ length: MAX_TEAM_MEMBERS + 1 }, (_, index) => ({ name: `m${index}`, task: 't' })),
}), /最多/));
check('a huge task is clipped, not rejected', normalizeTeamArgs({ goal: 'g', members: [{ task: 'x'.repeat(9_000) }] }).members[0].task.length === 4_000);

/* --------------------------------------------------------------- board */

const board = new TeamBoard({
  name: '官网改版', goal: '把落地页重做一版', sessionId: 'session-1', workspace: 'C:/work',
  members: [{ id: 'm1', name: '甲', role: '前端', task: '重写首屏' }, { id: 'm2', name: '乙', role: '后端', task: '整理接口' }],
});
check('every member starts with a card it owns', board.tasks.length === 2 && board.tasks.every(task => task.owner), board.tasks.map(task => `${task.title}:${task.owner}`).join(' '));
check('the board starts running and announces itself', board.status === 'running' && board.messages[0].kind === 'system');

const second = board.addTask({ title: '压测', owner: null, dependsOn: [board.tasks[0].id] });
check('a dependency given as an id is kept', second.dependsOn.length === 1 && second.dependsOn[0] === board.tasks[0].id);
const third = board.addTask({ title: '发布说明', dependsOn: ['压测'] });
check('a dependency given as a title is resolved', third.dependsOn.length === 1 && third.dependsOn[0] === second.id);
check('an unknown dependency is dropped, not invented', board.addTask({ title: 'x', dependsOn: ['不存在'] }).dependsOn.length === 0);
check('an empty title is refused', throws(() => board.addTask({ title: '  ' }), /title/));

check('claiming an unowned card assigns it', board.claimTask(second.id, '乙', 'm2').owner === '乙');
check('claiming someone else\'s card is refused', throws(() => board.claimTask(second.id, '甲', 'm1'), /已经由/));
check('an unknown status is refused', throws(() => board.updateTask(second.id, { status: 'almost' }), /任务状态/));
check('a result can be attached to a card', board.updateTask(second.id, { status: 'done', result: '并发 200 通过' }).result === '并发 200 通过');

const delivery = board.sendMessage({ from: '甲', to: '乙', text: '接口用 v2 前缀' });
check('a message is addressed to one member', delivery.deliveredTo.join(',') === '乙');
check('the hand-off is visible on the board', board.messages.at(-1).kind === 'message');
const inbox = board.takeInbox('m2');
check('the inbox delivers exactly once', inbox.length === 1 && inbox[0].includes('v2') && board.takeInbox('m2').length === 0);
check('an unknown recipient is refused', throws(() => board.sendMessage({ from: '甲', to: '丙', text: 'x' }), /没有成员/));

board.updateMember('m2', { status: 'done' });
const selfBroadcast = board.sendMessage({ from: '甲', to: '*', text: '收尾了' });
const leaderBroadcast = board.sendMessage({ from: '队长', to: '*', text: '收尾了' });
check('a broadcast skips members that already finished and excludes sender itself',
  selfBroadcast.deliveredTo.length === 0 && leaderBroadcast.deliveredTo.join(',') === '甲',
  `self=${selfBroadcast.deliveredTo.join(',')} leader=${leaderBroadcast.deliveredTo.join(',')}`);

board.completeMemberTasks('m1', 'done', '首屏重写完成');
check('a finished member closes its own card', board.tasks.filter(task => task.memberId === 'm1').every(task => task.status === 'done' && task.result.includes('首屏')));
check('progress counts the cards', board.stats().done >= 2 && board.stats().percent > 0, JSON.stringify(board.stats()));

board.finish();
check('finishing settles every open card', board.status === 'done' && board.tasks.every(task => ['done', 'failed'].includes(task.status)));

const snapshot = board.snapshot();
check('the snapshot is bounded', snapshot.messages.length <= 40 && snapshot.goal.length <= 2_000);
check('the snapshot counts mailboxes instead of shipping them', snapshot.members.every(member => typeof member.inbox === 'number') && !snapshot.members.some(member => Array.isArray(member.inboxText)));
check('the snapshot carries the shape the panel draws', Array.isArray(snapshot.members) && Array.isArray(snapshot.tasks) && Array.isArray(snapshot.messages) && snapshot.stats.total === snapshot.tasks.length);
check('a summary reports conclusions, not transcripts', teamToolResult(board).members.every(member => 'answer' in member) && teamToolResult(board).messages.length <= 12);

const crowded = new TeamBoard({ name: 'T', goal: 'g', members: [{ name: 'a', task: 't' }] });
for (let index = 0; index < MAX_TEAM_MESSAGES + 40; index++) crowded.note({ from: 'a', text: `n${index}` });
check('the message log is capped', crowded.messages.length === MAX_TEAM_MESSAGES, String(crowded.messages.length));
check('the task cap is enforced', (() => {
  const small = new TeamBoard({ name: 'T', goal: 'g', members: [{ name: 'a', task: 't' }] });
  for (let index = small.tasks.length; index < MAX_TEAM_TASKS; index++) small.addTask({ title: `t${index}` });
  return throws(() => small.addTask({ title: 'one too many' }), /最多/);
})());

/* ------------------------------------------------------------- member view */

const prompt = memberPrompt({ board, member: board.members[0] });
check('a member prompt contains the goal, its task and the rules', prompt.includes('把落地页重做一版') && prompt.includes('重写首屏') && prompt.includes('team_note'));
check('a member prompt names its teammates', prompt.includes('乙'));
check('member tools are the three board tools', teamMemberTools().map(tool => tool.function.name).join(',') === 'team_note,team_message,team_task');
check('a note is normalized', normalizeMemberToolArgs('team_note', { text: 'ok', kind: 'finding' }).kind === 'finding');
check('an unknown note kind falls back to note', normalizeMemberToolArgs('team_note', { text: 'ok', kind: 'nope' }).kind === 'note');
check('an empty note is refused', throws(() => normalizeMemberToolArgs('team_note', { text: '  ' }), /看板内容/));
check('a message needs a recipient', throws(() => normalizeMemberToolArgs('team_message', { text: 'hi' }), /收件成员/));
check('a task dependsOn is clipped to four', normalizeMemberToolArgs('team_task', { title: 't', dependsOn: ['a', 'b', 'c', 'd', 'e'] }).dependsOn.length === 4);

/* --------------------------------------------------------- scheduling */

const concurrent = new TeamBoard({
  name: '并发', goal: 'g',
  members: [{ id: 'm1', name: '慢', task: 'a' }, { id: 'm2', name: '快', task: 'b' }],
});
const order = [];
const handled = [];
const runOutcome = await runTeam({
  board: concurrent,
  publish: async () => {},
  runner: async (member, ctx) => {
    order.push(`${member.name}:start`);
    if (member.name === '慢') {
      ctx.note('慢的发现', 'finding');
      ctx.message({ to: '快', text: '先别动配置' });
      await sleep(40);
    } else {
      await sleep(5);
      const task = ctx.addTask({ title: '补齐图标', claim: true });
      handled.push(task.owner);
      await sleep(5);
    }
    order.push(`${member.name}:end`);
    return { status: 'done', text: `${member.name} 的结论`, rounds: 2, steps: 3 };
  },
});
check('members start before either finishes', order[0].endsWith(':start') && order[1].endsWith(':start'), order.join(' '));
check('the team ends done when everyone returned', concurrent.status === 'done' && runOutcome.status === 'done');
check('every member reports a conclusion', concurrent.members.every(member => member.status === 'done' && member.text.includes('结论')));
check('a member can claim a card it added', handled[0] === '快');
check('a note from a member lands on the board', concurrent.messages.some(message => message.kind === 'finding' && message.from === '慢'));
check('a member-to-member message is queued', concurrent.takeInbox('m2').some(text => text.includes('先别动配置')));
check('rounds and steps are kept per member', concurrent.members[0].rounds === 2 && concurrent.members[0].steps === 3);
check('member cards follow their run', concurrent.tasks.filter(task => task.memberId === 'm1').every(task => task.status === 'done'));

const failing = new TeamBoard({ name: '失败', goal: 'g', members: [{ id: 'm1', name: '坏', task: 'a' }, { id: 'm2', name: '好', task: 'b' }] });
await runTeam({
  board: failing, publish: async () => {},
  runner: async member => {
    if (member.name === '坏') throw new Error('上游炸了');
    return { status: 'done', text: '好的结论', rounds: 1, steps: 1 };
  },
});
check('one failure does not hide the other conclusion', failing.status === 'failed' && failing.members[1].text === '好的结论');
check('the failed member is marked and explains itself', failing.members[0].status === 'error' && failing.members[0].error.includes('上游炸了'));
check('the failure is visible as a blocker', failing.messages.some(message => message.kind === 'blocker'));

const controller = new AbortController();
const stopped = new TeamBoard({ name: '停止', goal: 'g', members: [{ id: 'm1', name: '甲', task: 'a' }] });
await runTeam({ board: stopped, signal: controller.signal, publish: async () => {}, runner: async () => { throw new Error('unreachable'); } });
controller.abort();
const stoppedCancel = new TeamBoard({ name: '停止', goal: 'g', members: [{ id: 'm1', name: '甲', task: 'a' }] });
const signal = new AbortController();
signal.abort();
await runTeam({
  board: stoppedCancel, signal: signal.signal, publish: async () => {},
  runner: async () => ({ status: 'done', text: 'x' }),
});
check('an aborted turn marks the team cancelled', stoppedCancel.status === 'cancelled' && stoppedCancel.members[0].status === 'cancelled');
check('a member that throws before doing anything fails the team, not the caller', stopped.status === 'failed', stopped.status);

/* ---------------------------------------------------------------- frames */

let emitted = 0;
const publish = createPublisher(async () => { emitted += 1; }, { intervalMs: 10_000 });
await publish(true);
await publish(false);
await publish(false);
await publish(false);
check('a throttled publish collapses into one frame', emitted === 1, String(emitted));
await publish(true);
check('a forced publish always goes out', emitted === 2, String(emitted));


/* ------------------------------------ 1.8.2 background mode and per-member limits */

const backgroundSpec = normalizeTeamArgs({ goal: '一起做', members: [{ name: '甲', task: 'a' }] });
check('a team runs in the background by default', backgroundSpec.background === true);
check('a team can still be asked to block', normalizeTeamArgs({ goal: 'g', members: [{ name: 'a', task: 't' }], background: false }).background === false);
const limited = normalizeTeamArgs({
  goal: 'g',
  members: [{ name: '甲', task: 't', model: '  member-model  ', tools: ['read_file', 'read_file', 'web_search'] }],
});
check('a member model is trimmed', limited.members[0].model === 'member-model', JSON.stringify(limited.members[0].model));
check('a member tool list is de-duplicated', JSON.stringify(limited.members[0].tools) === JSON.stringify(['read_file', 'web_search']));
check('a member without limits asks for nothing', normalizeTeamArgs({ goal: 'g', members: [{ name: 'a', task: 't' }] }).members[0].tools.length === 0);
check('a member cannot name more tools than the cap', normalizeTeamArgs({
  goal: 'g', members: [{ name: 'a', task: 't', tools: Array.from({ length: 40 }, (_, index) => 't' + index) }],
}).members[0].tools.length === MAX_MEMBER_TOOLS, String(MAX_MEMBER_TOOLS));

const backgroundBoard = new TeamBoard({ ...backgroundSpec, background: true });
check('the board records the mode', backgroundBoard.mode === 'background');
check('a blocking board says so', new TeamBoard({ name: 'b', goal: 'g', members: [{ name: 'a', task: 't' }], background: false }).mode === 'blocking');
check('a member starts with no granted tools', backgroundBoard.members[0].toolsGranted === null);

const pool = [
  { type: 'function', function: { name: 'read_file' } },
  { type: 'function', function: { name: 'run_command' } },
];
const everything = filterMemberTools(pool, []);
check('no request means everything the leader has', everything.tools.length === 2 && everything.dropped.length === 0);
const narrowed = filterMemberTools(pool, ['read_file', 'nope']);
check('a request narrows the tool set', JSON.stringify(narrowed.granted) === JSON.stringify(['read_file']));
check('an unavailable tool is reported, not invented', JSON.stringify(narrowed.dropped) === JSON.stringify(['nope']));
backgroundBoard.setMemberTools('m1', narrowed);
check('the board keeps what the member really got', JSON.stringify(backgroundBoard.members[0].toolsGranted) === JSON.stringify(['read_file']));
check('the board keeps what was dropped', JSON.stringify(backgroundBoard.members[0].toolsDropped) === JSON.stringify(['nope']));

const approvalEntry = backgroundBoard.addApproval({ member: '甲', tool: 'run_command', summary: '将运行命令：echo hi' });
check('an approval starts pending and unbound', approvalEntry.status === 'pending' && approvalEntry.approvalId === null);
check('nothing is clickable before the id exists', backgroundBoard.pendingApprovals().length === 0);
backgroundBoard.bindApproval(approvalEntry.id, 'uuid-1');
check('a bound approval becomes answerable', backgroundBoard.pendingApprovals().length === 1);
check('the approval is also a hand-off the reader sees', backgroundBoard.messages.some(message => message.kind === 'approval'));
backgroundBoard.resolveApproval(approvalEntry.id, true);
check('a resolved approval leaves the inbox', backgroundBoard.pendingApprovals().length === 0);
check('the decision is recorded', backgroundBoard.approvals.find(item => item.id === approvalEntry.id).status === 'approved');
const limitSnap = backgroundBoard.snapshot();
check('the snapshot carries the approvals', Array.isArray(limitSnap.approvals) && limitSnap.approvals[0].approvalId === 'uuid-1');
check('the snapshot carries the mode', limitSnap.mode === 'background');
check('the snapshot carries per-member limits', 'model' in limitSnap.members[0] && 'toolsGranted' in limitSnap.members[0]);

const runningProgress = teamProgressResult(backgroundBoard);
check('the progress view keeps the mode', runningProgress.mode === 'background');
check('the progress view says who is running', Array.isArray(runningProgress.running));
check('a running team is described as running', runningProgress.note.includes('还在运行'));
backgroundBoard.finish();
const finishedProgress = teamProgressResult(backgroundBoard);
check('a finished team says so', finishedProgress.status === 'done' && finishedProgress.note.includes('结束'));


check('filterMemberTools is exported for the server', typeof filterMemberTools === 'function');
check('teamProgressResult is exported for the server', typeof teamProgressResult === 'function');

/* ------------------------------------- 1.8.3: wake, idle time and connections */

check('a member can name another connection',
  normalizeTeamArgs({ goal: 'g', members: [{ name: 'a', task: 't', profile: '备用' }] }).members[0].profile === '备用');
check('a connection name is bounded',
  normalizeTeamArgs({ goal: 'g', members: [{ name: 'a', task: 't', profile: 'x'.repeat(200) }] }).members[0].profile.length === MAX_MEMBER_PROFILE_CHARS);

const wakeBoard = new TeamBoard({ name: '唤醒', goal: 'g', members: [{ name: '甲', task: 'a' }, { name: '乙', task: 'b' }] });
const queued = wakeBoard.requestWake({ from: '队长', to: '甲', text: '先看一眼' });
check('mail for a running member only queues', queued.woke === false && wakeBoard.takeInbox('m1').length === 1);
wakeBoard.members[0].status = 'done';
wakeBoard.members[1].status = 'done';
wakeBoard.finish();
check('the team is finished before the wake', wakeBoard.status === 'done');
const woken = wakeBoard.requestWake({ from: '队长', to: '甲', text: '再补一条' });
check('mail for a returned member wakes it', woken.woke === true && wakeBoard.members[0].wakes === 1);
check('a wake reopens a finished board', wakeBoard.status === 'running' && wakeBoard.finishedAt === null);
check('the wake is announced on the board', wakeBoard.messages.some(message => message.kind === 'system' && message.text.includes('重新唤起')));
check('the mailbox keeps the message exactly once', wakeBoard.takeInbox('m1').length === 1);
check('a member is marked as woken', wakeBoard.members[0].wakePending === true);
wakeBoard.members[0].wakePending = false;
wakeBoard.members[0].status = 'done';
wakeBoard.requestWake({ from: '队长', to: '甲', text: '第二次' });
wakeBoard.members[0].wakePending = false;
wakeBoard.members[0].status = 'done';
wakeBoard.requestWake({ from: '队长', to: '甲', text: '第三次' });
wakeBoard.members[0].wakePending = false;
wakeBoard.members[0].status = 'done';
const capped = wakeBoard.requestWake({ from: '队长', to: '甲', text: '第四次' });
check('the wake cap stops the loop', capped.woke === false && /上限/.test(capped.reason) && wakeBoard.members[0].wakes === MAX_MEMBER_WAKES,
  String(wakeBoard.members[0].wakes));
const quiet = wakeBoard.requestWake({ from: '队长', to: '乙', text: '别动', wake: false });
check('wake=false leaves the message without a run', quiet.woke === false && wakeBoard.members[1].wakes === 0);
check('an unknown recipient is refused', (() => { try { wakeBoard.requestWake({ from: '队长', to: '丙', text: 'x' }); return false; } catch (error) { return /没有成员/.test(error.message); } })());
check('a broadcast reaches only the live members', (() => {
  const board = new TeamBoard({ name: '广播', goal: 'g', members: [{ name: '甲', task: 'a' }, { name: '乙', task: 'b' }] });
  board.members[1].status = 'done';
  const result = board.requestWake({ from: '队长', to: '*', text: '都看这里' });
  return result.woke === false && result.deliveredTo.join(',') === '甲';
})());

const idleBoard = new TeamBoard({ name: '空闲', goal: 'g', members: [{ name: '甲', task: 'a' }] });
let idleReached = false;
await Promise.race([idleBoard.whenIdle().then(() => { idleReached = true; }), new Promise(resolve => setTimeout(resolve, 50))]);
check('an idle board resolves immediately', idleReached && idleBoard.inflight === 0);
idleBoard.beginWork();
idleBoard.beginWork();
check('work in flight is counted', idleBoard.inflight === 2);
let resolvedEarly = false;
const waiting = idleBoard.whenIdle().then(() => { resolvedEarly = true; });
idleBoard.endWork();
await Promise.resolve();
check('one completion is not idle yet', resolvedEarly === false);
idleBoard.endWork();
await waiting;
check('the last completion resolves the wait', resolvedEarly === true && idleBoard.inflight === 0);
idleBoard.beginWork();
idleBoard.finish({ status: 'done' });
check('finish waits for work still in flight', idleBoard.status === 'running');
idleBoard.endWork();
check('finish applies once the board is idle', idleBoard.status === 'done');
idleBoard.reopen();
check('a reopened board runs again', idleBoard.status === 'running' && idleBoard.finishedAt === null);

const promptBoard = new TeamBoard({ name: '提示', goal: 'g', members: [{ name: '甲', task: '查 A' }] });
promptBoard.updateMember('m1', { status: 'done', text: '上次结论：A 没有缓存。' });
const wakePrompt = memberPrompt({ board: promptBoard, member: promptBoard.members[0], wake: true, messages: ['队长 留言：再看 B'] });
check('a wake remembers the previous conclusion', wakePrompt.includes('上次结论：A 没有缓存。'));
check('a wake carries the new message', wakePrompt.includes('再看 B'));
check('a first prompt is not a wake', !memberPrompt({ board: promptBoard, member: promptBoard.members[0] }).includes('之前已经交过结论'));

const memberBoard = new TeamBoard({ name: '单人', goal: 'g', members: [{ name: '甲', task: 'a' }] });
const memberOutcome = await runMember({
  board: memberBoard, member: memberBoard.members[0], publish: async () => {},
  runner: async (member, ctx) => {
    ctx.message({ to: '*', text: '有人吗' });
    return { status: 'done', text: '单人结论', rounds: 1, steps: 1 };
  },
});
check('runMember settles one lane on its own', memberOutcome?.text === '单人结论' && memberBoard.members[0].status === 'done');
check('runMember leaves the board idle again', memberBoard.inflight === 0);

const failed = checks.filter(item => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exit(1);
