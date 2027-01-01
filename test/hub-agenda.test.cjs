'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const express=require('express');
const {AgendaStore,quiet}=require('../lib/agenda-store');
const {mountAgenda,replyCheck}=require('../lib/agenda');
const scope={owner:'a',agent:'primary',key:'agent:main:dashboard:fixture',sessionId:'unique'};
const create={action:'upsert',title:'Comprobar el plazo',subject:'quote-42'};
const initial=Date.parse('2026-12-30T12:15:00Z');
function home(t){const d=fs.mkdtempSync(path.join(os.tmpdir(),'agenda-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d;}
function db(t){const d=home(t),clock={now:initial},s=new AgendaStore(d,()=>clock.now);t.after(()=>s.db.close());return {s,clock,d};}
const ok=()=>true;
test('one durable row per event; requires a revision for changed content',t=>{
  const {s,d}=db(t);const first=s.agent(scope,create);assert.equal(s.agent(scope,create).id,first.id);
  assert.throws(()=>s.agent(scope,{...create,title:'Cambió'}),{agendaStatus:409});
  const changed=s.agent(scope,{...create,title:'Cambió',rev:1});assert.equal(changed.rev,2);
  const other=new AgendaStore(d);assert.equal(other.list('a').length,1);assert.equal(other.item('a',first.id).title,'Cambió');other.db.close();
  assert.equal(fs.statSync(path.join(d,'hub-agenda','agenda.sqlite3')).mode&0o777,0o600);
});
test('read is not done; different devices cannot overwrite a snooze',t=>{
  const {s,clock}=db(t);const deadline=clock.now+3600000,at=clock.now+86400000;
  const {id}=s.agent(scope,{...create,deadline});assert.equal(s.user('a',{id,rev:1,action:'read'}).status,'pending');
  const next=s.user('a',{id,rev:2,action:'snooze',at});assert.equal(next.deadline,deadline);
  assert.throws(()=>s.user('a',{id,rev:2,action:'done'}),{agendaStatus:409});
  const r=s.agent(scope,{...create,deadline,at:clock.now,rev:3});assert.equal(r.at,at);assert.equal(s.claim('a',ok,'screen'),null);
  clock.now=at;assert.equal(s.claim('a',ok,'screen').count,1);
  s.user('a',{id,rev:r.rev,action:'done'});assert.equal(s.agent(scope,create).status,'done');
});
test('mute suppresses retries; only explicit restore reopens',t=>{
  const {s}=db(t);const {id}=s.agent(scope,create);s.user('a',{id,action:'mute',rev:1});
  assert.equal(s.agent(scope,create).status,'muted');assert.equal(s.claim('a',ok,'screen'),null);
  assert.equal(s.user('a',{id,action:'restore',rev:2}).status,'pending');
});
test('silent history and one batch across agents, tabs and restarts',t=>{
  const {s,d}=db(t);s.agent(scope,{...create,priority:'info'});assert.equal(s.claim('a',ok,'screen'),null);
  s.agent({...scope,agent:'second'},{...create,priority:'critical'});s.agent({...scope,agent:'assistant'},create);
  const b=s.claim('a',ok,'screen');assert.equal(b.count,2);assert.equal(b.critical,true);assert.equal(b.summary.urgent,1);
  const fresh=new AgendaStore(d,()=>initial);assert.equal(fresh.claim('a',ok,'screen'),null);fresh.db.close();
});
test('daily digest and cooling interval; future item does not fire early',t=>{
  const {s,clock}=db(t);s.agent(scope,{...create,at:initial+60000});assert.equal(s.claim('a',ok,'screen').count,0);
  clock.now+=60000;assert.equal(s.claim('a',ok,'screen').count,1);s.agent(scope,{...create,subject:'two'});
  assert.equal(s.claim('a',ok,'screen'),null);clock.now+=300000;assert.equal(s.claim('a',ok,'screen').count,1);
  clock.now+=86400000;assert.equal(s.claim('a',ok,'screen').summary.today,2);
});
test('quiet hours span midnight, DST and exact end; no silent resolution',t=>{
  const {s,clock}=db(t);const p=s.prefs('a').settings;
  for(const time of ['2026-03-29T00:55Z','2026-03-29T01:10Z','2026-10-25T01:30Z'])assert.equal(quiet(p,Date.parse(time)),true);
  clock.now=Date.parse('2026-12-30T22:00Z');s.agent(scope,create);assert.equal(s.claim('a',ok,'screen'),null);
  clock.now=Date.parse('2026-12-31T07:00Z');assert.equal(s.claim('a',ok,'screen').count,1);
});
test('late results cannot undo user actions or cross owners',t=>{
  const {s}=db(t);const r=s.agent(scope,{...create,replyTo:'<a@host.test>'});assert.equal(s.claim('a',ok,'screen').count,0);
  assert.throws(()=>s.user('b',{...r,action:'done'}),{agendaStatus:404});
  s.user('a',{id:r.id,rev:1,action:'mute'});s.completeCheck({...r,owner:'a'},'resolved');assert.equal(s.item('a',r.id).status,'muted');
});
test('checks are structured, no free-form input or timestamps in the past',t=>{
  const {s}=db(t);for(const patch of [{title:''},{title:'a\nb'},{detail:'x'.repeat(601)},{replyTo:'http://localhost'},{at:1},{priority:'vip'},{subject:'../oops'}])assert.throws(()=>s.agent(scope,{...create,...patch}));
  assert.throws(()=>s.user('a',{action:'settings',settings:{...s.prefs('a').settings,quietStart:'26:00'},version:0}));
});
async function fixture(t,opts={}){
  const dataDir=home(t),secret=crypto.randomBytes(32).toString('base64url'),file=path.join(dataDir,'fixture-key');fs.writeFileSync(file,secret,{mode:0o600});
  fs.writeFileSync(path.join(dataDir,'hub-agenda.json'),JSON.stringify({enabled:true,bindings:[{owner:'a',agent:'primary',digest:crypto.createHash('sha256').update(secret).digest('hex'),reader:'test'}]}));
  const app=express();app.use(express.json());const state={now:initial,allowed:true,second:false,push:[],verdict:'pending'};
  const access={canAgent:u=>state.allowed&&u==='a',canKnown:u=>u==='a'||state.second,isManagedLineage:()=>false,authorize:async()=>true,validRow:(l,k,row)=>row.key===k};
  const link={cfg:{},connected:true,req:async()=>({ok:true,payload:{session:scope}})};
  const service=mountAgenda(app,{dataDir,access,getLink:()=>link,sessionKind:()=> 'session',users:()=>[{u:'a'},{u:'b'}],interval:0,
    reader:async()=>state.verdict,hasPush:ok,sendPush:async(u,p)=>state.push.push(p),clock:()=>state.now,
    requireAuth(req,res,next){req.user=req.get('X-Fixture');return req.user?next():res.sendStatus(401);},...opts});
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});t.after(()=>{server.close();service.close?.();});
  const url='http://127.0.0.1:'+server.address().port;
  const post=(route,body,headers)=>fetch(url+route,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const user=(p={},h={})=>post('/api/agenda',{action:'list',account:'a',...p},{'X-Fixture':'a','X-Hub-Agenda':'1',...h});
  const agent=(op=create,overrides={},headers={})=>post('/internal/agenda',{key:scope.key,sessionId:scope.sessionId,operation:op,...overrides},{Authorization:'Bearer '+secret,...headers});
  return {state,service,agent,user,url,file};
}
test('public tenants cannot mount either path even if policy exists',async t=>{
  const f=await fixture(t,{publicTenant:{}});assert.equal((await f.user()).status,404);assert.equal((await f.agent()).status,404);assert.equal(f.service.enabled('a'),false);
});
test('reject missing login, other account, origin, wrong token, forged source and ambiguous sessions',async t=>{
  const {agent,user,state}=await fixture(t);
  assert.equal((await user({},{'X-Fixture':''})).status,401);assert.equal((await user({},{'X-Fixture':'b'})).status,403);
  assert.equal((await user({account:'b'})).status,403);assert.equal((await user({},{'X-Hub-Agenda':''})).status,403);
  assert.equal((await agent(create,{},{Authorization:''})).status,401);
  assert.equal((await agent(create,{},{Origin:'https://example.test'})).status,403);
  assert.equal((await agent({...create,owner:'b'})).status,400);
  assert.equal((await agent(create,{sessionId:'replaced'})).status,409);
  assert.equal((await agent(create,{key:'agent:main:cron:job'})).status,403);
  state.second=true;assert.equal((await agent()).status,403);state.second=false;assert.equal((await agent()).status,200);
  state.allowed=false;assert.equal((await user()).status,403);assert.equal((await agent()).status,403);
});
test('native factory to HTTP to user and back, scoped by actual tool context',async t=>{
  const {user,url,file}=await fixture(t);const plugin=(await import('../integrations/hub-agenda/index.js')).default;let factory;
  plugin.register({pluginConfig:{endpoint:url+'/internal/agenda',agents:{main:file}},registerTool:f=>factory=f});
  const ctx={agentId:'main',sessionKey:scope.key,sessionId:scope.sessionId};assert.equal(factory({...ctx,agentId:'foreign'}),null);
  const run=p=>factory(ctx).execute('fixture',p);
  await assert.rejects(run({...create,at:'2026-12-30T16:00'}));await assert.rejects(run({...create,key:'foreign'}));
  const {details:r}=await run({...create,at:'2026-12-30T14:00:00+01:00'});
  assert.equal(r.at,Date.parse('2026-12-30T13:00Z'));assert.equal((await (await user()).json()).items[0].id,r.id);
  const {details:l}=await run({action:'list'});assert.equal(l.items.length,1);
  const {details:d}=await run({action:'resolve',subject:create.subject,rev:l.items[0].rev});assert.equal(d.status,'done');assert.equal(d.automatic,true);
});
for(const verdict of ['resolved','pending','unknown','invalid'])test('conditional check: '+verdict,async t=>{
  const {user,agent,service,state}=await fixture(t);state.verdict=verdict;
  const r=await agent({...create,replyTo:'<test@host.test>'});assert.equal(r.status,200);await service.tick();
  const item=(await (await user()).json()).items[0];assert.equal(item.status,verdict==='resolved'?'done':'pending');
  assert.equal(item.check,verdict==='resolved'?null:verdict==='pending'?'pending':'unknown');assert.equal('condition' in item,false);
});
test('background push is opt-in, generic, grouped, and never an acknowledgement',async t=>{
  const {user,agent,service,state}=await fixture(t);await agent();state.now+=30000;await service.tick();assert.equal(state.push.length,0);
  const {settings,version}=await (await user()).json();assert.equal((await user({action:'settings',settings:{...settings,push:true},version})).status,200);
  await service.tick();await service.tick();assert.equal(state.push.length,1);assert.equal(JSON.stringify(state.push).includes(create.title),false);
  assert.equal((await (await user()).json()).items[0].status,'pending');
});
test('a failed push does not permanently consume a screen hint',async t=>{
  const {s,clock}=db(t);const prefs=s.prefs('a');prefs.settings.push=true;s.savePrefs('a',prefs);
  s.agent(scope,create);const b=s.claim('a',ok,'push');s.releaseFailedPush('a',b);
  clock.now+=300000;assert.equal(s.claim('a',ok,'push'),null);assert.equal(s.claim('a',ok,'screen').count,1);
});
test('missing reader does not indicate success',async t=>{
  assert.equal(await replyCheck(path.join(home(t),'absent.sock'),'<test@host.test>'),'unknown');
});
