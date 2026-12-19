const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');
const { findEventById } = require('../utils/eventHelper');

/**
 * EventJoin Model
 * Handles users joining events
 */
class EventJoin {

  static normalizeOccurrence(value) {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString();
}
  /**
   * Join an event
   */
  static async join(userId, eventId, occurrenceStart = null, extraData = {}) {
    console.log(`[EventJoin.join Debug] userId: ${userId}, eventId: ${eventId}, extraData keys: ${Object.keys(extraData)}, guestInfo present: ${!!extraData.guestInfo}, guestInfo length: ${Array.isArray(extraData.guestInfo) ? extraData.guestInfo.length : 'N/A'}`);
    const db = getDB();
const joinsCollection = db.collection('eventJoins');

const normalizedOccurrenceStart = this.normalizeOccurrence(occurrenceStart);
const normalizedOccurrenceEnd = extraData.occurrenceEnd
  ? this.normalizeOccurrence(extraData.occurrenceEnd)
  : null;

// guestsCount = player (1) + additional guests. Minimum 1.
const guestsCount = (extraData.guestsCount && Number.isInteger(extraData.guestsCount) && extraData.guestsCount >= 1)
  ? extraData.guestsCount
  : 1;

const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
const eventObjectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;

// Check if already joined for this specific occurrence
const existing = await joinsCollection.findOne({
  userId: userObjectId,
  eventId: eventObjectId,
  occurrenceStart: normalizedOccurrenceStart,
});

if (existing) {
  throw new Error('Already joined this occurrence');
}

// Opt-in atomic capacity guard (prevents overbooking under concurrency). Enabled by
// passing extraData.capacityLimit (= eventMaxGuest). We RESERVE a seat BEFORE inserting,
// via an atomic conditional $inc on a per-occurrence counter (see _reserveSeats). MongoDB
// serializes that per-document, so at most `capacityLimit` seats can ever be reserved →
// no overbooking, no matter how many requests race. Callers that don't pass capacityLimit
// skip this entirely (unchanged behaviour).
const capacityLimit = Number(extraData.capacityLimit);
const guardEnabled = Number.isFinite(capacityLimit) && capacityLimit > 0;
if (guardEnabled) {
  const reserved = await this._reserveSeats(eventObjectId, normalizedOccurrenceStart, guestsCount, capacityLimit);
  if (!reserved) {
    const err = new Error('Event is full. All spots have been booked.');
    err.code = 'EVENT_FULL';
    throw err;
  }
}

const now = new Date();
let result;
try {
  result = await joinsCollection.insertOne({
    userId: userObjectId,
    eventId: eventObjectId,
    parentEventId: extraData.parentEventId || null,
    occurrenceStart: normalizedOccurrenceStart,
    occurrenceEnd: normalizedOccurrenceEnd,
    guestsCount: guestsCount,
    guestInfo: Array.isArray(extraData.guestInfo) ? extraData.guestInfo : [],
    joinedAt: now,
  });
} catch (insertErr) {
  // Insert failed (e.g. unique-index duplicate join) → release the seat we reserved.
  if (guardEnabled) await this._releaseSeats(eventObjectId, normalizedOccurrenceStart, guestsCount);
  throw insertErr;
}

// Increment event attendee count by the full party size (player + guests)
const Event = require('./Event');
await Event.updateAttendeeCount(eventId, guestsCount);

return result.insertedId;
  }

  /**
   * Atomically reserve `guestsCount` seats for an occurrence, returning true if reserved
   * or false if it would exceed `capacityLimit`. Uses a per-occurrence counter document in
   * the `eventOccupancy` collection; the conditional `findOneAndUpdate` is atomic per
   * document, so concurrent callers can never reserve beyond capacity. The counter is
   * created lazily, seeded from the current real participant count.
   */
  static async _reserveSeats(eventObjectId, normalizedOccurrenceStart, guestsCount, capacityLimit) {
    const db = getDB();
    const col = db.collection('eventOccupancy');
    const key = `${eventObjectId.toString()}|${normalizedOccurrenceStart === null ? 'null' : normalizedOccurrenceStart}`;

    const incIfRoom = () => col.findOneAndUpdate(
      { _id: key, reserved: { $lte: capacityLimit - guestsCount } },
      { $inc: { reserved: guestsCount } },
      { returnDocument: 'after' }
    );

    // Fast path: counter exists and has room.
    let doc = await incIfRoom();
    if (doc) return true;

    // Counter may not exist yet → seed it from the current real participant count.
    const current = await this.getParticipantCount(eventObjectId, normalizedOccurrenceStart);
    if (current + guestsCount > capacityLimit) return false; // already full
    try {
      await col.insertOne({ _id: key, reserved: current + guestsCount });
      return true;
    } catch (e) {
      if (e.code === 11000) {
        doc = await incIfRoom(); // created concurrently → retry the atomic reserve
        return !!doc;
      }
      throw e;
    }
  }

  /** Release previously-reserved seats for an occurrence (floored at 0). No-op if no counter. */
  static async _releaseSeats(eventObjectId, normalizedOccurrenceStart, guestsCount) {
    const db = getDB();
    const col = db.collection('eventOccupancy');
    const key = `${eventObjectId.toString()}|${normalizedOccurrenceStart === null ? 'null' : normalizedOccurrenceStart}`;
    await col.updateOne(
      { _id: key },
      [{ $set: { reserved: { $max: [0, { $subtract: [{ $ifNull: ['$reserved', 0] }, guestsCount] }] } } }]
    );
  }

  /**
   * Leave an event
   */
  static async leave(userId, eventId, occurrenceStart = null) {
    const db = getDB();
    const joinsCollection = db.collection('eventJoins');

    const normalizedOccurrenceStart = this.normalizeOccurrence(occurrenceStart);
    const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
    const eventObjectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;

    const query = {
      userId: userObjectId,
      eventId: eventObjectId,
    };
    if (normalizedOccurrenceStart !== null) {
      query.occurrenceStart = normalizedOccurrenceStart;
    }

    // Read the join record first so we know how many seats to free
    const joinRecord = await joinsCollection.findOne(query);

    const result = await joinsCollection.deleteOne(query);

    if (result.deletedCount > 0) {
      // Decrement by the party size stored in the join record (default 1 for old records)
      const seatsToFree = (joinRecord && joinRecord.guestsCount >= 1) ? joinRecord.guestsCount : 1;
      const Event = require('./Event');
      await Event.updateAttendeeCount(eventId, -seatsToFree);
      // Release the reserved seat(s) from the per-occurrence capacity counter (no-op if none).
      const occToRelease = (joinRecord && joinRecord.occurrenceStart !== undefined) ? joinRecord.occurrenceStart : normalizedOccurrenceStart;
      await this._releaseSeats(eventObjectId, occToRelease, seatsToFree);
    }

    return result.deletedCount > 0;
  }

  /**
   * Remove user from event (admin/creator only)
   */
  static async removeUser(eventId, userIdToRemove, occurrenceStart = null) {
    const db = getDB();
    const joinsCollection = db.collection('eventJoins');

    const normalizedOccurrenceStart = this.normalizeOccurrence(occurrenceStart);
    const userObjectId = typeof userIdToRemove === 'string' ? new ObjectId(userIdToRemove) : userIdToRemove;
    const eventObjectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;

    const query = {
      userId: userObjectId,
      eventId: eventObjectId,
    };
    if (normalizedOccurrenceStart !== null) {
      query.occurrenceStart = normalizedOccurrenceStart;
    }

    // Read the join record first so we know how many seats to free
    const joinRecord = await joinsCollection.findOne(query);

    const result = await joinsCollection.deleteOne(query);

    if (result.deletedCount > 0) {
      // Decrement by the party size stored in the join record (default 1 for old records)
      const seatsToFree = (joinRecord && joinRecord.guestsCount >= 1) ? joinRecord.guestsCount : 1;
      const Event = require('./Event');
      await Event.updateAttendeeCount(eventId, -seatsToFree);
      // Release the reserved seat(s) from the per-occurrence capacity counter (no-op if none).
      const occToRelease = (joinRecord && joinRecord.occurrenceStart !== undefined) ? joinRecord.occurrenceStart : normalizedOccurrenceStart;
      await this._releaseSeats(eventObjectId, occToRelease, seatsToFree);
    }

    return result.deletedCount > 0;
  }

  /**
   * Check if user has joined event
   */
  /**
   * Check if user has joined an event
   * @param {string|ObjectId} userId - User ID (MongoDB ObjectId)
   * @param {string} eventId - Event ID (sequential eventId like "E1" or MongoDB ObjectId)
   */
 static async hasJoined(userId, eventId, occurrenceStart = null) {
  const db = getDB();
  const joinsCollection = db.collection('eventJoins');

  const normalizedOccurrenceStart = this.normalizeOccurrence(occurrenceStart);

  let eventObjectId;
  if (typeof eventId === 'object' && eventId instanceof ObjectId) {
    eventObjectId = eventId;
  } else if (ObjectId.isValid(eventId)) {
    eventObjectId = new ObjectId(eventId);
  } else {
    const event = await findEventById(eventId);
    if (!event) {
      return false;
    }
    eventObjectId = event._id;
  }

  const query = {
    userId: typeof userId === 'string' ? new ObjectId(userId) : userId,
    eventId: eventObjectId,
  };
  if (normalizedOccurrenceStart !== null) {
    query.occurrenceStart = normalizedOccurrenceStart;
  }

  const join = await joinsCollection.findOne(query);

  return !!join;
}

  /**
   * Get all users who joined an event
   */
 static async getEventParticipants(eventId, occurrenceStart = null, limit = 100, skip = 0) {
    const db = getDB();
    const joinsCollection = db.collection('eventJoins');
    const usersCollection = db.collection('users');
    const paymentsCollection = db.collection('payments');
    const normalizedOccurrenceStart = this.normalizeOccurrence(occurrenceStart);

    let objectId;
    try {
      objectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;
    } catch (error) {
      return [];
    }

    const query = { eventId: objectId };
    if (normalizedOccurrenceStart !== null) {
      query.occurrenceStart = normalizedOccurrenceStart;
    }

    const joins = await joinsCollection
      .find(query)
      .sort({ joinedAt: -1 })
      .limit(limit)
      .skip(skip)
      .toArray();

    const userIds = joins.map((j) => j.userId);

    if (userIds.length === 0) {
      return [];
    }

    const users = await usersCollection.find({ _id: { $in: userIds } }).toArray();

    const userObjectIds = users.map((u) => u._id);
    const userObjectIdStrings = users.map((u) => u._id.toString());
    const userSequentialIds = users.map((u) => u.userId).filter((id) => id !== undefined && id !== null);
    const userSequentialStrings = userSequentialIds.map((id) => String(id));
    const allUserIds = Array.from(new Set([
      ...userObjectIds,
      ...userObjectIdStrings,
      ...userSequentialIds,
      ...userSequentialStrings,
    ]));

    const eventIds = [objectId, objectId.toString()];

    // Query payments flexibly without strict occurrenceStart filter to ensure no payment is missed
    const payments = await paymentsCollection
      .find({
        eventId: { $in: eventIds },
        userId: { $in: allUserIds },
        status: { $in: ['success', 'succeeded', 'paid', 'booked'] },
      })
      .sort({ createdAt: -1 })
      .toArray();

    const bookingsCollection = db.collection('bookings');
    const bookings = await bookingsCollection
      .find({
        eventId: { $in: eventIds },
        userId: { $in: allUserIds },
        status: { $in: ['booked', 'confirmed', 'success', 'paid'] },
      })
      .sort({ createdAt: -1 })
      .toArray();

    return Promise.all(users.map(async (user) => {
      const matchesUser = (item) =>
        item.userId?.toString() === user._id.toString() || String(item.userId) === String(user.userId);

      let joinRecord = joins.find(matchesUser);

      let userPayment = null;
      let userBooking = null;
      if (normalizedOccurrenceStart !== null) {
        userPayment = payments.find(
          (p) => p.kind !== 'addon' && matchesUser(p) && this.normalizeOccurrence(p.occurrenceStart || p.occurrenceDate) === normalizedOccurrenceStart
        );
        userBooking = bookings.find(
          (b) => b.kind !== 'addon' && matchesUser(b) && this.normalizeOccurrence(b.occurrenceStart || b.occurrenceDate) === normalizedOccurrenceStart
        );
      }
      if (!userPayment) {
        userPayment = payments.find(
          (p) => p.kind !== 'addon' && matchesUser(p) && (!normalizedOccurrenceStart || (!p.occurrenceStart && !p.occurrenceDate))
        );
      }
      if (!userBooking) {
        userBooking = bookings.find(
          (b) => b.kind !== 'addon' && matchesUser(b) && (!normalizedOccurrenceStart || (!b.occurrenceStart && !b.occurrenceDate))
        );
      }

      // Organisers remove a specific guest by id, so a party with guests needs a ledger: joins made before
      // "add guests after booking" get theirs here, the first time the participant list is read.
      if (joinRecord && !Array.isArray(joinRecord.guests) && joinRecord.guestsCount > 1) {
        try {
          joinRecord = (await this.ensureGuestLedger(joinRecord, userBooking ? userBooking._id : null)) || joinRecord;
        } catch (ledgerErr) {
          console.error('getEventParticipants: guest ledger migration failed:', ledgerErr.message);
        }
      }

      const primaryPaidAmount =
        (userPayment && (userPayment.finalAmount ?? userPayment.amount)) ??
        (userBooking && (userBooking.finalAmount ?? userBooking.amount)) ??
        joinRecord?.paidAmount ??
        joinRecord?.amountPaid ??
        null;
      // Guests added after booking are paid by separate add-on bookings; the organiser sees one total.
      const addOnPaid = bookings
        .filter((b) => b.kind === 'addon' && matchesUser(b) &&
          this.normalizeOccurrence(b.occurrenceStart || b.occurrenceDate) === normalizedOccurrenceStart)
        .reduce((sum, b) => sum + Number(b.finalAmount ?? b.amount ?? 0), 0);
      const resolvedPaidAmount = primaryPaidAmount === null && addOnPaid === 0
        ? null
        : Math.round((Number(primaryPaidAmount || 0) + addOnPaid) * 100) / 100;

      return {
        userId: user.userId,
        userType: user.userType,
        email: user.email,
        mobileNumber: user.mobileNumber,
        profilePic: user.profilePic,
        ...(user.userType === 'player' && {
          fullName: user.fullName,
          dob: user.dob,
          gender: user.gender,
          sport1: user.sport1,
          sport2: user.sport2,
        }),
        ...(user.userType === 'organiser' && {
          fullName: user.fullName,
          communityName: user.communityName,
          yourCity: user.yourCity,
        }),
        joinedAt: joinRecord?.joinedAt,
        // guestsCount: how many seats this participant occupies (1 = just themselves)
        guestsCount: (joinRecord && joinRecord.guestsCount >= 1) ? joinRecord.guestsCount : 1,
        guestInfo: joinRecord?.guestInfo || [],
        // Active guests with ids, so an organiser can remove / edit one (additive field)
        guests: (joinRecord?.guests || [])
          .filter((g) => g.status === 'active')
          .map((g) => ({ guestId: g.guestId, name: g.name || null, phone: g.phone || null, addedAt: g.addedAt || null })),
        paidAmount: resolvedPaidAmount,
      };
    }));
  }

  /**
   * Get participant count for event
   */
  static async getParticipantCount(eventId, occurrenceStart = null) {
    const db = getDB();
    const joinsCollection = db.collection('eventJoins');
    const normalizedOccurrenceStart = this.normalizeOccurrence(occurrenceStart);

    let objectId;
    try {
      objectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;
    } catch (error) {
      return 0;
    }

    // Sum guestsCount across all join records to get total occupied seats.
    // Old records without guestsCount are treated as 1 via $ifNull.
    const match = { eventId: objectId };
    if (normalizedOccurrenceStart !== null) {
      match.occurrenceStart = normalizedOccurrenceStart;
    }

    const agg = await joinsCollection.aggregate([
      { $match: match },
      {
        $group: {
          _id: { userId: '$userId' },
          guestsCount: { $max: { $ifNull: ['$guestsCount', 1] } }
        }
      },
      { $group: { _id: null, total: { $sum: '$guestsCount' } } },
    ]).toArray();

    return agg.length > 0 ? agg[0].total : 0;
  }

  /**
   * Get all events a user has joined
   * @param {string|ObjectId} userId - User ID (MongoDB ObjectId)
   * @param {number} limit - Maximum number of results
   * @param {number} skip - Number of results to skip
   * @returns {Promise<Array>} Array of event objects
   */
  static async getUserJoinedEvents(userId, limit = 100, skip = 0) {
    const db = getDB();
    const joinsCollection = db.collection('eventJoins');
    const eventsCollection = db.collection('events');

    const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;

    // Get all joins for this user
    const joins = await joinsCollection
      .find({ userId: userObjectId })
      .sort({ joinedAt: -1 })
      .limit(limit)
      .skip(skip)
      .toArray();

    if (joins.length === 0) {
      return [];
    }

    

    // Get event IDs
    const eventIds = joins.map(j => j.eventId);

    // Get all events
    const events = await eventsCollection
      .find({ _id: { $in: eventIds } })
      .toArray();

    // Map events with join info
    return events.map(event => {
      const isNonRecurring = !event.eventFrequency || !Array.isArray(event.eventFrequency) || event.eventFrequency.length === 0;
      const eventJoins = joins.filter(j => j.eventId.toString() === event._id.toString());
      return {
        ...event,
        joinedOccurrences: eventJoins.map(j => ({
          joinedAt: j.joinedAt,
          occurrenceStart: isNonRecurring ? (event.eventDateTime || j.occurrenceStart || null) : (j.occurrenceStart || null),
          occurrenceEnd: isNonRecurring ? (event.eventEndDateTime || j.occurrenceEnd || null) : (j.occurrenceEnd || null),
          parentEventId: j.parentEventId || null,
          guestsCount: (j.guestsCount >= 1) ? j.guestsCount : 1,
        })),
      };
    });
  }

  /**
 * Get ALL participant userIds (ObjectId list) for an event
 * (used for organiser manual broadcast)
 */
static async getAllParticipantUserIds(eventObjectId, occurrenceStart = null) {
  const db = getDB();
  const joinsCollection = db.collection('eventJoins');
  const normalizedOccurrenceStart = this.normalizeOccurrence(occurrenceStart);

  let objectId;
  try {
    objectId = typeof eventObjectId === 'string' ? new ObjectId(eventObjectId) : eventObjectId;
  } catch (error) {
    return [];
  }

  const query = { eventId: objectId };
  if (normalizedOccurrenceStart !== null) {
    query.occurrenceStart = normalizedOccurrenceStart;
  }

  const userIds = await joinsCollection.distinct('userId', query);
  return userIds || [];
}

  // ─── Guest ledger (add guests after booking) ───────────────────────────────
  //
  // A player has exactly ONE join per occurrence (unique index), so guests added later are folded into that
  // join: `guestsCount` (player + active guests) goes up and each seat gets a ledger entry in `guests`:
  //   { guestId, bookingId, name, phone, status: 'active'|'removed', addedAt, removedAt, removedBy, removedByRole }
  // `bookingId` is the booking that PAID for that seat (the primary booking for the original guests, an add-on
  // booking for later ones), which is what lets a removal refund the right payment.
  // `guestInfo` is kept as a derived view (named, active guests) so every existing reader keeps working.

  static _ledgerFilter(userObjectId, eventObjectId, normalizedOccurrenceStart) {
    return {
      userId: userObjectId,
      eventId: eventObjectId,
      occurrenceStart: normalizedOccurrenceStart,
    };
  }

  /** Mongo expression: guestInfo = named, active ledger guests. Pipeline-update only. */
  static _activeGuestInfoExpr() {
    return {
      $map: {
        input: {
          $filter: {
            input: { $ifNull: ['$guests', []] },
            as: 'g',
            cond: {
              $and: [
                { $eq: ['$$g.status', 'active'] },
                { $gt: [{ $strLenCP: { $toString: { $ifNull: ['$$g.name', ''] } } }, 0] },
              ],
            },
          },
        },
        as: 'g',
        in: { name: '$$g.name', phone: '$$g.phone' },
      },
    };
  }

  static async getJoin(userId, eventId, occurrenceStart = null) {
    const db = getDB();
    const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
    const eventObjectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;
    return await db.collection('eventJoins').findOne(
      this._ledgerFilter(userObjectId, eventObjectId, this.normalizeOccurrence(occurrenceStart))
    );
  }

  /**
   * Make sure a join has a guest ledger. Joins made before this feature only have `guestsCount` (+ optional
   * `guestInfo`), so one placeholder entry per extra seat is created, owned by the primary booking that paid
   * for them. Safe to call repeatedly and concurrently (conditional on `guests` not existing yet).
   * @returns the up-to-date join document (or null if it does not exist)
   */
  static async ensureGuestLedger(join, primaryBookingId = null) {
    if (!join) return null;
    if (Array.isArray(join.guests)) return join;

    const db = getDB();
    const total = Number.isInteger(join.guestsCount) && join.guestsCount >= 1 ? join.guestsCount : 1;
    const named = Array.isArray(join.guestInfo) ? join.guestInfo : [];
    const owner = primaryBookingId
      ? (typeof primaryBookingId === 'string' ? new ObjectId(primaryBookingId) : primaryBookingId)
      : null;

    const guests = [];
    for (let i = 0; i < total - 1; i += 1) {
      const info = named[i] || {};
      guests.push({
        guestId: new ObjectId().toString(),
        bookingId: owner,
        name: info.name ? String(info.name) : null,
        phone: info.phone || info.contact || null,
        status: 'active',
        addedAt: join.joinedAt || new Date(),
        legacy: true,
      });
    }

    await db.collection('eventJoins').updateOne(
      { _id: join._id, guests: { $exists: false } },
      { $set: { guests } }
    );
    return await db.collection('eventJoins').findOne({ _id: join._id });
  }

  /**
   * Add guests to an existing join (the player already holds a seat). Idempotent per paying booking:
   * calling it twice for the same `bookingId` adds the seats once.
   *
   * Seats are reserved through the same atomic per-occurrence counter as `join` (delta only), so concurrent
   * add-ons and joins can never exceed `capacityLimit`.
   *
   * @param {Object} opts { bookingId, primaryBookingId, guests: [{ name, phone, pricePaid }], capacityLimit }
   * @returns {Promise<{ applied: boolean, reason?: string, join?: Object, guests?: Array }>}
   * @throws Error with code 'EVENT_FULL' when the seats do not fit
   */
  static async addGuests(userId, eventId, occurrenceStart, opts = {}) {
    const db = getDB();
    const col = db.collection('eventJoins');

    const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
    const eventObjectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;
    const occ = this.normalizeOccurrence(occurrenceStart);
    const bookingObjectId = typeof opts.bookingId === 'string' ? new ObjectId(opts.bookingId) : opts.bookingId;
    const incoming = Array.isArray(opts.guests) ? opts.guests : [];
    const seats = incoming.length;
    if (seats < 1) {
      return { applied: false, reason: 'no_guests' };
    }

    let join = await col.findOne(this._ledgerFilter(userObjectId, eventObjectId, occ));
    if (!join) {
      return { applied: false, reason: 'no_join' };
    }
    join = await this.ensureGuestLedger(join, opts.primaryBookingId || null);

    if ((join.guests || []).some((g) => g.bookingId && String(g.bookingId) === String(bookingObjectId))) {
      return { applied: false, reason: 'already_applied', join };
    }

    const capacityLimit = Number(opts.capacityLimit);
    const guardEnabled = Number.isFinite(capacityLimit) && capacityLimit > 0;
    if (guardEnabled) {
      const reserved = await this._reserveSeats(eventObjectId, occ, seats, capacityLimit);
      if (!reserved) {
        // A concurrent confirm of THIS booking (webhook + verifyPayment) may have just taken the seats: that is
        // "already applied", not "full" (reporting full would wrongly auto-refund a paid booking).
        const again = await col.findOne(this._ledgerFilter(userObjectId, eventObjectId, occ));
        if (again && (again.guests || []).some((g) => g.bookingId && String(g.bookingId) === String(bookingObjectId))) {
          return { applied: false, reason: 'already_applied', join: again };
        }
        const err = new Error('Event is full. All spots have been booked.');
        err.code = 'EVENT_FULL';
        throw err;
      }
    }

    const now = new Date();
    const newGuests = incoming.map((g) => ({
      guestId: new ObjectId().toString(),
      bookingId: bookingObjectId,
      name: g.name ? String(g.name).trim() : null,
      phone: g.phone ? String(g.phone).trim() : null,
      pricePaid: g.pricePaid !== undefined ? g.pricePaid : null,
      status: 'active',
      addedAt: now,
    }));

    let updated;
    try {
      // $literal: guest names are user input and must never be read as field paths / operators in a pipeline.
      updated = await col.findOneAndUpdate(
        { ...this._ledgerFilter(userObjectId, eventObjectId, occ), 'guests.bookingId': { $ne: bookingObjectId } },
        [
          {
            $set: {
              guests: { $concatArrays: [{ $ifNull: ['$guests', []] }, { $literal: newGuests }] },
              guestsCount: { $add: [{ $ifNull: ['$guestsCount', 1] }, seats] },
            },
          },
          { $set: { guestInfo: this._activeGuestInfoExpr() } },
        ],
        { returnDocument: 'after' }
      );
    } catch (err) {
      if (guardEnabled) await this._releaseSeats(eventObjectId, occ, seats);
      throw err;
    }

    if (!updated) {
      // Another caller applied this booking between our check and the update.
      if (guardEnabled) await this._releaseSeats(eventObjectId, occ, seats);
      return { applied: false, reason: 'already_applied' };
    }

    const Event = require('./Event');
    await Event.updateAttendeeCount(eventId, seats);
    return { applied: true, join: updated, guests: newGuests };
  }

  /**
   * Remove ONE active guest from a join and free its seat. Atomic on the guest's status, so two concurrent
   * removals of the same guest cannot both succeed (and so cannot both refund).
   * @returns {Promise<{ removed: boolean, guest?: Object, join?: Object }>}
   */
  static async removeGuest(userId, eventId, occurrenceStart, guestId, { removedBy = null, removedByRole = 'player' } = {}) {
    const db = getDB();
    const col = db.collection('eventJoins');
    const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
    const eventObjectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;
    const occ = this.normalizeOccurrence(occurrenceStart);
    const gid = String(guestId);
    const now = new Date();

    const before = await col.findOneAndUpdate(
      {
        ...this._ledgerFilter(userObjectId, eventObjectId, occ),
        guests: { $elemMatch: { guestId: gid, status: 'active' } },
      },
      [
        {
          $set: {
            guests: {
              $map: {
                input: '$guests',
                as: 'g',
                in: {
                  $cond: [
                    { $and: [{ $eq: ['$$g.guestId', { $literal: gid }] }, { $eq: ['$$g.status', 'active'] }] },
                    {
                      $mergeObjects: [
                        '$$g',
                        {
                          status: 'removed',
                          removedAt: { $literal: now },
                          removedBy: { $literal: removedBy },
                          removedByRole: { $literal: removedByRole },
                        },
                      ],
                    },
                    '$$g',
                  ],
                },
              },
            },
            // the player's own seat can never be removed this way
            guestsCount: { $max: [1, { $subtract: [{ $ifNull: ['$guestsCount', 1] }, 1] }] },
          },
        },
        { $set: { guestInfo: this._activeGuestInfoExpr() } },
      ],
      { returnDocument: 'before' }
    );

    if (!before) return { removed: false };

    const guest = (before.guests || []).find((g) => g.guestId === gid) || null;
    await this._releaseSeats(eventObjectId, occ, 1);
    const Event = require('./Event');
    await Event.updateAttendeeCount(eventId, -1);
    return { removed: true, guest, join: before };
  }

  /** Edit one active guest's name / phone (no money involved). */
  static async updateGuest(userId, eventId, occurrenceStart, guestId, { name, phone } = {}) {
    const db = getDB();
    const col = db.collection('eventJoins');
    const userObjectId = typeof userId === 'string' ? new ObjectId(userId) : userId;
    const eventObjectId = typeof eventId === 'string' ? new ObjectId(eventId) : eventId;
    const occ = this.normalizeOccurrence(occurrenceStart);

    const set = {};
    if (name !== undefined) set['guests.$[g].name'] = name === null ? null : String(name).trim();
    if (phone !== undefined) set['guests.$[g].phone'] = phone === null || phone === '' ? null : String(phone).trim();
    if (Object.keys(set).length === 0) return null;

    const res = await col.findOneAndUpdate(
      {
        ...this._ledgerFilter(userObjectId, eventObjectId, occ),
        guests: { $elemMatch: { guestId: String(guestId), status: 'active' } },
      },
      { $set: set },
      { arrayFilters: [{ 'g.guestId': String(guestId), 'g.status': 'active' }], returnDocument: 'after' }
    );
    if (!res) return null;

    return await col.findOneAndUpdate(
      { _id: res._id },
      [{ $set: { guestInfo: this._activeGuestInfoExpr() } }],
      { returnDocument: 'after' }
    );
  }

  /**
   * Create database indexes for event joins operations
   */
  static async createIndexes() {
    try {
      const db = getDB();
      const col = db.collection('eventJoins');
      // Compound index for capacity checks
      await col.createIndex({ eventId: 1, occurrenceStart: 1 });
      // Unique compound index for join state
      await col.createIndex({ userId: 1, eventId: 1, occurrenceStart: 1 }, { unique: true });
    } catch (error) {
      console.error('⚠️ Failed to create EventJoin indexes:', error.message);
    }
  }
}

module.exports = EventJoin;

