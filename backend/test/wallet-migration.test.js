const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { MongoClient } = require('mongodb');
const { createWalletEngine, mountWalletRoutes } = require('../wallet');

const uri = process.env.QELUNO_WALLET_TEST_URI;
const cutoff = '2024-01-01T00:00:00.000Z';
const oldIdentity = '2023-10-01T00:00:00.000Z';
const oldProfile = new Date('2023-11-01T00:00:00.000Z');
const newIdentity = '2024-02-01T00:00:00.000Z';
const newProfile = new Date('2024-02-02T00:00:00.000Z');

async function fixture(t) {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
  const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const identities = new Map();
  const options = {
    client, db, eligibilityCutoff: cutoff,
    lookupFirebaseUser: async (uid) => ({ uid, ...identities.get(uid) }),
  };
  const wallet = createWalletEngine(options);
  await wallet.initializeIndexes();
  async function seed(uid, identity, profile) {
    identities.set(uid, { metadata: { creationTime: identity } });
    await db.collection('users').insertOne({
      userId: uid, ...(profile === undefined ? {} : { createdAt: profile }),
      name: uid, friends: ['preserved-friend'], blockedUsers: [],
    });
  }
  return { db, wallet, options, seed, identities };
}

test('migration grants two fresh coins once and never trusts a client balance or cohort', { skip: !uri }, async (t) => {
  const { db, wallet, options, seed } = await fixture(t);
  await seed('existing', new Date(oldIdentity).toUTCString(), oldProfile);
  await seed('new', newIdentity, newProfile);
  await seed('cutoff', cutoff, new Date(cutoff));
  await seed('previously-funded', oldIdentity, oldProfile);
  await db.collection('coin_wallets').insertOne({
    _id: 'previously-funded', balance: 1, status: 'active', version: 2,
  });
  await db.collection('coin_ledger').insertOne({
    _id: { uid: 'previously-funded', operationId: 'starter' },
    uid: 'previously-funded', operationId: 'starter', kind: 'starter_grant',
    version: 1, delta: 2, balanceAfter: 2,
  });
  const originalProfile = await db.collection('users').findOne({ userId: 'existing' });
  const app = express();
  app.use(express.json());
  mountWalletRoutes(app, { wallet, verifyToken: async () => ({ uid: 'existing' }) });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const requests = await Promise.all([
    fetch(`http://127.0.0.1:${server.address().port}/wallet/v1/initialize`, {
      method: 'POST', headers: { authorization: 'Bearer genuine-existing-user', 'content-type': 'application/json' },
      body: JSON.stringify({ uid: 'new', balance: 50000, localCoins: 99999, initialGrant: 'starter', createdAt: newIdentity }),
    }).then(async (response) => {
      assert.equal(response.status, 200);
      return response.json();
    }),
    ...Array.from({ length: 7 }, () => createWalletEngine(options).initializeWallet('existing')),
  ]);
  assert.ok(requests.every(({ balance, version, initialGrant }) => balance === 2 && version === 1 && initialGrant === 'migration'));
  assert.equal(await wallet.getWallet('new'), null);
  assert.deepEqual(await db.collection('users').findOne({ userId: 'existing' }), originalProfile);
  for (const uid of ['new', 'cutoff']) {
    const [first, second] = await Promise.all([wallet.initializeWallet(uid), wallet.initializeWallet(uid)]);
    assert.equal(first.initialGrant, 'starter');
    assert.equal(first.balance, 2);
    assert.equal(second.version, 1);
    assert.equal((await wallet.getHistory(uid, { limit: 10 })).entries[0].kind, 'starter_grant');
  }

  await wallet.debit('existing', { operationId: 'after-migration', amount: 1 });
  const restarted = createWalletEngine(options);
  const reopened = await restarted.getSnapshot('existing');
  assert.equal(reopened.wallet.balance, 1);
  assert.equal(reopened.wallet.initialGrant, 'migration');
  const previouslyFunded = await restarted.initializeWallet('previously-funded');
  assert.equal(previouslyFunded.balance, 1);
  assert.equal(previouslyFunded.version, 2);
  assert.equal((await restarted.getHistory('previously-funded', { limit: 10 })).entries.length, 1);
  const history = await restarted.getHistory('existing', { limit: 10 });
  assert.deepEqual(history.entries.map(({ kind }) => kind), ['internal_debit', 'migration_credit']);
  for (const [uid, kind] of [['existing', 'starter_grant'], ['new', 'migration_credit']]) {
    await assert.rejects(db.collection('coin_ledger').insertOne({
      _id: `independent-${uid}`, uid, version: 100, kind,
    }), { code: 11000 });
  }
  await assert.rejects(wallet.credit('new', { operationId: 'migration', amount: 2 }), { code: 'invalid_operation' });
});

test('missing, conflicting, future or untrusted timestamps do not grant coins', { skip: !uri }, async (t) => {
  const { wallet, seed, identities } = await fixture(t);
  const cases = [
    ['no-firebase-time', undefined, oldProfile],
    ['no-profile-time', oldIdentity, undefined],
    ['old-uid-new-profile', oldIdentity, newProfile],
    ['new-uid-old-profile', newIdentity, oldProfile],
    ['profile-before-uid', oldIdentity, new Date('2023-09-01')],
    ['future-profile', oldIdentity, new Date('2100-01-01')],
    ['bad-firebase-time', 'not-a-date', oldProfile],
    ['normalized-invalid-date', '2023-02-31T00:00:00.000Z', oldProfile],
    ['ambiguous-firebase-time', '12', oldProfile],
    ['profile-date-as-string', oldIdentity, oldProfile.toISOString()],
  ];
  for (const [uid, identity, profile] of cases) {
    await seed(uid, identity, profile);
    const result = await wallet.initializeWallet(uid);
    assert.equal(result.status, 'migration_pending');
    assert.equal(result.balance, 0);
    assert.equal(result.initialGrant, undefined);
    assert.equal((await wallet.getHistory(uid, { limit: 10 })).entries.length, 0);
  }
  await seed('disabled', oldIdentity, oldProfile);
  identities.get('disabled').disabled = true;
  await assert.rejects(wallet.initializeWallet('disabled'), { code: 'unauthorized' });
  assert.equal(await wallet.getWallet('disabled'), null);
});

test('migration rolls back on ledger failure and retries an untouched Phase 1 pending wallet', { skip: !uri }, async (t) => {
  const { db, wallet, options, seed } = await fixture(t);
  await seed('fresh', oldIdentity, oldProfile);
  await seed('pending', oldIdentity, oldProfile);
  const pending = { _id: 'pending', version: 0, balance: 0, status: 'migration_pending' };
  await db.collection('coin_wallets').insertOne(pending);
  await db.command({ collMod: 'coin_ledger', validator: { kind: { $ne: 'migration_credit' } } });
  for (const uid of ['fresh', 'pending']) {
    await assert.rejects(wallet.initializeWallet(uid), { code: 121 });
    assert.equal(await db.collection('coin_ledger').countDocuments({ uid }), 0);
  }
  assert.equal(await wallet.getWallet('fresh'), null);
  assert.deepEqual(await db.collection('coin_wallets').findOne({ _id: 'pending' }), pending);
  await db.command({ collMod: 'coin_ledger', validator: {} });
  const reopened = createWalletEngine(options);
  const results = await Promise.all([reopened.initializeWallet('pending'), wallet.initializeWallet('pending')]);
  assert.ok(results.every(({ initialGrant, balance }) => initialGrant === 'migration' && balance === 2));
  assert.equal(await db.collection('coin_ledger').countDocuments({ uid: 'pending' }), 1);
  assert.equal((await wallet.initializeWallet('fresh')).initialGrant, 'migration');
});
