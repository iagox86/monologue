// Service worker: precache the app shell, serve it cache-first when offline.
// __BUILD__ is replaced at build time so each build gets a fresh cache.
const sw = self as any;
export {};
declare const __BUILD__: string;

const CACHE = `monologue-${__BUILD__}`;
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];

sw.addEventListener('install', (e: any) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => sw.skipWaiting()));
});

sw.addEventListener('activate', (e: any) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => sw.clients.claim()),
  );
});

sw.addEventListener('fetch', (e: any) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then((hit) => hit ?? fetch(e.request)),
  );
});

sw.addEventListener('push', (e: any) => {
  const d = e.data?.json() ?? { title: 'Monologue', body: '', tag: 'misc' };
  e.waitUntil(
    sw.registration.showNotification(d.title, { body: d.body, tag: d.tag, icon: '/icon-192.png', badge: '/badge-96.png' }),
  );
});

sw.addEventListener('notificationclick', (e: any) => {
  e.notification.close();
  e.waitUntil(
    sw.clients.matchAll({ type: 'window' }).then((cs: any[]) => (cs[0] ? cs[0].focus() : sw.clients.openWindow('/'))),
  );
});
