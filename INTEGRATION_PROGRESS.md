# Apna Mistri — Integration Progress (Customer Module)

Branch: `zain-integration` in https://github.com/tachiiB/Apna-Mistri
Rules: no change to already-working features/UI/rules; simulated features become real;
one part = one logical task = one short, specific commit, pushed after testing.

## Baseline (2026-12-31, before integration changes)
- Backend: `npm install`, `npm run typecheck` pass; `npm test` pass
  (step 1: 3 verified plumbers, ML 105 samples MAE Rs. 223.51; step 2: 17 WebSocket events).
- Frontend: `npx tsc --noEmit` pass. `npx expo lint`: 1 pre-existing error
  (`src/components/LocationPicker.tsx:54` setState-in-effect) — not introduced by integration.

## Simulation audit
Already real (wired to backend, keep untouched): auth login/renew/logout
(`realAuthApi`), nearby workers + KD-tree + ML offer (`realWorkersApi`), profile
load/save, maps search/reverse + GPS picker, booking create/counter/accept-time/
end-negotiation/confirm-start/confirm-complete/rate/message POSTs, support submit/message POSTs.

| Simulation | Where | Class |
| --- | --- | --- |
| Worker answers scheduled request (interested/declined) after 6s | `useBookingFlow.ts` DEMO_ANSWER_MS, `data/bookings.ts` demoReplies | Replaceable now (worker-event + WS) |
| Worker answers counteroffer after 2.5s | `useBookingFlow.ts` DEMO_PRICE_REPLY_MS | Replaceable now (needs worker counter/agree events) |
| Worker sends time / answers proposed time / re-asks after miss | `useBookingFlow.ts` DEMO_SEND_TIME_MS, DEMO_TIME_REPLY_MS | Replaceable now (needs worker time events) |
| 2-min countdown owned by phone | `useBookingFlow.ts` BACKEND(time-limit) | Replaceable now (server deadline + WS) |
| Urgent counteroffer always accepted after 2.5s | `useNegotiation.ts` DEMO_REPLY_MS | Replaceable now (booking + WS events) |
| Job departs/arrives/asks start/finishes by timers | `useJobFlow.ts` DEMO_* | Replaceable now (job:event WS) |
| Sample trip map playback 25s | `JobMapCard.tsx`, `data/job.ts` DEMO_TRIP_MS | Replaceable now (worker:location WS; fallback playback) |
| Support auto-accept 15s, admin auto-reply | `useSupportFlow.ts` DEMO_* | Replaceable now (support:accepted/message WS) |
| Chat: worker/admin replies never arrive | `useBookingFlow.ts` BACKEND(messages) | Replaceable now (chat:message WS) |
| Chat photo stays on phone | `ChatComposer.tsx` BACKEND(photos) | Replaceable now (upload as data URL, size-capped) |
| Registration photo not shown in app | `registration-web/script.js`, profile | Replaceable now (profile_photo returned + shown) |
| Bookings/support lost on restart | `CustomerProvider.tsx` BACKEND(storage) | Replaceable now (load from server on login) |
| Free slots = every slot in window | `bookingTimes.ts` BACKEND(availability) | Replaceable now (`/api/workers/:id/slots`) |
| Drawn map on urgent Offers screen | `OffersScreen.tsx` MapArtwork | Replaceable now (InteractiveMap) |
| Voice call connects by timer, no audio | `useCall.ts` BACKEND(calls) | Partial: real phone dial (`tel:`) now; in-app VoIP needs worker app + WebRTC service |
| Push alerts when app closed | `CustomerProvider.tsx` BACKEND(push-alerts) | External: needs expo-notifications + EAS project + development build (not Expo Go) |
| Urgent offers arrive one by one / matching | `book/index.tsx` BACKEND(matching) | Needs worker module (second ZIP not received) |
| Worker/admin actions themselves | worker-event / support accept endpoints | Needs worker/admin module to originate; endpoints + WS ready, tested by scripted worker/admin calls |

Fallback decision: if the backend is unreachable when an action is taken, the existing
demo timers still run for that booking/query so the standalone presentation keeps working.
When the backend accepts the action, only real events drive the UI — no demo timers.

## Parts
1. [x] Audit, progress log, codebase import to `zain-integration`
2. [x] Backend: complete worker/admin event contract (counter-offer, time proposal/answer, actor-tagged WS events) + tests
3. [x] Customer: live WebSocket client; booking negotiation driven by real events
4. [x] Customer: job events + live worker location from real events
5. [x] Customer: support accept/chat + booking chat replies from real events
6. [x] Customer: urgent negotiation from real events
7. [x] Customer: load bookings/support from server on login (persistence)
8. [x] Customer: real free slots, real map on Offers, chat photo upload, profile photo
9. [x] Customer: real phone dial for calls; Expo Go check + run instructions
10. [ ] Blocked/external: push notifications (EAS dev build), in-app VoIP, worker/admin module merge (second ZIP)

## Log
- Part 1: audit above; fixed `backend/.gitignore` excluding `data/` (survey CSV must ship).
  Binary assets (images/fonts, ~1.5 MB) cannot go through the GitHub snapshot push
  (UTF-8 only) — they stay in the handover ZIP / local copy until a normal git push is possible.
- Part 2: worker events counter_offer/send_time/accept_time/refuse_time, customer refuse-time,
  actor-tagged WS events, start_requested/not_yet_count/worker location columns.
  Tests: typecheck + step1 + step2 + new test_integration (26 WS events) pass.
- Part 3: liveEvents WS client (JWT subject, reconnect), booking negotiation from real
  worker events (interested/declined/counter/price/time/accept/refuse), customer
  accept-offer/refuse-time/propose-time/missed reported to server; demo timers only offline.
  Tests: frontend tsc + eslint on changed files, backend suite pass.
- Part 4: job departed/arrived/request-start/completion from real events; worker:location
  moves map marker by haversine distance covered; demo trip playback only offline.
  Tests: tsc + eslint on changed files pass.
- Part 5: support accept + admin chat from real events; worker chat replies (part 3 routing);
  demo auto-accept/auto-reply only when server unreachable. Tests: tsc + eslint pass.
- Part 6: urgent counteroffer creates server booking; worker agree/counter via live events;
  confirming reuses that booking (no duplicate); demo accept only offline. Tests: tsc+eslint pass.
- Part 7: bookings/support/messages load from server on start (restart-safe); IDs re-registered
  for live events. Tests: tsc+eslint, backend suite pass.
- Part 8: server free slots on worker profile (window fallback offline), real OSM map on
  urgent Offers, chat photo upload (capped data URL), registration photo shown in Profile,
  fixed pre-existing LocationPicker lint error. Tests: tsc + full expo lint clean.
- Part 9: real phone dial (tel:) with worker number from server; demo sequence only without
  a number. Expo Go check: backend /health ok; Metro manifest served; Android entry bundle
  built HTTP 200, 1605 modules. Zain's phone must run backend+Expo on his own PC/LAN
  (start-app.bat + backend npm start, same Wi-Fi, Expo Go scan QR) — cannot test his phone here.
- Secret scan (all pushed parts + staged): no .env/keys/tokens/CNIC/personal phone;
  only seeded demo login customer@demo.test/demo1234 and seeded worker demo numbers,
  labelled demo in docs. .gitignore now covers .env, .env.*, *.db, node_modules.
- GPT/ChatGPT: no part needed it; all parts done directly. Flagged external parts remain
  push notifications + in-app VoIP + worker/admin merge (second ZIP).

## Phase 2 — Backend for customer + worker (2026-12-31)

Admin is a later phase and was not built. The worker ZIP's server code is not
available here (only the `worker-frontend` branch frontend), so the worker
contract below is contract-based: it follows the original task contract plus
the shapes the worker app's API client already maps (top-level
`token`/`refreshToken`, weekly availability object, earnings
today/month/goal fields). Binary assets note: images/fonts stay in the
handover ZIP/local copy (see Part 1 log); no asset files were changed here.

### Commits (local, not pushed by this agent)
- `0ecf697` fix(backend): authenticated WebSocket and env JWT secret
- `2354de6` feat(backend): worker accounts and role-checked booking events
  (includes urgent matching + earnings; one commit because the routes share
  the same booking-event core)
- `9d59a76` feat(customer): demo timers only in explicit demo mode
- `663b75c` fix(customer): call status without setState in effect
- `4b83a3a` test(backend): customer-worker end-to-end flow

### Security / auth
- `JWT_SECRET` from env (`backend/.env.example`); production
  (`NODE_ENV=production`) startup fails clearly if missing or < 32 chars;
  non-production uses a dev-only fallback with a warning.
- Access JWTs carry `sub` + `role` (`customer`|`worker`), 15 min; separate
  refresh tables (`refresh_tokens`, `worker_refresh_tokens`), rotated on renew.
- WebSocket `/ws` and worker alias `/me/live` require a valid JWT
  (`?token=` or `Authorization: Bearer`); identity comes from the token,
  unauthenticated handshakes get 401. Hub: `pushToCustomer` / `pushToWorker`
  (`pushToUser` kept for compatibility). Customer app sends its token and
  reconnects with backoff, re-reading the session each time.
- Role walls: customer token on worker routes = 403, worker token on customer
  routes = 403, chat/support sender cannot be faked, support accept is Admin
  only (403 for customers until the admin phase).

### Worker accounts
- `workers` gained `email`, `password_hash`, `status`
  (approved/pending/rejected/suspended; seeded verified = approved),
  `availability` + `available`, `working_hours`, `earnings_goal_pkr`,
  `profile_photo`, `bio`, `skills`; weekly schedule in normalized
  `worker_availability` (worker_id, weekday, working, from, to).
- Demo worker login (seeded demo only): `worker@demo.test` / `demo1234`
  = Usman Ahmed (`usman-ahmed`), approved.
- `POST /api/worker/auth/login|register|renew|logout` — register creates
  `status=pending, verified=0`; pending can sign in (app shows restriction
  screen) but booking routes return 403 until approved. Suspended/rejected
  login = 403 with status. Responses carry `kind`, `session`, top-level
  `token`/`accessToken`/`refreshToken`/`expiresAt`, and `worker` profile.
- `GET/PATCH /api/worker/profile` (name, area/serviceArea, category/trade,
  phone, workingHours, bio/about, skills, offerPkr, yearsExperience,
  latitude/longitude, earningsGoalPkr/monthlyGoalPkr, profilePhoto);
  `PATCH /api/worker/availability` accepts `{online}`, `{available}`,
  `{availability:'available'|'busy'|'offline'}`, or a weekly object
  `{availability:{Monday:{working,from,to},...}}`. Profile returns the weekly
  object as `availability` plus `availabilityStatus`, `online`, `available`.
  Customer slots (`/api/workers/:id/slots`) honour the weekly schedule.

### Bookings, events, urgent, earnings, chat, support
- `GET /api/worker/requests` = my active assigned bookings + open urgent
  bookings I was notified about (see below) and have not declined.
  `GET /api/worker/bookings[/:id]` = my bookings with customer name/phone.
- `POST /api/worker/bookings/:id/event` with `event` in: `interested`,
  `accept`/`claim` (alias), `declined`, `counter_offer`, `price_agreed`,
  `send_time`, `accept_time`, `refuse_time`, `departed`, `arrived`,
  `request_start`, `request_completion`, `location`
  (fields: `pricePkr`, `day/from/to`, `latitude/longitude`). Assigned worker
  only; another worker gets 409. The old customer `worker-event` endpoint now
  returns 403.
- Customer actions stay on `/api/bookings/:id/*`: `counter`, `accept-offer`,
  `propose-time`, `refuse-time`, `accept-time`, `end-negotiation`,
  `confirm-start`, `confirm-complete`, `rate`, `messages`, plus new
  `missed-time` (server checks its own 2-minute deadline, 5 s grace;
  3 misses end the request). Every event is pushed to BOTH parties over WS
  with `actor` (`customer`|`worker`) and `event` name; job steps also as
  `job:event`, GPS as `worker:location`, chat as `chat:message`.
- Urgent: with `workerId` (customer picked a worker from offers) the booking
  is assigned to that worker as before, preserving the customer UI. Without
  `workerId` it is an open request (`worker_id` NULL): the nearest (KD-tree)
  up to 10 available, verified, approved workers of the category are notified
  (`urgent:request` WS + `urgent_notifications` row) and see it in requests;
  first to `interested`/`accept`/`counter_offer`/`price_agreed` claims it
  atomically, the second gets 409. Declining an open urgent only hides it for
  that worker (`booking_declines`).
- The ML fair-price estimate is stored as `fair_estimate_pkr` (also returned
  as `estimate_pkr` to workers) and is never converted into a worker offer:
  `worker_offer_pkr` starts NULL; `interested` without a price uses the
  worker's own listed `offer_pkr`. `last_offer_from` / `proposed_by` record
  who moved last.
- Booking create is idempotent with `Idempotency-Key` header (customer app
  sends `customer-<localId>`): a repeat returns the original booking (200).
- Earnings: `GET /api/worker/earnings` from completed bookings at the agreed
  price, credited exactly once on the first `confirm-complete` (duplicate
  confirm is a no-op); returns total/lifetime, today, month, goal
  (`goalPkr`/`monthlyGoalPkr`, `goalPercent`), completed/lifetime jobs and
  entries. `PATCH /api/worker/earnings/goal {goalPkr}`. Worker `jobs` count
  increments on completion (once), not on rating.
- Chat: `GET/POST /api/worker/bookings/:id/messages` on own bookings
  (text + `photoUrl`); customer chat unchanged. Support:
  `GET/POST /api/worker/support`, `GET/POST /api/worker/support/:id/messages`
  (own queries, one per category; chat opens after Admin accepts — admin
  phase). Customer support follows the same rule now.

### DB mapping (unification decision)
A full split into `booking_requests`/`request_threads`/`jobs`/
`thread_messages` was not done: it would break the working customer app for
no behaviour gain. The central `bookings` record is the unified
request+thread+job (status = negotiation, job_stage = job lifecycle,
proposed_*/deadline_at/missed_replies = time thread, agreed/worker/customer
offer = price thread); `messages` = thread messages; `ratings` unchanged;
`worker_availability` is normalized; refresh tokens are separate per role.
IDs: TEXT for customers/workers/bookings/support, INTEGER for
messages/ratings. Migrations run on existing DBs (verified on a copy with
rows: worker_id rebuilt nullable, data + FKs intact, reopen idempotent).

### Demo mode (customer)
Simulated worker/admin replies, demo trip playback and the fake call sequence
run ONLY with `EXPO_PUBLIC_DEMO_MODE=1` (see root `.env.example`). Default:
no fake replies — real WS events drive the UI, failed booking/support/offer
requests retry with backoff, live events reconnect with backoff.

### Tests
- Backend `npm run typecheck` pass; `npm test` pass: step 1 (discovery/ML),
  step 2 (now with real worker login), integration (worker actions reach
  customer), and new `test_customer_worker.ts` E2E: production JWT refusal,
  customer+worker login, pending worker 403 then approval, role 403s, WS
  without token rejected + `/me/live` alias, scheduled booking + idempotent
  duplicate, worker counter -> customer WS, customer counter -> worker WS,
  time send/refuse/propose/accept, 2-min/3-miss via moved server deadline,
  open urgent two workers one assignment (second 409), departed/location/
  arrived, request start -> confirm, request completion -> confirm ->
  earnings once (duplicate confirm no double), chat both ways, profile/
  availability/weekly slots, worker support category-unique, restart
  persistence (DB reopened, booking + earnings intact).
- Customer `npx tsc --noEmit` pass; eslint clean on changed customer files.
- Secret scan: no real secrets added; only labelled seeded demo logins
  (`customer@demo.test`, `worker@demo.test`, both `demo1234`) and
  `.env.example` placeholders. `.gitignore` already covers `.env*` (except
  examples), `*.db`, `node_modules`.

### Still later / blockers
- Admin phase: worker approval, support accept/chat as admin, suspension.
- Push notifications and in-app VoIP remain external (see Part 10).
- Worker app was edited by another agent in parallel; this phase did not
  touch `worker-app/` and did not push.

## Regression + simulation audit (2026-12-31, Zain's ask)

Checked every simulated behaviour and previously-working feature in
SIMULATIONS.md (customer + worker), BACKEND_HANDOFF.md,
INTEGRATION_HANDOFF.md and this log, by code inspection + tests.
Counts before fixes: customer 42 items (18 working-live, 13 broken,
7 still simulated in live mode, 1 demo-only, 2 blocked external,
1 pending admin); worker 37 (16 working, 12 broken, 3 simulated,
2 demo-only, 2 pending admin, 2 blocked); backend 25 (8 working,
11 broken, 3 simulated, 2 pending admin, 1 blocked).
Tests before fixes: backend 4 suites pass, customer/worker tsc+lint pass
— but happy-path only, so the broken rows below were invisible to them.

### Fixed and pushed to zain-integration
- `008f245` fix(backend): enforce booking rules and validation —
  state-machine guards (price-then-time, job order, confirm only after
  request), counter/offer >= Rs.300 whole rupees, booking window
  today..+6 6AM-10PM + category/worker-category match, deadline
  integrity (legacy missed bypass closed, no-deadline miss refused),
  urgent price-agree confirms, interested no longer auto-sends listed
  offer, open-urgent claim eligibility (notified/category/available)
  with payload validated before claim, support category whitelist +
  500-char limit + photo, chat photo validation + closed after
  completion, integer rating, customer refuse-start endpoint, maps
  honest empty + timeout (no invented places), price retrain needs
  auth, nearby no longer leaks phone / ML estimate separate from
  listed offer / real free window, slots 6AM-10PM overlap-aware +
  unknown worker 404, KD-tree longitude factor, backend/.env loaded,
  demo seed off in production. New test_audit_fixes suite; older tests
  updated to dynamic dates and real rules.
- `68673d6` fix(customer): live workers, urgent confirm, real slots —
  scheduled list + Home nearby from API (samples demo-only), urgent
  offers no sample fallback in live, No-Workers retry refetches,
  Trusted Professionals tile opens Find Workers, free slots empty =
  none + stale selection cleared, urgent idempotency per talk (not
  per worker forever), no fabricated worker greeting live, declined
  handled, confirm/end-negotiation on server, 3rd miss reported,
  refuse-start sent to server, rating rollback on failure,
  bookingsApi checks HTTP status.
- `164e432` fix(worker): urgent live events, real calendar,
  registration — urgent:request handled live, time-hold mapping
  (customer proposal accept-able, expired state), worker bookings =
  confirmed only, real 7-day calendar matching customer slot format,
  support failure no longer fake-submitted, Home no sample
  location/98% and shows running job, en-route trip playback
  demo-only, worker registration-web really submits (pending
  account; CNIC not sent/stored — admin phase), customer
  registration errors shown instead of silent failure.
Secret scan before every push: clean (only labelled demo logins).

### Still pending, with reasons
- Pending admin: worker approval/rejection reason/suspension,
  support accept + admin chat + resolve (chat can never open yet).
- Blocked external: push notifications (EAS dev build), in-app
  VoIP/incoming ringing (WebRTC); mute/speaker remain local toggles
  on the tel: call screen.
- Binary assets: customer/worker images+fonts still local/ZIP only
  (snapshot push is UTF-8 only); needs normal git push from Zain's PC.
- Known remaining gaps (not fixed this pass): drawn job/en-route maps
  (live GPS moves progress, real map tiles not rendered in job card),
  worker GPS watch (one-shot only, no expo-location in worker app),
  notifications in-memory only (lost on restart, both apps),
  restart loses time-hold/notifications/search state (customer),
  demo mode not standalone (auth/nearby still need backend),
  avatar fallback photo for unknown workers, sample profile shown
  until first load, optimistic actions without full rollback,
  support submit retry can duplicate (customer), coords from location
  picker not saved with profile/booking.
- Phone-only verification: Expo Go on Zain's phone (same Wi-Fi,
  backend + both apps) — cannot be tested from here.

## Phase 3 — Admin integration (2026-12-31)
Admin dashboard UI imported to `admin-dashboard/`, served by the unified
backend at `/admin`; admin API in `backend/src/routes/admin.ts` on the same
DB (no second service/SQLite file, no seeded fictional records in live mode).
ChatGPT 14-part plan followed, grouped into pushed commits where files were
shared: UI import; db schema (admin_users/admin_sessions/admin_audit_logs,
workers verification_status+account_status separate with status/verified/
available compatibility, support workflow_status separate from pending|accepted);
session auth (dedicated ADMIN_JWT_SECRET, HttpOnly cookie, CSRF double-submit,
login rate limit, origin restriction, roles admin/manager/support-read-only);
audit log in same transaction; real customers/workers/bookings/services/
payments(completed=cash value)/reviews/notifications/complaints; metrics
labelled Gross Service Value (completed agreed value, Asia/Karachi);
worker verification (identity+trade checks, rejection reason) and
suspension/restoration (refresh tokens revoked, sockets disconnected,
login/discovery/urgent blocked, history preserved); support inbox
audience-isolated (audience+ticket id, pushToCustomer/pushToWorker only),
accept/reply live via WS, semantics create pending/open locked ->
accept accepted/open -> admin reply waiting -> participant reply open ->
resolved/closed read-only (admin reopen). Demo seed now opt-in:
NODE_ENV!=production AND SEED_DEMO=1 (tests set it; demo admin
admin@demo.test only then; real admin via ADMIN_EMAIL/ADMIN_PASSWORD env).
Unique support category rule kept as-is (one per participant+category,
documented choice; no partial-index migration). CNIC upload out of scope.
Tests: backend suite (6 suites incl. test_admin three-role E2E) pass;
customer+worker tsc pass. Binary assets still snapshot-push limited.

## Remaining-work small fixes (2027-01-01, GPT order)
- `230b270` fix(inbox): persistent account notifications both apps —
  expo-sqlite kv-store, keys notifications:v1:customer|worker:<profile-id>,
  hydration guard (no empty overwrite), dedupe by stable fingerprint,
  max 100, read state persisted, no banner replay on hydration.
- `5c2c65b` fix(worker-gps): continuous foreground location while departed —
  expo-location watchPositionAsync Balanced/20m, sends throttled 10s,
  one subscription per job, removed on arrive/unmount/logout (provider
  unmount), denied permission = no send, profile coords never sent live,
  location sends do not trigger full dashboard refresh.
- `1f8b0d2` fix(job-map): real OpenStreetMap tiles with drawn fallback —
  Leaflet/OSM in JobMapCard (attribution in-map), worker+customer markers
  follow coordinates, no fake route line, drawn SVG map remains offline/
  no-coords/demo fallback.
- `dad76ea` fix(offline-demo): standalone demo login both apps — customer
  authApi selects mock only in EXPO_PUBLIC_DEMO_MODE=1 (worker already did),
  separate demo session keys both apps, demo token never sent to real API/WS,
  no auto-demo when backend is down.
Tests each part: customer+worker tsc, eslint changed files, backend
typecheck + 6 suites pass. Secret scan clean each push.
Still external/Zain: binary assets push from PC, Expo Go physical check,
push notifications (EAS dev build), in-app VoIP (WebRTC), CNIC (deferred).
Note: expo-sqlite/expo-location dependency versions added to package.json;
lockfiles need `npm install` on a networked machine to refresh.
