// Lets the page show its notices on phones, where a page cannot show them alone. It caches nothing and changes no request.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((pages) =>
    pages.length ? pages[0].focus() : self.clients.openWindow('/')));
});
