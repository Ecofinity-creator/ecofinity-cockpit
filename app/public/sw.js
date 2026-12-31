/* Ecofinity-app — service worker.
 * - App-bestanden: eerst netwerk (altijd de nieuwste versie), anders uit de cache (offline openen).
 * - API-aanvragen (andere origin) worden NIET gecachet: altijd live gegevens.
 */
const CACHE = 'ecofinity-app-v1';
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', './index.html']))); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // de pagina zelf altijd navragen bij de server: anders blijft een nieuwe versie tot 10 min verborgen (cache van GitHub Pages)
  e.respondWith((req.mode === 'navigate' ? fetch(req.url, { cache: 'no-cache' }) : fetch(req)).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html'))));
});
