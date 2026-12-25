const CACHE = "shashlichnaya-v2";
const SHELL = [
  "/", "/index.html", "/manifest.webmanifest",
  "/assets/mascot.png", "/assets/qr-menu.png", "/assets/icon-192.png", "/assets/icon-512.png",
  "/assets/food/hero.jpg", "/assets/food/set.jpg", "/assets/food/lyulya.jpg",
  "/assets/food/shaurma.jpg", "/assets/food/ryba.jpg", "/assets/food/stoly.jpg",
  "/assets/food/napitki.jpg"
];
self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.pathname.startsWith("/api/")) return; // API — только сеть
  e.respondWith(
    caches.match(e.request).then(hit =>
      hit || fetch(e.request).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      }).catch(() => caches.match("/index.html"))
    )
  );
});
