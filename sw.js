/* ============================================================================
   Service Worker — Lịch Làm Việc P. Chiết – Đóng Gói (V2.4)
   - Luôn lấy bản mới từ mạng trước, lỗi mạng mới dùng bản đã lưu
   - Nhận Web Push; KHÔNG hiện thông báo hệ thống khi app đang mở (màn hình đang hiển thị)
   - Chấm đỏ số thông báo trên icon ứng dụng
   ============================================================================ */
"use strict";

var SW_VERSION = "2.4";
var CACHE_NAME = "pcdg-shell-v" + SW_VERSION;
var META_CACHE = "pcdg-meta";
var BADGE_KEY = "./__badge_count";

var PRECACHE_URLS = [
    "./",
    "./index.html",
    "./manifest.webmanifest",
    "./icons/icon-192.png",
    "./icons/icon-512.png",
    "./icons/icon-maskable-512.png",
    "./icons/apple-touch-icon.png"
];

self.addEventListener("install", function (event) {
    event.waitUntil(
        caches.open(CACHE_NAME).then(function (cache) {
            return Promise.all(PRECACHE_URLS.map(function (u) {
                return cache.add(new Request(u, { cache: "reload" })).catch(function () {});
            }));
        }).then(function () { return self.skipWaiting(); })
    );
});

self.addEventListener("activate", function (event) {
    event.waitUntil(
        caches.keys().then(function (keys) {
            return Promise.all(keys.map(function (k) {
                if (k !== CACHE_NAME && k !== META_CACHE && k.indexOf("pcdg-shell") === 0) return caches.delete(k);
                return null;
            }));
        }).then(function () { return self.clients.claim(); })
    );
});

self.addEventListener("fetch", function (event) {
    var req = event.request;
    if (req.method !== "GET") return;
    var url = new URL(req.url);
    if (url.origin !== self.location.origin) return;
    if (url.searchParams.has("_v")) return;

    event.respondWith(
        fetch(req, { cache: "no-cache" }).then(function (res) {
            if (res && res.ok) {
                var copy = res.clone();
                caches.open(CACHE_NAME).then(function (cache) { cache.put(req, copy); }).catch(function () {});
            }
            return res;
        }).catch(function () {
            return caches.match(req).then(function (hit) {
                if (hit) return hit;
                if (req.mode === "navigate") {
                    return caches.match("./index.html").then(function (idx) { return idx || caches.match("./"); });
                }
                return Response.error();
            });
        })
    );
});

function readBadgeCount() {
    return caches.open(META_CACHE).then(function (c) { return c.match(BADGE_KEY); })
        .then(function (r) { return r ? r.text() : "0"; })
        .then(function (t) { var n = parseInt(t, 10); return isNaN(n) ? 0 : n; })
        .catch(function () { return 0; });
}
function writeBadgeCount(n) {
    return caches.open(META_CACHE).then(function (c) { return c.put(BADGE_KEY, new Response(String(n))); }).catch(function () {});
}
function applyAppBadge(n) {
    try {
        if (self.navigator && typeof self.navigator.setAppBadge === "function") {
            if (n > 0) return self.navigator.setAppBadge(n).catch(function () {});
            if (typeof self.navigator.clearAppBadge === "function") return self.navigator.clearAppBadge().catch(function () {});
        }
    } catch (e) {}
    return Promise.resolve();
}

self.addEventListener("push", function (event) {
    var data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch (e) {
        data = { body: event.data ? event.data.text() : "" };
    }
    var title = data.title || "Lịch làm việc P. Chiết – Đóng Gói";

    event.waitUntil((async function () {
        var list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        var appOpen = list.some(function (c) { return c.visibilityState === "visible"; });
        if (appOpen) return;

        var count = (await readBadgeCount()) + 1;
        await writeBadgeCount(count);
        await self.registration.showNotification(title, {
            body: data.body || "",
            icon: "./icons/icon-192.png",
            badge: "./icons/icon-192.png",
            tag: data.tag || "pcdg-schedule",
            renotify: true,
            data: { url: data.url || "./" }
        });
        await applyAppBadge(count);
    })());
});

self.addEventListener("notificationclick", function (event) {
    event.notification.close();
    var target = new URL((event.notification.data && event.notification.data.url) || "./", self.registration.scope).href;
    event.waitUntil((async function () {
        await writeBadgeCount(0);
        await applyAppBadge(0);
        var list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        for (var i = 0; i < list.length; i++) {
            var c = list[i];
            if (c.url.indexOf(self.registration.scope) === 0 && "focus" in c) return c.focus();
        }
        if (self.clients.openWindow) return self.clients.openWindow(target);
        return null;
    })());
});

self.addEventListener("message", function (event) {
    var msg = event.data || {};
    if (msg.type === "CLEAR_BADGE") {
        event.waitUntil(writeBadgeCount(0).then(function () { return applyAppBadge(0); }));
    } else if (msg.type === "SET_BADGE") {
        var n = Number(msg.count) || 0;
        event.waitUntil(writeBadgeCount(n).then(function () { return applyAppBadge(n); }));
    } else if (msg.type === "SKIP_WAITING") {
        self.skipWaiting();
    }
});
