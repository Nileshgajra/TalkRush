const mongoose = require('mongoose');

const purchaseSchema = new mongoose.Schema({
  _id: String,
  gender: { type: String, enum: ['Male', 'Female'], required: true },
});

const fulfillmentSchema = new mongoose.Schema({
  _id: String,
  purchaseKeys: { type: [String], required: true },
}, { timestamps: true });

// A single insert can fulfill both sides, with each purchase allowed in one pair.
fulfillmentSchema.index({ purchaseKeys: 1 }, { unique: true });

const Purchase = mongoose.model('GenderMatchPurchase', purchaseSchema);
const Fulfillment = mongoose.model('GenderMatchFulfillment', fulfillmentSchema);

async function getPurchase(key, gender) {
  const purchase = await Purchase.findOneAndUpdate(
    { _id: key },
    { $setOnInsert: { gender } },
    { upsert: true, new: true }
  ).lean();
  const consumed = Boolean(await Fulfillment.exists({ purchaseKeys: key }));
  return { gender: purchase.gender, consumed };
}

async function fulfillPurchases(sessionId, purchaseKeys) {
  if (purchaseKeys.length === 0) return true;
  try {
    await Fulfillment.create({ _id: sessionId, purchaseKeys });
    return true;
  } catch (error) {
    if (error.code !== 11000) throw error;
    // A retry of the same pair can follow an ambiguous write response.
    return Boolean(await Fulfillment.exists({ _id: sessionId }));
  }
}

module.exports = {
  initialize: () => Fulfillment.createIndexes(),
  getPurchase,
  fulfillPurchases,
  releaseFulfillment: (sessionId) => Fulfillment.deleteOne({ _id: sessionId }),
};
