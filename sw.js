// 과학구리 브라우저 알림. 페이지나 파일을 저장(캐시)하지 않고 알림만 처리합니다.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let notice = {};
  try { notice = event.data.json(); } catch (error) {}
  event.waitUntil(self.registration.showNotification(notice.title || '과학구리', {
    body: notice.body || '새 소식이 있어요.',
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    tag: notice.tag || 'gwakuri',
    renotify: true,
    data: { route: notice.route || 'index.html' }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = new URL(event.notification.data.route, self.registration.scope).href;
  event.waitUntil((async () => {
    // 로그인은 탭마다 따로이므로, 열려 있는 과학구리 탭이 있으면 그 탭을 씁니다.
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = tabs.find(item => item.url.split('#')[0] === url.split('#')[0]) || tabs[0];
    if (!tab) return self.clients.openWindow(url);
    await tab.focus();
    tab.postMessage({ type: 'open', url });
  })());
});
