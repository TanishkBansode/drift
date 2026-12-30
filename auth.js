// Drift Firebase Auth bridge (Google Sign-In).
// Loaded as an ES module so Drift stays zero-build with no bundler.
const FIREBASE_VERSION = "13.5.1";

const cfg = window.DRIFT_FIREBASE_CONFIG;
const configured = !!(cfg && typeof cfg === "object" && cfg.apiKey && cfg.authDomain && cfg.projectId);

let auth = null;
let firebaseApp = null;
let provider = null;
let modAuth = null;
let currentUser = null;
let ready = false;
const listeners = new Set();

function serializeUser(u) {
  if (!u) return null;
  return {
    uid: u.uid,
    displayName: u.displayName || "",
    email: u.email || "",
    photoURL: u.photoURL || ""
  };
}

function emit() {
  window.DriftAuth.user = currentUser;
  window.DriftAuth.ready = ready;
  for (const cb of listeners) {
    try { cb(currentUser, { configured, ready }); } catch (_) { }
  }
  window.dispatchEvent(new CustomEvent("drift-auth", {
    detail: { user: currentUser, configured, ready }
  }));
}

function friendlyError(err) {
  const code = err?.code || "";
  if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") return "";
  if (code === "auth/operation-not-allowed") return "Enable Google Sign-In in Firebase Console → Authentication → Sign-in method.";
  if (code === "auth/unauthorized-domain") return `Add "${location.hostname}" to Firebase Console → Authentication → Settings → Authorized domains.`;
  if (code === "auth/network-request-failed") return "Network error while signing in. Check your connection and try again.";
  return err?.message || "Could not sign in with Google.";
}

const api = {
  configured,
  firebaseVersion: FIREBASE_VERSION,
  getApp: () => firebaseApp,
  ready: false,
  user: null,
  onAuth(cb) {
    listeners.add(cb);
    if (ready) {
      try { cb(currentUser, { configured, ready }); } catch (_) { }
    }
    return () => listeners.delete(cb);
  },
  async signIn() {
    if (!configured || !auth || !provider || !modAuth) {
      throw new Error("Firebase is not configured yet.");
    }
    try {
      const res = await modAuth.signInWithPopup(auth, provider);
      return serializeUser(res.user);
    } catch (err) {
      if (err?.code === "auth/popup-blocked") {
        await modAuth.signInWithRedirect(auth, provider);
        return null;
      }
      const msg = friendlyError(err);
      if (!msg) return null;
      throw new Error(msg);
    }
  },
  async signOut() {
    if (!auth || !modAuth) return;
    await modAuth.signOut(auth);
  },
  async updateDisplayName(name) {
    if (!auth?.currentUser || !modAuth) return;
    try {
      await modAuth.updateProfile(auth.currentUser, { displayName: String(name || "").trim().slice(0, 40) });
      currentUser = serializeUser(auth.currentUser);
      emit();
    } catch (_) { /* local profile still saved */ }
  }
};

window.DriftAuth = api;

if (!configured) {
  ready = true;
  emit();
} else {
  (async () => {
    try {
      const [appMod, authMod] = await Promise.all([
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`),
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js`)
      ]);
      modAuth = authMod;
      const app = appMod.initializeApp(cfg);
      firebaseApp = app;
      auth = authMod.getAuth(app);
      provider = new authMod.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      authMod.getRedirectResult(auth).catch(() => { });
      authMod.onAuthStateChanged(auth, (u) => {
        currentUser = serializeUser(u);
        ready = true;
        emit();
      });
    } catch (err) {
      ready = true;
      api.initError = friendlyError(err) || "Failed to load Firebase Authentication.";
      emit();
    }
  })();
}
