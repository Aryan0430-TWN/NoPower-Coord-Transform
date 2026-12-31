/* app.js - NoPower 公司圖資 PDF 疊圖＋GeoJSON 繪圖主控制器 */
(function () {
    'use strict';

    const Georef = window.OverlayGeoref;
    const DrawMod = window.OverlayDrawManager;
    const Loader = window.OverlayPrivateLoader;
    const PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const MAX_PDF_DIM = 2200;

    const state = {
        map: null,
        baseLayers: {},
        activeBaseKey: 'emap',
        gridGroup: null,
        gcpPinGroup: null,
        overlayLayer: null,
        overlayDataUrl: null,
        overlayBounds: null,
        // Source PDF state
        pdfName: null,
        sheetCode: null,
        sourceCanvas: null,
        detectedGrid: null,
        activeAffine: null,
        // Options
        pdfVisible: true,
        opacity: 0.85,
        transparentWhite: true,
        invertForDarkMap: false,
        cropInnerGrid: true,
        showGrid: true,
        // GCP Calibration mode
        gcpMode: false,
        gcpPendingPx: null, // { px, py } waiting for map click
        gcpPairs: [],       // [{ px, py, lat, lng, label }]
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

    function initMap() {
        const map = L.map('leafletMap', {
            center: [25.2589, 121.4808],
            zoom: 16,
            maxZoom: 21,
            zoomControl: true
        });
        state.baseLayers = {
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
        state.baseLayers.emap.addTo(map);
        state.gridGroup = L.layerGroup().addTo(map);
        state.gcpPinGroup = L.layerGroup().addTo(map);
        state.map = map;

        state.drawCtrl = DrawMod.createLeafletDrawController(map, {
            shouldInterceptMapClick: (e) => {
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
    }

    function renderFeatureSheet(item) {
        const sheet = $('featureSheet');
        if (!item) {
            sheet.classList.add('hidden');
            return;
        }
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
        // 外框紅線
        L.polygon([[c.SW.lat, c.SW.lng], [c.SE.lat, c.SE.lng], [c.NE.lat, c.NE.lng], [c.NW.lat, c.NW.lng]], {
            color: '#ef4444', weight: 2.2, opacity: 0.85, fill: false, interactive: false
        }).addTo(state.gridGroup);

        // 8×5 百米細格線
        const { minX, minY, maxX, maxY } = b.twd67Bounds;
        for (let i = 1; i < 8; i++) {
            const x = minX + i * 100;
            const p0 = Georef.twd67ToWgs84(x, minY);
            const p1 = Georef.twd67ToWgs84(x, maxY);
            L.polyline([[p0.lat, p0.lng], [p1.lat, p1.lng]], {
                color: '#ef4444', weight: 1, opacity: 0.42, dashArray: '4 4', interactive: false
            }).addTo(state.gridGroup);
        }
        for (let j = 1; j < 5; j++) {
            const y = minY + j * 100;
            const p0 = Georef.twd67ToWgs84(minX, y);
            const p1 = Georef.twd67ToWgs84(maxX, y);
            L.polyline([[p0.lat, p0.lng], [p1.lat, p1.lng]], {
                color: '#ef4444', weight: 1, opacity: 0.42, dashArray: '4 4', interactive: false
            }).addTo(state.gridGroup);
        }
        L.marker([c.NW.lat, c.NW.lng], {
            interactive: false,
            icon: L.divIcon({
                className: 'grid-label-wrap',
                html: `<div class="grid-label">${esc(b.sheetCode)} (800×500m)</div>`,
                iconSize: [0, 0],
                iconAnchor: [-4, 16]
            })
        }).addTo(state.gridGroup);
    }

    function applyWarpedOverlay(fitMap) {
        if (!state.sourceCanvas || !state.activeAffine || !state.activeAffine.ok) return;

        const useCrop = state.cropInnerGrid && state.detectedGrid && state.detectedGrid.detected &&
            state.activeAffine.method === 'sheet_four_corner_affine';
        const cropBounds = useCrop
            ? state.detectedGrid.pixelBounds
            : { xMin: 0, yMin: 0, xMax: state.sourceCanvas.width, yMax: state.sourceCanvas.height };

        const warped = Georef.warpCanvasToLeafletOverlay(state.sourceCanvas, state.activeAffine, {
            cropBounds,
            transparentWhite: state.transparentWhite,
            invertForDarkMap: state.invertForDarkMap,
            maxOutputDim: 2200
        });

        const dataUrl = warped.canvas.toDataURL('image/png');
        state.overlayDataUrl = dataUrl;
        state.overlayBounds = warped.wgs84Bounds;

        if (state.overlayLayer) {
            state.map.removeLayer(state.overlayLayer);
            state.overlayLayer = null;
        }
        state.overlayLayer = L.imageOverlay(dataUrl, warped.wgs84Bounds, {
            opacity: state.pdfVisible ? state.opacity : 0,
            interactive: false,
            zIndex: 200
        });
        if (state.pdfVisible) state.overlayLayer.addTo(state.map);

        renderSheetGridOverlay(state.sheetCode);
        if (fitMap) {
            state.map.fitBounds(warped.wgs84Bounds, { padding: [36, 36], maxZoom: 19 });
        }

        const methodLabel = state.activeAffine.method === 'sheet_four_corner_affine'
            ? `${state.sheetCode} 四角對位${useCrop ? '（已裁切8×5內框）' : '（全頁）'}`
            : `人工 ${state.activeAffine.pointCount} 點仿射`;
        $('alignInfoText').textContent = `${methodLabel} · RMSE ${state.activeAffine.rmseMeters} m`;
        setBadge(state.sheetCode ? `${state.sheetCode} 已疊圖` : 'PDF 已疊圖', 'badge-ok');
    }

    function alignToSheetCode(sheetCode, fitMap) {
        const code = String(sheetCode || '').trim().toUpperCase();
        const bounds = Georef.getTaipowerSheetBounds(code);
        if (!bounds) {
            showToast('無效的台電 5 碼圖號（例：B5989）');
            return false;
        }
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
        if (!aff.ok) {
            showToast(aff.error);
            return false;
        }
        state.activeAffine = aff;
        applyWarpedOverlay(fitMap);
        return true;
    }

    async function loadPdfArrayBuffer(buf, fileName, explicitSheetCode) {
        if (!window.pdfjsLib || !window.pdfjsLib.getDocument) {
            throw new Error('PDF.js 尚未載入，請確認網路連線');
        }
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
        setBadge('解析 PDF 中…', 'badge-warn');

        const pdfDoc = await window.pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
        const page = await pdfDoc.getPage(1);
        const baseVp = page.getViewport({ scale: 1 });
        const scale = Math.min(MAX_PDF_DIM / Math.max(baseVp.width, baseVp.height), 1.5);
        const renderVp = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(renderVp.width);
        canvas.height = Math.round(renderVp.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: renderVp }).promise;

        // 自動偵測 DGN 8×5 百米格線內框
        let detected = { detected: false };
        try {
            const opList = await page.getOperatorList();
            const segs = Georef.extractStraightSegmentsFromPdfJsOpList(opList, window.pdfjsLib, renderVp);
            detected = Georef.detectTaipower8x5GridFromLines(segs, canvas.width, canvas.height);
        } catch (e) {
            console.warn('8×5 格線自動偵測失敗', e);
        }

        state.pdfName = fileName || 'map.pdf';
        state.sourceCanvas = canvas;
        state.detectedGrid = detected;
        state.gcpPairs = [];
        state.gcpPendingPx = null;

        const inferredSheet = explicitSheetCode || Georef.parseSheetCodeFromFilename(fileName) || state.sheetCode || 'B5989';
        $('subStatusText').textContent = `${state.pdfName} · ${canvas.width}×${canvas.height}px · ${detected.detected ? '已偵測 8×5 內框' : '未偵測到 8×5 內框'}`;
        alignToSheetCode(inferredSheet, true);
        redrawGcpCanvasAndPins();
        return { detected, width: canvas.width, height: canvas.height, sheetCode: inferredSheet };
    }

    // === Interactive GCP Calibration Studio ===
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
                icon: L.divIcon({
                    className: 'gcp-pin-wrap',
                    html: `<div class="gcp-pin">${idx + 1}</div>`,
                    iconSize: [0, 0]
                })
            }).addTo(state.gcpPinGroup);
        });

        $('gcpRmseBadge').textContent = state.activeAffine && state.activeAffine.method === 'manual_gcp_affine'
            ? `${state.gcpPairs.length} 點 · RMSE ${state.activeAffine.rmseMeters}m`
            : `${state.gcpPairs.length} 點`;

        $('gcpList').innerHTML = state.gcpPairs.map((p, idx) => {
            const res = state.activeAffine?.residuals?.[idx];
            const errTxt = res ? ` · 誤差 ${res.errorMeters}m` : '';
            return `<div class="gcp-row">
                <span><b>P${idx + 1}</b> (${Math.round(p.px)},${Math.round(p.py)}) ↔ ${p.lat.toFixed(5)},${p.lng.toFixed(5)}${errTxt}</span>
                <button type="button" class="mini-btn js-del-gcp" data-idx="${idx}">✕</button>
            </div>`;
        }).join('');
        $('gcpList').querySelectorAll('.js-del-gcp').forEach(b => b.addEventListener('click', () => {
            state.gcpPairs.splice(Number(b.dataset.idx), 1);
            redrawGcpCanvasAndPins();
        }));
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

            if (typeof json.opacity === 'number') {
                state.opacity = Math.max(0, Math.min(1, json.opacity));
                $('rngOpacity').value = String(Math.round(state.opacity * 100));
                $('opacityVal').textContent = `${Math.round(state.opacity * 100)}%`;
            }
            if (typeof json.transparentWhite === 'boolean') {
                state.transparentWhite = json.transparentWhite;
                $('chkTransparentWhite').checked = json.transparentWhite;
            }
            if (typeof json.cropInnerGrid === 'boolean') {
                state.cropInnerGrid = json.cropInnerGrid;
                $('chkCropGrid').checked = json.cropInnerGrid;
            }
            if (json.sheetCode) {
                state.sheetCode = String(json.sheetCode).toUpperCase();
                $('sheetCodeInput').value = state.sheetCode;
            }
            if (json.pdfRef) {
                const pdfUrl = Loader.resolveRelativeAssetUrl(json.pdfRef, rel);
                const pdfResp = await fetch(pdfUrl);
                if (!pdfResp.ok) throw new Error(`無法載入 ${pdfUrl} (HTTP ${pdfResp.status})`);
                const buf = await pdfResp.arrayBuffer();
                await loadPdfArrayBuffer(buf, Loader.basenameOf(pdfUrl), json.sheetCode);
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
        const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/geo+json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        URL.revokeObjectURL(a.href);
    }

    function bindEvents() {
        // Theme
        $('btnThemeToggle').addEventListener('click', () => {
            const cur = document.documentElement.getAttribute('data-theme') || 'dark';
            const next = cur === 'dark' ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', next);
            try { localStorage.setItem('nopower_theme', next); } catch (e) { /* ignore */ }
            $('btnThemeToggle').textContent = next === 'dark' ? '☀️' : '🌙';
        });

        $('btnTogglePanel').addEventListener('click', () => {
            $('overlayPanel').classList.toggle('hidden');
        });

        // Overlay controls
        $('chkPdfVisible').addEventListener('change', (e) => {
            state.pdfVisible = e.target.checked;
            if (state.overlayLayer) {
                if (state.pdfVisible) {
                    state.overlayLayer.addTo(state.map);
                    state.overlayLayer.setOpacity(state.opacity);
                } else {
                    state.map.removeLayer(state.overlayLayer);
                }
            }
        });

        $('rngOpacity').addEventListener('input', (e) => {
            state.opacity = Number(e.target.value) / 100;
            $('opacityVal').textContent = `${e.target.value}%`;
            if (state.overlayLayer && state.pdfVisible) state.overlayLayer.setOpacity(state.opacity);
        });

        $('chkTransparentWhite').addEventListener('change', (e) => {
            state.transparentWhite = e.target.checked;
            applyWarpedOverlay(false);
        });

        $('chkInvertDark').addEventListener('change', (e) => {
            state.invertForDarkMap = e.target.checked;
            applyWarpedOverlay(false);
        });

        $('chkCropGrid').addEventListener('change', (e) => {
            state.cropInnerGrid = e.target.checked;
            if (state.sheetCode && (!state.activeAffine || state.activeAffine.method === 'sheet_four_corner_affine')) {
                alignToSheetCode(state.sheetCode, false);
            }
        });

        $('chkShowGrid').addEventListener('change', (e) => {
            state.showGrid = e.target.checked;
            renderSheetGridOverlay(state.sheetCode);
        });

        $('btnApplySheet').addEventListener('click', () => {
            alignToSheetCode($('sheetCodeInput').value, true);
        });
        $('btnFitOverlay').addEventListener('click', () => {
            if (state.overlayBounds) state.map.fitBounds(state.overlayBounds, { padding: [36, 36], maxZoom: 19 });
            else if (state.sheetCode) alignToSheetCode(state.sheetCode, true);
        });

        $('basemapSelect').addEventListener('change', (e) => {
            const key = e.target.value;
            if (state.baseLayers[state.activeBaseKey]) state.map.removeLayer(state.baseLayers[state.activeBaseKey]);
            state.baseLayers[key].addTo(state.map);
            state.activeBaseKey = key;
        });

        // GCP Calibration drawer
        $('btnStartGcp').addEventListener('click', () => {
            if (!state.sourceCanvas) { showToast('請先從「🔒 私人載入」匯入 PDF 圖資'); return; }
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
            state.gcpPairs = [];
            state.gcpPendingPx = null;
            redrawGcpCanvasAndPins();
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
            applyWarpedOverlay(false);
            redrawGcpCanvasAndPins();
            showToast(`✅ 仿射校正完成（${aff.pointCount} 點，RMSE ${aff.rmseMeters}m）`);
        });

        // Draw toolbar
        document.querySelectorAll('.tool-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const mode = btn.dataset.mode;
                document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b === btn));
                state.drawCtrl.setMode(mode);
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

        // Feature editor sheet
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

        // GeoJSON Export / Import
        $('btnExportGeoJson').addEventListener('click', () => {
            const fc = state.drawCtrl.exportGeoJson({
                sheetCode: state.sheetCode,
                overlayCalibration: state.activeAffine ? {
                    method: state.activeAffine.method,
                    rmseMeters: state.activeAffine.rmseMeters,
                    pointCount: state.activeAffine.pointCount,
                    gcps: state.activeAffine.gcps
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
            } catch (err) {
                showToast(`GeoJSON 匯入失敗：${err.message || err}`);
            }
            e.target.value = '';
        });

        $('btnClearFeatures').addEventListener('click', () => {
            state.drawCtrl.clearAll();
            showToast('已清空所有繪圖圖徵');
        });

        // Private Loader Modal
        $('btnOpenPrivate').addEventListener('click', () => $('privateModal').classList.remove('hidden'));
        $('btnClosePrivate').addEventListener('click', () => $('privateModal').classList.add('hidden'));

        $('privateFileInput').addEventListener('change', async (e) => {
            const files = Array.from(e.target.files || []);
            if (!files.length) return;
            $('privateFileStatus').textContent = '載入中...';
            const msgs = [];
            for (const f of files) {
                try {
                    if (f.name.toLowerCase().endsWith('.pdf')) {
                        const res = await loadPdfArrayBuffer(await f.arrayBuffer(), f.name);
                        msgs.push(`已載入 ${f.name}（圖號 ${res.sheetCode}）`);
                    } else if (/\.(geojson|json)$/i.test(f.name)) {
                        const parsed = state.drawCtrl.importGeoJson(JSON.parse(await f.text()), { merge: true });
                        msgs.push(`已匯入 ${parsed.features.length} 筆圖徵`);
                    }
                } catch (err) {
                    msgs.push(`${f.name} 失敗：${err.message || err}`);
                }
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
            $('privateUrlStatus').textContent = '連線中...';
            const res = await Loader.fetchPrivateResource(url, { authType, token, scope: 'overlay-url', responseType: 'json' });
            if (!res.ok) { $('privateUrlStatus').textContent = `❌ ${res.error}`; return; }
            try {
                if (res.data?.type === 'FeatureCollection' || res.data?.type === 'Feature') {
                    const parsed = state.drawCtrl.importGeoJson(res.data, { merge: false });
                    $('privateUrlStatus').textContent = `✅ 已載入 ${parsed.features.length} 筆 GeoJSON`;
                } else if (res.data?.pdfRef) {
                    const pdfUrl = Loader.resolveRelativeAssetUrl(res.data.pdfRef, url);
                    const pdfRes = await Loader.fetchPrivateResource(pdfUrl, { authType, scope: 'overlay-url', responseType: 'arrayBuffer' });
                    if (!pdfRes.ok) throw new Error(pdfRes.error);
                    await loadPdfArrayBuffer(pdfRes.data, Loader.basenameOf(pdfUrl), res.data.sheetCode);
                    $('privateUrlStatus').textContent = '✅ 已載入私人圖資設定與 PDF';
                }
                $('privateModal').classList.add('hidden');
            } catch (err) {
                $('privateUrlStatus').textContent = `❌ ${err.message || err}`;
            }
        });

        $('btnClearToken').addEventListener('click', () => {
            Loader.clearSessionToken();
            $('privateTokenInput').value = '';
            showToast('已清除記憶體權杖');
        });
    }

    async function init() {
        const theme = document.documentElement.getAttribute('data-theme') || 'dark';
        $('btnThemeToggle').textContent = theme === 'dark' ? '☀️' : '🌙';
        initMap();
        bindEvents();
        const loaded = await tryLoadPrivateFromQuery();
        if (!loaded) {
            state.sheetCode = 'B5989';
            $('sheetCodeInput').value = 'B5989';
            renderSheetGridOverlay('B5989');
        }
    }

    init();
}());
