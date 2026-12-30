/**
 * search_addon.js - 現場作業全功能核心模組 (EWAA × SUNVALTA 雙主題現場版)
 *
 * 功能總覽：
 * 1. 地號偵測與拆解：含「段」+「地號」或地號格式一律走國土測繪中心 (NLSC) 地籍專線，絕不送 ArcGIS；缺欄位明確提示。
 * 2. NLSC 圖資服務雲串接：先以免申請開放 API (ListTown / ListLandSection) 核驗行政區與地段代碼，
 *    再查詢 CadasMapQuery / CadasMapPosition / GetLandPositionLongitudeLatitude / CadasAttrQuery / CadasLandInfo。
 *    支援頂部 NLSC_API_KEY 與 UI 設定面板 (localStorage) 及自訂 Proxy Endpoint；衛星圖高對比深色描邊 + 萊姆綠邊界框選。
 * 3. 門牌定位修正：ArcGIS maxLocations=5 + 地圖中心 location/distance 偏好 + 台灣範圍硬性過濾 (21.5~25.5°N, 119~122.5°E)
 *    + score / Addr_type 判斷（單一高吻合精確門牌才直接定位，同名跨區如「中山路1號」或街道中心列候選清單供點選）。
 * 4. 現場作業 UI 控制：Light/Dark 主題切換 (預設跟隨系統 prefers-color-scheme，記住 localStorage)、
 *    手機底部滑出結果卡片 / 桌機左側 Bento 卡片、一鍵複製 WGS84 / TWD97 / 台電圖號、右側單手大按鈕圖層切換、
 *    查詢歷史與收藏 (localStorage)、首次開啟簡短引導、URL 座標與查詢參數分享連結直達定位。
 */

// ============================================================================
// 國土測繪中心 (NLSC) API 設定區（預設留空，絕不寫死假 Key）
// 官方申請說明：https://maps.nlsc.gov.tw/S09SOA/
// 亦可於介面「⚙️ 國土測繪地籍 API 設定 (NLSC)」輸入並存於瀏覽器 localStorage
// ============================================================================
const NLSC_API_KEY = '';
const NLSC_DEFAULT_ENDPOINT = 'https://api.nlsc.gov.tw';

const NLSC_STORAGE_KEYS = {
    API_KEY: 'nlsc_api_key',
    ENDPOINT: 'nlsc_api_endpoint',
    THEME: 'nopower_theme',
    GUIDE_SEEN: 'nopower_guide_seen_v1',
    FAVORITES: 'nopower_favorites_v1',
    HISTORY: 'nopower_field_history_v1'
};

const TAIWAN_BOUNDS = {
    minLat: 21.5,
    maxLat: 25.5,
    minLng: 119.0,
    maxLng: 122.5,
    defaultLat: 23.5,
    defaultLng: 121.0
};

const ARCGIS_GEOCODE_ENDPOINT = 'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates';
const ARCGIS_DEFAULT_DISTANCE = 50000;

const TAIWAN_COUNTIES = [
    { code: 'A', name: '臺北市', aliases: ['臺北市', '台北市'] },
    { code: 'B', name: '臺中市', aliases: ['臺中市', '台中市'] },
    { code: 'C', name: '基隆市', aliases: ['基隆市'] },
    { code: 'D', name: '臺南市', aliases: ['臺南市', '台南市'] },
    { code: 'E', name: '高雄市', aliases: ['高雄市'] },
    { code: 'F', name: '新北市', aliases: ['新北市', '臺北縣', '台北縣'] },
    { code: 'G', name: '宜蘭縣', aliases: ['宜蘭縣'] },
    { code: 'H', name: '桃園市', aliases: ['桃園市', '桃園縣'] },
    { code: 'I', name: '嘉義市', aliases: ['嘉義市'] },
    { code: 'J', name: '新竹縣', aliases: ['新竹縣'] },
    { code: 'K', name: '苗栗縣', aliases: ['苗栗縣'] },
    { code: 'M', name: '南投縣', aliases: ['南投縣'] },
    { code: 'N', name: '彰化縣', aliases: ['彰化縣'] },
    { code: 'O', name: '新竹市', aliases: ['新竹市'] },
    { code: 'P', name: '雲林縣', aliases: ['雲林縣'] },
    { code: 'Q', name: '嘉義縣', aliases: ['嘉義縣'] },
    { code: 'T', name: '屏東縣', aliases: ['屏東縣'] },
    { code: 'U', name: '花蓮縣', aliases: ['花蓮縣'] },
    { code: 'V', name: '臺東縣', aliases: ['臺東縣', '台東縣'] },
    { code: 'W', name: '金門縣', aliases: ['金門縣'] },
    { code: 'X', name: '澎湖縣', aliases: ['澎湖縣'] },
    { code: 'Z', name: '連江縣', aliases: ['連江縣', '馬祖'] }
];

const ADDR_TYPE_META = {
    PointAddress:     { rank: 5, label: '精確門牌 (PointAddress)', isExactDoorplate: true },
    Subaddress:       { rank: 5, label: '精確門牌子址 (Subaddress)', isExactDoorplate: true },
    StreetAddress:    { rank: 4, label: '門牌區間插值 (StreetAddress)', isExactDoorplate: false },
    StreetAddressExt: { rank: 3, label: '門牌延伸插值 (StreetAddressExt)', isExactDoorplate: false },
    BuildingName:     { rank: 3, label: '建物名稱 (BuildingName)', isExactDoorplate: false },
    POI:              { rank: 2, label: '地標/興趣點 (POI)', isExactDoorplate: false },
    StreetInt:        { rank: 2, label: '道路交叉口 (StreetInt)', isExactDoorplate: false },
    StreetMidBlock:   { rank: 1, label: '街廓中心 (StreetMidBlock)', isExactDoorplate: false },
    StreetName:       { rank: 1, label: '街道中心 (StreetName)', isExactDoorplate: false },
    Locality:         { rank: 0, label: '行政區/聚落中心 (Locality)', isExactDoorplate: false },
    Postal:           { rank: 0, label: '郵遞區號中心 (Postal)', isExactDoorplate: false },
    Admin:            { rank: 0, label: '行政區 (Admin)', isExactDoorplate: false }
};

const _globalScope = typeof window !== 'undefined' ? window : globalThis;
const _nlscCache = { towns: {}, sections: {} };

let externalMarkerGroup = null;
let parcelLayerGroup = null;
let lastAddressCandidates = [];
let activeLocationState = null;

/* ============================================================================
 * 基礎工具與字串處理
 * ========================================================================== */

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function toHalfWidthAscii(str) {
    if (!str) return '';
    return String(str)
        .replace(/[\uff01-\uff5e]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
        .replace(/\u3000/g, ' ')
        .replace(/[－—–﹣]/g, '-')
        .replace(/[～〜]/g, '~')
        .replace(/／/g, '/');
}

function normalizeText(str) {
    if (!str) return '';
    return toHalfWidthAscii(str).replace(/\s+/g, '').toLowerCase();
}

function normalizeTaiwanChar(str) {
    return String(str || '').replace(/台/g, '臺').trim();
}

function fuzzyMatch(dbText, queryText, useStar) {
    if (!queryText || !dbText) return false;
    if (useStar && queryText.includes('*')) {
        const pattern = queryText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.');
        try { const regex = new RegExp(pattern, 'i'); if (regex.test(dbText)) return true; } catch (e) {}
    }
    if (dbText.includes(queryText)) return true;
    if (useStar && queryText.length >= 2) {
        for (let i = 0; i < queryText.length; i++) {
            const fuzzyQuery = queryText.substring(0, i) + '.' + queryText.substring(i + 1);
            try { const regex = new RegExp(fuzzyQuery, 'i'); if (regex.test(dbText)) return true; } catch (e) {}
        }
    }
    return false;
}

function notifyUser(msg, type) {
    if (typeof showToast === 'function') {
        showToast(msg, type || 'info');
    }
}

function safeCopyText(text, label) {
    if (!text) return;
    const msg = label ? `已複製 ${label}：${text}` : `已複製：${text}`;
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => {
            notifyUser(msg, 'success');
        }).catch(() => {
            if (typeof copyToClipboard === 'function') copyToClipboard(text);
        });
    } else if (typeof copyToClipboard === 'function') {
        copyToClipboard(text);
    }
}

function computeAllCoords(lat, lng) {
    const y = Number(lat);
    const x = Number(lng);
    const wgs84 = `${y.toFixed(6)}, ${x.toFixed(6)}`;
    let twd97 = '';
    let twd67 = '';
    let taipower = '';
    let taipowerLong = '';

    if (typeof convertAny === 'function') {
        const r = convertAny(`${y}, ${x}`, 'wgs84_dd');
        if (r && r.all) {
            twd97 = r.all.twd97_tm2 ? r.all.twd97_tm2.replace(',', ', ') : '';
            twd67 = r.all.twd67_tm2 ? r.all.twd67_tm2.replace(',', ', ') : '';
            taipower = r.all.taipower || '';
            taipowerLong = r.all.taipower_long || '';
        }
    }
    return { lat: y, lng: x, wgs84, twd97, twd67, taipower, taipowerLong };
}

/* ============================================================================
 * 主題管理 (Dark / Light 雙主題 + prefers-color-scheme + localStorage)
 * ========================================================================== */

function resolveActiveTheme(storageOverride, systemPrefersLight) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    let saved = '';
    if (store) {
        try { saved = store.getItem(NLSC_STORAGE_KEYS.THEME) || ''; } catch (e) {}
    }
    if (saved === 'light' || saved === 'dark') return saved;
    const isLight = systemPrefersLight !== undefined
        ? Boolean(systemPrefersLight)
        : (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
    return isLight ? 'light' : 'dark';
}

function applyTheme(theme, persist) {
    const next = theme === 'light' ? 'light' : 'dark';
    if (typeof document !== 'undefined') {
        document.documentElement.setAttribute('data-theme', next);
        const iconEl = document.getElementById('themeToggleIcon');
        const lblEl = document.getElementById('themeToggleLabel');
        if (iconEl) iconEl.textContent = next === 'dark' ? '☀️' : '🌙';
        if (lblEl) lblEl.textContent = next === 'dark' ? '淺色' : '深色';
    }
    if (persist && typeof localStorage !== 'undefined') {
        try { localStorage.setItem(NLSC_STORAGE_KEYS.THEME, next); } catch (e) {}
    }
    return next;
}

/* ============================================================================
 * URL 分享連結參數編解碼 (?lat=...&lng=...&z=...&q=...&label=...)
 * ========================================================================== */

function buildShareUrl(baseHref, state) {
    if (!state) return baseHref || '';
    let base = String(baseHref || 'http://localhost/index.html').split('#')[0].split('?')[0];
    const params = [];
    if (Number.isFinite(Number(state.lat)) && Number.isFinite(Number(state.lng))) {
        params.push(`lat=${Number(state.lat).toFixed(6)}`);
        params.push(`lng=${Number(state.lng).toFixed(6)}`);
        params.push(`z=${Number(state.zoom) || 19}`);
    }
    if (state.query) params.push(`q=${encodeURIComponent(String(state.query))}`);
    if (state.title && state.title !== state.query) params.push(`label=${encodeURIComponent(String(state.title))}`);
    return params.length ? `${base}?${params.join('&')}` : base;
}

function parseShareUrlParams(searchString) {
    if (!searchString) return null;
    const raw = searchString.startsWith('?') ? searchString.slice(1) : searchString;
    if (!raw) return null;
    const sp = new URLSearchParams(raw);
    const latStr = sp.get('lat');
    const lngStr = sp.get('lng') ?? sp.get('lon');
    const q = (sp.get('q') || '').trim();
    const label = (sp.get('label') || '').trim();
    const z = parseInt(sp.get('z') || '19', 10);

    if (latStr !== null && lngStr !== null) {
        const lat = Number(latStr);
        const lng = Number(lngStr);
        if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
            return {
                hasCoords: true,
                lat,
                lng,
                zoom: Number.isFinite(z) && z >= 5 && z <= 20 ? z : 19,
                query: q,
                label: label || q || `分享定位點 (${lat.toFixed(5)}, ${lng.toFixed(5)})`
            };
        }
    }
    if (q) {
        return { hasCoords: false, query: q, label: label || q };
    }
    return null;
}

/* ============================================================================
 * 現場查詢歷史與收藏管理 (localStorage)
 * ========================================================================== */

function readJsonStorage(key, fallback, storageOverride) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return fallback;
    try {
        const raw = store.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
        return fallback;
    }
}

function writeJsonStorage(key, val, storageOverride) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return;
    try { store.setItem(key, JSON.stringify(val)); } catch (e) {}
}

function makeLocationKey(lat, lng, title) {
    return `${Number(lat).toFixed(5)}_${Number(lng).toFixed(5)}_${String(title || '').trim()}`;
}

function getFieldFavorites(storageOverride) {
    return readJsonStorage(NLSC_STORAGE_KEYS.FAVORITES, [], storageOverride);
}

function isLocationFavorited(lat, lng, title, storageOverride) {
    const favs = getFieldFavorites(storageOverride);
    const key = makeLocationKey(lat, lng, title);
    return favs.some(f => f.key === key || (Math.abs(f.lat - lat) < 0.00002 && Math.abs(f.lng - lng) < 0.00002));
}

function toggleFieldFavorite(item, storageOverride) {
    const favs = getFieldFavorites(storageOverride);
    const key = makeLocationKey(item.lat, item.lng, item.title);
    const idx = favs.findIndex(f => f.key === key || (Math.abs(f.lat - item.lat) < 0.00002 && Math.abs(f.lng - item.lng) < 0.00002));
    let added = false;
    if (idx !== -1) {
        favs.splice(idx, 1);
    } else {
        const coords = computeAllCoords(item.lat, item.lng);
        favs.unshift({
            key,
            title: item.title || item.query || '收藏點位',
            subtitle: item.subtitle || coords.taipowerLong || coords.wgs84,
            kind: item.kind || '收藏定位',
            query: item.query || item.title || '',
            lat: Number(item.lat),
            lng: Number(item.lng),
            wgs84: coords.wgs84,
            taipower: coords.taipowerLong || coords.taipower,
            savedAt: new Date().toLocaleString('zh-TW')
        });
        added = true;
    }
    writeJsonStorage(NLSC_STORAGE_KEYS.FAVORITES, favs.slice(0, 100), storageOverride);
    renderSavedPaneUI();
    return { added, favorites: favs };
}

function getFieldHistory(storageOverride) {
    return readJsonStorage(NLSC_STORAGE_KEYS.HISTORY, [], storageOverride);
}

function recordFieldHistory(item, storageOverride) {
    if (!item || !Number.isFinite(Number(item.lat)) || !Number.isFinite(Number(item.lng))) return [];
    const list = getFieldHistory(storageOverride);
    const key = makeLocationKey(item.lat, item.lng, item.title);
    const filtered = list.filter(h => h.key !== key);
    const coords = computeAllCoords(item.lat, item.lng);
    filtered.unshift({
        key,
        title: item.title || item.query || '定位點',
        kind: item.kind || '查詢紀錄',
        query: item.query || item.title || '',
        lat: Number(item.lat),
        lng: Number(item.lng),
        wgs84: coords.wgs84,
        taipower: coords.taipowerLong || coords.taipower,
        time: new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })
    });
    const trimmed = filtered.slice(0, 40);
    writeJsonStorage(NLSC_STORAGE_KEYS.HISTORY, trimmed, storageOverride);
    renderSavedPaneUI();
    return trimmed;
}

/* ============================================================================
 * NLSC 設定讀取與儲存 (localStorage + 頂部常數)
 * ========================================================================== */

function getNlscConfig(storageOverride) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    let storedKey = '';
    let storedEndpoint = '';
    if (store) {
        try {
            storedKey = (store.getItem(NLSC_STORAGE_KEYS.API_KEY) || '').trim();
            storedEndpoint = (store.getItem(NLSC_STORAGE_KEYS.ENDPOINT) || '').trim();
        } catch (e) {}
    }
    const apiKey = storedKey || (NLSC_API_KEY || '').trim();
    const rawEndpoint = storedEndpoint || NLSC_DEFAULT_ENDPOINT;
    const endpoint = rawEndpoint.replace(/\/+$/, '') || NLSC_DEFAULT_ENDPOINT;
    return {
        apiKey,
        endpoint,
        hasKey: Boolean(apiKey),
        isCustomEndpoint: endpoint !== NLSC_DEFAULT_ENDPOINT
    };
}

function saveNlscConfig(apiKey, endpoint, storageOverride) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    const cleanKey = String(apiKey || '').trim();
    const cleanEndpoint = String(endpoint || '').trim().replace(/\/+$/, '');
    if (store) {
        if (cleanKey) store.setItem(NLSC_STORAGE_KEYS.API_KEY, cleanKey);
        else store.removeItem(NLSC_STORAGE_KEYS.API_KEY);

        if (cleanEndpoint && cleanEndpoint !== NLSC_DEFAULT_ENDPOINT) {
            store.setItem(NLSC_STORAGE_KEYS.ENDPOINT, cleanEndpoint);
        } else {
            store.removeItem(NLSC_STORAGE_KEYS.ENDPOINT);
        }
    }
    _nlscCache.towns = {};
    _nlscCache.sections = {};
    refreshNlscConfigUI();
    return getNlscConfig(store);
}

function refreshNlscConfigUI() {
    if (typeof document === 'undefined') return;
    const cfg = getNlscConfig();
    const keyInput = document.getElementById('nlscApiKeyInput');
    const epInput = document.getElementById('nlscEndpointInput');
    const badge = document.getElementById('nlscConfigBadge');

    if (keyInput && document.activeElement !== keyInput) keyInput.value = cfg.apiKey;
    if (epInput && document.activeElement !== epInput) {
        epInput.value = cfg.isCustomEndpoint ? cfg.endpoint : '';
        epInput.placeholder = NLSC_DEFAULT_ENDPOINT;
    }
    if (badge) {
        if (cfg.hasKey || cfg.isCustomEndpoint) {
            badge.textContent = cfg.hasKey && cfg.isCustomEndpoint ? 'Key+Proxy' : (cfg.hasKey ? '已設Key' : '自訂Proxy');
            badge.classList.add('configured');
        } else {
            badge.textContent = '預設';
            badge.classList.remove('configured');
        }
    }
}

function openNlscSettings() {
    if (typeof document === 'undefined') return;
    switchWorkspaceTab('search', true);
    const details = document.getElementById('nlscSettingsDetails');
    if (details) {
        details.open = true;
        const keyInput = document.getElementById('nlscApiKeyInput');
        if (keyInput) keyInput.focus();
    }
}

/* ============================================================================
 * 1. 地號輸入偵測與單行拆解器 (絕不送 ArcGIS、缺欄位明確提示)
 * ========================================================================== */

function isRoadSectionAddress(halfStr) {
    if (!halfStr) return false;
    if (halfStr.includes('地號') || /[^\s\d]小段/.test(halfStr) || /\d小段/.test(halfStr)) {
        return false;
    }
    const compact = halfStr.replace(/\s+/g, '');
    const withoutRoadSec = compact.replace(/(?:大道|路|街)[一二三四五六七八九十百0-9]+段/g, '');
    if (withoutRoadSec !== compact && !withoutRoadSec.includes('段')) {
        return true;
    }
    if (/段.*(?:大道|路|街|巷|弄|樓|\d+F)/i.test(compact)) {
        return true;
    }
    return false;
}

function isParcelQuery(rawInput) {
    if (!rawInput) return false;
    const half = toHalfWidthAscii(rawInput).trim();
    if (!half) return false;

    if (typeof guessCoordinateSystem === 'function' && guessCoordinateSystem(half)) {
        return false;
    }

    const compact = half.replace(/\s+/g, '');
    if (compact.includes('地號')) return true;
    if (/[\u4e00-\u9fa50-9○◯〇*＊]小段/.test(compact)) return true;

    if (isRoadSectionAddress(half)) return false;
    if (!compact.includes('段')) return false;

    const hasSectionAndNumber = /[\u4e00-\u9fa5○◯〇*＊]{1,12}段\s*\d+(?:\s*(?:[-~之/]|\s)\s*\d+)?\s*(?:地?號)?$/.test(half);
    if (hasSectionAndNumber) return true;

    const hasAdminAndSection = /[\u4e00-\u9fa5]{2,4}[縣市鄉鎮區]\s*[\u4e00-\u9fa5○◯〇*＊]{1,10}段$/.test(half);
    if (hasAdminAndSection) return true;

    return false;
}

function formatLandNo8(mainStr, subStr) {
    const main = parseInt(mainStr, 10);
    const sub = subStr ? parseInt(subStr, 10) : 0;
    if (!Number.isInteger(main) || main <= 0 || main > 9999) return null;
    if (!Number.isInteger(sub) || sub < 0 || sub > 9999) return null;
    return String(main).padStart(4, '0') + String(sub).padStart(4, '0');
}

function normalizeSubsectionText(sub) {
    if (!sub) return '';
    const map = {
        '1': '一', '2': '二', '3': '三', '4': '四', '5': '五',
        '6': '六', '7': '七', '8': '八', '9': '九', '10': '十'
    };
    return sub.replace(/^(\d{1,2})(?=小段$)/, (_, d) => map[d] || d);
}

function parseParcelInput(rawInput) {
    const raw = String(rawInput || '').trim();
    const cleaned = toHalfWidthAscii(raw)
        .replace(/[,，、;；]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const result = {
        raw,
        isParcel: isParcelQuery(raw),
        isValid: false,
        county: '',
        rawCounty: '',
        countyCode: '',
        district: '',
        section: '',
        subsection: '',
        fullSection: '',
        landNoMain: '',
        landNoSub: '0',
        landNo8: '',
        formattedLandNo: '',
        missing: [],
        formatError: '',
        errorMessage: ''
    };

    if (!cleaned) {
        result.missing = ['縣市', '鄉鎮市區', '段名', '地號'];
        result.errorMessage = '請輸入完整地號（範例：基隆市仁愛區海濱段一小段123-4地號）';
        return result;
    }

    let rest = cleaned;

    // 1. 縣市
    for (const c of TAIWAN_COUNTIES) {
        let matchedAlias = '';
        for (const alias of c.aliases) {
            if (rest.startsWith(alias)) {
                matchedAlias = alias;
                break;
            }
        }
        if (matchedAlias) {
            result.rawCounty = matchedAlias;
            result.county = c.name;
            result.countyCode = c.code;
            rest = rest.slice(matchedAlias.length).trim();
            break;
        }
    }

    // 2. 鄉鎮市區
    const distMatch = rest.match(/^([\u4e00-\u9fa5]{1,3}[鄉鎮市區])\s*(.*)$/);
    if (distMatch) {
        const candidateDist = distMatch[1];
        const afterDist = distMatch[2].trim();
        const badConsume = rest.includes('段') && afterDist.startsWith('段');
        if (!badConsume) {
            result.district = candidateDist;
            rest = afterDist;
        }
    }

    if (!result.district && (result.countyCode === 'O' || result.countyCode === 'I')) {
        result.district = result.county;
    }

    // 3. 段名與小段
    if (rest.includes('段')) {
        const onlySubMatch = rest.match(/^([^\s\d段/,-]{1,4}小段|\d{1,2}小段)\s*(.*)$/);
        if (onlySubMatch) {
            result.subsection = normalizeSubsectionText(onlySubMatch[1]);
            rest = onlySubMatch[2].trim();
        } else {
            const secMatch = rest.match(/^([^\s\d/,-]+?段)\s*(?:([^\s段/,-]{1,4}小段)\s*)?(.*)$/);
            if (secMatch) {
                result.section = secMatch[1].trim();
                result.subsection = secMatch[2] ? normalizeSubsectionText(secMatch[2].trim()) : '';
                rest = (secMatch[3] || '').trim();
            }
        }
    }

    result.fullSection = result.section + result.subsection;

    // 4. 地號數字
    const numPart = rest
        .replace(/^地號\s*/, '')
        .replace(/\s*(?:地號|號)\s*$/, '')
        .trim();

    if (numPart) {
        const sepMatch = numPart.match(/^(\d+)\s*(?:[-~之/]|\s+)\s*(\d+)$/);
        const singleMatch = numPart.match(/^(\d+)$/);

        if (sepMatch) {
            const mainNum = parseInt(sepMatch[1], 10);
            const subNum = parseInt(sepMatch[2], 10);
            const no8 = formatLandNo8(mainNum, subNum);
            if (!no8) {
                result.formatError = `地號數字超出範圍（${numPart}），母號須為 1~9999、子號為 0~9999`;
            } else {
                result.landNoMain = String(mainNum);
                result.landNoSub = String(subNum);
                result.landNo8 = no8;
                result.formattedLandNo = subNum > 0 ? `${mainNum}-${subNum}` : `${mainNum}`;
            }
        } else if (singleMatch) {
            const digits = singleMatch[1];
            if (digits.length === 8) {
                const mainNum = parseInt(digits.slice(0, 4), 10);
                const subNum = parseInt(digits.slice(4, 8), 10);
                const no8 = formatLandNo8(mainNum, subNum);
                if (!no8) {
                    result.formatError = `8碼地號格式無效（${digits}）`;
                } else {
                    result.landNoMain = String(mainNum);
                    result.landNoSub = String(subNum);
                    result.landNo8 = no8;
                    result.formattedLandNo = subNum > 0 ? `${mainNum}-${subNum}` : `${mainNum}`;
                }
            } else if (digits.length >= 1 && digits.length <= 4) {
                const mainNum = parseInt(digits, 10);
                const no8 = formatLandNo8(mainNum, 0);
                if (!no8) {
                    result.formatError = `地號母號不可為 0（${digits}）`;
                } else {
                    result.landNoMain = String(mainNum);
                    result.landNoSub = '0';
                    result.landNo8 = no8;
                    result.formattedLandNo = `${mainNum}`;
                }
            } else {
                result.formatError = `地號位數錯誤（${digits}），請輸入如 123、123-4 或 8 碼標準地號`;
            }
        } else {
            result.formatError = `無法解析地號數字部分「${numPart}」，請使用如 123-4 或 123之4 格式`;
        }
    }

    if (!result.county) result.missing.push('縣市');
    if (!result.district) result.missing.push('鄉鎮市區');
    if (!result.section) result.missing.push('段名');
    if (!result.landNo8 && !result.formatError) result.missing.push('地號');

    if (result.formatError) {
        result.isValid = false;
        result.errorMessage = result.formatError;
    } else if (result.missing.length > 0) {
        result.isValid = false;
        result.errorMessage = `地號資訊不完整，缺少：${result.missing.map(m => '「' + m + '」').join('、')}`;
    } else {
        result.isValid = true;
    }

    return result;
}

/* ============================================================================
 * 2. NLSC API 串接與多邊形/屬性解析
 * ========================================================================== */

function buildNlscUrl(endpoint, path, apiKey) {
    const base = String(endpoint || NLSC_DEFAULT_ENDPOINT).replace(/\/+$/, '');
    const cleanPath = path.startsWith('/') ? path : '/' + path;
    let url = base + cleanPath;
    if (apiKey) {
        const sep = url.includes('?') ? '&' : '?';
        url += `${sep}key=${encodeURIComponent(apiKey)}`;
    }
    return url;
}

function extractXmlBlocks(xmlText, tagName) {
    if (!xmlText) return [];
    const re = new RegExp(`<(?:[A-Za-z0-9_]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_]+:)?${tagName}>`, 'gi');
    const out = [];
    let m;
    while ((m = re.exec(xmlText)) !== null) out.push(m[1]);
    return out;
}

function extractXmlTag(xmlText, tagName) {
    const blocks = extractXmlBlocks(xmlText, tagName);
    if (!blocks.length) return '';
    return blocks[0].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
}

function normalizeCoordPairToLatLng(a, b) {
    const x = Number(a);
    const y = Number(b);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    if (x >= 100000 && x <= 400000 && y >= 2350000 && y <= 2850000) {
        if (typeof proj4 === 'function') {
            try {
                const wgs = proj4('EPSG:3826', 'WGS84', [x, y]);
                if (wgs && Number.isFinite(wgs[1]) && Number.isFinite(wgs[0])) {
                    return [wgs[1], wgs[0]];
                }
            } catch (e) {}
        }
        return null;
    }

    if (x >= 118 && x <= 124 && y >= 20 && y <= 27) return [y, x];
    if (y >= 118 && y <= 124 && x >= 20 && x <= 27) return [x, y];
    return null;
}

function computePolygonCentroid(polygons) {
    if (!Array.isArray(polygons) || !polygons.length) return null;
    const ring = Array.isArray(polygons[0][0]) && typeof polygons[0][0][0] === 'number'
        ? polygons[0]
        : (Array.isArray(polygons[0][0]) ? polygons[0][0] : null);
    if (!ring || !ring.length) return null;

    let areaTwice = 0, cx = 0, cy = 0;
    for (let i = 0, len = ring.length; i < len; i++) {
        const p1 = ring[i];
        const p2 = ring[(i + 1) % len];
        const cross = p1[1] * p2[0] - p2[1] * p1[0];
        areaTwice += cross;
        cx += (p1[1] + p2[1]) * cross;
        cy += (p1[0] + p2[0]) * cross;
    }
    if (Math.abs(areaTwice) > 1e-11) {
        const factor = 1 / (3 * areaTwice);
        return { lat: cy * factor, lng: cx * factor };
    }
    let sumLat = 0, sumLng = 0;
    ring.forEach(pt => { sumLat += pt[0]; sumLng += pt[1]; });
    return { lat: sumLat / ring.length, lng: sumLng / ring.length };
}

function parseParcelGeometry(input) {
    if (!input) return null;

    let obj = null;
    if (typeof input === 'object') {
        obj = input;
    } else if (typeof input === 'string') {
        const trimmed = input.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try { obj = JSON.parse(trimmed); } catch (e) {}
        }
    }

    if (obj && typeof obj === 'object') {
        let geom = obj;
        let props = obj.properties || {};
        if (obj.type === 'FeatureCollection' && Array.isArray(obj.features) && obj.features.length > 0) {
            geom = obj.features[0].geometry;
            props = obj.features[0].properties || {};
        } else if (obj.type === 'Feature') {
            geom = obj.geometry;
            props = obj.properties || {};
        }
        if (geom && geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
            const rings = geom.coordinates.map(ring =>
                ring.map(pt => normalizeCoordPairToLatLng(pt[0], pt[1])).filter(Boolean)
            ).filter(r => r.length >= 3);
            if (rings.length) {
                return { format: 'GeoJSON', polygons: [rings], center: computePolygonCentroid([rings]), properties: props };
            }
        } else if (geom && geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
            const polys = geom.coordinates.map(poly =>
                poly.map(ring => ring.map(pt => normalizeCoordPairToLatLng(pt[0], pt[1])).filter(Boolean)).filter(r => r.length >= 3)
            ).filter(p => p.length > 0);
            if (polys.length) {
                return { format: 'GeoJSON', polygons: polys, center: computePolygonCentroid(polys), properties: props };
            }
        } else if (geom && geom.type === 'Point' && Array.isArray(geom.coordinates)) {
            const pt = normalizeCoordPairToLatLng(geom.coordinates[0], geom.coordinates[1]);
            if (pt) return { format: 'GeoJSON', polygons: [], center: { lat: pt[0], lng: pt[1] }, properties: props };
        }
        if (obj.wkt || obj.geometry_wkt) {
            const wktParsed = parseParcelGeometry(obj.wkt || obj.geometry_wkt);
            if (wktParsed) {
                wktParsed.properties = Object.assign({}, props, obj);
                return wktParsed;
            }
        }
        if (Number.isFinite(Number(obj.lat)) && Number.isFinite(Number(obj.lng || obj.lon))) {
            const pt = normalizeCoordPairToLatLng(obj.lng ?? obj.lon, obj.lat);
            if (pt) return { format: 'JSON', polygons: [], center: { lat: pt[0], lng: pt[1] }, properties: obj };
        }
    }

    if (typeof input !== 'string') return null;
    const text = input.trim();

    const wktMulti = text.match(/^MULTIPOLYGON\s*\(\s*\(\s*\(([\s\S]+)\)\s*\)\s*\)$/i);
    if (wktMulti) {
        const polyChunks = wktMulti[1].split(/\)\s*\)\s*,\s*\(\s*\(/);
        const polys = polyChunks.map(chunk =>
            chunk.split(/\)\s*,\s*\(/).map(ringStr =>
                ringStr.split(',').map(pair => {
                    const nums = pair.trim().split(/\s+/);
                    return normalizeCoordPairToLatLng(nums[0], nums[1]);
                }).filter(Boolean)
            ).filter(r => r.length >= 3)
        ).filter(p => p.length > 0);
        if (polys.length) {
            return { format: 'WKT', polygons: polys, center: computePolygonCentroid(polys), properties: {} };
        }
    }

    const wktPoly = text.match(/^POLYGON\s*\(\s*\(([\s\S]+)\)\s*\)$/i);
    if (wktPoly) {
        const rings = wktPoly[1].split(/\)\s*,\s*\(/).map(ringStr =>
            ringStr.split(',').map(pair => {
                const nums = pair.trim().split(/\s+/);
                return normalizeCoordPairToLatLng(nums[0], nums[1]);
            }).filter(Boolean)
        ).filter(r => r.length >= 3);
        if (rings.length) {
            return { format: 'WKT', polygons: [rings], center: computePolygonCentroid([rings]), properties: {} };
        }
    }

    const wktPoint = text.match(/^POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)$/i);
    if (wktPoint) {
        const pt = normalizeCoordPairToLatLng(wktPoint[1], wktPoint[2]);
        if (pt) return { format: 'WKT', polygons: [], center: { lat: pt[0], lng: pt[1] }, properties: {} };
    }

    if (text.includes('<')) {
        const gmlProps = {};
        const gmlArea = extractXmlTag(text, 'AREA');
        const gmlLandUse = extractXmlTag(text, 'LANDUSE');
        const gmlLandDetails = extractXmlTag(text, 'LANDDETATIS') || extractXmlTag(text, 'LANDDETAILS');
        if (gmlArea) gmlProps.AREA = gmlArea;
        if (gmlLandUse) gmlProps.LANDUSE = gmlLandUse;
        if (gmlLandDetails) gmlProps.LANDDETAILS = gmlLandDetails;

        const posLists = extractXmlBlocks(text, 'posList');
        if (posLists.length > 0) {
            const rings = posLists.map(pl => {
                const nums = pl.trim().split(/\s+/).map(Number).filter(Number.isFinite);
                const pts = [];
                for (let i = 0; i + 1 < nums.length; i += 2) {
                    const pt = normalizeCoordPairToLatLng(nums[i], nums[i + 1]);
                    if (pt) pts.push(pt);
                }
                return pts;
            }).filter(r => r.length >= 3);
            if (rings.length) {
                return { format: 'GML', polygons: [rings], center: computePolygonCentroid([rings]), properties: gmlProps };
            }
        }

        const coordBlocks = extractXmlBlocks(text, 'coordinates');
        if (coordBlocks.length > 0) {
            const rings = [];
            let singlePt = null;
            coordBlocks.forEach(cb => {
                const tuples = cb.trim().split(/\s+/).map(tok => {
                    const parts = tok.split(',');
                    return parts.length >= 2 ? normalizeCoordPairToLatLng(parts[0], parts[1]) : null;
                }).filter(Boolean);
                if (tuples.length >= 3) rings.push(tuples);
                else if (tuples.length === 1 && !singlePt) singlePt = { lat: tuples[0][0], lng: tuples[0][1] };
            });
            if (rings.length) {
                return { format: text.includes('<kml') ? 'KML' : 'GML', polygons: [rings], center: computePolygonCentroid([rings]), properties: gmlProps };
            }
            if (singlePt) {
                return { format: text.includes('<kml') ? 'KML' : 'GML', polygons: [], center: singlePt, properties: gmlProps };
            }
        }
    }

    return null;
}

function parseCadasPositionXml(xmlText) {
    if (!xmlText || !xmlText.includes('<')) return null;
    const repX = parseFloat(extractXmlTag(xmlText, 'repX'));
    const repY = parseFloat(extractXmlTag(xmlText, 'repY'));
    const pt = normalizeCoordPairToLatLng(repX, repY);
    if (!pt) return null;

    const ldX = parseFloat(extractXmlTag(xmlText, 'ldX'));
    const ldY = parseFloat(extractXmlTag(xmlText, 'ldY'));
    const rtX = parseFloat(extractXmlTag(xmlText, 'rtX'));
    const rtY = parseFloat(extractXmlTag(xmlText, 'rtY'));
    let bbox = null;
    const sw = normalizeCoordPairToLatLng(ldX, ldY);
    const ne = normalizeCoordPairToLatLng(rtX, rtY);
    if (sw && ne) bbox = [sw, ne];

    return { lat: pt[0], lng: pt[1], bbox };
}

function parseGetLandPosXml(xmlText) {
    if (!xmlText || !xmlText.includes('<')) return null;
    const status = extractXmlTag(xmlText, 'STATUS');
    const lon = parseFloat(extractXmlTag(xmlText, 'LONGITUDE'));
    const lat = parseFloat(extractXmlTag(xmlText, 'LATITUDE'));
    const pt = normalizeCoordPairToLatLng(lon, lat);
    if (pt) return { ok: true, lat: pt[0], lng: pt[1], status };
    return { ok: false, status, message: extractXmlTag(xmlText, 'MESSAGE') };
}

function extractParcelAttributes(attrJson, landInfoJson, geomProps) {
    const out = {};
    const props = geomProps || {};

    let attrRow = null;
    if (Array.isArray(attrJson) && attrJson.length > 0) attrRow = attrJson[0];
    else if (attrJson && typeof attrJson === 'object' && !Array.isArray(attrJson)) attrRow = attrJson;

    const rawArea = attrRow?.AA10 ?? attrRow?.area ?? props.AA10 ?? props.AREA ?? props.area;
    if (rawArea !== undefined && rawArea !== null && String(rawArea).trim() !== '') {
        const numArea = Number(rawArea);
        if (Number.isFinite(numArea) && numArea > 0) {
            const ping = (numArea * 0.3025).toFixed(2);
            out.areaSqm = numArea;
            out.areaPing = Number(ping);
            out.area = `${numArea.toLocaleString('zh-TW', { maximumFractionDigits: 2 })} m²（約 ${Number(ping).toLocaleString('zh-TW')} 坪）`;
        } else {
            out.area = String(rawArea).trim();
        }
    }

    const rawCategory = attrRow?.AA08 ?? attrRow?.landCategory ?? attrRow?.地目 ?? props.AA08 ?? props.landCategory ?? props.地目;
    if (rawCategory !== undefined && rawCategory !== null && String(rawCategory).trim() !== '') {
        out.landCategory = String(rawCategory).trim();
    }

    const zoningParts = [];
    const aa11 = attrRow?.AA11 ?? props.AA11 ?? props.LANDUSE;
    const aa12 = attrRow?.AA12 ?? props.AA12 ?? props.LANDDETAILS;
    if (aa11 && String(aa11).trim()) zoningParts.push(`分區 ${String(aa11).trim()}`);
    if (aa12 && String(aa12).trim()) zoningParts.push(`用地 ${String(aa12).trim()}`);
    if (!out.landCategory && zoningParts.length > 0) {
        out.landCategory = zoningParts.join(' · ');
    } else if (out.landCategory && zoningParts.length > 0) {
        out.landUse = zoningParts.join(' · ');
    }

    const ownerObj = landInfoJson?.ownerType ?? props.ownerType ?? props.權利人類別;
    if (ownerObj) {
        if (typeof ownerObj === 'string' && ownerObj.trim()) {
            out.ownerType = ownerObj.trim();
        } else if (typeof ownerObj === 'object' && !Array.isArray(ownerObj)) {
            const entries = Object.entries(ownerObj)
                .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
                .map(([k, v]) => `${k} ${v}`);
            if (entries.length > 0) out.ownerType = entries.join('、');
        }
    }

    return out;
}

async function resolveNlscSection(parsed, config, fetchImpl) {
    const fetcher = fetchImpl || (typeof fetch === 'function' ? fetch.bind(_globalScope) : null);
    if (!fetcher) return { ok: false, reason: 'NO_FETCH', message: '目前環境不支援 fetch 網路請求' };

    const cfg = config || getNlscConfig();
    const countyCode = parsed.countyCode;

    const townCacheKey = `${cfg.endpoint}|${countyCode}`;
    let towns = _nlscCache.towns[townCacheKey];
    if (!towns) {
        const townUrl = buildNlscUrl(cfg.endpoint, `/other/ListTown/${countyCode}`, cfg.apiKey);
        let resp, text;
        try {
            resp = await fetcher(townUrl);
            text = await resp.text();
        } catch (err) {
            return {
                ok: false,
                reason: 'CORS_OR_NETWORK',
                message: `連線國土測繪行政區服務失敗（可能為 CORS 跨網域限制或網路中斷）：${err.message || err}`
            };
        }
        if (!resp.ok) {
            return { ok: false, reason: 'HTTP_ERROR', message: `國土測繪 ListTown 回應異常（HTTP ${resp.status}）` };
        }
        towns = extractXmlBlocks(text, 'townItem').map(b => ({
            code: extractXmlTag(b, 'towncode'),
            name: extractXmlTag(b, 'townname')
        })).filter(t => t.code && t.name);
        if (towns.length) _nlscCache.towns[townCacheKey] = towns;
    }

    const targetDist = normalizeTaiwanChar(parsed.district);
    let matchedTown = towns.find(t => normalizeTaiwanChar(t.name) === targetDist);
    if (!matchedTown && (countyCode === 'O' || countyCode === 'I') && towns.length === 1) {
        matchedTown = towns[0];
    }

    if (!matchedTown) {
        const availableTowns = towns.slice(0, 8).map(t => t.name).join('、');
        return {
            ok: false,
            reason: 'DISTRICT_NOT_FOUND',
            message: `在「${parsed.county}」查無行政區「${parsed.district}」${availableTowns ? `（有效行政區：${availableTowns}…）` : ''}`
        };
    }

    const secCacheKey = `${cfg.endpoint}|${countyCode}|${matchedTown.code}`;
    let sections = _nlscCache.sections[secCacheKey];
    if (!sections) {
        const secUrl = buildNlscUrl(cfg.endpoint, `/other/ListLandSection/${countyCode}/${matchedTown.code}`, cfg.apiKey);
        let resp, text;
        try {
            resp = await fetcher(secUrl);
            text = await resp.text();
        } catch (err) {
            return {
                ok: false,
                reason: 'CORS_OR_NETWORK',
                message: `連線國土測繪地段清單服務失敗（可能為 CORS 或 Proxy 設定錯誤）：${err.message || err}`
            };
        }
        if (!resp.ok) {
            return { ok: false, reason: 'HTTP_ERROR', message: `國土測繪 ListLandSection 回應異常（HTTP ${resp.status}）` };
        }
        sections = extractXmlBlocks(text, 'sectItem').map(b => ({
            code: extractXmlTag(b, 'sectcode'),
            name: extractXmlTag(b, 'sectstr'),
            office: extractXmlTag(b, 'office'),
            officeName: extractXmlTag(b, 'officestr')
        })).filter(s => s.code && s.name);
        if (sections.length) _nlscCache.sections[secCacheKey] = sections;
    }

    const targetFullSec = normalizeTaiwanChar(normalizeSubsectionText(parsed.fullSection));
    const exactSec = sections.find(s => normalizeTaiwanChar(s.name) === targetFullSec);

    if (exactSec) {
        return {
            ok: true,
            county: parsed.county,
            countyCode,
            townCode: matchedTown.code,
            townName: matchedTown.name,
            sectCode: exactSec.code,
            sectName: exactSec.name,
            officeCode: exactSec.office,
            officeName: exactSec.officeName,
            landNo8: parsed.landNo8,
            formattedLandNo: parsed.formattedLandNo
        };
    }

    const baseSecNorm = normalizeTaiwanChar(parsed.section);
    if (!parsed.subsection) {
        const subMatches = sections.filter(s => normalizeTaiwanChar(s.name).startsWith(baseSecNorm));
        if (subMatches.length > 0) {
            const subNames = subMatches.map(s => s.name).join('、');
            return {
                ok: false,
                reason: 'MISSING_SUBSECTION',
                availableSubsections: subMatches.map(s => s.name),
                message: `「${parsed.county}${parsed.district}${parsed.section}」細分為小段（${subNames}），請補上「小段」名稱，系統不會亂猜`
            };
        }
    }

    const sampleSecs = sections.slice(0, 6).map(s => s.name).join('、');
    return {
        ok: false,
        reason: 'SECTION_NOT_FOUND',
        sampleSections: sections.slice(0, 10).map(s => s.name),
        message: `於「${parsed.county}${matchedTown.name}」查無地段「${parsed.fullSection}」${sampleSecs ? `（該區地段範例：${sampleSecs}…）` : ''}`
    };
}

async function queryNlscParcelApis(resolved, config, fetchImpl) {
    const fetcher = fetchImpl || (typeof fetch === 'function' ? fetch.bind(_globalScope) : null);
    const cfg = config || getNlscConfig();
    const { countyCode, sectCode, landNo8 } = resolved;

    const endpoints = [
        { key: 'mapQuery',  path: `/dmaps/CadasMapQuery/${countyCode}/${sectCode}/${landNo8}` },
        { key: 'position',  path: `/dmaps/CadasMapPosition/${countyCode}/${sectCode}/${landNo8}` },
        { key: 'landPos',   path: `/S_Maps_WebService/qryLand/GetLandPositionLongitudeLatitude/${countyCode}/${sectCode}/${landNo8}` },
        { key: 'attrQuery', path: `/dmaps/CadasAttrQuery/${countyCode}/${sectCode}/${landNo8}` },
        { key: 'landInfo',  path: `/dmaps/CadasLandInfo/${countyCode}/${sectCode}/${landNo8}` }
    ];

    const responses = {};
    let networkFailures = 0;
    let permissionDeniedCount = 0;

    await Promise.all(endpoints.map(async (ep) => {
        const url = buildNlscUrl(cfg.endpoint, ep.path, cfg.apiKey);
        try {
            const r = await fetcher(url);
            const body = await r.text();
            const isPermDenied = r.status === 401 || r.status === 403 || /PERMISSION\s*DENIED/i.test(body);
            if (isPermDenied) permissionDeniedCount++;
            responses[ep.key] = { ok: r.ok, status: r.status, body, isPermDenied, url };
        } catch (err) {
            networkFailures++;
            responses[ep.key] = { ok: false, status: 0, body: '', error: err.message || String(err), url };
        }
    }));

    let geom = null;
    if (responses.mapQuery && !responses.mapQuery.isPermDenied && responses.mapQuery.body) {
        geom = parseParcelGeometry(responses.mapQuery.body);
    }

    let pos = null;
    if (responses.position && !responses.position.isPermDenied && responses.position.body) {
        pos = parseCadasPositionXml(responses.position.body);
    }

    let landPos = null;
    if (responses.landPos && !responses.landPos.isPermDenied && responses.landPos.body) {
        landPos = parseGetLandPosXml(responses.landPos.body);
    }

    const center = (pos && { lat: pos.lat, lng: pos.lng })
        || (landPos && landPos.ok && { lat: landPos.lat, lng: landPos.lng })
        || (geom && geom.center)
        || null;

    let attrJson = null;
    if (responses.attrQuery && !responses.attrQuery.isPermDenied && responses.attrQuery.body) {
        try { attrJson = JSON.parse(responses.attrQuery.body); } catch (e) {}
    }
    let landInfoJson = null;
    if (responses.landInfo && !responses.landInfo.isPermDenied && responses.landInfo.body) {
        try { landInfoJson = JSON.parse(responses.landInfo.body); } catch (e) {}
    }

    const attributes = extractParcelAttributes(attrJson, landInfoJson, geom?.properties);

    if (center && isWithinTaiwanBounds(center.lat, center.lng)) {
        return {
            ok: true,
            lat: center.lat,
            lng: center.lng,
            polygons: geom ? geom.polygons : [],
            geometryFormat: geom ? geom.format : null,
            bbox: pos ? pos.bbox : null,
            attributes,
            resolved,
            responses
        };
    }

    if (networkFailures === endpoints.length) {
        return {
            ok: false,
            reason: 'CORS_OR_NETWORK',
            resolved,
            responses,
            message: '國土測繪地籍定位連線失敗（可能遭瀏覽器 CORS 跨網域阻擋或自訂 Proxy 無法連線）。請檢查「地籍 API 設定」中的 Endpoint。'
        };
    }

    if (permissionDeniedCount > 0) {
        return {
            ok: false,
            reason: 'AUTH_REQUIRED',
            resolved,
            responses,
            message: `已確認地段存在（${resolved.county}${resolved.townName} ${resolved.sectName} · 段碼 ${resolved.sectCode} · 地號 ${resolved.landNo8}），但國土測繪地籍定位 API 回傳 PERMISSION DENIED。此服務需向國土測繪中心申請網域 URL / 固定 IP 白名單，或設定已授權之 Proxy Endpoint 與 NLSC_API_KEY（系統絕不送 ArcGIS 亂猜）。`
        };
    }

    return {
        ok: false,
        reason: 'PARCEL_NOT_FOUND',
        resolved,
        responses,
        message: `查無此地號：地段「${resolved.county}${resolved.townName}${resolved.sectName}（段碼 ${resolved.sectCode}）」存在，但國土測繪資料庫查無「${resolved.formattedLandNo}（${resolved.landNo8}）」地號座標。`
    };
}

/* ============================================================================
 * 統一地圖標記、衛星高對比深色 Halo 邊界繪製與底部/側欄 Hero Bento 卡片
 * ========================================================================== */

function createHaloPinIcon(tagText) {
    if (typeof L === 'undefined') return null;
    const safeTag = escapeHtml(tagText || '');
    return L.divIcon({
        html: `<div class="field-halo-pin">${safeTag ? `<div class="field-pin-tag">${safeTag}</div>` : ''}</div>`,
        className: 'custom-emoji-icon',
        iconSize: [24, 24],
        iconAnchor: [12, 12]
    });
}

function renderActiveHeroCardHtml(state) {
    if (!state) return '';
    const coords = computeAllCoords(state.lat, state.lng);
    const isFav = isLocationFavorited(state.lat, state.lng, state.title);
    const nlscMapUrl = `https://maps.nlsc.gov.tw/T09/mapshow.action?lon=${coords.lng.toFixed(6)}&lat=${coords.lat.toFixed(6)}&zoom=19`;
    const gmapNavUrl = `https://www.google.com/maps/dir/?api=1&destination=${coords.lat.toFixed(6)},${coords.lng.toFixed(6)}`;

    const kpiBoxes = [];
    if (state.attributes?.area) {
        const heroArea = state.attributes.areaSqm
            ? `${state.attributes.areaSqm.toLocaleString('zh-TW', { maximumFractionDigits: 2 })} m²`
            : state.attributes.area;
        const subPing = state.attributes.areaPing ? ` · 約 ${state.attributes.areaPing.toLocaleString('zh-TW')} 坪` : '';
        kpiBoxes.push(`
            <div class="hero-kpi-box">
                <div class="hero-kpi-label">宗地面積${escapeHtml(subPing)}</div>
                <div class="hero-kpi-val">${escapeHtml(heroArea)}</div>
            </div>
        `);
    }
    if (state.attributes?.landCategory) {
        kpiBoxes.push(`
            <div class="hero-kpi-box">
                <div class="hero-kpi-label">地目 / 使用類別</div>
                <div class="hero-kpi-val">${escapeHtml(state.attributes.landCategory)}</div>
            </div>
        `);
    }
    if (state.attributes?.ownerType) {
        kpiBoxes.push(`
            <div class="hero-kpi-box" style="grid-column: 1 / -1;">
                <div class="hero-kpi-label">權利人類別</div>
                <div class="hero-kpi-val" style="font-size:0.95rem;">${escapeHtml(state.attributes.ownerType)}</div>
            </div>
        `);
    }

    const tpDisplay = coords.taipowerLong && coords.taipowerLong !== '超出範圍'
        ? `${coords.taipower} (${coords.taipowerLong})`
        : (coords.taipower || '超出範圍');
    const tpCopyVal = (coords.taipowerLong && coords.taipowerLong !== '超出範圍') ? coords.taipowerLong : coords.taipower;

    return `
        <div class="hero-result-card">
            <div class="hero-top-row">
                <span class="hero-kind-tag">${escapeHtml(state.kind || '📍 現場定位')}</span>
                <button type="button" class="hero-close-btn js-close-hero-card" title="關閉卡片" aria-label="關閉卡片">✕</button>
            </div>
            <div>
                <div class="hero-headline">${escapeHtml(state.title)}</div>
                ${state.subtitle ? `<div class="hero-subline" title="${escapeHtml(state.subtitle)}">${escapeHtml(state.subtitle)}</div>` : ''}
            </div>
            ${kpiBoxes.length ? `<div class="hero-kpi-grid">${kpiBoxes.join('')}</div>` : ''}
            <div class="coord-copy-stack">
                <div class="coord-copy-row">
                    <span class="coord-sys-name">WGS84</span>
                    <span class="coord-sys-val">${escapeHtml(coords.wgs84)}</span>
                    <button type="button" class="btn-copy-chip js-copy-coord" data-copy="${escapeHtml(coords.wgs84)}" data-label="WGS84">複製</button>
                </div>
                ${coords.twd97 ? `
                <div class="coord-copy-row">
                    <span class="coord-sys-name">TWD97</span>
                    <span class="coord-sys-val">${escapeHtml(coords.twd97)}</span>
                    <button type="button" class="btn-copy-chip js-copy-coord" data-copy="${escapeHtml(coords.twd97)}" data-label="TWD97">複製</button>
                </div>` : ''}
                <div class="coord-copy-row">
                    <span class="coord-sys-name">台電圖號</span>
                    <span class="coord-sys-val">${escapeHtml(tpDisplay)}</span>
                    <button type="button" class="btn-copy-chip js-copy-coord" data-copy="${escapeHtml(tpCopyVal)}" data-label="台電圖號">複製</button>
                </div>
            </div>
            <div class="hero-actions-grid">
                <button type="button" class="hero-action-btn js-toggle-fav-active ${isFav ? 'is-fav' : ''}">
                    <span class="hero-action-icon">${isFav ? '★' : '☆'}</span>
                    <span>${isFav ? '已收藏' : '收藏'}</span>
                </button>
                <button type="button" class="hero-action-btn js-share-active-link">
                    <span class="hero-action-icon">🔗</span>
                    <span>分享連結</span>
                </button>
                <a href="${nlscMapUrl}" target="_blank" rel="noopener noreferrer" class="hero-action-btn">
                    <span class="hero-action-icon">🗺️</span>
                    <span>國土圖台</span>
                </a>
                <a href="${gmapNavUrl}" target="_blank" rel="noopener noreferrer" class="hero-action-btn">
                    <span class="hero-action-icon">🚀</span>
                    <span>導航</span>
                </a>
                <button type="button" class="hero-action-btn nav-only-btn js-set-nav-origin">
                    <span class="hero-action-icon">🟢</span>
                    <span>設為起點</span>
                </button>
                <button type="button" class="hero-action-btn nav-only-btn js-set-nav-target">
                    <span class="hero-action-icon">🧭</span>
                    <span>設為終點</span>
                </button>
            </div>
        </div>
    `;
}

let _mobileZoomListenerBound = false;

function syncMobileSheetZoomState() {
    if (typeof document === 'undefined' || !document.body) return;
    if (typeof currentMap !== 'undefined' && currentMap && typeof currentMap.getZoom === 'function') {
        const z = currentMap.getZoom();
        document.body.classList.toggle('mobile-zoom-far', Number.isFinite(z) && z <= 13);
    }
}

function bindMobileZoomListener() {
    if (_mobileZoomListenerBound) return;
    if (typeof currentMap !== 'undefined' && currentMap && typeof currentMap.on === 'function') {
        currentMap.on('zoomend', syncMobileSheetZoomState);
        _mobileZoomListenerBound = true;
        syncMobileSheetZoomState();
    }
}

function presentActiveLocation(state, options) {
    if (!state || !Number.isFinite(Number(state.lat)) || !Number.isFinite(Number(state.lng))) return;
    const opts = options || {};
    activeLocationState = state;

    if (!opts.skipHistory) {
        recordFieldHistory(state);
    }

    if (typeof window !== 'undefined' && window.history && window.history.replaceState && !opts.skipUrlSync) {
        try {
            const shareUrl = buildShareUrl(window.location.href, state);
            window.history.replaceState(null, '', shareUrl);
        } catch (e) {}
    }

    if (typeof document === 'undefined') return;
    bindMobileZoomListener();
    syncMobileSheetZoomState();
    const html = renderActiveHeroCardHtml(state);

    const desktopSlot = document.getElementById('desktopActiveCardSlot');
    if (desktopSlot) desktopSlot.innerHTML = html;

    const mobileSheet = document.getElementById('mobileBottomSheet');
    const mobileBody = document.getElementById('mobileBottomSheetBody');
    if (mobileSheet && mobileBody) {
        mobileBody.innerHTML = html;
        mobileSheet.classList.remove('hidden', 'sheet-minimized');
        document.body.classList.add('mobile-sheet-visible');
        // 手機版定位完成時自動收合全高搜尋抽屜，露出全螢幕地圖與底部滑出卡片
        if (window.innerWidth < 960 && !opts.keepMobileDrawer) {
            document.body.classList.remove('mobile-drawer-open');
        }
    }
}

function hideActiveLocationCard() {
    activeLocationState = null;
    if (typeof document === 'undefined') return;
    const desktopSlot = document.getElementById('desktopActiveCardSlot');
    if (desktopSlot) desktopSlot.innerHTML = '';
    const mobileSheet = document.getElementById('mobileBottomSheet');
    if (mobileSheet) mobileSheet.classList.add('hidden');
    document.body.classList.remove('mobile-sheet-visible');
}

function renderParcelOnMap(parcelData, rawQuery) {
    if (typeof currentMap !== 'undefined' && currentMap && typeof L !== 'undefined') {
        if (!parcelLayerGroup) parcelLayerGroup = L.layerGroup().addTo(currentMap);
        else if (!currentMap.hasLayer(parcelLayerGroup)) parcelLayerGroup.addTo(currentMap);
        parcelLayerGroup.clearLayers();
        if (externalMarkerGroup) externalMarkerGroup.clearLayers();

        const { lat, lng, polygons, resolved } = parcelData;
        const shortLabel = `${resolved.sectName} ${resolved.formattedLandNo}地號`;

        let fitted = false;
        if (Array.isArray(polygons) && polygons.length > 0) {
            // 深色外描邊 Halo 確保在衛星圖深綠樹林與亮白屋頂上皆清晰醒目
            L.polygon(polygons, {
                color: '#090c0e',
                weight: 7,
                opacity: 0.88,
                fill: false,
                interactive: false
            }).addTo(parcelLayerGroup);

            // 螢光萊姆綠主邊界框選
            const mainPoly = L.polygon(polygons, {
                color: '#b8f33b',
                weight: 3.5,
                opacity: 1,
                fillColor: '#b8f33b',
                fillOpacity: 0.22
            }).addTo(parcelLayerGroup);

            const bounds = mainPoly.getBounds();
            if (bounds && bounds.isValid()) {
                currentMap.fitBounds(bounds, { padding: [48, 48], maxZoom: 19 });
                fitted = true;
            }
        }

        const icon = createHaloPinIcon(shortLabel);
        L.marker([lat, lng], { icon }).addTo(parcelLayerGroup);
        if (!fitted) {
            currentMap.flyTo([lat, lng], 19, { animate: true, duration: 1.4 });
        }
    }

    const r = parcelData.resolved;
    const hasPoly = Array.isArray(parcelData.polygons) && parcelData.polygons.length > 0;
    presentActiveLocation({
        kind: hasPoly ? `📐 地籍宗地邊界 (${parcelData.geometryFormat})` : '📐 地籍代表中心點',
        title: `${r.formattedLandNo} 地號`,
        subtitle: `${r.county}${r.townName} · ${r.sectName} · 段碼 ${r.sectCode} · 8碼 ${r.landNo8}`,
        query: rawQuery || `${r.county}${r.townName}${r.sectName}${r.formattedLandNo}地號`,
        lat: parcelData.lat,
        lng: parcelData.lng,
        attributes: parcelData.attributes
    });
}

function buildParcelStatusCardHtml(parsed, apiOutcome) {
    if (!parsed.isValid) {
        return `
            <div class="status-bento-card tone-warn">
                <div class="status-bento-head">
                    <span class="status-bento-title">⚠️ 地號資訊尚未完整</span>
                    <span class="status-pill-tag" style="color:var(--warn-title);">已攔截不送ArcGIS</span>
                </div>
                <div class="status-bento-msg">${escapeHtml(parsed.errorMessage)}</div>
                <div style="font-size:0.78rem; color:var(--text-secondary); line-height:1.5;">
                    已拆解：縣市 <b>${escapeHtml(parsed.county || '缺')}</b> · 行政區 <b>${escapeHtml(parsed.district || '缺')}</b> · 段名 <b>${escapeHtml(parsed.fullSection || '缺')}</b> · 地號 <b>${escapeHtml(parsed.formattedLandNo || '缺')}</b><br>
                    範例：<code>基隆市仁愛區海濱段一小段123-4地號</code>（支援 <code>123之4</code> 與空格）
                </div>
            </div>
        `;
    }

    if (!apiOutcome) {
        return `
            <div class="status-bento-card">
                <div class="status-bento-head">
                    <span class="status-bento-title" style="color:var(--accent-text);">📐 辨識為台灣地籍地號</span>
                    <span class="status-pill-tag" style="color:var(--accent-text);">NLSC 地籍專線</span>
                </div>
                <div style="font-size:1.12rem; font-weight:800;">${escapeHtml(parsed.fullSection)} ${escapeHtml(parsed.formattedLandNo)} 地號</div>
                <div style="font-size:0.82rem; color:var(--text-secondary);">
                    ${escapeHtml(parsed.county)}${escapeHtml(parsed.district)} · 代碼 ${escapeHtml(parsed.countyCode)} · 標準8碼 <code>${escapeHtml(parsed.landNo8)}</code>
                </div>
                <button type="button" class="btn-lime full-width-cta js-parcel-search-btn" data-query="${escapeHtml(parsed.raw)}">
                    查詢國土測繪地籍定位
                </button>
            </div>
        `;
    }

    if (apiOutcome.ok) {
        const r = apiOutcome.resolved;
        return `
            <div class="status-bento-card">
                <div class="status-bento-head">
                    <span class="status-bento-title" style="color:var(--accent-text);">✅ 國土測繪地籍定位完成</span>
                    <span class="status-pill-tag" style="color:var(--accent-text);">段碼 ${escapeHtml(r.sectCode)}</span>
                </div>
                <div style="font-size:0.85rem; color:var(--text-secondary);">
                    ${escapeHtml(r.county)}${escapeHtml(r.townName)}${escapeHtml(r.sectName)} ${escapeHtml(r.formattedLandNo)}地號（詳情已顯示於定位卡片）
                </div>
            </div>
        `;
    }

    const isWarn = apiOutcome.reason === 'AUTH_REQUIRED' || apiOutcome.reason === 'MISSING_SUBSECTION' || apiOutcome.reason === 'OFFLINE';
    const toneClass = isWarn ? 'tone-warn' : 'tone-danger';
    const headTitle = apiOutcome.reason === 'OFFLINE'
        ? '📡 離線模式：無法線上查詢地號'
        : (apiOutcome.reason === 'AUTH_REQUIRED'
            ? '🔒 需國土測繪 API 授權或設定 Proxy / Key'
            : (apiOutcome.reason === 'MISSING_SUBSECTION'
                ? '⚠️ 請補上小段名稱'
                : (apiOutcome.reason === 'CORS_OR_NETWORK'
                    ? '🌐 國土測繪連線受阻（CORS / 憑證或網路限制）'
                    : '❌ 國土測繪查無此地段/地號')));

    const r = apiOutcome.resolved;
    const golandUrl = (apiOutcome.reason === 'AUTH_REQUIRED' && r) ? buildNlscGolandUrl(r.countyCode, r.sectCode, r.landNo8) : '';
    const golandBtn = golandUrl ? `
            <a href="${escapeHtml(golandUrl)}" target="_blank" rel="noopener noreferrer"
               class="btn-lime full-width-cta js-nlsc-goland-btn" style="text-decoration:none; text-align:center;">
                🗺️ 在國土測繪圖臺開啟此地號（免 key）↗
            </a>` : '';

    const footerActions = apiOutcome.reason === 'OFFLINE'
        ? ''
        : `<div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:2px;">
                <button type="button" class="btn-outline-pill js-open-nlsc-settings" style="flex:1; font-size:0.8rem; padding:7px 10px;">
                    ⚙️ 設定 Key / Proxy
                </button>
                <a href="https://maps.nlsc.gov.tw/S09SOA/" target="_blank" rel="noopener noreferrer"
                   class="btn-outline-pill" style="flex:1; font-size:0.8rem; padding:7px 10px; text-decoration:none;">
                    📄 NLSC 申請說明 ↗
                </a>
            </div>`;

    return `
        <div class="status-bento-card ${toneClass}">
            <div class="status-bento-head">
                <span class="status-bento-title">${headTitle}</span>
                <span class="status-pill-tag">未送ArcGIS</span>
            </div>
            <div class="status-bento-msg">${escapeHtml(apiOutcome.message)}</div>
            ${golandBtn}
            ${footerActions}
        </div>
    `;
}

function isBrowserOffline(options) {
    if (options && options.fetchImpl) return false;
    return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** 國土測繪圖臺地號直達連結（免 key，開新分頁由官方圖臺自行定位）。 */
function buildNlscGolandUrl(countyCode, sectCode, landNo8) {
    const c = String(countyCode || '').trim().toUpperCase();
    const s = String(sectCode || '').trim();
    const l = String(landNo8 || '').trim();
    if (!/^[A-Z]$/.test(c) || !/^\d{4}$/.test(s) || !/^\d{8}$/.test(l)) return '';
    return `https://maps.nlsc.gov.tw/goland/${c}/${s}${l}/EMAP_B/DMAPS`;
}

async function searchParcelLocation(query, options) {
    const opts = options || {};
    const parsed = parseParcelInput(query);
    const container = typeof document !== 'undefined' ? document.getElementById('mapSearchResults') : null;

    if (!parsed.isValid) {
        notifyUser(parsed.errorMessage, 'error');
        const cardHtml = buildParcelStatusCardHtml(parsed, null);
        if (container) container.innerHTML = cardHtml;
        if (typeof window !== 'undefined' && window.innerWidth < 960) switchWorkspaceTab('search', true);
        return { ok: false, reason: 'INVALID_PARCEL_INPUT', parsed };
    }

    if (isBrowserOffline(opts)) {
        const offlineRes = {
            ok: false,
            reason: 'OFFLINE',
            parsed,
            message: '目前處於離線模式，無法連線至國土測繪中心查詢地號；請恢復網路後再試（座標轉換、台電圖號、收藏與已匯入圖資可離線使用）。'
        };
        if (container) container.innerHTML = buildParcelStatusCardHtml(parsed, offlineRes);
        if (typeof window !== 'undefined' && window.innerWidth < 960) switchWorkspaceTab('search', true);
        notifyUser('離線中無法線上查詢地號', 'info');
        return offlineRes;
    }

    notifyUser('正在向國土測繪中心核驗地段與查詢地號...', 'info');
    const cfg = opts.config || getNlscConfig();
    const sectionRes = await resolveNlscSection(parsed, cfg, opts.fetchImpl);

    if (!sectionRes.ok) {
        notifyUser(sectionRes.message, 'error');
        if (container) container.innerHTML = buildParcelStatusCardHtml(parsed, sectionRes);
        if (typeof window !== 'undefined' && window.innerWidth < 960) switchWorkspaceTab('search', true);
        return sectionRes;
    }

    const parcelRes = await queryNlscParcelApis(sectionRes, cfg, opts.fetchImpl);
    if (container) container.innerHTML = buildParcelStatusCardHtml(parsed, parcelRes);

    if (parcelRes.ok) {
        renderParcelOnMap(parcelRes, query);
        notifyUser(`地籍定位成功：${sectionRes.sectName} ${sectionRes.formattedLandNo}地號`, 'success');
    } else {
        notifyUser(parcelRes.reason === 'AUTH_REQUIRED' ? '地段代碼核驗成功，定位 API 需授權或設定 Key/Proxy' : parcelRes.message, 'error');
        if (typeof window !== 'undefined' && window.innerWidth < 960) switchWorkspaceTab('search', true);
    }
    return parcelRes;
}

/* ============================================================================
 * 3. 門牌地址定位修正 (ArcGIS maxLocations=5 + 台灣範圍過濾 + 候選清單)
 * ========================================================================== */

const KEELUNG_SEARCH_CENTER = { lat: 25.13, lng: 121.74 };
const PREFERRED_JURISDICTION_PREFIXES = ['基隆市', '新北市'];
const ARCGIS_EXPANDED_DISTANCE = 120000;

function normalizeAddressQuery(rawQuery) {
    if (!rawQuery) return '';
    return toHalfWidthAscii(String(rawQuery))
        .trim()
        .replace(/\s+/g, ' ')
        .replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff0-9])/g, '$1$2')
        .replace(/([0-9])\s+([\u4e00-\u9fff])/g, '$1$2');
}

function hasTaiwanCountyPrefix(normalizedQuery) {
    if (!normalizedQuery) return false;
    const norm = normalizeTaiwanChar(normalizedQuery);
    return TAIWAN_COUNTIES.some(c => {
        const name = typeof c === 'string' ? c : (c && (c.name || c.label || c.value || ''));
        if (!name) return false;
        const nName = normalizeTaiwanChar(name);
        return norm.includes(nName);
    });
}

function extractRoadNameFromQuery(normalizedQuery) {
    if (!normalizedQuery) return '';
    let s = normalizedQuery;
    // 去除常見縣市與鄉鎮市區前綴，避免將「中山區」誤當路名
    s = s.replace(/^[\u4e00-\u9fff]{2,3}[市縣]/, '');
    s = s.replace(/^[\u4e00-\u9fff]{1,3}[區鄉鎮市]/, '');
    const m = s.match(/([\u4e00-\u9fff]{1,8}(?:大道|路|街))/);
    return m ? m[1] : '';
}

function buildRelaxedAddressQueries(normalizedQuery) {
    if (!normalizedQuery) return [];
    const results = [];
    const pushUnique = (q) => {
        if (q && q !== normalizedQuery && !results.includes(q)) results.push(q);
    };

    // 1. 若含「巷」且後面還有「弄」或「號」，先放寬至「路名+巷」
    const laneMatch = normalizedQuery.match(/^(.+?巷)\s*(?:.*(?:弄|號).*)$/);
    if (laneMatch && laneMatch[1]) {
        pushUnique(laneMatch[1].trim());
    }

    // 2. 放寬至純「路名」（含縣市前綴者保留前綴）
    const countyMatch = normalizedQuery.match(/^([\u4e00-\u9fff]{2,3}[市縣](?:[\u4e00-\u9fff]{1,3}[區鄉鎮市])?)/);
    const roadName = extractRoadNameFromQuery(normalizedQuery);
    if (roadName) {
        const countyPrefix = countyMatch ? countyMatch[1] : '';
        const roadWithPrefix = `${countyPrefix}${roadName}`;
        if (normalizedQuery.length > roadWithPrefix.length) {
            pushUnique(roadWithPrefix);
        }
        if (countyPrefix && normalizedQuery.length > roadName.length) {
            pushUnique(roadName);
        }
    }

    return results;
}

function isWithinTaiwanBounds(lat, lng) {
    const y = Number(lat);
    const x = Number(lng);
    if (!Number.isFinite(y) || !Number.isFinite(x)) return false;
    return y >= TAIWAN_BOUNDS.minLat && y <= TAIWAN_BOUNDS.maxLat &&
           x >= TAIWAN_BOUNDS.minLng && x <= TAIWAN_BOUNDS.maxLng;
}

function getEffectiveMapCenter(mapOverride) {
    const m = mapOverride || (typeof currentMap !== 'undefined' ? currentMap : null);
    if (m && typeof m.getCenter === 'function') {
        const c = m.getCenter();
        if (c && isWithinTaiwanBounds(c.lat, c.lng)) {
            return { lat: Number(c.lat), lng: Number(c.lng) };
        }
    }
    return { lat: TAIWAN_BOUNDS.defaultLat, lng: TAIWAN_BOUNDS.defaultLng };
}

function buildArcGisGeocodeUrl(query, center, distanceMeters) {
    const c = (center && isWithinTaiwanBounds(center.lat, center.lng))
        ? center
        : { lat: TAIWAN_BOUNDS.defaultLat, lng: TAIWAN_BOUNDS.defaultLng };
    const dist = Number(distanceMeters) > 0 ? Number(distanceMeters) : ARCGIS_DEFAULT_DISTANCE;
    const params = [
        'f=json',
        `singleLine=${encodeURIComponent(query)}`,
        'maxLocations=5',
        'countryCode=TWN',
        `location=${encodeURIComponent(`${c.lng.toFixed(6)},${c.lat.toFixed(6)}`)}`,
        `distance=${dist}`,
        'outFields=Addr_type,Match_addr,StAddr,City,Region,Country'
    ];
    return `${ARCGIS_GEOCODE_ENDPOINT}?${params.join('&')}`;
}

function approxDistanceKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getAddrTypeInfo(addrType) {
    if (addrType && ADDR_TYPE_META[addrType]) return ADDR_TYPE_META[addrType];
    return {
        rank: 1,
        label: addrType ? `其他類型 (${addrType})` : '未標示類型 (Unknown)',
        isExactDoorplate: false
    };
}

function filterAndSortTaiwanCandidates(rawCandidates, center, query) {
    if (!Array.isArray(rawCandidates)) return [];
    const refCenter = center || { lat: TAIWAN_BOUNDS.defaultLat, lng: TAIWAN_BOUNDS.defaultLng };
    const roadName = query ? extractRoadNameFromQuery(normalizeAddressQuery(query)) : '';

    const valid = rawCandidates.filter(c => {
        if (!c || !c.location) return false;
        const lat = Number(c.location.y);
        const lng = Number(c.location.x);
        if (!isWithinTaiwanBounds(lat, lng)) return false;
        const country = c.attributes?.Country || c.attributes?.CountryCode;
        if (country && String(country).toUpperCase() !== 'TWN') return false;
        return true;
    }).map(c => {
        const lat = Number(c.location.y);
        const lng = Number(c.location.x);
        const score = Number(c.score ?? 0);
        const addrType = c.attributes?.Addr_type || '';
        const typeInfo = getAddrTypeInfo(addrType);
        const distKm = approxDistanceKm(refCenter.lat, refCenter.lng, lat, lng);
        const address = c.address || c.attributes?.Match_addr || '未知地址';
        const matchesRoad = roadName ? address.includes(roadName) : true;
        return {
            address,
            score,
            addrType: addrType || 'Unknown',
            typeLabel: typeInfo.label,
            typeRank: typeInfo.rank,
            isExactDoorplate: typeInfo.isExactDoorplate,
            matchesRoad,
            lat,
            lng,
            distKm,
            raw: c
        };
    });

    const deduped = [];
    valid.forEach(item => {
        const dup = deduped.find(d => d.address === item.address && approxDistanceKm(d.lat, d.lng, item.lat, item.lng) < 0.03);
        if (!dup) deduped.push(item);
        else if (item.typeRank > dup.typeRank || item.score > dup.score) Object.assign(dup, item);
    });

    // 若查詢包含明確路名且已有符合該路名的候選，排除無關的同名巷弄雜訊（如查「深溪路36巷」卻回傳「仁愛區36巷」）
    const filtered = (roadName && deduped.some(d => d.matchesRoad))
        ? deduped.filter(d => d.matchesRoad)
        : deduped;

    filtered.sort((a, b) => {
        if (roadName && a.matchesRoad !== b.matchesRoad) return a.matchesRoad ? -1 : 1;
        if (Math.abs(b.score - a.score) > 1.5) return b.score - a.score;
        if (b.typeRank !== a.typeRank) return b.typeRank - a.typeRank;
        if (b.score !== a.score) return b.score - a.score;
        return a.distKm - b.distKm;
    });

    return filtered;
}

function evaluateAddressCandidates(sortedCandidates, query, meta) {
    if (!sortedCandidates || sortedCandidates.length === 0) {
        return { action: 'NONE', candidates: [], reason: '查無台灣範圍內符合的地址（已自動過濾台灣境外結果）' };
    }

    if (meta && meta.relaxed) {
        const relaxedLabel = meta.relaxedQuery ? `「${meta.relaxedQuery}」` : '較寬鬆條件';
        return {
            action: 'LIST',
            candidates: sortedCandidates,
            reason: `查無精確符合，已放寬查詢為${relaxedLabel}，請從候選清單點選確認`
        };
    }

    const top = sortedCandidates[0];
    const hasDoorplateNum = /\d+\s*號/.test(toHalfWidthAscii(query || ''));
    const isHighConfidenceTop = top.score >= 95 && top.isExactDoorplate && hasDoorplateNum;

    if (!isHighConfidenceTop) {
        return {
            action: 'LIST',
            candidates: sortedCandidates,
            reason: !hasDoorplateNum
                ? '查詢為道路或地標層級，請從台灣候選清單點選目標位置'
                : `最佳候選為「${top.typeLabel}」（Score ${top.score}），非單一高吻合精確門牌，請點選確認`
        };
    }

    const competingFarCandidate = sortedCandidates.slice(1).find(c =>
        c.score >= 95 && c.typeRank >= 4 && approxDistanceKm(top.lat, top.lng, c.lat, c.lng) > 1.5
    );

    if (competingFarCandidate) {
        return {
            action: 'LIST',
            candidates: sortedCandidates,
            reason: '找到多筆不同行政區的同名高吻合門牌，請點選目標縣市地址（不自動亂飛）'
        };
    }

    return {
        action: 'LOCATE',
        selected: top,
        candidates: sortedCandidates,
        reason: '單一高吻合台灣精確門牌，已直接定位'
    };
}

function renderAddressCandidatesHtml(query, evaluation) {
    if (evaluation.action === 'NONE') {
        return `
            <div class="status-bento-card tone-danger">
                <div class="status-bento-head">
                    <span class="status-bento-title">❌ 查無台灣範圍內的符合門牌</span>
                    <span class="status-pill-tag">已攔截境外結果</span>
                </div>
                <div class="status-bento-msg">
                    「${escapeHtml(query)}」未找到位於台灣範圍（21.5~25.5°N, 119~122.5°E）的地址，系統已過濾境外結果且不移動地圖。
                </div>
            </div>
        `;
    }

    const isAuto = evaluation.action === 'LOCATE';
    const itemsHtml = evaluation.candidates.map((c, idx) => `
        <div class="candidate-bento-item js-address-candidate-item" data-idx="${idx}">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
                <span class="candidate-addr">${idx + 1}. ${escapeHtml(c.address)}</span>
                <span class="score-pill">Score ${Number(c.score).toFixed(1).replace(/\.0$/, '')}</span>
            </div>
            <div class="candidate-meta-line">
                <span>${escapeHtml(c.typeLabel)}</span>
                <code>${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}</code>
            </div>
        </div>
    `).join('');

    return `
        <div class="status-bento-card ${isAuto ? '' : 'tone-warn'}">
            <div class="status-bento-head">
                <span class="status-bento-title" style="${isAuto ? 'color:var(--accent-text);' : ''}">
                    ${isAuto ? `✅ 已定位高吻合門牌（共 ${evaluation.candidates.length} 筆）` : `📋 請選擇台灣候選地址（共 ${evaluation.candidates.length} 筆）`}
                </span>
            </div>
            <div class="status-bento-msg" style="font-size:0.8rem;">${escapeHtml(evaluation.reason)}</div>
            <div class="candidate-stack">${itemsHtml}</div>
        </div>
    `;
}

function performExternalLocation(lat, lon, query, fullName, addrTypeLabel, score, kindLabel) {
    const y = Number(lat);
    const x = Number(lon);
    if (typeof currentMap !== 'undefined' && currentMap && typeof L !== 'undefined') {
        if (!externalMarkerGroup) externalMarkerGroup = L.layerGroup().addTo(currentMap);
        else if (!currentMap.hasLayer(externalMarkerGroup)) externalMarkerGroup.addTo(currentMap);
        externalMarkerGroup.clearLayers();
        if (parcelLayerGroup) parcelLayerGroup.clearLayers();

        const shortTag = (fullName || query || '定位點').split(',')[0].slice(0, 18);
        const icon = createHaloPinIcon(shortTag);
        L.marker([y, x], { icon }).addTo(externalMarkerGroup);
        currentMap.flyTo([y, x], 19, { animate: true, duration: 1.4 });
    }

    const subParts = [];
    if (addrTypeLabel) subParts.push(addrTypeLabel);
    if (score !== undefined) subParts.push(`吻合度 ${score}`);

    presentActiveLocation({
        kind: kindLabel || '🏠 台灣門牌定位',
        title: fullName || query || '定位結果',
        subtitle: subParts.join(' · ') || (query && query !== fullName ? `查詢：${query}` : ''),
        query: query || fullName || '',
        lat: y,
        lng: x
    });
}

_globalScope.searchParcelLocation = searchParcelLocation;
_globalScope.openNlscSettings = openNlscSettings;

_globalScope.searchExternalAddress = async function (query, options) {
    if (!query) return null;
    if (isParcelQuery(query)) {
        return searchParcelLocation(query, options);
    }

    const opts = options || {};
    const fetcher = opts.fetchImpl || (typeof fetch === 'function' ? fetch.bind(_globalScope) : null);
    const normalizedQuery = normalizeAddressQuery(query);
    if (!normalizedQuery) return null;

    const center = opts.center || getEffectiveMapCenter();
    const apiUrl = buildArcGisGeocodeUrl(normalizedQuery, center, opts.distance);
    const container = typeof document !== 'undefined' ? document.getElementById('mapSearchResults') : null;

    if (isBrowserOffline(opts)) {
        const reason = '目前處於離線模式，無法線上查詢台灣門牌地址；請恢復網路後再試（座標轉換、台電圖號、收藏、歷史與已匯入圖資仍可離線使用）。';
        if (container) {
            container.innerHTML = `
                <div class="status-bento-card tone-warn">
                    <div class="status-bento-head">
                        <span class="status-bento-title">📡 離線模式：無法線上查詢門牌地址</span>
                        <span class="status-pill-tag">未連線</span>
                    </div>
                    <div class="status-bento-msg">${escapeHtml(reason)}</div>
                </div>
            `;
        }
        if (typeof window !== 'undefined' && window.innerWidth < 960) {
            switchWorkspaceTab('search', true);
        }
        notifyUser('離線中無法線上查詢門牌地址', 'info');
        return {
            url: apiUrl,
            normalizedQuery,
            offline: true,
            evaluation: { action: 'OFFLINE', candidates: [], reason }
        };
    }

    const fetchArcGisCandidates = async (qStr, c, dist) => {
        const u = buildArcGisGeocodeUrl(qStr, c, dist);
        const resp = await fetcher(u);
        const json = await resp.json();
        return Array.isArray(json?.candidates) ? json.candidates : [];
    };

    const runBatch = async (specs) => {
        const settled = await Promise.allSettled(specs.map(s => fetchArcGisCandidates(s.q, s.c, s.d)));
        let anyFulfilled = false;
        let lastErr = null;
        const merged = [];
        for (const r of settled) {
            if (r.status === 'fulfilled') {
                anyFulfilled = true;
                merged.push(...r.value);
            } else {
                lastErr = r.reason;
            }
        }
        if (!anyFulfilled && lastErr) throw lastErr;
        return merged;
    };

    notifyUser('正在檢索台灣門牌候選位置...', 'info');
    try {
        const hasTwCounty = hasTaiwanCountyPrefix(normalizedQuery);
        const hasExplicitCityOrCounty = hasTwCounty || /^[\u4e00-\u9fff]{2,3}[市縣]/.test(normalizedQuery);
        const sortCenter = hasExplicitCityOrCounty ? center : KEELUNG_SEARCH_CENTER;
        let strategyUsed = 'direct';
        let relaxed = false;
        let relaxedQuery = '';
        let sorted = [];

        if (hasExplicitCityOrCounty) {
            const raw = await fetchArcGisCandidates(normalizedQuery, center, opts.distance);
            sorted = filterAndSortTaiwanCandidates(raw, center, normalizedQuery);
            if (sorted.length === 0 && hasTwCounty) {
                for (const rq of buildRelaxedAddressQueries(normalizedQuery)) {
                    const relaxedRaw = await fetchArcGisCandidates(rq, center, opts.distance);
                    const relaxedSorted = filterAndSortTaiwanCandidates(relaxedRaw, center, rq);
                    if (relaxedSorted.length > 0) {
                        sorted = relaxedSorted;
                        relaxed = true;
                        relaxedQuery = rq;
                        strategyUsed = 'relaxed';
                        break;
                    }
                }
            }
        } else {
            // 策略 A（基隆市/新北市前綴）與策略 B（基隆中心 + 加大 distance）平行查詢
            strategyUsed = 'prefix+keelung_bias';
            const expandedDist = Math.max(Number(opts.distance) || 0, ARCGIS_EXPANDED_DISTANCE);
            const specs = [
                ...PREFERRED_JURISDICTION_PREFIXES.map(prefix => ({
                    q: `${prefix}${normalizedQuery}`,
                    c: KEELUNG_SEARCH_CENTER,
                    d: ARCGIS_DEFAULT_DISTANCE
                })),
                {
                    q: normalizedQuery,
                    c: KEELUNG_SEARCH_CENTER,
                    d: expandedDist
                }
            ];
            const mergedRaw = await runBatch(specs);
            sorted = filterAndSortTaiwanCandidates(mergedRaw, KEELUNG_SEARCH_CENTER, normalizedQuery);

            // 策略 C：仍無結果時放寬查詢（去巷弄號查路名+巷或純路名）
            if (sorted.length === 0) {
                for (const rq of buildRelaxedAddressQueries(normalizedQuery)) {
                    const relaxedSpecs = [
                        ...PREFERRED_JURISDICTION_PREFIXES.map(prefix => ({
                            q: `${prefix}${rq}`,
                            c: KEELUNG_SEARCH_CENTER,
                            d: ARCGIS_DEFAULT_DISTANCE
                        })),
                        {
                            q: rq,
                            c: KEELUNG_SEARCH_CENTER,
                            d: expandedDist
                        }
                    ];
                    const relaxedRaw = await runBatch(relaxedSpecs);
                    const relaxedSorted = filterAndSortTaiwanCandidates(relaxedRaw, KEELUNG_SEARCH_CENTER, rq);
                    if (relaxedSorted.length > 0) {
                        sorted = relaxedSorted;
                        relaxed = true;
                        relaxedQuery = rq;
                        strategyUsed = 'relaxed';
                        break;
                    }
                }
            }
        }

        const evaluation = evaluateAddressCandidates(sorted, normalizedQuery, { relaxed, relaxedQuery, strategyUsed });
        lastAddressCandidates = sorted.map(c => Object.assign({}, c, { query: normalizedQuery }));

        if (container) {
            container.innerHTML = renderAddressCandidatesHtml(normalizedQuery, evaluation);
        }

        if (evaluation.action === 'LOCATE' && evaluation.selected) {
            const s = evaluation.selected;
            performExternalLocation(s.lat, s.lng, normalizedQuery, s.address, s.typeLabel, s.score, '🏠 台灣門牌定位');
            notifyUser(`門牌定位成功：${s.address}`, 'success');
        } else if (evaluation.action === 'LIST') {
            notifyUser(`找到 ${sorted.length} 筆台灣候選地址，請點選確認`, 'info');
            if (typeof window !== 'undefined' && window.innerWidth < 960) {
                hideActiveLocationCard();
                switchWorkspaceTab('search', true);
            }
        } else {
            notifyUser('台灣範圍內查無符合門牌地址', 'error');
            if (typeof window !== 'undefined' && window.innerWidth < 960) {
                switchWorkspaceTab('search', true);
            }
        }
        return { url: apiUrl, normalizedQuery, strategyUsed, sortCenter, evaluation };
    } catch (error) {
        notifyUser('外部門牌搜尋服務連線失敗', 'error');
        return { url: apiUrl, normalizedQuery, error: error.message || String(error) };
    }
};

/* ============================================================================
 * 4. 統一搜尋入口 (Omni-Search) 與現場作業 UI 互動控制
 * ========================================================================== */

function locateCoordinateGuess(guess, rawInput) {
    performExternalLocation(
        guess.lat,
        guess.lng,
        rawInput || guess.value,
        guess.value,
        `自動辨識：${guess.label}`,
        undefined,
        `⚡ ${guess.label}`
    );
}

/* ============================================================================
 * 電桿桿號辨識 → 跳轉 TPCToMap（linspace.somee.com）
 * 該站無 CORS，僅做跳轉 + 複製桿號到剪貼簿，不直接呼叫其 API。
 * Branch 值於 2026-12-28 由 https://linspace.somee.com/TPCToMap/?Branch=Keelung
 * 頁面選單（a href="?Branch=..."）實際抓取，共 23 個區處。
 * ========================================================================== */
const TPC_POLE_SITE_URL = 'https://linspace.somee.com/TPCToMap/';
const TPC_POLE_BRANCH_STORAGE_KEY = 'nopower_tpc_branch';
const TPC_POLE_DEFAULT_BRANCH = 'Keelung';
const TPC_POLE_BRANCHES = [
    { value: 'Keelung', label: '基隆' }, { value: 'Taipei City', label: '北市' },
    { value: 'Taipei South', label: '北南' }, { value: 'Taipei North', label: '北北' },
    { value: 'Taipei West', label: '北西' }, { value: 'Taoyuan', label: '桃園' },
    { value: 'Hsinchu', label: '新竹' }, { value: 'Yilan', label: '宜蘭' },
    { value: 'Miaoli', label: '苗栗' }, { value: 'Taichung', label: '台中' },
    { value: 'Nantou', label: '南投' }, { value: 'Changhua', label: '彰化' },
    { value: 'Yunlin', label: '雲林' }, { value: 'Chiayi', label: '嘉義' },
    { value: 'Xinying', label: '新營' }, { value: 'Tainan', label: '台南' },
    { value: 'Kaohsiung', label: '高雄' }, { value: 'Fongshan', label: '鳳山' },
    { value: 'Pingtung', label: '屏東' }, { value: 'Hualien', label: '花蓮' },
    { value: 'Taitung', label: '台東' }, { value: 'Kinmen', label: '金門' },
    { value: 'Penghu', label: '澎湖' }
];

/**
 * 桿號格式（支援兩種常見寫法）：
 * 1. 既有英數字格式：中文線路名(1~10字) + 數字 + 英文字母 + (數字/字母組合)，
 *    例：中興48R1、深溪幹12A3、信義分5L、中興48R1A2。
 * 2. 含 # 格式：支援 線路名+#+數字、線路名+數字+#+數字、線路名+#+數字+英文字母、
 *    線路名+數字+#+數字+英文字母、線路名+數字+英文字母+#+數字（及選填支桿 -數字[字母]），
 *    例：中山高分#2、中興48#2、中山高分#2A、中山高分#2R1、中興#48R1、中山高分#2-1、中興48R#2。
 * 含 號/段/巷/弄/樓/衖/地號、以縣市區鄉鎮村里結尾，或純「中山路1」無 #/英文字母片段一律排除；
 * 並於 runOmniSearch 中排在地號與台電圖號/座標辨識之後。
 */
function normalizePoleNumber(rawInput) {
    return toHalfWidthAscii(String(rawInput || '')).replace(/\s+/g, '').toUpperCase();
}

function isPoleNumberQuery(rawInput) {
    const s = normalizePoleNumber(rawInput);
    if (!s || s.length > 24) return false;
    if (/[號段巷弄樓衖]|地號|[市縣區鄉鎮村里]$/.test(s)) return false;
    const legacyPoleRegex = /^[\u4e00-\u9fff]{1,10}\d{1,4}[A-Z]{1,3}\d{0,4}(?:[A-Z]{1,2}\d{0,4}){0,3}$/;
    const hashPoleRegex = /^[\u4e00-\u9fff]{1,10}(?:\d{1,4}(?:[A-Z]{1,3}\d{0,4}){0,2})?#\d{1,4}(?:[A-Z]{1,3}\d{0,4}){0,3}(?:-\d{1,4}[A-Z]{0,2})?$/;
    return legacyPoleRegex.test(s) || hashPoleRegex.test(s);
}

function getTpcPoleBranch(storageOverride) {
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    let v = null;
    try { v = store ? store.getItem(TPC_POLE_BRANCH_STORAGE_KEY) : null; } catch (e) { v = null; }
    return TPC_POLE_BRANCHES.some(b => b.value === v) ? v : TPC_POLE_DEFAULT_BRANCH;
}

function setTpcPoleBranch(value, storageOverride) {
    if (!TPC_POLE_BRANCHES.some(b => b.value === value)) return false;
    const store = storageOverride || (typeof localStorage !== 'undefined' ? localStorage : null);
    try { if (store) store.setItem(TPC_POLE_BRANCH_STORAGE_KEY, value); } catch (e) { /* ignore */ }
    return true;
}

function buildTpcPoleUrl(branch) {
    const b = TPC_POLE_BRANCHES.some(x => x.value === branch) ? branch : TPC_POLE_DEFAULT_BRANCH;
    return `${TPC_POLE_SITE_URL}?Branch=${encodeURIComponent(b)}`;
}

function buildPoleCardHtml(poleNo, branch) {
    const opts = TPC_POLE_BRANCHES.map(b =>
        `<option value="${escapeHtml(b.value)}"${b.value === branch ? ' selected' : ''}>${escapeHtml(b.label)}（${escapeHtml(b.value)}）</option>`
    ).join('');
    return `
        <div class="status-bento-card">
            <div class="status-bento-head">
                <span class="status-bento-title" style="color:var(--accent-text);">🔌 辨識為台電電桿桿號</span>
                <span class="status-pill-tag" style="color:var(--accent-text);">外站跳轉</span>
            </div>
            <div style="font-size:1.3rem; font-weight:800; letter-spacing:0.02em;">${escapeHtml(poleNo)}</div>
            <label style="font-size:0.82rem; color:var(--text-secondary); display:flex; gap:8px; align-items:center;">
                區處
                <select class="js-pole-branch-select" style="flex:1; padding:6px 8px; border-radius:10px; font-size:0.9rem;">${opts}</select>
            </label>
            <a href="${escapeHtml(buildTpcPoleUrl(branch))}" target="_blank" rel="noopener noreferrer"
               class="btn-lime full-width-cta js-pole-jump-btn" data-pole="${escapeHtml(poleNo)}" style="text-decoration:none; text-align:center;">
                複製桿號並開啟 TPCToMap 查詢 ↗
            </a>
            <div class="js-pole-copy-status" style="font-size:0.78rem; color:var(--text-secondary); line-height:1.5;">
                點按鈕會先把桿號複製到剪貼簿，於新分頁的「輸入桿號或圖號座標」欄位貼上即可。本工具不直接呼叫該站 API（該站無 CORS）。
            </div>
        </div>
    `;
}

function copyPoleNumberWithFallback(poleNo, statusEl) {
    const fail = () => {
        const msg = `無法自動複製，請手動複製桿號：${poleNo}`;
        if (statusEl) statusEl.innerHTML = `⚠️ 無法自動複製到剪貼簿，請長按/選取手動複製：<b style="user-select:all;">${escapeHtml(poleNo)}</b>`;
        notifyUser(msg, 'error');
        return false;
    };
    const ok = () => {
        if (statusEl) statusEl.innerHTML = `✅ 已複製桿號 <b>${escapeHtml(poleNo)}</b>，請在新分頁貼上查詢。`;
        notifyUser(`已複製桿號：${poleNo}`, 'success');
        return true;
    };
    const legacyCopy = () => {
        try {
            const ta = document.createElement('textarea');
            ta.value = poleNo;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const done = document.execCommand && document.execCommand('copy');
            document.body.removeChild(ta);
            return done ? ok() : fail();
        } catch (e) { return fail(); }
    };
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(poleNo).then(ok).catch(legacyCopy);
    }
    return Promise.resolve(legacyCopy());
}

function showPoleNumberCard(rawInput) {
    const poleNo = normalizePoleNumber(rawInput);
    const container = typeof document !== 'undefined' ? document.getElementById('mapSearchResults') : null;
    if (container) container.innerHTML = buildPoleCardHtml(poleNo, getTpcPoleBranch());
    if (typeof window !== 'undefined' && window.innerWidth < 960) switchWorkspaceTab('search', true);
    notifyUser(`已辨識桿號 ${poleNo}，可複製並跳轉 TPCToMap 查詢`, 'info');
    return { ok: true, type: 'POLE', poleNo, url: buildTpcPoleUrl(getTpcPoleBranch()) };
}

async function runOmniSearch(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) {
        notifyUser('請輸入地號、門牌、台電圖號或座標', 'info');
        return;
    }

    // 1. 地號優先攔截（絕不送 ArcGIS）
    if (isParcelQuery(q)) {
        _globalScope.executeSearch(q);
        return searchParcelLocation(q);
    }

    // 2. 台電圖號 / WGS84 / TM2 座標智慧辨識（優先於桿號，確保圖號/座標不被搶走）
    if (typeof guessCoordinateSystem === 'function') {
        const guess = guessCoordinateSystem(q);
        if (guess) {
            _globalScope.executeSearch(q);
            locateCoordinateGuess(guess, q);
            notifyUser(`已定位${guess.label}：${guess.value}`, 'success');
            return guess;
        }
    }

    // 3. 台電電桿桿號（如 中山高分#2、中興48R1）→ 跳轉 TPCToMap，不送 ArcGIS
    if (isPoleNumberQuery(q)) {
        return showPoleNumberCard(q);
    }

    // 4. 先檢索本機已匯入之 Excel / 自訂圖資點位
    _globalScope.executeSearch(q);
    if (_globalScope.currentSearchResults && _globalScope.currentSearchResults.length > 0) {
        notifyUser(`於已匯入圖資找到 ${_globalScope.currentSearchResults.length} 筆結果`, 'success');
        if (typeof window !== 'undefined' && window.innerWidth < 960) {
            switchWorkspaceTab('search', true);
        }
        return _globalScope.currentSearchResults;
    }

    // 5. 走台灣範圍過濾版門牌檢索
    return _globalScope.searchExternalAddress(q);
}

_globalScope.runOmniSearch = runOmniSearch;

_globalScope.executeSearch = function (keyword) {
    const container = typeof document !== 'undefined' ? document.getElementById('mapSearchResults') : null;
    const clearBtn = typeof document !== 'undefined' ? document.getElementById('btnClearSearch') : null;
    if (clearBtn) clearBtn.classList.toggle('hidden', !keyword);

    if (!keyword) {
        if (container) {
            container.innerHTML = `
                <div class="empty-bento">
                    <div class="empty-bento-title">單一入口智慧辨識</div>
                    <p class="empty-bento-sub">直接於上方輸入<strong>地籍地號</strong>、<strong>門牌地址</strong>、<strong>台電圖號</strong>或<strong>經緯度 / TM2</strong>，按下「定位」即可查詢。</p>
                </div>`;
        }
        return;
    }

    const useStar = typeof document !== 'undefined' ? document.getElementById('chkStarMatch')?.checked : false;
    const usePhonetic = typeof document !== 'undefined' ? document.getElementById('chkPhoneticMatch')?.checked : false;
    const searchKey = normalizeText(keyword);
    const queryPhonetic = (usePhonetic && typeof pinyinPro !== 'undefined')
        ? pinyinPro.pinyin(searchKey, { toneType: 'none', type: 'array' }).join('')
        : null;

    const results = (_globalScope.allMapPoints || []).filter(p => {
        if (!p.rowData || !Array.isArray(p.rowData)) return false;
        return p.rowData.some(val => {
            const normVal = normalizeText(String(val || ''));
            if (usePhonetic && queryPhonetic && typeof pinyinPro !== 'undefined') {
                const valPhonetic = pinyinPro.pinyin(String(val || ''), { toneType: 'none', type: 'array' }).join('');
                if (fuzzyMatch(valPhonetic, queryPhonetic, useStar)) return true;
            }
            return fuzzyMatch(normVal, searchKey, useStar);
        });
    });

    _globalScope.currentSearchResults = results;
    _globalScope.renderSearchResults_Addon(results, keyword);
};

_globalScope.renderSearchResults_Addon = function (results, query) {
    const container = typeof document !== 'undefined' ? document.getElementById('mapSearchResults') : null;
    if (!container || !results) return;

    const parcelDetected = isParcelQuery(query);
    let topCardHtml = '';

    if (parcelDetected) {
        const parsedParcel = parseParcelInput(query);
        topCardHtml = buildParcelStatusCardHtml(parsedParcel, null);
    } else {
        const smartGuess = typeof guessCoordinateSystem !== 'undefined' ? guessCoordinateSystem(query) : null;
        if (smartGuess) {
            topCardHtml = `
                <div class="status-bento-card">
                    <div class="status-bento-head">
                        <span class="status-bento-title" style="color:var(--accent-text);">⚡ 辨識為${escapeHtml(smartGuess.label)}</span>
                        <span class="status-pill-tag" style="color:var(--accent-text);">AUTO</span>
                    </div>
                    <div style="font-family:var(--font-mono); font-size:1.15rem; font-weight:800;">${escapeHtml(smartGuess.value)}</div>
                    <div style="display:flex; gap:8px;">
                        <button type="button" class="btn-lime btn-sm-pill js-locate-smart-guess" data-raw="${escapeHtml(query)}" style="flex:1;">直接定位</button>
                        <button type="button" class="btn-outline-pill js-save-smart-btn" data-label="${escapeHtml(smartGuess.value)}" data-lat="${smartGuess.lat}" data-lng="${smartGuess.lng}" style="flex:1; font-size:0.82rem; padding:7px 10px;">加入自訂圖層</button>
                    </div>
                </div>
            `;
        }
    }

    if (results.length === 0) {
        if (parcelDetected) {
            container.innerHTML = topCardHtml;
            return;
        }
        const totalCount = _globalScope.allMapPoints ? _globalScope.allMapPoints.length : 0;
        container.innerHTML = topCardHtml + `
            <div class="empty-bento">
                <p class="empty-bento-sub" style="margin-bottom:12px;">
                    已匯入之 ${totalCount.toLocaleString()} 筆圖資中無「${escapeHtml(query)}」
                </p>
                <button type="button" class="btn-lime full-width-cta js-external-addr-btn" data-query="${escapeHtml(query)}">
                    🏠 查詢台灣門牌地址定位
                </button>
            </div>`;
        return;
    }

    const externalActionBtn = parcelDetected
        ? ''
        : `<button type="button" class="btn-ghost-pill js-external-addr-btn" data-query="${escapeHtml(query)}">另查台灣門牌</button>`;

    let html = topCardHtml + `<div style="display:flex; justify-content:space-between; align-items:center; font-size:0.78rem; color:var(--text-muted); padding:2px 4px;"><span>命中 ${results.length} 筆匯入圖資</span>${externalActionBtn}</div>`;

    results.slice(0, 100).forEach((p) => {
        let displayTitle = '未命名';
        let displayAddress = '';

        if (p.headers && p.rowData) {
            let nameIdx = -1, addrIdx = -1;
            p.headers.forEach((h, i) => {
                const head = String(h);
                if ((head.includes('名稱') || head.includes('姓名') || head.includes('標題') || head.includes('用戶') || head.includes('桿號') || head.includes('編號') || head.includes('戶名')) && !head.includes('地址')) nameIdx = i;
                if (head.includes('地址') || head.includes('路名') || head.includes('備註')) addrIdx = i;
            });
            displayTitle = String(p.rowData[nameIdx !== -1 ? nameIdx : 0] || '未命名').trim();
            displayAddress = String(p.rowData[addrIdx !== -1 ? addrIdx : 1] || '').trim();
        } else if (p.title) {
            displayTitle = p.title;
            displayAddress = p.note || '';
        }

        const lat = Number(p.lat), lng = Number(p.lng);
        const fileName = p.filename || '原始圖資';

        html += `
            <div class="search-result-item js-local-result-item" data-lat="${lat}" data-lng="${lng}" data-title="${escapeHtml(displayTitle)}" data-sub="${escapeHtml(displayAddress || fileName)}">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:2px;">
                    <span style="font-weight:800; font-size:0.98rem;">${escapeHtml(displayTitle)}</span>
                    <span class="meta-tag">${escapeHtml(fileName)}</span>
                </div>
                ${displayAddress && displayAddress !== displayTitle ? `<div style="font-size:0.82rem; color:var(--text-secondary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(displayAddress)}</div>` : ''}
                <div style="font-size:0.75rem; color:var(--text-muted); font-family:var(--font-mono); margin-top:3px;">${lat.toFixed(6)}, ${lng.toFixed(6)}</div>
            </div>`;
    });
    container.innerHTML = html;
};

_globalScope.focusSearchResult_Addon = function (lat, lng, title, subtitle) {
    if (typeof currentMap !== 'undefined' && currentMap) {
        currentMap.flyTo([lat, lng], 19, { animate: true, duration: 1.4 });
        (_globalScope.allMapPoints || []).forEach(p => {
            if (Math.abs(p.lat - lat) < 0.0000001 && p.marker) {
                setTimeout(() => p.marker.openTooltip(), 450);
            }
        });
    }
    presentActiveLocation({
        kind: '📄 匯入圖資點位',
        title: title || '圖資點位',
        subtitle: subtitle || '',
        query: title || '',
        lat,
        lng
    });
};

/* ============================================================================
 * 側欄分頁、右側單手快速圖層切換、收藏列表渲染與首次引導
 * ========================================================================== */

const PANE_TITLES = {
    search: '搜尋與定位結果',
    saved: '收藏點位與查詢紀錄',
    converter: '座標系統轉換工具',
    layers: '圖層控制與 Excel 批次處理'
};

function switchWorkspaceTab(tabKey, openMobileDrawer) {
    if (typeof document === 'undefined') return;
    const targetPaneId = 'wsPane' + tabKey.charAt(0).toUpperCase() + tabKey.slice(1);
    document.querySelectorAll('.ws-pill').forEach(btn => {
        const active = btn.getAttribute('data-ws-tab') === tabKey;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.ws-pane').forEach(pane => {
        pane.classList.toggle('active', pane.id === targetPaneId);
    });
    const titleEl = document.getElementById('mobileDrawerTitle');
    if (titleEl && PANE_TITLES[tabKey]) titleEl.textContent = PANE_TITLES[tabKey];

    if (tabKey === 'saved') renderSavedPaneUI();
    if (openMobileDrawer && typeof window !== 'undefined' && window.innerWidth < 960) {
        window.setWorkspacePanelCollapsed?.(false, { skipRestoreDrawer: true });
        document.body.classList.add('mobile-drawer-open');
    }
}

let _nlscTileFallbackActive = false;

function setActiveBaseLayer(layerName) {
    if (typeof currentMap === 'undefined' || !currentMap || !_globalScope.appBaseLayers) return;
    const effectiveName = (layerName === '國土測繪通用電子地圖' && _nlscTileFallbackActive && _globalScope.appBaseLayers['Google 街道圖'])
        ? 'Google 街道圖'
        : layerName;
    const target = _globalScope.appBaseLayers[effectiveName];
    if (!target) return;

    Object.values(_globalScope.appBaseLayers).forEach(layer => {
        if (currentMap.hasLayer(layer) && layer !== target) currentMap.removeLayer(layer);
    });
    if (!currentMap.hasLayer(target)) target.addTo(currentMap);

    const isSat = effectiveName.includes('衛星') || effectiveName.includes('混合');
    const isEmapBtn = layerName === '國土測繪通用電子地圖' || effectiveName === 'Google 街道圖';
    document.getElementById('btnQuickEmap')?.classList.toggle('active', isEmapBtn && !isSat);
    document.getElementById('btnQuickSat')?.classList.toggle('active', isSat);
    document.querySelectorAll('.layer-matrix-btn').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-base-layer') === effectiveName);
    });
}
if (typeof window !== 'undefined') {
    window.setActiveBaseLayer = setActiveBaseLayer;
}

function toggleOverlayGroup(groupKey) {
    if (typeof currentMap === 'undefined' || !currentMap || !_globalScope.appOverlayLayers) return;
    const overlays = _globalScope.appOverlayLayers;

    if (groupKey === 'cadastral') {
        const cadas = overlays['地籍圖(需放大至街道層級)'];
        const sect = overlays['段籍圖(需放大)'];
        if (!cadas) return;
        const turningOn = !currentMap.hasLayer(cadas);
        if (turningOn) {
            cadas.addTo(currentMap);
            if (sect && !currentMap.hasLayer(sect)) sect.addTo(currentMap);
            if (currentMap.getZoom() < 16) currentMap.setZoom(16);
            notifyUser('已開啟國土測繪地籍圖與段籍圖層', 'success');
        } else {
            currentMap.removeLayer(cadas);
            if (sect && currentMap.hasLayer(sect)) currentMap.removeLayer(sect);
            notifyUser('已關閉地籍圖層', 'info');
        }
        document.getElementById('btnQuickCadas')?.classList.toggle('active', turningOn);
        document.querySelector('[data-overlay-toggle="cadastral"]')?.classList.toggle('active', turningOn);
    } else if (groupKey === 'taipower') {
        const grid = overlays['圖幅格線(台電圖號)'];
        const cross = overlays['十字細線(圖號中線)'];
        if (!grid) return;
        const turningOn = !currentMap.hasLayer(grid);
        if (turningOn) {
            grid.addTo(currentMap);
            if (cross && !currentMap.hasLayer(cross)) cross.addTo(currentMap);
            if (currentMap.getZoom() < 15) currentMap.setZoom(15);
            notifyUser('已開啟台電圖號圖幅格線', 'success');
        } else {
            currentMap.removeLayer(grid);
            if (cross && currentMap.hasLayer(cross)) currentMap.removeLayer(cross);
            notifyUser('已關閉台電圖號格線', 'info');
        }
        document.getElementById('btnQuickGrid')?.classList.toggle('active', turningOn);
        document.querySelector('[data-overlay-toggle="taipower"]')?.classList.toggle('active', turningOn);
    }
}

function renderSavedPaneUI() {
    if (typeof document === 'undefined') return;
    const favContainer = document.getElementById('fieldFavoritesList');
    const histContainer = document.getElementById('fieldHistoryList');
    const favBadge = document.getElementById('favCountBadge');

    const favs = getFieldFavorites();
    if (favBadge) favBadge.textContent = `${favs.length} 筆`;

    if (favContainer) {
        if (!favs.length) {
            favContainer.innerHTML = '<div class="empty-inline">尚無收藏點位，定位後點選卡片「☆ 收藏」即可儲存。</div>';
        } else {
            favContainer.innerHTML = favs.map((f, i) => `
                <div class="saved-bento-row">
                    <div class="saved-row-main js-jump-saved" data-source="fav" data-idx="${i}">
                        <div class="saved-row-title">★ ${escapeHtml(f.title)}</div>
                        <div class="saved-row-sub">${escapeHtml(f.taipower ? `${f.taipower} · ` : '')}${escapeHtml(f.wgs84)}</div>
                    </div>
                    <div class="saved-row-actions">
                        <button type="button" class="btn-ghost-pill nav-only-btn js-nav-saved-origin" data-source="fav" data-idx="${i}" title="設為導航起點">起</button>
                        <button type="button" class="btn-ghost-pill nav-only-btn js-nav-saved" data-source="fav" data-idx="${i}" title="設為導航終點">終</button>
                        <button type="button" class="btn-ghost-pill js-share-saved" data-source="fav" data-idx="${i}" title="複製分享連結">🔗</button>
                        <button type="button" class="btn-ghost-pill js-remove-fav" data-idx="${i}" title="移除收藏">✕</button>
                    </div>
                </div>
            `).join('');
        }
    }

    const hist = getFieldHistory();
    if (histContainer) {
        if (!hist.length) {
            histContainer.innerHTML = '<div class="empty-inline">尚無最近查詢紀錄。</div>';
        } else {
            histContainer.innerHTML = hist.map((h, i) => `
                <div class="saved-bento-row">
                    <div class="saved-row-main js-jump-saved" data-source="hist" data-idx="${i}">
                        <div class="saved-row-title">${escapeHtml(h.title)}</div>
                        <div class="saved-row-sub">${escapeHtml(h.time || '')} · ${escapeHtml(h.taipower || h.wgs84)}</div>
                    </div>
                    <div class="saved-row-actions">
                        <button type="button" class="btn-ghost-pill js-share-saved" data-source="hist" data-idx="${i}" title="複製分享連結">🔗</button>
                    </div>
                </div>
            `).join('');
        }
    }
}

function initQuickGuide(hasDeepLink) {
    if (typeof document === 'undefined') return;
    const modal = document.getElementById('quickGuideModal');
    if (!modal) return;

    const dismissGuide = () => {
        modal.classList.add('hidden');
        try { localStorage.setItem(NLSC_STORAGE_KEYS.GUIDE_SEEN, '1'); } catch (e) {}
    };

    document.getElementById('btnOpenGuide')?.addEventListener('click', () => {
        modal.classList.remove('hidden');
    });
    document.getElementById('btnCloseGuideTop')?.addEventListener('click', dismissGuide);
    document.getElementById('btnDismissGuide')?.addEventListener('click', dismissGuide);
    modal.addEventListener('click', e => {
        if (e.target === modal) dismissGuide();
    });

    modal.querySelectorAll('[data-guide-sample]').forEach(btn => {
        btn.addEventListener('click', () => {
            const sample = btn.getAttribute('data-guide-sample') || '';
            dismissGuide();
            const inp = document.getElementById('mapSearchInput');
            if (inp) inp.value = sample;
            runOmniSearch(sample);
        });
    });

    let seen = false;
    try { seen = localStorage.getItem(NLSC_STORAGE_KEYS.GUIDE_SEEN) === '1'; } catch (e) {}
    if (!seen && !hasDeepLink) {
        modal.classList.remove('hidden');
    }
}

function handleUrlDeepLink() {
    if (typeof window === 'undefined') return false;
    const parsed = parseShareUrlParams(window.location.search);
    if (!parsed) return false;

    const inp = typeof document !== 'undefined' ? document.getElementById('mapSearchInput') : null;
    if (inp && (parsed.query || parsed.label)) {
        inp.value = parsed.query || parsed.label;
    }

    setTimeout(() => {
        if (parsed.hasCoords) {
            if (typeof currentMap !== 'undefined' && currentMap && typeof L !== 'undefined') {
                if (!externalMarkerGroup) externalMarkerGroup = L.layerGroup().addTo(currentMap);
                externalMarkerGroup.clearLayers();
                L.marker([parsed.lat, parsed.lng], {
                    icon: createHaloPinIcon((parsed.label || '分享定位').slice(0, 18))
                }).addTo(externalMarkerGroup);
                currentMap.setView([parsed.lat, parsed.lng], parsed.zoom || 19);
            }
            presentActiveLocation({
                kind: '🔗 同事分享定位',
                title: parsed.label,
                subtitle: parsed.query && parsed.query !== parsed.label ? `原始查詢：${parsed.query}` : '由分享連結直接開啟定位',
                query: parsed.query || parsed.label,
                lat: parsed.lat,
                lng: parsed.lng,
                zoom: parsed.zoom || 19
            }, { skipUrlSync: true });
            notifyUser(`已直接定位至分享位置：${parsed.label}`, 'success');
        } else if (parsed.query) {
            runOmniSearch(parsed.query);
        }
    }, 250);

    return true;
}

function handleActiveCardDelegation(e) {
    const copyBtn = e.target.closest('.js-copy-coord');
    if (copyBtn) {
        safeCopyText(copyBtn.getAttribute('data-copy') || '', copyBtn.getAttribute('data-label') || '');
        return true;
    }

    const favBtn = e.target.closest('.js-toggle-fav-active');
    if (favBtn && activeLocationState) {
        const res = toggleFieldFavorite(activeLocationState);
        presentActiveLocation(activeLocationState, { skipHistory: true, skipUrlSync: true, keepMobileDrawer: true });
        notifyUser(res.added ? '★ 已加入現場收藏（存於本機）' : '已取消收藏', 'success');
        return true;
    }

    const shareBtn = e.target.closest('.js-share-active-link');
    if (shareBtn && activeLocationState) {
        const url = buildShareUrl(window.location.href, activeLocationState);
        safeCopyText(url, '分享連結');
        return true;
    }

    const navBtn = e.target.closest('.js-set-nav-target');
    if (navBtn && activeLocationState && typeof window !== 'undefined' && window.NoPowerNav) {
        window.NoPowerNav.setTarget(activeLocationState.lat, activeLocationState.lng, activeLocationState.title || activeLocationState.query || '導航目標');
        notifyUser('已設為步行導航目標', 'success');
        return true;
    }

    const closeBtn = e.target.closest('.js-close-hero-card');
    if (closeBtn) {
        hideActiveLocationCard();
        return true;
    }

    return false;
}

function initSearchAddonDOM() {
    if (typeof document === 'undefined') return;

    // 1. 初始化主題 (跟隨 prefers-color-scheme 或 localStorage)
    applyTheme(resolveActiveTheme(), false);
    if (typeof window !== 'undefined' && window.matchMedia) {
        const mq = window.matchMedia('(prefers-color-scheme: light)');
        if (mq.addEventListener) {
            mq.addEventListener('change', (ev) => {
                let hasSaved = false;
                try { hasSaved = Boolean(localStorage.getItem(NLSC_STORAGE_KEYS.THEME)); } catch (e) {}
                if (!hasSaved) applyTheme(ev.matches ? 'light' : 'dark', false);
            });
        }
    }

    const closeMoreMenu = () => {
        document.getElementById('wsMoreMenu')?.classList.add('hidden');
        document.getElementById('mapSidebar')?.classList.remove('more-menu-open');
        document.getElementById('btnMoreMenu')?.setAttribute('aria-expanded', 'false');
    };

    document.getElementById('btnMoreMenu')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const menu = document.getElementById('wsMoreMenu');
        const btn = document.getElementById('btnMoreMenu');
        const sidebar = document.getElementById('mapSidebar');
        if (!menu || !btn) return;
        const willOpen = menu.classList.contains('hidden');
        menu.classList.toggle('hidden', !willOpen);
        sidebar?.classList.toggle('more-menu-open', willOpen);
        btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });

    document.addEventListener('click', (e) => {
        if (!e.target.closest('#wsMoreMenuWrap')) {
            closeMoreMenu();
        }
    });

    document.addEventListener('keydown', (e) => {
        const menu = document.getElementById('wsMoreMenu');
        if (e.key === 'Escape' && menu && !menu.classList.contains('hidden')) {
            closeMoreMenu();
        }
    });

    document.getElementById('btnOpenGuide')?.addEventListener('click', () => {
        closeMoreMenu();
    });

    document.getElementById('btnMenuConverter')?.addEventListener('click', () => {
        closeMoreMenu();
        switchWorkspaceTab('converter', true);
    });

    document.getElementById('btnThemeToggle')?.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme') || 'dark';
        const next = applyTheme(cur === 'dark' ? 'light' : 'dark', true);
        notifyUser(next === 'light' ? '已切換為淺色戶外高對比主題' : '已切換為深色石墨主題', 'info');
    });

    // 2. 初始化 NLSC API 設定與收藏列表
    refreshNlscConfigUI();
    renderSavedPaneUI();

    document.getElementById('btnSaveNlscConfig')?.addEventListener('click', () => {
        const keyVal = document.getElementById('nlscApiKeyInput')?.value || '';
        const epVal = document.getElementById('nlscEndpointInput')?.value || '';
        saveNlscConfig(keyVal, epVal);
        notifyUser('已儲存 NLSC 地籍 API 設定（本機 localStorage）', 'success');
    });

    document.getElementById('btnResetNlscConfig')?.addEventListener('click', () => {
        saveNlscConfig('', '');
        const keyEl = document.getElementById('nlscApiKeyInput');
        const epEl = document.getElementById('nlscEndpointInput');
        if (keyEl) keyEl.value = '';
        if (epEl) epEl.value = '';
        notifyUser('已重設為預設國土測繪 Endpoint 並清除本機 Key', 'info');
    });

    // 3. 側欄分頁與手機抽屜控制
    document.querySelectorAll('.ws-pill').forEach(pill => {
        pill.addEventListener('click', () => {
            const tabKey = pill.getAttribute('data-ws-tab') || 'search';
            const isMobile = window.innerWidth < 960;
            const alreadyActive = pill.classList.contains('active') && document.body.classList.contains('mobile-drawer-open');
            if (isMobile && alreadyActive) {
                document.body.classList.remove('mobile-drawer-open');
            } else {
                switchWorkspaceTab(tabKey, true);
            }
        });
    });

    document.getElementById('btnCloseMobileDrawer')?.addEventListener('click', () => {
        window.clearSidebarDrawerRestore?.();
        document.body.classList.remove('mobile-drawer-open');
    });

    document.getElementById('btnToggleSheetSize')?.addEventListener('click', () => {
        document.getElementById('mobileBottomSheet')?.classList.toggle('sheet-minimized');
    });

    // 相容 app.js 單筆轉換「在地圖上定位」按鈕點擊 #tabMap
    document.getElementById('tabMap')?.addEventListener('click', () => {
        document.body.classList.remove('mobile-drawer-open');
        const inp = document.getElementById('singleInput')?.value?.trim();
        const sys = document.getElementById('inputSystem')?.value;
        if (inp && sys && typeof convertAny === 'function') {
            const r = convertAny(inp, sys);
            if (r && !r.error && Number.isFinite(r.lat) && Number.isFinite(r.lng)) {
                presentActiveLocation({
                    kind: '🔄 座標轉換定位',
                    title: inp,
                    subtitle: `來源系統：${sys}`,
                    query: inp,
                    lat: r.lat,
                    lng: r.lng
                });
            }
        }
    });

    // 監測國土測繪 WMTS 圖磚（若作業系統/瀏覽器缺少台灣政府 GPKI 憑證導致圖磚失敗，自動無縫切換至 Google 街道圖）
    setTimeout(() => {
        const emap = _globalScope.appBaseLayers?.['國土測繪通用電子地圖'];
        const gStreet = _globalScope.appBaseLayers?.['Google 街道圖'];
        if (emap && gStreet && typeof currentMap !== 'undefined' && currentMap) {
            let loadedAny = false;
            let errCount = 0;
            emap.on('tileload', () => { loadedAny = true; });
            emap.on('tileerror', () => {
                if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
                errCount++;
                if (!loadedAny && errCount >= 2 && !_nlscTileFallbackActive) {
                    _nlscTileFallbackActive = true;
                    if (currentMap.hasLayer(emap)) {
                        setActiveBaseLayer('國土測繪通用電子地圖');
                    }
                }
            });
        }
    }, 350);

    // 4. 右側 GPS 定位按鈕（底圖切換統一由左下 Leaflet 圖層控制操作，底層 setActiveBaseLayer / toggleOverlayGroup 保留供導航等功能呼叫）
    document.getElementById('btnQuickGps')?.addEventListener('click', () => {
        if (!navigator.geolocation) {
            notifyUser('此瀏覽器不支援 GPS 定位', 'error');
            return;
        }
        notifyUser('正在取得目前 GPS 位置...', 'info');
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                performExternalLocation(pos.coords.latitude, pos.coords.longitude, 'GPS目前位置', '目前所在 GPS 位置', `精度 ±${Math.round(pos.coords.accuracy)}m`, undefined, '🎯 現場 GPS 定位');
                notifyUser('已定位至目前 GPS 位置', 'success');
            },
            () => notifyUser('無法取得 GPS 位置（請確認瀏覽器定位權限）', 'error'),
            { enableHighAccuracy: true, timeout: 10000 }
        );
    });

    document.querySelectorAll('.layer-matrix-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const name = btn.getAttribute('data-base-layer');
            if (name) setActiveBaseLayer(name);
        });
    });

    document.querySelectorAll('.overlay-matrix-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const key = btn.getAttribute('data-overlay-toggle');
            if (key) toggleOverlayGroup(key);
        });
    });

    document.getElementById('clearMapBtn')?.addEventListener('click', () => {
        if (externalMarkerGroup) externalMarkerGroup.clearLayers();
        if (parcelLayerGroup) parcelLayerGroup.clearLayers();
        hideActiveLocationCard();
    });

    // 5. 頂部統一大搜尋框、範例膠囊與事件委派
    const searchInput = document.getElementById('mapSearchInput');
    if (searchInput) {
        if (typeof handleMapSearch === 'function') {
            searchInput.removeEventListener('input', handleMapSearch);
        }
        searchInput.oninput = function (e) {
            clearTimeout(_globalScope.searchTimeout);
            const val = e.target.value.trim();
            document.getElementById('btnClearSearch')?.classList.toggle('hidden', !val);
            _globalScope.searchTimeout = setTimeout(() => {
                _globalScope.executeSearch(val);
            }, 260);
        };

        searchInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') {
                e.preventDefault();
                clearTimeout(_globalScope.searchTimeout);
                runOmniSearch(searchInput.value);
            }
        });
    }

    document.getElementById('btnOmniSubmit')?.addEventListener('click', () => {
        clearTimeout(_globalScope.searchTimeout);
        runOmniSearch(searchInput?.value || '');
    });

    document.getElementById('btnClearSearch')?.addEventListener('click', () => {
        if (searchInput) {
            searchInput.value = '';
            searchInput.focus();
        }
        _globalScope.executeSearch('');
    });

    // Hero Card 事件委派（桌機側欄插槽 + 手機底部滑出卡片）
    document.getElementById('desktopActiveCardSlot')?.addEventListener('click', handleActiveCardDelegation);
    document.getElementById('mobileBottomSheetBody')?.addEventListener('click', handleActiveCardDelegation);

    // 收藏與歷史清單事件委派
    document.getElementById('btnClearFieldHistory')?.addEventListener('click', () => {
        writeJsonStorage(NLSC_STORAGE_KEYS.HISTORY, []);
        renderSavedPaneUI();
        notifyUser('已清除最近查詢紀錄', 'info');
    });

    document.getElementById('wsPaneSaved')?.addEventListener('click', (e) => {
        const jumpEl = e.target.closest('.js-jump-saved');
        if (jumpEl) {
            const src = jumpEl.getAttribute('data-source');
            const idx = parseInt(jumpEl.getAttribute('data-idx'), 10);
            const item = src === 'fav' ? getFieldFavorites()[idx] : getFieldHistory()[idx];
            if (item) {
                performExternalLocation(item.lat, item.lng, item.query, item.title, item.kind, undefined, item.kind || '⭐ 已存點位');
            }
            return;
        }
        const navSavedOriginEl = e.target.closest('.js-nav-saved-origin');
        if (navSavedOriginEl && typeof window !== 'undefined' && window.NoPowerNav) {
            const src = navSavedOriginEl.getAttribute('data-source');
            const idx = parseInt(navSavedOriginEl.getAttribute('data-idx'), 10);
            const item = src === 'fav' ? getFieldFavorites()[idx] : getFieldHistory()[idx];
            if (item) {
                window.NoPowerNav.setOrigin(item.lat, item.lng, item.title || item.query || '收藏起點');
                document.body.classList.remove('mobile-drawer-open');
                notifyUser('已將收藏點設為導航起點', 'success');
            }
            return;
        }
        const navSavedEl = e.target.closest('.js-nav-saved');
        if (navSavedEl && typeof window !== 'undefined' && window.NoPowerNav) {
            const src = navSavedEl.getAttribute('data-source');
            const idx = parseInt(navSavedEl.getAttribute('data-idx'), 10);
            const item = src === 'fav' ? getFieldFavorites()[idx] : getFieldHistory()[idx];
            if (item) {
                window.NoPowerNav.setTarget(item.lat, item.lng, item.title || item.query || '收藏目標');
                document.body.classList.remove('mobile-drawer-open');
                notifyUser('已將收藏點設為步行導航目標', 'success');
            }
            return;
        }
        const shareEl = e.target.closest('.js-share-saved');
        if (shareEl) {
            const src = shareEl.getAttribute('data-source');
            const idx = parseInt(shareEl.getAttribute('data-idx'), 10);
            const item = src === 'fav' ? getFieldFavorites()[idx] : getFieldHistory()[idx];
            if (item) {
                safeCopyText(buildShareUrl(window.location.href, item), '分享連結');
            }
            return;
        }
        const rmEl = e.target.closest('.js-remove-fav');
        if (rmEl) {
            const idx = parseInt(rmEl.getAttribute('data-idx'), 10);
            const favs = getFieldFavorites();
            if (favs[idx]) {
                favs.splice(idx, 1);
                writeJsonStorage(NLSC_STORAGE_KEYS.FAVORITES, favs);
                renderSavedPaneUI();
                if (activeLocationState) {
                    presentActiveLocation(activeLocationState, { skipHistory: true, skipUrlSync: true, keepMobileDrawer: true });
                }
            }
        }
    });

    // 搜尋結果清單事件委派
    document.getElementById('mapSearchResults')?.addEventListener('click', function (e) {
        const parcelBtn = e.target.closest('.js-parcel-search-btn');
        if (parcelBtn) {
            searchParcelLocation(parcelBtn.getAttribute('data-query') || '');
            return;
        }

        const addrBtn = e.target.closest('.js-external-addr-btn');
        if (addrBtn) {
            _globalScope.searchExternalAddress(addrBtn.getAttribute('data-query') || '');
            return;
        }

        const candItem = e.target.closest('.js-address-candidate-item');
        if (candItem) {
            const idx = parseInt(candItem.getAttribute('data-idx'), 10);
            const c = lastAddressCandidates[idx];
            if (c) {
                performExternalLocation(c.lat, c.lng, c.query || c.address, c.address, c.typeLabel, c.score, '🏠 台灣門牌定位');
                notifyUser(`已定位至：${c.address}`, 'success');
            }
            return;
        }

        const settingsBtn = e.target.closest('.js-open-nlsc-settings');
        if (settingsBtn) {
            openNlscSettings();
            return;
        }

        const smartBtn = e.target.closest('.js-locate-smart-guess');
        if (smartBtn) {
            const raw = smartBtn.getAttribute('data-raw') || '';
            const g = typeof guessCoordinateSystem === 'function' ? guessCoordinateSystem(raw) : null;
            if (g) locateCoordinateGuess(g, raw);
            return;
        }

        const saveSmartBtn = e.target.closest('.js-save-smart-btn');
        if (saveSmartBtn) {
            const label = saveSmartBtn.getAttribute('data-label') || '定位點';
            const lat = parseFloat(saveSmartBtn.getAttribute('data-lat'));
            const lng = parseFloat(saveSmartBtn.getAttribute('data-lng'));
            if (typeof addSmartPointToLayer === 'function') addSmartPointToLayer(label, lat, lng);
            return;
        }

        const localItem = e.target.closest('.js-local-result-item');
        if (localItem) {
            const lat = parseFloat(localItem.getAttribute('data-lat'));
            const lng = parseFloat(localItem.getAttribute('data-lng'));
            const title = localItem.getAttribute('data-title') || '';
            const sub = localItem.getAttribute('data-sub') || '';
            _globalScope.focusSearchResult_Addon(lat, lng, title, sub);
        }
    });

    document.getElementById('mapSearchResults')?.addEventListener('change', function (e) {
        const sel = e.target.closest('.js-pole-branch-select');
        if (!sel) return;
        setTpcPoleBranch(sel.value);
        const jump = sel.closest('.status-bento-card')?.querySelector('.js-pole-jump-btn');
        if (jump) jump.setAttribute('href', buildTpcPoleUrl(sel.value));
        notifyUser(`桿號查詢區處已切換：${sel.options[sel.selectedIndex]?.text || sel.value}`, 'info');
    });

    // 6. 處理分享連結參數與首次開啟同事引導
    bindMobileZoomListener();
    setTimeout(bindMobileZoomListener, 300);
    const hasDeepLink = handleUrlDeepLink();
    initQuickGuide(hasDeepLink);
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initSearchAddonDOM);
    } else {
        initSearchAddonDOM();
    }
}

console.log('Search Addon v8 (Field GIS Mobile-First + EWAA/SUNVALTA Dual Theme) Loaded');

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        NLSC_API_KEY,
        NLSC_DEFAULT_ENDPOINT,
        NLSC_STORAGE_KEYS,
        TAIWAN_BOUNDS,
        TAIWAN_COUNTIES,
        ADDR_TYPE_META,
        normalizeText,
        fuzzyMatch,
        resolveActiveTheme,
        buildShareUrl,
        parseShareUrlParams,
        toggleFieldFavorite,
        recordFieldHistory,
        getNlscConfig,
        saveNlscConfig,
        isRoadSectionAddress,
        isParcelQuery,
        formatLandNo8,
        parseParcelInput,
        buildNlscUrl,
        parseParcelGeometry,
        parseCadasPositionXml,
        parseGetLandPosXml,
        extractParcelAttributes,
        resolveNlscSection,
        queryNlscParcelApis,
        searchParcelLocation,
        isWithinTaiwanBounds,
        KEELUNG_SEARCH_CENTER,
        normalizeAddressQuery,
        hasTaiwanCountyPrefix,
        extractRoadNameFromQuery,
        buildRelaxedAddressQueries,
        buildArcGisGeocodeUrl,
        filterAndSortTaiwanCandidates,
        evaluateAddressCandidates,
        buildParcelStatusCardHtml,
        buildNlscGolandUrl,
        TPC_POLE_BRANCHES,
        isPoleNumberQuery,
        normalizePoleNumber,
        getTpcPoleBranch,
        setTpcPoleBranch,
        buildTpcPoleUrl,
        buildPoleCardHtml,
        runOmniSearch
    };
}
