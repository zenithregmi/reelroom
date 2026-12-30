// Netlify Function: hands the browser short-lived ICE servers from Cloudflare's
// TURN service. When TURN is not configured (or Cloudflare is unreachable) it
// answers 200 with an empty list so the client quietly falls back to STUN.

const CLOUDFLARE_ENDPOINT = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const TTL_SECONDS = 21600;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function cleanIceServers(raw) {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const cleaned = [];
  for (const item of list) {
    if (!item || !item.urls) continue;
    const urls = (Array.isArray(item.urls) ? item.urls : [item.urls]).filter(
      (url) => typeof url === 'string' && url.trim(),
    );
    if (!urls.length) continue;
    const server = { urls };
    if (typeof item.username === 'string' && item.username) server.username = item.username;
    if (typeof item.credential === 'string' && item.credential) server.credential = item.credential;
    cleaned.push(server);
  }
  return cleaned;
}

export default async function turnFunction(request) {
  const method = (request?.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { allow: 'GET, POST, OPTIONS' } });
  }
  if (method !== 'GET' && method !== 'POST') {
    return json({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST, OPTIONS' });
  }

  const keyId = process.env.TURN_KEY_ID;
  const apiToken = process.env.TURN_KEY_API_TOKEN;
  if (!keyId || !apiToken) {
    return json({ iceServers: [], turnEnabled: false, reason: 'turn_not_configured' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const endpoint = `${CLOUDFLARE_ENDPOINT}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ttl: TTL_SECONDS }),
      signal: controller.signal,
    });

    if (!response.ok) {
      console.warn(`[turn] Cloudflare responded with ${response.status}`);
      return json({ iceServers: [], turnEnabled: false, reason: 'turn_upstream_error' });
    }

    const payload = await response.json().catch(() => null);
    const iceServers = cleanIceServers(payload?.iceServers);
    if (!iceServers.length) {
      return json({ iceServers: [], turnEnabled: false, reason: 'turn_empty' });
    }
    return json({ iceServers, turnEnabled: true, ttl: TTL_SECONDS });
  } catch (error) {
    console.warn('[turn] Cloudflare request failed:', error?.message || error);
    return json({ iceServers: [], turnEnabled: false, reason: 'turn_unreachable' });
  } finally {
    clearTimeout(timer);
  }
}
