// Novarea — Canteen Access & Meal Control — Service Worker (offline PWA)
const CACHE_NAME = 'ntb-canteen-v79';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './assets/core.js',
  './assets/tests.js',
  './assets/supabase-config.js',
  './assets/logo-novarea.png',
  './assets/logo-novarea-white.png',
  './assets/emblem.png',
  './assets/letterhead-top.png',
  './assets/letterhead-bottom.png',
  './assets/vendor/supabase.js',
  './assets/vendor/exceljs.min.js',
  './assets/vendor/qrcode.min.js',
  './assets/vendor/html5-qrcode.min.js',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png'
];
const SHELL_URLS = new Set(APP_SHELL.map((f) => new URL(f, self.location).href));

// All or nothing: if one file is missing (connection cut), the install fails, the version already
// on the device stays in place with all its files, and the browser tries again at the next opening.
// 'no-cache' = ask the server, but do not download again a file that has not changed.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL.map((f) => new Request(f, { cache: 'no-cache' }))))
      .then(() => self.skipWaiting())
  );
});

// Only reached when the new version is complete: the older ones can go.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // IMPORTANT: never cache Supabase API/data responses (sensitive employee data).
  if (url.hostname.endsWith('.supabase.co')) return;

  // App files: from this version's own cache, so two versions are never mixed.
  // They change only with CACHE_NAME: raise it at every release.
  if (url.origin === self.location.origin) {
    if (!SHELL_URLS.has(url.origin + url.pathname)) return;   // other pages (verify.html): always from the network
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req, { ignoreSearch: true }).then((cached) => cached || fetch(req).then((res) => {
          if (res && res.status === 200) cache.put(req, res.clone());
          return res;
        }))
      )
    );
    return;
  }

  // CDN libraries: cache-first for offline scanning.
  if (req.url.includes('cdnjs.cloudflare.com') || req.url.includes('cdn.jsdelivr.net')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          return res;
        }).catch(() => cached);
      })
    );
  }
});
