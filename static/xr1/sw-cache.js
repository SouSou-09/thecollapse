/* XR V1 Service Worker の読み込み高速化用キャッシュ
   1) UV 本体（bundle / client / config / handler）: プロキシ先のページを開くたびに各ページ・各 iframe が
      4本を読み込み、毎回サーバーへ再検証(304)の往復が発生していた。Service Worker の版ごとに保存して返す。
      ファイルが変わると index.js の版スタンプも変わり Service Worker ごと入れ替わるので、古い版は残らない。
   2) 書き換え済みのスクリプト / CSS: bare の通信は宛先URLが全て同じため、ブラウザのHTTPキャッシュが使えず
      （cache: 'no-store'）、再訪問のたびに再ダウンロードと UV の書き換え（YouTube の base.js は2.6MBで約0.6秒）を
      していた。ここでは「宛先URL」をキーに、配信元がキャッシュを許可した応答（public かつ max-age あり、
      Set-Cookie なし）だけを、その期限内（最大7日）に限って保存する。 */
(function () {
  var RUNTIME_PREFIX = 'tc-xr1-runtime-';
  var ASSET_CACHE = 'tc-xr1-assets-v1';
  var RUNTIME = ['/xr1/xr.bundle.js', '/xr1/xr.client.js', '/xr1/xr.config.js', '/xr1/xr.handler.js'];
  var MAX_AGE_CAP = 7 * 24 * 3600;
  var MIN_MAX_AGE = 60;
  var MAX_ENTRIES = 600;
  var MAX_BYTES = 8 * 1024 * 1024;
  var MAX_MEDIA_BYTES = 2 * 1024 * 1024;
  var EXPIRES_HEADER = 'x-tc-cache-expires';
  var noStoreUrls = new Set();
  var putCount = 0;

  function runtimeCacheName() { return RUNTIME_PREFIX + String(self.__tcSwBuild || 'dev'); }

  function precacheRuntime() {
    return caches.open(runtimeCacheName()).then(function (c) {
      return Promise.all(RUNTIME.map(function (p) {
        return fetch(p, { cache: 'no-cache' }).then(function (r) { if (r.ok) return c.put(p, r); }).catch(function () {});
      }));
    }).catch(function () {});
  }

  function cleanupRuntime() {
    var keep = runtimeCacheName();
    return caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k.indexOf(RUNTIME_PREFIX) === 0 && k !== keep; })
        .map(function (k) { return caches.delete(k); }));
    }).catch(function () {});
  }

  self.addEventListener('install', function (event) { event.waitUntil(precacheRuntime()); });
  self.addEventListener('activate', function (event) { event.waitUntil(cleanupRuntime()); });

  // プロキシ先ページからの UV 本体の読み込み。該当しなければ null
  async function runtime(request) {
    if (request.method !== 'GET') return null;
    var u = new URL(request.url);
    if (u.origin !== self.location.origin || u.search || RUNTIME.indexOf(u.pathname) < 0) return null;
    try {
      var c = await caches.open(runtimeCacheName());
      var hit = await c.match(u.pathname);
      if (hit) return hit;
      var r = await fetch(u.pathname, { cache: 'no-cache' });
      if (r.ok) { try { await c.put(u.pathname, r.clone()); } catch (e) {} }
      return r;
    } catch (e) {
      return null;
    }
  }

  function assetKey(remote, dest) {
    return remote + (remote.indexOf('?') < 0 ? '?' : '&') + '__tc_dest=' + dest;
  }

  function isAssetRequest(request) {
    var d = request.destination;
    return request.method === 'GET' &&
      (d === 'script' || d === 'style' || d === 'font' || d === 'image') &&
      !request.headers.has('range');
  }

  function maxBytesFor(dest) {
    return (dest === 'image' || dest === 'font') ? MAX_MEDIA_BYTES : MAX_BYTES;
  }

  function cacheLifetime(res) {
    if (res.status !== 200) return 0;
    var cc = String(res.headers.get('cache-control') || '').toLowerCase();
    if (!cc || /(^|,)\s*(no-store|no-cache|private)\b/.test(cc)) return 0;
    var vary = String(res.headers.get('vary') || '').toLowerCase();
    if (/\*|cookie|authorization/.test(vary)) return 0;
    var m = /(?:^|,)\s*max-age\s*=\s*(\d+)/.exec(cc);
    var maxAge = m ? parseInt(m[1], 10) : 0;
    var age = parseInt(res.headers.get('age') || '0', 10) || 0;
    var life = Math.min(maxAge, MAX_AGE_CAP) - age;
    return life >= MIN_MAX_AGE ? life : 0;
  }

  // 応答に Set-Cookie があった宛先は保存しない（sw.js の beforemod から呼ぶ）
  function normalize(u) { try { return new URL(String(u)).href; } catch (e) { return String(u); } }
  function markNoStore(remote) { if (remote) noStoreUrls.add(normalize(remote)); }

  async function matchAsset(request, remote) {
    if (!remote || !isAssetRequest(request)) return null;
    try {
      var c = await caches.open(ASSET_CACHE);
      var key = assetKey(remote, request.destination);
      var hit = await c.match(key);
      if (!hit) return null;
      if (Number(hit.headers.get(EXPIRES_HEADER) || 0) <= Date.now()) { c.delete(key); return null; }
      var headers = new Headers(hit.headers);
      headers.delete(EXPIRES_HEADER);
      return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers: headers });
    } catch (e) {
      return null;
    }
  }

  function trim(c) {
    return c.keys().then(function (keys) {
      var extra = keys.length - MAX_ENTRIES;
      var jobs = [];
      for (var i = 0; i < extra; i++) jobs.push(c.delete(keys[i]));
      return Promise.all(jobs);
    });
  }

  // 応答はそのまま返し、保存条件を満たすときだけ複製を裏で保存する
  function storeAsset(request, remote, res, waitUntil) {
    try {
      if (!remote || !res || !isAssetRequest(request)) return res;
      var tainted = noStoreUrls.delete(String(remote)) | noStoreUrls.delete(normalize(remote));
      var life = cacheLifetime(res);
      if (tainted || !life) return res;
      var limit = maxBytesFor(request.destination);
      var len = Number(res.headers.get('content-length') || 0);
      if (len > limit) return res;
      var copy = res.clone();
      var job = (async function () {
        var blob = await copy.blob();
        if (blob.size > limit) return;
        var headers = new Headers(copy.headers);
        headers.set(EXPIRES_HEADER, String(Date.now() + life * 1000));
        var c = await caches.open(ASSET_CACHE);
        await c.put(assetKey(remote, request.destination),
          new Response(blob, { status: copy.status, statusText: copy.statusText, headers: headers }));
        if (++putCount % 20 === 0) await trim(c);
      })().catch(function () {});
      if (waitUntil) { try { waitUntil(job); } catch (e) {} }
    } catch (e) {}
    return res;
  }

  self.TCSwCache = { runtime: runtime, matchAsset: matchAsset, storeAsset: storeAsset, markNoStore: markNoStore };
})();
