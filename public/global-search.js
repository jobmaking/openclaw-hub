'use strict';
// No persistent index: titles, messages and the Work inventory keep their native ACLs.
(() => {
  const node=(tag,text,cls)=>{const el=document.createElement(tag);if(text)el.textContent=text;if(cls)el.className=cls;return el;};
  const button=(label,fn)=>{const el=node('button',label);el.type='button';el.onclick=fn;return el;};
  const fold=s=>String(s||'').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
  const safe=value=>typeof value==='string'&&!/HUB_AGENDA:|\[HUB\s*·\s*Recordatorios|Work\s*·\s*Recordatorios\s*:/iu.test(value);
  const trigger=document.getElementById('hub-search-trigger');
  const dialog=node('dialog');dialog.id='hub-find';dialog.setAttribute('aria-labelledby','hub-find-title');
  const header=node('div',null,'hf-head'),heading=node('h2','Buscar en el HUB');heading.id='hub-find-title';
  const close=()=>{clear();if(dialog.open)dialog.close();};
  const dismiss=button('Cerrar',close);header.append(heading,dismiss);
  const form=node('form'),input=node('input'),submit=node('button','Buscar');
  input.type='search';input.autocomplete='off';input.id='hub-find-input';input.maxLength=180;input.placeholder='Agente, chat, mensaje o archivo…';input.setAttribute('aria-label','Texto que quieres buscar');
  input.enterKeyHint='search';submit.type='submit';form.append(input,submit);
  const status=node('p'),results=node('div',null,'hf-results');status.setAttribute('role','status');
  const scopes=node('div',null,'hf-scopes');scopes.setAttribute('role','group');scopes.setAttribute('aria-label','Mostrar resultados');
  dialog.append(header,form,scopes,status,results);
  const labels={all:'Todo',agents:'Agentes',chats:'Chats',files:'Archivos',messages:'Mensajes'};
  let owner='',scope='all',controller,signature='',model={};
  const catalog=()=>JSON.stringify(state.agents.map(a=>a.id).sort());
  const permitted=()=>owner && state.user===owner && window.HubCapabilities?.workInbox===true && !$('app').classList.contains('hidden');
  function clear(){controller?.abort();controller=null;model={};input.value='';status.textContent='';results.replaceChildren();submit.disabled=false;}
  function current(){return dialog.open&&permitted()&&signature===catalog();}
  function catalogChanged(){if(dialog.open&&!current())close();}
  function open(){
    if(!permitted()||document.querySelector('dialog[open]'))return;
    if(!dialog.isConnected)document.body.append(dialog);
    clear();signature=catalog();scope='all';scopes.replaceChildren();
    for(const [key,name] of Object.entries(labels)){
      if(key==='messages'&&!supports('messageSearch'))continue;
      const tab=button(name,()=>{scope=key;paint();results.scrollTop=0;});tab.dataset.kind=key;scopes.append(tab);
    }
    dialog.showModal();local();input.focus();
  }
  async function activate(row){
    if(!current()||!state.agents.some(a=>a.id===row.agent)){close();return;}
    const user=owner,valid=()=>user===owner&&permitted()&&state.agents.some(a=>a.id===row.agent);
    close();
    if(row.delivery){
      if(!window.HubWorkInbox?.openFile(row.delivery))toast('El visor no está disponible. Actualiza Mi trabajo.');
      return;
    }
    closeNav();
    try{
      if(!row.key)await selectAgent(row.agent);
      else if(state.agent!==row.agent)await selectAgent(row.agent,row.key,{title:row.chatTitle||row.title,valid,anchor:row.anchor});
      else await selectSession(row.key,{label:row.chatTitle||row.title,anchor:row.anchor});
    }catch{if(valid())toast('No se pudo abrir la conversación. Vuelve a buscarla.');}
  }
  function paint(){
    if(!current())return;
    const previous=document.activeElement?.dataset.hfId;
    for(const tab of scopes.children)tab.setAttribute('aria-pressed',String(tab.dataset.kind===scope));
    const fragment=document.createDocumentFragment();let total=0;
    for(const [key,group] of Object.entries(model)){
      if(!group.length||(scope!=='all'&&scope!==key))continue;
      const limit=scope==='all'?4:group.length;
      total+=group.length;fragment.append(node('h3',labels[key]+' · '+group.length));
      for(const row of group.slice(0,limit)){
        const el=button('',()=>activate(row));el.dataset.hfId=row.id;el.dataset.result=key;el.className='hf-hit';
        if(window.HubMarks)el.append(HubMarks.mark(row.agent));
        el.append(node('strong',row.title),node('span',row.meta));fragment.append(el);
      }
      if(group.length>limit){const more=button('Ver '+group.length+' · '+labels[key],()=>{scope=key;paint();results.scrollTop=0;scopes.querySelector('[data-kind='+key+']').focus();});fragment.append(more);}
    }
    if(!total&&!submit.disabled&&input.value.trim())fragment.append(node('div',controller?'No hay coincidencias en esta vista.':'Pulsa Buscar para consultar todos tus agentes.', 'hf-empty'));
    results.replaceChildren(fragment);
    if(previous)Array.from(results.querySelectorAll('.hf-hit')).find(el=>el.dataset.hfId===previous)?.focus({preventScroll:true});
  }
  function local(){
    controller?.abort();controller=null;submit.disabled=false;
    const q=fold(input.value.trim());
    model={agents:state.agents.filter(a=>fold(a.name+' '+a.role).includes(q)).map(a=>({agent:a.id,id:'agent:'+a.id,title:a.name,meta:a.role||'Abrir agente'})),chats:[],files:[],messages:[]};
    status.textContent='Escribe y pulsa Buscar. Solo se consultan tus agentes y conversaciones autorizadas.';
    results.scrollTop=0;paint();
  }
  async function search(event){
    event.preventDefault();const q=input.value.trim();if(!q||!current()||submit.disabled)return;
    local();const request=controller=new AbortController();const allowed=()=>controller===request&&current()&&!request.signal.aborted;
    const agents=state.agents.slice(),names=new Map(agents.map(a=>[a.id,a.name]));
    const notes=new Set(),tasks=[];let failures=0,done=0;
    const match=value=>fold(value).includes(fold(q));
    const stamp=ts=>Number.isFinite(ts)&&ts>0?new Date(ts).toLocaleDateString('es-ES',{day:'numeric',month:'short',year:'numeric'}):'';
    const desc=(id,context,date)=>[names.get(id),context,stamp(date)].filter(Boolean).join(' · ');
    const add=(url,read)=>tasks.push(async()=>{
      const response=await fetch(url,{cache:'no-store',credentials:'same-origin',headers:{'X-Hub-Account':encodeURIComponent(owner)},signal:AbortSignal.any([request.signal,AbortSignal.timeout(11000)])});
      if(!allowed())return;
      if(response.status===401||response.status===409){close();toast('La cuenta ha cambiado. Recarga el HUB.');return;}
      if(!response.ok)throw Error('unavailable');
      const data=await response.json();if(allowed())read(data);
    });
    add('/api/work-inbox',data=>{
      if(!Array.isArray(data.deliveries))throw Error('inventory');
      if(data.more||data.partial)notes.add('Lista de archivos parcial.');
      notes.add('Archivos: últimos '+data.windowDays+' días.');
      for(const d of data.deliveries){
        if(!names.has(d.agent)||!d.key||!d.file?.id||!safe(d.file.title)||!safe(d.title)||!match(d.file.title+' '+d.title))continue;
        model.files.push({agent:d.agent,id:JSON.stringify(['file',d.agent,d.key,d.file.id]),title:d.file.title,meta:desc(d.agent,d.title,d.updatedAt),delivery:d});
      }
    });
    for(const a of agents)add('/api/sessions?'+new URLSearchParams({agent:a.id,titleQuery:q}),data=>{
      if(!Array.isArray(data.sessions))throw Error('sessions');
      if(data.truncated)notes.add('Se muestran los primeros chats.');
      for(const s of data.sessions){
        const title=sessionTitle(s);if(!s.key||!safe(title)||!match(title))continue;
        model.chats.push({agent:a.id,key:s.key,id:JSON.stringify(['chat',a.id,s.key]),title,meta:desc(a.id,s.source||'HUB',s.updatedAt)});
      }
    });
    if(supports('messageSearch'))for(const a of agents)add('/api/session-search?'+new URLSearchParams({agent:a.id,q}),data=>{
      if(!Array.isArray(data.results))throw Error('messages');
      if(data.indexing)notes.add('Hay mensajes aún sin indexar.');
      if(data.truncated||data.archivedTranscriptsExcluded||data.results.length>30)notes.add('Búsqueda de mensajes parcial.');
      for(const hit of data.results.slice(0,30)){
        if(!hit.sessionKey||!hit.messageId||!hit.sessionId||!hit.snippet||!safe(hit.snippet)||!safe(hit.label||''))continue;
        const row={agent:a.id,key:hit.sessionKey,id:JSON.stringify(['message',a.id,hit.sessionId,hit.messageId]),title:hit.snippet,meta:desc(a.id,hit.label,hit.timestamp),anchor:{messageId:hit.messageId,sessionId:hit.sessionId}};
        model.messages.push({...row,chatTitle:hit.label||'Conversación'});
      }
    });
    const count=tasks.length;submit.disabled=true;
    function progress(){status.textContent='Buscando · '+done+' de '+count+' consultas';}
    progress();
    async function worker(){
      while(allowed()&&tasks.length){const next=tasks.shift();try{await next();}catch{failures++;}
        if(!allowed())return;done++;progress();
        // Never move a target under a finger while results are arriving.
      }
    }
    await Promise.all([worker(),worker(),worker()]);if(!allowed())return;
    const total=Object.values(model).reduce((n,g)=>n+g.length,0);
    status.textContent=[failures?'Resultados parciales · '+failures+' consultas sin respuesta.':total===1?'1 coincidencia.':total+' coincidencias.',...notes].join(' ');
    submit.disabled=false;paint();
  }
  input.addEventListener('input',local);form.addEventListener('submit',search);
  dialog.addEventListener('cancel',e=>{e.preventDefault();close();});
  dialog.addEventListener('keydown',e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();return;}
    if(e.key!=='ArrowDown'&&e.key!=='ArrowUp')return;
    const hits=[input,...results.querySelectorAll('.hf-hit')],i=hits.indexOf(e.target);if(i<0)return;
    e.preventDefault();hits[(i+hits.length+(e.key==='ArrowDown'?1:-1))%hits.length].focus();
  });
  document.addEventListener('keydown',e=>{
    if(!owner||!permitted()||(!e.ctrlKey&&!e.metaKey)||e.altKey||e.shiftKey||e.isComposing||e.key.toLowerCase()!=='k')return;
    if(document.querySelector('dialog[open]')&&!dialog.open)return;
    e.preventDefault();if(dialog.open)input.focus();else open();
  });
  trigger?.addEventListener('click',open);
  window.HubGlobalSearch=Object.freeze({start(){owner=state.user;},reset(){close();owner='';},catalogChanged});
})();
