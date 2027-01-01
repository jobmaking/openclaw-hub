/* Conversación por voz en tiempo real con OpenAI (vía Talk del gateway). */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const validContext = context => !!(context?.user && context?.agent && context?.key);
  const sameContext = (a, b) => !!a && !!b && a.user === b.user && a.agent === b.agent && a.key === b.key;

  let api = null;
  let current = null;
  let availability = null;
  let selection = 0;
  let statusRequest = null;
  let starting = null;
  let call = null;
  let notice = '';
  let noticeTimer = null;
  let lastBusy = false;

  function isCurrent(owner) {
    return !!api && sameContext(api.context(), owner);
  }

  function stopTracks(stream) {
    try { stream?.getTracks().forEach(track => track.stop()); } catch {}
  }

  function closePeer(peer) {
    try { peer?.close(); } catch {}
  }

  function removeAudio(audio) {
    try { if (audio) { audio.pause(); audio.srcObject = null; audio.remove(); } } catch {}
  }

  function closeOnServer(owner, callId, voiceSessionId) {
    if (!api || !owner) return;
    const query = new URLSearchParams({ agent: owner.agent, key: owner.key });
    if (callId) query.set('callId', callId);
    if (voiceSessionId) query.set('voiceSessionId', voiceSessionId);
    try {
      api.fetch('/api/talk/close?' + query.toString(), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callId, voiceSessionId }), keepalive: true,
      }).catch(() => {});
    } catch {}
  }

  function showNotice(text, milliseconds = 9000) {
    notice = text || '';
    clearTimeout(noticeTimer);
    if (notice && milliseconds > 0) noticeTimer = setTimeout(() => { notice = ''; render(); }, milliseconds);
    render();
  }

  function hideAudioButton() {
    const audio = $('talk-audio');
    if (audio) audio.classList.add('hidden');
  }

  function playAudio(attempt) {
    const audio = attempt?.audio;
    if (!audio) return;
    audio.play().then(() => {
      attempt.audioBlocked = false;
      if (call === attempt || starting === attempt) render();
    }).catch(() => {
      attempt.audioBlocked = true;
      if (call === attempt || starting === attempt) render();
    });
  }

  function waitForIceGathering(peer, timeoutMs = 1800) {
    return new Promise(resolve => {
      if (peer.iceGatheringState === 'complete') return resolve();
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        peer.removeEventListener('icegatheringstatechange', changed);
        clearTimeout(timer);
        resolve();
      };
      const changed = () => { if (peer.iceGatheringState === 'complete') finish(); };
      const timer = setTimeout(finish, timeoutMs);
      peer.addEventListener('icegatheringstatechange', changed);
    });
  }

  function render() {
    const busy = !!(starting || call);
    if (busy !== lastBusy) {
      lastBusy = busy;
      window.dispatchEvent(new CustomEvent('hub-talk-state', { detail: { busy } }));
    }
    const supported = window.isSecureContext && !!navigator.mediaDevices?.getUserMedia && !!window.RTCPeerConnection;
    const ready = availability?.ready === true && validContext(current) && supported;
    const button = $('btn-talk');
    if (button) {
      button.classList.toggle('hidden', !ready && !busy);
      button.classList.toggle('active', busy);
      button.setAttribute('aria-pressed', String(busy));
      button.title = busy ? 'Colgar llamada de voz' : 'Hablar en tiempo real';
      button.setAttribute('aria-label', button.title);
      button.disabled = !busy && !ready;
    }
    const panel = $('talk-panel');
    if (!panel) return;
    panel.classList.toggle('hidden', !busy && !notice);
    const connecting = !!(starting || (call && call.state !== 'live'));
    panel.classList.toggle('connecting', connecting);
    const head = panel.querySelector('.talk-head');
    if (head) head.classList.toggle('hidden', !busy);
    const actions = panel.querySelector('.talk-actions');
    if (actions) actions.classList.toggle('hidden', !busy);
    const status = $('talk-status');
    if (status) {
      status.textContent = starting ? 'Abriendo micrófono…'
        : call ? (call.peer?.connectionState === 'disconnected' ? 'Reconectando…' : call.state === 'live' ? 'En llamada' : 'Conectando…') : '';
    }
    const audioButton = $('talk-audio');
    if (audioButton) audioButton.classList.toggle('hidden', !(busy && (call || starting)?.audioBlocked));
    const noticeNode = $('talk-notice');
    if (noticeNode) {
      noticeNode.textContent = notice || '';
      noticeNode.classList.toggle('hidden', !notice);
    }
  }

  async function select(context) {
    if (!api) return;
    const next = validContext(context) ? { ...context } : null;
    if (sameContext(next, current) && current) { current = next; render(); return; }
    if (starting || call) endCall({ silent: true });
    current = next;
    availability = null;
    notice = '';
    clearTimeout(noticeTimer);
    statusRequest?.abort();
    statusRequest = null;
    const generation = ++selection;
    render();
    if (!next) return;
    const controller = new AbortController();
    statusRequest = controller;
    try {
      const response = await api.fetch('/api/talk/status?' + new URLSearchParams({ agent: next.agent, key: next.key }).toString(), {
        cache: 'no-store', signal: controller.signal,
      });
      const result = response.ok ? await response.json() : null;
      if (generation !== selection || controller.signal.aborted) return;
      availability = result && result.ready ? result : { ready: false };
    } catch (error) {
      if (generation !== selection || controller.signal.aborted) return;
      availability = { ready: false };
    }
    if (generation === selection) render();
  }

  async function startCall() {
    if (starting || call || !validContext(current) || !availability?.ready) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      showNotice('La voz en tiempo real necesita HTTPS y un navegador compatible.');
      return;
    }
    if (window.HubVoice?.busy?.()) {
      showNotice('Termina o descarta la nota de voz antes de iniciar una llamada.');
      return;
    }
    clearTimeout(noticeTimer);
    notice = '';
    window.HubVoice?.pausePlayback?.();
    const owner = { ...current };
    const attempt = {
      owner, cancelled: false, controller: new AbortController(), stream: null, peer: null, audio: null,
      callId: null, voiceSessionId: null, state: 'connecting', audioBlocked: false,
    };
    starting = attempt;
    render();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
      });
      attempt.stream = stream;
      if (attempt.cancelled || !isCurrent(owner)) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      const response = await api.fetch('/api/talk/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: attempt.controller.signal,
        body: JSON.stringify({ agent: owner.agent, key: owner.key }),
      });
      const session = await response.json().catch(() => ({}));
      if (!response.ok || session.error || !session.callId || !session.voiceSessionId) {
        throw new Error(session.error || 'No se pudo iniciar la llamada de voz.');
      }
      attempt.callId = session.callId;
      attempt.voiceSessionId = session.voiceSessionId;
      if (attempt.cancelled) { closeOnServer(owner, attempt.callId, attempt.voiceSessionId); return; }
      const peer = new RTCPeerConnection();
      attempt.peer = peer;
      const audio = document.createElement('audio');
      audio.autoplay = true;
      audio.playsInline = true;
      audio.muted = false;
      audio.setAttribute('playsinline', '');
      audio.style.display = 'none';
      attempt.audio = audio;
      document.body.append(audio);
      peer.addEventListener('track', event => {
        if (attempt.audio !== audio) return;
        const audioStream = event.streams?.[0] || new MediaStream([event.track]);
        audio.srcObject = audioStream;
        playAudio(attempt);
      });
      for (const track of stream.getAudioTracks()) peer.addTrack(track, stream);
      peer.addEventListener('connectionstatechange', () => {
        if (attempt.cancelled || call !== attempt) return;
        const state = peer.connectionState;
        if (state === 'connected') {
          attempt.state = 'live';
          render();
          playAudio(attempt);
        } else if (state === 'failed' || state === 'closed') {
          if (call === attempt) endCall({ error: 'La conexión de voz se ha interrumpido.' });
        } else {
          render();
        }
      });
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await waitForIceGathering(peer);
      const sdp = peer.localDescription?.sdp || offer.sdp;
      const query = new URLSearchParams({ agent: owner.agent, key: owner.key, callId: attempt.callId });
      const offerResponse = await api.fetch('/api/talk/offer?' + query.toString(), {
        method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: sdp, signal: attempt.controller.signal,
      });
      if (!offerResponse.ok) {
        const failure = await offerResponse.json().catch(() => ({}));
        throw new Error(failure.error || 'No se pudo abrir la llamada de voz.');
      }
      const answer = await offerResponse.text();
      if (attempt.cancelled || !isCurrent(owner)) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      await peer.setRemoteDescription({ type: 'answer', sdp: answer });
      if (attempt.cancelled) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      starting = null;
      call = attempt;
      attempt.state = peer.connectionState === 'connected' ? 'live' : 'connecting';
      render();
      playAudio(attempt);
    } catch (error) {
      if (starting === attempt) starting = null;
      stopTracks(attempt.stream);
      closePeer(attempt.peer);
      removeAudio(attempt.audio);
      if (attempt.callId || attempt.voiceSessionId) closeOnServer(owner, attempt.callId, attempt.voiceSessionId);
      if (attempt.cancelled || error.name === 'AbortError' || !isCurrent(owner)) { render(); return; }
      const message = error.name === 'NotAllowedError' ? 'No hay permiso de micrófono. Actívalo para este Hub en el navegador o en el menú de la app.'
        : error.name === 'NotFoundError' ? 'No encontramos un micrófono. Conéctalo y vuelve a intentarlo.'
        : error.name === 'NotReadableError' ? 'No se puede abrir el micrófono. Revisa si otra aplicación lo está usando.'
        : (error.message || 'No se pudo iniciar la llamada de voz.');
      showNotice(message);
    }
  }

  function endCall(options = {}) {
    const attempts = [starting, call].filter(Boolean);
    starting = null;
    call = null;
    for (const attempt of attempts) {
      attempt.cancelled = true;
      try { attempt.controller?.abort(); } catch {}
      stopTracks(attempt.stream);
      closePeer(attempt.peer);
      removeAudio(attempt.audio);
      if (attempt.callId || attempt.voiceSessionId) closeOnServer(attempt.owner, attempt.callId, attempt.voiceSessionId);
    }
    if (options.error) showNotice(options.error);
    else if (!options.silent) { notice = ''; clearTimeout(noticeTimer); render(); }
    else render();
  }

  function init(adapter) {
    api = adapter;
    $('btn-talk')?.addEventListener('click', () => {
      if (starting || call) endCall(); else startCall();
    });
    $('talk-end')?.addEventListener('click', () => endCall());
    $('talk-audio')?.addEventListener('click', () => {
      const attempt = call || starting;
      if (attempt?.audio) playAudio(attempt);
    });
    window.addEventListener('pagehide', () => { endCall({ silent: true }); });
    window.addEventListener('hub-microphone-revoked', () => {
      if (starting || call) endCall({ error: 'Micrófono desactivado. La llamada se ha cortado.' });
      else render();
    });
    render();
  }

  window.HubTalk = {
    init, select, reset: () => select(null), render,
    active: () => !!call,
    busy: () => !!(call || starting),
  };
})();
