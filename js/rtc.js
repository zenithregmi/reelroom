// Capture + RTCPeerConnection tuning helpers. No app state lives here.

import { BITRATE } from './core.js?v=6';

export function stopStream(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* already stopped */
    }
  }
}

/**
 * Ask for the screen at its native resolution, up to 60 fps, with stereo
 * system audio. Unknown / unsupported constraint keys make some browsers
 * throw a TypeError, so fall back through progressively simpler variants.
 */
export async function captureScreen() {
  const md = navigator.mediaDevices;
  if (!md || typeof md.getDisplayMedia !== 'function') {
    const error = new Error('Screen sharing is not supported in this browser.');
    error.name = 'NotSupportedError';
    throw error;
  }

  const video = { frameRate: { ideal: 60, max: 60 } };
  const audio = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    suppressLocalAudioPlayback: false,
    channelCount: { ideal: 2 },
    sampleRate: { ideal: 48000 },
  };
  const variants = [
    {
      video,
      audio,
      systemAudio: 'include',
      surfaceSwitching: 'include',
      selfBrowserSurface: 'exclude',
      windowAudio: 'system',
    },
    { video, audio, systemAudio: 'include', surfaceSwitching: 'include', selfBrowserSurface: 'exclude' },
    { video, audio, systemAudio: 'include' },
    { video: true, audio: true },
  ];

  let lastError;
  for (let i = 0; i < variants.length; i += 1) {
    try {
      const stream = await md.getDisplayMedia(variants[i]);
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) videoTrack.contentHint = 'motion';
      return stream;
    } catch (error) {
      lastError = error;
      const name = error?.name;
      // Only constraint-shape problems are worth retrying. A cancelled picker
      // (NotAllowedError), missing display (NotFoundError) etc. is final.
      const retryable = name === 'TypeError' || name === 'OverconstrainedError';
      if (!retryable || i === variants.length - 1) throw error;
    }
  }
  throw lastError;
}

export async function captureCamera({ width = 1280, height = 720, frameRate = 30 } = {}) {
  const md = navigator.mediaDevices;
  if (!md || typeof md.getUserMedia !== 'function') {
    const error = new Error('Camera is not supported in this browser.');
    error.name = 'NotSupportedError';
    throw error;
  }
  const stream = await md.getUserMedia({
    video: {
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: frameRate, max: frameRate },
    },
    audio: false,
  });
  const track = stream.getVideoTracks()[0];
  if (track) track.contentHint = 'motion';
  return stream;
}

export async function captureMic() {
  const md = navigator.mediaDevices;
  if (!md || typeof md.getUserMedia !== 'function') {
    const error = new Error('Microphone is not supported in this browser.');
    error.name = 'NotSupportedError';
    throw error;
  }
  return md.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    video: false,
  });
}

const VIDEO_ORDER = ['video/h264', 'video/vp9', 'video/av1', 'video/vp8'];
const AUDIO_ORDER = ['audio/opus'];

function sortCodecs(codecs, order) {
  if (!codecs || !codecs.length) return null;
  const rank = (codec) => {
    const mime = String(codec.mimeType || '').toLowerCase();
    const index = order.indexOf(mime);
    return index === -1 ? order.length : index;
  };
  return codecs
    .map((codec, index) => ({ codec, index, rank: rank(codec) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.codec);
}

/**
 * Prefer H264, then VP9, AV1 and VP8 for video; Opus for audio. Must run
 * before createOffer()/createAnswer() for it to affect negotiation.
 */
export function applyCodecPreferences(pc) {
  if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpSender.getCapabilities !== 'function') return;
  let video = null;
  let audio = null;
  try {
    video = sortCodecs(RTCRtpSender.getCapabilities('video')?.codecs, VIDEO_ORDER);
    audio = sortCodecs(RTCRtpSender.getCapabilities('audio')?.codecs, AUDIO_ORDER);
  } catch {
    return;
  }
  for (const transceiver of pc.getTransceivers()) {
    const kind = transceiver.receiver?.track?.kind || transceiver.sender?.track?.kind;
    const prefs = kind === 'video' ? video : kind === 'audio' ? audio : null;
    if (!prefs) continue;
    try {
      transceiver.setCodecPreferences(prefs);
    } catch {
      /* leave browser defaults for this transceiver */
    }
  }
}

export async function tuneVideoSender(sender, { maxBitrate, maxFramerate = 30, degradationPreference = 'maintain-resolution' } = {}) {
  if (!sender?.getParameters || !sender?.setParameters) return false;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    const encoding = params.encodings[0];
    if (maxBitrate) encoding.maxBitrate = maxBitrate;
    if (maxFramerate) encoding.maxFramerate = maxFramerate;
    if (degradationPreference) params.degradationPreference = degradationPreference;
    await sender.setParameters(params);
    return true;
  } catch {
    return false;
  }
}

export async function tuneAudioSender(sender, maxBitrate) {
  if (!sender?.getParameters || !sender?.setParameters) return false;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) return false;
    params.encodings[0].maxBitrate = maxBitrate;
    await sender.setParameters(params);
    return true;
  } catch {
    return false;
  }
}

export const tuneScreenSender = (sender) =>
  tuneVideoSender(sender, { maxBitrate: BITRATE.screen, maxFramerate: 60, degradationPreference: 'maintain-resolution' });

export const tuneCameraSender = (sender, maxBitrate = BITRATE.camera) =>
  tuneVideoSender(sender, { maxBitrate, maxFramerate: 30, degradationPreference: 'maintain-resolution' });
