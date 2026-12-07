// Additional lifecycle regressions; no user data or model endpoints are used.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { startServer } from '../app/server/index.mjs';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function exists(p) { return fs.lstat(p).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; }); }
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'hg-delete-concurrency-'));
  const options = { port: 0, dataDir: path.join(root, 'data'), defaultWorkspace: path.join(root, 'work'), seedExternalSkills: false,
    externalSkillsDir: path.join(root, 'skills'), distDir: new URL('../app/dist', import.meta.url).pathname.replace(/^\/(\w:)/, '$1') };
  const f = { root, options };
  f.start = async () => { f.server = await startServer(options); f.store = f.server.app.locals.harness.store; f.base = `http://127.0.0.1:${f.server.address().port}`; };
  await f.start();
  t.after(async () => { t.mock.restoreAll(); await f.server.stop(); await fs.rm(root, { recursive: true, force: true }); });
  f.seed = async () => {
    const s = await f.store.createSession('temporary test');
    s.messages = [{ id: 'a1', role: 'assistant', status: 'done', text: 'answer', artifacts: [] }];
    await f.store.saveSession(s);
    await fs.writeFile(path.join(s.workspace, 'file.txt'), 'fixture');
    return s;
  };
  return f;
}
for (const mode of ['single', 'bulk', 'flush']) {
  test(`overlapping ${mode} waits for the entire bulk final journal`, async t => {
    const f = await fixture(t); const s = await f.seed(); const entered = deferred(), release = deferred();
    const original = f.store.finishDeletion.bind(f.store); let held = false;
    t.mock.method(f.store, 'finishDeletion', async job => { if (!held) { held = true; entered.resolve(); await release.promise; } return original(job); });
    const first = f.store.deleteAllSessions();
    try {
      await entered.promise;
      assert.equal(f.store.deletionQueues.has(s.id), true);
      let finished = false;
      const second = (mode === 'single' ? f.store.deleteSession(s.id) : mode === 'bulk' ? f.store.deleteAllSessions() : f.store.flush()).then(x => { finished = true; return x; });
      await delay(30); assert.equal(finished, false);
      release.resolve(); assert.equal((await first).cleanupComplete, true);
      const result = await second;
      if (mode !== 'flush') assert.equal(result.cleanupComplete, true);
    } finally { release.resolve(); await first; }
  });
}
test('fork commit precedes parent deletion and protects its shared image', async t => {
  const f = await fixture(t); const s = await f.seed(); const image = `${'a'.repeat(36)}.png`;
  s.messages[0].artifacts = [{ url: `/api/artifacts/${image}` }]; await f.store.saveSession(s);
  await fs.writeFile(path.join(f.store.artifactDir, image), 'image');
  const entered = deferred(), release = deferred(); const copy = f.store.copyForkAttachments.bind(f.store);
  t.mock.method(f.store, 'copyForkAttachments', async (...args) => { entered.resolve(); await release.promise; return copy(...args); });
  const fork = f.store.forkSession(s.id, { messageId: 'a1' });
  try {
    await entered.promise; let deleted = false;
    const deletion = f.store.deleteSession(s.id).then(r => { deleted = true; return r; });
    await delay(30); assert.equal(deleted, false); release.resolve();
    const child = await fork; assert.equal((await deletion).cleanupComplete, true);
    assert.equal(await exists(f.store.sessionFile(child.id)), true);
    assert.equal(await exists(path.join(f.store.artifactDir, image)), true);
  } finally { release.resolve(); await fork; }
});
test('includePinned false uses current metadata, not stale session summaries', async t => {
  const f = await fixture(t); const s = await f.seed(); const summaries = await f.store.listSessions();
  await f.store.updateSessionFlags(s.id, { pinned: true });
  const result = await f.store.deleteAllSessions({ summaries, includePinned: false });
  assert.deepEqual(result.deletedIds, []); assert.deepEqual(result.skippedPinnedIds, [s.id]);
  assert.equal(await exists(f.store.sessionFile(s.id)), true);
});
test('malformed cleanup journal fails closed with 422 and preserves primary content', async t => {
  const f = await fixture(t); const s = await f.seed(); await fs.mkdir(path.dirname(f.store.cleanupFile(s.id)), { recursive: true });
  await fs.writeFile(f.store.cleanupFile(s.id), '{broken');
  const response = await fetch(`${f.base}/api/sessions/${s.id}`, { method: 'DELETE' }); assert.equal(response.status, 422);
  assert.equal(await exists(f.store.sessionFile(s.id)), true); assert.equal(await exists(path.join(s.workspace, 'file.txt')), true);
});
for (const retryMode of ['single', 'bulk']) {
  test(`permanent workspace failure retains journal and supports ${retryMode} retry after restart`, async t => {
    const f = await fixture(t); const s = await f.seed(); const target = path.join(s.workspace, 'file.txt');
    const unlink = fs.unlink;
    const mock = t.mock.method(fs, 'unlink', async (p, ...args) => {
      if (path.resolve(p).toLowerCase() === target.toLowerCase()) throw Object.assign(new Error('injected busy file'), { code: 'EBUSY' });
      return unlink(p, ...args);
    });
    const result = await f.store.deleteSession(s.id); assert.equal(result.recordDeleted, true); assert.equal(result.partial, true);
    assert.equal((await f.store.readCleanup(s.id)).complete, false); mock.mock.restore();
    await f.server.stop(); await f.start();
    const retry = retryMode === 'single' ? await f.store.deleteSession(s.id) : await f.store.deleteAllSessions();
    assert.equal(retry.cleanupComplete, true); assert.equal(await exists(s.workspace), false);
    assert.equal((await f.store.readCleanup(s.id)).complete, true);
  });
}
test('message start is blocked during deletion, and stale workspace requests cannot resurrect it', async t => {
  const f = await fixture(t); const s = await f.seed(); const entered = deferred(), release = deferred();
  const finish = f.store.finishDeletion.bind(f.store);
  t.mock.method(f.store, 'finishDeletion', async job => { entered.resolve(); await release.promise; return finish(job); });
  const deletion = fetch(`${f.base}/api/sessions/${s.id}`, { method: 'DELETE' });
  try {
    await entered.promise;
    const response = await fetch(`${f.base}/api/sessions/${s.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'must not call a model' }) });
    assert.equal(response.status, 409);
    release.resolve(); assert.equal((await (await deletion).json()).cleanupComplete, true);
    await assert.rejects(f.store.ensureSessionWorkspace(s), e => e.status === 409);
    await assert.rejects(f.store.workspaceFor(s.id)); assert.equal(await exists(s.workspace), false);
  } finally { release.resolve(); await deletion; }
});
