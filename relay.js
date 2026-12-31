// Drift serverless relay backed by Firebase Realtime Database.
// Carries ONLY opaque AES-256-GCM ciphertext blobs (`loc`, room `dest`) for location,
// notes and the shared meetup point, minimal nudge/ping metadata (`requests`, `pings`),
// and online presence (`/presence/{uid}`).
(() => {
  const ACTIVE_CONN_KEY = "drift:activeConn";
  let rtdbMod = null;
  let db = null;
  let active = null;
  let connectSeq = 0;

  function readActiveConn() {
    try {
      const raw = sessionStorage.getItem(ACTIVE_CONN_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      return obj?.roomId && obj?.connId ? obj : null;
    } catch (_) { return null; }
  }
  function saveActiveConn(roomId, connId) {
    try { sessionStorage.setItem(ACTIVE_CONN_KEY, JSON.stringify({ roomId, connId })); } catch (_) { }
  }
  function clearActiveConn(expectedConnId) {
    try {
      if (expectedConnId) {
        const cur = readActiveConn();
        if (cur && cur.connId !== expectedConnId) return;
      }
      sessionStorage.removeItem(ACTIVE_CONN_KEY);
    } catch (_) { }
  }

  // Global user presence state (independent of room membership)
  let presenceUid = null;
  let presenceRef = null;
  let presenceUnsubConn = null;
  let presenceHideTimer = null;
  let presenceConnected = false;
  let presenceSeq = 0;
  let presenceBound = false;

  async function ensureDb() {
    if (db && rtdbMod) return true;
    const cfg = window.DRIFT_FIREBASE_CONFIG;
    const app = window.DriftAuth?.getApp?.();
    if (!cfg?.databaseURL || !app) return false;
    const ver = window.DriftAuth?.firebaseVersion || "13.5.1";
    const mod = await import(`https://www.gstatic.com/firebasejs/${ver}/firebase-database.js`);
    rtdbMod = mod;
    db = mod.getDatabase(app, cfg.databaseURL);
    return true;
  }

  function isEnabled() {
    return !!(window.DRIFT_FIREBASE_CONFIG?.databaseURL && window.DriftAuth?.user?.uid);
  }

  // ----- Instant RTDB presence (/presence/{uid}) -----
  async function writePresence(online) {
    if (!presenceUid || !presenceRef || !rtdbMod) return;
    const ts = rtdbMod.serverTimestamp();
    try {
      if (online) {
        await rtdbMod.onDisconnect(presenceRef).set({ online: false, lastSeen: ts });
      }
      await rtdbMod.set(presenceRef, { online: !!online, lastSeen: ts });
    } catch (_) { }
  }

  function onPresenceVisibility() {
    if (!presenceUid) return;
    if (document.visibilityState === "hidden") {
      clearTimeout(presenceHideTimer);
      presenceHideTimer = setTimeout(() => {
        presenceHideTimer = null;
        if (document.visibilityState === "hidden" && presenceUid) {
          writePresence(false);
        }
      }, 5000);
    } else {
      clearTimeout(presenceHideTimer);
      presenceHideTimer = null;
      if (presenceConnected) writePresence(true);
    }
  }

  function onPresencePageHide(e) {
    clearTimeout(presenceHideTimer);
    presenceHideTimer = null;
    if (e?.persisted) {
      // BFCache navigation: don't tear down room node; pageshow will resync.
      return;
    }
    if (presenceUid) writePresence(false);
    // Best-effort cleanup of this tab's unique room peer node on actual close/reload.
    if (active && rtdbMod) {
      try { rtdbMod.remove(active.peerRef).catch(() => { }); } catch (_) { }
    }
  }

  function resyncAfterPageShow() {
    if (presenceUid && document.visibilityState === "visible" && presenceConnected) {
      clearTimeout(presenceHideTimer);
      presenceHideTimer = null;
      writePresence(true);
    }
    if (active && rtdbMod && active.writeSelf) {
      active.connected = document.visibilityState === "visible";
      active.writeSelf();
    }
  }

  function bindPresenceEvents() {
    if (presenceBound) return;
    presenceBound = true;
    document.addEventListener("visibilitychange", onPresenceVisibility);
    window.addEventListener("pagehide", onPresencePageHide);
  }

  async function startPresence(uid) {
    if (!uid || !window.DRIFT_FIREBASE_CONFIG?.databaseURL) return;
    if (presenceUid === uid && presenceUnsubConn) return;
    await stopPresence();
    const seq = ++presenceSeq;
    if (!(await ensureDb())) return;
    if (seq !== presenceSeq) return;

    presenceUid = uid;
    presenceRef = rtdbMod.ref(db, `presence/${uid}`);
    bindPresenceEvents();

    const connRef = rtdbMod.ref(db, ".info/connected");
    presenceUnsubConn = rtdbMod.onValue(connRef, snap => {
      if (seq !== presenceSeq) return;
      presenceConnected = !!snap.val();
      if (presenceConnected && document.visibilityState === "visible") {
        clearTimeout(presenceHideTimer);
        presenceHideTimer = null;
        writePresence(true);
      }
    });
  }

  async function stopPresence() {
    presenceSeq++;
    clearTimeout(presenceHideTimer);
    presenceHideTimer = null;
    const oldUnsub = presenceUnsubConn;
    const oldRef = presenceRef;
    presenceUnsubConn = null;
    presenceConnected = false;
    presenceUid = null;
    presenceRef = null;
    try { oldUnsub?.(); } catch (_) { }
    if (oldRef && rtdbMod) {
      try { await rtdbMod.onDisconnect(oldRef).cancel(); } catch (_) { }
      try { await rtdbMod.set(oldRef, { online: false, lastSeen: rtdbMod.serverTimestamp() }); } catch (_) { }
    }
  }

  function watchFriendPresence(friendUid, cb) {
    if (!friendUid || !window.DRIFT_FIREBASE_CONFIG?.databaseURL) return () => { };
    let cancelled = false;
    let unsub = null;
    ensureDb().then(ok => {
      if (!ok || cancelled || !rtdbMod || !db) return;
      const pRef = rtdbMod.ref(db, `presence/${friendUid}`);
      unsub = rtdbMod.onValue(pRef, snap => {
        if (cancelled) return;
        const val = snap.val();
        cb({
          online: !!val?.online,
          lastSeenMs: typeof val?.lastSeen === "number" ? val.lastSeen : 0
        });
      }, () => { });
    }).catch(() => { });
    return () => {
      cancelled = true;
      try { unsub?.(); } catch (_) { }
      unsub = null;
    };
  }

  // ----- Ephemeral Room Relay (/rooms/{room}) -----
  async function disconnect(bump = true) {
    if (bump) connectSeq++;
    const cur = active;
    active = null;
    if (!cur) return;
    try { cur.unsubPeers?.(); } catch (_) { }
    try { cur.unsubReqs?.(); } catch (_) { }
    try { cur.unsubPings?.(); } catch (_) { }
    try { cur.unsubDest?.(); } catch (_) { }
    try { cur.unsubConn?.(); } catch (_) { }
    try { await rtdbMod.onDisconnect(cur.peerRef).cancel(); } catch (_) { }
    try { await rtdbMod.remove(cur.peerRef); } catch (_) { }
    try { await rtdbMod.remove(cur.myPingRef); } catch (_) { }
    clearActiveConn(cur.id);
  }

  async function connect({ room, id, uid, name, avatar, onPeers, onLoc, onHide, onRequest, onPing, onDest, onConn, onError }) {
    const seq = ++connectSeq;
    await disconnect(false);
    if (seq !== connectSeq) return;
    if (!(await ensureDb())) throw new Error("Realtime Database is not configured.");
    if (seq !== connectSeq) return;
    // Immediately clean up an orphaned connection left by a hard reload (Cmd+Option+R) in this tab.
    const prevConn = readActiveConn();
    if (prevConn && prevConn.roomId === room && prevConn.connId !== id) {
      try { rtdbMod.remove(rtdbMod.ref(db, `rooms/${room}/peers/${prevConn.connId}`)).catch(() => { }); } catch (_) { }
    }
    saveActiveConn(room, id);
    const peersRef = rtdbMod.ref(db, `rooms/${room}/peers`);
    const peerRef = rtdbMod.ref(db, `rooms/${room}/peers/${id}`);
    const reqsRef = rtdbMod.ref(db, `rooms/${room}/requests`);
    const myPingRef = rtdbMod.ref(db, `rooms/${room}/pings/${uid}`);
    const destRef = rtdbMod.ref(db, `rooms/${room}/dest`);
    const connRef = rtdbMod.ref(db, ".info/connected");

    const state = {
      room, id, uid, peerRef, peersRef, reqsRef, myPingRef, destRef,
      name: String(name || "Friend").trim().slice(0, 40) || "Friend",
      avatar: avatar || null,
      sharing: false,
      connected: document.visibilityState === "visible",
      loc: null,
      lastLocs: new Map(),
      lastSharing: new Map(),
      seenReqs: new Set(),
      lastPingAt: 0
    };
    active = state;

    const writeSelf = async () => {
      if (active !== state) return;
      const payload = {
        uid,
        name: state.name,
        sharing: state.sharing,
        connected: state.connected,
        updatedAt: Date.now()
      };
      if (state.avatar) payload.avatar = state.avatar;
      if (state.sharing && state.loc) payload.loc = state.loc;
      try {
        await rtdbMod.onDisconnect(peerRef).remove();
        await rtdbMod.set(peerRef, payload);
      } catch (err) {
        onError?.(err?.message || "Could not join room.");
      }
    };
    state.writeSelf = writeSelf;

    state.unsubConn = rtdbMod.onValue(connRef, snap => {
      if (active !== state) return;
      const ok = !!snap.val();
      onConn?.(ok);
      if (ok) writeSelf();
    });

    state.unsubPeers = rtdbMod.onValue(peersRef, snap => {
      if (active !== state) return;
      const val = snap.val() || {};
      const list = [];
      for (const [pid, p] of Object.entries(val)) {
        if (!p || typeof p !== "object") continue;
        list.push({
          id: pid,
          uid: p.uid || null,
          name: p.name || "Friend",
          avatar: p.avatar || null,
          sharing: !!p.sharing,
          connected: p.connected !== false,
          updatedAt: typeof p.updatedAt === "number" ? p.updatedAt : 0,
          loc: p.loc || null
        });
        if (pid === id || (uid && p.uid === uid)) continue;
        const prevLoc = state.lastLocs.get(pid);
        const prevSharing = state.lastSharing.get(pid);
        if (p.sharing && typeof p.loc === "string" && p.loc !== prevLoc) {
          state.lastLocs.set(pid, p.loc);
          onLoc?.(pid, p.loc);
        } else if (prevSharing && !p.sharing) {
          state.lastLocs.delete(pid);
          onHide?.(pid);
        }
        state.lastSharing.set(pid, !!p.sharing);
      }
      onPeers?.(list);
    }, err => {
      onError?.(err?.message || "Room sync error.");
    });

    // Listen to incoming location-sharing nudges (minimal metadata only, no coordinates).
    state.unsubReqs = rtdbMod.onValue(reqsRef, snap => {
      if (active !== state) return;
      const val = snap.val() || {};
      const now = Date.now();
      for (const [reqId, r] of Object.entries(val)) {
        if (!r || r.toUid !== uid || state.seenReqs.has(reqId)) continue;
        state.seenReqs.add(reqId);
        if (now - (r.ts || 0) > 120000) {
          rtdbMod.remove(rtdbMod.ref(db, `rooms/${room}/requests/${reqId}`)).catch(() => { });
          continue;
        }
        onRequest?.({
          id: reqId,
          fromUid: r.fromUid,
          fromName: String(r.fromName || "Someone").slice(0, 40),
          ts: r.ts || now
        });
      }
    }, () => { });

    // Listen to on-demand refresh pings addressed to this user (zero coordinates).
    state.unsubPings = rtdbMod.onValue(myPingRef, snap => {
      if (active !== state) return;
      const p = snap.val();
      if (!p || !p.by || typeof p.at !== "number") return;
      if (p.at <= state.lastPingAt) return;
      state.lastPingAt = p.at;
      if (Date.now() - p.at > 15000) {
        rtdbMod.remove(myPingRef).catch(() => { });
        return;
      }
      onPing?.({ by: p.by, at: p.at });
    }, () => { });

    // Encrypted shared room destination (/rooms/{room}/dest): opaque { iv, ct, by, at } or null.
    state.unsubDest = rtdbMod.onValue(destRef, snap => {
      if (active !== state) return;
      const val = snap.val();
      if (val == null) { onDest?.(null); return; }
      if (typeof val !== "object") return;
      if (typeof val.iv !== "string" || typeof val.ct !== "string" || typeof val.by !== "string" || typeof val.at !== "number") return;
      onDest?.({ iv: val.iv, ct: val.ct, by: val.by, at: val.at });
    }, () => { });
  }

  async function sendLoc(blob) {
    if (!active || !rtdbMod) return;
    active.sharing = true;
    active.loc = blob;
    try {
      await rtdbMod.update(active.peerRef, { loc: blob, sharing: true, updatedAt: Date.now() });
    } catch (_) { }
  }

  async function sendHide() {
    if (!active || !rtdbMod) return;
    active.sharing = false;
    active.loc = null;
    try {
      await rtdbMod.update(active.peerRef, { loc: null, sharing: false, updatedAt: Date.now() });
    } catch (_) { }
  }

  async function sendConnected(isConnected) {
    if (!active || !rtdbMod) return;
    active.connected = !!isConnected;
    if (active.connected && active.writeSelf) {
      await active.writeSelf();
      return;
    }
    try {
      await rtdbMod.update(active.peerRef, { connected: false, updatedAt: Date.now() });
    } catch (_) { }
  }

  async function sendProfile({ name, avatar }) {
    if (!active || !rtdbMod) return;
    const patch = { updatedAt: Date.now() };
    if (typeof name === "string") {
      active.name = name.trim().slice(0, 40) || "Friend";
      patch.name = active.name;
    }
    if (avatar !== undefined) {
      active.avatar = avatar || null;
      patch.avatar = active.avatar;
    }
    try {
      await rtdbMod.update(active.peerRef, patch);
    } catch (_) { }
  }

  async function sendLocationRequest({ toUid }) {
    if (!active || !rtdbMod || !toUid || toUid === active.uid) return false;
    const reqId = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const reqRef = rtdbMod.ref(db, `rooms/${active.room}/requests/${reqId}`);
    try {
      await rtdbMod.set(reqRef, {
        fromUid: active.uid,
        fromName: active.name,
        toUid,
        ts: Date.now()
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function clearLocationRequest(reqId) {
    if (!active || !rtdbMod || !reqId) return;
    try {
      await rtdbMod.remove(rtdbMod.ref(db, `rooms/${active.room}/requests/${reqId}`));
    } catch (_) { }
  }

  async function sendRefreshPing(targetUid) {
    if (!active || !rtdbMod || !targetUid || targetUid === active.uid) return false;
    const pingRef = rtdbMod.ref(db, `rooms/${active.room}/pings/${targetUid}`);
    try {
      await rtdbMod.set(pingRef, {
        by: active.uid,
        at: rtdbMod.serverTimestamp()
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function clearRefreshPing() {
    if (!active || !rtdbMod) return;
    try {
      await rtdbMod.remove(active.myPingRef);
    } catch (_) { }
  }

  // Writes the encrypted meetup envelope { iv, ct, by, at } to /rooms/{room}/dest.
  async function setDestination(encryptedBlob) {
    if (!active || !rtdbMod || !encryptedBlob) return false;
    if (typeof encryptedBlob.iv !== "string" || typeof encryptedBlob.ct !== "string") return false;
    try {
      await rtdbMod.set(active.destRef, {
        iv: encryptedBlob.iv,
        ct: encryptedBlob.ct,
        by: active.uid,
        at: rtdbMod.serverTimestamp()
      });
      return true;
    } catch (err) {
      return false;
    }
  }

  // Explicitly removes the shared meetup; leaving a room never calls this.
  async function clearDestination() {
    if (!active || !rtdbMod) return false;
    try {
      await rtdbMod.remove(active.destRef);
      return true;
    } catch (err) {
      return false;
    }
  }

  window.DriftRelay = {
    isEnabled, connect, disconnect,
    sendLoc, sendHide, sendConnected, sendProfile,
    sendLocationRequest, clearLocationRequest,
    sendRefreshPing, clearRefreshPing,
    setDestination, clearDestination,
    startPresence, stopPresence, watchFriendPresence,
    resyncAfterPageShow
  };
})();
