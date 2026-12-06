// Agent Teams end to end: real turns, real tools, real SSE — with a fake model server instead of
// an upstream. No network, no API key.
//
// Three things are proven here and nowhere else, because they need the real wiring in app.mjs:
//
//   wait      a background team returns immediately, the leader keeps its turn and collects the
//             conclusions with team_wait; each member runs on the model and the tool subset it
//             was given;
//   approval  a member's permission request is answered from the board (the panel's endpoint),
//             and the member continues in place;
//   outlive   a team keeps working after the turn that started it has ended — the regression guard
//             for "the turn aborts its own signal when it finishes";
//   rewake    a member that already returned is started again by team_message, carrying its own
//             previous conclusion into the new run;
//   profile   one member runs on another configured connection — its own endpoint, key and model —
//             while the other member stays on the leader's.
//
// Run: node tests/teams-live.mjs

import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { startServer } from '../app/server/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(here, '..', 'src', 'dist');

const checks = [];
function check(name, ok, note = '') {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
}

const watchdog = setTimeout(() => {
  console.error('FAIL a turn never finished (120s)');
  process.exit(1);
}, 120_000);
watchdog.unref?.();

async function waitFor(predicate, { timeout = 15_000, interval = 60 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  return null;
}

/* --------------------------------------------------------- fake model */

const seen = [];
const counters = new Map();
let callId = 0;

function sseHead(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
}

function sendToolCall(res, name, args) {
  sseHead(res);
  const id = `call_${++callId}`;
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function sendText(res, text) {
  sseHead(res);
  for (const piece of [text.slice(0, 10), text.slice(10)]) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

const MEMBERS = {
  wait: [
    { name: '甲', role: '现状调研', task: '查清当前落地页的结构与问题', model: 'leader-proposed-model', tools: ['read_file'] },
    { name: '乙', role: '竞品整理', task: '整理三个竞品的首屏做法' },
  ],
  approval: [{ name: '丙', role: '命令执行', task: '跑一条命令确认环境' }],
  outlive: [{ name: '丁', role: '慢工', task: '慢慢整理一份清单' }],
  rewake: [{ name: '戊', role: '接口清单', task: '整理接口清单' }],
  profile: [
    { name: '己', role: '外部连接', task: '查一下外部端点' },
    { name: '庚', role: '本地连接', task: '查一下本地端点' },
  ],
};

const model = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* keep empty */ }
    const flattened = JSON.stringify(body.messages ?? []);
    const scenario = (/SCENARIO=(\w+)/.exec(flattened) ?? [])[1] ?? 'unknown';
    const toolNames = (Array.isArray(body.tools) ? body.tools : []).map(tool => tool?.function?.name);
    const memberMatch = /成员「([^」]+)」/.exec(flattened);
    const member = memberMatch ? memberMatch[1] : null;
    const kind = toolNames.includes('team_run') ? 'leader' : toolNames.includes('team_note') ? 'member' : 'other';
    const key = `${scenario}:${kind}:${member ?? '-'}`;
    const turnIndex = (counters.get(key) ?? 0) + 1;
    counters.set(key, turnIndex);
    seen.push({
      scenario, kind, member, turnIndex, toolNames, model: body.model,
      // 1.8.3: the key a request travelled with proves which connection paid for it.
      auth: req.headers.authorization ?? '',
      prompt: flattened,
      toolText: (body.messages ?? []).filter(item => item.role === 'tool').map(item => String(item.content ?? '')).join('\n'),
    });

    if (kind === 'leader') {
      if (scenario === 'wait') {
        if (turnIndex === 1) {
          return sendToolCall(res, 'team_run', {
            name: '后台调研', goal: 'SCENARIO=wait 把落地页重做一版，先摸清现状',
            background: true, members: MEMBERS.wait,
          });
        }
        if (turnIndex === 2) return sendToolCall(res, 'team_wait', {});
        return sendText(res, '后台团队已完成，甲与乙的结论都收到了。');
      }
      if (scenario === 'approval') {
        if (turnIndex === 1) {
          return sendToolCall(res, 'team_run', {
            name: '审批测试', goal: 'SCENARIO=approval 确认环境可用', background: true, members: MEMBERS.approval,
          });
        }
        if (turnIndex === 2) return sendToolCall(res, 'team_wait', { timeoutMs: 60_000 });
        return sendText(res, '批准之后丙已经跑完命令。');
      }
      if (scenario === 'rewake') {
        if (turnIndex === 1) {
          return sendToolCall(res, 'team_run', {
            name: '续跑演示', goal: 'SCENARIO=rewake 把接口清单补全', background: true, members: MEMBERS.rewake,
          });
        }
        if (turnIndex === 2) return sendToolCall(res, 'team_wait', { timeoutMs: 60_000 });
        if (turnIndex === 3) return sendToolCall(res, 'team_message', { to: '戊', text: '再补上鉴权相关的端点' });
        if (turnIndex === 4) return sendToolCall(res, 'team_wait', { timeoutMs: 60_000 });
        return sendText(res, '续跑完成，第二版结论已收到。');
      }
      if (scenario === 'profile') {
        if (turnIndex === 1) {
          return sendToolCall(res, 'team_run', {
            name: '跨连接调研', goal: 'SCENARIO=profile 两条连接各查一件事', background: true, members: MEMBERS.profile,
          });
        }
        if (turnIndex === 2) return sendToolCall(res, 'team_wait', { timeoutMs: 60_000 });
        return sendText(res, '两条连接都返回了结论。');
      }
      if (scenario === 'outlive') {
        if (turnIndex === 1) {
          return sendToolCall(res, 'team_run', {
            name: '放手去做', goal: 'SCENARIO=outlive 整理一份清单', background: true, members: MEMBERS.outlive,
          });
        }
        // Deliberately does not call team_wait: the turn ends while the member is still working.
        return sendText(res, '团队在后台继续，我先停在这里。');
      }
      return sendText(res, '收到。');
    }

    if (kind === 'member') {
      if (turnIndex === 1 && scenario === 'approval') return sendToolCall(res, 'run_command', { command: 'echo hi' });
      if (turnIndex === 1) return sendToolCall(res, 'team_note', { text: `${member} 查到的关键事实（${scenario}）`, kind: 'finding' });
      if (scenario === 'rewake') {
        // The second run is the wake: same member, new message, its own previous conclusion.
        if (turnIndex === 2) return sendText(res, `${member} 的结论：第一版，接口 12 个。`);
        return sendText(res, `${member} 的结论：第二版，补上了 3 个鉴权端点。`);
      }
      if (scenario === 'outlive') {
        // Answered slowly on purpose: this reply has to land after the leader's turn is gone.
        return setTimeout(() => sendText(res, `${member} 的结论：慢工出细活。`), 500);
      }
      if (scenario === 'approval') return sendText(res, `${member} 的结论：命令已跑完。`);
      return sendText(res, `${member} 的结论：已完成，要点见看板。`);
    }
    return sendText(res, '没有更多工作。');
  });
});

await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
const modelPort = model.address().port;

/* ------------------------------------------------------------- server */

const dataDir = await mkdtemp(path.join(tmpdir(), 'hg-teams-live-'));
const workspace = path.join(dataDir, 'workspace');
await mkdir(workspace, { recursive: true });
const server = await startServer({ port: 0, dataDir, defaultWorkspace: workspace, distDir, seedExternalSkills: false });
const base = `http://127.0.0.1:${server.address().port}`;
const json = { 'Content-Type': 'application/json' };

const api = {
  async settings(patch) {
    const response = await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify(patch) });
    if (!response.ok) throw new Error(`settings ${response.status}`);
  },
  async getSettings() {
    return (await fetch(`${base}/api/settings`)).json();
  },
  async session() {
    const response = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: '{}' });
    const body = await response.json();
    return body.id ?? body.session?.id;
  },
  async turn(sessionId, text) {
    const stream = fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST', headers: json, body: JSON.stringify({ text, mode: 'agent' }),
    }).then(response => response.text());
    // Simulate an explicit user response through the public API, never a production bypass.
    const configuration = await waitFor(async () => {
      const result = await (await fetch(`${base}/api/team-configurations?sessionId=${encodeURIComponent(sessionId)}`)).json();
      return result.configurations?.[0];
    });
    if (!configuration) throw new Error('team configuration never appeared');
    check('team members do not start before user confirmation', (await api.teams(sessionId)).length === 0);
    check('configuration contains no connection secret', !JSON.stringify(configuration).includes('test-key') && !JSON.stringify(configuration).includes('backup-key'));
    const wrongSession = await fetch(`${base}/api/team-configurations/${configuration.id}`, {
      method: 'POST', headers: json, body: JSON.stringify({ sessionId: 'another-session', cancel: true }),
    });
    check('configuration rejects a foreign session', wrongSession.status === 403);
    const members = configuration.members.map(member => ({ id: member.id,
      profile: member.name === '己' ? configuration.profiles.find(profile => profile.name === '备用连接').id : member.profile,
      model: member.name === '甲' ? 'member-model' : member.model }));
    const response = await fetch(`${base}/api/team-configurations/${configuration.id}`, {
      method: 'POST', headers: json, body: JSON.stringify({ sessionId, members }),
    });
    if (!response.ok) throw new Error(`configuration ${response.status}: ${await response.text()}`);
    return stream;
  },
  async teams(sessionId) {
    const response = await fetch(`${base}/api/teams?limit=1&sessionId=${encodeURIComponent(sessionId)}`);
    return (await response.json()).teams ?? [];
  },
  async team(id) {
    return (await fetch(`${base}/api/teams/${encodeURIComponent(id)}`)).json();
  },
  async decide(approvalId, approved) {
    const response = await fetch(`${base}/api/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST', headers: json, body: JSON.stringify({ approved }),
    });
    return response.ok;
  },
};

try {
  await api.settings({
    protocol: 'chat',
    baseUrl: `http://127.0.0.1:${modelPort}/v1`,
    apiKey: 'test-key',
    chatModel: 'fake-agent',
    agentModel: 'fake-agent',
    approvalMode: 'full',
    workspace,
    maxToolRounds: 12,
  });
  const health = await fetch(`${base}/api/status`);
  check('the server answers with the fake connection', health.ok, String(health.status));

  /* --------------------------------------------------- 1. background + team_wait */

  const waitSession = await api.session();
  check('a session can be created', Boolean(waitSession));
  const waitStream = await api.turn(waitSession, 'SCENARIO=wait 组建团队把调研做掉。');
  check('the turn finished', waitStream.includes('event: done'));
  check('the stream reports the team tool', waitStream.includes('team_run') && waitStream.includes('后台调研'));
  check('the leader wrote a closing answer', waitStream.includes('后台团队已完成'));

  const waitLeaders = seen.filter(item => item.scenario === 'wait' && item.kind === 'leader');
  const waitMembers = seen.filter(item => item.scenario === 'wait' && item.kind === 'member');
  check('the leader asked for a team once', waitLeaders.length >= 2, String(waitLeaders.length));
  const firstResult = waitLeaders[1]?.toolText ?? '';
  check('team_run returned before the members finished', firstResult.includes('"status":"running"'), firstResult.slice(0, 120));
  check('the team says it is running in the background', firstResult.includes('"mode":"background"'));
  check('the leader collected the team with team_wait', waitLeaders.at(-1).toolText.includes('甲 的结论'), waitLeaders.at(-1).toolText.slice(-160));

  const memberA = waitMembers.find(item => item.member === '甲' && item.turnIndex === 1);
  const memberB = waitMembers.find(item => item.member === '乙' && item.turnIndex === 1);
  check('both members were actually run', Boolean(memberA && memberB), waitMembers.map(item => `${item.member}/${item.turnIndex}`).join(' '));
  check('a member ran on the model it was given', memberA?.model === 'member-model', String(memberA?.model));
  check('a member without a model inherits the leader', memberB?.model === 'fake-agent', String(memberB?.model));
  check('a member got exactly the tools it asked for plus the board',
    JSON.stringify(memberA?.toolNames) === JSON.stringify(['read_file', 'team_note', 'team_message', 'team_task']),
    JSON.stringify(memberA?.toolNames));
  check('a member that asked for nothing keeps the leader tool set',
    Boolean(memberB?.toolNames.includes('run_command') && memberB?.toolNames.includes('web_search')), JSON.stringify(memberB?.toolNames));
  check('a narrowed member got nothing else',
    Boolean(memberA) && !memberA.toolNames.includes('run_command') && !memberA.toolNames.includes('web_search'), JSON.stringify(memberA?.toolNames));

  const waitSummary = (await api.teams(waitSession))[0];
  check('the finished board is visible over HTTP', waitSummary?.status === 'done', waitSummary?.status);
  const waitBoard = await api.team(waitSummary.id);
  check('the board records the team mode', waitBoard.mode === 'background', waitBoard.mode);
  check('every member reports a conclusion', waitBoard.members.every(member => member.status === 'done' && member.text.includes('结论')));
  check('the board records each member model', waitBoard.members.find(member => member.name === '甲')?.model === 'member-model');
  check('the board records the granted tool set', JSON.stringify(waitBoard.members.find(member => member.name === '甲')?.toolsGranted) === JSON.stringify(['read_file']),
    JSON.stringify(waitBoard.members.find(member => member.name === '甲')?.toolsGranted));

  /* --------------------------------------------------- 2. approval from the board */

  await api.settings({ approvalMode: 'ask' });
  const approvalSession = await api.session();
  const approvalTurn = api.turn(approvalSession, 'SCENARIO=approval 让成员跑一条命令。');
  const approvalBoard = await waitFor(async () => {
    const [summary] = await api.teams(approvalSession);
    if (!summary) return null;
    const board = await api.team(summary.id);
    return board.approvals?.some(entry => entry.status === 'pending' && entry.approvalId) ? board : null;
  }, { timeout: 20_000 });
  check('a member asked for permission on the board', Boolean(approvalBoard), approvalBoard ? (approvalBoard.approvals ?? []).map(entry => entry.status).join(',') : 'none');
  const pending = approvalBoard?.approvals?.find(entry => entry.status === 'pending' && entry.approvalId);
  check('the request names the member and the tool', pending?.member === '丙' && pending?.tool === 'run_command', `${pending?.member}/${pending?.tool}`);
  const decided = pending ? await api.decide(pending.approvalId, true) : false;
  check('the board can answer the request', decided);
  const approvalStream = await approvalTurn;
  check('the turn finished after the approval', approvalStream.includes('event: done'));
  const settled = await waitFor(async () => {
    const board = await api.team(approvalBoard.id);
    return board.status !== 'running' ? board : null;
  }, { timeout: 20_000 });
  check('the member continued after the approval', settled?.members?.[0]?.status === 'done', settled?.members?.[0]?.status);
  check('the approval is recorded as approved', settled?.approvals?.some(entry => entry.status === 'approved'));
  check('no request is left hanging', (settled?.approvals ?? []).every(entry => entry.status !== 'pending'));

  /* --------------------------------------------------- 3. a team that outlives its turn */

  await api.settings({ approvalMode: 'full' });
  const outliveSession = await api.session();
  const outliveStream = await api.turn(outliveSession, 'SCENARIO=outlive 交给后台，我先停。');
  check('the leader finished its turn without waiting', outliveStream.includes('团队在后台继续'));
  const [outliveSummary] = await api.teams(outliveSession);
  check('the team was still running when the turn ended', Boolean(outliveSummary), JSON.stringify(outliveSummary ?? {}));
  const outlived = await waitFor(async () => {
    const board = await api.team(outliveSummary.id);
    return board.status !== 'running' ? board : null;
  }, { timeout: 20_000 });
  check('the team kept working after the turn ended', outlived?.status === 'done', outlived?.status);
  check('the late conclusion is on the board', outlived?.members?.[0]?.text.includes('慢工出细活'), outlived?.members?.[0]?.text);
  check('the team was not cancelled by the turn ending', outlived?.members?.[0]?.status === 'done', outlived?.members?.[0]?.status);

  /* --------------------------------------------------- 4. waking a returned member */

  await api.settings({ approvalMode: 'full' });
  const rewakeSession = await api.session();
  const rewakeStream = await api.turn(rewakeSession, 'SCENARIO=rewake 让成员补一遍接口清单。');
  check('the rewake turn finished', rewakeStream.includes('event: done'));
  const rewakeLeaders = seen.filter(item => item.scenario === 'rewake' && item.kind === 'leader');
  const messageResult = rewakeLeaders.find(item => item.toolText.includes('"woke"'))?.toolText ?? '';
  check('the leader notified the finished member', messageResult.includes('"woke":true'), messageResult.slice(0, 200));
  check('the wake is reported as a continuation', messageResult.includes('续跑'));
  const rewakeMember = seen.filter(item => item.scenario === 'rewake' && item.kind === 'member');
  const wakeRequest = rewakeMember.find(item => item.turnIndex >= 3);
  check('the woken member was started again', Boolean(wakeRequest), rewakeMember.map(item => item.turnIndex).join(','));
  check('the wake prompt carries the previous conclusion',
    Boolean(wakeRequest) && wakeRequest.prompt.includes('之前已经交过结论') && wakeRequest.prompt.includes('第一版'));
  check('the wake prompt carries the new message', Boolean(wakeRequest) && wakeRequest.prompt.includes('鉴权'));
  const [rewakeSummary] = await api.teams(rewakeSession);
  const rewakeBoard = await api.team(rewakeSummary.id);
  const wokenMember = rewakeBoard.members.find(member => member.name === '戊');
  check('the board counts the wake', wokenMember?.wakes === 1, String(wokenMember?.wakes));
  check('the conclusion was replaced by the new one', String(wokenMember?.text).includes('第二版'), wokenMember?.text);
  check('the board finished again after the wake', rewakeBoard.status === 'done', rewakeBoard.status);

  /* --------------------------------------------------- 5. one member, another connection */

  const current = await api.getSettings();
  const rebuilt = (current.profiles ?? []).map(profile => ({
    id: profile.id, name: profile.name, protocol: profile.protocol, baseUrl: profile.baseUrl,
    chatModel: profile.chatModel, agentModel: profile.agentModel, imageModel: profile.imageModel,
    apiKey: 'test-key',
  }));
  await api.settings({
    profiles: [...rebuilt, {
      id: randomUUID(), name: '备用连接', protocol: 'chat',
      baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: 'backup-key',
      chatModel: 'backup-model', agentModel: 'backup-model',
    }],
  });
  const profileSession = await api.session();
  const profileStream = await api.turn(profileSession, 'SCENARIO=profile 两个成员各用一条连接。');
  check('the cross-connection turn finished', profileStream.includes('event: done'));
  const profileMembers = seen.filter(item => item.scenario === 'profile' && item.kind === 'member');
  const foreign = profileMembers.find(item => item.member === '己');
  const local = profileMembers.find(item => item.member === '庚');
  check('the member on the other connection used its model', foreign?.model === 'backup-model', String(foreign?.model));
  check('the member on the other connection used its key', String(foreign?.auth).includes('backup-key'), String(foreign?.auth));
  check('the other member kept the leader connection', local?.model === 'fake-agent' && String(local?.auth).includes('test-key'),
    `${local?.model}/${local?.auth}`);
  const [profileSummary] = await api.teams(profileSession);
  const profileBoard = await api.team(profileSummary.id);
  check('the board names the connection it used',
    profileBoard.members.find(member => member.name === '己')?.profileName === '备用连接',
    String(profileBoard.members.find(member => member.name === '己')?.profileName));
  check('a member without a profile names none', !profileBoard.members.find(member => member.name === '庚')?.profileName);
  check('both members returned', profileBoard.members.every(member => member.status === 'done'));
  // Cancellation and stopping while the dialog is open must never start a member.
  for (const cancellationMode of ['cancel', 'stop']) {
    counters.delete('wait:leader:-');
    const sessionId = await api.session();
    const beforeMembers = seen.filter(item => item.kind === 'member').length;
    const stream = fetch(`${base}/api/sessions/${sessionId}/messages`, {
      method: 'POST', headers: json, body: JSON.stringify({ text: 'SCENARIO=wait confirm gate', mode: 'agent' }),
    }).then(response => response.text());
    const configuration = await waitFor(async () => {
      const body = await (await fetch(`${base}/api/team-configurations?sessionId=${sessionId}`)).json();
      return body.configurations?.[0];
    });
    check(`${cancellationMode}: pending configuration exists`, Boolean(configuration));
    if (!configuration) throw new Error('missing cancellation configuration');
    const response = cancellationMode === 'cancel'
      ? await fetch(`${base}/api/team-configurations/${configuration.id}`, { method: 'POST', headers: json, body: JSON.stringify({ sessionId, cancel: true }) })
      : await fetch(`${base}/api/sessions/${sessionId}/stop`, { method: 'POST', headers: json, body: '{}' });
    check(`${cancellationMode}: endpoint accepts`, response.ok);
    await stream;
    const remaining = await (await fetch(`${base}/api/team-configurations?sessionId=${sessionId}`)).json();
    check(`${cancellationMode}: pending request cleaned`, remaining.configurations.length === 0);
    check(`${cancellationMode}: no member started`, seen.filter(item => item.kind === 'member').length === beforeMembers && (await api.teams(sessionId)).length === 0);
  }
} finally {
  clearTimeout(watchdog);
  await server.stop();
  await new Promise(resolve => model.close(resolve));
  await rm(dataDir, { recursive: true, force: true });
}

const failed = checks.filter(item => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exit(1);
