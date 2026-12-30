// Host side: owns the fixed-ID PeerJS peer, the screen capture, the media
// RTCPeerConnection and every host control. One `host` object per room visit.

import {
  APP_RELEASE,
  BITRATE,
  cameraErrorMessage,
  computeBitrate,
  formatQuality,
  getOutboundVideoStat,
  hasTurnServer,
  hostPeerId,
  micErrorMessage,
  preferOpusStereo,
} from './core.js?v=6';
import {
  applyCodecPreferences,
  captureCamera,
  captureMic,
  captureScreen,
  stopStream,
  tuneAudioSender,
  tuneCameraSender,
  tuneScreenSender,
} from './rtc.js?v=6';
import { $, destroyPeer, inviteLink, sendMsg, setIcon, setPill, toast, updateQualityText } from './ui.js?v=6';

const els = {
  viewHome: $('viewHome'),
  viewRoom: $('viewRoom'),
  headerHomeNote: $('headerHomeNote'),
  roomTools: $('roomTools'),
  roomCodeText: $('roomCodeText'),
  headerCopyLabel: $('headerCopyLabel'),

  hostLobby: $('hostLobby'),
  hostLobbyCode: $('hostLobbyCode'),
  hostLinkInput: $('hostLinkInput'),
  copyLinkBtn: $('copyLinkBtn'),
  copyLinkLabel: $('copyLinkLabel'),
  hostLobbyStatus: $('hostLobbyStatus'),
  hostLobbyStatusText: $('hostLobbyStatusText'),
  shareBtn: $('shareBtn'),
  shareBtnText: $('shareBtnText'),
  browserWarning: $('browserWarning'),

  hostStage: $('hostStage'),
  hostPreview: $('hostPreview'),
  hostViewerTile: $('hostViewerTile'),
  hostViewerVideo: $('hostViewerVideo'),
  hostViewerPlaceholder: $('hostViewerPlaceholder'),
  muteViewerBtn: $('muteViewerBtn'),
  hostNoAudioNotice: $('hostNoAudioNotice'),
  hostViewerNotice: $('hostViewerNotice'),
  hostViewerNoticeText: $('hostViewerNoticeText'),
  hostDiag: $('hostDiag'),
  hostDockStatus: $('hostDockStatus'),
  hostDockLabel: $('hostDockLabel'),
  hostQuality: $('hostQuality'),
  hostAudioPill: $('hostAudioPill'),
  hostMicBtn: $('hostMicBtn'),
  hostCameraBtn: $('hostCameraBtn'),
  hostStopBtn: $('hostStopBtn'),

  viewerPanel: $('viewerPanel'),
  viewerStage: $('viewerStage'),
};

const MAX_HOST_AUTO_OFFERS = 5;
const HOST_AUTO_OFFER_WINDOW_MS = 15000;

const canHost = () => typeof navigator.mediaDevices?.getDisplayMedia === 'function';

function readViewerMuted() {
  try {
    return localStorage.getItem('reelroom:viewerMuted') === '1';
  } catch {
    return false;
  }
}

export function startHost(code, getIceServers) {
  const h = {
    role: 'host',
    active: true,
    code,
    iceServers: null,
    peer: null,
    peerReady: false,
    peerRestartTimer: null,
    signalText: 'Opening room…',
    signalError: false,
    abort: new AbortController(),

    viewerConn: null,
    sharing: false,
    screenStream: null,
    screenHasAudio: false,
    startingShare: false,
    connectFailed: false,

    gen: 0,
    pc: null,
    pcGen: 0,
    tx: null,
    iceQueue: [],
    pcDisconnectTimer: null,
    pcConnectTimer: null,

    camStream: null,
    camTrack: null,
    micStream: null,
    micTrack: null,
    camBusy: false,
    micBusy: false,

    viewerStream: null,
    viewerCameraOn: false,
    viewerMicOn: false,
    viewerMuted: readViewerMuted(),

    statsTimer: null,
    statsPrev: null,
    statsPrevFrames: null,
    lastBps: null,
    qualityText: '',

    // Connection diagnostics (shown only if the media connection keeps failing)
    diag: {
      startedAt: performance.now(),
      events: [],
      offers: 0,
      offerErrors: [],
      answerErrors: [],
      peerErrors: [],
      iceErrors: [],
      pcStates: [],
      iceStates: [],
      localCandidates: {},
      remoteCandidates: {},
      autoRestarts: [],
      hadTurn: false,
      lastStats: '',
    },
  };

  setupHostDom(h);
  bindHostUi(h);
  refreshHostChrome(h);

  getIceServers()
    .then((servers) => {
      if (!h.active) return;
      h.iceServers = servers;
      h.diag.hadTurn = hasTurnServer(servers);
      startHostPeer(h);
    })
    .catch(() => {
      if (!h.active) return;
      h.iceServers = [];
      startHostPeer(h);
    });

  return h;
}

export function destroyHost(h) {
  if (!h || !h.active) return;
  h.active = false;
  h.abort?.abort();
  clearTimeout(h.peerRestartTimer);
  h.peerRestartTimer = null;
  clearTimeout(h.pcDisconnectTimer);
  h.pcDisconnectTimer = null;
  clearTimeout(h.pcConnectTimer);
  h.pcConnectTimer = null;
  const conn = h.viewerConn;
  h.viewerConn = null;
  try {
    conn?.close();
  } catch {
    /* already gone */
  }
  const peer = h.peer;
  h.peer = null;
  destroyPeer(peer);
  closeHostPc(h, { stopDeviceMedia: true, resetViewerState: true });
  stopStream(h.screenStream);
  h.screenStream = null;
  h.sharing = false;
  h.screenHasAudio = false;
  try {
    els.hostPreview.pause?.();
    els.hostViewerVideo.pause?.();
  } catch {
    /* ignore */
  }
  els.hostPreview.srcObject = null;
  els.hostViewerVideo.srcObject = null;
  els.hostLobby.hidden = true;
  els.hostStage.hidden = true;
}

/* -------------------------------------------------------------------------- */
/*  PeerJS signalling                                                          */
/* -------------------------------------------------------------------------- */

function startHostPeer(h) {
  clearTimeout(h.peerRestartTimer);
  h.peerRestartTimer = null;
  if (h.peer) {
    destroyPeer(h.peer);
    h.peer = null;
  }
  h.peerReady = false;

  let peer;
  try {
    peer = new Peer(hostPeerId(h.code), {
      debug: 0,
      config: h.iceServers ? { iceServers: h.iceServers } : undefined,
    });
  } catch {
    h.signalError = true;
    h.signalText = 'Room service is unavailable. Retrying…';
    refreshHostChrome(h);
    scheduleHostPeerRestart(h, 2500);
    return;
  }
  h.peer = peer;

  peer.on('open', () => {
    if (h.peer !== peer || !h.active) return;
    clearTimeout(h.peerRestartTimer);
    h.peerRestartTimer = null;
    h.peerReady = true;
    h.signalError = false;
    h.signalText = '';
    refreshHostChrome(h);
  });

  peer.on('connection', (conn) => {
    if (h.peer !== peer || !h.active) return;
    attachHostConnection(h, conn);
  });

  peer.on('error', (err) => {
    if (h.peer !== peer || !h.active) return;
    recordHostPeerError(h, err);
    const type = String(err?.type || '');
    if (type === 'unavailable-id') {
      signalDown(h, peer, 'This room is already open somewhere else. Retrying…', 2000);
    } else if (['network', 'server-error', 'socket-error', 'socket-closed', 'webrtc'].includes(type)) {
      signalDown(h, peer, 'Room service is unreachable. Retrying…', 2500);
    } else if (type === 'browser-incompatible') {
      h.peerReady = false;
      h.signalError = true;
      h.signalText = 'This browser cannot host a room. Use desktop Chrome or Edge.';
      refreshHostChrome(h);
    }
  });

  peer.on('disconnected', () => {
    if (h.peer !== peer || !h.active) return;
    signalDown(h, peer, 'Reconnecting room…', 2500);
  });
}

function scheduleHostPeerRestart(h, delay) {
  clearTimeout(h.peerRestartTimer);
  h.peerRestartTimer = setTimeout(() => {
    h.peerRestartTimer = null;
    if (!h.active) return;
    startHostPeer(h);
  }, delay);
}

/**
 * The signalling socket dropped or failed. If somebody is already watching,
 * keep the peer (and therefore their live call) alive and only retry the
 * signalling socket. With nobody watching it is safe to rebuild the peer.
 */
function signalDown(h, peer, text, delay) {
  if (h.peer !== peer || !h.active) return;
  h.peerReady = false;
  h.signalError = true;
  h.signalText = text;
  refreshHostChrome(h);
  clearTimeout(h.peerRestartTimer);

  const retry = () => {
    h.peerRestartTimer = null;
    if (!h.active || h.peer !== peer) return;
    if (h.viewerConn?.open) {
      if (h.peerReady) return;
      try {
        peer.reconnect?.();
      } catch {
        /* keep trying */
      }
      h.peerRestartTimer = setTimeout(retry, delay);
    } else {
      startHostPeer(h);
    }
  };

  if (h.viewerConn?.open) {
    try {
      peer.reconnect?.();
    } catch {
      /* ignore */
    }
  }
  h.peerRestartTimer = setTimeout(retry, delay);
}

function attachHostConnection(h, conn) {
  let greeted = false;

  conn.on('data', (data) => {
    if (!h.active || !data || typeof data !== 'object') return;
    if (data.type === 'hello') {
      if (data.version !== 1) {
        try {
          conn.close();
        } catch {
          /* ignore */
        }
        return;
      }
      if (h.viewerConn === conn) return;
      greeted = true;
      promoteViewer(h, conn);
      return;
    }
    if (greeted && h.viewerConn === conn) handleViewerSignal(h, conn, data);
  });

  conn.on('close', () => {
    if (h.viewerConn === conn) viewerLeft(h);
  });
  conn.on('error', () => {
    if (h.viewerConn === conn) viewerLeft(h);
  });
}

function promoteViewer(h, conn) {
  const previous = h.viewerConn;
  if (previous && previous !== conn) {
    h.viewerConn = null;
    // Tell the old tab it was replaced so it stops retrying and does not
    // kick the new tab back in an endless loop.
    sendMsg(previous, { type: 'replaced' });
    setTimeout(() => {
      try {
        previous.close();
      } catch {
        /* ignore */
      }
    }, 250);
  }
  h.connectFailed = false;
  h.diag.autoRestarts = [];
  h.viewerConn = conn;
  // A fresh viewer starts with camera/mic off on both sides.
  closeHostPc(h, { stopDeviceMedia: true, resetViewerState: true });
  refreshHostChrome(h);
  if (h.sharing && h.screenStream) createHostOffer(h);
}

function viewerLeft(h) {
  const conn = h.viewerConn;
  h.viewerConn = null;
  h.connectFailed = false;
  h.diag.autoRestarts = [];
  try {
    conn?.close();
  } catch {
    /* ignore */
  }
  // Stop host camera/mic, keep capturing the screen so a reconnect is instant.
  closeHostPc(h, { stopDeviceMedia: true, resetViewerState: true });
  refreshHostChrome(h);
  if (!h.peerReady && h.peer) {
    signalDown(h, h.peer, h.signalText || 'Reconnecting room…', 400);
  }
}

function handleViewerSignal(h, conn, msg) {
  switch (msg.type) {
    case 'answer':
      handleAnswer(h, msg);
      break;
    case 'ice': {
      if (msg.from && msg.from !== 'viewer') return;
      const pc = h.pc;
      if (!pc || msg.gen !== h.pcGen || !msg.candidate) return;
      recordHostCandidate(h, msg.candidate, 'remote');
      if (!pc.remoteDescription) {
        h.iceQueue.push({ gen: msg.gen, candidate: msg.candidate });
        return;
      }
      pc.addIceCandidate(msg.candidate).catch(() => {});
      break;
    }
    case 'viewer-media': {
      h.viewerCameraOn = Boolean(msg.cameraOn);
      h.viewerMicOn = Boolean(msg.micOn);
      refreshHostStageUi(h);
      if (h.viewerMicOn) els.hostViewerVideo.play().catch(() => {});
      break;
    }
    case 'media-restart': {
      if (h.sharing && h.screenStream && h.viewerConn === conn) createHostOffer(h);
      break;
    }
    default:
      break;
  }
}

/* -------------------------------------------------------------------------- */
/*  Diagnostics                                                                */
/* -------------------------------------------------------------------------- */

function recordHostDiag(h, text) {
  const diag = h.diag;
  diag.events.push({ at: Math.round(performance.now() - diag.startedAt), text });
  if (diag.events.length > 60) diag.events.shift();
  try {
    console.debug(`[reelroom:host] ${text}`);
  } catch {
    /* ignore */
  }
}

function recordHostPeerError(h, error) {
  const text = `${error?.type || error?.name || 'error'}: ${error?.message || String(error || '')}`.slice(0, 220);
  h.diag.peerErrors.push(text);
  if (h.diag.peerErrors.length > 6) h.diag.peerErrors.shift();
  recordHostDiag(h, `signalling error: ${text}`);
}

function recordHostIceError(h, event) {
  const text = `${event?.errorCode ?? '?'} ${event?.errorText || ''} ${event?.url || ''}`.trim().slice(0, 220);
  if (!text) return;
  h.diag.iceErrors.push(text);
  if (h.diag.iceErrors.length > 6) h.diag.iceErrors.shift();
  recordHostDiag(h, `ice server error: ${text}`);
}

function recordHostCandidate(h, candidate, side) {
  const raw = typeof candidate === 'string' ? candidate : candidate?.candidate || '';
  const match = /\btyp\s+(\w+)/.exec(raw);
  const type = match ? match[1] : 'unknown';
  const bucket = side === 'local' ? h.diag.localCandidates : h.diag.remoteCandidates;
  bucket[type] = (bucket[type] || 0) + 1;
}

function formatHostCandidateCounts(bucket) {
  const entries = Object.entries(bucket || {});
  return entries.length ? entries.map(([type, count]) => `${type}:${count}`).join(' ') : 'none';
}

function captureHostPcStats(h, pc) {
  if (!pc?.getStats) return;
  pc.getStats()
    .then((report) => {
      if (!h.active) return;
      const candidates = new Map();
      const pairs = [];
      report.forEach((stat) => {
        if (stat.type === 'local-candidate' || stat.type === 'remote-candidate') {
          candidates.set(
            stat.id,
            `${stat.type === 'local-candidate' ? 'L' : 'R'}:${stat.candidateType || '?'}:${stat.protocol || '?'}`,
          );
        }
      });
      report.forEach((stat) => {
        if (stat.type !== 'candidate-pair') return;
        const local = candidates.get(stat.localCandidateId) || '?';
        const remote = candidates.get(stat.remoteCandidateId) || '?';
        pairs.push(`${stat.state || '?'}${stat.nominated ? '*' : ''}(${local}<->${remote})`);
      });
      h.diag.lastStats = pairs.length ? `pairs ${pairs.slice(0, 6).join(', ')}` : 'no candidate pairs yet';
    })
    .catch(() => {});
}

function formatHostDiagShort(h) {
  const diag = h.diag;
  const parts = [];
  if (diag.pcStates.length) parts.push(`pc ${diag.pcStates.slice(-6).join('→')}`);
  if (diag.iceStates.length) parts.push(`ice ${diag.iceStates.slice(-6).join('→')}`);
  parts.push(
    `candidates L ${formatHostCandidateCounts(diag.localCandidates)} / R ${formatHostCandidateCounts(diag.remoteCandidates)}`,
  );
  if (diag.offerErrors.length) parts.push(`offer ${diag.offerErrors.at(-1)}`);
  if (diag.answerErrors.length) parts.push(`answer ${diag.answerErrors.at(-1)}`);
  if (diag.lastStats) parts.push(`stats ${diag.lastStats}`);
  return parts.join(' · ');
}

function formatHostDiag(h) {
  const diag = h.diag;
  const lines = [];
  lines.push(`build ${APP_RELEASE} · secure ${window.isSecureContext} · turn ${diag.hadTurn ? 'yes' : 'no'}`);
  lines.push(`device: ${navigator.userAgent}`);
  lines.push(`offers: ${diag.offers}`);
  if (diag.offerErrors.length) lines.push(`offer errors: ${diag.offerErrors.slice(-2).join(' | ')}`);
  if (diag.answerErrors.length) lines.push(`answer errors: ${diag.answerErrors.slice(-2).join(' | ')}`);
  if (diag.peerErrors.length) lines.push(`signalling errors: ${diag.peerErrors.slice(-3).join(' | ')}`);
  if (diag.iceErrors.length) lines.push(`ice server errors: ${diag.iceErrors.slice(-3).join(' | ')}`);
  lines.push(`pc states: ${diag.pcStates.slice(-8).join(' → ') || 'none'}`);
  lines.push(`ice states: ${diag.iceStates.slice(-8).join(' → ') || 'none'}`);
  lines.push(
    `candidates: local ${formatHostCandidateCounts(diag.localCandidates)}; remote ${formatHostCandidateCounts(diag.remoteCandidates)}`,
  );
  lines.push(`auto restarts (15s window): ${diag.autoRestarts.length}`);
  if (diag.lastStats) lines.push(`stats: ${diag.lastStats}`);
  if (diag.events.length) {
    lines.push(
      `events: ${diag.events
        .slice(-10)
        .map((event) => `+${(event.at / 1000).toFixed(1)}s ${event.text}`)
        .join(' | ')}`,
    );
  }
  return lines.join('\n');
}

function retryHostOffer(h, pc) {
  if (!h.active || h.pc !== pc || !h.sharing || !h.viewerConn || h.viewerConn.open === false) return;
  if (pc.connectionState === 'connected') return;
  const now = performance.now();
  h.diag.autoRestarts = h.diag.autoRestarts.filter((at) => now - at < HOST_AUTO_OFFER_WINDOW_MS);
  h.diag.autoRestarts.push(now);
  if (h.diag.autoRestarts.length > MAX_HOST_AUTO_OFFERS) {
    h.connectFailed = true;
    recordHostDiag(h, 'stopped automatic offers after repeated failures');
    const detail = formatHostDiag(h);
    try {
      console.error(`[reelroom:host] media connection failed\n${detail}`);
    } catch {
      /* ignore */
    }
    refreshHostChrome(h);
    return;
  }
  recordHostDiag(h, `automatic restart #${h.diag.autoRestarts.length} (pc ${pc.connectionState})`);
  createHostOffer(h, { auto: true });
}

/* -------------------------------------------------------------------------- */
/*  Media connection                                                           */
/* -------------------------------------------------------------------------- */

async function createHostOffer(h, { auto = false } = {}) {
  if (!h.active || !h.sharing || !h.screenStream) return;
  const conn = h.viewerConn;
  if (!conn || conn.open === false) return;
  const screen = h.screenStream;
  const screenVideo = screen.getVideoTracks()[0];
  if (!screenVideo || screenVideo.readyState === 'ended') return;

  if (!auto) {
    h.connectFailed = false;
    h.diag.autoRestarts = [];
  }
  closeHostPc(h, { stopDeviceMedia: false, resetViewerState: false });
  const gen = ++h.gen;
  h.pcGen = gen;
  h.diag.offers += 1;
  recordHostDiag(h, `offer #${h.diag.offers} gen ${gen}${auto ? ' (auto)' : ''} audio=${Boolean(screen.getAudioTracks().length)}`);

  let pc;
  try {
    pc = new RTCPeerConnection({
      iceServers: h.iceServers || undefined,
      bundlePolicy: 'max-bundle',
    });
  } catch (error) {
    const text = `${error?.name || 'Error'}: ${error?.message || String(error)}`.slice(0, 320);
    h.diag.offerErrors.push(text);
    recordHostDiag(h, `RTCPeerConnection failed: ${text}`);
    toast("Couldn't start the media connection in this browser.");
    return;
  }
  h.pc = pc;

  const audioTrack = screen.getAudioTracks().find((t) => t.readyState === 'live') || null;
  const tx = [];
  // 0: movie screen video, 1: movie audio, 2: host camera, 3: host mic,
  // 4: viewer camera, 5: viewer mic. The slots never change order.
  tx.push(pc.addTransceiver(screenVideo, { direction: 'sendonly', streams: [screen] }));
  if (audioTrack) tx.push(pc.addTransceiver(audioTrack, { direction: 'sendonly', streams: [screen] }));
  else tx.push(pc.addTransceiver('audio', { direction: 'sendonly' }));
  tx.push(
    pc.addTransceiver(
      h.camTrack || 'video',
      h.camTrack ? { direction: 'sendonly', streams: [h.camStream] } : { direction: 'sendonly' },
    ),
  );
  tx.push(
    pc.addTransceiver(
      h.micTrack || 'audio',
      h.micTrack ? { direction: 'sendonly', streams: [h.micStream] } : { direction: 'sendonly' },
    ),
  );
  tx.push(pc.addTransceiver('video', { direction: 'sendrecv' }));
  tx.push(pc.addTransceiver('audio', { direction: 'sendrecv' }));
  h.tx = tx;
  applyCodecPreferences(pc);

  h.viewerStream = new MediaStream();
  els.hostViewerVideo.srcObject = h.viewerStream;
  els.hostViewerVideo.muted = h.viewerMuted;
  for (const index of [4, 5]) {
    const track = tx[index].receiver.track;
    h.viewerStream.addTrack(track);
    track.onunmute = () => {
      if (h.pc !== pc) return;
      els.hostViewerVideo.play().catch(() => {});
      refreshHostStageUi(h);
    };
  }

  pc.onicecandidate = (event) => {
    if (!event.candidate || h.pc !== pc) return;
    recordHostCandidate(h, event.candidate, 'local');
    sendMsg(conn, { type: 'ice', gen, from: 'host', candidate: event.candidate.toJSON() });
  };
  pc.onicecandidateerror = (event) => {
    if (h.pc === pc) recordHostIceError(h, event);
  };
  pc.onconnectionstatechange = () => handleHostPcState(h, pc);
  pc.oniceconnectionstatechange = () => {
    if (h.pc !== pc) return;
    h.diag.iceStates.push(pc.iceConnectionState);
    if (h.diag.iceStates.length > 20) h.diag.iceStates.shift();
    recordHostDiag(h, `ice ${pc.iceConnectionState}`);
  };

  try {
    const offer = await pc.createOffer();
    if (h.pc !== pc || h.viewerConn !== conn || !h.active) return;
    await pc.setLocalDescription({ type: 'offer', sdp: preferOpusStereo(offer.sdp) });
  } catch (error) {
    const text = `${error?.name || 'Error'}: ${error?.message || String(error)}`.slice(0, 320);
    h.diag.offerErrors.push(text);
    if (h.diag.offerErrors.length > 5) h.diag.offerErrors.shift();
    recordHostDiag(h, `offer failed: ${text}`);
    if (h.pc === pc) {
      closeHostPc(h, { stopDeviceMedia: false, resetViewerState: false });
      refreshHostChrome(h);
    }
    return;
  }
  if (h.pc !== pc || h.viewerConn !== conn || !h.active) return;

  // Encoder limits: only effective once the transceiver has parameters.
  tuneScreenSender(tx[0].sender);
  if (audioTrack) tuneAudioSender(tx[1].sender, BITRATE.movieAudio);
  if (h.camTrack) tuneCameraSender(tx[2].sender, BITRATE.camera);
  if (h.micTrack) tuneAudioSender(tx[3].sender, BITRATE.mic);

  sendMsg(conn, {
    type: 'offer',
    gen,
    sdp: pc.localDescription.sdp,
    hasAudio: Boolean(audioTrack),
  });
  sendMsg(conn, { type: 'host-media', cameraOn: Boolean(h.camTrack), micOn: Boolean(h.micTrack) });
  clearTimeout(h.pcConnectTimer);
  h.pcConnectTimer = setTimeout(() => {
    h.pcConnectTimer = null;
    if (!h.active || h.pc !== pc || pc.connectionState === 'connected') return;
    captureHostPcStats(h, pc);
    recordHostDiag(h, `connection timed out after 15s (pc ${pc.connectionState}, ice ${pc.iceConnectionState})`);
    retryHostOffer(h, pc);
  }, 15000);
  refreshHostChrome(h);
}

async function handleAnswer(h, msg) {
  const pc = h.pc;
  if (!pc || msg.gen !== h.pcGen) return;
  if (pc.signalingState !== 'have-local-offer') {
    recordHostDiag(h, `answer ignored gen ${msg.gen} (signalingState ${pc.signalingState})`);
    return;
  }
  try {
    await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    recordHostDiag(h, `answer accepted gen ${msg.gen}`);
  } catch (error) {
    const text = `${error?.name || 'Error'}: ${error?.message || String(error)}`.slice(0, 320);
    h.diag.answerErrors.push(text);
    if (h.diag.answerErrors.length > 5) h.diag.answerErrors.shift();
    recordHostDiag(h, `answer failed gen ${msg.gen}: ${text}`);
    if (h.pc === pc && h.sharing && h.viewerConn?.open) createHostOffer(h);
    return;
  }
  if (h.pc !== pc) return;
  for (const item of h.iceQueue.splice(0)) {
    if (item.gen === msg.gen) pc.addIceCandidate(item.candidate).catch(() => {});
  }
}

function handleHostPcState(h, pc) {
  if (h.pc !== pc) return;
  const state = pc.connectionState;
  h.diag.pcStates.push(state);
  if (h.diag.pcStates.length > 20) h.diag.pcStates.shift();
  recordHostDiag(h, `pc ${state} (ice ${pc.iceConnectionState})`);
  if (state === 'connected') {
    clearTimeout(h.pcDisconnectTimer);
    h.pcDisconnectTimer = null;
    clearTimeout(h.pcConnectTimer);
    h.pcConnectTimer = null;
    if (!h.statsTimer) startHostStats(h, pc);
  } else if (state === 'disconnected') {
    captureHostPcStats(h, pc);
    if (!h.pcDisconnectTimer) {
      h.pcDisconnectTimer = setTimeout(() => {
        h.pcDisconnectTimer = null;
        if (h.pc === pc && pc.connectionState !== 'connected') retryHostOffer(h, pc);
      }, 2500);
    }
  } else if (state === 'failed') {
    captureHostPcStats(h, pc);
    clearTimeout(h.pcDisconnectTimer);
    h.pcDisconnectTimer = setTimeout(() => {
      h.pcDisconnectTimer = null;
      if (h.pc === pc && pc.connectionState !== 'connected') retryHostOffer(h, pc);
    }, 300);
  }
  refreshHostChrome(h);
}

function closeHostPc(h, { stopDeviceMedia = false, resetViewerState = false } = {}) {
  clearTimeout(h.pcDisconnectTimer);
  h.pcDisconnectTimer = null;
  clearTimeout(h.pcConnectTimer);
  h.pcConnectTimer = null;
  stopHostStats(h);
  const pc = h.pc;
  h.pc = null;
  h.tx = null;
  h.iceQueue = [];
  h.statsPrev = null;
  h.statsPrevFrames = null;
  h.lastBps = null;
  h.qualityText = '';
  if (pc) {
    pc.onicecandidate = null;
    pc.onicecandidateerror = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    pc.ontrack = null;
    try {
      pc.close();
    } catch {
      /* ignore */
    }
  }
  if (h.viewerStream) {
    for (const track of h.viewerStream.getTracks()) {
      track.onunmute = null;
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    h.viewerStream = null;
  }
  try {
    els.hostViewerVideo.pause?.();
  } catch {
    /* ignore */
  }
  els.hostViewerVideo.srcObject = null;
  if (stopDeviceMedia) {
    stopHostCamera(h, { silent: true });
    stopHostMic(h, { silent: true });
  }
  if (resetViewerState) {
    h.viewerCameraOn = false;
    h.viewerMicOn = false;
  }
}

/* -------------------------------------------------------------------------- */
/*  Stats                                                                      */
/* -------------------------------------------------------------------------- */

function stopHostStats(h) {
  if (h.statsTimer) {
    clearInterval(h.statsTimer);
    h.statsTimer = null;
  }
}

function startHostStats(h, pc) {
  stopHostStats(h);
  h.statsPrev = null;
  h.statsPrevFrames = null;
  h.lastBps = null;

  const tick = async () => {
    if (!h.active || h.pc !== pc || pc.connectionState !== 'connected') return;
    let report;
    try {
      report = await pc.getStats();
    } catch {
      return;
    }
    if (h.pc !== pc || !h.active) return;
    const stat = getOutboundVideoStat(report);
    if (!stat) return;
    const now = performance.now();

    const { bps, prev } = computeBitrate(h.statsPrev, stat, now, 'bytesSent');
    h.statsPrev = prev;

    const frames = Number(stat.framesSent);
    let fps = Number(stat.framesPerSecond);
    if (
      h.statsPrevFrames &&
      now > h.statsPrevFrames.ts &&
      Number.isFinite(frames) &&
      frames >= h.statsPrevFrames.frames &&
      !(fps > 0)
    ) {
      fps = ((frames - h.statsPrevFrames.frames) * 1000) / (now - h.statsPrevFrames.ts);
    }
    h.statsPrevFrames = Number.isFinite(frames) ? { frames, ts: now } : null;
    if (bps != null) h.lastBps = bps;

    const settings = h.screenStream?.getVideoTracks?.()[0]?.getSettings?.() || {};
    const text = formatQuality({
      width: stat.frameWidth || settings.width,
      height: stat.frameHeight || settings.height,
      fps: fps > 0 ? fps : undefined,
      bps: h.lastBps,
    });
    if (text) {
      h.qualityText = text;
      updateQualityText(els.hostQuality, text);
    }
  };

  h.statsTimer = setInterval(() => {
    tick().catch(() => {});
  }, 1000);
  tick().catch(() => {});
}

/* -------------------------------------------------------------------------- */
/*  UI refresh                                                                 */
/* -------------------------------------------------------------------------- */

function setupHostDom(h) {
  document.body.classList.add('route-room');
  document.body.classList.remove('route-home', 'viewer-watching');
  els.viewHome.hidden = true;
  els.viewRoom.hidden = false;
  els.headerHomeNote.hidden = true;
  els.roomTools.hidden = false;
  els.roomCodeText.textContent = h.code;
  els.hostLobbyCode.textContent = h.code;
  els.hostLinkInput.value = inviteLink(h.code);
  els.headerCopyLabel.textContent = 'Copy link';
  els.copyLinkLabel.textContent = 'Copy link';

  els.hostLobby.hidden = false;
  els.hostStage.hidden = true;
  els.viewerPanel.hidden = true;
  els.viewerStage.hidden = true;

  els.hostPreview.srcObject = null;
  els.hostViewerVideo.srcObject = null;
  els.hostViewerVideo.muted = h.viewerMuted;
  els.hostViewerTile.hidden = true;
  els.hostViewerPlaceholder.hidden = true;
  els.hostNoAudioNotice.hidden = true;
  els.hostViewerNotice.hidden = true;
  if (els.hostDiag) {
    els.hostDiag.hidden = true;
    els.hostDiag.textContent = '';
  }
  els.hostQuality.textContent = '—';
  els.browserWarning.hidden = canHost();
  els.hostMicBtn.disabled = true;
  els.hostCameraBtn.disabled = true;
  setIcon(els.hostMicBtn, 'i-mic-off');
  setIcon(els.hostCameraBtn, 'i-video-off');
  setIcon(els.muteViewerBtn, h.viewerMuted ? 'i-volume-off' : 'i-volume');
}

function refreshHostChrome(h) {
  if (!h.active) return;
  const viewer = Boolean(h.viewerConn && h.viewerConn.open !== false);
  const pcConnected = Boolean(h.pc && h.pc.connectionState === 'connected');

  let tone = 'waiting';
  let text = 'Opening room…';
  if (!h.peerReady) {
    tone = h.signalError ? 'error' : 'waiting';
    text = h.signalText || 'Opening room…';
  } else if (!h.sharing) {
    if (viewer) {
      tone = 'ok';
      text = "She's here";
    } else {
      tone = 'waiting';
      text = 'Waiting for her';
    }
  } else if (!viewer) {
    tone = 'waiting';
    text = 'Waiting for her';
  } else if (pcConnected) {
    tone = 'ok';
    text = 'Live';
  } else if (h.connectFailed) {
    tone = 'error';
    text = "Couldn't connect";
  } else {
    tone = 'waiting';
    text = 'Connecting…';
  }
  setPill(tone, text);

  let lobbyTone = 'waiting';
  let lobbyText = h.signalText || 'Opening room…';
  if (!h.peerReady) {
    lobbyTone = h.signalError ? 'error' : 'waiting';
    lobbyText = h.signalText || 'Opening room…';
  } else if (viewer) {
    lobbyTone = 'ok';
    lobbyText = "She's in the room. Share your screen when you're ready.";
  } else {
    lobbyTone = 'waiting';
    lobbyText = "Room ready. Send her the link — she can join any time.";
  }
  if (els.hostLobbyStatus.dataset.tone !== lobbyTone) els.hostLobbyStatus.dataset.tone = lobbyTone;
  if (els.hostLobbyStatusText.textContent !== lobbyText) els.hostLobbyStatusText.textContent = lobbyText;

  els.shareBtn.disabled = !h.peerReady || h.startingShare || !canHost();
  const shareText = h.startingShare ? 'Starting…' : 'Share screen & audio';
  if (els.shareBtnText.textContent !== shareText) els.shareBtnText.textContent = shareText;

  if (h.sharing) refreshHostStageUi(h);
}

function refreshHostStageUi(h) {
  const viewer = Boolean(h.viewerConn && h.viewerConn.open !== false);
  const pc = h.pc;
  const connected = Boolean(pc && pc.connectionState === 'connected');

  let dockState = 'waiting';
  let dockLabel = 'Connecting…';
  if (!viewer) {
    dockState = 'waiting';
    dockLabel = 'Waiting for her';
  } else if (connected) {
    dockState = 'ok';
    dockLabel = 'Live with her';
  } else if (h.connectFailed) {
    dockState = 'error';
    dockLabel = "Couldn't connect";
  } else if (pc && (pc.connectionState === 'failed' || pc.connectionState === 'disconnected')) {
    dockState = 'waiting';
    dockLabel = 'Reconnecting…';
  }
  if (els.hostDockStatus.dataset.state !== dockState) els.hostDockStatus.dataset.state = dockState;
  if (els.hostDockLabel.textContent !== dockLabel) els.hostDockLabel.textContent = dockLabel;

  if (h.sharing && !viewer) {
    els.hostViewerNoticeText.textContent =
      "She hasn't joined yet. Your screen is being captured — it will appear on her phone as soon as she opens the link.";
    els.hostViewerNotice.hidden = false;
  } else if (h.sharing && viewer && !connected) {
    els.hostViewerNoticeText.textContent = h.connectFailed
      ? "Couldn't start the video connection. Stop sharing and share again. Details are shown below."
      : 'Connecting to her phone…';
    els.hostViewerNotice.hidden = false;
  } else {
    els.hostViewerNotice.hidden = true;
  }

  if (h.connectFailed && viewer && els.hostDiag) {
    const detail = formatHostDiag(h);
    if (els.hostDiag.textContent !== detail) els.hostDiag.textContent = detail;
    els.hostDiag.hidden = false;
  } else if (els.hostDiag) {
    els.hostDiag.hidden = true;
    els.hostDiag.textContent = '';
  }

  let quality = '—';
  if (viewer) {
    if (connected) quality = h.qualityText || 'Measuring…';
    else if (h.connectFailed) quality = 'Failed';
    else if (pc && pc.connectionState === 'failed') quality = 'Reconnecting…';
    else quality = 'Connecting…';
  }
  updateQualityText(els.hostQuality, quality);

  const hasAudio = Boolean(h.screenHasAudio);
  els.hostAudioPill.textContent = hasAudio ? 'Audio on' : 'No audio';
  els.hostAudioPill.dataset.tone = hasAudio ? '' : 'warning';
  els.hostNoAudioNotice.hidden = !(h.sharing && !hasAudio);

  els.hostViewerTile.hidden = !(viewer && (h.viewerCameraOn || h.viewerMicOn));
  els.hostViewerPlaceholder.hidden = h.viewerCameraOn;
  els.muteViewerBtn.setAttribute('aria-pressed', h.viewerMuted ? 'true' : 'false');
  els.muteViewerBtn.setAttribute('aria-label', h.viewerMuted ? 'Unmute her microphone' : 'Mute her microphone');
  els.muteViewerBtn.title = h.viewerMuted ? 'Unmute her' : 'Mute her';
  setIcon(els.muteViewerBtn, h.viewerMuted ? 'i-volume-off' : 'i-volume');
  els.hostViewerVideo.muted = h.viewerMuted;

  setIcon(els.hostCameraBtn, h.camTrack ? 'i-video' : 'i-video-off');
  els.hostCameraBtn.setAttribute('aria-pressed', h.camTrack ? 'true' : 'false');
  els.hostCameraBtn.disabled = !viewer || h.camBusy;
  els.hostCameraBtn.title = h.camTrack ? 'Turn your camera off' : 'Turn your camera on';
  els.hostCameraBtn.classList.toggle('is-busy', h.camBusy);

  setIcon(els.hostMicBtn, h.micTrack ? 'i-mic' : 'i-mic-off');
  els.hostMicBtn.setAttribute('aria-pressed', h.micTrack ? 'true' : 'false');
  els.hostMicBtn.disabled = !viewer || h.micBusy;
  els.hostMicBtn.title = h.micTrack ? 'Turn your microphone off' : 'Turn your microphone on';
  els.hostMicBtn.classList.toggle('is-busy', h.micBusy);
}

function showHostStage(h) {
  els.viewHome.hidden = true;
  els.viewRoom.hidden = false;
  els.hostLobby.hidden = true;
  els.hostStage.hidden = false;
  els.viewerPanel.hidden = true;
  els.viewerStage.hidden = true;
}

function showHostLobby(h) {
  els.viewHome.hidden = true;
  els.viewRoom.hidden = false;
  els.hostLobby.hidden = false;
  els.hostStage.hidden = true;
  els.viewerPanel.hidden = true;
  els.viewerStage.hidden = true;
  if (els.hostDiag) {
    els.hostDiag.hidden = true;
    els.hostDiag.textContent = '';
  }
}

/* -------------------------------------------------------------------------- */
/*  Sharing                                                                    */
/* -------------------------------------------------------------------------- */

async function startShare(h) {
  if (!h.active || h.sharing || h.startingShare) return;
  if (!h.peerReady) {
    toast('The room is still connecting. One moment…');
    return;
  }
  h.startingShare = true;
  refreshHostChrome(h);

  let stream;
  try {
    stream = await captureScreen();
  } catch (error) {
    h.startingShare = false;
    if (!h.active) return;
    refreshHostChrome(h);
    const name = error?.name;
    if (name === 'NotAllowedError' || name === 'AbortError') toast('Screen sharing was cancelled.');
    else if (name === 'NotSupportedError') toast('Screen sharing needs desktop Chrome or Edge.');
    else if (name === 'NotFoundError') toast('No screen was available to share.');
    else toast("Couldn't start screen sharing. Please try again.");
    return;
  }
  h.startingShare = false;
  if (!h.active) {
    stopStream(stream);
    return;
  }

  h.screenStream = stream;
  h.screenHasAudio = stream.getAudioTracks().some((track) => track.readyState === 'live');
  h.sharing = true;

  els.hostPreview.srcObject = stream;
  els.hostPreview.play().catch(() => {});

  const videoTrack = stream.getVideoTracks()[0];
  if (videoTrack) {
    videoTrack.addEventListener('ended', () => {
      // The browser's "Stop sharing" bar or the shared surface went away.
      if (h.active && h.screenStream === stream) stopSharing(h);
    });
  }
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      if (!h.active || h.screenStream !== stream) return;
      h.screenHasAudio = false;
      refreshHostChrome(h);
    });
  }

  showHostStage(h);
  refreshHostChrome(h);
  if (h.viewerConn?.open !== false && h.viewerConn) createHostOffer(h);
}

function stopSharing(h) {
  if (!h.active || !h.sharing) return;
  const stream = h.screenStream;
  h.sharing = false;
  h.screenStream = null;
  h.screenHasAudio = false;
  h.connectFailed = false;
  h.diag.autoRestarts = [];
  sendMsg(h.viewerConn, { type: 'share-stop' });
  closeHostPc(h, { stopDeviceMedia: true, resetViewerState: true });
  stopStream(stream);
  try {
    els.hostPreview.pause?.();
  } catch {
    /* ignore */
  }
  els.hostPreview.srcObject = null;
  showHostLobby(h);
  refreshHostChrome(h);
}

/* -------------------------------------------------------------------------- */
/*  Camera / mic / mute                                                        */
/* -------------------------------------------------------------------------- */

function sendHostMedia(h) {
  sendMsg(h.viewerConn, { type: 'host-media', cameraOn: Boolean(h.camTrack), micOn: Boolean(h.micTrack) });
}

function stopHostCamera(h) {
  const had = Boolean(h.camTrack || h.camStream);
  const sender = h.tx?.[2]?.sender;
  if (sender) sender.replaceTrack(null).catch(() => {});
  stopStream(h.camStream);
  h.camStream = null;
  h.camTrack = null;
  return had;
}

function stopHostMic(h) {
  const had = Boolean(h.micTrack || h.micStream);
  const sender = h.tx?.[3]?.sender;
  if (sender) sender.replaceTrack(null).catch(() => {});
  stopStream(h.micStream);
  h.micStream = null;
  h.micTrack = null;
  return had;
}

async function toggleHostCamera(h) {
  if (!h.active || !h.sharing || h.camBusy) return;
  if (h.camTrack) {
    stopHostCamera(h);
    refreshHostStageUi(h);
    refreshHostChrome(h);
    sendHostMedia(h);
    return;
  }
  const conn = h.viewerConn;
  if (!conn || conn.open === false) return;
  h.camBusy = true;
  refreshHostStageUi(h);

  let stream;
  try {
    stream = await captureCamera({ width: 1280, height: 720, frameRate: 30 });
  } catch (error) {
    h.camBusy = false;
    if (h.active) {
      toast(cameraErrorMessage(error));
      refreshHostStageUi(h);
      refreshHostChrome(h);
    }
    return;
  }
  h.camBusy = false;
  if (!h.active || !h.sharing || h.viewerConn !== conn) {
    stopStream(stream);
    if (h.active) {
      refreshHostStageUi(h);
      refreshHostChrome(h);
    }
    return;
  }
  const track = stream.getVideoTracks()[0];
  if (!track) {
    stopStream(stream);
    refreshHostStageUi(h);
    refreshHostChrome(h);
    return;
  }

  h.camStream = stream;
  h.camTrack = track;
  let restart = false;
  const sender = h.tx?.[2]?.sender;
  if (sender) {
    try {
      await sender.replaceTrack(track);
      tuneCameraSender(sender, BITRATE.camera);
    } catch {
      restart = true;
    }
  }
  if (h.camTrack !== track || !h.active || !h.sharing) return;
  track.addEventListener('ended', () => {
    if (h.camTrack !== track || !h.active) return;
    stopHostCamera(h);
    refreshHostStageUi(h);
    refreshHostChrome(h);
    sendHostMedia(h);
  });
  refreshHostStageUi(h);
  refreshHostChrome(h);
  sendHostMedia(h);
  if (restart && h.pc && h.viewerConn?.open) createHostOffer(h);
}

async function toggleHostMic(h) {
  if (!h.active || !h.sharing || h.micBusy) return;
  if (h.micTrack) {
    stopHostMic(h);
    refreshHostStageUi(h);
    refreshHostChrome(h);
    sendHostMedia(h);
    return;
  }
  const conn = h.viewerConn;
  if (!conn || conn.open === false) return;
  h.micBusy = true;
  refreshHostStageUi(h);

  let stream;
  try {
    stream = await captureMic();
  } catch (error) {
    h.micBusy = false;
    if (h.active) {
      toast(micErrorMessage(error));
      refreshHostStageUi(h);
      refreshHostChrome(h);
    }
    return;
  }
  h.micBusy = false;
  if (!h.active || !h.sharing || h.viewerConn !== conn) {
    stopStream(stream);
    if (h.active) {
      refreshHostStageUi(h);
      refreshHostChrome(h);
    }
    return;
  }
  const track = stream.getAudioTracks()[0];
  if (!track) {
    stopStream(stream);
    refreshHostStageUi(h);
    refreshHostChrome(h);
    return;
  }

  h.micStream = stream;
  h.micTrack = track;
  let restart = false;
  const sender = h.tx?.[3]?.sender;
  if (sender) {
    try {
      await sender.replaceTrack(track);
      tuneAudioSender(sender, BITRATE.mic);
    } catch {
      restart = true;
    }
  }
  if (h.micTrack !== track || !h.active || !h.sharing) return;
  track.addEventListener('ended', () => {
    if (h.micTrack !== track || !h.active) return;
    stopHostMic(h);
    refreshHostStageUi(h);
    refreshHostChrome(h);
    sendHostMedia(h);
  });
  refreshHostStageUi(h);
  refreshHostChrome(h);
  sendHostMedia(h);
  if (restart && h.pc && h.viewerConn?.open) createHostOffer(h);
}

function toggleViewerMute(h) {
  h.viewerMuted = !h.viewerMuted;
  try {
    localStorage.setItem('reelroom:viewerMuted', h.viewerMuted ? '1' : '0');
  } catch {
    /* private mode */
  }
  els.hostViewerVideo.muted = h.viewerMuted;
  if (!h.viewerMuted) els.hostViewerVideo.play().catch(() => {});
  refreshHostStageUi(h);
}

function bindHostUi(h) {
  const { signal } = h.abort;
  els.shareBtn.addEventListener('click', () => startShare(h), { signal });
  els.hostStopBtn.addEventListener('click', () => stopSharing(h), { signal });
  els.hostCameraBtn.addEventListener('click', () => toggleHostCamera(h), { signal });
  els.hostMicBtn.addEventListener('click', () => toggleHostMic(h), { signal });
  els.muteViewerBtn.addEventListener('click', () => toggleViewerMute(h), { signal });
  const selectLink = () => els.hostLinkInput.select();
  els.hostLinkInput.addEventListener('focus', selectLink, { signal });
  els.hostLinkInput.addEventListener('click', selectLink, { signal });
  els.hostViewerVideo.addEventListener(
    'click',
    () => {
      els.hostViewerVideo.play().catch(() => {});
    },
    { signal },
  );
}
