const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');
const Counter = require('./Counter');

class Payment {
  constructor(data) {
    this.paymentId = data.paymentId;
    this.userId = data.userId;
    this.eventId = data.eventId || null; // Parent event Mongo _id
    this.parentEventId = data.parentEventId || null; // Sequential eventId like E95
    this.packageId = data.packageId || null;
    this.organiserId = data.organiserId || null;
    this.type = data.type || (data.packageId ? 'package' : 'event');
    this.bookingId = data.bookingId || null;
    this.kind = data.kind === 'addon' ? 'addon' : 'primary'; // 'addon' = paid for guests added after booking
    this.purchaseId = data.purchaseId || null;
    this.occurrenceStart = data.occurrenceStart || null;
    this.occurrenceEnd = data.occurrenceEnd || null;
    // Price tier snapshot (tiered events only), copied from the booking / quote
    if (data.tierId) {
      this.tierId = data.tierId;
      this.tierName = data.tierName || null;
      this.unitPrice = data.unitPrice !== undefined ? data.unitPrice : null;
    }

    this.amount = data.amount;
    this.discountAmount = data.discountAmount || 0;
    this.finalAmount = data.finalAmount;
    this.promoCodeId = data.promoCodeId || null;
    this.promoCode = data.promoCode || null; // legacy: first applied code
    // Promo codes (additive; see PROMO_API.md)
    this.appliedPromos = Array.isArray(data.appliedPromos) ? data.appliedPromos : [];
    this.vatAmount = data.vatAmount || 0;
    this.rallyFundedDiscount = data.rallyFundedDiscount || 0;
    this.organiserFundedDiscount = data.organiserFundedDiscount || 0;
    this.stripePaymentIntentId = data.stripePaymentIntentId;
    this.stripePaymentId = data.stripePaymentId || null;
    this.stripePaymentMethod = data.stripePaymentMethod || null;
    this.status = data.status || 'pending';
    this.paymentMethod = data.paymentMethod || 'stripe';
    this.metadata = data.metadata || {};

    this.refundId = data.refundId || null;
    this.refundStatus = data.refundStatus || null;
    this.refundAmount = data.refundAmount || 0;
    this.vatRetained = data.vatRetained || 0;
    this.refundedAt = data.refundedAt || null;
    this.refundReason = data.refundReason || null;

    this.createdAt = data.createdAt || new Date();
    this.updatedAt = data.updatedAt || new Date();
  }

  static async create(paymentData) {
    const db = getDB();
    const paymentsCollection = db.collection('payments');

    const { getNextUniquePaymentId } = require('../utils/idManager');
    const paymentId = await getNextUniquePaymentId();

    let userId, eventId, packageId, organiserId, promoCodeId;
    try {
      userId = typeof paymentData.userId === 'string' ? new ObjectId(paymentData.userId) : paymentData.userId;
      eventId = paymentData.eventId ? (typeof paymentData.eventId === 'string' ? new ObjectId(paymentData.eventId) : paymentData.eventId) : null;
      packageId = paymentData.packageId ? (typeof paymentData.packageId === 'string' ? new ObjectId(paymentData.packageId) : paymentData.packageId) : null;
      organiserId = paymentData.organiserId ? (typeof paymentData.organiserId === 'string' ? new ObjectId(paymentData.organiserId) : paymentData.organiserId) : null;
      if (paymentData.promoCodeId) {
        promoCodeId = typeof paymentData.promoCodeId === 'string' ? new ObjectId(paymentData.promoCodeId) : paymentData.promoCodeId;
      }
    } catch (error) {
      throw new Error('Invalid ID format');
    }

    const payment = new Payment({
      ...paymentData,
      paymentId,
      userId,
      eventId,
      packageId,
      organiserId,
      promoCodeId,
      occurrenceStart: paymentData.occurrenceStart ? new Date(paymentData.occurrenceStart).toISOString() : null,
      occurrenceEnd: paymentData.occurrenceEnd ? new Date(paymentData.occurrenceEnd).toISOString() : null,
    });

    const result = await paymentsCollection.insertOne(payment);

    return {
      _id: result.insertedId,
      ...payment,
    };
  }

  static async findByStripePaymentIntentId(paymentIntentId) {
    const db = getDB();
    const paymentsCollection = db.collection('payments');

    return await paymentsCollection.findOne({
      stripePaymentIntentId: paymentIntentId,
    });
  }

  static async findById(paymentId) {
    const db = getDB();
    const paymentsCollection = db.collection('payments');

    if (typeof paymentId === 'string' && paymentId.startsWith('PAY')) {
      return await paymentsCollection.findOne({ paymentId });
    }

    let objectId;
    try {
      objectId = typeof paymentId === 'string' ? new ObjectId(paymentId) : paymentId;
    } catch (error) {
      return null;
    }

    return await paymentsCollection.findOne({ _id: objectId });
  }

  static buildQuery(paymentId) {
    if (typeof paymentId === 'string' && paymentId.startsWith('PAY')) {
      return { paymentId };
    }

    try {
      const objectId = typeof paymentId === 'string' ? new ObjectId(paymentId) : paymentId;
      return { _id: objectId };
    } catch (error) {
      return null;
    }
  }

  static async updateStatus(paymentId, status, stripePaymentId = null, stripePaymentMethod = null) {
    const db = getDB();
    const paymentsCollection = db.collection('payments');

    const query = this.buildQuery(paymentId);
    if (!query) return false;

    const updateData = {
      status,
      updatedAt: new Date(),
    };

    if (stripePaymentId) updateData.stripePaymentId = stripePaymentId;
    if (stripePaymentMethod) updateData.stripePaymentMethod = stripePaymentMethod;

    const result = await paymentsCollection.updateOne(query, { $set: updateData });
    return result.modifiedCount > 0;
  }

  /**
   * Atomically claim a payment as 'success'. Returns the updated document if this
   * caller won the race, or null if another caller (webhook or verify) already
   * transitioned it. Uses findOneAndUpdate with a status precondition so exactly
   * one concurrent caller proceeds to post-payment side effects (promo increment,
   * EventJoin, notifications).
   */
  static async claimSuccess(paymentId, stripePaymentId = null, stripePaymentMethod = null) {
    const db = getDB();
    const paymentsCollection = db.collection('payments');

    const query = this.buildQuery(paymentId);
    if (!query) return null;

    // Only transition from a not-yet-paid status → success. A refunded payment must never be claimed again:
    // re-claiming it (a Stripe webhook retry or a late verify after an automatic refund) flipped it back to
    // 'success', which re-ran the post-payment side effects and counted the refunded money as revenue.
    query.status = { $nin: ['success', 'refunded'] };

    const updateData = {
      status: 'success',
      updatedAt: new Date(),
    };
    if (stripePaymentId) updateData.stripePaymentId = stripePaymentId;
    if (stripePaymentMethod) updateData.stripePaymentMethod = stripePaymentMethod;

    const result = await paymentsCollection.findOneAndUpdate(
      query,
      { $set: updateData },
      { returnDocument: 'after' }
    );
    return result; // null if already claimed by another caller
  }

  static async markRefunded(paymentId, refundData = {}) {
    const db = getDB();
    const paymentsCollection = db.collection('payments');

    const query = this.buildQuery(paymentId);
    if (!query) return false;

    const updateData = {
      status: 'refunded',
      refundId: refundData.refundId || null,
      refundStatus: refundData.refundStatus || 'succeeded',
      refundAmount: refundData.refundAmount || 0,
      vatRetained: refundData.vatRetained || 0,
      refundedAt: refundData.refundedAt || new Date(),
      refundReason: refundData.refundReason || 'Refund processed',
      updatedAt: new Date(),
    };

    const result = await paymentsCollection.updateOne(query, { $set: updateData });
    return result.modifiedCount > 0;
  }

  /**
   * Record a refund for ONE guest of a booking without closing the payment: the payment stays 'success'
   * (the rest of the party is still paid for), `refundAmount` accumulates and each refund is appended to
   * `partialRefunds` so every Stripe refund id is traceable. Pass refundId=null for a no-refund removal.
   */
  static async recordPartialRefund(paymentId, entry = {}) {
    const db = getDB();
    const query = this.buildQuery(paymentId);
    if (!query) return false;

    const amount = Number(entry.refundAmount || 0);
    const result = await db.collection('payments').updateOne(query, {
      $inc: { refundAmount: amount, vatRetained: Number(entry.vatRetained || 0) },
      $push: {
        partialRefunds: {
          guestId: entry.guestId || null,
          refundId: entry.refundId || null,
          refundStatus: entry.refundStatus || (entry.refundId ? 'succeeded' : 'not_eligible'),
          refundAmount: amount,
          vatRetained: Number(entry.vatRetained || 0),
          reason: entry.reason || null,
          removedBy: entry.removedBy || null,
          at: new Date(),
        },
      },
      $set: {
        refundStatus: entry.refundId ? 'partial' : (entry.refundStatus || 'not_eligible'),
        refundReason: entry.reason || null,
        updatedAt: new Date(),
      },
    });
    return result.modifiedCount > 0;
  }

  static async markRefundNotEligible(paymentId, reason = 'Refund not eligible') {
    const db = getDB();
    const paymentsCollection = db.collection('payments');

    const query = this.buildQuery(paymentId);
    if (!query) return false;

    const result = await paymentsCollection.updateOne(query, {
      $set: {
        refundStatus: 'not_eligible',
        refundReason: reason,
        updatedAt: new Date(),
      },
    });

    return result.modifiedCount > 0;
  }

  static async markRefundFailed(paymentId, reason = 'Refund failed') {
    const db = getDB();
    const paymentsCollection = db.collection('payments');

    const query = this.buildQuery(paymentId);
    if (!query) return false;

    const result = await paymentsCollection.updateOne(query, {
      $set: {
        refundStatus: 'failed',
        refundReason: reason,
        updatedAt: new Date(),
      },
    });

    return result.modifiedCount > 0;
  }

  static async findByUser(userId, limit = 50, skip = 0) {
    const db = getDB();
    const paymentsCollection = db.collection('payments');
    const usersCollection = db.collection('users');

    let query;
    if (typeof userId === 'number' || !isNaN(Number(userId))) {
      const numId = Number(userId);
      const userDoc = await usersCollection.findOne({ userId: numId });
      const userObjectId = userDoc ? userDoc._id : null;
      query = {
        $or: [
          { userId: numId },
          { userId: String(numId) },
          ...(userObjectId ? [{ userId: userObjectId }, { userId: userObjectId.toString() }] : [])
        ]
      };
    } else {
      let objectId;
      try {
        objectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
      } catch (error) {
        objectId = null;
      }
      query = objectId ? { $or: [{ userId: objectId }, { userId: objectId.toString() }, { userId }] } : { userId };
    }

    return await paymentsCollection.find(query).sort({ createdAt: -1 }).limit(limit).skip(skip).toArray();
  }
}

module.exports = Payment;