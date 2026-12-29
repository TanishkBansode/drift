# Drift

Live location sharing in private rooms, on a tilted 3D city map.

Create a room, share its invite link, and everyone in the room sees each
other's live position — with movement trails, distance and speed, meet-halfway,
and follow mode. No accounts, no database, no API keys.

## Features

- **Rooms** — create a room and share its invite link; locations are
  end-to-end encrypted with a key that lives only in that link.
- **Precision levels** — Exact, Fuzzy (±400 m zone), or Hidden (paused).
  Sharing is timed (15 min – 4 h, or no limit) and stops automatically.
- **Live map** — smoothed GPS trails, speed/mode labels, distance, ETA,
  off-screen indicators, and three map themes. POI, park, water, and
  house-number labels appear as you zoom in.

## Local development

```bash
npm install
npm start   # http://localhost:5500/
```

## Deployment

Drift is two pieces that can be deployed together or separately:

- a static client (`index.html`, `app.js`, …)
- a Node relay (`server.js`) that serves the client and forwards positions
  over a WebSocket endpoint at `/ws`

Deployed together (the default), one Node process serves both — any host
that runs Node works. Deployed separately (e.g. static hosting for the
client, a Node host for the relay), set `window.DRIFT_RELAY_URL` in
`config.js` to the relay's `wss://…/ws` address.

Note that browsers only expose geolocation on HTTPS or localhost, so serve
the page over HTTPS in production.

## How it works

- `server.js` — static file server + in-memory WebSocket relay. Rooms exist
  only while members are connected; nothing is persisted. It forwards only
  encrypted location blobs (`d`) and never sees plaintext coordinates.
- Locations are end-to-end encrypted in `app.js` (AES-256-GCM; HKDF key from
  a 32-byte room secret carried only in the invite link's `#k=` fragment).
- `app.js` — map, canvas overlay, geolocation, and (for trails)
  accuracy gating → teleport breaks → simplification → smoothing.
- `index.html` — UI shell and styles.

## Limitations

- The relay cannot read locations: clients encrypt them before sending, and
  the room key exists only in the invite link (and on each member's device).
  Anyone with the link can join and decrypt, so only share links with
  intended members. The relay still sees room codes, display names, connect
  times, and message timing/sizes. As with any web app, whoever serves the
  page itself could tamper with the code — use a deployment you trust.
  Typing only a room code no longer joins a room; paste the full invite link.
- Browsers pause geolocation in background tabs, so sharing works while the
  app is foregrounded. Stale positions expire and disconnected members are
  shown with a last-seen time.
- Map tiles are provided by [OpenFreeMap](https://openfreemap.org).
