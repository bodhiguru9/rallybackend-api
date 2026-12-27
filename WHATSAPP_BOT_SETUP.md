# WhatsApp events bot (Twilio + OpenAI)

Phase 1: people message Rally's WhatsApp number and find events. Lists and buttons for browsing, plain typing for
anything else, voice notes, shared locations. **Booking is always a link** to the event page; the bot never touches
an account or a booking.

Phase 2 (not built): the messages the bot sends first (alerts, weekly digest, game-day reminder, rebook) and
"Can't make it". Those need approved WhatsApp templates and a phone-number-to-user lookup.

## What the person sees

| They do | Bot does | OpenAI? |
|---|---|---|
| Says Hi | List of every sport with an upcoming event (this month first, later ones marked), plus a line naming them and saying other sports aren't active | no |
| Taps a sport | Soonest 3 sessions with links, buttons: More sessions / By organiser / Near me | no |
| Taps By organiser, then one | Organisers (most sessions first), then that organiser's sessions | no |
| Types `tomorrow`, `football`, `more` | Same sport, new day / that sport / next page | no (rules) |
| Types `badminton near al barsha after 7` | The search, echoing the filters it understood | one call |
| Asks for "near me" | Asks for a location once, then lists nearest first with km | no |
| Sends a location pin | Remembered for 24 hours (`forget my location` deletes it) | no |
| Sends a voice note | Transcribed, echoed ("Got it: ..."), then the same as typing | transcription + one call |
| Searches and nothing matches | Never "no events": widens (any time, other area, any price) and shows the closest games | no |

Files: `src/services/whatsappBot/` (`engine.js` conversation, `intent.js` rule parsing, `llm.js` the two OpenAI
calls, `eventQuery.js` public-only event queries, `templates.js` + `sender.js` interactive messages,
`typing.js`, `media.js`, `geo.js`, `format.js`, `dubaiTime.js`, `state.js`, `dailyLimit.js`), `src/controllers/whatsappBot/webhook.controller.js`.

## Speed

The webhook answers Twilio immediately and replies afterwards through the Messages API.

- Taps and buttons carry an id (`sport:padel`), so they cost one Mongo query and one send: no OpenAI.
- Typed text: rules first; only longer messages make **one** OpenAI call that returns filters as JSON (8 s timeout, no
  retries). If it fails, the built-in parser answers. The reply text is built by code, not written by the model.
- The "typing..." indicator (Twilio Typing Indicators, public beta) is fired the moment a message arrives and never awaited.
- Sport counts are cached for 60 s.
- `WHATSAPP_DEBUG=on` logs `[wa] <kind> total=...ms {load, work, sendAndSave}` per message and which interactive
  fields Twilio sent (names only, no phone numbers or message text). The local runner turns it on.

## Set up

1. **Environment** (`.env`, and Elastic Beanstalk's environment properties in production):

   | Variable | Notes |
   |---|---|
   | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | already set; the token verifies `X-Twilio-Signature`, the SID/token send replies |
   | `WHATSAPP_WEBHOOK_URL` | production: exactly the URL pasted into Twilio, e.g. `https://api.example.com/api/whatsapp/webhook` (or `BASE_URL`) |
   | `OPENAI_API_KEY` | optional. Without it typed messages use the built-in parser and voice notes get "please type it" |
   | `WHATSAPP_TEMPLATES` | optional. If unset, the bot finds its templates by name in your Twilio account on the first interactive reply (cached 10 min). Set it only to skip that lookup; Elastic Beanstalk caps total environment-property size, so there is no need |
   | `WHATSAPP_AGENT_MODEL` | default `gpt-6-luna` (US$0.10 in / $0.50 out per 1M tokens, the cheapest current model) |
   | `WHATSAPP_AGENT_REASONING_EFFORT` | default `none` (no hidden reasoning: fastest and cheapest); if the model refuses it the call is retried without it |
   | `WHATSAPP_TRANSCRIBE_MODEL` | default `gpt-transcribe` (about US$0.0045 per minute; `gpt-4o-mini-transcribe` and `whisper-1` shut down on 2027-02-26) |
   | `WHATSAPP_AGENT_DAILY_LIMIT` | default 60: OpenAI-using messages per person per day (taps are free and uncounted) |
   | `TWILIO_API_KEY`, `TWILIO_API_SECRET` | optional; used for the typing indicator if set, otherwise the SID/token |
   | `WHATSAPP_TYPING=off` | turns the typing indicator off |
   | `WHATSAPP_EVENT_LINK_BASE` | optional; event links. Falls back to `RALLY_WEB_BASE_URL`, then `https://backend2.rallysports.ae` (what the app share button uses and the only host the app claims deep links on). `APP_BASE_URL` is deliberately ignored: production sets it to `rallysports.ae` for the share-link API and waitlist messages |

2. **Create the templates once** (13 of them: lists of 1-10 items, quick replies of 1-3 buttons). They are
   session-only message types, so they need no WhatsApp approval.

   ```
   node scripts/whatsapp-templates.js --dry-run     # shows what would be created
   node scripts/whatsapp-templates.js               # creates the missing ones in your Twilio account
   ```

   It prints a `WHATSAPP_TEMPLATES='{...}'` line, which is optional (see above). Safe to re-run: existing ones are
   reused by name. Until the templates exist, lists and buttons are sent as plain text and one warning is logged.

3. **Try it on the sandbox.** `ngrok http 3055`, then in a second terminal `node scripts/whatsapp-bot-local.js`.
   Paste the URL it prints into the sandbox's "When a message comes in" (POST): https://www.twilio.com/console/sms/whatsapp/sandbox
   Do not use `npm run dev`: it also starts the reminder cron.

4. **Production number**, after the sandbox works: new Console -> Communications -> Numbers & Senders -> WhatsApp
   -> the sender -> Edit Sender -> inbound webhook = `https://<api-host>/api/whatsapp/webhook`, POST. If the sender is
   in a Messaging Service, the inbound webhook may be configured there instead.

## First sandbox test: what to check

Twilio's docs do not settle these, so look at each once:

- [ ] Lists and buttons render (otherwise the templates are not loaded and you see plain text).
- [ ] Tapping a **list item**: the terminal's `inbound fields:` line shows which field carries it. The bot accepts
      `ButtonPayload`, `ListId`, or the visible title, so it should work whichever it is. Tell me what you see.
- [ ] Links inside a button message's text are tappable.
- [ ] Event messages keep their line breaks. Twilio forbids newlines in template variables for out-of-session
      sends and says nothing about in-session ones; if they are stripped the send still succeeds (so there is no
      plain-text fallback), and every event body would be one run-on line.
- [ ] The first interactive reply after a restart is a little slower (the template lookup); later ones are not.
- [ ] The "typing..." indicator appears (it may not on the sandbox). A refusal is logged once and ignored.
- [ ] A voice note is transcribed (this also shows whether Twilio media needs authentication; the bot always sends it).
- [ ] Sharing a location pin works, and `forget my location` clears it.
- [ ] Event links (`backend2.rallysports.ae/event/E...`) open.
- [ ] The timings printed per message: `[wa] path=<tap|rules|llm|llm-failed-then-rules|voice+...> total=...ms`,
      with `llmMs`, `downloadMs` and `transcribeMs` broken out. These are the per-path latency numbers.

## Distances ("near me", "0.8 km")

Straight-line distance between the person's pin and the event's saved map position. **Existing events have no saved
position**, so until the app saves one the bot shows them without km and says so.

Until the app sends positions, "Near me" is not offered and a voice note skips the location question (asking would
lead nowhere); asking for it in words ("badminton near me") answers straight away saying distances are not available
yet. It switches on by itself once matching events have positions.

Backend contract (added): on create and update, `eventLatitude`, `eventLongitude` (numbers or numeric strings) and
optional `eventPlaceId` are stored when both coordinates are valid (not `0,0`, which the app uses as a placeholder),
together with `eventCoordinatesUpdatedAt`. They are returned by the event APIs. **Rule for the app:** an update that
changes `eventLocation` must also send the new position; if it does not, the server clears the stored position, so a
moved venue never keeps its old pin (`OrganiserEventDetailsScreen.tsx` builds `latitude: 0` today, which counts as "no
position"). The app currently looks the
coordinates up when the organiser picks a place (`EventLocationSearch.tsx`) but sends only the text; it needs to send
these three fields.

Google's terms (Maps Service Specific Terms, read 2026-12-18) let you keep coordinates for 30 consecutive days, while a
place id may be kept: store the place id and refresh coordinates from it when `eventCoordinatesUpdatedAt` is older than
that. **Decision (2026-12-19):** nothing expires or refreshes saved coordinates after 30 days; the owner accepted that
risk knowingly. If it is ever revisited: a nightly job that clears coordinates older than 30 days (the place id stays).

**Giving existing events a position (so "near me" works before the app rebuild).** `node scripts/backfill-event-coordinates.js`
looks each distinct address up once with Google's Geocoding API and saves `geoLatitude` / `geoLongitude` / `geoPlaceId` on
the event. It never touches `eventLatitude` / `eventLongitude` (the app's map prefers those over the address, so a wrong
guess there would move pins in the app); only the bot reads the `geo*` fields, and a position the organiser picked in the
app always wins. It previews by default, `--apply` saves, and it skips events already done. It needs `GOOGLE_MAPS_API_KEY`
in `.env` with the Geocoding API enabled: `node scripts/set-openai-key.js GOOGLE_MAPS_API_KEY`. New events made before the
app rebuild get no position until the script is run again.

## Searching

- Default window is the next 30 days (`DEFAULT_DAYS` in `dubaiTime.js`).
- A search needs no sport: "all events on the 25th", "what's on tomorrow", "tomorrow evening".
- Bare days work: "25th", "on the 25". Time bands (Dubai time): morning = before 12, afternoon = 12-5 PM,
  evening = from 12 PM on, night = from 6 PM through the small hours ("tonight" = today + night). Change them in
  `TIME_BANDS` in `dubaiTime.js`.

"Near Al Barsha" (a typed area) needs no coordinates: it matches the area name (with abbreviations such as JLT,
JVC, JBR, DIFC) against the event's location text.

## Privacy

- Conversation state is stored under a SHA-256 hash of the phone number, 24 hours: the last search, the options just
  offered, and, if shared, the location (`forget my location` removes it).
- Message text (and voice-note audio) is sent to OpenAI to understand it. Phone numbers are not. Add this to the privacy policy.
- Twilio keeps the conversation as it does for any WhatsApp message.
- Never shown: private events, drafts, cancelled/past events, organiser email, participant names. Organisers appear by
  their public display name. Prices exclude 5% VAT.

## Before going live

- The sender already sends OTPs and reminders (`TWILIO_WHATSAPP_NUMBER`). Pointing its inbound webhook at the bot means
  anyone who replies to an OTP gets the bot's greeting. Harmless, but a second sender for the bot keeps them apart.
- Replies sent inside the 24-hour window need no template approval; lists and buttons only work inside it.
- Deploy: the same working tree holds other unfinished work (add-guests) and the users-list privacy fix has its own
  deploy order. Ship the bot on its own.
