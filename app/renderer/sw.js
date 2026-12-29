/*
 * SWARM OS service worker: makes the web app installable and lets it open
 * offline. Network first, so a new deploy is picked up on the next load; the
 * cached app stands in when the network is gone, the server fails (5xx) or it
 * takes longer than 8 seconds. Only the real app is ever cached (a sign-in or
 * error page lacks its marker), and never an address with a query, which can
 * hold a sign-in code. API and bridge traffic is never cached.
 */
const CACHE = "swarm-os-shell-v2";
const MARK = '<meta name="swarm-os" content="app">';
const SHELL = ["manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];
const SLOW_MS = 8000;

async function keepApp(r) {
  if (!r.ok || r.type !== "basic" || r.redirected) return false;
  const copy = r.clone();
  if (!(await r.text()).slice(0, 4000).includes(MARK)) return false;
  await (await caches.open(CACHE)).put("./", copy);
  return true;
}
self.addEventListener("install", (e) => {
  // Without a good copy of the app the old worker, and its copy, stay in charge.
  e.waitUntil(fetch("./", { cache: "no-store" }).then(keepApp).then(async (ok) => {
    if (!ok) throw new Error("the app page did not load");
    await (await caches.open(CACHE)).addAll(SHELL);
    return self.skipWaiting();
  }));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

function page(e, u) {
  const net = fetch(e.request).then((r) => { if (!u.search) e.waitUntil(keepApp(r.clone()).catch(() => {})); return r; });
  const saved = () => caches.open(CACHE).then((c) => c.match("./"));
  const slow = new Promise((done) => setTimeout(done, SLOW_MS, null));
  e.waitUntil(net.catch(() => {}));
  return Promise.race([net, slow]).then(
    async (r) => (r && r.status < 500 ? r : (await saved()) || net),
    async (err) => { const r = await saved(); if (r) return r; throw err; }
  );
}
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== self.location.origin) return;
  if (u.pathname.startsWith("/v1/") || u.pathname.startsWith("/api/")) return;
  if (e.request.mode === "navigate") return e.respondWith(page(e, u));
  // The app's own files: icons, manifest and the vendored terminal.
  if (u.search || !/\/(?:icons|vendor)\/|\/manifest\.webmanifest$/.test(u.pathname)) return;
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        if (r.ok && r.type === "basic" && !r.redirected && !/text\/html/.test(r.headers.get("content-type") || "")) {
          const copy = r.clone();
          e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy)));
        }
        return r;
      })
      .catch(() => caches.match(e.request).then((r) => r || Response.error()))
  );
});
