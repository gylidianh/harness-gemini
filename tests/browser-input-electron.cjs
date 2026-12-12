'use strict';
/**
 * 2.0.9 independent real-Chromium input regression.
 * Run with Node: node tests/browser-input-electron.cjs
 * The launcher copies only the npm-managed Electron runtime into an owned temporary
 * directory and packs a tiny test-only app.asar. The supplied runtime has
 * OnlyLoadAppFromAsar enabled, so passing a loose script to its original exe does NOT
 * run a test. Neither original resources nor app/package.json is loaded or changed.
 * PowerShell Start-Process -WindowStyle Hidden -Wait launches the copy; optional
 * BROWSER_INPUT_LOG_DIR/BROWSER_INPUT_REPORT direct logs/report to a chosen workspace.
 * BROWSER_INPUT_FILTER runs only test names containing that substring (case-insensitive). *
 * All windows have show:false; no OS input, personal profile, production app, or remote
 * navigation. Sessions and userData are fresh. The optional component fixture serves
 * only an allowlist on 127.0.0.1. Its test-only document.hidden override represents a
 * visible renderer without showing a window; the real host IPC/visibility gate is NOT
 * bypassed or claimed as covered. Native input itself is real sendInputEvent.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID, createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
if (!process.versions.electron) {
  // Do not launch the production app exe: its app.asar may contain production
  // code in another checkout. Always use this owned copy with a tiny test-only archive.
  (async () => {
    const { spawnSync } = require('node:child_process');
    const root = path.resolve(__dirname, '..');
    const runtime = process.env.BROWSER_INPUT_RUNTIME || path.dirname(require('electron')); // npm-managed or explicitly supplied runtime
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-browser-input-runtime-'));
    const logs = process.env.BROWSER_INPUT_LOG_DIR || stage;
    fs.mkdirSync(logs, { recursive: true });
    const stdout = path.join(logs, 'browser-input-electron.stdout.log');
    const stderr = path.join(logs, 'browser-input-electron.stderr.log');
    const report = process.env.BROWSER_INPUT_REPORT || path.join(logs, 'browser-input-electron-report.json');
    try {
      for (const entry of fs.readdirSync(runtime, { withFileTypes: true })) {
        if (entry.isFile() && entry.name !== 'Harness Gemini.exe') fs.copyFileSync(path.join(runtime, entry.name), path.join(stage, entry.name));
      }
      fs.cpSync(path.join(runtime, 'locales'), path.join(stage, 'locales'), { recursive: true });
      const entryDir = path.join(stage, 'test-app');
      fs.mkdirSync(entryDir);
      fs.writeFileSync(path.join(entryDir, 'package.json'), JSON.stringify({ name: 'isolated-browser-input-test', version: '1.0.0', main: 'entry.cjs' }));
      fs.writeFileSync(path.join(entryDir, 'entry.cjs'), 'require(' + JSON.stringify(__filename) + ');\n');
      fs.mkdirSync(path.join(stage, 'resources'));
      const asar = require(require.resolve('@electron/asar', { paths: [root] }));
      await asar.createPackage(entryDir, path.join(stage, 'resources/app.asar'));
      const quote = value => "'" + String(value).replace(/'/g, "''") + "'";
      const command = `$ErrorActionPreference='Stop'; Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; ` +
        `$p=Start-Process -FilePath ${quote(path.join(stage, 'electron.exe'))} -WorkingDirectory ${quote(stage)} ` +
        `-WindowStyle Hidden -PassThru -Wait -RedirectStandardOutput ${quote(stdout)} -RedirectStandardError ${quote(stderr)}; exit $p.ExitCode`;
      // Never accept a stale report from an earlier run.
      if (fs.existsSync(report)) fs.unlinkSync(report);
      const env = { ...process.env, BROWSER_INPUT_REPORT: report }; delete env.ELECTRON_RUN_AS_NODE;
      const child = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], { env, windowsHide: true, encoding: 'utf8', timeout: 180000 });
      if (fs.existsSync(stdout)) process.stdout.write(fs.readFileSync(stdout, 'utf8'));
      if (fs.existsSync(stderr)) process.stderr.write(fs.readFileSync(stderr, 'utf8'));
      console.log('Report: ' + report);
      if (child.error) throw child.error;
      if (child.stderr) process.stderr.write(child.stderr);
      // Empty output/exit 0 is NOT a successful Electron run.
      if (!fs.existsSync(report)) throw new Error('Electron produced no report; the test did not run.');
      const result = JSON.parse(fs.readFileSync(report, 'utf8'));
      if (!result.total) throw new Error('No tests matched or ran.');
      process.exitCode = child.status || (result.failed ? 1 : 0);
    } finally {
      // The report/logs may intentionally live in stage; retain them, remove runtime only
      // when outputs were explicitly placed elsewhere. Never delete another directory.
      if (path.resolve(logs) !== path.resolve(stage)) { try { fs.rmSync(stage, { recursive: true, force: true }); } catch {} }
    }
  })().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
} else {
if (process.env.ELECTRON_RUN_AS_NODE) {
  console.error('Clear ELECTRON_RUN_AS_NODE before running the Electron test.');
  process.exit(2);
}
const { app, BrowserWindow, WebContentsView, View, session, Menu, nativeImage } = require('electron');
const ROOT = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-browser-input-electron-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('crashDumps', path.join(profile, 'crashes'));
app.disableHardwareAcceleration();
// Closing a per-test hidden window must not quit the Electron test runner.
app.on('window-all-closed', () => {});
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-features', 'MediaRouter,OptimizationHints');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const bounded = (p, ms=1500) => { let timer; return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Hidden Chromium operation timed out')),ms)})]).finally(()=>clearTimeout(timer)); };
const results = [];
const liveWindows = new Set();
const sourceHashes = {};
let server;
let api;
const statsScript = `window.stats={clicks:[],domDowns:0};window.record=(id,event)=>{window.stats.clicks.push({id,trusted:event.isTrusted,x:event.clientX,y:event.clientY});};document.addEventListener('mousedown',e=>{window.stats.domDowns++;window.stats.lastDown={x:e.clientX,y:e.clientY,target:e.target.id,trusted:e.isTrusted}},true);`;
const html = (body, css = '', script = '') => `<!doctype html><html><head><meta charset="utf-8"><title>Isolated browser input test</title><style>html,body{margin:0;padding:0;font:16px Arial}*{box-sizing:border-box}button{font:16px Arial} ${css}</style></head><body>${body}<script>${statsScript}${script}</script></body></html>`;
const button = (id, style = 'position:absolute;left:100px;top:100px;width:160px;height:60px', name = id) => `<button id="${id}" style="${style}" onclick="record('${id}',event)">${name}</button>`;
function guardWindow(win) {
  liveWindows.add(win);
  // A future accidental show() is a test failure, not permission to expose a window.
  win.on('show', () => { console.error('FAIL a test window was unexpectedly shown'); app.exit(3); });
  win.on('closed', () => liveWindows.delete(win));
  assert.equal(win.isVisible(), false);
  return win;
}
async function isolatedSession() {
  const s = session.fromPartition('browser-input-test-' + randomUUID(), { cache: false });
  await s.setProxy({ mode: 'direct' });
  s.setPermissionCheckHandler(() => false);
  s.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  s.setDevicePermissionHandler(() => false);
  s.webRequest.onBeforeRequest((details, callback) => {
    let allowed = /^(?:data:|about:)/i.test(details.url);
    try { const u = new URL(details.url); allowed ||= u.protocol === 'http:' && u.hostname === '127.0.0.1' && server && u.port === String(server.address().port); } catch {}
    callback({ cancel: !allowed });
  });
  return s;
}
async function createHarness(page, options = {}) {
  const s = await isolatedSession();
  const win = guardWindow(new BrowserWindow({ show: false, skipTaskbar: true, frame: false, width: 1000, height: 800, useContentSize: true, paintWhenInitiallyHidden: true,
    webPreferences: { session: s, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, devTools: false } }));
  const clip = new View();
  const view = new WebContentsView({ webPreferences: { session: s, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, backgroundThrottling: false, devTools: false, spellcheck: false } });
  win.contentView.addChildView(clip);
  clip.addChildView(view);
  const wc = view.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  const events = [];
  const actualInputEvents = [];
  wc.on('input-event', (_event, input) => actualInputEvents.push(input.type));
  let g = { bounds: { width: 800, height: 600 }, visible: { x: 0, y: 0, width: 800, height: 600 } };
  let evaluateHook;
  let sendHook;
  function setGeometry(next) {
    g = JSON.parse(JSON.stringify(next));
    const a = g.visible;
    clip.setBounds({ x: 20, y: 20, width: Math.max(1, Math.round(a.width)), height: Math.max(1, Math.round(a.height)) });
    view.setBounds({ x: -Math.round(a.x), y: -Math.round(a.y), width: Math.round(g.bounds.width), height: Math.round(g.bounds.height) });
  }
  setGeometry(options.geometry || g);
  await wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  if (options.emulation) wc.enableDeviceEmulation({ screenPosition: 'desktop', screenSize: options.emulation, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 1, viewSize: options.emulation, scale: g.bounds.width / options.emulation.width });
  wc.focus();
  await wait(80);
  const evaluate = async script => { const out = await wc.executeJavaScript(script, false); if (evaluateHook) await evaluateHook(script, out); return out; };
  const measure = () => evaluate(api.pageScript('measure'));
  const snapshot = async () => {
    const size = await measure();
    const out = await evaluate(api.pageScript('snapshot', { visibleRect: api.pageVisibleRect(g, size) }));
    assert.equal(out.error, undefined, 'snapshot did not fail');
    return out;
  };
  const input = api.createBrowserInput({ evaluate, measure, getGeometry: () => g, reveal: options.reveal ? p => options.reveal(p, harness) : undefined,
    sendInput: event => { events.push({ ...event }); wc.sendInputEvent(event); if (sendHook) sendHook(event); },
    insertText: text => wc.insertText(text), delay: wait, allowScrollFallback: () => options.allowScrollFallback === true });
  const harness = { win, view, wc, input, events, actualInputEvents, evaluate, measure, snapshot, setGeometry,
    get geometry() { return g; }, set evaluateHook(fn) { evaluateHook = fn; }, set sendHook(fn) { sendHook = fn; },
    async find(name) { const snap = await snapshot(); const el = snap.elements.find(e => e.name === name); assert.ok(el, 'snapshot contains ' + name); return el; },
    async stats() { return evaluate('window.stats'); },
    async close() { if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false }); if (!win.isDestroyed()) win.destroy(); await s.closeAllConnections(); } };
  return harness;
}
async function withPage(page, run, options) { const h = await createHarness(page, options); try { await run(h); } finally { await h.close(); } }
function downCount(h) { return h.events.filter(e => e.type === 'mouseDown').length; }
async function successfulClick(h, ref, id) {
  const before = downCount(h);
  const result = await h.input.click({ ref, clickCount: 1 });
  const stats = await h.stats();
  assert.equal(downCount(h), before + 1, 'one real mouseDown sent');
  assert.equal(stats.clicks.length, 1, 'one DOM click received: ' + JSON.stringify({stats,events:h.events,geometry:h.geometry,size:await h.measure()}));
  assert.equal(stats.clicks[0].id, id, 'native click reached intended DOM target');
  assert.equal(stats.clicks[0].trusted, true, 'Chromium event isTrusted');
  assert.equal(stats.domDowns, 1, 'one DOM mousedown received');
  assert.equal(result.hitVerified, true);
  assert.equal(h.win.isVisible(), false, 'window remains hidden');
  return result;
}
async function refuses(h, run, pattern) {
  const before = downCount(h);
  const statsBefore = await h.stats();
  let failure;
  try { await run(); } catch (e) { failure = e; }
  assert.ok(failure, 'unsafe action must reject: ' + JSON.stringify({stats:await h.stats(),events:h.events,hoverSeen:await h.evaluate('window.hoverSeen || false')}));
  if (pattern) assert.match(failure.message, pattern);
  await wait(60);
  if (!/鼠标派发期间/.test(failure.message)) assert.equal(downCount(h), before, 'preflight failure sent NO mouseDown');
  const after = await h.stats();
  assert.equal(after.clicks.length, statsBefore.clicks.length, 'safe failure did not click any DOM target');
  assert.equal(after.domDowns, statsBefore.domDowns, 'safe failure did not send DOM mousedown');
  return failure.message;
}
async function test(name, run) {
  if (process.env.BROWSER_INPUT_FILTER && !name.toLowerCase().includes(process.env.BROWSER_INPUT_FILTER.toLowerCase())) return;
  const started = Date.now();
  try { await run(); results.push({ name, passed: true, ms: Date.now() - started }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, passed: false, ms: Date.now() - started, error: error.stack || String(error) }); console.error('FAIL ' + name + '\n' + (error.stack || error)); }
}
async function sharedTests() {
  await test('ordinary click: hidden WebContentsView, trusted native event', () => withPage(html(button('ordinary')), async h => {
    const el = await h.find('ordinary');
    assert.equal(el.inPanel, true);
    const resolved = await h.evaluate(api.resolveRefScript(el.ref, { hitTest: true, scroll: false }));
    assert.equal(resolved.hit, true);
    await successfulClick(h, el.ref, 'ordinary');
  }));
  const offscreen = html(button('offscreen', 'position:absolute;left:120px;top:1900px;width:180px;height:60px'), 'html{scroll-behavior:smooth}body{height:2700px}');
  await test('pageScript resolve scrollIntoView is immediate despite html smooth', () => withPage(offscreen, async h => {
    const el = await h.find('offscreen');
    assert.equal(el.inViewport, false);
    assert.equal(await h.evaluate('getComputedStyle(document.documentElement).scrollBehavior'), 'smooth');
    const v = await h.evaluate(api.resolveRefScript(el.ref, { hitTest: true, scroll: true }));
    assert.equal(v.scrolled, true);
    assert.equal(v.inViewport, true, 'new geometry available in the same resolve call');
    assert.equal(v.hit, true);
    assert.ok(await h.evaluate('scrollY') > 1000);
    assert.equal(downCount(h), 0);
  }));
  await test('offscreen native click auto-scrolls smooth page and stabilizes', () => withPage(offscreen, async h => {
    const el = await h.find('offscreen');
    const out = await successfulClick(h, el.ref, 'offscreen');
    assert.equal(out.scrolled, true);
    assert.ok(await h.evaluate('scrollY') > 1000);
  }));
  const cropPage = html(button('crop', 'position:absolute;left:620px;top:420px;width:120px;height:60px'));
  const initialCrop = { bounds: { width: 800, height: 600 }, visible: { x: 0, y: 0, width: 250, height: 180 } };
  await test('crop-outside target: awaited reveal updates real clip geometry before native click', () => withPage(cropPage, async h => {
    const el = await h.find('crop');
    assert.equal(el.inPanel, false);
    assert.notEqual(el.inViewport, false);
    const out = await successfulClick(h, el.ref, 'crop');
    assert.equal(out.canvasRevealed, true);
    for (const e of h.events.filter(e => e.type === 'mouseDown')) {
      assert.ok(e.x >= h.geometry.visible.x && e.x < h.geometry.visible.x + h.geometry.visible.width);
      assert.ok(e.y >= h.geometry.visible.y && e.y < h.geometry.visible.y + h.geometry.visible.height);
    }
  }, { geometry: initialCrop, reveal: async (p, h) => {
    assert.ok(p.x > 0.7 && p.y > 0.6);
    assert.equal(downCount(h), 0);
    await wait(90); assert.equal(downCount(h), 0, 'no input while reveal waits');
    h.setGeometry({ bounds: { width: 800, height: 600 }, visible: { x: 540, y: 350, width: 250, height: 180 } });
    await wait(40); return true;
  } }));
  await test('reveal failure refuses without mouseDown', () => withPage(cropPage, async h => {
    const el = await h.find('crop'); await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /取消|可见/);
  }, { geometry: initialCrop, reveal: async () => false }));
  await test('dishonest reveal acknowledgement without new crop still refuses', () => withPage(cropPage, async h => {
    const el = await h.find('crop'); await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /可见区域/);
  }, { geometry: initialCrop, reveal: async () => true }));
  await test('huge partially visible element clicks its visible intersection, not bounding center', () => withPage(html(button('huge', 'position:absolute;left:20px;top:20px;width:220px;height:1400px'), 'body{height:1500px}'), async h => {
    const el = await h.find('huge');
    const measured = await h.measure();
    const resolved = await h.evaluate(api.resolveRefScript(el.ref, { hitTest: true, scroll: false, visibleRect: api.pageVisibleRect(h.geometry, measured) }));
    assert.ok(resolved.centerY > 600);
    assert.equal(resolved.hit, true);
    const out = await successfulClick(h, el.ref, 'huge');
    assert.equal(out.scrolled, false);
    const event = h.events.find(e => e.type === 'mouseDown');
    assert.ok(event.y >= 480 && event.y < 600);
  }, { geometry: { bounds: { width: 800, height: 600 }, visible: { x: 0, y: 480, width: 300, height: 120 } } }));
  await test('partially covered center uses uncovered client-rect candidate', () => withPage(html(button('partial') + '<div style="position:absolute;left:170px;top:120px;width:20px;height:20px;z-index:10;background:red"></div>'), async h => {
    const el = await h.find('partial'); await successfulClick(h, el.ref, 'partial');
    const e = h.events.find(e => e.type === 'mouseDown'); assert.ok(e.x < 170 || e.x >= 190 || e.y < 120 || e.y >= 140);
  }));
  await test('fully covering overlay refuses without mouseDown', () => withPage(html(button('covered') + '<div aria-label="Blocking overlay" style="position:absolute;inset:0;z-index:10;background:#aaa"></div>'), async h => {
    const el = await h.find('covered'); await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /遮住|遮挡/);
  }));
  await test('changed target name refuses stale ref without mouseDown', () => withPage(html(button('name')), async h => {
    const el = await h.find('name'); await h.evaluate('document.querySelector("button").textContent="Different operation"');
    await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /名称|已经变/);
  }));
  await test('changed table-row context refuses without mouseDown', () => withPage(html('<table style="margin:80px"><tr><td id="row">Invoice A</td><td>' + button('context', 'width:140px;height:60px', 'Delete') + '</td></tr></table>'), async h => {
    const el = await h.find('Delete'); assert.match(el.context, /Invoice A/);
    await h.evaluate('document.getElementById("row").textContent="Invoice B"');
    await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /所在行|已经变/);
  }));
  await test('removed target refuses without mouseDown', () => withPage(html(button('removed')), async h => {
    const el = await h.find('removed'); await h.evaluate('document.querySelector("button").remove()');
    await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /不再对应/);
  }));
  await test('disabled target refuses without mouseDown', () => withPage(html(button('disabled')), async h => {
    const el = await h.find('disabled'); await h.evaluate('document.querySelector("button").disabled=true');
    await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /禁用/);
  }));
  await test('zero-sized/hidden host crop refuses without mouseDown', () => withPage(html(button('hidden')), async h => {
    const el = await h.find('hidden'); h.setGeometry({ bounds: { width: 800, height: 600 }, visible: { x: 0, y: 0, width: 0, height: 0 } });
    await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /自动化视口无效/);
  }));
  await test('multiline inline link uses client rect, never bounding-box whitespace', () => withPage(html('<div style="position:absolute;left:90px;top:50px;line-height:80px;width:240px"><a id="multi" aria-label="Multiline" href="#" onclick="event.preventDefault();record(\'multi\',event)">Alpha<br>Beta</a></div>'), async h => {
    const el = await h.find('Multiline');
    const fixture = await h.evaluate('(()=>{const e=document.getElementById("multi"),r=e.getBoundingClientRect();return {rects:e.getClientRects().length,centerIsTarget:e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}})()');
    assert.ok(fixture.rects >= 2); assert.equal(fixture.centerIsTarget, false, 'fixture bounding center genuinely misses inline text');
    await successfulClick(h, el.ref, 'multi');
  }));
  await test('nested smooth scroll div auto-reveals offscreen target synchronously', () => withPage(html('<div id="inner" style="position:absolute;left:40px;top:40px;width:320px;height:180px;overflow:auto;scroll-behavior:smooth"><div style="position:relative;height:1400px">' + button('inner-target', 'position:absolute;left:40px;top:950px;width:180px;height:60px') + '</div></div>'), async h => {
    const el = await h.find('inner-target');
    const out = await successfulClick(h, el.ref, 'inner-target');
    assert.equal(out.scrolled, true);
    assert.ok(await h.evaluate('document.getElementById("inner").scrollTop') > 700);
    assert.equal(await h.evaluate('scrollY'), 0);
  }));
  await test('overflow clipping ancestor restricts partially visible target click', () => withPage(html('<div id="inner" style="position:absolute;left:40px;top:40px;width:320px;height:120px;overflow:auto"><div style="position:relative;height:400px">' + button('inner-partial', 'position:absolute;left:40px;top:90px;width:180px;height:180px') + '</div></div>'), async h => {
    const el = await h.find('inner-partial'); const out = await successfulClick(h, el.ref, 'inner-partial');
    assert.equal(out.scrolled, false);
    const e = h.events.find(e => e.type === 'mouseDown'); assert.ok(e.y >= 130 && e.y < 160);
  }));
  const frameInner = (id, inner = '') => `<!doctype html><html><body style="margin:0">${inner || `<button id="${id}" style="position:absolute;left:40px;top:30px;width:160px;height:60px" onclick="parent.record('${id}',event)">${id}</button>`}<script>document.addEventListener('mousedown',()=>parent.stats.domDowns++,true);</script></body></html>`;
  const frame = (inner, top = 80) => `<iframe id="frame" style="position:absolute;left:90px;top:${top}px;width:360px;height:220px;border:7px solid #444" srcdoc="${inner.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;
  await test('same-origin iframe border offset receives trusted native click', () => withPage(html(frame(frameInner('frame-target'))), async h => {
    const el = await h.find('frame-target'); assert.equal(el.frame, true);
    await successfulClick(h, el.ref, 'frame-target');
  }));
  await test('offscreen same-origin iframe auto-scrolls parent and hits child', () => withPage(html(frame(frameInner('frame-offscreen'), 1300), 'html{scroll-behavior:smooth}body{height:2200px}'), async h => {
    const el = await h.find('frame-offscreen'); assert.equal(el.inViewport, false);
    const out = await successfulClick(h, el.ref, 'frame-offscreen'); assert.equal(out.scrolled, true);
  }));
  const shadowScript = `const root=document.getElementById('host').attachShadow({mode:'open'});root.innerHTML='<button style="width:180px;height:60px" onclick="record(\\'shadow-target\\',event)">shadow-target</button>';`;
  await test('open shadow root snapshot and deep hit receive native click', () => withPage(html('<div id="host" style="position:absolute;left:80px;top:100px"></div>', '', shadowScript), async h => {
    const el = await h.find('shadow-target'); assert.equal(el.shadow, true); await successfulClick(h, el.ref, 'shadow-target');
  }));
  const shadowFrameInner = frameInner('frame-shadow', '<div id="host" style="position:absolute;left:40px;top:30px"></div><script>const root=document.getElementById("host").attachShadow({mode:"open"});const b=document.createElement("button");b.textContent="frame-shadow";b.style.cssText="width:160px;height:60px";b.onclick=e=>parent.record("frame-shadow",e);root.append(b);</script>');
  await test('open shadow root inside same-origin iframe uses composed deep hit', () => withPage(html(frame(shadowFrameInner)), async h => {
    const el = await h.find('frame-shadow'); assert.equal(el.frame, true); await successfulClick(h, el.ref, 'frame-shadow');
  }));
  await test('Chromium zoom changed after snapshot recalculates native coordinates', () => withPage(html(button('zoom', 'position:absolute;left:120px;top:110px;width:120px;height:60px')), async h => {
    const el = await h.find('zoom'); h.wc.setZoomFactor(1.25); h.wc.debugger.attach('1.3'); await bounded(h.wc.debugger.sendCommand('Page.captureScreenshot',{format:'png',fromSurface:false,captureBeyondViewport:false})).catch(()=>{}); h.wc.debugger.detach(); h.wc.focus(); await wait(100);
    const size = await h.measure(); assert.equal(size.width, 640);
    await successfulClick(h, el.ref, 'zoom');
    const e = h.events.find(e => e.type === 'mouseDown'); assert.equal(e.x, 225); assert.equal(e.y, 175);
  }));
  await test('real enableDeviceEmulation 0.5 scale maps CSS to native DIP', () => withPage(html(button('emulated', 'position:absolute;left:400px;top:300px;width:160px;height:80px')), async h => {
    const el = await h.find('emulated'); const size = await h.measure(); assert.deepEqual(size, { width: 1600, height: 1200 });
    await successfulClick(h, el.ref, 'emulated'); const e = h.events.find(e => e.type === 'mouseDown'); assert.equal(e.x, 240); assert.equal(e.y, 170);
    const s = await h.stats(); assert.ok(Math.abs(s.clicks[0].x - 480) <= 1); assert.ok(Math.abs(s.clicks[0].y - 340) <= 1);
  }, { emulation: { width: 1600, height: 1200 } }));
  await test('live emulation/bounds change across measurement await is remeasured', () => withPage(html(button('resize', 'position:absolute;left:400px;top:300px;width:160px;height:80px')), async h => {
    const el = await h.find('resize'); let changed = false;
    h.evaluateHook = async (script) => { if (!changed && script.includes('"op":"measure"')) {
      changed = true;
      h.setGeometry({ bounds: { width: 900, height: 675 }, visible: { x: 0, y: 0, width: 900, height: 675 } });
      h.wc.enableDeviceEmulation({ screenPosition: 'desktop', screenSize: { width: 1200, height: 900 }, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 1, viewSize: { width: 1200, height: 900 }, scale: 0.75 });
      await wait(80);
    } };
    await successfulClick(h, el.ref, 'resize'); assert.equal(changed, true);
    const e = h.events.find(e => e.type === 'mouseDown'); assert.equal(e.x, 360); assert.equal(e.y, 255);
  }, { emulation: { width: 1600, height: 1200 } }));
  await test('unstable host geometry across every measurement refuses without mouseDown', () => withPage(html(button('unstable')), async h => {
    const el = await h.find('unstable'); let flip = false;
    h.evaluateHook = async script => { if (script.includes('"op":"measure"')) { flip = !flip; h.setGeometry({ bounds: { width: 800, height: 600 }, visible: { x: flip ? 1 : 0, y: 0, width: 799, height: 600 } }); } };
    await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /变化|稳定/);
  }));
  await test('zoom changes after native hover: fresh aim refuses before mouseDown', () => withPage(html(button('hover-zoom')), async h => {
    const el = await h.find('hover-zoom'); let changed = false;
    h.sendHook = event => { if (event.type === 'mouseMove' && !changed) { changed = true; h.wc.setZoomFactor(1.25); } };
    await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /悬停|变化/); assert.equal(changed, true);
  }));
  await test('overlay mutation after native mouseMove is rechecked before mouseDown', () => withPage(html(button('hover-mutation') + '<div id="overlay" style="position:absolute;left:100px;top:100px;width:160px;height:60px;z-index:5;background:red;display:none"></div>'), async h => {
    const el = await h.find('hover-mutation'); let changed = false;
    h.sendHook = event => { if (event.type === 'mouseMove' && !changed) { changed = true; void h.wc.executeJavaScript('document.getElementById("overlay").style.display="block"'); } };
    await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /遮住|遮挡/);
    assert.equal(changed, true);
  }));
  await test('real native mouseenter opens persistent overlay: dispatch guard blocks unsafe DOM input', () => withPage(html(button('hover-overlay') + '<div id="overlay" style="position:absolute;left:100px;top:100px;width:160px;height:60px;z-index:5;background:red;display:none"></div>', '', 'document.getElementById("hover-overlay").addEventListener("mouseenter",()=>{window.hoverSeen=true;document.getElementById("overlay").style.display="block"});'), async h => {
    const el = await h.find('hover-overlay');
    h.evaluateHook = async (script,out) => { if(script.includes('"op":"resolve"')) h.hoverTrace.push({found:out.found,hit:out.hit,hoverSeen:await h.wc.executeJavaScript('window.hoverSeen || false'),overlay:await h.wc.executeJavaScript('getComputedStyle(document.getElementById("overlay")).display')}); };
    h.hoverTrace=[];
    try { await refuses(h, () => h.input.click({ ref: el.ref, clickCount: 1 }), /遮住|遮挡|稳定|悬停/); } catch(e) { console.error('resolve/hover timeline='+JSON.stringify(h.hoverTrace)); throw e; }
    assert.ok(h.events.some(e => e.type === 'mouseMove'), 'actual native hover was dispatched');
    assert.equal(await h.evaluate('window.hoverSeen'), true, 'Chromium delivered mouseenter');
  }));
  await test('drag to clipped-out endpoint refuses without mouseDown', () => withPage(html(button('drag-start') + button('drag-end', 'position:absolute;left:640px;top:400px;width:120px;height:60px')), async h => {
    const snap = await h.snapshot(); const from = snap.elements.find(e => e.name === 'drag-start'); const to = snap.elements.find(e => e.name === 'drag-end');
    await refuses(h, () => h.input.drag({ from: { ref: from.ref }, to: { ref: to.ref } }), /可见区域/);
  }, { geometry: { bounds: { width: 800, height: 600 }, visible: { x: 0, y: 0, width: 400, height: 300 } } }));
  await test('type uses real native focus and insertText readback', () => withPage(html('<input id="edit" aria-label="Editable" value="old" style="position:absolute;left:100px;top:100px;width:240px;height:60px">'), async h => {
    const el = await h.find('Editable'); const out = await h.input.type({ ref: el.ref, text: 'native text 中文', replace: true, submit: false });
    assert.equal(out.valueMatches, true); assert.equal(out.valueAfter, 'native text 中文'); assert.equal(out.submitted, false); assert.equal(downCount(h), 1);
  }));
  await test('inner scrollJump bottom/top uses actual DOM container without native mouseDown', () => withPage(html('<div id="wheel" aria-label="Wheel container" style="position:absolute;left:40px;top:40px;width:320px;height:220px;overflow:auto;scroll-behavior:smooth"><div style="height:1400px;padding-top:350px">' + button('wheel-anchor', 'width:180px;height:60px') + '</div></div>'), async h => {
    await h.evaluate('document.getElementById("wheel").scrollTop=300');
    const el = await h.find('wheel-anchor');
    const bottom = await h.input.scroll({ direction: 'bottom', amount: 120, ref: el.ref });
    assert.equal(bottom.atBottom, true); assert.ok(bottom.scrollY > 1000); assert.match(bottom.scrollContainer, /Wheel|wheel/);
    const top = await h.input.scroll({ direction: 'top', amount: 120 });
    assert.equal(top.atTop, true); assert.equal(await h.evaluate('document.getElementById("wheel").scrollTop'), 0); assert.equal(await h.evaluate('scrollY'), 0);
    assert.equal(downCount(h), 0);
  }));
}

const uiHTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:100%;height:100%;font:14px Arial}#root{width:100%;height:100%}.browser-panel{height:100%;display:flex;flex-direction:column;overflow:hidden}.browser-tab-strip,.browser-toolbar,.browser-responsive-toolbar{height:38px;flex-shrink:0;display:flex;align-items:center;gap:4px}.browser-tabs{display:flex}.browser-canvas{flex:1;min-height:0;overflow:auto;scroll-behavior:smooth}.browser-canvas-content{width:max-content;min-width:100%;padding:16px}.browser-frame{position:relative;flex-shrink:0}.browser-page-clip{position:absolute;inset:0;overflow:hidden}.browser-page{position:relative}.browser-resize-handle{position:absolute}.browser-popover{position:absolute;z-index:5}
</style></head><body><div id="root"></div><script type="module">
import {React,createRoot} from '/vendor.js';import {BrowserPanel} from '/browser-panel.js';
window.uiError='';window.addEventListener('error',e=>window.uiError=e.message);window.addEventListener('unhandledrejection',e=>window.uiError=String(e.reason));
window.realDocumentHidden=document.hidden;Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});
const state={url:location.origin+'/fixture',title:'Local component fixture',error:null,loading:false,activeTabId:'fixture-tab',tabs:[{id:'fixture-tab',url:location.origin+'/fixture',title:'Fixture'}],desktopZoomFactor:1,presentation:{mode:'responsive',viewport:{width:1000,height:900},zoom:'100'}};
window.ui={payloads:[],completions:[],pending:[],defer:false,reveal:null,presentationChanges:[]};
const bridge={kind:'desktop',setViewport(payload){window.ui.payloads.push(JSON.parse(JSON.stringify(payload)));if(window.ui.defer)return new Promise(resolve=>window.ui.pending.push(()=>resolve({error:null})));return Promise.resolve({error:null});},onCanvasReveal(handler){window.ui.reveal=handler;return()=>{window.ui.reveal=null};},completeCanvasReveal(id){window.ui.completions.push(id);return Promise.resolve(true);},setPresentation(p){window.ui.presentationChanges.push(p);return Promise.resolve(state)}};
window.uiRoot=createRoot(document.getElementById('root'));window.uiRoot.render(React.createElement(BrowserPanel,{bridge,state}));
window.uiRequest=(id,x=.85,y=.8,tabId='fixture-tab')=>{window.uiTask=window.ui.reveal({id,tabId,x,y});return true};window.uiFlush=()=>{for(const resolve of window.ui.pending.splice(0))resolve();};window.uiReady=true;
</script></body></html>`;
async function startFixtureServer() {
  const panel = fs.readFileSync(path.join(ROOT, 'app/ui/src/browser-panel.js'), 'utf8').replace("'../vendor/vendor-deps.js'", "'/vendor.js'");
  const vendor = fs.readFileSync(path.join(ROOT, 'app/ui/vendor/vendor-deps.js'), 'utf8');
  const routes = new Map([['/', ['text/html;charset=utf-8', uiHTML]], ['/browser-panel.js', ['text/javascript;charset=utf-8', panel]], ['/vendor.js', ['text/javascript;charset=utf-8', vendor]], ['/fixture', ['text/html;charset=utf-8', '<title>Local placeholder only</title>']], ['/host', ['text/html;charset=utf-8', '<title>Isolated real browser host</title>']]]);
  server = http.createServer((req, res) => { const route = routes.get(req.url); res.writeHead(route ? 200 : 404, { 'Content-Type': route?.[0] || 'text/plain', 'Cache-Control': 'no-store' }); res.end(route?.[1] || 'Not found'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}
async function until(wc, expression, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await wc.executeJavaScript(expression, false)) return; await wait(20); }
  throw new Error('Timed out waiting for ' + expression + '; ' + await wc.executeJavaScript('window.uiError || ""'));
}
async function withUI(run) {
  const s = await isolatedSession();
  const win = guardWindow(new BrowserWindow({ show: false, width: 480, height: 500, useContentSize: true, frame: false, skipTaskbar: true, paintWhenInitiallyHidden: true,
    webPreferences: { session: s, sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false, devTools: false } }));
  const wc = win.webContents;
  try {
    await wc.loadURL('http://127.0.0.1:' + server.address().port + '/');
    await until(wc, '!!window.uiReady && !!window.ui?.reveal && window.ui.payloads.length > 0');
    await wait(100);
    await run(wc); assert.equal(win.isVisible(), false);
  } finally { if (!win.isDestroyed()) win.destroy(); await s.closeAllConnections(); }
}
async function componentTests() {
  if (!server) await startFixtureServer();
  await test('real BrowserPanel reveal instantly scrolls outer canvas and awaits setViewport', () => withUI(async wc => {
    const before = await wc.executeJavaScript('({frame:document.querySelector(".browser-frame").getBoundingClientRect().toJSON(),top:document.querySelector(".browser-canvas").scrollTop,left:document.querySelector(".browser-canvas").scrollLeft})');
    await wc.executeJavaScript('window.ui.defer=true;window.uiRequest("ui-awaited")');
    await until(wc, 'window.ui.pending.length > 0');
    const pending = await wc.executeJavaScript('({acks:window.ui.completions.slice(),top:document.querySelector(".browser-canvas").scrollTop,left:document.querySelector(".browser-canvas").scrollLeft})');
    assert.deepEqual(pending.acks, [], 'ack must not precede viewport application promise');
    assert.ok(pending.top > before.top || pending.left > before.left, 'real outer scroll changed');
    // A scheduled scroll update and a subsequent forced update can both be in flight.
    for (let i = 0; i < 12; i++) { await wc.executeJavaScript('window.uiFlush()'); await wait(30); if (await wc.executeJavaScript('window.ui.completions.length>0')) break; }
    await until(wc, 'window.ui.completions.length === 1');
    const after = await wc.executeJavaScript('(()=>{const f=document.querySelector(".browser-frame").getBoundingClientRect(),c=document.querySelector(".browser-canvas"),r=c.getBoundingClientRect(),x=f.x+.85*f.width,y=f.y+.8*f.height;return {acks:ui.completions,p:ui.payloads.at(-1),inside:x>=r.x&&x<r.x+c.clientWidth&&y>=r.y&&y<r.y+c.clientHeight,changes:ui.presentationChanges,frame:{width:f.width,height:f.height}}})()');
    assert.deepEqual(after.acks, ['ui-awaited']); assert.equal(after.inside, true); assert.equal(after.p.visible, true);
    assert.deepEqual(after.p.emulation, { width: 1000, height: 900 }); assert.deepEqual(after.frame, { width: before.frame.width, height: before.frame.height }); assert.deepEqual(after.changes, []);
  }));
  await test('real BrowserPanel invalid request releases nonce without scrolling', () => withUI(async wc => {
    const before = await wc.executeJavaScript('({top:document.querySelector(".browser-canvas").scrollTop,left:document.querySelector(".browser-canvas").scrollLeft})');
    await wc.executeJavaScript('window.uiRequest("ui-invalid",1.2,.8)'); await until(wc, 'window.ui.completions.length===1');
    assert.deepEqual(await wc.executeJavaScript('window.ui.completions'), ['ui-invalid']);
    assert.deepEqual(await wc.executeJavaScript('({top:document.querySelector(".browser-canvas").scrollTop,left:document.querySelector(".browser-canvas").scrollLeft})'), before);
  }));
  await test('real BrowserPanel unmount cancels awaited reveal and acknowledges only once', () => withUI(async wc => {
    await wc.executeJavaScript('window.ui.defer=true;window.uiRequest("ui-unmount")'); await until(wc, 'window.ui.pending.length>0');
    assert.deepEqual(await wc.executeJavaScript('window.ui.completions'), []);
    await wc.executeJavaScript('window.uiRoot.unmount()'); await until(wc, 'window.ui.completions.length===1');
    await wc.executeJavaScript('window.uiFlush()'); await wait(150);
    assert.deepEqual(await wc.executeJavaScript('window.ui.completions'), ['ui-unmount']);
    assert.equal(await wc.executeJavaScript('window.ui.payloads.at(-1).visible'), false);
  }));
}

// 2.1.1: actual production createEmbeddedBrowser, not a direct-input shim.
// Hosts stay natively hidden (no document.hidden/isVisible override). Guests use
// generated offline fixtures inside this runner's disposable profile.
async function withHost(page, run, presentation) {
  if (!server) await startFixtureServer();
  const mainSession = await isolatedSession();
  const hostOrigin = 'http://127.0.0.1:' + server.address().port;
  const win = guardWindow(new BrowserWindow({ show: false, frame: false, skipTaskbar: true, width: 1000, height: 800, useContentSize: true, paintWhenInitiallyHidden: true,
    webPreferences: { session: mainSession, sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false, devTools: false } }));
  const baselineFocus=BrowserWindow.getFocusedWindow();
  const calls={restore:0,show:0,focus:0};
  for (const name of Object.keys(calls)) win[name] = () => { calls[name]++; throw new Error('Background operation called host '+name); };
  await win.webContents.loadURL(hostOrigin+'/host');
  const handlers=new Map();
  const ipcMain={handle:(name,handler)=>handlers.set(name,handler),removeHandler:name=>handlers.delete(name)};
  const mod=await import(pathToFileURL(path.join(ROOT,'app/desktop/browser.mjs')).href);
  const nativeViews=[]; class DebugView extends WebContentsView { constructor(options){super(options);nativeViews.push(this);} }
  const browser=mod.createEmbeddedBrowser({window:win,appOrigin:hostOrigin,WebContentsView:DebugView,View,session,ipcMain,BrowserWindow,nativeImage,BrowserWindow: class extends BrowserWindow { constructor(options){super(options);guardWindow(this);} }});
  const dir=path.join(profile,'host-fixtures',randomUUID()); fs.mkdirSync(dir,{recursive:true});
  const filename=path.join(dir,'page.html'); fs.writeFileSync(filename,page);
  const url=pathToFileURL(filename).href;
  let wc;
  const events=[];
  try {
    if(presentation) browser.setPresentation(presentation);
    await browser.navigate(url); wc=browser.getWebContents(); assert.ok(wc);
    await until(wc, 'document.readyState === "complete" && !!window.stats', 4000);
    await wait(80);
    const original=wc.sendInputEvent.bind(wc);
    wc.sendInputEvent=event=>{events.push({...event});return original(event);};
    const h={win,wc,browser,events,calls,url,dir,
      evaluate:script=>wc.executeJavaScript(script,false),
      snapshot:async()=>{const out=await browser.snapshot();assert.equal(out.error,null);return out;},
      find:async name=>{const out=await browser.snapshot();assert.equal(out.error,null);const el=out.elements.find(el=>el.name===name);assert.ok(el,'host snapshot contains '+name);return el;},
      act:async args=>{const out=await browser.act(args);assert.equal(out.ok,true,out.error);assert.equal(out.result.visible,false);return out.result;},
      async navigateFile(name,page){const f=path.join(dir,name);fs.writeFileSync(f,page);await browser.navigate(pathToFileURL(f).href);await until(wc,'document.readyState === "complete" && !!window.stats',4000);await wait(60);}
    };
    await run(h);
    assert.equal(BrowserWindow.getFocusedWindow(),baselineFocus,'background input never activates a native window');
    assert.deepEqual(calls,{restore:0,show:0,focus:0});
    assert.equal(win.isVisible(),false);
    assert.equal(browser.getState().openRequested,0,'automation must never request panel reveal');
  } finally { browser.dispose(); if(!win.isDestroyed())win.destroy(); await mainSession.closeAllConnections(); }
}
async function hostRefuses(h,args,pattern){const before=h.events.filter(e=>e.type==='mouseDown').length;const out=await h.browser.act(args);assert.equal(out.ok,false);assert.match(out.error,pattern);assert.equal(h.events.filter(e=>e.type==='mouseDown').length,before,'unsafe action sent no mouseDown');}
async function hostTests(){
  await test('2.1.1 host background first navigation + snapshot retains independent full viewport',()=>withHost(html(button('host-first')),async h=>{
    assert.equal(h.win.isVisible(),false,'real hidden host; no visibility override');
    const snap=await h.snapshot();assert.equal(snap.visible,false);assert.deepEqual(snap.viewport.visibleRect,{x:0,y:0,width:snap.viewport.width,height:snap.viewport.height});
    assert.ok(snap.viewport.width>=320&&snap.viewport.height>=320);assert.equal(snap.elements[0].inPanel,true);
    const read=await h.browser.readPage();assert.equal(read.visible,false);assert.match(read.text,/host-first/);
    const el=await h.find('host-first');await h.act({action:'click',ref:el.ref});
    const clicks=await h.evaluate('window.stats.clicks');assert.equal(clicks.length,1);assert.equal(clicks[0].trusted,true);
  }));
  await test('2.1.1 host background type + press + pendingInputs + explicit submit verification',()=>withHost(html('<input id="edit" aria-label="Editable" value="old" style="position:absolute;left:100px;top:100px;width:240px;height:60px"><button id="save" style="position:absolute;left:100px;top:200px;width:160px;height:60px" onclick="window.saved=document.getElementById(\'edit\').value;record(\'save\',event)">Save</button>'),async h=>{
    const el=await h.find('Editable');const typed=await h.act({action:'type',ref:el.ref,text:'background 中文',replace:true});
    assert.equal(typed.valueMatches,true);assert.equal(typed.valueAfter,'background 中文');assert.equal(typed.submitted,false);assert.equal(typed.pendingInputs.length,1);
    const pressed=await h.act({action:'press',ref:el.ref,text:'!',keys:'End'});assert.equal(pressed.characters,1);assert.equal(await h.evaluate('document.getElementById("edit").value'),'background 中文!');
    const save=await h.find('Save');await h.act({action:'click',ref:save.ref});assert.equal(await h.evaluate('window.saved'),'background 中文!');
  }));
  await test('2.1.1 host background native wheel + inner scroll bottom/top report real movement',()=>withHost(html('<div id="wheel" aria-label="Wheel container" style="position:absolute;left:40px;top:40px;width:320px;height:220px;overflow:auto"><div style="height:1600px;padding-top:40px">'+button('wheel-anchor','width:180px;height:60px')+'</div></div>'),async h=>{
    await h.evaluate('document.getElementById("wheel").scrollTop=100');const anchor=await h.find('wheel-anchor');const down=await h.act({action:'scroll',ref:anchor.ref,direction:'down',amount:360});assert.ok(down.scrolledBy>0,'background scroll moved actual inner DOM');assert.ok(['native-wheel','hidden-scroll-fallback'].includes(down.scrollMethod));
    assert.ok(h.events.some(e=>e.type==='mouseWheel'));const bottom=await h.act({action:'scroll',direction:'bottom'});assert.equal(bottom.atBottom,true);
    const top=await h.act({action:'scroll',direction:'top'});assert.equal(top.atTop,true);assert.equal(await h.evaluate('document.getElementById("wheel").scrollTop'),0);
  }));
  await test('2.1.1 host background ref drag sends trusted native pointer path',()=>withHost(html(button('Drag start')+button('Drag end','position:absolute;left:500px;top:350px;width:160px;height:60px'),'','window.drag={moves:0};document.addEventListener("mousedown",e=>{if(e.target.textContent==="Drag start"){window.drag.started=e.isTrusted;window.drag.active=true}});document.addEventListener("mousemove",e=>{if(window.drag.active){window.drag.moves++;window.drag.trusted=e.isTrusted}});document.addEventListener("mouseup",e=>{if(window.drag.active){window.drag.end=e.target.textContent;window.drag.active=false}});'),async h=>{
    const snap=await h.snapshot();const from=snap.elements.find(e=>e.name==='Drag start');const to=snap.elements.find(e=>e.name==='Drag end');
    const out=await h.act({action:'drag',from:{ref:from.ref},to:{ref:to.ref}});assert.ok(out.steps>=6);const drag=await h.evaluate('window.drag');assert.equal(drag.started,true);assert.equal(drag.trusted,true);assert.ok(drag.moves>0);assert.ok(h.events.filter(e=>e.type==='mouseMove').length>=out.steps);assert.equal(drag.end,'Drag end');
  }));
  await test('2.1.1 host collapsed/zero panel + minimize event keep background viewport stable',()=>withHost(html(button('Still active')),async h=>{
    const first=await h.snapshot();h.browser.setViewport({x:0,y:0,width:0,height:0,visible:false});h.win.emit('minimize');
    const next=await h.snapshot();assert.deepEqual(next.viewport,first.viewport);assert.equal(next.visible,false);await h.act({action:'click',ref:next.elements[0].ref});
    assert.equal((await h.evaluate('window.stats.clicks')).length,1);
  }));
  await test('2.1.1 host hidden responsive viewport preserves device emulation',()=>withHost(html(button('Responsive','position:absolute;left:400px;top:300px;width:160px;height:80px')),async h=>{
    const snap=await h.snapshot();assert.equal(snap.viewport.width,1000);assert.equal(snap.viewport.height,700);await h.act({action:'click',ref:snap.elements[0].ref});assert.equal((await h.evaluate('window.stats.clicks'))[0].trusted,true);
  },{mode:'responsive',viewport:{width:1000,height:700},zoom:'100'}));
  await test('2.1.1 host background stale name/row/removed refs + blocking overlay never click',()=>withHost(html('<table style="margin:80px"><tr><td id="row">Invoice A</td><td>'+button('Safe target','width:160px;height:60px')+'</td></tr></table><div id="overlay" style="position:absolute;inset:0;background:#aaa;z-index:20;display:none"></div>'),async h=>{
    let el=await h.find('Safe target');await h.evaluate('document.getElementById("row").textContent="Invoice B"');await hostRefuses(h,{action:'click',ref:el.ref},/已经变|点错行/);
    el=await h.find('Safe target');await h.evaluate('document.getElementById("Safe target").textContent="Changed"');await hostRefuses(h,{action:'click',ref:el.ref},/已经变/);
    el=await h.find('Changed');await h.evaluate('document.getElementById("overlay").style.display="block"');await hostRefuses(h,{action:'click',ref:el.ref},/遮住|遮挡/);
    await h.evaluate('document.getElementById("overlay").style.display="none"');el=await h.find('Changed');await h.evaluate('document.getElementById("Safe target").remove()');await hostRefuses(h,{action:'click',ref:el.ref},/不再对应/);
    assert.equal((await h.evaluate('window.stats.clicks')).length,0);
  }));
  await test('2.1.1 host main document change rejects old refs until fresh snapshot',()=>withHost(html(button('Old page')),async h=>{
    const old=await h.find('Old page');await h.navigateFile('next.html',html(button('New page')));
    await hostRefuses(h,{action:'click',ref:old.ref},/snapshot|快照|网页已变化/);const fresh=await h.find('New page');await h.act({action:'click',ref:fresh.ref});assert.equal((await h.evaluate('window.stats.clicks'))[0].id,'New page');
  }));
  await test('2.1.1 host mid-action tab switch cancels before native mouseDown',()=>withHost(html(button('Original')),async h=>{
    const el=await h.find('Original');const evaluate=h.wc.executeJavaScript.bind(h.wc);let swapped=false;
    h.wc.executeJavaScript=async(...args)=>{const out=await evaluate(...args);if(!swapped){swapped=true;await h.browser.newTab();}return out;};
    await hostRefuses(h,{action:'click',ref:el.ref},/切换/);assert.equal((await evaluate('window.stats.clicks')).length,0);
  }));
  await test('2.1.1 host rejects concurrent snapshot while input lease is active',()=>withHost(html(button('Busy')),async h=>{
    const el=await h.find('Busy');const task=h.browser.act({action:'click',ref:el.ref});const snap=await h.browser.snapshot();assert.match(snap.error,/正在执行/);assert.equal((await task).ok,true);assert.equal((await h.evaluate('window.stats.clicks')).length,1);
  }));
  await test('2.1.1 host same URL reload clears pendingInputs and invalidates snapshot',()=>withHost(html('<input aria-label="Editable" id="edit" style="margin:100px;width:240px;height:60px">'),async h=>{
    const el=await h.find('Editable');await h.act({action:'type',ref:el.ref,text:'old value'});await h.wc.reload();await until(h.wc,'document.readyState === "complete" && !!window.stats',4000);await wait(100);const snap=await h.snapshot();assert.equal(snap.pendingInputs.length,0);assert.equal(await h.evaluate('document.getElementById("edit").value'),'');
  }));
  await test('2.1.1 host password pendingInputs never disclose values for type or press',()=>withHost(html('<input type="password" aria-label="Password" id="secret" style="margin:100px;width:240px;height:60px">'),async h=>{
    const el=await h.find('Password');const a=await h.act({action:'type',ref:el.ref,text:'private-abc'});assert.equal(a.valueHidden,true);assert.equal(a.pendingInputs[0].value,undefined);
    const b=await h.act({action:'press',ref:el.ref,text:'private-xyz',keys:'End'});assert.equal(b.pendingInputs[0].hidden,true);assert.equal(b.pendingInputs[0].value,undefined);assert.equal(JSON.stringify(b).includes('private'),false);
  }));
  await test('2.1.1 host press text tracks original field despite Tab and Enter is only attempted submit',()=>withHost(html('<input aria-label="First" id="first" style="position:absolute;left:100px;top:100px;width:240px;height:60px"><input aria-label="Second" id="second" style="position:absolute;left:100px;top:200px;width:240px;height:60px">'),async h=>{
    const el=await h.find('First');const out=await h.act({action:'press',ref:el.ref,text:'actual text',keys:'Tab'});assert.equal(out.pendingInputs[0].ref,el.ref);assert.equal(out.pendingInputs[0].value,'actual text');assert.equal(out.focusedElement.name,'Second');
    const typed=await h.act({action:'type',ref:el.ref,text:'save?',submit:true});assert.equal(typed.submitted,false);assert.equal(typed.submissionAttempted,true);assert.equal(typed.pendingInputs.length,1);
    const enter=await h.act({action:'press',ref:el.ref,keys:'Enter'});assert.equal(enter.pendingInputs.length,1);
  }));
  await test('2.1.1 host completed click navigation reports dispatched and requires verification',()=>withHost(html('<button id="go" style="margin:100px;width:160px;height:60px" onclick="location.href=\'destination.html\'">Go next</button>'),async h=>{
    fs.writeFileSync(path.join(h.dir,'destination.html'),html(button('Destination')));const el=await h.find('Go next');const result=await h.act({action:'click',ref:el.ref});assert.equal(result.pageChanged,true);assert.equal(result.dispatched,true);assert.equal(result.needsVerification,true);await until(h.wc,'document.readyState === "complete" && !!window.stats',4000);assert.match((await h.browser.readPage()).text,/Destination/);
  }));
  await test('2.1.1 host cancelled drag releases original mouse and never new tab',()=>withHost(html(button('Start')+button('End','position:absolute;left:500px;top:350px;width:160px;height:60px')),async h=>{
    const snap=await h.snapshot();const original=h.wc.sendInputEvent;let task;h.wc.sendInputEvent=event=>{original(event);if(event.type==='mouseDown'&&!task)task=h.browser.newTab();};
    const out=await h.browser.act({action:'drag',from:{ref:snap.elements[0].ref},to:{ref:snap.elements[1].ref}});assert.equal(out.ok,false);await task;assert.ok(h.events.some(e=>e.type==='mouseUp'),'original mouse released');assert.notEqual(h.browser.getWebContents(),h.wc);
  }));
  await test('2.1.1 host screenshot uses live page or explicit failure, never reloads fallback',()=>withHost(html('<canvas id="c" width="300" height="200"></canvas>','','const ctx=document.getElementById("c").getContext("2d");ctx.fillStyle="#00ff00";ctx.fillRect(0,0,300,200);'),async h=>{
    const count=BrowserWindow.getAllWindows().length;const before=await h.evaluate('document.getElementById("c").toDataURL()');const a=await h.browser.screenshot();if(a.ok){const image=nativeImage.createFromDataURL(a.result.image);const pixel=image.toBitmap();assert.ok(pixel[1]>200&&pixel[0]<50&&pixel[2]<50,'live canvas green is preserved');}else{assert.match(a.error,/截屏为空|绘制/);}assert.equal(await h.evaluate('document.getElementById("c").toDataURL()'),before);assert.equal(BrowserWindow.getAllWindows().length,count);
    const old=h.wc.capturePage;const oldDebugger=h.wc.debugger.sendCommand;h.wc.capturePage=async()=>{throw new Error('forced capture unavailable')};h.wc.debugger.sendCommand=async()=>{throw new Error('forced capture unavailable')};
    const b=await h.browser.screenshot();assert.equal(b.ok,false);assert.equal(BrowserWindow.getAllWindows().length,count,'no substitute renderer leaked');h.wc.capturePage=old;h.wc.debugger.sendCommand=oldDebugger;
  }));
  await test('2.1.1 hidden iframe wheel cancellation forbids scroll fallback',()=>withPage(html('<iframe id="frame" style="width:600px;height:400px;border:0" srcdoc="&lt;div id=wheel role=group tabindex=0 aria-label=\'Frame wheel\' style=\'width:400px;height:250px;overflow:auto\'&gt;&lt;div style=\'height:1500px\'&gt;inside&lt;/div&gt;&lt;/div&gt;"></iframe>'),async h=>{
    await wait(100);const script='document.getElementById("frame").contentWindow';await h.evaluate(script+'.addEventListener("wheel",e=>{'+script+'.cancelledWheel=true;e.preventDefault()},{passive:false})');const el=await h.find('Frame wheel');
    const old=h.wc.sendInputEvent.bind(h.wc);h.wc.sendInputEvent=event=>{if(event.type==='mouseWheel'){h.evaluate('(()=>{const w='+script+';w.dispatchEvent(new w.WheelEvent("wheel",{cancelable:true,deltaY:300}));})()').catch(error=>console.error(error));}old(event);};
    const out=await h.input.scroll({ref:el.ref,direction:'down',amount:300});assert.equal(await h.evaluate(script+'.cancelledWheel'),true);assert.equal(out.scrollMethod,'native-wheel');assert.equal(out.scrolledBy,0);
  },{allowScrollFallback:true}));

}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  api = await import(pathToFileURL(path.join(ROOT, 'app/shared/browser-input.mjs')).href);
  for (const relative of ['app/shared/browser-input.mjs', 'app/desktop/browser.mjs', 'app/desktop/preload.cjs', 'app/ui/src/browser-panel.js']) sourceHashes[relative] = createHash('sha256').update(fs.readFileSync(path.join(ROOT, relative))).digest('hex');
  console.log('Electron ' + process.versions.electron + ', Chromium ' + process.versions.chrome + ', hidden isolated userData ' + profile);
  await sharedTests();
  await componentTests();
  await hostTests();
}).catch(error => { results.push({ name: 'harness initialization', passed: false, error: error.stack }); console.error(error); }).finally(async () => {
  for (const win of liveWindows) if (!win.isDestroyed()) win.destroy();
  if (server) await new Promise(resolve => server.close(resolve));
  const passed = results.filter(r => r.passed).length;
  const report = { electron: process.versions.electron, chromium: process.versions.chrome, passed, failed: results.length - passed, total: results.length, sourceHashes, profile, results };
  console.log(`TOTAL ${passed}/${results.length} PASS; ${report.failed} FAIL`);
  if (process.env.BROWSER_INPUT_REPORT) fs.writeFileSync(process.env.BROWSER_INPUT_REPORT, JSON.stringify(report, null, 2));
  // Remove only the directory this exact test created. Windows may keep Chromium files
  // locked until app.exit; retaining this disposable isolated directory is harmless.
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  app.exit(report.failed ? 1 : 0);
});

} // Electron branch
