'use strict';

// Contract tests for private per-account projects. Everything here is
// synthetic: loopback Express, fake Gateway links and real UserAccess files in
// a temporary directory. No real account, workspace or deployment is used.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { mountProjects } = require('../lib/hub-projects');
const { UserAccess } = require('../lib/user-access');

const NOW = 1_800_000_000_000;
const KEY_1 = 'agent:main:dashboard:k1';
const KEY_2 = 'agent:main:dashboard:k2';
const SID_1 = 'sid-1';
const SID_2 = 'sid-2';

function makeLink(id, options = {}) {
  const calls = [];
  const state = { connected: options.connected !== false, ...(options.state || {}) };
  const link = {
    id,
    cfg: { gatewayAgentId: options.gatewayAgentId || 'main' },
    calls,
    async req(method, params) {
      calls.push({ method, params });
      if (method === 'sessions.describe') {
        const result = typeof options.describe === 'function' ? options.describe(params.key) : options.describe;
        if (!result) return { ok: false, payload: { error: 'missing' } };
        if (result.ok === false) return result;
        return { ok: true, payload: { session: result.session || result } };
      }
      if (method === 'artifacts.list') {
        const value = typeof options.artifacts === 'function'
          ? options.artifacts(params.sessionKey)
          : options.artifacts?.[params.sessionKey];
        if (typeof options.onArtifacts === 'function') options.onArtifacts(params.sessionKey);
        if (value && value.ok === false) return value;
        return { ok: true, payload: { artifacts: Array.isArray(value) ? value : [] } };
      }
      if (method === 'sessions.delete') {
        state.deleted = (state.deleted || 0) + 1;
        return { ok: true, payload: {} };
      }
      return { ok: true, payload: {} };
    },
  };
  // `connected` is mutable by tests.
  Object.defineProperty(link, 'connected', {
    get() { return state.connected !== false; },
    set(value) { state.connected = value !== false; },
    enumerable: true,
  });
  return link;
}

function makeRow(key, sessionId, overrides = {}) {
  return {
    key,
    sessionId,
    agentId: 'main',
    kind: 'session',
    label: overrides.label ?? 'Conversación de prueba',
    updatedAt: overrides.updatedAt ?? NOW - 1000,
    lastActivityAt: overrides.lastActivityAt ?? overrides.updatedAt ?? NOW - 1000,
    lastInteractionAt: overrides.lastInteractionAt ?? overrides.updatedAt ?? NOW - 1000,
    ...overrides,
  };
}

async function fixture(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-projects-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const users = options.users || [
    { u: 'ana', sessionScope: 'own', allowedAgents: ['alpha', 'beta'] },
    { u: 'beto', sessionScope: 'own', allowedAgents: ['alpha'] },
  ];
  users.forEach(user => { if (!Object.hasOwn(user, 'pw')) user.pw = 'scrypt$00$00'; });
  const access = new UserAccess({ dataDir, users: () => users });
  const links = new Map();
  for (const link of options.links || []) links.set(link.id, link);
  const claims = options.claims || [];
  for (const claim of claims) {
    const link = links.get(claim.agent);
    const row = typeof claim.row === 'function' ? claim.row() : claim.row;
    access.recordRows(link, [row]);
    access.claim(claim.user, link, row.key);
  }
  const clock = { now: options.now ?? NOW };
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  mountProjects(app, {
    dataDir,
    requireAuth(req, res, next) {
      const user = req.get('x-test-user');
      if (!user) return res.status(401).json({ error: 'No autenticado' });
      req.user = user;
      next();
    },
    access,
    getLink: id => links.get(id),
    documents: options.documents,
    sessionKind: row => row.kind || 'session',
    activityAt: row => Math.max(row.lastActivityAt || 0, row.lastInteractionAt || 0, row.updatedAt || 0),
    originAllowed: options.originAllowed,
    publicTenant: options.publicTenant,
    now: () => clock.now,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  async function request(method, pathname, { user = 'ana', headers = {}, body, rawBody, contentType } = {}) {
    const payload = rawBody !== undefined ? rawBody : body === undefined ? null : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const outgoing = http.request({
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        headers: {
          ...(user ? { 'x-test-user': user } : {}),
          ...(payload === null ? {} : {
            'content-type': contentType || 'application/json',
            'content-length': Buffer.byteLength(payload),
          }),
          ...headers,
        },
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
          resolve({ status: response.statusCode, body: parsed, headers: response.headers });
        });
      });
      outgoing.on('error', reject);
      if (payload !== null) outgoing.write(payload);
      outgoing.end();
    });
  }
  const post = (pathname, body, opts = {}) => request('POST', pathname, {
    ...opts,
    body,
    headers: { 'x-hub-projects': '1', ...(opts.headers || {}) },
  });
  return { app, server, port, base, dataDir, users, access, links, clock, request, post };
}

async function newProject(app, name = 'Proyecto Alfa') {
  const response = await app.post('/api/projects', { name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.project;
}

test('persists private metadata only, survives reload and never stores chat or file titles', async t => {
  const row = makeRow(KEY_1, SID_1, { label: 'Título privado del chat', updatedAt: NOW - 1000 });
  const link = makeLink('alpha', {
    describe: () => row,
    artifacts: () => [
      { id: 'art-1', title: 'Informe secreto.pdf', download: { mode: 'bytes' }, sessionKey: KEY_1, runId: 'run-1', messageSeq: 3 },
    ],
  });
  const documents = {
    granted: () => true,
    localArtifacts: () => [{ id: 'hubdoc_1', title: 'Acta local.docx', fileName: 'Acta local.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', createdAt: NOW - 500 }],
  };
  const app = await fixture(t, {
    links: [link, makeLink('beta', { describe: () => null })],
    documents,
    claims: [{ user: 'ana', agent: 'alpha', row }],
  });

  const created = await newProject(app);
  assert.equal(created.name, 'Proyecto Alfa');
  assert.equal(created.rev, 1);
  assert.deepEqual(created.agents, []);
  assert.equal(created.decisionsCount, 0);

  const agents = await app.post(`/api/projects/${created.id}/agents`, { agents: ['alpha', 'beta'], rev: 1 });
  assert.equal(agents.status, 200, JSON.stringify(agents.body));
  assert.deepEqual(agents.body.project.agents, ['alpha', 'beta']);
  assert.equal(agents.body.project.rev, 2);

  const linked = await app.post(`/api/projects/${created.id}/chats`, {
    agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: 2, title: 'Título inyectado que no debe guardarse',
  });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  assert.equal(linked.body.added, true);
  assert.equal(linked.body.chat.title, 'Título privado del chat');
  assert.equal(linked.body.project.rev, 3);

  const decision = await app.post(`/api/projects/${created.id}/decisions`, {
    text: 'Elegimos la opción B por plazo y coste.', rev: 3,
  });
  assert.equal(decision.status, 201, JSON.stringify(decision.body));
  assert.equal(decision.body.project.decisions.length, 1);
  assert.equal(decision.body.project.rev, 4);

  const file = path.join(app.dataDir, 'hub-projects.json');
  const stat = fs.statSync(file);
  assert.equal(stat.mode & 0o777, 0o600);
  const storedRaw = fs.readFileSync(file, 'utf8');
  const stored = JSON.parse(storedRaw);
  const project = stored.accounts.ana.projects[0];
  assert.equal(project.name, 'Proyecto Alfa');
  assert.equal(project.rev, 4);
  assert.deepEqual(project.chats, [{ agent: 'alpha', key: KEY_1, sessionId: SID_1, addedAt: NOW }]);
  assert.deepEqual(project.agents, ['alpha', 'beta']);
  assert.equal(project.decisions.length, 1);
  for (const forbidden of ['Título privado del chat', 'Título inyectado', 'Informe secreto', 'Acta local']) {
    assert.equal(storedRaw.includes(forbidden), false, `no debe guardar ${forbidden}`);
  }
  assert.equal(link.calls.some(call => call.method === 'sessions.delete'), false);
  assert.equal(fs.readdirSync(app.dataDir).some(name => name.endsWith('.tmp')), false);

  const list = await app.request('GET', '/api/projects');
  assert.equal(list.status, 200);
  assert.equal(list.body.partial, false);
  assert.equal(list.body.projects.length, 1);
  assert.deepEqual(list.body.projects[0].chats.map(chat => [chat.agent, chat.key, chat.sessionId, chat.title]), [
    ['alpha', KEY_1, SID_1, 'Título privado del chat'],
  ]);
  assert.equal(list.body.projects[0].decisionsCount, 1);
  assert.equal(Object.hasOwn(list.body.projects[0], 'decisions'), false);

  const detail = await app.request('GET', `/api/projects/${created.id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.partial, false);
  const chat = detail.body.project.chats[0];
  assert.equal(chat.title, 'Título privado del chat');
  assert.equal(chat.files.length, 2);
  const remote = chat.files.find(item => item.file.id === 'art-1');
  const local = chat.files.find(item => item.file.id === 'hubdoc_1');
  assert.equal(remote.file.source, 'agent');
  assert.equal(remote.file.title, 'Informe secreto.pdf');
  assert.equal(remote.canDownload, true);
  assert.equal(remote.agent, 'alpha');
  assert.equal(remote.key, KEY_1);
  assert.equal(remote.sessionId, SID_1);
  assert.equal(local.file.source, 'document');
  assert.equal(local.file.title, 'Acta local.docx');
  assert.equal(local.canDownload, true);

  // Renombrar, quitar el chat y borrar una decisión no tocan la conversación.
  const rename = await app.post(`/api/projects/${created.id}/rename`, { name: 'Proyecto Alfa 2', rev: 4 });
  assert.equal(rename.status, 200);
  assert.equal(rename.body.project.name, 'Proyecto Alfa 2');
  assert.equal(rename.body.project.rev, 5);

  const removed = await app.post(`/api/projects/${created.id}/chats/remove`, {
    agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: 5,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.project.rev, 6);

  const decisionId = decision.body.project.decisions[0].id;
  const removedDecision = await app.post(`/api/projects/${created.id}/decisions/remove`, { id: decisionId, rev: 6 });
  assert.equal(removedDecision.status, 200);
  assert.equal(removedDecision.body.project.decisions.length, 0);
  assert.equal(removedDecision.body.project.rev, 7);

  // El borrado de la agrupación exige confirmación y no borra el chat nativo.
  const noConfirm = await app.post(`/api/projects/${created.id}/delete`, { rev: 7 });
  assert.equal(noConfirm.status, 400);
  const deleted = await app.post(`/api/projects/${created.id}/delete`, { rev: 7, confirm: true });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body, { ok: true, deleted: true });
  assert.equal(link.calls.some(call => call.method === 'sessions.delete'), false);
  assert.equal(link.calls.some(call => call.method === 'sessions.describe'), true);
  const afterDelete = await app.request('GET', '/api/projects');
  assert.deepEqual(afterDelete.body.projects, []);
});

test('project metadata and persistence survive a fresh mount', async t => {
  const row = makeRow(KEY_1, SID_1);
  const link = makeLink('alpha', { describe: () => row, artifacts: () => [] });
  const app = await fixture(t, { links: [link], claims: [{ user: 'ana', agent: 'alpha', row }] });
  const created = await newProject(app, 'Persistente');
  const createdFile = path.join(app.dataDir, 'hub-projects.json');
  assert.equal(JSON.parse(fs.readFileSync(createdFile, 'utf8')).accounts.ana.projects[0].name, 'Persistente');

  // Fresh Express app + fresh UserAccess against the same data directory.
  const app2 = express();
  app2.use(express.json());
  const access2 = new UserAccess({ dataDir: app.dataDir, users: () => app.users });
  mountProjects(app2, {
    dataDir: app.dataDir,
    requireAuth(req, res, next) { req.user = 'ana'; next(); },
    access: access2,
    getLink: id => app.links.get(id),
    sessionKind: row => row.kind || 'session',
    now: () => NOW,
  });
  const server = app2.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'GET', path: '/api/projects' }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(response.status, 200);
  const body = response.body;
  assert.equal(body.projects.length, 1);
  assert.equal(body.projects[0].id, created.id);
  assert.equal(body.projects[0].name, 'Persistente');
});

test('account isolation: another account cannot list, open or mutate a private project', async t => {
  const row = makeRow(KEY_1, SID_1, { label: 'Solo de Ana' });
  const link = makeLink('alpha', { describe: () => row, artifacts: () => [] });
  const app = await fixture(t, { links: [link], claims: [{ user: 'ana', agent: 'alpha', row }] });
  const project = await newProject(app, 'Privado de Ana');
  const linked = await app.post(`/api/projects/${project.id}/chats`, {
    agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: 1,
  });
  assert.equal(linked.status, 200);
  const decision = await app.post(`/api/projects/${project.id}/decisions`, {
    text: 'Nota privada de Ana', rev: 2,
  });
  assert.equal(decision.status, 201);
  const rev = decision.body.project.rev;

  const list = await app.request('GET', '/api/projects', { user: 'beto' });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.projects, []);
  assert.equal(list.body.partial, false);

  for (const [method, pathname, body] of [
    ['GET', `/api/projects/${project.id}`, undefined],
    ['GET', `/api/projects/${project.id}/chat?agent=alpha&key=${encodeURIComponent(KEY_1)}&sessionId=${SID_1}`, undefined],
    ['POST', `/api/projects/${project.id}/rename`, { name: 'Secuestrado', rev }],
    ['POST', `/api/projects/${project.id}/agents`, { agents: ['alpha'], rev }],
    ['POST', `/api/projects/${project.id}/chats`, { agent: 'alpha', key: KEY_1, sessionId: SID_1, rev }],
    ['POST', `/api/projects/${project.id}/chats/remove`, { agent: 'alpha', key: KEY_1, sessionId: SID_1, rev }],
    ['POST', `/api/projects/${project.id}/decisions`, { text: 'Intrusión', rev }],
    ['POST', `/api/projects/${project.id}/delete`, { confirm: true, rev }],
  ]) {
    const response = method === 'GET'
      ? await app.request('GET', pathname, { user: 'beto' })
      : await app.post(pathname, body, { user: 'beto' });
    assert.equal(response.status, 404, `${method} ${pathname}: ${JSON.stringify(response.body)}`);
    assert.equal(JSON.stringify(response.body).includes('Privado de Ana'), false);
    assert.equal(JSON.stringify(response.body).includes('Nota privada'), false);
  }

  // La misma identidad de sesión no da acceso a Beto si no es suya.
  const betoCreated = await app.post('/api/projects', { name: 'Proyecto de Beto' }, { user: 'beto' });
  assert.equal(betoCreated.status, 201);
  const betoProject = betoCreated.body.project;
  const betoLink = await app.post(`/api/projects/${betoProject.id}/chats`, {
    agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: 1,
  }, { user: 'beto' });
  assert.equal(betoLink.status, 403);

  const ana = await app.request('GET', '/api/projects', { user: 'ana' });
  assert.equal(ana.body.projects.length, 1);
  assert.equal(ana.body.projects[0].name, 'Privado de Ana');
  assert.equal(ana.body.projects[0].chats.length, 1);
});

test('ACL revocation, changed sessionId and disconnect are revalidated on every read', async t => {
  const row = makeRow(KEY_1, SID_1, { label: 'Chat vigilado' });
  const link = makeLink('alpha', {
    describe: () => row,
    artifacts: () => [{ id: 'file-1', title: 'Privado.pdf', download: { mode: 'bytes' }, sessionKey: KEY_1 }],
  });
  const app = await fixture(t, { links: [link], claims: [{ user: 'ana', agent: 'alpha', row }] });
  const project = await newProject(app);
  assert.equal((await app.post(`/api/projects/${project.id}/chats`, {
    agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: 1,
  })).status, 200);
  const rev = 2;

  let list = await app.request('GET', '/api/projects');
  assert.equal(list.body.projects[0].chats.length, 1);
  assert.equal(list.body.projects[0].unavailable, 0);
  assert.equal(list.body.partial, false);

  // Retirada de permiso del agente: la referencia deja de listarse y no se
  // consultan sus artefactos, pero no se destruye el proyecto.
  const allowed = app.users[0].allowedAgents;
  app.users[0].allowedAgents = [];
  const artifactsBefore = link.calls.filter(call => call.method === 'artifacts.list').length;
  list = await app.request('GET', '/api/projects');
  assert.deepEqual(list.body.projects[0].chats, []);
  assert.equal(list.body.projects[0].unavailable, 1);
  assert.equal(list.body.partial, false);
  const detail = await app.request('GET', `/api/projects/${project.id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.project.chats, []);
  assert.equal(detail.body.project.unavailable, 1);
  assert.equal(link.calls.filter(call => call.method === 'artifacts.list').length, artifactsBefore);
  const verify = await app.request('GET', `/api/projects/${project.id}/chat?agent=alpha&key=${encodeURIComponent(KEY_1)}&sessionId=${SID_1}`);
  assert.equal(verify.status, 403);

  // Restaurar el permiso vuelve a mostrar la referencia revalidada.
  app.users[0].allowedAgents = allowed;
  list = await app.request('GET', '/api/projects');
  assert.equal(list.body.projects[0].chats.length, 1);
  assert.equal(list.body.projects[0].chats[0].title, 'Chat vigilado');
  assert.equal((await app.request('GET', `/api/projects/${project.id}/chat?agent=alpha&key=${encodeURIComponent(KEY_1)}&sessionId=${SID_1}`)).status, 200);

  // La conversación se reinició: el sessionId guardado ya no coincide.
  row.sessionId = SID_2;
  list = await app.request('GET', '/api/projects');
  assert.equal(list.body.projects[0].chats.length, 0);
  assert.equal(list.body.projects[0].unavailable, 1);
  assert.equal((await app.request('GET', `/api/projects/${project.id}/chat?agent=alpha&key=${encodeURIComponent(KEY_1)}&sessionId=${SID_1}`)).status, 409);
  const staleAdd = await app.post(`/api/projects/${project.id}/chats`, {
    agent: 'alpha', key: KEY_1, sessionId: SID_1, rev,
  });
  assert.equal(staleAdd.status, 409);
  // Revalidar y sustituir la referencia con el sessionId nuevo sí es posible.
  const refreshed = await app.post(`/api/projects/${project.id}/chats`, {
    agent: 'alpha', key: KEY_1, sessionId: SID_2, rev,
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(refreshed.body.added, true);
  list = await app.request('GET', '/api/projects');
  assert.equal(list.body.projects[0].chats.length, 1);
  assert.equal(list.body.projects[0].chats[0].sessionId, SID_2);

  // Agente desconectado: no se puede verificar; se marca vista parcial.
  link.connected = false;
  const currentRev = refreshed.body.project.rev;
  const offline = await app.request('GET', '/api/projects');
  assert.equal(offline.body.projects[0].chats.length, 0);
  assert.equal(offline.body.projects[0].unavailable, 1);
  assert.equal(offline.body.partial, true);
  const offlineDetail = await app.request('GET', `/api/projects/${project.id}`);
  assert.equal(offlineDetail.body.partial, true);
  assert.equal(offlineDetail.body.project.chats.length, 0);
  const offlineAdd = await app.post(`/api/projects/${project.id}/chats`, {
    agent: 'alpha', key: KEY_2, sessionId: SID_2, rev: currentRev,
  });
  assert.equal(offlineAdd.status, 503);
  link.connected = true;
});

test('revocation during an artifact read withholds the whole chat and its files', async t => {
  const row = makeRow(KEY_1, SID_1, { label: 'No filtrar' });
  let revoked = false;
  const link = makeLink('alpha', {
    describe: () => row,
    artifacts: () => [{ id: 'secret-file', title: 'No debe salir.pdf', download: { mode: 'bytes' }, sessionKey: KEY_1 }],
    onArtifacts() {
      if (!revoked) {
        revoked = true;
        app.users[0].allowedAgents = [];
      }
    },
  });
  const app = await fixture(t, { links: [link], claims: [{ user: 'ana', agent: 'alpha', row }] });
  const project = await newProject(app);
  await app.post(`/api/projects/${project.id}/chats`, { agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: 1 });

  const detail = await app.request('GET', `/api/projects/${project.id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.project.chats, []);
  assert.equal(detail.body.project.unavailable, 1);
  assert.equal(JSON.stringify(detail.body).includes('No debe salir'), false);
});

test('artifact listing filters unsupported, foreign and duplicate files and keeps delivery shape', async t => {
  const row = makeRow(KEY_1, SID_1, { label: 'Entregables' });
  const link = makeLink('alpha', {
    describe: () => row,
    artifacts: () => [
      { id: 'ok', title: 'Bueno.pdf', download: { mode: 'bytes' }, sessionKey: KEY_1, messageSeq: 2 },
      { id: 'url', title: 'Enlace.xlsx', download: { mode: 'url' }, sessionKey: KEY_1, messageSeq: 3 },
      { id: 'unsupported', title: 'Sin modo.pdf', download: { mode: 'unsupported' }, sessionKey: KEY_1 },
      { id: 'foreign', title: 'Ajeno.pdf', download: { mode: 'bytes' }, sessionKey: KEY_2 },
      { id: 'empty', title: 'Vacío', download: {} },
      { id: 'ok', title: 'Duplicado.pdf', download: { mode: 'url' }, sessionKey: KEY_1, messageSeq: 4 },
    ],
  });
  const documents = {
    granted: () => true,
    localArtifacts: () => [{ id: 'doc', title: 'Doc local.docx', createdAt: NOW - 10 }],
  };
  const app = await fixture(t, { links: [link], documents, claims: [{ user: 'ana', agent: 'alpha', row }] });
  const project = await newProject(app);
  await app.post(`/api/projects/${project.id}/chats`, { agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: 1 });
  const detail = await app.request('GET', `/api/projects/${project.id}`);
  const files = detail.body.project.chats[0].files;
  const ids = files.map(item => item.file.id);
  assert.deepEqual([...ids].sort(), ['doc', 'ok', 'url']);
  assert.equal(new Set(ids).size, ids.length);
  for (const item of files) {
    assert.equal(item.agent, 'alpha');
    assert.equal(item.key, KEY_1);
    assert.equal(item.sessionId, SID_1);
    assert.equal(item.title, 'Entregables');
    assert.equal(typeof item.canDownload, 'boolean');
    assert.equal(typeof item.file.title, 'string');
    assert.equal(['agent', 'document'].includes(item.file.source), true);
  }
});

test('agents must belong to the account and decisions keep revision control', async t => {
  const app = await fixture(t, { links: [makeLink('alpha', { describe: () => null })], claims: [] });
  const project = await newProject(app);
  assert.equal((await app.post(`/api/projects/${project.id}/agents`, { agents: ['alpha', 'gamma'], rev: 1 })).status, 403);
  assert.equal((await app.post(`/api/projects/${project.id}/agents`, { agents: 'alpha', rev: 1 })).status, 400);
  assert.equal((await app.post(`/api/projects/${project.id}/agents`, { agents: Array.from({ length: 21 }, () => 'alpha'), rev: 1 })).status, 400);
  const ok = await app.post(`/api/projects/${project.id}/agents`, { agents: ['alpha', 'alpha'], rev: 1 });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.project.agents, ['alpha']);
  const rev = ok.body.project.rev;

  assert.equal((await app.post(`/api/projects/${project.id}/decisions`, { text: '', rev })).status, 400);
  assert.equal((await app.post(`/api/projects/${project.id}/decisions`, { text: 'x'.repeat(1001), rev })).status, 400);
  const added = await app.post(`/api/projects/${project.id}/decisions`, { text: 'Primera\nSegunda', rev });
  assert.equal(added.status, 201);
  assert.equal(added.body.project.decisions[0].text, 'Primera\nSegunda');
  assert.equal(added.body.project.rev, rev + 1);
  // Rev obsoleta: conflicto explícito y sin cambios.
  const stale = await app.post(`/api/projects/${project.id}/decisions`, { text: 'Otra', rev });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'REVISION_CONFLICT');
  const detail = await app.request('GET', `/api/projects/${project.id}`);
  assert.equal(detail.body.project.decisions.length, 1);
  assert.equal(detail.body.project.decisions[0].text, 'Primera\nSegunda');
  assert.equal((await app.post(`/api/projects/${project.id}/decisions/remove`, { id: 'no-existe', rev: rev + 1 })).status, 404);
});

test('CSRF guard rejects untyped, cross-site, wrong-origin and oversized mutations', async t => {
  const app = await fixture(t, { links: [], claims: [] });
  const project = await newProject(app);
  const endpoint = `/api/projects/${project.id}/rename`;
  const good = { name: 'Renombrado', rev: 1 };

  const noHeader = await app.request('POST', endpoint, { body: good });
  assert.equal(noHeader.status, 403);
  const noJson = await app.post(endpoint, good, { contentType: 'text/plain' });
  assert.equal(noJson.status, 403);
  const crossSite = await app.post(endpoint, good, { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossSite.status, 403);
  const sameSite = await app.post(endpoint, good, { headers: { 'sec-fetch-site': 'same-site' } });
  assert.equal(sameSite.status, 403);
  const evilOrigin = await app.post(endpoint, good, { headers: { origin: 'https://evil.test' } });
  assert.equal(evilOrigin.status, 403);
  const oversized = await app.post(endpoint, { ...good, padding: 'x'.repeat(17000) });
  assert.equal(oversized.status, 413);

  const ok = await app.post(endpoint, good, { headers: { 'sec-fetch-site': 'same-origin', origin: app.base } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.project.name, 'Renombrado');

  // Public tenants never get the routes.
  const tenant = await fixture(t, { links: [], claims: [], publicTenant: {} });
  assert.equal((await tenant.request('GET', '/api/projects')).status, 403);
  assert.equal((await tenant.post('/api/projects', { name: 'No' })).status, 403);
  assert.equal(fs.existsSync(path.join(tenant.dataDir, 'hub-projects.json')), false);
});

test('validation and fail-closed store handling', async t => {
  const app = await fixture(t, { links: [], claims: [] });
  for (const name of ['', ' ', 'x'.repeat(81), 'a\nb', 'a\u202eb']) {
    assert.equal((await app.post('/api/projects', { name })).status, 400, JSON.stringify(name));
  }
  const project = await newProject(app, 'Válido');
  assert.equal((await app.post(`/api/projects/${project.id}/rename`, { name: '', rev: 1 })).status, 400);
  assert.equal((await app.post(`/api/projects/${project.id}/rename`, { name: 'Ok' })).status, 400);
  assert.equal((await app.post(`/api/projects/${project.id}/rename`, { name: 'Ok', rev: 99 })).status, 409);
  assert.equal((await app.request('GET', '/api/projects/no-such-id')).status, 404);

  // Un fichero manipulable o corrupto se rechaza sin sobrescribirlo.
  const file = path.join(app.dataDir, 'hub-projects.json');
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{roto', { mode: 0o600 });
  const broken = await app.request('GET', '/api/projects');
  assert.equal(broken.status, 503);
  assert.equal(fs.readFileSync(file, 'utf8'), '{roto');
  fs.writeFileSync(file, original, { mode: 0o600 });
  fs.chmodSync(file, 0o644);
  const loose = await app.request('GET', '/api/projects');
  assert.equal(loose.status, 503);
  assert.notEqual(fs.statSync(file).mode & 0o077, 0);
  fs.chmodSync(file, 0o600);
  assert.equal((await app.request('GET', '/api/projects')).status, 200);

  // Un fichero ajeno en dataDir no se toca.
  const other = path.join(app.dataDir, 'otra-cosa.json');
  fs.writeFileSync(other, '{"keep":true}', { mode: 0o600 });
  await app.post(`/api/projects/${project.id}/rename`, { name: 'Otro nombre', rev: 1 });
  assert.equal(fs.readFileSync(other, 'utf8'), '{"keep":true}');
});

test('concurrent writes serialize without lost updates and same-project edits conflict', async t => {
  const app = await fixture(t, { links: [], claims: [] });

  // 12 creaciones simultáneas de la misma cuenta: todas persisten.
  const created = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    app.post('/api/projects', { name: 'Proyecto ' + index })));
  assert.equal(created.every(response => response.status === 201), true);
  const ids = created.map(response => response.body.project.id);
  assert.equal(new Set(ids).size, 12);
  const list = await app.request('GET', '/api/projects');
  assert.equal(list.body.projects.length, 12);
  assert.deepEqual([...list.body.projects.map(item => item.id)].sort(), [...ids].sort());
  const file = path.join(app.dataDir, 'hub-projects.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.accounts.ana.projects.length, 12);
  assert.equal(fs.readdirSync(app.dataDir).some(name => name.endsWith('.tmp')), false);

  // Cinco renombres simultáneos con la misma revisión: solo uno gana.
  const target = ids[0];
  const renames = await Promise.all(Array.from({ length: 5 }, (_, index) =>
    app.post(`/api/projects/${target}/rename`, { name: 'Ganador ' + index, rev: 1 })));
  const winners = renames.filter(response => response.status === 200);
  const conflicts = renames.filter(response => response.status === 409);
  assert.equal(winners.length, 1);
  assert.equal(conflicts.length, 4);
  assert.equal(conflicts.every(response => response.body.code === 'REVISION_CONFLICT'), true);
  const afterRename = await app.request('GET', `/api/projects/${target}`);
  assert.equal(afterRename.body.project.rev, 2);
  assert.equal(afterRename.body.project.name, winners[0].body.project.name);

  // Dos altas simultáneas de chats distintos con la misma revisión: una gana.
  const row = makeRow(KEY_1, SID_1);
  const row2 = makeRow(KEY_2, SID_2);
  const link = makeLink('alpha', {
    describe: key => (key === KEY_1 ? row : row2),
    artifacts: () => [],
  });
  app.links.set('alpha', link);
  app.access.recordRows(link, [row, row2]);
  app.access.claim('ana', link, KEY_1);
  app.access.claim('ana', link, KEY_2);
  // La cuenta ana necesita permiso (ya lo tiene) y las filas visibles para authorize.
  const addOne = await app.post(`/api/projects/${target}/chats`, { agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: 2 });
  assert.equal(addOne.status, 200, JSON.stringify(addOne.body));
  const rev3 = addOne.body.project.rev;
  const both = await Promise.all([
    app.post(`/api/projects/${target}/chats`, { agent: 'alpha', key: KEY_1, sessionId: SID_1, rev: rev3 }),
    app.post(`/api/projects/${target}/chats`, { agent: 'alpha', key: KEY_2, sessionId: SID_2, rev: rev3 }),
  ]);
  // La primera es idempotente (no cambia rev); la segunda añade. Ambas pueden
  // completarse sin perder el chat nuevo; si compiten por la misma rev, una
  // recibe conflicto.
  assert.equal(both.every(response => [200, 409].includes(response.status)), true);
  assert.equal(both.some(response => response.status === 200), true);
  const finalDetail = await app.request('GET', `/api/projects/${target}`);
  assert.equal(finalDetail.body.project.chats.length, 2);

  // Mutaciones simultáneas de proyectos distintos: ninguna se pierde.
  const others = ids.slice(1);
  const decisions = await Promise.all(others.map((id, index) =>
    app.post(`/api/projects/${id}/decisions`, { text: 'Decisión ' + index, rev: 1 })));
  assert.equal(decisions.every(response => response.status === 201), true);
  const finalList = await app.request('GET', '/api/projects');
  const byId = new Map(finalList.body.projects.map(item => [item.id, item]));
  for (const id of others) {
    assert.equal(byId.get(id).rev, 2);
    assert.equal(byId.get(id).decisionsCount, 1);
  }
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).accounts.ana.projects.length, 12);
});

test('mount fails closed without required dependencies', () => {
  assert.throws(() => mountProjects({}, {}), /faltan dependencias/);
  assert.throws(() => mountProjects({}, { dataDir: '/tmp' }), /faltan dependencias/);
});
