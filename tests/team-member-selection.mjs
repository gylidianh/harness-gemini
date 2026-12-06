import assert from 'node:assert/strict';
import { buildLanes, memberSelection } from '../app/dist/team-view.js';
const lanes = buildLanes({ members: [
  { id: 'm1', name: '前端', role: '界面', status: 'running' },
  { id: 'm2', name: '测试', status: 'done' },
], tasks: [{ id: 't1', memberId: 'm1', title: '实现', status: 'in_progress' }, { id: 't2', title: '公共工作', status: 'pending' }] });
assert.equal(memberSelection(lanes).lanes.length, 3);
assert.equal(memberSelection(lanes, 'm1').lanes.length, 1);
assert.equal(memberSelection(lanes, 'm1').member.tasks[0].id, 't1');
assert.equal(memberSelection(lanes, 'm2').member.name, '测试');
assert.equal(memberSelection(lanes, 'unassigned').member.kind, 'pool');
assert.equal(memberSelection(lanes, 'removed').id, '');
assert.equal(memberSelection(lanes, 'removed').lanes, lanes);
assert.deepEqual(memberSelection(null).lanes, []);
assert.equal(lanes.length, 3);
console.log('9/9 member selection checks passed');
