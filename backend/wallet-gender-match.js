const { randomUUID } = require('node:crypto');

const genders = new Set(['Male', 'Female']);
const purchaseIdPattern = /^[a-f0-9-]{36}$/;
const searchIdPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const readConcern = { level: 'majority' };
const searchKey = (uid, searchId) => JSON.stringify([uid, searchId]);

function createSecureGenderMatch({ db, transaction, changeBalance, WalletError }) {
  const purchases = db.collection('wallet_gender_purchases');
  const matches = db.collection('wallet_gender_matches');

  async function initializeIndexes() {
    await purchases.createIndex({ uid: 1 }, {
      unique: true, partialFilterExpression: { status: 'pending' },
    });
    await purchases.createIndex({ uid: 1, status: 1, enteredAt: 1, createdAt: -1 });
    await purchases.createIndex({ uid: 1, requestIds: 1 }, { unique: true });
    await matches.createIndex({ 'members.key': 1 }, { unique: true });
  }

  const pending = (uid, options = { readConcern }) =>
    purchases.findOne({ uid, status: 'pending' }, options);
  const unentered = (uid, options = { readConcern }) =>
    purchases.findOne({ uid, status: 'fulfilled', enteredAt: null }, { ...options, sort: { createdAt: -1 } });
  const reservationResult = (purchase) => ({
    id: purchase._id, gender: purchase.gender,
    ...(purchase.status === 'fulfilled' && purchase.enteredAt ? { completed: true } : {}),
    ...(purchase.status === 'released' ? { released: true } : {}),
  });

  async function getPurchaseToResume(uid, session) {
    const options = session ? { session } : undefined;
    const purchase = await unentered(uid, options) ?? await pending(uid, options);
    return purchase ? { id: purchase._id, gender: purchase.gender, status: purchase.status } : null;
  }

  async function release(uid, id) {
    if (typeof id !== 'string' || !purchaseIdPattern.test(id)) throw new WalletError('invalid_purchase', 409);
    return transaction(async (session) => {
      const purchase = await purchases.findOne({ _id: id, uid }, { session });
      if (!purchase) throw new WalletError('invalid_purchase', 409);
      if (purchase.status === 'released') return;
      if (purchase.status !== 'pending') throw new WalletError('completed_purchase', 409);
      await purchases.updateOne(
        { _id: id, uid, status: 'pending' },
        { $set: { status: 'released', releasedAt: new Date() } }, { session }
      );
      await changeBalance(uid, {
        operationId: `release:${id}`, kind: 'gender_match_released', delta: 1, reservedDelta: -1,
      }, session);
    });
  }

  async function reserve(uid, gender, requestId) {
    if (!genders.has(gender)) throw new WalletError('invalid_gender', 400);
    if (typeof requestId !== 'string' || !searchIdPattern.test(requestId)) {
      throw new WalletError('invalid_request', 400);
    }
    const id = randomUUID();
    try {
      return await transaction(async (session) => {
        const replay = await purchases.findOne({ uid, requestIds: requestId }, { session });
        if (replay) return reservationResult(replay);
        const existing = await unentered(uid, { session }) ?? await pending(uid, { session });
        if (existing) {
          // Keep recovery keys for replay protection while bounding any one
          // reservation document. An existing reservation is still resumable.
          if ((existing.requestIds?.length ?? 0) >= 64) throw new WalletError('resume_existing_purchase', 409);
          await purchases.updateOne({ _id: existing._id }, { $addToSet: { requestIds: requestId } }, { session });
          return { id: existing._id, gender: existing.gender };
        }
        await changeBalance(uid, {
          operationId: `reserve:${id}`, kind: 'gender_match_reserved', delta: -1, reservedDelta: 1,
        }, session);
        await purchases.insertOne({
          _id: id, uid, gender, requestIds: [requestId], status: 'pending', createdAt: new Date(),
        }, { session });
        return { id, gender };
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const replay = await purchases.findOne({ uid, requestIds: requestId }, { readConcern });
      if (replay) return reservationResult(replay);
      // A concurrent reservation with another request ID won the pending slot.
      // The retry must also record this request ID before returning that purchase.
      if (await pending(uid) || await unentered(uid)) return reserve(uid, gender, requestId);
      throw error;
    }
  }

  async function prepareSearch(uid, purchaseId, searchId) {
    if (typeof searchId !== 'string' || !searchIdPattern.test(searchId)) {
      throw new WalletError('invalid_search', 400);
    }
    if (purchaseId == null) return { genderFilter: 'Random', searchId };
    if (typeof purchaseId !== 'string' || !purchaseIdPattern.test(purchaseId) || searchId !== purchaseId) {
      throw new WalletError('invalid_purchase', 409);
    }
    const purchase = await purchases.findOne({ _id: purchaseId, uid }, { readConcern });
    if (!purchase) throw new WalletError('invalid_purchase', 409);
    if (purchase.status !== 'pending') throw new WalletError('completed_purchase', 409);
    return { genderFilter: purchase.gender, purchaseId, searchId };
  }

  function assertLive(isLive, WalletError) {
    if (!isLive()) throw new WalletError('match_cancelled', 409);
  }

  async function fulfill(matchId, participants, isLive) {
    if (participants.length !== 2 || participants[0].uid === participants[1].uid ||
        !participants.some((participant) => participant.purchaseId)) {
      throw new WalletError('invalid_match', 409);
    }
    const members = participants.map(({ uid, searchId, purchaseId, profile }) => ({
      uid, key: searchKey(uid, searchId), purchaseId: purchaseId ?? null, profile,
    }));

    return transaction(async (session) => {
      const previous = await matches.findOne({ _id: matchId }, { session });
      if (previous) {
        if (previous.members.some((member, index) => member.key !== members[index].key ||
            (member.purchaseId ?? null) !== members[index].purchaseId)) throw new WalletError('match_conflict', 409);
        return previous;
      }
      assertLive(isLive, WalletError);
      for (const [index, member] of members.entries()) {
        if (!member.purchaseId) continue;
        const claimed = await purchases.updateOne(
          { _id: member.purchaseId, uid: member.uid, status: 'pending', gender: members[1 - index].profile.gender },
          { $set: { status: 'fulfilled', matchId, fulfilledAt: new Date() } },
          { session }
        );
        if (claimed.modifiedCount !== 1) throw new WalletError('invalid_purchase', 409);
        await changeBalance(member.uid, {
          operationId: `fulfill:${member.purchaseId}`, kind: 'gender_match_fulfilled', delta: 0, reservedDelta: -1,
        }, session);
      }
      const match = { _id: matchId, members, createdAt: new Date(), closedAt: null };
      await matches.insertOne(match, { session });
      assertLive(isLive, WalletError);
      return match;
    });
  }

  const findBySearch = (uid, searchId) => typeof searchId === 'string' && searchIdPattern.test(searchId)
    ? matches.findOne({ 'members.key': searchKey(uid, searchId), closedAt: null }, { readConcern })
    : null;

  async function enter(uid, matchId) {
    if (typeof matchId !== 'string' || !purchaseIdPattern.test(matchId)) return null;
    const match = await matches.findOne({ _id: matchId, 'members.uid': uid, closedAt: null }, { readConcern });
    if (match) await purchases.updateOne({ uid, matchId, enteredAt: null }, { $set: { enteredAt: new Date() } });
    return match;
  }

  async function close(uid, matchId) {
    await transaction(async (session) => {
      const result = await matches.updateOne(
        { _id: matchId, 'members.uid': uid, closedAt: null },
        { $set: { closedAt: new Date() } },
        { session }
      );
      if (result.modifiedCount) {
        await purchases.updateMany({ matchId, enteredAt: null }, { $set: { enteredAt: new Date() } }, { session });
      }
    });
  }

  return { initializeIndexes, getPurchaseToResume, reserve, release, prepareSearch, fulfill, findBySearch, enter, close };
}

module.exports = { createSecureGenderMatch };
