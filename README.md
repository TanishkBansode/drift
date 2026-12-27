# Drift

Live location sharing with friends in a private room, on a tilted 3D city map.
Enter your name, create (or join) a room with a code, and everyone in the room
sees each other's live positions — with smoothed movement trails, distance and
speed, meet-halfway, and follow mode.

No accounts, no database, no API keys. A small Node relay (`server.js`) serves
the app and forwards positions between room members over WebSocket.
Map tiles come from [OpenFreeMap](https://openfreemap.org) (no key required).

## Run it

```bash
npm install
npm start          # http://localhost:5500/
```

Open that address, enter your name, tap **New room**, then **Use my location**.
To invite someone, open the share sheet (timer button, bottom right) and
**Copy invite link** — the link contains the room code (`#room=XXXXXX`).
Anyone who opens it pre-fills the room; they add their name and join.

### On your phone

On the same Wi-Fi, open `http://<your-mac's-LAN-IP>:5500/`
(e.g. `ipconfig getifaddr en0` on macOS). Note browsers only allow
geolocation on HTTPS or localhost, so for real GPS on a phone put a tunnel
in front of the server, e.g.:

```bash
cloudflared tunnel --url http://localhost:5500
# or: ngrok http 5500
```

## Features

- **Rooms** — 6-character codes; the invite link is the capability, so only
  share it with people you trust.
- **Precision levels** — Exact (real GPS), Fuzzy (snapped to a ~400 m zone
  before sending), Hidden (paused — nobody sees you, session timer keeps
  running; **End sharing** stops the session entirely).
- **Timed sharing** — 15 min / 1 h / 4 h / no limit, with a live countdown and
  5-/1-minute expiry warnings. Sending is distance-throttled to save battery.
- **Live map** — smoothed, accuracy-gated movement trails with fading taper;
  speed/mode labels (Walking, Cycling, On a scooter, Driving, Stopped);
  meet-halfway point, follow mode, off-screen edge pills; three map themes
  (fiord, obsidian, daylight) via the ◐ button; POI/park/water/house-number
  labels that appear as you zoom in.
- **Foreground-only, honestly** — browsers pause GPS in background tabs, so
  keep Drift open and on screen while sharing (the server also expires
  stale positions and marks disconnected peers with a last-seen time).

## How it works

- `server.js` — static file server + in-memory WebSocket relay. Rooms live
  only in memory; nothing is persisted. Heartbeat ping/pong reaps dead
  sockets; broadcasts are rate-limited and validated.
- `app.js` — map + canvas overlay rendering, geolocation watch, room join,
  trail pipeline (accuracy gate → break on teleports → simplify → smooth).
- `index.html` — UI shell (inline CSS, MapLibre GL via CDN).

## Limitations

- The relay sees plaintext positions and names — treat the room link like a
  key, and don't share it publicly. There is no end-to-end encryption.
- The server must stay running (and the Mac awake) for anyone to connect.
- Sharing only works while the page is foregrounded; background tracking is
  not possible in a browser tab.
- This is a personal-use app, not a safety-certified product. Don't rely on
  it for emergencies.
