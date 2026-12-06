// Build injects a content-derived version. Updates wait until existing tabs close.
const BASE = new URL('./', self.location.href).pathname;
const NAMESPACE = `doubletake:${BASE}:`;
const CACHE = NAMESPACE + '__BUILD_VERSION__';
const ASSETS = ['', 'record.html', '__APP_ASSET__', '__RECORD_ASSET__', '__STYLE_ASSET__', 'pcm-worklet.js', 'mic-meter-worklet.js'].map(name => BASE + name);
self.addEventListener('install', event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS))); });
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith(NAMESPACE) && key !== CACHE).map(key => caches.delete(key)))));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return;
  if (event.request.mode === 'navigate') {
    const fallback = url.pathname === BASE + 'record.html' ? url.pathname : BASE;
    event.respondWith(fetch(event.request).catch(() => caches.open(CACHE).then(async cache => (await cache.match(fallback)) || Response.error())));
  } else if (ASSETS.includes(url.pathname)) {
    event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(url.pathname)) || fetch(event.request)));
  }
});
