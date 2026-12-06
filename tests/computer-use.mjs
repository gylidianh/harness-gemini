import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const source = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(source, 'src', 'package.json'));

const results = [];
const check = (name, ok, note = '') => results.push({ name, ok: Boolean(ok), note: String(note ?? '') });

const tools = await import(pathToFileURL(path.join(source, 'src', 'server', 'tools.mjs')).href);
const computer = await import(pathToFileURL(path.join(source, 'src', 'server', 'computer-use.mjs')).href);

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-computer-'));
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// ---------- tool surface ----------
const names = tools.AGENT_TOOLS.map(tool => tool.function.name);
for (const name of ['computer_windows', 'computer_screenshot', 'computer_act']) {
  check(`${name} is offered to the model`, names.includes(name));
  check(`${name} is in the computer set`, tools.COMPUTER_TOOL_NAMES.has(name));
}
check('the computer set has no extra members', tools.COMPUTER_TOOL_NAMES.size === 3);
check('desktop tools stay out of the read-only chat set', !tools.CHAT_TOOL_NAMES?.has?.('computer_act'));

// ---------- argument validation ----------
const refuses = async (label, args, pattern) => {
  try { await tools.validateTool('computer_act', args, workspace); check(label, false, 'accepted'); }
  catch (error) { check(label, pattern.test(error.message), error.message); }
};
await refuses('a bad window handle is refused', { action: 'focus', window: 'not-a-handle' }, /window/);
await refuses('an unknown action is refused', { action: 'format_disk' }, /桌面操作/);
await refuses('text is bounded', { action: 'type', text: 'x'.repeat(2001) }, /2000/);
await refuses('empty text is refused', { action: 'type', text: '' }, /不能为空/);
await refuses('keys are bounded', { action: 'key', keys: 'k'.repeat(121) }, /过长/);
await refuses('absurd coordinates are refused', { action: 'click', x: 40000, y: 0 }, /-32768/);
await refuses('a non-integer coordinate is refused', { action: 'click', x: 1.5, y: 0 }, /整数/);
await refuses('an enormous scroll is refused', { action: 'scroll', amount: 99999 }, /amount/);
let accepted = true;
try { await tools.validateTool('computer_act', { action: 'click', x: 10, y: 20 }, workspace); } catch { accepted = false; }
check('a normal click passes validation', accepted);
let windowsOk = true;
try { await tools.validateTool('computer_windows', {}, workspace); } catch { windowsOk = false; }
check('listing windows passes validation', windowsOk);

// ---------- approval rules ----------
const plan = (name, args, approvalMode) => tools.planToolExecution(name, args, { workspace, approvalMode });
const askShot = await plan('computer_screenshot', {}, 'ask');
check('screenshot always asks in ask mode', askShot.requiresApproval === true, askShot.reason);
const smartShot = await plan('computer_screenshot', {}, 'smart');
check('screenshot still asks in smart mode', smartShot.requiresApproval === true, smartShot.reason);
const fullShot = await plan('computer_screenshot', {}, 'full');
check('full access skips the screenshot prompt', fullShot.requiresApproval === false, fullShot.reason);
const smartClick = await plan('computer_act', { action: 'click', x: 1, y: 2 }, 'smart');
check('a click asks even in smart mode', smartClick.requiresApproval === true, smartClick.reason);
const smartMove = await plan('computer_act', { action: 'move', x: 1, y: 2 }, 'smart');
check('moving the cursor may run unattended in smart mode', smartMove.requiresApproval === false, smartMove.reason);
const askWindows = await plan('computer_windows', {}, 'ask');
check('listing windows asks in ask mode', askWindows.requiresApproval === true);
const smartWindows = await plan('computer_windows', {}, 'smart');
check('listing windows is free in smart mode', smartWindows.requiresApproval === false);

// ---------- approval wording ----------
const summary = tools.approvalSummary;
check('the click summary names the coordinates', summary('computer_act', { action: 'click', x: 640, y: 480 }).includes('640, 480'));
check('the type summary shows what will be typed', summary('computer_act', { action: 'type', text: 'hello' }).includes('hello'));
check('a long text preview is clipped', summary('computer_act', { action: 'type', text: 'y'.repeat(300) }).includes('…'));
check('the key summary names the chord', summary('computer_act', { action: 'key', keys: 'Control+S' }).includes('Control+S'));
check('the screenshot summary warns about the whole screen', summary('computer_screenshot', {}).includes('整个屏幕'));
check('a window capture names the handle', summary('computer_screenshot', { window: '0xA1' }).includes('0xA1'));
check('the focus summary names the window', summary('computer_act', { action: 'focus', window: '0xA1' }).includes('0xA1'));

// ---------- execution mapping ----------
const calls = [];
const fakeRun = async (action, payload) => {
  calls.push({ action, payload });
  if (action === 'windows') return { screen: { x: 0, y: 0, width: 100, height: 100 }, count: 1, truncated: false, windows: [{ handle: '0xA1', title: 'T', process: 'p', x: 0, y: 0, width: 10, height: 10, minimized: false, foreground: true }] };
  if (action === 'screenshot') return { screen: { x: 0, y: 0, width: 1, height: 1 }, region: { x: 0, y: 0, width: 1, height: 1 }, width: 1, height: 1, bytes: 70, windowTitle: '', dataUrl: PNG };
  return { action: payload.action, dryRun: false, screen: { x: 0, y: 0, width: 100, height: 100 }, point: { x: payload.x, y: payload.y }, cursor: { x: payload.x, y: payload.y }, foreground: { handle: '0xA1', title: 'T' } };
};
const listed = await tools.executeTool('computer_windows', {}, { workspace, runComputer: fakeRun });
check('listing returns the window and a coordinate note', listed.windows.length === 1 && /物理像素/.test(listed.note));
const clicked = await tools.executeTool('computer_act', { action: 'click', x: 30, y: 40 }, { workspace, runComputer: fakeRun });
check('a click reports what it did', clicked.performed === true && clicked.point.x === 30 && clicked.cursor.y === 40);
check('the click result tells the model to verify', /确认效果/.test(clicked.note));
const shot = await tools.executeTool('computer_screenshot', {}, { workspace, runComputer: fakeRun });
check('a capture is turned into an attachment', typeof shot.attachmentRef === 'string' && shot.width === 1, shot.path);
check('a capture hands the bitmap to the turn', String(shot.screenshot).startsWith('data:image/png'));
const saved = path.join(workspace, String(shot.path ?? ''));
check('the capture is written into the workspace', (await fs.stat(saved).catch(() => null))?.isFile?.() === true, shot.path);
check('the runner received the mapped action', calls.some(call => call.action === 'screenshot') && calls.some(call => call.action === 'act'));

// ---------- the real PowerShell backend ----------
check('the backend reports Windows support here', computer.computerUseSupported() === (process.platform === 'win32'));
if (process.platform === 'win32') {
  const real = await computer.runComputerAction('windows', {});
  check('the real backend lists windows', Array.isArray(real.windows) && real.windows.length > 0, `${real.windows.length} windows`);
  check('every handle looks like one', real.windows.every(item => /^0x[0-9a-f]+$/i.test(item.handle)));
  check('the screen bounds are sane', real.screen.width > 0 && real.screen.height > 0, `${real.screen.width}x${real.screen.height}`);
  const dry = await computer.runComputerAction('act', { action: 'click', x: 5, y: 5, dryRun: true });
  check('a dry run does not touch the cursor', dry.dryRun === true && !dry.cursor, JSON.stringify(dry.point));
  let refused = false;
  try { await computer.runComputerAction('act', { action: 'click', x: 999999, y: 999999, dryRun: true }); }
  catch (error) { refused = /不在屏幕范围|屏幕/.test(error.message); }
  check('an off-screen click is refused by the script too', refused);
}

// ---------- the settings panel ----------
const React = (await import(pathToFileURL(require.resolve('react')).href)).default;
const { renderToStaticMarkup } = await import(pathToFileURL(require.resolve('react-dom/server')).href);
const { createComputerSettingsPanel } = await import(pathToFileURL(path.join(source, 'src', 'dist', 'computer-settings.js')).href);
const { ComputerSettingsView } = createComputerSettingsPanel(React);
const noop = () => {};
const view = props => renderToStaticMarkup(React.createElement(ComputerSettingsView, { actions: { setEnabled: noop }, ...props }));
const off = view({ value: { enabled: false, approvalMode: 'ask', supported: true } });
const on = view({ value: { enabled: true, approvalMode: 'smart', supported: true } });
const full = view({ value: { enabled: true, approvalMode: 'full', supported: true } });
const unsupported = view({ value: { enabled: false, approvalMode: 'ask', supported: false } });
check('the panel shows the switch off', /已关闭/.test(off) && /type="checkbox"/.test(off));
check('the panel shows the switch on', /已开启/.test(on));
check('the panel lists the privacy warning', /密码/.test(off) && /截屏/.test(off));
check('the panel names the approval mode', /请求批准/.test(off) && /帮我批准/.test(on));
check('full access is called out', /不再逐次询问/.test(full));
check('an unsupported platform says so', /只在 Windows 上可用/.test(unsupported) && /disabled/.test(unsupported));
check('the panel names all three tools', /computer_windows/.test(off) && /computer_screenshot/.test(off) && /computer_act/.test(off));

// ---------- settings persistence ----------
const storeModule = await import(pathToFileURL(path.join(source, 'src', 'server', 'store.mjs')).href);
const StoreClass = storeModule.Store;
const publicSettings = storeModule.publicSettings;
if (typeof StoreClass === 'function') {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-store-'));
  const store = new StoreClass({ dataDir, defaultWorkspace: workspace });
  await store.init();
  check('desktop control starts off', publicSettings(store.settings).computerUseEnabled === false);
  await store.updateSettings({ computerUseEnabled: true });
  check('the switch can be turned on', publicSettings(store.settings).computerUseEnabled === true);
  await store.flush?.();
  const reopened = new StoreClass({ dataDir, defaultWorkspace: workspace });
  await reopened.init();
  check('the switch survives a restart', publicSettings(reopened.settings).computerUseEnabled === true);
  let rejected = false;
  try { await reopened.updateSettings({ computerUseEnabled: 'yes' }); }
  catch (error) { rejected = /布尔/.test(error.message); }
  check('a non-boolean is refused', rejected);
  await openedFlush(reopened);
} else {
  check('the settings store could not be loaded', false);
}

async function openedFlush(instance) {
  try { await instance.flush?.(); } catch { /* shutting down */ }
}

await fs.rm(workspace, { recursive: true, force: true }).catch(() => {});

const failed = results.filter(item => !item.ok);
for (const item of results) console.log(`${item.ok ? 'ok  ' : 'FAIL'} ${item.name}${item.note ? ` — ${item.note}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
