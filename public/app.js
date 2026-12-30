// Reelroom entry point: hash routing, the home page and shared browser glue.

import {
  FALLBACK_ICE_SERVERS,
  generateRoomCode,
  hostStorageKey,
  isValidRoomCode,
  normalizeRoomCode,
  parseIceServersPayload,
} from './js/core.js?v=6';
import { destroyHost, startHost } from './js/host.js?v=6';
import { destroyViewer, startViewer } from './js/viewer.js?v=6';
import { $, copyText, exitFullscreenIfAny, flashLabel, toast } from './js/ui.js?v=6';

const el = {
  viewHome: $('viewHome'),
  viewRoom: $('viewRoom'),
  headerHomeNote: $('headerHomeNote'),
  roomTools: $('roomTools'),
  headerCopyBtn: $('headerCopyBtn'),
  headerCopyLabel: $('headerCopyLabel'),
  copyLinkBtn: $('copyLinkBtn'),
  copyLinkLabel: $('copyLinkLabel'),
  createBtn: $('createBtn'),
  createNote: $('createNote'),
  joinForm: $('joinForm'),
  joinCode: $('joinCode'),
  joinError: $('joinError'),
};

const hostCodes = new Set();
let session = null;
let routeKey = null;
let iceCache = null;
let iceInFlight = null;

/* -------------------------------------------------------------------------- */
/*  Host memory (so a refresh keeps you as host)                               */
/* -------------------------------------------------------------------------- */

function isHostCode(code) {
  if (hostCodes.has(code)) return true;
  try {
    return localStorage.getItem(hostStorageKey(code)) === '1';
  } catch {
    return false;
  }
}

function rememberHostCode(code) {
  hostCodes.add(code);
  try {
    localStorage.setItem(hostStorageKey(code), '1');
  } catch {
    /* private browsing: in-memory set still covers this visit */
  }
}

/* -------------------------------------------------------------------------- */
/*  ICE servers (Netlify Function -> Cloudflare TURN, STUN fallback)           */
/* -------------------------------------------------------------------------- */

function fallbackIceServers() {
  return FALLBACK_ICE_SERVERS.map((server) => ({
    urls: Array.isArray(server.urls) ? [...server.urls] : [server.urls],
  }));
}

async function fetchIceServers() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    let response;
    try {
      response = await fetch('/api/turn', { cache: 'no-store', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) return null;
    const payload = await response.json();
    const servers = parseIceServersPayload(payload);
    return servers.length ? servers : null;
  } catch {
    return null;
  }
}

function getIceServers() {
  if (iceCache) return Promise.resolve(iceCache);
  if (!iceInFlight) {
    iceInFlight = fetchIceServers()
      .then((servers) => {
        iceInFlight = null;
        if (servers) {
          iceCache = servers;
          return servers;
        }
        return fallbackIceServers();
      })
      .catch(() => {
        iceInFlight = null;
        return fallbackIceServers();
      });
  }
  return iceInFlight;
}

/* -------------------------------------------------------------------------- */
/*  Routing                                                                    */
/* -------------------------------------------------------------------------- */

function rawHash() {
  return location.hash.replace(/^#\/?/, '');
}

function cleanupSession() {
  const old = session;
  session = null;
  if (!old) return;
  try {
    if (old.role === 'host') destroyHost(old);
    else destroyViewer(old);
  } catch (error) {
    console.error('Failed to clean up the previous room session', error);
  }
}

function canShareScreen() {
  return typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

function updateHomeSupport() {
  const supported = canShareScreen();
  el.createBtn.disabled = !supported;
  el.createNote.hidden = supported;
}

function showHome() {
  document.body.classList.add('route-home');
  document.body.classList.remove('route-room', 'viewer-watching');
  el.viewHome.hidden = false;
  el.viewRoom.hidden = true;
  el.headerHomeNote.hidden = false;
  el.roomTools.hidden = true;
  el.joinError.textContent = '';
  el.joinCode.removeAttribute('aria-invalid');
  updateHomeSupport();
  window.scrollTo(0, 0);
}

function handleRoute() {
  const raw = rawHash();
  let code = null;
  if (raw) {
    const normalized = normalizeRoomCode(raw);
    if (isValidRoomCode(normalized)) {
      code = normalized;
    } else {
      try {
        history.replaceState(null, '', location.pathname + location.search);
      } catch {
        /* ignore */
      }
      toast('That room link is not valid. Check the code and try again.', 3000);
    }
  }

  const role = code ? (isHostCode(code) ? 'host' : 'viewer') : null;
  const key = code ? `${role}:${code}` : 'home';
  if (key === routeKey) return;
  routeKey = key;

  cleanupSession();
  exitFullscreenIfAny();

  if (!code) {
    showHome();
    return;
  }

  try {
    session =
      role === 'host'
        ? startHost(code, getIceServers)
        : startViewer(code, getIceServers, { onLeave: goHome });
  } catch (error) {
    console.error('Failed to open room', error);
    toast("Something went wrong opening the room. Go home and try again.", 3200);
    goHome();
  }
}

function goHome() {
  exitFullscreenIfAny();
  if (location.hash) {
    location.hash = '';
  } else {
    handleRoute();
    window.scrollTo(0, 0);
  }
}

function createRoom() {
  if (!canShareScreen()) {
    toast('Hosting needs desktop Chrome or Edge. Open a room link on your phone to watch.', 3400);
    return;
  }
  let code = '';
  for (let attempt = 0; attempt < 20; attempt += 1) {
    code = generateRoomCode();
    if (!isHostCode(code)) break;
  }
  rememberHostCode(code);
  el.joinError.textContent = '';
  location.hash = code;
}

function joinRoom() {
  const code = normalizeRoomCode(el.joinCode.value);
  if (!isValidRoomCode(code)) {
    el.joinError.textContent = 'Enter the 6-character code from the host.';
    el.joinCode.setAttribute('aria-invalid', 'true');
    el.joinCode.focus();
    return;
  }
  el.joinError.textContent = '';
  el.joinCode.removeAttribute('aria-invalid');
  el.joinCode.value = code;
  if (rawHash().toUpperCase() === code) handleRoute();
  else location.hash = code;
}

/* -------------------------------------------------------------------------- */
/*  Copy invite link                                                           */
/* -------------------------------------------------------------------------- */

async function copyInvite() {
  const code = session?.code;
  if (!code) return;
  const link = `${location.origin}${location.pathname}${location.search}#${code}`;
  const ok = await copyText(link);
  if (ok) {
    flashLabel(el.headerCopyLabel, 'Copied!');
    flashLabel(el.copyLinkLabel, 'Copied!');
    toast('Invite link copied');
  } else {
    toast('Copy failed — select the link and copy it manually.', 3200);
  }
}

/* -------------------------------------------------------------------------- */
/*  Boot                                                                       */
/* -------------------------------------------------------------------------- */

el.createBtn.addEventListener('click', createRoom);

el.joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  joinRoom();
});

el.joinCode.addEventListener('input', () => {
  const normalized = normalizeRoomCode(el.joinCode.value);
  if (normalized !== el.joinCode.value) el.joinCode.value = normalized;
  if (normalized.length === 6) el.joinCode.removeAttribute('aria-invalid');
});

el.headerCopyBtn.addEventListener('click', () => {
  copyInvite().catch(() => {});
});
el.copyLinkBtn.addEventListener('click', () => {
  copyInvite().catch(() => {});
});

for (const button of document.querySelectorAll('[data-home]')) {
  button.addEventListener('click', () => goHome());
}

window.addEventListener('hashchange', () => handleRoute());

// Prime TURN discovery while the user is still on the home page so the room
// opens with ICE servers already in hand.
getIceServers();

handleRoute();
