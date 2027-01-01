'use strict';
// Only fixed commands, executed in the existing unprivileged Hub document.
// Never forward a selector or JavaScript supplied by a caller.
function release(value) {
  return typeof value === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-community\.\d+)?$/.test(value) ? value : '';
}
function isNewer(server, loaded) {
  if (!release(server) || !release(loaded)) return false;
  const parts = value => {
    const [base, community] = value.split('-community.');
    return [...base.split('.').map(Number), community === undefined ? 0 : Number(community)];
  };
  const a = parts(server), b = parts(loaded);
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
function openTool(which) {
  const app = document.getElementById('app');
  if (!app || app.classList.contains('hidden')) return 'login';
  if (document.querySelector('dialog[open]')) return 'modal';
  const ids = { directory: 'hub-search-trigger', projects: 'hub-projects-trigger', work: 'btn-my-work' };
  const el = document.getElementById(ids[which]);
  if (!el || el.disabled || el.closest('[hidden],.hidden') || !app.contains(el)) return 'unavailable';
  el.click();
  return 'ok';
}
const scripts = Object.freeze(Object.fromEntries(['directory', 'work', 'projects'].map(name =>
  [name, '(' + openTool.toString() + ')(' + JSON.stringify(name) + ')'])));
const versionScript = "document.querySelector('meta[name=hub-ui-version]')?.content || ''";
const focusCSS = '@media (min-width:821px){body:not(.nav-open) #app:has(#input:not([disabled])):not(:has(#composer.hidden)) :is(#sidebar,#sb-resizer){display:none!important}}';
// The offer is optional. Only apply to an idle view; never send, finish a
// recording, dismiss a dialog, or save private text on behalf of the user.
function idleView() {
  const q = s => document.querySelector(s);
  if (q('dialog[open],.session-rename-form:not(.hidden),#btn-voice[aria-pressed=true],#btn-talk[aria-pressed=true],#btn-stop:not(.hidden)')) return false;
  if (Array.from(document.querySelectorAll('textarea,input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]),[contenteditable=true]'))
    .some(e => e.getClientRects().length && (e.value || (e.isContentEditable && e.textContent)))) return false;
  if (typeof state === 'undefined' || state.historyLoading || state.pendingFiles?.length || state.filter || state.streamBubble) return false;
  if (typeof pendingSends !== 'undefined' && pendingSends.size) return false;
  if (state.current && typeof readDraft === 'function') {
    const draft = readDraft();
    if (draft?.text || draft?.files?.length || draft?.voiceNote || draft?.submission) return false;
  }
  return true;
}
const idleScript = '(' + idleView.toString() + ')()';
module.exports = { release, isNewer, scripts, versionScript, idleScript, focusCSS };
