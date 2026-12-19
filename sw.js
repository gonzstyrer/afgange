'use strict';

const CACHE_NAME = 'busafgange-shell-v4';
const DATA_CACHE_NAME = 'busafgange-data-v1';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css?v=20261219',
  './app.js?v=20261219',
  './map.js?v=20261219',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([CACHE_NAME, DATA_CACHE_NAME]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('busafgange-') && !keep.has(key))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

async function cacheFirst(request, cacheName) {
  const cached = await caches.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (response && response.ok && response.type === 'basic') {
    const copy = response.clone();
    caches.open(cacheName).then((cache) => cache.put(request, copy)).catch(() => {});
  }
  return response;
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const networkPromise = fetch(request)
    .then((response) => {
      if (response && response.ok && response.type === 'basic') {
        cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    })
    .catch(() => null);

  if (cached) return cached;
  const fresh = await networkPromise;
  return fresh || new Response('', { status: 504, statusText: 'Offline' });
}

async function networkFirstNavigation(request) {
  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === 'basic') {
      const copy = response.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
    }
    return response;
  } catch {
    return (
      (await caches.match(request)) ||
      (await caches.match(request, { ignoreSearch: true })) ||
      (await caches.match('./index.html')) ||
      new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    );
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept non-GET requests (e.g. POST https://www.rejseplan.dk/gate)
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept cross-origin requests or local API proxy endpoints
  if (url.origin !== self.location.origin || url.pathname.includes('/api/')) {
    return;
  }

  // 1) HTML navigations: NetworkFirst with offline fallback (supports ?preset=... shortcuts offline)
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  // 2) Prebuilt NT stop/route datasets: StaleWhileRevalidate
  if (url.pathname.endsWith('/nt-stops.json') || url.pathname.endsWith('/nt-routes.json')) {
    event.respondWith(staleWhileRevalidate(request, DATA_CACHE_NAME));
    return;
  }

  // 3) Versioned static assets (?v=...) and app icons: CacheFirst
  if (url.searchParams.has('v') || url.pathname.includes('/icons/')) {
    event.respondWith(cacheFirst(request, CACHE_NAME));
    return;
  }

  // 4) Other same-origin static files: NetworkFirst with cache fallback
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(async () => (await caches.match(request)) || new Response('', { status: 504 }))
  );
});
