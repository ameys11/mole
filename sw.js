// Offline support for Mole. Keeps a copy of the app files so it opens without internet.
// Your transactions are not stored here: they live in the browser's local storage.
// When you change any file, bump VERSION so installed copies pick up the update.
const VERSION = 'mole-v15';
const FILES = ['./', './index.html', './manifest.webmanifest', './icon-rupee-192.png', './icon-rupee-512.png', './xlsx.full.min.js',
  './sync.js', './firebase-config.js', './vendor/firebase-app-compat.js', './vendor/firebase-auth-compat.js', './vendor/firebase-firestore-compat.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// The page itself: try the network first so you get updates, fall back to the saved copy offline.
// Everything else (icons, spreadsheet reader): use the saved copy, it never changes.
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(res => {
      const copy = res.clone(); caches.open(VERSION).then(c => c.put('./index.html', copy)); return res;
    }).catch(() => caches.match('./index.html')));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req)));
});
