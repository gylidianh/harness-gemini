// Regression test for 1.9.9: `.workspace-tab-panel` unmounts whenever the right panel switches to
// the built-in browser (`we === 'browser'`). Previously, `#hg-team-tab` and `#hg-team-panel` were
// orphaned off `document` and disappeared permanently.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../app/dist/', import.meta.url));
let pending = false;
const config = {
  id: 'req-remount-1',
  sessionId: 's-remount',
  name: '浏览器切换恢复测试',
  goal: '验证工作空间卸载与重挂载后团队标签和配置面板不消失',
  leaderProfileName: '默认连接',
  leaderModel: 'gemini-test',
  members: [{ id: 'm1', name: '前端', role: '组件', task: '检查标签恢复', profile: '', model: '' }],
  profiles: [{ id: 'p1', name: '主连接', defaultModel: 'gemini-test' }],
};
const baseCss = fs.readdirSync(path.join(root, 'assets')).find(name => /^index-.*\.css$/.test(name));
const html = `<!doctype html><html data-skin="gemini-light"><meta charset="utf-8">
<link rel="stylesheet" href="/assets/${baseCss}">
<link rel="stylesheet" href="/team-panel.css">
<link rel="stylesheet" href="/workspace-tabs.css">
<style>body{margin:0}.app-shell.test-shell{width:420px;height:760px}.test-shell>aside.right-panel{position:static;display:flex;flex-direction:column;width:100%;height:100%}.test-shell .workspace-tab-panel{width:100%;height:100%;display:flex;flex-direction:column}</style>
<main class="app-shell test-shell" data-skin="gemini-light">
  <button id="toggle-right" title="打开工作空间与浏览器">面板</button>
  <aside class="right-panel" id="right-panel"></aside>
</main>
<script>
  const right = document.getElementById('right-panel');
  let mode = 'workspace';
  let menuOpen = false;
  window.setPanelMode = next => { mode = next; menuOpen = false; renderHost(); };
  window.collapseRight = collapsed => { right.style.display = collapsed ? 'none' : 'flex'; };
  document.getElementById('toggle-right').addEventListener('click', () => window.collapseRight(false));
  function renderHost() {
    right.replaceChildren();
    if (mode === 'browser') {
      right.classList.add('browser-open');
      const pickerWrap = document.createElement('div');
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'browser-tab-picker-trigger';
      trigger.setAttribute('aria-expanded', String(menuOpen));
      trigger.textContent = '标签菜单';
      trigger.onclick = () => {
        menuOpen = !menuOpen;
        trigger.setAttribute('aria-expanded', String(menuOpen));
        renderMenu(pickerWrap);
      };
      pickerWrap.append(trigger);
      renderMenu(pickerWrap);
      right.append(pickerWrap);
    } else {
      right.classList.remove('browser-open');
      const panel = document.createElement('div');
      panel.className = 'workspace-tab-panel';
      const tabs = document.createElement('div');
      tabs.className = 'right-tabs';
      for (const label of ['产物', '子代理', '工作区']) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        tabs.append(b);
      }
      panel.append(tabs);
      right.append(panel);
    }
  }
  function renderMenu(container) {
    container.querySelector('.browser-tab-menu')?.remove();
    if (!menuOpen) return;
    const menu = document.createElement('div');
    menu.className = 'browser-tab-menu';
    const ws = document.createElement('button');
    ws.type = 'button';
    ws.className = 'browser-tab-workspace';
    ws.textContent = '工作空间';
    ws.onclick = () => window.setPanelMode('workspace');
    menu.append(ws);
    container.append(menu);
  }
  renderHost();
</script>
<script type="module" src="/team-panel.js"></script></html>`;

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/team-configurations') return res.end(JSON.stringify({ configurations: pending ? [config] : [] }));
  if (req.url === '/api/teams?limit=1') return res.end(JSON.stringify({ teams: [] }));
  if (req.url === '/') { res.setHeader('Content-Type', 'text/html;charset=utf-8'); return res.end(html); }
  const name = req.url.slice(1);
  if (['team-panel.js', 'team-view.js', 'team-panel.css', 'workspace-tabs.css', 'assets/' + baseCss].includes(name)) {
    res.setHeader('Content-Type', name.endsWith('css') ? 'text/css' : 'text/javascript');
    return res.end(fs.readFileSync(path.join(root, name)));
  }
  res.statusCode = 404;
  res.end('{}');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port;
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'team-remount-chrome-'));
const chromePath = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(file => fs.existsSync(file));
if (!chromePath) { server.close(); throw new Error('No Chromium executable found'); }
const chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + userData, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
let ws;
const wait = ms => new Promise(r => setTimeout(r, ms));
try {
  for (let i = 0; i < 100 && !fs.existsSync(path.join(userData, 'DevToolsActivePort')); i++) await wait(100);
  const port = fs.readFileSync(path.join(userData, 'DevToolsActivePort'), 'utf8').split('\n')[0];
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
  ws = new WebSocket(pages[0].webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let seq = 0;
  const waiting = new Map();
  ws.addEventListener('message', e => {
    const data = JSON.parse(e.data);
    if (data.id) { waiting.get(data.id)?.(data); waiting.delete(data.id); }
  });
  const call = (method, params = {}) => new Promise(r => { const id = ++seq; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => {
    const out = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.result?.exceptionDetails) throw new Error(JSON.stringify(out.result.exceptionDetails));
    return out.result?.result?.value;
  };
  await call('Page.enable');
  await call('Page.navigate', { url });
  await wait(900);

  // 1. Initial mount puts #hg-team-tab right after 子代理
  assert.deepEqual(
    await evaluate(`[...document.querySelectorAll('.right-tabs > button')].map(b => b.id || b.textContent)`),
    ['产物', '子代理', 'hg-team-tab', '工作区'],
  );

  // 2. Switch to built-in browser (unmounts .workspace-tab-panel), then back to workspace manually
  await evaluate(`window.setPanelMode('browser')`);
  await wait(120);
  assert.equal(await evaluate(`!!document.querySelector('.workspace-tab-panel')`), false);
  // Node remains alive in document.body while unmounted
  assert.equal(await evaluate(`!!document.getElementById('hg-team-panel')`), true);

  await evaluate(`window.setPanelMode('workspace')`);
  await wait(120);
  assert.deepEqual(
    await evaluate(`[...document.querySelectorAll('.right-tabs > button')].map(b => b.id || b.textContent)`),
    ['产物', '子代理', 'hg-team-tab', '工作区'],
    'Team tab must immediately re-dock after leaving browser mode',
  );

  // 3. Collapse right panel + enter browser mode, then trigger a pending team_run configuration!
  await evaluate(`window.setPanelMode('browser'); window.collapseRight(true);`);
  pending = true;
  for (let i = 0; i < 45; i++) {
    if (await evaluate(`document.querySelectorAll('.hg-setup-member').length > 0 && !!document.querySelector('.workspace-tab-panel.hg-team-active')`)) break;
    await wait(120);
  }

  // It should auto-open the right panel, switch out of browser mode to workspace, and show configuration UI!
  assert.equal(await evaluate(`getComputedStyle(document.getElementById('right-panel')).display`), 'flex');
  assert.equal(await evaluate(`!!document.querySelector('.workspace-tab-panel.hg-team-active')`), true);
  assert.equal(await evaluate(`!!document.getElementById('hg-team-tab')?.classList.contains('active')`), true);
  assert.equal(await evaluate(`document.querySelectorAll('.hg-setup-member').length`), 1);
  assert.equal(await evaluate(`document.querySelector('.hg-team-configuration h2')?.textContent`), '为团员选择连接与模型');

  console.log('PASS team-panel-remount: Team tab and configuration survive browser unmount/remount and auto-reveal from collapsed browser state');
} finally {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' }));
  for (let i = 0; i < 30 && chrome.exitCode === null; i++) await wait(100);
  ws?.close();
  if (chrome.exitCode === null) chrome.kill();
  server.close();
  await wait(400);
  await fs.promises.rm(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
}
