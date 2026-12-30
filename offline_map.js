/* offline_map.js - Stage 3: PWA Lifecycle, Offline Tile Preloader & Pack Manager */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.NoPowerOffline = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const OFFLINE_TILES_CACHE = 'nopower-offline-tiles-v1';
    const PACKS_STORAGE_KEY = 'packs_v1';
    const PACKS_LS_FALLBACK_KEY = 'nopower_offline_packs_v1';

    // Default Keelung Taipower jurisdiction bounding box
    const DEFAULT_OFFLINE_BOUNDS = {
        south: 25.05,
        west: 121.65,
        north: 25.20,
        east: 121.85
    };
    const DEFAULT_MIN_ZOOM = 12;
    const DEFAULT_MAX_ZOOM = 17;
    const MIN_ALLOWED_ZOOM = 10;
    const MAX_ALLOWED_ZOOM = 18;

    const MAX_CONCURRENCY = 3;
    const REQUEST_DELAY_MS = 120;
    const MAX_RETRIES = 2;
    const TILE_TIMEOUT_MS = 12000;

    const WARN_TILES_THRESHOLD = 1500;
    const WARN_BYTES_THRESHOLD = 45 * 1024 * 1024;
    const HIGH_WARN_TILES_THRESHOLD = 5000;
    const HIGH_WARN_BYTES_THRESHOLD = 150 * 1024 * 1024;

    const OFFLINE_LAYERS = {
        emap: {
            id: 'emap',
            label: '電子地圖（國土測繪 EMAP）',
            shortLabel: '電子地圖',
            mapLayerName: '國土測繪通用電子地圖',
            avgBytes: 26 * 1024,
            minZoom: 7,
            maxZoom: 18,
            defaultChecked: true,
            buildUrl: (z, x, y) => `https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/${z}/${y}/${x}`
        },
        rudymap: {
            id: 'rudymap',
            label: '魯地圖（台灣等高線步道圖）',
            shortLabel: '魯地圖',
            mapLayerName: '魯地圖',
            avgBytes: 30 * 1024,
            minZoom: 7,
            maxZoom: 18,
            defaultChecked: true,
            buildUrl: (z, x, y) => `https://tiles.rudymap.tw/latest/${z}/${x}/${y}.png`
        },
        opentopomap: {
            id: 'opentopomap',
            label: '全球地形圖（Topo，最高 z17）',
            shortLabel: 'Topo地形圖',
            mapLayerName: '全球地形圖 (OpenTopoMap)',
            avgBytes: 28 * 1024,
            minZoom: 7,
            maxZoom: 17,
            defaultChecked: false,
            buildUrl: (z, x, y) => `https://a.tile.opentopomap.org/${z}/${x}/${y}.png`
        }
    };

    const STATUS_LABELS = {
        complete: '已完成',
        partial: '部分完成',
        cancelled: '已取消（保留已下載）',
        quota_exceeded: '容量不足中止（保留已下載）'
    };

    /* ------------------------------------------------------------------------
     * Pure Tile Math & Estimation
     * ---------------------------------------------------------------------- */
    function lngToTileX(lng, zoom) {
        const z = Number(zoom);
        const n = Math.pow(2, z);
        const clampedLng = Math.max(-180, Math.min(180, Number(lng)));
        let x = Math.floor(((clampedLng + 180) / 360) * n);
        if (x < 0) x = 0;
        if (x >= n) x = n - 1;
        return x;
    }

    function latToTileY(lat, zoom) {
        const z = Number(zoom);
        const n = Math.pow(2, z);
        const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, Number(lat)));
        const rad = (clampedLat * Math.PI) / 180;
        let y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
        if (y < 0) y = 0;
        if (y >= n) y = n - 1;
        return y;
    }

    function normalizeBounds(bounds) {
        if (!bounds || typeof bounds !== 'object') return null;
        const s = Number(bounds.south);
        const n = Number(bounds.north);
        const w = Number(bounds.west);
        const e = Number(bounds.east);
        if (![s, n, w, e].every(Number.isFinite)) return null;
        const south = Math.max(-85.0511, Math.min(85.0511, Math.min(s, n)));
        const north = Math.max(-85.0511, Math.min(85.0511, Math.max(s, n)));
        const west = Math.max(-180, Math.min(180, Math.min(w, e)));
        const east = Math.max(-180, Math.min(180, Math.max(w, e)));
        if (north - south < 0.0001 || east - west < 0.0001) return null;
        return {
            south: Number(south.toFixed(6)),
            west: Number(west.toFixed(6)),
            north: Number(north.toFixed(6)),
            east: Number(east.toFixed(6))
        };
    }

    function clampZoomRange(minZoom, maxZoom) {
        let zMin = Math.round(Number(minZoom));
        let zMax = Math.round(Number(maxZoom));
        if (!Number.isFinite(zMin)) zMin = DEFAULT_MIN_ZOOM;
        if (!Number.isFinite(zMax)) zMax = DEFAULT_MAX_ZOOM;
        zMin = Math.max(MIN_ALLOWED_ZOOM, Math.min(MAX_ALLOWED_ZOOM, zMin));
        zMax = Math.max(MIN_ALLOWED_ZOOM, Math.min(MAX_ALLOWED_ZOOM, zMax));
        if (zMin > zMax) {
            const tmp = zMin;
            zMin = zMax;
            zMax = tmp;
        }
        return { minZoom: zMin, maxZoom: zMax };
    }

    function getValidLayerIds(layerIds) {
        if (!Array.isArray(layerIds)) return [];
        const seen = new Set();
        const out = [];
        for (const id of layerIds) {
            if (OFFLINE_LAYERS[id] && !seen.has(id)) {
                seen.add(id);
                out.push(id);
            }
        }
        return out;
    }

    function estimateOfflinePack(bounds, minZoom, maxZoom, layerIds) {
        const nb = normalizeBounds(bounds);
        if (!nb) {
            return {
                valid: false,
                error: '請輸入有效的經緯度範圍（北緯需大於南緯、東經需大於西經）',
                totalTiles: 0,
                estimatedBytes: 0,
                perLayer: [],
                warningLevel: 'none',
                warningMessage: ''
            };
        }
        const ids = getValidLayerIds(layerIds);
        if (ids.length === 0) {
            return {
                valid: false,
                error: '請至少勾選一種要下載的底圖圖層',
                totalTiles: 0,
                estimatedBytes: 0,
                perLayer: [],
                warningLevel: 'none',
                warningMessage: ''
            };
        }

        const zr = clampZoomRange(minZoom, maxZoom);
        let totalTiles = 0;
        let estimatedBytes = 0;
        const perLayer = [];

        for (const id of ids) {
            const def = OFFLINE_LAYERS[id];
            const effMin = Math.max(zr.minZoom, def.minZoom);
            const effMax = Math.min(zr.maxZoom, def.maxZoom);
            let layerTiles = 0;
            if (effMin <= effMax) {
                for (let z = effMin; z <= effMax; z++) {
                    const x1 = lngToTileX(nb.west, z);
                    const x2 = lngToTileX(nb.east, z);
                    const y1 = latToTileY(nb.north, z);
                    const y2 = latToTileY(nb.south, z);
                    layerTiles += (x2 - x1 + 1) * (y2 - y1 + 1);
                }
            }
            const layerBytes = layerTiles * def.avgBytes;
            totalTiles += layerTiles;
            estimatedBytes += layerBytes;
            perLayer.push({
                id: def.id,
                label: def.label,
                shortLabel: def.shortLabel,
                tiles: layerTiles,
                estimatedBytes: layerBytes,
                effectiveMinZoom: effMin,
                effectiveMaxZoom: effMax
            });
        }

        let warningLevel = 'none';
        let warningMessage = '';
        if (totalTiles > HIGH_WARN_TILES_THRESHOLD || estimatedBytes > HIGH_WARN_BYTES_THRESHOLD) {
            warningLevel = 'high';
            warningMessage = `預估達 ${totalTiles.toLocaleString()} 張圖磚（約 ${formatBytes(estimatedBytes)}），下載時間極長且可能超過手機儲存配額或圖磚伺服器限制。建議縮小範圍或將最大縮放調降至 z15–z16！`;
        } else if (totalTiles > WARN_TILES_THRESHOLD || estimatedBytes > WARN_BYTES_THRESHOLD) {
            warningLevel = 'warn';
            warningMessage = `預估 ${totalTiles.toLocaleString()} 張圖磚（約 ${formatBytes(estimatedBytes)}），建議改於 Wi-Fi 環境下載，並確認裝置剩餘儲存空間。`;
        }

        return {
            valid: true,
            error: '',
            bounds: nb,
            minZoom: zr.minZoom,
            maxZoom: zr.maxZoom,
            layers: ids,
            totalTiles,
            estimatedBytes,
            perLayer,
            warningLevel,
            warningMessage
        };
    }

    function enumeratePackTiles(bounds, minZoom, maxZoom, layerIds) {
        const nb = normalizeBounds(bounds);
        const ids = getValidLayerIds(layerIds);
        if (!nb || ids.length === 0) return [];
        const zr = clampZoomRange(minZoom, maxZoom);
        const tiles = [];

        for (const id of ids) {
            const def = OFFLINE_LAYERS[id];
            const effMin = Math.max(zr.minZoom, def.minZoom);
            const effMax = Math.min(zr.maxZoom, def.maxZoom);
            if (effMin > effMax) continue;
            for (let z = effMin; z <= effMax; z++) {
                const x1 = lngToTileX(nb.west, z);
                const x2 = lngToTileX(nb.east, z);
                const y1 = latToTileY(nb.north, z);
                const y2 = latToTileY(nb.south, z);
                for (let x = x1; x <= x2; x++) {
                    for (let y = y1; y <= y2; y++) {
                        tiles.push({
                            layerId: id,
                            z,
                            x,
                            y,
                            url: def.buildUrl(z, x, y)
                        });
                    }
                }
            }
        }
        return tiles;
    }

    function formatBytes(bytes) {
        const b = Number(bytes);
        if (!Number.isFinite(b) || b <= 0) return '0 B';
        if (b < 1024) return `${Math.round(b)} B`;
        if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
        if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
        return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }

    function isGoogleBaseLayerName(name) {
        return typeof name === 'string' && /google/i.test(name);
    }

    function isQuotaError(err) {
        if (!err) return false;
        const name = String(err.name || '');
        const msg = String(err.message || '');
        return name === 'QuotaExceededError' ||
            err.code === 22 ||
            err.code === 1014 ||
            /quota/i.test(msg);
    }

    function sleepMs(ms, signal) {
        if (!ms || ms <= 0) return Promise.resolve();
        return new Promise((resolve) => {
            if (signal && signal.aborted) {
                resolve();
                return;
            }
            const timer = setTimeout(() => {
                if (signal && onAbort) signal.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            const onAbort = signal ? () => {
                clearTimeout(timer);
                resolve();
            } : null;
            if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    /* ------------------------------------------------------------------------
     * Metadata Storage (IndexedDB via localforage, fallback localStorage)
     * ---------------------------------------------------------------------- */
    let _dbInstance = null;
    function getPacksDb() {
        if (_dbInstance) return _dbInstance;
        if (typeof localforage !== 'undefined' && localforage && typeof localforage.createInstance === 'function') {
            _dbInstance = localforage.createInstance({
                name: 'nopower_offline_db',
                storeName: 'offline_packs'
            });
            return _dbInstance;
        }
        return null;
    }

    async function loadPacksMetadata(storeOverride) {
        try {
            if (storeOverride && typeof storeOverride.getItem === 'function') {
                const raw = await storeOverride.getItem(PACKS_STORAGE_KEY);
                return Array.isArray(raw) ? raw : [];
            }
            const db = getPacksDb();
            if (db) {
                const val = await db.getItem(PACKS_STORAGE_KEY);
                if (Array.isArray(val)) return val;
            }
            if (typeof localStorage !== 'undefined') {
                const s = localStorage.getItem(PACKS_LS_FALLBACK_KEY);
                const parsed = s ? JSON.parse(s) : [];
                return Array.isArray(parsed) ? parsed : [];
            }
        } catch (e) {
            // fallback empty
        }
        return [];
    }

    async function savePacksMetadata(packs, storeOverride) {
        const list = Array.isArray(packs) ? packs : [];
        if (storeOverride && typeof storeOverride.setItem === 'function') {
            await storeOverride.setItem(PACKS_STORAGE_KEY, list);
            return list;
        }
        const db = getPacksDb();
        if (db) {
            try {
                await db.setItem(PACKS_STORAGE_KEY, list);
                return list;
            } catch (e) {
                // fallback to localStorage below
            }
        }
        if (typeof localStorage !== 'undefined') {
            try {
                localStorage.setItem(PACKS_LS_FALLBACK_KEY, JSON.stringify(list));
            } catch (e) {
                // ignore storage quota errors on metadata
            }
        }
        return list;
    }

    /* ------------------------------------------------------------------------
     * Core Downloader (Rate-limited, Retries, Cancel, Quota Guard)
     * ---------------------------------------------------------------------- */
    let _activeAbortController = null;
    let _activeDownloadId = null;

    function cancelDownload() {
        if (_activeAbortController) {
            _activeAbortController.abort();
            return true;
        }
        return false;
    }

    function isDownloading() {
        return Boolean(_activeAbortController);
    }

    async function fetchTileWithRetry(url, opts) {
        const {
            fetchImpl,
            signal,
            maxRetries = MAX_RETRIES,
            timeoutMs = TILE_TIMEOUT_MS,
            retryDelays = [600, 1500]
        } = opts;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (signal && signal.aborted) {
                const abortErr = new Error('ABORTED');
                abortErr.name = 'AbortError';
                throw abortErr;
            }

            let timeoutTimer = null;
            const reqController = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const forwardAbort = () => {
                if (reqController) reqController.abort();
            };
            if (signal && reqController) {
                signal.addEventListener('abort', forwardAbort, { once: true });
            }
            if (timeoutMs > 0 && reqController) {
                timeoutTimer = setTimeout(() => reqController.abort(), timeoutMs);
            }

            try {
                const resp = await fetchImpl(url, {
                    mode: 'cors',
                    credentials: 'omit',
                    signal: reqController ? reqController.signal : undefined
                });
                if (timeoutTimer) clearTimeout(timeoutTimer);
                if (signal && reqController) signal.removeEventListener('abort', forwardAbort);

                if (resp && resp.ok) {
                    const blob = await resp.blob();
                    if (blob && blob.size > 0) {
                        const contentType = (resp.headers && typeof resp.headers.get === 'function' && resp.headers.get('content-type')) || blob.type || 'image/png';
                        return { ok: true, blob, contentType };
                    }
                    // Empty 200 tile: do not retry forever
                    return { ok: false, permanent: true, status: resp.status, reason: 'EMPTY_TILE' };
                }

                const status = resp ? resp.status : 0;
                // Permanent client errors (except 429) should not be retried
                if (status === 404 || status === 204 || status === 400 || status === 401 || status === 403 || status === 410) {
                    return { ok: false, permanent: true, status, reason: `HTTP_${status}` };
                }

                if (attempt < maxRetries) {
                    let delayMs = retryDelays[attempt] != null ? retryDelays[attempt] : 1500;
                    const retryAfter = resp && resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('retry-after') : null;
                    if (retryAfter && /^\d+$/.test(String(retryAfter).trim())) {
                        delayMs = Math.min(5000, Math.max(delayMs, Number(retryAfter) * 1000));
                    }
                    await sleepMs(delayMs, signal);
                    continue;
                }
                return { ok: false, permanent: false, status, reason: `HTTP_${status}` };
            } catch (err) {
                if (timeoutTimer) clearTimeout(timeoutTimer);
                if (signal && reqController) signal.removeEventListener('abort', forwardAbort);

                if (signal && signal.aborted) {
                    const abortErr = new Error('ABORTED');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                if (attempt < maxRetries) {
                    const delayMs = retryDelays[attempt] != null ? retryDelays[attempt] : 1500;
                    await sleepMs(delayMs, signal);
                    continue;
                }
                return { ok: false, permanent: false, status: 0, reason: (err && err.message) || 'NETWORK_ERROR' };
            }
        }
        return { ok: false, permanent: false, status: 0, reason: 'UNKNOWN' };
    }

    async function downloadOfflinePack(config, callbacks, deps) {
        const cb = callbacks || {};
        const d = deps || {};
        const fetchImpl = d.fetchImpl || (typeof fetch === 'function' ? fetch.bind(typeof self !== 'undefined' ? self : globalThis) : null);
        const cachesApi = d.cachesApi || (typeof caches !== 'undefined' ? caches : null);
        const storageApi = d.storageApi || (typeof navigator !== 'undefined' && navigator.storage ? navigator.storage : null);
        const storeOverride = d.storeOverride || null;
        const concurrency = Math.max(1, Math.min(4, Number(d.concurrency) || MAX_CONCURRENCY));
        const requestDelayMs = d.requestDelayMs !== undefined ? Number(d.requestDelayMs) : REQUEST_DELAY_MS;
        const maxRetries = d.maxRetries !== undefined ? Number(d.maxRetries) : MAX_RETRIES;
        const retryDelays = d.retryDelays || [600, 1500];
        const timeoutMs = d.timeoutMs !== undefined ? Number(d.timeoutMs) : TILE_TIMEOUT_MS;

        if (_activeAbortController) {
            return { ok: false, reason: 'BUSY', message: '目前已有下載任務進行中，請先等待完成或按取消。' };
        }
        if (!d.fetchImpl && typeof navigator !== 'undefined' && navigator.onLine === false) {
            return { ok: false, reason: 'OFFLINE', message: '目前處於離線狀態，無法下載新的離線圖磚包。' };
        }
        if (!fetchImpl || !cachesApi) {
            return { ok: false, reason: 'UNSUPPORTED', message: '此瀏覽器不支援 Cache Storage 離線快取。' };
        }

        const est = estimateOfflinePack(config.bounds, config.minZoom, config.maxZoom, config.layers);
        if (!est.valid) {
            return { ok: false, reason: 'INVALID', message: est.error };
        }

        if (storageApi && typeof storageApi.estimate === 'function' && !config.ignoreQuotaPrecheck) {
            try {
                const quotaInfo = await storageApi.estimate();
                if (quotaInfo && Number.isFinite(quotaInfo.quota) && Number.isFinite(quotaInfo.usage)) {
                    const available = Math.max(0, quotaInfo.quota - quotaInfo.usage);
                    if (available > 0 && est.estimatedBytes > available * 0.85) {
                        return {
                            ok: false,
                            reason: 'QUOTA_INSUFFICIENT',
                            availableBytes: available,
                            estimatedBytes: est.estimatedBytes,
                            message: `可用儲存空間不足（可用約 ${formatBytes(available)}，預估需要 ${formatBytes(est.estimatedBytes)}），請縮小範圍或降低縮放層級。`
                        };
                    }
                }
            } catch (e) {
                // ignore estimate failure
            }
        }

        const tiles = enumeratePackTiles(est.bounds, est.minZoom, est.maxZoom, est.layers);
        const total = tiles.length;
        const packId = config.id || `pack_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const packName = String(config.name || '').trim() || `離線包 z${est.minZoom}-z${est.maxZoom}`;

        const controller = new AbortController();
        _activeAbortController = controller;
        _activeDownloadId = packId;

        const cache = await cachesApi.open(OFFLINE_TILES_CACHE);
        let cursor = 0;
        let processed = 0;
        let downloadedCount = 0;
        let skippedExistingCount = 0;
        let failedCount = 0;
        let bytes = 0;
        let quotaExceeded = false;
        let lastProgressAt = 0;

        const emitProgress = (force) => {
            if (typeof cb.onProgress !== 'function') return;
            const now = Date.now();
            if (!force && now - lastProgressAt < 80 && processed < total) return;
            lastProgressAt = now;
            cb.onProgress({
                packId,
                processed,
                total,
                downloadedCount,
                skippedExistingCount,
                failedCount,
                bytes,
                percent: total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0
            });
        };

        emitProgress(true);

        const worker = async () => {
            while (!controller.signal.aborted && !quotaExceeded) {
                const idx = cursor++;
                if (idx >= total) break;
                const tile = tiles[idx];

                try {
                    const existing = await cache.match(tile.url);
                    if (existing) {
                        skippedExistingCount++;
                        try {
                            const exBlob = await existing.clone().blob();
                            bytes += exBlob.size || 0;
                        } catch (e) {
                            // ignore size read error
                        }
                        processed++;
                        emitProgress(false);
                        continue;
                    }
                } catch (e) {
                    // proceed to fetch
                }

                if (requestDelayMs > 0) {
                    await sleepMs(requestDelayMs, controller.signal);
                    if (controller.signal.aborted || quotaExceeded) break;
                }

                const res = await fetchTileWithRetry(tile.url, {
                    fetchImpl,
                    signal: controller.signal,
                    maxRetries,
                    timeoutMs,
                    retryDelays
                }).catch((err) => {
                    if (err && err.name === 'AbortError') return { aborted: true };
                    return { ok: false, reason: err && err.message || 'ERROR' };
                });

                if (res && res.aborted) break;

                if (res && res.ok) {
                    try {
                        const storeResp = new Response(res.blob, {
                            status: 200,
                            statusText: 'OK',
                            headers: {
                                'Content-Type': res.contentType || 'image/png',
                                'X-NoPower-Offline': '1'
                            }
                        });
                        await cache.put(tile.url, storeResp);
                        downloadedCount++;
                        bytes += res.blob.size || 0;
                    } catch (putErr) {
                        if (isQuotaError(putErr)) {
                            quotaExceeded = true;
                            failedCount++;
                            controller.abort();
                            break;
                        }
                        failedCount++;
                    }
                } else {
                    failedCount++;
                }

                processed++;
                if (storageApi && typeof storageApi.estimate === 'function' && processed % 25 === 0) {
                    try {
                        const qi = await storageApi.estimate();
                        if (qi && qi.quota && qi.usage && qi.usage / qi.quota > 0.96) {
                            quotaExceeded = true;
                            controller.abort();
                            break;
                        }
                    } catch (e) {
                        // ignore
                    }
                }
                emitProgress(false);
            }
        };

        try {
            const workers = [];
            for (let i = 0; i < concurrency; i++) {
                workers.push(worker());
            }
            await Promise.all(workers);
        } finally {
            _activeAbortController = null;
            _activeDownloadId = null;
        }

        const cancelled = controller.signal.aborted && !quotaExceeded;
        let status = 'complete';
        if (quotaExceeded) status = 'quota_exceeded';
        else if (cancelled) status = 'cancelled';
        else if (failedCount > 0) status = 'partial';

        const savedAny = (downloadedCount + skippedExistingCount) > 0;
        const packRecord = {
            id: packId,
            name: packName,
            createdAt: new Date().toISOString(),
            status,
            bounds: est.bounds,
            minZoom: est.minZoom,
            maxZoom: est.maxZoom,
            layers: est.layers,
            totalPlanned: total,
            downloadedCount,
            skippedExistingCount,
            failedCount,
            bytes
        };

        if (savedAny) {
            const existingPacks = await loadPacksMetadata(storeOverride);
            existingPacks.unshift(packRecord);
            await savePacksMetadata(existingPacks, storeOverride);
        }

        emitProgress(true);
        return {
            ok: savedAny && status !== 'quota_exceeded',
            status,
            saved: savedAny,
            pack: packRecord,
            quotaExceeded,
            cancelled
        };
    }

    async function deleteOfflinePack(packId, deps) {
        const d = deps || {};
        const cachesApi = d.cachesApi || (typeof caches !== 'undefined' ? caches : null);
        const storeOverride = d.storeOverride || null;
        const packs = await loadPacksMetadata(storeOverride);
        const target = packs.find((p) => p.id === packId);
        if (!target) {
            return { ok: false, removedTiles: 0, remainingPacks: packs.length };
        }
        const remaining = packs.filter((p) => p.id !== packId);
        const keepUrls = new Set();
        for (const p of remaining) {
            const tiles = enumeratePackTiles(p.bounds, p.minZoom, p.maxZoom, p.layers);
            for (const t of tiles) keepUrls.add(t.url);
        }

        let removedTiles = 0;
        if (cachesApi) {
            const cache = await cachesApi.open(OFFLINE_TILES_CACHE);
            const targetTiles = enumeratePackTiles(target.bounds, target.minZoom, target.maxZoom, target.layers);
            for (const t of targetTiles) {
                if (!keepUrls.has(t.url)) {
                    const deleted = await cache.delete(t.url);
                    if (deleted) removedTiles++;
                }
            }
        }
        await savePacksMetadata(remaining, storeOverride);
        return { ok: true, removedTiles, remainingPacks: remaining.length };
    }

    async function deleteAllOfflinePacks(deps) {
        const d = deps || {};
        const cachesApi = d.cachesApi || (typeof caches !== 'undefined' ? caches : null);
        const storeOverride = d.storeOverride || null;
        let clearedCache = false;
        if (cachesApi) {
            clearedCache = await cachesApi.delete(OFFLINE_TILES_CACHE);
        }
        await savePacksMetadata([], storeOverride);
        return { ok: true, clearedCache };
    }

    /* ------------------------------------------------------------------------
     * Browser UI, Map Coverage Overlay & PWA Lifecycle
     * ---------------------------------------------------------------------- */
    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function notify(msg, type) {
        if (typeof showToast === 'function') showToast(msg, type || 'info');
    }

    let _swRegistration = null;
    let _waitingWorker = null;
    let _deferredInstallPrompt = null;
    let _userTriggeredSwUpdate = false;
    let _activeBaseLayerName = '國土測繪通用電子地圖';
    let _previewRectLayer = null;
    let _coverageLayerGroup = null;
    let _showCoverageBounds = false;
    let _pendingHighWarnConfirmed = false;

    function getMapRef() {
        return typeof currentMap !== 'undefined' ? currentMap : null;
    }

    function readFormBounds() {
        const s = parseFloat(document.getElementById('offlineMinLat')?.value);
        const n = parseFloat(document.getElementById('offlineMaxLat')?.value);
        const w = parseFloat(document.getElementById('offlineMinLng')?.value);
        const e = parseFloat(document.getElementById('offlineMaxLng')?.value);
        return { south: s, north: n, west: w, east: e };
    }

    function writeFormBounds(bounds) {
        const nb = normalizeBounds(bounds);
        if (!nb) return;
        const setVal = (id, v) => {
            const el = document.getElementById(id);
            if (el) el.value = v.toFixed(4);
        };
        setVal('offlineMinLat', nb.south);
        setVal('offlineMaxLat', nb.north);
        setVal('offlineMinLng', nb.west);
        setVal('offlineMaxLng', nb.east);
        _pendingHighWarnConfirmed = false;
        refreshEstimateUI();
        if (_previewRectLayer) updatePreviewRect();
    }

    function readFormZooms() {
        const zMin = parseInt(document.getElementById('offlineMinZoom')?.value, 10);
        const zMax = parseInt(document.getElementById('offlineMaxZoom')?.value, 10);
        return { minZoom: zMin, maxZoom: zMax };
    }

    function readFormLayers() {
        const ids = [];
        if (document.getElementById('offlineLayerEmap')?.checked) ids.push('emap');
        if (document.getElementById('offlineLayerRudy')?.checked) ids.push('rudymap');
        if (document.getElementById('offlineLayerTopo')?.checked) ids.push('opentopomap');
        return ids;
    }

    function populateZoomSelects() {
        const minSel = document.getElementById('offlineMinZoom');
        const maxSel = document.getElementById('offlineMaxZoom');
        if (!minSel || !maxSel) return;
        let opts = '';
        for (let z = MIN_ALLOWED_ZOOM; z <= MAX_ALLOWED_ZOOM; z++) {
            opts += `<option value="${z}">z${z}</option>`;
        }
        minSel.innerHTML = opts;
        maxSel.innerHTML = opts;
        minSel.value = String(DEFAULT_MIN_ZOOM);
        maxSel.value = String(DEFAULT_MAX_ZOOM);
    }

    function refreshEstimateUI() {
        const box = document.getElementById('offlineEstimateBox');
        const warnBox = document.getElementById('offlineWarningBox');
        const confirmBox = document.getElementById('offlineConfirmBox');
        const startBtn = document.getElementById('btnStartOfflineDownload');
        if (!box) return null;

        const bounds = readFormBounds();
        const { minZoom, maxZoom } = readFormZooms();
        const layers = readFormLayers();
        const est = estimateOfflinePack(bounds, minZoom, maxZoom, layers);

        if (!est.valid) {
            box.innerHTML = `<div class="offline-est-error">${escapeHtml(est.error)}</div>`;
            if (warnBox) warnBox.classList.add('hidden');
            if (confirmBox) confirmBox.classList.add('hidden');
            if (startBtn) startBtn.disabled = true;
            return est;
        }

        const layerBreakdown = est.perLayer
            .map((l) => `${escapeHtml(l.shortLabel)} ${l.tiles.toLocaleString()} 張`)
            .join(' · ');

        box.innerHTML = `
            <div class="offline-est-main">
                <span>預估 <strong>${est.totalTiles.toLocaleString()}</strong> 張圖磚</span>
                <span class="offline-est-size">約 <strong>${formatBytes(est.estimatedBytes)}</strong></span>
            </div>
            <div class="offline-est-sub">${layerBreakdown}（z${est.minZoom}–z${est.maxZoom}）</div>
        `;

        if (warnBox) {
            if (est.warningLevel === 'high' || est.warningLevel === 'warn') {
                warnBox.className = `offline-warn-box ${est.warningLevel === 'high' ? 'is-high' : 'is-warn'}`;
                warnBox.textContent = (est.warningLevel === 'high' ? '⚠️ ' : 'ℹ️ ') + est.warningMessage;
                warnBox.classList.remove('hidden');
            } else {
                warnBox.classList.add('hidden');
            }
        }

        if (confirmBox && est.warningLevel !== 'high') {
            confirmBox.classList.add('hidden');
        }
        if (startBtn && !isDownloading()) startBtn.disabled = false;
        return est;
    }

    function updatePreviewRect() {
        const map = getMapRef();
        if (!map || typeof L === 'undefined') return;
        const nb = normalizeBounds(readFormBounds());
        if (!nb) return;
        const leafletBounds = [[nb.south, nb.west], [nb.north, nb.east]];
        if (!_previewRectLayer) {
            _previewRectLayer = L.rectangle(leafletBounds, {
                color: '#b8f33b',
                weight: 2.5,
                dashArray: '8, 6',
                fillColor: '#b8f33b',
                fillOpacity: 0.08,
                interactive: false
            }).addTo(map);
        } else {
            _previewRectLayer.setBounds(leafletBounds);
            if (!map.hasLayer(_previewRectLayer)) _previewRectLayer.addTo(map);
        }
    }

    function togglePreviewRect() {
        const map = getMapRef();
        const btn = document.getElementById('btnOfflinePreviewBounds');
        if (!map || typeof L === 'undefined') return;
        if (_previewRectLayer && map.hasLayer(_previewRectLayer)) {
            map.removeLayer(_previewRectLayer);
            if (btn) btn.classList.remove('active');
        } else {
            updatePreviewRect();
            const nb = normalizeBounds(readFormBounds());
            if (nb) {
                try {
                    map.fitBounds([[nb.south, nb.west], [nb.north, nb.east]], { padding: [36, 36] });
                } catch (e) {}
            }
            if (btn) btn.classList.add('active');
        }
    }

    async function refreshStorageInfoUI() {
        const el = document.getElementById('offlineStorageInfo');
        if (!el) return;
        const packs = await loadPacksMetadata();
        const packsBytes = packs.reduce((sum, p) => sum + (Number(p.bytes) || 0), 0);
        let tileKeysCount = 0;
        if (typeof caches !== 'undefined') {
            try {
                const cache = await caches.open(OFFLINE_TILES_CACHE);
                const keys = await cache.keys();
                tileKeysCount = keys.length;
            } catch (e) {}
        }
        let quotaLine = '';
        if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
            try {
                const est = await navigator.storage.estimate();
                if (est && Number.isFinite(est.usage) && Number.isFinite(est.quota) && est.quota > 0) {
                    const free = Math.max(0, est.quota - est.usage);
                    quotaLine = ` · 裝置可用 ${formatBytes(free)}`;
                }
            } catch (e) {}
        }
        el.textContent = `已快取圖磚 ${tileKeysCount.toLocaleString()} 張（約 ${formatBytes(packsBytes)}）${quotaLine}`;
    }

    async function refreshCoverageOverlay() {
        const map = getMapRef();
        if (!map || typeof L === 'undefined') return;
        if (!_coverageLayerGroup) {
            _coverageLayerGroup = L.layerGroup();
        }
        _coverageLayerGroup.clearLayers();
        if (!_showCoverageBounds) {
            if (map.hasLayer(_coverageLayerGroup)) map.removeLayer(_coverageLayerGroup);
            return;
        }
        const packs = await loadPacksMetadata();
        for (const p of packs) {
            const nb = normalizeBounds(p.bounds);
            if (!nb) continue;
            const rect = L.rectangle([[nb.south, nb.west], [nb.north, nb.east]], {
                color: '#38bdf8',
                weight: 2,
                fillColor: '#38bdf8',
                fillOpacity: 0.08
            });
            rect.bindTooltip(`${p.name} (z${p.minZoom}-z${p.maxZoom}, ${formatBytes(p.bytes)})`, { sticky: true });
            rect.addTo(_coverageLayerGroup);
        }
        if (!map.hasLayer(_coverageLayerGroup)) _coverageLayerGroup.addTo(map);
    }

    async function renderPacksListUI() {
        const listEl = document.getElementById('offlinePacksList');
        const clearBtn = document.getElementById('btnClearAllOfflinePacks');
        if (!listEl) return;

        const packs = await loadPacksMetadata();
        if (clearBtn) clearBtn.classList.toggle('hidden', packs.length === 0);

        if (!packs.length) {
            listEl.innerHTML = '<div class="empty-inline">尚無已下載離線地圖包。先選取小範圍測試下載即可離線瀏覽。</div>';
            await refreshStorageInfoUI();
            await refreshCoverageOverlay();
            return;
        }

        listEl.innerHTML = packs.map((p) => {
            const nb = normalizeBounds(p.bounds) || DEFAULT_OFFLINE_BOUNDS;
            const layerNames = (p.layers || [])
                .map((id) => (OFFLINE_LAYERS[id] ? OFFLINE_LAYERS[id].shortLabel : id))
                .join('、');
            const statusText = STATUS_LABELS[p.status] || p.status || '';
            const statusCls = p.status === 'complete' ? 'is-ok' : 'is-warn';
            const timeStr = p.createdAt ? new Date(p.createdAt).toLocaleString('zh-TW', { hour12: false }) : '';
            const failNote = p.failedCount > 0 ? ` · 失敗 ${p.failedCount}` : '';
            const skipNote = p.skippedExistingCount > 0 ? ` · 沿用 ${p.skippedExistingCount}` : '';
            return `
                <div class="offline-pack-card" data-pack-id="${escapeHtml(p.id)}">
                    <div class="offline-pack-head">
                        <span class="offline-pack-name">${escapeHtml(p.name)}</span>
                        <span class="offline-pack-status ${statusCls}">${escapeHtml(statusText)}</span>
                    </div>
                    <div class="offline-pack-meta">
                        <div>圖層：${escapeHtml(layerNames)} · z${p.minZoom}–z${p.maxZoom}</div>
                        <div>範圍：${nb.south.toFixed(4)}–${nb.north.toFixed(4)}, ${nb.west.toFixed(4)}–${nb.east.toFixed(4)}</div>
                        <div>容量：<strong>${formatBytes(p.bytes)}</strong>（成功 ${p.downloadedCount || 0}${skipNote}${failNote} / ${p.totalPlanned || 0}）</div>
                        ${timeStr ? `<div class="offline-pack-time">${escapeHtml(timeStr)}</div>` : ''}
                    </div>
                    <div class="offline-pack-actions">
                        <button type="button" class="btn-ghost-pill js-offline-fit-pack" data-pack-id="${escapeHtml(p.id)}">📍 移至範圍</button>
                        <button type="button" class="btn-ghost-pill is-danger js-offline-del-pack" data-pack-id="${escapeHtml(p.id)}">🗑️ 刪除</button>
                    </div>
                </div>
            `;
        }).join('');

        await refreshStorageInfoUI();
        await refreshCoverageOverlay();
    }

    function setDownloadButtonsState(downloading) {
        const startBtn = document.getElementById('btnStartOfflineDownload');
        const cancelBtn = document.getElementById('btnCancelOfflineDownload');
        const progressWrap = document.getElementById('offlineProgressWrap');
        if (startBtn) startBtn.classList.toggle('hidden', downloading);
        if (cancelBtn) cancelBtn.classList.toggle('hidden', !downloading);
        if (progressWrap && downloading) progressWrap.classList.remove('hidden');
    }

    async function handleStartDownload(confirmedHigh) {
        const est = refreshEstimateUI();
        if (!est || !est.valid) {
            notify((est && est.error) || '請確認範圍與圖層設定', 'error');
            return;
        }
        if (est.warningLevel === 'high' && !confirmedHigh && !_pendingHighWarnConfirmed) {
            const confirmBox = document.getElementById('offlineConfirmBox');
            const confirmText = document.getElementById('offlineConfirmText');
            if (confirmBox && confirmText) {
                confirmText.textContent = `即將下載 ${est.totalTiles.toLocaleString()} 張圖磚（約 ${formatBytes(est.estimatedBytes)}），是否確定繼續？`;
                confirmBox.classList.remove('hidden');
                return;
            }
        }
        document.getElementById('offlineConfirmBox')?.classList.add('hidden');
        _pendingHighWarnConfirmed = false;

        const nameInput = document.getElementById('offlinePackName');
        const bar = document.getElementById('offlineProgressBar');
        const text = document.getElementById('offlineProgressText');
        setDownloadButtonsState(true);
        if (bar) bar.style.width = '0%';
        if (text) text.textContent = '準備下載佇列…';

        const result = await downloadOfflinePack(
            {
                name: nameInput ? nameInput.value : '',
                bounds: est.bounds,
                minZoom: est.minZoom,
                maxZoom: est.maxZoom,
                layers: est.layers
            },
            {
                onProgress: (p) => {
                    if (bar) bar.style.width = `${p.percent}%`;
                    if (text) {
                        text.textContent = `下載中 ${p.processed} / ${p.total}（${p.percent}%）· ${formatBytes(p.bytes)}${p.failedCount ? ` · 失敗 ${p.failedCount}` : ''}`;
                    }
                }
            }
        );

        setDownloadButtonsState(false);

        if (result.reason === 'OFFLINE' || result.reason === 'QUOTA_INSUFFICIENT' || result.reason === 'UNSUPPORTED' || result.reason === 'BUSY' || result.reason === 'INVALID') {
            if (text) text.textContent = result.message || '無法開始下載';
            notify(result.message || '無法開始下載', 'error');
            return;
        }

        if (result.status === 'complete') {
            if (text) text.textContent = `下載完成：${result.pack.totalPlanned} 張，共 ${formatBytes(result.pack.bytes)}`;
            notify(`離線地圖包下載完成（${formatBytes(result.pack.bytes)}）`, 'success');
        } else if (result.status === 'partial') {
            if (text) text.textContent = `部分完成：成功 ${result.pack.downloadedCount + result.pack.skippedExistingCount} 張，失敗 ${result.pack.failedCount} 張`;
            notify(`部分圖磚下載失敗（${result.pack.failedCount} 張），已保存成功項目`, 'info');
        } else if (result.status === 'cancelled') {
            if (text) text.textContent = `已取消：已保留 ${result.pack.downloadedCount + result.pack.skippedExistingCount} 張（${formatBytes(result.pack.bytes)}）`;
            notify('已取消下載，已下載部分已保留於本機', 'info');
        } else if (result.status === 'quota_exceeded') {
            if (text) text.textContent = `儲存空間不足中止：已保留 ${result.pack.downloadedCount + result.pack.skippedExistingCount} 張`;
            notify('裝置儲存空間不足，已停止下載並保留已完成部分', 'error');
        }

        if (nameInput && result.saved) nameInput.value = '';
        await renderPacksListUI();
    }

    /* ------------------------------------------------------------------------
     * Online / Offline Status Bar & Google Layer Warning
     * ---------------------------------------------------------------------- */
    function updateOfflineStatusBar() {
        const bar = document.getElementById('offlineStatusBar');
        const msgEl = document.getElementById('offlineStatusMsg');
        const actionsEl = document.getElementById('offlineStatusActions');
        if (!bar || !msgEl) return;

        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (!isOffline) {
            bar.classList.add('hidden');
            bar.classList.remove('is-google-warn');
            return;
        }

        bar.classList.remove('hidden');
        if (isGoogleBaseLayerName(_activeBaseLayerName)) {
            bar.classList.add('is-google-warn');
            msgEl.textContent = '📡 離線中：Google 圖資不支援離線快取，請切換底圖';
            if (actionsEl) actionsEl.classList.remove('hidden');
        } else {
            bar.classList.remove('is-google-warn');
            msgEl.textContent = '📡 離線模式：使用本機快取與已下載圖磚（線上查詢暫停）';
            if (actionsEl) actionsEl.classList.add('hidden');
        }
    }

    function bindMapEvents() {
        const map = getMapRef();
        if (!map || map._offlineEventsBound) return;
        map._offlineEventsBound = true;
        map.on('baselayerchange', (e) => {
            if (e && e.name) _activeBaseLayerName = e.name;
            updateOfflineStatusBar();
        });
        refreshCoverageOverlay();
    }

    /* ------------------------------------------------------------------------
     * PWA Service Worker Registration & Update Prompt
     * ---------------------------------------------------------------------- */
    function showPwaUpdateBanner(worker) {
        _waitingWorker = worker;
        const banner = document.getElementById('pwaUpdateBanner');
        if (banner) banner.classList.remove('hidden');
    }

    function registerServiceWorker() {
        if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
        const isLocalhost = typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1');
        if (typeof location !== 'undefined' && location.protocol !== 'https:' && !isLocalhost) return;

        navigator.serviceWorker.register('./sw.js', { scope: './' })
            .then((reg) => {
                _swRegistration = reg;
                if (reg.waiting && navigator.serviceWorker.controller) {
                    showPwaUpdateBanner(reg.waiting);
                }
                reg.addEventListener('updatefound', () => {
                    const installing = reg.installing;
                    if (!installing) return;
                    installing.addEventListener('statechange', () => {
                        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                            showPwaUpdateBanner(installing);
                        }
                    });
                });
            })
            .catch((err) => {
                console.warn('SW registration failed:', err);
            });

        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (_userTriggeredSwUpdate) {
                _userTriggeredSwUpdate = false;
                window.location.reload();
            }
        });

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && _swRegistration && navigator.onLine !== false) {
                _swRegistration.update().catch(() => {});
            }
        });
    }

    async function checkForAppUpdate() {
        if (!_swRegistration) {
            notify('Service Worker 尚未註冊完成', 'info');
            return;
        }
        if (navigator.onLine === false) {
            notify('離線中無法檢查更新', 'info');
            return;
        }
        try {
            await _swRegistration.update();
            if (_swRegistration.waiting) {
                showPwaUpdateBanner(_swRegistration.waiting);
                notify('偵測到新版程式，請點選「立即更新」', 'success');
            } else {
                notify('目前已是最新版本', 'success');
            }
        } catch (e) {
            notify('檢查更新失敗，請稍後再試', 'error');
        }
    }

    /* ------------------------------------------------------------------------
     * Initialization
     * ---------------------------------------------------------------------- */
    function initOfflineMapUI() {
        if (typeof document === 'undefined') return;

        populateZoomSelects();
        writeFormBounds(DEFAULT_OFFLINE_BOUNDS);
        renderPacksListUI();
        updateOfflineStatusBar();

        // Retry binding map events until currentMap is ready
        let mapCheckCount = 0;
        const mapCheckTimer = setInterval(() => {
            if (getMapRef() || mapCheckCount++ > 40) {
                clearInterval(mapCheckTimer);
                bindMapEvents();
            }
        }, 150);

        // Input listeners for live estimate
        ['offlineMinLat', 'offlineMaxLat', 'offlineMinLng', 'offlineMaxLng', 'offlineMinZoom', 'offlineMaxZoom', 'offlineLayerEmap', 'offlineLayerRudy', 'offlineLayerTopo'].forEach((id) => {
            document.getElementById(id)?.addEventListener('input', () => {
                _pendingHighWarnConfirmed = false;
                refreshEstimateUI();
                if (_previewRectLayer && getMapRef()?.hasLayer(_previewRectLayer)) updatePreviewRect();
            });
            document.getElementById(id)?.addEventListener('change', () => {
                _pendingHighWarnConfirmed = false;
                refreshEstimateUI();
                if (_previewRectLayer && getMapRef()?.hasLayer(_previewRectLayer)) updatePreviewRect();
            });
        });

        document.getElementById('btnOfflineUseCurrent')?.addEventListener('click', () => {
            const map = getMapRef();
            if (!map) return;
            const b = map.getBounds();
            writeFormBounds({
                south: b.getSouth(),
                west: b.getWest(),
                north: b.getNorth(),
                east: b.getEast()
            });
            notify('已套用目前地圖視野範圍', 'info');
        });

        document.getElementById('btnOfflineUseDefault')?.addEventListener('click', () => {
            writeFormBounds(DEFAULT_OFFLINE_BOUNDS);
            const minSel = document.getElementById('offlineMinZoom');
            const maxSel = document.getElementById('offlineMaxZoom');
            if (minSel) minSel.value = String(DEFAULT_MIN_ZOOM);
            if (maxSel) maxSel.value = String(DEFAULT_MAX_ZOOM);
            refreshEstimateUI();
            notify('已重設為基隆轄區預設範圍（z12–z17）', 'info');
        });

        document.getElementById('btnOfflinePreviewBounds')?.addEventListener('click', togglePreviewRect);

        document.getElementById('btnStartOfflineDownload')?.addEventListener('click', () => handleStartDownload(false));
        document.getElementById('btnConfirmOfflineDownload')?.addEventListener('click', () => {
            _pendingHighWarnConfirmed = true;
            handleStartDownload(true);
        });
        document.getElementById('btnCancelOfflineConfirm')?.addEventListener('click', () => {
            document.getElementById('offlineConfirmBox')?.classList.add('hidden');
        });
        document.getElementById('btnCancelOfflineDownload')?.addEventListener('click', () => {
            cancelDownload();
        });

        document.getElementById('chkShowOfflineBounds')?.addEventListener('change', (e) => {
            _showCoverageBounds = Boolean(e.target.checked);
            refreshCoverageOverlay();
        });

        document.getElementById('btnClearAllOfflinePacks')?.addEventListener('click', async () => {
            await deleteAllOfflinePacks();
            await renderPacksListUI();
            notify('已清除全部離線地圖包', 'info');
        });

        document.getElementById('offlinePacksList')?.addEventListener('click', async (e) => {
            const fitBtn = e.target.closest('.js-offline-fit-pack');
            if (fitBtn) {
                const packId = fitBtn.getAttribute('data-pack-id');
                const packs = await loadPacksMetadata();
                const pack = packs.find((p) => p.id === packId);
                const map = getMapRef();
                if (pack && map) {
                    const nb = normalizeBounds(pack.bounds);
                    if (nb) {
                        map.fitBounds([[nb.south, nb.west], [nb.north, nb.east]], { padding: [24, 24] });
                    }
                    if (navigator.onLine === false && isGoogleBaseLayerName(_activeBaseLayerName) && pack.layers && pack.layers.length) {
                        const firstDef = OFFLINE_LAYERS[pack.layers[0]];
                        if (firstDef && typeof window.setActiveBaseLayer === 'function') {
                            window.setActiveBaseLayer(firstDef.mapLayerName);
                            _activeBaseLayerName = firstDef.mapLayerName;
                            updateOfflineStatusBar();
                        }
                    }
                    if (window.innerWidth < 960) {
                        document.body.classList.remove('mobile-drawer-open');
                    }
                }
                return;
            }
            const delBtn = e.target.closest('.js-offline-del-pack');
            if (delBtn) {
                const packId = delBtn.getAttribute('data-pack-id');
                const res = await deleteOfflinePack(packId);
                if (res.ok) {
                    notify(`已刪除離線包（清除 ${res.removedTiles} 張未共用圖磚）`, 'success');
                }
                await renderPacksListUI();
            }
        });

        // Quick switch buttons in offline banner
        document.getElementById('btnOfflineSwitchEmap')?.addEventListener('click', () => {
            if (typeof window.setActiveBaseLayer === 'function') {
                window.setActiveBaseLayer('國土測繪通用電子地圖');
                _activeBaseLayerName = '國土測繪通用電子地圖';
                updateOfflineStatusBar();
                notify('已切換至電子地圖（國土測繪 EMAP）', 'info');
            }
        });
        document.getElementById('btnOfflineSwitchRudy')?.addEventListener('click', () => {
            if (typeof window.setActiveBaseLayer === 'function') {
                window.setActiveBaseLayer('魯地圖');
                _activeBaseLayerName = '魯地圖';
                updateOfflineStatusBar();
                notify('已切換至魯地圖', 'info');
            }
        });

        // Menu shortcuts
        document.getElementById('btnMenuOfflineMap')?.addEventListener('click', () => {
            document.getElementById('wsMoreMenu')?.classList.add('hidden');
            document.getElementById('mapSidebar')?.classList.remove('more-menu-open');
            document.getElementById('btnMoreMenu')?.setAttribute('aria-expanded', 'false');
            const layerTab = document.querySelector('.ws-pill[data-ws-tab="layers"]');
            if (layerTab) layerTab.click();
            setTimeout(() => {
                document.getElementById('offlineMapPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }, 80);
        });

        document.getElementById('btnCheckPwaUpdate')?.addEventListener('click', () => {
            document.getElementById('wsMoreMenu')?.classList.add('hidden');
            document.getElementById('mapSidebar')?.classList.remove('more-menu-open');
            document.getElementById('btnMoreMenu')?.setAttribute('aria-expanded', 'false');
            checkForAppUpdate();
        });

        document.getElementById('btnPwaReloadUpdate')?.addEventListener('click', () => {
            if (_waitingWorker) {
                _userTriggeredSwUpdate = true;
                _waitingWorker.postMessage({ type: 'SKIP_WAITING' });
            } else {
                window.location.reload();
            }
        });
        document.getElementById('btnPwaDismissUpdate')?.addEventListener('click', () => {
            document.getElementById('pwaUpdateBanner')?.classList.add('hidden');
        });

        // Install prompt
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            _deferredInstallPrompt = e;
            document.getElementById('btnInstallPwa')?.classList.remove('hidden');
        });
        document.getElementById('btnInstallPwa')?.addEventListener('click', async () => {
            document.getElementById('wsMoreMenu')?.classList.add('hidden');
            if (!_deferredInstallPrompt) return;
            _deferredInstallPrompt.prompt();
            try { await _deferredInstallPrompt.userChoice; } catch (e) {}
            _deferredInstallPrompt = null;
            document.getElementById('btnInstallPwa')?.classList.add('hidden');
        });

        window.addEventListener('online', updateOfflineStatusBar);
        window.addEventListener('offline', updateOfflineStatusBar);

        registerServiceWorker();
    }

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initOfflineMapUI);
        } else {
            initOfflineMapUI();
        }
    }

    return {
        OFFLINE_TILES_CACHE,
        DEFAULT_OFFLINE_BOUNDS,
        DEFAULT_MIN_ZOOM,
        DEFAULT_MAX_ZOOM,
        MIN_ALLOWED_ZOOM,
        MAX_ALLOWED_ZOOM,
        MAX_CONCURRENCY,
        REQUEST_DELAY_MS,
        MAX_RETRIES,
        OFFLINE_LAYERS,
        lngToTileX,
        latToTileY,
        normalizeBounds,
        clampZoomRange,
        estimateOfflinePack,
        enumeratePackTiles,
        formatBytes,
        isGoogleBaseLayerName,
        isQuotaError,
        downloadOfflinePack,
        cancelDownload,
        isDownloading,
        deleteOfflinePack,
        deleteAllOfflinePacks,
        loadPacksMetadata,
        savePacksMetadata,
        refreshPacksUI: renderPacksListUI,
        refreshEstimateUI,
        updateOfflineStatusBar,
        checkForAppUpdate
    };
});
