const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

/**
 * GuestAddRequest: a booked player asking the organiser to approve guests being added after booking, on events
 * that need approval (private events or eventApprovalRequired).
 *
 * Deliberately NOT stored in `eventJoinRequests`: that collection models "a stranger asking to join", has a
 * one-pending-per-user rule, and is deleted wholesale when the player's payment confirms.
 *
 * Lifecycle: pending -> accepted -> paid, or pending -> rejected / cancelled / expired, or accepted -> expired.
 * While a payment for an accepted request is in flight it is claimed by that add-on booking (claimedByBookingId)
 * so one approval can pay for one add-on only; a failed/abandoned payment releases the claim.
 */
const APPROVAL_TTL_MS = 48 * 60 * 60 * 1000;
const OPEN_STATUSES = ['pending', 'accepted'];

class GuestAddRequest {
  static collection() {
    return getDB().collection('guestAddRequests');
  }

  static async createIndexes() {
    try {
      await this._createIndexes();
    } catch (error) {
      console.error('⚠️ Failed to create GuestAddRequest indexes:', error.message);
    }
  }

  static async _createIndexes() {
    const col = this.collection();
    await col.createIndex({ eventId: 1, status: 1, createdAt: -1 });
    await col.createIndex({ userId: 1, eventId: 1, occurrenceStart: 1, status: 1 });
    await col.createIndex({ expiresAt: 1, status: 1 });
    // One open (pending / accepted) request per player + occurrence, enforced by the database.
    // `isOpen` (true only while open) keeps the partial filter to a plain equality, which every MongoDB version supports.
    await col.createIndex(
      { userId: 1, eventId: 1, occurrenceStart: 1 },
      { unique: true, partialFilterExpression: { isOpen: true } }
    );
  }

  static toId(value) {
    return typeof value === 'string' ? new ObjectId(value) : value;
  }

  /**
   * Close open requests of this player + occurrence whose approval window has passed and that no payment is using.
   * Run before any "is there an open request?" question so an expired one can never block a new request.
   */
  static async sweepExpired(userId, eventId, occurrenceStart) {
    await this.collection().updateMany(
      {
        userId: this.toId(userId),
        eventId: this.toId(eventId),
        occurrenceStart: occurrenceStart || null,
        isOpen: true,
        claimedByBookingId: null,
        expiresAt: { $lte: new Date() },
      },
      { $set: { status: 'expired', isOpen: false, updatedAt: new Date() } }
    );
  }

  /**
   * Create an open request, or return the existing open one for this player + occurrence.
   * @returns {{ request: Object, created: boolean }}
   */
  static async createOrGetOpen({ userId, eventId, occurrenceStart, occurrenceEnd = null, parentBookingId, seats, guestInfo, eventStart = null }) {
    const col = this.collection();
    const now = new Date();
    const userObjectId = this.toId(userId);
    const eventObjectId = this.toId(eventId);
    await this.sweepExpired(userObjectId, eventObjectId, occurrenceStart);

    // Approval expires after 48h or when the occurrence starts, whichever is first.
    let expiresAt = new Date(now.getTime() + APPROVAL_TTL_MS);
    const start = eventStart || occurrenceStart;
    if (start && !Number.isNaN(new Date(start).getTime()) && new Date(start) < expiresAt) {
      expiresAt = new Date(start);
    }

    const doc = {
      userId: userObjectId,
      eventId: eventObjectId,
      occurrenceStart: occurrenceStart || null,
      occurrenceEnd: occurrenceEnd || null,
      parentBookingId: this.toId(parentBookingId),
      seats,
      guestInfo,
      status: 'pending',
      isOpen: true,
      claimedByBookingId: null,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    };

    try {
      const result = await col.insertOne(doc);
      return { request: { _id: result.insertedId, ...doc }, created: true };
    } catch (err) {
      if (err.code !== 11000) throw err;
      // another open request exists (or a concurrent call just created it): return that one
      const existing = await this.findOpen(userObjectId, eventObjectId, occurrenceStart);
      if (existing) return { request: existing, created: false };
      throw err;
    }
  }

  static async findById(id) {
    try {
      return await this.collection().findOne({ _id: this.toId(id) });
    } catch (e) {
      return null;
    }
  }

  static async findOpen(userId, eventId, occurrenceStart) {
    await this.sweepExpired(userId, eventId, occurrenceStart);
    return await this.collection().findOne(
      {
        userId: this.toId(userId),
        eventId: this.toId(eventId),
        occurrenceStart: occurrenceStart || null,
        status: { $in: OPEN_STATUSES },
      },
      { sort: { createdAt: -1 } }
    );
  }

  /** Latest request of any status (so the app can show "rejected" / "expired"). */
  static async findLatest(userId, eventId, occurrenceStart) {
    return await this.collection().findOne(
      { userId: this.toId(userId), eventId: this.toId(eventId), occurrenceStart: occurrenceStart || null },
      { sort: { createdAt: -1 } }
    );
  }

  static async findPendingByEvent(eventId, limit = 50, skip = 0) {
    return await this.collection()
      .find({ eventId: this.toId(eventId), status: 'pending', expiresAt: { $gt: new Date() } })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();
  }

  /** Atomic transition from one status to another. Returns the updated doc or null. */
  static async transition(id, fromStatuses, set) {
    return await this.collection().findOneAndUpdate(
      { _id: this.toId(id), status: { $in: [].concat(fromStatuses) } },
      { $set: { ...set, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
  }

  static async accept(id, organiserId) {
    return await this.transition(id, 'pending', { status: 'accepted', decidedAt: new Date(), decidedBy: this.toId(organiserId) });
  }

  static async reject(id, organiserId) {
    return await this.transition(id, 'pending', { status: 'rejected', isOpen: false, decidedAt: new Date(), decidedBy: this.toId(organiserId) });
  }

  static async cancel(id) {
    return await this.transition(id, OPEN_STATUSES, { status: 'cancelled', isOpen: false, claimedByBookingId: null });
  }

  static async expire(id) {
    return await this.transition(id, OPEN_STATUSES, { status: 'expired', isOpen: false, claimedByBookingId: null });
  }

  /** One accepted approval pays for one add-on: claim it for this booking (null if already claimed / not accepted). */
  static async claim(id, bookingId) {
    return await this.collection().findOneAndUpdate(
      { _id: this.toId(id), status: 'accepted', claimedByBookingId: null },
      { $set: { claimedByBookingId: this.toId(bookingId), updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
  }

  /** Payment failed / abandoned: the approval can be used again. */
  static async release(id, bookingId) {
    return await this.collection().updateOne(
      { _id: this.toId(id), status: 'accepted', claimedByBookingId: this.toId(bookingId) },
      { $set: { claimedByBookingId: null, updatedAt: new Date() } }
    );
  }

  static async markPaid(id, bookingId) {
    return await this.collection().findOneAndUpdate(
      { _id: this.toId(id), status: 'accepted' },
      { $set: { status: 'paid', isOpen: false, paidBookingId: this.toId(bookingId), claimedByBookingId: this.toId(bookingId), paidAt: new Date(), updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
  }

  static isUsable(request, now = new Date()) {
    return !!request && request.status === 'accepted' && (!request.expiresAt || new Date(request.expiresAt) > now);
  }
}

GuestAddRequest.APPROVAL_TTL_MS = APPROVAL_TTL_MS;
module.exports = GuestAddRequest;
