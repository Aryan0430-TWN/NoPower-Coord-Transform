/* app.js - NoPower 饋線簡圖雙窗連動原型（PDF.js 原圖 + Leaflet 真實台灣地圖） */
(function () {
    'use strict';

    const Schema = window.FeederSchema;
    const Georef = window.FeederGridGeoref;
    const PdfExt = window.FeederPdfExtractor;
    const Topo = window.FeederTopologyAnalyzer;
    const Sim = window.FeederOutageSimulator;
    const Loader = window.FeederPrivateLoader;
    const PanZoomMod = window.FeederPanZoom;

    const PDFJS_WORKER_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const PDF_RENDER_SCALE = 2;

    const state = {
        dataset: null,
        activeFeederId: null,
        selectedEqId: null,
        switchOverrides: {},
        includeUnverifiedEdges: true,
        topoFilter: 'all',
        showHotspotBoxes: true,
        showTopoOverlay: false,
        mobileLayout: 'split',
        simResult: null,
        geoAlign: null,
        displayPositions: new Map(),
        panZoom: null,
        diagramAssets: new Map(), // filename -> { kind: 'pdf'|'svg', file?, url?, arrayBuffer? }
        renderedPdfKey: null,
        pdfDocCache: new Map(),
        sourceContext: { jsonUrl: null, authType: 'none', scope: null },
        // Leaflet
        leafletMap: null,
        baseLayers: {},
        activeBaseKey: 'emap',
        overlayGroup: null,
        markerById: new Map(),
        hasFittedMapForFeeder: null,
        // Screenshot calibration
        calibImg: null,
        calibGcps: [],
        calibResult: null,
        calibMode: 'gcp',
        tracePixels: [],
        toastTimer: null
    };

    const $ = (id) => document.getElementById(id);

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, (c) => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
        ));
    }

    function showToast(msg) {
        const el = $('toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.remove('hidden');
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
    }

    function copyText(text, label) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => showToast(`已複製${label}：${text}`)).catch(() => fallbackCopy(text, label));
        } else {
            fallbackCopy(text, label);
        }
    }

    function fallbackCopy(text, label) {
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            showToast(`已複製${label}：${text}`);
        } catch (e) {
            showToast(`請手動複製${label}：${text}`);
        }
    }

    function getSubstationsMap() {
        const map = new Map();
        (state.dataset?.substations || []).forEach(s => map.set(s.code, s));
        return map;
    }

    function getActiveFeeder() {
        if (!state.dataset || !state.dataset.feeders.length) return null;
        return state.dataset.feeders.find(f => f.feederId === state.activeFeederId) || state.dataset.feeders[0];
    }

    function recomputeAndRenderAll(fitViewer, refitMap) {
        const feeder = getActiveFeeder();
        if (!feeder) return;
        state.activeFeederId = feeder.feederId;
        const subMap = getSubstationsMap();

        // Geo alignment & non-destructive fanned marker display coordinates
        state.geoAlign = Georef.alignFeederEquipmentToGeo(feeder, subMap);
        feeder.equipments = state.geoAlign.equipments;
        state.displayPositions = Georef.computeDisplayMarkerPositions(feeder.equipments);

        // Outage simulation
        state.simResult = Sim.simulateOutage(feeder, state.switchOverrides, {
            includeUnverifiedEdges: state.includeUnverifiedEdges
        });

        renderHeader(feeder, subMap);
        renderViewer(feeder, Boolean(fitViewer));
        renderGeoView(feeder, Boolean(refitMap));
        renderTopologyPanel(feeder);
        renderSimulationPanel(feeder);

        if (state.selectedEqId) {
            const eq = feeder.equipments.find(e => e.id === state.selectedEqId);
            if (eq) openInfoSheet(eq, feeder);
            else closeInfoSheet();
        }
    }

    function renderHeader(feeder, subMap) {
        const sub = feeder.substationCode ? subMap.get(feeder.substationCode) : null;
        const subtitle = $('substationSubtitle');
        if (subtitle) {
            const subLabel = sub ? `${sub.code} ${sub.name}${sub.gridCode ? ` (${sub.gridCode})` : ''}` : (feeder.substationCode || '未指定變電所');
            subtitle.textContent = `${subLabel} · ${feeder.feederId}`;
        }
        const badge = $('demoBadge');
        if (badge) {
            if (feeder.isSyntheticDemo) {
                badge.textContent = '示範假資料';
                badge.className = 'badge badge-warn';
            } else {
                badge.textContent = '私人載入';
                badge.className = 'badge badge-accent';
            }
        }
        const sel = $('feederSelect');
        if (sel) {
            sel.innerHTML = (state.dataset?.feeders || []).map(f =>
                `<option value="${esc(f.feederId)}"${f.feederId === feeder.feederId ? ' selected' : ''}>${esc(f.feederId)}</option>`
            ).join('');
        }
    }

    function setPdfBadge(text, cls) {
        const b = $('pdfRenderBadge');
        if (!b) return;
        b.textContent = text;
        b.className = `badge ${cls || ''}`;
    }

    async function fetchBinaryWithFallback(candidateUrls, sourceContext) {
        const list = (candidateUrls || []).filter(Boolean);
        let lastErr = '未提供圖檔 URL';
        const ctx = sourceContext || state.sourceContext || { authType: 'none', scope: null };
        for (const url of list) {
            try {
                if (ctx.authType && ctx.authType !== 'none') {
                    const res = await Loader.fetchPrivateResource(url, {
                        authType: ctx.authType,
                        scope: ctx.scope,
                        responseType: 'arrayBuffer'
                    });
                    if (res.ok && res.data) {
                        return { ok: true, url, buffer: res.data };
                    }
                    lastErr = res.error || `HTTP ${res.status}`;
                } else {
                    const resp = await fetch(url);
                    if (resp.ok) {
                        return { ok: true, url, buffer: await resp.arrayBuffer() };
                    }
                    lastErr = `HTTP ${resp.status}`;
                }
            } catch (e) {
                lastErr = e.message || String(e);
            }
        }
        return { ok: false, error: lastErr };
    }

    async function renderPdfToCanvas(cacheKey, bufferOrCandidates, expectedW, expectedH, sourceContext) {
        if (!window.pdfjsLib || !window.pdfjsLib.getDocument) {
            throw new Error('PDF.js 尚未載入');
        }
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;

        let pdfDoc = state.pdfDocCache.get(cacheKey);
        if (!pdfDoc) {
            let buf = null;
            if (Array.isArray(bufferOrCandidates)) {
                const fetched = await fetchBinaryWithFallback(bufferOrCandidates, sourceContext);
                if (!fetched.ok) throw new Error(fetched.error || 'PDF 抓取失敗');
                buf = fetched.buffer;
            } else if (typeof bufferOrCandidates === 'string') {
                const fetched = await fetchBinaryWithFallback([bufferOrCandidates], sourceContext);
                if (!fetched.ok) throw new Error(fetched.error || 'PDF 抓取失敗');
                buf = fetched.buffer;
            } else {
                buf = bufferOrCandidates.slice(0);
            }
            pdfDoc = await window.pdfjsLib.getDocument({ data: buf }).promise;
            state.pdfDocCache.set(cacheKey, pdfDoc);
        }

        const page = await pdfDoc.getPage(1);
        const baseViewport = page.getViewport({ scale: 1 });
        const renderViewport = page.getViewport({ scale: PDF_RENDER_SCALE });
        const canvas = $('diagramPdfCanvas');
        canvas.width = Math.round(renderViewport.width);
        canvas.height = Math.round(renderViewport.height);
        canvas.style.width = `${expectedW || baseViewport.width}px`;
        canvas.style.height = `${expectedH || baseViewport.height}px`;
        canvas.classList.remove('hidden');
        const ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;
        return { width: baseViewport.width, height: baseViewport.height };
    }

    function showNoDiagramState(baseLayer, pdfCanvas, w, h, reason) {
        pdfCanvas.classList.add('hidden');
        baseLayer.innerHTML = `<div style="width:${w}px;height:${h}px;background:#f8fafc;display:flex;align-items:center;justify-content:center;color:#64748b;font-size:15px;font-weight:700;">無圖檔${reason ? `（${esc(reason)}）` : ''}</div>`;
        setPdfBadge('無圖檔', 'badge-danger');
    }

    function showSvgFallback(baseLayer, pdfCanvas, src, w, h, badgeText, badgeCls) {
        pdfCanvas.classList.add('hidden');
        if (!src) {
            showNoDiagramState(baseLayer, pdfCanvas, w, h);
            return;
        }
        const img = document.createElement('img');
        img.src = src;
        img.width = w;
        img.height = h;
        img.alt = '饋線簡圖';
        img.onload = () => setPdfBadge(badgeText || '向量備援', badgeCls || 'badge-warn');
        img.onerror = () => showNoDiagramState(baseLayer, pdfCanvas, w, h, '載入失敗');
        baseLayer.innerHTML = '';
        baseLayer.appendChild(img);
        setPdfBadge(badgeText || '向量備援', badgeCls || 'badge-warn');
    }

    function renderViewer(feeder, fitViewer) {
        const w = feeder.diagram.width || 1200;
        const h = feeder.diagram.height || 760;
        const baseLayer = $('diagramBaseLayer');
        const pdfCanvas = $('diagramPdfCanvas');
        const overlaySvg = $('diagramOverlaySvg');
        const hotspotLayer = $('hotspotLayer');
        const stage = $('diagramStage');

        stage.style.width = `${w}px`;
        stage.style.height = `${h}px`;
        overlaySvg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        overlaySvg.setAttribute('width', String(w));
        overlaySvg.setAttribute('height', String(h));
        hotspotLayer.style.width = `${w}px`;
        hotspotLayer.style.height = `${h}px`;
        hotspotLayer.classList.toggle('show-boxes', state.showHotspotBoxes);

        // Decide authentic PDF.js vs SVG fallback
        const ref = feeder.diagram.fileRef || feeder.diagram.pdfRef || '';
        const refBase = Loader.basenameOf ? Loader.basenameOf(ref) : ref;
        const asset = (ref && state.diagramAssets.get(ref)) || (refBase && state.diagramAssets.get(refBase)) || null;
        const hasPdfJs = Boolean(window.pdfjsLib && window.pdfjsLib.getDocument);
        const plan = Georef.resolveDiagramRenderPlan(feeder.diagram, hasPdfJs);
        const srcJsonUrl = state.sourceContext?.jsonUrl || null;
        const pdfCandidates = plan.mode === 'pdfjs' ? Loader.resolveDiagramAssetUrls(plan.src, srcJsonUrl) : [];
        const svgCandidates = plan.mode === 'svg'
            ? Loader.resolveDiagramAssetUrls(plan.src, srcJsonUrl)
            : Loader.resolveDiagramAssetUrls(plan.fallbackSrc, srcJsonUrl);
        const renderKey = `${feeder.feederId}:${asset?.url || asset?.file?.name || pdfCandidates.join('|') || svgCandidates.join('|') || ''}:${plan.mode}:${hasPdfJs ? 1 : 0}`;

        if (state.renderedPdfKey !== renderKey) {
            state.renderedPdfKey = renderKey;
            if (asset && asset.kind === 'pdf' && hasPdfJs) {
                baseLayer.innerHTML = '';
                pdfCanvas.classList.remove('hidden');
                setPdfBadge('PDF.js 渲染中…', '');
                asset.file.arrayBuffer().then(buf =>
                    renderPdfToCanvas(`file:${asset.file.name}`, buf, w, h, null)
                ).then(() => {
                    setPdfBadge('PDF.js 原圖', 'badge-ok');
                }).catch(err => {
                    console.warn('PDF.js 渲染本機 PDF 失敗，退回向量 SVG', err);
                    const fbUrl = asset.fallbackUrl || svgCandidates[0] || null;
                    showSvgFallback(baseLayer, pdfCanvas, fbUrl, w, h, '向量備援', 'badge-warn');
                });
            } else if (asset && asset.kind === 'svg' && asset.url) {
                showSvgFallback(baseLayer, pdfCanvas, asset.url, w, h, feeder.isSyntheticDemo ? '示範 SVG' : '向量備援', 'badge-warn');
            } else if (plan.mode === 'pdfjs' && pdfCandidates.length > 0) {
                baseLayer.innerHTML = '';
                if (hasPdfJs) {
                    pdfCanvas.classList.remove('hidden');
                    setPdfBadge('PDF.js 渲染中…', '');
                    renderPdfToCanvas(`url:${pdfCandidates[0]}`, pdfCandidates, w, h, state.sourceContext).then(() => {
                        setPdfBadge('PDF.js 原圖', 'badge-ok');
                    }).catch(err => {
                        console.warn('PDF.js 抓取或渲染原 PDF 失敗', err);
                        if (svgCandidates[0]) {
                            showSvgFallback(baseLayer, pdfCanvas, svgCandidates[0], w, h, '向量備援', 'badge-warn');
                        } else {
                            showNoDiagramState(baseLayer, pdfCanvas, w, h, err.message || '抓取失敗');
                        }
                    });
                } else {
                    // 離線無 PDF.js CDN 時仍嘗試抓原 PDF 做純 JS 向量渲染
                    pdfCanvas.classList.add('hidden');
                    setPdfBadge('載入 PDF 中…', '');
                    fetchBinaryWithFallback(pdfCandidates, state.sourceContext).then(fetched => {
                        if (!fetched.ok) throw new Error(fetched.error);
                        const extracted = PdfExt.extractFromRawPdfBuffer(new Uint8Array(fetched.buffer));
                        const svgStr = PdfExt.renderExtractedPdfToSvg(extracted);
                        const blobUrl = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml' }));
                        showSvgFallback(baseLayer, pdfCanvas, blobUrl, w, h, '離線向量渲染', 'badge-warn');
                    }).catch(err => {
                        console.warn('離線抓取 PDF 失敗', err);
                        if (svgCandidates[0]) {
                            showSvgFallback(baseLayer, pdfCanvas, svgCandidates[0], w, h, '向量備援', 'badge-warn');
                        } else {
                            showNoDiagramState(baseLayer, pdfCanvas, w, h, err.message || '抓取失敗');
                        }
                    });
                }
            } else {
                const svgSrc = svgCandidates[0] || (feeder.isSyntheticDemo ? 'data/demo-cf54-synthetic.svg' : '');
                showSvgFallback(baseLayer, pdfCanvas, svgSrc, w, h, feeder.isSyntheticDemo ? '示範 SVG' : '向量備援', 'badge-warn');
            }
        }

        // Optional experimental topology overlay (OFF by default so original PDF stays crystal clear)
        const hasOutage = state.simResult && state.simResult.affectedEquipmentCount > 0;
        const showOverlay = state.showTopoOverlay;
        overlaySvg.classList.toggle('hidden', !showOverlay);
        if (showOverlay) {
            const eqMap = new Map(feeder.equipments.map(e => [e.id, e]));
            overlaySvg.innerHTML = feeder.connections
                .filter(c => c.reviewStatus !== 'rejected')
                .map(c => {
                    const es = state.simResult.edgeStates[c.id] || { state: 'energized' };
                    const isUg = c.lineType === 'underground';
                    const col = es.state === 'de_energized' ? '#e11d48' : (es.state === 'backfed' ? '#0284c7' : (isUg ? '#9333ea' : '#16a34a'));
                    let pts = c.polyline;
                    if (!Array.isArray(pts) || pts.length < 2) {
                        const a = eqMap.get(c.from), b = eqMap.get(c.to);
                        if (a && b) pts = [[a.diagramPos.x, a.diagramPos.y], [b.diagramPos.x, b.diagramPos.y]];
                    }
                    if (!pts || pts.length < 2) return '';
                    const d = pts.map(p => `${p[0]},${p[1]}`).join(' ');
                    const dash = isUg ? '8 5' : (c.reviewStatus === 'needs_review' ? '5 4' : '');
                    return `<polyline points="${d}" fill="none" stroke="${col}" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"${dash ? ` stroke-dasharray="${dash}"` : ''} opacity="0.72"/>`;
                }).join('');
        }

        // Transparent clickable text-based hotspots over original PDF
        hotspotLayer.innerHTML = feeder.equipments.map(eq => {
            const ns = state.simResult.nodeStates[eq.id] || { state: 'energized', switchState: null };
            const bb = eq.diagramPos.bbox || {};
            const bw = Math.max(28, Number(bb.w || 34) + 6);
            const bh = Math.max(20, Number(bb.h || 18) + 6);
            const classes = [
                'hotspot-hit',
                ns.state === 'de_energized' ? 'state-de_energized' : '',
                ns.state === 'backfed' ? 'state-backfed' : '',
                eq.id === state.selectedEqId ? 'is-selected' : '',
                ns.switchState === 'open' ? 'is-open' : ''
            ].filter(Boolean).join(' ');
            const tip = `${eq.name}${eq.gridCode ? ` · ${eq.gridCode}` : ''}${ns.switchState ? ` [${ns.switchState === 'open' ? '斷開' : '投入'}]` : ''}`;
            return `<button type="button" class="${classes}" data-eq-id="${esc(eq.id)}" style="left:${eq.diagramPos.x}px;top:${eq.diagramPos.y}px;width:${bw}px;height:${bh}px;" title="${esc(tip)}" aria-label="${esc(tip)}"></button>`;
        }).join('');

        // Outage pill
        const pill = $('impactSummaryPill');
        if (pill && state.simResult) {
            const aff = state.simResult.affectedEquipmentCount;
            const bf = state.simResult.backfedEquipmentCount;
            if (hasOutage) {
                pill.textContent = `⚠️ 停電影響 ${aff} 台設備${bf ? ` · 轉供 ${bf} 台` : ''} · 點看明細`;
                pill.classList.add('has-outage');
            } else {
                pill.textContent = `✅ 正常供電 · ${bf ? `轉供 ${bf} 台 · ` : ''}0 台受影響`;
                pill.classList.remove('has-outage');
            }
        }

        if (state.panZoom) {
            state.panZoom.setContentSize(w, h);
            if (fitViewer) {
                stage.classList.remove('smooth-pan');
                state.panZoom.fitToViewport(14);
            }
        }
    }

    // === Real Leaflet Taiwan Map ===
    function initLeafletMap() {
        if (state.leafletMap || typeof window.L === 'undefined') return Boolean(state.leafletMap);
        const mapEl = $('leafletMap');
        if (!mapEl) return false;

        try {
            const map = L.map(mapEl, {
                center: [25.065, 121.656],
                zoom: 16,
                maxZoom: 20,
                zoomControl: true
            });

            state.baseLayers = {
                emap: L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', {
                    attribution: '© 內政部國土測繪中心', maxZoom: 20
                }),
                rudy: L.tileLayer('https://tiles.rudymap.tw/latest/{z}/{x}/{y}.png', {
                    attribution: '魯地圖 MOI.OSM Taiwan TOPO', minZoom: 7, maxNativeZoom: 18, maxZoom: 20
                }),
                gmap: L.tileLayer('https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', {
                    attribution: '© Google Maps', maxZoom: 20
                }),
                ghyb: L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
                    attribution: '© Google Maps', maxZoom: 20
                }),
                osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                    attribution: '© OpenStreetMap contributors', maxZoom: 19
                })
            };
            state.baseLayers.emap.addTo(map);
            state.overlayGroup = L.layerGroup().addTo(map);
            state.leafletMap = map;
            return true;
        } catch (e) {
            console.warn('Leaflet 初始化失敗，切換為離線 SVG 備援圖', e);
            return false;
        }
    }

    function switchBasemap(key) {
        if (!state.leafletMap || !state.baseLayers[key]) return;
        if (state.baseLayers[state.activeBaseKey]) state.leafletMap.removeLayer(state.baseLayers[state.activeBaseKey]);
        state.baseLayers[key].addTo(state.leafletMap);
        state.activeBaseKey = key;
    }

    function buildMarkerLabel(eq) {
        if (eq.type === 'source') return `變電所 ${eq.switchCode || 'CF'}`;
        if (eq.switchCode) return `${eq.starred ? '★' : ''}${eq.switchCode}`;
        if (eq.type === 'transformer') return eq.capacityKw ? `${eq.capacityKw}KW` : 'TR';
        if (eq.gridCode) return eq.gridCode.slice(-4);
        return eq.id.slice(0, 6);
    }

    function renderLeafletMap(feeder, refitMap) {
        const ok = initLeafletMap();
        if (!ok) {
            $('leafletMap').classList.add('hidden');
            $('geoFallbackWrap').classList.remove('hidden');
            renderGeoSvgFallback(feeder);
            return;
        }
        $('leafletMap').classList.remove('hidden');
        $('geoFallbackWrap').classList.add('hidden');

        const align = state.geoAlign;
        state.overlayGroup.clearLayers();
        state.markerById.clear();

        const boundsPts = [];

        // 1. Red Taipower 800m × 500m grid sheets
        for (const sh of (align?.sheets || [])) {
            const c = sh.corners;
            const ring = [[c.SW.lat, c.SW.lng], [c.SE.lat, c.SE.lng], [c.NE.lat, c.NE.lng], [c.NW.lat, c.NW.lng]];
            L.polygon(ring, {
                color: '#ef4444', weight: 1.6, opacity: 0.72, fillColor: '#ef4444', fillOpacity: 0.04, interactive: false
            }).addTo(state.overlayGroup);
            L.marker([c.NW.lat, c.NW.lng], {
                icon: L.divIcon({
                    className: 'fp-grid-label',
                    html: esc(sh.sheetCode),
                    iconSize: [52, 16],
                    iconAnchor: [-4, -2]
                }),
                interactive: false
            }).addTo(state.overlayGroup);
            boundsPts.push([c.SW.lat, c.SW.lng], [c.NE.lat, c.NE.lng]);
        }

        // 2. Yellow feeder extent box
        const fb = feeder.geoReference?.feederBounds;
        if (fb?.sw && fb?.ne) {
            L.rectangle([[fb.sw.lat, fb.sw.lng], [fb.ne.lat, fb.ne.lng]], {
                color: '#facc15', weight: 2.2, dashArray: '8 5', fill: false, interactive: false
            }).addTo(state.overlayGroup);
        }

        // 3. Purple / outage-colored geoPath polylines
        for (const conn of (feeder.connections || [])) {
            if (conn.reviewStatus === 'rejected') continue;
            if (!conn.geoPath || !Array.isArray(conn.geoPath.points) || conn.geoPath.points.length < 2) continue;
            const es = state.simResult?.edgeStates[conn.id] || { state: 'energized' };
            const isUg = conn.lineType === 'underground' || conn.geoPath.isUndergroundRoute;
            const color = es.state === 'de_energized' ? '#e11d48' : (es.state === 'backfed' ? '#0284c7' : (isUg ? '#9333ea' : '#7c3aed'));
            L.polyline(conn.geoPath.points, {
                color,
                weight: isUg ? 4 : 3,
                opacity: 0.82,
                dashArray: isUg ? '8 6' : null,
                interactive: false
            }).addTo(state.overlayGroup);
        }

        // 4. Equipment markers at true geo (micro-fanned if co-located in same vault)
        const eqBoundsPts = [];
        for (const eq of (align?.equipments || [])) {
            if (!eq.geo) continue;
            const disp = state.displayPositions.get(eq.id) || { displayLat: eq.geo.lat, displayLng: eq.geo.lng };
            const ns = state.simResult?.nodeStates[eq.id] || { state: 'energized' };
            const cls = [
                'fp-marker',
                `type-${eq.type}`,
                ns.state === 'de_energized' ? 'state-de_energized' : '',
                ns.state === 'backfed' ? 'state-backfed' : '',
                eq.id === state.selectedEqId ? 'is-selected' : ''
            ].filter(Boolean).join(' ');

            const marker = L.marker([disp.displayLat, disp.displayLng], {
                icon: L.divIcon({
                    className: 'fp-marker-wrap',
                    html: `<div class="${cls}">${esc(buildMarkerLabel(eq))}</div>`,
                    iconSize: [0, 0]
                }),
                zIndexOffset: eq.id === state.selectedEqId ? 1000 : (eq.type === 'source' ? 500 : 100),
                title: `${eq.name}${eq.gridCode ? ` (${eq.gridCode})` : ''}`
            });
            marker.on('click', () => selectEquipment(eq.id, 'map'));
            marker.addTo(state.overlayGroup);
            state.markerById.set(eq.id, { marker, lat: disp.displayLat, lng: disp.displayLng });
            eqBoundsPts.push([disp.displayLat, disp.displayLng]);
        }

        // Fit map on initial load or explicit refit
        if (refitMap || state.hasFittedMapForFeeder !== feeder.feederId) {
            const fitPts = eqBoundsPts.length >= 2 ? eqBoundsPts : boundsPts;
            if (fitPts.length >= 2) {
                state.leafletMap.fitBounds(L.latLngBounds(fitPts), { padding: [36, 36], maxZoom: 18 });
            } else if (fitPts.length === 1) {
                state.leafletMap.setView(fitPts[0], 17);
            }
            state.hasFittedMapForFeeder = feeder.feederId;
        }
    }

    function renderGeoSvgFallback(feeder) {
        const align = state.geoAlign;
        const svg = $('geoMapSvg');
        if (!align || !svg) return;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const sh of align.sheets) {
            minX = Math.min(minX, sh.twd67Bounds.minX); maxX = Math.max(maxX, sh.twd67Bounds.maxX);
            minY = Math.min(minY, sh.twd67Bounds.minY); maxY = Math.max(maxY, sh.twd67Bounds.maxY);
        }
        if (!Number.isFinite(minX)) return;
        const padM = 200; minX -= padM; maxX += padM; minY -= padM; maxY += padM;
        const W = 900, H = 520;
        const scale = Math.min(W / (maxX - minX), H / (maxY - minY));
        const offX = (W - (maxX - minX) * scale) / 2;
        const offY = (H - (maxY - minY) * scale) / 2;
        const proj = (tx, ty) => [offX + (tx - minX) * scale, H - (offY + (ty - minY) * scale)];
        const projWgs = (lat, lng) => { const t67 = Georef.wgs84ToTwd67(lat, lng); return proj(t67[0], t67[1]); };

        let html = `<rect width="${W}" height="${H}" fill="#0d1218"/>`;
        for (const sh of align.sheets) {
            const b = sh.twd67Bounds;
            const [x1, y1] = proj(b.minX, b.maxY); const [x2, y2] = proj(b.maxX, b.minY);
            html += `<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${(x2 - x1).toFixed(1)}" height="${(y2 - y1).toFixed(1)}" fill="rgba(239,68,68,0.06)" stroke="#ef4444" stroke-width="1.5"/>`;
            html += `<text x="${(x1 + 6).toFixed(1)}" y="${(y1 + 16).toFixed(1)}" fill="#fca5a5" font-size="12" font-family="JetBrains Mono, monospace" font-weight="700">${esc(sh.sheetCode)}</text>`;
        }
        for (const eq of align.equipments) {
            if (!eq.geo) continue;
            const disp = state.displayPositions.get(eq.id) || { displayLat: eq.geo.lat, displayLng: eq.geo.lng };
            const [px, py] = projWgs(disp.displayLat, disp.displayLng);
            const ns = state.simResult?.nodeStates[eq.id] || { state: 'energized' };
            const fill = ns.state === 'de_energized' ? '#e11d48' : (ns.state === 'backfed' ? '#0284c7' : (eq.type === 'source' ? '#b8f33b' : '#22c55e'));
            const r = eq.id === state.selectedEqId ? 9 : 6;
            html += `<g class="geo-eq-pin" data-eq-id="${esc(eq.id)}" style="cursor:pointer;"><circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${r}" fill="${fill}" stroke="#0f1419" stroke-width="2"/><text x="${(px + 9).toFixed(1)}" y="${(py + 4).toFixed(1)}" fill="#f8fafc" font-size="10.5" font-weight="700">${esc(buildMarkerLabel(eq))}</text></g>`;
        }
        svg.innerHTML = html;
        svg.querySelectorAll('.geo-eq-pin').forEach(g => {
            g.addEventListener('click', () => selectEquipment(g.dataset.eqId, 'map'));
        });
    }

    function renderGeoView(feeder, refitMap) {
        const align = state.geoAlign;
        if (!align) return;
        $('geoAlignStats').textContent = `對位 ${align.stats.alignedCount}/${align.stats.totalEquipments}`;

        // Update calibration modal dropdowns
        const sheetSel = $('gcpSheetSelect');
        if (sheetSel) {
            const cur = sheetSel.value;
            sheetSel.innerHTML = align.sheets.map(s => `<option value="${esc(s.sheetCode)}">${esc(s.sheetCode)}</option>`).join('');
            if (cur && align.sheets.some(s => s.sheetCode === cur)) sheetSel.value = cur;
        }
        const traceSel = $('traceConnSelect');
        if (traceSel) {
            const cur = traceSel.value;
            traceSel.innerHTML = feeder.connections.map(c =>
                `<option value="${esc(c.id)}">${esc(c.from)} → ${esc(c.to)} (${c.lineType === 'underground' ? '地下' : '架空'})</option>`
            ).join('');
            if (cur) traceSel.value = cur;
        }

        renderLeafletMap(feeder, refitMap);
    }

    // === Bidirectional Sync ===
    function selectEquipment(eqId, sourcePane) {
        const feeder = getActiveFeeder();
        if (!feeder) return;
        const eq = feeder.equipments.find(e => e.id === eqId);
        if (!eq) return;

        state.selectedEqId = eq.id;

        // Highlight PDF hotspot
        document.querySelectorAll('.hotspot-hit').forEach(b => b.classList.toggle('is-selected', b.dataset.eqId === eq.id));

        // Update Leaflet marker highlight
        for (const [id, entry] of state.markerById.entries()) {
            const el = entry.marker.getElement();
            const badge = el ? el.querySelector('.fp-marker') : null;
            if (badge) badge.classList.toggle('is-selected', id === eq.id);
            entry.marker.setZIndexOffset(id === eq.id ? 1000 : 100);
        }

        // Sync opposite pane
        if (sourcePane === 'pdf' && state.leafletMap) {
            const m = state.markerById.get(eq.id);
            if (m) {
                state.leafletMap.flyTo([m.lat, m.lng], Math.max(state.leafletMap.getZoom(), 18), { duration: 0.45 });
            }
        } else if (sourcePane === 'map' && state.panZoom) {
            const stage = $('diagramStage');
            stage.classList.add('smooth-pan');
            const targetScale = Math.max(state.panZoom.getState().scale, 1.35);
            state.panZoom.focusPoint(eq.diagramPos.x, eq.diagramPos.y, targetScale);
        }

        openInfoSheet(eq, feeder);
    }

    function openInfoSheet(eq, feeder) {
        const sheet = $('infoSheet');
        const ns = state.simResult?.nodeStates[eq.id] || { state: 'energized', switchState: null, uncertainTopology: false };
        const stateLabel = ns.state === 'energized' ? '供電中' : (ns.state === 'backfed' ? '轉供中' : '停電影響');
        const stateClass = ns.state === 'energized' ? 'badge-ok' : (ns.state === 'backfed' ? 'badge-accent' : 'badge-danger');

        $('sheetBadges').innerHTML = [
            `<span class="badge ${stateClass}">${stateLabel}</span>`,
            `<span class="badge">${esc(eq.type)}</span>`,
            eq.starred ? `<span class="badge badge-warn">★ 標記</span>` : '',
            ns.uncertainTopology ? `<span class="badge badge-ug">拓樸待校正</span>` : ''
        ].filter(Boolean).join('');

        $('sheetTitle').textContent = eq.name;

        const geoLine = eq.geo
            ? `<span class="mono">${eq.geo.lat.toFixed(6)}, ${eq.geo.lng.toFixed(6)}</span>`
            : '尚未對位真實座標';
        const cs = eq.customerStats || {};
        const custLine = (cs.totalCustomers != null || cs.lvCustomers != null || cs.hvCustomers != null)
            ? `總計 ${cs.totalCustomers ?? '-'} 戶（低 ${cs.lvCustomers ?? '-'} / 高 ${cs.hvCustomers ?? '-'}）`
            : '尚無資料（欄位已預留）';

        $('sheetBody').innerHTML = `
            <div><b>圖號：</b><span class="mono">${esc(eq.gridCode || '—')}</span>　<b>開關：</b><span class="mono">${esc(eq.switchCode || '—')}</span>${ns.switchState ? ` (${ns.switchState === 'open' ? '斷開' : '投入'})` : ''}</div>
            <div><b>地址：</b>${esc(eq.address || '—')}</div>
            <div><b>座標：</b>${geoLine}　<b>用戶：</b>${esc(custLine)}</div>
            ${eq.capacityKw != null || eq.spec ? `<div><b>規格：</b>${eq.capacityKw != null ? `${eq.capacityKw} KW ` : ''}${esc(eq.spec || '')}</div>` : ''}
        `;

        const mapUrl = Loader.buildNoPowerMapUrl(eq, feeder, '../index.html');
        const tpcUrl = Loader.buildTpcToMapUrl();
        const isSwitch = eq.type === 'switch' || eq.type === 'tie_switch';
        const nextSwState = ns.switchState === 'open' ? 'closed' : 'open';

        $('sheetActions').innerHTML = `
            <a href="${esc(mapUrl)}" target="_blank" rel="noopener" class="pill-btn pill-accent">📍 在 NoPower 地圖定位</a>
            ${eq.gridCode ? `<button type="button" class="pill-btn" id="btnSheetTpc" data-grid="${esc(eq.gridCode)}" data-url="${esc(tpcUrl)}">⚡ TPCToMap ↗</button>` : ''}
            ${isSwitch ? `<button type="button" class="pill-btn" id="btnSheetToggleSw" data-eq="${esc(eq.id)}" data-next="${nextSwState}">${nextSwState === 'open' ? '切為斷開 (OPEN)' : '切為投入 (CLOSED)'}</button>` : ''}
        `;

        const btnTpc = $('btnSheetTpc');
        if (btnTpc) {
            btnTpc.addEventListener('click', () => {
                copyText(btnTpc.dataset.grid, '台電圖號');
                window.open(btnTpc.dataset.url, '_blank', 'noopener,noreferrer');
            });
        }
        const btnSw = $('btnSheetToggleSw');
        if (btnSw) {
            btnSw.addEventListener('click', () => {
                state.switchOverrides[btnSw.dataset.eq] = btnSw.dataset.next;
                recomputeAndRenderAll(false, false);
                showToast(`已切換開關 ${eq.switchCode || eq.id} → ${btnSw.dataset.next === 'open' ? '斷開' : '投入'}`);
            });
        }

        sheet.classList.remove('hidden');
    }

    function closeInfoSheet() {
        state.selectedEqId = null;
        $('infoSheet').classList.add('hidden');
        document.querySelectorAll('.hotspot-hit').forEach(b => b.classList.remove('is-selected'));
        for (const [, entry] of state.markerById.entries()) {
            const el = entry.marker.getElement();
            const badge = el ? el.querySelector('.fp-marker') : null;
            if (badge) badge.classList.remove('is-selected');
        }
    }

    // === Topology Panel ===
    function renderTopologyPanel(feeder) {
        const conns = feeder.connections || [];
        const active = conns.filter(c => c.reviewStatus !== 'rejected');
        const needsReview = active.filter(c => c.reviewStatus === 'needs_review').length;
        const low = active.filter(c => c.confidence === 'low').length;
        const ug = active.filter(c => c.lineType === 'underground').length;
        const verified = active.filter(c => c.reviewStatus === 'verified' || c.reviewStatus === 'manual').length;

        $('topoMetrics').innerHTML = `
            <div class="metric-box"><div class="metric-val">${active.length}</div><div class="metric-lbl">有效連線數</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--warn)">${needsReview}</div><div class="metric-lbl">待人工校正</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--ug)">${ug}</div><div class="metric-lbl">地下高壓線</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--deenergized)">${low}</div><div class="metric-lbl">低信心標記</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--energized)">${verified}</div><div class="metric-lbl">已人工確認</div></div>
        `;

        const eqOpts = feeder.equipments.map(eq => `<option value="${esc(eq.id)}">${esc(eq.switchCode || eq.id)} (${esc(eq.name.slice(0, 8))})</option>`).join('');
        $('manualFrom').innerHTML = eqOpts;
        $('manualTo').innerHTML = eqOpts;
        if (feeder.equipments.length > 1) $('manualTo').selectedIndex = 1;

        const filtered = conns.filter(c => {
            if (state.topoFilter === 'all') return true;
            if (state.topoFilter === 'needs_review') return c.reviewStatus === 'needs_review';
            if (state.topoFilter === 'low') return c.confidence === 'low';
            if (state.topoFilter === 'verified') return c.reviewStatus === 'verified' || c.reviewStatus === 'manual';
            if (state.topoFilter === 'underground') return c.lineType === 'underground';
            return true;
        });

        $('connectionList').innerHTML = filtered.map(c => {
            const cls = ['list-item', c.confidence === 'low' ? 'is-low' : (c.reviewStatus === 'needs_review' ? 'is-review' : '')].join(' ');
            const confBadge = c.confidence === 'low' ? 'badge-ug' : (c.confidence === 'medium' ? 'badge-warn' : 'badge-ok');
            const reasonsHtml = (c.reasons || []).map(r => `<span class="badge">${esc(r)}</span>`).join('');
            return `<div class="${cls}">
                <div>
                    <div class="item-title">${esc(c.from)} ↔ ${esc(c.to)} <span class="badge ${confBadge}">${esc(c.confidence)} ${c.confidenceScore != null ? Math.round(c.confidenceScore * 100) + '%' : ''}</span></div>
                    <div class="item-meta">類型：${c.lineType === 'underground' ? '地下高壓線' : (c.lineType === 'overhead' ? '架空線' : c.lineType)} · 狀態：${esc(c.reviewStatus)} · 地理折線：${c.geoPath?.points?.length ? `${c.geoPath.points.length} 點` : '無'}</div>
                    <div class="item-badges">${reasonsHtml}</div>
                </div>
                <div class="row-actions">
                    ${c.reviewStatus !== 'verified' && c.reviewStatus !== 'rejected' ? `<button type="button" class="pill-btn js-conn-verify" data-id="${esc(c.id)}">✓ 確認</button>` : ''}
                    ${c.reviewStatus !== 'rejected' ? `<button type="button" class="pill-btn js-conn-reject" data-id="${esc(c.id)}">✕ 刪除</button>` : `<button type="button" class="pill-btn js-conn-restore" data-id="${esc(c.id)}">↺ 復原</button>`}
                </div>
            </div>`;
        }).join('') || `<div class="status-note">此篩選條件下無連線資料。</div>`;

        $('connectionList').querySelectorAll('.js-conn-verify').forEach(b => b.addEventListener('click', () => {
            const c = feeder.connections.find(x => x.id === b.dataset.id);
            if (c) { c.reviewStatus = 'verified'; c.confidence = 'high'; recomputeAndRenderAll(false, false); showToast('已標記為人工確認'); }
        }));
        $('connectionList').querySelectorAll('.js-conn-reject').forEach(b => b.addEventListener('click', () => {
            const c = feeder.connections.find(x => x.id === b.dataset.id);
            if (c) { c.reviewStatus = 'rejected'; recomputeAndRenderAll(false, false); showToast('已從拓樸移除連線'); }
        }));
        $('connectionList').querySelectorAll('.js-conn-restore').forEach(b => b.addEventListener('click', () => {
            const c = feeder.connections.find(x => x.id === b.dataset.id);
            if (c) { c.reviewStatus = 'needs_review'; recomputeAndRenderAll(false, false); showToast('已復原為待校正'); }
        }));
    }

    // === Simulation Panel ===
    function renderSimulationPanel(feeder) {
        const res = state.simResult;
        if (!res) return;
        $('parallelTieAlert').classList.toggle('hidden', !res.parallelTieWarning);

        const custVal = res.customerImpact.hasData ? `${res.customerImpact.totalCustomers}` : '無資料';
        const custLbl = res.customerImpact.hasData
            ? `影響戶數（低${res.customerImpact.lvCustomers}/高${res.customerImpact.hvCustomers}）`
            : '影響戶數（預留欄位）';

        $('simMetrics').innerHTML = `
            <div class="metric-box"><div class="metric-val" style="color:${res.affectedEquipmentCount ? 'var(--deenergized)' : 'var(--energized)'}">${res.affectedEquipmentCount}</div><div class="metric-lbl">受影響設備數</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--backfed)">${res.backfedEquipmentCount}</div><div class="metric-lbl">轉供設備數</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--warn)">${res.affectedStarredCount}</div><div class="metric-lbl">受影響 ★ 標記</div></div>
            <div class="metric-box"><div class="metric-val">${res.affectedCapacityKw}</div><div class="metric-lbl">受影響容量 (KW)</div></div>
            <div class="metric-box"><div class="metric-val" style="font-size:1rem;">${custVal}</div><div class="metric-lbl">${custLbl}</div></div>
        `;

        const switches = feeder.equipments.filter(e => e.type === 'switch' || e.type === 'tie_switch');
        $('switchList').innerHTML = switches.map(sw => {
            const cur = res.nodeStates[sw.id]?.switchState || sw.normalState || 'closed';
            const isOpen = cur === 'open';
            return `<div class="list-item">
                <div>
                    <div class="item-title">${esc(sw.switchCode || sw.id)} · ${esc(sw.name)}</div>
                    <div class="item-meta">圖號：${esc(sw.gridCode || '—')} · ${sw.type === 'tie_switch' ? '聯絡開關（常開）' : '分段開關（常閉）'}</div>
                </div>
                <button type="button" class="pill-btn ${isOpen ? 'badge-danger' : 'pill-accent'} js-sim-sw" data-eq="${esc(sw.id)}" data-next="${isOpen ? 'closed' : 'open'}">
                    ${isOpen ? 'OPEN 斷開 → 點此投入' : 'CLOSED 投入 → 點此斷開'}
                </button>
            </div>`;
        }).join('');

        $('switchList').querySelectorAll('.js-sim-sw').forEach(btn => {
            btn.addEventListener('click', () => {
                state.switchOverrides[btn.dataset.eq] = btn.dataset.next;
                recomputeAndRenderAll(false, false);
            });
        });

        $('affectedList').innerHTML = res.affectedEquipments.map(eq => `
            <div class="list-item is-outage">
                <div>
                    <div class="item-title">${eq.starred ? '★ ' : ''}${esc(eq.name)}</div>
                    <div class="item-meta">圖號：${esc(eq.gridCode || '—')} · 地址：${esc(eq.address || '—')}${eq.capacityKw != null ? ` · ${eq.capacityKw} KW` : ''}</div>
                </div>
                <a href="${esc(Loader.buildNoPowerMapUrl(eq, feeder, '../index.html'))}" target="_blank" rel="noopener" class="pill-btn">📍 定位</a>
            </div>
        `).join('') || `<div class="status-note">✅ 目前無受停電影響設備。</div>`;
    }

    // === Screenshot Calibration ===
    function redrawCalibCanvas() {
        const canvas = $('calibCanvas');
        if (!canvas || !state.calibImg) return;
        const ctx = canvas.getContext('2d');
        canvas.width = state.calibImg.width;
        canvas.height = state.calibImg.height;
        ctx.drawImage(state.calibImg, 0, 0);

        state.calibGcps.forEach((p, idx) => {
            ctx.fillStyle = '#ef4444';
            ctx.beginPath(); ctx.arc(p.px, p.py, 7, 0, Math.PI * 2); ctx.fill();
            ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.stroke();
            ctx.fillStyle = '#fef08a'; ctx.font = 'bold 14px sans-serif';
            ctx.fillText(`${idx + 1}:${p.sheetCode}-${p.corner}`, p.px + 10, p.py - 8);
        });

        if (state.tracePixels.length > 0) {
            ctx.strokeStyle = '#c084fc'; ctx.lineWidth = 4; ctx.beginPath();
            state.tracePixels.forEach((pt, i) => { if (i === 0) ctx.moveTo(pt[0], pt[1]); else ctx.lineTo(pt[0], pt[1]); });
            ctx.stroke();
            state.tracePixels.forEach(pt => {
                ctx.fillStyle = '#a855f7'; ctx.beginPath(); ctx.arc(pt[0], pt[1], 5, 0, Math.PI * 2); ctx.fill();
            });
        }
    }

    async function handlePdfFileImport(file) {
        const buf = await file.arrayBuffer();
        let extracted = null;
        if (window.pdfjsLib && window.pdfjsLib.getDocument) {
            try {
                window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
                const pdf = await window.pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
                const page = await pdf.getPage(1);
                extracted = await PdfExt.extractFromPdfJsPage(page, window.pdfjsLib);
                state.pdfDocCache.set(`file:${file.name}`, pdf);
            } catch (e) {
                console.warn('PDF.js 抽取失敗，改用離線純 JS fallback', e);
            }
        }
        if (!extracted) extracted = PdfExt.extractFromRawPdfBuffer(new Uint8Array(buf));

        const hs = PdfExt.buildHotspotsFromText(extracted.textItems, { width: extracted.width, height: extracted.height }, {
            substationsByCode: getSubstationsMap()
        });
        const tr = Topo.analyzeTopologyFromVectors(hs.equipments, extracted.paths, {
            pageWidth: extracted.width,
            pageHeight: extracted.height,
            junctionDots: extracted.junctionDots,
            undergroundCues: hs.undergroundCues,
            undergroundMarkers: extracted.undergroundMarkers || []
        });

        const svgStr = typeof PdfExt.renderExtractedPdfToSvg === 'function' ? PdfExt.renderExtractedPdfToSvg(extracted) : '';
        const fallbackUrl = svgStr ? URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml' })) : null;
        state.diagramAssets.set(file.name, { kind: 'pdf', file, fallbackUrl });

        const fid = file.name.replace(/\.pdf$/i, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'PRIVATE1';
        const feeder = Schema.normalizeFeeder({
            feederId: fid,
            name: `${file.name}（本機匯入）`,
            isSyntheticDemo: false,
            diagram: { fileRef: file.name, pdfRef: file.name, mimeType: 'application/pdf', page: 1, width: extracted.width, height: extracted.height, sourceType: 'visio_pdf' },
            equipments: hs.equipments,
            connections: tr.connections,
            topologyStats: tr.topologyStats
        }, getSubstationsMap());

        state.dataset = Schema.normalizeFeederDataset({
            substations: state.dataset?.substations || [],
            feeders: [feeder, ...(state.dataset?.feeders || [])]
        });
        state.sourceContext = { jsonUrl: null, authType: 'none', scope: null };
        state.activeFeederId = feeder.feederId;
        state.renderedPdfKey = null;
        state.hasFittedMapForFeeder = null;
        state.switchOverrides = {};
        recomputeAndRenderAll(true, true);
    }

    async function loadDemoData() {
        const resp = await fetch('data/demo-cf54-synthetic.json');
        const json = await resp.json();
        state.dataset = Schema.normalizeFeederDataset(json);
        state.sourceContext = { jsonUrl: 'data/demo-cf54-synthetic.json', authType: 'none', scope: null };
        state.activeFeederId = state.dataset.feeders[0]?.feederId || null;
        state.renderedPdfKey = null;
        state.hasFittedMapForFeeder = null;
        state.switchOverrides = {};
        state.selectedEqId = null;
        recomputeAndRenderAll(true, true);
    }

    async function tryLoadPrivateFromQuery() {
        try {
            const sp = new URLSearchParams(window.location.search || '');
            const rel = (sp.get('private') || '').trim();
            if (!rel) return false;
            if (!/^(?:private|local-feeders)\/[^\\:?#]+\.json$/i.test(rel) || rel.includes('..')) {
                showToast('私人快速載入只接受 private/ 或 local-feeders/ 下的 .json 檔');
                return false;
            }
            const resp = await fetch(rel);
            if (!resp.ok) return false;
            const json = await resp.json();
            state.dataset = Schema.normalizeFeederDataset(json);
            state.sourceContext = { jsonUrl: rel, authType: 'none', scope: null };
            state.activeFeederId = state.dataset.feeders[0]?.feederId || null;
            state.renderedPdfKey = null;
            state.hasFittedMapForFeeder = null;
            state.switchOverrides = {};
            state.selectedEqId = null;
            recomputeAndRenderAll(true, true);
            showToast(`已載入私人饋線 ${state.activeFeederId || ''}`);
            return true;
        } catch (e) {
            return false;
        }
    }

    function refreshLayoutSizes() {
        if (state.panZoom) state.panZoom.fitToViewport(14);
        if (state.leafletMap) {
            setTimeout(() => state.leafletMap.invalidateSize(), 60);
        }
    }

    function bindEvents() {
        // Theme toggle
        $('btnThemeToggle').addEventListener('click', () => {
            const cur = document.documentElement.getAttribute('data-theme') || 'dark';
            const next = cur === 'dark' ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', next);
            try { localStorage.setItem('nopower_theme', next); } catch (e) { /* ignore */ }
            $('btnThemeToggle').textContent = next === 'dark' ? '☀️' : '🌙';
        });

        // 3 primary tabs
        document.querySelectorAll('.tab-item').forEach(btn => {
            btn.addEventListener('click', () => {
                const target = btn.dataset.tab;
                document.querySelectorAll('.tab-item').forEach(b => {
                    const active = b.dataset.tab === target;
                    b.classList.toggle('active', active);
                    b.setAttribute('aria-selected', String(active));
                });
                const map = { dual: 'tabDual', topology: 'tabTopology', sim: 'tabSim' };
                Object.entries(map).forEach(([k, id]) => $(id).classList.toggle('active', k === target));
                if (target === 'dual') refreshLayoutSizes();
            });
        });

        $('btnJumpToDual').addEventListener('click', () => {
            document.querySelector('.tab-item[data-tab="dual"]').click();
        });

        // Mobile layout switcher
        document.querySelectorAll('.layout-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                const layout = btn.dataset.layout;
                state.mobileLayout = layout;
                $('dualWorkspace').setAttribute('data-layout', layout);
                document.querySelectorAll('.layout-pill').forEach(b => b.classList.toggle('active', b === btn));
                refreshLayoutSizes();
            });
        });

        $('feederSelect').addEventListener('change', (e) => {
            state.activeFeederId = e.target.value;
            state.renderedPdfKey = null;
            state.hasFittedMapForFeeder = null;
            state.switchOverrides = {};
            closeInfoSheet();
            recomputeAndRenderAll(true, true);
        });

        // PDF pan/zoom
        state.panZoom = PanZoomMod.createPanZoom($('diagramViewport'), $('diagramStage'), {
            contentWidth: 1200,
            contentHeight: 760
        });
        $('diagramViewport').addEventListener('pointerdown', () => {
            $('diagramStage').classList.remove('smooth-pan');
        });
        $('btnZoomIn').addEventListener('click', () => { $('diagramStage').classList.remove('smooth-pan'); state.panZoom.zoomBy(1.25); });
        $('btnZoomOut').addEventListener('click', () => { $('diagramStage').classList.remove('smooth-pan'); state.panZoom.zoomBy(0.8); });
        $('btnZoomFit').addEventListener('click', () => { $('diagramStage').classList.remove('smooth-pan'); state.panZoom.fitToViewport(14); });

        $('btnToggleHotspots').addEventListener('click', (e) => {
            state.showHotspotBoxes = !state.showHotspotBoxes;
            e.target.classList.toggle('active', state.showHotspotBoxes);
            $('hotspotLayer').classList.toggle('show-boxes', state.showHotspotBoxes);
        });
        $('btnToggleTopoOverlay').addEventListener('click', (e) => {
            state.showTopoOverlay = !state.showTopoOverlay;
            e.target.classList.toggle('active', state.showTopoOverlay);
            renderViewer(getActiveFeeder(), false);
        });

        // Click transparent hotspot -> sync map + info card
        $('hotspotLayer').addEventListener('click', (e) => {
            if (state.panZoom && state.panZoom.wasDragged()) return;
            const btn = e.target.closest('.hotspot-hit');
            if (!btn) return;
            selectEquipment(btn.dataset.eqId, 'pdf');
        });

        // Map tools
        $('basemapSelect').addEventListener('change', (e) => switchBasemap(e.target.value));
        $('btnFitMap').addEventListener('click', () => {
            const feeder = getActiveFeeder();
            if (feeder) renderLeafletMap(feeder, true);
        });

        $('btnCloseSheet').addEventListener('click', closeInfoSheet);
        $('impactSummaryPill').addEventListener('click', () => {
            document.querySelector('.tab-item[data-tab="sim"]').click();
        });

        // Topology filters & manual edge
        document.querySelectorAll('.filter-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                state.topoFilter = btn.dataset.filter;
                document.querySelectorAll('.filter-pill').forEach(b => b.classList.toggle('active', b === btn));
                renderTopologyPanel(getActiveFeeder());
            });
        });

        $('btnAddManualEdge').addEventListener('click', () => {
            const feeder = getActiveFeeder();
            const from = $('manualFrom').value;
            const to = $('manualTo').value;
            const lineType = $('manualLineType').value;
            if (!feeder || !from || !to || from === to) return showToast('請選擇不同的起點與終點設備');
            feeder.connections.push({
                id: `manual_${Date.now()}`, from, to, lineType,
                confidence: 'high', confidenceScore: 1, reviewStatus: 'manual',
                reasons: ['人工補建連線'], polyline: [], geoPath: null
            });
            recomputeAndRenderAll(false, false);
            showToast(`已新增人工連線 ${from} ↔ ${to}`);
        });

        $('btnExportJson').addEventListener('click', () => {
            if (!state.dataset) return;
            const text = Schema.exportFeederBundle(state.dataset);
            const blob = new Blob([text], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `${state.activeFeederId || 'feeders'}-bundle.private.json`;
            a.click();
            URL.revokeObjectURL(a.href);
            showToast('已匯出饋線資料 JSON');
        });

        // Simulation
        $('chkIncludeUnverified').addEventListener('change', (e) => {
            state.includeUnverifiedEdges = e.target.checked;
            recomputeAndRenderAll(false, false);
        });
        $('btnResetSwitches').addEventListener('click', () => {
            state.switchOverrides = {};
            recomputeAndRenderAll(false, false);
            showToast('已恢復所有開關預設狀態');
        });

        // Calibration Modal
        $('btnOpenCalibModal').addEventListener('click', () => $('calibModal').classList.remove('hidden'));
        $('btnCloseCalibModal').addEventListener('click', () => $('calibModal').classList.add('hidden'));

        $('screenshotFileInput').addEventListener('change', (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            const img = new Image();
            img.onload = () => {
                state.calibImg = img; state.calibGcps = []; state.tracePixels = []; state.calibResult = null;
                $('calibStageWrap').classList.remove('hidden');
                $('calibStatusText').textContent = `已載入本機截圖：${file.name} (${img.width}×${img.height})。請點選圖號格角點。`;
                redrawCalibCanvas();
            };
            img.src = URL.createObjectURL(file);
        });

        $('calibModeSelect').addEventListener('change', (e) => {
            state.calibMode = e.target.value;
            const isTrace = state.calibMode === 'trace';
            $('gcpSheetSelect').classList.toggle('hidden', isTrace);
            $('gcpCornerSelect').classList.toggle('hidden', isTrace);
            $('traceConnSelect').classList.toggle('hidden', !isTrace);
            $('btnSaveTrace').classList.toggle('hidden', !isTrace);
        });

        $('calibCanvas').addEventListener('click', (e) => {
            if (!state.calibImg) return;
            const canvas = $('calibCanvas');
            const rect = canvas.getBoundingClientRect();
            const px = (e.clientX - rect.left) * (canvas.width / rect.width);
            const py = (e.clientY - rect.top) * (canvas.height / rect.height);
            if (state.calibMode === 'gcp') {
                const sheetCode = $('gcpSheetSelect').value;
                const corner = $('gcpCornerSelect').value;
                state.calibGcps.push({ sheetCode, corner, px: Number(px.toFixed(1)), py: Number(py.toFixed(1)) });
                $('gcpList').innerHTML = state.calibGcps.map((p, i) => `<div>#${i + 1} ${esc(p.sheetCode)} ${esc(p.corner)} → (${p.px}, ${p.py})</div>`).join('');
            } else {
                state.tracePixels.push([px, py]);
            }
            redrawCalibCanvas();
        });

        $('btnFitCalib').addEventListener('click', () => {
            const res = Georef.fitAffineFromGridGCPs(state.calibGcps);
            if (!res.ok) return showToast(res.error);
            state.calibResult = res;
            const feeder = getActiveFeeder();
            if (feeder) {
                feeder.geoReference.screenshotCalibration = {
                    imageRef: 'local-screenshot', imageWidth: state.calibImg?.width || null, imageHeight: state.calibImg?.height || null,
                    method: res.method, gridControlPoints: res.gridControlPoints, transformMatrix: res.transformMatrix, rmseMeters: res.rmseMeters
                };
            }
            $('calibStatusText').textContent = `✅ 對位成功（${res.method}，${res.pointCount} 點，RMSE: ${res.rmseMeters} m）`;
            showToast(`截圖對位完成，RMSE ${res.rmseMeters}m`);
        });

        $('btnSaveTrace').addEventListener('click', () => {
            if (!state.calibResult) return showToast('請先完成「求解仿射對位」');
            if (state.tracePixels.length < 2) return showToast('請至少點選 2 個折線節點');
            const feeder = getActiveFeeder();
            const conn = feeder?.connections.find(c => c.id === $('traceConnSelect').value);
            if (!conn) return;
            const pts = state.tracePixels.map(p => { const g = Georef.pixelToGeo(p[0], p[1], state.calibResult); return [g.lat, g.lng]; });
            conn.geoPath = {
                coordSystem: 'WGS84', points: pts, source: 'screenshot_digitized',
                isUndergroundRoute: conn.lineType === 'underground', verified: false, notes: '由本機私人截圖格線對位描繪'
            };
            state.tracePixels = [];
            redrawCalibCanvas();
            recomputeAndRenderAll(false, false);
            showToast(`已儲存 ${pts.length} 點地理折線至 ${conn.from} ↔ ${conn.to}`);
        });

        $('btnClearCalib').addEventListener('click', () => {
            state.calibGcps = []; state.tracePixels = []; state.calibResult = null;
            $('gcpList').innerHTML = ''; redrawCalibCanvas();
            $('calibStatusText').textContent = '已清除控制點與描繪折線。';
        });

        // Private modal
        $('btnOpenPrivateModal').addEventListener('click', () => $('privateModal').classList.remove('hidden'));
        $('btnClosePrivateModal').addEventListener('click', () => $('privateModal').classList.add('hidden'));

        $('privateFileInput').addEventListener('change', async (e) => {
            const files = e.target.files;
            if (!files || !files.length) return;
            const status = $('privateFileStatus');
            status.textContent = '正在讀取本機檔案...';
            try {
                const res = await Loader.parseImportedFiles(files);
                for (const [name, diag] of res.diagrams.entries()) {
                    if (diag.kind === 'svg') state.diagramAssets.set(name, { kind: 'svg', url: URL.createObjectURL(diag.file) });
                    if (diag.kind === 'pdf') await handlePdfFileImport(diag.file);
                }
                if (res.jsons.length > 0) {
                    const merged = Schema.normalizeFeederDataset(res.jsons[0].parsed);
                    state.dataset = merged;
                    state.sourceContext = { jsonUrl: null, authType: 'none', scope: null };
                    state.activeFeederId = merged.feeders[0]?.feederId || state.activeFeederId;
                    state.renderedPdfKey = null;
                    state.hasFittedMapForFeeder = null;
                    state.switchOverrides = {};
                    recomputeAndRenderAll(true, true);
                }
                status.textContent = `已匯入 JSON ${res.jsons.length} 份、圖檔 ${res.diagrams.size} 份（配對成功 ${res.paired.length}）。${res.errors.join(' ')}`;
                showToast('私人檔案匯入完成');
            } catch (err) {
                status.textContent = `匯入失敗：${err.message || err}`;
            }
        });

        $('btnLoadPrivateUrl').addEventListener('click', async () => {
            const url = $('privateUrlInput').value.trim();
            const authType = $('privateAuthType').value;
            const token = $('privateTokenInput').value;
            if (token) Loader.setSessionToken('private-url', token);
            $('privateUrlStatus').textContent = '連線中...';
            const res = await Loader.fetchPrivateResource(url, { authType, token, scope: 'private-url', responseType: 'json' });
            if (!res.ok) { $('privateUrlStatus').textContent = `❌ ${res.error}`; return; }
            try {
                const ds = Schema.normalizeFeederDataset(res.data);
                state.dataset = ds;
                state.sourceContext = { jsonUrl: url, authType, scope: 'private-url' };
                state.activeFeederId = ds.feeders[0]?.feederId || null;
                state.renderedPdfKey = null;
                state.hasFittedMapForFeeder = null;
                state.switchOverrides = {};
                recomputeAndRenderAll(true, true);
                $('privateUrlStatus').textContent = `✅ 已載入 ${ds.feeders.length} 條饋線（權杖僅存記憶體）`;
                $('privateModal').classList.add('hidden');
            } catch (err) {
                $('privateUrlStatus').textContent = `❌ JSON 格式錯誤：${err.message || err}`;
            }
        });

        $('btnClearToken').addEventListener('click', () => {
            Loader.clearSessionToken();
            $('privateTokenInput').value = '';
            showToast('已清除記憶體中的私人權杖');
        });

        $('btnReloadDemo').addEventListener('click', async () => {
            state.diagramAssets.clear();
            state.pdfDocCache.clear();
            await loadDemoData();
            $('privateModal').classList.add('hidden');
            showToast('已載回 CF54 示範假資料');
        });

        window.addEventListener('resize', refreshLayoutSizes);
    }

    async function init() {
        const theme = document.documentElement.getAttribute('data-theme') || 'dark';
        $('btnThemeToggle').textContent = theme === 'dark' ? '☀️' : '🌙';
        bindEvents();
        const loadedPrivate = await tryLoadPrivateFromQuery();
        if (!loadedPrivate) await loadDemoData();
    }

    init();
}());
