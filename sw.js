// Drift Service Worker: Network-First for HTML/JS/navigation so users always
// receive the latest deployment when online, falling back to cache only offline.
const CACHE = "drift-shell-v22";
const SHELL = [
  "/",
  "/index.html",
  "/app.js",
  "/auth.js",
  "/social.js",
  "/relay.js",
  "/router-worker.js",
  "/search-worker.js",
  "/config.js",
  "/manifest.json",
  "/favicon.svg",
  "/icon-180.png",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/search-data/NOTICE.txt",
  "/search-data/CDLA-Permissive-2.0.txt",
  "/search-data/Apache-2.0.txt",
  "/search-data/CC0-1.0.txt",
  "/search-data/Foursquare-NOTICE.txt"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(
        SHELL.map((url) =>
          fetch(new Request(url, { cache: "reload" }))
            .then((res) => (res.ok ? cache.put(url, res) : null))
            .catch(() => null)
        )
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Never intercept cross-origin requests (Firebase, Google Auth, OpenFreeMap, CDNs)
  if (url.origin !== self.location.origin) return;
  // Never intercept Firebase Auth redirect handlers or WebSocket endpoint
  if (url.pathname.startsWith("/__/auth/") || url.pathname === "/ws") return;

  // Static icons: cache-first
  if (/\.(png|svg)$/i.test(url.pathname)) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone()));
        return res;
      }))
    );
    return;
  }

  // Versioned local search data + license/notice: cache-first (fetched lazily by
  // the search worker; the request URL never contains search query text).
  if (url.pathname.startsWith("/search-data/")) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone()));
        return res;
      }).catch(() =>
        new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } })
      ))
    );
    return;
  }

  // Navigation / HTML / JS / manifest: strict Network-First with cache fallback when offline
  const isNav = req.mode === "navigate";
  event.respondWith(
    fetch(isNav ? new Request(req.url, { cache: "no-store" }) : req, { cache: "no-store" })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          const navCopy = isNav ? res.clone() : null;
          caches.open(CACHE).then((c) => {
            c.put(req, copy);
            if (navCopy) c.put("/index.html", navCopy);
          });
        }
        return res;
      })
      .catch(() =>
        caches.match(req)
          .then((hit) => hit || (isNav ? caches.match("/index.html") : undefined))
          .then((res) => res || new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } }))
      )
  );
});
