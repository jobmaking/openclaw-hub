'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROUTE = '/skill-auto-approval';
const FILE = 'skill-auto-approval.json';
const SHA = /^[a-f0-9]{64}$/;
const VERSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const SCHEMA = 'openclaw.skill-workshop.proposal.v1';
const MAX_STATE_BYTES = 512 * 1024;
const MAX_UNCONFIRMED = 64;
const MAX_INSPECT = 6;
const COOLDOWN_MS = 10 * 60 * 1000;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const matches = (regex, value) => typeof value === 'string' && regex.test(value) && !value.endsWith('\n');
const empty = items => items === undefined || Array.isArray(items) && !items.length;
const text = value => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= 204800
  && !/[\x00\uD800-\uDFFF]/u.test(value);
const exactIso = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
// "El escáner da ok" in the native contract only means no critical findings.
// This HUB requires the stricter reading: no critical, warn or info findings.
const clean = scan => scan?.state === 'clean' && exactIso(scan.scannedAt) && scan.critical === 0 && scan.warn === 0
  && scan.info === 0 && Array.isArray(scan.findings) && scan.findings.length === 0;

// A proposal is eligible for automatic publication only when the native
// revision is internally consistent, the scanner reported nothing at all,
// the draft body is exactly what the recorded hash covers and no support file
// is added or changed. Content differences are allowed; the Gateway re-runs
// its scanner, evaluators and target checks on apply.
function eligibleProposal(inspected, id, revision) {
  const { record, content } = inspected || {};
  const target = record?.target;
  if (record?.schema !== SCHEMA || record.id !== id || record.status !== 'pending'
      || !['update', 'create'].includes(record.kind) || record.degradedState || !clean(record.scan)
      || target?.source !== 'openclaw-workshop' || !matches(ID, target.skillName) || typeof target.skillKey !== 'string'
      || !matches(SHA, record.draftHash) || !matches(SHA, revision) || revision !== inspected.revisionHash
      || !empty(record.supportFiles) || !empty(inspected.supportFiles)
      || !matches(/^v[1-9]\d{0,8}$/, record.proposedVersion) || !text(content)
      || sha(content) !== record.draftHash) return null;
  if (record.kind === 'update' ? !matches(SHA, target.currentContentHash) : target.currentContentHash !== undefined) return null;
  if (revision !== sha(JSON.stringify({ proposedVersion: record.proposedVersion, contentSha256: record.draftHash, supportFiles: [] }))) return null;
  return { id, kind: record.kind, name: target.skillName };
}

function readState(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > MAX_STATE_BYTES) throw new Error('Invalid store');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (doc?.schema !== 1 || !Array.isArray(doc.entries)) throw new Error('Invalid store');
  const rows = new Map();
  for (const row of doc.entries) {
    if (!matches(SHA, row?.key) || rows.has(row.key) || !matches(VERSION, row.version) || typeof row.enabled !== 'boolean'
        || typeof row.actor !== 'string' || !row.actor || !Array.isArray(row.unconfirmed) || row.unconfirmed.length > MAX_UNCONFIRMED
        || new Set(row.unconfirmed).size !== row.unconfirmed.length || !row.unconfirmed.every(id => matches(ID, id))
        || row.last !== null && (!matches(ID, row.last?.name) || !Number.isSafeInteger(row.last?.at) || row.last.at < 0
          || !['applied', 'unconfirmed'].includes(row.last?.status))) throw new Error('Invalid row');
    rows.set(row.key, row);
  }
  return rows;
}

function saveState(file, rows) {
  const content = JSON.stringify({ schema: 1, entries: [...rows.values()] }) + '\n';
  if (Buffer.byteLength(content) > MAX_STATE_BYTES) throw new Error('Store full');
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  let renamed = false;
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    renamed = true;
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { if (!renamed) fs.unlinkSync(temp); }
}

function nativeBinding(link, nativeAgent) {
  try {
    const url = new URL(link.cfg.url), agent = nativeAgent(link);
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash
        || !matches(/^[a-z0-9][a-z0-9_-]{0,63}$/, agent)) return null;
    return JSON.stringify([url.href, agent]);
  } catch { return null; }
}

function mountAutoApproval(app, { dataDir, access, authorize, originAllowed, getLinks, nativeAgent, rpc, inspectNative, inFlight,
  scheduleMs = 60000 }) {
  const noop = { runOnce: async () => {}, stop() {} };
  if (!dataDir || !getLinks) return noop;
  const file = path.join(dataDir, FILE);
  let rows = new Map(), storageFailed = false, running = false, stopped = false;
  const cooldown = new Map();
  try { rows = readState(file); }
  catch { storageFailed = true; console.warn('[hub] Skill autoapproval disabled: invalid private store'); }
  function save(row) {
    const next = new Map(rows).set(row.key, row);
    try { saveState(file, next); rows = next; return true; }
    catch { storageFailed = true; console.warn('[hub] Skill autoapproval disabled: private store write failed'); return false; }
  }
  function keyFor(link, links = getLinks()) {
    const native = nativeBinding(link, nativeAgent);
    if (!native || links.filter(item => nativeBinding(item, nativeAgent) === native).length !== 1) return null;
    return sha(JSON.stringify([link.id, native]));
  }
  function allowed(user, link) {
    // Automatic publication is never inherited from an implicit all-agent ACL.
    if (!link || !access.canReviewSkills(user, link.id)) return false;
    const listed = access.user(user)?.allowedAgents;
    return Array.isArray(listed) && listed.includes(link.id);
  }
  function view(link, key) {
    const row = rows.get(key);
    const available = !!key && !storageFailed;
    return { enabled: available && row?.enabled === true && allowed(row.actor, link), version: row?.version ?? null,
      last: row?.last ?? null, available };
  }
  const route = '/api' + ROUTE;
  const authorizeAuto = (req, res, next) => allowed(req.user, req.skillLink) ? next()
    : res.status(403).json({ error: 'Sin permiso de autoaprobación para este agente', code: 'FORBIDDEN' });
  const respond = (res, link, key) => res.set('Cache-Control', 'no-store').json({ agent: link.id, autoApproval: view(link, key) });
  app.get(route, authorize, authorizeAuto, (req, res) => respond(res, req.skillLink, keyFor(req.skillLink)));
  app.post(route, authorize, authorizeAuto, (req, res) => {
    if (typeof req.headers.origin !== 'string' || !originAllowed(req)) {
      return res.status(403).json({ error: 'Origen no permitido', code: 'FORBIDDEN' });
    }
    const { enabled, version, agent } = req.body || {};
    if (!req.is('application/json') || agent !== req.skillLink.id || typeof enabled !== 'boolean'
        || version !== null && !matches(VERSION, version)) {
      return res.status(400).json({ error: 'Ajuste de autoaprobación no válido', code: 'INVALID_REQUEST' });
    }
    const key = keyFor(req.skillLink);
    if (!key || storageFailed) return res.status(503).json({ error: 'Autoaprobación no disponible', code: 'UNAVAILABLE' });
    const old = rows.get(key);
    if (version !== (old?.version ?? null)) return res.status(409).json({ error: 'El ajuste cambió. Vuelve a consultarlo antes de decidir.', code: 'VERSION_CONFLICT' });
    if (!save({ key, version: crypto.randomUUID(), enabled, actor: req.user, last: old?.last ?? null, unconfirmed: old?.unconfirmed ?? [] })) {
      return res.status(503).json({ error: 'No se pudo confirmar el ajuste', code: 'UNAVAILABLE' });
    }
    console.info('[hub] Skill autoapproval setting:', JSON.stringify({ agent: req.skillLink.id, enabled, actor: req.user }));
    return respond(res, req.skillLink, key);
  });

  const offsets = new Map();
  async function processLink(link, key, initial) {
    const socket = link.ws;
    const eligibleNow = () => !stopped && !storageFailed && link.connected && socket === link.ws && key === keyFor(link)
      && rows.get(key)?.version === initial.version && initial.enabled && allowed(initial.actor, link);
    if (!eligibleNow() || initial.unconfirmed.length >= MAX_UNCONFIRMED) return;
    const inventory = await rpc(link, 'skills.proposals.list', {});
    const items = inventory?.proposals;
    if (!Array.isArray(items) || items.some(item => !matches(ID, item?.id)) || new Set(items.map(item => item.id)).size !== items.length
        || !eligibleNow()) return;
    const candidates = items.filter(item => ['update', 'create'].includes(item.kind) && item.status === 'pending'
      && item.scanState === 'clean' && !item.degradedState && matches(SHA, item.revisionHash)
      && !initial.unconfirmed.includes(item.id) && (cooldown.get(item.id) || 0) <= Date.now());
    if (!candidates.length) return;
    let index = (offsets.get(key) || 0) % candidates.length;
    for (let i = 0; i < Math.min(candidates.length, MAX_INSPECT); i++) {
      if (!eligibleNow()) return;
      const item = candidates[index], { id, revisionHash } = item;
      index = (index + 1) % candidates.length;
      offsets.set(key, index);
      const identity = JSON.stringify([link.id, id]);
      if (inFlight.has(identity)) continue;
      inFlight.add(identity);
      let dispatched = false, last = null, previousLast = null;
      try {
        const inspected = await inspectNative(link, id);
        const candidate = eligibleProposal(inspected, id, revisionHash);
        if (!candidate || candidate.name !== item.skillName || !eligibleNow()) continue;
        last = { status: 'unconfirmed', name: candidate.name, at: Date.now() };
        previousLast = rows.get(key)?.last ?? null;
        // Persist intent BEFORE native dispatch, even if the decision's ACK or
        // the process is lost. No retry of this proposal id after uncertainty.
        if (!save({ ...rows.get(key), last, unconfirmed: [...rows.get(key).unconfirmed, id] })) return;
        dispatched = true;
        const ack = await rpc(link, 'skills.proposals.apply', { proposalId: id, expectedRevisionHash: revisionHash,
          reason: 'Autoaprobación del HUB: escáner limpio' });
        if (ack?.record?.id !== id || ack.record.status !== 'applied') return;
        const confirmed = await rpc(link, 'skills.proposals.list', {});
        const found = Array.isArray(confirmed?.proposals) ? confirmed.proposals.filter(row => row?.id === id) : [];
        if (found.length === 1 && found[0].status === 'applied' && found[0].revisionHash === revisionHash && !storageFailed) {
          const row = rows.get(key);
          save({ ...row, last: { ...last, status: 'applied' }, unconfirmed: row.unconfirmed.filter(candidate => candidate !== id) });
          console.info('[hub] Skill autoapproval confirmed:', JSON.stringify({ agent: link.id, id, revisionHash, actor: initial.actor }));
        }
        return;
      } catch (error) {
        if (dispatched) {
          // A definitive rejection proves no publication happened; a transport
          // or 5xx failure does not. Only the latter becomes permanent.
          const definitive = (error?.status >= 400 && error.status < 500) && error.status !== 429;
          if (definitive) {
            cooldown.set(id, Date.now() + COOLDOWN_MS);
            const row = rows.get(key);
            if (row) save({ ...row, last: previousLast, unconfirmed: row.unconfirmed.filter(candidate => candidate !== id) });
          }
          console.warn('[hub] Skill autoapproval ' + (definitive ? 'rejected' : 'unconfirmed') + ':',
            JSON.stringify({ agent: link.id, id, revisionHash, code: error?.code || 'ERROR' }));
          return;
        }
        // A missing/disconnected read cannot authorize a dispatch.
        if (!link.connected) return;
      } finally { inFlight.delete(identity); }
    }
  }

  // Owned by the sole internal Hub process, not by a tab nor a Gateway setting.
  async function runOnce() {
    if (running || stopped || storageFailed || !rows.size) return;
    running = true;
    try {
      for (const link of getLinks()) {
        const key = keyFor(link), row = rows.get(key);
        if (row?.enabled) try { await processLink(link, key, row); } catch { /* Retry only reads on a later pass. */ }
      }
    } finally { running = false; }
  }
  const timer = scheduleMs > 0 ? setInterval(() => { void runOnce().catch(() => {}); }, scheduleMs).unref() : null;
  return { runOnce, stop() { stopped = true; clearInterval(timer); } };
}

module.exports = { ROUTE, mountAutoApproval, eligibleProposal };
