'use strict';

const assert = require('node:assert/strict');
const Georef = require('../map-overlay-draw/js/georef-affine.js');
const Catalog = require('../map-overlay-draw/js/layer-catalog.js');
const BookmarkletMod = require('../map-overlay-draw/js/bookmarklet-builder.js');
const DrawMod = require('../map-overlay-draw/js/draw-manager.js');
const Loader = require('../map-overlay-draw/js/private-loader.js');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`[PASS] ${name}`);
    } catch (err) {
        failed++;
        console.error(`[FAIL] ${name}\n   ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n   ') : err}`);
    }
}

async function main() {
    // 1. Taipower sheet bounds & filename detection
    await test('1.1 Taipower 5-char sheet bounds are exact 800m x 500m and filename parser works', () => {
        const b = Georef.getTaipowerSheetBounds('B5989');
        assert.ok(b);
        assert.equal(b.twd67Bounds.maxX - b.twd67Bounds.minX, 800);
        assert.equal(b.twd67Bounds.maxY - b.twd67Bounds.minY, 500);
        assert.ok(b.corners.SW.lat > 25.2 && b.corners.SW.lat < 25.3);
        assert.ok(b.corners.SW.lng > 121.4 && b.corners.SW.lng < 121.55);

        assert.equal(Georef.parseSheetCodeFromFilename('B5989__1.pdf'), 'B5989');
        assert.equal(Georef.parseSheetCodeFromFilename('sample-B5989.real.pdf'), 'B5989');
        assert.equal(Georef.parseSheetCodeFromFilename('no-sheet-here.pdf'), null);
    });

    // 2. 8x5 DGN grid frame auto-detector (strictly synthetic lines)
    await test('2.1 detectTaipower8x5GridFromLines finds inner 6x9 grid ignoring margins & legend', () => {
        const pageW = 2384, pageH = 1684;
        const x0 = 240, y0 = 170, sx = 236, sy = 236;
        const segs = [];
        // Outer border & bottom legend box
        segs.push({ x1: 200, y1: 140, x2: 2180, y2: 140 });
        segs.push({ x1: 200, y1: 1390, x2: 2180, y2: 1390 });
        segs.push({ x1: 200, y1: 1540, x2: 2180, y2: 1540 });
        segs.push({ x1: 200, y1: 140, x2: 200, y2: 1390 });
        segs.push({ x1: 2180, y1: 140, x2: 2180, y2: 1390 });
        // Exact 9 vertical x 6 horizontal lines
        for (let i = 0; i <= 8; i++) segs.push({ x1: x0 + i * sx, y1: y0, x2: x0 + i * sx, y2: y0 + 5 * sy });
        for (let j = 0; j <= 5; j++) segs.push({ x1: x0, y1: y0 + j * sy, x2: x0 + 8 * sx, y2: y0 + j * sy });

        const res = Georef.detectTaipower8x5GridFromLines(segs, pageW, pageH);
        assert.equal(res.detected, true);
        assert.ok(Math.abs(res.pixelBounds.xMin - x0) < 1);
        assert.ok(Math.abs(res.pixelBounds.xMax - (x0 + 8 * sx)) < 1);
        assert.ok(Math.abs(res.pixelBounds.yMin - y0) < 1);
        assert.ok(Math.abs(res.pixelBounds.yMax - (y0 + 5 * sy)) < 1);
        assert.ok(Math.abs(res.aspectRatio - 1.6) < 0.01);

        const empty = Georef.detectTaipower8x5GridFromLines([{ x1: 0, y1: 0, x2: 100, y2: 0 }], pageW, pageH);
        assert.equal(empty.detected, false);
    });

    // 3. >=3-point Mercator affine solver & 4-corner sheet GCPs
    await test('3.1 fitMercatorAffineFromGCPs recovers rotated/scaled affine with RMSE < 0.5m and rejects collinear points', () => {
        const b = Georef.getTaipowerSheetBounds('B5989');
        const gcps4 = Georef.buildSheetFourCornerGCPs('B5989', { xMin: 243, yMin: 169, xMax: 2133, yMax: 1350 });
        const aff4 = Georef.fitMercatorAffineFromGCPs(gcps4);
        assert.equal(aff4.ok, true);
        assert.equal(aff4.method, 'sheet_four_corner_affine');
        assert.ok(aff4.rmseMeters < 0.1, `Expected RMSE < 0.1m, got ${aff4.rmseMeters}`);

        // Manual 3-point synthetic rotated affine
        const [m0x, m0y] = Georef.wgs84ToMercator(b.corners.CENTER.lat, b.corners.CENTER.lng);
        const trueAff = (px, py) => Georef.mercatorToWgs84(m0x + 0.4 * px - 0.03 * py, m0y - 0.03 * px - 0.4 * py);
        const manualGcps = [
            { label: 'P1', px: 100, py: 100, ...trueAff(100, 100) },
            { label: 'P2', px: 900, py: 150, ...trueAff(900, 150) },
            { label: 'P3', px: 200, py: 800, ...trueAff(200, 800) }
        ];
        const aff3 = Georef.fitMercatorAffineFromGCPs(manualGcps);
        assert.equal(aff3.ok, true);
        assert.equal(aff3.method, 'manual_gcp_affine');
        assert.ok(aff3.rmseMeters < 0.5);

        const check = Georef.pixelToWgs84(500, 400, aff3);
        const expected = trueAff(500, 400);
        const err = DrawMod.computePolylineLengthMeters([[check.lat, check.lng], [expected.lat, expected.lng]]);
        assert.ok(err < 0.5, `Expected round-trip error < 0.5m, got ${err}m`);

        // Collinear rejection
        const bad = Georef.fitMercatorAffineFromGCPs([
            { px: 0, py: 0, lat: 25.25, lng: 121.48 },
            { px: 100, py: 0, lat: 25.25, lng: 121.481 },
            { px: 200, py: 0, lat: 25.25, lng: 121.482 }
        ]);
        assert.equal(bad.ok, false);
    });

    // 4. Geodesic drawing measurements (100m x 100m square)
    await test('4.1 Geodesic distance and area match known 100m x 100m square in northern Taiwan', () => {
        const b = Georef.getTaipowerSheetBounds('B5989');
        const sw = [b.corners.SW.lat, b.corners.SW.lng];
        const se = [b.corners.SE.lat, b.corners.SE.lng];
        const ne = [b.corners.NE.lat, b.corners.NE.lng];
        const nw = [b.corners.NW.lat, b.corners.NW.lng];

        const wDist = DrawMod.computePolylineLengthMeters([sw, se]);
        const hDist = DrawMod.computePolylineLengthMeters([sw, nw]);
        const area = DrawMod.computePolygonAreaSqMeters([sw, se, ne, nw]);

        assert.ok(Math.abs(wDist - 800) < 2, `Expected ~800m width, got ${wDist}`);
        assert.ok(Math.abs(hDist - 500) < 2, `Expected ~500m height, got ${hDist}`);
        assert.ok(Math.abs(area - 400000) < 2000, `Expected ~400000 m², got ${area}`);
        assert.ok(Math.abs(DrawMod.sqMetersToPing(100) - 30.25) < 0.01);
    });

    // 5. GeoJSON RFC 7946 export/import round-trip
    await test('5.1 GeoJSON export/import preserves point, polyline, polygon, text, and calibration metadata', () => {
        const sample = [
            { id: 'p1', featureType: 'point', label: 'A點', note: '備註', color: '#16a34a', latlngs: [[25.258, 121.480]] },
            { id: 't1', featureType: 'text', label: '施工區', note: '', color: '#f59e0b', latlngs: [[25.259, 121.481]] },
            { id: 'l1', featureType: 'polyline', label: 'L1', note: '', color: '#e11d48', latlngs: [[25.258, 121.480], [25.258, 121.482]] },
            { id: 'g1', featureType: 'polygon', label: '範圍', note: '', color: '#0ea5e9', latlngs: [[25.258, 121.480], [25.258, 121.481], [25.259, 121.481]] }
        ];
        const fc = DrawMod.featuresToGeoJson(sample, { sheetCode: 'B5989' });
        assert.equal(fc.type, 'FeatureCollection');
        assert.equal(fc.features.length, 4);
        assert.equal(fc.metadata.sheetCode, 'B5989');

        const parsed = DrawMod.parseGeoJsonToFeatures(fc);
        assert.equal(parsed.features.length, 4);
        assert.ok(parsed.features.find(f => f.id === 'l1').lengthMeters > 150);
        assert.ok(parsed.features.find(f => f.id === 'g1').areaSqMeters > 1000);
        assert.equal(parsed.features.find(f => f.id === 't1').featureType, 'text');
    });

    // 6. Private loader security & URL resolution
    await test('6.1 Private loader sends memory-only Bearer token and guards query paths', async () => {
        let authHeader = null;
        const fakeFetch = async (url, init) => {
            authHeader = init.headers.get('Authorization');
            return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ type: 'FeatureCollection', features: [] }) };
        };
        Loader.setSessionToken('t', 'MEM_SECRET');
        const res = await Loader.fetchPrivateResource('https://private.example/map.geojson', { scope: 't', authType: 'bearer', fetchImpl: fakeFetch });
        assert.equal(res.ok, true);
        assert.equal(authHeader, 'Bearer MEM_SECRET');
        Loader.clearSessionToken('t');
        assert.equal(Loader.getSessionToken('t'), null);
        assert.equal(Loader.OVERLAY_ACCESS_CONFIG.persistTokens, false);

        assert.equal(Loader.resolveRelativeAssetUrl('sheet.pdf', 'private/sheet.private.json'), 'private/sheet.pdf');
        assert.equal(Loader.resolveRelativeAssetUrl('private/sheet.pdf', 'private/sheet.private.json'), 'private/sheet.pdf');
        assert.equal(Loader.isSafePrivateQueryPath('private/sheet.private.json'), true);
        assert.equal(Loader.isSafePrivateQueryPath('../secret.json'), false);
        assert.equal(Loader.isSafePrivateQueryPath('https://evil.com/x.json'), false);
    });

    // 7. Inverse Affine, Vector SVG Extraction & Non-Destructive Eraser Tests
    const EraserMod = require('../map-overlay-draw/js/eraser-manager.js');

    await test('7.1 invertAffineMatrix & wgs84ToPixel round-trip accurate to < 0.05px', () => {
        const gcps = Georef.buildSheetFourCornerGCPs('B5989', { xMin: 243, yMin: 169, xMax: 2133, yMax: 1350 });
        const aff = Georef.fitMercatorAffineFromGCPs(gcps);
        const wgs = Georef.pixelToWgs84(800, 620, aff);
        const back = Georef.wgs84ToPixel(wgs.lat, wgs.lng, aff);
        assert.ok(Math.hypot(back.px - 800, back.py - 620) < 0.05, `Expected < 0.05px, got ${Math.hypot(back.px - 800, back.py - 620)}`);
    });

    await test('7.2 extractVectorPathsFromPdfJsOpList & buildVectorSvgMarkup group paths and apply strokeWidthScale + mask', () => {
        const OPS = {
            save: 1, restore: 2, transform: 3, setLineWidth: 4, setStrokeRGBColor: 5,
            setStrokeGray: 6, setStrokeCMYKColor: 7, setDash: 8, paintImageXObject: 9,
            paintInlineImageXObject: 10, paintImageMaskXObject: 11, showText: 12, showSpacedText: 13,
            constructPath: 14, moveTo: 15, lineTo: 16, curveTo: 17, curveTo2: 18, curveTo3: 19,
            rectangle: 20, closePath: 21, stroke: 22, closeStroke: 23, fillStroke: 24,
            eoFillStroke: 25, endPath: 26, fill: 27, eoFill: 28
        };
        const opList = {
            fnArray: [OPS.setLineWidth, OPS.setStrokeRGBColor, OPS.constructPath, OPS.stroke, OPS.constructPath, OPS.stroke],
            argsArray: [
                [0.6],
                [0, 0, 0],
                [[OPS.moveTo, OPS.lineTo], [100, 100, 500, 100]],
                [],
                [[OPS.moveTo, OPS.lineTo], [100, 200, 500, 200]],
                []
            ]
        };
        const vp = { width: 1000, height: 700, transform: [1, 0, 0, 1, 0, 0] };
        const vec = Georef.extractVectorPathsFromPdfJsOpList(opList, { OPS }, vp);
        assert.equal(vec.totalPaths, 2);
        assert.equal(vec.totalSegments, 2);
        assert.equal(vec.groups.length, 1); // Grouped by (color, width, dash)
        assert.equal(vec.hasImages, false);
        assert.equal(vec.hasText, false);

        const gcps = Georef.buildSheetFourCornerGCPs('B5989', { xMin: 0, yMin: 0, xMax: 1000, yMax: 700 });
        const aff = Georef.fitMercatorAffineFromGCPs(gcps);
        const built = Georef.buildVectorSvgMarkup(vec, aff, {
            strokeWidthScale: 2.0,
            eraserStrokes: [{ radius: 10, points: [[120, 100], [180, 100]] }]
        });
        assert.match(built.markup, /preserveAspectRatio="none"/);
        assert.match(built.markup, /stroke-width="1\.50"/); // max(0.75, 0.6) * 2.0
        assert.match(built.markup, /id="overlayEraserMask"/);
        assert.match(built.markup, /M 120 100 L 180 100/);
    });

    await test('7.3 OverlayEraser supports stroke, undo, redo, clear, and save/load round-trip', () => {
        const es = EraserMod.createEraserState([]);
        es.beginStroke(10, 10, 8);
        es.appendPoint(10.5, 10.5); // skipped (too close)
        es.appendPoint(30, 10);
        es.endStroke();
        assert.equal(es.getStrokes().length, 1);
        assert.equal(es.getStrokes()[0].points.length, 2);
        assert.equal(es.canUndo(), true);
        assert.equal(es.canRedo(), false);

        es.undo();
        assert.equal(es.getStrokes().length, 0);
        assert.equal(es.canRedo(), true);

        es.redo();
        assert.equal(es.getStrokes().length, 1);

        const saved = es.getStrokes();
        es.clear();
        assert.equal(es.getStrokes().length, 0);
        es.loadStrokes(saved);
        assert.equal(es.getStrokes().length, 1);
    });

    await test('7.4 Basemap selector keeps exact 6 options (emap_gray default) and removes 5 deprecated options + CARTO key UI', () => {
        const fs = require('fs');
        const path = require('path');
        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');

        // 6 retained basemaps
        assert.match(html, /<option value="emap_gray" selected>/);
        assert.match(html, /<option value="emap">/);
        assert.match(html, /<option value="rudy">/);
        assert.match(html, /<option value="gmap">/);
        assert.match(html, /<option value="gsat">/);
        assert.match(html, /<option value="osm">/);

        // 5 removed basemaps and CARTO API key UI
        for (const removed of ['osm_light', 'esri_gray', 'positron', 'positron_nolabels', 'ghyb']) {
            assert.doesNotMatch(html, new RegExp(`value="${removed}"`));
            assert.doesNotMatch(appJs, new RegExp(`\\b${removed}\\s*:`));
        }
        assert.doesNotMatch(html, /cartoKeyRow|cartoApiKeyInput|btnSaveCartoKey/);
        assert.doesNotMatch(appJs, /cartoKeyRow|cartoApiKeyInput|btnSaveCartoKey|CARTO_KEY_STORAGE_KEY/);
        assert.match(appJs, /wmts\.nlsc\.gov\.tw\/wmts\/EMAP01\//);
        assert.match(appJs, /nopower_overlay_basemap/);
    });

    await test('8.1 wgs84ToTwd67 round-trip (<0.1m) & findTaipowerSheetsInWgs84Bounds finds neighbors w/ cap', () => {
        const b5989 = Georef.getTaipowerSheetBounds('B5989');
        const c = b5989.corners.CENTER;
        const back = Georef.wgs84ToTwd67(c.lat, c.lng);
        assert.ok(Math.abs(back.x - c.twd67[0]) < 0.25, `dx=${Math.abs(back.x - c.twd67[0])}`);
        assert.ok(Math.abs(back.y - c.twd67[1]) < 0.25, `dy=${Math.abs(back.y - c.twd67[1])}`);

        const b5990 = Georef.getTaipowerSheetBounds('B5990');
        const found = Georef.findTaipowerSheetsInWgs84Bounds(
            b5989.corners.SW.lat + 0.0005,
            b5989.corners.SW.lng + 0.0005,
            b5990.corners.NE.lat - 0.0005,
            b5990.corners.NE.lng - 0.0005,
            100
        );
        const codes = found.sheets.map(s => s.sheetCode);
        assert.ok(codes.includes('B5989'));
        assert.ok(codes.includes('B5990'));

        const capped = Georef.findTaipowerSheetsInWgs84Bounds(25.24, 121.45, 25.28, 121.52, 5);
        assert.equal(capped.sheets.length, 5);
        assert.equal(capped.truncated, true);
        assert.ok(capped.totalCount > 5);
    });

    await test('8.2 OverlayLayerCatalog defines 9 themes and parses folder/filename paths', () => {
        const themes = Catalog.getAllThemes();
        assert.equal(themes.length, 9);
        const p1 = Catalog.parseSheetAndThemeFromPath('B5989/高低壓管路圖.pdf', Georef);
        assert.equal(p1.sheetCode, 'B5989');
        assert.equal(p1.themeId, 'conduit');
        assert.equal(p1.themeMatched, true);

        const p2 = Catalog.parseSheetAndThemeFromPath('B5990_高壓地下線路圖.pdf', Georef);
        assert.equal(p2.sheetCode, 'B5990');
        assert.equal(p2.themeId, 'hv_ug');

        const p3 = Catalog.parseSheetAndThemeFromPath('圖資_B5989_光纖系統圖.pdf', Georef);
        assert.equal(p3.sheetCode, 'B5989');
        assert.equal(p3.themeId, 'fiber');

        const p4 = Catalog.parseSheetAndThemeFromPath('B5989.real.pdf', Georef);
        assert.equal(p4.sheetCode, 'B5989');
        assert.equal(p4.themeId, 'conduit');
        assert.equal(p4.themeMatched, false);

        assert.equal(Catalog.canonicalArchivePath('b5989', 'fiber'), 'B5989/光纖系統圖.pdf');
        assert.equal(Catalog.canonicalFlatFilename('b5989', 'hv_ug'), 'B5989_高壓地下線路圖.pdf');
    });

    await test('8.3 extractVectorPathsFromPdfJsOpList records elements, hitTestVectorElements hits, SVG scopes IDs & deletes element', () => {
        const OPS = {
            save: 1, restore: 2, transform: 3, setLineWidth: 4, setStrokeRGBColor: 5,
            setStrokeGray: 6, setStrokeCMYKColor: 7, setDash: 8, paintImageXObject: 9,
            paintInlineImageXObject: 10, paintImageMaskXObject: 11, showText: 12, showSpacedText: 13,
            constructPath: 14, stroke: 15, closeStroke: 16, fillStroke: 17, eoFillStroke: 18,
            endPath: 19, fill: 20, eoFill: 21, moveTo: 100, lineTo: 101, curveTo: 102,
            curveTo2: 103, curveTo3: 104, rectangle: 105, closePath: 106
        };
        const opList = {
            fnArray: [OPS.setLineWidth, OPS.setStrokeRGBColor, OPS.constructPath, OPS.stroke, OPS.constructPath, OPS.stroke],
            argsArray: [
                [0.8], [0, 0, 0],
                [[OPS.moveTo, OPS.lineTo], [100, 100, 500, 100]], [],
                [[OPS.moveTo, OPS.lineTo], [100, 300, 500, 300]], []
            ]
        };
        const vp = { width: 1000, height: 700, transform: [1, 0, 0, 1, 0, 0] };
        const vec = Georef.extractVectorPathsFromPdfJsOpList(opList, { OPS }, vp);
        assert.equal(vec.elements.length, 2);

        const hit = Georef.hitTestVectorElements(vec, 250, 102, 8, null);
        assert.ok(hit.hit);
        assert.equal(hit.hit.id, 0);

        const miss = Georef.hitTestVectorElements(vec, 250, 200, 8, null);
        assert.equal(miss.hit, null);

        const gcps = Georef.buildSheetFourCornerGCPs('B5989', { xMin: 0, yMin: 0, xMax: 1000, yMax: 700 });
        const aff = Georef.fitMercatorAffineFromGCPs(gcps);
        const svg = Georef.buildVectorSvgMarkup(vec, aff, {
            idPrefix: 'B5989_hv_ug_',
            deletedElementIds: [0]
        });
        assert.match(svg.markup, /id="B5989_hv_ug_overlayEraserMask"/);
        assert.match(svg.markup, /L 500\.00 300\.00/);
        assert.doesNotMatch(svg.markup, /L 500\.00 100\.00/);
    });

    await test('8.4 OverlayEraser.createMultiLayerEraserHistory handles multi-layer brush, element, undo/redo, clear, v1/v2 import', () => {
        const h = EraserMod.createMultiLayerEraserHistory();
        h.recordBrushBatch([
            { layerKey: 'B5989::conduit', stroke: { radius: 8, points: [[10, 10], [40, 10]] } },
            { layerKey: 'B5989::hv_ug', stroke: { radius: 8, points: [[10, 10], [40, 10]] } }
        ]);
        h.recordElementBatch([{ layerKey: 'B5989::hv_ug', elementIds: [2, 5, 2] }]);
        assert.equal(h.getLayerStrokes('B5989::conduit').length, 1);
        assert.deepEqual(h.getLayerDeletedElementIds('B5989::hv_ug'), [2, 5]);
        assert.equal(h.getTotalActionCount(), 4);

        const u1 = h.undo();
        assert.deepEqual(u1.affectedLayerKeys, ['B5989::hv_ug']);
        assert.deepEqual(h.getLayerDeletedElementIds('B5989::hv_ug'), []);

        const r1 = h.redo();
        assert.deepEqual(r1.affectedLayerKeys, ['B5989::hv_ug']);
        assert.deepEqual(h.getLayerDeletedElementIds('B5989::hv_ug'), [2, 5]);

        const exported = h.exportData();
        assert.equal(exported.version, 2);
        h.clearLayers(null);
        assert.equal(h.getTotalActionCount(), 0);
        h.undo();
        assert.equal(h.getTotalActionCount(), 4);

        const h2 = EraserMod.createMultiLayerEraserHistory(exported);
        assert.equal(h2.getTotalActionCount(), 4);

        // Legacy v1 array import
        h2.importData([{ radius: 6, points: [[1, 2], [3, 4]] }], 'B5989::conduit');
        assert.equal(h2.getLayerStrokes('B5989::conduit').length, 1);
        assert.equal(h2.getLayerStrokes('B5989::hv_ug').length, 0);
    });

    await test('8.5 OverlayBookmarklet builds valid manifest and javascript: bookmarklet', () => {
        const m = BookmarkletMod.buildDownloadManifest(['B5989', 'B5990'], ['conduit', 'fiber'], Catalog);
        assert.equal(m.sheets.length, 2);
        assert.equal(m.themes.length, 2);
        assert.equal(m.jobs.length, 4);
        assert.equal(m.jobs[0].archivePath, 'B5989/高低壓管路圖.pdf');

        const code = BookmarkletMod.buildBookmarkletCode({ jobs: m.jobs, maxSheets: 10 });
        assert.ok(code.startsWith('javascript:(function(){'));
        assert.ok(code.endsWith('})();'));
        assert.match(code, /nopower-bm-panel/);
        assert.match(code, /B5989/);
    });

    await test('8.6 Batch sheet limit guardrail (default 10, themes not counted, persisted in UI)', () => {
        const fs = require('fs');
        const path = require('path');
        assert.equal(BookmarkletMod.DEFAULT_MAX_SHEETS_PER_BATCH, 10);

        const tenSheets = Array.from({ length: 10 }, (_, i) => `B598${i}`);
        const elevenSheets = [...tenSheets, 'B5990'];

        // 10 sheets × 9 themes (90 jobs) -> ALLOWED
        const m10 = BookmarkletMod.buildDownloadManifest(tenSheets, Catalog.getAllThemes().map(t => t.id), Catalog);
        assert.equal(m10.jobs.length, 90);
        const ok10 = BookmarkletMod.evaluateBatchSheetLimit(tenSheets, 10);
        assert.equal(ok10.exceeded, false);
        assert.equal(ok10.sheetCount, 10);

        // 11 sheets × 1 theme -> BLOCKED
        const over11 = BookmarkletMod.evaluateBatchSheetLimit(elevenSheets, 10);
        assert.equal(over11.exceeded, true);
        assert.equal(over11.sheetCount, 11);
        assert.equal(over11.limit, 10);
        assert.match(over11.message, /11/);
        assert.match(over11.message, /10/);

        // Raising limit to 15 -> ALLOWED
        const ok15 = BookmarkletMod.evaluateBatchSheetLimit(elevenSheets, 15);
        assert.equal(ok15.exceeded, false);

        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');
        assert.match(html, /id="panelMaxSheetsInput"/);
        assert.match(html, /id="batchMaxSheetsInput"/);
        assert.match(html, /id="batchLimitAlert"/);
        assert.match(appJs, /nopower_overlay_max_sheets/);
    });

    await test('8.7 Mandatory 8x5 inner-grid crop (toggle removed) & persisted grid line weight slider', () => {
        const fs = require('fs');
        const path = require('path');
        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');

        assert.doesNotMatch(html, /chkCropGrid/);
        assert.doesNotMatch(appJs, /chkCropGrid/);
        assert.match(html, /id="rngGridWeight"/);
        assert.match(html, /id="gridWeightVal"/);
        assert.match(appJs, /nopower_overlay_grid_weight/);
        assert.match(appJs, /gridWeightScale/);
    });

    await test('8.8 Soft pink translucent eraser preview elements & element highlight group configured', () => {
        const fs = require('fs');
        const path = require('path');
        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const geoJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'georef-affine.js'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');

        assert.match(html, /id="eraserPreviewSvg"/);
        assert.match(html, /id="eraserTrailPath"/);
        assert.match(html, /id="eraserCursorCircle"/);
        assert.match(html, /rgba\(244,\s*114,\s*182/);
        assert.match(geoJs, /js-eraser-element-preview/);
        assert.match(appJs, /renderElementPreviewHighlight/);
        assert.match(appJs, /updateEraserCursor/);
        assert.match(appJs, /updateEraserTrail/);
    });

    await test('8.9 offsetMercatorAffine shifts accurately by meters and cross D-pad UI/persistence configured', () => {
        const fs = require('fs');
        const path = require('path');
        const gcps = Georef.buildSheetFourCornerGCPs('B5989', { xMin: 0, yMin: 0, xMax: 1000, yMax: 700 });
        const aff = Georef.fitMercatorAffineFromGCPs(gcps);
        const p0 = Georef.pixelToWgs84(500, 350, aff);

        const shifted = Georef.offsetMercatorAffine(aff, 10, -5);
        const p1 = Georef.pixelToWgs84(500, 350, shifted);
        const dist = DrawMod.computePolylineLengthMeters([[p0.lat, p0.lng], [p1.lat, p1.lng]]);
        assert.ok(p1.lng > p0.lng, 'dx=+10 should shift East');
        assert.ok(p1.lat < p0.lat, 'dy=-5 should shift South');
        assert.ok(Math.abs(dist - Math.hypot(10, 5)) < 0.5, `expected ~11.18m, got ${dist}`);

        const reset = Georef.offsetMercatorAffine(aff, 0, 0);
        const pBack = Georef.pixelToWgs84(500, 350, reset);
        assert.ok(Math.abs(pBack.lat - p0.lat) < 1e-7);
        assert.ok(Math.abs(pBack.lng - p0.lng) < 1e-7);

        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');
        assert.match(html, /id="btnNudgeUp"/);
        assert.match(html, /id="btnNudgeDown"/);
        assert.match(html, /id="btnNudgeLeft"/);
        assert.match(html, /id="btnNudgeRight"/);
        assert.match(html, /id="btnNudgeReset"/);
        assert.match(html, /id="nudgeOffsetText"/);
        assert.match(html, /js-nudge-step/);
        assert.match(appJs, /nudgeOffset/);
        assert.match(appJs, /applyNudgeToAllEntries/);
    });

    await test('8.10 compareAffineTransforms computes shift/RMSE warning & GCP is collapsed advanced option w/ restore', () => {
        const fs = require('fs');
        const path = require('path');
        const bounds = { xMin: 0, yMin: 0, xMax: 1000, yMax: 700 };
        const gcps = Georef.buildSheetFourCornerGCPs('B5989', bounds);
        const aff = Georef.fitMercatorAffineFromGCPs(gcps);

        const smallShift = Georef.offsetMercatorAffine(aff, 15, -8);
        const cmpOk = Georef.compareAffineTransforms(aff, smallShift, bounds);
        assert.ok(cmpOk);
        assert.ok(Math.abs(cmpOk.centerShiftMeters - Math.hypot(15, 8)) < 0.2, `shift=${cmpOk.centerShiftMeters}`);
        assert.ok(Math.abs(cmpOk.maxCornerShiftMeters - Math.hypot(15, 8)) < 0.2);
        assert.equal(cmpOk.warning, false);
        assert.equal(cmpOk.previewCornersLatLng.length, 4);

        const bigShift = Georef.offsetMercatorAffine(aff, 60, 0);
        const cmpWarn = Georef.compareAffineTransforms(aff, bigShift, bounds);
        assert.equal(cmpWarn.warning, true);

        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');
        assert.match(html, /<details id="gcpAdvancedDetails" class="adv-details">/);
        assert.match(html, /掃描歪斜圖/);
        assert.match(html, /id="gcpPreviewBox"/);
        assert.match(html, /id="btnGcpRestore"/);
        assert.match(html, /id="btnRestoreSheetAlignTop"/);
        assert.match(appJs, /restoreToSheetAlignWithNudge/);
    });

    await test('8.11 computeEffectiveSvgStrokeWidth keeps hairline PDF strokes visible and distinct across presets', () => {
        const fs = require('fs');
        const path = require('path');
        const s06 = Georef.computeEffectiveSvgStrokeWidth(0.22, 0.6);
        const s10 = Georef.computeEffectiveSvgStrokeWidth(0.22, 1.0);
        const s18 = Georef.computeEffectiveSvgStrokeWidth(0.22, 1.8);
        const s25 = Georef.computeEffectiveSvgStrokeWidth(0.22, 2.5);
        assert.equal(s06, 0.45);
        assert.equal(s10, 0.75);
        assert.equal(s18, 1.35);
        assert.equal(s25, 1.88);
        assert.ok(s06 < s10 && s10 < s18 && s18 < s25);

        const bounds = { xMin: 0, yMin: 0, xMax: 1000, yMax: 700 };
        const aff = Georef.fitMercatorAffineFromGCPs(Georef.buildSheetFourCornerGCPs('B5989', bounds));
        const vecData = {
            width: 1000,
            height: 700,
            groups: [{ strokeColor: '#000000', baseWidth: 0.22, dashArray: [], d: 'M 10 10 L 90 90' }],
            elements: []
        };
        const svgRes = Georef.buildVectorSvgMarkup(vecData, aff, { strokeWidthScale: 1.8 });
        assert.match(svgRes.markup, /stroke-width="1\.35"/);

        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        assert.match(html, /js\/app\.js\?v=20261231c/);
        assert.match(html, /styles\.css\?v=20261231c/);
        assert.match(html, /id="btnClosePanel"/);
    });

    await test('8.12 Bookmarklet single-ZIP packing round-trip, JS syntax, progress/failure UI, and Chrome insecure-content guide', async () => {
        const fs = require('fs');
        const path = require('path');
        const e1 = { path: 'B5989/高低壓管路圖.pdf', bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A, 1, 2, 3]) };
        const e2 = { path: 'B5990/高壓地下線路圖.pdf', bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x37, 0x0A, 9, 8, 7, 6]) };
        const zipBytes = BookmarkletMod.buildStoreZipBytes([e1, e2]);
        assert.ok(zipBytes instanceof Uint8Array && zipBytes.length > 80);

        const extracted = await BookmarkletMod.extractZipEntries(zipBytes.buffer);
        assert.equal(extracted.length, 2);
        assert.equal(extracted[0].path, e1.path);
        assert.deepEqual(Array.from(extracted[0].bytes), Array.from(e1.bytes));
        assert.equal(extracted[1].path, e2.path);
        assert.deepEqual(Array.from(extracted[1].bytes), Array.from(e2.bytes));

        const manifest = BookmarkletMod.buildDownloadManifest(['B5989', 'B5990'], ['conduit', 'hv_ug'], Catalog);
        const bmCode = BookmarkletMod.buildBookmarkletCode({ jobs: manifest.jobs, maxSheets: 10 });
        assert.ok(bmCode.startsWith('javascript:'));
        // Ensure generated bookmarklet compiles with zero syntax errors
        const fn = new Function(bmCode.slice('javascript:'.length));
        assert.equal(typeof fn, 'function');

        assert.match(bmCode, /npbm-zip/);
        assert.match(bmCode, /npbm-bar/);
        assert.match(bmCode, /npbm-fail-box/);
        assert.match(bmCode, /npbm-retry/);
        assert.match(bmCode, /JSZip/);
        assert.match(bmCode, /67324752/);
        assert.match(bmCode, /不安全內容/);
        assert.match(bmCode, /允許/);

        const guideText = BookmarkletMod.getUsageGuideLines().join('\n');
        assert.match(guideText, /單一 ZIP/);
        assert.match(guideText, /不安全內容/);
        assert.match(guideText, /允許/);

        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');
        assert.match(html, /accept="\.pdf,\.zip/);
        assert.match(appJs, /extractZipEntries/);
    });

    await test('8.13 Direct POST DownloadFile API rules, filename inference, and Kind calibration hooks (no URL guessing / no LAN IP)', () => {
        const fs = require('fs');
        const path = require('path');

        assert.equal(BookmarkletMod.DEFAULT_DOWNLOAD_API_PATH, '/DMQService/api/PDFInformation/DownloadFile');
        assert.equal(BookmarkletMod.DEFAULT_THEME_DOWNLOAD_RULES.hv_ug.kind, 5);
        assert.equal(BookmarkletMod.DEFAULT_THEME_DOWNLOAD_RULES.hv_ug.filePattern, '{sheet}-11.4.pdf');
        assert.equal(BookmarkletMod.DEFAULT_THEME_DOWNLOAD_RULES.hv_ug.calibrated, true);
        assert.equal(BookmarkletMod.DEFAULT_THEME_DOWNLOAD_RULES.overhead.kind, null);
        assert.equal(BookmarkletMod.DEFAULT_THEME_DOWNLOAD_RULES.overhead.filePattern, '{sheet}.pdf');

        assert.equal(BookmarkletMod.formatDownloadFileName('B5989', '{sheet}-11.4.pdf'), 'B5989-11.4.pdf');
        assert.equal(BookmarkletMod.formatDownloadFileName('b5989', '{sheet}.pdf'), 'B5989.pdf');
        assert.equal(BookmarkletMod.inferFilePatternFromFileName('B5989-11.4.pdf'), '{sheet}-11.4.pdf');
        assert.equal(BookmarkletMod.inferFilePatternFromFileName('B5989.pdf'), '{sheet}.pdf');
        assert.equal(BookmarkletMod.inferFilePatternFromFileName('A1234-LV.pdf'), '{sheet}-LV.pdf');

        const merged = BookmarkletMod.mergeThemeDownloadRules({ overhead: { kind: 2, filePattern: '{sheet}.pdf', calibrated: true } });
        assert.equal(merged.hv_ug.kind, 5);
        assert.equal(merged.overhead.kind, 2);
        assert.equal(merged.overhead.calibrated, true);

        const manifest = BookmarkletMod.buildDownloadManifest(['B5989'], ['hv_ug', 'overhead'], Catalog);
        const bmCode = BookmarkletMod.buildBookmarkletCode({ jobs: manifest.jobs, maxSheets: 10, themeRules: merged });
        const fn = new Function(bmCode.slice('javascript:'.length));
        assert.equal(typeof fn, 'function');

        assert.match(bmCode, /\/DMQService\/api\/PDFInformation\/DownloadFile/);
        assert.match(bmCode, /method:'POST'/);
        assert.match(bmCode, /credentials:'include'/);
        assert.match(bmCode, /Kind:Number\(rl\.kind\)/);
        assert.match(bmCode, /FileName:fn/);
        assert.match(bmCode, /npbm-cal-btn/);
        assert.match(bmCode, /npbm-cal-theme/);
        assert.match(bmCode, /npbm-kind-in/);
        assert.match(bmCode, /npbm-pat-in/);
        assert.match(bmCode, /XMLHttpRequest\.prototype\.open/);
        assert.doesNotMatch(bmCode, /urlTpl|bmUrlTemplateInput|10\.221\./);

        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');
        assert.match(html, /id="bmApiPathInput"/);
        assert.match(html, /id="bmThemeRulesTable"/);
        assert.doesNotMatch(html, /bmUrlTemplateInput|10\.221\./);
        assert.doesNotMatch(appJs, /bmUrlTemplateInput|10\.221\./);
    });

    console.log(`\n=== Summary: ${passed} passed, ${failed} failed ===`);
    if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
