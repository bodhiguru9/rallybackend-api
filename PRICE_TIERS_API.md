# Price tiers API

An event can have several price tiers (early bird, "Learner", "Trained"...). A player books ONE tier per booking
with a quantity. Plan and decisions: `multiple-price-tiers-plan.md` (repo root).

An event with no tiers works exactly as before (single `eventPricePerGuest`).

## Organiser: create / edit an event

`POST /api/events` and `PUT /api/events/:eventId` accept `pricingTiers`. The create call is multipart, so send it as
a JSON string (a real array also works for JSON bodies).

```json
[
  { "name": "Learner", "price": 100, "description": "New to the sport", "spots": 10, "maxPerPerson": 2 },
  { "name": "Early Bird", "kind": "early_bird", "price": 80, "spots": 5, "maxPerPerson": 1, "endsAt": "2026-12-30T18:00:00Z" }
]
```

| field | rules |
|---|---|
| `name` | required, max 40 chars, unique in the event (any case) |
| `price` | AED per seat before VAT, more than 0 |
| `description` | optional, max 120 chars |
| `spots` | whole number 1..1000: this tier's own cap |
| `maxPerPerson` | 1..spots: most seats of this tier one player can hold on the event (own seat + guests, including guests added later) |
| `kind` | `standard` (default) or `early_bird` (set on creation, can't change) |
| `endsAt` | early bird only, optional: must be in the future and before the event starts |
| `tierId` | edits only: the id of an existing tier. Without it (or with an unknown id) the tier is new |
| `status` | edits only: `closed` stops selling and freezes `spots` to what was sold; `active` reopens |

At most 5 tiers. A missing `pricingTiers` leaves tiers alone; `[]` means "no tiers" (back to the single price).

**Derived by the server (what the app sends for these is ignored on a tiered event):**
`eventMaxGuest` = sum of the tier spots, `eventPricePerGuest` = lowest selling tier price, plus `hasTiers`,
`eventPriceMin`, `eventPriceMax`.

**Edit rules:** tiers can be switched on, or all removed, only while the event has no bookings (confirmed, pending
or waitlisted) (`TIERS_LOCKED`). A tier with bookings can't be deleted, only closed (`TIER_HAS_BOOKINGS`). A tier's
spots can't go below what it sold. Validation problems come back as `400 { error: [messages], code: "INVALID_TIERS" }`.

Tiers used on an event are added to the organiser's saved list automatically.

## Saved tiers (reusable)

- `GET /api/pricing-tiers` (organiser) -> `{ data: { tiers: [{ id, name, price, description, lastUsedAt }] } }`, newest use first.
- `DELETE /api/pricing-tiers/:id` (organiser) removes one from the list. Events that used it keep their own copy.

Picking a saved tier copies name, price and description into the event; the app asks for the rest.

## Player: the event page

`GET /api/events/:eventId` adds, for a tiered event:

```json
"hasTiers": true, "eventPriceMin": 80, "eventPriceMax": 100,
"tiers": [
  { "tierId": "t_ab12cd34ef", "name": "Early Bird", "price": 80, "description": null, "kind": "early_bird",
    "status": "low", "spotsLeft": 2, "endsAt": "2026-12-30T18:00:00.000Z", "maxPerPerson": 1, "maxForYou": 1 }
]
```

`status`: `available`, `low` (3 or fewer left, `spotsLeft` is set), `sold_out`, `ended` (early bird past its end date).
Closed tiers are not listed. `maxForYou` is how many more seats THIS player can book of the tier right now (0 when it
can't be bought). The app shows these as they are: nothing needs calculating. The old guests dropdown is not shown
for tiered events.

The organiser also gets `pricingTiers` (every tier as stored, closed ones too, with `sold`). The participant list
carries `tierSeats` per player (`{ tierId: seats }`). `GET /api/bookings/:bookingId/add-guests` returns `tiers` in the
same shape (what a guest can be added in right now, with the player's own `maxForYou`).

Lists and search carry only `hasTiers`, `eventPriceMin`, `eventPriceMax` (equal for a single-price event) and
`eventPricePerGuest` (the lowest price, used by the price filter).

## Booking

Send `tierId` (and `guestsCount` = quantity) on:

- `POST /api/promo-codes/quote` (price preview, same as before plus `tierId`)
- `POST /api/bookings/book-event/:eventId`
- `GET /api/bookings/:bookingId/add-guests?seats=&tierId=` and `POST /api/bookings/:bookingId/add-guests` (body `tierId`):
  guests added later can be in any tier that is available at that moment, with its own price.

The booking stores `tierId`, `tierName`, `unitPrice` (price per seat before VAT at booking time). Editing the tier's
price later never changes it.

A tiered event with no valid `tierId` is refused with `TIER_REQUIRED` everywhere (booking, quote, add-guests, direct
join), including old app builds. A booking that started before an early bird ended is still honoured when payment
completes.

### Error codes (HTTP 400, `{ success:false, error, code }`)

| code | meaning |
|---|---|
| `TIER_REQUIRED` | the event has price tiers and no `tierId` was sent |
| `TIER_NOT_FOUND` / `TIER_CLOSED` | unknown tier / no longer on sale |
| `TIER_ENDED` | early bird is past its end date |
| `TIER_SOLD_OUT` / `TIER_NOT_ENOUGH_SPOTS` | the tier (or the event) has no room / fewer seats than asked (`spotsLeft` in the response) |
| `TIER_LIMIT_PER_PERSON` | over the tier's `maxPerPerson` for this player |

## Guests removed later (backend only, no app screen yet)

Every seat belongs to the tier of the booking that paid for it. Removing a guest (player or organiser) frees that
tier's seat and refunds that seat's share of the booking that paid for it: the price of that tier, not of the
others. 5% VAT is not refundable; a player follows the event's refund policy and the 24h window, an organiser removal
always refunds. See `ADD_GUESTS` in `add-guests-after-booking-plan.md` for the endpoints.
