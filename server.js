// Drift relay server: serves the static app and relays live locations
// between clients who share a room code. No accounts, no database —
// rooms exist only in memory while people are connected.
//
// Run:  node server.js        (PORT env var respected, default 5500)
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 5500;
const ROOT = __dirname;

// Only these files are ever served (no /server.js, no node_modules, no dotfiles).
const FILES = new Map();
for (const name of ["index.html", "app.js", "config.js", "manifest.json", "favicon.svg"]) {
  try {
    const data = fs.readFileSync(path.join(ROOT, name));
    const etag = `"${crypto.createHash("sha1").update(data).digest("hex").slice(0, 16)}"`;
    FILES.set("/" + name, { data, etag });
  } catch (_) { /* optional files may not exist */ }
}
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml" };

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent((req.url || "/").split("?")[0]); } catch { res.writeHead(400); return res.end("Bad request"); }
  if (urlPath === "/") urlPath = "/index.html";
  const file = FILES.get(urlPath);
  if (!file) { res.writeHead(404); return res.end("Not found"); }
  if (req.headers["if-none-match"] === file.etag) { res.writeHead(304, { ETag: file.etag, "Cache-Control": "no-cache" }); return res.end(); }
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(urlPath).toLowerCase()] || "application/octet-stream",
    "Cache-Control": "no-cache",
    ETag: file.etag
  });
  res.end(file.data);
});

// roomCode -> Map<clientId, {ws,name,sharing,prec,acc,loc:{lat,lng,ts}|null,connected,lastLocAt}>
const rooms = new Map();
const MAX_ROOM = 32, LOC_MIN_MS = 250;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const ROOM_RE = /^[A-Z0-9-]{2,12}$/;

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
  return [...members.entries()].map(([id, p]) => ({
    id, name: p.name, sharing: p.sharing, connected: p.connected,
    prec: p.prec, acc: p.acc,
    lat: p.loc?.lat ?? null, lng: p.loc?.lng ?? null, ts: p.loc?.ts ?? null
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

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024 });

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
      const name = String(msg.name || "Friend").trim().slice(0, 40) || "Friend";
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
      members.set(id, { ws, name, sharing: false, prec: 0, acc: null, loc: null, connected: true, lastLocAt: 0 });
      send(ws, { type: "peers", peers: peersList(room) });
      broadcast(room, { type: "peers", peers: peersList(room) }, id);
      return;
    }

    if (!room || !clientId) return;
    const peer = rooms.get(room)?.get(clientId);
    if (!peer || peer.ws !== ws) return;

    if (msg.type === "loc") {
      const lat = Number(msg.lat), lng = Number(msg.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return;
      if (Date.now() - peer.lastLocAt < LOC_MIN_MS) return;
      peer.lastLocAt = Date.now();
      peer.prec = msg.prec === 1 ? 1 : 0;
      peer.acc = Number.isFinite(Number(msg.acc)) ? Math.min(10000, Math.max(0, Math.round(Number(msg.acc)))) : null;
      const wasSharing = peer.sharing;
      peer.sharing = true;
      peer.loc = { lat, lng, ts: Date.now() };
      broadcast(room, { type: "loc", id: clientId, lat, lng, ts: peer.loc.ts, prec: peer.prec, acc: peer.acc }, clientId);
      if (!wasSharing) broadcastPeers(room);
    } else if (msg.type === "hide") {
      peer.sharing = false;
      peer.loc = null;
      broadcast(room, { type: "hide", id: clientId }, clientId);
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
