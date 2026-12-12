// 2.0.9 independent host/preload/UI bridge tests. No Electron, browser, network or dist writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../app/', import.meta.url));
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const presentation = { mode: 'responsive', viewport: { width: 1000, height: 600 }, zoom: '100' };
const area = { x: 100, y: 100, width: 1000, height: 600, visible: true, clip: { x: 100, y: 100, width: 300, height: 500 }, emulation: { width: 1000, height: 600 } };
const revealedArea = { ...area, x: -500 };
let passed = 0;
async function test(name, run) { await run(); passed++; console.log('PASS ' + name); }

function mainHarness() {
  const handlers = new Map();
  const ipcMain = { handle: (name, run) => handlers.set(name, run), removeHandler: name => handlers.delete(name) };
  class Contents extends EventEmitter {
    constructor(main = false) { super(); this.url = main ? 'http://127.0.0.1:12345/' : ''; this.destroyed = false; this.zoom = 1; this.events = []; this.mainFrame = { url: this.url }; this.mainFrame.top = this.mainFrame; this.navigationHistory = { getActiveIndex: () => 0, getEntryAtIndex: () => null }; }
    isDestroyed() { return this.destroyed; } getZoomFactor() { return this.zoom; } setZoomFactor(value) { this.zoom = value; }
    getURL() { return this.url; } getTitle() { return 'test page'; } isLoadingMainFrame() { return false; } isLoading() { return false; }
    getUserAgent() { return 'Browser Harness-Gemini/2.0.8'; } setUserAgent() {} setWindowOpenHandler() {}
    enableDeviceEmulation() {} disableDeviceEmulation() {} invalidate() {} stop() {}
    async loadURL(url) { this.url = url; this.mainFrame.url = url; this.emit('did-navigate', {}, url); this.emit('did-stop-loading'); }
    close() { this.destroyed = true; this.emit('destroyed'); }
    send(channel, payload) { this.messages ??= []; this.messages.push({ channel, payload }); this.onSend?.(channel, payload); }
    focus() {}
    sendInputEvent(event) { this.events.push(event); } insertText(text) { this.text = text; }
    async executeJavaScript(script) {
      const request = JSON.parse(script);
      if (request.op === 'measure') return { width: 1000, height: 600 };
      if (request.op === 'snapshot') return { url: this.url, title: 'test', viewport: { width: 1000, height: 600, scrollX: 0, scrollY: 0, scrollWidth: 1000, scrollHeight: 600, visibleRect: request.visibleRect }, elements: [{ ref: 'h1', role: 'button', tag: 'button', name: 'Go', x: 800, y: 300, width: 20, height: 20, inPanel: false }, { ref: 'h2', role: 'button', tag: 'button', name: 'offscreen', x: 800, y: 900, width: 20, height: 20, inViewport: false, inPanel: false }], truncated: false };
      return {};
    }
  }
  class NativeView { constructor(options) { assert.equal(options?.webPreferences?.preload, undefined, 'guest must never receive the app preload bridge'); this.webContents = new Contents(); } setVisible(value) { this.visible = value; } setBounds(value) { this.bounds = value; } getBounds() { return this.bounds; } setBackgroundColor() {} setBorderRadius() {} addChildView() {} }
  const main = new Contents(true);
  const window = new EventEmitter();
  Object.assign(window, { webContents: main, shown: true, minimized: false, destroyed: false, isDestroyed() { return this.destroyed; }, isVisible() { return this.shown; }, isMinimized() { return this.minimized; }, restore() { this.minimized = false; }, getContentBounds: () => ({ width: 1280, height: 800 }), contentView: { addChildView() {}, removeChildView() {} } });
  const sharedSession = new EventEmitter();
  Object.assign(sharedSession, { setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, setDevicePermissionHandler() {}, setDisplayMediaRequestHandler() {}, setProxy: async () => {}, webRequest: { onBeforeRequest() {}, onCompleted() {}, onErrorOccurred() {} } });
  let inputOptions;
  let inputAction = async () => ({ action: 'click' });
  const code = read('desktop/browser.mjs').replace(/^import .*;\r?\n/gm, '').replace(/^export \{.*;\r?\n/gm, '').replace(/^export /gm, '');
  const context = vm.createContext({ console, URL, randomUUID, fs, path, setTimeout, clearTimeout, queueMicrotask, defaultPresentation: () => presentation, readPresentation: () => presentation, normalizePresentation: value => value, savePresentation() {}, validLogicalViewport: () => true, installContextMenu() {}, handleWindowsZoomIn() {}, createDebuggerSession() {}, browserUrlAllowed: value => /^https?:|^about:/.test(value), isPrivateWebUrl: () => false, normalizeBrowserInput: value => value, isLocalFileUrl: value => /^file:/.test(value), createBrowserNetworkPolicy: () => ({ originOf: value => new URL(value).origin, close() {} }), createOfflineProxy: () => ({ close: async () => {} }), createLocalRoot: () => null, localFileInRoot: () => false, MAX_SNAPSHOT_ELEMENTS: 120, REF_PATTERN: /^h[1-9][0-9]{0,3}$/, pageScript: (op, extra = {}) => JSON.stringify({ op, ...extra }), pageVisibleRect: (geometry, page) => ({ x: geometry.visible.x * page.width / geometry.bounds.width, y: geometry.visible.y * page.height / geometry.bounds.height, width: geometry.visible.width * page.width / geometry.bounds.width, height: geometry.visible.height * page.height / geometry.bounds.height }), createBrowserInput: options => { inputOptions = options; return { click: normalized => inputAction(options, normalized) }; }, normalizeRequest: value => ({ ...value, kind: value.action, keys: [] }) });
  vm.runInContext(code + '\nglobalThis.createHost = createEmbeddedBrowser;', context);
  const browser = context.createHost({ window, appOrigin: 'http://127.0.0.1:12345', WebContentsView: NativeView, View: NativeView, session: { fromPartition: () => sharedSession }, ipcMain, presentationPath: '' });
  const trusted = { sender: main, senderFrame: main.mainFrame };
  return { browser, main, window, handlers, trusted, get inputOptions() { return inputOptions; }, setAction(run) { inputAction = run; }, async ready() { await browser.navigate('https://example.com/'); browser.setViewport(area); await browser.snapshot(); }, complete(event, ...args) { return handlers.get('harness:browser-canvas-reveal-complete')(event, ...args); } };
}

await test('main trusted frame + nonce + forced viewport acknowledgement', async () => {
  const host = mainHarness();
  try {
    await host.ready();
    const sent = deferred(); host.main.onSend = (channel, payload) => { if (channel === 'harness:browser-canvas-reveal') sent.resolve(payload); };
    host.setAction(async input => { assert.deepEqual(plain(input.getGeometry().visible), { x: 0, y: 0, width: 300, height: 500 }); assert.equal(await input.reveal({ x: 0.8, y: 0.5 }), true); assert.equal(input.getGeometry().visible.x, 600); return { action: 'click' }; });
    const result = host.browser.act({ action: 'click', ref: 'h1' });
    const request = await sent.promise;
    assert.match(request.id, /^[0-9a-f-]{36}$/);
    assert.equal(request.tabId, host.browser.getState().activeTabId);
    assert.equal(host.complete({ sender: {}, senderFrame: host.main.mainFrame }, request.id), false);
    assert.equal(host.complete({ sender: host.main, senderFrame: { url: host.main.getURL() } }, request.id), false);
    assert.equal(host.complete({ sender: host.main, senderFrame: { url: 'https://evil.test/' } }, request.id), false);
    assert.equal(host.complete(host.trusted, randomUUID()), false);
    assert.equal(host.complete(host.trusted, request.id, 'extra'), false);
    host.browser.setViewport(revealedArea);
    assert.equal(host.complete(host.trusted, request.id), true);
    assert.equal((await result).ok, true);
    assert.equal(host.complete(host.trusted, request.id), false);
  } finally { host.browser.dispose(); }
});

await test('main refuses acknowledgement without new setViewport / invalid reveal point', async () => {
  const host = mainHarness();
  try {
    await host.ready(); const sent = deferred(); host.main.onSend = (channel, payload) => { if (channel.endsWith('canvas-reveal')) sent.resolve(payload); };
    host.setAction(async input => { assert.equal(await input.reveal({ x: NaN, y: 0 }), false); assert.equal(await input.reveal({ x: 2, y: 0 }), false); assert.equal(await input.reveal({ x: 0.8, y: 0.5, extra: true }), false); assert.equal(await input.reveal({ x: 0.8, y: 0.5 }), false); return {}; });
    const act = host.browser.act({ action: 'click', ref: 'h1' }); const request = await sent.promise;
    assert.equal(host.complete(host.trusted, request.id), false); assert.equal((await act).ok, true);
  } finally { host.browser.dispose(); }
});

await test('main 1200ms timeout and destruction cleanup', async () => {
  const host = mainHarness();
  try {
    await host.ready();
    host.setAction(async input => { assert.equal(await input.reveal({ x: 0.8, y: 0.5 }), false); return {}; });
    const keepAlive = setInterval(() => {}, 100); const start = Date.now();
    try { assert.equal((await host.browser.act({ action: 'click', ref: 'h1' })).ok, true); } finally { clearInterval(keepAlive); }
    assert.ok(Date.now() - start >= 1100 && Date.now() - start < 1900);
    const sent = deferred(); host.main.onSend = (channel, payload) => { if (channel.endsWith('canvas-reveal')) sent.resolve(payload); };
    const act = host.browser.act({ action: 'click', ref: 'h1' }); await sent.promise; host.browser.dispose();
    assert.equal((await act).ok, false);
    assert.equal(host.handlers.has('harness:browser-canvas-reveal-complete'), false);
  } finally { host.browser.dispose(); }
});

await test('main pending reveal immediately cancels on tab switch, hidden window or guest destruction', async () => {
  for (const mode of ['switch', 'hide', 'destroy']) {
    const host = mainHarness();
    try {
      await host.ready(); const sent = deferred(); host.main.onSend = (channel, payload) => { if (channel.endsWith('canvas-reveal')) sent.resolve(payload); };
      host.setAction(async input => { assert.equal(await input.reveal({ x: 0.8, y: 0.5 }), false); return {}; });
      const act = host.browser.act({ action: 'click', ref: 'h1' }); const request = await sent.promise;
      const start = Date.now();
      if (mode === 'switch') await host.browser.newTab('https://example.org/');
      else if (mode === 'hide') { host.window.shown = false; host.window.emit('hide'); }
      else host.browser.getWebContents().close();
      await act; assert.ok(Date.now() - start < 400, 'must not wait for the nonce timeout');
      assert.equal(host.complete(host.trusted, request.id), false);
    } finally { host.browser.dispose(); }
  }
});

await test('main every send/text/evaluate allows background and validates original tab/guest', async () => {
  const host = mainHarness();
  try {
    await host.ready();
    const original = host.browser.getState().activeTabId;
    host.setAction(async input => {
      host.window.shown = false;
      assert.deepEqual(plain(input.getGeometry().visible), { x: 0, y: 0, width: 1000, height: 600 });
      input.sendInput({ type: 'keyDown', keyCode: 'A' });
      input.insertText('background text');
      host.window.shown = true; host.browser.setViewport(area);
      assert.throws(() => input.sendInput({ type: 'mouseDown', x: 800, y: 300 }), /可见区域/);
      const next = await host.browser.newTab('https://example.org/');
      assert.notEqual(next.activeTabId, original);
      assert.throws(() => input.getGeometry(), /切换/);
      assert.throws(() => input.sendInput({ type: 'keyDown', keyCode: 'A' }), /切换/);
      assert.throws(() => input.insertText('secret'), /切换/);
      await assert.rejects(input.evaluate('{}'), /切换/);
      return {};
    });
    assert.equal((await host.browser.act({ action: 'click', ref: 'h1' })).ok, false);
    assert.equal(host.browser.getWebContents(original).events.length, 2);
    host.browser.activateTab(original); host.browser.setViewport(area); await host.browser.snapshot();
    const guest = host.browser.getWebContents();
    host.setAction(async input => { guest.close(); assert.throws(() => input.getGeometry(), /切换/); return {}; });
    assert.equal((await host.browser.act({ action: 'click', ref: 'h1' })).ok, false);
  } finally { host.browser.dispose(); }
});

await test('main snapshot receives page-space visibleRect; preserves inViewport and inPanel', async () => {
  const host = mainHarness();
  try {
    await host.ready();
    const value = await host.browser.snapshot();
    assert.equal(value.error, null);
    assert.deepEqual(plain(value.viewport.visibleRect), { x: 0, y: 0, width: 300, height: 500 });
    assert.equal(value.elements[0].inPanel, false); assert.equal(value.elements[0].inViewport, undefined);
    assert.equal(value.elements[1].inViewport, false);
    host.window.shown = false;
    const hidden = await host.browser.snapshot();
    assert.deepEqual(plain(hidden.viewport.visibleRect), { x: 0, y: 0, width: 1000, height: 600 });
    assert.equal(hidden.visible, false);
  } finally { host.browser.dispose(); }
});

function preloadHarness() {
  const ipc = new EventEmitter(); const calls = []; const windowEvents = new Map(); let api;
  let reply;
  ipc.invoke = async (...args) => { calls.push(args); return typeof reply === 'function' ? reply(...args) : reply; };
  ipc.send = () => {};
  const context = vm.createContext({ console, require: name => { assert.equal(name, 'electron'); return { contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'harnessDesktop'); api = value; } }, ipcRenderer: ipc, webFrame: {} }; }, process: { platform: 'darwin' }, setTimeout, clearTimeout, window: { addEventListener: (name, run) => windowEvents.set(name, run) } });
  vm.runInContext(read('desktop/preload.cjs'), context);
  return { ipc, calls, api, windowEvents, setReply(value) { reply = value; }, emit(payload) { ipc.emit('harness:browser-canvas-reveal', {}, payload); } };
}
await test('preload validated frozen request + issued nonce only + duplicate protection', async () => {
  const bridge = preloadHarness(); bridge.setReply(true);
  const seen = []; const off = bridge.api.browser.onCanvasReveal(request => { seen.push(request); });
  const request = { id: randomUUID(), tabId: randomUUID(), x: 0.8, y: 0.5 };
  bridge.emit({ ...request, x: NaN }); bridge.emit({ ...request, x: 1.1 }); bridge.emit({ ...request, extra: true }); bridge.emit({ ...request, tabId: 'bad' });
  assert.equal(seen.length, 0);
  assert.equal(await bridge.api.browser.completeCanvasReveal(request.id), false); assert.equal(bridge.calls.length, 0);
  bridge.emit(request); bridge.emit(request);
  assert.equal(seen.length, 1); assert.equal(Object.isFrozen(seen[0]), true); assert.equal(seen[0].sender, undefined);
  assert.equal(await bridge.api.browser.completeCanvasReveal(request.id), true);
  assert.deepEqual(bridge.calls[0], ['harness:browser-canvas-reveal-complete', request.id]);
  assert.equal(await bridge.api.browser.completeCanvasReveal(request.id), false);
  off(); const noListener = { ...request, id: randomUUID() }; bridge.emit(noListener); await flush();
  assert.equal(bridge.calls.length, 2);
  bridge.windowEvents.get('beforeunload')();
});

await test('preload snapshot validates and freezes floating visibleRect/inPanel', async () => {
  const bridge = preloadHarness();
  const result = { url: 'https://example.com/', title: 'test', truncated: false, error: null, viewport: { width: 1000, height: 600, scrollX: 0, scrollY: 0, scrollWidth: 1000, scrollHeight: 600, visibleRect: { x: 600.25, y: 0.125, width: 300.5, height: 500.25 } }, elements: [{ ref: 'h1', role: 'button', tag: 'button', name: 'Go', x: 800, y: 300, width: 20, height: 20, inPanel: true }, { ref: 'h2', role: 'button', tag: 'button', name: 'offscreen', x: 800, y: 900, width: 20, height: 20, inViewport: false, inPanel: false }] };
  bridge.setReply(result); const value = await bridge.api.browser.snapshot();
  assert.deepEqual(plain(value.viewport.visibleRect), result.viewport.visibleRect); assert.equal(Object.isFrozen(value.viewport.visibleRect), true);
  assert.equal(value.elements[0].inPanel, true); assert.equal(value.elements[1].inPanel, false); assert.equal(value.elements[1].inViewport, false);
  bridge.setReply({ ...result, viewport: { ...result.viewport, visibleRect: { ...result.viewport.visibleRect, width: Infinity } } }); await assert.rejects(bridge.api.browser.snapshot());
  bridge.setReply({ ...result, elements: [{ ...result.elements[0], inPanel: 'true' }] }); await assert.rejects(bridge.api.browser.snapshot());
  bridge.windowEvents.get('beforeunload')();
});

function uiHarness({ blocked = false, tabId = randomUUID(), rafSuspended = false } = {}) {
  const layoutEffects = []; const refs = []; const listeners = new Map(); const frames = new Map(); let seq = 0;
  const state = { url: 'https://example.com/', error: null, tabs: [{ id: tabId, url: 'https://example.com/', title: 'test', loading: false, error: null }], activeTabId: tabId, presentation, desktopZoomFactor: 1 };
  const canvas = { isConnected: true, clientWidth: 300, clientHeight: 500, clientLeft: 0, clientTop: 0, scrollWidth: 1032, scrollHeight: 632, scrollLeft: 0, scrollTop: 0, getBoundingClientRect: () => ({ x: 100, y: 100, width: 300, height: 500, right: 400, bottom: 600 }), addEventListener: (name, run) => listeners.set(name, run), removeEventListener: name => listeners.delete(name), scrollTo(value) { this.scrollLeft = value.left; this.scrollTop = value.top; this.scrolls ??= []; this.scrolls.push(value); listeners.get('scroll')?.(); } };
  const frame = { isConnected: true, getBoundingClientRect() { return { x: 116 - canvas.scrollLeft, y: 116 - canvas.scrollTop, width: 1000, height: 600, right: 1116 - canvas.scrollLeft, bottom: 716 - canvas.scrollTop }; } };
  const calls = []; const completions = []; let reveal; let pendingViewport = null;
  const bridge = { setViewport(payload) { calls.push(plain(payload)); return pendingViewport?.promise ?? Promise.resolve({ error: null }); }, onCanvasReveal(run) { reveal = run; return () => { reveal = null; }; }, completeCanvasReveal: async id => { completions.push(id); return true; }, kind: 'desktop' };
  const React = { useRef: value => { const ref = { current: value }; refs.push(ref); return ref; }, useState: init => [typeof init === 'function' ? init() : init, () => {}], useCallback: run => run, useEffect() {}, useLayoutEffect: run => layoutEffects.push(run) };
  const requestAnimationFrame = run => { const id = ++seq; if (!rafSuspended) frames.set(id, setTimeout(() => { frames.delete(id); run(); }, 0)); return id; };
  const cancelAnimationFrame = id => { clearTimeout(frames.get(id)); frames.delete(id); };
  const observer = class { observe() {} disconnect() {} };
  const context = vm.createContext({ console, React, jsx: (tag, props) => ({ tag, props }), jsxs: (tag, props) => ({ tag, props }), localStorage: { getItem: () => null }, setTimeout, clearTimeout, requestAnimationFrame, cancelAnimationFrame, ResizeObserver: observer, MutationObserver: observer, document: { hidden: false, body: {}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }, window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} }, ...Object.fromEntries(['Bug', 'Check', 'ChevronDown', 'ChevronLeft', 'ChevronRight', 'CircleAlert', 'Earth', 'Ellipsis', 'ExternalLink', 'FolderOpen', 'GripHorizontal', 'GripVertical', 'LoaderCircle', 'PanelRightClose', 'Plus', 'RefreshCw', 'RotateCcw', 'X'].map(key => [key, key])) });
  const code = read('ui/src/browser-panel.js').replace(/^import \{[\s\S]*?\} from .*;\r?\n/m, '').replace(/^export /gm, '');
  vm.runInContext(code + '\nglobalThis.Panel = BrowserPanel;', context);
  context.Panel({ bridge, state, blocked });
  refs[0].current = canvas; refs[1].current = frame;
  const cleanup = layoutEffects.map(run => run()).filter(value => typeof value === 'function');
  return { canvas, calls, completions, state, context, tabId, get reveal() { return reveal; }, holdViewport() { pendingViewport = deferred(); return pendingViewport; }, cleanup() { for (const run of cleanup.reverse()) run(); for (const timer of frames.values()) clearTimeout(timer); } };
}

await test('UI outer canvas instant scroll + forced awaited viewport even when deduplicated', async () => {
  const ui = uiHarness();
  try {
    await flush();
    const held = ui.holdViewport(); const id = randomUUID(); const act = ui.reveal({ id, tabId: ui.tabId, x: 0.8, y: 0.5 });
    await wait(40);
    assert.equal(ui.completions.length, 0, 'must not acknowledge before setViewport completes');
    assert.ok(ui.canvas.scrollLeft > 0); assert.equal(ui.canvas.scrolls[0].behavior, 'instant');
    const last = ui.calls.at(-1); assert.equal(last.width, 1000); assert.equal(last.height, 600); assert.deepEqual(last.emulation, { width: 1000, height: 600 });
    held.resolve({ error: null }); await act;
    assert.deepEqual(ui.completions, [id]);
    const before = ui.calls.length; const id2 = randomUUID(); await ui.reveal({ id: id2, tabId: ui.tabId, x: 0.8, y: 0.5 });
    assert.equal(ui.calls.length, before + 1, 'in-panel point must still force a fresh IPC'); assert.deepEqual(ui.completions, [id, id2]);
    assert.equal(ui.state.presentation.zoom, '100'); assert.equal(ui.state.presentation.mode, 'responsive');
  } finally { ui.cleanup(); }
});

await test('UI inactive/blocked/no-page fails with acknowledgement and no scrolling', async () => {
  for (const mode of ['inactive', 'blocked', 'empty']) {
    const ui = uiHarness({ blocked: mode === 'blocked' });
    try {
      if (mode === 'empty') ui.state.url = '';
      const id = randomUUID(); await ui.reveal({ id, tabId: mode === 'inactive' ? randomUUID() : ui.tabId, x: 0.8, y: 0.5 });
      assert.deepEqual(ui.completions, [id]); assert.equal(ui.canvas.scrollLeft, 0);
    } finally { ui.cleanup(); }
  }
});

await test('UI suspended animation frames are bounded; IPC timeout/unmount cannot scroll late', async () => {
  const ui = uiHarness({ rafSuspended: true });
  try { const start = Date.now(); await ui.reveal({ id: randomUUID(), tabId: ui.tabId, x: 0.8, y: 0.5 }); assert.ok(Date.now() - start < 400); assert.equal(ui.completions.length, 1); }
  finally { ui.cleanup(); }
  const timed = uiHarness();
  try { await flush(); timed.holdViewport(); const id = randomUUID(); const start = Date.now(); await timed.reveal({ id, tabId: timed.tabId, x: 0.8, y: 0.5 }); assert.ok(Date.now() - start >= 800 && Date.now() - start < 1150); assert.deepEqual(timed.completions, [id]); }
  finally { timed.cleanup(); }
  const closed = uiHarness(); await flush(); const held = closed.holdViewport(); const id = randomUUID(); const pending = closed.reveal({ id, tabId: closed.tabId, x: 0.8, y: 0.5 }); await wait(20); closed.cleanup(); const left = closed.canvas.scrollLeft; held.resolve({ error: null }); await pending; assert.equal(closed.canvas.scrollLeft, left); assert.ok(closed.completions.includes(id));
});
console.log(`PASS ${passed} browser-canvas bridge tests`);
