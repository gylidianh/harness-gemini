// Isolated frontend regression tests; mocked fetch/state only, never actual session data.
// Run: node --test tests/session-delete-progress-ui.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { api, ApiError, streamTurn } from '../app/ui/src/api.js';
import {
  createSessionDeleteProgressStore,
  sessionDeleteProgressView,
  createSessionToolsUI,
} from '../app/ui/modules/session-tools.js';

const enc = new TextEncoder();
const frame = (event, data, newline = '\n') =>
  `event: ${event}${newline}data: ${JSON.stringify(data)}${newline}${newline}`;
function sse(text, { splitBytes = 1, keepOpen = false } = {}) {
  const bytes = enc.encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += splitBytes) controller.enqueue(bytes.slice(i, i + splitBytes));
      if (!keepOpen) controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}
async function withFetch(mock, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = mock;
  try { return await run(); } finally { globalThis.fetch = previous; }
}
const progress = {
  phase: 'workspaces', completedSessions: 2, totalSessions: 5,
  removedFiles: 421, removedDirectories: 18, scannedSessions: 5, sessionId: 'fake-session',
};
const result = { deletedIds: ['fake-session'], deletedCount: 1, cleanupComplete: true };

test('deleteSession without onProgress retains JSON request and result', async () => {
  await withFetch(async (url, options) => {
    assert.equal(url, '/api/sessions/fake%2Fid');
    assert.equal(options.method, 'DELETE');
    assert.equal(options.headers.Accept, undefined);
    return Response.json(result);
  }, async () => assert.deepEqual(await api.deleteSession('fake/id'), result));
});

test('bulk JSON compatibility retains options as body, not callbacks', async () => {
  await withFetch(async (url, options) => {
    assert.equal(url, '/api/sessions/bulk-delete');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { includePinned: false });
    assert.equal(options.headers.Accept, undefined);
    return Response.json(result);
  }, async () => assert.deepEqual(await api.bulkDeleteSessions({ includePinned: false }), result));
});

test('SSE deletion handles split UTF-8, CRLF, comments and real progress', async () => {
  const received = [];
  const value = { ...result, message: '清理完成' };
  await withFetch(async (url, options) => {
    assert.equal(options.headers.Accept, 'text/event-stream');
    assert.equal(options.onProgress, undefined);
    assert.equal(options.signal, undefined);
    return sse(': heartbeat\r\n\r\n' + frame('progress', progress, '\r\n') + frame('result', value, '\r\n'));
  }, async () => {
    assert.deepEqual(await api.deleteSession('fake-session', { onProgress: data => received.push(data) }), value);
    assert.deepEqual(received, [progress]);
  });
});

test('SSE multiline data, unknown events and EOF result frame are supported', async () => {
  const text = 'event: heartbeat\ndata: {}\n\n' +
    'event: progress\ndata: {"phase":"records",\ndata: "completedSessions":1}\n\n' +
    'event: result\ndata: {"deletedCount":1}';
  const received = [];
  await withFetch(async () => sse(text), async () => {
    assert.deepEqual(await api.bulkDeleteSessions({}, { onProgress: data => received.push(data) }), { deletedCount: 1 });
    assert.deepEqual(received, [{ phase: 'records', completedSessions: 1 }]);
  });
});

test('result resolves without waiting for delayed socket close', async () => {
  await withFetch(async () => sse(frame('result', result), { keepOpen: true, splitBytes: 1024 }), async () => {
    assert.deepEqual(await api.deleteSession('fake', { onProgress() {} }), result);
  });
});

test('complete progress without result is connection interruption, never success', async () => {
  await withFetch(async () => sse(frame('progress', { ...progress, phase: 'complete' })), async () => {
    await assert.rejects(api.deleteSession('fake', { onProgress() {} }),
      err => err instanceof ApiError && err.status === 0 && /连接已中断/.test(err.message));
  });
});

test('network read failure reports interruption and preserves received progress', async () => {
  let reads = 0;
  const received = [];
  await withFetch(async () => new Response(new ReadableStream({
    pull(controller) {
      if (reads++ === 0) controller.enqueue(enc.encode(frame('progress', progress)));
      else controller.error(new TypeError('mock socket failure'));
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } }), async () => {
    await assert.rejects(api.bulkDeleteSessions({}, { onProgress: value => received.push(value) }), /连接已中断/);
    assert.deepEqual(received, [progress]);
  });
});

test('SSE error preserves structured status/message; malformed JSON rejects', async () => {
  await withFetch(async () => sse(frame('error', { message: 'mock locked', status: 409 })), async () => {
    await assert.rejects(api.deleteSession('fake', { onProgress() {} }),
      err => err instanceof ApiError && err.status === 409 && err.message === 'mock locked');
  });
  await withFetch(async () => sse('event: progress\ndata: {broken}\n\n'), async () => {
    await assert.rejects(api.deleteSession('fake', { onProgress() {} }), /删除进度数据不完整/);
  });
});

test('HTTP errors and abort signals remain structured; old service JSON still accepted', async () => {
  const controller = new AbortController();
  await withFetch(async (_url, options) => {
    assert.equal(options.signal, controller.signal);
    return Response.json({ error: { message: 'mock not found' } }, { status: 404 });
  }, async () => {
    await assert.rejects(api.deleteSession('fake', { onProgress() {}, signal: controller.signal }),
      err => err instanceof ApiError && err.status === 404 && err.message === 'mock not found');
  });
  await withFetch(async () => { throw new DOMException('mock abort', 'AbortError'); }, async () => {
    await assert.rejects(api.deleteSession('fake', { onProgress() {} }), { name: 'AbortError' });
  });
  await withFetch(async () => Response.json(result), async () => {
    assert.deepEqual(await api.deleteSession('fake', { onProgress() {} }), result);
  });
});

test('streamTurn preserves old type fallback, multiline, DONE, UTF-8 and EOF behavior', async () => {
  const received = [];
  const text = ': keepalive\r\n\r\n' + frame('message', { type: 'text', text: '中文内容' }, '\r\n') +
    'event: usage\ndata: {"tokens":\ndata: 3}\n\n' + 'data: [DONE]\n\n' +
    'event: finish\ndata: {"ok":true}';
  await withFetch(async (_url, options) => {
    assert.equal(options.headers.Accept, 'text/event-stream');
    return sse(text);
  }, async () => {
    await streamTurn('fake', { text: 'mock' }, { onEvent: (event, data) => received.push([event, data]) });
    assert.deepEqual(received, [['text', { type: 'text', text: '中文内容' }], ['usage', { tokens: 3 }], ['finish', { ok: true }]]);
  });
  await withFetch(async () => sse('data: {bad}\n\n'), async () => {
    await assert.rejects(streamTurn('fake', {}, { onEvent() {} }), /收到的消息格式不完整/);
  });
});

test('progress store notifies only its subscribers and preserves initial elapsed clock', () => {
  const store = createSessionDeleteProgressStore();
  assert.equal(store.getSnapshot(), null);
  let changes = 0;
  const unsubscribe = store.subscribe(() => changes++);
  store.begin('stopping');
  const startedAt = store.getSnapshot().startedAt;
  store.update({ ...progress, startedAt: 1 });
  assert.equal(changes, 2);
  assert.equal(store.getSnapshot().startedAt, startedAt);
  assert.equal(store.getSnapshot().phase, 'workspaces');
  unsubscribe();
  store.update({ removedFiles: 422 });
  assert.equal(changes, 2);
  store.begin();
  assert.equal(store.getSnapshot().removedFiles, 0);
});

test('only bulk session totals are determinate; phase never becomes file percentage', () => {
  const p = { ...progress, startedAt: 1000 };
  const bulk = sessionDeleteProgressView(p, true, 5300);
  assert.equal(bulk.determinate, true);
  assert.equal(bulk.percent, 40);
  assert.equal(bulk.elapsedSeconds, 4);
  assert.equal(bulk.files, 421);
  assert.equal(bulk.directories, 18);
  assert.equal(bulk.phaseText, '正在清理会话工作目录');
  assert.equal(sessionDeleteProgressView(p, false).determinate, false);
  assert.equal(sessionDeleteProgressView({ ...p, totalSessions: null }, true).percent, null);
  assert.equal(sessionDeleteProgressView({ ...p, totalSessions: 0 }, true).determinate, false);
  assert.equal(sessionDeleteProgressView({ ...p, phase: 'complete', completedSessions: 0 }, true).percent, 0);
  assert.equal(sessionDeleteProgressView({ ...p, removedFiles: 1000000 }, true).percent, 40);
});

// Small hook/tree harness for modal interactions without new dependencies or a browser.
function modalHarness(initial) {
  const state = [];
  const cleanups = [];
  let index = 0;
  const hooks = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children });
      return { type, props: props || {}, children: children.flat().filter(child => child !== false && child != null) };
    },
    useRef(value) {
      const slot = index++;
      return state[slot] ||= { current: value };
    },
    useState(initialValue) {
      const slot = index++;
      if (!(slot in state)) state[slot] = typeof initialValue === 'function' ? initialValue() : initialValue;
      return [state[slot], value => { state[slot] = typeof value === 'function' ? value(state[slot]) : value; }];
    },
    useEffect(fn, deps) {
      const slot = index++;
      if (!state[slot] || deps.some((value, i) => value !== state[slot].deps[i])) {
        state[slot]?.cleanup?.();
        const cleanup = fn();
        state[slot] = { deps, cleanup };
        if (cleanup) cleanups.push(cleanup);
      }
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
  };
  const { SessionDeleteModal } = createSessionToolsUI(hooks, {});
  let props = initial;
  return {
    render(patch = {}) { props = { ...props, ...patch }; index = 0; return SessionDeleteModal(props); },
    dispose() { for (const cleanup of cleanups) cleanup(); },
  };
}
function descendants(tree, predicate, output = []) {
  if (!tree || typeof tree !== 'object') return output;
  if (predicate(tree)) output.push(tree);
  for (const child of tree.children || []) descendants(child, predicate, output);
  return output;
}
function textOf(tree) {
  if (typeof tree !== 'object' || tree == null) return String(tree ?? '');
  return (tree.children || []).map(textOf).join('');
}

test('busy modal shows accessible real counts and blocks backdrop/Escape/Tab close', () => {
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  const handlers = new Set();
  globalThis.window = { addEventListener(_name, fn) { handlers.add(fn); }, removeEventListener(_name, fn) { handlers.delete(fn); } };
  globalThis.document = { activeElement: null };
  const store = createSessionDeleteProgressStore();
  store.begin();
  store.update(progress);
  let cancels = 0;
  const harness = modalHarness({ target: { id: 'fake' }, sessions: [], runningMap: {}, busy: true, progressStore: store, onCancel() { cancels++; } });
  try {
    const tree = harness.render();
    const backdrop = {};
    tree.props.onMouseDown({ target: backdrop, currentTarget: backdrop });
    let prevented = 0;
    for (const fn of handlers) fn({ key: 'Escape', preventDefault() { prevented++; }, stopPropagation() {} });
    for (const fn of handlers) fn({ key: 'Tab', preventDefault() { prevented++; } });
    assert.equal(cancels, 0);
    assert.equal(prevented, 2);
    assert.ok(descendants(tree, node => node.type === 'button').every(node => node.props.disabled));
    const bar = descendants(tree, node => node.props.role === 'progressbar')[0];
    assert.equal(bar.props['aria-valuenow'], undefined);
    assert.ok(/累计清理数量/.test(textOf(tree)));
    assert.ok(/421/.test(textOf(tree)) && /18 个目录/.test(textOf(tree)));
    const bulk = harness.render({ target: { mode: 'bulk' }, sessions: [{ id: 'fake' }] });
    const bulkBar = descendants(bulk, node => node.props.role === 'progressbar')[0];
    assert.equal(bulkBar.props['aria-valuenow'], 2);
    assert.equal(bulkBar.props['aria-valuemax'], 5);
    assert.equal(bulkBar.children[0].props.style.width, '40%');
    harness.render({ busy: false });
    for (const fn of handlers) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.equal(cancels, 1);
  } finally {
    harness.dispose();
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
  }
});

test('bulk confirmation preserves locked/pinned explanation and includePinned selection', () => {
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = { activeElement: null };
  let selected;
  const harness = modalHarness({
    target: { mode: 'bulk' }, busy: false,
    sessions: [{ id: 'normal' }, { id: 'pin', pinned: true }, { id: 'lock', locked: true }],
    onConfirmBulk(value) { selected = value; },
  });
  try {
    const initial = harness.render();
    assert.match(textOf(initial), /锁定的 1 个对话/);
    const checkbox = descendants(initial, node => node.type === 'input')[0];
    checkbox.props.onChange({ target: { checked: true } });
    const tree = harness.render();
    const confirm = descendants(tree, node => node.type === 'button' && node.props.className.includes('danger'))[0];
    assert.match(textOf(confirm), /\(1\)/);
    confirm.props.onClick();
    assert.deepEqual(selected, { includePinned: false });
    harness.render({ busy: true });
    assert.equal(descendants(harness.render(), node => node.type === 'input')[0].props.disabled, true);
  } finally {
    harness.dispose();
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
  }
});

// Evaluate the actual handler region with mocked App closures. No heavy component imports.
const appSource = fs.readFileSync(new URL('../app/ui/src/app.js', import.meta.url), 'utf8');
const handlerSource = appSource.slice(appSource.indexOf('  const refreshAfterDelete ='), appSource.indexOf('  const handleTogglePinSession ='));
function handlersHarness(overrides = {}) {
  const effects = [];
  const ctx = {
    deletingRef: { current: false },
    deleteProgressRef: { current: createSessionDeleteProgressStore() },
    activeRunsRef: { current: new Map() },
    sessions: [], deleteTarget: null,
    setDeleteTarget(value) { ctx.deleteTarget = typeof value === 'function' ? value(ctx.deleteTarget) : value; effects.push(['target', ctx.deleteTarget]); },
    setDeleteError(value) { ctx.deleteError = value; },
    setDeletingBusy(value) { ctx.busy = value; effects.push(['busy', value]); },
    purgeRemovedSessionIds(ids) { ctx.purgedIds = ids; },
    refreshSessionsList() { effects.push(['refresh']); return Promise.resolve(); },
    showToast(message, kind) { effects.push(['toast', message, kind]); },
    api: {}, ...overrides,
  };
  const context = vm.createContext(ctx);
  vm.runInContext(`${handlerSource}\nthis.single = handleConfirmSingleDelete; this.bulk = handleConfirmBulkDelete;`, context);
  return { ctx, effects };
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test('single Shift+delete immediately opens busy progress; synchronous lock rejects double click', async () => {
  const stop = deferred();
  const deletion = deferred();
  let stopCalls = 0, deleteCalls = 0, aborted = false;
  const entry = { controller: { abort() { aborted = true; } } };
  const { ctx } = handlersHarness({ activeRunsRef: { current: new Map([['fake', entry]]) }, api: {
    stop() { stopCalls++; return stop.promise; },
    deleteSession(_sid, options) { deleteCalls++; options.onProgress(progress); return deletion.promise; },
  } });
  const task = ctx.single({ id: 'fake', title: 'mock' });
  assert.equal(ctx.busy, true);
  assert.equal(ctx.deleteTarget.id, 'fake');
  assert.equal(ctx.deleteProgressRef.current.getSnapshot().phase, 'stopping');
  await ctx.single({ id: 'fake' });
  assert.equal(stopCalls, 1);
  assert.equal(deleteCalls, 0);
  assert.equal(aborted, false);
  stop.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(aborted, true);
  assert.equal(deleteCalls, 1);
  deletion.resolve({ recordDeleted: true, cleanupComplete: true });
  await task;
  assert.equal(entry.deleted, true);
  assert.equal(ctx.busy, false);
  assert.equal(ctx.deletingRef.current, false);
  assert.equal(ctx.deleteTarget, null);
  assert.deepEqual(Array.from(ctx.purgedIds), ['fake']);
});

test('bulk never calls frontend stop; abort only after backend stop phase and mark by result IDs', async () => {
  const deletion = deferred();
  const refresh = deferred();
  let onProgress;
  const aborted = [];
  const entries = new Map(['one', 'two', 'pin', 'lock'].map(id => [id, { controller: { abort() { aborted.push(id); entries.delete(id); } } }]));
  const one = entries.get('one');
  const two = entries.get('two');
  const { ctx } = handlersHarness({
    activeRunsRef: { current: entries },
    sessions: [{ id: 'one' }, { id: 'two' }, { id: 'pin', pinned: true }, { id: 'lock', locked: true }],
    deleteTarget: { mode: 'bulk' },
    refreshSessionsList() { return refresh.promise; },
    api: {
      stop() { assert.fail('bulk must not call frontend stop'); },
      bulkDeleteSessions(options, streamOptions) { assert.equal(options.includePinned, false); onProgress = streamOptions.onProgress; return deletion.promise; },
    },
  });
  const task = ctx.bulk({ includePinned: false });
  assert.equal(one.deleting, true);
  assert.equal(two.deleting, true);
  assert.equal(entries.get('pin').deleting, undefined);
  assert.equal(entries.get('lock').deleting, undefined);
  onProgress({ ...progress, phase: 'stopping' });
  assert.deepEqual(aborted, []);
  onProgress({ ...progress, phase: 'records' });
  assert.deepEqual(aborted, ['one', 'two']);
  deletion.resolve({ deletedIds: ['one'], deletedCount: 1, failedCount: 1 });
  await task; // Must finish even though refresh is unresolved.
  assert.equal(one.deleted, true);
  assert.equal(two.deleted, false);
  assert.equal(ctx.busy, false);
  assert.equal(ctx.deletingRef.current, false);
  assert.equal(ctx.deleteTarget, null);
  refresh.resolve();
});

test('error refreshes list, unlocks modal, reports unknown completion and allows retry', async () => {
  let refreshes = 0;
  const { ctx } = handlersHarness({
    refreshSessionsList() { refreshes++; return Promise.resolve(); },
    api: { deleteSession() { return Promise.reject(new ApiError('mock stream interrupted', 0)); } },
  });
  await ctx.single({ id: 'fake' });
  assert.equal(refreshes, 1);
  assert.equal(ctx.busy, false);
  assert.equal(ctx.deletingRef.current, false);
  assert.equal(ctx.deleteTarget.id, 'fake');
  assert.match(ctx.deleteError, /尚未确认删除完成.*刷新列表/);
  assert.match(ctx.deleteError, /后台清理/);
  ctx.api.deleteSession = async () => ({ recordDeleted: true, cleanupComplete: true });
  await ctx.single();
  assert.equal(ctx.deleteTarget, null);
  assert.equal(ctx.deleteError, '');
});


test('progress bursts update only the progress store, never App state setters', async () => {
  const deletion = deferred();
  let onProgress;
  const { ctx, effects } = handlersHarness({
    sessions: [{ id: 'fake' }], deleteTarget: { mode: 'bulk' },
    api: { bulkDeleteSessions(_options, streaming) { onProgress = streaming.onProgress; return deletion.promise; } },
  });
  const task = ctx.bulk();
  const initialEffects = effects.length;
  for (let i = 0; i < 100; i++) onProgress({ ...progress, removedFiles: i });
  assert.equal(effects.length, initialEffects);
  assert.equal(ctx.deleteProgressRef.current.getSnapshot().removedFiles, 99);
  deletion.resolve({ deletedIds: ['fake'], deletedCount: 1 });
  await task;
});

test('bulk synchronous lock prevents concurrent deletion and progress reset', async () => {
  const deletion = deferred();
  let calls = 0;
  const { ctx } = handlersHarness({
    sessions: [{ id: 'fake' }], deleteTarget: { mode: 'bulk' },
    api: { bulkDeleteSessions() { calls++; return deletion.promise; } },
  });
  const task = ctx.bulk();
  const startedAt = ctx.deleteProgressRef.current.getSnapshot().startedAt;
  await ctx.bulk();
  await ctx.single({ id: 'fake' });
  assert.equal(calls, 1);
  assert.equal(ctx.deleteProgressRef.current.getSnapshot().startedAt, startedAt);
  deletion.resolve({ deletedIds: [], deletedCount: 0 });
  await task;
});

test('receiving a terminal result ignores later frames, including errors in the same chunk', async () => {
  await withFetch(async () => sse(frame('result', result) + frame('error', { message: 'late mock error', status: 500 }), { splitBytes: 10000 }), async () => {
    assert.deepEqual(await api.deleteSession('fake', { onProgress() {} }), result);
  });
});

test('SSE structured error closes the browser reader without waiting for server EOF', async () => {
  let cancelled = false;
  await withFetch(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(enc.encode(frame('error', { message: 'mock failure', status: 500 }))); },
    cancel() { cancelled = true; },
  }), { headers: { 'Content-Type': 'text/event-stream' } }), async () => {
    await assert.rejects(api.deleteSession('fake', { onProgress() {} }), err => err.status === 500);
    assert.equal(cancelled, true);
  });
});

test('bulk stream error after stop acknowledgement retains entries, does not falsely mark deleted', async () => {
  const deletion = deferred();
  let onProgress, refreshes = 0, aborted = false;
  const entry = { controller: { abort() { aborted = true; } } };
  const { ctx } = handlersHarness({
    sessions: [{ id: 'fake' }], activeRunsRef: { current: new Map([['fake', entry]]) },
    refreshSessionsList() { refreshes++; return Promise.resolve(); },
    api: { bulkDeleteSessions(_options, streaming) { onProgress = streaming.onProgress; return deletion.promise; } },
  });
  const task = ctx.bulk();
  onProgress({ ...progress, phase: 'records' });
  assert.equal(aborted, true);
  assert.equal(entry.stopping, true);
  deletion.reject(new ApiError('mock stream interruption', 0));
  await task;
  assert.equal(entry.deleted, false);
  assert.equal(entry.deleting, false);
  assert.equal(refreshes, 1);
  assert.equal(ctx.busy, false);
  assert.match(ctx.deleteError, /尚未确认删除完成/);
});

test('silent deletion socket times out, cancels reader, and never reports success', async () => {
  let cancelled = false;
  const received = [];
  await withFetch(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(enc.encode(frame('progress', progress))); },
    cancel() { cancelled = true; },
  }), { headers: { 'Content-Type': 'text/event-stream' } }), async () => {
    await assert.rejects(api.deleteSession('fake', { idleTimeoutMs: 20, onProgress: p => received.push(p) }),
      err => err instanceof ApiError && err.status === 0 && /长时间没有收到服务响应/.test(err.message));
  });
  assert.equal(cancelled, true);
  assert.deepEqual(received, [progress]);
});

test('server heartbeat bytes keep a slow deletion connection alive without fake progress', async () => {
  let timer;
  let ticks = 0;
  const received = [];
  await withFetch(async () => new Response(new ReadableStream({
    start(controller) {
      timer = setInterval(() => {
        if (++ticks === 8) { controller.enqueue(enc.encode(frame('result', result))); clearInterval(timer); }
        else controller.enqueue(enc.encode(': heartbeat\n\n'));
      }, 20);
    },
    cancel() { clearInterval(timer); },
  }), { headers: { 'Content-Type': 'text/event-stream' } }), async () => {
    assert.deepEqual(await api.deleteSession('fake', { idleTimeoutMs: 100, onProgress: p => received.push(p) }), result);
  });
  assert.deepEqual(received, []);
});

test('elapsed clock and identical snapshots cannot turn stalled progress into advancement', () => {
  const savedNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    const store = createSessionDeleteProgressStore(); store.begin(); store.update(progress);
    now += 955_000;
    store.update(progress);
    const view = sessionDeleteProgressView(store.getSnapshot(), true, now);
    assert.equal(view.elapsedSeconds, 955);
    assert.equal(view.stalledSeconds, 955);
    store.update({ removedFiles: progress.removedFiles + 1 });
    assert.equal(sessionDeleteProgressView(store.getSnapshot(), true, now).stalledSeconds, 0);
    assert.equal(sessionDeleteProgressView(store.getSnapshot(), true, now).elapsedSeconds, 955);
  } finally { Date.now = savedNow; }
});

test('955-second stale busy UI explicitly warns that elapsed time is not evidence of cleanup', () => {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = { activeElement: null };
  const store = createSessionDeleteProgressStore(); store.begin();
  store.update({ ...progress, completedSessions: 0 });
  const original = store.getSnapshot;
  store.getSnapshot = () => ({ ...original(), startedAt: Date.now() - 955_000, lastChangedAt: Date.now() - 955_000 });
  const harness = modalHarness({ target: { mode: 'bulk' }, sessions: [], busy: true, progressStore: store });
  try {
    const tree = harness.render();
    assert.match(textOf(tree), /等待后端响应，暂未收到新清理进度/);
    assert.match(textOf(tree), /仅计时增加不能说明删除仍在进行/);
    assert.match(textOf(tree), /当前完成状态尚未确认/);
    assert.ok(descendants(tree, node => node.props.className?.includes('is-waiting')).length > 0);
    assert.ok(!textOf(tree).includes('后台也会继续处理'));
  } finally { harness.dispose(); globalThis.window = oldWindow; globalThis.document = oldDocument; }
});
