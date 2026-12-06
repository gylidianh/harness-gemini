import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../app/dist/', import.meta.url));
let pending=true, posted=null, rejectOnce=true;
const config={id:'req-1',sessionId:'s1',name:'界面改版',goal:'实现团队协作界面',leaderProfileName:'默认连接',leaderModel:'default-model',members:[{id:'m1',name:'前端',role:'实现',task:'实现面板',profile:'',model:''},{id:'m2',name:'测试',role:'验证',task:'回归测试',profile:'p2',model:'test-model'}],profiles:[{id:'p1',name:'主连接',defaultModel:'alpha'},{id:'p2',name:'测试连接',defaultModel:'beta'}]};
const team={id:'team1',name:'界面改版',goal:'实现团队协作界面',status:'running',seq:1,members:config.members.map(m=>({...m,status:'running',text:'完整输出\n'.repeat(20)})),tasks:[{id:'t1',memberId:'m1',title:'实现面板',detail:'任务说明',status:'in_progress'}],approvals:[]};
const baseCss=fs.readdirSync(path.join(root,'assets')).find(name=>/^index-.*\.css$/.test(name));
const html=`<!doctype html><html data-skin="gemini-light"><meta charset="utf-8"><link rel="stylesheet" href="/assets/${baseCss}"><link rel="stylesheet" href="/team-panel.css"><link rel="stylesheet" href="/workspace-tabs.css"><style>body{margin:0;overflow:auto}.app-shell.test-shell{width:360px;height:800px;min-height:0}.test-shell>aside.right-panel{position:static;display:flex;flex-direction:column;width:100%;min-width:0;max-width:none;height:100%;flex:1;border:0}.test-shell .workspace-tab-panel{width:100%;min-width:0;height:100%;display:flex;flex-direction:column}</style><main class="app-shell test-shell" data-skin="gemini-light"><aside class="right-panel"><div class="workspace-tab-panel"><div class="right-tabs"><button>工作区</button><button>子代理</button></div></div></aside></main><script type="module" src="/team-panel.js"></script></html>`;
const server=http.createServer(async(req,res)=>{
 res.setHeader('Content-Type','application/json');
 if(req.url==='/api/team-configurations')return res.end(JSON.stringify({configurations:pending?[config]:[]}));
 if(req.url.startsWith('/api/team-configurations/')){let raw='';for await(const c of req)raw+=c;posted=JSON.parse(raw);if(rejectOnce){rejectOnce=false;res.statusCode=400;return res.end(JSON.stringify({error:'测试错误：请确认模型'}));}pending=false;return res.end('{"ok":true}');}
 if(req.url==='/api/teams?limit=1')return res.end(JSON.stringify({teams:pending?[]:[{id:'team1',status:'running'}]}));
 if(req.url==='/api/teams/team1')return res.end(JSON.stringify(team));
 if(req.url==='/'){res.setHeader('Content-Type','text/html;charset=utf-8');return res.end(html);}
 const name=req.url.slice(1);if(['team-panel.js','team-view.js','team-panel.css','workspace-tabs.css','assets/'+baseCss].includes(name)){res.setHeader('Content-Type',name.endsWith('css')?'text/css':'text/javascript');return res.end(fs.readFileSync(root+name));}
 res.statusCode=404;res.end('{}');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+server.address().port;
const userData=fs.mkdtempSync(path.join(os.tmpdir(),'team-ui-chrome-'));
const chromePath=process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(file => fs.existsSync(file));
if (!chromePath) { server.close(); throw new Error('Set CHROME_PATH to a Chromium executable'); }
const chrome=spawn(chromePath,['--headless=new','--disable-gpu','--no-first-run','--remote-debugging-port=0','--user-data-dir='+userData,'about:blank'],{windowsHide:true,stdio:'ignore'});
let ws;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
try{
 for(let i=0;i<100&&!fs.existsSync(path.join(userData,'DevToolsActivePort'));i++)await wait(100);
 const port=fs.readFileSync(path.join(userData,'DevToolsActivePort'),'utf8').split('\n')[0];
 const pages=await (await fetch('http://127.0.0.1:'+port+'/json')).json();
 ws=new WebSocket(pages[0].webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}));
 let seq=0;const waiting=new Map();ws.addEventListener('message',e=>{const data=JSON.parse(e.data);if(data.id){waiting.get(data.id)?.(data);waiting.delete(data.id)}});
 const call=(method,params={})=>new Promise(r=>{const id=++seq;waiting.set(id,r);ws.send(JSON.stringify({id,method,params}))});
 const evaluate=async expression=>{const out=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.result?.exceptionDetails)throw Error(JSON.stringify(out.result.exceptionDetails));return out.result?.result?.value};
 await call('Page.enable');await call('Page.navigate',{url});await wait(1800);
 assert.equal(await evaluate('document.querySelectorAll(".hg-setup-member").length'),2);
 assert.equal(await evaluate('document.querySelector(".hg-team-configuration").textContent.includes("null")'),false);
 await evaluate(`document.querySelector('#hg-setup-profile-m1').value='p2';document.querySelector('#hg-setup-profile-m1').dispatchEvent(new Event('change'));document.querySelector('#hg-setup-model-m1').value='custom-model';document.querySelector('#hg-setup-model-m1').dispatchEvent(new Event('input'));document.querySelector('#hg-setup-model-m1').focus();`);
 await wait(1800);
 assert.equal(await evaluate('document.querySelector("#hg-setup-model-m1").value'),'custom-model');
 assert.equal(await evaluate('document.activeElement.id'),'hg-setup-model-m1');
 assert.equal(await evaluate('document.querySelector(".hg-team-configuration").scrollWidth <= document.querySelector(".hg-team-configuration").clientWidth'),true);
 await evaluate('document.querySelector(".hg-setup-confirm").click()');await wait(300);
 assert.equal(await evaluate('document.querySelector(".hg-setup-error").textContent'),'测试错误：请确认模型');
 assert.equal(await evaluate('document.querySelector("#hg-setup-model-m1").value'),'custom-model');
 assert.equal(await evaluate('document.querySelector("#hg-setup-model-m1").maxLength'),120);
 assert.equal(await evaluate('document.querySelectorAll("datalist option").length'),6);
 await evaluate('document.querySelector(".hg-setup-confirm").click()');await wait(800);
 assert.equal(posted.sessionId,'s1');assert.equal(posted.members[0].profile,'p2');assert.equal(posted.members[0].model,'custom-model');
 assert.equal(await evaluate('document.querySelectorAll(".hg-member-option").length'),3);
 await evaluate('document.querySelectorAll(".hg-member-option")[1].click()');
 assert.equal(await evaluate('document.querySelectorAll(".hg-lane").length'),1);
 assert.equal(await evaluate('document.querySelector(".hg-team-card").dataset.memberFocus'),'true');
 assert.equal(await evaluate('document.querySelector(".hg-task-detail").textContent'),'任务说明');
 await wait(1600);assert.equal(await evaluate('document.querySelectorAll(".hg-lane").length'),1);
 await evaluate('document.querySelector(".hg-member-reset").click()');
 assert.equal(await evaluate('document.querySelectorAll(".hg-lane").length'),2);
 // Real bundle + workspace CSS: geometry must survive desktop docking and 480px height.
 for (const viewportWidth of [1000,360]) for (const height of [800,480]) for (const skin of ['gemini-light','gemini-dark']) {
  await call('Emulation.setDeviceMetricsOverride',{width:viewportWidth,height,deviceScaleFactor:1,mobile:false});
  await evaluate(`document.querySelector('.test-shell').style.height='${height}px';document.documentElement.dataset.skin='${skin}';document.querySelector('.test-shell').dataset.skin='${skin}';document.querySelector('.hg-team-card').scrollTop=0`);
  await wait(100);
  const geometry=await evaluate(`(()=>{
   const card=document.querySelector('.hg-team-card'),board=document.querySelector('.hg-team-board'),lane=board.querySelector('.hg-lane');
   const c=card.getBoundingClientRect(),b=board.getBoundingClientRect(),l=lane.getBoundingClientRect();
   return {boardHeight:b.height,laneHeight:l.height,visibleLane:Math.max(0,Math.min(c.bottom,l.bottom,innerHeight)-Math.max(c.top,l.top,0)),overflow:card.scrollWidth>card.clientWidth,scrollable:card.scrollHeight>card.clientHeight};
  })()`);
  assert.ok(geometry.boardHeight>=120,JSON.stringify(geometry));
  assert.ok(geometry.laneHeight>=120,JSON.stringify(geometry));
  assert.ok(geometry.visibleLane>=40,JSON.stringify(geometry));
  assert.equal(geometry.overflow,false,'no horizontal clipping in docked card');
  assert.equal(geometry.scrollable,true,'long content scrolls vertically');
  await evaluate(`document.querySelector('.hg-task').scrollIntoView({block:'center'})`);
  assert.equal(await evaluate(`(()=>{const task=document.querySelector('.hg-task'),r=task.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('.hg-task')===task})()`),true,'task actually visible and hit-testable');
  console.log('layout',viewportWidth,height,skin,JSON.stringify(geometry));
 }
 // Long selected-member output also remains reachable without an inner collapsed board.
 await evaluate(`document.querySelectorAll('.hg-member-option')[1].click();document.querySelector('.hg-lane-text').scrollIntoView({block:'end'})`);
 assert.ok(await evaluate(`document.querySelector('.hg-team-board').getBoundingClientRect().height`)>120);
 await evaluate(`document.querySelector('.hg-member-reset').click()`);
 pending=true;config.id='req-2';team.seq++;await wait(1800);
 assert.equal(await evaluate('document.querySelectorAll(".hg-setup-member").length'),2);
 await evaluate('document.querySelector(".hg-setup-cancel").click()');await wait(300);
 assert.equal(posted.cancel,true);assert.equal(posted.sessionId,'s1');
 console.log('Headless Chrome UI checks passed (configuration confirm/cancel/error, poll draft/focus preservation, member selection; full production CSS, 8 desktop/narrow x 800/480px x light/dark geometry cases)');
 if (process.env.TEAM_UI_SCREENSHOT) { const screenshot=await call('Page.captureScreenshot');fs.writeFileSync(process.env.TEAM_UI_SCREENSHOT,Buffer.from(screenshot.result.data,'base64')); }
} finally {
 // Let Chromium release its profile locks before removing the isolated test directory.
 if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({id:999999,method:'Browser.close'}));
 for (let i=0;i<30 && chrome.exitCode===null;i++) await wait(100);
 ws?.close();if(chrome.exitCode===null)chrome.kill();server.close();
 await wait(500);
 try { await fs.promises.rm(userData,{recursive:true,force:true,maxRetries:10,retryDelay:300}); }
 catch(error) { console.warn('Temporary browser profile cleanup deferred:',userData,error.code); }
}
