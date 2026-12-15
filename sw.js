"use strict";
/*
 * Service Worker v2（スペース通りUI）
 * - アプリ本体（shell）はネットワーク優先。差し替え直後から新しい画面が出る。
 * - 暗号文シャードは別キャッシュにキャッシュ優先で残す（UI更新で再ダウンロードしない）。
 * - 復号済みデータやパスワードは一切キャッシュしない。
 */
const SHELL_CACHE = "archive-shell-v2";
const DATA_CACHE = "archive-data-v1";
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== SHELL_CACHE && k !== DATA_CACHE)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;

  // manifest はネットワーク優先（失敗時はキャッシュ）
  if (url.pathname.endsWith("/data/manifest.json")) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(DATA_CACHE).then((cache) => cache.put(event.request, copy));
          return res;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // 暗号文シャードはキャッシュ優先（中身は暗号文なので保存してよい）
  if (url.pathname.includes("/data/") && url.pathname.endsWith(".enc.json")) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(DATA_CACHE).then((cache) => cache.put(event.request, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  // アプリ本体はネットワーク優先（古い画面を残さない）、失敗時はキャッシュ
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request)
        .then((cached) => cached || caches.match("./index.html")))
  );
});
