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
  if (j.pickedAt && j.pickedAt >= (j.finishedAt || '')) return { title: j.pickState === 'failed' ? '仕入れの結びつけ：うまくいきませんでした' : '仕入れを結びつけました', body: (r.title || r.item || '').slice(0, 40) };
  if (j.status === 'failed') return { title: '下書き：うまくいきませんでした', body: (j.note || '').slice(0, 120) || 'アプリで理由を見てください' };
  return {
    title: '下書きに保存しました' + (r.price ? ' ' + yen(r.price) : ''),
    body: (r.title || '').slice(0, 40) + (r.item && !r.sure ? '（在庫は要確認）' : ''),
  };
}
// 知らせた下書き（id@時刻）を覚えておき、まだ知らせていない一番新しい物を出す。押すとその下書きのカードへ（2026-12-10）
var SEEN_URL = '/shitagaki/__seen';
function evAt(x) { return (x.pickedAt && x.pickedAt > (x.finishedAt || '')) ? x.pickedAt : (x.finishedAt || ''); }
function readSeen() {
  return caches.open('shitagaki-key').then(function (c) { return c.match(SEEN_URL); })
    .then(function (r) { return r ? r.json() : []; }).catch(function () { return []; });
}
function writeSeen(a) {
  return caches.open('shitagaki-key').then(function (c) { return c.put(SEEN_URL, new Response(JSON.stringify(a.slice(-40)))); }).catch(function () {});
}
self.addEventListener('push', function (e) {
  var fallback = { title: 'メルカリの下書きができました', body: 'アプリを開いて見てください' };
  e.waitUntil(Promise.all([readKey(), readSeen()]).then(function (kv) {
    var key = kv[0], seen = kv[1] || [];
    if (!key) return fallback;
    return fetch('/api/shitagaki', { headers: { 'x-nesage-key': key }, cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var js = (j.jobs || []).filter(function (x) { return (x.status === 'done' || x.status === 'failed') && evAt(x); })
          .sort(function (a, b) { return evAt(a) < evAt(b) ? 1 : -1; });
        var x = js.filter(function (y) { return seen.indexOf(y.id + '@' + evAt(y)) < 0; })[0] || js[0];
        if (!x) return fallback;
        var n = describe(x); n.job = x.id;
        seen.push(x.id + '@' + evAt(x));
        return writeSeen(seen).then(function () { return n; });
      })
      .catch(function () { return fallback; });
  }).then(function (n) {
    return self.registration.showNotification(n.title, { body: n.body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: n.job ? 'shitagaki-' + n.job : 'shitagaki-result', renotify: true, data: { job: n.job || '' } });
  }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var job = (e.notification.data && e.notification.data.job) || '';
  var url = '/shitagaki/' + (job ? '#job-' + job : '');
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (cs) {
    for (var i = 0; i < cs.length; i++) {
      if (cs[i].url.indexOf('/shitagaki/') >= 0 && 'focus' in cs[i]) {
        if (job) cs[i].postMessage({ job: job });
        return cs[i].focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});
