const CACHE = 'certdrill-shell-v2';
const SHELL = ['/', '/index.html', '/favicon.ico', '/logo192.png', '/logo512.png', '/logo512-maskable.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  const { request } = e;
  const url = new URL(request.url);

  // Never cache API calls
  if (url.pathname.startsWith('/api/')) return;

  // Cache-first for hashed static assets (they never go stale)
  if (url.pathname.startsWith('/static/')) {
    e.respondWith(
      caches.match(request).then(hit => hit || fetch(request).then(res => {
        const clone = res.clone();
        caches.open(CACHE).then(c => c.put(request, clone));
        return res;
      }))
    );
    return;
  }

  // Navigation requests — network first, fall back to cached index.html
  if (request.mode === 'navigate') {
    e.respondWith(
      fetch(request).catch(() => caches.match('/index.html'))
    );
    return;
  }
});

self.addEventListener('push', e => {
  let data = {};
  try { data = e.data?.json() ?? {}; } catch (_) { data = { body: e.data?.text() }; }
  e.waitUntil(
    self.registration.showNotification(data.title || 'CertDrill', {
      body: data.body || 'Time to study.',
      icon: data.icon || '/logo192.png',
      badge: data.badge || '/favicon.ico',
      data: data.data || {},
    })
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || '/study';
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      const existing = list.find(c => new URL(c.url).pathname === '/study');
      if (existing) { existing.focus(); existing.navigate(url); return; }
      return clients.openWindow(url);
    })
  );
});
