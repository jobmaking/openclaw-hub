'use strict';
// Single source of vector geometry; paths and CSS values never come from markup or message bodies.
(() => {
  const paths={
    cube:'M12 2 21 7 12 12 3 7Z M3 7v10l9 5 9-5V7M12 12v10M7.5 4.5l9 5',
    case:'M4 7h16q1 0 1 1v11H3V8q0-1 1-1ZM8 7V4h8v3M3 11l9 3 9-3M12 12v4',
    chart:'M3 20h18M5 16v-4m6 4V8m6 8V5M4 8l6-5 5 2 5-3',
    balance:'M12 3v17M7 21h10M4 7l8-2 8 2M5 7l-3 8h6zm14 0-3 8h6zM2 15q3 4 6 0m8 0q3 4 6 0',
    terminal:'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM7 9l3 3-3 3m6 0h4',
    shield:'M12 2 4 5v6q0 7 8 11 8-4 8-11V5ZM8.5 11.5l2.5 2.6 5-5',
    support:'M3 15v-4a9 9 0 0 1 18 0v5q0 5-7 5M3 11h4v6H4q-1 0-1-2m18-4h-4v6h3M11 21h3',
    film:'M3 10h18v9q0 2-2 2H5q-2 0-2-2ZM3 10 2 6l18-4 1 4zM7 5l3 3m3-4 3 3M10 14v4l4-2z',
    calculator:'M6 2h12q1 0 1 2v16q0 2-1 2H6q-1 0-1-2V4q0-2 1-2ZM8 6h8v3H8zM8.5 13h.1m3.3 0h.1m3.4 0h.1m-7 4h.1m3.3 0h.1m3.4-4v4',
    announce:'M3 10h4l13-6v15L7 14H3ZM7 10v4l1 6h4l-2-5',
    building:'M3 21h18M5 21V4h9v17M14 9h5v12M8 8h3m-3 4h3m-3 4h3',
    chat:'M3 5q0-2 2-2h14q2 0 2 2v11q0 2-2 2H9l-6 4zM7 8h10M7 12h6',
    layers:'M12 3 2 8l10 5 10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
    pen:'M3 21l4-13 9-4 4 4-4 9ZM3 21l8-8M11 11a1.5 1.5 0 1 0 2 2 1.5 1.5 0 0 0-2-2M16 4l2-2 4 4-2 2',
    wrench:'M21 7a6 6 0 0 1-8 7l-7 7-3-3 7-7a6 6 0 0 1 7-8l-4 4 4 4z',
    compass:'M12 2a10 10 0 1 0 .1 0M16 8l-2 6-6 2 2-6z',
    bolt:'M14 2 4 14h7l-1 8 10-12h-7z',
    light:'M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9ZM10 21h4',
    brush:'M9 14 18 3q4-3 3 3L11 16m-2-2q-5-1-5 4l-2 2q10 2 9-4z',
    pin:'M14 3l7 7-3 1-4 4v4L5 10h4l4-4zM9 15l-6 6',
    trash:'M3 6h18M9 6V3h6v3m-10 0 1.5 15h11L19 6M10 10v7m4-7v7',
    edit:'M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4',
    bell:'M4 17h16l-2-3V9a6 6 0 0 0-12 0v5ZM10 20q2 3 4 0M12 3V2',
    inbox:'M6 4h12l4 10v6H2v-6ZM2 14h6l2 3h4l2-3h6',
    filter:'M3 7h7m4 0h7M3 17h11m4 0h3M10 4v6m6 4v6',
    attach:'M9 13l6-6a2 2 0 0 1 3 3l-8 8a4 4 0 1 1-6-6l9-9a6 6 0 0 1 8 9L11 22',
    files:'M6 3h9l5 5v12H6zM15 3v6h5M3 7v15h13M10 13h6m-6 3h4',
    check:'M5 12l4 4L19 6',
    pulse:'M2 12h5l3-8 4 16 3-8h5',
    steps:'M3 5l2 2 3-3m3 2h10M3 12l2 2 3-3m3 2h10M4 20h3m4 0h10',
    alert:'M12 3 2 20h20L12 3ZM12 9v5m0 3v.1',
  };
  const byId = id => state.agents.find(a=>a.id===id);
  function icon(key){
    const ns='http://www.w3.org/2000/svg';
    const svg=document.createElementNS(ns,'svg'), path=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('class','h-line');
    svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
    path.setAttribute('d',Object.hasOwn(paths,key)?paths[key]:paths.layers);
    svg.append(path);return svg;
  }
  function color(agent){return /^#[0-9a-f]{6}$/i.test(agent?.visual?.tone||'')?agent.visual.tone:'#9fc4fa';}
  function mark(id){
    const a=byId(id),glyph=a?.visual?.glyph,el=document.createElement('span');
    el.className='h-mark';el.setAttribute('aria-hidden','true');el.style.setProperty('--ink',color(a));
    if(Object.hasOwn(paths,glyph))el.append(icon(glyph));
    else el.textContent=Array.from(String(a?.name||'').trim()).slice(0,2).join('').toLocaleUpperCase('es');
    return el;
  }
  function activate(a){
    const root=document.getElementById('app');
    root.style.setProperty('--agent-tone',color(a));
    const head=document.getElementById('h-head-mark');
    head.replaceChildren();if(a)head.append(mark(a.id));
    const dest=document.getElementById('h-destination');
    dest.replaceChildren();if(a)dest.append('Para ',a.name);
    const send=document.getElementById('btn-send');
    if(send){send.title=a?'Enviar a '+a.name:'Enviar';send.setAttribute('aria-label',send.title);}
  }
  function mount(branding){
    const get=id=>document.getElementById(id);
    if(!branding.capabilities?.workInbox)return;
    document.documentElement.classList.add('hub-desk');
    const logo=document.querySelector('.login-logo'),brand=document.querySelector('.brand');
    logo.replaceChildren();
    const desktop=/\bElectron\//.test(navigator.userAgent);
    brand.textContent=desktop?'Chats':branding.name||'Hub';
    brand.classList.toggle('desk-chats',desktop);
    get('btn-push-settings')?.replaceChildren(icon('bell'));
    get('btn-rename-session')?.replaceChildren(icon('edit'));
    get('agent-strip').setAttribute('role','group');get('agent-strip').setAttribute('aria-label','Agentes');
    if(!get('h-head-mark')){
      const head=document.createElement('span');head.id='h-head-mark';
      document.querySelector('#chat-header .head-titles').before(head);
      const dest=document.createElement('span');dest.id='h-destination';dest.setAttribute('aria-hidden','true');
      get('composer-hint').before(dest);
      const search=get('hub-search-trigger'),kbd=document.createElement('kbd'),label=document.createElement('span');
      kbd.textContent='Ctrl K';label.textContent='Buscar en el HUB';search.append(label,kbd);
      get('btn-my-work').prepend(icon('inbox'));
      get('session-tabs-toggle').prepend(icon('filter'));
    }
  }
  window.HubMarks=Object.freeze({mount,activate,icon,mark,color});
})();
