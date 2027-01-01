'use strict';

// Private per-account project groupings for the Hub.
//
// The store only keeps account-authored metadata (project name, agent ids and
// decision notes) plus opaque chat references {agent, key, sessionId}. Chat
// titles, message text and file contents are never persisted here. Every time
// a reference is listed, linked or used to navigate, the current account ACL
// and the live Gateway sessionId are checked again.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { artifactMediaKind, htmlArtifact } = require('./artifact-routes');

const PREFIX = '/api/projects';
const FILE = 'hub-projects.json';
const VERSION = 1;
const MAX_PROJECTS = 40;
const MAX_CHATS = 50;
const MAX_DECISIONS = 50;
const MAX_AGENTS = 20;
const MAX_NAME = 80;
const MAX_DECISION = 1000;
const MAX_BODY = 16384;
const MAX_STORE = 4 * 1024 * 1024;
const MAX_FILES = 40;

const AGENT_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const PROJECT_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SESSION_RE = /^[^\s\u0000-\u001f\u007f]{1,180}$/u;
const NAME_CTRL = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const DECISION_CTRL = /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const ID_CTRL = /[\u0000-\u001f\u007f]/;

class ProjectsError extends Error {
  constructor(status, message, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const fail = (status, message, code = '') => { throw new ProjectsError(status, message, code); };

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validAgent = value => typeof value === 'string' && AGENT_RE.test(value);
const validProjectId = value => typeof value === 'string' && PROJECT_RE.test(value);
const validSessionId = value => typeof value === 'string' && SESSION_RE.test(value);
const validKey = value => typeof value === 'string' && value.length > 0 && value.length <= 1024
  && value.trim() === value && !ID_CTRL.test(value);
const validOpaqueId = value => typeof value === 'string' && value.length > 0 && value.length <= 300
  && value.trim() === value && !ID_CTRL.test(value);
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
const plain = (value, max) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  : '';
const fileName = value => plain(String(value || '').split(/[\\/]/u).at(-1), 180) || 'Archivo';

function cleanName(value) {
  if (typeof value !== 'string') fail(400, 'El nombre del proyecto no es válido');
  const name = value.trim();
  if (!name || name.length > MAX_NAME || NAME_CTRL.test(name)) {
    fail(400, 'El nombre debe tener entre 1 y 80 caracteres válidos');
  }
  return name;
}
function cleanDecision(value) {
  if (typeof value !== 'string') fail(400, 'La decisión no es válida');
  const text = value.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').trim();
  if (!text || text.length > MAX_DECISION || DECISION_CTRL.test(text)) {
    fail(400, 'La decisión debe tener entre 1 y 1000 caracteres válidos');
  }
  return text;
}

function validChatRef(ref) {
  return isObject(ref) && validAgent(ref.agent) && validKey(ref.key)
    && validSessionId(ref.sessionId) && timestamp(ref.addedAt);
}
function validShapeRef(ref) {
  return isObject(ref) && validAgent(ref.agent) && validKey(ref.key) && validSessionId(ref.sessionId);
}
function validDecision(row) {
  return isObject(row) && validProjectId(row.id) && typeof row.text === 'string'
    && row.text.length > 0 && row.text.length <= MAX_DECISION && !DECISION_CTRL.test(row.text)
    && timestamp(row.createdAt);
}
function validProject(row) {
  if (!isObject(row) || !validProjectId(row.id) || typeof row.name !== 'string'
      || !row.name || row.name.length > MAX_NAME || NAME_CTRL.test(row.name)) return false;
  if (!Number.isSafeInteger(row.rev) || row.rev < 1 || !timestamp(row.createdAt) || !timestamp(row.updatedAt)) return false;
  if (!Array.isArray(row.agents) || row.agents.length > MAX_AGENTS || new Set(row.agents).size !== row.agents.length
      || !row.agents.every(validAgent)) return false;
  if (!Array.isArray(row.chats) || row.chats.length > MAX_CHATS || !row.chats.every(validChatRef)) return false;
  if (new Set(row.chats.map(chat => chat.agent + '\u0000' + chat.key)).size !== row.chats.length) return false;
  if (!Array.isArray(row.decisions) || row.decisions.length > MAX_DECISIONS
      || !row.decisions.every(validDecision)) return false;
  if (new Set(row.decisions.map(item => item.id)).size !== row.decisions.length) return false;
  return true;
}
function validStore(data) {
  if (!isObject(data) || data.version !== VERSION || !isObject(data.accounts)) return false;
  for (const [owner, account] of Object.entries(data.accounts)) {
    if (typeof owner !== 'string' || !owner || owner.length > 120 || !isObject(account)) return false;
    if (!Array.isArray(account.projects) || account.projects.length > MAX_PROJECTS) return false;
    if (!account.projects.every(validProject)) return false;
    if (new Set(account.projects.map(item => item.id)).size !== account.projects.length) return false;
  }
  return true;
}

function mountProjects(app, deps = {}) {
  const { dataDir, requireAuth, access, getLink, documents, sessionKind, activityAt, originAllowed, publicTenant } = deps;
  if (!dataDir || typeof requireAuth !== 'function' || !access || typeof getLink !== 'function'
      || typeof access.authorize !== 'function' || typeof access.canAgent !== 'function'
      || typeof access.validRow !== 'function') {
    throw new Error('mountProjects: faltan dependencias (dataDir, requireAuth, access, getLink)');
  }
  const clock = typeof deps.now === 'function' ? deps.now : Date.now;
  const storeFile = path.join(dataDir, FILE);
  let queue = Promise.resolve();

  function serialize(task) {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  function ensureDirectory() {
    let stat;
    try { stat = fs.statSync(dataDir); }
    catch (error) {
      if (error.code === 'ENOENT') {
        try { fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); return; }
        catch { fail(503, 'No se pudieron preparar los proyectos'); }
      }
      fail(503, 'No se pudieron leer los proyectos guardados');
    }
    if (!stat.isDirectory()) fail(503, 'No se pudieron leer los proyectos guardados');
  }

  function readStore() {
    ensureDirectory();
    let stat;
    try { stat = fs.lstatSync(storeFile); }
    catch (error) {
      if (error.code === 'ENOENT') return { version: VERSION, accounts: {} };
      fail(503, 'No se pudieron leer los proyectos guardados');
    }
    try {
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > MAX_STORE) {
        fail(503, 'No se pudieron leer los proyectos guardados');
      }
      const data = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      if (!validStore(data)) fail(503, 'No se pudieron leer los proyectos guardados');
      return data;
    } catch (error) {
      if (error instanceof ProjectsError) throw error;
      fail(503, 'No se pudieron leer los proyectos guardados');
    }
  }

  function writeStore(data) {
    const content = JSON.stringify(data);
    if (Buffer.byteLength(content) > MAX_STORE) fail(409, 'Los proyectos guardados han alcanzado su límite');
    const temp = storeFile + '.' + crypto.randomUUID() + '.tmp';
    let fd, renamed = false;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); fd = undefined; }
      fs.renameSync(temp, storeFile);
      renamed = true;
      try {
        const dir = fs.openSync(dataDir, fs.constants.O_RDONLY);
        try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
      } catch { /* The rename is already durable for the file itself. */ }
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      if (!renamed) { try { fs.unlinkSync(temp); } catch {} }
      if (error instanceof ProjectsError) throw error;
      fail(503, 'No se pudieron guardar los proyectos');
    }
  }

  function accountProjects(data, owner, create = false) {
    let account = data.accounts[owner];
    if (!account) {
      if (!create) return [];
      account = data.accounts[owner] = { projects: [] };
    }
    return account.projects;
  }
  function findProject(data, owner, id) {
    if (!validProjectId(id)) fail(404, 'No se encontró el proyecto');
    const project = accountProjects(data, owner).find(item => item.id === id);
    if (!project) fail(404, 'No se encontró el proyecto');
    return project;
  }
  function requireRevision(value) {
    if (!Number.isSafeInteger(value) || value < 1) fail(400, 'Falta la revisión del proyecto');
    return value;
  }
  function checkRevision(project, value) {
    requireRevision(value);
    if (project.rev !== value) {
      fail(409, 'El proyecto ha cambiado. Actualiza antes de guardar.', 'REVISION_CONFLICT');
    }
  }
  function touch(project) {
    project.rev += 1;
    project.updatedAt = Math.max(clock(), project.updatedAt + 1);
  }

  function visibleAgents(owner, project) {
    return project.agents.filter(agent => {
      try { return access.canAgent(owner, agent) && !!getLink(agent); } catch { return false; }
    });
  }
  function metaView(owner, project) {
    return {
      id: project.id,
      name: project.name,
      agents: visibleAgents(owner, project),
      decisionsCount: project.decisions.length,
      rev: project.rev,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    };
  }
  function storedView(owner, project) {
    return {
      ...metaView(owner, project),
      decisions: project.decisions.map(item => ({ id: item.id, text: item.text, createdAt: item.createdAt })),
    };
  }

  const fast = (promise, ms) => {
    let timer;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), Math.max(1, ms));
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const remaining = (deadline, cap) => {
    if (!deadline) return cap;
    return Math.max(1, Math.min(cap, deadline - clock()));
  };
  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(items.length, limit) }, async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        out[index] = await fn(items[index], index);
      }
    });
    await Promise.all(workers);
    return out;
  }

  // Revalidates one opaque reference. Returns a discriminated status so the
  // caller can distinguish definitive revocation from transient unavailability.
  async function inspectRef(owner, ref, deadline) {
    if (!validShapeRef(ref)) return { status: 'invalid' };
    const link = getLink(ref.agent);
    if (!link) return { status: 'revoked' };
    try { if (!access.canAgent(owner, ref.agent)) return { status: 'revoked' }; }
    catch { return { status: 'revoked' }; }
    if (link.connected === false) return { status: 'unavailable' };
    if (deadline && clock() >= deadline) return { status: 'timeout' };
    try {
      if (!await fast(access.authorize(owner, link, ref.key), remaining(deadline, 3200))) return { status: 'revoked' };
      if (typeof access.canKnown === 'function' && !access.canKnown(owner, link, ref.key)) return { status: 'revoked' };
      if (deadline && clock() >= deadline) return { status: 'timeout' };
      const result = await fast(Promise.resolve().then(() => link.req('sessions.describe', { key: ref.key }, 3000)), remaining(deadline, 3200));
      if (!result?.ok) return { status: 'unavailable' };
      const row = result.payload?.session;
      if (!row || !access.validRow(link, ref.key, row)) return { status: 'changed' };
      if (!validSessionId(row.sessionId) || row.sessionId !== ref.sessionId) return { status: 'changed' };
      if (typeof sessionKind === 'function' && sessionKind(row) !== 'session') return { status: 'changed' };
      try { if (!access.canAgent(owner, ref.agent)) return { status: 'revoked' }; } catch { return { status: 'revoked' }; }
      if (typeof access.canKnown === 'function' && !access.canKnown(owner, link, ref.key)) return { status: 'revoked' };
      if (!await fast(access.authorize(owner, link, ref.key), remaining(deadline, 3200))) return { status: 'revoked' };
      const updated = typeof activityAt === 'function'
        ? activityAt(row)
        : Math.max(row.lastActivityAt || 0, row.lastInteractionAt || 0, row.updatedAt || 0) || 0;
      return {
        status: 'ok',
        link,
        row,
        title: plain(row.label || row.displayName, 180) || 'Conversación sin título',
        updatedAt: timestamp(updated) ? updated : 0,
      };
    } catch (error) {
      return { status: error?.code === 'TIMEOUT' ? 'timeout' : 'unavailable' };
    }
  }

  function fileEntry(value, ref, local = false) {
    if (!isObject(value) || !validOpaqueId(value.id)) return null;
    if (!local && !['bytes', 'url'].includes(value.download?.mode)) return null;
    if (value.sessionKey && value.sessionKey !== ref.key) return null;
    const mediaKind = !local ? artifactMediaKind(value.mimeType) : null;
    const source = local ? 'document' : 'agent';
    return {
      id: value.id,
      title: fileName(value.fileName || value.title),
      source,
      ...(mediaKind ? { mediaKind } : {}),
      ...(!local && htmlArtifact(value) ? { htmlPreview: true } : {}),
      ...(validOpaqueId(value.runId) && !local ? { runId: value.runId } : {}),
      ...(Number.isSafeInteger(value.messageSeq) && value.messageSeq > 0 ? { order: value.messageSeq } : {}),
      ...(timestamp(value.createdAt) && local ? { at: value.createdAt } : {}),
    };
  }

  async function readFiles(owner, ref, first, deadline) {
    // Re-read the canonical transcript before and after the artifact query.
    if (deadline && clock() >= deadline) return { files: [], partial: true, timeout: true };
    const { link, row, title, updatedAt } = first;
    let local = [];
    try {
      local = documents?.localArtifacts
        ? documents.localArtifacts({ user: owner }, { id: ref.agent, link, key: ref.key, row }) || []
        : [];
    } catch { local = []; }
    let remote = null;
    let partial = false;
    try {
      const result = await fast(
        Promise.resolve().then(() => link.req('artifacts.list', {
          sessionKey: ref.key,
          agentId: link.cfg?.gatewayAgentId || 'main',
          messageRole: 'assistant',
        }, 2800)),
        remaining(deadline, 3000),
      );
      if (result?.ok && Array.isArray(result.payload?.artifacts)) {
        remote = result.payload.artifacts;
        if (result.payload.omittedOversized || result.payload.nextCursor) partial = true;
      } else {
        partial = true;
      }
    } catch { partial = true; }

    const after = await inspectRef(owner, ref, clock() + 3000);
    if (['revoked', 'changed', 'invalid'].includes(after.status)) {
      return { gone: true, status: after.status, files: [], partial: false };
    }
    if (after.status !== 'ok') partial = true;
    const entries = [
      ...local.map(value => fileEntry(value, ref, true)),
      ...(remote || []).map(value => fileEntry(value, ref, false)),
    ].filter(Boolean);
    const unique = [...new Map(entries.map(value => [value.id, value])).values()];
    unique.sort((a, b) => (b.at || 0) - (a.at || 0) || (b.order || 0) - (a.order || 0));
    const canDownload = typeof documents?.granted === 'function'
      ? documents.granted(owner, ref.agent) === true
      : false;
    const files = unique.slice(0, MAX_FILES).map(file => ({
      agent: ref.agent,
      key: ref.key,
      sessionId: ref.sessionId,
      title,
      updatedAt,
      file,
      canDownload,
    }));
    if (unique.length > MAX_FILES) partial = true;
    return { files, partial };
  }

  async function projectListView(owner, project, deadline) {
    const chats = [];
    let unavailable = 0;
    let partial = false;
    const results = await mapLimit(project.chats, 4, ref => inspectRef(owner, ref, deadline));
    for (let index = 0; index < project.chats.length; index++) {
      const ref = project.chats[index];
      const result = results[index];
      if (result.status === 'ok') {
        chats.push({
          agent: ref.agent,
          key: ref.key,
          sessionId: ref.sessionId,
          title: result.title,
          updatedAt: result.updatedAt,
        });
      } else {
        unavailable++;
        if (result.status === 'unavailable' || result.status === 'timeout') partial = true;
      }
    }
    chats.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      ...metaView(owner, project),
      chats,
      unavailable,
      partial,
    };
  }

  async function projectDetailView(owner, project, deadline) {
    const chats = [];
    let unavailable = 0;
    let partial = false;
    const results = await mapLimit(project.chats, 3, async ref => {
      const first = await inspectRef(owner, ref, deadline);
      if (first.status !== 'ok') return { status: first.status };
      const files = await readFiles(owner, ref, first, deadline);
      if (files.gone) return { status: files.status };
      return { status: 'ok', first, files: files.files, filesPartial: files.partial };
    });
    for (let index = 0; index < project.chats.length; index++) {
      const ref = project.chats[index];
      const result = results[index];
      if (result.status !== 'ok') {
        unavailable++;
        if (result.status === 'unavailable' || result.status === 'timeout') partial = true;
        continue;
      }
      if (result.filesPartial) partial = true;
      chats.push({
        agent: ref.agent,
        key: ref.key,
        sessionId: ref.sessionId,
        title: result.first.title,
        updatedAt: result.first.updatedAt,
        files: result.files,
        partial: result.filesPartial,
      });
    }
    chats.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      ...storedView(owner, project),
      chats,
      unavailable,
      partial,
    };
  }

  function mutationGuard(req) {
    if (req.get('x-hub-projects') !== '1' || !req.is('application/json') || !sameOrigin(req)) {
      fail(403, 'La solicitud no procede del HUB');
    }
    const length = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(length) && length > MAX_BODY) fail(413, 'La solicitud es demasiado grande');
    let encoded;
    try { encoded = JSON.stringify(req.body ?? {}); } catch { fail(400, 'Petición inválida'); }
    if (Buffer.byteLength(encoded) > MAX_BODY) fail(413, 'La solicitud es demasiado grande');
    if (!isObject(req.body)) fail(400, 'Petición inválida');
    return req.body;
  }
  function sameOrigin(req) {
    if (typeof originAllowed === 'function') {
      try { if (!originAllowed(req)) return false; } catch { return false; }
    }
    const site = req.get('sec-fetch-site');
    if (site && !['same-origin', 'none'].includes(site)) return false;
    const origin = req.get('origin');
    if (!origin) return true;
    try {
      const actual = new URL(origin);
      if (!['http:', 'https:'].includes(actual.protocol) || actual.username || actual.password
          || actual.pathname !== '/' || actual.search || actual.hash) return false;
      const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim() : '';
      const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase() : '';
      const host = forwardedHost || req.headers.host;
      const protocol = forwardedProto || (req.socket?.encrypted ? 'https' : 'http');
      if (!host || !['http', 'https'].includes(protocol)) return false;
      const expected = new URL(`${protocol}://${host}`);
      return actual.origin === expected.origin;
    } catch { return false; }
  }

  function guard(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (publicTenant) return res.status(403).json({ error: 'Proyectos no está disponible en este Hub' });
    next();
  }
  function respond(res, fn) {
    return Promise.resolve().then(fn).catch(error => {
      if (error instanceof ProjectsError) {
        return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
      }
      console.error('[projects] request failed:', error?.code || error?.name || 'Error');
      return res.status(503).json({ error: 'No se pudo completar la operación con los proyectos.' });
    });
  }

  // --- Routes -------------------------------------------------------------

  app.get(PREFIX, requireAuth, guard, (req, res) => respond(res, async () => {
    const owner = req.user;
    const data = readStore();
    const projects = accountProjects(data, owner).slice();
    const deadline = clock() + 6500;
    const views = await mapLimit(projects, 3, project => projectListView(owner, project, deadline));
    res.json({
      projects: views,
      partial: views.some(project => project.partial),
      checkedAt: clock(),
    });
  }));

  app.get(PREFIX + '/:id', requireAuth, guard, (req, res) => respond(res, async () => {
    const owner = req.user;
    const data = readStore();
    const project = findProject(data, owner, req.params.id);
    const deadline = clock() + 8000;
    const view = await projectDetailView(owner, project, deadline);
    res.json({ project: view, partial: view.partial, checkedAt: clock() });
  }));

  app.get(PREFIX + '/:id/chat', requireAuth, guard, (req, res) => respond(res, async () => {
    const owner = req.user;
    const { agent, key, sessionId } = req.query;
    if (!validAgent(agent) || !validKey(key) || !validSessionId(sessionId)) {
      fail(400, 'Conversación inválida');
    }
    const data = readStore();
    const project = findProject(data, owner, req.params.id);
    const ref = project.chats.find(chat => chat.agent === agent && chat.key === key && chat.sessionId === sessionId);
    if (!ref) fail(404, 'La conversación ya no está en este proyecto');
    const result = await inspectRef(owner, ref, clock() + 9000);
    if (result.status === 'ok') {
      return res.json({
        ok: true,
        chat: { agent: ref.agent, key: ref.key, sessionId: ref.sessionId, title: result.title, updatedAt: result.updatedAt },
      });
    }
    if (result.status === 'revoked' || result.status === 'invalid') fail(403, 'Esta conversación no está disponible');
    if (result.status === 'changed') fail(409, 'La conversación ha cambiado. Actualiza el proyecto.');
    fail(503, 'No se pudo verificar la conversación con el agente');
  }));

  app.post(PREFIX, requireAuth, guard, (req, res) => respond(res, async () => {
    const body = mutationGuard(req);
    const name = cleanName(body.name);
    const owner = req.user;
    const project = await serialize(() => {
      const data = readStore();
      const projects = accountProjects(data, owner, true);
      if (projects.length >= MAX_PROJECTS) fail(409, 'Ya tienes el máximo de proyectos');
      const now = clock();
      const next = {
        id: crypto.randomUUID(),
        name,
        agents: [],
        chats: [],
        decisions: [],
        createdAt: now,
        updatedAt: now,
        rev: 1,
      };
      projects.push(next);
      writeStore(data);
      return storedView(owner, next);
    });
    res.status(201).json({ ok: true, project });
  }));

  app.post(PREFIX + '/:id/rename', requireAuth, guard, (req, res) => respond(res, async () => {
    const body = mutationGuard(req);
    const name = cleanName(body.name);
    const rev = requireRevision(body.rev);
    const owner = req.user;
    const project = await serialize(() => {
      const data = readStore();
      const found = findProject(data, owner, req.params.id);
      checkRevision(found, rev);
      found.name = name;
      touch(found);
      writeStore(data);
      return storedView(owner, found);
    });
    res.json({ ok: true, project });
  }));

  app.post(PREFIX + '/:id/agents', requireAuth, guard, (req, res) => respond(res, async () => {
    const body = mutationGuard(req);
    if (!Array.isArray(body.agents) || body.agents.length > MAX_AGENTS || !body.agents.every(validAgent)) {
      fail(400, 'Lista de agentes inválida');
    }
    const agents = [...new Set(body.agents)];
    const rev = requireRevision(body.rev);
    const owner = req.user;
    // Account isolation first: another account's project is always a 404.
    findProject(readStore(), owner, req.params.id);
    for (const agent of agents) {
      if (!getLink(agent) || !access.canAgent(owner, agent)) fail(403, 'Algún agente no está disponible para tu cuenta');
    }
    const project = await serialize(() => {
      const data = readStore();
      const found = findProject(data, owner, req.params.id);
      checkRevision(found, rev);
      for (const agent of agents) {
        if (!getLink(agent) || !access.canAgent(owner, agent)) fail(403, 'Algún agente no está disponible para tu cuenta');
      }
      found.agents = agents;
      touch(found);
      writeStore(data);
      return storedView(owner, found);
    });
    res.json({ ok: true, project });
  }));

  app.post(PREFIX + '/:id/chats', requireAuth, guard, (req, res) => respond(res, async () => {
    const body = mutationGuard(req);
    const { agent, key, sessionId } = body;
    if (!validAgent(agent) || !validKey(key) || !validSessionId(sessionId)) fail(400, 'Conversación inválida');
    const rev = requireRevision(body.rev);
    const owner = req.user;
    // Account isolation and revision check before contacting the Gateway.
    checkRevision(findProject(readStore(), owner, req.params.id), rev);
    // Validate with the live Gateway and the account ACL before taking the write lock.
    const checked = await inspectRef(owner, { agent, key, sessionId }, clock() + 9000);
    if (checked.status === 'revoked' || checked.status === 'invalid') fail(403, 'No tienes acceso a esta conversación');
    if (checked.status === 'changed') fail(409, 'La conversación ha cambiado. Recarga el chat antes de vincularlo.', 'SESSION_CHANGED');
    if (checked.status !== 'ok') fail(503, 'No se pudo verificar la conversación con el agente');
    const result = await serialize(() => {
      const data = readStore();
      const found = findProject(data, owner, req.params.id);
      checkRevision(found, rev);
      // Recheck synchronously inside the critical section: a concurrent ACL
      // revocation wins and no stale reference is stored.
      const link = getLink(agent);
      if (!link || !access.canAgent(owner, agent)) fail(403, 'No tienes acceso a esta conversación');
      if (typeof access.canKnown === 'function' && !access.canKnown(owner, link, key)) fail(403, 'No tienes acceso a esta conversación');
      if (!access.validRow(link, key, checked.row) || checked.row.sessionId !== sessionId) fail(409, 'La conversación ha cambiado. Recarga el chat antes de vincularlo.', 'SESSION_CHANGED');
      const existing = found.chats.find(chat => chat.agent === agent && chat.key === key);
      if (existing && existing.sessionId === sessionId) {
        return { added: false, project: storedView(owner, found) };
      }
      const now = clock();
      if (existing) {
        existing.sessionId = sessionId;
        existing.addedAt = now;
      } else {
        if (found.chats.length >= MAX_CHATS) fail(409, 'Ya hay el máximo de conversaciones en este proyecto');
        found.chats.push({ agent, key, sessionId, addedAt: now });
      }
      if (!found.agents.includes(agent)) {
        if (found.agents.length >= MAX_AGENTS) fail(409, 'Ya hay el máximo de agentes en este proyecto');
        found.agents.push(agent);
      }
      touch(found);
      writeStore(data);
      return { added: true, project: storedView(owner, found) };
    });
    res.json({
      ok: true,
      ...result,
      chat: { agent, key, sessionId, title: checked.title, updatedAt: checked.updatedAt },
    });
  }));

  app.post(PREFIX + '/:id/chats/remove', requireAuth, guard, (req, res) => respond(res, async () => {
    const body = mutationGuard(req);
    const { agent, key, sessionId } = body;
    if (!validAgent(agent) || !validKey(key) || !validSessionId(sessionId)) fail(400, 'Conversación inválida');
    const rev = requireRevision(body.rev);
    const owner = req.user;
    const project = await serialize(() => {
      const data = readStore();
      const found = findProject(data, owner, req.params.id);
      checkRevision(found, rev);
      const index = found.chats.findIndex(chat => chat.agent === agent && chat.key === key && chat.sessionId === sessionId);
      if (index < 0) fail(404, 'La conversación ya no está en este proyecto');
      found.chats.splice(index, 1);
      touch(found);
      writeStore(data);
      return storedView(owner, found);
    });
    res.json({ ok: true, removed: true, project });
  }));

  app.post(PREFIX + '/:id/decisions', requireAuth, guard, (req, res) => respond(res, async () => {
    const body = mutationGuard(req);
    const text = cleanDecision(body.text);
    const rev = requireRevision(body.rev);
    const owner = req.user;
    const project = await serialize(() => {
      const data = readStore();
      const found = findProject(data, owner, req.params.id);
      checkRevision(found, rev);
      if (found.decisions.length >= MAX_DECISIONS) fail(409, 'Ya hay el máximo de decisiones en este proyecto');
      found.decisions.push({ id: crypto.randomUUID(), text, createdAt: clock() });
      touch(found);
      writeStore(data);
      return storedView(owner, found);
    });
    res.status(201).json({ ok: true, project });
  }));

  app.post(PREFIX + '/:id/decisions/remove', requireAuth, guard, (req, res) => respond(res, async () => {
    const body = mutationGuard(req);
    if (!validProjectId(body.id)) fail(400, 'Decisión inválida');
    const rev = requireRevision(body.rev);
    const owner = req.user;
    const project = await serialize(() => {
      const data = readStore();
      const found = findProject(data, owner, req.params.id);
      checkRevision(found, rev);
      const index = found.decisions.findIndex(item => item.id === body.id);
      if (index < 0) fail(404, 'La decisión ya no está en este proyecto');
      found.decisions.splice(index, 1);
      touch(found);
      writeStore(data);
      return storedView(owner, found);
    });
    res.json({ ok: true, removed: true, project });
  }));

  app.post(PREFIX + '/:id/delete', requireAuth, guard, (req, res) => respond(res, async () => {
    const body = mutationGuard(req);
    if (body.confirm !== true) fail(400, 'Falta la confirmación para eliminar el proyecto');
    const rev = requireRevision(body.rev);
    const owner = req.user;
    await serialize(() => {
      const data = readStore();
      const found = findProject(data, owner, req.params.id);
      checkRevision(found, rev);
      const projects = accountProjects(data, owner);
      const index = projects.findIndex(item => item.id === found.id);
      if (index < 0) fail(404, 'No se encontró el proyecto');
      // Only the grouping is removed. Linked conversations are never touched.
      projects.splice(index, 1);
      if (!projects.length) delete data.accounts[owner];
      writeStore(data);
    });
    res.json({ ok: true, deleted: true });
  }));

  return { prefix: PREFIX, file: storeFile };
}

module.exports = { mountProjects, PREFIX, FILE };
