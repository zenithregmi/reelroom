import test from 'node:test';
import assert from 'node:assert/strict';

import turnFunction from '../netlify/functions/turn.js';

const realFetch = globalThis.fetch;
const realEnv = {
  TURN_KEY_ID: process.env.TURN_KEY_ID,
  TURN_KEY_API_TOKEN: process.env.TURN_KEY_API_TOKEN,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(realEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function configureEnv() {
  process.env.TURN_KEY_ID = 'key-123';
  process.env.TURN_KEY_API_TOKEN = 'secret-token';
}

async function readJson(response) {
  return JSON.parse(await response.text());
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
  restoreEnv();
});

test('returns an empty 200 payload when TURN is not configured', async () => {
  delete process.env.TURN_KEY_ID;
  delete process.env.TURN_KEY_API_TOKEN;

  let fetched = false;
  globalThis.fetch = async () => {
    fetched = true;
    throw new Error('should not be called');
  };

  const response = await turnFunction(new Request('https://reelroom.test/api/turn'));
  assert.equal(response.status, 200);
  const body = await readJson(response);
  assert.equal(body.turnEnabled, false);
  assert.deepEqual(body.iceServers, []);
  assert.equal(fetched, false);
});

test('requests Cloudflare credentials and returns sanitized ICE servers', async () => {
  configureEnv();
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, init };
    return new Response(
      JSON.stringify({
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478'] },
          {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
            username: 'user-1',
            credential: 'cred-1',
            extra: 'must not leak',
          },
        ],
      }),
      { status: 201, headers: { 'content-type': 'application/json' } },
    );
  };

  const response = await turnFunction(new Request('https://reelroom.test/api/turn'));
  assert.equal(response.status, 200);
  const body = await readJson(response);
  assert.equal(body.turnEnabled, true);
  assert.equal(body.iceServers.length, 2);
  assert.deepEqual(body.iceServers[0], { urls: ['stun:stun.cloudflare.com:3478'] });
  assert.deepEqual(body.iceServers[1], {
    urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
    username: 'user-1',
    credential: 'cred-1',
  });
  assert.equal(Object.hasOwn(body.iceServers[1], 'extra'), false);

  assert.equal(
    captured.url,
    'https://rtc.live.cloudflare.com/v1/turn/keys/key-123/credentials/generate-ice-servers',
  );
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.authorization, 'Bearer secret-token');
  assert.equal(captured.init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(captured.init.body), { ttl: 21600 });
});

test('falls back to an empty 200 payload when Cloudflare responds with an error', async () => {
  configureEnv();
  globalThis.fetch = async () => new Response('nope', { status: 403 });

  const response = await turnFunction(new Request('https://reelroom.test/api/turn'));
  assert.equal(response.status, 200);
  const body = await readJson(response);
  assert.equal(body.turnEnabled, false);
  assert.deepEqual(body.iceServers, []);
});

test('falls back to an empty 200 payload when the fetch throws or returns junk', async () => {
  configureEnv();
  globalThis.fetch = async () => {
    throw new TypeError('network down');
  };
  let response = await turnFunction(new Request('https://reelroom.test/api/turn'));
  assert.equal(response.status, 200);
  assert.equal((await readJson(response)).turnEnabled, false);

  globalThis.fetch = async () => new Response(JSON.stringify({ iceServers: [{}] }), { status: 201 });
  response = await turnFunction(new Request('https://reelroom.test/api/turn'));
  assert.equal(response.status, 200);
  const body = await readJson(response);
  assert.equal(body.turnEnabled, false);
  assert.deepEqual(body.iceServers, []);

  globalThis.fetch = async () => new Response('not json', { status: 201 });
  response = await turnFunction(new Request('https://reelroom.test/api/turn'));
  assert.equal(response.status, 200);
  assert.equal((await readJson(response)).turnEnabled, false);
});

test('rejects unsupported methods and answers OPTIONS', async () => {
  const deleteResponse = await turnFunction(new Request('https://reelroom.test/api/turn', { method: 'DELETE' }));
  assert.equal(deleteResponse.status, 405);

  const optionsResponse = await turnFunction(new Request('https://reelroom.test/api/turn', { method: 'OPTIONS' }));
  assert.equal(optionsResponse.status, 204);
});

test('encodes the key id in the Cloudflare URL', async () => {
  process.env.TURN_KEY_ID = 'k1/../weird id';
  process.env.TURN_KEY_API_TOKEN = 't';
  let capturedUrl = '';
  globalThis.fetch = async (url) => {
    capturedUrl = url;
    return new Response(JSON.stringify({ iceServers: [] }), { status: 201 });
  };
  await turnFunction(new Request('https://reelroom.test/api/turn'));
  assert.ok(capturedUrl.includes('/keys/k1%2F..%2Fweird%20id/credentials/generate-ice-servers'));
});

test('missing key id alone still reports unconfigured', async () => {
  process.env.TURN_KEY_API_TOKEN = 'only-token';
  delete process.env.TURN_KEY_ID;
  const response = await turnFunction(new Request('https://reelroom.test/api/turn'));
  assert.equal(response.status, 200);
  assert.equal((await readJson(response)).turnEnabled, false);
});
