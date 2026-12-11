self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  const data = event.data ? event.data.json() : {};
  const title = data.title || 'Truco Meu Galo';
  const options = {
    body: data.body || 'Há uma novidade na tua cancha.',
    icon: '/icons/truco-meu-galo-icon-any-192.png',
    badge: '/icons/truco-meu-galo-icon-any-192.png',
    tag: data.tag || 'truco-meu-galo-notification',
    data: { url: data.url || '/' },
    renotify: true,
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(event.notification.data?.url || '/'));
});
