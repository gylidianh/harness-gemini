// 分叉（fork）: the branch feature over the real server. Nothing here calls a model — the parent
// conversation is seeded the way a finished conversation looks on disk, then the branch is taken
// through the HTTP route the interface uses.
//
// Run: node tests/branch-api.mjs

import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(here, '..', 'src');
if (!existsSync(path.join(appRoot, 'package.json'))) throw new Error('Missing src/package.json');
const distDir = path.join(appRoot, 'dist');
const { startServer } = await import(pathToFileURL(path.join(appRoot, 'server', 'index.mjs')).href);

const checks = [];
function check(name, ok, note = '') {
  checks.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
}

const dataDir = await mkdtemp(path.join(tmpdir(), 'hg-branch-'));
const server = await startServer({ port: 0, dataDir, defaultWorkspace: dataDir, distDir, seedExternalSkills: false });
const base = `http://127.0.0.1:${server.address().port}`;
const { store, runs } = server.app.locals.harness;
// The open-source UI is modular; test shipped modules, not an obsolete minified bundle.
const BUNDLE = '/src/markdown-and-tools.js';

const T0 = '2026-01-01T00:00:00.000Z';

function message(id, role, text, extra = {}) {
  return { id, role, text, createdAt: T0, mode: 'chat', status: 'done', ...extra };
}

function assistant(id, text, extra = {}) {
  return {
    id, role: 'assistant', text, reasoning: '', createdAt: T0, mode: 'chat', status: 'done',
    artifacts: [], tools: [], questions: [], tasks: [], compactions: [], metrics: null, context: null,
    profileId: 'p1', profileName: '本机连接', approvalMode: 'ask', model: 'test-model', ...extra,
  };
}

/** A four-message conversation: u1 a1 u2 a2, with an attachment on u1 and an open checklist. */
async function seedParent({ title = '分支测试对话' } = {}) {
  const created = await store.createSession(title);
  const session = await store.getSession(created.id);
  const workspace = await store.ensureSessionWorkspace(session);
  const attachmentRef = `${'a'.repeat(32)}__diagram.png`;
  await mkdir(path.join(workspace, 'attachments'), { recursive: true });
  await writeFile(path.join(workspace, 'attachments', attachmentRef), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  session.messages = [
    message('u-1', 'user', '第一问', {
      attachments: [{ id: 'a'.repeat(32), ref: attachmentRef, name: 'diagram.png', mime: 'image/png', size: 4, path: `attachments/${attachmentRef}` }],
    }),
    assistant('a-1', '第一答'),
    message('u-2', 'user', '第二问'),
    assistant('a-2', '第二答', {
      tools: [
        { id: 'tool-1', name: 'read_file', status: 'pending', args: '{}', approvalId: 'approval-1' },
        { id: 'tool-2', name: 'run_command', status: 'done', args: '{}' },
      ],
      questions: [{ id: 'q-1', sessionId: created.id, assistantId: 'a-2', question: '要继续吗？', options: [], status: 'pending' }],
      tasks: [{ id: 't-1', text: '整理结论', status: 'in_progress' }, { id: 't-2', text: '写开场白', status: 'completed' }],
    }),
  ];
  session.tasks = session.messages[3].tasks;
  await store.saveSession(session);
  return { id: created.id, workspace, attachmentRef };
}

async function fork(id, body) {
  const response = await fetch(`${base}/api/sessions/${encodeURIComponent(id)}/branch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  return { status: response.status, body: payload };
}

async function exists(target) {
  return access(target).then(() => true, () => false);
}

try {
  const parent = await seedParent();

  // --- the happy path: fork after the first answer -------------------------------------------
  const first = await fork(parent.id, { messageId: 'a-1' });
  check('分叉请求成功', first.status === 201, `status=${first.status}`);
  const child = first.body ?? {};
  const childId = child.id;
  check('子对话是新会话', typeof childId === 'string' && childId !== parent.id);
  check('子对话标题写明来源', child.title === '分叉自「分支测试对话」', String(child.title));
  check('只复制到分叉点（含这条消息）', Array.isArray(child.messages) && child.messages.length === 2, `len=${child.messages?.length}`);
  check('复制的是分叉点之前的内容', child.messages?.map(item => item.text).join('|') === '第一问|第一答');
  check('消息拿到新 ID', child.messages?.every(item => item.id && !['u-1', 'a-1'].includes(item.id)));
  check('子消息记住来源消息', child.messages?.map(item => item.originId).join('|') === 'u-1|a-1');
  check('子对话记住父会话与分叉点', child.branch?.parentSessionId === parent.id && child.branch?.messageId === 'a-1');
  check('分叉点下标正确', child.branch?.messageIndex === 1, String(child.branch?.messageIndex));
  check('父标题快照保存', child.branch?.parentTitle === '分支测试对话');
  check('分叉点在中间时不带当前清单', (child.tasks ?? []).length === 0, JSON.stringify(child.tasks));

  const parentAfter = await fetch(`${base}/api/sessions/${parent.id}`).then(response => response.json());
  check('父对话一个字都没改', parentAfter.messages.length === 4 && parentAfter.branch === undefined);
  check('父对话仍有原来的消息 ID', parentAfter.messages.map(item => item.id).join(',') === 'u-1,a-1,u-2,a-2');

  const listed = await fetch(`${base}/api/sessions`).then(response => response.json());
  const childRow = listed.find(item => item.id === childId);
  check('侧边栏列表里有子对话', Boolean(childRow));
  check('列表带着分叉来源', childRow?.branch?.parentSessionId === parent.id);
  check('父对话在列表里没有分叉来源', listed.find(item => item.id === parent.id)?.branch === null);

  // --- attached files travel with the history ------------------------------------------------
  const childWorkspace = store.sessionWorkspace(child);
  check('附件复制进子对话自己的工作目录',
    await exists(path.join(childWorkspace, 'attachments', parent.attachmentRef)));
  check('子对话有自己的工作目录', path.resolve(childWorkspace) !== path.resolve(parent.workspace));

  // --- what a fork must not inherit -----------------------------------------------------------
  const later = await fork(parent.id, { messageId: 'a-2' });
  check('分叉到更晚的消息成功', later.status === 201);
  const laterChild = later.body ?? {};
  const copiedQuestion = laterChild.messages?.flatMap(item => item.questions ?? [])[0];
  check('等待中的提问不会带进子对话', !copiedQuestion || copiedQuestion.status === 'cancelled',
    String(copiedQuestion?.status));
  check('没做完的清单跟着走', laterChild.tasks?.length === 2 && laterChild.tasks?.some(task => task.status !== 'completed'));
  const sealedTool = laterChild.messages?.flatMap(item => item.tools ?? []).find(tool => tool.id === 'tool-1');
  const doneTool = laterChild.messages?.flatMap(item => item.tools ?? []).find(tool => tool.id === 'tool-2');
  check('分叉点前未完成的工具封口为 cancelled，已完成的保持原样', sealedTool?.status === 'cancelled' && doneTool?.status === 'done');

  // --- summary is only kept when the child really owns that history ---------------------------
  const summarised = await store.getSession(parent.id);
  summarised.compaction = { summary: '前两轮摘要', throughMessageId: 'a-1', at: T0 };
  await store.saveSession(summarised);
  const inherited = await fork(parent.id, { messageId: 'a-2' });
  check('摘要带进子对话', inherited.body?.compaction?.summary === '前两轮摘要');
  check('摘要边界改写成子对话自己的消息 ID',
    inherited.body?.compaction?.throughMessageId === inherited.body?.messages?.[1]?.id);
  const insideBoundary = await fork(parent.id, { messageId: 'u-2' });
  check('摘要边界落在复制范围内就带摘要', insideBoundary.body?.compaction?.summary === '前两轮摘要');
  const beforeBoundary = await fork(parent.id, { messageId: 'u-1' });
  check('分叉点早于摘要边界时不带摘要', beforeBoundary.body?.compaction === undefined);

  // --- user message as the fork point --------------------------------------------------------
  const fromUser = await fork(parent.id, { messageId: 'u-2' });
  check('可以从用户消息处分叉', fromUser.status === 201 && fromUser.body?.messages?.length === 3);
  check('用户消息分叉后末尾就是那句提问', fromUser.body?.messages?.at(-1)?.role === 'user');

  // --- an explicit title wins -----------------------------------------------------------------
  const named = await fork(parent.id, { messageId: 'a-1', title: '换一种问法' });
  check('自定义标题优先', named.body?.title === '换一种问法', String(named.body?.title));
  const tooLong = await fork(parent.id, { messageId: 'a-1', title: 'x'.repeat(121) });
  check('标题过长被拒绝', tooLong.status === 400, `status=${tooLong.status}`);

  // --- guards ---------------------------------------------------------------------------------
  const noTarget = await fork(parent.id, {});
  check('不指定消息被拒绝', noTarget.status === 400, `status=${noTarget.status}`);
  const badIndex = await fork(parent.id, { messageIndex: -1 });
  check('非法下标被拒绝', badIndex.status === 400);
  const missingMessage = await fork(parent.id, { messageId: 'no-such-message' });
  check('找不到消息返回 404', missingMessage.status === 404, `status=${missingMessage.status}`);
  check('404 说清原因', /消息/.test(String(missingMessage.body?.error ?? '')));
  const byIndex = await fork(parent.id, { messageIndex: 1 });
  check('也可以按消息下标分叉', byIndex.status === 201 && byIndex.body?.messages?.length === 2);
  const unknownSession = await fork('00000000-0000-4000-8000-000000000000', { messageId: 'a-1' });
  check('未知会话返回 404', unknownSession.status === 404, `status=${unknownSession.status}`);

  // A run in flight must not be forked: that history is still growing.
  runs.set(parent.id, { controller: { abort() {} }, session: null });
  const whileRunning = await fork(parent.id, { messageId: 'a-1' });
  runs.delete(parent.id);
  check('正在生成时不能分叉', whileRunning.status === 409, `status=${whileRunning.status}`);
  check('409 说清原因', /生成/.test(String(whileRunning.body?.error ?? '')));

  const streaming = await seedParent({ title: '还在生成' });
  const streamingSession = await store.getSession(streaming.id);
  streamingSession.messages[3].status = 'running';
  await store.saveSession(streamingSession);
  const midStream = await fork(streaming.id, { messageId: 'a-2' });
  check('半句话的回复不能作为分叉点', midStream.status === 409, `status=${midStream.status}`);

  const empty = await store.createSession('空对话');
  const emptyFork = await fork(empty.id, { messageIndex: 0 });
  check('没有消息的对话不能分叉', emptyFork.status === 400, `status=${emptyFork.status}`);

  // --- the child is an ordinary conversation ---------------------------------------------------
  const renamed = await fetch(`${base}/api/sessions/${encodeURIComponent(childId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  });
  check('子对话可以像普通对话一样置顶', renamed.status === 200);
  const childFile = await readFile(path.join(dataDir, 'sessions', `${childId}.json`), 'utf8');
  check('子对话记录里没有 pin 状态（存在 meta 里）', !/"pinned"/.test(childFile));

  // --- the interface this feature needs is actually served ------------------------------------
  const page = await fetch(`${base}/`).then(response => response.text());
  check('页面加载分叉样式', page.includes('/branch-ui.css'));
  const moduleResponse = await fetch(`${base}/branch-ui.js`);
  const moduleText = await moduleResponse.text();
  check('分叉模块被服务端提供', moduleResponse.status === 200);
  check('分叉模块导出按钮与绑定函数',
    moduleText.includes('createBranchUI') && moduleText.includes('bindBranchHost'), String(moduleResponse.status));
  const cssResponse = await fetch(`${base}/branch-ui.css`);
  check('分叉样式是 CSS', cssResponse.status === 200 && /text\/css/.test(String(cssResponse.headers.get('content-type') ?? '')));
  const css = await cssResponse.text();
  check('分叉样式只作用于自己的类名',
    css.includes('.hg-branch-btn') && css.includes('.hg-branch-badge') && !/^\s*button\s*\{/m.test(css));
  const bundle = await fetch(`${base}${BUNDLE}`).then(response => response.text());
  const appModule = await fetch(`${base}/src/app.js`).then(response => response.text());
  check('界面包引入了分叉模块', /from ['"]\.\.\/branch-ui\.js['"]/.test(bundle));
  check('界面包画出了分叉按钮', /jsx\(HgBranchButton,\s*\{\s*sessionId,\s*message\s*\}\)/.test(bundle));
  check('界面包把 openSession/refresh/toast 交给了分叉模块',
    /bindBranchHost\(\{\s*openSession:\s*openSessionAndScroll,\s*refresh:\s*refreshSessionsList,\s*toast:\s*showToast/.test(appModule));
  check('分叉按钮和复制回复在同一行操作栏',
    /className:\s*['"]message-actions['"],\s*children:\s*\[\s*jsx\(HgBranchButton/.test(bundle));
} finally {
  await server.stop();
  await rm(dataDir, { recursive: true, force: true });
}

const failed = checks.filter(item => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exit(1);
