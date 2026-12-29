// Primero la red, para tener siempre la última versión; la copia guardada solo se usa sin internet.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copia = r.clone(); caches.open("etiquetas").then(c => c.put(e.request, copia)); }
    return r;
  }).catch(() => caches.match(e.request)));
});
