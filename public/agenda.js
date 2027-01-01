'use strict';
(() => {
  const node=(name,text)=>{const n=document.createElement(name);if(text)n.textContent=text;return n;};
  function start({account,root,name,show,inScope,active,open,onChange,onSignal,device}) {
    const controller=new AbortController(),{signal}=controller;
    let data=null,busy=false,error='',count=0,timer,prompt,hide,polling=false,seq=0,lastPaint='',initial='today';
    let epoch=0,stale=true;
    const due=(i,now)=>i.status==='pending' && i.at<=now && !['waiting','checking'].includes(i.check);
    function updateCount(n){
      stale=!Number.isSafeInteger(n)||n<0;
      count=stale?0:n;
      onSignal(count,stale);
    }
    function clearPrompt(){clearTimeout(hide);prompt?.remove();prompt=null;}
    const reset=()=>{initial='today';document.getElementById('agenda-outside')?.remove();seq++;data=null;busy=false;error='';lastPaint='';root.replaceChildren();window.HubAgendaView.reset();};
    function notice({summary:s,count:n,critical}) {
      prompt?.remove();clearTimeout(hide);
      prompt=node('aside');prompt.className='hub-agenda-notice';prompt.setAttribute('role','status');
      const title=node('strong',s?'Tu agenda de hoy':critical?'Atención prioritaria':'Recordatorios');
      const copy=node('span',s?[s.today+' pendientes',s.urgent?s.urgent+' prioritarios':'',s.resolved?s.resolved+' resueltos automáticamente':''].filter(Boolean).join(' · '):
        n===1?'Un recordatorio requiere tu atención.':n+' recordatorios requieren tu atención.');
      const body=node('div'),view=node('button','Ver agenda'),dismiss=node('button','×');
      body.append(title,copy);view.onclick=()=>{prompt.remove();show();};dismiss.onclick=()=>prompt.remove();dismiss.setAttribute('aria-label','Cerrar aviso');
      prompt.append(body,view,dismiss);document.body.append(prompt);
      hide=setTimeout(()=>{if(!prompt?.matches(':focus-within,:hover'))prompt?.remove();},15000);
    }
    async function post(p){
      const response=await fetch('/api/agenda',{method:'POST',cache:'no-store',credentials:'same-origin',
        headers:{'Content-Type':'application/json','X-Hub-Agenda':'1'},body:JSON.stringify({...p,account}),signal:AbortSignal.any([signal,AbortSignal.timeout(9000)])});
      if(!response.ok)throw Object.assign(Error('agenda'),{status:response.status});return response.json();
    }
    function paint(){
      if(!active() || signal.aborted)return;
      if(!data){root.textContent=error || 'Cargando recordatorios…';return;}
      if(!root.firstElementChild)root.replaceChildren();
      const items=data.items.filter(i=>inScope(i.agent));
      const hiddenCount=document.getElementById('work-agent').value?data.items.filter(i=>!inScope(i.agent)&&due(i,data.now)).length:0;
      let outside=document.getElementById('agenda-outside');
      if(!outside){outside=node('button');outside.id='agenda-outside';outside.onclick=()=>{const el=document.getElementById('work-agent');el.value='';el.dispatchEvent(new Event('change',{bubbles:true}));};root.before(outside);}
      outside.hidden=hiddenCount<1;
      if(hiddenCount>0)outside.textContent=hiddenCount+' por atender fuera del filtro · Ver todos';
      const stamp=JSON.stringify([items.map(i=>[i.id,i.rev,name(i.agent),i.at<=data.now]),data.version,Math.floor(data.now/60000),error,busy]);
      if(stamp===lastPaint)return;
      lastPaint=stamp;
      window.HubAgendaView.render(root,{items,settings:data.settings,now:data.now,name,act,open,busy,error,initial,device:mode=>device(mode,signal)});
    }
    async function act(action,item,extra={}) {
      if(signal.aborted || busy || !active())return false;
      const generation=++seq,isWrite=action!=='list';
      busy=isWrite;error='';
      try {
        if(isWrite)epoch++;
        if(signal.aborted || generation!==seq)return false;
        const result=await post({...extra,action,id:item?.id,rev:item?.rev,version:data?.version});
        if(generation!==seq || signal.aborted || !active())return false;
        if(!Array.isArray(result.items)||!Number.isFinite(result.now))throw Error('agenda');
        epoch++;data=result;updateCount(data.items.filter(i=>due(i,data.now)).length);
        return true;
      } catch(e){
        if(signal.aborted || generation!==seq)return false;
        updateCount(null);
        if([401,403].includes(e.status)){clearPrompt();reset();error='Vuelve a iniciar sesión para ver los recordatorios.';onChange();return false;}
        error=e.status===409?'Hay cambios más recientes. Pulsa Actualizar.':e.status===400?'Revisa la fecha y la hora.':
          isWrite?'No se ha podido confirmar el cambio. Pulsa Actualizar.':'No se pudo actualizar la agenda. Pulsa Actualizar.';
        return false;
      }finally{if(generation===seq && !signal.aborted){busy=false;onChange();}}
    }
    async function poll(){
      if(polling || signal.aborted || document.hidden)return;
      const before=epoch;
      clearTimeout(timer);polling=true;let delay=15000;
      try {
        const r=await post({action:'poll',foreground:document.hasFocus() && !document.querySelector('dialog[open]')});
        if(signal.aborted)return;
        if(before!==epoch||busy){delay=1000;return;}
        updateCount(r.due);
        if(r.nextAt)delay=Math.min(delay,Math.max(500,r.nextAt-r.now+50));
        if(r.notice && !document.hidden && !document.querySelector('dialog[open]'))notice(r.notice);
        if(active() && !busy && !window.HubAgendaView.editing() && !root.querySelector('details[open]'))await act('list');
        else if(!active())onChange();
      }catch(e){
        if(signal.aborted||before!==epoch)return;
        updateCount(null);
        if([401,403].includes(e.status)){clearPrompt();reset();error='Vuelve a iniciar sesión para ver los recordatorios.';}
        else if(data)error='Sin actualizar. Se muestran los últimos datos disponibles.';
        onChange();
        delay=30000;
      }finally{polling=false;if(!signal.aborted && !document.hidden)timer=setTimeout(poll,delay);}
    }
    document.addEventListener('visibilitychange',poll,{signal});window.addEventListener('focus',poll,{signal});
    window.addEventListener('online',poll,{signal});
    window.addEventListener('offline',()=>{epoch++;updateCount(null);if(data)error='Sin conexión. Se muestran los últimos datos disponibles.';onChange();},{signal});
    navigator.serviceWorker?.addEventListener('message',e=>{if(e.data?.type==='push-open' && e.data.url==='/#agenda')show();},{signal});
    if(location.hash==='#agenda'){history.replaceState(history.state,'',location.pathname+location.search);show();}
    void poll();
    return {paint,begin(tab){clearPrompt();initial=tab;},refresh:()=>act('list'),count:()=>stale?'?':count,leave:reset,
      destroy(){controller.abort();clearTimeout(timer);clearTimeout(hide);prompt?.remove();reset();}};
  }
  window.HubAgenda={start};
})();
