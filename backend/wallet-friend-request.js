const { ObjectId } = require('mongodb');

const durableRead = { level: 'majority' };
const validUid = (uid) => typeof uid === 'string' && uid.length > 0 && uid.length <= 128;

function createSecureFriendRequests({ db, transaction, changeBalance, WalletError }) {
  const users = db.collection('users');
  const requests = db.collection('friendrequests');

  async function initializeIndexes() {
    await requests.createIndex({ fromUserId: 1, walletOperationId: 1 }, {
      unique: true,
      partialFilterExpression: { walletOperationId: { $exists: true } },
    });
    await requests.createIndex({ walletPairKey: 1 }, {
      unique: true,
      partialFilterExpression: { status: 'pending', walletPairKey: { $exists: true } },
    });
    await requests.createIndex({ toUserId: 1, status: 1, 'walletNotice.acknowledgedAt': 1, createdAt: 1 }, {
      partialFilterExpression: { 'walletNotice.sender': { $exists: true } },
    });
  }

  const replay = (request, toUserId) => {
    if (request.toUserId !== toUserId) throw new WalletError('operation_conflict', 409);
    return {
      requestId: request._id.toString(), status: request.status,
      balance: request.walletBalanceAfter, walletVersion: request.walletVersionAfter, created: false,
    };
  };

  async function send(fromUserId, toUserId, operationId, { allowCreate = true } = {}) {
    if (!validUid(fromUserId) || !validUid(toUserId) || fromUserId === toUserId) {
      throw new WalletError('invalid_recipient', 400);
    }
    if (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(operationId)) {
      throw new WalletError('invalid_operation', 400);
    }

    const pair = [fromUserId, toUserId].sort();
    const key = { fromUserId, walletOperationId: operationId };
    const pending = {
      status: 'pending',
      $or: [{ fromUserId, toUserId }, { fromUserId: toUserId, toUserId: fromUserId }],
    };
    const duplicate = (request) => new WalletError(
      request.fromUserId === fromUserId ? 'request_already_sent' : 'incoming_request_pending', 409
    );
    const id = new ObjectId();

    try {
      return await transaction(async (session) => {
        const previous = await requests.findOne(key, { session });
        if (previous) return replay(previous, toUserId);
        if (!allowCreate) throw new WalletError('paid_features_paused', 503);

        const profiles = await users.find({ userId: { $in: pair } }, { session }).toArray();
        const sender = profiles.find((user) => user.userId === fromUserId);
        const recipient = profiles.find((user) => user.userId === toUserId);
        if (!sender || !recipient) throw new WalletError('recipient_unavailable', 404);
        if (sender.blockedUsers?.includes(toUserId) || recipient.blockedUsers?.includes(fromUserId)) {
          throw new WalletError('recipient_blocked', 409);
        }
        if (sender.friends?.includes(toUserId) || recipient.friends?.includes(fromUserId)) {
          throw new WalletError('already_friends', 409);
        }
        const existing = await requests.findOne(pending, { session });
        if (existing) throw duplicate(existing);

        // Fence concurrent profile changes, including blocks, against the
        // profile snapshot used to authorize this request.
        for (const userId of pair) {
          await users.updateOne({ userId }, { $inc: { walletFriendRequestRevision: 1 } }, { session });
        }
        const entry = await changeBalance(fromUserId, {
          operationId: `friend-request:${operationId}`, kind: 'friend_request_sent', delta: -1,
        }, session);
        const now = new Date();
        const senderSnapshot = { name: sender.name, age: sender.age, gender: sender.gender };
        await requests.insertOne({
          _id: id, ...key, toUserId, status: 'pending',
          walletPairKey: JSON.stringify(pair),
          walletBalanceAfter: entry.balanceAfter, walletVersionAfter: entry.version,
          walletNotice: { sender: senderSnapshot, acknowledgedAt: null },
          createdAt: now, updatedAt: now,
        }, { session });
        return {
          requestId: id.toString(), status: 'pending', balance: entry.balanceAfter,
          walletVersion: entry.version, created: true,
        };
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const previous = await requests.findOne(key, { readConcern: durableRead });
      if (previous) return replay(previous, toUserId);
      const existing = await requests.findOne(pending, { readConcern: durableRead });
      if (existing) throw duplicate(existing);
      throw error;
    }
  }

  async function resolve(requestId, recipientId, decision) {
    if (typeof requestId !== 'string' || !ObjectId.isValid(requestId) ||
        (decision !== 'accepted' && decision !== 'rejected')) {
      throw new WalletError('invalid_request', 400);
    }
    return transaction(async (session) => {
      const _id = new ObjectId(requestId);
      const request = await requests.findOne({ _id, toUserId: recipientId, status: 'pending' }, { session });
      if (!request) throw new WalletError('request_processed', 409);

      let status = decision;
      if (decision === 'accepted') {
        const pair = [request.fromUserId, recipientId].sort();
        const profiles = await users.find({ userId: { $in: pair } }, { session }).toArray();
        if (profiles.length !== 2) throw new WalletError('recipient_unavailable', 404);
        if (profiles.some((profile) => profile.blockedUsers?.includes(
          profile.userId === recipientId ? request.fromUserId : recipientId
        ))) {
          status = 'rejected';
        } else {
          for (const userId of pair) {
            const friendId = userId === recipientId ? request.fromUserId : recipientId;
            await users.updateOne({ userId }, { $addToSet: { friends: friendId } }, { session });
          }
        }
      }
      await requests.updateOne({ _id, status: 'pending' }, { $set: { status, updatedAt: new Date() } }, { session });
      return status;
    });
  }

  async function pendingNotices(uid) {
    return requests.find({
      toUserId: uid, status: 'pending',
      'walletNotice.sender': { $exists: true }, 'walletNotice.acknowledgedAt': null,
    }, durableRead).sort({ createdAt: 1 }).limit(20).toArray();
  }

  async function acknowledgeNotice(uid, requestId) {
    await requests.updateOne({
      _id: requestId, toUserId: uid, 'walletNotice.acknowledgedAt': null,
      'walletNotice.sender': { $exists: true },
    }, { $set: { 'walletNotice.acknowledgedAt': new Date() } }, { writeConcern: { w: 'majority' } });
  }

  return { initializeIndexes, send, resolve, pendingNotices, acknowledgeNotice };
}

module.exports = { createSecureFriendRequests };
