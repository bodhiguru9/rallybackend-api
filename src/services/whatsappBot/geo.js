/**
 * Small geography helpers for the WhatsApp bot. Distances are straight-line (haversine), computed
 * here in memory: no Google call is made when the bot shows "0.8 km".
 */

const EARTH_RADIUS_KM = 6371;
const toRad = (deg) => (deg * Math.PI) / 180;

/**
 * A usable coordinate pair. (0, 0) is rejected on purpose: the app uses 0 as a placeholder
 * while a place is still being looked up, and it is in the Atlantic, not the UAE.
 */
function validCoord(lat, lng) {
  const a = typeof lat === 'string' && lat.trim() !== '' ? Number(lat) : lat;
  const b = typeof lng === 'string' && lng.trim() !== '' ? Number(lng) : lng;
  if (typeof a !== 'number' || typeof b !== 'number') return null;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (Math.abs(a) > 90 || Math.abs(b) > 180) return null;
  if (a === 0 && b === 0) return null;
  return { lat: a, lng: b };
}

function haversineKm(from, to) {
  const dLat = toRad(to.lat - from.lat);
  const dLng = toRad(to.lng - from.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(from.lat)) * Math.cos(toRad(to.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** "0.8 km", "3.5 km", "12 km" */
function formatKm(km) {
  if (!Number.isFinite(km)) return '';
  return km < 10 ? `${(Math.round(km * 10) / 10).toFixed(1)} km` : `${Math.round(km)} km`;
}

module.exports = { validCoord, haversineKm, formatKm };
