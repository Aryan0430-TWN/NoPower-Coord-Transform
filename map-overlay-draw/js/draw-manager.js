/* draw-manager.js - 測距/面積計算、RFC 7946 GeoJSON 匯出入與 Leaflet 互動繪圖編輯器 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.OverlayDrawManager = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const EARTH_R = 6371008.8;
    const PING_PER_SQM = 0.3025;
    const RAD = Math.PI / 180;

    function haversineMeters(a, b) {
        const lat1 = a[0] * RAD, lat2 = b[0] * RAD;
        const dLat = (b[0] - a[0]) * RAD;
        const dLng = (b[1] - a[1]) * RAD;
        const s = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
        return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)));
    }

    function computePolylineLengthMeters(latlngs) {
        if (!Array.isArray(latlngs) || latlngs.length < 2) return 0;
        let total = 0;
        for (let i = 1; i < latlngs.length; i++) {
            total += haversineMeters(latlngs[i - 1], latlngs[i]);
        }
        return Number(total.toFixed(2));
    }

    /**
     * Chamberlin-Duquette 球面多邊形面積（平方公尺）
     */
    function computePolygonAreaSqMeters(latlngs) {
        if (!Array.isArray(latlngs) || latlngs.length < 3) return 0;
        const pts = latlngs.slice();
        const first = pts[0], last = pts[pts.length - 1];
        if (first[0] !== last[0] || first[1] !== last[1]) pts.push(first);
        let sum = 0;
        for (let i = 0; i < pts.length - 1; i++) {
            const p1 = pts[i], p2 = pts[i + 1];
            sum += (p2[1] - p1[1]) * RAD * (2 + Math.sin(p1[0] * RAD) + Math.sin(p2[0] * RAD));
        }
        return Number(Math.abs(sum * EARTH_R * EARTH_R / 2).toFixed(2));
    }

    function sqMetersToPing(m2) {
        return Number((Number(m2 || 0) * PING_PER_SQM).toFixed(2));
    }

    function formatDistance(m) {
        const v = Number(m || 0);
        return v >= 1000 ? `${(v / 1000).toFixed(3)} km` : `${v.toFixed(1)} m`;
    }

    function formatArea(m2) {
        const v = Number(m2 || 0);
        const ping = sqMetersToPing(v);
        if (v >= 10000) return `${(v / 10000).toFixed(3)} 公頃 (${ping.toLocaleString()} 坪)`;
        return `${v.toFixed(1)} m² (${ping.toFixed(1)} 坪)`;
    }

    function recalcMetrics(item) {
        if (!item) return item;
        if (item.featureType === 'polyline') {
            item.lengthMeters = computePolylineLengthMeters(item.latlngs);
            item.areaSqMeters = null;
        } else if (item.featureType === 'polygon') {
            const closed = item.latlngs.length >= 3 ? [...item.latlngs, item.latlngs[0]] : item.latlngs;
            item.lengthMeters = computePolylineLengthMeters(closed);
            item.areaSqMeters = computePolygonAreaSqMeters(item.latlngs);
        } else {
            item.lengthMeters = null;
            item.areaSqMeters = null;
        }
        return item;
    }

    function featuresToGeoJson(items, metadata) {
        const features = (items || []).map((it) => {
            recalcMetrics(it);
            let geometry;
            if (it.featureType === 'point' || it.featureType === 'text') {
                const pt = it.latlngs[0] || [0, 0];
                geometry = { type: 'Point', coordinates: [Number(pt[1].toFixed(7)), Number(pt[0].toFixed(7))] };
            } else if (it.featureType === 'polyline') {
                geometry = {
                    type: 'LineString',
                    coordinates: it.latlngs.map(p => [Number(p[1].toFixed(7)), Number(p[0].toFixed(7))])
                };
            } else {
                const ring = it.latlngs.map(p => [Number(p[1].toFixed(7)), Number(p[0].toFixed(7))]);
                if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
                    ring.push([ring[0][0], ring[0][1]]);
                }
                geometry = { type: 'Polygon', coordinates: [ring] };
            }
            return {
                type: 'Feature',
                properties: {
                    id: it.id,
                    featureType: it.featureType,
                    label: it.label || '',
                    note: it.note || '',
                    color: it.color || '#e11d48',
                    lengthMeters: it.lengthMeters,
                    areaSqMeters: it.areaSqMeters,
                    createdAt: it.createdAt || new Date().toISOString()
                },
                geometry
            };
        });
        const fc = { type: 'FeatureCollection', features };
        if (metadata && typeof metadata === 'object') fc.metadata = metadata;
        return fc;
    }

    function parseGeoJsonToFeatures(geojson) {
        if (!geojson || typeof geojson !== 'object') {
            throw new Error('無效的 GeoJSON 物件');
        }
        const rawList = geojson.type === 'FeatureCollection'
            ? (Array.isArray(geojson.features) ? geojson.features : [])
            : (geojson.type === 'Feature' ? [geojson] : []);
        if (!rawList.length && geojson.type !== 'FeatureCollection') {
            throw new Error('不支援的 GeoJSON 類型，請提供 FeatureCollection 或 Feature');
        }

        const out = [];
        let idx = 0;
        for (const f of rawList) {
            if (!f || !f.geometry || !f.geometry.type) continue;
            const props = f.properties || {};
            const gt = f.geometry.type;
            const coords = f.geometry.coordinates;
            let featureType = props.featureType || null;
            let latlngs = [];

            if (gt === 'Point' && Array.isArray(coords) && coords.length >= 2) {
                latlngs = [[Number(coords[1]), Number(coords[0])]];
                if (!featureType) featureType = props.label && props.isText ? 'text' : 'point';
            } else if (gt === 'LineString' && Array.isArray(coords)) {
                latlngs = coords.map(c => [Number(c[1]), Number(c[0])]);
                featureType = 'polyline';
            } else if (gt === 'Polygon' && Array.isArray(coords) && Array.isArray(coords[0])) {
                const ring = coords[0].map(c => [Number(c[1]), Number(c[0])]);
                if (ring.length >= 4 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) {
                    ring.pop();
                }
                latlngs = ring;
                featureType = 'polygon';
            } else {
                continue;
            }

            if (latlngs.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) continue;
            const item = {
                id: props.id || `f_${Date.now()}_${++idx}`,
                featureType: ['point', 'polyline', 'polygon', 'text'].includes(featureType) ? featureType : 'point',
                label: String(props.label || ''),
                note: String(props.note || ''),
                color: String(props.color || (featureType === 'polygon' ? '#0ea5e9' : (featureType === 'polyline' ? '#e11d48' : '#b8f33b'))),
                latlngs,
                lengthMeters: null,
                areaSqMeters: null,
                createdAt: props.createdAt || new Date().toISOString()
            };
            recalcMetrics(item);
            out.push(item);
        }
        return { features: out, metadata: geojson.metadata || null };
    }

    function escapeHtml(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    /**
     * 建立 Leaflet 互動繪圖與頂點編輯控制器（手機友善：單指點繪圖、雙指縮放保持原生 Leaflet 手勢）
     */
    function createLeafletDrawController(map, callbacks) {
        const cb = callbacks || {};
        const featuresGroup = L.layerGroup().addTo(map);
        const draftGroup = L.layerGroup().addTo(map);
        const handlesGroup = L.layerGroup().addTo(map);

        let mode = 'view'; // 'view' | 'point' | 'polyline' | 'polygon' | 'text'
        let items = [];
        let selectedId = null;
        let draftPts = [];
        let idSeq = 1;

        function nextId(prefix) {
            return `${prefix}_${Date.now().toString(36)}_${idSeq++}`;
        }

        function emitChange() {
            if (typeof cb.onChange === 'function') cb.onChange(items.slice(), selectedId);
        }

        function emitDraftStatus() {
            if (typeof cb.onDraftChange === 'function') {
                let text = '';
                if (mode === 'polyline') {
                    text = draftPts.length >= 2
                        ? `線段 ${draftPts.length} 點 · 長度 ${formatDistance(computePolylineLengthMeters(draftPts))}`
                        : `點選地圖新增折線節點（目前 ${draftPts.length} 點）`;
                } else if (mode === 'polygon') {
                    text = draftPts.length >= 3
                        ? `多邊形 ${draftPts.length} 點 · 面積 ${formatArea(computePolygonAreaSqMeters(draftPts))}`
                        : `點選地圖新增範圍頂點（至少 3 點，目前 ${draftPts.length} 點）`;
                } else if (mode === 'point') {
                    text = '點選地圖放置標記點';
                } else if (mode === 'text') {
                    text = '點選地圖放置文字標註';
                }
                cb.onDraftChange({ mode, count: draftPts.length, text });
            }
        }

        function renderHandles() {
            handlesGroup.clearLayers();
            if (!selectedId) return;
            const item = items.find(x => x.id === selectedId);
            if (!item) return;

            item.latlngs.forEach((pt, idx) => {
                const handle = L.marker([pt[0], pt[1]], {
                    draggable: true,
                    zIndexOffset: 1500,
                    icon: L.divIcon({
                        className: 'draw-vertex-wrap',
                        html: '<div class="draw-vertex-handle"></div>',
                        iconSize: [18, 18],
                        iconAnchor: [9, 9]
                    })
                });
                handle.on('drag', (ev) => {
                    const ll = ev.target.getLatLng();
                    item.latlngs[idx] = [ll.lat, ll.lng];
                    recalcMetrics(item);
                    renderFeatures(true);
                    if (typeof cb.onSelect === 'function') cb.onSelect(item);
                });
                handle.on('dragend', () => {
                    emitChange();
                });
                handle.addTo(handlesGroup);
            });
        }

        function renderFeatures(skipHandles) {
            featuresGroup.clearLayers();
            for (const it of items) {
                const isSel = it.id === selectedId;
                const col = it.color || '#e11d48';
                if (it.featureType === 'point') {
                    const pt = it.latlngs[0];
                    const marker = L.marker([pt[0], pt[1]], {
                        icon: L.divIcon({
                            className: 'draw-point-wrap',
                            html: `<div class="draw-point-pin${isSel ? ' is-selected' : ''}" style="background:${escapeHtml(col)};">${escapeHtml(it.label || '點')}</div>`,
                            iconSize: [0, 0]
                        }),
                        zIndexOffset: isSel ? 900 : 400
                    });
                    marker.on('click', (e) => { L.DomEvent.stopPropagation(e); select(it.id); });
                    marker.addTo(featuresGroup);
                } else if (it.featureType === 'text') {
                    const pt = it.latlngs[0];
                    const marker = L.marker([pt[0], pt[1]], {
                        icon: L.divIcon({
                            className: 'draw-text-wrap',
                            html: `<div class="draw-text-label${isSel ? ' is-selected' : ''}" style="border-color:${escapeHtml(col)};">${escapeHtml(it.label || '標註')}</div>`,
                            iconSize: [0, 0]
                        }),
                        zIndexOffset: isSel ? 900 : 450
                    });
                    marker.on('click', (e) => { L.DomEvent.stopPropagation(e); select(it.id); });
                    marker.addTo(featuresGroup);
                } else if (it.featureType === 'polyline' && it.latlngs.length >= 2) {
                    const line = L.polyline(it.latlngs, {
                        color: col, weight: isSel ? 6 : 4, opacity: 0.92
                    });
                    line.on('click', (e) => { L.DomEvent.stopPropagation(e); select(it.id); });
                    line.addTo(featuresGroup);
                    const mid = it.latlngs[Math.floor(it.latlngs.length / 2)];
                    if (it.label || it.lengthMeters) {
                        L.marker([mid[0], mid[1]], {
                            interactive: false,
                            icon: L.divIcon({
                                className: 'draw-measure-wrap',
                                html: `<div class="draw-measure-chip">${escapeHtml(it.label ? `${it.label} · ` : '')}${formatDistance(it.lengthMeters)}</div>`,
                                iconSize: [0, 0]
                            })
                        }).addTo(featuresGroup);
                    }
                } else if (it.featureType === 'polygon' && it.latlngs.length >= 3) {
                    const poly = L.polygon(it.latlngs, {
                        color: col, weight: isSel ? 4.5 : 3, fillColor: col, fillOpacity: isSel ? 0.28 : 0.16
                    });
                    poly.on('click', (e) => { L.DomEvent.stopPropagation(e); select(it.id); });
                    poly.addTo(featuresGroup);
                    const c = poly.getBounds().getCenter();
                    L.marker([c.lat, c.lng], {
                        interactive: false,
                        icon: L.divIcon({
                            className: 'draw-measure-wrap',
                            html: `<div class="draw-measure-chip">${escapeHtml(it.label ? `${it.label} · ` : '')}${formatArea(it.areaSqMeters)}</div>`,
                            iconSize: [0, 0]
                        })
                    }).addTo(featuresGroup);
                }
            }
            if (!skipHandles) renderHandles();
        }

        function renderDraft() {
            draftGroup.clearLayers();
            if (!draftPts.length) return;
            if (mode === 'polyline') {
                L.polyline(draftPts, { color: '#f59e0b', weight: 3.5, dashArray: '6 5' }).addTo(draftGroup);
            } else if (mode === 'polygon') {
                if (draftPts.length >= 3) {
                    L.polygon(draftPts, { color: '#0ea5e9', weight: 2.5, dashArray: '6 5', fillOpacity: 0.15 }).addTo(draftGroup);
                } else if (draftPts.length === 2) {
                    L.polyline(draftPts, { color: '#0ea5e9', weight: 2.5, dashArray: '6 5' }).addTo(draftGroup);
                }
            }
            draftPts.forEach(p => {
                L.circleMarker([p[0], p[1]], { radius: 5, color: '#fff', weight: 2, fillColor: '#f59e0b', fillOpacity: 1 }).addTo(draftGroup);
            });
        }

        function select(id) {
            selectedId = id || null;
            renderFeatures(false);
            const item = selectedId ? items.find(x => x.id === selectedId) || null : null;
            if (typeof cb.onSelect === 'function') cb.onSelect(item);
        }

        function setMode(nextMode) {
            if (mode !== nextMode) {
                draftPts = [];
                draftGroup.clearLayers();
            }
            mode = nextMode || 'view';
            map.getContainer().style.cursor = mode === 'view' ? '' : 'crosshair';
            emitDraftStatus();
        }

        function finishDraft() {
            if (mode === 'polyline' && draftPts.length >= 2) {
                const it = recalcMetrics({
                    id: nextId('line'), featureType: 'polyline', label: '', note: '', color: '#e11d48',
                    latlngs: draftPts.slice(), createdAt: new Date().toISOString()
                });
                items.push(it);
                draftPts = [];
                draftGroup.clearLayers();
                setMode('view');
                select(it.id);
                emitChange();
                return it;
            }
            if (mode === 'polygon' && draftPts.length >= 3) {
                const it = recalcMetrics({
                    id: nextId('poly'), featureType: 'polygon', label: '', note: '', color: '#0ea5e9',
                    latlngs: draftPts.slice(), createdAt: new Date().toISOString()
                });
                items.push(it);
                draftPts = [];
                draftGroup.clearLayers();
                setMode('view');
                select(it.id);
                emitChange();
                return it;
            }
            return null;
        }

        function undoLastVertex() {
            if (draftPts.length > 0) {
                draftPts.pop();
                renderDraft();
                emitDraftStatus();
            }
        }

        function cancelDraft() {
            draftPts = [];
            draftGroup.clearLayers();
            emitDraftStatus();
        }

        function onMapClick(e) {
            if (typeof cb.shouldInterceptMapClick === 'function' && cb.shouldInterceptMapClick(e)) {
                return;
            }
            const pt = [e.latlng.lat, e.latlng.lng];
            if (mode === 'view') {
                select(null);
                return;
            }
            if (mode === 'point') {
                const it = recalcMetrics({
                    id: nextId('pt'), featureType: 'point', label: `點位 ${items.length + 1}`, note: '', color: '#16a34a',
                    latlngs: [pt], createdAt: new Date().toISOString()
                });
                items.push(it);
                setMode('view');
                select(it.id);
                emitChange();
                return;
            }
            if (mode === 'text') {
                const text = typeof cb.promptText === 'function' ? cb.promptText() : '文字標註';
                if (text === null) return;
                const it = recalcMetrics({
                    id: nextId('txt'), featureType: 'text', label: text || '文字標註', note: '', color: '#f59e0b',
                    latlngs: [pt], createdAt: new Date().toISOString()
                });
                items.push(it);
                setMode('view');
                select(it.id);
                emitChange();
                return;
            }
            if (mode === 'polyline' || mode === 'polygon') {
                draftPts.push(pt);
                renderDraft();
                emitDraftStatus();
            }
        }

        map.on('click', onMapClick);

        return {
            setMode,
            getMode: () => mode,
            getItems: () => items.slice(),
            select,
            finishDraft,
            undoLastVertex,
            cancelDraft,
            updateFeatureProps(id, patch) {
                const it = items.find(x => x.id === id);
                if (!it) return null;
                if (patch.label !== undefined) it.label = String(patch.label);
                if (patch.note !== undefined) it.note = String(patch.note);
                if (patch.color !== undefined) it.color = String(patch.color);
                renderFeatures(false);
                emitChange();
                return it;
            },
            deleteFeature(id) {
                const before = items.length;
                items = items.filter(x => x.id !== id);
                if (selectedId === id) selectedId = null;
                renderFeatures(false);
                if (typeof cb.onSelect === 'function') cb.onSelect(null);
                if (items.length !== before) emitChange();
            },
            clearAll() {
                items = [];
                selectedId = null;
                draftPts = [];
                draftGroup.clearLayers();
                renderFeatures(false);
                if (typeof cb.onSelect === 'function') cb.onSelect(null);
                emitChange();
            },
            exportGeoJson(metadata) {
                return featuresToGeoJson(items, metadata);
            },
            importGeoJson(geojson, opts) {
                const parsed = parseGeoJsonToFeatures(geojson);
                if (opts && opts.merge) items = [...items, ...parsed.features];
                else items = parsed.features;
                selectedId = null;
                renderFeatures(false);
                emitChange();
                return parsed;
            }
        };
    }

    return {
        computePolylineLengthMeters,
        computePolygonAreaSqMeters,
        sqMetersToPing,
        formatDistance,
        formatArea,
        featuresToGeoJson,
        parseGeoJsonToFeatures,
        createLeafletDrawController
    };
}));
