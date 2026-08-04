/**
 * search_addon.js - 智慧搜尋全功能版 (UI 排版終極優化)
 */

function normalizeText(str) {
    if (!str) return '';
    return String(str)
        .replace(/[\uff01-\uff5e]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xfee0); })
        .replace(/\u3000/g, ' ').replace(/\s+/g, '').toLowerCase();
}

function fuzzyMatch(dbText, queryText, useStar) {
    if (!queryText || !dbText) return false;
    if (useStar && queryText.includes('*')) {
        const pattern = queryText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.');
        try { const regex = new RegExp(pattern, 'i'); if (regex.test(dbText)) return true; } catch(e) {}
    }
    if (dbText.includes(queryText)) return true;
    if (useStar && queryText.length >= 2) {
        for (let i = 0; i < queryText.length; i++) {
            const fuzzyQuery = queryText.substring(0, i) + '.' + queryText.substring(i + 1);
            try { const regex = new RegExp(fuzzyQuery, 'i'); if (regex.test(dbText)) return true; } catch(e) {}
        }
    }
    return false;
}

window.searchExternalAddress = async function(query) {
    if (!query) return;
    showToast('正在請求專業圖資定位...', 'info');
    try {
        const apiUrl = `https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?f=json&singleLine=${encodeURIComponent(query)}&maxLocations=1&countryCode=TWN`;
        const response = await fetch(apiUrl);
        const data = await response.json();
        if (data && data.candidates && data.candidates.length > 0) {
            const c = data.candidates[0];
            performExternalLocation(c.location.y, c.location.x, query, c.address);
            showToast('外部定位成功', 'success');
        } else { showToast('政府資料庫找不到此地址', 'error'); }
    } catch (error) { showToast('外部搜尋服務連線失敗', 'error'); }
};

let externalMarkerGroup = null;
function performExternalLocation(lat, lon, query, fullName) {
    if (!currentMap) return;
    if (!externalMarkerGroup) externalMarkerGroup = L.layerGroup().addTo(currentMap);
    externalMarkerGroup.clearLayers();
    const blueIcon = L.divIcon({
        html: `<div style="background:#3b82f6; width:20px; height:20px; border:3px solid #fff; border-radius:50%; box-shadow:0 0 15px rgba(59,130,246,0.8); position:relative; animation: pulse-blue 2s infinite;">
                <div style="position:absolute; bottom:-25px; left:50%; transform:translateX(-50%); white-space:nowrap; background:#1e3a8a; color:#fff; padding:3px 8px; border-radius:4px; font-size:11px; font-weight:700;">外部地址: ${query}</div>
               </div>
               <style>@keyframes pulse-blue { 0% { box-shadow: 0 0 0 0 rgba(59, 130, 246, 0.7); } 70% { box-shadow: 0 0 0 15px rgba(59, 130, 246, 0); } 100% { box-shadow: 0 0 0 0 rgba(59, 130, 246, 0); } }</style>`,
        className: 'external-address-marker', iconSize: [20, 20], iconAnchor: [10, 10]
    });
    L.marker([lat, lon], { icon: blueIcon }).addTo(externalMarkerGroup).bindPopup(`<b>📍 外部地址定位</b><br>${query}<br><small>${fullName}</small>`).openPopup();
    currentMap.flyTo([lat, lon], 19, { animate: true, duration: 2.0 });
    currentMap.eachLayer(layer => { if (layer.options && layer.options.attribution && layer.options.attribution.includes('國土測繪')) layer.addTo(currentMap); });
}

window.executeSearch = function(keyword) {
    const container = document.getElementById('mapSearchResults');
    if (!keyword) { 
        if (container) container.innerHTML = '<div class="empty-state">🔎 輸入關鍵字開始搜尋</div>'; 
        return; 
    }
    
    // --- 強制觸發：智慧辨識與自動定位邏輯 ---
    const smartGuess = typeof guessCoordinateSystem !== 'undefined' ? guessCoordinateSystem(keyword) : null;
    if (smartGuess) {
        const cleanInput = keyword.toUpperCase().replace(/\s/g, '');
        // 只要是 9 碼或 11 碼的圖號格式，或符合座標格式
        const isGrid = /^[A-Z]\d{4}[A-H][A-E]\d{2}(\d{2})?$/.test(cleanInput);
        const isWgs = /^(\d{2}\.\d+)[,\s]+(\d{3}\.\d+)$/.test(cleanInput);

        if (isGrid || isWgs) {
            console.log("偵測到精確格式，執行自動定位:", cleanInput);
            if (typeof locateSmartPoint === 'function') {
                locateSmartPoint(smartGuess.lat, smartGuess.lng);
            }
        }
    }
    // ---------------------------------

    const useStar = document.getElementById('chkStarMatch')?.checked, usePhonetic = document.getElementById('chkPhoneticMatch')?.checked;
    const searchKey = normalizeText(keyword);
    let queryPhonetic = (usePhonetic && typeof pinyinPro !== 'undefined') ? pinyinPro.pinyin(searchKey, { toneType: 'none', type: 'array' }).join('') : null;
    const results = (window.allMapPoints || []).filter(p => {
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
    window.currentSearchResults = results;
    window.renderSearchResults_Addon(results, keyword);
};

// --- 強制重新綁定事件，確保使用此版本的 executeSearch ---
(function() {
    const searchInput = document.getElementById('mapSearchInput');
    if (searchInput) {
        // 先移除舊的，再加新的 (避免 app.js 的干擾)
        searchInput.oninput = function(e) {
            clearTimeout(window.searchTimeout);
            const val = e.target.value.trim();
            window.searchTimeout = setTimeout(() => {
                window.executeSearch(val);
            }, 300);
        };
    }
})();
// ----------------------------------------------------


window.renderSearchResults_Addon = function(results, query) {
    const container = document.getElementById('mapSearchResults');
    if (!container || !results) return;

    // --- 新增：智慧辨識座標注入 ---
    const smartGuess = typeof guessCoordinateSystem !== 'undefined' ? guessCoordinateSystem(query) : null;
    let smartHtml = '';
    if (smartGuess) {
        smartHtml = `
            <div class="search-result-item smart-match" style="background: rgba(99,102,241,0.2); border: 1px solid var(--accent-cyan); border-radius: 8px; margin-bottom: 12px; animation: pulse 2s infinite; cursor: default; padding: 16px !important; border-left: 4px solid var(--accent-cyan) !important;">
                <div style="font-weight:bold; color:var(--accent-cyan); display:flex; justify-content:space-between; margin-bottom: 6px;">
                    <span style="font-size: 1rem;">📍 辨識為${smartGuess.label}</span>
                    <span style="font-size:0.7rem; background:var(--accent-cyan); color:white; padding:2px 8px; border-radius:4px; font-weight:800;">AUTO</span>
                </div>
                <div style="font-size:1.1rem; font-family: 'Consolas', monospace; letter-spacing: 1.5px; color:#fff; margin: 8px 0;">${smartGuess.value}</div>
                <div style="display:flex; gap:10px; margin-top:12px;">
                    <button class="btn btn-primary btn-sm" style="flex:1; padding:10px; font-size:0.8rem; background:#6366f1; border:none; border-radius:6px; color:#fff; font-weight:700; cursor:pointer;" onclick="locateSmartPoint(${smartGuess.lat}, ${smartGuess.lng})">🚀 直接定位</button>
                    <button class="btn btn-secondary btn-sm" style="flex:1; padding:10px; font-size:0.8rem; background:rgba(255,255,255,0.1); border:1px solid rgba(255,255,255,0.2); border-radius:6px; color:#fff; font-weight:700; cursor:pointer;" onclick="addSmartPointToLayer('${smartGuess.value}', ${smartGuess.lat}, ${smartGuess.lng})">⭐ 加入圖層</button>
                </div>
            </div>
        `;
    }

    if (results.length === 0) {
        const totalCount = window.allMapPoints ? window.allMapPoints.length : 0;
        container.innerHTML = smartHtml + `<div class="empty-state" style="padding: 30px 15px; text-align:center;"><p style="font-size:0.85rem; color:var(--text-secondary); margin-bottom:15px;">目前的 ${totalCount.toLocaleString()} 筆資料中找不到「${query}」</p><button class="btn btn-accent btn-sm" style="width:100%; padding: 12px; cursor:pointer; background:#3b82f6; color:#fff; border:none; border-radius:6px; font-weight:700;" onclick="searchExternalAddress('${query}')">📍 嘗試政府地址精確定位</button></div>`;
        return;
    }
    let html = smartHtml + `<div style="padding:10px 14px; font-size:0.7rem; color:var(--text-muted); border-bottom:1px solid var(--border-color); display:flex; justify-content:space-between; align-items:center;"><span>FOUND ${results.length} RESULTS</span><button class="btn btn-secondary" style="font-size:0.6rem; padding:4px 8px; height:auto; cursor:pointer; background:rgba(59,130,246,0.15); color:#60a5fa; border:1px solid #3b82f6;" onclick="searchExternalAddress('${query}')">外部搜尋定位</button></div>`;
    
    results.slice(0, 100).forEach((p) => {
        // --- 強大的表頭辨識邏輯 (相容動態提取) ---
        let displayTitle = "未命名";
        let displayAddress = "";
        let displayCoord = "無";

        if (p.headers && p.rowData) {
            let nameIdx = -1, addrIdx = -1, coordIdx = -1;
            p.headers.forEach((h, i) => {
                const head = String(h);
                if ((head.includes('名稱') || head.includes('姓名') || head.includes('標題') || head.includes('用戶') || head.includes('桿號') || head.includes('編號') || head.includes('戶名')) && !head.includes('地址')) nameIdx = i;
                if (head.includes('地址') || head.includes('路名') || head.includes('備註')) addrIdx = i;
                if (head.includes('圖號') || head.includes('座標') || head.includes('原始')) coordIdx = i;
            });
            displayTitle = String(p.rowData[nameIdx !== -1 ? nameIdx : 0] || '未命名').trim();
            displayAddress = String(p.rowData[addrIdx !== -1 ? addrIdx : 1] || '').trim();
            displayCoord = String(p.rowData[coordIdx !== -1 ? coordIdx : 2] || '無').trim();
        } else if (p.title) {
            displayTitle = p.title;
            displayAddress = p.note || "";
        }

        const lat = p.lat, lng = p.lng;
        const fileName = p.filename || "原始圖資";

        const highlight = (t) => {
            if (!query || query.includes('*')) return t;
            const re = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
            return String(t).replace(re, '<span style="color:var(--accent-amber);font-weight:700;">$1</span>');
        };

        html += `<div class="search-result-item" style="padding:16px; border-bottom:1px solid var(--border-color); cursor:pointer;" onclick="focusSearchResult_Addon(${lat}, ${lng}, '${displayTitle.replace(/'/g, "\\'")}')">
                <div style="font-size:0.7rem; color:var(--accent-secondary); margin-bottom:4px; opacity:0.8;">📄 ${fileName}</div>
                <span class="result-main-title" style="font-weight:700; color:#fff; display:block; margin-bottom:8px; font-size:1.05rem;">${highlight(displayTitle)}</span>
                ${displayAddress && displayAddress !== displayTitle ? `<div style="font-size:0.85rem; color:#cbd5e1; margin-bottom:8px; line-height:1.4; max-height:3.5em; overflow:hidden; text-overflow:ellipsis;">${highlight(displayAddress.substring(0, 150))}</div>` : ''}
                <div style="font-size:0.75rem; color:var(--text-muted); font-family:monospace;">WGS84: ${lat.toFixed(6)}, ${lng.toFixed(6)}</div>
            </div>`;
    });
    container.innerHTML = html;
};

window.focusSearchResult_Addon = function(lat, lng, title) {
    if(!currentMap) return;
    currentMap.flyTo([lat, lng], 19, { animate: true, duration: 2.0 });
    window.allMapPoints.forEach(p => { if (Math.abs(p.lat - lat) < 0.0000001 && p.marker) setTimeout(() => p.marker.openTooltip(), 500); });
};
console.log('Search Addon v6 (UI Final Layout) Loaded');
