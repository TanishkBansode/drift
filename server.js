// Drift relay server: serves the static app and relays live locations
// between clients who share a room code. No accounts, no database —
// rooms exist only in memory while people are connected.
//
// Locations are end-to-end encrypted by clients (AES-256-GCM, room key
// from the invite link — see app.js). This relay only ever sees and
// forwards the opaque ciphertext blob `d`; it has no key and must never
// parse coordinates out of messages.
//
// Run:  node server.js        (PORT env var respected, default 5500)
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 5500;
const ROOT = __dirname;

// Only these files are ever served (no /server.js, no node_modules, no dotfiles).
// Text responses are pre-compressed once at startup (memory-cached), so repeat
// requests cost no CPU and transfer ~1/3 the bytes (app.js 51 KB -> ~17 KB).
const FILES = new Map();
for (const name of ["index.html", "app.js", "auth.js", "social.js", "relay.js", "router-worker.js", "search-worker.js", "config.js", "sw.js", "manifest.json", "favicon.svg", "icon-180.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "search-data/pune-places-2026-12-16-v2.json", "search-data/NOTICE.txt", "search-data/CDLA-Permissive-2.0.txt", "search-data/Apache-2.0.txt", "search-data/CC0-1.0.txt", "search-data/Foursquare-NOTICE.txt"]) {
  try {
    const data = fs.readFileSync(path.join(ROOT, name));
    const etag = `"${crypto.createHash("sha1").update(data).digest("hex").slice(0, 16)}"`;
    const gz = data.length > 1024 ? zlib.gzipSync(data, { level: 9 }) : null;
    const etagGz = gz ? etag.slice(0, -1) + "-gz\"" : null;
    FILES.set("/" + name, { data, etag, gz, etagGz });
  } catch (_) { /* optional files may not exist */ }
}
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent((req.url || "/").split("?")[0]); } catch { res.writeHead(400); return res.end("Bad request"); }
  if (urlPath === "/") urlPath = "/index.html";
  const file = FILES.get(urlPath);
  if (!file) { res.writeHead(404); return res.end("Not found"); }
  const wantsGz = file.gz && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  const body = wantsGz ? file.gz : file.data;
  const etag = wantsGz ? file.etagGz : file.etag;
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache", Vary: "Accept-Encoding" }); return res.end(); }
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(urlPath).toLowerCase()] || "application/octet-stream",
    "Cache-Control": "no-cache",
    ETag: etag,
    Vary: "Accept-Encoding",
    ...(wantsGz ? { "Content-Encoding": "gzip" } : {})
  });
  res.end(body);
});

// roomCode -> Map<clientId, {ws,name,sharing,locBlob,connected,lastLocAt}>
// locBlob is the client's last encrypted location (opaque base64url), kept only
// so a late joiner can be handed the same ciphertext everyone else received.
const rooms = new Map();
const MAX_ROOM = 32, LOC_MIN_MS = 250;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const ROOM_RE = /^[A-Z0-9-]{2,12}$/;
// iv(12) + ciphertext + GCM tag(16) of a ~90-byte payload, base64url:
// ~160 chars. Headroom up to 1024 rejects anything that is not a location blob.
const BLOB_RE = /^[A-Za-z0-9_-]{40,1024}$/;
const DATA_AVATAR_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
function sanitizeAvatar(raw) {
  if (typeof raw !== "string" || !raw) return null;
  if (raw.startsWith("data:")) {
    return raw.length <= 16000 && DATA_AVATAR_RE.test(raw) ? raw : null;
  }
  if (raw.length > 512) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u.toString() : null;
  } catch { return null; }
}

function broadcast(room, obj, exceptId) {
  const members = rooms.get(room);
  if (!members) return;
  const s = JSON.stringify(obj);
  for (const [id, peer] of members) {
    if (id === exceptId) continue;
    // Drop messages for a peer that's falling behind — stale positions are worthless.
    if (peer.ws.readyState === peer.ws.OPEN && peer.ws.bufferedAmount < 65536) peer.ws.send(s);
  }
}
function send(ws, obj) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); }
function peersList(room) {
  const members = rooms.get(room);
  if (!members) return [];
  // No coordinates here — only the last opaque encrypted blob, if any.
  return [...members.entries()].map(([id, p]) => ({
    id, uid: p.uid ?? null, name: p.name, avatar: p.avatar ?? null, sharing: p.sharing, connected: p.connected,
    loc: p.locBlob ?? null
  }));
}
function broadcastPeers(room) { broadcast(room, { type: "peers", peers: peersList(room) }); }

function removePeer(room, id, ws) {
  const members = rooms.get(room);
  if (!members) return false;
  const peer = members.get(id);
  if (!peer || (ws && peer.ws !== ws)) return false;
  members.delete(id);
  broadcastPeers(room);
  if (members.size === 0) rooms.delete(room);
  return true;
}

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 32 * 1024 });

// Dead-socket sweep: browsers can't send WS pings, so the server drives heartbeat.
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) { ws.terminate(); return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { }
  });
}, 30000);
heartbeat.unref?.();

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("error", () => { });
  let room = null, clientId = null;

  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }

    if (msg.type === "join") {
      const code = String(msg.room || "").trim().toUpperCase();
      const id = String(msg.id || "");
      const uid = typeof msg.uid === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(msg.uid) ? msg.uid : null;
      const name = String(msg.name || "Friend").trim().slice(0, 40) || "Friend";
      const avatar = sanitizeAvatar(msg.avatar);
      if (!ROOM_RE.test(code) || !ID_RE.test(id)) return;
      // A second join on the same socket must leave the previous room first.
      if (room && clientId) removePeer(room, clientId, ws);
      if (!rooms.has(code)) rooms.set(code, new Map());
      const members = rooms.get(code);
      if (!members.has(id) && members.size >= MAX_ROOM) {
        send(ws, { type: "error", message: "This room is full." });
        return;
      }
      room = code; clientId = id;
      members.set(id, { ws, uid, name, avatar, sharing: false, locBlob: null, connected: true, lastLocAt: 0 });
      send(ws, { type: "peers", peers: peersList(room) });
      broadcast(room, { type: "peers", peers: peersList(room) }, id);
      return;
    }

    if (!room || !clientId) return;
    const peer = rooms.get(room)?.get(clientId);
    if (!peer || peer.ws !== ws) return;

    if (msg.type === "loc") {
      // Encrypted location blob only. Anything carrying plaintext coordinates
      // (old clients) is dropped — the relay must never see a position.
      const d = typeof msg.d === "string" ? msg.d : "";
      if (!BLOB_RE.test(d)) return;
      if (Date.now() - peer.lastLocAt < LOC_MIN_MS) return;
      peer.lastLocAt = Date.now();
      const wasSharing = peer.sharing;
      peer.sharing = true;
      peer.locBlob = d;
      broadcast(room, { type: "loc", id: clientId, d }, clientId);
      if (!wasSharing) broadcastPeers(room);
    } else if (msg.type === "hide") {
      peer.sharing = false;
      peer.locBlob = null;
      broadcast(room, { type: "hide", id: clientId }, clientId);
      broadcastPeers(room);
    } else if (msg.type === "profile") {
      if (typeof msg.name === "string") {
        peer.name = msg.name.trim().slice(0, 40) || peer.name || "Friend";
      }
      if ("avatar" in msg) peer.avatar = sanitizeAvatar(msg.avatar);
      broadcastPeers(room);
    }
  });

  ws.on("close", () => {
    if (!room || !clientId) return;
    const members = rooms.get(room);
    const peer = members?.get(clientId);
    // Identity check: a stale socket must never delete its replacement
    // (reconnect race / second tab with the same session id).
    if (!peer || peer.ws !== ws) return;
    // Tombstone: keep the entry briefly so others see "disconnected, last seen …"
    // distinct from an explicit Hide (which erases the pin).
    peer.connected = false;
    peer.sharing = false;
    peer.locBlob = null; // don't hand a disconnected peer's last fix to new joiners
    broadcastPeers(room);
    const goneRoom = room, goneId = clientId;
    setTimeout(() => {
      const m = rooms.get(goneRoom);
      const p = m?.get(goneId);
      if (p && !p.connected) removePeer(goneRoom, goneId, null);
    }, 120000);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Drift running at http://localhost:${PORT}/`);
});
