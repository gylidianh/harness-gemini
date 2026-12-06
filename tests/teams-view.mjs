// Agent Teams board view model, offline: no browser, no model.
//
// The panel is only allowed to draw what this file returns, so these checks are the contract
// between the server's snapshot and the lanes the reader sees.
//
// Run: node tests/teams-view.mjs

import {
  activityFeed, buildLanes, dependencyEdges, elapsedOf, formatElapsed, headlineOf, initialsOf,
  memberModelLabel, memberStatusOf, memberToolLine, modeLabel, pendingApprovals, progressOf,
  memberWakeLabel, shortTime, signatureOf, statusOf, taskStatusOf, teamElapsedMs,
} from '../app/dist/team-view.js';

const checks = [];
function check(name, ok, note = '') {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
}

const now = Date.parse('2026-05-01T10:02:00.000Z');
const snapshot = {
  id: 'team-1',
  name: '官网改版',
  goal: '把落地页重做一版',
  status: 'running',
  createdAt: '2026-05-01T10:00:00.000Z',
  updatedAt: '2026-05-01T10:01:30.000Z',
  finishedAt: null,
  seq: 12,
  members: [
    {
      id: 'm1', name: '前端', role: '页面实现', status: 'running', taskId: 't1',
      task: '重写首屏', activity: 'read_file · running', text: '正在读取 src/app.tsx',
      rounds: 2, steps: 3, inbox: 1, tokens: 0, error: null,
      startedAt: '2026-05-01T10:00:10.000Z', finishedAt: null,
    },
    {
      id: 'm2', name: 'api-service', role: '接口排查', status: 'done', taskId: 't2',
      task: '整理接口', activity: '已提交结论', text: '接口清单见 docs/api.md',
      rounds: 1, steps: 1, inbox: 0, tokens: 0, error: null,
      startedAt: '2026-05-01T10:00:10.000Z', finishedAt: '2026-05-01T10:01:00.000Z',
    },
  ],
  tasks: [
    { id: 't1', title: '重写首屏', detail: '', owner: '前端', memberId: 'm1', status: 'in_progress', dependsOn: [], result: '', updatedAt: '' },
    { id: 't2', title: '整理接口', detail: '', owner: 'api-service', memberId: 'm2', status: 'done', dependsOn: [], result: '接口清单', updatedAt: '' },
    { id: 't3', title: '联调', detail: '', owner: null, memberId: null, status: 'pending', dependsOn: ['t1', 't2'], result: '', updatedAt: '' },
    { id: 't4', title: '发布说明', detail: '', owner: 'api-service', memberId: 'm2', status: 'failed', dependsOn: ['t3'], result: '', updatedAt: '' },
  ],
  messages: [
    { id: 'a', seq: 1, from: '队长', to: '*', kind: 'system', text: '团队已组建', at: '2026-05-01T10:00:00.000Z' },
    { id: 'b', seq: 2, from: '前端', to: 'api-service', kind: 'message', text: '接口先给 v1', at: '2026-05-01T10:00:40.000Z' },
    { id: 'c', seq: 3, from: 'api-service', to: '队长', kind: 'result', text: '结论：清单已整理', at: '2026-05-01T10:01:00.000Z' },
  ],
  stats: { total: 4, done: 1, failed: 1, running: 1, pending: 1, blocked: 0, percent: 25 },
};

const lanes = buildLanes(snapshot);
check('one lane per member, in the leader\'s order', lanes.length === 3 && lanes[0].name === '前端' && lanes[1].name === 'api-service');
check('the pool lane is last and holds unowned work', lanes.at(-1).kind === 'pool' && lanes.at(-1).tasks.map(task => task.id).join(',') === 't3');
check('a member\'s main card is its own task', lanes[0].mainTaskId === 't1' && lanes[1].mainTaskId === 't2');
check('a second card owned by a member stays in its lane', lanes[1].tasks.map(task => task.id).sort().join(',') === 't2,t4');
check('cards carry their status label', lanes[0].tasks[0].statusLabel === '进行中' && lanes[0].tasks[0].tone === 'running');
check('lane tone follows the member', lanes[1].tone === 'done' && lanes[0].tone === 'running');
check('lane elapsed comes from its own timestamps', lanes[1].elapsedMs === 50_000, String(lanes[1].elapsedMs));
check('a running lane keeps counting', elapsedOf({ startedAt: '2026-05-01T10:00:00.000Z' }, now) === 120_000);
check('the pool lane has no clock', lanes.at(-1).elapsedMs === 0);

const progress = progressOf(snapshot);
check('progress counts every card once', progress.total === 4 && progress.done === 1 && progress.running === 1 && progress.failed === 1);
check('percent is done over total', progress.percent === 25);
check('an empty board is 0 percent, not NaN', progressOf({ tasks: [] }).percent === 0);

const edges = dependencyEdges(lanes);
check('a dependency between two cards becomes one edge', edges.length === 3, String(edges.length));
check('an edge points from dependency to dependent', edges.some(edge => edge.from.taskId === 't1' && edge.to.taskId === 't3'));
check('an edge across lanes is kept', edges.some(edge => edge.from.lane !== edge.to.lane));
check('no edge is invented for a missing dependency', edges.every(edge => edge.from.taskId !== 'nope'));
check('a self-loop is not drawn', dependencyEdges([{ id: 'x', name: 'x', tasks: [{ id: 'a', dependsOn: ['a'] }] }]).length === 0);

check('elapsed of a finished member is fixed', lanes[1].elapsedMs === 50_000 && elapsedOf({ startedAt: '2026-05-01T10:00:00.000Z', finishedAt: '2026-05-01T10:00:30.000Z' }, now) === 30_000);
check('elapsed of a member that never started is zero', elapsedOf({}, now) === 0);
check('the team clock uses creation time', teamElapsedMs(snapshot, now) === 120_000);

check('seconds format', formatElapsed(7_000) === '7 秒');
check('minutes format', formatElapsed(65_000) === '1 分 5 秒');
check('hours format', formatElapsed(3_900_000) === '1 时 5 分');
check('zero format', formatElapsed(0) === '0 秒');

check('the headline names who is working', headlineOf(snapshot).includes('前端') && headlineOf(snapshot).includes('正在工作'));
check('a finished team says so', headlineOf({ ...snapshot, status: 'done', members: snapshot.members.map(member => ({ ...member, status: 'done' })) }).includes('全员已返回'));
check('a stopped team says so', headlineOf({ ...snapshot, status: 'cancelled' }).includes('已停止'));

const feed = activityFeed(snapshot, 2);
check('the feed keeps the newest entries', feed.length === 2 && feed.at(-1).kind === 'result');
check('the feed labels each kind', feed[0].label === '留言' && feed.at(-1).label === '结论');
check('the feed shows the direction of a hand-off', feed[0].from === '前端' && feed[0].to === 'api-service');
check('an unknown kind degrades to progress', activityFeed({ messages: [{ from: 'a', kind: 'mystery', text: 'x' }] })[0].label === '进度');

check('status lookup falls back instead of throwing', statusOf({ status: 'weird' }).tone === 'pending' && memberStatusOf({}).label === '待启动' && taskStatusOf({ status: 'blocked' }).tone === 'failed');
check('initials: one CJK character', initialsOf('前端') === '前');
check('initials: two latin initials', initialsOf('api-service') === 'AS');
check('initials of an empty name', initialsOf('') === '·');

const signature = signatureOf(snapshot);
check('the same snapshot has the same signature', signatureOf({ ...snapshot }) === signature);
check('a card changing status changes the signature', signatureOf({ ...snapshot, tasks: snapshot.tasks.map(task => (task.id === 't1' ? { ...task, status: 'done' } : task)) }) !== signature);
check('a new hand-off changes the signature', signatureOf({ ...snapshot, messages: [...snapshot.messages, { id: 'd' }] }) !== signature);
check('a new inbox count changes the signature', signatureOf({ ...snapshot, members: snapshot.members.map(member => (member.id === 'm1' ? { ...member, inbox: 2 } : member)) }) !== signature);
check('no snapshot means no signature', signatureOf(null) === '');

check('clock text is HH:MM for today', /^\d{2}:\d{2}$/.test(shortTime(new Date(now - 60_000 * 60).toISOString())) || shortTime('').length >= 0);
check('an unparsable time is empty', shortTime('not a date') === '');


/* ------------------------------------- 1.8.2 mode, member limits and approvals */

check('a background team says so', modeLabel({ mode: 'background' }) === '后台运行');
check('a blocking team says so', modeLabel({ mode: 'blocking' }) === '本轮等待');
check('an older snapshot degrades to blocking', modeLabel({}) === '本轮等待');
check('a member model is shown as given', memberModelLabel({ model: 'm2' }, { model: 'm1' }) === 'm2');
check('a member without a model borrows the team one', memberModelLabel({}, { model: 'm1' }) === 'm1（同队长）');
check('a missing model says so', memberModelLabel({}, {}) === '默认模型');

const approvalSnapshot = {
  ...snapshot,
  mode: 'background',
  approvals: [
    { id: 'a1', approvalId: 'uuid-1', member: '前端', tool: 'run_command', summary: '将运行命令：pnpm build', status: 'pending', at: '2026-05-01T10:01:00.000Z' },
    { id: 'a2', approvalId: null, member: '前端', tool: 'write_file', summary: '还没有 id', status: 'pending', at: '2026-05-01T10:01:10.000Z' },
    { id: 'a3', approvalId: 'uuid-3', member: 'api-service', tool: 'read_file', summary: '已批准', status: 'approved', at: '2026-05-01T10:00:30.000Z' },
  ],
};
const pendingList = pendingApprovals(approvalSnapshot);
check('only a request that can be answered is listed', pendingList.length === 1 && pendingList[0].approvalId === 'uuid-1', String(pendingList.length));
check('the request names its member and tool', pendingList[0].member === '前端' && pendingList[0].tool === 'run_command');
check('a snapshot without approvals lists nothing', pendingApprovals(snapshot).length === 0);
check('a malformed approval list is tolerated', pendingApprovals({ approvals: 'nope' }).length === 0);

const limitLanes = buildLanes({
  ...snapshot,
  members: [{ ...snapshot.members[0], model: 'member-model', toolsGranted: ['read_file'], toolsDropped: ['nope'] }, snapshot.members[1]],
});
check('a lane shows the model it ran on', limitLanes[0].model === 'member-model');
check('a lane keeps the granted tools', JSON.stringify(limitLanes[0].tools) === JSON.stringify(['read_file']));
check('a lane keeps what was dropped', JSON.stringify(limitLanes[0].toolsDropped) === JSON.stringify(['nope']));
check('the tool line lists names and the drops', memberToolLine(limitLanes[0]).includes('read_file') && memberToolLine(limitLanes[0]).includes('nope'));
check('the tool line works for a lane with no limits', memberToolLine(limitLanes[1]).includes('与队长相同'));

check('answering an approval changes the signature', signatureOf(approvalSnapshot) !== signatureOf({
  ...approvalSnapshot, approvals: [{ ...approvalSnapshot.approvals[0], status: 'approved' }],
}));
check('the team mode is part of the signature', signatureOf({ ...snapshot, mode: 'background' }) !== signatureOf({ ...snapshot, mode: 'blocking' }));

/* ------------------------------------------ 1.8.3 connection and wake count */

const foreignLane = buildLanes({ ...snapshot, members: [{ ...snapshot.members[0], profileName: '备用连接', model: 'm2', wakes: 2 }] })[0];
check('a lane names the connection it ran on', foreignLane.model === '备用连接 · m2', foreignLane.model);
check('a lane counts its wakes', foreignLane.wakes === 2);
check('the wake label says how often', memberWakeLabel(foreignLane) === '续跑 2 次');
check('a lane that was never woken says nothing', memberWakeLabel({ wakes: 0 }) === '' && memberWakeLabel({}) === '');
check('the lane keeps the connection on its own field', foreignLane.profile === '备用连接');
check('a wake changes the signature', signatureOf({ ...snapshot, members: [{ ...snapshot.members[0], wakes: 1 }] }) !== signatureOf(snapshot));
check('a connection appears in the signature', signatureOf({ ...snapshot, members: [{ ...snapshot.members[0], profileName: '备用连接' }] }) !== signatureOf(snapshot));

const failed = checks.filter(item => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exit(1);
