self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('Nuevo mensaje', {
    body: 'Abre el chat para ver la conversación.',
    tag: 'chat',
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/'));
});
