// Ao publicar, troque o número da versão em: index.html, app.js, gallery.js (?v=) e CACHE abaixo.
// Rede primeiro (sempre a versão mais nova), cache quando estiver sem internet.
const CACHE = 'camera-v15';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'render.js', 'store.js', 'portrait.js', 'clap.js', 'natural.js', 'gallery.js', 'media.js', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-512.png'];
// Biblioteca e modelo do Retrato: endereços com versão fixa, então o cache vale para sempre.
const LIBS = 'libs-1';
const isLib = u => u.startsWith('https://cdn.jsdelivr.net/npm/@mediapipe/') || u.startsWith('https://storage.googleapis.com/mediapipe-models/');
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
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
  // no-cache: pergunta ao servidor se mudou, em vez de usar a cópia de até 10 min do navegador
  e.respondWith(fetch(e.request.url, { cache: 'no-cache' }).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});
