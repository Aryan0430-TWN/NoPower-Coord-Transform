/* app.js - UI Logic */
let currentMap = null, layerControl = null, mapLayers = {};
let conversionHistory = JSON.parse(localStorage.getItem('tp_hist') || '[]');
let totalConverted = parseInt(localStorage.getItem('tp_total') || '0', 10);

// For multiple batch processing
let currentBatches = [];

document.addEventListener('DOMContentLoaded', () => {
    initTabs(); initUploadZone(); initMergeZone(); renderHistory(); updateStats(); initMap();
    document.getElementById('singleConvertBtn').addEventListener('click', handleSingleConvert);
    document.getElementById('batchConvertBtn').addEventListener('click', handleBatchConvert);
    document.getElementById('clearMapBtn').addEventListener('click', clearAllLayers);
    document.getElementById('fitBoundsBtn').addEventListener('click', fitMapBounds);
    document.getElementById('fullscreenMapBtn').addEventListener('click', toggleMapFullscreen);
    document.getElementById('toggleSidebarBtn').addEventListener('click', () => document.getElementById('mapSidebar').classList.toggle('collapsed'));
    document.getElementById('closeSidebarBtn').addEventListener('click', () => document.getElementById('mapSidebar').classList.add('collapsed'));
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
function addHistory(title, details, tags, lat, lng, extraHtml) {
    const item = { id: Date.now(), title, details, tags, lat, lng, extraHtml, timestamp: new Date().toLocaleString() };
    conversionHistory.unshift(item);
    if (conversionHistory.length > 50) conversionHistory.pop();
    try { localStorage.setItem('tp_hist', JSON.stringify(conversionHistory)); } catch (e) { }
    renderHistory();
}
function clearHistory() { conversionHistory = []; localStorage.removeItem('tp_hist'); renderHistory(); showToast('歷史紀錄已清除', 'info'); }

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
    currentMap = L.map('mapView').setView([23.5, 121], 7);

    const baseLayers = {
        "Google 街道圖": L.tileLayer('https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', { attribution: '© Google Maps', maxZoom: 20 }),
        "Google 衛星影像": L.tileLayer('https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}', { attribution: '© Google Maps', maxZoom: 20 }),
        "Google 混合圖": L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', { attribution: '© Google Maps', maxZoom: 20 }),
        "OpenStreetMap": L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors', maxZoom: 19 }),
        "全球地形圖 (OpenTopoMap)": L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { attribution: '© OpenTopoMap', maxZoom: 17 }),
        "國土測繪通用電子地圖": L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', { attribution: '© 內政部國土測繪中心', maxZoom: 20 })
    };

    const overlayLayers = {
        "地籍圖(需放大至街道層級)": L.tileLayer('https://wmts.nlsc.gov.tw/wmts/LAND_OPENDATA/default/GoogleMapsCompatible/{z}/{y}/{x}', { attribution: '© 內政部國土測繪中心', maxZoom: 20, minZoom: 15 }),
        "段籍圖(需放大)": L.tileLayer('https://wmts.nlsc.gov.tw/wmts/LANDSECT/default/GoogleMapsCompatible/{z}/{y}/{x}', { attribution: '© 內政部國土測繪中心', maxZoom: 20, minZoom: 10 })
    };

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

    baseLayers["Google 街道圖"].addTo(currentMap);
    layerControl = L.control.layers(baseLayers, overlayLayers, { collapsed: false }).addTo(currentMap);

    currentMap.on('contextmenu', function (e) {
        showContextMenu(e.latlng, e.originalEvent);
    });
    currentMap.on('movestart', hideContextMenu);
    currentMap.on('click', function (e) {
        hideContextMenu();
        document.getElementById('mapSidebar').classList.add('collapsed');
    });

    document.addEventListener('click', function (e) {
        if (contextMenuEl && !contextMenuEl.contains(e.target)) {
            hideContextMenu();
        }
    });
}

let contextMenuEl = null;

function showContextMenu(latlng, originalEvent) {
    hideContextMenu();

    contextMenuEl = document.createElement('div');
    contextMenuEl.className = 'custom-context-menu';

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
    item2.innerHTML = '📍 複製此座標';
    item2.onclick = (e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(`${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}`);
        showToast('已複製', 'success');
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
    clearTimeout(searchTimeout);
    const keyword = e.target.value.trim().toLowerCase();
    searchTimeout = setTimeout(() => executeSearch(keyword), 300);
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

    if (results.length === 0) {
        container.innerHTML = '<div style="text-align:center; color:var(--text-muted); padding:20px;">找不到符合的資料</div>';
        return;
    }

    let listHtml = `<div style="font-size:0.8rem; color:var(--text-muted); margin-bottom:8px;">找到 ${results.length} 筆資料${results.length > 100 ? ' (僅顯示前100筆)' : ''}：</div>`;
    results.slice(0, 100).forEach((res, idx) => {
        listHtml += `
            <div class="search-result-item" onclick="clickSearchResult(${idx})">
                <div style="font-weight:bold; margin-bottom:6px; color:var(--accent-secondary); font-size:0.75rem;">📄 ${res.point.filename}</div>
                ${res.html}
            </div>
        `;
    });
    container.innerHTML = listHtml;
}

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
    totalConverted++; localStorage.setItem('tp_total', totalConverted); updateStats();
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
    totalConverted += ok; localStorage.setItem('tp_total', totalConverted); updateStats();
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
    const batchId = Date.now() + Math.floor(Math.random() * 1000);
    const layerName = filename.replace(/\.[^/.]+$/, "");

    // Save to batches array
    currentBatches.push({ id: batchId, filename, data, colIdx });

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
        row.forEach((cell, j) => {
            let cls = j >= row.length - 2 ? 'cell-highlight' : '';
            if (cell === '轉換失敗') cls += ' cell-error';
            else if (j >= row.length - 2 && cell !== '') cls += ' cell-success';

            if (j === colIdx && row[row.length - 2] && row[row.length - 2] !== '轉換失敗') {
                const lat = row[row.length - 2], lng = row[row.length - 1];
                tableHtml += `<td class="${cls}"><a href="https://www.google.com/maps?q=${lat},${lng}" target="_blank" style="color:var(--accent-cyan);text-decoration:underline;">${cell}</a></td>`;
            } else {
                tableHtml += `<td class="${cls}">${cell !== undefined ? cell : ''}</td>`;
            }
        });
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

    totalConverted += ok; localStorage.setItem('tp_total', totalConverted); updateStats();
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
