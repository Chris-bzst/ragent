// What the lead says while the page is closed (backend/team/push.js).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const pages = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true });
self.addEventListener('push', (e) => e.waitUntil((async () => {
  const { title, body } = e.data.json();
  // Already looking at it: it is told, should it have lost touch. Browsers want something shown for every push all the same.
  const open = await pages();
  for (const p of open) p.postMessage('news');
  const here = open.some((p) => p.visibilityState === 'visible' && new URL(p.url).pathname === '/');
  await self.registration.showNotification(title, { body, icon: '/icon.png', tag: 'ragent', renotify: !here, silent: here });
  if (here) for (const n of await self.registration.getNotifications({ tag: 'ragent' })) n.close();
})()));

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const page = (await pages()).find((p) => new URL(p.url).pathname === '/');
    if (page) await page.focus(); else await self.clients.openWindow('/');
  })());
});
