# Apna Mistri — Integration Handoff & Workflow Guide (Customer Module)

This document explains everything built for the **Customer Backend & Frontend Wiring**, how to run and test it, and the **step-by-step workflow** to integrate it with the **Worker** and **Admin** modules.

---

## 1. What Was Built (Without Breaking Existing Frontend UI)

### A. Node.js + TypeScript + SQLite Backend (`backend/`)
- **Runtime:** Node.js (`v22+` / `v26`), TypeScript, Express, `ws` (WebSockets), built-in `node:sqlite` (no external DB server required).
- **Database (`backend/src/db.ts` -> `backend/apna_mistri.db`):**
  - 8 tables: `customers`, `refresh_tokens`, `workers`, `bookings`, `ratings`, `messages`, `support_queries`, `support_messages`.
  - Seeded demo customer: `customer@demo.test` / `demo1234` (phone `03011111111`).
  - Seeded 12 verified Lahore workers across all 7 categories + 1 unverified worker (`verified = 0`, excluded from search).
- **DSA — 2D KD-Tree (`backend/src/kdtree.ts`):**
  - `GeoKDTree` + `haversineKm(lat1, lon1, lat2, lon2)` returns verified, available workers **nearest first**.
- **ML — Random Forest Fair Price Predictor (`backend/src/priceModel.ts` + `backend/data/survey_rates.csv`):**
  - Trained on 105 Lahore market survey rows (plus completed bookings' `agreed_price_pkr` on retrain).
  - 30-tree Random Forest Regressor (`80/20` train/test split, `MAE: Rs. 223.51`, `RMSE: Rs. 257.63`).
  - Features: 7 category one-hot flags, description complexity (`isHigh`, `isMed`), `distanceKm`, `isNight`.
  - Exposes `estimateFairPrice()`, `trainPriceModel(db)`, `getModelMeta()`.
- **WebSocket Hub (`backend/src/ws.ts`):**
  - Persistent `/ws?userId=<id>` endpoint pushing real-time `booking:created`, `booking:update`, `job:event`, `chat:message`, `worker:location`, `support:accepted`, `support:message`.

### B. REST API Endpoints (Port `3000`)
| Group | Method & Path | Purpose |
| :--- | :--- | :--- |
| **Health** | `GET /health` | Server health check |
| **Auth** | `POST /api/auth/login` | Email/phone + password login (returns JWT + refresh token) |
| **Auth** | `POST /api/auth/renew` | Rotate refresh token |
| **Auth** | `POST /api/auth/logout` | Revoke refresh token |
| **Auth** | `POST /api/auth/register` | Registration portal (`registration-web/script.js`) |
| **Profile** | `GET/PATCH /api/auth/profile` | Read & update `fullName`, `address`, `(lat, lon)`, `languagePref` |
| **Workers** | `GET /api/workers/nearby` | KD-Tree nearest verified workers + ML `offerPkr` & `priceRange` |
| **Workers** | `GET /api/workers/:id/slots` | Free 1-hour slots excluding active bookings |
| **Maps** | `GET /api/maps/search?q=...` | Free OpenStreetMap Nominatim address search (`accept-language=en`) |
| **Maps** | `GET /api/maps/reverse?lat=&lon=` | Free reverse geocode for map pin |
| **ML Price** | `GET /api/price/estimate` | Fair price estimate (`category`, `description`, `distanceKm`, `hour`) |
| **ML Price** | `GET /api/price/meta` | Last trained time, sample count, MAE, RMSE |
| **ML Price** | `POST /api/price/retrain` | Retrain model on CSV + completed bookings |
| **Bookings** | `GET/POST /api/bookings` | List & create (`urgent` / `scheduled`) bookings |
| **Bookings** | `POST /api/bookings/:id/counter` | Customer price counteroffer |
| **Bookings** | `POST /api/bookings/:id/propose-time` | Customer time proposal (2-min deadline, max 3 misses) |
| **Bookings** | `POST /api/bookings/:id/accept-time` | Confirm booking & agreed price |
| **Bookings** | `POST /api/bookings/:id/end-negotiation` | End price negotiation (`ended`) |
| **Bookings** | `POST /api/bookings/:id/worker-event` | Worker events (`interested`, `declined`, `price_agreed`, `departed`, `arrived`, `request_start`, `request_completion`, `location`) |
| **Bookings** | `POST /api/bookings/:id/confirm-start` | Customer confirms start (`inProgress`) |
| **Bookings** | `POST /api/bookings/:id/confirm-complete` | Customer confirms completion (`completed`) |
| **Bookings** | `POST /api/bookings/:id/rate` | Save 1–5 star rating (once per completed job) |
| **Bookings** | `GET/POST /api/bookings/:id/messages` | Booking chat messages + optional `photoUrl` |
| **Support** | `GET/POST /api/support` | List & create support queries (blocks duplicate category with `409`) |
| **Support** | `POST /api/support/:id/accept` | Admin accepts query -> opens support chat |
| **Support** | `GET/POST /api/support/:id/messages` | Bidirectional customer-admin support chat |

### C. Frontend Files Added / Wired (`src/` & `registration-web/`)
- `src/services/apiConfig.ts` — Auto-detects laptop LAN IP from Expo Go `debuggerHost`/`hostUri` + 8s timeout.
- `src/services/auth/realAuthApi.ts` & `src/services/auth/index.ts` — Real `AuthApi`.
- `src/services/workers/realWorkersApi.ts` & `src/services/workers/index.ts` — Real `WorkersApi`.
- `src/services/customerBackend.ts` — `mapsApi`, `profileApi`, `bookingsApi`, `supportApi`.
- `src/components/InteractiveMap.tsx` & `src/components/LocationPicker.tsx` — HD OpenStreetMap + Satellite toggle + `expo-location` GPS (`My location`) + English address search.
- `src/app/(customer)/book/index.tsx`, `src/state/CustomerProvider.tsx`, `src/state/useBookingFlow.ts`, `src/state/useJobFlow.ts`, `src/state/useSupportFlow.ts`, `registration-web/script.js`.

---

## 2. How to Run & Verify Locally
1. **Backend:**
   ```bash
   cd backend
   npm install
   npm run typecheck
   npm test          # Runs test_step1.ts + test_step2.ts
   npm start         # Starts server on http://0.0.0.0:3000
   ```
2. **Frontend (Expo Go):**
   - Run `start-app.bat` in `Apna-Mistri/`, OR `npx expo start` in `Apna-Mistri/`.
   - Demo login: `customer@demo.test` / `demo1234`.

---

## 3. Step-by-Step Integration Workflow (For Integrator & AI Agent)

Follow these steps **in order** when merging Customer, Worker, and Admin modules:

### Step 1: Unify Backend Server & Reuse Shared Modules
- Keep `backend/` as the **single unified Node.js + TypeScript + SQLite server**.
- Add Worker routes (`backend/src/routes/workerApp.ts`) and Admin routes (`backend/src/routes/admin.ts`) into `backend/src/server.ts`.
- **Reuse directly (do NOT rewrite):**
  - `db.ts` (add any extra Worker/Admin columns like `cnic`, `verification_status`, `trust_score` to `workers` table).
  - `priceModel.ts` (`estimateFairPrice` for Worker incoming requests; `POST /api/price/retrain` for Admin).
  - `maps.ts` & `InteractiveMap.tsx` (reuse in Worker app).
  - `ws.ts` (`WsHub` — extend to track both `customerId` and `workerId` sockets).

### Step 2: Replace Customer Demo Timers with Live WebSocket Listener
- Currently `useBookingFlow.ts`, `useJobFlow.ts`, and `useSupportFlow.ts` still run local `DEMO_*_MS` timers so the Customer app works standalone before Worker/Admin are merged.
- Once Worker App calls `POST /api/bookings/:id/worker-event` and Admin calls `POST /api/support/:id/accept`:
  1. Connect a `WebSocket` client in `CustomerProvider.tsx` to `ws://<host>:3000/ws?userId=<customerId>`.
  2. Dispatch incoming `booking:update`, `job:event`, `chat:message`, `worker:location`, `support:accepted`, and `support:message` events into the React state stores.
  3. Remove the `DEMO_*_MS` `later(...)` timers in `useBookingFlow.ts`, `useJobFlow.ts`, and `useSupportFlow.ts`.

### Step 3: Wire Cross-App Features (Calls & Closed-App Push)
- **Voice Calls (`BACKEND(calls)` in `useCall.ts`):** Add WebRTC signaling over `/ws` (or `Linking.openURL('tel:' + workerPhone)` as a reliable fallback).
- **Background Push Alerts (`BACKEND(push-alerts)`):** Register Expo Push Tokens on login (`expo-notifications`) for when the app is closed.

### Step 4: Production & Build Checklist
- Set `JWT_SECRET`, `EXPO_PUBLIC_API_URL`, and `EXPO_PUBLIC_REGISTRATION_URL` via environment variables.
- Build standalone Android `.apk` via `eas build -p android --profile preview`.
