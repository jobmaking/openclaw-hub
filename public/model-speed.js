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
  const pace = new window.HubStreamPace(), thought = new window.HubStreamPace();
  let thoughtSeq = null, streamRun = null;
  let lastStream = null, turn = null, liveExpiry;
  const same = event => { const ctx = api?.context(); return active && ctx?.agent === event.agentId && ctx?.key === event.sessionKey && active === scope(ctx); };
  function begin(runId) {
    if (streamRun === runId) return;
    pace.clear(); thought.clear(); thoughtSeq = null; streamRun = runId;
  }
  function renderLive() {
    const badge = $('model-speed-live'), value = pace.live(), reasoning = value === null ? thought.live() : null;
    const next = value !== null ? rate(value) + ' · en directo' : reasoning !== null ? rate(reasoning) + ' · razonando' : '';
    if (badge.textContent !== next) badge.textContent = next;
    badge.hidden = !next || !active;
    $('model-speed-stream').textContent = lastStream?.value != null ? 'Última lectura de '+ lastStream.kind + ': ' + rate(lastStream.value) + ' (estimación).' : lastStream ? 'La última respuesta llegó sin suficientes fragmentos para medir su ritmo.' : '';
  }
  function el(tag, label, cls) {
    const node = document.createElement(tag); node.textContent = label;
    if (cls) node.className = cls;
    return node;
  }
  function render() {
    const button = $('btn-model-speed'), latest = rows[0];
    // The header access only exists when this chat has something real to show:
    // a final per-model measurement, a completed turn average, or a numerical
    // stream estimate at the end of a response. An empty or denied endpoint
    // must never leave a "Velocidad" button with nothing behind it, and live
    // rates belong only above the composer.
    const measured = rows.length > 0 || Boolean(turn) || (metric(lastStream?.value) && lastStream.value > 0);
    if (button) button.hidden = !active || state === 'denied' || !measured;
    renderLive();
    $('model-speed-status').textContent = latest ? 'Mediciones recientes de este chat.' : state === 'waiting' ? 'Consultando mediciones…' :
      state === 'error' ? 'No se pudo consultar la velocidad. Puedes volver a abrir este panel.' :
        'Aún no hay un recuento final verificable para este chat. La lectura en directo se muestra mientras llega el texto.';
    $('model-speed-turn').textContent = turn ? 'Media del último turno: ' + rate(turn.outputTokens * 1000 / turn.durationMs) + ' · ' + num.format(turn.outputTokens) + ' tokens reportados en ' + seconds.format(turn.durationMs / 1000) + ' s. Incluye las pausas entre llamadas.' : '';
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
    active = null; begin(null); clearTimeout(liveExpiry); lastStream = null; request?.abort(); request = null; again = false; rows = []; turn = null; state = 'idle';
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
      if ([401,403,404].includes(result.status)) { state = 'denied'; rows = []; turn = null; begin(null); lastStream = null; $('model-speed-dialog').close(); return; }
      if (!result.ok) throw Error('unavailable');
      const payload = await result.json();
      if (!current()) return;
      if (payload?.agentId !== ctx.agent || payload.key !== ctx.key || !Array.isArray(payload.rows)) throw Error('scope');
      const t = payload.turn;
      turn = t && typeof t.runId === 'string' && Number.isSafeInteger(t.outputTokens) && t.outputTokens > 0 && metric(t.durationMs) && t.durationMs >= 10 && metric(t.at) ? t : null;
      rows = rowsFrom(payload.rows); state = 'ready';
    } catch { if (current()) { rows = []; turn = null; state = 'error'; } }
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
      begin(event.runId);
      thought.boundary(event.runId);
      pace.push(event.runId, added, rewrite);
      renderLive();
      clearTimeout(liveExpiry);
      liveExpiry = setTimeout(renderLive, 4050);
    },
    reasoning(event) {
      if (!same(event) || state === 'denied' || document.hidden || !event.runId || !Number.isSafeInteger(event.seq) || !metric(event.units) || event.units > 65536) return;
      begin(event.runId);
      if (thoughtSeq !== null && event.seq <= thoughtSeq) return;
      thoughtSeq = event.seq;
      if (pace.last !== null) pace.boundary(event.runId);
      thought.pushUnits(event.runId, event.units);
      renderLive(); clearTimeout(liveExpiry); liveExpiry = setTimeout(renderLive, 4050);
    },
    pause(event) { if (same(event)) { pace.boundary(event.runId); thought.boundary(event.runId); renderLive(); } },
    terminal(event) {
      if (!same(event)) return;
      const result = pace.finish(event.runId), reason = thought.finish(event.runId);
      if (event.type === 'final' && (event.text?.trim() || result !== null || reason !== null)) lastStream = { runId: event.runId, value: result ?? reason, kind: result !== null ? 'texto' : 'razonamiento' };
      begin(null);
      clearTimeout(liveExpiry); render();
    },
    disconnected() { begin(null); clearTimeout(liveExpiry); renderLive(); },
    reconnect() { if (active) refresh(); },
    changed(event) { const ctx = api?.context(); if (ctx?.agent === event.agentId && ctx?.key === event.sessionKey) refresh(); },
    init(options) {
      api = options;
      const dialog = $('model-speed-dialog'), button = $('btn-model-speed');
      if (button) button.addEventListener('click', () => { if (!active || button.hidden || dialog.open) return; dialog.showModal(); if (!request) refresh(); });
      $('model-speed-close').addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => { if (!dialog.open && button && !button.hidden && button.getClientRects().length) button.focus({preventScroll:true}); });
      window.addEventListener('pagehide', reset);
      document.addEventListener('visibilitychange', () => { if (document.hidden) window.HubModelSpeed.disconnected(); });
      window.addEventListener('pageshow', event => { if (event.persisted) sync(); });
      sync();
    }
  };
})();
