const CACHE_NAME = 'streamcast-v66';
const CDN_CACHE = 'streamcast-cdn-v1';
const STATIC_ASSETS = [
    '/video/',
    '/video/index.html',
    '/video/playlist.html',
    '/video/search.html',
    '/video/common.js',
    '/video/ui-dialog.js',
    '/video/yt-auth-ui.js',
    '/video/vendor/hls.min.js',
    '/video/default_thumb.jpg',
    '/video/favicon.svg',
    '/video/icon-192.png',
    '/video/icon-512.png',
    '/video/apple-touch-icon.png',
    '/video/manifest.json'
];
const CDN_HOSTS = new Set([
    'cdn.tailwindcss.com',
    'cdnjs.cloudflare.com',
    'vjs.zencdn.net',
    'cdn.jsdelivr.net'
]);

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS).catch(() => {}))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => Promise.all(
            keys.filter((key) => key !== CACHE_NAME && key !== CDN_CACHE).map((key) => caches.delete(key))
        ))
    );
    self.clients.claim();
});

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);

    // 外部CDNライブラリ (Tailwind / FontAwesome / Video.js / HLS.js) は Cache-First で高速化
    if (CDN_HOSTS.has(url.hostname)) {
        event.respondWith(
            caches.open(CDN_CACHE).then((cache) =>
                cache.match(event.request).then((cached) => {
                    const netFetch = fetch(event.request).then((resp) => {
                        if (resp && (resp.status === 200 || resp.type === 'opaque')) {
                            cache.put(event.request, resp.clone()).catch(() => {});
                        }
                        return resp;
                    }).catch(() => cached);
                    return cached || netFetch;
                })
            )
        );
        return;
    }

    // dynamic / streaming / admin pages are never cached
    if (
        url.pathname.includes('/api/') ||
        url.pathname.includes('/stream/') ||
        url.pathname.includes('/uploads/') ||
        url.pathname.includes('/ws') ||
        url.pathname.includes('/watch') ||
        url.pathname.includes('/manage') ||
        url.pathname.includes('/remote') ||
        url.pathname.includes('/tv-activate') ||
        url.pathname.includes('/shorts') ||
        url.pathname.includes('/history') ||
        url.pathname.endsWith('.php')
    ) {
        return;
    }

    event.respondWith(
        fetch(event.request)
            .then((networkResponse) => {
                if (networkResponse && networkResponse.status === 200) {
                    const clone = networkResponse.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
                }
                return networkResponse;
            })
            .catch(() => caches.match(event.request).then((cached) => {
                if (cached) return cached;
                if (event.request.mode === 'navigate') {
                    return caches.match('/video/index.html').then((fb) => fb || new Response('Offline', { status: 503 }));
                }
                return new Response('', { status: 503 });
            }))
    );
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const targetUrl = (event.notification && event.notification.data && event.notification.data.url) || '/video/';
    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
            for (const c of list) {
                if (c.url && c.url.includes('/video/') && 'focus' in c) {
                    if (typeof c.navigate === 'function') c.navigate(targetUrl).catch(() => {});
                    return c.focus();
                }
            }
            if (clients.openWindow) return clients.openWindow(targetUrl);
        })
    );
});
