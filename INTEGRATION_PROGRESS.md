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
