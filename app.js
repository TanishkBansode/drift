// Drift — real live sharing via the relay in server.js (WebSocket rooms).
// Anyone with the same room code sees each other's actual locations.
// Nothing is simulated and no location is sent unless sharing is on.
(() => {
  const $ = s => document.getElementById(s), cv = $("c"), X = cv.getContext("2d");
  const calm = matchMedia("(prefers-reduced-motion:reduce)").matches;

  const TH = {
    dark: {
      land: "#0f141b",
      park: "#121e1a",
      water: "#0b1a2b",
      roadMinor: "#1b232e",
      roadMajor: "#25303f",
      s1: "#1a222d",
      mid: "#202b39",
      top: "#263242",
      sky: "#0a1018",
      horizon: "#1b2838",
      fog: "#0f141b",
      lightColor: "#b9c7d9",
      lightIntensity: 0.35,
      shadow: "#000000",
      shadowOpacity: 0.35,
      label: "#94a3b8",
      halo: "#0f141b"
    },
    light: {
      land: "#e8e6e1",
      park: "#c5e0bd",
      water: "#a9d3ea",
      roadMinor: "#f4f3ef",
      roadMajor: "#ffffff",
      s1: "#cfccc5",
      mid: "#e3e0da",
      top: "#f7f5f1",
      sky: "#cfe0ee",
      horizon: "#f0ede8",
      fog: "#e8e6e1",
      lightColor: "#ffffff",
      lightIntensity: 0.55,
      shadow: "#111827",
      shadowOpacity: 0.14,
      label: "#475069",
      halo: "#e8e6e1"
    }
  };
  const THEME_KEY = "drift:theme";
  const mqDark = matchMedia("(prefers-color-scheme: dark)");
  let themePref = (() => {
    const v = localStorage.getItem(THEME_KEY);
    return v === "light" || v === "dark" || v === "auto" ? v : "auto";
  })();
  const resolvedDark = () => themePref === "dark" || (themePref === "auto" && mqDark.matches);
  const isDark = () => document.documentElement.dataset.theme === "dark";
  let styleSeq = 0;
  function syncThemeSeg() {
    const el = $("themeSeg");
    if (!el) return;
    for (const b of el.children) {
      b.setAttribute("aria-pressed", String(b.dataset.themePref === themePref));
    }
  }
  function applyTheme(pref, opts = {}) {
    themePref = pref === "light" || pref === "dark" ? pref : "auto";
    try { localStorage.setItem(THEME_KEY, themePref); } catch (_) { }
    const nextDark = resolvedDark();
    const nextTheme = nextDark ? "dark" : "light";
    const changed = document.documentElement.dataset.theme !== nextTheme;
    document.documentElement.dataset.theme = nextTheme;
    const tc = document.querySelector('meta[name="theme-color"]');
    if (tc) tc.content = nextDark ? "#0F141B" : "#F8FAFC";
    syncThemeSeg();
    if (changed && !opts.silent && map) {
      const seq = ++styleSeq;
      const center = map.getCenter(), zoom = map.getZoom(), pitch = map.getPitch(), bearing = map.getBearing();
      map.setStyle(style(nextDark));
      map.once("style.load", () => {
        if (seq !== styleSeq) return;
        map.jumpTo({ center, zoom, pitch, bearing });
        const vis = map.getPitch() > 8;
        for (const id of ["bld", "bld-shadow"]) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", vis ? "visible" : "none");
        map.resize();
        dirty = true;
      });
    }
    dirty = true;
  }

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
  const DATA_AVATAR_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
  function isSafeAvatarUrl(raw) {
    if (typeof raw !== "string" || !raw) return false;
    if (raw.startsWith("data:")) return raw.length <= 16000 && DATA_AVATAR_RE.test(raw);
    if (raw.length > 512) return false;
    try { return new URL(raw).protocol === "https:"; } catch { return false; }
  }
  const avatarImgCache = new Map(); // url -> { img, ok, failed }
  function getAvatarImage(url) {
    if (!isSafeAvatarUrl(url)) return null;
    let entry = avatarImgCache.get(url);
    if (!entry) {
      const img = new Image();
      img.referrerPolicy = "no-referrer";
      entry = { img, ok: false, failed: false };
      img.onload = () => { entry.ok = true; dirty = true; };
      img.onerror = () => { entry.failed = true; };
      img.src = url;
      if (avatarImgCache.size > 64) avatarImgCache.clear();
      avatarImgCache.set(url, entry);
    }
    return entry.ok ? entry.img : null;
  }
  function renderAvatarEl(el, url, name, color) {
    if (!el) return;
    const ch = ((name || "").trim()[0] || "?").toUpperCase();
    el.style.background = color;
    const safe = isSafeAvatarUrl(url) ? url : "";
    if (el._avatarKey === `${ch}|${safe}|${color}`) return;
    el._avatarKey = `${ch}|${safe}|${color}`;
    el.textContent = ch;
    if (safe) {
      const img = document.createElement("img");
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      img.onerror = () => img.remove();
      img.src = safe;
      el.appendChild(img);
    }
  }
  function avatarHtml(url, name, color, size = 34) {
    const ch = escapeHtml(((name || "").trim()[0] || "?").toUpperCase());
    const safe = isSafeAvatarUrl(url) ? url : "";
    return `<span class="avatar" style="flex:none;width:${size}px;height:${size}px;border-radius:50%;display:grid;place-items:center;font-weight:700;color:#111;border:2px solid rgba(255,255,255,.85);background:${color};position:relative;overflow:hidden">${ch}${safe ? `<img src="${escapeHtml(safe)}" alt="" referrerpolicy="no-referrer" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover" onerror="this.remove()">` : ""}</span>`;
  }
  function resizeAvatarFile(file) {
    return new Promise((resolve, reject) => {
      if (!file || !/^image\/(jpeg|png|webp|gif)$/.test(file.type)) {
        return reject(new Error("Choose a JPG, PNG, WebP, or GIF image."));
      }
      if (file.size > 10 * 1024 * 1024) {
        return reject(new Error("Image is too large (max 10 MB)."));
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read that image."));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("Could not load that image."));
        img.onload = () => {
          const size = 128;
          const cv2 = document.createElement("canvas");
          cv2.width = size; cv2.height = size;
          const ctx = cv2.getContext("2d");
          const side = Math.min(img.width, img.height);
          const sx = (img.width - side) / 2, sy = (img.height - side) / 2;
          ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
          let out = cv2.toDataURL("image/jpeg", 0.78);
          if (out.length > 15000) out = cv2.toDataURL("image/jpeg", 0.58);
          if (out.length > 15500) {
            const cv3 = document.createElement("canvas");
            cv3.width = 96; cv3.height = 96;
            cv3.getContext("2d").drawImage(cv2, 0, 0, 96, 96);
            out = cv3.toDataURL("image/jpeg", 0.65);
          }
          resolve(out);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // ----- identity / room -----
  // Ephemeral per-session id (deliberately not persisted: no cross-room linkability).
  const clientId = crypto.randomUUID ? crypto.randomUUID() : "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  let authUser = null, authConfigured = false, authReady = false;
  let myName = localStorage.getItem("drift:name") || "";
  let myAvatar = "", myAvatarMode = "initials";
  let draftAvatar = "", draftAvatarMode = "initials";
  const profileKeyFor = uid => uid ? `drift:profile:${uid}` : "drift:profile:local";
  function loadStoredProfile(uid) {
    try {
      const raw = localStorage.getItem(profileKeyFor(uid));
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }
  function saveStoredProfile(uid, data) {
    try { localStorage.setItem(profileKeyFor(uid), JSON.stringify(data)); } catch (_) { }
  }
  function myColor() { return colorFor(authUser?.uid || myName || clientId); }
  function renderSelfAvatars() {
    const c = myColor();
    const label = myName || authUser?.displayName || authUser?.email || "?";
    renderAvatarEl($("profileBtnAvatar"), myAvatar, label, c);
    renderAvatarEl($("accountAvatar"), myAvatar, label, c);
  }
  function renderAuthUI() {
    const authGate = $("authGate");
    const accountBar = $("accountBar");
    const joinForm = $("joinForm");
    const nameField = $("nameField");
    const signInBtn = $("googleSignIn");
    const signOutWrap = $("profileSignOutWrap");
    if (!authConfigured) {
      authGate.hidden = true;
      accountBar.hidden = true;
      joinForm.hidden = false;
      nameField.hidden = false;
      signOutWrap.hidden = true;
      renderSelfAvatars();
      return;
    }
    if (!authReady) {
      authGate.hidden = false;
      signInBtn.disabled = true;
      $("googleSignInLabel").textContent = "Checking sign-in…";
      accountBar.hidden = true;
      joinForm.hidden = true;
      signOutWrap.hidden = true;
      return;
    }
    signInBtn.disabled = false;
    $("googleSignInLabel").textContent = "Continue with Google";
    if (!authUser) {
      authGate.hidden = false;
      if (window.DriftAuth?.initError) $("why").textContent = window.DriftAuth.initError;
      accountBar.hidden = true;
      joinForm.hidden = true;
      signOutWrap.hidden = true;
      return;
    }
    authGate.hidden = true;
    accountBar.hidden = false;
    joinForm.hidden = false;
    nameField.hidden = true;
    signOutWrap.hidden = false;
    $("accountName").textContent = myName || authUser.displayName || "Drift user";
    $("accountEmail").textContent = authUser.email || "Signed in with Google";
    renderSelfAvatars();
  }
  function applyAuthState(detail) {
    authConfigured = !!detail?.configured;
    authReady = !!detail?.ready;
    authUser = detail?.user || null;
    if (authUser) {
      const saved = loadStoredProfile(authUser.uid);
      const googlePhoto = isSafeAvatarUrl(authUser.photoURL) ? authUser.photoURL : "";
      myName = (saved?.name || authUser.displayName || authUser.email?.split("@")[0] || "Friend").trim().slice(0, 40);
      if (saved?.avatarMode === "custom" && isSafeAvatarUrl(saved.avatar)) {
        myAvatar = saved.avatar;
        myAvatarMode = "custom";
      } else if (saved?.avatarMode === "initials") {
        myAvatar = "";
        myAvatarMode = "initials";
      } else {
        myAvatar = googlePhoto;
        myAvatarMode = googlePhoto ? "google" : "initials";
      }
      localStorage.setItem("drift:name", myName);
      $("yourName").value = myName;
      if (entered && wsOpen) sendWS({ type: "profile", name: myName, avatar: myAvatar || null });
      window.DriftSocial?.initForUser(authUser, { name: myName, avatar: myAvatarMode === "custom" ? myAvatar : (myAvatarMode === "initials" ? null : googlePhoto) })
        .then(prof => {
          if (!prof || authUser?.uid !== prof.uid) return;
          if (prof.displayName && prof.displayName !== myName) {
            myName = prof.displayName;
            localStorage.setItem("drift:name", myName);
            $("yourName").value = myName;
          }
          if (prof.avatar !== undefined) {
            const safe = isSafeAvatarUrl(prof.avatar) ? prof.avatar : "";
            myAvatar = safe;
            myAvatarMode = !safe ? "initials" : (safe.startsWith("data:") ? "custom" : "google");
          }
          saveStoredProfile(authUser.uid, { name: myName, avatar: myAvatarMode === "custom" ? myAvatar : "", avatarMode: myAvatarMode });
          renderAuthUI();
          renderSelfAvatars();
          updateProfileSheetPreview();
          if (entered && wsOpen) sendWS({ type: "profile", name: myName, avatar: myAvatar || null });
        })
        .catch(() => { });
    } else if (!authConfigured) {
      window.DriftSocial?.clear();
      const saved = loadStoredProfile(null);
      if (saved) {
        if (saved.name) { myName = String(saved.name).trim().slice(0, 40); $("yourName").value = myName; }
        if (saved.avatarMode === "custom" && isSafeAvatarUrl(saved.avatar)) {
          myAvatar = saved.avatar;
          myAvatarMode = "custom";
        } else {
          myAvatar = "";
          myAvatarMode = "initials";
        }
      }
    } else {
      window.DriftSocial?.clear();
      if (entered) leaveRoom();
    }
    renderAuthUI();
    renderSelfAvatars();
    updateProfileSheetPreview();
    renderSocialChrome();
    syncInviteLandingUI();
    maybeShowOnboarding();
    // Auto-join deep-link invites immediately once signed in (view-only / Hidden).
    if (pendingInvite && !entered && (authUser || (!authConfigured && myName))) {
      const inv = pendingInvite;
      pendingInvite = null;
      syncInviteLandingUI();
      joinRoom(false, { invite: inv });
    }
  }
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
  // Meetup destination blobs reuse the exact room AES-GCM helper (same key,
  // AAD bound to the author uid) and split the combined wire blob into the
  // { iv, ct } envelope stored at /rooms/{room}/dest. No plaintext leaves here.
  async function encryptDestBlob(payload, uid, key) {
    const combined = await encryptLocBlob(payload, uid, key);
    const raw = b64urlDecode(combined);
    return { iv: b64urlEncode(raw.slice(0, 12)), ct: b64urlEncode(raw.slice(12)) };
  }
  async function decryptDestBlob(env, key) {
    const iv = b64urlDecode(env.iv);
    const ct = b64urlDecode(env.ct);
    if (iv.length !== 12 || ct.length < 17) throw new Error("bad dest envelope");
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv); out.set(ct, iv.length);
    return decryptLocBlob(b64urlEncode(out), env.by, key);
  }
  function ingestDecrypted(p, m) {
    if (!m || !Number.isFinite(m.lat) || !Number.isFinite(m.lng) || m.lat < -90 || m.lat > 90 || m.lng < -180 || m.lng > 180) return;
    // Drop stale/replayed fixes: a relayed older ciphertext must not move a pin backwards.
    if (p.updatedAt && Number.isFinite(m.ts) && m.ts < p.updatedAt) return;
    if (typeof m.note === "string" && m.note.trim() && Number.isFinite(m.noteExp) && m.noteExp > Date.now()) {
      const clean = m.note.trim().slice(0, 40);
      if (p.note !== clean) p.noteAt = performance.now();
      p.note = clean;
      p.noteExp = m.noteExp;
    } else {
      p.note = "";
      p.noteExp = 0;
    }
    ingest(p, m.lat, m.lng, Number.isFinite(m.ts) ? m.ts : Date.now(), m.prec === 1 ? 1 : 0, Number.isFinite(m.acc) ? Math.min(10000, Math.max(0, m.acc)) : null);
  }
  function activeNoteOf(note, exp) {
    return note && exp > Date.now() ? note : "";
  }
  let pendingInvite = null; // { code, secret } from URL hash deep link
  {
    // Migration: wipe any leftover persistent room keys from localStorage.
    try {
      localStorage.removeItem("drift:room");
      localStorage.removeItem("drift:roomkey");
    } catch (_) { }
    const hashInvite = parseInvite(location.hash);
    const storedCode = sessionStorage.getItem("drift:room") || "";
    const storedSecret = sessionStorage.getItem("drift:roomkey") || "";
    roomCode = hashInvite.code || storedCode;
    let initSecret = hashInvite.secret;
    if (!initSecret && storedCode && storedCode === roomCode && secretIsValid(storedSecret)) initSecret = storedSecret;
    if (initSecret) { roomSecretB64 = initSecret; roomSecretCode = roomCode; }
    if (hashInvite.code && hashInvite.secret) pendingInvite = { code: hashInvite.code, secret: hashInvite.secret };
    $("yourName").value = myName;
    $("roomCode").value = "";
  }
  function syncInviteLandingUI() {
    const sub = $("inviteLandingSub");
    const invActs = $("inviteLandingActions");
    const defActs = $("defaultLandingActions");
    const acceptBtn = $("acceptInviteLandingBtn");
    if (!pendingInvite || entered) {
      sub.hidden = true;
      invActs.hidden = true;
      defActs.hidden = false;
      return;
    }
    sub.hidden = false;
    sub.textContent = `Invited to room ${pendingInvite.code}`;
    acceptBtn.textContent = `Join room ${pendingInvite.code}`;
    invActs.hidden = false;
    defActs.hidden = true;
  }

  // ----- state -----
  let ws = null, wsOpen = false, reconnectTimer = null, retryMs = 1000;
  let entered = false, sharing = false; // sharing = actively sending right now
  let prec = Number(localStorage.getItem("drift:defaultPrec")) === 1 ? 1 : 0;
  let lastPrec = prec; // 0 exact, 1 fuzzy, 2 hidden (paused)
  let previewPrec = null; // used by first-login live preview
  let myNote = "", myNoteExp = 0, myNoteAt = 0;
  const NOTE_MAX = 40;
  const NOTE_TTL_MS = 20 * 60 * 1000;
  let meScreenPos = null; // [x, y] of own pin for tap-to-add-note
  const firstName = s => String(s || "").trim().split(/\s+/)[0] || "?";
  let durSec = 3600, left = 3599;
  let shareDeadline = 0; // ms epoch, Infinity = no limit, 0 = no session
  let warned300 = false, warned60 = false;
  let wakeLock = null, gotFirstPeers = false, pendingShareSend = false;
  let locEncryptChain = Promise.resolve(); // serializes encryption so fixes stay in order
  let wid = null, lastCoords = null, meHasFix = false, lastGeoErrorToast = 0, lastSent = null;
  // Adaptive GPS tracking state: IDLE | ACTIVE | STATIONARY
  let trackState = "IDLE", stayAnchor = null, stayTimer = null, stationaryTimer = null;
  let lastGoodAcc = Infinity, lastGoodAccAt = 0, lastPingRespAt = 0;
  let cardAgeTimer = null, refreshSpinTimer = null, refreshHintTimer = null;
  let refreshTargetId = null, refreshStartedAt = 0, refreshHintText = "";
  const refreshCooldowns = new Map(); // peerId -> expiresAtMs
  let sel = null, guidedId = null, hits = [], k = 0;
  let activeRoute = null; // { targetKey, targetType, targetId, coords, distanceM, snappedFrom, snappedTo }
  let routeReqId = 0, lastRouteReqAt = 0, lastRouteFrom = null, lastRouteTo = null, lastRouteKey = null, routeWorker = null;
  const TILE_JSON_URL = "https://tiles.openfreemap.org/planet";
  const ROUTE_MIN_DIST_M = 80;
  const ROUTE_MAX_DIST_M = 5000;
  const ROUTE_REQUERY_MOVE_M = 25;
  const ROUTE_REQUERY_MIN_MS = 4000;
  const ICON_WALK = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-2px;margin-right:2px"><circle cx="13" cy="4" r="2"/><path d="m7 21 3-6 2 2 1 4"/><path d="m10 15 1.5-5.5L15 12l3 1"/><path d="m9 11 2.5-1.5"/></svg>';
  const ICON_FLAG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/></svg>';
  const ICON_NAV = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-1px;margin-right:2px"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>';
  const DEST_TTL_MS = 12 * 3600 * 1000;
  const ARRIVE_ENTER_M = 65;
  const ARRIVE_LEAVE_M = 100;
  const DEST_LABEL_MAX = 40;
  let roomDest = null; // { lat, lng, label, setByUid, setByName, setAt }
  let destEnvelopeKey = "";
  let gotFirstDest = false, destHydrated = false, destSeq = 0, destLocalClear = false;
  const arrivedByUid = new Map(); // member key (uid or peer id) -> boolean
  let destPickerOpen = false, destPickedLL = null, destLabelTouched = false, destSuggestedLabel = "";
  // Local destination search state (zero-knowledge: query text stays in memory only).
  let destSearchWorker = null, destSearchWorkerToken = 0, destSearchReqId = 0, destSearchTimer = null;
  let destSearchOpen = false, destSearchPending = false, destSearchWarming = false, destSearchExpanding = false;
  let destSearchHasResponse = false, destSearchShortLink = false, destSearchExhausted = false, destSearchUnavailable = false;
  let destSearchFailed = false, destSearchResults = [], destSearchShown = [], destSearchActive = -1, destSearchQueryText = "";
  let destSearchPickLL = null, destSearchLocked = false, destSearchPickedLabel = "", destSearchFlyTarget = null;
  let destHit = null, destCrossPoint = null;
  let longPressTimer = null, longPressStart = null;
  let suppressMapClickUntil = 0;
  let arrivalNeedsBaseline = true;
  let destApplySeq = 0;
  function roughDistM(a, b) {
    const cosLat = Math.cos(((a[1] + b[1]) * 0.5) * Math.PI / 180);
    return Math.hypot((b[0] - a[0]) * 111320 * cosLat, (b[1] - a[1]) * 110540);
  }
  const myUid = () => authUser?.uid || "";
  const selfDestKey = () => authUser?.uid || "me";
  function youArrived() { return arrivedByUid.get(selfDestKey()) === true; }
  function destTargetKey() {
    return roomDest ? `dest:${roomDest.setAt}:${roomDest.lat.toFixed(5)},${roomDest.lng.toFixed(5)}` : "";
  }
  function destDistM() {
    if (!roomDest || !lastCoords) return Infinity;
    return roughDistM([lastCoords.longitude, lastCoords.latitude], [roomDest.lng, roomDest.lat]);
  }
  function isModalSheetOpen() {
    return !$("sheet").hidden || !$("profileSheet").hidden || !$("list").hidden || !$("onboardSheet").hidden;
  }
  function uiOverlayOpen() {
    return !$("card").hidden || !$("destCard").hidden || !$("noteComposer").hidden || !$("destPicker").hidden || isModalSheetOpen();
  }
  // Single shared route target resolver: person Guide > room destination > none.
  function getRouteTarget() {
    if (!entered || !meHasFix || !lastCoords) return null;
    const gp = getGuidedPeer();
    if (gp) {
      if (!gp.ll) return null;
      const pos = personPos(gp);
      const distM = distTo(pos);
      return {
        key: `peer:${gp.id}`, type: "peer", id: gp.id, peer: gp,
        toLL: [gp.ll[0], gp.ll[1]], toXY: pos, distM,
        roadEligible: prec !== 1 && gp.prec !== 1 && distM >= ROUTE_MIN_DIST_M && distM <= ROUTE_MAX_DIST_M
      };
    }
    if (roomDest) {
      const distM = destDistM();
      if (!Number.isFinite(distM) || distM <= ARRIVE_ENTER_M) return null;
      return {
        key: destTargetKey(), type: "dest", id: "dest",
        toLL: [roomDest.lng, roomDest.lat], toXY: xyFromLL([roomDest.lng, roomDest.lat]), distM,
        roadEligible: prec !== 1 && distM >= ROUTE_MIN_DIST_M && distM <= ROUTE_MAX_DIST_M
      };
    }
    return null;
  }
  function clearRoute() {
    routeReqId++;
    lastRouteReqAt = 0;
    lastRouteFrom = null;
    lastRouteTo = null;
    lastRouteKey = null;
    if (activeRoute) { activeRoute = null; dirty = true; }
  }
  function ensureRouteWorker() {
    if (routeWorker || typeof Worker === "undefined") return routeWorker;
    try {
      routeWorker = new Worker("./router-worker.js", { type: "module" });
      routeWorker.onmessage = e => {
        const msg = e.data;
        if (!msg || msg.reqId !== routeReqId) return;
        const target = getRouteTarget();
        if (!target || !target.roadEligible) { activeRoute = null; dirty = true; return; }
        if (msg.ok && Array.isArray(msg.coords) && msg.coords.length >= 2) {
          activeRoute = {
            targetKey: target.key,
            targetType: target.type,
            targetId: target.id,
            coords: msg.coords,
            distanceM: msg.distanceM,
            snappedFrom: msg.snappedFrom,
            snappedTo: msg.snappedTo
          };
        } else {
          activeRoute = null; // worker fallback -> straight dashed line
        }
        dirty = true;
      };
      routeWorker.onerror = e => {
        e?.preventDefault?.();
        try { routeWorker?.terminate(); } catch (_) { }
        routeWorker = null;
        activeRoute = null;
        dirty = true;
      };
      routeWorker.onmessageerror = () => { activeRoute = null; dirty = true; };
    } catch (_) {
      routeWorker = null;
    }
    return routeWorker;
  }
  function maybeRequestRoute(force = false) {
    const target = getRouteTarget();
    if (!target || !target.roadEligible) {
      clearRoute();
      return;
    }
    const from = [lastCoords.longitude, lastCoords.latitude];
    const to = target.toLL;
    const now = Date.now();
    const sameTarget = lastRouteKey === target.key && lastRouteFrom && lastRouteTo;
    if (!force && sameTarget) {
      const movedFrom = roughDistM(lastRouteFrom, from);
      const movedTo = roughDistM(lastRouteTo, to);
      if (now - lastRouteReqAt < ROUTE_REQUERY_MIN_MS || (movedFrom <= ROUTE_REQUERY_MOVE_M && movedTo <= ROUTE_REQUERY_MOVE_M)) {
        return;
      }
    }
    const w = ensureRouteWorker();
    if (!w) { if (activeRoute) { activeRoute = null; dirty = true; } return; }
    const reqId = ++routeReqId;
    lastRouteReqAt = now;
    lastRouteFrom = from;
    lastRouteTo = to;
    lastRouteKey = target.key;
    w.postMessage({ reqId, from, to, tileJsonUrl: TILE_JSON_URL });
  }
  let viewVer = 0, dirty = true, mapMoving = false, lastDraw = 0;
  let A = [73.8567, 18.5204], me = { x: 0, y: 0 }, anchorVer = 0; // anchorVer bumps when A jumps to our first fix
  const peers = new Map(); // id -> {id,n,dn,color,ll,updatedAt,live,gone,prec,acc,history,vel,hasVel,heading}
  const elName = $("name"), elStats = $("stats"), elDirs = $("directions"), elGuide = $("guide"), elGuideLabel = $("guideLabel");
  function getGuidedPeer() {
    if (!guidedId) return null;
    const p = peers.get(guidedId);
    return p?.live ? p : null;
  }
  function syncGuideButton() {
    const active = !!sel && guidedId === sel.id;
    elGuide.setAttribute("aria-pressed", String(active));
    elGuideLabel.textContent = active ? "Guiding" : "Guide";
  }
  function syncGuidePill() {
    const pill = $("guidePill"), dpill = $("destPill");
    const gp = entered ? getGuidedPeer() : null;
    const blocked = !entered || uiOverlayOpen();
    if (blocked || !gp) {
      pill.hidden = true;
    } else {
      pill.hidden = false;
      const dn = gp.dn || gp.n;
      const shortName = firstName(dn);
      renderAvatarEl($("guideAvatar"), gp.avatar, dn, gp.color);
      const hasRoadRoute = meHasFix && activeRoute && activeRoute.targetKey === `peer:${gp.id}` && Number.isFinite(activeRoute.distanceM);
      const html = meHasFix
        ? (hasRoadRoute
          ? `${escapeHtml(shortName)} · ${ICON_WALK}<span class="n">${fm(activeRoute.distanceM)}</span>`
          : `${escapeHtml(shortName)} · <span class="n">${fm(distTo(personPos(gp)))}</span>`)
        : escapeHtml(shortName);
      if ($("guideText")._html !== html) {
        $("guideText")._html = html;
        $("guideText").innerHTML = html;
      }
    }
    if (blocked || gp || !roomDest) {
      dpill.hidden = true;
      return;
    }
    dpill.hidden = false;
    const stats = destStats();
    const rawLabel = roomDest.label;
    const label = rawLabel.length > 24 ? rawLabel.slice(0, 23) + "…" : rawLabel;
    const ratio = stats.total > 0 ? ` · ${stats.arrived}/${stats.total}` : "";
    const arrived = stats.youArrived;
    let metaHtml = "";
    if (arrived) {
      metaHtml = ' · <span class="dp-arrived">Arrived</span>';
    } else if (meHasFix) {
      const d = activeRoute && activeRoute.targetKey === destTargetKey() && Number.isFinite(activeRoute.distanceM) ? activeRoute.distanceM : destDistM();
      metaHtml = ` · <span class="dp-meta">${ICON_WALK}<span class="n">${fm(d)}</span></span>`;
    }
    const html = `<span>${escapeHtml(label)}${ratio}</span>${metaHtml}`;
    if ($("destPillText")._html !== html) {
      $("destPillText")._html = html;
      $("destPillText").innerHTML = html;
    }
    dpill.classList.toggle("is-arrived", arrived);
  }
  function frameGuide(p) {
    if (!map || !p?.live) return;
    const q = personPos(p);
    if (meHasFix) {
      const b = new maplibregl.LngLatBounds().extend(ll(me.x, me.y)).extend(ll(q.x, q.y));
      map.fitBounds(b, { padding: { top: 100, bottom: 200, left: 60, right: 60 }, maxZoom: 17.5, duration: calm ? 0 : 500 });
    } else {
      map.easeTo({ center: ll(q.x, q.y), zoom: Math.max(map.getZoom(), 15.5), duration: calm ? 0 : 500 });
    }
  }

  // ----- meetup destination (E2EE via room key) -----
  function sanitizeDestLabel(raw) {
    const s = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, DEST_LABEL_MAX);
    return s || "Meetup point";
  }
  function destMemberKey(p) {
    return p?.uid || `id:${p?.id || "peer"}`;
  }
  function destStats() {
    const selfKey = selfDestKey();
    const selfName = myName || authUser?.displayName || "You";
    const selfStatus = (!sharing || prec === 2) ? "view" : prec === 1 ? "fuzzy" : meHasFix ? "active" : "searching";
    const members = [];
    const selfEligible = selfStatus === "active";
    const selfArrived = selfEligible && arrivedByUid.get(selfKey) === true;
    const selfDist = roomDest ? destDistM() : Infinity;
    members.push({
      key: selfKey, isSelf: true, peerId: null, displayName: "You", name: selfName,
      avatar: myAvatar, color: myColor(), status: selfStatus,
      eligible: selfEligible, arrived: selfArrived, dist: selfDist
    });
    const seen = new Set([selfKey]);
    for (const p of peers.values()) {
      const key = destMemberKey(p);
      if (seen.has(key)) continue;
      if (p.uid && authUser?.uid && p.uid === authUser.uid) continue;
      seen.add(key);
      const hasLoc = p.live && !!p.ll;
      const fuzzy = hasLoc && p.prec === 1;
      const active = hasLoc && p.prec !== 1;
      const status = fuzzy ? "fuzzy" : active ? "active" : "view";
      let dist = Infinity;
      if (roomDest && hasLoc) dist = roughDistM(p.ll, [roomDest.lng, roomDest.lat]);
      members.push({
        key, isSelf: false, peerId: p.id, displayName: p.dn || p.n || "Friend", name: p.n || "Friend",
        avatar: p.avatar, color: p.color || colorFor(p.id), status,
        eligible: active, arrived: active && arrivedByUid.get(key) === true, dist
      });
    }
    const rank = m => m.arrived ? 0 : m.status === "active" ? 1 : m.status === "fuzzy" ? 2 : 3;
    members.sort((a, b) => rank(a) - rank(b) || (a.isSelf ? -1 : 1) - (b.isSelf ? -1 : 1) || a.displayName.localeCompare(b.displayName));
    let total = 0, arrived = 0, youArrived = false;
    for (const m of members) {
      if (!m.eligible) continue;
      total++;
      if (m.arrived) { arrived++; if (m.isSelf) youArrived = true; }
    }
    return { members, total, arrived, youArrived, allArrived: total > 0 && arrived === total };
  }
  function evaluateArrival(opts = {}) {
    if (!roomDest || !destHydrated) return false;
    const quiet = !!opts.quiet || arrivalNeedsBaseline;
    arrivalNeedsBaseline = false;
    const newly = [];
    let anyChange = false;
    const consider = (key, d, name, isSelf) => {
      const prev = arrivedByUid.get(key) === true;
      const next = prev ? !(d > ARRIVE_LEAVE_M) : d <= ARRIVE_ENTER_M;
      if (next !== prev) {
        anyChange = true;
        arrivedByUid.set(key, next);
        if (next) newly.push({ name, isSelf });
      }
    };
    if (sharing && meHasFix && lastCoords && prec !== 1) {
      consider(selfDestKey(), destDistM(), myName || authUser?.displayName || "You", true);
    }
    for (const p of peers.values()) {
      if (!p.live || !p.ll || p.prec === 1) continue;
      consider(destMemberKey(p), roughDistM(p.ll, [roomDest.lng, roomDest.lat]), p.dn || p.n || "Friend", false);
    }
    if (!quiet && newly.length) {
      const stats = destStats();
      if (stats.total >= 2 && stats.arrived === stats.total) {
        showToast("Everyone arrived!");
      } else {
        for (const n of newly) showToast(n.isSelf ? "You arrived" : `${firstName(n.name)} arrived`);
      }
    }
    if (anyChange || !quiet) {
      if (!$("destCard").hidden) renderDestCard();
      if (!$("list").hidden) scheduleRenderList();
      if (!roomDest) syncGuidePill();
      dirty = true;
    }
    maybeRequestRoute(false);
    return anyChange;
  }
  function refreshDestUI() {
    syncGuidePill();
    if (!$("destCard").hidden) renderDestCard();
    if (!$("list").hidden) scheduleRenderList();
    dirty = true;
  }
  function resetArrivalState() {
    arrivedByUid.clear();
    arrivalNeedsBaseline = true;
  }
  function handleDestEnvelope(env, opts = {}) {
    const ep = roomEpoch;
    if (env == null) {
      const seq = ++destApplySeq;
      const wasHydrated = destHydrated;
      destHydrated = true;
      const had = roomDest;
      if (!had) {
        if (!wasHydrated) syncGuidePill();
        return;
      }
      const wasMine = had.setByUid === myUid();
      roomDest = null;
      destEnvelopeSig = "";
      resetArrivalState();
      clearRoute();
      closeDestCard();
      refreshDestUI();
      if (!opts.quiet && wasMine === false) showToast(`${firstName(had.setByName)} cleared meetup`);
      return;
    }
    const valid = env && typeof env.iv === "string" && typeof env.ct === "string" &&
      typeof env.by === "string" && typeof env.at === "number" && Number.isFinite(env.at);
    if (!valid) return;
    if (Date.now() - env.at > DEST_TTL_MS) {
      // Expired destinations older than 12h are ignored on read.
      if (roomDest) handleDestEnvelope(null, { quiet: true });
      else { destHydrated = true; syncGuidePill(); }
      return;
    }
    const sig = `${env.iv}.${env.ct}`;
    if (roomDest && sig === destEnvelopeSig) return;
    if (!roomCryptoKey) return;
    const key = roomCryptoKey;
    const seq = ++destApplySeq;
    decryptDestBlob(env, key).then(payload => {
      if (seq !== destApplySeq || ep !== roomEpoch) return;
      if (!payload || typeof payload !== "object") return;
      const lat = Number(payload.lat), lng = Number(payload.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return;
      applyDecryptedDest({
        lat, lng,
        label: sanitizeDestLabel(payload.label),
        setByUid: typeof payload.setByUid === "string" && payload.setByUid ? payload.setByUid : env.by,
        setByName: String(payload.setByName || "Someone").trim().slice(0, 40) || "Someone",
        setAt: Number.isFinite(payload.setAt) ? payload.setAt : env.at
      }, env);
    }).catch(() => {
      if (seq !== destApplySeq || ep !== roomEpoch) return;
      if (!destHydrated) { destHydrated = true; syncGuidePill(); }
    });
  }
  function applyDecryptedDest(dest, env) {
    const sig = `${env.iv}.${env.ct}`;
    if (roomDest && sig === destEnvelopeSig) return;
    const hydratedBefore = destHydrated;
    destHydrated = true;
    const prev = roomDest;
    roomDest = dest;
    destEnvelopeSig = sig;
    const changed = !prev || prev.lat !== dest.lat || prev.lng !== dest.lng || prev.label !== dest.label ||
      prev.setByUid !== dest.setByUid || prev.setAt !== dest.setAt;
    if (changed) {
      resetArrivalState();
      clearRoute();
      if (destPickerOpen) { /* keep the open picker pointed at its own crosshair */ }
    }
    evaluateArrival({ quiet: true });
    if (changed && hydratedBefore && dest.setByUid !== myUid()) {
      showToast(`${firstName(dest.setByName)} set meetup: ${dest.label}`);
    }
    refreshDestUI();
  }
  function resetDestLifecycle() {
    destApplySeq++;
    roomDest = null;
    destEnvelopeSig = "";
    destHydrated = false;
    destPickedLL = null;
    destSuggestedLabel = "";
    destLabelTouched = false;
    destSearchPickLL = null;
    destSearchLocked = false;
    destSearchPickedLabel = "";
    destSearchFlyTarget = null;
    resetDestSearch({ terminateWorker: true });
    resetArrivalState();
    if (destPickerOpen) closeDestPicker();
    $("destCard").hidden = true;
    $("destPill").hidden = true;
    clearRoute();
  }
  function frameDestToView() {
    if (!map || !roomDest) return;
    const destLL = [roomDest.lng, roomDest.lat];
    if (meHasFix && lastCoords) {
      const b = new maplibregl.LngLatBounds()
        .extend([lastCoords.longitude, lastCoords.latitude])
        .extend(destLL);
      map.fitBounds(b, { padding: { top: 100, bottom: 200, left: 60, right: 60 }, maxZoom: 17.5, duration: calm ? 0 : 500 });
    } else {
      map.easeTo({ center: destLL, zoom: Math.max(map.getZoom(), 15.5), duration: calm ? 0 : 500 });
    }
  }
  function fitAllDest() {
    if (!map || !roomDest) return;
    const b = new maplibregl.LngLatBounds().extend([roomDest.lng, roomDest.lat]);
    let extra = false;
    if (meHasFix && lastCoords) { b.extend([lastCoords.longitude, lastCoords.latitude]); extra = true; }
    for (const p of peers.values()) {
      if (p.live && p.ll) { b.extend(p.ll); extra = true; }
    }
    if (!extra) {
      map.easeTo({ center: [roomDest.lng, roomDest.lat], zoom: Math.max(map.getZoom(), 15.5), duration: calm ? 0 : 500 });
      return;
    }
    map.fitBounds(b, { padding: { top: 100, bottom: 240, left: 60, right: 60 }, maxZoom: 17, duration: calm ? 0 : 500 });
  }
  function renderDestCard() {
    if (!roomDest) return;
    const stats = destStats();
    $("destCardLabel").textContent = roomDest.label;
    let sub = "";
    if (!meHasFix) {
      sub = `Set by ${firstName(roomDest.setByName)}`;
    } else {
      const head = stats.youArrived ? "You arrived" : `${fm(destDistM())} away`;
      sub = stats.total > 0 ? `${head} · ${stats.arrived} of ${stats.total} arrived` : head;
    }
    if ($("destCardSub").textContent !== sub) $("destCardSub").textContent = sub;
    const chips = stats.members.map(m => {
      const initial = escapeHtml(((m.name || "?").trim()[0] || "?").toUpperCase());
      const safeAvatar = isSafeAvatarUrl(m.avatar) ? m.avatar : "";
      const img = safeAvatar ? `<img src="${escapeHtml(safeAvatar)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : "";
      let meta = "";
      if (m.arrived) meta = `<span class="dest-member-meta">Arrived</span>`;
      else if (m.status === "active") meta = `<span class="dest-member-meta">${ICON_NAV}<span class="n">${Number.isFinite(m.dist) ? fm(m.dist) : "—"}</span></span>`;
      else if (m.status === "fuzzy") meta = `<span class="dest-member-meta">Fuzzy</span>`;
      else if (m.status === "searching") meta = `<span class="dest-member-meta">Locating…</span>`;
      else meta = `<span class="dest-member-meta">View only</span>`;
      const cls = `dest-member${m.arrived ? " is-arrived" : ""}${m.isSelf ? " is-self" : ""}${m.eligible ? "" : " is-muted"}`;
      const inner = `<span class="dest-member-avatar" style="background:${escapeHtml(m.color || colorFor(m.key))}"><span class="avatar-fill">${initial}${img}</span>${m.arrived ? '<span class="dest-chip-check" aria-hidden="true">✓</span>' : ""}</span>
        <span>${escapeHtml(m.displayName)}</span>${meta}`;
      const statusAria = m.arrived ? "arrived" : m.status === "active" ? `${fm(m.dist)} away` : m.status === "fuzzy" ? "Fuzzy" : m.status === "searching" ? "Locating" : "View only";
      return m.isSelf
        ? `<div class="${cls}" role="listitem" aria-label="You, ${statusAria}">${inner}</div>`
        : `<button type="button" class="${cls}" role="listitem" data-peer-id="${escapeHtml(m.peerId)}" aria-label="${escapeHtml(m.displayName)}, ${statusAria}">${inner}</button>`;
    }).join("");
    const wrap = $("destMembers");
    if (wrap._html !== chips) { wrap._html = chips; wrap.innerHTML = chips; }
    const mapsHref = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${roomDest.lat},${roomDest.lng}`)}`;
    if ($("destOpenMaps").href !== mapsHref) $("destOpenMaps").href = mapsHref;
  }
  function closeDestCard() {
    if ($("destCard").hidden) return;
    $("destCard").hidden = true;
    syncDock();
    syncGuidePill();
    dirty = true;
  }
  function openDestCard(opts = {}) {
    if (!entered || !roomDest) return;
    closeSheet();
    closeNotePopover();
    closeCard();
    if (destPickerOpen) closeDestPicker();
    $("destCard").hidden = false;
    renderDestCard();
    syncDock();
    syncGuidePill();
    if (opts.frame !== false) frameDestToView();
    dirty = true;
  }
  async function clearDestinationFlow() {
    if (!roomDest) return;
    if (!window.DriftRelay?.clearDestination) { showToast("Meetup points need room sync.", true); return; }
    let ok = false;
    try { ok = await window.DriftRelay.clearDestination(); } catch (_) { ok = false; }
    if (!ok) { showToast("Could not clear meetup point.", true); return; }
    handleDestEnvelope(null);
    showToast("Meetup point cleared");
    navigator.vibrate?.(8);
  }

  // ----- destination picker + crosshair -----
  function destPickerHeight() {
    const el = $("destPicker");
    return el && !el.hidden ? el.offsetHeight : 0;
  }
  function destCrosshairPoint() {
    const ph = destPickerHeight();
    return [W / 2, Math.max(90, (H - ph) / 2)];
  }
  function positionDestCrosshair() {
    const ch = $("destCrosshair");
    if (!destPickerOpen) { ch.hidden = true; return; }
    const pt = destCrosshairPoint();
    ch.style.left = `${pt[0]}px`;
    ch.style.top = `${pt[1]}px`;
    ch.hidden = false;
  }
  function destPickerPadding() {
    const ph = destPickerHeight();
    return { top: 0, bottom: ph, left: 0, right: 0 };
  }
  function queryDestSuggestion() {
    if (!map || typeof map.queryRenderedFeatures !== "function") return "";
    try {
      const [cx, cy] = destCrosshairPoint();
      const box = [[cx - 26, cy - 26], [cx + 26, cy + 26]];
      const layers = ["poi", "street", "place", "park-label", "water-label", "waterway-label"]
        .filter(id => { try { return !!map.getLayer(id); } catch (_) { return false; } });
      const feats = map.queryRenderedFeatures(box, layers.length ? { layers } : undefined) || [];
      for (const f of feats) {
        const nm = f?.properties?.name;
        if (typeof nm === "string" && nm.trim()) return nm.trim().slice(0, DEST_LABEL_MAX);
      }
    } catch (_) { }
    return "";
  }
  function updateDestPickerPoint(allowSuggest = true) {
    if (!destPickerOpen || !map) return;
    if (destSearchFlyTarget) {
      // A search-selected result is flying under the crosshair: keep its exact
      // coordinates until the fly's own moveend lands (prevents mid-flight confirm drift).
      destPickedLL = [destSearchFlyTarget[0], destSearchFlyTarget[1]];
    } else {
      try {
        const pt = destCrosshairPoint();
        const llObj = map.unproject(pt);
        destPickedLL = [llObj.lng, llObj.lat];
      } catch (_) { }
    }
    // Smart label unlock: a chosen search result name stays locked while the
    // crosshair remains near the picked coordinate; panning >120 m away resumes
    // normal reverse-lookup unless the user manually typed a label.
    if (destSearchPickLL && !destLabelTouched && destPickedLL) {
      if (roughDistM(destSearchPickLL, destPickedLL) > 120) {
        destSearchPickLL = null;
        if (destSearchLocked) {
          destSearchLocked = false;
          const inp = $("destLabelInput");
          if (inp && destSearchPickedLabel && inp.value.trim() === destSearchPickedLabel) {
            inp.value = "";
            inp.placeholder = "Name this spot (optional)";
          }
          destSearchPickedLabel = "";
        }
      }
    }
    if (destSearchLocked) return;
    if (!allowSuggest || destLabelTouched) return;
    const input = $("destLabelInput");
    const sug = queryDestSuggestion();
    destSuggestedLabel = sug;
    if (sug) {
      input.value = sug;
      input.classList.add("is-suggestion");
    } else if (input.classList.contains("is-suggestion")) {
      input.value = "";
      input.classList.remove("is-suggestion");
    }
  }
  function openDestPicker(opts = {}) {
    if (!entered || destPickerOpen || !map) return;
    cancelLongPress();
    closeSheet();
    closeNotePopover();
    closeCard();
    if (!$("destCard").hidden) $("destCard").hidden = true;
    destPickerOpen = true;
    destLabelTouched = false;
    destSuggestedLabel = "";
    const input = $("destLabelInput");
    input.value = "";
    input.placeholder = "Name this spot (optional)";
    input.classList.remove("is-suggestion");
    $("destSetBtn").disabled = false;
    $("destPicker").hidden = false;
    positionDestCrosshair();
    // Pre-center the map so the pressed/selected coordinate sits under the crosshair.
    let centerLL = opts.ll || null;
    if (!centerLL) {
      if (roomDest) centerLL = [roomDest.lng, roomDest.lat];
      else if (meHasFix && lastCoords) centerLL = [lastCoords.longitude, lastCoords.latitude];
      else { const c = map.getCenter(); centerLL = [c.lng, c.lat]; }
    }
    try {
      const cam = { padding: destPickerPadding() };
      if (centerLL) cam.center = centerLL;
      map.jumpTo(cam);
    } catch (_) { }
    if (opts.prefillLabel && roomDest) {
      input.value = roomDest.label;
      input.classList.remove("is-suggestion");
      destLabelTouched = true;
    }
    positionDestCrosshair();
    updateDestPickerPoint(true);
    openDestSearchUI();
    requestAnimationFrame(() => { if (destPickerOpen) updateDestPickerPoint(true); });
    syncDock();
    syncGuidePill();
    dirty = true;
  }
  function closeDestPicker(opts = {}) {
    closeDestSearchUI();
    if (!destPickerOpen) return;
    destPickerOpen = false;
    $("destPicker").hidden = true;
    $("destCrosshair").hidden = true;
    $("destCrosshair").classList.remove("is-moving");
    $("destLabelInput").blur();
    if (!opts.skipSurface) {
      try { map?.easeTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 0 }); } catch (_) { }
      syncDock();
      syncGuidePill();
      dirty = true;
    }
  }
  async function confirmDestPicker() {
    if (!destPickerOpen) return;
    updateDestPickerPoint(true);
    if (!destPickedLL || !Number.isFinite(destPickedLL[0]) || !Number.isFinite(destPickedLL[1])) {
      showToast("Couldn't determine that map point.", true);
      return;
    }
    if (!roomCryptoKey || !authUser?.uid || !usingRtdb || !window.DriftRelay?.setDestination) {
      showToast("Meetup points need room sync.", true);
      return;
    }
    const input = $("destLabelInput");
    const typed = input.value.trim();
    const fromSuggestion = input.classList.contains("is-suggestion");
    const label = sanitizeDestLabel(fromSuggestion ? (typed || destSuggestedLabel) : typed);
    const btn = $("destSetBtn");
    if (btn.disabled) return;
    btn.disabled = true;
    const ep = roomEpoch;
    const payload = {
      lat: destPickedLL[1],
      lng: destPickedLL[0],
      label,
      setByUid: authUser.uid,
      setByName: myName || authUser.displayName || "Someone",
      setAt: Date.now()
    };
    try {
      const env = await encryptDestBlob(payload, authUser.uid, roomCryptoKey);
      if (ep !== roomEpoch) return;
      const ok = await window.DriftRelay.setDestination(env);
      if (ep !== roomEpoch) return;
      if (!ok) {
        btn.disabled = false;
        showToast("Could not set meetup point.", true);
        return;
      }
      applyDecryptedDest(payload, { iv: env.iv, ct: env.ct, by: authUser.uid, at: payload.setAt });
      closeDestPicker();
      frameDestToView();
      maybeRequestRoute(true);
      navigator.vibrate?.(8);
    } catch (_) {
      if (ep !== roomEpoch) return;
      btn.disabled = false;
      showToast("Could not set meetup point.", true);
    }
  }

  // ----- local destination search (100% on-device, zero external geocoding) -----
  // Query text is only posted to the local module worker, never put in URLs,
  // headers, storage, logs, or persisted state; it is cleared on teardown.
  const SEARCH_SEED_MAX = 400;
  const SEARCH_SEED_LAYERS = [
    ["poi", 120],
    ["transportation_name", 90],
    ["place", 60],
    ["park", 40],
    ["water_name", 30],
    ["waterway", 20],
    ["aerodrome_label", 20]
  ];
  const SEARCH_ICON_SVG = (() => {
    const wrap = body => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
    return {
      coords: wrap('<circle cx="12" cy="12" r="6.5"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/>'),
      road: wrap('<path d="M8 21 10.5 3M16 21 13.5 3"/><path d="M12 6v2.5M12 11.5V14M12 18v2.5"/>'),
      area: wrap('<path d="M12 21s7-6.1 7-11.3A7 7 0 0 0 5 9.7C5 14.9 12 21 12 21Z"/><circle cx="12" cy="9.7" r="2.4"/>'),
      medical: wrap('<rect x="3.5" y="6.5" width="17" height="13" rx="2.5"/><path d="M12 10v6M9 13h6"/>'),
      transit: wrap('<rect x="5" y="3.5" width="14" height="13.5" rx="3"/><path d="M5 11h14M8.5 20.5 10 17M15.5 20.5 14 17"/><circle cx="8.5" cy="14" r="1" fill="currentColor" stroke="none"/><circle cx="15.5" cy="14" r="1" fill="currentColor" stroke="none"/>'),
      airport: wrap('<path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5Z"/>'),
      food: wrap('<path d="M4.5 8h12v4.5a5 5 0 0 1-5 5h-2a5 5 0 0 1-5-5Z"/><path d="M16.5 9h1.3a2.6 2.6 0 0 1 0 5.2h-1.3"/><path d="M8 4v1.5M12 4v1.5"/>'),
      park: wrap('<path d="M12 21v-4.5"/><path d="M12 3 5.8 11H9l-3.6 4.8h13.2L15 11h3.2Z"/>'),
      water: wrap('<path d="M2.5 8.5c2-1.4 4-1.4 6 0s4 1.4 6 0 4-1.4 6 0"/><path d="M2.5 13.5c2-1.4 4-1.4 6 0s4 1.4 6 0 4-1.4 6 0"/><path d="M2.5 18.5c2-1.4 4-1.4 6 0s4 1.4 6 0 4-1.4 6 0"/>'),
      landmark: wrap('<path d="m12 3 2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.4l-5.2 2.8 1-5.9-4.3-4.1 5.9-.8Z"/>'),
      shop: wrap('<path d="M6 8h12l1 12H5Z"/><path d="M9 8V6.5a3 3 0 0 1 6 0V8"/>'),
      place: wrap('<circle cx="12" cy="12" r="9"/><path d="m15.8 8.2-2.2 5.4-5.4 2.2 2.2-5.4Z"/>')
    };
  })();
  function searchCenter() {
    if (destPickedLL && Number.isFinite(destPickedLL[0]) && Number.isFinite(destPickedLL[1])) {
      return [destPickedLL[0], destPickedLL[1]];
    }
    if (map) {
      try {
        const c = map.getCenter();
        if (Number.isFinite(c.lng) && Number.isFinite(c.lat)) return [c.lng, c.lat];
      } catch (_) { }
    }
    if (meHasFix && lastCoords) return [lastCoords.longitude, lastCoords.latitude];
    return null;
  }
  function searchUserPos() {
    return meHasFix && lastCoords && Number.isFinite(lastCoords.longitude) && Number.isFinite(lastCoords.latitude)
      ? [lastCoords.longitude, lastCoords.latitude] : null;
  }
  function seedGeometryLngLat(geom) {
    if (!geom || typeof geom !== "object") return null;
    if (geom.type === "GeometryCollection") {
      for (const g of (geom.geometries || [])) { const p = seedGeometryLngLat(g); if (p) return p; }
      return null;
    }
    const pts = [];
    const collect = (arr, depth) => {
      if (!Array.isArray(arr) || pts.length >= 96 || depth > 8) return;
      if (arr.length >= 2 && typeof arr[0] === "number" && typeof arr[1] === "number") {
        if (Number.isFinite(arr[0]) && Number.isFinite(arr[1])) pts.push([arr[0], arr[1]]);
        return;
      }
      for (const item of arr) { if (pts.length >= 96) break; collect(item, depth + 1); }
    };
    collect(geom.coordinates, 0);
    if (!pts.length) return null;
    if (geom.type === "Point") return pts[0];
    if (geom.type === "LineString" || geom.type === "MultiLineString") return pts[Math.floor(pts.length / 2)] || pts[0];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) return null;
    return [(minX + maxX) / 2, (minY + maxY) / 2];
  }
  function collectSearchSeedFeatures() {
    if (!map || typeof map.querySourceFeatures !== "function") return [];
    const out = [], seen = new Set();
    try {
      for (const [sourceLayer, capPerLayer] of SEARCH_SEED_LAYERS) {
        if (out.length >= SEARCH_SEED_MAX) break;
        let feats = [];
        try { feats = map.querySourceFeatures("o", { sourceLayer }) || []; } catch (_) { continue; }
        let added = 0;
        for (const f of feats) {
          if (out.length >= SEARCH_SEED_MAX || added >= capPerLayer) break;
          const p = f?.properties || {};
          const rawName = typeof p.name === "string" ? p.name.trim() : "";
          if (!rawName) continue;
          const pt = seedGeometryLngLat(f.geometry);
          if (!pt) continue;
          const lng = pt[0], lat = pt[1];
          if (!Number.isFinite(lng) || !Number.isFinite(lat) || lng < -180 || lng > 180 || lat < -90 || lat > 90) continue;
          const key = `${sourceLayer}|${rawName}|${lng.toFixed(4)},${lat.toFixed(4)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const item = { layer: sourceLayer, name: rawName, lat, lng };
          if (typeof p.name_en === "string" && p.name_en.trim()) item.name_en = p.name_en.trim();
          if (typeof p.name_latin === "string" && p.name_latin.trim()) item.name_latin = p.name_latin.trim();
          if (typeof p.class === "string" && p.class) item.class = p.class;
          if (typeof p.subclass === "string" && p.subclass) item.subclass = p.subclass;
          const rank = Number(p.rank);
          if (Number.isFinite(rank)) item.rank = rank;
          out.push(item);
          added++;
        }
      }
    } catch (_) { }
    return out;
  }
  function failDestSearchWorker(w, token) {
    if (w) { try { w.terminate(); } catch (_) { } }
    if (destSearchWorker === w) destSearchWorker = null;
    if (token !== undefined && token !== destSearchWorkerToken) return;
    destSearchFailed = true;
    destSearchWarming = false;
    destSearchExpanding = false;
    destSearchPending = false;
    if (destPickerOpen && destSearchOpen) {
      if (!destSearchResults.length) destSearchUnavailable = true;
      renderSearchPanel();
    }
    syncSearchSpinner();
  }
  function ensureSearchWorker() {
    if (destSearchWorker) return destSearchWorker;
    if (typeof Worker === "undefined") { destSearchFailed = true; return null; }
    const token = ++destSearchWorkerToken;
    try {
      const w = new Worker("./search-worker.js", { type: "module" });
      destSearchWorker = w;
      destSearchFailed = false;
      w.onmessage = e => {
        if (destSearchWorker !== w || token !== destSearchWorkerToken) return;
        handleSearchWorkerMessage(e.data);
      };
      w.onerror = e => {
        e?.preventDefault?.();
        failDestSearchWorker(w, token);
      };
      w.onmessageerror = () => { failDestSearchWorker(w, token); };
      return w;
    } catch (_) {
      destSearchWorker = null;
      destSearchFailed = true;
      return null;
    }
  }
  function postDestSearch(msg) {
    if (destSearchFailed) destSearchFailed = false;
    const w = ensureSearchWorker();
    if (!w) return null;
    const token = destSearchWorkerToken;
    try { w.postMessage(msg); return w; }
    catch (_) { failDestSearchWorker(w, token); return null; }
  }
  function searchNum(v) {
    if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
    if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : NaN; }
    return NaN;
  }
  function isValidSearchResult(r) {
    if (!r || typeof r !== "object") return false;
    const lat = searchNum(r.lat), lng = searchNum(r.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
    return typeof r.name === "string" && r.name.trim().length > 0;
  }
  function handleSearchWorkerMessage(msg) {
    if (!msg || typeof msg !== "object" || !destPickerOpen) return;
    if (msg.type === "status") {
      destSearchWarming = !!msg.warming;
      destSearchExpanding = !!msg.expanding;
      if (!destSearchOpen) return;
      if (!destSearchHasResponse || destSearchResults.length === 0) renderSearchPanel();
      syncSearchSpinner();
      return;
    }
    if (msg.type !== "results" || msg.reqId !== destSearchReqId) return;
    destSearchPending = false;
    if (!destSearchOpen) { syncSearchSpinner(); return; }
    destSearchHasResponse = true;
    destSearchShortLink = !!msg.shortLinkHint;
    destSearchExhausted = !!msg.exhausted;
    destSearchExpanding = !!msg.expanding && !msg.exhausted;
    destSearchUnavailable = false;
    destSearchResults = Array.isArray(msg.results) ? msg.results.filter(isValidSearchResult) : [];
    destSearchActive = -1;
    renderSearchPanel();
    syncSearchSpinner();
  }
  function searchResultIcon(r) {
    const kind = String(r?.kind || "").toLowerCase();
    const cat = String(r?.category || "").toLowerCase();
    let key = "place";
    if (kind === "coords") key = "coords";
    else if (kind === "road") key = "road";
    else if (kind === "area") key = "area";
    else if (/airport|aerodrome|airfield/.test(cat)) key = "airport";
    else if (/hospital|clinic|medical|doctor|pharmacy|dentist|health/.test(cat)) key = "medical";
    else if (/rail|train|station|transit|bus|tram|subway|metro|ferry|harbou?r/.test(cat)) key = "transit";
    else if (/cafe|coffee|restaurant|food|bar|pub|fast_food|bakery|ice_cream|dining/.test(cat)) key = "food";
    else if (/park|garden|forest|grass|playground|pitch|nature|wood|recreation/.test(cat)) key = "park";
    else if (/water|lake|river|sea|ocean|bay|pond|beach|swim|stream|canal/.test(cat)) key = "water";
    else if (/landmark|monument|museum|attraction|tourism|viewpoint|historic|theatre|theater|cinema|art|memorial/.test(cat)) key = "landmark";
    else if (/shop|store|mall|market|supermarket|bank|atm|hotel|lodging|retail|commercial/.test(cat)) key = "shop";
    return SEARCH_ICON_SVG[key] || SEARCH_ICON_SVG.place;
  }
  function searchResultSubtitle(r) {
    const kind = String(r.kind || "").toLowerCase();
    const parts = [];
    const sub = typeof r.subtitle === "string" ? r.subtitle.replace(/\s+/g, " ").trim() : "";
    const area = typeof r.area === "string" ? r.area.replace(/\s+/g, " ").trim() : "";
    if (sub) {
      parts.push(sub);
      if (area && !sub.toLowerCase().includes(area.toLowerCase())) parts.push(area);
    } else if (kind === "coords") {
      parts.push("Coordinates");
      if (area) parts.push(area);
    } else {
      if (r.category) parts.push(String(r.category).replace(/[_-]+/g, " "));
      if (area) parts.push(area);
    }
    const dist = searchNum(r.distanceM);
    if (Number.isFinite(dist) && dist >= 0) {
      const txt = fm(dist);
      if (!parts.some(p => p.includes(txt))) parts.push(txt);
    }
    return parts.join(" · ") || "Place";
  }
  function appendSearchHighlight(el, text, query) {
    const q = String(query || "").trim();
    if (!q) { el.textContent = text; return; }
    let re;
    try { re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"); }
    catch (_) { el.textContent = text; return; }
    let last = 0, m, guard = 0;
    while ((m = re.exec(text)) && guard++ < 200) {
      if (!m[0]) { re.lastIndex++; continue; }
      if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
      const mark = document.createElement("mark");
      mark.textContent = m[0];
      el.appendChild(mark);
      last = m.index + m[0].length;
    }
    if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
  }
  function renderSearchPanel() {
    const res = $("destSearchResults");
    if (!res || !destSearchOpen) return;
    res.replaceChildren();
    const searchInp = $("destSearchInput");
    if (searchInp) searchInp.removeAttribute("aria-activedescendant");
    destSearchShown = [];
    destSearchActive = -1;
    const note = (title, sub) => {
      const d = document.createElement("div");
      d.className = "dest-search-note";
      if (title) { const b = document.createElement("b"); b.textContent = title; d.appendChild(b); }
      if (sub) { const s = document.createElement("span"); s.textContent = sub; d.appendChild(s); }
      return d;
    };
    const loading = text => {
      const d = document.createElement("div");
      d.className = "dest-search-loading";
      d.textContent = text;
      return d;
    };
    if (destSearchUnavailable) {
      res.appendChild(note("Search is unavailable right now", "Local search will retry on your next search."));
      return;
    }
    if (destSearchShortLink && destSearchResults.length === 0) {
      res.appendChild(note("Short map links can't be resolved privately", "Paste coordinates or copy the full URL after opening the link."));
      return;
    }
    if (!destSearchHasResponse) {
      res.appendChild(loading(destSearchWarming ? "Preparing local map data…" : "Searching nearby…"));
      return;
    }
    if (destSearchResults.length === 0) {
      if (destSearchWarming) { res.appendChild(loading("Preparing local map data…")); return; }
      if (destSearchExpanding) { res.appendChild(loading("Looking a little farther…")); return; }
      const emptyQuery = destSearchQueryText === "";
      if (emptyQuery) res.appendChild(note("No nearby places yet", "Pan the map to load local labels, or type to search."));
      else res.appendChild(note("No local matches near this area", "Pan the map closer or paste coordinates — search stays 100% on-device."));
      return;
    }
    const emptyQuery = destSearchQueryText === "";
    const rows = emptyQuery ? destSearchResults.slice(0, 5) : destSearchResults.slice(0, 12);
    destSearchShown = rows;
    if (emptyQuery) {
      const head = document.createElement("div");
      head.className = "dest-search-head";
      head.textContent = "Nearby";
      res.appendChild(head);
    }
    rows.forEach((r, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dest-search-row";
      btn.id = `destSearchRow${i}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", "false");
      btn.dataset.idx = String(i);
      const ico = document.createElement("span");
      ico.className = "dest-search-ico";
      ico.setAttribute("aria-hidden", "true");
      ico.innerHTML = searchResultIcon(r);
      const txt = document.createElement("span");
      txt.className = "dest-search-text";
      const nm = document.createElement("span");
      nm.className = "dest-search-name";
      appendSearchHighlight(nm, String(r.name).replace(/\s+/g, " ").trim().slice(0, 120), destSearchQueryText);
      const sub = document.createElement("span");
      sub.className = "dest-search-sub";
      sub.textContent = searchResultSubtitle(r);
      txt.appendChild(nm);
      txt.appendChild(sub);
      btn.appendChild(ico);
      btn.appendChild(txt);
      res.appendChild(btn);
    });
    syncSearchActiveRow(false);
  }
  function syncSearchActiveRow(scroll) {
    const res = $("destSearchResults"), inp = $("destSearchInput");
    if (!res) return;
    const rows = res.querySelectorAll(".dest-search-row");
    rows.forEach((el, i) => {
      const on = i === destSearchActive;
      el.classList.toggle("is-active", on);
      el.setAttribute("aria-selected", on ? "true" : "false");
      if (on && scroll) el.scrollIntoView({ block: "nearest" });
    });
    if (inp) {
      if (destSearchActive >= 0 && destSearchActive < rows.length) inp.setAttribute("aria-activedescendant", `destSearchRow${destSearchActive}`);
      else inp.removeAttribute("aria-activedescendant");
    }
  }
  function syncSearchSpinner() {
    const sp = $("destSearchSpinner");
    if (sp) sp.hidden = !(destSearchWarming || destSearchExpanding || destSearchPending);
  }
  function syncSearchClear() {
    const inp = $("destSearchInput"), btn = $("destSearchClear");
    if (inp && btn) btn.hidden = inp.value.length === 0;
  }
  function warmSearchWorker(center, opts = {}) {
    if (!destPickerOpen) return;
    const c = center || searchCenter();
    if (!c) return;
    const msg = { type: "warm", center: [c[0], c[1]], tileJsonUrl: TILE_JSON_URL };
    const up = searchUserPos();
    if (up) msg.userPos = up;
    if (!opts.noSeeds) {
      const seeds = collectSearchSeedFeatures();
      if (seeds.length) msg.seedFeatures = seeds;
    }
    const w = postDestSearch(msg);
    if (!w) { destSearchWarming = false; syncSearchSpinner(); }
  }
  function prepareSearchQueryUI() {
    clearTimeout(destSearchTimer);
    destSearchTimer = null;
    destSearchReqId++;
    destSearchPending = true;
    destSearchHasResponse = false;
    destSearchShortLink = false;
    destSearchExhausted = false;
    destSearchExpanding = false;
    destSearchUnavailable = false;
    destSearchResults = [];
    destSearchShown = [];
    destSearchActive = -1;
    renderSearchPanel();
    syncSearchSpinner();
  }
  function dispatchSearchQuery() {
    clearTimeout(destSearchTimer);
    destSearchTimer = null;
    if (!destPickerOpen || !destSearchOpen) return;
    const input = $("destSearchInput");
    const text = input ? input.value.trim() : "";
    destSearchQueryText = text;
    const reqId = ++destSearchReqId;
    destSearchPending = true;
    destSearchHasResponse = false;
    destSearchShortLink = false;
    destSearchExhausted = false;
    destSearchExpanding = false;
    destSearchUnavailable = false;
    destSearchResults = [];
    destSearchShown = [];
    destSearchActive = -1;
    renderSearchPanel();
    syncSearchSpinner();
    const center = searchCenter();
    if (!center) {
      destSearchPending = false;
      destSearchUnavailable = true;
      renderSearchPanel();
      syncSearchSpinner();
      return;
    }
    const msg = { type: "query", reqId, text, center, allowExpand: true, tileJsonUrl: TILE_JSON_URL };
    const up = searchUserPos();
    if (up) msg.userPos = up;
    const w = postDestSearch(msg);
    if (!w) {
      destSearchPending = false;
      destSearchUnavailable = true;
      renderSearchPanel();
      syncSearchSpinner();
    }
  }
  function openDestSearchDropdown() {
    if (!destPickerOpen) return;
    const wrap = $("destSearchWrap"), res = $("destSearchResults"), inp = $("destSearchInput");
    if (!wrap || !res || !inp) return;
    if (destSearchFailed) destSearchFailed = false;
    destSearchOpen = true;
    wrap.classList.add("is-open");
    res.hidden = false;
    inp.setAttribute("aria-expanded", "true");
    document.body.classList.add("dest-searching");
    dispatchSearchQuery();
  }
  function closeDestSearchDropdown(blurInput = false) {
    clearTimeout(destSearchTimer);
    destSearchTimer = null;
    if (destSearchOpen) destSearchOpen = false;
    destSearchReqId++;
    destSearchPending = false;
    destSearchHasResponse = false;
    destSearchShortLink = false;
    destSearchExhausted = false;
    destSearchUnavailable = false;
    destSearchResults = [];
    destSearchShown = [];
    destSearchActive = -1;
    destSearchQueryText = "";
    const wrap = $("destSearchWrap");
    if (wrap) wrap.classList.remove("is-open");
    const res = $("destSearchResults");
    if (res) { res.hidden = true; res.replaceChildren(); }
    const inp = $("destSearchInput");
    if (inp) {
      inp.setAttribute("aria-expanded", "false");
      inp.removeAttribute("aria-activedescendant");
      if (blurInput) inp.blur();
    }
    document.body.classList.remove("dest-searching");
    syncSearchSpinner();
    if (destPickerOpen) positionDestCrosshair();
  }
  function openDestSearchUI() {
    if (!destPickerOpen) return;
    closeDestSearchDropdown(false);
    destSearchReqId++;
    destSearchFailed = false;
    destSearchWarming = false;
    destSearchExpanding = false;
    destSearchPending = false;
    destSearchHasResponse = false;
    destSearchShortLink = false;
    destSearchExhausted = false;
    destSearchUnavailable = false;
    destSearchResults = [];
    destSearchShown = [];
    destSearchActive = -1;
    destSearchQueryText = "";
    destSearchPickLL = null;
    destSearchLocked = false;
    destSearchPickedLabel = "";
    destSearchFlyTarget = null;
    const inp = $("destSearchInput");
    if (inp) inp.value = "";
    syncSearchClear();
    syncSearchSpinner();
    const wrap = $("destSearchWrap");
    if (wrap) { wrap.hidden = false; wrap.classList.remove("is-open"); }
    const res = $("destSearchResults");
    if (res) { res.hidden = true; res.replaceChildren(); }
    const tl = $("topLeft");
    if (tl) tl.hidden = true;
    document.body.classList.remove("dest-searching");
    warmSearchWorker(searchCenter());
  }
  function closeDestSearchUI() {
    closeDestSearchDropdown(false);
    clearTimeout(destSearchTimer);
    destSearchTimer = null;
    destSearchReqId++;
    destSearchPickLL = null;
    destSearchLocked = false;
    destSearchPickedLabel = "";
    destSearchFlyTarget = null;
    destSearchQueryText = "";
    destSearchFailed = false;
    const inp = $("destSearchInput");
    if (inp) { inp.value = ""; inp.blur(); }
    syncSearchClear();
    syncSearchSpinner();
    const wrap = $("destSearchWrap");
    if (wrap) wrap.hidden = true;
    const res = $("destSearchResults");
    if (res) { res.hidden = true; res.replaceChildren(); }
    const tl = $("topLeft");
    if (tl) tl.hidden = false;
    document.body.classList.remove("dest-searching");
  }
  function resetDestSearch(opts = {}) {
    closeDestSearchUI();
    destSearchWarming = false;
    destSearchExpanding = false;
    destSearchPending = false;
    syncSearchSpinner();
    if (opts.terminateWorker) {
      destSearchWorkerToken++;
      const w = destSearchWorker;
      destSearchWorker = null;
      if (w) { try { w.terminate(); } catch (_) { } }
      destSearchFailed = false;
      destSearchHasResponse = false;
      destSearchResults = [];
      destSearchShown = [];
      destSearchActive = -1;
    }
  }
  function selectSearchResultAt(index) {
    if (!destSearchOpen || index < 0 || index >= destSearchShown.length) return;
    selectSearchResult(destSearchShown[index]);
  }
  function selectSearchResult(result) {
    if (!destPickerOpen || !map || !result) return;
    const lat = searchNum(result.lat), lng = searchNum(result.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return;
    const kind = String(result.kind || "").toLowerCase();
    closeDestSearchDropdown(false);
    $("destSearchInput").blur();
    destPickedLL = [lng, lat];
    destSearchFlyTarget = [lng, lat];
    const zoomNow = Number.isFinite(map.getZoom()) ? map.getZoom() : 0;
    const targetZoom = Math.max(zoomNow, kind === "area" ? 13.5 : 16);
    const padding = destPickerPadding();
    try {
      map.flyTo({ center: [lng, lat], zoom: targetZoom, padding, duration: calm ? 0 : 620, essential: true });
    } catch (_) {
      try { map.jumpTo({ center: [lng, lat], zoom: targetZoom, padding }); destSearchFlyTarget = null; }
      catch (__) { destSearchFlyTarget = null; }
    }
    const input = $("destLabelInput");
    const isCoords = kind === "coords" || kind === "coordinates";
    const chosen = isCoords ? "" : String(result.name || "").replace(/\s+/g, " ").trim().slice(0, DEST_LABEL_MAX);
    destLabelTouched = false;
    destSuggestedLabel = "";
    input.classList.remove("is-suggestion");
    input.placeholder = "Name this spot (optional)";
    if (chosen) {
      input.value = chosen;
      destSearchPickLL = [lng, lat];
      destSearchLocked = true;
      destSearchPickedLabel = chosen;
    } else {
      input.value = "";
      destSearchPickLL = null;
      destSearchLocked = false;
      destSearchPickedLabel = "";
    }
    positionDestCrosshair();
    warmSearchWorker([lng, lat], { noSeeds: true });
    try { navigator.vibrate?.(8); } catch (_) { }
    dirty = true;
  }
  function initDestSearchUI() {
    const wrap = $("destSearchWrap"), inp = $("destSearchInput"), res = $("destSearchResults"), clearBtn = $("destSearchClear");
    if (!wrap || !inp || !res || !clearBtn) return;
    inp.addEventListener("focus", () => {
      if (destPickerOpen && !destSearchOpen) openDestSearchDropdown();
    });
    inp.addEventListener("input", () => {
      syncSearchClear();
      if (!destPickerOpen) return;
      if (!destSearchOpen) { openDestSearchDropdown(); return; }
      prepareSearchQueryUI();
      destSearchTimer = setTimeout(() => {
        destSearchTimer = null;
        if (destSearchOpen) dispatchSearchQuery();
      }, 90);
    });
    inp.addEventListener("keydown", e => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        if (destSearchOpen) { e.preventDefault(); e.stopPropagation(); closeDestSearchDropdown(true); }
        return;
      }
      if (!destSearchOpen) return;
      const n = destSearchShown.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (!n) return;
        destSearchActive = destSearchActive < 0 ? 0 : (destSearchActive + 1) % n;
        syncSearchActiveRow(true);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (!n) return;
        destSearchActive = destSearchActive <= 0 ? n - 1 : destSearchActive - 1;
        syncSearchActiveRow(true);
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (n) selectSearchResultAt(destSearchActive >= 0 && destSearchActive < n ? destSearchActive : 0);
      }
    });
    clearBtn.addEventListener("click", () => {
      if (!destPickerOpen) return;
      const wasOpen = destSearchOpen;
      inp.value = "";
      syncSearchClear();
      clearTimeout(destSearchTimer);
      destSearchTimer = null;
      if (wasOpen) {
        inp.focus();
        dispatchSearchQuery();
      } else {
        inp.focus();
        if (!destSearchOpen) openDestSearchDropdown();
      }
    });
    res.addEventListener("mousedown", e => {
      if (e.target.closest(".dest-search-row")) e.preventDefault();
    });
    res.addEventListener("click", e => {
      const row = e.target.closest(".dest-search-row");
      if (!row) return;
      const idx = Number(row.dataset.idx);
      if (Number.isInteger(idx)) selectSearchResultAt(idx);
    });
    document.addEventListener("pointerdown", e => {
      if (!destSearchOpen) return;
      if (wrap.contains(e.target)) return;
      closeDestSearchDropdown(true);
    }, true);
    window.addEventListener("online", () => {
      if (!destPickerOpen) return;
      // Retry regardless of whether the worker crashed: transient offline tile or
      // TileJSON failures leave missing data that the next query/warm retries.
      if (destSearchOpen) dispatchSearchQuery();
      else warmSearchWorker(searchCenter());
    });
  }

  // ----- map long-press to set meetup point -----
  function pointBlocksLongPress(pt) {
    if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return true;
    if (hits.some(h => Math.hypot(h[0] - pt[0], h[1] - pt[1]) < 34)) return true;
    if (destHit && Math.hypot(destHit[0] - pt[0], destHit[1] - pt[1]) < 36) return true;
    if (entered && meScreenPos && Math.hypot(meScreenPos[0] - pt[0], meScreenPos[1] - pt[1]) < 28) return true;
    return false;
  }
  function cancelLongPress() {
    if (longPressTimer) clearTimeout(longPressTimer);
    longPressTimer = null;
    longPressStart = null;
  }
  function startLongPress(pt, lngLat) {
    if (!entered || destPickerOpen || !map || !lngLat) return;
    if (pointBlocksLongPress(pt)) return;
    cancelLongPress();
    const start = { x: pt[0], y: pt[1], lng: lngLat.lng, lat: lngLat.lat };
    longPressStart = start;
    longPressTimer = setTimeout(() => {
      const st = longPressStart;
      cancelLongPress();
      if (!st || destPickerOpen) return;
      suppressMapClickUntil = Date.now() + 900;
      openDestPicker({ ll: [st.lng, st.lat] });
      navigator.vibrate?.(12);
    }, 550);
  }
  function moveLongPress(pt) {
    if (!longPressStart || !pt) return;
    if (Math.hypot(pt[0] - longPressStart.x, pt[1] - longPressStart.y) > 8) cancelLongPress();
  }

  // ----- relay (Firebase RTDB when configured, else WebSocket fallback) -----
  let usingRtdb = false;
  function sendWS(obj) {
    if (usingRtdb && window.DriftRelay) {
      if (obj.type === "loc") window.DriftRelay.sendLoc(obj.d);
      else if (obj.type === "hide") window.DriftRelay.sendHide();
      else if (obj.type === "profile") window.DriftRelay.sendProfile({ name: obj.name, avatar: obj.avatar });
      return;
    }
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }
  function connectWS() {
    clearTimeout(reconnectTimer);
    try { ws?.close(); } catch (_) { }
    ws = null;
    window.DriftRelay?.disconnect?.();
    gotFirstPeers = false;
    usingRtdb = !!(window.DriftRelay?.isEnabled?.() && !((window.DRIFT_RELAY_URL || "").trim()));
    if (usingRtdb) {
      const ep = roomEpoch;
      window.DriftRelay.connect({
        room: roomCode,
        id: clientId,
        uid: authUser.uid,
        name: myName,
        avatar: myAvatar || null,
        onConn: ok => { if (ep !== roomEpoch) return; wsOpen = ok; updateWho(); },
        onPeers: list => { if (ep === roomEpoch) onPeers(list || []); },
        onLoc: (fromId, blob) => {
          if (ep !== roomEpoch || !roomCryptoKey) return;
          const p = peers.get(fromId); if (!p) return;
          const key = roomCryptoKey;
          decryptLocBlob(blob, fromId, key)
            .then(m => { if (ep === roomEpoch && peers.get(fromId) === p) ingestDecrypted(p, m); })
            .catch(() => { });
        },
        onHide: fromId => {
          if (ep !== roomEpoch) return;
          const p = peers.get(fromId);
          if (p) { p.live = false; p.gone = false; p.note = ""; p.noteExp = 0; afterPeersChanged(); }
        },
        onRequest: req => {
          if (ep !== roomEpoch) return;
          showIncomingLocationRequest(req);
        },
        onPing: () => {
          if (ep !== roomEpoch) return;
          handleIncomingRefreshPing();
        },
        onDest: env => {
          if (ep !== roomEpoch) return;
          handleDestEnvelope(env);
        },
        onError: msg => showToast(msg || "Room sync error", true)
      }).catch(err => showToast(err?.message || "Could not connect to room.", true));
      return;
    }
    const relayOverride = (window.DRIFT_RELAY_URL || "").trim();
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const sock = new WebSocket(relayOverride || `${proto}//${location.host}/ws`);
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      wsOpen = true; retryMs = 1000;
      sendWS({ type: "join", id: clientId, uid: authUser?.uid || null, name: myName, avatar: myAvatar || null, room: roomCode });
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
    if (!entered || usingRtdb || (ws && ws.readyState === WebSocket.OPEN)) return;
    retryMs = 1000;
    connectWS();
  }

  function onPeers(list) {
    const wasFirstSnapshotDone = gotFirstPeers;
    const myUid = authUser?.uid || null;
    // Deduplicate by uid (never render own ghost clone, keep newest connected session per user).
    const dedup = new Map();
    for (const entry of list) {
      if (!entry.id || entry.id === clientId) continue;
      if (myUid && entry.uid && entry.uid === myUid) continue;
      const key = entry.uid || `id:${entry.id}`;
      const prev = dedup.get(key);
      if (!prev) {
        dedup.set(key, entry);
      } else {
        const score = e => (e.connected !== false ? 2 : 0) + (e.sharing ? 1 : 0);
        const sNew = score(entry), sPrev = score(prev);
        if (sNew > sPrev || (sNew === sPrev && (entry.updatedAt || 0) >= (prev.updatedAt || 0))) {
          dedup.set(key, entry);
        }
      }
    }
    const seen = new Set();
    for (const entry of dedup.values()) {
      seen.add(entry.id);
      let p = peers.get(entry.id);
      const isNew = !p;
      if (!p) {
        p = { id: entry.id, uid: null, n: entry.name || "Friend", dn: entry.name || "Friend", avatar: null, color: colorFor(entry.id), ll: null, updatedAt: 0, live: false, gone: false, connected: true, prec: 0, acc: null, history: [], vel: null, hasVel: false, heading: -Math.PI / 2 };
        peers.set(entry.id, p);
      }
      p.uid = typeof entry.uid === "string" ? entry.uid : p.uid;
      p.n = entry.name || p.n;
      const nextAvatar = isSafeAvatarUrl(entry.avatar) ? entry.avatar : null;
      if (p.avatar !== nextAvatar) { p.avatar = nextAvatar; dirty = true; }
      p.connected = entry.connected !== false;
      if (entry.connected === false) {
        if (entry.sharing && entry.loc) {
          p.gone = false;
          const ep = roomEpoch, key = roomCryptoKey, fromId = entry.id;
          if (key) decryptLocBlob(entry.loc, fromId, key)
            .then(m => { if (ep === roomEpoch && peers.get(fromId) === p) ingestDecrypted(p, m); })
            .catch(() => { });
        } else {
          p.gone = true; p.live = false;
        }
      } else {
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
    const removedUids = new Set();
    for (const [id, oldPeer] of [...peers.entries()]) {
      if (!seen.has(id)) {
        if (oldPeer.uid) removedUids.add(oldPeer.uid);
        peers.delete(id);
      }
    }
    if (removedUids.size) {
      dirty = true;
      const remainingUids = new Set();
      for (const p of peers.values()) if (p.uid) remainingUids.add(p.uid);
      for (const rUid of removedUids) {
        if (!remainingUids.has(rUid)) {
          sentInvites.delete(rUid);
          reqCooldowns.delete(rUid);
          const rt = reqCooldownTimers.get(rUid);
          if (rt) { clearTimeout(rt); reqCooldownTimers.delete(rUid); }
        }
      }
    }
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
      closeCard();
    }
    if (guidedId && !peers.get(guidedId)?.live) {
      guidedId = null;
    }
    syncGuideButton();
    if (roomDest) evaluateArrival();
    else maybeRequestRoute(false);
    syncGuidePill();
    updateWho();
    updateSheetInfo();
    renderSocialChrome();
    if (entered && sharing) ensureWatch();
    if (!$("list").hidden) scheduleRenderList();
  }
  const isTypingIn = el => !!(el && el.contains(document.activeElement) && document.activeElement?.tagName === "INPUT");
  let listTimer = null;
  function scheduleRenderList() {
    if (listTimer || isTypingIn($("list"))) return;
    listTimer = setTimeout(() => { listTimer = null; if (!$("list").hidden && !isTypingIn($("list"))) renderList(); }, 400);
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
    if (p.id === refreshTargetId && updatedAt >= refreshStartedAt) stopRefreshSpin(false);
    dirty = true;
    const history = p.history || (p.history = []);
    if (p.prec === 1) {
      // Fuzzy fixes are snapped to a ~400m grid and must never form a trail;
      // drop any exact trail so it cannot resurrect when precision flips back.
      history.length = 0; p._tk = null; p.vel = null; p.hasVel = false;
      if (!$("list").hidden) scheduleRenderList();
      updateWho();
      if (roomDest) evaluateArrival();
      if (p.id === guidedId) maybeRequestRoute(false);
      return;
    }
    if (wasPrec === 1) { history.length = 0; p._tk = null; } // fresh exact trail
    // Accuracy gate for trail/velocity only (pin above already updated).
    if (acc !== null && acc > TRAIL_MAX_ACC) {
      if (!$("list").hidden) scheduleRenderList();
      updateWho();
      if (roomDest) evaluateArrival();
      if (p.id === guidedId) maybeRequestRoute(false);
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
    if (roomDest) evaluateArrival();
    if (p.id === guidedId) maybeRequestRoute(false);
  }
  function personPos(p) {
    const base = xyFromLL(p.ll);
    return { x: base.x, y: base.y, a: p.heading ?? -Math.PI / 2 };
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
    rzTimer = setTimeout(() => {
      if (innerWidth !== W || innerHeight !== H) { size(); dirty = true; }
      if (destPickerOpen) {
        try { map?.jumpTo({ padding: destPickerPadding() }); } catch (_) { }
        positionDestCrosshair();
        updateDestPickerPoint(true);
      }
    }, 150);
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
  const pillW = new Map();
  function pill(x, y, text) {
    const dk = isDark();
    let w = pillW.get(text);
    if (w === undefined) {
      X.font = '600 12.5px "Space Grotesk",sans-serif';
      w = X.measureText(text).width + 22;
      if (pillW.size > 512) pillW.clear();
      pillW.set(text, w);
    }
    const h = 26;
    X.fillStyle = dk ? "rgba(0,0,0,.28)" : "rgba(17,24,39,.14)"; X.beginPath(); X.roundRect(x - w / 2, y - h / 2 + 2, w, h, h / 2); X.fill();
    X.fillStyle = dk ? "rgba(20,24,31,.94)" : "rgba(255,255,255,.95)"; X.beginPath(); X.roundRect(x - w / 2, y - h / 2, w, h, h / 2); X.fill();
    X.strokeStyle = dk ? "rgba(255,255,255,.12)" : "rgba(17,24,39,.12)"; X.lineWidth = 1; X.stroke();
    X.font = '600 12.5px "Space Grotesk",sans-serif';
    X.fillStyle = dk ? "#f3f4f6" : "#111827";
    X.textAlign = "center"; X.textBaseline = "middle"; X.fillText(text, x, y + 0.5);
  }
  const distTo = p => Math.hypot(p.x - me.x, p.y - me.y);
  const fm = d => d < 1000 ? Math.round(d / 10) * 10 + " m" : (d / 1000).toFixed(1) + " km";
  function agoShort(ts) {
    if (!ts) return "Offline";
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 5) return "Just now";
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    return `${Math.floor(s / 3600)}h ago`;
  }
  function connectorLine(a, b, isGuide = false) {
    const p1 = pr(a.x, a.y), p2 = pr(b.x, b.y);
    if (!isSafeScreenPt(p1) || !isSafeScreenPt(p2)) return;
    X.save();
    X.beginPath();
    X.moveTo(p1[0], p1[1]);
    X.lineTo(p2[0], p2[1]);
    if (isGuide) {
      X.strokeStyle = isDark() ? "rgba(96, 165, 250, 0.75)" : "rgba(59, 130, 246, 0.7)";
      X.lineWidth = 2.5;
      X.setLineDash([7, 7]);
    } else {
      X.strokeStyle = isDark() ? "rgba(243, 244, 246, 0.4)" : "rgba(17, 24, 39, 0.35)";
      X.lineWidth = 2;
      X.setLineDash([6, 6]);
    }
    X.lineCap = "round";
    X.stroke();
    X.restore();
  }
  function isSafeScreenPt(pt) {
    return !!pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) &&
      pt[0] >= -W * 3 && pt[0] <= W * 4 && pt[1] >= -H * 3 && pt[1] <= H * 4;
  }
  function drawRoadRoute(route, fromXY, toXY, toLL) {
    const dk = isDark();
    const pts = route.coords.map(c => {
      const xy = xyFromLL(c);
      return pr(xy.x, xy.y);
    });
    if (pts.length < 2) return;
    const maxJump = Math.max(W, H) * 2.5;
    X.save();
    X.lineCap = "round";
    X.lineJoin = "round";
    // Fine dotted connectors when pin is > 10 m off the snapped road endpoint
    if (lastCoords && route.snappedFrom && roughDistM([lastCoords.longitude, lastCoords.latitude], route.snappedFrom) > 10) {
      const p0 = pr(fromXY.x, fromXY.y);
      const s0xy = xyFromLL(route.snappedFrom);
      const s0 = pr(s0xy.x, s0xy.y);
      if (isSafeScreenPt(p0) && isSafeScreenPt(s0) && Math.hypot(s0[0] - p0[0], s0[1] - p0[1]) <= maxJump) {
        X.beginPath(); X.moveTo(p0[0], p0[1]); X.lineTo(s0[0], s0[1]);
        X.strokeStyle = dk ? "rgba(96, 165, 250, 0.72)" : "rgba(37, 99, 235, 0.65)";
        X.lineWidth = 2; X.setLineDash([2, 4]); X.stroke();
      }
    }
    if (toLL && route.snappedTo && roughDistM(toLL, route.snappedTo) > 10) {
      const s1xy = xyFromLL(route.snappedTo);
      const s1 = pr(s1xy.x, s1xy.y);
      const p1 = pr(toXY.x, toXY.y);
      if (isSafeScreenPt(s1) && isSafeScreenPt(p1) && Math.hypot(p1[0] - s1[0], p1[1] - s1[1]) <= maxJump) {
        X.beginPath(); X.moveTo(s1[0], s1[1]); X.lineTo(p1[0], p1[1]);
        X.strokeStyle = dk ? "rgba(96, 165, 250, 0.72)" : "rgba(37, 99, 235, 0.65)";
        X.lineWidth = 2; X.setLineDash([2, 4]); X.stroke();
      }
    }
    // Road polyline casing + solid accent stroke (break subpaths on behind-camera jumps)
    X.setLineDash([]);
    X.beginPath();
    let prev = null;
    for (let i = 0; i < pts.length; i++) {
      const pt = pts[i];
      if (!isSafeScreenPt(pt)) { prev = null; continue; }
      if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > maxJump) X.moveTo(pt[0], pt[1]);
      else X.lineTo(pt[0], pt[1]);
      prev = pt;
    }
    X.strokeStyle = dk ? "rgba(15, 20, 27, 0.85)" : "rgba(255, 255, 255, 0.85)";
    X.lineWidth = 5.5;
    X.stroke();
    X.strokeStyle = dk ? "#60a5fa" : "#2563eb";
    X.lineWidth = 3.5;
    X.stroke();
    X.restore();
  }
  function destLabelPill(x, y, text, allArrived) {
    const dk = isDark();
    X.font = '600 12.5px "Space Grotesk",sans-serif';
    const dotW = allArrived ? 12 : 0;
    const w = X.measureText(text).width + 22 + dotW;
    const h = 26;
    X.fillStyle = dk ? "rgba(0,0,0,.28)" : "rgba(17,24,39,.14)";
    X.beginPath(); X.roundRect(x - w / 2, y - h / 2 + 2, w, h, h / 2); X.fill();
    X.fillStyle = dk ? "rgba(20,24,31,.94)" : "rgba(255,255,255,.95)";
    X.beginPath(); X.roundRect(x - w / 2, y - h / 2, w, h, h / 2); X.fill();
    X.strokeStyle = allArrived ? "rgba(22,163,74,.38)" : (dk ? "rgba(255,255,255,.12)" : "rgba(17,24,39,.12)");
    X.lineWidth = 1; X.stroke();
    if (allArrived) {
      const dx = x - w / 2 + 11, dy = y + 0.5;
      X.beginPath(); X.arc(dx, dy, 4, 0, Math.PI * 2); X.fillStyle = "#16a34a"; X.fill();
      X.strokeStyle = "#ffffff"; X.lineWidth = 1.4; X.lineCap = "round"; X.lineJoin = "round";
      X.beginPath(); X.moveTo(dx - 1.7, dy); X.lineTo(dx - 0.3, dy + 1.4); X.lineTo(dx + 1.8, dy - 1.3); X.stroke();
    }
    X.font = '600 12.5px "Space Grotesk",sans-serif';
    X.fillStyle = allArrived ? (dk ? "#4ade80" : "#15803d") : (dk ? "#f3f4f6" : "#111827");
    X.textAlign = "center"; X.textBaseline = "middle";
    X.fillText(text, x + dotW / 2, y + 0.5);
  }

  function speechBubble(cx, bottomY, text, animStart = 0) {
    const dk = isDark();
    const maxW = 160;
    const padX = 10, padY = 4, lineH = 15;
    // Quick 150ms scale/fade entrance animation
    const elapsed = calm || !animStart ? 150 : Math.max(0, performance.now() - animStart);
    const t = Math.min(1, elapsed / 150);
    const ease = 1 - (1 - t) * (1 - t);
    const scale = 0.88 + 0.12 * ease;
    if (t < 1) dirty = true;

    X.font = '500 12px "Space Grotesk",sans-serif';
    const words = String(text).split(/\s+/);
    const lines = [];
    let cur = "";
    const usable = maxW - padX * 2;
    for (const w of words) {
      const cand = cur ? `${cur} ${w}` : w;
      if (X.measureText(cand).width <= usable) { cur = cand; }
      else {
        if (cur) lines.push(cur);
        if (lines.length === 2) { cur = ""; break; }
        cur = w;
      }
    }
    if (cur && lines.length < 2) lines.push(cur);
    if (!lines.length) return;
    const lastIdx = lines.length - 1;
    let last = lines[lastIdx];
    while (X.measureText(last).width > usable && last.length > 1) last = last.slice(0, -1);
    if (last !== lines[lastIdx]) lines[lastIdx] = last.replace(/.$/, "…");
    if (lines.length === 2 && words.join(" ").length > lines.join(" ").length + 1 && !lines[1].endsWith("…")) {
      let s = lines[1];
      while (X.measureText(s + "…").width > usable && s.length > 1) s = s.slice(0, -1);
      lines[1] = s + "…";
    }
    const textW = Math.max(...lines.map(l => X.measureText(l).width));
    const bw = Math.min(maxW, Math.max(36, textW + padX * 2));
    const bh = lines.length * lineH + padY * 2;
    const tri = 5;
    const bx = Math.max(8, Math.min(W - bw - 8, cx - bw / 2));
    const by = bottomY - tri - bh;
    const ptrX = Math.max(bx + 10, Math.min(bx + bw - 10, cx));

    // Inverted high-contrast bubble: #111827 on light, #F3F4F6 on dark
    const bg = dk ? "#f3f4f6" : "#111827";
    const fg = dk ? "#111827" : "#ffffff";

    X.save();
    X.globalAlpha = ease;
    X.translate(ptrX, bottomY);
    X.scale(scale, scale);
    X.translate(-ptrX, -bottomY);
    // Subtle shadow
    X.fillStyle = dk ? "rgba(0,0,0,.35)" : "rgba(17,24,39,.18)";
    X.beginPath(); X.roundRect(bx, by + 2, bw, bh, 11); X.fill();
    // Bubble fill
    X.fillStyle = bg;
    X.beginPath(); X.roundRect(bx, by, bw, bh, 11); X.fill();
    // 5px downward pointer triangle
    X.beginPath();
    X.moveTo(ptrX - 5, by + bh - 0.5);
    X.lineTo(ptrX, by + bh + tri);
    X.lineTo(ptrX + 5, by + bh - 0.5);
    X.closePath();
    X.fill();
    // Text
    X.fillStyle = fg;
    X.textAlign = "center"; X.textBaseline = "middle";
    lines.forEach((line, idx) => {
      X.fillText(line, bx + bw / 2, by + padY + lineH * (idx + 0.5) + 0.5);
    });
    X.restore();
  }
  function frame(ms) {
    requestAnimationFrame(frame);
    if (!entered || document.hidden || !map) return;
    if (calm) { if (!dirty) return; }
    else if (ms - lastDraw < 33 && !mapMoving) return; // 30 fps overlay is visually identical, half the CPU
    dirty = false; lastDraw = ms;
    const T = ms / 1000;
    X.clearRect(0, 0, W, H); hits = []; destHit = null;
    const guidedPeer = getGuidedPeer();
    k = 512 * 2 ** map.getZoom() / (40075017 * Math.cos(A[1] * Math.PI / 180)) * Math.sin(map.getPitch() * Math.PI / 180);

    meScreenPos = null;
    const renderMe = meHasFix || previewPrec !== null;
    const meDrawData = renderMe ? (() => {
      const mx = meHasFix ? me.x : 0, my = meHasFix ? me.y : 0;
      const m = pr(mx, my), beat = calm ? .4 : T % 2 / 2;
      const drawPrec = previewPrec !== null ? previewPrec : prec;
      // Draw accuracy halo/ring underneath all pins
      if (drawPrec == 1) {
        let sx = mx + 90, sy = my - 70;
        if (meHasFix && lastCoords) {
          const q = 0.004;
          const slat = Math.round(lastCoords.latitude / q) * q, slng = Math.round(lastCoords.longitude / q) * q;
          const v = xyFromLL([slng, slat]); sx = v.x; sy = v.y;
        }
        const rp = ringPath(sx, sy, 320);
        X.fillStyle = isDark() ? "rgba(59,130,246,.16)" : "rgba(59,130,246,.12)"; X.fill(rp);
        X.strokeStyle = isDark() ? "rgba(96,165,250,.45)" : "rgba(59,130,246,.35)"; X.lineWidth = 1.25; X.stroke(rp);
        pill(...pr(sx, sy - 320), "Fuzzy zone");
      } else if (drawPrec == 0) {
        const rp = ringPath(mx, my, (meHasFix && me.acc) || 24);
        X.fillStyle = isDark() ? "rgba(59, 130, 246, 0.18)" : "rgba(59, 130, 246, 0.12)"; X.fill(rp);
        X.strokeStyle = isDark() ? "rgba(59, 130, 246, 0.32)" : "rgba(59, 130, 246, 0.25)"; X.lineWidth = 1; X.stroke(rp);
        const pr2 = 20 + beat * 70;
        const e = pr(mx + pr2, my), n = pr(mx, my - pr2);
        X.beginPath();
        X.ellipse(m[0], m[1], Math.hypot(e[0] - m[0], e[1] - m[1]), Math.hypot(n[0] - m[0], n[1] - m[1]), Math.atan2(e[1] - m[1], e[0] - m[0]), 0, 6.2832);
        X.strokeStyle = `rgba(59,130,246,${(1 - beat) * (isDark() ? 0.45 : 0.38)})`;
        X.lineWidth = 1.5; X.stroke();
        if (meHasFix && Number.isFinite(me.h)) {
          const a = me.h * Math.PI / 180;
          poly([m, ...[-.35, .35].map(o => pr(mx + Math.sin(a + o) * 150, my - Math.cos(a + o) * 150))], "rgba(59,130,246,0.20)");
        }
      }
      return { m, drawPrec };
    })() : null;

    // Arrival zone ring around the meetup destination (zoomed in only)
    const destXY = roomDest ? xyFromLL([roomDest.lng, roomDest.lat]) : null;
    if (destXY && map.getZoom() >= 15) {
      const dg0 = pr(destXY.x, destXY.y);
      if (isSafeScreenPt(dg0)) {
        const rp = ringPath(destXY.x, destXY.y, ARRIVE_ENTER_M);
        X.save();
        X.fillStyle = "rgba(22, 163, 74, 0.08)";
        X.fill(rp);
        X.strokeStyle = "rgba(22, 163, 74, 0.25)";
        X.lineWidth = 1;
        X.setLineDash([4, 4]);
        X.stroke(rp);
        X.restore();
      }
    }

    // Single shared route line: Guide target takes precedence over room destination.
    if (meHasFix) {
      const rt = getRouteTarget();
      if (rt) {
        if (activeRoute && activeRoute.targetKey === rt.key && rt.roadEligible) {
          drawRoadRoute(activeRoute, me, rt.toXY, rt.toLL);
        } else {
          connectorLine(me, rt.toXY, true);
        }
      } else if (sel?.live) {
        connectorLine(me, personPos(sel), false);
      }
    }

    // Meetup destination waypoint pin + compact label pill
    if (destXY && roomDest) {
      const dg = pr(destXY.x, destXY.y);
      if (isSafeScreenPt(dg)) {
        const dk = isDark();
        const top = [dg[0], dg[1] - 40];
        const stats = destStats();
        const allArrived = stats.total > 0 && stats.arrived === stats.total;
        const stemColor = dk ? "rgba(243,244,246,.55)" : "rgba(17,24,39,.46)";
        X.fillStyle = "rgba(4,8,20,.22)";
        X.beginPath(); X.ellipse(dg[0], dg[1] + 4, 14, 4.5, 0, 0, 6.2832); X.fill();
        circle(...dg, 4.5, stemColor);
        X.fillStyle = stemColor; X.fillRect(dg[0] - 1, top[1], 2, dg[1] - top[1]);
        const pinFill = dk ? "#f3f4f6" : "#111827";
        const pinStroke = dk ? "rgba(17,24,39,.85)" : "rgba(255,255,255,.92)";
        circle(top[0], top[1], 17, pinFill, pinStroke);
        X.save();
        X.strokeStyle = dk ? "#111827" : "#ffffff";
        X.lineWidth = 2.1; X.lineCap = "round"; X.lineJoin = "round";
        const sc = 0.64, ox = top[0] - 12 * sc, oy = top[1] - 12.5 * sc;
        X.beginPath();
        X.moveTo(ox + 5 * sc, oy + 21 * sc);
        X.lineTo(ox + 5 * sc, oy + 4 * sc);
        X.moveTo(ox + 5 * sc, oy + 4 * sc);
        X.lineTo(ox + 16 * sc, oy + 4 * sc);
        X.lineTo(ox + 14 * sc, oy + 8 * sc);
        X.lineTo(ox + 16 * sc, oy + 12 * sc);
        X.lineTo(ox + 5 * sc, oy + 12 * sc);
        X.stroke();
        X.restore();
        destHit = [top[0], top[1]];
        const rawLabel = roomDest.label;
        const label = rawLabel.length > 26 ? rawLabel.slice(0, 25) + "…" : rawLabel;
        const pillText = stats.total > 0 ? `${label} · ${stats.arrived}/${stats.total}` : label;
        destLabelPill(dg[0], dg[1] + 22, pillText, allArrived);
      }
    }

    // Draw unselected friend pins first, then selected/guided pin, then You on top
    const livePeers = [...peers.values()].filter(p => p.live).sort((a, b) => {
      const az = (a === sel || a === guidedPeer) ? 1 : 0;
      const bz = (b === sel || b === guidedPeer) ? 1 : 0;
      return az - bz;
    });
    for (const p of livePeers) {
      const q = personPos(p), g = pr(q.x, q.y);
      const top = [g[0], g[1] - 34 - (calm ? 0 : Math.sin(T * 3 + p.id.charCodeAt(0)) * 2)];

      const stale = Date.now() - p.updatedAt > 90000;
      const pc = stale ? "#8a93a8" : p.color;
      // Neutral stem/base dot tint so it never clashes with blue/custom avatars
      const stemColor = isDark()
        ? (stale ? "rgba(243,244,246,.28)" : "rgba(243,244,246,.55)")
        : (stale ? "rgba(17,24,39,.24)" : "rgba(17,24,39,.46)");
      if (p.prec === 1) {
        const rp = ringPath(q.x, q.y, 400);
        X.fillStyle = "rgba(111,211,255,.14)"; X.fill(rp);
        X.strokeStyle = "rgba(111,211,255,.6)"; X.lineWidth = 1.5; X.stroke(rp);
      } else {
        const hist = p.history || [];
        const tkey = `${viewVer}|${anchorVer}|${hist.length}|${hist.length ? hist[hist.length - 1].t : 0}|${p.prec}|${p.ll ? Math.round(p.ll[0] * 1e5) + "," + Math.round(p.ll[1] * 1e5) : ""}`;
        if (p._tk !== tkey) {
          p._tk = tkey;
          const segs = buildTrailSegments(hist, p.ll ? { lng: p.ll[0], lat: p.ll[1], t: p.updatedAt, acc: p.acc } : null, xyFromLL);
          p._tp = trailPaths(segs);
        }
        X.lineCap = "round"; X.lineJoin = "round";
        if (!isDark() && p._tp.length) {
          X.strokeStyle = "rgba(17,24,39,.32)";
          p._tp.forEach((path, b) => { X.globalAlpha = 1; X.lineWidth = TRAIL_WIDTHS[b] + 1.5; X.stroke(path); });
        }
        X.strokeStyle = pc;
        const dim = stale ? .55 : 1;
        p._tp.forEach((path, b) => { X.globalAlpha = TRAIL_ALPHAS[b] * dim; X.lineWidth = TRAIL_WIDTHS[b]; X.stroke(path); });
        X.globalAlpha = 1;
      }

      const shortLabel = firstName(p.dn || p.n) + (meHasFix ? " · " + fm(distTo(q)) : "");
      if (g[0] < 20 || g[0] > W - 20 || g[1] < 90 || g[1] > H - 210) {
        const x = Math.max(52, Math.min(W - 52, g[0])), y = Math.max(110, Math.min(H - 230, g[1]));
        const x2 = y < 290 ? Math.min(x, W - 125) : x;
        pill(x2, y, shortLabel);
        hits.push([x2, y, p]); continue;
      }
      X.fillStyle = "rgba(4,8,20,.22)";
      X.beginPath(); X.ellipse(g[0], g[1] + 4, 15, 5, 0, 0, 6.2832); X.fill();
      circle(...g, 4.5, stemColor);
      X.fillStyle = stemColor; X.fillRect(g[0] - 1, top[1], 2, g[1] - top[1]);
      const h = pr(q.x + Math.cos(q.a) * 60, q.y + Math.sin(q.a) * 60), a = Math.atan2(h[1] - g[1], h[0] - g[0]);
      poly([0, 2.4, -2.4].map((o, i) => [top[0] + Math.cos(a + o) * (i ? 17 : 28), top[1] + Math.sin(a + o) * (i ? 17 : 28)]), stemColor);
      const avatarStroke = isDark() ? "rgba(255,255,255,.85)" : "rgba(17,24,39,.85)";
      circle(...top, 17, pc, null);
      const aImg = getAvatarImage(p.avatar);
      if (aImg) {
        X.save();
        X.beginPath(); X.arc(top[0], top[1], 16, 0, Math.PI * 2); X.clip();
        const side = Math.min(aImg.naturalWidth, aImg.naturalHeight);
        const sx = (aImg.naturalWidth - side) / 2, sy = (aImg.naturalHeight - side) / 2;
        X.drawImage(aImg, sx, sy, side, side, top[0] - 16, top[1] - 16, 32, 32);
        X.restore();
        circle(...top, 17, null, avatarStroke);
      } else {
        circle(...top, 17, null, avatarStroke);
        X.fillStyle = "#111"; X.font = '700 15px "Space Grotesk",sans-serif'; X.textAlign = "center"; X.textBaseline = "middle";
        X.fillText((p.dn || p.n)[0] || "?", top[0], top[1] + 1);
      }
      if (guidedPeer && p.id === guidedPeer.id) {
        const ph = calm ? 0.35 : (T % 1.8) / 1.8;
        X.save();
        X.globalAlpha = (1 - ph) * 0.7;
        X.beginPath(); X.arc(top[0], top[1], 21 + ph * 16, 0, Math.PI * 2);
        X.strokeStyle = isDark() ? "#60a5fa" : "#3b82f6"; X.lineWidth = 2.5; X.stroke();
        X.restore();
      }
      if (sel === p) circle(...top, 21, null, avatarStroke);
      // Consistent vertical layout: status bubble ABOVE avatar, name + distance BELOW pin base
      const pNote = activeNoteOf(p.note, p.noteExp);
      if (pNote) speechBubble(top[0], top[1] - (sel === p ? 26 : 22), pNote, p.noteAt || 0);
      pill(g[0], g[1] + 22, shortLabel);
      hits.push([...top, p]);
    }

    // Draw "You" dot, pill, and note bubble ABOVE unselected friends so it stays legible when overlapping
    if (meDrawData) {
      const { m, drawPrec } = meDrawData;
      circle(...m, 9, drawPrec === 2 ? "#9ca3af" : "#3b82f6", "#ffffff");
      pill(m[0], m[1] + 24, drawPrec == 2 ? "Paused" : drawPrec == 1 ? "Fuzzy" : "You");
      meScreenPos = m;
      const mn = activeNoteOf(myNote, myNoteExp);
      if (mn && entered) speechBubble(m[0], m[1] - 14, mn, myNoteAt);
    }

    syncGuidePill();

    if (sel?.live) {
      const sp = personPos(sel);
      const dn = sel.dn || sel.n;
      if (elName.textContent !== dn) elName.textContent = dn;
      renderAvatarEl($("cardAvatar"), sel.avatar, dn, sel.color);
      $("cardRefresh").hidden = !(sel.live && sel.uid && window.DriftRelay?.isEnabled?.());
      const stateLabel = sel.prec === 1 ? "Approximate" : (sel.connected !== false && sel.live ? "Live" : agoShort(sel.updatedAt));
      const baseTxt = !meHasFix ? stateLabel : `${fm(distTo(sp))} away · ${stateLabel}`;
      const txt = refreshHintText ? `${baseTxt} · ${refreshHintText}` : baseTxt;
      if (elStats._txt !== txt) { elStats._txt = txt; elStats.textContent = txt; }
      if (sel.ll) {
        const href = `https://www.google.com/maps/search/?api=1&query=${sel.ll[1]},${sel.ll[0]}`;
        if (elDirs.href !== href) elDirs.href = href;
      }
      const pNote = activeNoteOf(sel.note, sel.noteExp);
      const cn = $("cardNote"), ct = $("cardNoteText");
      if (pNote) {
        cn.hidden = false;
        const quoted = `\u201C${pNote}\u201D`;
        if (ct.textContent !== quoted) ct.textContent = quoted;
      } else { cn.hidden = true; }
    }
  }

  // ----- map themes -----
  function style(dark = resolvedDark()) {
    const C = TH[dark ? "dark" : "light"];
    const l = (id, type, layer, paint, x = {}) => ({ id, type, source: "o", "source-layer": layer, paint, ...x });
    const h = ["coalesce", ["get", "render_height"], 6];
    const label = { "text-color": C.label, "text-halo-color": C.halo, "text-halo-width": 1.5 };
    const text = { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] };
    return {
      version: 8, glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
      sources: { o: { type: "vector", url: TILE_JSON_URL } },
      sky: {
        "sky-color": C.sky,
        "horizon-color": C.horizon,
        "fog-color": C.fog,
        "sky-horizon-blend": 0.5,
        "horizon-fog-blend": 0.8,
        "fog-ground-blend": 0.65
      },
      light: {
        anchor: "viewport",
        position: [1.5, 210, 35],
        color: C.lightColor,
        intensity: C.lightIntensity
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": C.land } },
        l("green", "fill", "landcover", { "fill-color": C.park }, { filter: ["match", ["get", "class"], ["grass", "wood"], true, false] }),
        l("park", "fill", "park", { "fill-color": C.park }),
        l("water", "fill", "water", { "fill-color": C.water }),
        l("road-minor", "line", "transportation", { "line-color": C.roadMinor, "line-width": ["interpolate", ["exponential", 1.6], ["zoom"], 11, .5, 18, ["match", ["get", "class"], ["path", "track"], 4, 14]] }, { filter: ["all", ["==", ["geometry-type"], "LineString"], ["!", ["match", ["get", "class"], ["motorway", "trunk", "primary", "secondary"], true, false]]], layout: { "line-cap": "round", "line-join": "round" } }),
        l("road-major", "line", "transportation", { "line-color": C.roadMajor, "line-width": ["interpolate", ["exponential", 1.6], ["zoom"], 11, .8, 18, ["match", ["get", "class"], ["motorway", "trunk", "primary"], 30, 22]] }, { filter: ["all", ["==", ["geometry-type"], "LineString"], ["match", ["get", "class"], ["motorway", "trunk", "primary", "secondary"], true, false]], layout: { "line-cap": "round", "line-join": "round" } }),
        l("bld-shadow", "fill", "building", { "fill-color": C.shadow, "fill-opacity": C.shadowOpacity, "fill-translate": [3, 3], "fill-translate-anchor": "viewport" }),
        l("bld", "fill-extrusion", "building", { "fill-extrusion-color": ["interpolate", ["linear"], h, 0, C.s1, 25, C.mid, 80, C.top], "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"], 14.5, 0, 15.5, h], "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0], "fill-extrusion-opacity": 1, "fill-extrusion-vertical-gradient": true }, { minzoom: 14.5 }),
        l("street", "symbol", "transportation_name", label, { minzoom: 14, layout: { ...text, "text-size": 13, "symbol-placement": "line" } }),
        l("place", "symbol", "place", label, { layout: { ...text, "text-size": 14 } }),
        l("park-label", "symbol", "park", label, { minzoom: 13, layout: { ...text, "text-size": 12 } }),
        l("water-label", "symbol", "water_name", label, { minzoom: 12, layout: { ...text, "text-size": 12 } }),
        l("waterway-label", "symbol", "waterway", label, { minzoom: 14, layout: { ...text, "text-size": 11, "symbol-placement": "line" } }),
        l("poi", "symbol", "poi", label, { minzoom: 15, layout: { ...text, "text-size": 11, "text-max-width": 8, "text-optional": true, "symbol-sort-key": ["get", "rank"] } }),
        l("housenumber", "symbol", "housenumber", { "text-color": dark ? "#64748b" : "#6e7488", "text-halo-color": C.halo, "text-halo-width": 1 }, { minzoom: 18, layout: { "text-field": ["get", "housenumber"], "text-font": ["Noto Sans Regular"], "text-size": 10, "text-optional": true } })
      ]
    };
  }
  let map = null;
  if (window.maplibregl) {
    const initDark = resolvedDark();
    document.documentElement.dataset.theme = initDark ? "dark" : "light";
    map = new maplibregl.Map({
      container: "map", style: style(initDark), center: A, zoom: 11, pitch: 45, maxPitch: 72, attributionControl: false,
      pixelRatio: Math.min(devicePixelRatio || 1, 2), fadeDuration: 0, refreshExpiredTiles: false, maxTileCacheZoomLevels: 5
    });
    const isDevHost = location.hostname === "localhost" || location.hostname === "127.0.0.1";
    let initialStyleLoaded = false, styleRetried = false;
    map.once("style.load", () => { initialStyleLoaded = true; });
    map.on("error", e => {
      const msg = e?.error?.message || "";
      if (e?.error?.name === "AbortError" || /abort/i.test(msg)) return;
      if (isDevHost) console.warn("MapLibre error:", e?.error || e);
      if (!initialStyleLoaded && !styleRetried) {
        styleRetried = true;
        setTimeout(() => {
          if (!initialStyleLoaded && map) {
            const seq = ++styleSeq;
            map.setStyle(style(resolvedDark()));
            map.once("style.load", () => {
              if (seq !== styleSeq) return;
              initialStyleLoaded = true;
              map.resize();
              dirty = true;
            });
          }
        }, 400);
      }
    });
    const mapCanvas = map.getCanvas();
    if (mapCanvas) {
      mapCanvas.addEventListener("webglcontextlost", e => { e.preventDefault(); });
      mapCanvas.addEventListener("webglcontextrestored", () => { map.resize(); dirty = true; });
    }
    const attrib = new maplibregl.AttributionControl({ compact: true });
    map.addControl(attrib, "bottom-left");
    // MapLibre v4 renders <details open> and/or .maplibregl-compact-show on desktop.
    const collapseAttrib = () => {
      const el = document.querySelector(".maplibregl-ctrl-attrib");
      if (!el) return;
      el.classList.remove("maplibregl-compact-show");
      if (el.tagName === "DETAILS" || el.hasAttribute("open")) el.removeAttribute("open");
    };
    collapseAttrib();
    setTimeout(collapseAttrib, 0);
    requestAnimationFrame(collapseAttrib);
    map.on("load", () => { collapseAttrib(); map.resize(); dirty = true; });
    map.on("resize", collapseAttrib);
    let bldVis = null;
    const syncNorth = () => {
      const b = map.getBearing();
      const rotated = Math.abs(((b % 360) + 540) % 360 - 180) >= 2;
      $("north").hidden = !rotated;
    };
    map.on("rotate", syncNorth);
    map.on("pitch", () => {
      const is3d = map.getPitch() > 5;
      $("tilt").setAttribute("aria-pressed", String(is3d));
      $("tilt").setAttribute("aria-label", is3d ? "Switch to 2D" : "Switch to 3D");
      const vis = map.getPitch() > 8;
      if (vis !== bldVis) { bldVis = vis; for (const id of ["bld", "bld-shadow"]) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", vis ? "visible" : "none"); }
    });
    map.on("move", () => { viewVer++; dirty = true; });
    map.on("movestart", () => {
      mapMoving = true;
      if (destPickerOpen) $("destCrosshair").classList.add("is-moving");
    });
    map.on("moveend", () => {
      mapMoving = false; syncNorth(); dirty = true;
      if (destPickerOpen) {
        $("destCrosshair").classList.remove("is-moving");
        destSearchFlyTarget = null;
        positionDestCrosshair();
        updateDestPickerPoint(true);
      }
    });
    map.on("idle", () => {
      if (!destPickerOpen) return;
      destSearchFlyTarget = null;
      if (!destLabelTouched) updateDestPickerPoint(true);
    });
    map.on("click", e => {
      if (Date.now() < suppressMapClickUntil) return;
      if (destPickerOpen) return;
      if (roomDest && destHit && Math.hypot(destHit[0] - e.point.x, destHit[1] - e.point.y) < 36) {
        openDestCard({ frame: false });
        navigator.vibrate?.(8);
        return;
      }
      const hit = hits.find(h => Math.hypot(h[0] - e.point.x, h[1] - e.point.y) < 34);
      if (hit) { pick(hit[2]); navigator.vibrate?.(8); }
      else if (entered && meScreenPos && Math.hypot(meScreenPos[0] - e.point.x, meScreenPos[1] - e.point.y) < 28) {
        openNotePopover(); navigator.vibrate?.(8);
      } else if (!$("noteComposer").hidden) {
        closeNotePopover();
      } else if (!$("destCard").hidden) {
        closeDestCard();
      } else if (sel) { sel = null; $("card").hidden = true; elDirs.hidden = true; syncDock(); syncGuidePill(); dirty = true; }
    });
    // Long-press empty map for 550ms to drop a meetup pin under the crosshair.
    const lpPoint = (e, i = 0) => {
      const p = e.points && e.points[i];
      if (p) return [p.x ?? p[0], p.y ?? p[1]];
      return e.point ? [e.point.x, e.point.y] : null;
    };
    map.on("mousedown", e => {
      if (e.originalEvent && e.originalEvent.button !== 0) return;
      if (e.originalEvent?.target?.closest?.("button, a, input")) return;
      startLongPress([e.point.x, e.point.y], e.lngLat);
    });
    map.on("mousemove", e => { moveLongPress([e.point.x, e.point.y]); });
    map.on("mouseup", cancelLongPress);
    map.on("touchstart", e => {
      if (e.points && e.points.length > 1) { cancelLongPress(); return; }
      const pt = lpPoint(e);
      const lngLat = (e.lngLats && e.lngLats[0]) || e.lngLat;
      if (pt && lngLat) startLongPress(pt, lngLat);
    });
    map.on("touchmove", e => {
      if (e.points && e.points.length > 1) { cancelLongPress(); return; }
      moveLongPress(lpPoint(e));
    });
    map.on("touchend", cancelLongPress);
    map.on("touchcancel", cancelLongPress);
    map.on("dragstart", cancelLongPress);
    map.on("contextmenu", e => { if (longPressStart || destPickerOpen) e.preventDefault?.(); });
    window.addEventListener("blur", cancelLongPress);
    window.addEventListener("mouseup", cancelLongPress);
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
    if (roomDest) evaluateArrival();
    maybeRequestRoute(false);
    if (firstFix && entered) flyToMe();
  }
  function sendLoc(coords, force = false) {
    if (!sharing || prec === 2) return;
    // Consent gate: don't emit the first fix until we've seen who's in the room.
    if (!gotFirstPeers) { pendingShareSend = true; return; }
    // Don't publish when alone in the room (except explicit forced sends after a peer joins).
    if (!force && peers.size === 0) return;
    let { latitude: lat, longitude: lng } = coords;
    const rawLng = lng, rawLat = lat;
    if (prec === 1) { const q = 0.004; lat = Math.round(lat / q) * q; lng = Math.round(lng / q) * q; }
    const now = Date.now();
    const acc = Number.isFinite(coords.accuracy) ? coords.accuracy : 20;
    if (!force && lastSent) {
      const disp = roughDistM([lastSent.lng, lastSent.lat], [rawLng, rawLat]);
      const dt = now - lastSent.t;
      if (prec === 1) {
        if (disp <= 100) return;
      } else {
        const cleanerLock = lastSent.acc > 25 && acc < lastSent.acc * 0.65 && acc <= 35;
        const moveThresh = Math.max(15, Math.min(acc * 0.8, 35));
        if (!cleanerLock && (dt < 4000 || disp <= moveThresh)) return;
      }
    }
    lastSent = { lng: rawLng, lat: rawLat, t: now, acc };
    // Encrypt first — plaintext coordinates never leave this device. The
    // throttle baseline above moves synchronously; encryption is queued so
    // rapid fixes can't overtake each other on the wire.
    const payload = {
      lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, prec,
      acc: Number.isFinite(coords.accuracy) ? Math.round(coords.accuracy) : null, ts: now
    };
    const activeN = activeNoteOf(myNote, myNoteExp);
    if (activeN) { payload.note = activeN; payload.noteExp = myNoteExp; }
    const ep = roomEpoch, key = roomCryptoKey;
    locEncryptChain = locEncryptChain.then(async () => {
      if (ep !== roomEpoch || !key || !sharing) return; // room left / sharing stopped mid-queue
      try { sendWS({ type: "loc", d: await encryptLocBlob(payload, clientId, key) }); }
      catch (_) { showToast("Could not encrypt your location — sharing is paused.", true); }
    });
  }
  function sendNow() {
    if (lastCoords) sendLoc(lastCoords, true);
    else navigator.geolocation?.getCurrentPosition(p => { updateMe(p.coords); sendLoc(p.coords, true); }, () => { }, { enableHighAccuracy: prec === 0, maximumAge: 0, timeout: 15000 });
  }
  function clearAdaptiveTimers() {
    clearTimeout(stayTimer); stayTimer = null;
    clearInterval(stationaryTimer); stationaryTimer = null;
  }
  function clearGpsWatch() {
    if (wid !== null && navigator.geolocation) navigator.geolocation.clearWatch(wid);
    wid = null;
  }
  function stopWatch() {
    clearGpsWatch();
    clearAdaptiveTimers();
    trackState = "IDLE";
  }
  function scheduleStaySleep() {
    clearTimeout(stayTimer);
    stayTimer = null;
    if (!stayAnchor || trackState !== "ACTIVE" || prec !== 0 || !sharing || peers.size === 0) return;
    const rem = Math.max(0, 60000 - (Date.now() - stayAnchor.since));
    stayTimer = setTimeout(() => {
      stayTimer = null;
      if (trackState === "ACTIVE" && sharing && prec === 0 && peers.size > 0 && document.visibilityState === "visible") {
        enterStationary();
      }
    }, rem);
  }
  function enterStationary() {
    clearGpsWatch();
    clearTimeout(stayTimer); stayTimer = null;
    trackState = "STATIONARY";
    clearInterval(stationaryTimer);
    stationaryTimer = setInterval(() => {
      if (!sharing || prec !== 0 || peers.size === 0 || document.visibilityState === "hidden") {
        stopWatch();
        return;
      }
      navigator.geolocation?.getCurrentPosition(
        p => {
          if (!stayAnchor) { stayAnchor = { lng: p.coords.longitude, lat: p.coords.latitude, since: Date.now() }; return; }
          const moved = roughDistM([stayAnchor.lng, stayAnchor.lat], [p.coords.longitude, p.coords.latitude]);
          if (moved > 45) {
            updateMe(p.coords);
            enterActive(p.coords);
            sendLoc(p.coords, true);
          }
        },
        () => { },
        { enableHighAccuracy: false, maximumAge: 30000, timeout: 8000 }
      );
    }, 60000);
  }
  function handleWatchFix(coords) {
    const now = Date.now();
    const acc = Number.isFinite(coords.accuracy) ? coords.accuracy : 999;
    // Spike filter: ignore wild low-accuracy jumps when we recently had a crisp lock.
    if (acc > 65 && lastGoodAcc < 25 && now - lastGoodAccAt < 60000) return;
    if (acc < 25) { lastGoodAcc = acc; lastGoodAccAt = now; }
    updateMe(coords);
    sendLoc(coords);
    if (prec === 0 && sharing && peers.size > 0) {
      if (!stayAnchor || roughDistM([stayAnchor.lng, stayAnchor.lat], [coords.longitude, coords.latitude]) > 30) {
        stayAnchor = { lng: coords.longitude, lat: coords.latitude, since: now };
        scheduleStaySleep();
      }
    }
  }
  function startGpsWatch(highAcc) {
    if (!navigator.geolocation || wid !== null || document.visibilityState === "hidden") return;
    wid = navigator.geolocation.watchPosition(
      p => handleWatchFix(p.coords),
      err => {
        const now = Date.now();
        if (now - lastGeoErrorToast > 10000) {
          lastGeoErrorToast = now;
          showToast(err.code === 1 ? "Location is blocked. Allow it in your browser's site settings." : "No location fix yet — check that location is on.", true);
        }
      },
      highAcc
        ? { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
        : { enableHighAccuracy: false, maximumAge: 30000, timeout: 15000 }
    );
  }
  function enterActive(seedCoords = null) {
    clearInterval(stationaryTimer); stationaryTimer = null;
    clearGpsWatch();
    trackState = "ACTIVE";
    const c = seedCoords || lastCoords;
    stayAnchor = c ? { lng: c.longitude, lat: c.latitude, since: Date.now() } : null;
    startGpsWatch(prec === 0);
    if (prec === 0) scheduleStaySleep();
  }
  function ensureWatch() {
    if (!navigator.geolocation || document.visibilityState === "hidden") return;
    // Zero-waste guard: alone in room (no other members) -> single initial fix only, no watch.
    if (peers.size === 0) {
      stopWatch();
      if (!meHasFix) {
        navigator.geolocation.getCurrentPosition(p => updateMe(p.coords), () => { }, { enableHighAccuracy: false, maximumAge: 30000, timeout: 10000 });
      }
      return;
    }
    // View-only (not sharing): low-power single fix instead of continuous GPS.
    if (!sharing || prec === 2) {
      stopWatch();
      if (!meHasFix) {
        navigator.geolocation.getCurrentPosition(p => updateMe(p.coords), () => { }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 10000 });
      }
      return;
    }
    // Fuzzy mode: low-power watchPosition only (never enableHighAccuracy: true).
    if (prec === 1) {
      clearAdaptiveTimers();
      if (trackState !== "ACTIVE" || wid === null) {
        clearGpsWatch();
        trackState = "ACTIVE";
        startGpsWatch(false);
      }
      return;
    }
    // Exact mode with peers present: resume ACTIVE if IDLE; leave STATIONARY asleep.
    if (trackState === "STATIONARY") return;
    if (trackState !== "ACTIVE" || wid === null) {
      enterActive();
    }
  }
  function handleIncomingRefreshPing() {
    window.DriftRelay?.clearRefreshPing?.();
    if (!sharing || prec === 2 || !navigator.geolocation) return;
    const now = Date.now();
    if (now - lastPingRespAt < 10000) return;
    lastPingRespAt = now;
    navigator.geolocation.getCurrentPosition(
      p => {
        updateMe(p.coords);
        sendLoc(p.coords, true);
        // Stay asleep if still within the 30 m stayAnchor; only wake if user left the zone.
        if (trackState === "STATIONARY" && stayAnchor && roughDistM([stayAnchor.lng, stayAnchor.lat], [p.coords.longitude, p.coords.latitude]) > 45) {
          enterActive(p.coords);
        }
      },
      () => { },
      { enableHighAccuracy: prec === 0, maximumAge: 0, timeout: 6000 }
    );
  }
  function stopRefreshSpin(timedOut = false) {
    clearTimeout(refreshSpinTimer); refreshSpinTimer = null;
    refreshTargetId = null;
    $("cardRefresh").classList.remove("is-spinning");
    if (timedOut) {
      clearTimeout(refreshHintTimer);
      refreshHintText = "Screen may be off";
      dirty = true;
      refreshHintTimer = setTimeout(() => {
        refreshHintText = "";
        dirty = true;
      }, 3000);
    } else if (refreshHintText) {
      clearTimeout(refreshHintTimer); refreshHintTimer = null;
      refreshHintText = "";
    }
    dirty = true;
  }
  async function sendPeerRefreshPing(p, silent = false) {
    if (!p?.live || !p.uid || !window.DriftRelay?.sendRefreshPing) return;
    const now = Date.now();
    if ((refreshCooldowns.get(p.id) || 0) > now) return;
    refreshCooldowns.set(p.id, now + 10000);
    refreshTargetId = p.id;
    refreshStartedAt = now;
    if (!silent) {
      clearTimeout(refreshHintTimer); refreshHintTimer = null;
      refreshHintText = "";
      $("cardRefresh").classList.add("is-spinning");
    }
    clearTimeout(refreshSpinTimer);
    refreshSpinTimer = setTimeout(() => {
      if (refreshTargetId === p.id) stopRefreshSpin(!silent);
    }, 5000);
    const ok = await window.DriftRelay.sendRefreshPing(p.uid);
    if (!ok && refreshTargetId === p.id) stopRefreshSpin(false);
  }
  function closeCard() {
    sel = null;
    clearInterval(cardAgeTimer); cardAgeTimer = null;
    stopRefreshSpin(false);
    $("card").hidden = true;
    elDirs.hidden = true;
    $("cardRefresh").hidden = true;
    syncDock();
    syncGuidePill();
    dirty = true;
  }

  function fmtLeft(sec) {
    return (sec >= 3600 ? Math.floor(sec / 3600) + ":" + String(Math.floor(sec / 60) % 60).padStart(2, "0") : Math.floor(sec / 60)) + ":" + String(sec % 60).padStart(2, "0");
  }
  function syncDock() {
    const noteOpen = !$("noteComposer").hidden;
    const cardOpen = !noteOpen && !$("card").hidden;
    const destOpen = !$("destCard").hidden;
    const pickerOpen = !$("destPicker").hidden;
    $("dockLiveRow").hidden = noteOpen || cardOpen || !sharing;
    $("shareOffBtn").hidden = noteOpen || cardOpen || sharing;
    $("dock").classList.toggle("has-card", cardOpen);
    $("dock").classList.toggle("note-open", noteOpen);
    $("dock").hidden = !entered || destOpen || pickerOpen;
  }
  function fmtLeftShort(sec) {
    if (sec < 60) return "<1m left";
    const h = Math.floor(sec / 3600);
    const m = Math.ceil((sec % 3600) / 60);
    return h ? (m === 60 ? `${h + 1}h left` : m ? `${h}h ${m}m left` : `${h}h left`) : `${m}m left`;
  }
  function clock() {
    syncDock();
    const pill = $("livePill");
    const durLeft = $("durLeft");
    if (sharing && shareDeadline && shareDeadline !== Infinity) {
      left = Math.max(0, Math.ceil((shareDeadline - Date.now()) / 1000));
      pill.setAttribute("aria-label", `Live sharing, ${fmtLeft(left)} left. Tap for options.`);
      durLeft.hidden = false;
      const txt = fmtLeftShort(left);
      if (durLeft.textContent !== txt) durLeft.textContent = txt;
    } else {
      durLeft.hidden = true;
      if (sharing) pill.setAttribute("aria-label", "Live sharing. Tap for options.");
    }
  }
  function syncSeg() {
    const activeIdx = prec === 1 ? 1 : 0;
    [...$("seg").children].forEach((o, i) => o.setAttribute("aria-pressed", String(i === activeIdx)));
    syncDock();
  }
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
    clock(); ensureWatch(); sendNow(); lockWake(); updateSheetInfo(); updateWho();
    if (roomDest) evaluateArrival();
    showToast(shareDeadline === Infinity ? "Sharing your location (no limit)" : "Sharing your location");
  }
  function stopSharing(showMsg = true) {
    const was = sharing || !!shareDeadline;
    sharing = false; shareDeadline = 0; left = 0; prec = 2;
    myNote = ""; myNoteExp = 0; syncNoteUI();
    stopWatch();
    const inviteCleanup = window.DriftSocial?.cleanupSentInvites?.();
    syncSeg(); clock(); releaseWake();
    sendWS({ type: "hide" });
    updateSheetInfo(); updateWho();
    if (roomDest) evaluateArrival();
    if (showMsg && was) showToast("Location sharing stopped.");
    return inviteCleanup;
  }
  function tickClock() {
    if (myNote && myNoteExp && Date.now() >= myNoteExp) {
      myNote = ""; myNoteExp = 0; syncNoteUI(); dirty = true;
      if (sharing) sendNow();
    }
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
    const who = $("who"), pbtn = $("profileBtn");
    if (!entered) { who.hidden = true; pbtn.hidden = true; document.title = "Drift"; return; }
    who.hidden = false;
    pbtn.hidden = false;
    if ($("whoName").textContent !== roomCode) $("whoName").textContent = roomCode || "drift";
    let peerLive = 0;
    for (const p of peers.values()) if (p.live) peerLive++;
    const totalLive = peerLive + (sharing ? 1 : 0);
    const countText = !wsOpen
      ? "Reconnecting…"
      : totalLive > 0
      ? `${totalLive} live`
      : peers.size === 0 ? "Only you" : "0 live";
    if ($("whoCount").textContent !== countText) $("whoCount").textContent = countText;
    document.title = `Drift (${totalLive} live)`;
  }
  function updateSheetInfo() {
    if (!entered) return;
    $("startBtn").hidden = sharing;
    $("end").hidden = !sharing;
    syncDock();
  }
  function enterApp() {
    entered = true;
    $("ask").hidden = true; $("dock").hidden = false;
    updateWho(); updateSheetInfo(); syncDock();
    if (meHasFix) flyToMe();
  }
  async function joinRoom(share, opts = {}) {
    if (authConfigured && !authUser) { $("why").textContent = "Sign in with Google first."; return false; }
    myName = (authUser ? myName : $("yourName").value.trim()) || $("yourName").value.trim();
    const parsed = opts.invite ? { code: opts.invite.code, secret: opts.invite.secret } : parseInvite($("roomCode").value);
    roomCode = parsed.code;
    if (!myName) { $("why").textContent = "Add your name first."; (authUser ? $("accountBar") : $("yourName")).focus(); return false; }
    if (!roomCode) { $("why").textContent = "Paste the full invite link to decrypt locations."; $("roomCode").focus(); return false; }
    let secret = parsed.secret
      || (roomSecretB64 && roomSecretCode === roomCode ? roomSecretB64 : "");
    if (!secret) {
      const storedSecret = sessionStorage.getItem("drift:roomkey") || "";
      if ((sessionStorage.getItem("drift:room") || "") === roomCode && secretIsValid(storedSecret)) secret = storedSecret;
    }
    if (!secret && (share || opts.created)) secret = genRoomSecretB64();
    if (!secret) { $("why").textContent = "Paste the full invite link to decrypt locations."; $("roomCode").focus(); return false; }
    if (!crypto.subtle) { $("why").textContent = "Encryption needs a secure (https or localhost) page — your location was not shared."; return false; }
    let key;
    try { key = await deriveRoomKey(secret, roomCode); }
    catch (_) { $("why").textContent = "Couldn't set up encryption on this device — your location was not shared."; return false; }
    pendingInvite = null;
    roomSecretB64 = secret; roomSecretCode = roomCode; roomCryptoKey = key; roomEpoch++;
    resetDestLifecycle();
    localStorage.setItem("drift:name", myName);
    sessionStorage.setItem("drift:room", roomCode);
    sessionStorage.setItem("drift:roomkey", secret);
    $("roomCode").value = "";
    try { history.replaceState(null, "", `#room=${roomCode}&k=${secret}`); } catch (_) { }
    connectWS();
    enterApp();
    syncInviteLandingUI();
    if (share) {
      if (prec === 2) prec = 0;
      syncSeg();
      startSharing();
    } else {
      prec = 2; syncSeg(); clock();
      showToast(opts.created ? `Created room ${roomCode}` : `Joined room ${roomCode} (view only)`);
    }
    ensureWatch();
    return true;
  }

  function syncJoinBtn() {
    $("demo").disabled = !$("roomCode").value.trim();
    if (!$("roomCode").value.trim()) $("why").textContent = "";
  }
  $("roomCode").addEventListener("input", syncJoinBtn);
  syncJoinBtn();
  $("acceptInviteLandingBtn").onclick = async () => {
    if (!pendingInvite) return;
    const inv = pendingInvite;
    await joinRoom(false, { invite: inv });
  };
  $("cancelInviteLandingBtn").onclick = () => {
    pendingInvite = null;
    roomCode = ""; roomSecretB64 = ""; roomSecretCode = "";
    try { history.replaceState(null, "", location.pathname); } catch (_) { }
    syncInviteLandingUI();
  };
  $("newRoomPrimary").onclick = async () => {
    if (authConfigured && !authUser) return;
    const nm = (authUser ? myName : $("yourName").value.trim()) || $("yourName").value.trim();
    if (!nm) { $("why").textContent = "Add your name first."; (authUser ? $("accountBar") : $("yourName")).focus(); return; }
    $("why").textContent = "";
    const code = genRoomCode();
    const secret = genRoomSecretB64();
    await joinRoom(false, { invite: { code, secret }, created: true });
  };
  $("demo").onclick = () => joinRoom(false);

  // ----- people list + selection -----
  // ----- social UI helpers (restrained, progressive disclosure) -----
  const ICON_USER_PLUS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/></svg>';
  const ICON_CLOCK = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>';
  const ICON_COPY = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const ICON_SHARE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>';
  let listTab = "room"; // "room" | "friends"
  let activeInvite = null, inviteTimer = null, switchConfirmId = null;
  let activeLocReq = null, locReqTimer = null;
  let handoffInfo = null; // { name, mode: "offline" | "no_key" }
  const sentInvites = new Set(); // uids invited during current room session
  const reqCooldowns = new Map(); // uid -> expiresAtMs (60s cooldown)
  const reqCooldownTimers = new Map(); // uid -> timeoutId
  let addCodeBusy = false;

  function syncNotePresets(val) {
    const trimmed = String(val || "").trim();
    for (const b of $("notePresets").children) {
      b.setAttribute("aria-pressed", String(b.dataset.note === trimmed));
    }
  }
  function syncNoteCounter() {
    const len = $("noteInput").value.length;
    $("noteCounter").textContent = `${len}/${NOTE_MAX}`;
    syncNoteSave();
  }
  function syncNoteSave() {
    const trimmed = $("noteInput").value.trim().slice(0, NOTE_MAX);
    const active = activeNoteOf(myNote, myNoteExp);
    $("noteSave").disabled = !trimmed || trimmed === active;
  }
  function syncNoteUI() {
    const val = $("sheetNoteVal");
    const active = activeNoteOf(myNote, myNoteExp);
    if (active) {
      val.textContent = active;
      val.classList.add("has-note");
      $("sheetNoteChev").hidden = true;
      $("sheetNoteClear").hidden = false;
    } else {
      val.textContent = "Add…";
      val.classList.remove("has-note");
      $("sheetNoteChev").hidden = false;
      $("sheetNoteClear").hidden = true;
    }
    $("noteClear").hidden = !active;
    syncNotePresets(active);
  }
  function setMyNote(raw) {
    const val = String(raw || "").trim().slice(0, NOTE_MAX);
    if (val) {
      myNote = val;
      myNoteExp = Date.now() + NOTE_TTL_MS;
      myNoteAt = performance.now();
    } else {
      myNote = "";
      myNoteExp = 0;
      myNoteAt = 0;
    }
    syncNoteUI();
    closeNotePopover();
    dirty = true;
    if (sharing) sendNow();
    navigator.vibrate?.(8);
  }
  function openNotePopover() {
    if (destPickerOpen) return;
    if (!$("destCard").hidden) { $("destCard").hidden = true; syncDock(); }
    closeSheet();
    $("card").hidden = true;
    elDirs.hidden = true;
    const active = activeNoteOf(myNote, myNoteExp);
    $("noteInput").value = active;
    syncNoteCounter();
    syncNotePresets(active);
    $("noteClear").hidden = !active;
    $("noteComposer").hidden = false;
    syncDock();
    syncGuidePill();
    setTimeout(() => $("noteInput").focus(), 30);
  }
  function closeNotePopover() {
    if ($("noteComposer").hidden) return;
    $("noteComposer").hidden = true;
    $("noteInput").blur();
    if (sel?.live) { $("card").hidden = false; elDirs.hidden = false; }
    syncDock();
    syncGuidePill();
  }
  function showIncomingLocationRequest(req) {
    if (!entered || sharing) {
      if (req?.id) window.DriftRelay?.clearLocationRequest?.(req.id);
      return;
    }
    activeLocReq = req;
    clearTimeout(locReqTimer);
    $("reqBannerText").textContent = `${req.fromName} requested your location`;
    $("reqBanner").hidden = false;
    locReqTimer = setTimeout(() => {
      if (activeLocReq?.id === req.id) dismissLocationRequest();
    }, 45000);
  }
  function dismissLocationRequest() {
    const cur = activeLocReq;
    activeLocReq = null;
    clearTimeout(locReqTimer);
    $("reqBanner").hidden = true;
    if (cur?.id) window.DriftRelay?.clearLocationRequest?.(cur.id);
  }
  function currentInviteUrl() {
    return `${location.origin}${location.pathname}#room=${roomCode}${roomSecretB64 ? `&k=${roomSecretB64}` : ""}`;
  }
  function maybeShowOnboarding() {
    if (!authUser || localStorage.getItem("drift_onboarded")) return;
    const sheet = $("onboardSheet");
    if (!sheet.hidden) return;
    // Sync theme & default precision segmented controls
    for (const b of $("onboardThemeSeg").children) {
      b.setAttribute("aria-pressed", String(b.dataset.themePref === themePref));
    }
    const defP = lastPrec === 1 ? 1 : 0;
    previewPrec = defP;
    for (const b of $("onboardPrecSeg").children) {
      b.setAttribute("aria-pressed", String(Number(b.dataset.prec) === defP));
    }
    $("onboardPrecHint").textContent = defP === 1 ? "Approximate ~300 m zone" : "Exact pin on the map";
    if (!entered) $("ask").hidden = true;
    sheet.hidden = false;
    syncGuidePill();
    dirty = true;
  }

  function socialSnap() {
    return window.DriftSocial?.getSnapshot?.() || { ready: false, friendCodeFormatted: "", requests: [], online: [], offline: [], invites: [] };
  }
  function statusWithPeer(p) {
    if (!authUser || !p?.uid || p.uid === authUser.uid || !window.DriftSocial || !socialSnap().ready) return null;
    return window.DriftSocial.statusWith(p.uid);
  }
  function roomPeerUids() {
    const s = new Set();
    for (const p of peers.values()) if (p.uid && !p.gone) s.add(p.uid);
    return s;
  }
  function renderInviteBanner(snap) {
    const banner = $("inviteBanner");
    const inv = authUser ? (snap.invites?.[0] || null) : null;
    if (!inv) {
      clearTimeout(inviteTimer);
      activeInvite = null;
      switchConfirmId = null;
      banner.hidden = true;
      document.body.classList.remove("has-invite");
      return;
    }
    const isNew = activeInvite?.id !== inv.id;
    if (isNew) switchConfirmId = null;
    activeInvite = inv;
    renderAvatarEl($("inviteAvatar"), inv.fromAvatar, inv.fromName, colorFor(inv.fromUid));
    $("inviteName").textContent = inv.fromName;
    const extra = snap.invites.length > 1 ? ` (+${snap.invites.length - 1})` : "";
    $("inviteMeta").textContent = `Room ${inv.roomCode} · Invite${extra}`;
    $("inviteJoin").textContent = switchConfirmId === inv.id ? "Switch?" : "Join";
    banner.hidden = false;
    document.body.classList.add("has-invite");
    if (isNew) {
      clearTimeout(inviteTimer);
      const ttl = Math.max(1000, inv.expiresAtMs - Date.now());
      inviteTimer = setTimeout(() => {
        if (activeInvite?.id === inv.id) {
          window.DriftSocial?.dismissInviteLocal?.(inv.id);
        }
      }, Math.min(ttl, 60000));
    }
  }
  function renderSocialChrome() {
    const snap = socialSnap();
    const hasPending = !!authUser && snap.requests.length > 0;
    $("whoDot").hidden = !hasPending;

    // #ask quiet footer row (only when signed in)
    const askWrap = $("askFriendsWrap");
    if (!authUser) {
      askWrap.hidden = true;
    } else {
      askWrap.hidden = false;
      $("askFriendsDot").hidden = !hasPending;
      const meta = hasPending
        ? `· ${snap.requests.length} request${snap.requests.length > 1 ? "s" : ""}`
        : snap.online.length ? `· ${snap.online.length} online` : "";
      $("askFriendsMeta").textContent = meta;
    }

    // #profileSheet tappable friend code chip (no "Code:" prefix, matches Friends sheet)
    const codeBtn = $("profileFriendCode");
    if (authUser && snap.friendCodeFormatted) {
      codeBtn.hidden = false;
      codeBtn.innerHTML = `<span class="code">${escapeHtml(snap.friendCodeFormatted)}</span>${ICON_COPY}`;
    } else {
      codeBtn.hidden = true;
    }

    renderInviteBanner(snap);
    if (!$("list").hidden && !isTypingIn($("list"))) {
      scheduleRenderList();
    }
  }
  function renderFriendsRowsMarkup(snap) {
    if (!snap.ready) return `<div class="social-empty">Loading…</div>`;
    const inRoom = roomPeerUids();
    const sections = [];
    if (snap.friendCodeFormatted) {
      sections.push(`<div class="friend-code-bar"><small>Your code</small><button type="button" class="friend-code-chip" data-act="copy-own-code" aria-label="Copy friend code"><span class="code">${escapeHtml(snap.friendCodeFormatted)}</span>${ICON_COPY}</button></div>`);
    }
    if (snap.requests.length) {
      sections.push(`<div class="social-group-label">Requests · ${snap.requests.length}</div>` + snap.requests.map(r => `
        <div class="person-row">
          <div class="person-main">${avatarHtml(r.avatar, r.displayName, colorFor(r.uid), 34)}
            <div class="person-copy"><b>${escapeHtml(r.displayName)}</b></div>
          </div>
          <div class="person-end">
            <button type="button" class="icon-ghost" data-act="decline-req" data-uid="${escapeHtml(r.uid)}" aria-label="Decline">✕</button>
            <button type="button" class="row-pill is-accept" data-act="accept-req" data-uid="${escapeHtml(r.uid)}">Accept</button>
          </div>
        </div>`).join(""));
    }
    const friendRow = (f, online) => {
      const invited = entered && sentInvites.has(f.uid);
      const right = entered && inRoom.has(f.uid)
        ? `<span class="row-muted-tag">In room</span>`
        : invited
        ? `<span class="row-muted-tag">Invited</span>`
        : `<button type="button" class="row-pill" data-act="invite" data-uid="${escapeHtml(f.uid)}" data-name="${escapeHtml(f.displayName)}">Invite</button>`;
      return `<div class="person-row${online ? "" : " is-offline"}">
        <div class="person-main">${avatarHtml(f.avatar, f.displayName, colorFor(f.uid), 34)}
          <div class="person-copy"><b>${escapeHtml(f.displayName)}</b></div>
        </div>
        <div class="person-end">${right}</div>
      </div>`;
    };
    if (handoffInfo && entered) {
      const msg = handoffInfo.mode === "no_key"
        ? `Send link to <b>${escapeHtml(handoffInfo.name)}</b>`
        : `<b>${escapeHtml(handoffInfo.name)}</b> is offline — invite queued`;
      sections.push(`<div class="handoff-bar"><span class="handoff-text">${msg}</span><div class="handoff-actions"><button type="button" class="handoff-share" data-act="handoff-share">Send link</button><button type="button" class="handoff-copy" data-act="handoff-copy" aria-label="Copy invite link">${ICON_COPY}</button><button type="button" class="icon-ghost" data-act="handoff-close" style="width:28px;height:28px" aria-label="Dismiss">✕</button></div></div>`);
    }
    if (snap.online.length) {
      sections.push(`<div class="social-group-label">Online</div>` + snap.online.map(f => friendRow(f, true)).join(""));
    }
    if (snap.offline.length) {
      sections.push(`<div class="social-group-label">Offline</div>` + snap.offline.map(f => friendRow(f, false)).join(""));
    }
    if (!snap.requests.length && !snap.online.length && !snap.offline.length) {
      sections.push(`<div class="social-empty">No friends yet.</div>`);
    }
    return sections.join("");
  }
  function renderList() {
    const snap = socialSnap();
    const hasSocial = !!authUser;
    if (!entered) listTab = "friends";
    else if (!hasSocial) listTab = "room";

    const titleEl = $("listTitle");
    if (listTab === "friends") {
      titleEl.textContent = "Friends";
    } else {
      titleEl.innerHTML = `Room <span class="code">${escapeHtml(roomCode)}</span>`;
    }

    const segHtml = entered && hasSocial ? `<div class="seg list-seg" role="tablist" aria-label="Room and friends">
      <button type="button" role="tab" data-tab="room" aria-selected="${listTab === "room"}">Room</button>
      <button type="button" role="tab" data-tab="friends" aria-selected="${listTab === "friends"}">Friends${snap.requests.length ? '<i class="pending-dot" aria-hidden="true"></i>' : ""}</button>
    </div>` : "";

    const body = $("listBody");
    if (listTab === "friends") {
      // Preserve the Add-by-code form DOM across live presence & peer updates.
      let segSlot = body.querySelector('[data-slot="seg"]');
      let rowsSlot = body.querySelector('[data-slot="friends-rows"]');
      let formSlot = body.querySelector('[data-slot="add-form"]');
      if (!rowsSlot || !formSlot) {
        body.innerHTML = `<div data-slot="seg"></div><div data-slot="friends-rows"></div><div data-slot="add-form"><form class="add-code-form" data-act="add-code-form"><input class="field" name="code" maxlength="9" placeholder="Enter friend code" autocomplete="off" autocorrect="off" autocapitalize="characters" spellcheck="false" aria-label="Friend code"><button type="submit">Add</button></form></div>`;
        segSlot = body.querySelector('[data-slot="seg"]');
        rowsSlot = body.querySelector('[data-slot="friends-rows"]');
        formSlot = body.querySelector('[data-slot="add-form"]');
      }
      if (segSlot._html !== segHtml) { segSlot._html = segHtml; segSlot.innerHTML = segHtml; }
      rowsSlot.innerHTML = renderFriendsRowsMarkup(snap);
      const addForm = formSlot.querySelector("form[data-act=add-code-form]");
      const addBtn = addForm?.querySelector("button[type=submit]");
      if (snap.ready) {
        formSlot.hidden = false;
        if (addBtn && !addCodeBusy) addBtn.disabled = false;
      } else {
        formSlot.hidden = true;
      }
      return;
    }

    const rows = [...peers.values()].sort((a, b) => (a.dn || a.n).localeCompare(b.dn || b.n));
    const now = Date.now();
    const listHtml = rows.length ? rows.map(p => {
      const dn = p.dn || p.n;
      const d = p.live && meHasFix ? distTo(personPos(p)) : null;
      const st = statusWithPeer(p);
      const addBtn = st === "none"
        ? `<button type="button" class="icon-ghost" data-act="add-friend" data-uid="${escapeHtml(p.uid)}" data-name="${escapeHtml(dn)}" aria-label="Add ${escapeHtml(dn)} as friend">${ICON_USER_PLUS}</button>`
        : st === "outgoing"
        ? `<button type="button" class="icon-ghost" disabled aria-label="Request sent">${ICON_CLOCK}</button>`
        : "";
      let reqBtn = "";
      if (!p.live && !p.gone && p.uid && authUser && window.DriftRelay?.isEnabled?.()) {
        const cooling = (reqCooldowns.get(p.uid) || 0) > now;
        reqBtn = cooling
          ? `<button type="button" class="row-pill" disabled>Requested</button>`
          : `<button type="button" class="row-pill" data-act="request-loc" data-uid="${escapeHtml(p.uid)}" data-name="${escapeHtml(dn)}">Request</button>`;
      }
      const subHtml = p.live ? "" : `<span class="person-sub">${p.gone ? "Offline" : "View only"}</span>`;
      const arrivedHere = !!roomDest && p.live && !!p.ll && p.prec !== 1 && arrivedByUid.get(destMemberKey(p)) === true;
      const rightMeta = p.live && d !== null ? `<span class="n">${fm(d)}</span>` : "";
      return `<div class="person-row${p.live ? "" : " is-offline"}">
        <button type="button" class="person" data-id="${escapeHtml(p.id)}">
          <span class="person-main">${avatarHtml(p.avatar, p.dn || p.n, p.color, 34)}
            <span class="person-copy"><span class="person-name-line"><b>${escapeHtml(dn)}</b>${arrivedHere ? '<span class="arrived-badge">Arrived</span>' : ""}</span>${subHtml}</span>
          </span>
          ${rightMeta}
        </button>
        ${reqBtn}
        ${addBtn}
      </div>`;
    }).join("") : '<div class="social-empty">Only you here.</div>';

    const destStatsNow = roomDest ? destStats() : null;
    const ratioTxt = destStatsNow && destStatsNow.total > 0 ? `· ${destStatsNow.arrived}/${destStatsNow.total} arrived` : "";
    const destSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/></svg>`;
    const meetupTop = roomDest ? `<div class="meetup-row">
        <button type="button" class="meetup-summary" data-act="dest-open-card" aria-label="Meetup point ${escapeHtml(roomDest.label)}">
          <span class="meetup-summary-main">${destSvg}<span class="meetup-summary-label">${escapeHtml(roomDest.label)}</span>${ratioTxt ? `<span class="meetup-summary-meta">${ratioTxt}</span>` : ""}</span>
          <span class="meetup-summary-chev" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></span>
        </button>
        <button type="button" class="meetup-change-btn" data-act="dest-change">Change</button>
      </div>` : "";
    const meetupSetBtn = !roomDest ? `<button type="button" class="room-meetup-btn" data-act="dest-set">${ICON_FLAG}<span>Set meetup point</span></button>` : "";
    const roomFooter = `<div class="room-actions">
        <button type="button" class="room-invite-btn" data-act="room-invite">${ICON_SHARE}Invite</button>
        <button type="button" class="room-copy-btn" data-act="room-copy" aria-label="Copy invite link">${ICON_COPY}</button>
      </div>
      <div class="sheet-divider"></div>
      <button type="button" class="text-danger" data-act="leave-room">Leave room</button>`;

    body.innerHTML = segHtml + meetupTop + listHtml + meetupSetBtn + roomFooter;
  }
  async function handleSocialAction(e) {
    const tabBtn = e.target.closest("[data-tab]");
    if (tabBtn) {
      listTab = tabBtn.dataset.tab;
      renderList();
      navigator.vibrate?.(8);
      return true;
    }
    const actBtn = e.target.closest("[data-act]");
    if (!actBtn) return false;
    const act = actBtn.dataset.act;
    if (act === "copy-own-code") {
      const code = socialSnap().friendCode;
      if (code) { await copyToClipboard(code); showToast("Code copied"); }
      return true;
    }
    if (act === "room-copy") {
      const invite = `${location.origin}${location.pathname}#room=${roomCode}${roomSecretB64 ? `&k=${roomSecretB64}` : ""}`;
      await copyToClipboard(invite);
      showToast("Invite link copied");
      return true;
    }
    if (act === "room-invite") {
      const invite = `${location.origin}${location.pathname}#room=${roomCode}${roomSecretB64 ? `&k=${roomSecretB64}` : ""}`;
      if (navigator.share) {
        try { await navigator.share({ title: "Join my Drift room", url: invite }); return true; }
        catch (_) { return true; }
      }
      await copyToClipboard(invite);
      showToast("Invite link copied");
      return true;
    }
    if (act === "leave-room") {
      leaveRoom();
      return true;
    }
    if (act === "dest-set") {
      closeSheet();
      openDestPicker();
      return true;
    }
    if (act === "dest-change") {
      closeSheet();
      openDestPicker({ prefillLabel: true });
      return true;
    }
    if (act === "dest-open-card") {
      closeSheet();
      openDestCard({ frame: true });
      return true;
    }
    if (act === "add-friend") {
      const tUid = actBtn.dataset.uid, tName = actBtn.dataset.name || "Friend";
      actBtn.disabled = true;
      actBtn.innerHTML = ICON_CLOCK;
      try {
        await window.DriftSocial?.sendFriendRequest(tUid);
        showToast(`Request sent to ${tName}`);
        navigator.vibrate?.(8);
      } catch (err) {
        actBtn.disabled = false;
        actBtn.innerHTML = ICON_USER_PLUS;
        showToast(err.message || "Could not send request.", true);
      }
      return true;
    }
    if (act === "accept-req") {
      try {
        await window.DriftSocial?.acceptFriendRequest(actBtn.dataset.uid);
        showToast("Friend added");
        navigator.vibrate?.(8);
      } catch (err) { showToast(err.message || "Could not accept request.", true); }
      return true;
    }
    if (act === "decline-req") {
      try { await window.DriftSocial?.removeFriendship(actBtn.dataset.uid); }
      catch (err) { showToast(err.message || "Could not decline request.", true); }
      return true;
    }
    if (act === "handoff-share") {
      const url = currentInviteUrl();
      if (navigator.share) {
        try { await navigator.share({ title: "Join my Drift room", url }); return true; }
        catch (_) { return true; }
      }
      await copyToClipboard(url);
      showToast("Invite link copied");
      return true;
    }
    if (act === "handoff-copy") {
      await copyToClipboard(currentInviteUrl());
      showToast("Invite link copied");
      return true;
    }
    if (act === "handoff-close") {
      handoffInfo = null;
      renderList();
      return true;
    }
    if (act === "request-loc") {
      const tUid = actBtn.dataset.uid, tName = actBtn.dataset.name || "Friend";
      if ((reqCooldowns.get(tUid) || 0) > Date.now()) return true;
      actBtn.disabled = true;
      actBtn.textContent = "Requested";
      reqCooldowns.set(tUid, Date.now() + 60000);
      const ok = await window.DriftRelay?.sendLocationRequest?.({ toUid: tUid });
      if (ok) {
        showToast(`Requested ${tName}'s location`);
        navigator.vibrate?.(8);
        const prevT = reqCooldownTimers.get(tUid);
        if (prevT) clearTimeout(prevT);
        reqCooldownTimers.set(tUid, setTimeout(() => {
          reqCooldownTimers.delete(tUid);
          if (!$("list").hidden && !isTypingIn($("list"))) renderList();
        }, 60100));
      } else {
        reqCooldowns.delete(tUid);
        actBtn.disabled = false;
        actBtn.textContent = "Request";
        showToast("Could not send request", true);
      }
      return true;
    }
    if (act === "invite") {
      const tUid = actBtn.dataset.uid, tName = actBtn.dataset.name || "Friend";
      actBtn.disabled = true;
      actBtn.textContent = "…";
      try {
        let createdRoom = false;
        if (!entered) {
          const newCode = genRoomCode();
          const newSecret = genRoomSecretB64();
          const key = await deriveRoomKey(newSecret, newCode);
          roomCode = newCode; roomSecretB64 = newSecret; roomSecretCode = newCode; roomCryptoKey = key; roomEpoch++;
          localStorage.setItem("drift:name", myName);
          sessionStorage.setItem("drift:room", roomCode);
          sessionStorage.setItem("drift:roomkey", newSecret);
          $("roomCode").value = "";
          try { history.replaceState(null, "", `#room=${roomCode}&k=${newSecret}`); } catch (_) { }
          connectWS();
          enterApp();
          prec = 2; syncSeg(); clock();
          ensureWatch();
          createdRoom = true;
        }
        const res = await window.DriftSocial.sendRoomInvite(tUid, roomCode, roomSecretB64);
        if (res?.status === "no_key") {
          handoffInfo = { name: tName, mode: "no_key" };
          openList("friends");
          showToast(createdRoom ? `Created ${roomCode} · share link manually` : `Share link with ${tName}`);
        } else {
          sentInvites.add(tUid);
          if (!res?.online) {
            handoffInfo = { name: tName, mode: "offline" };
            openList("friends");
            showToast(createdRoom ? `Created ${roomCode} · ${tName} is offline` : `${tName} is offline — invite queued`);
          } else {
            handoffInfo = null;
            if (createdRoom) closeSheet();
            showToast(createdRoom ? `Created ${roomCode} · Invited ${tName}` : `Invited ${tName}`);
          }
        }
        navigator.vibrate?.(8);
      } catch (err) {
        showToast(err.message || "Could not send invite.", true);
      }
      renderSocialChrome();
      return true;
    }
    return false;
  }
  async function handleAddCodeSubmit(e) {
    const form = e.target.closest("[data-act=add-code-form]");
    if (!form || addCodeBusy) return;
    e.preventDefault();
    const input = form.querySelector("input[name=code]");
    const btn = form.querySelector("button[type=submit]");
    const val = (input?.value || "").trim();
    if (!val) { input?.focus(); return; }
    addCodeBusy = true;
    btn.disabled = true;
    try {
      const res = await window.DriftSocial.addByFriendCode(val);
      showToast(res.status === "accepted" ? `Added ${res.name}` : `Request sent to ${res.name}`);
      if (input) input.value = "";
      navigator.vibrate?.(8);
      renderList();
    } catch (err) {
      showToast(err.message || "Could not add friend.", true);
    } finally {
      addCodeBusy = false;
      if (btn) btn.disabled = false;
    }
  }
  $("list").addEventListener("click", async e => {
    if (await handleSocialAction(e)) return;
    const btn = e.target.closest(".person");
    if (!btn) return;
    const p = peers.get(btn.dataset.id);
    if (p?.live) pick(p);
    else showToast(`${p?.dn || p?.n || "They"} ${p ? "is" : "are"} not sharing.`);
  });
  $("list").addEventListener("submit", handleAddCodeSubmit);
  function pick(p, opts = {}) {
    if (!$("noteComposer").hidden) closeNotePopover();
    if (sel?.id !== p.id) stopRefreshSpin(false);
    sel = p;
    if (!$("destCard").hidden) $("destCard").hidden = true;
    if (opts.frame === "guide") frameGuide(p);
    else {
      const q = personPos(p);
      map?.easeTo({ center: ll(q.x, q.y), zoom: Math.max(map.getZoom(), 15.5), duration: calm ? 0 : 500 });
    }
    $("card").hidden = false;
    closeSheet();
    syncDock();
    syncGuideButton();
    syncGuidePill();
    if (p.ll) elDirs.href = `https://www.google.com/maps/search/?api=1&query=${p.ll[1]},${p.ll[0]}`;
    elDirs.hidden = false;
    $("cardRefresh").hidden = !(p.live && p.uid && window.DriftRelay?.isEnabled?.());
    clearInterval(cardAgeTimer);
    cardAgeTimer = setInterval(() => { if (sel && !$("card").hidden) dirty = true; }, 5000);
    if (p.live && p.updatedAt && Date.now() - p.updatedAt > 20000) {
      sendPeerRefreshPing(p, true);
    }
    dirty = true;
    navigator.vibrate?.(8);
  }
  function openList(tab) {
    if (tab) listTab = tab;
    else if (!entered) listTab = "friends";
    if (destPickerOpen) closeDestPicker();
    if (!$("destCard").hidden) $("destCard").hidden = true;
    $("sheet").hidden = true;
    $("profileSheet").hidden = true;
    $("avatarMenu").hidden = true;
    renderList();
    $("scrim").hidden = false;
    $("list").hidden = false;
    $("who").setAttribute("aria-expanded", "true");
    syncDock();
    syncGuidePill();
  }
  $("who").onclick = () => openList("room");
  $("listShut").onclick = closeSheet;

  // ----- dock / sheet controls -----
  $("cardRefresh").onclick = () => { if (sel?.live) sendPeerRefreshPing(sel, false); };
  $("x").onclick = closeCard;
  elGuide.onclick = () => {
    if (!sel?.live) return;
    if (guidedId === sel.id) {
      guidedId = null;
      clearRoute();
      maybeRequestRoute(false);
    } else {
      guidedId = sel.id;
      clearRoute();
      frameGuide(sel);
      maybeRequestRoute(true);
    }
    syncGuideButton();
    syncGuidePill();
    dirty = true;
    navigator.vibrate?.(8);
  };
  $("guidePillMain").onclick = () => {
    const gp = getGuidedPeer();
    if (gp) pick(gp, { frame: "guide" });
  };
  $("guideClear").onclick = () => {
    guidedId = null;
    clearRoute();
    maybeRequestRoute(false);
    syncGuideButton();
    syncGuidePill();
    dirty = true;
    navigator.vibrate?.(8);
  };
  $("destPillMain").onclick = () => {
    openDestCard({ frame: true });
    navigator.vibrate?.(8);
  };
  $("destCardClose").onclick = closeDestCard;
  $("destFitAll").onclick = () => { fitAllDest(); navigator.vibrate?.(8); };
  $("destMovePin").onclick = () => {
    if (!roomDest) return;
    openDestPicker({ ll: [roomDest.lng, roomDest.lat], prefillLabel: true });
    navigator.vibrate?.(8);
  };
  $("destClear").onclick = () => { clearDestinationFlow(); };
  $("destMembers").addEventListener("click", e => {
    const btn = e.target.closest("[data-peer-id]");
    if (!btn) return;
    const p = peers.get(btn.dataset.peerId);
    if (!p) return;
    if (p.live) pick(p);
    else showToast(`${p.dn || p.n || "They"} is not sharing.`);
  });
  $("destPickerCancel").onclick = () => closeDestPicker();
  $("destSetBtn").onclick = () => confirmDestPicker();
  $("destLabelInput").addEventListener("input", () => {
    destLabelTouched = true;
    destSuggestedLabel = "";
    $("destLabelInput").classList.remove("is-suggestion");
  });
  $("destLabelInput").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); confirmDestPicker(); }
  });

  $("north").onclick = () => map?.easeTo({ bearing: 0, duration: calm ? 0 : 450 });
  $("tilt").onclick = e => {
    if (!map) return;
    const flat = map.getPitch() > 5;
    map.easeTo({ pitch: flat ? 0 : 58, duration: calm ? 0 : 450 });
    e.currentTarget.setAttribute("aria-pressed", String(!flat));
  };
  $("me").onclick = () => {
    if (meHasFix) map?.easeTo({ center: ll(me.x, me.y), zoom: 16, duration: calm ? 0 : 1000 });
    else if (entered && navigator.geolocation) {
      showToast("Locating you…");
      navigator.geolocation.getCurrentPosition(p => { updateMe(p.coords); map?.easeTo({ center: ll(me.x, me.y), zoom: 16, duration: calm ? 0 : 1000 }); },
        err => showToast("Could not locate you: " + err.message, true), { enableHighAccuracy: true, timeout: 8000 });
    }
  };

  const seg = (id, f) => [...$(id).children].forEach((b, i) => b.onclick = () => {
    [...$(id).children].forEach(o => o.setAttribute("aria-pressed", String(o == b)));
    f(i, b); navigator.vibrate?.(8);
  });
  seg("seg", i => {
    prec = i; lastPrec = i; dirty = true;
    if (i === 1) clearRoute();
    else maybeRequestRoute(true);
    if (roomDest) evaluateArrival();
    if (!entered) return;
    if (sharing) {
      trackState = "IDLE";
      ensureWatch();
      sendNow();
    }
    updateSheetInfo();
  });
  seg("dur", (i, b) => {
    durSec = +b.dataset.s;
    if (!entered) return;
    if (shareDeadline) {
      shareDeadline = durSec === 0 ? Infinity : Date.now() + durSec * 1000;
      warned300 = warned60 = false;
    }
    clock(); updateSheetInfo();
    if (sharing) sendNow();
  });

  function isProfileDirty() {
    const nextName = $("profileNameInput").value.trim().slice(0, 40);
    return !!nextName && (nextName !== myName || draftAvatar !== myAvatar || draftAvatarMode !== myAvatarMode);
  }
  function updateProfileSheetPreview() {
    const nm = ($("profileNameInput").value.trim() || myName || authUser?.displayName || "Your name");
    $("profileEmail").textContent = authUser?.email || (authConfigured ? "Signed in with Google" : "Local profile");
    renderAvatarEl($("profileAvatarPreview"), draftAvatar, nm, myColor());
    $("resetAvatarBtn").hidden = !isSafeAvatarUrl(authUser?.photoURL);
    for (const btn of $("avatarMenu").querySelectorAll("button[data-mode]")) {
      btn.dataset.active = String(btn.dataset.mode === draftAvatarMode);
    }
    $("saveProfile").disabled = !isProfileDirty();
  }
  function openSheet() {
    if (destPickerOpen) closeDestPicker();
    if (!$("destCard").hidden) { $("destCard").hidden = true; syncDock(); }
    $("profileSheet").hidden = true;
    $("list").hidden = true;
    $("avatarMenu").hidden = true;
    $("profileBtn").setAttribute("aria-expanded", "false");
    $("who").setAttribute("aria-expanded", "false");
    $("scrim").hidden = false;
    $("sheet").hidden = false;
    updateSheetInfo();
    syncGuidePill();
  }
  function openProfileSheet() {
    if (destPickerOpen) closeDestPicker();
    if (!$("destCard").hidden) { $("destCard").hidden = true; syncDock(); }
    $("sheet").hidden = true;
    $("list").hidden = true;
    $("avatarMenu").hidden = true;
    $("profileAvatarBtn").setAttribute("aria-expanded", "false");
    $("who").setAttribute("aria-expanded", "false");
    draftAvatar = myAvatar;
    draftAvatarMode = myAvatarMode;
    $("profileNameInput").value = myName;
    $("avatarFile").value = "";
    updateProfileSheetPreview();
    renderSocialChrome();
    $("scrim").hidden = false;
    $("profileSheet").hidden = false;
    $("profileBtn").setAttribute("aria-expanded", "true");
    syncGuidePill();
  }
  function closeSheet() {
    $("sheet").hidden = true;
    $("profileSheet").hidden = true;
    $("list").hidden = true;
    $("avatarMenu").hidden = true;
    $("profileAvatarBtn").setAttribute("aria-expanded", "false");
    $("profileBtn").setAttribute("aria-expanded", "false");
    $("who").setAttribute("aria-expanded", "false");
    $("scrim").hidden = true;
    syncGuidePill();
  }
  $("livePill").onclick = openSheet;
  $("shareOffBtn").onclick = () => {
    prec = lastPrec;
    syncSeg();
    startSharing({ reset: false });
    dirty = true;
  };
  $("shut").onclick = closeSheet;
  $("profileBtn").onclick = openProfileSheet;
  $("accountBar").onclick = openProfileSheet;
  $("profileShut").onclick = closeSheet;
  $("askFriendsBtn").onclick = () => openList("friends");
  $("profileAvatarBtn").onclick = e => {
    e.stopPropagation();
    const menu = $("avatarMenu");
    menu.hidden = !menu.hidden;
    $("profileAvatarBtn").setAttribute("aria-expanded", String(!menu.hidden));
  };
  $("profileSheet").addEventListener("click", e => {
    if (!$("avatarMenu").hidden && !e.target.closest("#avatarMenu") && !e.target.closest("#profileAvatarBtn")) {
      $("avatarMenu").hidden = true;
      $("profileAvatarBtn").setAttribute("aria-expanded", "false");
    }
  });
  $("profileFriendCode").onclick = async () => {
    const code = socialSnap().friendCode;
    if (!code) return;
    await copyToClipboard(code);
    showToast("Code copied");
  };
  $("inviteDecline").onclick = () => {
    if (!activeInvite) return;
    window.DriftSocial?.respondToInvite(activeInvite.id, "declined");
  };
  $("inviteJoin").onclick = async () => {
    const inv = activeInvite;
    if (!inv) return;
    if (entered && sharing && roomCode !== inv.roomCode && switchConfirmId !== inv.id) {
      switchConfirmId = inv.id;
      $("inviteJoin").textContent = "Switch?";
      return;
    }
    const oldRoom = entered ? roomCode : "";
    await window.DriftSocial?.respondToInvite(inv.id, "accepted");
    if (entered && roomCode === inv.roomCode) { showToast(`Already in ${inv.roomCode}`); return; }
    if (entered) leaveRoom({ silent: true });
    let key;
    try { key = await deriveRoomKey(inv.roomSecret, inv.roomCode); }
    catch (_) { showToast("Could not decrypt room key.", true); return; }
    roomCode = inv.roomCode; roomSecretB64 = inv.roomSecret; roomSecretCode = roomCode; roomCryptoKey = key; roomEpoch++;
    localStorage.setItem("drift:name", myName);
    sessionStorage.setItem("drift:room", roomCode);
    sessionStorage.setItem("drift:roomkey", inv.roomSecret);
    $("roomCode").value = roomCode;
    try { history.replaceState(null, "", `#room=${roomCode}&k=${inv.roomSecret}`); } catch (_) { }
    connectWS();
    enterApp();
    prec = 2; syncSeg(); clock();
    ensureWatch();
    showToast(oldRoom ? `Left ${oldRoom} · Joined ${roomCode}` : `Joined ${roomCode}`);
  };
  $("scrim").onclick = closeSheet;
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    if (e.isComposing || e.keyCode === 229) return;
    if (destPickerOpen && destSearchOpen) {
      closeDestSearchDropdown(true);
    } else if (destPickerOpen) {
      closeDestPicker();
    } else if (!$("destCard").hidden) {
      closeDestCard();
    } else if (!$("noteComposer").hidden) {
      closeNotePopover();
    } else if (!$("avatarMenu").hidden) {
      $("avatarMenu").hidden = true;
      $("profileAvatarBtn").setAttribute("aria-expanded", "false");
    } else if (!$("sheet").hidden || !$("profileSheet").hidden || !$("list").hidden) {
      closeSheet();
    }
  });
  $("profileNameInput").addEventListener("input", updateProfileSheetPreview);
  $("uploadAvatarBtn").onclick = () => {
    $("avatarMenu").hidden = true;
    $("profileAvatarBtn").setAttribute("aria-expanded", "false");
    $("avatarFile").click();
  };
  $("avatarFile").addEventListener("change", async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resizeAvatarFile(file);
      draftAvatar = dataUrl;
      draftAvatarMode = "custom";
      updateProfileSheetPreview();
    } catch (err) {
      showToast(err.message || "Could not use that image.", true);
    }
  });
  $("resetAvatarBtn").onclick = () => {
    $("avatarMenu").hidden = true;
    $("profileAvatarBtn").setAttribute("aria-expanded", "false");
    if (!isSafeAvatarUrl(authUser?.photoURL)) return;
    draftAvatar = authUser.photoURL;
    draftAvatarMode = "google";
    updateProfileSheetPreview();
  };
  $("initialsAvatarBtn").onclick = () => {
    $("avatarMenu").hidden = true;
    $("profileAvatarBtn").setAttribute("aria-expanded", "false");
    draftAvatar = "";
    draftAvatarMode = "initials";
    updateProfileSheetPreview();
  };
  $("saveProfile").onclick = () => {
    if (!isProfileDirty()) return;
    const nextName = $("profileNameInput").value.trim().slice(0, 40);
    if (!nextName) return;
    myName = nextName;
    myAvatar = draftAvatar;
    myAvatarMode = draftAvatarMode;
    localStorage.setItem("drift:name", myName);
    $("yourName").value = myName;
    saveStoredProfile(authUser?.uid || null, { name: myName, avatar: myAvatarMode === "custom" ? myAvatar : "", avatarMode: myAvatarMode });
    if (authUser) {
      window.DriftAuth?.updateDisplayName(myName);
      window.DriftSocial?.saveProfile({ displayName: myName, avatar: myAvatar || null }).catch(() => { });
    }
    renderAuthUI();
    renderSelfAvatars();
    if (entered && wsOpen) sendWS({ type: "profile", name: myName, avatar: myAvatar || null });
    dirty = true;
    closeSheet();
    showToast("Saved");
  };
  $("googleSignIn").onclick = async () => {
    const btn = $("googleSignIn");
    btn.disabled = true;
    $("why").textContent = "";
    try {
      await window.DriftAuth?.signIn();
    } catch (err) {
      if (err?.message) { $("why").textContent = err.message; showToast(err.message, true); }
    } finally {
      if (!authUser) btn.disabled = false;
    }
  };
  $("signOutBtn").onclick = async () => {
    closeSheet();
    if (entered) {
      try {
        await Promise.race([
          Promise.resolve(leaveRoom()),
          new Promise(r => setTimeout(r, 2000))
        ]);
      } catch (_) { }
    }
    try {
      await window.DriftAuth?.signOut();
      showToast("Signed out");
    } catch (err) {
      showToast(err?.message || "Could not sign out.", true);
    }
  };
  $("startBtn").onclick = () => {
    prec = lastPrec;
    syncSeg();
    startSharing({ reset: false });
    closeSheet();
    dirty = true;
  };
  $("end").onclick = () => {
    stopSharing(false);
    closeSheet();
    showToast("Sharing stopped");
  };
  function leaveRoom(opts = {}) {
    const wasRoom = roomCode;
    const stopCleanup = stopSharing(false);
    entered = false; sharing = false; shareDeadline = 0; left = 0;
    warned300 = false; warned60 = false;
    pendingShareSend = false; gotFirstPeers = false;
    lastSent = null; stayAnchor = null;
    try { localStorage.removeItem("drift:room"); localStorage.removeItem("drift:roomkey"); } catch (_) { }
    if (!authUser) { try { localStorage.removeItem("drift:name"); } catch (_) { } }
    try {
      sessionStorage.removeItem("drift:room");
      sessionStorage.removeItem("drift:roomkey");
      sessionStorage.removeItem("drift:activeConn");
    } catch (_) { }
    roomSecretB64 = ""; roomSecretCode = ""; roomCryptoKey = null; roomEpoch++;
    locEncryptChain = Promise.resolve();
    try { history.replaceState(null, "", location.pathname + location.search); } catch (_) { }
    clearTimeout(reconnectTimer); reconnectTimer = null;
    clearTimeout(listTimer); listTimer = null;
    try { ws?.close(); } catch (_) { }
    ws = null; wsOpen = false;
    const relayCleanup = window.DriftRelay?.disconnect?.();
    const extraCleanup = window.DriftSocial?.cleanupSentInvites?.();
    usingRtdb = false;
    stopWatch(); releaseWake();
    peers.clear();
    sentInvites.clear();
    reqCooldowns.clear();
    for (const t of reqCooldownTimers.values()) clearTimeout(t);
    reqCooldownTimers.clear();
    handoffInfo = null;
    addCodeBusy = false;
    myNote = ""; myNoteExp = 0; myNoteAt = 0; syncNoteUI();
    closeNotePopover();
    dismissLocationRequest();
    cancelLongPress();
    sel = null; guidedId = null;
    resetDestLifecycle();
    refreshCooldowns.clear();
    closeCard();
    syncGuideButton();
    syncGuidePill();
    closeSheet();
    $("listBody").innerHTML = "";
    $("dock").hidden = true;
    syncDock();
    X.clearRect(0, 0, W, H);
    roomCode = "";
    if (!authUser) { myName = ""; $("yourName").value = ""; }
    $("roomCode").value = "";
    $("why").textContent = "";
    syncJoinBtn();
    syncInviteLandingUI();
    $("ask").hidden = false;
    updateWho();
    renderSocialChrome();
    if (!opts.silent) showToast(`Left ${wasRoom}`);
    return Promise.allSettled([stopCleanup, extraCleanup, relayCleanup].filter(Boolean));
  }

  // ----- lifecycle -----
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      stopWatch();
      if (entered) window.DriftRelay?.sendConnected?.(false);
    } else if (entered) {
      window.DriftRelay?.sendConnected?.(true);
      tickClock(); lockWake(); fastReconnect();
      if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(p => {
          updateMe(p.coords);
          if (sharing) sendLoc(p.coords, true);
        }, () => { }, { enableHighAccuracy: sharing && prec === 0, maximumAge: 0, timeout: 8000 });
      }
      ensureWatch();
      map?.resize();
      dirty = true;
    }
  });
  window.addEventListener("pagehide", stopWatch);
  window.addEventListener("pageshow", e => {
    if (e?.persisted) window.DriftRelay?.resyncAfterPageShow?.();
    if (entered) {
      ensureWatch(); fastReconnect();
      map?.resize();
      dirty = true;
    }
  });
  window.addEventListener("online", fastReconnect);
  // Lift the join sheet above the on-screen keyboard (iOS/Android).
  const vv = window.visualViewport;
  const kbLift = () => document.documentElement.style.setProperty("--kb", `${vv ? Math.max(0, innerHeight - vv.height - vv.offsetTop) : 0}px`);
  vv?.addEventListener("resize", kbLift);
  vv?.addEventListener("scroll", kbLift);
  kbLift();

  applyTheme(themePref, { silent: true });
  mqDark.addEventListener?.("change", () => { if (themePref === "auto") applyTheme("auto"); });
  $("themeSeg").addEventListener("click", e => {
    const btn = e.target.closest("button[data-theme-pref]");
    if (!btn) return;
    applyTheme(btn.dataset.themePref);
    navigator.vibrate?.(8);
  });
  // Request location banner handlers
  $("reqBannerDismiss").onclick = dismissLocationRequest;
  $("reqBannerShare").onclick = () => {
    const cur = activeLocReq;
    dismissLocationRequest();
    if (!isSecureContext || !navigator.geolocation) { openSheet(); return; }
    prec = lastPrec;
    syncSeg();
    startSharing({ reset: false });
    if (cur?.id) window.DriftRelay?.clearLocationRequest?.(cur.id);
    dirty = true;
  };
  // Status note composer handlers
  $("sheetNoteBtn").onclick = openNotePopover;
  $("sheetNoteClear").onclick = () => setMyNote("");
  $("noteClose").onclick = closeNotePopover;
  $("noteInput").addEventListener("input", () => {
    syncNoteCounter();
    syncNotePresets($("noteInput").value);
  });
  $("notePresets").addEventListener("click", e => {
    const btn = e.target.closest(".note-preset");
    if (!btn) return;
    setMyNote(btn.dataset.note);
  });
  $("noteComposer").addEventListener("submit", e => {
    e.preventDefault();
    if ($("noteSave").disabled) return;
    setMyNote($("noteInput").value);
  });
  $("noteClear").onclick = () => setMyNote("");
  // First-time onboarding mode picker handlers
  $("onboardThemeSeg").addEventListener("click", e => {
    const btn = e.target.closest("button[data-theme-pref]");
    if (!btn) return;
    applyTheme(btn.dataset.themePref);
    for (const b of $("onboardThemeSeg").children) {
      b.setAttribute("aria-pressed", String(b === btn));
    }
    navigator.vibrate?.(8);
  });
  $("onboardPrecSeg").addEventListener("click", e => {
    const btn = e.target.closest("button[data-prec]");
    if (!btn) return;
    const p = Number(btn.dataset.prec) === 1 ? 1 : 0;
    previewPrec = p;
    lastPrec = p;
    localStorage.setItem("drift:defaultPrec", String(p));
    for (const b of $("onboardPrecSeg").children) {
      b.setAttribute("aria-pressed", String(b === btn));
    }
    $("onboardPrecHint").textContent = p === 1 ? "Approximate ~300 m zone" : "Exact pin on the map";
    dirty = true;
    navigator.vibrate?.(8);
  });
  $("onboardContinue").onclick = () => {
    localStorage.setItem("drift_onboarded", "1");
    previewPrec = null;
    $("onboardSheet").hidden = true;
    syncGuidePill();
    if (!entered) $("ask").hidden = false;
    dirty = true;
    navigator.vibrate?.(8);
  };
  syncNoteUI();
  initDestSearchUI();
  window.addEventListener("drift-auth", e => applyAuthState(e.detail));
  window.addEventListener("drift-social", () => renderSocialChrome());
  if (window.DriftAuth) applyAuthState({ configured: window.DriftAuth.configured, ready: window.DriftAuth.ready, user: window.DriftAuth.user });
  else renderAuthUI();
  renderSocialChrome();
  syncSeg(); clock();
  requestAnimationFrame(frame);

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    const hadController = !!navigator.serviceWorker.controller;
    let refreshing = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (hadController && !refreshing) {
        refreshing = true;
        location.reload();
      }
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" })
        .then(reg => {
          reg.update().catch(() => { });
          document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") reg.update().catch(() => { });
          });
        })
        .catch(() => { });
    });
  }
})();
