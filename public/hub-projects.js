/* Private per-account projects: grouping of chats, deliverables and decisions. */
'use strict';
(() => {
  const TRIGGER_ID = 'hub-projects-trigger';
  const DIALOG_ID = 'hub-projects-dialog';
  const CONFIRM_ID = 'hp-confirm-dialog';
  const ENDPOINT = '/api/projects';
  const MAX_NAME = 80;

  let refs = null;
  let account = null;
  let generation = 0;
  let opener = null;
  let bound = false;

  let view = 'list';
  let projects = null;
  let listPartial = false;
  let listLoading = false;
  let listError = '';
  let listNote = '';
  let listSeq = 0;

  let detail = null;
  let detailId = null;
  let detailPartial = false;
  let detailLoading = false;
  let detailError = '';
  let detailNote = '';
  let detailSeq = 0;

  let searchQuery = '';
  let mutating = false;
  let navigating = false;
  let renameEditing = false;
  let renameTriggerButton = null;
  let startSeq = 0;
  let catalogCache = null;
  let catalogRequested = false;
  let catalog = new Map();
  let confirmOpener = null;
  let pendingDelete = null;

  const active = new Set();

  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const makeButton = (text, className, onClick, ariaLabel) => {
    const node = make('button', className, text);
    node.type = 'button';
    if (ariaLabel) node.setAttribute('aria-label', ariaLabel);
    node.addEventListener('click', onClick);
    return node;
  };
  const fold = value => String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es');
  const formatWhen = value => {
    const time = Number.isFinite(value) && value > 0 ? value : 0;
    if (!time) return '';
    try {
      return new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(time));
    } catch { return ''; }
  };
  const appState = () => {
    try { return typeof state !== 'undefined' ? state : null; } catch { return null; }
  };
  const currentAccount = () => {
    const st = appState();
    return st && typeof st.user === 'string' && st.user ? st.user : null;
  };
  const appHistoryPages = () => {
    try { return typeof historyPages !== 'undefined' ? historyPages : null; } catch { return null; }
  };
  const currentChat = () => {
    const st = appState();
    if (!st || typeof st.agent !== 'string' || !st.agent || typeof st.current !== 'string' || !st.current) return null;
    const pages = appHistoryPages();
    let page = null;
    try { page = pages?.get ? pages.get(st.agent + '|' + st.current) : null; } catch { page = null; }
    const sessionId = page && typeof page.sessionId === 'string' && page.sessionId ? page.sessionId : null;
    if (!sessionId || page.loading === true) return null;
    return { agent: st.agent, key: st.current, sessionId };
  };
  const sameChat = (chat, current) => Boolean(chat && current && chat.agent === current.agent
    && chat.key === current.key && chat.sessionId === current.sessionId);
  const notify = text => {
    try { if (typeof toast === 'function') { toast(text); return; } } catch {}
  };

  function buildCatalog() {
    const st = appState();
    const list = Array.isArray(st?.agents) ? st.agents
      : Array.isArray(catalogCache) ? catalogCache : [];
    catalog = new Map(list.filter(item => typeof item?.id === 'string' && item.id).map(item => [
      item.id,
      {
        name: typeof item.name === 'string' && item.name ? item.name : item.id,
        emoji: typeof item.emoji === 'string' ? item.emoji.trim() : '',
      },
    ]));
  }
  function syncCatalog() {
    buildCatalog();
    if (!catalog.size && !catalogRequested) {
      catalogRequested = true;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      fetch('/api/agents', { cache: 'no-store', credentials: 'same-origin', signal: controller.signal })
        .then(response => response.ok ? response.json() : null)
        .then(body => {
          if (Array.isArray(body?.agents)) {
            catalogCache = body.agents;
            buildCatalog();
            if (refs?.dialog?.open) render();
          }
        })
        .catch(() => { catalogRequested = false; })
        .finally(() => clearTimeout(timer));
    }
  }
  function agentInfo(id) {
    const item = catalog.get(id);
    return {
      name: item?.name || id || 'Agente',
      emoji: item?.emoji || '',
      text: item?.name || id,
    };
  }

  function apiRequest(url, { method = 'GET', body, timeout = 12000 } = {}) {
    const controller = new AbortController();
    active.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    const init = { method, cache: 'no-store', credentials: 'same-origin', signal: controller.signal };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json', 'X-Hub-Projects': '1' };
      init.body = JSON.stringify(body);
    }
    init.headers = { ...init.headers, 'X-Hub-Account':encodeURIComponent(account) };
    return fetch(url, init)
      .then(async response => {
        let data = null;
        try { data = await response.json(); } catch { data = null; }
        return { ok: response.ok, status: response.status, data: data || {} };
      })
      .catch(error => {
        if (timedOut) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
        throw error;
      })
      .finally(() => { clearTimeout(timer); active.delete(controller); });
  }
  function abortActive() {
    for (const controller of active) {
      try { controller.abort(); } catch {}
    }
    active.clear();
  }
  function messageFor(result, fallback) {
    const data = result?.data || {};
    if (result?.status === 401) return 'Tu sesión ha caducado. Vuelve a iniciar sesión.';
    if (result?.status === 403) return data.error || 'No tienes acceso a esta operación.';
    if (result?.status === 404) return data.error || 'El proyecto ya no está disponible.';
    if (result?.status === 409) return data.error || 'El proyecto ha cambiado. Actualiza antes de guardar.';
    if (typeof data.error === 'string' && data.error) return data.error;
    return fallback || 'No se pudo completar la operación.';
  }

  function ensureUi() {
    if (refs && refs.dialog.isConnected) return refs;

    const dialog = make('dialog', 'hp-dialog');
    dialog.id = DIALOG_ID;
    dialog.setAttribute('aria-labelledby', 'hp-title');
    const shell = make('div', 'hp-shell');

    const head = make('header', 'hp-head');
    const headCopy = make('div', 'hp-head-copy');
    const title = make('h2', null, 'Proyectos');
    title.id = 'hp-title';
    const subtitle = make('p', null, 'Agrupaciones privadas de tu cuenta. No mueven ni borran chats.');
    headCopy.append(title, subtitle);
    const headActions = make('div', 'hp-head-actions');
    const refresh = makeButton('Actualizar', 'hp-btn hp-btn-quiet', () => { void refreshAll(); }, 'Actualizar proyectos');
    refresh.id = 'hp-refresh';
    const close = makeButton('Cerrar', 'hp-btn hp-btn-quiet', () => closeDialog(), 'Cerrar proyectos');
    close.id = 'hp-close';
    headActions.append(refresh, close);
    head.append(headCopy, headActions);

    const body = make('div', 'hp-body');

    // --- List view ---------------------------------------------------------
    const listView = make('section', 'hp-view hp-list-view');
    listView.id = 'hp-list-view';
    listView.setAttribute('aria-label', 'Lista de proyectos');
    const toolbar = make('div', 'hp-toolbar');
    const newToggle = makeButton('＋ Nuevo proyecto', 'hp-btn hp-btn-primary', () => toggleNewForm(true), 'Crear un proyecto');
    newToggle.id = 'hp-new-toggle';
    const searchForm = make('form', 'hp-search');
    searchForm.id = 'hp-search-form';
    searchForm.setAttribute('role', 'search');
    const searchInput = make('input', 'hp-input');
    searchInput.id = 'hp-search';
    searchInput.type = 'search';
    searchInput.maxLength = MAX_NAME;
    searchInput.placeholder = 'Buscar proyecto…';
    searchInput.autocomplete = 'off';
    searchInput.setAttribute('aria-label', 'Buscar proyecto por nombre');
    searchForm.append(searchInput);
    searchForm.addEventListener('submit', event => { event.preventDefault(); searchInput.blur(); });
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      renderList();
    });
    toolbar.append(newToggle, searchForm);

    const newForm = make('form', 'hp-inline-form');
    newForm.id = 'hp-new-form';
    newForm.hidden = true;
    const newLabel = make('label', 'hp-sr-only', 'Nombre del nuevo proyecto');
    newLabel.htmlFor = 'hp-new-name';
    const newInput = make('input', 'hp-input');
    newInput.id = 'hp-new-name';
    newInput.maxLength = MAX_NAME;
    newInput.placeholder = 'Nombre del proyecto';
    newInput.autocomplete = 'off';
    newInput.required = true;
    const newSubmit = makeButton('Crear', 'hp-btn hp-btn-primary', () => {}, 'Crear proyecto');
    newSubmit.type = 'submit';
    const newCancel = makeButton('Cancelar', 'hp-btn hp-btn-ghost', () => toggleNewForm(false), 'Cancelar nuevo proyecto');
    newForm.append(newLabel, newInput, newSubmit, newCancel);
    newForm.addEventListener('submit', event => { event.preventDefault(); void createProject(); });
    newCancel.addEventListener('click', () => toggleNewForm(false));

    const listStatus = make('p', 'hp-status');
    listStatus.id = 'hp-list-status';
    listStatus.setAttribute('role', 'status');
    listStatus.setAttribute('aria-live', 'polite');
    const list = make('div', 'hp-list');
    list.id = 'hp-list';
    list.setAttribute('role', 'list');
    listView.append(toolbar, newForm, listStatus, list);

    // --- Detail view -------------------------------------------------------
    const detailView = make('section', 'hp-view hp-detail-view');
    detailView.id = 'hp-detail-view';
    detailView.hidden = true;
    detailView.setAttribute('aria-label', 'Detalle del proyecto');
    const detailBar = make('div', 'hp-detail-bar');
    const back = makeButton('← Proyectos', 'hp-btn hp-btn-ghost', () => { void showList(); }, 'Volver a la lista de proyectos');
    back.id = 'hp-detail-back';
    detailBar.append(back);
    const detailHead = make('div', 'hp-detail-head');
    detailHead.id = 'hp-detail-head';
    const detailStatus = make('p', 'hp-status');
    detailStatus.id = 'hp-detail-status';
    detailStatus.setAttribute('role', 'status');
    detailStatus.setAttribute('aria-live', 'polite');

    const renameForm = make('form', 'hp-inline-form hp-rename-form');
    renameForm.id = 'hp-rename-form';
    renameForm.hidden = true;
    const renameLabel = make('label', 'hp-sr-only', 'Nuevo nombre del proyecto');
    renameLabel.htmlFor = 'hp-rename-input';
    const renameInput = make('input', 'hp-input');
    renameInput.id = 'hp-rename-input';
    renameInput.maxLength = MAX_NAME;
    renameInput.autocomplete = 'off';
    renameInput.required = true;
    const renameSave = makeButton('Guardar nombre', 'hp-btn hp-btn-primary', () => {}, 'Guardar nombre del proyecto');
    renameSave.type = 'submit';
    const renameCancel = makeButton('Cancelar', 'hp-btn hp-btn-ghost', () => {
      renameEditing = false;
      renameForm.hidden = true;
      renderDetail();
      renameTriggerButton?.focus({ preventScroll: true });
    }, 'Cancelar cambio de nombre');
    renameForm.append(renameLabel, renameInput, renameSave, renameCancel);
    renameForm.addEventListener('submit', event => { event.preventDefault(); void renameProject(); });

    const detailBody = make('div', 'hp-detail-body');
    detailBody.id = 'hp-detail-body';
    detailBody.hidden = true;

    const agentsSection = make('section', 'hp-section hp-agents-section');
    agentsSection.setAttribute('aria-labelledby', 'hp-agents-title');
    const agentsTitle = make('h4', 'hp-section-title', 'Agentes');
    agentsTitle.id = 'hp-agents-title';
    const agentsHelp = make('p', 'hp-help', 'Asocia varios agentes a este proyecto. Solo se muestran los disponibles para tu cuenta.');
    const agentChecks = make('div', 'hp-agent-checks');
    agentChecks.id = 'hp-agent-checks';
    agentChecks.setAttribute('role', 'group');
    agentChecks.setAttribute('aria-labelledby', 'hp-agents-title');
    const agentActions = make('div', 'hp-section-actions');
    const saveAgents = makeButton('Guardar agentes', 'hp-btn hp-btn-secondary', () => { void saveAgentsChange(); }, 'Guardar agentes del proyecto');
    saveAgents.id = 'hp-save-agents';
    saveAgents.disabled = true;
    agentActions.append(saveAgents);
    agentsSection.append(agentsTitle, agentsHelp, agentChecks, agentActions);

    const chatsSection = make('section', 'hp-section hp-chats-section');
    chatsSection.setAttribute('aria-labelledby', 'hp-chats-title');
    const chatsHeader = make('div', 'hp-section-head');
    const chatsTitle = make('h4', 'hp-section-title', 'Conversaciones');
    chatsTitle.id = 'hp-chats-title';
    const addCurrent = makeButton('＋ Añadir chat actual', 'hp-btn hp-btn-primary', () => { void addCurrentChat(); }, 'Añadir la conversación actual al proyecto');
    addCurrent.id = 'hp-add-current';
    chatsHeader.append(chatsTitle, addCurrent);
    const addHint = make('p', 'hp-help');
    addHint.id = 'hp-add-hint';
    const chatsList = make('div', 'hp-chats-list');
    chatsList.id = 'hp-chats-list';
    chatsList.setAttribute('role', 'list');
    chatsSection.append(chatsHeader, addHint, chatsList);

    const decisionsSection = make('section', 'hp-section hp-decisions-section');
    decisionsSection.setAttribute('aria-labelledby', 'hp-decisions-title');
    const decisionsTitle = make('h4', 'hp-section-title', 'Decisiones');
    decisionsTitle.id = 'hp-decisions-title';
    const decisionsHelp = make('p', 'hp-help', 'Notas privadas del proyecto. No se envían a los agentes.');
    const decisionForm = make('form', 'hp-decision-form');
    decisionForm.id = 'hp-decision-form';
    const decisionLabel = make('label', 'hp-field-label', 'Anotar decisión');
    decisionLabel.htmlFor = 'hp-decision-input';
    const decisionInput = make('textarea', 'hp-textarea');
    decisionInput.id = 'hp-decision-input';
    decisionInput.rows = 2;
    decisionInput.maxLength = 1000;
    decisionInput.placeholder = 'Qué se decidió y por qué';
    const decisionSubmit = makeButton('Añadir decisión', 'hp-btn hp-btn-secondary', () => {}, 'Añadir decisión al proyecto');
    decisionSubmit.type = 'submit';
    decisionForm.append(decisionLabel, decisionInput, decisionSubmit);
    decisionForm.addEventListener('submit', event => { event.preventDefault(); void addDecision(); });
    const decisionsList = make('ol', 'hp-decisions-list');
    decisionsList.id = 'hp-decisions-list';
    decisionsList.setAttribute('role', 'list');
    decisionsSection.append(decisionsTitle, decisionsHelp, decisionForm, decisionsList);

    detailBody.append(chatsSection, agentsSection, decisionsSection);
    detailView.append(detailBar, detailHead, detailStatus, renameForm, detailBody);

    body.append(listView, detailView);
    shell.append(head, body);
    dialog.append(shell);
    document.body.append(dialog);

    // --- Delete confirmation ----------------------------------------------
    const confirmDialog = make('dialog', 'hp-confirm-dialog');
    confirmDialog.id = CONFIRM_ID;
    confirmDialog.setAttribute('aria-labelledby', 'hp-confirm-title');
    const confirmBox = make('div', 'hp-confirm-box');
    const confirmTitle = make('h2', null, 'Eliminar proyecto');
    confirmTitle.id = 'hp-confirm-title';
    const confirmText = make('p', 'hp-confirm-text');
    const confirmActions = make('div', 'hp-confirm-actions');
    const confirmCancel = makeButton('Cancelar', 'hp-btn hp-btn-secondary', () => closeConfirm(), 'Cancelar eliminación');
    const confirmDelete = makeButton('Eliminar proyecto', 'hp-btn hp-btn-danger', () => { void confirmDeleteProject(); }, 'Confirmar eliminación del proyecto');
    confirmActions.append(confirmCancel, confirmDelete);
    confirmBox.append(confirmTitle, confirmText, confirmActions);
    confirmDialog.append(confirmBox);
    document.body.append(confirmDialog);
    confirmDialog.addEventListener('cancel', event => { event.preventDefault(); closeConfirm(); });
    confirmDialog.addEventListener('click', event => {
      if (event.target !== confirmDialog) return;
      const rect = confirmDialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeConfirm();
    });

    refs = {
      dialog, shell, head, title, subtitle, refresh, close, body,
      listView, toolbar, newToggle, searchForm, searchInput, newForm, newInput, newSubmit, newCancel,
      listStatus, list,
      detailView, detailBar, back, detailHead, detailStatus, renameForm, renameInput, renameSave, renameCancel,
      detailBody, agentsSection, agentChecks, saveAgents,
      chatsSection, chatsHeader, addCurrent, addHint, chatsList,
      decisionsSection, decisionForm, decisionInput, decisionSubmit, decisionsList,
      confirmDialog, confirmText, confirmCancel, confirmDelete,
    };

    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      if (view === 'detail') { void showList(); } else { closeDialog(); }
    });
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeDialog();
    });
    return refs;
  }

  function render() {
    if (!refs) return;
    refs.listView.hidden = view !== 'list';
    refs.detailView.hidden = view !== 'detail';
    if (view === 'list') renderList();
    else renderDetail();
  }

  function renderListStatus() {
    if (!refs) return;
    const messages = [];
    let warn = false;
    if (listLoading) messages.push(listNote ? listNote : 'Actualizando proyectos…');
    if (listError) { messages.push(listError); warn = true; }
    else if (!listLoading && listNote) messages.push(listNote);
    if (listPartial && !listError) { messages.push('Vista parcial: no se pudieron verificar todos los agentes o conversaciones.'); warn = true; }
    refs.listStatus.textContent = messages.join(' ');
    refs.listStatus.classList.toggle('hp-warn', warn);
    refs.refresh.disabled = listLoading || mutating;
    refs.refresh.setAttribute('aria-busy', String(listLoading));
  }

  function renderList() {
    if (!refs) return;
    renderListStatus();
    const focusedId = document.activeElement?.closest?.('[data-project-id]')?.dataset?.projectId || null;
    if (!projects) {
      refs.list.replaceChildren();
      if (!listLoading && !listError) {
        const empty = make('div', 'hp-empty');
        empty.append(make('strong', null, 'Cargando proyectos…'), make('span', null, 'Consultando tu cuenta.'));
        refs.list.append(empty);
      }
      return;
    }
    const query = fold(searchQuery.trim());
    const visible = projects.filter(project => !query || fold(project.name).includes(query));
    const nodes = [];
    if (!visible.length) {
      const empty = make('div', 'hp-empty');
      if (projects.length) {
        empty.append(make('strong', null, 'Sin coincidencias'), make('span', null, 'Prueba con otro nombre de proyecto.'));
      } else {
        empty.append(make('strong', null, 'Aún no tienes proyectos'),
          make('span', null, 'Crea uno para agrupar conversaciones, entregables y decisiones. Los chats no se mueven ni se borran.'));
      }
      refs.list.replaceChildren(empty);
      return;
    }
    for (const project of visible) {
      const card = make('article', 'hp-project-card');
      card.setAttribute('role', 'listitem');
      const main = make('button', 'hp-project-main');
      main.type = 'button';
      main.dataset.projectId = project.id;
      main.setAttribute('aria-label', 'Abrir proyecto ' + project.name);
      const name = make('strong', 'hp-project-name', project.name);
      const meta = make('span', 'hp-project-meta');
      const agents = project.agents?.length
        ? project.agents.map(agentInfo).map(info => info.text).join(' · ')
        : 'Sin agentes';
      const chatCount = project.chats?.length || 0;
      const unavailable = project.unavailable || 0;
      const parts = [
        agents,
        chatCount + (chatCount === 1 ? ' conversación' : ' conversaciones'),
        project.decisionsCount + (project.decisionsCount === 1 ? ' decisión' : ' decisiones'),
      ];
      if (unavailable) parts.push(unavailable + (unavailable === 1 ? ' referencia no disponible' : ' referencias no disponibles'));
      meta.textContent = parts.join(' · ');
      const foot = make('span', 'hp-project-foot');
      const when = formatWhen(project.updatedAt);
      if (when) foot.append(make('span', null, 'Actualizado ' + when));
      if (project.partial) foot.append(make('span', 'hp-tag hp-tag-warn', 'Vista parcial'));
      main.append(name, meta, foot);
      main.addEventListener('click', () => { void openProject(project.id); });
      card.append(main);
      nodes.push(card);
    }
    refs.list.replaceChildren(...nodes);
    if (focusedId) {
      const again = [...refs.list.querySelectorAll('[data-project-id]')].find(node => node.dataset.projectId === focusedId);
      if (again) again.focus({ preventScroll: true });
    }
  }

  function renderDetailStatus() {
    if (!refs) return;
    const messages = [];
    let warn = false;
    if (detailError) { messages.push(detailError); warn = true; }
    else if (detailNote) messages.push(detailNote);
    if (detailLoading && detail) messages.push('Actualizando proyecto…');
    if (detailPartial && !detailError) { messages.push('Vista parcial: no se pudieron verificar todos los agentes o conversaciones.'); warn = true; }
    refs.detailStatus.textContent = messages.join(' ');
    refs.detailStatus.classList.toggle('hp-warn', warn);
    refs.refresh.disabled = detailLoading || mutating;
    refs.refresh.setAttribute('aria-busy', String(detailLoading));
  }

  function renderAgentChecks() {
    if (!refs || !detail) return;
    const chosen = new Set(detail.project.agents || []);
    const agents = [...catalog.entries()].map(([id, info]) => ({ id, ...info }))
      .sort((a, b) => a.name.localeCompare(b.name, 'es') || a.id.localeCompare(b.id));
    const nodes = [];
    if (!agents.length) {
      const empty = make('p', 'hp-help', 'No hay agentes disponibles para esta cuenta.');
      refs.agentChecks.replaceChildren(empty);
      refs.saveAgents.disabled = true;
      return;
    }
    agents.forEach((agent, index) => {
      const row = make('label', 'hp-check');
      row.htmlFor = 'hp-agent-check-' + index;
      const input = make('input');
      input.type = 'checkbox';
      input.id = 'hp-agent-check-' + index;
      input.value = agent.id;
      input.checked = chosen.has(agent.id);
      input.addEventListener('change', updateAgentSaveState);
      const text = make('span', 'hp-check-text', agent.name);
      if(window.HubMarks)text.prepend(HubMarks.mark(agent.id));
      row.append(input, text);
      nodes.push(row);
    });
    refs.agentChecks.replaceChildren(...nodes);
    updateAgentSaveState();
  }
  function selectedAgents() {
    if (!refs) return [];
    return [...refs.agentChecks.querySelectorAll('input[type=checkbox]:checked')].map(input => input.value);
  }
  function updateAgentSaveState() {
    if (!refs || !detail) return;
    const current = [...(detail.project.agents || [])].sort();
    const picked = selectedAgents().sort();
    const same = current.length === picked.length && current.every((value, index) => value === picked[index]);
    refs.saveAgents.disabled = mutating || same;
  }

  function renderDetail() {
    if (!refs) return;
    renderDetailStatus();
    if (!detail) {
      refs.detailBody.hidden = true;
      refs.detailHead.replaceChildren();
      refs.renameForm.hidden = true;
      if (!detailLoading && !detailError) {
        const empty = make('div', 'hp-empty');
        empty.append(make('strong', null, 'Cargando proyecto…'), make('span', null, 'Revalidando tus conversaciones.'));
        refs.detailHead.append(empty);
      }
      return;
    }
    const project = detail.project;
    refs.detailBody.hidden = false;
    refs.detailHead.replaceChildren();
    const titleRow = make('div', 'hp-project-title-row');
    const name = make('h3', 'hp-detail-name', project.name);
    name.id = 'hp-detail-name';
    const renameTrigger = makeButton('Renombrar', 'hp-btn hp-btn-ghost', () => {
      renameEditing = true;
      refs.renameInput.value = detail.project.name;
      refs.renameForm.hidden = false;
      renderDetail();
      refs.renameInput.focus({ preventScroll: true });
      refs.renameInput.select();
    }, 'Renombrar proyecto');
    renameTriggerButton = renameTrigger;
    renameTrigger.disabled = mutating;
    const deleteButton = makeButton('Eliminar proyecto', 'hp-btn hp-btn-danger-ghost', () => openConfirm(deleteButton), 'Eliminar proyecto sin borrar chats');
    deleteButton.disabled = mutating;
    titleRow.append(name, renameTrigger, deleteButton);
    refs.detailHead.append(titleRow);
    refs.renameForm.hidden = !renameEditing;
    if (!renameEditing) refs.renameInput.value = project.name;
    refs.renameSave.disabled = mutating;
    refs.renameInput.disabled = mutating;

    renderAgentChecks();

    // Current chat button
    const current = currentChat();
    const already = current && (project.chats || []).some(chat => sameChat(chat, current));
    const staleSame = current && !already && (project.chats || []).some(chat => chat.agent === current.agent && chat.key === current.key);
    refs.addCurrent.disabled = mutating || !current;
    refs.addCurrent.textContent = already ? 'Ya está en este proyecto' : staleSame ? '＋ Actualizar chat actual' : '＋ Añadir chat actual';
    if (current) {
      const info = agentInfo(current.agent);
      refs.addHint.textContent = 'Chat actual: ' + info.text + (already ? '. Ya vinculado.' : '. Solo se guarda la referencia; el título y el contenido no se guardan.');
    } else {
      refs.addHint.textContent = 'Abre una conversación y vuelve aquí para vincularla.';
    }

    renderChats();
    renderDecisions();
    refs.decisionInput.disabled = mutating;
    refs.decisionSubmit.disabled = mutating;
  }

  function renderChats() {
    if (!refs || !detail) return;
    const chats = detail.project.chats || [];
    if (!chats.length) {
      const empty = make('div', 'hp-empty hp-empty-small');
      empty.append(make('strong', null, 'Sin conversaciones vinculadas'),
        make('span', null, 'Añade el chat actual o quita referencias que ya no necesites. Si pierdes acceso a un chat, dejará de mostrarse.'));
      refs.chatsList.replaceChildren(empty);
      return;
    }
    const nodes = [];
    for (const chat of chats) {
      const card = make('article', 'hp-chat-card');
      card.setAttribute('role', 'listitem');
      const top = make('div', 'hp-chat-top');
      const who = make('span', 'hp-agent-badge');
      const info = agentInfo(chat.agent);
      const avatar = window.HubMarks ? HubMarks.mark(chat.agent) : make('span','hp-agent-avatar',info.name.slice(0,2));
      avatar.setAttribute('aria-hidden', 'true');
      who.append(avatar, make('strong', 'hp-agent-name', info.name));
      const title = make('strong', 'hp-chat-title', chat.title || 'Conversación sin título');
      const meta = make('span', 'hp-chat-meta');
      const when = formatWhen(chat.updatedAt);
      if (when) meta.append(make('span', null, 'Actualizado ' + when));
      if (chat.partial) meta.append(make('span', 'hp-tag hp-tag-warn', 'Archivos parciales'));
      const head = make('div', 'hp-chat-heading');
      head.append(who, title, meta);
      const actions = make('div', 'hp-chat-actions');
      const open = makeButton('Abrir chat', 'hp-btn hp-btn-secondary', () => { void openChat(chat); }, 'Abrir chat ' + (chat.title || '') + ' de ' + info.name);
      open.disabled = mutating || navigating;
      const remove = makeButton('Quitar', 'hp-btn hp-btn-ghost hp-danger-text', () => { void removeChat(chat); }, 'Quitar del proyecto ' + (chat.title || '') + '. No borra el chat.');
      remove.disabled = mutating;
      actions.append(open, remove);
      top.append(head, actions);
      card.append(top);

      const files = Array.isArray(chat.files) ? chat.files : [];
      if (files.length) {
        const filesBox = make('div', 'hp-files');
        filesBox.append(make('p', 'hp-files-title', 'Documentos y entregables autorizados'));
        const fileList = make('div', 'hp-file-list');
        fileList.setAttribute('role', 'list');
        for (const item of files) {
          const row = make('div', 'hp-file-row');
          row.setAttribute('role', 'listitem');
          const file = item.file || {};
          const label = make('span', 'hp-file-label');
          const fname = make('strong', 'hp-file-name', file.title || 'Archivo');
          const fmeta = make('span', 'hp-file-meta');
          const source = file.source === 'document' ? 'Documento' : 'Agente';
          const ext = /[.]([a-z0-9]{1,8})$/i.exec(file.title || '')?.[1]?.toLocaleUpperCase('es');
          fmeta.textContent = [source, file.mediaKind || file.htmlPreview ? 'Vista previa' : ext || 'Archivo'].join(' · ');
          label.append(fname, fmeta);
          const canPreview = typeof window.HubWorkInbox?.openFile === 'function';
          const openFileButton = makeButton(
            canPreview ? (item.canDownload ? 'Abrir' : 'Ver opciones') : 'Ver en el chat',
            'hp-btn hp-btn-ghost hp-file-open',
            () => { void openFileItem(item, chat); },
            (canPreview ? 'Abrir archivo ' : 'Abrir chat con archivo ') + (file.title || '') + ' de ' + info.name,
          );
          openFileButton.disabled = mutating || navigating;
          row.append(label, openFileButton);
          fileList.append(row);
        }
        filesBox.append(fileList);
        if (!filesBox.querySelector('.hp-file-row')) filesBox.append(make('p', 'hp-help', 'Sin archivos descargables en esta conversación.'));
        card.append(filesBox);
      } else {
        card.append(make('p', 'hp-help hp-chat-empty', 'Sin documentos ni entregables autorizados en esta conversación.'));
      }
      nodes.push(card);
    }
    refs.chatsList.replaceChildren(...nodes);
  }

  function renderDecisions() {
    if (!refs || !detail) return;
    const items = detail.project.decisions || [];
    if (!items.length) {
      const empty = make('li', 'hp-empty hp-empty-small');
      empty.setAttribute('role', 'listitem');
      empty.append(make('strong', null, 'Aún no hay decisiones anotadas'),
        make('span', null, 'Anota aquí lo que decides para no perderlo al volver al proyecto.'));
      refs.decisionsList.replaceChildren(empty);
      return;
    }
    const nodes = items.map(item => {
      const li = make('li', 'hp-decision');
      li.setAttribute('role', 'listitem');
      const text = make('p', 'hp-decision-text', item.text);
      const foot = make('div', 'hp-decision-foot');
      const when = formatWhen(item.createdAt);
      if (when) foot.append(make('span', 'hp-decision-date', when));
      const remove = makeButton('Quitar', 'hp-btn hp-btn-ghost hp-danger-text', () => { void removeDecision(item); }, 'Quitar decisión anotada');
      remove.disabled = mutating;
      foot.append(remove);
      li.append(text, foot);
      return li;
    });
    refs.decisionsList.replaceChildren(...nodes);
  }

  function toggleNewForm(show) {
    if (!refs) return;
    refs.newForm.hidden = !show;
    if (show) {
      refs.newInput.value = '';
      refs.newInput.focus({ preventScroll: true });
    } else {
      refs.newToggle.focus({ preventScroll: true });
    }
  }

  async function createProject() {
    if (!refs || mutating) return;
    const name = refs.newInput.value.trim();
    if (!name) { refs.newInput.focus(); return; }
    if (name.length > MAX_NAME) { listError = 'El nombre no puede superar 80 caracteres.'; renderListStatus(); return; }
    mutating = true;
    listError = '';
    renderListStatus();
    try {
      const result = await apiRequest(ENDPOINT, { method: 'POST', body: { name } });
      if (!result.ok) { listError = messageFor(result, 'No se pudo crear el proyecto.'); renderListStatus(); return; }
      const project = result.data.project;
      refs.newForm.hidden = true;
      refs.newInput.value = '';
      projects = null;
      listNote = 'Proyecto creado.';
      await openProject(project.id, { initialDetail: { ...project, chats: [], unavailable: 0 }, notice: 'Proyecto creado.' });
    } catch (error) {
      if (error?.name !== 'AbortError') { listError = error?.name === 'TimeoutError' ? 'La consulta tardó demasiado.' : 'No se pudo crear el proyecto.'; renderListStatus(); }
    } finally {
      mutating = false;
      if (refs && view === 'detail') renderDetail();
      else if (refs) renderListStatus();
    }
  }

  async function loadList({ preserveNote = false } = {}) {
    if (!refs) return;
    const seq = ++listSeq;
    const gen = generation;
    const owner = account;
    listLoading = true;
    if (!preserveNote) listNote = '';
    renderList();
    try {
      const result = await apiRequest(ENDPOINT, { timeout: 12000 });
      if (seq !== listSeq || gen !== generation || owner !== account) return;
      if (!result.ok) {
        listError = messageFor(result, 'No se pudieron cargar los proyectos.');
        if ([401, 403].includes(result.status)) projects = null;
        return;
      }
      const data = result.data;
      if (!Array.isArray(data.projects)) { listError = 'No se pudo leer la lista de proyectos.'; return; }
      projects = data.projects;
      listPartial = Boolean(data.partial);
      listError = '';
    } catch (error) {
      if (seq !== listSeq || gen !== generation) return;
      if (error?.name !== 'AbortError') {
        listError = error?.name === 'TimeoutError' ? 'La consulta tardó demasiado. Puedes reintentar.' : 'No se pudieron cargar los proyectos.';
      }
    } finally {
      if (seq === listSeq && gen === generation) {
        listLoading = false;
        if (refs && view === 'list') renderList();
      }
    }
  }

  async function loadDetail(id, { preserveNote = false } = {}) {
    if (!refs || !id) return;
    const seq = ++detailSeq;
    const gen = generation;
    const owner = account;
    detailLoading = true;
    if (!preserveNote) detailNote = '';
    detailError = '';
    renderDetail();
    try {
      const result = await apiRequest(ENDPOINT + '/' + encodeURIComponent(id), { timeout: 14000 });
      if (seq !== detailSeq || gen !== generation || owner !== account || detailId !== id) return;
      if (!result.ok) {
        detailError = messageFor(result, 'No se pudo abrir el proyecto.');
        if ([401, 403, 404].includes(result.status)) detail = null;
        return;
      }
      const data = result.data;
      if (!data.project || data.project.id !== id) { detailError = 'El proyecto devuelto no es válido.'; return; }
      detail = { project: data.project, partial: Boolean(data.partial || data.project.partial), checkedAt: data.checkedAt };
      detailPartial = detail.partial;
      detailError = '';
    } catch (error) {
      if (seq !== detailSeq || gen !== generation) return;
      if (error?.name !== 'AbortError') {
        detailError = error?.name === 'TimeoutError' ? 'La consulta tardó demasiado. Puedes reintentar.' : 'No se pudo abrir el proyecto.';
      }
    } finally {
      if (seq === detailSeq && gen === generation) {
        detailLoading = false;
        if (refs && view === 'detail') renderDetail();
      }
    }
  }

  async function showList() {
    if (!refs) return;
    const previousId = detailId;
    view = 'list';
    detailId = null;
    renameEditing = false;
    detailNote = '';
    detailError = '';
    listNote = '';
    render();
    await loadList();
    if (refs && previousId) {
      const target = [...refs.list.querySelectorAll('[data-project-id]')].find(node => node.dataset.projectId === previousId);
      if (target) target.focus({ preventScroll: true });
    }
  }

  async function openProject(id, { initialDetail = null, notice = '' } = {}) {
    if (!refs || !id) return;
    detailId = id;
    detail = initialDetail ? { project: { ...initialDetail, chats: initialDetail.chats || [], decisions: initialDetail.decisions || [] }, partial: false } : null;
    detailPartial = false;
    detailNote = notice;
    detailError = '';
    detailLoading = true;
    renameEditing = false;
    view = 'detail';
    render();
    await loadDetail(id, { preserveNote: Boolean(notice) });
    if (refs && view === 'detail' && detail) {
      const heading = refs.detailHead.querySelector('#hp-detail-name');
      if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
    }
  }

  async function refreshAll() {
    if (!refs || mutating) return;
    if (view === 'detail' && detailId) await loadDetail(detailId);
    else await loadList();
  }

  async function runDetailMutation(prepare, request, successMessage) {
    if (!refs || !detail || mutating) return;
    mutating = true;
    detailError = '';
    detailNote = '';
    renderDetail();
    try {
      const result = await request();
      if (!result.ok) {
        const text = messageFor(result, 'No se pudo completar la operación.');
        detailError = text;
        if (result.status === 409 && result.data?.code === 'REVISION_CONFLICT' && detailId) {
          await loadDetail(detailId, { preserveNote: true });
          detailNote = text;
          detailError = '';
        } else if ([401, 403, 404].includes(result.status) && result.status === 404) {
          await loadDetail(detailId, { preserveNote: true });
        }
        return false;
      }
      if (result.data?.project && detail && detail.project.id === detail.project.id) {
        detail.project = { ...detail.project, ...result.data.project };
      }
      detailNote = successMessage || 'Guardado.';
      return result.data;
    } catch (error) {
      if (error?.name !== 'AbortError') {
        detailError = error?.name === 'TimeoutError' ? 'La consulta tardó demasiado. Actualiza el proyecto para comprobar el estado.' : 'No se pudo completar la operación.';
      }
      return false;
    } finally {
      mutating = false;
      if (refs && view === 'detail') renderDetail();
    }
  }

  async function renameProject() {
    if (!refs || !detail || mutating) return;
    const name = refs.renameInput.value.trim();
    if (!name) { refs.renameInput.focus(); return; }
    const ok = await runDetailMutation(null, () => apiRequest(
      ENDPOINT + '/' + encodeURIComponent(detail.project.id) + '/rename',
      { method: 'POST', body: { name, rev: detail.project.rev } },
    ), 'Nombre actualizado.');
    if (ok) {
      renameEditing = false;
      if (refs) { refs.renameForm.hidden = true; renderDetail(); }
    }
  }

  async function saveAgentsChange() {
    if (!refs || !detail || mutating) return;
    const agents = selectedAgents();
    await runDetailMutation(null, () => apiRequest(
      ENDPOINT + '/' + encodeURIComponent(detail.project.id) + '/agents',
      { method: 'POST', body: { agents, rev: detail.project.rev } },
    ), 'Agentes del proyecto actualizados.');
  }

  async function addCurrentChat() {
    if (!refs || !detail || mutating) return;
    const current = currentChat();
    if (!current) { detailNote = 'Abre una conversación y vuelve a intentarlo.'; renderDetail(); return; }
    const result = await runDetailMutation(null, () => apiRequest(
      ENDPOINT + '/' + encodeURIComponent(detail.project.id) + '/chats',
      { method: 'POST', body: { ...current, rev: detail.project.rev } },
    ), '');
    if (result) {
      detailNote = result.added === false ? 'Esa conversación ya estaba en el proyecto.' : 'Conversación añadida al proyecto.';
      await loadDetail(detail.project.id, { preserveNote: true });
      detailNote = result.added === false ? 'Esa conversación ya estaba en el proyecto.' : 'Conversación añadida al proyecto.';
      renderDetail();
    }
  }

  async function removeChat(chat) {
    if (!refs || !detail || mutating) return;
    const ok = await runDetailMutation(null, () => apiRequest(
      ENDPOINT + '/' + encodeURIComponent(detail.project.id) + '/chats/remove',
      { method: 'POST', body: { agent: chat.agent, key: chat.key, sessionId: chat.sessionId, rev: detail.project.rev } },
    ), 'Conversación quitada del proyecto. El chat no se ha modificado.');
    if (ok) {
      await loadDetail(detail.project.id, { preserveNote: true });
      detailNote = 'Conversación quitada del proyecto. El chat no se ha modificado.';
      renderDetail();
    }
  }

  async function addDecision() {
    if (!refs || !detail || mutating) return;
    const text = refs.decisionInput.value.trim();
    if (!text) { refs.decisionInput.focus(); return; }
    const ok = await runDetailMutation(null, () => apiRequest(
      ENDPOINT + '/' + encodeURIComponent(detail.project.id) + '/decisions',
      { method: 'POST', body: { text, rev: detail.project.rev } },
    ), 'Decisión anotada.');
    if (ok && refs) {
      refs.decisionInput.value = '';
      renderDecisions();
    }
  }

  async function removeDecision(item) {
    if (!refs || !detail || mutating) return;
    await runDetailMutation(null, () => apiRequest(
      ENDPOINT + '/' + encodeURIComponent(detail.project.id) + '/decisions/remove',
      { method: 'POST', body: { id: item.id, rev: detail.project.rev } },
    ), 'Decisión quitada.');
  }

  function openConfirm(buttonNode) {
    if (!refs || !detail || mutating) return;
    pendingDelete = { id: detail.project.id, rev: detail.project.rev, name: detail.project.name };
    confirmOpener = buttonNode || document.activeElement;
    refs.confirmText.textContent = 'Se eliminará la agrupación «' + pendingDelete.name + '». Los chats, sus mensajes, sus archivos y sus entregables no se borran ni se modifican.';
    refs.confirmDialog.showModal();
    refs.confirmCancel.focus({ preventScroll: true });
  }
  function closeConfirm() {
    if (!refs?.confirmDialog?.open) return;
    refs.confirmDialog.close();
    pendingDelete = null;
    if (confirmOpener?.isConnected) confirmOpener.focus({ preventScroll: true });
    confirmOpener = null;
  }
  async function confirmDeleteProject() {
    if (!refs || !pendingDelete || mutating) return;
    const target = pendingDelete;
    mutating = true;
    refs.confirmDelete.disabled = true;
    refs.confirmCancel.disabled = true;
    try {
      const result = await apiRequest(
        ENDPOINT + '/' + encodeURIComponent(target.id) + '/delete',
        { method: 'POST', body: { confirm: true, rev: target.rev } },
      );
      if (!result.ok) {
        const text = messageFor(result, 'No se pudo eliminar el proyecto.');
        refs.confirmDialog.close();
        pendingDelete = null;
        detailError = text;
        if (result.status === 409 && detailId) await loadDetail(target.id, { preserveNote: true });
        detailError = text;
        renderDetail();
        return;
      }
      refs.confirmDialog.close();
      pendingDelete = null;
      detail = null;
      detailId = null;
      projects = null;
      view = 'list';
      listNote = 'Proyecto eliminado. Los chats siguen igual.';
      listError = '';
      render();
      await loadList({ preserveNote: true });
      listNote = 'Proyecto eliminado. Los chats siguen igual.';
      renderListStatus();
      refs.newToggle.focus({ preventScroll: true });
    } catch (error) {
      if (error?.name !== 'AbortError') {
        refs.confirmDialog.close();
        pendingDelete = null;
        detailError = error?.name === 'TimeoutError' ? 'La operación tardó demasiado. Actualiza para comprobar si se eliminó.' : 'No se pudo eliminar el proyecto.';
        renderDetail();
      }
    } finally {
      mutating = false;
      if (refs) {
        refs.confirmDelete.disabled = false;
        refs.confirmCancel.disabled = false;
        renderDetail();
      }
    }
  }

  async function verifyChat(chat) {
    if (!detailId) return { ok: false, error: 'El proyecto ya no está abierto.' };
    const query = new URLSearchParams({ agent: chat.agent, key: chat.key, sessionId: chat.sessionId });
    try {
      const result = await apiRequest(ENDPOINT + '/' + encodeURIComponent(detailId) + '/chat?' + query.toString(), { timeout: 12000 });
      if (result.ok && result.data?.ok) return { ok: true, chat: result.data.chat };
      return { ok: false, error: messageFor(result, 'La conversación ya no está disponible.') };
    } catch (error) {
      return { ok: false, error: error?.name === 'TimeoutError' ? 'La verificación tardó demasiado. Inténtalo de nuevo.' : 'No se pudo verificar la conversación.' };
    }
  }

  async function navigateToChat(chat) {
    const st = appState();
    if (!st || typeof selectAgent !== 'function' || typeof selectSession !== 'function') return false;
    const owner = st.user;
    const valid = () => appState()?.user === owner;
    const title = chat.title || 'Conversación';
    if (st.agent !== chat.agent) {
      await selectAgent(chat.agent, chat.key, { title, valid });
    } else if (st.current !== chat.key || appHistoryPages()?.get(chat.agent + '|' + chat.key)?.sessionId !== chat.sessionId) {
      await selectSession(chat.key, { label: title });
    }
    if (!valid() || st.agent !== chat.agent || st.current !== chat.key) return false;
    const page = appHistoryPages()?.get(chat.agent + '|' + chat.key);
    if (page && page.sessionId && page.sessionId !== chat.sessionId) return false;
    return true;
  }

  async function openChat(chat) {
    if (!refs || navigating || mutating) return;
    navigating = true;
    detailError = '';
    detailNote = 'Comprobando la conversación…';
    renderDetailStatus();
    try {
      const verified = await verifyChat(chat);
      if (!verified.ok) {
        detailNote = '';
        detailError = verified.error;
        return;
      }
      closeDialog(false);
      const ok = await navigateToChat(chat);
      if (!ok) notify('No se pudo abrir la conversación. Actualiza el proyecto.');
    } catch (error) {
      if (error?.name !== 'AbortError') {
        detailNote = '';
        detailError = 'No se pudo abrir la conversación.';
      }
    } finally {
      navigating = false;
      if (refs && refs.dialog.open && view === 'detail') renderDetail();
    }
  }

  async function openFileItem(item, chat) {
    if (!refs || navigating || mutating) return;
    navigating = true;
    detailError = '';
    detailNote = 'Comprobando el archivo y la conversación…';
    renderDetailStatus();
    try {
      const verified = await verifyChat(chat);
      if (!verified.ok) {
        detailNote = '';
        detailError = verified.error;
        return;
      }
      closeDialog(false);
      let opened = false;
      if (typeof window.HubWorkInbox?.openFile === 'function') {
        try { opened = window.HubWorkInbox.openFile(item); } catch { opened = false; }
      }
      if (opened !== true) {
        // If the unified reader cannot take the item, fall back to the chat and
        // its authorized deliverables instead of leaving the user stuck.
        const ok = await navigateToChat(chat);
        if (!ok) notify('No se pudo abrir el archivo ni su conversación.');
      }
    } catch (error) {
      if (error?.name !== 'AbortError') {
        detailNote = '';
        detailError = 'No se pudo abrir el archivo.';
      }
    } finally {
      navigating = false;
    }
  }

  function openDialog(from) {
    if (!account) account = currentAccount();
    if (!account) return;
    ensureUi();
    if (refs.dialog.open) return;
    // On mobile the trigger lives in the navigation drawer; close it so the
    // modal does not sit over an open drawer when the user returns.
    try {
      if (typeof closeNav === 'function' && document.body.classList.contains('nav-open')) closeNav();
    } catch {}
    opener = from || document.activeElement;
    generation++;
    syncCatalog();
    searchQuery = '';
    refs.searchInput.value = '';
    projects = null;
    listPartial = false;
    listError = '';
    listNote = '';
    detail = null;
    detailId = null;
    detailError = '';
    detailNote = '';
    renameEditing = false;
    view = 'list';
    refs.newForm.hidden = true;
    refs.dialog.showModal();
    refs.close.focus({ preventScroll: true });
    render();
    void loadList();
  }

  function closeDialog(restore = true) {
    if (!refs?.dialog?.open) return;
    abortActive();
    generation++;
    listSeq++;
    detailSeq++;
    if (refs.confirmDialog?.open) refs.confirmDialog.close();
    pendingDelete = null;
    refs.dialog.close();
    if (restore && opener?.getClientRects?.().length) opener.focus({ preventScroll: true });
    opener = null;
  }

  function bindTrigger() {
    const trigger = document.getElementById(TRIGGER_ID);
    if (!trigger) return;
    if (trigger.dataset.hubProjectsBound !== '1') {
      trigger.addEventListener('click', () => openDialog(trigger));
      trigger.dataset.hubProjectsBound = '1';
    }
    if (!trigger.hasAttribute('aria-controls')) trigger.setAttribute('aria-controls', DIALOG_ID);
  }

  function hardReset() {
    abortActive();
    generation++;
    listSeq++;
    detailSeq++;
    if (refs?.confirmDialog?.open) refs.confirmDialog.close();
    if (refs?.dialog?.open) refs.dialog.close();
    refs?.dialog?.remove();
    refs?.confirmDialog?.remove();
    refs = null;
    opener = null;
    confirmOpener = null;
    pendingDelete = null;
    account = null;
    view = 'list';
    projects = null;
    listPartial = false;
    listLoading = false;
    listError = '';
    listNote = '';
    detail = null;
    detailId = null;
    detailPartial = false;
    detailLoading = false;
    detailError = '';
    detailNote = '';
    renameTriggerButton = null;
    startSeq++;
    searchQuery = '';
    mutating = false;
    navigating = false;
    renameEditing = false;
    catalogCache = null;
    catalogRequested = false;
    catalog = new Map();
  }

  function start(options = {}) {
    const next = typeof options?.account === 'string' && options.account ? options.account : currentAccount();
    if (account && next && account !== next) hardReset();
    if (!account && next) account = next;
    if (!account && !next) {
      // The Hub calls start() after login; tolerate a delayed state update.
      const seq = ++startSeq;
      const gen = generation;
      fetch('/api/me', { cache: 'no-store', credentials: 'same-origin' })
        .then(response => response.ok ? response.json() : null)
        .then(me => {
          if (me?.user && !account && seq === startSeq && gen === generation) {
            account = me.user;
            bindTrigger();
            const trigger = document.getElementById(TRIGGER_ID);
            if (trigger) trigger.hidden = false;
          }
        })
        .catch(() => {});
    }
    bindTrigger();
    const trigger = document.getElementById(TRIGGER_ID);
    if (trigger && account) {
      trigger.hidden = false;
      if (!trigger.title) trigger.title = 'Proyectos privados por cuenta';
    }
    if (trigger && !bound) bound = true;
  }

  function reset() {
    hardReset();
    const trigger = document.getElementById(TRIGGER_ID);
    if (trigger) trigger.hidden = true;
  }

  window.HubProjects = Object.freeze({ start, reset });
})();
