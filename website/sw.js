// Malbun Web-App: lädt immer zuerst die neueste Version aus dem Netz,
// fällt nur ohne Empfang auf die zuletzt gespeicherte Seite zurück.
// Außerdem: Push-Nachrichten im Hintergrund (Firebase Cloud Messaging).
try {
  importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js',
                'https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');
  firebase.initializeApp({
    apiKey: "AIzaSyDdLYfPhlHFdyEFeU-e4aTsoRWEvXaH9Wc",
    authDomain: "malbun27.firebaseapp.com",
    projectId: "malbun27",
    storageBucket: "malbun27.firebasestorage.app",
    messagingSenderId: "824355346047",
    appId: "1:824355346047:web:0e8c661772f6462bb5514a"
  });
  firebase.messaging();   // zeigt eingehende Push-Nachrichten automatisch an
} catch (e) { /* ohne Netz oder ohne Push-Unterstützung einfach weiter */ }

const CACHE = 'malbun-v3';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
// Schnellstart: Seite sofort aus dem Speicher zeigen und im Hintergrund die neueste Version holen.
// Ist online etwas Neues, bekommt die offene Seite einen Hinweis „Neue Version – neu laden“.
async function fromCacheThenUpdate(e){
  const req = e.request, cache = await caches.open(CACHE);
  const cached = await cache.match(req, {ignoreSearch:true}) || (req.mode === 'navigate' ? await cache.match('index.html') : null);
  const update = fetch(req).then(async res => {
    if (res && res.ok) {
      const fresh = res.clone();
      if (cached && req.mode === 'navigate') {
        const [a, b] = await Promise.all([cached.clone().text(), fresh.clone().text()]);
        if (a !== b) { const cs = await self.clients.matchAll({type:'window'}); cs.forEach(c => c.postMessage('malbun-update')); }
      }
      await cache.put(req, fresh);
    }
    return res;
  });
  if (cached) { e.waitUntil(update.catch(() => {})); return cached; }
  return update.catch(() => caches.match('index.html'));
}
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;  // Firebase & Co. nie cachen
  if (new URL(req.url).pathname.endsWith('sw.js')) return;
  e.respondWith(fromCacheThenUpdate(e));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const w = list.find(c => c.url.startsWith(self.registration.scope));
    return w ? w.focus() : self.clients.openWindow(self.registration.scope);
  }));
});
