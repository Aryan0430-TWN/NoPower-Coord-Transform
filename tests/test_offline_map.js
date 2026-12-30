/**
 * tests/test_offline_map.js - Stage 3 離線地圖 / PWA 單元測試
 * 執行方式：node tests/test_offline_map.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const offline = require('../offline_map.js');

const ROOT = path.join(__dirname, '..');

function makeMemoryCacheStorage() {
    const cachesMap = new Map();
    return {
        async open(name) {
            if (!cachesMap.has(name)) cachesMap.set(name, new Map());
            const store = cachesMap.get(name);
            return {
                async match(req) {
                    const key = typeof req === 'string' ? req : req.url;
                    const v = store.get(key);
                    return v ? v.clone() : undefined;
                },
                async put(req, resp) {
                    const key = typeof req === 'string' ? req : req.url;
                    store.set(key, resp.clone());
                },
                async delete(req) {
                    const key = typeof req === 'string' ? req : req.url;
                    return store.delete(key);
                },
                async keys() {
                    return Array.from(store.keys()).map((u) => ({ url: u }));
                }
            };
        },
        async delete(name) {
            return cachesMap.delete(name);
        },
        _dump(name) {
            return cachesMap.get(name) || new Map();
        }
    };
}

function makeMemoryMetaStore() {
    const map = new Map();
    return {
        async getItem(k) { return map.has(k) ? map.get(k) : null; },
        async setItem(k, v) { map.set(k, JSON.parse(JSON.stringify(v))); }
    };
}

async function main() {
    let passed = 0;
    let failed = 0;

    async function test(name, fn) {
        try {
            await fn();
            console.log(`✅ [PASS] ${name}`);
            passed++;
        } catch (err) {
            console.error(`❌ [FAIL] ${name}: ${err.message}`);
            failed++;
        }
    }

    await test('tile math: lngToTileX / latToTileY / normalizeBounds / clampZoomRange', () => {
        assert.equal(offline.lngToTileX(121.7485, 15), 27465);
        assert.equal(offline.latToTileY(25.1285, 15), 14019);

        const nb = offline.normalizeBounds({ south: 25.2, north: 25.05, west: 121.85, east: 121.65 });
        assert.deepEqual(nb, { south: 25.05, west: 121.65, north: 25.2, east: 121.85 });
        assert.equal(offline.normalizeBounds({ south: 25.1, north: 25.1, west: 121.7, east: 121.7 }), null);

        assert.deepEqual(offline.clampZoomRange(17, 12), { minZoom: 12, maxZoom: 17 });
        assert.deepEqual(offline.clampZoomRange(5, 22), { minZoom: 10, maxZoom: 18 });
    });

    await test('default Keelung bbox (z12-z17, emap+rudymap): exact 12466 tiles & high warning', () => {
        const est = offline.estimateOfflinePack(
            offline.DEFAULT_OFFLINE_BOUNDS,
            12,
            17,
            ['emap', 'rudymap']
        );
        assert.equal(est.valid, true);
        assert.equal(est.perLayer[0].tiles, 6233);
        assert.equal(est.perLayer[1].tiles, 6233);
        assert.equal(est.totalTiles, 12466);
        assert.equal(est.warningLevel, 'high');
        assert.ok(est.estimatedBytes > 300 * 1024 * 1024);
    });

    await test('enumeratePackTiles: EMAP {z}/{y}/{x}, RudyMap {z}/{x}/{y}.png, OpenTopoMap capped at z17', () => {
        const b = { south: 25.128, north: 25.130, west: 121.747, east: 121.750 };
        const tiles = offline.enumeratePackTiles(b, 18, 18, ['emap', 'rudymap', 'opentopomap']);
        const emapTiles = tiles.filter((t) => t.layerId === 'emap');
        const rudyTiles = tiles.filter((t) => t.layerId === 'rudymap');
        const topoTiles = tiles.filter((t) => t.layerId === 'opentopomap');

        assert.ok(emapTiles.length > 0);
        assert.ok(rudyTiles.length > 0);
        assert.equal(topoTiles.length, 0, 'OpenTopoMap should be capped at z17');
        assert.match(emapTiles[0].url, /\/wmts\/EMAP\/default\/GoogleMapsCompatible\/18\/\d+\/\d+$/);
        assert.match(rudyTiles[0].url, /tiles\.rudymap\.tw\/latest\/18\/\d+\/\d+\.png$/);
    });

    await test('downloadOfflinePack: concurrency cap, skip existing, finite retry, 404 no retry', async () => {
        const cachesApi = makeMemoryCacheStorage();
        const storeOverride = makeMemoryMetaStore();
        const b = { south: 25.120, north: 25.135, west: 121.735, east: 121.755 };
        const planned = offline.enumeratePackTiles(b, 16, 16, ['emap']);
        assert.ok(planned.length >= 3, `Expected >= 3 tiles, got ${planned.length}`);

        // Pre-seed first tile to test skip existing
        const c = await cachesApi.open(offline.OFFLINE_TILES_CACHE);
        await c.put(planned[0].url, new Response(new Uint8Array(100), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }));

        let active = 0;
        let maxActive = 0;
        const attempts = new Map();
        const fetchImpl = async (url) => {
            active++;
            if (active > maxActive) maxActive = active;
            const n = (attempts.get(url) || 0) + 1;
            attempts.set(url, n);
            await new Promise((r) => setTimeout(r, 10));
            active--;

            // Second tile fails once with 503 then succeeds
            if (planned[1] && url === planned[1].url && n === 1) {
                return new Response('busy', { status: 503 });
            }
            // Third tile (if any) permanently 404s (must NOT retry)
            if (planned[2] && url === planned[2].url) {
                return new Response('not found', { status: 404 });
            }
            return new Response(new Uint8Array(250), { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
        };

        const res = await offline.downloadOfflinePack(
            { name: '測試包', bounds: b, minZoom: 16, maxZoom: 16, layers: ['emap'], ignoreQuotaPrecheck: true },
            {},
            { fetchImpl, cachesApi, storeOverride, concurrency: 2, requestDelayMs: 0, maxRetries: 2, retryDelays: [5, 5] }
        );

        assert.ok(maxActive <= 2, `Expected concurrency <= 2, got ${maxActive}`);
        assert.equal(attempts.get(planned[0].url) || 0, 0, 'Pre-cached tile should be skipped');
        assert.equal(attempts.get(planned[1].url), 2, '503 tile should retry once and succeed');
        if (planned[2]) {
            assert.equal(attempts.get(planned[2].url), 1, '404 tile must not be retried');
            assert.equal(res.status, 'partial');
            assert.equal(res.pack.failedCount, 1);
        } else {
            assert.equal(res.status, 'complete');
        }
        assert.equal(res.pack.skippedExistingCount, 1);
    });

    await test('downloadOfflinePack: cancel via cancelDownload() stops cleanly and keeps downloaded tiles', async () => {
        const cachesApi = makeMemoryCacheStorage();
        const storeOverride = makeMemoryMetaStore();
        const b = { south: 25.125, north: 25.135, west: 121.740, east: 121.755 };
        let calls = 0;
        const fetchImpl = async () => {
            calls++;
            await new Promise((r) => setTimeout(r, 15));
            if (calls === 2) offline.cancelDownload();
            return new Response(new Uint8Array(120), { status: 200, headers: { 'Content-Type': 'image/png' } });
        };

        const res = await offline.downloadOfflinePack(
            { name: '取消測試', bounds: b, minZoom: 16, maxZoom: 16, layers: ['rudymap'], ignoreQuotaPrecheck: true },
            {},
            { fetchImpl, cachesApi, storeOverride, concurrency: 1, requestDelayMs: 0, retryDelays: [5, 5] }
        );
        assert.equal(res.cancelled, true);
        assert.equal(res.status, 'cancelled');
        assert.equal(res.saved, true);
        assert.ok(res.pack.downloadedCount >= 1);
    });

    await test('downloadOfflinePack: handles QuotaExceededError gracefully', async () => {
        const storeOverride = makeMemoryMetaStore();
        const cachesApi = {
            async open() {
                return {
                    async match() { return undefined; },
                    async put() {
                        const err = new Error('Quota exceeded');
                        err.name = 'QuotaExceededError';
                        throw err;
                    }
                };
            }
        };
        const b = { south: 25.128, north: 25.129, west: 121.747, east: 121.749 };
        const res = await offline.downloadOfflinePack(
            { name: '配額測試', bounds: b, minZoom: 16, maxZoom: 16, layers: ['emap'], ignoreQuotaPrecheck: true },
            {},
            {
                fetchImpl: async () => new Response(new Uint8Array(100), { status: 200 }),
                cachesApi,
                storeOverride,
                concurrency: 1,
                requestDelayMs: 0
            }
        );
        assert.equal(res.quotaExceeded, true);
        assert.equal(res.status, 'quota_exceeded');
    });

    await test('deleteOfflinePack: reference-counted deletion keeps shared tiles', async () => {
        const cachesApi = makeMemoryCacheStorage();
        const storeOverride = makeMemoryMetaStore();
        const b1 = { south: 25.128, north: 25.129, west: 121.747, east: 121.748 };
        const b2 = { south: 25.128, north: 25.129, west: 121.747, east: 121.755 };
        const fetchImpl = async () => new Response(new Uint8Array(80), { status: 200, headers: { 'Content-Type': 'image/png' } });

        const r1 = await offline.downloadOfflinePack(
            { id: 'p1', name: 'P1', bounds: b1, minZoom: 16, maxZoom: 16, layers: ['emap'], ignoreQuotaPrecheck: true },
            {}, { fetchImpl, cachesApi, storeOverride, concurrency: 2, requestDelayMs: 0 }
        );
        const r2 = await offline.downloadOfflinePack(
            { id: 'p2', name: 'P2', bounds: b2, minZoom: 16, maxZoom: 16, layers: ['emap'], ignoreQuotaPrecheck: true },
            {}, { fetchImpl, cachesApi, storeOverride, concurrency: 2, requestDelayMs: 0 }
        );
        assert.ok(r1.ok && r2.ok);
        const beforeCount = cachesApi._dump(offline.OFFLINE_TILES_CACHE).size;

        const del1 = await offline.deleteOfflinePack('p1', { cachesApi, storeOverride });
        assert.equal(del1.ok, true);
        assert.equal(del1.remainingPacks, 1);
        assert.equal(cachesApi._dump(offline.OFFLINE_TILES_CACHE).size, beforeCount, 'Shared tiles must remain when deleting subset pack');

        const del2 = await offline.deleteOfflinePack('p2', { cachesApi, storeOverride });
        assert.equal(del2.ok, true);
        assert.equal(del2.remainingPacks, 0);
        assert.equal(cachesApi._dump(offline.OFFLINE_TILES_CACHE).size, 0, 'All unshared tiles should be removed');
    });

    await test('manifest.webmanifest & sw.js validity and subpath rules', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
        assert.equal(manifest.start_url, './');
        assert.equal(manifest.scope, './');
        assert.equal(manifest.display, 'standalone');
        assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
        for (const ic of manifest.icons) {
            const p = path.join(ROOT, ic.src.replace(/^\.\//, ''));
            assert.ok(fs.existsSync(p), `Missing icon file: ${ic.src}`);
        }

        const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
        new vm.Script(swSrc, { filename: 'sw.js' }); // syntax check
        assert.ok(swSrc.includes('OFFLINE_TILES_CACHE'));
        assert.ok(swSrc.includes('SKIP_WAITING'));
        assert.ok(swSrc.includes('isGoogleHost'));
        assert.ok(swSrc.includes("if (key === OFFLINE_TILES_CACHE) return Promise.resolve();"));

        // Evaluate sw.js in sandbox to verify host/tile predicates directly
        const sandbox = {
            URL,
            console,
            self: {
                addEventListener() {},
                location: { origin: 'https://aryan0430-twn.github.io' }
            }
        };
        vm.createContext(sandbox);
        vm.runInContext(swSrc, sandbox);
        assert.equal(sandbox.isGoogleHost('aryan0430-twn.github.io'), false);
        assert.equal(sandbox.isGoogleHost('wmts.nlsc.gov.tw'), false);
        assert.equal(sandbox.isGoogleHost('tiles.rudymap.tw'), false);
        assert.equal(sandbox.isGoogleHost('cdn.sheetjs.com'), false);
        assert.equal(sandbox.isGoogleHost('mt1.google.com'), true);
        assert.equal(sandbox.isGoogleHost('maps.googleapis.com'), true);
        assert.equal(sandbox.isGoogleHost('www.google.com'), true);
        assert.equal(sandbox.isVendorHost('cdn.sheetjs.com'), true);
        assert.equal(sandbox.isAllowedOfflineTileUrl(new URL('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/16/28039/54931')), true);
        assert.equal(sandbox.isAllowedOfflineTileUrl(new URL('https://tiles.rudymap.tw/latest/16/54931/28039.png')), true);
        assert.equal(sandbox.normalizeTileCacheKey('https://b.tile.opentopomap.org/15/27465/14019.png?retry=1'), 'https://a.tile.opentopomap.org/15/27465/14019.png');
    });

    await test('search_addon.js offline guards return explicit OFFLINE without network call', async () => {
        const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        Object.defineProperty(globalThis, 'navigator', {
            value: { onLine: false },
            configurable: true
        });
        try {
            const addon = require('../search_addon.js');
            const parcelRes = await addon.searchParcelLocation('基隆市仁愛區海濱段一小段1地號');
            assert.equal(parcelRes.ok, false);
            assert.equal(parcelRes.reason, 'OFFLINE');

            const addrRes = await globalThis.searchExternalAddress('深溪路36號');
            assert.equal(addrRes.offline, true);
            assert.equal(addrRes.evaluation.action, 'OFFLINE');
        } finally {
            if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
            else delete globalThis.navigator;
        }
    });

    await test('bounds handle drag: 4 corners change 2 edges, 4 edge midpoints change 1 edge, min-span prevents inversion', () => {
        const base = { south: 25.05, west: 121.65, north: 25.20, east: 121.85 };

        // Corners
        assert.deepEqual(offline.applyBoundsHandleDrag(base, 'nw', { lat: 25.25, lng: 121.60 }), { south: 25.05, west: 121.60, north: 25.25, east: 121.85 });
        assert.deepEqual(offline.applyBoundsHandleDrag(base, 'ne', { lat: 25.25, lng: 121.92 }), { south: 25.05, west: 121.65, north: 25.25, east: 121.92 });
        assert.deepEqual(offline.applyBoundsHandleDrag(base, 'sw', { lat: 25.00, lng: 121.55 }), { south: 25.00, west: 121.55, north: 25.20, east: 121.85 });
        assert.deepEqual(offline.applyBoundsHandleDrag(base, 'se', { lat: 25.01, lng: 121.95 }), { south: 25.01, west: 121.65, north: 25.20, east: 121.95 });

        // Edge midpoints
        assert.deepEqual(offline.applyBoundsHandleDrag(base, 'n', { lat: 25.24, lng: 121.70 }), { south: 25.05, west: 121.65, north: 25.24, east: 121.85 });
        assert.deepEqual(offline.applyBoundsHandleDrag(base, 's', { lat: 25.02, lng: 121.70 }), { south: 25.02, west: 121.65, north: 25.20, east: 121.85 });
        assert.deepEqual(offline.applyBoundsHandleDrag(base, 'w', { lat: 25.10, lng: 121.50 }), { south: 25.05, west: 121.50, north: 25.20, east: 121.85 });
        assert.deepEqual(offline.applyBoundsHandleDrag(base, 'e', { lat: 25.10, lng: 121.98 }), { south: 25.05, west: 121.65, north: 25.20, east: 121.98 });

        // Inversion prevention / min span clamp
        const clampedN = offline.applyBoundsHandleDrag(base, 'n', { lat: 24.0, lng: 121.75 });
        assert.ok(clampedN.north - clampedN.south >= offline.MIN_BOUNDS_SPAN_DEG - 1e-6);
        assert.equal(clampedN.south, base.south);

        const clampedW = offline.applyBoundsHandleDrag(base, 'w', { lat: 25.1, lng: 123.0 });
        assert.ok(clampedW.east - clampedW.west >= offline.MIN_BOUNDS_SPAN_DEG - 1e-6);
        assert.equal(clampedW.east, base.east);
    });

    await test('bounds translate & handle positions preserve span and clamp cleanly at world limits', () => {
        const base = { south: 25.05, west: 121.65, north: 25.20, east: 121.85 };
        const moved = offline.applyBoundsTranslate(base, 0.05, -0.10);
        assert.deepEqual(moved, { south: 25.10, west: 121.55, north: 25.25, east: 121.75 });
        assert.ok(Math.abs((moved.north - moved.south) - (base.north - base.south)) < 1e-6);
        assert.ok(Math.abs((moved.east - moved.west) - (base.east - base.west)) < 1e-6);

        const clampedWorld = offline.applyBoundsTranslate(base, 90, 90);
        assert.ok(Math.abs(clampedWorld.north - 85.0511) < 1e-4);
        assert.ok(Math.abs((clampedWorld.north - clampedWorld.south) - (base.north - base.south)) < 1e-4);
        assert.ok(Math.abs(clampedWorld.east - 180) < 1e-4);
        assert.ok(Math.abs((clampedWorld.east - clampedWorld.west) - (base.east - base.west)) < 1e-4);

        const pos = offline.getBoundsHandlePositions(base);
        assert.deepEqual(pos.nw, { lat: 25.20, lng: 121.65 });
        assert.deepEqual(pos.n, { lat: 25.20, lng: 121.75 });
        assert.deepEqual(pos.ne, { lat: 25.20, lng: 121.85 });
        assert.deepEqual(pos.e, { lat: 25.125, lng: 121.85 });
        assert.deepEqual(pos.se, { lat: 25.05, lng: 121.85 });
        assert.deepEqual(pos.s, { lat: 25.05, lng: 121.75 });
        assert.deepEqual(pos.sw, { lat: 25.05, lng: 121.65 });
        assert.deepEqual(pos.w, { lat: 25.125, lng: 121.65 });
    });

    await test('custom offline bounds persistence: save, load, corrupt fallback, clear', () => {
        const map = new Map();
        const storage = {
            getItem: (k) => (map.has(k) ? map.get(k) : null),
            setItem: (k, v) => map.set(k, String(v)),
            removeItem: (k) => map.delete(k)
        };

        assert.equal(offline.loadSavedOfflineBounds(storage), null);
        assert.deepEqual(offline.getInitialOfflineBounds(storage), offline.DEFAULT_OFFLINE_BOUNDS);

        const custom = { south: 25.01, west: 121.48, north: 25.29, east: 122.01 };
        const saved = offline.saveCustomOfflineBounds(custom, storage);
        assert.deepEqual(saved, custom);
        assert.deepEqual(offline.loadSavedOfflineBounds(storage), custom);
        assert.deepEqual(offline.getInitialOfflineBounds(storage), custom);

        // Corrupt JSON gracefully falls back to default
        storage.setItem(offline.CUSTOM_BOUNDS_STORAGE_KEY, '{not-json');
        assert.equal(offline.loadSavedOfflineBounds(storage), null);
        assert.deepEqual(offline.getInitialOfflineBounds(storage), offline.DEFAULT_OFFLINE_BOUNDS);

        // Clear restores default
        offline.saveCustomOfflineBounds(custom, storage);
        offline.clearCustomOfflineBounds(storage);
        assert.equal(offline.loadSavedOfflineBounds(storage), null);
        assert.deepEqual(offline.getInitialOfflineBounds(storage), offline.DEFAULT_OFFLINE_BOUNDS);
    });

    console.log('\n============================================================');
    console.log(`離線地圖測試總結：共 ${passed + failed} 項，通過 ${passed} 項，失敗 ${failed} 項`);
    console.log('============================================================');
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
