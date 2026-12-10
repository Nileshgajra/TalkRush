const UPGRADE_REQUIRED = Object.freeze({
  error: 'upgrade_required',
  message: 'Update QELUNO to use this paid feature. Free Random Chat and existing Friend Chats are still available.',
});

const PAID_FEATURES_PAUSED = Object.freeze({
  error: 'paid_features_paused',
  message: 'Paid features are temporarily paused. Free Random Chat and existing Friend Chats are still available.',
});

const HOSTED_WALLET_DATABASE = 'test';

function hostedWalletEnabled(env) {
  const enabled = env.QELUNO_WALLET_HOSTED;
  if (enabled === undefined || enabled === 'false') return false;
  if (enabled !== 'true' || env.NODE_ENV !== 'production') {
    throw new Error('Hosted wallet activation requires NODE_ENV=production and QELUNO_WALLET_HOSTED=true');
  }
  let uri;
  try { uri = new URL(env.MONGODB_URI); } catch {}
  if (uri?.protocol !== 'mongodb+srv:' || !uri.hostname.endsWith('.mongodb.net') ||
      !['', '/', '/' + HOSTED_WALLET_DATABASE].includes(uri.pathname)) {
    throw new Error('Hosted wallet activation requires the Atlas application database');
  }
  if (!['paused', 'enforced'].includes(env.QELUNO_WALLET_PAID_MODE)) {
    throw new Error('Hosted wallet activation requires an explicit paused or enforced paid mode');
  }
  return true;
}

async function protectHostedCutover(db, hosted) {
  if (db.databaseName !== HOSTED_WALLET_DATABASE) {
    if (hosted) throw new Error('Hosted wallet database mismatch');
    return;
  }
  const marker = db.collection('wallet_cutover');
  const filter = { _id: 'hosted-paid-enforcement' };
  if (hosted) {
    await marker.updateOne(filter, { $setOnInsert: { activatedAt: new Date() } },
      { upsert: true, writeConcern: { w: 'majority' } });
  } else if (await marker.findOne(filter, { readConcern: { level: 'majority' } })) {
    throw new Error('Hosted paid enforcement was activated. Use hosted paused mode for rollback.');
  }
}

function createPaidFeaturePolicy(secureWalletEnabled, requestedMode = 'enforced') {
  if (!secureWalletEnabled) return { enforced: false, paused: false };
  if (requestedMode !== 'enforced' && requestedMode !== 'paused') {
    throw new Error('Secure wallet paid mode must be enforced or paused');
  }
  return { enforced: true, paused: requestedMode === 'paused' };
}

function legacyPaidSearch(payload) {
  const filtered = payload.genderFilter === 'Male' || payload.genderFilter === 'Female';
  return (filtered || payload.genderMatchId != null) &&
    (payload.genderMatchId == null || payload.walletSearchId == null);
}

module.exports = {
  createPaidFeaturePolicy, hostedWalletEnabled, protectHostedCutover, HOSTED_WALLET_DATABASE,
  legacyPaidSearch, UPGRADE_REQUIRED, PAID_FEATURES_PAUSED,
};
