const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { MongoClient, ObjectId } = require('mongodb');
const walletModule = require('../wallet');

const uri = process.env.QELUNO_WALLET_TEST_URI;
const cutoff = '2024-01-01T00:00:00.000Z';
const creationTime = '2024-02-01T00:00:00.000Z';
const opposite = (gender) => gender === 'Male' ? 'Female' : 'Male';
const serverSource = readFileSync(require.resolve('../server'), 'utf8');
const waitFor = async (predicate) => {
  for (let index = 0; index < 100; index++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Expected asynchronous socket event');
};

async function boot(client, db, { muteMatches = false, legacy = false, hosted = false, paidMode, onRoute, timers } = {}) {
  let connect;
  let ready;
  let fail;
  const sockets = new Map();
  const listening = new Promise((resolve, reject) => { ready = resolve; fail = reject; });
  const stubQuery = (cursor) => ({
    select() { return this; },
    lean: () => cursor(),
    then: (resolve, reject) => cursor().then(resolve, reject),
  });
  class SocketServer {
    sockets = { sockets };
    use() {}
    on(event, handler) { if (event === 'connection') connect = handler; }
    to(id) { return sockets.get(id); }
    emit(event, ...data) {
      for (const socket of sockets.values()) socket.emit(event, ...data);
    }
  }
  const dependencies = {
    express: () => ({
      post: (route) => onRoute?.(route),
      get: (route) => onRoute?.(route),
    }),
    http: { createServer: () => ({ listen: (_port, address) => ready(address) }) },
    mongoose: {
      connection: { getClient: () => client, db },
      connect: async (_uri, options) => {
        if (hosted) assert.equal(options.dbName, 'test');
      },
    },
    'socket.io': { Server: SocketServer },
    './wallet': walletModule,
    './wallet-rewards': require('../wallet-rewards'),
    './wallet-cutover': require('../wallet-cutover'),
    './models/GenderMatch': {
      initialize: async () => {},
      getPurchase() { throw new Error('Legacy purchase path called'); },
      fulfillPurchases: async (_id, keys) => { assert.equal(keys.length, 0); return true; },
    },
    './models/User': {
      findOne: (query) => stubQuery(() => db.collection('users').findOne(query)),
      find: (query) => stubQuery(() => db.collection('users').find(query).toArray()),
      findOneAndUpdate: (...args) => db.collection('users').findOneAndUpdate(...args),
    },
    './models/FriendRequest': {
      findById: (id) => db.collection('friendrequests').findOne({ _id: new ObjectId(id) }),
      findOne: (query) => db.collection('friendrequests').findOne(query),
      create: async (request) => {
        const record = { _id: new ObjectId(), ...request };
        await db.collection('friendrequests').insertOne(record);
        return record;
      },
    },
    './models/Message': {
      find: () => stubQuery(async () => []),
      updateMany: async () => {},
      create: async (message) => {
        const record = { _id: new ObjectId(), ...message, createdAt: new Date() };
        await db.collection('messages').insertOne(record);
        return record;
      },
      findById: async (id) => {
        const collection = db.collection('messages');
        const record = await collection.findOne({ _id: new ObjectId(id) });
        if (record) record.save = () => collection.updateOne({ _id: record._id }, { $set: { seen: record.seen } });
        return record;
      },
    },
    './models/PendingMediaUpload': { find: () => stubQuery(async () => []), updateMany: async () => {} },
    'firebase-admin/app': { getApps: () => [{}] },
    'firebase-admin/auth': { getAuth: () => ({
      getUser: async (uid) => ({ uid, metadata: { creationTime } }),
      verifyIdToken: async (token, checkRevoked) => {
        assert.equal(checkRevoked, true);
        if (token === 'revoked') throw new Error('revoked token');
        return { uid: token };
      },
    }) },
    crypto: require('node:crypto'),
  };
  vm.runInNewContext(serverSource, {
    require: (name) => dependencies[name] ?? {},
    process: { env: { NODE_ENV: legacy || hosted ? 'production' : 'test', QELUNO_WALLET_ENABLED: 'true',
      QELUNO_WALLET_HOSTED: hosted ? 'true' : undefined,
      QELUNO_WALLET_PAID_MODE: paidMode,
      QELUNO_WALLET_ELIGIBILITY_CUTOFF: cutoff, FIREBASE_SERVICE_ACCOUNT: '{}',
      MONGODB_URI: hosted ? 'mongodb+srv://fixture.mongodb.net/test' : uri.replace('/?', '/' + db.databaseName + '?') } },
    setInterval: () => ({ unref() {} }),
    setTimeout: timers?.setTimeout ?? setTimeout,
    clearTimeout: timers?.clearTimeout ?? clearTimeout,
    console: { log() {}, error(message, error) {
      if (String(message).includes('MongoDB')) fail(error ?? new Error(message));
    } },
  });
  assert.equal(await listening, legacy || hosted ? '0.0.0.0' : '127.0.0.1');
  return (uid) => {
    const handlers = new Map();
    const events = [];
    const socket = {
      id: randomUUID(), userId: uid, connected: true, handshake: { auth: { token: uid } },
      on: (event, handler) => handlers.set(event, handler),
      emit: (event, ...data) => { if (!muteMatches || event !== 'matched') events.push({ event, data }); },
      timeout: () => ({ emit: (event, data, ack) => {
        if (event === 'new-friend-request') {
          if (!socket.dropNotices) socket.emit(event, data);
          ack(socket.dropNotices ? new Error('timeout') : null, !socket.dropNotices);
        } else {
          ack(null, socket.ready?.() ?? true);
        }
      } }),
      events: (name) => events.filter((item) => item.event === name),
      receive: (event, ...data) => handlers.get(event)(...data),
      call: (event, data) => new Promise((resolve) => handlers.get(event)(data, resolve)),
      drop() {
        socket.connected = false;
        sockets.delete(socket.id);
        socket.receive('disconnect');
      },
    };
    sockets.set(socket.id, socket);
    connect(socket);
    return socket;
  };
}

test('secure Gender Match socket flow and restart recovery on MongoDB', { skip: !uri, timeout: 25000 }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
  t.after(() => client.close());

  for (const target of ['Male', 'Female']) {
    await t.test(target, async (subtest) => {
      const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
      subtest.after(() => db.dropDatabase());
      const profile = (userId, gender) => ({ userId, name: userId, age: 25, gender, createdAt: new Date(creationTime) });
      const buyerProfile = profile('buyer', opposite(target));
      await db.collection('users').insertMany([
        buyerProfile, profile('wrong', opposite(target)), profile('right', target),
        profile('foreign', opposite(target)), profile('poor', target),
      ]);
      const wallet = walletModule.createWalletEngine({ client, db, eligibilityCutoff: cutoff,
        lookupFirebaseUser: async (uid) => ({ uid, metadata: { creationTime } }) });
      let connect = await boot(client, db);
      const poor = connect('poor');
      await poor.call('wallet:gender-match', {});
      await wallet.debit('poor', { operationId: 'spend-all', amount: 2 });
      assert.equal((await poor.call('wallet:gender-match', { gender: target, requestId: 'no-funds' })).error, 'insufficient_coins');
      assert.equal(await wallet.genderMatch.getPurchaseToResume('poor'), null);
      const invalidIdentity = connect('poor');
      invalidIdentity.handshake.auth.token = 'revoked';
      assert.equal((await invalidIdentity.call('wallet:snapshot', {})).error, 'unauthorized');
      invalidIdentity.handshake.auth.token = 'different-account';
      assert.equal((await invalidIdentity.call('wallet:reward-start', { placement: 'home' })).error, 'unauthorized');

      let buyer = connect('buyer');
      const reservations = await Promise.all(Array.from({ length: 8 }, (_, index) =>
        buyer.call('wallet:gender-match', { gender: target, requestId: 'buy-' + index })));
      const id = reservations[0].purchase.id;
      assert.ok(reservations.every((result) => result.purchase.id === id && result.balance === 1));
      assert.equal((await wallet.getWallet('buyer')).reservedCoins, 1);
      const foreign = connect('foreign');
      const fake = randomUUID();
      await foreign.receive('find-stranger', { walletSearchId: fake, genderMatchId: fake, genderFilter: target });
      await foreign.receive('find-stranger', { walletSearchId: id, genderMatchId: id });
      await foreign.receive('find-stranger', { genderFilter: target });
      assert.deepEqual(foreign.events('wallet:search-error').map(({ data }) => data[0]),
        ['invalid_purchase', 'invalid_purchase', 'upgrade_required']);
      assert.equal((await foreign.call('wallet:release-gender-match', { purchaseId: id })).error, 'invalid_purchase');

      const search = { walletSearchId: id, genderMatchId: id, genderFilter: opposite(target), gender: target };
      const wrong = connect('wrong');
      await wrong.receive('find-stranger', { walletSearchId: 'waiting-wrong' });
      await buyer.receive('find-stranger', search);
      assert.equal(buyer.events('matched').length, 0);
      buyer.receive('disconnect-partner');
      buyer.drop();
      assert.equal((await wallet.genderMatch.getPurchaseToResume('buyer')).id, id);

      // Recreate the backend with the same database, then lose the match notification.
      connect = await boot(client, db, { muteMatches: true });
      buyer = connect('buyer');
      const reopened = await buyer.call('wallet:snapshot', {});
      assert.equal(reopened.uid, 'buyer');
      assert.equal(reopened.wallet.balance, 1);
      assert.equal(reopened.wallet.reservedCoins, 1);
      assert.equal(reopened.purchase.id, id);
      assert.equal((await buyer.call('wallet:snapshot', { walletUid: 'wrong' })).error, 'wallet_context_changed');
      const right = connect('right');
      const rightPurchase = (await right.call('wallet:gender-match', { gender: opposite(target), requestId: 'right-buys' })).purchase.id;
      await buyer.receive('find-stranger', search);
      const rightSearch = { walletSearchId: rightPurchase, genderMatchId: rightPurchase };
      right.ready = () => { right.receive('disconnect-partner'); return false; };
      await right.receive('find-stranger', rightSearch);
      assert.equal((await wallet.getWallet('buyer')).reservedCoins, 1);
      assert.equal((await wallet.getWallet('right')).reservedCoins, 1);
      right.ready = undefined;
      await right.receive('find-stranger', rightSearch);
      assert.equal(buyer.events('matched').length, 0);
      assert.equal((await wallet.getWallet('buyer')).reservedCoins, 0);
      assert.equal((await wallet.getWallet('right')).reservedCoins, 0);
      assert.equal((await wallet.getWallet('buyer')).balance, 1);

      connect = await boot(client, db);
      buyer = connect('buyer');
      const resumedPartner = connect('right');
      assert.equal((await buyer.call('wallet:gender-match', {})).purchase.id, id);
      await buyer.receive('find-stranger', search);
      const first = buyer.events('matched')[0].data;
      assert.equal(first[0].userId, 'right');
      assert.equal(first[1].waitingForPartner, true);
      await resumedPartner.receive('find-stranger', rightSearch);
      assert.equal(resumedPartner.events('matched')[0].data[1].walletMatchId, first[1].walletMatchId);
      const entered = await buyer.call('wallet:match-entered', { matchId: first[1].walletMatchId });
      assert.equal(entered.connected, true);
      const matchId = first[1].walletMatchId;
      await resumedPartner.call('wallet:match-entered', { matchId });
      resumedPartner.drop();
      const loss = buyer.events('disconnected').at(-1).data[0];
      assert.equal(loss.sessionId, matchId);
      assert.equal(loss.temporary, true);
      assert.equal((await buyer.call('wallet:match-entered', { matchId })).connected, false);
      const rejoined = connect('right');
      assert.equal((await rejoined.call('wallet:match-entered', { matchId })).connected, true);
      assert.equal(buyer.events('wallet:partner-restored').at(-1).data[0].matchId, matchId);
      await rejoined.receive('message', 'back');
      assert.equal(buyer.events('message').at(-1).data[0], 'back');
      const completedSnapshot = await buyer.call('wallet:snapshot', {});
      assert.equal(completedSnapshot.wallet.reservedCoins, 0);
      assert.equal(completedSnapshot.wallet.version, 3);
      assert.equal(completedSnapshot.purchase, null);
      const replay = await buyer.call('wallet:gender-match', { gender: target, requestId: 'buy-7' });
      assert.equal(replay.purchase.id, id);
      assert.equal(replay.balance, 1);
      assert.equal(await wallet.genderMatch.getPurchaseToResume('buyer'), null);

      buyer.receive('disconnect-partner', { walletMatchId: first[1].walletMatchId });
      assert.equal(rejoined.events('disconnected').at(-1).data[0].temporary, undefined);
      await waitFor(async () => !await wallet.genderMatch.enter('right', matchId));
      assert.equal((await rejoined.call('wallet:match-entered', { matchId })).error, 'match_unavailable');
      const free = connect('wrong');
      await free.receive('find-stranger', { walletSearchId: 'free-partner' });
      await buyer.receive('find-stranger', { walletSearchId: 'free-next' });
      assert.equal(buyer.events('matched')[1].data[0].userId, 'wrong');
      buyer.receive('message', 'free chat message');
      buyer.receive('typing');
      free.receive('seen');
      assert.equal(free.events('message')[0].data[0], 'free chat message');
      assert.equal(free.events('typing').length, 1);
      assert.equal(buyer.events('seen').length, 1);
      assert.equal((await wallet.getWallet('buyer')).balance, 1);
      await wallet.genderMatch.close('buyer', first[1].walletMatchId);
      await buyer.receive('disconnect-partner');
      await buyer.receive('find-stranger', search);
      assert.equal(buyer.events('wallet:search-error').at(-1).data[0], 'completed_purchase');
      const history = await wallet.getHistory('buyer', { limit: 20 });
      assert.deepEqual(history.entries.map(({ kind }) => kind),
        ['gender_match_fulfilled', 'gender_match_reserved', 'starter_grant']);
      assert.equal((await buyer.call('wallet:release-gender-match', { purchaseId: id })).error, 'completed_purchase');
      const second = await buyer.call('wallet:gender-match', { gender: target, requestId: 'release-me' });
      await Promise.all([
        buyer.call('wallet:release-gender-match', { purchaseId: second.purchase.id }),
        buyer.call('wallet:release-gender-match', { purchaseId: second.purchase.id }),
      ]);
      assert.equal((await wallet.getWallet('buyer')).balance, 1);
      assert.equal((await wallet.getWallet('buyer')).reservedCoins, 0);
      assert.equal(await wallet.genderMatch.getPurchaseToResume('buyer'), null);
      const releasedReplay = await buyer.call('wallet:gender-match', { gender: target, requestId: 'release-me' });
      assert.equal(releasedReplay.purchase.released, true);

      const blockedPurchase = (await buyer.call('wallet:gender-match', { gender: target, requestId: 'blocked-recovery' })).purchase;
      const blockedSession = await wallet.genderMatch.fulfill(randomUUID(), [
        { uid: 'buyer', searchId: blockedPurchase.id, purchaseId: blockedPurchase.id, profile: buyerProfile },
        { uid: 'right', searchId: 'blocked-recovery-peer', profile: profile('right', target) },
      ], () => true);
      await db.collection('users').updateOne({ userId: 'right' }, { $addToSet: { blockedUsers: 'buyer' } });
      await buyer.receive('find-stranger', { walletSearchId: blockedPurchase.id, genderMatchId: blockedPurchase.id });
      assert.equal(buyer.events('wallet:search-error').at(-1).data[0], 'match_unavailable');
      assert.equal(await wallet.genderMatch.getPurchaseToResume('buyer'), null);
      assert.equal(await wallet.genderMatch.enter('buyer', blockedSession._id), null);
    });
  }

  await t.test('atomic cancellation and competing fulfillment attempts', async (subtest) => {
    const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
    subtest.after(() => db.dropDatabase());
    await db.collection('users').insertOne({ userId: 'buyer', createdAt: new Date(creationTime) });
    const settings = { eligibilityCutoff: cutoff, lookupFirebaseUser: async (uid) => ({ uid, metadata: { creationTime } }) };
    const wallet = walletModule.createWalletEngine({ client, db, ...settings });
    await wallet.initializeIndexes();
    await wallet.genderMatch.initializeIndexes();
    await wallet.initializeWallet('buyer');
    const purchase = await wallet.genderMatch.reserve('buyer', 'Female', 'single-reservation');
    const member = { uid: 'buyer', searchId: purchase.id, purchaseId: purchase.id, profile: { gender: 'Male' } };
    const group = (partner) => [member, { uid: partner, searchId: 'search-' + partner, profile: { gender: 'Female' } }];

    let checked = false;
    await assert.rejects(wallet.genderMatch.fulfill(randomUUID(), group('cancelled'), () => {
      if (checked) return false;
      checked = true;
      return true;
    }), { code: 'match_cancelled' });
    assert.equal((await wallet.getWallet('buyer')).reservedCoins, 1);
    assert.equal(await wallet.genderMatch.findBySearch('buyer', purchase.id), null);

    const other = await new MongoClient(uri).connect();
    subtest.after(() => other.close());
    const secondProcess = walletModule.createWalletEngine({ client: other, db: other.db(db.databaseName), ...settings });
    const results = await Promise.allSettled([
      wallet.genderMatch.fulfill(randomUUID(), group('first'), () => true),
      secondProcess.genderMatch.fulfill(randomUUID(), group('second'), () => true),
    ]);
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
    const fulfilled = results.find(({ status }) => status === 'fulfilled').value;
    const replay = await wallet.genderMatch.fulfill(fulfilled._id, group(fulfilled.members[1].uid), () => false);
    assert.equal(replay._id, fulfilled._id);
    assert.equal((await wallet.getWallet('buyer')).reservedCoins, 0);
    const history = await wallet.getHistory('buyer', { limit: 10 });
    assert.equal(history.entries.filter(({ kind }) => kind === 'gender_match_fulfilled').length, 1);
  });

  await t.test('Gender Match and Friend Request cannot spend the same last coin', async (subtest) => {
    const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
    subtest.after(() => db.dropDatabase());
    await db.collection('users').insertMany(['buyer', 'recipient'].map((userId) => ({
      userId, name: userId, gender: 'Female', age: 25, createdAt: new Date(creationTime),
    })));
    const wallet = walletModule.createWalletEngine({
      client, db, eligibilityCutoff: cutoff, lookupFirebaseUser: async (uid) => ({ uid, metadata: { creationTime } }),
    });
    await wallet.initializeIndexes();
    await wallet.genderMatch.initializeIndexes();
    await wallet.friendRequests.initializeIndexes();
    await wallet.initializeWallet('buyer');
    await wallet.debit('buyer', { operationId: 'leave-one', amount: 1 });
    const result = await Promise.allSettled([
      wallet.genderMatch.reserve('buyer', 'Female', 'gender-attempt'),
      wallet.friendRequests.send('buyer', 'recipient', 'friend-attempt'),
    ]);
    assert.equal(result.filter(({ status }) => status === 'fulfilled').length, 1);
    assert.equal(result.find(({ status }) => status === 'rejected').reason.code, 'insufficient_coins');
    assert.equal((await wallet.getWallet('buyer')).balance, 0);
    const history = await wallet.getHistory('buyer', { limit: 10 });
    assert.equal(history.entries.filter(({ kind }) => kind === 'gender_match_reserved' || kind === 'friend_request_sent').length, 1);
  });
});

test('random chat presence, reconnect, explicit departure and grace expiry are session scoped', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri).connect();
  const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const timers = new Set();
  const connect = await boot(client, db, { legacy: true, timers: {
    setTimeout(fn, ms) {
      assert.equal(ms, 45000);
      const timer = { unref() {}, expire: fn };
      timers.add(timer);
      return timer;
    },
    clearTimeout: timer => timers.delete(timer),
  } });
  let alice = connect('alice');
  let bob = connect('bob');
  const observer = connect('observer');
  const profile = { name: 'Test', age: 25, gender: 'Male', genderFilter: 'Random' };
  const pair = async () => {
    await alice.receive('find-stranger', profile);
    await bob.receive('find-stranger', profile);
    const sessionId = alice.events('matched').at(-1).data[1].randomSessionId;
    assert.ok(sessionId);
    return { sessionId };
  };
  await alice.receive('register-user', profile);
  await bob.receive('register-user', profile);
  const first = await pair();
  await bob.receive('set-app-activity', { active: false });
  assert.equal(observer.events('presence-updated').at(-1).data[0].online, false);
  assert.equal((await alice.call('chat:resume', first)).online, false);
  await bob.receive('set-app-activity', { active: true });
  assert.equal((await alice.call('chat:resume', first)).online, true);
  bob.drop();
  assert.equal(alice.events('disconnected').at(-1).data[0].temporary, true);
  assert.equal((await observer.call('chat:resume', first)).left, true);
  assert.equal((await alice.call('chat:resume', first)).connected, false);
  bob = connect('bob');
  await bob.receive('register-user', profile);
  assert.equal((await bob.call('chat:resume', first)).connected, true);
  assert.equal(alice.events('chat:restored').at(-1).data[0].sessionId, first.sessionId);
  assert.equal(timers.size, 0);
  bob.receive('message', 'reconnected');
  assert.equal(alice.events('message').at(-1).data[0], 'reconnected');
  bob.receive('disconnect-partner', { randomSessionId: first.sessionId });
  assert.equal(alice.events('disconnected').at(-1).data[0].temporary, undefined);
  assert.equal((await bob.call('chat:resume', first)).left, true);
  // Older clients leave without a session payload and never call chat:resume.
  const legacy = await pair();
  bob.receive('disconnect-partner');
  assert.equal(alice.events('disconnected').at(-1).data[0].sessionId, legacy.sessionId);
  assert.equal((await alice.call('chat:resume', legacy)).left, true);
  const next = await pair();
  assert.notEqual(next.sessionId, first.sessionId);
  assert.equal((await alice.call('chat:resume', next)).connected, true);
  bob.receive('disconnect-partner', { randomSessionId: first.sessionId });
  assert.equal((await alice.call('chat:resume', next)).connected, true);
  bob.drop();
  [...timers][0].expire();
  assert.equal(alice.events('disconnected').at(-1).data[0].sessionId, next.sessionId);
  assert.equal(alice.events('disconnected').at(-1).data[0].temporary, undefined);
  assert.equal((await connect('bob').call('chat:resume', next)).left, true);
  bob = connect('bob');
  const bothOffline = await pair();
  alice.drop();
  bob.drop();
  alice = connect('alice');
  bob = connect('bob');
  assert.equal((await alice.call('chat:resume', bothOffline)).connected, false);
  assert.equal((await bob.call('chat:resume', bothOffline)).connected, true);
  assert.equal(alice.events('chat:restored').at(-1).data[0].sessionId, bothOffline.sessionId);
  alice.drop();
  await db.collection('users').updateOne({ userId: 'bob' }, { $set: { blockedUsers: ['alice'] } });
  assert.equal((await connect('alice').call('chat:resume', bothOffline)).left, true);
  assert.equal(bob.events('disconnected').at(-1).data[0].temporary, undefined);
  assert.equal(timers.size, 0);
  assert.equal(await db.collection('coin_wallets').countDocuments({}), 0);
});

test('production-mode harness preserves the legacy Play Store request and matching event contracts', { skip: !uri }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
  const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const connect = await boot(client, db, { legacy: true, paidMode: 'enforced' });
  const sender = connect('legacy-sender');
  const recipient = connect('legacy-recipient');
  await sender.receive('register-user', { name: 'Sender', age: 25, gender: 'Male' });
  await recipient.receive('register-user', { name: 'Recipient', age: 25, gender: 'Female' });
  await sender.receive('find-stranger', { name: 'Sender', gender: 'Male', genderFilter: 'Female' });
  await recipient.receive('find-stranger', { name: 'Recipient', gender: 'Female', genderFilter: 'Random' });
  assert.equal(sender.events('matched')[0].data[0].userId, 'legacy-recipient');
  await sender.receive('send-friend-request', { fromUserId: 'legacy-sender', toUserId: 'legacy-recipient' });
  assert.equal(sender.events('friend-request-result')[0].data[0].message, 'Friend request sent.');
  assert.equal(recipient.events('new-friend-request')[0].data[0].fromUserId, 'legacy-sender');
  assert.equal((await sender.call('wallet:snapshot', {})).error, 'wallet_unavailable');
  assert.equal(await db.collection('coin_wallets').countDocuments({}), 0);
});

test('isolated cutover and wallet-aware rollback remain closed to legacy paid operations', { skip: !uri }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
  const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  await db.collection('users').insertMany(['buyer', 'recipient', 'new-user', 'friend'].map((userId) => ({
    userId, name: userId, age: 25, gender: userId === 'recipient' ? 'Female' : 'Male',
    friends: userId === 'buyer' ? ['friend'] : userId === 'friend' ? ['buyer'] : [],
    createdAt: new Date(creationTime),
  })));
  const wallet = walletModule.createWalletEngine({
    client, db, eligibilityCutoff: cutoff, lookupFirebaseUser: async (uid) => ({ uid, metadata: { creationTime } }),
  });
  let connect = await boot(client, db, { paidMode: 'enforced' });
  const oldClient = connect('buyer');
  await oldClient.receive('find-stranger', { genderFilter: 'Female' });
  const [searchCode, searchMessage] = oldClient.events('wallet:search-error')[0].data;
  assert.equal(searchCode, 'upgrade_required');
  assert.match(searchMessage, /Update QELUNO/);
  await oldClient.receive('send-friend-request', { fromUserId: 'buyer', toUserId: 'recipient' });
  assert.equal(oldClient.events('friend-request-result')[0].data[0].code, 'upgrade_required');
  assert.equal(await wallet.getWallet('buyer'), null);

  const sent = await wallet.initializeWallet('buyer').then(() =>
    wallet.friendRequests.send('buyer', 'recipient', 'committed-before-pause'));
  const held = await wallet.genderMatch.reserve('buyer', 'Female', 'reserved-before-pause');
  const attempt = await wallet.rewards.start('buyer', 'home');
  await wallet.rewards.enqueue(new Map(Object.entries({
    ad_unit: '5224354917', custom_data: attempt.attemptId, user_id: 'buyer',
    transaction_id: 'verified-before-pause', reward_amount: '1', reward_item: 'coin', timestamp: String(Date.now()),
  })));

  connect = await boot(client, db, { paidMode: 'paused' });
  const buyer = connect('buyer');
  const recipient = connect('recipient');
  const newUser = connect('new-user');
  const friend = connect('friend');
  await buyer.receive('register-user', { name: 'buyer', age: 25, gender: 'Male' });
  await friend.receive('register-user', { name: 'friend', age: 25, gender: 'Male' });
  await waitFor(async () => (await wallet.getWallet('buyer')).balance === 1);
  assert.equal((await newUser.call('wallet:snapshot', {})).error, 'wallet_not_initialized');
  assert.equal(await wallet.getWallet('new-user'), null);
  assert.equal((await buyer.call('wallet:reward-start', { placement: 'skip', gateId: 'gate' })).error, 'paid_features_paused');
  assert.equal((await buyer.call('wallet:gender-match', { gender: 'Male', requestId: 'paused' })).error, 'paid_features_paused');
  await buyer.receive('find-stranger', { walletSearchId: held.id, genderMatchId: held.id });
  assert.equal(buyer.events('wallet:search-error').at(-1).data[0], 'paid_features_paused');
  const attemptToBypass = await buyer.call('send-friend-request', { toUserId: 'new-user', operationId: 'invented' });
  assert.equal(attemptToBypass.code, 'paid_features_paused');
  assert.equal((await buyer.call('send-friend-request', { toUserId: 'new-user' })).code, 'upgrade_required');
  const replay = await buyer.call('send-friend-request', { toUserId: 'recipient', operationId: 'committed-before-pause' });
  assert.equal(replay.requestId, sent.requestId);
  assert.equal(replay.replayed, true);
  assert.equal((await buyer.call('wallet:snapshot', {})).wallet.reservedCoins, 1);
  assert.equal((await buyer.call('wallet:release-gender-match', { purchaseId: held.id })).released, true);
  assert.equal((await wallet.getWallet('buyer')).balance, 2);

  await buyer.receive('find-stranger', { genderFilter: 'Random' });
  await recipient.receive('find-stranger', { genderFilter: 'Random' });
  assert.equal(buyer.events('matched')[0].data[0].userId, 'recipient');
  await buyer.receive('friend-message', { senderId: 'buyer', receiverId: 'friend', text: 'Free friend chat during rollback' });
  assert.equal(friend.events('friend-message')[0].data[0].text, 'Free friend chat during rollback');
  assert.equal(await db.collection('friendrequests').countDocuments({}), 1);

  connect = await boot(client, db, { paidMode: 'enforced' });
  const resumed = connect('buyer');
  const newPaidRequest = await resumed.call('send-friend-request', { toUserId: 'new-user', operationId: 'after-pause' });
  assert.equal(newPaidRequest.success, true);
  assert.equal(newPaidRequest.walletBalance, 1);
  assert.equal(await db.collection('friendrequests').countDocuments({}), 2);
});

test('secure Friend Request flow, duplicate protection, notifications, and MongoDB rollback', { skip: !uri, timeout: 25000 }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
  const db = client.db('qeluno_wallet_test_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const wallet = walletModule.createWalletEngine({
    client, db, eligibilityCutoff: cutoff, lookupFirebaseUser: async (uid) => ({ uid, metadata: { creationTime } }),
  });
  const names = ['buyer', 'recipient', 'blocked', 'existing-friend', 'poor', 'reverse-a', 'reverse-b',
    'rollback', 'rollback-peer', 'historical-pending'];
  const profiles = names.map((userId) => ({
    userId, name: userId, age: 25, gender: 'Male', createdAt: new Date(creationTime),
    friends: userId === 'existing-friend' ? ['buyer'] : [],
    blockedUsers: userId === 'blocked' ? ['buyer'] : [],
  }));
  await db.collection('users').insertMany(profiles);
  let connect = await boot(client, db);
  const sockets = Object.fromEntries(names.map((name) => [name, connect(name)]));
  const register = (socket) => socket.receive('register-user', profiles.find(({ userId }) => userId === socket.userId));
  for (const [name, socket] of Object.entries(sockets)) {
    await register(socket);
    if (name !== 'recipient') await wallet.initializeWallet(name);
  }
  const send = (socket, toUserId, operationId, fromUserId) =>
    socket.call('send-friend-request', { fromUserId, toUserId, operationId });

  await wallet.debit('poor', { operationId: 'spend-all', amount: 2 });
  await db.collection('friendrequests').insertOne({ fromUserId: 'buyer', toUserId: 'historical-pending', status: 'pending' });
  assert.equal((await send(sockets.buyer, 'recipient', undefined)).code, 'upgrade_required');
  assert.equal((await send(sockets.poor, 'recipient', 'spoof', 'buyer')).code, 'unauthorized');
  for (const [target, code] of [
    ['buyer', 'invalid_recipient'],
    ['missing', 'recipient_unavailable'],
    ['blocked', 'recipient_blocked'],
    ['existing-friend', 'already_friends'],
    ['historical-pending', 'request_already_sent'],
  ]) {
    assert.equal((await send(sockets.buyer, target, 'invalid-' + target)).code, code);
  }
  assert.equal((await send(sockets.poor, 'recipient', 'no-funds')).code, 'insufficient_coins');
  assert.equal((await wallet.getWallet('buyer')).balance, 2);
  assert.equal(sockets.recipient.events('new-friend-request').length, 0);

  const repeats = await Promise.all(Array.from({ length: 8 }, () => send(sockets.buyer, 'recipient', 'send-once')));
  const id = repeats[0].requestId;
  assert.ok(repeats.every((result) => result.success && result.requestId === id &&
    result.walletBalance === 1 && result.walletVersion === 2));
  assert.equal(repeats.filter((result) => !result.replayed).length, 1);
  await waitFor(() => sockets.recipient.events('new-friend-request').length > 0);
  assert.equal(sockets.recipient.events('new-friend-request').length, 1);
  assert.equal(sockets.buyer.events('wallet:changed').length, 1);
  assert.equal((await sockets.buyer.call('wallet:snapshot', {})).wallet.balance, 1);
  const notice = sockets.recipient.events('new-friend-request')[0].data[0];
  assert.equal(notice.requestId, id);
  assert.equal(notice.fromUserId, 'buyer');
  assert.equal(notice.name, 'buyer');
  assert.equal((await send(sockets.buyer, 'recipient', 'different-request')).code, 'request_already_sent');
  await waitFor(async () => (await wallet.friendRequests.pendingNotices('recipient')).length === 0);

  connect = await boot(client, db);
  const buyer = connect('buyer');
  const recipient = connect('recipient');
  await register(buyer);
  await register(recipient);
  await recipient.receive('accept-friend-request', { requestId: id });
  assert.equal(recipient.events('friend-request-result')[0].data[0].success, true);
  assert.equal(buyer.events('friend-request-accepted').length, 1);
  assert.equal(await wallet.getWallet('recipient'), null);
  assert.ok((await db.collection('users').findOne({ userId: 'recipient' })).friends.includes('buyer'));
  await buyer.receive('friend-typing', { senderId: 'buyer', receiverId: 'recipient' });
  assert.equal(recipient.events('friend-typing')[0].data[0].senderId, 'buyer');
  await buyer.receive('friend-message', { senderId: 'buyer', receiverId: 'recipient', text: 'Friend message' });
  const message = recipient.events('friend-message')[0].data[0];
  assert.equal(message.text, 'Friend message');
  await recipient.receive('friend-message-seen', { messageId: message.id, userId: 'recipient' });
  assert.equal(buyer.events('friend-message-seen')[0].data[0].messageId, message.id);
  const retry = await send(buyer, 'recipient', 'send-once');
  assert.equal(retry.requestId, id);
  assert.equal(retry.requestStatus, 'accepted');
  assert.equal((await send(buyer, 'rollback', 'send-once')).code, 'operation_conflict');
  assert.equal((await wallet.getWallet('buyer')).balance, 1);
  assert.equal(recipient.events('new-friend-request').length, 0);

  const reverseA = connect('reverse-a');
  const reverseB = connect('reverse-b');
  await register(reverseA);
  await register(reverseB);
  const competing = await Promise.all([
    send(reverseA, 'reverse-b', 'a-sends'),
    send(reverseB, 'reverse-a', 'b-sends'),
    send(reverseA, 'reverse-b', 'a-sends-again'),
  ]);
  const winner = competing.find((result) => result.success);
  assert.equal(competing.filter((result) => result.success).length, 1);
  assert.ok(competing.filter((result) => !result.success).every((result) =>
    ['request_already_sent', 'incoming_request_pending'].includes(result.code)));
  const request = await db.collection('friendrequests').findOne({ _id: new ObjectId(winner.requestId) });
  const winnerSocket = request.fromUserId === 'reverse-a' ? reverseA : reverseB;
  const receiverSocket = request.toUserId === 'reverse-a' ? reverseA : reverseB;
  await receiverSocket.receive('reject-friend-request', { requestId: winner.requestId });
  assert.equal(winnerSocket.events('friend-request-rejected').length, 1);
  const rejectedRetry = await send(winnerSocket, request.toUserId, request.walletOperationId);
  assert.equal(rejectedRetry.requestStatus, 'rejected');
  assert.equal((await wallet.getWallet(request.toUserId)).balance, 2);
  assert.equal((await wallet.getWallet(request.fromUserId)).balance, 1);

  await db.command({ collMod: 'friendrequests', validator: { walletOperationId: { $ne: 'force-insert-failure' } } });
  const rollback = connect('rollback');
  const rollbackPeer = connect('rollback-peer');
  await register(rollback);
  await register(rollbackPeer);
  assert.equal((await send(rollback, 'rollback-peer', 'force-insert-failure')).code, 'request_failed');
  assert.equal((await wallet.getWallet('rollback')).balance, 2);
  assert.equal((await wallet.getHistory('rollback', { limit: 10 })).entries.length, 1);
  assert.equal(await db.collection('friendrequests').countDocuments({ fromUserId: 'rollback' }), 0);
  assert.equal(rollbackPeer.events('new-friend-request').length, 0);

  const offlineRecipient = connect('blocked');
  await register(offlineRecipient);
  offlineRecipient.dropNotices = true;
  const undelivered = await send(rollback, 'blocked', 'retry-notice');
  assert.equal(undelivered.success, true);
  await waitFor(async () => (await wallet.friendRequests.pendingNotices('blocked')).length === 1);
  assert.equal(offlineRecipient.events('new-friend-request').length, 0);
  connect = await boot(client, db);
  const recoveredRecipient = connect('blocked');
  await register(recoveredRecipient);
  await waitFor(() => recoveredRecipient.events('new-friend-request').length > 0);
  assert.equal(recoveredRecipient.events('new-friend-request')[0].data[0].requestId, undelivered.requestId);
  await waitFor(async () => (await wallet.friendRequests.pendingNotices('blocked')).length === 0);
  await register(recoveredRecipient);
  assert.equal(recoveredRecipient.events('new-friend-request').length, 1);
});

test('hosted cutover is durable, keeps free chat available and rejects reward credits', { skip: !uri }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[a-zA-Z0-9_-]+$/);
  const client = await new MongoClient(uri, { serverSelectionTimeoutMS: 5000 }).connect();
  t.after(() => client.close());
  const db = client.db('test');
  assert.deepEqual(await db.listCollections().toArray(), [], 'Use a fresh disposable replica set');
  t.after(async () => {
    const cleanup = await new MongoClient(uri).connect();
    try { await cleanup.db('test').dropDatabase(); } finally { await cleanup.close(); }
  });
  const uid = 'buyer';
  const peer = 'recipient';
  await db.collection('users').insertMany([
    { userId: uid, name: 'Buyer', age: 25, gender: 'Male', createdAt: new Date(creationTime) },
    { userId: peer, name: 'Recipient', age: 25, gender: 'Female', createdAt: new Date(creationTime) },
  ]);
  const routes = [];
  let connect = await boot(client, db, { hosted: true, paidMode: 'paused', onRoute: (route) => routes.push(route) });
  assert.ok(routes.includes('/wallet/v1/balance'));
  assert.ok(!routes.includes('/wallet/v1/admob/ssv'));
  let buyer = connect(uid);
  let recipient = connect(peer);
  await buyer.receive('find-stranger', { genderFilter: 'Female' });
  assert.equal(buyer.events('wallet:search-error').at(-1).data[0], 'upgrade_required');
  assert.equal((await buyer.call('send-friend-request', { toUserId: peer })).code, 'upgrade_required');
  assert.equal((await buyer.call('wallet:snapshot', {})).error, 'wallet_not_initialized');
  assert.equal(await db.collection('coin_wallets').countDocuments({}), 0);
  await buyer.receive('find-stranger', { genderFilter: 'Random' });
  await recipient.receive('find-stranger', { genderFilter: 'Random' });
  assert.equal(buyer.events('matched')[0].data[0].userId, peer);

  await assert.rejects(boot(client, db, { legacy: true }), /Hosted paid enforcement was activated/);
  connect = await boot(client, db, { hosted: true, paidMode: 'enforced' });
  buyer = connect(uid);
  assert.equal((await buyer.call('wallet:snapshot', {})).wallet.balance, 2);
  for (const placement of ['home', 'skip']) {
    const gateId = placement === 'skip' ? 'gate' : undefined;
    const result = await buyer.call('wallet:reward-start', { placement, gateId });
    assert.equal(result.adUnitId, 'ca-app-pub-3940256099942544/5224354917');
    assert.equal(result.demoOnly, true);
    assert.equal(result.attemptId, undefined);
    assert.equal((await buyer.call('wallet:reward-status', { placement, gateId })).verified, false);
  }
  assert.equal(await db.collection('wallet_reward_attempts').countDocuments({}), 0);
  const wallet = walletModule.createWalletEngine({
    client, db, mode: 'hosted', eligibilityCutoff: cutoff,
    lookupFirebaseUser: async (userId) => ({ uid: userId, metadata: { creationTime } }),
  });
  await assert.rejects(wallet.rewards.enqueue(new Map()), { code: 'reward_verification_disabled' });
  await assert.rejects(wallet.rewards.credit('synthetic'), { code: 'reward_verification_disabled' });
  assert.equal((await wallet.getWallet(uid)).balance, 2);
  const sent = await buyer.call('send-friend-request', { toUserId: peer, operationId: 'hosted-friend-op' });
  assert.equal(sent.success, true);
  assert.equal(sent.walletBalance, 1);
  const held = await buyer.call('wallet:gender-match', { gender: 'Female', requestId: 'hosted-paid' });
  assert.equal(held.balance, 0);
  assert.equal((await wallet.getWallet(uid)).reservedCoins, 1);

  connect = await boot(client, db, { hosted: true, paidMode: 'paused' });
  buyer = connect(uid);
  const afterRestart = await buyer.call('wallet:snapshot', {});
  assert.equal(afterRestart.purchase.id, held.purchase.id);
  assert.equal(afterRestart.wallet.balance, 0);
  assert.equal((await buyer.call('wallet:gender-match', { gender: 'Male', requestId: 'paused' })).error, 'paid_features_paused');
});
