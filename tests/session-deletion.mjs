// Real-server backend regressions. All records, workspaces, attachments, archives and
// generated images belong to a fresh OS mkdtemp directory, NEVER an installation's data.
// Run from the repository root: node --test tests/session-deletion.mjs
// The serial suite and path-scoped fs mocks keep fault injection out of other tests.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'app');
const { startServer } = await import(pathToFileURL(path.join(appRoot, 'server', 'index.mjs')).href);
const { FileChangeStore } = await import(pathToFileURL(path.join(appRoot, 'server', 'file-changes.mjs')).href);
const T0 = '2026-01-01T00:00:00.000Z';
const TIMEOUT = 60_000; // Deadlock guard, NOT a deletion-performance assertion.
const counters = ['completedSessions', 'totalSessions', 'removedFiles', 'removedDirectories', 'scannedSessions'];

function samePath(a, b) {
  const resolve = value => path.resolve(value instanceof URL ? fileURLToPath(value) : String(value));
  return process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
}
async function exists(target) {
  try { await fs.lstat(target); return true; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
}
async function put(target, content = 'fixture\n') {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
  return target;
}
async function jsonFile(target) { return JSON.parse(await fs.readFile(target, 'utf8')); }
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate, note, timeout = 25_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail(`Timed out waiting for ${note}`);
}
async function missing(...targets) {
  for (const target of targets.flat()) assert.equal(await exists(target), false, `must remove ${target}`);
}
async function present(...targets) {
  for (const target of targets.flat()) assert.equal(await exists(target), true, `must preserve ${target}`);
}
function imageName(n) { return `${n.toString(16).padStart(36, '0')}.png`; }
function assistant(id, extra = {}) {
  return {
    id, role: 'assistant', text: 'finished reply', createdAt: T0, mode: 'chat', status: 'done',
    artifacts: [], tools: [], questions: [], tasks: [], ...extra,
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'hg-session-delete-test-'));
  const dataDir = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'workspaces');
  const externalRoot = path.join(root, 'user-owned-project');
  const options = {
    port: 0, dataDir, defaultWorkspace: workspaceRoot, distDir: path.join(appRoot, 'dist'),
    // Override even an inherited HARNESS_EXTERNAL_SKILLS_DIR: no real user configuration.
    externalSkillsDir: path.join(dataDir, 'external-skills'), seedExternalSkills: false,
  };
  const f = { root, dataDir, workspaceRoot, externalRoot, options, server: null };
  t.after(async () => {
    try {
      // A failed assertion/aborted HTTP reader must not race fixture removal against a
      // background deletion. Drain the store's actual jobs, not a guessed sleep duration.
      if (f.server) {
        for (let quiet = 0; quiet < 3;) {
          const jobs = [...(f.store?.deletionQueues?.values() ?? [])];
          if (jobs.length) { quiet = 0; await Promise.allSettled(jobs); }
          else { quiet++; await new Promise(resolve => setTimeout(resolve, 25)); }
        }
        await f.server.stop();
      }
    } finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
  f.start = async () => {
    f.server = await startServer(options);
    f.base = `http://127.0.0.1:${f.server.address().port}`;
    f.store = f.server.app.locals.harness.store;
    f.runs = f.server.app.locals.harness.runs;
    f.fileChanges = new FileChangeStore({ dataDir });
  };
  f.restart = async () => { await f.server.stop(); f.server = null; await f.start(); };
  f.request = (route, { body, headers = {}, signal, method = 'GET' } = {}) => fetch(`${f.base}${route}`, {
    method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: signal ?? AbortSignal.timeout(TIMEOUT),
  });
  f.json = async (route, options) => {
    const response = await f.request(route, options);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/i, 'non-SSE callers retain JSON');
    return { status: response.status, body: await response.json() };
  };
  f.deleteJson = id => f.json(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  f.deleteSse = (id, signal) => f.request(`/api/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: { Accept: 'text/event-stream' }, signal,
  });
  f.bulkJson = (body = {}) => f.json('/api/sessions/bulk-delete', { method: 'POST', body });
  f.bulkSse = (body = {}, signal) => f.request('/api/sessions/bulk-delete', {
    method: 'POST', body, headers: { Accept: 'text/event-stream' }, signal,
  });
  await f.start();
  assert.equal(samePath(f.store.dataDir, dataDir), true);
  assert.equal(samePath(f.store.settings.workspace, workspaceRoot), true);
  return f;
}

// This parser reads incremental bytes (including split UTF-8/CRLF frames), not response.text().
// Callback awaits let tests inspect disk and ping the real server before reading the result.
async function readSse(response, onEvent = async () => {}) {
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/i, 'Accept opts into SSE on the ORIGINAL deletion route');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  let current = { event: 'message', data: [] };
  async function dispatch() {
    if (current.data.length) {
      const item = { event: current.event, data: JSON.parse(current.data.join('\n')), receivedAt: performance.now() };
      events.push(item);
      if (await onEvent(item, events) === false) return false;
    }
    current = { event: 'message', data: [] };
    return true;
  }
  async function consume(final = false) {
    while (true) {
      const pos = buffer.indexOf('\n');
      if (pos < 0) break;
      let line = buffer.slice(0, pos); buffer = buffer.slice(pos + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) { if (await dispatch() === false) return false; continue; }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const name = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (name === 'event') current.event = value;
      if (name === 'data') current.data.push(value);
    }
    if (final) {
      if (buffer.trim()) {
        const line = buffer.replace(/\r$/, '');
        if (line.startsWith('data:')) current.data.push(line.slice(5).replace(/^ /, ''));
        buffer = '';
      }
      return dispatch();
    }
    return true;
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (await consume(done) === false) break;
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return events;
}
function progressContract(events, expectedSessions) {
  const progress = events.filter(item => item.event === 'progress').map(item => item.data);
  assert.ok(progress.length >= 2, 'emit real intermediate progress, not just a final result');
  const previous = {};
  for (const item of progress) {
    assert.equal(typeof item.phase, 'string');
    assert.ok(item.phase.length > 0);
    for (const key of counters) {
      assert.ok(Number.isSafeInteger(item[key]) && item[key] >= 0, `${key} is a non-negative real count: ${JSON.stringify(item)}`);
      assert.ok(item[key] >= (previous[key] ?? 0), `${key} must not regress`);
      previous[key] = item[key];
    }
    assert.ok(item.completedSessions <= item.totalSessions);
  }
  const last = progress.at(-1);
  assert.equal(last.completedSessions, expectedSessions);
  assert.equal(last.totalSessions, expectedSessions, 'total counts selected deletion targets, not skipped protected sessions');
  assert.ok(progress.some(item => item.completedSessions < expectedSessions), 'stream includes an incomplete state');
  return last;
}
function successfulResult(events, id = null) {
  const results = events.filter(item => item.event === 'result');
  assert.equal(results.length, 1, 'one terminal result');
  assert.equal(events.filter(item => item.event === 'error').length, 0);
  assert.equal(events.at(-1).event, 'result', 'result terminates the stream');
  assert.ok(events.slice(0, -1).some(item => item.event === 'progress'));
  const result = results[0].data;
  assert.equal(result.deleted, true);
  assert.equal(result.dataRemoved, true);
  assert.equal(result.cleanupComplete, true);
  assert.equal(result.partial, false);
  assert.equal(result.result, undefined, 'result event contains the original JSON result, not a new envelope');
  if (id !== null) { assert.equal(result.id, id); assert.equal(result.recordDeleted, true); }
  return result;
}
function cleanSingle(outcome, id) {
  assert.equal(outcome.status, 200);
  assert.equal(outcome.body.id, id);
  assert.equal(outcome.body.deleted, true);
  assert.equal(outcome.body.recordDeleted, true);
  assert.equal(outcome.body.dataRemoved, true);
  assert.equal(outcome.body.cleanupComplete, true);
  assert.equal(outcome.body.partial, false);
  assert.deepEqual(outcome.body.cleanupFailures ?? [], []);
}
function sameIds(actual, expected, note) { assert.deepEqual([...actual].sort(), [...expected].sort(), note); }

async function seed(f, { title = 'delete fixture', files = 3, snapshots = true, artifacts = [], archive = true, flags = null } = {}) {
  const session = await f.store.createSession(title);
  const workspace = f.store.sessionWorkspace(session);
  const record = f.store.sessionFile(session.id);
  const nested = path.join(workspace, 'nested', 'deeper');
  await fs.mkdir(nested, { recursive: true });
  for (let i = 0; i < files; i++) await put(path.join(nested, `file-${i}.txt`), `file ${i}\n`);
  const attachmentRef = `${'a'.repeat(32)}__upload.png`;
  const attachment = await put(path.join(workspace, 'attachments', attachmentRef), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  session.messages = [
    { id: 'user-1', role: 'user', text: 'uploaded fixture', createdAt: T0, status: 'done', attachments: [
      { id: 'a'.repeat(32), ref: attachmentRef, name: 'upload.png', mime: 'image/png', size: 4, path: `attachments/${attachmentRef}` },
    ] },
    assistant('answer-1', { artifacts: artifacts.map(name => ({ url: `/api/artifacts/${name}` })) }),
  ];
  await f.store.saveSession(session);
  const artifactPaths = [];
  for (const name of artifacts) artifactPaths.push(await put(path.join(f.store.artifactDir, name), `generated ${name}\n`));
  const snapshotDir = path.join(f.dataDir, 'file-changes', session.id);
  if (snapshots) {
    // Use the real recorder and blob layout, not just an empty similarly named directory.
    const changed = path.join(nested, 'recorded.txt');
    await put(changed, 'before\n');
    const recorder = f.fileChanges.recorder(session.id, { turnId: 'answer-1', userText: 'snapshot fixture' });
    const token = await recorder.before(changed, { tool: 'write_file', relative: 'nested/deeper/recorded.txt' });
    await fs.writeFile(changed, 'after\n');
    await recorder.after(token);
    assert.equal((await f.fileChanges.list(session.id)).fileCount, 1, 'fixture owns genuine before/after snapshots');
  }
  const archivePaths = [];
  if (archive) {
    archivePaths.push(await put(path.join(f.store.deletedDir, `${session.id}.json`), JSON.stringify(session)));
    archivePaths.push(await put(path.join(f.store.deletedDir, `${session.id}.json.corrupt-old`), 'old corrupt archive'));
    archivePaths.push(await put(path.join(f.store.sessionDir, `${session.id}.json.corrupt-old`), 'old corrupt record'));
  }
  if (flags) await f.store.updateSessionFlags(session.id, flags);
  return { session, id: session.id, workspace, record, attachment, snapshotDir, artifactPaths, archivePaths,
    tracked: [record, workspace, ...(snapshots ? [snapshotDir] : []), ...artifactPaths, ...archivePaths] };
}

// Count actual fixture entries using lstat, not guessed multipliers or deletedCount estimates.
// Excludes journals/settings/atomic-write temp files: those are not removed session content.
async function inventory(targets) {
  const entries = new Map();
  async function visit(target) {
    const key = process.platform === 'win32' ? path.resolve(target).toLowerCase() : path.resolve(target);
    if (entries.has(key)) return;
    let stat;
    try { stat = await fs.lstat(target); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const directory = stat.isDirectory() && !stat.isSymbolicLink();
    entries.set(key, directory ? 'directory' : 'file');
    if (directory) for (const name of await fs.readdir(target)) await visit(path.join(target, name));
  }
  for (const target of targets) await visit(target);
  return {
    files: [...entries.values()].filter(kind => kind === 'file').length,
    directories: [...entries.values()].filter(kind => kind === 'directory').length,
  };
}
function realRemovalCounts(last, before, after) {
  assert.equal(last.removedFiles, before.files - after.files, 'progress counts every actually removed file exactly once');
  assert.equal(last.removedDirectories, before.directories - after.directories, 'progress counts every actually removed directory exactly once');
}
function filesystemError(code, target) {
  return Object.assign(new Error(`${code}: injected deletion failure for ${target}`), { code, path: target, syscall: 'unlink' });
}

// Shared fs.promises object is the server's object too. Every replacement delegates all
// unrelated paths, and serial tests restore it BEFORE server shutdown/fixture removal.
function mockOnce(t, names, targets, code) {
  let hits = 0;
  const mocks = names.map(name => {
    const original = fs[name];
    return t.mock.method(fs, name, async function (target, ...args) {
      if (hits === 0 && targets.some(item => samePath(target, item))) {
        hits += 1; throw filesystemError(code, target);
      }
      return original.call(fs, target, ...args);
    });
  });
  return { get hits() { return hits; }, restore() { for (const fn of mocks) fn.mock.restore(); } };
}
function removalGate(t, workspace, sentinel) {
  const release = deferred();
  const entered = deferred();
  let held = false;
  const mocks = ['unlink', 'rm', 'rmdir'].map(name => {
    const original = fs[name];
    return t.mock.method(fs, name, async function (target, ...args) {
      if (!held && (samePath(target, workspace) || samePath(target, sentinel))) {
        held = true; entered.resolve(); await release.promise;
      }
      return original.call(fs, target, ...args);
    });
  });
  return { entered: entered.promise, release: release.resolve, restore() {
    release.resolve(); for (const fn of mocks) fn.mock.restore();
  } };
}

describe('session deletion backend (isolated real HTTP server)', { concurrency: false }, () => {
  test('single DELETE without Accept keeps JSON and removes nested workspace, attachments, snapshots and archives', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const exclusive = imageName(1), unrelated = imageName(2);
    const victim = await seed(f, { artifacts: [exclusive], flags: { pinned: true } });
    const survivor = await seed(f, { title: 'must survive', snapshots: false, archive: false });
    const unrelatedImage = await put(path.join(f.store.artifactDir, unrelated), 'unreferenced image must not be purged');
    const unrelatedArchive = await put(path.join(f.store.deletedDir, `${survivor.id}.json`), 'protected unrelated archive');
    await f.store.rememberSession(victim.id);
    cleanSingle(await f.deleteJson(victim.id), victim.id);
    await missing(victim.tracked);
    await present(survivor.record, survivor.workspace, unrelatedImage, unrelatedArchive);
    assert.equal(f.store.lastSessionId, undefined);
    assert.equal((await jsonFile(f.store.stateFile)).lastSessionId, undefined);
    assert.equal((await jsonFile(f.store.sessionMetaFile))[victim.id], undefined);
    sameIds((await f.store.listSessions()).map(item => item.id), [survivor.id]);
  });

  test('an arbitrary external workspace is preserved even when the session record points to it', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victim = await seed(f);
    const protectedFile = await put(path.join(f.externalRoot, 'nested', 'important.txt'), 'user-owned content');
    victim.session.workspace = f.externalRoot; // Deliberately NOT .../sessions/<victim.id>.
    await f.store.saveSession(victim.session);
    cleanSingle(await f.deleteJson(victim.id), victim.id);
    await missing(victim.record, victim.workspace, victim.snapshotDir, victim.archivePaths);
    await present(f.externalRoot, protectedFile);
    assert.equal(await fs.readFile(protectedFile, 'utf8'), 'user-owned content');
  });

  test('a workspace named after the id but outside a sessions parent is also protected', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victim = await seed(f, { snapshots: false });
    const external = path.join(f.externalRoot, victim.id);
    const protectedFile = await put(path.join(external, 'important.txt'), 'not a session workspace');
    victim.session.workspace = external;
    await f.store.saveSession(victim.session);
    cleanSingle(await f.deleteJson(victim.id), victim.id);
    await present(protectedFile);
    await missing(victim.record, victim.workspace, victim.archivePaths);
  });

  test('fork/shared artifact references survive parent deletion; exclusive images disappear and last-owner deletion cleans shared images', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const forkShared = imageName(10), otherShared = imageName(11), exclusive = imageName(12);
    const parent = await seed(f, { artifacts: [forkShared] });
    parent.session.messages.push(assistant('answer-2', {
      text: `exclusive ![image](/api/artifacts/${exclusive})`,
      tools: [{ id: 'image-tool', name: 'image', status: 'done', artifacts: [{ url: `/api/artifacts/${otherShared}` }] }],
    }));
    await f.store.saveSession(parent.session);
    await put(path.join(f.store.artifactDir, exclusive));
    await put(path.join(f.store.artifactDir, otherShared));
    const fork = await f.json(`/api/sessions/${parent.id}/branch`, { method: 'POST', body: { messageId: 'answer-1' } });
    assert.equal(fork.status, 201, 'exercise the actual branch HTTP route');
    const child = fork.body;
    const childWorkspace = f.store.sessionWorkspace(child);
    const other = await seed(f, { snapshots: false, archive: false });
    // A remaining conversation references an image through Markdown, not artifacts[].
    other.session.messages[1].text = `![shared image](/api/artifacts/${otherShared}?cache=1)`;
    await f.store.saveSession(other.session);
    cleanSingle(await f.deleteJson(parent.id), parent.id);
    await missing(parent.record, parent.workspace, path.join(f.store.artifactDir, exclusive));
    await present(path.join(f.store.artifactDir, forkShared), path.join(f.store.artifactDir, otherShared),
      path.join(childWorkspace, 'attachments', path.basename(parent.attachment)));
    cleanSingle(await f.deleteJson(child.id), child.id);
    await missing(childWorkspace, path.join(f.store.artifactDir, forkShared));
    await present(path.join(f.store.artifactDir, otherShared), other.record);
    cleanSingle(await f.deleteJson(other.id), other.id);
    await missing(path.join(f.store.artifactDir, otherShared));
  });

  test('bulk POST without Accept keeps JSON, deletes eligible sessions and preserves locked/pinned data', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const sharedByDoomed = imageName(20);
    const victims = [await seed(f, { artifacts: [sharedByDoomed] }), await seed(f, { artifacts: [sharedByDoomed] })];
    const locked = await seed(f, { flags: { locked: true } });
    const pinned = await seed(f, { flags: { pinned: true } });
    const outcome = await f.bulkJson({ includePinned: false });
    assert.equal(outcome.status, 200);
    sameIds(outcome.body.deletedIds, victims.map(item => item.id));
    sameIds(outcome.body.skippedLockedIds, [locked.id]);
    sameIds(outcome.body.skippedPinnedIds, [pinned.id]);
    assert.equal(outcome.body.deletedCount, 2);
    assert.equal(outcome.body.cleanupComplete, true);
    assert.deepEqual(outcome.body.failedIds, []);
    for (const victim of victims) await missing(victim.tracked);
    await present(locked.tracked, pinned.tracked);
    assert.equal(f.store.isSessionLocked(locked.id), true);
    assert.equal(f.store.getSessionMeta(pinned.id).pinned, true);
    // Omitted includePinned preserves the original default: pinned is eligible, locked is not.
    const again = await f.bulkJson();
    assert.equal(again.status, 200);
    sameIds(again.body.deletedIds, [pinned.id]);
    sameIds(again.body.skippedLockedIds, [locked.id]);
    await missing(pinned.tracked);
    await present(locked.tracked);
  });

  test('single DELETE SSE delivers live progress before cleanup finishes, exact counts and the original result', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victim = await seed(f, { files: 40, artifacts: [imageName(30)] });
    const sentinel = path.join(victim.workspace, 'nested', 'deeper', 'file-0.txt');
    const before = await inventory(victim.tracked);
    const gate = removalGate(t, victim.workspace, sentinel);
    const controller = new AbortController();
    // If an old implementation buffers a JSON response until cleanup, release the fixture
    // after a deadlock deadline. This timer is not a speed/benchmark threshold.
    const watchdog = setTimeout(() => { gate.release(); }, 15_000);
    let live = false;
    let events;
    try {
      const response = await f.deleteSse(victim.id, AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT)]));
      assert.equal(response.status, 200);
      events = await readSse(response, async item => {
        if (item.event !== 'progress' || live) return;
        await gate.entered;
        assert.equal(await exists(victim.workspace), true, 'progress is visible while deletion is genuinely unfinished');
        assert.equal(item.data.completedSessions, 0);
        live = true;
        const ping = await f.json('/api/status');
        assert.equal(ping.status, 200, 'event loop still serves a health/status ping during deletion');
        gate.release();
      });
    } finally { clearTimeout(watchdog); gate.restore(); }
    assert.equal(live, true);
    const last = progressContract(events, 1);
    successfulResult(events, victim.id);
    await missing(victim.tracked);
    realRemovalCounts(last, before, await inventory(victim.tracked));
  });

  test('bulk SSE uses the original POST endpoint and reports only selected targets, preserving locked/pinned sessions', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victims = [];
    for (let i = 0; i < 3; i++) victims.push(await seed(f, { artifacts: [imageName(40 + i)] }));
    const locked = await seed(f, { flags: { locked: true }, artifacts: [imageName(44)] });
    const pinned = await seed(f, { flags: { pinned: true }, artifacts: [imageName(45)] });
    const tracked = victims.flatMap(item => item.tracked);
    const before = await inventory(tracked);
    const response = await f.bulkSse({ includePinned: false });
    assert.equal(response.status, 200);
    const events = await readSse(response);
    const last = progressContract(events, 3);
    const result = successfulResult(events);
    sameIds(result.deletedIds, victims.map(item => item.id));
    sameIds(result.skippedLockedIds, [locked.id]);
    sameIds(result.skippedPinnedIds, [pinned.id]);
    assert.equal(result.deletedCount, 3);
    await missing(tracked);
    await present(locked.tracked, pinned.tracked);
    realRemovalCounts(last, before, await inventory(tracked));
  });

  for (const [kind, expectedStatus] of [['locked', 423], ['running', 409], ['missing', 404]]) {
    test(`${kind} deletion returns ${expectedStatus} in JSON and correct HTTP status or an SSE error {message,status}`, { timeout: TIMEOUT }, async t => {
      const f = await fixture(t);
      const victim = await seed(f, { flags: kind === 'locked' ? { locked: true } : null });
      const id = kind === 'missing' ? '00000000-0000-4000-8000-000000000000' : victim.id;
      if (kind === 'running') f.runs.set(id, { controller: new AbortController(), session: victim.session, promise: Promise.resolve() });
      try {
        const json = await f.deleteJson(id);
        assert.equal(json.status, expectedStatus);
        assert.ok(String(json.body.error ?? json.body.message ?? '').length > 0, 'failure explains why');
        const response = await f.deleteSse(id);
        if (/^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')) {
          const events = await readSse(response);
          const errors = events.filter(item => item.event === 'error');
          assert.equal(errors.length, 1);
          assert.equal(errors[0].data.status, expectedStatus);
          assert.equal(typeof errors[0].data.message, 'string');
          assert.ok(errors[0].data.message.length > 0);
          assert.equal(events.filter(item => item.event === 'result').length, 0);
          assert.equal(events.at(-1).event, 'error');
          assert.ok(response.status === 200 || response.status === expectedStatus);
        } else {
          assert.equal(response.status, expectedStatus, 'pre-stream guards may retain their HTTP failure status');
          const payload = await response.json();
          assert.ok(String(payload.error ?? payload.message ?? '').length > 0);
        }
        await present(victim.tracked);
      } finally { f.runs.delete(id); }
    });
  }

  test('bulk deletion preserves a still-running session instead of deleting under a live save', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victim = await seed(f);
    const busy = await seed(f, { title: 'run still owns this session' });
    let aborts = 0;
    f.runs.set(busy.id, { session: busy.session, controller: { abort() { aborts++; } }, promise: Promise.resolve() });
    try {
      const outcome = await f.bulkJson();
      assert.equal(outcome.status, 200);
      sameIds(outcome.body.deletedIds, [victim.id]);
      sameIds(outcome.body.skippedRunningIds, [busy.id]);
      assert.equal(outcome.body.skippedRunningCount, 1);
      assert.ok(aborts >= 1, 'bulk delete asks an active run to stop');
      await missing(victim.tracked);
      await present(busy.tracked);
    } finally { f.runs.delete(busy.id); }
  });

  test('a path-scoped primary unlink EPERM leaves the live record and a durable retry journal; next DELETE succeeds', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victim = await seed(f, { artifacts: [imageName(50)] });
    const fault = mockOnce(t, ['unlink'], [victim.record], 'EPERM');
    let outcome;
    try { outcome = await f.deleteJson(victim.id); }
    finally { fault.restore(); }
    assert.equal(fault.hits, 1, 'inject exactly one failure at this fixture record only');
    assert.equal(outcome.status, 200);
    assert.equal(outcome.body.deleted, false);
    assert.equal(outcome.body.recordDeleted, false);
    assert.equal(outcome.body.cleanupComplete, false);
    assert.equal(outcome.body.retryable, true);
    assert.ok(outcome.body.failures.some(item => item.code === 'EPERM'));
    await present(victim.record, victim.workspace, victim.snapshotDir, victim.artifactPaths);
    const journal = await f.store.readCleanup(victim.id);
    assert.equal(journal.id, victim.id);
    assert.equal(journal.complete, false);
    assert.ok(journal.workspaces.some(item => samePath(item, victim.workspace)));
    assert.ok(journal.artifacts.includes(imageName(50)));
    assert.equal(JSON.stringify(journal).includes('uploaded fixture'), false, 'journal contains cleanup paths, not conversation content');
    const retry = await f.deleteJson(victim.id);
    cleanSingle(retry, victim.id);
    assert.equal(retry.body.retriedCleanup, true);
    await missing(victim.tracked);
    assert.equal((await f.store.readCleanup(victim.id)).complete, true);
  });

  test('one workspace EBUSY is recovered or reported as post-commit partial; journal retries survive a real server restart', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victim = await seed(f, { artifacts: [imageName(60)] });
    const fault = mockOnce(t, ['rm', 'rmdir'], [victim.workspace], 'EBUSY');
    let outcome;
    try { outcome = await f.deleteJson(victim.id); }
    finally { fault.restore(); }
    assert.equal(fault.hits, 1, 'recursive cleanup reaches the injected workspace removal');
    assert.equal(outcome.status, 200, 'post-commit cleanup failure must not masquerade as a failed primary deletion');
    assert.equal(outcome.body.deleted, true);
    assert.equal(outcome.body.recordDeleted, true);
    await missing(victim.record);
    if (outcome.body.cleanupComplete) {
      // Explicit retry policies may absorb a single transient EBUSY internally.
      cleanSingle(outcome, victim.id);
      await missing(victim.tracked);
      t.diagnostic('One transient EBUSY was recovered inside the operation.');
      return;
    }
    assert.equal(outcome.body.partial, true);
    assert.equal(outcome.body.retryable, true);
    assert.equal(outcome.body.dataRemoved, false);
    assert.ok(outcome.body.cleanupFailures.some(item => item.code === 'EBUSY'));
    await present(victim.workspace);
    assert.equal((await f.store.readCleanup(victim.id)).complete, false);
    assert.ok((await f.store.pendingCleanupIds()).includes(victim.id));
    await f.restart();
    const retry = await f.deleteJson(victim.id); // Record is already absent; recipe must be sufficient.
    cleanSingle(retry, victim.id);
    assert.equal(retry.body.alreadyDeleted, true);
    assert.equal(retry.body.retriedCleanup, true);
    await missing(victim.tracked);
    assert.equal((await f.store.readCleanup(victim.id)).complete, true);
    assert.equal((await f.store.pendingCleanupIds()).includes(victim.id), false);
  });

  test('bulk retries an incomplete journal even after the record disappeared from the sidebar', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victim = await seed(f, { artifacts: [imageName(70)] });
    const fault = mockOnce(t, ['rm', 'rmdir'], [victim.workspace], 'EBUSY');
    let first;
    try { first = await f.deleteJson(victim.id); }
    finally { fault.restore(); }
    assert.equal(fault.hits, 1);
    assert.equal(first.body.recordDeleted, true);
    if (first.body.cleanupComplete) {
      await missing(victim.tracked);
      t.diagnostic('Automatic EBUSY recovery left no incomplete journal for bulk retry.');
      return;
    }
    assert.equal(first.body.partial, true);
    sameIds((await f.store.listSessions()).map(item => item.id), []);
    const retry = await f.bulkJson();
    assert.equal(retry.status, 200);
    assert.equal(retry.body.cleanupComplete, true);
    assert.ok(retry.body.retriedIds.includes(victim.id));
    assert.ok(retry.body.cleanedIds.includes(victim.id));
    assert.equal(retry.body.deletedCount, 0, 'retrying cleanup must not count the record as newly deleted');
    await missing(victim.tracked);
  });

  test('queued saves are drained before commit and late/stale saves cannot resurrect a deleted session', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const victim = await seed(f);
    const predecessor = deferred();
    f.store.sessionQueues.set(victim.id, predecessor.promise);
    const writes = ['queued one', 'queued two'].map(title =>
      f.store.saveSession({ ...structuredClone(victim.session), title }).then(() => ({ saved: true }), error => ({ error })));
    let deletion;
    try {
      deletion = f.deleteJson(victim.id);
      await until(() => f.store.deletingSessions.has(victim.id), 'deletion to own the session save queue');
      assert.equal(await exists(victim.record), true, 'primary commit waits for pending saves');
      await assert.rejects(f.store.saveSession({ ...victim.session, title: 'late live-run snapshot' }), error => error.status === 409);
      predecessor.resolve();
      await Promise.all(writes);
      cleanSingle(await deletion, victim.id);
      for (let i = 0; i < 3; i++) {
        await assert.rejects(f.store.saveSession({ ...victim.session, title: `stale snapshot ${i}` }), error => error.status === 409);
      }
      await f.store.flush();
      await missing(victim.record, victim.workspace, victim.snapshotDir);
      sameIds((await f.store.listSessions()).map(item => item.id), []);
      await f.restart();
      assert.equal((await f.json(`/api/sessions/${victim.id}`)).status, 404, 'restart does not restore a queued save');
    } finally {
      predecessor.resolve();
      await Promise.allSettled([...writes, ...(deletion ? [deletion] : [])]);
    }
  });

  for (const mode of ['single', 'bulk']) {
    test(`${mode} SSE client disconnect does not cancel background disk cleanup`, { timeout: TIMEOUT }, async t => {
      const f = await fixture(t);
      const victims = [];
      for (let i = 0; i < (mode === 'single' ? 1 : 8); i++) {
        victims.push(await seed(f, { files: 30, artifacts: [imageName(80 + i)] }));
      }
      const controller = new AbortController();
      const response = mode === 'single' ? await f.deleteSse(victims[0].id, controller.signal) : await f.bulkSse({}, controller.signal);
      assert.equal(response.status, 200);
      let disconnected = false;
      await readSse(response, item => {
        if (item.event !== 'progress') return;
        assert.ok(item.data.completedSessions < victims.length, 'disconnect happens before the operation has completed');
        disconnected = true;
        controller.abort();
        return false; // Cancel the actual HTTP response reader, not merely ignore callbacks.
      });
      assert.equal(disconnected, true);
      const tracked = victims.flatMap(item => item.tracked);
      await until(async () => {
        for (const target of tracked) if (await exists(target)) return false;
        for (const victim of victims) if (!(await f.store.readCleanup(victim.id))?.complete) return false;
        return true;
      }, 'disconnected deletion to finish all cleanup and journals');
      await missing(tracked);
      sameIds((await f.store.listSessions()).map(item => item.id), []);
      assert.equal((await f.json('/api/status')).status, 200);
    });
  }

  test('100-session bulk SSE reports real file/directory counts and serves concurrent health pings (timing diagnostic only)', { timeout: 180_000 }, async t => {
    const f = await fixture(t);
    const victims = [];
    // Genuine records and nested files per session; the speed is measured, never asserted.
    // Bounded seeding avoids making setup itself an unbounded fs Promise.all stress test.
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < 100) {
        const n = next++;
        victims.push(await seed(f, { title: `load fixture ${n}`, files: 4, artifacts: [imageName(200 + n)] }));
      }
    }));
    const locked = await seed(f, { title: 'remaining image owner', flags: { locked: true }, artifacts: [imageName(200)] });
    const preservedShared = path.join(f.store.artifactDir, imageName(200));
    // The shared image is deliberately in the inventory: before/after delta must exclude it.
    const tracked = victims.flatMap(item => item.tracked);
    const before = await inventory(tracked);
    const elapsedStart = performance.now();
    const healthSamples = [];
    let nextPingAt = 0;
    const response = await f.bulkSse();
    assert.equal(response.status, 200);
    const events = await readSse(response, async item => {
      if (item.event !== 'progress' || item.data.completedSessions >= 100 || item.data.totalSessions === 0) return;
      if (item.data.completedSessions < nextPingAt) return;
      nextPingAt = item.data.completedSessions + 20;
      const pingStart = performance.now();
      const ping = await f.json('/api/status'); // Existing cheap health endpoint, no test-only server route.
      assert.equal(ping.status, 200);
      assert.equal(typeof ping.body.version, 'string');
      healthSamples.push({ completedSessions: item.data.completedSessions, ms: performance.now() - pingStart });
    });
    const elapsedMs = performance.now() - elapsedStart;
    const last = progressContract(events, 100);
    const result = successfulResult(events);
    assert.equal(result.deletedCount, 100);
    sameIds(result.deletedIds, victims.map(item => item.id));
    sameIds(result.skippedLockedIds, [locked.id]);
    assert.ok(healthSamples.length > 0, 'at least one health request responds while streaming incomplete progress');
    assert.ok(last.scannedSessions >= 1, 'inspect the remaining session to preserve its shared image');
    assert.ok(last.scannedSessions <= 101, 'shared-image reference scanning is bounded by actual session count, not repeated per victim');
    const after = await inventory(tracked);
    assert.equal(after.files, 1, 'only the shared image referenced by the protected survivor remains');
    assert.equal(after.directories, 0);
    realRemovalCounts(last, before, after);
    for (const victim of victims) await missing(victim.record, victim.workspace, victim.snapshotDir, victim.archivePaths);
    await present(locked.tracked, preservedShared);
    sameIds((await f.store.listSessions()).map(item => item.id), [locked.id]);
    t.diagnostic(JSON.stringify({ sessions: 100, elapsedMs: Math.round(elapsedMs), progressEvents: events.filter(item => item.event === 'progress').length,
      removedFiles: last.removedFiles, removedDirectories: last.removedDirectories, scannedSessions: last.scannedSessions,
      healthPings: healthSamples.map(item => ({ ...item, ms: Math.round(item.ms) })) }));
  });
});
