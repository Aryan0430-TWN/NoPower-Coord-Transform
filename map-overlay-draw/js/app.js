/* app.js - NoPower 公司圖資 PDF 疊圖（純向量 SVG / 高解析點陣 + 線條粗細 + 非破壞性橡皮擦 + GeoJSON 繪圖） */
(function () {
    'use strict';

    const Georef = window.OverlayGeoref;
    const EraserMod = window.OverlayEraser;
    const DrawMod = window.OverlayDrawManager;
    const Loader = window.OverlayPrivateLoader;
    const PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const PREVIEW_MAX_DIM = 2200;
    const BASEMAP_STORAGE_KEY = 'nopower_overlay_basemap';
    const CARTO_KEY_STORAGE_KEY = 'nopower_overlay_carto_key';
    const LIGHT_BASEMAP_KEYS = new Set(['emap_gray', 'osm_light', 'esri_gray', 'positron', 'positron_nolabels']);

    function getHighResRasterDim() {
        const isMobile = typeof window !== 'undefined' && (window.innerWidth < 768 || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent || ''));
        return isMobile ? 4096 : 6000;
    }

    const state = {
        map: null,
        baseLayers: {},
        activeBaseKey: 'emap_gray',
        gridGroup: null,
        gcpPinGroup: null,
        overlayLayer: null,
        overlaySvgEl: null,
        overlayBounds: null,
        activeRenderMode: 'none', // 'vector_svg' | 'raster'
        // Source PDF state
        pdfDoc: null,
        pdfRefName: null,
        pdfName: null,
        sheetCode: null,
        sourceCanvas: null,       // preview canvas (<=2200px) for GCP picker
        highResCanvas: null,      // on-demand high-res canvas (6000px / 4096px)
        vectorData: null,
        detectedGrid: null,
        activeAffine: null,
        // Options
        renderMode: 'auto',       // 'auto' | 'vector_svg' | 'raster'
        pdfVisible: true,
        opacity: 0.85,
        strokeWidthScale: 1.0,
        transparentWhite: true,
        invertForDarkMap: false,
        cropInnerGrid: true,
        showGrid: true,
        // Eraser
        eraserMode: false,
        eraserBrushPx: 18,
        eraserState: EraserMod.createEraserState([]),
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

    function getDraftStorageKey(sheetCode) {
        return `nopower_overlay_cfg_${String(sheetCode || 'default').toUpperCase()}`;
    }

    function saveDraftConfig() {
        if (!state.sheetCode) return;
        try {
            localStorage.setItem(getDraftStorageKey(state.sheetCode), JSON.stringify({
                sheetCode: state.sheetCode,
                renderMode: state.renderMode,
                opacity: state.opacity,
                strokeWidthScale: state.strokeWidthScale,
                transparentWhite: state.transparentWhite,
                invertForDarkMap: state.invertForDarkMap,
                cropInnerGrid: state.cropInnerGrid,
                basemap: state.activeBaseKey,
                eraserStrokes: state.eraserState.getStrokes()
            }));
        } catch (e) { /* ignore quota */ }
    }

    function restoreDraftConfigIfPresent(sheetCode) {
        try {
            const raw = localStorage.getItem(getDraftStorageKey(sheetCode));
            if (!raw) return;
            const cfg = JSON.parse(raw);
            if (typeof cfg.strokeWidthScale === 'number') applyStrokeWidthUi(cfg.strokeWidthScale);
            if (typeof cfg.renderMode === 'string') {
                state.renderMode = cfg.renderMode;
                $('renderModeSelect').value = cfg.renderMode;
            }
            if (Array.isArray(cfg.eraserStrokes) && cfg.eraserStrokes.length > 0) {
                state.eraserState.loadStrokes(cfg.eraserStrokes);
            }
        } catch (e) { /* ignore */ }
    }

    function applyStrokeWidthUi(scale) {
        const v = Math.max(0.5, Math.min(3.0, Number(scale) || 1.0));
        state.strokeWidthScale = Number(v.toFixed(1));
        $('rngStrokeWidth').value = String(state.strokeWidthScale);
        $('strokeWidthVal').textContent = `${state.strokeWidthScale.toFixed(1)}x`;
    }

    function updateEraserUi() {
        const count = state.eraserState.getStrokes().length;
        $('eraserCountBadge').textContent = `${count} 筆`;
        $('btnEraserUndo').disabled = !state.eraserState.canUndo();
        $('btnEraserRedo').disabled = !state.eraserState.canRedo();
    }

    function refreshLiveSvgStyles() {
        if (state.activeRenderMode !== 'vector_svg' || !state.overlaySvgEl) return false;
        const paths = state.overlaySvgEl.querySelectorAll('path[data-base-width]');
        paths.forEach(p => {
            const baseW = parseFloat(p.getAttribute('data-base-width')) || 0.5;
            const baseCol = p.getAttribute('data-base-stroke') || '#000000';
            p.setAttribute('stroke-width', Math.max(0.25, baseW * state.strokeWidthScale).toFixed(2));
            p.setAttribute('stroke', state.invertForDarkMap ? '#38bdf8' : baseCol);
        });
        return true;
    }

    function refreshLiveSvgEraserMask() {
        if (state.activeRenderMode !== 'vector_svg' || !state.overlaySvgEl) return false;
        const maskGrp = state.overlaySvgEl.querySelector('#eraserMaskStrokes');
        if (!maskGrp) return false;
        const all = state.eraserState.getAllRenderStrokes();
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
        return true;
    }

    function getStoredCartoKey() {
        try {
            return String(localStorage.getItem(CARTO_KEY_STORAGE_KEY) || '').trim();
        } catch (e) {
            return '';
        }
    }

    function buildCartoTileUrl(style) {
        const base = `https://{s}.basemaps.cartocdn.com/${style}/{z}/{x}/{y}{r}.png`;
        const key = getStoredCartoKey();
        return key ? `${base}?key=${encodeURIComponent(key)}` : base;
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
        const cartoRow = $('cartoKeyRow');
        if (cartoRow) cartoRow.classList.toggle('hidden', key !== 'positron' && key !== 'positron_nolabels');
        if (persist) {
            try { localStorage.setItem(BASEMAP_STORAGE_KEY, key); } catch (e) { /* ignore */ }
        }
    }

    function initMap() {
        const map = L.map('leafletMap', {
            center: [25.2589, 121.4808],
            zoom: 16,
            maxZoom: 21,
            zoomControl: true
        });
        state.baseLayers = {
            emap_gray: L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP01/default/GoogleMapsCompatible/{z}/{y}/{x}', {
                attribution: '© 內政部國土測繪中心', maxZoom: 21, maxNativeZoom: 20
            }),
            osm_light: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '© OpenStreetMap contributors', className: 'tile-muted-light', maxZoom: 21, maxNativeZoom: 19
            }),
            esri_gray: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
                attribution: '© Esri, HERE, Garmin, © OpenStreetMap contributors', maxZoom: 21, maxNativeZoom: 16
            }),
            positron: L.tileLayer(buildCartoTileUrl('light_all'), {
                attribution: '© OpenStreetMap contributors © CARTO', subdomains: 'abcd', maxZoom: 21, maxNativeZoom: 20
            }),
            positron_nolabels: L.tileLayer(buildCartoTileUrl('light_nolabels'), {
                attribution: '© OpenStreetMap contributors © CARTO', subdomains: 'abcd', maxZoom: 21, maxNativeZoom: 20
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
            ghyb: L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
                attribution: '© Google Maps', maxZoom: 21, maxNativeZoom: 20
            }),
            osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '© OpenStreetMap contributors', maxZoom: 21, maxNativeZoom: 19
            })
        };
        state.map = map;
        const keyInput = $('cartoApiKeyInput');
        if (keyInput) keyInput.value = getStoredCartoKey();
        let savedBasemap = null;
        try { savedBasemap = localStorage.getItem(BASEMAP_STORAGE_KEY); } catch (e) { /* ignore */ }
        const initialKey = (savedBasemap && state.baseLayers[savedBasemap]) ? savedBasemap : 'emap_gray';
        setActiveBasemap(initialKey, false);
        state.gridGroup = L.layerGroup().addTo(map);
        state.gcpPinGroup = L.layerGroup().addTo(map);

        state.drawCtrl = DrawMod.createLeafletDrawController(map, {
            shouldInterceptMapClick: (e) => {
                if (state.eraserMode) return true;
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

        bindEraserCanvasEvents(map.getContainer());
    }

    function clientPointToPdfPixel(clientX, clientY) {
        if (!state.map || !state.activeAffine || !state.activeAffine.ok) return null;
        const rect = state.map.getContainer().getBoundingClientRect();
        const pt = L.point(clientX - rect.left, clientY - rect.top);
        const ll = state.map.containerPointToLatLng(pt);
        const pix = Georef.wgs84ToPixel(ll.lat, ll.lng, state.activeAffine);
        return pix ? { ...pix, lat: ll.lat } : null;
    }

    function bindEraserCanvasEvents(container) {
        let isErasing = false;

        const startAt = (clientX, clientY) => {
            if (!state.eraserMode || !state.activeAffine) return;
            const hit = clientPointToPdfPixel(clientX, clientY);
            if (!hit) return;
            const rPdf = EraserMod.screenRadiusPxToPdfRadius(
                state.eraserBrushPx / 2,
                state.map.getZoom(),
                hit.lat,
                state.activeAffine
            );
            state.eraserState.beginStroke(hit.px, hit.py, rPdf);
            isErasing = true;
            if (!refreshLiveSvgEraserMask()) applyOverlay(false);
        };

        const moveAt = (clientX, clientY) => {
            if (!isErasing || !state.eraserMode) return;
            const hit = clientPointToPdfPixel(clientX, clientY);
            if (!hit) return;
            if (state.eraserState.appendPoint(hit.px, hit.py)) {
                if (state.activeRenderMode === 'vector_svg') refreshLiveSvgEraserMask();
            }
        };

        const finishErase = () => {
            if (!isErasing) return;
            isErasing = false;
            state.eraserState.endStroke();
            updateEraserUi();
            if (state.activeRenderMode === 'vector_svg') refreshLiveSvgEraserMask();
            else applyOverlay(false);
            saveDraftConfig();
        };

        // Mouse
        container.addEventListener('mousedown', (e) => {
            if (!state.eraserMode || e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            startAt(e.clientX, e.clientY);
        }, true);
        window.addEventListener('mousemove', (e) => {
            if (isErasing) {
                e.preventDefault();
                moveAt(e.clientX, e.clientY);
            }
        });
        window.addEventListener('mouseup', finishErase);

        // Touch (1 finger erases; 2 fingers cancel active erase so pinch-zoom still works!)
        container.addEventListener('touchstart', (e) => {
            if (!state.eraserMode) return;
            if (e.touches.length >= 2) {
                isErasing = false;
                state.eraserState.cancelActiveStroke();
                refreshLiveSvgEraserMask();
                return;
            }
            if (e.touches.length === 1) {
                e.preventDefault();
                startAt(e.touches[0].clientX, e.touches[0].clientY);
            }
        }, { passive: false, capture: true });
        container.addEventListener('touchmove', (e) => {
            if (!state.eraserMode || !isErasing) return;
            if (e.touches.length >= 2) {
                isErasing = false;
                state.eraserState.cancelActiveStroke();
                refreshLiveSvgEraserMask();
                return;
            }
            e.preventDefault();
            moveAt(e.touches[0].clientX, e.touches[0].clientY);
        }, { passive: false, capture: true });
        container.addEventListener('touchend', finishErase);
        container.addEventListener('touchcancel', finishErase);
    }

    function setEraserMode(enabled) {
        state.eraserMode = Boolean(enabled);
        $('eraserBar').classList.toggle('hidden', !state.eraserMode);
        if (state.eraserMode) {
            state.map.dragging.disable();
            state.map.getContainer().style.cursor = 'cell';
            $('draftBar').classList.add('hidden');
            updateEraserUi();
        } else {
            state.map.dragging.enable();
            if (state.drawCtrl.getMode() === 'view') state.map.getContainer().style.cursor = '';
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
        if (!state.showGrid || !sheetCode) return;
        const b = Georef.getTaipowerSheetBounds(sheetCode);
        if (!b) return;
        const c = b.corners;
        L.polygon([[c.SW.lat, c.SW.lng], [c.SE.lat, c.SE.lng], [c.NE.lat, c.NE.lng], [c.NW.lat, c.NW.lng]], {
            color: '#ef4444', weight: 2.2, opacity: 0.85, fill: false, interactive: false
        }).addTo(state.gridGroup);

        const { minX, minY, maxX, maxY } = b.twd67Bounds;
        for (let i = 1; i < 8; i++) {
            const x = minX + i * 100;
            const p0 = Georef.twd67ToWgs84(x, minY), p1 = Georef.twd67ToWgs84(x, maxY);
            L.polyline([[p0.lat, p0.lng], [p1.lat, p1.lng]], { color: '#ef4444', weight: 1, opacity: 0.42, dashArray: '4 4', interactive: false }).addTo(state.gridGroup);
        }
        for (let j = 1; j < 5; j++) {
            const y = minY + j * 100;
            const p0 = Georef.twd67ToWgs84(minX, y), p1 = Georef.twd67ToWgs84(maxX, y);
            L.polyline([[p0.lat, p0.lng], [p1.lat, p1.lng]], { color: '#ef4444', weight: 1, opacity: 0.42, dashArray: '4 4', interactive: false }).addTo(state.gridGroup);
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

    function shouldUseVectorSvg() {
        const hasVec = state.vectorData && state.vectorData.totalSegments > 0;
        if (state.renderMode === 'vector_svg') return Boolean(hasVec);
        if (state.renderMode === 'raster') return false;
        // Auto mode: prefer crisp vector SVG whenever PDF is pure vector (no raster images / text layers)
        return Boolean(hasVec && !state.vectorData.hasImages && !state.vectorData.hasText);
    }

    async function ensureHighResRasterCanvas() {
        if (state.highResCanvas) return state.highResCanvas;
        if (!state.pdfDoc) return state.sourceCanvas;
        const page = await state.pdfDoc.getPage(1);
        const baseVp = page.getViewport({ scale: 1 });
        const targetDim = getHighResRasterDim();
        const scale = targetDim / Math.max(baseVp.width, baseVp.height);
        const vp = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(vp.width);
        canvas.height = Math.round(vp.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        state.highResCanvas = canvas;
        return canvas;
    }

    async function applyOverlay(fitMap) {
        if (!state.activeAffine || !state.activeAffine.ok) return;

        const useCrop = state.cropInnerGrid && state.detectedGrid && state.detectedGrid.detected &&
            state.activeAffine.method === 'sheet_four_corner_affine';
        const cropBounds = useCrop
            ? state.detectedGrid.pixelBounds
            : { xMin: 0, yMin: 0, xMax: state.sourceCanvas.width, yMax: state.sourceCanvas.height };

        if (state.overlayLayer) {
            state.map.removeLayer(state.overlayLayer);
            state.overlayLayer = null;
            state.overlaySvgEl = null;
        }

        const useSvg = shouldUseVectorSvg();
        let modeDesc = '';
        if (useSvg) {
            const built = Georef.buildVectorSvgElement(state.vectorData, state.activeAffine, {
                cropBounds: useCrop ? cropBounds : null,
                strokeWidthScale: state.strokeWidthScale,
                invertForDarkMap: state.invertForDarkMap,
                eraserStrokes: state.eraserState.getAllRenderStrokes(),
                maxOutputDim: 2400
            });
            state.overlaySvgEl = built.svgEl;
            state.overlayBounds = built.wgs84Bounds;
            state.activeRenderMode = 'vector_svg';
            state.overlayLayer = L.svgOverlay(built.svgEl, built.wgs84Bounds, {
                opacity: state.pdfVisible ? state.opacity : 0,
                interactive: false,
                zIndex: 200
            });
            modeDesc = `純向量 SVG（無限清晰 · ${state.vectorData.totalPaths} 路徑）`;
        } else {
            setBadge('高解析渲染中…', 'badge-warn');
            const hiCanvas = await ensureHighResRasterCanvas();
            const ratioX = hiCanvas.width / state.sourceCanvas.width;
            const ratioY = hiCanvas.height / state.sourceCanvas.height;
            const scaledCrop = {
                xMin: cropBounds.xMin * ratioX, yMin: cropBounds.yMin * ratioY,
                xMax: cropBounds.xMax * ratioX, yMax: cropBounds.yMax * ratioY
            };
            const scaledAff = {
                ...state.activeAffine,
                matrix: {
                    a: state.activeAffine.matrix.a / ratioX,
                    b: state.activeAffine.matrix.b / ratioY,
                    c: state.activeAffine.matrix.c,
                    d: state.activeAffine.matrix.d / ratioX,
                    e: state.activeAffine.matrix.e / ratioY,
                    f: state.activeAffine.matrix.f
                }
            };
            const scaledStrokes = state.eraserState.getAllRenderStrokes().map(s => ({
                radius: s.radius * ratioX,
                points: s.points.map(p => [p[0] * ratioX, p[1] * ratioY])
            }));
            const warped = Georef.warpCanvasToLeafletOverlay(hiCanvas, scaledAff, {
                cropBounds: scaledCrop,
                transparentWhite: state.transparentWhite,
                invertForDarkMap: state.invertForDarkMap,
                strokeWidthScale: state.strokeWidthScale,
                eraserStrokes: scaledStrokes,
                maxOutputDim: getHighResRasterDim()
            });
            state.overlayBounds = warped.wgs84Bounds;
            state.activeRenderMode = 'raster';
            state.overlayLayer = L.imageOverlay(warped.canvas.toDataURL('image/png'), warped.wgs84Bounds, {
                opacity: state.pdfVisible ? state.opacity : 0,
                interactive: false,
                zIndex: 200
            });
            modeDesc = `高解析點陣（${warped.width}×${warped.height}px）`;
        }

        if (state.pdfVisible) state.overlayLayer.addTo(state.map);
        renderSheetGridOverlay(state.sheetCode);
        if (fitMap && state.overlayBounds) {
            state.map.fitBounds(state.overlayBounds, { padding: [36, 36], maxZoom: 19 });
        }

        const alignLabel = state.activeAffine.method === 'sheet_four_corner_affine'
            ? `${state.sheetCode} 四角對位${useCrop ? '（已裁切8×5）' : '（全頁）'}`
            : `人工 ${state.activeAffine.pointCount} 點仿射`;
        $('alignInfoText').textContent = `${alignLabel} · RMSE ${state.activeAffine.rmseMeters} m · ${modeDesc}`;
        setBadge(useSvg ? `${state.sheetCode || 'PDF'} · SVG 銳利` : `${state.sheetCode || 'PDF'} · 點陣`, 'badge-ok');
    }

    function alignToSheetCode(sheetCode, fitMap) {
        const code = String(sheetCode || '').trim().toUpperCase();
        const bounds = Georef.getTaipowerSheetBounds(code);
        if (!bounds) { showToast('無效的台電 5 碼圖號（例：B5989）'); return false; }
        state.sheetCode = code;
        $('sheetCodeInput').value = code;
        renderSheetGridOverlay(code);

        if (!state.sourceCanvas) {
            state.map.fitBounds([[bounds.corners.SW.lat, bounds.corners.SW.lng], [bounds.corners.NE.lat, bounds.corners.NE.lng]], { padding: [30, 30] });
            return true;
        }
        const pixBounds = (state.detectedGrid && state.detectedGrid.detected && state.cropInnerGrid)
            ? state.detectedGrid.pixelBounds
            : { xMin: 0, yMin: 0, xMax: state.sourceCanvas.width, yMax: state.sourceCanvas.height };
        const gcps = Georef.buildSheetFourCornerGCPs(code, pixBounds);
        const aff = Georef.fitMercatorAffineFromGCPs(gcps);
        if (!aff.ok) { showToast(aff.error); return false; }
        state.activeAffine = aff;
        applyOverlay(fitMap);
        return true;
    }

    async function loadPdfArrayBuffer(buf, fileName, explicitSheetCode, preserveConfig) {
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

        state.pdfDoc = pdfDoc;
        state.pdfName = fileName || 'map.pdf';
        state.pdfRefName = state.pdfRefName || state.pdfName;
        state.sourceCanvas = canvas;
        state.highResCanvas = null;
        state.vectorData = vectorData;
        state.detectedGrid = detected;
        state.gcpPairs = [];
        state.gcpPendingPx = null;

        const inferredSheet = explicitSheetCode || Georef.parseSheetCodeFromFilename(fileName) || state.sheetCode || 'B5989';
        if (!preserveConfig) restoreDraftConfigIfPresent(inferredSheet);

        const vecInfo = vectorData && vectorData.totalSegments > 0
            ? `${vectorData.totalPaths} 路徑 / ${vectorData.totalSegments} 線段`
            : `${canvas.width}×${canvas.height}px`;
        $('subStatusText').textContent = `${state.pdfName} · ${vecInfo} · ${detected.detected ? '已偵測 8×5 內框' : '未偵測到 8×5 內框'}`;
        updateEraserUi();
        alignToSheetCode(inferredSheet, true);
        redrawGcpCanvasAndPins();
        return { detected, vectorData, sheetCode: inferredSheet };
    }

    function redrawGcpCanvasAndPins() {
        const canvas = $('gcpPdfCanvas');
        if (canvas && state.sourceCanvas) {
            canvas.width = state.sourceCanvas.width;
            canvas.height = state.sourceCanvas.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(state.sourceCanvas, 0, 0);
            if (state.detectedGrid && state.detectedGrid.detected) {
                const b = state.detectedGrid.pixelBounds;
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
        $('gcpRmseBadge').textContent = state.activeAffine && state.activeAffine.method === 'manual_gcp_affine'
            ? `${state.gcpPairs.length} 點 · RMSE ${state.activeAffine.rmseMeters}m`
            : `${state.gcpPairs.length} 點`;
        $('gcpList').innerHTML = state.gcpPairs.map((p, idx) => {
            const res = state.activeAffine?.residuals?.[idx];
            return `<div class="gcp-row"><span><b>P${idx + 1}</b> (${Math.round(p.px)},${Math.round(p.py)}) ↔ ${p.lat.toFixed(5)},${p.lng.toFixed(5)}${res ? ` · 誤差 ${res.errorMeters}m` : ''}</span><button type="button" class="mini-btn js-del-gcp" data-idx="${idx}">✕</button></div>`;
        }).join('');
        $('gcpList').querySelectorAll('.js-del-gcp').forEach(b => b.addEventListener('click', () => {
            state.gcpPairs.splice(Number(b.dataset.idx), 1);
            redrawGcpCanvasAndPins();
        }));
    }

    function applyConfigObject(cfg) {
        if (!cfg || typeof cfg !== 'object') return false;
        let hasCfg = false;
        if (typeof cfg.opacity === 'number') {
            state.opacity = Math.max(0, Math.min(1, cfg.opacity));
            $('rngOpacity').value = String(Math.round(state.opacity * 100));
            $('opacityVal').textContent = `${Math.round(state.opacity * 100)}%`;
            hasCfg = true;
        }
        if (typeof cfg.strokeWidthScale === 'number') {
            applyStrokeWidthUi(cfg.strokeWidthScale);
            hasCfg = true;
        }
        if (typeof cfg.renderMode === 'string') {
            state.renderMode = cfg.renderMode;
            $('renderModeSelect').value = cfg.renderMode;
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
        if (typeof cfg.cropInnerGrid === 'boolean') {
            state.cropInnerGrid = cfg.cropInnerGrid;
            $('chkCropGrid').checked = cfg.cropInnerGrid;
            hasCfg = true;
        }
        if (typeof cfg.basemap === 'string' && state.baseLayers[cfg.basemap]) {
            setActiveBasemap(cfg.basemap, false);
            hasCfg = true;
        }
        if (Array.isArray(cfg.eraserStrokes)) {
            state.eraserState.loadStrokes(cfg.eraserStrokes);
            updateEraserUi();
            hasCfg = true;
        }
        if (cfg.sheetCode) {
            state.sheetCode = String(cfg.sheetCode).toUpperCase();
            $('sheetCodeInput').value = state.sheetCode;
        }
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
                if (parsed.metadata?.sheetCode) alignToSheetCode(parsed.metadata.sheetCode, true);
                showToast(`已載入 ${parsed.features.length} 筆私人 GeoJSON 圖徵`);
                return true;
            }
            const hadExplicit = applyConfigObject(json);
            if (json.pdfRef) {
                state.pdfRefName = json.pdfRef;
                const pdfUrl = Loader.resolveRelativeAssetUrl(json.pdfRef, rel);
                const pdfResp = await fetch(pdfUrl);
                if (!pdfResp.ok) throw new Error(`無法載入 ${pdfUrl} (HTTP ${pdfResp.status})`);
                await loadPdfArrayBuffer(await pdfResp.arrayBuffer(), Loader.basenameOf(pdfUrl), json.sheetCode, hadExplicit);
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

        $('btnTogglePanel').addEventListener('click', () => $('overlayPanel').classList.toggle('hidden'));

        $('chkPdfVisible').addEventListener('change', (e) => {
            state.pdfVisible = e.target.checked;
            if (state.overlayLayer) {
                if (state.pdfVisible) { state.overlayLayer.addTo(state.map); state.overlayLayer.setOpacity(state.opacity); }
                else state.map.removeLayer(state.overlayLayer);
            }
        });

        $('rngOpacity').addEventListener('input', (e) => {
            state.opacity = Number(e.target.value) / 100;
            $('opacityVal').textContent = `${e.target.value}%`;
            if (state.overlayLayer && state.pdfVisible) state.overlayLayer.setOpacity(state.opacity);
            saveDraftConfig();
        });

        $('rngStrokeWidth').addEventListener('input', (e) => {
            applyStrokeWidthUi(Number(e.target.value));
            if (!refreshLiveSvgStyles()) applyOverlay(false);
            saveDraftConfig();
        });

        document.querySelectorAll('.js-sw-preset').forEach(btn => {
            btn.addEventListener('click', () => {
                applyStrokeWidthUi(Number(btn.dataset.scale));
                if (!refreshLiveSvgStyles()) applyOverlay(false);
                saveDraftConfig();
            });
        });

        $('renderModeSelect').addEventListener('change', (e) => {
            state.renderMode = e.target.value;
            applyOverlay(false);
            saveDraftConfig();
        });

        $('btnExportConfig').addEventListener('click', () => {
            const cfg = {
                sheetCode: state.sheetCode,
                pdfRef: state.pdfRefName || state.pdfName,
                renderMode: state.renderMode,
                cropInnerGrid: state.cropInnerGrid,
                opacity: state.opacity,
                strokeWidthScale: state.strokeWidthScale,
                transparentWhite: state.transparentWhite,
                invertForDarkMap: state.invertForDarkMap,
                basemap: state.activeBaseKey,
                eraserStrokes: state.eraserState.getStrokes(),
                manualGcps: state.activeAffine && state.activeAffine.method === 'manual_gcp_affine' ? state.activeAffine.gcps : []
            };
            downloadJson(cfg, `${(state.sheetCode || 'overlay').toLowerCase()}-overlay.private.json`);
            showToast(`已匯出疊圖設定（含 ${cfg.eraserStrokes.length} 筆橡皮擦遮罩）`);
        });

        $('chkTransparentWhite').addEventListener('change', (e) => {
            state.transparentWhite = e.target.checked;
            if (state.activeRenderMode !== 'vector_svg') applyOverlay(false);
            saveDraftConfig();
        });

        $('chkInvertDark').addEventListener('change', (e) => {
            state.invertForDarkMap = e.target.checked;
            if (!refreshLiveSvgStyles()) applyOverlay(false);
            saveDraftConfig();
        });

        $('chkCropGrid').addEventListener('change', (e) => {
            state.cropInnerGrid = e.target.checked;
            if (state.sheetCode && (!state.activeAffine || state.activeAffine.method === 'sheet_four_corner_affine')) {
                alignToSheetCode(state.sheetCode, false);
            }
            saveDraftConfig();
        });

        $('chkShowGrid').addEventListener('change', (e) => {
            state.showGrid = e.target.checked;
            renderSheetGridOverlay(state.sheetCode);
        });

        $('btnApplySheet').addEventListener('click', () => alignToSheetCode($('sheetCodeInput').value, true));
        $('btnFitOverlay').addEventListener('click', () => {
            if (state.overlayBounds) state.map.fitBounds(state.overlayBounds, { padding: [36, 36], maxZoom: 19 });
            else if (state.sheetCode) alignToSheetCode(state.sheetCode, true);
        });

        $('basemapSelect').addEventListener('change', (e) => {
            setActiveBasemap(e.target.value, true);
            saveDraftConfig();
        });

        const btnSaveCartoKey = $('btnSaveCartoKey');
        if (btnSaveCartoKey) {
            btnSaveCartoKey.addEventListener('click', () => {
                const key = String($('cartoApiKeyInput').value || '').trim();
                try {
                    if (key) localStorage.setItem(CARTO_KEY_STORAGE_KEY, key);
                    else localStorage.removeItem(CARTO_KEY_STORAGE_KEY);
                } catch (e) { /* ignore */ }
                state.baseLayers.positron.setUrl(buildCartoTileUrl('light_all'));
                state.baseLayers.positron_nolabels.setUrl(buildCartoTileUrl('light_nolabels'));
                showToast(key ? '已套用 CARTO API Key' : '已清除 CARTO API Key');
            });
        }

        // GCP drawer
        $('btnStartGcp').addEventListener('click', () => {
            if (!state.sourceCanvas) { showToast('請先從「🔒 私人載入」匯入 PDF 圖資'); return; }
            setEraserMode(false);
            state.gcpMode = true;
            state.gcpPendingPx = null;
            $('gcpDrawer').classList.remove('hidden');
            redrawGcpCanvasAndPins();
        });
        $('btnGcpDone').addEventListener('click', () => {
            state.gcpMode = false;
            state.gcpPendingPx = null;
            $('gcpDrawer').classList.add('hidden');
        });
        $('btnGcpClear').addEventListener('click', () => {
            state.gcpPairs = []; state.gcpPendingPx = null; redrawGcpCanvasAndPins();
        });
        $('gcpPdfCanvas').addEventListener('click', (e) => {
            if (!state.sourceCanvas) return;
            const c = $('gcpPdfCanvas');
            const rect = c.getBoundingClientRect();
            const px = (e.clientX - rect.left) * (c.width / rect.width);
            const py = (e.clientY - rect.top) * (c.height / rect.height);
            state.gcpPendingPx = { px, py };
            $('gcpStepHint').textContent = `已選 PDF 點 (${Math.round(px)}, ${Math.round(py)})，請接著在地圖上點選對應位置。`;
            redrawGcpCanvasAndPins();
        });
        $('btnGcpSolve').addEventListener('click', () => {
            const aff = Georef.fitMercatorAffineFromGCPs(state.gcpPairs);
            if (!aff.ok) { showToast(aff.error); return; }
            state.activeAffine = aff;
            applyOverlay(false);
            redrawGcpCanvasAndPins();
            showToast(`✅ 仿射校正完成（${aff.pointCount} 點，RMSE ${aff.rmseMeters}m）`);
        });

        // Eraser controls
        $('rngEraserSize').addEventListener('input', (e) => {
            state.eraserBrushPx = Number(e.target.value);
            $('eraserSizeVal').textContent = `${state.eraserBrushPx}px`;
        });
        $('btnEraserUndo').addEventListener('click', () => {
            state.eraserState.undo();
            updateEraserUi();
            if (!refreshLiveSvgEraserMask()) applyOverlay(false);
            saveDraftConfig();
        });
        $('btnEraserRedo').addEventListener('click', () => {
            state.eraserState.redo();
            updateEraserUi();
            if (!refreshLiveSvgEraserMask()) applyOverlay(false);
            saveDraftConfig();
        });
        $('btnEraserClear').addEventListener('click', () => {
            state.eraserState.clear();
            updateEraserUi();
            if (!refreshLiveSvgEraserMask()) applyOverlay(false);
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
                document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b === btn));
                if (mode === 'eraser') {
                    if (!state.activeAffine) { showToast('請先載入圖資 PDF 再使用橡皮擦'); return; }
                    state.drawCtrl.setMode('view');
                    setEraserMode(true);
                } else {
                    setEraserMode(false);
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
            const fc = state.drawCtrl.exportGeoJson({
                sheetCode: state.sheetCode,
                overlayCalibration: state.activeAffine ? {
                    method: state.activeAffine.method, rmseMeters: state.activeAffine.rmseMeters,
                    pointCount: state.activeAffine.pointCount, gcps: state.activeAffine.gcps
                } : null
            });
            downloadJson(fc, `${state.sheetCode || 'overlay'}-drawing.private.geojson`);
            showToast(`已匯出 GeoJSON（${fc.features.length} 筆圖徵）`);
        });
        $('importGeoJsonInput').addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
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
        $('btnOpenPrivate').addEventListener('click', () => $('privateModal').classList.remove('hidden'));
        $('btnClosePrivate').addEventListener('click', () => $('privateModal').classList.add('hidden'));
        $('privateFileInput').addEventListener('change', async (e) => {
            const files = Array.from(e.target.files || []);
            if (!files.length) return;
            const msgs = [];
            for (const f of files) {
                try {
                    if (f.name.toLowerCase().endsWith('.pdf')) {
                        const res = await loadPdfArrayBuffer(await f.arrayBuffer(), f.name);
                        msgs.push(`已載入 ${f.name}（${res.sheetCode}）`);
                    } else if (/\.(geojson|json)$/i.test(f.name)) {
                        const parsed = JSON.parse(await f.text());
                        if (parsed.type === 'FeatureCollection' || parsed.type === 'Feature') {
                            const r = state.drawCtrl.importGeoJson(parsed, { merge: true });
                            msgs.push(`已匯入 ${r.features.length} 筆圖徵`);
                        } else if (applyConfigObject(parsed)) {
                            applyOverlay(false);
                            msgs.push(`已套用私人設定檔 ${f.name}`);
                        }
                    }
                } catch (err) { msgs.push(`${f.name} 失敗：${err.message || err}`); }
            }
            $('privateFileStatus').textContent = msgs.join('；');
            $('privateModal').classList.add('hidden');
            showToast(msgs[0] || '載入完成');
            e.target.value = '';
        });

        $('btnLoadPrivateUrl').addEventListener('click', async () => {
            const url = $('privateUrlInput').value.trim();
            const authType = $('privateAuthType').value;
            const token = $('privateTokenInput').value;
            if (token) Loader.setSessionToken('overlay-url', token);
            const res = await Loader.fetchPrivateResource(url, { authType, token, scope: 'overlay-url', responseType: 'json' });
            if (!res.ok) { $('privateUrlStatus').textContent = `❌ ${res.error}`; return; }
            try {
                if (res.data?.type === 'FeatureCollection' || res.data?.type === 'Feature') {
                    const parsed = state.drawCtrl.importGeoJson(res.data, { merge: false });
                    $('privateUrlStatus').textContent = `✅ 已載入 ${parsed.features.length} 筆 GeoJSON`;
                } else {
                    const hadCfg = applyConfigObject(res.data);
                    if (res.data?.pdfRef) {
                        state.pdfRefName = res.data.pdfRef;
                        const pdfUrl = Loader.resolveRelativeAssetUrl(res.data.pdfRef, url);
                        const pdfRes = await Loader.fetchPrivateResource(pdfUrl, { authType, scope: 'overlay-url', responseType: 'arrayBuffer' });
                        if (!pdfRes.ok) throw new Error(pdfRes.error);
                        await loadPdfArrayBuffer(pdfRes.data, Loader.basenameOf(pdfUrl), res.data.sheetCode, hadCfg);
                    }
                    $('privateUrlStatus').textContent = '✅ 已載入私人設定與圖資';
                }
                $('privateModal').classList.add('hidden');
            } catch (err) { $('privateUrlStatus').textContent = `❌ ${err.message || err}`; }
        });
        $('btnClearToken').addEventListener('click', () => {
            Loader.clearSessionToken(); $('privateTokenInput').value = ''; showToast('已清除記憶體權杖');
        });
    }

    async function init() {
        const theme = document.documentElement.getAttribute('data-theme') || 'dark';
        $('btnThemeToggle').textContent = theme === 'dark' ? '☀️' : '🌙';
        initMap();
        bindEvents();
        updateEraserUi();
        const loaded = await tryLoadPrivateFromQuery();
        if (!loaded) {
            state.sheetCode = 'B5989';
            $('sheetCodeInput').value = 'B5989';
            renderSheetGridOverlay('B5989');
        }
    }

    init();
}());
