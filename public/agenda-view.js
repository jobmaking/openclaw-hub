/* Reminder agenda view for the Work dialog. Pure DOM, no imports, no fetch. */
'use strict';
(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const TZ = 'Europe/Madrid';
  const DEFAULTS = Object.freeze({ quietStart: '23:00', quietEnd: '08:00', push: false, digest: true });
  const PRIORITY_RANK = { info: 0, normal: 1, important: 2, critical: 3 };
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const priorityOf = item => (item && hasOwn(PRIORITY_RANK, item.priority) ? item.priority : 'normal');
  const STATUS_LABELS = { done: 'Hecho', muted: 'Silenciado', info: 'Aviso' };
  const CHECK_LABELS = { waiting: 'Esperando condición', checking: 'Comprobando…', unknown: 'No se ha podido comprobar', pending: 'Sin respuesta directa en la bandeja de entrada' };
  const WEEKDAYS_SHORT = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
  const TABS = [['today', 'Hoy'], ['upcoming', 'Próximos'], ['calendar', 'Calendario'], ['history', 'Historial'], ['settings', 'Ajustes']];

  /* ---------- Date helpers (always Europe/Madrid, DST aware) ---------- */

  const partsFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const fmtTime = new Intl.DateTimeFormat('es-ES', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const fmtDayMonth = new Intl.DateTimeFormat('es-ES', { timeZone: TZ, day: 'numeric', month: 'short' });
  const fmtDayMonthYear = new Intl.DateTimeFormat('es-ES', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' });
  const fmtDayMonthUtc = new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC', day: 'numeric', month: 'short' });
  const fmtMonthYearUtc = new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC', month: 'long', year: 'numeric' });
  const fmtLongDayUtc = new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
  const fmtLongDayYearUtc = new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const fmtWeekdayShortUtc = new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC', weekday: 'short' });

  const pad2 = value => String(value).padStart(2, '0');

  function madridParts(ms) {
    const out = {};
    for (const part of partsFormatter.formatToParts(new Date(ms))) {
      if (part.type !== 'literal') out[part.type] = part.value;
    }
    return { y: +out.year, m: +out.month, d: +out.day, h: +out.hour, mi: +out.minute, s: +out.second };
  }

  function madridOffsetMinutes(ms) {
    const p = madridParts(ms);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, 0);
    const utc = Math.floor(ms / 60000) * 60000;
    return Math.round((asUtc - utc) / 60000);
  }

  /* Convert a Madrid wall-clock date/time to epoch ms, resolving DST shifts. */
  function madridEpoch(y, m, d, h = 0, mi = 0) {
    const guess = Date.UTC(y, m - 1, d, h, mi);
    const first = guess - madridOffsetMinutes(guess) * 60000;
    return guess - madridOffsetMinutes(first) * 60000;
  }

  const keyOfDate = (y, m, d) => y + '-' + pad2(m) + '-' + pad2(d);
  const dayKey = ms => {
    const p = madridParts(ms);
    return keyOfDate(p.y, p.m, p.d);
  };
  function keyParts(key) {
    const [y, m, d] = String(key).split('-').map(Number);
    return { y, m, d };
  }
  function addDaysKey(key, days) {
    const { y, m, d } = keyParts(key);
    const date = new Date(Date.UTC(y, m - 1, d + days));
    return keyOfDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
  }
  function keyToUtcDate(key) {
    const { y, m, d } = keyParts(key);
    return new Date(Date.UTC(y, m - 1, d));
  }
  /* Monday = 0 ... Sunday = 6 */
  function keyWeekday(key) {
    const { y, m, d } = keyParts(key);
    return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  }
  function keyStart(key) {
    const { y, m, d } = keyParts(key);
    return madridEpoch(y, m, d, 0, 0);
  }

  function whenLabel(ms, now, todayKey) {
    const key = dayKey(ms);
    const time = fmtTime.format(ms);
    if (key === todayKey) return 'Hoy, ' + time;
    if (key === addDaysKey(todayKey, 1)) return 'Mañana, ' + time;
    if (key === addDaysKey(todayKey, -1)) return 'Ayer, ' + time;
    const year = madridParts(ms).y, currentYear = madridParts(now).y;
    const date = year === currentYear ? fmtDayMonth.format(ms) : fmtDayMonthYear.format(ms);
    return date + ', ' + time;
  }

  function longDayLabel(key, now) {
    const { y } = keyParts(key);
    const date = keyToUtcDate(key);
    return y === madridParts(now).y ? fmtLongDayUtc.format(date) : fmtLongDayYearUtc.format(date);
  }

  function deadlineLabel(deadline, now) {
    const p = madridParts(deadline);
    const midnight = p.h === 0 && p.mi === 0;
    const year = p.y, currentYear = madridParts(now).y;
    const date = year === currentYear ? fmtDayMonth.format(deadline) : fmtDayMonthYear.format(deadline);
    const text = midnight ? date : date + ', ' + fmtTime.format(deadline);
    return (deadline < now ? 'Venció ' : 'Vence ') + text;
  }

  function toLocalInput(ms) {
    const p = madridParts(ms);
    return p.y + '-' + pad2(p.m) + '-' + pad2(p.d) + 'T' + pad2(p.h) + ':' + pad2(p.mi);
  }

  function parseLocalInput(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ''));
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5];
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
    return { y, m: mo, d, h, mi };
  }

  /* ---------- Settings helpers ---------- */

  function normTime(value, fallback) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(value == null ? '' : value).trim());
    if (!m) return fallback;
    const h = +m[1], mi = +m[2];
    if (h > 23 || mi > 59) return fallback;
    return pad2(h) + ':' + pad2(mi);
  }

  function parseClock(value) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(value == null ? '' : value).trim());
    if (!m) return null;
    const h = +m[1], mi = +m[2];
    if (h > 23 || mi > 59) return null;
    return h * 60 + mi;
  }

  function quietSummary(settings) {
    const start = parseClock(settings.quietStart);
    const end = parseClock(settings.quietEnd);
    if (start === null || end === null) return 'Indica horas válidas en formato HH:MM.';
    if (start === end) return 'Sin horas de silencio.';
    return 'Silencio de ' + normTime(settings.quietStart, '23:00') + ' a ' + normTime(settings.quietEnd, '08:00') + ' (hora de Madrid).';
  }

  function isQuietNow(settings, now) {
    const start = parseClock(settings.quietStart);
    const end = parseClock(settings.quietEnd);
    if (start === null || end === null || start === end) return null;
    const p = madridParts(now);
    const minutes = p.h * 60 + p.mi;
    return start < end ? (minutes >= start && minutes < end) : (minutes >= start || minutes < end);
  }

  function sameSettings(a, b) {
    return !!a && !!b && a.quietStart === b.quietStart && a.quietEnd === b.quietEnd
      && Boolean(a.push) === Boolean(b.push) && Boolean(a.digest) === Boolean(b.digest);
  }

  function settingsFromProps(settings) {
    const s = settings && typeof settings === 'object' ? settings : {};
    return {
      quietStart: normTime(s.quietStart, DEFAULTS.quietStart),
      quietEnd: normTime(s.quietEnd, DEFAULTS.quietEnd),
      push: s.push === true,
      digest: s.digest !== false,
    };
  }

  /* ---------- Item helpers ---------- */

  const num = value => (typeof value === 'number' && Number.isFinite(value)) ? value : null;
  const statusOf = item => (item && item.status) || 'pending';
  const rankOf = item => PRIORITY_RANK[priorityOf(item)];
  function scheduledOf(item) {
    const at = num(item.at);
    return at !== null ? at : num(item.deadline);
  }
  const isPending = item => statusOf(item) === 'pending';
  /* Pending reminders and unread notices belong to the agenda. */
  const isAgenda = isPending;
  const isHistory = item => ['done', 'muted', 'info'].includes(statusOf(item));

  function bySchedule(a, b) {
    const sa = scheduledOf(a), sb = scheduledOf(b);
    if (sa === null && sb === null) return rankOf(b) - rankOf(a) || String(a.id).localeCompare(String(b.id), 'es');
    if (sa === null) return 1;
    if (sb === null) return -1;
    return sa - sb || rankOf(b) - rankOf(a) || String(a.id).localeCompare(String(b.id), 'es');
  }

  function byClosedDesc(a, b) {
    const ca = num(a.closedAt) ?? num(a.readAt) ?? scheduledOf(a) ?? 0;
    const cb = num(b.closedAt) ?? num(b.readAt) ?? scheduledOf(b) ?? 0;
    return cb - ca || String(a.id).localeCompare(String(b.id), 'es');
  }

  /* ---------- Module state (in memory only, never persisted) ---------- */

  const ui = {
    root: null,
    section: null,
    props: null,
    tab: 'today',
    calMode: 'month',
    calCursor: null,
    selectedDay: null,
    lastTodayKey: null,
    expanded: new Set(),
    editor: null,
    pending: new Set(),
    notice: null,
    settingsDraft: null,
    savedSettings: null,
    inputs: new Map(),
    scrollTop: false,
  };

  /* ---------- DOM helpers (textContent only, no markup injection) ---------- */

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(text, cls, action, focusKey, disabled) {
    const node = el('button', 'ag-btn' + (cls ? ' ' + cls : ''), text);
    node.type = 'button';
    if (action) node.dataset.agAction = action;
    if (focusKey) node.dataset.agFocus = focusKey;
    if (disabled) node.setAttribute('aria-disabled', 'true');
    return node;
  }

  function setSoftDisabled(node, disabled) {
    if (disabled) node.setAttribute('aria-disabled', 'true');
    else node.removeAttribute('aria-disabled');
    return node;
  }

  function tag(text, cls) {
    return el('span', 'ag-tag' + (cls ? ' ' + cls : ''), text);
  }

  function tagRow(item, status, isHist) {
    const tags = [];
    const priority = priorityOf(item);
    if (!isHist) {
      if (priority === 'critical') tags.push(tag('Crítico', 'ag-tag-critical'));
      else if (priority === 'important') tags.push(tag('Importante', 'ag-tag-important'));
    }
    if (status === 'done' || status === 'muted' || status === 'info') tags.push(tag(STATUS_LABELS[status], 'ag-tag-' + status));
    if (!isHist && status === 'pending' && priority === 'info') tags.push(tag('Informativo', 'ag-tag-info'));
    if (item.automatic === true) {
      const auto = tag('Auto', 'ag-tag-auto');
      auto.title = 'Generado automáticamente por un agente';
      tags.push(auto);
    }
    if (item.check != null && hasOwn(CHECK_LABELS, item.check)) tags.push(tag(CHECK_LABELS[item.check], 'ag-tag-check ag-check-' + item.check));
    if (!tags.length) return null;
    const row = el('div', 'ag-tags');
    row.append(...tags);
    return row;
  }

  /* ---------- Small pieces of text ---------- */

  function devicePanel(p) {
    const panel=el('div','ag-set-block ag-device');
    const status=el('p','ag-hint','Comprobando permisos…');
    status.setAttribute('role','status');status.dataset.agFocus='device:status';
    const actions=el('div','ag-set-actions');
    const enable=button('Permitir avisos','ag-btn-primary','device-enable','device:enable',false);
    const preview=button('Probar aviso local','','device-test','device:test',false);
    enable.hidden=preview.hidden=true;
    panel.append(el('h3','ag-set-title','Este dispositivo'),status,actions);
    actions.append(enable,preview);
    const detail=el('p','ag-hint','La prueba se muestra solo aquí. No activa avisos, no crea recordatorios ni comprueba el envío remoto.');
    panel.append(detail);
    let waiting=false;
    async function run(mode){
      if(waiting)return;
      waiting=true;enable.disabled=preview.disabled=true;
      let result;
      try{result=await p.device(mode);}catch{result='failed';}
      if(!panel.isConnected)return;
      const states={
        ready:'Permiso concedido y dispositivo registrado en el HUB.',
        granted:'Permiso concedido. Falta confirmar el registro en el HUB.',
        denied:'Avisos bloqueados. Permítelos en los ajustes del navegador para este sitio.',
        default:'El navegador aún no tiene permiso para mostrar avisos.',
        unsupported:'Este navegador no admite avisos del sistema. El contador del HUB sigue disponible.',
        failed:'No se pudo completar la operación. Revisa la conexión y los permisos del navegador.',
        tested:'Prueba local solicitada al sistema. Si no aparece, revisa los avisos del dispositivo.'
      };
      status.textContent=states[result]||states.failed;
      if(mode!=='test' || result==='denied'){
        enable.hidden=!['default','granted','failed'].includes(result);
        enable.textContent=result==='default'?'Permitir avisos':'Registrar dispositivo';
        preview.hidden=!['ready','granted'].includes(result);
      }
      actions.hidden=enable.hidden && preview.hidden;detail.hidden=preview.hidden;
      enable.disabled=preview.disabled=false;waiting=false;
      if(mode==='enable'&&result==='ready')preview.focus({preventScroll:true});
    }
    enable.addEventListener('click',()=>void run('enable'));
    preview.addEventListener('click',()=>void run('test'));
    queueMicrotask(()=>{if(panel.isConnected)void run('status');});
    return panel;
  }

  function emptyState(title, text) {
    const box = el('div', 'ag-empty');
    box.append(el('strong', null, title), el('span', null, text));
    return box;
  }

  function sectionHeading(text, count) {
    const h = el('h3', 'ag-group');
    h.append(el('span', null, text));
    if (typeof count === 'number') {
      const pill = el('span', 'ag-count', String(count));
      pill.setAttribute('aria-hidden', 'true');
      h.append(pill);
      h.setAttribute('aria-label', text + ': ' + count);
    }
    return h;
  }

  function listOf(items) {
    const list = el('div', 'ag-list');
    list.setAttribute('role', 'list');
    return list;
  }

  /* ---------- Card rendering ---------- */

  function itemKey(id, what) {
    return 'item:' + id + ':' + what;
  }

  function cardFor(item, p, todayKey, opts) {
    const isHist = !!(opts && opts.history);
    const status = statusOf(item);
    const id = String(item.id);
    const priority = priorityOf(item);
    const locked = Boolean(p.busy) || ui.pending.size > 0;
    const expanded = ui.expanded.has(id);

    const card = el('article', 'ag-card');
    card.dataset.agItem = id;
    card.setAttribute('role', 'listitem');
    card.classList.add('ag-priority-' + priority, 'ag-status-' + status);
    const unread = !isHist && status !== 'muted' && status !== 'done' && num(item.readAt) === null;
    if (unread) card.classList.add('is-unread');

    const head = el('div', 'ag-head');
    if (unread) {
      const dot = el('span', 'ag-unread-dot');
      dot.setAttribute('aria-hidden', 'true');
      dot.title = 'Sin leer';
      head.append(dot);
    }
    const titleText = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Recordatorio';
    const title = el('strong', 'ag-title', titleText);
    title.title = titleText;
    head.append(title);
    card.append(head);

    const tags = tagRow(item, status, isHist);
    if (tags) card.append(tags);

    if (typeof item.detail === 'string' && item.detail.trim()) {
      const detailText = item.detail.trim();
      const detail = el('p', 'ag-detail', detailText);
      detail.title = detailText;
      card.append(detail);
    }

    const meta = el('div', 'ag-meta');
    const agentName = String(p.name(item.agent) ?? '');
    if (agentName) {
      const agent = el('span', 'ag-agent', agentName);
      agent.title = agentName;
      if(window.HubMarks)agent.prepend(HubMarks.mark(item.agent));
      meta.append(agent);
    }
    const scheduled = scheduledOf(item);
    let whenText = '';
    let whenCls = 'ag-when';
    if (isHist) {
      const closed = status === 'info' ? (num(item.closedAt) ?? num(item.readAt) ?? scheduled) : (num(item.closedAt) ?? scheduled);
      if (closed !== null) {
        const prefix = status === 'done' ? 'Hecho el ' : status === 'muted' ? 'Silenciado el ' : 'Registrado el ';
        whenText = prefix + whenLabel(closed, p.now, todayKey);
      }
    } else if (scheduled !== null) {
      whenText = whenLabel(scheduled, p.now, todayKey);
      if (status === 'pending' && scheduled < p.now) {
        whenCls += ' ag-when-overdue';
        whenText = 'Aviso · ' + whenText;
      }
    } else {
      whenText = 'Sin fecha';
    }
    if (whenText) meta.append(el('span', whenCls, whenText));
    const deadline = num(item.deadline);
    if (!isHist && deadline !== null && deadline !== scheduled) {
      const deadlineNode = el('span', 'ag-deadline' + (deadline < p.now ? ' ag-deadline-past' : ''), deadlineLabel(deadline, p.now));
      meta.append(deadlineNode);
    }
    if (meta.childNodes.length) card.append(meta);

    const actions = el('div', 'ag-actions');
    const addAction = (label, action, cls, handler, what, extraDisabled) => {
      const node = button(label, cls, action, itemKey(id, what), locked || !!extraDisabled);
      node.addEventListener('click', event => {
        if (node.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return; }
        handler();
      });
      actions.append(node);
      return node;
    };

    if (!isHist && status === 'pending') {
      addAction('Abrir chat', 'open', 'ag-btn-primary', () => requestOpen(item, 'chat'), 'open');
      addAction('Posponer', 'snooze', '', () => openEditor('snooze', item), 'snooze');
      addAction('Hecho', 'done', 'ag-btn-done', () => runItem('done', item, 'No se pudo marcar como hecho. Inténtalo de nuevo.'), 'done');
      const more = addAction(expanded ? 'Menos' : 'Más', 'more', 'ag-btn-more', () => toggleExpanded(id), 'more');
      more.setAttribute('aria-expanded', String(expanded));
    } else if (!isHist && status === 'info') {
      addAction('Abrir chat', 'open', 'ag-btn-primary', () => requestOpen(item, 'chat'), 'open');
      if (num(item.readAt) === null) {
        addAction('Marcar leído', 'read', '', () => runItem('read', item, 'No se pudo marcar como leído.'), 'read');
      }
      const more = addAction(expanded ? 'Menos' : 'Más', 'more', 'ag-btn-more', () => toggleExpanded(id), 'more');
      more.setAttribute('aria-expanded', String(expanded));
    } else if (status === 'muted') {
      addAction('Restaurar', 'restore', 'ag-btn-primary', () => runItem('restore', item, 'No se pudo restaurar el recordatorio.'), 'restore');
    }
    if (actions.childNodes.length) card.append(actions);

    /* Secondary options stay behind "Más". */
    if (!isHist && expanded && (status === 'pending' || status === 'info')) {
      const panel = el('div', 'ag-more-panel');
      const addOption = (label, action, handler, what, extraDisabled, titleText) => {
        const node = button(label, 'ag-btn-option', action, itemKey(id, what), locked || !!extraDisabled);
        if (titleText) node.title = titleText;
        node.addEventListener('click', event => {
          if (node.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return; }
          handler();
        });
        panel.append(node);
      };
      addOption('Delegar al agente', 'delegate', () => requestOpen(item, 'delegate'), 'delegate', false,
        'Abre el chat con un borrador preparado, sin enviar');
      if (status === 'pending') {
        addOption('Silenciar', 'mute', () => {
          ui.expanded.delete(id);
          runItem('mute', item, 'No se pudo silenciar el recordatorio.');
        }, 'mute');
      }
      if (num(item.readAt) === null) {
        addOption('Marcar leído', 'read', () => runItem('read', item, 'No se pudo marcar como leído.'), 'read');
      }
      if (item.check != null) {
        addOption('Comprobar ahora', 'recheck-now', () => runRecheckNow(item), 'recheck-now', item.check === 'checking');
        addOption('Programar comprobación', 'recheck-schedule', () => openEditor('recheck', item), 'recheck-schedule');
      }
      card.append(panel);
    }

    if (ui.editor && String(ui.editor.id) === id) card.append(editorBlock(p));

    return card;
  }

  function editorBlock(p) {
    const editor = ui.editor;
    const locked = Boolean(p.busy) || ui.pending.size > 0;
    const box = el('div', 'ag-editor');
    box.dataset.agEditor = editor.kind;

    const presets = el('div', 'ag-presets');
    for (const preset of editorPresets(editor.kind, p.now)) {
      const node = button(preset.label, 'ag-btn-preset', 'preset', 'editor:preset:' + preset.label, locked);
      node.addEventListener('click', event => {
        if (node.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return; }
        submitEditorAt(preset.at);
      });
      presets.append(node);
    }
    box.append(presets);

    const field = el('label', 'ag-editor-field');
    field.append(el('span', 'ag-editor-label', 'Otra fecha y hora'));
    field.append(editor.input);
    box.append(field);

    const actions = el('div', 'ag-editor-actions');
    const save = button('Guardar', 'ag-btn-primary', 'editor-save', 'editor:save', locked);
    save.addEventListener('click', event => {
      if (save.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return; }
      submitEditor();
    });
    const cancel = button('Cancelar', '', 'editor-cancel', 'editor:cancel', false);
    cancel.addEventListener('click', () => closeEditor());
    actions.append(save, cancel);
    box.append(actions);

    box.append(el('p', 'ag-editor-hint', 'Hora de Madrid (Europe/Madrid)'));
    if (editor.error) {
      const error = el('p', 'ag-editor-error', editor.error);
      error.setAttribute('role', 'alert');
      box.append(error);
    }
    return box;
  }

  function editorPresets(kind, now) {
    const todayKey = dayKey(now);
    const tomorrow = addDaysKey(todayKey, 1);
    const tm = keyParts(tomorrow);
    const list = [
      { label: 'En 1 hora', at: Math.ceil((now + 3600000) / 60000) * 60000 },
      { label: 'Mañana a las 9:00', at: madridEpoch(tm.y, tm.m, tm.d, 9, 0) },
    ];
    if (kind === 'snooze') {
      for (let offset = 1; offset <= 7; offset++) {
        const key = addDaysKey(todayKey, offset);
        if (keyWeekday(key) === 0) {
          const kp = keyParts(key);
          list.push({ label: 'El lunes a las 9:00', at: madridEpoch(kp.y, kp.m, kp.d, 9, 0) });
          break;
        }
      }
    }
    return list;
  }

  /* ---------- Action runners ---------- */

  async function runAction(key, fn, failText, onDone) {
    if (ui.pending.has(key)) return false;
    ui.pending.add(key);
    ui.notice = null;
    paint();
    let ok = false;
    try {
      ok = Boolean(await fn());
    } catch (_) {
      ok = false;
    }
    ui.pending.delete(key);
    if (ok) {
      if (typeof onDone === 'function') onDone();
    } else {
      ui.notice = { kind: 'error', text: failText || 'No se pudo completar la acción. Inténtalo de nuevo.' };
    }
    paint();
    return ok;
  }

  function runItem(action, item, failText, onDone) {
    return runAction(action + ':' + String(item.id), () => ui.props.act(action, item, {}), failText, onDone);
  }

  function runRecheckNow(item) {
    return runAction('recheck:' + String(item.id), () => ui.props.act('recheck', item, { at: Date.now() + 5000 }),
      'No se pudo programar la comprobación.');
  }

  function requestOpen(item, mode) {
    try {
      const result = ui.props.open(item, mode);
      if (result && typeof result.catch === 'function') {
        result.catch(() => {
          ui.notice = { kind: 'error', text: 'No se pudo abrir el chat.' };
          paint();
        });
      }
    } catch (_) {
      ui.notice = { kind: 'error', text: 'No se pudo abrir el chat.' };
      paint();
    }
  }

  function toggleExpanded(id) {
    if (ui.expanded.has(id)) ui.expanded.delete(id);
    else ui.expanded.add(id);
    paint();
  }

  /* ---------- Inline editor (snooze / recheck) ---------- */

  function openEditor(kind, item) {
    const id = String(item.id);
    if (ui.editor && ui.editor.kind === kind && String(ui.editor.id) === id) {
      closeEditor();
      return;
    }
    closeEditor(false);
    const input = el('input', 'ag-datetime');
    input.type = 'datetime-local';
    input.dataset.agFocus = 'editor-input';
    input.dataset.agInput = 'editor';
    input.setAttribute('aria-label', kind === 'snooze' ? 'Fecha y hora para posponer' : 'Fecha y hora de la comprobación');
    input.value = toLocalInput(ui.props.now + 3600000);
    input.addEventListener('input', () => {
      if (ui.editor && ui.editor.input === input) ui.editor.error = null;
    });
    ui.editor = { kind, id, input, error: null };
    paint();
    const focusNode = findFocus('editor-input');
    if (focusNode) {
      try { focusNode.focus({ preventScroll: false }); } catch (_) { focusNode.focus(); }
    }
  }

  function closeEditor(repaint = true) {
    if (ui.editor) {
      if (ui.editor.input && ui.editor.input.parentNode) ui.editor.input.remove();
      ui.editor = null;
    }
    if (repaint) paint();
  }

  function focusEditorAgain() {
    const node = findFocus('editor-input');
    if (node) {
      try { node.focus({ preventScroll: true }); } catch (_) {}
    }
  }

  function submitEditor() {
    const editor = ui.editor;
    if (!editor) return;
    const parsed = parseLocalInput(editor.input ? editor.input.value : '');
    if (!parsed) {
      editor.error = 'Elige una fecha y hora válidas.';
      paint();
      focusEditorAgain();
      return;
    }
    const at = madridEpoch(parsed.y, parsed.m, parsed.d, parsed.h, parsed.mi);
    submitEditorAt(at);
  }

  function submitEditorAt(at) {
    const editor = ui.editor;
    if (!editor) return;
    const now = ui.props.now;
    if (!Number.isFinite(at) || at <= now) {
      editor.error = 'Elige una hora futura.';
      paint();
      focusEditorAgain();
      return;
    }
    const item = ui.props.items.find(it => String(it.id) === String(editor.id));
    if (!item) {
      closeEditor();
      return;
    }
    const kind = editor.kind;
    runAction('editor:' + editor.id + ':' + kind, () => ui.props.act(kind, item, { at }),
      kind === 'snooze' ? 'No se pudo posponer. Inténtalo de nuevo.' : 'No se pudo programar la comprobación.',
      () => { if (ui.editor === editor) closeEditor(false); });
  }

  /* ---------- Tabs ---------- */

  function setTab(key, focusTab) {
    if (!TABS.some(entry => entry[0] === key)) return;
    if (ui.tab !== key) {
      if (ui.tab === 'settings' || key === 'settings') ui.settingsDraft = null;
      ui.tab = key;
      ui.notice = null;
      ui.editor = null;
      ui.scrollTop = true;
      paint();
    }
    if (focusTab) {
      const tabNode = findFocus('tab:' + key);
      if (tabNode) tabNode.focus({ preventScroll: true });
    }
  }

  function onTabKeydown(event) {
    const current = TABS.findIndex(entry => entry[0] === ui.tab);
    let next = null;
    if (event.key === 'ArrowRight') next = (current + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') next = (current - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = TABS.length - 1;
    if (next === null) return;
    event.preventDefault();
    setTab(TABS[next][0], true);
  }

  /* ---------- Today / Upcoming ---------- */

  function buildToday(p, todayKey) {
    const openItems = p.items.filter(isAgenda);
    const overdue = openItems.filter(item => {
      const at = scheduledOf(item);
      return isPending(item) && !['waiting','checking'].includes(item.check) && at !== null && at <= p.now;
    }).sort(bySchedule);
    const today = openItems.filter(item => {
      const at = scheduledOf(item);
      if (at === null) return false;
      if (isPending(item)) return (at > p.now && dayKey(at) === todayKey) || (at<=p.now && ['waiting','checking'].includes(item.check));
      return dayKey(at) === todayKey;
    }).sort(bySchedule);
    const staleNotices = openItems.filter(item => {
      const at = scheduledOf(item);
      return !isPending(item) && at !== null && dayKey(at) < todayKey;
    }).sort(bySchedule);
    const undated = openItems.filter(item => scheduledOf(item) === null).sort(bySchedule);

    const body = el('div', 'ag-pane');
    body.append(el('p', 'ag-today-date', longDayLabel(todayKey, p.now)));

    let any = false;
    if (overdue.length) {
      any = true;
      body.append(sectionHeading('Por atender', overdue.length));
      const list = listOf();
      for (const item of overdue) list.append(cardFor(item, p, todayKey, {}));
      body.append(list);
    }
    if (today.length) {
      any = true;
      body.append(sectionHeading('Más tarde', today.length));
      const list = listOf();
      for (const item of today) list.append(cardFor(item, p, todayKey, {}));
      body.append(list);
    }
    if (staleNotices.length) {
      any = true;
      body.append(sectionHeading('Avisos anteriores', staleNotices.length));
      const list = listOf();
      for (const item of staleNotices) list.append(cardFor(item, p, todayKey, {}));
      body.append(list);
    }
    if (undated.length) {
      any = true;
      body.append(sectionHeading('Sin fecha', undated.length));
      const list = listOf();
      for (const item of undated) list.append(cardFor(item, p, todayKey, {}));
      body.append(list);
    }
    if (!any) body.append(emptyState('Nada para hoy', 'No tienes recordatorios pendientes. Los avisos nuevos de tus agentes aparecerán aquí.'));
    return body;
  }

  function buildUpcoming(p, todayKey) {
    const agenda = p.items.filter(isAgenda);
    const future = agenda.filter(item => {
      const at = scheduledOf(item);
      return at !== null && dayKey(at) > todayKey;
    }).sort(bySchedule);
    const undated = agenda.filter(item => scheduledOf(item) === null).sort(bySchedule);

    const body = el('div', 'ag-pane');
    let any = false;
    const groups = new Map();
    for (const item of future) {
      const key = dayKey(scheduledOf(item));
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    for (const [key, items] of groups) {
      any = true;
      let prefix = longDayLabel(key, p.now);
      if (key === addDaysKey(todayKey, 1)) prefix = 'Mañana · ' + prefix;
      else if (key === addDaysKey(todayKey, 2)) prefix = 'Pasado mañana · ' + prefix;
      body.append(sectionHeading(prefix, items.length));
      const list = listOf();
      for (const item of items) list.append(cardFor(item, p, todayKey, {}));
      body.append(list);
    }
    if (undated.length) {
      any = true;
      body.append(sectionHeading('Sin fecha', undated.length));
      const list = listOf();
      for (const item of undated) list.append(cardFor(item, p, todayKey, {}));
      body.append(list);
    }
    if (!any) body.append(emptyState('Nada próximo', 'Los recordatorios futuros aparecerán aquí.'));
    return body;
  }

  /* ---------- Calendar ---------- */

  function calendarCounts(p) {
    const counts = new Map();
    for (const item of p.items) {
      if (!isPending(item)) continue;
      const at = scheduledOf(item);
      if (at === null) continue;
      const key = dayKey(at);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }

  function dayButton(key, counts, p, opts) {
    const selected = ui.selectedDay === key;
    const todayKey = dayKey(p.now);
    const count = counts.get(key) || 0;
    const { d } = keyParts(key);
    const node = el('button', 'ag-day');
    node.type = 'button';
    node.dataset.agDay = key;
    node.dataset.agFocus = 'cal:' + key;
    node.setAttribute('aria-pressed', String(selected));
    const label = longDayLabel(key, p.now) + ', ' + (count ? count + (count === 1 ? ' recordatorio' : ' recordatorios') : 'sin recordatorios');
    node.setAttribute('aria-label', label);
    if (key === todayKey) node.classList.add('is-today');
    if (selected) node.classList.add('is-selected');
    if (opts && opts.week) {
      node.append(el('span', 'ag-day-wd', fmtWeekdayShortUtc.format(keyToUtcDate(key))));
    }
    node.append(el('span', 'ag-day-num', String(d)));
    if (count) {
      const badge = el('span', 'ag-day-count', String(count));
      badge.setAttribute('aria-hidden', 'true');
      node.append(badge);
    }
    node.addEventListener('click', () => {
      ui.selectedDay = key;
      if (ui.calMode === 'month') ui.calCursor = key;
      else ui.calCursor = addDaysKey(key, -keyWeekday(key));
      ui.editor = null;
      ui.notice = null;
      paint();
    });
    return node;
  }

  function calendarNav(delta) {
    if (!ui.props) return;
    if (ui.calMode === 'month') {
      const anchor = keyParts(ui.selectedDay || ui.calCursor || dayKey(ui.props.now));
      const date = new Date(Date.UTC(anchor.y, anchor.m - 1 + delta, 1));
      const ty = date.getUTCFullYear(), tm = date.getUTCMonth() + 1;
      const todayKey = dayKey(ui.props.now);
      const todayParts = keyParts(todayKey);
      ui.selectedDay = (todayParts.y === ty && todayParts.m === tm) ? todayKey : keyOfDate(ty, tm, 1);
      ui.calCursor = keyOfDate(ty, tm, 1);
    } else {
      const base = ui.selectedDay || dayKey(ui.props.now);
      const next = addDaysKey(base, 7 * delta);
      ui.selectedDay = next;
      ui.calCursor = addDaysKey(next, -keyWeekday(next));
    }
    ui.editor = null;
    paint();
  }

  function buildCalendar(p, todayKey) {
    const counts = calendarCounts(p);
    const selected = ui.selectedDay || todayKey;
    const body = el('div', 'ag-pane');

    const bar = el('div', 'ag-cal-bar');
    const prev = button('‹', 'ag-cal-arrow', 'cal-prev', 'cal:prev', false);
    prev.setAttribute('aria-label', ui.calMode === 'month' ? 'Mes anterior' : 'Semana anterior');
    prev.addEventListener('click', () => calendarNav(-1));
    const next = button('›', 'ag-cal-arrow', 'cal-next', 'cal:next', false);
    next.setAttribute('aria-label', ui.calMode === 'month' ? 'Mes siguiente' : 'Semana siguiente');
    next.addEventListener('click', () => calendarNav(1));
    const titleText = ui.calMode === 'month'
      ? fmtMonthYearUtc.format(keyToUtcDate(selected))
      : (() => {
        const start = addDaysKey(selected, -keyWeekday(selected));
        const end = addDaysKey(start, 6);
        const range = fmtDayMonthUtc.format(keyToUtcDate(start)) + ' – ' + fmtDayMonthUtc.format(keyToUtcDate(end));
        return range + ' ' + keyParts(end).y;
      })();
    const title = el('h3', 'ag-cal-title', titleText);
    bar.append(prev, title, next);
    body.append(bar);

    const tools = el('div', 'ag-cal-tools');
    const seg = el('div', 'ag-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Vista del calendario');
    for (const [mode, label] of [['month', 'Mes'], ['week', 'Semana']]) {
      const modeBtn = el('button', 'ag-seg-btn', label);
      modeBtn.type = 'button';
      modeBtn.dataset.agFocus = 'cal:mode:' + mode;
      modeBtn.setAttribute('aria-pressed', String(ui.calMode === mode));
      modeBtn.addEventListener('click', () => {
        if (ui.calMode === mode) return;
        ui.calMode = mode;
        const base = ui.selectedDay || dayKey(p.now);
        ui.calCursor = mode === 'week' ? addDaysKey(base, -keyWeekday(base)) : base;
        ui.editor = null;
        paint();
      });
      seg.append(modeBtn);
    }
    const todayBtn = button('Hoy', 'ag-btn-today', 'cal-today', 'cal:today', false);
    todayBtn.addEventListener('click', () => {
      const key = dayKey(ui.props.now);
      ui.calCursor = key;
      ui.selectedDay = key;
      ui.editor = null;
      paint();
    });
    tools.append(seg, todayBtn);
    body.append(tools);

    if (ui.calMode === 'month') {
      const weekdays = el('div', 'ag-weekdays');
      weekdays.setAttribute('aria-hidden', 'true');
      for (const letter of WEEKDAYS_SHORT) weekdays.append(el('span', null, letter));
      body.append(weekdays);

      const grid = el('div', 'ag-month');
      const { y, m } = keyParts(selected);
      const firstKey = keyOfDate(y, m, 1);
      const lead = keyWeekday(firstKey);
      const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
      for (let i = 0; i < lead; i++) {
        const blank = el('span', 'ag-day-blank');
        blank.setAttribute('aria-hidden', 'true');
        grid.append(blank);
      }
      for (let d = 1; d <= daysInMonth; d++) grid.append(dayButton(keyOfDate(y, m, d), counts, p, {}));
      body.append(grid);
    } else {
      const start = addDaysKey(selected, -keyWeekday(selected));
      const grid = el('div', 'ag-month ag-week');
      for (let i = 0; i < 7; i++) grid.append(dayButton(addDaysKey(start, i), counts, p, { week: true }));
      body.append(grid);
    }

    const selDate = keyToUtcDate(selected);
    const selHeading = el('div', 'ag-cal-day-head');
    selHeading.append(el('h3', 'ag-cal-day-title', longDayLabel(selected, p.now)));
    const selItems = p.items.filter(item => isPending(item) && scheduledOf(item) !== null
      && dayKey(scheduledOf(item)) === selected).sort(bySchedule);
    selHeading.append(el('span', 'ag-cal-day-count', selItems.length === 1 ? '1 recordatorio' : selItems.length + ' recordatorios'));
    body.append(selHeading);
    if (selItems.length) {
      const list = listOf();
      for (const item of selItems) list.append(cardFor(item, p, todayKey, {}));
      body.append(list);
    } else {
      body.append(emptyState('Sin recordatorios', 'No hay recordatorios pendientes para ' + fmtLongDayUtc.format(selDate) + '.'));
    }
    return body;
  }

  /* ---------- History ---------- */

  function buildHistory(p, todayKey) {
    const body = el('div', 'ag-pane');
    const items = p.items.filter(isHistory).sort(byClosedDesc);
    if (!items.length) {
      body.append(emptyState('Sin historial', 'Aquí aparecerán los recordatorios hechos, silenciados o leídos.'));
      return body;
    }
    const list = listOf();
    for (const item of items) list.append(cardFor(item, p, todayKey, { history: true }));
    body.append(list);
    return body;
  }

  /* ---------- Settings ---------- */

  function effectiveSettings() {
    const props = ui.props.settings;
    if (ui.settingsDraft) return ui.settingsDraft;
    if (ui.savedSettings) {
      if (sameSettings(ui.savedSettings, props)) {
        ui.savedSettings = null;
        return props;
      }
      return ui.savedSettings;
    }
    return props;
  }

  function setDraft(patch) {
    const base = effectiveSettings();
    const next = { quietStart: base.quietStart, quietEnd: base.quietEnd, push: !!base.push, digest: !!base.digest, ...patch };
    ui.settingsDraft = sameSettings(next, ui.props.settings) ? null : next;
    return next;
  }

  function cachedInput(key, type) {
    let node = ui.inputs.get(key);
    if (!node) {
      node = el('input');
      node.type = type;
      node.dataset.agInput = key;
      if (type === 'time') {
        node.dataset.agFocus = key;
        node.addEventListener('input', onSettingsInput);
        node.addEventListener('change', onSettingsInput);
      }
      ui.inputs.set(key, node);
    }
    return node;
  }

  function onSettingsInput(event) {
    const node = event.currentTarget;
    const key = node.dataset.agInput;
    if (key === 'settings:quietStart') setDraft({ quietStart: node.value });
    else if (key === 'settings:quietEnd') setDraft({ quietEnd: node.value });
    refreshSettingsStatus();
  }

  function settingsDraftWithNormalizedTimes() {
    const draft = ui.settingsDraft;
    if (!draft) return null;
    const quietStart = parseClock(draft.quietStart), quietEnd = parseClock(draft.quietEnd);
    if (quietStart === null || quietEnd === null) return { invalid: true };
    return {
      invalid: false,
      settings: {
        quietStart: normTime(draft.quietStart, DEFAULTS.quietStart),
        quietEnd: normTime(draft.quietEnd, DEFAULTS.quietEnd),
        push: !!draft.push,
        digest: !!draft.digest,
      },
    };
  }

  function refreshSettingsStatus() {
    const node = findFocus('settings:status');
    if (!node || !ui.props) return;
    const draft = settingsDraftWithNormalizedTimes();
    let text;
    if (draft && draft.invalid) text = 'Indica horas válidas en formato HH:MM.';
    else {
      const settings = draft ? draft.settings : effectiveSettings();
      text = quietSummary(settings);
      const quiet = isQuietNow(settings, ui.props.now);
      if (quiet === true) text += ' Ahora: en silencio.';
      else if (quiet === false) text += ' Ahora: fuera del silencio.';
    }
    node.textContent = text;
    const save = findFocus('settings:save');
    if (save) {
      if (ui.settingsDraft) save.removeAttribute('aria-disabled');
      else save.setAttribute('aria-disabled', 'true');
    }
    const discard = findFocus('settings:discard');
    if (discard) {
      if (ui.settingsDraft) discard.removeAttribute('aria-disabled');
      else discard.setAttribute('aria-disabled', 'true');
    }
  }

  function buildSettings(p) {
    const eff = effectiveSettings();
    const locked = Boolean(p.busy) || ui.pending.size > 0;
    const body = el('div', 'ag-pane ag-set');

    const quietBlock = el('div', 'ag-set-block');
    quietBlock.append(el('h3', 'ag-set-title', 'Horas de silencio'));
    quietBlock.append(el('p', 'ag-hint', 'No se muestran avisos en este tramo. El contador sigue visible. Hora de Madrid.'));
    const times = el('div', 'ag-times');

    const startField = el('label', 'ag-field');
    startField.append(el('span', 'ag-field-label', 'Inicio'));
    const startInput = cachedInput('settings:quietStart', 'time');
    startInput.setAttribute('aria-label', 'Hora de inicio del silencio');
    const startValue = ui.settingsDraft ? ui.settingsDraft.quietStart : eff.quietStart;
    if (document.activeElement !== startInput && startInput.value !== startValue) startInput.value = startValue;
    startField.append(startInput);

    const endField = el('label', 'ag-field');
    endField.append(el('span', 'ag-field-label', 'Fin'));
    const endInput = cachedInput('settings:quietEnd', 'time');
    endInput.setAttribute('aria-label', 'Hora de fin del silencio');
    const endValue = ui.settingsDraft ? ui.settingsDraft.quietEnd : eff.quietEnd;
    if (document.activeElement !== endInput && endInput.value !== endValue) endInput.value = endValue;
    endField.append(endInput);

    times.append(startField, endField);
    quietBlock.append(times);
    const status = el('p', 'ag-hint ag-quiet-status');
    status.dataset.agFocus = 'settings:status';
    status.id = 'ag-quiet-status';
    const draftInfo = settingsDraftWithNormalizedTimes();
    let statusText;
    if (draftInfo && draftInfo.invalid) statusText = 'Indica horas válidas en formato HH:MM.';
    else {
      const settings = draftInfo ? draftInfo.settings : eff;
      statusText = quietSummary(settings);
      const quiet = isQuietNow(settings, p.now);
      if (quiet === true) statusText += ' Ahora: en silencio.';
      else if (quiet === false) statusText += ' Ahora: fuera del silencio.';
    }
    status.textContent = statusText;
    quietBlock.append(status);
    body.append(devicePanel(p));

    const notifyBlock = el('div', 'ag-set-block');
    notifyBlock.append(el('h3', 'ag-set-title', 'Mi cuenta'));

    const pushRow = el('label', 'ag-check');
    const pushInput = el('input');
    pushInput.type = 'checkbox';
    pushInput.dataset.agFocus = 'settings:push';
    pushInput.checked = !!eff.push;
    pushInput.disabled = locked;
    pushInput.addEventListener('change', () => { setDraft({push:pushInput.checked});refreshSettingsStatus(); });
    const pushCopy = el('span', 'ag-check-copy');
    pushCopy.append(el('strong', null, 'Avisos de recordatorios'));
    pushCopy.append(el('span','ag-hint','En los dispositivos registrados de tu cuenta. El contador funciona aunque los desactives.'));
    pushRow.append(pushInput, pushCopy);
    notifyBlock.append(pushRow);

    const digestRow = el('label', 'ag-check');
    const digestInput = el('input');
    digestInput.type = 'checkbox';
    digestInput.dataset.agFocus = 'settings:digest';
    digestInput.checked = !!eff.digest;
    digestInput.disabled = locked;
    digestInput.addEventListener('change', () => {
      setDraft({ digest: digestInput.checked });
      paint();
    });
    const digestCopy = el('span', 'ag-check-copy');
    digestCopy.append(el('strong', null, 'Resumen diario'));
    digestCopy.append(el('span', 'ag-hint', 'Un resumen al abrir el HUB si hay asuntos para hoy.'));
    digestRow.append(digestInput, digestCopy);
    notifyBlock.append(digestRow);
    body.append(notifyBlock,quietBlock);

    const actions = el('div', 'ag-set-actions');
    const save = button('Guardar ajustes', 'ag-btn-primary', 'settings-save', 'settings:save', locked || !ui.settingsDraft);
    save.addEventListener('click', event => {
      if (save.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return; }
      saveSettings();
    });
    const discard = button('Descartar', '', 'settings-discard', 'settings:discard', locked || !ui.settingsDraft);
    discard.addEventListener('click', () => {
      if (discard.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return; }
      ui.settingsDraft = null;
      ui.notice = null;
      paint();
    });
    actions.append(save, discard);
    body.append(actions);
    body.append(el('p', 'ag-hint', 'Los recordatorios los crean tus agentes; aquí ajustas cómo se avisan.'));
    return body;
  }

  function saveSettings() {
    const draft = settingsDraftWithNormalizedTimes();
    if (!draft || draft.invalid) {
      ui.notice = { kind: 'error', text: 'Indica horas válidas en formato HH:MM.' };
      paint();
      return;
    }
    const settings = draft.settings;
    runAction('settings', () => ui.props.act('settings', null, { settings: { ...settings } }),
      'No se pudieron guardar los ajustes. Inténtalo de nuevo.',
      () => {
        ui.notice = {kind:'info',text:'Ajustes guardados.'};
        ui.savedSettings = { ...settings };
        ui.settingsDraft = null;
      });
  }

  /* ---------- Paint ---------- */

  function normalizeProps(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const items = Array.isArray(r.items)
      ? r.items.filter(item => item && typeof item === 'object' && item.id !== undefined && item.id !== null)
      : [];
    return {
      items,
      settings: settingsFromProps(r.settings),
      now: typeof r.now === 'number' && Number.isFinite(r.now) ? r.now : Date.now(),
      name: typeof r.name === 'function' ? r.name : id => String(id == null ? '' : id),
      act: typeof r.act === 'function' ? r.act : () => Promise.resolve(false),
      device: typeof r.device === 'function' ? r.device : async ()=>'unsupported',
      open: typeof r.open === 'function' ? r.open : () => {},
      busy: Boolean(r.busy),
      error: typeof r.error === 'string' ? r.error : '',
    };
  }

  function ensureSection(root) {
    /* Tolerate a caller that already owns an .ag-view section as its root. */
    if (root.dataset && root.dataset.agView === '1') {
      ui.section = root;
      ui.root = root;
      return root;
    }
    if (!ui.section) {
      const section = el('section', 'ag-view');
      section.setAttribute('aria-label', 'Recordatorios');
      section.dataset.agView = '1';
      ui.section = section;
    }
    ui.root = root;
    if (ui.section.parentNode !== root) root.appendChild(ui.section);
    return ui.section;
  }

  function findFocus(key) {
    if (!ui.section || !key) return null;
    const nodes = ui.section.querySelectorAll('[data-ag-focus]');
    for (const node of nodes) {
      if (node.dataset.agFocus === key) return node;
    }
    return null;
  }

  function scroller() {
    if (!ui.root) return null;
    return typeof ui.root.closest === 'function' ? (ui.root.closest('.work-panel') || ui.root) : ui.root;
  }

  function buildTabs() {
    const tabs = el('div', 'ag-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Secciones de Recordatorios');
    for (const [key, label] of TABS) {
      const node = el('button', 'ag-tab', label);
      node.type = 'button';
      node.id = 'ag-tab-' + key;
      node.dataset.agTab = key;
      node.dataset.agFocus = 'tab:' + key;
      node.setAttribute('role', 'tab');
      node.setAttribute('aria-controls', 'ag-panel');
      node.setAttribute('aria-selected', String(ui.tab === key));
      node.tabIndex = ui.tab === key ? 0 : -1;
      node.addEventListener('click', () => setTab(key, false));
      node.addEventListener('keydown', onTabKeydown);
      tabs.append(node);
    }
    return tabs;
  }

  function paint() {
    const section = ui.section;
    const p = ui.props;
    if (!section || !p) return;

    /* Preserve focus and text selection across refreshes. */
    const active = document.activeElement;
    let focusKey = null, selStart = null, selEnd = null;
    if (active && active !== section && section.contains(active)) {
      focusKey = active.dataset ? active.dataset.agFocus || null : null;
      try {
        if (typeof active.selectionStart === 'number') {
          selStart = active.selectionStart;
          selEnd = active.selectionEnd;
        }
      } catch (_) { /* input types without selection */ }
    }

    const items = p.items;
    const ids = new Set(items.map(item => String(item.id)));
    for (const id of [...ui.expanded]) if (!ids.has(id)) ui.expanded.delete(id);

    if (ui.editor) {
      const activeItem = items.find(item => String(item.id) === String(ui.editor.id));
      const invalid = !activeItem || statusOf(activeItem) !== 'pending'
        || (ui.editor.kind === 'recheck' && activeItem.check == null)
        || ui.tab === 'history' || ui.tab === 'settings';
      if (invalid) {
        if (ui.editor.input && ui.editor.input.parentNode) ui.editor.input.remove();
        ui.editor = null;
      }
    }

    const todayKey = dayKey(p.now);
    if (ui.lastTodayKey && ui.lastTodayKey !== todayKey) {
      if (!ui.selectedDay || ui.selectedDay === ui.lastTodayKey) ui.selectedDay = todayKey;
      if (!ui.calCursor || ui.calCursor === ui.lastTodayKey) ui.calCursor = todayKey;
    }
    ui.lastTodayKey = todayKey;
    if (!ui.calCursor) ui.calCursor = todayKey;
    if (!ui.selectedDay) ui.selectedDay = todayKey;

    const tabs = buildTabs();
    const nodes = [tabs];

    if (ui.notice) {
      const alert = el('p', 'ag-alert', ui.notice.text);
      alert.setAttribute('role', 'alert');
      nodes.push(alert);
    } else if (p.error) {
      const alert = el('p', 'ag-alert', p.error);
      alert.setAttribute('role', 'alert');
      nodes.push(alert);
    }
    if (p.busy) {
      const busy = el('p', 'ag-updating', 'Actualizando…');
      busy.setAttribute('role', 'status');
      nodes.push(busy);
    }

    const panel = el('div', 'ag-panel');
    panel.id = 'ag-panel';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'ag-tab-' + ui.tab);
    let body;
    if (ui.tab === 'today') body = buildToday(p, todayKey);
    else if (ui.tab === 'upcoming') body = buildUpcoming(p, todayKey);
    else if (ui.tab === 'calendar') body = buildCalendar(p, todayKey);
    else if (ui.tab === 'history') body = buildHistory(p, todayKey);
    else body = buildSettings(p);
    panel.append(body);
    nodes.push(panel);

    section.replaceChildren(...nodes);

    if (ui.scrollTop) {
      const sc = scroller();
      if (sc && typeof sc.scrollTop === 'number') sc.scrollTop = 0;
      ui.scrollTop = false;
    }
    if (focusKey) {
      const target = findFocus(focusKey);
      if (target && typeof target.focus === 'function') {
        try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
        if (selStart !== null && typeof selStart === 'number') {
          try { target.setSelectionRange(selStart, selEnd); } catch (_) { /* ignored */ }
        }
      }
    }
  }

  /* ---------- Public API ---------- */

  function render(root, props) {
    if (!root || typeof root.appendChild !== 'function') return;
    if(!ui.props && props.initial==='settings')ui.tab='settings';
    ensureSection(root);
    ui.props = normalizeProps(props);
    paint();
  }

  function reset() {
    if (ui.section && ui.section.parentNode) ui.section.parentNode.removeChild(ui.section);
    ui.root = null;
    ui.section = null;
    ui.props = null;
    ui.tab = 'today';
    ui.calMode = 'month';
    ui.calCursor = null;
    ui.selectedDay = null;
    ui.lastTodayKey = null;
    ui.expanded = new Set();
    ui.editor = null;
    ui.pending = new Set();
    ui.notice = null;
    ui.settingsDraft = null;
    ui.savedSettings = null;
    ui.inputs = new Map();
    ui.scrollTop = false;
  }

  window.HubAgendaView = Object.freeze({ render, reset, editing:()=>Boolean(ui.settingsDraft || ui.editor || ui.pending.size) });
})();
