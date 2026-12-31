# Apna Mistri — Remaining Work

Pull requests #1 and #2 have been merged into `main`. The customer app, worker
app, and admin dashboard now run on one unified backend and one database, and
the automated test suites pass. What remains is mostly work that can only be
proven on real devices, plus a short list of features that were deliberately
left for later phases.

All commands below are PowerShell unless noted. Start from the root of a clean
clone of the repository, with Git, Node.js, and npm installed.

## 1. Restore the mobile assets (P0)

The merged `main` branch is missing both mobile asset folders — the customer
`assets/` folder and `worker-app/assets/` — because binary files (images and
fonts) could not go through the route used for the integration pushes. The
originals are in the handover ZIPs.

```powershell
git remote -v
git status
git switch main
git pull
git switch -c fix/mobile-assets
```

Copy the assets from the extracted handover ZIPs, preserving anything already
present:

```powershell
robocopy "<handover-zip-extract>\Apna-Mistri\assets" ".\assets" /E
robocopy "<worker-zip-extract>\assets" ".\worker-app\assets" /E
```

Verify both apps build with the restored assets:

```powershell
npm ci
npx tsc --noEmit
npx expo export
cd worker-app
npm ci
npx tsc --noEmit
npx expo export
cd ..
```

Then stage only the asset folders, review exactly what is staged, commit, and
open a pull request:

```powershell
git add assets worker-app/assets
git status
git diff --cached --stat
git commit -m "Restore customer and worker mobile assets"
git push -u origin fix/mobile-assets
```

Do not stage anything else in this commit — no `.env` files, databases, or
`node_modules`.

## 2. Local development configuration

Find the PC's Wi-Fi IPv4 address (the phones must reach the backend on the
same network):

```powershell
ipconfig
```

Generate two separate local secrets. Never commit them, and never reuse the
demo values anywhere else:

```powershell
# Run twice; each run prints a different random secret.
[Convert]::ToBase64String((1..48 | ForEach-Object { Get-Random -Maximum 256 }))
```

Create `backend/.env` from `backend/.env.example` and set:

```dotenv
NODE_ENV=development
PORT=3000
JWT_SECRET=<first generated secret>
ADMIN_JWT_SECRET=<second generated secret>
```

Then choose one admin setup:

- **Demo setup:** set `SEED_DEMO=1` and remove `ADMIN_EMAIL` and
  `ADMIN_PASSWORD`. Use a fresh database for demo data.
- **Custom admin:** set `SEED_DEMO=0`, `ADMIN_EMAIL=<your email>`,
  `ADMIN_PASSWORD=<at least 12 characters>`, and `ADMIN_ROLE=admin`.

Never delete a working database to switch modes. If you need a clean demo
database, move the old one aside and let the backend create a new one.

Create the mobile env files so both apps talk to the backend over LAN, with
demo mode off:

```dotenv
# .env and worker-app/.env
EXPO_PUBLIC_API_URL=http://<PC-IP>:3000
EXPO_PUBLIC_DEMO_MODE=0
```

Confirm every env file is ignored by Git before committing anything:

```powershell
git check-ignore backend/.env .env worker-app/.env
```

Each path must be printed back. If one is not, stop and fix `.gitignore`
first.

## 3. Run everything and verify on physical devices (P0)

Use three terminals, all from the repository root.

**Terminal 1 — backend:**

```powershell
cd backend
npm ci
npm run typecheck
npm test
npm run dev
```

**Terminal 2 — customer app** (admin dashboard is served by the backend at
`http://localhost:3000/admin/`):

```powershell
npx expo start --go --lan --port 8081 --clear
```

**Terminal 3 — worker app:**

```powershell
cd worker-app
npx expo start --go --lan --port 8082 --clear
```

Physical check setup:

- Two phones on the same Wi-Fi as the PC, Expo Go with SDK 58 support.
- Open `http://<PC-IP>:3000/health` in a phone browser first; it must answer
  before testing the apps.
- Allow Windows Firewall inbound access for ports 3000, 8081, and 8082 if
  the phones cannot connect.

Demo accounts (demo seed only — never use in production):

| Role     | Email               | Password   |
| -------- | ------------------- | ---------- |
| Customer | `customer@demo.test` | `demo1234` |
| Worker   | `worker@demo.test`   | `demo1234` |
| Admin    | `admin@demo.test`    | `demo1234` |

End-to-end checklist:

- [ ] Worker logs in and sets availability to available.
- [ ] Customer searches for a plumber and sees the real worker.
- [ ] Customer creates a booking; the worker receives it live.
- [ ] Price and time negotiation works in both directions and confirms.
- [ ] Chat messages and photos arrive both ways.
- [ ] Worker departs, arrives, requests start; customer confirms.
- [ ] Worker requests completion; customer confirms and rates.
- [ ] Earnings update once on the worker side.
- [ ] Admin dashboard shows the real customer, worker, and booking records.
- [ ] Customer and worker each open a separate support request.
- [ ] Admin accepts, replies, and resolves each; replies arrive live in the
      correct app only (audience isolation).
- [ ] A disposable worker account is approved, suspended (login and discovery
      blocked), then restored with verification intact.
- [ ] Admin audit log records each of those actions.
- [ ] Turn Wi-Fi off and back on mid-booking: events reconnect with no
      duplicate messages or bookings.

Record the commit hash, devices, OS versions, and pass/fail for each item in
the pull request that closes this work.

## 4. Small fixes — one pull request each

Each part starts from an updated `main`, on its own branch, and is verified
before pushing: `npx tsc --noEmit` in both apps, `npm run typecheck` and
`npm test` in `backend/`, then `git add -p` and a diff review.

### Part 1 — Real job map

- File: `src/components/job/JobMapCard.tsx`
- Replace the drawn map with real, licensed map tiles, with attribution and
  an offline fallback so the card still renders without network.
- Branch: `fix/job-map` — commit: `Show real map tiles during jobs`

### Part 2 — Continuous worker GPS

- Use `watchPositionAsync` during active jobs instead of a one-shot fix.
- Throttle updates, authorize every update server-side, unsubscribe when the
  job ends, and test permission denied/granted paths.
- Branch: `fix/worker-gps` — commit: `Stream worker location during active jobs`

### Part 3 — Persistent notifications

- Store notification history per user and event, reload on start, dedupe on
  reconnect, and verify behaviour across app restart and account switch.
- Branch: `fix/inbox` — commit: `Preserve notification history across restarts`

### Part 4 — Standalone offline demo

- Local login and fixtures only when `EXPO_PUBLIC_DEMO_MODE=1`, with the
  backend stopped: cold start must work and restoring demo mode `0` must
  return to the real backend cleanly.
- Branch: `fix/offline-demo` — commit: `Support offline login in explicit demo mode`

## 5. Push notifications (P2)

Push needs development builds; it does not work in Expo Go.

- Give the customer and worker apps separate Expo projects, package names,
  and bundle IDs.
- Install the SDK 58 compatible packages:

  ```powershell
  npx expo install expo-dev-client expo-notifications expo-device expo-constants
  ```

- Set up EAS in each app: `eas login`, `eas init`, `eas build:configure`,
  add the notifications plugin, configure FCM v1 for Android and APNs for
  iOS. Keep all keys and credentials outside Git.
- Reference: <https://docs.expo.dev/push-notifications/push-notifications-setup/>
- Backend work: notification channel, permission handling, push token
  registration per user/device, stale token removal, booking and support
  alerts, delivery tickets, and deduplication so one event sends one push.
- Build and test development clients:

  ```powershell
  eas build --profile development --platform android
  npx expo start --dev-client --port 8081
  ```

- Test foreground, background, closed-app, permission-denied, and
  tap-to-open behaviour on both apps.
- Commit: `Deliver booking and support push notifications`

## 6. Voice calls with WebRTC (P3)

- Pick an SDK 58 compatible WebRTC package, add its config plugin and
  microphone permissions, and rebuild both development clients. Keep the
  current phone-dialer fallback working.
- Signaling over the existing authenticated WebSocket: authorize both
  booking participants, then invite/accept, SDP and ICE exchange, reject,
  and hangup. Production signaling must run over WSS.
- Configure STUN and TURN with short-lived credentials. Test on Wi-Fi and
  mobile data, forced relay, call timeout, mute, permission denial, and
  cleanup after hangup.
- Background incoming calls (PushKit/CallKit on iOS, the Android equivalent)
  are a separate follow-up.
- Commit: `Add WebRTC voice calls for booking participants`

## 7. CNIC verification — deferred

CNIC uploads stay disabled. Before any implementation, approve in writing:
purpose, consent, minimum data collected, encryption at rest, who may review,
audit logging, retention and deletion rules, and synthetic test data. Identity
images must never live in the repository, public folders, logs, or support
messages.

## 8. Publishing this checklist

- Branch: `docs/remaining-work`
- Commit: `Document remaining integration and device checks`
- Keep secrets, databases, signing keys, and private evidence out of the
  commit and the pull request.

## Priority summary

| Priority | Work                                            |
| -------- | ----------------------------------------------- |
| P0       | Restore mobile assets; physical device testing  |
| P1       | Real job map; continuous GPS; persistent inbox  |
| P2       | Offline demo mode; push notifications           |
| P3       | WebRTC voice calls                              |
| Deferred | CNIC upload/verification                        |
