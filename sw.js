"use strict";
// service worker：画面のファイルを端末にしまい、ネットの無い所（大会の会場）でもホーム画面から開けるようにする。
//
// 動き（ネットを先に見る）：
// - ネットがあれば、毎回ネットから取って画面に出し、しまってあるものも新しくする → 直した画面は次に開いたときから出る。
//   localhost の開発で古い版が残ることも無い
// - ネットが無い・3 秒で返事が無いときは、しまってあるものを出す
// - VERSION は「しまう箱」の名前。しまうファイルを足す・減らすときに 1 つ上げる（古い箱は消える）。
//   ファイルの中身を直しただけなら上げなくても上の動きで入れ替わる
// パスはすべて sw.js からの相対。GitHub Pages のサブパス（/<リポジトリ名>/）でもルートでも動く。
const VERSION = 2;   // 2：course.js（走行の位置と地図）を足した（2026-12-14）
const CACHE = "rt-debug-v" + VERSION;
const FILES = [
  "./", "index.html", "style.css", "link.js", "chart.js", "course.js", "app.js", "manifest.webmanifest",
  "icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-192.png", "icon-maskable-512.png",
];
const NET_TIMEOUT_MS = 3000;   // 電波の弱い所で待ちすぎないため。ファイルは合わせて約 50 KB で、ふつうは 1 秒かからない

self.addEventListener("install", e => {
  // HTTP の一時置き（GitHub Pages は 10 分）を通さず、いまの版を取ってしまう
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(FILES.map(f => new Request(f, { cache: "reload" }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("rt-debug-") && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// リダイレクトを経た応答はそのまま画面の読み込みに使えない（Chrome がはねる）ので、中身だけ写す
async function clean(res) {
  if (!res.redirected) return res;
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}

async function fromNet(req) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), NET_TIMEOUT_MS);
  try {
    return await clean(await fetch(req.url, { cache: "no-cache", signal: ctl.signal }));   // 変わっていなければ 304 で軽い
  } finally {
    clearTimeout(t);
  }
}

self.addEventListener("fetch", e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || !url.pathname.startsWith(new URL("./", self.location).pathname)) return;
  const nav = req.mode === "navigate";
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // 置き場所の中の、しまう対象のファイルか（?auto=sim などの付け足しは無視する）
    const key = nav ? new URL("./", self.location).href : url.origin + url.pathname;
    try {
      const res = await fromNet(req);
      if (res.ok && (nav || FILES.some(f => new URL(f, self.location).href === key))) cache.put(key, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(key) || (nav && await cache.match(new URL("index.html", self.location).href));
      if (hit) return hit;
      throw err;
    }
  })());
});
