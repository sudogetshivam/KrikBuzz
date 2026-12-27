/* Krikbuzz offline shell service worker.
 * Caches only the public app shell and static assets. API requests (including
 * every authenticated response) are never intercepted or cached here.
 */
const CACHE_NAME = 'krikbuzz-shell-v1';
const SHELL_PATH = '/index.html';
const STATIC_PATHS = [
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

async function precacheShell() {
  const cache = await caches.open(CACHE_NAME);
  const response = await fetch(SHELL_PATH, { cache: 'reload' });
  if (!response || !response.ok) {
    throw new Error('Unable to fetch app shell for precache');
  }
  const html = await response.clone().text();
  await cache.put(SHELL_PATH, response.clone());
  await cache.put('/', response.clone());

  const assetUrls = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)).map(
    (match) => match[1]
  );
  const urls = Array.from(new Set([...assetUrls, ...STATIC_PATHS]));
  await Promise.all(
    urls.map(async (url) => {
      try {
        const assetRes = await fetch(url, { cache: 'reload' });
        if (assetRes && assetRes.ok) {
          await cache.put(url, assetRes);
        }
      } catch {
        // A missing optional asset should not block installation.
      }
    })
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    precacheShell()
      .then(() => self.skipWaiting())
      .catch((err) => {
        console.warn('[sw] precache failed:', err?.message || err);
        throw err;
      })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Live API/WebSocket traffic and any authenticated request stay network-only,
  // on the client origin and on a separate API origin (VITE_API_URL/VITE_WS_URL).
  if (
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/ws' ||
    url.pathname.startsWith('/ws/') ||
    request.headers.has('authorization')
  ) {
    return;
  }

  // Any other cross-origin request is network-only too (never cached here).
  if (url.origin !== self.location.origin) return;

  if (url.pathname === '/sw.js') return;

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request, { cache: 'no-store' });
          if (fresh && fresh.ok) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(SHELL_PATH, fresh.clone());
            await cache.put('/', fresh.clone());
          }
          return fresh;
        } catch {
          const cache = await caches.open(CACHE_NAME);
          const cached = (await cache.match(SHELL_PATH)) || (await cache.match('/'));
          if (cached) return cached;
          return new Response('Offline and no cached app shell is available yet.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  const isCacheableStatic =
    url.pathname.startsWith('/assets/') ||
    STATIC_PATHS.includes(url.pathname) ||
    url.pathname === '/favicon.ico';

  if (isCacheableStatic) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok) {
            await cache.put(request, fresh.clone());
          }
          return fresh;
        } catch (err) {
          const fallback = await cache.match(request, { ignoreSearch: true });
          if (fallback) return fallback;
          throw err;
        }
      })()
    );
  }
});
