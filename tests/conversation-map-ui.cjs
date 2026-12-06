'use strict';
// Isolated real-Chromium component regression: no server, credentials or models.
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const REPORT = path.join(__dirname, 'conversation-map-ui-report.json');
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(path.join(__dirname, 'ui158-electron-runtime/electron.exe'), [__filename], { cwd: ROOT, env, windowsHide: true, encoding: 'utf8', timeout: 90000 });
  if (result.error) throw result.error;
  console.log(fs.existsSync(REPORT) ? fs.readFileSync(REPORT, 'utf8') : result.stderr);
  process.exitCode = result.status || 0;
} else {
  const { app, BrowserWindow } = require('electron');
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hg-map-ui-'));
  app.setPath('userData', tmp); app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    const out = { passed: false, checks: [], errors: [] };
    let win;
    try {
      win = new BrowserWindow({ show: false, width: 420, height: 820, webPreferences: { nodeIntegration: false, contextIsolation: true } });
      const html = `<html><style>:root{--text:#20252d;--muted:#717785;--line:#e4e7ed;--line-strong:#ced4de;--sidebar:#f8f9fb;--hover:#eef0f5;--accent:#5166d9;--accent-tonal:#edf0ff;--radius-md:8px}body{margin:0;font-family:Arial;background:white}.workspace-tab-panel{height:100vh;display:flex;flex-direction:column}.right-tabs{display:flex;height:40px;flex-shrink:0}button{font-family:inherit}</style><main class="app-shell"><aside class="workspace-tab-panel"><div class="right-tabs hg-tabs-tight"><button>产物</button><button id="hg-team-tab" class="hg-team-tab"><span class="hg-team-launcher-text">团队</span><span class="hg-team-launcher-count">3</span></button><button class="active">工作区</button></div></aside></main></html>`;
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      for (const name of ['assets/index-BbYfWXft.css', 'session-tools.css', 'conversation-map.css', 'workspace-tabs.css']) await win.webContents.insertCSS(fs.readFileSync(path.join(ROOT, 'app/dist', name), 'utf8'));
      await win.webContents.executeJavaScript(fs.readFileSync(path.join(ROOT, 'app/dist/conversation-map.js'), 'utf8'));
      await win.webContents.insertCSS('* { transition: none !important; animation: none !important; }');
      const checks = await win.webContents.executeJavaScript(`(async()=>{
        const checks=[]; const ok=(name,test)=>{if(!test)throw new Error(name);checks.push(name)};
        const $=s=>document.querySelector(s); const calls=[];
        const items=Array.from({length:12},(_,i)=>({entry:{key:'u'+i,index:i,question:'第 '+(i+1)+' 条提问',time:'2026-02-18T12:30:00Z',pending:i===11},question:{text:'第 '+(i+1)+' 条提问：检查对话地图的长文本与导航'},answer:{text:i===11?'':'回复摘要，让复杂的对话更容易回顾。'}}));
        let data={items,query:'',caseSensitive:false,matchTotal:0,activeIndex:0,mapCursor:0,hasMessages:true,activeSessionId:'a',showGlobal:false,globalState:{results:[]}};
        const publish=()=>window.hgConversationMap.publish(data,api);
        const api={setQuery:q=>{calls.push(['query',q]);data={...data,query:q};publish()},moveCursor:d=>{calls.push(['move',d]);data={...data,mapCursor:(data.mapCursor+d+12)%12};publish()},step:d=>calls.push(['step',d]),jumpToItem:i=>calls.push(['jump',i]),toggleCase:()=>{calls.push(['case']);data={...data,caseSensitive:!data.caseSensitive};publish()},setShowGlobal:v=>{data={...data,showGlobal:v};publish()},jumpToHit:()=>calls.push(['hit'])};
        publish(); $('#hg-cmap-tab').click();
        ok('12 numbered nodes and pending reply',document.querySelectorAll('.hg-map-card').length===12 && $('.hg-cmap-node-number').textContent==='01' && !!$('.is-pending'));
        ok('selected node exposes current state',$('.hg-map-card').getAttribute('aria-current')==='true');
        const input=$('.hg-find-input'); input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
        ok('input ArrowDown moves exactly once',calls.filter(c=>c[0]==='move').length===1 && data.mapCursor===1);
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
        ok('input Enter locates once',calls.filter(c=>c[0]==='jump').length===1);
        const before=calls.length;input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}));
        ok('IME composition Enter ignored',calls.length===before);
        const caseButton=$('.hg-cmap-tools button');const event=new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true});caseButton.dispatchEvent(event);
        ok('toolbar Enter retains native behavior',!event.defaultPrevented);caseButton.click();ok('case pressed state',caseButton.getAttribute('aria-pressed')==='true');
        $('.hg-map-card').focus();$('.hg-map-card').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
        ok('card keyboard retains focus on new current node',document.activeElement.classList.contains('is-current'));
        data={...data,query:'地图',matchTotal:2,items:[{...items[0],question:{text:'对话地图',start:2,len:2}}]};publish();
        ok('search mark and clear button',$('.hg-map-card mark').textContent==='地图' && !$('.hg-cmap-clear').hidden);
        $('.hg-cmap-clear').click();ok('clear returns focus to input',data.query==='' && document.activeElement===input);
        data={...data,query:'missing',items:[],matchTotal:0};publish();ok('no-results state and disabled navigation',$('.hg-map-empty').textContent.includes('没有找到') && $('.hg-cmap-tools button:nth-child(2)').disabled);
        data={...data,query:'',hasMessages:false};publish();ok('new conversation empty state',$('.hg-map-empty').textContent.includes('第一条提问'));
        data={...data,items,hasMessages:true,mapCursor:11};publish();$('.hg-cmap-fold').click();ok('fold state accessible',$('.hg-cmap-fold').getAttribute('aria-expanded')==='false' && getComputedStyle($('.hg-cmap-list')).display==='none');$('.hg-cmap-fold').click();
        data={...data,query:'地图',showGlobal:true,matchTotal:1,globalState:{results:[{sessionId:'b',title:'另一个对话',matches:[{snippet:'地图结果',role:'assistant'}]}]}};publish();
        ok('global results visible',!$('.hg-cmap-results').hidden && !!$('.hg-find-result-item'));$('.hg-find-result-item').click();ok('global result navigation delegated',calls.some(c=>c[0]==='hit'));
        data={...data,query:'',showGlobal:false};publish();
        return checks;
      })()`);
      out.checks.push(...checks);
      for (const theme of ['light', 'dark']) for (const width of [420, 360, 280]) {
        await win.webContents.executeJavaScript(`document.documentElement.setAttribute('data-skin', 'gemini-${theme}'); document.querySelector('.app-shell').style.cssText='display:block;width:100%;height:100vh';document.querySelector('.workspace-tab-panel').style.width='100%'`);
        win.setSize(width, 820); await new Promise(r => setTimeout(r, 300));
        const layout = await win.webContents.executeJavaScript(`(()=>{const v=document.querySelector('.hg-cmap-view'),l=document.querySelector('.hg-cmap-list'),f=document.querySelector('.hg-cmap-footer');return {width:v.clientWidth,scroll:v.scrollWidth,list:l.clientHeight,listScroll:l.scrollHeight,footerBottom:f.getBoundingClientRect().bottom,height:innerHeight}})()`);
        if (layout.scroll > layout.width + 1 || layout.list <= 0 || layout.footerBottom > layout.height + 1) throw new Error('layout overflow '+JSON.stringify(layout));
        out.checks.push(theme+': no horizontal overflow and visible footer at '+width+'px');
        const tabs = await win.webContents.executeJavaScript(`(()=>{const tabs=[...document.querySelectorAll('.right-tabs>button')];return tabs.map(b=>({label:b.textContent,bg:getComputedStyle(b).backgroundColor,height:b.getBoundingClientRect().height,scroll:b.scrollWidth,width:b.clientWidth}))})()`);
        if (tabs.filter(t=>t.bg!=='rgba(0, 0, 0, 0)').length !== 1 || tabs.some(t=>t.height<35 || t.scroll>t.width+1)) throw new Error('tab layout/selection '+JSON.stringify(tabs));
        out.checks.push(theme+': mutually exclusive visual tab selection and readable labels at '+width+'px');
        fs.writeFileSync(path.join(__dirname, 'conversation-map-ui-'+theme+'-'+width+'.png'), (await win.webContents.capturePage()).toPNG());
      }
      out.passed = true;
    } catch (e) { out.errors.push(e.stack); }
    finally { fs.writeFileSync(REPORT, JSON.stringify(out,null,2));win?.destroy();app.exit(out.passed?0:1); }
  });
}
