/**
 * navigation.js - NoPower 現場步行導航與登山步道路線規劃模組 (v2)
 *
 * 設計原則：
 * - 預設關閉 (Feature Flag: panelOpen === false)；未開啟時不啟動定位監聽、不攔截地圖點擊、不影響既有行為。
 * - 兩階段登山流程：開啟導航面板進入「規劃預覽」→ 設定起訖點（可互換/可手動或用 GPS）→「規劃路線」預覽完整路線與爬升/未規劃連接段 →「開始導航」才進入跟隨、軌跡記錄與偏離提醒。
 * - 登山模式預設採用 BRouter 公開 API (hiking-mountain，免金鑰、CORS *)，保留 OSRM foot 作為一般步行模式，並預留 OpenRouteService foot-hiking（金鑰僅從 localStorage 讀取，絕不寫死）。
 * - 僅在使用者主動點擊「規劃路線」/「重新規劃」時呼叫路由 API，絕不自動輪詢。
 * - 純函數與路由解析邏輯皆透過 module.exports 匯出供 Node 單元測試。
 */

const NAV_STORAGE_KEYS = {
    TRACKS: 'nopower_nav_tracks_v1',
    COLLAPSED: 'nopower_nav_collapsed_v1',
    HIKING_MODE: 'nopower_nav_hiking_mode_v1',
    HIKING_PROVIDER: 'nopower_nav_hiking_provider_v1',
    ROUTE_PROVIDER: 'nopower_route_provider',
    ORS_API_KEY: 'nopower_ors_api_key'
};

const NAV_CONSTANTS = {
    DEFAULT_WALKING_SPEED_MPS: 4000 / 3600, // 約 4.0 km/h
    COURSE_SPEED_THRESHOLD_MPS: 1.0,        // 移動速度 > 1 m/s 使用 GPS course
    POOR_ACCURACY_METERS: 50,               // 精確度 > 50m 顯示訊號差提示
    PLAN_MAX_GPS_ACCURACY_METERS: 100,      // 規劃時若起點用 GPS 且誤差 > 100m，阻擋靜默規劃並提示
    RECORD_MAX_ACCURACY_METERS: 80,         // 軌跡記錄排除極度漂移點
    RECORD_MIN_DISTANCE_METERS: 3,          // 軌跡記錄最小移動距離
    OFF_ROUTE_THRESHOLD_METERS: 40,         // 偏離路線門檻 > 40m
    OFF_ROUTE_SUSTAIN_MS: 10000,            // 持續 10 秒才觸發偏離警告
    GAP_CONNECTOR_MIN_METERS: 15,           // 起終點與路線端點差距 >= 15m 視為未規劃連接段
    MAX_SAVED_TRACKS: 5,                    // 最多保留最近 5 條軌跡
    ROUTE_TIMEOUT_MS: 25000,
    RUDYMAP_LAYER_NAME: '魯地圖',
    LONG_PRESS_MS: 600,
    LONG_PRESS_MOVE_TOLERANCE_PX: 10,
    DRAG_COLLAPSE_THRESHOLD_PX: 28
};

/* ============================================================================
 * A. 純數學、狀態輔助與格式化函數 (Pure Functions, Exported for Unit Tests)
 * ========================================================================== */

function toRadians(deg) {
    return (Number(deg) * Math.PI) / 180;
}

function toDegrees(rad) {
    return (Number(rad) * 180) / Math.PI;
}

function haversineDistance(lat1, lng1, lat2, lng2) {
    const aLat = Number(lat1);
    const aLng = Number(lng1);
    const bLat = Number(lat2);
    const bLng = Number(lng2);
    if (![aLat, aLng, bLat, bLng].every(Number.isFinite)) return NaN;

    const R = 6371000;
    const dLat = toRadians(bLat - aLat);
    const dLng = toRadians(bLng - aLng);
    const sinLat = Math.sin(dLat / 2);
    const sinLng = Math.sin(dLng / 2);
    const h = sinLat * sinLat +
        Math.cos(toRadians(aLat)) * Math.cos(toRadians(bLat)) * sinLng * sinLng;
    const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
    return R * c;
}

function calculateBearing(lat1, lng1, lat2, lng2) {
    const aLat = toRadians(lat1);
    const bLat = toRadians(lat2);
    const dLng = toRadians(Number(lng2) - Number(lng1));
    if (![aLat, bLat, dLng].every(Number.isFinite)) return NaN;

    const y = Math.sin(dLng) * Math.cos(bLat);
    const x = Math.cos(aLat) * Math.sin(bLat) -
        Math.sin(aLat) * Math.cos(bLat) * Math.cos(dLng);
    return (toDegrees(Math.atan2(y, x)) + 360) % 360;
}

const CARDINAL_LABELS = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];

function bearingToCardinal(deg) {
    const d = Number(deg);
    if (!Number.isFinite(d)) return '—';
    const norm = ((d % 360) + 360) % 360;
    const idx = Math.round(norm / 45) % 8;
    return CARDINAL_LABELS[idx];
}

function estimateWalkingTime(distanceMeters, speedMps) {
    const dist = Number(distanceMeters);
    const speed = Number.isFinite(Number(speedMps)) && Number(speedMps) > 0
        ? Number(speedMps)
        : NAV_CONSTANTS.DEFAULT_WALKING_SPEED_MPS;
    if (!Number.isFinite(dist) || dist < 0) return 0;
    return dist / speed;
}

function formatDistance(meters) {
    const m = Number(meters);
    if (!Number.isFinite(m) || m < 0) return '—';
    if (m < 1000) return `${Math.round(m)} 公尺`;
    return `${(m / 1000).toFixed(2)} 公里`;
}

function formatDuration(seconds) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s < 0) return '—';
    if (s < 60) return '< 1 分';
    const totalMin = Math.round(s / 60);
    if (totalMin < 60) return `約 ${totalMin} 分`;
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins > 0 ? `${hours} 小時 ${mins} 分` : `${hours} 小時`;
}

function formatElapsed(ms) {
    const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function normalizeLatLngPoint(pt) {
    if (!pt) return null;
    if (Array.isArray(pt) && pt.length >= 2) {
        const lat = Number(pt[0]);
        const lng = Number(pt[1]);
        if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
        return null;
    }
    if (typeof pt === 'object') {
        const lat = Number(pt.lat);
        const lng = Number(pt.lng);
        if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    }
    return null;
}

function calculateTrackDistance(points) {
    if (!Array.isArray(points) || points.length < 2) return 0;
    let total = 0;
    for (let i = 1; i < points.length; i++) {
        const p1 = normalizeLatLngPoint(points[i - 1]);
        const p2 = normalizeLatLngPoint(points[i]);
        if (p1 && p2) {
            const d = haversineDistance(p1.lat, p1.lng, p2.lat, p2.lng);
            if (Number.isFinite(d)) total += d;
        }
    }
    return total;
}

function pointToSegmentDistance(p, a, b) {
    const pt = normalizeLatLngPoint(p);
    const s1 = normalizeLatLngPoint(a);
    const s2 = normalizeLatLngPoint(b);
    if (!pt || !s1 || !s2) return Infinity;

    const R = 6371000;
    const refLatRad = toRadians(pt.lat);
    const cosLat = Math.cos(refLatRad);

    const toXY = (q) => ({
        x: toRadians(q.lng - pt.lng) * cosLat * R,
        y: toRadians(q.lat - pt.lat) * R
    });

    const p1 = toXY(s1);
    const p2 = toXY(s2);
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const segLenSq = dx * dx + dy * dy;

    if (segLenSq < 1e-9) {
        return Math.hypot(p1.x, p1.y);
    }

    let t = (-(p1.x * dx + p1.y * dy)) / segLenSq;
    t = Math.max(0, Math.min(1, t));

    const closestX = p1.x + t * dx;
    const closestY = p1.y + t * dy;
    return Math.hypot(closestX, closestY);
}

function distanceToRoute(point, routeLatLngs) {
    const pt = normalizeLatLngPoint(point);
    if (!pt || !Array.isArray(routeLatLngs) || routeLatLngs.length < 2) {
        return Infinity;
    }
    let minDist = Infinity;
    for (let i = 1; i < routeLatLngs.length; i++) {
        const d = pointToSegmentDistance(pt, routeLatLngs[i - 1], routeLatLngs[i]);
        if (d < minDist) minDist = d;
    }
    return minDist;
}

class OffRouteDetector {
    constructor(thresholdMeters = NAV_CONSTANTS.OFF_ROUTE_THRESHOLD_METERS, sustainMs = NAV_CONSTANTS.OFF_ROUTE_SUSTAIN_MS) {
        this.thresholdMeters = thresholdMeters;
        this.sustainMs = sustainMs;
        this.breachStartMs = null;
        this.triggered = false;
    }

    update(distanceMeters, nowMs = Date.now()) {
        const dist = Number(distanceMeters);
        const now = Number(nowMs);
        if (!Number.isFinite(dist) || !Number.isFinite(now)) {
            return { isOffRoute: false, distanceMeters: NaN, elapsedMs: 0, triggered: false };
        }

        if (dist > this.thresholdMeters) {
            if (this.breachStartMs === null) {
                this.breachStartMs = now;
            }
            const elapsedMs = Math.max(0, now - this.breachStartMs);
            if (elapsedMs >= this.sustainMs) {
                this.triggered = true;
            }
            return {
                isOffRoute: true,
                distanceMeters: dist,
                elapsedMs,
                triggered: this.triggered
            };
        }

        this.reset();
        return {
            isOffRoute: false,
            distanceMeters: dist,
            elapsedMs: 0,
            triggered: false
        };
    }

    reset() {
        this.breachStartMs = null;
        this.triggered = false;
    }
}

/* ---- V2 面板收合記憶 / 起訖點互換 / 精度檢查 / 未規劃連接段計算 ---- */

function getStore(storageOverride) {
    return storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
}

function loadCollapsedState(storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return false;
    try {
        return store.getItem(NAV_STORAGE_KEYS.COLLAPSED) === '1';
    } catch (e) {
        return false;
    }
}

function saveCollapsedState(collapsed, storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return;
    try {
        store.setItem(NAV_STORAGE_KEYS.COLLAPSED, collapsed ? '1' : '0');
    } catch (e) {}
}

function loadHikingMode(storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return true; // 預設開啟登山模式以支援山區步道
    try {
        const raw = store.getItem(NAV_STORAGE_KEYS.HIKING_MODE);
        return raw === null ? true : raw === '1';
    } catch (e) {
        return true;
    }
}

function saveHikingMode(enabled, storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return;
    try {
        store.setItem(NAV_STORAGE_KEYS.HIKING_MODE, enabled ? '1' : '0');
    } catch (e) {}
}

function loadHikingProvider(storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return 'brouter';
    try {
        const saved = (store.getItem(NAV_STORAGE_KEYS.HIKING_PROVIDER) || '').trim();
        return saved === 'openrouteservice' ? 'openrouteservice' : 'brouter';
    } catch (e) {
        return 'brouter';
    }
}

function saveHikingProvider(provider, storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return;
    const valid = provider === 'openrouteservice' ? 'openrouteservice' : 'brouter';
    try {
        store.setItem(NAV_STORAGE_KEYS.HIKING_PROVIDER, valid);
    } catch (e) {}
}

function swapRouteEndpoints(originState, targetState, lastPos) {
    const orig = originState || { mode: 'gps', point: null };
    if (!targetState) {
        return { ok: false, error: '請先設定終點再互換起訖點' };
    }
    if (orig.mode === 'gps') {
        if (!lastPos || !Number.isFinite(Number(lastPos.lat)) || !Number.isFinite(Number(lastPos.lng))) {
            return { ok: false, error: '尚未取得目前 GPS 位置，無法互換起訖點' };
        }
        return {
            ok: true,
            origin: { mode: 'custom', point: { lat: Number(targetState.lat), lng: Number(targetState.lng), label: targetState.label || '原終點' } },
            target: { lat: Number(lastPos.lat), lng: Number(lastPos.lng), label: '目前位置（原起點）' }
        };
    }
    if (!orig.point || !Number.isFinite(Number(orig.point.lat)) || !Number.isFinite(Number(orig.point.lng))) {
        return { ok: false, error: '請先設定起點與終點再互換' };
    }
    return {
        ok: true,
        origin: { mode: 'custom', point: { lat: Number(targetState.lat), lng: Number(targetState.lng), label: targetState.label || '原終點' } },
        target: { lat: Number(orig.point.lat), lng: Number(orig.point.lng), label: orig.point.label || '原起點' }
    };
}

function checkOriginGpsAccuracy(originMode, lastPos, maxAccuracy = NAV_CONSTANTS.PLAN_MAX_GPS_ACCURACY_METERS) {
    if (originMode !== 'gps') {
        return { ok: true };
    }
    if (!lastPos || !Number.isFinite(Number(lastPos.lat)) || !Number.isFinite(Number(lastPos.lng))) {
        return {
            ok: false,
            reason: 'NO_GPS',
            message: '尚未取得 GPS 位置，請等待訊號穩定或手動設定起點。'
        };
    }
    const acc = Number(lastPos.accuracy);
    if (Number.isFinite(acc) && acc > maxAccuracy) {
        return {
            ok: false,
            reason: 'LOW_ACCURACY',
            accuracy: Math.round(acc),
            message: `GPS 精確度不足（誤差 ±${Math.round(acc)} 公尺，超過 ${maxAccuracy} 公尺），建議等待訊號穩定或手動設定起點後再規劃。`
        };
    }
    return { ok: true };
}

function computeRouteGaps(origin, dest, routeLatLngs, minGapMeters = NAV_CONSTANTS.GAP_CONNECTOR_MIN_METERS) {
    const o = normalizeLatLngPoint(origin);
    const d = normalizeLatLngPoint(dest);
    if (!o || !d || !Array.isArray(routeLatLngs) || routeLatLngs.length < 2) {
        return {
            startGapMeters: 0,
            endGapMeters: 0,
            hasStartGap: false,
            hasEndGap: false,
            startConnector: null,
            endConnector: null
        };
    }
    const first = normalizeLatLngPoint(routeLatLngs[0]);
    const last = normalizeLatLngPoint(routeLatLngs[routeLatLngs.length - 1]);
    const startGapMeters = first ? haversineDistance(o.lat, o.lng, first.lat, first.lng) : 0;
    const endGapMeters = last ? haversineDistance(last.lat, last.lng, d.lat, d.lng) : 0;
    const hasStartGap = Number.isFinite(startGapMeters) && startGapMeters >= minGapMeters;
    const hasEndGap = Number.isFinite(endGapMeters) && endGapMeters >= minGapMeters;

    return {
        startGapMeters: Number.isFinite(startGapMeters) ? startGapMeters : 0,
        endGapMeters: Number.isFinite(endGapMeters) ? endGapMeters : 0,
        hasStartGap,
        hasEndGap,
        startConnector: hasStartGap ? [[o.lat, o.lng], [first.lat, first.lng]] : null,
        endConnector: hasEndGap ? [[last.lat, last.lng], [d.lat, d.lng]] : null
    };
}

/* ============================================================================
 * B. 路線規劃 Providers (BRouter 登山步道 / OSRM 一般步行 / 預留 OpenRouteService)
 * ========================================================================== */

function buildOsrmFootUrl(origin, dest) {
    return `https://router.project-osrm.org/route/v1/foot/${origin.lng},${origin.lat};${dest.lng},${dest.lat}?overview=full&geometries=geojson&steps=false`;
}

function parseOsrmRouteResponse(json) {
    if (!json || json.code !== 'Ok' || !Array.isArray(json.routes) || !json.routes.length) {
        const reason = json && json.code === 'NoRoute'
            ? '找不到可通行的步行路線，已保留直線導航。'
            : '路線服務無法規劃此起訖點，已保留直線導航。';
        return { ok: false, error: reason };
    }
    const route = json.routes[0];
    const coords = route && route.geometry && Array.isArray(route.geometry.coordinates)
        ? route.geometry.coordinates
        : [];
    if (coords.length < 2) {
        return { ok: false, error: '路線幾何資料不完整，已保留直線導航。' };
    }
    const latLngs = coords
        .filter(c => Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1])))
        .map(c => [Number(c[1]), Number(c[0])]);
    if (latLngs.length < 2) {
        return { ok: false, error: '路線座標無效，已保留直線導航。' };
    }
    const distance = Number(route.distance);
    const duration = Number(route.duration);
    const dist = Number.isFinite(distance) ? distance : calculateTrackDistance(latLngs);
    // router.project-osrm.org 公開伺服器有時會回傳車速級時間 (約 6 m/s)；若超過合理步行速度則改以 4 km/h 估算
    const dur = (Number.isFinite(duration) && duration > 0 && (dist / duration) <= 2.2)
        ? duration
        : estimateWalkingTime(dist);
    return {
        ok: true,
        provider: 'osrm',
        profile: 'foot',
        distance: dist,
        duration: dur,
        ascent: null,
        coordinates: latLngs
    };
}

function buildBrouterHikingUrl(origin, dest, profile = 'hiking-mountain') {
    return `https://brouter.de/brouter?lonlats=${origin.lng},${origin.lat}|${dest.lng},${dest.lat}&profile=${encodeURIComponent(profile)}&alternativeidx=0&format=geojson`;
}

function parseBrouterRouteResponse(json) {
    if (!json || !Array.isArray(json.features) || !json.features.length) {
        return { ok: false, error: 'BRouter 查無可通行的登山步道，已保留直線導航。' };
    }
    const feat = json.features[0];
    const coords = feat && feat.geometry && Array.isArray(feat.geometry.coordinates)
        ? feat.geometry.coordinates
        : [];
    if (coords.length < 2) {
        return { ok: false, error: 'BRouter 路線幾何資料不完整，已保留直線導航。' };
    }
    // BRouter GeoJSON 為 [lng, lat, ele?]
    const latLngs = coords
        .filter(c => Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1])))
        .map(c => [Number(c[1]), Number(c[0])]);
    if (latLngs.length < 2) {
        return { ok: false, error: 'BRouter 路線座標無效，已保留直線導航。' };
    }
    const props = (feat && feat.properties) || {};
    const rawLen = Number(props['track-length']);
    const rawTime = Number(props['total-time']);
    const rawAscent = Number(props['filtered ascend']);
    const rawPlainAscent = Number(props['plain-ascend']);

    const dist = Number.isFinite(rawLen) && rawLen > 0 ? rawLen : calculateTrackDistance(latLngs);
    const dur = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : estimateWalkingTime(dist);
    const ascent = Number.isFinite(rawAscent) ? rawAscent : (Number.isFinite(rawPlainAscent) && rawPlainAscent > 0 ? rawPlainAscent : null);

    let trailSegments = 0;
    let totalSegments = 0;
    if (Array.isArray(props.messages) && props.messages.length > 1) {
        const header = props.messages[0];
        const wayIdx = Array.isArray(header) ? header.indexOf('WayTags') : -1;
        if (wayIdx >= 0) {
            for (let i = 1; i < props.messages.length; i++) {
                const row = props.messages[i];
                if (!Array.isArray(row) || row.length <= wayIdx) continue;
                totalSegments++;
                const tags = String(row[wayIdx] || '');
                if (/highway=(path|footway|steps|track)\b/.test(tags)) {
                    trailSegments++;
                }
            }
        }
    }

    return {
        ok: true,
        provider: 'brouter',
        profile: 'hiking-mountain',
        distance: dist,
        duration: dur,
        ascent,
        coordinates: latLngs,
        trailSegments,
        totalSegments
    };
}

function getOrsApiKey(storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return '';
    try {
        return (store.getItem(NAV_STORAGE_KEYS.ORS_API_KEY) || '').trim();
    } catch (e) {
        return '';
    }
}

function saveOrsApiKey(key, storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return;
    const clean = String(key || '').trim();
    try {
        if (clean) store.setItem(NAV_STORAGE_KEYS.ORS_API_KEY, clean);
        else store.removeItem(NAV_STORAGE_KEYS.ORS_API_KEY);
    } catch (e) {}
}

const ROUTE_PROVIDERS = {
    osrm: {
        name: 'OSRM 一般步行',
        buildRequest(origin, dest) {
            return {
                url: buildOsrmFootUrl(origin, dest),
                init: { method: 'GET' }
            };
        },
        parseResponse: parseOsrmRouteResponse
    },
    brouter: {
        name: 'BRouter 登山步道 (hiking-mountain)',
        buildRequest(origin, dest) {
            return {
                url: buildBrouterHikingUrl(origin, dest, 'hiking-mountain'),
                init: { method: 'GET' }
            };
        },
        parseResponse: parseBrouterRouteResponse
    },
    openrouteservice: {
        name: 'OpenRouteService 登山 (foot-hiking)',
        buildRequest(origin, dest, options = {}) {
            const apiKey = getOrsApiKey(options.storage);
            if (!apiKey) {
                return { error: '尚未設定 OpenRouteService API Key，請於「登山路線引擎設定」填入或改回 BRouter（免金鑰）。' };
            }
            return {
                url: 'https://api.openrouteservice.org/v2/directions/foot-hiking/geojson',
                init: {
                    method: 'POST',
                    headers: {
                        'Authorization': apiKey,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        coordinates: [[origin.lng, origin.lat], [dest.lng, dest.lat]],
                        elevation: true
                    })
                }
            };
        },
        parseResponse(json) {
            if (!json || !Array.isArray(json.features) || !json.features.length) {
                return { ok: false, error: 'OpenRouteService 查無登山路線，已保留直線導航。' };
            }
            const feat = json.features[0];
            const coords = feat && feat.geometry && Array.isArray(feat.geometry.coordinates)
                ? feat.geometry.coordinates
                : [];
            const summary = (feat && feat.properties && feat.properties.summary) || {};
            const latLngs = coords
                .filter(c => Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1])))
                .map(c => [Number(c[1]), Number(c[0])]);
            if (latLngs.length < 2) {
                return { ok: false, error: 'OpenRouteService 路線座標無效，已保留直線導航。' };
            }
            const dist = Number(summary.distance) || calculateTrackDistance(latLngs);
            const dur = Number(summary.duration) || estimateWalkingTime(dist);
            const ascent = Number.isFinite(Number(summary.ascent)) ? Number(summary.ascent) : null;
            return { ok: true, provider: 'openrouteservice', profile: 'foot-hiking', distance: dist, duration: dur, ascent, coordinates: latLngs };
        }
    }
};

function resolveProviderKey(options = {}) {
    if (options.provider && ROUTE_PROVIDERS[options.provider]) {
        return options.provider;
    }
    if (options.hikingMode) {
        return loadHikingProvider(options.storage);
    }
    return 'osrm';
}

async function requestFootRoute(origin, dest, options = {}) {
    const o = normalizeLatLngPoint(origin);
    const d = normalizeLatLngPoint(dest);
    if (!o || !d) {
        return { ok: false, error: '起點或目標座標無效' };
    }
    const providerKey = resolveProviderKey(options);
    const provider = ROUTE_PROVIDERS[providerKey];
    const req = provider.buildRequest(o, d, options);
    if (req.error) {
        return { ok: false, error: req.error };
    }

    const fetchImpl = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!fetchImpl) {
        return { ok: false, error: '環境不支援 fetch 連線' };
    }

    const timeoutMs = Number(options.timeoutMs) || NAV_CONSTANTS.ROUTE_TIMEOUT_MS;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
        const res = await fetchImpl(req.url, {
            ...(req.init || {}),
            signal: controller ? controller.signal : undefined
        });
        const text = await res.text();
        if (!res || !res.ok) {
            const detail = text && text.length < 120 ? `：${text.trim()}` : '';
            return {
                ok: false,
                error: `${provider.name} 回應異常 (HTTP ${res ? res.status : '無'})${detail}，已保留直線導航。`
            };
        }
        let json;
        try {
            json = JSON.parse(text);
        } catch (e) {
            return { ok: false, error: `${provider.name} 回傳非 JSON 格式，已保留直線導航。` };
        }
        const parsed = provider.parseResponse(json);
        if (!parsed.ok) return parsed;
        parsed.gaps = computeRouteGaps(o, d, parsed.coordinates);
        return parsed;
    } catch (err) {
        if (err && err.name === 'AbortError') {
            return { ok: false, error: `${provider.name} 規劃逾時，已保留直線導航。` };
        }
        return { ok: false, error: `無法連線至 ${provider.name}，已保留直線導航。` };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/* ============================================================================
 * C. 軌跡 localStorage 儲存 (最多保留最近 5 條)
 * ========================================================================== */

function loadSavedTracks(storageOverride) {
    const store = getStore(storageOverride);
    if (!store) return [];
    try {
        const raw = store.getItem(NAV_STORAGE_KEYS.TRACKS);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.slice(0, NAV_CONSTANTS.MAX_SAVED_TRACKS) : [];
    } catch (e) {
        return [];
    }
}

function saveTrackRecord(track, storageOverride) {
    const store = getStore(storageOverride);
    if (!track || !Array.isArray(track.points) || track.points.length < 2) {
        return loadSavedTracks(store);
    }
    const existing = loadSavedTracks(store);
    const entry = {
        id: track.id || `trk_${Date.now()}`,
        name: track.name || `步行軌跡 ${new Date().toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`,
        startedAt: track.startedAt || Date.now(),
        endedAt: track.endedAt || Date.now(),
        distance: Number.isFinite(Number(track.distance)) ? Number(track.distance) : calculateTrackDistance(track.points),
        durationMs: Number(track.durationMs) || 0,
        points: track.points.map(p => ({
            lat: Number(p.lat),
            lng: Number(p.lng),
            t: Number(p.t) || 0
        }))
    };
    const next = [entry, ...existing.filter(item => item.id !== entry.id)].slice(0, NAV_CONSTANTS.MAX_SAVED_TRACKS);
    if (store) {
        try {
            store.setItem(NAV_STORAGE_KEYS.TRACKS, JSON.stringify(next));
        } catch (e) {}
    }
    return next;
}

function deleteSavedTrack(trackId, storageOverride) {
    const store = getStore(storageOverride);
    const next = loadSavedTracks(store).filter(t => t.id !== trackId);
    if (store) {
        try {
            store.setItem(NAV_STORAGE_KEYS.TRACKS, JSON.stringify(next));
        } catch (e) {}
    }
    return next;
}

/* ============================================================================
 * D. 瀏覽器端導航控制器 (window.NoPowerNav)
 * ========================================================================== */

(function initBrowserNavController() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const state = {
        panelOpen: false,         // 面板開啟（規劃預覽或導航中）
        navigating: false,        // 實際開始跟隨、錄軌跡、偏離提醒
        collapsed: false,
        followMode: true,
        pickRole: null,           // null | 'origin' | 'target'
        pickSnapshot: null,       // 僅記於記憶體：暫存插圖釘前左側面板狀態，絕不覆寫 localStorage
        returnMode: false,
        hikingMode: true,
        hikingProvider: 'brouter',
        routingInFlight: false,
        watchId: null,
        wakeLock: null,
        elapsedTimer: null,
        startedAtMs: null,
        lastPos: null,            // { lat, lng, accuracy, heading, speed, timestamp }
        compassHeading: null,
        compassListening: false,
        compassNeedsGesture: false,
        compassUnavailable: false,
        originMode: 'gps',        // 'gps' | 'custom'
        customOrigin: null,       // { lat, lng, label }
        target: null,             // { lat, lng, label }
        trackPoints: [],
        trackDistance: 0,
        route: null,              // { provider, profile, distance, duration, ascent, coordinates, gaps, trailSegments, totalSegments }
        offRouteDetector: new OffRouteDetector(),
        offRouteStatus: null,
        gpsError: null,
        routeError: null,
        originalBaseLayer: null,
        switchedToRudyMap: false,
        rudySuggestionDismissed: false,
        pendingStopConfirm: false,
        pendingCloseAfterStop: false
    };

    // Leaflet 圖層參照
    let navLayerGroup = null;
    let userMarker = null;
    let accuracyCircle = null;
    let originMarker = null;
    let targetMarker = null;
    let straightLine = null;
    let trackLine = null;
    let routeHaloLine = null;
    let routeLine = null;
    let startGapLine = null;
    let endGapLine = null;
    let savedTrackLine = null;

    // 手勢與事件
    let mapDragHandler = null;
    let mapClickHandler = null;
    let longPressTimer = null;
    let longPressStartPt = null;
    let mapContainerListenersBound = false;

    function getMap() {
        return typeof currentMap !== 'undefined' ? currentMap : null;
    }

    function notify(msg, type) {
        if (typeof showToast === 'function') {
            showToast(msg, type || 'info');
        }
    }

    function detectCurrentBaseLayerName() {
        const map = getMap();
        const bases = window.appBaseLayers;
        if (!map || !bases) return null;
        for (const [name, layer] of Object.entries(bases)) {
            if (map.hasLayer(layer)) return name;
        }
        return null;
    }

    function switchBaseLayerSafe(layerName) {
        if (typeof window.setActiveBaseLayer === 'function') {
            window.setActiveBaseLayer(layerName);
        } else if (typeof setActiveBaseLayer === 'function') {
            setActiveBaseLayer(layerName);
        }
    }

    function getEffectiveOrigin() {
        if (state.originMode === 'custom' && state.customOrigin) {
            return state.customOrigin;
        }
        if (state.lastPos) {
            return { lat: state.lastPos.lat, lng: state.lastPos.lng, label: '目前位置 (GPS)' };
        }
        return null;
    }

    function ensureNavLayerGroup() {
        const map = getMap();
        if (!map || typeof L === 'undefined') return null;
        if (!navLayerGroup) {
            navLayerGroup = L.layerGroup().addTo(map);
        } else if (!map.hasLayer(navLayerGroup)) {
            navLayerGroup.addTo(map);
        }
        return navLayerGroup;
    }

    function clearNavMapLayers() {
        if (navLayerGroup) navLayerGroup.clearLayers();
        userMarker = null;
        accuracyCircle = null;
        originMarker = null;
        targetMarker = null;
        straightLine = null;
        trackLine = null;
        routeHaloLine = null;
        routeLine = null;
        startGapLine = null;
        endGapLine = null;
        savedTrackLine = null;
    }

    function getEffectiveHeading() {
        if (state.lastPos &&
            Number.isFinite(state.lastPos.speed) &&
            state.lastPos.speed > NAV_CONSTANTS.COURSE_SPEED_THRESHOLD_MPS &&
            Number.isFinite(state.lastPos.heading) &&
            state.lastPos.heading >= 0) {
            return { deg: state.lastPos.heading, source: 'gps' };
        }
        if (Number.isFinite(state.compassHeading)) {
            return { deg: state.compassHeading, source: 'compass' };
        }
        return { deg: null, source: 'none' };
    }

    function buildUserIconHtml() {
        const h = getEffectiveHeading();
        const arrowStyle = Number.isFinite(h.deg)
            ? `transform: rotate(${h.deg.toFixed(1)}deg);`
            : 'display:none;';
        return `
            <div class="nav-user-marker">
                <div class="nav-user-cone" style="${arrowStyle}"></div>
                <div class="nav-user-pulse"></div>
                <div class="nav-user-dot"></div>
            </div>
        `;
    }

    function updateUserMarker() {
        if (!state.lastPos) return;
        const group = ensureNavLayerGroup();
        if (!group) return;
        const latlng = [state.lastPos.lat, state.lastPos.lng];
        const acc = Number.isFinite(state.lastPos.accuracy) ? state.lastPos.accuracy : 0;

        if (!accuracyCircle) {
            accuracyCircle = L.circle(latlng, {
                radius: acc,
                color: '#38bdf8',
                weight: 1.5,
                opacity: 0.65,
                fillColor: '#38bdf8',
                fillOpacity: 0.14,
                interactive: false
            }).addTo(group);
        } else {
            accuracyCircle.setLatLng(latlng);
            accuracyCircle.setRadius(acc);
        }

        if (!userMarker) {
            userMarker = L.marker(latlng, {
                icon: L.divIcon({
                    className: 'nav-user-divicon',
                    html: buildUserIconHtml(),
                    iconSize: [44, 44],
                    iconAnchor: [22, 22]
                }),
                interactive: false,
                zIndexOffset: 1200
            }).addTo(group);
        } else {
            userMarker.setLatLng(latlng);
            const el = userMarker.getElement();
            if (el) {
                const cone = el.querySelector('.nav-user-cone');
                if (cone) {
                    const h = getEffectiveHeading();
                    if (Number.isFinite(h.deg)) {
                        cone.style.display = 'block';
                        cone.style.transform = `rotate(${h.deg.toFixed(1)}deg)`;
                    } else {
                        cone.style.display = 'none';
                    }
                }
            }
        }
    }

    function updateEndpointLayers() {
        const group = ensureNavLayerGroup();
        if (!group) return;

        // Custom origin pin
        if (state.originMode === 'custom' && state.customOrigin) {
            const oLatLng = [state.customOrigin.lat, state.customOrigin.lng];
            if (!originMarker) {
                originMarker = L.marker(oLatLng, {
                    icon: L.divIcon({
                        className: 'nav-target-divicon',
                        html: '<div class="nav-origin-pin" title="起點"><span>起</span></div>',
                        iconSize: [32, 32],
                        iconAnchor: [16, 30]
                    }),
                    zIndexOffset: 1120
                }).addTo(group);
            } else {
                originMarker.setLatLng(oLatLng);
            }
            originMarker.bindTooltip(state.customOrigin.label || '自訂起點', { direction: 'top', offset: [0, -26] });
        } else if (originMarker) {
            group.removeLayer(originMarker);
            originMarker = null;
        }

        // Destination pin
        if (state.target) {
            const tLatLng = [state.target.lat, state.target.lng];
            if (!targetMarker) {
                targetMarker = L.marker(tLatLng, {
                    icon: L.divIcon({
                        className: 'nav-target-divicon',
                        html: '<div class="nav-target-pin" title="終點"><span>終</span></div>',
                        iconSize: [32, 32],
                        iconAnchor: [16, 30]
                    }),
                    zIndexOffset: 1130
                }).addTo(group);
            } else {
                targetMarker.setLatLng(tLatLng);
            }
            targetMarker.bindTooltip(state.target.label || '終點', { direction: 'top', offset: [0, -26] });
        } else if (targetMarker) {
            group.removeLayer(targetMarker);
            targetMarker = null;
        }

        // Straight-line guide (from current GPS if navigating, else effective origin)
        const refStart = state.navigating ? (state.lastPos || getEffectiveOrigin()) : getEffectiveOrigin();
        if (refStart && state.target) {
            const pts = [[refStart.lat, refStart.lng], [state.target.lat, state.target.lng]];
            if (!straightLine) {
                straightLine = L.polyline(pts, {
                    color: '#b8f33b',
                    weight: 3,
                    opacity: 0.85,
                    dashArray: '8, 8',
                    interactive: false
                }).addTo(group);
            } else {
                straightLine.setLatLngs(pts);
            }
        } else if (straightLine) {
            group.removeLayer(straightLine);
            straightLine = null;
        }
    }

    function updateTrackLayer() {
        const group = ensureNavLayerGroup();
        if (!group) return;
        const pts = state.trackPoints.map(p => [p.lat, p.lng]);
        if (pts.length < 2) {
            if (trackLine) { group.removeLayer(trackLine); trackLine = null; }
            return;
        }
        if (!trackLine) {
            trackLine = L.polyline(pts, {
                color: '#38bdf8',
                weight: 4,
                opacity: 0.9,
                interactive: false
            }).addTo(group);
        } else {
            trackLine.setLatLngs(pts);
        }
    }

    function updateRouteLayer() {
        const group = ensureNavLayerGroup();
        if (!group) return;

        if (!state.route || !Array.isArray(state.route.coordinates) || state.route.coordinates.length < 2) {
            if (routeHaloLine) { group.removeLayer(routeHaloLine); routeHaloLine = null; }
            if (routeLine) { group.removeLayer(routeLine); routeLine = null; }
            if (startGapLine) { group.removeLayer(startGapLine); startGapLine = null; }
            if (endGapLine) { group.removeLayer(endGapLine); endGapLine = null; }
            return;
        }

        const coords = state.route.coordinates;
        if (!routeHaloLine) {
            routeHaloLine = L.polyline(coords, {
                color: '#090c0e',
                weight: 8,
                opacity: 0.72,
                interactive: false
            }).addTo(group);
        } else {
            routeHaloLine.setLatLngs(coords);
        }

        const routeColor = state.route.provider === 'osrm' ? '#2563eb' : '#f97316';
        if (!routeLine) {
            routeLine = L.polyline(coords, {
                color: routeColor,
                weight: 5,
                opacity: 0.96,
                interactive: false
            }).addTo(group);
        } else {
            routeLine.setStyle({ color: routeColor });
            routeLine.setLatLngs(coords);
        }

        // 未規劃連接段（起點／終點虛線）
        const gaps = state.route.gaps || {};
        if (gaps.hasStartGap && Array.isArray(gaps.startConnector)) {
            if (!startGapLine) {
                startGapLine = L.polyline(gaps.startConnector, {
                    color: '#f59e0b',
                    weight: 4,
                    opacity: 0.95,
                    dashArray: '6, 8',
                    interactive: false
                }).addTo(group);
            } else {
                startGapLine.setLatLngs(gaps.startConnector);
            }
        } else if (startGapLine) {
            group.removeLayer(startGapLine);
            startGapLine = null;
        }

        if (gaps.hasEndGap && Array.isArray(gaps.endConnector)) {
            if (!endGapLine) {
                endGapLine = L.polyline(gaps.endConnector, {
                    color: '#f59e0b',
                    weight: 4,
                    opacity: 0.95,
                    dashArray: '6, 8',
                    interactive: false
                }).addTo(group);
            } else {
                endGapLine.setLatLngs(gaps.endConnector);
            }
        } else if (endGapLine) {
            group.removeLayer(endGapLine);
            endGapLine = null;
        }
    }

    const CACHED_ROUTE_KEY = 'nopower_nav_cached_route_v1';

    function saveCachedRoute(payload) {
        try {
            const store = getStorage();
            if (!store || !payload || !payload.route || !Array.isArray(payload.route.coordinates)) return;
            store.setItem(CACHED_ROUTE_KEY, JSON.stringify({
                origin: payload.origin || null,
                originMode: payload.originMode || 'gps',
                customOrigin: payload.customOrigin || null,
                target: payload.target || null,
                hikingMode: Boolean(payload.hikingMode),
                route: payload.route,
                savedAt: Date.now()
            }));
        } catch (e) {}
    }

    function loadCachedRoute() {
        try {
            const store = getStorage();
            if (!store) return null;
            const raw = store.getItem(CACHED_ROUTE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || !parsed.route || !Array.isArray(parsed.route.coordinates) || parsed.route.coordinates.length < 2) {
                return null;
            }
            return parsed;
        } catch (e) {
            return null;
        }
    }

    function clearCachedRoute() {
        try {
            const store = getStorage();
            if (store) store.removeItem(CACHED_ROUTE_KEY);
        } catch (e) {}
    }

    function clearRouteState() {
        state.route = null;
        state.routeError = null;
        state.offRouteStatus = null;
        state.offRouteDetector.reset();
        updateRouteLayer();
    }

    /* ---- WakeLock ---- */
    async function requestWakeLock() {
        if (!('wakeLock' in navigator) || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
            return;
        }
        try {
            if (state.wakeLock) return;
            const lock = await navigator.wakeLock.request('screen');
            state.wakeLock = lock;
            lock.addEventListener('release', () => {
                if (state.wakeLock === lock) state.wakeLock = null;
            });
        } catch (e) {}
    }

    function releaseWakeLock() {
        if (state.wakeLock && typeof state.wakeLock.release === 'function') {
            try { state.wakeLock.release(); } catch (e) {}
        }
        state.wakeLock = null;
    }

    document.addEventListener('visibilitychange', () => {
        if (state.navigating && document.visibilityState === 'visible') {
            requestWakeLock();
        }
    });

    /* ---- 羅盤 ---- */
    function handleDeviceOrientation(e) {
        if (!state.navigating) return;
        let heading = null;
        if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
            heading = e.webkitCompassHeading;
        } else if (e.alpha !== null && Number.isFinite(e.alpha)) {
            heading = (360 - e.alpha) % 360;
        }
        if (heading !== null) {
            state.compassHeading = heading;
            state.compassUnavailable = false;
            updateUserMarker();
        }
    }

    function attachCompassListener() {
        if (state.compassListening) return;
        try {
            if ('ondeviceorientationabsolute' in window) {
                window.addEventListener('deviceorientationabsolute', handleDeviceOrientation, true);
            }
            window.addEventListener('deviceorientation', handleDeviceOrientation, true);
            state.compassListening = true;
            state.compassNeedsGesture = false;
        } catch (e) {
            state.compassUnavailable = true;
        }
    }

    function detachCompassListener() {
        if (!state.compassListening) return;
        try {
            window.removeEventListener('deviceorientationabsolute', handleDeviceOrientation, true);
            window.removeEventListener('deviceorientation', handleDeviceOrientation, true);
        } catch (e) {}
        state.compassListening = false;
    }

    function initCompass() {
        if (typeof window.DeviceOrientationEvent === 'undefined') {
            state.compassUnavailable = true;
            state.compassNeedsGesture = false;
            return;
        }
        if (typeof window.DeviceOrientationEvent.requestPermission === 'function') {
            state.compassNeedsGesture = true;
        } else {
            attachCompassListener();
        }
    }

    async function requestCompassPermission() {
        if (typeof window.DeviceOrientationEvent === 'undefined' ||
            typeof window.DeviceOrientationEvent.requestPermission !== 'function') {
            attachCompassListener();
            renderNavUI();
            return;
        }
        try {
            const res = await window.DeviceOrientationEvent.requestPermission();
            if (res === 'granted') {
                attachCompassListener();
                notify('已啟用電子羅盤', 'success');
            } else {
                state.compassUnavailable = true;
                state.compassNeedsGesture = false;
                notify('未授權羅盤，僅顯示藍點定位', 'info');
            }
        } catch (e) {
            state.compassUnavailable = true;
            state.compassNeedsGesture = false;
        }
        renderNavUI();
    }

    /* ---- Geolocation Watch ---- */
    function handlePosition(pos) {
        if (!state.panelOpen || !pos || !pos.coords) return;
        const { latitude, longitude, accuracy, heading, speed } = pos.coords;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;

        const ts = Number.isFinite(pos.timestamp) ? pos.timestamp : Date.now();
        state.gpsError = null;
        state.lastPos = {
            lat: latitude,
            lng: longitude,
            accuracy: Number.isFinite(accuracy) ? accuracy : 0,
            heading: Number.isFinite(heading) ? heading : null,
            speed: Number.isFinite(speed) ? speed : null,
            timestamp: ts
        };

        if (state.navigating) {
            const isFirstFix = state.trackPoints.length === 0;
            const lastTrackPt = isFirstFix ? null : state.trackPoints[state.trackPoints.length - 1];
            const moveDist = lastTrackPt ? haversineDistance(lastTrackPt.lat, lastTrackPt.lng, latitude, longitude) : 0;

            if (isFirstFix ||
                (state.lastPos.accuracy <= NAV_CONSTANTS.RECORD_MAX_ACCURACY_METERS &&
                 moveDist >= NAV_CONSTANTS.RECORD_MIN_DISTANCE_METERS)) {
                state.trackPoints.push({ lat: latitude, lng: longitude, t: ts });
                if (!isFirstFix && Number.isFinite(moveDist)) {
                    state.trackDistance += moveDist;
                }
            }

            const map = getMap();
            if (map && state.followMode) {
                if (isFirstFix && map.getZoom() < 16) {
                    map.setView([latitude, longitude], 17, { animate: true });
                } else {
                    map.panTo([latitude, longitude], { animate: true, duration: 0.45 });
                }
            }

            if (state.route && Array.isArray(state.route.coordinates) && state.route.coordinates.length >= 2) {
                const distToRoute = distanceToRoute({ lat: latitude, lng: longitude }, state.route.coordinates);
                state.offRouteStatus = state.offRouteDetector.update(distToRoute, ts);
            } else {
                state.offRouteStatus = null;
            }
            updateTrackLayer();
        }

        updateUserMarker();
        updateEndpointLayers();
        renderNavUI();
    }

    function handlePositionError(err) {
        if (!state.panelOpen) return;
        const code = err ? err.code : 0;
        if (code === 1) {
            state.gpsError = '定位權限被拒：請在瀏覽器/系統設定中允許此網站使用位置資訊。';
        } else if (code === 2) {
            state.gpsError = '目前無法取得 GPS 訊號（請移至開闊處或手動設定起點）。';
        } else if (code === 3) {
            state.gpsError = 'GPS 定位逾時，正在持續重試…';
        } else {
            state.gpsError = '無法取得目前位置，請確認裝置定位已開啟。';
        }
        renderNavUI();
    }

    function startWatchPosition() {
        if (!navigator.geolocation) {
            state.gpsError = '此瀏覽器不支援 GPS 定位，請手動設定起訖點。';
            return;
        }
        if (state.watchId !== null) return;
        try {
            state.watchId = navigator.geolocation.watchPosition(
                handlePosition,
                handlePositionError,
                { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
            );
        } catch (e) {
            state.gpsError = '啟動定位監聽失敗。';
        }
    }

    function stopWatchPosition() {
        if (state.watchId !== null && navigator.geolocation) {
            try { navigator.geolocation.clearWatch(state.watchId); } catch (e) {}
            state.watchId = null;
        }
    }

    /* ---- Map Interaction Hooks ---- */
    function bindMapListeners() {
        const map = getMap();
        if (!map) return;

        if (!mapDragHandler) {
            mapDragHandler = () => {
                if (state.navigating && state.followMode) {
                    state.followMode = false;
                    renderNavUI();
                }
            };
            map.on('dragstart', mapDragHandler);
        }

        if (!mapClickHandler) {
            mapClickHandler = (e) => {
                if (!state.panelOpen || !state.pickRole || !e || !e.latlng) return;
                if (e.originalEvent) e.originalEvent._navPickConsumed = true;
                const role = state.pickRole;
                exitPickMode({ skipRender: true });
                if (role === 'origin') {
                    setOrigin(e.latlng.lat, e.latlng.lng, `地圖起點 (${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)})`);
                    notify('已設定起點', 'success');
                } else {
                    setTarget(e.latlng.lat, e.latlng.lng, `地圖終點 (${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)})`);
                    notify('已設定終點', 'success');
                }
            };
            map.on('click', mapClickHandler);
        }

        if (!mapContainerListenersBound) {
            const container = map.getContainer();
            if (container) {
                container.addEventListener('touchstart', (e) => {
                    if (!state.panelOpen || e.touches.length !== 1) return;
                    const touch = e.touches[0];
                    longPressStartPt = { x: touch.clientX, y: touch.clientY };
                    clearTimeout(longPressTimer);
                    longPressTimer = setTimeout(() => {
                        if (!state.panelOpen || !longPressStartPt) return;
                        const rect = container.getBoundingClientRect();
                        const latlng = map.containerPointToLatLng([
                            longPressStartPt.x - rect.left,
                            longPressStartPt.y - rect.top
                        ]);
                        if (latlng) {
                            if (state.pickRole === 'origin') {
                                exitPickMode({ skipRender: true });
                                setOrigin(latlng.lat, latlng.lng, `長按起點 (${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)})`);
                                notify('已從長按設定起點', 'success');
                            } else {
                                if (state.pickRole) exitPickMode({ skipRender: true });
                                setTarget(latlng.lat, latlng.lng, `長按終點 (${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)})`);
                                notify('已從長按設定終點', 'success');
                            }
                        }
                        longPressStartPt = null;
                    }, NAV_CONSTANTS.LONG_PRESS_MS);
                }, { passive: true });

                container.addEventListener('touchmove', (e) => {
                    if (!longPressStartPt || !e.touches.length) return;
                    const touch = e.touches[0];
                    if (Math.hypot(touch.clientX - longPressStartPt.x, touch.clientY - longPressStartPt.y) > NAV_CONSTANTS.LONG_PRESS_MOVE_TOLERANCE_PX) {
                        clearTimeout(longPressTimer);
                        longPressStartPt = null;
                    }
                }, { passive: true });

                container.addEventListener('touchend', () => { clearTimeout(longPressTimer); longPressStartPt = null; }, { passive: true });
                container.addEventListener('touchcancel', () => { clearTimeout(longPressTimer); longPressStartPt = null; }, { passive: true });
                mapContainerListenersBound = true;
            }
        }
    }

    /* ---- Public Actions ---- */
    function openNavPanel() {
        if (state.panelOpen) return;
        state.panelOpen = true;
        state.navigating = false;
        state.collapsed = loadCollapsedState();
        state.hikingMode = loadHikingMode();
        state.hikingProvider = loadHikingProvider();
        state.pickRole = null;
        state.returnMode = false;
        state.pendingStopConfirm = false;
        state.pendingCloseAfterStop = false;
        state.rudySuggestionDismissed = false;
        state.switchedToRudyMap = false;
        state.originalBaseLayer = detectCurrentBaseLayerName();

        document.body.classList.add('nav-mode-active');
        const toggleBtn = document.getElementById('btnToggleNav');
        if (toggleBtn) {
            toggleBtn.classList.add('active');
            toggleBtn.setAttribute('aria-pressed', 'true');
        }
        const mobileSheet = document.getElementById('mobileBottomSheet');
        if (mobileSheet) mobileSheet.classList.add('hidden');
        document.body.classList.remove('mobile-sheet-visible');

        ensureNavLayerGroup();
        bindMapListeners();
        startWatchPosition();

        if (!state.route && !state.target) {
            const cached = loadCachedRoute();
            if (cached && cached.target) {
                state.target = cached.target;
                state.originMode = cached.originMode || 'gps';
                state.customOrigin = cached.customOrigin || null;
                state.route = cached.route;
                updateEndpointLayers();
                updateRouteLayer();
                notify('已載入上次規劃路線（離線可沿線跟隨）', 'info');
            }
        }

        renderNavUI();
        renderSavedTracksUI();
    }

    function startActiveNavigation() {
        if (!state.panelOpen) openNavPanel();
        if (state.navigating) return;

        state.navigating = true;
        state.followMode = true;
        state.startedAtMs = Date.now();
        state.trackPoints = [];
        state.trackDistance = 0;
        if (state.lastPos) {
            state.trackPoints.push({ lat: state.lastPos.lat, lng: state.lastPos.lng, t: state.lastPos.timestamp || Date.now() });
        }
        state.offRouteStatus = null;
        state.offRouteDetector.reset();

        initCompass();
        requestWakeLock();

        clearInterval(state.elapsedTimer);
        state.elapsedTimer = setInterval(() => {
            if (state.navigating) {
                const el = document.getElementById('navTrackTimeVal');
                if (el && state.startedAtMs) {
                    el.textContent = formatElapsed(Date.now() - state.startedAtMs);
                }
            }
        }, 1000);

        const map = getMap();
        if (map && state.lastPos) {
            map.setView([state.lastPos.lat, state.lastPos.lng], Math.max(map.getZoom(), 17), { animate: true });
        }

        updateTrackLayer();
        updateEndpointLayers();
        renderNavUI();
        notify('已開始導航（跟隨、軌跡記錄與偏離提醒已啟動）', 'success');
    }

    function finalizeActiveStop(options = {}) {
        const { saveTrack = false, restoreBaseLayer = false, closePanel = false } = options;

        if (saveTrack && state.trackPoints.length >= 2) {
            saveTrackRecord({
                points: state.trackPoints,
                distance: state.trackDistance,
                startedAt: state.startedAtMs,
                endedAt: Date.now(),
                durationMs: state.startedAtMs ? Date.now() - state.startedAtMs : 0
            });
            notify('軌跡已儲存至本機（最多保留最近 5 條）', 'success');
        }

        if (restoreBaseLayer && state.originalBaseLayer) {
            switchBaseLayerSafe(state.originalBaseLayer);
            notify(`已切回底圖：${state.originalBaseLayer}`, 'info');
        }

        detachCompassListener();
        releaseWakeLock();
        clearInterval(state.elapsedTimer);
        state.elapsedTimer = null;

        state.navigating = false;
        state.returnMode = false;
        state.trackPoints = [];
        state.trackDistance = 0;
        state.offRouteStatus = null;
        state.offRouteDetector.reset();
        state.pendingStopConfirm = false;
        state.pendingCloseAfterStop = false;
        updateTrackLayer();

        if (closePanel) {
            exitPickMode({ skipRender: true });
            stopWatchPosition();
            clearTimeout(longPressTimer);
            clearNavMapLayers();
            state.panelOpen = false;
            state.routingInFlight = false;
            state.target = null;
            state.customOrigin = null;
            state.originMode = 'gps';
            state.lastPos = null;
            state.route = null;
            state.routeError = null;
            state.gpsError = null;
            state.originalBaseLayer = null;
            state.switchedToRudyMap = false;

            document.body.classList.remove('nav-mode-active', 'nav-pick-mode', 'nav-panel-collapsed');
            const toggleBtn = document.getElementById('btnToggleNav');
            if (toggleBtn) {
                toggleBtn.classList.remove('active');
                toggleBtn.setAttribute('aria-pressed', 'false');
            }
            const sheet = document.getElementById('navBottomSheet');
            if (sheet) sheet.classList.add('hidden');
            window.syncMapControlsVisibility?.();
        } else {
            renderNavUI();
        }
        renderSavedTracksUI();
    }

    function requestStopOrClose(closePanel) {
        if (!state.panelOpen) return;
        const hasTrack = state.navigating && state.trackPoints.length >= 2;
        const canRestoreBase = closePanel && state.switchedToRudyMap && state.originalBaseLayer && state.originalBaseLayer !== NAV_CONSTANTS.RUDYMAP_LAYER_NAME;
        if (hasTrack || canRestoreBase) {
            state.pendingStopConfirm = true;
            state.pendingCloseAfterStop = Boolean(closePanel);
            state.collapsed = false;
            renderNavUI();
        } else {
            finalizeActiveStop({ saveTrack: false, restoreBaseLayer: false, closePanel: Boolean(closePanel) });
        }
    }

    function toggleNavigation() {
        if (state.panelOpen) {
            requestStopOrClose(true);
        } else {
            openNavPanel();
        }
    }

    function toggleCollapsed(forceVal) {
        state.collapsed = typeof forceVal === 'boolean' ? forceVal : !state.collapsed;
        saveCollapsedState(state.collapsed);
        renderNavUI();
    }

    function setOrigin(lat, lng, label) {
        const y = Number(lat);
        const x = Number(lng);
        if (!Number.isFinite(y) || !Number.isFinite(x)) return;
        if (!state.panelOpen) openNavPanel();
        state.originMode = 'custom';
        state.customOrigin = {
            lat: y,
            lng: x,
            label: label || `起點 (${y.toFixed(5)}, ${x.toFixed(5)})`
        };
        clearRouteState();
        updateEndpointLayers();
        renderNavUI();
    }

    function useCurrentGpsAsOrigin() {
        state.originMode = 'gps';
        state.customOrigin = null;
        clearRouteState();
        updateEndpointLayers();
        renderNavUI();
        notify('已切換起點為目前位置 (GPS)', 'info');
    }

    function setTarget(lat, lng, label) {
        const y = Number(lat);
        const x = Number(lng);
        if (!Number.isFinite(y) || !Number.isFinite(x)) return;
        if (!state.panelOpen) openNavPanel();
        state.target = {
            lat: y,
            lng: x,
            label: label || `終點 (${y.toFixed(5)}, ${x.toFixed(5)})`
        };
        state.returnMode = false;
        clearRouteState();
        updateEndpointLayers();
        renderNavUI();
    }

    function clearTarget() {
        state.target = null;
        state.returnMode = false;
        clearCachedRoute();
        clearRouteState();
        updateEndpointLayers();
        renderNavUI();
    }

    function swapEndpoints() {
        const res = swapRouteEndpoints(
            { mode: state.originMode, point: state.customOrigin },
            state.target,
            state.lastPos
        );
        if (!res.ok) {
            notify(res.error, 'info');
            return false;
        }
        state.originMode = res.origin.mode;
        state.customOrigin = res.origin.point;
        state.target = res.target;
        state.returnMode = false;
        clearRouteState();
        updateEndpointLayers();
        renderNavUI();
        notify('已互換起點與終點', 'success');
        return true;
    }

    function toggleHikingMode(forceVal) {
        state.hikingMode = typeof forceVal === 'boolean' ? forceVal : !state.hikingMode;
        saveHikingMode(state.hikingMode);
        clearRouteState();
        renderNavUI();
        notify(state.hikingMode ? '已開啟登山模式（偏好步道/小徑）' : '已切換為一般步行模式（OSRM）', 'info');
    }

    function enterPickMode(role) {
        if (!role) return;
        const sidebar = document.getElementById('mapSidebar');
        if (!state.pickSnapshot) {
            state.pickSnapshot = {
                sidebarWasCollapsed: sidebar ? sidebar.classList.contains('collapsed') : false,
                bodyHadDesktopCollapsed: document.body.classList.contains('desktop-sidebar-collapsed'),
                bodyHadMobileCollapsed: document.body.classList.contains('mobile-sidebar-collapsed'),
                bodyHadMobileDrawerOpen: document.body.classList.contains('mobile-drawer-open')
            };
        }
        state.pickRole = role;
        document.body.classList.add('nav-pick-mode');

        // 暫時收合會遮擋地圖的左側面板（不修改 state.collapsed 亦不覆寫 localStorage）
        if (window.innerWidth >= 960) {
            if (sidebar && !sidebar.classList.contains('collapsed')) {
                sidebar.classList.add('collapsed');
            }
            document.body.classList.add('desktop-sidebar-collapsed');
        }
        document.body.classList.remove('mobile-drawer-open');

        renderNavUI();
    }

    function exitPickMode(options = {}) {
        const { skipRender = false } = options;
        state.pickRole = null;
        document.body.classList.remove('nav-pick-mode');

        if (state.pickSnapshot) {
            const snap = state.pickSnapshot;
            state.pickSnapshot = null;
            const sidebar = document.getElementById('mapSidebar');
            if (sidebar) {
                sidebar.classList.toggle('collapsed', Boolean(snap.sidebarWasCollapsed));
            }
            document.body.classList.toggle('desktop-sidebar-collapsed', Boolean(snap.bodyHadDesktopCollapsed));
            document.body.classList.toggle('mobile-sidebar-collapsed', Boolean(snap.bodyHadMobileCollapsed));
            document.body.classList.toggle('mobile-drawer-open', Boolean(snap.bodyHadMobileDrawerOpen));
        }
        window.syncMapControlsVisibility?.();

        if (!skipRender) renderNavUI();
    }

    function cancelPickMode() {
        if (!state.pickRole) return;
        exitPickMode();
        notify('已取消地圖點選', 'info');
    }

    function togglePickRole(role) {
        if (state.pickRole === role) {
            cancelPickMode();
            return;
        }
        enterPickMode(role);
        if (role === 'origin') notify('請點選地圖設定起點', 'info');
        else if (role === 'target') notify('請點選地圖設定終點', 'info');
    }

    function toggleFollowMode() {
        state.followMode = !state.followMode;
        const map = getMap();
        if (state.followMode && state.lastPos && map) {
            map.panTo([state.lastPos.lat, state.lastPos.lng], { animate: true });
        }
        renderNavUI();
    }

    function returnAlongTrack() {
        if (!state.trackPoints.length) {
            notify('尚未記錄到起點，請先開始導航並取得 GPS 定位', 'info');
            return;
        }
        const startPt = state.trackPoints[0];
        state.target = {
            lat: startPt.lat,
            lng: startPt.lng,
            label: '起點（沿軌跡折返）'
        };
        state.returnMode = true;
        clearRouteState();
        updateTrackLayer();
        updateEndpointLayers();
        renderNavUI();
        notify('已設定起點為折返目標，藍色線為原軌跡', 'success');
    }

    async function planRoute(options = {}) {
        if (!state.target) {
            notify('請先設定終點', 'info');
            return { ok: false, error: '尚未設定終點' };
        }
        if (state.routingInFlight) return { ok: false, error: '規劃中' };

        let origin = null;
        if (options.origin) {
            origin = normalizeLatLngPoint(options.origin);
        } else if (state.originMode === 'custom' && state.customOrigin) {
            origin = { lat: state.customOrigin.lat, lng: state.customOrigin.lng };
        } else {
            // 起點為目前 GPS 位置時，嚴格檢查精度（> 100m 不靜默規劃）
            const accCheck = checkOriginGpsAccuracy('gps', state.lastPos);
            if (!accCheck.ok) {
                state.routeError = accCheck.message;
                notify(accCheck.message, 'error');
                renderNavUI();
                return { ok: false, error: accCheck.message, reason: accCheck.reason };
            }
            origin = { lat: state.lastPos.lat, lng: state.lastPos.lng };
        }

        if (!origin) {
            state.routeError = '無法取得起點位置，請先手動設定起點或等待 GPS 訊號。';
            renderNavUI();
            return { ok: false, error: state.routeError };
        }

        if (!options.fetchImpl && typeof navigator !== 'undefined' && navigator.onLine === false) {
            state.routeError = '目前處於離線模式，無法線上重新規劃步道；仍可使用 GPS 定位、直線方位引導或沿先前已規劃路線跟隨。';
            notify(state.routeError, 'info');
            renderNavUI();
            return { ok: false, offline: true, error: state.routeError };
        }

        state.routingInFlight = true;
        state.routeError = null;
        renderNavUI();

        const useHiking = typeof options.hikingMode === 'boolean' ? options.hikingMode : state.hikingMode;
        const res = await requestFootRoute(origin, state.target, {
            ...options,
            hikingMode: useHiking,
            provider: options.provider || (useHiking ? state.hikingProvider : 'osrm')
        });
        state.routingInFlight = false;

        if (res.ok) {
            state.route = res;
            state.routeError = null;
            state.offRouteDetector.reset();
            state.offRouteStatus = null;
            saveCachedRoute({
                origin,
                originMode: state.originMode,
                customOrigin: state.customOrigin,
                target: state.target,
                hikingMode: useHiking,
                route: res
            });
            updateRouteLayer();
            const map = getMap();
            if (map && routeLine) {
                try {
                    const bounds = routeLine.getBounds();
                    if (origin) bounds.extend([origin.lat, origin.lng]);
                    if (state.target) bounds.extend([state.target.lat, state.target.lng]);
                    map.fitBounds(bounds.pad(0.18));
                    state.followMode = false;
                } catch (e) {}
            }
            const label = res.provider === 'brouter' ? '登山步道' : (res.provider === 'openrouteservice' ? 'ORS 登山' : '一般步行');
            notify(`已規劃${label}路線（${formatDistance(res.distance)}）`, 'success');
        } else {
            state.routeError = res.error || '路線規劃失敗，已保留直線導航。';
            notify(state.routeError, 'error');
        }
        renderNavUI();
        return res;
    }

    function switchToRudyMap() {
        switchBaseLayerSafe(NAV_CONSTANTS.RUDYMAP_LAYER_NAME);
        state.switchedToRudyMap = true;
        state.rudySuggestionDismissed = true;
        renderNavUI();
        notify('已切換至魯地圖底圖（結束導航時可切回）', 'success');
    }

    function showSavedTrackOnMap(trackId) {
        const tracks = loadSavedTracks();
        const found = tracks.find(t => t.id === trackId);
        if (!found || !Array.isArray(found.points) || found.points.length < 2) return;
        const group = ensureNavLayerGroup();
        const map = getMap();
        if (!group || !map) return;

        if (savedTrackLine) group.removeLayer(savedTrackLine);
        const pts = found.points.map(p => [p.lat, p.lng]);
        savedTrackLine = L.polyline(pts, {
            color: '#a855f7',
            weight: 4,
            opacity: 0.85,
            dashArray: '6, 4',
            interactive: false
        }).addTo(group);
        try {
            map.fitBounds(savedTrackLine.getBounds().pad(0.2));
            state.followMode = false;
        } catch (e) {}
        renderNavUI();
        notify(`已顯示歷史軌跡：${found.name}`, 'info');
    }

    /* ---- UI Rendering ---- */
    function renderSavedTracksUI() {
        const listEl = document.getElementById('navSavedTracksList');
        const badgeEl = document.getElementById('navSavedTracksCount');
        const tracks = loadSavedTracks();
        if (badgeEl) badgeEl.textContent = `${tracks.length} 條`;
        if (!listEl) return;
        if (!tracks.length) {
            listEl.innerHTML = '<div class="nav-empty-note">尚無已儲存軌跡</div>';
            return;
        }
        listEl.innerHTML = tracks.map(t => `
            <div class="nav-saved-track-row">
                <button type="button" class="nav-saved-track-main js-nav-show-track" data-track-id="${t.id}">
                    <span class="nav-saved-track-name">${t.name}</span>
                    <span class="nav-saved-track-meta">${formatDistance(t.distance)} · ${formatElapsed(t.durationMs)}</span>
                </button>
                <button type="button" class="btn-ghost-pill js-nav-del-track" data-track-id="${t.id}" title="刪除軌跡">✕</button>
            </div>
        `).join('');
    }

    function renderNavUI() {
        const sheet = document.getElementById('navBottomSheet');
        if (!sheet) return;
        if (!state.panelOpen) {
            sheet.classList.add('hidden');
            document.body.classList.remove('nav-panel-collapsed');
            window.syncMapControlsVisibility?.();
            return;
        }
        sheet.classList.remove('hidden');
        const isPicking = Boolean(state.pickRole);
        sheet.classList.toggle('nav-picking-minimized', isPicking);
        sheet.classList.toggle('nav-collapsed', !isPicking && state.collapsed);
        document.body.classList.toggle('nav-panel-collapsed', Boolean(!isPicking && state.collapsed));

        const pickBar = document.getElementById('navPickBar');
        const pickBarText = document.getElementById('navPickBarText');
        if (pickBar) pickBar.classList.toggle('hidden', !isPicking);
        if (pickBarText && isPicking) {
            pickBarText.textContent = state.pickRole === 'origin' ? '📍 點地圖設定起點' : '📍 點地圖設定終點';
        }

        const chevron = document.getElementById('btnNavToggleChevron');
        if (chevron) chevron.textContent = state.collapsed ? '▲' : '▼';

        // GPS 狀態膠囊
        const statusEl = document.getElementById('navGpsStatus');
        if (statusEl) {
            if (state.gpsError) {
                statusEl.textContent = '定位異常';
                statusEl.className = 'nav-status-pill is-danger';
            } else if (!state.lastPos) {
                statusEl.textContent = '定位中…';
                statusEl.className = 'nav-status-pill is-wait';
            } else if (state.lastPos.accuracy > NAV_CONSTANTS.POOR_ACCURACY_METERS) {
                statusEl.textContent = `訊號弱 ±${Math.round(state.lastPos.accuracy)}m`;
                statusEl.className = 'nav-status-pill is-warn';
            } else {
                statusEl.textContent = `GPS ±${Math.round(state.lastPos.accuracy)}m`;
                statusEl.className = 'nav-status-pill is-ok';
            }
        }

        // 計算直線距離 / 方位角 / 步行時間（導航中優先用 GPS，預覽時用起點）
        const refStart = state.navigating ? (state.lastPos || getEffectiveOrigin()) : getEffectiveOrigin();
        let distStr = '—';
        let brgStr = '—';
        let etaStr = '—';
        if (state.target && refStart) {
            const dist = haversineDistance(refStart.lat, refStart.lng, state.target.lat, state.target.lng);
            const brg = calculateBearing(refStart.lat, refStart.lng, state.target.lat, state.target.lng);
            distStr = formatDistance(dist);
            brgStr = `${Math.round(brg)}° ${bearingToCardinal(brg)}`;
            etaStr = formatDuration(estimateWalkingTime(dist));
        } else if (state.target) {
            distStr = '等待定位';
        }

        // 收合時的一行摘要
        const summaryEl = document.getElementById('navCompactSummary');
        if (summaryEl) {
            if (!state.target) {
                summaryEl.textContent = '尚未設定終點';
            } else {
                const routePart = state.route ? ` · 路線 ${formatDistance(state.route.distance)}` : '';
                const climbPart = state.route && Number.isFinite(state.route.ascent) ? ` (+${Math.round(state.route.ascent)}m)` : '';
                summaryEl.textContent = `直線 ${distStr} · ${brgStr}${routePart}${climbPart}`;
            }
        }

        // Banners
        const banners = [];
        if (state.gpsError) {
            banners.push(`<div class="nav-banner nav-banner-danger">⚠️ ${state.gpsError}</div>`);
        } else if (state.lastPos && state.lastPos.accuracy > NAV_CONSTANTS.POOR_ACCURACY_METERS) {
            banners.push(`<div class="nav-banner nav-banner-warn">⚠️ GPS 訊號較弱（誤差 ±${Math.round(state.lastPos.accuracy)} 公尺），山區樹蔭下定位可能漂移。</div>`);
        }

        const currentBase = detectCurrentBaseLayerName();
        if (!state.rudySuggestionDismissed && currentBase && currentBase !== NAV_CONSTANTS.RUDYMAP_LAYER_NAME) {
            banners.push(`
                <div class="nav-banner nav-banner-info">
                    <span>建議切換「魯地圖」以查看紅色虛線步道與等高線</span>
                    <div class="nav-banner-actions">
                        <button type="button" class="btn-lime btn-sm-pill js-nav-switch-rudy">切換魯地圖</button>
                        <button type="button" class="btn-ghost-pill js-nav-dismiss-rudy">略過</button>
                    </div>
                </div>
            `);
        }

        if (state.navigating && state.offRouteStatus && state.offRouteStatus.triggered && state.route) {
            banners.push(`
                <div class="nav-banner nav-banner-warn">
                    <span>⚠️ 已偏離路線 ${Math.round(state.offRouteStatus.distanceMeters)} 公尺（持續超過 10 秒）</span>
                    <button type="button" class="btn-lime btn-sm-pill js-nav-replan" ${state.routingInFlight ? 'disabled' : ''}>🔄 重新規劃</button>
                </div>
            `);
        }

        if (state.routeError) {
            banners.push(`<div class="nav-banner nav-banner-danger">⚠️ ${state.routeError}</div>`);
        }

        const bannerEl = document.getElementById('navBanners');
        if (bannerEl) bannerEl.innerHTML = banners.join('');

        // 起訖點卡片
        const originLabelEl = document.getElementById('navOriginLabel');
        if (originLabelEl) {
            originLabelEl.textContent = state.originMode === 'custom' && state.customOrigin
                ? state.customOrigin.label
                : (state.lastPos ? `目前位置 (GPS ±${Math.round(state.lastPos.accuracy)}m)` : '目前位置 (等待 GPS 定位)');
        }
        const targetLabelEl = document.getElementById('navTargetLabel');
        if (targetLabelEl) {
            targetLabelEl.textContent = state.target ? state.target.label : '尚未設定終點（點地圖、長按、搜尋或收藏）';
        }
        document.getElementById('btnNavClearTarget')?.classList.toggle('hidden', !state.target);
        document.getElementById('btnNavOriginGps')?.classList.toggle('is-on', state.originMode === 'gps');
        document.getElementById('btnNavPickOrigin')?.classList.toggle('is-on', state.pickRole === 'origin');
        document.getElementById('btnNavPickTarget')?.classList.toggle('is-on', state.pickRole === 'target');

        // 登山模式開關
        const hikingBtn = document.getElementById('btnNavHikingToggle');
        const engineTag = document.getElementById('navEngineTag');
        if (hikingBtn) {
            hikingBtn.classList.toggle('is-on', state.hikingMode);
            hikingBtn.setAttribute('aria-pressed', state.hikingMode ? 'true' : 'false');
            hikingBtn.textContent = state.hikingMode ? '⛰️ 登山模式：開' : '🚶 登山模式：關';
        }
        if (engineTag) {
            if (state.hikingMode) {
                engineTag.textContent = state.hikingProvider === 'openrouteservice' ? 'ORS 登山' : 'BRouter 步道';
            } else {
                engineTag.textContent = 'OSRM 一般步行';
            }
        }

        // 主數據（未設定終點時隱藏三格）
        const metricsGrid = document.getElementById('navMetricsGrid');
        if (metricsGrid) metricsGrid.classList.toggle('hidden', !state.target);
        const distEl = document.getElementById('navDistanceVal');
        const bearEl = document.getElementById('navBearingVal');
        const etaEl = document.getElementById('navEtaVal');
        if (distEl) distEl.textContent = distStr;
        if (bearEl) bearEl.textContent = brgStr;
        if (etaEl) etaEl.textContent = etaStr;

        // 路線資訊 + 爬升 + 未規劃連接段提示
        const routeRow = document.getElementById('navRouteRow');
        const gapNoticesEl = document.getElementById('navGapNotices');
        if (routeRow) {
            if (state.route) {
                routeRow.classList.remove('hidden');
                routeRow.classList.toggle('is-osrm', state.route.provider === 'osrm');
                const badgeEl = document.getElementById('navRouteBadge');
                if (badgeEl) {
                    badgeEl.textContent = state.route.provider === 'brouter'
                        ? '⛰️ BRouter 登山步道'
                        : (state.route.provider === 'openrouteservice' ? '⛰️ ORS 登山步道' : '🚶 OSRM 一般步行');
                }
                const rd = document.getElementById('navRouteDistVal');
                const rt = document.getElementById('navRouteTimeVal');
                const rc = document.getElementById('navRouteClimbVal');
                if (rd) rd.textContent = formatDistance(state.route.distance);
                if (rt) rt.textContent = formatDuration(state.route.duration);
                if (rc) {
                    if (Number.isFinite(state.route.ascent)) {
                        rc.textContent = ` · 爬升 +${Math.round(state.route.ascent)}m`;
                        rc.classList.remove('hidden');
                    } else {
                        rc.classList.add('hidden');
                    }
                }
                if (gapNoticesEl) {
                    const g = state.route.gaps || {};
                    const notes = [];
                    if (g.hasStartGap) notes.push(`⚠️ 起點前約 ${Math.round(g.startGapMeters)} 公尺無規劃路線，需自行判斷`);
                    if (g.hasEndGap) notes.push(`⚠️ 最後約 ${Math.round(g.endGapMeters)} 公尺無規劃路線，需自行判斷`);
                    if (notes.length) {
                        gapNoticesEl.innerHTML = notes.map(n => `<div class="nav-gap-pill">${n}</div>`).join('');
                        gapNoticesEl.classList.remove('hidden');
                    } else {
                        gapNoticesEl.innerHTML = '';
                        gapNoticesEl.classList.add('hidden');
                    }
                }
            } else {
                routeRow.classList.add('hidden');
                if (gapNoticesEl) { gapNoticesEl.innerHTML = ''; gapNoticesEl.classList.add('hidden'); }
            }
        }

        // 主要按鈕：規劃路線 / 開始或停止導航
        const planBtn = document.getElementById('btnNavPlanRoute');
        if (planBtn) {
            planBtn.disabled = !state.target || state.routingInFlight;
            planBtn.textContent = state.routingInFlight ? '規劃中…' : (state.route ? '🔄 重新規劃' : '🥾 規劃路線');
        }
        const startStopBtn = document.getElementById('btnNavStartStop');
        if (startStopBtn) {
            startStopBtn.classList.toggle('is-navigating', state.navigating);
            startStopBtn.textContent = state.navigating ? '⏹ 停止導航' : '▶ 開始導航';
        }

        // 導航中工具與軌跡列
        const activeTools = document.getElementById('navActiveTools');
        if (activeTools) activeTools.classList.toggle('hidden', !state.navigating);

        const followBtn = document.getElementById('btnNavFollow');
        if (followBtn) {
            followBtn.classList.toggle('is-on', state.followMode);
            followBtn.textContent = state.followMode ? '🎯 跟隨中' : '🎯 恢復跟隨';
        }
        const returnBtn = document.getElementById('btnNavReturnTrack');
        if (returnBtn) {
            returnBtn.disabled = state.trackPoints.length === 0;
            returnBtn.classList.toggle('is-on', state.returnMode);
        }
        const compassBtn = document.getElementById('btnNavCompass');
        if (compassBtn) compassBtn.classList.toggle('hidden', !state.compassNeedsGesture);

        const trackDistEl = document.getElementById('navTrackDistVal');
        const trackTimeEl = document.getElementById('navTrackTimeVal');
        if (trackDistEl) trackDistEl.textContent = formatDistance(state.trackDistance);
        if (trackTimeEl) {
            trackTimeEl.textContent = state.navigating && state.startedAtMs ? formatElapsed(Date.now() - state.startedAtMs) : '00:00';
        }

        // 引擎設定表單同步
        const providerSel = document.getElementById('navHikingProviderSelect');
        if (providerSel && providerSel.value !== state.hikingProvider) {
            providerSel.value = state.hikingProvider;
        }
        const orsKeyRow = document.getElementById('navOrsKeyRow');
        if (orsKeyRow) orsKeyRow.classList.toggle('hidden', state.hikingProvider !== 'openrouteservice');

        // 停止確認面板
        const stopConfirmEl = document.getElementById('navStopConfirm');
        if (stopConfirmEl) {
            stopConfirmEl.classList.toggle('hidden', !state.pendingStopConfirm);
            const restoreWrap = document.getElementById('navRestoreBaseWrap');
            const restoreLabel = document.getElementById('navRestoreBaseLabel');
            const canRestore = state.pendingCloseAfterStop && state.switchedToRudyMap && state.originalBaseLayer && state.originalBaseLayer !== NAV_CONSTANTS.RUDYMAP_LAYER_NAME;
            if (restoreWrap) restoreWrap.classList.toggle('hidden', !canRestore);
            if (restoreLabel && canRestore) restoreLabel.textContent = `切回原底圖「${state.originalBaseLayer}」`;
        }

        window.syncMapControlsVisibility?.();
    }

    function bindHeaderCollapseGestures() {
        const header = document.getElementById('navSheetHeader');
        if (!header) return;

        let dragStartY = null;
        let dragMoved = false;

        header.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1 || e.target.closest('#btnNavClose')) return;
            dragStartY = e.touches[0].clientY;
            dragMoved = false;
        }, { passive: true });

        header.addEventListener('touchmove', (e) => {
            if (dragStartY === null || !e.touches.length) return;
            const dy = e.touches[0].clientY - dragStartY;
            if (Math.abs(dy) >= NAV_CONSTANTS.DRAG_COLLAPSE_THRESHOLD_PX) {
                dragMoved = true;
                toggleCollapsed(dy > 0);
                dragStartY = null;
            }
        }, { passive: true });

        header.addEventListener('touchend', () => { dragStartY = null; }, { passive: true });

        header.addEventListener('click', (e) => {
            if (dragMoved) { dragMoved = false; return; }
            if (e.target.closest('#btnNavClose')) return;
            toggleCollapsed();
        });
    }

    function bindUiEvents() {
        document.getElementById('btnToggleNav')?.addEventListener('click', toggleNavigation);
        document.getElementById('btnNavClose')?.addEventListener('click', () => requestStopOrClose(true));
        bindHeaderCollapseGestures();

        document.getElementById('btnNavPickOrigin')?.addEventListener('click', () => togglePickRole('origin'));
        document.getElementById('btnNavOriginGps')?.addEventListener('click', useCurrentGpsAsOrigin);
        document.getElementById('btnNavPickTarget')?.addEventListener('click', () => togglePickRole('target'));
        document.getElementById('btnNavClearTarget')?.addEventListener('click', clearTarget);
        document.getElementById('btnNavSwap')?.addEventListener('click', swapEndpoints);
        document.getElementById('btnNavHikingToggle')?.addEventListener('click', () => toggleHikingMode());
        document.getElementById('btnNavPlanRoute')?.addEventListener('click', () => planRoute());
        document.getElementById('btnNavStartStop')?.addEventListener('click', () => {
            if (state.navigating) requestStopOrClose(false);
            else startActiveNavigation();
        });

        document.getElementById('btnNavFollow')?.addEventListener('click', toggleFollowMode);
        document.getElementById('btnNavReturnTrack')?.addEventListener('click', returnAlongTrack);
        document.getElementById('btnNavCompass')?.addEventListener('click', requestCompassPermission);

        const providerSel = document.getElementById('navHikingProviderSelect');
        providerSel?.addEventListener('change', () => {
            state.hikingProvider = providerSel.value === 'openrouteservice' ? 'openrouteservice' : 'brouter';
            saveHikingProvider(state.hikingProvider);
            clearRouteState();
            renderNavUI();
        });
        document.getElementById('btnSaveNavOrsKey')?.addEventListener('click', () => {
            const inp = document.getElementById('navOrsKeyInput');
            if (inp) {
                saveOrsApiKey(inp.value);
                notify(inp.value.trim() ? '已儲存 OpenRouteService Key 至本機' : '已清除 OpenRouteService Key', 'success');
            }
        });

        document.getElementById('btnNavStopSave')?.addEventListener('click', () => {
            const restore = Boolean(document.getElementById('chkNavRestoreBase')?.checked);
            finalizeActiveStop({ saveTrack: true, restoreBaseLayer: restore, closePanel: state.pendingCloseAfterStop });
        });
        document.getElementById('btnNavStopClear')?.addEventListener('click', () => {
            const restore = Boolean(document.getElementById('chkNavRestoreBase')?.checked);
            finalizeActiveStop({ saveTrack: false, restoreBaseLayer: restore, closePanel: state.pendingCloseAfterStop });
        });
        document.getElementById('btnNavStopCancel')?.addEventListener('click', () => {
            state.pendingStopConfirm = false;
            state.pendingCloseAfterStop = false;
            renderNavUI();
        });

        document.getElementById('navBottomSheet')?.addEventListener('click', (e) => {
            if (e.target.closest('.js-nav-switch-rudy')) {
                switchToRudyMap();
            } else if (e.target.closest('.js-nav-dismiss-rudy')) {
                state.rudySuggestionDismissed = true;
                renderNavUI();
            } else if (e.target.closest('.js-nav-replan')) {
                planRoute();
            } else if (e.target.closest('.js-nav-show-track')) {
                const btn = e.target.closest('.js-nav-show-track');
                showSavedTrackOnMap(btn.getAttribute('data-track-id'));
            } else if (e.target.closest('.js-nav-del-track')) {
                const btn = e.target.closest('.js-nav-del-track');
                deleteSavedTrack(btn.getAttribute('data-track-id'));
                renderSavedTracksUI();
            }
        });

        document.getElementById('btnNavCancelPick')?.addEventListener('click', cancelPickMode);

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && state.panelOpen && state.pickRole) {
                e.preventDefault();
                cancelPickMode();
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindUiEvents);
    } else {
        bindUiEvents();
    }

    window.NoPowerNav = {
        isActive: () => state.panelOpen,
        isNavigating: () => state.navigating,
        toggleNavigation,
        startNavigation: openNavPanel,
        startActiveNavigation,
        stopNavigation: (opts) => finalizeActiveStop({ ...(opts || {}), closePanel: true }),
        stopActiveNavigation: (opts) => finalizeActiveStop({ ...(opts || {}), closePanel: false }),
        requestStopNavigation: () => requestStopOrClose(true),
        toggleCollapsed,
        togglePickRole,
        cancelPickMode,
        setOrigin,
        useCurrentGpsAsOrigin,
        setTarget,
        clearTarget,
        swapEndpoints,
        toggleHikingMode,
        planRoute,
        returnAlongTrack,
        switchToRudyMap,
        toggleFollowMode,
        getSavedTracks: () => loadSavedTracks(),
        getState: () => ({
            active: state.panelOpen,
            panelOpen: state.panelOpen,
            navigating: state.navigating,
            collapsed: state.collapsed,
            hikingMode: state.hikingMode,
            hikingProvider: state.hikingProvider,
            followMode: state.followMode,
            pickRole: state.pickRole,
            returnMode: state.returnMode,
            lastPos: state.lastPos,
            originMode: state.originMode,
            customOrigin: state.customOrigin,
            target: state.target,
            trackCount: state.trackPoints.length,
            trackDistance: state.trackDistance,
            route: state.route ? {
                provider: state.route.provider,
                profile: state.route.profile,
                distance: state.route.distance,
                duration: state.route.duration,
                ascent: state.route.ascent,
                pointCount: state.route.coordinates.length,
                trailSegments: state.route.trailSegments,
                totalSegments: state.route.totalSegments,
                gaps: state.route.gaps
            } : null,
            offRoute: state.offRouteStatus,
            gpsError: state.gpsError,
            routeError: state.routeError,
            originalBaseLayer: state.originalBaseLayer,
            switchedToRudyMap: state.switchedToRudyMap
        }),
        _feedPositionForTest: handlePosition
    };
})();

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        NAV_STORAGE_KEYS,
        NAV_CONSTANTS,
        haversineDistance,
        calculateBearing,
        bearingToCardinal,
        estimateWalkingTime,
        formatDistance,
        formatDuration,
        formatElapsed,
        calculateTrackDistance,
        pointToSegmentDistance,
        distanceToRoute,
        OffRouteDetector,
        loadCollapsedState,
        saveCollapsedState,
        loadHikingMode,
        saveHikingMode,
        loadHikingProvider,
        saveHikingProvider,
        swapRouteEndpoints,
        checkOriginGpsAccuracy,
        computeRouteGaps,
        ROUTE_PROVIDERS,
        buildOsrmFootUrl,
        parseOsrmRouteResponse,
        buildBrouterHikingUrl,
        parseBrouterRouteResponse,
        requestFootRoute,
        loadSavedTracks,
        saveTrackRecord,
        deleteSavedTrack
    };
}
