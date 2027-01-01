/* One workspace for decisions, real deliveries and work in progress. */
'use strict';
(() => {
  const $=id=>document.getElementById(id);
  const dialog=$('work-inbox'), list=$('work-list'), panel=$('work-panel'), info=$('work-status');
  if(!dialog)return;
  const refresh=$('work-refresh'), closeButton=$('work-close'), filter=$('work-filter'), search=$('work-search');
  const overview=$('work-overview'), reader=$('work-reader'), back=$('work-reader-back'), more=$('work-reader-options-button');
  if(!overview||!reader)return;
  const agentPicker=$('work-agent'), guide=$('work-guide');
  if(!agentPicker||!guide)return;
  const options=$('work-reader-options'), fileTitle=$('work-reader-title'), fileOrigin=$('work-reader-origin'), fullName=$('work-reader-full-name');
  const download=$('work-reader-download'), chat=$('work-reader-chat'), retry=$('work-reader-retry');
  const previous=$('work-reader-prev'), next=$('work-reader-next'), position=$('work-reader-position');
  const content={scroll:$('work-reader-body'),status:$('work-reader-status'),tools:$('work-reader-tools'),download};
  const tabs=[...dialog.querySelectorAll('[role=tab]')];
  const groups=['attention','review','active','agenda'];
  const agendaTab=$('work-tab-agenda'),agendaRoot=$('work-agenda');
  let agenda=null,returnToWork=null;
  const shortcut=$('agenda-shortcut');
  function updateShortcut(n,stale=false){
    if(!shortcut)return;
    const badge=shortcut.querySelector('b');
    const text=stale?'Sin actualizar':n>0?n+' por atender':'Al día';
    shortcut.title='Recordatorios · '+text;
    shortcut.setAttribute('aria-label',shortcut.title);shortcut.dataset.signal=stale?'stale':n?'due':'empty';
    badge.hidden=!n&&!stale;badge.textContent=stale?'?':n>99?'99+':n?String(n):'';
  }
  function direct(initial='today'){
    if(!account||!agenda||dialog.open||closeAfterBack||document.querySelector('dialog[open]'))return;
    agenda.begin(initial);
    returnToWork={selectedAgent,current,visited,query:search.value,positions:new Map(positions)};
    selectedAgent='';current='agenda';visited=true;positions.clear();
    dialog.classList.add('direct');$('work-title').textContent='Recordatorios';
    open(shortcut);touched=true;
  }
  shortcut?.addEventListener('click',()=>direct());
  function clearAgenda(){
    agenda?.destroy();agenda=null;if(shortcut)shortcut.hidden=true;updateShortcut(0);
    if(agendaTab){agendaTab.hidden=true;agendaTab.parentElement.classList.remove('has-agenda');}
    if(current==='agenda')current='review';
  }
  function startAgenda(owner,device){
    if(account!==owner || agenda || !agendaTab || !agendaRoot || !shortcut)return;
    shortcut.hidden=false;updateShortcut(0,true);
    agendaTab.hidden=false;agendaTab.parentElement.classList.add('has-agenda');
    agenda=window.HubAgenda.start({account,root:agendaRoot,inScope,device,
      active:()=>dialog.open && current==='agenda',name:id=>speaker(id),
      onSignal:updateShortcut,
      onChange:()=>{if(dialog.open)render();},
      show:()=>queueMicrotask(()=>{if(account!==owner||!agenda||view)return;if(!dialog.open){direct();return;}if(!returnToWork){setAgent('');tab('agenda',true);}}),
      open:(item,mode)=>choose({...item,delegate:mode==='delegate'})});
    render();
  }
  let callbacks={}, account=null, current='review', questionItems=[], model=null, note='', refreshProblem='', loading=false;
  let request=null, action=null, view=null, timer=null, touched=false, dirty=false, navigationId=null, opener=null, updated=0, pressed=false, renderPending=false;
  let pendingBack=null, closeAfterBack=null, readerSequence=0;
  let selectedAgent='', allowedAgents=new Map();
  let visited=false, seekPosition=null, filterReturn=null;
  const positions=new Map();
  const format=new Intl.DateTimeFormat('es',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
  const keyOf=(e,kind)=>JSON.stringify([kind,e.agent,e.key,e.sessionId,e.file?.id||e.runId||'']);
  const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
  function btn(title,call,cls='work-action'){
    const node=el('button',cls,title);node.type='button';node.addEventListener('click',call);return node;
  }
  const outsideBox=el('div','work-outside');outsideBox.id='work-outside-notice';outsideBox.hidden=true;
  const outsideText=el('span','work-outside-text');
  const outsideButton=btn('',()=>{if(filterReturn)restoreFilter();else revealOutside();},'work-action work-outside-action');
  outsideBox.append(outsideText,outsideButton);
  overview.insertBefore(outsideBox,panel);
  const tabOutside=el('span','work-tab-outside','');tabOutside.hidden=true;tabOutside.setAttribute('aria-hidden','true');
  tabs[0]?.append(tabOutside);
  const speaker=id=>callbacks.name?.(id)||id;
  const fold=str=>String(str||'').normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('es');
  const icon=kind=>{
    const n=document.createElementNS('http://www.w3.org/2000/svg','svg');n.classList.add('work-icon');n.setAttribute('viewBox','0 0 24 24');n.setAttribute('aria-hidden','true');
    const p=document.createElementNS(n.namespaceURI,'path');p.setAttribute('d',kind==='review'?'M7 3h7l5 5v13H5V3zm7 0v6h5M8 13h8m-8 4h6':kind==='active'?'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zm0 4v5l3 2':'M12 3a8 8 0 0 1 8 8c0 5-4 8-8 8H4l2-4a8 8 0 0 1 6-12zm0 12v.01M10 9a2 2 0 1 1 2 2v1');n.append(p);return n;
  };
  const setControl=(node,id,action)=>{node.dataset.workControl=JSON.stringify([id,action]);return node;};
  setControl(outsideButton,'outside','action');
  const findControl=id=>id&&[...dialog.querySelectorAll('[data-work-control]')].find(e=>e.dataset.workControl===id);
  function restoreControl(id){
    (findControl(id)||tabs[groups.indexOf(current)]).focus({preventScroll:true});
  }
  function listPosition(){
    const scroll=panel.scrollTop, top=panel.getBoundingClientRect().top;
    const anchor=scroll>0?[...list.querySelectorAll('.work-card-main')].find(node=>node.getBoundingClientRect().bottom>top):null;
    return {scroll,control:anchor?.dataset.workControl,offset:anchor?anchor.getBoundingClientRect().top-top:0};
  }
  function place(position){
    panel.scrollTop=position.scroll;
    const anchor=findControl(position.control);
    if(anchor)panel.scrollTop+=anchor.getBoundingClientRect().top-panel.getBoundingClientRect().top-position.offset;
  }
  function savePosition(){
    if(view?.fromSearch&&!view.hadOverview)return;
    if(!seekPosition&&(model||current==='attention'))positions.set(current,view?.position||listPosition());
  }
  function forgetView(){
    visited=false;seekPosition=null;filterReturn=null;positions.clear();search.value='';panel.scrollTop=0;
  }
  function agentIdentity(id){
    const name=speaker(id), picture=allowedAgents.get(id)?.emoji;
    const mark=picture||[...name.trim()].slice(0,2).join('').toLocaleUpperCase('es')||'·';
    const owner=el('span','work-agent-identity');
    const avatar=el('span','work-agent-avatar',mark);avatar.setAttribute('aria-hidden','true');
    if(window.HubMarks)avatar.replaceChildren(HubMarks.mark(id));
    owner.append(avatar,el('strong','work-agent-name',name));
    return owner;
  }
  function sessionRow({agent,id,title,when,badge,activate,actions=[],verb}){
    const card=el('div','work-card work-session');card.setAttribute('role','listitem');
    const first=setControl(btn('',activate,'work-card-main'),id,'main');
    const description=el('span','work-description');
    const details=el('span','work-session-details');
    if(badge)details.append(el('span','work-tag '+badge.style,badge.text));
    if(when)details.append(el('span','work-meta',when));
    description.append(el('strong','work-label',title),details);
    const action=el('span','work-row-verb',verb);action.setAttribute('aria-hidden','true');
    first.append(agentIdentity(agent),description,action);
    first.setAttribute('aria-label',verb+' · '+title+' · '+speaker(agent));
    first.setAttribute('aria-description',[badge?.text,when].filter(Boolean).join(' · '));
    card.append(first);
    if(actions.length){const parts=el('div','work-card-actions');parts.append(...actions);card.append(parts);}
    return card;
  }
  function sessionLine(item){return speaker(item.agent)+' · '+item.title;}
  const inScope=id=>allowedAgents.has(id)&&(!selectedAgent||selectedAgent===id);
  function syncCatalog(){
    const source=callbacks.agents?.();
    const agents=new Map((Array.isArray(source)?source:[]).filter(a=>typeof a?.id==='string'&&a.id).map(a=>[
      a.id,{name:speaker(a.id),emoji:typeof a.emoji==='string'?a.emoji.trim():''},
    ]));
    const lost=view?.items.some(item=>!agents.has(item.agent));
    allowedAgents=agents;
    if(selectedAgent&&!agents.has(selectedAgent)){
      selectedAgent='';positions.clear();seekPosition={scroll:0};search.value='';
    }
    const choices=[['','Todos mis agentes'],...[...agents].map(([id,a])=>[id,a.name]).sort((a,b)=>a[1].localeCompare(b[1],'es')||a[0].localeCompare(b[0]))];
    if(choices.length!==agentPicker.options.length||choices.some(([id,name],index)=>{
      const option=agentPicker.options[index];return option.value!==id||option.textContent!==name;
    })){
      agentPicker.replaceChildren(...choices.map(([id,name])=>new Option(name,id)));
    }
    if(agentPicker.value!==selectedAgent)agentPicker.value=selectedAgent;
    if(lost){
      view.position={scroll:0};endPreview(view);
    }
  }
  function resetCatalog(){
    forgetView();selectedAgent='';allowedAgents.clear();agentPicker.replaceChildren(new Option('Todos mis agentes',''));
  }
  const formats={pdf:'PDF',xlsx:'Excel',docx:'Word',image:'Imagen',video:'Vídeo',html:'HTML'};
  function formatName(file){
    const extension=file?.title?.match(/[.]([a-z0-9]{1,8})$/i)?.[1];
    return formats[callbacks.previewKind?.(file)]||(extension?extension.toUpperCase():'Archivo');
  }
  function validTime(value){
    const number=typeof value==='number'?value:typeof value==='string'&&value.trim()?Date.parse(value):NaN;
    return Number.isFinite(number)&&number>0?number:0;
  }
  function deliveryDate(item){
    const file=item.file||{};
    const direct=validTime(file.at)||validTime(file.createdAt)||validTime(file.deliveredAt);
    if(direct)return {value:direct,fromFile:true};
    const activity=validTime(item.updatedAt);
    return activity?{value:activity,fromFile:false}:null;
  }
  function fileVersion(name){
    const text=String(name||'');
    let match=text.match(/(?:^|[\s._()\-])(rev(?:ision)?|versi[oó]n|ver)\.?[\s._\-]*(\d+(?:\.\d+)*)(?=$|[\s._()\-])/i);
    if(match)return (/^rev/i.test(match[1])?'rev. ':'v')+match[2];
    match=text.match(/(?:^|[\s._()\-])v\.?(\d+(?:\.\d+)*)(?=$|[\s._()\-])/i);
    return match?'v'+match[1]:'';
  }
  function nameParts(name){
    const text=String(name||'');
    if(text.length<=20)return [text,''];
    const minimum=Math.min(7,text.length-1);
    let cut=-1;
    for(let i=text.length-minimum;i>=Math.max(1,text.length-20);i--){
      if(/[\s._-]/u.test(text[i])){cut=i;break;}
    }
    if(cut<1)cut=text.length-minimum;
    return [text.slice(0,cut),text.slice(cut)];
  }
  function fileNameNode(title){
    const [head,tail]=nameParts(title);
    const node=el('strong','work-label work-file-name');node.title=title;
    node.append(el('span','work-file-name-head',head));
    if(tail)node.append(el('span','work-file-name-tail',tail));
    return node;
  }
  function filtered(deliveries){
    const terms=fold(search.value.trim()).split(/\s+/u).filter(Boolean);
    return deliveries.filter(item=>inScope(item.agent)&&(!terms.length||terms.every(word=>fold(item.file.title+' '+sessionLine(item)).includes(word))));
  }
  function fileRow(item){
    const id=keyOf(item,'file'), kind=item.canDownload&&callbacks.previewKind?.(item.file), readable=Boolean(kind);
    const verb=({video:'Ver vídeo',image:'Ver imagen',html:'Ver HTML'})[kind]||(readable?'Leer':'Opciones');
    const card=el('div','work-card work-file');card.setAttribute('role','listitem');
    const first=setControl(btn('',event=>showReader(item,event.currentTarget),'work-card-main'),id,'main');
    const label=el('span','work-file-action'+(readable?' work-file-read':''),verb);
    first.setAttribute('aria-label',(readable?verb:'Ver opciones')+' · '+item.file.title+' · '+sessionLine(item));
    const description=el('span','work-description'), fileFormat=el('b','work-file-format',formatName(item.file));
    const owner=el('strong','work-file-owner',speaker(item.agent));owner.title=speaker(item.agent);
    if(window.HubMarks)owner.prepend(HubMarks.mark(item.agent));
    const source=el('span','work-file-source',item.title);source.title=item.title;
    const meta=el('span','work-meta work-file-meta');
    const badges=el('span','work-file-badges');badges.append(fileFormat);
    const version=fileVersion(item.file.title);
    if(version)badges.append(el('span','work-file-version',version));
    const when=deliveryDate(item);
    if(when){
      const stamp=el('time','work-file-date',format.format(when.value));
      stamp.dateTime=new Date(when.value).toISOString();
      stamp.title=when.fromFile?'Fecha del archivo':'Última actividad de la conversación';
      badges.append(stamp);
    }
    meta.append(owner,badges);
    description.append(fileNameNode(item.file.title),meta,source);
    first.append(description,label);card.append(first);return card;
  }
  const tags={waiting:['Esperando archivo','active'],settling:['Comprobando entrega','active'],missing:['Falta la entrega','warn'],
    interrupted:['Turno interrumpido','warn'],unverified:['Sin confirmar','muted'],delivered:['Archivo entregado','ready']};
  function updateOutside(outside){
    const attentionTab=tabs[0];
    if(attentionTab){
      const count=outside.length;
      tabOutside.hidden=count<1;tabOutside.textContent=count>99?'99+':'+'+count;
      if(count){
        const label=count+(count===1?' pendiente':' pendientes')+' fuera del filtro de agente';
        attentionTab.title=label;attentionTab.setAttribute('aria-description',label);
      }else{attentionTab.removeAttribute('title');attentionTab.removeAttribute('aria-description');}
    }
    if(returnToWork||(!outside.length&&!filterReturn)){outsideBox.hidden=true;return;}
    if(filterReturn){
      const name=speaker(filterReturn.selectedAgent)||'anterior';
      outsideBox.dataset.state='return';
      outsideText.textContent='Mostrando todos los agentes · Filtro anterior: '+name;
      outsideButton.textContent='Volver al filtro: '+name;
      outsideButton.setAttribute('aria-label','Volver al filtro de agente: '+name);
    }else{
      const names=[...new Set(outside.map(item=>speaker(item.agentId)))];
      const who=names.length<=2?names.join(' y '):names.slice(0,2).join(', ')+' y '+(names.length-2)+' más';
      outsideBox.dataset.state='outside';
      outsideText.textContent=outside.length===1?'1 pendiente de '+who+' fuera del filtro':outside.length+' pendientes de '+who+' fuera del filtro';
      outsideButton.textContent=outside.length===1?'Ver pendiente':'Ver '+outside.length+' pendientes';
      outsideButton.setAttribute('aria-label','Ver '+outside.length+(outside.length===1?' pendiente':' pendientes')+' fuera del filtro: '+names.join(', '));
    }
    outsideBox.hidden=false;
  }
  function revealOutside(){
    if(!selectedAgent||returnToWork||!questionItems.some(item=>allowedAgents.has(item.agentId)&&item.agentId!==selectedAgent))return;
    savePosition();
    filterReturn={selectedAgent,current,query:search.value,positions:new Map(positions)};
    selectedAgent='';agentPicker.value='';positions.clear();search.value='';
    current='attention';seekPosition={scroll:0};panel.scrollTop=0;touched=true;render();
    list.querySelector('.work-card-main')?.focus({preventScroll:true});
  }
  function restoreFilter(){
    if(!filterReturn)return;
    const snapshot=filterReturn;filterReturn=null;
    selectedAgent=allowedAgents.has(snapshot.selectedAgent)?snapshot.selectedAgent:'';
    agentPicker.value=selectedAgent;search.value=snapshot.query||'';
    positions.clear();for(const [k,v] of snapshot.positions)positions.set(k,v);
    current=groups.includes(snapshot.current)&&(snapshot.current!=='agenda'||agenda)?snapshot.current:'review';
    seekPosition=positions.get(current)||{scroll:0};panel.scrollTop=0;touched=true;render();
    if(current==='agenda')void agenda?.refresh();
    tabs[groups.indexOf(current)]?.focus({preventScroll:true});
  }
  function render() {
    if(!dialog.open)return;
    if(pressed||view){renderPending=true;return;}renderPending=false;
    const before=listPosition();
    const deliveries=(model?.deliveries||[]).filter(item=>inScope(item.agent)), tracks=(model?.following||[]).filter(item=>inScope(item.agent)), active=(model?.active||[]).filter(item=>inScope(item.agent));
    const allAttention=questionItems.filter(item=>allowedAgents.has(item.agentId));
    const attention=allAttention.filter(item=>!selectedAgent||item.agentId===selectedAgent);
    const outside=selectedAgent?allAttention.filter(item=>item.agentId!==selectedAgent):[];
    const trackKeys=new Set(tracks.map(item=>keyOf(item,'run')));
    const untracked=active.filter(item=>!trackKeys.has(keyOf(item,'run')));
    const counts=[attention.length,deliveries.length,untracked.length+tracks.filter(e=>e.status!=='delivered').length,agenda?.count()||0];
    panel.setAttribute('aria-labelledby',returnToWork?'work-title':'work-tab-'+current);
    const noticeWasVisible=!outsideBox.hidden;
    for(let i=0;i<tabs.length;i++){
      const tab=tabs[i], selected=current===groups[i];
      tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1;
      const number=tab.querySelector('b'), text=counts[i]?String(counts[i]):'';
      if(number.textContent!==text)number.textContent=text;
      number.hidden=!text;
    }
    updateOutside(outside);
    const noticeChanged=noticeWasVisible!==!outsideBox.hidden;
    list.hidden=current==='agenda';
    if(agendaRoot)agendaRoot.hidden=current!=='agenda';
    if(current==='agenda'){
      guide.hidden=filter.hidden=true;info.textContent=note;info.hidden=!note;
      agenda?.paint();return;
    }
    info.hidden=false;
    const hasQuery=Boolean(search.value.trim());
    filter.hidden=current!=='review'||!(deliveries.length||hasQuery);
    const files=current==='review'?filtered(deliveries):[];
    guide.textContent=current==='attention'?'Preguntas y permisos que esperan tu respuesta.':current==='active'?
      (untracked.some(item=>item.trackable)?'«Seguir entrega» comprueba si el encargo deja un archivo.':'Chats ejecutándose y encargos que sigues.'):
      files.some(item=>item.canDownload&&['image','video'].includes(callbacks.previewKind?.(item.file)))?'Abre documentos, imágenes y vídeos sin salir del HUB.':
      files.some(item=>item.canDownload&&callbacks.previewKind?.(item.file))?'Elige «Leer» para abrir un archivo.':'';
    guide.hidden=!guide.textContent;
    const restored=document.activeElement?.dataset.workControl;
    const parts=[];
    if(current==='attention'){
      for(const item of attention){
        const title=item.questions?.[0]?.question||item.questions?.[0]?.title||item.title||(item.kind==='approval'?'Permiso solicitado':'Pregunta del agente');
        parts.push(sessionRow({agent:item.agentId,id:callbacks.pendingKey(item),title,verb:item.kind==='approval'?'Ver permiso':'Ver pregunta',
          badge:{text:item.kind==='approval'?'Permiso':item.kind==='async'?'Pregunta opcional':'Tu respuesta',style:'ready'},activate:()=>chooseQuestion(item)}));
      }
    } else if(current==='review'){
      if(files.length){
        const heading=el('div','work-group-title','Archivos recientes');heading.dataset.workGroup='files';heading.setAttribute('role','presentation');parts.push(heading);
      }
      parts.push(...files.map(fileRow));
    } else {
      const finished=tracks.filter(item=>item.status==='delivered'), following=tracks.filter(item=>item.status!=='delivered');
      const sections=[['running','Chats ejecutándose',untracked,false],['following','Encargos seguidos',following,true],['finished','Terminados con entrega',finished,true]];
      for(const [groupId,heading,items,tracked] of sections){
        if(!items.length)continue;
        const section=el('div','work-group-title',heading);section.setAttribute('role','presentation');section.dataset.workGroup=groupId;parts.push(section);
        for(const item of items){
          const state=tags[item.status]||['En curso','active'];
          const when=item.updatedAt?format.format(item.updatedAt):'';
          const button=tracked?btn('Dejar de seguir',event=>follow(item,'untrack',event.currentTarget)):
            item.trackable?btn('Seguir entrega',event=>follow(item,'track',event.currentTarget)):null;
          if(button){setControl(button,keyOf(item,'run'),tracked?'untrack':'track');button.setAttribute('aria-label',button.textContent+' · '+item.title+' · '+speaker(item.agent));}
          parts.push(sessionRow({agent:item.agent,id:keyOf(item,'run'),title:item.title,when,verb:'Abrir chat',
            badge:{text:state[0],style:state[1]},activate:()=>choose(item),actions:button?[button]:[]}));
        }
      }
    }
    if(!parts.length){
      const empty=current==='attention'?(selectedAgent?['Sin pendientes de '+speaker(selectedAgent),'El filtro solo muestra las solicitudes de este agente.']:['Nada necesita tu respuesta','Aquí aparecerán las preguntas y permisos.']):
        loading&&!model?['Consultando tus agentes…','Puedes cambiar de vista mientras se actualiza.']:
        refreshProblem&&!model?['Sin datos de la bandeja','Usa Actualizar para volver a intentarlo.']:
        current==='review'?(hasQuery?['Sin coincidencias','Busca por nombre de archivo, asunto o agente.']:
          ['No hay archivos recientes',selectedAgent?'No se encontraron archivos recientes de '+speaker(selectedAgent)+'.':'Aquí aparecerán los archivos que te entreguen tus agentes.']):
          ['Nada en curso',selectedAgent?'No se encontraron trabajos activos de '+speaker(selectedAgent)+'.':'Aquí aparecerán las conversaciones activas y las entregas que sigues.'];
      const n=el('div','work-empty');n.setAttribute('role','listitem');n.append(icon(current),el('strong',null,empty[0]),el('span',null,empty[1]));parts.push(n);
    }
    // Keep the controls if a refresh returned the same view.
    const changed=parts.length!==list.children.length||parts.some((node,i)=>!node.isEqualNode(list.children[i]));
    if(changed)list.replaceChildren(...parts);
    const hints=[];
    if(loading&&model)hints.push('Actualizando…');
    if(note)hints.push(note);
    if(refreshProblem)hints.push(refreshProblem);
    else if(model?.partial)hints.push('Vista parcial: no se pudieron consultar todos los agentes o archivos.');
    if(model&&current==='review')hints.push((hasQuery?files.length+(files.length===1?' coincidencia · ':' coincidencias · '):'')+'Últimos '+model.windowDays+' días'+(model.more?' · lista limitada':'')+'.');
    if(info.textContent!==hints.join(' '))info.textContent=hints.join(' ');
    info.classList.toggle('work-status-warning',Boolean(refreshProblem));
    refresh.setAttribute('aria-disabled',String(loading));refresh.setAttribute('aria-busy',String(loading));
    if(seekPosition){
      // Loading and transient errors have no rows to restore yet.
      if(model||current==='attention'){place(seekPosition);seekPosition=null;}
    }else if(changed||noticeChanged)place(before);
    if(changed&&restored)restoreControl(restored);
  }
  async function update(force=false){
    if(returnToWork||!account||!dialog.open||document.hidden||request||action||view)return;
    if(!force&&Date.now()-updated<12000)return;
    const key=account, controller=request=new AbortController();
    clearTimeout(timer);dirty=false;loading=true;note='';render();
    try{
      const response=await fetch('/api/work-inbox',{cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(11000)])});
      if(controller!==request||account!==key)return;
      if([401,403].includes(response.status)){
        model=null;questionItems=[];forgetView();
        refreshProblem=response.status===401?'Tu sesión ha caducado. Vuelve a iniciar sesión.':'Ya no tienes acceso a Mi trabajo.';
        endPreview(view);
        return;
      }
      if(!response.ok)throw Error('snapshot unavailable');
      const data=await response.json();
      if(controller!==request||account!==key)return;
      if(!Array.isArray(data.deliveries)||!Array.isArray(data.active)||!Array.isArray(data.following))throw Error('No se pudo leer la bandeja');
      model=data;refreshProblem='';
    }catch(error){if(controller===request&&account===key){
      refreshProblem=(error.name==='TimeoutError'?'La consulta tardó demasiado.':'No se pudo actualizar Mi trabajo.')+
        (model?' Se muestran los últimos datos disponibles.':'');
    }}
    finally{if(controller===request){request=null;loading=false;updated=Date.now();render();schedule();}}
  }
  function schedule(){
    clearTimeout(timer);
    if(returnToWork||!dialog.open||document.hidden||view||request)return;
    const delay=dirty?Math.max(1400,updated+12000-Date.now()):25000;
    timer=setTimeout(()=>{if(action){schedule();return;}void update();},delay);
  }
  function frame(){
    const v=window.visualViewport;
    if(!dialog.open||!v||Math.abs(v.scale-1)>.02)return;
    dialog.style.setProperty('--work-visible-h',Math.round(v.height)+'px');
    dialog.style.setProperty('--work-visible-top',Math.round(v.offsetTop)+'px');
    dialog.classList.toggle('work-compact',v.height<420);
  }
  function close(restore=true){
    if(!dialog.open)return;
    savePosition();
    const front=view?.marker;
    endPreview(view,{restore:false,rewind:false});
    clearTimeout(timer);request?.abort();request=null;action?.abort();action=null;
    agenda?.leave();dialog.close();pressed=renderPending=false;list.replaceChildren();panel.scrollTop=0;model=null;loading=false;note=refreshProblem='';seekPosition=null;
    if(returnToWork){
      const old=returnToWork;returnToWork=null;dialog.classList.remove('direct');$('work-title').textContent='Mi trabajo';
      current=old.current;selectedAgent=old.selectedAgent;visited=old.visited;search.value=old.query;
      positions.clear();for(const [k,v] of old.positions)positions.set(k,v);
    }
    const marker=navigationId;navigationId=null;
    if(marker&&history.state?.hubWork===marker){
      if(pendingBack)closeAfterBack=marker;
      else if(front&&history.state?.hubWorkPreview===front)history.go(-2);
      else history.back();
    }
    if(restore&&opener?.getClientRects().length)opener.focus({preventScroll:true});
  }
  function open(from=document.activeElement){
    if(!account||dialog.open||closeAfterBack)return;
    syncCatalog();opener=from;questionItems=callbacks.questions?.()||[];
    if(!visited)current=questionItems.some(item=>inScope(item.agentId))?'attention':'review';
    seekPosition=positions.get(current)||null;
    updated=0;dirty=true;touched=visited;visited=true;
    const hasChat=callbacks.hasChat?.()!==false;
    closeButton.textContent=hasChat?'← Chat':'Cerrar';
    closeButton.setAttribute('aria-label',hasChat?'Volver al chat':'Cerrar Mi trabajo');
    dialog.showModal();frame();closeButton.focus({preventScroll:true});
    if(matchMedia('(max-width: 820px), (pointer: coarse)').matches){
      navigationId=String(Date.now());history.pushState({...history.state,hubWork:navigationId},'');
    }
    if(returnToWork || document.hidden)render();else void update(true);
    if(current==='agenda')void agenda?.refresh();
  }
  function endPreview(value,{restore=true,rewind=true}={}){
    if(!value||view!==value)return;
    view=null;value.controller?.abort();
    if(value.chatAction&&action===value.chatAction){action.abort();action=null;}
    clearReader();fileTitle.textContent=fileOrigin.textContent=fullName.textContent=position.textContent='';
    reader.hidden=true;overview.hidden=false;dialog.setAttribute('aria-labelledby','work-title');
    if(rewind&&value.marker&&history.state?.hubWorkPreview===value.marker){pendingBack=value.marker;history.back();}
    if(restore&&dialog.open){
      if(value.position)seekPosition=value.position;
      if(!model&&!returnToWork)loading=true;
      render();restoreControl(value.control);
      if(!returnToWork){if(!model)void update(true);else schedule();}
    }
  }
  function openFile(item){
    if(!account||action||closeAfterBack||!callbacks.readPreview)return false;
    const file=item?.file;
    const name=typeof file?.title==='string'&&file.title.trim()?file.title:typeof file?.fileName==='string'?file.fileName:'';
    if(!item||typeof item!=='object'||typeof item.agent!=='string'||!item.agent||typeof item.key!=='string'||!item.key||
      typeof item.sessionId!=='string'||!item.sessionId||!file||typeof file!=='object'||typeof file.id!=='string'||!file.id||!name)return false;
    const wasOpen=dialog.open;
    if(!wasOpen)syncCatalog();
    if(!allowedAgents.has(item.agent))return false;
    const delivery={...item,file:{...file,title:name}};
    if(!wasOpen){
      opener=document.activeElement;
      questionItems=callbacks.questions?.()||[];
      if(!visited)current=questionItems.some(row=>inScope(row.agentId))?'attention':'review';
      seekPosition=positions.get(current)||null;
      updated=0;dirty=true;touched=visited;visited=true;
      const hasChat=callbacks.hasChat?.()!==false;
      closeButton.textContent=hasChat?'← Chat':'Cerrar';
      closeButton.setAttribute('aria-label',hasChat?'Volver al chat':'Cerrar Mi trabajo');
      dialog.showModal();frame();closeButton.focus({preventScroll:true});
      if(matchMedia('(max-width: 820px), (pointer: coarse)').matches){
        navigationId=String(Date.now());history.pushState({...history.state,hubWork:navigationId},'');
      }
    }
    const previous=view;
    const hadOverview=previous?previous.hadOverview!==false:wasOpen;
    const previousMarker=previous?.marker||null;
    const previousPosition=hadOverview?(previous?.position||listPosition()):null;
    const previousControl=hadOverview?(previous?.control??document.activeElement?.dataset.workControl):null;
    if(previous)endPreview(previous,{restore:false,rewind:false});
    const value=view={items:[delivery],index:0,controller:null,control:previousControl,position:previousPosition,marker:previousMarker,chatAction:null,fromSearch:true,hadOverview};
    clearTimeout(timer);note='';
    rememberReader(value);
    overview.hidden=true;reader.hidden=false;dialog.setAttribute('aria-labelledby','work-reader-title');
    back.textContent='← Mi trabajo';back.setAttribute('aria-label','Volver a Mi trabajo');
    void readFile(value,0);
    back.focus({preventScroll:true});
    return true;
  }
  function rememberReader(value){
    if(value.marker||pendingBack||!navigationId||history.state?.hubWork!==navigationId)return;
    value.marker=navigationId+'-reader-'+(++readerSequence);
    history.pushState({...history.state,hubWorkPreview:value.marker},'');
  }
  function expandOptions(open){
    options.hidden=!open;more.setAttribute('aria-expanded',String(open));
  }
  function clearReader(){
    content.scroll.replaceChildren();content.scroll.scrollTo(0,0);content.scroll.classList.remove('av-pdf');
    content.scroll.setAttribute('aria-label','Contenido del archivo');
    content.tools.hidden=true;content.tools.replaceChildren();
    content.status.textContent='';content.status.classList.remove('av-error');
    download.hidden=chat.hidden=retry.hidden=true;
    download.removeAttribute('href');download.removeAttribute('download');expandOptions(false);
  }
  function readerStatus(message,error=false){
    content.status.textContent=message;content.status.classList.toggle('av-error',error);
  }
  function showReader(item,source){
    if(view||action||!callbacks.readPreview)return;
    const items=filtered(model?.deliveries||[]), index=items.findIndex(row=>keyOf(row,'file')===keyOf(item,'file'));
    if(index<0)return;
    const value=view={items,index,controller:null,control:source.dataset.workControl,position:listPosition(),marker:null,chatAction:null};
    clearTimeout(timer);note='';touched=true;search.blur();
    rememberReader(value);
    overview.hidden=true;reader.hidden=false;dialog.setAttribute('aria-labelledby','work-reader-title');
    back.textContent='← Archivos';back.setAttribute('aria-label','Volver a Archivos');
    void readFile(value,index);
    back.focus({preventScroll:true});
  }
  async function readFile(value,index){
    if(view!==value||action||index<0||index>=value.items.length)return;
    value.controller?.abort();
    const controller=value.controller=new AbortController(), {signal}=controller;
    const item=value.items[index];value.index=index;
    const live=()=>view===value&&value.controller===controller&&!signal.aborted;
    clearReader();
    fileTitle.textContent=fullName.textContent=item.file.title;
    const when=deliveryDate(item);
    fileOrigin.textContent=[formatName(item.file),when?format.format(when.value):'',sessionLine(item)].filter(Boolean).join(' · ');
    position.textContent=(index+1)+' de '+value.items.length;
    previous.setAttribute('aria-disabled',String(index===0));next.setAttribute('aria-disabled',String(index===value.items.length-1));
    readerStatus('Abriendo el archivo…');
    try{
      const target=await callbacks.readPreview(item,signal);
      if(!live())return;
      chat.hidden=false;
      if(target.link){download.href=target.link;download.download=target.name;download.hidden=false;}
      if(!target.kind||!target.link){
        readerStatus(target.link?'Este formato no se puede leer aquí. Puedes descargar el original.':'Para consultar este archivo, abre el chat de origen.');
        expandOptions(true);return;
      }
      await callbacks.renderPreview(target,{...content,onUnavailable(){if(live())chat.hidden=true;}},signal);
    }catch(error){
      if(!live())return;
      const denied=[401,403,404,409].includes(error.status);
      readerStatus(denied?error.message:error.name==='TimeoutError'?'La consulta tardó demasiado. Puedes reintentar o pasar al siguiente archivo.':
        'No se pudo abrir este archivo. Puedes reintentar o pasar al siguiente.',true);
      retry.hidden=denied;
    }
  }
  async function choose(item,fromReader=null){
    if(action||view!==fromReader)return;
    const controller=action=new AbortController();
    if(fromReader){fromReader.chatAction=controller;readerStatus('Abriendo el chat de origen…');}
    else{note='Abriendo la conversación…';info.textContent=note;}
    try{
      const shown=await callbacks.openItem(item,AbortSignal.any([controller.signal,AbortSignal.timeout(14000)]));
      if(action!==controller)return;
      close(false);shown?.();
    }catch(error){if(action===controller){
      const message=error.name==='AbortError'?'No se cambió de conversación.':error.name==='TimeoutError'?'La conversación tardó demasiado en responder.':error.message;
      if(fromReader)readerStatus(message,true);else{note=message;render();}
    }}
    finally{if(action===controller)action=null;}
  }
  function chooseQuestion(item){if(view)return;close(false);callbacks.openQuestion(item).catch(()=>callbacks.toast('No se pudo abrir la solicitud.'));}
  async function follow(item, next, source){
    if(action)return;
    const controller=action=new AbortController();source.disabled=true;
    const {agent,key,sessionId,runId}=item;
    try{
      const resp=await fetch('/api/work-inbox/track',{method:'POST',cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]),
        headers:{'Content-Type':'application/json','X-Hub-Work':'1'},body:JSON.stringify({agent,key,sessionId,runId,action:next})});
      const body=await resp.json();if(!resp.ok)throw Error(body.error||'No se confirmó el seguimiento');
      if(action===controller){action=null;await update(true);tabs[2].focus({preventScroll:true});}
    }catch(error){if(action===controller){note=error.name==='TimeoutError'?'Seguimiento sin confirmar. Actualiza para comprobarlo.':error.message;render();}}
    finally{source.disabled=false;if(action===controller)action=null;}
  }
  function tab(kind,focus){
    if(returnToWork||!groups.includes(kind)||kind==='agenda'&&!agenda)return;
    if(current==='agenda' && kind!==current)agenda?.leave();note='';
    if(current!==kind){savePosition();current=kind;seekPosition=positions.get(kind)||{scroll:0};panel.scrollTop=0;}
    touched=true;render();if(kind==='agenda')void agenda?.refresh();if(focus)tabs[groups.indexOf(kind)].focus({preventScroll:true});
  }
  function setAgent(value){
    const next=allowedAgents.has(value)?value:'';
    if(next===selectedAgent)return;
    filterReturn=null;
    selectedAgent=agentPicker.value=next;touched=true;positions.clear();seekPosition={scroll:0};panel.scrollTop=0;render();
  }
  tabs.forEach((n,index)=>{
    n.addEventListener('click',()=>tab(groups[index],true));
    n.addEventListener('keydown',event=>{
      const offset={ArrowLeft:-1,ArrowRight:1}[event.key];
      const size=agenda?4:3;
      const next=event.key==='Home'?0:event.key==='End'?size-1:offset?(index+offset+size)%size:null;
      if(next!==null){event.preventDefault();tab(groups[next],true);}
    });
  });
  filter.addEventListener('submit',event=>{event.preventDefault();search.blur();});
  search.addEventListener('input',()=>{touched=true;positions.delete('review');seekPosition={scroll:0};panel.scrollTop=0;render();});
  agentPicker.addEventListener('change',()=>setAgent(agentPicker.value));
  back.addEventListener('click',()=>endPreview(view));
  more.addEventListener('click',()=>expandOptions(options.hidden));
  previous.addEventListener('click',()=>{if(view)void readFile(view,view.index-1);});
  next.addEventListener('click',()=>{if(view)void readFile(view,view.index+1);});
  retry.addEventListener('click',()=>{if(view){back.focus({preventScroll:true});void readFile(view,view.index);}});
  chat.addEventListener('click',()=>{if(view&&!chat.hidden)void choose(view.items[view.index],view);});
  list.addEventListener('pointerdown',()=>{pressed=true;});
  const release=()=>{if(!pressed)return;pressed=false;if(renderPending)setTimeout(render,0);};
  window.addEventListener('pointerup',release);window.addEventListener('pointercancel',release);window.addEventListener('blur',release);
  closeButton.addEventListener('click',()=>close());refresh.addEventListener('click',()=>current==='agenda'?agenda?.refresh():void update(true));
  dialog.addEventListener('cancel',event=>{event.preventDefault();if(view)endPreview(view);else close();});
  dialog.addEventListener('click',event=>{if(event.target===dialog){const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)close();}});
  window.visualViewport?.addEventListener('resize',frame,{passive:true});window.visualViewport?.addEventListener('scroll',frame,{passive:true});
  window.addEventListener('popstate',()=>{
    if(pendingBack&&history.state?.hubWorkPreview!==pendingBack)pendingBack=null;
    if(closeAfterBack&&!pendingBack){
      const marker=closeAfterBack;closeAfterBack=null;
      if(history.state?.hubWork===marker)history.back();
    }
    if(!dialog.open||!navigationId)return;
    if(history.state?.hubWork!==navigationId)close();
    else if(view?.marker&&history.state?.hubWorkPreview!==view.marker)endPreview(view,{rewind:false});
    else if(view&&!view.marker&&!history.state?.hubWorkPreview)rememberReader(view);
  });
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&dialog.open){frame();void update(true);}else clearTimeout(timer);});
  window.addEventListener('online',()=>void update(true));
  window.HubWorkInbox=Object.freeze({
    init(options){callbacks=options;},
    startAgenda,agendaEnabled:()=>Boolean(account && agenda),openSettings:()=>direct('settings'),
    setAccount(next){if(account!==next){close(false);clearAgenda();resetCatalog();account=next||null;questionItems=[];}$('btn-my-work').hidden=!account;},
    enabled:()=>Boolean(account), open, openFile,
    reset(){close(false);clearAgenda();resetCatalog();account=null;questionItems=[];$('btn-my-work').hidden=true;},
    catalogChanged(){if(dialog.open){syncCatalog();render();}},
    questions(items){
      questionItems=items;if(!dialog.open)return;
      render();
    },
    invalidate(){if(dialog.open){dirty=true;schedule();}},
    visible:()=>dialog.open,
  });
})();
