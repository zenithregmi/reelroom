// Small, dependency-free helpers shared by the browser app and the tests.

export const APP_RELEASE = 'v6';
export const ROOM_CODE_LENGTH = 6;
// No 0/O or 1/I, to keep codes easy to read aloud.
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PEER_PREFIX = 'reelroom-v1';

export const BITRATE = Object.freeze({
  screen: 50_000_000,
  movieAudio: 256_000,
  camera: 2_500_000,
  viewerCamera: 2_000_000,
  mic: 64_000,
});

export const FALLBACK_ICE_SERVERS = Object.freeze([
  Object.freeze({
    urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'],
  }),
]);

function secureRandomInt(max) {
  const limit = Math.floor(0x100000000 / max) * max;
  const buffer = new Uint32Array(1);
  let value;
  do {
    crypto.getRandomValues(buffer);
    value = buffer[0];
  } while (value >= limit);
  return value % max;
}

export function generateRoomCode(randomInt = secureRandomInt) {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
    code += ROOM_CODE_ALPHABET[randomInt(ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

export function normalizeRoomCode(value) {
  return String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, ROOM_CODE_LENGTH);
}

export function isValidRoomCode(code) {
  return new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`).test(String(code ?? ''));
}

export function hostPeerId(code) {
  return `${PEER_PREFIX}-${code}-host`;
}

export function hostStorageKey(code) {
  return `reelroom:host:${code}`;
}

/**
 * Cloudflare's generate-ice-servers response is `{ iceServers: [...] }`.
 * Older/alternate responses can use a single object, so accept both.
 */
export function parseIceServersPayload(payload) {
  const raw = payload?.iceServers;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const servers = [];
  for (const item of list) {
    if (!item || !item.urls) continue;
    const urls = (Array.isArray(item.urls) ? item.urls : [item.urls]).filter(
      (url) => typeof url === 'string' && url.trim(),
    );
    if (!urls.length) continue;
    const server = { urls };
    if (typeof item.username === 'string' && item.username) server.username = item.username;
    if (typeof item.credential === 'string' && item.credential) server.credential = item.credential;
    servers.push(server);
  }
  return servers;
}

export function hasTurnServer(iceServers) {
  return (iceServers || []).some((server) =>
    (Array.isArray(server.urls) ? server.urls : [server.urls]).some((url) => /^turns?:/i.test(url)),
  );
}

/**
 * Ask for stereo Opus in the SDP. Chrome sends stereo Opus when the fmtp
 * advertises it; without this some browsers negotiate mono movie audio.
 */
export function preferOpusStereo(sdp) {
  if (typeof sdp !== 'string' || !sdp) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r\n|\n/);
  const rtpmapIndex = lines.findIndex((line) => /^a=rtpmap:\d+ opus\/48000\/2$/i.test(line.trim()));
  if (rtpmapIndex === -1) return sdp;
  const payloadType = /^a=rtpmap:(\d+) /i.exec(lines[rtpmapIndex].trim())[1];
  const fmtpPrefix = `a=fmtp:${payloadType} `;
  const fmtpIndex = lines.findIndex((line) => line.startsWith(fmtpPrefix));

  if (fmtpIndex === -1) {
    lines.splice(rtpmapIndex + 1, 0, `${fmtpPrefix}stereo=1;sprop-stereo=1`);
  } else {
    const params = lines[fmtpIndex]
      .slice(fmtpPrefix.length)
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
    const hasParam = (name) => params.some((part) => part.toLowerCase().startsWith(`${name}=`));
    if (!hasParam('stereo')) params.push('stereo=1');
    if (!hasParam('sprop-stereo')) params.push('sprop-stereo=1');
    lines[fmtpIndex] = `${fmtpPrefix}${params.join(';')}`;
  }
  return lines.join(eol);
}

export function getOutboundVideoStat(report) {
  let best = null;
  report?.forEach?.((stat) => {
    if (stat?.type !== 'outbound-rtp') return;
    if (stat.kind !== 'video' && stat.mediaType !== 'video') return;
    if (stat.isRemote) return;
    if (!best) {
      best = stat;
      return;
    }
    // A sender normally has one video stream; prefer the active/larger one.
    if ((stat.bytesSent ?? 0) > (best.bytesSent ?? 0)) best = stat;
  });
  return best;
}

export function pickInboundMovieStat(report, trackIdentifier) {
  const inbound = [];
  report?.forEach?.((stat) => {
    if (stat?.type !== 'inbound-rtp') return;
    if (stat.kind !== 'video' && stat.mediaType !== 'video') return;
    inbound.push(stat);
  });
  if (!inbound.length) return null;
  if (trackIdentifier) {
    const match = inbound.find((stat) => stat.trackIdentifier === trackIdentifier);
    if (match) return match;
  }
  return inbound.find((stat) => String(stat.mid) === '0') || inbound[0];
}

export function computeBitrate(previous, stat, now, bytesField) {
  const bytes = Number(stat?.[bytesField]);
  if (!Number.isFinite(bytes)) return { bps: null, prev: null };
  if (!previous || now <= previous.ts || bytes < previous.bytes) {
    return { bps: null, prev: { bytes, ts: now } };
  }
  const elapsed = now - previous.ts;
  const bps = ((bytes - previous.bytes) * 8 * 1000) / elapsed;
  return { bps, prev: { bytes, ts: now } };
}

export function formatBitrate(bps) {
  if (bps == null || !Number.isFinite(bps)) return '';
  if (bps <= 0) return '0 kbps';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  if (bps >= 1_000) return `${Math.round(bps / 1_000)} kbps`;
  return `${Math.round(bps)} bps`;
}

export function formatQuality({ width, height, fps, bps } = {}) {
  const parts = [];
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    parts.push(`${Math.round(width)}×${Math.round(height)}`);
  }
  if (Number.isFinite(fps) && fps >= 1) parts.push(`${Math.round(fps)} fps`);
  const rate = formatBitrate(bps);
  if (rate) parts.push(rate);
  return parts.join(' · ');
}

export function cameraErrorMessage(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera permission was blocked. Allow it in your browser settings and try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No usable camera was found on this device.';
    case 'NotReadableError':
      return 'Your camera is being used by another app. Close it and try again.';
    default:
      return "Couldn't start the camera. Please try again.";
  }
}

export function micErrorMessage(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone permission was blocked. Allow it in your browser settings and try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No usable microphone was found on this device.';
    case 'NotReadableError':
      return 'Your microphone is being used by another app. Close it and try again.';
    default:
      return "Couldn't start the microphone. Please try again.";
  }
}
