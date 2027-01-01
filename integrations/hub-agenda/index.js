import fs from 'node:fs';
const parameters={type:'object',additionalProperties:false,required:['action'],properties:{
  action:{type:'string',enum:['list','upsert','resolve']},
  subject:{type:'string',description:'Stable event key for retries/updates, e.g. quote-42. Required except list.'},
  rev:{type:'integer',description:'Exact current revision from list to update or resolve.'},
  title:{type:'string',description:'Plain action in the user language, up to 160 characters.'},
  detail:{type:'string',description:'Brief context, no secrets. Do not claim a conditional result in advance.'},
  priority:{type:'string',enum:['info','normal','important','critical']},
  at:{type:'string',description:'When to notify or check. ISO 8601 with explicit offset or Z. Defaults to now.'},
  deadline:{type:'string',description:'Real due date, independent of snooze. ISO 8601 with offset or Z.'},
  replyTo:{type:'string',description:'Only when asked to check for a direct reply. Exact outgoing Message-ID including <>. Requires enabled read-only adapter.'}
}};
export default {
  id:'hub-agenda',name:'HUB · Recordatorios',
  register(api){
    const cfg=api.pluginConfig || {};
    api.registerTool(ctx=>{
      const {agentId,sessionKey:key,sessionId}=ctx;
      if(!agentId || !Object.hasOwn(cfg.agents||{},agentId) || !key?.startsWith('agent:'+agentId+':dashboard:') || !sessionId)return null;
      return {name:'hub_reminder',label:'Recordatorios del HUB',parameters,
        description:'Manage reminders in this HUB chat only. Prefer this over extra messages. Reuse subject, list before editing, upsert the complete record. Info is silent; critical only for genuine emergencies. Never create routine all-ok messages. Resolve only on verified success. Respect muted, done and snoozed states. No email or Telegram. Never report success without a receipt.',
        async execute(_id,params,signal){
          const url=new URL(cfg.endpoint);
          if((url.protocol!=='https:' && !(url.protocol==='http:' && url.hostname==='127.0.0.1')) || url.username || url.password || url.search || url.hash || url.pathname!=='/internal/agenda')throw Error('Invalid HUB endpoint');
          const operation={...params};
          if(!Object.keys(operation).every(k=>Object.hasOwn(parameters.properties,k)))throw Error('Invalid reminder fields');
          for(const k of ['at','deadline'])if(operation[k]!=null){
            if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(operation[k]) || !Number.isFinite(Date.parse(operation[k])))throw Error('Explicit ISO timestamp and zone required');
            operation[k]=Date.parse(operation[k]);
          }
          let response;
          try {
            const file=cfg.agents[agentId],s=fs.lstatSync(file);
            if(!s.isFile() || s.mode & 0o077 || s.size>256)throw Error();
            const secret=fs.readFileSync(file,'utf8').trim();
            if(!/^[A-Za-z0-9_-]{40,128}$/.test(secret))throw Error();
            response=await fetch(url,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
              body:JSON.stringify({key,sessionId,operation}),signal:AbortSignal.any([AbortSignal.timeout(9000),...(signal?[signal]:[])])});
          } catch {throw Error('HUB unavailable. Check list before any retry.');}
          if(!response.ok)throw Error(response.status===422?'Read-only checker not enabled. No reminder saved.':'HUB rejected operation ('+response.status+'). Check list first.');
          const details=await response.json();
          if(!details.id && !Array.isArray(details.items))throw Error('Missing HUB receipt. Check list first.');
          return {content:[{type:'text',text:JSON.stringify(details)}],details};
        }};
    },{name:'hub_reminder',optional:true});
  }
};
