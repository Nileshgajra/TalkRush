const { randomBytes } = require('node:crypto');
const { RewardCallbackError, createAdMobVerifier, createAdMobProbeVerifier } = require('./admob-ssv');

const DEMO_UNIT = 'ca-app-pub-3940256099942544/5224354917';
const QELUNO_UNIT = 'ca-app-pub-6592726204956042/9182662547';
const URL_CHECK = 'probe-qeluno-admob-url-check-v1';
const WATCH_MS = 30 * 60 * 1000;
const CALLBACK_MS = 7 * 24 * 60 * 60 * 1000;
const ATTEMPT_WINDOW_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS_PER_WINDOW = 30;
const majority = { readConcern: { level: 'majority' } };
const writeMajority = { writeConcern: { w: 'majority' } };
const gatePattern = /^[A-Za-z0-9_-]{1,100}$/;

function createWalletRewards({ db, transaction, changeBalance, WalletError,
  adUnitId = DEMO_UNIT, hosted = false, probe, now = Date.now, onCredited = () => {}, demoOnly = false }) {
  if (hosted && !demoOnly) {
    if (adUnitId !== QELUNO_UNIT || probe) throw new Error('Unexpected hosted reward configuration');
    probe = URL_CHECK;
  }
  if (demoOnly && (adUnitId !== DEMO_UNIT || probe)) throw new Error('Hosted rewards currently allow demo playback only');
  if (!/^ca-app-pub-\d{16}\/\d{10}$/.test(adUnitId)) throw new Error('Invalid rewarded ad unit');
  if (probe && !/^probe-[A-Za-z0-9_-]{24,100}$/.test(probe)) throw new Error('Invalid test SSV probe');
  const unit = adUnitId.split('/')[1];
  const attempts = db.collection('wallet_reward_attempts');
  const rewards = db.collection('wallet_admob_rewards');
  const attemptLimits = db.collection('wallet_reward_attempt_limits');
  const wallets = db.collection('coin_wallets');

  async function initializeIndexes() {
    await attempts.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 });
    await attempts.createIndex({ uid: 1, placement: 1, createdAt: -1 });
    await rewards.createIndex({ attemptId: 1 }, { unique: true });
    await rewards.createIndex({ status: 1, retryAt: 1 });
    await rewards.createIndex({ uid: 1, placement: 1, gateId: 1, status: 1, creditedAt: -1 });
    await attemptLimits.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 });
  }

  async function countAttempt(uid, createdAt) {
    const window = Math.floor(+createdAt / ATTEMPT_WINDOW_MS);
    const _id = { uid, window };
    const filter = { _id, count: { $lt: MAX_ATTEMPTS_PER_WINDOW } };
    const update = { $inc: { count: 1 }, $setOnInsert: { purgeAt: new Date((window + 2) * ATTEMPT_WINDOW_MS) } };
    try {
      await attemptLimits.updateOne(filter, update, { ...writeMajority, upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
      // A competing request might have created the counter in this window.
      const retry = await attemptLimits.updateOne(filter, update, writeMajority);
      if (!retry.modifiedCount) throw new WalletError('reward_attempt_limit', 429);
    }
  }

  async function start(uid, placement, gateId, requestedUnit) {
    if (!(placement === 'home' && gateId === undefined) &&
        !(placement === 'skip' && typeof gateId === 'string' && gatePattern.test(gateId))) {
      throw new WalletError('invalid_reward_placement', 400);
    }
    const wallet = await wallets.findOne({ _id: uid, status: 'active' }, majority);
    if (!wallet) throw new WalletError('wallet_unavailable', 409);
    if (demoOnly || (hosted && requestedUnit !== adUnitId)) return { adUnitId: DEMO_UNIT, userId: uid, demoOnly: true };
    const createdAt = new Date(now());
    await countAttempt(uid, createdAt);
    const attemptId = randomBytes(32).toString('base64url');
    await attempts.insertOne({
      _id: attemptId, uid, placement, gateId: gateId ?? null, unit, createdAt,
      watchUntil: new Date(+createdAt + WATCH_MS),
      purgeAt: new Date(+createdAt + WATCH_MS + CALLBACK_MS),
    }, writeMajority);
    return { attemptId, userId: uid, adUnitId };
  }

  async function status(uid, placement, gateId, attemptId) {
    if (placement !== 'home' && (placement !== 'skip' || typeof gateId !== 'string' || !gatePattern.test(gateId))) {
      throw new WalletError('invalid_reward_placement', 400);
    }
    const filter = { uid, placement, status: 'credited', gateId: placement === 'skip' ? gateId : null };
    if (attemptId !== undefined) {
      if (typeof attemptId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(attemptId)) {
        throw new WalletError('invalid_reward_attempt', 400);
      }
      filter.attemptId = attemptId;
    }
    const reward = await rewards.findOne(filter, { ...majority, sort: { creditedAt: -1 }, projection: { _id: 1 } });
    return { verified: Boolean(reward) };
  }

  async function enqueue(parameters) {
    if (demoOnly) throw new RewardCallbackError('reward_verification_disabled', 403);
    const adUnit = parameters.get('ad_unit');
    const attemptId = parameters.get('custom_data');
    const uid = parameters.get('user_id');
    const id = parameters.get('transaction_id');
    const timestamp = parameters.get('timestamp');
    // Google documents milliseconds but also shows 16-digit microsecond examples.
    const rewardedAt = timestamp?.length === 16 ? Math.floor(Number(timestamp) / 1000) : Number(timestamp);
    if (hosted && attemptId === URL_CHECK) return null;
    if (adUnit !== unit && adUnit !== adUnitId) throw new RewardCallbackError('wrong_ad_unit', 403);
    if (probe && attemptId === probe) return null;
    if (parameters.get('reward_amount') !== '1' || parameters.get('reward_item') !== 'coin' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(id ?? '') || !/^\d{13}(?:\d{3})?$/.test(timestamp ?? '') ||
        !/^[A-Za-z0-9_-]{43}$/.test(attemptId ?? '') || !uid || uid.length > 128) {
      throw new RewardCallbackError('invalid_reward', 400);
    }
    const sameReward = (entry) => entry?.attemptId === attemptId && entry.uid === uid &&
      entry.unit === unit && +entry.rewardedAt === rewardedAt;
    const existing = await rewards.findOne({ _id: id }, majority);
    if (existing) {
      if (sameReward(existing)) return id;
      throw new RewardCallbackError('reward_conflict', 409);
    }

    const attempt = await attempts.findOne({ _id: attemptId, uid, unit }, majority);
    if (!attempt || rewardedAt < +attempt.createdAt - 5000 || rewardedAt > +attempt.watchUntil ||
        rewardedAt > now() + 60000 || now() > rewardedAt + CALLBACK_MS) {
      throw new RewardCallbackError('invalid_reward_attempt', 403);
    }
    try {
      await rewards.insertOne({
        _id: id, attemptId, uid, unit, placement: attempt.placement, gateId: attempt.gateId,
        rewardedAt: new Date(rewardedAt), receivedAt: new Date(now()), retryAt: new Date(now()),
        status: 'pending', amount: 1,
      }, writeMajority);
    } catch (error) {
      if (error.code !== 11000) throw error;
      if (sameReward(await rewards.findOne({ _id: id }, majority))) return id;
      throw new RewardCallbackError('reward_conflict', 409);
    }
    return id;
  }

  async function credit(id) {
    if (demoOnly) throw new RewardCallbackError('reward_verification_disabled', 403);
    const uid = await transaction(async (session) => {
      const entry = await rewards.findOneAndUpdate(
        { _id: id, status: 'pending' },
        { $set: { status: 'credited', creditedAt: new Date(now()) } },
        { session }
      );
      if (!entry) return;
      await changeBalance(entry.uid, {
        operationId: `admob:${id}`, kind: 'admob_reward_verified', delta: 1,
      }, session);
      return entry.uid;
    });
    if (uid) onCredited(uid);
  }

  async function drain() {
    if (demoOnly) return;
    const jobs = await rewards.find({ status: 'pending', retryAt: { $lte: new Date(now()) } })
      .sort({ retryAt: 1 }).limit(20).toArray();
    for (const { _id } of jobs) {
      try {
        await credit(_id);
      } catch {
        await rewards.updateOne({ _id, status: 'pending' }, {
          $set: { retryAt: new Date(now() + 30000) },
        });
      }
    }
  }

  return {
    initializeIndexes, start, status, enqueue, credit, drain,
    probeEnabled: Boolean(probe),
    isProbe: (parameters) => Boolean(probe && parameters.get('custom_data') === probe),
  };
}

function mountAdMobCallback(app, rewards, verify = createAdMobVerifier(),
  verifyProbe = rewards.probeEnabled ? createAdMobProbeVerifier() : undefined) {
  app.get('/wallet/v1/admob/ssv', async (req, res) => {
    try {
      let parameters;
      try {
        parameters = await verify(req.originalUrl);
      } catch (error) {
        if (!verifyProbe || error.code !== 'invalid_signature') throw error;
        parameters = await verifyProbe(req.originalUrl);
        if (!rewards.isProbe(parameters)) throw error;
        return res.sendStatus(200); // Test keys never enter the credit path.
      }
      const transactionId = await rewards.enqueue(parameters);
      // MongoDB has accepted the callback with majority write concern. If the
      // wallet transaction fails, the durable inbox will retry it.
      if (transactionId) await rewards.credit(transactionId).catch(() => {});
      res.sendStatus(200);
    } catch (error) {
      res.sendStatus(error instanceof RewardCallbackError ? error.status : 503);
    }
  });
}

module.exports = { createWalletRewards, mountAdMobCallback };
