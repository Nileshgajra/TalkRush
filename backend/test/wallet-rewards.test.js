const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes, randomUUID, sign } = require('node:crypto');
const { Buffer } = require('node:buffer');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const express = require('express');
const { MongoClient } = require('mongodb');
const ts = require('typescript');
const { createAdMobVerifier } = require('../admob-ssv');
const { mountAdMobCallback } = require('../wallet-rewards');
const { createWalletEngine } = require('../wallet');

const uri = process.env.QELUNO_WALLET_TEST_URI;
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const verify = createAdMobVerifier(async (keyId) => keyId === '7' ? publicKey : undefined);

test('preview config applies device hashes before SDK initialization and defaults to demo', async () => {
  const code = ts.transpileModule(readFileSync(require.resolve('../../components/adConfig.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const hash = 'ABCDEF0123456789'.repeat(2);
  for (const ids of [undefined, 'invalid', hash, hash + ',bad']) {
    const calls = [];
    const sdk = () => ({
      setRequestConfiguration: async config => calls.push(config.testDeviceIdentifiers.join(',')),
      initialize: async () => calls.push('initialize'),
    });
    const exports = {};
    vm.runInNewContext(code, { exports, require: name => name === 'react' ? {} : sdk,
      process: { env: { EXPO_PUBLIC_QELUNO_HOSTED_WALLET: 'true', EXPO_PUBLIC_QELUNO_ADMOB_TEST_DEVICE_IDS: ids } } });
    assert.equal(await exports.adsReady, ids === hash);
    assert.deepEqual(calls, ids === hash ? [hash, 'initialize'] : ['initialize']);
  }
});

function signedUrl(fields) {
  const query = Object.entries(fields).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join('&');
  const signature = sign('sha256', Buffer.from(decodeURIComponent(query)), privateKey).toString('base64url');
  return `/wallet/v1/admob/ssv?${query}&signature=${signature}&key_id=7`;
}

test('SSV verification preserves Google query order and rejects ambiguous or tampered input', async () => {
  const signed = signedUrl({ reward_item: 'coin', user_id: 'tester+one', custom_data: 'encoded value' });
  assert.equal((await verify(signed)).get('user_id'), 'tester+one');
  assert.equal((await verify(signed)).get('custom_data'), 'encoded value');
  await assert.rejects(verify(signed.replace('reward_item=coin', 'reward_item=coins')), { code: 'invalid_signature' });
  await assert.rejects(verify(signed.replace('key_id=7', 'key_id=8')), { code: 'invalid_signature' });
  await assert.rejects(verify(signed.replace('reward_item=coin', 'reward_item=coin&reward_item=coin')), { code: 'malformed_callback' });
  await assert.rejects(verify(signedUrl({ custom_data: 'attempt&user_id=other' })), { code: 'malformed_callback' });
  await assert.rejects(verify('/wallet/v1/admob/ssv?reward_amount=1'), { code: 'malformed_callback' });
  const unavailable = createAdMobVerifier(async () => { throw new Error('offline'); });
  await assert.rejects(unavailable(signed), { code: 'verifier_unavailable' });
});

async function openCallback(t, rewards, verifyProbe, log = () => {}) {
  const app = express();
  mountAdMobCallback(app, rewards, verify, verifyProbe, log);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (url) => fetch('http://127.0.0.1:' + server.address().port + url);
}

test('callback diagnostics correlate events, redact inputs and preserve test-key isolation', async t => {
  const logs = [];
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const request = await openCallback(t, {
    isProbe: p => p.get('custom_data') === 'probe-qeluno-admob-url-check-v1',
    enqueue: async () => { throw new Error('private storage detail'); },
  }, createAdMobVerifier(async () => key.publicKey), line => logs.push(JSON.parse(line)));
  const attempt = randomBytes(32).toString('base64url');
  const data = { custom_data: attempt, user_id: 'private-user', transaction_id: 'private-transaction',
    reward_item: 'Coin', reward_amount: '1', ad_unit: '9182662547', timestamp: Date.now() };
  const url = signedUrl(data);
  const testUrl = value => {
    const content = signedUrl({ ...data, custom_data: value }).split('?')[1].split('&signature=')[0];
    return '/wallet/v1/admob/ssv?' + content + '&signature=' +
      sign('sha256', Buffer.from(content), key.privateKey).toString('base64url') + '&key_id=8';
  };
  assert.equal((await request(testUrl(attempt))).status, 403);
  assert.equal(logs[0].outcome, 'received');
  assert.equal(logs[0].request, logs[1].request);
  assert.equal(logs[1].signedBy, 'test');
  assert.equal(logs[1].reason, 'test_key_non_probe');
  assert.equal((await request(testUrl('probe-qeluno-admob-url-check-v1'))).status, 200);
  assert.equal(logs.at(-1).outcome, 'probe');
  assert.equal((await request(url)).status, 503);
  assert.equal(logs.at(-1).signedBy, 'production');
  assert.equal(logs.at(-1).reason, 'internal_error');
  assert.equal((await request(url.replace('Coin', 'coin'))).status, 403);
  assert.equal(logs.at(-1).reason, 'invalid_signature');
  assert.equal(logs.at(-1).attemptRef, undefined);
  for (const secret of [attempt, data.user_id, data.transaction_id, 'signature=', 'private storage detail']) {
    assert.equal(JSON.stringify(logs).includes(secret), false);
  }
});

test('callbacks ask Google to retry when the inbox is unavailable', async (t) => {
  let storageOnline = false;
  let credited = 0;
  const request = await openCallback(t, {
    enqueue: async () => {
      if (!storageOnline) throw new Error('Database unavailable');
      return 'transaction';
    },
    credit: async () => { credited++; },
  });
  const url = signedUrl({ user_id: 'alice' });
  assert.equal((await request(url)).status, 503);
  assert.equal(credited, 0);
  storageOnline = true;
  assert.equal((await request(url)).status, 200);
  assert.equal(credited, 1);
});

test('both placements supply SSV data and SDK completion asks the server for status without sending a credit', async () => {
  const code = ts.transpileModule(readFileSync(require.resolve('../../app/utils/walletRewards.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const calls = [];
  const ads = [];
  let demoOnly = false;
  const dependencies = {
    '../../components/adConfig': { adsReady: Promise.resolve(true), rewardUnit: 'test-unit' },
    './walletClient': { getWalletAccount: () => 'tester' },
    '../../socket': {
      connected: true,
      timeout: () => ({ emitWithAck: async (event, data) => {
        calls.push({ event, data });
        if (event === 'wallet:reward-start') return demoOnly
          ? { adUnitId: 'ca-app-pub-3940256099942544/5224354917', userId: 'tester', demoOnly }
          : { adUnitId: 'test-unit', userId: 'tester', attemptId: 'server-attempt' };
        return { verified: false, wallet: { balance: 2, version: 1 } };
      } }),
    },
    'react-native-google-mobile-ads': {
      AdEventType: { CLOSED: 'closed', ERROR: 'error' },
      RewardedAdEventType: { LOADED: 'loaded', EARNED_REWARD: 'earned' },
      RewardedAd: { createForAdRequest(unit, options) {
        ads.push({ unit, options });
        const callbacks = new Map();
        return {
          addAdEventListener: (event, handler) => { callbacks.set(event, handler); return () => callbacks.delete(event); },
          load: () => callbacks.get('loaded')(),
          show: async () => {
            callbacks.get('earned')();
            callbacks.get('closed')();
          },
        };
      } },
    },
  };
  const exports = {};
  vm.runInNewContext(code, { exports, require: (name) => dependencies[name], setTimeout, clearTimeout });
  for (const placement of ['home', 'skip']) {
    const gate = placement === 'skip' ? 'gate-one' : undefined;
    const completion = await exports.playWalletReward(placement, gate);
    assert.equal(completion.completedLocally, true);
    assert.equal(completion.demoOnly, false);
    assert.equal((await exports.getWalletRewardStatus(placement, gate)).verified, false);
  }
  assert.deepEqual(calls.map(({ event }) => event),
    ['wallet:reward-start', 'wallet:reward-status', 'wallet:reward-start', 'wallet:reward-status']);
  assert.equal(calls[2].data.gateId, 'gate-one');
  assert.equal(calls[0].data.requestedUnit, 'test-unit');
  assert.equal(calls[2].data.requestedUnit, 'test-unit');
  for (const { options } of ads) {
    assert.equal(options.serverSideVerificationOptions.userId, 'tester');
    assert.equal(options.serverSideVerificationOptions.customData, 'server-attempt');
  }
  demoOnly = true;
  const demo = await exports.playWalletReward('home', undefined, () => assert.fail('Demo ads cannot create a verification attempt'));
  assert.equal(demo.completedLocally, true);
  assert.equal(demo.demoOnly, true);
  assert.equal(ads.at(-1).options.serverSideVerificationOptions, undefined);
});

test('verified rewards, duplicates, delayed delivery, rollback and restart on a MongoDB replica set', { skip: !uri }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
  const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const profileDate = new Date('2024-02-01');
  await db.collection('users').insertMany([{ userId: 'alice', createdAt: profileDate }, {
    userId: 'bob', createdAt: profileDate,
  }]);
  let clock = Date.now();
  const probe = 'probe-' + randomBytes(24).toString('base64url');
  const options = {
    client, db, eligibilityCutoff: '2024-01-01',
    lookupFirebaseUser: async (uid) => ({ uid, metadata: { creationTime: profileDate.toISOString() } }),
    rewardOptions: { now: () => clock, probe },
  };
  const wallet = createWalletEngine(options);
  await wallet.initializeIndexes();
  await wallet.rewards.initializeIndexes();
  await wallet.initializeWallet('alice');
  await wallet.initializeWallet('bob');
  const probeKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const logs = [];
  const request = await openCallback(t, wallet.rewards,
    createAdMobVerifier(async (keyId) => keyId === '8' ? probeKeys.publicKey : undefined),
    line => logs.push(JSON.parse(line)));
  const signAsProbe = (attemptId) => {
    const content = `ad_unit=5224354917&custom_data=${attemptId}`;
    return `/wallet/v1/admob/ssv?${content}&signature=${sign('sha256', Buffer.from(content), probeKeys.privateKey).toString('base64url')}&key_id=8`;
  };
  const callback = (attempt, transactionId, overrides = {}) => signedUrl({
    ad_network: '123', ad_unit: '5224354917', custom_data: attempt.attemptId, reward_amount: '1',
    reward_item: 'coin', timestamp: clock, transaction_id: transactionId, user_id: attempt.userId,
    ...overrides,
  });

  const home = await wallet.rewards.start('alice', 'home');
  assert.equal((await request(callback(home, 'probe', { custom_data: probe }))).status, 200);
  assert.equal((await request(signAsProbe(probe))).status, 200);
  assert.equal((await request(signAsProbe(home.attemptId))).status, 403);
  assert.equal((await request(callback(home, 'fake', { custom_data: randomBytes(32).toString('base64url') }))).status, 403);
  assert.equal((await request(callback(home, 'foreign', { user_id: 'bob' }))).status, 403);
  assert.equal(logs.at(-1).attemptMatch, false);
  assert.equal((await request(callback(home, 'bad-unit', { ad_unit: '1234567890' }))).status, 403);
  assert.equal(logs.at(-1).reason, 'wrong_ad_unit');
  assert.equal((await request(callback(home, 'bad-amount', { reward_amount: '5' }))).status, 400);
  assert.equal(logs.at(-1).amountOne, false);
  for (const reward_item of ['', 'coins', 'Coin ', ' coin', 'token']) {
    assert.equal((await request(callback(home, 'bad-item', { reward_item }))).status, 400);
    assert.equal(logs.at(-1).reason, 'invalid_reward');
  }
  for (const [field, diagnostic] of [['transaction_id', 'transactionFormat'], ['user_id', 'userFormat'],
    ['timestamp', 'timestampFormat'], ['custom_data', 'attemptRef']]) {
    assert.equal((await request(callback(home, 'missing', { [field]: '' }))).status, 400);
    assert.equal(logs.at(-1)[diagnostic], field === 'custom_data' ? 'missing_or_invalid' : false);
  }
  assert.equal((await request(callback(home, 'bad-item', { reward_item: 'other' }))).status, 400);
  const valid = callback(home, 'home-credit');
  assert.equal((await request(valid.replace('reward_amount=1', 'reward_amount=2'))).status, 403);
  assert.equal((await wallet.getWallet('alice')).balance, 2);
  const repeated = await Promise.all(Array.from({ length: 8 }, () => request(valid)));
  assert.ok(repeated.every((response) => response.status === 200));
  assert.equal(logs.filter(row => row.outcome === 'credited').length, 1);
  assert.equal(logs.filter(row => row.outcome === 'already_processed').length, 7);
  assert.equal((await wallet.getWallet('alice')).balance, 3);
  assert.equal((await request(callback(home, 'different-transaction'))).status, 409);
  const otherAttempt = await wallet.rewards.start('alice', 'home');
  assert.equal((await request(callback(otherAttempt, 'home-credit'))).status, 409);
  assert.equal((await wallet.getWallet('bob')).balance, 2);

  const skip = await wallet.rewards.start('alice', 'skip', 'current-gate');
  const delayed = callback(skip, 'delayed');
  clock += 4 * 60 * 60 * 1000;
  assert.equal((await request(callback(skip, 'expired-watch'))).status, 403);
  assert.equal((await request(delayed)).status, 200);
  assert.deepEqual(await wallet.rewards.status('alice', 'skip', 'current-gate'), { verified: true });
  assert.deepEqual(await wallet.rewards.status('alice', 'skip', 'another-gate'), { verified: false });
  assert.deepEqual(await wallet.rewards.status('bob', 'skip', 'current-gate'), { verified: false });
  assert.equal((await wallet.getWallet('alice')).balance, 4);

  const failed = await wallet.rewards.start('alice', 'home');
  await db.command({ collMod: 'coin_ledger', validator: { operationId: { $ne: 'admob:recoverable' } } });
  assert.equal((await request(callback(failed, 'recoverable'))).status, 200);
  assert.equal(logs.at(-1).outcome, 'inbox_saved_credit_error');
  assert.equal((await wallet.getWallet('alice')).balance, 4);
  assert.equal((await db.collection('wallet_admob_rewards').findOne({ _id: 'recoverable' })).status, 'pending');
  assert.equal((await wallet.rewards.status('alice', 'home', undefined, failed.attemptId)).verified, false);
  await db.command({ collMod: 'coin_ledger', validator: {} });
  const restarted = createWalletEngine(options);
  await Promise.all([restarted.rewards.drain(), restarted.rewards.drain()]);
  assert.equal((await restarted.getWallet('alice')).balance, 5);
  assert.equal((await restarted.getSnapshot('alice')).wallet.balance, 5);
  assert.equal((await restarted.rewards.status('alice', 'home', undefined, failed.attemptId)).verified, true);
  assert.equal((await request(callback(failed, 'recoverable'))).status, 200);
  assert.equal((await restarted.getWallet('alice')).balance, 5);
  const history = await restarted.getHistory('alice', { limit: 10 });
  assert.equal(history.entries.filter(({ kind }) => kind === 'admob_reward_verified').length, 3);

  const starts = await Promise.allSettled(Array.from({ length: 32 }, () => restarted.rewards.start('bob', 'home')));
  assert.equal(starts.filter(({ status }) => status === 'fulfilled').length, 30);
  assert.ok(starts.filter(({ status }) => status === 'rejected').every(({ reason }) =>
    reason.code === 'reward_attempt_limit'));
  assert.equal((await restarted.getWallet('bob')).balance, 2);
});


test('hosted units require client opt-in, signed URL probes never pay, both placements credit once', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri).connect();
  const db = client.db('test');
  t.after(() => client.close());
  const adUnitId = 'ca-app-pub-6592726204956042/9182662547';
  const options = { db, client, mode: 'hosted', eligibilityCutoff: '2024-01-01' };
  assert.throws(() => createWalletEngine({ ...options, rewardOptions: { adUnitId: 'ca-app-pub-6592726204956042/5797951306' } }));
  const wallet = createWalletEngine({ ...options, rewardOptions: { adUnitId } });
  const uid = randomUUID();
  await wallet.initializeIndexes();
  await wallet.rewards.initializeIndexes();
  await db.collection('coin_wallets').insertOne({ _id: uid, balance: 0, status: 'active', version: 1 });
  const logs = [];
  const request = await openCallback(t, wallet.rewards, verify, line => logs.push(JSON.parse(line)));
  const probe = signedUrl({ custom_data: 'probe-qeluno-admob-url-check-v1', ad_unit: 'sample' });
  assert.equal((await request(probe)).status, 200);
  assert.equal((await request(probe.replace('sample', 'invalid'))).status, 403);
  assert.equal((await wallet.rewards.start(uid, 'home')).demoOnly, true);
  assert.equal((await wallet.getWallet(uid)).balance, 0);
  const cases = [['home', 'Coin'], ['skip', 'COIN'], ['home', 'cOiN'], ['skip', 'coin']];
  for (const [placement, reward_item] of cases) {
    const gate = placement === 'skip' ? 'four-skips' : undefined;
    const attempt = await wallet.rewards.start(uid, placement, gate, adUnitId);
    assert.equal(attempt.adUnitId, adUnitId);
    const url = signedUrl({ ad_unit: '9182662547', custom_data: attempt.attemptId,
      user_id: uid, reward_amount: 1, reward_item, timestamp: Date.now() * 1000, transaction_id: randomUUID() });
    const alteredItem = reward_item === 'coin' ? 'Coin' : 'coin';
    const tampered = url.replace('reward_item=' + reward_item, 'reward_item=' + alteredItem);
    assert.equal((await request(tampered)).status, 403);
    assert.equal((await request(url)).status, 200);
    assert.equal(logs.at(-1).item, reward_item === 'coin' ? 'exact' : 'case_variant');
    assert.equal(logs.at(-1).outcome, 'credited');
    assert.equal((await request(url)).status, 200);
    assert.equal(logs.at(-1).outcome, 'already_processed');
    assert.equal((await wallet.rewards.status(uid, placement, gate, attempt.attemptId)).verified, true);
  }
  assert.equal((await wallet.getWallet(uid)).balance, cases.length);
  assert.equal(await db.collection('coin_ledger').countDocuments({ uid, delta: 1 }), cases.length);
});
