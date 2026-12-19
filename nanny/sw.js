/* Nanny Ledger background helper: shows the Saturday "not marked paid" reminder.
   It only handles notifications. It does not cache or change how the app loads. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Nanny Ledger', {
    body: d.body || 'Open Nanny Ledger to check this week.',
    icon: 'icon-180.png',
    tag: 'nanny-reminder',
    data: { url: d.url || './' }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if (c.url.indexOf('/nanny/') !== -1 && 'focus' in c) return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
