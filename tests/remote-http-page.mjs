import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as protocol from '../app/shared/relay-protocol.mjs';
const html = await readFile(new URL('../app/remote/phone.html', import.meta.url), 'utf8');
assert.equal(html, await readFile(new URL('../relay-server/phone.html', import.meta.url), 'utf8'));
const source = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/^import .*;$/gm, '');
const bootstrapAt = source.lastIndexOf('transport = await detectTransport();');
const script = source.slice(0, bootstrapAt);
const bootstrap = source.slice(bootstrapAt);
const record = { deviceId: '12345678-1234-1234-1234-123456789abc', token: 'a'.repeat(32), secret: 'b'.repeat(43) };
const tests = [];
function env(fetchImpl, options = {}) {
  const nodes = new Map(); const events = new Map(); const scheduled = []; const timers = new Set(); const intervals = new Set();
  const node = () => ({ textContent: '', value: '', disabled: false, style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){}, querySelectorAll(){return []}, replaceChildren(){}, querySelector(){return node()} });
  const document = { hidden: false, getElementById(id){if (!nodes.has(id)) { const element=node(); element.disabled=id==='pairBtn' && /id="pairBtn"[^>]*\bdisabled\b/.test(html); nodes.set(id,element); } return nodes.get(id)}, querySelectorAll(){return []}, addEventListener(type, fn){events.set(type,fn)}, createElement:node };
  const ctx = vm.createContext({ ...protocol, console, crypto: globalThis.crypto, isSecureContext:true, AbortController, URLSearchParams, TextDecoderStream, document, window:{addEventListener(type,fn){events.set(type,fn)},scrollTo(){}}, navigator:{}, location:{hash:'',search:'',pathname:'/phone',reload(){}}, history:{replaceState(){}}, localStorage:{getItem(){return null}}, clearDevice:async()=>{}, readDevice:options.readDevice ?? (async()=>record), writeDevice:options.writeDevice ?? (async()=>{}), fetch:fetchImpl,
    setTimeout(fn,ms){scheduled.push(ms);const t=setTimeout(()=>{timers.delete(t);fn()},ms>=8000 && ms!==15000?40:ms===15000?50:ms);timers.add(t);return t},clearTimeout(t){clearTimeout(t);timers.delete(t)},setInterval(fn,ms){const t=setInterval(fn,ms);intervals.add(t);return t},clearInterval(t){clearInterval(t);intervals.delete(t)} });
  vm.runInContext(script,ctx);
  const run = text => vm.runInContext(text,ctx);
  run(`device=${JSON.stringify(record)};transport='plain';directHttp=true;`);
  return {run,nodes,ctx,events,scheduled,close(){run('stopConnection()');for(const t of timers)clearTimeout(t);for(const t of intervals)clearInterval(t)}};
}
const json = (body,status=200) => ({ok:status>=200&&status<300,status,json:async()=>body});
async function result(options, data={}, extra={}) {const request=JSON.parse(options.body);return json({envelope:protocol.sealPlain('result',{replyTo:request.envelope.id,ok:true,data,...extra})});}
async function test(name,fn){await fn();tests.push(name);console.log('ok '+name)}
function deferred() { let resolve, reject; const promise = new Promise((yes,no)=>{resolve=yes;reject=no}); return {promise,resolve,reject}; }
const tick = () => new Promise(resolve=>setImmediate(resolve));
await test('pair is disabled in HTML and guarded while health negotiation is pending',async()=>{
  const health=deferred(); const calls=[];let reads=0;
  const e=env(async url=>{calls.push(url);return health.promise},{readDevice:async()=>{reads++;return null}});
  try {
    e.run('device=null');e.ctx.document.getElementById('pairCode').value=record.secret;
    assert.match(html, /id="pairBtn"[^>]*\bdisabled\b/);
    const boot=e.run(`(async()=>{${bootstrap}})()`);
    assert.equal(e.nodes.get('pairBtn').disabled,true);
    e.nodes.get('pairBtn').onclick();await e.run('pair()');
    assert.equal(reads,0);assert.deepEqual(calls,['/healthz']);assert.equal(e.run('bootReady'),false);
    health.resolve(json({mode:'direct',rpcVersion:1}));await boot;
    assert.equal(e.run('bootReady'),true);assert.equal(e.nodes.get('pairBtn').disabled,false);
  } finally {e.close()}
});
for (const scanned of [false,true]) await test(`delayed device read blocks early pairing then ${scanned?'hash auto':'manual'} pairing connects`,async()=>{
  const read=deferred(); const entered=deferred();const calls=[];const saved=[];
  const e=env(async(url,opts)=>{
    calls.push(url);
    if(url==='/healthz')return json({mode:'direct',rpcVersion:1,plainText:true});
    if(url==='/pair')return json(record);
    assert.equal(url,'/phone/invoke');return result(opts,{sessions:[]});
  },{readDevice:()=>{entered.resolve();return read.promise},writeDevice:async value=>saved.push(value)});
  try {
    e.ctx.isSecureContext=false;e.run('device=null');e.ctx.document.getElementById('pairCode').value=record.secret;
    if(scanned)e.ctx.location.hash='#c='+record.secret;
    const boot=e.run(`(async()=>{${bootstrap}})()`);await entered.promise;
    assert.equal(e.run('bootReady'),false);assert.equal(e.nodes.get('pairBtn').disabled,true);
    e.nodes.get('pairBtn').onclick();await e.run('pair()');await tick();
    assert.deepEqual(calls,['/healthz']);assert.equal(saved.length,0);
    read.resolve(null);await boot;
    if(!scanned){assert.equal(e.nodes.get('pairBtn').disabled,false);await e.run('pair()')}
    await e.run('refreshDirect(true)');await tick();
    assert.equal(saved.length,1);assert.equal(e.run('device.deviceId'),record.deviceId);
    assert.equal(e.nodes.get('deviceText').textContent,record.deviceId.slice(0,8));
    assert.equal(calls.filter(url=>url==='/pair').length,1);
    assert.equal(calls.filter(url=>url==='/phone/invoke').length,2);
    assert.equal(e.nodes.get('statusText').textContent,'已连接');
  } finally {e.close()}
});
await test('delayed existing device read resumes saved connection without scanned pairing',async()=>{
  const read=deferred();const entered=deferred();const calls=[];
  const e=env(async(url,opts)=>{calls.push(url);if(url==='/healthz')return json({mode:'direct',rpcVersion:1,plainText:true});assert.equal(url,'/phone/invoke');return result(opts,{sessions:[]})},{readDevice:()=>{entered.resolve();return read.promise}});
  try {
    e.ctx.isSecureContext=false;e.ctx.location.hash='#c='+record.secret;e.run('device=null');
    const boot=e.run(`(async()=>{${bootstrap}})()`);await entered.promise;
    await e.run('pair()');assert.deepEqual(calls,['/healthz']);
    read.resolve(record);await boot;await e.run('refreshDirect(true)');
    assert.equal(e.run('device.deviceId'),record.deviceId);assert.equal(calls.includes('/pair'),false);
    assert.equal(e.nodes.get('statusText').textContent,'已连接');
  }finally{e.close()}
});
await test('failed initial device read is visible and keeps pairing blocked',async()=>{
  const e=env(async()=>json({mode:'direct',rpcVersion:1}),{readDevice:async()=>{throw new Error('storage unavailable')}});
  try {
    await e.run(`(async()=>{${bootstrap}})()`);
    assert.equal(e.run('bootReady'),false);assert.equal(e.nodes.get('pairBtn').disabled,true);
    assert.equal(e.nodes.get('pairError').textContent,'storage unavailable');
    assert.equal(e.nodes.get('connectionError').textContent,'storage unavailable');
  }finally{e.close()}
});
await test('saved-device begin failure is surfaced by bootstrap',async()=>{
  const e=env(async()=>json({mode:'direct',rpcVersion:1}));
  try {
    e.run("deriveDeviceKey=async()=>{throw new Error('key derivation failed')}");
    await e.run(`(async()=>{${bootstrap}})()`);
    assert.equal(e.nodes.get('connectionError').textContent,'key derivation failed');
  }finally{e.close()}
});
await test('HTTPS probes healthz and negotiates direct HTTP',async()=>{let calls=0;const e=env(async url=>{assert.equal(url,'/healthz');calls++;return json({mode:'direct',rpcVersion:1})});try{assert.equal(await e.run('detectTransport()'),'sealed');assert.equal(e.run('directHttp'),true);assert.equal(calls,1)}finally{e.close()}});
for (const [name, response, expected] of [
  ['502', () => json({error:'bad gateway'},502), /暂不可用/],
  ['timeout', () => new Promise(()=>{}), /暂不可用/],
  ['network failure', () => {throw new Error('offline')}, /暂不可用/],
  ['old direct', () => json({mode:'direct'}), /升级电脑/],
  ['unexpected health', () => json({mode:'relay'}), /暂不可用/],
]) await test(`Quick Tunnel ${name} fails closed without pair or SSE`,async()=>{
  const calls=[];const e=env(async url=>{calls.push(url);return response()});
  try{
    e.ctx.location.hostname='test.trycloudflare.com';e.ctx.location.hash='#c='+'a'.repeat(43);
    await e.run(`(async()=>{${bootstrap}})()`);
    assert.equal(e.run('transport'),'');assert.equal(e.run('directHttp'),false);
    assert.equal(e.nodes.get('pairBtn').disabled,true);assert.match(e.nodes.get('transportError').textContent,expected);
    await e.run('pair()');assert.deepEqual(calls,['/healthz']);
  }finally{e.close()}
});
await test('Quick Tunnel current direct negotiates HTTP without SSE',async()=>{const e=env(async()=>json({mode:'direct',rpcVersion:1}));try{e.ctx.location.hostname='ok.trycloudflare.com';assert.equal(await e.run('detectTransport()'),'sealed');assert.equal(e.run('directHttp'),true)}finally{e.close()}});
await test('general relay health failure retains sealed SSE compatibility',async()=>{const e=env(async()=>{throw new Error('no healthz')});try{e.ctx.location.hostname='relay.example.com';assert.equal(await e.run('detectTransport()'),'sealed');assert.equal(e.run('directHttp'),false)}finally{e.close()}});
await test('old host falls back to sealed SSE',async()=>{const e=env(async()=>json({mode:'direct'}));try{assert.equal(await e.run('detectTransport()'),'sealed');assert.equal(e.run('directHttp'),false)}finally{e.close()}});
await test('begin and refresh never request SSE, polling is single flight',async()=>{const calls=[];const e=env(async(url,opts)=>{assert.equal(url,'/phone/invoke');const body=JSON.parse(opts.body);assert.equal(body.replyMode,'http');calls.push(body.envelope.pt.action);return result(opts,{sessions:[]})});try{await e.run('begin()');await Promise.all([e.run('refreshDirect(true)'),e.run('refreshDirect(true)')]);assert.deepEqual(calls,['pending.list','sessions.list']);assert.equal(e.nodes.get('statusText').textContent,'已连接')}finally{e.close()}});
await test('HTTP result binding rejects incorrect replyTo',async()=>{const e=env(async(url,opts)=>result(opts,{}, {replyTo:'wrong'}));try{await assert.rejects(e.run("invoke('pending.list',{})"),/不匹配/)}finally{e.close()}});
await test('business error is surfaced, write never retries',async()=>{let calls=0;const e=env(async(url,opts)=>{calls++;return result(opts,{}, {ok:false,message:'业务拒绝'})});try{await assert.rejects(e.run("invoke('task.dispatch',{})"),/业务拒绝/);assert.equal(calls,1)}finally{e.close()}});
await test('headers stall has hard deadline and abort signal',async()=>{let signal;const e=env(async(url,opts)=>{signal=opts.signal;return new Promise(()=>{})});try{await assert.rejects(e.run("invoke('task.dispatch',{})"),/结果未确认.*不要重复提交.*超时/);assert.equal(signal.aborted,true)}finally{e.close()}});
await test('HTTP write network failures warn against manual duplicate; business errors stay original',async()=>{
  for(const action of ['approval.decide','question.answer','run.stop','task.dispatch']){
    let calls=0;const e=env(async()=>{calls++;throw new Error('network failed')});
    try{await assert.rejects(e.run(`invoke('${action}',{})`),/结果未确认.*不要重复提交/);assert.equal(calls,1)}finally{e.close()}
  }
});
await test('JSON body stall has same hard deadline',async()=>{const e=env(async()=>({ok:true,status:200,json:()=>new Promise(()=>{})}));try{await assert.rejects(e.run("invoke('pending.list',{})"),/超时/)}finally{e.close()}});
await test('401 revokes credentials and aborts connection',async()=>{const e=env(async()=>json({error:'revoked'},401));try{await assert.rejects(e.run("invoke('pending.list',{})"),/失效/);assert.equal(e.run('device'),null)}finally{e.close()}});
await test('generation rejects late responses after connection destruction',async()=>{let finish;const e=env(async(url,opts)=>new Promise(resolve=>{finish=async()=>resolve(await result(opts,{sessions:[]}))}));try{const task=e.run("invoke('sessions.list',{})");await new Promise(r=>setImmediate(r));e.run('stopConnection()');await finish();await assert.rejects(task,/取消|更新/);assert.notEqual(e.nodes.get('statusText')?.textContent,'已连接')}finally{e.close()}});
await test('initial list failure never reports an empty successful list',async()=>{const e=env(async()=>json({error:'offline'},503));try{await e.run('begin()');await e.run('refreshDirect(true)');assert.match(e.nodes.get('sessionList').textContent,/读取失败/);assert.match(e.nodes.get('emptyCard').textContent,/读取失败/);assert.match(e.nodes.get('connectionError').textContent,/offline/)}finally{e.close()}});
await test('sealed request decrypts sealed result and rejects plaintext downgrade',async()=>{let downgrade=false;const key=await protocol.deriveDeviceKey(record.secret,record.deviceId);const e=env(async(url,opts)=>{const body=JSON.parse(opts.body);const request=await protocol.open(key,body.envelope);const payload={replyTo:request.id,ok:true,data:{value:7}};return json({envelope:downgrade?protocol.sealPlain('result',payload):await protocol.seal(key,'result',payload)})});try{e.ctx.testKey=key;e.run("transport='sealed';key=testKey");assert.equal((await e.run("invoke('pending.list',{})")).value,7);downgrade=true;await assert.rejects(e.run("invoke('pending.list',{})"),/传输格式/)}finally{e.close()}});
await test('legacy SSE invoke rejects stalled HTTP without unhandled promise rejection',async()=>{const unhandled=[];const listener=e=>unhandled.push(e);process.on('unhandledRejection',listener);const e=env(async()=>new Promise(()=>{}));try{e.run('directHttp=false;streamReady=null');await assert.rejects(e.run("invoke('task.dispatch',{})"),/回应|超时/);await new Promise(r=>setImmediate(r));assert.equal(unhandled.length,0)}finally{e.close();process.off('unhandledRejection',listener)}});
await test('health timeout on HTTPS stays sealed, never downgrades',async()=>{const e=env(async()=>new Promise(()=>{}));try{assert.equal(await e.run('detectTransport()'),'sealed');assert.equal(e.run('directHttp'),false)}finally{e.close()}});
await test('401 with stalled body revokes immediately',async()=>{const e=env(async()=>({ok:false,status:401,json:()=>new Promise(()=>{})}));try{await assert.rejects(e.run("invoke('pending.list',{})"),/失效/);assert.equal(e.run('device'),null)}finally{e.close()}});
await test('legacy 409 is accepted but 429 is a real error',async()=>{let status=409;const e=env(async()=>json({error:'rate limited'},status));try{e.run('directHttp=false');assert.equal((await e.run('postEnvelope({id:"x"})')).replayed,true);status=429;await assert.rejects(e.run('postEnvelope({id:"y"})'),/rate limited/)}finally{e.close()}});
await test('poll cadence skips fresh sessions, backs off failures and refreshes on resume',async()=>{let fail=false;const calls=[];const e=env(async(url,opts)=>{calls.push(JSON.parse(opts.body).envelope.pt.action);if(fail)return json({error:'offline'},503);return result(opts,{sessions:[]})});try{await e.run('begin()');await e.run('refreshDirect(true)');assert.ok(e.scheduled.includes(3000));calls.length=0;await e.run('refreshDirect()');assert.deepEqual(calls,['pending.list']);fail=true;await e.run('refreshDirect()');assert.ok(e.scheduled.includes(6000));fail=false;calls.length=0;e.events.get('visibilitychange')();await e.run('pollFlight');assert.deepEqual(calls,['pending.list','sessions.list']);assert.equal(e.nodes.get('emptyCard').textContent,'暂无待处理事项')}finally{e.close()}});
await test('result type and envelope id are validated',async()=>{let invalidId=false;const e=env(async(url,opts)=>{const request=JSON.parse(opts.body);const envelope=protocol.sealPlain(invalidId?'result':'pending.snapshot',{replyTo:request.envelope.id,ok:true});if(invalidId)envelope.id='not-an-id';return json({envelope})});try{await assert.rejects(e.run("invoke('pending.list',{})"),/不匹配/);invalidId=true;await assert.rejects(e.run("invoke('pending.list',{})"),/编号/)}finally{e.close()}});
console.log(`${tests.length}/${tests.length} passed (+ byte-identical pages)`);
