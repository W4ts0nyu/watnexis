const CACHE_NAME = "watnexis-shell-v8";

const SHELL_ASSETS = [
  "/",
  "/index.html",
  "/app.js",
  "/app.css",
  "/vendor/qrcode.js",
  "/manifest.json",
  "/icons/icon-192.png",
  "/icons/icon-512.png"
];

// 安裝 Service Worker
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

// 啟用時清理舊版網站快取與舊版 Share Target 分享檔案快取
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("watnexis-shell-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => caches.delete("watnexis-share"))
      .then(() => self.clients.claim())
  );
});

// 網路請求處理
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // API 和 WebSocket 不使用一般快取
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws")) return;

  // 一般網頁資源快取
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok && event.request.method === "GET") {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
