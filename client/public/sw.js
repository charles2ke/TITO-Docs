// Keeps a copy of the app's own files, and of images in documents, so that TitoDocs opens without a connection.
// Files and their content are stored by client/src/lib/offline.ts, never here.
const APP = 'titodocs-app';
const IMAGES = 'titodocs-images';
const INDEX = '/';

const isAsset = (url) => url.origin === location.origin && url.pathname.startsWith('/assets/');
const isShellFile = (url) => url.origin === location.origin && /^\/(theme-init\.js|favicon\.svg)$/.test(url.pathname);

/** Stores the start page. Its text changes with every new version of the app, whose old files are then dropped. */
async function storeIndex(response) {
  const cache = await caches.open(APP);
  const previous = await cache.match(INDEX);
  if (previous && (await previous.text()) !== (await response.clone().text())) {
    for (const request of await cache.keys()) await cache.delete(request);
  }
  await cache.put(INDEX, response);
}

async function navigate(request) {
  try {
    const response = await fetch(request);
    if (response.ok && response.headers.get('content-type')?.includes('text/html')) await storeIndex(response.clone());
    return response;
  } catch (error) {
    const cached = await (await caches.open(APP)).match(INDEX);
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(APP);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

async function networkFirst(request, name) {
  const cache = await caches.open(name);
  try {
    const response = await fetch(request);
    if (response.status === 200) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(fetch(INDEX, { cache: 'no-cache' }).then(storeIndex));
});

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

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
