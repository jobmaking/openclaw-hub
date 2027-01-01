'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const express = require('express');
const { TalkRoutes, summarizeCatalog } = require('../lib/talk-routes');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function setup() {
  const seen = [];
  const gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body });
      if (req.url === '/plugins/openai/realtime/calls' && req.method === 'POST' && req.headers.authorization === 'Bearer secret1') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('v=0\r\nanswer-sdp\r\n');
        return;
      }
      res.writeHead(401); res.end('no');
    });
  });
  const port = await listen(gateway);
  const link = {
    id: 'assistant', connected: true, cfg: { url: `ws://127.0.0.1:${port}/ws`, gatewayAgentId: 'main' },
    async req(method, params) {
      seen.push({ rpc: method, params });
      if (method === 'sessions.describe') return { ok: true, payload: { session: { key: params.key, sessionId: 's1', agentId: 'main' } } };
      if (method === 'talk.catalog') return { ok: true, payload: { realtime: { ready: true, activeProvider: 'openai', providers: [{ id: 'openai', configured: true, defaultModel: 'gpt-live-1-codex', activeVoices: ['cove', 'ember'] }] } } };
      if (method === 'talk.client.create') return { ok: true, payload: { provider: 'openai', transport: 'webrtc', voiceSessionId: 'vs-1', clientSecret: 'secret1', offerUrl: '/plugins/openai/realtime/calls', model: 'gpt-live-1-codex', voice: 'cove', expiresAt: Date.now() + 60000 } };
      if (method === 'talk.client.close') return { ok: true };
      return { ok: false, error: { code: 'UNSUPPORTED' } };
    },
  };
  const routes = new TalkRoutes({ getLink: id => id === 'assistant' ? link : null, requireAuth: (req, res, next) => { req.user = req.headers['x-test-user'] || 'alice'; next(); }, authorizeSession: () => true });
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  routes.mount(app);
  const server = http.createServer(app);
  const hubPort = await listen(server);
  return { seen, link, server, gateway, base: `http://127.0.0.1:${hubPort}` };
}

test('expone estado realtime y crea sesión sin filtrar el secreto al navegador', async () => {
  const fx = await setup();
  try {
    let response = await fetch(fx.base + '/api/talk/status?agent=assistant&key=agent:main:test');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ready: true, provider: 'openai', model: 'gpt-live-1-codex', voices: ['cove', 'ember'] });
    response = await fetch(fx.base + '/api/talk/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: 'assistant', key: 'agent:main:test' }) });
    assert.equal(response.status, 200);
    const session = await response.json();
    assert.equal(session.voiceSessionId, 'vs-1');
    assert.equal(session.callId.length, 32);
    assert.equal('clientSecret' in session, false);
    const created = fx.seen.find(entry => entry.rpc === 'talk.client.create');
    assert.deepEqual(created.params.capabilities, ['gateway-control-v1', 'voice-transcript']);
    assert.equal(created.params.sessionKey, 'agent:main:test');
  } finally { fx.server.close(); fx.gateway.close(); }
});

test('proxy SDP usa el broker token y cierra la sesión', async () => {
  const fx = await setup();
  try {
    let response = await fetch(fx.base + '/api/talk/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: 'assistant', key: 'agent:main:test' }) });
    const { callId, voiceSessionId } = await response.json();
    response = await fetch(fx.base + `/api/talk/offer?agent=assistant&key=agent:main:test&callId=${callId}`, {
      method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: 'v=0\r\noffer-sdp\r\n',
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'v=0\r\nanswer-sdp\r\n');
    const upstream = fx.seen.find(entry => entry.url === '/plugins/openai/realtime/calls');
    assert.equal(upstream.headers.authorization, 'Bearer secret1');
    assert.equal(upstream.body, 'v=0\r\noffer-sdp\r\n');
    response = await fetch(fx.base + '/api/talk/close?agent=assistant&key=agent:main:test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ callId, voiceSessionId }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, closed: true });
    const closed = fx.seen.find(entry => entry.rpc === 'talk.client.close');
    assert.equal(closed.params.voiceSessionId, 'vs-1');
    assert.equal(fx.seen.some(entry => entry.rpc === 'talk.client.close' && entry.params.sessionKey === 'agent:main:test'), true);
  } finally { fx.server.close(); fx.gateway.close(); }
});

test('rechaza ofertas ajenas y claves de otro agente', async () => {
  const fx = await setup();
  try {
    let response = await fetch(fx.base + '/api/talk/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: 'assistant', key: 'agent:main:test' }) });
    const { callId } = await response.json();
    response = await fetch(fx.base + `/api/talk/offer?agent=assistant&key=agent:main:test&callId=${callId}`, {
      method: 'POST', headers: { 'Content-Type': 'application/sdp', 'x-test-user': 'otro' }, body: 'v=0\r\nx\r\n',
    });
    assert.equal(response.status, 404);
    response = await fetch(fx.base + '/api/talk/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: 'assistant', key: 'agent:otro:test' }) });
    assert.equal(response.status, 403);
  } finally { fx.server.close(); fx.gateway.close(); }
});

test('summarizeCatalog ignora catálogos no listos', () => {
  assert.deepEqual(summarizeCatalog({ realtime: { ready: false } }), { ready: false });
  assert.deepEqual(summarizeCatalog({ realtime: { ready: true, activeProvider: 'openai', providers: [{ id: 'openai', defaultModel: 'm', voices: ['v'] }] } }), { ready: true, provider: 'openai', model: 'm', voices: ['v'] });
});
