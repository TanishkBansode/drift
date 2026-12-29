// Drift — real live sharing via the relay in server.js (WebSocket rooms).
// Anyone with the same room code sees each other's actual locations.
// Nothing is simulated and no location is sent unless sharing is on.
(() => {
  const $ = s => document.getElementById(s), cv = $("c"), X = cv.getContext("2d");
  const calm = matchMedia("(prefers-reduced-motion:reduce)").matches;

  const TH = {
    fiord: { road: "#2c3860", land: "#1b2443", top: "#3b4a7a", s1: "#2b375f", s2: "#232d50", water: "#123a5c", park: "#1d3d48" },
    obsidian: { road: "#25272d", land: "#0d0e11", top: "#2b2e36", s1: "#1e2027", s2: "#17191e", water: "#0b2030", park: "#12231b" },
    daylight: { road: "#fff", land: "#e8e6e1", top: "#f7f5f1", s1: "#cfccc5", s2: "#bdbab4", water: "#a9d3ea", park: "#c5e0bd" }
  };

  // ----- helpers -----
  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function showToast(text, isError = false) {
    const container = $("toastContainer");
    if (!container || !text) return;
    while (container.children.length >= 3) container.firstElementChild.remove();
    const toast = document.createElement("div");
    toast.className = isError ? "toast toast-error" : "toast";
    toast.innerHTML = `<span aria-hidden="true">${isError ? "⚠️" : "✓"}</span> <span>${escapeHtml(text)}</span>`;
    container.appendChild(toast);
    setTimeout(() => { toast.classList.add("toast-fadeout"); setTimeout(() => toast.remove(), 260); }, 3200);
  }
  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch (_) { }
    try {
      const el = document.createElement("textarea");
      el.value = text; el.setAttribute("readonly", ""); el.style.position = "absolute"; el.style.left = "-9999px";
      document.body.appendChild(el); el.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(el);
      if (ok) return true;
    } catch (_) { }
    window.prompt("Copy this invite link:", text);
    return true;
  }

  const PALETTE = ["#ffb648", "#5ee6b0", "#6fd3ff", "#ff7a9c", "#b79cff", "#ffd86f", "#7ae7d4", "#ff9d6f"];
  function colorFor(id) {
    let h = 0;
    for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }

  // ----- identity / room -----
  // Ephemeral per-session id (deliberately not persisted: no cross-room linkability).
  const clientId = crypto.randomUUID ? crypto.randomUUID() : "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  let myName = localStorage.getItem("drift:name") || "";
  let roomCode = "";
  function genRoomCode() {
    const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    return [...bytes].map(b => chars[b % chars.length]).join("");
  }
  function parseRoomInput(value) {
    const v = String(value || "");
    const m = v.match(/room=([A-Za-z0-9-]+)/);
    const raw = (m ? m[1] : v).trim().toUpperCase().replace(/\s+/g, "");
    return /^[A-Z0-9-]{2,12}$/.test(raw) ? raw : "";
  }

  // ----- end-to-end encryption -----
  // The room code alone is NOT the key: it is sent to the relay for routing,
  // so the relay knows it. The encryption secret is 32 random bytes that only
  // ever travel in the invite link's URL fragment (#k=…, never sent to any
  // server) and in this device's localStorage. Locations are AES-256-GCM
  // encrypted with an HKDF key derived from that secret, so the relay only
  // ever forwards ciphertext blobs (`d`) it cannot read, store-peek, or forge.
  let roomSecretB64 = "", roomSecretCode = "", roomCryptoKey = null, roomEpoch = 0;
  const _enc = new TextEncoder(), _dec = new TextDecoder();
  function b64urlEncode(bytes) {
    let s = ""; bytes.forEach(b => { s += String.fromCharCode(b); });
    return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  }
  function b64urlDecode(str) {
    let s = String(str).replaceAll("-", "+").replaceAll("_", "/");
    while (s.length % 4) s += "=";
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function secretIsValid(s) { try { return !!s && b64urlDecode(s).length === 32; } catch (_) { return false; } }
  function genRoomSecretB64() { return b64urlEncode(crypto.getRandomValues(new Uint8Array(32))); }
  // Accepts a bare code, a pasted invite link, or our own #room=…&k=… fragment.
  function parseInvite(value) {
    const code = parseRoomInput(value);
    const m = String(value || "").match(/(?:^|[?&#])k=([A-Za-z0-9_-]{20,80})/);
    return { code, secret: m && secretIsValid(m[1]) ? m[1] : null };
  }
  async function deriveRoomKey(secretB64, code) {
    const base = await crypto.subtle.importKey("raw", b64urlDecode(secretB64), { name: "HKDF" }, false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: _enc.encode("drift-room-loc-v1:" + code) },
      base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  // Wire blob: base64url( iv(12) || AES-GCM(payload) ), AAD binds it to the sender.
  async function encryptLocBlob(payload, fromId, key) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: _enc.encode("drift-loc-v1:" + fromId) }, key, _enc.encode(JSON.stringify(payload)));
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv); out.set(new Uint8Array(ct), 12);
    return b64urlEncode(out);
  }
  async function decryptLocBlob(blob, fromId, key) {
    const raw = b64urlDecode(blob);
    if (raw.length < 12 + 16 + 2) throw new Error("short blob");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: _enc.encode("drift-loc-v1:" + fromId) }, key, raw.slice(12));
    return JSON.parse(_dec.decode(pt));
  }
  function ingestDecrypted(p, m) {
    if (!m || !Number.isFinite(m.lat) || !Number.isFinite(m.lng) || m.lat < -90 || m.lat > 90 || m.lng < -180 || m.lng > 180) return;
    // Drop stale/replayed fixes: a relayed older ciphertext must not move a pin backwards.
    if (p.updatedAt && Number.isFinite(m.ts) && m.ts < p.updatedAt) return;
    ingest(p, m.lat, m.lng, Number.isFinite(m.ts) ? m.ts : Date.now(), m.prec === 1 ? 1 : 0, Number.isFinite(m.acc) ? Math.min(10000, Math.max(0, m.acc)) : null);
  }
  {
    const hashInvite = parseInvite(location.hash);
    const storedCode = localStorage.getItem("drift:room") || "";
    const storedSecret = localStorage.getItem("drift:roomkey") || "";
    roomCode = hashInvite.code || storedCode;
    let initSecret = hashInvite.secret;
    if (!initSecret && storedCode && storedCode === roomCode && secretIsValid(storedSecret)) initSecret = storedSecret;
    if (initSecret) { roomSecretB64 = initSecret; roomSecretCode = roomCode; }
    $("yourName").value = myName;
    $("roomCode").value = roomCode;
  }

  // ----- state -----
  let ws = null, wsOpen = false, reconnectTimer = null, retryMs = 1000;
  let entered = false, sharing = false; // sharing = actively sending right now
  let prec = 0; // 0 exact, 1 fuzzy, 2 hidden (paused)
  let durSec = 3600, left = 3599;
  let shareDeadline = 0; // ms epoch, Infinity = no limit, 0 = no session
  let warned300 = false, warned60 = false;
  let wakeLock = null, gotFirstPeers = false, pendingShareSend = false;
  let locEncryptChain = Promise.resolve(); // serializes encryption so fixes stay in order
  let wid = null, lastCoords = null, meHasFix = false, lastGeoErrorToast = 0, lastSent = null;
  let sel = null, follow = false, meet = null, hits = [], k = 0;
  let viewVer = 0, dirty = true, mapMoving = false, lastDraw = 0, lastFollowKey = "";
  let A = [73.8567, 18.5204], me = { x: 0, y: 0 }, anchorVer = 0; // anchorVer bumps when A jumps to our first fix
  const peers = new Map(); // id -> {id,n,dn,color,ll,updatedAt,live,gone,prec,acc,history,vel,hasVel,heading}
  const elName = $("name"), elStats = $("stats"), elDirs = $("directions");

  // ----- websocket relay -----
  function sendWS(obj) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
  function connectWS() {
    clearTimeout(reconnectTimer);
    try { ws?.close(); } catch (_) { }
    gotFirstPeers = false;
    const relayOverride = (window.DRIFT_RELAY_URL || "").trim();
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const sock = new WebSocket(relayOverride || `${proto}//${location.host}/ws`);
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      wsOpen = true; retryMs = 1000;
      sendWS({ type: "join", id: clientId, name: myName, room: roomCode });
      updateWho();
    };
    sock.onmessage = e => {
      if (ws !== sock) return;
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.type === "peers") onPeers(msg.peers || []);
      else if (msg.type === "loc") {
        // Ciphertext only — plaintext coordinates are never accepted from the relay.
        if (typeof msg.d !== "string" || !roomCryptoKey) return;
        const p = peers.get(msg.id); if (!p) return;
        const ep = roomEpoch, key = roomCryptoKey, fromId = msg.id;
        decryptLocBlob(msg.d, fromId, key)
          .then(m => { if (ep === roomEpoch && peers.get(fromId) === p) ingestDecrypted(p, m); })
          .catch(() => { }); // wrong key / tampered blob: drop silently
      }
      else if (msg.type === "hide") { const p = peers.get(msg.id); if (p) { p.live = false; p.gone = false; afterPeersChanged(); } }
      else if (msg.type === "error") showToast(msg.message || "Server error", true);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      wsOpen = false;
      updateWho();
      if (entered) {
        const delay = retryMs + Math.random() * retryMs * 0.3;
        retryMs = Math.min(30000, retryMs * 2);
        reconnectTimer = setTimeout(connectWS, delay);
      }
    };
    sock.onerror = () => { try { sock.close(); } catch (_) { } };
  }
  function fastReconnect() {
    if (!entered || (ws && ws.readyState === WebSocket.OPEN)) return;
    retryMs = 1000;
    connectWS();
  }

  function onPeers(list) {
    const wasFirstSnapshotDone = gotFirstPeers;
    const seen = new Set();
    for (const entry of list) {
      if (!entry.id || entry.id === clientId) continue;
      seen.add(entry.id);
      let p = peers.get(entry.id);
      const isNew = !p;
      if (!p) {
        p = { id: entry.id, n: entry.name || "Friend", dn: entry.name || "Friend", color: colorFor(entry.id), ll: null, updatedAt: 0, live: false, gone: false, prec: 0, acc: null, history: [], vel: null, hasVel: false, heading: -Math.PI / 2 };
        peers.set(entry.id, p);
      }
      p.n = entry.name || p.n;
      if (entry.connected === false) { p.gone = true; p.live = false; }
      else {
        p.gone = false;
        if (entry.sharing && entry.loc) {
          // Snapshot carries the peer's last ciphertext; decrypt locally.
          const ep = roomEpoch, key = roomCryptoKey, fromId = entry.id;
          if (key) decryptLocBlob(entry.loc, fromId, key)
            .then(m => { if (ep === roomEpoch && peers.get(fromId) === p) ingestDecrypted(p, m); })
            .catch(() => { });
        }
        else p.live = false;
      }
      if (isNew && entered && wasFirstSnapshotDone) showToast(`${p.n} joined the room`);
    }
    for (const id of [...peers.keys()]) if (!seen.has(id)) peers.delete(id);
    // Disambiguate duplicate display names ("Alex", "Alex (2)") — self counts too.
    const counts = new Map();
    counts.set(myName, 1);
    for (const p of peers.values()) {
      const c = (counts.get(p.n) || 0) + 1;
      counts.set(p.n, c);
      p.dn = c > 1 ? `${p.n} (${c})` : p.n;
    }
    gotFirstPeers = true;
    // Consent: hold the first outgoing fix until we have seen who's in the room.
    if (pendingShareSend && sharing && lastCoords) { pendingShareSend = false; sendLoc(lastCoords, true); }
    afterPeersChanged();
  }
  function afterPeersChanged() {
    if (sel && !peers.get(sel.id)?.live) {
      sel = null; meet = null; follow = false;
      $("card").hidden = true; elDirs.hidden = true; $("follow").textContent = "Follow";
    }
    updateWho();
    updateSheetInfo();
    if (!$("list").hidden) scheduleRenderList();
  }
  let listTimer = null;
  function scheduleRenderList() {
    if (listTimer) return;
    listTimer = setTimeout(() => { listTimer = null; if (!$("list").hidden) renderList(); }, 400);
  }

  // ----- trail geometry (pure: lng/lat in, ground metres out; cached-build only) -----
  // History stores lng/lat/t/acc ONLY — never anchor-relative x/y. Ground metres are
  // always derived via the *current* anchor at build/use time, so when updateMe()
  // re-anchors A on our first fix, pre-fix points reproject to their true place
  // instead of rendering displaced by the whole anchor shift (the giant streak).
  // === TRAIL PURE START ===
  const TRAIL_BUCKETS = 6;
  const TRAIL_WIDTHS = [1.1, 1.5, 1.9, 2.4, 2.9, 3.4]; // tail -> head, head <= 3.5px
  const TRAIL_ALPHAS = [.16, .28, .42, .60, .79, .96];
  const TRAIL_MAX_ACC = 50, TRAIL_BREAK_M = 100, TRAIL_BREAK_MS = 90000;
  function _dpSimplify(pts, eps) {
    if (pts.length <= 2) return pts.slice();
    const keep = new Array(pts.length).fill(false);
    keep[0] = keep[pts.length - 1] = true;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [s, e] = stack.pop();
      let dmax = 0, idx = -1;
      const ax = pts[s][0], ay = pts[s][1];
      const dx = pts[e][0] - ax, dy = pts[e][1] - ay, lenSq = dx * dx + dy * dy;
      for (let i = s + 1; i < e; i++) {
        const px = pts[i][0] - ax, py = pts[i][1] - ay;
        const d = lenSq ? Math.abs(px * dy - py * dx) / Math.sqrt(lenSq) : Math.hypot(px, py);
        if (d > dmax) { dmax = d; idx = i; }
      }
      if (idx > 0 && dmax > eps) { keep[idx] = true; stack.push([s, idx], [idx, e]); }
    }
    return pts.filter((_, i) => keep[i]);
  }
  function _chaikin(pts, iterations) {
    let out = pts;
    for (let it = 0; it < iterations && out.length > 2; it++) {
      const nxt = [out[0]];
      for (let i = 0; i < out.length - 1; i++) {
        const a = out[i], b = out[i + 1];
        nxt.push([a[0] * .75 + b[0] * .25, a[1] * .75 + b[1] * .25]);
        nxt.push([a[0] * .25 + b[0] * .75, a[1] * .25 + b[1] * .75]);
      }
      nxt.push(out[out.length - 1]);
      out = nxt;
    }
    return out;
  }
  // hist: [{lng,lat,t,acc}], curr: {lng,lat,t,acc}|null, toXY([lng,lat]) -> {x,y}
  // -> smoothed ground-metre segments [[[x,y],...],...], each >= 2 points.
  // Pipeline: accuracy gate -> segment breaks (teleport/time gap) -> duplicate
  // collapse -> spike rejection -> Douglas-Peucker (2.5m) -> Chaikin x2.
  function buildTrailSegments(hist, curr, toXY) {
    const raw = [];
    const pushPt = (ll, t, acc) => {
      if (Number.isFinite(acc) && acc > TRAIL_MAX_ACC) return;
      const q = toXY(ll);
      raw.push({ x: q.x, y: q.y, t: t || 0 });
    };
    for (const h of hist || []) pushPt([h.lng, h.lat], h.t, h.acc);
    if (curr) pushPt([curr.lng, curr.lat], curr.t, curr.acc);
    const segs = [];
    let seg = [];
    for (const pt of raw) {
      const prev = seg[seg.length - 1];
      if (prev) {
        const dt = pt.t - prev.t, d = Math.hypot(pt.x - prev.x, pt.y - prev.y);
        if (dt < 0 || dt > TRAIL_BREAK_MS || d > TRAIL_BREAK_M) { segs.push(seg); seg = []; }
        else if (d < 1) continue; // stationary heartbeat duplicates
      }
      seg.push(pt);
    }
    if (seg.length) segs.push(seg);
    const out = [];
    for (let segPts of segs) {
      if (segPts.length > 2) {
        const kept = [segPts[0]];
        for (let i = 1; i < segPts.length - 1; i++) {
          const a = kept[kept.length - 1], b = segPts[i], c = segPts[i + 1];
          const dab = Math.hypot(b.x - a.x, b.y - a.y), dbc = Math.hypot(c.x - b.x, c.y - b.y), dac = Math.hypot(c.x - a.x, c.y - a.y);
          if (dab > 30 && dbc > 30 && dac < dab * .4 && dac < dbc * .4) continue; // one-off spike
          kept.push(b);
        }
        kept.push(segPts[segPts.length - 1]);
        segPts = kept;
      }
      if (segPts.length < 2) continue;
      let pts = segPts.map(p => [p.x, p.y]);
      pts = _dpSimplify(pts, 2.5);
      pts = _chaikin(pts, 2);
      if (pts.length >= 2) out.push(pts);
    }
    return out;
  }
  // Ground-metre segments -> TRAIL_BUCKETS Path2D buckets by cumulative length,
  // with interpolated boundary points so even a 2-point trail tapers. Segment
  // breaks stay separate subpaths (moveTo), so no bucket ever bridges a teleport.
  function trailPaths(segs) {
    const paths = Array.from({ length: TRAIL_BUCKETS }, () => new Path2D());
    let total = 0;
    const segLens = segs.map(s => {
      let L = 0;
      for (let i = 1; i < s.length; i++) L += Math.hypot(s[i][0] - s[i - 1][0], s[i][1] - s[i - 1][1]);
      total += L;
      return L;
    });
    if (!total) return paths;
    let cumBase = 0;
    segs.forEach((s, si) => {
      const pts = [{ p: s[0], cum: cumBase }];
      let cum = cumBase;
      for (let i = 1; i < s.length; i++) {
        const a = s[i - 1], b = s[i];
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]), start = cum;
        cum += L;
        for (let bk = 1; bk < TRAIL_BUCKETS; bk++) {
          const th = total * bk / TRAIL_BUCKETS;
          if (L > 0 && th > start && th < cum) {
            const f = (th - start) / L;
            pts.push({ p: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], cum: th });
          }
        }
        pts.push({ p: b, cum });
      }
      cumBase += segLens[si];
      let curB = -1;
      pts.forEach((entry, idx) => {
        const b = Math.min(TRAIL_BUCKETS - 1, Math.floor(entry.cum / total * TRAIL_BUCKETS));
        const sp = pr(entry.p[0], entry.p[1]);
        if (b !== curB) {
          paths[b].moveTo(sp[0], sp[1]);
          if (idx > 0) { const pp = pts[idx - 1].p, q = pr(pp[0], pp[1]); paths[b].lineTo(q[0], q[1]); paths[b].lineTo(sp[0], sp[1]); }
          curB = b;
        } else paths[b].lineTo(sp[0], sp[1]);
      });
    });
    return paths;
  }
  // === TRAIL PURE END ===

  // ----- peer motion (trails + speed label from real received positions) -----
  function ingest(p, lat, lng, ts, precIn, accIn) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const updatedAt = ts || Date.now();
    const acc = Number.isFinite(accIn) ? accIn : null;
    const wasPrec = p.prec;
    // Pin always moves to the newest fix, whatever happens to the trail below.
    p.ll = [lng, lat]; p.updatedAt = updatedAt; p.live = true; p.gone = false;
    p.prec = precIn === 1 ? 1 : 0;
    p.acc = acc;
    dirty = true;
    const history = p.history || (p.history = []);
    if (p.prec === 1) {
      // Fuzzy fixes are snapped to a ~400m grid and must never form a trail;
      // drop any exact trail so it cannot resurrect when precision flips back.
      history.length = 0; p._tk = null; p.vel = null; p.hasVel = false;
      if (!$("list").hidden) scheduleRenderList();
      updateWho();
      return;
    }
    if (wasPrec === 1) { history.length = 0; p._tk = null; } // fresh exact trail
    // Accuracy gate for trail/velocity only (pin above already updated).
    if (acc !== null && acc > TRAIL_MAX_ACC) {
      if (!$("list").hidden) scheduleRenderList();
      updateWho();
      return;
    }
    const xy = xyFromLL([lng, lat]);
    const last = history[history.length - 1];
    if (last && last.t === updatedAt && last.lng === lng && last.lat === lat) return;
    // Always re-derive metres from lng/lat in the *current* frame. The old code
    // stored anchor-relative x/y at ingest time; after updateMe() re-anchored A
    // on our first fix those stale coords rendered a phantom point kilometres
    // away — the straight streak across the map.
    const lastXY = last ? xyFromLL([last.lng, last.lat]) : null;
    if (!last || Math.hypot(xy.x - lastXY.x, xy.y - lastXY.y) > 2 || updatedAt - last.t > 15000) {
      history.push({ lng, lat, t: updatedAt, acc }); // lng/lat only: frame-independent
      p.history = history.filter(h => updatedAt - h.t < 5 * 60000).slice(-30);
      let anchor = null, anchorIdx = -1;
      for (let i = p.history.length - 2; i >= 0; i--) { if (updatedAt - p.history[i].t >= 12000) { anchor = p.history[i]; anchorIdx = i; break; } }
      if (!anchor && p.history.length > 1) { anchor = p.history[p.history.length - 2]; anchorIdx = p.history.length - 2; }
      if (anchor) {
        const aXY = xyFromLL([anchor.lng, anchor.lat]);
        const dt = (updatedAt - anchor.t) / 1000;
        // Never measure velocity across a teleport (>100m step) or a long gap.
        let crossedBreak = false;
        for (let i = anchorIdx + 1; i < p.history.length; i++) {
          const a = xyFromLL([p.history[i - 1].lng, p.history[i - 1].lat]), b = xyFromLL([p.history[i].lng, p.history[i].lat]);
          const dtSeg = p.history[i].t - p.history[i - 1].t;
          if (dtSeg < 0 || dtSeg > TRAIL_BREAK_MS || Math.hypot(b.x - a.x, b.y - a.y) > TRAIL_BREAK_M) { crossedBreak = true; break; }
        }
        if (crossedBreak) { p.vel = null; p.hasVel = false; p.heading = -Math.PI / 2; }
        else if (dt >= 3) {
          const vx = (xy.x - aXY.x) / dt, vy = (xy.y - aXY.y) / dt;
          const sp = Math.hypot(vx, vy);
          if (sp <= 60) {
            const nv = sp < 0.4 ? { x: 0, y: 0 } : { x: vx, y: vy };
            p.vel = p.vel && sp >= 0.4 ? { x: p.vel.x * .35 + nv.x * .65, y: p.vel.y * .35 + nv.y * .65 } : nv;
            p.hasVel = true;
            if (Math.hypot(p.vel.x, p.vel.y) >= 0.5) p.heading = Math.atan2(p.vel.y, p.vel.x);
          }
        }
      }
    }
    if (!$("list").hidden) scheduleRenderList();
    updateWho();
  }
  function personPos(p) {
    const base = xyFromLL(p.ll);
    return { x: base.x, y: base.y, a: p.heading ?? -Math.PI / 2 };
  }
  function speedOf(p) { return p.hasVel && p.vel ? Math.hypot(p.vel.x, p.vel.y) : null; }
  function modeLabel(p) {
    if (p.prec === 1) return "Fuzzy zone";
    const s = speedOf(p);
    if (s === null) return "Sharing now";
    if (s < 0.6) return "Stopped";
    if (s < 1.8) return "Walking";
    if (s < 7) return "Cycling";
    if (s < 16) return "On a scooter";
    return "Driving";
  }

  // ----- canvas geometry -----
  let W, H;
  function size() {
    const d = Math.min(devicePixelRatio || 1, 2);
    W = innerWidth; H = innerHeight;
    cv.width = W * d; cv.height = H * d;
    X.setTransform(d, 0, 0, d, 0, 0);
  }
  size();
  let rzTimer = null;
  addEventListener("resize", () => {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(() => { if (innerWidth !== W || innerHeight !== H) { size(); dirty = true; } }, 150);
  });
  const kx = () => 111320 * Math.cos(A[1] * Math.PI / 180);
  const ll = (x, y) => [A[0] + x / kx(), A[1] - y / 110540];
  const xyFromLL = ([lng, lat]) => ({ x: (lng - A[0]) * kx(), y: (A[1] - lat) * 110540 });
  function pr(x, y, h = 0) { const q = map.project(ll(x, y)); return [q.x, q.y - h * k]; }
  function poly(pts, fill) { X.beginPath(); pts.forEach((p, i) => i ? X.lineTo(...p) : X.moveTo(...p)); X.closePath(); X.fillStyle = fill; X.fill(); }
  function circle(x, y, r, fill, stroke) {
    X.beginPath(); X.arc(x, y, r, 0, 7);
    if (fill) { X.fillStyle = fill; X.fill(); }
    if (stroke) { X.strokeStyle = stroke; X.lineWidth = 2; X.stroke(); }
  }
  const UNIT = Array.from({ length: 48 }, (_, i) => { const a = i / 48 * Math.PI * 2; return [Math.cos(a), Math.sin(a)]; });
  const ringCache = new Map();
  function ringPath(cx, cy, r) {
    const key = `${viewVer}|${anchorVer}|${Math.round(cx)},${Math.round(cy)},${Math.round(r)}`;
    let path = ringCache.get(key);
    if (!path) {
      path = new Path2D();
      UNIT.forEach(([ux, uy], i) => { const q = pr(cx + ux * r, cy + uy * r); i ? path.lineTo(q[0], q[1]) : path.moveTo(q[0], q[1]); });
      path.closePath();
      if (ringCache.size > 32) ringCache.clear();
      ringCache.set(key, path);
    }
    return path;
  }
  const DAY = { "#ffb648": "#92400e", "#5ee6b0": "#047857", "#6fd3ff": "#0369a1", "#ff7a9c": "#be123c", "#b79cff": "#6d28d9", "#ffd86f": "#854d0e", "#7ae7d4": "#0f766e", "#ff9d6f": "#c2410c", "#fff": "#14182b" };
  const pillW = new Map();
  function pill(x, y, text, c) {
    const dk = document.body.dataset.m !== "daylight";
    let w = pillW.get(text);
    if (w === undefined) {
      X.font = '600 12.5px "Space Grotesk",sans-serif';
      w = X.measureText(text).width + 22;
      if (pillW.size > 512) pillW.clear();
      pillW.set(text, w);
    }
    const h = 26;
    X.fillStyle = "rgba(4,8,20,.22)"; X.beginPath(); X.roundRect(x - w / 2, y - h / 2 + 3, w, h, h / 2); X.fill();
    X.fillStyle = dk ? "rgba(13,19,42,.92)" : "rgba(255,255,255,.95)"; X.beginPath(); X.roundRect(x - w / 2, y - h / 2, w, h, h / 2); X.fill();
    X.strokeStyle = dk ? "rgba(255,255,255,.18)" : "rgba(20,24,43,.14)"; X.lineWidth = 1; X.stroke();
    X.font = '600 12.5px "Space Grotesk",sans-serif';
    X.fillStyle = dk ? c : (DAY[c] || "#14182b");
    X.textAlign = "center"; X.textBaseline = "middle"; X.fillText(text, x, y + 1);
  }
  const distTo = p => Math.hypot(p.x - me.x, p.y - me.y);
  const fm = d => d < 1000 ? Math.round(d / 10) * 10 + " m" : (d / 1000).toFixed(1) + " km";
  const mins = (d, v) => Math.max(1, Math.round(d * 1.25 / Math.max(v, 0.1) / 60));
  function arc(a, b, c, T) {
    X.beginPath();
    for (let i = 0; i <= 30; i++) {
      const f = i / 30;
      const q = pr(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, Math.sin(f * Math.PI) * Math.hypot(b.x - a.x, b.y - a.y) * .3);
      i ? X.lineTo(...q) : X.moveTo(...q);
    }
    X.strokeStyle = "rgba(5,8,18,.30)"; X.lineWidth = 5; X.lineCap = "round"; X.stroke(); // underlay keeps the arc readable on light maps
    X.strokeStyle = c; X.lineWidth = 2.25; X.setLineDash([7, 7]); X.lineDashOffset = calm ? 0 : -T * 25; X.stroke(); X.setLineDash([]);
  }

  function frame(ms) {
    requestAnimationFrame(frame);
    if (!entered || document.hidden || !map) return;
    if (calm) { if (!dirty) return; }
    else if (ms - lastDraw < 33 && !mapMoving) return; // 30 fps overlay is visually identical, half the CPU
    dirty = false; lastDraw = ms;
    const T = ms / 1000;
    X.clearRect(0, 0, W, H); hits = [];
    if (sel?.live && follow) {
      const q = personPos(sel), c = ll(q.x, q.y);
      const fk = `${Math.round(c[0] * 1e6)},${Math.round(c[1] * 1e6)}`;
      if (fk !== lastFollowKey) { lastFollowKey = fk; map.jumpTo({ center: c }); }
    }
    k = 512 * 2 ** map.getZoom() / (40075017 * Math.cos(A[1] * Math.PI / 180)) * Math.sin(map.getPitch() * Math.PI / 180);

    if (meHasFix) {
      const m = pr(me.x, me.y), beat = calm ? .4 : T % 2 / 2;
      if (prec == 1) {
        // Ring is drawn around the snapped point actually sent, not an arbitrary offset.
        let sx = me.x + 90, sy = me.y - 70;
        if (lastCoords) {
          const q = 0.004;
          const slat = Math.round(lastCoords.latitude / q) * q, slng = Math.round(lastCoords.longitude / q) * q;
          const v = xyFromLL([slng, slat]); sx = v.x; sy = v.y;
        }
        const rp = ringPath(sx, sy, 400);
        X.fillStyle = "#6fd3ff22"; X.fill(rp);
        X.strokeStyle = "rgba(111,211,255,.65)"; X.lineWidth = 1.5; X.stroke(rp);
        pill(...pr(sx, sy - 400), "400 m zone", "#6fd3ff");
      } else if (prec == 0) {
        const rp = ringPath(me.x, me.y, me.acc || 20);
        X.fillStyle = "#4f7cff22"; X.fill(rp);
        X.strokeStyle = "rgba(255,255,255,.55)"; X.lineWidth = 1.25; X.stroke(rp);
        const pr2 = 20 + beat * 70;
        const e = pr(me.x + pr2, me.y), n = pr(me.x, me.y - pr2);
        X.beginPath();
        X.ellipse(m[0], m[1], Math.hypot(e[0] - m[0], e[1] - m[1]), Math.hypot(n[0] - m[0], n[1] - m[1]), Math.atan2(e[1] - m[1], e[0] - m[0]), 0, 6.2832);
        X.strokeStyle = document.body.dataset.m === "daylight" ? `rgba(37,99,235,${1 - beat})` : `rgba(255,255,255,${1 - beat})`;
        X.lineWidth = 2; X.stroke();
        if (Number.isFinite(me.h)) {
          const a = me.h * Math.PI / 180;
          poly([m, ...[-.35, .35].map(o => pr(me.x + Math.sin(a + o) * 150, me.y - Math.cos(a + o) * 150))], "#4f7cff55");
        }
      }
      circle(...m, 10, prec ? "#777" : "#fff", "#4f7cff");
      pill(m[0], m[1] + 24, prec == 2 ? "Hidden" : prec == 1 ? "Fuzzy" : "You", "#fff");
    }

    if (meet && sel?.live && meHasFix) {
      arc(personPos(sel), meet, sel.color, T); arc(me, meet, "#fff", T);
      const q = pr(meet.x, meet.y, 60);
      X.fillStyle = "#fff"; X.fillRect(q[0] - 1, q[1], 2, pr(meet.x, meet.y)[1] - q[1]);
      pill(q[0], q[1], "Meet here", "#fff");
    } else if (sel?.live && meHasFix) {
      arc(me, personPos(sel), sel.color, T);
    }

    for (const p of peers.values()) {
      if (!p.live) continue;
      const q = personPos(p), g = pr(q.x, q.y);
      const top = [g[0], g[1] - 34 - (calm ? 0 : Math.sin(T * 3 + p.id.charCodeAt(0)) * 2)];

      const stale = Date.now() - p.updatedAt > 90000;
      const pc = stale ? "#8a93a8" : p.color;
      if (p.prec === 1) {
        const rp = ringPath(q.x, q.y, 400);
        X.fillStyle = "rgba(111,211,255,.14)"; X.fill(rp);
        X.strokeStyle = "rgba(111,211,255,.6)"; X.lineWidth = 1.5; X.stroke(rp);
      } else {
        // Trails cached as tapered Path2D buckets, rebuilt only when this key
        // changes (view / anchor / history / head) — never per frame. History is
        // lng/lat only; ground metres come from the current anchor, so an anchor
        // jump cannot leave a phantom point (the old stored-x/y streak bug).
        const hist = p.history || [];
        const tkey = `${viewVer}|${anchorVer}|${hist.length}|${hist.length ? hist[hist.length - 1].t : 0}|${p.prec}|${p.ll ? Math.round(p.ll[0] * 1e5) + "," + Math.round(p.ll[1] * 1e5) : ""}`;
        if (p._tk !== tkey) {
          p._tk = tkey;
          const segs = buildTrailSegments(hist, p.ll ? { lng: p.ll[0], lat: p.ll[1], t: p.updatedAt, acc: p.acc } : null, xyFromLL);
          p._tp = trailPaths(segs);
        }
        X.lineCap = "round"; X.lineJoin = "round";
        if (document.body.dataset.m === "daylight" && p._tp.length) {
          // Subtle dark underlay keeps the taper readable on light streets;
          // skipped on dark themes where it would read as a muddy artifact.
          X.strokeStyle = "rgba(20,24,43,.38)";
          p._tp.forEach((path, b) => { X.globalAlpha = 1; X.lineWidth = TRAIL_WIDTHS[b] + 1.7; X.stroke(path); });
        }
        X.strokeStyle = pc;
        const dim = stale ? .55 : 1;
        p._tp.forEach((path, b) => { X.globalAlpha = TRAIL_ALPHAS[b] * dim; X.lineWidth = TRAIL_WIDTHS[b]; X.stroke(path); });
        X.globalAlpha = 1;
      }

      if (g[0] < 20 || g[0] > W - 20 || g[1] < 90 || g[1] > H - 210) {
        const x = Math.max(52, Math.min(W - 52, g[0])), y = Math.max(110, Math.min(H - 230, g[1]));
        const x2 = y < 290 ? Math.min(x, W - 125) : x;
        pill(x2, y, (p.dn || p.n) + " " + (meHasFix ? fm(distTo(q)) : ""), pc);
        hits.push([x2, y, p]); continue;
      }
      X.fillStyle = "rgba(4,8,20,.28)";
      X.beginPath(); X.ellipse(g[0], g[1] + 4, 15, 5, 0, 0, 6.2832); X.fill();
      circle(...g, 5, pc);
      X.fillStyle = pc; X.fillRect(g[0] - 1, top[1], 2, g[1] - top[1]);
      const h = pr(q.x + Math.cos(q.a) * 60, q.y + Math.sin(q.a) * 60), a = Math.atan2(h[1] - g[1], h[0] - g[0]);
      poly([0, 2.4, -2.4].map((o, i) => [top[0] + Math.cos(a + o) * (i ? 17 : 28), top[1] + Math.sin(a + o) * (i ? 17 : 28)]), pc);
      const avatarStroke = document.body.dataset.m === "daylight" ? "rgba(20,24,43,.85)" : "#fff";
      circle(...top, 17, pc, avatarStroke);
      if (sel === p) circle(...top, 21, null, avatarStroke);
      X.fillStyle = "#111"; X.font = '700 15px "Space Grotesk",sans-serif'; X.textAlign = "center"; X.textBaseline = "middle";
      X.fillText((p.dn || p.n)[0] || "?", top[0], top[1] + 1);
      pill(top[0], top[1] - 31, (p.dn || p.n) + (meHasFix ? " " + fm(distTo(q)) : ""), pc);
      hits.push([...top, p]);
    }

    if (sel?.live) {
      const sp = personPos(sel), s = speedOf(sel);
      const dn = sel.dn || sel.n;
      if (elName.textContent !== dn) elName.textContent = dn;
      const stopped = s !== null && s < 0.6;
      let txt = !meHasFix ? "Locating you…"
        : meet ? `You ${mins(distTo(meet), 1.4)} min walking, ${dn} ${stopped || s === null ? "stopped there" : mins(Math.hypot(meet.x - sp.x, meet.y - sp.y), s) + " min away"}`
        : sel.prec === 1 ? `Fuzzy location · ${fm(distTo(sp))} away (straight-line)`
        : stopped ? `Stopped · ${fm(distTo(sp))} away (straight-line)`
        : `${modeLabel(sel)}${s !== null ? ", " + Math.round(s * 3.6) + " km/h" : ""}, ${fm(distTo(sp))}, ${mins(distTo(sp), s ?? 1.4)} min away (straight-line)`;
      if (meHasFix && sel.prec !== 1 && sel.acc != null) txt += ` · ±${sel.acc} m`;
      if (elStats._txt !== txt) { elStats._txt = txt; elStats.textContent = txt; }
      if (sel.ll) {
        const href = `https://www.google.com/maps/dir/?api=1&destination=${sel.ll[1]},${sel.ll[0]}`;
        if (elDirs.href !== href) elDirs.href = href;
      }
    }
  }

  // ----- map themes -----
  const M = Object.keys(TH);
  let mi = matchMedia("(prefers-color-scheme:light)").matches ? 2 : 0;
  document.body.dataset.m = M[mi];
  function style() {
    const C = TH[M[mi]];
    const l = (id, type, layer, paint, x = {}) => ({ id, type, source: "o", "source-layer": layer, paint, ...x });
    const h = ["coalesce", ["get", "render_height"], 6];
    const label = { "text-color": mi == 2 ? "#475069" : "#98a2c6", "text-halo-color": C.land, "text-halo-width": 1.5 };
    const text = { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] };
    return {
      version: 8, glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: { o: { type: "vector", url: "https://tiles.openfreemap.org/planet" } },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": C.land } },
        l("green", "fill", "landcover", { "fill-color": C.park }, { filter: ["match", ["get", "class"], ["grass", "wood"], true, false] }),
        l("park", "fill", "park", { "fill-color": C.park }),
        l("water", "fill", "water", { "fill-color": C.water }),
        l("road", "line", "transportation", { "line-color": C.road, "line-width": ["interpolate", ["exponential", 1.6], ["zoom"], 11, .6, 18, ["match", ["get", "class"], ["motorway", "trunk", "primary"], 30, ["secondary", "tertiary"], 22, ["path", "track"], 4, 14]] }, { filter: ["==", ["geometry-type"], "LineString"], layout: { "line-cap": "round", "line-join": "round" } }),
        l("bld", "fill-extrusion", "building", { "fill-extrusion-color": ["interpolate", ["linear"], h, 0, C.s1, 60, C.top], "fill-extrusion-height": h, "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0], "fill-extrusion-opacity": .92 }, { minzoom: 15 }),
        l("street", "symbol", "transportation_name", label, { minzoom: 14, layout: { ...text, "text-size": 13, "symbol-placement": "line" } }),
        l("place", "symbol", "place", label, { layout: { ...text, "text-size": 14 } }),
        l("park-label", "symbol", "park", label, { minzoom: 13, layout: { ...text, "text-size": 12 } }),
        l("water-label", "symbol", "water_name", label, { minzoom: 12, layout: { ...text, "text-size": 12 } }),
        l("waterway-label", "symbol", "waterway", label, { minzoom: 14, layout: { ...text, "text-size": 11, "symbol-placement": "line" } }),
        l("poi", "symbol", "poi", label, { minzoom: 15, layout: { ...text, "text-size": 11, "text-max-width": 8, "text-optional": true, "symbol-sort-key": ["get", "rank"] } }),
        l("housenumber", "symbol", "housenumber", { "text-color": mi == 2 ? "#6e7488" : "#6b7699", "text-halo-color": C.land, "text-halo-width": 1 }, { minzoom: 18, layout: { "text-field": ["get", "housenumber"], "text-font": ["Noto Sans Regular"], "text-size": 10, "text-optional": true } })
      ]
    };
  }
  let map = null;
  if (window.maplibregl) {
    map = new maplibregl.Map({
      container: "map", style: style(), center: A, zoom: 11, pitch: 45, maxPitch: 72, attributionControl: false,
      pixelRatio: Math.min(devicePixelRatio || 1, 2), fadeDuration: 0, refreshExpiredTiles: false, maxTileCacheZoomLevels: 5
    });
    map.addControl(new maplibregl.AttributionControl({ compact: true }), "top-left");
    let bldVis = null;
    map.on("pitch", () => {
      const is3d = map.getPitch() > 5;
      $("tilt").textContent = is3d ? "2D" : "3D";
      $("tilt").setAttribute("aria-label", is3d ? "Switch to 2D" : "Switch to 3D");
      const vis = map.getPitch() > 8;
      if (vis !== bldVis) { bldVis = vis; if (map.getLayer("bld")) map.setLayoutProperty("bld", "visibility", vis ? "visible" : "none"); }
    });
    map.on("move", () => { viewVer++; dirty = true; });
    map.on("movestart", () => { mapMoving = true; });
    map.on("moveend", () => { mapMoving = false; dirty = true; });
    for (const e of ["mousedown", "touchstart"]) map.on(e, () => {
      follow = false; $("follow").textContent = "Follow"; $("list").hidden = true;
      $("who").setAttribute("aria-expanded", "false");
    });
    map.on("click", e => {
      const hit = hits.find(h => Math.hypot(h[0] - e.point.x, h[1] - e.point.y) < 34);
      if (hit) { pick(hit[2]); navigator.vibrate?.(8); }
    });
  } else {
    $("why").textContent = "The map failed to load — check your connection and refresh.";
    showToast("Map failed to load. Check your connection and refresh.", true);
  }

  // ----- self location + sharing -----
  function flyToMe() {
    if (!meHasFix || !map) return;
    // Short easeTo, not flyTo: a long fly curve makes MapLibre fetch tiles at
    // every intermediate zoom/center, which is most of the "textures load
    // slowly" feel on first fix. 1s still animates without the tile churn.
    map.easeTo({ center: ll(me.x, me.y), zoom: 16, pitch: 58, bearing: -20, duration: calm ? 0 : 1000 });
  }
  function updateMe(coords) {
    const firstFix = !meHasFix;
    if (firstFix) {
      A = [coords.longitude, coords.latitude];
      // Anchor jumped (default Pune -> our real location). Peer history is
      // lng/lat-only so it reprojects correctly, but velocity/heading metres
      // and the send-throttle baseline were computed in the old frame: reset
      // them, and bump anchorVer so cached trail/ring paths rebuild.
      anchorVer++;
      lastSent = null;
      for (const p of peers.values()) { p.vel = null; p.hasVel = false; p.heading = -Math.PI / 2; p._tk = null; }
    }
    lastCoords = coords;
    me = { x: (coords.longitude - A[0]) * kx(), y: (A[1] - coords.latitude) * 110540, acc: coords.accuracy, h: coords.heading };
    meHasFix = true;
    dirty = true;
    updateSheetInfo();
    if (firstFix && entered) flyToMe();
  }
  function sendLoc(coords, force = false) {
    if (!sharing || prec === 2) return;
    // Consent gate: don't emit the first fix until we've seen who's in the room.
    if (!gotFirstPeers) { pendingShareSend = true; return; }
    let { latitude: lat, longitude: lng } = coords;
    if (prec === 1) { const q = 0.004; lat = Math.round(lat / q) * q; lng = Math.round(lng / q) * q; }
    const now = Date.now();
    if (!force && lastSent) {
      const sx = (lng - A[0]) * kx(), sy = (A[1] - lat) * 110540;
      const d = Math.hypot(sx - lastSent.x, sy - lastSent.y), dt = now - lastSent.t;
      if (d < 12 && !(dt >= 8000 && d >= 3) && dt < 30000) return; // moved ≥12m, or ≥3m after 8s, else 30s heartbeat
    }
    lastSent = { x: (lng - A[0]) * kx(), y: (A[1] - lat) * 110540, t: now };
    // Encrypt first — plaintext coordinates never leave this device. The
    // throttle baseline above moves synchronously; encryption is queued so
    // rapid fixes can't overtake each other on the wire.
    const payload = {
      lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, prec,
      acc: Number.isFinite(coords.accuracy) ? Math.round(coords.accuracy) : null, ts: now
    };
    const ep = roomEpoch, key = roomCryptoKey;
    locEncryptChain = locEncryptChain.then(async () => {
      if (ep !== roomEpoch || !key || !sharing) return; // room left / sharing stopped mid-queue
      try { sendWS({ type: "loc", d: await encryptLocBlob(payload, clientId, key) }); }
      catch (_) { showToast("Could not encrypt your location — sharing is paused.", true); }
    });
  }
  function sendNow() {
    if (lastCoords) sendLoc(lastCoords, true);
    else navigator.geolocation?.getCurrentPosition(p => { updateMe(p.coords); sendLoc(p.coords, true); }, () => { }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
  }
  function ensureWatch() {
    if (!navigator.geolocation || wid !== null || document.visibilityState === "hidden") return;
    wid = navigator.geolocation.watchPosition(
      p => { updateMe(p.coords); sendLoc(p.coords); },
      err => {
        const now = Date.now();
        if (now - lastGeoErrorToast > 10000) {
          lastGeoErrorToast = now;
          showToast(err.code === 1 ? "Location is blocked. Allow it in your browser's site settings." : "No location fix yet — check that location is on.", true);
        }
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    );
  }
  function stopWatch() {
    if (wid !== null && navigator.geolocation) navigator.geolocation.clearWatch(wid);
    wid = null;
  }

  function fmtLeft(sec) {
    return (sec >= 3600 ? Math.floor(sec / 3600) + ":" + String(Math.floor(sec / 60) % 60).padStart(2, "0") : Math.floor(sec / 60)) + ":" + String(sec % 60).padStart(2, "0");
  }
  function clock() {
    const btn = $("share");
    let label, aria;
    if (shareDeadline === Infinity && (sharing || prec !== 2)) { label = "Live"; aria = "Sharing without a time limit. Tap for options."; }
    else if (shareDeadline && shareDeadline !== Infinity) {
      left = Math.max(0, Math.ceil((shareDeadline - Date.now()) / 1000));
      label = fmtLeft(left);
      aria = sharing ? `Sharing, ${label} left. Tap for options.` : `Sharing paused, resumes for ${label}. Tap for options.`;
    } else { label = "Share"; aria = "Start sharing"; }
    if (btn.textContent !== label) btn.textContent = label;
    btn.setAttribute("aria-label", aria);
  }
  function syncSeg() { [...$("seg").children].forEach((o, i) => o.setAttribute("aria-pressed", String(i === prec))); }
  async function lockWake() {
    try {
      if (navigator.wakeLock && sharing && !wakeLock) {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener?.("release", () => { wakeLock = null; });
      }
    } catch (_) { /* older Safari: the sheet copy explains foreground-only sharing */ }
  }
  function releaseWake() { try { wakeLock?.release(); } catch (_) { } wakeLock = null; }
  function startSharing(opts = {}) {
    const resume = opts.reset === false && shareDeadline && (shareDeadline === Infinity || shareDeadline > Date.now());
    if (!resume) {
      shareDeadline = durSec === 0 ? Infinity : Date.now() + durSec * 1000;
      warned300 = warned60 = false;
    }
    sharing = true;
    clock(); ensureWatch(); sendNow(); lockWake(); updateSheetInfo();
    showToast(shareDeadline === Infinity ? "Sharing your location (no limit)" : "Sharing your location");
  }
  function stopSharing(showMsg = true) {
    const was = sharing || !!shareDeadline;
    sharing = false; shareDeadline = 0; left = 0; prec = 2;
    syncSeg(); clock(); releaseWake();
    sendWS({ type: "hide" });
    updateSheetInfo();
    if (showMsg && was) showToast("Location sharing stopped.");
  }
  // Pause = Hidden precision: stop sending, but keep the session deadline alive.
  function pauseSharing() {
    if (!sharing) return;
    sharing = false;
    sendWS({ type: "hide" });
    clock(); updateSheetInfo();
  }
  function tickClock() {
    if (shareDeadline && shareDeadline !== Infinity) {
      left = Math.ceil((shareDeadline - Date.now()) / 1000);
      if (left <= 0) { stopSharing(false); showToast("Sharing time ended."); return; }
      if (left <= 300 && !warned300) { warned300 = true; showToast("Sharing ends in 5 minutes."); }
      else if (left <= 60 && !warned60) { warned60 = true; showToast("Sharing ends in 1 minute."); }
    }
    clock();
    if (!$("sheet").hidden) updateSheetInfo();
  }
  setInterval(tickClock, 1000);

  // ----- join flow -----
  function updateWho() {
    const who = $("who");
    if (!entered) { who.hidden = true; document.title = "Drift"; return; }
    who.hidden = false;
    if ($("whoName").textContent !== roomCode) $("whoName").textContent = roomCode || "drift";
    let liveCount = 0;
    for (const p of peers.values()) if (p.live) liveCount++;
    const countText = wsOpen ? `${liveCount} live` : "reconnecting…";
    if ($("whoCount").textContent !== countText) $("whoCount").textContent = countText;
    document.title = `Drift (${liveCount} live)`;
  }
  function sheetDeadlineText() {
    if (shareDeadline === Infinity) return "No time limit";
    left = Math.max(0, Math.ceil((shareDeadline - Date.now()) / 1000));
    const ends = new Date(shareDeadline).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return `Ends ${ends} · ${fmtLeft(left)} left`;
  }
  let lastSheetKey = "";
  function updateSheetInfo() {
    if (!entered) return;
    const names = [...peers.values()].map(p => p.dn || p.n).sort((a, b) => a.localeCompare(b));
    const precText = prec === 2 ? "Hidden" : prec === 1 ? "Fuzzy" : "Exact";
    const state = sharing ? "live" : shareDeadline ? "paused" : "off";
    const title = sharing ? "Sharing live" : shareDeadline ? "Sharing paused" : "Not sharing";
    let meta;
    if (sharing) {
      meta = `${sheetDeadlineText()}${prec === 1 ? " · ~400 m zone" : ""}${meHasFix && Number.isFinite(me.acc) ? ` · GPS ±${Math.round(me.acc)} m` : ""}`;
    } else if (shareDeadline) {
      meta = `Timer keeps running · ${sheetDeadlineText()}`;
    } else {
      meta = "Only you can see your location";
    }
    const people = names.length ? `${names.length} in room · ${names.join(", ")}` : "Only you in this room so far";
    const key = [state, title, precText, meta, people].join("|");
    if (key === lastSheetKey) return;
    lastSheetKey = key;
    $("shareStatus").dataset.state = state;
    $("statusTitle").textContent = title;
    const badge = $("statusBadge");
    badge.textContent = precText;
    badge.dataset.prec = String(prec);
    $("sheetInfo").textContent = meta;
    const elPeople = $("sheetPeople");
    elPeople.textContent = people;
    elPeople.title = people;
    const activeSession = sharing || !!shareDeadline;
    $("startBtn").hidden = sharing;
    $("startBtn").textContent = activeSession && !sharing ? "Resume sharing" : "Start sharing";
    $("end").hidden = !activeSession;
    $("end").textContent = sharing ? "Stop sharing" : "End session";
  }
  function enterApp() {
    entered = true;
    $("ask").hidden = true; $("dock").hidden = false;
    $("sheetRoom").textContent = roomCode;
    updateWho(); updateSheetInfo();
    if (meHasFix) flyToMe();
  }
  async function joinRoom(share) {
    myName = $("yourName").value.trim();
    const parsed = parseInvite($("roomCode").value);
    roomCode = parsed.code;
    if (!myName) { $("why").textContent = "Add your name so friends can recognise you."; $("yourName").focus(); return false; }
    if (!roomCode) { $("why").textContent = "Add a room code — or tap “New room” to create one and share its invite link."; $("roomCode").focus(); return false; }
    // Room secret resolution: invite link > secret saved for this room >
    // in-memory secret for this room > freshly generated (creator sharing).
    // View-only joins never generate one — without the link's key they could
    // not decrypt anything, so they fail closed with an explanation instead.
    let secret = parsed.secret
      || (roomSecretB64 && roomSecretCode === roomCode ? roomSecretB64 : "");
    if (!secret) {
      const storedSecret = localStorage.getItem("drift:roomkey") || "";
      if ((localStorage.getItem("drift:room") || "") === roomCode && secretIsValid(storedSecret)) secret = storedSecret;
    }
    if (!secret && share) secret = genRoomSecretB64();
    if (!secret) { $("why").textContent = "Paste the full invite link — its room key is what encrypts locations end-to-end. Typing only the code can't decrypt them."; $("roomCode").focus(); return false; }
    if (!crypto.subtle) { $("why").textContent = "Encryption needs a secure (https or localhost) page — your location was not shared."; return false; }
    let key;
    try { key = await deriveRoomKey(secret, roomCode); }
    catch (_) { $("why").textContent = "Couldn't set up encryption on this device — your location was not shared."; return false; }
    roomSecretB64 = secret; roomSecretCode = roomCode; roomCryptoKey = key; roomEpoch++;
    localStorage.setItem("drift:name", myName);
    localStorage.setItem("drift:room", roomCode);
    localStorage.setItem("drift:roomkey", secret);
    $("roomCode").value = roomCode;
    try { history.replaceState(null, "", `#room=${roomCode}&k=${secret}`); } catch (_) { }
    connectWS();
    enterApp();
    if (share) {
      if (prec === 2) prec = 0;
      syncSeg();
      startSharing();
    } else {
      prec = 2; syncSeg(); clock();
      showToast(`Joined room ${roomCode} (view only)`);
    }
    ensureWatch();
    return true;
  }

  $("newRoom").onclick = () => { $("roomCode").value = genRoomCode(); $("roomCode").focus(); };
  $("allow").onclick = () => {
    if (!isSecureContext || !navigator.geolocation) { $("why").textContent = "Location only works on an https or localhost address."; return; }
    joinRoom(true);
  };
  $("demo").onclick = () => joinRoom(false);

  // ----- people list + selection -----
  function ago(ts) {
    if (!ts) return "a while ago";
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    return `${Math.floor(s / 3600)} h ago`;
  }
  function renderList() {
    const list = $("list");
    const rows = [...peers.values()].sort((a, b) => (a.dn || a.n).localeCompare(b.dn || b.n));
    list.innerHTML = `<div class="row" style="padding:2px 4px 8px"><b class="t" style="font-size:18px">${escapeHtml(roomCode)}</b><small>${rows.filter(p => p.live).length} sharing</small></div>` + (
      rows.length ? rows.map(p => {
        const dn = p.dn || p.n;
        const d = p.live && meHasFix ? distTo(personPos(p)) : null;
        const sub = p.live
          ? (p.prec === 1 ? `Fuzzy zone${d !== null ? `, ${fm(d)} away` : ""}` : `${modeLabel(p)}${d !== null ? `, ${fm(d)} away` : ""}`)
          : p.gone ? `Disconnected · last seen ${ago(p.updatedAt)}` : "Not sharing";
        return `<button type="button" class="person" data-id="${escapeHtml(p.id)}">
          <span class="pname" style="display:flex;gap:10px;align-items:center;min-width:0">
            <span class="avatar" style="flex:none;width:34px;height:34px;border-radius:50%;display:grid;place-items:center;font-weight:700;color:#111;border:2px solid rgba(255,255,255,.85);background:${p.color}">${escapeHtml((dn.trim()[0] || "?").toUpperCase())}</span>
            <span style="min-width:0;text-align:left"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(dn)}</b><small style="color:${p.live ? "var(--ink)" : "var(--dim)"}">${escapeHtml(sub)}</small></span>
          </span>
          <span class="n">${d !== null ? fm(d) : ""}</span></button>`;
      }).join("") : '<div style="padding:14px 6px"><small>Nobody else here yet. Copy your invite link from the share sheet and send it to a friend.</small></div>'
    );
  }
  // One delegated listener (registered once) instead of rebinding on every render.
  $("list").addEventListener("click", e => {
    const btn = e.target.closest(".person");
    if (!btn) return;
    const p = peers.get(btn.dataset.id);
    if (p?.live) pick(p);
    else showToast(`${p?.dn || p?.n || "They"} ${p ? "is" : "are"} not sharing location right now.`);
  });
  function pick(p) {
    sel = p; meet = null; follow = false;
    $("follow").textContent = "Follow";
    const q = personPos(p);
    map?.easeTo({ center: ll(q.x, q.y), zoom: Math.max(map.getZoom(), 15.5), duration: calm ? 0 : 500 });
    $("card").hidden = false; $("list").hidden = true;
    $("who").setAttribute("aria-expanded", "false");
    if (p.ll) elDirs.href = `https://www.google.com/maps/dir/?api=1&destination=${p.ll[1]},${p.ll[0]}`;
    elDirs.hidden = false;
    dirty = true;
    navigator.vibrate?.(8);
  }
  $("who").onclick = () => {
    const l = $("list");
    l.hidden = !l.hidden;
    $("who").setAttribute("aria-expanded", String(!l.hidden));
    if (!l.hidden) renderList();
  };

  // ----- dock / sheet controls -----
  $("x").onclick = () => { sel = null; meet = null; follow = false; $("card").hidden = true; elDirs.hidden = true; $("follow").textContent = "Follow"; dirty = true; };
  $("meet").onclick = () => {
    if (!sel?.live || !map) return;
    if (!meHasFix) { showToast("Locating you…", true); return; }
    const q = personPos(sel);
    follow = false; $("follow").textContent = "Follow";
    meet = { x: (q.x + me.x) / 2, y: (q.y + me.y) / 2 };
    map.fitBounds(new maplibregl.LngLatBounds().extend(ll(me.x, me.y)).extend(ll(q.x, q.y)),
      { padding: { top: 120, bottom: 320, left: 60, right: 60 }, pitch: 45, maxZoom: 16.5 });
    dirty = true;
  };
  $("follow").onclick = e => { follow = !follow; e.currentTarget.textContent = follow ? "Following" : "Follow"; dirty = true; };

  $("north").onclick = () => map?.easeTo({ bearing: 0, duration: calm ? 0 : 450 });
  $("tilt").onclick = e => {
    if (!map) return;
    const flat = map.getPitch() > 5;
    map.easeTo({ pitch: flat ? 0 : 58, duration: calm ? 0 : 450 });
    e.currentTarget.textContent = flat ? "3D" : "2D";
  };
  $("style").onclick = () => {
    document.body.dataset.m = M[mi = (mi + 1) % 3];
    const tc = document.querySelector('meta[name="theme-color"]');
    if (tc) tc.content = { fiord: "#080e1b", obsidian: "#0d0e11", daylight: "#e8e6e1" }[M[mi]];
    map?.setStyle(style());
    dirty = true;
  };
  $("me").onclick = () => {
    follow = false; $("follow").textContent = "Follow";
    if (meHasFix) map?.easeTo({ center: ll(me.x, me.y), zoom: 16, duration: calm ? 0 : 1000 });
    else if (entered && navigator.geolocation) {
      showToast("Locating you…");
      navigator.geolocation.getCurrentPosition(p => { updateMe(p.coords); map?.easeTo({ center: ll(me.x, me.y), zoom: 16, duration: calm ? 0 : 1000 }); },
        err => showToast("Could not locate you: " + err.message, true), { enableHighAccuracy: true, timeout: 8000 });
    } else showToast("Join a room first, then locate yourself.");
  };

  const seg = (id, f) => [...$(id).children].forEach((b, i) => b.onclick = () => {
    [...$(id).children].forEach(o => o.setAttribute("aria-pressed", String(o == b)));
    f(i, b); navigator.vibrate?.(8);
  });
  seg("seg", i => {
    prec = i; dirty = true;
    if (!entered) return;
    if (i === 2) pauseSharing(); // Hidden = pause sending; the session timer keeps running
    else if (!sharing) startSharing({ reset: false }); // resume within the session, else fresh session
    else sendNow();
    updateSheetInfo();
  });
  seg("dur", (i, b) => {
    durSec = +b.dataset.s;
    if (!entered) return;
    // Duration changes never silently start sharing or flip precision —
    // they only reset the session clock (if one exists). Start is explicit.
    if (shareDeadline) {
      shareDeadline = durSec === 0 ? Infinity : Date.now() + durSec * 1000;
      warned300 = warned60 = false;
    }
    clock(); updateSheetInfo();
    if (sharing) sendNow();
  });

  function openSheet() {
    $("msg").textContent = "";
    $("copyLabel").textContent = "Copy invite link";
    $("scrim").hidden = false;
    $("sheet").hidden = false;
    updateSheetInfo();
  }
  function closeSheet() {
    $("sheet").hidden = true;
    $("scrim").hidden = true;
  }
  $("share").onclick = openSheet;
  $("shut").onclick = closeSheet;
  $("scrim").onclick = closeSheet;
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("sheet").hidden) closeSheet(); });
  $("startBtn").onclick = () => {
    if (prec === 2) { prec = 0; syncSeg(); }
    startSharing({ reset: false });
    dirty = true;
  };
  $("end").onclick = () => { stopSharing(false); $("msg").textContent = "Sharing ended. Tap \"Start sharing\" to share again."; showToast("Location sharing stopped."); };
  let copyLabelTimer = null;
  $("copy").onclick = async () => {
    const invite = `${location.origin}${location.pathname}#room=${roomCode}${roomSecretB64 ? `&k=${roomSecretB64}` : ""}`;
    await copyToClipboard(invite);
    $("msg").textContent = invite;
    showToast("Invite link copied!");
    $("copyLabel").textContent = "Copied!";
    clearTimeout(copyLabelTimer);
    copyLabelTimer = setTimeout(() => { $("copyLabel").textContent = "Copy invite link"; }, 1800);
  };
  if (navigator.share) $("nativeShare").hidden = false;
  $("nativeShare").onclick = async () => {
    const invite = `${location.origin}${location.pathname}#room=${roomCode}${roomSecretB64 ? `&k=${roomSecretB64}` : ""}`;
    try { await navigator.share({ title: "Join my Drift room", url: invite }); }
    catch (_) { /* user dismissed the sheet */ }
  };
  function leaveRoom() {
    const wasRoom = roomCode;
    stopSharing(false);
    entered = false; sharing = false; shareDeadline = 0;
    localStorage.removeItem("drift:name");
    localStorage.removeItem("drift:room");
    localStorage.removeItem("drift:roomkey");
    roomSecretB64 = ""; roomSecretCode = ""; roomCryptoKey = null; roomEpoch++;
    locEncryptChain = Promise.resolve();
    try { history.replaceState(null, "", location.pathname); } catch (_) { }
    clearTimeout(reconnectTimer);
    try { ws?.close(); } catch (_) { }
    ws = null; wsOpen = false;
    stopWatch(); releaseWake();
    peers.clear();
    sel = null; meet = null; follow = false;
    $("card").hidden = true; elDirs.hidden = true; $("follow").textContent = "Follow";
    $("sheet").hidden = true; $("scrim").hidden = true; $("list").hidden = true;
    $("who").setAttribute("aria-expanded", "false");
    $("dock").hidden = true;
    X.clearRect(0, 0, W, H);
    roomCode = ""; myName = "";
    $("roomCode").value = ""; $("yourName").value = "";
    $("ask").hidden = false;
    updateWho();
    showToast(`Left room ${wasRoom}`);
  }
  $("leaveRoom").onclick = leaveRoom;

  // ----- lifecycle -----
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") stopWatch();
    else if (entered) {
      ensureWatch(); tickClock(); lockWake(); fastReconnect();
      if (sharing) sendNow();
      dirty = true;
    }
  });
  window.addEventListener("pagehide", stopWatch);
  window.addEventListener("pageshow", () => { if (entered) { ensureWatch(); fastReconnect(); dirty = true; } });
  window.addEventListener("online", fastReconnect);
  // Lift the join sheet above the on-screen keyboard (iOS/Android).
  const vv = window.visualViewport;
  const kbLift = () => document.documentElement.style.setProperty("--kb", `${vv ? Math.max(0, innerHeight - vv.height - vv.offsetTop) : 0}px`);
  vv?.addEventListener("resize", kbLift);
  vv?.addEventListener("scroll", kbLift);
  kbLift();

  syncSeg(); clock();
  requestAnimationFrame(frame);
})();
