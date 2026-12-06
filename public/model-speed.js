(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const num = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 });
  const seconds = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 });
  const date = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const modelId = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/.test(v);
  const metric = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const rowsFrom = value => Array.isArray(value) ? value.slice(0, 8).filter(v => v && modelId(v.provider) && modelId(v.model) &&
    Number.isSafeInteger(v.outputTokens) && v.outputTokens > 0 && metric(v.durationMs) && v.durationMs >= 10 &&
    (v.firstTextMs === null || metric(v.firstTextMs) && v.firstTextMs <= v.durationMs) && metric(v.median) && v.median > 0 &&
    Number.isSafeInteger(v.count) && v.count > 0 && v.count <= 8 && metric(v.at) && v.at <= Date.now() + 60000) : [];
  const rate = value => '≈ ' + (value < 0.1 ? '<0,1' : num.format(value)) + ' tok/s';
  const scope = c => c?.enabled && c.user && c.agent && c.key ? JSON.stringify([c.user, c.agent, c.key]) : null;
  let api, active = null, request = null, again = false, rows = [], state = 'idle';
  const pace = new window.HubStreamPace();
  let lastStream = null, liveExpiry;
  const same = event => { const ctx = api?.context(); return active && ctx?.agent === event.agentId && ctx?.key === event.sessionKey && active === scope(ctx); };
  function renderLive() {
    const badge = $('model-speed-live'), value = pace.live();
    const next = value === null ? '' : rate(value) + ' · en directo';
    if (badge.textContent !== next) badge.textContent = next;
    badge.hidden = !next || !active;
    $('model-speed-stream').textContent = lastStream?.value != null ? 'Último texto recibido: ' + rate(lastStream.value) + ' (estimación).' : lastStream ? 'La última respuesta llegó sin suficientes fragmentos para medir su ritmo.' : '';
  }
  function el(tag, label, cls) {
    const node = document.createElement(tag); node.textContent = label;
    if (cls) node.className = cls;
    return node;
  }
  function render() {
    const button = $('btn-model-speed'), label = $('model-speed-inline'), latest = rows[0];
    button.hidden = !active || state === 'denied';
    const status = state === 'waiting' && !latest ? 'Consultando…' : state === 'error' ? 'No disponible' : lastStream?.value != null ? rate(lastStream.value) + ' · texto' : lastStream ? 'Sin flujo medible' : 'En la próxima respuesta';
    const recent = latest && (!lastStream || latest.runId === lastStream.runId);
    const text = recent ? rate(latest.outputTokens * 1000 / latest.durationMs) : status;
    renderLive();
    label.textContent = text;
    button.setAttribute('aria-label', 'Velocidad del modelo: ' + text);
    button.title = recent ? 'Última respuesta medida · ' + latest.provider + '/' + latest.model : 'Ver velocidad de las respuestas';
    $('model-speed-status').textContent = latest ? 'Mediciones recientes de este chat.' : state === 'waiting' ? 'Consultando mediciones…' :
      state === 'error' ? 'No se pudo consultar la velocidad. Puedes volver a abrir este panel.' :
        'Aún no hay un recuento final verificable para este chat. La lectura en directo se muestra mientras llega el texto.';
    const items = rows.map(row => {
      const item = el('li', '', 'model-speed-item');
      const header = el('div', '', 'model-speed-item-top');
      header.append(el('strong', row.provider + '/' + row.model, 'model-speed-name'), el('strong', rate(row.outputTokens * 1000 / row.durationMs), 'model-speed-rate'));
      const stats = el('dl', '', 'model-speed-stats');
      for (const [key, val] of [
        ['Última respuesta', num.format(row.outputTokens) + ' tokens · ' + seconds.format(row.durationMs / 1000) + ' s'],
        ['Hasta el primer texto', row.firstTextMs === null ? 'Sin dato' : seconds.format(row.firstTextMs / 1000) + ' s'],
        ['Mediana · ' + row.count + (row.count === 1 ? ' respuesta' : ' respuestas'), rate(row.median)],
        ['Medido', date.format(row.at)]
      ]) stats.append(el('dt', key), el('dd', val));
      item.append(header, stats); return item;
    });
    $('model-speed-results').replaceChildren(...items);
  }
  function reset() {
    active = null; pace.clear(); clearTimeout(liveExpiry); lastStream = null; request?.abort(); request = null; again = false; rows = []; state = 'idle';
    if ($('model-speed-dialog').open) $('model-speed-dialog').close();
    render();
  }
  async function refresh() {
    const ctx = api.context(), id = scope(ctx);
    if (!active || id !== active) return;
    if (request) { again = true; return; }
    const mine = new AbortController(); request = mine;
    state = 'waiting'; render();
    const timer = setTimeout(() => mine.abort(), 9000);
    const current = () => mine === request && id === active && id === scope(api.context());
    try {
      const result = await api.fetch('/api/model-speed?' + new URLSearchParams({ agent: ctx.agent, key: ctx.key }), { signal: mine.signal });
      if (!current()) return;
      if ([401,403,404].includes(result.status)) { state = 'denied'; rows = []; pace.clear(); lastStream = null; $('model-speed-dialog').close(); return; }
      if (!result.ok) throw Error('unavailable');
      const payload = await result.json();
      if (!current()) return;
      if (payload?.agentId !== ctx.agent || payload.key !== ctx.key || !Array.isArray(payload.rows)) throw Error('scope');
      rows = rowsFrom(payload.rows); state = 'ready';
    } catch { if (current()) { rows = []; state = 'error'; } }
    finally {
      clearTimeout(timer);
      if (current()) {
        request = null; render();
        if (again) { again = false; refresh(); }
      }
    }
  }
  function sync() {
    if (!api) return;
    const id = scope(api.context());
    if (id === active) return;
    // Never let a delayed response for another conversation replace these metrics.
    reset(); active = id; render();
    if (active) refresh();
  }
  window.HubModelSpeed = {
    reset, sync,
    delta(event, added, rewrite) {
      if (!same(event) || state === 'denied' || document.hidden) return;
      pace.push(event.runId, added, rewrite);
      renderLive();
      clearTimeout(liveExpiry);
      liveExpiry = setTimeout(renderLive, 4050);
    },
    pause(event) { if (same(event)) { pace.boundary(event.runId); renderLive(); } },
    terminal(event) {
      if (!same(event)) return;
      const result = pace.finish(event.runId);
      if (event.type === 'final' && event.text?.trim()) lastStream = { runId: event.runId, value: result };
      clearTimeout(liveExpiry); render();
    },
    disconnected() { pace.clear(); clearTimeout(liveExpiry); renderLive(); },
    reconnect() { if (active) refresh(); },
    changed(event) { const ctx = api?.context(); if (ctx?.agent === event.agentId && ctx?.key === event.sessionKey) refresh(); },
    init(options) {
      api = options;
      const dialog = $('model-speed-dialog'), button = $('btn-model-speed');
      button.addEventListener('click', () => { if (!active || button.hidden || dialog.open) return; dialog.showModal(); if (!request) refresh(); });
      $('model-speed-close').addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => { if (!dialog.open && !button.hidden && button.getClientRects().length) button.focus({preventScroll:true}); });
      window.addEventListener('pagehide', reset);
      document.addEventListener('visibilitychange', () => { if (document.hidden) window.HubModelSpeed.disconnected(); });
      window.addEventListener('pageshow', event => { if (event.persisted) sync(); });
      sync();
    }
  };
})();
