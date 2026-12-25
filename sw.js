const CACHE_VERSION = 'vw-033fafa48a42';
const SHELL_CACHE = `vw-shell-${CACHE_VERSION}`;
const ASSET_CACHE = 'vw-assets-v1';
const VOIDWALKER_MEDIA_CACHE = 'voidwalker-media-v3';
const NETWORK_FIRST_TIMEOUT_MS = 2500;
const PRECACHE_CONCURRENCY = 6;
const STALE_PRUNE_DEBOUNCE_MS = 12000;
const latestVersionByPath = new Map();
let stalePruneTimer = null;
let stalePruneRunning = false;

async function pruneStaleMediaCache() {
  if (stalePruneRunning) return;
  stalePruneRunning = true;
  try {
    const cache = await caches.open(VOIDWALKER_MEDIA_CACHE);
    const keys = await cache.keys();
    const byPath = new Map();
    for (const entryReq of keys) {
      const ku = new URL(entryReq.url);
      if (!ku.searchParams.has('v')) continue;
      let list = byPath.get(ku.pathname);
      if (!list) {
        list = [];
        byPath.set(ku.pathname, list);
      }
      list.push({ req: entryReq, search: ku.search });
    }
    const deletions = [];
    for (const [pathname, list] of byPath) {
      if (list.length <= 1) continue;
      const preferred = latestVersionByPath.get(pathname);
      const hasPreferred = preferred !== undefined && list.some((item) => item.search === preferred);
      const keepSearch = hasPreferred ? preferred : list[list.length - 1].search;
      for (const item of list) {
        if (item.search !== keepSearch) {
          deletions.push(cache.delete(item.req));
        }
      }
    }
    if (deletions.length > 0) {
      await Promise.all(deletions);
    }
  } catch {
    // Ignore CacheStorage pruning errors in restricted storage modes
  } finally {
    stalePruneRunning = false;
  }
}

function scheduleStaleMediaPrune() {
  if (stalePruneTimer !== null) clearTimeout(stalePruneTimer);
  stalePruneTimer = setTimeout(() => {
    stalePruneTimer = null;
    pruneStaleMediaCache().catch(() => {});
  }, STALE_PRUNE_DEBOUNCE_MS);
}

function getScopeUrl() {
  try {
    const scope = self.registration && self.registration.scope ? self.registration.scope : `${self.location.origin}/`;
    return scope.endsWith('/') ? scope : `${scope}/`;
  } catch {
    return `${self.location.origin}/`;
  }
}

function getBasePath() {
  try {
    const p = new URL(getScopeUrl()).pathname;
    return p.endsWith('/') ? p : `${p}/`;
  } catch {
    return '/';
  }
}

function offlineResponse() {
  return new Response('Offline', {
    status: 503,
    statusText: 'Offline',
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

function fetchWithTimeout(req, timeoutMs) {
  const url = typeof req === 'string' ? req : req.url;
  if (typeof AbortController === 'undefined') {
    return fetch(url, { cache: 'no-cache' });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors
    }
  }, timeoutMs);
  return fetch(url, { signal: controller.signal, cache: 'no-cache' }).finally(() => {
    clearTimeout(timer);
  });
}

async function matchAcrossCaches(req, ignoreSearch) {
  const opts = ignoreSearch ? { ignoreSearch: true } : undefined;
  for (const name of [SHELL_CACHE, ASSET_CACHE, VOIDWALKER_MEDIA_CACHE]) {
    try {
      const cache = await caches.open(name);
      const hit = await cache.match(req, opts);
      if (hit) return hit;
    } catch {
      // Continue checking remaining caches
    }
  }
  try {
    return await caches.match(req, opts);
  } catch {
    return undefined;
  }
}

async function precacheUrlsInto(cache, relOrFullUrls, scopeUrl, skipIfCached) {
  const uniqueUrls = [];
  const seen = new Set();
  for (const raw of relOrFullUrls) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const resolved = new URL(raw, scopeUrl);
      if (resolved.origin !== self.location.origin) continue;
      if (seen.has(resolved.href)) continue;
      seen.add(resolved.href);
      uniqueUrls.push(resolved.href);
    } catch {
      // Skip malformed URL
    }
  }
  if (uniqueUrls.length === 0) return 0;

  let cachedCount = 0;
  let cursor = 0;
  const workerCount = Math.min(PRECACHE_CONCURRENCY, uniqueUrls.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < uniqueUrls.length) {
      const idx = cursor++;
      const targetUrl = uniqueUrls[idx];
      try {
        if (skipIfCached) {
          const existing = await cache.match(targetUrl);
          if (existing) {
            cachedCount++;
            continue;
          }
        }
        const res = await fetch(targetUrl, { cache: 'no-cache' });
        if (res && res.ok) {
          await cache.put(targetUrl, res.clone());
          cachedCount++;
        }
      } catch {
        // Keep precaching remaining entries even if one optional asset fails
      }
    }
  });
  await Promise.all(workers);
  return cachedCount;
}

async function notifyClients(payload) {
  try {
    if (!self.clients || typeof self.clients.matchAll !== 'function') return;
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) {
      try {
        client.postMessage(payload);
      } catch {
        // Ignore closed client errors
      }
    }
  } catch {
    // Ignore client messaging errors
  }
}

async function collectSwStatus() {
  let shellCount = 0;
  let assetCount = 0;
  let mediaCount = 0;
  try {
    const shell = await caches.open(SHELL_CACHE);
    shellCount = (await shell.keys()).length;
  } catch {
    shellCount = 0;
  }
  try {
    const assets = await caches.open(ASSET_CACHE);
    assetCount = (await assets.keys()).length;
  } catch {
    assetCount = 0;
  }
  try {
    const media = await caches.open(VOIDWALKER_MEDIA_CACHE);
    mediaCount = (await media.keys()).length;
  } catch {
    mediaCount = 0;
  }
  return {
    type: 'SW_STATUS',
    version: CACHE_VERSION,
    shellCache: SHELL_CACHE,
    assetCache: ASSET_CACHE,
    mediaCache: VOIDWALKER_MEDIA_CACHE,
    shellCount,
    assetCount,
    mediaCount,
    cachedCount: shellCount + assetCount + mediaCount,
    offlineReady: shellCount > 0,
  };
}

function isViteHashedChunk(relPath) {
  return /^assets\/[^/]+\.(?:js|mjs|css|wasm)$/i.test(relPath);
}

function isOnlineFirstResource(req, relPath, url) {
  if (req.mode === 'navigate') return true;
  if (relPath === '' || relPath.endsWith('/') || relPath.endsWith('.html')) return true;
  if (relPath === 'sw-precache.json') return true;
  if (relPath.endsWith('.webmanifest')) return true;
  if (relPath.endsWith('.manifest.json') && !url.searchParams.has('v')) return true;
  return false;
}

function isStaleWhileRevalidateAsset(relPath) {
  if (
    relPath.startsWith('assets/voidwalker/') ||
    relPath.startsWith('models/') ||
    relPath.startsWith('icons/')
  ) {
    return true;
  }
  return /\.(?:png|jpe?g|webp|gif|svg|ico|glb|gltf|mp3|ogg|wav|m4a|bin|woff2?)$/i.test(relPath);
}

async function resolveOfflineNavigationFallback(req, relPath, scopeUrl) {
  const direct = await matchAcrossCaches(req, false);
  if (direct) return direct;
  const ignoreQuery = await matchAcrossCaches(req, true);
  if (ignoreQuery) return ignoreQuery;

  const candidates = [];
  if (relPath && relPath.endsWith('.html')) {
    candidates.push(`./${relPath}`);
  }
  candidates.push('./index.html', './');
  for (const rel of candidates) {
    const hit = await matchAcrossCaches(new URL(rel, scopeUrl).href, false);
    if (hit) return hit;
  }
  return offlineResponse();
}

self.addEventListener('install', (event) => {
  const scopeUrl = getScopeUrl();
  const fallbackShell = [
    './',
    './index.html',
    './manifest.webmanifest',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/apple-touch-icon.png',
  ];

  event.waitUntil(
    (async () => {
      let shellUrls = [...fallbackShell];
      let assetUrls = [];
      let manifestText = null;
      const manifestUrl = new URL('./sw-precache.json', scopeUrl).href;

      try {
        const res = await fetch(manifestUrl, { cache: 'no-cache' });
        if (res && res.ok) {
          manifestText = await res.text();
          const data = JSON.parse(manifestText);
          if (Array.isArray(data.shellUrls) && data.shellUrls.length > 0) {
            shellUrls = [...new Set([...fallbackShell, ...data.shellUrls])];
          } else if (Array.isArray(data.precacheUrls) && data.precacheUrls.length > 0) {
            shellUrls = [...new Set([...fallbackShell, ...data.precacheUrls])];
          }
          if (Array.isArray(data.assetUrls) && data.assetUrls.length > 0) {
            assetUrls = [...new Set(data.assetUrls)];
          }
        }
      } catch {
        // Offline or dev fallback: rely on fallbackShell + index.html chunk discovery
      }

      const shellCache = await caches.open(SHELL_CACHE);
      if (manifestText !== null) {
        try {
          await shellCache.put(
            manifestUrl,
            new Response(manifestText, {
              status: 200,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            })
          );
        } catch {
          // Ignore manifest cache write failures
        }
      }

      await precacheUrlsInto(shellCache, shellUrls, scopeUrl, false);

      // Ensure both './' and './index.html' resolve cleanly even if one returned a redirect/empty
      try {
        const rootUrl = new URL('./', scopeUrl).href;
        const indexUrl = new URL('./index.html', scopeUrl).href;
        const rootCached = await shellCache.match(rootUrl);
        const indexCached = await shellCache.match(indexUrl);
        if (indexCached && !rootCached) {
          await shellCache.put(rootUrl, indexCached.clone());
        } else if (rootCached && !indexCached) {
          await shellCache.put(indexUrl, rootCached.clone());
        }
      } catch {
        // Ignore alias sync errors
      }

      // Fallback HTML asset discovery if sw-precache.json was absent
      if (!shellUrls.some((u) => u.includes('assets/'))) {
        try {
          const indexRes =
            (await shellCache.match(new URL('./index.html', scopeUrl).href)) ||
            (await shellCache.match(new URL('./', scopeUrl).href));
          if (indexRes) {
            const html = await indexRes.clone().text();
            const assetMatches = [...html.matchAll(/(?:src|href)=["']([^"']*assets\/[^"']+)["']/g)];
            const discovered = assetMatches.map((m) => m[1]);
            if (discovered.length > 0) {
              await precacheUrlsInto(shellCache, discovered, scopeUrl, false);
            }
          }
        } catch {
          // Ignore HTML discovery errors
        }
      }

      if (assetUrls.length > 0) {
        const versionedMedia = [];
        const generalAssets = [];
        for (const raw of assetUrls) {
          try {
            const resolved = new URL(raw, scopeUrl);
            const rel = resolved.pathname.startsWith(getBasePath())
              ? resolved.pathname.slice(getBasePath().length)
              : resolved.pathname.replace(/^\//, '');
            if (
              resolved.searchParams.has('v') &&
              (rel.startsWith('assets/voidwalker/') || rel.startsWith('icons/'))
            ) {
              versionedMedia.push(resolved.href);
            } else {
              generalAssets.push(resolved.href);
            }
          } catch {
            // Skip malformed asset URL
          }
        }
        if (versionedMedia.length > 0) {
          const mediaCache = await caches.open(VOIDWALKER_MEDIA_CACHE);
          await precacheUrlsInto(mediaCache, versionedMedia, scopeUrl, true);
        }
        if (generalAssets.length > 0) {
          const assetCache = await caches.open(ASSET_CACHE);
          await precacheUrlsInto(assetCache, generalAssets, scopeUrl, true);
        }
      }
    })().catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (k) =>
                (k.startsWith('vw-shell-') && k !== SHELL_CACHE) ||
                k.startsWith('dice-arcade-pwa-') ||
                (k.startsWith('voidwalker-media-') && k !== VOIDWALKER_MEDIA_CACHE)
            )
            .map((k) => caches.delete(k))
        )
      )
      .then(() => pruneStaleMediaCache())
      .then(() => self.clients.claim())
      .then(() =>
        notifyClients({
          type: 'SW_ACTIVATED',
          version: CACHE_VERSION,
          shellCache: SHELL_CACHE,
          offlineReady: true,
        })
      )
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data.type === 'GET_STATUS') {
    const reply = collectSwStatus().then((status) => {
      if (event.ports && event.ports[0]) {
        event.ports[0].postMessage(status);
      } else if (event.source && typeof event.source.postMessage === 'function') {
        event.source.postMessage(status);
      }
    });
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(reply);
    }
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Ignore chrome-extension://, data:, blob:, and cross-origin requests cleanly
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== self.location.origin) {
    return;
  }

  const scopeUrl = getScopeUrl();
  const base = getBasePath();
  const relPath = url.pathname.startsWith(base)
    ? url.pathname.slice(base.length)
    : url.pathname.replace(/^\//, '');

  // Never intercept Vite dev HMR/source transforms, SW script itself, or live combat preview workbenches
  if (
    relPath === 'sw.js' ||
    relPath === 'combat-preview.html' ||
    relPath === 'grip-lab.html' ||
    relPath === 'action-lab.html' ||
    relPath.startsWith('@') ||
    relPath.startsWith('src/') ||
    relPath.startsWith('node_modules/') ||
    url.searchParams.has('t') ||
    url.searchParams.has('import')
  ) {
    return;
  }

  // 1. Content-hashed Voidwalker pixel atlases, portraits, manifests, rigs & V2 .vwa ('?v=<sha12>'):
  // Lock-free Immutable Cache-First on exact '?v=' match (no hot-path key scans, standard HTTP cache reuse).
  // Stale '?v=' versions are swept asynchronously via debounced background batch pruning.
  if (
    (relPath.startsWith('assets/voidwalker/') || relPath.startsWith('icons/')) &&
    url.searchParams.has('v')
  ) {
    let bgWrite = null;
    const responsePromise = caches.open(VOIDWALKER_MEDIA_CACHE).then(async (cache) => {
      latestVersionByPath.set(url.pathname, url.search);
      const exact = await cache.match(req);
      if (exact) return exact;
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          const copy = res.clone();
          bgWrite = cache
            .put(req, copy)
            .then(() => scheduleStaleMediaPrune())
            .catch(() => {});
        }
        return res;
      } catch {
        const fallback =
          (await cache.match(req, { ignoreSearch: true })) ||
          (await matchAcrossCaches(req, true));
        return fallback || offlineResponse();
      }
    });
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => bgWrite).catch(() => {}));
    return;
  }

  // 1b. On-demand V2 Overwatch `.vwa` binary atlases (even when requested without `?v=`):
  // Runtime Cache-First so 0.5-1.2MB `.vwa` files never re-download on repeat visits and work offline.
  if (relPath.startsWith('assets/voidwalker/v2/') && relPath.endsWith('.vwa')) {
    let bgWrite = null;
    const responsePromise = caches.open(VOIDWALKER_MEDIA_CACHE).then(async (cache) => {
      const hit = (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true }));
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          const copy = res.clone();
          bgWrite = cache.put(req, copy).catch(() => {});
        }
        return res;
      } catch {
        return (await matchAcrossCaches(req, true)) || offlineResponse();
      }
    });
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => bgWrite).catch(() => {}));
    return;
  }

  // 2. Navigation / HTML / unversioned .manifest.json / .webmanifest / sw-precache.json (Online Update Priority):
  // Network-First with 2.5s Timeout + Cache Fallback so online users get fresh builds and offline users load instantly!
  if (isOnlineFirstResource(req, relPath, url)) {
    let bgWrite = null;
    const responsePromise = fetchWithTimeout(req, NETWORK_FIRST_TIMEOUT_MS)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          bgWrite = caches
            .open(SHELL_CACHE)
            .then(async (cache) => {
              await cache.put(req, copy);
              if (relPath === '' || relPath === 'index.html') {
                const aliasUrl = new URL(relPath === '' ? './index.html' : './', scopeUrl).href;
                await cache.put(aliasUrl, res.clone());
              }
            })
            .catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        if (req.mode === 'navigate') {
          return resolveOfflineNavigationFallback(req, relPath, scopeUrl);
        }
        const cached = (await matchAcrossCaches(req, false)) || (await matchAcrossCaches(req, true));
        return cached || offlineResponse();
      });
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => bgWrite).catch(() => {}));
    return;
  }

  // 3. Hashed Vite JS/CSS chunks (/assets/*.js, /assets/*.css):
  // Immutable Cache-First + Network Fallback
  if (isViteHashedChunk(relPath)) {
    let bgWrite = null;
    const responsePromise = caches.open(SHELL_CACHE).then(async (cache) => {
      const cached = (await cache.match(req)) || (await matchAcrossCaches(req, false));
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          const copy = res.clone();
          bgWrite = cache.put(req, copy).catch(() => {});
        }
        return res;
      } catch {
        return (await matchAcrossCaches(req, true)) || offlineResponse();
      }
    });
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => bgWrite).catch(() => {}));
    return;
  }

  // 4. Game Atlases / PNGs / GLBs / Audio (/assets/voidwalker/*, /models/*, /icons/*):
  // Stale-While-Revalidate -> instant offline/cellular playback + background online refresh!
  if (isStaleWhileRevalidateAsset(relPath)) {
    let bgRevalidate = null;
    const responsePromise = caches.open(ASSET_CACHE).then(async (cache) => {
      const cached = (await cache.match(req)) || (await matchAcrossCaches(req, false));
      const networkPromise = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            return cache
              .put(req, copy)
              .catch(() => {})
              .then(() => res);
          }
          return res;
        })
        .catch(() => null);
      bgRevalidate = networkPromise;
      if (cached) {
        return cached;
      }
      const netRes = await networkPromise;
      if (netRes) return netRes;
      const fallback = await matchAcrossCaches(req, true);
      return fallback || offlineResponse();
    });
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => bgRevalidate).catch(() => {}));
    return;
  }

  // 5. Default same-origin GET: Network-First with timeout + Cache fallback
  let bgWrite = null;
  const responsePromise = fetchWithTimeout(req, NETWORK_FIRST_TIMEOUT_MS)
    .then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        bgWrite = caches
          .open(ASSET_CACHE)
          .then((cache) => cache.put(req, copy))
          .catch(() => {});
      }
      return res;
    })
    .catch(async () => {
      const cached = (await matchAcrossCaches(req, false)) || (await matchAcrossCaches(req, true));
      return cached || offlineResponse();
    });
  event.respondWith(responsePromise);
  event.waitUntil(responsePromise.then(() => bgWrite).catch(() => {}));
});
