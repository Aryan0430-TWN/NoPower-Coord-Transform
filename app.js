/* app.js - UI Logic */
let currentMap = null, layerControl = null, mapLayers = {};
let customMapLayers = {}; // 結構: { "圖層名": [PointData] }
let customLayerGroups = {}; // 儲存 L.layerGroup
let conversionHistory = [];
let totalConverted = 0;

// For multiple batch processing
let currentBatches = [];

let _restoreMobileDrawerOnExpand = false;

function syncMapControlsVisibility() {
    const sidebar = document.getElementById('mapSidebar');
    const leftExpanded = Boolean(sidebar && !sidebar.classList.contains('collapsed'));
    const navState = window.NoPowerNav?.getState?.();
    const navExpanded = Boolean(navState && navState.panelOpen && !navState.collapsed && !navState.pickRole);
    document.body.classList.toggle('all-panels-collapsed', !leftExpanded && !navExpanded);
}

function syncSidebarBodyClasses() {
    const collapsed = Boolean(document.getElementById('mapSidebar')?.classList.contains('collapsed'));
    const isDesktop = window.innerWidth >= 960;
    document.body.classList.toggle('desktop-sidebar-collapsed', isDesktop && collapsed);
    document.body.classList.toggle('mobile-sidebar-collapsed', !isDesktop && collapsed);
    syncMapControlsVisibility();
    window.NoPowerOffline?.syncSelectionOverlayState?.();
}

function setWorkspacePanelCollapsed(collapsed, options = {}) {
    const sidebar = document.getElementById('mapSidebar');
    if (!sidebar) return;
    if (collapsed) {
        const moreMenu = document.getElementById('wsMoreMenu');
        const moreBtn = document.getElementById('btnMoreMenu');
        if (moreMenu) moreMenu.classList.add('hidden');
        sidebar.classList.remove('more-menu-open');
        if (moreBtn) moreBtn.setAttribute('aria-expanded', 'false');

        if (options.fromMapTap && window.innerWidth < 960) {
            _restoreMobileDrawerOnExpand = document.body.classList.contains('mobile-drawer-open');
        }
        sidebar.classList.add('collapsed');
        document.body.classList.remove('mobile-drawer-open');
        syncSidebarBodyClasses();
    } else {
        sidebar.classList.remove('collapsed');
        syncSidebarBodyClasses();
        if (window.innerWidth < 960 && _restoreMobileDrawerOnExpand && !options.skipRestoreDrawer) {
            document.body.classList.add('mobile-drawer-open');
        }
        _restoreMobileDrawerOnExpand = false;
    }
}

function clearSidebarDrawerRestore() {
    _restoreMobileDrawerOnExpand = false;
}

window.setWorkspacePanelCollapsed = setWorkspacePanelCollapsed;
window.syncSidebarBodyClasses = syncSidebarBodyClasses;
window.syncMapControlsVisibility = syncMapControlsVisibility;
window.clearSidebarDrawerRestore = clearSidebarDrawerRestore;

document.addEventListener('DOMContentLoaded', async () => {
    await initStorage();
    initTabs(); initUploadZone(); initMergeZone(); renderHistory(); updateStats(); initMap();
    
    // UI Event Bindings
    document.getElementById('singleConvertBtn').addEventListener('click', handleSingleConvert);
    document.getElementById('batchConvertBtn').addEventListener('click', handleBatchConvert);
    document.getElementById('btnExportLayers').addEventListener('click', exportCustomLayers);
    document.getElementById('btnImportLayers').addEventListener('click', () => document.getElementById('layerFileInput').click());
    document.getElementById('layerFileInput').addEventListener('change', importCustomLayers);
    
    document.getElementById('clearMapBtn').addEventListener('click', clearAllLayers);
    document.getElementById('fitBoundsBtn').addEventListener('click', fitMapBounds);
    document.getElementById('fullscreenMapBtn').addEventListener('click', toggleMapFullscreen);
    document.getElementById('toggleSidebarBtn').addEventListener('click', () => {
        const sb = document.getElementById('mapSidebar');
        setWorkspacePanelCollapsed(!(sb && sb.classList.contains('collapsed')));
    });
    document.getElementById('closeSidebarBtn').addEventListener('click', () => setWorkspacePanelCollapsed(true));
    window.addEventListener('resize', syncSidebarBodyClasses);
    document.getElementById('clearHistoryBtn').addEventListener('click', clearHistory);
    document.getElementById('copyBatchBtn').addEventListener('click', () => { navigator.clipboard.writeText(document.getElementById('batchOutput').value); showToast('已複製', 'success'); });
    document.getElementById('continueImportBtn').addEventListener('click', () => {
        document.getElementById('fileInput').click();
    });
    document.getElementById('inputSystem').addEventListener('change', updateInputLabel);
    document.getElementById('batchInputSystem').addEventListener('change', updateBatchPlaceholder);

    // Search bindings
    document.getElementById('mapSearchInput').addEventListener('input', handleMapSearch);
    document.getElementById('searchShowAllBtn').addEventListener('click', showAllSearchResults);

    updateInputLabel(); updateBatchPlaceholder();
});

function showToast(msg, type = 'info') {
    const c = document.getElementById('toastContainer'), t = document.createElement('div');
    t.className = 'toast ' + type;
    t.innerHTML = `<span>${type === 'success' ? '✅' : type === 'error' ? '❌' : 'ℹ️'}</span><span>${msg}</span>`;
    c.appendChild(t); setTimeout(() => { if (c.contains(t)) c.removeChild(t); }, 3000);
}

function initTabs() {
    const tabs = document.querySelectorAll('.tab-btn'), panels = document.querySelectorAll('.tab-panel');
    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            tabs.forEach(t => t.classList.remove('active')); panels.forEach(p => p.classList.remove('active'));
            tab.classList.add('active');
            const id = 'panel' + tab.dataset.tab.charAt(0).toUpperCase() + tab.dataset.tab.slice(1);
            const p = document.getElementById(id); if (p) p.classList.add('active');
            if (tab.dataset.tab === 'map' && currentMap) setTimeout(() => currentMap.invalidateSize(), 100);
        });
    });
}

function updateStats() {
    document.getElementById('totalConverted').innerText = totalConverted.toLocaleString();
}

async function initStorage() {
    try {
        const hist = await localforage.getItem('tp_hist');
        if (hist) conversionHistory = hist;
        
        const total = await localforage.getItem('tp_total');
        if (total) totalConverted = parseInt(total, 10);
        
        const layers = await localforage.getItem('customMapLayers');
        if (layers) customMapLayers = layers;
    } catch (e) {
        console.error('Storage initialization failed', e);
    }
}

async function saveHistory() {
    try {
        await localforage.setItem('tp_hist', conversionHistory);
    } catch (e) {}
}

async function updateGlobalStats(count = 1) {
    totalConverted += count;
    await localforage.setItem('tp_total', totalConverted);
    updateStats();
}

/* --- Input label updates --- */
const SYS_LABELS = {
    taipower: '台電圖號座標', twd67_tm2: 'TWD67 TM2 (E,N)', twd97_tm2: 'TWD97 TM2 (E,N)',
    twd67_latlon: 'TWD67 經緯度 (lat,lng)', twd97_latlon: 'TWD97 經緯度 (lat,lng)', wgs84_dd: 'WGS84 (lat,lng)', wgs84_dms: 'WGS84 度分秒'
};
const SYS_PH = {
    taipower: '例：R1998EE79', twd67_tm2: '例：265670,2549490', twd97_tm2: '例：265670,2549490',
    twd67_latlon: '例：23.5,120.5', twd97_latlon: '例：23.5,120.5', wgs84_dd: '例：23.5,120.5', wgs84_dms: "例：23°30'00\" 120°30'00\""
};

function updateInputLabel() {
    const sys = document.getElementById('inputSystem').value;
    const lbl = document.querySelector('#singleInputGroup label');
    const inp = document.getElementById('singleInput');
    if (lbl) lbl.textContent = SYS_LABELS[sys] || sys;
    if (inp) inp.placeholder = SYS_PH[sys] || '';
}
function updateBatchPlaceholder() {
    const sys = document.getElementById('batchInputSystem').value;
    const ta = document.getElementById('batchInput');
    if (ta) ta.placeholder = '每行一筆\n' + (SYS_PH[sys] || '');
}

/* --- History --- */
async function addHistory(title, details, tags, lat, lng, extraHtml) {
    const item = { id: Date.now(), title, details, tags, lat, lng, extraHtml, timestamp: new Date().toLocaleString() };
    conversionHistory.unshift(item);
    if (conversionHistory.length > 50) conversionHistory.pop();
    await saveHistory();
    renderHistory();
}
async function clearHistory() { 
    conversionHistory = []; 
    await localforage.removeItem('tp_hist'); 
    renderHistory(); 
    showToast('歷史紀錄已清除', 'info'); 
}

function renderHistory() {
    const list = document.getElementById('historyList');
    if (!conversionHistory.length) { list.innerHTML = '<div class="empty-state"><span class="empty-icon">📭</span><p>尚無歷史紀錄</p></div>'; return; }
    list.innerHTML = conversionHistory.map((item, idx) => {
        let btnHtml = '';
        if (item.lat && item.lng) {
            btnHtml = `<button class="btn btn-secondary btn-sm" onclick="locateHistoryOnMap(${item.lat}, ${item.lng})" style="padding:4px 8px;font-size:0.75rem;"><span class="btn-icon">📍</span> 在地圖上定位</button>`;
        }
        return `<div class="history-item">
            <div class="history-item-header">
                <span class="history-item-title">${item.title}</span>
                <span class="history-item-time">${item.timestamp}</span>
            </div>
            <div class="history-item-details" style="flex-direction:column; gap:8px;">
                <div style="display:flex; justify-content:space-between; align-items:flex-start;">
                    <div>${item.details}</div>
                    <div style="display:flex; gap:6px;">
                        ${btnHtml}
                        ${item.tags.map(t => `<span class="history-item-tag">${t}</span>`).join('')}
                    </div>
                </div>
                ${item.extraHtml ? item.extraHtml : ''}
            </div>
        </div>`;
    }).join('');
}

window.locateHistoryOnMap = function (lat, lng) {
    document.getElementById('tabMap').click();
    currentMap.flyTo([lat, lng], 19);
};

/* --- Map --- */
window.allMapPoints = []; // Global searchable points
window.currentSearchResults = [];
let searchTimeout;

function initMap() {
    const DEFAULT_MAP_CENTER = [25.1285, 121.7485]; // 基隆仁愛區台電基隆區營業處一帶（田寮河、仁一路/仁二路、仁愛國小、愛七路）
    const DEFAULT_MAP_ZOOM = 17;
    currentMap = L.map('mapView', { zoomControl: false }).setView(DEFAULT_MAP_CENTER, DEFAULT_MAP_ZOOM);
    L.control.zoom({ position: 'bottomleft' }).addTo(currentMap);

    const baseLayers = {
        "國土測繪通用電子地圖": L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', { attribution: '© 內政部國土測繪中心', maxZoom: 20 }),
        "Google 街道圖": L.tileLayer('https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', { attribution: '© Google Maps', maxZoom: 20 }),
        "Google 衛星影像": L.tileLayer('https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}', { attribution: '© Google Maps', maxZoom: 20 }),
        "Google 混合圖": L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', { attribution: '© Google Maps', maxZoom: 20 }),
        "全球地形圖 (OpenTopoMap)": L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { attribution: '© OpenTopoMap', maxZoom: 17 }),
        "魯地圖": L.tileLayer('https://tiles.rudymap.tw/latest/{z}/{x}/{y}.png', { attribution: '魯地圖 MOI.OSM Taiwan TOPO © OpenStreetMap contributors', minZoom: 7, maxNativeZoom: 18, maxZoom: 20 })
    };

    // 2026-12-28 實測（基隆市信義區深溪路36巷一帶）：LAND_OPENDATA（公有土地地籍圖）z16–18 有線條，
    // z19–20 圖磚全部為 0 byte 或 854 byte 全透明 PNG → 官方只提供到 z18。原設定 maxZoom 20 無 maxNativeZoom，
    // 放大到 z19+ 會整片空白；改為 maxNativeZoom 18，z19–20 以 z18 圖磚放大顯示。
    const overlayLayers = {
        "地籍圖(需放大至街道層級)": L.tileLayer('https://wmts.nlsc.gov.tw/wmts/LAND_OPENDATA/default/GoogleMapsCompatible/{z}/{y}/{x}', { attribution: '© 內政部國土測繪中心（公有土地地籍圖）', maxZoom: 20, maxNativeZoom: 18, minZoom: 15 }),
        "段籍圖(需放大)": L.tileLayer('https://wmts.nlsc.gov.tw/wmts/LANDSECT/default/GoogleMapsCompatible/{z}/{y}/{x}', { attribution: '© 內政部國土測繪中心', maxZoom: 20, maxNativeZoom: 18, minZoom: 10 })
    };
    // 圖磚暫時性載入失敗（網路抖動/逾時）自動重試一次；官方回 0 byte（該處無資料）重試後仍失敗即放棄，不無限重試。
    Object.values(overlayLayers).forEach(layer => {
        layer.on('tileerror', (e) => {
            const img = e.tile;
            if (!img || img.dataset.nlscRetried) return;
            img.dataset.nlscRetried = '1';
            const base = String(img.src || '').split('?')[0];
            if (!base) return;
            setTimeout(() => { img.src = `${base}?retry=${Date.now()}`; }, 900);
        });
    });

    // --- Taipower Grid Overlay ---
    const tpGridLines = L.layerGroup();
    const tpCrossLines = L.layerGroup();
    let tpGridActive = false, tpCrossActive = false;

    function updateTaipowerGrid() {
        tpGridLines.clearLayers();
        tpCrossLines.clearLayers();
        const zoom = currentMap.getZoom();
        if (!tpGridActive && !tpCrossActive) return;

        const bounds = currentMap.getBounds();
        const sw67 = proj4("WGS84", "EPSG:3828", [bounds.getWest(), bounds.getSouth()]);
        const ne67 = proj4("WGS84", "EPSG:3828", [bounds.getEast(), bounds.getNorth()]);

        for (const [zone, [oX, oY]] of Object.entries(TAIPOWER_ZONES)) {
            const zMaxX = oX + 80000, zMaxY = oY + 50000;
            if (ne67[0] < oX || sw67[0] > zMaxX || ne67[1] < oY || sw67[1] > zMaxY) continue;

            const ppS = Math.max(0, Math.floor((sw67[0] - oX) / 800));
            const ppE = Math.min(99, Math.floor((ne67[0] - oX) / 800));
            const qqS = Math.max(0, Math.floor((sw67[1] - oY) / 500));
            const qqE = Math.min(99, Math.floor((ne67[1] - oY) / 500));

            for (let pp = ppS; pp <= ppE; pp++) {
                for (let qq = qqS; qq <= qqE; qq++) {
                    const cX = oX + pp * 800, cY = oY + qq * 500;
                    const bl = proj4("EPSG:3828", "WGS84", [cX, cY]);
                    const br = proj4("EPSG:3828", "WGS84", [cX + 800, cY]);
                    const tl = proj4("EPSG:3828", "WGS84", [cX, cY + 500]);
                    const tr = proj4("EPSG:3828", "WGS84", [cX + 800, cY + 500]);

                    // Grid rectangle (粗線)
                    if (tpGridActive && zoom >= 14) {
                        tpGridLines.addLayer(L.polygon(
                            [[bl[1], bl[0]], [br[1], br[0]], [tr[1], tr[0]], [tl[1], tl[0]]],
                            { color: 'rgba(255,80,80,0.6)', weight: 2, fill: false, interactive: false }
                        ));
                        // Label (zoom >= 15)
                        if (zoom >= 15) {
                            tpGridLines.addLayer(L.marker([bl[1], bl[0]], {
                                icon: L.divIcon({
                                    className: 'taipower-grid-label',
                                    html: zone + String(pp).padStart(2, '0') + String(qq).padStart(2, '0'),
                                    iconSize: [52, 16], iconAnchor: [-3, 16]
                                }), interactive: false
                            }));
                        }
                    }

                    // Cross lines (十字細線)
                    if (tpCrossActive && zoom >= 16) {
                        const midX = cX + 400, midY = cY + 250;
                        const vB = proj4("EPSG:3828", "WGS84", [midX, cY]);
                        const vT = proj4("EPSG:3828", "WGS84", [midX, cY + 500]);
                        const hL = proj4("EPSG:3828", "WGS84", [cX, midY]);
                        const hR = proj4("EPSG:3828", "WGS84", [cX + 800, midY]);
                        tpCrossLines.addLayer(L.polyline([[vB[1], vB[0]], [vT[1], vT[0]]],
                            { color: 'rgba(255,130,180,0.55)', weight: 1, dashArray: '6,4', interactive: false }));
                        tpCrossLines.addLayer(L.polyline([[hL[1], hL[0]], [hR[1], hR[0]]],
                            { color: 'rgba(255,130,180,0.55)', weight: 1, dashArray: '6,4', interactive: false }));
                    }
                }
            }
        }
    }

    currentMap.on('overlayadd', function (e) {
        if (e.layer === tpGridLines) { tpGridActive = true; updateTaipowerGrid(); }
        if (e.layer === tpCrossLines) { tpCrossActive = true; updateTaipowerGrid(); }
    });
    currentMap.on('overlayremove', function (e) {
        if (e.layer === tpGridLines) { tpGridActive = false; tpGridLines.clearLayers(); }
        if (e.layer === tpCrossLines) { tpCrossActive = false; tpCrossLines.clearLayers(); }
    });
    currentMap.on('moveend', updateTaipowerGrid);

    overlayLayers["圖幅格線(台電圖號)"] = tpGridLines;
    overlayLayers["十字細線(圖號中線)"] = tpCrossLines;
    // --- End Taipower Grid ---

    window.appBaseLayers = baseLayers;
    window.appOverlayLayers = overlayLayers;

    // 預設載入國土測繪地圖
    baseLayers["國土測繪通用電子地圖"].addTo(currentMap);
    layerControl = L.control.layers(baseLayers, overlayLayers, { collapsed: true, position: 'bottomleft' }).addTo(currentMap);

    currentMap.on('contextmenu', function (e) {
        showContextMenu(e.latlng, e.originalEvent);
    });
    currentMap.on('movestart', hideContextMenu);
    currentMap.on('click', function () {
        hideContextMenu();
    });
    bindMapTapAutoCollapse(currentMap);
    syncMapControlsVisibility();

    document.addEventListener('click', function (e) {
        if (contextMenuEl && !contextMenuEl.contains(e.target)) {
            hideContextMenu();
        }
    });

    // 初始載入自訂圖層
    renderCustomLayers();
}

const MAP_TAP_MAX_MOVE_PX = 10;
const MAP_TAP_MAX_DURATION_MS = 550;

function bindMapTapAutoCollapse(map) {
    if (!map) return;
    const mapEl = map.getContainer();
    if (!mapEl) return;

    let isMapDragging = false;
    let lastDragEndAt = 0;
    let lastTouchTapAt = 0;
    let touchGesture = null;
    let mouseGesture = null;

    function isIgnoredMapTapTarget(target) {
        if (!target || !(target instanceof Element)) return true;
        return Boolean(target.closest(
            '.leaflet-control-container, .leaflet-control, .leaflet-popup, .leaflet-tooltip, ' +
            '.offline-handle-hit, .offline-preview-rect-editable, #offlineBoxSelectHud, ' +
            '#mapSidebar, #navBottomSheet, #quickMapControls, #mobileBottomSheet, ' +
            '#toggleSidebarBtn, #quickGuideModal, .custom-context-menu, .toast-container, ' +
            '#offlineStatusBar, #pwaUpdateBanner, .pwa-banner-stack'
        ));
    }

    function isOfflineBoundsDragActive() {
        return Boolean(window.NoPowerOffline?.isBoundsDragging?.());
    }

    function isNavPickModeActive() {
        return Boolean(
            document.body.classList.contains('nav-pick-mode') ||
            window.NoPowerNav?.getState?.().pickRole
        );
    }

    function collapsePanelsOnMapTap() {
        const sidebar = document.getElementById('mapSidebar');
        if (sidebar && !sidebar.classList.contains('collapsed')) {
            setWorkspacePanelCollapsed(true, { fromMapTap: true });
        }
        const navState = window.NoPowerNav?.getState?.();
        if (navState && navState.panelOpen && !navState.collapsed && !navState.pickRole) {
            window.NoPowerNav.toggleCollapsed(true);
        }
        syncMapControlsVisibility();
    }

    map.on('dragstart', () => { isMapDragging = true; });
    map.on('dragend', () => {
        isMapDragging = false;
        lastDragEndAt = Date.now();
    });

    mapEl.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) {
            if (touchGesture) {
                touchGesture.moved = true;
                touchGesture.multiTouch = true;
            }
            return;
        }
        const t = e.touches[0];
        touchGesture = {
            x: t.clientX,
            y: t.clientY,
            time: Date.now(),
            moved: false,
            multiTouch: false,
            ignored: isIgnoredMapTapTarget(e.target),
            startedInPickMode: isNavPickModeActive(),
            startedInOfflineDrag: isOfflineBoundsDragActive()
        };
    }, { passive: true });

    mapEl.addEventListener('touchmove', (e) => {
        if (!touchGesture) return;
        if (e.touches.length > 1) {
            touchGesture.moved = true;
            touchGesture.multiTouch = true;
            return;
        }
        const t = e.touches[0];
        if (Math.hypot(t.clientX - touchGesture.x, t.clientY - touchGesture.y) > MAP_TAP_MAX_MOVE_PX) {
            touchGesture.moved = true;
        }
    }, { passive: true });

    mapEl.addEventListener('touchend', (e) => {
        const g = touchGesture;
        touchGesture = null;
        if (!g || g.moved || g.multiTouch || g.ignored || g.startedInPickMode || g.startedInOfflineDrag) return;
        if (!e.changedTouches || e.changedTouches.length !== 1) return;
        const t = e.changedTouches[0];
        const dist = Math.hypot(t.clientX - g.x, t.clientY - g.y);
        const elapsed = Date.now() - g.time;
        if (dist > MAP_TAP_MAX_MOVE_PX || elapsed >= MAP_TAP_MAX_DURATION_MS) return;
        if (isMapDragging || Date.now() - lastDragEndAt < 250) return;
        if (isNavPickModeActive() || isOfflineBoundsDragActive() || isIgnoredMapTapTarget(e.target)) return;
        lastTouchTapAt = Date.now();
        hideContextMenu();
        collapsePanelsOnMapTap();
    }, { passive: true });

    mapEl.addEventListener('touchcancel', () => {
        touchGesture = null;
    }, { passive: true });

    mapEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        mouseGesture = {
            x: e.clientX,
            y: e.clientY,
            time: Date.now(),
            moved: false,
            ignored: isIgnoredMapTapTarget(e.target),
            startedInPickMode: isNavPickModeActive(),
            startedInOfflineDrag: isOfflineBoundsDragActive()
        };
    });

    window.addEventListener('mousemove', (e) => {
        if (!mouseGesture || mouseGesture.moved) return;
        if (Math.hypot(e.clientX - mouseGesture.x, e.clientY - mouseGesture.y) > MAP_TAP_MAX_MOVE_PX) {
            mouseGesture.moved = true;
        }
    }, { passive: true });

    window.addEventListener('mouseup', (e) => {
        if (!mouseGesture) return;
        if (Math.hypot(e.clientX - mouseGesture.x, e.clientY - mouseGesture.y) > MAP_TAP_MAX_MOVE_PX) {
            mouseGesture.moved = true;
        }
    }, { passive: true });

    mapEl.addEventListener('click', (e) => {
        if (Date.now() - lastTouchTapAt < 450) return;
        const g = mouseGesture;
        mouseGesture = null;
        if (e._navPickConsumed || isIgnoredMapTapTarget(e.target)) return;
        if (g && (g.moved || g.ignored || g.startedInPickMode || g.startedInOfflineDrag || Math.hypot(e.clientX - g.x, e.clientY - g.y) > MAP_TAP_MAX_MOVE_PX)) return;
        if (isMapDragging || Date.now() - lastDragEndAt < 250 || isNavPickModeActive() || isOfflineBoundsDragActive()) return;
        hideContextMenu();
        collapsePanelsOnMapTap();
    });
}

let contextMenuEl = null;

/**
 * 複製文字到剪貼簿 (支援 HTTPS 與非 HTTPS 環境)
 */
function copyToClipboard(text) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => {
            showToast('已複製到剪貼簿', 'success');
        }).catch(err => {
            console.error('Clipboard API 失敗，嘗試後備方案', err);
            fallbackCopyTextToClipboard(text);
        });
    } else {
        fallbackCopyTextToClipboard(text);
    }
}

function fallbackCopyTextToClipboard(text) {
    const textArea = document.createElement("textarea");
    textArea.value = text;
    // 隱藏 textarea，避免干擾畫面
    textArea.style.position = "fixed";
    textArea.style.left = "-9999px";
    textArea.style.top = "0";
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    try {
        const successful = document.execCommand('copy');
        if (successful) showToast('已複製到剪貼簿 (後備)', 'success');
        else showToast('複製失敗，請手動複製', 'error');
    } catch (err) {
        showToast('複製出錯', 'error');
    }
    document.body.removeChild(textArea);
}

function showContextMenu(latlng, originalEvent) {
    hideContextMenu();

    // 取得轉換後的座標資料
    const conv = convertAny(`${latlng.lat}, ${latlng.lng}`, 'wgs84_dd');
    const tpGrid = conv.all.taipower_long;
    const wgs84 = conv.all.wgs84_dd;

    contextMenuEl = document.createElement('div');
    contextMenuEl.className = 'custom-context-menu';

    // 選項：複製台電圖號
    const itemTp = document.createElement('div');
    itemTp.className = 'menu-item';
    itemTp.innerHTML = `⚡ 複製台電圖號 (${tpGrid})`;
    itemTp.onclick = (e) => {
        e.stopPropagation();
        copyToClipboard(tpGrid);
        hideContextMenu();
    };

    // 選項：複製經緯度
    const itemWgs = document.createElement('div');
    itemWgs.className = 'menu-item';
    itemWgs.innerHTML = `🌐 複製經緯度 (${wgs84})`;
    itemWgs.onclick = (e) => {
        e.stopPropagation();
        copyToClipboard(wgs84);
        hideContextMenu();
    };

    // 選項：儲存此處標記
    const itemSave = document.createElement('div');
    itemSave.className = 'menu-item';
    itemSave.innerHTML = `⭐ 儲存此處標記`;
    itemSave.onclick = (e) => {
        e.stopPropagation();
        if (typeof addSmartPointToLayer === 'function') {
            addSmartPointToLayer(tpGrid, latlng.lat, latlng.lng);
        }
        hideContextMenu();
    };

    // 選項：Google 地圖導航
    const itemNav = document.createElement('div');
    itemNav.className = 'menu-item';
    itemNav.innerHTML = `🚀 Google 地圖導航`;
    itemNav.onclick = (e) => {
        e.stopPropagation();
        window.open(`https://www.google.com/maps/dir/?api=1&destination=${latlng.lat},${latlng.lng}`, '_blank');
        hideContextMenu();
    };

    const item1 = document.createElement('div');
    item1.className = 'menu-item';
    item1.innerHTML = '📋 在國土測繪查詢此點';
    item1.onclick = (e) => {
        e.stopPropagation();
        window.open(`https://maps.nlsc.gov.tw/T09/mapshow.action?lon=${latlng.lng}&lat=${latlng.lat}&zoom=18`, '_blank');
        hideContextMenu();
    };

    const item2 = document.createElement('div');
    item2.className = 'menu-item';
    item2.innerHTML = '📍 複製座標 (Lat, Lng)';
    item2.onclick = (e) => {
        e.stopPropagation();
        copyToClipboard(`${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}`);
        hideContextMenu();
    };

    const item3 = document.createElement('div');
    item3.className = 'menu-item';
    item3.innerHTML = '🚗 在 Google 街景查看此點';
    item3.onclick = (e) => {
        e.stopPropagation();
        window.open(`https://www.google.com/maps/@${latlng.lat},${latlng.lng},3a,75y,0h,90t/data=!3m6!1e1!3m4!1s0!2e0!7i16384!8i8192`, '_blank');
        hideContextMenu();
    };

    if (window.NoPowerNav && typeof window.NoPowerNav.isActive === 'function' && window.NoPowerNav.isActive()) {
        const itemWalkOrigin = document.createElement('div');
        itemWalkOrigin.className = 'menu-item';
        itemWalkOrigin.innerHTML = `🟢 設為導航起點`;
        itemWalkOrigin.onclick = (e) => {
            e.stopPropagation();
            window.NoPowerNav.setOrigin(latlng.lat, latlng.lng, `地圖右鍵起點 (${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)})`);
            hideContextMenu();
        };
        contextMenuEl.appendChild(itemWalkOrigin);

        const itemWalkNav = document.createElement('div');
        itemWalkNav.className = 'menu-item';
        itemWalkNav.innerHTML = `🧭 設為導航終點`;
        itemWalkNav.onclick = (e) => {
            e.stopPropagation();
            window.NoPowerNav.setTarget(latlng.lat, latlng.lng, `地圖右鍵終點 (${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)})`);
            hideContextMenu();
        };
        contextMenuEl.appendChild(itemWalkNav);
    }

    contextMenuEl.appendChild(itemTp);
    contextMenuEl.appendChild(itemWgs);
    contextMenuEl.appendChild(itemSave); // 儲存標記
    contextMenuEl.appendChild(itemNav);  // 導航
    contextMenuEl.appendChild(item1);
    contextMenuEl.appendChild(item2);
    contextMenuEl.appendChild(item3);
    document.getElementById('panelMap').appendChild(contextMenuEl);

    let x = originalEvent.clientX;
    let y = originalEvent.clientY;

    // Quick visibility check for positioning
    contextMenuEl.style.visibility = 'hidden';
    contextMenuEl.style.display = 'block';
    const rect = contextMenuEl.getBoundingClientRect();
    contextMenuEl.style.visibility = 'visible';

    if (x + rect.width > window.innerWidth) x -= rect.width;
    if (y + rect.height > window.innerHeight) y -= rect.height;

    contextMenuEl.style.left = `${x}px`;
    contextMenuEl.style.top = `${y}px`;
}

function hideContextMenu() {
    if (contextMenuEl && contextMenuEl.parentNode) {
        contextMenuEl.parentNode.removeChild(contextMenuEl);
        contextMenuEl = null;
    }
}

function addLayerToMap(name, points) {
    let isManhole = name.includes('人孔');
    let isHandhole = name.includes('手孔');
    let isTransformer = name.includes('變壓器');
    let isPole = name.includes('電桿');

    let iconHtml = '';
    let iconSize = [30, 30];
    let iconAnchor = [15, 15];

    if (isManhole) {
        iconHtml = `<div class="icon-manhole"></div>`;
        iconSize = [24, 24]; iconAnchor = [12, 12];
    } else if (isHandhole) {
        iconHtml = `<div class="icon-handhole"></div>`;
        iconSize = [24, 24]; iconAnchor = [12, 12];
    } else if (isTransformer) {
        iconHtml = `<div class="icon-transformer"></div>`;
        iconSize = [28, 24]; iconAnchor = [14, 12];
    } else if (isPole) {
        iconHtml = `<div class="icon-pole"></div>`;
        iconSize = [10, 32]; iconAnchor = [5, 16];
    } else {
        const keywords = [
            { k: '開關', icon: '🕹️' }, { k: '路燈', icon: '💡' }
        ];
        let emoji = '📍';
        for (let w of keywords) { if (name.includes(w.k)) { emoji = w.icon; break; } }
        iconHtml = `<div style="font-size:24px; text-shadow:0 2px 4px rgba(0,0,0,0.5);">${emoji}</div>`;
        iconSize = [30, 30]; iconAnchor = [15, 30];
    }

    const customIcon = L.divIcon({
        html: iconHtml,
        className: 'custom-emoji-icon',
        iconSize: iconSize, iconAnchor: iconAnchor
    });

    const clusterGroup = L.markerClusterGroup({
        chunkedLoading: true, maxClusterRadius: 50
    });

    points.forEach(p => {
        let m = L.marker([p.lat, p.lng], { icon: customIcon });
        m.bindTooltip(p.tooltipHtml, { className: 'data-tooltip', direction: 'top' });
        p.marker = m; // Keep reference for searching
        window.allMapPoints.push(p);
        m.addTo(clusterGroup);
    });

    mapLayers[name] = clusterGroup;
    if (layerControl) layerControl.addOverlay(clusterGroup, name);

    if (points.length > 0) currentMap.setView([points[0].lat, points[0].lng], 18);
}

function clearAllLayers() {
    Object.values(mapLayers).forEach(lg => { currentMap.removeLayer(lg); if (layerControl) layerControl.removeLayer(lg); });
    mapLayers = {}; window.allMapPoints = [];
    document.getElementById('mapSearchResults').innerHTML = '<div class="empty-state" style="padding: 20px 10px;"><span class="empty-icon" style="font-size:2rem;">🔎</span><p style="font-size:0.8rem">輸入關鍵字開始搜尋</p></div>';
}

function fitMapBounds() {
    const all = []; Object.values(mapLayers).forEach(lg => {
        if (currentMap.hasLayer(lg)) { lg.eachLayer(m => { if (m.getLatLng) all.push(m.getLatLng()); }); }
    });
    if (all.length) currentMap.fitBounds(L.latLngBounds(all).pad(0.1));
}

function toggleMapFullscreen() {
    const mapPanel = document.getElementById('panelMap');
    if (!document.fullscreenElement) {
        if (mapPanel.requestFullscreen) {
            mapPanel.requestFullscreen();
        } else if (mapPanel.webkitRequestFullscreen) {
            mapPanel.webkitRequestFullscreen();
        } else if (mapPanel.msRequestFullscreen) {
            mapPanel.msRequestFullscreen();
        }
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
            document.webkitExitFullscreen();
        } else if (document.msExitFullscreen) {
            document.msExitFullscreen();
        }
    }
}

// Ensure map redraws when exiting or entering fullscreen
document.addEventListener('fullscreenchange', () => {
    if (currentMap) {
        setTimeout(() => currentMap.invalidateSize(), 200);
    }
});

/* --- Search Logic --- */
function handleMapSearch(e) {
    if (typeof runOmniSearch === 'function') return;
    clearTimeout(window.searchTimeout);
    const keyword = e.target.value.trim().toLowerCase();
    window.searchTimeout = setTimeout(() => executeSearch(keyword), 300);
}

function toHalfWidth(str) {
    if (!str) return '';
    return str.replace(/[\uff01-\uff5e]/g, function (ch) {
        return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
    }).replace(/\u3000/g, ' ');
}

// --- 新增：將關鍵字轉換為模糊匹配的正規表達式 ---
function createFuzzyRegex(query) {
    // 如果輸入太短就不做模糊匹配
    if (!query || query.length < 2) return null;

    // 將特殊字元轉義，避免程式解析錯誤
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const chars = escaped.split('');
    let patterns = [escaped]; // 保留原本的精準字串

    // 產生變化型：例如 "杜宗翰" 會變成 "杜*翰"、"*宗翰"、"杜宗*"
    for (let i = 0; i < chars.length; i++) {
        let temp = [...chars];
        temp[i] = '[*○. ]'; // 允許替換的遮蔽符號 (可自行增減)
        patterns.push(temp.join(''));
    }

    // 組合成一個忽略大小寫的正規表達式，並加上 () 群組以便後續高亮顯示
    return new RegExp(`(${patterns.join('|')})`, 'gi');
}
// --------------------------------------------------

function executeSearch(keyword) {
    const container = document.getElementById('mapSearchResults');
    if (!keyword) {
        container.innerHTML = '<div class="empty-state" style="padding: 20px 10px;"><span class="empty-icon" style="font-size:2rem;">🔎</span><p style="font-size:0.8rem">輸入關鍵字開始搜尋</p></div>';
        window.currentSearchResults = [];
        return;
    }

    const results = [];
    const searchKey = toHalfWidth(keyword).toLowerCase();
    
    // --- 新增：智慧辨識座標注入 ---
    const smartGuess = guessCoordinateSystem(keyword);
    let smartHtml = '';
    if (smartGuess) {
        // --- 自動定位邏輯 ---
        const gridRegex = /^[A-Z]\d{4}[A-H][A-E]\d{2}(\d{2})?$/;
        const wgsRegex = /^(\d{2}\.\d+)[,\s]+(\d{3}\.\d+)$/;
        const cleanInput = keyword.toUpperCase().replace(/\s/g, '');

        if (gridRegex.test(cleanInput) || wgsRegex.test(cleanInput)) {
            if (window.lastAutoLocated !== cleanInput) {
                window.lastAutoLocated = cleanInput;
                // 使用延遲確保搜尋 UI 已更新
                setTimeout(() => {
                    locateSmartPoint(smartGuess.lat, smartGuess.lng);
                }, 100);
            }
        }
        // ------------------

        smartHtml = `
            <div class="search-result-item smart-match" style="background: rgba(99,102,241,0.15); border: 1px solid var(--accent-cyan); border-radius: 8px; margin-bottom: 12px; animation: pulse 2s infinite; cursor: default;">
                <div style="font-weight:bold; color:var(--accent-cyan); display:flex; justify-content:space-between; margin-bottom: 4px;">
                    <span>📍 辨識為${smartGuess.label}</span>
                    <span style="font-size:0.7rem; background:var(--accent-cyan); color:white; padding:1px 6px; border-radius:4px;">智慧辨識</span>
                </div>
                <div style="font-size:0.95rem; font-family: monospace; letter-spacing: 1px;">${smartGuess.value}</div>
                <div style="display:flex; gap:8px; margin-top:10px;">
                    <button class="btn btn-primary btn-sm" style="flex:1; padding:4px; font-size:0.75rem;" onclick="locateSmartPoint(${smartGuess.lat}, ${smartGuess.lng})">🚀 直接定位</button>
                    <button class="btn btn-secondary btn-sm" style="flex:1; padding:4px; font-size:0.75rem;" onclick="addSmartPointToLayer('${smartGuess.value}', ${smartGuess.lat}, ${smartGuess.lng})">⭐ 加入圖層</button>
                </div>
            </div>
        `;
    }
    // ----------------------------

    const fuzzyRegex = createFuzzyRegex(searchKey); // 建立模糊正規表達式

    window.allMapPoints.forEach(p => {
        let matchFound = false;
        let matchHtml = '';
        p.headers.forEach((h, i) => {
            const val = String(p.rowData[i] || '');
            const halfVal = toHalfWidth(val).toLowerCase();

            if (!halfVal) return;

            // 檢查是否符合：1.精確包含 或 2.模糊匹配
            let isExactMatch = halfVal.includes(searchKey);
            let isFuzzyMatch = fuzzyRegex ? fuzzyRegex.test(halfVal) : false;

            if (isExactMatch || isFuzzyMatch) {
                matchFound = true;
                let highlighted = val;

                // 高亮顯示邏輯：如果模糊匹配成功，就高亮模糊匹配的部分
                if (fuzzyRegex && isFuzzyMatch) {
                    fuzzyRegex.lastIndex = 0; // 重置正則指標
                    highlighted = val.replace(fuzzyRegex, '<span class="search-highlight">$1</span>');
                } else {
                    // 退回原本的精確高亮邏輯
                    const exactRegex = new RegExp(`(${searchKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
                    highlighted = val.replace(exactRegex, '<span class="search-highlight">$1</span>');
                }

                matchHtml += `<div style="margin-bottom:4px"><span style="color:var(--text-secondary)">${h}:</span> ${highlighted}</div>`;
            }
        });
        if (matchFound) results.push({ point: p, html: matchHtml });
    });

    window.currentSearchResults = results;

    // 修正：即使沒有 Excel 資料，只要有智慧辨識結果就應該顯示
    if (results.length === 0 && !smartGuess) {
        container.innerHTML = '<div style="text-align:center; color:var(--text-muted); padding:20px;">找不到符合的資料</div>';
        return;
    }

    let listHtml = smartHtml;
    
    if (results.length > 0) {
        listHtml += `<div style="font-size:0.8rem; color:var(--text-muted); margin-bottom:8px;">找到 ${results.length} 筆圖資資料${results.length > 100 ? ' (僅顯示前100筆)' : ''}：</div>`;
        results.slice(0, 100).forEach((res, idx) => {
            listHtml += `
                <div class="search-result-item" onclick="clickSearchResult(${idx})">
                    <div style="font-weight:bold; margin-bottom:6px; color:var(--accent-secondary); font-size:0.75rem;">📄 ${res.point.filename}</div>
                    ${res.html}
                </div>
            `;
        });
    }
    
    container.innerHTML = listHtml;
}

/**
 * 智慧辨識結果的直接定位 (不存檔)
 */
window.locateSmartPoint = function(lat, lng) {
    if (!currentMap) return;
    currentMap.flyTo([lat, lng], 18);
    
    // 建立一個臨時標記，3秒後自動消失
    const tempMarker = L.marker([lat, lng]).addTo(currentMap)
        .bindPopup(`<b>智慧定位點</b><br>座標: ${lat.toFixed(6)}, ${lng.toFixed(6)}`)
        .openPopup();
    
    setTimeout(() => {
        currentMap.removeLayer(tempMarker);
    }, 5000);
};

window.clickSearchResult = function (idx) {
    const res = window.currentSearchResults[idx];
    if (res && res.point && res.point.marker) {
        // Ensure layer is visible (marker cluster handles this somewhat, but if overlay is unchecked, we can't easily force it without managing layer state, but we try flyTo first)
        currentMap.flyTo([res.point.lat, res.point.lng], 19);
        setTimeout(() => { res.point.marker.openTooltip(); }, 300);
    }
};

function showAllSearchResults() {
    if (window.currentSearchResults.length === 0) return;
    const bounds = L.latLngBounds(window.currentSearchResults.map(res => [res.point.lat, res.point.lng]));
    currentMap.flyToBounds(bounds.pad(0.1));
}

/* --- Single Convert --- */
function handleSingleConvert() {
    const sys = document.getElementById('inputSystem').value;
    const val = document.getElementById('singleInput').value.trim();
    if (!val) { showToast('請輸入座標', 'error'); return; }
    const r = convertAny(val, sys);
    if (r.error) { showToast(r.error, 'error'); return; }
    const a = r.all;

    // Search for related Excel Data
    let relatedHtml = '';
    const searchKey = toHalfWidth(val).toLowerCase();
    if (window.allMapPoints && window.allMapPoints.length > 0) {
        for (let p of window.allMapPoints) {
            let found = false;
            for (let v of p.rowData) {
                if (toHalfWidth(String(v || '')).toLowerCase().includes(searchKey)) {
                    found = true; break;
                }
            }
            if (found) {
                relatedHtml = `<div style="margin-top:8px;padding:10px;background:rgba(99,102,241,0.05);border:1px solid var(--border-color);border-radius:4px;font-size:0.8rem;">
                    <div style="font-weight:bold;color:var(--accent-cyan);margin-bottom:4px;">📄 關聯圖資：${p.filename}</div>` +
                    p.headers.map((h, i) => {
                        let cVal = p.rowData[i];
                        return (cVal && String(cVal).trim() !== '') ? `<div style="margin-bottom:2px;"><span style="color:var(--text-secondary)">${h}:</span> ${cVal}</div>` : '';
                    }).filter(x => x).join('') + `</div>`;
                break; // Show first match only to avoid spam
            }
        }
    }

    document.getElementById('singleResults').classList.remove('hidden');
    document.getElementById('resultGrid').innerHTML =
        Object.entries({
            'WGS84 經緯度': a.wgs84_dd, 'WGS84 度分秒': a.wgs84_dms,
            'TWD67 TM2': a.twd67_tm2, 'TWD97 TM2': a.twd97_tm2,
            '台電圖號(9碼)': a.taipower, '台電圖號(11碼)': a.taipower_long
        }).map(([k, v]) => `<div class="result-item"><div class="result-label">${k}</div><div class="result-value" onclick="navigator.clipboard.writeText('${v}');showToast('已複製','success');">${v}</div></div>`).join('');

    document.getElementById('singleResults').innerHTML += relatedHtml; // Append excel data directly to single conversion display

    document.getElementById('locateOnMapBtn').onclick = () => {
        document.getElementById('tabMap').click();
        const lg = L.layerGroup();
        L.marker([a.lat, a.lng]).bindPopup(`<b>${val}</b><br>${a.wgs84_dd}`).addTo(lg);
        lg.addTo(currentMap); mapLayers['單筆:' + val] = lg;
        if (layerControl) layerControl.addOverlay(lg, '單筆:' + val);
        currentMap.setView([a.lat, a.lng], 18);
    };
    updateGlobalStats(1);
    addHistory('單筆轉換: ' + val, a.wgs84_dd, ['單筆'], a.lat, a.lng, relatedHtml);
}

/* --- Batch Text Convert --- */
function handleBatchConvert() {
    const fromSys = document.getElementById('batchInputSystem').value;
    const toSys = document.getElementById('batchOutputSystem').value;
    const lines = document.getElementById('batchInput').value.split('\n').filter(l => l.trim());
    if (!lines.length) { showToast('請輸入座標', 'error'); return; }
    let out = [], ok = 0;
    lines.forEach(line => {
        const r = convertAny(line.trim(), fromSys, toSys);
        if (r.error) out.push(line.trim() + '\t[錯誤:' + r.error + ']');
        else { out.push(line.trim() + '\t' + r.value); ok++; }
    });
    document.getElementById('batchOutput').value = out.join('\n');
    document.getElementById('batchResultGroup').classList.remove('hidden');
    showToast(`完成，成功 ${ok} 筆`, 'success');
    updateGlobalStats(ok);
    addHistory('批次文字', `${lines.length}筆，成功${ok}筆`, ['批次', '文字']);
}

/* --- Excel Upload (Multiple) --- */
function initUploadZone() {
    const zone = document.getElementById('uploadZone'), fi = document.getElementById('fileInput');
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
    zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('drag-over'); if (e.dataTransfer.files.length) { processMultipleFiles(e.dataTransfer.files); } });
    document.getElementById('selectFileBtn').addEventListener('click', () => fi.click());
    fi.addEventListener('change', e => {
        if (e.target.files.length) {
            processMultipleFiles(e.target.files);
            setTimeout(() => { fi.value = ''; }, 500); // Clear input to allow re-selection
        }
    });
}

function processMultipleFiles(files) {
    document.getElementById('uploadZone').classList.add('hidden');
    document.getElementById('progressPanel').classList.remove('hidden');
    document.getElementById('resultsPanel').classList.remove('hidden');

    let fileQueue = Array.from(files);
    processNextFileInQueue(fileQueue, 0, fileQueue.length);
}

function processNextFileInQueue(queue, currentIndex, totalFiles) {
    if (queue.length === 0) {
        document.getElementById('progressPanel').classList.add('hidden');
        showToast('所有檔案轉換完成！', 'success');
        return;
    }

    const file = queue.shift();
    const pb = document.getElementById('progressBar');
    const pt = document.getElementById('progressText');
    pt.innerText = `讀取檔案: ${file.name}... (${currentIndex + 1}/${totalFiles})`;

    const reader = new FileReader();
    reader.onload = function (e) {
        const wb = XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
        let currentSheetIndex = 0;

        function processNextSheet() {
            if (currentSheetIndex >= wb.SheetNames.length) {
                processNextFileInQueue(queue, currentIndex + 1, totalFiles);
                return;
            }

            const sheetName = wb.SheetNames[currentSheetIndex];
            let data = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1 });

            if (!data.length || data.length === 1) { // Skip empty or header-only sheets
                currentSheetIndex++;
                processNextSheet();
                return;
            }

            // Auto-detect column
            const headers = data[0] || [];
            const kw = ['座標', '圖號', '電力', 'grid'];
            let colIdx = -1;
            for (let i = 0; i < headers.length; i++) {
                const h = String(headers[i] || '').toLowerCase();
                if (kw.some(k => h.includes(k))) { colIdx = i; break; }
            }

            if (colIdx === -1) {
                // fallback to first column
                colIdx = 0;
            }

            // Start Conversion
            data[0].push('WGS84_緯度(Lat)');
            data[0].push('WGS84_經度(Lng)');

            let ok = 0, err = 0;
            let mapPoints = [];
            const totalRows = data.length - 1;

            function batchConvertRow(i) {
                const end = Math.min(i + 500, data.length);
                for (; i < end; i++) {
                    const row = data[i] || [];
                    const val = String(row[colIdx] || '').trim();
                    if (val) {
                        const tp = parseTaipowerGrid(val);
                        if (tp) {
                            const r = proj4("EPSG:3828", "WGS84", [tp.x, tp.y]);
                            row.push(r[1].toFixed(6)); row.push(r[0].toFixed(6));

                            let tooltipHtml = '<table class="tooltip-table">';
                            headers.forEach((h, hi) => {
                                if (row[hi] && String(row[hi]).trim() !== '') {
                                    tooltipHtml += `<tr><th>${h}</th><td>${row[hi]}</td></tr>`;
                                }
                            });
                            tooltipHtml += '</table>';

                            let displayName = wb.SheetNames.length > 1 ? `${file.name} - ${sheetName}` : file.name;
                            mapPoints.push({
                                lat: r[1], lng: r[0],
                                tooltipHtml: tooltipHtml,
                                rowData: row,
                                headers: headers,
                                filename: displayName
                            });
                            ok++;
                        } else { row.push('轉換失敗'); row.push(''); err++; }
                    } else { row.push(''); row.push(''); }
                    data[i] = row;
                }

                const pct = Math.floor((i / totalRows) * 100);
                pb.style.width = pct + '%';
                pt.innerText = `轉換中 ${file.name} (${sheetName}): ${i}/${totalRows} (${pct}%)`;

                if (i < data.length) {
                    setTimeout(() => batchConvertRow(i), 10);
                } else {
                    let displayName = wb.SheetNames.length > 1 ? `${file.name.replace(/\.[^/.]+$/, "")}_${sheetName}` : file.name;
                    finishFileConversion(displayName, data, colIdx, ok, err, mapPoints);
                    currentSheetIndex++;
                    processNextSheet();
                }
            }
            batchConvertRow(1);
        }

        processNextSheet();
    };
    reader.readAsArrayBuffer(file);
}

function finishFileConversion(filename, data, colIdx, ok, err, mapPoints) {
    const batchId = Date.now() + Math.random() * 1000;
    const layerName = filename.replace(/\.[^/.]+$/, "");

    // Save to batches array (修正：加入 allPoints 供存檔使用)
    currentBatches.push({ id: batchId, filename, data, colIdx, allPoints: mapPoints });

    // Create Accordion UI
    const list = document.getElementById('batchResultsList');

    // Auto-collapse older items
    document.querySelectorAll('.accordion-item').forEach(el => el.classList.remove('active'));

    const item = document.createElement('div');
    item.className = 'accordion-item active'; // new one is active

    let tableHtml = `<div class="table-scroll"><table class="data-table"><thead><tr>`;
    const hdr = data[0] || [];
    hdr.forEach((c, i) => { tableHtml += `<th class="${i >= hdr.length - 2 ? 'cell-highlight' : ''}">${c}</th>`; });
    tableHtml += `</tr></thead><tbody>`;

    data.slice(1, 11).forEach(row => {
        tableHtml += '<tr>';
        // 重新修補：根據表頭長度 hdr.length 來遍歷，確保欄位不會位移
        for (let j = 0; j < hdr.length; j++) {
            const cell = row[j] !== undefined ? row[j] : ''; // 若該格無資料則補空字串
            let cls = j >= hdr.length - 2 ? 'cell-highlight' : '';
            if (cell === '轉換失敗') cls += ' cell-error';
            else if (j >= hdr.length - 2 && cell !== '') cls += ' cell-success';
            
            if (j === colIdx && row[hdr.length - 2] && row[hdr.length - 2] !== '轉換失敗') {
                const lat = row[hdr.length - 2], lng = row[hdr.length - 1];
                tableHtml += `<td class="${cls}"><a href="https://www.google.com/maps?q=${lat},${lng}" target="_blank" style="color:var(--accent-cyan);text-decoration:underline;">${cell}</a></td>`;
            } else {
                tableHtml += `<td class="${cls}">${cell}</td>`;
            }
        }
        tableHtml += '</tr>';
    });
    tableHtml += `</tbody></table></div><p style="font-size:0.8rem;color:var(--text-muted);margin-top:8px;">*預覽僅顯示前10筆資料，點擊下載可取得完整檔案</p>`;

    item.innerHTML = `
        <div class="accordion-header" onclick="this.parentElement.classList.toggle('active')">
            <div class="accordion-title">
                📄 ${filename}
            </div>
            <div style="display:flex; align-items:center; gap:20px;">
                <div class="accordion-stats">
                    <span class="result-stat success"><span class="dot"></span> ${ok} 成功</span>
                    <span class="result-stat error"><span class="dot"></span> ${err} 失敗</span>
                </div>
                <span class="accordion-icon">▼</span>
            </div>
        </div>
        <div class="accordion-content">
            ${tableHtml}
            <div class="action-bar">
                <button class="btn btn-secondary btn-sm" onclick="document.getElementById('tabMap').click()"><span class="btn-icon">🗺️</span> 切換至地圖預覽</button>
                <button class="btn btn-accent btn-sm" onclick="saveBatchToPermanent(${batchId})"><span class="btn-icon">💾</span> 永久儲存圖層</button>
                <button class="btn btn-primary btn-sm" onclick="downloadBatchExcel(${batchId})"><span class="btn-icon">📥</span> 下載 Excel</button>
                <button class="btn btn-secondary btn-sm" onclick="downloadBatchKML(${batchId})"><span class="btn-icon">🌍</span> 下載 KML</button>
            </div>
        </div>
    `;
    list.prepend(item);

    // Add map layer
    if (mapPoints.length > 0) {
        addLayerToMap(layerName, mapPoints);
    }

    updateGlobalStats(ok);
    addHistory('批次轉換: ' + layerName, `成功 ${ok} 筆`, ['Excel批次']);
}

window.downloadBatchExcel = function (batchId) {
    const batch = currentBatches.find(b => b.id === batchId);
    if (!batch) return;
    const ws = XLSX.utils.aoa_to_sheet(batch.data);
    const hdr = batch.data[0] || [];
    const latI = hdr.length - 2, lngI = hdr.length - 1;
    batch.data.forEach((row, i) => {
        if (i === 0) return;
        const lat = row[latI], lng = row[lngI];
        if (lat && lat !== '轉換失敗' && lng) {
            const cell = XLSX.utils.encode_cell({ r: i, c: batch.colIdx });
            if (ws[cell]) { ws[cell].l = { Target: `https://www.google.com/maps?q=${lat},${lng}`, Tooltip: '在地圖上查看' }; }
        }
    });
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, '轉換結果');
    XLSX.writeFile(wb, batch.filename.replace(/\.[^/.]+$/, "") + '_已轉換.xlsx');
};

window.downloadBatchKML = function (batchId) {
    const batch = currentBatches.find(b => b.id === batchId);
    if (!batch || batch.data.length <= 1) return;
    const hdr = batch.data[0], latI = hdr.length - 2, lngI = hdr.length - 1;
    let kml = '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n<Document>\n<name>' + batch.filename + '</name>';
    batch.data.slice(1).forEach((r, i) => {
        const lat = r[latI], lng = r[lngI];
        if (lat && lng && lat !== '轉換失敗') {
            kml += `\n<Placemark><name>${r[0] || 'P' + (i + 1)}</name><Point><coordinates>${lng},${lat},0</coordinates></Point></Placemark>`;
        }
    });
    kml += '\n</Document>\n</kml>';
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([kml], { type: 'application/vnd.google-earth.kml+xml' }));
    a.download = batch.filename.replace(/\.[^/.]+$/, "") + '.kml'; a.click();
};

/* --- File Merge --- */
let mergeFiles = [];
function initMergeZone() {
    const zone = document.getElementById('mergeUploadZone'), fi = document.getElementById('mergeFileInput');
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
    zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('drag-over'); handleMergeFiles(e.dataTransfer.files); });
    document.getElementById('selectMergeFilesBtn').addEventListener('click', () => fi.click());
    fi.addEventListener('change', e => handleMergeFiles(e.target.files));
    document.getElementById('mergeBtn').addEventListener('click', doMerge);
    document.getElementById('resetMergeBtn').addEventListener('click', () => {
        mergeFiles = []; document.getElementById('mergePreview').classList.add('hidden');
        document.getElementById('mergeResult').classList.add('hidden');
        document.getElementById('mergeUploadZone').classList.remove('hidden');
        document.getElementById('mergeFileInput').value = '';
    });
    document.getElementById('downloadMergedBtn').addEventListener('click', () => {
        if (!window.mergedData) return;
        const ws = XLSX.utils.aoa_to_sheet(window.mergedData);
        const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, '合併結果');
        XLSX.writeFile(wb, '合併結果.xlsx');
    });
}
function handleMergeFiles(files) {
    mergeFiles = [];
    const promises = Array.from(files).map(f => new Promise((res) => {
        const r = new FileReader();
        r.onload = e => {
            const wb = XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
            const data = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
            mergeFiles.push({ name: f.name, data, headers: data[0] || [] });
            res();
        }; r.readAsArrayBuffer(f);
    }));
    Promise.all(promises).then(() => {
        document.getElementById('mergeUploadZone').classList.add('hidden');
        document.getElementById('mergePreview').classList.remove('hidden');
        const list = document.getElementById('mergeFileList');
        list.innerHTML = mergeFiles.map((f, i) => `<div class="history-item" style="cursor:default;"><div class="history-item-header"><span class="history-item-title">📄 ${f.name}</span><span class="history-item-time">${f.data.length - 1} 筆資料</span></div><div class="history-item-details">欄位: ${f.headers.join(', ')}</div></div>`).join('');
    });
}
function doMerge() {
    if (mergeFiles.length < 2) { showToast('請至少上傳兩個檔案', 'error'); return; }
    const refHeaders = JSON.stringify(mergeFiles[0].headers);
    for (let i = 1; i < mergeFiles.length; i++) {
        if (JSON.stringify(mergeFiles[i].headers) !== refHeaders) {
            showToast(`檔案「${mergeFiles[i].name}」的欄位名稱或順序與第一個檔案不同，無法合併`, 'error'); return;
        }
    }
    window.mergedData = [mergeFiles[0].headers.slice()];
    let total = 0;
    mergeFiles.forEach(f => { f.data.slice(1).forEach(r => { window.mergedData.push(r); total++; }); });
    document.getElementById('mergeResult').classList.remove('hidden');
    document.getElementById('mergeResultText').innerText = `已合併 ${mergeFiles.length} 個檔案，共 ${total} 筆資料`;
    showToast(`合併完成，共 ${total} 筆`, 'success');
    addHistory('檔案合併', `${mergeFiles.length}個檔案，${total}筆`, ['合併']);
}

/* --- 自訂圖層管理與 IndexedDB 整合 --- */

/**
 * 點擊辨識結果後，加入自訂圖層
 */
window.addSmartPointToLayer = async function(rawInput, lat, lng) {
    const layerName = prompt("請輸入目標圖層名稱：", "我的座標") || "我的座標";
    const note = prompt("請輸入備註內容：", "");
    
    if (!customMapLayers[layerName]) customMapLayers[layerName] = [];
    
    const newPoint = {
        id: Date.now(),
        lat: lat,
        lng: lng,
        note: note,
        raw_input: rawInput,
        timestamp: new Date().toLocaleString()
    };
    
    customMapLayers[layerName].push(newPoint);
    await localforage.setItem('customMapLayers', customMapLayers);
    
    showToast(`已存入圖層：${layerName}`, 'success');
    renderCustomLayers();
    
    // 定位到該點
    currentMap.flyTo([lat, lng], 18);
};

// --- 修正側邊欄切換與全域點位搜尋同步 ---
function toggleSidebar() {
    const sidebar = document.getElementById('mapSidebar');
    sidebar.classList.toggle('collapsed');
}

/**
 * 渲染所有自訂圖層至 Leaflet 與 管理面板
 */
function renderCustomLayers() {
    if (!currentMap) return;
    
    // 1. 更新管理面板 UI (省略部分保持一致)
    const listContainer = document.getElementById('layerListItems');
    if (listContainer) {
        listContainer.innerHTML = Object.keys(customMapLayers).map(name => {
            const layerData = customMapLayers[name];
            const points = Array.isArray(layerData) ? layerData : (layerData.points || []);
            const meta = (!Array.isArray(layerData) && layerData.metadata) ? layerData.metadata : { color: '#6366f1', icon: '📍' };
            
            return `
                <div style="display:flex; align-items:center; justify-content:space-between; background:rgba(255,255,255,0.05); padding:6px 10px; border-radius:6px; border:1px solid var(--border-color); border-left: 4px solid ${meta.color} !important;">
                    <div style="display:flex; align-items:center; gap:8px; flex:1; overflow:hidden; cursor:pointer;" onclick="renameLayerPrompt('${name.replace(/'/g, "\\'")}')">
                        <span style="font-size:1.1rem; filter: drop-shadow(0 0 2px rgba(255,255,255,0.5));">${meta.icon}</span>
                        <span style="font-size:0.8rem; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${name} (${points.length})</span>
                    </div>
                    <div style="display:flex; gap:4px;">
                        <button style="background:none; border:none; cursor:pointer; font-size:0.9rem;" onclick="editLayerStyle('${name.replace(/'/g, "\\'")}')" title="更換圖示顏色">🎨</button>
                        <button style="background:none; border:none; color:var(--accent-red); cursor:pointer; font-size:0.9rem;" onclick="deleteEntireLayer('${name.replace(/'/g, "\\'")}')" title="刪除整層">🗑️</button>
                    </div>
                </div>
            `;
        }).join('') || '<div style="font-size:0.7rem; color:var(--text-muted); text-align:center;">尚無儲存圖層</div>';
    }

    // 2. 清除地圖舊圖層
    for (let name in customLayerGroups) {
        currentMap.removeLayer(customLayerGroups[name]);
        if (layerControl) layerControl.removeLayer(customLayerGroups[name]);
    }
    customLayerGroups = {};
    
    // --- 修正：重置自訂點位搜尋池，避免重複 ---
    // 我們保留原始匯入的 allMapPoints，只清除自訂圖層的部分
    window.allMapPoints = window.allMapPoints.filter(p => !p.isCustom);

    // 3. 渲染點位至地圖 (使用 MarkerCluster)
    for (const [name, data] of Object.entries(customMapLayers)) {
        const points = Array.isArray(data) ? data : (data.points || []);
        if (points.length === 0) continue;
        
        const meta = (!Array.isArray(data) && data.metadata) ? data.metadata : { color: '#6366f1', icon: '📍' };
        
        // 核心強化：聚合圖標顯示圖層 Icon
        const cluster = L.markerClusterGroup({ 
            chunkedLoading: true, 
            maxClusterRadius: 50,
            iconCreateFunction: function(cluster) {
                const count = cluster.getChildCount();
                return L.divIcon({
                    html: `<div style="background:${meta.color}; width:38px; height:38px; border-radius:50%; border:2px solid white; color:white; display:flex; flex-direction:column; align-items:center; justify-content:center; box-shadow:0 0 15px ${meta.color};">
                             <div style="font-size:12px; margin-top:2px;">${meta.icon}</div>
                             <div style="font-size:10px; font-weight:bold; line-height:1;">${count}</div>
                           </div>`,
                    className: 'custom-cluster-icon',
                    iconSize: [38, 38], iconAnchor: [19, 19]
                });
            }
        });

        const markers = points.map(p => {
            // 處理標題與格式，確保可搜尋
            let displayTitle = p.title;
            if (!displayTitle || displayTitle === "未命名") {
                if (p.note) {
                    const lines = p.note.split('\n');
                    const titleKeywords = ['姓名', '名稱', '用戶', '桿號', '編號', '戶名'];
                    for (let line of lines) {
                        if (titleKeywords.some(k => line.split(':')[0].includes(k))) {
                            displayTitle = line.split(':')[1]?.trim();
                            break;
                        }
                    }
                }
                if (!displayTitle) displayTitle = p.raw_input || name;
            }

            p.isCustom = true;
            p.filename = `${meta.icon} ${name}`;
            p.headers = ["標題", "備註", "原始輸入"];
            p.rowData = [displayTitle, p.note || "", p.raw_input || ""];
            window.allMapPoints.push(p);

            const m = L.marker([p.lat, p.lng], {
                icon: L.divIcon({
                    html: `<div style="background:${meta.color}; width:22px; height:22px; border-radius:50%; border:2px solid white; box-shadow:0 0 8px ${meta.color}; display:flex; align-items:center; justify-content:center; font-size:12px;">${meta.icon}</div>`,
                    className: 'custom-point-icon',
                    iconSize: [22, 22], iconAnchor: [11, 11]
                })
            });
            p.marker = m;

            m.on('popupopen', () => {
                setTimeout(() => {
                    const ta = document.getElementById(`note_${p.id}`);
                    if (ta) {
                        ta.style.height = 'auto';
                        ta.style.height = (ta.scrollHeight + 5) + 'px';
                    }
                }, 50);
            });

            const updatePopup = () => {
                const imgHtml = p.image ? `<img src="${p.image}" style="width:100%; border-radius:4px; margin:8px 0; cursor:pointer;" onclick="window.open(this.src)">` : '';

                // 建立圖層選項
                const layerOptions = Object.keys(customMapLayers).map(l => 
                    `<option value="${l}" ${l === name ? 'selected' : ''}>${l}</option>`
                ).join('');

                m.bindPopup(`
                    <div style="min-width:min(240px, 76vw); max-height:min(50vh, 420px); overflow-y:auto; padding:4px;">
                        <div style="margin-bottom:8px;">
                            <div style="font-size:0.7rem; color:var(--text-muted); margin-bottom:2px;">標題 (可編輯)</div>
                            <input type="text" id="title_${p.id}" value="${displayTitle}" 
                                   style="width:100%; font-size:1rem; font-weight:bold; border:1px solid rgba(0,0,0,0.1); border-radius:4px; padding:4px; color:${meta.color};">
                        </div>
                        <div style="margin-bottom:12px;">
                            <div style="font-size:0.7rem; color:var(--text-muted); margin-bottom:2px;">所屬圖層</div>
                            <select id="layer_${p.id}" style="width:100%; font-size:0.8rem; padding:4px; border-radius:4px; border:1px solid rgba(0,0,0,0.1);">
                                ${layerOptions}
                                <option value="__NEW__">+ 建立新圖層...</option>
                            </select>
                        </div>
                        <hr style="margin:8px 0; border:none; border-top:1px solid var(--border-color);">
                        ${imgHtml}
                        <textarea id="note_${p.id}" oninput="this.style.height = ''; this.style.height = this.scrollHeight + 'px'"
                                  style="width:100%; min-height:60px; font-size:0.85rem; padding:8px; margin-bottom:8px; background:rgba(0,0,0,0.03); border:1px solid rgba(0,0,0,0.1); border-radius:4px; line-height:1.5; overflow-y:hidden; resize:none;" placeholder="輸入備註...">${p.note || ''}</textarea>
                        <div style="display:flex; gap:6px;">
                            <button class="btn btn-sm btn-primary" style="flex:1; font-size:0.75rem; padding:6px; background:${meta.color}; border:none;" onclick="saveNote('${name}', ${p.id})">💾 儲存所有變更</button>
                            <label class="btn btn-sm btn-secondary" style="flex:1; font-size:0.75rem; padding:6px; cursor:pointer; text-align:center;">
                                📷 傳圖 <input type="file" hidden accept="image/*" onchange="uploadImage(event, '${name}', ${p.id})">
                            </label>
                        </div>
                        <button class="btn btn-sm btn-secondary" style="width:100%; font-size:0.75rem; margin-top:8px; color:var(--accent-red); opacity:0.7;" onclick="deleteCustomPoint('${name}', ${p.id})">🗑️ 刪除此點</button>
                    </div>
                `);
            };            updatePopup();
            return m;
        });
        
        cluster.addLayers(markers);
        customLayerGroups[name] = cluster;
        cluster.addTo(currentMap);
        if (layerControl) layerControl.addOverlay(cluster, `${meta.icon} ${name}`);
    }
}

/**
 * 將 Excel 批次直接存入永久圖層
 */
window.saveBatchToPermanent = async function(batchId) {
    const batch = currentBatches.find(b => b.id === batchId);
    if (!batch) return;
    
    const layerName = prompt("請輸入永久圖層名稱：", batch.filename.replace(/\.[^/.]+$/, "")) || "匯入圖層";
    
    if (!customMapLayers[layerName]) {
        customMapLayers[layerName] = {
            metadata: { color: '#6366f1', icon: '📍' },
            points: []
        };
    }
    
    if (Array.isArray(customMapLayers[layerName])) {
        customMapLayers[layerName] = {
            metadata: { color: '#6366f1', icon: '📍' },
            points: customMapLayers[layerName]
        };
    }
    
    const newPoints = batch.allPoints.map(p => {
        // --- 核心強化：自動提取標題 (姓名/桿號/名稱) ---
        let pointTitle = "";
        const titleKeywords = ['姓名', '名稱', '用戶', '桿號', '編號', '戶名'];
        if (p.headers && p.rowData) {
            const titleIdx = p.headers.findIndex(h => titleKeywords.some(k => h.includes(k)));
            if (titleIdx !== -1) pointTitle = String(p.rowData[titleIdx]);
        }
        
        let detailedNote = "";
        if (p.headers && p.rowData) {
            detailedNote = p.headers.map((h, i) => {
                const val = p.rowData[i];
                if (val !== undefined && val !== null && String(val).trim() !== '') return `${h}: ${val}`;
                return null;
            }).filter(x => x).join('\n');
        }

        return {
            id: Date.now() + Math.random(),
            lat: p.lat,
            lng: p.lng,
            title: pointTitle || "未命名", // 儲存專屬標題
            note: detailedNote,
            raw_input: p.filename, 
            timestamp: new Date().toLocaleString()
        };
    });
    
    customMapLayers[layerName].points = [...customMapLayers[layerName].points, ...newPoints];
    await localforage.setItem('customMapLayers', customMapLayers);
    renderCustomLayers();
    showToast(`已將 ${newPoints.length} 筆資料存入「${layerName}」`, 'success');
};

/**
 * 編輯圖層風格 (顏色與圖標)
 */
window.editLayerStyle = async function(name) {
    const layerData = customMapLayers[name];
    const currentMeta = (!Array.isArray(layerData) && layerData.metadata) ? layerData.metadata : { color: '#6366f1', icon: '📍' };
    
    const newColor = prompt("請輸入圖層顏色 (Hex 格式，如 #ff0000)：", currentMeta.color);
    const newIcon = prompt("請輸入圖層代表圖標 (Emoji)：", currentMeta.icon);
    
    if (newColor || newIcon) {
        const points = Array.isArray(layerData) ? layerData : layerData.points;
        customMapLayers[name] = {
            metadata: { 
                color: newColor || currentMeta.color, 
                icon: newIcon || currentMeta.icon 
            },
            points: points
        };
        await localforage.setItem('customMapLayers', customMapLayers);
        renderCustomLayers();
        showToast('圖層風格已更新', 'success');
    }
};

/**
 * 刪除單點位 (相容新舊結構)
 */
window.deleteCustomPoint = async function(layerName, id) {
    if (!confirm('確定要刪除此點位嗎？')) return;
    
    const layerData = customMapLayers[layerName];
    if (layerData) {
        if (Array.isArray(layerData)) {
            customMapLayers[layerName] = layerData.filter(p => p.id !== id);
        } else {
            customMapLayers[layerName].points = layerData.points.filter(p => p.id !== id);
        }
        
        const points = Array.isArray(customMapLayers[layerName]) ? customMapLayers[layerName] : customMapLayers[layerName].points;
        if (points.length === 0) {
            delete customMapLayers[layerName];
        }
        await localforage.setItem('customMapLayers', customMapLayers);
        renderCustomLayers();
        showToast('已刪除', 'info');
    }
};

/**
 * 儲存單點所有資訊 (包含標題、筆記、更換圖層)
 */
window.saveNote = async function(oldLayerName, id) {
    const titleInput = document.getElementById(`title_${id}`);
    const textarea = document.getElementById(`note_${id}`);
    const layerSelect = document.getElementById(`layer_${id}`);
    
    if (!customMapLayers[oldLayerName]) return;

    // 取得原本的點位資料
    const oldLayerData = customMapLayers[oldLayerName];
    const oldPoints = Array.isArray(oldLayerData) ? oldLayerData : oldLayerData.points;
    const pointIdx = oldPoints.findIndex(p => p.id === id);
    
    if (pointIdx === -1) return;
    const point = oldPoints[pointIdx];

    // 更新內容
    if (titleInput) point.title = titleInput.value;
    if (textarea) point.note = textarea.value;

    let newLayerName = layerSelect ? layerSelect.value : oldLayerName;
    if (newLayerName === "__NEW__") {
        newLayerName = prompt("請輸入新圖層名稱：") || oldLayerName;
    }

    // 處理圖層搬移
    if (newLayerName !== oldLayerName) {
        // 從舊圖層移除
        oldPoints.splice(pointIdx, 1);
        if (oldPoints.length === 0) delete customMapLayers[oldLayerName];

        // 加入新圖層
        if (!customMapLayers[newLayerName]) {
            customMapLayers[newLayerName] = {
                metadata: { color: '#6366f1', icon: '📍' },
                points: []
            };
        }
        
        // 確保新圖層結構正確
        if (Array.isArray(customMapLayers[newLayerName])) {
            customMapLayers[newLayerName].push(point);
        } else {
            customMapLayers[newLayerName].points.push(point);
        }
        showToast(`已更新並移至圖層：${newLayerName}`, 'success');
    } else {
        showToast('已更新內容', 'success');
    }

    await localforage.setItem('customMapLayers', customMapLayers);
    renderCustomLayers();
};

const IMAGE_MAX_BYTES = 2 * 1024 * 1024;      // 2MB 最後防線
const IMAGE_TARGET_BYTES = 1024 * 1024;       // 1MB 目標上限（localforage/IndexedDB 效能與 JSON 匯出友善）
const IMAGE_INITIAL_MAX_EDGE = 1600;          // 預設長邊上限 1600px

function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
}

function estimateDataUrlBytes(dataUrl) {
    if (!dataUrl || typeof dataUrl !== 'string') return 0;
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) return 0;
    const b64 = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
    const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.onerror = () => reject(new Error('讀取圖片檔案失敗'));
        reader.readAsDataURL(file);
    });
}

async function loadImageSourceWithExif(file) {
    // 優先使用 createImageBitmap({ imageOrientation: 'from-image' }) 自動依 EXIF 轉正並避免雙重旋轉
    if (typeof createImageBitmap === 'function') {
        try {
            const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
            return {
                source: bitmap,
                width: bitmap.width,
                height: bitmap.height,
                cleanup: () => { try { bitmap.close(); } catch (e) {} }
            };
        } catch (e) {
            // 退回 <img> 載入（現代瀏覽器同樣自動依 EXIF orientation 渲染）
        }
    }

    const objectUrl = URL.createObjectURL(file);
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('瀏覽器無法解碼此圖片格式'));
            el.src = objectUrl;
        });
        return {
            source: img,
            width: img.naturalWidth || img.width,
            height: img.naturalHeight || img.height,
            cleanup: () => URL.revokeObjectURL(objectUrl)
        };
    } catch (err) {
        URL.revokeObjectURL(objectUrl);
        throw err;
    }
}

function isSupportedImageFile(file) {
    if (!file) return false;
    if (file.type && file.type.startsWith('image/')) return true;
    return /\.(jpe?g|png|webp|gif|bmp|heic|heif|avif)$/i.test(file.name || '');
}

/**
 * 收藏點位圖片自動壓縮：
 * - 儲存使用 localforage（優先 IndexedDB），預設壓縮目標 ≤ 1MB、最後防線 2MB。
 * - GIF ≤ 2MB 保留原檔動畫；> 2MB 轉靜態 JPEG 首幀壓縮。
 * - PNG / WebP ≤ 1MB 且長邊 ≤ 1600px 保留透明背景原檔；否則填白底轉 JPEG 壓縮。
 * - 透過 createImageBitmap(from-image) 或 <img> 自動處理 EXIF 方向，直式照片不變橫。
 */
async function compressImageForFavorite(file) {
    if (!isSupportedImageFile(file)) {
        throw new Error('不支援的檔案格式，請選擇圖片檔');
    }

    const mime = (file.type || '').toLowerCase();
    const isGif = mime === 'image/gif' || /\.gif$/i.test(file.name || '');
    const isAlphaFormat = mime === 'image/png' || mime === 'image/webp' || /\.(png|webp)$/i.test(file.name || '');

    // GIF 若不超過 2MB，保留動畫原檔
    if (isGif && file.size <= IMAGE_MAX_BYTES) {
        const dataUrl = await readFileAsDataUrl(file);
        return {
            dataUrl,
            originalSize: file.size,
            finalSize: file.size,
            compressed: false,
            note: '保留 GIF 原檔'
        };
    }

    const loaded = await loadImageSourceWithExif(file);
    try {
        const srcW = loaded.width;
        const srcH = loaded.height;
        const maxSrcEdge = Math.max(srcW, srcH);
        if (!srcW || !srcH) {
            throw new Error('無法取得圖片尺寸');
        }

        // 小檔 PNG/WebP 且長邊 ≤ 1600px 時保留透明背景與原畫質
        if (isAlphaFormat && file.size <= IMAGE_TARGET_BYTES && maxSrcEdge <= IMAGE_INITIAL_MAX_EDGE) {
            const dataUrl = await readFileAsDataUrl(file);
            return {
                dataUrl,
                originalSize: file.size,
                finalSize: file.size,
                width: srcW,
                height: srcH,
                compressed: false,
                note: '保留原檔'
            };
        }

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            throw new Error('瀏覽器不支援 Canvas 圖片壓縮');
        }

        const renderToJpegDataUrl = (maxEdge, quality) => {
            const scale = maxSrcEdge > maxEdge ? maxEdge / maxSrcEdge : 1;
            const outW = Math.max(1, Math.round(srcW * scale));
            const outH = Math.max(1, Math.round(srcH * scale));
            canvas.width = outW;
            canvas.height = outH;
            // 透明背景（PNG/WebP/GIF）轉 JPEG 前先填白底，避免變黑底
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, outW, outH);
            ctx.drawImage(loaded.source, 0, 0, outW, outH);
            const dataUrl = canvas.toDataURL('image/jpeg', quality);
            return {
                dataUrl,
                size: estimateDataUrlBytes(dataUrl),
                width: outW,
                height: outH,
                quality
            };
        };

        let best = null;
        // 第一輪：長邊 1600px，品質從 0.8 逐步降低至 0.4
        const initialQualities = [0.8, 0.7, 0.6, 0.5, 0.4];
        for (const q of initialQualities) {
            const attempt = renderToJpegDataUrl(IMAGE_INITIAL_MAX_EDGE, q);
            if (!best || attempt.size < best.size) best = attempt;
            if (attempt.size <= IMAGE_TARGET_BYTES) {
                best = attempt;
                break;
            }
        }

        // 第二輪：若仍超過目標大小 1MB，逐步縮小長邊並降低品質
        if (!best || best.size > IMAGE_TARGET_BYTES) {
            const fallbackEdges = [1280, 960, 720];
            const fallbackQualities = [0.7, 0.55, 0.4];
            outer: for (const edge of fallbackEdges) {
                for (const q of fallbackQualities) {
                    const attempt = renderToJpegDataUrl(edge, q);
                    if (!best || attempt.size < best.size) best = attempt;
                    if (attempt.size <= IMAGE_TARGET_BYTES) {
                        best = attempt;
                        break outer;
                    }
                }
            }
        }

        if (!best || best.size > IMAGE_MAX_BYTES) {
            const cur = best ? formatFileSize(best.size) : '未知';
            throw new Error(`圖片壓縮後仍超過 2MB（目前 ${cur}），請更換較小圖片`);
        }

        let note = '';
        if (isGif) {
            note = 'GIF 超過 2MB，已轉靜態圖壓縮';
        } else if (isAlphaFormat) {
            note = '已轉 JPEG（透明背景補白底）';
        }

        // 小檔 JPEG（≤ 1MB 且長邊 ≤ 1600px）若重編碼反而變大，保留原檔（若 ≤ 2MB）
        const isJpeg = mime === 'image/jpeg' || mime === 'image/jpg' || /\.jpe?g$/i.test(file.name || '');
        if (isJpeg && file.size <= IMAGE_TARGET_BYTES && maxSrcEdge <= IMAGE_INITIAL_MAX_EDGE && best.size >= file.size) {
            const rawUrl = await readFileAsDataUrl(file);
            return {
                dataUrl: rawUrl,
                originalSize: file.size,
                finalSize: file.size,
                width: srcW,
                height: srcH,
                compressed: false,
                note: '原圖已符合尺寸與大小'
            };
        }

        return {
            dataUrl: best.dataUrl,
            originalSize: file.size,
            finalSize: best.size,
            width: best.width,
            height: best.height,
            compressed: true,
            note
        };
    } finally {
        loaded.cleanup();
    }
}

window.compressImageForFavorite = compressImageForFavorite;

function serializeCustomMapLayersForStorage(layers) {
    const out = {};
    for (const [name, data] of Object.entries(layers || {})) {
        const stripMarker = (p) => {
            if (!p || typeof p !== 'object') return p;
            const { marker, ...rest } = p;
            return rest;
        };
        if (Array.isArray(data)) {
            out[name] = data.map(stripMarker);
        } else if (data && typeof data === 'object') {
            out[name] = {
                ...data,
                points: Array.isArray(data.points) ? data.points.map(stripMarker) : []
            };
        }
    }
    return out;
}

/**
 * 上傳圖片處理（自動壓縮 + EXIF 轉正 + 2MB 最後防線）
 */
window.uploadImage = async function(event, layerName, id) {
    const input = event && event.target;
    const file = input && input.files ? input.files[0] : null;
    if (!file) return;

    const labelEl = input.closest ? input.closest('label') : null;
    const firstTextNode = labelEl ? Array.from(labelEl.childNodes).find(n => n.nodeType === 3) : null;
    const originalText = firstTextNode ? firstTextNode.nodeValue : null;

    input.disabled = true;
    if (firstTextNode) firstTextNode.nodeValue = '⏳ 壓縮中... ';
    if (labelEl) labelEl.style.opacity = '0.75';
    showToast('正在壓縮處理圖片...', 'info');

    try {
        const result = await compressImageForFavorite(file);
        if (result.finalSize > IMAGE_MAX_BYTES) {
            throw new Error(`圖片壓縮後仍超過 2MB（目前 ${formatFileSize(result.finalSize)}），請更換較小圖片`);
        }

        const layerData = customMapLayers[layerName];
        const points = Array.isArray(layerData) ? layerData : (layerData && layerData.points);
        const point = points ? points.find(p => p.id === id) : null;
        if (!point) {
            throw new Error('找不到對應的收藏點位');
        }

        point.image = result.dataUrl;
        await localforage.setItem('customMapLayers', serializeCustomMapLayersForStorage(customMapLayers));

        if (result.compressed) {
            const noteText = result.note ? ` · ${result.note}` : '';
            showToast(`圖片已自動壓縮並上傳（${formatFileSize(result.originalSize)} → ${formatFileSize(result.finalSize)}）${noteText}`, 'success');
        } else {
            const noteText = result.note ? ` · ${result.note}` : '';
            showToast(`圖片已上傳（${formatFileSize(result.finalSize)}）${noteText}`, 'success');
        }
        renderCustomLayers();
    } catch (err) {
        console.error('uploadImage failed:', err);
        showToast(`圖片上傳失敗：${(err && err.message) || '無法讀取或壓縮此圖片格式'}`, 'error');
    } finally {
        input.disabled = false;
        input.value = '';
        if (firstTextNode && originalText !== null) firstTextNode.nodeValue = originalText;
        if (labelEl) labelEl.style.opacity = '';
    }
};

/**
 * 刪除整層圖層
 */
window.deleteEntireLayer = async function(name) {
    const layerData = customMapLayers[name];
    const points = Array.isArray(layerData) ? layerData : (layerData.points || []);
    
    if (!confirm(`確定要刪除整個「${name}」圖層嗎？(內含 ${points.length} 個點位)`)) return;
    
    delete customMapLayers[name];
    await localforage.setItem('customMapLayers', customMapLayers);
    renderCustomLayers();
    showToast(`圖層「${name}」已移除`, 'info');
};

/**
 * 圖層更名
 */
window.renameLayerPrompt = async function(oldName) {
    const newName = prompt(`請輸入「${oldName}」的新名稱：`, oldName);
    if (!newName || newName === oldName) return;
    
    if (customMapLayers[newName]) {
        showToast('名稱已存在', 'error');
        return;
    }
    
    customMapLayers[newName] = customMapLayers[oldName];
    delete customMapLayers[oldName];
    
    await localforage.setItem('customMapLayers', customMapLayers);
    renderCustomLayers();
    showToast('圖層已更名', 'success');
};

/**
 * 將 Excel 批次直接存入永久圖層
 */
window.saveBatchToPermanent = async function(batchId) {
    const batch = currentBatches.find(b => b.id === batchId);
    if (!batch) return;
    
    const layerName = prompt("請輸入永久圖層名稱：", batch.filename.replace(/\.[^/.]+$/, "")) || "匯入圖層";
    
    if (!customMapLayers[layerName]) {
        customMapLayers[layerName] = {
            metadata: { color: '#6366f1', icon: '📍' },
            points: []
        };
    }
    
    // 如果原本是舊格式(陣列)，轉為新格式
    if (Array.isArray(customMapLayers[layerName])) {
        customMapLayers[layerName] = {
            metadata: { color: '#6366f1', icon: '📍' },
            points: customMapLayers[layerName]
        };
    }
    
    const newPoints = batch.allPoints.map(p => {
        // --- 核心強化：將原始匯入的所有欄位資訊整合成詳細備註 ---
        let detailedNote = "";
        if (p.headers && p.rowData) {
            detailedNote = p.headers.map((h, i) => {
                const val = p.rowData[i];
                if (val !== undefined && val !== null && String(val).trim() !== '') {
                    return `${h}: ${val}`;
                }
                return null;
            }).filter(x => x).join('\n');
        } else {
            detailedNote = `來自檔案: ${batch.filename}`;
        }
        // --------------------------------------------------

        return {
            id: Date.now() + Math.random(),
            lat: p.lat,
            lng: p.lng,
            note: detailedNote,
            raw_input: p.filename, 
            timestamp: new Date().toLocaleString()
        };
    });
    
    customMapLayers[layerName].points = [...customMapLayers[layerName].points, ...newPoints];
    await localforage.setItem('customMapLayers', customMapLayers);
    renderCustomLayers();
    showToast(`已將 ${newPoints.length} 筆資料存入「${layerName}」`, 'success');
};

function exportCustomLayers() {
    const keys = Object.keys(customMapLayers || {});
    if (!keys.length) {
        showToast('目前尚無已儲存的自訂圖層可匯出', 'info');
        return;
    }
    const blob = new Blob([JSON.stringify(customMapLayers, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `nopower_layers_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    showToast('已匯出圖層 JSON 檔案', 'success');
}

function importCustomLayers(event) {
    const file = event?.target?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (e) => {
        try {
            const imported = JSON.parse(e.target.result);
            if (!imported || typeof imported !== 'object') throw new Error('Invalid format');
            Object.assign(customMapLayers, imported);
            await localforage.setItem('customMapLayers', customMapLayers);
            renderCustomLayers();
            showToast('成功匯入圖層資料', 'success');
        } catch (err) {
            showToast('圖層 JSON 格式無效，匯入失敗', 'error');
        } finally {
            event.target.value = '';
        }
    };
    reader.readAsText(file);
}

