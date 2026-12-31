'use strict';

const assert = require('node:assert/strict');
const Georef = require('../map-overlay-draw/js/georef-affine.js');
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
        assert.match(built.markup, /stroke-width="1\.20"/); // 0.6 * 2.0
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

    await test('7.4 Light basemaps (EMAP01 default, OSM muted, Esri gray, Positron w/ optional key) configured with persistence', () => {
        const fs = require('fs');
        const path = require('path');
        const html = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'index.html'), 'utf8');
        const appJs = fs.readFileSync(path.join(__dirname, '..', 'map-overlay-draw', 'js', 'app.js'), 'utf8');

        assert.match(html, /<option value="emap_gray" selected>/);
        assert.match(html, /<option value="osm_light">/);
        assert.match(html, /<option value="esri_gray">/);
        assert.match(html, /<option value="positron">/);
        assert.match(html, /<option value="positron_nolabels">/);

        assert.match(appJs, /wmts\.nlsc\.gov\.tw\/wmts\/EMAP01\//);
        assert.match(appJs, /tile-muted-light/);
        assert.match(appJs, /World_Light_Gray_Base/);
        assert.match(appJs, /basemaps\.cartocdn\.com\/\$\{style\}\/\{z\}\/\{x\}\/\{y\}\{r\}\.png/);
        assert.match(appJs, /light_all/);
        assert.match(appJs, /light_nolabels/);
        assert.match(appJs, /© OpenStreetMap/);
        assert.match(appJs, /© CARTO/);
        assert.match(appJs, /nopower_overlay_basemap/);
        assert.match(appJs, /nopower_overlay_carto_key/);
    });

    console.log(`\n=== Summary: ${passed} passed, ${failed} failed ===`);
    if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
