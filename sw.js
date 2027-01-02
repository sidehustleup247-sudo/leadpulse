const CACHE_NAME = 'leadpulse-pwa-v30';
const SHELL_ASSETS = ['/', '/theme-init.js', '/ui-feedback.js', '/styles.css', '/app.js', '/finder.js', '/finder-map.js', '/shell-ui.js', '/pwa-mobile.js', '/ai-agent-ui.js', '/lead-ads-ui.js', '/social-planner-ui.js', '/affiliates-ui.js', '/storefront-ui.js', '/outbound-ui.js', '/discovery-ui.js', '/retention-ui.js', '/enterprise-ui.js', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => undefined)
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Offline read cache: network-first for API GETs, stale-while-revalidate for shell assets
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/welcome' || url.pathname.startsWith('/landing') || url.pathname.startsWith('/vendor/three/')) return;

  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && !url.pathname.includes('/auth/')) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const net = fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => cached);
      return cached || net;
    })
  );
});

// Web Push notification receiver with deep-link routing
self.addEventListener('push', (event) => {
  let data = {
    title: 'LeadPulse',
    body: 'New activity',
    webDeepLink: '/',
    icon: '/icon-192.svg',
    badge: '/icon-192.svg',
    tag: 'leadpulse-alert',
    eventType: 'activity',
    entityId: '',
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') data = Object.assign(data, parsed);
    }
  } catch {
    try {
      const txt = event.data && event.data.text();
      if (txt) data.body = txt;
    } catch {}
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'LeadPulse', {
      body: data.body || 'New activity',
      icon: data.icon || '/icon-192.svg',
      badge: data.badge || '/icon-192.svg',
      tag: data.tag || data.eventType || 'leadpulse-alert',
      data: {
        url: data.webDeepLink || '/',
        eventType: data.eventType || 'activity',
        entityId: data.entityId || '',
      },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = (event.notification.data && event.notification.data.url) || '/';
  let targetUrl = '/';
  try {
    const resolved = new URL(rawUrl, self.location.origin);
    targetUrl = resolved.origin === self.location.origin ? resolved.href : self.location.origin + '/';
  } catch {
    targetUrl = self.location.origin + '/';
  }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          if ('navigate' in client) client.navigate(targetUrl).catch(() => undefined);
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
