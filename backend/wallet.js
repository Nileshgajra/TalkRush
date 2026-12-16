const STARTER_COINS = 2;
const MIGRATION_COINS = 2;
const STARTER_OPERATION_ID = 'starter';
const MIGRATION_OPERATION_ID = 'migration';
const MAX_INTEGER = Number.MAX_SAFE_INTEGER;
const DURABLE_READ = { level: 'majority' };
const { createSecureGenderMatch } = require('./wallet-gender-match');
const { createSecureFriendRequests } = require('./wallet-friend-request');
const { createWalletRewards } = require('./wallet-rewards');
const { HOSTED_WALLET_DATABASE } = require('./wallet-cutover');

class WalletError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function walletTestEnabled(env) {
  return env.NODE_ENV === 'test' && env.QELUNO_WALLET_ENABLED === 'true';
}

function isWalletTestDatabase(name) {
  return /^qeluno_wallet_test(?:_[a-z0-9]+)?$/.test(name);
}

function assertWalletTestConnection(uri) {
  let address;
  try {
    address = new URL(uri);
  } catch {
    throw new Error('Wallet testing requires a loopback replica set URI');
  }
  if (address.protocol !== 'mongodb:' || address.hostname !== '127.0.0.1' ||
      !address.searchParams.get('replicaSet') || !isWalletTestDatabase(address.pathname.slice(1))) {
    throw new Error('Wallet testing requires an isolated loopback replica set database');
  }
}

function parseDate(value) {
  if (typeof value !== 'string') return NaN;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return NaN;
  // Firebase Admin emits UTC strings. The test cutoff also accepts ISO UTC
  // strings and date-only values. Round-trip to reject normalized bad dates.
  const utc = date.toISOString();
  if (value !== date.toUTCString() && value !== utc &&
      value !== utc.slice(0, 10) && value !== utc.replace('.000Z', 'Z')) return NaN;
  return date.getTime();
}

function createWalletEngine({ client, db, lookupFirebaseUser, eligibilityCutoff, rewardOptions, mode = 'test' }) {
  const hosted = mode === 'hosted';
  if (!(hosted ? db.databaseName === HOSTED_WALLET_DATABASE : mode === 'test' && isWalletTestDatabase(db.databaseName))) {
    throw new Error('Wallet database does not match its configured mode');
  }
  const cutoff = parseDate(eligibilityCutoff);
  if (!Number.isFinite(cutoff)) throw new Error('Wallet eligibility cutoff is required');

  const wallets = db.collection('coin_wallets');
  const ledger = db.collection('coin_ledger');
  const users = db.collection('users');
  const transaction = (work) => client.withSession((session) => session.withTransaction(
    () => work(session),
    { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
  ));

  function walletView({ balance, reservedCoins = 0, version, status, updatedAt, initialGrant }) {
    return { balance, reservedCoins, version, status, updatedAt, initialGrant };
  }

  function entryView({ operationId, kind, delta, reservedDelta = 0, balanceAfter, version, createdAt }) {
    return { operationId, kind, delta, reservedDelta, balanceAfter, version, createdAt };
  }

  async function initializeIndexes() {
    try {
      await db.createCollection('coin_wallets');
    } catch (error) {
      if (error.code !== 48) throw error;
    }
    await ledger.createIndex({ uid: 1, version: -1 }, { unique: true });
    await ledger.createIndex({ uid: 1 }, {
      name: 'one_initial_coin_grant_per_uid',
      unique: true,
      partialFilterExpression: { kind: { $in: ['starter_grant', 'migration_credit'] } },
    });
  }

  async function getWallet(uid) {
    const wallet = await wallets.findOne({ _id: uid }, { readConcern: DURABLE_READ });
    return wallet ? walletView(wallet) : null;
  }

  async function initializeWallet(uid) {
    const existing = await getWallet(uid);
    if (existing && existing.status !== 'migration_pending') return existing;

    const identity = await lookupFirebaseUser(uid);
    if (identity.uid !== uid || identity.disabled) throw new WalletError('unauthorized', 401);
    const now = new Date();
    const firebaseCreatedAt = parseDate(identity.metadata?.creationTime);

    try {
      return await transaction(async (session) => {
        const current = await wallets.findOne({ _id: uid }, { session });
        if (current && current.status !== 'migration_pending') return walletView(current);
        const profile = await users.findOne({ userId: uid }, { session, projection: { createdAt: 1 } });
        if (!profile) throw new WalletError('profile_required', 409);

        // Missing, future or contradictory evidence is held for review. A
        // profile needs to belong to the same side of the cutoff as its UID.
        const profileCreatedAt = profile.createdAt instanceof Date ? profile.createdAt.getTime() : NaN;
        const validTimeline = Number.isFinite(firebaseCreatedAt) && firebaseCreatedAt > 0 &&
          profileCreatedAt >= firebaseCreatedAt && profileCreatedAt <= now.getTime();
        const existingUser = validTimeline && profileCreatedAt < cutoff;
        const newUser = validTimeline && firebaseCreatedAt >= cutoff;
        if (!existingUser && !newUser) {
          if (current) return walletView(current);
          const pending = { _id: uid, status: 'migration_pending', balance: 0, version: 0, updatedAt: now };
          await wallets.insertOne(pending, { session });
          return walletView(pending);
        }

        const balance = existingUser ? MIGRATION_COINS : STARTER_COINS;
        const operationId = existingUser ? MIGRATION_OPERATION_ID : STARTER_OPERATION_ID;
        const wallet = { status: 'active', balance, version: 1, updatedAt: now, initialGrant: operationId };
        if (current) {
          // Only a previously unfunded wallet can transition to an initial grant.
          const result = await wallets.updateOne({
            _id: uid, status: 'migration_pending', balance: 0, version: 0,
            initialGrant: { $exists: false },
            $or: [{ reservedCoins: 0 }, { reservedCoins: { $exists: false } }],
          }, { $set: wallet }, { session });
          if (result.modifiedCount !== 1) throw new WalletError('wallet_unavailable', 409);
        } else {
          await wallets.insertOne({ _id: uid, ...wallet }, { session });
        }
        await ledger.insertOne({
          _id: { uid, operationId },
          uid, operationId,
          kind: existingUser ? 'migration_credit' : 'starter_grant',
          delta: balance, balanceAfter: balance, version: 1, createdAt: now,
        }, { session });
        return walletView(wallet);
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const concurrentWallet = await getWallet(uid);
      if (concurrentWallet) return concurrentWallet;
      throw error;
    }
  }

  async function changeBalance(uid, { operationId, kind, delta, reservedDelta = 0 }, session) {
    const current = await wallets.findOne({ _id: uid }, { session });
    if (!current || current.status !== 'active') throw new WalletError('wallet_unavailable', 409);
    const reserved = current.reservedCoins ?? 0;
    if (!Number.isSafeInteger(current.balance) || current.balance < 0 ||
        !Number.isSafeInteger(reserved) || reserved < 0 ||
        !Number.isSafeInteger(current.version) || current.version < 1) {
      throw new WalletError('wallet_unavailable', 409);
    }
    const balanceAfter = current.balance + delta;
    const reservedCoins = reserved + reservedDelta;
    const version = current.version + 1;
    if (balanceAfter < 0) throw new WalletError('insufficient_coins', 409);
    if (reservedCoins < 0 || !Number.isSafeInteger(balanceAfter) ||
        !Number.isSafeInteger(reservedCoins) || version >= MAX_INTEGER) {
      throw new WalletError('wallet_limit', 409);
    }
    const now = new Date();
    const updated = await wallets.updateOne(
      { _id: uid, version: current.version, status: 'active' },
      { $set: { balance: balanceAfter, reservedCoins, version, updatedAt: now } },
      { session }
    );
    if (updated.modifiedCount !== 1) throw new WalletError('wallet_conflict', 409);
    const key = { uid, operationId };
    const entry = { _id: key, ...key, kind, delta, reservedDelta, balanceAfter, version, createdAt: now };
    await ledger.insertOne(entry, { session });
    return entryView(entry);
  }

  async function apply(uid, { operationId, amount }, kind) {
    if (typeof operationId !== 'string' || operationId === STARTER_OPERATION_ID || operationId === MIGRATION_OPERATION_ID ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(operationId) || !Number.isSafeInteger(amount) || amount <= 0) {
      throw new WalletError('invalid_operation', 400);
    }
    const delta = kind === 'internal_debit' ? -amount : amount;
    const key = { uid, operationId };
    const replay = (entry) => {
      if (entry.delta !== delta || entry.kind !== kind) throw new WalletError('operation_conflict', 409);
      return entryView(entry);
    };

    try {
      return await transaction(async (session) => {
        const existing = await ledger.findOne({ _id: key }, { session });
        if (existing) return replay(existing);

        return changeBalance(uid, { operationId, kind, delta }, session);
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const concurrentEntry = await ledger.findOne({ _id: key }, { readConcern: DURABLE_READ });
      if (concurrentEntry) return replay(concurrentEntry);
      throw error;
    }
  }

  async function getHistory(uid, { limit, beforeVersion }) {
    const filter = { uid };
    if (beforeVersion !== undefined) filter.version = { $lt: beforeVersion };
    const entries = await ledger.find(filter, { readConcern: DURABLE_READ })
      .sort({ version: -1 }).limit(limit + 1).toArray();
    return {
      entries: entries.slice(0, limit).map(entryView),
      nextBeforeVersion: entries.length > limit ? entries[limit - 1].version : null,
    };
  }

  const genderMatch = createSecureGenderMatch({ db, transaction, changeBalance, WalletError });

  async function getSnapshot(uid, { initialize = true } = {}) {
    if (initialize) await initializeWallet(uid);
    return transaction(async (session) => {
      const wallet = await wallets.findOne({ _id: uid }, { session });
      if (!wallet) throw new WalletError('wallet_not_initialized', 404);
      return { uid, wallet: walletView(wallet), purchase: await genderMatch.getPurchaseToResume(uid, session) };
    });
  }

  return {
    initializeIndexes,
    initializeWallet,
    getWallet,
    getHistory,
    getSnapshot,
    genderMatch,
    friendRequests: createSecureFriendRequests({ db, transaction, changeBalance, WalletError }),
    rewards: createWalletRewards({
      ...rewardOptions, db, transaction, changeBalance, WalletError,
      hosted, demoOnly: hosted && !rewardOptions?.adUnitId,
    }),
    // Internal methods for future integrations. The HTTP API cannot call them.
    credit: (uid, operation) => apply(uid, operation, 'internal_credit'),
    debit: (uid, operation) => apply(uid, operation, 'internal_debit'),
  };
}

function mountWalletRoutes(app, { wallet, verifyToken, initializeBlocked }) {
  const route = (handler) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const token = req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token || token.length > 8192) return res.status(401).json({ error: 'unauthorized' });
    let identity;
    try {
      identity = await verifyToken(token);
    } catch {
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (typeof identity?.uid !== 'string' || !identity.uid || identity.uid.length > 128) {
      return res.status(401).json({ error: 'unauthorized' });
    }

    try {
      return await handler(req, res, identity.uid);
    } catch (error) {
      if (error instanceof WalletError) return res.status(error.status).json({ error: error.code });
      console.error('Wallet operation failed:', error?.name);
      return res.status(503).json({ error: 'wallet_unavailable' });
    }
  };

  app.post('/wallet/v1/initialize', route(async (_req, res, uid) => {
    if (initializeBlocked) return res.status(503).json(initializeBlocked);
    return res.json(await wallet.initializeWallet(uid));
  }));
  app.get('/wallet/v1/balance', route(async (_req, res, uid) => {
    const balance = await wallet.getWallet(uid);
    return balance ? res.json(balance) : res.status(404).json({ error: 'wallet_not_initialized' });
  }));
  app.get('/wallet/v1/history', route(async (req, res, uid) => {
    const { limit = '20', beforeVersion } = req.query;
    const positiveInteger = (value) =>
      typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
    if (!positiveInteger(limit) || Number(limit) > 100 ||
        (beforeVersion !== undefined && !positiveInteger(beforeVersion))) {
      return res.status(400).json({ error: 'invalid_pagination' });
    }
    return res.json(await wallet.getHistory(uid, {
      limit: Number(limit),
      beforeVersion: beforeVersion === undefined ? undefined : Number(beforeVersion),
    }));
  }));
}

module.exports = { createWalletEngine, mountWalletRoutes, walletTestEnabled, assertWalletTestConnection };
