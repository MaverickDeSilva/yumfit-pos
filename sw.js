// Keeps the POS opening when the signal drops. Sales data is not handled here.
const CACHE = "yumfit-pos-2";
const SHELL = ["./", "styles.css", "config.js", "app.js", "vendor/supabase.js", "fonts/montserrat.woff2",
  "manifest.webmanifest", "img/logo.webp", "img/logo-ink.webp", "img/qr.png", "img/mark.webp", "img/icon-192.png",
  "img/caesar-salad.webp", "img/chipotle-wrap.webp", "img/paneer-wrap.webp", "img/california-sourdough.webp",
  "img/greek-bowl.webp", "img/mexican-bowl.webp", "img/mango-prawn-bowl.webp", "img/fudge-brownie.webp"];

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("yumfit-pos-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Newest version when the network answers within 3 seconds, saved copy otherwise.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = e.request.mode === "navigate" ? "./" : e.request;
    const saved = await cache.match(key, { ignoreSearch: true });
    const fresh = fetch(e.request).then((res) => {
      if (res.ok) cache.put(key, res.clone());
      return res;
    });
    if (!saved) return fresh;
    fresh.catch(() => {});
    const slow = new Promise((r) => setTimeout(r, 3000, saved));
    return Promise.race([fresh.then((res) => (res.ok ? res : saved)), slow]).catch(() => saved);
  })());
});
