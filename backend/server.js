const express = require('express');
const mongoose = require('mongoose');
const User = require('./models/User');
const FriendRequest = require('./models/FriendRequest');
const Message = require('./models/Message');
const PendingMediaUpload = require('./models/PendingMediaUpload');
const Report = require('./models/Report');
const GenderMatch = require('./models/GenderMatch');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getMessaging } = require('firebase-admin/messaging');
const { createClient } = require('@supabase/supabase-js');
const { randomUUID } = require('crypto');
const http = require('http');
const { Server } = require('socket.io');
const { createWalletEngine, mountWalletRoutes, walletTestEnabled, assertWalletTestConnection } = require('./wallet');
const { mountAdMobCallback } = require('./wallet-rewards');
const {
  createPaidFeaturePolicy, hostedWalletEnabled, protectHostedCutover, HOSTED_WALLET_DATABASE,
  legacyPaidSearch, UPGRADE_REQUIRED, PAID_FEATURES_PAUSED,
} = require('./wallet-cutover');

// =========================
// APP
// =========================

const app = express();

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: '*',
  },
});

// =========================
// QUEUES
// =========================

const maleQueue = [];
const femaleQueue = [];
const randomQueue = [];
let lastMatchSearch = Promise.resolve();
let secureWallet;

// =========================
// ACTIVE PAIRS
// socket.id -> socket.id
// =========================

const pairs = {};
const pairSessionIds = {};
const interruptedChats = new Map();
const RECONNECT_GRACE_MS = 45000;

// =========================
// ONLINE USERS
// userId -> socket.id
// =========================

const onlineUsers = {};
let connectionSequence = 0;

const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_SIZE_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_DURATION_SECONDS = 60;
// Supabase signed upload URLs remain usable for two hours. Include a small
// cushion because the pending record is written before Supabase signs the URL.
const MEDIA_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000 + 5 * 60 * 1000;
const PENDING_UPLOAD_FINALIZATION_LEASE_MS = 10 * 60 * 1000;
const MEDIA_DOWNLOAD_TTL_MS = 60 * 60 * 1000;
const FRIEND_MEDIA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MEDIA_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RANDOM_MEDIA_LEASE_MS = 5 * 60 * 1000;
const RANDOM_MEDIA_LEASE_RENEW_INTERVAL_MS = 30 * 1000;
const RANDOM_MEDIA_CLEANUP_INTERVAL_MS = 60 * 1000;

const ALLOWED_MEDIA_TYPES = {
  image: new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
  ]),
  video: new Set([
    'video/mp4',
    'video/quicktime',
    'video/webm',
  ]),
};

function isUserOnline(userId) {
  const socketId = onlineUsers[userId];
  const userSocket =
    socketId && io.sockets.sockets.get(socketId);

  if (!userSocket) {
    if (socketId) {
      delete onlineUsers[userId];
    }

    return false;
  }

  return userSocket.isAppActive !== false;
}

function emitPresence(userId) {
  if (!userId) {
    return;
  }

  io.emit(
    'presence-updated',
    {
      userId,
      online: isUserOnline(userId),
    }
  );
}

// =========================
// FIREBASE CLOUD MESSAGING
// =========================

function getFirebaseMessaging() {
  const serviceAccountJson =
    process.env.FIREBASE_SERVICE_ACCOUNT;

  if (!serviceAccountJson) {
    return null;
  }

  try {
    return getMessaging(initializeFirebaseAdmin(serviceAccountJson));

  } catch (error) {
    console.error(
      'Firebase Messaging initialization error:',
      error?.name || 'Error'
    );

    return null;
  }
}

function getFirebaseAuth() {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!serviceAccountJson) throw new Error('FIREBASE_SERVICE_ACCOUNT is required for socket authentication');
  return getAuth(initializeFirebaseAdmin(serviceAccountJson));
}

function initializeFirebaseAdmin(serviceAccountJson) {
  const existingApps = getApps();
  if (existingApps.length) return existingApps[0];

  return initializeApp({
    credential: cert(JSON.parse(serviceAccountJson)),
  });
}

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (typeof token !== 'string' || !token) return next(new Error('Authentication required'));
    const decodedToken = await getFirebaseAuth().verifyIdToken(token, Boolean(secureWallet));
    socket.userId = decodedToken.uid;
    return next();
  } catch (error) {
    console.error('Socket authentication failed:', error?.name || 'Error');
    return next(new Error('Authentication failed'));
  }
});

function getSupabaseStorage() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucketName =
    process.env.SUPABASE_STORAGE_BUCKET;

  if (!supabaseUrl || !serviceRoleKey || !bucketName) {
    return null;
  }

  return {
    bucket: createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      }
    ).storage.from(bucketName),
  };
}

// =========================
// HELPER FUNCTIONS
// =========================

function removeFromAllQueues(socketId) {
  for (const queue of [maleQueue, femaleQueue, randomQueue]) {
    const index = queue.findIndex((user) => user.socketId === socketId);
    if (index !== -1) queue.splice(index, 1);
  }
}

function isSocketSearching(socketId) {
  const queuedSocket =
    io.sockets.sockets.get(socketId);

  return Boolean(
    queuedSocket &&
    queuedSocket.isSearching &&
    !pairs[socketId]
  );
}

// Keep the session identity during a transport interruption, but remove both
// message routes immediately. Only the original authenticated users can resume.
function interruptChat(socket) {
  const sessionId = pairSessionIds[socket.id];
  const peer = io.sockets.sockets.get(pairs[socket.id]);
  if (!sessionId || !peer) return;
  for (const id of [socket.id, peer.id]) {
    delete pairs[id];
    delete pairSessionIds[id];
  }
  const chat = {
    members: new Map([[socket.userId, null], [peer.userId, peer.id]]),
    wallet: socket.walletMatchId === sessionId,
    entered: socket.walletMatchEntered && peer.walletMatchEntered,
  };
  socket.walletEntryAttempt = undefined;
  socket.walletMatchId = undefined;
  socket.walletMatchEntered = false;
  interruptedChats.set(sessionId, chat);
  peer.interruptedChatId = sessionId;
  peer.emit('disconnected', { sessionId, temporary: true });
  chat.timer = setTimeout(() => finishInterruption(sessionId, false), RECONNECT_GRACE_MS);
  chat.timer.unref();
}

function finishInterruption(sessionId, restored) {
  const chat = interruptedChats.get(sessionId);
  if (!chat) return;
  clearTimeout(chat.timer);
  interruptedChats.delete(sessionId);
  for (const id of chat.members.values()) {
    const member = io.sockets.sockets.get(id);
    if (member?.interruptedChatId !== sessionId) continue;
    member.interruptedChatId = undefined;
    if (!restored) {
      member.walletEntryAttempt = undefined;
      member.walletMatchId = undefined;
      member.walletMatchEntered = false;
      member.emit('disconnected', { sessionId });
    }
  }
  if (!restored) {
    if (chat.wallet && chat.entered) {
      void secureWallet.genderMatch.close(chat.members.keys().next().value, sessionId)
        .catch(error => console.error('Wallet match close failed:', error.name));
    }
    if (!chat.wallet || chat.entered) void expireRandomSessionMedia(sessionId);
  }
}

function removeFromPair(socketId) {
  const partnerId = pairs[socketId];
  const sessionId = pairSessionIds[socketId];

  if (partnerId) {
    delete pairs[partnerId];
    delete pairs[socketId];
    delete pairSessionIds[partnerId];
    delete pairSessionIds[socketId];
  }

  if (sessionId) {
    void expireRandomSessionMedia(sessionId);
  }

  return partnerId;
}

async function deleteStoredMedia(message) {
  if (!message?.mediaPath || message.mediaDeleted) return true;
  const storage = getSupabaseStorage();
  if (!storage) {
    console.error('Media cleanup failed: Supabase storage is not configured.');
    return false;
  }

  try {
    // Hide the object from subsequent signed URL requests while deletion runs.
    await Message.updateOne(
      { _id: message._id, mediaDeleted: { $ne: true } },
      { $set: { mediaDeleting: true } }
    );
    const { error } = await storage.bucket.remove([message.mediaPath]);
    if (error) throw error;
    await Message.updateOne(
      { _id: message._id, mediaDeleted: { $ne: true } },
      { $set: { mediaDeleted: true }, $unset: { mediaDeleting: 1 } }
    );
    const expiredData = { messageId: message._id.toString() };
    for (const userId of [message.senderId, message.receiverId]) {
      const socketId = onlineUsers[userId];
      if (socketId) io.to(socketId).emit('media-expired', expiredData);
    }
    return true;
  } catch (error) {
    // A missing object is already in the desired state; Supabase's remove API
    // reports successful deletion for absent paths. Other errors are retried.
    console.error('Media cleanup deletion failed:', {
      errorCode: getSafeMediaErrorCode(error),
    });
    await Message.updateOne(
      { _id: message._id, mediaDeleted: { $ne: true } },
      { $unset: { mediaDeleting: 1 } }
    ).catch((updateError) => console.error('Media cleanup status reset failed:', {
      errorCode: getSafeMediaErrorCode(updateError),
    }));
    return false;
  }
}

async function expireRandomSessionMedia(sessionId) {
  try {
    await Message.updateMany(
      { mediaRetention: 'random', randomSessionId: sessionId },
      { $set: { randomSessionEnded: true } }
    );
    const messages = await Message.find({
      mediaRetention: 'random', randomSessionId: sessionId,
      randomSessionEnded: true, mediaDeleted: { $ne: true },
    }).select('_id mediaPath mediaDeleted senderId receiverId').lean();
    for (const message of messages) await deleteStoredMedia(message);
    // Keep pending uploads until their signed upload capability has expired.
    // Otherwise a client could upload after this cleanup removed the object.
    await PendingMediaUpload.updateMany(
      { chatType: 'random', randomSessionId: sessionId, finalized: false },
      { $set: { sessionEndedAt: new Date() } }
    );
    await cleanupExpiredPendingUploads();
  } catch (error) {
    console.error('Random chat media cleanup failed:', error?.name || 'Error');
  }
}

async function cleanupExpiredFriendMedia() {
  const cutoff = new Date(Date.now() - FRIEND_MEDIA_RETENTION_MS);
  // The legacy Message collection contains persisted friend messages only;
  // random media was never saved there. Records without paths are ignored.
  const messages = await Message.find({
    mediaType: { $in: ['image', 'video'] },
    mediaPath: { $type: 'string', $ne: '' },
    createdAt: { $lte: cutoff },
    mediaDeleted: { $ne: true },
    $or: [{ mediaRetention: 'friend' }, { mediaRetention: { $exists: false } }],
  }).select('_id mediaPath mediaDeleted senderId receiverId').lean();
  for (const message of messages) await deleteStoredMedia(message);
}

async function cleanupEndedRandomMedia() {
  const activeSessionIds = [...new Set(Object.entries(pairSessionIds)
    .filter(([socketId]) => Boolean(pairs[socketId]))
    .map(([, sessionId]) => sessionId))];
  const inactiveSessionFilter = activeSessionIds.length
    ? {
        $or: [
          { randomSessionExpiresAt: { $lte: new Date() } },
          { randomSessionExpiresAt: { $exists: false } },
        ],
        randomSessionId: { $nin: activeSessionIds },
      }
    : {
        $or: [
          { randomSessionExpiresAt: { $lte: new Date() } },
          { randomSessionExpiresAt: { $exists: false } },
        ],
      };
  const messages = await Message.find({
    mediaRetention: 'random',
    mediaDeleted: { $ne: true },
    $or: [
      { randomSessionEnded: true },
      { randomSessionEnded: { $ne: true }, ...inactiveSessionFilter },
    ],
  })
    .select('_id mediaPath mediaDeleted senderId receiverId')
    .lean();
  for (const message of messages) await deleteStoredMedia(message);
}

async function cleanupExpiredPendingUploads() {
  const now = new Date();
  const pendingUploads = await PendingMediaUpload.find({
    finalized: { $ne: true },
    expiresAt: { $lte: now },
    $or: [
      { finalizing: { $ne: true } },
      { finalizingUntil: { $lte: now } },
    ],
  }).lean();

  for (const pending of pendingUploads) {
    try {
      // A message is authoritative if finalization succeeded but the pending
      // record update/removal failed. Never let pending cleanup delete it.
      const message = await Message.findOne({ mediaPath: pending.mediaPath })
        .select('_id')
        .lean();
      if (message) {
        await PendingMediaUpload.deleteOne({ _id: pending._id });
        continue;
      }

      const storage = getSupabaseStorage();
      if (!storage) {
        console.error('Pending upload cleanup failed:', {
          reason: 'storage_unconfigured',
        });
        continue;
      }

      const { error } = await storage.bucket.remove([pending.mediaPath]);
      if (error) throw error;
      await PendingMediaUpload.deleteOne({ _id: pending._id, finalized: { $ne: true } });
    } catch (error) {
      // Keep failed records so the next periodic cleanup can retry them.
      console.error('Pending upload cleanup failed:', {
        errorCode: getSafeMediaErrorCode(error),
      });
    }
  }
}

async function renewActiveRandomMediaLeases() {
  const activeSessionIds = [...new Set(Object.entries(pairSessionIds)
    .filter(([socketId]) => Boolean(pairs[socketId]))
    .map(([, sessionId]) => sessionId))];
  if (activeSessionIds.length === 0) return;

  try {
    await Message.updateMany(
      {
        mediaRetention: 'random',
        randomSessionId: { $in: activeSessionIds },
        randomSessionEnded: { $ne: true },
      },
      { $set: { randomSessionExpiresAt: new Date(Date.now() + RANDOM_MEDIA_LEASE_MS) } }
    );
  } catch (error) {
    console.error('Random media lease renewal failed:', error?.name || 'Error');
  }
}

async function runMediaCleanup() {
  try {
    await cleanupExpiredFriendMedia();
    await cleanupEndedRandomMedia();
    await cleanupExpiredPendingUploads();
  } catch (error) {
    console.error('Scheduled media cleanup failed:', error?.name || 'Error');
  }
}

async function cleanupTransientMedia() {
  try {
    await cleanupEndedRandomMedia();
    await cleanupExpiredPendingUploads();
  } catch (error) {
    console.error('Transient media cleanup failed:', error?.name || 'Error');
  }
}

async function isBlockedBetween(userA, userB) {
  if (!userA || !userB) {
    return false;
  }

  const users = await User.find({
    userId: {
      $in: [userA, userB],
    },
  })
    .select('userId blockedUsers')
    .lean();

  const first = users.find(
    (u) => u.userId === userA
  );

  const second = users.find(
    (u) => u.userId === userB
  );

  const firstBlocked =
    first?.blockedUsers?.includes(userB);

  const secondBlocked =
    second?.blockedUsers?.includes(userA);

  return Boolean(
    firstBlocked || secondBlocked
  );
}

// Random media is stored for retention, outside Friend Chat history.
const friendHistoryFilter = { mediaRetention: { $ne: 'random' } };

const summaryRequests = new Map();
const summaryPaceMs = 750;
const summaryBudgetMs = 4000;

function notifyConversationChange(userIds, { revoked = false, refreshRequests = false } = {}) {
  for (const userId of userIds) {
    const revokedFriendId = revoked ? userIds.find((id) => id !== userId) : undefined;
    if (revokedFriendId) summaryRequests.get(userId)?.add(revokedFriendId);
    const socketId = onlineUsers[userId];
    if (socketId) {
      io.to(socketId).emit('friend-conversation-summaries-changed', { revokedFriendId, refreshRequests });
    }
  }
}

async function getSummaryFriends(userId, deadline) {
  const viewer = await User.findOne({ userId }).select('friends blockedUsers')
    .maxTimeMS(deadline()).lean();
  if (!viewer?.friends?.length) return [];

  return User.find({
    userId: { $in: viewer.friends, $nin: [...(viewer.blockedUsers || []), userId] },
    friends: userId,
    blockedUsers: { $ne: userId },
  }).select('userId name age gender -_id').maxTimeMS(deadline()).lean();
}

async function getFriendConversationSummaries(userId) {
  const expiresAt = Date.now() + summaryBudgetMs;
  const deadline = () => {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) throw new Error('Conversation summary deadline exceeded');
    return Math.min(remaining, 1500);
  };
  const friends = await getSummaryFriends(userId, deadline);
  if (!friends.length) return [];

  const summarizeFriend = async (friend) => {
    const incoming = { ...friendHistoryFilter, senderId: friend.userId, receiverId: userId };
    const outgoing = { ...friendHistoryFilter, senderId: userId, receiverId: friend.userId };
    const latestInDirection = (filter) => Message.findOne(filter)
      .select('text mediaType createdAt seen').sort({ createdAt: -1 })
      .maxTimeMS(deadline()).lean();
    const [latestIncoming, latestOutgoing] = await Promise.all([
      latestInDirection(incoming),
      latestInDirection(outgoing),
    ]);
    const hasUnread = Boolean(latestIncoming && (
      latestIncoming.seen !== true ||
      await Message.exists({ ...incoming, seen: { $ne: true } })
        .sort({ createdAt: -1 }).maxTimeMS(deadline())
    ));
    const latest = !latestOutgoing || latestIncoming?.createdAt > latestOutgoing.createdAt
      ? latestIncoming : latestOutgoing;
    const type = latest?.mediaType === 'image' ? 'Photo'
      : latest?.mediaType === 'video' ? 'Video' : 'Text';
    return {
      ...friend,
      latestMessage: latest ? {
        preview: type === 'Text' ? (latest.text || '').slice(0, 240) : type,
        type,
        createdAt: latest.createdAt,
      } : null,
      hasUnread,
    };
  };

  const conversations = [];
  // Each direction uses the existing senderId, receiverId, createdAt index.
  // Limit concurrent seeks even on accounts with many friends.
  for (let offset = 0; offset < friends.length; offset += 4) {
    conversations.push(...await Promise.all(friends.slice(offset, offset + 4).map(summarizeFriend)));
  }

  const currentFriends = await getSummaryFriends(userId, deadline);
  const authorizedIds = new Set(currentFriends.map((friend) => friend.userId));
  return conversations.filter((conversation) => authorizedIds.has(conversation.userId));
}

async function getChatHistory(userA, userB) {
  return Message.find({
    ...friendHistoryFilter,
    $or: [
      {
        senderId: userA,
        receiverId: userB,
      },
      {
        senderId: userB,
        receiverId: userA,
      },
    ],
  })
    .sort({
      createdAt: 1,
    })
    .lean();
}

function getMediaValidationError(media) {
  if (!media || typeof media !== 'object') {
    return 'Invalid media attachment.';
  }

  const {
    type,
    contentType,
    size,
    duration,
  } = media;

  if (!ALLOWED_MEDIA_TYPES[type]?.has(contentType)) {
    return 'Only JPG, PNG, WEBP, MP4, MOV, and WEBM files are supported.';
  }

  if (!Number.isInteger(size) || size <= 0) {
    return 'Could not verify the media file size.';
  }

  if (
    type === 'image' &&
    size > MAX_IMAGE_SIZE_BYTES
  ) {
    return 'Photos must be 10 MB or smaller.';
  }

  if (
    type === 'video' &&
    size > MAX_VIDEO_SIZE_BYTES
  ) {
    return 'Videos must be 25 MB or smaller.';
  }

  if (
    type === 'video' &&
    (!Number.isFinite(duration) ||
      duration < 0 ||
      duration > MAX_VIDEO_DURATION_SECONDS)
  ) {
    return 'Videos must be 60 seconds or shorter.';
  }

  return '';
}

function getMediaFileExtension(contentType) {
  return {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
  }[contentType] || 'bin';
}

async function getMediaDownloadUrl(mediaPath) {
  const storage = getSupabaseStorage();

  if (!storage || !mediaPath) {
    return '';
  }

  try {
    const {
      data,
      error,
    } = await storage.bucket.createSignedUrl(
      mediaPath,
      MEDIA_DOWNLOAD_TTL_MS / 1000
    );

    if (error || !data?.signedUrl) {
      throw error || new Error('No signed media URL returned.');
    }

    return data.signedUrl;

  } catch (error) {
    console.error(
      'Media download URL error:',
      getSafeMediaErrorCode(error)
    );

    return '';
  }
}

async function finalizePendingMediaUpload(mediaPath, messageId) {
  const finalizedAt = new Date();
  const pending = await PendingMediaUpload.findOneAndUpdate(
    { mediaPath, finalized: { $ne: true } },
    { $set: { finalized: true, finalizedAt, messageId } },
    { new: true }
  ).select('_id').lean();

  if (pending) {
    await PendingMediaUpload.deleteOne({ _id: pending._id });
  }
}

async function toMessageData(message) {
  const expired = Boolean(message.mediaDeleted);
  return {
    id: message._id?.toString() || message.id,
    senderId: message.senderId,
    receiverId: message.receiverId,
    text: message.text || '',
    mediaType: message.mediaType || '',
    mediaPath: message.mediaPath || '',
    mediaExpired: expired,
    mediaContentType: message.mediaContentType || '',
    mediaSize: message.mediaSize || 0,
    mediaDuration: message.mediaDuration || 0,
    mediaUrl: message.mediaPath && !expired && !message.mediaDeleting
      ? await getMediaDownloadUrl(message.mediaPath)
      : '',
    seen: message.seen,
    createdAt: message.createdAt,
  };
}

function getSafeMediaTraceId(value) {
  const traceId = String(value || '');
  return /^fm-[a-z0-9-]{1,40}$/.test(traceId) ? traceId : 'no-trace';
}

function getSafeMediaErrorCode(error) {
  const code = String(error?.code || 'unknown');
  return /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? code : 'unknown';
}

function getSafeMediaHttpStatus(error) {
  const status = Number(error?.status ?? error?.statusCode);
  return Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

function logMediaVerificationFailure(operation, traceId, error, fallbackReason, sizeDetails = {}) {
  console.error('Friend media: storage verification failed', {
    operation,
    traceId: getSafeMediaTraceId(traceId),
    reason: fallbackReason || (error ? 'storage_error' : 'verification_failed'),
    errorCode: error ? getSafeMediaErrorCode(error) : 'none',
    supabaseStatus: getSafeMediaHttpStatus(error),
    supabaseCode: error ? getSafeMediaErrorCode(error) : null,
    expectedSizeBytes: sizeDetails.expectedSizeBytes ?? null,
    actualSizeBytes: sizeDetails.actualSizeBytes ?? null,
  });
}

async function consumePendingMediaUpload(socket, mediaPath, traceId = '') {
  const pending =
    socket.pendingMediaUploads?.get(mediaPath);

  if (!pending) {
    logMediaVerificationFailure(
      'lookupPendingUpload',
      traceId,
      null,
      'pending_upload_missing'
    );
    return null;
  }

  if (pending.expiresAt < Date.now()) {
    socket.pendingMediaUploads.delete(mediaPath);
    logMediaVerificationFailure(
      'checkPendingUploadExpiry',
      traceId,
      null,
      'pending_upload_expired'
    );
    return null;
  }

  let storage;
  try {
    storage = getSupabaseStorage();
  } catch (error) {
    logMediaVerificationFailure(
      'getSupabaseStorage',
      traceId,
      error,
      'storage_client_error'
    );
    throw error;
  }

  if (!storage) {
    logMediaVerificationFailure(
      'getSupabaseStorage',
      traceId,
      null,
      'storage_unconfigured'
    );
    return null;
  }

  let operation = 'claimPendingUpload';
  try {
    const now = new Date();
    const storedPending = await PendingMediaUpload.findOneAndUpdate(
      {
        mediaPath,
        userId: socket.userId,
        finalized: { $ne: true },
        expiresAt: { $gt: now },
        $or: [
          { finalizing: { $ne: true } },
          { finalizingUntil: { $lte: now } },
        ],
      },
      {
        $set: {
          finalizing: true,
          finalizingUntil: new Date(
            Math.max(now.getTime(), pending.expiresAt) + PENDING_UPLOAD_FINALIZATION_LEASE_MS
          ),
        },
      },
      { new: true }
    ).lean();

    const pendingMismatch = !storedPending
      ? ['pendingRecordUnavailable']
      : [
          storedPending.chatType !== pending.chatType && 'chatType',
          storedPending.receiverId !== pending.receiverId && 'receiverId',
          storedPending.mediaType !== pending.type && 'mediaType',
          storedPending.contentType !== pending.contentType && 'contentType',
          Number(storedPending.size) !== pending.size && 'size',
          (storedPending.randomSessionId || '') !== (pending.randomSessionId || '') && 'randomSessionId',
        ].filter(Boolean);

    if (!storedPending || pendingMismatch.length > 0) {
      logMediaVerificationFailure(
        'claimAndComparePendingUpload',
        traceId,
        null,
        !storedPending ? 'pending_record_unavailable' : 'pending_record_mismatch'
      );
      if (storedPending) {
        operation = 'releasePendingUploadClaim';
        await PendingMediaUpload.updateOne(
          { _id: storedPending._id, finalized: { $ne: true } },
          { $set: { finalizing: false }, $unset: { finalizingUntil: 1 } }
        );
      }
      return null;
    }

    operation = 'storage.bucket.info';
    const {
      data: metadata,
      error,
    } = await storage.bucket.info(mediaPath);

    const expectedSizeBytes = Number(storedPending.size);
    const actualSizeBytes = Number(metadata?.size);
    const metadataMismatch = !metadata
      ? ['metadataUnavailable']
      : [
          metadata.contentType !== storedPending.contentType && 'contentType',
          !Number.isFinite(actualSizeBytes) && 'sizeUnavailable',
          Number.isFinite(actualSizeBytes) && actualSizeBytes !== expectedSizeBytes && 'size',
        ].filter(Boolean);

    if (error || !metadata || metadataMismatch.length > 0) {
      logMediaVerificationFailure(
        'storage.bucket.info',
        traceId,
        error,
        error ? 'storage_metadata_error' : 'storage_metadata_mismatch',
        {
          expectedSizeBytes: Number.isFinite(expectedSizeBytes) ? expectedSizeBytes : null,
          actualSizeBytes: Number.isFinite(actualSizeBytes) ? actualSizeBytes : null,
        }
      );
      operation = 'releasePendingUploadClaim';
      await PendingMediaUpload.updateOne(
        { _id: storedPending._id, finalized: { $ne: true } },
        { $set: { finalizing: false }, $unset: { finalizingUntil: 1 } }
      );
      return null;
    }

    socket.pendingMediaUploads.delete(mediaPath);
    if (pending.chatType === 'friend') {
      console.log('Friend media: storage object verified', {
        traceId: getSafeMediaTraceId(traceId || pending.mediaTraceId),
        sizeBytes: Number(pending.size),
        contentType: pending.contentType,
      });
    }
    return pending;

  } catch (error) {
    logMediaVerificationFailure(
      operation,
      traceId,
      error,
      'verification_error'
    );

    await PendingMediaUpload.updateOne(
      { mediaPath, userId: socket.userId, finalized: { $ne: true } },
      { $set: { finalizing: false }, $unset: { finalizingUntil: 1 } }
    ).catch((releaseError) => {
      logMediaVerificationFailure(
        'releasePendingUploadClaim',
        traceId,
        releaseError,
        'pending_claim_release_error'
      );
    });

    return null;
  }
}

async function sendFriendMessageNotification(
  receiver,
  sender,
  text
) {
  const firebaseMessaging =
    getFirebaseMessaging();

  if (
    !firebaseMessaging ||
    !receiver?.pushToken ||
    receiver.userId === sender?.userId
  ) {
    return;
  }

  try {
    await firebaseMessaging.send({
      token: receiver.pushToken,

      notification: {
        title:
          `New message from ${sender.name}`,
        body: text,
      },

      data: {
        type: 'friend-message',
        senderId: String(sender.userId),
        senderName: String(sender.name),
        senderAge: String(sender.age),
        senderGender: String(sender.gender),
      },

      android: {
        priority: 'high',

        notification: {
          channelId: 'friend-messages',
          sound: 'default',
        },
      },
    });

  } catch (error) {
    console.error(
      'Friend message notification error:',
      error?.code || 'unknown error'
    );

    if (
      error?.code ===
        'messaging/registration-token-not-registered' ||
      error?.code ===
        'messaging/invalid-registration-token'
    ) {
      await User.updateOne(
        {
          userId: receiver.userId,
        },
        {
          $set: {
            pushToken: '',
          },
        }
      );
    }
  }
}

async function areCurrentFriends(userA, userB) {
  if (
    !userA ||
    !userB ||
    userA === userB
  ) {
    return false;
  }

  const users = await User.find({
    userId: {
      $in: [userA, userB],
    },
  })
    .select('userId friends')
    .lean();

  const first = users.find(
    (user) => user.userId === userA
  );

  const second = users.find(
    (user) => user.userId === userB
  );

  return Boolean(
    first?.friends?.includes(userB) &&
    second?.friends?.includes(userA)
  );
}

// =========================
// FIND ELIGIBLE PARTNER
// =========================

function acceptsGender(
  genderFilter,
  gender
) {
  return (
    genderFilter === 'Random' ||
    genderFilter === gender
  );
}

function genderMatchKey(userData) {
  return userData.genderMatchId && JSON.stringify([userData.userId, userData.genderMatchId]);
}

function resetGenderMatch(socket, userData) {
  const id = userData.genderMatchId;
  userData.genderFilter = 'Random';
  delete userData.genderMatchId;
  if (id) socket.emit('gender-match-consumed', id);
}

async function applyGenderMatch(socket, userData) {
  if (secureWallet) return;
  const key = genderMatchKey(userData);
  if (!key) return;
  const purchase = await GenderMatch.getPurchase(key, userData.genderFilter);
  if (purchase.consumed) {
    resetGenderMatch(socket, userData);
  } else {
    userData.genderFilter = purchase.gender;
  }
}

function walletMatchProfile(userData) {
  const { userId, name, age, gender } = userData;
  return { userId, name, age, gender };
}

function notifyNewFriendRequest(toUserId, fromUserId, requestId, sender) {
  const receiverSocketId = onlineUsers[toUserId];
  if (receiverSocketId) {
    io.to(receiverSocketId).emit('new-friend-request', {
      requestId, fromUserId, toUserId,
      name: sender.name, age: sender.age, gender: sender.gender,
    });
  }
}

function notifyWalletChanged(uid) {
  for (const socket of io.sockets.sockets.values()) {
    if (socket.userId === uid) socket.emit('wallet:changed');
  }
}

async function verifyWalletSocket(socket) {
  const token = socket.handshake.auth?.token;
  if (typeof token !== 'string' || !socket.userId) return false;
  try {
    const identity = await getFirebaseAuth().verifyIdToken(token, true);
    return identity.uid === socket.userId && socket.connected;
  } catch {
    return false;
  }
}

async function deliverWalletFriendNotices(socket) {
  if (!secureWallet || !socket?.connected || !socket.userId || socket.walletNoticeFlush) return;
  socket.walletNoticeFlush = true;
  try {
    const notices = await secureWallet.friendRequests.pendingNotices(socket.userId);
    if (!notices.length || !await verifyWalletSocket(socket)) return;
    await Promise.all(notices.map((request) => new Promise((resolve) => {
      if (!socket.connected) return resolve();
      socket.timeout(5000).emit('new-friend-request', {
        requestId: request._id.toString(), fromUserId: request.fromUserId, toUserId: request.toUserId,
        ...request.walletNotice.sender,
      }, (error, acknowledged) => {
        if (error || acknowledged !== true) return resolve();
        secureWallet.friendRequests.acknowledgeNotice(socket.userId, request._id)
          .catch((cause) => console.error('Wallet friend notice acknowledgment failed:', cause.name))
          .finally(resolve);
      });
    })));
  } catch (error) {
    console.error('Wallet friend notice delivery failed:', error.name);
  } finally {
    socket.walletNoticeFlush = false;
  }
}

const walletFriendRequestMessages = {
  unauthorized: 'User verification failed.',
  invalid_recipient: 'Invalid user information.',
  invalid_operation: 'This request requires the wallet-enabled app.',
  recipient_unavailable: 'User not found.',
  recipient_blocked: 'You cannot add this user.',
  already_friends: 'You are already friends.',
  request_already_sent: 'Friend request already sent.',
  incoming_request_pending: 'This user already sent you a friend request.',
  insufficient_coins: 'You need 1 available wallet coin to send a friend request.',
  wallet_unavailable: 'Your wallet is unavailable.',
  operation_conflict: 'This request could not be retried.',
  paid_features_paused: PAID_FEATURES_PAUSED.message,
};

function deliverWalletMatch(socket, match, enterChat) {
  const partner = match.members.find((member) => member.uid !== socket.userId);
  const old = io.sockets.sockets.get(onlineUsers[socket.userId]);
  if (old && old.connectionOrder < socket.connectionOrder && pairSessionIds[old.id] === match._id) {
    interruptChat(old);
  }
  socket.walletMatchId = match._id;
  const partnerSocket = [...io.sockets.sockets.values()].find((candidate) =>
    candidate.connected && !candidate.isSearching &&
    candidate.userId === partner.uid && candidate.walletMatchId === match._id &&
    (!pairs[candidate.id] || pairs[candidate.id] === socket.id));
  const connected = Boolean(partnerSocket && (!pairs[socket.id] || pairs[socket.id] === partnerSocket.id));
  if (connected) {
    finishInterruption(match._id, true);
    pairs[socket.id] = partnerSocket.id;
    pairs[partnerSocket.id] = socket.id;
    pairSessionIds[socket.id] = match._id;
    pairSessionIds[partnerSocket.id] = match._id;
    partnerSocket.emit('wallet:partner-restored', {
      matchId: match._id,
      online: socket.isAppActive !== false,
      partner: match.members.find((member) => member.uid === socket.userId).profile,
    });
  } else if (interruptedChats.has(match._id)) {
    interruptedChats.get(match._id).members.set(socket.userId, socket.id);
    socket.interruptedChatId = match._id;
  }
  if (enterChat) {
    socket.emit('matched', partner.profile, { kind: 'human', walletMatchId: match._id, waitingForPartner: !connected });
  }
  return { connected, online: connected && partnerSocket.isAppActive !== false, partner: partner.profile };
}

function waitForWalletMatchReadiness(socket) {
  return new Promise((resolve) => {
    socket.timeout(5000).emit('wallet:match-ready', {}, (error, ready) => {
      resolve(!error && ready === true);
    });
  });
}

function queueStranger(socket, userData) {
  const queue = userData.gender === 'Male' ? maleQueue
    : userData.gender === 'Female' ? femaleQueue
    : randomQueue;
  queue.push({ socketId: socket.id, userData, attempt: socket.searchAttempt });
}

function isQueuedSearchCurrent(candidate) {
  return isSocketSearching(candidate.socketId) &&
    io.sockets.sockets.get(candidate.socketId).searchAttempt === candidate.attempt;
}

function areGenderPreferencesCompatible(
  currentUserData,
  candidateUserData
) {
  return (
    acceptsGender(
      currentUserData?.genderFilter,
      candidateUserData?.gender
    ) &&
    acceptsGender(
      candidateUserData?.genderFilter,
      currentUserData?.gender
    )
  );
}

async function findEligiblePartner(
  queue,
  currentUserData,
  currentSocketId
) {
  const queuedUserCount =
    queue.length;

  for (
    let index = 0;
    index < queuedUserCount;
    index += 1
  ) {
    const candidate = queue.shift();

    if (
      !candidate ||
      candidate.socketId === currentSocketId ||
      !isQueuedSearchCurrent(candidate)
    ) {
      continue;
    }

    const candidateUserId =
      candidate.userData?.userId;

    if (!candidateUserId) {
      continue;
    }

    if (secureWallet && (currentUserData.purchaseId || candidate.userData.purchaseId) &&
        (!currentUserData.walletSearchId || !candidate.userData.walletSearchId)) {
      queue.push(candidate);
      continue;
    }

    if (candidateUserId === currentUserData.userId) {
      queue.push(candidate);
      continue;
    }

    const blocked =
      await isBlockedBetween(
        currentUserData?.userId,
        candidateUserId
      );

    if (blocked) {

      if (isQueuedSearchCurrent(candidate)) {
        queue.push(candidate);
      }

      continue;
    }

    // The database lookup above yields to the event loop. The candidate may
    // have cancelled, disconnected, or matched while it was in progress.
    if (!isQueuedSearchCurrent(candidate)) {
      continue;
    }

    try {
      const candidateSocket = io.sockets.sockets.get(candidate.socketId);
      if (secureWallet && candidate.userData.purchaseId) {
        const { purchaseId, walletSearchId } = candidate.userData;
        try {
          await secureWallet.genderMatch.prepareSearch(candidateUserId, purchaseId, walletSearchId);
        } catch (error) {
          if (error.code !== 'completed_purchase' && error.code !== 'invalid_purchase') throw error;
          const recovered = await secureWallet.genderMatch.findBySearch(candidateUserId, walletSearchId);
          if (isQueuedSearchCurrent(candidate)) {
            candidateSocket.isSearching = false;
            if (recovered && !await isBlockedBetween(
              candidateUserId, recovered.members.find((member) => member.uid !== candidateUserId).uid
            ) && candidateSocket.connected && candidateSocket.searchAttempt === candidate.attempt) {
              deliverWalletMatch(candidateSocket, recovered, true);
            } else {
              candidateSocket.emit('wallet:search-error', error.code);
            }
          }
          continue;
        }
      } else {
        await applyGenderMatch(candidateSocket, candidate.userData);
      }
    } catch (error) {
      if (isQueuedSearchCurrent(candidate)) queue.push(candidate);
      throw error;
    }
    if (!isQueuedSearchCurrent(candidate)) continue;
    if (
      !areGenderPreferencesCompatible(
        currentUserData,
        candidate.userData
      )
    ) {
      queue.push(candidate);
      continue;
    }

    return candidate;
  }

  return null;
}

// =========================
// SOCKET CONNECTION
// =========================

io.on(
  'connection',
  (socket) => {
    socket.isAppActive = true;
    socket.activeFriendChatWith = '';
    socket.pendingMediaUploads = new Map();
    socket.connectionOrder =
      connectionSequence += 1;

    const walletAction = (handler) => async (payload, acknowledge) => {
      if (typeof acknowledge !== 'function') return;
      if (!secureWallet || !socket.userId) return acknowledge({ error: 'wallet_unavailable' });
      if (payload?.walletUid !== undefined && payload.walletUid !== socket.userId) {
        return acknowledge({ error: 'wallet_context_changed' });
      }
      if (!await verifyWalletSocket(socket)) return acknowledge({ error: 'unauthorized' });
      try {
        acknowledge(await handler(payload ?? {}));
      } catch (error) {
        acknowledge({ error: error.status ? error.code : 'wallet_unavailable' });
      }
    };

    socket.on('wallet:snapshot', walletAction(() =>
      secureWallet.getSnapshot(socket.userId, { initialize: !paidFeaturePolicy.paused })
    ));

    socket.on('wallet:gender-match', walletAction(async ({ gender, requestId }) => {
      if (paidFeaturePolicy.paused) {
        if (gender !== undefined) return PAID_FEATURES_PAUSED;
        const { wallet, purchase } = await secureWallet.getSnapshot(socket.userId, { initialize: false });
        return { purchase, balance: wallet.balance, walletVersion: wallet.version };
      }
      const wallet = await secureWallet.initializeWallet(socket.userId);
      const purchase = gender === undefined
        ? await secureWallet.genderMatch.getPurchaseToResume(socket.userId)
        : await secureWallet.genderMatch.reserve(socket.userId, gender, requestId);
      const snapshot = gender === undefined ? wallet : await secureWallet.getWallet(socket.userId);
      if (gender !== undefined) notifyWalletChanged(socket.userId);
      return { purchase, balance: snapshot.balance, walletVersion: snapshot.version };
    }));

    socket.on('wallet:release-gender-match', walletAction(async ({ purchaseId }) => {
      await secureWallet.genderMatch.release(socket.userId, purchaseId);
      notifyWalletChanged(socket.userId);
      return { released: true };
    }));

    socket.on('wallet:reward-start', walletAction(async ({ placement, gateId, requestedUnit }) => {
      if (paidFeaturePolicy.paused) return PAID_FEATURES_PAUSED;
      await secureWallet.initializeWallet(socket.userId);
      return secureWallet.rewards.start(socket.userId, placement, gateId, requestedUnit);
    }));

    socket.on('wallet:reward-status', walletAction(async ({ placement, gateId, attemptId }) => {
      const result = await secureWallet.rewards.status(socket.userId, placement, gateId, attemptId);
      return { ...result, wallet: await secureWallet.getWallet(socket.userId) };
    }));

    socket.on('chat:resume', async (payload, reply) => {
      if (typeof reply !== 'function') return;
      const sessionId = payload?.sessionId;
      const left = () => reply({ left: true });
      if (!socket.userId || typeof sessionId !== 'string' || socket.isSearching) return left();
      if (pairs[socket.id]) {
        const peer = io.sockets.sockets.get(pairs[socket.id]);
        if (!peer || pairSessionIds[socket.id] !== sessionId) return left();
        return reply({ connected: true, online: peer.isAppActive !== false });
      }
      // A replacement socket can arrive before the old transport times out.
      const old = io.sockets.sockets.get(onlineUsers[socket.userId]);
      if (old && old.connectionOrder < socket.connectionOrder && pairSessionIds[old.id] === sessionId) {
        interruptChat(old);
      }
      const chat = interruptedChats.get(sessionId);
      if (!chat || chat.wallet || !chat.members.has(socket.userId)) return left();
      const peerUid = [...chat.members.keys()].find(uid => uid !== socket.userId);
      try {
        if (!peerUid || await isBlockedBetween(socket.userId, peerUid)) {
          finishInterruption(sessionId, false);
          return left();
        }
      } catch { return reply({ error: 'unavailable' }); }
      if (pairSessionIds[socket.id] === sessionId && pairs[socket.id]) {
        const peer = io.sockets.sockets.get(pairs[socket.id]);
        return reply({ connected: Boolean(peer), online: peer?.isAppActive !== false });
      }
      if (!socket.connected || socket.isSearching || interruptedChats.get(sessionId) !== chat ||
          pairs[socket.id] || (socket.interruptedChatId && socket.interruptedChatId !== sessionId)) return left();
      const current = io.sockets.sockets.get(chat.members.get(socket.userId));
      if (current && current.connectionOrder > socket.connectionOrder) return left();
      chat.members.set(socket.userId, socket.id);
      socket.interruptedChatId = sessionId;
      const peer = io.sockets.sockets.get(chat.members.get(peerUid));
      if (!peer?.connected || peer.interruptedChatId !== sessionId) return reply({ connected: false });
      if (peer.isSearching || pairs[peer.id]) return left();
      finishInterruption(sessionId, true);
      pairs[socket.id] = peer.id;
      pairs[peer.id] = socket.id;
      pairSessionIds[socket.id] = pairSessionIds[peer.id] = sessionId;
      peer.emit('chat:restored', { sessionId, online: socket.isAppActive !== false });
      reply({ connected: true, online: peer.isAppActive !== false });
    });

    socket.on('wallet:match-entered', walletAction(async ({ matchId }) => {
      const attempt = {};
      socket.walletEntryAttempt = attempt;
      const match = await secureWallet.genderMatch.enter(socket.userId, matchId);
      const partner = match?.members.find((member) => member.uid !== socket.userId);
      if (!partner || await isBlockedBetween(socket.userId, partner.uid)) return { error: 'match_unavailable' };
      if (!socket.connected || socket.walletEntryAttempt !== attempt || socket.isSearching ||
          (socket.interruptedChatId && socket.interruptedChatId !== matchId) ||
          (pairs[socket.id] && pairSessionIds[socket.id] !== matchId)) {
        return { error: 'match_unavailable' };
      }
      socket.walletMatchEntered = true;
      return deliverWalletMatch(socket, match, false);
    }));


    // ==================================================
    // REGISTER USER
    // ==================================================

    socket.on(
      'register-user',
      async (userData) => {
        try {
          if (!userData || !socket.userId) {
            return;
          }

          const userId = socket.userId;

          const currentSocketId =
            onlineUsers[userId];

          const currentSocket =
            currentSocketId &&
            currentSocketId !== socket.id
              ? io.sockets.sockets.get(currentSocketId)
              : null;

          // An older connection can finish an in-flight registration after a
          // reconnection has already become the user's active socket.
          if (
            currentSocket &&
            currentSocket.connectionOrder > socket.connectionOrder
          ) {
            return;
          }

          // If this user already has
          // another socket, remove old one.
          const oldSocketId =
            onlineUsers[
              userId
            ];

          if (
            oldSocketId &&
            oldSocketId !== socket.id
          ) {
            removeFromAllQueues(
              oldSocketId
            );

            if (currentSocket) interruptChat(currentSocket);
          }

          onlineUsers[
            userId
          ] = socket.id;

          emitPresence(userId);

          await User.findOneAndUpdate(
            {
              userId:
                userId,
            },
            {
              $set: {
                userId:
                  userId,

                name:
                  userData.name,

                age:
                  Number(
                    userData.age
                  ),

                gender:
                  userData.gender,
              },
            },
            {
              upsert: true,
              new: true,
            }
          );


          socket.emit(
            'user-registered',
            {
              userId: userId,
            }
          );
          if (secureWallet) void deliverWalletFriendNotices(socket);

        } catch (error) {
          console.error(
            'User Registration Error:',
            error?.name || 'Error'
          );
        }
      }
    );

    // ==================================================
    // REGISTER PUSH TOKEN
    // ==================================================

    socket.on(
      'register-push-token',
      async ({
        userId,
        pushToken,
      }) => {
        try {
          if (
            !userId ||
            !pushToken ||
            socket.userId !== userId
          ) {
            socket.emit(
              'push-token-result',
              {
                success: false,
                message: 'Push token registration failed.',
              }
            );

            return;
          }

          await User.updateOne(
            {
              userId,
            },
            {
              $set: {
                pushToken,
              },
            }
          );

          socket.emit(
            'push-token-result',
            {
              success: true,
            }
          );

        } catch (error) {
          console.error(
            'Push Token Registration Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'push-token-result',
            {
              success: false,
              message: 'Push token registration failed.',
            }
          );
        }
      }
    );

    // ==================================================
    // APP ACTIVITY
    // ==================================================

    socket.on(
      'set-app-activity',
      ({
        active,
      }) => {
        if (
          socket.userId &&
          onlineUsers[socket.userId] === socket.id
        ) {
          socket.isAppActive =
            Boolean(active);

          emitPresence(socket.userId);
        }
      }
    );

    // ==================================================
    // ACTIVE FRIEND CHAT
    // ==================================================

    socket.on(
      'set-active-friend-chat',
      ({
        friendId,
      }) => {
        socket.activeFriendChatWith =
          typeof friendId === 'string'
            ? friendId
            : '';
      }
    );

    // ==================================================
    // GET ONLINE STATUS
    // ==================================================

    socket.on(
      'get-user-status',
      ({
        userId,
      }) => {
        socket.emit(
          'user-status',
          {
            userId,
            online:
              isUserOnline(userId),
          }
        );
      }
    );

    // ==================================================
    // FIND STRANGER
    // ==================================================

    socket.on(
      'find-stranger',
      async (userData) => {
        let attempt;
        let finishSearch;
        try {
          if (!socket.userId || !userData) {
            socket.emit('searching');
            return;
          }
          userData = { ...userData, userId: socket.userId };


          // React effects can emit this event more than once. One socket may
          // have only one in-flight search.
          if (socket.isSearching) {
            return;
          }

          if (
            !userData ||
            !userData.userId
          ) {
            socket.emit(
              'searching'
            );

            return;
          }

          socket.isSearching = true;
          socket.walletEntryAttempt = undefined;
          attempt = {};
          socket.searchAttempt = attempt;

          // Reserve one matching turn so concurrent searches see each other's queues.
          const previousSearch = lastMatchSearch;
          lastMatchSearch = new Promise((resolve) => { finishSearch = resolve; });
          await previousSearch;
          if (!socket.connected || !socket.isSearching || socket.searchAttempt !== attempt) return;

          if (paidFeaturePolicy.enforced) {
            if (legacyPaidSearch(userData)) {
              socket.isSearching = false;
              socket.emit('wallet:search-error', UPGRADE_REQUIRED.error, UPGRADE_REQUIRED.message);
              return;
            }
            if (!secureWallet) {
              socket.isSearching = false;
              socket.emit('wallet:search-error', 'wallet_unavailable');
              return;
            }
            if (!await verifyWalletSocket(socket)) {
              if (socket.searchAttempt === attempt) {
                socket.isSearching = false;
                socket.emit('wallet:search-error', 'unauthorized');
              }
              return;
            }
            const { walletSearchId, genderMatchId } = userData;
            const profile = await User.findOne({ userId: socket.userId }).select('userId name age gender').lean();
            if (!profile || !socket.connected || !socket.isSearching || socket.searchAttempt !== attempt) {
              if (socket.searchAttempt === attempt) {
                socket.isSearching = false;
                if (!profile) socket.emit('wallet:search-error', 'profile_required');
              }
              return;
            }
            const recovered = await secureWallet.genderMatch.findBySearch(socket.userId, walletSearchId);
            if (recovered && (recovered.members.find((member) => member.uid === socket.userId).purchaseId ?? null) !==
                (genderMatchId ?? null)) {
              socket.isSearching = false;
              socket.emit('wallet:search-error', 'invalid_purchase');
              return;
            }
            if (recovered) {
              const blocked = await isBlockedBetween(
                socket.userId, recovered.members.find((member) => member.uid !== socket.userId).uid
              );
              if (!socket.connected || !socket.isSearching || socket.searchAttempt !== attempt) return;
              socket.isSearching = false;
              if (blocked) {
                await secureWallet.genderMatch.close(socket.userId, recovered._id);
                for (const member of recovered.members) notifyWalletChanged(member.uid);
                socket.emit('wallet:search-error', 'match_unavailable');
              } else {
                deliverWalletMatch(socket, recovered, true);
              }
              return;
            }
            if (paidFeaturePolicy.paused && genderMatchId != null) {
              socket.isSearching = false;
              socket.emit('wallet:search-error', PAID_FEATURES_PAUSED.error, PAID_FEATURES_PAUSED.message);
              return;
            }
            const search = walletSearchId == null && genderMatchId == null
              ? { genderFilter: 'Random' }
              : await secureWallet.genderMatch.prepareSearch(socket.userId, genderMatchId, walletSearchId);
            userData = { ...walletMatchProfile(profile), genderFilter: search.genderFilter,
              walletSearchId: search.searchId, purchaseId: search.purchaseId };
          } else {
            const paidFilter = userData.genderFilter === 'Male' || userData.genderFilter === 'Female';
            if (!paidFilter) userData.genderFilter = 'Random';
            if (!paidFilter || typeof userData.genderMatchId !== 'string' || userData.genderMatchId.length > 100) {
              delete userData.genderMatchId;
            }
            await applyGenderMatch(socket, userData);
          }
          if (!socket.connected || !socket.isSearching || socket.searchAttempt !== attempt) return;

          // Remove this user from
          // every queue first.
          removeFromAllQueues(
            socket.id
          );

          // IMPORTANT:
          // We no longer automatically
          // search again for the old partner.
          finishInterruption(socket.interruptedChatId, false);
          const previousSession = pairSessionIds[socket.id];
          const previousPeer = removeFromPair(socket.id);
          if (previousPeer) io.to(previousPeer).emit('disconnected', { sessionId: previousSession });
          socket.walletMatchId = undefined;
          socket.walletMatchEntered = false;

          let partner = null;

          // =========================
          // RANDOM MATCH
          // =========================

          if (
            userData.genderFilter ===
            'Random'
          ) {
            partner =
              await findEligiblePartner(
                randomQueue,
                userData,
                socket.id
              );

            if (!partner) {
              partner =
                await findEligiblePartner(
                  maleQueue,
                  userData,
                  socket.id
                );
            }

            if (!partner) {
              partner =
                await findEligiblePartner(
                  femaleQueue,
                  userData,
                  socket.id
                );
            }
          }

          // =========================
          // FEMALE MATCH
          // =========================

          else if (
            userData.genderFilter ===
            'Female'
          ) {
            partner =
              await findEligiblePartner(
                femaleQueue,
                userData,
                socket.id
              );
          }

          // =========================
          // MALE MATCH
          // =========================

          else if (
            userData.genderFilter ===
            'Male'
          ) {
            partner =
              await findEligiblePartner(
                maleQueue,
                userData,
                socket.id
              );
          }

          // =========================
          // MATCH FOUND
          // =========================

          if (!isSocketSearching(socket.id) || socket.searchAttempt !== attempt) {
            if (partner && isQueuedSearchCurrent(partner)) {
              queueStranger(io.sockets.sockets.get(partner.socketId), partner.userData);
            }
            return;
          }

          if (partner && isQueuedSearchCurrent(partner)) {
            const partnerSocket =
              io.sockets.sockets.get(
                partner.socketId
              );

            const randomSessionId = randomUUID();
            if (secureWallet && (userData.purchaseId || partner.userData.purchaseId)) {
              const isLive = () => isSocketSearching(socket.id) && socket.searchAttempt === attempt &&
                isQueuedSearchCurrent(partner);
              const requeue = () => {
                if (isSocketSearching(socket.id) && socket.searchAttempt === attempt) queueStranger(socket, userData);
                if (isQueuedSearchCurrent(partner)) queueStranger(partnerSocket, partner.userData);
              };
              const readiness = await Promise.all([waitForWalletMatchReadiness(socket), waitForWalletMatchReadiness(partnerSocket)]);
              if (!readiness.every(Boolean) || !isLive()) {
                requeue();
                return;
              }
              const [currentVerified, partnerVerified] = await Promise.all([
                verifyWalletSocket(socket), verifyWalletSocket(partnerSocket),
              ]);
              if (!currentVerified && socket.searchAttempt === attempt) {
                socket.isSearching = false;
                socket.emit('wallet:search-error', 'unauthorized');
              }
              if (!partnerVerified && partnerSocket.searchAttempt === partner.attempt) {
                partnerSocket.isSearching = false;
                partnerSocket.emit('wallet:search-error', 'unauthorized');
              }
              if (!isLive() || await isBlockedBetween(socket.userId, partnerSocket.userId)) {
                requeue();
                return;
              }
              const participant = (data) => ({
                uid: data.userId, searchId: data.walletSearchId,
                purchaseId: data.purchaseId, profile: walletMatchProfile(data),
              });
              let match;
              try {
                match = await secureWallet.genderMatch.fulfill(
                  randomSessionId, [participant(userData), participant(partner.userData)], isLive
                );
              } catch (error) {
                if (error.code === 'match_cancelled') {
                  requeue();
                  return;
                }
                if (isQueuedSearchCurrent(partner)) queueStranger(partnerSocket, partner.userData);
                throw error;
              }
              for (const member of match.members) {
                if (member.purchaseId) notifyWalletChanged(member.uid);
              }
              const currentReady = isSocketSearching(socket.id) && socket.searchAttempt === attempt;
              const partnerReady = isQueuedSearchCurrent(partner);
              if (currentReady) {
                socket.isSearching = false;
                socket.walletMatchId = match._id;
                socket.walletMatchEntered = false;
              }
              if (partnerReady) {
                partnerSocket.isSearching = false;
                partnerSocket.walletMatchId = match._id;
                partnerSocket.walletMatchEntered = false;
              }
              if (currentReady) deliverWalletMatch(socket, match, true);
              if (partnerReady) deliverWalletMatch(partnerSocket, match, true);
              return;
            }

            const purchaseKeys = [genderMatchKey(userData), genderMatchKey(partner.userData)].filter(Boolean);
            let fulfilled;
            try {
              fulfilled = secureWallet ? true : await GenderMatch.fulfillPurchases(randomSessionId, purchaseKeys);
            } catch (error) {
              if (isQueuedSearchCurrent(partner)) queueStranger(partnerSocket, partner.userData);
              throw error;
            }
            if (!fulfilled) {
              if (isQueuedSearchCurrent(partner)) queueStranger(partnerSocket, partner.userData);
              if (isSocketSearching(socket.id) && socket.searchAttempt === attempt) {
                await applyGenderMatch(socket, userData);
                if (isSocketSearching(socket.id) && socket.searchAttempt === attempt) {
                  queueStranger(socket, userData);
                  socket.emit('searching');
                }
              }
              return;
            }

            if (!isSocketSearching(socket.id) || socket.searchAttempt !== attempt || !isQueuedSearchCurrent(partner)) {
              // No match was delivered. Preserve both purchases if a socket
              // left during the write.
              if (purchaseKeys.length) await GenderMatch.releaseFulfillment(randomSessionId);
              if (isSocketSearching(socket.id) && socket.searchAttempt === attempt) {
                queueStranger(socket, userData);
                socket.emit('searching');
              }
              if (isQueuedSearchCurrent(partner)) queueStranger(partnerSocket, partner.userData);
              return;
            }

            socket.isSearching = false;
            partnerSocket.isSearching = false;
            pairs[socket.id] = partner.socketId;
            pairSessionIds[socket.id] = randomSessionId;
            pairSessionIds[partner.socketId] = randomSessionId;

            pairs[
              partner.socketId
            ] =
              socket.id;

            resetGenderMatch(socket, userData);
            resetGenderMatch(partnerSocket, partner.userData);

            io.to(
              socket.id
            ).emit(
              'matched',
              partner.userData,
              { kind: 'human', randomSessionId }
            );

            io.to(
              partner.socketId
            ).emit(
              'matched',
              userData,
              { kind: 'human', randomSessionId }
            );


            return;
          }

          // =========================
          // NO MATCH
          // =========================

          queueStranger(socket, userData);

          socket.emit(
            'searching'
          );

        } catch (error) {
          if (socket.searchAttempt === attempt) socket.isSearching = false;
          if (secureWallet && socket.searchAttempt === attempt) {
            socket.emit('wallet:search-error', error.status ? error.code : 'wallet_unavailable');
          }

          console.error(
            'Find Stranger Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'searching'
          );
        } finally {
          finishSearch?.();
        }
      }
    );

    // ==================================================
    // STRANGER MESSAGE
    // ==================================================

    socket.on(
      'request-media-upload',
      async ({
        chatType,
        receiverId,
        media,
        mediaTraceId,
      }, callback) => {
        const respond =
          typeof callback === 'function'
            ? callback
            : () => {};

        const traceId = chatType === 'friend'
          ? getSafeMediaTraceId(mediaTraceId)
          : '';
        let stage = 'authorization';

        try {
          if (!socket.userId || !receiverId) {
            if (chatType === 'friend') {
              console.log('Friend media: upload authorization rejected', {
                traceId,
                reason: 'missing_identity',
              });
            }
            respond({
              success: false,
              message: 'This chat is no longer available.',
              ...(traceId ? { mediaTraceId: traceId } : {}),
              ...(traceId ? { reason: 'missing_identity' } : {}),
            });
            return;
          }

          const validationError =
            getMediaValidationError(media);

          if (validationError) {
            if (chatType === 'friend') {
              console.log('Friend media: upload authorization rejected', {
                traceId,
                reason: 'invalid_media',
              });
            }
            respond({
              success: false,
              message: validationError,
              ...(traceId ? { mediaTraceId: traceId } : {}),
              ...(traceId ? { reason: 'invalid_media' } : {}),
            });
            return;
          }

          let randomPartnerSocketId = '';
          if (chatType === 'friend') {
            const friends =
              await areCurrentFriends(
                socket.userId,
                receiverId
              );

            const blocked =
              await isBlockedBetween(
                socket.userId,
                receiverId
              );

            if (!friends || blocked) {
              console.log('Friend media: upload authorization rejected', {
                traceId,
                reason: 'friendship_or_block_check_failed',
              });
              respond({
                success: false,
                message:
                  'You can only share media with current friends.',
                mediaTraceId: traceId,
                reason: 'friendship_or_block_check_failed',
              });
              return;
            }
          } else if (chatType === 'random') {
            randomPartnerSocketId = pairs[socket.id];
            const partnerSocket = io.sockets.sockets.get(randomPartnerSocketId);

            if (
              !partnerSocket ||
              partnerSocket.userId !== receiverId ||
              !pairSessionIds[socket.id]
            ) {
              respond({
                success: false,
                message: 'Your chat partner is no longer available.',
              });
              return;
            }
          } else {
            if (chatType === 'friend') {
              console.log('Friend media: upload authorization rejected', {
                traceId,
                reason: 'invalid_chat_type',
              });
            }
            respond({
              success: false,
              message: 'Invalid chat type.',
              ...(traceId ? { mediaTraceId: traceId } : {}),
              ...(traceId ? { reason: 'invalid_chat_type' } : {}),
            });
            return;
          }

          const randomSessionId = chatType === 'random'
            ? pairSessionIds[socket.id]
            : '';

          stage = 'storage_client';
          const storage = getSupabaseStorage();

          if (!storage) {
            if (chatType === 'friend') {
              console.log('Friend media: upload authorization rejected', {
                traceId,
                reason: 'storage_unconfigured',
              });
            }
            respond({
              success: false,
              message:
                'Media storage is not configured on the server.',
              ...(traceId ? { mediaTraceId: traceId } : {}),
              ...(traceId ? { reason: 'storage_unconfigured' } : {}),
            });
            return;
          }

          const mediaPath = [
            'chat-media',
            encodeURIComponent(socket.userId),
            `${Date.now()}-${randomUUID()}.${
              getMediaFileExtension(media.contentType)
            }`,
          ].join('/');

          const createdAt = new Date();
          const expiresAt = new Date(createdAt.getTime() + MEDIA_UPLOAD_TTL_MS);
          stage = 'pending_create';
          await PendingMediaUpload.create({
            mediaPath,
            userId: socket.userId,
            chatType,
            receiverId,
            mediaType: media.type,
            contentType: media.contentType,
            size: media.size,
            duration: media.duration || 0,
            randomSessionId: randomSessionId || '',
            createdAt,
            expiresAt,
          });
          if (chatType === 'friend') {
            console.log('Friend media: pending upload created', {
              traceId,
              mediaType: media.type,
              sizeBytes: media.size,
            });
          }

          stage = 'signed_upload_url';
          const {
            data: upload,
            error: uploadError,
          } = await storage.bucket.createSignedUploadUrl(
            mediaPath
          );

          if (uploadError || !upload?.signedUrl) {
            throw (
              uploadError ||
              new Error('No signed media upload URL returned.')
            );
          }
          if (chatType === 'friend') {
            console.log('Friend media: signed upload capability created', {
              traceId,
            });
          }

          if (
            chatType === 'random' &&
            (pairs[socket.id] !== randomPartnerSocketId ||
              pairSessionIds[socket.id] !== randomSessionId)
          ) {
            respond({
              success: false,
              message: 'Your chat partner is no longer available.',
            });
            return;
          }

          socket.pendingMediaUploads.set(
            mediaPath,
            {
              chatType,
              receiverId,
              type: media.type,
              contentType: media.contentType,
              size: media.size,
              duration: media.duration || 0,
              randomSessionId: randomSessionId || '',
              expiresAt: expiresAt.getTime(),
              ...(traceId ? { mediaTraceId: traceId } : {}),
            }
          );

          respond({
            success: true,
            mediaPath,
            uploadUrl: upload.signedUrl,
            ...(traceId ? { mediaTraceId: traceId } : {}),
            ...(traceId ? { reason: 'accepted' } : {}),
          });

          if (chatType === 'friend') {
            console.log('Friend media: upload authorization accepted', {
              traceId,
              mediaType: media.type,
              sizeBytes: media.size,
            });
          }

        } catch (error) {
          if (chatType === 'friend') {
            console.error('Friend media: upload preparation failed', {
              traceId,
              stage,
              errorCode: getSafeMediaErrorCode(error),
            });
          } else {
            console.error('Media upload request error:', error?.name || 'Error');
          }

          respond({
            success: false,
            message: 'Could not prepare the media upload.',
            ...(traceId ? { mediaTraceId: traceId } : {}),
            ...(traceId ? {
              reason: stage === 'pending_create'
                ? 'pending_create_failed'
                : stage === 'signed_upload_url'
                  ? 'signed_url_failed'
                  : stage === 'storage_client'
                    ? 'storage_client_failed'
                  : 'authorization_failed',
            } : {}),
          });
        }
      }
    );

    socket.on(
      'message',
      (message) => {
        const partnerId =
          pairs[socket.id];

        if (partnerId) {
          io.to(
            partnerId
          ).emit(
            'message',
            message
          );
        }
      }
    );

    socket.on(
      'media-message',
      async ({
        receiverId,
        mediaPath,
      }) => {
        try {
          const partnerId = pairs[socket.id];
          const sessionId = pairSessionIds[socket.id];
          const partnerSocket =
            io.sockets.sockets.get(partnerId);

          if (
            !partnerSocket ||
            partnerSocket.userId !== receiverId
          ) {
            socket.emit(
              'media-message-error',
              {
                message: 'Your chat partner is no longer available.',
              }
            );
            return;
          }

          const media =
            await consumePendingMediaUpload(
              socket,
              mediaPath
            );

          if (
            !media ||
            media.chatType !== 'random' ||
            media.receiverId !== receiverId ||
            !sessionId
          ) {
            socket.emit(
              'media-message-error',
              {
                message: 'The media upload could not be verified.',
              }
            );
            return;
          }

          if (pairs[socket.id] !== partnerId || pairSessionIds[socket.id] !== sessionId) {
            return;
          }

          const savedMessage = await Message.create({
            senderId: socket.userId,
            receiverId,
            text: '',
            mediaType: media.type,
            mediaPath,
            mediaContentType: media.contentType,
            mediaSize: media.size,
            mediaDuration: media.duration,
            mediaRetention: 'random',
            randomSessionId: sessionId,
            randomSessionExpiresAt: new Date(Date.now() + RANDOM_MEDIA_LEASE_MS),
          });

          await finalizePendingMediaUpload(mediaPath, savedMessage._id);
          socket.pendingMediaUploads.delete(mediaPath);

          if (
            pairs[socket.id] !== partnerId ||
            pairSessionIds[socket.id] !== sessionId
          ) {
            await expireRandomSessionMedia(sessionId);
            return;
          }

          const messageData = await toMessageData(savedMessage);

          io.to(partnerId).emit(
            'media-message',
            messageData
          );
          socket.emit(
            'media-message-sent',
            messageData
          );

        } catch (error) {
          console.error(
            'Random media message error:',
            error?.name || 'Error'
          );
          socket.emit(
            'media-message-error',
            {
              message: 'Could not send media.',
            }
          );
        }
      }
    );

    // ==================================================
    // FRIEND MESSAGE
    // ==================================================

    socket.on(
      'friend-message',
      async ({
        senderId,
        receiverId,
        text,
      }) => {
        try {
          if (
            !senderId ||
            !receiverId ||
            !text ||
            !text.trim()
          ) {
            socket.emit(
              'friend-message-error',
              {
                message: 'Invalid friend message.',
              }
            );

            return;
          }

          // Security check
          if (
            socket.userId !==
            senderId
          ) {
            socket.emit(
              'friend-message-error',
              {
                message: 'User verification failed.',
              }
            );

            return;
          }

          // Check both users
          const sender =
            await User.findOne({
              userId:
                senderId,
            });

          const receiver =
            await User.findOne({
              userId:
                receiverId,
            });

          if (
            !sender ||
            !receiver
          ) {
            socket.emit(
              'friend-message-error',
              {
                message: 'Friend profile not found.',
              }
            );

            return;
          }

          // Blocked users cannot
          // exchange friend messages.
          const blocked =
            await isBlockedBetween(
              senderId,
              receiverId
            );

          if (blocked) {
            socket.emit(
              'friend-message-error',
              {
                message:
                  'You cannot message this user.',
              }
            );

            return;
          }

          const friends =
            await areCurrentFriends(
              senderId,
              receiverId
            );

          if (!friends) {
            socket.emit(
              'friend-message-error',
              {
                message:
                  'You can only message current friends.',
              }
            );

            return;
          }

          // Save message permanently.
          const savedMessage =
            await Message.create({
              senderId,
              receiverId,
              text:
                text.trim(),
              seen: false,
            });
          notifyConversationChange([senderId, receiverId]);

          const messageData =
            await toMessageData(savedMessage);

          // Deliver immediately if
          // receiver is online.
          const receiverSocketId =
            onlineUsers[
              receiverId
            ];

          if (
            receiverSocketId
          ) {
            io.to(
              receiverSocketId
            ).emit(
              'friend-message',
              messageData
            );
          }

          const receiverSocket =
            receiverSocketId
              ? io.sockets.sockets.get(
                  receiverSocketId
                )
              : null;

          if (
            !receiverSocket?.isAppActive ||
            receiverSocket.activeFriendChatWith !== senderId
          ) {
            void sendFriendMessageNotification(
              receiver,
              sender,
              savedMessage.text
            );
          }

          // Tell sender that the
          // message was saved.
          socket.emit(
            'friend-message-sent',
            messageData
          );


        } catch (error) {
          console.error(
            'Friend Message Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'friend-message-error',
            {
              message: 'Could not send message.',
            }
          );
        }
      }
    );

    socket.on(
      'friend-media-message',
      async ({
        senderId,
        receiverId,
        mediaPath,
        mediaTraceId,
      }) => {
        const traceId = getSafeMediaTraceId(mediaTraceId);
        let stage = 'authorization';

        try {
          if (
            !senderId ||
            !receiverId ||
            !mediaPath ||
            socket.userId !== senderId
          ) {
            console.log('Friend media: message rejected', {
              traceId,
              reason: 'invalid_payload',
            });
            socket.emit(
              'friend-message-error',
              {
                message: 'Invalid friend media message.',
                mediaTraceId: traceId,
                reason: 'invalid_payload',
              }
            );
            return;
          }

          const sender = await User.findOne({
            userId: senderId,
          });
          const receiver = await User.findOne({
            userId: receiverId,
          });
          const friends = await areCurrentFriends(
            senderId,
            receiverId
          );
          const blocked = await isBlockedBetween(
            senderId,
            receiverId
          );

          if (!sender || !receiver || !friends || blocked) {
            console.log('Friend media: message rejected', {
              traceId,
              reason: 'friendship_or_block_check_failed',
            });
            socket.emit(
              'friend-message-error',
              {
                message:
                  'You can only share media with current friends.',
                mediaTraceId: traceId,
                reason: 'friendship_or_block_check_failed',
              }
            );
            return;
          }

          console.log('Friend media: message authorization accepted', {
            traceId,
          });

          stage = 'upload_verification';
          const media =
            await consumePendingMediaUpload(
              socket,
              mediaPath,
              traceId
            );

          if (
            !media ||
            media.chatType !== 'friend' ||
            media.receiverId !== receiverId
          ) {
            console.log('Friend media: message rejected', {
              traceId,
              reason: 'upload_verification_failed',
            });
            socket.emit(
              'friend-message-error',
              {
                message: 'The media upload could not be verified.',
                mediaTraceId: traceId,
                reason: 'upload_verification_failed',
              }
            );
            return;
          }

          stage = 'message_persistence';
          const savedMessage = await Message.create({
            senderId,
            receiverId,
            text: '',
            mediaType: media.type,
            mediaPath,
            mediaContentType: media.contentType,
            mediaSize: media.size,
            mediaDuration: media.duration,
            mediaRetention: 'friend',
            seen: false,
          });
          notifyConversationChange([senderId, receiverId]);
          console.log('Friend media: message persisted', {
            traceId,
            mediaType: media.type,
            sizeBytes: media.size,
            retention: 'friend',
          });

          stage = 'pending_finalization';
          await finalizePendingMediaUpload(mediaPath, savedMessage._id);
          socket.pendingMediaUploads.delete(mediaPath);

          stage = 'message_data';
          const messageData =
            await toMessageData(savedMessage);
          const receiverSocketId =
            onlineUsers[receiverId];

          if (receiverSocketId) {
            io.to(receiverSocketId).emit(
              'friend-message',
              { ...messageData, mediaTraceId: traceId }
            );
          }
          console.log('Friend media: receiver delivery outcome', {
            traceId,
            outcome: receiverSocketId ? 'emitted' : 'offline',
          });

          const receiverSocket = receiverSocketId
            ? io.sockets.sockets.get(receiverSocketId)
            : null;

          if (
            !receiverSocket?.isAppActive ||
            receiverSocket.activeFriendChatWith !== senderId
          ) {
            void sendFriendMessageNotification(
              receiver,
              sender,
              media.type === 'image'
                ? '📷 Photo'
                : '🎥 Video'
            );
          }

          socket.emit(
            'friend-message-sent',
            { ...messageData, mediaTraceId: traceId }
          );
          console.log('Friend media: friend-message-sent emitted', {
            traceId,
          });

        } catch (error) {
          console.error('Friend media: message processing failed', {
            traceId,
            stage,
            errorCode: getSafeMediaErrorCode(error),
          });
          socket.emit(
            'friend-message-error',
            {
              message: 'Could not send media.',
              mediaTraceId: traceId,
              reason: stage === 'message_persistence'
                ? 'persistence_failed'
                : 'processing_failed',
            }
          );
        }
      }
    );

    // ==================================================
    // GET FRIEND CHAT HISTORY
    // ==================================================

    socket.on(
      'get-chat-history',
      async ({
        userId,
        friendId,
      }) => {
        try {
          if (
            !userId ||
            !friendId
          ) {
            return;
          }

          if (
            socket.userId !==
            userId
          ) {
            return;
          }

          const friends =
            await areCurrentFriends(
              userId,
              friendId
            );

          if (!friends) {
            socket.emit(
              'chat-history',
              {
                success: false,

                friendId,

                messages: [],

                message:
                  'You can only view current friends\' chat history.',
              }
            );

            return;
          }

          const history =
            await getChatHistory(
              userId,
              friendId
            );

          const unreadMessageIds =
            history
              .filter(
                (message) =>
                  message.senderId === friendId &&
                  message.receiverId === userId &&
                  !message.seen
              )
              .map(
                (message) => {
                  message.seen = true;
                  return message._id;
                }
              );

          if (unreadMessageIds.length > 0) {
            await Message.updateMany(
              {
                _id: {
                  $in: unreadMessageIds,
                },
              },
              {
                $set: {
                  seen: true,
                },
              }
            );

            notifyConversationChange([userId, friendId]);

            const senderSocketId =
              onlineUsers[friendId];

            if (senderSocketId) {
              io.to(senderSocketId).emit(
                'friend-message-seen',
                {
                  messageIds:
                    unreadMessageIds.map(
                      (messageId) =>
                        messageId.toString()
                    ),
                }
              );
            }
          }

          socket.emit(
            'chat-history',
            {
              success: true,

              friendId,

              messages:
                await Promise.all(
                  history.map(toMessageData)
                ),
            }
          );

        } catch (error) {
          console.error(
            'Get Chat History Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'chat-history',
            {
              success: false,

              friendId,

              messages: [],
            }
          );
        }
      }
    );

    // ==================================================
    // FRIEND MESSAGE SEEN
    // ==================================================

    socket.on(
      'friend-message-seen',
      async ({
        messageId,
        userId,
      }) => {
        try {
          if (
            !messageId ||
            !userId
          ) {
            return;
          }

          if (
            socket.userId !==
            userId
          ) {
            return;
          }

          const message =
            await Message.findById(
              messageId
            );

          if (!message) {
            return;
          }

          // Only receiver can mark
          // the message as seen.
          if (
            message.receiverId !==
            userId
          ) {
            return;
          }

          const friends =
            await areCurrentFriends(
              userId,
              message.senderId
            );

          if (!friends) {
            socket.emit(
              'friend-message-seen-error',
              {
                message:
                  'You can only update messages from current friends.',
              }
            );

            return;
          }

          const seenChanged = message.seen !== true;
          message.seen = true;

          await message.save();
          if (seenChanged) notifyConversationChange([userId, message.senderId]);

          const senderSocketId =
            onlineUsers[
              message.senderId
            ];

          if (
            senderSocketId
          ) {
            io.to(
              senderSocketId
            ).emit(
              'friend-message-seen',
              {
                messageId:
                  message._id.toString(),
              }
            );
          }

        } catch (error) {
          console.error(
            'Friend Message Seen Error:',
            error?.name || 'Error'
          );
        }
      }
    );

    // ==================================================
    // TYPING
    // ==================================================

    socket.on(
      'typing',
      () => {
        const partnerId =
          pairs[socket.id];

        if (partnerId) {
          io.to(
            partnerId
          ).emit(
            'typing'
          );
        }
      }
    );

    // ==================================================
    // FRIEND TYPING
    // ==================================================

    socket.on(
      'friend-typing',
      async ({
        senderId,
        receiverId,
      }) => {
        try {
          if (
            socket.userId !==
            senderId
          ) {
            return;
          }

          const friends =
            await areCurrentFriends(
              senderId,
              receiverId
            );

          if (!friends) {
            socket.emit(
              'friend-typing-error',
              {
                message:
                  'You can only type to current friends.',
              }
            );

            return;
          }

          const receiverSocketId =
            onlineUsers[
              receiverId
            ];

          if (
            receiverSocketId
          ) {
            io.to(
              receiverSocketId
            ).emit(
              'friend-typing',
              {
                senderId,
              }
            );
          }

        } catch (error) {
          console.error(
            'Friend Typing Error:',
            error?.name || 'Error'
          );
        }
      }
    );

    // ==================================================
    // SEEN - STRANGER
    // ==================================================

    socket.on(
      'seen',
      () => {
        const partnerId =
          pairs[socket.id];

        if (partnerId) {
          io.to(
            partnerId
          ).emit(
            'seen'
          );
        }
      }
    );

    // ==================================================
    // NEXT USER / LEAVE CHAT
    // ==================================================

    socket.on(
      'disconnect-partner',
      (payload) => {
        const requestedSession = payload?.randomSessionId ?? payload?.walletMatchId;
        const activeSession = pairSessionIds[socket.id] ?? socket.interruptedChatId ?? socket.walletMatchId;
        if (requestedSession && activeSession && requestedSession !== activeSession) return;
        const interrupted = interruptedChats.get(requestedSession ?? socket.interruptedChatId);
        if (interrupted?.members.has(socket.userId)) {
          finishInterruption(requestedSession ?? socket.interruptedChatId, false);
        }
        socket.isSearching = false;
        socket.walletEntryAttempt = undefined;
        const closeWalletMatchId = payload?.walletMatchId ?? (socket.walletMatchEntered ? socket.walletMatchId : undefined);
        if (secureWallet && typeof closeWalletMatchId === 'string' && !interrupted?.entered) {
          void secureWallet.genderMatch.close(socket.userId, closeWalletMatchId).catch((error) => {
            console.error('Wallet match close failed:', error.name);
          });
        }
        socket.walletMatchId = undefined;
        socket.walletMatchEntered = false;

        const partnerId =
          pairs[socket.id];

        // Remove both sides of pair.
        if (partnerId) {
          const sessionId = pairSessionIds[socket.id];
          const partner = io.sockets.sockets.get(partnerId);
          if (partner && partner.walletMatchId === sessionId) {
            partner.walletEntryAttempt = undefined;
            partner.walletMatchId = undefined;
            partner.walletMatchEntered = false;
          }
          delete pairs[
            partnerId
          ];

          delete pairs[
            socket.id
          ];
          delete pairSessionIds[partnerId];
          delete pairSessionIds[socket.id];
          if (sessionId) void expireRandomSessionMedia(sessionId);

          // IMPORTANT:
          // Partner only gets the
          // "Partner left" event.
          // We DO NOT put partner
          // into a search queue.
          io.to(
            partnerId
          ).emit(
            'disconnected', { sessionId }
          );
        }

        // Remove current user
        // from any search queue.
        removeFromAllQueues(
          socket.id
        );
      }
    );

    // ==================================================
    // SEND FRIEND REQUEST
    // ==================================================

    socket.on(
      'send-friend-request',
      async (payload, acknowledge) => {
        const { fromUserId, toUserId, operationId } = payload ?? {};
        if (paidFeaturePolicy.enforced) {
          const respond = typeof acknowledge === 'function' ? acknowledge
            : (result) => socket.emit('friend-request-result', result);
          if (operationId == null) {
            return respond({ success: false, code: UPGRADE_REQUIRED.error, message: UPGRADE_REQUIRED.message });
          }
          if (!secureWallet) {
            return respond({ success: false, code: 'wallet_unavailable', message: walletFriendRequestMessages.wallet_unavailable });
          }
          if ((fromUserId !== undefined && fromUserId !== socket.userId) || !await verifyWalletSocket(socket)) {
            return respond({ success: false, code: 'unauthorized', message: walletFriendRequestMessages.unauthorized });
          }
          let result;
          try {
            result = await secureWallet.friendRequests.send(socket.userId, toUserId, operationId, {
              allowCreate: !paidFeaturePolicy.paused,
            });
          } catch (error) {
            const code = error.status ? error.code : 'request_failed';
            if (code === 'request_failed') console.error('Wallet friend request failed:', error.name);
            return respond({
              success: false, code,
              message: walletFriendRequestMessages[code] ?? 'Could not send friend request. Please retry.',
            });
          }
          respond({
            success: true, message: 'Friend request sent.', requestId: result.requestId,
            requestStatus: result.status, walletBalance: result.balance, walletVersion: result.walletVersion,
            replayed: !result.created,
          });
          if (result.created) {
            notifyWalletChanged(socket.userId);
            void deliverWalletFriendNotices(io.sockets.sockets.get(onlineUsers[toUserId]));
          }
          return;
        }
        try {
          if (
            !fromUserId ||
            !toUserId
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'Invalid user information.',
              }
            );

            return;
          }

          if (
            socket.userId &&
            socket.userId !==
              fromUserId
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'User verification failed.',
              }
            );

            return;
          }

          if (
            fromUserId ===
            toUserId
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'You cannot add yourself.',
              }
            );

            return;
          }

          const sender =
            await User.findOne({
              userId:
                fromUserId,
            });

          const receiver =
            await User.findOne({
              userId:
                toUserId,
            });

          if (
            !sender ||
            !receiver
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'User not found.',
              }
            );

            return;
          }

          // Block check
          const blocked =
            await isBlockedBetween(
              fromUserId,
              toUserId
            );

          if (blocked) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'You cannot add this user.',
              }
            );

            return;
          }

          if (
            sender.friends &&
            sender.friends.includes(
              toUserId
            )
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'You are already friends.',
              }
            );

            return;
          }

          const existingRequest =
            await FriendRequest.findOne({
              fromUserId,
              toUserId,
            });

          if (
            existingRequest &&
            existingRequest.status ===
              'pending'
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'Friend request already sent.',
              }
            );

            return;
          }

          const reverseRequest =
            await FriendRequest.findOne({
              fromUserId:
                toUserId,

              toUserId:
                fromUserId,

              status:
                'pending',
            });

          if (reverseRequest) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'This user already sent you a friend request.',
              }
            );

            return;
          }

          const request =
            await FriendRequest.create({
              fromUserId,

              toUserId,

              status:
                'pending',
            });

          socket.emit(
            'friend-request-result',
            {
              success: true,

              message:
                'Friend request sent.',

              requestId:
                request._id.toString(),
            }
          );

          notifyNewFriendRequest(toUserId, fromUserId, request._id.toString(), sender);


        } catch (error) {
          console.error(
            'Send Friend Request Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'friend-request-result',
            {
              success: false,
              message:
                'Could not send friend request.',
            }
          );
        }
      }
    );

    // ==================================================
    // GET FRIEND DATA
    // ==================================================

    socket.on('get-friend-conversation-summaries', async (respond) => {
      if (typeof respond !== 'function') return;

      const userId = socket.userId;
      if (!userId) {
        respond({ success: false });
        return;
      }

      if (summaryRequests.has(userId)) {
        respond({ success: false, retryAfterMs: summaryPaceMs });
        return;
      }

      const revokedFriends = new Set();
      summaryRequests.set(userId, revokedFriends);
      try {
        const conversations = await getFriendConversationSummaries(userId);
        respond({
          success: true,
          conversations: conversations.filter((friend) => !revokedFriends.has(friend.userId)),
        });
      } catch (error) {
        console.error('Friend conversation summary error:', error?.name || 'Error');
        respond({ success: false });
      } finally {
        setTimeout(() => summaryRequests.delete(userId), summaryPaceMs).unref();
      }
    });

    socket.on(
      'get-friend-data',
      async (data = {}) => {
        const { userId, requestId, requestsOnly } = data;
        const sendFriendData = (result) => {
          socket.emit('friend-data', {
            ...result,
            requestId,
          });
        };

        try {
          if (!userId) {
            sendFriendData({
              success: false,
              friends: [],
              requests: [],
            });

            return;
          }

          if (
            !socket.userId ||
            socket.userId !==
              userId
          ) {
            sendFriendData({
              success: false,
              friends: [],
              requests: [],
            });

            return;
          }

          const user =
            await User.findOne({
              userId,
            }).lean();

          if (!user) {
            sendFriendData({
              success: true,
              friends: [],
              requests: [],
            });

            return;
          }

          const friendIds =
            user.friends || [];

          const [friendUsers, pendingRequests] =
            await Promise.all([
              requestsOnly === true ? [] : User.find({
                userId: {
                  $in: friendIds,
                },
              })
                .select('userId name age gender')
                .lean(),
              FriendRequest.find({
                toUserId: userId,
                status: 'pending',
              })
                .sort({ createdAt: -1 })
                .lean(),
            ]);

          const peers = await User.find({
            userId: {
              $in: pendingRequests.map((request) => request.fromUserId),
              $nin: user.blockedUsers || [],
            },
            blockedUsers: { $ne: userId },
          }).select('userId name age gender').lean();
          const peersById = new Map(peers.map((peer) => [peer.userId, peer]));

          const friends =
            friendUsers.map(
              (friend) => ({
                userId:
                  friend.userId,

                name:
                  friend.name,

                age:
                  friend.age,

                gender:
                  friend.gender,

                online:
                  isUserOnline(friend.userId),
              })
            );

          const requests = [];
          for (const request of pendingRequests) {
            const peer = peersById.get(request.fromUserId);
            if (!peer) continue;

            const entry = {
              requestId: request._id.toString(),
              fromUserId: request.fromUserId,
              toUserId: request.toUserId,
              name: peer.name || 'QELUNO User',
              age: peer.age || '',
              gender: peer.gender || '',
            };
            requests.push(entry);
          }

          sendFriendData({
            success: true,
            friends,
            requests,
          });

        } catch (error) {
          console.error(
            'Get Friend Data Error:',
            error?.name || 'Error'
          );

          sendFriendData({
            success: false,
            friends: [],
            requests: [],
          });
        }
      }
    );

    // ==================================================
    // ACCEPT FRIEND REQUEST
    // ==================================================

    socket.on(
      'accept-friend-request',
      async ({
        requestId,
      }) => {
        try {
          if (!requestId) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'Request ID missing.',
              }
            );

            return;
          }

          const request =
            await FriendRequest.findById(
              requestId
            );

          if (!request) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'Friend request not found.',
              }
            );

            return;
          }

          if (
            request.toUserId !==
            socket.userId
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'You cannot accept this request.',
              }
            );

            return;
          }

          if (
            request.status !==
            'pending'
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'This request has already been processed.',
              }
            );

            return;
          }

          const sender =
            await User.findOne({
              userId:
                request.fromUserId,
            });

          const receiver =
            await User.findOne({
              userId:
                request.toUserId,
            });

          if (
            !sender ||
            !receiver
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'User profile not found.',
              }
            );

            return;
          }

          const blocked =
            await isBlockedBetween(
              request.fromUserId,
              request.toUserId
            );

          if (blocked) {
            if (secureWallet) {
              await secureWallet.friendRequests.resolve(requestId, socket.userId, 'rejected');
            } else {
              request.status = 'rejected';
              await request.save();
            }

            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'This user is blocked.',
              }
            );

            return;
          }

          if (secureWallet) {
            const status = await secureWallet.friendRequests.resolve(requestId, socket.userId, 'accepted');
            if (status === 'rejected') {
              socket.emit('friend-request-result', { success: false, message: 'This user is blocked.' });
              return;
            }
          } else {
            request.status = 'accepted';
            await request.save();
            await User.updateOne(
              { userId: request.fromUserId },
              { $addToSet: { friends: request.toUserId } }
            );
            await User.updateOne(
              { userId: request.toUserId },
              { $addToSet: { friends: request.fromUserId } }
            );
          }

          notifyConversationChange([request.fromUserId, request.toUserId]);

          socket.emit(
            'friend-request-result',
            {
              success: true,

              message:
                'Friend request accepted.',

              friend: {
                userId:
                  sender.userId,

                name:
                  sender.name,

                age:
                  sender.age,

                gender:
                  sender.gender,
              },
            }
          );

          const senderSocketId =
            onlineUsers[
              request.fromUserId
            ];

          if (
            senderSocketId
          ) {
            io.to(
              senderSocketId
            ).emit(
              'friend-request-accepted',
              {
                requestId:
                  request._id.toString(),

                fromUserId:
                  request.fromUserId,

                toUserId:
                  request.toUserId,

                name:
                  receiver.name,

                age:
                  receiver.age,

                gender:
                  receiver.gender,
              }
            );
          }


        } catch (error) {
          console.error(
            'Accept Friend Request Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'friend-request-result',
            {
              success: false,
              message:
                'Could not accept friend request.',
            }
          );
        }
      }
    );

    // ==================================================
    // REJECT FRIEND REQUEST
    // ==================================================

    socket.on(
      'reject-friend-request',
      async ({
        requestId,
      }) => {
        try {
          if (!requestId) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'Request ID missing.',
              }
            );

            return;
          }

          const request =
            await FriendRequest.findById(
              requestId
            );

          if (!request) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'Friend request not found.',
              }
            );

            return;
          }

          if (
            request.toUserId !==
            socket.userId
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'You cannot reject this request.',
              }
            );

            return;
          }

          if (
            request.status !==
            'pending'
          ) {
            socket.emit(
              'friend-request-result',
              {
                success: false,
                message:
                  'This request has already been processed.',
              }
            );

            return;
          }

          if (secureWallet) {
            await secureWallet.friendRequests.resolve(requestId, socket.userId, 'rejected');
          } else {
            request.status = 'rejected';
            await request.save();
          }

          socket.emit(
            'friend-request-result',
            {
              success: true,

              message:
                'Friend request rejected.',
            }
          );

          const senderSocketId =
            onlineUsers[
              request.fromUserId
            ];

          if (
            senderSocketId
          ) {
            io.to(
              senderSocketId
            ).emit(
              'friend-request-rejected',
              {
                requestId:
                  request._id.toString(),

                fromUserId:
                  request.fromUserId,

                toUserId:
                  request.toUserId,
              }
            );
          }

        } catch (error) {
          console.error(
            'Reject Friend Request Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'friend-request-result',
            {
              success: false,
              message:
                'Could not reject friend request.',
            }
          );
        }
      }
    );

    // ==================================================
    // REMOVE FRIEND
    // ==================================================

    socket.on(
      'remove-friend',
      async ({
        userId,
        friendId,
      }) => {
        try {
          if (
            !userId ||
            !friendId
          ) {
            return;
          }

          if (
            socket.userId !==
            userId
          ) {
            return;
          }

          await User.updateOne(
            {
              userId,
            },
            {
              $pull: {
                friends:
                  friendId,
              },
            }
          );

          await User.updateOne(
            {
              userId:
                friendId,
            },
            {
              $pull: {
                friends:
                  userId,
              },
            }
          );

          notifyConversationChange([userId, friendId], { revoked: true });

          // Do not allow an older pending request between these users to
          // recreate the friendship after either side removes it.
          await FriendRequest.updateMany(
            {
              status: 'pending',
              $or: [
                {
                  fromUserId: userId,
                  toUserId: friendId,
                },
                {
                  fromUserId: friendId,
                  toUserId: userId,
                },
              ],
            },
            {
              $set: {
                status: 'rejected',
              },
            }
          );

          notifyConversationChange([userId, friendId], { refreshRequests: true });

          // IMPORTANT:
          // We DO NOT delete messages.
          // Friend chat history remains.

          socket.emit(
            'friend-removed',
            {
              success: true,

              friendId,
            }
          );

          const friendSocketId =
            onlineUsers[
              friendId
            ];

          if (
            friendSocketId
          ) {
            io.to(
              friendSocketId
            ).emit(
              'friend-removed',
              {
                success: true,

                friendId:
                  userId,
              }
            );
          }


        } catch (error) {
          console.error(
            'Remove Friend Error:',
            error?.name || 'Error'
          );
        }
      }
    );

    // ==================================================
    // BLOCK USER
    // ==================================================

    socket.on(
      'block-user',
      async ({
        userId,
        blockedUserId,
      }) => {
        try {
          if (
            !userId ||
            !blockedUserId
          ) {
            return;
          }

          if (
            socket.userId !==
            userId
          ) {
            return;
          }

          if (
            userId ===
            blockedUserId
          ) {
            return;
          }

          const user =
            await User.findOne({
              userId,
            });

          const blockedUser =
            await User.findOne({
              userId:
                blockedUserId,
            });

          if (
            !user ||
            !blockedUser
          ) {
            socket.emit(
              'block-result',
              {
                success: false,
                message:
                  'User not found.',
              }
            );

            return;
          }

          // Save permanently.
          await User.updateOne(
            {
              userId,
            },
            {
              $addToSet: {
                blockedUsers:
                  blockedUserId,
              },

              $pull: {
                friends:
                  blockedUserId,
              },
            }
          );

          // Remove friendship
          // from the other side too.
          await User.updateOne(
            {
              userId:
                blockedUserId,
            },
            {
              $pull: {
                friends:
                  userId,
              },
            }
          );

          notifyConversationChange([userId, blockedUserId], { revoked: true });

          // Cancel pending requests
          await FriendRequest.updateMany(
            {
              $or: [
                {
                  fromUserId:
                    userId,

                  toUserId:
                    blockedUserId,

                  status:
                    'pending',
                },
                {
                  fromUserId:
                    blockedUserId,

                  toUserId:
                    userId,

                  status:
                    'pending',
                },
              ],
            },
            {
              $set: {
                status:
                  'rejected',
              },
            }
          );

          notifyConversationChange([userId, blockedUserId], { refreshRequests: true });

          // If they are currently
          // chatting as strangers,
          // disconnect them.
          const currentSocketId =
            onlineUsers[
              blockedUserId
            ];

          if (
            currentSocketId &&
            pairs[socket.id] ===
              currentSocketId
          ) {
            const sessionId = pairSessionIds[socket.id];
            delete pairs[
              socket.id
            ];

            delete pairs[
              currentSocketId
            ];
            delete pairSessionIds[socket.id];
            delete pairSessionIds[currentSocketId];
            if (sessionId) void expireRandomSessionMedia(sessionId);

            io.to(
              currentSocketId
            ).emit(
              'disconnected', { sessionId }
            );
          }

          // Remove blocked user
          // from matching queues.
          if (
            currentSocketId
          ) {
            removeFromAllQueues(
              currentSocketId
            );
          }

          socket.emit(
            'block-result',
            {
              success: true,

              message:
                'User blocked.',

              blockedUserId,
            }
          );


        } catch (error) {
          console.error(
            'Block User Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'block-result',
            {
              success: false,
              message:
                'Could not block user.',
            }
          );
        }
      }
    );

    // ==================================================
    // UNBLOCK USER
    // ==================================================

    socket.on(
      'unblock-user',
      async ({
        userId,
        blockedUserId,
      }) => {
        try {
          if (
            !userId ||
            !blockedUserId
          ) {
            return;
          }

          if (
            socket.userId !==
            userId
          ) {
            return;
          }

          await User.updateOne(
            {
              userId,
            },
            {
              $pull: {
                blockedUsers:
                  blockedUserId,
              },
            }
          );

          socket.emit(
            'unblock-result',
            {
              success: true,

              message:
                'User unblocked.',

              blockedUserId,
            }
          );


        } catch (error) {
          console.error(
            'Unblock User Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'unblock-result',
            {
              success: false,
              message:
                'Could not unblock user.',
            }
          );
        }
      }
    );

    // ==================================================
    // GET BLOCKED USERS
    // ==================================================

    socket.on(
      'get-blocked-users',
      async ({
        userId,
      }) => {
        try {
          if (
            !userId ||
            socket.userId !==
              userId
          ) {
            return;
          }

          const user =
            await User.findOne({
              userId,
            })
              .select(
                'blockedUsers'
              )
              .lean();

          const blockedIds =
            user?.blockedUsers ||
            [];

          const blockedUsers =
            await User.find({
              userId: {
                $in:
                  blockedIds,
              },
            })
              .select(
                'userId name age gender'
              )
              .lean();

          socket.emit(
            'blocked-users',
            {
              success: true,

              blockedUsers:
              blockedUsers.map(
                  (blocked) => ({
                    userId:
                      blocked.userId,

                    name:
                      blocked.name,

                    age:
                      blocked.age,

                    gender:
                      blocked.gender,
                  })
                ),
            }
          );

        } catch (error) {
          console.error(
            'Get Blocked Users Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'blocked-users',
            {
              success: false,
blockedUsers: []
            }
          );
        }
      }
    );

    // ==================================================
    // REPORT USER
    // ==================================================

    socket.on(
      'report-user',
      async ({
        reporterId,
        reportedUserId,
        reason,
      }) => {
        try {
          if (
            !reporterId ||
            !reportedUserId ||
            !reason
          ) {
            socket.emit(
              'report-result',
              {
                success: false,
                message:
                  'Please provide all report information.',
              }
            );

            return;
          }

          if (
            socket.userId !==
            reporterId
          ) {
            socket.emit(
              'report-result',
              {
                success: false,
                message:
                  'User verification failed.',
              }
            );

            return;
          }

          if (
            reporterId ===
            reportedUserId
          ) {
            socket.emit(
              'report-result',
              {
                success: false,
                message:
                  'You cannot report yourself.',
              }
            );

            return;
          }

          const reportedUser =
            await User.findOne({
              userId:
                reportedUserId,
            });

          if (!reportedUser) {
            socket.emit(
              'report-result',
              {
                success: false,
                message:
                  'User not found.',
              }
            );

            return;
          }

          const report =
            await Report.create({
              reporterId,

              reportedUserId,

              reason:
                reason.trim(),

              status:
                'pending',
            });

          socket.emit(
            'report-result',
            {
              success: true,

              message:
                'Report submitted successfully.',

              reportId:
                report._id.toString(),
            }
          );


        } catch (error) {
          console.error(
            'Report User Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'report-result',
            {
              success: false,
              message:
                'Could not submit report.',
            }
          );
        }
      }
    );

    // ==================================================
    // GET REPORTED USERS
    // ==================================================

    socket.on(
      'get-reported-users',
      async ({
        userId,
      }) => {
        try {
          if (
            !userId ||
            socket.userId !==
              userId
          ) {
            return;
          }

          const reports =
            await Report.find({
              reporterId:
                userId,
            })
              .sort({
                createdAt:
                  -1,
              })
              .lean();

          const reportedIds =
            [
              ...new Set(
                reports.map(
                  (report) =>
                    report.reportedUserId
                )
              ),
            ];

          const reportedUsers =
            await User.find({
              userId: {
                $in:
                  reportedIds,
              },
            })
              .select(
                'userId name age gender'
              )
              .lean();

          const result =
            reports.map(
              (report) => {
                const person =
                  reportedUsers.find(
                    (user) =>
                      user.userId ===
                      report.reportedUserId
                  );

                return {
                  reportId:
                    report._id.toString(),

                  userId:
                    report.reportedUserId,

                  name:
                    person?.name ||
                    'QELUNO User',

                  age:
                    person?.age ||
                    '',

                  gender:
                    person?.gender ||
                    '',

                  reason:
                    report.reason,

                  status:
                    report.status,

                  createdAt:
                    report.createdAt,
                };
              }
            );

          socket.emit(
            'reported-users',
            {
              success: true,

              reports:
                result,
            }
          );

        } catch (error) {
          console.error(
            'Get Reported Users Error:',
            error?.name || 'Error'
          );

          socket.emit(
            'reported-users',
            {
              success: false,
              reports: [],
            }
          );
        }
      }
    );

    // ==================================================
    // DISCONNECT
    // ==================================================

    socket.on(
      'disconnect',
      () => {
        socket.isSearching = false;


        let disconnectedUserId =
          socket.userId;

        let presenceChanged = false;

        // Remove online user
        if (
          socket.userId &&
          onlineUsers[
            socket.userId
          ] === socket.id
        ) {
          delete onlineUsers[
            socket.userId
          ];

          presenceChanged = true;
        } else {
          for (
            const userId in onlineUsers
          ) {
            if (
              onlineUsers[
                userId
              ] === socket.id
            ) {
              delete onlineUsers[
                userId
              ];

              disconnectedUserId = userId;
              presenceChanged = true;

              break;
            }
          }
        }

        if (presenceChanged) {
          emitPresence(disconnectedUserId);
        }

        // Remove queues
        removeFromAllQueues(
          socket.id
        );

        if (pairs[socket.id]) interruptChat(socket);

      }
    );
  }
);

// ==================================================
// SERVER
// ==================================================

const PORT =
  process.env.PORT || 3000;

app.post('/internal/cleanup-media', async (req, res) => {
  const secret = process.env.MEDIA_CLEANUP_SECRET;
  if (!secret || req.get('authorization') !== `Bearer ${secret}`) {
    return res.sendStatus(401);
  }
  await runMediaCleanup();
  return res.json({ success: true });
});

// ==================================================
// MONGODB
// ==================================================

const testWalletEnabled = walletTestEnabled(process.env);
const hostedWallet = hostedWalletEnabled(process.env);
const walletEnabled = testWalletEnabled || hostedWallet;
const paidFeaturePolicy = createPaidFeaturePolicy(walletEnabled, process.env.QELUNO_WALLET_PAID_MODE);
if (testWalletEnabled) assertWalletTestConnection(process.env.MONGODB_URI);
if (hostedWallet) getFirebaseAuth();

mongoose
  .connect(
    process.env.MONGODB_URI,
    hostedWallet ? { dbName: HOSTED_WALLET_DATABASE } : undefined
  )
  .then(async () => {
    console.log(
      'MongoDB Connected'
    );

    if (!hostedWallet) await protectHostedCutover(mongoose.connection.db, false);
    await GenderMatch.initialize();
    if (walletEnabled) {
      const wallet = createWalletEngine({
        client: mongoose.connection.getClient(),
        db: mongoose.connection.db,
        mode: hostedWallet ? 'hosted' : 'test',
        lookupFirebaseUser: (uid) => getFirebaseAuth().getUser(uid),
        eligibilityCutoff: process.env.QELUNO_WALLET_ELIGIBILITY_CUTOFF,
        rewardOptions: {
          ...(hostedWallet ? { adUnitId: process.env.QELUNO_ADMOB_REWARDED_UNIT_ID || undefined } : {}),
          ...(testWalletEnabled ? {
            adUnitId: process.env.QELUNO_ADMOB_TEST_AD_UNIT_ID,
            probe: process.env.QELUNO_ADMOB_TEST_PROBE,
          } : {}),
          onCredited: (uid) => {
            for (const socket of io.sockets.sockets.values()) {
              if (socket.userId === uid) socket.emit('wallet:reward-credited');
            }
          },
        },
      });
      await wallet.initializeIndexes();
      await wallet.genderMatch.initializeIndexes();
      await wallet.friendRequests.initializeIndexes();
      await wallet.rewards.initializeIndexes();
      if (hostedWallet) await protectHostedCutover(mongoose.connection.db, true);
      secureWallet = wallet;
      setInterval(() => {
        for (const socketId of Object.values(onlineUsers)) {
          void deliverWalletFriendNotices(io.sockets.sockets.get(socketId));
        }
      }, 15000).unref();
      if (testWalletEnabled || (hostedWallet && process.env.QELUNO_ADMOB_REWARDED_UNIT_ID)) {
        mountAdMobCallback(app, wallet.rewards);
        const retryRewards = () => void wallet.rewards.drain().catch((error) => {
          console.error('Reward inbox retry failed:', error.name);
        });
        retryRewards();
        setInterval(retryRewards, 15000).unref();
      }
      mountWalletRoutes(app, {
        wallet,
        verifyToken: (token) => getFirebaseAuth().verifyIdToken(token, true),
        initializeBlocked: paidFeaturePolicy.paused ? PAID_FEATURES_PAUSED : undefined,
      });
    }
    void runMediaCleanup();
    setInterval(runMediaCleanup, MEDIA_CLEANUP_INTERVAL_MS).unref();
    setInterval(renewActiveRandomMediaLeases, RANDOM_MEDIA_LEASE_RENEW_INTERVAL_MS).unref();
    setInterval(cleanupTransientMedia, RANDOM_MEDIA_CLEANUP_INTERVAL_MS).unref();

    server.listen(
      PORT,
      testWalletEnabled ? '127.0.0.1' : '0.0.0.0',
      () => {
        console.log(
          `Socket.IO Running On Port ${PORT}`
        );
      }
    );
  })
  .catch(
    async (error) => {
      console.error(
        'MongoDB Connection Error:',
        error?.message === 'Hosted paid enforcement was activated. Use hosted paused mode for rollback.'
          ? error.message : error?.name || 'Error'
      );
      process.exitCode = 1;
      await mongoose.disconnect?.();
    }
  );
