/**
 * Which of the organiser's saved sponsors and WhatsApp groups an event displays.
 *
 * The event stores ids only; the sponsors and groups themselves stay on the organiser's user document
 * (managed by /api/users/:id/sponsors and /api/users/:id/whatsapp-groups).
 *
 * `whatsappGroupIds` has two different empty states:
 *   - missing / null: the event was made before per-event selection (or by an older app), show all groups
 *   - []: the organiser chose to show none
 */
const MAX_SELECTED_PER_EVENT = 2;

const FIELDS = [
  { key: 'sponsorIds', source: 'sponsors', label: 'sponsors' },
  { key: 'whatsappGroupIds', source: 'whatsappGroups', label: 'WhatsApp groups' },
];

/**
 * Parse an id list from a request body. Multipart requests send it as a JSON string (an empty array
 * would otherwise vanish), JSON requests may send a real array, and a single bare id is accepted too.
 * @returns {string[]|undefined|null} undefined when absent, null when unparseable
 */
const parseIdList = (raw) => {
  if (raw === undefined || raw === null) {return undefined;}

  let value = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      try {
        value = JSON.parse(trimmed);
      } catch (e) {
        return null;
      }
    } else {
      value = trimmed ? [trimmed] : [];
    }
  }

  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) {return null;}
  return [...new Set(value)];
};

/**
 * Normalise the selection fields on a create/update body, in place.
 * Ids that are not on the organiser's profile (for example a sponsor deleted since the form was opened)
 * are dropped. A field that is absent from the body stays absent.
 * @returns {string|null} an error message, or null when the body is valid
 */
const applyEventSelections = (body, organiser) => {
  for (const { key, source, label } of FIELDS) {
    if (!(key in body)) {continue;}

    const ids = parseIdList(body[key]);
    if (ids === undefined) {
      delete body[key];
      continue;
    }
    if (ids === null) {return `${key} must be a list of ids`;}

    const owned = new Set(((organiser && organiser[source]) || []).map((item) => item.id));
    const kept = ids.filter((id) => owned.has(id));
    if (kept.length > MAX_SELECTED_PER_EVENT) {
      return `You can show up to ${MAX_SELECTED_PER_EVENT} ${label} on an event`;
    }
    body[key] = kept;
  }
  return null;
};

/**
 * The sponsors an event displays, in the order the organiser ticked them.
 * Only these become public; the rest of the organiser's list stays behind login.
 */
const resolveEventSponsors = (event, organiser) => {
  const ids = Array.isArray(event.sponsorIds) ? event.sponsorIds : [];
  if (ids.length === 0 || !organiser) {return [];}

  const saved = organiser.sponsors || [];
  return ids
    .map((id) => saved.find((sponsor) => sponsor.id === id))
    .filter(Boolean)
    .map((sponsor) => ({
      id: sponsor.id,
      title: sponsor.title,
      instagram: sponsor.instagram || null,
      description: sponsor.description || null,
      image: sponsor.image || null,
      link: sponsor.link || null,
    }));
};

module.exports = {
  MAX_SELECTED_PER_EVENT,
  parseIdList,
  applyEventSelections,
  resolveEventSponsors,
};
