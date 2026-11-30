import assert from 'node:assert/strict';
import test from 'node:test';

const encoder = new TextEncoder();
const KEY = 'credential-key';
const toBase64 = (value) => Buffer.from(value).toString('base64');

async function encryptedCredential(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(KEY));
  const key = await crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { credential_ciphertext: toBase64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(value))))), credential_iv: toBase64(iv) };
}

const manifest = {
  protocol: 'music-provider', protocolVersion: '1.0', provider: { id: 'p', name: 'P' }, capabilities: ['search'],
  endpoints: { authenticate: 'https://provider.example/v1/auth/authenticate', terms: 'https://provider.example/terms', privacy: 'https://provider.example/privacy', search: 'https://provider.example/v1/catalog/search' },
};

// One Cache API for every simulated instance, like caches.default within a Cloudflare location.
function sharedCache() {
  const store = new Map();
  return {
    store,
    async match(request) { const hit = store.get(request.url); return hit ? new Response(hit) : undefined; },
    async put(request, response) { store.set(request.url, await response.text()); },
    async delete(request) { return store.delete(request.url); },
  };
}

async function setup() {
  const row = { id: 'cfg', user_id: 'u1', provider_id: 'p', auth_type: 'connection', provider_url: 'https://provider.example', updated_at: '2026-01-01T00:00:00.000Z', cached_expires_at: null, ...(await encryptedCredential({ connection: { url: 'https://provider.example?key=K', headers: {}, credentials: 'omit' }, manifest })) };
  const db = { prepare(sql) { return { bind() { return this; }, async first() { return sql.includes('luri_music_provider_configs WHERE id=?') ? row : null; }, async all() { return { results: [] }; }, async run() { return { meta: { changes: 1 } }; } }; } };
  return { PROVIDER_CREDENTIAL_KEY: KEY, LURI_MUSIC_DB: db };
}

function mockFetch(calls, { catalogStatus = 200 } = {}) {
  return async (url) => {
    const path = new URL(String(url)).pathname; calls.push(path);
    if (path === '/v1/auth/authenticate') return Response.json({ accessToken: 'token-1', tokenType: 'Bearer', expiresIn: 900, account: { status: 'active', expiresAt: '2027-01-01T00:00:00.000Z' } });
    if (path === '/.well-known/music-provider.json') return Response.json(manifest);
    return catalogStatus === 200 ? Response.json({ tracks: [], page: 1, hasMore: false }) : Response.json({ error: { code: 'access_denied', message: 'no' } }, { status: catalogStatus });
  };
}

const proxy = (handle, env) => handle(new Request('https://zhiyin.us.ci/api/providers/cfg/proxy', { method: 'POST', body: JSON.stringify({ kind: 'search', params: { q: 'a' } }) }), env, 'providers/cfg/proxy', { id: 'u1', email: 'a@b.c', display_name: 'A' });

test('a new instance reuses the token another instance obtained, and the saved manifest skips discovery', async () => {
  const originalFetch = globalThis.fetch; const originalCaches = globalThis.caches;
  const cache = sharedCache(); globalThis.caches = { default: cache };
  try {
    const env = await setup(); const calls = [];
    globalThis.fetch = mockFetch(calls);
    const first = await import('../functions/luri-music/providers.js?instance=1');
    assert.equal((await proxy(first.handleProviderRequest, env)).status, 200);
    assert.deepEqual(calls, ['/v1/auth/authenticate', '/v1/catalog/search'], 'No discovery request when a manifest is saved');
    assert.equal(cache.store.size, 1, 'The token is shared through the Cache API');
    assert.ok(![...cache.store.values()][0].includes('token-1'), 'The shared token is encrypted');

    calls.length = 0;
    const second = await import('../functions/luri-music/providers.js?instance=2');
    assert.equal((await proxy(second.handleProviderRequest, env)).status, 200);
    assert.deepEqual(calls, ['/v1/catalog/search'], 'A fresh instance does not authenticate again');
  } finally { globalThis.fetch = originalFetch; globalThis.caches = originalCaches; }
});

test('a rejected token is dropped from memory and the shared cache', async () => {
  const originalFetch = globalThis.fetch; const originalCaches = globalThis.caches;
  const cache = sharedCache(); globalThis.caches = { default: cache };
  try {
    const env = await setup(); const calls = [];
    globalThis.fetch = mockFetch(calls);
    const instance = await import('../functions/luri-music/providers.js?instance=3');
    await proxy(instance.handleProviderRequest, env);
    assert.equal(cache.store.size, 1);
    globalThis.fetch = mockFetch(calls, { catalogStatus: 401 });
    assert.equal((await proxy(instance.handleProviderRequest, env)).status, 401);
    assert.equal(cache.store.size, 0, 'The next request authenticates again');
  } finally { globalThis.fetch = originalFetch; globalThis.caches = originalCaches; }
});

test('when the saved authenticate endpoint fails, discovery is read again once', async () => {
  const originalFetch = globalThis.fetch; const originalCaches = globalThis.caches;
  globalThis.caches = { default: sharedCache() };
  try {
    const env = await setup(); const calls = []; let attempts = 0;
    const normal = mockFetch(calls);
    globalThis.fetch = async (url, options) => {
      if (new URL(String(url)).pathname === '/v1/auth/authenticate' && attempts++ === 0) { calls.push('/v1/auth/authenticate'); return new Response('gone', { status: 404 }); }
      return normal(url, options);
    };
    const instance = await import('../functions/luri-music/providers.js?instance=4');
    assert.equal((await proxy(instance.handleProviderRequest, env)).status, 200);
    assert.deepEqual(calls, ['/v1/auth/authenticate', '/.well-known/music-provider.json', '/v1/auth/authenticate', '/v1/catalog/search']);
  } finally { globalThis.fetch = originalFetch; globalThis.caches = originalCaches; }
});

test('a capability missing from the saved manifest is found by reading the current discovery document', async () => {
  const originalFetch = globalThis.fetch; const originalCaches = globalThis.caches;
  globalThis.caches = { default: sharedCache() };
  try {
    // Saved before the Provider offered playlists; the live document has them.
    const env = await setup(); const calls = [];
    const live = { ...manifest, capabilities: [...manifest.capabilities, 'playlists'], endpoints: { ...manifest.endpoints, playlists: 'https://provider.example/v1/catalog/playlists' } };
    globalThis.fetch = async (url) => {
      const path = new URL(String(url)).pathname; calls.push(path);
      if (path === '/v1/auth/authenticate') return Response.json({ accessToken: 'token-1', tokenType: 'Bearer', expiresIn: 900 });
      if (path === '/.well-known/music-provider.json') return Response.json(live);
      if (path === '/v1/catalog/playlists') return Response.json({ platform: 'netease', playlists: [{ id: '1' }], nextCursor: null });
      return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    };
    const instance = await import('../functions/luri-music/providers.js?instance=5');
    const response = await instance.handleProviderRequest(new Request('https://zhiyin.us.ci/api/providers/cfg/proxy', { method: 'POST', body: JSON.stringify({ kind: 'playlists', params: { platform: 'netease', category: 'recommend' } }) }), env, 'providers/cfg/proxy', { id: 'u1', email: 'a@b.c', display_name: 'A' });
    assert.equal(response.status, 200, 'Playlists are served, not reported as unsupported');
    assert.deepEqual(calls, ['/v1/auth/authenticate', '/.well-known/music-provider.json', '/v1/catalog/playlists']);
  } finally { globalThis.fetch = originalFetch; globalThis.caches = originalCaches; }
});
