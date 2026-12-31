/* app.js - NoPower 公司圖資 PDF 多圖層疊圖（純向量 SVG / 高解析點陣 + 圈選下載 + 書籤工具 + 進階橡皮擦 + GeoJSON 繪圖） */
(function () {
    'use strict';

    const Georef = window.OverlayGeoref;
    const Catalog = window.OverlayLayerCatalog;
    const EraserMod = window.OverlayEraser;
    const BookmarkletMod = window.OverlayBookmarklet;
    const DrawMod = window.OverlayDrawManager;
    const Loader = window.OverlayPrivateLoader;
    const PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const PREVIEW_MAX_DIM = 2200;
    const BASEMAP_STORAGE_KEY = 'nopower_overlay_basemap';
    const THEME_PREFS_STORAGE_KEY = 'nopower_overlay_theme_prefs';
    const SHEET_LIMIT_STORAGE_KEY = 'nopower_overlay_max_sheets';
    const GRID_WEIGHT_STORAGE_KEY = 'nopower_overlay_grid_weight';
    const NUDGE_STORAGE_KEY = 'nopower_overlay_nudge';
    const DMQ_RULES_STORAGE_KEY = 'nopower_overlay_dmq_rules';
    const DMQ_API_PATH_STORAGE_KEY = 'nopower_overlay_dmq_api_path';
    const LIGHT_BASEMAP_KEYS = new Set(['emap_gray']);

    function loadStoredThemeDownloadRules() {
        try {
            const raw = localStorage.getItem(DMQ_RULES_STORAGE_KEY);
            if (!raw) return BookmarkletMod.createDefaultThemeDownloadRules();
            return BookmarkletMod.mergeThemeDownloadRules(JSON.parse(raw));
        } catch (e) {
            return BookmarkletMod.createDefaultThemeDownloadRules();
        }
    }

    function loadStoredDmqApiPath() {
        try {
            const raw = String(localStorage.getItem(DMQ_API_PATH_STORAGE_KEY) || '').trim();
            if (raw) return raw;
        } catch (e) { /* ignore */ }
        return BookmarkletMod.DEFAULT_DOWNLOAD_API_PATH;
    }

    function loadStoredNudgeState() {
        try {
            const raw = localStorage.getItem(NUDGE_STORAGE_KEY);
            if (!raw) return { dx: 0, dy: 0, step: 1 };
            const parsed = JSON.parse(raw);
            const dx = Number(parsed && parsed.dx);
            const dy = Number(parsed && parsed.dy);
            const step = Number(parsed && parsed.step);
            return {
                dx: Number.isFinite(dx) ? Number(dx.toFixed(2)) : 0,
                dy: Number.isFinite(dy) ? Number(dy.toFixed(2)) : 0,
                step: Number.isFinite(step) && step > 0 ? step : 1
            };
        } catch (e) {
            return { dx: 0, dy: 0, step: 1 };
        }
    }

    function loadStoredGridWeight() {
        try {
            const raw = parseFloat(localStorage.getItem(GRID_WEIGHT_STORAGE_KEY));
            if (Number.isFinite(raw)) return Number(Math.max(0.5, Math.min(4.0, raw)).toFixed(1));
        } catch (e) { /* ignore */ }
        return 1.0;
    }

    function loadStoredSheetLimit() {
        try {
            const raw = localStorage.getItem(SHEET_LIMIT_STORAGE_KEY);
            return BookmarkletMod.normalizeSheetLimit(raw);
        } catch (e) {
            return BookmarkletMod.DEFAULT_MAX_SHEETS_PER_BATCH;
        }
    }

    function getHighResRasterDim() {
        const isMobile = typeof window !== 'undefined' && (window.innerWidth < 768 || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent || ''));
        return isMobile ? 4096 : 6000;
    }

    function loadStoredThemePrefs() {
        const base = Catalog.createDefaultThemePrefs();
        try {
            const raw = localStorage.getItem(THEME_PREFS_STORAGE_KEY);
            if (!raw) return base;
            const parsed = JSON.parse(raw);
            for (const t of Catalog.getAllThemes()) {
                const p = parsed && parsed[t.id];
                if (!p || typeof p !== 'object') continue;
                if (typeof p.visible === 'boolean') base[t.id].visible = p.visible;
                if (typeof p.opacity === 'number') base[t.id].opacity = Math.max(0, Math.min(1, p.opacity));
                if (typeof p.strokeWidthScale === 'number') base[t.id].strokeWidthScale = Math.max(0.5, Math.min(3.0, p.strokeWidthScale));
            }
        } catch (e) { /* ignore */ }
        return base;
    }

    const _initialNudge = loadStoredNudgeState();

    const state = {
        map: null,
        baseLayers: {},
        activeBaseKey: 'emap_gray',
        gridGroup: null,
        selectionGridGroup: null,
        gcpPinGroup: null,
        // Multi-layer state
        themePrefs: loadStoredThemePrefs(),
        showAllThemesInPanel: false,
        layerEntries: new Map(), // layerKey -> entry
        activeEntryKey: null,
        // Global render options
        renderMode: 'auto', // 'auto' | 'vector_svg' | 'raster'
        transparentWhite: true,
        invertForDarkMap: false,
        cropInnerGrid: true, // Always forced on for accurate 8x5 alignment
        showGrid: true,
        gridWeightScale: loadStoredGridWeight(),
        nudgeOffset: { dx: _initialNudge.dx, dy: _initialNudge.dy },
        nudgeStepMeters: _initialNudge.step,
        sheetCode: null,
        // Rectangle selection & Bookmarklet batch state
        rectSelectMode: false,
        selectedSheets: [],
        maxSheetsPerBatch: loadStoredSheetLimit(),
        batchThemeIds: ['hv_ug'],
        themeDownloadRules: loadStoredThemeDownloadRules(),
        dmqApiPath: loadStoredDmqApiPath(),
        // Eraser (upgraded multi-layer brush + whole-element)
        eraserMode: false,
        eraserScope: 'visible', // 'visible' | 'all'
        eraserDeleteMode: 'brush', // 'brush' | 'element'
        eraserBrushPx: 18,
        eraserHistory: EraserMod.createMultiLayerEraserHistory(),
        activeBrushDraft: new Map(), // layerKey -> stroke (live preview only)
        // GCP Calibration mode
        gcpMode: false,
        gcpPendingPx: null,
        gcpPairs: [],
        // Draw controller
        drawCtrl: null,
        selectedFeature: null,
        toastTimer: null
    };

    const $ = (id) => document.getElementById(id);

    function on(id, eventName, handler) {
        const el = $(id);
        if (el) el.addEventListener(eventName, handler);
        return el;
    }

    function syncToolButtons(activeMode) {
        document.querySelectorAll('.tool-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.mode === activeMode);
        });
    }

    function isLeafletControlEvent(e) {
        return Boolean(e && e.target && e.target.closest && e.target.closest('.leaflet-control'));
    }

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function showToast(msg) {
        const el = $('toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.remove('hidden');
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
    }

    function setBadge(text, cls) {
        const el = $('overlayStatusBadge');
        if (!el) return;
        el.textContent = text;
        el.className = `badge ${cls || ''}`;
    }

    function getActiveEntry() {
        if (state.activeEntryKey && state.layerEntries.has(state.activeEntryKey)) {
            return state.layerEntries.get(state.activeEntryKey);
        }
        const first = state.layerEntries.values().next().value;
        return first || null;
    }

    function getActiveThemeId() {
        const entry = getActiveEntry();
        return entry ? entry.themeId : 'conduit';
    }

    function getDraftStorageKey(sheetCode) {
        return `nopower_overlay_cfg_${String(sheetCode || 'default').toUpperCase()}`;
    }

    function persistThemePrefs() {
        try {
            localStorage.setItem(THEME_PREFS_STORAGE_KEY, JSON.stringify(state.themePrefs));
        } catch (e) { /* ignore */ }
    }

    function saveDraftConfig() {
        persistThemePrefs();
        persistNudgeState();
        const keySheet = state.sheetCode || (getActiveEntry() && getActiveEntry().sheetCode);
        if (!keySheet) return;
        try {
            const exportedEraser = state.eraserHistory.exportData();
            const active = getActiveEntry();
            const activePref = active ? state.themePrefs[active.themeId] : state.themePrefs.conduit;
            localStorage.setItem(getDraftStorageKey(keySheet), JSON.stringify({
                version: 2,
                sheetCode: keySheet,
                renderMode: state.renderMode,
                opacity: activePref.opacity,
                strokeWidthScale: activePref.strokeWidthScale,
                transparentWhite: state.transparentWhite,
                invertForDarkMap: state.invertForDarkMap,
                cropInnerGrid: true,
                gridWeightScale: state.gridWeightScale,
                nudgeOffset: { ...state.nudgeOffset },
                nudgeStepMeters: state.nudgeStepMeters,
                basemap: state.activeBaseKey,
                themePrefs: state.themePrefs,
                selectedSheets: state.selectedSheets,
                maxSheetsPerBatch: state.maxSheetsPerBatch,
                dmqApiPath: state.dmqApiPath,
                themeDownloadRules: state.themeDownloadRules,
                eraser: {
                    scope: state.eraserScope,
                    mode: state.eraserDeleteMode,
                    ...exportedEraser
                }
            }));
        } catch (e) { /* ignore quota */ }
    }

    function formatOffsetVal(v) {
        const n = Number(v) || 0;
        if (Math.abs(n) < 0.005) return '0';
        const s = Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
        return n > 0 ? `+${s}` : s;
    }

    function updateNudgeUi() {
        const txt = $('nudgeOffsetText');
        if (txt) {
            txt.textContent = `dx: ${formatOffsetVal(state.nudgeOffset.dx)}m, dy: ${formatOffsetVal(state.nudgeOffset.dy)}m`;
        }
        document.querySelectorAll('.js-nudge-step').forEach(btn => {
            btn.classList.toggle('active', Number(btn.dataset.step) === Number(state.nudgeStepMeters));
        });
    }

    function applyNudgeToAllEntries() {
        for (const entry of state.layerEntries.values()) {
            if (!entry.baseAffine || !entry.baseAffine.ok) continue;
            entry.activeAffine = Georef.offsetMercatorAffine(
                entry.baseAffine,
                state.nudgeOffset.dx,
                state.nudgeOffset.dy
            );
            if (entry.overlayLayer && typeof entry.overlayLayer.setBounds === 'function' && entry.sourceCanvas) {
                const useCrop = entry.detectedGrid && entry.detectedGrid.detected &&
                    entry.activeAffine.method === 'sheet_four_corner_affine';
                const cropBounds = useCrop ? entry.detectedGrid.pixelBounds : null;
                const xform = Georef.computeMercatorOverlayTransform(
                    entry.sourceCanvas.width,
                    entry.sourceCanvas.height,
                    entry.activeAffine,
                    cropBounds,
                    2400
                );
                entry.overlayBounds = xform.wgs84Bounds;
                entry.overlayLayer.setBounds(xform.wgs84Bounds);
            }
        }
        updateNudgeUi();
        updateStatusSummary();
    }

    function persistNudgeState() {
        try {
            localStorage.setItem(NUDGE_STORAGE_KEY, JSON.stringify({
                dx: state.nudgeOffset.dx,
                dy: state.nudgeOffset.dy,
                step: state.nudgeStepMeters
            }));
        } catch (e) { /* ignore quota */ }
    }

    function setNudgeOffset(dx, dy, persist = true) {
        const ndx = Number((Number(dx) || 0).toFixed(2));
        const ndy = Number((Number(dy) || 0).toFixed(2));
        state.nudgeOffset = { dx: Object.is(ndx, -0) ? 0 : ndx, dy: Object.is(ndy, -0) ? 0 : ndy };
        applyNudgeToAllEntries();
        if (persist) {
            persistNudgeState();
            saveDraftConfig();
        }
    }

    function nudgeBy(ddx, ddy, persist = true) {
        setNudgeOffset(state.nudgeOffset.dx + ddx, state.nudgeOffset.dy + ddy, persist);
    }

    function setGridWeightScale(val, persist = true) {
        const raw = Number(val);
        const scale = Number.isFinite(raw) ? Number(Math.max(0.5, Math.min(4.0, raw)).toFixed(1)) : 1.0;
        state.gridWeightScale = scale;
        if ($('rngGridWeight')) $('rngGridWeight').value = String(scale);
        if ($('gridWeightVal')) $('gridWeightVal').textContent = `${scale.toFixed(1)}x`;
        if (persist) {
            try { localStorage.setItem(GRID_WEIGHT_STORAGE_KEY, String(scale)); } catch (e) { /* ignore */ }
        }
        if (state.gridGroup) renderSheetGridOverlay(state.sheetCode);
        if (state.selectionGridGroup) renderSelectedSheetHighlights();
    }

    function setMaxSheetsPerBatch(val, persist = true) {
        const limit = BookmarkletMod.normalizeSheetLimit(val);
        state.maxSheetsPerBatch = limit;
        if ($('panelMaxSheetsInput')) $('panelMaxSheetsInput').value = String(limit);
        if ($('batchMaxSheetsInput')) $('batchMaxSheetsInput').value = String(limit);
        if (persist) {
            try { localStorage.setItem(SHEET_LIMIT_STORAGE_KEY, String(limit)); } catch (e) { /* ignore */ }
        }
        refreshBookmarkletPreview();
        if (persist) saveDraftConfig();
    }

    function restoreDraftConfigIfPresent(sheetCode, targetLayerKey) {
        try {
            const raw = localStorage.getItem(getDraftStorageKey(sheetCode));
            if (!raw) return;
            const cfg = JSON.parse(raw);
            if (typeof cfg.renderMode === 'string' && ['auto', 'vector_svg', 'raster'].includes(cfg.renderMode)) {
                state.renderMode = cfg.renderMode;
                if ($('renderModeSelect')) $('renderModeSelect').value = cfg.renderMode;
            }
            if (cfg.nudgeOffset && typeof cfg.nudgeOffset === 'object') {
                const dx = Number(cfg.nudgeOffset.dx);
                const dy = Number(cfg.nudgeOffset.dy);
                if (Number.isFinite(dx) && Number.isFinite(dy)) {
                    state.nudgeOffset = { dx: Number(dx.toFixed(2)), dy: Number(dy.toFixed(2)) };
                }
            }
            if (Number.isFinite(Number(cfg.nudgeStepMeters)) && Number(cfg.nudgeStepMeters) > 0) {
                state.nudgeStepMeters = Number(cfg.nudgeStepMeters);
            }
            updateNudgeUi();
            if (cfg.themePrefs && typeof cfg.themePrefs === 'object') {
                for (const t of Catalog.getAllThemes()) {
                    const p = cfg.themePrefs[t.id];
                    if (!p) continue;
                    if (typeof p.visible === 'boolean') state.themePrefs[t.id].visible = p.visible;
                    if (typeof p.opacity === 'number') state.themePrefs[t.id].opacity = Math.max(0, Math.min(1, p.opacity));
                    if (typeof p.strokeWidthScale === 'number') state.themePrefs[t.id].strokeWidthScale = Math.max(0.5, Math.min(3.0, p.strokeWidthScale));
                }
            } else {
                const entry = state.layerEntries.get(targetLayerKey);
                const tid = entry ? entry.themeId : 'conduit';
                if (typeof cfg.strokeWidthScale === 'number') {
                    state.themePrefs[tid].strokeWidthScale = Math.max(0.5, Math.min(3.0, cfg.strokeWidthScale));
                }
                if (typeof cfg.opacity === 'number') {
                    state.themePrefs[tid].opacity = Math.max(0, Math.min(1, cfg.opacity));
                }
            }
            if (Array.isArray(cfg.selectedSheets) && cfg.selectedSheets.length > 0 && state.selectedSheets.length === 0) {
                state.selectedSheets = cfg.selectedSheets.slice();
            }
            if (cfg.eraser && cfg.eraser.layers) {
                state.eraserHistory.importData(cfg.eraser, targetLayerKey);
                if (cfg.eraser.scope) state.eraserScope = cfg.eraser.scope;
                if (cfg.eraser.mode) state.eraserDeleteMode = cfg.eraser.mode;
                syncEraserControlsUi();
            } else if (Array.isArray(cfg.eraserStrokes) && cfg.eraserStrokes.length > 0) {
                state.eraserHistory.importData(cfg.eraserStrokes, targetLayerKey);
            }
        } catch (e) { /* ignore */ }
    }

    function syncActiveQuickControls() {
        const tid = getActiveThemeId();
        const pref = state.themePrefs[tid] || { visible: true, opacity: 0.85, strokeWidthScale: 1.0 };
        $('chkPdfVisible').checked = pref.visible;
        const opPct = Math.round(pref.opacity * 100);
        $('rngOpacity').value = String(opPct);
        $('opacityVal').textContent = `${opPct}%`;
        const sw = Number(pref.strokeWidthScale.toFixed(1));
        $('rngStrokeWidth').value = String(sw);
        $('strokeWidthVal').textContent = `${sw.toFixed(1)}x`;
    }

    function syncEraserControlsUi() {
        if ($('eraserScopeSelect')) $('eraserScopeSelect').value = state.eraserScope;
        if ($('eraserModeSelect')) $('eraserModeSelect').value = state.eraserDeleteMode;
        const count = state.eraserHistory.getTotalActionCount();
        $('eraserCountBadge').textContent = `${count} 筆`;
        $('btnEraserUndo').disabled = !state.eraserHistory.canUndo();
        $('btnEraserRedo').disabled = !state.eraserHistory.canRedo();
    }

    function getEntriesForTheme(themeId) {
        const arr = [];
        for (const entry of state.layerEntries.values()) {
            if (entry.themeId === themeId) arr.push(entry);
        }
        return arr;
    }

    function setActiveBasemap(key, persist = true) {
        if (!key || !state.baseLayers[key]) return;
        if (state.map) {
            const currentLayer = state.baseLayers[state.activeBaseKey];
            if (currentLayer && state.map.hasLayer(currentLayer)) {
                state.map.removeLayer(currentLayer);
            }
            const nextLayer = state.baseLayers[key];
            if (!state.map.hasLayer(nextLayer)) {
                nextLayer.addTo(state.map);
            }
        }
        state.activeBaseKey = key;
        const sel = $('basemapSelect');
        if (sel) sel.value = key;
        const mapEl = $('leafletMap');
        if (mapEl) mapEl.classList.toggle('light-basemap-bg', LIGHT_BASEMAP_KEYS.has(key));
        if (persist) {
            try { localStorage.setItem(BASEMAP_STORAGE_KEY, key); } catch (e) { /* ignore */ }
        }
    }

    function initMap() {
        const map = L.map('leafletMap', {
            center: [25.2589, 121.4808],
            zoom: 16,
            maxZoom: 21,
            zoomControl: false
        });
        L.control.zoom({ position: 'topright' }).addTo(map);
        state.baseLayers = {
            emap_gray: L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP01/default/GoogleMapsCompatible/{z}/{y}/{x}', {
                attribution: '© 內政部國土測繪中心', maxZoom: 21, maxNativeZoom: 20
            }),
            emap: L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', {
                attribution: '© 內政部國土測繪中心', maxZoom: 21, maxNativeZoom: 20
            }),
            rudy: L.tileLayer('https://tiles.rudymap.tw/latest/{z}/{x}/{y}.png', {
                attribution: '魯地圖 MOI.OSM Taiwan TOPO', minZoom: 7, maxNativeZoom: 18, maxZoom: 21
            }),
            gmap: L.tileLayer('https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', {
                attribution: '© Google Maps', maxZoom: 21, maxNativeZoom: 20
            }),
            gsat: L.tileLayer('https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}', {
                attribution: '© Google Maps', maxZoom: 21, maxNativeZoom: 20
            }),
            osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '© OpenStreetMap contributors', maxZoom: 21, maxNativeZoom: 19
            })
        };
        state.map = map;
        let savedBasemap = null;
        try { savedBasemap = localStorage.getItem(BASEMAP_STORAGE_KEY); } catch (e) { /* ignore */ }
        const initialKey = (savedBasemap && state.baseLayers[savedBasemap]) ? savedBasemap : 'emap_gray';
        setActiveBasemap(initialKey, false);

        state.gridGroup = L.layerGroup().addTo(map);
        state.selectionGridGroup = L.layerGroup().addTo(map);
        state.gcpPinGroup = L.layerGroup().addTo(map);

        state.drawCtrl = DrawMod.createLeafletDrawController(map, {
            shouldInterceptMapClick: (e) => {
                if (state.eraserMode || state.rectSelectMode) return true;
                if (!state.gcpMode) return false;
                if (!state.gcpPendingPx) {
                    showToast('請先在「控制點校正」視窗的 PDF 圖上點選一個位置');
                    return true;
                }
                const idx = state.gcpPairs.length + 1;
                state.gcpPairs.push({
                    label: `P${idx}`,
                    px: state.gcpPendingPx.px,
                    py: state.gcpPendingPx.py,
                    lat: Number(e.latlng.lat.toFixed(7)),
                    lng: Number(e.latlng.lng.toFixed(7))
                });
                state.gcpPendingPx = null;
                redrawGcpCanvasAndPins();
                $('gcpStepHint').textContent = state.gcpPairs.length >= 3
                    ? `已收集 ${state.gcpPairs.length} 點，可點「套用仿射校正」或繼續新增更多點提升精度。`
                    : `已記錄 P${idx}（${state.gcpPairs.length}/3）。請繼續在 PDF 圖上點下一個特徵點。`;
                return true;
            },
            onChange: (items) => {
                $('featureCount').textContent = String(items.length);
            },
            onDraftChange: (info) => {
                const bar = $('draftBar');
                if (info.mode === 'view') {
                    bar.classList.add('hidden');
                    if (!state.eraserMode && !state.rectSelectMode) {
                        syncToolButtons('view');
                    }
                    return;
                }
                bar.classList.remove('hidden');
                $('draftStatusText').textContent = info.text;
                const canFinish = (info.mode === 'polyline' && info.count >= 2) || (info.mode === 'polygon' && info.count >= 3);
                $('btnDraftFinish').classList.toggle('hidden', !canFinish);
                $('btnDraftUndo').classList.toggle('hidden', info.count === 0);
            },
            onSelect: (item) => {
                state.selectedFeature = item;
                renderFeatureSheet(item);
            },
            promptText: () => {
                const val = window.prompt('請輸入文字標註內容：', '現場標註');
                return val === null ? null : val.trim();
            }
        });

        bindRectSelectEvents(map.getContainer());
        bindEraserCanvasEvents(map.getContainer());
        bindDragDropImport();
    }

    function clientPointToEntryPixel(entry, clientX, clientY) {
        if (!state.map || !entry || !entry.activeAffine || !entry.activeAffine.ok) return null;
        const rect = state.map.getContainer().getBoundingClientRect();
        const pt = L.point(clientX - rect.left, clientY - rect.top);
        const ll = state.map.containerPointToLatLng(pt);
        const pix = Georef.wgs84ToPixel(ll.lat, ll.lng, entry.activeAffine);
        return pix ? { ...pix, lat: ll.lat, lng: ll.lng } : null;
    }

    function getTargetEntriesForEraser() {
        const list = [];
        for (const entry of state.layerEntries.values()) {
            if (!entry.activeAffine || !entry.activeAffine.ok) continue;
            const pref = state.themePrefs[entry.themeId];
            if (state.eraserScope === 'visible' && (!pref || !pref.visible)) continue;
            list.push(entry);
        }
        return list;
    }

    function refreshEntrySvgStyles(entry) {
        if (!entry || entry.activeRenderMode !== 'vector_svg' || !entry.svgEl) return false;
        const pref = state.themePrefs[entry.themeId] || { visible: true, opacity: 0.85, strokeWidthScale: 1.0 };
        const paths = entry.svgEl.querySelectorAll('path[data-base-width]');
        paths.forEach(p => {
            const baseW = parseFloat(p.getAttribute('data-base-width')) || 0.75;
            const baseCol = p.getAttribute('data-base-stroke') || '#000000';
            const effSw = (typeof Georef.computeEffectiveSvgStrokeWidth === 'function')
                ? Georef.computeEffectiveSvgStrokeWidth(baseW, pref.strokeWidthScale)
                : Math.max(0.3, Math.max(0.75, baseW) * pref.strokeWidthScale);
            p.setAttribute('stroke-width', effSw.toFixed(2));
            p.setAttribute('stroke', state.invertForDarkMap ? '#38bdf8' : baseCol);
        });
        if (entry.overlayLayer && typeof entry.overlayLayer.setOpacity === 'function') {
            entry.overlayLayer.setOpacity(pref.visible ? pref.opacity : 0);
        }
        return true;
    }

    function refreshEntrySvgEraser(entry) {
        if (!entry || entry.activeRenderMode !== 'vector_svg' || !entry.svgEl) return false;
        // 1. Update brush eraser mask strokes
        const maskGrp = entry.svgEl.querySelector('.js-eraser-mask-strokes');
        if (maskGrp) {
            const committed = state.eraserHistory.getLayerStrokes(entry.key);
            const draft = state.activeBrushDraft.get(entry.key);
            const all = draft ? [...committed, draft] : committed;
            const ns = 'http://www.w3.org/2000/svg';
            maskGrp.innerHTML = '';
            for (const st of all) {
                const d = EraserMod.strokeToSvgPathD(st);
                if (!d) continue;
                const p = document.createElementNS(ns, 'path');
                p.setAttribute('d', d);
                p.setAttribute('fill', 'none');
                p.setAttribute('stroke', '#000000');
                p.setAttribute('stroke-width', Math.max(1, (Number(st.radius) || 6) * 2).toFixed(2));
                p.setAttribute('stroke-linecap', 'round');
                p.setAttribute('stroke-linejoin', 'round');
                maskGrp.appendChild(p);
            }
        }
        // 2. Rebuild grouped path `d` for whole-element deletions
        if (entry.vectorData && Array.isArray(entry.vectorData.elements) && entry.vectorData.elements.length > 0) {
            const deletedSet = state.eraserHistory.getLayerDeletedSet(entry.key);
            const ds = Georef.rebuildGroupedPathsD(entry.vectorData, deletedSet);
            const paths = entry.svgEl.querySelectorAll('path[data-group-idx]');
            paths.forEach(p => {
                const idx = Number(p.getAttribute('data-group-idx'));
                if (Number.isFinite(idx) && ds[idx] !== undefined) {
                    p.setAttribute('d', ds[idx]);
                }
            });
        }
        return true;
    }

    function refreshAffectedEntries(keys) {
        for (const k of keys) {
            const entry = state.layerEntries.get(k);
            if (!entry) continue;
            if (!refreshEntrySvgEraser(entry)) {
                renderLayerEntry(entry, false);
            }
        }
    }

    function setRectSelectMode(enabled) {
        state.rectSelectMode = Boolean(enabled);
        if (state.rectSelectMode) {
            setEraserMode(false);
            state.map.dragging.disable();
            state.map.getContainer().style.cursor = 'crosshair';
            $('draftBar').classList.add('hidden');
            showToast('請在地圖上拖曳矩形圈選圖號格');
        } else {
            state.map.dragging.enable();
            if (!state.eraserMode && state.drawCtrl && state.drawCtrl.getMode() === 'view') {
                state.map.getContainer().style.cursor = '';
            }
        }
    }

    function renderSelectedSheetHighlights() {
        state.selectionGridGroup.clearLayers();
        for (const sc of state.selectedSheets) {
            const b = Georef.getTaipowerSheetBounds(sc);
            if (!b) continue;
            const c = b.corners;
            L.polygon([[c.SW.lat, c.SW.lng], [c.SE.lat, c.SE.lng], [c.NE.lat, c.NE.lng], [c.NW.lat, c.NW.lng]], {
                color: '#0891b2', weight: Number((2.0 * state.gridWeightScale).toFixed(2)), opacity: 0.9, fillColor: '#06b6d4', fillOpacity: 0.14, interactive: false
            }).addTo(state.selectionGridGroup);
            L.marker([c.CENTER.lat, c.CENTER.lng], {
                interactive: false,
                icon: L.divIcon({
                    className: 'grid-label-wrap',
                    html: `<div class="sel-grid-label">${esc(sc)}</div>`,
                    iconSize: [0, 0]
                })
            }).addTo(state.selectionGridGroup);
        }
        const sum = $('selectedSheetsSummary');
        if (sum) {
            if (state.selectedSheets.length === 0) {
                sum.textContent = '尚未圈選圖號';
            } else {
                const head = state.selectedSheets.slice(0, 6).join('、');
                const more = state.selectedSheets.length > 6 ? ` 等 ${state.selectedSheets.length} 張` : `（共 ${state.selectedSheets.length} 張）`;
                sum.textContent = `${head}${more}`;
            }
        }
    }

    function bindRectSelectEvents(container) {
        let startLL = null;
        let previewRect = null;

        const clientToLL = (clientX, clientY) => {
            const rect = container.getBoundingClientRect();
            return state.map.containerPointToLatLng(L.point(clientX - rect.left, clientY - rect.top));
        };

        const startAt = (clientX, clientY) => {
            startLL = clientToLL(clientX, clientY);
            if (previewRect) state.map.removeLayer(previewRect);
            previewRect = L.rectangle([startLL, startLL], {
                color: '#0891b2', weight: 2, dashArray: '6 4', fillColor: '#22d3ee', fillOpacity: 0.18, interactive: false
            }).addTo(state.map);
        };

        const moveAt = (clientX, clientY) => {
            if (!startLL || !previewRect) return;
            previewRect.setBounds(L.latLngBounds(startLL, clientToLL(clientX, clientY)));
        };

        const endAt = (clientX, clientY) => {
            if (!startLL) return;
            const endLL = clientX != null ? clientToLL(clientX, clientY) : (previewRect ? previewRect.getBounds().getNorthEast() : startLL);
            const bounds = L.latLngBounds(startLL, endLL);
            if (previewRect) {
                state.map.removeLayer(previewRect);
                previewRect = null;
            }
            startLL = null;

            const found = Georef.findTaipowerSheetsInWgs84Bounds(
                bounds.getSouth(), bounds.getWest(), bounds.getNorth(), bounds.getEast(), 200
            );
            state.selectedSheets = found.sheets.map(s => s.sheetCode);
            renderSelectedSheetHighlights();
            setRectSelectMode(false);
            state.drawCtrl.setMode('view');
            document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === 'view'));
            openBatchModal();
            if (state.selectedSheets.length > state.maxSheetsPerBatch) {
                showToast(`⚠️ 已圈選 ${state.selectedSheets.length} 個圖號，超過單次上限 ${state.maxSheetsPerBatch} 個，已阻止下載；請縮小範圍或調整上限`);
            } else {
                showToast(found.truncated
                    ? `圈選範圍過大，已列出前 ${state.selectedSheets.length} 張（共 ${found.totalCount} 張）`
                    : `已圈選 ${state.selectedSheets.length} 張圖號`);
            }
            saveDraftConfig();
        };

        container.addEventListener('mousedown', (e) => {
            if (!state.rectSelectMode || e.button !== 0 || isLeafletControlEvent(e)) return;
            e.preventDefault();
            e.stopPropagation();
            startAt(e.clientX, e.clientY);
        }, true);
        window.addEventListener('mousemove', (e) => {
            if (startLL && state.rectSelectMode) {
                e.preventDefault();
                moveAt(e.clientX, e.clientY);
            }
        });
        window.addEventListener('mouseup', (e) => {
            if (startLL && state.rectSelectMode) endAt(e.clientX, e.clientY);
        });

        container.addEventListener('touchstart', (e) => {
            if (!state.rectSelectMode || isLeafletControlEvent(e)) return;
            if (e.touches.length >= 2) {
                if (previewRect) { state.map.removeLayer(previewRect); previewRect = null; }
                startLL = null;
                return;
            }
            if (e.touches.length === 1) {
                e.preventDefault();
                startAt(e.touches[0].clientX, e.touches[0].clientY);
            }
        }, { passive: false, capture: true });
        container.addEventListener('touchmove', (e) => {
            if (!state.rectSelectMode || !startLL) return;
            if (e.touches.length >= 2) {
                if (previewRect) { state.map.removeLayer(previewRect); previewRect = null; }
                startLL = null;
                return;
            }
            e.preventDefault();
            moveAt(e.touches[0].clientX, e.touches[0].clientY);
        }, { passive: false, capture: true });
        container.addEventListener('touchend', (e) => {
            if (!startLL || !state.rectSelectMode) return;
            const t = e.changedTouches && e.changedTouches[0];
            endAt(t ? t.clientX : null, t ? t.clientY : null);
        });
    }

    function updateEraserCursor(clientX, clientY) {
        const svg = $('eraserPreviewSvg');
        const circle = $('eraserCursorCircle');
        if (!svg || !circle || !state.map) return;
        const rect = state.map.getContainer().getBoundingClientRect();
        const x = clientX - rect.left;
        const y = clientY - rect.top;
        svg.classList.remove('hidden');
        circle.setAttribute('cx', x.toFixed(1));
        circle.setAttribute('cy', y.toFixed(1));
        circle.setAttribute('r', (Math.max(4, state.eraserBrushPx / 2)).toFixed(1));
    }

    function updateEraserTrail(screenPts) {
        const trail = $('eraserTrailPath');
        if (!trail) return;
        if (!Array.isArray(screenPts) || screenPts.length === 0) {
            trail.setAttribute('d', '');
            return;
        }
        const d = screenPts.length === 1
            ? `M ${screenPts[0][0].toFixed(1)} ${screenPts[0][1].toFixed(1)} L ${(screenPts[0][0] + 0.1).toFixed(1)} ${screenPts[0][1].toFixed(1)}`
            : screenPts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
        trail.setAttribute('d', d);
        trail.setAttribute('stroke-width', String(Math.max(4, state.eraserBrushPx)));
    }

    function renderElementPreviewHighlight(previewMap) {
        const ns = 'http://www.w3.org/2000/svg';
        for (const entry of state.layerEntries.values()) {
            const grp = entry.svgEl && entry.svgEl.querySelector('.js-eraser-element-preview');
            if (!grp) continue;
            grp.innerHTML = '';
            const idSet = previewMap && previewMap.get(entry.key);
            if (!idSet || idSet.size === 0 || !entry.vectorData || !Array.isArray(entry.vectorData.elements)) continue;
            const pref = state.themePrefs[entry.themeId] || { strokeWidthScale: 1.0 };
            const strokeScale = pref.strokeWidthScale || 1.0;
            const groups = entry.vectorData.groups || [];
            for (const el of entry.vectorData.elements) {
                if (!idSet.has(el.id)) continue;
                const gInfo = groups[el.groupIdx] || { baseWidth: 0.6 };
                const baseW = Number(gInfo.baseWidth) || 0.6;

                const halo = document.createElementNS(ns, 'path');
                halo.setAttribute('d', el.d);
                halo.setAttribute('fill', 'none');
                halo.setAttribute('stroke', 'rgba(244, 114, 182, 0.55)');
                halo.setAttribute('stroke-width', Math.max(4, baseW * strokeScale * 3.2).toFixed(2));
                halo.setAttribute('stroke-linecap', 'round');
                halo.setAttribute('stroke-linejoin', 'round');
                grp.appendChild(halo);

                const core = document.createElementNS(ns, 'path');
                core.setAttribute('d', el.d);
                core.setAttribute('fill', 'none');
                core.setAttribute('stroke', 'rgba(236, 72, 153, 0.92)');
                core.setAttribute('stroke-width', Math.max(1.2, baseW * strokeScale * 1.4).toFixed(2));
                core.setAttribute('stroke-linecap', 'round');
                core.setAttribute('stroke-linejoin', 'round');
                grp.appendChild(core);
            }
        }
    }

    function clearEraserPreview(hideCursor) {
        updateEraserTrail([]);
        renderElementPreviewHighlight(null);
        const circle = $('eraserCursorCircle');
        if (hideCursor && circle) {
            circle.setAttribute('cx', '-100');
            circle.setAttribute('cy', '-100');
        }
        const svg = $('eraserPreviewSvg');
        if (hideCursor && svg && !state.eraserMode) {
            svg.classList.add('hidden');
        }
    }

    function bindEraserCanvasEvents(container) {
        let isErasing = false;
        let pendingElementBatch = new Map(); // layerKey -> Set(id)
        let brushScreenPts = [];

        const hitElementsAt = (clientX, clientY) => {
            const targets = getTargetEntriesForEraser();
            const hits = [];
            for (const entry of targets) {
                if (!entry.vectorData || !Array.isArray(entry.vectorData.elements) || entry.vectorData.elements.length === 0) continue;
                const pt = clientPointToEntryPixel(entry, clientX, clientY);
                if (!pt) continue;
                const tolPdf = EraserMod.screenRadiusPxToPdfRadius(
                    Math.max(4, state.eraserBrushPx / 2),
                    state.map.getZoom(),
                    pt.lat,
                    entry.activeAffine
                );
                const excl = state.eraserHistory.getLayerDeletedSet(entry.key);
                const pendingSet = pendingElementBatch.get(entry.key);
                if (pendingSet) {
                    for (const id of pendingSet) excl.add(id);
                }
                const res = Georef.hitTestVectorElements(entry.vectorData, pt.px, pt.py, tolPdf, excl);
                if (res.hit) {
                    hits.push({ entry, id: res.hit.id });
                    if (state.eraserScope === 'visible' && targets.length === 1) break;
                }
            }
            return hits;
        };

        const addScreenPoint = (clientX, clientY) => {
            const rect = container.getBoundingClientRect();
            const x = clientX - rect.left;
            const y = clientY - rect.top;
            const last = brushScreenPts[brushScreenPts.length - 1];
            if (!last || Math.hypot(x - last[0], y - last[1]) >= 2) {
                brushScreenPts.push([x, y]);
            }
            updateEraserTrail(brushScreenPts);
        };

        const startAt = (clientX, clientY) => {
            if (!state.eraserMode) return;
            const targets = getTargetEntriesForEraser();
            if (targets.length === 0) {
                showToast(state.eraserScope === 'visible' ? '目前無顯示中的圖層可擦除' : '請先載入圖資 PDF');
                return;
            }
            updateEraserCursor(clientX, clientY);
            isErasing = true;
            if (state.eraserDeleteMode === 'element') {
                pendingElementBatch = new Map();
                const hits = hitElementsAt(clientX, clientY);
                for (const h of hits) {
                    if (!pendingElementBatch.has(h.entry.key)) pendingElementBatch.set(h.entry.key, new Set());
                    pendingElementBatch.get(h.entry.key).add(h.id);
                }
                renderElementPreviewHighlight(pendingElementBatch);
                return;
            }
            // Brush mask mode: keep soft pink trail preview visible until release
            brushScreenPts = [];
            addScreenPoint(clientX, clientY);
            state.activeBrushDraft.clear();
            for (const entry of targets) {
                const pt = clientPointToEntryPixel(entry, clientX, clientY);
                if (!pt) continue;
                const rPdf = EraserMod.screenRadiusPxToPdfRadius(
                    state.eraserBrushPx / 2,
                    state.map.getZoom(),
                    pt.lat,
                    entry.activeAffine
                );
                state.activeBrushDraft.set(entry.key, {
                    radius: Number(Math.max(0.5, rPdf).toFixed(2)),
                    points: [[Number(pt.px.toFixed(2)), Number(pt.py.toFixed(2))]]
                });
            }
        };

        const moveAt = (clientX, clientY) => {
            if (!isErasing || !state.eraserMode) return;
            updateEraserCursor(clientX, clientY);
            if (state.eraserDeleteMode === 'element') {
                const hits = hitElementsAt(clientX, clientY);
                let added = false;
                for (const h of hits) {
                    if (!pendingElementBatch.has(h.entry.key)) pendingElementBatch.set(h.entry.key, new Set());
                    const s = pendingElementBatch.get(h.entry.key);
                    if (!s.has(h.id)) { s.add(h.id); added = true; }
                }
                if (added) renderElementPreviewHighlight(pendingElementBatch);
                return;
            }
            addScreenPoint(clientX, clientY);
            for (const [k, stroke] of state.activeBrushDraft.entries()) {
                const entry = state.layerEntries.get(k);
                if (!entry) continue;
                const pt = clientPointToEntryPixel(entry, clientX, clientY);
                if (!pt) continue;
                const x = Number(pt.px.toFixed(2)), y = Number(pt.py.toFixed(2));
                const last = stroke.points[stroke.points.length - 1];
                const minDist = Math.max(0.4, stroke.radius * 0.22);
                if (last && Math.hypot(x - last[0], y - last[1]) < minDist) continue;
                stroke.points.push([x, y]);
            }
        };

        const finishErase = () => {
            if (!isErasing) return;
            isErasing = false;
            brushScreenPts = [];
            if (state.eraserDeleteMode === 'element') {
                const batch = [];
                for (const [layerKey, idSet] of pendingElementBatch.entries()) {
                    batch.push({ layerKey, elementIds: Array.from(idSet) });
                }
                pendingElementBatch = new Map();
                const res = state.eraserHistory.recordElementBatch(batch);
                clearEraserPreview(false);
                refreshAffectedEntries(res.affectedLayerKeys);
            } else {
                const batch = [];
                for (const [layerKey, stroke] of state.activeBrushDraft.entries()) {
                    batch.push({ layerKey, stroke });
                }
                state.activeBrushDraft.clear();
                const res = state.eraserHistory.recordBrushBatch(batch);
                clearEraserPreview(false);
                refreshAffectedEntries(res.affectedLayerKeys);
            }
            syncEraserControlsUi();
            saveDraftConfig();
        };

        const cancelActive = () => {
            isErasing = false;
            brushScreenPts = [];
            pendingElementBatch = new Map();
            const keys = Array.from(state.activeBrushDraft.keys());
            state.activeBrushDraft.clear();
            clearEraserPreview(true);
            refreshAffectedEntries(keys);
        };

        container.addEventListener('mousedown', (e) => {
            if (!state.eraserMode || e.button !== 0 || isLeafletControlEvent(e)) return;
            e.preventDefault();
            e.stopPropagation();
            startAt(e.clientX, e.clientY);
        }, true);
        container.addEventListener('mousemove', (e) => {
            if (!state.eraserMode || isErasing || isLeafletControlEvent(e)) return;
            updateEraserCursor(e.clientX, e.clientY);
            if (state.eraserDeleteMode === 'element') {
                const hits = hitElementsAt(e.clientX, e.clientY);
                const hoverMap = new Map();
                for (const h of hits) {
                    if (!hoverMap.has(h.entry.key)) hoverMap.set(h.entry.key, new Set());
                    hoverMap.get(h.entry.key).add(h.id);
                }
                renderElementPreviewHighlight(hoverMap);
            } else {
                renderElementPreviewHighlight(null);
            }
        });
        container.addEventListener('mouseleave', () => {
            if (!isErasing && state.eraserMode) clearEraserPreview(true);
        });
        window.addEventListener('mousemove', (e) => {
            if (isErasing) {
                e.preventDefault();
                moveAt(e.clientX, e.clientY);
            }
        });
        window.addEventListener('mouseup', finishErase);

        container.addEventListener('touchstart', (e) => {
            if (!state.eraserMode || isLeafletControlEvent(e)) return;
            if (e.touches.length >= 2) { cancelActive(); return; }
            if (e.touches.length === 1) {
                e.preventDefault();
                startAt(e.touches[0].clientX, e.touches[0].clientY);
            }
        }, { passive: false, capture: true });
        container.addEventListener('touchmove', (e) => {
            if (!state.eraserMode || !isErasing) return;
            if (e.touches.length >= 2) { cancelActive(); return; }
            e.preventDefault();
            moveAt(e.touches[0].clientX, e.touches[0].clientY);
        }, { passive: false, capture: true });
        container.addEventListener('touchend', finishErase);
        container.addEventListener('touchcancel', finishErase);
    }

    function setEraserMode(enabled) {
        state.eraserMode = Boolean(enabled);
        $('eraserBar').classList.toggle('hidden', !state.eraserMode);
        const svg = $('eraserPreviewSvg');
        if (state.eraserMode) {
            state.rectSelectMode = false;
            state.map.dragging.disable();
            state.map.getContainer().style.cursor = 'none';
            $('draftBar').classList.add('hidden');
            if (svg) svg.classList.remove('hidden');
            syncEraserControlsUi();
        } else {
            state.map.dragging.enable();
            clearEraserPreview(true);
            if (!state.rectSelectMode && state.drawCtrl && state.drawCtrl.getMode() === 'view') {
                state.map.getContainer().style.cursor = '';
            }
        }
    }

    function renderFeatureSheet(item) {
        const sheet = $('featureSheet');
        if (!item) { sheet.classList.add('hidden'); return; }
        const typeNames = { point: '點標記', polyline: '線段 / 測距', polygon: '範圍 / 面積', text: '文字標註' };
        $('fsTypeBadge').textContent = typeNames[item.featureType] || item.featureType;
        if (item.featureType === 'polyline' && item.lengthMeters != null) {
            $('fsMeasureText').textContent = `長度 ${DrawMod.formatDistance(item.lengthMeters)}`;
        } else if (item.featureType === 'polygon' && item.areaSqMeters != null) {
            $('fsMeasureText').textContent = `${DrawMod.formatArea(item.areaSqMeters)}`;
        } else {
            const p = item.latlngs[0];
            $('fsMeasureText').textContent = p ? `${p[0].toFixed(6)}, ${p[1].toFixed(6)}` : '';
        }
        $('fsLabelInput').value = item.label || '';
        $('fsNoteInput').value = item.note || '';
        $('fsColorInput').value = item.color || '#e11d48';
        sheet.classList.remove('hidden');
    }

    function renderSheetGridOverlay(sheetCode) {
        state.gridGroup.clearLayers();
        if (!state.showGrid) return;
        const codes = new Set();
        if (sheetCode) codes.add(sheetCode);
        for (const e of state.layerEntries.values()) codes.add(e.sheetCode);
        for (const sc of codes) {
            const b = Georef.getTaipowerSheetBounds(sc);
            if (!b) continue;
            const c = b.corners;
            const outerW = Number((2.2 * state.gridWeightScale).toFixed(2));
            const innerW = Number((1.0 * state.gridWeightScale).toFixed(2));
            L.polygon([[c.SW.lat, c.SW.lng], [c.SE.lat, c.SE.lng], [c.NE.lat, c.NE.lng], [c.NW.lat, c.NW.lng]], {
                color: '#ef4444', weight: outerW, opacity: 0.85, fill: false, interactive: false
            }).addTo(state.gridGroup);

            const { minX, minY, maxX, maxY } = b.twd67Bounds;
            for (let i = 1; i < 8; i++) {
                const x = minX + i * 100;
                const p0 = Georef.twd67ToWgs84(x, minY), p1 = Georef.twd67ToWgs84(x, maxY);
                L.polyline([[p0.lat, p0.lng], [p1.lat, p1.lng]], { color: '#ef4444', weight: innerW, opacity: 0.35, dashArray: '4 4', interactive: false }).addTo(state.gridGroup);
            }
            for (let j = 1; j < 5; j++) {
                const y = minY + j * 100;
                const p0 = Georef.twd67ToWgs84(minX, y), p1 = Georef.twd67ToWgs84(maxX, y);
                L.polyline([[p0.lat, p0.lng], [p1.lat, p1.lng]], { color: '#ef4444', weight: innerW, opacity: 0.35, dashArray: '4 4', interactive: false }).addTo(state.gridGroup);
            }
            L.marker([c.NW.lat, c.NW.lng], {
                interactive: false,
                icon: L.divIcon({
                    className: 'grid-label-wrap',
                    html: `<div class="grid-label">${esc(b.sheetCode)} (800×500m)</div>`,
                    iconSize: [0, 0], iconAnchor: [-4, 16]
                })
            }).addTo(state.gridGroup);
        }
    }

    function renderThemeLayerList() {
        const container = $('themeLayerList');
        if (!container) return;
        const activeTid = getActiveThemeId();
        const themes = Catalog.getAllThemes();
        const loadedCounts = new Map();
        for (const e of state.layerEntries.values()) {
            loadedCounts.set(e.themeId, (loadedCounts.get(e.themeId) || 0) + 1);
        }
        const toShow = state.showAllThemesInPanel
            ? themes
            : themes.filter(t => (loadedCounts.get(t.id) || 0) > 0 || t.id === activeTid);

        container.innerHTML = toShow.map(t => {
            const pref = state.themePrefs[t.id] || { visible: true, opacity: 0.85, strokeWidthScale: 1.0 };
            const count = loadedCounts.get(t.id) || 0;
            const isActive = t.id === activeTid;
            return `<div class="theme-row${isActive ? ' is-active' : ''}" data-theme-id="${t.id}">
                <div class="theme-row-head">
                    <label class="theme-label">
                        <input type="checkbox" class="js-theme-vis" data-theme-id="${t.id}" ${pref.visible ? 'checked' : ''}>
                        <span class="theme-dot" style="background:${t.color};"></span>
                        <span>${esc(t.name)}</span>
                    </label>
                    <span class="badge">${count} 張</span>
                </div>
                <div class="theme-sliders">
                    <div class="theme-slider-item">
                        <span>透</span>
                        <input type="range" class="js-theme-op" data-theme-id="${t.id}" min="0" max="100" value="${Math.round(pref.opacity * 100)}">
                        <span class="mono js-theme-op-val">${Math.round(pref.opacity * 100)}%</span>
                    </div>
                    <div class="theme-slider-item">
                        <span>粗</span>
                        <input type="range" class="js-theme-sw" data-theme-id="${t.id}" min="0.5" max="3.0" step="0.1" value="${pref.strokeWidthScale.toFixed(1)}">
                        <span class="mono js-theme-sw-val">${pref.strokeWidthScale.toFixed(1)}x</span>
                    </div>
                </div>
            </div>`;
        }).join('');

        container.querySelectorAll('.js-theme-vis').forEach(chk => {
            chk.addEventListener('change', (e) => {
                const tid = e.target.dataset.themeId;
                state.themePrefs[tid].visible = e.target.checked;
                for (const entry of getEntriesForTheme(tid)) {
                    if (!refreshEntrySvgStyles(entry)) renderLayerEntry(entry, false);
                }
                if (tid === getActiveThemeId()) syncActiveQuickControls();
                saveDraftConfig();
            });
        });
        container.querySelectorAll('.js-theme-op').forEach(rng => {
            rng.addEventListener('input', (e) => {
                const tid = e.target.dataset.themeId;
                const val = Number(e.target.value);
                state.themePrefs[tid].opacity = val / 100;
                const lbl = e.target.parentElement.querySelector('.js-theme-op-val');
                if (lbl) lbl.textContent = `${val}%`;
                for (const entry of getEntriesForTheme(tid)) {
                    if (entry.overlayLayer && state.themePrefs[tid].visible) {
                        entry.overlayLayer.setOpacity(state.themePrefs[tid].opacity);
                    }
                }
                if (tid === getActiveThemeId()) syncActiveQuickControls();
                saveDraftConfig();
            });
        });
        container.querySelectorAll('.js-theme-sw').forEach(rng => {
            rng.addEventListener('input', (e) => {
                const tid = e.target.dataset.themeId;
                const val = Number(e.target.value);
                state.themePrefs[tid].strokeWidthScale = Number(val.toFixed(1));
                const lbl = e.target.parentElement.querySelector('.js-theme-sw-val');
                if (lbl) lbl.textContent = `${val.toFixed(1)}x`;
                for (const entry of getEntriesForTheme(tid)) {
                    if (!refreshEntrySvgStyles(entry)) renderLayerEntry(entry, false);
                }
                if (tid === getActiveThemeId()) syncActiveQuickControls();
                saveDraftConfig();
            });
        });

        const toggleBtn = $('btnToggleAllThemes');
        if (toggleBtn) toggleBtn.textContent = state.showAllThemesInPanel ? '只看已載入' : '展開全部 9 主題';
    }

    function syncThemeRowUi(themeId) {
        const container = $('themeLayerList');
        if (!container || !themeId) return;
        const row = container.querySelector(`.theme-row[data-theme-id="${themeId}"]`);
        if (!row) return;
        const pref = state.themePrefs[themeId] || { visible: true, opacity: 0.85, strokeWidthScale: 1.0 };
        const vis = row.querySelector('.js-theme-vis');
        if (vis) vis.checked = Boolean(pref.visible);
        const opPct = Math.round(pref.opacity * 100);
        const op = row.querySelector('.js-theme-op');
        if (op) op.value = String(opPct);
        const opVal = row.querySelector('.js-theme-op-val');
        if (opVal) opVal.textContent = `${opPct}%`;
        const swValNum = Number(pref.strokeWidthScale.toFixed(1));
        const sw = row.querySelector('.js-theme-sw');
        if (sw) sw.value = String(swValNum);
        const swVal = row.querySelector('.js-theme-sw-val');
        if (swVal) swVal.textContent = `${swValNum.toFixed(1)}x`;
    }

    function shouldUseVectorSvg(entry) {
        const hasVec = entry && entry.vectorData && entry.vectorData.totalSegments > 0;
        if (state.renderMode === 'vector_svg') return Boolean(hasVec);
        if (state.renderMode === 'raster') return false;
        return Boolean(hasVec && !entry.vectorData.hasImages && !entry.vectorData.hasText);
    }

    async function ensureEntryHighResCanvas(entry) {
        if (entry.highResCanvas) return entry.highResCanvas;
        if (!entry.pdfDoc) return entry.sourceCanvas;
        const page = await entry.pdfDoc.getPage(1);
        const baseVp = page.getViewport({ scale: 1 });
        const targetDim = getHighResRasterDim();
        const scale = targetDim / Math.max(baseVp.width, baseVp.height);
        const vp = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(vp.width);
        canvas.height = Math.round(vp.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        entry.highResCanvas = canvas;
        return canvas;
    }

    function updateStatusSummary() {
        const entry = getActiveEntry();
        if (!entry || !entry.activeAffine) return;
        const totalLayers = state.layerEntries.size;
        const useCrop = state.cropInnerGrid && entry.detectedGrid && entry.detectedGrid.detected &&
            entry.activeAffine.method === 'sheet_four_corner_affine';
        const modeDesc = entry.activeRenderMode === 'vector_svg'
            ? `純向量 SVG（無限清晰 · ${entry.vectorData.totalPaths} 路徑）`
            : `高解析點陣`;
        const alignLabel = entry.activeAffine.method === 'sheet_four_corner_affine'
            ? `${entry.sheetCode} 四角對位${useCrop ? '（已裁切8×5）' : '（全頁）'}`
            : `人工 ${entry.activeAffine.pointCount} 點仿射`;
        $('alignInfoText').textContent = `${alignLabel} · RMSE ${entry.activeAffine.rmseMeters} m · ${modeDesc}`;
        if (totalLayers > 1) {
            setBadge(`${totalLayers} 圖層 · SVG 銳利`, 'badge-ok');
        } else {
            setBadge(entry.activeRenderMode === 'vector_svg' ? `${entry.sheetCode} · SVG 銳利` : `${entry.sheetCode} · 點陣`, 'badge-ok');
        }
        updateGcpRestoreButtons();
    }

    async function renderLayerEntry(entry, fitMap) {
        if (!entry || !entry.activeAffine || !entry.activeAffine.ok) return;
        const pref = state.themePrefs[entry.themeId] || { visible: true, opacity: 0.85, strokeWidthScale: 1.0 };
        const useCrop = state.cropInnerGrid && entry.detectedGrid && entry.detectedGrid.detected &&
            entry.activeAffine.method === 'sheet_four_corner_affine';
        const cropBounds = useCrop
            ? entry.detectedGrid.pixelBounds
            : { xMin: 0, yMin: 0, xMax: entry.sourceCanvas.width, yMax: entry.sourceCanvas.height };

        if (entry.overlayLayer) {
            state.map.removeLayer(entry.overlayLayer);
            entry.overlayLayer = null;
            entry.svgEl = null;
        }

        const useSvg = shouldUseVectorSvg(entry);
        const safePrefix = entry.key.replace(/[^A-Za-z0-9_]/g, '_') + '_';
        if (useSvg) {
            const committedStrokes = state.eraserHistory.getLayerStrokes(entry.key);
            const draft = state.activeBrushDraft.get(entry.key);
            const built = Georef.buildVectorSvgElement(entry.vectorData, entry.activeAffine, {
                idPrefix: safePrefix,
                cropBounds: useCrop ? cropBounds : null,
                strokeWidthScale: pref.strokeWidthScale,
                invertForDarkMap: state.invertForDarkMap,
                eraserStrokes: draft ? [...committedStrokes, draft] : committedStrokes,
                deletedElementIds: state.eraserHistory.getLayerDeletedElementIds(entry.key),
                maxOutputDim: 2400
            });
            entry.svgEl = built.svgEl;
            entry.overlayBounds = built.wgs84Bounds;
            entry.activeRenderMode = 'vector_svg';
            entry.overlayLayer = L.svgOverlay(built.svgEl, built.wgs84Bounds, {
                opacity: pref.visible ? pref.opacity : 0,
                interactive: false,
                zIndex: 200
            });
        } else {
            setBadge('高解析渲染中…', 'badge-warn');
            const hiCanvas = await ensureEntryHighResCanvas(entry);
            const ratioX = hiCanvas.width / entry.sourceCanvas.width;
            const ratioY = hiCanvas.height / entry.sourceCanvas.height;
            const scaledCrop = {
                xMin: cropBounds.xMin * ratioX, yMin: cropBounds.yMin * ratioY,
                xMax: cropBounds.xMax * ratioX, yMax: cropBounds.yMax * ratioY
            };
            const scaledAff = {
                ...entry.activeAffine,
                matrix: {
                    a: entry.activeAffine.matrix.a / ratioX,
                    b: entry.activeAffine.matrix.b / ratioY,
                    c: entry.activeAffine.matrix.c,
                    d: entry.activeAffine.matrix.d / ratioX,
                    e: entry.activeAffine.matrix.e / ratioY,
                    f: entry.activeAffine.matrix.f
                }
            };
            const scaledStrokes = state.eraserHistory.getLayerStrokes(entry.key).map(st => ({
                radius: st.radius * ((ratioX + ratioY) / 2),
                points: st.points.map(([x, y]) => [x * ratioX, y * ratioY])
            }));
            const warped = Georef.warpCanvasToLeafletOverlay(hiCanvas, scaledAff, {
                cropBounds: scaledCrop,
                transparentWhite: state.transparentWhite,
                invertForDarkMap: state.invertForDarkMap,
                strokeWidthScale: pref.strokeWidthScale,
                eraserStrokes: scaledStrokes,
                maxOutputDim: getHighResRasterDim()
            });
            entry.overlayBounds = warped.wgs84Bounds;
            entry.activeRenderMode = 'raster';
            entry.overlayLayer = L.imageOverlay(warped.canvas.toDataURL('image/png'), warped.wgs84Bounds, {
                opacity: pref.visible ? pref.opacity : 0,
                interactive: false,
                zIndex: 200
            });
        }
        entry.overlayLayer.addTo(state.map);
        if (fitMap && entry.overlayBounds) {
            state.map.fitBounds(entry.overlayBounds, { padding: [36, 36], maxZoom: 19 });
        }
        updateStatusSummary();
    }

    async function renderAllEntries() {
        for (const entry of state.layerEntries.values()) {
            await renderLayerEntry(entry, false);
        }
    }

    function fitToAllEntries() {
        let combined = null;
        for (const entry of state.layerEntries.values()) {
            if (!entry.overlayBounds) continue;
            const b = L.latLngBounds(entry.overlayBounds);
            combined = combined ? combined.extend(b) : b;
        }
        if (combined) state.map.fitBounds(combined, { padding: [36, 36], maxZoom: 19 });
    }

    async function alignEntryToSheetCode(entry, sheetCode, fitMap) {
        const code = String(sheetCode || '').trim().toUpperCase();
        const bounds = Georef.getTaipowerSheetBounds(code);
        if (!bounds) { showToast('無效的台電 5 碼圖號（例：B5989）'); return false; }
        entry.sheetCode = code;
        const pixBounds = (entry.detectedGrid && entry.detectedGrid.detected && state.cropInnerGrid)
            ? entry.detectedGrid.pixelBounds
            : { xMin: 0, yMin: 0, xMax: entry.sourceCanvas.width, yMax: entry.sourceCanvas.height };
        const gcps = Georef.buildSheetFourCornerGCPs(code, pixBounds);
        const aff = Georef.fitMercatorAffineFromGCPs(gcps);
        if (!aff.ok) { showToast(aff.error); return false; }
        entry.baseAffine = aff;
        entry.activeAffine = Georef.offsetMercatorAffine(aff, state.nudgeOffset.dx, state.nudgeOffset.dy);
        await renderLayerEntry(entry, fitMap);
        return true;
    }

    function alignToSheetCode(sheetCode, fitMap) {
        const code = String(sheetCode || '').trim().toUpperCase();
        const bounds = Georef.getTaipowerSheetBounds(code);
        if (!bounds) { showToast('無效的台電 5 碼圖號（例：B5989）'); return false; }
        state.sheetCode = code;
        $('sheetCodeInput').value = code;
        renderSheetGridOverlay(code);
        const active = getActiveEntry();
        if (!active) {
            state.map.fitBounds([[bounds.corners.SW.lat, bounds.corners.SW.lng], [bounds.corners.NE.lat, bounds.corners.NE.lng]], { padding: [30, 30] });
            return true;
        }
        return alignEntryToSheetCode(active, code, fitMap);
    }

    async function loadPdfArrayBuffer(buf, fileName, explicitSheetCode, preserveConfig, explicitThemeId, pdfRefPath) {
        if (!window.pdfjsLib || !window.pdfjsLib.getDocument) throw new Error('PDF.js 尚未載入');
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
        setBadge('解析 PDF 中…', 'badge-warn');

        const pdfDoc = await window.pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
        const page = await pdfDoc.getPage(1);
        const baseVp = page.getViewport({ scale: 1 });
        const previewScale = Math.min(PREVIEW_MAX_DIM / Math.max(baseVp.width, baseVp.height), 1.5);
        const previewVp = page.getViewport({ scale: previewScale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(previewVp.width);
        canvas.height = Math.round(previewVp.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: previewVp }).promise;

        let detected = { detected: false };
        let vectorData = null;
        try {
            const opList = await page.getOperatorList();
            vectorData = Georef.extractVectorPathsFromPdfJsOpList(opList, window.pdfjsLib, previewVp);
            detected = Georef.detectTaipower8x5GridFromLines(vectorData.straightSegments, canvas.width, canvas.height);
        } catch (e) {
            console.warn('向量抽取 / 8×5 格線自動偵測失敗', e);
        }

        const parsed = Catalog.parseSheetAndThemeFromPath(fileName, Georef);
        const inferredSheet = (explicitSheetCode || parsed.sheetCode || state.sheetCode || 'B5989').toUpperCase();
        const themeId = explicitThemeId || parsed.themeId || 'conduit';
        const layerKey = Catalog.makeLayerKey(inferredSheet, themeId);

        const prev = state.layerEntries.get(layerKey);
        if (prev && prev.overlayLayer) state.map.removeLayer(prev.overlayLayer);

        const entry = {
            key: layerKey,
            sheetCode: inferredSheet,
            themeId,
            pdfName: Loader.basenameOf(fileName || 'map.pdf'),
            pdfRefName: pdfRefPath || fileName || 'map.pdf',
            pdfDoc,
            sourceCanvas: canvas,
            highResCanvas: null,
            vectorData,
            detectedGrid: detected,
            baseAffine: null,
            activeAffine: null,
            overlayLayer: null,
            svgEl: null,
            overlayBounds: null,
            activeRenderMode: 'none'
        };
        state.layerEntries.set(layerKey, entry);
        state.activeEntryKey = layerKey;
        state.sheetCode = inferredSheet;
        $('sheetCodeInput').value = inferredSheet;

        if (!preserveConfig) restoreDraftConfigIfPresent(inferredSheet, layerKey);

        const vecInfo = vectorData && vectorData.totalSegments > 0
            ? `${vectorData.totalPaths} 路徑 / ${vectorData.totalSegments} 線段`
            : `${canvas.width}×${canvas.height}px`;
        $('subStatusText').textContent = `${entry.pdfName} · ${vecInfo} · ${detected.detected ? '已偵測 8×5 內框' : '未偵測到 8×5 內框'}`;

        renderSheetGridOverlay(inferredSheet);
        await alignEntryToSheetCode(entry, inferredSheet, true);
        renderThemeLayerList();
        syncActiveQuickControls();
        syncEraserControlsUi();
        redrawGcpCanvasAndPins();
        return { entry, detected, vectorData, sheetCode: inferredSheet, themeId };
    }

    function updateGcpRestoreButtons() {
        const entry = getActiveEntry();
        const isManualGcp = Boolean(entry && entry.activeAffine && entry.activeAffine.method === 'manual_gcp_affine');
        ['btnRestoreSheetAlignTop', 'btnRestoreSheetAlign', 'btnGcpRestore'].forEach(id => {
            const el = $(id);
            if (el) el.classList.toggle('hidden', !isManualGcp);
        });
    }

    function restoreToSheetAlignWithNudge() {
        const entry = getActiveEntry();
        if (!entry) return;
        const snap = entry.preGcpSnapshot;
        const targetSheet = (snap && snap.sheetCode) || entry.sheetCode || state.sheetCode;
        if (snap && snap.nudgeOffset) {
            state.nudgeOffset = { dx: snap.nudgeOffset.dx, dy: snap.nudgeOffset.dy };
            updateNudgeUi();
            persistNudgeState();
        }
        entry.preGcpSnapshot = null;
        alignEntryToSheetCode(entry, targetSheet, false);
        redrawGcpCanvasAndPins();
        updateGcpRestoreButtons();
        saveDraftConfig();
        showToast(`✅ 已還原至四角對位＋方向鍵微調（dx: ${formatOffsetVal(state.nudgeOffset.dx)}m, dy: ${formatOffsetVal(state.nudgeOffset.dy)}m）`);
    }

    function redrawGcpCanvasAndPins() {
        const entry = getActiveEntry();
        const canvas = $('gcpPdfCanvas');
        if (canvas && entry && entry.sourceCanvas) {
            canvas.width = entry.sourceCanvas.width;
            canvas.height = entry.sourceCanvas.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(entry.sourceCanvas, 0, 0);
            if (entry.detectedGrid && entry.detectedGrid.detected) {
                const b = entry.detectedGrid.pixelBounds;
                ctx.strokeStyle = 'rgba(239,68,68,0.65)';
                ctx.lineWidth = 4;
                ctx.strokeRect(b.xMin, b.yMin, b.xMax - b.xMin, b.yMax - b.yMin);
            }
            state.gcpPairs.forEach((p, idx) => {
                ctx.fillStyle = '#ef4444';
                ctx.beginPath(); ctx.arc(p.px, p.py, 16, 0, Math.PI * 2); ctx.fill();
                ctx.strokeStyle = '#fff'; ctx.lineWidth = 4; ctx.stroke();
                ctx.fillStyle = '#fff'; ctx.font = 'bold 20px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                ctx.fillText(String(idx + 1), p.px, p.py);
            });
            if (state.gcpPendingPx) {
                ctx.fillStyle = '#facc15';
                ctx.beginPath(); ctx.arc(state.gcpPendingPx.px, state.gcpPendingPx.py, 18, 0, Math.PI * 2); ctx.fill();
                ctx.strokeStyle = '#0f172a'; ctx.lineWidth = 4; ctx.stroke();
            }
        }
        state.gcpPinGroup.clearLayers();
        state.gcpPairs.forEach((p, idx) => {
            L.marker([p.lat, p.lng], {
                interactive: false,
                icon: L.divIcon({ className: 'gcp-pin-wrap', html: `<div class="gcp-pin">${idx + 1}</div>`, iconSize: [0, 0] })
            }).addTo(state.gcpPinGroup);
        });

        const previewBox = $('gcpPreviewBox');
        const aff = entry && entry.activeAffine;
        let displayAff = aff;
        if (state.gcpPairs.length >= 3 && entry && entry.sourceCanvas) {
            const previewAff = Georef.fitMercatorAffineFromGCPs(state.gcpPairs);
            if (previewAff.ok) {
                displayAff = previewAff;
                const pixBounds = (entry.detectedGrid && entry.detectedGrid.detected)
                    ? entry.detectedGrid.pixelBounds
                    : { xMin: 0, yMin: 0, xMax: entry.sourceCanvas.width, yMax: entry.sourceCanvas.height };
                const cmp = Georef.compareAffineTransforms(aff, previewAff, pixBounds);
                if (previewBox && cmp) {
                    previewBox.classList.remove('hidden');
                    previewBox.classList.toggle('is-warn', Boolean(cmp.warning));
                    const warnLine = cmp.warning
                        ? '<div style="margin-top:3px;font-weight:700;">⚠️ 預估偏移或誤差偏大，一般向量圖資建議改用「四角對位＋方向鍵微調」。</div>'
                        : '';
                    previewBox.innerHTML =
                        `<div><b>套用前預覽：</b>RMSE <span class="mono">${cmp.beforeRmseMeters}m → ${cmp.afterRmseMeters}m</span></div>` +
                        `<div>校正前後偏移：中心 <span class="mono">${formatOffsetVal(cmp.dxMeters)}m / ${formatOffsetVal(cmp.dyMeters)}m</span>（距離 <span class="mono">${cmp.centerShiftMeters}m</span>），四角最大偏移 <span class="mono">${cmp.maxCornerShiftMeters}m</span></div>` +
                        warnLine;
                    L.polygon(cmp.previewCornersLatLng, {
                        color: '#f59e0b', weight: 2.2, dashArray: '6 5',
                        fillColor: '#fbbf24', fillOpacity: 0.08, interactive: false
                    }).addTo(state.gcpPinGroup);
                }
                $('gcpRmseBadge').textContent = `${state.gcpPairs.length} 點 · 預估 RMSE ${previewAff.rmseMeters}m`;
            } else {
                if (previewBox) {
                    previewBox.classList.remove('hidden');
                    previewBox.classList.add('is-warn');
                    previewBox.textContent = `⚠️ ${previewAff.error}`;
                }
                $('gcpRmseBadge').textContent = `${state.gcpPairs.length} 點`;
            }
        } else {
            if (previewBox) {
                previewBox.classList.add('hidden');
                previewBox.classList.remove('is-warn');
                previewBox.innerHTML = '';
            }
            $('gcpRmseBadge').textContent = aff && aff.method === 'manual_gcp_affine'
                ? `${state.gcpPairs.length} 點 · RMSE ${aff.rmseMeters}m`
                : `${state.gcpPairs.length} 點`;
        }

        $('gcpList').innerHTML = state.gcpPairs.map((p, idx) => {
            const res = displayAff && displayAff.residuals ? displayAff.residuals[idx] : null;
            return `<div class="gcp-row"><span><b>P${idx + 1}</b> (${Math.round(p.px)},${Math.round(p.py)}) ↔ ${p.lat.toFixed(5)},${p.lng.toFixed(5)}${res ? ` · 誤差 ${res.errorMeters}m` : ''}</span><button type="button" class="mini-btn js-del-gcp" data-idx="${idx}">✕</button></div>`;
        }).join('');
        $('gcpList').querySelectorAll('.js-del-gcp').forEach(b => b.addEventListener('click', () => {
            state.gcpPairs.splice(Number(b.dataset.idx), 1);
            redrawGcpCanvasAndPins();
        }));
        updateGcpRestoreButtons();
    }

    function openBatchModal() {
        renderBatchModal();
        $('batchModal').classList.remove('hidden');
    }

    function persistDmqRules() {
        try {
            localStorage.setItem(DMQ_RULES_STORAGE_KEY, JSON.stringify(state.themeDownloadRules));
        } catch (e) { /* ignore */ }
    }

    function renderBatchThemeChecks() {
        const checksEl = $('batchThemeChecks');
        if (!checksEl) return;
        const selSet = new Set(state.batchThemeIds);
        checksEl.innerHTML = Catalog.getAllThemes().map(t => {
            const rl = state.themeDownloadRules[t.id] || {};
            const hasKind = rl.kind !== null && rl.kind !== undefined && Number.isFinite(Number(rl.kind));
            const tag = hasKind
                ? `<span class="theme-cal-tag is-ok">K${rl.kind}</span>`
                : `<span class="theme-cal-tag">待校準</span>`;
            return `<label class="theme-check-chip"><input type="checkbox" class="js-bm-theme" value="${t.id}" ${selSet.has(t.id) ? 'checked' : ''}><span class="theme-dot" style="background:${t.color};"></span>${esc(t.name)}${tag}</label>`;
        }).join('');
        checksEl.querySelectorAll('.js-bm-theme').forEach(chk => {
            chk.addEventListener('change', () => {
                const chosen = [];
                checksEl.querySelectorAll('.js-bm-theme:checked').forEach(c => chosen.push(c.value));
                state.batchThemeIds = chosen;
                refreshBookmarkletPreview();
            });
        });
    }

    function renderBmThemeRulesTable() {
        const tbl = $('bmThemeRulesTable');
        if (!tbl) return;
        tbl.innerHTML = Catalog.getAllThemes().map(t => {
            const rl = state.themeDownloadRules[t.id] || { kind: null, filePattern: '{sheet}.pdf' };
            const kVal = (rl.kind === null || rl.kind === undefined) ? '' : String(rl.kind);
            return `<div class="kind-rule-row">` +
                `<span class="kind-rule-name"><span class="theme-dot" style="background:${t.color};"></span>${esc(t.name)}</span>` +
                `<input type="number" class="input-sm mono js-rule-kind" data-tid="${t.id}" placeholder="Kind" min="0" value="${esc(kVal)}" aria-label="${esc(t.name)} Kind">` +
                `<input type="text" class="input-sm mono js-rule-pat" data-tid="${t.id}" placeholder="{sheet}.pdf" value="${esc(rl.filePattern || '{sheet}.pdf')}" aria-label="${esc(t.name)} 檔名格式">` +
                `</div>`;
        }).join('');
        tbl.querySelectorAll('.js-rule-kind').forEach(inp => {
            inp.addEventListener('input', (e) => {
                const tid = e.target.dataset.tid;
                const v = e.target.value.trim();
                if (!state.themeDownloadRules[tid]) state.themeDownloadRules[tid] = { kind: null, filePattern: '{sheet}.pdf', calibrated: false };
                if (v === '') {
                    state.themeDownloadRules[tid].kind = null;
                    state.themeDownloadRules[tid].calibrated = false;
                } else if (Number.isInteger(Number(v)) && Number(v) >= 0) {
                    state.themeDownloadRules[tid].kind = Number(v);
                    state.themeDownloadRules[tid].calibrated = true;
                }
                persistDmqRules();
                renderBatchThemeChecks();
                refreshBookmarkletPreview();
                saveDraftConfig();
            });
        });
        tbl.querySelectorAll('.js-rule-pat').forEach(inp => {
            inp.addEventListener('input', (e) => {
                const tid = e.target.dataset.tid;
                if (!state.themeDownloadRules[tid]) state.themeDownloadRules[tid] = { kind: null, filePattern: '{sheet}.pdf', calibrated: false };
                state.themeDownloadRules[tid].filePattern = e.target.value.trim() || '{sheet}.pdf';
                persistDmqRules();
                refreshBookmarkletPreview();
                saveDraftConfig();
            });
        });
    }

    function renderBatchModal() {
        const chipsEl = $('batchSheetChips');
        if (state.selectedSheets.length === 0) {
            chipsEl.innerHTML = '<span class="note-text">尚未圈選圖號（請點下方「🔲 圈選」拖曳框選，或手動新增）</span>';
        } else {
            chipsEl.innerHTML = state.selectedSheets.map(sc =>
                `<span class="sheet-chip">${esc(sc)} <button type="button" class="js-rm-sheet" data-sc="${esc(sc)}" aria-label="移除 ${esc(sc)}">✕</button></span>`
            ).join('');
            chipsEl.querySelectorAll('.js-rm-sheet').forEach(btn => {
                btn.addEventListener('click', () => {
                    const rm = btn.dataset.sc;
                    state.selectedSheets = state.selectedSheets.filter(x => x !== rm);
                    renderSelectedSheetHighlights();
                    renderBatchModal();
                    saveDraftConfig();
                });
            });
        }

        if ($('bmApiPathInput')) $('bmApiPathInput').value = state.dmqApiPath;
        renderBatchThemeChecks();
        renderBmThemeRulesTable();

        const guideEl = $('bmGuideList');
        if (guideEl && !guideEl.dataset.ready) {
            guideEl.innerHTML = BookmarkletMod.getUsageGuideLines().map(line => `<li>${esc(line)}</li>`).join('');
            guideEl.dataset.ready = '1';
        }
        refreshBookmarkletPreview();
    }

    function refreshBookmarkletPreview() {
        const manifest = BookmarkletMod.buildDownloadManifest(state.selectedSheets, state.batchThemeIds, Catalog);
        const lim = BookmarkletMod.evaluateBatchSheetLimit(state.selectedSheets, state.maxSheetsPerBatch);
        $('batchJobCount').textContent = `${manifest.sheets.length} 張圖號 × ${manifest.themes.length} 主題 = ${manifest.jobs.length} 份 PDF（上限 ${lim.limit} 圖號）`;
        const alertEl = $('batchLimitAlert');
        if (alertEl) {
            alertEl.classList.toggle('hidden', !lim.exceeded);
            alertEl.textContent = lim.exceeded ? `⚠️ ${lim.message}` : '';
        }
        const previewEl = $('batchArchivePreview');
        if (manifest.jobs.length === 0) {
            previewEl.textContent = '（尚無下載項目）';
        } else {
            const sample = manifest.jobs.slice(0, 12).map(j => {
                const rl = state.themeDownloadRules[j.themeId] || {};
                const fn = BookmarkletMod.formatDownloadFileName(j.sheetCode, rl.filePattern);
                const kTag = (rl.kind !== null && rl.kind !== undefined) ? `Kind=${rl.kind}` : 'Kind待校準';
                return `${j.archivePath}  ←  ${fn} (${kTag})`;
            });
            if (manifest.jobs.length > 12) sample.push(`… 還有 ${manifest.jobs.length - 12} 份`);
            previewEl.textContent = sample.join('\n');
        }
        const dragLink = $('bookmarkletDragLink');
        const btnCopy = $('btnCopyBookmarklet');
        const btnManifest = $('btnDownloadManifest');
        if (lim.exceeded) {
            dragLink.setAttribute('href', 'javascript:void(0)');
            dragLink.classList.add('is-disabled');
            dragLink.setAttribute('aria-disabled', 'true');
            if (btnCopy) btnCopy.disabled = true;
            if (btnManifest) btnManifest.disabled = true;
        } else {
            const apiPath = ($('bmApiPathInput') && $('bmApiPathInput').value.trim()) || BookmarkletMod.DEFAULT_DOWNLOAD_API_PATH;
            const bmCode = BookmarkletMod.buildBookmarkletCode({
                jobs: manifest.jobs,
                maxSheets: lim.limit,
                apiPath,
                themeRules: state.themeDownloadRules,
                themesMeta: Catalog.getAllThemes().map(t => ({ id: t.id, name: t.name })),
                uploadEndpoint: ($('bmUploadEndpointInput') && $('bmUploadEndpointInput').value.trim()) || ''
            });
            dragLink.setAttribute('href', bmCode);
            dragLink.classList.remove('is-disabled');
            dragLink.setAttribute('aria-disabled', 'false');
            if (btnCopy) btnCopy.disabled = false;
            if (btnManifest) btnManifest.disabled = false;
        }
    }

    async function importMultipleFiles(fileList) {
        const files = Array.from(fileList || []);
        if (!files.length) return [];
        const msgs = [];
        let loadedCount = 0;
        for (const f of files) {
            const relPath = f.webkitRelativePath || f.name;
            try {
                if (f.name.toLowerCase().endsWith('.pdf')) {
                    const parsed = Catalog.parseSheetAndThemeFromPath(relPath, Georef);
                    const res = await loadPdfArrayBuffer(
                        await f.arrayBuffer(),
                        relPath,
                        parsed.sheetCode,
                        false,
                        parsed.themeId,
                        relPath
                    );
                    loadedCount++;
                    msgs.push(`${res.sheetCode}/${Catalog.getThemeById(res.themeId).shortName}`);
                } else if (f.name.toLowerCase().endsWith('.zip')) {
                    const entries = await BookmarkletMod.extractZipEntries(await f.arrayBuffer());
                    const pdfEntries = entries.filter(en => en.path && en.path.toLowerCase().endsWith('.pdf'));
                    if (pdfEntries.length === 0) {
                        msgs.push(`${f.name} 內未找到 PDF`);
                    } else {
                        for (const en of pdfEntries) {
                            const parsed = Catalog.parseSheetAndThemeFromPath(en.path, Georef);
                            const sliceBuf = en.bytes.buffer.slice(en.bytes.byteOffset, en.bytes.byteOffset + en.bytes.byteLength);
                            const res = await loadPdfArrayBuffer(
                                sliceBuf,
                                en.path,
                                parsed.sheetCode,
                                false,
                                parsed.themeId,
                                en.path
                            );
                            loadedCount++;
                            msgs.push(`${res.sheetCode}/${Catalog.getThemeById(res.themeId).shortName}`);
                        }
                    }
                } else if (/\.(geojson|json)$/i.test(f.name)) {
                    const json = JSON.parse(await f.text());
                    if (json.type === 'FeatureCollection' || json.type === 'Feature') {
                        const r = state.drawCtrl.importGeoJson(json, { merge: true });
                        msgs.push(`匯入 ${r.features.length} 筆圖徵`);
                    } else if (applyConfigObject(json)) {
                        await renderAllEntries();
                        msgs.push(`套用設定檔 ${f.name}`);
                    }
                }
            } catch (err) {
                msgs.push(`${f.name} 失敗：${err.message || err}`);
            }
        }
        if (loadedCount > 1) fitToAllEntries();
        renderThemeLayerList();
        syncActiveQuickControls();
        syncEraserControlsUi();
        return msgs;
    }

    function bindDragDropImport() {
        const ws = document.querySelector('.map-workspace');
        const dropEl = $('dropOverlay');
        if (!ws || !dropEl) return;
        let depth = 0;
        ws.addEventListener('dragenter', (e) => {
            if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
            e.preventDefault();
            depth++;
            dropEl.classList.remove('hidden');
        });
        ws.addEventListener('dragover', (e) => {
            if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
            e.preventDefault();
        });
        ws.addEventListener('dragleave', () => {
            depth = Math.max(0, depth - 1);
            if (depth === 0) dropEl.classList.add('hidden');
        });
        ws.addEventListener('drop', async (e) => {
            e.preventDefault();
            depth = 0;
            dropEl.classList.add('hidden');
            const files = e.dataTransfer && e.dataTransfer.files;
            if (!files || !files.length) return;
            const msgs = await importMultipleFiles(files);
            showToast(`已匯入：${msgs.slice(0, 4).join('、')}${msgs.length > 4 ? '…' : ''}`);
        });
    }

    function applyConfigObject(cfg, fallbackLayerKey) {
        if (!cfg || typeof cfg !== 'object') return false;
        let hasCfg = false;
        const activeTid = getActiveThemeId();
        if (cfg.themePrefs && typeof cfg.themePrefs === 'object') {
            for (const t of Catalog.getAllThemes()) {
                const p = cfg.themePrefs[t.id];
                if (!p) continue;
                if (typeof p.visible === 'boolean') state.themePrefs[t.id].visible = p.visible;
                if (typeof p.opacity === 'number') state.themePrefs[t.id].opacity = Math.max(0, Math.min(1, p.opacity));
                if (typeof p.strokeWidthScale === 'number') state.themePrefs[t.id].strokeWidthScale = Math.max(0.5, Math.min(3.0, p.strokeWidthScale));
            }
            hasCfg = true;
        } else {
            state.themePrefs[activeTid].visible = (cfg.visible !== false);
            if (typeof cfg.opacity === 'number') {
                state.themePrefs[activeTid].opacity = Math.max(0, Math.min(1, cfg.opacity));
                hasCfg = true;
            }
            if (typeof cfg.strokeWidthScale === 'number') {
                state.themePrefs[activeTid].strokeWidthScale = Math.max(0.5, Math.min(3.0, cfg.strokeWidthScale));
                hasCfg = true;
            }
        }
        if (typeof cfg.renderMode === 'string' && ['auto', 'vector_svg', 'raster'].includes(cfg.renderMode)) {
            state.renderMode = cfg.renderMode;
            if ($('renderModeSelect')) $('renderModeSelect').value = cfg.renderMode;
            hasCfg = true;
        }
        if (typeof cfg.transparentWhite === 'boolean') {
            state.transparentWhite = cfg.transparentWhite;
            $('chkTransparentWhite').checked = cfg.transparentWhite;
            hasCfg = true;
        }
        if (typeof cfg.invertForDarkMap === 'boolean') {
            state.invertForDarkMap = cfg.invertForDarkMap;
            $('chkInvertDark').checked = cfg.invertForDarkMap;
            hasCfg = true;
        }
        state.cropInnerGrid = true;
        if (typeof cfg.gridWeightScale === 'number') {
            setGridWeightScale(cfg.gridWeightScale, false);
            hasCfg = true;
        }
        if (cfg.nudgeOffset && typeof cfg.nudgeOffset === 'object') {
            const dx = Number(cfg.nudgeOffset.dx);
            const dy = Number(cfg.nudgeOffset.dy);
            if (Number.isFinite(dx) && Number.isFinite(dy)) {
                setNudgeOffset(dx, dy, false);
                hasCfg = true;
            }
        }
        if (Number.isFinite(Number(cfg.nudgeStepMeters)) && Number(cfg.nudgeStepMeters) > 0) {
            state.nudgeStepMeters = Number(cfg.nudgeStepMeters);
            updateNudgeUi();
            hasCfg = true;
        }
        if (typeof cfg.basemap === 'string' && state.baseLayers[cfg.basemap]) {
            setActiveBasemap(cfg.basemap, false);
            hasCfg = true;
        }
        if (Array.isArray(cfg.selectedSheets)) {
            state.selectedSheets = cfg.selectedSheets.map(s => String(s).toUpperCase());
            renderSelectedSheetHighlights();
            hasCfg = true;
        }
        if (cfg.maxSheetsPerBatch !== undefined) {
            setMaxSheetsPerBatch(cfg.maxSheetsPerBatch, false);
            hasCfg = true;
        }
        if (typeof cfg.dmqApiPath === 'string' && cfg.dmqApiPath.trim()) {
            state.dmqApiPath = cfg.dmqApiPath.trim();
            hasCfg = true;
        }
        if (cfg.themeDownloadRules && typeof cfg.themeDownloadRules === 'object') {
            state.themeDownloadRules = BookmarkletMod.mergeThemeDownloadRules(cfg.themeDownloadRules);
            persistDmqRules();
            hasCfg = true;
        }
        const sc = cfg.sheetCode ? String(cfg.sheetCode).toUpperCase() : state.sheetCode;
        const fk = fallbackLayerKey || Catalog.makeLayerKey(sc || 'B5989', activeTid);
        if (cfg.eraser && typeof cfg.eraser === 'object') {
            if (cfg.eraser.scope === 'visible' || cfg.eraser.scope === 'all') state.eraserScope = cfg.eraser.scope;
            if (cfg.eraser.mode === 'brush' || cfg.eraser.mode === 'element') state.eraserDeleteMode = cfg.eraser.mode;
            state.eraserHistory.importData(cfg.eraser, fk);
            hasCfg = true;
        } else if (Array.isArray(cfg.eraserStrokes)) {
            state.eraserHistory.importData(cfg.eraserStrokes, fk);
            hasCfg = true;
        }
        if (cfg.sheetCode) {
            state.sheetCode = String(cfg.sheetCode).toUpperCase();
            $('sheetCodeInput').value = state.sheetCode;
        }
        syncActiveQuickControls();
        syncEraserControlsUi();
        renderThemeLayerList();
        return hasCfg;
    }

    async function tryLoadPrivateFromQuery() {
        try {
            const sp = new URLSearchParams(window.location.search || '');
            const rel = (sp.get('private') || '').trim();
            if (!rel) return false;
            if (!Loader.isSafePrivateQueryPath(rel)) {
                showToast('只接受 private/ 或 local-maps/ 下的 .json/.geojson 檔');
                return false;
            }
            const resp = await fetch(rel);
            if (!resp.ok) return false;
            const json = await resp.json();
            if (json.type === 'FeatureCollection' || json.type === 'Feature') {
                const parsed = DrawMod.parseGeoJsonToFeatures(json);
                state.drawCtrl.importGeoJson(json, { merge: false });
                if (parsed.metadata && parsed.metadata.sheetCode) alignToSheetCode(parsed.metadata.sheetCode, true);
                showToast(`已載入 ${parsed.features.length} 筆私人 GeoJSON 圖徵`);
                return true;
            }
            const defaultSheet = json.sheetCode ? String(json.sheetCode).toUpperCase() : 'B5989';
            const defaultTheme = json.themeId || 'conduit';
            const hadExplicit = applyConfigObject(json, Catalog.makeLayerKey(defaultSheet, defaultTheme));
            if (Array.isArray(json.layers) && json.layers.length > 0) {
                for (const layerSpec of json.layers) {
                    if (!layerSpec || !layerSpec.pdfRef) continue;
                    const pdfUrl = Loader.resolveRelativeAssetUrl(layerSpec.pdfRef, rel);
                    const pdfResp = await fetch(pdfUrl);
                    if (!pdfResp.ok) throw new Error(`無法載入 ${pdfUrl} (HTTP ${pdfResp.status})`);
                    await loadPdfArrayBuffer(
                        await pdfResp.arrayBuffer(),
                        Loader.basenameOf(pdfUrl),
                        layerSpec.sheetCode || defaultSheet,
                        hadExplicit,
                        layerSpec.themeId || defaultTheme,
                        layerSpec.pdfRef
                    );
                }
                if (json.layers.length > 1) fitToAllEntries();
            } else if (json.pdfRef) {
                const pdfUrl = Loader.resolveRelativeAssetUrl(json.pdfRef, rel);
                const pdfResp = await fetch(pdfUrl);
                if (!pdfResp.ok) throw new Error(`無法載入 ${pdfUrl} (HTTP ${pdfResp.status})`);
                await loadPdfArrayBuffer(
                    await pdfResp.arrayBuffer(),
                    Loader.basenameOf(pdfUrl),
                    defaultSheet,
                    hadExplicit,
                    defaultTheme,
                    json.pdfRef
                );
            }
            if (json.geoJsonRef) {
                const gjUrl = Loader.resolveRelativeAssetUrl(json.geoJsonRef, rel);
                const gjResp = await fetch(gjUrl);
                if (gjResp.ok) state.drawCtrl.importGeoJson(await gjResp.json(), { merge: false });
            }
            return true;
        } catch (err) {
            console.warn('私人快速載入失敗', err);
            showToast(`私人載入失敗：${err.message || err}`);
            return false;
        }
    }

    function downloadJson(obj, filename) {
        const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        URL.revokeObjectURL(a.href);
    }

    function bindEvents() {
        $('btnThemeToggle').addEventListener('click', () => {
            const cur = document.documentElement.getAttribute('data-theme') || 'dark';
            const next = cur === 'dark' ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', next);
            try { localStorage.setItem('nopower_theme', next); } catch (e) { /* ignore */ }
            $('btnThemeToggle').textContent = next === 'dark' ? '☀️' : '🌙';
        });

        on('btnTogglePanel', 'click', () => $('overlayPanel').classList.toggle('hidden'));
        on('btnClosePanel', 'click', () => $('overlayPanel').classList.add('hidden'));
        on('btnToggleAllThemes', 'click', () => {
            state.showAllThemesInPanel = !state.showAllThemesInPanel;
            renderThemeLayerList();
        });

        // Active theme quick controls
        on('chkPdfVisible', 'change', (e) => {
            const tid = getActiveThemeId();
            state.themePrefs[tid].visible = e.target.checked;
            for (const entry of getEntriesForTheme(tid)) {
                if (!refreshEntrySvgStyles(entry)) renderLayerEntry(entry, false);
            }
            syncThemeRowUi(tid);
            saveDraftConfig();
        });

        on('rngOpacity', 'input', (e) => {
            const tid = getActiveThemeId();
            const val = Number(e.target.value);
            state.themePrefs[tid].opacity = val / 100;
            $('opacityVal').textContent = `${val}%`;
            for (const entry of getEntriesForTheme(tid)) {
                if (entry.overlayLayer && state.themePrefs[tid].visible) {
                    entry.overlayLayer.setOpacity(state.themePrefs[tid].opacity);
                }
            }
            syncThemeRowUi(tid);
            saveDraftConfig();
        });

        const applyActiveStrokeWidth = (val) => {
            const tid = getActiveThemeId();
            const v = Math.max(0.5, Math.min(3.0, Number(val) || 1.0));
            state.themePrefs[tid].strokeWidthScale = Number(v.toFixed(1));
            $('rngStrokeWidth').value = String(state.themePrefs[tid].strokeWidthScale);
            $('strokeWidthVal').textContent = `${state.themePrefs[tid].strokeWidthScale.toFixed(1)}x`;
            for (const entry of getEntriesForTheme(tid)) {
                if (!refreshEntrySvgStyles(entry)) renderLayerEntry(entry, false);
            }
            syncThemeRowUi(tid);
            saveDraftConfig();
        };

        $('rngStrokeWidth').addEventListener('input', (e) => applyActiveStrokeWidth(e.target.value));
        document.querySelectorAll('.js-sw-preset').forEach(btn => {
            btn.addEventListener('click', () => applyActiveStrokeWidth(btn.dataset.scale));
        });

        $('renderModeSelect').addEventListener('change', (e) => {
            state.renderMode = e.target.value;
            renderAllEntries();
            saveDraftConfig();
        });

        $('btnExportConfig').addEventListener('click', () => {
            const active = getActiveEntry();
            const eraserExp = state.eraserHistory.exportData();
            const cfg = {
                version: 2,
                sheetCode: state.sheetCode,
                pdfRef: active ? active.pdfRefName : null,
                renderMode: state.renderMode,
                cropInnerGrid: true,
                gridWeightScale: state.gridWeightScale,
                nudgeOffset: { ...state.nudgeOffset },
                nudgeStepMeters: state.nudgeStepMeters,
                transparentWhite: state.transparentWhite,
                invertForDarkMap: state.invertForDarkMap,
                basemap: state.activeBaseKey,
                themePrefs: state.themePrefs,
                layers: Array.from(state.layerEntries.values()).map(e => ({
                    sheetCode: e.sheetCode,
                    themeId: e.themeId,
                    pdfRef: e.pdfRefName
                })),
                selectedSheets: state.selectedSheets,
                maxSheetsPerBatch: state.maxSheetsPerBatch,
                dmqApiPath: state.dmqApiPath,
                themeDownloadRules: state.themeDownloadRules,
                eraser: {
                    scope: state.eraserScope,
                    mode: state.eraserDeleteMode,
                    ...eraserExp
                },
                manualGcps: active && active.activeAffine && active.activeAffine.method === 'manual_gcp_affine'
                    ? active.activeAffine.gcps : []
            };
            downloadJson(cfg, `${(state.sheetCode || 'overlay').toLowerCase()}-overlay.private.json`);
            showToast(`已匯出多圖層設定（含 ${state.eraserHistory.getTotalActionCount()} 筆擦除紀錄）`);
        });

        $('chkTransparentWhite').addEventListener('change', (e) => {
            state.transparentWhite = e.target.checked;
            renderAllEntries();
            saveDraftConfig();
        });
        $('chkInvertDark').addEventListener('change', (e) => {
            state.invertForDarkMap = e.target.checked;
            for (const entry of state.layerEntries.values()) {
                if (!refreshEntrySvgStyles(entry)) renderLayerEntry(entry, false);
            }
            saveDraftConfig();
        });
        $('rngGridWeight').addEventListener('input', (e) => {
            setGridWeightScale(e.target.value, true);
            saveDraftConfig();
        });
        $('chkShowGrid').addEventListener('change', (e) => {
            state.showGrid = e.target.checked;
            renderSheetGridOverlay(state.sheetCode);
        });

        on('btnApplySheet', 'click', () => alignToSheetCode($('sheetCodeInput').value, true));
        on('sheetCodeInput', 'keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                alignToSheetCode($('sheetCodeInput').value, true);
            }
        });
        document.querySelectorAll('.js-nudge-step').forEach(btn => {
            btn.addEventListener('click', () => {
                state.nudgeStepMeters = Number(btn.dataset.step) || 1;
                updateNudgeUi();
                saveDraftConfig();
            });
        });
        on('btnNudgeReset', 'click', () => {
            setNudgeOffset(0, 0, true);
            showToast('微調偏移量已歸零');
        });
        ['btnNudgeUp', 'btnNudgeDown', 'btnNudgeLeft', 'btnNudgeRight'].forEach(id => {
            const btn = $(id);
            if (!btn) return;
            const dirX = Number(btn.dataset.dx) || 0;
            const dirY = Number(btn.dataset.dy) || 0;
            let holdDelayTimer = null;
            let holdInterval = null;
            let holding = false;
            let pointerHandled = false;

            const stopHold = () => {
                if (!holding) return;
                holding = false;
                clearTimeout(holdDelayTimer);
                clearInterval(holdInterval);
                holdDelayTimer = null;
                holdInterval = null;
                saveDraftConfig();
            };

            btn.addEventListener('pointerdown', (e) => {
                if (e.button !== undefined && e.button !== 0) return;
                e.preventDefault();
                pointerHandled = true;
                stopHold();
                holding = true;
                nudgeBy(dirX * state.nudgeStepMeters, dirY * state.nudgeStepMeters, false);
                holdDelayTimer = setTimeout(() => {
                    holdInterval = setInterval(() => {
                        nudgeBy(dirX * state.nudgeStepMeters, dirY * state.nudgeStepMeters, false);
                    }, 90);
                }, 320);
            });
            btn.addEventListener('pointerup', stopHold);
            btn.addEventListener('pointercancel', stopHold);
            btn.addEventListener('pointerleave', stopHold);
            btn.addEventListener('blur', stopHold);
            btn.addEventListener('click', () => {
                if (pointerHandled) {
                    pointerHandled = false;
                    return;
                }
                nudgeBy(dirX * state.nudgeStepMeters, dirY * state.nudgeStepMeters, true);
            });
            btn.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    nudgeBy(dirX * state.nudgeStepMeters, dirY * state.nudgeStepMeters, true);
                }
            });
        });
        $('btnFitOverlay').addEventListener('click', () => {
            if (state.layerEntries.size > 0) fitToAllEntries();
            else if (state.sheetCode) alignToSheetCode(state.sheetCode, true);
        });

        $('basemapSelect').addEventListener('change', (e) => {
            setActiveBasemap(e.target.value, true);
            saveDraftConfig();
        });

        // Batch rect select & bookmarklet modal
        $('btnStartRectSelect').addEventListener('click', () => {
            document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === 'select_rect'));
            state.drawCtrl.setMode('view');
            setRectSelectMode(true);
        });
        on('btnOpenBatchModal', 'click', openBatchModal);
        on('btnCloseBatchModal', 'click', () => $('batchModal').classList.add('hidden'));
        on('batchModal', 'click', (e) => {
            if (e.target === $('batchModal')) $('batchModal').classList.add('hidden');
        });
        on('btnClearRectSheets', 'click', () => {
            state.selectedSheets = [];
            renderSelectedSheetHighlights();
            renderBatchModal();
            saveDraftConfig();
        });
        on('btnBatchAddSheet', 'click', () => {
            const sc = $('batchAddSheetInput').value.trim().toUpperCase();
            if (!Georef.getTaipowerSheetBounds(sc)) {
                showToast('請輸入有效的台電 5 碼圖號（例：B5990）');
                return;
            }
            if (!state.selectedSheets.includes(sc)) {
                state.selectedSheets.push(sc);
                state.selectedSheets.sort();
            }
            $('batchAddSheetInput').value = '';
            renderSelectedSheetHighlights();
            renderBatchModal();
            saveDraftConfig();
        });
        on('batchAddSheetInput', 'keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                if ($('btnBatchAddSheet')) $('btnBatchAddSheet').click();
            }
        });
        $('btnThemesSelectAll').addEventListener('click', () => {
            state.batchThemeIds = Catalog.getAllThemes().map(t => t.id);
            renderBatchModal();
        });
        $('btnThemesSelectNone').addEventListener('click', () => {
            state.batchThemeIds = [];
            renderBatchModal();
        });
        on('bmApiPathInput', 'input', (e) => {
            state.dmqApiPath = e.target.value.trim() || BookmarkletMod.DEFAULT_DOWNLOAD_API_PATH;
            try { localStorage.setItem(DMQ_API_PATH_STORAGE_KEY, state.dmqApiPath); } catch (err) { /* ignore */ }
            refreshBookmarkletPreview();
        });
        on('bmUploadEndpointInput', 'input', refreshBookmarkletPreview);
        ['panelMaxSheetsInput', 'batchMaxSheetsInput'].forEach(id => {
            const el = $(id);
            if (!el) return;
            el.addEventListener('change', (e) => setMaxSheetsPerBatch(e.target.value, true));
            el.addEventListener('input', (e) => {
                const raw = parseInt(e.target.value, 10);
                if (Number.isFinite(raw) && raw >= 1) setMaxSheetsPerBatch(raw, true);
            });
        });
        $('bookmarkletDragLink').addEventListener('click', (e) => {
            const lim = BookmarkletMod.evaluateBatchSheetLimit(state.selectedSheets, state.maxSheetsPerBatch);
            if (lim.exceeded) {
                e.preventDefault();
                showToast(`⚠️ ${lim.message}`);
            }
        });
        $('btnCopyBookmarklet').addEventListener('click', async () => {
            const lim = BookmarkletMod.evaluateBatchSheetLimit(state.selectedSheets, state.maxSheetsPerBatch);
            if (lim.exceeded) {
                showToast(`⚠️ ${lim.message}`);
                return;
            }
            const code = $('bookmarkletDragLink').getAttribute('href') || '';
            try {
                await navigator.clipboard.writeText(code);
                showToast('已複製書籤工具程式碼（新增書籤並貼入網址欄即可）');
            } catch (e) {
                window.prompt('請複製以下書籤碼並貼到瀏覽器書籤網址欄：', code);
            }
        });
        $('btnDownloadManifest').addEventListener('click', () => {
            const lim = BookmarkletMod.evaluateBatchSheetLimit(state.selectedSheets, state.maxSheetsPerBatch);
            if (lim.exceeded) {
                showToast(`⚠️ ${lim.message}`);
                return;
            }
            const manifest = BookmarkletMod.buildDownloadManifest(state.selectedSheets, state.batchThemeIds, Catalog);
            downloadJson(manifest, `nopower-batch-manifest-${manifest.sheets.length}sheets.json`);
            showToast(`已下載任務清單（${manifest.jobs.length} 份 PDF）`);
        });
        $('archiveFolderInput').addEventListener('change', async (e) => {
            const msgs = await importMultipleFiles(e.target.files);
            $('batchImportStatus').textContent = msgs.join('；');
            showToast(`歸檔資料夾已匯入 ${msgs.length} 項`);
            e.target.value = '';
        });
        $('batchMultiPdfInput').addEventListener('change', async (e) => {
            const msgs = await importMultipleFiles(e.target.files);
            $('batchImportStatus').textContent = msgs.join('；');
            showToast(`多檔已匯入 ${msgs.length} 項`);
            e.target.value = '';
        });

        // GCP drawer
        $('btnStartGcp').addEventListener('click', () => {
            if (!getActiveEntry()) { showToast('請先從「🔒 私人載入」匯入 PDF 圖資'); return; }
            setEraserMode(false);
            setRectSelectMode(false);
            state.gcpMode = true;
            state.gcpPendingPx = null;
            $('gcpDrawer').classList.remove('hidden');
            redrawGcpCanvasAndPins();
        });
        $('btnGcpDone').addEventListener('click', () => {
            state.gcpMode = false;
            state.gcpPendingPx = null;
            $('gcpDrawer').classList.add('hidden');
            state.gcpPinGroup.clearLayers();
        });
        $('btnGcpClear').addEventListener('click', () => {
            state.gcpPairs = []; state.gcpPendingPx = null; redrawGcpCanvasAndPins();
        });
        $('gcpPdfCanvas').addEventListener('click', (e) => {
            const entry = getActiveEntry();
            if (!entry || !entry.sourceCanvas) return;
            const c = $('gcpPdfCanvas');
            const rect = c.getBoundingClientRect();
            const px = (e.clientX - rect.left) * (c.width / rect.width);
            const py = (e.clientY - rect.top) * (c.height / rect.height);
            state.gcpPendingPx = { px, py };
            $('gcpStepHint').textContent = `已選 PDF 點 (${Math.round(px)}, ${Math.round(py)})，請接著在地圖上點選對應位置。`;
            redrawGcpCanvasAndPins();
        });
        $('btnGcpSolve').addEventListener('click', () => {
            const entry = getActiveEntry();
            if (!entry) return;
            const aff = Georef.fitMercatorAffineFromGCPs(state.gcpPairs);
            if (!aff.ok) { showToast(aff.error); return; }
            if (!entry.preGcpSnapshot && entry.activeAffine && entry.activeAffine.method === 'sheet_four_corner_affine') {
                entry.preGcpSnapshot = {
                    sheetCode: entry.sheetCode,
                    nudgeOffset: { ...state.nudgeOffset }
                };
            }
            entry.baseAffine = aff;
            entry.activeAffine = Georef.offsetMercatorAffine(aff, 0, 0);
            state.nudgeOffset = { dx: 0, dy: 0 };
            updateNudgeUi();
            renderLayerEntry(entry, false);
            redrawGcpCanvasAndPins();
            updateGcpRestoreButtons();
            saveDraftConfig();
            showToast(`✅ 已套用人工控制點校正（RMSE ${aff.rmseMeters}m；可隨時一鍵還原四角對位）`);
        });
        ['btnRestoreSheetAlignTop', 'btnRestoreSheetAlign', 'btnGcpRestore'].forEach(id => {
            const el = $(id);
            if (el) el.addEventListener('click', restoreToSheetAlignWithNudge);
        });

        // Upgraded Eraser controls
        $('eraserScopeSelect').addEventListener('change', (e) => {
            state.eraserScope = e.target.value;
            saveDraftConfig();
        });
        $('eraserModeSelect').addEventListener('change', (e) => {
            state.eraserDeleteMode = e.target.value;
            saveDraftConfig();
        });
        $('rngEraserSize').addEventListener('input', (e) => {
            state.eraserBrushPx = Number(e.target.value);
            $('eraserSizeVal').textContent = `${state.eraserBrushPx}px`;
            const circle = $('eraserCursorCircle');
            if (circle) circle.setAttribute('r', (Math.max(4, state.eraserBrushPx / 2)).toFixed(1));
        });
        $('btnEraserUndo').addEventListener('click', () => {
            const res = state.eraserHistory.undo();
            refreshAffectedEntries(res.affectedLayerKeys);
            syncEraserControlsUi();
            saveDraftConfig();
        });
        $('btnEraserRedo').addEventListener('click', () => {
            const res = state.eraserHistory.redo();
            refreshAffectedEntries(res.affectedLayerKeys);
            syncEraserControlsUi();
            saveDraftConfig();
        });
        $('btnEraserClear').addEventListener('click', () => {
            const keys = getTargetEntriesForEraser().map(e => e.key);
            const res = state.eraserHistory.clearLayers(state.eraserScope === 'visible' ? keys : null);
            refreshAffectedEntries(res.affectedLayerKeys);
            syncEraserControlsUi();
            saveDraftConfig();
        });
        $('btnEraserDone').addEventListener('click', () => {
            setEraserMode(false);
            state.drawCtrl.setMode('view');
            document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === 'view'));
        });

        // Draw toolbar
        document.querySelectorAll('.tool-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const mode = btn.dataset.mode;
                if (mode === 'eraser') {
                    if (state.layerEntries.size === 0) {
                        showToast('請先載入圖資 PDF 再使用橡皮擦');
                        return;
                    }
                    syncToolButtons('eraser');
                    state.drawCtrl.setMode('view');
                    setRectSelectMode(false);
                    setEraserMode(true);
                } else if (mode === 'select_rect') {
                    syncToolButtons('select_rect');
                    state.drawCtrl.setMode('view');
                    setEraserMode(false);
                    setRectSelectMode(true);
                } else {
                    syncToolButtons(mode);
                    setEraserMode(false);
                    setRectSelectMode(false);
                    state.drawCtrl.setMode(mode);
                }
            });
        });
        $('btnDraftUndo').addEventListener('click', () => state.drawCtrl.undoLastVertex());
        $('btnDraftFinish').addEventListener('click', () => {
            state.drawCtrl.finishDraft();
            document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === 'view'));
        });
        $('btnDraftCancel').addEventListener('click', () => {
            state.drawCtrl.cancelDraft();
            state.drawCtrl.setMode('view');
            document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === 'view'));
        });

        // Feature sheet
        $('btnCloseFs').addEventListener('click', () => state.drawCtrl.select(null));
        $('btnSaveFs').addEventListener('click', () => {
            if (!state.selectedFeature) return;
            state.drawCtrl.updateFeatureProps(state.selectedFeature.id, {
                label: $('fsLabelInput').value.trim(),
                note: $('fsNoteInput').value.trim(),
                color: $('fsColorInput').value
            });
            showToast('已更新圖徵屬性');
        });
        $('btnDeleteFs').addEventListener('click', () => {
            if (!state.selectedFeature) return;
            state.drawCtrl.deleteFeature(state.selectedFeature.id);
            showToast('已刪除圖徵');
        });

        // GeoJSON export/import
        $('btnExportGeoJson').addEventListener('click', () => {
            const active = getActiveEntry();
            const fc = state.drawCtrl.exportGeoJson({
                sheetCode: state.sheetCode,
                overlayCalibration: active && active.activeAffine ? {
                    method: active.activeAffine.method, rmseMeters: active.activeAffine.rmseMeters,
                    pointCount: active.activeAffine.pointCount, gcps: active.activeAffine.gcps
                } : null
            });
            downloadJson(fc, `${state.sheetCode || 'overlay'}-drawing.private.geojson`);
            showToast(`已匯出 GeoJSON（${fc.features.length} 筆圖徵）`);
        });
        $('importGeoJsonInput').addEventListener('change', async (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            try {
                const json = JSON.parse(await file.text());
                const parsed = state.drawCtrl.importGeoJson(json, { merge: true });
                showToast(`已匯入 ${parsed.features.length} 筆 GeoJSON 圖徵`);
            } catch (err) { showToast(`GeoJSON 匯入失敗：${err.message || err}`); }
            e.target.value = '';
        });
        $('btnClearFeatures').addEventListener('click', () => { state.drawCtrl.clearAll(); showToast('已清空所有繪圖圖徵'); });

        // Private Loader Modal
        on('btnOpenPrivate', 'click', () => $('privateModal').classList.remove('hidden'));
        on('btnClosePrivate', 'click', () => $('privateModal').classList.add('hidden'));
        on('privateModal', 'click', (e) => {
            if (e.target === $('privateModal')) $('privateModal').classList.add('hidden');
        });
        on('privateFileInput', 'change', async (e) => {
            const msgs = await importMultipleFiles(e.target.files);
            $('privateFileStatus').textContent = msgs.join('；');
            $('privateModal').classList.add('hidden');
            showToast(msgs[0] || '載入完成');
            e.target.value = '';
        });

        on('btnLoadPrivateUrl', 'click', async () => {
            const url = $('privateUrlInput').value.trim();
            const authType = $('privateAuthType').value;
            const token = $('privateTokenInput').value;
            if (token) Loader.setSessionToken('overlay-url', token);
            const res = await Loader.fetchPrivateResource(url, { authType, token, scope: 'overlay-url', responseType: 'json' });
            if (!res.ok) { $('privateUrlStatus').textContent = `❌ ${res.error}`; return; }
            try {
                if (res.data && (res.data.type === 'FeatureCollection' || res.data.type === 'Feature')) {
                    const parsed = state.drawCtrl.importGeoJson(res.data, { merge: false });
                    $('privateUrlStatus').textContent = `✅ 已載入 ${parsed.features.length} 筆 GeoJSON`;
                } else {
                    const sc = (res.data && res.data.sheetCode) ? String(res.data.sheetCode).toUpperCase() : 'B5989';
                    const tid = (res.data && res.data.themeId) || 'conduit';
                    const hadCfg = applyConfigObject(res.data, Catalog.makeLayerKey(sc, tid));
                    if (res.data && res.data.pdfRef) {
                        const pdfUrl = Loader.resolveRelativeAssetUrl(res.data.pdfRef, url);
                        const pdfRes = await Loader.fetchPrivateResource(pdfUrl, { authType, scope: 'overlay-url', responseType: 'arrayBuffer' });
                        if (!pdfRes.ok) throw new Error(pdfRes.error);
                        await loadPdfArrayBuffer(pdfRes.data, Loader.basenameOf(pdfUrl), sc, hadCfg, tid, res.data.pdfRef);
                    }
                    $('privateUrlStatus').textContent = '✅ 已載入私人設定與圖資';
                }
                $('privateModal').classList.add('hidden');
            } catch (err) { $('privateUrlStatus').textContent = `❌ ${err.message || err}`; }
        });
        on('btnClearToken', 'click', () => {
            Loader.clearSessionToken(); $('privateTokenInput').value = ''; showToast('已清除記憶體權杖');
        });

        // Escape closes modals or exits eraser / rect-select mode back to view
        window.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            const bm = $('batchModal');
            const pm = $('privateModal');
            if (bm && !bm.classList.contains('hidden')) {
                bm.classList.add('hidden');
                return;
            }
            if (pm && !pm.classList.contains('hidden')) {
                pm.classList.add('hidden');
                return;
            }
            if (state.eraserMode) {
                setEraserMode(false);
                if (state.drawCtrl) state.drawCtrl.setMode('view');
                syncToolButtons('view');
                return;
            }
            if (state.rectSelectMode) {
                setRectSelectMode(false);
                if (state.drawCtrl) state.drawCtrl.setMode('view');
                syncToolButtons('view');
            }
        });
    }

    async function init() {
        const theme = document.documentElement.getAttribute('data-theme') || 'dark';
        if ($('btnThemeToggle')) $('btnThemeToggle').textContent = theme === 'dark' ? '☀️' : '🌙';
        if (window.innerWidth <= 640 && $('overlayPanel')) {
            $('overlayPanel').classList.add('hidden');
        }
        initMap();
        bindEvents();
        renderThemeLayerList();
        renderSelectedSheetHighlights();
        syncActiveQuickControls();
        syncEraserControlsUi();
        setMaxSheetsPerBatch(state.maxSheetsPerBatch, false);
        setGridWeightScale(state.gridWeightScale, false);
        updateNudgeUi();
        const loaded = await tryLoadPrivateFromQuery();
        if (!loaded) {
            state.sheetCode = 'B5989';
            $('sheetCodeInput').value = 'B5989';
            renderSheetGridOverlay('B5989');
        }
    }

    init();
}());
