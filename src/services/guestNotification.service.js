/**
 * Notifications for "add guests after booking": guests added / removed, and the organiser approval round trip.
 *
 * Each function is best-effort and never throws (callers fire-and-forget). In-app notification + push are always
 * attempted; email / WhatsApp go through notifyUser as free-form text (no Twilio template is created for these, so
 * WhatsApp delivery follows the usual 24h-session rule until a template is approved).
 */
const Notification = require('../models/Notification');
const User = require('../models/User');
const { notifyUser } = require('./notification.service');
const { sendPushNotification } = require('./push.service');

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const guestNames = (guests) => (guests || []).map((g) => g && g.name).filter(Boolean).join(', ');

const safe = async (label, fn) => {
  try {
    return await fn();
  } catch (err) {
    console.error(`[GUEST-NOTIFY] ${label} failed:`, err && err.message);
    return null;
  }
};

const push = (user, title, body, data, event = null) => {
  if (!user || !user.fcmToken) return null;
  // eventSeqId first, like every other push, so a tap opens the screen with the same id it gets elsewhere
  const payload = { ...data, ...(event && event.eventId ? { eventSeqId: String(event.eventId) } : {}) };
  return sendPushNotification({ token: user.fcmToken, title, body, data: payload }).catch((err) =>
    console.error(`[GUEST-NOTIFY] push "${title}" failed:`, err.message)
  );
};

const eventData = (event, extra = {}) => ({
  eventId: event && event._id ? event._id.toString() : null,
  eventName: (event && event.eventName) || 'Event',
  ...extra,
});

const emailAndWhatsApp = (user, subject, text) =>
  notifyUser({
    user,
    subject,
    text,
    html: `<p>${text.replace(/\n/g, '<br/>')}</p>`,
    whatsappMessage: text,
    whatsappTemplate: null,
  });

// ─── Guests added: player confirmation ────────────────────────────────────
const sendGuestsAddedPlayerNotification = ({ user, event, booking, guests, totalSeats }) =>
  safe('guests added (player)', async () => {
    const eventName = (event && event.eventName) || 'the event';
    const added = plural(guests.length, 'guest', 'guests');
    const message = `${added} added to your booking for "${eventName}". Your party is now ${totalSeats} ${totalSeats === 1 ? 'spot' : 'spots'}.`;
    await Notification.create(user._id, 'guests_added', 'Guests Added', message, eventData(event, {
      bookingId: booking && (booking._id || booking.bookingId),
      guestsAdded: guests.length,
      totalSeats,
    }));
    push(user, 'Guests added ✅', message, { type: 'guests_added', eventId: event && event._id ? event._id.toString() : '' }, event);
    const names = guestNames(guests);
    await emailAndWhatsApp(user, `Guests added to ${eventName}`, `Hi ${user.fullName || 'there'}, ${message}${names ? `\nGuests: ${names}` : ''}`);
  });

// ─── Guests added: organiser ──────────────────────────────────────────────
const sendGuestsAddedHostNotification = ({ player, event, booking, guests, totalSeats }) =>
  safe('guests added (host)', async () => {
    const hostId = event && (event.creatorId || event.userId);
    if (!hostId) return;
    const eventName = event.eventName || 'your event';
    const playerName = (player && player.fullName) || 'A player';
    const message = `${playerName} added ${plural(guests.length, 'guest', 'guests')} to "${eventName}" (party is now ${totalSeats}).`;
    await Notification.create(hostId, 'guests_added', 'Guests Added', message, eventData(event, {
      bookingId: booking && (booking._id || booking.bookingId),
      playerName,
      playerId: player && (player.userId || player.id),
      guestsAdded: guests.length,
      guestNames: guests.map((g) => g.name).filter(Boolean),
      totalSeats,
    }));
    const host = await User.findById(hostId);
    if (!host) return;
    push(host, 'Guests added', message, { type: 'guests_added', eventId: event._id ? event._id.toString() : '' }, event);
    const names = guestNames(guests);
    await emailAndWhatsApp(host, `Guests added to ${eventName}`, `Hi ${host.fullName || 'there'}, ${message}${names ? `\nGuests: ${names}` : ''}`);
  });

// ─── Guest removed ────────────────────────────────────────────────────────
/** byRole 'player': tell the organiser. byRole 'organiser': tell the player (with the refund outcome). */
const sendGuestRemovedNotification = ({ byRole, player, event, guest, refundMessage, totalSeats }) =>
  safe('guest removed', async () => {
    const eventName = (event && event.eventName) || 'the event';
    const guestLabel = guest && guest.name ? `"${guest.name}"` : 'a guest';
    if (byRole === 'organiser') {
      const message = `${guestLabel} was removed from your booking for "${eventName}" by the organiser.${refundMessage ? ` ${refundMessage}` : ''}`;
      await Notification.create(player._id, 'guest_removed', 'Guest Removed', message, eventData(event, { guestId: guest && guest.guestId, totalSeats }));
      push(player, 'Guest removed', message, { type: 'guest_removed', eventId: event && event._id ? event._id.toString() : '' }, event);
      await emailAndWhatsApp(player, `Guest removed from ${eventName}`, `Hi ${player.fullName || 'there'}, ${message}`);
      return;
    }
    const hostId = event && (event.creatorId || event.userId);
    if (!hostId) return;
    const playerName = (player && player.fullName) || 'A player';
    const message = `${playerName} removed ${guestLabel} from "${eventName}". The spot is open again.`;
    await Notification.create(hostId, 'guest_removed', 'Guest Removed', message, eventData(event, { playerName, guestId: guest && guest.guestId, totalSeats }));
    const host = await User.findById(hostId);
    if (host) {
      push(host, 'Guest removed', message, { type: 'guest_removed', eventId: event._id ? event._id.toString() : '' }, event);
      await emailAndWhatsApp(host, `Guest removed from ${eventName}`, `Hi ${host.fullName || 'there'}, ${message}`);
    }
  });

// ─── Approval: player asks → organiser ────────────────────────────────────
const sendGuestRequestToHostNotification = ({ player, event, request }) =>
  safe('guest request (host)', async () => {
    const hostId = event && (event.creatorId || event.userId);
    if (!hostId) return;
    const eventName = event.eventName || 'your event';
    const playerName = (player && player.fullName) || 'A player';
    const names = guestNames(request.guestInfo);
    const message = `${playerName} wants to add ${plural(request.seats, 'guest', 'guests')} to "${eventName}"${names ? `: ${names}` : ''}. Approve or reject in the Rally app.`;
    await Notification.create(hostId, 'guest_add_request', 'Guest Request', message, eventData(event, {
      requestId: request._id.toString(),
      playerName,
      playerId: player && (player.userId || player.id),
      playerProfilePic: (player && player.profilePic) || null,
      seats: request.seats,
      guestNames: (request.guestInfo || []).map((g) => g.name).filter(Boolean),
      occurrenceStart: request.occurrenceStart || null,
    }));
    const host = await User.findById(hostId);
    if (!host) return;
    push(host, 'Guest request', message, { type: 'guest_add_request', requestId: request._id.toString(), eventId: event._id ? event._id.toString() : '' }, event);
    await emailAndWhatsApp(host, `Guest request for ${eventName}`, `Hi ${host.fullName || 'there'}, ${message}`);
  });

// ─── Approval: organiser decides → player ─────────────────────────────────
const sendGuestRequestDecisionNotification = ({ user, event, request, accepted, autoAdded = false }) =>
  safe('guest request decision', async () => {
    const eventName = (event && event.eventName) || 'the event';
    const type = accepted ? 'guest_add_request_accepted' : 'guest_add_request_rejected';
    const message = accepted
      ? `Your request to add ${plural(request.seats, 'guest', 'guests')} to "${eventName}" was approved.${autoAdded ? ' The guests have been added to your booking.' : ' Open the app to finish adding them.'}`
      : `Your request to add ${plural(request.seats, 'guest', 'guests')} to "${eventName}" was not approved.`;
    await Notification.create(user._id, type, accepted ? 'Guests Approved' : 'Guests Not Approved', message, eventData(event, {
      requestId: request._id.toString(),
      seats: request.seats,
      expiresAt: request.expiresAt || null,
    }));
    push(user, accepted ? 'Guests approved ✅' : 'Guests not approved', message, { type, requestId: request._id.toString(), eventId: event && event._id ? event._id.toString() : '' }, event);
    await emailAndWhatsApp(user, `Guest request for ${eventName}`, `Hi ${user.fullName || 'there'}, ${message}`);
  });

module.exports = {
  sendGuestsAddedPlayerNotification,
  sendGuestsAddedHostNotification,
  sendGuestRemovedNotification,
  sendGuestRequestToHostNotification,
  sendGuestRequestDecisionNotification,
};
