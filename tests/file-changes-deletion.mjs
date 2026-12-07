// Run from the repository root: node --test tests/file-changes-deletion.mjs
// Only fresh OS mkdtemp data/workspaces are used; never an installation's user sessions.
// Serial, path-scoped gates reproduce deletion races without modifying store/app/deletion.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { FileChangeStore, MAX_SNAPSHOT_BYTES } from '../app/server/file-changes.mjs';

const TIMEOUT = 30_000; // Deadlock guard, not a cleanup-performance requirement.
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function key(value) {
  const absolute = path.resolve(String(value));
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}
function same(a, b) { return key(a) === key(b); }
function within(filename, directory) { return same(filename, directory) || key(filename).startsWith(`${key(directory)}${path.sep}`); }
function fault(code, filename) { return Object.assign(new Error(`Injected ${code}: ${filename}`), { code, path: filename }); }
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function exists(filename) {
  try { await fs.lstat(filename); return true; }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
}
async function put(filename, text = 'fixture\n') {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, text);
  return filename;
}
const emptyIndex = () => ({ version: 1, sequence: 0, turns: [] });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'hg-file-changes-delete-'));
  const dataDir = path.join(root, 'data');
  const store = new FileChangeStore({ dataDir });
  const id = randomUUID();
  const dir = store.sessionDir(id);
  const f = { root, dataDir, store, id, dir, blobs: path.join(dir, 'blobs'), jobs: [], releases: [] };
  f.start = promise => { f.jobs.push(promise); promise.catch(() => {}); return promise; };
  t.after(async () => {
    for (const release of f.releases) release();
    await Promise.allSettled(f.jobs);
    await Promise.allSettled([...store.queues.values(), ...[...store.inFlight.values()].flatMap(set => [...set])]);
    t.mock.restoreAll();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return f;
}

function gate(t, f, method, matches) {
  const entered = deferred(), release = deferred();
  const original = fs[method];
  let held = false;
  t.mock.method(fs, method, async function (filename, ...args) {
    if (!held && matches(filename, ...args)) {
      held = true;
      entered.resolve(filename);
      await release.promise;
    }
    return original.call(fs, filename, ...args);
  });
  f.releases.push(release.resolve);
  return { entered: entered.promise, release: release.resolve };
}
async function pending(promise, message) {
  const settled = await Promise.race([promise.then(() => true, () => true), pause(40).then(() => false)]);
  assert.equal(settled, false, message);
}
async function absent(f) {
  assert.equal(await exists(f.dir), false, 'session snapshot directory stays deleted');
  assert.equal(await exists(f.blobs), false, 'no blob resurrection');
  assert.equal(await exists(path.join(f.dir, 'index.json')), false, 'no index resurrection');
  assert.equal(f.store.queues.size, 0, 'settled queue tails are removed');
  assert.equal(f.store.inFlight.size, 0, 'settled capture/save promises are removed');
}
async function recorded(f, { filename = path.join(f.root, 'workspace', 'nested', 'file.txt'), turnId = 'turn-1', onChange = null } = {}) {
  await put(filename, 'before\nkeep\n');
  const recorder = f.store.recorder(f.id, { turnId, userText: 'a change', onChange });
  const token = await recorder.before(filename, { tool: 'write_file', relative: 'nested/file.txt' });
  await fs.writeFile(filename, 'after\nkeep\nextra\n');
  await recorder.after(token);
  assert.equal((await f.store.list(f.id)).fileCount, 1);
  return { filename, recorder, token, turnId };
}

describe('file change deletion lifecycle (isolated mkdtemp)', { concurrency: false }, () => {
  test('after capture paused before blob mkdir: deletion waits and neither blob nor index revives', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = await put(path.join(f.root, 'workspace', 'file.txt'), 'before\n');
    let changes = 0;
    const recorder = f.store.recorder(f.id, { turnId: 'after-race', onChange: () => { changes++; } });
    const token = await recorder.before(filename);
    await fs.writeFile(filename, 'after\n');
    const hold = gate(t, f, 'mkdir', candidate => same(candidate, f.blobs));
    const after = f.start(recorder.after(token));
    await hold.entered;
    const removal = f.start(f.store.removeSession(f.id));
    assert.equal(f.store.isDeleted(f.id), true, 'tombstone is synchronous');
    await pending(removal, 'removeSession must wait for the out-of-queue after capture');
    assert.equal(await exists(f.dir), true, 'old blobs are not removed underneath the capture');
    hold.release();
    await Promise.all([after, removal]);
    assert.equal(changes, 0, 'deleted capture cannot publish a record');
    await recorder.after(token);
    await absent(f);
  });

  test('before capture in flight is drained and cannot return a recordable token after deletion', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = await put(path.join(f.root, 'workspace', 'file.txt'));
    const hold = gate(t, f, 'mkdir', candidate => same(candidate, f.blobs));
    const recorder = f.store.recorder(f.id, { turnId: 'before-race' });
    const before = f.start(recorder.before(filename));
    await hold.entered;
    const removal = f.start(f.store.removeSession(f.id));
    await pending(removal, 'removeSession waits even when no snapshot directory exists yet');
    hold.release();
    assert.equal(await before, null);
    await removal;
    assert.equal(await recorder.before(filename), null);
    await recorder.after(null);
    await absent(f);
  });

  test('known before token is also suppressed if deletion starts while loading the index', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const { filename, recorder } = await recorded(f);
    const hold = gate(t, f, 'readFile', candidate => same(candidate, path.join(f.dir, 'index.json')));
    const before = f.start(recorder.before(filename));
    await hold.entered;
    await f.store.removeSession(f.id);
    hold.release();
    assert.equal(await before, null);
    await absent(f);
  });

  test('before also checks deletion after awaiting a completed capture result', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = await put(path.join(f.root, 'workspace', 'file.txt'));
    const capture = f.store.capture;
    let removal;
    t.mock.method(f.store, 'capture', async function (...args) {
      const snapshot = await capture.apply(this, args);
      removal = f.start(this.removeSession(f.id));
      return snapshot;
    });
    const recorder = f.store.recorder(f.id, { turnId: 'completed-before' });
    assert.equal(await recorder.before(filename), null);
    await removal;
    await absent(f);
  });

  test('capture final cleanup belongs to in-flight IO and its completed snapshot is rejected', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = await put(path.join(f.root, 'workspace', 'file.txt'));
    const hold = gate(t, f, 'unlink', candidate => within(candidate, f.blobs) && path.basename(candidate).endsWith('.tmp'));
    const capture = f.start(f.store.capture(f.id, filename));
    await hold.entered; // Hash/rename has completed; capture is paused in its finally.
    const rejected = assert.rejects(capture, { status: 410 });
    const removal = f.start(f.store.removeSession(f.id));
    await pending(removal, 'deletion must also wait for capture finally cleanup');
    hold.release();
    await Promise.all([rejected, removal]);
    await absent(f);
  });

  test('all concurrent captures must finish, not merely the most recently started one', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filenames = [await put(path.join(f.root, 'workspace', 'a.txt')), await put(path.join(f.root, 'workspace', 'b.txt'))];
    const entered = [deferred(), deferred()];
    const releases = [deferred(), deferred()];
    f.releases.push(...releases.map(item => item.resolve));
    const mkdir = fs.mkdir;
    let arrivals = 0;
    t.mock.method(fs, 'mkdir', async function (filename, ...args) {
      if (same(filename, f.blobs)) {
        const index = arrivals++;
        entered[index].resolve();
        await releases[index].promise;
      }
      return mkdir.call(fs, filename, ...args);
    });
    // Anchor gates to start order rather than assuming the concurrent lstat calls finish in order.
    const captures = [f.start(f.store.capture(f.id, filenames[0]))];
    await entered[0].promise;
    captures.push(f.start(f.store.capture(f.id, filenames[1])));
    await entered[1].promise;
    const rejected = captures.map(promise => assert.rejects(promise, { status: 410 }));
    const removal = f.start(f.store.removeSession(f.id));
    await pending(removal, 'both captures are still held');
    releases[1].resolve();
    await rejected[1];
    await pending(removal, 'first capture remains in flight after the later one settles');
    releases[0].resolve();
    await Promise.all([...rejected, removal]);
    await absent(f);
  });

  test('new capture/save/enqueue are rejected, repeated delete works, and only store restart clears tombstones', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = await put(path.join(f.root, 'workspace', 'file.txt'));
    const removal = f.start(f.store.removeSession(f.id.toUpperCase()));
    assert.equal(f.store.isDeleted(f.id), true);
    await assert.rejects(f.store.capture(f.id, filename), { status: 410 });
    await assert.rejects(f.store.capture(f.id, path.join(f.root, 'missing.txt')), { status: 410 });
    await assert.rejects(f.store.save(f.id.toUpperCase(), emptyIndex()), { status: 410 });
    await assert.rejects(f.store.apply(f.id, 'deleted-turn'), { status: 410 });
    let wrote = false;
    await assert.rejects(f.store.enqueue(f.id, () => { wrote = true; }), { status: 410 });
    await Promise.all([removal, f.store.removeSession(f.id), f.store.removeSession(f.id)]);
    assert.equal(wrote, false);
    await absent(f);
    const survivor = randomUUID();
    await f.store.save(survivor, emptyIndex());
    assert.equal(await exists(path.join(f.store.sessionDir(survivor), 'index.json')), true, 'unrelated session is unaffected');
    const restarted = new FileChangeStore({ dataDir: f.dataDir });
    assert.equal((await restarted.capture(f.id, filename)).stored, true);
    await restarted.save(f.id, emptyIndex());
    assert.equal(await exists(path.join(f.dir, 'index.json')), true, 'a new store has no persisted tombstone');
    await f.store.removeSession(f.id);
    assert.equal(f.store.isDeleted(f.id), true);
    await absent(f);
  });

  test('queued record is refused after a rejecting older queue task; deletion drains the whole queue', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = await put(path.join(f.root, 'workspace', 'file.txt'), 'before\n');
    let changes = 0;
    const recorder = f.store.recorder(f.id, { turnId: 'queued-record', onChange: () => { changes++; } });
    const token = await recorder.before(filename);
    await fs.writeFile(filename, 'after\n');
    const entered = deferred(), release = deferred(), recordQueued = deferred();
    f.releases.push(release.resolve);
    const blocker = f.start(f.store.enqueue(f.id, async () => {
      entered.resolve();
      await release.promise;
      throw fault('EIO', f.dir);
    }));
    await entered.promise;
    let businessRan = false;
    const business = f.start(f.store.enqueue(f.id, () => { businessRan = true; }));
    const businessRejected = assert.rejects(business, { status: 410 });
    const enqueue = f.store.enqueue;
    t.mock.method(f.store, 'enqueue', function (id, task) {
      const promise = enqueue.call(this, id, task);
      recordQueued.resolve();
      return promise;
    });
    const after = f.start(recorder.after(token));
    await recordQueued.promise;
    const removal = f.start(f.store.removeSession(f.id));
    await pending(removal, 'deletion waits for existing queue, including a queued record');
    release.resolve();
    await assert.rejects(blocker, { code: 'EIO' });
    await Promise.all([after, removal, businessRejected]);
    assert.equal(businessRan, false, 'older queued business callback must not start after tombstoning');
    assert.equal(changes, 0);
    await absent(f);
  });

  test('already running recorder refuses deletion immediately before save, even after an awaited prune', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = await put(path.join(f.root, 'workspace', 'file.txt'), 'before\n');
    let changes = 0, saves = 0;
    const recorder = f.store.recorder(f.id, { turnId: 'running-record', onChange: () => { changes++; } });
    const token = await recorder.before(filename);
    await fs.writeFile(filename, 'after\n');
    const entered = deferred(), release = deferred();
    f.releases.push(release.resolve);
    const prune = f.store.prune, save = f.store.save;
    t.mock.method(f.store, 'prune', async function (...args) { entered.resolve(); await release.promise; return prune.apply(this, args); });
    t.mock.method(f.store, 'save', function (...args) { saves++; return save.apply(this, args); });
    const after = f.start(recorder.after(token));
    await entered.promise;
    const removal = f.start(f.store.removeSession(f.id));
    await pending(removal, 'running index task must settle before removeTree');
    release.resolve();
    await Promise.all([after, removal]);
    assert.equal(saves, 0, 'recorder checks the tombstone before invoking save');
    assert.equal(changes, 0);
    await absent(f);
  });

  for (const kind of ['direct save', 'record save']) {
    test(`${kind} already inside atomicWrite is drained before removal, including its finally`, { timeout: TIMEOUT }, async t => {
      const f = await fixture(t);
      let recorder, token, changes = 0;
      if (kind === 'record save') {
        const filename = await put(path.join(f.root, 'workspace', 'file.txt'), 'before\n');
        recorder = f.store.recorder(f.id, { turnId: 'save-race', onChange: () => { changes++; } });
        token = await recorder.before(filename);
        await fs.writeFile(filename, 'after\n');
      }
      const hold = gate(t, f, 'mkdir', filename => same(filename, f.dir));
      const writer = f.start(kind === 'direct save' ? f.store.save(f.id, emptyIndex()) : recorder.after(token));
      const outcome = kind === 'direct save' ? assert.rejects(writer, { status: 410 }) : writer;
      await hold.entered;
      const removal = f.start(f.store.removeSession(f.id));
      await pending(removal, 'atomicWrite cannot mkdir or finish after removeTree');
      hold.release();
      await Promise.all([outcome, removal]);
      assert.equal(changes, 0);
      await absent(f);
    });
  }

  test('failed removeSession retains its tombstone and retry remains callable', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const { filename } = await recorded(f);
    const opendir = fs.opendir;
    let failures = 0;
    t.mock.method(fs, 'opendir', async function (candidate, ...args) {
      if (same(candidate, f.dir) && failures++ === 0) throw fault('EIO', candidate);
      return opendir.call(fs, candidate, ...args);
    });
    await assert.rejects(f.store.removeSession(f.id), { code: 'EIO' });
    assert.equal(f.store.isDeleted(f.id), true);
    await assert.rejects(f.store.capture(f.id, filename), { status: 410 });
    await assert.rejects(f.store.save(f.id, emptyIndex()), { status: 410 });
    await f.store.removeSession(f.id);
    await f.store.removeSession(f.id);
    await absent(f);
  });

  test('ignored failed captures, saves, queue tasks and cleanup retries have no unhandled rejection tails', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = await put(path.join(f.root, 'workspace', 'file.txt'));
    const unhandled = [];
    const onUnhandled = error => { unhandled.push(error); };
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    await fs.mkdir(f.blobs, { recursive: true });
    await fs.writeFile(path.join(f.blobs, 'old-blob'), 'old snapshot');
    const mkdir = fs.mkdir;
    t.mock.method(fs, 'mkdir', async function (candidate, ...args) {
      if (within(candidate, f.dir)) throw fault('EIO', candidate);
      return mkdir.call(fs, candidate, ...args);
    });
    // Intentionally no caller catch: the store observes these while preserving rejection to awaiters.
    f.store.capture(f.id, filename);
    f.store.save(f.id, emptyIndex());
    f.store.enqueue(f.id, () => { throw fault('EIO', f.dir); });
    await Promise.allSettled([...f.store.queues.values(), ...[...f.store.inFlight.values()].flatMap(set => [...set])]);
    f.store.removeSession('invalid-session-id');
    const opendir = fs.opendir;
    let failures = 0;
    t.mock.method(fs, 'opendir', async function (candidate, ...args) {
      if (same(candidate, f.dir) && failures++ === 0) throw fault('EIO', candidate);
      return opendir.call(fs, candidate, ...args);
    });
    f.store.removeSession(f.id); // Ignore an actual cleanup rejection, then retry behind its tail.
    await f.store.removeSession(f.id);
    f.store.capture(f.id, filename);
    f.store.save(f.id, emptyIndex());
    f.store.enqueue(f.id, () => { throw new Error('must not run'); });
    await pause(40);
    assert.deepEqual(unhandled, []);
    await absent(f);
  });

  test('large-file hash and missing/non-file capture keep their normal snapshot semantics', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    assert.equal(await f.store.capture(f.id, path.join(f.root, 'missing')), null);
    assert.equal((await f.store.capture(f.id, f.root)).unavailable, true);
    const filename = await put(path.join(f.root, 'large.txt'), 'large');
    await fs.truncate(filename, MAX_SNAPSHOT_BYTES + 1);
    const hold = gate(t, f, 'lstat', candidate => same(candidate, filename));
    const capture = f.start(f.store.capture(f.id, filename));
    const rejected = assert.rejects(capture, { status: 410 });
    await hold.entered;
    const removal = f.start(f.store.removeSession(f.id));
    await pending(removal, 'capture is tracked from its first await');
    hold.release();
    await Promise.all([rejected, removal]);
    await absent(f);
    const restarted = new FileChangeStore({ dataDir: f.dataDir });
    const snapshot = await restarted.capture(f.id, filename);
    assert.equal(snapshot.stored, false);
    assert.equal(snapshot.size, MAX_SNAPSHOT_BYTES + 1);
    assert.match(snapshot.sha, /^[0-9a-f]{64}$/);
  });
});

describe('safeTarget ancestry and normal file history', { concurrency: false }, () => {
  for (const action of ['revert', 'reapply']) {
    test(`${action}: missing parent below an ancestor junction must not write into its target`, { timeout: TIMEOUT }, async t => {
      const f = await fixture(t);
      const parent = path.join(f.root, 'workspace');
      const { filename, turnId } = await recorded(f, { filename: path.join(parent, 'existing', 'missing', 'deep', 'file.txt') });
      if (action === 'reapply') assert.deepEqual((await f.store.apply(f.id, turnId)).done, ['nested/file.txt']);
      const target = path.join(f.root, 'junction-target');
      const sentinel = await put(path.join(target, 'existing', 'keep.txt'), 'do not touch\n');
      await fs.rename(parent, path.join(f.root, 'parked-workspace'));
      await fs.symlink(target, parent, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(await exists(path.dirname(filename)), false);
      const result = await f.store.apply(f.id, turnId, { action, force: true });
      assert.deepEqual(result.done, []);
      assert.equal(result.failed.length, 1);
      assert.match(result.failed[0].reason, /链接/);
      assert.equal(await exists(path.join(target, 'existing', 'missing')), false, 'atomicWrite must never create the missing linked subtree');
      assert.equal(await fs.readFile(sentinel, 'utf8'), 'do not touch\n');
    });
  }

  test('junction itself is rejected even when its realpath happens to equal the lexical ancestor', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const parent = path.join(f.root, 'self-alias');
    // Path-scoped representation of a link whose resolved spelling matches; lstat must still reject.
    const lstat = fs.lstat, realpath = fs.realpath;
    t.mock.method(fs, 'lstat', async function (filename, ...args) {
      if (same(filename, parent)) return { isSymbolicLink: () => true, isDirectory: () => true };
      return lstat.call(fs, filename, ...args);
    });
    t.mock.method(fs, 'realpath', async function (filename, ...args) {
      if (same(filename, parent)) return parent;
      return realpath.call(fs, filename, ...args);
    });
    await assert.rejects(f.store.safeTarget({ path: path.join(parent, 'missing', 'file.txt') }), { status: 409 });
  });

  for (const method of ['lstat', 'realpath']) {
    for (const code of ['EACCES', 'EIO', 'ENOTDIR']) {
      test(`safeTarget propagates unknown/non-missing ${method} error ${code}`, { timeout: TIMEOUT }, async t => {
        const f = await fixture(t);
        const parent = path.join(f.root, 'workspace');
        await fs.mkdir(parent);
        const original = fs[method];
        t.mock.method(fs, method, async function (filename, ...args) {
          if (same(filename, parent)) throw fault(code, filename);
          return original.call(fs, filename, ...args);
        });
        await assert.rejects(f.store.safeTarget({ path: path.join(parent, 'file.txt') }), { code });
      });
    }
  }

  test('normal before/after, repeated writes, diff, conflict, revert and reapply are unchanged', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    let changes = 0;
    const { filename, recorder, turnId } = await recorded(f, { onChange: () => { changes++; } });
    const known = await recorder.before(filename, { tool: 'write_file', relative: 'nested/file.txt' });
    assert.equal(known.known, true);
    await fs.writeFile(filename, 'final\nkeep\nextra\n');
    await recorder.after(known);
    const list = await f.store.list(f.id);
    assert.equal(changes, 2);
    assert.equal(list.turnCount, 1);
    assert.equal(list.fileCount, 1);
    assert.equal(list.turns[0].files[0].writeCount, 2);
    assert.equal(list.turns[0].added, 2);
    assert.equal(list.turns[0].removed, 1);
    const index = await f.store.load(f.id);
    const entry = index.turns[0].files[0];
    assert.equal((await f.store.readBlob(f.id, entry.before)).toString(), 'before\nkeep\n');
    assert.equal((await f.store.readBlob(f.id, entry.after)).toString(), 'final\nkeep\nextra\n');
    const diff = await f.store.diff(f.id, turnId, filename);
    assert.equal(diff.diffable, true);
    assert.ok(diff.hunks.some(hunk => hunk.lines.some(line => line.t === '+' && line.s === 'final')));
    assert.deepEqual((await f.store.apply(f.id, turnId)).done, ['nested/file.txt']);
    assert.equal(await fs.readFile(filename, 'utf8'), 'before\nkeep\n');
    assert.deepEqual((await f.store.apply(f.id, turnId, { action: 'reapply' })).done, ['nested/file.txt']);
    assert.equal(await fs.readFile(filename, 'utf8'), 'final\nkeep\nextra\n');
    await fs.writeFile(filename, 'user edit\n');
    const conflict = await f.store.apply(f.id, turnId);
    assert.equal(conflict.conflicts.length, 1);
    assert.deepEqual(conflict.done, []);
    assert.equal(await fs.readFile(filename, 'utf8'), 'user edit\n');
    assert.deepEqual((await f.store.apply(f.id, turnId, { force: true })).done, ['nested/file.txt']);
    assert.equal(await fs.readFile(filename, 'utf8'), 'before\nkeep\n');
    assert.deepEqual((await f.store.apply(f.id, turnId, { action: 'reapply' })).done, ['nested/file.txt']);
    assert.equal(await fs.readFile(filename, 'utf8'), 'final\nkeep\nextra\n');
  });

  test('created-file revert deletes it and reapply can recreate ordinary missing parent directories', { timeout: TIMEOUT }, async t => {
    const f = await fixture(t);
    const filename = path.join(f.root, 'workspace', 'missing', 'deep', 'created.txt');
    const recorder = f.store.recorder(f.id, { turnId: 'created' });
    const token = await recorder.before(filename, { tool: 'write_file', relative: 'created.txt' });
    assert.equal(token.before, null);
    await put(filename, 'created\n');
    await recorder.after(token);
    assert.equal((await f.store.list(f.id)).turns[0].files[0].kind, 'created');
    assert.deepEqual((await f.store.apply(f.id, 'created')).done, ['created.txt']);
    assert.equal(await exists(filename), false);
    await fs.rm(path.join(f.root, 'workspace'), { recursive: true, force: true });
    const result = await f.store.apply(f.id, 'created', { action: 'reapply' });
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.done, ['created.txt']);
    assert.equal(await fs.readFile(filename, 'utf8'), 'created\n');
  });
});
