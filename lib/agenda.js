'use strict';
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const crypto=require('node:crypto');
const {AgendaStore,check,plain,visible,pending}=require('./agenda-store');

// Read-only local adapter. No agent-controlled URL, executable, mailbox or query.
function replyCheck(socketPath,messageId) {
  return new Promise(resolve=>{
    const request=http.request({socketPath,path:'/reply',method:'POST',headers:{'Content-Type':'application/json'},
      signal:AbortSignal.timeout(8500)},res=>{
      let body='';res.setEncoding('utf8');
      res.on('data',chunk=>{body+=chunk;if(body.length>80)res.destroy();});
      res.on('error',()=>resolve('unknown'));
      res.on('end',()=>resolve(res.statusCode===200 && res.complete && /^(pending|resolved)$/.test(body)?body:'unknown'));
    });
    request.on('error',()=>resolve('unknown'));request.end(JSON.stringify({messageId}));
  });
}
function config(home) {
  try {
    const file=path.join(home,'hub-agenda.json');
    const options=JSON.parse(fs.readFileSync(file,'utf8'));
    check(options.enabled===true && Array.isArray(options.bindings) && options.bindings.length>0);
    const seen=new Set(),pairs=new Set();
    for(const b of options.bindings){
      check(plain(b.owner,80) && plain(b.agent,80) && /^[a-f0-9]{64}$/.test(b.digest) && !seen.has(b.digest));
      check(!b.reader || /^[a-z0-9_-]{1,60}$/.test(b.reader));
      const pair=JSON.stringify([b.owner,b.agent]);check(!pairs.has(pair));pairs.add(pair);seen.add(b.digest);
    }
    return options.bindings;
  }catch(e){if(e.code!=='ENOENT')console.warn('[agenda] Disabled: invalid private policy');return [];}
}
function mountAgenda(app,{dataDir,publicTenant,getLink,access,sessionKind,requireAuth,users,sendPush,hasPush,
  clock=Date.now,reader=replyCheck,interval=15000}) {
  if(publicTenant)return {enabled:()=>false};
  const bindings=config(dataDir);
  const {loadTurnPolicy,mountTurns}=require('./agenda-turns');
  const policy=loadTurnPolicy(dataDir);
  if(!bindings.length && !policy)return {enabled:()=>false};
  const store=new AgendaStore(dataDir,clock);
  // A dashboard assignment is NOT a machine credential. Never infer all agents
  // from a missing allowlist, or use one account's service token for another.
  const assigned=owner=>{
    const list=access.user?.(owner)?.allowedAgents;
    if(!Array.isArray(list) || !list.every(id=>typeof id==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id)))return [];
    return [...new Set(list)].filter(id=>access.canAgent(owner,id) && !!getLink(id));
  };
  const canTurn=(owner,agent)=>!!policy && assigned(owner).includes(agent) && policy(owner,agent);
  const chatCatalog=owner=>policy?assigned(owner).filter(id=>policy(owner,id)):[];
  const exclusive=r=>!users().some(u=>u.u!==r.owner && access.canKnown(u.u,getLink(r.agent),r.key));
  const turns=policy?mountTurns({store,canTurn,getLink,access,sessionKind,clock,exclusive}):null;
  const allowed=(owner,agent)=>bindings.some(b=>b.owner===owner && b.agent===agent) && access.canAgent(owner,agent);
  const enabled=owner=>chatCatalog(owner).length>0 || bindings.some(b=>b.owner===owner && allowed(owner,b.agent));
  const admit=r=>{
    const link=getLink(r.agent);
    return !!link && access.canKnown(r.owner,link,r.key) && !access.isManagedLineage(link,r.key)
      && (r.fromTurn===true ? canTurn(r.owner,r.agent) : allowed(r.owner,r.agent) && exclusive(r));
  };
  const route=fn=>async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    try {check(req.is('application/json') && JSON.stringify(req.body||{}).length<=8192);await fn(req,res);}
    catch(e){const status=e.agendaStatus||503;res.status(status).json({error:status===409?'Ha cambiado. Actualiza la agenda.':'No se pudo completar la operación.'});}
  };
  if(bindings.length)app.post('/internal/agenda',route(async(req,res)=>{
    check(!req.get('Origin') && !req.get('Cookie'),403);
    const bearer=/^Bearer ([A-Za-z0-9_-]{40,128})$/.exec(req.get('Authorization')||'');check(bearer,401);
    const digest=crypto.createHash('sha256').update(bearer[1]).digest();
    const b=bindings.find(b=>crypto.timingSafeEqual(digest,Buffer.from(b.digest,'hex')));check(b,403);
    const {agent,owner}=b,{key,sessionId,operation}=req.body;
    check(plain(key,512) && plain(sessionId,256) && operation && typeof operation==='object');
    const scope={owner,agent,key,sessionId},link=getLink(agent);
    check(admit(scope) && key.startsWith('agent:'+(link.cfg.gatewayAgentId||'main')+':dashboard:'),403);
    check(link.connected,503);
    check(await access.authorize(owner,link,key),403);
    const reply=await link.req('sessions.describe',{key},2500),row=reply?.payload?.session;
    check(reply?.ok && row && row.sessionId===sessionId && sessionKind(row)==='session' && access.validRow(link,key,row) && admit(scope),409);
    check(Object.keys(operation).every(k=>['action','subject','title','detail','priority','at','deadline','replyTo','rev'].includes(k)));
    check(!operation.replyTo||b.reader,422);
    const result=store.atomic(()=>store.agent(scope,operation));
    res.json(result);
  }));
  app.post('/api/agenda',requireAuth,route(async(req,res)=>{
    const owner=req.user,p=req.body;
    check(enabled(owner) && req.get('X-Hub-Agenda')==='1' && p.account===owner,403);
    check(!req.get('Sec-Fetch-Site') || req.get('Sec-Fetch-Site')==='same-origin',403);
    const permitted=r=>r.owner===owner && admit(r);
    if(p.action==='poll') {
      const notice=p.foreground===true?store.claim(owner,permitted,'screen'):null;
      const now=clock(),items=store.list(owner,false).filter(permitted);
      res.json({now,notice,due:items.filter(i=>pending(i,now)).length,
        nextAt:items.find(i=>i.at>now)?.at||null});return;
    }
    if(p.action!=='list')store.atomic(()=>{
      if(p.action!=='settings')check(permitted(store.item(owner,p.id)),403);
      store.user(owner,p);
    });
    const {settings,version}=store.prefs(owner);
    const items=store.list(owner).filter(permitted).map(visible);
    const chatAgents=chatCatalog(owner);
    res.json({now:clock(),settings,version,items,chatAgents});
  }));
  let checking=false;
  async function tick() {
    if(checking)return;
    checking=true;
    try {
      for(const owner of new Set(users().map(account=>account.u))) {
        if(!enabled(owner))continue;
        const due=store.list(owner,false).filter(r=>r.at<=clock() && admit(r));
        const waiting=due.filter(r=>r.check==='waiting').slice(0,4);
        await Promise.all(waiting.map(async r=>{
          const b=bindings.find(b=>b.owner===r.owner && b.agent===r.agent);
          let status='unknown';
          try {if(b?.reader)status=await reader(path.join(dataDir,'agenda-readers',b.reader+'.sock'),r.condition);}
          catch { /* An unavailable source is not proof of absence. */ }
          if(admit(r))store.atomic(()=>store.completeCheck(r,status));
        }));
        if(!due.length || !store.prefs(owner).settings.push || !hasPush(owner))continue;
        // Allow a visible tab to claim the batch first. Closed clients get a single generic push.
        const batch=store.claim(owner,r=>admit(r)&&r.at<=clock()-18000,'push');
        if(batch) {
          try {
            const sent=await sendPush(owner,{title:batch.critical?'HUB · Atención prioritaria':'HUB · Recordatorios',
              body:'Tienes recordatorios pendientes en Mi trabajo.',tag:'hub-agenda',data:{url:'/#agenda'}});
            if(sent===0)store.releaseFailedPush(owner,batch);
          } catch {console.warn('[agenda] Push not confirmed; other accounts continue');}
        }
      }
    }finally{checking=false;}
  }
  const timer=interval && setInterval(()=>tick().catch(()=>console.warn('[agenda] Tick failed')),interval).unref();
  return {enabled,tick,store,turns,close(){if(timer)clearInterval(timer);store.db.close();}};
}
module.exports={mountAgenda,replyCheck};
