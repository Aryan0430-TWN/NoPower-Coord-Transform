/* eraser-manager.js - 非破壞性疊圖橡皮擦遮罩管理（筆刷大小、復原/重做、私人設定匯出入） (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.OverlayEraser = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const EARTH_CIRCUMFERENCE_M = 40075016.68557849;

    function cloneStroke(s) {
        return {
            radius: Number(s.radius) || 6,
            points: Array.isArray(s.points)
                ? s.points.map(p => [Number(Number(p[0]).toFixed(2)), Number(Number(p[1]).toFixed(2))])
                : []
        };
    }

    function strokeToSvgPathD(stroke) {
        const pts = stroke && Array.isArray(stroke.points) ? stroke.points : [];
        if (pts.length === 0) return '';
        if (pts.length === 1) {
            const x = pts[0][0], y = pts[0][1];
            return `M ${x} ${y} L ${(x + 0.1).toFixed(2)} ${y}`;
        }
        const parts = [`M ${pts[0][0]} ${pts[0][1]}`];
        for (let i = 1; i < pts.length; i++) {
            parts.push(`L ${pts[i][0]} ${pts[i][1]}`);
        }
        return parts.join(' ');
    }

    /**
     * 將螢幕像素筆刷半徑換算為原始 PDF 座標空間半徑（依目前地圖 zoom 與 affine 縮放比例）
     */
    function screenRadiusPxToPdfRadius(brushPx, mapZoom, lat, affineResult) {
        const rPx = Math.max(2, Number(brushPx) || 12);
        const z = Number(mapZoom) || 18;
        const mPerScreenPx = (EARTH_CIRCUMFERENCE_M * Math.cos((Number(lat) || 25) * Math.PI / 180)) / (256 * Math.pow(2, z));
        const m = affineResult && affineResult.matrix;
        if (!m) return rPx;
        // 1 PDF px 對應多少 Mercator 公尺
        const scaleX = Math.hypot(m.a, m.d);
        const scaleY = Math.hypot(m.b, m.e);
        const mercPerPdfPx = Math.max(1e-6, (scaleX + scaleY) / 2);
        const mercPerScreenPx = mPerScreenPx / Math.max(0.1, Math.cos((Number(lat) || 25) * Math.PI / 180));
        return Number(((rPx * mercPerScreenPx) / mercPerPdfPx).toFixed(2));
    }

    function createEraserState(initialStrokes) {
        let strokes = Array.isArray(initialStrokes)
            ? initialStrokes.filter(s => s && Array.isArray(s.points) && s.points.length > 0).map(cloneStroke)
            : [];
        let redoStack = [];
        let activeStroke = null;

        return {
            beginStroke(px, py, radiusPdfPt) {
                const r = Math.max(0.5, Number(radiusPdfPt) || 6);
                activeStroke = {
                    radius: Number(r.toFixed(2)),
                    points: [[Number(Number(px).toFixed(2)), Number(Number(py).toFixed(2))]]
                };
                return activeStroke;
            },
            appendPoint(px, py) {
                if (!activeStroke) return false;
                const x = Number(Number(px).toFixed(2));
                const y = Number(Number(py).toFixed(2));
                const last = activeStroke.points[activeStroke.points.length - 1];
                const minDist = Math.max(0.4, activeStroke.radius * 0.22);
                if (last && Math.hypot(x - last[0], y - last[1]) < minDist) {
                    return false;
                }
                activeStroke.points.push([x, y]);
                return true;
            },
            endStroke() {
                if (!activeStroke) return null;
                const finished = activeStroke;
                activeStroke = null;
                if (finished.points.length > 0) {
                    strokes.push(finished);
                    redoStack = [];
                    return finished;
                }
                return null;
            },
            cancelActiveStroke() {
                activeStroke = null;
            },
            getActiveStroke() {
                return activeStroke;
            },
            undo() {
                if (strokes.length === 0) return null;
                const s = strokes.pop();
                redoStack.push(s);
                return s;
            },
            redo() {
                if (redoStack.length === 0) return null;
                const s = redoStack.pop();
                strokes.push(s);
                return s;
            },
            clear() {
                if (strokes.length === 0) return false;
                redoStack = [];
                strokes = [];
                activeStroke = null;
                return true;
            },
            canUndo: () => strokes.length > 0,
            canRedo: () => redoStack.length > 0,
            getStrokes: () => strokes.map(cloneStroke),
            getAllRenderStrokes: () => activeStroke ? [...strokes, activeStroke] : strokes,
            loadStrokes(arr) {
                strokes = Array.isArray(arr)
                    ? arr.filter(s => s && Array.isArray(s.points) && s.points.length > 0).map(cloneStroke)
                    : [];
                redoStack = [];
                activeStroke = null;
                return strokes.length;
            }
        };
    }

    function createMultiLayerEraserHistory(initialData) {
        // layerKey -> { strokes: [], deletedElements: [] }
        let layers = new Map();
        let undoStack = [];
        let redoStack = [];

        const ensureLayer = (key) => {
            if (!layers.has(key)) layers.set(key, { strokes: [], deletedElements: [] });
            return layers.get(key);
        };

        const snapshotLayers = () => {
            const snap = {};
            for (const [k, v] of layers.entries()) {
                snap[k] = {
                    strokes: v.strokes.map(cloneStroke),
                    deletedElements: v.deletedElements.slice()
                };
            }
            return snap;
        };

        const restoreSnapshot = (snap) => {
            const affected = new Set(layers.keys());
            layers = new Map();
            for (const [k, v] of Object.entries(snap || {})) {
                affected.add(k);
                layers.set(k, {
                    strokes: Array.isArray(v.strokes) ? v.strokes.map(cloneStroke) : [],
                    deletedElements: Array.isArray(v.deletedElements) ? v.deletedElements.slice() : []
                });
            }
            return Array.from(affected);
        };

        const applyAction = (action, direction) => {
            const affected = new Set();
            if (action.type === 'brush') {
                if (direction === 'undo') {
                    for (const e of action.entries) {
                        const l = ensureLayer(e.layerKey);
                        l.strokes.pop();
                        affected.add(e.layerKey);
                    }
                } else {
                    for (const e of action.entries) {
                        const l = ensureLayer(e.layerKey);
                        l.strokes.push(cloneStroke(e.stroke));
                        affected.add(e.layerKey);
                    }
                }
            } else if (action.type === 'element') {
                if (direction === 'undo') {
                    for (const e of action.entries) {
                        const l = ensureLayer(e.layerKey);
                        const rem = new Set(e.elementIds);
                        l.deletedElements = l.deletedElements.filter(id => !rem.has(id));
                        affected.add(e.layerKey);
                    }
                } else {
                    for (const e of action.entries) {
                        const l = ensureLayer(e.layerKey);
                        const cur = new Set(l.deletedElements);
                        for (const id of e.elementIds) {
                            if (!cur.has(id)) {
                                cur.add(id);
                                l.deletedElements.push(id);
                            }
                        }
                        affected.add(e.layerKey);
                    }
                }
            } else if (action.type === 'clear') {
                const targetSnap = direction === 'undo' ? action.before : action.after;
                for (const k of restoreSnapshot(targetSnap)) affected.add(k);
            }
            return { affectedLayerKeys: Array.from(affected) };
        };

        const api = {
            recordBrushBatch(entries) {
                const valid = (Array.isArray(entries) ? entries : [])
                    .filter(e => e && e.layerKey && e.stroke && Array.isArray(e.stroke.points) && e.stroke.points.length > 0)
                    .map(e => ({ layerKey: e.layerKey, stroke: cloneStroke(e.stroke) }));
                if (valid.length === 0) return { affectedLayerKeys: [] };
                const action = { type: 'brush', entries: valid };
                for (const e of valid) ensureLayer(e.layerKey).strokes.push(cloneStroke(e.stroke));
                undoStack.push(action);
                redoStack = [];
                return { affectedLayerKeys: Array.from(new Set(valid.map(e => e.layerKey))) };
            },
            recordElementBatch(entries) {
                const valid = [];
                for (const e of (Array.isArray(entries) ? entries : [])) {
                    if (!e || !e.layerKey || !Array.isArray(e.elementIds) || e.elementIds.length === 0) continue;
                    const l = ensureLayer(e.layerKey);
                    const cur = new Set(l.deletedElements);
                    const added = [];
                    for (const rawId of e.elementIds) {
                        const id = Number(rawId);
                        if (Number.isFinite(id) && !cur.has(id)) {
                            cur.add(id);
                            added.push(id);
                        }
                    }
                    if (added.length > 0) {
                        l.deletedElements.push(...added);
                        valid.push({ layerKey: e.layerKey, elementIds: added });
                    }
                }
                if (valid.length === 0) return { affectedLayerKeys: [] };
                undoStack.push({ type: 'element', entries: valid });
                redoStack = [];
                return { affectedLayerKeys: valid.map(e => e.layerKey) };
            },
            clearLayers(layerKeys) {
                const targets = Array.isArray(layerKeys) && layerKeys.length > 0
                    ? new Set(layerKeys)
                    : null;
                let hasAny = false;
                for (const [k, v] of layers.entries()) {
                    if ((!targets || targets.has(k)) && (v.strokes.length > 0 || v.deletedElements.length > 0)) {
                        hasAny = true;
                        break;
                    }
                }
                if (!hasAny) return { affectedLayerKeys: [] };
                const before = snapshotLayers();
                const affected = [];
                for (const [k, v] of layers.entries()) {
                    if (!targets || targets.has(k)) {
                        v.strokes = [];
                        v.deletedElements = [];
                        affected.push(k);
                    }
                }
                const after = snapshotLayers();
                undoStack.push({ type: 'clear', before, after });
                redoStack = [];
                return { affectedLayerKeys: affected };
            },
            undo() {
                if (undoStack.length === 0) return { affectedLayerKeys: [] };
                const action = undoStack.pop();
                redoStack.push(action);
                return applyAction(action, 'undo');
            },
            redo() {
                if (redoStack.length === 0) return { affectedLayerKeys: [] };
                const action = redoStack.pop();
                undoStack.push(action);
                return applyAction(action, 'redo');
            },
            canUndo: () => undoStack.length > 0,
            canRedo: () => redoStack.length > 0,
            getTotalActionCount() {
                let total = 0;
                for (const v of layers.values()) {
                    total += v.strokes.length + v.deletedElements.length;
                }
                return total;
            },
            getLayerStrokes(layerKey) {
                const l = layers.get(layerKey);
                return l ? l.strokes.map(cloneStroke) : [];
            },
            getLayerDeletedElementIds(layerKey) {
                const l = layers.get(layerKey);
                return l ? l.deletedElements.slice() : [];
            },
            getLayerDeletedSet(layerKey) {
                const l = layers.get(layerKey);
                return l ? new Set(l.deletedElements) : new Set();
            },
            exportData() {
                const out = {};
                for (const [k, v] of layers.entries()) {
                    if (v.strokes.length > 0 || v.deletedElements.length > 0) {
                        out[k] = {
                            strokes: v.strokes.map(cloneStroke),
                            deletedElements: v.deletedElements.slice()
                        };
                    }
                }
                return { version: 2, layers: out };
            },
            importData(data, fallbackLayerKey) {
                const affected = new Set(layers.keys());
                layers = new Map();
                undoStack = [];
                redoStack = [];
                if (Array.isArray(data)) {
                    // Legacy v1 array of strokes
                    const fk = fallbackLayerKey || 'default';
                    const valid = data.filter(s => s && Array.isArray(s.points) && s.points.length > 0).map(cloneStroke);
                    if (valid.length > 0) {
                        layers.set(fk, { strokes: valid, deletedElements: [] });
                        affected.add(fk);
                    }
                } else if (data && typeof data === 'object' && data.layers && typeof data.layers === 'object') {
                    for (const [k, v] of Object.entries(data.layers)) {
                        if (!v || typeof v !== 'object') continue;
                        const strokes = Array.isArray(v.strokes)
                            ? v.strokes.filter(s => s && Array.isArray(s.points) && s.points.length > 0).map(cloneStroke)
                            : [];
                        const deletedElements = Array.isArray(v.deletedElements)
                            ? Array.from(new Set(v.deletedElements.map(Number).filter(Number.isFinite)))
                            : [];
                        if (strokes.length > 0 || deletedElements.length > 0) {
                            layers.set(k, { strokes, deletedElements });
                            affected.add(k);
                        }
                    }
                }
                return Array.from(affected);
            }
        };

        if (initialData) api.importData(initialData);
        return api;
    }

    return {
        strokeToSvgPathD,
        screenRadiusPxToPdfRadius,
        createEraserState,
        createMultiLayerEraserHistory
    };
}));
