/* sw.js - NoPower Field GIS Service Worker (Offline App Shell + Explicit Offline Tile Cache) */
'use strict';

const SW_VERSION = '1.0.3';
const APP_SHELL_CACHE = `nopower-shell-v${SW_VERSION}`;
const VENDOR_CACHE = `nopower-vendor-v${SW_VERSION}`;
// NOTE: OFFLINE_TILES_CACHE must NOT be deleted on SW version updates so downloaded packs persist.
const OFFLINE_TILES_CACHE = 'nopower-offline-tiles-v1';

const APP_SHELL_ASSETS = [
    './',
    './index.html',
    './styles.css',
    './core.js',
    './app.js',
    './search_addon.js',
    './navigation.js',
    './offline_map.js',
    './manifest.webmanifest',
    './favicon.png',
    './logo.jpg',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/icon-maskable-512.png'
];

const VENDOR_ASSETS = [
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
    'https://unpkg.com/leaflet@1.9.4/dist/images/layers.png',
    'https://unpkg.com/leaflet@1.9.4/dist/images/layers-2x.png',
    'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
    'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
    'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
    'https://unpkg.com/leaflet.markercluster@1.4.1/dist/MarkerCluster.css',
    'https://unpkg.com/leaflet.markercluster@1.4.1/dist/MarkerCluster.Default.css',
    'https://unpkg.com/leaflet.markercluster@1.4.1/dist/leaflet.markercluster.js',
    'https://cdn.jsdelivr.net/npm/proj4@2.9.0/dist/proj4.min.js',
    'https://cdn.sheetjs.com/xlsx-0.20.0/package/dist/xlsx.full.min.js',
    'https://unpkg.com/localforage@1.10.0/dist/localforage.min.js',
    'https://unpkg.com/pinyin-pro'
];

const LIVE_API_HOST_PATTERNS = [
    /^api\.nlsc\.gov\.tw$/i,
    /^geocode\.arcgis\.com$/i,
    /^brouter\.de$/i,
    /^router\.project-osrm\.org$/i,
    /^api\.openrouteservice\.org$/i,
    /^linspace\.somee\.com$/i
];

const VENDOR_HOST_PATTERNS = [
    /^unpkg\.com$/i,
    /^cdn\.jsdelivr\.net$/i,
    /^cdn\.sheetjs\.com$/i
];

function isGoogleHost(hostname) {
    return /^mt\d*\.google\.com$/i.test(hostname) ||
        /^maps\.googleapis\.com$/i.test(hostname) ||
        /(^|\.)google\.com$/i.test(hostname);
}

function isLiveApiHost(hostname) {
    return LIVE_API_HOST_PATTERNS.some((re) => re.test(hostname));
}

function isVendorHost(hostname) {
    return VENDOR_HOST_PATTERNS.some((re) => re.test(hostname));
}

function isAllowedOfflineTileUrl(urlObj) {
    const host = urlObj.hostname.toLowerCase();
    const path = urlObj.pathname;
    if (host === 'wmts.nlsc.gov.tw' && path.startsWith('/wmts/EMAP/')) return true;
    if (host === 'tiles.rudymap.tw' && path.startsWith('/latest/')) return true;
    if (/^[abc]\.tile\.opentopomap\.org$/.test(host)) return true;
    return false;
}

function normalizeTileCacheKey(urlStr) {
    try {
        const u = new URL(urlStr);
        u.search = '';
        if (/^[bc]\.tile\.opentopomap\.org$/i.test(u.hostname)) {
            u.hostname = 'a.tile.opentopomap.org';
        }
        return u.toString();
    } catch (e) {
        return String(urlStr || '').split('?')[0];
    }
}

async function normalizeResponseIfRedirected(resp) {
    if (!resp || !resp.redirected) return resp;
    const blob = await resp.blob();
    const headers = new Headers(resp.headers);
    return new Response(blob, {
        status: resp.status || 200,
        statusText: resp.statusText || 'OK',
        headers
    });
}

async function fetchAndNormalize(url, options) {
    const resp = await fetch(url, Object.assign({ mode: 'cors', redirect: 'follow' }, options || {}));
    if (!resp || !resp.ok) {
        throw new Error(`HTTP ${resp ? resp.status : 'unknown'} for ${url}`);
    }
    return normalizeResponseIfRedirected(resp);
}

async function precacheAppShell() {
    const cache = await caches.open(APP_SHELL_CACHE);
    const results = await Promise.allSettled(
        APP_SHELL_ASSETS.map(async (asset) => {
            const resp = await fetch(asset, { cache: 'reload' });
            if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${asset}`);
            const clean = await normalizeResponseIfRedirected(resp);
            await cache.put(asset, clean);
        })
    );
    const coreFailed = results.slice(0, 8).some((r) => r.status === 'rejected');
    if (coreFailed) {
        throw new Error('Core app shell precache failed');
    }
}

async function precacheVendorAssets() {
    const cache = await caches.open(VENDOR_CACHE);
    await Promise.allSettled(
        VENDOR_ASSETS.map(async (url) => {
            try {
                const existing = await cache.match(url);
                if (existing) return;
                const clean = await fetchAndNormalize(url);
                await cache.put(url, clean);
            } catch (e) {
                // Non-fatal: temporary CDN outage should not block SW install.
            }
        })
    );
}

self.addEventListener('install', (event) => {
    event.waitUntil(
        Promise.all([
            precacheAppShell(),
            precacheVendorAssets()
        ])
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        (async () => {
            const keys = await caches.keys();
            await Promise.all(
                keys.map((key) => {
                    if (key === OFFLINE_TILES_CACHE) return Promise.resolve();
                    if (key.startsWith('nopower-shell-') && key !== APP_SHELL_CACHE) {
                        return caches.delete(key);
                    }
                    if (key.startsWith('nopower-vendor-') && key !== VENDOR_CACHE) {
                        return caches.delete(key);
                    }
                    return Promise.resolve();
                })
            );
            await self.clients.claim();
        })()
    );
});

self.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    } else if (data.type === 'GET_VERSION' && event.source && event.source.postMessage) {
        event.source.postMessage({ type: 'SW_VERSION', version: SW_VERSION });
    }
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (!req || req.method !== 'GET') return;

    let url;
    try {
        url = new URL(req.url);
    } catch (e) {
        return;
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

    const hostname = url.hostname.toLowerCase();

    // 1. Google tiles / maps must NEVER be bulk-cached (ToS).
    if (isGoogleHost(hostname)) return;

    // 2. Live API hosts are network-only.
    if (isLiveApiHost(hostname)) return;

    // 3. Explicit offline tile cache: Cache-First in OFFLINE_TILES_CACHE (no secret caching on browse).
    if (isAllowedOfflineTileUrl(url)) {
        const key = normalizeTileCacheKey(req.url);
        event.respondWith(
            (async () => {
                const cache = await caches.open(OFFLINE_TILES_CACHE);
                const cached = await cache.match(key, { ignoreVary: true });
                if (cached) return cached;
                return fetch(req);
            })()
        );
        return;
    }

    // 4. Google Fonts: Stale-While-Revalidate; return empty CSS if offline and uncached to avoid console errors.
    if (hostname === 'fonts.googleapis.com' || hostname === 'fonts.gstatic.com') {
        event.respondWith(
            (async () => {
                const cache = await caches.open(VENDOR_CACHE);
                const cached = await cache.match(req, { ignoreVary: true });
                const networkPromise = fetch(req).then(async (resp) => {
                    if (resp && (resp.ok || resp.type === 'opaque')) {
                        try { await cache.put(req, resp.clone()); } catch (e) {}
                    }
                    return resp;
                }).catch(() => null);

                if (cached) {
                    event.waitUntil(networkPromise);
                    return cached;
                }
                const fresh = await networkPromise;
                if (fresh) return fresh;
                if (hostname === 'fonts.googleapis.com') {
                    return new Response('', { status: 200, headers: { 'Content-Type': 'text/css' } });
                }
                return Response.error();
            })()
        );
        return;
    }

    // 5. Vendor CDNs (Leaflet, MarkerCluster, proj4, SheetJS, localforage, pinyin-pro): Cache-First.
    if (isVendorHost(hostname)) {
        event.respondWith(
            (async () => {
                const cache = await caches.open(VENDOR_CACHE);
                const cached = (await cache.match(req, { ignoreSearch: false, ignoreVary: true })) ||
                    (await cache.match(req.url, { ignoreVary: true }));
                if (cached) return cached;
                try {
                    const fresh = await fetch(req, { mode: 'cors', redirect: 'follow' });
                    if (fresh && fresh.ok) {
                        const clean = await normalizeResponseIfRedirected(fresh);
                        try { await cache.put(req.url, clean.clone()); } catch (e) {}
                        return clean;
                    }
                    return fresh;
                } catch (e) {
                    const fallback = await cache.match(req, { ignoreSearch: true, ignoreVary: true });
                    if (fallback) return fallback;
                    throw e;
                }
            })()
        );
        return;
    }

    // 6. Same-origin app shell & navigation: Network-First, fallback to APP_SHELL_CACHE.
    if (url.origin === self.location.origin) {
        const isNav = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
        event.respondWith(
            (async () => {
                const cache = await caches.open(APP_SHELL_CACHE);
                try {
                    const fresh = await fetch(req);
                    if (fresh && fresh.ok) {
                        const clean = await normalizeResponseIfRedirected(fresh);
                        try { await cache.put(req, clean.clone()); } catch (e) {}
                        return clean;
                    }
                    if (isNav) {
                        return (await cache.match('./index.html', { ignoreVary: true })) ||
                            (await cache.match('./', { ignoreVary: true })) || fresh;
                    }
                    return fresh;
                } catch (e) {
                    const cached = await cache.match(req, { ignoreSearch: isNav, ignoreVary: true });
                    if (cached) return cached;
                    if (isNav) {
                        return (await cache.match('./index.html', { ignoreVary: true })) ||
                            (await cache.match('./', { ignoreVary: true })) ||
                            new Response('<h1>離線中</h1><p>尚未快取主頁面，請先於有網路時開啟一次。</p>', {
                                status: 503,
                                headers: { 'Content-Type': 'text/html; charset=utf-8' }
                            });
                    }
                    throw e;
                }
            })()
        );
    }
});
