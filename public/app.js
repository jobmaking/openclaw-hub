/* openclaw-hub frontend — minimal chat client */
'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  user: null,
  sessionScope: 'shared',
  sessionScopes: {},
  agents: [],             // [{id,name,emoji,role,connected,models[]}]
  agent: null,            // agente seleccionado (id)
  sessions: [],
  sessionsError: null,
  historyLoading: false,
  current: null,          // session key
  running: false,
  runningByKey: {},       // "agentId|sessionKey" -> bool
  agentBusy: {},          // agentId -> nº de turnos activos conocidos por el gateway
  finishedByKey: {},      // "agentId|sessionKey" -> {at,type} para el "Listo" reciente
  runSinceByKey: {},      // "agentId|sessionKey" -> ts del lanzamiento (para no apagar un turno recien lanzado)
  pendingFiles: [],
  showAll: false,
  showOthers: false,      // ver cron/subagentes/canal en vez de las sesiones propias
  sessionView: 'general', // 'general' | 'central': raíces creadas por la app Central
  filter: '',             // texto del buscador del panel lateral
  collapsed: {},         // "parentKey" -> false cuando el usuario lo ha desplegado; por defecto, plegado
  sortMode: (() => { try { return localStorage.getItem('hub.sort') || 'dia'; } catch { return 'dia'; } })(),   // 'dia' | 'recientes'
  questions: {},         // id -> registro de pregunta pendiente
  asyncQuestions: {},    // agent/session/item -> non-blocking structured choice
  approvals: {},         // id -> aprobación pendiente
  hiddenCount: 0,
  othersCount: 0,
  ownCount: 0,
  centralCount: 0,
  ws: null,
  streamBubble: null,
  streamText: '',
  liveTools: null,        // bloque en vivo de herramientas del turno actual
  pinned: true,           // usuario pegado al fondo del scroll (autoscroll solo si true)
  streamRenderTimer: null,
  sessionError: null,   // {msg, agentId, sessionKey} — error de la sesión actual
  errors: [],          // {id, msg, time, type} — avisos de error pendientes
};

const rk = (agentId, key) => `${agentId}|${key}`;   // clave de ejecución
// El árbol nace plegado: solo se ven las sesiones raíz. Un valor `false`
// explícito en state.collapsed marca la rama que el usuario ha desplegado.
const isTreeCollapsed = (key) => state.collapsed[key] !== false;

// Capture the request owner before awaiting it; a delayed failure must never
// be attributed to whichever session happens to be open when it returns.
async function hubFetch(input, init) {
  const url = new URL(String(input), location.href);
  let owner = { agentId: url.searchParams.get('agent') || state.agent, sessionKey: url.searchParams.get('key') || state.current };
  if (typeof init?.body === 'string') {
    try { const body = JSON.parse(init.body); owner = { agentId: body.agent || owner.agentId, sessionKey: body.key || owner.sessionKey }; } catch {}
  }
  let response;
  try { response = await window.fetch(input, init); }
  catch (error) {
    if (error.name !== 'AbortError') window.HubActivity?.reportError({ id: 'network:' + url.pathname, message: error.message || 'Sin conexión con el servidor', kind: 'connection', terminal: false }, owner);
    throw error;
  }
  const legacyProbe = url.pathname === '/api/history-page' && [404, 405].includes(response.status);
  if (!response.ok && url.pathname.startsWith('/api/') && !legacyProbe) {
    try {
      const body = await response.clone().json();
      if (body.error) window.HubActivity?.reportError(body.diagnostic || { id: 'http:' + url.pathname + ':' + response.status + ':' + body.error, message: body.error, httpStatus: response.status, code: body.code, details: body.details, terminal: false }, owner);
    } catch {}
  }
  return response;
}
// Settings are scoped by both agent and session; late responses must not repaint another chat.
const modelSettings = new Map();
const modelSettingsReads = new Map();
const modelSettingsReadVersions = new Map();
let modelSettingsReadSequence = 0;
let modelSettingsEpoch = 0;
let modelSettingsPending = null;
let modelProviderDraft = null;
let modelSettingsNotice = null;
let exactContext = null;
let contextRefresh = null;
// Navigation responses belong to one view, even if two agents share session keys.
let chatNavigationVersion = 0;
let sessionListVersion = 0;
let sessionListOperation = null;
const draftCache = new Map();
const pendingSends = new Map();
const sendNotices = new Map();
const uploadingByKey = new Map();
const questionDrafts = new Map();
const asyncQuestionDrafts = new Map();
const streamSequences = new Map();
const liveRunSignals = new Map(); // same monotonic clock as queue requestedAt
const settledRunIds = new Set();
let lastRunHintCheck = -Infinity;
let openRunProbe = null;

function noteLiveRunSignal(agent, key) {
  const scope = rk(agent, key);
  liveRunSignals.delete(scope);
  liveRunSignals.set(scope, performance.now());
  if (liveRunSignals.size > 300) liveRunSignals.delete(liveRunSignals.keys().next().value);
}
function runReadStillCurrent(scope, requestedAt) {
  return (liveRunSignals.get(scope) ?? -Infinity) <= requestedAt;
}
function settledRunKey({agentId, sessionKey, runId}) { return JSON.stringify([agentId, sessionKey, runId]); }
function isSettledRun(message) { return !!message.runId && settledRunIds.has(settledRunKey(message)); }
function hasPendingRunIntent(agent, key) {
  return pendingSends.has(rk(agent, key)) || !!window.HubQueue?.hasPending(agent, key) || !!window.HubQueue?.hasUnconfirmed(agent, key);
}
function confirmRunHint(agent, key) {
  // List rows and cached activity are hints. Reuse the native queue read,
  // coalescing repeated hints while the user is drafting.
  const now = performance.now();
  if (agent !== state.agent || key !== state.current || state.running || now - lastRunHintCheck < 2500) return;
  lastRunHintCheck = now;
  void window.HubQueue?.refresh(agent, key);
}
const historyReadVersions = new Map();
let historyReadSequence = 0;
const historyPages = new Map();
const asyncTranscriptIds = new Map();
const asyncHistoryReads = new Map();
const asyncQuestionRefreshQueue = new Map();
const asyncQuestionRefreshReads = new Map();
const asyncQuestionEpochs = new Map();
const asyncQuestionInvalidations = new Set();
let liveHistory = null;
const deliveredFinals = new Map();  // Current view only; preserve live text until the history can replace it.
let sessionSearchMode = 'titles';
let sessionSearchVersion = 0;
let sessionSearchState = { agent: null, query: '', results: [], loading: false, error: null };
let newSessionPending = null;
const newSessionRetries = new Map();
const renameDrafts = new Map();
let renameEditing = null;
// Al cambiar de agente en móvil, mantener el cajón abierto: la auto-selección de la
// última sesión no debe cerrarlo (se consume al pasar por selectSession).
let mobileKeepNav = false;
const curAgent = () => state.agents.find(a => a.id === state.agent) || null;
// Canonical terminal observations outrank a stale list, but not a new local send
// whose admission or first native event has not arrived yet.
function isObservedIdle(agentId, key, observed = window.HubActivity?.status(agentId, key)) {
  if (!observed?.connected || observed.uncertain || observed.hasActiveRun !== false || !['completed', 'aborted', 'error'].includes(observed.status)) return false;
  const scope = rk(agentId, key);
  if (pendingSends.has(scope)) return false;
  if (window.HubQueue?.isActive(agentId, key)) return false;
  if (window.HubQueue?.hasPending(agentId, key)) return false;
  if (window.HubQueue?.hasUnconfirmed(agentId, key)) return false;
  const latest = window.HubQueue?.latestAdmission(agentId, key);
  if (latest?.runId && latest.runId !== observed.runId) return false;
  const updatedAt = typeof observed.updatedAt === 'number' ? observed.updatedAt : Date.parse(observed.updatedAt || '');
  if ((latest && !latest.runId && latest.at > updatedAt) || (state.runSinceByKey[scope] && (!Number.isFinite(updatedAt) || updatedAt < state.runSinceByKey[scope]))) return false;
  if (RUN.agent === agentId && RUN.key === key && RUN.runId && observed.runId && RUN.runId !== observed.runId) return false;
  return true;
}
const isRunning = (s) => !!s && (s.key === state.current ? state.running
  : !isObservedIdle(state.agent, s.key) && !!(state.runningByKey[rk(state.agent, s.key)] || s.hasActiveRun));
// Una sesión falló en su último turno: mostrar indicador de error
const isFailed = (s) => s ? !!s.lastRunFailed : false;
const FINISHED_TTL_MS = 10 * 60 * 1000;

// Estado visible en la fila, sin abrir la conversación. "Trabajando" sale del
// gateway (hasActiveRun/eventos); "Listo/Detenido/Error" es el último cierre
// visto en esta pestaña, durante unos minutos, para no tener que adivinar si
// el turno terminó o nunca llegó a arrancar.
function sessionStatusChip(s, questions) {
  if (questions) {
    const chip = document.createElement('span');
    chip.className = 's-state waiting';
    chip.textContent = 'Esperando';
    chip.title = questions + ' pregunta' + (questions === 1 ? '' : 's') + ' esperando respuesta';
    return chip;
  }
  if (isRunning(s)) {
    const chip = document.createElement('span');
    chip.className = 's-state running';
    const dot = document.createElement('i');
    dot.className = 's-state-dot';
    chip.append(dot, document.createTextNode('Trabajando'));
    chip.title = 'El agente está trabajando en esta sesión';
    return chip;
  }
  const done = state.finishedByKey[rk(state.agent, s.key)];
  if (!done || Date.now() - done.at > FINISHED_TTL_MS) return null;
  const chip = document.createElement('span');
  chip.className = 's-state ' + (done.type === 'error' ? 'error' : done.type === 'aborted' ? 'aborted' : 'done');
  chip.textContent = done.type === 'error' ? 'Error' : done.type === 'aborted' ? 'Detenido' : 'Listo';
  chip.title = 'Último turno: ' + chip.textContent.toLowerCase() + ' · ' + fmtDate(done.at);
  return chip;
}

window.HubQueue?.configure({
  request: hubFetch, user: () => state.user,
  connected: () => state.ws?.readyState === WebSocket.OPEN && !!curAgent()?.connected,
  pending: (agent, key) => pendingSends.has(rk(agent, key)),
  busy: (agent, key) => !!state.runningByKey[rk(agent, key)], notice: message => toast(message),
  onSnapshot(agent, key, snapshot, observation) {
    const scope = rk(agent, key), latest = window.HubQueue?.latestAdmission(agent, key);
    const current = state.agent === agent && state.current === key;
    if (!runReadStillCurrent(scope, observation.requestedAt)) {
      if (current) updateComposerState();
      return;
    }
    const stopSettled = settleStopFromSnapshot(agent, key, snapshot, observation);
    const activeIds = (snapshot.activeRunIds || []).filter(runId => !isSettledRun({agentId: agent, sessionKey: key, runId}));
    if (snapshot.hasActiveRun === true && (!snapshot.activeRunIds?.length || activeIds.length)) {
      setRunning(agent, key, true);
      if (current && !RUN.runId && activeIds.length === 1 && !pendingSends.has(scope)) RUN.runId = activeIds[0];
    } else if (snapshot.hasActiveRun === false && !hasPendingRunIntent(agent, key)
        && (stopSettled || !latest || Date.now() - latest.at >= 2500)) {
      acceptNativeIdle(agent, key);
    } else if (current && snapshot.hasActiveRun == null) {
      verifyOpenRun(agent, key, true);
    }
    if (current) updateComposerState();
  },
});

// ---------------------------------------------------------------------------
// Avisos de error persistentes en el sidebar
// ---------------------------------------------------------------------------
let ERR_ID = 0;
const reportedFailed = new Set();  // claves de sesión con error ya notificado

function addError(msg, type, diagnostic, owner = {}) {
  const id = ++ERR_ID;
  state.errors.push({ id, msg, time: Date.now(), type: type || 'error' });
  if (state.errors.length > 60) state.errors.splice(0, state.errors.length - 60);
  window.HubActivity?.reportError(diagnostic || { id: 'notice-' + String(type || 'error') + ':' + msg, message: msg, kind: type === 'conn' ? 'connection' : type, terminal: false }, { agentId: owner.agentId || state.agent, sessionKey: owner.sessionKey || state.current });
  renderErrors();
}
function clearError(id) {
  state.errors = state.errors.filter(e => e.id !== id);
  renderErrors();
}
function clearAllErrors() {
  state.errors = [];
  window.HubActivity?.clearNotices();
  renderErrors();
}
function renderErrors() {
  if (window.HubActivity) { window.HubActivity.renderNotices(); return; }
  const el = document.getElementById('s-errors');
  if (!el) return;
  el.classList.toggle('hidden', !state.errors.length);
  if (!state.errors.length) { el.classList.remove('warn', 'crit'); return; }
  const last = state.errors[state.errors.length - 1];
  el.querySelector('.s-err-icon').textContent = last.type === 'conn' ? 'Sin conexión' : 'Aviso';
  el.querySelector('.s-err-count').textContent = state.errors.length;
  el.querySelector('.s-err-text').textContent =
    state.errors.length > 1
      ? `+${state.errors.length - 1} más: ${last.msg}`
      : last.msg;
  const hasCrit = state.errors.some(e => e.type !== 'conn');
  el.classList.toggle('crit', hasCrit);
  el.classList.toggle('warn', !hasCrit);
}

// ---------------------------------------------------------------------------
// Web Push: la notificación llega al SO aunque la PWA esté cerrada.
// Se pide el permiso la primera vez que entras y se guarda la suscripción en el
// servidor, por usuario (cada navegador del mismo usuario recibe igual).
// ---------------------------------------------------------------------------
let swReg = null;
function supports(feature) { return state.branding?.capabilities?.[feature] !== false; }
const pushSupported = () => supports('push') && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function initPush() {
  if (!pushSupported()) return;
  try {
    swReg = await navigator.serviceWorker.register('/sw.js');
  } catch (e) { console.warn('[push] service worker no registrado:', e.message); return; }
  // Sin pedir de entrada: el permiso se pide al primer aviso o desde el aviso del panel
  if (Notification.permission === 'granted') await savePushSubscription();
}

let registeredFor=null;
async function savePushSubscription() {
  const owner=state.user;
  try {
    if(!owner || !pushSupported() || Notification.permission!=='granted')return false;
    if (!swReg) swReg = await navigator.serviceWorker.register('/sw.js');
    const r = await hubFetch('/api/push-key').then(x => x.json());
    if (!r.publicKey || state.user!==owner) return false;
    const appKey = urlB64ToUint8Array(r.publicKey);
    let sub = await swReg.pushManager.getSubscription();
    if (!sub) sub = await swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
    const j = sub.toJSON();
    if(owner!==state.user)return false;
    const result=await hubFetch('/api/push-sub', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: j.endpoint, keys: j.keys }),
    });
    if(!result.ok || owner!==state.user)return false;
    registeredFor=owner;return true;
  } catch { return false; }
}

// A device preview is local, never sent through the account's push subscribers.
async function agendaDevice(mode,owner,signal){
  const live=()=>!signal.aborted && owner===state.user && !$('app').classList.contains('hidden');
  if(!live() || !pushSupported())return 'unsupported';
  try {
    let permission=Notification.permission;
    if(mode==='enable' && permission==='default')permission=await Notification.requestPermission();
    if(!live() || permission!=='granted')return permission;
    if(mode==='enable')return await savePushSubscription() && live()?'ready':'failed';
    if(mode==='test'){
      const reg=swReg || await navigator.serviceWorker.getRegistration();
      if(!live() || !reg?.active || !reg.showNotification)return 'failed';
      await reg.showNotification('HUB · Prueba de aviso',{
        body:'Prueba local de Recordatorios. No hay ninguna tarea nueva.',
        tag:'hub-agenda-preview',data:{url:'/#agenda'},icon:'/icons/hub-v2/icon-192.png'
      });
      return 'tested';
    }
    return registeredFor===owner?'ready':'granted';
  }catch{return 'failed';}
}

async function askPushPermission() {
  if (!pushSupported()) { toast('Este navegador no soporta notificaciones'); return; }
  try {
    const perm = await Notification.requestPermission();
    if (perm === 'granted') toast(await savePushSubscription()?'Avisos activados en este dispositivo':'No se pudo registrar este dispositivo');
    else toast('Notificaciones no concedidas');
  } catch { toast('No se pudo pedir el permiso'); }
}

function urlB64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

// ---------------------------------------------------------------------------
// Boot / auth
// ---------------------------------------------------------------------------
async function applyBranding() {
  const b = await hubFetch('/api/branding').then(r => r.json()).catch(() => null);
  if (!b) return;
  state.branding = b;
  window.HubCapabilities = b.capabilities || {};
  $('btn-attach').classList.toggle('hidden', !supports('files'));
  $('btn-push-settings')?.classList.toggle('hidden', !pushSupported());
  if (b.title) document.title = b.title;
  const at = document.querySelector('meta[name="apple-mobile-web-app-title"]');
  if (at && b.manifestShort) at.setAttribute('content', b.manifestShort);
  const logo = document.querySelector('.login-logo'); if (logo && b.emoji) logo.textContent = b.emoji;
  const h1 = document.querySelector('.login-card h1'); if (h1 && b.name) h1.textContent = b.name;
  const sub = document.querySelector('.login-sub'); if (sub && b.welcomeLine) sub.textContent = b.welcomeLine;
  const brand = document.querySelector('.brand'); if (brand) brand.textContent = `${b.emoji || ''} ${b.name || ''}`.trim();
  window.HubMarks?.mount(b);
  // Chip de versión discreto en el pie del sidebar (patrón LengIA)
  const ver = $('sb-version');
  if (ver && b.version) {
    // The local demo can reload just the UI while its WebSocket and drafts stay live.
    const uiVersion = document.querySelector('meta[name="hub-ui-version"]')?.content;
    const visibleVersion = uiVersion && typeof b.version === 'string' && b.version.endsWith(' · DEMO') ? uiVersion + ' · DEMO' : b.version;
    ver.textContent = 'v' + visibleVersion;
    ver.title = 'Panel v' + b.version + (visibleVersion !== b.version ? ' · Interfaz v' + uiVersion : '');
    ver.classList.remove('hidden');
  }
}

let authenticatedOwner = null;
async function boot() {
  await applyBranding();
  const me = await hubFetch('/api/me').then(r => r.json()).catch(() => ({}));
  if (!me.user) return showLogin();
  if (authenticatedOwner && authenticatedOwner !== me.user) { location.reload(); return; }
  authenticatedOwner = me.user;
  state.user = me.user;
  state.sessionScope = me.sessionScope || 'shared';
  state.sessionScopes = me.sessionScopes || {};
  state.legacyStorageOwner = me.legacyStorageOwner === true;
  renderQuestionAttention();
  loadUserLocalState();
  $('me-name').textContent = me.user;
  $('login-view').classList.add('hidden');
  $('app').classList.remove('hidden');
  // Reserve cold notification navigation before the drawer can push a history entry.
  const agendaLaunch=me.agenda===true && location.hash==='#agenda' && window.HubCapabilities?.workInbox===true;
  if(!agendaLaunch && window.HubCapabilities?.workInbox===true)void enableWorkInbox(me.user,me.agenda===true);
  if (window.HubCapabilities?.workInbox === true) {
    $('hub-shortcuts').hidden = false;
    $('hub-search-trigger').hidden = !window.HubGlobalSearch;
    $('hub-projects-trigger').hidden = !window.HubProjects;
    window.HubGlobalSearch?.start();
    window.HubProjects?.start();
  }
  cleanDrafts();
  connectWs();
  initPush();
  if(agendaLaunch){
    pendingAgendaOwner=me.user;
    try{await loadAgents();}
    finally{
      if(pendingAgendaOwner===me.user)pendingAgendaOwner=null;
      if(state.user===me.user)void enableWorkInbox(me.user,true);
    }
  }else await loadAgents();
}

// ---------------------------------------------------------------------------
// Persistencia local: posición (agente+sesión) y borradores del composer
// ---------------------------------------------------------------------------
const POS_KEY = 'hub.pos';
// Última sesión abierta POR AGENTE: al cambiar de agente se vuelve a dónde estabas
// (antes el cambio dejaba el chat vacío y había que rebuscar la sesión).
const LAST_KEY = 'hub.last';
let lastByAgent = {};
const userStorageKey = key => state.user ? key + '.user.' + encodeURIComponent(state.user) : key;
function userStored(key) {
  const value = localStorage.getItem(userStorageKey(key));
  return value ?? (state.legacyStorageOwner ? localStorage.getItem(key) : null);
}
function loadUserLocalState() {
  lastByAgent = {};
  try { lastByAgent = JSON.parse(userStored(LAST_KEY) || '{}') || {}; } catch {}
}
function rememberSession(agentId, key) {
  if (!agentId || !key) return;
  lastByAgent[agentId] = key;
  try { localStorage.setItem(userStorageKey(LAST_KEY), JSON.stringify(lastByAgent)); } catch {}
}
function savePos() {
  try { localStorage.setItem(userStorageKey(POS_KEY), JSON.stringify({ agent: state.agent, key: state.current })); } catch {}
  if (state.agent && state.current) rememberSession(state.agent, state.current);
}
function loadPos() {
  try { return JSON.parse(userStored(POS_KEY) || 'null'); } catch { return null; }
}
const legacyDraftKey = (agent, key) => 'hub.draft.' + rk(agent, key);
const draftKey = (agent = state.agent, key = state.current) => userStorageKey(legacyDraftKey(agent, key));
function readDraft(agent = state.agent, key = state.current) {
  if (!agent || !key) return { text: '', files: [] };
  const scope = rk(agent, key);
  if (draftCache.has(scope)) return draftCache.get(scope);
  let saved = null;
  try { saved = JSON.parse(userStored(legacyDraftKey(agent, key)) || 'null'); } catch {}
  const draft = { ...saved, text: typeof saved?.text === 'string' ? saved.text : '', files: Array.isArray(saved?.files) ? saved.files.filter(file => file?.id && typeof file.name === 'string') : [] };
  draftCache.set(scope, draft);
  return draft;
}
function writeDraft(draft, agent = state.agent, key = state.current) {
  if (!agent || !key) return;
  const saved = { ...draft, t: Date.now() };
  draftCache.set(rk(agent, key), saved);
  try {
    if (saved.text || saved.files?.length || saved.voiceNote || saved.submission) localStorage.setItem(draftKey(agent, key), JSON.stringify(saved));
    else localStorage.removeItem(draftKey(agent, key));
    if (state.legacyStorageOwner) localStorage.removeItem(legacyDraftKey(agent, key));
  } catch { /* The in-memory draft remains usable when storage is unavailable. */ }
}
function saveDraft() {
  if (!state.current) return;
  writeDraft({ ...readDraft(), text: $('input').value, files: [...state.pendingFiles] });
}
function restoreDraft() {
  const draft = readDraft();
  $('input').value = draft.text;
  state.pendingFiles = [...draft.files];
  renderChips();
  autogrow();
  updateComposerState();
  window.HubVoice?.renderDraft();
}
function clearDraft(agent = state.agent, key = state.current) {
  draftCache.delete(rk(agent, key));
  try { if (key) localStorage.removeItem(draftKey(agent, key)); } catch {}
  try { if (key && state.legacyStorageOwner) localStorage.removeItem(legacyDraftKey(agent, key)); } catch {}
}
function cleanDrafts() {
  try {
    const now = Date.now();
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith('hub.draft.')) continue;
      const v = JSON.parse(localStorage.getItem(k) || 'null');
      if (!v?.t || now - v.t > 7 * 864e5) localStorage.removeItem(k);
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Agentes
// ---------------------------------------------------------------------------
let agentsReloadTimer = null;
function scheduleAgentsReload() {
  if (agentsReloadTimer) return;
  agentsReloadTimer = setTimeout(() => {
    agentsReloadTimer = null;
    loadAgents().catch(() => {});
  }, 400);
}

let agentsReadVersion = 0;
let agentsAppliedVersion = 0;
async function loadAgents() {
  const version = ++agentsReadVersion, user = state.user;
  const r = await hubFetch('/api/agents', {cache:'no-store', signal:AbortSignal.timeout(15000)})
    .then(r => r.ok ? r.json() : null).catch(() => null);
  if (version <= agentsAppliedVersion || user !== state.user) return;
  if (!Array.isArray(r?.agents) || r.error) {
    if (!state.agent && version === agentsReadVersion) showReadProblem('agents');
    return;
  }
  if (!state.agent && !r.agents.length) showReadProblem('empty');
  agentsAppliedVersion = version;
  state.agents = r.agents;
  window.HubGlobalSearch?.catalogChanged();
  window.HubWorkInbox?.catalogChanged?.();
  syncDocuments();
  const busy = Object.fromEntries(r.agents.map(a => [a.id, Math.max(0, Number(a.working) || 0)]));
  // Un envío/turno local recién arrancado no espera a que sessions.list lo
  // confirme para conservar su punto; el servidor manda en cuanto responde.
  for (const [scope, on] of Object.entries(state.runningByKey)) {
    if (on) busy[scope.split('|')[0]] = Math.max(busy[scope.split('|')[0]] || 0, 1);
  }
  state.agentBusy = busy;
  window.HubSkillReview?.refresh();
  // A per-agent permission change must invalidate the current usage scope, not
  // wait for another selection: HubUsage clears its in-memory photo on mismatch.
  window.HubUsage?.sync();
  window.HubModelSpeed?.sync();
  // A private account's filtered catalog is not a dedicated single-agent panel.
  // Keep its agent visible, especially in the empty mobile navigation drawer.
  state.singleAgent = r.agents.length === 1 && (state.sessionScopes[r.agents[0].id] || state.sessionScope) !== 'own';
  const strip = $('agent-strip');
  if (strip) strip.classList.toggle('hidden', state.singleAgent);
  if (!state.agent && r.agents.length) {
    // Restaurar donde estabas al cerrar la app (agente + sesión)
    const pos = loadPos();
    const wanted = pos && r.agents.some(a => a.id === pos.agent) ? pos.agent : r.agents[0].id;
    await selectAgent(wanted, pos?.agent === wanted ? pos.key : null);
  } else { renderAgents(); renderModels(); setGw(!!curAgent()?.connected); }
}

function renderAgents() {
  const el = $('agent-strip');
  const selected = el.querySelector('.agent-chip.active')?.dataset.agentId;
  const scroll = [el.scrollLeft, el.scrollTop];
  const focusId = el.contains(document.activeElement) && document.activeElement.dataset.agentId;
  const marks = window.HubCapabilities?.workInbox && window.HubMarks;
  if (marks) marks.activate(curAgent());
  el.innerHTML = '';
  for (const a of state.agents) {
    const d = document.createElement('button');
    d.className = 'agent-chip' + (a.id === state.agent ? ' active' : '') + (a.connected ? '' : ' off');
    d.dataset.agentId = a.id;
    d.setAttribute('aria-pressed', String(a.id === state.agent));
    const busy = a.connected && (state.agentBusy[a.id] || 0) > 0;
    d.title = a.connected ? `${a.name} — ${a.role || ''}${busy ? ' · trabajando' : ''}` : `${a.name} — sin conexión${a.error ? ': ' + a.error : ''}`;
    const label = document.createElement('span'); label.className = 'a-name'; label.textContent = a.name;
    if (marks) {
      d.style.setProperty('--ink',marks.color(a));
      d.append(marks.mark(a.id),label);
    } else {
      const image = document.createElement('span');image.className = 'a-emoji';image.textContent = a.emoji || '🤖';
      d.append(image,label);
    }
    if (busy) {
      d.classList.add('busy');
      const live = document.createElement('span');
      live.className = 'a-busy';
      live.setAttribute('aria-label', 'Trabajando');
      live.title = 'Trabajando';
      d.appendChild(live);
    }
    const pending = questionAttentionItems().filter(item => item.agentId === a.id).length;
    if (pending) {
      const badge = document.createElement('span'); badge.className = 'a-pending'; badge.textContent = String(pending);
      badge.setAttribute('aria-label', pending + ' preguntas pendientes'); d.appendChild(badge);
      d.title += ' · ' + pending + ' pendientes';
    }
    d.addEventListener('click', () => selectAgent(a.id));
    el.appendChild(d);
    if (marks && focusId === a.id) d.focus({preventScroll:true});
  }
  if (marks) el.scrollTo(...scroll);
  if (marks && selected !== state.agent) {
    const active = el.querySelector('.agent-chip.active');
    if (active && el.clientHeight) {
      const view=el.getBoundingClientRect(),r=active.getBoundingClientRect();
      if(r.bottom>view.bottom || r.top<view.top)el.scrollTop+=r.top-view.top-(view.height-r.height)/2;
      if(r.right>view.right || r.left<view.left)el.scrollLeft+=r.left-view.left-(view.width-r.width)/2;
    }
  }
}

async function selectAgent(id, restoreKey = null, exact = null, retry = false) {
  if (!retry && state.agent === id && !restoreKey) { renderAgents(); return; }
  saveDraft();
  const navigationVersion = ++chatNavigationVersion;
  // En móvil, cambiar de agente NO debe cerrar el cajón: desde el selector interesa
  // ver la lista del agente nuevo y elegir sesión. Se conserva el estado del cajón
  // a través de la auto-selección (que en escritorio sí navega al chat).
  mobileKeepNav = isMobile() && document.body.classList.contains('nav-open');
  // Al cambiar de agente, volver a la última sesión que abriste con él.
  if (!restoreKey && id !== state.agent) restoreKey = lastByAgent[id] || null;
  window.HubUsage?.reset();
  window.HubModelSpeed?.reset();
  state.agent = id;
  window.HubSkillReview?.refresh();
  reportedFailed.clear();   // cambiar de agente: resetear notificaciones de fallo
  state.current = null;
  clearContextReading();
  syncDocuments();
  state.historyLoading = false;
  state.pendingFiles = [];
  renderChips();
  state.sessionsError = null;
  renderSessionsNotice();
  state.showAll = false;
  state.showOthers = false;
  state.sessionView = 'general';
  renderSessionTabs();
  state.filter = '';
  sessionSearchVersion++;
  sessionSearchState = { agent: id, query: '', results: [], loading: false, error: null };
  renderSessionSearch();
  state.streamBubble = null; state.streamText = ''; clearLiveTools();
  state.sessionError = null;
  // Limpiar barra de estado
  const rst = $('run-status');
  rst.classList.add('hidden');
  rst.classList.remove('error', 'done');
  renderAgents();
  renderModels();
  const a = curAgent();
  setGw(!!a?.connected);
  // Limpiar sesiones viejas y mostrar carga inmediatamente
  const list = $('session-list');
  list.innerHTML = '<div class="sidebar-loading">Cargando conversaciones…</div>';
  state.sessions = [];
  renderEmpty(true);
  renderPrompts();
  let listRead = loadSessions();
  for (;;) {
    await listRead;
    if (navigationVersion !== chatNavigationVersion || state.agent !== id) return;
    if (listRead === sessionListOperation) break;
    // A live refresh may invalidate the first list before it fills the view.
    // Restore only after the newest read, without erasing the remembered chat.
    listRead = sessionListOperation;
  }
  if (state.sessionsError && !exact) return; // A failed read must never overwrite the remembered chat.
  if (exact && restoreKey) {
    if (exact.valid()) await selectSession(restoreKey,{label:exact.title,anchor:exact.anchor});
    return;
  }
  // Un aviso o la última posición pueden apuntar a una sesión de Central.
  // Si no está en la vista general, abrir su pestaña antes de elegir otra.
  if (restoreKey && !state.sessions.some(s => s.key === restoreKey) && state.centralCount > 0) {
    state.sessionView = 'central';
    renderSessionTabs();
    await loadSessions();
    if (navigationVersion !== chatNavigationVersion || state.agent !== id) return;
  }
  // La sesión recordada puede no estar en la lista (borrada, o filtrada): se cae
  // a la primera si existe, y si no, se queda vacío como antes.
  let targetKey = null;
  if (restoreKey && state.sessions.some(s => s.key === restoreKey)) targetKey = restoreKey;
  else if (lastByAgent[id] && state.sessions.some(s => s.key === lastByAgent[id])) targetKey = lastByAgent[id];
  else if (state.sessions.length) targetKey = state.sessions[0].key;
  if (targetKey) await selectSession(targetKey);
  else if (!state.sessionsError) { savePos(); renderEmpty(); }
}

function showLogin() {
  window.HubGlobalSearch?.reset();
  window.HubProjects?.reset();
  $('hub-shortcuts').hidden = true;
  clearContextReading();
  window.HubWorkInbox?.reset();registeredFor=null;
  const bell=$('btn-push-settings');
  if(bell){bell.title='Notificaciones de este dispositivo';bell.setAttribute('aria-label',bell.title);bell.classList.toggle('hidden',!pushSupported());}
  window.HubDocuments?.context(null);
  window.HubActivity?.resetArtifacts();
  setWorkHeader(false);
  window.HubActivity?.setArtifactEditor(null);
  window.HubUsage?.reset();
  window.HubModelSpeed?.reset();
  window.HubVoice?.reset();
  window.HubTalk?.reset();
  window.HubQueue?.reset();
  $('login-view').classList.remove('hidden');
  $('app').classList.add('hidden');
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  const r = await hubFetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ u: $('login-user').value.trim(), p: $('login-pass').value }),
  }).then(r => r.json()).catch(() => ({ error: 'Error de red' }));
  if (r.error) { $('login-error').textContent = r.error; return; }
  boot();
});

$('btn-logout').addEventListener('click', async () => {
  window.HubUsage?.reset();
  window.HubModelSpeed?.reset();
  saveDraft();
  window.HubVoice?.reset();
  window.HubTalk?.reset();
  try {
    const sub = await swReg?.pushManager.getSubscription();
    if (sub) await hubFetch('/api/push-sub', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) });
  } catch {}
  await hubFetch('/api/logout', { method: 'POST' });
  location.reload();
});

// ---------------------------------------------------------------------------
// Mobile drawer
// ---------------------------------------------------------------------------
let pendingAgendaOwner=null;
const isMobile = () => window.matchMedia('(max-width: 820px)').matches;
function openNav() {
  if (document.body.classList.contains('nav-open')) return;
  document.body.classList.add('nav-open');
  $('scrim').classList.remove('hidden');
  $('btn-menu').setAttribute('aria-expanded', 'true');
  if (isMobile()) {
    history.pushState({ ...history.state, hubNav: true }, '');
    $('btn-nav-back').focus({ preventScroll: true });
  }
}
function hideNav() {
  document.body.classList.remove('nav-open');
  $('scrim').classList.add('hidden');
  $('btn-menu').setAttribute('aria-expanded', 'false');
  if (isMobile()) $('btn-menu').focus({ preventScroll: true });
}
function closeNav() {
  const wasOpen = document.body.classList.contains('nav-open');
  hideNav();
  if (wasOpen && history.state?.hubNav) history.back();
}
$('btn-nav-back').addEventListener('click', closeNav);
$('btn-my-work')?.addEventListener('click',()=>{
  if(!window.HubWorkInbox?.enabled())return;
  if(isMobile()&&history.state?.hubNav&&document.body.classList.contains('nav-open')){
    window.addEventListener('popstate',()=>window.HubWorkInbox.open($('btn-menu')),{once:true});closeNav();
  }else window.HubWorkInbox.open($('btn-my-work'));
});
window.addEventListener('popstate', () => {
  if (history.state?.hubNav && isMobile()) {
    document.body.classList.add('nav-open');
    $('scrim').classList.remove('hidden');
    $('btn-menu').setAttribute('aria-expanded', 'true');
  } else if(document.body.classList.contains('nav-open'))hideNav();
});
$('btn-menu').addEventListener('click', () => {
  document.body.classList.contains('nav-open') ? closeNav() : openNav();
});
$('scrim').addEventListener('click', closeNav);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeNav(); });
window.addEventListener('resize', () => { if (!isMobile()) closeNav(); });

// Swipe: abrir desde el borde izquierdo, cerrar arrastrando el cajón
let touchX = null, touchY = null;
document.addEventListener('touchstart', (e) => {
  const t = e.touches[0]; touchX = t.clientX; touchY = t.clientY;
}, { passive: true });
document.addEventListener('touchend', (e) => {
  if (touchX === null || !isMobile()) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - touchX, dy = Math.abs(t.clientY - touchY);
  if (dy < 60) {
    if (dx > 70 && touchX < 32 && !document.body.classList.contains('nav-open')) openNav();
    else if (dx < -70 && document.body.classList.contains('nav-open')) closeNav();
  }
  touchX = null;
}, { passive: true });

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
let wsRetry = null;
let socketWasOpen = false;
// Suscripción a la sesión abierta (session.tool/observer y el evento terminal).
// Si el socket no está OPEN todavía, se guarda y se envía al abrir (onopen).
let pendingWatch = null;
function sendWatch(agentId, sessionKey) {
  const msg = JSON.stringify({ type: 'watch', agentId, sessionKey });
  pendingWatch = msg;
  const ws = state.ws;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(msg); pendingWatch = null; } catch {}
  }
  // Si no: queda pendiente y flushPendingWatch() lo manda al abrir.
}
function flushPendingWatch() {
  const ws = state.ws;
  if (!pendingWatch || !ws || ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(pendingWatch); pendingWatch = null; } catch {}
}

function connectWs() {
  if (wsRetry) { clearTimeout(wsRetry); wsRetry = null; }
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.ws = ws;
  // Al reconectar no podemos afirmar qué sigue en cola: la verdad la reconstruye
  // el gateway. Mejor limpiar que dejar un contador mintiendo.
  ws.onopen = () => {
    window.HubQueue?.connection(true);
    // El 'watch' de la sesión abierta pudo perderse si selectSession corrió con
    // el socket aún CONNECTING (WebSocket.send lanza y el try del caller lo traga).
    // Sin suscripción el gateway NO emite el 'final' de esa sesión -> barra pegada.
    flushPendingWatch();
    if (state.agent && state.current) sendWatch(state.agent, state.current);
    setGw(!!curAgent()?.connected);
    if (socketWasOpen && state.agent) {
      refreshKnownAsyncQuestions();
      loadAgents();
      loadSessions();
      reloadFinalMessages(state.current, { verifyRun: true, retryUnchanged: true });
    }
    socketWasOpen = true;
  };
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'hello' && m.user && m.user !== state.user) { location.reload(); return; }
    window.HubQueue?.consumeEvent(m);
    if (['artifacts_changed','sessions','final','aborted','error'].includes(m.type)) window.HubWorkInbox?.invalidate();
    // The artifact module also consumes this invalidation. It can be the
    // only notification that an assistant reply was saved to the transcript.
    if (m.type === 'artifacts_changed' && m.agentId === state.agent && m.sessionKey === state.current) {
      reloadFinalMessages(m.sessionKey, { verifyRun: true, retryUnchanged: true });
    }
    if (window.HubActivity?.consumeEvent(m)) return;
    if (m.type === 'hello') {
      window.HubModelSpeed?.reconnect();
      for (const agent of m.agents || []) {
        const current = state.agents.find(item => item.id === agent.id);
        if (current) current.connected = agent.connected;
      }
      setGw(!!curAgent()?.connected);
    }
    else if (m.type === 'gw') {
      if (!m.agentId || m.agentId === state.agent) setGw(m.connected);
      if (!m.connected) addError('Sin conexión con el Gateway', 'conn');
      else if (m.agentId === state.agent || !m.agentId) reloadFinalMessages(state.current, { verifyRun: true });
    }
    else if (m.type === 'sessions') {
      invalidateAsyncSessionQuestions(m);
      if (!m.agentId || m.agentId === state.agent) loadSessions();
    }
    else if (m.type === 'agent_activity') {
      scheduleAgentsReload();
      if (!m.agentId || m.agentId === state.agent) scheduleSessionListRefresh(250);
    }
    else if (m.type === 'model_speed_changed') window.HubModelSpeed?.changed(m);
    else if (m.type === 'model_speed_reasoning' && !isSettledRun(m)) window.HubModelSpeed?.reasoning(m);
    else if (m.type === 'models' || m.type === 'agent') scheduleAgentsReload();
    else if (m.type === 'delta') onDelta(m);
    else if (m.type === 'tool') onToolEvent(m);
    else if (m.type === 'phase') onPhaseEvent(m);
    else if (m.type === 'observer') onObserverEvent(m);
    else if (m.type === 'question') onQuestion(m);
    else if (m.type === 'async_question') onAsyncQuestion(m);
    else if (m.type === 'question_snapshot') onQuestionSnapshot(m);
    else if (m.type === 'approval') onApproval(m);
    else if (m.type === 'final' || m.type === 'aborted' || m.type === 'error') onTerminal(m);
    else if (m.type === 'send_error') {
      if (handleSendResult(m, false)) return;
      const agentName = (state.agents.find(a => a.id === m.agentId)?.name) || m.agentId;
      state.sessionError = { msg: `${agentName}: ${m.error || 'Error al enviar'}`, key: m.sessionKey, agentId: m.agentId, time: Date.now() };
      setRunning(m.agentId, m.sessionKey, false);
      addError(`${agentName}: ${m.error || 'Error al enviar'}`, 'error', m.diagnostic, m);
      if (m.agentId === state.agent && m.sessionKey === state.current) addMsg('system', 'Aviso: ' + (m.error || 'Error al enviar'));
    }
    else if (m.type === 'send_accepted') {
      handleSendResult(m, true);
      // Admission is not execution; recover the actual native pending inputs.
      markQueued(m.agentId, m.sessionKey, m.runId);
    }
    else if (m.type === 'abort_result') {
      handleStopResult(m);
    }
  };
  ws.onclose = event => {
    window.HubModelSpeed?.disconnected();
    window.HubQueue?.connection(false);
    setGw(false);
    window.HubActivity?.connection(false);
    for (const job of [...pendingSends.values()]) recoverSend(job, 'Se perdió la conexión antes de confirmar. El borrador sigue guardado.', true);
    if (event.code === 4401) { state.user = null; showLogin(); return; }
    wsRetry = setTimeout(connectWs, 2000);
  };
}

function setGw(on) {
  const connected = !!on && state.ws?.readyState === WebSocket.OPEN;
  $('gw-status').classList.toggle('on', connected);
  $('gw-status').setAttribute('aria-label', connected ? 'Conectado con el agente' : 'Sin conexión con el agente');
  $('gw-status').title = connected ? 'Conectado con el agente' : 'Sin conexión: el borrador se conserva';
  updateComposerState();
}

// ---------------------------------------------------------------------------
// Reanudar al volver a la app (movil): el SO puede matar el WS sin disparar
// onclose (socket medio-abierto) y la pagina quedaba stale -> F5 manual.
// Al hacerse visible: reconectar si el socket no esta OPEN (o estuvo oculta
// >60s) y resincronizar sesiones+historial si reconectamos o >30s fuera.
// ---------------------------------------------------------------------------
let hiddenAt = null;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  const awayMs = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = null;
  resumeFromBackground(awayMs);
});
window.addEventListener('online', () => resumeFromBackground(0));
window.addEventListener('focus', () => { if (!document.hidden) resumeFromBackground(0); });
window.addEventListener('pageshow', (e) => { if (e.persisted) resumeFromBackground(1e9); });

function resumeFromBackground(awayMs) {
  const ws = state.ws;
  const dead = !ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING;
  // En movil el socket se queda MEDIO ABIERTO al suspender la app: el navegador
  // lo cree OPEN pero el 'final' del turno ya no llega nunca. Con 5 s fuera
  // basta para haber perdido el cierre -> reconectar es barato, no hacerlo deja
  // la barra "trabajando" para siempre. (Antes: solo >60 s.)
  const mustReconnect = dead || awayMs > 5000;
  if (mustReconnect) {
    for (const job of [...pendingSends.values()]) recoverSend(job, 'Se interrumpió la confirmación del envío. El borrador sigue guardado.', true);
    try { if (ws) { ws.onclose = null; ws.onmessage = null; ws.close(); } } catch {}
    state.ws = null;
    window.HubQueue?.connection(false);
    window.HubActivity?.connection(false);
    setGw(false);
    connectWs();
  }
  if (state.agent) {
    loadSessions();
    // Recover in place: do not replace the composer, scroll or search context.
    if (state.current) window.HubQueue?.refresh(state.agent, state.current);
    reloadFinalMessages(state.current, { verifyRun: true });
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
function installSessionBrowseUI() {
  const filter = $('s-filter');
  if (filter && !$('session-search-modes')) {
    const modes = document.createElement('div'); modes.id = 'session-search-modes'; modes.className = 'session-search-modes';
    modes.setAttribute('role', 'group'); modes.setAttribute('aria-label', 'Dónde buscar');
    for (const [mode, label] of [['titles', 'Títulos'], ['messages', 'Mensajes']]) {
      const button = document.createElement('button'); button.type = 'button'; button.dataset.mode = mode; button.textContent = label;
      button.addEventListener('click', () => { sessionSearchMode = mode; renderSessions(); if (mode === 'messages') searchSessionMessages(); filter.focus(); });
      modes.appendChild(button);
    }
    const results = document.createElement('div'); results.id = 'session-search-results'; results.className = 'session-search-results hidden'; results.setAttribute('aria-label', 'Resultados en mensajes');
    filter.after(modes);
    $('session-list').before(results);
    filter.setAttribute('aria-controls', 'session-search-results session-list');
  }
  const titles = document.querySelector('.head-titles');
  if (titles && !$('btn-rename-session')) {
    const row = document.createElement('div'); row.className = 'chat-title-row';
    const title = $('chat-title'); title.before(row); row.appendChild(title);
    const button = document.createElement('button'); button.id = 'btn-rename-session'; button.type = 'button'; button.className = 'rename-session hidden'; button.textContent = '✎';
    button.title = 'Cambiar nombre de la conversación'; button.setAttribute('aria-label', button.title); button.addEventListener('click', openRename);
    row.appendChild(button);
    const editor = document.createElement('form'); editor.id = 'session-rename-form'; editor.className = 'session-rename-form hidden';
    const input = document.createElement('input'); input.id = 'session-rename-input'; input.type = 'text'; input.maxLength = 100; input.autocomplete = 'off'; input.setAttribute('aria-label', 'Nombre de la conversación'); input.setAttribute('aria-describedby', 'session-rename-status');
    const save = document.createElement('button'); save.type = 'submit'; save.textContent = 'Guardar';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancelar'; cancel.addEventListener('click', () => { renameEditing = null; renderRename(); button.focus(); });
    const status = document.createElement('div'); status.id = 'session-rename-status'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    editor.append(input, save, cancel, status); titles.appendChild(editor);
    input.addEventListener('input', () => { if (renameEditing) renameDrafts.set(renameEditing, { ...renameDrafts.get(renameEditing), label: input.value, error: null }); });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault();
      if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); cancel.click(); }
    });
    editor.addEventListener('submit', event => { event.preventDefault(); if (!event.isComposing) saveRename(); });
  }
  const controls = $('model-controls');
  if (controls && !$('model-summary')) {
    const summary = document.createElement('button'); summary.type = 'button'; summary.id = 'model-summary'; summary.className = 'model-summary'; summary.setAttribute('aria-controls', 'model-controls'); summary.setAttribute('aria-expanded', 'false');
    summary.addEventListener('click', () => setModelExpanded(!controls.classList.contains('expanded')));
    controls.before(summary);
  }
  const foot = document.querySelector('.sidebar-foot');
  if (foot && !$('btn-push-settings')) {
    const push = document.createElement('button'); push.type = 'button'; push.id = 'btn-push-settings'; push.title = 'Notificaciones de este dispositivo'; push.setAttribute('aria-label', push.title); push.textContent = '🔔'; push.classList.toggle('hidden', !pushSupported());
    push.addEventListener('click', () => {
      if(window.HubWorkInbox?.agendaEnabled()){
        const owner=state.user;
        const openSettings=()=>{if(owner===state.user)window.HubWorkInbox?.openSettings();};
        if(isMobile() && history.state?.hubNav && document.body.classList.contains('nav-open')){
          window.addEventListener('popstate',openSettings,{once:true});closeNav();
        }else openSettings();
        return;
      }
      try { localStorage.removeItem('hub.push.dismissed'); } catch {}
      pushPromptShown = false; renderPushPrompt(true);
    });
    foot.insertBefore(push, $('btn-logout'));
  }
  renderSessionSearch(); renderRename(); renderModelSummary();
}

function setModelExpanded(open) {
  $('model-controls').classList.toggle('expanded', open);
  renderModelSummary();
}

function renderModelSummary() {
  const summary = $('model-summary'), controls = $('model-controls');
  if (!summary || !controls) return;
  summary.classList.toggle('hidden', !state.current || controls.classList.contains('hidden'));
  const selected = id => $(id)?.selectedOptions?.[0]?.textContent || '';
  const provider = selected('provider-select'), model = selected('model-select'), effort = selected('effort-select');
  const agent = curAgent(), scope = rk(state.agent, state.current);
  const session = modelSettings.get(scope) || (state.sessions || []).find(item => item.key === state.current);
  const activeRef = session?.modelRef || '';
  const modelInfo = (agent?.models || []).find(item => modelReference(item) === activeRef);
  const shortModel = modelInfo ? (modelInfo.name || modelInfo.alias || modelInfo.id)
    : model.replace(/\s*·\s*[\d.,]+\s*[kKmMgG]?/, '').replace(/\s*·\s*Auto$/, '').trim();
  const text = [provider, model, effort].filter(Boolean).join(' · ');
  const chevron = document.createElement('span'); chevron.className = 'model-summary-chevron'; chevron.textContent = '›'; chevron.setAttribute('aria-hidden', 'true');
  const primary = document.createElement('span'); primary.className = 'model-summary-primary'; primary.textContent = shortModel ? 'Modelo · ' + [provider, shortModel].filter(Boolean).join(' · ') : 'Modelo y esfuerzo';
  const detail = document.createElement('span'); detail.className = 'model-summary-detail';
  const settingsStatus = $('model-settings-status');
  detail.textContent = settingsStatus && !settingsStatus.classList.contains('hidden') ? settingsStatus.textContent : 'Esfuerzo: ' + (effort || 'Auto');
  summary.replaceChildren(chevron, primary, detail);
  summary.title = text; summary.setAttribute('aria-label', 'Ajustes de esta sesión: ' + text);
  summary.classList.toggle('error', $('model-settings-status')?.classList.contains('error'));
  summary.setAttribute('aria-expanded', String(controls.classList.contains('expanded')));
  syncModelEntry();
}

function updateFilterSummary() {
  const label = $('filter-summary'), query = state.filter.trim(), full = sessionSearchMode === 'messages';
  const search = sessionSearchState;
  const pending = full && (search.loading || search.agent !== state.agent || search.query !== query);
  const count = full ? (pending ? '…' : search.error || search.indexing ? '?' : search.results.length + (search.truncated ? '+' : ''))
    : ($('session-list').dataset.matchCount || 0) + ' de ' + state.sessions.length;
  const scope = full ? 'Mensajes' : 'Títulos';
  const summary = query ? scope + ' · ' + count + ' · ' + query : full ? 'Buscar en mensajes' : 'Filtros y búsqueda';
  if (label.textContent !== summary) label.textContent = summary;
  label.title = summary;
  $('filter-clear').hidden = !query && !full;
  $('sidebar').classList.toggle('filter-active', !!query || full);
}
$('filter-clear').addEventListener('click', () => {
  clearTimeout(filterDebounce); sessionSearchVersion++;
  state.filter = ''; sessionSearchMode = 'titles';
  sessionSearchState = { agent:state.agent, query:'', results:[], loading:false, error:null };
  $('session-search-results').replaceChildren(); delete $('session-search-results').dataset.signature;
  $('s-filter').value = ''; renderSessions();
  $('session-tabs-toggle').closest('.sessions-wrap').scrollTop = 0;
  ($('session-tabs-toggle').getAttribute('aria-expanded') === 'true' ? $('s-filter') : $('session-tabs-toggle')).focus();
});
function renderSessionSearch() {
  const input = $('s-filter'), modes = $('session-search-modes'), box = $('session-search-results');
  if (!input || !box || !modes) return;
  if (!supports('messageSearch')) sessionSearchMode = 'titles';
  updateFilterSummary();
  modes.classList.toggle('hidden', !supports('messageSearch'));
  const full = sessionSearchMode === 'messages';
  input.placeholder = full ? 'Buscar en todos los mensajes…' : 'Buscar título de sesión…';
  input.setAttribute('aria-label', full ? 'Buscar contenido en todas las conversaciones de este agente' : 'Filtrar títulos de las sesiones cargadas');
  input.classList.remove('hidden');
  for (const button of modes.children) button.setAttribute('aria-pressed', String(button.dataset.mode === sessionSearchMode));
  $('session-list').classList.toggle('hidden', full);
  box.classList.toggle('hidden', !full);
  if (!full) return;
  const search = sessionSearchState;
  const signature = JSON.stringify([state.agent, state.filter, search]);
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature; box.replaceChildren();
  const note = document.createElement('div'); note.className = 'session-search-note'; note.setAttribute('role', 'status');
  note.textContent = !state.filter.trim() ? 'Busca dentro de todas las conversaciones visibles de este agente.'
    : search.loading ? 'Buscando en las conversaciones…' : search.error ? search.error
    : search.agent !== state.agent || search.query !== state.filter.trim() ? 'Buscando…'
    : !search.results.length ? (search.indexing ? 'Preparando el índice; puedes volver a buscar en unos segundos.' : 'No hay mensajes que coincidan.')
    : search.results.length + (search.truncated ? ' resultados · se muestran los primeros' : ' resultados');
  box.appendChild(note);
  if (search.error || search.indexing || search.truncated) {
    const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'session-search-retry'; retry.textContent = search.error ? 'Reintentar búsqueda' : 'Actualizar búsqueda'; retry.addEventListener('click', searchSessionMessages); box.appendChild(retry);
  }
  if (search.agent !== state.agent || search.query !== state.filter.trim()) return;
  for (const hit of search.results) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'session-search-hit';
    const title = document.createElement('strong'); title.textContent = hit.label || state.sessions.find(row => row.key === hit.sessionKey)?.label || 'Conversación';
    const snippet = document.createElement('span'); snippet.className = 'search-snippet'; snippet.textContent = hit.snippet;
    const meta = document.createElement('span'); meta.className = 'search-meta'; meta.textContent = (hit.role === 'user' ? 'Tú' : AGENT_NAME(state.agent)) + (hit.timestamp ? ' · ' + new Date(hit.timestamp).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' }) : '');
    button.append(title, snippet, meta);
    button.addEventListener('click', () => selectSession(hit.sessionKey, { label: title.textContent, anchor: { messageId: hit.messageId, sessionId: hit.sessionId } }));
    box.appendChild(button);
  }
  if (search.archivedTranscriptsExcluded) {
    const excluded = document.createElement('div'); excluded.className = 'session-search-note'; excluded.textContent = search.archivedTranscriptsExcluded + ' transcripciones archivadas no están disponibles para esta búsqueda.'; box.appendChild(excluded);
  }
}

async function searchSessionMessages() {
  if (!supports('messageSearch') || sessionSearchMode !== 'messages' || !state.agent) return;
  const agent = state.agent, query = state.filter.trim(), version = ++sessionSearchVersion;
  sessionSearchState = { agent, query, results: [], loading: !!query, error: null }; renderSessionSearch();
  if (!query) return;
  try {
    const response = await hubFetch('/api/session-search?' + new URLSearchParams({ agent, q: query }), { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok || result.error || !Array.isArray(result.results)) throw new Error(result.error || 'No se pudo buscar en el historial');
    if (version !== sessionSearchVersion || state.agent !== agent || state.filter.trim() !== query) return;
    sessionSearchState = { ...result, agent, query, loading: false, error: null };
  } catch (error) {
    if (version !== sessionSearchVersion || state.agent !== agent || state.filter.trim() !== query) return;
    sessionSearchState = { agent, query, results: [], loading: false, error: error.message || 'Búsqueda no disponible' };
  }
  renderSessionSearch();
}

function openRename() {
  if (!state.current) return;
  const scope = rk(state.agent, state.current);
  if (!renameDrafts.has(scope)) renameDrafts.set(scope, { label: state.sessions.find(row => row.key === state.current)?.label || $('chat-title').textContent, error: null, saving: false });
  renameEditing = scope; renderRename(); $('session-rename-input')?.focus(); $('session-rename-input')?.select();
}

function renderRename() {
  const button = $('btn-rename-session'), form = $('session-rename-form');
  if (!button || !form) return;
  button.classList.toggle('hidden', !state.current);
  const scope = rk(state.agent, state.current), editing = renameEditing === scope;
  form.classList.toggle('hidden', !editing); button.setAttribute('aria-expanded', String(editing));
  if (!editing) return;
  const draft = renameDrafts.get(scope);
  if ($('session-rename-input').value !== draft.label) $('session-rename-input').value = draft.label;
  for (const control of form.querySelectorAll('input,button')) control.disabled = !!draft.saving;
  const status = $('session-rename-status'); status.textContent = draft.saving ? 'Guardando nombre…' : draft.error || '';
  status.classList.toggle('error', !!draft.error); form.setAttribute('aria-busy', String(!!draft.saving));
}

async function saveRename() {
  const agent = state.agent, key = state.current, scope = rk(agent, key), draft = renameDrafts.get(scope);
  if (!key || renameEditing !== scope || !draft || draft.saving) return;
  const label = $('session-rename-input').value.trim();
  if (!label || label.length > 100) { draft.error = 'Escribe un nombre de entre 1 y 100 caracteres'; renderRename(); return; }
  draft.label = label; draft.saving = true; draft.error = null; renderRename();
  try {
    const response = await hubFetch('/api/session-rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent, key, label }) });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || 'No se pudo cambiar el nombre');
    renameDrafts.delete(scope);
    if (agent !== state.agent) return;
    const row = state.sessions.find(session => session.key === key); if (row) row.label = result.label || label;
    if (state.current === key) { $('chat-title').textContent = result.label || label; $('chat-title').title = result.label || label; renameEditing = null; renderRename(); $('btn-rename-session').focus(); }
    renderSessions();
  } catch (error) { draft.saving = false; draft.error = error.message || 'No se pudo cambiar el nombre'; if (state.agent === agent && state.current === key) renderRename(); }
}

function loadSessions() {
  const operation = readSessionList();
  sessionListOperation = operation;
  return operation;
}

const unreadAcks = new Map();
let sessionRefreshTimer = null;
function scheduleSessionListRefresh(delay = 300) {
  if (sessionRefreshTimer) return;
  sessionRefreshTimer = setTimeout(() => {
    sessionRefreshTimer = null;
    if (!document.hidden) loadSessions();
  }, delay);
}
// Lectura automática de la sesión abierta. El gateway decide si la marca sigue
// vigente: si otra pestaña creó un "no leído" más nuevo, expectedMarkedUnreadAt
// convierte esta petición en un no-op y el punto no se borra por error.
function acknowledgeUnread(agentId, key, row) {
  if (!agentId || !key || !row || !row.unread) return;
  const scope = rk(agentId, key);
  if (unreadAcks.has(scope)) return;
  const expected = Number.isSafeInteger(row.markedUnreadAt) ? row.markedUnreadAt : null;
  const request = hubFetch('/api/session-read', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: agentId, key, expectedMarkedUnreadAt: expected }),
  }).then(async response => {
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.error) return false;
    if (agentId !== state.agent) return true;
    const current = state.sessions.find(session => session.key === key);
    if (!current) return true;
    if (result.unread === false) {
      current.unread = false;
      current.markedUnreadAt = null;
      renderSessions();
      // Una lista que ya estaba en vuelo puede repintar el punto viejo. Releer
      // el estado autoritativo una vez ha terminado la confirmación.
      scheduleSessionListRefresh();
    } else if (result.unread === true) {
      current.unread = true;
      if (Number.isSafeInteger(result.markedUnreadAt)) current.markedUnreadAt = result.markedUnreadAt;
    } else {
      loadSessions();
    }
    return true;
  }).catch(() => false).finally(() => unreadAcks.delete(scope));
  unreadAcks.set(scope, request);
}

async function readSessionList() {
  if (!state.agent) return;
  const listVersion = ++sessionListVersion;
  const agentId = state.agent;
  const settingsEpoch = modelSettingsEpoch;
  const settingsReadVersion = ++modelSettingsReadSequence;
  const url = `/api/sessions?agent=${encodeURIComponent(state.agent)}`
    + (state.showAll ? '&all=1' : '')
    + (state.showOthers ? '&kind=others' : state.sessionView === 'central' ? '&kind=central' : '');
  const r = await hubFetch(url, {cache:'no-store',signal:AbortSignal.timeout(20000)})
    .then(r => r.ok ? r.json() : null).catch(() => null);
  if (agentId !== state.agent || listVersion !== sessionListVersion) return;
  if (!r || r.error || !Array.isArray(r.sessions)) {
    state.sessionsError = r?.error || 'No se pudo conectar con el servidor';
    renderSessionsNotice();
    if (!state.current && !state.sessions.length) showReadProblem('sessions');
    renderSessions();
    return;
  }
  if (!state.current && $('messages').querySelector('[data-failed-read="sessions"]')) {
    if (r.sessions.length) {
      $('messages').innerHTML = '<div class="empty-hint"><strong>Conversaciones disponibles</strong><div>Elige una conversación para continuar.</div></div>';
    } else renderEmpty();
  }
  state.sessionsError = null;
  renderSessionsNotice();
  const previousRow = state.sessions.find(session => session.key === state.current);
  state.sessions = r.sessions;
  if (settingsEpoch === modelSettingsEpoch && !modelSettingsPending) {
    for (const session of state.sessions) {
      const scope = rk(agentId, session.key);
      if ((modelSettingsReadVersions.get(scope) || 0) > settingsReadVersion) continue;
      modelSettings.set(scope, session);
      modelSettingsReadVersions.set(scope, settingsReadVersion);
    }
  }
  state.hiddenCount = r.hiddenCount || 0;
  state.othersCount = r.othersCount || 0;
  state.ownCount = r.ownCount || 0;
  state.centralCount = r.centralCount || 0;
  renderSessionTabs();
  // Si la sesión actual está fallada, actualizar la barra de estado
  if (state.current) {
    const cur = state.sessions.find(s => s.key === state.current);
    if (cur && isFailed(cur) && !isRunning(cur)) {
      state.sessionError = { msg: 'El último turno falló', key: state.current, agentId: state.agent, time: Date.now() };
      const el = $('run-status');
      el.classList.remove('hidden', 'done');
      el.classList.add('error');
      el.querySelector('.rs-dots').style.display = 'none';
      el.querySelector('.rs-text').textContent = `Aviso: ${state.sessionError.msg}`;
    }
  }
  renderSessions();
  const currentRow = state.sessions.find(session => session.key === state.current);
  if (currentRow?.hasActiveRun === true) confirmRunHint(agentId, currentRow.key);
  // Solo la lectura automática (sin marcador manual) se resuelve mientras la
  // conversación está abierta. Un "no leído" manual se conserva hasta abrirla
  // de nuevo, como en el Control UI.
  if (currentRow && currentRow.unread && currentRow.markedUnreadAt == null && !document.hidden) {
    acknowledgeUnread(agentId, currentRow.key, currentRow);
  }
  renderModels();
  // Paged and filtered lists need not contain the conversation that is open.
  if (state.current && !currentRow) refreshModelSettings(agentId, state.current);
  else if (currentRow && previousRow && contextSignature(currentRow) !== contextSignature(previousRow)) {
    // The list is a hint, not a newer reading of this conversation's context.
    scheduleContextRefresh(agentId, state.current);
  }
  reconcileRuns();   // el gateway ya dijo quién tiene turno activo: ajustar la barra
}

function renderSessionTabs() {
  for (const [view, id] of [['general', 'hub'], ['central', 'central']]) {
    const button = $('tab-' + id);
    if (!button) continue;
    const selected = state.sessionView === view;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  const hubCount = $('tab-hub-count');
  const centralCount = $('tab-central-count');
  if (hubCount) hubCount.textContent = state.ownCount ? String(state.ownCount) : '';
  if (centralCount) centralCount.textContent = state.centralCount ? String(state.centralCount) : '';
  const current = $('session-view-current');
  if (current) current.textContent = state.showOthers ? 'Otras' : state.sessionView === 'central' ? 'Central' : 'HUB';
}

function renderSessionViewControls() {
  const others = $('btn-session-others');
  others.classList.toggle('hidden', !state.othersCount && !state.showOthers);
  others.textContent = state.showOthers ? 'Volver a sesiones' : `Otras (${state.othersCount})`;
  others.setAttribute('aria-pressed', String(state.showOthers));
  const sort = $('btn-session-sort');
  sort.classList.toggle('hidden', state.showOthers || !state.sessions.length);
  const recent = state.sortMode === 'recientes';
  sort.textContent = recent ? 'Recientes' : 'Por días';
  sort.title = recent ? 'Actividad más reciente primero' : 'Conversaciones agrupadas por días';
  sort.setAttribute('aria-pressed', String(recent));
  const archive = $('btn-session-archive');
  archive.classList.toggle('hidden', state.showOthers || !state.showAll && !state.hiddenCount);
  archive.textContent = state.showAll ? 'Solo hoy' : `Anteriores (${state.hiddenCount})`;
  archive.setAttribute('aria-pressed', String(state.showAll));
}

function collapseSessionTabs() {
  $('session-tabs-toggle')?.setAttribute('aria-expanded', 'false');
}

function setSessionView(view) {
  if (!['general', 'central'].includes(view)) return;
  if (view === 'central' && !$('tab-central')) return;
  if (state.sessionView === view && !state.showOthers) return;
  state.sessionView = view;
  state.showOthers = false;
  state.showAll = false;
  state.filter = '';
  sessionSearchVersion++;
  sessionSearchState = { agent: state.agent, query: '', results: [], loading: false, error: null };
  renderSessionSearch();
  renderSessionTabs();
  collapseSessionTabs();
  loadSessions();
}

$('session-tabs-toggle').addEventListener('click', () => {
  const button = $('session-tabs-toggle');
  const open = button.getAttribute('aria-expanded') !== 'true';
  button.setAttribute('aria-expanded', String(open));
  // The filters live at the start of the same scrollport as the conversation list.
  button.closest('.sessions-wrap').scrollTop = 0;
});

$('tab-hub')?.addEventListener('click', () => setSessionView('general'));
$('tab-central')?.addEventListener('click', () => setSessionView('central'));
for (const [view, id] of [['general', 'hub'], ['central', 'central']]) {
  $('tab-' + id)?.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const next = view === 'general' ? 'central' : 'general';
    setSessionView(next);
    $('tab-' + (next === 'general' ? 'hub' : 'central')).focus();
  });
}

$('btn-session-others').addEventListener('click', () => {
  state.showOthers = !state.showOthers;
  renderSessionTabs();
  loadSessions();
});
$('btn-session-sort').addEventListener('click', () => {
  state.sortMode = state.sortMode === 'recientes' ? 'dia' : 'recientes';
  try { localStorage.setItem('hub.sort', state.sortMode); } catch {}
  renderSessions();
});
$('btn-session-archive').addEventListener('click', () => {
  state.showAll = !state.showAll;
  loadSessions();
});

function renderSessionsNotice() {
  const notice = $('sessions-notice');
  if (!notice) return;
  notice.replaceChildren();
  notice.classList.toggle('hidden', !state.sessionsError);
  if (!state.sessionsError) return;
  const text = document.createElement('span');
  text.textContent = state.sessions.length ? 'No se pudo actualizar. Se conserva la última lista.' : 'No se pudieron cargar las sesiones.';
  text.title = state.sessionsError;
  const retry = document.createElement('button');
  retry.textContent = 'Reintentar';
  retry.addEventListener('click', retrySessionRead);
  notice.append(text, retry);
}

// ---------------------------------------------------------------------------
// Session model preferences: API -> model, with gateway-owned effort profiles.
// ---------------------------------------------------------------------------
function modelReference(model) {
  return model.ref || (model.provider ? model.provider + '/' + model.id : model.id);
}

function syncModelSelect(select, choices, value, disabled, title) {
  const signature = JSON.stringify(choices);
  // Avoid replacing an open native picker on unrelated session refreshes.
  if (select.dataset.choices !== signature) {
    select.replaceChildren(...choices.map(choice => {
      const option = document.createElement('option');
      option.value = choice.value;
      option.textContent = choice.label;
      option.disabled = !!choice.disabled;
      return option;
    }));
    select.dataset.choices = signature;
  }
  if (select.value !== value) select.value = value;
  if (select.disabled !== disabled) select.disabled = disabled;
  select.title = title;
}

function effortLabel(level) {
  if (!level) return '';
  const labels = { off: 'Sin razonamiento', minimal: 'Mínimo', low: 'Bajo', medium: 'Medio', high: 'Alto', xhigh: 'Muy alto', adaptive: 'Adaptativo', max: 'Máximo', ultra: 'Ultra' };
  return level.label && level.label !== level.id ? level.label : (labels[level.id] || level.label || level.id);
}

function renderModels() {
  updateCtx();
  window.HubUsage?.sync();
  window.HubModelSpeed?.sync();
  const controls = $('model-controls');
  const a = curAgent();
  controls.classList.toggle('hidden', !supports('modelSettings') || !a || !state.current);
  if (!supports('modelSettings')) { renderModelSummary(); return; }
  if (!a || !state.current) return;
  const scope = rk(state.agent, state.current);
  const s = modelSettings.get(scope) || state.sessions.find(session => session.key === state.current);
  const models = a.models || [];
  const activeRef = s?.modelRef || '';
  const activeModel = models.find(model => modelReference(model) === activeRef);
  const activeProvider = s?.modelProvider || activeModel?.provider || '';
  const draft = modelProviderDraft?.scope === scope && models.some(model => model.provider === modelProviderDraft.provider)
    ? modelProviderDraft.provider : null;
  const provider = draft ?? activeProvider;
  const preview = provider !== activeProvider;
  // Settings describe the model, not current execution. That cached snapshot
  // may still say active after the terminal/queue events have settled the run.
  const busy = !!modelSettingsPending || state.running || stopPending.has(scope);
  const unavailable = !a.connected || !s;
  const locked = !!a.lockedModel || !!s?.modelSelectionLocked;
  const lockedNote = a.modelNote || (s?.modelSelectionLocked ? 'Modelo fijado para esta sesión' : 'Modelo fijado para este agente');
  const providers = [...new Set([...models.map(model => model.provider).filter(Boolean), ...(activeProvider ? [activeProvider] : [])])].sort((left, right) => left.localeCompare(right, 'es'));
  const providerOptions = providers.map(value => ({ value, label: value }));
  if (!provider) providerOptions.unshift({ value: '', label: 'Cargando…' });
  syncModelSelect($('provider-select'), providerOptions, provider, busy || unavailable || locked || !models.length,
    locked ? lockedNote : 'API / proveedor del modelo');
  const providerModels = models.filter(model => model.provider === provider);
  const modelOptions = providerModels.sort((left, right) => (left.alias || left.name || left.id).localeCompare(right.alias || right.name || right.id, 'es', { numeric: true }))
    .map(model => ({ value: modelReference(model), disabled: model.available === false,
      label: (locked && modelReference(model) === activeRef ? 'Bloqueado · ' : '') + (model.alias ? model.alias + ' · ' : '') + (model.name || model.id)
      + (model.contextWindow ? ' · ' + fmtK(model.contextWindow) : '')
      + (!preview && modelReference(model) === activeRef && !s?.modelOverrideSource ? ' · Auto' : '')
      + (model.available === false ? ' · No disponible' : '') }));
  if (preview) modelOptions.unshift({ value: '', label: 'Elige un modelo…', disabled: true });
  else if (!modelOptions.some(option => option.value === activeRef)) {
    modelOptions.unshift({ value: activeRef, label: (locked ? 'Bloqueado · ' : '') + (s?.model || 'Cargando…'), disabled: true });
  }
  syncModelSelect($('model-select'), modelOptions, preview ? '' : activeRef, busy || unavailable || locked || !models.length,
    locked ? lockedNote : (s?.modelOverrideSource === 'user' ? 'Modelo fijado para esta sesión: ' : 'Modelo efectivo de esta sesión: ') + activeRef);
  const levels = Array.isArray(s?.thinkingLevels) ? s.thinkingLevels : activeModel?.thinkingLevels;
  const hasEffort = Array.isArray(levels) && levels.length > 0 && !(levels.length === 1 && levels[0].id === 'off');
  const defaultLevel = s?.thinkingDefault ?? activeModel?.thinkingDefault;
  const defaultLabel = effortLabel(levels?.find(level => level.id === defaultLevel) || (defaultLevel ? { id: defaultLevel } : null));
  const effortOptions = hasEffort && !preview
    ? [{ value: '', label: 'Auto' + (defaultLabel ? ' · ' + defaultLabel : ' · del agente') }, ...levels.map(level => ({ value: level.id, label: effortLabel(level) }))]
    : [{ value: '', label: preview ? 'Elige un modelo' : Array.isArray(levels) && levels.length ? 'Sin razonamiento' : 'No disponible' }];
  const effortValue = hasEffort && !preview ? (s?.thinkingLevel || '') : '';
  if (effortValue && !effortOptions.some(option => option.value === effortValue)) effortOptions.push({ value: effortValue, label: effortValue + ' · actual', disabled: true });
  syncModelSelect($('effort-select'), effortOptions, effortValue, busy || unavailable || preview || !hasEffort,
    'Esfuerzo para esta sesión. Auto hereda el valor del agente; no muestra ni oculta el razonamiento.');
  $('model-reset').disabled = busy || unavailable || locked || (!s?.modelOverrideSource && !draft);
  controls.setAttribute('aria-busy', String(!!modelSettingsPending));
  const notice = modelSettingsNotice?.scope === scope ? modelSettingsNotice : null;
  const status = $('model-settings-status');
  const text = modelSettingsPending ? 'Guardando cambios…' : notice?.error ? notice.error
    : !a.connected ? 'Sin conexión con el agente.' : !s ? 'Cargando ajustes…'
    : state.running ? 'Podrás cambiar los ajustes al terminar el turno.'
    : !locked && providerModels.length && providerModels.every(model => model.available === false) ? 'Este proveedor no está disponible ahora. El catálogo se actualiza automáticamente.'
    : preview ? 'Elige un modelo para cambiar de API.' : '';
  status.textContent = text;
  status.classList.toggle('hidden', !text);
  status.classList.toggle('error', !!notice?.error && !modelSettingsPending);
  renderModelSummary();
  updateComposerState();
}

async function refreshModelSettings(agentId = state.agent, key = state.current) {
  if (!supports('modelSettings') || !state.user || !agentId || !key) return null;
  const scope = rk(agentId, key), epoch = modelSettingsEpoch, navigation = chatNavigationVersion, user = state.user;
  const pending = modelSettingsReads.get(scope);
  if (pending?.epoch === epoch && pending.navigation === navigation && pending.user === user) return pending.promise;
  const isCurrent = () => state.user === user && state.agent === agentId && state.current === key
    && chatNavigationVersion === navigation && modelSettingsEpoch === epoch;
  const readVersion = ++modelSettingsReadSequence;
  const promise = (async () => {
    try {
      const response = await hubFetch('/api/session-settings?' + new URLSearchParams({ agent: agentId, key }), { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      const result = await response.json();
      if (!response.ok || !result.settings) throw new Error(result.error || 'No se pudieron leer los ajustes');
      if (!isCurrent()) return null;
      if (Object.hasOwn(result.settings, 'contextWindowTokens')) exactContext = { settings: result.settings, epoch, navigation, user, scope };
      if ((modelSettingsReadVersions.get(scope) || 0) <= readVersion) {
        modelSettings.set(scope, result.settings);
        modelSettingsReadVersions.set(scope, readVersion);
      }
      return result.settings;
    } catch (error) {
      if (isCurrent()) modelSettingsNotice = { scope, error: error.message };
      return null;
    } finally {
      if (modelSettingsReads.get(scope)?.readVersion === readVersion) modelSettingsReads.delete(scope);
      if (isCurrent()) renderModels();
    }
  })();
  modelSettingsReads.set(scope, { epoch, navigation, user, readVersion, promise });
  return promise;
}

async function saveModelSettings(patch) {
  if (stopPending.has(rk(state.agent, state.current))) { renderModels(); return; }
  if (!supports('modelSettings') || !state.agent || !state.current || modelSettingsPending || state.running) { renderModels(); return; }
  const agentId = state.agent, key = state.current, scope = rk(agentId, key);
  modelSettingsEpoch++;
  modelSettingsPending = { scope };
  modelSettingsNotice = null;
  renderModels();
  try {
    const response = await hubFetch('/api/session-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: agentId, key, ...patch }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok || !result.settings) throw new Error(result.error || 'No se pudo guardar el cambio');
    modelSettings.set(scope, result.settings);
    if (modelProviderDraft?.scope === scope) modelProviderDraft = null;
    if (rk(state.agent, state.current) === scope) toast('model' in patch ? 'Modelo actualizado para esta sesión' : 'Esfuerzo actualizado para esta sesión');
  } catch (error) {
    modelSettingsNotice = { scope, error: 'No se pudo confirmar el cambio: ' + error.message };
    if (modelProviderDraft?.scope === scope) modelProviderDraft = null;
    await refreshModelSettings(agentId, key);
  } finally {
    modelSettingsPending = null;
    modelSettingsEpoch++;
    renderModels();
    // Refresh only after settling the patch, and never transplant its data to another agent.
    if (state.agent === agentId) loadSessions();
  }
}

$('provider-select').addEventListener('change', event => {
  modelProviderDraft = { scope: rk(state.agent, state.current), provider: event.target.value };
  modelSettingsNotice = null;
  renderModels();
});
$('model-select').addEventListener('change', event => {
  const option = event.target.selectedOptions[0];
  if (option?.value && !option.disabled && !event.target.disabled) saveModelSettings({ model: option.value });
});
$('effort-select').addEventListener('change', event => saveModelSettings({ thinkingLevel: event.target.value || null }));
$('model-reset').addEventListener('click', () => {
  modelProviderDraft = null;
  saveModelSettings({ model: null });
});

// Un título que se pueda leer de un vistazo: etiqueta, o la primera frase.
function sessionTitle(s) {
  const label = String(s.label || '').trim();
  if (label && label !== 'Sin título') return label;
  if (s.snippet) return s.snippet;
  return s.kind === 'session' ? 'Sesión sin título' : 'Sin título';
}

// Cabecera de día, con ancla temporal: sin fecha, tres "miércoles" no dicen nada.
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((today - day) / 864e5);
  const short = d.toLocaleDateString('es-ES', { day: '2-digit', month: 'short' }).replace('.', '');
  if (diff === 0) return 'Hoy · ' + short;
  if (diff === 1) return 'Ayer · ' + short;
  if (diff < 7) return d.toLocaleDateString('es-ES', { weekday: 'long' }) + ' ' + short;
  return d.toLocaleDateString('es-ES', d.getFullYear() === today.getFullYear()
    ? { day: '2-digit', month: 'short' }
    : { day: '2-digit', month: 'short', year: 'numeric' }).replace('.', '');
}

let sessionListGesture = null;
let sessionListRenderPending = false;
$('session-list').addEventListener('pointerdown', event => {
  if (event.button === 0) sessionListGesture = event.pointerId;
}, true);
function releaseSessionListGesture(event) {
  if (sessionListGesture === null || (event.type !== 'blur' && event.pointerId !== sessionListGesture)) return;
  sessionListGesture = null;
  // The click belongs to the original down target. Keep it attached through
  // dispatch of click, including on touch; cancelled gestures never navigate.
  setTimeout(() => {
    if (!sessionListRenderPending) return;
    sessionListRenderPending = false;
    renderSessions();
  }, 0);
}
window.addEventListener('pointerup', releaseSessionListGesture, true);
window.addEventListener('pointercancel', releaseSessionListGesture, true);
window.addEventListener('blur', releaseSessionListGesture);

function renderSessions() {
  if (sessionListGesture !== null) { sessionListRenderPending = true; return; }
  const el = $('session-list');
  el.innerHTML = '';
  const q = state.filter.trim().toLowerCase();
  const match = (s) => !q || (sessionTitle(s) + ' ' + (s.snippet || '') + ' ' + (s.label || '')).toLowerCase().includes(q);
  const byKey = new Map(state.sessions.map(s => [s.key, s]));
  const visible = new Set(state.sessions.filter(match).map(s => s.key));
  $('session-list').dataset.matchCount = String(visible.size);
  if (q) {
    for (const key of [...visible]) {
      const visited = new Set([key]);
      let parentKey = byKey.get(key)?.parentKey;
      while (parentKey && byKey.has(parentKey) && !visited.has(parentKey)) {
        visited.add(parentKey);
        visible.add(parentKey);
        parentKey = byKey.get(parentKey).parentKey;
      }
    }
  }
  const rows = state.sessions.filter(s => visible.has(s.key));

  // Árbol: cada fila cuelga de su padre si el padre está en la vista
  const children = new Map();
  const roots = [];
  for (const s of rows) {
    if (s.parentKey && visible.has(s.parentKey)) {
      if (!children.has(s.parentKey)) children.set(s.parentKey, []);
      children.get(s.parentKey).push(s);
    } else roots.push(s);
  }
  // Un hijo con el padre plegado no se pinta
  const hidden = new Set();
  const walkHide = (key) => {
    for (const child of children.get(key) || []) {
      if (hidden.has(child.key)) continue;
      hidden.add(child.key);
      walkHide(child.key);
    }
  };
  if (!q) for (const key of children.keys()) if (isTreeCollapsed(key)) walkHide(key);

  if (children.size) {
    const toolbar = document.createElement('div');
    toolbar.className = 's-tree-tools';
    const summary = document.createElement('span');
    summary.textContent = roots.length + ' principal' + (roots.length === 1 ? '' : 'es') + ' · ' + (rows.length - roots.length) + ' derivadas';
    const toggleAll = document.createElement('button');
    toggleAll.className = 'archive-toggle';
    const allCollapsed = [...children.keys()].every(key => isTreeCollapsed(key));
    toggleAll.textContent = allCollapsed ? 'Desplegar todo' : 'Plegar todo';
    toggleAll.disabled = !!q;
    toggleAll.addEventListener('click', () => {
      for (const key of children.keys()) state.collapsed[key] = !allCollapsed;
      renderSessions();
    });
    toolbar.append(summary, toggleAll);
    el.appendChild(toolbar);
  }

  // Orden: primero las raíces (fijadas y luego por actividad); cada raíz arrastra
  // a sus descendientes justo detrás, ordenados igual.
  const byRecent = (a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || ((b.updatedAt || 0) - (a.updatedAt || 0));
  const ordered = [];
  const seen = new Set();
  const push = (s, depth, parent, isLast) => {
    if (seen.has(s.key)) return;
    seen.add(s.key);
    ordered.push({ s, depth, parent, isLast: !!isLast });
    const kids = (children.get(s.key) || []).slice().sort(byRecent);
    kids.forEach((k, i) => push(k, depth + 1, s, i === kids.length - 1));
  };
  const dayOf = (s) => s.groupAt || s.updatedAt || 0;
  for (const s of roots.slice().sort(byRecent)) push(s, 0, null);
  // Restos (padres plegados cuyo ancestro no está): no perder filas por el camino
  for (const s of rows) if (!seen.has(s.key)) push(s, 0, null);

  let lastDay = '';
  const flat = state.sortMode === 'recientes';
  for (const { s, depth, isLast } of ordered) {
    const isLastChildOf = isLast && depth > 0;
    if (hidden.has(s.key)) continue;
    // Orden por días: cabecera de día y todo plano (como siempre).
    // Orden por recientes: sin cabeceras, árbol conservado y toda la lista arriba
    // por actividad — la sesión en uso nunca se pierde abajo.
    const dl = !flat && dayOf(s) ? dayLabel(dayOf(s)) : '';
    if (dl && depth === 0 && dl !== lastDay) {
      lastDay = dl;
      const h = document.createElement('div');
      h.className = 's-day';
      h.textContent = dl;
      el.appendChild(h);
    }
    const d = document.createElement('div');
    const dep = Math.min(depth, 5);
    d.className = 'session-item depth-' + dep + (depth ? ' child' : '')
      + ((children.get(s.key) || []).length ? ' has-kids' : '')
      + (isLastChildOf ? ' last' : '')
      + (s.key === state.current ? ' active' : '');
    d.style.setProperty('--ind', Math.min(depth, 5) * 14 + 'px');
    d.dataset.key = s.key;
    d.tabIndex = 0;
    d.setAttribute('role', 'link');
    d.setAttribute('aria-label', 'Abrir ' + sessionTitle(s));
    if (s.key === state.current) d.setAttribute('aria-current', 'page');
    d.title = depth ? 'Nace de: ' + (s.parentLabel || 'otra sesión') : '';
    const dot = document.createElement('span');
    dot.className = 's-dot' + (s.unread ? ' on' : '');
    if (s.unread) dot.title = 'Sin leer';
    const main = document.createElement('div');
    main.className = 's-main';
    const label = document.createElement('span');
    label.className = 's-label' + (s.unread ? ' unread' : '');
    if (s.pinned) { const p = document.createElement('span'); p.className = 's-pin'; p.append(window.HubMarks?.icon('pin') || '• '); label.appendChild(p); }
    // Indicador de error (fallo del LLM, timeout, etc.)
    if (isFailed(s)) { const f = document.createElement('span'); f.className = 's-fail'; f.textContent = '❌ '; label.appendChild(f); }
    // Marcador: esta sesión tiene una pregunta esperando tu clic (antes se escondía
    // si no la tenías abierta y el agente parecía "trabajando").
    const nAsk = Object.values(state.questions).filter(x => x.agentId === state.agent && x.sessionKey === s.key).length;
    if (nAsk) {
      const qm = document.createElement('span');
      qm.className = 's-ask'; qm.textContent = 'Pendiente · ';
      qm.title = nAsk + ' pregunta' + (nAsk === 1 ? '' : 's') + ' esperando respuesta';
      label.appendChild(qm);
    }
    label.appendChild(document.createTextNode(sessionTitle(s)));
    main.appendChild(label);
    const sub = String(s.snippet || '').trim();
    const subEl = document.createElement('span');
    const tipo = s.kindLabel || '';
    if (depth) {
      // Expandido ya se ve quién es hijo: el "de quién nace" solo sirve plegado.
      const madre = s.parentLabel || 'otra sesión';
      const origen = tipo === 'subagente' ? '↳ subtarea de: ' + madre
        : tipo ? '↳ ' + tipo + ' de: ' + madre
        : '↳ derivada de: ' + madre;
      if (!q && s.parentKey && isTreeCollapsed(s.parentKey)) {
        subEl.className = 's-sub s-tag';
        const cola = sub && sub !== sessionTitle(s) ? sub.slice(0, 46) : '';
        subEl.textContent = origen + (cola ? ' · ' + cola : '');
      } else {
        const isSnippet = !!sub && sub !== sessionTitle(s);
        subEl.className = 's-sub' + (isSnippet ? '' : ' s-tag');
        subEl.textContent = isSnippet ? sub : (tipo || '');
      }
    } else {
      const isSnippet = !!sub && sub !== sessionTitle(s);
      subEl.className = 's-sub' + (isSnippet ? '' : ' s-tag');
      subEl.textContent = isSnippet ? sub : tipo;
    }
    if (subEl.textContent) main.appendChild(subEl);
    const meta = document.createElement('span');
    meta.className = 's-meta';
    const statusChip = sessionStatusChip(s, nAsk);
    if (statusChip) meta.appendChild(statusChip);
    main.appendChild(meta);
    // Columna de árbol (slot fijo en todas las filas: la columna del título no baila)
    const tw = document.createElement('span');
    tw.className = 's-tw';
    const right = document.createElement('div');
    right.className = 's-right';
    // Plegar/desplegar el árbol de esta sesión
    if ((children.get(s.key) || []).length) {
      const t = document.createElement('button');
      t.className = 's-toggle';
      const n = (children.get(s.key) || []).length;
      // Un solo glifo que rota al abrir: se ve el estado de un vistazo
      const chev = document.createElement('span');
      chev.className = 'chev'; chev.textContent = '▶';
      const expanded = !!q || !isTreeCollapsed(s.key);
      t.appendChild(chev);
      t.classList.toggle('open', expanded);
      t.title = (expanded ? 'Ocultar' : 'Mostrar') + ' ' + n + ' sesión' + (n === 1 ? '' : 'es') + ' derivada' + (n === 1 ? '' : 's');
      t.setAttribute('aria-label', t.title + ' de ' + sessionTitle(s));
      t.setAttribute('aria-expanded', String(expanded));
      t.disabled = !!q;
      const branch = document.createElement('span');
      branch.className = 's-branch';
      branch.textContent = n + ' derivada' + (n === 1 ? '' : 's') + (expanded ? '' : ' · plegadas');
      meta.appendChild(branch);
      t.addEventListener('click', (e) => {
        e.stopPropagation();
        state.collapsed[s.key] = !isTreeCollapsed(s.key);
        renderSessions();
      });
      tw.appendChild(t);
    }
    const date = document.createElement('span');
    date.className = 's-date';
    date.textContent = fmtDate(s.updatedAt);
    right.appendChild(date);
    const mobileDate = date.cloneNode(true);
    mobileDate.classList.add('s-mobile-date');
    meta.appendChild(mobileDate);
    // Botón fijar/desfijar
    const pin = document.createElement('button');
    pin.className = 's-pin-btn';
    pin.append(window.HubMarks?.icon('pin') || '•');
    pin.classList.toggle('on', !!s.pinned);
    pin.title = s.pinned ? 'Desfijar sesión' : 'Fijar sesión arriba';
    pin.setAttribute('aria-label',pin.title);
    pin.addEventListener('click', async (e) => {
      e.stopPropagation();
      const newPinned = !s.pinned;
      try {
        const r = await hubFetch('/api/pin', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agent: state.agent, key: s.key, pinned: newPinned }),
        }).then(r => r.json());
        if (r.error) { toast(r.error); return; }
        s.pinned = newPinned;  // optimista: actualizar inmediato sin esperar loadSessions
        pin.classList.toggle('on', newPinned);
        renderSessions();  // refresca orden (pinned arriba)
        toast(newPinned ? 'Conversación fijada' : 'Conversación desfijada');
      } catch (e) { toast('Error al fijar: ' + (e.message || e)); }
    });
    right.appendChild(pin);
    const del = document.createElement('button');
    del.className = 's-del'; del.append(window.HubMarks?.icon('trash') || '×'); del.title = 'Borrar sesión'; del.setAttribute('aria-label',del.title);
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!supports('sessionDeletion')) return;
      if (!confirm(`¿Borrar la sesión "${sessionTitle(s)}"?`)) return;
      const agent = state.agent;
      del.disabled = true;
      try {
        const response = await hubFetch(`/api/sessions?agent=${encodeURIComponent(agent)}&key=${encodeURIComponent(s.key)}`, { method: 'DELETE' });
        const result = await response.json();
        if (!response.ok || result.error) throw new Error(result.error || 'No se pudo borrar la sesión');
        clearDraft(agent, s.key);
        if (state.agent === agent) {
          if (state.current === s.key) { state.current = null; savePos(); renderEmpty(); }
          loadSessions();
        }
      } catch (error) { toast('No se pudo borrar: ' + error.message); }
      finally { del.disabled = false; }
    });
    if (supports('sessionDeletion')) right.appendChild(del);
    d.append(tw, dot, main, right);
    d.addEventListener('click', () => selectSession(s.key));
    d.addEventListener('keydown', event => {
      if (event.target !== d || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault(); selectSession(s.key);
    });
    el.appendChild(d);
  }

  // Buscador (siempre en el DOM, solo se muestra/oculta)
  const box = document.getElementById('s-filter');
  if (box) {
    box.value = state.filter;
    box.classList.remove('hidden');
  }
  renderSessionSearch();

  renderSessionViewControls();

  if (!rows.length) {
    const hint = document.createElement('div');
    hint.className = 'sidebar-empty';
    hint.textContent = state.sessionsError ? 'Las sesiones aparecerán cuando se recupere la conexión.' : state.filter ? 'Ninguna sesión coincide.'
      : state.showOthers ? 'Sin sesiones de fondo.' : 'Sin sesiones hoy. Pulsa ＋ para empezar.';
    el.appendChild(hint);
  }
}

$('btn-new').addEventListener('click', createSession);

async function createSession() {
  if (!state.agent || newSessionPending) return;
  // Una sesión manual pertenece al HUB: las de Central necesitan el contexto
  // de un mensaje y se crean desde esa aplicación.
  if (state.sessionView !== 'general') { state.sessionView = 'general'; renderSessionTabs(); }
  const agent = state.agent, navigation = chatNavigationVersion;
  saveDraft();
  const operation = { agent, id: newSessionRetries.get(agent) || newClientId() };
  newSessionRetries.set(agent, operation.id);
  newSessionPending = operation;
  const button = $('btn-new'); button.disabled = true; button.setAttribute('aria-busy', 'true');
  try {
    const response = await hubFetch('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent, idempotencyKey: operation.id }) });
    const result = await response.json();
    if (!response.ok || result.error || !result.key) throw new Error(result.error || 'No se pudo crear la sesión');
    newSessionRetries.delete(agent);
    if (agent !== state.agent || navigation !== chatNavigationVersion) { toast('Nueva sesión creada en ' + AGENT_NAME(agent)); return; }
    state.showAll = false; state.showOthers = false; state.filter = '';
    await loadSessions();
    if (agent === state.agent && navigation === chatNavigationVersion) await selectSession(result.key, { label: result.label || 'Nueva sesión' });
  } catch (error) { if (state.agent === agent) showNewSessionFailure(error.message, agent); else toast('No se pudo crear en ' + AGENT_NAME(agent) + ': ' + error.message); }
  finally {
    if (newSessionPending === operation) newSessionPending = null;
    button.disabled = false; button.removeAttribute('aria-busy');
  }
}

function showNewSessionFailure(message, agent) {
  const notice = $('sessions-notice'); notice.classList.remove('hidden'); notice.replaceChildren();
  const text = document.createElement('span'); text.textContent = message || 'No se pudo crear la sesión';
  const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Reintentar';
  retry.addEventListener('click', () => { if (state.agent === agent) createSession(); });
  notice.append(text, retry);
}

async function selectSession(key, options = {}) {
  window.HubUsage?.reset();
  window.HubModelSpeed?.reset();
  const agentId = state.agent;
  if (state.current && state.current !== key) saveDraft();
  const navigationVersion = ++chatNavigationVersion;
  const historyVersion = ++historyReadSequence;
  historyReadVersions.set(rk(agentId, key), historyVersion);
  const questionEpoch = asyncQuestionEpochs.get(rk(agentId, key));
  const sameChat = state.current === key;
  state.current = key;
  clearContextReading();
  state.historyLoading = true;
  state.sessionError = null;
  if (!sameChat) {
    setModelExpanded(false);
    lastRunHintCheck = -Infinity;
    clearTimeout(RUN.doneTimer);
    // Do not carry another chat's live display or replay the cached status.
    setRunningUI(pendingSends.has(rk(agentId, key)));
  }
  syncDocuments(true);
  window.HubVoice?.select(voiceContext());
  window.HubTalk?.select(voiceContext());
  renameEditing = null;
  if (liveHistory) clearTimeout(liveHistory.timer);
  liveHistory = null;
  deliveredFinals.clear();
  const page = { agentId, key, messages: [], loading: false, nextOffset: null, totalMessages: null, hasMore: false, focused: !!options.anchor, anchor: options.anchor || null };
  historyPages.set(rk(agentId, key), page);
  while (historyPages.size > 12) historyPages.delete(historyPages.keys().next().value);
  renderRename();
  modelProviderDraft = null;
  renderModels();
  refreshModelSettings(agentId, key);
  state.sessionError = null;   // error de otra sesión no aplica
  state.streamBubble = null; state.streamText = ''; clearLiveTools();   // no arrastrar stream de otra sesión
  savePos();
  restoreDraft();
  // En móvil, elegir sesión cierra el cajón — salvo cuando venimos de cambiar de
  // agente (mobileKeepNav): ahí queremos seguir viendo la lista.
  if (mobileKeepNav) mobileKeepNav = false;
  else closeNav();
  renderSessions();
  const s = state.sessions.find(x => x.key === key);
  const a = curAgent();
  $('chat-title').textContent = options.label || (s ? sessionTitle(s) : 'Conversación');
  $('chat-title').title = $('chat-title').textContent;
  const destination = $('chat-sub');
  destination.textContent = a ? [window.HubCapabilities?.workInbox ? '' : a.emoji, a.name].filter(Boolean).join(' ') : '';
  destination.classList.toggle('has-destination', !!a);
  if (a && window.HubCapabilities?.workInbox && window.HubMarks) destination.prepend(HubMarks.mark(a.id));
  if (a?.role) {
    const role = document.createElement('span'); role.className = 'agent-role';
    role.textContent = ' · ' + a.role; destination.append(role);
  }
  $('composer').classList.remove('hidden');
  const box = $('messages');
  box.innerHTML = '<div class="msg system history-loading" role="status">Cargando historial…</div>';
  sendWatch(agentId, key);
  window.HubQueue?.select(agentId, key);
  window.HubActivity?.select(agentId, key);
  renderPrompts();
  const selector = options.anchor || (hasKnownPendingAsyncQuestions(agentId, key) ? { includeQuestions: 1 } : {});
  const r = await fetchHistoryPage(agentId, key, selector);
  if (navigationVersion !== chatNavigationVersion || state.agent !== agentId || state.current !== key || historyReadVersions.get(rk(agentId, key)) !== historyVersion) return;
  if (!options.anchor && asyncQuestionEpochs.get(rk(agentId, key)) !== questionEpoch) return selectSession(key, options);
  state.historyLoading = false;
  updateComposerState();
  flushDeferredFinalHistory();
  if (!r || r.error || !Array.isArray(r.messages)) { showHistoryFailure(r?.error); return; }
  const liveBubble = state.streamBubble;
  const liveText = state.streamText;
  const liveTools = state.liveTools;
  rememberHistoryPage(page, r, false);
  if (!page.focused) syncAsyncHistory(agentId, key, r);
  // Secuencia compartida con reloadFinalMessages (ver renderHistorySequence)
  renderHistorySequence(box, r.messages);
  restoreDeliveredFinals(box, r.messages);
  renderHistoryPager(page);
  // El historial vivo ya cargó: confirmar la lectura que el usuario tiene delante.
  if (s) acknowledgeUnread(agentId, key, s);
  if (state.running) {
    if (liveBubble) {
      state.streamBubble = liveBubble; state.streamText = liveText;
      renderRich(liveBubble.body, liveText); setBubblePhase();
      box.appendChild(liveBubble.el);
      if (liveTools) { state.liveTools = liveTools; box.appendChild(liveTools.el); liveTools.sync(); }
    } else startStreamBubble();
  }
  for (const job of pendingSends.values()) if (job.agentId === agentId && job.key === key && !job.bubble.el.isConnected) box.appendChild(job.bubble.el);
  // History may finish after a live transition: it never changes run state.
  if (isFailed(s) && !state.running && !$('run-status').classList.contains('done')) {
    state.sessionError = { msg: 'El último turno falló', key, agentId: state.agent, time: Date.now() };
    // Pintar error directamente en la barra de estado (sin endRun, que compara RUN.key)
    const el = $('run-status');
    el.classList.remove('hidden', 'done');
    el.classList.add('error');
    el.querySelector('.rs-dots').style.display = 'none';
    el.querySelector('.rs-text').textContent = `Aviso: ${state.sessionError.msg}`;
  } else {
    state.sessionError = null;
  }
  renderModels();
  // Suscribir la sesión en el gateway: sin esto no llegan los eventos de herramienta
  // NI el 'final' del turno (y la barra se queda "trabajando" para siempre).
  sendWatch(state.agent, key);
  if (options.anchor) focusHistoryAnchor(page, options.anchor.messageId);
  else scrollBottom(true);
  tipKeyboardOnce();
  renderPrompts();   // el aviso es de esta sesión: se pinta (o se quita el de otra)
  window.HubVoice?.history(voiceContext(), page.messages);
  if (!isMobile() && !options.anchor) $('input').focus();  // un resultado exacto conserva su foco
}

function showHistoryFailure(error) {
  const box = $('messages');
  box.querySelector('.history-loading')?.remove();
  box.querySelector('.history-error')?.remove();
  const notice = document.createElement('div');
  notice.className = 'msg system history-error';
  notice.setAttribute('role', 'alert');
  const text = document.createElement('span'); text.textContent = 'No se pudo cargar el historial. Tu borrador se conserva.';
  text.title = error || 'Sin conexión';
  const retry = document.createElement('button'); retry.textContent = 'Reintentar';
  const agent = state.agent, key = state.current;
  retry.addEventListener('click', () => { if (state.agent === agent && state.current === key) selectSession(key); });
  notice.append(text, retry); box.prepend(notice);
}

async function fetchHistoryPage(agent, key, selector = {}) {
  const query = new URLSearchParams({ agent, key });
  for (const field of ['offset', 'messageId', 'sessionId', 'includeQuestions']) if (selector[field] !== undefined) query.set(field, String(selector[field]));
  try {
    const response = await hubFetch('/api/history-page?' + query, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    let result;
    try { result = await response.json(); } catch { result = null; }
    // Static-fork/older servers keep working, but cannot pretend to page or open
    // a search anchor. Network/gateway failures never silently become emptiness.
    if ((response.status === 404 || response.status === 405 || (response.ok && !result?.error && !Array.isArray(result?.messages))) && selector.offset === undefined && !selector.messageId) {
      const legacy = await hubFetch('/api/history?' + new URLSearchParams({ agent, key }), { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      const body = await legacy.json();
      return legacy.ok ? { ...body, paginationAvailable: false, hasMore: false, nextOffset: null } : { error: body.error || 'No se pudo cargar el historial' };
    }
    if (!response.ok || !Array.isArray(result?.messages)) return { error: result?.error || 'No se pudo cargar esta página del historial' };
    return result;
  } catch (error) { return { error: error.message || 'Sin conexión con el servidor' }; }
}

function historyMessageIdentity(message) {
  return message.id ? 'id:' + message.id : JSON.stringify([message.role, message.ts, message.text || '', message.tools || [], message.tool || null]);
}
function mergeHistoryMessages(earlier, later) {
  const seen = new Set();
  return [...earlier, ...later].filter(message => { const id = historyMessageIdentity(message); if (seen.has(id)) return false; seen.add(id); return true; });
}
function rememberHistoryPage(page, result, older) {
  if (!older && !page.focused && result.sessionId) reconcileAsyncTranscript(page.agentId, page.key, result.sessionId);
  if (!older && ((page.sessionId && result.sessionId && page.sessionId !== result.sessionId) || result.windowReset)) {
    page.messages = []; page.nextOffset = null; page.totalMessages = null; page.hasMore = false;
  }
  const previousTotal = page.totalMessages;
  page.paginationAvailable = result.paginationAvailable === true;
  if (older) page.messages = mergeHistoryMessages(result.messages, page.messages);
  else if (page.messages.length && page.paginationAvailable && !page.focused) {
    const latestIds = new Set(result.messages.map(historyMessageIdentity));
    page.messages = [...page.messages.filter(message => !latestIds.has(historyMessageIdentity(message))), ...result.messages];
  } else page.messages = result.messages.slice();
  if (older || previousTotal === null || !page.nextOffset || !page.paginationAvailable) {
    page.nextOffset = Number.isSafeInteger(result.nextOffset) ? result.nextOffset : null;
    page.hasMore = result.hasMore === true && page.nextOffset !== null;
  } else if (Number.isSafeInteger(result.totalMessages) && Number.isSafeInteger(previousTotal)) {
    // Offset counts back from the current tail. Newly appended records move the
    // loaded oldest boundary; keeping its old offset would replay/skip content.
    page.nextOffset = Math.max(0, page.nextOffset + result.totalMessages - previousTotal);
  }
  page.totalMessages = Number.isSafeInteger(result.totalMessages) ? result.totalMessages : null;
  if (!older) page.liveTail = result.messages;
  page.sessionId = result.sessionId || page.sessionId || null;
  if (page.agentId === state.agent && page.key === state.current) syncDocuments(page.focused === true);
  if (result.anchor) page.anchor = result.anchor;
  page.error = null;
}

function renderHistoryPager(page) {
  const box = $('messages');
  let pager = box.querySelector('.history-pager');
  const needsPager = page.hasMore || page.loading || page.error || page.focused || page.resetSuggested || (page.paginationAvailable === false && page.messages.length >= 200);
  if (!needsPager) { pager?.remove(); return; }
  if (!pager) {
    pager = document.createElement('div'); pager.className = 'history-pager';
    const status = document.createElement('span'); status.className = 'history-page-status'; status.setAttribute('role', 'status');
    const older = document.createElement('button'); older.className = 'history-older'; older.type = 'button'; older.addEventListener('click', loadOlderHistory);
    const latest = document.createElement('button'); latest.className = 'history-present'; latest.type = 'button'; latest.textContent = 'Conversación actual'; latest.addEventListener('click', () => selectSession(state.current));
    pager.append(status, older, latest); box.prepend(pager);
  }
  const status = pager.querySelector('.history-page-status');
  status.textContent = page.error || (page.focused ? (page.anchor?.found === false ? 'El mensaje ya no está disponible en esta transcripción.' : 'Resultado de búsqueda · estás leyendo su contexto.')
    : page.paginationAvailable === false ? 'Este gateway solo ofrece la ventana reciente; no confirma el resto del historial.' : 'Hay mensajes anteriores.');
  status.classList.toggle('error', !!page.error);
  const older = pager.querySelector('.history-older'); older.textContent = page.loading ? 'Cargando anteriores…' : page.resetSuggested ? 'Actualizar historial' : page.error ? 'Reintentar anteriores' : 'Cargar mensajes anteriores';
  older.disabled = !!page.loading; older.classList.toggle('hidden', !page.hasMore && !page.error);
  pager.querySelector('.history-present').classList.toggle('hidden', !page.focused);
  pager.setAttribute('aria-busy', String(!!page.loading));
}

async function loadOlderHistory() {
  const agent = state.agent, key = state.current, scope = rk(agent, key), page = historyPages.get(scope);
  if (page?.resetSuggested) return selectSession(key);
  if (!page || page.loading || !page.hasMore || !Number.isSafeInteger(page.nextOffset)) return;
  const navigation = chatNavigationVersion, offset = page.nextOffset;
  page.loading = true; page.error = null; renderHistoryPager(page);
  const result = await fetchHistoryPage(agent, key, { offset });
  if (navigation !== chatNavigationVersion || state.agent !== agent || state.current !== key || historyPages.get(scope) !== page) return;
  page.loading = false;
  if (!result || result.error || !Array.isArray(result.messages)) { page.error = result?.error || 'No se pudo cargar el historial anterior'; renderHistoryPager(page); return; }
  if (result.windowReset || (page.sessionId && result.sessionId && page.sessionId !== result.sessionId)) {
    page.resetSuggested = true; page.error = 'La conversación cambió en el agente. Actualiza el historial para continuar.'; renderHistoryPager(page); return;
  }
  const ids = new Set(page.messages.map(historyMessageIdentity));
  const older = result.messages.filter(message => !ids.has(historyMessageIdentity(message)));
  const box = $('messages');
  const anchor = [...box.children].find(element => !element.classList.contains('history-pager') && element.getBoundingClientRect().bottom > box.getBoundingClientRect().top);
  const before = anchor?.getBoundingClientRect().top;
  const previousScroll = box.scrollTop;
  const previousHeight = box.scrollHeight;
  const wasPinned = state.pinned;
  rememberHistoryPage(page, result, true);
  const nodes = historyNodes(older);
  box.insertBefore(nodes, box.querySelector('.history-pager')?.nextSibling || box.firstChild);
  renderHistoryPager(page);
  if (anchor?.isConnected && before !== undefined) box.scrollTop += anchor.getBoundingClientRect().top - before;
  else box.scrollTop = previousScroll + box.scrollHeight - previousHeight;
  state.pinned = wasPinned; updateLatestButton();
}

function focusHistoryAnchor(page, id) {
  const box = $('messages');
  const message = [...box.querySelectorAll('[data-history-id]')].find(element => element.dataset.historyId === id);
  box.querySelectorAll('.search-anchor').forEach(element => element.classList.remove('search-anchor'));
  if (message) {
    message.classList.add('search-anchor'); message.setAttribute('tabindex', '-1');
    message.focus({ preventScroll: true });
    box.scrollTop += message.getBoundingClientRect().top - box.getBoundingClientRect().top - 50;
  }
  state.pinned = false; updateLatestButton();
}

// Read recovery is separate from session creation; do not replay messages or drop drafts.
function showReadProblem(kind) {
  if (state.current || $('app').classList.contains('hidden')) return;
  const agents = kind !== 'sessions';
  const title = kind === 'empty' ? 'No tienes agentes asignados' : agents
    ? 'No se pudieron cargar tus agentes' : 'No se pudieron cargar tus conversaciones';
  const hint = document.createElement('div');
  hint.className = 'empty-hint'; hint.dataset.failedRead = kind;
  const label = document.createElement('strong');
  label.setAttribute('role','alert'); label.textContent = title;
  const detail = document.createElement('div');
  detail.textContent = kind === 'empty' ? 'Comprueba con tu equipo si necesitas acceso.'
    : 'Comprueba la conexión y vuelve a intentarlo. No hace falta crear otro chat.';
  const retry = document.createElement('button');
  retry.type = 'button'; retry.className = 'empty-retry'; retry.textContent = 'Reintentar';
  retry.onclick = async () => {
    if (retry.disabled || state.current) return;
    retry.disabled = true;
    try { if (agents) await loadAgents(); else await retrySessionRead(); }
    finally { retry.disabled = false; }
  };
  hint.append(label, detail, retry); $('messages').replaceChildren(hint);
}
function retrySessionRead() {
  if (!state.agent) return loadAgents();
  if (state.current || state.sessions.length || state.showOthers || state.sessionView === 'central' || state.filter || state.showAll) return loadSessions();
  const saved = loadPos();
  return selectAgent(state.agent, (saved?.agent === state.agent && saved.key) || lastByAgent[state.agent] || null, null, true);
}
function renderEmpty(loading = false) {
  syncDocuments(true);
  window.HubUsage?.reset();
  window.HubModelSpeed?.reset();
  window.HubVoice?.reset();
  window.HubTalk?.reset();
  window.HubQueue?.select(null, null);
  const a = curAgent();
  $('chat-title').textContent = a ? (window.HubCapabilities?.workInbox ? a.name : [a.emoji,a.name].filter(Boolean).join(' ')) : 'Elige un agente';
  $('chat-sub').classList.remove('has-destination');
  $('chat-sub').textContent = a ? (a.connected ? (a.role || '') : 'Sin conexión') : '';
  $('model-controls').classList.add('hidden');
  renderModelSummary();
  updateCtx();
  $('composer').classList.add('hidden');
  renderRename();
  if (isMobile() && !pendingAgendaOwner && !window.HubWorkInbox?.visible()) openNav();   // sin sesión abierta, muestra la lista
  const hint = loading ? '<div role="status">Cargando conversaciones…</div>' : a
    ? `<div class="big" aria-hidden="true">${esc(a.emoji || '🤖')}</div><strong>Un nuevo punto de partida.</strong><div>${esc(a.name)}${a.role ? ' · ' + esc(a.role) : ''}<br>Abre una conversación y seguimos desde aquí.</div><button type="button" class="empty-start">＋ Nueva conversación</button>`
    : `<div class="big" aria-hidden="true">${esc(state.branding?.emoji || '🧭')}</div><strong>Tu equipo, conectado.</strong><div>Elige un agente para empezar una conversación.</div>`;
  $('messages').innerHTML = `<div class="empty-hint">${hint}</div>`;
  if (window.HubCapabilities?.workInbox && window.HubMarks) {
    const logo = $('messages').querySelector('.empty-hint .big');
    if (logo) logo.replaceChildren(a ? HubMarks.mark(a.id) : HubMarks.icon('layers'));
  }
  $('messages').querySelector('.empty-start')?.addEventListener('click', createSession);
  updateLatestButton();
}

// ---------------------------------------------------------------------------
// Context meter
// ---------------------------------------------------------------------------
function contextReading() {
  if (!state.current) return null;
  const scope = rk(state.agent, state.current);
  // List replicas may lag even after a later request. They may seed the meter
  // on open, but cannot overwrite this view's exact latest native reading.
  if (exactContext?.scope === scope && exactContext.user === state.user && exactContext.navigation === chatNavigationVersion
      && exactContext.epoch === modelSettingsEpoch) return exactContext.settings;
  const row = state.sessions.find(s => s.key === state.current);
  const settings = modelSettings.get(scope);
  return settings && Object.hasOwn(settings, 'contextWindowTokens') ? settings : row || settings;
}
function contextValues(s) {
  return {
    used: s?.totalTokensFresh !== false && Number.isSafeInteger(s?.totalTokens) && s.totalTokens >= 0 ? s.totalTokens : null,
    limit: Number.isSafeInteger(s?.contextWindowTokens) && s.contextWindowTokens > 0 ? s.contextWindowTokens : null,
  };
}
function contextSignature(s) {
  const { used, limit } = contextValues(s);
  return JSON.stringify([s?.modelRef || null, used, limit]);
}
function clearContextReading() {
  if (contextRefresh) clearTimeout(contextRefresh.timer);
  contextRefresh = null;
  exactContext = null;
}
function scheduleContextRefresh(agent, key) {
  if (document.hidden || !supports('modelSettings') || !state.user || !agent || !key || state.agent !== agent || state.current !== key) return;
  const current = contextRefresh;
  if (current?.agent === agent && current.key === key && current.epoch === modelSettingsEpoch) {
    if (current.reading) current.followup = true;
    return;
  }
  if (current) clearTimeout(current.timer);
  const job = { agent, key, user: state.user, navigation: chatNavigationVersion, epoch: modelSettingsEpoch };
  const isCurrent = () => contextRefresh === job && !document.hidden && state.user === job.user && state.agent === agent && state.current === key
    && job.navigation === chatNavigationVersion && job.epoch === modelSettingsEpoch;
  const before = contextSignature(contextReading());
  const read = async (retry) => {
    if (!isCurrent()) { if (contextRefresh === job) contextRefresh = null; return; }
    job.reading = true;
    const settings = await refreshModelSettings(agent, key);
    job.reading = false;
    // The final or the history notice can precede the persisted usage by a
    // little. Recheck once, only for this view; never poll or estimate usage.
    if (retry && isCurrent() && (job.followup || !settings || contextSignature(settings) === before)) job.timer = setTimeout(() => read(false), 1700);
    else if (contextRefresh === job) contextRefresh = null;
  };
  contextRefresh = job;
  job.timer = setTimeout(() => read(true), 380);
}
function updateCtx() {
  const meter = $('ctx-meter'), fill = $('ctx-fill'), compact = $('ctx-compact');
  const s = contextReading();
  const { used, limit } = contextValues(s);
  const pct = used !== null && limit !== null ? Math.min(100, 100 * used / limit) : null;
  const percent = pct !== null ? (pct > 0 && pct < 1 ? '<1%' : Math.floor(pct) + '%') : '';
  const warn = pct !== null && pct >= 70 && pct < 90;
  const danger = pct !== null && pct >= 90;
  const text = pct !== null ? 'Contexto · ' + fmtK(used) + '/' + fmtK(limit) + ' · ' + percent
    : limit !== null ? 'Contexto · ' + fmtK(limit) + ' máx. · uso sin dato'
    : used !== null ? 'Contexto · ' + fmtK(used) + ' usados' : 'Contexto · sin datos';
  meter.classList.toggle('hidden', !s);
  meter.classList.toggle('warn', warn);
  meter.classList.toggle('danger', danger);
  fill.parentElement.classList.toggle('context-unmeasured', pct === null);
  fill.style.width = (pct ?? 0) + '%';
  fill.className = danger ? 'danger' : warn ? 'warn' : '';
  const label = s ? text : '';
  $('ctx-text').textContent = label;
  const short = $('ctx-short');
  if (short) short.textContent = s ? (pct !== null ? 'Contexto ' + percent : limit !== null ? 'Contexto ' + fmtK(limit) : 'Contexto') : '';
  meter.title = pct !== null ? 'Último recuento: ' + used.toLocaleString('es-ES') + ' de ' + limit.toLocaleString('es-ES') + ' tokens' : label;
  if (compact) {
    compact.hidden = !s;
    compact.classList.toggle('warn', warn);
    compact.classList.toggle('danger', danger);
    if (compact.textContent !== label) compact.textContent = label;
    compact.title = meter.title;
  }
}

// ---------------------------------------------------------------------------
// Feedback de ejecución: qué está haciendo el agente, cuánto lleva y si sigue vivo
// ---------------------------------------------------------------------------
const BASE_TITLE = 'Hub · Agentes';
const RUN = {
  agent: null, key: null, startedAt: 0, lastSignalAt: 0,
  chars: 0, hadText: false, timer: null, lastDur: 0, doneTimer: null,
  runId: null,                 // turno actual: solo se aceptan señales de ese run
  tool: null, toolTitle: '', toolAt: 0, toolCount: 0, toolIds: new Set(), headline: '', phase: '',
};

const secsSince = (t) => (t ? Math.max(0, Math.round((Date.now() - t) / 1000)) : 0);

function fmtDur(s) {
  if (s < 60) return s + ' s';
  return Math.floor(s / 60) + ' min ' + (s % 60) + ' s';
}

function startRun() {
  state.sessionError = null;   // error anterior ya no aplica
  const el = $('run-status');
  el.classList.remove('error', 'done');
  el.querySelector('.rs-dots').style.display = '';
  RUN.agent = state.agent; RUN.key = state.current;
  RUN.startedAt = Date.now(); RUN.lastSignalAt = Date.now();
  RUN.chars = 0; RUN.hadText = false;
  RUN.runId = null; RUN.tool = null; RUN.toolAt = 0; RUN.toolCount = 0; RUN.headline = '';
  RUN.toolIds.clear();
  RUN.toolTitle = ''; RUN.phase = '';
  clearTimeout(RUN.doneTimer);
  startTicker();
  renderRunStatus();
}
function startTicker() {
  if (RUN.timer) return;
  RUN.timer = setInterval(() => {
    if (!state.running || !RUN.startedAt) { stopTicker(); return; }
    renderRunStatus();
  }, 1000);
}
function stopTicker() { if (RUN.timer) { clearInterval(RUN.timer); RUN.timer = null; } }

function noteSignal(chars) {
  RUN.lastSignalAt = Date.now();
  if (chars) { RUN.chars += chars; RUN.hadText = true; RUN.headline = ''; RUN.phase = ''; }   // ya escribe: el titular sobra
}

function endRun() {
  RUN.lastDur = secsSince(RUN.startedAt);
  RUN.startedAt = 0; RUN.lastSignalAt = 0; RUN.chars = 0; RUN.hadText = false;
  // Guardar la clave ANTES de limpiar RUN.key (lo necesita sessionError)
  const runKey = RUN.key;
  RUN.agent = null; RUN.key = null;
  RUN.runId = null; RUN.tool = null; RUN.toolAt = 0; RUN.headline = '';
  RUN.toolTitle = ''; RUN.phase = '';
  stopTicker();
  const el = $('run-status');
  if (state.sessionError && state.sessionError.key === runKey) {
    // Mostrar el error en la barra en lugar de ocultarla
    el.classList.remove('hidden', 'done');
    el.classList.add('error');
    el.querySelector('.rs-dots').style.display = 'none';
    el.querySelector('.rs-text').textContent = `Aviso: ${state.sessionError.msg}`;
  } else {
    el.classList.add('hidden');
    el.classList.remove('done', 'error');
  }
  document.title = BASE_TITLE;
}

// Nombres de herramienta -> qué está haciendo, en castellano y corto.
const TOOL_LABEL = {
  read: 'leyendo', exec: 'ejecutando', process: 'proceso', write: 'escribiendo fichero',
  edit: 'editando fichero', apply_patch: 'aplicando parche',
  web_search: 'buscando en la web', web_fetch: 'leyendo una web',
  memory_search: 'buscando en memoria', memory_get: 'leyendo memoria',
  sessions_spawn: 'lanzando subagente', sessions_send: 'hablando con otro agente',
  sessions_history: 'leyendo otra sesión', image_generate: 'generando imagen',
  video_generate: 'generando vídeo', music_generate: 'generando audio',
  view_image: 'mirando una imagen', browser: 'navegando', computer: 'usando la máquina',
  automations: 'programando aviso', progress_card: 'actualizando progreso',
};
const toolLabel = (n) => TOOL_LABEL[n] || n;

// ---------------------------------------------------------------------------
// Bloques de herramientas (lo que el agente HACE), estilo OpenClaw UI:
// resumen plegable + una línea por herramienta con preview del argumento.
// ---------------------------------------------------------------------------
const TOOL_NOUN = {
  exec: null,   // se cuenta aparte como "comandos"
  read: 'Read', write: 'Write', edit: 'Edit', apply_patch: 'Patch',
  web_search: 'Web Search', web_fetch: 'Web Fetch',
  memory_search: 'Memory Search', memory_get: 'Memory Get',
  sessions_spawn: 'Subagent', sessions_send: 'Session Send', sessions_history: 'Session History',
  image_generate: 'Image', video_generate: 'Video', music_generate: 'Music',
  view_image: 'View Image', browser: 'Browser', computer: 'Computer',
  automations: 'Automations', progress_card: 'Progress', process: 'Process',
};
const toolNoun = (n) => TOOL_NOUN.hasOwnProperty(n)
  ? TOOL_NOUN[n]
  : (String(n).charAt(0).toUpperCase() + String(n).slice(1));

// Vista previa de una línea de herramienta según el argumento principal.
function toolPreview(call) {
  const a = call.args || {};
  let s = '';
  switch (call.name) {
    case 'exec': s = '$ ' + (a.command || ''); break;
    case 'read': case 'write': case 'edit': case 'apply_patch': case 'memory_get': s = a.path || ''; break;
    case 'web_search': case 'memory_search': s = a.query || ''; break;
    case 'web_fetch': s = a.url || ''; break;
    case 'sessions_spawn': s = a.label || a.task || ''; break;
    case 'sessions_send': s = a.label || a.sessionKey || ''; break;
    case 'sessions_history': s = a.sessionKey || ''; break;
    case 'image_generate': case 'video_generate': case 'music_generate': s = a.prompt || ''; break;
    case 'view_image': s = a.path || (Array.isArray(a.paths) ? a.paths.join(' ') : ''); break;
    case 'process': s = a.action || ''; break;
    default: { try { s = JSON.stringify(a); } catch { s = ''; } }
  }
  return String(s).replace(/\s+/g, ' ').trim();
}

// Resumen del bloque: "Ejecutó 22 comandos · usó View Image, Process ×7"
function toolSummary(entries) {
  const calls = entries.filter(e => e.call).map(e => e.call);
  const nExec = calls.filter(c => c.name === 'exec').length;
  const others = {};
  for (const c of calls) if (c.name !== 'exec') others[c.name] = (others[c.name] || 0) + 1;
  const bits = [];
  if (nExec) bits.push(nExec === 1 ? 'Ejecutó 1 comando' : `Ejecutó ${nExec} comandos`);
  const names = Object.entries(others)
    .map(([n, k]) => { const noun = toolNoun(n); return noun ? noun + (k > 1 ? ' ×' + k : '') : null; })
    .filter(Boolean);
  if (names.length) bits.push('usó ' + names.join(', '));
  if (!bits.length) bits.push(calls.length === 1 ? '1 herramienta' : calls.length + ' herramientas');
  return bits.join(' · ');
}

// Keep activity in a separate scrollport. Only a deliberate trip back to the
// end (or the jump button) resumes following; never scroll the whole document.
let toolPanelId = 0;
function makeToolPanel(live = false) {
  const el = document.createElement('div');
  el.className = live ? 'tool-block live open' : 'tool-block';
  const bar = document.createElement('div'); bar.className = 'tb-bar';
  const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'tb-head';
  const icon = document.createElement('span'); icon.className = 'tb-icon'; icon.setAttribute('aria-hidden', 'true');
  icon.append(window.HubMarks?.icon('wrench') || '›');
  const head = document.createElement('span'); head.className = 'tb-summary';
  const chev = document.createElement('span'); chev.className = 'tb-chev'; chev.textContent = '›';
  chev.setAttribute('aria-hidden', 'true'); toggle.append(icon, head, chev);
  const body = document.createElement('div'); body.className = 'tb-body';
  body.id = 'tool-panel-' + ++toolPanelId;
  body.tabIndex = 0; body.setAttribute('role', 'group');
  body.setAttribute('aria-label', live ? 'Acciones en directo' : 'Historial de herramientas');
  toggle.setAttribute('aria-controls', body.id);
  toggle.setAttribute('aria-expanded', String(live));
  const issues = document.createElement('button'); issues.type = 'button'; issues.className = 'tb-issues';
  issues.hidden = true; issues.title = 'Ir al último fallo de herramienta';
  const jump = document.createElement('button'); jump.type = 'button'; jump.className = 'tb-jump';
  jump.hidden = true; jump.textContent = '↓ Directo'; jump.setAttribute('aria-label', 'Volver al directo');
  jump.title = 'Volver al directo';
  bar.append(toggle, issues); if (live) bar.append(jump);
  el.append(bar, body);
  let follow = live, savedTop = 0, lastIssue = null, failures = 0;
  function sync() {
    if (!el.classList.contains('open') || !body.clientHeight) return;
    const overflow = body.scrollHeight - body.clientHeight > 1;
    body.classList.toggle('has-scroll', overflow);
    if (follow && body.scrollHeight - body.clientHeight - body.scrollTop > 1) body.scrollTop = body.scrollHeight;
    jump.hidden = !live || follow || !overflow;
  }
  function setOpen(open) {
    if (!open) savedTop = body.scrollTop;
    el.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    if (open) { body.scrollTop = savedTop; sync(); }
    else jump.hidden = true;
  }
  toggle.addEventListener('click', () => {
    setOpen(!el.classList.contains('open'));
    if (live) scrollBottom();
  });
  function noteFailure(line) {
    if (line.dataset.failed) return;
    line.dataset.failed = 'true'; lastIssue = line;
    issues.hidden = false;
    issues.textContent = ++failures + (failures === 1 ? ' fallo' : ' fallos');
    issues.setAttribute('aria-label', issues.textContent + ' de herramienta. Ver el último');
  }
  issues.addEventListener('click', () => {
    if (!lastIssue) return;
    if (!el.classList.contains('open')) { setOpen(true); if (live) scrollBottom(); }
    body.scrollTop += lastIssue.getBoundingClientRect().top - body.getBoundingClientRect().top;
    const target = lastIssue.querySelector('button') || body;
    target.focus({preventScroll:true});
    readPosition();
  });
  function readPosition() {
    if (!live || !body.clientHeight) return;
    follow = body.scrollHeight - body.clientHeight - body.scrollTop <= 2;
    jump.hidden = follow;
  }
  body.addEventListener('scroll', readPosition, {passive:true});
  jump.addEventListener('click', () => {
    body.focus({preventScroll:true}); follow = true; sync();
  });
  return {el, head, body, sync, noteFailure};
}

function renderToolBlock(entries) {
  const {el:wrap, head, body, noteFailure} = makeToolPanel();
  head.textContent = toolSummary(entries);
;
  for (const e of entries) {
    const call = e.call || { name: (e.result && e.result.name) || 'tool', args: {} };
    const line = document.createElement('div');
    line.className = 'tb-line' + (e.result && e.result.isError ? ' err' : '');
    const row = document.createElement('div'); row.className = 'tb-row';
    const name = document.createElement('span'); name.className = 'tb-name'; name.textContent = call.name;
    const prev = document.createElement('code'); prev.className = 'tb-preview'; prev.textContent = toolPreview(call);
    const st = document.createElement('span'); st.className = 'tb-status';
    if (e.result) st.textContent = e.result.isError ? '✗' : '✓';
    row.append(name, prev, st);
    line.appendChild(row);
    if (e.result && e.result.preview) {
      const res = document.createElement('div'); res.className = 'tb-result';
      res.textContent = e.result.preview;
      line.appendChild(res);
    }
    line.title = ((e.result && e.result.preview) || toolPreview(call)).slice(0, 500);
    body.appendChild(line);
    if (e.result?.isError) noteFailure(line);
  }
  return wrap;
}

// Secuencia de historial: burbujas de texto + bloques plegables de herramientas
// en orden de transcript (estilo OpenClaw UI). UN solo camino para openSession y
// reloadFinalMessages: antes divergían y el reload post-turno colapsaba las tools
// a render plano ("se peta el texto hasta F5", 2026-10-11).
function renderHistorySequence(box, messages) {
  window.HubVoice?.beforeHistoryRender(box);
  box.replaceChildren(historyNodes(messages));
  renderKnownAsyncQuestions(box);
  renderQuestionAttention();
  window.HubActivity?.enhanceMessages(box);
}

function historyNodes(messages) {
  const fragment = document.createDocumentFragment();
  const items = [];
  let toolBuf = [];
  let toolIds = [];
  const flushTools = () => { if (toolBuf.length) { items.push({ type: 'tools', entries: toolBuf, ids: toolIds }); toolBuf = []; toolIds = []; } };
  for (const m of messages) {
    if (m.diagnostic) window.HubActivity?.reportError(m.diagnostic, { agentId: state.agent, sessionKey: state.current });
    if (m.role === 'user') {
      flushTools();
      items.push({ ...m, type: 'user', text: m.text || '', ts: m.ts, id: m.id });
    } else if (m.role === 'assistant') {
      if ((m.text && m.text.trim()) || m.asyncQuestion) { flushTools(); items.push({ ...m, type: 'assistant', text: m.text || '', ts: m.ts, id: m.id, asyncQuestion: m.asyncQuestion }); }
      if (m.tools && m.tools.length) { toolBuf.push(...m.tools.map(c => ({ call: c }))); if (m.id) toolIds.push(m.id); }
    } else if (m.role === 'toolResult' && m.tool) {
      const match = toolBuf.find(x => x.call && !x.result && (!m.tool.id || x.call.id === m.tool.id));
      if (match) match.result = m.tool;
      else toolBuf.push({ call: { name: m.tool.name, args: {} }, result: m.tool });
      if (m.id) toolIds.push(m.id);
    }
  }
  flushTools();
  for (const it of items) {
    if (it.type === 'tools') {
      const block = renderToolBlock(it.entries);
      block.dataset.historyKey = it.entries.map(entry => entry.call?.id || entry.result?.id || entry.call?.name).join('|');
      if (it.ids?.length) block.dataset.historyId = it.ids[0];
      fragment.appendChild(block);
    } else {
      const bubble = mkBubble(it.type);
      renderRich(bubble.body, it.text, { plain: it.type === 'user', seq: it.seq });
      if (it.asyncQuestion) {
        const question = rememberAsyncQuestion(state.agent, state.current, it.asyncQuestion);
        if (question) bubble.body.appendChild(asyncQuestionCard(question));
      }
      const meta = document.createElement('div'); meta.className = 'meta';
      if (it.ts) meta.textContent = new Date(it.ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
      if (it.id) bubble.el.dataset.historyId = it.id;
      if (it.historyTruncated===true) bubble.el.dataset.documentPartial='true';
      window.HubVoice?.mountMessage(bubble, it, voiceContext());
      bubble.el.appendChild(meta); fragment.appendChild(bubble.el);
    }
  }
  window.HubActivity?.enhanceMessages(fragment);
  return fragment;
}

// Quita del DOM el bloque de herramientas en vivo (si existe) y limpia el estado.
// Sin esto, tras abort/final quedaba el residuo "N herramientas en marcha".
function clearLiveTools() {
  const lt = state.liveTools;
  state.liveTools = null;
  if (lt && lt.el && lt.el.parentNode) { try { lt.el.remove(); } catch {} }
}

// Fases que anuncia el gateway antes de que haya nada que enseñar.
const PHASE_LABEL = {
  preparing_workspace: 'preparando el espacio de trabajo',
  preparing_context: 'preparando el contexto',
  starting_model: 'arrancando el modelo',
  finalizing: 'cerrando el turno',
  compacting: 'resumiendo el contexto',
};

function onPhaseEvent(m) {
  if (m.agentId !== state.agent || m.sessionKey !== state.current || isSettledRun(m)) return;
  if (RUN.runId && m.runId && m.runId !== RUN.runId) return;
  // Native preparation is genuine work and need not wait for the queue read.
  if (!state.running && (!m.runId || !PHASE_LABEL[m.phase])) return;
  noteLiveRunSignal(m.agentId, m.sessionKey);
  if (!state.running) setRunning(m.agentId, m.sessionKey, true);
  if (m.runId && !RUN.runId) RUN.runId = m.runId;
  RUN.lastSignalAt = Date.now();
  RUN.phase = m.phase;
  renderRunStatus();
}

// Una herramienta arranca o termina. Solo cuenta si es del turno que estamos viendo.
function onToolEvent(m) {
  if (m.phase === 'start') window.HubModelSpeed?.pause(m);
  if (m.agentId !== state.agent || m.sessionKey !== state.current) return;
  if (RUN.runId && m.runId && m.runId !== RUN.runId) return;   // otro turno
  if (!RUN.startedAt || isSettledRun(m)) return;
  noteLiveRunSignal(m.agentId, m.sessionKey);
  if (m.runId && !RUN.runId) RUN.runId = m.runId;
  RUN.lastSignalAt = Date.now();
  RUN.headline = '';                                            // el titular queda viejo
  RUN.phase = '';                                               // ya pasó a herramientas
  if (m.phase === 'start' || m.phase === 'update') {
    if (m.phase === 'start' && (!m.callId || !RUN.toolIds.has(m.callId))) { RUN.toolCount++; RUN.toolAt = Date.now(); if (m.callId) RUN.toolIds.add(m.callId); }
    RUN.tool = m.toolName;
    // El título puede traer markdown del plan del modelo: una línea, sin adornos.
    RUN.toolTitle = String(m.title || '').replace(/\s+/g, ' ').trim();
  } else if (RUN.tool === m.toolName) {
    RUN.tool = null; RUN.toolAt = 0; RUN.toolTitle = '';
  }
  liveToolEvent(m);
  renderRunStatus();
}

function onObserverEvent(m) {
  if (m.agentId !== state.agent || m.sessionKey !== state.current) return;
  if (!RUN.startedAt || (RUN.runId && m.runId && m.runId !== RUN.runId)) return;
  RUN.headline = m.headline;
  renderRunStatus();
}

// Barra de estado: se actualiza cada segundo mientras el agente trabaja.
function renderRunStatus() {
  const el = $('run-status');
  const waiting = Object.values(state.questions).some(question =>
    question.agentId === state.agent && (!question.sessionKey || question.sessionKey === state.current));
  if (waiting) {
    el.classList.remove('hidden', 'done', 'error');
    el.classList.add('waiting');
    el.querySelector('.rs-dots').style.display = 'none';
    el.querySelector('.rs-text').textContent = 'Esperando tu respuesta';
    document.title = 'Esperando respuesta · Hub';
    return;
  }
  if (el.classList.contains('waiting')) {
    el.classList.remove('waiting');
    if (!state.running || !RUN.startedAt) { el.classList.add('hidden'); document.title = BASE_TITLE; }
  }
  if (!state.running || !RUN.startedAt) return;
  const secs = secsSince(RUN.startedAt), idle = secsSince(RUN.lastSignalAt);
  let phase;
  const observed = window.HubActivity?.status(state.agent, state.current);
  if ((observed?.active || observed?.uncertain) && observed.label
      && (!RUN.runId || !observed.runId || RUN.runId === observed.runId)) {
    phase = observed.label;
  } else if (RUN.tool) {
    const t = secsSince(RUN.toolAt);
    const label = toolLabel(RUN.tool);
    const extra = RUN.toolTitle ? ' — ' + RUN.toolTitle : (label === RUN.tool ? ' (' + RUN.tool + ')' : '');
    phase = `${label}${extra}${t >= 5 ? ' (' + t + ' s)' : ''}`;   // el contador solo si tarda
  } else if (RUN.phase && PHASE_LABEL[RUN.phase]) {
    phase = PHASE_LABEL[RUN.phase] + '…';
  } else if (RUN.headline) {
    phase = RUN.headline;
  } else if (!RUN.hadText) {
    phase = pendingSends.has(rk(state.agent, state.current)) ? 'Enviado · esperando un evento del agente' : 'Turno activo · esperando una señal del agente';
  } else if (idle < 3) {
    phase = 'Escribiendo…';
  } else if (idle < 20) {
    phase = 'Respuesta en curso · esperando más contenido';
  } else {
    phase = `Último evento hace ${idle} s · sin nueva señal`;
  }
  const bits = [fmtDur(secs)];
  if (RUN.toolCount) bits.push(RUN.toolCount + ' herr.');
  if (RUN.chars) bits.push(fmtK(RUN.chars) + ' car.');
  if (RUN.hadText) bits.push('señal ' + idle + 's');
  el.classList.remove('hidden');
  el.querySelector('.rs-dots').style.display = '';
  el.querySelector('.rs-text').textContent = phase + ' · ' + bits.join(' · ');
  document.title = `Tiempo: ${secs}s · Hub`;
}

// Cierre visible: cuánto tardó, unos segundos en la barra, sin ruido permanente.
function flashDone() {
  const el = $('run-status');
  el.classList.remove('hidden');
  el.classList.add('done');
  el.querySelector('.rs-text').textContent = `Listo en ${fmtDur(RUN.lastDur)}`;
  document.title = BASE_TITLE;
  clearTimeout(RUN.doneTimer);
  RUN.doneTimer = setTimeout(() => { el.classList.add('hidden'); el.classList.remove('done'); }, 6000);
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------
function onDelta(m) {
  if (isSettledRun(m)) return;
  const streamKey = rk(m.agentId, m.sessionKey) + '|' + (m.runId || 'legacy');
  if (Number.isFinite(m.seq)) {
    if (m.seq <= (streamSequences.get(streamKey) ?? -1)) return;
    streamSequences.set(streamKey, m.seq);
    if (streamSequences.size > 300) streamSequences.delete(streamSequences.keys().next().value);
  }
  noteLiveRunSignal(m.agentId, m.sessionKey);
  setRunning(m.agentId, m.sessionKey, true);
  if (m.agentId !== state.agent || m.sessionKey !== state.current) return;
  if (m.runId && !RUN.runId) RUN.runId = m.runId;
  const delta = m.deltaText || '';
  const rewrite = m.replace && !delta.startsWith(state.streamText);
  window.HubModelSpeed?.delta(m, m.replace ? delta.slice(state.streamText.length) : delta, rewrite);
  noteSignal(m.replace ? Math.max(0, delta.length - state.streamText.length) : delta.length);
  if (!state.streamBubble) startStreamBubble();
  state.streamText = m.replace ? (m.deltaText || '') : state.streamText + (m.deltaText || '');
  scheduleStreamRender();
}

function onTerminal(m) {
  if (m.type === 'final' && !m.text && window.HubQueue) {
    const latest = window.HubQueue.latestAdmission(m.agentId, m.sessionKey);
    if (pendingSends.has(rk(m.agentId, m.sessionKey)) || (latest && Date.now() - latest.at < 2500)) {
      window.HubQueue.refresh(m.agentId, m.sessionKey, { force: true });
      return;
    }
    // A server-side observation can precede a new browser send. Its idle flag
    // never overrides admission guards or a fresh client-side reconciliation.
    if (!m.queueChecked) {
      window.HubQueue.verifyTerminal(m).then(verified => { if (verified) onTerminal({ ...m, queueChecked: true }); });
      return;
    }
  }
  const currentRunId = m.agentId === state.agent && m.sessionKey === state.current ? RUN.runId : null;
  if (isSettledRun(m) || (currentRunId && m.runId && currentRunId !== m.runId)
      || (window.HubActivity && !window.HubActivity.guardTerminal(m, currentRunId))) return;
  noteLiveRunSignal(m.agentId, m.sessionKey);
  if (m.runId) {
    settledRunIds.add(settledRunKey(m));
    if (settledRunIds.size > 300) settledRunIds.delete(settledRunIds.values().next().value);
  }
  window.HubVoice?.terminal(m);
  window.HubUsage?.terminal(m);
  window.HubModelSpeed?.terminal(m);
  const rkey = rk(m.agentId, m.sessionKey);
  // Deja constancia del cierre en la lista (aunque la sesión no esté abierta)
  // para que "Trabajando" se convierta en "Listo/Detenido/Error" sin abrirla.
  state.finishedByKey[rkey] = { at: Date.now(), type: m.type };
  const isCurrent = () => m.agentId === state.agent && m.sessionKey === state.current;
  if (m.type === 'error') {
    // Native chat:error is terminal. Retried provider/tool errors arrive as
    // diagnostics/status and never finish a live run based on a timeout.
    {
      const agentName = (state.agents.find(a => a.id === m.agentId)?.name) || m.agentId;
      const errMsg = m.diagnostic?.message || m.errorMessage || 'Error del agente';
      // Guardar error de sesión ANTES de setRunning (endRun lo consulta)
      state.sessionError = { msg: `${agentName}: ${errMsg}`, key: m.sessionKey, agentId: m.agentId, time: Date.now() };
      setRunning(m.agentId, m.sessionKey, false);
      addError(`${agentName}: ${errMsg}`, 'error', m.diagnostic, m);
      if (isCurrent()) {
        if (state.streamBubble) {
          if (!state.streamText.trim()) state.streamBubble.el.remove();
          else {
            if (!selectionInStreamBubble()) renderRich(state.streamBubble.body, state.streamText);
            state.streamBubble.el.classList.remove('streaming', 'thinking');
          }
        }
        state.streamBubble = null; state.streamText = ''; clearLiveTools();
        addMsg('system', 'Aviso: ' + errMsg);
        scheduleContextRefresh(m.agentId, m.sessionKey);
      }
      loadSessions();
    }
    return;
  }
  clearTimeout(state.errTimers?.[rkey]);
  state.sessionError = null;  // final/aborted: no es error
  setRunning(m.agentId, m.sessionKey, false);
  if (!isCurrent()) { loadSessions(); return; }
  // The terminal carries authoritative text even when the last delta was lost.
  // A native idle observation can already have detached this run's bubble.
  const box = $('messages');
  const previous = m.runId && [...box.querySelectorAll('.msg.assistant')].find(node => node.dataset.runId === m.runId);
  const alreadyStored = m.messageId && historyPages.get(rkey)?.messages.some(message => message.id === m.messageId && message.role === 'assistant' && message.text);
  if (m.type === 'final' && m.text && !alreadyStored) {
    const bubble = state.streamBubble || (previous && { el: previous, body: previous.firstElementChild }) || mkBubble('assistant');
    const known = new Set((historyPages.get(rkey)?.liveTail || []).filter(message => message.role === 'assistant' && message.text?.trim() === m.text.trim()).map(historyMessageIdentity));
    deliveredFinals.set(bubble.el, { ...bubble, id: m.messageId, text: m.text, known });
    if (!bubble.el.isConnected) box.appendChild(bubble.el);
    if (state.streamBubble) state.streamText = m.text;
    else if (!historyInteractionBusy()) renderRich(bubble.body, m.text);
    if (m.runId) bubble.el.dataset.runId = m.runId;
    scrollBottom();
  } else if (alreadyStored && state.streamBubble && !historyInteractionBusy()) state.streamBubble.el.remove();
  detachStreamBubble(m.runId);
  if (m.type === 'aborted') addMsg('system', 'Respuesta detenida');
  if (m.type === 'final') flashDone();
  reloadFinalMessages(m.sessionKey, { retryUnchanged: !m.text });
  loadSessions();
}

function detachStreamBubble(runId) {
  const bubble = state.streamBubble;
  clearTimeout(state.streamRenderTimer); state.streamRenderTimer = null;
  if (bubble) {
    if (runId) bubble.el.dataset.runId = runId;
    if (!state.streamText.trim() && !selectionInStreamBubble()) bubble.el.remove();
    else if (!selectionInStreamBubble() && !editingAsyncQuestion() && !MENU.el) renderRich(bubble.body, state.streamText);
    bubble.el.classList.remove('streaming', 'thinking');
  }
  state.streamBubble = null; state.streamText = ''; clearLiveTools();
}

function acceptNativeIdle(agent, key) {
  const wasRunning = state.agent === agent && state.current === key && state.running;
  const runId = wasRunning ? RUN.runId : null;
  setRunning(agent, key, false);
  if (wasRunning) {
    detachStreamBubble(runId);
    reloadFinalMessages(key, { retryUnchanged: true });
  } else flushDeferredFinalHistory();
}

function restoreDeliveredFinals(box, messages, transcriptChanged = false) {
  for (const [el, final] of deliveredFinals) {
    const persisted = messages.some(message => message.role === 'assistant' && (final.id && message.id === final.id && message.text
        || message.text?.trim() === final.text.trim() && !final.known.has(historyMessageIdentity(message))));
    if (transcriptChanged || persisted) {
      el.remove(); deliveredFinals.delete(el);
    } else {
      renderRich(final.body, final.text);
      box.appendChild(el);
    }
  }
}

// One read at a time for the open conversation, not a second polling loop.
// A newer hint cancels the effect of an older read, not the current draft or DOM.
const LIVE_HISTORY_DELAY = 280;
const LIVE_HISTORY_RETRY = [850, 2000, 5000];
function liveHistoryCurrent(job) {
  return liveHistory === job && state.user === job.user && state.agent === job.agent && state.current === job.key
    && chatNavigationVersion === job.navigation && !historyPages.get(rk(job.agent, job.key))?.focused;
}
function reloadFinalMessages(key, { verifyRun = false, retryUnchanged = false } = {}) {
  const agent = state.agent, user = state.user;
  if (!user || !agent || !key || state.current !== key) return;
  if (!state.running && !hasPendingRunIntent(agent, key)) scheduleContextRefresh(agent, key);
  if (historyPages.get(rk(agent, key))?.focused) return;
  if (!liveHistory || !liveHistoryCurrent(liveHistory)) {
    if (liveHistory) clearTimeout(liveHistory.timer);
    liveHistory = { agent, key, user, navigation: chatNavigationVersion, version: 0, attempt: 0 };
  }
  const job = liveHistory;
  job.version++;
  job.dirty = true;
  job.attempt = 0;
  job.verifyRun ||= verifyRun;
  job.retryUnchanged ||= retryUnchanged;
  armLiveHistory(job);
}
function historyInteractionBusy() {
  const selection = document.getSelection(), box = $('messages');
  return !!MENU.el || document.body.classList.contains('sel-mode') || editingAsyncQuestion()
    || !!(!selection?.isCollapsed && selection?.rangeCount && selection.getRangeAt(0).intersectsNode(box));
}
function armLiveHistory(job, delay = LIVE_HISTORY_DELAY) {
  if (!job || !liveHistoryCurrent(job) || !job.dirty || job.timer || job.reading || document.hidden) return;
  if (state.historyLoading || historyInteractionBusy()) return;
  job.timer = setTimeout(async () => {
    job.timer = null;
    if (!liveHistoryCurrent(job) || document.hidden || state.historyLoading || historyInteractionBusy()) return;
    if (state.running || hasPendingRunIntent(job.agent, job.key)) {
      if (job.verifyRun) { job.verifyRun = false; verifyOpenRun(job.agent, job.key, false, true); }
      return; // Normal terminal, queue observation or the existing idle probe will drain it.
    }
    job.verifyRun = false;
    const version = job.version;
    job.reading = true;
    let retry = false;
    try {
      retry = !await readLiveHistory(job, version);
    } finally {
      job.reading = false;
      if (!liveHistoryCurrent(job)) return;
      if (job.version !== version) armLiveHistory(job);
      else if (retry && job.attempt < LIVE_HISTORY_RETRY.length) armLiveHistory(job, LIVE_HISTORY_RETRY[job.attempt++]);
      else { job.dirty = false; job.retryUnchanged = false; }
    }
  }, delay);
}
async function readLiveHistory(job, version) {
  const { agent, key } = job, scope = rk(agent, key);
  const requestedAt = performance.now(), questionEpoch = asyncQuestionEpochs.get(scope);
  const historyVersion = ++historyReadSequence;
  historyReadVersions.set(scope, historyVersion);
  const result = await fetchHistoryPage(agent, key, hasKnownPendingAsyncQuestions(agent, key) ? { includeQuestions: 1 } : {});
  if (!liveHistoryCurrent(job)) return true;
  if (job.version !== version || historyReadVersions.get(scope) !== historyVersion || asyncQuestionEpochs.get(scope) !== questionEpoch
      || !runReadStillCurrent(scope, requestedAt) || state.running || hasPendingRunIntent(agent, key) || document.hidden || historyInteractionBusy()) return false;
  if (!Array.isArray(result?.messages)) return false;
  const page = historyPages.get(scope), box = $('messages');
  const transcriptChanged = !!(page?.sessionId && result.sessionId && page.sessionId !== result.sessionId) || result.windowReset === true;
  const changed = !page?.liveTail || transcriptChanged || JSON.stringify(page.liveTail) !== JSON.stringify(result.messages)
    || page.totalMessages !== (result.totalMessages ?? null);
  if (!changed) return !deliveredFinals.size && (!job.retryUnchanged || job.attempt > 0);
  const wasPinned = state.pinned, scrollTop = box.scrollTop;
  const expanded = new Map();
  if (!transcriptChanged) for (const block of box.querySelectorAll('.tool-block.open:not(.live)')) {
    if (block.dataset.historyKey) expanded.set(block.dataset.historyKey, block.querySelector('.tb-body').scrollTop);
  }
  if (page) rememberHistoryPage(page, result, false);
  syncAsyncHistory(agent, key, result);
  renderHistorySequence(box, page?.messages || result.messages);
  restoreDeliveredFinals(box, result.messages, transcriptChanged);
  for (const job of pendingSends.values()) if (job.agentId === agent && job.key === key && !job.bubble.el.isConnected) box.appendChild(job.bubble.el);
  for (const block of box.querySelectorAll('.tool-block:not(.live)')) {
    const top = expanded.get(block.dataset.historyKey);
    if (top == null) continue;
    block.classList.add('open');
    block.querySelector('.tb-head').setAttribute('aria-expanded', 'true');
    const body = block.querySelector('.tb-body');
    body.scrollTop = top;
    body.classList.toggle('has-scroll', body.scrollHeight > body.clientHeight + 1);
  }
  if (page) renderHistoryPager(page);
  if (wasPinned) scrollBottom(true);
  else { box.scrollTop = scrollTop; state.pinned = false; }
  updateLatestButton();
  window.HubVoice?.history(voiceContext(), page?.messages || result.messages);
  return !deliveredFinals.size;
}

function editingAsyncQuestion() {
  return !!document.activeElement?.closest('#messages .async-question[data-answered="false"][data-dismissed="false"][data-answerable="true"]')
    || !!$('messages').querySelector('.async-question[aria-busy="true"]');
}

function flushDeferredFinalHistory() { armLiveHistory(liveHistory); }
$('messages').addEventListener('focusout', () => setTimeout(flushDeferredFinalHistory, 0));
document.addEventListener('selectionchange', flushDeferredFinalHistory);

function setRunning(agentId, key, on) {
  const k = rk(agentId, key);
  const changed = state.runningByKey[k] !== on;
  state.runningByKey[k] = on;
  if (on) {
    if (!state.runSinceByKey[k]) state.runSinceByKey[k] = Date.now();
    delete state.finishedByKey[k];
    // El punto del agente aparece al instante al enviar; el gateway confirma o
    // corrige el contador después con agent_activity.
    if ((state.agentBusy[agentId] || 0) < 1) { state.agentBusy[agentId] = 1; renderAgents(); }
  }
  else delete state.runSinceByKey[k];
  const viewChanged = agentId === state.agent && key === state.current && state.running !== on;
  if (viewChanged) setRunningUI(on);
  if (changed || viewChanged) renderSessions();
}

// ---------------------------------------------------------------------------
// A stale list may update the sidebar, but can't start or finish the open chat.
const STALE_MS = 25000;
function reconcileRuns() {
  const agent = state.agent, key = state.current, now = Date.now();
  for (const row of state.sessions) {
    const scope = rk(agent, row.key);
    if (row.key === key || !state.runningByKey[scope] || row.hasActiveRun || hasPendingRunIntent(agent, row.key)) continue;
    if (now - (state.runSinceByKey[scope] || 0) >= STALE_MS) setRunning(agent, row.key, false);
  }
  if (key && state.running && now - (state.runSinceByKey[rk(agent, key)] || 0) >= STALE_MS) verifyOpenRun(agent, key);
}

// Fallback for missing queue telemetry or a missed terminal, including a chat
// outside the current list. Check the original scope even after a slow read.
function verifyOpenRun(agent, key, allowStart = false, fromHistoryHint = false) {
  const navigation = chatNavigationVersion, scope = rk(agent, key);
  if (openRunProbe?.navigation === navigation) return;
  const probe = { navigation, requestedAt: performance.now() };
  openRunProbe = probe;
  void (async () => {
    try {
      const response = await hubFetch('/api/run-status?' + new URLSearchParams({ agent, key }), { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (!response.ok) return;
      const result = await response.json();
      if (state.agent !== agent || state.current !== key || chatNavigationVersion !== navigation
          || !runReadStillCurrent(scope, probe.requestedAt)) return;
      if (allowStart && result.hasActiveRun === true) setRunning(agent, key, true);
      else if (result.hasActiveRun === false && !hasPendingRunIntent(agent, key)
          && !(fromHistoryHint && Date.now() - (window.HubQueue?.latestAdmission(agent, key)?.at ?? -Infinity) < 2500)
          && (!state.running || fromHistoryHint || Date.now() - (state.runSinceByKey[scope] || RUN.startedAt) >= STALE_MS)) {
        const row = state.sessions.find(item => item.key === key);
        if (row) row.hasActiveRun = false;
        acceptNativeIdle(agent, key);
      }
    } catch { /* An unavailable reading neither starts nor completes a run. */ }
    finally { if (openRunProbe === probe) openRunProbe = null; }
  })();
}

// Red de seguridad: con la app visible y algo marcado como activo, re-leer el
// estado del gateway cada 20 s (loadSessions termina llamando a reconcileRuns).
setInterval(() => {
  if (document.hidden) return;
  let pruned = false;
  for (const [k, done] of Object.entries(state.finishedByKey)) {
    if (Date.now() - done.at > FINISHED_TTL_MS) { delete state.finishedByKey[k]; pruned = true; }
  }
  if (pruned) renderSessions();
  loadSessions();
  if (Object.values(state.agentBusy).some(Boolean) || (state.sessions || []).some(s => s.hasActiveRun)) loadAgents();
}, 20000);

// La red de 20 s solo actúa si algo está marcado activo; si la sesión abierta
// quedó pillada y NO está en la lista, loadSessions no la reconcilia. Un latido
// propio para la sesión actual cierra ese hueco.
setInterval(() => {
  if (document.hidden || !state.current) return;
  const ck = rk(state.agent, state.current);
  if (state.running || state.runningByKey[ck]) reconcileRuns();
}, 20000);

function setRunningUI(on) {
  state.running = on;
  window.HubActivity?.renderActivityHeader?.();
  $('btn-stop').classList.toggle('hidden', !on && !window.HubQueue?.hasPending(state.agent, state.current));
  updateComposerState();
  $('gw-status').classList.toggle('busy', !!on);
  if (on) {
    if (!RUN.startedAt || RUN.key !== state.current || RUN.agent !== state.agent) startRun();
    else startTicker();
  } else {
    endRun();
  }
  renderModels();
}

// ---------------------------------------------------------------------------
// Admission protects a new send from stale idle observations. Queue size and
// removal are owned by the Gateway and recovered by HubQueue, never inferred.
function markQueued(agentId, key, runId) {
  window.HubQueue?.accepted({ agentId, sessionKey: key, runId });
}
function queueDepth() {
  return window.HubQueue?.depth(state.agent, state.current) ?? null;
}

function startStreamBubble() {
  state.streamText = '';
  state.streamBubble = mkBubble('assistant');
  state.streamBubble.el.classList.add('streaming', 'thinking');
  const dots = document.createElement('span');
  dots.className = 'dots';
  dots.innerHTML = '<i></i><i></i><i></i>';
  state.streamBubble.el.appendChild(dots);
  $('messages').appendChild(state.streamBubble.el);
  // Bloque en vivo de herramientas: se rellena con los eventos tool del WS
  // (lo que el agente hace, en tiempo real, como en OpenClaw UI).
  const panel = makeToolPanel(true);
  const tb = panel.el;
  tb.style.display = 'none';
  state.liveTools = { ...panel, lines: new Map(), count: 0 };
  $('messages').appendChild(tb);
  scrollBottom();
}

// Una herramienta arranca/actualiza/termina en el turno en vivo.
function refreshToolCount(panel) {
  const running = [...panel.lines.values()].filter(rec => rec.el.classList.contains('running')).length;
  const count = panel.count + (panel.count === 1 ? ' acción' : ' acciones');
  panel.head.textContent = count + (running ? ' · ' + running + ' en curso' : '');
  panel.head.title = panel.head.textContent;
}

function liveToolEvent(m) {
  const lt = state.liveTools;
  if (!lt) return;
  const cleanTitle = String(m.title || '').replace(/\s+/g, ' ').trim();
  if (m.phase === 'start') {
    if (m.callId && lt.lines.has(m.callId)) { const existing = lt.lines.get(m.callId); if (cleanTitle) existing.prev.textContent = cleanTitle; return; }
    lt.count++;
    const key = m.callId || (m.toolName + '#' + lt.count);
    const line = document.createElement('div');
    line.className = 'tb-line running';
    const row = document.createElement('div'); row.className = 'tb-row';
    const name = document.createElement('span'); name.className = 'tb-name'; name.textContent = m.toolName;
    const prev = document.createElement('code'); prev.className = 'tb-preview'; prev.textContent = cleanTitle;
    const st = document.createElement('span'); st.className = 'tb-status'; st.textContent = '…';
    row.append(name, prev, st);
    line.appendChild(row);
    lt.body.appendChild(line);
    lt.lines.set(key, { el: line, tool: m.toolName, st, prev });
    lt.el.style.display = '';
    lt.sync();
    refreshToolCount(lt);
    scrollBottom();
  } else {
    let rec = m.callId ? lt.lines.get(m.callId) : null;
    if (!rec) {
      for (const [, v] of [...lt.lines].reverse()) {
        if (v.tool === m.toolName && v.el.classList.contains('running')) { rec = v; break; }
      }
    }
    if (!rec) return;
    if (cleanTitle && m.phase === 'update') rec.prev.textContent = cleanTitle;
    if (m.phase === 'end') {
      rec.el.classList.remove('running');
      const ok = m.ok !== false && !m.error;
      rec.st.textContent = ok ? '✓' : '✗';
      rec.st.classList.toggle('err', !ok);
      if (!ok) lt.noteFailure(rec.el);
      if (m.error) rec.el.title = m.error;
      if (m.diagnostic && !rec.el.querySelector('.ha-tool-diagnostic')) {
        const details = document.createElement('button'); details.className = 'ha-button ha-tool-diagnostic'; details.type = 'button'; details.textContent = 'Ver error completo';
        details.addEventListener('click', () => { window.HubActivity?.reportError(m.diagnostic, m); window.HubActivity?.openDiagnostics(); }); rec.el.append(details);
        lt.sync();
      }
      refreshToolCount(lt);
    }
  }
}

// Sin texto todavía -> puntos animados; con texto -> cursor de streaming.
function setBubblePhase() {
  if (!state.streamBubble) return;
  state.streamBubble.el.classList.toggle('thinking', !state.streamText);
}

const stopPending = new Map();
function finishStop(job, error) {
  const scope = rk(job.agentId, job.key);
  if (stopPending.get(scope) !== job) return false;
  clearTimeout(job.timer);
  stopPending.delete(scope);
  const text = error || 'Parada confirmada; los mensajes en espera se conservan';
  sendNotices.set(scope, { text, error: !!error });
  if (state.agent === job.agentId && state.current === job.key) {
    toast(text); updateComposerState(); renderModels();
  }
  return true;
}
function settleStopFromSnapshot(agentId, key, snapshot, observation) {
  const job = stopPending.get(rk(agentId, key));
  if (!job?.acknowledged || !Number.isFinite(observation?.requestedAt)
      || observation.requestedAt < job.acknowledgedAt || snapshot.available !== true
      || snapshot.queuedCount !== 0
      || snapshot.items?.some(item => item.state === 'queued') || pendingSends.has(rk(agentId, key))) return false;
  // Con la cola conservada, el siguiente run puede estar activo. Solo se
  // confirma STOP cuando está inactivo todo o cuando un run distinto de los
  // presentes al pulsar ya ha tomado el relevo; el turno original sigue
  // activo no cuenta como confirmación.
  if (snapshot.hasActiveRun !== false) {
    const previous = new Set(job.activeRunIds || []);
    const followupStarted = Array.isArray(snapshot.activeRunIds)
      && snapshot.activeRunIds.some(runId => !previous.has(runId));
    if (!followupStarted) return false;
  }
  return finishStop(job);
}
function handleStopResult(message) {
  const job = stopPending.get(rk(message.agentId, message.sessionKey));
  if (!job || message.requestId !== job.requestId) return;
  if (!message.ok) {
    const error = message.error || 'No se pudo confirmar la parada';
    finishStop(job, error); addError(error, 'error', message.diagnostic, message);
    return;
  }
  job.acknowledged = true;
  job.acknowledgedAt = performance.now();
  // RPC acceptance is not proof that the native Codex turn has finished.
  window.HubQueue?.refresh(message.agentId, message.sessionKey, { force: true });
  loadSessions();
  updateComposerState();
}
function hasCurrentQuestion() {
  return Object.values(state.questions).some(question => forCurrentAgent(question) && (!question.sessionKey || question.sessionKey === state.current));
}
function updateComposerState() {
  const scope = rk(state.agent, state.current);
  const pending = pendingSends.has(scope);
  const stopping = stopPending.has(scope);
  const uploading = uploadingByKey.get(scope) || 0;
  const question = hasCurrentQuestion();
  const offline = state.ws?.readyState !== WebSocket.OPEN || !curAgent()?.connected;
  $('btn-send').disabled = !!modelSettingsPending || state.historyLoading || pending || stopping || !!uploading || question || offline || !state.current;
  if (window.HubVoice?.busy()) $('btn-send').disabled = true;
  $('btn-attach').disabled = pending || question || !state.current;
  $('input').readOnly = pending;
  $('input').disabled = question;
  $('btn-stop').classList.toggle('hidden', !stopping && !state.running && !window.HubQueue?.hasPending(state.agent, state.current));
  $('btn-stop').disabled = offline || stopping;
  $('btn-stop').title = stopping ? 'Deteniendo la respuesta actual; la cola se conserva' : 'Parar respuesta actual sin borrar los mensajes en espera';
  $('btn-stop').setAttribute('aria-label', $('btn-stop').title);
  document.querySelectorAll('#chips .x').forEach(button => { button.disabled = pending; });
  window.HubVoice?.setLocked(pending || stopping || question || state.historyLoading || !!modelSettingsPending || !!uploading || !state.current);
  const notice = sendNotices.get(scope);
  const text = stopping ? 'Deteniendo la respuesta actual… Los mensajes en espera se conservan.'
    : pending ? 'Enviando… El borrador está protegido hasta confirmar.'
    : uploading ? 'Subiendo ' + uploading + (uploading === 1 ? ' archivo…' : ' archivos…')
    : notice?.text || (offline && state.current ? 'Sin conexión. Tu borrador se conserva.' : '');
  const status = $('composer-status');
  if (!status) return;
  if (status.dataset.text !== text) { status.textContent = text; status.dataset.text = text; }
  status.classList.toggle('hidden', !text);
  status.classList.toggle('error', !!notice?.error && !pending && !uploading);
}
function sameSubmission(draft, attempt) {
  return draft.text === attempt.text && (draft.voiceNote?.id || null) === (attempt.voiceNote?.id || null)
    && JSON.stringify((draft.files || []).map(file => file.id)) === JSON.stringify((attempt.files || []).map(file => file.id));
}
function newClientId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // randomUUID requires HTTPS; getRandomValues also supports existing LAN HTTP panels.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
function recoverSend(job, error, uncertain = false) {
  const scope = rk(job.agentId, job.key);
  clearTimeout(job.timer);
  if (pendingSends.get(scope) !== job) return;
  pendingSends.delete(scope);
  job.bubble?.el.remove();
  sendNotices.set(scope, { text: error + (uncertain ? ' Puedes reintentar el mismo envío sin duplicarlo.' : ' Corrige o vuelve a enviar cuando quieras.'), error: true });
  if (!job.wasRunning) setRunning(job.agentId, job.key, false);
  if (state.agent === job.agentId && state.current === job.key) restoreDraft();
  updateComposerState();
}
function handleSendResult(message, accepted) {
  const scope = rk(message.agentId, message.sessionKey);
  const job = pendingSends.get(scope);
  const draft = readDraft(message.agentId, message.sessionKey);
  const attempt = job || draft.submission;
  if (!attempt || (message.clientMessageId && message.clientMessageId !== attempt.id)) return false;
  if (!accepted && message.requestId && job?.requestId && message.requestId !== job.requestId) return true;
  if (!accepted) {
    state.sessionError = { msg: message.error || 'No se pudo enviar', key: message.sessionKey, agentId: message.agentId, time: Date.now() };
    if (job) recoverSend(job, message.error || 'El agente rechazó el mensaje.');
    addError(message.error || 'No se pudo enviar el mensaje', 'error', message.diagnostic, message);
    return true;
  }
  clearTimeout(job?.timer);
  pendingSends.delete(scope);
  sendNotices.delete(scope);
  if (job?.bubble) { job.bubble.el.classList.remove('pending-send'); job.bubble.meta.textContent = 'Enviado'; }
  window.HubVoice?.accepted(message, attempt);
  if (sameSubmission(draft, attempt)) clearDraft(message.agentId, message.sessionKey);
  else { const updated = { ...draft }; delete updated.submission; writeDraft(updated, message.agentId, message.sessionKey); }
  if (state.agent === message.agentId && state.current === message.sessionKey) restoreDraft();
  updateComposerState();
  return true;
}

function send() {
  if (window.HubVoice?.busy()) { saveDraft(); toast('Detén y transcribe la nota de voz antes de enviarla'); return; }
  if (stopPending.has(rk(state.agent, state.current))) { saveDraft(); toast('Espera a confirmar la parada; el borrador se conserva'); return; }
  // Keyboard shortcuts must respect the same pending-save guard as the button.
  if (modelSettingsPending) { toast('Guardando los ajustes; el mensaje sigue en el borrador'); return; }
  if (hasCurrentQuestion()) { toast('Responde o salta la pregunta antes de enviar al chat'); return; }
  if (state.historyLoading) { toast('Cargando el chat; el mensaje sigue en el borrador'); return; }
  const scope = rk(state.agent, state.current);
  if (pendingSends.has(scope)) return;
  if (uploadingByKey.get(scope)) { toast('Espera a que termine la subida; el borrador está guardado'); return; }
  if (state.ws?.readyState !== WebSocket.OPEN || !curAgent()?.connected) {
    saveDraft(); updateComposerState(); toast('Sin conexión. El mensaje sigue en el borrador'); return;
  }
  const text = $('input').value.trim();
  if (!state.current) return;
  if (!text && !state.pendingFiles.length) return;
  saveDraft();
  const draft = readDraft();
  const id = draft.submission && sameSubmission(draft, draft.submission) ? draft.submission.id : newClientId();
  const submission = { id, text: draft.text, files: [...draft.files], ...(draft.voiceNote ? { voiceNote: { ...draft.voiceNote } } : {}) };
  writeDraft({ ...draft, submission });
  const job = { ...submission, agentId: state.agent, key: state.current, requestId: newClientId(), wasRunning: isRunning(state.sessions.find(session => session.key === state.current)) || !!state.runningByKey[scope] };
  const atts = state.pendingFiles.map(f => ({ id: f.id, name: f.name, mimeType: f.mimeType }));
  // optimistic render
  const bubble = mkBubble('user');
  bubble.el.classList.add('pending-send');
  bubble.meta = document.createElement('div'); bubble.meta.className = 'meta'; bubble.meta.textContent = 'Enviando…';
  job.bubble = bubble;
  renderRich(bubble.body, text || '', { plain: true });
  for (const f of state.pendingFiles) bubble.body.appendChild(renderAttachment(f));
  if (draft.voiceNote) window.HubVoice?.mountMessage(bubble, { role: 'user', voiceNote: draft.voiceNote }, voiceContext());
  bubble.el.appendChild(bubble.meta);
  $('messages').appendChild(bubble.el);
  pendingSends.set(scope, job);
  sendNotices.delete(scope);
  job.timer = setTimeout(() => recoverSend(job, 'El envío no se ha confirmado.', true), 35000);
  try { state.ws.send(JSON.stringify({ type: 'send', agentId: state.agent, sessionKey: state.current, text, attachments: atts, clientMessageId: id, requestId: job.requestId,
    ...(draft.voiceNote ? { voiceNoteId: draft.voiceNote.id } : {}) })); }
  catch { recoverSend(job, 'No se pudo conectar con el servidor.'); return; }
  noteLiveRunSignal(job.agentId, job.key);
  setRunning(job.agentId, job.key, true);
  state.pinned = true;   // el usuario acaba de enviar: quiere ver la respuesta
  scrollBottom(true);
  updateComposerState();
}

$('btn-send').addEventListener('click', send);
// Enter: en escritorio envía (Shift+Enter = salto de línea). En móvil NO: el
// teclado inserta salto de línea y se envía con el botón ➤ (Ctrl/Cmd+Enter envía igual).
const coarsePointer = () => window.matchMedia('(pointer: coarse)').matches;
const composerHint = 'Enter para enviar · Shift + Enter para una nueva línea';
function composerEnterSends(event) {
  return event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 &&
    (event.metaKey || event.ctrlKey || (!coarsePointer() && !event.shiftKey));
}
function applyComposerHint() {
  $('input').placeholder = 'Escribe…';
  if ($('composer-hint')) $('composer-hint').textContent = coarsePointer() ? '' : composerHint;
}
applyComposerHint();

// Una sola vez por navegador: explicar que en movil Enter no envia.
function tipKeyboardOnce() {
  if (!coarsePointer()) return;
  try {
    if (localStorage.getItem('hub.tip.enter')) return;
    localStorage.setItem('hub.tip.enter', '1');
  } catch { return; }
  addMsg('system', '⏎ hace salto de línea · para enviar, el botón ➤');
}

$('input').addEventListener('keydown', (e) => {
  if (!composerEnterSends(e)) return;
  e.preventDefault();
  if (!e.repeat) send();
});
$('input').addEventListener('input', () => { autogrow(); saveDraft(); });
function autogrow() { fitComposerField($('input')); }
function fitComposerField(t) {
  const style = window.getComputedStyle(t);
  if (style.fieldSizing === 'content') { t.style.height = ''; return; }
  const limit = Math.max(parseFloat(style.minHeight) || 0, parseFloat(style.maxHeight) || 160);
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight + 3, limit) + 'px';
}
window.HubComposer = Object.freeze({ enterSends: composerEnterSends, fit: fitComposerField, hint: composerHint });

$('btn-stop').addEventListener('click', () => {
  if (!state.current || state.ws?.readyState !== WebSocket.OPEN) { toast('Sin conexión: no se ha confirmado la parada'); return; }
  const scope = rk(state.agent, state.current);
  if (stopPending.has(scope)) return;
  const job = { agentId: state.agent, key: state.current, requestId: newClientId(), at: Date.now(), acknowledged: false,
    activeRunIds: window.HubQueue?.activeRunIds(state.agent, state.current) || [] };
  stopPending.set(scope, job); updateComposerState(); renderModels();
  job.timer = setTimeout(() => finishStop(job, 'La parada aún no está confirmada. Puedes volver a pulsar STOP; tu borrador se conserva.'), 20000);
  try { state.ws.send(JSON.stringify({ type: 'abort', agentId: job.agentId, sessionKey: job.key, requestId: job.requestId })); }
  catch { finishStop(job, 'No se pudo solicitar la parada'); }
  // Si el turno ya no existia (barra fantasma), el gateway no emitira 'aborted':
  // releer su estado en 3 s para que la barra no siga girando.
  setTimeout(loadSessions, 3000);
});

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------
(() => {
  const composer = $('composer'), toggle = $('btn-tools'), tools = $('composer-tools');
  if (!composer || !toggle || !tools) return;
  const close = () => { composer.classList.remove('tools-open'); toggle.setAttribute('aria-expanded', 'false'); };
  toggle.addEventListener('click', event => {
    event.stopPropagation();
    const open = composer.classList.toggle('tools-open');
    toggle.setAttribute('aria-expanded', String(open));
  });
  tools.addEventListener('click', event => { if (event.target.closest('button')) close(); });
  document.addEventListener('click', event => {
    if (!composer.classList.contains('tools-open')) return;
    if (event.target.closest('#btn-tools') || event.target.closest('#composer-tools')) return;
    close();
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
})();
$('btn-attach').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', (e) => { uploadFiles(e.target.files); e.target.value = ''; });

const main = $('main');
let dropOverlayTimer;
function clearDropOverlay() {
  clearTimeout(dropOverlayTimer);
  $('drop-overlay').classList.add('hidden');
}
function isFileDrag(e) {
  return Array.from(e.dataTransfer?.types || []).includes('Files');
}
function acceptsFileDrop() {
  return !$('app').classList.contains('hidden') && supports('files');
}
['dragenter', 'dragover'].forEach(ev => main.addEventListener(ev, (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (!acceptsFileDrop()) return;
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  $('drop-overlay').classList.remove('hidden');
  // Native file managers / Electron may omit dragleave and dragend on cancel.
  clearTimeout(dropOverlayTimer);
  dropOverlayTimer = setTimeout(clearDropOverlay, 1500);
}));
main.addEventListener('dragleave', (e) => {
  if (e.relatedTarget && main.contains(e.relatedTarget)) return;
  const bounds = main.getBoundingClientRect();
  if (!e.relatedTarget || e.clientX <= bounds.left || e.clientX >= bounds.right ||
      e.clientY <= bounds.top || e.clientY >= bounds.bottom) clearDropOverlay();
});
// Capture across the document: releasing over a drawer must also dismiss the
// overlay, and must never navigate the app to the dropped file.
document.addEventListener('drop', (e) => {
  clearDropOverlay();
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (main.contains(e.target) && acceptsFileDrop() && e.dataTransfer.files.length) {
    uploadFiles(e.dataTransfer.files);
  }
}, true);
document.addEventListener('dragover', (e) => {
  if (isFileDrag(e)) e.preventDefault();
  if (!main.contains(e.target)) clearDropOverlay();
}, true);
document.addEventListener('dragend', clearDropOverlay, true);
document.addEventListener('pointerdown', clearDropOverlay, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') clearDropOverlay(); }, true);
window.addEventListener('blur', clearDropOverlay);
document.addEventListener('visibilitychange', () => { if (document.hidden) clearDropOverlay(); });

// Pegar (Ctrl+V / ⌘V) en el panel: el TEXTO lo inserta el navegador solo, pero una
// CAPTURA o un fichero del portapapeles no lo recogía nadie -> al pegar no pasaba
// absolutamente nada (clipboard regression report: "en PC no deja pegar ni con Ctrl+V
// ni con ratón"). Se escucha en el documento entero para que también funcione con
// el foco fuera del composer (p. ej. pegar con el menú del ratón).
document.addEventListener('paste', (e) => {
  const dt = e.clipboardData;
  if (!dt) return;
  const files = [...(dt.items || [])]
    .filter((i) => i.kind === 'file')
    .map((i) => i.getAsFile())
    .filter(Boolean);
  if (!files.length) return;                       // texto puro: lo pega el navegador
  if ($('app').classList.contains('hidden')) return; // pantalla de login
  e.preventDefault();                              // si no, se cuela el HTML/base64
  if (!state.agent || !state.current) { toast('Elige una sesión para adjuntar'); return; }
  uploadFiles(files).then(uploaded => { if (uploaded) toast(files.length === 1 ? 'Adjunto pegado' : files.length + ' adjuntos pegados'); });
});

async function uploadFiles(files) {
  if (!supports('files')) { toast('Los adjuntos no están disponibles en este asistente'); return false; }
  if (!state.agent || !state.current) { alert('Selecciona una sesión primero'); return; }
  const agent = state.agent, key = state.current, scope = rk(agent, key);
  const selected = [...files];
  if (selected.length + readDraft().files.length + (uploadingByKey.get(scope) || 0) > 6) { toast('Puedes adjuntar hasta 6 archivos por mensaje'); return; }
  if (pendingSends.has(scope)) { toast('Espera a la confirmación del envío'); return; }
  if (!selected.length) return;
  saveDraft();
  uploadingByKey.set(scope, (uploadingByKey.get(scope) || 0) + selected.length);
  updateComposerState();
  const fd = new FormData();
  for (const file of selected) fd.append('files', file);
  try {
    const response = await hubFetch('/api/upload?' + new URLSearchParams({ agent, key }), { method: 'POST', body: fd });
    const result = await response.json();
    if (!response.ok || result.error || !Array.isArray(result.files)) throw new Error(result.error || 'No se pudieron subir los archivos');
    const draft = readDraft(agent, key);
    writeDraft({ ...draft, files: [...draft.files, ...result.files] }, agent, key);
    if (state.agent === agent && state.current === key) { state.pendingFiles = [...readDraft(agent, key).files]; renderChips(); }
    return true;
  } catch (error) { toast(error.message || 'Error subiendo archivos'); return false; }
  finally {
    const remaining = (uploadingByKey.get(scope) || 0) - selected.length;
    if (remaining > 0) uploadingByKey.set(scope, remaining); else uploadingByKey.delete(scope);
    updateComposerState();
  }
}

function renderChips() {
  const el = $('chips');
  el.innerHTML = '';
  state.pendingFiles.forEach((f, i) => {
    const c = document.createElement('div');
    c.className = 'chip';
    if (String(f.mimeType || '').startsWith('image/')) {
      const img = document.createElement('img');
      img.src = '/api/files?path=uploads/' + encodeURIComponent(f.id);
      c.appendChild(img);
    } else {
      c.appendChild(document.createTextNode('📄'));
    }
    const n = document.createElement('span'); n.textContent = f.name;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕';
    x.setAttribute('aria-label', 'Quitar ' + f.name);
    x.disabled = pendingSends.has(rk(state.agent, state.current));
    x.addEventListener('click', () => { state.pendingFiles.splice(i, 1); saveDraft(); renderChips(); });
    c.append(n, x);
    el.appendChild(c);
  });
}

function renderAttachment(f) {
  if (f.mimeType && f.mimeType.startsWith('image/')) {
    const img = document.createElement('img');
    img.className = 'chat-img';
    img.src = '/api/files?path=uploads/' + encodeURIComponent(f.id);
    img.alt = f.name;
    return chatImageButton(img);
  }
  const a = document.createElement('a');
  a.className = 'file-card';
  a.href = '/api/files?path=uploads/' + encodeURIComponent(f.id) + '&dl=1';
  a.innerHTML = `<span class="f-icon">📄</span><span>${esc(f.name)}</span>`;
  return a;
}

// ---------------------------------------------------------------------------
// Rich text rendering (markdown-lite + MEDIA: lines)
// ---------------------------------------------------------------------------
const IMG_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
const FILE_PATH_RE = /(?<![\w./:-])(?:\/home\/(?:node|[a-zA-Z0-9_-]+)\/\.openclaw(?:-[a-zA-Z0-9_-]+)?\/workspace\/)?(?:media|uploads|tmp|reports|nas|nas_docs|docs)\/[^\s)"']+/g;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtSize(b) {
  if (b == null) return '';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
}

function fileUrl(p) {
  if (curAgent()?.fileTransport === 'gateway' && state.current && !String(p).startsWith('uploads/')) {
    return '/api/session-file?' + new URLSearchParams({ agent: state.agent, key: state.current, path: p });
  }
  const agent = state.agent ? `&agent=${encodeURIComponent(state.agent)}` : '';
  const session = state.current ? '&key=' + encodeURIComponent(state.current) : '';
  return '/api/files?path=' + encodeURIComponent(p) + agent + session;
}

function renderRich(container, text, opts = {}) {
  container.innerHTML = '';
  if (!text) return;

  // 1) Extract MEDIA: lines and file paths into attachments; keep text clean
  const attachments = [];
  const lines = text.split('\n');
  const kept = [];
  let fenced = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) { fenced = !fenced; kept.push(line); continue; }
    if (opts.plain || fenced || !supports('files')) { kept.push(line); continue; }
    const m = line.match(/^ {0,3}MEDIA:\s*(?:"([^"]+)"|([^\s"]+))\s*$/);
    if (m) { attachments.push(m[1] || m[2]); continue; }
    if (/^\s*MEDIA:/.test(line)) { kept.push(line); continue; }
    // Paths inside code remain byte-for-byte source, not file cards.
    kept.push(line.split(/(`[^`\n]+`)/g).map((part, index) => index % 2 ? part : part.replace(FILE_PATH_RE, p => {
      if (FILE_WHITELIST_CHECK(p)) { attachments.push(p); return p.split('/').pop(); }
      return p;
    })).join(''));
  }
  const body = kept.join('\n');

  // 2) Texto: markdown completo para el agente; plano (pre-wrap) para el usuario
  if (opts.plain) container.appendChild(document.createTextNode(body));
  else container.appendChild(mdBlocks(body));

  // 3) attachments
  for (const p of new Set(attachments)) {
    // Outbound staging is outside both the mounted workspace and the bounded
    // session reader. Route it only through the session's managed artifacts.
    if (/(?:^|\/)\.openclaw(?:-[\w-]+)?\/media\/outbound\//.test(p) ||
        (!FILE_WHITELIST_CHECK(p) && curAgent()?.fileTransport === 'gateway')) {
      const name = p.split('/').pop() || 'Archivo';
      const sessionId = historyPages.get(rk(state.agent, state.current))?.sessionId;
      container.append(window.HubActivity?.chatAttachment?.(name, { agent: state.agent, key: state.current, sessionId, seq: opts.seq }) || name);
    } else if (IMG_EXT.test(p)) {
      const img = document.createElement('img');
      img.className = 'chat-img';
      img.src = fileUrl(p);
      img.loading = 'lazy';
      img.alt = p.split('/').pop();
      container.appendChild(chatImageButton(img));
    } else {
      const a = document.createElement('a');
      a.className = 'file-card';
      a.href = fileUrl(p) + '&dl=1';
      a.title = 'Descargar ' + p.split('/').pop();
      const name = document.createElement('span');
      name.className = 'f-name';
      name.textContent = p.split('/').pop();
      const icon = document.createElement('span');
      icon.className = 'f-icon'; icon.textContent = '📄';
      const dl = document.createElement('span');
      dl.className = 'f-size'; dl.textContent = '↓';   // icono: no se parte en pantallas estrechas
      a.append(icon, name, dl);
      container.appendChild(a);
    }
  }
  window.HubActivity?.enhanceMessages(container.closest('.msg') || container);
}

function FILE_WHITELIST_CHECK(p) {
  if (!supports('files')) return false;
  const r = String(p).replace(/^\/home\/(?:node|[a-zA-Z0-9_-]+)\/\.openclaw(?:-[a-zA-Z0-9_-]+)?\/workspace\//, '');
  return /^(media|uploads|tmp|reports|nas|nas_docs|docs)\//.test(r) && !r.includes('\\') && !r.split('/').includes('..');
}

// ---------------------------------------------------------------------------
// Markdown completo (estilo OpenClaw UI): títulos, listas anidadas, tablas,
// citas, código y separadores. Parser por bloques, tolerante a texto parcial
// (se usa también durante el streaming).
// ---------------------------------------------------------------------------
const FENCE_PH = '\u0000F';   // placeholder de bloques de código protegidos
const CODE_PH = '\u0000C';    // placeholder de código inline protegido

function mdBlocks(text) {
  const root = document.createElement('div');
  root.className = 'md';
  if (!text) return root;

  // 1) Proteger los bloques de código para que el parser no los toque
  const fences = [];
  const src = String(text).replace(/```(\w*)[ \t]*\n?([\s\S]*?)(?:```|$)/g, (m, lang, code) => {
    fences.push({ lang, code: code.replace(/\n$/, '') });
    return FENCE_PH + (fences.length - 1);
  });

  const lines = src.split('\n');
  const isBlank = (l) => !l.trim();
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Bloque de código protegido
    const fm = line.trim().match(new RegExp('^' + FENCE_PH + '(\\d+)$'));
    if (fm) {
      const f = fences[+fm[1]];
      const pre = document.createElement('pre');
      if (f.lang) pre.dataset.lang = f.lang;
      const code = document.createElement('code');
      code.textContent = f.code;
      pre.appendChild(code);
      root.appendChild(pre);
      i++; continue;
    }
    if (isBlank(line)) { i++; continue; }

    // Separador horizontal
    if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      root.appendChild(document.createElement('hr'));
      i++; continue;
    }

    // Título
    const hm = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (hm) {
      const h = document.createElement('h' + Math.min(6, hm[1].length));
      inlineInto(h, hm[2].replace(/\s+#+\s*$/, ''));
      root.appendChild(h);
      i++; continue;
    }

    // Cita (recursiva: admite listas y párrafos dentro)
    if (/^\s{0,3}>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s{0,3}>[ \t]?/, ''));
        i++;
      }
      const bq = document.createElement('blockquote');
      bq.appendChild(mdBlocks(buf.join('\n')));
      root.appendChild(bq);
      continue;
    }

    // Tabla: línea con | seguida de separador |---|
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('-')
      && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1])) {
      const rows = [line];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && !isBlank(lines[i])) { rows.push(lines[i]); i++; }
      root.appendChild(buildTable(rows));
      continue;
    }

    // Lista (viñetas o numerada) con anidación por sangría
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      i = parseList(lines, i, root);
      continue;
    }

    // Párrafo: líneas normales consecutivas
    const buf = [line];
    i++;
    while (i < lines.length && !isBlank(lines[i])
      && !/^\s{0,3}#{1,6}\s/.test(lines[i])
      && !/^\s{0,3}>/.test(lines[i])
      && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])
      && !/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])
      && !lines[i].trim().startsWith(FENCE_PH)) {
      buf.push(lines[i]);
      i++;
    }
    const p = document.createElement('p');
    buf.forEach((l, k) => {
      if (k > 0) p.appendChild(document.createElement('br'));
      inlineInto(p, l);
    });
    root.appendChild(p);
  }
  return root;
}

// Recoge un bloque de lista a partir de `start` y lo añade a root.
// Devuelve el índice de la primera línea que ya no es de la lista.
function parseList(lines, start, root) {
  const itemRe = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const items = [];
  let i = start, baseIndent = null;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      const next = lines[i + 1];
      if (next && (itemRe.test(next) || /^\s{2,}\S/.test(next))) { i++; continue; }
      break;
    }
    const m = line.match(itemRe);
    if (m) {
      const indent = m[1].replace(/\t/g, '  ').length;
      if (baseIndent === null) baseIndent = indent;
      items.push({ indent, ordered: /\d/.test(m[2]), text: m[3], cont: [] });
      i++;
    } else if (/^\s+\S/.test(line) && items.length) {
      items[items.length - 1].cont.push(line.trim());
      i++;
    } else break;
  }
  root.appendChild(buildList(items, baseIndent ?? 0));
  return i;
}

function buildList(items, baseIndent) {
  const firstBase = items.find(x => x.indent === baseIndent);
  const list = document.createElement(firstBase && firstBase.ordered ? 'ol' : 'ul');
  let k = 0;
  while (k < items.length) {
    const it = items[k];
    if (it.indent > baseIndent) { k++; continue; }
    const li = document.createElement('li');
    inlineInto(li, it.text);
    if (it.cont.length) {
      const div = document.createElement('div');
      div.className = 'li-cont';
      inlineInto(div, it.cont.join('\n'));
      li.appendChild(div);
    }
    let childEnd = k + 1;
    while (childEnd < items.length && items[childEnd].indent > baseIndent) childEnd++;
    if (childEnd > k + 1) {
      li.appendChild(buildList(items.slice(k + 1, childEnd), items[k + 1].indent));
      k = childEnd;
    } else k++;
    list.appendChild(li);
  }
  return list;
}

function buildTable(rows) {
  const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  const head = splitRow(rows[0]);
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const trh = document.createElement('tr');
  for (const c of head) { const th = document.createElement('th'); inlineInto(th, c); trh.appendChild(th); }
  thead.appendChild(trh); table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const r of rows.slice(1)) {
    const tr = document.createElement('tr');
    const cells = splitRow(r);
    for (let c = 0; c < head.length; c++) {
      const td = document.createElement('td');
      inlineInto(td, cells[c] || '');
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  return table;
}

// Inline: negrita, cursiva, tachado, código, enlaces y URLs sueltas.
function inlineInto(el, text) {
  const codes = [];
  let s = String(text).replace(/`([^`]+)`/g, (m, c) => { codes.push(c); return CODE_PH + (codes.length - 1) + CODE_PH; });

  const re = /(\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|_[^_\n]+_|~~[^~]+~~|\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s<"')\]]+)/g;
  let last = 0, m;
  const pushText = (t) => { if (t) el.appendChild(document.createTextNode(t)); };
  while ((m = re.exec(s))) {
    pushText(s.slice(last, m.index));
    const t = m[0];
    let mm;
    if ((mm = t.match(/^\*\*([^*]+)\*\*$/) || t.match(/^__([^_]+)__$/))) {
      const b = document.createElement('b'); inlineInto(b, mm[1]); el.appendChild(b);
    } else if ((mm = t.match(/^\*([^*\n]+)\*$/) || t.match(/^_([^_\n]+)_$/))) {
      const em = document.createElement('em'); inlineInto(em, mm[1]); el.appendChild(em);
    } else if ((mm = t.match(/^~~([^~]+)~~$/))) {
      const del = document.createElement('del'); del.textContent = mm[1]; el.appendChild(del);
    } else if ((mm = t.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/))) {
      const a = document.createElement('a');
      inlineInto(a, mm[1]);
      const href = mm[2];
      if (FILE_WHITELIST_CHECK(href)) { a.href = fileUrl(href) + '&dl=1'; }
      else if (/^(?:https?:|mailto:|#)/i.test(href)) { a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      el.appendChild(a);
    } else if (/^https?:\/\//i.test(t)) {
      const a = document.createElement('a');
      a.href = t; a.target = '_blank'; a.rel = 'noopener'; a.textContent = t;
      el.appendChild(a);
    } else {
      pushText(t);
    }
    last = m.index + t.length;
  }
  pushText(s.slice(last));
  restoreCodePh(el, codes);
}

// Restaura los placeholders de código inline (también dentro de hijos).
function restoreCodePh(node, codes) {
  if (!codes.length) return;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const targets = [];
  while (walker.nextNode()) {
    if (walker.currentNode.nodeValue.includes(CODE_PH)) targets.push(walker.currentNode);
  }
  const re = new RegExp(CODE_PH + '(\\d+)' + CODE_PH);
  for (const tn of targets) {
    const parts = tn.nodeValue.split(re);
    const frag = document.createDocumentFragment();
    for (let k = 0; k < parts.length; k++) {
      if (k % 2 === 0) { if (parts[k]) frag.appendChild(document.createTextNode(parts[k])); }
      else { const c = document.createElement('code'); c.textContent = codes[+parts[k]] || ''; frag.appendChild(c); }
    }
    tn.parentNode.replaceChild(frag, tn);
  }
}

// ---------------------------------------------------------------------------
// Bubbles, lightbox, utils
// ---------------------------------------------------------------------------
function mkBubble(role) {
  const el = document.createElement('div');
  el.className = 'msg ' + role;
  const body = document.createElement('div');
  el.appendChild(body);
  // Preserve the first child as the canonical message for copy, speech, and streaming.
  const a=curAgent();
  if(role==='assistant' && window.HubCapabilities?.workInbox && window.HubMarks && a){
    const by=document.createElement('span');by.className='h-by';
    by.style.setProperty('--ink',HubMarks.color(a));by.append(HubMarks.mark(a.id),a.name);
    el.append(by);
  }
  return { el, body };
}

function addMsg(role, text) {
  const el = document.createElement('div');
  el.className = 'msg ' + role;
  el.textContent = text;
  $('messages').appendChild(el);
  scrollBottom();
}

function addRichMsg(role, text, ts) {
  const b = mkBubble(role);
  renderRich(b.body, text, { plain: role === 'user' });
  const meta = document.createElement('div');
  meta.className = 'meta';
  if (ts) meta.textContent = new Date(ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  b.el.appendChild(meta);
  $('messages').appendChild(b.el);
  scrollBottom();
}

// ---------------------------------------------------------------------------
// Preguntas del agente (ask_user) y aceptaciones: lo que el bot pregunta y espera
// ---------------------------------------------------------------------------
const promptsVisible = () => Object.keys(state.questions).length + Object.keys(state.approvals).length;

function onQuestion(m) {
  if (!m.id || !Array.isArray(m.questions) && m.phase !== 'resolved') return;
  const scope = rk(m.agentId, m.id);
  if (JSON.stringify(state.questions[scope]) === JSON.stringify(m)) return;
  if (m.phase === 'resolved' || m.status && m.status !== 'pending') {
    for (const [key, item] of Object.entries(state.questions)) if (item.id === m.id && item.agentId === m.agentId) delete state.questions[key];
    forgetQuestionDraft(m.agentId, m.id);
  } else {
    state.questions[scope] = m;
  }
  renderPrompts();
  renderSessions();   // marcador ❓ en la lista
}

function onQuestionSnapshot(m) {
  if (!Array.isArray(m.ids)) return;
  const ids = new Set(m.ids);
  let changed = false;
  for (const [scope, question] of Object.entries(state.questions)) {
    if (question.agentId === m.agentId && !ids.has(question.id)) {
      delete state.questions[scope];
      forgetQuestionDraft(question.agentId, question.id);
      changed = true;
    }
  }
  if (changed) { renderPrompts(); renderSessions(); }
}

function onApproval(m) {
  const pending = (m.phase === 'pending' || m.status === 'pending');
  if (pending) state.approvals[m.id] = m;
  else delete state.approvals[m.id];
  renderPrompts();
  renderSessions();
}

// El aviso se pinta si es del agente que estás mirando, AUNQUE SEA DE OTRA SESIÓN:
// una pregunta que espera tu clic no puede esconderse porque tengas abierta otra
// (2026-10-01: el agente se quedaba bloqueado en ask_user y el panel parecía
// "trabajando"; el aviso solo se veía en la sesión que lo lanzó).
function forCurrentAgent(m) {
  if (!m.agentId) return true;
  return m.agentId === state.agent;
}

// Enlace a la sesión que origina el aviso, cuando no es la que tienes abierta.
function sessionSrcChip(item) {
  if (!item.sessionKey || item.sessionKey === state.current) return null;
  const s = state.sessions.find(x => x.key === item.sessionKey);
  const src = document.createElement('button');
  src.type = 'button';
  src.className = 'prompt-src';
  src.textContent = 'en: ' + (s ? sessionTitle(s) : 'otra sesión');
  src.title = 'Abrir la sesión que espera respuesta';
  src.addEventListener('click', () => { selectSession(item.sessionKey); });
  return src;
}

const AGENT_NAME = (id) => (state.agents.find(a => a.id === id)?.name) || id || 'agente';

function fmtCountdown(ms) {
  if (!ms) return '';
  const left = Math.round((ms - Date.now()) / 1000);
  if (left <= 0) return 'caducado';
  if (left < 60) return left + ' s';
  return Math.floor(left / 60) + ' min';
}

let pushPromptShown = false;
function renderPushPrompt(explicit = false) {
  if (pushPromptShown || !pushSupported()) return;
  if (Notification.permission !== 'default' && !explicit) return;
  try { if (!explicit && localStorage.getItem('hub.push.dismissed')) return; } catch {}
  pushPromptShown = true;
  const el = document.createElement('div');
  el.className = 'push-prompt compact-push'; el.setAttribute('role', 'region'); el.setAttribute('aria-label', 'Notificaciones de este dispositivo');
  const text = document.createElement('span');
  text.textContent = Notification.permission === 'granted' ? 'Avisos del sistema activados en este dispositivo.'
    : Notification.permission === 'denied' ? 'Notificaciones bloqueadas. Puedes permitirlas desde los ajustes del navegador.' : 'Recibe preguntas y permisos aunque cierres la app.';
  const actions = document.createElement('div');
  actions.className = 'push-actions';
  const yes = document.createElement('button');
  yes.className = 'send'; yes.textContent = 'Activar avisos';
  yes.addEventListener('click', async () => { el.remove(); await askPushPermission(); });
  const no = document.createElement('button');
  no.className = 'skip'; no.textContent = Notification.permission === 'default' ? 'Ahora no' : 'Cerrar';
  no.addEventListener('click', () => { el.remove(); try { localStorage.setItem('hub.push.dismissed', '1'); } catch {} });
  if (Notification.permission === 'default') actions.appendChild(yes);
  actions.appendChild(no); el.append(text, actions);
  // It is an optional sidebar preference, never an agent question that steals
  // the limited chat/prompt viewport or blocks the composer on a small screen.
  document.querySelector('.sidebar-foot')?.before(el);
}

function renderPrompts() {
  const box = $('prompts');
  renderPushPrompt();
  const items = [
    ...Object.values(state.approvals).filter(forCurrentAgent).map(a => ({ kind: 'approval', data: a })),
    ...Object.values(state.questions).filter(forCurrentAgent).map(q => ({ kind: 'question', data: q })),
  ].sort((x, y) => Number(y.data.sessionKey === state.current) - Number(x.data.sessionKey === state.current)
    || (x.data.createdAtMs || 0) - (y.data.createdAtMs || 0));
  const wanted = new Set();
  for (const [index, it] of items.entries()) {
    const key = it.kind + '|' + rk(it.data.agentId, it.data.id);
    wanted.add(key);
    const signature = JSON.stringify([it.data, state.current]);
    let card = [...box.children].find(child => child.dataset.promptKey === key);
    if (!card || card.dataset.signature !== signature) {
      const replacement = it.kind === 'approval' ? approvalCard(it.data) : questionCard(it.data);
      replacement.dataset.promptKey = key;
      replacement.dataset.signature = signature;
      if (card) card.replaceWith(replacement); else box.appendChild(replacement);
      card = replacement;
    }
    card.dataset.currentSession = String(!it.data.sessionKey || it.data.sessionKey === state.current);
    if (box.children[index] !== card) box.insertBefore(card, box.children[index] || null);
    if (it.kind === 'question') card.refreshQuestion?.();
  }
  for (const child of [...box.children]) if (child.dataset.promptKey && !wanted.has(child.dataset.promptKey)) child.remove();
  // Con una pregunta pendiente EN LA SESIÓN ABIERTA, el campo del chat se bloquea: si no hay
  // dos sitios donde escribir y no se sabe cuál responde a la pregunta. Una pregunta de OTRA
  // sesión se muestra con su enlace, pero no bloquea lo que estés escribiendo aquí.
  const hasQuestion = items.some(x => x.kind === 'question' && (!x.data.sessionKey || x.data.sessionKey === state.current));
  document.body.classList.toggle('prompt-open', hasQuestion);
  updateComposerState();
  renderRunStatus();
  renderQuestionAttention();
  if (items.length && state.pinned) scrollBottom();
}

function forgetQuestionDraft(agent, id) {
  const scope = rk(agent, id);
  questionDrafts.delete(scope);
  try { sessionStorage.removeItem(userStorageKey('hub.question-draft.' + scope)); } catch {}
}

function questionCard(q) {
  const scope = rk(q.agentId, q.id);
  const sensitive = q.questions.some(question => question.isSecret);
  let draft = questionDrafts.get(scope);
  if (!draft) {
    if (!sensitive) {
      try { draft = JSON.parse(sessionStorage.getItem(userStorageKey('hub.question-draft.' + scope)) || 'null'); } catch {}
    }
    draft = { picked: draft?.picked || {}, free: draft?.free || {} };
    questionDrafts.set(scope, draft);
  }
  const persist = () => {
    try {
      if (sensitive) sessionStorage.removeItem(userStorageKey('hub.question-draft.' + scope));
      else sessionStorage.setItem(userStorageKey('hub.question-draft.' + scope), JSON.stringify({ picked: draft.picked, free: draft.free }));
    } catch {}
  };
  const complete = () => {
    for (const [key, item] of Object.entries(state.questions)) if (item.agentId === q.agentId && item.id === q.id) delete state.questions[key];
    forgetQuestionDraft(q.agentId, q.id);
    renderPrompts(); renderSessions(); renderAgents();
  };
  return window.HubQuestions.create({
    request: { ...q, blocking: true }, draft, agentName: AGENT_NAME(q.agentId),
    sourceChip: sessionSrcChip(q), persist, countdown: fmtCountdown,
    settled: renderPrompts,
    submit: async answers => { await postQuestion('/api/question', { agent: q.agentId, id: q.id, answers }); complete(); },
    skip: async () => { await postQuestion('/api/question', { agent: q.agentId, id: q.id, cancel: true }); complete(); },
  });
}

async function postQuestion(endpoint, body) {
  let response;
  try {
    response = await hubFetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    });
  } catch (failure) {
    throw new Error(failure.name === 'TimeoutError' ? 'No llegó la confirmación. Tu respuesta sigue aquí para reintentar.' : 'Sin conexión. Tu respuesta sigue aquí para reintentar.');
  }
  let result;
  try { result = await response.json(); } catch { throw new Error('El servidor no confirmó la respuesta. Puedes reintentar.'); }
  if (!result || typeof result !== 'object') throw new Error('El servidor no confirmó la respuesta. Puedes reintentar.');
  if (!response.ok || result.error || result.ok !== true) throw new Error(result.error || 'El servidor no confirmó la respuesta. Puedes reintentar.');
  return result;
}

function asyncQuestionScope(agent, key, itemId, sourceSessionId) {
  return JSON.stringify([agent, key, sourceSessionId || null, itemId]);
}

// Optional Codex questions have no native cancellation RPC. A local dismissal
// must never masquerade as an answer, steer the agent or change another device.
function asyncDismissalKey() {
  return 'hub.async-dismissed.v1.' + JSON.stringify(state.user);
}

function readAsyncDismissals() {
  try {
    const saved = JSON.parse(localStorage.getItem(asyncDismissalKey()) || '[]');
    return new Set(Array.isArray(saved) ? saved.filter(scope => typeof scope === 'string' && scope.length <= 4096).slice(-300) : []);
  } catch { return new Set(); }
}

function setAsyncQuestionDismissed(question, dismissed) {
  const scopes = readAsyncDismissals();
  scopes.delete(question.scope);
  if (dismissed) scopes.add(question.scope);
  try { localStorage.setItem(asyncDismissalKey(), JSON.stringify([...scopes].slice(-300))); }
  catch { throw new Error('No se pudo guardar el cambio en este navegador. La pregunta conserva su estado anterior.'); }
  question.dismissed = dismissed;
  const saved = state.asyncQuestions[question.scope];
  if (saved) saved.dismissed = dismissed;
  renderQuestionAttention();
}

window.addEventListener('storage', event => {
  if (!state.user || event.storageArea !== localStorage || event.key !== null && event.key !== asyncDismissalKey()) return;
  const scopes = readAsyncDismissals();
  for (const question of Object.values(state.asyncQuestions)) {
    const dismissed = scopes.has(question.scope);
    if (question.dismissed === dismissed) continue;
    question.dismissed = dismissed;
    paintAsyncQuestion(question);
  }
  renderQuestionAttention();
});

function reconcileAsyncTranscript(agentId, sessionKey, sourceSessionId) {
  if (!agentId || !sessionKey || !sourceSessionId) return;
  const scope = rk(agentId, sessionKey);
  if (asyncTranscriptIds.has(scope) && asyncTranscriptIds.get(scope) !== sourceSessionId) bumpAsyncQuestionEpoch(scope);
  asyncQuestionInvalidations.delete(scope);
  asyncTranscriptIds.delete(scope); asyncTranscriptIds.set(scope, sourceSessionId);
  while (asyncTranscriptIds.size > 80) asyncTranscriptIds.delete(asyncTranscriptIds.keys().next().value);
  for (const question of Object.values(state.asyncQuestions)) {
    if (question.agentId !== agentId || question.sessionKey !== sessionKey || !question.sourceSessionId || question.sourceSessionId === sourceSessionId) continue;
    question.answerable = false;
    if (agentId === state.agent && sessionKey === state.current) paintAsyncQuestion(question);
  }
}

function syncAsyncHistory(agentId, sessionKey, result, preserveScroll = false) {
  const box = $('messages'), scrollTop = box.scrollTop, pinned = state.pinned;
  reconcileAsyncTranscript(agentId, sessionKey, result.sessionId);
  // Known questions can precede this history page. The optional snapshot carries
  // their positive native evidence; absence is never proof of an answer.
  const projections = [...(result.messages || []).map(message => message.asyncQuestion),
    ...(Array.isArray(result.asyncQuestions) ? result.asyncQuestions : [])];
  for (const projection of projections) {
    if (!projection || projection.sourceSessionId && result.sessionId && projection.sourceSessionId !== result.sessionId) continue;
    const question = rememberAsyncQuestion(agentId, sessionKey, projection);
    if (question) paintAsyncQuestion(question);
  }
  renderQuestionAttention();
  if (preserveScroll) { box.scrollTop = scrollTop; state.pinned = pinned; }
}

function bumpAsyncQuestionEpoch(scope) {
  asyncQuestionEpochs.set(scope, (asyncQuestionEpochs.get(scope) || 0) + 1);
}

function hasKnownPendingAsyncQuestions(agentId, sessionKey) {
  return Object.values(state.asyncQuestions).some(question => question.agentId === agentId && question.sessionKey === sessionKey && !question.answered && question.answerable !== false);
}

function refreshKnownAsyncQuestions() {
  const scopes = new Map();
  for (const question of Object.values(state.asyncQuestions)) {
    if (!question.answered && question.answerable !== false) scopes.set(rk(question.agentId, question.sessionKey), question);
  }
  for (const question of scopes.values()) refreshAsyncQuestionScope(question.agentId, question.sessionKey);
}

function refreshAsyncQuestionScope(agentId, sessionKey, force = false) {
  const socket = state.ws, user = state.user, scope = rk(agentId, sessionKey);
  if (!user || !agentId || !sessionKey || socket?.readyState !== WebSocket.OPEN) return;
  const running = asyncQuestionRefreshReads.get(scope);
  if (!force && running?.socket === socket && running.user === user) return;
  asyncQuestionRefreshQueue.set(scope, { agentId, sessionKey, socket, user });
  drainAsyncQuestionRefreshes();
}

function drainAsyncQuestionRefreshes() {
  // One first-page read per known conversation, coalesced and at most two in
  // flight. This never changes navigation, the composer or the loaded history.
  while (asyncQuestionRefreshReads.size < 2) {
    const next = [...asyncQuestionRefreshQueue].find(([scope]) => !asyncQuestionRefreshReads.has(scope));
    if (!next) return;
    const [scope, job] = next;
    asyncQuestionRefreshQueue.delete(scope);
    if (state.user !== job.user || state.ws !== job.socket || job.socket.readyState !== WebSocket.OPEN) continue;
    const epoch = asyncQuestionEpochs.get(scope), historyVersion = historyReadVersions.get(scope);
    const expected = asyncTranscriptIds.get(scope);
    const operation = (async () => {
      try {
        const query = new URLSearchParams({ agent: job.agentId, key: job.sessionKey, includeQuestions: '1' });
        const response = await hubFetch('/api/history-page?' + query, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
        const result = await response.json();
        if (!response.ok || result?.error || !result?.sessionId || !Array.isArray(result.messages)
            || state.user !== job.user || state.ws !== job.socket || job.socket.readyState !== WebSocket.OPEN
            || asyncQuestionEpochs.get(scope) !== epoch || historyReadVersions.get(scope) !== historyVersion
            || asyncTranscriptIds.get(scope) !== expected) return;
        syncAsyncHistory(job.agentId, job.sessionKey, result, true);
      } catch { /* Missing confirmation preserves the last known state and drafts. */ }
    })();
    asyncQuestionRefreshReads.set(scope, { ...job, operation });
    operation.finally(() => {
      if (asyncQuestionRefreshReads.get(scope)?.operation === operation) asyncQuestionRefreshReads.delete(scope);
      drainAsyncQuestionRefreshes();
    });
  }
}

function invalidateAsyncSessionQuestions(message) {
  if (!message.agentId || !message.sessionKey || !['reset', 'new', 'delete'].includes(message.reason)) return;
  const known = Object.values(state.asyncQuestions).filter(question => question.agentId === message.agentId && question.sessionKey === message.sessionKey && !question.answered);
  if (!known.length) return;
  const scope = rk(message.agentId, message.sessionKey);
  bumpAsyncQuestionEpoch(scope);
  asyncQuestionInvalidations.add(scope);
  const box = $('messages'), scrollTop = box.scrollTop, pinned = state.pinned;
  for (const question of known) {
    if (message.reason !== 'delete' && message.sessionId && question.sourceSessionId === message.sessionId) continue;
    question.answerable = false;
    paintAsyncQuestion(question);
  }
  renderQuestionAttention();
  box.scrollTop = scrollTop; state.pinned = pinned;
  if (message.reason !== 'delete') refreshAsyncQuestionScope(message.agentId, message.sessionKey, true);
}

async function confirmAsyncQuestionTranscript(agentId, sessionKey, candidate) {
  const scope = rk(agentId, sessionKey);
  const candidateKey = JSON.stringify([candidate.sourceSessionId, candidate.itemId]);
  const existing = asyncHistoryReads.get(scope);
  if (existing) { existing.candidates.set(candidateKey, candidate); return; }
  const expected = asyncTranscriptIds.get(scope);
  const epoch = asyncQuestionEpochs.get(scope), user = state.user, socket = state.ws;
  const operation = fetchHistoryPage(agentId, sessionKey, { includeQuestions: 1 });
  const read = { operation, candidates: new Map([[candidateKey, candidate]]) };
  asyncHistoryReads.set(scope, read);
  try {
    const result = await operation;
    if (!result?.sessionId || !Array.isArray(result.messages) || asyncTranscriptIds.get(scope) !== expected
        || asyncQuestionEpochs.get(scope) !== epoch || state.user !== user || state.ws !== socket) return;
    syncAsyncHistory(agentId, sessionKey, result);
    for (const pending of read.candidates.values()) {
      if (pending.sourceSessionId !== result.sessionId) continue;
      const question = rememberAsyncQuestion(agentId, sessionKey, pending);
      if (question) paintAsyncQuestion(question);
    }
    renderQuestionAttention();
  } finally { if (asyncHistoryReads.get(scope) === read) asyncHistoryReads.delete(scope); }
}

function getAsyncQuestionDraft(scope) {
  if (!asyncQuestionDrafts.has(scope)) {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(userStorageKey('hub.async-question.' + scope)) || 'null'); } catch {}
    asyncQuestionDrafts.set(scope, { picked: saved?.picked || {}, free: saved?.free || {}, answered: !!saved?.answered, answerSummary: saved?.answerSummary });
  }
  return asyncQuestionDrafts.get(scope);
}

function persistAsyncQuestion(scope) {
  const draft = asyncQuestionDrafts.get(scope);
  if (!draft) return;
  try { sessionStorage.setItem(userStorageKey('hub.async-question.' + scope), JSON.stringify({ picked: draft.picked, free: draft.free, answered: !!draft.answered, answerSummary: draft.answerSummary })); } catch {}
}

function rememberAsyncQuestion(agentId, sessionKey, asyncQuestion) {
  if (!agentId || !sessionKey || !asyncQuestion?.itemId || !Array.isArray(asyncQuestion.questions) || !asyncQuestion.questions.length) return null;
  const scope = asyncQuestionScope(agentId, sessionKey, asyncQuestion.itemId, asyncQuestion.sourceSessionId);
  const draft = getAsyncQuestionDraft(scope);
  const previous = state.asyncQuestions[scope];
  const sessionScope = rk(agentId, sessionKey), expected = asyncTranscriptIds.get(sessionScope);
  const obsolete = asyncQuestion.sourceSessionId && expected && asyncQuestion.sourceSessionId !== expected;
  const question = { ...previous, ...asyncQuestion, agentId, sessionKey, scope,
    dismissed: readAsyncDismissals().has(scope),
    answerable: asyncQuestion.answerable === true && (obsolete || asyncQuestionInvalidations.has(sessionScope)) ? false : asyncQuestion.answerable ?? previous?.answerable,
    answered: !!asyncQuestion.answered || !!previous?.answered || !!draft.answered };
  if (question.answered) { draft.answered = true; persistAsyncQuestion(scope); }
  state.asyncQuestions[scope] = question;
  return question;
}

function asyncQuestionCard(question) {
  const draft = getAsyncQuestionDraft(question.scope);
  const fields = question.questions.map((field, index) => ({
    id: String(index), question: field.title, options: (field.options || []).map(label => ({ label, reply: label })), isOther: true,
  }));
  const card = window.HubQuestions.create({
    request: { ...question, questions: fields, blocking: false }, draft,
    agentName: AGENT_NAME(question.agentId), persist: () => persistAsyncQuestion(question.scope),
    settled: () => {
      const saved = state.asyncQuestions[question.scope];
      if (saved) paintAsyncQuestion(saved);
      if (draft.dismissFocus) {
        delete draft.dismissFocus;
        const replacement = [...$('messages').querySelectorAll('[data-async-scope]')].find(node => node.dataset.asyncScope === question.scope);
        replacement?.querySelector(saved?.dismissed ? '.question-restore' : '.prompt-other, .prompt-opt')?.focus({ preventScroll: true });
      }
      setTimeout(flushDeferredFinalHistory, 0);
    },
    skip: () => { setAsyncQuestionDismissed(question, true); draft.dismissFocus = true; },
    restore: () => { setAsyncQuestionDismissed(question, false); draft.dismissFocus = true; },
    submit: async answersById => {
      const answers = fields.map(field => (answersById[field.id] || []).join('\n'));
      const result = await postQuestion('/api/async-question', { agent: question.agentId, key: question.sessionKey, itemId: question.itemId, sourceSessionId: question.sourceSessionId, answers });
      if (result.itemId !== question.itemId || result.sourceSessionId !== question.sourceSessionId) throw new Error('La confirmación no corresponde a esta pregunta. Tu respuesta se conserva.');
      const confirmedAnswers = result.alreadyAnswered ? undefined : answers;
      draft.answered = true; draft.answerSummary = confirmedAnswers;
      persistAsyncQuestion(question.scope);
      const saved = state.asyncQuestions[question.scope];
      if (saved) { saved.answered = true; saved.answers = confirmedAnswers; }
      paintAsyncQuestion(saved || { ...question, answered: true, answers: confirmedAnswers });
      renderQuestionAttention();
      if (question.agentId === state.agent) loadSessions();
    },
  });
  card.dataset.asyncItem = question.itemId;
  card.dataset.asyncScope = question.scope;
  card.dataset.asyncSignature = JSON.stringify([question.questions, question.answered || draft.answered, question.dismissed, question.answerable, question.answers, draft.answerSummary]);
  return card;
}

function paintAsyncQuestion(question) {
  if (question.agentId !== state.agent || question.sessionKey !== state.current) return;
  const box = $('messages');
  const existing = [...box.querySelectorAll('[data-async-scope]')].find(card => card.dataset.asyncScope === question.scope);
  if (!existing && question.answerable === false) return;
  const page = historyPages.get(rk(question.agentId, question.sessionKey));
  if (!existing && page?.focused && question.sourceSessionId !== page.sessionId) return;
  const replacement = asyncQuestionCard(question);
  if (existing?.dataset.asyncSignature === replacement.dataset.asyncSignature) { existing.refreshQuestion?.(); return; }
  if (existing) existing.replaceWith(replacement);
  else {
    const owner = question.sourceMessageId && [...box.querySelectorAll('[data-history-id]')].find(item => item.dataset.historyId === question.sourceMessageId);
    (owner?.querySelector('.md') || owner || box).appendChild(replacement);
  }
  if (state.pinned) scrollBottom();
}

function onAsyncQuestion(message) {
  const expected = asyncTranscriptIds.get(rk(message.agentId, message.sessionKey));
  if (message.asyncQuestion?.answerable === true && (asyncQuestionInvalidations.has(rk(message.agentId, message.sessionKey)) || expected && message.asyncQuestion.sourceSessionId !== expected)) {
    // HTTP-confirmed transcript identity outranks a delayed WebSocket frame.
    // A genuinely new transcript is admitted only after a fresh native read.
    confirmAsyncQuestionTranscript(message.agentId, message.sessionKey, message.asyncQuestion);
    return;
  }
  const question = rememberAsyncQuestion(message.agentId, message.sessionKey, message.asyncQuestion);
  if (!question) return;
  paintAsyncQuestion(question);
  renderQuestionAttention();
}

function renderKnownAsyncQuestions(box) {
  const page = historyPages.get(rk(state.agent, state.current));
  for (const question of Object.values(state.asyncQuestions)) {
    if (question.agentId !== state.agent || question.sessionKey !== state.current || question.answered || question.answerable === false) continue;
    if (page?.focused && question.sourceSessionId !== page.sessionId) continue;
    if (![...box.querySelectorAll('[data-async-scope]')].some(card => card.dataset.asyncScope === question.scope)) box.appendChild(asyncQuestionCard(question));
  }
}

function questionAttentionItems() {
  return [
    ...Object.values(state.questions).map(question => ({ ...question, kind: 'question' })),
    ...Object.values(state.approvals).map(approval => ({ ...approval, kind: 'approval' })),
    ...Object.values(state.asyncQuestions).filter(question => !question.answered && !question.dismissed && question.answerable !== false).map(question => ({ ...question, kind: 'async' })),
  ].sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
}

let lastQuestionAnnouncement = '', workPendingCount = 0;
function renderQuestionAttention() {
  const items = questionAttentionItems();
  const button = $('btn-pending-questions');
  if (!button) return;
  const work = window.HubWorkInbox?.enabled() === true;
  workPendingCount = work ? items.length : 0;
  setWorkHeader(work);
  button.classList.toggle('hidden', !work && !items.length);
  button.toggleAttribute('data-work', Boolean(work));
  const label=button.querySelector('.pending-questions-label');
  button.querySelector('.pending-question-icon').toggleAttribute('hidden',work);
  button.querySelector('.work-header-icon').toggleAttribute('hidden',!work);
  button.querySelector('.work-header-name').toggleAttribute('hidden',!work);
  if(work)label.textContent=items.length>99?'99+':items.length?String(items.length):'';
  else label.innerHTML = String(items.length) + '<span class="pending-questions-word"> ' + (items.length === 1 ? 'pendiente' : 'pendientes') + '</span>';
  const pendingLabel = items.length === 1 ? '1 pregunta o permiso pendiente.' : items.length + ' preguntas o permisos pendientes.';
  button.setAttribute('aria-label', work?'Mi trabajo':pendingLabel + (items.length === 1 ? ' Abrir la solicitud.' : ' Ver pendientes.'));
  if(work){button.setAttribute('aria-haspopup','dialog');button.setAttribute('aria-controls','work-inbox');}
  else{button.removeAttribute('aria-haspopup');button.removeAttribute('aria-controls');}
  if(work&&items.length)button.setAttribute('aria-description',pendingLabel);else button.removeAttribute('aria-description');
  button.title = work ? (items.length?'Mi trabajo · '+pendingLabel:'Mi trabajo') : pendingLabel;
  syncChatActions();
  window.HubWorkInbox?.questions(items);
  for (const chip of document.querySelectorAll('.agent-chip[data-agent-id]')) {
    const count = items.filter(item => item.agentId === chip.dataset.agentId).length;
    let badge = chip.querySelector('.a-pending');
    if (!count) { badge?.remove(); continue; }
    if (!badge) { badge = document.createElement('span'); badge.className = 'a-pending'; chip.appendChild(badge); }
    badge.textContent = String(count); badge.setAttribute('aria-label', count + (count === 1 ? ' pendiente' : ' pendientes'));
  }
  const announcement = items.length ? pendingLabel : '';
  if (announcement !== lastQuestionAnnouncement) {
    $('question-announcement').textContent = announcement || 'No quedan preguntas pendientes.';
    lastQuestionAnnouncement = announcement;
  }
  if ($('question-inbox')?.open) renderQuestionInbox(items);
}

function pendingItemKey(item) {
  return item.kind + '|' + (item.scope || rk(item.agentId, item.id));
}

function renderQuestionInbox(items = questionAttentionItems()) {
  const dialog = $('question-inbox'), list = $('question-inbox-list');
  if (!dialog || !list) return;
  if (!items.length) { dialog.close(); return; }
  const signature = JSON.stringify(items.map(item => [pendingItemKey(item), item.questions, item.presentation, item.agentId === state.agent && item.sessionKey === state.current]));
  if (list.dataset.signature === signature) return;
  const focusedKey = document.activeElement?.closest('[data-pending-key]')?.dataset.pendingKey;
  list.replaceChildren();
  for (const item of items) {
    const row = document.createElement('div'); row.setAttribute('role', 'listitem');
    const button = document.createElement('button'); button.type = 'button'; button.className = 'question-inbox-item'; button.dataset.pendingKey = pendingItemKey(item);
    const meta = document.createElement('span'); meta.className = 'question-inbox-meta';
    const name = document.createElement('span'); name.textContent = AGENT_NAME(item.agentId);
    const kind = document.createElement('span'); kind.className = 'question-inbox-kind'; kind.textContent = item.kind === 'async' ? 'Opcional' : item.kind === 'approval' ? 'Permiso' : 'Tu decisión';
    meta.append(name, kind);
    const title = document.createElement('span'); title.className = 'question-inbox-question';
    title.textContent = item.questions?.[0]?.question || item.questions?.[0]?.title || item.presentation?.commandText || 'Permiso solicitado por el agente';
    button.append(meta, title);
    const session = item.agentId === state.agent && state.sessions.find(session => session.key === item.sessionKey);
    const context = document.createElement('span'); context.className = 'question-inbox-context';
    context.textContent = item.agentId === state.agent && item.sessionKey === state.current ? 'En esta conversación' : session ? sessionTitle(session) : 'Abrir conversación';
    button.appendChild(context);
    button.addEventListener('click', () => { dialog.close(); openPendingQuestion(item).catch(() => toast('No se pudo abrir la conversación. La solicitud sigue pendiente.')); });
    row.appendChild(button); list.appendChild(row);
  }
  list.dataset.signature = signature;
  if (focusedKey) [...list.querySelectorAll('button')].find(button => button.dataset.pendingKey === focusedKey)?.focus({ preventScroll: true });
}

async function openPendingQuestion(item) {
  // Resolve again: a different client may have answered while the inbox was open.
  item = questionAttentionItems().find(candidate => pendingItemKey(candidate) === pendingItemKey(item));
  if (!item) return;
  if (item.agentId !== state.agent) await selectAgent(item.agentId, item.sessionKey || null);
  else if (item.sessionKey && (item.sessionKey !== state.current || (item.kind === 'async' && historyPages.get(rk(state.agent, state.current))?.focused))) await selectSession(item.sessionKey);
  if (isMobile()) closeNav();
  if (item.kind === 'async') renderKnownAsyncQuestions($('messages'));
  const card = item.kind === 'async'
    ? [...$('messages').querySelectorAll('[data-async-scope]')].find(node => node.dataset.asyncScope === item.scope)
    : [...$('prompts').children].find(node => node.dataset.promptKey === item.kind + '|' + rk(item.agentId, item.id));
  if (card) {
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }
}

$('btn-pending-questions')?.addEventListener('click', () => {
  if(window.HubWorkInbox?.enabled()){closeChatActions(true);window.HubWorkInbox.open($('hub-chat-more'));return;}
  const items = questionAttentionItems();
  if (items.length === 1) { openPendingQuestion(items[0]).catch(() => toast('No se pudo abrir la conversación. La solicitud sigue pendiente.')); return; }
  if (!items.length) return;
  renderQuestionInbox(items);
  $('question-inbox').showModal();
});
async function readWorkSelection(item, signal) {
  const q=new URLSearchParams({agent:item.agent,key:item.key,sessionId:item.sessionId});
  const r=await fetch((item.file?'/api/artifacts':'/api/work-inbox/session')+'?'+q,{signal,cache:'no-store'});
  const gone='Ese archivo o conversación ya no está disponible. Vuelve a la lista y actualízala.';
  if(!r.ok)throw Object.assign(Error(r.status===401?'Tu sesión ha caducado. Vuelve a iniciar sesión.':gone),{status:r.status});
  const listing=await r.json();
  const file=item.file&&Array.isArray(listing.artifacts)&&listing.artifacts.find(f=>f.id===item.file.id&&f.downloadSupported===true);
  if(listing.sessionId!==item.sessionId||item.file&&!file)throw Object.assign(Error(gone),{status:listing.partial?503:409});
  return {listing,file};
}
function workPreviewKind(file) {
  return window.HubActivity?.attachmentFormat(file)||/[.](pdf|xlsx|docx)$/iu.exec(file?.fileName||file?.title||'')?.[1].toLowerCase()||null;
}
async function readWorkPreview(item, signal) {
  const owner=state.user, navigation=chatNavigationVersion;
  const valid=()=>owner===state.user&&navigation===chatNavigationVersion;
  const readSignal=AbortSignal.any([signal,AbortSignal.timeout(14000)]);
  const {file}=await readWorkSelection(item,readSignal);
  readSignal.throwIfAborted();
  if(!valid())throw new DOMException('Navigation changed','AbortError');
  const link=item.canDownload?'/api/artifact-download?'+new URLSearchParams({agent:item.agent,key:item.key,sessionId:item.sessionId,id:file.id}):null;
  return {file,link,kind:workPreviewKind(file),name:item.file.title,valid};
}
async function openWorkItem(item, signal) {
  const owner=state.user, navigation=chatNavigationVersion;
  const valid=()=>!signal.aborted&&owner===state.user;
  const {listing}=await readWorkSelection(item,signal);
  if(!valid()||navigation!==chatNavigationVersion)throw new DOMException('Navigation changed','AbortError');
  if(state.agent!==item.agent)await selectAgent(item.agent,item.key,{title:item.title,valid});
  else if(state.current!==item.key||historyPages.get(rk(item.agent,item.key))?.sessionId!==item.sessionId)await selectSession(item.key,{label:item.title});
  if(!valid()||state.agent!==item.agent||state.current!==item.key)throw new DOMException('Navigation changed','AbortError');
  if(historyPages.get(rk(item.agent,item.key))?.sessionId!==item.sessionId)throw Error('La conversación ha cambiado. Actualiza la bandeja.');
  closeNav();
  if(item.delegate)return ()=>{
    const input=$('input');
    if(owner!==state.user||item.agent!==state.agent||item.key!==state.current)return;
    if(input.value || state.attachments?.length){toast('Se ha conservado tu borrador. No se ha enviado nada.');return;}
    input.value='Revisa el recordatorio «'+item.title+'» y encárgate de lo que puedas dentro de tus permisos. Dime si necesitas que decida algo.';
    input.dispatchEvent(new Event('input',{bubbles:true}));input.focus({preventScroll:true});
  };
  if(item.file)return ()=>{if(owner===state.user&&state.agent===item.agent&&state.current===item.key&&historyPages.get(rk(item.agent,item.key))?.sessionId===item.sessionId)window.HubActivity?.revealArtifact(item.file.id,item.sessionId,listing);};
  return ()=>{const title=$('chat-title');title.tabIndex=-1;title.focus({preventScroll:true});};
}
let workInboxAssets=null;
let agendaAssets=null;
async function enableWorkInbox(owner,agendaEnabled=false){
  if(window.HubCapabilities?.workInbox!==true)return;
  if(!workInboxAssets){
    const sheet=document.createElement('link');sheet.rel='stylesheet';sheet.href='/work-inbox.css?v=9';
    const script=document.createElement('script');script.src='/work-inbox.js?v=12';
    const load=element=>new Promise((resolve,reject)=>{element.onload=resolve;element.onerror=reject;document.head.append(element);});
    workInboxAssets=Promise.all([load(sheet),load(script)]).catch(()=>{sheet.remove();script.remove();workInboxAssets=null;return false;});
  }
  if(!await workInboxAssets||owner!==state.user||$('app').classList.contains('hidden'))return;
  window.HubWorkInbox?.init({name:AGENT_NAME,agents:()=>state.agents,hasChat:()=>Boolean(state.agent&&state.current),questions:questionAttentionItems,openQuestion:openPendingQuestion,openItem:openWorkItem,
    readPreview:readWorkPreview,renderPreview:(target,parts,signal)=>window.HubActivity.renderWorkArtifact(target,parts,signal),
    previewKind:workPreviewKind,pendingKey:pendingItemKey,toast});
  window.HubWorkInbox?.setAccount(owner);renderQuestionAttention();
  if(agendaEnabled){
    agendaAssets??=Promise.all(['agenda-view.css','agenda.css','agenda-view.js','agenda.js'].map(file=>new Promise((resolve,reject)=>{
      const css=file.endsWith('.css'),el=document.createElement(css?'link':'script');
      if(css)el.rel='stylesheet';el[css?'href':'src']='/'+file+'?v=4';el.onload=resolve;el.onerror=reject;document.head.append(el);
    }))).then(()=>true).catch(()=>{agendaAssets=null;return false;});
    const ready=await agendaAssets;
    if(owner!==state.user||$('app').classList.contains('hidden'))return;
    if(!ready){toast('No se pudo cargar Recordatorios. Recarga el HUB.');return;}
    window.HubWorkInbox?.startAgenda(owner,(mode,signal)=>agendaDevice(mode,owner,signal));
    const bell=$('btn-push-settings');
    if(bell){
      bell.classList.remove('hidden');bell.title='Ajustes de avisos y recordatorios';bell.setAttribute('aria-label',bell.title);
    }
  }
}
$('question-inbox-close')?.addEventListener('click', () => $('question-inbox').close());
$('question-inbox')?.addEventListener('click', event => {
  if (event.target !== event.currentTarget) return;
  const rect = event.currentTarget.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) event.currentTarget.close();
});

function approvalCard(a) {
  const el = document.createElement('div');
  el.className = 'prompt approval';
  const head = document.createElement('div');
  head.className = 'prompt-head';
  head.innerHTML = `<span class="who">🔐 ${esc(AGENT_NAME(a.agentId))} pide permiso para ${esc(a.kind === 'exec' ? 'ejecutar un comando' : 'una acción')}</span>`
    + (a.expiresAtMs ? `<span class="clock" data-exp="${a.expiresAtMs}">Tiempo: ${fmtCountdown(a.expiresAtMs)}</span>` : '');
  const aSrc = sessionSrcChip(a);
  if (aSrc) head.insertBefore(aSrc, head.querySelector('.clock'));
  el.appendChild(head);

  const q = document.createElement('div');
  q.className = 'prompt-q';
  q.textContent = a.title || (a.kind === 'exec' ? 'El agente quiere ejecutar un comando' : 'El agente quiere hacer una acción');
  el.appendChild(q);
  if (a.detail && a.detail !== a.title) {
    const d = document.createElement('div');
    d.className = 'prompt-detail';
    d.textContent = a.detail;
    el.appendChild(d);
  }

  const actions = document.createElement('div');
  actions.className = 'prompt-actions';
  const mk = (label, decision, cls) => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', async () => {
      actions.querySelectorAll('button').forEach(x => x.disabled = true);
      const r = await hubFetch('/api/approval', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: a.agentId, id: a.id, kind: a.kind || 'exec', decision }),
      }).then(r => r.json()).catch(() => ({ error: 'sin conexión' }));
      if (r.error) { toast('No se pudo responder: ' + r.error); actions.querySelectorAll('button').forEach(x => x.disabled = false); return; }
      toast(decision === 'deny' ? 'Denegado' : 'Permitido');
      delete state.approvals[a.id];
      renderPrompts();
    });
    return b;
  };
  const allowed = a.allowed || ['allow-once', 'allow-always', 'deny'];
  if (allowed.includes('allow-once')) actions.appendChild(mk('✔ Permitir una vez', 'allow-once', 'allow'));
  // El alcance se dice: un permiso permanente sin extensión declarada es una trampa
  if (allowed.includes('allow-always')) {
    const b = mk('Permitir siempre (este comando)', 'allow-always', 'allow ghost');
    b.title = 'Queda autorizado este comando para este agente, sin volver a preguntar';
    actions.appendChild(b);
  }
  if (allowed.includes('deny')) {
    const b = mk('✕ Denegar', 'deny', 'deny');
    b.title = 'No se ejecuta';
    actions.appendChild(b);
  }
  el.appendChild(actions);
  const tip = document.createElement('div');
  tip.className = 'prompt-hint';
  tip.textContent = 'Si no decides nada, no se ejecuta (caduca en ' + (a.expiresAtMs ? fmtCountdown(a.expiresAtMs) : 'un rato') + ').';
  el.appendChild(tip);
  return el;
}

// El contador se refresca solo, SIN repintar la tarjeta: repintarla borraría lo
// que estés escribiendo en "Otra respuesta".
setInterval(() => {
  for (const el of document.querySelectorAll('.prompt .clock')) {
    const exp = Number(el.dataset.exp || 0);
    if (exp) el.textContent = 'Tiempo: ' + fmtCountdown(exp);
  }
}, 1000);

// ---------------------------------------------------------------------------
// Copiar / seleccionar texto de una burbuja (long-press en táctil)
// ---------------------------------------------------------------------------
// En táctil la selección nativa está desactivada en las burbujas (se seleccionaba
// lo que pillara, cabecera incluida). El long-press abre un menú: copiar el
// mensaje entero de una vez, o entrar en modo selección y ajustar los tiradores.
const MENU = { el: null, timer: null, x: 0, y: 0 };

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 1800);
}

function closeMsgMenu() {
  if (MENU.el) MENU.el.classList.remove('menu-target');
  MENU.el = null;
  $('msg-menu').classList.add('hidden');
  $('scrim-menu').classList.add('hidden');
  flushDeferredFinalHistory();
}

// Texto plano de una burbuja: el cuerpo, sin hora ni adornos de streaming.
function msgText(el) {
  const body = el.querySelector(':scope > div:not(.meta)') || el;
  const content = body.cloneNode(true);
  content.querySelectorAll('.ha-block-actions').forEach(node => node.remove());
  content.querySelectorAll('br').forEach(node => node.replaceWith(document.createTextNode('\n')));
  content.querySelectorAll('td,th').forEach(node => node.append('\t'));
  content.querySelectorAll('p,pre,li,blockquote,tr,h1,h2,h3,h4,h5,h6').forEach(node => node.append('\n'));
  const t = content.textContent || '';
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
  } catch {
    // Fallback para contextos sin API de portapapeles
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast(okMsg); } catch { toast('No se pudo copiar'); }
    ta.remove();
  }
}

function convertibleResponse(el){
  return !!(el?.matches('.msg.assistant:not(.streaming):not(.thinking)') && $('messages').contains(el) && el!==state.streamBubble?.el);
}
function responseForDocument(el){
  const body=el.firstElementChild;if(!body)return '';
  const copy=body.cloneNode(true);
  copy.querySelectorAll('.ha-block-actions,.async-question,.voice-player,button,audio,video').forEach(n=>n.remove());
  copy.querySelectorAll('br').forEach(n=>n.replaceWith(document.createTextNode('\n')));
  copy.querySelectorAll('td,th').forEach(n=>n.append('\t'));
  copy.querySelectorAll('h1,h2,h3,h4,h5,h6,p,pre,blockquote').forEach(n=>n.append('\n\n'));
  copy.querySelectorAll('li,tr').forEach(n=>n.append('\n'));
  return (copy.textContent||'').trim();
}
async function copyResponseToDocument(el,fragment,onReady){
  if(!documentsContext().enabled||!convertibleResponse(el))return false;
  try {
    if(!fragment && el.dataset.documentPartial==='true')throw Error('Esta respuesta se muestra recortada. Pasa solo el fragmento que quieras conservar.');
    const text=fragment||responseForDocument(el);
    if(!text.trim())throw Error('Esta respuesta no contiene texto para Documentos.');
    return await withDocuments(editor=>editor.seed(text,onReady));
  } catch(error){toast(error.message||'No se pudo abrir la respuesta en Documentos.');return false;}
}
function openMsgMenu(el, x, y) {
  MENU.el = el;
  MENU.openedAt = Date.now();
  const m = $('msg-menu');
  const convert = m.querySelector('[data-act=documents]');
  if (convert) convert.hidden = !convertibleResponse(el) || !documentsContext().enabled;
  m.classList.remove('hidden');
  $('scrim-menu').classList.remove('hidden');
  // Anclado a la BURBUJA, no al dedo: debajo si cabe, si no encima, y siempre a
  // más de 24px del punto de contacto (si no, el propio gesto pulsa un botón).
  const r = m.getBoundingClientRect();
  const mr = el.getBoundingClientRect();
  const gap = 10;
  let top;
  if (mr.bottom + gap > y + 24 && mr.bottom + gap + r.height <= window.innerHeight - 8) top = mr.bottom + gap;
  else if (mr.top - gap - r.height > y - 24 && mr.top - gap - r.height > 8) top = mr.top - gap - r.height;
  else top = Math.min(y + 46, window.innerHeight - r.height - 8);
  const left = Math.max(8, Math.min(x - 20, window.innerWidth - r.width - 8));
  m.style.left = left + 'px';
  m.style.top = Math.max(8, Math.min(top, window.innerHeight - r.height - 8)) + 'px';
  // Marcar el mensaje sobre el que se actúa: sin esto no se sabe a cuál se refiere
  el.classList.add('menu-target');
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch {} }
}

// Modo selección: solo esa burbuja es seleccionable y se selecciona entera para
// que aparezcan los tiradores; el usuario ajusta y copia lo que quiera.
function enterSelectMode(el) {
  document.querySelectorAll('.msg.selecting').forEach(x => x.classList.remove('selecting'));
  el.classList.add('selecting');
  document.body.classList.add('sel-mode');
  const body = el.querySelector(':scope > div:not(.meta)') || el;
  try {
    const range = document.createRange();
    range.selectNodeContents(body);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}
  const bar = $('sel-bar');
  const toDocument=bar.querySelector('[data-act=documents-sel]');
  if(toDocument)toDocument.hidden=!convertibleResponse(el)||!documentsContext().enabled;
  bar.classList.remove('hidden');
  // Cerca del texto seleccionado, no perdida arriba del todo
  const place = () => {
    const br = bar.getBoundingClientRect();
    const mr = el.getBoundingClientRect();
    const above = mr.top - br.height - 10;
    const top = above > 8 ? above : Math.min(mr.bottom + 10, window.innerHeight - br.height - 8);
    bar.style.left = Math.max(8, Math.min((window.innerWidth - br.width) / 2, window.innerWidth - br.width - 8)) + 'px';
    bar.style.top = Math.max(8, Math.min(top, window.innerHeight - br.height - 8)) + 'px';
  };
  place();
  requestAnimationFrame(place);   // re-medir con el ancho real ya maquetado
}

function exitSelectMode() {
  document.body.classList.remove('sel-mode');
  document.querySelectorAll('.msg.selecting').forEach(x => x.classList.remove('selecting'));
  $('sel-bar').classList.add('hidden');
  try { window.getSelection().removeAllRanges(); } catch {}
  flushDeferredFinalHistory();
}

// El fondo que cierra el menú aparece justo bajo el dedo: sin esta guarda, el
// propio gesto que lo abre lo cerraba al levantar (el click acababa en el fondo).
$('scrim-menu').addEventListener('click', () => {
  if (Date.now() - (MENU.openedAt || 0) < 600) return;
  closeMsgMenu();
});
$('msg-menu').addEventListener('click', (e) => {
  // El gesto que abre el menú sigue "vivo" al levantar el dedo: sin esta guarda,
  // ese mismo toque activaba el botón que quedaba debajo. El menú se coloca lejos
  // del dedo, así que basta una ventana corta.
  if (Date.now() - (MENU.openedAt || 0) < 350) return;
  const act = e.target.closest('button')?.dataset.act;
  const el = MENU.el;
  if (act === 'copy' && el) { copyText(msgText(el), '📋 Mensaje copiado'); closeMsgMenu(); }
  else if (act === 'select' && el) { closeMsgMenu(); enterSelectMode(el); }
  else if (act === 'documents' && el) { closeMsgMenu(); void copyResponseToDocument(el); }
  else closeMsgMenu();
});
$('sel-bar').addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (act === 'copy-sel') {
    const sel = String(window.getSelection() || '').trim();
    const el = document.querySelector('.msg.selecting');
    copyText(sel || (el ? msgText(el) : ''), '📋 Copiado');
    if (sel) exitSelectMode();
  } else if (act === 'documents-sel') {
    const sel=window.getSelection(),el=document.querySelector('.msg.selecting');
    const fragment=el&&sel?.anchorNode&&sel.focusNode&&el.contains(sel.anchorNode)&&el.contains(sel.focusNode)?String(sel).trim():'';
    if(!fragment){toast('Selecciona el fragmento que quieres pasar');return;}
    exitSelectMode();void copyResponseToDocument(el,fragment);
  } else if (act === 'done') exitSelectMode();
});
// Estando en modo selección, el resto de la pantalla solo cierra el modo al tocar
// fuera de la burbuja (para no perder la selección sin querer).
document.addEventListener('touchstart', (e) => {
  if (!document.body.classList.contains('sel-mode')) return;
  if (e.target.closest('.msg.selecting') || e.target.closest('#sel-bar')) return;
  exitSelectMode();
}, { passive: true });

// Long-press sobre una burbuja -> menú
document.addEventListener('touchstart', (e) => {
  if (!coarsePointer() || e.touches.length !== 1) return;
  if (document.body.classList.contains('sel-mode')) return;
  // Embedded question fields and controls own their native touch/edit gestures.
  // The message menu must never cover a response while its text is being edited.
  if (e.target.closest?.('.async-question, .voice-player, audio, button, input, textarea, select, a, summary, [contenteditable="true"]')) return;
  const el = e.target.closest && e.target.closest('.msg');
  if (!el || !el.closest('#messages')) return;
  const t = e.touches[0];
  clearTimeout(MENU.timer);
  MENU.sx = t.clientX; MENU.sy = t.clientY;
  MENU.timer = setTimeout(() => openMsgMenu(el, t.clientX, t.clientY), 480);
}, { passive: true });

document.addEventListener('touchmove', (e) => {
  if (!MENU.timer) return;
  const t = e.touches[0];
  // Si el dedo se mueve (scroll o arrastre), no era un long-press
  if (Math.abs(t.clientX - MENU.sx) > 8 || Math.abs(t.clientY - MENU.sy) > 8) {
    clearTimeout(MENU.timer);
    MENU.timer = null;
  }
}, { passive: true });
document.addEventListener('touchend', () => { clearTimeout(MENU.timer); MENU.timer = null; }, { passive: true });
document.addEventListener('touchcancel', () => { clearTimeout(MENU.timer); MENU.timer = null; }, { passive: true });

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (document.body.classList.contains('sel-mode')) exitSelectMode();
  else closeMsgMenu();
});

function chatImageButton(image) {
  const button=document.createElement('button');button.type='button';button.className='chat-image-open';
  button.setAttribute('aria-haspopup','dialog');button.setAttribute('aria-label','Ver imagen: '+(image.alt||'Imagen del chat'));
  button.append(image);
  button.addEventListener('click',()=>void window.HubActivity?.openChatImage(image.src,image.alt,button));
  return button;
}

// Guard pinch gestures, not the browser's explicit zoom commands or normal scroll.
document.addEventListener('wheel',event=>{
  if(event.ctrlKey&&event.cancelable&&!$('app').classList.contains('hidden'))event.preventDefault();
},{passive:false});
for(const type of ['gesturestart','gesturechange'])document.addEventListener(type,event=>{
  if(event.cancelable&&!$('app').classList.contains('hidden'))event.preventDefault();
},{passive:false});

// Base the cap on the actual chat area, including mobile keyboard resizing.
if (window.ResizeObserver) {
  new ResizeObserver(([entry]) => {
    const height = entry.contentRect.height;
    if (height <= 0) return;
    const rows = Math.max(1, Math.min(4, Math.floor((height * .36 - 42) / 32)));
    entry.target.style.setProperty('--tb-room', rows * 32 + 'px');
    if (state.liveTools) { state.liveTools.sync(); scrollBottom(); }
  }).observe($('messages'));
}
function scrollBottom(force) {
  const box = $('messages');
  if (!force && !state.pinned) return;   // el usuario subió a leer/seleccionar: no lo movemos
  box.scrollTop = box.scrollHeight;
  if (force) state.pinned = true;
  updateLatestButton();
}
function updateLatestButton() {
  const box = $('messages'), button = $('btn-latest');
  if (!button) return;
  const focused = historyPages.get(rk(state.agent, state.current))?.focused;
  button.classList.toggle('hidden', !state.current || (!focused && (state.pinned || box.scrollHeight - box.clientHeight < 60)));
  button.textContent = focused ? '↓ Conversación actual' : '↓ Ir al último';
}
$('btn-latest').addEventListener('click', () => {
  if (historyPages.get(rk(state.agent, state.current))?.focused) selectSession(state.current);
  else scrollBottom(true);
});
// Si el usuario sube (p.ej. para seleccionar texto en móvil), dejamos de forzar
// el autoscroll; vuelve al bajar al fondo.
$('messages').addEventListener('scroll', () => {
  const box = $('messages');
  state.pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  updateLatestButton();
}, { passive: true });

// Hay una selección activa dentro de la burbuja en streaming: re-renderizar ahora
// la destruiría (renderRich hace innerHTML=''), así que aplazamos.
function selectionInStreamBubble() {
  if (!state.streamBubble) return false;
  const sel = window.getSelection();
  return !!(sel && !sel.isCollapsed && state.streamBubble.el.contains(sel.anchorNode));
}
function scheduleStreamRender() {
  if (state.streamRenderTimer) return;
  state.streamRenderTimer = setTimeout(() => {
    state.streamRenderTimer = null;
    if (!state.streamBubble) return;
    if (selectionInStreamBubble()) { scheduleStreamRender(); return; }  // reintenta luego
    renderRich(state.streamBubble.body, state.streamText);
    setBubblePhase();
    scrollBottom();
  }, 150);   // throttle: como mucho ~7 re-renders/seg durante el stream
}

function setWorkHeader(enabled) {
  const header=$('chat-header');
  if(header.hasAttribute('data-work-header')===enabled)return;
  closeChatActions();
  header.toggleAttribute('data-work-header',enabled);
  const work=$('btn-pending-questions');
  if(enabled)$('hub-chat-work-slot').append(work);
  else header.querySelector('.header-right').prepend(work);
  syncDocumentHeaderLabel();
  window.HubSkillReview?.layout?.();
  syncChatActions();
}
function syncDocumentHeaderLabel() {
  const internal=$('chat-header').hasAttribute('data-work-header');
  const name=internal?'Documentos del chat':'Documentos', entry=$('hub-documents-entry'), trigger=$('hub-documents-trigger');
  const slot=$('hub-chat-doc-slot'), more=$('hub-chat-more');
  if(internal&&entry.parentNode!==slot)slot.append(entry);
  else if(!internal&&entry.parentNode===slot)more.before(entry);
  if(trigger&&trigger.parentNode!==entry.parentNode)entry.before(trigger);
  for(const id of ['hub-documents-entry','hub-documents-trigger']){
    const button=$(id);if(!button)continue;
    const label=button.querySelector('span');if(label.textContent!==name)label.textContent=name;
    button.setAttribute('aria-label',internal?'Doc · Editar documento':name);
    button.title=internal?'Editar un documento de este chat':name;
  }
}
function closeChatActions(restore=false) {
  const menu=$('hub-chat-actions'),more=$('hub-chat-more');
  if(menu.hidden)return;
  menu.hidden=true;more.setAttribute('aria-expanded','false');
  if(restore&&!more.hidden)more.focus({preventScroll:true});
}
function syncModelEntry() {
  const entry = $('hub-chat-model'), overview = $('session-overview'), controls = $('model-controls');
  if (!entry) return;
  const compact = $('app').classList.contains('viewport-compact');
  const hasControls = !!state.current && !controls.classList.contains('hidden');
  entry.setAttribute('aria-controls', compact || !hasControls ? overview.id : controls.id);
  if (compact || hasControls) entry.setAttribute('aria-expanded', String(compact ? overview.classList.contains('expanded') : controls.classList.contains('expanded')));
  else entry.removeAttribute('aria-expanded');
}
function syncChatActions() {
  const more=$('hub-chat-more'), model=$('hub-chat-model'), badge=$('hub-chat-work-count'), nav=$('btn-menu');
  const enabled=$('chat-header').hasAttribute('data-work-header');
  const settings=$('session-overview');
  const hasModel=enabled&&Boolean(settings.querySelector('.model-summary:not(.hidden),.ctx-meter:not(.hidden),.usage-open:not([hidden]),.usage-credit-only:not([hidden]),.usage-api:not([hidden]),.model-speed-open:not([hidden])'));
  syncModelEntry();
  const review=enabled&&$('hub-chat-skill-slot').querySelector('#btn-skill-review');
  const count=review?Number(review.dataset.count):0;
  const pending=Number.isSafeInteger(count)&&count>0;
  const warning=hasModel&&$('app').classList.contains('viewport-compact')&&Boolean(settings.querySelector('.ctx-meter.warn,.ctx-meter.danger,.model-summary.error'));
  if(model){model.hidden=!hasModel;model.toggleAttribute('data-warning',warning);}
  nav.toggleAttribute('data-model-warning',warning);
  for(const button of [model,nav].filter(Boolean)){
    if(warning)button.setAttribute('aria-description','Hay un aviso de modelo o contexto');
    else button.removeAttribute('aria-description');
  }
  const work=enabled?workPendingCount:0;
  const hint=[work?work+(work===1?' pregunta o permiso pendiente':' preguntas o permisos pendientes'):'',
    pending?count+(count===1?' propuesta de skill pendiente':' propuestas de skills pendientes'):''].filter(Boolean).join('. ');
  const shown=work>99?'99+':work?String(work):'';
  if(badge.textContent!==shown)badge.textContent=shown;
  badge.hidden=!shown;
  more.toggleAttribute('data-skill-pending',pending);
  more.title=hint?'Más acciones · '+hint:'Más acciones';
  if(hint)more.setAttribute('aria-description',hint);else more.removeAttribute('aria-description');
  if(!enabled)closeChatActions();
  more.hidden=!enabled;
}
$('hub-chat-more').addEventListener('click', event=>{
  const menu=$('hub-chat-actions');
  if(menu.hidden){menu.hidden=false;event.currentTarget.setAttribute('aria-expanded','true');event.currentTarget.focus({preventScroll:true});}
  else closeChatActions(true);
});
function dismissOutsideChatActions(event) {
  if(!$('hub-chat-more').contains(event.target)&&!$('hub-chat-actions').contains(event.target))closeChatActions();
}
document.addEventListener('pointerdown',dismissOutsideChatActions,true);
document.addEventListener('focusin',dismissOutsideChatActions);
window.addEventListener('popstate',()=>closeChatActions());
document.addEventListener('keydown',event=>{
  if(event.key!=='Escape'||event.isComposing||$('hub-chat-actions').hidden)return;
  event.preventDefault();event.stopImmediatePropagation();closeChatActions(true);
},true);
document.addEventListener('hub-skill-action-changed',syncChatActions);
document.addEventListener('hub-skill-action-open',()=>closeChatActions(true));
$('hub-chat-doc-slot').addEventListener('click',event=>{
  if(event.target.closest('button'))closeChatActions(true);
},true);

// Fit the visual viewport, not the layout viewport that Android may keep behind its keyboard.
(() => {
  const vv = window.visualViewport;
  const app = $('app'), panels = $('session-panels');
  const overview = $('session-overview'), overviewToggle = $('btn-session-overview');
  let frame = null, overviewScope = null;
  const setOverview = open => {
    overview.classList.toggle('expanded', open);
    overviewToggle.setAttribute('aria-expanded', String(open));
    syncModelEntry();
  };
  overviewToggle.addEventListener('click', () => { setOverview(!overview.classList.contains('expanded')); schedule(); });
  $('hub-chat-model')?.addEventListener('click',()=>{
    const controls=$('model-controls');
    if (!isMobile() && !app.classList.contains('viewport-compact') && !controls.classList.contains('hidden') && controls.classList.contains('expanded')) {
      setModelExpanded(false); schedule(); return;
    }
    const scope=rk(state.agent,state.current);
    const unwind=isMobile()&&document.body.classList.contains('nav-open')&&history.state?.hubNav;
    const reveal=()=>{
      if(scope!==rk(state.agent,state.current)||app.classList.contains('hidden')||document.body.classList.contains('nav-open'))return;
      const controls=$('model-controls');
      setOverview(true);
      if (!controls.classList.contains('hidden')) setModelExpanded(true);
      const target=[...overview.querySelectorAll('#model-summary,select,#btn-usage,#btn-model-speed')].filter(node=>!node.disabled&&node.getClientRects().length&&getComputedStyle(node).visibility==='visible');
      const control=target.find(node=>node.matches('select'))||target[0]||overview;
      if(overview.contains(control))control.scrollIntoView({block:'nearest',inline:'nearest'});
      control.focus({preventScroll:true});schedule();
    };
    // The drawer's history entry must unwind before focus leaves the chat's upper controls.
    if(unwind)window.addEventListener('popstate',()=>requestAnimationFrame(reveal),{once:true});
    closeNav();if(!unwind)requestAnimationFrame(reveal);
  });
  overview.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
    // The browser handles Escape inside the native picker. Do not collapse
    // its parent too: this would move focus away from the unchanged select.
    if (document.documentElement.classList.contains('hub-desk') &&
        CSS.supports('selector(select:open)') && document.querySelector('select:open')) return;
    if (app.classList.contains('viewport-compact')) {
      event.preventDefault();
      setOverview(false);
      ($('hub-chat-more').hidden ? overviewToggle : isMobile() ? $('btn-menu') : ($('hub-chat-model') || overview)).focus({preventScroll:true});
    } else if ($('model-controls').classList.contains('expanded')) {
      event.preventDefault();
      setModelExpanded(false);
      $('model-summary').focus({preventScroll:true});
    }
    schedule();
  });
  const variable = (name, value) => {
    if (app.style.getPropertyValue(name) !== value) app.style.setProperty(name, value);
  };
  const outerHeight = node => {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed') return 0;
    return node.getBoundingClientRect().height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
  };
  const fit = () => {
    frame = null;
    if (!isMobile() && !coarsePointer()) {
      app.classList.remove('viewport-fit', 'viewport-compact');
      syncChatActions();
      app.style.height = ''; app.style.transform = '';
      for (const name of ['--hub-visual-height', '--hub-visual-top']) document.documentElement.style.removeProperty(name);
      for (const name of ['--editor-max-height', '--session-panels-max-height', '--composer-extra-max-height', '--model-settings-max-height', '--question-editor-max-height', '--overview-max-height']) app.style.removeProperty(name);
      autogrow(); return;
    }
    // Preserve normal browser magnification: pinching must not reflow the whole conversation.
    if (Math.abs((vv?.scale || 1) - 1) > 0.02) return;
    const height = Math.max(1, vv?.height || window.innerHeight);
    const input = $('input');
    // Read at execution time: a queued frame may belong to a newly selected conversation.
    const tailTolerance = Math.max(6, parseFloat(getComputedStyle(input).lineHeight) || 0);
    const followCaret = document.activeElement === input && input.selectionStart === input.value.length && input.selectionEnd === input.value.length && input.scrollHeight - input.clientHeight - input.scrollTop <= tailTolerance;
    const compact = height <= 540;
    const scope = rk(state.agent, state.current);
    if (overviewScope !== scope) {
      // A new conversation starts compact unless one of its controls owns focus.
      if (!overview.contains(document.activeElement)) setOverview(false);
      overviewScope = scope;
    }
    // Do not hide a focused select/field when the browser opens its keyboard.
    if (compact && !app.classList.contains('viewport-compact') && overview.contains(document.activeElement)) setOverview(true);
    app.classList.add('viewport-fit'); app.classList.toggle('viewport-compact', compact);
    syncChatActions();
    variable('--overview-max-height', Math.max(44, Math.floor(height * (height <= 340 ? 0.20 : 0.36))) + 'px');
    const warning = $('ctx-meter').matches('.warn, .danger') ? $('ctx-text').textContent : '';
    overviewToggle.setAttribute('aria-label', 'Modelo, esfuerzo y consumo' + (warning ? '. ' + warning : ''));
    overviewToggle.title = warning || 'Modelo, esfuerzo y consumo';
    app.style.height = height + 'px';
    document.documentElement.style.setProperty('--hub-visual-height', height + 'px');
    document.documentElement.style.setProperty('--hub-visual-top', (vv?.offsetTop || 0) + 'px');
    app.style.transform = vv?.offsetTop ? `translateY(${vv.offsetTop}px)` : '';
    const voiceOpen = !$('voice-draft')?.classList.contains('hidden') && !document.body.classList.contains('prompt-open');
    variable('--composer-extra-max-height', voiceOpen ? Math.max(96, Math.min(230, Math.floor(height * 0.34))) + 'px'
      : Math.max(44, Math.min(68, Math.floor(height * 0.14))) + 'px');
    variable('--model-settings-max-height', Math.max(44, Math.floor(height * 0.20)) + 'px');
    variable('--question-editor-max-height', Math.max(46, Math.min(150, Math.floor(height * 0.24))) + 'px');
    const composer = $('composer');
    const fixed = [...$('main').children].filter(node => node !== panels && node !== $('messages') && node !== composer).reduce((total, node) => total + outerHeight(node), 0);
    const historyStyle = getComputedStyle($('messages'));
    const historyPadding = (parseFloat(historyStyle.paddingTop) || 0) + (parseFloat(historyStyle.paddingBottom) || 0);
    const questionOpen = document.body.classList.contains('prompt-open');
    const expandedPanel = panels.querySelector(':scope > details[open], :scope > .hub-progress details[open]');
    const reserve = questionOpen ? 0 : compact ? Math.min(220, height * (expandedPanel || overview.classList.contains('expanded') ? 0.18 : 0.44)) : Math.min(48, height * 0.12);
    const artifacts = panels.querySelector(':scope > .hub-artifacts:not(.hidden)');
    const stripHeight = artifacts ? 46 : 44;
    const panelStrip = compact && (artifacts || panels.querySelector('.hub-activity:not(.hidden), .hub-progress:not(.hidden)')) ? stripHeight : 0;
    const composerChrome = Math.max(0, outerHeight(composer) - composer.querySelector('.composer-row').getBoundingClientRect().height);
    const editorLimit = Math.max(46, Math.min(160, Math.floor(height * 0.32), height - fixed - composerChrome - historyPadding - reserve - panelStrip));
    variable('--editor-max-height', Math.floor(editorLimit) + 'px');
    autogrow();
    // Even with a short visual viewport, leave room below the pinned disclosure.
    const panelLimit = Math.max(questionOpen || artifacts?.open ? 96 : stripHeight, Math.min(height * 0.42, height - fixed - outerHeight(composer) - historyPadding - reserve));
    variable('--session-panels-max-height', Math.floor(panelLimit) + 'px');
    if (followCaret) input.scrollTop = input.scrollHeight;
    const focused = document.activeElement;
    if (panels?.contains(focused) && focused.matches('input, textarea')) focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    scrollBottom();
  };
  const schedule = () => { if (frame === null) frame = requestAnimationFrame(fit); };
  vv?.addEventListener('resize', schedule); vv?.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule); window.addEventListener('orientationchange', schedule);
  $('input').addEventListener('focus', schedule);
  $('input').addEventListener('input', schedule);
  panels.addEventListener('toggle', schedule, true);
  new MutationObserver(schedule).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
  const observed = new WeakSet();
  const observeLayout = () => {
    for (const node of [...$('main').children].filter(node => node !== $('messages'))) {
      if (!observed.has(node)) { observer?.observe(node); observed.add(node); }
    }
    schedule();
  };
  new MutationObserver(observeLayout).observe($('main'), { childList: true });
  observeLayout();
})();

function fmtK(n) {
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(n);
}

function fmtDate(ts) {
  if (!ts) return '';
  // Dentro de un grupo de día la fecha sobra: la lleva el separador. Solo la hora.
  return new Date(ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}

// ---------------------------------------------------------------------------
// Buscador de sesiones: evento único (el input vive en el DOM), con debounce
// para no destruir/redibujar la lista en cada tecla (el móvil cierra el teclado)
// ---------------------------------------------------------------------------
let filterDebounce = null;
document.addEventListener('input', (e) => {
  if (e.target.id !== 's-filter') return;
  state.filter = e.target.value;
  e.target.closest('.sessions-wrap').scrollTop = 0;
  clearTimeout(filterDebounce);
  sessionSearchVersion++;
  filterDebounce = setTimeout(() => { if (sessionSearchMode === 'messages') searchSessionMessages(); else renderSessions(); }, 300);
}, true);

// ---------------------------------------------------------------------------
// Sidebar redimensionable (solo PC): arrastrar el borde para agrandar/achicar,
// doble clic para restablecer. El ancho se guarda en localStorage.
// ---------------------------------------------------------------------------
(function initSidebarResize() {
  const sb = $('sidebar'), rz = $('sb-resizer');
  if (!sb || !rz) return;
  const KEY = 'hub.sbw', MIN = 200, MAX = 560;
  try {
    const saved = parseInt(localStorage.getItem(KEY), 10);
    if (saved >= MIN && saved <= MAX) sb.style.setProperty('--sbw', saved + 'px');
  } catch {}
  let dragging = false;
  rz.addEventListener('pointerdown', (e) => {
    if (isMobile()) return;
    dragging = true;
    rz.classList.add('active');
    document.body.classList.add('resizing');
    try { rz.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  rz.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const w = Math.min(MAX, Math.max(MIN, e.clientX));
    sb.style.setProperty('--sbw', w + 'px');
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    rz.classList.remove('active');
    document.body.classList.remove('resizing');
    try {
      const w = Math.round(sb.getBoundingClientRect().width);
      if (w >= MIN && w <= MAX) localStorage.setItem(KEY, String(w));
    } catch {}
  };
  rz.addEventListener('pointerup', end);
  rz.addEventListener('pointercancel', end);
  rz.addEventListener('dblclick', () => {
    sb.style.removeProperty('--sbw');
    try { localStorage.removeItem(KEY); } catch {}
  });
})();

window.HubActivity?.init({
  copy: copyText,
  toast,
  markdown: mdBlocks,
  openSession: (agentId, key) => agentId === state.agent ? selectSession(key) : selectAgent(agentId, key),
  onClearErrors: () => { state.errors = []; },
  isRunConfirmed: (agent, key) => agent === state.agent && key === state.current && state.running,
  onState: (snapshot, observed) => {
    if (snapshot.agentId !== state.agent || snapshot.sessionKey !== state.current) return;
    if (snapshot.connected && snapshot.hasActiveRun === true && observed?.active && !observed.uncertain
        && !isSettledRun({agentId: snapshot.agentId, sessionKey: snapshot.sessionKey, runId: observed.runId})) {
      if (!state.running) confirmRunHint(snapshot.agentId, snapshot.sessionKey);
      else if (RUN.key === snapshot.sessionKey && RUN.runId && RUN.runId === observed.runId) {
        if (observed.startedAt && Number.isFinite(Number(observed.startedAt))) RUN.startedAt = Number(observed.startedAt);
      }
    } else if (isObservedIdle(snapshot.agentId, snapshot.sessionKey, observed)) {
      acceptNativeIdle(snapshot.agentId, snapshot.sessionKey);
    }
    renderRunStatus();
  },
});
installSessionBrowseUI();
window.HubModelSpeed?.init({ fetch: hubFetch, context: () => ({ user: state.user, agent: state.agent, key: state.current, enabled: curAgent()?.modelSpeedEnabled === true }) });
window.HubUsage?.init({
  fetch: hubFetch,
  context: () => {
    const s = modelSettings.get(rk(state.agent, state.current)) || state.sessions.find(s => s.key === state.current);
    return { user: state.user, agent: state.agent, key: state.current, enabled: curAgent()?.usageEnabled === true,
      apiBalanceEnabled: curAgent()?.apiBalanceEnabled === true,
      provider: s?.modelProvider || null, model: s?.model || null };
  },
});
// The document module and stylesheet load only for a granted, current conversation.
let documentAssets = null;
function documentsContext(forceHidden = false) {
  const page = historyPages.get(rk(state.agent,state.current));
  const sessionId = !forceHidden && !page?.focused ? page?.sessionId : null;
  return {user:state.user,agent:state.agent,key:state.current,sessionId,enabled:Boolean(sessionId && state.user && curAgent()?.documentsEnabled === true)};
}
function syncDocuments(forceHidden = false) {
  const context=documentsContext(forceHidden);
  const entry=$('hub-documents-entry');
  const ownedFocus=$('hub-chat-doc-slot').contains(document.activeElement);
  if(entry)entry.hidden=!context.enabled || Boolean(window.HubDocuments);
  window.HubDocuments?.context(context);
  syncDocumentHeaderLabel();
  if(!context.enabled&&ownedFocus)closeChatActions(true);
  window.HubActivity?.setArtifactEditor(context.enabled ? {
    scope:JSON.stringify([context.user,context.agent,context.key,context.sessionId]),agent:context.agent,key:context.key,sessionId:context.sessionId,
    open:(artifact,opener)=>withDocuments(editor=>editor.importArtifact(artifact,opener)).catch(error=>toast(error.message||'No se pudo abrir el archivo')),
  } : null);
}
function loadDocuments() {
  if(window.HubDocuments)return Promise.resolve(window.HubDocuments);
  if(documentAssets)return documentAssets;
  const sheet=document.createElement('link');sheet.rel='stylesheet';sheet.href='/documents.css?v=9';
  const script=document.createElement('script');script.src='/documents.js?v=12';script.async=true;
  documentAssets=new Promise((resolve,reject)=>{
    const failed=()=>{sheet.remove();script.remove();documentAssets=null;reject(Error('No se pudo cargar Documentos'));};
    sheet.onerror=script.onerror=failed;
    script.onload=()=>{if(!window.HubDocuments){failed();return;}syncDocuments();resolve(window.HubDocuments);};
  });
  document.head.append(sheet,script);
  return documentAssets;
}
async function withDocuments(fn) {
  const here=documentsContext();
  if(!here.enabled)return null;
  const editor=await loadDocuments();
  const now=documentsContext();
  if(!now.enabled || now.user!==here.user || now.agent!==here.agent || now.key!==here.key || now.sessionId!==here.sessionId)return null;
  return fn(editor);
}
$('hub-documents-entry').addEventListener('click',()=>{const entry=$('hub-documents-entry');
  const more=entry.closest('#hub-chat-actions')?$('hub-chat-more'):null;
  const focused=document.activeElement===entry;
  void withDocuments(editor=>{
    if(focused&&!more)$('hub-documents-trigger')?.focus({preventScroll:true});
    editor.open(more||document.activeElement);
  }).catch(()=>toast('No se pudo abrir Documentos'));
});
window.addEventListener('hub-documents-export',()=>window.HubActivity?.refreshArtifacts?.());
window.addEventListener('hub-documents-parked',()=>toast('Borrador conservado en esta pestaña.'));
function voiceContext() {
  return { user: state.user, agent: state.agent, key: state.current, voiceEnabled: curAgent()?.voiceEnabled === true,
    sessionId: historyPages.get(rk(state.agent, state.current))?.sessionId || null };
}
window.HubVoice?.init({
  context: voiceContext,
  fetch: hubFetch,
  readDraft: owner => readDraft(owner.agent, owner.key),
  writeDraft: (draft, owner) => writeDraft(draft, owner.agent, owner.key),
  saveDraft, restoreDraft, updateComposer: updateComposerState,
  refreshHistory: owner => { if (owner.agent === state.agent && owner.key === state.current) reloadFinalMessages(owner.key); },
});
window.HubTalk?.init({
  context: voiceContext,
  fetch: hubFetch,
});
boot();
