/* Skill Workshop review. Proposal text is inert; manual decisions bind the reviewed revision. */
(() => {
  'use strict';
  if (window.HubSkillReview) return;

  const POLL_MS = 45000, REQUEST_MS = 20000;
  const terminal = new Set(['applied', 'rejected', 'quarantined', 'stale', 'superseded', 'discarded']);
  const statusLabels = { pending: 'Pendiente', staged: 'Pendiente', applied: 'Aplicada', rejected: 'Rechazada', quarantined: 'En cuarentena', stale: 'Obsoleta', superseded: 'Sustituida', discarded: 'Descartada' };
  let owner = null, trigger = null, ui = null, poll = null, denied = null, sequence = 0;
  const literal = value => value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const pending = proposal => String(proposal.status || '').toLowerCase() === 'pending';
  const label = proposal => literal(proposal.title || proposal.name || proposal.id);
  const statusLabel = proposal => statusLabels[proposal.status] || literal(proposal.status) || 'Sin estado';
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (className, text, action) => {
    const node = element('button', className, text); node.type = 'button';
    if (action) node.addEventListener('click', action);
    return node;
  };

  function context() {
    const app = typeof state !== 'undefined' ? state : window.state;
    const shell = document.getElementById('app');
    if (shell && (shell.hidden || shell.classList.contains('hidden'))) return null;
    if (!app || !app.user || !app.agent || !Array.isArray(app.agents)) return null;
    const agent = app.agents.find(item => item.id === app.agent);
    if (!agent || agent.skillsReviewEnabled !== true) return null;
    return { key: JSON.stringify([app.user, agent.id]), user: app.user, agent: agent.id,
      name: literal(agent.name || agent.id), catalog: app.agents };
  }

  function clearPoll() { clearTimeout(poll); poll = null; }
  function schedule() {
    clearPoll();
    if (owner && document.visibilityState !== 'hidden') poll = setTimeout(() => { void refresh(); }, POLL_MS);
  }
  function abortReads(scope) {
    for (const controller of scope.controllers) controller.abort();
    scope.controllers.clear();
  }
  function dispose() {
    clearPoll();
    const old = owner; owner = null;
    if (old) abortReads(old);
    closeReview(false);
    if (ui) { ui.dialog.remove(); ui = null; }
    if (trigger) {
      trigger.remove(); trigger = null;
      document.dispatchEvent(new Event('hub-skill-action-changed'));
    }
  }
  function syncScope() {
    const next = context();
    if (denied && (!next || next.key !== denied.key || next.catalog !== denied.catalog)) denied = null;
    if (!next || denied && denied.key === next.key) { if (owner || trigger || ui) dispose(); return null; }
    if (!owner || owner.key !== next.key) {
      dispose();
      owner = { ...next, generation: ++sequence, controllers: new Set(), proposals: null,
        listError: '', listRead: null, listVersion: 0, inspection: null, inspectVersion: 0,
        selection: null, action: null, notice: '', view: 'list',
        auto: { state: 'idle', available: false, enabled: false, cas: null, last: null,
          hasData: false, error: '', message: '', messageError: false, messageSuccess: false,
          unsupported: false, read: null, action: null, readSeq: 0, actionSeq: 0 } };
    } else { owner.name = next.name; owner.catalog = next.catalog; }
    ensureTrigger();
    if (ui) ui.agent.textContent = 'Workshop compartido · ' + owner.name;
    return owner;
  }
  function current(scope) {
    const live = context();
    if (!scope || scope !== owner || !live || live.key !== scope.key || denied && denied.key === live.key) {
      syncScope(); return false;
    }
    return true;
  }
  function forbid(scope) {
    if (!current(scope)) return;
    denied = { key: scope.key, catalog: scope.catalog };
    dispose();
  }

  function ensureTrigger() {
    const header = document.querySelector('#chat-header .header-right');
    if (!header) return;
    if (!trigger || !trigger.isConnected) {
      trigger = button('hub-sr-trigger', '', () => { void openReview(); });
      trigger.id = 'btn-skill-review'; trigger.title = 'Revisar skills';
      trigger.setAttribute('aria-haspopup', 'dialog'); trigger.setAttribute('aria-controls', 'skill-review-dialog');
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
      const path=document.createElementNS(svg.namespaceURI,'path');
      svg.setAttribute('class','ui-icon hub-sr-trigger-icon');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
      svg.setAttribute('hidden','');path.setAttribute('d','M12 2.5 14.4 9.6 21.5 12 14.4 14.4 12 21.5 9.6 14.4 2.5 12 9.6 9.6Z');svg.append(path);
      trigger.append(svg,element('span', 'hub-sr-trigger-label', 'Skills'), element('span', 'hub-sr-badge', '…'));
    }
    layoutTrigger();
    renderTrigger();
  }
  function layoutTrigger() {
    if(!trigger)return;
    const header=document.querySelector('#chat-header .header-right');
    if(!header)return;
    const slot=header.closest('[data-work-header]')&&document.getElementById('hub-chat-skill-slot');
    const labelNode=trigger.querySelector('.hub-sr-trigger-label');
    const name=slot?'Revisar habilidades':'Skills';
    if(labelNode.textContent!==name)labelNode.textContent=name;
    trigger.querySelector('.hub-sr-trigger-icon').toggleAttribute('hidden',!slot);
    if(slot){if(trigger.parentNode!==slot)slot.append(trigger);}
    else if(trigger.parentNode!==header)header.prepend(trigger);
  }
  function renderTrigger() {
    if (!trigger || !owner) return;
    const count = owner.proposals === null ? null : owner.proposals.filter(pending).length;
    const badge = trigger.querySelector('.hub-sr-badge');
    badge.textContent = count === null ? owner.listError ? '!' : '…' : String(count);
    trigger.dataset.error = String(!!owner.listError);
    trigger.dataset.count = count === null || owner.listError ? '' : String(count);
    trigger.setAttribute('aria-expanded', String(!!ui?.dialog.open));
    const inMenu=trigger.parentElement?.id==='hub-chat-skill-slot';
    const detail=(count === null ? 'recuento no disponible' : count + ' pendientes') + (owner.listError ? '. No se pudo actualizar; abre para ver el error.' : '');
    trigger.setAttribute('aria-label',inMenu?'Skill · Revisar skills':'Revisar skills: '+detail);
    if(inMenu&&(count!==0||owner.listError))trigger.setAttribute('aria-description',detail);else trigger.removeAttribute('aria-description');
    trigger.title = 'Revisar skills' + (owner.listError ? ' · No se pudo actualizar' : '');
    document.dispatchEvent(new Event('hub-skill-action-changed'));
  }

  async function request(scope, path, options = {}) {
    const controller = options.controller || new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_MS);
    scope.controllers.add(controller);
    try {
      const response = await window.fetch(path, { method: options.body ? 'POST' : 'GET',
        credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        headers: options.body ? { Accept: 'application/json', 'Content-Type': 'application/json' } : { Accept: 'application/json' },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
      let data;
      try { data = await response.json(); } catch { data = null; }
      if (!response.ok || !data || typeof data !== 'object') {
        const error = new Error(literal(data?.error) || (response.ok ? 'El servidor no devolvió una confirmación válida.' : 'No se pudo consultar el Workshop (HTTP ' + response.status + ').'));
        error.status = response.status; error.code = data?.code; throw error;
      }
      return data;
    } catch (error) {
      if (timedOut) { const timeout = new Error('Se agotó el tiempo de espera del Workshop.'); timeout.code = 'TIMEOUT'; throw timeout; }
      throw error;
    } finally { clearTimeout(timer); scope.controllers.delete(controller); }
  }
  const query = (scope, id, artifactPath) => {
    const params = new URLSearchParams({ agent: scope.agent });
    if (id !== undefined) params.set('id', id);
    if (artifactPath !== undefined) params.set('artifactPath', artifactPath);
    return params.toString();
  };
  function failure(error) { return literal(error?.message || 'No se pudo contactar con el Workshop.') + (error?.code ? ' [' + literal(error.code) + ']' : ''); }
  function parseAuto(scope, data) {
    const value = data?.autoApproval;
    const last = value?.last;
    const validLast = last === null || !!last && typeof last === 'object' && !Array.isArray(last)
      && ['applied', 'unconfirmed'].includes(last.status) && typeof last.name === 'string' && !!last.name.trim()
      && Number.isFinite(last.at);
    if (!data || data.agent !== scope.agent || !value || typeof value !== 'object'
      || typeof value.enabled !== 'boolean' || typeof value.available !== 'boolean'
      || value.version !== null && typeof value.version !== 'string' || !validLast) {
      throw new Error('La respuesta de aprobación automática no corresponde a este bot o está incompleta.');
    }
    return { enabled: value.enabled, available: value.available, version: value.version,
      last: last ? { status: last.status, name: last.name, at: last.at } : null };
  }
  function autoTime(at) {
    try { return new Date(at).toLocaleString('es-ES', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); }
    catch { return ''; }
  }
  function validProposal(data, scope, id) {
    if (data.agent !== scope.agent || !data.proposal || data.proposal.id !== id || typeof data.proposal.revisionHash !== 'string' || !data.proposal.revisionHash) {
      throw new Error('La respuesta no corresponde al borrador y la revisión solicitados.');
    }
    return data.proposal;
  }

  function readList(scope) {
    if (!current(scope)) return Promise.resolve();
    if (scope.listRead) return scope.listRead.promise;
    const job = { version: ++scope.listVersion, controller: new AbortController(), promise: null };
    scope.listRead = job;
    renderList();
    job.promise = (async () => {
      try {
        const data = await request(scope, '/api/skill-proposals?' + query(scope), { controller: job.controller });
        if (!current(scope) || scope.listRead !== job) return;
        if (data.agent !== scope.agent || data.complete !== true || !Array.isArray(data.proposals)
          || data.proposals.some(proposal => !proposal || typeof proposal.id !== 'string' || !proposal.id)
          || new Set(data.proposals.map(proposal => proposal.id)).size !== data.proposals.length) {
          throw new Error('La lista recibida está incompleta. Se conserva el último recuento confirmado.');
        }
        scope.proposals = data.proposals; scope.listError = '';
        const selection = scope.selection;
        if (selection?.proposal && pending(selection.proposal)) {
          const listed = data.proposals.find(item => item.id === selection.id);
          if (!listed || !pending(listed) || listed.revisionHash !== selection.proposal.revisionHash) {
            selection.obsolete = true; selection.reviewedHash = null;
            selection.changeNotice = !listed || !pending(listed)
              ? 'Esta propuesta ya no figura entre los pendientes. El contenido que estás leyendo se conserva como referencia.'
              : 'Hay una revisión nueva. El contenido que estás leyendo no ha sido sustituido; vuelve a revisarlo antes de decidir.';
            renderSelectionNotice(); renderFooter();
          }
        }
      } catch (error) {
        if (!current(scope) || scope.listRead !== job || error.name === 'AbortError') return;
        if ([401, 403].includes(error.status)) { forbid(scope); return; }
        scope.listError = failure(error);
      } finally {
        if (current(scope) && scope.listRead === job) {
          scope.listRead = null; renderTrigger(); renderList(); schedule();
        }
      }
    })();
    return job.promise;
  }
  function cancelList(scope) {
    if (scope.listRead) scope.listRead.controller.abort();
    scope.listRead = null; ++scope.listVersion;
  }
  function refresh() {
    const scope = syncScope();
    if (!scope) return Promise.resolve();
    schedule();
    if (ui?.dialog.open) void readAuto(scope);
    return readList(scope);
  }

  function ensureDialog() {
    if (ui) return;
    const dialog = element('dialog', 'hub-sr-dialog'); dialog.id = 'skill-review-dialog';
    dialog.setAttribute('aria-labelledby', 'skill-review-title');
    // Static shell only. Every server-controlled value below is assigned with textContent.
    dialog.innerHTML = '<header class="hub-sr-heading"><div><p class="hub-sr-eyebrow" id="skill-review-agent"></p><h2 id="skill-review-title">Skills en revisión</h2><p class="hub-sr-intro">Revisa las propuestas pendientes de este bot.</p></div><button type="button" class="hub-sr-close" aria-label="Cerrar revisión de skills" title="Cerrar"><span aria-hidden="true">×</span></button></header>' +
      '<div class="hub-sr-body"><aside class="hub-sr-sidebar" aria-label="Propuestas de skills"><section class="hub-sr-auto" id="skill-auto-approval" aria-labelledby="skill-auto-title" hidden><div class="hub-sr-auto-head"><div class="hub-sr-auto-copy"><h3 id="skill-auto-title">Aprobación automática</h3><p class="hub-sr-auto-scope">Ajuste compartido de este bot</p></div><button type="button" class="hub-sr-auto-toggle" id="skill-auto-toggle" role="switch" aria-checked="false" aria-labelledby="skill-auto-title" aria-describedby="skill-auto-help"><span class="hub-sr-auto-track" aria-hidden="true"><span class="hub-sr-auto-knob"></span></span><span id="skill-auto-state">Desactivada</span></button></div><p id="skill-auto-help" class="hub-sr-auto-help">Incluye las pendientes: con escaneo limpio y sin ningún hallazgo, se aplican solas las correcciones y las skills nuevas sin archivos de apoyo. Cualquier aviso las deja para revisión manual. No revisa el significado; actívalo solo en bots de confianza. No cambia permisos.</p><p id="skill-auto-status" class="hub-sr-auto-status" role="status" aria-live="polite"></p><p id="skill-auto-last" class="hub-sr-auto-last"></p><button type="button" id="skill-auto-retry" class="hub-sr-auto-retry" hidden>Reintentar consulta</button></section><div class="hub-sr-list-heading"><h3>Pendientes <span id="skill-review-count"></span></h3><button type="button" class="hub-sr-refresh">Actualizar</button></div><p id="skill-review-list-status" class="hub-sr-list-status" role="status" aria-live="polite"></p><div id="skill-review-list" class="hub-sr-list" role="list"></div></aside><section id="skill-review-detail" class="hub-sr-detail" aria-label="Detalle de la propuesta"></section></div>' +
      '<footer class="hub-sr-footer"><p id="skill-review-action-message" class="hub-sr-action-message" role="status" aria-live="polite"></p><label class="hub-sr-confirm"><input id="skill-review-confirm" type="checkbox" aria-describedby="skill-review-revision"><span>He revisado este borrador y sus avisos.</span></label><div class="hub-sr-actions"><button type="button" id="skill-review-reject" class="hub-sr-reject">Rechazar</button><button type="button" id="skill-review-apply" class="hub-sr-apply">Aceptar skill</button></div></footer>';
    const find = selector => dialog.querySelector(selector);
    ui = { dialog, agent: find('#skill-review-agent'), body: find('.hub-sr-body'), list: find('#skill-review-list'),
      count: find('#skill-review-count'), listStatus: find('#skill-review-list-status'), detail: find('#skill-review-detail'),
      refresh: find('.hub-sr-refresh'), close: find('.hub-sr-close'), confirm: find('#skill-review-confirm'),
      apply: find('#skill-review-apply'), reject: find('#skill-review-reject'), actionMessage: find('#skill-review-action-message'),
      autoPanel: find('#skill-auto-approval'), autoToggle: find('#skill-auto-toggle'), autoState: find('#skill-auto-state'),
      autoStatus: find('#skill-auto-status'), autoLast: find('#skill-auto-last'), autoRetry: find('#skill-auto-retry'),
      rows: new Map(), previousFocus: null };
    ui.agent.textContent = 'Workshop compartido · ' + owner.name;
    ui.close.addEventListener('click', () => closeReview(true));
    ui.refresh.addEventListener('click', () => { void refresh(); });
    ui.confirm.addEventListener('change', () => {
      const scope = syncScope(), selection = scope?.selection;
      if (!selection?.proposal || scope.action) return;
      selection.reviewedHash = ui.confirm.checked ? selection.proposal.revisionHash : null;
      renderFooter();
    });
    ui.apply.addEventListener('click', () => { void decide('apply'); });
    ui.reject.addEventListener('click', () => { void decide('reject'); });
    ui.autoToggle.addEventListener('click', () => { void toggleAuto(); });
    ui.autoRetry.addEventListener('click', () => { void readAuto(syncScope(), { force: true }); });
    dialog.addEventListener('cancel', event => { event.preventDefault(); closeReview(true); });
    dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
    // Native dialog gestures must not reach the chat's global swipe-navigation handlers.
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) dialog.addEventListener(type, event => event.stopPropagation(), { passive: true });
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeReview(true);
    });
    document.body.append(dialog);
    renderDetail(); renderList(); renderFooter(); renderAuto();
  }
  function fitDialog() {
    if (!ui?.dialog.open) return;
    const viewport = window.visualViewport;
    const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
    const gap = width <= 600 || height < 480 ? 8 : 24;
    const boxWidth = Math.max(0, Math.min(1080, width - 2 * gap)), boxHeight = Math.max(0, Math.min(860, height - 2 * gap));
    const style = ui.dialog.style;
    style.setProperty('--hub-sr-left', ((viewport?.offsetLeft || 0) + (width - boxWidth) / 2) + 'px');
    style.setProperty('--hub-sr-top', ((viewport?.offsetTop || 0) + (height - boxHeight) / 2) + 'px');
    style.setProperty('--hub-sr-width', boxWidth + 'px'); style.setProperty('--hub-sr-height', boxHeight + 'px');
    ui.dialog.classList.toggle('hub-sr-compact', height < 480);
  }
  async function openReview() {
    const scope = syncScope(); if (!scope) return;
    ensureDialog();
    if (!ui.dialog.open) {
      if(trigger?.closest('#hub-chat-skill-slot'))document.dispatchEvent(new Event('hub-skill-action-open'));
      ui.previousFocus = document.activeElement;
      renderDetail(); renderList(); renderFooter(); renderAuto();
      ui.dialog.showModal(); fitDialog(); ui.close.focus({ preventScroll: true });
    }
    renderTrigger();
    void readAuto(scope);
    await readList(scope);
  }
  function closeReview(restoreFocus = true) {
    if (!ui) return;
    const previous = ui.previousFocus, wasOpen = ui.dialog.open, focused = document.activeElement;
    if (wasOpen) ui.dialog.close();
    if (owner) {
      owner.inspection?.controller.abort(); owner.inspection = null; ++owner.inspectVersion;
      owner.selection?.artifactController?.abort(); owner.selection = null; owner.view = 'list';
      owner.auto.read?.controller.abort(); owner.auto.read = null; ++owner.auto.readSeq;
    }
    ui.detail.replaceChildren(); ui.rows.clear(); ui.list.replaceChildren();
    ui.confirm.checked = false; ui.previousFocus = null;
    if (restoreFocus && wasOpen && previous?.isConnected) previous.focus({ preventScroll: true });
    else if (!restoreFocus && focused?.isConnected && !ui.dialog.contains(focused) && focused !== trigger) focused.focus({ preventScroll: true });
    renderTrigger();
  }

  function renderView() {
    if (!ui || !owner) return;
    const detail = !!owner.selection && owner.view === 'detail';
    ui.dialog.classList.toggle('hub-sr-detail-view', detail);
    ui.dialog.classList.toggle('hub-sr-list-view', !detail);
  }
  function showInbox() {
    const scope = syncScope(); if (!scope) return;
    scope.view = 'list';
    renderView();
    ui.body.scrollTop = 0;
    const selected = scope.selection && ui.rows.get(scope.selection.id)?.firstElementChild;
    (selected || ui.refresh).focus({ preventScroll: true });
  }

  function renderList() {
    if (!ui || !owner) return;
    renderView();
    const proposals = owner.proposals?.filter(pending);
    ui.count.textContent = proposals ? String(proposals.length) : '…';
    ui.listStatus.textContent = owner.listError || (owner.listRead ? 'Actualizando…' : owner.proposals === null ? 'Consultando el Workshop…' : owner.notice);
    ui.listStatus.classList.toggle('hub-sr-error', !!owner.listError);
    ui.refresh.disabled = !!owner.listRead;
    if (proposals === undefined || proposals === null) {
      if (!ui.list.children.length) ui.list.append(element('p', 'hub-sr-empty', 'Todavía no hay un recuento confirmado.'));
      return;
    }
    if (!proposals.length) {
      ui.rows.clear();
      if (!ui.list.querySelector('.hub-sr-empty') || ui.list.childElementCount !== 1) ui.list.replaceChildren(element('p', 'hub-sr-empty', 'No hay propuestas pendientes.'));
      else ui.list.firstElementChild.textContent = 'No hay propuestas pendientes.';
      return;
    }
    for (const empty of ui.list.querySelectorAll('.hub-sr-empty')) empty.remove();
    const retained = new Set();
    proposals.forEach((proposal, index) => {
      let row = ui.rows.get(proposal.id);
      if (!row) {
        row = element('div', 'hub-sr-row'); row.setAttribute('role', 'listitem');
        const choose = button('hub-sr-proposal', '', () => { const scope = syncScope(); if (scope && !scope.action) void inspect(scope, proposal.id, { focus: true }); });
        choose.dataset.proposalId = proposal.id;
        choose.append(element('strong', 'hub-sr-proposal-title'), element('span', 'hub-sr-proposal-description'), element('span', 'hub-sr-proposal-meta'));
        row.append(choose); ui.rows.set(proposal.id, row);
      }
      const choose = row.firstElementChild;
      choose.querySelector('.hub-sr-proposal-title').textContent = label(proposal);
      choose.querySelector('.hub-sr-proposal-description').textContent = literal(proposal.description);
      choose.querySelector('.hub-sr-proposal-meta').textContent = (proposal.kind === 'update' ? 'Actualización' : proposal.kind === 'create' ? 'Nueva skill' : literal(proposal.kind) || 'Propuesta') + ' · ' + statusLabel(proposal);
      choose.setAttribute('aria-pressed', String(owner.selection?.id === proposal.id));
      choose.disabled = !!owner.action;
      retained.add(proposal.id);
      if (ui.list.children[index] !== row) ui.list.insertBefore(row, ui.list.children[index] || null);
    });
    for (const [id, row] of ui.rows) if (!retained.has(id)) { row.remove(); ui.rows.delete(id); }
  }

  function renderAuto() {
    if (!ui || !owner) return;
    const auto = owner.auto;
    const visible = !!auto && auto.state !== 'unsupported';
    ui.autoPanel.hidden = !visible;
    if (!visible) return;
    const ready = auto.hasData && auto.available && (auto.state === 'ready' || auto.state === 'loading');
    const saving = !!auto.action, busy = saving || !!auto.read;
    ui.autoToggle.hidden = !ready;
    ui.autoToggle.dataset.busy = String(saving);
    ui.autoToggle.setAttribute('aria-disabled', String(busy));
    ui.autoToggle.setAttribute('aria-checked', String(auto.enabled === true));
    ui.autoToggle.classList.toggle('hub-sr-auto-on', auto.enabled === true);
    ui.autoState.textContent = saving ? 'Guardando…' : auto.enabled ? 'Activada' : 'Desactivada';
    const lines = [];
    if (!auto.hasData && (auto.state === 'loading' || auto.read)) lines.push('Consultando la aprobación automática…');
    if (auto.message) lines.push(auto.message);
    if (auto.error) lines.push(auto.error);
    if (auto.state === 'ready' && !auto.available) lines.push('No disponible para este bot. El flujo manual no cambia.');
    ui.autoStatus.textContent = lines.join('\n');
    ui.autoStatus.classList.toggle('hub-sr-error', !!auto.error || !!auto.messageError);
    ui.autoStatus.classList.toggle('hub-sr-success', !auto.error && !auto.messageError && !!auto.messageSuccess);
    if (auto.state === 'ready' && auto.last) {
      const when = autoTime(auto.last.at);
      ui.autoLast.textContent = auto.last.status === 'applied'
        ? 'Última aplicación confirmada: ' + auto.last.name + (when ? ' · ' + when : '') + '.'
        : 'Última aplicación sin confirmar: ' + auto.last.name + (when ? ' · ' + when : '') + '. Revisa la lista; no se asume aplicada.';
      ui.autoLast.dataset.status = auto.last.status;
    } else if (auto.state === 'ready' && auto.available) {
      ui.autoLast.textContent = 'Sin aplicaciones automáticas registradas.';
      delete ui.autoLast.dataset.status;
    } else {
      ui.autoLast.textContent = '';
      delete ui.autoLast.dataset.status;
    }
    ui.autoRetry.hidden = auto.state !== 'error';
    ui.autoRetry.disabled = !!auto.read || busy;
  }

  function readAuto(scope, options = {}) {
    if (!scope || scope !== owner || !ui?.dialog.open || !current(scope)) return Promise.resolve();
    const auto = scope.auto;
    if (auto.action) return Promise.resolve();
    if (auto.unsupported && !options.force) { renderAuto(); return Promise.resolve(); }
    if (auto.read) return auto.read.promise;
    const job = { token: ++auto.readSeq, controller: new AbortController() };
    auto.read = job; auto.state = 'loading'; renderAuto();
    job.promise = (async () => {
      try {
        const params = new URLSearchParams({ agent: scope.agent });
        const data = await request(scope, '/api/skill-auto-approval?' + params.toString(), { controller: job.controller });
        if (!current(scope) || !ui?.dialog.open || auto.read !== job) return;
        const next = parseAuto(scope, data);
        auto.available = next.available; auto.enabled = next.enabled; auto.cas = next.version;
        auto.last = next.last; auto.hasData = true; auto.error = ''; auto.state = 'ready';
      } catch (error) {
        if (!current(scope) || !ui?.dialog.open || auto.read !== job || error.name === 'AbortError') return;
        if ([401, 403, 404].includes(error.status)) {
          auto.unsupported = true; auto.state = 'unsupported'; auto.error = '';
        } else {
          auto.state = 'error'; auto.error = 'No se pudo consultar la aprobación automática. El flujo manual sigue disponible. ' + failure(error);
        }
      } finally {
        if (current(scope) && auto.read === job) {
          auto.read = null; renderAuto();
        }
      }
    })();
    return job.promise;
  }

  async function toggleAuto() {
    const scope = syncScope();
    if (!scope || scope !== owner || !ui?.dialog.open) return;
    const auto = scope.auto;
    if (!auto || auto.state !== 'ready' || !auto.available || auto.action || auto.read) return;
    const enabled = !auto.enabled, version = auto.cas;
    const job = { token: ++auto.actionSeq, controller: new AbortController(), enabled, version };
    auto.action = job; auto.error = ''; auto.message = '';
    auto.messageError = false; auto.messageSuccess = false;
    renderAuto();
    try {
      const data = await request(scope, '/api/skill-auto-approval', {
        controller: job.controller, body: { agent: scope.agent, enabled, version } });
      if (!current(scope) || auto.action !== job) return;
      const next = parseAuto(scope, data);
      auto.available = next.available; auto.enabled = next.enabled; auto.cas = next.version;
      auto.last = next.last; auto.hasData = true; auto.state = 'ready';
      auto.message = next.enabled ? 'Aprobación automática activada.' : 'Aprobación automática desactivada.';
      auto.messageSuccess = true;
    } catch (error) {
      if (!current(scope) || auto.action !== job || error.name === 'AbortError') return;
      if ([401, 403, 404].includes(error.status)) {
        auto.unsupported = true; auto.state = 'unsupported'; auto.error = '';
      } else {
        auto.messageError = true;
        auto.message = error.status === 409
          ? 'La configuración cambió en otra sesión. No se ha reintentado; se consulta el estado actual.'
          : 'No se confirmó el cambio y no se ha reintentado. ' + failure(error);
      }
    } finally {
      if (current(scope)) {
        if (auto.action === job) auto.action = null;
        renderAuto();
        if (!auto.unsupported && !auto.messageSuccess) void readAuto(scope, { force: true });
      }
    }
  }

  function textSection(title, text, id) {
    const section = element('section', 'hub-sr-section');
    section.append(element('h4', '', title));
    const body = element('p', 'hub-sr-literal', literal(text));
    if (id) body.id = id;
    section.append(body); return section;
  }
  function fullSection(title, text, id, open) {
    const section = element('details', 'hub-sr-full'); section.open = open;
    section.append(element('summary', '', title));
    const content = element('pre', 'hub-sr-code', literal(text)); content.id = id; content.tabIndex = 0;
    section.append(content); return section;
  }
  function renderDetail() {
    if (!ui || !owner) return;
    const selection = owner.selection;
    ui.detail.replaceChildren();
    if (!selection) {
      const empty = element('div', 'hub-sr-placeholder');
      empty.append(element('span', 'hub-sr-placeholder-mark', '↗'), element('h3', '', 'Elige una propuesta'), element('p', '', 'Lee el contenido completo, los cambios y los avisos. Abrir un borrador no lo acepta ni lo rechaza.'));
      ui.detail.append(empty); renderView(); return;
    }
    const back = button('hub-sr-back', '← Volver a pendientes', showInbox);
    back.setAttribute('aria-label', 'Volver a la lista de propuestas pendientes');
    ui.detail.append(back);
    if (!selection.proposal) {
      ui.detail.append(element('p', selection.error ? 'hub-sr-error' : 'hub-sr-empty', selection.error || 'Cargando el borrador completo…'));
      if (selection.error) ui.detail.append(button('hub-sr-reinspect', 'Volver a consultar', () => { void inspect(owner, selection.id, { focus: true }); }));
      renderView(); return;
    }
    const proposal = selection.proposal;
    const heading = element('h3', 'hub-sr-detail-title', label(proposal)); heading.id = 'skill-review-detail-title'; heading.tabIndex = -1;
    const metadata = element('p', 'hub-sr-meta', (proposal.kind === 'update' ? 'Actualización' : proposal.kind === 'create' ? 'Nueva skill' : literal(proposal.kind) || 'Propuesta') + ' · ' + statusLabel(proposal)); metadata.id = 'skill-review-meta';
    const revision = element('p', 'hub-sr-revision', 'Revisión: ' + proposal.revisionHash); revision.id = 'skill-review-revision';
    ui.detail.append(heading, metadata, revision);
    if (proposal.description) ui.detail.append(element('p', 'hub-sr-description', literal(proposal.description)));
    const notice = element('div', 'hub-sr-selection-notice'); notice.id = 'skill-review-selection-notice'; notice.setAttribute('role', 'status');
    ui.detail.append(notice);
    if (proposal.goal) ui.detail.append(textSection('Objetivo', proposal.goal, 'skill-review-goal'));
    if (proposal.evidence) ui.detail.append(textSection('Evidencias', proposal.evidence, 'skill-review-evidence'));
    const scan = element('section', 'hub-sr-scan'); scan.id = 'skill-review-scan';
    const scanStatus = literal(proposal.scanStatus) || 'Sin informe';
    const clean = ['clean', 'passed', 'ok', 'safe'].includes(scanStatus.toLowerCase()) && (!proposal.scanFindings || Array.isArray(proposal.scanFindings) && !proposal.scanFindings.length);
    scan.classList.toggle('hub-sr-scan-warning', !clean);
    scan.append(element('h4', '', 'Escáner · ' + scanStatus));
    if (proposal.scanFindings && (!Array.isArray(proposal.scanFindings) || proposal.scanFindings.length)) scan.append(element('pre', 'hub-sr-literal', literal(proposal.scanFindings)));
    if (proposal.blockedReason) scan.append(element('p', 'hub-sr-blocked', literal(proposal.blockedReason)));
    else if (proposal.canApply !== true && pending(proposal)) scan.append(element('p', '', 'El Workshop no permite aplicar este borrador en su estado actual.'));
    ui.detail.append(scan);
    ui.detail.append(fullSection(typeof proposal.content === 'string' ? 'Contenido completo' : 'Contenido no disponible', typeof proposal.content === 'string' ? proposal.content : 'No se recibió el contenido completo. Este borrador no se puede aceptar.', 'skill-review-content', true));
    ui.detail.append(fullSection('Diferencias completas', proposal.diff, 'skill-review-diff', false));
    const files = element('section', 'hub-sr-section hub-sr-support'); files.append(element('h4', '', 'Archivos de apoyo'));
    const support = Array.isArray(proposal.supportFiles) ? proposal.supportFiles : [];
    if (!support.length) files.append(element('p', 'hub-sr-muted', 'Sin archivos de apoyo.'));
    for (const file of support) {
      if (typeof file.path !== 'string') continue;
      const choose = button('hub-sr-file', '', () => { void inspectArtifact(owner, selection, file.path); });
      choose.dataset.artifactPath = file.path;
      choose.append(element('span', '', file.path), element('small', '', Number.isFinite(file.bytes) ? file.bytes.toLocaleString('es-ES') + ' bytes' : 'Ver archivo'));
      files.append(choose);
    }
    const fileStatus = element('p', 'hub-sr-file-status'); fileStatus.id = 'skill-review-file-status'; fileStatus.setAttribute('role', 'status');
    const artifact = element('pre', 'hub-sr-code'); artifact.id = 'skill-review-artifact'; artifact.tabIndex = 0; artifact.hidden = true;
    files.append(fileStatus, artifact); ui.detail.append(files);
    renderSelectionNotice(); renderView();
  }
  function renderSelectionNotice() {
    if (!ui || !owner?.selection?.proposal) return;
    const selection = owner.selection, notice = ui.detail.querySelector('#skill-review-selection-notice');
    if (!notice) return;
    notice.replaceChildren();
    const message = selection.changeNotice || (selection.uncertain ? 'No hay confirmación de la última decisión. Comprueba el estado y revisa de nuevo antes de enviar otra.' : '');
    if (message) notice.append(element('p', '', message));
    if (selection.failureDetail) notice.append(element('p', 'hub-sr-failure-detail', selection.failureDetail));
    if (selection.obsolete || selection.uncertain) notice.append(button('hub-sr-reinspect', 'Volver a revisar', () => { void inspect(owner, selection.id, { focus: true }); }));
    notice.hidden = !message;
  }
  function renderFooter() {
    if (!ui || !owner) return;
    const selection = owner.selection, proposal = selection?.proposal;
    const eligible = !!proposal && pending(proposal) && !!proposal.revisionHash && !selection.obsolete && !selection.uncertain && !owner.inspection && !owner.action;
    ui.confirm.disabled = !eligible;
    ui.confirm.checked = !!proposal && selection.reviewedHash === proposal.revisionHash && eligible;
    const reviewed = eligible && ui.confirm.checked;
    ui.apply.disabled = !reviewed || proposal.canApply !== true;
    ui.reject.disabled = !reviewed;
    ui.apply.textContent = owner.action?.decision === 'apply' ? 'Aceptando…' : 'Aceptar skill';
    ui.reject.textContent = owner.action?.decision === 'reject' ? 'Rechazando…' : 'Rechazar';
    ui.actionMessage.textContent = selection?.message || (owner.action ? 'Esperando confirmación del Workshop…' : !proposal ? 'Selecciona y revisa un borrador antes de decidir.' : '');
    ui.actionMessage.classList.toggle('hub-sr-error', !!selection?.messageError);
    ui.actionMessage.classList.toggle('hub-sr-success', !!selection?.messageSuccess);
  }

  async function inspect(scope, id, options = {}) {
    if (!current(scope) || !ui?.dialog.open || scope.action) return;
    scope.inspection?.controller.abort(); scope.selection?.artifactController?.abort();
    const job = { version: ++scope.inspectVersion, controller: new AbortController() };
    scope.inspection = job; scope.notice = '';
    const selection = { id, token: job.version, proposal: null, reviewedHash: null, obsolete: false, uncertain: false,
      message: options.conflict ? 'El borrador cambió. Revisa esta versión y confirma de nuevo.' : '', messageError: !!options.conflict };
    scope.selection = selection; scope.view = 'detail';
    renderList(); renderDetail(); renderFooter();
    try {
      const data = await request(scope, '/api/skill-proposal?' + query(scope, id), { controller: job.controller });
      if (!current(scope) || scope.inspection !== job || scope.selection !== selection || !ui?.dialog.open) return;
      selection.proposal = validProposal(data, scope, id);
      if (typeof selection.proposal.diff !== 'string') throw new Error('Falta la comparación completa. No se puede decidir con una vista incompleta.');
      if (typeof selection.proposal.content !== 'string') {
        selection.proposal = { ...selection.proposal, canApply: false, blockedReason: selection.proposal.blockedReason || 'No se recibió el borrador completo; no se puede aceptar.' };
      }
      renderDetail();
      if (options.focus) {
        const heading = ui.detail.querySelector('.hub-sr-detail-title');
        heading?.focus({ preventScroll: true });
        if (ui.dialog.clientWidth < 650) ui.detail.scrollIntoView({ block: 'start', behavior: 'instant' });
      }
    } catch (error) {
      if (!current(scope) || scope.inspection !== job || error.name === 'AbortError') return;
      if ([401, 403].includes(error.status)) { forbid(scope); return; }
      selection.proposal = null; selection.error = failure(error); renderDetail();
    } finally {
      if (current(scope) && scope.inspection === job) { scope.inspection = null; renderFooter(); }
    }
  }

  async function inspectArtifact(scope, selection, artifactPath) {
    if (!current(scope) || scope.selection !== selection || !ui?.dialog.open) return;
    selection.artifactController?.abort();
    const controller = new AbortController(); selection.artifactController = controller;
    const status = ui.detail.querySelector('#skill-review-file-status'), artifact = ui.detail.querySelector('#skill-review-artifact');
    status.textContent = 'Consultando ' + artifactPath + '…'; status.classList.remove('hub-sr-error');
    artifact.hidden = true; artifact.textContent = '';
    try {
      const data = await request(scope, '/api/skill-proposal?' + query(scope, selection.id, artifactPath), { controller });
      if (!current(scope) || scope.selection !== selection || selection.artifactController !== controller || !ui?.dialog.open) return;
      const proposal = validProposal(data, scope, selection.id);
      if (proposal.revisionHash !== selection.proposal.revisionHash) {
        selection.obsolete = true; selection.reviewedHash = null; selection.changeNotice = 'El borrador cambió mientras se consultaba el archivo. Vuelve a revisar su versión actual.';
        renderSelectionNotice(); renderFooter(); throw new Error('Este archivo corresponde a otra revisión. No se mezcla con el borrador abierto.');
      }
      if (proposal.artifactPath !== artifactPath || typeof proposal.artifactContent !== 'string') throw new Error('La respuesta no contiene el archivo de apoyo solicitado.');
      artifact.textContent = proposal.artifactContent; artifact.hidden = false;
      status.textContent = artifactPath;
    } catch (error) {
      if (!current(scope) || scope.selection !== selection || selection.artifactController !== controller || error.name === 'AbortError') return;
      if ([401, 403].includes(error.status)) { forbid(scope); return; }
      status.textContent = failure(error); status.classList.add('hub-sr-error');
    }
  }

  async function reconcileUncertain(scope, selection) {
    // Read-only reconciliation never resubmits a decision or replaces the text being read.
    try {
      const data = await request(scope, '/api/skill-proposal?' + query(scope, selection.id));
      if (!current(scope) || scope.selection !== selection || !ui?.dialog.open) return;
      const proposal = validProposal(data, scope, selection.id);
      if (terminal.has(String(proposal.status).toLowerCase())) {
        selection.proposal = { ...selection.proposal, status: proposal.status, canApply: false };
        selection.message = 'Estado actual consultado: ' + statusLabel(proposal).toLowerCase() + '. La petición original no devolvió una confirmación válida.';
        const meta = ui.detail.querySelector('#skill-review-meta');
        if (meta) meta.textContent = 'Estado actual · ' + statusLabel(proposal);
      } else {
        selection.message = 'La decisión no quedó confirmada. Estado actual: ' + statusLabel(proposal).toLowerCase() + '. No se reintentará automáticamente.';
        if (proposal.revisionHash !== selection.proposal.revisionHash) selection.obsolete = true;
      }
      renderSelectionNotice(); renderFooter();
    } catch (error) {
      if (!current(scope) || scope.selection !== selection || error.name === 'AbortError') return;
      if ([401, 403].includes(error.status)) { forbid(scope); return; }
      selection.message = 'No se pudo verificar el estado. No se ha reenviado la decisión. ' + failure(error);
      renderFooter();
    }
  }

  async function decide(decision) {
    const scope = syncScope(), selection = scope?.selection, proposal = selection?.proposal;
    if (!scope || !ui?.dialog.open || !proposal || !pending(proposal) || scope.action || scope.inspection
      || selection.obsolete || selection.uncertain || selection.reviewedHash !== proposal.revisionHash
      || !ui.confirm.checked || decision === 'apply' && proposal.canApply !== true || !['apply', 'reject'].includes(decision)) return;
    const job = { id: proposal.id, revisionHash: proposal.revisionHash, decision, selection };
    scope.action = job; selection.message = 'Esperando confirmación del Workshop…';
    selection.messageError = false; selection.messageSuccess = false;
    cancelList(scope); renderList(); renderFooter();
    try {
      const data = await request(scope, '/api/skill-proposal-decision', { body: { agent: scope.agent, id: job.id, revisionHash: job.revisionHash, decision } });
      if (!current(scope) || scope.action !== job) return;
      const expected = decision === 'apply' ? 'applied' : 'rejected';
      if (data.ok !== true || data.status !== expected) throw new Error('El Workshop no confirmó la decisión y el estado esperados.');
      // Only a positive native acknowledgement is authoritative enough for immediate removal.
      if (scope.proposals) scope.proposals = scope.proposals.filter(item => item.id !== job.id || item.revisionHash !== job.revisionHash);
      scope.notice = decision === 'apply' ? 'Skill aceptada y aplicada.' : 'Propuesta rechazada.';
      if (scope.selection === selection) {
        selection.proposal = { ...proposal, status: expected, canApply: false }; selection.reviewedHash = null;
        selection.message = decision === 'apply' ? 'Skill aceptada. Ya está aplicada en el Workshop compartido.' : 'Propuesta rechazada. No se ha aplicado.';
        selection.messageSuccess = true;
        const meta = ui?.detail.querySelector('#skill-review-meta'); if (meta) meta.textContent = 'Decisión confirmada · ' + statusLabel(selection.proposal);
      }
    } catch (error) {
      if (!current(scope) || scope.action !== job) return;
      if ([401, 403].includes(error.status)) { forbid(scope); return; }
      if (scope.selection === selection) {
        selection.reviewedHash = null; selection.messageError = true;
        if (error.status === 409) {
          scope.action = null;
          selection.obsolete = true;
          selection.message = 'El borrador cambió. Consultando la revisión actual; necesitará una confirmación nueva.';
          renderFooter();
          if (ui?.dialog.open) await inspect(scope, job.id, { conflict: true, focus: false });
        } else {
          selection.uncertain = true; selection.failureDetail = failure(error);
          selection.message = 'No se confirmó la decisión y no se ha reenviado. ' + failure(error);
          renderSelectionNotice(); renderFooter();
          if (ui?.dialog.open) void reconcileUncertain(scope, selection);
        }
      }
    } finally {
      if (current(scope)) {
        if (scope.action === job) scope.action = null;
        renderTrigger(); renderList(); renderFooter();
        void readList(scope);
      }
    }
  }

  window.HubSkillReview = Object.freeze({ refresh, layout:()=>{layoutTrigger();renderTrigger();}, open: openReview, close: () => closeReview(true) });
  window.addEventListener('resize', fitDialog);
  window.visualViewport?.addEventListener('resize', fitDialog);
  window.visualViewport?.addEventListener('scroll', fitDialog);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') clearPoll(); else void refresh(); });
  window.addEventListener('pageshow', () => { void refresh(); });
  window.addEventListener('pagehide', clearPoll);
  // A disabled submit button may leave focus on body, outside the dialog tree.
  // Capture Escape there too, without invoking the chat's global Escape shortcuts.
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !ui?.dialog.open) return;
    event.preventDefault(); event.stopImmediatePropagation(); closeReview(true);
  }, true);
  // showLogin() hides the app on auth expiry. Clear top-layer content immediately,
  // even if that path cannot call the normal catalog/navigation hooks.
  const shell = document.getElementById('app');
  if (shell) new MutationObserver(() => { if (owner || trigger || ui) syncScope(); }).observe(shell, { attributes: true, attributeFilter: ['class', 'hidden'] });
  void refresh();
})();
