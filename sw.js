// Rede primeiro (sempre a versão mais nova), cache quando estiver sem internet.
const CACHE = 'camera-v4';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'render.js', 'store.js', 'portrait.js', 'clap.js', 'gallery.js', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-512.png'];
// Biblioteca e modelo do Retrato: endereços com versão fixa, então o cache vale para sempre.
const LIBS = 'libs-1';
const isLib = u => u.startsWith('https://cdn.jsdelivr.net/npm/@mediapipe/') || u.startsWith('https://storage.googleapis.com/mediapipe-models/');
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('camera-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  if (e.request.method === 'GET' && isLib(e.request.url)) {
    e.respondWith(caches.open(LIBS).then(async c => {
      const hit = await c.match(e.request.url);
      if (hit) return hit;
      const r = await fetch(e.request.url, { mode: 'cors', credentials: 'omit' });
      if (r.ok) e.waitUntil(c.put(e.request.url, r.clone()));
      return r;
    }));
    return;
  }
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});
