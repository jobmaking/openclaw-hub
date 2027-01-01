'use strict';
const { performance } = require('node:perf_hooks');

const MAX_RUN_MS = 60 * 60 * 1000;
const SAMPLE_TTL_MS = 24 * 60 * 60 * 1000;
const SAMPLES_PER_MODEL = 8;
const MODELS_PER_SESSION = 8;
const valid = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
const modelId = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/.test(v) ? v : null;
const positiveCount = v => Number.isSafeInteger(v) && v > 0;
const hasText = content => typeof content === 'string' ? Boolean(content.trim()) : Array.isArray(content) && content.some(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim());
const scope = (agent, key) => JSON.stringify([agent, key]);

// Observe the Gateway connection, not browser animation frames or character
// counts. The only persisted-in-process data is numeric telemetry and IDs;
// do not retain message bodies, URLs, provider credentials or reasoning.
class ModelSpeed {
  constructor({ clock = () => performance.now(), now = Date.now, emit = () => {}, maxRuns = 256, maxSessions = 256 } = {}) {
    Object.assign(this, { clock, now, emit, maxRuns, maxSessions });
    this.runs = new Map();
    this.sessions = new Map();
    this.turns = new Map();
    this.turnSamples = new Map();
  }
  disconnect(agent) {
    for (const [id, turn] of this.turns) if (turn.agent === agent) this.turns.delete(id);
    for (const [id, run] of this.runs) if (run.agent === agent) this.runs.delete(id);
  }
  claimHistoryRecovery(agent, key, runId) {
    const run = this.runs.get(JSON.stringify([agent, key, runId]));
    if (!run || run.invalid || run.finished || run.message || run.final == null || !run.tokens || run.recovering) return false;
    run.recovering = true;
    return true;
  }
  // Native usage is cumulative per execution generation, not a delta. A
  // separate turn average tolerates several model calls and tools; never
  // mix it with the single-generation comparison, or guess its model.
  observeTurn(agent, event, p) {
    const id = JSON.stringify([agent, p.sessionKey, p.runId]), seen = this.clock(), d = p.data || {};
    const start = event === 'agent' && ((p.stream === 'lifecycle' && d.phase === 'start') ||
      (p.stream === 'run_status' && d.phase === 'starting_model'));
    let t = this.turns.get(id);
    if (!t) {
      if (!start) return;
      t = { agent, start: seen };
      this.turns.set(id, t);
      while (this.turns.size > this.maxRuns) this.turns.delete(this.turns.keys().next().value);
    }
    if (t.invalid || t.finished) return;
    if (seen - t.start > MAX_RUN_MS || (event === 'agent' && (d.aborted || p.stream === 'lifecycle' && d.phase === 'error')) ||
        (event === 'chat' && ['aborted', 'error'].includes(p.state))) { t.invalid = true; return; }
    if (event === 'agent' && p.stream === 'run_status' && d.phase === 'starting_model' && t.modelStart == null) t.modelStart = seen;
    if (valid(p.sessionId, 512)) {
      if (t.sessionId && t.sessionId !== p.sessionId) { t.invalid = true; return; }
      t.sessionId = p.sessionId;
    }
    if (event === 'agent' && p.stream === 'usage' && positiveCount(d.outputTokens)) {
      const gen = p.lifecycleGeneration;
      if ((t.generation != null && gen != null && t.generation !== gen) || (t.tokens && t.tokens > d.outputTokens)) { t.invalid = true; return; }
      if (!t.tokens || d.outputTokens > t.tokens) { t.tokens = d.outputTokens; t.usageAt = seen; }
      if (gen != null) t.generation = gen;
    }
    if (event !== 'chat' || p.state !== 'final' || !hasText(p.message?.content) || p.errorMessage || p.yielded ||
        !['stop', 'length', undefined].includes(p.stopReason)) return;
    t.finished = true;
    if (!t.tokens || !t.sessionId) return;
    const durationMs = Math.round(t.usageAt - (t.modelStart ?? t.start));
    if (durationMs < 10 || durationMs > MAX_RUN_MS) return;
    const key = scope(agent, p.sessionKey);
    this.turnSamples.delete(key);
    this.turnSamples.set(key, { sessionId:t.sessionId, sample:{ runId:p.runId, outputTokens:t.tokens, durationMs, at:this.now() } });
    while (this.turnSamples.size > this.maxSessions) this.turnSamples.delete(this.turnSamples.keys().next().value);
    this.emit(agent, p.sessionKey);
  }
  lastTurn(agent, key, sessionId) {
    const row = this.turnSamples.get(scope(agent, key));
    return row?.sessionId === sessionId && row.sample.at > this.now() - SAMPLE_TTL_MS ? row.sample : null;
  }
  ingest(agent, event, p) {
    if (!valid(p?.sessionKey, 1024) || !valid(p.runId, 512) || p.isHeartbeat === true) return;
    this.observeTurn(agent, event, p);
    const key = p.sessionKey, id = JSON.stringify([agent, key, p.runId]);
    const data = p.data || {}, seen = this.clock();
    const start = event === 'agent' && p.stream === 'run_status' && data.phase === 'starting_model';
    let run = this.runs.get(id);
    if (run && seen - run.start > MAX_RUN_MS) { this.runs.delete(id); run = null; }
    if (!run) {
      if (!start) return;
      this.runs.set(id, { agent, start: seen, startSeq: p.seq });
      while (this.runs.size > this.maxRuns) this.runs.delete(this.runs.keys().next().value);
      return;
    }
    if (run.finished || run.invalid) return;
    // Duplicate wire events are harmless; another attempt, tool chain,
    // compaction, yield or error cannot supply a single attributable rate.
    if (start && (p.seq !== run.startSeq || !Number.isSafeInteger(p.seq)) || event === 'session.tool' ||
        event === 'agent' && (['tool', 'error', 'compaction'].includes(p.stream) ||
          p.stream === 'item' && ['tool', 'command'].includes(data.kind) ||
          p.stream === 'run_status' && ['retrying', 'preparing_context', 'preparing_workspace'].includes(data.phase) ||
          p.stream === 'lifecycle' && (data.phase === 'error' || data.aborted || data.yielded)) ||
        event === 'chat' && (['aborted', 'error'].includes(p.state) || p.retry || p.yielded)) {
      run.invalid = true; return;
    }
    if (event === 'chat' && p.state === 'delta' && typeof p.deltaText === 'string' && p.deltaText.trim()) run.first ??= seen;
    if (event === 'agent' && p.stream === 'usage' && positiveCount(data.outputTokens)) {
      if (run.tokens && (run.tokens !== data.outputTokens || run.usageSeq !== p.seq)) { run.invalid = true; return; }
      if (!run.tokens) { run.tokens = data.outputTokens; run.usageSeq = p.seq; run.end = seen; }
    }
    if (event === 'session.message') {
      const m = p.message;
      if (m?.role !== 'assistant') return;
      if (m.toolCalls || m.tool_calls || Array.isArray(m.content) && m.content.some(b => ['toolCall','toolUse','tool_call','tool_use'].includes(b?.type))) {
        run.invalid = true; return;
      }
      if (!hasText(m.content) || m.errorMessage || !['stop', 'length', undefined].includes(m.stopReason)) return;
      const provider = modelId(m.provider), model = modelId(m.model);
      const tokens = m.usage?.output ?? m.usage?.outputTokens ?? m.usage?.completionTokens ?? m.usage?.completion_tokens;
      // Synthetic chat finals have no authoritative model metadata. Accept
      // only an exact run-bound transcript record with native output usage.
      if (!provider || provider === 'openclaw' || !model || !valid(p.sessionId, 512) || !positiveCount(tokens)) return;
      const messageId = p.messageId || m.__openclaw?.id;
      if (!valid(messageId, 512)) return;
      if (run.message && (run.message.id !== messageId || run.message.tokens !== tokens || run.message.provider !== provider || run.message.model !== model || run.message.sessionId !== p.sessionId)) {
        run.invalid = true; return;
      }
      run.message = { id: messageId, sessionId: p.sessionId, provider, model, tokens, at: seen };
    }
    if (event === 'chat' && p.state === 'final' && hasText(p.message?.content) && !p.errorMessage && !p.yielded && ['stop', 'length', undefined].includes(p.stopReason)) run.final ??= seen;
    if (run.final == null || !run.message) return;
    run.finished = true;
    const { provider, model, sessionId, tokens } = run.message;
    if (run.tokens && run.tokens !== tokens) return;
    // Usage is emitted at the end of one generation (when provided). Else
    // use its run-bound transcript publication, not the browser's final.
    const durationMs = Math.round((run.end ?? run.message.at) - run.start);
    if (durationMs < 10 || durationMs > MAX_RUN_MS) return;
    const firstMs = run.first == null ? null : Math.round(run.first - run.start);
    const sample = { provider, model, runId: p.runId, outputTokens: tokens, durationMs,
      firstTextMs: firstMs !== null && firstMs <= durationMs ? firstMs : null, at: this.now() };
    const sid = scope(agent, key), old = this.sessions.get(sid);
    const byModel = old?.sessionId === sessionId ? old.byModel : new Map();
    const mid = scope(provider, model);
    const list = byModel.get(mid) || [];
    byModel.delete(mid);
    byModel.set(mid, [sample, ...list.filter(r => sample.at - r.at < SAMPLE_TTL_MS)].slice(0, SAMPLES_PER_MODEL));
    while (byModel.size > MODELS_PER_SESSION) byModel.delete(byModel.keys().next().value);
    this.sessions.delete(sid);
    this.sessions.set(sid, { sessionId, byModel });
    while (this.sessions.size > this.maxSessions) this.sessions.delete(this.sessions.keys().next().value);
    this.emit(agent, key);
  }
  list(agent, key, sessionId) {
    const entry = this.sessions.get(scope(agent, key));
    if (!entry || entry.sessionId !== sessionId) return [];
    const cutoff = this.now() - SAMPLE_TTL_MS;
    return [...entry.byModel.values()].reverse().flatMap(list => {
      const rows = list.filter(row => row.at > cutoff);
      if (!rows.length) return [];
      const rates = rows.map(r => r.outputTokens * 1000 / r.durationMs).sort((a, b) => a - b);
      const middle = Math.floor(rates.length / 2);
      const median = rates.length % 2 ? rates[middle] : (rates[middle - 1] + rates[middle]) / 2;
      return [{ ...rows[0], count: rows.length, median }];
    });
  }
}

function mountModelSpeed(app, { requireAuth, getLink, access, publicTenant, modelSpeed }) {
  app.get('/api/model-speed', requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const deny = () => res.status(403).json({ error: 'No tienes acceso a esta conversación' });
    if (publicTenant) return deny();
    const { agent, key } = req.query;
    if (!valid(agent, 80) || !valid(key, 1024)) return res.status(400).json({ error: 'Agente o conversación no válidos' });
    const link = getLink(agent);
    try {
      if (!link || !await access.authorize(req.user, link, key)) return deny();
      const reply = await link.req('sessions.describe', { key }, 5000);
      if (!reply.ok) return res.status(503).json({ error: 'No se pudo verificar esta conversación' });
      const row = reply.payload?.session;
      if (!access.validRow(link, key, row) || !await access.authorize(req.user, link, key) || getLink(agent) !== link) return deny();
      if (!valid(row.sessionId, 512)) return res.status(503).json({ error: 'No se pudo verificar la instancia de esta conversación' });
      return res.json({ agentId: agent, key, rows: modelSpeed.list(agent, key, row.sessionId), turn: modelSpeed.lastTurn(agent, key, row.sessionId) });
    } catch { return res.status(503).json({ error: 'Velocidad no disponible temporalmente' }); }
  });
}
module.exports = { ModelSpeed, mountModelSpeed };
