const CACHE_VERSION = 'dice-arcade-pwa-20261219124741';
const ASSET_CACHE = `${CACHE_VERSION}-assets`;

function getBasePath() {
  try {
    const p = new URL(self.registration.scope).pathname;
    return p.endsWith('/') ? p : `${p}/`;
  } catch {
    return '/';
  }
}

self.addEventListener('install', (event) => {
  const base = getBasePath();
  const precache = [
    base,
    `${base}manifest.webmanifest`,
    `${base}icons/icon-192.png`,
    `${base}icons/icon-512.png`,
    `${base}icons/apple-touch-icon.png`,
  ];
  event.waitUntil(
    caches
      .open(ASSET_CACHE)
      .then(async (cache) => {
        await cache.addAll(precache);
        // Discover hashed Vite JS/CSS bundles from index.html so the app works offline even on first visit!
        try {
          const indexRes = await cache.match(base);
          if (indexRes) {
            const html = await indexRes.clone().text();
            const assetMatches = [...html.matchAll(/(?:src|href)=["']([^"']*assets\/[^"']+)["']/g)];
            const urls = assetMatches
              .map((m) => new URL(m[1], self.registration.scope).href)
              .filter((u) => new URL(u).origin === self.location.origin);
            if (urls.length > 0) {
              await cache.addAll([...new Set(urls)]);
            }
          }
        } catch {
          // Ignore parse errors in dev mode
        }
      })
      .catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k.startsWith('dice-arcade-pwa-') && k !== ASSET_CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const base = getBasePath();
  const relPath = url.pathname.startsWith(base)
    ? url.pathname.slice(base.length)
    : url.pathname.replace(/^\//, '');

  // Never intercept Vite dev HMR/source transforms
  if (
    relPath.startsWith('@') ||
    relPath.startsWith('src/') ||
    relPath.startsWith('node_modules/') ||
    url.searchParams.has('t') ||
    url.searchParams.has('import')
  ) {
    return;
  }

  // Heavy 3D .glb models & icons: Cache-First with background refresh
  if (relPath.startsWith('models/') || relPath.startsWith('icons/')) {
    event.respondWith(
      caches.open(ASSET_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const fetchPromise = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              cache.put(req, res.clone());
            }
            return res;
          })
          .catch(() => cached);
        return cached || fetchPromise;
      })
    );
    return;
  }

  // HTML & JS/CSS bundles: Network-First for hot updates, Cache fallback when offline!
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(ASSET_CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === 'navigate') {
          return caches.match(base);
        }
        throw new Error('Offline');
      })
  );
});
