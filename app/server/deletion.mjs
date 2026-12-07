// 2.1.0: bounded asynchronous cleanup with real counters, not a pre-scan of every file.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToLoop, setTimeout as delay } from 'node:timers/promises';

export async function mapLimit(items, limit, action) {
  const values = Array.from(items);
  const results = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await action(values[index], index);
      if ((index & 31) === 31) await yieldToLoop();
    }
  }));
  return results;
}

// One process-wide limit: parallel session cleanup must not multiply filesystem concurrency.
let active = 0;
const waiters = [];
async function limited(action) {
  if (active >= 16) await new Promise(resolve => waiters.push(resolve));
  else active++;
  try { return await action(); }
  finally {
    const next = waiters.shift();
    if (next) next(); else active--;
  }
}

const PROGRESS_INTERVAL = 150;
export class DeletionProgress {
  constructor(onProgress = null, totalSessions = 0) {
    this.onProgress = onProgress;
    this.state = { phase: 'preparing', completedSessions: 0, totalSessions, removedFiles: 0, removedDirectories: 0, scannedSessions: 0 };
    this.lastSent = 0;
    this.timer = null;
    this.closed = false;
    this.emit(true);
  }
  emit(force = false) {
    if (this.closed || !this.onProgress) return;
    const remaining = PROGRESS_INTERVAL - (Date.now() - this.lastSent);
    if (!force && remaining > 0) {
      // One trailing snapshot coalesces BOTH phases and counters, even during a long await.
      if (!this.timer) {
        this.timer = setTimeout(() => { this.timer = null; this.emit(); }, remaining);
        this.timer.unref?.();
      }
      return;
    }
    clearTimeout(this.timer);
    this.timer = null;
    this.lastSent = Date.now();
    // A view/transport callback must never fail an irreversible filesystem operation.
    try { this.onProgress({ ...this.state }); } catch {}
  }
  phase(phase, sessionId) {
    this.state.phase = phase;
    if (sessionId) this.state.sessionId = sessionId; else delete this.state.sessionId;
    this.emit();
  }
  add(field, count = 1) { this.state[field] += count; this.emit(); }
  total(count) { this.state.totalSessions = count; this.emit(true); }
  finishSession() { this.add('completedSessions'); }
  finish() {
    this.state.phase = 'complete';
    delete this.state.sessionId;
    this.emit(true);
    this.close();
  }
  // Also usable by HTTP callers on an error/disconnect, without cancelling disk cleanup.
  close() { this.closed = true; clearTimeout(this.timer); this.timer = null; this.onProgress = null; }
  dispose() { this.close(); }
}

function changedPath(filename) {
  return Object.assign(new Error(`Deletion refused: path identity or link ancestry changed: ${filename}`), {
    code: 'ESTALE', path: filename, syscall: 'lstat',
  });
}
function sameIdentity(a, b) {
  // bigint inodes avoid rounding large Windows file IDs. Directory mtime/ctime change
  // during our own cleanup, so they must NOT be used as identity checks.
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
    && a.isDirectory() === b.isDirectory() && a.isSymbolicLink() === b.isSymbolicLink();
}
function canonical(filename) {
  const resolved = path.normalize(filename);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// These helpers run INSIDE a limited() slot. In particular, a check done before
// joining the global IO queue is insufficient: the path can be replaced while queued.
async function verifyDirectory(node, checkReal = true) {
  const stat = await fs.lstat(node.filename, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory() || !sameIdentity(stat, node.stat)) throw changedPath(node.filename);
  if (checkReal && canonical(await fs.realpath(node.filename)) !== node.real) throw changedPath(node.filename);
}
async function verifyAncestors(parent) {
  const chain = [];
  for (let node = parent; node; node = node.parent) chain.push(node);
  // Check top-down: never first lstat a child through a known replaced ancestor.
  for (let index = chain.length - 1; index >= 0; index--) await verifyDirectory(chain[index], false);
  // With every component still the same non-link directory, checking the deepest
  // realpath also checks the canonical ancestry, without depth-squared realpath IO.
  if (parent && canonical(await fs.realpath(parent.filename)) !== parent.real) throw changedPath(parent.filename);
}
async function verifyNode(node) {
  await verifyAncestors(node.parent);
  if (node.real !== null) await verifyDirectory(node);
  else {
    const stat = await fs.lstat(node.filename, { bigint: true });
    if (!sameIdentity(stat, node.stat)) throw changedPath(node.filename);
  }
}
async function snapshot(filename, parent, directoryRequired = false) {
  await verifyAncestors(parent);
  const stat = await fs.lstat(filename, { bigint: true });
  const directory = stat.isDirectory() && !stat.isSymbolicLink();
  if (directoryRequired && !directory) throw changedPath(filename);
  const real = directory ? canonical(await fs.realpath(filename)) : null;
  // Catch a replacement during realpath as well as replacements after this snapshot.
  if (directory && !sameIdentity(stat, await fs.lstat(filename, { bigint: true }))) throw changedPath(filename);
  return { filename, parent, stat, real };
}
async function prepareRoot(filename) {
  filename = path.resolve(filename);
  const parents = [];
  for (let current = path.dirname(filename); ; current = path.dirname(current)) {
    parents.push(current);
    if (path.dirname(current) === current) break;
  }
  let parent = null;
  for (let index = parents.length - 1; index >= 0; index--) {
    parent = await limited(() => snapshot(parents[index], parent, true));
  }
  return limited(() => snapshot(filename, parent));
}

async function retryRemoval(action, node, directory = false) {
  for (let attempt = 0; ; attempt++) {
    try {
      await limited(async () => { await verifyNode(node); await action(); });
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE'].includes(error.code) || attempt >= 3) throw error;
      // Never chmod a link (chmod follows its target). Recheck inside the new IO slot
      // before clearing a Windows read-only file attribute on a retry.
      if (!directory && !node.stat.isSymbolicLink() && process.platform === 'win32' && error.code === 'EPERM') {
        await limited(async () => {
          await verifyNode(node);
          await fs.chmod(node.filename, 0o600).catch(() => {});
        });
      }
      await delay(100 * (attempt + 1));
    }
  }
}
async function removeLeaf(node, progress) {
  const removed = await retryRemoval(async () => {
    try { await fs.unlink(node.filename); }
    catch (error) {
      // Windows directory symlinks/junctions can require rmdir. This removes only
      // the link itself, NEVER recursive rm or traversal/chmod of the linked target.
      if (process.platform !== 'win32' || !node.stat.isSymbolicLink() || !['EISDIR', 'EPERM'].includes(error.code)) throw error;
      await verifyNode(node);
      await fs.rmdir(node.filename);
    }
  }, node);
  if (removed) progress?.add('removedFiles');
  return removed;
}

export async function removeFile(filename, progress) {
  let node;
  try { node = await prepareRoot(filename); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (node.real !== null) throw changedPath(node.filename); // only leaves, not arbitrary directories
  return removeLeaf(node, progress);
}

/**
 * Iterative postorder DFS: one open Dir/snapshot per depth and one shared <=64 leaf
 * batch, not arrays of whole directories or of all tree levels. opendir's internal
 * buffer is also fixed at 64; no recursive JS call stack or pre-scan for counting.
 * Dirent is NOT an authority: lstat each entry anew, then revalidate its saved
 * identity, real directory paths and ALL ancestors inside the IO slot before
 * opening/removing it (and on retries). Existing symlinks/junctions are leaves.
 *
 * This fails closed on observed changes, including replacements while queued.
 * Node has no portable handle-relative opendir/unlink/rmdir: a hostile replacement
 * between the last check and the syscall is still a TOCTOU race, not a guarantee
 * against an attacker continuously mutating the filesystem.
 * Failures do not stop siblings; throw the first error so the caller keeps its journal.
 */
export async function removeTree(root, progress) {
  let node;
  try { node = await prepareRoot(root); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (node.real === null) { await removeLeaf(node, progress); return; }
  const stack = [{ node, dir: null }];
  let files = [];
  let firstError;
  const capture = error => { if (error.code !== 'ENOENT') firstError ??= error; };
  const flush = async () => {
    const batch = files;
    files = [];
    await mapLimit(batch, 8, leaf => removeLeaf(leaf, progress).catch(capture));
  };
  const close = async frame => {
    if (!frame.dir) return;
    const dir = frame.dir;
    frame.dir = null;
    try { await limited(() => dir.close()); }
    catch (error) { if (error.code !== 'ERR_DIR_CLOSED') capture(error); }
  };
  try {
    while (stack.length) {
      const frame = stack.at(-1);
      if (!frame.dir) {
        try {
          await limited(async () => {
            await verifyNode(frame.node);
            frame.dir = await fs.opendir(frame.node.filename, { bufferSize: 64 });
            // If opendir itself awaited while the path was replaced, do not use it.
            await verifyNode(frame.node);
          });
        } catch (error) {
          capture(error);
          await close(frame);
          stack.pop();
          continue;
        }
      }
      let entry;
      try { entry = await limited(() => frame.dir.read()); }
      catch (error) {
        capture(error);
        await flush();
        await close(frame);
        stack.pop();
        continue;
      }
      if (!entry) {
        await flush();
        await close(frame);
        try {
          if (await retryRemoval(() => fs.rmdir(frame.node.filename), frame.node, true)) progress?.add('removedDirectories');
        } catch (error) { capture(error); }
        stack.pop();
        await yieldToLoop();
        continue;
      }
      let child;
      try { child = await limited(() => snapshot(path.join(frame.node.filename, entry.name), frame.node)); }
      catch (error) { capture(error); continue; }
      if (child.real !== null) {
        // Flush before descending: no unread batch retained at each ancestor depth.
        await flush();
        stack.push({ node: child, dir: null });
      } else {
        files.push(child);
        if (files.length === 64) { await flush(); await yieldToLoop(); }
      }
    }
  } finally {
    // Also close every retained handle if an unexpected callback/runtime error escapes.
    for (let index = stack.length - 1; index >= 0; index--) await close(stack[index]);
  }
  if (firstError) throw firstError;
}
