// Node >=22. Run: node tests/session-deletion-e2e.mjs
// APP_ROOT is the application root containing server/index.mjs + dist/index.html
// (default ../src; it may also be an isolated, extracted REAL app.asar).
// REPORT_DIR selects a persistent evidence directory; CHROMIUM_PATH selects Edge/Chrome.
// No preview HTML, mocked App/API/busy state, user settings, installation or model is used.
// The only injection is an awaited delay before REAL fs.unlink calls INSIDE mkdtemp.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const startedAt = new Date();
const started = performance.now();
const appRoot = path.resolve(process.env.APP_ROOT || fileURLToPath(new URL('../app/', import.meta.url)));
const reportBase = path.resolve(process.env.REPORT_DIR || path.join(process.cwd(), 'session-deletion-e2e-report'));
const reportDir = path.join(reportBase, `run-${startedAt.toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
const browserPath = [process.env.CHROMIUM_PATH,
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
].find(p => p && existsSync(p));
const DELAY_MS = 70;
const OP_TIMEOUT_MS = 90_000;
const report = {
  schemaVersion: 1, test: 'full-App session deletion through native CDP input',
  startedAt: startedAt.toISOString(), appRoot, reportDir, node: process.version,
  browserPath, status: 'running', isolation: {}, provenance: {}, assertions: [],
  operations: [], sse: [], network: [], screenshots: [], uncaughtErrors: [],
  pageErrors: [], consoleErrors: [], blockedExternalRequests: [], cleanup: {},
  injection: { method: 'fs.promises.unlink', delayMs: DELAY_MS, scope: 'only the fresh fixture root; original unlink is awaited; no errors or results injected', calls: 0 },
};
let fixtureRoot, server, proc, exited, ws, send, exec, origin;
let originalUnlink, failure, observerTrace;
const savedEnv = new Map();
const fixtureSessions = [];
let activeOperation = null;
const relative = filename => fixtureRoot && within(filename, fixtureRoot) ? path.relative(fixtureRoot, filename) : filename;
const normalize = value => {
  const absolute = path.resolve(String(value));
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};
function within(filename, root) {
  const candidate = normalize(filename), directory = normalize(root);
  return candidate === directory || candidate.startsWith(directory + path.sep);
}
function sha256(data) { return createHash('sha256').update(data).digest('hex'); }
function elapsed() { return Math.round((performance.now() - started) * 100) / 100; }
async function exists(filename) {
  try { await fs.lstat(filename); return true; }
  catch (e) { if (['ENOENT', 'ENOTDIR'].includes(e.code)) return false; throw e; }
}
async function until(check, message, timeout = 20_000) {
  const deadline = performance.now() + timeout;
  let lastError;
  while (performance.now() < deadline) {
    try { const value = await check(); if (value) return value; }
    catch (e) { lastError = e; }
    if (proc && proc.exitCode !== null) throw Error(`Browser exited (${proc.exitCode}): ${message}`);
    await pause(45);
  }
  throw Error(`${message}${lastError ? `; last check: ${lastError.message}` : ''}`);
}
function passed(message, details = {}) { report.assertions.push({ message, atMs: elapsed(), ...details }); }
async function put(filename, data) {
  assert.ok(within(filename, fixtureRoot), `Fixture write escapes isolation: ${filename}`);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, data);
}
function setEnv(name, value) {
  savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}
async function digestTree(filename) {
  if (!(await exists(filename))) return null;
  const stat = await fs.lstat(filename);
  assert.equal(stat.isSymbolicLink(), false, 'Fixtures do not contain symlinks');
  if (stat.isFile()) return { type: 'file', bytes: stat.size, sha256: sha256(await fs.readFile(filename)) };
  const children = {};
  for (const name of (await fs.readdir(filename)).sort()) children[name] = await digestTree(path.join(filename, name));
  return { type: 'directory', children };
}
function relatedPaths(session) {
  return [session.record, session.workspace, session.archive, session.artifact, session.fileChanges];
}
async function sessionDigest(session) {
  return Object.fromEntries(await Promise.all(relatedPaths(session).map(async filename => [relative(filename), await digestTree(filename)])));
}
async function createFixtureSession(store, title) {
  const session = await store.createSession(title);
  assert.ok(within(session.workspace, fixtureRoot), 'Store created an isolated workspace');
  const artifactName = `${randomBytes(18).toString('hex')}.png`;
  const item = {
    id: session.id, title, workspace: session.workspace,
    record: store.sessionFile(session.id),
    archive: path.join(store.deletedDir, `${session.id}.json.corrupt-e2e`),
    artifact: path.join(store.artifactDir, artifactName),
    fileChanges: path.join(store.dataDir, 'file-changes', session.id),
    workspaceFileCount: 160,
  };
  // 160 real files in each session, split over nested directories, including uploads.
  for (let batch = 0; batch < 160; batch += 16) {
    await Promise.all(Array.from({ length: 16 }, async (_, offset) => {
      const index = batch + offset;
      const dir = index < 16 ? 'uploads' : `files/group-${Math.floor(index / 16)}`;
      await put(path.join(item.workspace, dir, `fixture-${String(index).padStart(3, '0')}.txt`), `${title}: file ${index}\n`);
    }));
  }
  await put(item.archive, `${title}: archived fixture\n`);
  await put(item.artifact, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBfkAAAAASUVORK5CYII=', 'base64'));
  await put(path.join(item.fileChanges, 'index.json'), JSON.stringify({ version: 1, sequence: 0, turns: [] }));
  await put(path.join(item.fileChanges, 'blobs', 'fixture-blob.txt'), `${title}: snapshot blob\n`);
  session.messages = [
    { id: randomBytes(12).toString('hex'), role: 'user', text: `隔离删除回归：${title}`, createdAt: session.createdAt },
    { id: randomBytes(12).toString('hex'), role: 'assistant', status: 'completed', text: `真实 App 渲染的 **fixture** 回答。\n\n[关联图片](/api/artifacts/${artifactName})`, createdAt: session.createdAt,
      artifacts: [{ id: artifactName, url: `/api/artifacts/${artifactName}`, mimeType: 'image/png' }] },
  ];
  await store.saveSession(session);
  fixtureSessions.push(item);
  return item;
}

// Observe the real deletion response at the transport. These wrappers only COPY bytes;
// they preserve original write/end returns, timing, backpressure, response and App code.
function tapDeletionSse(req, res) {
  const url = new URL(req.url, origin);
  if (!(req.method === 'DELETE' && /^\/api\/sessions\/[^/]+$/.test(url.pathname)) &&
      !(req.method === 'POST' && url.pathname === '/api/sessions/bulk-delete')) return;
  const record = { operation: activeOperation?.name || null, method: req.method, path: url.pathname,
    accept: req.headers.accept, atMs: elapsed(), events: [], raw: '', ended: false };
  report.sse.push(record);
  let buffer = '';
  const consume = chunk => {
    if (chunk == null) return;
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    record.raw += text;
    buffer += text;
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (!event || !data) continue;
      try { record.events.push({ event, data: JSON.parse(data), atMs: elapsed() }); }
      catch (e) { record.parseError = e.message; }
    }
  };
  const write = res.write, end = res.end;
  res.write = function (chunk, ...args) { consume(chunk); return write.call(this, chunk, ...args); };
  res.end = function (chunk, ...args) { consume(chunk); record.ended = true; return end.call(this, chunk, ...args); };
  res.once('finish', () => { record.finishedAtMs = elapsed(); record.status = res.statusCode; record.contentType = res.getHeader('content-type'); });
  res.once('close', () => { record.closedAtMs = elapsed(); });
}

const observerSource = `(() => {
  window.__deletionE2E = { errors: [], trace: [] };
  const state = window.__deletionE2E;
  addEventListener('error', e => state.errors.push({type:'error',message:e.message,filename:e.filename,line:e.lineno,stack:e.error?.stack||null}));
  addEventListener('unhandledrejection', e => state.errors.push({type:'unhandledrejection',message:String(e.reason?.stack||e.reason)}));
  let last = '', queued = false;
  const read = () => {
    const modal = document.querySelector('.hg-session-delete-dialog');
    const counts = document.querySelector('.hg-delete-progress-counts');
    const sample = { at: performance.now(), modal: !!modal, busy: modal?.getAttribute('aria-busy') || null,
      title: modal?.querySelector('h2')?.textContent || null,
      counts: counts?.textContent || null,
      progress: modal?.querySelector('[role="progressbar"]')?.getAttribute('aria-valuetext') || null,
      toast: document.querySelector('.toast')?.textContent || null };
    const key = JSON.stringify({...sample,at:0});
    if (last !== key) { state.trace.push(sample); last = key; }
  };
  const start = () => {
    read();
    new MutationObserver(() => { if (!queued) { queued=true; requestAnimationFrame(() => {queued=false;read()}); } })
      .observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded',start,{once:true}); else start();
})();`;
const domSampleExpression = `(() => {
  const modal=document.querySelector('.hg-session-delete-dialog');
  const track=modal?.querySelector('[role="progressbar"]');
  const counts=document.querySelector('.hg-delete-progress-counts')?.textContent||'';
  const filesMatch=/已清理 ([\\d,]+) 个文件、([\\d,]+) 个目录/.exec(counts);
  const sessionsMatch=/已完成 (\\d+)(?: \\/ (\\d+|待确认))? 个对话/.exec(counts);
  return {modal:!!modal,busy:modal?.getAttribute('aria-busy')||null,title:modal?.querySelector('h2')?.textContent||null,
    counts,files:filesMatch?Number(filesMatch[1].replaceAll(',','')):null,
    directories:filesMatch?Number(filesMatch[2].replaceAll(',','')):null,
    completed:sessionsMatch?Number(sessionsMatch[1]):null,total:sessionsMatch&&sessionsMatch[2]&&sessionsMatch[2]!=='待确认'?Number(sessionsMatch[2]):null,
    valueNow:track?.getAttribute('aria-valuenow')||null,valueMax:track?.getAttribute('aria-valuemax')||null,
    progressText:track?.getAttribute('aria-valuetext')||null,progressMounted:!!document.querySelector('.hg-delete-progress'),
    buttons:modal?[...modal.querySelectorAll('button')].map(b=>({text:b.textContent,disabled:b.disabled})):[],
    toast:document.querySelector('.toast')?.textContent||null,
    titles:[...document.querySelectorAll('.session-open')].map(b=>b.title),
    lockedTitles:[...document.querySelectorAll('.session-row.is-locked .session-open')].map(b=>b.title)};
})()`;
async function sample() { return exec(domSampleExpression); }
async function screenshot(name, operation = null) {
  const before = await sample();
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true });
  const bytes = Buffer.from(shot.data, 'base64');
  assert.ok(bytes.length > 1000 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])), 'A real PNG screenshot was returned');
  const filename = path.join(reportDir, `${name}.png`);
  await fs.writeFile(filename, bytes);
  const evidence = { path: filename, atMs: elapsed(), bytes: bytes.length, before, after: await sample() };
  report.screenshots.push(evidence);
  operation?.screenshots.push(evidence);
  return evidence;
}
async function nativeClick(expression, message) {
  const rowPoint = await exec(`(() => { const el=${expression},row=el?.closest('.session-row');
    if(!row)return null; row.scrollIntoView({block:'center'}); const r=row.getBoundingClientRect();return {x:r.left+20,y:r.top+r.height/2}; })()`);
  if(rowPoint) { await send('Input.dispatchMouseEvent',{type:'mouseMoved',...rowPoint}); await pause(100); }
  const point = await exec(`(() => {
    const el=${expression}; if(!el)throw Error(${JSON.stringify(`Missing click target: ${message}`)});
    if(el.disabled)throw Error('Click target disabled'); el.scrollIntoView({block:'center',inline:'center'});
    const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    // Native hover is sent below BEFORE hit-testing hover-only sidebar actions.
    return {x,y};
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await pause(100);
  await exec(`(() => { const el=${expression},hit=document.elementFromPoint(${point.x},${point.y});
    if(!hit||!(hit===el||el.contains(hit)))throw Error('Click target is obscured by '+(hit?.className||hit?.tagName)); })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
}
const buttonByLabel = label => `[...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')===${JSON.stringify(label)})`;
const modalButton = text => `[...document.querySelectorAll('.hg-session-delete-dialog button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})`;
async function openBulkAndCancel(expectedVictims) {
  await nativeClick(buttonByLabel('一键删除未锁定对话'), 'one-click deletion entry');
  const state = await until(async () => { const s=await sample(); return s.modal && s.busy==='false' ? s : false; }, 'Bulk confirmation must reopen idle; busy/ref must have been released');
  assert.equal(state.progressMounted, false, 'Progress/timer subtree is unmounted after busy exits');
  assert.match(state.title, /一键删除/);
  assert.ok(state.buttons.some(b => b.text.includes(`(${expectedVictims})`)), 'Idle confirmation reflects actual remaining candidates');
  if (expectedVictims === 0) assert.ok(state.buttons.find(b=>b.text.includes('确认一键删除')).disabled);
  await nativeClick(modalButton('取消'), 'idle modal cancel');
  await until(async () => !(await sample()).modal, 'Idle modal closes through a real click');
  return state;
}
async function checkDeleted(item) {
  const disk = {};
  for (const filename of relatedPaths(item)) {
    disk[relative(filename)] = await exists(filename);
    assert.equal(disk[relative(filename)], false, `Deleted disk path must be absent: ${relative(filename)}`);
  }
  const journal = JSON.parse(await fs.readFile(path.join(fixtureRoot, 'data', 'session-cleanup', `${item.id}.json`), 'utf8'));
  assert.equal(journal.recordDeleted, true);
  assert.equal(journal.complete, true);
  assert.deepEqual(journal.failures, []);
  const meta = JSON.parse(await fs.readFile(path.join(fixtureRoot, 'data', 'session-meta.json'), 'utf8'));
  assert.equal(Object.hasOwn(meta, item.id), false, 'Deleted metadata is removed');
  return { id: item.id, absentPaths: disk, journalComplete: journal.complete };
}
async function observeDeletion(operation, confirmExpression, expectedFiles, total) {
  activeOperation = operation;
  const begin = performance.now();
  operation.startedAtMs = elapsed();
  operation.samples = []; operation.screenshots = [];
  try {
    await nativeClick(confirmExpression, `${operation.name} confirmation`);
    const busy = await until(async () => { const s=await sample(); return s.busy==='true' && s.progressMounted ? s : false; }, `${operation.name}: actual App enters busy progress`);
    assert.ok(busy.buttons.every(b => b.disabled), 'All deletion modal buttons disable while genuinely busy');
    operation.busyFirstSeenAtMs = elapsed();
    await screenshot(`${operation.name}-busy-start`, operation);
    // Real Escape input cannot cancel a running deletion, but must work again when idle.
    for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    assert.equal((await sample()).busy, 'true', 'Busy deletion is not cancelled by Escape');
    const thresholds = [Math.floor(expectedFiles * .20), Math.floor(expectedFiles * .45), Math.floor(expectedFiles * .70)];
    let nextShot = 0, last = '';
    const deadline = performance.now() + OP_TIMEOUT_MS;
    while (performance.now() < deadline) {
      const s = await sample();
      const k = JSON.stringify(s);
      if (k !== last) { operation.samples.push({ atMs: elapsed(), ...s }); last = k; }
      const tap = report.sse.find(t => t.operation === operation.name);
      const terminal = tap?.events.find(e => e.event === 'result');
      const error = tap?.events.find(e => e.event === 'error');
      if (error) throw Error(`${operation.name}: real SSE error ${JSON.stringify(error.data)}`);
      if (s.busy === 'true' && s.files > 0) {
        assert.ok(tap?.events.some(e=>e.event==='progress' && e.data.removedFiles===s.files && e.data.removedDirectories===s.directories), 'Rendered counters must come from an actual SSE progress snapshot');
        if (total !== null && s.total !== null) {
          assert.equal(s.total, total);
          assert.equal(Number(s.valueMax), total, 'Real bulk progress has the selected total');
        }
        if (nextShot < thresholds.length && s.files >= thresholds[nextShot]) {
          await screenshot(`${operation.name}-progress-${nextShot + 1}`, operation);
          nextShot++;
        }
      }
      if (terminal && !s.modal && !s.progressMounted) {
        operation.result = terminal.data;
        operation.resultAtMs = terminal.atMs;
        operation.modalExitedAtMs = elapsed();
        operation.finalUI = s;
        break;
      }
      await pause(45);
    }
    operation.durationMs = Math.round((performance.now() - begin) * 100) / 100;
    assert.ok(operation.result, `${operation.name}: result AND actual modal exit required (not a complete progress event or local timer)`);
    assert.equal(operation.finalUI.modal, false);
    assert.equal(operation.finalUI.progressMounted, false);
    assert.equal(nextShot, 3, `${operation.name}: capture three genuinely different advancing counter screenshots`);
    const countedShots = operation.screenshots.filter(s => s.before.busy==='true' && s.before.files>0);
    assert.ok(new Set(countedShots.map(s=>s.before.files)).size >= 3, 'Multiple actual counter values were screenshot');
    const tap = report.sse.find(t=>t.operation===operation.name);
    await until(() => tap.ended && tap.status === 200, `${operation.name}: actual SSE transport ends`);
    assert.match(tap.accept, /text\/event-stream/);
    assert.match(String(tap.contentType), /text\/event-stream/);
    assert.equal(tap.parseError, undefined);
    assert.equal(tap.events.filter(e=>e.event==='result').length, 1);
    const progresses = tap.events.filter(e=>e.event==='progress').map(e=>e.data);
    assert.ok(progresses.length >= 4, 'Multiple real SSE progress frames');
    assert.ok(new Set(progresses.map(p=>p.removedFiles)).size >= 4, 'Server counters actually change');
    for (let i=1;i<progresses.length;i++) {
      assert.ok(progresses[i].removedFiles>=progresses[i-1].removedFiles);
      assert.ok(progresses[i].removedDirectories>=progresses[i-1].removedDirectories);
      assert.ok(progresses[i].completedSessions>=progresses[i-1].completedSessions);
    }
    assert.equal(progresses.at(-1).phase, 'complete');
    assert.equal(progresses.at(-1).completedSessions, total ?? 1);
    assert.ok(progresses.at(-1).removedFiles >= expectedFiles, 'Actual successful deletions include the fixture workload');
    operation.progressEventCount = progresses.length;
    operation.finalProgress = progresses.at(-1);
    const browserRequest = report.network.find(n=>n.kind==='request' && n.operation===operation.name && n.path===tap.path && n.method===tap.method);
    assert.ok(browserRequest, 'Deletion originates in the real browser App, not a test fetch');
    operation.browserRequestId = browserRequest.requestId;
    await screenshot(`${operation.name}-result-modal-exited`, operation);
    passed(`${operation.name}: native entry, genuine busy, advancing SSE/UI counters, terminal result, modal/progress exit`, { durationMs: operation.durationMs });
  } finally {
    operation.durationMs ??= Math.round((performance.now() - begin) * 100) / 100;
    activeOperation = null;
  }
}

try {
  await fs.mkdir(reportDir, { recursive: true });
  assert.ok(browserPath, 'Set CHROMIUM_PATH to an actual Edge/Chrome executable');
  assert.ok(existsSync(path.join(appRoot, 'server', 'index.mjs')), 'APP_ROOT must contain server/index.mjs (extract ASAR first)');
  assert.ok(existsSync(path.join(appRoot, 'dist', 'index.html')), 'APP_ROOT must contain the complete shipped dist/index.html');
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-session-deletion-e2e-'));
  const dataDir = path.join(fixtureRoot, 'data'), workspace = path.join(fixtureRoot, 'workspace');
  const profile = path.join(fixtureRoot, 'chromium-profile');
  await fs.mkdir(profile, { recursive: true });
  for (const name of ['home', 'appdata', 'localappdata', 'tmp', 'external-skills']) await fs.mkdir(path.join(fixtureRoot, name));
  // Override inherited installation defaults BEFORE importing the application.
  for (const [name,value] of Object.entries({
    HARNESS_DATA_DIR: dataDir, HARNESS_WORKSPACE_DIR: workspace,
    HARNESS_EXTERNAL_SKILLS_DIR: path.join(fixtureRoot, 'external-skills'),
    HOME: path.join(fixtureRoot, 'home'), USERPROFILE: path.join(fixtureRoot, 'home'),
    APPDATA: path.join(fixtureRoot, 'appdata'), LOCALAPPDATA: path.join(fixtureRoot, 'localappdata'),
    TEMP: path.join(fixtureRoot, 'tmp'), TMP: path.join(fixtureRoot, 'tmp'),
  })) setEnv(name,value);
  report.isolation = { fixtureRoot, dataDir, workspace, profile, externalSkillsDir: process.env.HARNESS_EXTERNAL_SKILLS_DIR,
    realUserDataAccess: false, sessionCount: 13, singleSessions: 1, bulkSessions: 12, lockedBulkSessions: 1, filesPerWorkspace: 160 };
  for (const name of ['dist/index.html','dist/src/main.js','dist/src/app.js','dist/src/api.js','dist/session-tools.js','server/index.mjs','server/app.mjs','server/store.mjs','server/deletion.mjs']) {
    report.provenance[name] = { sha256: sha256(await fs.readFile(path.join(appRoot, name))) };
  }
  const packageBytes = await fs.readFile(path.join(appRoot, 'package.json'));
  report.appVersion = JSON.parse(packageBytes.toString('utf8')).version;
  report.provenance['package.json'] = { sha256: sha256(packageBytes) };
  const { startServer } = await import(pathToFileURL(path.join(appRoot, 'server', 'index.mjs')));
  const serverBegin = performance.now();
  server = await startServer({ port: 0, host: '127.0.0.1', dataDir, defaultWorkspace: workspace,
    distDir: path.join(appRoot, 'dist'), externalSkillsDir: process.env.HARNESS_EXTERNAL_SKILLS_DIR, seedExternalSkills: false });
  origin = `http://127.0.0.1:${server.address().port}`;
  report.origin = origin;
  report.serverStatus = await (await fetch(origin + '/api/status')).json();
  report.serverStartupMs = Math.round(performance.now() - serverBegin);
  server.prependListener('request', tapDeletionSse);
  const store = server.app.locals.harness.store;
  assert.equal(normalize(store.dataDir), normalize(dataDir));
  assert.equal(normalize(store.settings.workspace), normalize(workspace));
  const fixtureBegin = performance.now();
  const bulk = [];
  for (let i=0;i<12;i++) bulk.push(await createFixtureSession(store, `E2E-bulk-${String(i+1).padStart(2,'0')}`));
  const single = await createFixtureSession(store, 'E2E-single-delete');
  const locked = bulk[0];
  await store.updateSessionFlags(locked.id, { locked: true });
  await store.rememberSession(single.id);
  const lockedBefore = await sessionDigest(locked);
  await put(path.join(workspace, 'unrelated-root-sentinel.txt'), 'Not a session workspace: must survive.\n');
  await put(path.join(dataDir, 'unrelated-data-sentinel.txt'), 'Not session data: must survive.\n');
  report.fixtureSetupMs = Math.round(performance.now() - fixtureBegin);
  report.fixtures = fixtureSessions.map(s=>({ id:s.id,title:s.title,workspace:relative(s.workspace),workspaceFileCount:s.workspaceFileCount,locked:s.id===locked.id }));
  const pageHtml = await (await fetch(origin)).text();
  assert.equal(sha256(Buffer.from(pageHtml)), report.provenance['dist/index.html'].sha256, 'Server serves the unmodified full dist/index.html');
  passed('Actual startServer serves complete original dist/index.html with isolated settings/data/workspaces');
  originalUnlink = fs.unlink;
  fs.unlink = async function (filename, ...args) {
    if (within(filename, fixtureRoot)) {
      report.injection.calls++;
      await pause(DELAY_MS);
    }
    return originalUnlink.call(fs, filename, ...args);
  };
  const browserBegin = performance.now();
  // Chromium resolves Windows known folders to verify its non-default profile. Preserve
  // OS directory metadata for the launcher; --user-data-dir still isolates ALL browser data.
  const browserEnv = { ...process.env };
  for (const name of ['USERPROFILE','APPDATA','LOCALAPPDATA']) {
    const original = savedEnv.get(name);
    if (original === undefined) delete browserEnv[name]; else browserEnv[name] = original;
  }
  proc = spawn(browserPath, ['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check',
    '--disable-extensions','--disable-background-networking','--disable-component-update','--disable-sync',
    '--remote-debugging-port=0',`--user-data-dir=${profile}`,'--window-size=1440,1000','about:blank'],
    { windowsHide: true, env: browserEnv, stdio: ['ignore','ignore','pipe'] });
  let browserStderr = '';
  proc.stderr.on('data',chunk => { browserStderr = (browserStderr+chunk.toString()).slice(-16000); report.browserStderr = browserStderr; });
  report.browserPid = proc.pid;
  exited = new Promise(resolve => { proc.once('exit',(code,signal)=>resolve({code,signal})); proc.once('error',e=>resolve({error:e.message})); });
  const portFile = path.join(profile,'DevToolsActivePort');
  await until(()=>existsSync(portFile),'Chromium must launch with its own temporary profile');
  const debugPort = (await fs.readFile(portFile,'utf8')).split('\n')[0].trim();
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(t=>t.type==='page'&&t.url==='about:blank'),'Isolated browser page target');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
  const pending = new Map(); let sequence = 0;
  send = (method,params={}) => new Promise((resolve,reject)=> {
    const id=++sequence;
    const timer=setTimeout(()=>{pending.delete(id);reject(Error(`CDP timeout: ${method}`));},15_000);
    pending.set(id,{resolve,reject,timer});
    try { ws.send(JSON.stringify({id,method,params})); }
    catch(e) {clearTimeout(timer);pending.delete(id);reject(e);}
  });
  ws.onclose=()=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('CDP connection closed'));}pending.clear();};
  ws.onmessage=e=> {
    const m=JSON.parse(e.data),p=pending.get(m.id);
    if(p){clearTimeout(p.timer);pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);return;}
    if(m.method==='Runtime.exceptionThrown') report.uncaughtErrors.push({atMs:elapsed(),...m.params.exceptionDetails});
    if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error') report.consoleErrors.push({atMs:elapsed(),args:m.params.args.map(a=>a.value??a.description)});
    if(m.method==='Network.requestWillBeSent') {
      const request=m.params.request;
      if(request.url.startsWith(origin)) report.network.push({kind:'request',atMs:elapsed(),operation:activeOperation?.name||null,requestId:m.params.requestId,path:new URL(request.url).pathname,method:request.method});
    }
    if(m.method==='Network.responseReceived'&&m.params.response.url.startsWith(origin)) report.network.push({kind:'response',atMs:elapsed(),requestId:m.params.requestId,path:new URL(m.params.response.url).pathname,status:m.params.response.status,mimeType:m.params.response.mimeType});
    if(m.method==='Network.loadingFailed') report.network.push({kind:'loadingFailed',atMs:elapsed(),...m.params});
    if(m.method==='Fetch.requestPaused') {
      const url=m.params.request.url;
      const allowed=url.startsWith(origin+'/')||url===origin||/^(data:|blob:|about:)/.test(url);
      if(!allowed) report.blockedExternalRequests.push({url,atMs:elapsed()});
      send(allowed?'Fetch.continueRequest':'Fetch.failRequest',allowed?{requestId:m.params.requestId}:{requestId:m.params.requestId,errorReason:'BlockedByClient'})
        .catch(e=>{report.consoleErrors.push({source:'test request isolation',message:e.message});});
    }
  };
  exec = async expression => {
    const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
    return result.result.value;
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  report.browserVersion = await send('Browser.getVersion');
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Fetch.enable',{patterns:[{urlPattern:'*'}]});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:observerSource});
  await send('Page.navigate',{url:origin});
  await until(async () => {const s=await sample();return s.titles.length===13&&s.lockedTitles.includes(locked.title)&&await exec('!!document.querySelector("textarea[aria-label=\\"输入消息\\"]")');},'Complete App boots and displays all 13 real fixture sessions',30_000);
  report.browserStartupMs = Math.round(performance.now()-browserBegin);
  assert.deepEqual(await exec('window.__deletionE2E.errors'),[]);
  await screenshot('00-full-app-fixture-ready');
  passed('Actual full App rendered all 13 fixtures including one locked conversation without uncaught errors');

  // Locked single-delete entry must not submit a DELETE or mount a progress preview.
  const beforeLockedRequests=report.sse.length;
  await nativeClick(buttonByLabel(`删除对话 ${locked.title}`),'locked single-delete entry');
  await until(async()=> (await sample()).toast?.includes('锁定'),'Locked deletion is refused visibly');
  assert.equal((await sample()).modal,false);
  assert.equal(report.sse.length,beforeLockedRequests);
  assert.deepEqual(await sessionDigest(locked),lockedBefore);
  passed('Locked single-delete click is refused before a deletion request; all associated disk bytes survive');

  await nativeClick(buttonByLabel(`删除对话 ${single.title}`),'single-delete sidebar entry');
  const singleConfirm=await until(async()=>{const s=await sample();return s.modal&&s.busy==='false'?s:false;},'Real single confirmation opens idle');
  assert.match(singleConfirm.title,/彻底删除这段对话/);
  await screenshot('single-confirmation');
  const singleOp={name:'single'};report.operations.push(singleOp);
  await observeDeletion(singleOp,modalButton('确认彻底删除'),160, null);
  assert.equal(singleOp.result.id,single.id);
  assert.equal(singleOp.result.recordDeleted,true);
  assert.equal(singleOp.result.cleanupComplete,true);
  assert.deepEqual(singleOp.result.failures,[]);
  singleOp.disk = [await checkDeleted(single)];
  await until(async()=> (await sample()).titles.length===12&&!((await sample()).titles.includes(single.title)),'Single result removes the real sidebar row');
  for(const item of bulk) for(const filename of relatedPaths(item)) assert.equal(await exists(filename),true,'Single deletion must not delete another session');
  assert.deepEqual(await sessionDigest(locked),lockedBefore);
  singleOp.idleReopened = await openBulkAndCancel(11);
  passed('Single result verified on disk; other 12 remain; modal reopens aria-busy=false and can cancel');

  await nativeClick(buttonByLabel('一键删除未锁定对话'),'bulk-delete sidebar entry');
  const bulkConfirm=await until(async()=>{const s=await sample();return s.modal&&s.busy==='false'?s:false;},'Real bulk confirmation opens idle');
  assert.ok(bulkConfirm.buttons.some(b=>b.text.includes('确认一键删除 (11)')),'12-session batch selects 11 and protects one locked');
  assert.ok(await exec('document.querySelector(".hg-delete-meta-note").textContent.includes("1 个对话")'));
  await screenshot('bulk-confirmation-12-sessions-1-locked');
  const bulkOp={name:'bulk-12-sessions'};report.operations.push(bulkOp);
  await observeDeletion(bulkOp,modalButton('确认一键删除 (11)'),11*160,11);
  const victims=bulk.filter(s=>s.id!==locked.id);
  assert.equal(bulkOp.result.deletedCount,11);
  assert.equal(bulkOp.result.failedCount,0);
  assert.equal(bulkOp.result.cleanupFailedCount,0);
  assert.equal(bulkOp.result.cleanupComplete,true);
  assert.equal(bulkOp.result.skippedLockedCount,1);
  assert.deepEqual(bulkOp.result.skippedLockedIds,[locked.id]);
  assert.deepEqual([...bulkOp.result.deletedIds].sort(),victims.map(s=>s.id).sort());
  bulkOp.disk=[];
  for(const item of victims) bulkOp.disk.push(await checkDeleted(item));
  await until(async()=>{const s=await sample();return s.titles.length===1&&s.titles[0]===locked.title&&s.lockedTitles[0]===locked.title;},'Bulk result reconciles to exactly the locked session');
  assert.deepEqual(await sessionDigest(locked),lockedBefore,'Locked record,160 files,archive,artifact,snapshots byte-for-byte retained');
  const finalMeta=JSON.parse(await fs.readFile(store.sessionMetaFile,'utf8'));
  assert.equal(finalMeta[locked.id].locked,true);
  assert.equal((await fs.readdir(store.sessionDir)).filter(n=>n.endsWith('.json')).length,1);
  assert.equal(await fs.readFile(path.join(workspace,'unrelated-root-sentinel.txt'),'utf8'),'Not a session workspace: must survive.\n');
  assert.equal(await fs.readFile(path.join(dataDir,'unrelated-data-sentinel.txt'),'utf8'),'Not session data: must survive.\n');
  bulkOp.idleReopened=await openBulkAndCancel(0);
  await pause(1200); // Timer/reconciliation aftermath is observed, not substituted for completion.
  const finalState=await sample();
  assert.equal(finalState.modal,false);
  assert.equal(finalState.progressMounted,false);
  assert.deepEqual(finalState.titles,[locked.title]);
  await screenshot('99-final-locked-retained-no-busy-modal');
  observerTrace=await exec('window.__deletionE2E.trace');
  report.pageErrors=await exec('window.__deletionE2E.errors');
  assert.deepEqual(report.pageErrors,[],'No window error or unhandled promise rejection');
  assert.deepEqual(report.uncaughtErrors,[],'No CDP uncaught runtime errors');
  assert.equal(await exec('location.origin'),origin);
  report.lockedIntegrity={id:locked.id,allRelatedHashesUnchanged:true,workspaceFiles:160,metadataLocked:true};
  report.finalUI=finalState;
  report.browserStderr=browserStderr;
  passed('12-session/160-files batch: 11 genuinely deleted,1 locked fully retained, disk journals complete, busy released, no uncaught errors');
  report.status='passed';
} catch(e) {
  failure=e;
  report.status='failed';
  report.failure={message:e.message,stack:e.stack,atMs:elapsed()};
  if(exec&&ws?.readyState===WebSocket.OPEN) {
    try { observerTrace=await exec('window.__deletionE2E?.trace');report.pageErrors=await exec('window.__deletionE2E?.errors');report.finalUI=await sample();await screenshot('FAILURE-actual-app'); }
    catch(readError) {report.failureEvidenceError=readError.message;}
  }
} finally {
  // No injected filesystem operation remains active during shutdown/fixture cleanup.
  if(originalUnlink) {fs.unlink=originalUnlink;report.cleanup.unlinkRestored=true;}
  if(proc) {
    try {
      if(ws?.readyState===WebSocket.OPEN) {await send('Browser.close').catch(()=>{});}
      await Promise.race([exited,pause(2500)]);
      if(proc.exitCode===null) {
        if(process.platform==='win32'&&proc.pid) {
          const killer=spawn('taskkill.exe',['/PID',String(proc.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
          await new Promise(resolve=>{killer.once('exit',resolve);killer.once('error',resolve);});
        } else proc.kill('SIGKILL');
        await Promise.race([exited,pause(5000)]);
      }
      assert.ok(proc.exitCode!==null||proc.signalCode!==null,'Spawned browser must exit');
      report.cleanup.browserClosed=true;
    } catch(e) {report.cleanup.browserError=e.message;failure??=e;}
  }
  ws?.close();
  if(server) {
    try {
      server.closeAllConnections();
      await server.stop();
      report.cleanup.serverClosed=true;
      assert.equal(server.listening,false);
    } catch(e) {report.cleanup.serverError=e.message;failure??=e;}
  }
  if(fixtureRoot) {
    try {
      const errorFile=path.join(fixtureRoot,'data','logs','errors.log');
      if(await exists(errorFile)) {await fs.copyFile(errorFile,path.join(reportDir,'isolated-server-errors.log'));report.serverErrorLog=path.join(reportDir,'isolated-server-errors.log');}
      await fs.rm(fixtureRoot,{recursive:true,force:true,maxRetries:10,retryDelay:250});
      assert.equal(await exists(fixtureRoot),false);
      report.cleanup.fixtureRemoved=true;
    } catch(e) {report.cleanup.fixtureError=e.message;failure??=e;}
  }
  for(const [name,value] of savedEnv) {if(value===undefined)delete process.env[name];else process.env[name]=value;}
  report.cleanup.environmentRestored=true;
  report.completedAt=new Date().toISOString();
  report.totalDurationMs=elapsed();
  if(failure) {report.status='failed';report.failure??={message:failure.message,stack:failure.stack};process.exitCode=1;}
  try {
    await fs.mkdir(reportDir,{recursive:true});
    if(observerTrace) {await fs.writeFile(path.join(reportDir,'app-dom-trace.json'),JSON.stringify(observerTrace,null,2));report.domTraceFile=path.join(reportDir,'app-dom-trace.json');}
    for(let i=0;i<report.sse.length;i++) {
      const item=report.sse[i];
      const filename=path.join(reportDir,`${i+1}-${item.operation||'deletion'}.sse.txt`);
      await fs.writeFile(filename,item.raw);item.rawFile=filename;delete item.raw;
    }
    const reportFile=path.join(reportDir,'report.json');
    await fs.writeFile(reportFile,JSON.stringify(report,null,2));
    console.log(`${report.status==='passed'?'PASS':'FAIL'}: full-App deletion E2E; total ${(report.totalDurationMs/1000).toFixed(2)}s; report ${reportFile}`);
    for(const op of report.operations) console.log(`  ${op.name}: ${(op.durationMs/1000).toFixed(2)}s; SSE progress=${op.progressEventCount??'incomplete'}; result=${!!op.result}; modalExited=${!!op.modalExitedAtMs}`);
    console.log(`  cleanup: browser=${report.cleanup.browserClosed??'not started'}, server=${report.cleanup.serverClosed??'not started'}, fixture=${report.cleanup.fixtureRemoved??'not created'}`);
    if(failure)console.error(failure.stack||failure.message);
  } catch(e) {console.error(`Cannot save E2E report: ${e.stack||e.message}`);process.exitCode=1;}
}
