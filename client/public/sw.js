// Keeps a copy of the app's own files, and of images in documents, so that TitoDocs opens without a connection.
// Files and their content are stored by client/src/lib/offline.ts, never here.
const APP = 'titodocs-app';
const APP_BUILD_PREFIX = `${APP}:`;
const IMAGES = 'titodocs-images';
const INDEX = '/';
let currentBuildName;

const isAsset = (url) => url.origin === location.origin && url.pathname.startsWith('/assets/');
const isShellFile = (url) => url.origin === location.origin && /^\/(theme-init\.js|favicon\.svg)$/.test(url.pathname);
const isGatewayError = (response) => response.status >= 502 && response.status <= 504;

function buildName(html) {
  let hash = 2166136261;
  for (let index = 0; index < html.length; index++) hash = Math.imul(hash ^ html.charCodeAt(index), 16777619);
  return `${APP_BUILD_PREFIX}${(hash >>> 0).toString(36)}`;
}

async function currentAppCache() {
  if (!currentBuildName) {
    const index = await (await caches.open(APP)).match(INDEX);
    if (index) currentBuildName = buildName(await index.text());
  }
  return caches.open(currentBuildName ?? APP);
}

async function matchApp(request) {
  const current = await currentAppCache();
  const cached = await current.match(request);
  if (cached) return cached;
  for (const name of await caches.keys()) {
    if (!name.startsWith(APP_BUILD_PREFIX) || name === currentBuildName) continue;
    const previous = await (await caches.open(name)).match(request);
    if (previous) return previous;
  }
  // Assets written by service workers from before build-specific caches were introduced.
  return (await caches.open(APP)).match(request);
}

/** Stores each build separately, because open pages can still request chunks from the previous build. */
async function storeIndex(response) {
  const html = await response.clone().text();
  currentBuildName = buildName(html);
  await Promise.all([
    (await caches.open(currentBuildName)).put(INDEX, response.clone()),
    (await caches.open(APP)).put(INDEX, response),
  ]);
}

async function navigate(request) {
  try {
    const response = await fetch(request);
    if (isGatewayError(response)) {
      try {
        return (await (await caches.open(APP)).match(INDEX)) ?? response;
      } catch {
        return response;
      }
    }
    if (response.ok && response.headers.get('content-type')?.includes('text/html')) {
      await storeIndex(response.clone()).catch(() => undefined);
    }
    return response;
  } catch (error) {
    try {
      const cached = await (await caches.open(APP)).match(INDEX);
      if (cached) return cached;
    } catch {
      // Preserve the original fetch failure if Cache Storage is unavailable.
    }
    throw error;
  }
}

async function cacheFirst(request) {
  try {
    const cached = await matchApp(request);
    if (cached) return cached;
  } catch {
    // Cache Storage is unavailable; continue with the network.
  }
  const response = await fetch(request);
  if (response.ok) {
    try {
      const cache = await currentAppCache();
      await cache.put(request, response.clone());
    } catch {
      // Cache population is best-effort.
    }
  }
  return response;
}

async function networkFirst(request, name) {
  try {
    const response = await fetch(request);
    if (response.status === 200) {
      try {
        const cache = name === APP ? await currentAppCache() : await caches.open(name);
        await cache.put(request, response.clone());
      } catch {
        // Cache population is best-effort.
      }
    }
    if (isGatewayError(response)) {
      try {
        const match = name === APP
          ? await matchApp(request)
          : await (await caches.open(name)).match(request);
        if (match) return match;
      } catch {
        // Preserve the gateway response when Cache Storage is unavailable.
      }
    }
    return response;
  } catch (error) {
    try {
      const match = name === APP
        ? await matchApp(request)
        : await (await caches.open(name)).match(request);
      if (match) return match;
    } catch {
      // Preserve the original fetch failure if Cache Storage is unavailable.
    }
    throw error;
  }
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    fetch(INDEX, { cache: 'no-cache' }).then((response) => {
      if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) {
        throw new Error(`Could not cache the app (${response.status})`);
      }
      return storeIndex(response);
    }),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
      if (!clients.length) {
        await currentAppCache();
        const current = currentBuildName;
        const pointer = await caches.open(APP);
        const staleBuilds = (await caches.keys())
            .filter((name) => name.startsWith(APP_BUILD_PREFIX) && name !== current)
            .map((name) => caches.delete(name));
        const legacyFiles = (await pointer.keys())
          .filter((request) => new URL(request.url).pathname !== INDEX)
          .map((request) => pointer.delete(request));
        await Promise.all([...staleBuilds, ...legacyFiles]);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'cache') return;
  const requests = event.data.urls
    .map((url) => new URL(url))
    .filter((url) => isAsset(url) || isShellFile(url))
    .map((url) => cacheFirst(new Request(url)).catch(() => undefined));
  event.waitUntil(Promise.all(requests));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (request.mode === 'navigate' && url.origin === location.origin && !/^\/(api|uploads|collab)(\/|$)/.test(url.pathname)) {
    event.respondWith(navigate(request));
  } else if (isAsset(url)) {
    event.respondWith(cacheFirst(request));
  } else if (isShellFile(url)) {
    event.respondWith(networkFirst(request, APP));
  } else if (url.origin === location.origin && url.pathname.startsWith('/uploads/')) {
    event.respondWith(networkFirst(request, IMAGES));
  }
});
