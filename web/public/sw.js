/*
 * intec web service worker.
 *
 * The app shell and every API answer are never cached: only the offline page and hashed
 * assets are, so a stale worker can never serve data from another session.
 */

const VERSION = '__INTEC_SW_VERSION__';
const CACHE = `intec-web-${VERSION}`;
const OFFLINE_URL = '/offline.html';
const PRECACHE = [
  OFFLINE_URL,
  '/manifest.webmanifest',
  '/apple-touch-icon.png',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
];

/** Anything session-shaped or model-facing goes straight to the network. */
function isNetworkOnly(url) {
  if (url.pathname.startsWith('/api/')) return true;
  if (url.pathname === '/login') return true;
  if (url.pathname === '/healthz') return true;
  if (url.pathname === '/llms.txt') return true;
  if (url.pathname === '/index.md') return true;
  if (url.pathname === '/sw.js') return true;
  if (url.searchParams.has('format')) return true;
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // A failed precache must not leave the app without a worker at all.
      .then((cache) => cache.addAll(PRECACHE))
      .catch(() => undefined),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((key) => key.startsWith('intec-web-') && key !== CACHE)
        .map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

/** Never cache HTML: a navigation is either the live page or the offline page. */
async function navigate(request) {
  try {
    return await fetch(request);
  } catch {
    const cache = await caches.open(CACHE);
    const offline = await cache.match(OFFLINE_URL);
    if (offline) return offline;
    return new Response('Ngoại tuyến', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
}

/** Vite hashes these file names, so the bytes behind a URL never change. */
async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  const storable = response.ok
    && response.type === 'basic'
    && !response.redirected
    && !response.headers.get('set-cookie');
  if (storable) await cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isNetworkOnly(url)) return;
  if (request.mode === 'navigate') {
    event.respondWith(navigate(request));
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request));
  }
});
