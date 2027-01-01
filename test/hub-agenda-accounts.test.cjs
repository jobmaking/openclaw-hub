'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const express=require('express');
const {mountAgenda}=require('../lib/agenda');
const {UserAccess}=require('../lib/user-access');
const {decorate}=require('../lib/hub-identity');
const key='agent:main:dashboard:private-check';
const time=Date.parse('2026-12-30T15:00:00+01:00');
async function fixture(t,opts={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-assigned-'));
  const file=path.join(dir,'hub-agenda-chats.json');
  fs.writeFileSync(file,JSON.stringify(opts.policy||{enabled:true,mode:'assigned'}),{mode:opts.mode||0o600});
  const accounts=[{u:'a',allowedAgents:['both']},{u:'b',allowedAgents:['both']},{u:'legacy'},{u:'zero',allowedAgents:[]}];
  const users=()=>accounts,access=new UserAccess({dataDir:dir,users});
  const links=new Map();const getLink=id=>links.get(id);
  function add(id){
    const row={key,agentId:'main',sessionId:'s1'};
    const link={id,connected:true,cfg:{},req:async()=>({ok:true,payload:{session:row}})};
    links.set(id,link);access.recordRows(link,[row]);
  }
  add('both');add('unassigned');
  const app=express();app.use(express.json());const sent=[];
  const service=mountAgenda(app,{dataDir:dir,getLink,users,access,sessionKind:()=> 'session',publicTenant:opts.publicTenant,
    requireAuth(req,res,next){req.user=req.get('X-Test-Owner');next();},interval:0,clock:()=>time,hasPush:()=>true,
    sendPush:async(u,p)=>{sent.push({u,p});return 1;}});
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});
  t.after(()=>{server.close();service.close?.();fs.rmSync(dir,{recursive:true,force:true});});
  const post=(u,body={},route='/api/agenda')=>fetch('http://127.0.0.1:'+server.address().port+route,{method:'POST',headers:{'content-type':'application/json','X-Hub-Agenda':'1','X-Test-Owner':u},body:JSON.stringify({account:u,action:'list',...body})});
  const api=async(u,p)=>{const r=await post(u,p);assert.equal(r.status,200);return r.json();};
  const create=(owner,agent='both')=>service.store.agent({owner,agent,key,sessionId:'s1',fromTurn:true},{action:'upsert',subject:'same',title:'Private '+owner,at:time-30000});
  const prepare=(owner,agent='both')=>service.turns.prepare(owner,agent,key,decorate('Sample',owner,'Sample'));
  return {service,accounts,access,links,add,post,api,create,prepare,sent};
}
test('agenda directives are not display snippets',()=>{
  const {excerpt}=require('../lib/hub-identity');
  assert.equal(excerpt('Hello\nHUB_AGENDA:1234567890abcdef {"subject":"private"}'),'Hello');
  assert.equal(excerpt('[HUB · Recordatorios 12345678…'), '');
  assert.equal(excerpt('A regular shared message'),'A regular shared message');
});
test('new account, assignment, withdrawal and removed link follow the live catalog, no service keys',async t=>{
  const f=await fixture(t);assert.equal(f.service.enabled('legacy'),false);assert.equal(f.service.enabled('zero'),false);
  assert.equal((await f.post('a',{},'/internal/agenda')).status,404);
  assert.equal(await f.prepare('a','unassigned'),null);assert.equal(await f.prepare('legacy'),null);
  f.add('fresh');assert.equal(await f.prepare('a','fresh'),null);
  f.accounts[0].allowedAgents.push('fresh');assert.deepEqual((await f.api('a')).chatAgents,['both','fresh']);
  assert.ok(await f.prepare('a','fresh'));assert.equal(await f.prepare('b','fresh'),null);
  const item=f.create('a','fresh');assert.equal((await f.api('a')).items[0].id,item.id);
  f.accounts[0].allowedAgents.pop();assert.equal((await f.api('a')).items.length,0);assert.equal((await f.post('a',{action:'done',id:item.id,rev:1})).status,403);
  f.accounts.push({u:'c',allowedAgents:['fresh']});assert.ok(await f.prepare('c','fresh'));assert.equal((await f.api('c')).items.length,0);
  f.links.delete('fresh');assert.equal((await f.post('c')).status,403);
});
test('an in-flight result cannot re-grant an agent after revocation',async t=>{
  const f=await fixture(t),ctx=await f.prepare('a');ctx.accepted('r');
  const tag=ctx.message.match(/HUB_AGENDA:[a-f0-9]+/)[0];f.accounts[0].allowedAgents=[];
  await f.service.turns.finish('both',{sessionKey:key,sessionId:'s1',runId:'r',state:'final',message:{role:'assistant'}},tag+' {"action":"upsert","subject":"stale","title":"event"}');
  assert.equal(f.service.store.list('a').length,0);
});
test('identical event in shared chat: separate delivery, summary, mute, preferences and counters',async t=>{
  const f=await fixture(t);const first=f.create('a'),second=f.create('b');assert.notEqual(first.id,second.id);
  const pa=await f.api('a'),pb=await f.api('b');assert.equal(pa.items.length,1);assert.equal(pb.items.length,1);
  await f.api('a',{action:'settings',settings:{...pa.settings,quietStart:'14:00',quietEnd:'16:00',push:true},version:pa.version});
  assert.deepEqual((await f.api('b')).settings,pb.settings);
  await f.api('b',{action:'settings',settings:{...pb.settings,push:true,digest:false},version:pb.version});
  await f.service.tick();await f.service.tick();assert.deepEqual(f.sent.map(x=>x.u),['b']);assert.ok(!JSON.stringify(f.sent).includes('Private'));
  assert.equal((await f.api('a',{action:'poll',foreground:true})).notice,null);
  await f.api('b',{action:'mute',id:second.id,rev:1});assert.equal((await f.api('a')).items[0].status,'pending');
  await f.api('a',{action:'settings',settings:pa.settings,version:1});const notice=await f.api('a',{action:'poll',foreground:true});
  assert.equal(notice.notice.summary.today,1);assert.equal(notice.due,1);assert.equal((await f.api('b',{action:'poll',foreground:true})).due,0);
});
test('no delivery from an agent after access is removed; no raw events in another chat prompt',async t=>{
  const f=await fixture(t);f.create('a');const a=await f.api('a');await f.api('a',{action:'settings',settings:{...a.settings,push:true},version:a.version});
  const second=await f.prepare('b');assert.doesNotMatch(second.message,/Private a/);
  f.accounts[0].allowedAgents=['unassigned'];await f.service.tick();assert.deepEqual(f.sent,[]);
  assert.equal((await f.api('a',{action:'poll',foreground:true})).due,0);
});
test('tenant and malformed or ambiguous policy do not enable the chat feature',async t=>{
  for(const opts of [{publicTenant:{}},{mode:0o644},{policy:{enabled:true,mode:'assigned',pairs:[]}},{policy:{enabled:true,mode:'all'}}]){
    const f=await fixture(t,opts);assert.equal(f.service.enabled('a'),false);assert.equal((await f.post('a')).status,404);
  }
});

test('reminders require the same verified sender as the authenticated account',async t=>{
  const f=await fixture(t);
  assert.equal(await f.prepare('a','both').then(v=>!!v),true);
  assert.equal(await f.service.turns.prepare('a','both',key,decorate('Sample','b','Other person')),null);
  assert.equal(await f.service.turns.prepare('b','both',key,decorate('Sample','a','Someone')),null);
});
test('concurrent users, same agent, chat, subject and opposite final order',async t=>{
  const f=await fixture(t),turns=f.service.turns;
  const start=async (owner,runId,action='upsert')=>{
    const ctx=await f.prepare(owner);assert.ok(ctx);ctx.accepted(runId);
    assert.doesNotMatch(ctx.message,/fixture-private/);
    const tag=ctx.message.match(/HUB_AGENDA:[a-f0-9]{16}/)[0];
    const op={action,subject:'one',...(action==='upsert'?{title:'fixture-private-'+owner}:{})};
    const text='Answer\n'+tag+' '+JSON.stringify(op);
    const p={sessionKey:key,sessionId:'s1',state:'final',runId,message:{role:'assistant'}};
    return {text,finish:()=>turns.finish('both',p,text)};
  };
  const a=await start('a','ra'),b=await start('b','rb');await b.finish();await a.finish();
  for(const [owner,other,item] of [['a','b',a],['b','a',b]]){
    const j=await f.api(owner);assert.equal(j.items.length,1);assert.equal(j.items[0].title,'fixture-private-'+owner);
    assert.match(turns.receipt('both',key,item.text,owner),/creado/);
    assert.equal(turns.receipt('both',key,item.text,other),'Answer');
    for(const action of ['done','mute','snooze','read','restore','recheck']){
      assert.equal((await f.post(other,{action,id:j.items[0].id,rev:1,at:time+86400000})).status,404);
    }
  }
  const done=await start('a','ra2','resolve');await done.finish();
  assert.equal((await f.api('a',{action:'poll',foreground:false})).due,0);
  assert.equal((await f.api('b',{action:'poll',foreground:false})).due,1);
  assert.equal((await f.api('b')).items[0].rev,1);
  f.accounts[0].allowedAgents=[];assert.equal(turns.receipt('both',key,a.text,'a'),'Answer');
});
test('stream with no ACK and partial, duplicated or invalid envelopes never exposes private fields',async t=>{
  const {service:{turns}}=await fixture(t);
  const raw='Answer\nHUB_AGENDA:0123456789abcdef {"title":"fixture-private"}';
  const p={sessionKey:key,sessionId:'s1',state:'final',runId:'late',message:{role:'assistant'}};
  for(const text of [raw,raw.slice(0,-1),raw+'\n'+raw,raw+'\nextra',raw.replace('HUB_AGENDA:','hub_agenda:')]){
    assert.equal([...text].map(deltaText=>turns.delta('both',{...p,deltaText})).join('').trim(),'Answer');
    assert.equal(await turns.finish('both',p,text),'Answer');
    for(const owner of ['a','b'])assert.equal(turns.receipt('both',key,text,owner),'Answer');
  }
});
test('speech source and speech cache exclude private reminder lines on shared chats',()=>{
  const {authoredText,spokenText}=require('../lib/voice-routes');
  const text='Respuesta pública\nHUB_AGENDA:0123456789abcdef {"title":"fixture-private"}';
  for(const content of [text,text.slice(0,-1),[{type:'text',text:text.slice(0,20)},{type:'text',text:text.slice(20)}]]){
    const body=authoredText({role:'assistant',content});assert.equal(body,'Respuesta pública');
    assert.equal(spokenText(body).text,'Respuesta pública');
  }
  assert.equal(authoredText({role:'assistant',content:text.split('\n')[1]}),'');
  assert.equal(authoredText({role:'assistant',content:'Mensaje normal'}),'Mensaje normal');
});
