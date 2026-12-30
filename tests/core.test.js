import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BITRATE,
  FALLBACK_ICE_SERVERS,
  PEER_PREFIX,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  cameraErrorMessage,
  computeBitrate,
  formatBitrate,
  formatQuality,
  generateRoomCode,
  getOutboundVideoStat,
  hasTurnServer,
  hostPeerId,
  hostStorageKey,
  isValidRoomCode,
  micErrorMessage,
  normalizeRoomCode,
  parseIceServersPayload,
  pickInboundMovieStat,
  preferOpusStereo,
} from '../public/js/core.js';

test('room code generation uses the unambiguous alphabet and requested length', () => {
  assert.equal(ROOM_CODE_LENGTH, 6);
  for (const ch of '01OI') assert.equal(ROOM_CODE_ALPHABET.includes(ch), false);

  const picks = [0, 1, 2, 3, 4, 5];
  let index = 0;
  const code = generateRoomCode(() => picks[index++]);
  assert.equal(code, 'ABCDEF');
  assert.equal(isValidRoomCode(code), true);
});

test('generateRoomCode handles the top of the alphabet range', () => {
  const last = ROOM_CODE_ALPHABET.length - 1;
  assert.equal(generateRoomCode(() => last), '999999');
});

test('normalizeRoomCode strips junk, uppercases and truncates', () => {
  assert.equal(normalizeRoomCode(' ab-c1 23xyz'), 'ABC123');
  assert.equal(normalizeRoomCode('a b c d e f g'), 'ABCDEF');
  assert.equal(normalizeRoomCode(null), '');
  assert.equal(normalizeRoomCode(undefined), '');
});

test('isValidRoomCode rejects ambiguous characters and wrong lengths', () => {
  assert.equal(isValidRoomCode('ABC234'), true);
  assert.equal(isValidRoomCode('abc234'), false);
  assert.equal(isValidRoomCode('ABC23'), false);
  assert.equal(isValidRoomCode('ABC2345'), false);
  assert.equal(isValidRoomCode('ABC01I'), false);
  assert.equal(isValidRoomCode(''), false);
  assert.equal(isValidRoomCode(null), false);
});

test('peer id and storage key helpers are stable', () => {
  assert.equal(PEER_PREFIX, 'reelroom-v1');
  assert.equal(hostPeerId('ABC234'), 'reelroom-v1-ABC234-host');
  assert.equal(hostStorageKey('ABC234'), 'reelroom:host:ABC234');
});

test('parseIceServersPayload accepts arrays, single objects and junk', () => {
  assert.deepEqual(parseIceServersPayload(null), []);
  assert.deepEqual(parseIceServersPayload({}), []);
  assert.deepEqual(parseIceServersPayload({ iceServers: [] }), []);

  const single = parseIceServersPayload({ iceServers: { urls: 'turn:example.com' } });
  assert.deepEqual(single, [{ urls: ['turn:example.com'] }]);

  const mixed = parseIceServersPayload({
    iceServers: [
      { urls: ['stun:stun.example.com:3478'] },
      { urls: 'turns:turn.example.com:443?transport=tcp', username: 'u', credential: 'c', extra: 'drop me' },
      { urls: [] },
      { username: 'no-urls' },
      null,
    ],
  });
  assert.deepEqual(mixed, [
    { urls: ['stun:stun.example.com:3478'] },
    { urls: ['turns:turn.example.com:443?transport=tcp'], username: 'u', credential: 'c' },
  ]);
});

test('hasTurnServer detects turn/turns entries only', () => {
  assert.equal(hasTurnServer(FALLBACK_ICE_SERVERS), false);
  assert.equal(hasTurnServer(parseIceServersPayload({ iceServers: [{ urls: ['stun:a'] }] })), false);
  assert.equal(hasTurnServer([{ urls: 'turn:relay.example.com' }]), true);
  assert.equal(hasTurnServer([{ urls: ['stun:a', 'TURNS:relay.example.com:443'] }]), true);
  assert.equal(hasTurnServer(null), false);
});

test('preferOpusStereo adds stereo to an existing fmtp line, keeping line endings', () => {
  const sdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'a=sendonly',
  ].join('\r\n');
  const out = preferOpusStereo(sdp);
  assert.ok(out.includes('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1\r\n'));
  assert.ok(out.includes('\r\n'));
  assert.equal(out.replace(/\r\n/g, '\n').split('\n').length, sdp.split('\r\n').length);
});

test('preferOpusStereo inserts an fmtp line when Opus has none and does not duplicate params', () => {
  const bare = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2', 'a=sendrecv'].join('\n');
  const added = preferOpusStereo(bare);
  assert.ok(added.includes('a=rtpmap:111 opus/48000/2\na=fmtp:111 stereo=1;sprop-stereo=1\na=sendrecv'));

  const already = ['v=0', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 stereo=1;sprop-stereo=1'].join('\r\n');
  assert.equal(preferOpusStereo(already), already);

  const partial = ['v=0', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 stereo=1'].join('\r\n');
  assert.ok(preferOpusStereo(partial).includes('a=fmtp:111 stereo=1;sprop-stereo=1'));
});

test('preferOpusStereo leaves non-Opus or empty SDP untouched', () => {
  const noOpus = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=rtpmap:0 PCMU/8000\r\n';
  assert.equal(preferOpusStereo(noOpus), noOpus);
  assert.equal(preferOpusStereo(''), '');
  assert.equal(preferOpusStereo(null), null);
  assert.equal(preferOpusStereo(undefined), undefined);

  const videoOnly = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n';
  assert.equal(preferOpusStereo(videoOnly), videoOnly);
});

function fakeReport(stats) {
  return new Map(stats.map((stat) => [stat.id, stat]));
}

test('getOutboundVideoStat picks the busiest live video sender', () => {
  const report = fakeReport([
    { id: 'a', type: 'outbound-rtp', kind: 'audio', bytesSent: 999999 },
    { id: 'b', type: 'outbound-rtp', kind: 'video', bytesSent: 100, active: false },
    { id: 'c', type: 'outbound-rtp', kind: 'video', bytesSent: 5000, frameWidth: 1920 },
    { id: 'd', type: 'inbound-rtp', kind: 'video', bytesSent: 9999999 },
    { id: 'e', type: 'outbound-rtp', kind: 'video', bytesSent: 900000, isRemote: true },
  ]);
  assert.equal(getOutboundVideoStat(report).id, 'c');
  assert.equal(getOutboundVideoStat(fakeReport([])), null);
  assert.equal(getOutboundVideoStat(null), null);
});

test('getOutboundVideoStat understands legacy mediaType stats', () => {
  const report = fakeReport([{ id: 'x', type: 'outbound-rtp', mediaType: 'video', bytesSent: 10 }]);
  assert.equal(getOutboundVideoStat(report).id, 'x');
});

test('pickInboundMovieStat prefers trackIdentifier, then mid 0, then first', () => {
  const report = fakeReport([
    { id: 'cam', type: 'inbound-rtp', kind: 'video', trackIdentifier: 'track-cam', mid: '2' },
    { id: 'movie', type: 'inbound-rtp', kind: 'video', trackIdentifier: 'track-movie', mid: '0' },
    { id: 'audio', type: 'inbound-rtp', kind: 'audio', trackIdentifier: 'track-audio', mid: '1' },
  ]);
  assert.equal(pickInboundMovieStat(report, 'track-cam').id, 'cam');
  assert.equal(pickInboundMovieStat(report, 'missing').id, 'movie');
  assert.equal(pickInboundMovieStat(report).id, 'movie');
  assert.equal(pickInboundMovieStat(fakeReport([]), 'x'), null);

  const noMidZero = fakeReport([{ id: 'first', type: 'inbound-rtp', kind: 'video', mid: '1' }]);
  assert.equal(pickInboundMovieStat(noMidZero, 'nope').id, 'first');
});

test('computeBitrate calculates bps from byte deltas and resets cleanly', () => {
  assert.deepEqual(computeBitrate(null, { bytesSent: 100 }, 1000, 'bytesSent'), {
    bps: null,
    prev: { bytes: 100, ts: 1000 },
  });

  const second = computeBitrate({ bytes: 100, ts: 1000 }, { bytesSent: 1_100 }, 2000, 'bytesSent');
  // 1000 bytes over 1 second = 8000 bits/s
  assert.equal(second.bps, 8000);
  assert.deepEqual(second.prev, { bytes: 1_100, ts: 2000 });

  const reset = computeBitrate({ bytes: 5000, ts: 2000 }, { bytesSent: 10 }, 3000, 'bytesSent');
  assert.equal(reset.bps, null);
  assert.deepEqual(reset.prev, { bytes: 10, ts: 3000 });

  assert.deepEqual(computeBitrate({ bytes: 1, ts: 100 }, { bytesSent: 'nope' }, 200, 'bytesSent'), {
    bps: null,
    prev: null,
  });
  assert.equal(computeBitrate({ bytes: 100, ts: 5000 }, { bytesSent: 200 }, 5000, 'bytesSent').bps, null);
});

test('formatBitrate and formatQuality produce compact human strings', () => {
  assert.equal(formatBitrate(null), '');
  assert.equal(formatBitrate(0), '0 kbps');
  assert.equal(formatBitrate(512), '512 bps');
  assert.equal(formatBitrate(64_000), '64 kbps');
  assert.equal(formatBitrate(1_250_000), '1.3 Mbps');
  assert.equal(formatBitrate(50_000_000), '50.0 Mbps');

  assert.equal(formatQuality({ width: 1920, height: 1080, fps: 59.94, bps: 12_400_000 }), '1920×1080 · 60 fps · 12.4 Mbps');
  assert.equal(formatQuality({ width: 1280.4, height: 720.2 }), '1280×720');
  assert.equal(formatQuality({ fps: 30 }), '30 fps');
  assert.equal(formatQuality({ width: 0, height: 1080, fps: 0 }), '');
  assert.equal(formatQuality(), '');
});

test('bitrate constants keep movie quality first', () => {
  assert.ok(BITRATE.screen >= 25_000_000);
  assert.equal(BITRATE.movieAudio, 256_000);
  assert.ok(BITRATE.camera >= 1_500_000);
  assert.ok(BITRATE.mic > 0);
});

test('camera and mic error messages are human and specific', () => {
  assert.match(cameraErrorMessage({ name: 'NotAllowedError' }), /permission/i);
  assert.match(cameraErrorMessage({ name: 'NotFoundError' }), /No usable camera/i);
  assert.match(cameraErrorMessage({ name: 'NotReadableError' }), /another app/i);
  assert.match(cameraErrorMessage({ name: 'WeirdError' }), /camera/i);

  assert.match(micErrorMessage({ name: 'NotAllowedError' }), /permission/i);
  assert.match(micErrorMessage({ name: 'OverconstrainedError' }), /No usable microphone/i);
  assert.match(micErrorMessage({ name: 'NotReadableError' }), /another app/i);
  assert.match(micErrorMessage({ name: 'WeirdError' }), /microphone/i);
});
