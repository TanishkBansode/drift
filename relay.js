// Drift serverless relay backed by Firebase Realtime Database.
// Carries ONLY opaque AES-256-GCM ciphertext blobs (`loc`) for location + notes,
// and minimal nudge metadata (`requests`: fromUid, fromName, toUid, ts).
(() => {
  let rtdbMod = null;
  let db = null;
  let active = null;
  let connectSeq = 0;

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

  async function disconnect(bump = true) {
    if (bump) connectSeq++;
    const cur = active;
    active = null;
    if (!cur) return;
    try { cur.unsubPeers?.(); } catch (_) { }
    try { cur.unsubReqs?.(); } catch (_) { }
    try { cur.unsubConn?.(); } catch (_) { }
    try { await rtdbMod.onDisconnect(cur.peerRef).cancel(); } catch (_) { }
    try { await rtdbMod.remove(cur.peerRef); } catch (_) { }
  }

  async function connect({ room, id, uid, name, avatar, onPeers, onLoc, onHide, onRequest, onConn, onError }) {
    const seq = ++connectSeq;
    await disconnect(false);
    if (seq !== connectSeq) return;
    if (!(await ensureDb())) throw new Error("Realtime Database is not configured.");
    if (seq !== connectSeq) return;
    const peersRef = rtdbMod.ref(db, `rooms/${room}/peers`);
    const peerRef = rtdbMod.ref(db, `rooms/${room}/peers/${id}`);
    const reqsRef = rtdbMod.ref(db, `rooms/${room}/requests`);
    const connRef = rtdbMod.ref(db, ".info/connected");

    const state = {
      room, id, uid, peerRef, peersRef, reqsRef,
      name: String(name || "Friend").trim().slice(0, 40) || "Friend",
      avatar: avatar || null,
      sharing: false,
      loc: null,
      lastLocs: new Map(),
      lastSharing: new Map(),
      seenReqs: new Set()
    };
    active = state;

    const writeSelf = async () => {
      if (active !== state) return;
      const payload = {
        uid,
        name: state.name,
        sharing: state.sharing,
        connected: true,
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
          loc: p.loc || null
        });
        if (pid === id) continue;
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
        // Clean up stale (>2m) nudges automatically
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

  window.DriftRelay = {
    isEnabled, connect, disconnect,
    sendLoc, sendHide, sendProfile,
    sendLocationRequest, clearLocationRequest
  };
})();
