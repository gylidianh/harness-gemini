'use strict';
// 编程模式诊断：真实 Electron 界面里点击模式选择器切到「编程」，看客户端到底把哪个 mode 发给了服务端，
// 以及服务端这轮下发了哪些工具。不连真实模型（假的 SSE 上游）。
// Run: node tests/verify-mode-switch.cjs
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'app');
const runtime = path.join(__dirname, 'ui158-electron-runtime', 'electron.exe');
const REPORT = path.resolve(__dirname, process.env.UIMODE_REPORT || 'ui-mode-report.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!process.versions.electron) {
  const { spawn } = require('node:child_process');
  if (fs.existsSync(REPORT)) fs.rmSync(REPORT);
  const log = fs.openSync(path.join(__dirname, 'ui-mode-electron.log'), 'w');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(runtime, [__filename], { cwd: ROOT, windowsHide: true, env, stdio: ['ignore', log, log] });
  const timer = setTimeout(() => { child.kill(); console.error('UIMODE timeout'); process.exitCode = 1; }, 240000);
  child.on('error', e => { clearTimeout(timer); console.error(e); process.exitCode = 1; });
  child.on('exit', code => {
    clearTimeout(timer);
    fs.closeSync(log);
    if (fs.existsSync(REPORT)) {
      const r = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
      const own = r.isolation?.root;
      if (own && path.dirname(own) === __dirname && path.basename(own).startsWith('.uimode-isolated-')) {
        try { fs.rmSync(own, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); r.cleanup = { removed: !fs.existsSync(own) }; }
        catch (e) { r.cleanup = { removed: false, error: e.message }; }
        fs.writeFileSync(REPORT, JSON.stringify(r, null, 2));
      }
      console.log(fs.readFileSync(REPORT, 'utf8'));
      process.exitCode = r.passed ? 0 : (code || 1);
    } else { console.log('no report'); process.exitCode = code || 1; }
  });
} else {
  const { app, BrowserWindow } = require('electron');
  const http = require('node:http');
  const tmp = fs.mkdtempSync(path.join(__dirname, '.uimode-isolated-'));
  app.setPath('userData', path.join(tmp, 'profile'));
  app.setPath('sessionData', path.join(tmp, 'profile'));
  app.disableHardwareAcceleration();

  const write = r => fs.writeFileSync(REPORT, JSON.stringify(r, null, 2));

  app.whenReady().then(async () => {
    const out = { version: 'diag', feature: '模式切换是否把正确 mode 发给服务端', passed: false, stages: {}, errors: [], isolation: { root: tmp }, providerCalls: [] };
    let win, server, model;
    try {
      // 假上游：记录每轮收到的工具
      model = http.createServer((req, res) => {
        const chunks = []; req.on('data', c => chunks.push(c));
        req.on('end', () => {
          let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
          const toolNames = (Array.isArray(body.tools) ? body.tools : []).map(t => t?.function?.name);
          out.providerCalls.push({ model: body.model, toolCount: toolNames.length, hasRunCommand: toolNames.includes('run_command'), hasWriteFile: toolNames.includes('write_file') });
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '收到' } }] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }) + '\n\n');
          res.end('data: [DONE]\n\n');
        });
      });
      await new Promise(r => model.listen(0, '127.0.0.1', r));
      const modelPort = model.address().port;

      const { createApp } = await import(pathToFileURL(path.join(SRC, 'server/app.mjs')).href);
      const webapp = await createApp({ dataDir: path.join(tmp, 'data'), defaultWorkspace: path.join(tmp, 'workspace'), distDir: path.join(SRC, 'dist'), seedExternalSkills: false });
      server = http.createServer((req, res) => webapp(req, res));
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const origin = 'http://127.0.0.1:' + server.address().port;
      out.isolation.origin = origin;
      const json = { 'Content-Type': 'application/json' };

      // 配置一个假连接：chat 与 agent 都有模型，权限=完全访问
      await fetch(origin + '/api/settings', { method: 'PUT', headers: json, body: JSON.stringify({
        protocol: 'chat', baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: 'test-key',
        chatModel: 'fake-chat', agentModel: 'fake-agent', imageModel: '', approvalMode: 'full',
        workspace: path.join(tmp, 'workspace'), maxToolRounds: 12,
      }) });
      const session = await (await fetch(origin + '/api/sessions', { method: 'POST', headers: json, body: '{}' })).json();
      const sessionId = session.id ?? session.session?.id;
      out.sessionId = sessionId;

      win = new BrowserWindow({ show: false, width: 1280, height: 900, skipTaskbar: true, webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } });
      await win.loadURL(origin);
      const js = code => Promise.race([win.webContents.executeJavaScript(code, true), new Promise((_, rej) => { const t = setTimeout(() => rej(Error('js deadline')), 10000); t.unref(); })]);
      const until = async (code, ms = 20000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = await js(code); } catch { last = null; } if (last) return last; await sleep(100); } throw Error('DOM timeout: ' + code); };

      const pickerLabel = () => js("(()=>{const b=document.querySelector('.composer-mode-picker button');return b?b.innerText.trim():null;})()");
      const clickPicker = () => js("(()=>{const b=document.querySelector('.composer-mode-picker button');if(!b)throw Error('no picker');b.click();return true;})()");
      const clickMode = label => js(`(()=>{const items=[...document.querySelectorAll('.composer-mode-menu button[role="menuitemradio"]')];const t=items.find(e=>e.innerText.includes(${JSON.stringify(label)}));if(!t)throw Error('no mode item '+${JSON.stringify(label)}+' in '+items.map(e=>e.innerText).join('|'));t.click();return true;})()`);
      const typeMsg = value => js(`(()=>{const el=document.querySelector('textarea[aria-label="输入消息"]');if(!el)throw Error('no composer');const setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;setter.call(el, ${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
      const clickSend = () => js("(()=>{const b=document.querySelector('.send-button');if(!b)throw Error('no send');if(b.disabled)throw Error('send disabled');b.click();return true;})()");
      const userMode = async () => {
        const s = await (await fetch(`${origin}/api/sessions/${encodeURIComponent(sessionId)}`)).json();
        const users = (s.messages ?? []).filter(m => m.role === 'user');
        return { last: users.at(-1)?.mode ?? null, all: users.map(m => m.mode) };
      };

      await until("!!document.querySelector('.composer-mode-picker button')", 20000);
      await until("!!document.querySelector('textarea[aria-label=\"输入消息\"]')", 20000);
      // 等模型配置读进来（否则按钮显示「配置模型」，点击只会打开设置）
      await until("(()=>{const b=document.querySelector('.composer-mode-picker button');return b&&!b.innerText.includes('配置模型');})()", 20000);
      out.stages.initialLabel = await pickerLabel();

      // 1) 切到「编程」，直接发一条，看客户端发出去的 mode
      await clickPicker();
      await until("!!document.querySelector('.composer-mode-menu')", 8000);
      out.stages.menuItems = await js("[...document.querySelectorAll('.composer-mode-menu button[role=\"menuitemradio\"]')].map(e=>e.innerText.trim())");
      await clickMode('编程');
      await sleep(300);
      out.stages.afterPickLabel = await pickerLabel();
      await typeMsg('mode-switch probe 1');
      await sleep(150);
      await clickSend();
      await sleep(2500);
      out.stages.afterAgentSend = await userMode();

      // 2) 切回「聊天」，再发一条
      await until("!!document.querySelector('.composer-mode-picker button') && !document.querySelector('.send-button[disabled]') || !!document.querySelector('.composer-mode-picker button')", 20000);
      await sleep(500);
      await clickPicker();
      await until("!!document.querySelector('.composer-mode-menu')", 8000);
      await clickMode('聊天');
      await sleep(300);
      out.stages.afterPickChatLabel = await pickerLabel();
      await typeMsg('mode-switch probe 2');
      await sleep(150);
      await clickSend();
      await sleep(2500);
      out.stages.afterChatSend = await userMode();

      // 3) 再切回「编程」，发第三条
      await sleep(500);
      await clickPicker();
      await until("!!document.querySelector('.composer-mode-menu')", 8000);
      await clickMode('编程');
      await sleep(300);
      out.stages.afterPickAgent2Label = await pickerLabel();
      await typeMsg('mode-switch probe 3');
      await sleep(150);
      await clickSend();
      await sleep(2500);
      out.stages.afterAgent2Send = await userMode();

      out.stages.providerCalls = out.providerCalls;
      const s = out.stages;
      out.passed = Boolean(
        s.menuItems && s.menuItems.some(t => t.includes('编程')) && s.menuItems.some(t => t.includes('聊天'))
        && s.afterPickLabel === '编程' && s.afterAgentSend?.last === 'agent'
        && s.afterPickChatLabel === '聊天' && s.afterChatSend?.last === 'chat'
        && s.afterPickAgent2Label === '编程' && s.afterAgent2Send?.last === 'agent'
        && out.providerCalls[0]?.hasRunCommand === true && out.providerCalls[0]?.hasWriteFile === true
        && out.providerCalls[1]?.hasRunCommand === false
        && out.providerCalls[2]?.hasRunCommand === true,
      );
      write(out);
    } catch (error) {
      out.errors.push(String(error && error.stack || error).slice(0, 800));
      out.passed = false;
      write(out);
    } finally {
      try { if (model) await new Promise(r => model.close(r)); } catch {}
      try { if (server) await new Promise(r => server.close(r)); } catch {}
      try { if (win) win.destroy(); } catch {}
      app.exit(out.passed ? 0 : 1);
    }
  });
}
