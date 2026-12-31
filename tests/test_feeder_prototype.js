'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const Schema = require('../feeder-prototype/js/feeder-schema.js');
const Georef = require('../feeder-prototype/js/grid-georef.js');
const PdfExt = require('../feeder-prototype/js/pdf-extractor.js');
const Topo = require('../feeder-prototype/js/topology-analyzer.js');
const Sim = require('../feeder-prototype/js/outage-simulator.js');
const Loader = require('../feeder-prototype/js/private-loader.js');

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

function pairKey(a, b) {
    return [a, b].sort().join('--');
}

function evaluateFixture(groundTruth, predictedConns) {
    const gtMap = new Map(groundTruth.map(e => [pairKey(e.from, e.to), e]));
    const predMap = new Map(predictedConns.map(c => [pairKey(c.from, c.to), c]));

    const counts = {
        overhead: { tp: 0, fp: 0, fn: 0 },
        underground: { tp: 0, fp: 0, fn: 0 }
    };

    for (const [k, gt] of gtMap.entries()) {
        const pred = predMap.get(k);
        if (pred) {
            counts[gt.lineType].tp++;
        } else {
            counts[gt.lineType].fn++;
        }
    }
    for (const [k, pred] of predMap.entries()) {
        if (!gtMap.has(k)) {
            counts[pred.lineType === 'underground' ? 'underground' : 'overhead'].fp++;
        }
    }

    const prf = (c) => {
        const p = (c.tp + c.fp) ? c.tp / (c.tp + c.fp) : 0;
        const r = (c.tp + c.fn) ? c.tp / (c.tp + c.fn) : 0;
        const f1 = (p + r) ? (2 * p * r) / (p + r) : 0;
        return { p, r, f1, ...c };
    };

    const ugPreds = predictedConns.filter(c => c.lineType === 'underground');
    const ugLowFlagged = ugPreds.filter(c => c.confidence === 'low' && c.reviewStatus === 'needs_review').length;
    const ugLowFlagRate = ugPreds.length ? ugLowFlagged / ugPreds.length : 1;

    const totalTp = counts.overhead.tp + counts.underground.tp;
    const totalDenom = totalTp + counts.overhead.fp + counts.underground.fp + counts.overhead.fn + counts.underground.fn;
    const overallAccuracy = totalDenom ? totalTp / totalDenom : 0;

    return {
        overhead: prf(counts.overhead),
        underground: prf(counts.underground),
        ugLowFlagRate,
        ugPredCount: ugPreds.length,
        overallAccuracy
    };
}

async function main() {
    const cliMod = await import(pathToFileURL(path.resolve(__dirname, '../feeder-prototype/tools/extract_pdf_cli.mjs')).href);
    const { buildSyntheticVisioPdf } = cliMod;

    // 1. Schema & Substation Hierarchy Tests
    await test('1.1 Schema validates synthetic CF54 demo bundle cleanly', () => {
        const raw = fs.readFileSync(path.resolve(__dirname, '../feeder-prototype/data/demo-cf54-synthetic.json'), 'utf8');
        const json = JSON.parse(raw);
        const res = Schema.validateFeederBundle(json);
        assert.equal(res.valid, true, res.errors.join('; '));
        assert.equal(json.isSyntheticDemo, true);
        assert.equal(json.substations.length, 2);
        assert.equal(json.substations[0].code, 'CF');
        assert.equal(json.substations[0].gridCode, 'B8347DD48');
    });

    await test('1.2 Feeder naming parser links CF54->CF and CZ56->CZ', () => {
        const subMap = new Map([
            ['CF', { code: 'CF', name: '茄苳變電所（示範）' }],
            ['CZ', { code: 'CZ', name: '橋東變電所（示範）' }]
        ]);
        const p1 = Schema.parseFeederCode('CF54', subMap);
        assert.equal(p1.substationCode, 'CF');
        assert.equal(p1.feederNumber, '54');
        assert.match(p1.displayLabel, /茄苳變電所/);
        const p2 = Schema.parseFeederCode('CZ56', subMap);
        assert.equal(p2.substationCode, 'CZ');
        assert.equal(p2.feederNumber, '56');
    });

    await test('1.3 Schema rejects invalid gridCode, bad connection ref, and negative customerStats', () => {
        const badSub = Schema.validateSubstation({ code: '123', name: '', gridCode: 'BAD', customerStats: { lvCustomers: -5 } });
        assert.equal(badSub.valid, false);
        assert.ok(badSub.errors.length >= 3);

        const badFeeder = Schema.validateFeeder({
            schemaVersion: '1.1.0',
            feederId: 'CF54',
            diagram: { width: 100, height: 100 },
            equipments: [{ id: 'A', name: 'A', type: 'switch', diagramPos: { x: 1, y: 1 } }],
            connections: [{ id: 'c1', from: 'A', to: 'MISSING', lineType: 'overhead', confidence: 'high', reviewStatus: 'auto_high' }]
        });
        assert.equal(badFeeder.valid, false);
    });

    // 2. Taipower Grid Georeferencing Tests
    await test('2.1 Taipower sheet bounds B8046-B8447 are exact 800m x 500m', () => {
        for (const sh of ['B8046', 'B8147', 'B8247', 'B8347', 'B8447']) {
            const b = Georef.getTaipowerSheetBounds(sh);
            assert.ok(b, `Expected bounds for ${sh}`);
            assert.equal(b.twd67Bounds.maxX - b.twd67Bounds.minX, 800);
            assert.equal(b.twd67Bounds.maxY - b.twd67Bounds.minY, 500);
            assert.ok(b.corners.SW.lat > 24.9 && b.corners.SW.lat < 25.2);
            assert.ok(b.corners.SW.lng > 121.5 && b.corners.SW.lng < 121.8);
        }
    });

    await test('2.2 Grid code parsing resolves B8347DD48 and B8046GA94 with round-trip < 1m', () => {
        const cf = Georef.parseTaipowerGridCode('B8347DD48');
        const ga = Georef.parseTaipowerGridCode('B8046GA94');
        assert.ok(cf && ga);
        const backCf = Georef.wgs84ToTwd67(cf.lat, cf.lng);
        const errM = Math.hypot(backCf[0] - cf.twd67[0], backCf[1] - cf.twd67[1]);
        assert.ok(errM < 1.0, `Expected round-trip error < 1m, got ${errM.toFixed(3)}m`);
    });

    await test('2.3 Screenshot calibration: 2-point & 4-point affine achieve RMSE < 1m', () => {
        const b8046 = Georef.getTaipowerSheetBounds('B8046');
        const b8347 = Georef.getTaipowerSheetBounds('B8347');
        const b8447 = Georef.getTaipowerSheetBounds('B8447');

        const twoPt = Georef.fitAffineFromGridGCPs([
            { sheetCode: 'B8046', corner: 'SW', px: 100, py: 500 },
            { sheetCode: 'B8447', corner: 'NE', px: 900, py: 100 }
        ]);
        assert.equal(twoPt.ok, true);
        assert.equal(twoPt.method, 'north_up_scale_offset');
        assert.ok(twoPt.rmseMeters < 0.01);

        // 4 points mapped cleanly via known linear transform
        const trueGeoToPx = (tx, ty) => ({ px: (tx - 314000) * 0.25, py: (2774500 - ty) * 0.25 });
        const gcps = [
            { sheetCode: 'B8046', corner: 'SW', ...trueGeoToPx(b8046.corners.SW.twd67[0], b8046.corners.SW.twd67[1]) },
            { sheetCode: 'B8447', corner: 'NE', ...trueGeoToPx(b8447.corners.NE.twd67[0], b8447.corners.NE.twd67[1]) },
            { sheetCode: 'B8347', corner: 'NW', ...trueGeoToPx(b8347.corners.NW.twd67[0], b8347.corners.NW.twd67[1]) },
            { sheetCode: 'B8046', corner: 'NE', ...trueGeoToPx(b8046.corners.NE.twd67[0], b8046.corners.NE.twd67[1]) }
        ];
        const aff = Georef.fitAffineFromGridGCPs(gcps);
        assert.equal(aff.ok, true);
        assert.equal(aff.method, 'taipower_grid_affine');
        assert.ok(aff.rmseMeters < 0.5, `Expected affine RMSE < 0.5m, got ${aff.rmseMeters}`);

        const p = Georef.pixelToGeo(gcps[0].px, gcps[0].py, aff);
        const back = Georef.geoToPixel(p.lat, p.lng, aff);
        assert.ok(Math.hypot(back.px - gcps[0].px, back.py - gcps[0].py) < 0.5);
    });

    // 3. Binary PDF Generation & Extraction + UTF-16BE CJK
    await test('3.1 Pure-JS PDF extractor decodes ASCII, UTF-16BE CJK address, star, and dashed paths', () => {
        const pdfBuf = buildSyntheticVisioPdf({
            width: 1000,
            height: 600,
            lines: [
                { x1: 120, y1: 200, x2: 320, y2: 200, width: 2.5 },
                { x1: 320, y1: 200, x2: 520, y2: 200, width: 2.5, dash: [8, 5], rgb: [0.6, 0.2, 0.8] }
            ],
            junctionDots: [{ x: 320, y: 200, r: 3 }],
            texts: [
                { x: 110, y: 185, text: 'S1', fontSize: 12 },
                { x: 310, y: 185, text: 'S8', fontSize: 12 },
                { x: 510, y: 175, text: 'B8046GA94', fontSize: 11 },
                { x: 510, y: 190, text: '2250KW PF125E', fontSize: 11 },
                { x: 510, y: 206, text: '★ 汐止區新台五路一段97/99號', fontSize: 10 }
            ]
        });

        const ex = PdfExt.extractFromRawPdfBuffer(pdfBuf);
        assert.equal(ex.width, 1000);
        assert.equal(ex.height, 600);
        assert.equal(ex.textItems.length, 5);
        assert.equal(ex.paths.length, 2);
        assert.equal(ex.paths[1].isDashed, true);
        assert.equal(ex.junctionDots.length, 1);

        const hs = PdfExt.buildHotspotsFromText(ex.textItems, { width: ex.width, height: ex.height });
        const ga = hs.equipments.find(e => e.gridCode === 'B8046GA94');
        assert.ok(ga, 'Expected hotspot for B8046GA94');
        assert.equal(ga.starred, true);
        assert.equal(ga.capacityKw, 2250);
        assert.match(ga.address, /汐止區新台五路一段97\/99號/);
    });

    // 4. Quantitative Topology Benchmark across 2 Synthetic Visio PDF Fixtures
    await test('4.1 Topology benchmark: Fixture A (mixed overhead + underground + crossing + T-junction)', () => {
        const pdfA = buildSyntheticVisioPdf({
            width: 1000,
            height: 600,
            lines: [
                // Overhead backbone S1 -- S8 -- J4
                { x1: 120, y1: 200, x2: 320, y2: 200, width: 2.5 },
                { x1: 320, y1: 200, x2: 520, y2: 200, width: 2.5 },
                // Overhead T-branch S8 -- J8 -- CZ56 (crossing a separate decorative wire with NO dot!)
                { x1: 320, y1: 200, x2: 320, y2: 400, width: 2.5 },
                { x1: 320, y1: 400, x2: 520, y2: 400, width: 2.5 },
                // Unrelated crossing line (must NOT merge with S8-J8!)
                { x1: 240, y1: 300, x2: 400, y2: 300, width: 1.5 },
                // Underground dashed HV branch J4 -- B8046GA94 -- B8046HA75
                { x1: 520, y1: 200, x2: 720, y2: 200, width: 2.5, dash: [8, 5], rgb: [0.6, 0.2, 0.8] },
                { x1: 720, y1: 200, x2: 720, y2: 400, width: 2.5, dash: [8, 5], rgb: [0.6, 0.2, 0.8] }
            ],
            junctionDots: [{ x: 320, y: 200, r: 3 }],
            texts: [
                { x: 112, y: 198, text: 'S1', fontSize: 12 },
                { x: 312, y: 198, text: 'S8', fontSize: 12 },
                { x: 512, y: 198, text: 'J4', fontSize: 12 },
                { x: 312, y: 398, text: 'J8', fontSize: 12 },
                { x: 505, y: 398, text: 'CZ56', fontSize: 12 },
                { x: 695, y: 198, text: 'B8046GA94', fontSize: 11 },
                { x: 695, y: 398, text: 'B8046HA75', fontSize: 11 },
                { x: 580, y: 182, text: '地下高壓', fontSize: 10 }
            ]
        });

        const ex = PdfExt.extractFromRawPdfBuffer(pdfA);
        const { equipments, undergroundCues } = PdfExt.buildHotspotsFromText(ex.textItems, { width: ex.width, height: ex.height });
        const res = Topo.analyzeTopologyFromVectors(equipments, ex.paths, {
            pageWidth: ex.width, pageHeight: ex.height, junctionDots: ex.junctionDots, undergroundCues
        });

        const groundTruth = [
            { from: 'S1', to: 'S8', lineType: 'overhead' },
            { from: 'S8', to: 'J4', lineType: 'overhead' },
            { from: 'S8', to: 'J8', lineType: 'overhead' },
            { from: 'J8', to: 'CZ56', lineType: 'overhead' },
            { from: 'J4', to: 'B8046GA94', lineType: 'underground' },
            { from: 'B8046GA94', to: 'B8046HA75', lineType: 'underground' }
        ];
        const m = evaluateFixture(groundTruth, res.connections);
        console.log(`   [BENCHMARK A] Overhead P=${m.overhead.p.toFixed(2)} R=${m.overhead.r.toFixed(2)} F1=${m.overhead.f1.toFixed(2)} | Underground P=${m.underground.p.toFixed(2)} R=${m.underground.r.toFixed(2)} F1=${m.underground.f1.toFixed(2)} | UG LowConfRate=${(m.ugLowFlagRate * 100).toFixed(0)}% | OverallAcc=${(m.overallAccuracy * 100).toFixed(1)}% | CrossingsGuarded=${res.crossingsDetected.length}`);

        assert.equal(m.ugLowFlagRate, 1.0, 'All underground edges must be low confidence');
        assert.ok(res.crossingsDetected.length >= 1, 'Expected non-connected crossing to be detected and NOT merged');
        assert.ok(res.crossingsDetected.every(c => c.merged === false));
        assert.ok(m.overallAccuracy >= 0.85, `Expected overall accuracy >= 0.85, got ${m.overallAccuracy}`);
    });

    await test('4.2 Topology benchmark: Fixture B (dense underground duct-bank stress test)', () => {
        const pdfB = buildSyntheticVisioPdf({
            width: 1000,
            height: 600,
            lines: [
                // Parallel bundled underground duct lines (spacing 10pt < 18pt threshold)
                { x1: 120, y1: 200, x2: 360, y2: 200, width: 2.5, dash: [6, 4], rgb: [0.5, 0.2, 0.8] },
                { x1: 120, y1: 210, x2: 360, y2: 210, width: 2.5, dash: [6, 4], rgb: [0.5, 0.2, 0.8] },
                { x1: 360, y1: 200, x2: 600, y2: 200, width: 2.5, curve: { cx1: 440, cy1: 170, cx2: 520, cy2: 230 }, rgb: [0.5, 0.2, 0.8] },
                // Overhead feed into duct
                { x1: 600, y1: 200, x2: 800, y2: 200, width: 2.5 }
            ],
            junctionDots: [],
            texts: [
                { x: 112, y: 198, text: 'S1', fontSize: 12 },
                { x: 352, y: 198, text: 'J4', fontSize: 12 },
                { x: 592, y: 198, text: 'J8', fontSize: 12 },
                { x: 785, y: 198, text: 'B8046GA94', fontSize: 11 },
                { x: 220, y: 185, text: 'XLPE 地下管路', fontSize: 10 }
            ]
        });

        const ex = PdfExt.extractFromRawPdfBuffer(pdfB);
        const { equipments, undergroundCues } = PdfExt.buildHotspotsFromText(ex.textItems, { width: ex.width, height: ex.height });
        const res = Topo.analyzeTopologyFromVectors(equipments, ex.paths, {
            pageWidth: ex.width, pageHeight: ex.height, junctionDots: ex.junctionDots, undergroundCues
        });

        const groundTruth = [
            { from: 'S1', to: 'J4', lineType: 'underground' },
            { from: 'J4', to: 'J8', lineType: 'underground' },
            { from: 'J8', to: 'B8046GA94', lineType: 'overhead' }
        ];
        const m = evaluateFixture(groundTruth, res.connections);
        console.log(`   [BENCHMARK B] Overhead P=${m.overhead.p.toFixed(2)} R=${m.overhead.r.toFixed(2)} F1=${m.overhead.f1.toFixed(2)} | Underground P=${m.underground.p.toFixed(2)} R=${m.underground.r.toFixed(2)} F1=${m.underground.f1.toFixed(2)} | UG LowConfRate=${(m.ugLowFlagRate * 100).toFixed(0)}% | OverallAcc=${(m.overallAccuracy * 100).toFixed(1)}%`);

        assert.equal(m.ugLowFlagRate, 1.0, 'All underground duct edges must be flagged low confidence');
        assert.ok(m.underground.p === 1.0);
        assert.ok(m.underground.r === 1.0);
    });

    // 5. Switch Outage Simulation & Customer Stats Aggregation
    await test('5.1 Outage simulator: normal, S1 open, S8 open, tie CZ56 backfeed, parallel warning', () => {
        const demo = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../feeder-prototype/data/demo-cf54-synthetic.json'), 'utf8'));
        const cf54 = demo.feeders[0];

        const normal = Sim.simulateOutage(cf54, {});
        assert.equal(normal.affectedEquipmentCount, 0);
        assert.equal(normal.customerImpact.hasData, false);
        assert.match(normal.customerImpact.displaySummary, /尚無用戶數資料/);

        const s1Open = Sim.simulateOutage(cf54, { S1: 'open' });
        assert.ok(s1Open.affectedEquipmentCount >= 6);
        assert.equal(s1Open.affectedStarredCount, 1);
        assert.equal(s1Open.affectedCapacityKw, 3050); // 2250 + 800

        const s8Open = Sim.simulateOutage(cf54, { S8: 'open' });
        assert.equal(s8Open.nodeStates['S1'].state, 'energized');
        assert.equal(s8Open.nodeStates['J4'].state, 'de_energized');
        assert.equal(s8Open.nodeStates['XF_GA94'].state, 'de_energized');
        assert.equal(s8Open.nodeStates['J8'].state, 'de_energized');

        // Close CZ56 tie while S8 is open -> backfeeds J8 & CZ56; J4/XF_GA94/EQ_HA75 remain isolated behind open S8
        const backfed = Sim.simulateOutage(cf54, { S8: 'open', CZ56: 'closed' });
        assert.equal(backfed.parallelTieWarning, false);
        assert.equal(backfed.nodeStates['J8'].state, 'backfed');
        assert.equal(backfed.nodeStates['CZ56'].state, 'backfed');
        assert.equal(backfed.nodeStates['XF_GA94'].state, 'de_energized');
        assert.equal(backfed.affectedEquipmentCount, 3);

        // Close CZ56 while S8 is CLOSED -> parallel tie warning
        const parallel = Sim.simulateOutage(cf54, { CZ56: 'closed' });
        assert.equal(parallel.parallelTieWarning, true);
    });

    await test('5.2 Outage simulator: exclude unverified edges & aggregate populated customerStats', () => {
        const demo = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../feeder-prototype/data/demo-cf54-synthetic.json'), 'utf8'));
        const cf54 = demo.feeders[0];
        cf54.equipments.find(e => e.id === 'XF_GA94').customerStats = { lvCustomers: 42, hvCustomers: 1, totalCustomers: 43, dataSource: 'test' };
        cf54.equipments.find(e => e.id === 'EQ_HA75').customerStats = { lvCustomers: 18, hvCustomers: 0, totalCustomers: 18, dataSource: 'test' };

        const conservative = Sim.simulateOutage(cf54, {}, { includeUnverifiedEdges: false });
        assert.equal(conservative.nodeStates['XF_GA94'].state, 'de_energized');
        assert.equal(conservative.nodeStates['EQ_HA75'].state, 'de_energized');
        assert.equal(conservative.customerImpact.hasData, true);
        assert.equal(conservative.customerImpact.lvCustomers, 60);
        assert.equal(conservative.customerImpact.hvCustomers, 1);
        assert.equal(conservative.customerImpact.totalCustomers, 61);
    });

    // 6. Private Loader & NoPower Integration
    await test('6.1 Private loader sends Bearer token header without touching persistent storage', async () => {
        let seenAuth = null;
        const fakeFetch = async (url, init) => {
            seenAuth = init.headers.get('Authorization');
            return {
                ok: true,
                status: 200,
                headers: { get: () => 'application/json' },
                json: async () => ({ feederId: 'CF54' })
            };
        };
        Loader.setSessionToken('s1', 'SECRET_MEM_TOKEN');
        const res = await Loader.fetchPrivateResource('https://private.example/cf54.json', {
            scope: 's1',
            authType: 'bearer',
            fetchImpl: fakeFetch
        });
        assert.equal(res.ok, true);
        assert.equal(seenAuth, 'Bearer SECRET_MEM_TOKEN');
        Loader.clearSessionToken('s1');
        assert.equal(Loader.getSessionToken('s1'), null);
        assert.equal(Loader.FEEDER_ACCESS_CONFIG.persistTokens, false);
    });

    await test('6.2 NoPower deep link & TPCToMap URL builder match repo conventions', () => {
        const url = Loader.buildNoPowerMapUrl(
            { id: 'XF_GA94', name: '2250KW', gridCode: 'B8046GA94', geo: { lat: 25.06228, lng: 121.649402 } },
            { feederId: 'CF54' },
            '../index.html'
        );
        assert.match(url, /^\.\.\/index\.html\?/);
        assert.match(url, /q=B8046GA94/);
        assert.match(url, /lat=25\.062280/);
        assert.match(url, /lng=121\.649402/);

        const tpc = Loader.buildTpcToMapUrl('Keelung');
        assert.equal(tpc, 'https://linspace.somee.com/TPCToMap/?Branch=Keelung');
    });

    // 7. Real-Visio PDF Compatibility Tests (strictly synthetic fixtures)
    await test('7.1 Pure-JS PDF extractor handles /Rotate 90, /Encoding /Differences, and BI..ID..EI inline image', () => {
        const stream = [
            'BI /W 2 /H 2 /BPC 1 ID (fake_paren_in_binary EI ',
            'q 0 0 0 RG 1 w',
            '200 100 m 200 101 200 106 200 108 c S',
            'Q',
            'BT /F1 10 Tf 0 1 -1 0 220 120 Tm (\x01\x02) Tj ET'
        ].join('\n');
        const pdfText = [
            '%PDF-1.3',
            '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
            '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 /Rotate 90 >> endobj',
            '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Rotate 90 /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj',
            `4 0 obj << /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream endobj`,
            '5 0 obj << /Type /Font /Subtype /Type1 /Encoding 6 0 R >> endobj',
            '6 0 obj << /Type /Encoding /Differences [1 /uni0053 /uni0038] >> endobj',
            '%%EOF'
        ].join('\n');
        const ex = PdfExt.extractFromRawPdfBuffer(Buffer.from(pdfText, 'latin1'));
        assert.equal(ex.width, 800);
        assert.equal(ex.height, 600);
        assert.equal(ex.rotate, 90);
        assert.equal(ex.textItems.length, 1);
        assert.equal(ex.textItems[0].text, 'S8');
        assert.ok(ex.paths.some(p => p.isWavyUnderground === true), 'Expected wavy curve underground cable detection');
    });

    await test('7.2 Topology analyzer strictly caps wavy underground cables at low confidence / needs_review', () => {
        const eqs = [
            { id: 'SRC', name: 'SRC', type: 'source', diagramPos: { x: 100, y: 200 } },
            { id: 'SW1', name: 'SW1', type: 'switch', diagramPos: { x: 140, y: 200 } }
        ];
        const paths = [];
        for (let x = 100; x < 140; x += 8) {
            paths.push({
                segments: [{ type: 'line', x1: x, y1: 200, x2: x + 8, y2: 200, isWavy: true, fromCurve: true }],
                isWavyUnderground: true,
                isDashed: false,
                strokeColor: '#000000',
                hasCurve: true,
                bbox: { x, y: 196, w: 8, h: 8 }
            });
        }
        const res = Topo.analyzeTopologyFromVectors(eqs, paths, { pageWidth: 800, pageHeight: 600 });
        assert.equal(res.connections.length, 1);
        assert.equal(res.connections[0].lineType, 'underground');
        assert.equal(res.connections[0].confidence, 'low');
        assert.equal(res.connections[0].reviewStatus, 'needs_review');
    });

    // 8. Dual-Pane Helper Tests (Marker Micro-Offset & PDF.js Render Plan)
    await test('8.1 computeDisplayMarkerPositions fans co-located pins without mutating true eq.geo', () => {
        const eqs = [
            { id: 'V1', type: 'junction', geo: { lat: 25.06228, lng: 121.649402 } },
            { id: 'SW_A', type: 'switch', geo: { lat: 25.06228, lng: 121.649402 } },
            { id: 'SW_B', type: 'switch', geo: { lat: 25.06228, lng: 121.649402 } },
            { id: 'OTHER', type: 'switch', geo: { lat: 25.066, lng: 121.655 } }
        ];
        const map = Georef.computeDisplayMarkerPositions(eqs);
        assert.equal(map.get('V1').offsetApplied, false);
        assert.equal(map.get('V1').displayLat, 25.06228);
        assert.equal(map.get('SW_A').offsetApplied, true);
        assert.equal(map.get('SW_B').offsetApplied, true);
        assert.notEqual(map.get('SW_A').displayLng, map.get('SW_B').displayLng);
        assert.equal(map.get('OTHER').offsetApplied, false);
        // True eq.geo must remain untouched
        assert.equal(eqs[1].geo.lat, 25.06228);
        assert.equal(eqs[1].geo.lng, 121.649402);
    });

    await test('8.2 resolveDiagramRenderPlan prefers PDF.js for PDF diagrams and falls back to SVG', () => {
        const diag = { fileRef: 'private/demo.pdf', pdfRef: 'private/demo.pdf', fallbackSvgRef: 'private/demo.svg' };
        const p1 = Georef.resolveDiagramRenderPlan(diag, true);
        assert.equal(p1.mode, 'pdfjs');
        assert.equal(p1.src, 'private/demo.pdf');
        assert.equal(p1.fallbackSrc, 'private/demo.svg');

        const p2 = Georef.resolveDiagramRenderPlan(diag, false);
        assert.equal(p2.mode, 'svg');
        assert.equal(p2.src, 'private/demo.svg');

        const p3 = Georef.resolveDiagramRenderPlan({ fileRef: 'demo.svg' }, true);
        assert.equal(p3.mode, 'svg');
        assert.equal(p3.src, 'demo.svg');
    });

    await test('8.3 resolveDiagramAssetUrls resolves same-directory PDFs without double prefixing', () => {
        assert.deepEqual(
            Loader.resolveDiagramAssetUrls('feeder-a.pdf', 'private/feeder-a.private.json'),
            ['private/feeder-a.pdf']
        );
        assert.deepEqual(
            Loader.resolveDiagramAssetUrls('private/feeder-a.pdf', 'private/feeder-a.private.json'),
            ['private/feeder-a.pdf']
        );
        assert.deepEqual(
            Loader.resolveDiagramAssetUrls('feeder-a.pdf', 'https://example.com/feeders/feeder-a.json'),
            ['https://example.com/feeders/feeder-a.pdf']
        );
        assert.deepEqual(
            Loader.resolveDiagramAssetUrls('private/feeder-a.pdf', 'https://example.com/feeders/feeder-a.json'),
            ['https://example.com/feeders/private/feeder-a.pdf', 'https://example.com/feeders/feeder-a.pdf']
        );
        assert.deepEqual(
            Loader.resolveDiagramAssetUrls('https://cdn.example/a.pdf', 'private/feeder-a.json'),
            ['https://cdn.example/a.pdf']
        );
        assert.deepEqual(Loader.resolveDiagramAssetUrls('', 'private/feeder-a.json'), []);
    });

    console.log(`\n=== Summary: ${passed} passed, ${failed} failed ===`);
    if (failed > 0) process.exit(1);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
