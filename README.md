# Drift

Live location sharing in private, end-to-end encrypted rooms on a tilted 3D city map.

**Live:** https://drift-live-tb849.web.app

## Features

- **Serverless Firebase stack** — Firebase Hosting, Authentication (Google Sign-In), Cloud Firestore (profiles, friends, E2EE invites), and Realtime Database (ephemeral encrypted room relay).
- **Zero-knowledge E2EE**
  - Room locations and status notes are encrypted client-side with `AES-256-GCM` using a 32-byte secret carried only in the invite link's `#k=` fragment.
  - Friend invites are encrypted with the recipient's `ECDH P-256` public key (private key is non-extractable in **IndexedDB**). Plaintext room keys, invite URLs, coordinates, and status notes never touch Firebase.
  - Zero external routing, ETA, or geocoding API calls — distance and the local **Guide** bearing line are computed entirely on-device.
- **Rooms & Friends** — create/join encrypted rooms, nudge view-only members to share (`Request`), invite friends online or offline, set an ephemeral 20-minute **Status note** above your pin, and switch between **Auto / Light / Dark** themes (UI + OpenFreeMap vector tiles).
- **Installable PWA** — network-first service worker (`sw.js`) and crisp raster icons for Android and iOS home screens.

## Local development

```bash
npm install
npm start   # http://localhost:5500/
```

## Deployment (Firebase + GitHub Actions)

Every push to `main` deploys Firebase Hosting automatically via `.github/workflows/firebase-deploy.yml` (requires the `FIREBASE_SERVICE_ACCOUNT_DRIFT_LIVE_TB849` GitHub repository secret).

Manual deploy:

```bash
npx -y firebase-tools@latest deploy --only hosting,firestore:rules,database --project drift-live-tb849
```

Map tiles are provided by [OpenFreeMap](https://openfreemap.org).
