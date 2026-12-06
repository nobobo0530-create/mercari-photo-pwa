// メルカリ写真の「メルカリ下書き」画面の通知だけを受け持つ Service Worker（2026-12-06）。
// Mac が下書きを作り終えると、中身の無い知らせ（push）が届く。ここで最新の結果を読みに行き、通知にして出す。
var KEY_URL = '/shitagaki/__k';

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

function readKey() {
  return caches.open('shitagaki-key').then(function (c) { return c.match(KEY_URL); })
    .then(function (r) { return r ? r.text() : ''; }).catch(function () { return ''; });
}
function yen(n) { return '¥' + Number(n || 0).toLocaleString('ja-JP'); }
function describe(j) {
  var r = j.result || {};
  if (j.status === 'failed') return { title: '下書き：うまくいきませんでした', body: (j.note || '').slice(0, 120) || 'アプリで理由を見てください' };
  return {
    title: '下書きに保存しました' + (r.price ? ' ' + yen(r.price) : ''),
    body: (r.title || '').slice(0, 40) + (r.item && !r.sure ? '（在庫は要確認）' : ''),
  };
}
self.addEventListener('push', function (e) {
  var fallback = { title: 'メルカリの下書きができました', body: 'アプリを開いて見てください' };
  e.waitUntil(readKey().then(function (key) {
    if (!key) return fallback;
    return fetch('/api/shitagaki', { headers: { 'x-nesage-key': key }, cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var js = (j.jobs || []).filter(function (x) { return (x.status === 'done' || x.status === 'failed') && x.finishedAt; })
          .sort(function (a, b) { return a.finishedAt < b.finishedAt ? 1 : -1; });
        return js[0] ? describe(js[0]) : fallback;
      })
      .catch(function () { return fallback; });
  }).then(function (n) {
    return self.registration.showNotification(n.title, { body: n.body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: 'shitagaki-result', renotify: true });
  }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (cs) {
    for (var i = 0; i < cs.length; i++) { if (cs[i].url.indexOf('/shitagaki/') >= 0 && 'focus' in cs[i]) return cs[i].focus(); }
    return self.clients.openWindow('/shitagaki/');
  }));
});
