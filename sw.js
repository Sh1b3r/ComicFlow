const SHELL_CACHE = 'comicflow-shell-v4';
const MEDIA_CACHE = 'comicflow-media-v1';
const MAX_MEDIA_ENTRIES = 260;

const SHELL_ASSETS = [
    './',
    './index.html',
    './comicflow.css',
    './comicflow.js',
    './favicon.svg',
    './icon-192.png',
    './icon-512.png',
    './manifest.json'
];

self.addEventListener('install', (e) => {
    e.waitUntil(
        caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (e) => {
    const keep = new Set([SHELL_CACHE, MEDIA_CACHE]);
    e.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.map((k) => (!keep.has(k) ? caches.delete(k) : Promise.resolve())))
        )
    );
    self.clients.claim();
});

async function trimCache(cacheName, maxEntries) {
    try {
        const cache = await caches.open(cacheName);
        const keys = await cache.keys();
        if (keys.length > maxEntries) {
            const overflow = keys.length - maxEntries;
            await Promise.all(keys.slice(0, overflow).map((req) => cache.delete(req)));
        }
    } catch (_) {}
}

function isComicMediaRequest(url) {
    return (
        url.pathname.includes('/images/') ||
        url.hostname === 'cdn.jsdelivr.net'
    ) && /\.(jpg|jpeg|png|webp|avif)(\?.*)?$/i.test(url.pathname);
}

self.addEventListener('fetch', (e) => {
    if (e.request.method !== 'GET') return;
    const url = new URL(e.request.url);
    if (!url.protocol.startsWith('http')) return;

    // Cache-first for comic panels & covers so read issues work 100% offline and load instantaneously
    if (isComicMediaRequest(url)) {
        e.respondWith(
            caches.open(MEDIA_CACHE).then(async (cache) => {
                const cached = await cache.match(e.request);
                if (cached) return cached;
                try {
                    const networkRes = await fetch(e.request);
                    if (networkRes && networkRes.ok) {
                        cache.put(e.request, networkRes.clone()).then(() => trimCache(MEDIA_CACHE, MAX_MEDIA_ENTRIES));
                    }
                    return networkRes;
                } catch (_) {
                    return cached || new Response('', { status: 504 });
                }
            })
        );
        return;
    }

    // Network-first with offline cache fallback for app shell
    e.respondWith(
        fetch(e.request)
            .then((networkRes) => {
                if (networkRes && networkRes.ok && url.origin === self.location.origin) {
                    const clone = networkRes.clone();
                    caches.open(SHELL_CACHE).then((c) => c.put(e.request, clone)).catch(() => {});
                }
                return networkRes;
            })
            .catch(() =>
                caches.match(e.request).then((res) => {
                    if (res) return res;
                    if (e.request.mode === 'navigate') return caches.match('./index.html');
                    return new Response('', { status: 504 });
                })
            )
    );
});
