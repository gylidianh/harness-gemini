import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { pathToFileURL, fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url)).replace(/[/\\]$/, '');
const source = relative => fs.readFileSync(`${root}/${relative}`, 'utf8').replace(/\r\n/g, '\n');
const checks = [];
const check = async (name, fn) => { await fn(); checks.push(name); console.log(`PASS ${name}`); };
const { normalizeBrowserPayload } = await import(pathToFileURL(`${root}/app/server/browser-bridge.mjs`).href);
const page = { url: 'https://example.com/', title: 'fixture', text: 'fixture page', links: [], truncated: false, error: null, visible: false, hiddenReason: 'fixture collapsed panel' };
const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollWidth: 800, scrollHeight: 600, visibleRect: { x: 0, y: 0, width: 800, height: 600 } };
const pendingInputs = [{ ref: 'h1', role: 'textbox', name: 'field', value: 'draft' }];
const snap = { ...page, viewport, elements: [], pendingInputs };
const actResult = { action: 'type', url: page.url, visible: false, hiddenReason: page.hiddenReason, characters: 5, pendingInputs, hitVerified: true };
const shotResult = { url: page.url, title: page.title, image: 'data:image/png;base64,AAAA', width: 800, height: 600, bytes: 3, visible: false, hiddenReason: page.hiddenReason };
await check('server normalization preserves false visibility for every action and pending inputs', () => {
  for (const action of ['open', 'navigate', 'read', 'snapshot', 'act', 'screenshot']) {
    const result = action === 'snapshot' ? snap : action === 'act' ? actResult : action === 'screenshot' ? shotResult : page;
    const normalized = normalizeBrowserPayload(action, { ok: true, result });
    assert.equal(normalized.visible, false, action);
    assert.equal(normalized.hiddenReason, page.hiddenReason, action);
    if (['snapshot', 'act'].includes(action)) assert.equal(normalized.pendingInputs[0].value, 'draft');
  }
  assert.equal(normalizeBrowserPayload('read', { ok: true, result: { ...page, visible: undefined } }).visible, undefined);
});
const app = source('app/ui/src/app.js');
const handlerStart = app.indexOf('    async ({ id, action, args }) => {');
const handlerEnd = app.indexOf('\n    [revealBrowserPanel],', handlerStart);
assert.ok(handlerStart >= 0 && handlerEnd > handlerStart);
const handlerCode = app.slice(handlerStart, handlerEnd).trim().replace(/,$/, '');
await check('UI automation runs with document.hidden and never reveals or waits for visibility', async () => {
  for (const action of ['navigate', 'read', 'snapshot', 'act', 'screenshot', 'open']) {
    const calls = [];
    let reply;
    const bridge = {
      navigate: async () => { calls.push('navigate'); return page; },
      getState: async () => { calls.push('getState'); return page; },
      readPage: async () => { calls.push('readPage'); return page; },
      snapshot: async () => { calls.push('snapshot'); return { ...snap, extra: { visible: false, pendingInputs } }; },
      act: async () => { calls.push('act'); return { ok: true, result: { ...actResult, extra: { pendingInputs } } }; },
      screenshot: async () => { calls.push('screenshot'); return { ok: true, result: shotResult }; },
      visibility: async () => { calls.push('visibility'); return { visible: false, hiddenReason: page.hiddenReason }; },
    };
    const fn = vm.runInNewContext(`(${handlerCode})`, {
      document: { hidden: true }, browserBridgeRef: { current: bridge },
      revealBrowserPanel: () => calls.push('reveal'),
      api: { browserResult: async (_id, payload) => { reply = payload; } },
    });
    await fn({ id: 'fixture', action, args: { url: page.url } });
    assert.equal(reply.ok, true, action);
    assert.equal(calls.includes('reveal'), action === 'open', action);
    assert.equal(calls.includes('visibility'), action === 'open', action);
    assert.equal(reply.result.visible, false, action);
    if (['snapshot', 'act'].includes(action)) assert.equal(reply.result.pendingInputs[0].value, 'draft');
  }
});
await check('development preview rejects unsupported read/navigation without opening the panel', async () => {
  const calls = [];
  let reply;
  const fn = vm.runInNewContext(`(${handlerCode})`, {
    browserBridgeRef: { current: { kind: 'web-preview', navigate: async () => calls.push('navigate') } },
    revealBrowserPanel: () => calls.push('reveal'), api: { browserResult: async (_id, payload) => { reply = payload; } },
  });
  await fn({ id: 'fixture', action: 'navigate', args: { url: page.url } });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /桌面版/);
  assert.equal(calls.length, 0);
});
const panel = source('app/ui/src/browser-panel.js');
await check('cached openRequested state does not reveal panel; fresh explicit request does', () => {
  const start = panel.indexOf('    const handleState = (incoming) => {');
  const end = panel.indexOf('\n\n    const unsubscribe =', start);
  const calls = [];
  const state = { current: null };
  const fn = vm.runInNewContext(`(() => { ${panel.slice(start, end)}; return handleState; })()`, {
    active: true, EMPTY_BROWSER_STATE: {}, desktopBrowser: false, setState: () => {},
    lastOpenRequestedRef: state, onOpenRequested: () => calls.push('open'),
  });
  fn({ openRequested: 5 }); fn({ openRequested: 5 });
  assert.equal(calls.length, 0);
  fn({ openRequested: 6 });
  assert.equal(calls.length, 1);
  fn({ openRequested: 5 }); fn({ openRequested: 6 });
  assert.equal(calls.length, 1);
  fn({ openRequested: 7 });
  assert.equal(calls.length, 2);
});
await check('hidden viewport synchronization preserves measured bounds and completes IPC without rAF', async () => {
  const start = panel.indexOf('    let rafId;\n    let syncTimer;');
  const end = panel.indexOf('\n    const forceResync', start);
  const frame = { x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const previous = { x: 20, y: 30, width: 800, height: 600, visible: true, clip: { x: 20, y: 30, width: 800, height: 600 }, emulation: null };
  const payloads = [];
  let rafCalls = 0;
  const viewportRef = { current: previous };
  const sync = vm.runInNewContext(`(() => { ${panel.slice(start, end)}; return { syncViewport, scheduleSync }; })()`, {
    frameRef: { current: { getBoundingClientRect: () => frame } },
    canvasRef: { current: { getBoundingClientRect: () => frame, clientWidth: 0, clientHeight: 0 } },
    stateRef: { current: { url: page.url, error: null } }, blocked: true, document: { hidden: true },
    computeClippedBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
    rectsIntersect: () => false, isOccludedByOverlay: () => false,
    lastViewportSentRef: viewportRef, isResponsive: false, presentationRef: { current: {} },
    bridge: { setViewport: async payload => { payloads.push(payload); return {}; } },
    setTimeout, clearTimeout, cancelAnimationFrame: () => {}, requestAnimationFrame: () => { rafCalls++; throw new Error('hidden rAF must not be used'); },
  });
  await sync.syncViewport();
  assert.equal(payloads[0].visible, false);
  assert.equal(payloads[0].width, 800); assert.equal(payloads[0].height, 600);
  payloads.length = 0;
  viewportRef.current = { ...previous, width: 900 };
  sync.scheduleSync();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(payloads.length, 1); assert.equal(payloads[0].width, 900); assert.equal(rafCalls, 0);
});
const preload = source('app/desktop/preload.cjs');
await check('preload preserves real visibility and calls browser IPC while hidden', async () => {
  const start = preload.indexOf('function browserTabs(payload)');
  const end = preload.indexOf('// ---------------------------------------------------------------- 1.2.7-titlebar');
  const prefix = preload.slice(start, end);
  let called;
  const functions = vm.runInNewContext(`(() => { ${prefix}; return { browserCommand, pageContent, snapshotResult, screenshotResult, browserPanelStatus }; })()`, {
    UUID: /^[0-9a-f-]{36}$/i, BROWSER_COMMAND_CHANNEL: 'fixture', document: { hidden: true },
    ipcRenderer: { invoke: async (...args) => { called = args; return { ...page, loading: false, canGoBack: false, canGoForward: false, openRequested: 0, desktopZoomFactor: 1, presentation: { mode: 'normal', zoom: 'fit', viewport: { width: 393, height: 852 } }, tabs: [], activeTabId: null }; } },
  });
  assert.equal((await functions.browserCommand('navigate', page.url)).visible, false);
  assert.equal(called[1], 'navigate');
  assert.equal(functions.pageContent(page).visible, false);
  assert.equal(functions.snapshotResult(snap).extra.visible, false);
  assert.equal(functions.screenshotResult({ ok: true, result: shotResult }).result.visible, false);
  assert.equal(functions.browserPanelStatus({}).visible, undefined);
});
await check('tool result notes never promise foreground retry and retain pending submission warning', () => {
  const tools = source('app/server/tools.mjs');
  const start = tools.indexOf('function browserPanelReport(result)');
  const end = tools.indexOf('\n\n\n', start);
  const functions = vm.runInNewContext(`(() => { ${tools.slice(start, end)}; return { browserToolResult, browserActionResult }; })()`, {
    BROWSER_DEFAULT_CHARS: 20000, UNTRUSTED_BROWSER_NOTICE: 'fixture', HttpError: Error,
  });
  const action = functions.browserActionResult(actResult);
  assert.equal(action.visible, false);
  assert.equal(action.pendingInputs[0].value, 'draft');
  assert.match(action.pendingNote, /保存\/提交/);
  assert.match(action.hiddenNote, /不会.*展开面板/);
  const open = functions.browserToolResult('open', { url: page.url }, {});
  assert.match(open.note, /尚未确认/);
  assert.doesNotMatch(open.note, /已确认可见/);
});
console.log(`Completed ${checks.length} isolated checks. No application or browser was started.`);
