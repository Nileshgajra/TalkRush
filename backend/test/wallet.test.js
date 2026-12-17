const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { MongoClient } = require('mongodb');
const { createWalletEngine, mountWalletRoutes, walletTestEnabled, assertWalletTestConnection } = require('../wallet');

test('test wallet cannot run in production or target the hosted database', () => {
  assert.equal(walletTestEnabled({ NODE_ENV: 'production', QELUNO_WALLET_ENABLED: 'true' }), false);
  assert.equal(walletTestEnabled({ NODE_ENV: 'test' }), false);
  assert.equal(walletTestEnabled({ NODE_ENV: 'test', QELUNO_WALLET_ENABLED: 'true' }), true);
  assert.throws(() => assertWalletTestConnection('mongodb://example.com/qeluno_wallet_test?replicaSet=rs'), /loopback/);
  assert.throws(() => assertWalletTestConnection('mongodb://127.0.0.1/test?replicaSet=rs'), /isolated/);
  assert.doesNotThrow(() => assertWalletTestConnection('mongodb://127.0.0.1/qeluno_wallet_test?replicaSet=rs'));
  assert.throws(() => createWalletEngine({ db: { databaseName: 'test' } }), /configured mode/);
});

async function openApi(t, wallet) {
  const app = express();
  app.use(express.json());
  mountWalletRoutes(app, {
    wallet,
    verifyToken: async (token) => {
      if (token !== 'alice' && token !== 'bob') throw new Error('Invalid token');
      return { uid: token };
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (path, options) => fetch(`http://127.0.0.1:${server.address().port}/wallet/v1${path}`, options);
}

test('HTTP identity, private balance and history, bounded pagination, and no mutation routes', async (t) => {
  const seen = [];
  const request = await openApi(t, {
    initializeWallet: async (uid) => { seen.push(uid); return { balance: 2, version: 1 }; },
    getWallet: async (uid) => ({ balance: uid === 'alice' ? 2 : 7, version: 1 }),
    getHistory: async (uid, options) => ({ uid, options }),
  });
  const alice = { authorization: 'Bearer alice' };
  const bob = { authorization: 'Bearer bob' };
  assert.equal((await request('/balance')).status, 401);
  assert.equal((await request('/balance', { headers: { authorization: 'Bearer fake' } })).status, 401);
  const initialized = await request('/initialize', {
    method: 'POST', headers: { ...alice, 'content-type': 'application/json' },
    body: JSON.stringify({ uid: 'bob', delta: 999 }),
  });
  assert.equal(initialized.status, 200);
  assert.equal(initialized.headers.get('cache-control'), 'no-store');
  assert.deepEqual(seen, ['alice']);
  assert.equal((await (await request('/balance?uid=alice', { headers: bob })).json()).balance, 7);
  assert.deepEqual(await (await request('/history?limit=1&beforeVersion=2', { headers: alice })).json(),
    { uid: 'alice', options: { limit: 1, beforeVersion: 2 } });
  assert.equal((await request('/history?limit=101', { headers: alice })).status, 400);
  assert.equal((await request('/credit', { method: 'POST', headers: alice })).status, 404);
  assert.equal((await request('/debit', { method: 'POST', headers: alice })).status, 404);
});

const uri = process.env.QELUNO_WALLET_TEST_URI;
test('MongoDB replica set wallet transactions, concurrency, and reconnect', { skip: !uri }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const name = 'qeluno_wallet_test_' + randomUUID().replaceAll('-', '');
  const client = await new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
  const db = client.db(name);
  t.after(async () => {
    try { await db.dropDatabase(); } finally { await client.close(); }
  });

  const newDate = '2024-02-01T00:00:00.000Z';
  const oldDate = '2023-01-01T00:00:00.000Z';
  const settings = {
    eligibilityCutoff: '2024-01-01T00:00:00.000Z',
    lookupFirebaseUser: async (uid) => ({ uid, metadata: { creationTime: uid === 'old-identity' ? oldDate : newDate } }),
  };
  const wallet = createWalletEngine({ client, db, ...settings });
  await wallet.initializeIndexes();
  await db.collection('users').insertMany([
    { userId: 'alice', createdAt: new Date(newDate) },
    { userId: 'bob', createdAt: new Date(newDate) },
    { userId: 'old-profile', createdAt: new Date(oldDate) },
    { userId: 'old-identity', createdAt: new Date(newDate) },
    { userId: 'missing-timestamp' },
  ]);

  await assert.rejects(wallet.initializeWallet('unregistered'), { code: 'profile_required' });
  for (const uid of ['old-profile', 'old-identity', 'missing-timestamp']) {
    const pending = await wallet.initializeWallet(uid);
    assert.equal(pending.status, 'migration_pending');
    assert.equal(pending.balance, 0);
    await assert.rejects(wallet.credit(uid, { operationId: 'blocked', amount: 1 }), { code: 'wallet_unavailable' });
  }
  const starters = await Promise.all(Array.from({ length: 8 }, () => wallet.initializeWallet('alice')));
  assert.ok(starters.every((wallet) => wallet.balance === 2 && wallet.version === 1));
  assert.equal((await wallet.getHistory('alice', { limit: 100 })).entries.length, 1);
  await wallet.initializeWallet('bob');

  const request = { operationId: 'duplicate', amount: 1 };
  const duplicates = await Promise.all(Array.from({ length: 8 }, () => wallet.debit('alice', request)));
  assert.ok(duplicates.every((entry) => entry.version === 2 && entry.balanceAfter === 1));
  await assert.rejects(wallet.credit('alice', request), { code: 'operation_conflict' });
  await assert.rejects(wallet.credit('alice', { operationId: 'starter', amount: 1 }), { code: 'invalid_operation' });
  await assert.rejects(wallet.credit('alice', { operationId: 'fraction', amount: 0.5 }), { code: 'invalid_operation' });

  const spends = await Promise.allSettled([
    wallet.debit('alice', { operationId: 'spend-a', amount: 1 }),
    wallet.debit('alice', { operationId: 'spend-b', amount: 1 }),
  ]);
  assert.equal(spends.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(spends.find((result) => result.status === 'rejected').reason.code, 'insufficient_coins');
  assert.equal((await wallet.getWallet('alice')).balance, 0);

  // Force the ledger insert to fail after the wallet update in the transaction.
  await db.collection('coin_ledger').insertOne({
    _id: 'forced-version-conflict', uid: 'bob', version: 2,
  });
  await assert.rejects(wallet.credit('bob', { operationId: 'rollback-proof', amount: 1 }), { code: 11000 });
  assert.equal((await wallet.getWallet('bob')).balance, 2);
  await db.collection('coin_ledger').deleteOne({ _id: 'forced-version-conflict' });

  const otherClient = await new MongoClient(uri).connect();
  t.after(() => otherClient.close());
  const otherProcess = createWalletEngine({ client: otherClient, db: otherClient.db(name), ...settings });
  const reward = { operationId: 'example-internal-credit', amount: 1 };
  const creditResults = await Promise.all([wallet.credit('alice', reward), otherProcess.credit('alice', reward)]);
  assert.ok(creditResults.every((entry) => entry.version === 4 && entry.balanceAfter === 1));
  assert.equal((await otherProcess.getWallet('alice')).balance, 1);
  assert.equal((await otherProcess.getWallet('bob')).balance, 2);
  const firstPage = await otherProcess.getHistory('alice', { limit: 2 });
  assert.deepEqual(firstPage.entries.map((entry) => entry.version), [4, 3]);
  const secondPage = await otherProcess.getHistory('alice', { limit: 2, beforeVersion: firstPage.nextBeforeVersion });
  assert.deepEqual(secondPage.entries.map((entry) => entry.version), [2, 1]);
  assert.equal(secondPage.nextBeforeVersion, null);
});
