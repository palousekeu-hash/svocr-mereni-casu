// Service worker: aplikace se načte i bez signálu.
const CACHE = 'svm-v0.5.0';
const FILES = ['./', 'index.html', 'css/app.css', 'css/tv.css', 'fonts/bc-latin-600.woff2', 'fonts/bc-latin-ext-600.woff2', 'fonts/bc-latin-700.woff2', 'fonts/bc-latin-ext-700.woff2', 'fonts/bc-latin-800.woff2', 'fonts/bc-latin-ext-800.woff2', 'fonts/b-latin-500.woff2', 'fonts/b-latin-ext-500.woff2', 'js/app.js', 'js/core.js', 'manifest.webmanifest', 'icons/svocr-logo.svg', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // server (Apps Script) jde vždy po síti
  // network-first: s internetem vždy nejnovější verze, bez něj z cache
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});
