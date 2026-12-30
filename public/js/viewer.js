// Viewer side (her phone): joins as a random PeerJS peer, sends `hello`,
// answers the host's offers, plays the movie and optionally shares her
// camera / mic back. One `viewer` object per room visit.

import {
  APP_RELEASE,
  BITRATE,
  cameraErrorMessage,
  computeBitrate,
  formatQuality,
  hasTurnServer,
  hostPeerId,
  micErrorMessage,
  pickInboundMovieStat,
  preferOpusStereo,
} from './core.js?v=6';
import {
  applyCodecPreferences,
  captureCamera,
  captureMic,
  stopStream,
  tuneAudioSender,
  tuneCameraSender,
} from './rtc.js?v=6';
import {
  $,
  copyText,
  destroyPeer,
  exitFullscreenIfAny,
  sendMsg,
  setIcon,
  setPill,
  toast,
  updateQualityText,
} from './ui.js?v=6';

const els = {
  viewHome: $('viewHome'),
  viewRoom: $('viewRoom'),
  headerHomeNote: $('headerHomeNote'),
  roomTools: $('roomTools'),
  roomCodeText: $('roomCodeText'),
  headerCopyLabel: $('headerCopyLabel'),

  viewerPanel: $('viewerPanel'),
  viewerCard: $('viewerCard'),
  viewerEyebrow: $('viewerEyebrow'),
  viewerTitle: $('viewerTitle'),
  viewerText: $('viewerText'),
  viewerErrorActions: $('viewerErrorActions'),
  viewerRetryBtn: $('viewerRetryBtn'),
  viewerCopyDiagBtn: $('viewerCopyDiagBtn'),
  viewerDiag: $('viewerDiag'),
  viewerTip: $('viewerTip'),

  viewerStage: $('viewerStage'),
  viewerMovie: $('viewerMovie'),
  viewerBuffering: $('viewerBuffering'),
  viewerBufferingText: $('viewerBufferingText'),
  viewerHostCameraTile: $('viewerHostCameraTile'),
  viewerHostCam: $('viewerHostCam'),
  viewerHostCamPlaceholder: $('viewerHostCamPlaceholder'),
  tapOverlay: $('tapOverlay'),
  viewerLivePill: $('viewerLivePill'),
  viewerLiveText: $('viewerLiveText'),
  viewerQuality: $('viewerQuality'),
  viewerNoAudioNotice: $('viewerNoAudioNotice'),
  viewerControls: $('viewerControls'),
  viewerCamBtn: $('viewerCamBtn'),
  viewerMicBtn: $('viewerMicBtn'),
  viewerMuteBtn: $('viewerMuteBtn'),
  viewerFullscreenBtn: $('viewerFullscreenBtn'),
  viewerLeaveBtn: $('viewerLeaveBtn'),
  viewerHostVoice: $('viewerHostVoice'),
};

const MAX_ATTEMPTS = 4;
const RETRY_DELAYS = [1000, 1600, 2400];
const DEFAULT_TIP = 'Tip: keep this page open — the movie starts the moment they share.';
const OFFER_TIMEOUT_MS = 4500;
const MAX_MEDIA_RESTARTS = 5;
const MEDIA_RESTART_WINDOW_MS = 15000;

export function startViewer(code, getIceServers, options = {}) {
  const v = {
    role: 'viewer',
    active: true,
    code,
    iceServers: null,
    abort: new AbortController(),
    onLeave: typeof options.onLeave === 'function' ? options.onLeave : () => {},

    // Signalling / transport
    peer: null,
    conn: null,
    connOpen: false,
    attempts: 0,
    everConnected: false,
    retryTimer: null,
    attemptTimer: null,
    offerTimeout: null,
    // phase: joining | waiting-host | idle | watching | reconnecting | error
    phase: 'joining',

    // Media connection
    gen: 0,
    pc: null,
    pcGen: 0,
    tx: null,
    iceQueue: [],
    pcRestartTimer: null,
    connectTimer: null,
    mediaRestartTimeout: null,
    reconnecting: false,
    remoteMovie: null,
    remoteHostVoice: null,
    movieTrack: null,

    // Local devices
    camStream: null,
    camTrack: null,
    micStream: null,
    micTrack: null,
    camBusy: false,
    micBusy: false,

    // UI state
    watching: false,
    muted: false,
    hostCameraOn: false,
    hostMicOn: false,
    wakeLock: null,
    controlsTimer: null,

    // Stats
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
      peerErrors: [],
      iceErrors: [],
      pcStates: [],
      iceStates: [],
      localCandidates: {},
      remoteCandidates: {},
      restarts: [],
      transportDrops: 0,
      hadTurn: false,
      lastStats: '',
    },
  };

  setupViewerDom(v);
  bindViewerUi(v);
  refreshViewerHostTile(v);
  updateViewerControls(v);
  v.phase = 'joining';
  setViewerPanel(v, 'loading', {
    title: 'Joining room…',
    text: 'Looking for the host. This only takes a second.',
  });
  setPill('waiting', 'Connecting…');

  getIceServers()
    .then((servers) => {
      if (!v.active) return;
      v.iceServers = servers || [];
      v.diag.hadTurn = hasTurnServer(v.iceServers);
      beginConnectAttempt(v);
    })
    .catch(() => {
      if (!v.active) return;
      v.iceServers = [];
      beginConnectAttempt(v);
    });

  return v;
}

export function destroyViewer(v) {
  if (!v || !v.active) return;
  v.active = false;
  v.abort?.abort();
  clearTimeout(v.retryTimer);
  v.retryTimer = null;
  clearTimeout(v.offerTimeout);
  v.offerTimeout = null;
  teardownTransport(v);
  closeViewerPc(v, { stopLocalMedia: true });
  stopControlsTimer(v);
  releaseWakeLock(v);
  exitFullscreenIfAny();
  try {
    els.viewerMovie.pause();
    els.viewerHostVoice.pause();
  } catch {
    /* ignore */
  }
  els.viewerMovie.srcObject = null;
  els.viewerHostVoice.srcObject = null;
  els.viewerHostCam.srcObject = null;
  els.tapOverlay.hidden = true;
  els.viewerStage.hidden = true;
  els.viewerPanel.hidden = true;
  els.viewerNoAudioNotice.hidden = true;
  document.body.classList.remove('viewer-watching');
}

/* -------------------------------------------------------------------------- */
/*  Diagnostics                                                                */
/* -------------------------------------------------------------------------- */

function recordViewerDiag(v, text) {
  const diag = v.diag;
  diag.events.push({ at: Math.round(performance.now() - diag.startedAt), text });
  if (diag.events.length > 60) diag.events.shift();
  try {
    console.debug(`[reelroom:viewer] ${text}`);
  } catch {
    /* ignore */
  }
}

function recordViewerCandidate(v, candidate, side) {
  const raw = typeof candidate === 'string' ? candidate : candidate?.candidate || '';
  const match = /\btyp\s+(\w+)/.exec(raw);
  const type = match ? match[1] : 'unknown';
  const bucket = side === 'local' ? v.diag.localCandidates : v.diag.remoteCandidates;
  bucket[type] = (bucket[type] || 0) + 1;
}

function formatCandidateCounts(bucket) {
  const entries = Object.entries(bucket || {});
  return entries.length ? entries.map(([type, count]) => `${type}:${count}`).join(' ') : 'none';
}

function captureViewerPcStats(v, pc) {
  if (!pc?.getStats) return;
  pc.getStats()
    .then((report) => {
      if (!v.active) return;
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
      v.diag.lastStats = pairs.length ? `pairs ${pairs.slice(0, 6).join(', ')}` : 'no candidate pairs yet';
    })
    .catch(() => {});
}

function formatViewerDiag(v) {
  const diag = v.diag;
  const lines = [];
  lines.push(`build ${APP_RELEASE} · secure ${window.isSecureContext} · turn ${diag.hadTurn ? 'yes' : 'no'}`);
  lines.push(`device: ${navigator.userAgent}`);
  lines.push(`offers: ${diag.offers}`);
  if (diag.offerErrors.length) lines.push(`offer errors: ${diag.offerErrors.slice(-2).join(' | ')}`);
  if (diag.peerErrors.length) lines.push(`signalling errors: ${diag.peerErrors.slice(-3).join(' | ')}`);
  if (diag.iceErrors.length) lines.push(`ice server errors: ${diag.iceErrors.slice(-3).join(' | ')}`);
  lines.push(`pc states: ${diag.pcStates.slice(-8).join(' → ') || 'none'}`);
  lines.push(`ice states: ${diag.iceStates.slice(-8).join(' → ') || 'none'}`);
  lines.push(
    `candidates: local ${formatCandidateCounts(diag.localCandidates)}; remote ${formatCandidateCounts(diag.remoteCandidates)}`,
  );
  lines.push(`media restarts (15s window): ${diag.restarts.length}; transport drops: ${diag.transportDrops}`);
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

function showViewerDiag(v, detail) {
  els.viewerDiag.textContent = detail;
  els.viewerDiag.hidden = false;
  els.viewerCopyDiagBtn.hidden = false;
}

function resetViewerDiag(v) {
  const diag = v.diag;
  diag.startedAt = performance.now();
  diag.events = [];
  diag.offers = 0;
  diag.offerErrors = [];
  diag.peerErrors = [];
  diag.iceErrors = [];
  diag.pcStates = [];
  diag.iceStates = [];
  diag.localCandidates = {};
  diag.remoteCandidates = {};
  diag.restarts = [];
  diag.transportDrops = 0;
  diag.lastStats = '';
}

function recordViewerPeerError(v, error) {
  const text = `${error?.type || error?.name || 'error'}: ${error?.message || String(error || '')}`.slice(0, 220);
  v.diag.peerErrors.push(text);
  if (v.diag.peerErrors.length > 6) v.diag.peerErrors.shift();
  recordViewerDiag(v, `signalling error: ${text}`);
}

function recordViewerIceError(v, event) {
  const text = `${event?.errorCode ?? '?'} ${event?.errorText || ''} ${event?.url || ''}`.trim().slice(0, 220);
  if (!text) return;
  v.diag.iceErrors.push(text);
  if (v.diag.iceErrors.length > 6) v.diag.iceErrors.shift();
  recordViewerDiag(v, `ice server error: ${text}`);
}

function showViewerMediaFailure(v) {
  if (!v.active) return;
  recordViewerDiag(v, 'stopped retrying after repeated media failures');
  const detail = formatViewerDiag(v);
  try {
    console.error(`[reelroom:viewer] media connection failed\n${detail}`);
  } catch {
    /* ignore */
  }
  v.phase = 'error';
  closeViewerPc(v, { stopLocalMedia: true });
  setViewerPanel(v, 'error', {
    title: 'Video connection failed',
    text: 'The video connection kept dropping. Make sure both devices have internet, then tap Try again. If it still fails, send the details below.',
  });
  setPill('error', 'Connection failed');
  els.viewerRetryBtn.hidden = false;
  showViewerDiag(v, detail);
}

/* -------------------------------------------------------------------------- */
/*  Transport (PeerJS DataConnection)                                          */
/* -------------------------------------------------------------------------- */

function teardownTransport(v) {
  clearTimeout(v.retryTimer);
  v.retryTimer = null;
  clearTimeout(v.attemptTimer);
  v.attemptTimer = null;
  clearTimeout(v.offerTimeout);
  v.offerTimeout = null;
  const conn = v.conn;
  const peer = v.peer;
  v.conn = null;
  v.peer = null;
  try {
    conn?.close();
  } catch {
    /* ignore */
  }
  destroyPeer(peer);
}

function beginConnectAttempt(v) {
  if (!v.active) return;
  clearTimeout(v.retryTimer);
  v.retryTimer = null;
  teardownTransport(v);

  let peer;
  try {
    peer = new Peer({ debug: 0, config: v.iceServers ? { iceServers: v.iceServers } : undefined });
  } catch {
    onTransportLost(v);
    return;
  }
  v.peer = peer;
  v.attemptTimer = setTimeout(() => {
    v.attemptTimer = null;
    if (v.peer === peer && !v.connOpen) onTransportLost(v);
  }, 12000);

  peer.on('open', () => {
    if (v.peer !== peer || !v.active) return;
    let conn;
    try {
      // PeerJS's default (binary) serialization chunks messages above ~16 KB,
      // which offers with six transceivers and trickled ICE can exceed. Its
      // JSON channel refuses those outright, so the reliable DataConnection
      // uses the default chunked serialization and still carries plain objects.
      conn = peer.connect(hostPeerId(v.code), { reliable: true });
    } catch {
      onTransportLost(v);
      return;
    }
    v.conn = conn;
    conn.on('open', () => {
      if (v.conn !== conn || v.peer !== peer || !v.active) return;
      onViewerConnected(v, conn);
    });
    conn.on('data', (data) => {
      if (v.conn !== conn || !v.active) return;
      handleHostMessage(v, data);
    });
    conn.on('close', () => {
      if (v.conn === conn) onTransportLost(v);
    });
    conn.on('error', (err) => {
      if (v.conn === conn) {
        recordViewerPeerError(v, err);
        onTransportLost(v);
      }
    });
  });

  peer.on('error', (err) => {
    if (v.peer !== peer || !v.active) return;
    recordViewerPeerError(v, err);
    if (v.connOpen) {
      // The call rides on the DataConnection; just try to restore signalling.
      try {
        peer.reconnect?.();
      } catch {
        /* ignore */
      }
      return;
    }
    const type = String(err?.type || '');
    if (type === 'browser-incompatible') {
      tearDownForFatal(v);
      return;
    }
    onTransportLost(v);
  });

  peer.on('disconnected', () => {
    if (v.peer !== peer || !v.active) return;
    if (v.connOpen) {
      try {
        peer.reconnect?.();
      } catch {
        /* ignore */
      }
      return;
    }
    onTransportLost(v);
  });
}

function tearDownForFatal(v) {
  clearTimeout(v.retryTimer);
  v.retryTimer = null;
  teardownTransport(v);
  closeViewerPc(v, { stopLocalMedia: true });
  v.connOpen = false;
  v.phase = 'error';
  setViewerPanel(v, 'error', {
    title: 'Browser not supported',
    text: 'This browser cannot make the connection. Open this room link in Chrome on Android (or desktop Chrome / Edge).',
  });
  setPill('error', 'Unsupported');
  els.viewerRetryBtn.hidden = true;
}

function onViewerConnected(v, conn) {
  clearTimeout(v.attemptTimer);
  v.attemptTimer = null;
  v.attempts = 0;
  const returning = v.everConnected;
  v.everConnected = true;
  v.connOpen = true;
  recordViewerDiag(v, returning ? 'data connection re-opened' : 'data connection opened');
  // A fresh DataConnection only carries offers created after this hello. Reset
  // the generation floor so a reloaded host (whose counter restarts at 1) works.
  v.gen = 0;
  sendMsg(conn, { type: 'hello', version: 1 });

  if (v.watching) {
    // We kept the full-screen stage up while reconnecting.
    v.phase = 'reconnecting';
    v.reconnecting = true;
    showViewerBuffering(v, 'Reconnected — waiting for the movie…');
    setViewerLive('reconnecting', 'Reconnecting…');
    els.tapOverlay.hidden = true;
    scheduleOfferTimeout(v);
    return;
  }

  v.phase = 'idle';
  if (returning) {
    setViewerPanel(v, 'waiting', {
      title: 'Back in the room',
      text: `You're connected again. The movie will start here as soon as the host shares.`,
    });
  } else {
    setViewerPanel(v, 'waiting', {
      title: 'Waiting for the movie…',
      text: `You're in Room ${v.code}. The movie will appear here the moment the host shares their screen.`,
    });
  }
  setPill('ok', 'In the room');
}

function scheduleOfferTimeout(v) {
  clearTimeout(v.offerTimeout);
  v.offerTimeout = setTimeout(() => {
    v.offerTimeout = null;
    if (!v.active || v.connOpen !== true || v.phase !== 'reconnecting' || !v.watching) return;
    // Reconnected fine, but the host isn't sharing (anymore).
    closeViewerPc(v, { stopLocalMedia: true });
    v.phase = 'idle';
    setViewerPanel(v, 'waiting', {
      title: 'Waiting for the host to share',
      text: `You're in Room ${v.code}. The movie will start again here when they share their screen.`,
    });
    setPill('ok', 'In the room');
  }, OFFER_TIMEOUT_MS);
}

/**
 * Any transport failure: the peer could not connect, peer-unavailable, or an
 * established DataConnection closed. Tears everything down and schedules a
 * retry until MAX_ATTEMPTS is reached.
 */
function onTransportLost(v) {
  if (!v.active || v.phase === 'error' || v.retryTimer) return;
  v.diag.transportDrops += 1;
  recordViewerDiag(v, `transport lost (phase ${v.phase}, attempts ${v.attempts + 1})`);
  const everConnected = v.everConnected;
  const keepStage = v.watching;
  teardownTransport(v);
  closeViewerPc(v, { stopLocalMedia: true });
  v.connOpen = false;
  v.attempts += 1;

  if (v.attempts >= MAX_ATTEMPTS) {
    showViewerError(v, everConnected ? 'lost' : 'notfound');
    return;
  }

  if (keepStage) {
    v.phase = 'reconnecting';
    v.reconnecting = true;
    showViewerBuffering(v, 'Reconnecting…');
    setViewerLive('reconnecting', 'Reconnecting…');
    els.tapOverlay.hidden = true;
  } else if (everConnected) {
    v.phase = 'reconnecting';
    setViewerPanel(v, 'loading', { title: 'Reconnecting…', text: 'Trying to get back to the host.' });
    setPill('waiting', 'Reconnecting…');
  } else {
    v.phase = 'waiting-host';
    setViewerPanel(v, 'waiting', {
      title: 'Waiting for the host…',
      text: `Looking for Room ${v.code}. It will open the moment the host starts the room.`,
    });
    setPill('waiting', 'Waiting for host');
  }

  const delay = RETRY_DELAYS[Math.min(v.attempts - 1, RETRY_DELAYS.length - 1)];
  v.retryTimer = setTimeout(() => {
    v.retryTimer = null;
    if (!v.active) return;
    beginConnectAttempt(v);
  }, delay);
}

function showViewerError(v, kind) {
  recordViewerDiag(v, `stopped reconnecting (${kind})`);
  const detail = formatViewerDiag(v);
  v.phase = 'error';
  clearTimeout(v.retryTimer);
  v.retryTimer = null;
  els.viewerRetryBtn.hidden = false;
  if (kind === 'lost') {
    setViewerPanel(v, 'error', {
      title: 'Connection lost',
      text: `We couldn't get back to the host of Room ${v.code}. Check your connection and try again.`,
    });
    setPill('error', 'Disconnected');
  } else {
    setViewerPanel(v, 'error', {
      title: 'Room not found',
      text: `We couldn't reach the host of Room ${v.code}. Make sure they've opened the room, then try again.`,
    });
    setPill('error', 'Offline');
  }
  showViewerDiag(v, detail);
}

function retryViewer(v) {
  if (!v.active || v.phase !== 'error') return;
  v.attempts = 0;
  resetViewerDiag(v);
  recordViewerDiag(v, 'manual retry');
  els.viewerRetryBtn.hidden = false;
  clearTimeout(v.retryTimer);
  v.retryTimer = null;
  teardownTransport(v);
  closeViewerPc(v, { stopLocalMedia: true });
  v.connOpen = false;
  if (v.everConnected) {
    v.phase = 'reconnecting';
    setViewerPanel(v, 'loading', { title: 'Reconnecting…', text: 'Trying to get back to the host.' });
    setPill('waiting', 'Reconnecting…');
  } else {
    v.phase = 'joining';
    setViewerPanel(v, 'loading', {
      title: 'Joining room…',
      text: 'Looking for the host. This only takes a second.',
    });
    setPill('waiting', 'Connecting…');
  }
  beginConnectAttempt(v);
}

/* -------------------------------------------------------------------------- */
/*  Messages from the host                                                     */
/* -------------------------------------------------------------------------- */

function handleHostMessage(v, msg) {
  if (!v.active || !msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'offer':
      handleOffer(v, msg).catch(() => {});
      break;
    case 'ice':
      if (msg.from && msg.from !== 'host') return;
      if (!msg.candidate) return;
      enqueueOrAddRemoteIce(v, msg);
      break;
    case 'host-media':
      v.hostCameraOn = Boolean(msg.cameraOn);
      v.hostMicOn = Boolean(msg.micOn);
      refreshViewerHostTile(v);
      if (v.hostMicOn && v.watching) tryPlayViewerMedia(v);
      if (v.hostCameraOn && v.watching) els.viewerHostCam.play().catch(() => {});
      break;
    case 'share-stop':
      if (v.watching) onShareStopped(v);
      break;
    case 'replaced':
      onViewerReplaced(v);
      break;
    default:
      break;
  }
}

function onViewerReplaced(v) {
  if (!v.active) return;
  recordViewerDiag(v, 'replaced by another viewer tab');
  clearTimeout(v.retryTimer);
  v.retryTimer = null;
  teardownTransport(v);
  closeViewerPc(v, { stopLocalMedia: true });
  v.connOpen = false;
  v.phase = 'error';
  setViewerPanel(v, 'error', {
    title: 'Room open in another tab',
    text: `Room ${v.code} is already open in another tab or window. Only one viewer can watch at a time — close the other one, then tap Try again.`,
  });
  setPill('error', 'Opened elsewhere');
  els.viewerRetryBtn.hidden = false;
}

function enqueueOrAddRemoteIce(v, msg) {
  const pc = v.pc;
  if (!pc) return;
  if (Number(msg.gen) !== v.pcGen) return;
  recordViewerCandidate(v, msg.candidate, 'remote');
  if (!pc.remoteDescription) {
    v.iceQueue.push({ gen: Number(msg.gen), candidate: msg.candidate });
    return;
  }
  pc.addIceCandidate(msg.candidate).catch(() => {});
}

function onShareStopped(v) {
  closeViewerPc(v, { stopLocalMedia: true });
  v.hostCameraOn = false;
  v.hostMicOn = false;
  refreshViewerHostTile(v);
  v.phase = 'idle';
  setViewerPanel(v, 'waiting', {
    title: 'The host stopped sharing',
    text: `You're still in the room. The movie will start again here when they share.`,
  });
  setPill('ok', 'In the room');
}

/* -------------------------------------------------------------------------- */
/*  Media connection                                                           */
/* -------------------------------------------------------------------------- */

async function handleOffer(v, msg) {
  if (!v.active) return;
  const gen = Number(msg.gen);
  if (!Number.isFinite(gen) || gen <= v.gen) return;
  v.gen = gen;
  const conn = v.conn;
  if (!conn || conn.open === false) return;
  v.diag.offers += 1;
  recordViewerDiag(v, `offer #${v.diag.offers} gen ${gen} received (audio=${msg.hasAudio !== false})`);

  clearTimeout(v.offerTimeout);
  v.offerTimeout = null;

  // Replace any previous connection. Local camera/mic tracks (if they are
  // still on, e.g. after a media-restart) are re-attached to the new one.
  closeViewerPc(v, { stopLocalMedia: false });

  v.phase = 'watching';
  v.reconnecting = false;
  v.hasAudio = msg.hasAudio !== false;
  v.hostCameraOn = false;
  v.hostMicOn = false;
  refreshViewerHostTile(v);
  showViewerStage(v);
  showViewerBuffering(v, 'Tuning in…');
  setViewerLive('connecting', 'Connecting');
  els.viewerNoAudioNotice.hidden = v.hasAudio;
  els.tapOverlay.hidden = true;
  els.viewerQuality.textContent = 'Connecting…';
  updateViewerControls(v);
  resetControlsTimer(v);

  let pc;
  try {
    pc = new RTCPeerConnection({
      iceServers: v.iceServers || undefined,
      bundlePolicy: 'max-bundle',
    });
  } catch {
    toast("Couldn't start playback on this browser.");
    onTransportLost(v);
    return;
  }
  v.pc = pc;
  v.pcGen = gen;
  v.iceQueue = [];
  v.qualityText = '';

  pc.onicecandidate = (event) => {
    if (!event.candidate || v.pc !== pc) return;
    recordViewerCandidate(v, event.candidate, 'local');
    sendMsg(conn, { type: 'ice', gen, from: 'viewer', candidate: event.candidate.toJSON() });
  };
  pc.onconnectionstatechange = () => handleViewerPcState(v, pc);
  pc.oniceconnectionstatechange = () => {
    if (v.pc !== pc) return;
    v.diag.iceStates.push(pc.iceConnectionState);
    if (v.diag.iceStates.length > 20) v.diag.iceStates.shift();
    recordViewerDiag(v, `ice ${pc.iceConnectionState}`);
  };
  pc.onicecandidateerror = (event) => {
    if (v.pc === pc) recordViewerIceError(v, event);
  };

  try {
    await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
    if (v.pc !== pc || !v.active) return;
    const tx = pc.getTransceivers();
    if (tx.length < 6) throw new Error('Unexpected transceiver layout');
    v.tx = tx;

    wireViewerRemoteTracks(v, pc, tx);

    // Slots 4 and 5 are ours to send on. Keep them sendrecv so camera / mic
    // can be attached later with replaceTrack() and no renegotiation.
    tx[4].direction = 'sendrecv';
    tx[5].direction = 'sendrecv';
    if (v.camTrack) await tx[4].sender.replaceTrack(v.camTrack).catch(() => {});
    if (v.micTrack) await tx[5].sender.replaceTrack(v.micTrack).catch(() => {});
    if (v.pc !== pc) return;

    for (const item of v.iceQueue.splice(0)) {
      if (item.gen === gen) pc.addIceCandidate(item.candidate).catch(() => {});
    }

    applyCodecPreferences(pc);
    const answer = await pc.createAnswer();
    if (v.pc !== pc) return;
    await pc.setLocalDescription({ type: 'answer', sdp: preferOpusStereo(answer.sdp) });
    if (v.pc !== pc) return;

    tuneCameraSender(tx[4].sender, BITRATE.viewerCamera);
    tuneAudioSender(tx[5].sender, BITRATE.mic);

    sendMsg(conn, { type: 'answer', gen, sdp: pc.localDescription.sdp });
    clearTimeout(v.connectTimer);
    v.connectTimer = setTimeout(() => {
      v.connectTimer = null;
      if (!v.active || v.pc !== pc || v.phase !== 'watching' || pc.connectionState === 'connected') return;
      captureViewerPcStats(v, pc);
      recordViewerDiag(v, `connection timed out after 15s (pc ${pc.connectionState}, ice ${pc.iceConnectionState})`);
      requestMediaRestart(v, pc);
    }, 15000);
    updateViewerControls(v);
    tryPlayViewerMedia(v);
  } catch (error) {
    if (v.pc !== pc || !v.active) return;
    const text = `${error?.name || 'Error'}: ${error?.message || String(error)}`.slice(0, 320);
    v.diag.offerErrors.push(text);
    if (v.diag.offerErrors.length > 5) v.diag.offerErrors.shift();
    recordViewerDiag(v, `offer failed: ${text}`);
    closeViewerPc(v, { stopLocalMedia: false });
    requestMediaRestart(v, null);
  }
}

function wireViewerRemoteTracks(v, pc, tx) {
  const movieTrack = tx[0].receiver.track;
  const movieAudio = tx[1]?.receiver.track || null;
  v.remoteMovie = new MediaStream([movieTrack]);
  v.movieTrack = movieTrack;
  if (movieAudio) v.remoteMovie.addTrack(movieAudio);
  els.viewerMovie.srcObject = v.remoteMovie;
  els.viewerMovie.muted = v.muted;

  const hostCamTrack = tx[2]?.receiver.track || null;
  const hostMicTrack = tx[3]?.receiver.track || null;
  els.viewerHostCam.srcObject = hostCamTrack ? new MediaStream([hostCamTrack]) : null;
  els.viewerHostCam.muted = true;
  v.remoteHostVoice = hostMicTrack ? new MediaStream([hostMicTrack]) : null;
  els.viewerHostVoice.srcObject = v.remoteHostVoice;
  els.viewerHostVoice.muted = v.muted;

  const onUnmute = () => {
    if (v.pc !== pc) return;
    tryPlayViewerMedia(v);
  };
  movieTrack.onunmute = onUnmute;
  if (movieAudio) movieAudio.onunmute = onUnmute;
  if (hostMicTrack) hostMicTrack.onunmute = onUnmute;
  if (hostCamTrack) {
    hostCamTrack.onunmute = () => {
      if (v.pc === pc) els.viewerHostCam.play().catch(() => {});
    };
  }
}

function handleViewerPcState(v, pc) {
  if (v.pc !== pc || !v.active) return;
  const state = pc.connectionState;
  v.diag.pcStates.push(state);
  if (v.diag.pcStates.length > 20) v.diag.pcStates.shift();
  recordViewerDiag(v, `pc ${state} (ice ${pc.iceConnectionState})`);
  if (state === 'connected') {
    clearTimeout(v.pcRestartTimer);
    v.pcRestartTimer = null;
    clearTimeout(v.connectTimer);
    v.connectTimer = null;
    clearTimeout(v.mediaRestartTimeout);
    v.mediaRestartTimeout = null;
    if (!v.statsTimer) startViewerStats(v, pc);
    if (v.reconnecting) tryPlayViewerMedia(v);
  } else if (state === 'disconnected' || state === 'failed') {
    captureViewerPcStats(v, pc);
    if (v.pcRestartTimer) return;
    v.pcRestartTimer = setTimeout(
      () => {
        v.pcRestartTimer = null;
        if (v.pc !== pc || !v.active) return;
        if (pc.connectionState !== 'connected') requestMediaRestart(v, pc);
      },
      state === 'failed' ? 300 : 2200,
    );
  }
}

/** The peer connection died but the DataConnection may be fine: ask the host for a fresh offer. */
function requestMediaRestart(v, pc) {
  if (!v.active || v.phase !== 'watching') return;
  if (pc && v.pc !== pc) return;
  if (v.reconnecting) return;
  if (!v.conn || v.conn.open === false) {
    onTransportLost(v);
    return;
  }
  const now = performance.now();
  v.diag.restarts = v.diag.restarts.filter((at) => now - at < MEDIA_RESTART_WINDOW_MS);
  v.diag.restarts.push(now);
  if (v.diag.restarts.length > MAX_MEDIA_RESTARTS) {
    showViewerMediaFailure(v);
    return;
  }
  recordViewerDiag(
    v,
    `media restart #${v.diag.restarts.length}${pc ? ` (pc ${pc.connectionState}, ice ${pc.iceConnectionState})` : ' (offer failed)'}`,
  );
  v.reconnecting = true;
  showViewerBuffering(v, 'Reconnecting…');
  setViewerLive('reconnecting', 'Reconnecting…');
  els.tapOverlay.hidden = true;
  updateViewerControls(v);
  sendMsg(v.conn, { type: 'media-restart' });
  clearTimeout(v.mediaRestartTimeout);
  v.mediaRestartTimeout = setTimeout(() => {
    v.mediaRestartTimeout = null;
    if (v.active && v.phase === 'watching' && v.reconnecting) onTransportLost(v);
  }, 6000);
}

function closeViewerPc(v, { stopLocalMedia = true } = {}) {
  clearTimeout(v.pcRestartTimer);
  v.pcRestartTimer = null;
  clearTimeout(v.connectTimer);
  v.connectTimer = null;
  clearTimeout(v.mediaRestartTimeout);
  v.mediaRestartTimeout = null;
  stopViewerStats(v);
  const pc = v.pc;
  v.pc = null;
  v.tx = null;
  v.iceQueue = [];
  v.reconnecting = false;
  v.statsPrev = null;
  v.statsPrevFrames = null;
  v.lastBps = null;
  v.qualityText = '';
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
  try {
    els.viewerMovie.pause();
  } catch {
    /* ignore */
  }
  els.viewerMovie.srcObject = null;
  try {
    els.viewerHostVoice.pause();
  } catch {
    /* ignore */
  }
  els.viewerHostVoice.srcObject = null;
  els.viewerHostCam.srcObject = null;
  if (v.remoteMovie) {
    for (const track of v.remoteMovie.getTracks()) {
      track.onunmute = null;
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    v.remoteMovie = null;
  }
  if (v.remoteHostVoice) {
    for (const track of v.remoteHostVoice.getTracks()) {
      track.onunmute = null;
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    v.remoteHostVoice = null;
  }
  v.movieTrack = null;
  els.tapOverlay.hidden = true;
  v.hostCameraOn = false;
  v.hostMicOn = false;
  refreshViewerHostTile(v);
  els.viewerNoAudioNotice.hidden = true;
  if (stopLocalMedia) stopViewerLocalMedia(v);
  updateViewerControls(v);
}

/* -------------------------------------------------------------------------- */
/*  Her camera / mic                                                           */
/* -------------------------------------------------------------------------- */

function stopViewerCamera(v) {
  const had = Boolean(v.camTrack || v.camStream);
  const sender = v.tx?.[4]?.sender;
  if (sender) sender.replaceTrack(null).catch(() => {});
  stopStream(v.camStream);
  v.camStream = null;
  v.camTrack = null;
  return had;
}

function stopViewerMic(v) {
  const had = Boolean(v.micTrack || v.micStream);
  const sender = v.tx?.[5]?.sender;
  if (sender) sender.replaceTrack(null).catch(() => {});
  stopStream(v.micStream);
  v.micStream = null;
  v.micTrack = null;
  return had;
}

function stopViewerLocalMedia(v) {
  stopViewerCamera(v);
  stopViewerMic(v);
  updateViewerControls(v);
}

function sendViewerMedia(v) {
  sendMsg(v.conn, { type: 'viewer-media', cameraOn: Boolean(v.camTrack), micOn: Boolean(v.micTrack) });
}

async function toggleViewerCamera(v) {
  if (!v.active || v.phase !== 'watching' || !v.pc || v.camBusy) return;
  if (v.camTrack) {
    stopViewerCamera(v);
    updateViewerControls(v);
    sendViewerMedia(v);
    return;
  }
  const pc = v.pc;
  v.camBusy = true;
  updateViewerControls(v);
  let stream;
  try {
    stream = await captureCamera({ width: 1280, height: 720, frameRate: 30 });
  } catch (error) {
    v.camBusy = false;
    if (v.active) {
      toast(cameraErrorMessage(error));
      updateViewerControls(v);
    }
    return;
  }
  v.camBusy = false;
  if (!v.active || v.phase !== 'watching') {
    stopStream(stream);
    return;
  }
  const track = stream.getVideoTracks()[0];
  if (!track) {
    stopStream(stream);
    updateViewerControls(v);
    return;
  }
  v.camStream = stream;
  v.camTrack = track;
  const tx = v.tx;
  if (v.pc === pc && tx?.[4]) {
    try {
      await tx[4].sender.replaceTrack(track);
      tuneCameraSender(tx[4].sender, BITRATE.viewerCamera);
    } catch {
      if (v.camTrack === track && v.pc === pc) sendMsg(v.conn, { type: 'media-restart' });
    }
  }
  if (v.camTrack !== track) return;
  track.addEventListener('ended', () => {
    if (v.camTrack !== track || !v.active) return;
    stopViewerCamera(v);
    updateViewerControls(v);
    sendViewerMedia(v);
  });
  updateViewerControls(v);
  sendViewerMedia(v);
}

async function toggleViewerMic(v) {
  if (!v.active || v.phase !== 'watching' || !v.pc || v.micBusy) return;
  if (v.micTrack) {
    stopViewerMic(v);
    updateViewerControls(v);
    sendViewerMedia(v);
    return;
  }
  const pc = v.pc;
  v.micBusy = true;
  updateViewerControls(v);
  let stream;
  try {
    stream = await captureMic();
  } catch (error) {
    v.micBusy = false;
    if (v.active) {
      toast(micErrorMessage(error));
      updateViewerControls(v);
    }
    return;
  }
  v.micBusy = false;
  if (!v.active || v.phase !== 'watching') {
    stopStream(stream);
    return;
  }
  const track = stream.getAudioTracks()[0];
  if (!track) {
    stopStream(stream);
    updateViewerControls(v);
    return;
  }
  v.micStream = stream;
  v.micTrack = track;
  const tx = v.tx;
  if (v.pc === pc && tx?.[5]) {
    try {
      await tx[5].sender.replaceTrack(track);
      tuneAudioSender(tx[5].sender, BITRATE.mic);
    } catch {
      if (v.micTrack === track && v.pc === pc) sendMsg(v.conn, { type: 'media-restart' });
    }
  }
  if (v.micTrack !== track) return;
  track.addEventListener('ended', () => {
    if (v.micTrack !== track || !v.active) return;
    stopViewerMic(v);
    updateViewerControls(v);
    sendViewerMedia(v);
  });
  updateViewerControls(v);
  sendViewerMedia(v);
}

function toggleViewerMute(v) {
  v.muted = !v.muted;
  els.viewerMovie.muted = v.muted;
  els.viewerHostVoice.muted = v.muted;
  updateViewerControls(v);
  if (!v.muted) tryPlayViewerMedia(v);
}

/* -------------------------------------------------------------------------- */
/*  Playback                                                                   */
/* -------------------------------------------------------------------------- */

function tryPlayViewerMedia(v, { fromTap = false } = {}) {
  if (!v.active || !v.watching || !v.pc) return;
  const pc = v.pc;
  const plays = [];
  if (els.viewerMovie.srcObject) plays.push(els.viewerMovie.play());
  if (v.hostMicOn && els.viewerHostVoice.srcObject) plays.push(els.viewerHostVoice.play());
  if (!plays.length) return;
  Promise.allSettled(plays).then((results) => {
    if (!v.active || v.pc !== pc) return;
    const rejected = results.filter((result) => result.status === 'rejected');
    if (!rejected.length) {
      els.tapOverlay.hidden = true;
      return;
    }
    // A new load can interrupt an in-flight play(); the next attempt handles it.
    if (rejected.every((result) => result.reason?.name === 'AbortError') && !fromTap) return;
    els.tapOverlay.hidden = false;
    if (fromTap) toast("Couldn't start playback. Tap once more.", 2200);
  });
}

/* -------------------------------------------------------------------------- */
/*  Stats                                                                      */
/* -------------------------------------------------------------------------- */

function stopViewerStats(v) {
  if (v.statsTimer) {
    clearInterval(v.statsTimer);
    v.statsTimer = null;
  }
}

function startViewerStats(v, pc) {
  stopViewerStats(v);
  v.statsPrev = null;
  v.statsPrevFrames = null;
  v.lastBps = null;

  const tick = async () => {
    if (!v.active || v.pc !== pc || pc.connectionState !== 'connected') return;
    let report;
    try {
      report = await pc.getStats();
    } catch {
      return;
    }
    if (v.pc !== pc || !v.active) return;
    const stat = pickInboundMovieStat(report, v.movieTrack?.id);
    if (!stat) return;
    const now = performance.now();

    const { bps, prev } = computeBitrate(v.statsPrev, stat, now, 'bytesReceived');
    v.statsPrev = prev;

    const frames = Number(stat.framesDecoded);
    let fps = Number(stat.framesPerSecond);
    if (
      v.statsPrevFrames &&
      now > v.statsPrevFrames.ts &&
      Number.isFinite(frames) &&
      frames >= v.statsPrevFrames.frames &&
      !(fps > 0)
    ) {
      fps = ((frames - v.statsPrevFrames.frames) * 1000) / (now - v.statsPrevFrames.ts);
    }
    v.statsPrevFrames = Number.isFinite(frames) ? { frames, ts: now } : null;
    if (bps != null) v.lastBps = bps;

    const text = formatQuality({
      width: stat.frameWidth,
      height: stat.frameHeight,
      fps: fps > 0 ? fps : undefined,
      bps: v.lastBps,
    });
    if (text) {
      v.qualityText = text;
      updateQualityText(els.viewerQuality, text);
    }
  };

  v.statsTimer = setInterval(() => {
    tick().catch(() => {});
  }, 1000);
  tick().catch(() => {});
}

/* -------------------------------------------------------------------------- */
/*  UI: panel, stage, controls, fullscreen                                     */
/* -------------------------------------------------------------------------- */

function setViewerPanel(v, mode, { title, text, tip } = {}) {
  v.watching = false;
  v.reconnecting = false;
  els.viewerStage.hidden = true;
  els.viewerPanel.hidden = false;
  els.viewHome.hidden = true;
  els.viewRoom.hidden = false;
  els.viewerCard.dataset.mode = mode;
  els.viewerEyebrow.textContent = `Room ${v.code}`;
  els.viewerTitle.textContent = title || '';
  els.viewerText.textContent = text || '';
  els.viewerTip.textContent = tip || DEFAULT_TIP;
  els.viewerTip.hidden = mode === 'error';
  els.viewerErrorActions.hidden = mode !== 'error';
  els.viewerDiag.hidden = true;
  els.viewerDiag.textContent = '';
  if (els.viewerCopyDiagBtn) els.viewerCopyDiagBtn.hidden = true;
  els.tapOverlay.hidden = true;
  els.viewerBuffering.hidden = true;
  els.viewerBufferingText.textContent = 'Tuning in…';
  els.tapOverlay.hidden = true;
  stopControlsTimer(v);
  releaseWakeLock(v);
  exitFullscreenIfAny();
  document.body.classList.remove('viewer-watching');
  updateViewerControls(v);
}

function showViewerStage(v) {
  v.watching = true;
  els.viewerPanel.hidden = true;
  els.viewerStage.hidden = false;
  els.viewHome.hidden = true;
  els.viewRoom.hidden = false;
  document.body.classList.add('route-room', 'viewer-watching');
  document.body.classList.remove('route-home');
  els.headerHomeNote.hidden = true;
  els.roomTools.hidden = false;
  els.roomCodeText.textContent = v.code;
  els.viewerStage.classList.remove('controls-hidden');
  resetControlsTimer(v);
  acquireWakeLock(v);
}

function showViewerBuffering(v, text) {
  if (!text) {
    els.viewerBuffering.hidden = true;
    return;
  }
  els.viewerBufferingText.textContent = text;
  els.viewerBuffering.hidden = false;
}

function setViewerLive(state, text) {
  if (els.viewerLivePill.dataset.state !== state) els.viewerLivePill.dataset.state = state;
  if (els.viewerLiveText.textContent !== text) els.viewerLiveText.textContent = text;
}

function refreshViewerHostTile(v) {
  const show = Boolean(v.watching && (v.hostCameraOn || v.hostMicOn));
  els.viewerHostCameraTile.hidden = !show;
  els.viewerHostCamPlaceholder.hidden = Boolean(v.hostCameraOn);
}

function updateViewerControls(v) {
  const onStage = v.phase === 'watching' && Boolean(v.pc);
  els.viewerCamBtn.disabled = !onStage || v.camBusy || v.reconnecting;
  els.viewerMicBtn.disabled = !onStage || v.micBusy || v.reconnecting;
  els.viewerCamBtn.classList.toggle('is-busy', v.camBusy);
  els.viewerMicBtn.classList.toggle('is-busy', v.micBusy);

  setIcon(els.viewerCamBtn, v.camTrack ? 'i-video' : 'i-video-off');
  els.viewerCamBtn.setAttribute('aria-pressed', v.camTrack ? 'true' : 'false');
  els.viewerCamBtn.title = v.camTrack ? 'Turn your camera off' : 'Share your camera';

  setIcon(els.viewerMicBtn, v.micTrack ? 'i-mic' : 'i-mic-off');
  els.viewerMicBtn.setAttribute('aria-pressed', v.micTrack ? 'true' : 'false');
  els.viewerMicBtn.title = v.micTrack ? 'Turn your microphone off' : 'Share your microphone';

  setIcon(els.viewerMuteBtn, v.muted ? 'i-volume-off' : 'i-volume');
  els.viewerMuteBtn.setAttribute('aria-pressed', v.muted ? 'true' : 'false');
  els.viewerMuteBtn.title = v.muted ? 'Unmute sound' : 'Mute sound';
  els.viewerMuteBtn.setAttribute('aria-label', v.muted ? 'Unmute sound' : 'Mute sound');
  const muteLabel = els.viewerMuteBtn.querySelector('span');
  if (muteLabel) muteLabel.textContent = v.muted ? 'Muted' : 'Sound';
}

function setupViewerDom(v) {
  document.body.classList.add('route-room');
  document.body.classList.remove('route-home', 'viewer-watching');
  els.viewHome.hidden = true;
  els.viewRoom.hidden = false;
  els.headerHomeNote.hidden = true;
  els.roomTools.hidden = false;
  els.roomCodeText.textContent = v.code;
  els.headerCopyLabel.textContent = 'Copy link';

  els.viewerPanel.hidden = false;
  els.viewerStage.hidden = true;
  els.viewerStage.classList.remove('controls-hidden');
  els.viewerBuffering.hidden = true;
  els.tapOverlay.hidden = true;
  els.viewerNoAudioNotice.hidden = true;
  els.viewerHostCameraTile.hidden = true;
  els.viewerHostCamPlaceholder.hidden = true;
  els.viewerHostCam.muted = true;
  els.viewerHostCam.srcObject = null;
  els.viewerMovie.srcObject = null;
  els.viewerMovie.muted = false;
  els.viewerHostVoice.srcObject = null;
  els.viewerHostVoice.muted = false;
  els.viewerQuality.textContent = 'Connecting…';
  els.viewerErrorActions.hidden = true;
  els.viewerRetryBtn.hidden = false;
  if (els.viewerCopyDiagBtn) els.viewerCopyDiagBtn.hidden = true;
  els.viewerDiag.hidden = true;
  els.viewerDiag.textContent = '';
  els.viewerFullscreenBtn.disabled = typeof els.viewerStage.requestFullscreen !== 'function';
  updateFullscreenButton();
}

async function toggleViewerFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await els.viewerStage.requestFullscreen();
  } catch {
    toast('Fullscreen is not available here.');
  }
}

function updateFullscreenButton() {
  const active = Boolean(document.fullscreenElement);
  setIcon(els.viewerFullscreenBtn, active ? 'i-minimize' : 'i-maximize');
  const label = els.viewerFullscreenBtn.querySelector('span');
  if (label) label.textContent = active ? 'Exit full' : 'Fullscreen';
  els.viewerFullscreenBtn.title = active ? 'Exit fullscreen' : 'Enter fullscreen';
}

function stopControlsTimer(v) {
  clearTimeout(v.controlsTimer);
  v.controlsTimer = null;
  els.viewerStage.classList.remove('controls-hidden');
}

function resetControlsTimer(v) {
  stopControlsTimer(v);
  if (!v.active || !v.watching) return;
  v.controlsTimer = setTimeout(() => {
    v.controlsTimer = null;
    if (!v.active || !v.watching) return;
    if (!els.tapOverlay.hidden) return;
    if (els.viewerMovie.paused || els.viewerMovie.readyState < 2) return;
    els.viewerStage.classList.add('controls-hidden');
  }, 3600);
}

async function acquireWakeLock(v) {
  if (!v.active || v.wakeLock || !navigator.wakeLock?.request || document.visibilityState !== 'visible') return;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    if (!v.active || v.phase !== 'watching') {
      sentinel.release().catch(() => {});
      return;
    }
    v.wakeLock = sentinel;
    sentinel.addEventListener('release', () => {
      if (v.wakeLock === sentinel) v.wakeLock = null;
    });
  } catch {
    /* wake lock is a nicety, not a requirement */
  }
}

function releaseWakeLock(v) {
  const lock = v.wakeLock;
  v.wakeLock = null;
  try {
    lock?.release?.();
  } catch {
    /* ignore */
  }
}

function bindViewerUi(v) {
  const { signal } = v.abort;
  els.viewerRetryBtn.addEventListener('click', () => retryViewer(v), { signal });
  els.viewerCopyDiagBtn?.addEventListener(
    'click',
    () => {
      const text = els.viewerDiag.textContent || '';
      if (!text) return;
      copyText(text).then((ok) => {
        toast(ok ? 'Details copied' : 'Copy failed — select the details and copy them manually.', 2600);
      });
    },
    { signal },
  );
  els.viewerCamBtn.addEventListener(
    'click',
    () => {
      toggleViewerCamera(v).catch(() => {});
      resetControlsTimer(v);
    },
    { signal },
  );
  els.viewerMicBtn.addEventListener(
    'click',
    () => {
      toggleViewerMic(v).catch(() => {});
      resetControlsTimer(v);
    },
    { signal },
  );
  els.viewerMuteBtn.addEventListener(
    'click',
    () => {
      toggleViewerMute(v);
      resetControlsTimer(v);
    },
    { signal },
  );
  els.viewerFullscreenBtn.addEventListener(
    'click',
    () => {
      toggleViewerFullscreen().catch(() => {});
      resetControlsTimer(v);
    },
    { signal },
  );
  els.viewerLeaveBtn.addEventListener(
    'click',
    () => {
      exitFullscreenIfAny();
      v.onLeave();
    },
    { signal },
  );
  els.tapOverlay.addEventListener(
    'click',
    () => {
      if (v.active && v.watching) tryPlayViewerMedia(v, { fromTap: true });
    },
    { signal },
  );
  for (const type of ['pointermove', 'pointerdown', 'touchstart']) {
    els.viewerStage.addEventListener(
      type,
      () => {
        if (v.active && v.watching) resetControlsTimer(v);
      },
      { signal, passive: true },
    );
  }
  els.viewerMovie.addEventListener(
    'playing',
    () => {
      if (!v.active || !v.watching || !v.pc || v.reconnecting) return;
      showViewerBuffering(v, null);
      setViewerLive('live', 'Live');
    },
    { signal },
  );
  els.viewerMovie.addEventListener(
    'waiting',
    () => {
      if (!v.active || !v.watching || !v.pc || v.reconnecting) return;
      showViewerBuffering(v, 'Buffering…');
    },
    { signal },
  );
  document.addEventListener(
    'fullscreenchange',
    () => {
      if (v.active) updateFullscreenButton();
    },
    { signal },
  );
  document.addEventListener(
    'visibilitychange',
    () => {
      if (v.active && document.visibilityState === 'visible' && v.phase === 'watching') acquireWakeLock(v);
    },
    { signal },
  );
}
