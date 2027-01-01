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

const CACHE = 'malbun-v2';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;  // Firebase & Co. nie cachen
  e.respondWith(
    fetch(req).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match(req).then(r => r || caches.match('index.html')))
  );
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const w = list.find(c => c.url.startsWith(self.registration.scope));
    return w ? w.focus() : self.clients.openWindow(self.registration.scope);
  }));
});
