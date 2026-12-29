/**
 * navigation.js - NoPower 現場步行導航與步道路線規劃模組 (Phase 1 + Phase 2)
 *
 * 設計原則：
 * - 預設關閉 (Feature Flag: isActive === false)；未開啟時不啟動定位監聽、不攔截地圖點擊、不影響既有行為。
 * - 純函數與路由解析邏輯皆透過 module.exports 匯出供 Node 單元測試。
 * - 僅在使用者主動點擊「規劃路線」/「重新規劃」時呼叫 OSRM API，絕不自動輪詢。
 * - 預留 ROUTE_PROVIDERS 架構，未來可切換 OpenRouteService（金鑰僅從 localStorage 讀取，絕不寫死）。
 */

const NAV_STORAGE_KEYS = {
    TRACKS: 'nopower_nav_tracks_v1',
    ROUTE_PROVIDER: 'nopower_route_provider',
    ORS_API_KEY: 'nopower_ors_api_key'
};

const NAV_CONSTANTS = {
    DEFAULT_WALKING_SPEED_MPS: 4000 / 3600, // 約 4.0 km/h
    COURSE_SPEED_THRESHOLD_MPS: 1.0,        // 移動速度 > 1 m/s 使用 GPS course
    POOR_ACCURACY_METERS: 50,               // 精確度 > 50m 顯示訊號差提示
    RECORD_MAX_ACCURACY_METERS: 80,         // 軌跡記錄排除極度漂移點
    RECORD_MIN_DISTANCE_METERS: 3,          // 軌跡記錄最小移動距離
    OFF_ROUTE_THRESHOLD_METERS: 40,         // 偏離路線門檻 > 40m
    OFF_ROUTE_SUSTAIN_MS: 10000,            // 持續 10 秒才觸發偏離警告
    MAX_SAVED_TRACKS: 5,                    // 最多保留最近 5 條軌跡
    ROUTE_TIMEOUT_MS: 12000,
    RUDYMAP_LAYER_NAME: '魯地圖',
    LONG_PRESS_MS: 600,
    LONG_PRESS_MOVE_TOLERANCE_PX: 10
};

/* ============================================================================
 * A. 純數學與格式化函數 (Pure Functions, Exported for Unit Tests)
 * ========================================================================== */

function toRadians(deg) {
    return (Number(deg) * Math.PI) / 180;
}

function toDegrees(rad) {
    return (Number(rad) * 180) / Math.PI;
}

/**
 * Haversine 大圓距離 (公尺)
 */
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

/**
 * 初始方位角 (0..360 度, 0=正北, 90=正東)
 */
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

/**
 * 計算軌跡點陣列的累計距離 (公尺)
 */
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

/**
 * 點 p 到線段 a-b 的最短距離 (公尺)，使用局部切平面投影 (cos(lat) 縮放)
 */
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

    // 投影參數 t 限制在 [0, 1]（p 在原點 (0,0)）
    let t = (-(p1.x * dx + p1.y * dy)) / segLenSq;
    t = Math.max(0, Math.min(1, t));

    const closestX = p1.x + t * dx;
    const closestY = p1.y + t * dy;
    return Math.hypot(closestX, closestY);
}

/**
 * 點到折線（路線）的最短距離 (公尺)
 */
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

/**
 * 偏離路線偵測器：離路線 > thresholdMeters 持續 >= sustainMs 才觸發警告
 */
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

/* ============================================================================
 * B. 步道路線規劃 Provider 抽象 (OSRM 預設 + 預留 OpenRouteService)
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
    // GeoJSON 為 [lng, lat]，Leaflet 需要 [lat, lng]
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
        distance: dist,
        duration: dur,
        coordinates: latLngs
    };
}

function getOrsApiKey(storageOverride) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return '';
    try {
        return (store.getItem(NAV_STORAGE_KEYS.ORS_API_KEY) || '').trim();
    } catch (e) {
        return '';
    }
}

const ROUTE_PROVIDERS = {
    osrm: {
        name: 'OSRM (OpenStreetMap 步行)',
        buildRequest(origin, dest) {
            return {
                url: buildOsrmFootUrl(origin, dest),
                init: { method: 'GET' }
            };
        },
        parseResponse: parseOsrmRouteResponse
    },
    openrouteservice: {
        name: 'OpenRouteService (預留)',
        buildRequest(origin, dest, options = {}) {
            const apiKey = getOrsApiKey(options.storage);
            if (!apiKey) {
                return { error: '尚未設定 OpenRouteService API Key' };
            }
            return {
                url: 'https://api.openrouteservice.org/v2/directions/foot-walking/geojson',
                init: {
                    method: 'POST',
                    headers: {
                        'Authorization': apiKey,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        coordinates: [[origin.lng, origin.lat], [dest.lng, dest.lat]]
                    })
                }
            };
        },
        parseResponse(json) {
            if (!json || !Array.isArray(json.features) || !json.features.length) {
                return { ok: false, error: 'OpenRouteService 查無路線，已保留直線導航。' };
            }
            const feat = json.features[0];
            const coords = feat && feat.geometry && Array.isArray(feat.geometry.coordinates)
                ? feat.geometry.coordinates
                : [];
            const summary = (feat && feat.properties && feat.properties.summary) || {};
            const latLngs = coords.map(c => [Number(c[1]), Number(c[0])]);
            if (latLngs.length < 2) {
                return { ok: false, error: 'OpenRouteService 路線座標無效，已保留直線導航。' };
            }
            const dist = Number(summary.distance) || calculateTrackDistance(latLngs);
            const dur = Number(summary.duration) || estimateWalkingTime(dist);
            return { ok: true, provider: 'openrouteservice', distance: dist, duration: dur, coordinates: latLngs };
        }
    }
};

function getActiveRouteProviderName(storageOverride) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (store) {
        try {
            const saved = (store.getItem(NAV_STORAGE_KEYS.ROUTE_PROVIDER) || '').trim();
            if (saved && ROUTE_PROVIDERS[saved]) return saved;
        } catch (e) {}
    }
    return 'osrm';
}

async function requestFootRoute(origin, dest, options = {}) {
    const o = normalizeLatLngPoint(origin);
    const d = normalizeLatLngPoint(dest);
    if (!o || !d) {
        return { ok: false, error: '起點或目標座標無效' };
    }
    const providerKey = options.provider && ROUTE_PROVIDERS[options.provider]
        ? options.provider
        : getActiveRouteProviderName(options.storage);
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
        if (!res || !res.ok) {
            return {
                ok: false,
                error: `路線服務回應異常 (HTTP ${res ? res.status : '無'})，已保留直線導航。`
            };
        }
        const json = await res.json();
        return provider.parseResponse(json);
    } catch (err) {
        if (err && err.name === 'AbortError') {
            return { ok: false, error: '路線規劃逾時，已保留直線導航。' };
        }
        return { ok: false, error: '無法連線至路線服務，已保留直線導航。' };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/* ============================================================================
 * C. 軌跡 localStorage 儲存 (最多保留最近 5 條)
 * ========================================================================== */

function loadSavedTracks(storageOverride) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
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
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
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
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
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
        active: false,
        collapsed: false,
        followMode: true,
        pickMode: false,
        returnMode: false,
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
        target: null,             // { lat, lng, label }
        trackPoints: [],          // [{ lat, lng, t }]
        trackDistance: 0,
        route: null,              // { provider, distance, duration, coordinates }
        offRouteDetector: new OffRouteDetector(),
        offRouteStatus: null,
        gpsError: null,
        routeError: null,
        routeNotice: null,
        originalBaseLayer: null,
        switchedToRudyMap: false,
        rudySuggestionDismissed: false,
        pendingStopConfirm: false
    };

    // Leaflet 圖層參照
    let navLayerGroup = null;
    let userMarker = null;
    let accuracyCircle = null;
    let targetMarker = null;
    let straightLine = null;
    let trackLine = null;
    let routeHaloLine = null;
    let routeLine = null;
    let savedTrackLine = null;

    // 手勢與事件狀態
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
        if (navLayerGroup) {
            navLayerGroup.clearLayers();
        }
        userMarker = null;
        accuracyCircle = null;
        targetMarker = null;
        straightLine = null;
        trackLine = null;
        routeHaloLine = null;
        routeLine = null;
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
        const hasHeading = Number.isFinite(h.deg);
        const arrowStyle = hasHeading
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

    function updateTargetLayers() {
        const group = ensureNavLayerGroup();
        if (!group) return;

        if (!state.target) {
            if (targetMarker) { group.removeLayer(targetMarker); targetMarker = null; }
            if (straightLine) { group.removeLayer(straightLine); straightLine = null; }
            return;
        }

        const tLatLng = [state.target.lat, state.target.lng];
        if (!targetMarker) {
            targetMarker = L.marker(tLatLng, {
                icon: L.divIcon({
                    className: 'nav-target-divicon',
                    html: '<div class="nav-target-pin" title="導航目標"><span>🎯</span></div>',
                    iconSize: [34, 34],
                    iconAnchor: [17, 32]
                }),
                zIndexOffset: 1100
            }).addTo(group);
        } else {
            targetMarker.setLatLng(tLatLng);
        }
        targetMarker.bindTooltip(state.target.label || '導航目標', { direction: 'top', offset: [0, -28] });

        if (state.lastPos) {
            const pts = [[state.lastPos.lat, state.lastPos.lng], tLatLng];
            if (!straightLine) {
                straightLine = L.polyline(pts, {
                    color: '#b8f33b',
                    weight: 3.5,
                    opacity: 0.92,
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
        if (!routeLine) {
            routeLine = L.polyline(coords, {
                color: '#f97316',
                weight: 5,
                opacity: 0.95,
                interactive: false
            }).addTo(group);
        } else {
            routeLine.setLatLngs(coords);
        }
    }

    function clearRouteState() {
        state.route = null;
        state.routeError = null;
        state.routeNotice = null;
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
        } catch (e) {
            // 不支援或被拒絕時靜默略過
        }
    }

    function releaseWakeLock() {
        if (state.wakeLock && typeof state.wakeLock.release === 'function') {
            try { state.wakeLock.release(); } catch (e) {}
        }
        state.wakeLock = null;
    }

    document.addEventListener('visibilitychange', () => {
        if (state.active && document.visibilityState === 'visible') {
            requestWakeLock();
        }
    });

    /* ---- 羅盤 (DeviceOrientation) ---- */
    function handleDeviceOrientation(e) {
        if (!state.active) return;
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
            // iOS 13+ 需要使用者點擊手勢授權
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
        if (!state.active || !pos || !pos.coords) return;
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

        updateUserMarker();
        updateTrackLayer();
        updateTargetLayers();
        renderNavUI();
    }

    function handlePositionError(err) {
        if (!state.active) return;
        const code = err ? err.code : 0;
        if (code === 1) {
            state.gpsError = '定位權限被拒：請在瀏覽器/系統設定中允許此網站使用位置資訊。';
        } else if (code === 2) {
            state.gpsError = '目前無法取得 GPS 訊號（請移至開闊處再試）。';
        } else if (code === 3) {
            state.gpsError = 'GPS 定位逾時，正在持續重試…';
        } else {
            state.gpsError = '無法取得目前位置，請確認裝置定位已開啟。';
        }
        renderNavUI();
    }

    function startWatchPosition() {
        if (!navigator.geolocation) {
            state.gpsError = '此瀏覽器不支援 GPS 定位。';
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

    /* ---- Map Interaction Hooks (only active while navigating) ---- */
    function bindMapListeners() {
        const map = getMap();
        if (!map) return;

        if (!mapDragHandler) {
            mapDragHandler = () => {
                if (state.active && state.followMode) {
                    state.followMode = false;
                    renderNavUI();
                }
            };
            map.on('dragstart', mapDragHandler);
        }

        if (!mapClickHandler) {
            mapClickHandler = (e) => {
                if (!state.active || !state.pickMode || !e || !e.latlng) return;
                state.pickMode = false;
                setTarget(e.latlng.lat, e.latlng.lng, `地圖點選 (${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)})`);
                notify('已設定導航目標', 'success');
            };
            map.on('click', mapClickHandler);
        }

        if (!mapContainerListenersBound) {
            const container = map.getContainer();
            if (container) {
                container.addEventListener('touchstart', (e) => {
                    if (!state.active || e.touches.length !== 1) return;
                    const touch = e.touches[0];
                    longPressStartPt = { x: touch.clientX, y: touch.clientY };
                    clearTimeout(longPressTimer);
                    longPressTimer = setTimeout(() => {
                        if (!state.active || !longPressStartPt) return;
                        const rect = container.getBoundingClientRect();
                        const latlng = map.containerPointToLatLng([
                            longPressStartPt.x - rect.left,
                            longPressStartPt.y - rect.top
                        ]);
                        if (latlng) {
                            setTarget(latlng.lat, latlng.lng, `長按目標 (${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)})`);
                            notify('已從長按設定導航目標', 'success');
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

                container.addEventListener('touchend', () => {
                    clearTimeout(longPressTimer);
                    longPressStartPt = null;
                }, { passive: true });

                container.addEventListener('touchcancel', () => {
                    clearTimeout(longPressTimer);
                    longPressStartPt = null;
                }, { passive: true });

                mapContainerListenersBound = true;
            }
        }
    }

    /* ---- Public Actions ---- */
    function startNavigation() {
        if (state.active) return;
        state.active = true;
        state.collapsed = false;
        state.followMode = true;
        state.pickMode = false;
        state.returnMode = false;
        state.pendingStopConfirm = false;
        state.startedAtMs = Date.now();
        state.trackPoints = [];
        state.trackDistance = 0;
        state.gpsError = null;
        state.routeError = null;
        state.routeNotice = null;
        state.offRouteStatus = null;
        state.offRouteDetector.reset();
        state.rudySuggestionDismissed = false;
        state.switchedToRudyMap = false;
        state.originalBaseLayer = detectCurrentBaseLayerName();

        document.body.classList.add('nav-mode-active');
        const toggleBtn = document.getElementById('btnToggleNav');
        if (toggleBtn) {
            toggleBtn.classList.add('active');
            toggleBtn.setAttribute('aria-pressed', 'true');
        }
        // 避免與結果 bottom sheet 重疊
        const mobileSheet = document.getElementById('mobileBottomSheet');
        if (mobileSheet) mobileSheet.classList.add('hidden');
        document.body.classList.remove('mobile-sheet-visible');

        ensureNavLayerGroup();
        bindMapListeners();
        startWatchPosition();
        initCompass();
        requestWakeLock();

        clearInterval(state.elapsedTimer);
        state.elapsedTimer = setInterval(() => {
            if (state.active) {
                const el = document.getElementById('navTrackTimeVal');
                if (el && state.startedAtMs) {
                    el.textContent = formatElapsed(Date.now() - state.startedAtMs);
                }
            }
        }, 1000);

        renderNavUI();
        renderSavedTracksUI();
        notify('已開啟步行導航', 'success');
    }

    function finalizeStop(options = {}) {
        const { saveTrack = false, restoreBaseLayer = false } = options;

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

        stopWatchPosition();
        detachCompassListener();
        releaseWakeLock();
        clearInterval(state.elapsedTimer);
        state.elapsedTimer = null;
        clearTimeout(longPressTimer);

        clearNavMapLayers();

        state.active = false;
        state.collapsed = false;
        state.pickMode = false;
        state.returnMode = false;
        state.pendingStopConfirm = false;
        state.routingInFlight = false;
        state.target = null;
        state.trackPoints = [];
        state.trackDistance = 0;
        state.lastPos = null;
        state.route = null;
        state.routeError = null;
        state.routeNotice = null;
        state.gpsError = null;
        state.offRouteStatus = null;
        state.offRouteDetector.reset();
        state.originalBaseLayer = null;
        state.switchedToRudyMap = false;

        document.body.classList.remove('nav-mode-active', 'nav-pick-mode');
        const toggleBtn = document.getElementById('btnToggleNav');
        if (toggleBtn) {
            toggleBtn.classList.remove('active');
            toggleBtn.setAttribute('aria-pressed', 'false');
        }
        const sheet = document.getElementById('navBottomSheet');
        if (sheet) sheet.classList.add('hidden');
        renderSavedTracksUI();
    }

    function requestStopNavigation() {
        if (!state.active) return;
        const hasTrack = state.trackPoints.length >= 2;
        const canRestoreBase = state.switchedToRudyMap && state.originalBaseLayer && state.originalBaseLayer !== NAV_CONSTANTS.RUDYMAP_LAYER_NAME;
        if (hasTrack || canRestoreBase) {
            state.pendingStopConfirm = true;
            state.collapsed = false;
            renderNavUI();
        } else {
            finalizeStop({ saveTrack: false, restoreBaseLayer: false });
        }
    }

    function toggleNavigation() {
        if (state.active) {
            requestStopNavigation();
        } else {
            startNavigation();
        }
    }

    function setTarget(lat, lng, label) {
        const y = Number(lat);
        const x = Number(lng);
        if (!Number.isFinite(y) || !Number.isFinite(x)) return;
        if (!state.active) {
            startNavigation();
        }
        state.target = {
            lat: y,
            lng: x,
            label: label || `目標點 (${y.toFixed(5)}, ${x.toFixed(5)})`
        };
        state.returnMode = false;
        state.pickMode = false;
        document.body.classList.remove('nav-pick-mode');
        clearRouteState();
        updateTargetLayers();
        renderNavUI();
    }

    function clearTarget() {
        state.target = null;
        state.returnMode = false;
        clearRouteState();
        updateTargetLayers();
        renderNavUI();
    }

    function toggleFollowMode() {
        state.followMode = !state.followMode;
        const map = getMap();
        if (state.followMode && state.lastPos && map) {
            map.panTo([state.lastPos.lat, state.lastPos.lng], { animate: true });
        }
        renderNavUI();
    }

    function togglePickMode() {
        state.pickMode = !state.pickMode;
        document.body.classList.toggle('nav-pick-mode', state.pickMode);
        if (state.pickMode) {
            notify('請直接點選地圖設定導航目標', 'info');
        }
        renderNavUI();
    }

    function returnAlongTrack() {
        if (!state.trackPoints.length) {
            notify('尚未記錄到起點，請等待 GPS 定位', 'info');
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
        updateTargetLayers();
        renderNavUI();
        notify('已設定起點為折返目標，藍色線為原軌跡', 'success');
    }

    async function planRoute(options = {}) {
        if (!state.target) {
            notify('請先設定導航目標', 'info');
            return { ok: false, error: '尚未設定目標' };
        }
        if (state.routingInFlight) return { ok: false, error: '規劃中' };

        let origin = null;
        let notice = null;
        if (options.origin) {
            origin = normalizeLatLngPoint(options.origin);
        } else if (state.lastPos) {
            origin = { lat: state.lastPos.lat, lng: state.lastPos.lng };
        } else {
            const map = getMap();
            if (map) {
                const c = map.getCenter();
                origin = { lat: c.lat, lng: c.lng };
                notice = '尚未取得 GPS，暫以目前地圖中心作為起點規劃';
            }
        }
        if (!origin) {
            state.routeError = '無法取得起點位置，請先等待 GPS 定位。';
            renderNavUI();
            return { ok: false, error: state.routeError };
        }

        state.routingInFlight = true;
        state.routeError = null;
        state.routeNotice = notice;
        renderNavUI();

        const res = await requestFootRoute(origin, state.target, options);
        state.routingInFlight = false;

        if (res.ok) {
            state.route = res;
            state.routeError = null;
            state.offRouteDetector.reset();
            state.offRouteStatus = null;
            updateRouteLayer();
            const map = getMap();
            if (map && routeLine) {
                try {
                    map.fitBounds(routeLine.getBounds().pad(0.18));
                    state.followMode = false;
                } catch (e) {}
            }
            notify(`已規劃步行路線（${formatDistance(res.distance)}）`, 'success');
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
        if (!state.active) {
            sheet.classList.add('hidden');
            return;
        }
        sheet.classList.remove('hidden');
        sheet.classList.toggle('nav-collapsed', state.collapsed);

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
                    <span>建議切換「魯地圖」以查看步道與等高線</span>
                    <div class="nav-banner-actions">
                        <button type="button" class="btn-lime btn-sm-pill js-nav-switch-rudy">切換魯地圖</button>
                        <button type="button" class="btn-ghost-pill js-nav-dismiss-rudy">略過</button>
                    </div>
                </div>
            `);
        }

        if (state.offRouteStatus && state.offRouteStatus.triggered && state.route) {
            banners.push(`
                <div class="nav-banner nav-banner-warn">
                    <span>⚠️ 已偏離路線 ${Math.round(state.offRouteStatus.distanceMeters)} 公尺（持續超過 10 秒）</span>
                    <button type="button" class="btn-lime btn-sm-pill js-nav-replan" ${state.routingInFlight ? 'disabled' : ''}>🔄 重新規劃</button>
                </div>
            `);
        }

        if (state.routeError) {
            banners.push(`<div class="nav-banner nav-banner-danger">⚠️ ${state.routeError}</div>`);
        } else if (state.routeNotice) {
            banners.push(`<div class="nav-banner nav-banner-info">ℹ️ ${state.routeNotice}</div>`);
        }

        const bannerEl = document.getElementById('navBanners');
        if (bannerEl) bannerEl.innerHTML = banners.join('');

        // 主數據 (大字距離 / 方位 / 預估步行時間)
        const distEl = document.getElementById('navDistanceVal');
        const bearEl = document.getElementById('navBearingVal');
        const etaEl = document.getElementById('navEtaVal');
        const targetLabelEl = document.getElementById('navTargetLabel');
        const clearTargetBtn = document.getElementById('btnNavClearTarget');

        if (state.target) {
            if (targetLabelEl) targetLabelEl.textContent = state.target.label;
            if (clearTargetBtn) clearTargetBtn.classList.remove('hidden');
            if (state.lastPos) {
                const dist = haversineDistance(state.lastPos.lat, state.lastPos.lng, state.target.lat, state.target.lng);
                const brg = calculateBearing(state.lastPos.lat, state.lastPos.lng, state.target.lat, state.target.lng);
                const eta = estimateWalkingTime(dist);
                if (distEl) distEl.textContent = formatDistance(dist);
                if (bearEl) bearEl.textContent = `${Math.round(brg)}° ${bearingToCardinal(brg)}`;
                if (etaEl) etaEl.textContent = formatDuration(eta);
            } else {
                if (distEl) distEl.textContent = '等待定位';
                if (bearEl) bearEl.textContent = '—';
                if (etaEl) etaEl.textContent = '—';
            }
        } else {
            if (targetLabelEl) targetLabelEl.textContent = '尚未設定目標（點地圖、長按、搜尋或收藏）';
            if (clearTargetBtn) clearTargetBtn.classList.add('hidden');
            if (distEl) distEl.textContent = '—';
            if (bearEl) bearEl.textContent = '—';
            if (etaEl) etaEl.textContent = '—';
        }

        // OSRM 路線資訊
        const routeRow = document.getElementById('navRouteRow');
        if (routeRow) {
            if (state.route) {
                routeRow.classList.remove('hidden');
                const rd = document.getElementById('navRouteDistVal');
                const rt = document.getElementById('navRouteTimeVal');
                if (rd) rd.textContent = formatDistance(state.route.distance);
                if (rt) rt.textContent = formatDuration(state.route.duration);
            } else {
                routeRow.classList.add('hidden');
            }
        }

        // 軌跡累計
        const trackDistEl = document.getElementById('navTrackDistVal');
        const trackTimeEl = document.getElementById('navTrackTimeVal');
        if (trackDistEl) trackDistEl.textContent = formatDistance(state.trackDistance);
        if (trackTimeEl && state.startedAtMs) {
            trackTimeEl.textContent = formatElapsed(Date.now() - state.startedAtMs);
        }

        // 按鈕狀態
        const followBtn = document.getElementById('btnNavFollow');
        if (followBtn) {
            followBtn.classList.toggle('is-on', state.followMode);
            followBtn.textContent = state.followMode ? '🎯 跟隨中' : '🎯 恢復跟隨';
        }
        const pickBtn = document.getElementById('btnNavPickTarget');
        if (pickBtn) {
            pickBtn.classList.toggle('is-on', state.pickMode);
            pickBtn.textContent = state.pickMode ? '📍 點地圖中…' : '📍 選目標';
        }
        const planBtn = document.getElementById('btnNavPlanRoute');
        if (planBtn) {
            planBtn.disabled = !state.target || state.routingInFlight;
            planBtn.textContent = state.routingInFlight ? '規劃中…' : (state.route ? '🔄 重新規劃' : '🥾 規劃路線');
        }
        const returnBtn = document.getElementById('btnNavReturnTrack');
        if (returnBtn) {
            returnBtn.disabled = state.trackPoints.length === 0;
            returnBtn.classList.toggle('is-on', state.returnMode);
        }
        const compassBtn = document.getElementById('btnNavCompass');
        if (compassBtn) {
            compassBtn.classList.toggle('hidden', !state.compassNeedsGesture);
        }

        // 停止確認面板
        const stopConfirmEl = document.getElementById('navStopConfirm');
        if (stopConfirmEl) {
            stopConfirmEl.classList.toggle('hidden', !state.pendingStopConfirm);
            const restoreWrap = document.getElementById('navRestoreBaseWrap');
            const restoreLabel = document.getElementById('navRestoreBaseLabel');
            const canRestore = state.switchedToRudyMap && state.originalBaseLayer && state.originalBaseLayer !== NAV_CONSTANTS.RUDYMAP_LAYER_NAME;
            if (restoreWrap) restoreWrap.classList.toggle('hidden', !canRestore);
            if (restoreLabel && canRestore) restoreLabel.textContent = `切回原底圖「${state.originalBaseLayer}」`;
        }
    }

    function bindUiEvents() {
        document.getElementById('btnToggleNav')?.addEventListener('click', toggleNavigation);
        document.getElementById('btnNavStop')?.addEventListener('click', requestStopNavigation);
        document.getElementById('btnNavCollapse')?.addEventListener('click', () => {
            state.collapsed = !state.collapsed;
            renderNavUI();
        });
        document.getElementById('btnNavFollow')?.addEventListener('click', toggleFollowMode);
        document.getElementById('btnNavPickTarget')?.addEventListener('click', togglePickMode);
        document.getElementById('btnNavClearTarget')?.addEventListener('click', clearTarget);
        document.getElementById('btnNavPlanRoute')?.addEventListener('click', () => planRoute());
        document.getElementById('btnNavReturnTrack')?.addEventListener('click', returnAlongTrack);
        document.getElementById('btnNavCompass')?.addEventListener('click', requestCompassPermission);

        document.getElementById('btnNavStopSave')?.addEventListener('click', () => {
            const restore = Boolean(document.getElementById('chkNavRestoreBase')?.checked);
            finalizeStop({ saveTrack: true, restoreBaseLayer: restore });
        });
        document.getElementById('btnNavStopClear')?.addEventListener('click', () => {
            const restore = Boolean(document.getElementById('chkNavRestoreBase')?.checked);
            finalizeStop({ saveTrack: false, restoreBaseLayer: restore });
        });
        document.getElementById('btnNavStopCancel')?.addEventListener('click', () => {
            state.pendingStopConfirm = false;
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
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindUiEvents);
    } else {
        bindUiEvents();
    }

    window.NoPowerNav = {
        isActive: () => state.active,
        toggleNavigation,
        startNavigation,
        stopNavigation: (opts) => finalizeStop(opts || {}),
        requestStopNavigation,
        setTarget,
        clearTarget,
        planRoute,
        returnAlongTrack,
        switchToRudyMap,
        toggleFollowMode,
        getSavedTracks: () => loadSavedTracks(),
        getState: () => ({
            active: state.active,
            followMode: state.followMode,
            pickMode: state.pickMode,
            returnMode: state.returnMode,
            lastPos: state.lastPos,
            target: state.target,
            trackCount: state.trackPoints.length,
            trackDistance: state.trackDistance,
            route: state.route ? {
                provider: state.route.provider,
                distance: state.route.distance,
                duration: state.route.duration,
                pointCount: state.route.coordinates.length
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
        ROUTE_PROVIDERS,
        buildOsrmFootUrl,
        parseOsrmRouteResponse,
        requestFootRoute,
        loadSavedTracks,
        saveTrackRecord,
        deleteSavedTrack
    };
}
