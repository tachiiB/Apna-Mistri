<div align="center">

# APNA MISTRI

**Work Today · Grow Tomorrow**

A connected home-services marketplace for customers, skilled workers and administrators.

![Expo](https://img.shields.io/badge/Expo-58-111827?logo=expo)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Backend](https://img.shields.io/badge/Express-Backend-176B50)
![Database](https://img.shields.io/badge/SQLite-Storage-B89445)

[Quick start](#quick-start) · [Demo accounts](#demo-accounts) · [Registration](#registration) · [Workflows](#workflows) · [Troubleshooting](#troubleshooting) · [Verification](#verification)

</div>

---

> [!TIP]
> **New to the project?** Follow [Quick start](#quick-start) in terminal order. Each server stays in its own terminal, and the demo accounts are ready once the backend is seeded.

<details>
<summary><b>📚 Table of contents — click to explore</b></summary>

| Section | What you will find |
| --- | --- |
| [Overview](#overview) | The three interfaces at a glance |
| [Quick start](#quick-start) | Backend, customer, worker and admin setup |
| [Demo accounts](#demo-accounts) | Local seeded logins |
| [Registration](#registration) | Customer sign-up and worker approval |
| [Workflows](#workflows) | Five interactive Mermaid diagrams |
| [Troubleshooting](#troubleshooting) | Font, dependency, network and admin fixes |
| [Repository guide](#repository-guide) | Folder responsibilities and language support |
| [Verification](#verification) | Automated checks and manual smoke test |
| [Deployment notes](#deployment-notes) | Hosting options and Docker note |

</details>

### 🎯 Choose your path

| I want to… | Start here | You will need |
| --- | --- | --- |
| Run everything locally | [Quick start](#quick-start) | 3 terminals + Expo Go |
| Sign in immediately | [Demo accounts](#demo-accounts) | Backend with `SEED_DEMO=1` |
| Register a customer | [Customer registration](#customer-registration) | Registration terminal + customer app |
| Register a worker | [Worker registration and approval](#worker-registration-and-approval) | Registration terminal + admin approval |
| Understand the system | [Workflows](#workflows) | Five expandable diagrams |
| Fix a setup problem | [Troubleshooting](#troubleshooting) | The exact error message |

## Overview

| Customer app | Worker app | Admin dashboard |
| :--- | :--- | :--- |
| Find and book home services, agree on price and time, track jobs and rate workers. | Handle service requests and agreed jobs. | Review worker registrations and manage platform operations. |
| Expo Go · Android / iOS | Expo Go · Android / iOS | Browser · [Open dashboard](http://localhost:3000/admin) |

All three interfaces use the unified backend. This guide describes the integrated `zain-integration` baseline `a319b4e`, not the earlier frontend-only simulation.

## Quick start

### Before you begin

- Install Node.js and npm (use a Node release compatible with the backend's SQLite runtime), Git and Expo Go.
- Connect your phone and computer to the same Wi-Fi network. Disable VPNs if they interfere with local connectivity.
- Open the repository in your editor. The commands below use Windows PowerShell; each terminal starts at the repository root unless stated otherwise.

For a fresh checkout of the integration branch:

```powershell
git clone -b zain-integration https://github.com/tachiiB/Apna-Mistri.git
cd Apna-Mistri
git rev-parse --short HEAD
```

The documented baseline is `a319b4e`; a later branch head may differ. Do not reset an existing working tree just to follow this guide.

### Terminal layout

| Terminal | Working directory | Purpose |
| --- | --- | --- |
| 1 | `backend/` | API, database and admin web server |
| 2 | Repository root | Customer Expo server |
| 3 | `worker-app/` | Worker Expo server |
| 4 (optional) | Repository root | Customer registration website |
| 5 (optional) | `worker-app/` | Worker registration website |

Keep each required server running in its own terminal. Use a new terminal for subsequent commands rather than stopping a running server.

### 1. Start the backend

In Terminal 1:

```powershell
cd backend
npm install
$env:SEED_DEMO="1"
npm run dev
```

`npm install` installs backend dependencies. `SEED_DEMO=1` enables demo seeding for this PowerShell session. `npm run dev` starts the TypeScript server in watch mode on port **3000**. Keep this terminal open throughout testing.

Check that [the admin dashboard](http://localhost:3000/admin) loads in your computer's browser before starting the apps. Demo seeding is for local testing only; do not enable it in production.

### 2. Start the customer app

In Terminal 2, at the repository root:

```powershell
npm install
npx expo start
```

The first command installs the customer app dependencies; the second starts Metro and displays a QR code. Open Expo Go on your phone and scan the code. Wait for the Welcome screen, then sign in with the customer account below.

### 3. Start the worker app

In Terminal 3, starting at the repository root:

```powershell
cd worker-app
npm install
npx expo start
```

This starts a separate Expo server for the worker app. If Expo offers another port because the customer server is running, accept it. Scan the worker QR code in Expo Go, preferably on a second phone for end-to-end testing. Sign in with the worker account below.

The worker app supports Android and iOS, not web. Expo Go is the local testing path; native-only capabilities may require a development build and are not guaranteed by an Expo Go smoke test.

### 4. Open the admin dashboard

No additional admin server is needed. With Terminal 1 running, open **[http://localhost:3000/admin](http://localhost:3000/admin)** on your computer and sign in with the admin demo account. Keep the browser open while testing worker approval.

[Back to top](#apna-mistri)

## Demo accounts

> [!WARNING]
> Demo credentials below are seeded local accounts only. Never reuse them in production.

These seeded credentials are for local demo use only. They are not production accounts.

| Role | Demo identity | Email | Password |
| --- | --- | --- | --- |
| Customer | Ayesha Khan | `customer@demo.test` | `demo1234` |
| Worker | Usman Ahmed | `worker@demo.test` | `demo1234` |
| Admin | Admin | `admin@demo.test` | `demo1234` |

Use each account in its corresponding interface. If sign-in fails, confirm that the backend was started with demo seeding enabled and that the phone can reach the computer over the local network.

## Registration

> [!IMPORTANT]
> Keep the backend terminal running during registration. A worker form submission is not approval — an admin must approve the worker before normal sign-in.

The backend must remain running during both registration flows. Registration uses a separate local website opened from the app.

### Customer registration

In Terminal 4, at the repository root:

```powershell
npm run registration
```

This starts the customer registration website on port **8091**. Open the customer app, select **Register** on the Welcome screen, complete and submit the form, then return to the app and sign in with the newly registered credentials. Keep the registration terminal open until the form is submitted.

### Worker registration and approval

In Terminal 5, starting at the repository root:

```powershell
cd worker-app
npm run registration
```

Open the worker app and select **Register**. Complete and submit the registration form. The new worker remains pending until an administrator approves the registration. Open the admin dashboard, locate the pending worker registration and approve it. Return to the worker app and sign in with the new credentials.

Do not assume that a successful form submission means the worker is already approved.

## Workflows

The diagrams are high-level team guides, not exhaustive API or state-machine specifications. Expand each section to explore the corresponding flow.

<details open>
<summary><b>01 · Customer booking</b></summary>

```mermaid
flowchart TD
    A[Customer signs in] --> B[Find home service worker]
    B --> C[Request booking]
    C --> D[Agree on price and time]
    D --> E[Follow job progress]
    E --> F[Job completed]
    F --> G[Rate worker]
```

The customer finds a worker, arranges the service and follows the job through completion and rating.

</details>

<details>
<summary><b>02 · Worker operations</b></summary>

```mermaid
flowchart TD
    A[Approved worker signs in] --> B[Handle service request]
    B --> C[Agree on price and time]
    C --> D[Carry out agreed job]
    D --> E[Complete job]
```

The worker participates in the same booking lifecycle from the service-provider side.

</details>

<details>
<summary><b>03 · Admin operations</b></summary>

```mermaid
flowchart TD
    A[Admin signs in] --> B[Dashboard]
    B --> C[Review pending worker registration]
    C --> D{Approve worker?}
    D -->|Yes| E[Worker approved]
    D -->|Not yet| F[Worker remains pending]
    E --> B
    F --> B
```

This diagram focuses on the verified admin approval workflow rather than assuming additional dashboard actions.

</details>

<details>
<summary><b>04 · Registration and approval</b></summary>

```mermaid
flowchart TD
    A[Open app and select Register] --> B{Account type}
    B -->|Customer| C[Customer registration website]
    C --> D[Submit form]
    D --> E[Return to customer app and sign in]
    B -->|Worker| F[Worker registration website]
    F --> G[Submit form]
    G --> H[Pending approval]
    H --> I[Admin approves registration]
    I --> J[Return to worker app and sign in]
```

Customers return directly to sign-in after registration; workers require admin approval first.

</details>

<details open>
<summary><b>05 · System architecture</b></summary>

```mermaid
flowchart TD
    C[Customer app - Expo] <-->|API and WebSocket| B[Unified backend - Express]
    W[Worker app - Expo] <-->|API and WebSocket| B
    A[Admin dashboard - Web] <-->|HTTP| B
    R[Registration websites] --> B
    B <--> D[(SQLite)]
```

The backend serves the admin dashboard and coordinates the mobile apps and persistent data. Registration websites connect to the backend. WebSocket support is provided by the backend; the diagram does not specify individual event contracts.

</details>

[Back to top](#apna-mistri)

## Troubleshooting

<details>
<summary><b>Missing InterTight_100Thin or corrupt font package</b></summary>

Stop the affected Expo server with Ctrl+C. In the affected app directory (root for customer, `worker-app/` for worker), run:

```powershell
Remove-Item -Recurse -Force node_modules\@expo-google-fonts\inter-tight
npm install @expo-google-fonts/inter-tight
npx expo start -c
```

This removes the damaged local font package, reinstalls it and clears Metro's cache. Review any package manifest or lockfile changes before committing; dependency changes are not part of this documentation update.

</details>

<details>
<summary><b>Other corrupt dependencies or stale screens</b></summary>

Stop Expo. In the affected app directory, if dependencies are corrupt and a lockfile is present:

```powershell
Remove-Item -Recurse -Force node_modules
npm ci
npx expo start -c
```

`npm ci` reinstalls dependencies from the lockfile. For stale screens alone, try `npx expo start --clear` first. Never use `npm audit fix --force` as a routine setup fix.

</details>

<details>
<summary><b>Admin: too many sign-in attempts</b></summary>

For the local demo backend only, stop Terminal 1 with Ctrl+C, then restart from `backend/`:

```powershell
$env:SEED_DEMO="1"
npm run dev
```

Reload the dashboard and attempt sign-in once with the correct demo credentials. Do not repeatedly retry or bypass production rate limits.

</details>

<details>
<summary><b>Expo, network, ports or registration issues</b></summary>

| Symptom | Action |
| --- | --- |
| Expo SDK cannot be determined / Expo not installed | Run `npm install` in the affected app directory. |
| Unknown command `expo` | Use `npx expo start`, not `npm expo start`. |
| Phone cannot connect | Check same Wi-Fi and VPN settings. Open the Metro address shown under the QR code with `/status` appended in the phone browser. If unreachable, check Windows Firewall permissions for Node.js on your trusted network. |
| University or office Wi-Fi blocks access | Try a phone hotspot. `npx expo start --tunnel` may help Metro connectivity, but does not expose the backend or registration website. |
| Expo port already in use | Accept Expo's offer of another port. |
| Register does not open | Start the registration script in the correct app directory and check local network access. |
| Clone fails with RPC failed / early EOF | Retry with `git -c http.version=HTTP/1.1 clone --depth 1 -b zain-integration https://github.com/tachiiB/Apna-Mistri.git`. |

</details>

## Repository guide

| Path | Responsibility |
| --- | --- |
| `backend/` | Unified server and backend tests |
| `worker-app/` | Worker mobile app and registration website |
| `src/app/` | Customer Expo Router routes |
| `src/screens/`, `src/components/` | Customer screens and UI components |
| `src/state/`, `src/data/` | Customer state and data types |
| `src/services/` | Customer service interfaces and implementations |
| `src/i18n/` | Customer language resources |
| `registration-web/` | Customer registration website |
| `shared/calls/`, `shared/job-map/` | Shared packages used by both apps |

Historical frontend handoff references: [BACKEND_HANDOFF.md](BACKEND_HANDOFF.md) and [SIMULATIONS.md](SIMULATIONS.md). Use the integrated setup above for current local testing.

### Language support

The customer app and registration website support English and Roman Urdu. Users switch language on Welcome or Profile. For customer screen development, wrap English text in `t('...')`, add Roman Urdu translations in `src/i18n/romanUrdu.ts`, and use `useLanguage()` in new routes. Registration translations live in `registration-web/language.js`.

## Verification

> [!NOTE]
> Run automated checks first, then complete the manual checklist on a real phone. Expo Go does not prove every native capability.

Run these commands in separate terminals or sequentially from the indicated directories after installing dependencies. Stop local servers first if they conflict with test ports.

| Directory | Commands | Expected result |
| --- | --- | --- |
| `backend/` | `npm run typecheck` and `npm test` | Typecheck and all eight configured test suites pass. |
| Repository root | `npx tsc --noEmit` and `npm run lint` | Customer typecheck and lint pass. |
| `worker-app/` | `npx tsc --noEmit` and `npm run lint` | Worker typecheck and lint pass. |

### Manual smoke-test checklist

- [ ] Backend starts with demo seeding; admin dashboard loads.
- [ ] Customer and worker QR codes open their respective apps in Expo Go.
- [ ] All three demo accounts sign in to their correct interfaces.
- [ ] Customer registration opens, submits and permits sign-in.
- [ ] Worker registration opens and submits; approval is required before normal access.
- [ ] Admin approves the pending worker; the worker can sign in.
- [ ] Customer and worker can follow an agreed booking through completion; customer can rate the worker.
- [ ] All five Mermaid diagrams render on GitHub and navigation links work.

These are acceptance checks, not a claim that tests have already been executed.


### ✅ Local setup progress

- [ ] Terminal 1 — backend running on port 3000
- [ ] Terminal 2 — customer app open in Expo Go
- [ ] Terminal 3 — worker app open in Expo Go
- [ ] Browser — admin dashboard signed in
- [ ] Optional — customer and worker registration tested

[Back to top](#apna-mistri)

## Deployment notes

The backend and admin dashboard can be hosted together on one server (for example Oracle, Railway or Render), with persistent SQLite storage. Mobile distribution can use EAS Build for Android APK/AAB artifacts. Docker is optional, not required for local setup. These are deployment options, not verified production deployment instructions; configure production secrets and storage separately and disable demo seeding.

---

<div align="center">

**Apna Mistri · Team Developer Guide**

[Back to top](#apna-mistri)

</div>
