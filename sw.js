// Keeps the app usable offline. Raise VERSION when a file in lib/ or models/ changes; new files need nothing.
const VERSION = 'smart-camera-4';
const RELEASE = 7;       // raise with every change to the app, so that installed copies notice it

const SHELL = ['./', 'style.css', 'app.js', 'names.js', 'brands.js', 'places.js', 'types.js', 'things-worker.js', 'app.webmanifest', 'lib/sora.woff2', 'icons/icon-192.png'];

self.addEventListener('install', e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('smart-camera-') && k !== VERSION) await caches.delete(k);
  await self.clients.claim();
})()));

// Every answer leaves here locked: no other site can reach into this app, which also lets it use all processor cores.
// A worker is not covered by the page's own security policy, so workers get one here. The engine builds small functions
// at run time, which is what 'unsafe-eval' allows; it may still only contact this app.
function locked(res, url) {
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  if (/things-worker\.js$|-loader\.js$/.test(url.pathname)) headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; connect-src 'self'; worker-src 'self'");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const heavy = /\/(lib|models|icons)\//.test(url.pathname);
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const kept = await cache.match(e.request, { ignoreSearch: true });
    if (heavy && kept) return locked(kept, url);                       // models and libraries: saved copy first
    try {
      const res = await fetch(e.request, heavy ? {} : { cache: 'no-cache' });     // app files: always the newest
      if (res.ok && res.status === 200) e.waitUntil(cache.put(e.request, res.clone()).catch(() => {}));
      return locked(res, url);
    } catch (err) { if (kept) return locked(kept, url); throw err; }
  })());
});
