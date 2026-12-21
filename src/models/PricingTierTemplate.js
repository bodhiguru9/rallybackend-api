const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

const toObjectId = (id) => {
  try {
    return typeof id === 'string' ? new ObjectId(id) : id;
  } catch (e) {
    return null;
  }
};

/**
 * An organiser's saved price tiers ("Learner AED 100"), reusable on any of their events.
 * Picking one in the app COPIES name, price and description into the event; spots, max per person and the
 * early-bird end date are set per event. Editing a saved tier never changes an event that already used it.
 */
class PricingTierTemplate {
  /** The organiser's saved tiers, most recently used first. */
  static async listForOrganiser(organiserId, limit = 50) {
    const db = getDB();
    const id = toObjectId(organiserId);
    if (!id) return [];
    return db
      .collection('pricingTierTemplates')
      .find({ organiserId: id, archivedAt: null })
      .sort({ lastUsedAt: -1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Remember tiers used on an event. De-duplicated by name (any case) + price: reusing one only refreshes its
   * description and last-used time.
   */
  static async upsertMany(organiserId, tiers) {
    const db = getDB();
    const id = toObjectId(organiserId);
    if (!id || !Array.isArray(tiers)) return;
    const col = db.collection('pricingTierTemplates');
    const now = new Date();
    for (const t of tiers) {
      if (!t || !t.name || !(t.price > 0)) continue;
      const nameKey = String(t.name).trim().toLowerCase();
      await col.updateOne(
        { organiserId: id, nameKey, price: t.price },
        {
          $set: { name: String(t.name).trim(), description: t.description || null, lastUsedAt: now, archivedAt: null },
          $setOnInsert: { organiserId: id, nameKey, price: t.price, createdAt: now },
        },
        { upsert: true }
      );
    }
  }

  /** Hide a saved tier (past events keep their own copy). Returns true if it was the caller's. */
  static async archive(organiserId, templateId) {
    const db = getDB();
    const org = toObjectId(organiserId);
    const tid = toObjectId(templateId);
    if (!org || !tid) return false;
    const res = await db
      .collection('pricingTierTemplates')
      .updateOne({ _id: tid, organiserId: org, archivedAt: null }, { $set: { archivedAt: new Date() } });
    return res.modifiedCount > 0;
  }

  static async createIndexes() {
    try {
      const db = getDB();
      await db.collection('pricingTierTemplates').createIndex({ organiserId: 1, archivedAt: 1, lastUsedAt: -1 });
    } catch (error) {
      console.error('⚠️ Failed to create PricingTierTemplate indexes:', error.message);
    }
  }
}

module.exports = PricingTierTemplate;
