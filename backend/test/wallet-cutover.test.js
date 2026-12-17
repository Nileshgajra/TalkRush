const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { mountWalletRoutes } = require('../wallet');
const { createPaidFeaturePolicy, hostedWalletEnabled, PAID_FEATURES_PAUSED } = require('../wallet-cutover');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('secure paid mode only accepts enforcement and pause', () => {
  assert.deepEqual(createPaidFeaturePolicy(false, 'enforced'), { enforced: false, paused: false });
  assert.deepEqual(createPaidFeaturePolicy(false, 'paused'), { enforced: false, paused: false });
  assert.deepEqual(createPaidFeaturePolicy(true, 'paused'), { enforced: true, paused: true });
  assert.throws(() => createPaidFeaturePolicy(true, 'legacy'));
  assert.throws(() => createPaidFeaturePolicy(true, 'pausd'));
});

test('the rollback keeps wallet reads open and blocks the HTTP initialization route', async (t) => {
  const app = express();
  const wallet = {
    getWallet: async () => ({ balance: 1 }),
    initializeWallet: async () => { assert.fail('Paused initialization cannot write'); },
  };
  mountWalletRoutes(app, { wallet, verifyToken: async () => ({ uid: 'fixture' }), initializeBlocked: PAID_FEATURES_PAUSED });
  const port = await listen(t, http.createServer(app));
  const headers = { authorization: 'Bearer fixture' };
  const base = `http://127.0.0.1:${port}/wallet/v1`;
  const stopped = await fetch(base + '/initialize', { headers, method: 'POST' });
  assert.equal(stopped.status, 503);
  assert.deepEqual(await stopped.json(), PAID_FEATURES_PAUSED);
  assert.deepEqual(await (await fetch(base + '/balance', { headers })).json(), { balance: 1 });
});

test('hosted wallet requires explicit Atlas activation and fails closed on invalid configuration', () => {
  const env = {
    NODE_ENV: 'production',
    QELUNO_WALLET_HOSTED: 'true',
    QELUNO_WALLET_PAID_MODE: 'paused',
    MONGODB_URI: 'mongodb+srv://fixture.mongodb.net/test',
  };
  assert.equal(hostedWalletEnabled({ NODE_ENV: 'production' }), false);
  assert.equal(hostedWalletEnabled({ ...env, QELUNO_WALLET_HOSTED: 'false' }), false);
  assert.equal(hostedWalletEnabled(env), true);
  assert.equal(hostedWalletEnabled({ ...env, QELUNO_WALLET_PAID_MODE: 'enforced' }), true);
  for (const changes of [
    { NODE_ENV: 'test' }, { QELUNO_WALLET_HOSTED: 'yes' }, { QELUNO_WALLET_PAID_MODE: undefined },
    { QELUNO_WALLET_PAID_MODE: 'legacy' }, { MONGODB_URI: 'mongodb://127.0.0.1/test' },
    { MONGODB_URI: 'mongodb+srv://fixture.mongodb.net/not-test' },
  ]) assert.throws(() => hostedWalletEnabled({ ...env, ...changes }));
});
