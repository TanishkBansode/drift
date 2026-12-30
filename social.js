// Drift social layer: Firestore profiles, friendCodes, friendships, and E2EE room invites.
// Private ECDH P-256 CryptoKey is non-extractable and stored strictly in IndexedDB
// (never localStorage, never Firebase). Plaintext room keys never touch Firebase.
(() => {
  const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const CODE_RE = /^[A-Z2-9]{8}$/;
  const DATA_AVATAR_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
  const INVITE_TTL_MS = 3600000; // 1 hour
  const IDB_NAME = "drift-keys";
  const IDB_STORE = "ecdh";
  const _enc = new TextEncoder(), _dec = new TextDecoder();

  function b64urlEncode(bytes) {
    let s = "";
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
    return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  }
  function b64urlDecode(str) {
    let s = String(str).replaceAll("-", "+").replaceAll("_", "/");
    while (s.length % 4) s += "=";
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function sanitizeAvatar(raw) {
    if (typeof raw !== "string" || !raw) return null;
    if (raw.startsWith("data:")) return raw.length <= 16000 && DATA_AVATAR_RE.test(raw) ? raw : null;
    if (raw.length > 512) return null;
    try { return new URL(raw).protocol === "https:" ? raw : null; } catch { return null; }
  }
  function genFriendCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    return [...bytes].map(b => CODE_CHARS[b % CODE_CHARS.length]).join("");
  }
  function formatCode(code) {
    const c = String(code || "").toUpperCase().replace(/[^A-Z2-9]/g, "");
    return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
  }
  function normalizeCode(raw) {
    return String(raw || "").toUpperCase().replace(/[^A-Z2-9]/g, "").slice(0, 8);
  }
  function pairId(a, b) { return a < b ? `${a}_${b}` : `${b}_${a}`; }

  // ----- IndexedDB storage for non-extractable private CryptoKey -----
  function openKeyDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) {
          req.result.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGet(key) {
    const idb = await openKeyDB();
    return new Promise((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbPut(key, val) {
    const idb = await openKeyDB();
    return new Promise((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, "readwrite");
      const req = tx.objectStore(IDB_STORE).put(val, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }
  async function fingerprintSpki(spkiBytes) {
    const digest = await crypto.subtle.digest("SHA-256", spkiBytes);
    return [...new Uint8Array(digest).slice(0, 8)].map(b => b.toString(16).padStart(2, "0")).join("");
  }
  async function generateAndStoreKeypair(myUid) {
    // Non-extractable private key!
    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const spki = await crypto.subtle.exportKey("spki", kp.publicKey);
    const pubB64 = b64urlEncode(spki);
    const keyId = await fingerprintSpki(spki);
    const record = { pubB64, keyId, privKey: kp.privateKey };
    try { await idbPut(myUid, record); } catch (_) { }
    try { localStorage.removeItem(`drift:ecdh:${myUid}`); } catch (_) { }
    return record;
  }
  async function getOrCreateKeypair(myUid) {
    // Wipe any legacy extractable JWK from localStorage immediately.
    try { localStorage.removeItem(`drift:ecdh:${myUid}`); } catch (_) { }
    try {
      const saved = await idbGet(myUid);
      if (saved?.pubB64 && saved?.keyId && saved?.privKey instanceof CryptoKey) {
        return saved;
      }
    } catch (_) { }
    return generateAndStoreKeypair(myUid);
  }

  async function deriveInviteAesKey(privKey, peerPubB64, infoStr) {
    const peerPub = await crypto.subtle.importKey("spki", b64urlDecode(peerPubB64), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: peerPub }, privKey, 256);
    const base = await crypto.subtle.importKey("raw", bits, { name: "HKDF" }, false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: _enc.encode(infoStr) },
      base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
    );
  }
  async function encryptRoomInvite(payload, recipientPubB64, fromUid, toUid) {
    const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const senderPubKey = b64urlEncode(await crypto.subtle.exportKey("spki", eph.publicKey));
    const aes = await deriveInviteAesKey(eph.privateKey, recipientPubB64, `drift-invite-v1:${fromUid}:${toUid}`);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, _enc.encode(JSON.stringify(payload)));
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv); out.set(new Uint8Array(ct), 12);
    return { senderPubKey, encryptedRoom: b64urlEncode(out) };
  }
  async function decryptRoomInvite(encryptedRoom, senderPubKey, privKey, fromUid, toUid) {
    const raw = b64urlDecode(encryptedRoom);
    if (raw.length < 12 + 16 + 2) throw new Error("Short invite payload");
    const aes = await deriveInviteAesKey(privKey, senderPubKey, `drift-invite-v1:${fromUid}:${toUid}`);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, aes, raw.slice(12));
    return JSON.parse(_dec.decode(pt));
  }

  // ----- state -----
  let fs = null, db = null, uid = null, myKeypair = null, myProfile = null;
  let unsubs = [];

  const friendships = new Map();
  const userCache = new Map();
  const friendPresence = new Map(); // uid -> { online, lastSeenMs }
  const presenceUnsubs = new Map(); // uid -> unsub()
  const incomingInvites = new Map();
  const rawPendingInvites = new Map();
  const dismissedInvites = new Set();
  const sentInviteDocIds = new Set(); // tracked so we can delete on room leave / stop sharing

  function emit() {
    window.dispatchEvent(new CustomEvent("drift-social"));
  }
  function clearPresenceListeners() {
    for (const u of presenceUnsubs.values()) { try { u(); } catch (_) { } }
    presenceUnsubs.clear();
    friendPresence.clear();
  }
  function syncFriendPresenceListeners() {
    if (!uid || !window.DriftRelay?.watchFriendPresence) {
      clearPresenceListeners();
      return;
    }
    const acceptedUids = new Set();
    for (const rel of friendships.values()) {
      if (rel.status === "accepted") acceptedUids.add(rel.otherUid);
    }
    for (const [fUid, unsub] of [...presenceUnsubs.entries()]) {
      if (!acceptedUids.has(fUid)) {
        try { unsub(); } catch (_) { }
        presenceUnsubs.delete(fUid);
        friendPresence.delete(fUid);
      }
    }
    for (const fUid of acceptedUids) {
      if (presenceUnsubs.has(fUid)) continue;
      const unsub = window.DriftRelay.watchFriendPresence(fUid, st => {
        if (!uid) return;
        const prev = friendPresence.get(fUid);
        friendPresence.set(fUid, st);
        if (!prev || prev.online !== st.online) emit();
      });
      presenceUnsubs.set(fUid, unsub);
    }
  }
  function clearState() {
    for (const u of unsubs) { try { u(); } catch (_) { } }
    unsubs = [];
    clearPresenceListeners();
    window.DriftRelay?.stopPresence?.();
    uid = null; myKeypair = null; myProfile = null;
    friendships.clear();
    userCache.clear();
    incomingInvites.clear();
    rawPendingInvites.clear();
    sentInviteDocIds.clear();
    emit();
  }

  function tsToMs(v) {
    if (!v) return 0;
    if (typeof v.toMillis === "function") return v.toMillis();
    if (typeof v.seconds === "number") return v.seconds * 1000;
    return Number(v) || 0;
  }
  function isOnline(targetUid) {
    return !!friendPresence.get(targetUid)?.online;
  }

  async function ensureFirestore() {
    if (db && fs) return true;
    const app = window.DriftAuth?.getApp?.();
    if (!app) return false;
    const ver = window.DriftAuth?.firebaseVersion || "13.5.1";
    const mod = await import(`https://www.gstatic.com/firebasejs/${ver}/firebase-firestore.js`);
    fs = mod;
    db = mod.getFirestore(app);
    return true;
  }

  async function processPendingInvites(myUid) {
    if (uid !== myUid || !myKeypair) return;
    const now = Date.now();
    const nextIds = new Set();
    for (const [id, d] of rawPendingInvites) {
      if (d.status !== "pending" || dismissedInvites.has(id)) continue;
      const expMs = tsToMs(d.expiresAt);
      if (expMs && expMs <= now) {
        rawPendingInvites.delete(id);
        fs.deleteDoc(fs.doc(db, "invites", id)).catch(() => { });
        continue;
      }
      const rel = friendships.get(d.fromUid);
      if (!rel || rel.status !== "accepted") continue;
      // If addressed to an older keyId, discard cleanly
      if (d.recipientKeyId && myKeypair.keyId && d.recipientKeyId !== myKeypair.keyId) {
        rawPendingInvites.delete(id);
        fs.deleteDoc(fs.doc(db, "invites", id)).catch(() => { });
        continue;
      }
      nextIds.add(id);
      if (incomingInvites.has(id)) continue;
      try {
        const payload = await decryptRoomInvite(d.encryptedRoom, d.senderPubKey, myKeypair.privKey, d.fromUid, myUid);
        if (!payload?.roomCode || !payload?.roomSecret) {
          throw new Error("Invalid invite payload");
        }
        const prof = await fetchUserProfile(d.fromUid);
        incomingInvites.set(id, {
          id,
          fromUid: d.fromUid,
          fromName: prof?.displayName || String(d.fromName || "Friend").slice(0, 40),
          fromAvatar: sanitizeAvatar(prof?.avatar || d.fromAvatar),
          roomCode: String(payload.roomCode).toUpperCase(),
          roomSecret: String(payload.roomSecret),
          expiresAtMs: expMs || (now + INVITE_TTL_MS)
        });
      } catch (_) {
        // Undecryptable invite (device switch / cleared storage) — delete silently
        rawPendingInvites.delete(id);
        fs.deleteDoc(fs.doc(db, "invites", id)).catch(() => { });
      }
    }
    for (const id of [...incomingInvites.keys()]) {
      if (!nextIds.has(id)) incomingInvites.delete(id);
    }
  }

  async function claimFriendCode(ownerUid) {
    for (let i = 0; i < 6; i++) {
      const code = genFriendCode();
      const ref = fs.doc(db, "friendCodes", code);
      try {
        await fs.setDoc(ref, { uid: ownerUid, createdAt: fs.serverTimestamp() });
        return code;
      } catch (err) {
        if (i === 5) throw err;
      }
    }
    throw new Error("Could not allocate friend code.");
  }

  async function fetchUserProfile(targetUid, force = false) {
    if (!db || !fs || !targetUid) return null;
    const existing = userCache.get(targetUid);
    if (!force && existing && Date.now() - (existing._fetchedAt || 0) < 30000) return existing;
    try {
      const snap = await fs.getDoc(fs.doc(db, "users", targetUid));
      if (!snap.exists()) return null;
      const d = snap.data();
      const entry = {
        uid: d.uid || targetUid,
        displayName: String(d.displayName || "Friend").slice(0, 40),
        avatar: sanitizeAvatar(d.avatar),
        friendCode: String(d.friendCode || ""),
        publicKey: String(d.publicKey || ""),
        keyId: String(d.keyId || ""),
        lastSeenMs: tsToMs(d.lastSeen),
        _fetchedAt: Date.now()
      };
      userCache.set(targetUid, entry);
      return entry;
    } catch (_) { return existing || null; }
  }

  async function refreshFriendProfiles() {
    if (!uid || !db) return;
    const ids = [...friendships.keys()];
    if (!ids.length) return;
    await Promise.all(ids.map(id => fetchUserProfile(id, true)));
    emit();
  }

  async function initForUser(authUser, localProfile) {
    if (!authUser?.uid || !crypto.subtle) { clearState(); return null; }
    if (uid === authUser.uid && myProfile) return myProfile;
    clearState();
    if (!(await ensureFirestore())) return null;
    const myUid = authUser.uid;
    uid = myUid;
    myKeypair = await getOrCreateKeypair(myUid);

    const userRef = fs.doc(db, "users", myUid);
    const snap = await fs.getDoc(userRef).catch(() => null);
    let existing = snap?.exists() ? snap.data() : null;

    if (!existing) {
      const friendCode = await claimFriendCode(myUid);
      const displayName = (localProfile?.name || authUser.displayName || authUser.email?.split("@")[0] || "Friend").trim().slice(0, 40) || "Friend";
      const avatar = sanitizeAvatar(localProfile?.avatar !== undefined ? localProfile.avatar : authUser.photoURL);
      const docData = {
        uid: myUid,
        displayName,
        avatar,
        friendCode,
        publicKey: myKeypair.pubB64,
        keyId: myKeypair.keyId,
        lastSeen: fs.serverTimestamp(),
        updatedAt: fs.serverTimestamp()
      };
      await fs.setDoc(userRef, docData);
      myProfile = { uid: myUid, displayName, avatar, friendCode, publicKey: myKeypair.pubB64, keyId: myKeypair.keyId };
    } else {
      const displayName = String(existing.displayName || authUser.displayName || "Friend").trim().slice(0, 40) || "Friend";
      const avatar = sanitizeAvatar(existing.avatar);
      const friendCode = String(existing.friendCode || "");
      myProfile = { uid: myUid, displayName, avatar, friendCode, publicKey: myKeypair.pubB64, keyId: myKeypair.keyId };
      const patch = { lastSeen: fs.serverTimestamp(), updatedAt: fs.serverTimestamp() };
      if (existing.publicKey !== myKeypair.pubB64) patch.publicKey = myKeypair.pubB64;
      if (existing.keyId !== myKeypair.keyId) patch.keyId = myKeypair.keyId;
      fs.updateDoc(userRef, patch).catch(() => { });
    }

    const qFriends = fs.query(fs.collection(db, "friendships"), fs.where("users", "array-contains", myUid));
    unsubs.push(fs.onSnapshot(qFriends, async (snap2) => {
      if (uid !== myUid) return;
      friendships.clear();
      const fetchList = [];
      snap2.forEach(docSnap => {
        const d = docSnap.data();
        const other = (d.users || []).find(x => x !== myUid);
        if (!other) return;
        friendships.set(other, {
          pairId: docSnap.id,
          users: d.users,
          requestedBy: d.requestedBy,
          status: d.status,
          otherUid: other
        });
        fetchList.push(fetchUserProfile(other));
      });
      if (fetchList.length) await Promise.all(fetchList);
      syncFriendPresenceListeners();
      await processPendingInvites(myUid);
      if (uid === myUid) emit();
    }, () => { }));

    const qInvites = fs.query(fs.collection(db, "invites"), fs.where("toUid", "==", myUid));
    unsubs.push(fs.onSnapshot(qInvites, async (snap2) => {
      if (uid !== myUid) return;
      rawPendingInvites.clear();
      for (const docSnap of snap2.docs) {
        const d = docSnap.data();
        if (d.status === "pending" && !dismissedInvites.has(docSnap.id)) {
          rawPendingInvites.set(docSnap.id, d);
        }
      }
      await processPendingInvites(myUid);
      if (uid === myUid) emit();
    }, () => { }));

    window.DriftRelay?.startPresence?.(myUid);
    emit();
    return myProfile;
  }

  async function saveProfile({ displayName, avatar }) {
    if (!uid || !myProfile || !db || !fs) return null;
    const cleanName = String(displayName || "").trim().slice(0, 40);
    if (!cleanName) return null;
    const cleanAvatar = sanitizeAvatar(avatar);
    await fs.updateDoc(fs.doc(db, "users", uid), {
      displayName: cleanName,
      avatar: cleanAvatar,
      publicKey: myKeypair.pubB64,
      keyId: myKeypair.keyId,
      lastSeen: fs.serverTimestamp(),
      updatedAt: fs.serverTimestamp()
    });
    myProfile = { ...myProfile, displayName: cleanName, avatar: cleanAvatar };
    emit();
    return myProfile;
  }

  function statusWith(otherUid) {
    if (!otherUid || otherUid === uid) return "self";
    const rel = friendships.get(otherUid);
    if (!rel) return "none";
    if (rel.status === "accepted") return "accepted";
    return rel.requestedBy === uid ? "outgoing" : "incoming";
  }

  async function sendFriendRequest(targetUid) {
    if (!uid || !db || !fs || !targetUid || targetUid === uid) throw new Error("Cannot add this user.");
    const existing = friendships.get(targetUid);
    if (existing) return existing.status;
    const id = pairId(uid, targetUid);
    const users = uid < targetUid ? [uid, targetUid] : [targetUid, uid];
    await fs.setDoc(fs.doc(db, "friendships", id), {
      users,
      requestedBy: uid,
      status: "pending",
      createdAt: fs.serverTimestamp(),
      updatedAt: fs.serverTimestamp()
    });
    return "pending";
  }

  async function addByFriendCode(rawCode) {
    if (!uid || !db || !fs) throw new Error("Sign in first.");
    const code = normalizeCode(rawCode);
    if (!CODE_RE.test(code)) throw new Error("Enter an 8-character friend code.");
    if (myProfile?.friendCode === code) throw new Error("That's your own friend code.");
    const snap = await fs.getDoc(fs.doc(db, "friendCodes", code));
    if (!snap.exists()) throw new Error("No user found with that code.");
    const targetUid = snap.data().uid;
    if (!targetUid || targetUid === uid) throw new Error("That's your own friend code.");
    const cur = statusWith(targetUid);
    if (cur === "accepted") throw new Error("You're already friends.");
    if (cur === "outgoing") throw new Error("Friend request already sent.");
    if (cur === "incoming") {
      await acceptFriendRequest(targetUid);
      const prof = await fetchUserProfile(targetUid);
      return { status: "accepted", name: prof?.displayName || "Friend" };
    }
    await sendFriendRequest(targetUid);
    const prof = await fetchUserProfile(targetUid);
    return { status: "pending", name: prof?.displayName || "Friend" };
  }

  async function acceptFriendRequest(otherUid) {
    if (!uid || !db || !fs) return;
    await fs.updateDoc(fs.doc(db, "friendships", pairId(uid, otherUid)), {
      status: "accepted",
      updatedAt: fs.serverTimestamp()
    });
  }

  async function removeFriendship(otherUid) {
    if (!uid || !db || !fs) return;
    await fs.deleteDoc(fs.doc(db, "friendships", pairId(uid, otherUid)));
  }

  async function sendRoomInvite(toUid, roomCode, roomSecret) {
    if (!uid || !myProfile || !db || !fs) throw new Error("Sign in first.");
    if (statusWith(toUid) !== "accepted") throw new Error("Add them as a friend first.");
    const rec = await fetchUserProfile(toUid, true);
    const online = isOnline(toUid);
    // Strict zero-knowledge fallback: if recipient has no published public key,
    // never write plaintext room key to Firebase — hand back manual link flow.
    if (!rec?.publicKey) {
      return { status: "no_key", online };
    }
    const { senderPubKey, encryptedRoom } = await encryptRoomInvite(
      { roomCode: String(roomCode).toUpperCase(), roomSecret: String(roomSecret) },
      rec.publicKey,
      uid,
      toUid
    );
    const now = Date.now();
    const docData = {
      fromUid: uid,
      toUid,
      fromName: myProfile.displayName,
      fromAvatar: sanitizeAvatar(myProfile.avatar),
      encryptedRoom,
      senderPubKey,
      status: "pending",
      createdAt: fs.Timestamp.fromMillis(now),
      expiresAt: fs.Timestamp.fromMillis(now + INVITE_TTL_MS)
    };
    if (rec.keyId) docData.recipientKeyId = rec.keyId;
    const ref = await fs.addDoc(fs.collection(db, "invites"), docData);
    sentInviteDocIds.add(ref.id);
    return { status: "sent", online, inviteId: ref.id };
  }

  async function cleanupSentInvites() {
    if (!db || !fs || !sentInviteDocIds.size) return;
    const ids = [...sentInviteDocIds];
    sentInviteDocIds.clear();
    await Promise.all(ids.map(id => fs.deleteDoc(fs.doc(db, "invites", id)).catch(() => { })));
  }

  function dismissInviteLocal(inviteId) {
    dismissedInvites.add(inviteId);
    rawPendingInvites.delete(inviteId);
    incomingInvites.delete(inviteId);
    emit();
  }
  async function respondToInvite(inviteId, status) {
    dismissInviteLocal(inviteId);
    if (!db || !fs) return;
    try {
      await fs.deleteDoc(fs.doc(db, "invites", inviteId));
    } catch (_) {
      try { await fs.updateDoc(fs.doc(db, "invites", inviteId), { status }); } catch (__) { }
    }
  }

  function getSnapshot() {
    const requests = [], online = [], offline = [];
    for (const rel of friendships.values()) {
      const p = userCache.get(rel.otherUid) || { uid: rel.otherUid, displayName: "Friend", avatar: null, lastSeenMs: 0 };
      const item = {
        uid: rel.otherUid,
        displayName: p.displayName || "Friend",
        avatar: p.avatar || null,
        online: isOnline(rel.otherUid),
        hasKey: !!p.publicKey
      };
      if (rel.status === "pending" && rel.requestedBy !== uid) requests.push(item);
      else if (rel.status === "accepted") {
        if (item.online) online.push(item);
        else offline.push(item);
      }
    }
    const byName = (a, b) => a.displayName.localeCompare(b.displayName);
    requests.sort(byName);
    online.sort(byName);
    offline.sort(byName);
    const now = Date.now();
    const invites = [...incomingInvites.values()].filter(inv => inv.expiresAtMs > now).sort((a, b) => b.expiresAtMs - a.expiresAtMs);
    return {
      ready: !!myProfile,
      profile: myProfile,
      friendCode: myProfile?.friendCode || "",
      friendCodeFormatted: formatCode(myProfile?.friendCode || ""),
      requests,
      online,
      offline,
      invites
    };
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && uid) {
      refreshFriendProfiles();
    }
  });

  window.DriftSocial = {
    initForUser,
    clear: clearState,
    saveProfile,
    statusWith,
    sendFriendRequest,
    addByFriendCode,
    acceptFriendRequest,
    removeFriendship,
    sendRoomInvite,
    cleanupSentInvites,
    dismissInviteLocal,
    respondToInvite,
    getSnapshot,
    formatCode
  };
})();
