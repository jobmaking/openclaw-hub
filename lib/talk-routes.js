'use strict';

const crypto = require('node:crypto');
const express = require('express');

const MAX_SDP_BYTES = 262144;
const CALL_TTL_MS = 45 * 60 * 1000;
const CATALOG_TTL_MS = 20000;
const valid = (value, max = 1024) => typeof value === 'string' && !!value.trim() && value.length <= max && !/[\u0000-\u001f]/.test(value);
const failure = (message, status = 400, code = 'INVALID_REQUEST') => Object.assign(new Error(message), { status, code });

function gatewayHttpBase(link) {
  const url = new URL(link.cfg.url);
  if (url.protocol === 'ws:') url.protocol = 'http:';
  else if (url.protocol === 'wss:') url.protocol = 'https:';
  return url.origin;
}

function summarizeCatalog(catalog) {
  const realtime = catalog?.realtime;
  if (!realtime?.ready) return { ready: false };
  const providers = Array.isArray(realtime.providers) ? realtime.providers : [];
  const provider = providers.find(item => item?.id === realtime.activeProvider)
    || providers.find(item => item?.configured === true)
    || providers[0];
  const voices = Array.isArray(provider?.activeVoices) && provider.activeVoices.length
    ? provider.activeVoices
    : Array.isArray(provider?.voices) ? provider.voices : [];
  return {
    ready: true,
    provider: provider?.id || realtime.activeProvider || null,
    model: provider?.defaultModel || null,
    voices: voices.filter(voice => valid(voice, 128)),
  };
}

class TalkRoutes {
  constructor(options) {
    this.options = options;
    this.calls = new Map();
    this.catalogCache = new Map();
    this.rates = new Map();
    const timer = setInterval(() => this.prune(), 60000);
    timer.unref?.();
  }

  prune() {
    const now = Date.now();
    for (const [callId, call] of this.calls) {
      if (now - call.createdAt > CALL_TTL_MS) this.calls.delete(callId);
    }
    for (const [agent, entry] of this.catalogCache) {
      if (!entry || now - entry.at > CATALOG_TTL_MS * 4) this.catalogCache.delete(agent);
    }
    for (const [scope, recent] of this.rates) {
      if (!recent.length || recent.at(-1) <= now - 60000) this.rates.delete(scope);
    }
  }

  rate(user) {
    const key = JSON.stringify(['talk-start', user]);
    const now = Date.now();
    const recent = (this.rates.get(key) || []).filter(at => at > now - 60000);
    if (recent.length >= 12) throw failure('Demasiadas llamadas seguidas. Espera un momento y reintenta.', 429, 'TALK_BUSY');
    recent.push(now);
    this.rates.set(key, recent);
  }

  fail(res, error, fallback, status) {
    if (res.headersSent || res.destroyed) return;
    const known = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600;
    const errorStatus = known ? error.status : status || 502;
    res.status(errorStatus).json({ error: known ? error.message : fallback, code: known ? error.code : 'TALK_UNAVAILABLE' });
  }

  async target(req, source) {
    const link = this.options.getLink(source?.agent);
    const key = source?.key;
    if (!link || !valid(key)) throw failure('Falta una conversación válida.');
    const agentId = link.cfg.gatewayAgentId || 'main';
    if (key.startsWith('agent:') && !key.startsWith('agent:' + agentId + ':')) {
      throw failure('La conversación no pertenece a este agente.', 403, 'FORBIDDEN');
    }
    if (this.options.authorizeSession && !await this.options.authorizeSession(req, link, key)) {
      throw failure('No tienes acceso a esta conversación.', 403, 'FORBIDDEN');
    }
    let described;
    try {
      described = await link.req('sessions.describe', { key }, 15000);
    } catch {
      throw failure('No se pudo verificar el acceso a la conversación.', 502, 'TALK_SESSION_UNAVAILABLE');
    }
    if (!described?.ok) {
      const code = ['FORBIDDEN', 'NOT_FOUND'].includes(described?.error?.code) ? 403 : 502;
      throw failure('No se pudo verificar el acceso a la conversación.', code, 'TALK_SESSION_UNAVAILABLE');
    }
    const row = described.payload?.session;
    if (!row || row.key !== key || row.agentId && row.agentId !== agentId) {
      throw failure('La conversación no pertenece a este agente.', 403, 'FORBIDDEN');
    }
    if (!valid(row.sessionId, 512)) {
      throw failure('El agente no proporciona una identidad verificable de la conversación.', 409, 'TALK_SESSION_UNAVAILABLE');
    }
    return { agent: link.id, link, key, agentId, sessionId: row.sessionId };
  }

  async catalog(link) {
    const cached = this.catalogCache.get(link.id);
    if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.value;
    let value = { ready: false };
    try {
      const result = await link.req('talk.catalog', {}, 8000);
      if (result?.ok) value = summarizeCatalog(result.payload || {});
    } catch {}
    this.catalogCache.set(link.id, { at: Date.now(), value });
    return value;
  }

  async closeCall(link, key, voiceSessionId) {
    if (!voiceSessionId || !valid(voiceSessionId, 256)) return false;
    try {
      const result = await link.req('talk.client.close', { sessionKey: key, voiceSessionId }, 10000);
      return !!result?.ok;
    } catch { return false; }
  }

  mount(app) {
    const authenticated = this.options.requireAuth;

    app.get('/api/talk/status', authenticated, async (req, res) => {
      try {
        const link = this.options.getLink(req.query.agent);
        if (!link) throw failure('Agente desconocido.', 400, 'UNKNOWN_AGENT');
        res.json(await this.catalog(link));
      } catch (error) { this.fail(res, error, 'No se pudo comprobar la voz en tiempo real.'); }
    });

    app.post('/api/talk/session', authenticated, async (req, res) => {
      try {
        const source = req.body || {};
        const scoped = await this.target(req, source);
        this.rate(req.user);
        let result;
        try {
          result = await scoped.link.req('talk.client.create', {
            sessionKey: scoped.key,
            transport: 'webrtc',
            brain: 'agent-consult',
            capabilities: ['gateway-control-v1', 'voice-transcript'],
          }, 30000);
        } catch (error) {
          if (error?.code === 'GATEWAY_DISCONNECTED' || error?.code === 'GATEWAY_TIMEOUT') {
            throw failure('El gateway no respondió al iniciar la llamada.', 503, 'TALK_GATEWAY_UNAVAILABLE');
          }
          throw error;
        }
        if (!result?.ok) {
          const code = result?.error?.code;
          if (code === 'UNAVAILABLE') throw failure('La voz en tiempo real no está disponible ahora mismo.', 503, 'TALK_UNAVAILABLE');
          throw failure('No se pudo iniciar la llamada de voz.', 502, 'TALK_FAILED');
        }
        const payload = result.payload || {};
        if (!valid(payload.voiceSessionId, 256) || !valid(payload.clientSecret, 4096) || !valid(payload.offerUrl, 4096)) {
          throw failure('El gateway no devolvió una sesión de voz válida.', 502, 'TALK_FAILED');
        }
        const callId = crypto.randomBytes(16).toString('hex');
        const createdAt = Date.now();
        this.calls.set(callId, {
          callId, user: req.user, agent: scoped.agent, key: scoped.key,
          link: scoped.link, gatewayBase: gatewayHttpBase(scoped.link),
          voiceSessionId: payload.voiceSessionId, clientSecret: payload.clientSecret,
          offerUrl: payload.offerUrl, offerHeaders: payload.offerHeaders && typeof payload.offerHeaders === 'object' ? payload.offerHeaders : null,
          offerResponseMaxBytes: Number.isFinite(payload.offerResponseMaxBytes) ? payload.offerResponseMaxBytes : MAX_SDP_BYTES,
          reservationExpiresAt: Number.isFinite(payload.expiresAt) ? payload.expiresAt : null,
          provider: payload.provider || null, model: payload.model || null, voice: payload.voice || null,
          createdAt, answered: false,
        });
        res.json({
          callId,
          voiceSessionId: payload.voiceSessionId,
          provider: payload.provider || null,
          model: payload.model || null,
          voice: payload.voice || null,
          ...(Number.isFinite(payload.expiresAt) ? { expiresAt: payload.expiresAt } : {}),
        });
      } catch (error) { this.fail(res, error, 'No se pudo iniciar la llamada de voz.'); }
    });

    const sdpParser = express.text({ type: ['application/sdp', 'text/plain'], limit: MAX_SDP_BYTES });
    app.post('/api/talk/offer', authenticated, (req, res, next) => {
      sdpParser(req, res, error => {
        if (!error) return next();
        this.fail(res, failure(error.type === 'entity.too.large' ? 'La oferta de voz es demasiado grande.' : 'La oferta de voz no es válida.',
          error.type === 'entity.too.large' ? 413 : 400, 'TALK_SDP_INVALID'), 'No se pudo recibir la oferta de voz.');
      });
    }, async (req, res) => {
      try {
        const source = req.query || {};
        const callId = String(source.callId || '');
        const sdp = typeof req.body === 'string' ? req.body : '';
        if (!/^[a-f0-9]{32}$/.test(callId)) throw failure('La llamada no es válida.');
        if (!sdp || sdp.length > MAX_SDP_BYTES || !/^v=0\s/.test(sdp.trimStart())) throw failure('La oferta de voz no es válida.', 400, 'TALK_SDP_INVALID');
        const call = this.calls.get(callId);
        if (!call || call.user !== req.user || call.agent !== source.agent || call.key !== source.key) {
          throw failure('La llamada no está disponible. Vuelve a intentarlo.', 404, 'TALK_CALL_NOT_FOUND');
        }
        if (call.reservationExpiresAt && Date.now() > call.reservationExpiresAt + 5000) {
          this.calls.delete(callId);
          throw failure('La llamada ha caducado. Vuelve a intentarlo.', 410, 'TALK_CALL_EXPIRED');
        }
        let targetUrl;
        try { targetUrl = new URL(call.offerUrl, call.gatewayBase).toString(); }
        catch { throw failure('La dirección de la llamada no es válida.', 502, 'TALK_FAILED'); }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30000);
        let upstream;
        try {
          upstream = await fetch(targetUrl, {
            method: 'POST',
            redirect: 'error',
            signal: controller.signal,
            headers: {
              ...(call.offerHeaders || {}),
              'Content-Type': 'application/sdp',
              Authorization: 'Bearer ' + call.clientSecret,
            },
            body: sdp,
          });
        } catch (error) {
          if (error.name === 'AbortError') throw failure('La llamada de voz ha tardado demasiado. Vuelve a intentarlo.', 504, 'TALK_TIMEOUT');
          throw failure('No se pudo conectar con la voz en tiempo real.', 502, 'TALK_FAILED');
        } finally { clearTimeout(timer); }
        let answer = '';
        try { answer = await upstream.text(); } catch { answer = ''; }
        if (!upstream.ok) {
          throw failure(upstream.status === 401 || upstream.status === 403 ? 'La autorización de la llamada ha caducado. Vuelve a intentarlo.' : 'No se pudo abrir la llamada de voz.',
            upstream.status >= 400 && upstream.status < 500 ? 502 : 503, 'TALK_OFFER_FAILED');
        }
        if (!answer || answer.length > call.offerResponseMaxBytes || !/^v=0\s/.test(answer.trimStart())) {
          throw failure('El gateway devolvió una respuesta de voz no válida.', 502, 'TALK_OFFER_INVALID');
        }
        call.answered = true;
        res.status(200).set('Content-Type', 'application/sdp').send(answer);
      } catch (error) { this.fail(res, error, 'No se pudo abrir la llamada de voz.'); }
    });

    app.post('/api/talk/close', authenticated, async (req, res) => {
      try {
        const source = req.query || {};
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const callId = String(body.callId || source.callId || '');
        const voiceSessionId = String(body.voiceSessionId || source.voiceSessionId || '');
        let matched = null;
        if (/^[a-f0-9]{32}$/.test(callId)) matched = this.calls.get(callId) || null;
        if (!matched && valid(voiceSessionId, 256)) {
          for (const call of this.calls.values()) {
            if (call.user === req.user && call.agent === source.agent && call.key === source.key && call.voiceSessionId === voiceSessionId) { matched = call; break; }
          }
        }
        if (!matched || matched.user !== req.user || matched.agent !== source.agent || matched.key !== source.key) {
          return res.json({ ok: true, closed: false });
        }
        const closed = await this.closeCall(matched.link, matched.key, matched.voiceSessionId);
        for (const [id, call] of this.calls) {
          if (call.voiceSessionId === matched.voiceSessionId && call.user === req.user && call.agent === matched.agent && call.key === matched.key) this.calls.delete(id);
        }
        res.json({ ok: true, closed });
      } catch (error) { this.fail(res, error, 'No se pudo cerrar la llamada de voz.'); }
    });
  }
}

module.exports = { TalkRoutes, summarizeCatalog };
