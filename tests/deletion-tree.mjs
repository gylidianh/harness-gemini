// Run from the repository root: node --test tests/deletion-tree.mjs
// Every real path and fault injection is confined to a fresh OS mkdtemp fixture.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { DeletionProgress, mapLimit, removeFile, removeTree } from '../app/server/deletion.mjs';

const TIMEOUT = 180_000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function same(a, b) { return key(a) === key(b); }
function key(value) {
  const filename = path.resolve(String(value));
  return process.platform === 'win32' ? filename.toLowerCase() : filename;
}
function inside(filename, directory) { return same(filename, directory) || key(filename).startsWith(`${key(directory)}${path.sep}`); }
function fault(code, filename) { return Object.assign(new Error(`Injected ${code}: ${filename}`), { code, path: filename }); }
async function exists(filename) {
  try { await fs.lstat(filename); return true; }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
}
async function put(filename, text = 'fixture') { await fs.mkdir(path.dirname(filename), { recursive: true }); await fs.writeFile(filename, text); }
async function junction(target, filename) { await fs.symlink(target, filename, process.platform === 'win32' ? 'junction' : 'dir'); }
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'hg-deletion-tree-test-'));
  t.after(async () => {
    // Restore path-scoped mocks BEFORE cleanup, including after failed assertions.
    t.mock.restoreAll();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return root;
}
function counts(progress, files, directories) {
  assert.equal(progress.state.removedFiles, files, 'count only successful leaf removals, including links');
  assert.equal(progress.state.removedDirectories, directories, 'count only successful real directory removals');
}
// Give these tiny race fixtures a deterministic enumeration order, without changing
// the filesystem's paths/stats or using recursive rm in the implementation under test.
function orderedDirectory(t, target, names, onEnd = null) {
  const original = fs.opendir;
  t.mock.method(fs, 'opendir', async function (filename, options) {
    const dir = await original.call(fs, filename, options);
    if (!same(filename, target)) return dir;
    let index = 0;
    return {
      async read() {
        if (index < names.length) return { name: names[index++] };
        if (onEnd) { const callback = onEnd; onEnd = null; await callback(); }
        return null;
      },
      close: () => dir.close(),
    };
  });
}

describe('bounded deletion tree and progress', { concurrency: false }, () => {
  test('wide directories stream <=64 pending leaves, use finite file concurrency and postorder rmdir', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const tree = path.join(root, 'tree');
    const nested = path.join(tree, 'nested', 'deeper');
    await fs.mkdir(nested, { recursive: true });
    const width = 513;
    await mapLimit(Array.from({ length: width }, (_, i) => path.join(tree, `file-${i}.txt`)), 8, filename => fs.writeFile(filename, 'wide'));
    await fs.writeFile(path.join(nested, 'leaf.txt'), 'deep');
    let pending = 0, maxPending = 0, active = 0, maxActive = 0, open = 0, maxOpen = 0;
    const removals = [];
    const opendir = fs.opendir, unlink = fs.unlink, rmdir = fs.rmdir, readdir = fs.readdir;
    t.mock.method(fs, 'readdir', async function (filename, ...args) {
      assert.equal(inside(filename, tree), false, 'never materialize the whole directory with readdir');
      return readdir.call(fs, filename, ...args);
    });
    t.mock.method(fs, 'opendir', async function (filename, options) {
      const dir = await opendir.call(fs, filename, options);
      if (!inside(filename, tree)) return dir;
      assert.equal(options.bufferSize, 64);
      maxOpen = Math.max(maxOpen, ++open);
      return {
        async read() {
          const entry = await dir.read();
          if (entry?.isFile()) maxPending = Math.max(maxPending, ++pending);
          return entry;
        },
        async close() { try { await dir.close(); } finally { open--; } },
      };
    });
    t.mock.method(fs, 'unlink', async function (filename, ...args) {
      if (!inside(filename, tree)) return unlink.call(fs, filename, ...args);
      maxActive = Math.max(maxActive, ++active);
      try { await pause(2); await unlink.call(fs, filename, ...args); pending--; }
      finally { active--; }
    });
    t.mock.method(fs, 'rmdir', async function (filename, ...args) {
      const result = await rmdir.call(fs, filename, ...args);
      if (inside(filename, tree)) removals.push(filename);
      return result;
    });
    const progress = new DeletionProgress();
    await removeTree(tree, progress);
    assert.equal(await exists(tree), false);
    counts(progress, width + 1, 3);
    assert.equal(pending, 0);
    assert.equal(maxPending, 64, 'one bounded shared leaf batch, not one batch retained per depth');
    assert.ok(maxActive > 1 && maxActive <= 8, `finite concurrent unlink batch: ${maxActive}`);
    assert.equal(open, 0, 'all directory handles close');
    assert.equal(maxOpen, 3);
    assert.deepEqual(removals, [nested, path.dirname(nested), tree], 'iterative postorder');
  });

  test('256-deep real mkdtemp tree uses a depth stack and closes all handles', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const tree = path.join(root, 'tree');
    let directory = tree;
    await fs.mkdir(directory);
    const depth = 256;
    for (let index = 0; index < depth; index++) { directory = path.join(directory, 'd'); await fs.mkdir(directory); }
    await fs.writeFile(path.join(directory, 'bottom.txt'), 'bottom');
    const original = fs.opendir;
    let open = 0, maxOpen = 0;
    t.mock.method(fs, 'opendir', async function (filename, options) {
      const dir = await original.call(fs, filename, options);
      if (!inside(filename, tree)) return dir;
      maxOpen = Math.max(maxOpen, ++open);
      return { read: () => dir.read(), async close() { try { await dir.close(); } finally { open--; } } };
    });
    const progress = new DeletionProgress();
    await removeTree(tree, progress);
    counts(progress, 1, depth + 1);
    assert.equal(await exists(tree), false);
    assert.equal(maxOpen, depth + 1);
    assert.equal(open, 0);
  });

  test('static junctions are leaves (including a root junction); Windows rmdir fallback preserves target', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const tree = path.join(root, 'tree');
    const target = path.join(root, 'target');
    const sentinel = path.join(target, 'keep.txt');
    await put(sentinel, 'must survive');
    await put(path.join(tree, 'normal.txt'));
    await fs.mkdir(path.join(tree, 'empty'));
    const link = path.join(tree, 'junction');
    const rootLink = path.join(root, 'root-junction');
    await junction(target, link);
    await junction(target, rootLink);
    let fallbacks = 0;
    const unlink = fs.unlink, rmdir = fs.rmdir, chmod = fs.chmod;
    t.mock.method(fs, 'unlink', async function (filename, ...args) {
      if (process.platform === 'win32' && same(filename, link)) throw fault('EISDIR', filename);
      return unlink.call(fs, filename, ...args);
    });
    t.mock.method(fs, 'rmdir', async function (filename, ...args) {
      assert.equal(inside(filename, target), false, 'never remove junction target directories');
      if (same(filename, link)) fallbacks++;
      return rmdir.call(fs, filename, ...args);
    });
    t.mock.method(fs, 'chmod', async function (filename, ...args) {
      assert.equal(same(filename, link) || same(filename, rootLink) || inside(filename, target), false, 'never chmod a link/target');
      return chmod.call(fs, filename, ...args);
    });
    const progress = new DeletionProgress();
    await removeTree(tree, progress);
    await removeTree(rootLink, progress);
    counts(progress, 3, 2);
    assert.equal(await exists(link), false);
    assert.equal(await exists(rootLink), false);
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'must survive');
    assert.equal(fallbacks, process.platform === 'win32' ? 1 : 0);
  });

  test('linked ancestors are refused for removeTree and removeFile, but the link itself may be removed', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const target = path.join(root, 'target');
    await put(path.join(target, 'child', 'keep.txt'), 'nested target');
    await put(path.join(target, 'keep.txt'), 'file target');
    const parentLink = path.join(root, 'parent-link');
    await junction(target, parentLink);
    const progress = new DeletionProgress();
    await assert.rejects(removeTree(path.join(parentLink, 'child'), progress), { code: 'ESTALE' });
    await assert.rejects(removeFile(path.join(parentLink, 'keep.txt'), progress), { code: 'ESTALE' });
    counts(progress, 0, 0);
    await removeTree(parentLink, progress);
    counts(progress, 1, 0);
    assert.equal(await fs.readFile(path.join(target, 'child', 'keep.txt'), 'utf8'), 'nested target');
    assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'file target');
  });

  for (const replacement of ['junction', 'directory']) {
    test(`directory replaced with ${replacement} after snapshot/before descent fails closed; siblings and retry still work`, { timeout: TIMEOUT }, async t => {
      const root = await fixture(t);
      const tree = path.join(root, 'tree');
      const victim = path.join(tree, 'victim');
      const parked = path.join(root, 'parked');
      const target = path.join(root, 'target');
      const queuedFile = path.join(tree, 'queued.txt');
      await put(queuedFile);
      await put(path.join(victim, 'keep.txt'), 'old identity');
      await put(path.join(tree, 'sibling', 'delete.txt'));
      await put(path.join(target, 'keep.txt'), 'external identity');
      orderedDirectory(t, tree, ['queued.txt', 'victim', 'sibling']);
      const unlink = fs.unlink, opendir = fs.opendir;
      let replaced = false, enteredVictim = false;
      t.mock.method(fs, 'unlink', async function (filename, ...args) {
        if (same(filename, queuedFile) && !replaced) {
          replaced = true;
          // The child snapshot is already queued behind the bounded leaf flush.
          await fs.rename(victim, parked);
          if (replacement === 'junction') await junction(target, victim);
          else await put(path.join(victim, 'keep.txt'), 'new identity');
        }
        return unlink.call(fs, filename, ...args);
      });
      t.mock.method(fs, 'opendir', async function (filename, ...args) {
        if (same(filename, victim)) enteredVictim = true;
        return opendir.call(fs, filename, ...args);
      });
      const progress = new DeletionProgress();
      await assert.rejects(removeTree(tree, progress), error => error.code === 'ESTALE' && same(error.path, victim));
      assert.equal(replaced, true);
      assert.equal(enteredVictim, false, 'do not enter a replaced directory even when its type stays directory');
      assert.equal(await exists(path.join(tree, 'sibling')), false, 'continue siblings after directory failure');
      counts(progress, 2, 1);
      assert.equal(await fs.readFile(path.join(parked, 'keep.txt'), 'utf8'), 'old identity');
      assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'external identity');
      if (replacement === 'directory') assert.equal(await fs.readFile(path.join(victim, 'keep.txt'), 'utf8'), 'new identity');
      t.mock.restoreAll();
      // A journal retry can take a fresh snapshot; the first attempt never touched
      // the newly substituted content. The static junction retry only unlinks it.
      await removeTree(tree, progress);
      counts(progress, 3, replacement === 'junction' ? 2 : 3);
      assert.equal(await exists(tree), false);
      assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'external identity');
    });
  }

  test('stale Dirent directory classification is ignored: a junction substituted during read is a fresh leaf', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const tree = path.join(root, 'tree');
    const victim = path.join(tree, 'victim');
    const target = path.join(root, 'target');
    await put(path.join(victim, 'old.txt'), 'old');
    await put(path.join(target, 'keep.txt'), 'protected');
    const original = fs.opendir;
    let swapped = false, enteredVictim = false;
    t.mock.method(fs, 'opendir', async function (filename, options) {
      if (same(filename, victim)) enteredVictim = true;
      const dir = await original.call(fs, filename, options);
      if (!same(filename, tree)) return dir;
      return {
        async read() {
          const entry = await dir.read();
          if (entry?.name === 'victim' && !swapped) {
            assert.equal(entry.isDirectory(), true, 'the Dirent really is stale');
            swapped = true;
            await fs.rename(victim, path.join(root, 'parked'));
            await junction(target, victim);
          }
          return entry;
        },
        close: () => dir.close(),
      };
    });
    const progress = new DeletionProgress();
    await removeTree(tree, progress);
    counts(progress, 1, 1);
    assert.equal(swapped, true);
    assert.equal(enteredVictim, false);
    assert.equal(await exists(tree), false);
    assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'protected');
    assert.equal(await fs.readFile(path.join(root, 'parked', 'old.txt'), 'utf8'), 'old');
  });

  test('directory identity is checked again before rmdir after enumeration/close', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const tree = path.join(root, 'tree');
    const victim = path.join(tree, 'victim');
    await fs.mkdir(victim, { recursive: true });
    await put(path.join(tree, 'sibling', 'delete.txt'));
    orderedDirectory(t, tree, ['victim', 'sibling']);
    const opendir = fs.opendir, rmdir = fs.rmdir;
    let swapped = false, attemptedVictim = false;
    t.mock.method(fs, 'opendir', async function (filename, options) {
      const dir = await opendir.call(fs, filename, options);
      if (!same(filename, victim)) return dir;
      return {
        read: () => dir.read(),
        async close() {
          await dir.close();
          swapped = true;
          await fs.rename(victim, path.join(root, 'parked'));
          await fs.mkdir(victim); // same realpath/type, different identity
        },
      };
    });
    t.mock.method(fs, 'rmdir', async function (filename, ...args) {
      if (same(filename, victim)) attemptedVictim = true;
      return rmdir.call(fs, filename, ...args);
    });
    const progress = new DeletionProgress();
    await assert.rejects(removeTree(tree, progress), error => error.code === 'ESTALE' && same(error.path, victim));
    assert.equal(swapped, true);
    assert.equal(attemptedVictim, false, 'never rmdir the newly substituted empty directory');
    assert.equal(await exists(victim), true);
    assert.equal(await exists(path.join(tree, 'sibling')), false);
    counts(progress, 1, 1);
  });

  test('parent becomes a junction after queued leaf snapshots: no target file operations, first error preserved, siblings continue', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const tree = path.join(root, 'tree');
    const victim = path.join(tree, 'victim');
    const parked = path.join(root, 'parked');
    const target = path.join(root, 'target');
    for (const name of ['a.txt', 'b.txt']) {
      await put(path.join(victim, name), 'old');
      await put(path.join(target, name), 'protected');
    }
    await put(path.join(tree, 'sibling', 'delete.txt'));
    orderedDirectory(t, tree, ['victim', 'sibling']);
    orderedDirectory(t, victim, ['a.txt', 'b.txt'], async () => {
      await fs.rename(victim, parked);
      await junction(target, victim);
    });
    const original = fs.unlink;
    let attemptedVictimFiles = 0;
    t.mock.method(fs, 'unlink', async function (filename, ...args) {
      if (inside(filename, victim)) attemptedVictimFiles++;
      return original.call(fs, filename, ...args);
    });
    const progress = new DeletionProgress();
    await assert.rejects(removeTree(tree, progress), error => error.code === 'ESTALE' && same(error.path, victim));
    assert.equal(attemptedVictimFiles, 0, 'check ancestry before invoking unlink');
    counts(progress, 1, 1);
    assert.equal(await exists(path.join(tree, 'sibling')), false);
    for (const name of ['a.txt', 'b.txt']) {
      assert.equal(await fs.readFile(path.join(target, name), 'utf8'), 'protected');
      assert.equal(await fs.readFile(path.join(parked, name), 'utf8'), 'old');
    }
  });

  test('global IO queue is capped at 16 and rechecks a replaced queued leaf after acquiring its slot', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const files = Array.from({ length: 24 }, (_, index) => path.join(root, `file-${index}.txt`));
    await mapLimit(files, 8, filename => fs.writeFile(filename, 'original'));
    const initialSnapshots = new Set(), entered = new Set();
    const lstat = fs.lstat, unlink = fs.unlink;
    let active = 0, maxActive = 0, release;
    const gate = new Promise(resolve => { release = resolve; });
    t.mock.method(fs, 'lstat', async function (filename, ...args) {
      const stat = await lstat.call(fs, filename, ...args);
      if (files.some(file => same(file, filename))) initialSnapshots.add(key(filename));
      return stat;
    });
    t.mock.method(fs, 'unlink', async function (filename, ...args) {
      if (!files.some(file => same(file, filename))) return unlink.call(fs, filename, ...args);
      entered.add(key(filename));
      maxActive = Math.max(maxActive, ++active);
      try { await gate; return await unlink.call(fs, filename, ...args); }
      finally { active--; }
    });
    const progress = new DeletionProgress();
    const operation = mapLimit(files, 24, filename => removeFile(filename, progress).then(() => null, error => error));
    let victim, results;
    try {
      for (let index = 0; index < 2000 && entered.size < 16; index++) await pause(5);
      assert.equal(entered.size, 16);
      // All initial snapshots have reached the queue; choose one not yet executing.
      victim = files.find(filename => initialSnapshots.has(key(filename)) && !entered.has(key(filename)));
      assert.ok(victim, 'a snapshotted leaf is waiting for a global IO slot');
      await fs.rename(victim, path.join(root, 'parked.txt'));
      await fs.writeFile(victim, 'replacement must survive');
    } finally { release(); results = await operation; }
    const errors = results.filter(Boolean);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'ESTALE');
    assert.ok(same(errors[0].path, victim));
    assert.equal(entered.has(key(victim)), false, 'no unlink called for the replacement');
    assert.equal(maxActive, 16, 'parallel callers share the same process-wide IO limit');
    counts(progress, 23, 0);
    assert.equal(await fs.readFile(victim, 'utf8'), 'replacement must survive');
    assert.equal(await fs.readFile(path.join(root, 'parked.txt'), 'utf8'), 'original');
  });

  test('permanent leaf failure counts only successes, preserves first error, and retries do not double count', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const tree = path.join(root, 'tree');
    const blocked = path.join(tree, 'blocked.txt');
    await put(blocked);
    await put(path.join(tree, 'ok.txt'));
    await put(path.join(tree, 'sibling', 'ok.txt'));
    const original = fs.unlink;
    const first = fault('EIO', blocked);
    t.mock.method(fs, 'unlink', async function (filename, ...args) {
      if (same(filename, blocked)) throw first;
      return original.call(fs, filename, ...args);
    });
    const progress = new DeletionProgress();
    await assert.rejects(removeTree(tree, progress), error => error === first);
    counts(progress, 2, 1);
    assert.equal(await exists(blocked), true);
    t.mock.restoreAll();
    await removeTree(tree, progress);
    counts(progress, 3, 2);
    await removeTree(tree, progress);
    assert.equal(await removeFile(blocked, progress), false);
    counts(progress, 3, 2);
  });

  test('removal retry revalidates parent identity rather than chmod/unlink through a substituted junction', { timeout: TIMEOUT }, async t => {
    const root = await fixture(t);
    const parent = path.join(root, 'parent');
    const filename = path.join(parent, 'leaf.txt');
    const target = path.join(root, 'target');
    await put(filename, 'old');
    await put(path.join(target, 'leaf.txt'), 'protected');
    const original = fs.unlink;
    let attempts = 0;
    t.mock.method(fs, 'unlink', async function (candidate, ...args) {
      if (same(candidate, filename)) {
        attempts++;
        await fs.rename(parent, path.join(root, 'parked'));
        await junction(target, parent);
        throw fault('EPERM', candidate);
      }
      return original.call(fs, candidate, ...args);
    });
    const progress = new DeletionProgress();
    await assert.rejects(removeFile(filename, progress), { code: 'ESTALE' });
    assert.equal(attempts, 1);
    counts(progress, 0, 0);
    assert.equal(await fs.readFile(path.join(target, 'leaf.txt'), 'utf8'), 'protected');
  });

  test('phase bursts and counters share one 150ms trailing timer, totals/final force, finish disposes late events', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
    const events = [];
    const progress = new DeletionProgress(state => events.push({ at: Date.now(), ...state }), 1);
    assert.equal(events.length, 1, 'initial forced snapshot');
    for (let index = 0; index < 100; index++) { progress.phase(`phase-${index}`, `session-${index}`); progress.add('removedFiles'); }
    assert.equal(events.length, 1, 'phase changes do not bypass throttling');
    t.mock.timers.tick(149);
    assert.equal(events.length, 1);
    t.mock.timers.tick(1);
    assert.equal(events.length, 2);
    assert.equal(events.at(-1).phase, 'phase-99');
    assert.equal(events.at(-1).sessionId, 'session-99');
    assert.equal(events.at(-1).removedFiles, 100);
    progress.phase('long-await');
    t.mock.timers.tick(150);
    assert.equal(events.at(-1).phase, 'long-await', 'phase visible without another mutation after a long await');
    assert.equal(events.at(-1).sessionId, undefined);
    for (let index = 1; index < events.length; index++) assert.ok(events[index].at - events[index - 1].at >= 150);
    progress.phase('coalesced');
    t.mock.timers.tick(5);
    progress.total(2);
    assert.equal(events.at(-1).totalSessions, 2, 'total forces a snapshot and cancels old trailing timer');
    const afterTotal = events.length;
    t.mock.timers.tick(145);
    assert.equal(events.length, afterTotal);
    progress.add('removedDirectories');
    progress.finishSession();
    progress.finish();
    assert.equal(events.at(-1).phase, 'complete');
    assert.equal(events.at(-1).completedSessions, 1);
    assert.equal(events.at(-1).removedDirectories, 1);
    assert.equal(progress.timer, null);
    const finished = events.length;
    progress.phase('too-late'); progress.add('removedFiles'); progress.total(9); progress.finish();
    t.mock.timers.tick(1000);
    assert.equal(events.length, finished, 'no progress after terminal event');
    progress.dispose();
  });

  test('close/dispose cancels pending error/disconnect progress, and callback errors never fail cleanup', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
    for (const method of ['close', 'dispose']) {
      const events = [];
      const progress = new DeletionProgress(state => events.push(state));
      progress.phase('waiting');
      progress[method]();
      t.mock.timers.tick(1000);
      assert.equal(events.length, 1);
      assert.equal(progress.timer, null);
    }
    const progress = new DeletionProgress(() => { throw new Error('transport failed'); });
    progress.phase('waiting'); progress.add('removedFiles');
    t.mock.timers.tick(150);
    assert.doesNotThrow(() => progress.finish());
  });
});
