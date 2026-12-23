// «Жучий Рой» без интернета: один раз загрузилась — дальше открывается из памяти браузера.
// Имена файлов игры содержат отпечаток версии (roy-xxxxxxxxxx.*), у каждой версии своя полка; старую убираем, когда новая скачана целиком.
var NAME = /roy-[0-9a-f]{10}/, BIG = [".js", ".wasm", ".pck"];
self.addEventListener("install", function () { self.skipWaiting() });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()) });

function full(k) { return caches.open(k).then(function (c) { return Promise.all(["page"].concat(BIG.map(function (x) { return k + x })).map(function (f) { return c.match(f) })) }).then(function (a) { return a.every(Boolean) }) }
function shelves() { return caches.keys().then(function (l) { return l.filter(function (k) { return NAME.test(k) }) }) }
function tidy(k) { return full(k).then(function (ok) {
  if (!ok) return;
  return shelves().then(function (l) { return Promise.all(l.map(function (x) { if (x != k) return caches.delete(x) })) })
    .then(function () { return self.clients.matchAll() }).then(function (l) { l.forEach(function (w) { w.postMessage("offline-ok") }) });
}) }
function saved() { return shelves().then(function (l) { return Promise.all(l.map(full)).then(function (ok) { var k = l.filter(function (_, i) { return ok[i] }).pop(); return k && caches.open(k).then(function (c) { return c.match("page") }) }) }) }

// страница: сначала сеть (вдруг новая версия), нет ответа 4 секунды — своя копия
function page(e) {
  var net = fetch(e.request).then(function (r) {
    if (r.ok) { var c = r.clone(); e.waitUntil(c.text().then(function (t) { var m = t.match(NAME); if (!m) return; return caches.open(m[0]).then(function (s) { return s.put("page", new Response(t, { headers: { "content-type": "text/html; charset=utf-8" } })) }).then(function () { return tidy(m[0]) }) }).catch(function () {})) }
    return r;
  });
  var slow = new Promise(function (ok) { setTimeout(ok, 4000) }).then(saved).then(function (r) { return r || net });
  return Promise.race([net.then(function (r) { return r.ok ? r : saved().then(function (s) { return s || r }) }, function (x) { return saved().then(function (s) { if (s) return s; throw x }) }), slow]);
}
self.addEventListener("fetch", function (e) {
  var u = new URL(e.request.url); if (e.request.method != "GET" || u.origin != location.origin) return;
  var f = u.pathname.split("/").pop(); if (e.request.mode == "navigate" || f == "") return e.respondWith(page(e));
  var m = f.match(NAME), k = m ? m[0] : "roy-common";
  if (!m && !/^(icon\.png|roy\.webmanifest)$/.test(f)) return;
  e.respondWith(caches.open(k).then(function (c) { return c.match(f).then(function (hit) {
    return hit || fetch(e.request).then(function (r) {
      if (r.status == 200) e.waitUntil(c.put(f, r.clone()).then(function () { if (m) return tidy(k) }).catch(function () {}));   // места нет — просто играем из сети
      return r;
    });
  }) }));
});
