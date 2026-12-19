const { ObjectId } = require('mongodb');
const { getDB } = require('../config/database');

const collection = () => getDB().collection('ads');
const toId = (id) => (ObjectId.isValid(id) && String(new ObjectId(id)) === String(id) ? new ObjectId(id) : null);
const unwrap = (result) => (result && result.value !== undefined ? result.value : result);

const liveFilter = (now) => ({
  archivedAt: null,
  isActive: true,
  startAt: { $lte: now },
  endAt: { $gt: now },
});

const statusFilter = (status, now) => {
  switch (status) {
    case 'archived':
      return { archivedAt: { $ne: null } };
    case 'expired':
      return { archivedAt: null, endAt: { $lte: now } };
    case 'paused':
      return { archivedAt: null, isActive: false, endAt: { $gt: now } };
    case 'scheduled':
      return { archivedAt: null, isActive: true, startAt: { $gt: now }, endAt: { $gt: now } };
    case 'live':
      return liveFilter(now);
    default:
      return { archivedAt: null };
  }
};

const COUNTERS = { impression: 'impressions', open: 'opens', click: 'linkClicks' };

class Ad {
  static async create(data) {
    const now = new Date();
    const doc = {
      ...data,
      impressions: 0,
      opens: 0,
      linkClicks: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const result = await collection().insertOne(doc);
    return { ...doc, _id: result.insertedId };
  }

  static async findById(id) {
    const _id = toId(id);
    return _id ? collection().findOne({ _id }) : null;
  }

  static async list({ status, page, perPage }) {
    const filter = statusFilter(status, new Date());
    const [items, total] = await Promise.all([
      collection().find(filter).sort({ createdAt: -1 }).skip((page - 1) * perPage).limit(perPage).toArray(),
      collection().countDocuments(filter),
    ]);
    return { items, total };
  }

  static async findLive(limit = 20) {
    return collection().find(liveFilter(new Date())).sort({ position: 1, createdAt: -1 }).limit(limit).toArray();
  }

  static async update(id, set) {
    const _id = toId(id);
    if (!_id) {return null;}
    return unwrap(await collection().findOneAndUpdate(
      { _id, archivedAt: null },
      { $set: { ...set, updatedAt: new Date() } },
      { returnDocument: 'after' },
    ));
  }

  /** Count an impression, open or link click. Ads that are not live are not counted. */
  static async count(id, type) {
    const _id = toId(id);
    const field = COUNTERS[type];
    if (!_id || !field) {return false;}
    const result = await collection().updateOne({ _id, ...liveFilter(new Date()) }, { $inc: { [field]: 1 } });
    return result.modifiedCount === 1;
  }
}

module.exports = { Ad, COUNTERS };
