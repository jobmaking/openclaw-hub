'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {mountAgenda}=require('../lib/agenda');
const {notSaved}=require('../lib/agenda-turns');
const {decorate,strip}=require('../lib/hub-identity');
const express=require('express');
const agents=['primary','assistant','third','second','fourth','fifth','support','sixth','shared'];
const initial=Date.parse('2026-12-30T15:00:00+01:00');
const add={action:'upsert',subject:'plazo-27',title:'Comprobar pedido',at:'2027-01-03T08:30:00+01:00',deadline:'2027-01-04T10:00+01:00'};
async function fixture(t,agent='primary'){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-turn-'));
  const state={now:initial,ok:true,sessionId:'session1',agent,managed:false,kind:'session'};
  const save=(file,v)=>fs.writeFileSync(path.join(dataDir,file),JSON.stringify(v),{mode:0o600});
  save('hub-agenda.json',{enabled:true,bindings:[{owner:'owner',agent:'primary',digest:'1'.repeat(64)}]});
  save('hub-agenda-chats.json',{enabled:true,pairs:agents.map(agent=>({owner:'owner',agent}))});
  const shared='shared';
  const access={canAgent:(owner,agent)=>state.ok && (owner==='owner' || agent===shared),canKnown:(owner,link,key)=>access.canAgent(owner,link.id),
    isManagedLineage:()=>state.managed,validRow:(l,k,row)=>row.key===k,user:name=>({allowedAgents:name==='owner'?agents:[shared]})};
  const users=()=>[{u:'owner'},{u:'other'}];
  const getLink=id=>({id,connected:true,cfg:{gatewayAgentId:id==='support'?id:'main'},req:async(m,p)=>{
    assert.equal(m,'sessions.describe');return {ok:true,payload:{session:{key:p.key,sessionId:state.sessionId}}};}});
  const key='agent:'+getLink(agent).cfg.gatewayAgentId+':dashboard:example';
  const app=express();app.use(express.json());const service=mountAgenda(app,{dataDir,access,getLink,users,interval:0,clock:()=>state.now,
    sessionKind:()=>state.kind,requireAuth(req,res,next){req.user=req.get('X-Test-Owner');next();}});
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});
  t.after(()=>{server.close();service.close();fs.rmSync(dataDir,{recursive:true,force:true});});
  const list=async(account='owner')=>fetch('http://127.0.0.1:'+server.address().port+'/api/agenda',{method:'POST',
    headers:{'Content-Type':'application/json','X-Hub-Agenda':'1','X-Test-Owner':account},body:JSON.stringify({action:'list',account})});
  let run=0;const api=service.turns;
  async function turn(op=add,accepted=true){
    const ctx=await api.prepare('owner',agent,key,decorate('Gestión','owner','Owner'));
    assert.ok(ctx);const id=++run+'-run';if(accepted)ctx.accepted(id);
    const nonce=ctx.message.match(/HUB_AGENDA:([a-f0-9]+)/)[1];
    const text='Respuesta\nHUB_AGENDA:'+nonce+' '+JSON.stringify(op);
    const p={sessionKey:key,sessionId:state.sessionId,state:'final',runId:id,message:{role:'assistant'}};
    return {ctx,p,text,finish:async(overrides={},s=text)=>api.finish(agent,{...p,...overrides},s)};
  }
  return {state,service,api,turn,key,agent,list};
}
for(const agent of agents)test('new dashboard chat: '+agent+' — create, list, revise and resolve',async t=>{
  const f=await fixture(t,agent);const one=await f.turn();
  assert.equal(strip(one.ctx.message),'Gestión');assert.match(one.ctx.message,/sin pedir permiso/);assert.doesNotMatch(one.ctx.message,/silencio|horario laboral/i);
  // La guía va detrás del texto: el título automático del gateway lee el inicio del primer mensaje.
  assert.ok(one.ctx.message.indexOf('[HUB · Recordatorios ')>one.ctx.message.indexOf('Gestión'));
  assert.ok(one.ctx.message.slice(0,1000).includes('Gestión'));
  const out=await one.finish();assert.match(out,/creado/);assert.equal(await one.finish(),'Respuesta');assert.equal(f.api.receipt(agent,f.key,one.text,'owner'),out);
  assert.equal(f.api.receipt(agent,f.key,one.text,'other'),'Respuesta');
  const j=await (await f.list()).json();assert.deepEqual(j.chatAgents,agents);assert.equal(j.items.length,1);const item=j.items[0];
  assert.equal(item.at,Date.parse(add.at));assert.equal(item.agent,agent);assert.equal(item.key,f.key);assert.equal(item.status,'pending');
  assert.equal((await f.list('other')).status,403);
  const two=await f.turn({subject:add.subject,action:'upsert',priority:'important'});
  if(agent==='shared')assert.doesNotMatch(two.ctx.message,/Comprobar pedido/);else assert.match(two.ctx.message,/Comprobar pedido/);
  assert.match(await two.finish(),/actualizado/);const updated=(await (await f.list()).json()).items[0];assert.equal(updated.id,item.id);assert.equal(updated.priority,'important');assert.equal(updated.deadline,item.deadline);
  assert.match(await (await f.turn({action:'resolve',subject:add.subject})).finish(),/resuelto/);
  const done=await (await f.list()).json();assert.equal(done.items.length,1);assert.equal(done.items[0].automatic,true);assert.equal(done.items[0].status,'done');
  assert.match(await (await f.turn()).finish(),/sin cambios/);assert.equal(f.service.store.list('other').length,0);
});
test('no replay of history, other user, unrelated agents, tools, cron, aborted, stale or fabricated turns',async t=>{
  const f=await fixture(t);const decorated=decorate('Hola','owner','Owner');
  for(const args of [['other',f.agent,f.key,decorated],['owner','secondary',f.key,decorated],['owner',f.agent,'agent:main:cron:job',decorated],['owner',f.agent,f.key,'/test']])assert.equal(await f.api.prepare(...args),null);
  const base=await f.turn(add,false);assert.equal(await base.finish(),'Respuesta');assert.equal(f.api.receipt(f.agent,f.key,base.text,'owner'),'Respuesta');
  for(const change of [{state:'aborted'},{message:{role:'user'}},{message:{role:'toolResult'}},{sessionId:'reset'},{isHeartbeat:true},{sessionKey:'other'},{runId:'other'},{agentId:'secondary'},{message:{role:'assistant',stopReason:'error'}}]){
    const a=await f.turn();assert.doesNotMatch(await a.finish(change),/Work · Recordatorios:/);
  }
  const a=await f.turn();await a.finish({},base.text);assert.equal(f.service.store.list('owner').length,0);
  for(const [k,v] of Object.entries({managed:true,kind:'cron',now:initial+7*3600000,sessionId:'rotated',ok:false})){
    const b=await f.turn();const prev=f.state[k];f.state[k]=v;assert.doesNotMatch(await b.finish(),/Work · Recordatorios:/);f.state[k]=prev;
  }
  assert.equal(f.service.store.list('owner').length,0);
});
test('a stale response cannot override a user action and a batch is atomic',async t=>{
  const f=await fixture(t);const first=await f.turn();await first.finish();const b=await f.turn({action:'resolve',subject:add.subject});
  const s=f.service.store,row=s.list('owner')[0];s.user('owner',{action:'snooze',id:row.id,rev:row.rev,at:initial+86400000});
  assert.match(await b.finish(),/No se pudo/);assert.equal(s.list('owner')[0].status,'pending');
  const batch=await f.turn([{...add,subject:'new'}, {...add,subject:'bad',owner:'other'}]);assert.match(await batch.finish(),/No se pudo/);assert.equal(s.list('owner').length,1);
  const c=await f.turn({...add,at:'2027-02-30T11:00+01:00'});assert.match(await c.finish(),/No se pudo/);
});
test('only an exact assistant final is actionable; streaming and history never write',async t=>{
  const f=await fixture(t);const a=await f.turn();const buf=[...a.text].map(deltaText=>f.api.delta(f.agent,{...a.p,deltaText})).join('');
  assert.equal(buf.trim(),'Respuesta');assert.equal(f.service.store.list('owner').length,0);
  const lit='\x60\x60\x60\n'+a.text;assert.equal(await a.finish({},lit),lit.split('HUB_AGENDA:')[0].trimEnd());assert.equal(f.service.store.list('owner').length,0);
  const copy=decorate('[HUB · Recordatorios 1234567890abcdef] example','owner','Owner');assert.match(strip(copy),/example/);
});
