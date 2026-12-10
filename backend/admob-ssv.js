const { createPublicKey, verify } = require('node:crypto');
const { Buffer } = require('node:buffer');

const GOOGLE_KEYS = 'https://www.gstatic.com/admob/reward/verifier-keys.json';
const GOOGLE_TEST_KEYS = 'https://www.gstatic.com/admob/reward/verifier-keys-test.json';
const CACHE_MS = 12 * 60 * 60 * 1000;

class RewardCallbackError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function createGoogleKeyLookup(url = GOOGLE_KEYS) {
  let cache = new Map();
  let expiresAt = 0;
  let lastRefresh = 0;
  let refreshing;
  return async (keyId) => {
    const now = Date.now();
    if (expiresAt > now && cache.has(keyId)) return cache.get(keyId);
    if (!refreshing && (expiresAt <= now || now - lastRefresh >= 60000)) {
      lastRefresh = now;
      refreshing = (async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
        if (!response.ok) throw new Error('Google verifier keys unavailable');
        const { keys } = await response.json();
        const next = new Map(keys.map(({ keyId: id, pem }) => [String(id), createPublicKey(pem)]));
        if (!next.size) throw new Error('Google returned no verifier keys');
        cache = next;
        expiresAt = Date.now() + CACHE_MS;
      })().finally(() => { refreshing = undefined; });
    }
    if (refreshing) await refreshing;
    return cache.get(keyId);
  };
}

function createAdMobVerifier(lookupKey = createGoogleKeyLookup()) {
  return async (requestUrl) => {
    const separator = requestUrl.indexOf('?');
    const raw = separator === -1 ? '' : requestUrl.slice(separator + 1);
    if (raw.length > 8192 || !raw) throw new RewardCallbackError('malformed_callback', 400);
    const parts = /^(.*)&signature=([A-Za-z0-9_%-]+(?:=|%3[Dd]){0,2})&key_id=(\d{1,19})$/.exec(raw);
    if (!parts) throw new RewardCallbackError('malformed_callback', 400);
    const [, content, encodedSignature, keyId] = parts;
    const parameters = new Map();
    let signedContent;
    let signature;
    try {
      for (const entry of content.split('&')) {
        const equals = entry.indexOf('=');
        if (equals <= 0) throw new Error('Invalid parameter');
        const name = decodeURIComponent(entry.slice(0, equals));
        const value = decodeURIComponent(entry.slice(equals + 1));
        if (!/^[a-z_]+$/.test(name) || /[&#]/.test(value) ||
            parameters.has(name) || name === 'signature' || name === 'key_id') throw new Error('Ambiguous parameter');
        parameters.set(name, value);
      }
      // Google Tink verifies URI.getQuery() bytes, in the original order.
      signedContent = Buffer.from(decodeURIComponent(content), 'utf8');
      signature = decodeURIComponent(encodedSignature);
      if (!/^[A-Za-z0-9_-]+={0,2}$/.test(signature)) throw new Error('Invalid signature encoding');
    } catch {
      throw new RewardCallbackError('malformed_callback', 400);
    }
    let key;
    try {
      key = await lookupKey(keyId);
    } catch {
      throw new RewardCallbackError('verifier_unavailable', 503);
    }
    if (!key || !verify('sha256', signedContent, key, Buffer.from(signature, 'base64url'))) {
      throw new RewardCallbackError('invalid_signature', 403);
    }
    return parameters;
  };
}

const createAdMobProbeVerifier = () => createAdMobVerifier(createGoogleKeyLookup(GOOGLE_TEST_KEYS));

module.exports = { RewardCallbackError, createAdMobVerifier, createAdMobProbeVerifier };
