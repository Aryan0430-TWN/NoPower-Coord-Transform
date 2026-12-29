/**
 * tests/test_navigation.js - 步行導航純函數與路由邏輯單元測試
 * 執行方式：node tests/test_navigation.js
 */
const assert = require('assert');
const nav = require('../navigation.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log(`[PASS] ${name}`);
        passed++;
    } catch (err) {
        console.error(`[FAIL] ${name}: ${err.message}`);
        failed++;
    }
}

function makeMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k)
    };
}

// 1. 距離計算：基隆車站 (25.1319, 121.7393) 到 海洋廣場 (25.1286, 121.7418)
test('haversineDistance: 同點距離為 0', () => {
    assert.strictEqual(nav.haversineDistance(25.1319, 121.7393, 25.1319, 121.7393), 0);
});

test('haversineDistance: 基隆車站至海洋廣場約 445 公尺', () => {
    const d = nav.haversineDistance(25.1319, 121.7393, 25.1286, 121.7418);
    assert(d > 420 && d < 470, `預期約 445m，實際 ${d.toFixed(1)}m`);
});

// 2. 方位角計算
test('calculateBearing & bearingToCardinal: 正北/正東/正南/正西', () => {
    const n = nav.calculateBearing(25.0, 121.0, 25.01, 121.0);
    assert(n < 1 || n > 359, `正北方位角應接近 0，實際 ${n}`);
    assert.strictEqual(nav.bearingToCardinal(n), '北');

    const e = nav.calculateBearing(25.0, 121.0, 25.0, 121.01);
    assert(Math.abs(e - 90) < 1, `正東方位角應接近 90，實際 ${e}`);
    assert.strictEqual(nav.bearingToCardinal(e), '東');

    const s = nav.calculateBearing(25.01, 121.0, 25.0, 121.0);
    assert(Math.abs(s - 180) < 1, `正南方位角應接近 180，實際 ${s}`);
    assert.strictEqual(nav.bearingToCardinal(s), '南');

    const w = nav.calculateBearing(25.0, 121.01, 25.0, 121.0);
    assert(Math.abs(w - 270) < 1, `正西方位角應接近 270，實際 ${w}`);
    assert.strictEqual(nav.bearingToCardinal(w), '西');

    const se = nav.calculateBearing(25.1319, 121.7393, 25.1286, 121.7418);
    assert.strictEqual(nav.bearingToCardinal(se), '東南');
});

// 3. 步行時間與格式化
test('estimateWalkingTime / formatDistance / formatDuration / formatElapsed', () => {
    assert.strictEqual(nav.formatDistance(45.2), '45 公尺');
    assert.strictEqual(nav.formatDistance(1250), '1.25 公里');
    assert.strictEqual(nav.formatDuration(30), '< 1 分');
    assert.strictEqual(nav.formatDuration(360), '約 6 分');
    assert.strictEqual(nav.formatDuration(4320), '1 小時 12 分');
    assert.strictEqual(nav.formatElapsed(65000), '01:05');
    assert.strictEqual(nav.formatElapsed(3661000), '01:01:01');
    const sec = nav.estimateWalkingTime(1000); // 預設 4 km/h => 900 秒
    assert(Math.abs(sec - 900) < 1, `預期 900s，實際 ${sec}`);
});

// 4. 軌跡累計距離
test('calculateTrackDistance: 多點累計與邊界情況', () => {
    assert.strictEqual(nav.calculateTrackDistance([]), 0);
    assert.strictEqual(nav.calculateTrackDistance([{ lat: 25.0, lng: 121.0 }]), 0);
    const pts = [
        { lat: 25.1319, lng: 121.7393 },
        { lat: 25.1310, lng: 121.7400 },
        { lat: 25.1286, lng: 121.7418 }
    ];
    const d1 = nav.haversineDistance(pts[0].lat, pts[0].lng, pts[1].lat, pts[1].lng);
    const d2 = nav.haversineDistance(pts[1].lat, pts[1].lng, pts[2].lat, pts[2].lng);
    const total = nav.calculateTrackDistance(pts);
    assert(Math.abs(total - (d1 + d2)) < 0.01, `累計距離誤差過大: ${total} vs ${d1 + d2}`);
});

// 5. 偏離路線距離計算
test('pointToSegmentDistance & distanceToRoute: 線上 / 側偏 / 端點外', () => {
    const a = [25.0, 121.0];
    const b = [25.0, 121.002];
    const onLine = nav.pointToSegmentDistance({ lat: 25.0, lng: 121.001 }, a, b);
    assert(onLine < 0.5, `線上點距離應接近 0，實際 ${onLine}`);

    // 緯度 0.0005 度約 55.6 公尺
    const offLine = nav.pointToSegmentDistance({ lat: 25.0005, lng: 121.001 }, a, b);
    assert(offLine > 52 && offLine < 59, `預期約 55.6m，實際 ${offLine}`);

    const route = [
        [25.0, 121.0],
        [25.0, 121.002],
        [25.002, 121.002]
    ];
    const dRoute = nav.distanceToRoute({ lat: 25.001, lng: 121.0024 }, route);
    // 經度 0.0004 @ 25N 約 40.3 公尺
    assert(dRoute > 37 && dRoute < 44, `預期約 40.3m，實際 ${dRoute}`);

    assert.strictEqual(nav.distanceToRoute({ lat: 25.0, lng: 121.0 }, [[25.0, 121.0]]), Infinity);
});

// 6. OffRouteDetector 狀態機 (>40m 持續 10s 才觸發)
test('OffRouteDetector: >40m 未滿 10 秒不觸發，滿 10 秒觸發，回到路線內重置', () => {
    const det = new nav.OffRouteDetector(40, 10000);
    let r = det.update(55, 1000);
    assert.strictEqual(r.isOffRoute, true);
    assert.strictEqual(r.triggered, false);

    r = det.update(60, 9999);
    assert.strictEqual(r.triggered, false);

    r = det.update(60, 11000);
    assert.strictEqual(r.triggered, true);

    r = det.update(20, 12000);
    assert.strictEqual(r.isOffRoute, false);
    assert.strictEqual(r.triggered, false);

    r = det.update(50, 13000);
    assert.strictEqual(r.triggered, false);
});

// 7. OSRM URL 與回應解析
test('buildOsrmFootUrl & parseOsrmRouteResponse', () => {
    const url = nav.buildOsrmFootUrl({ lat: 25.1319, lng: 121.7393 }, { lat: 25.1286, lng: 121.7418 });
    assert.strictEqual(
        url,
        'https://router.project-osrm.org/route/v1/foot/121.7393,25.1319;121.7418,25.1286?overview=full&geometries=geojson&steps=false'
    );

    const ok = nav.parseOsrmRouteResponse({
        code: 'Ok',
        routes: [{
            distance: 803.4,
            duration: 130.6,
            geometry: {
                coordinates: [[121.7393, 25.1319], [121.7418, 25.1286]]
            }
        }]
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.distance, 803.4);
    assert(Math.abs(ok.duration - 723.06) < 2, `預期改用步行估算 ~723s，實際 ${ok.duration}`);
    assert.deepStrictEqual(ok.coordinates[0], [25.1319, 121.7393]);

    const normalWalk = nav.parseOsrmRouteResponse({
        code: 'Ok',
        routes: [{
            distance: 500,
            duration: 450,
            geometry: {
                coordinates: [[121.7393, 25.1319], [121.7418, 25.1286]]
            }
        }]
    });
    assert.strictEqual(normalWalk.ok, true);
    assert.strictEqual(normalWalk.duration, 450);

    const noRoute = nav.parseOsrmRouteResponse({ code: 'NoRoute', routes: [] });
    assert.strictEqual(noRoute.ok, false);
    assert(noRoute.error.includes('直線導航'));
});

// 8. 軌跡 localStorage 最多保留 5 條
test('saveTrackRecord: 最多保留最近 5 條軌跡並支援刪除', () => {
    const store = makeMemoryStorage();
    for (let i = 1; i <= 7; i++) {
        nav.saveTrackRecord({
            id: `t${i}`,
            name: `軌跡 ${i}`,
            points: [{ lat: 25.0, lng: 121.0 }, { lat: 25.001, lng: 121.001 }],
            distance: i * 100
        }, store);
    }
    const saved = nav.loadSavedTracks(store);
    assert.strictEqual(saved.length, 5, `預期最多 5 條，實際 ${saved.length}`);
    assert.strictEqual(saved[0].id, 't7');
    assert.strictEqual(saved[4].id, 't3');

    const afterDel = nav.deleteSavedTrack('t5', store);
    assert.strictEqual(afterDel.length, 4);
    assert(!afterDel.some(t => t.id === 't5'));
});

// 9. V2: 面板收合狀態記憶
test('loadCollapsedState / saveCollapsedState: 預設展開並可記憶收合', () => {
    const store = makeMemoryStorage();
    assert.strictEqual(nav.loadCollapsedState(store), false);
    nav.saveCollapsedState(true, store);
    assert.strictEqual(nav.loadCollapsedState(store), true);
    nav.saveCollapsedState(false, store);
    assert.strictEqual(nav.loadCollapsedState(store), false);
});

// 10. V2: 起訖點互換
test('swapRouteEndpoints: 支援 GPS+終點、自訂+自訂與錯誤處理', () => {
    const noTarget = nav.swapRouteEndpoints({ mode: 'gps', point: null }, null, { lat: 25.1, lng: 121.7 });
    assert.strictEqual(noTarget.ok, false);

    const noGps = nav.swapRouteEndpoints({ mode: 'gps', point: null }, { lat: 25.2, lng: 121.8, label: '終點' }, null);
    assert.strictEqual(noGps.ok, false);

    const fromGps = nav.swapRouteEndpoints(
        { mode: 'gps', point: null },
        { lat: 25.1202, lng: 121.7568, label: '紅淡山' },
        { lat: 25.1327, lng: 121.7835 }
    );
    assert.strictEqual(fromGps.ok, true);
    assert.strictEqual(fromGps.origin.mode, 'custom');
    assert.strictEqual(fromGps.origin.point.label, '紅淡山');
    assert.strictEqual(fromGps.target.lat, 25.1327);

    const fromCustom = nav.swapRouteEndpoints(
        { mode: 'custom', point: { lat: 25.1327, lng: 121.7835, label: '深溪路' } },
        { lat: 25.1202, lng: 121.7568, label: '紅淡山' },
        null
    );
    assert.strictEqual(fromCustom.ok, true);
    assert.strictEqual(fromCustom.origin.point.label, '紅淡山');
    assert.strictEqual(fromCustom.target.label, '深溪路');
});

// 11. V2: 起點 GPS 精確度 > 100m 阻擋靜默規劃
test('checkOriginGpsAccuracy: GPS > 100m 阻擋、<= 100m 放行、自訂起點不擋', () => {
    assert.strictEqual(nav.checkOriginGpsAccuracy('custom', null).ok, true);
    assert.strictEqual(nav.checkOriginGpsAccuracy('gps', null).ok, false);
    const bad = nav.checkOriginGpsAccuracy('gps', { lat: 25.1, lng: 121.7, accuracy: 150 });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.reason, 'LOW_ACCURACY');
    assert(bad.message.includes('150'));
    assert.strictEqual(nav.checkOriginGpsAccuracy('gps', { lat: 25.1, lng: 121.7, accuracy: 100 }).ok, true);
    assert.strictEqual(nav.checkOriginGpsAccuracy('gps', { lat: 25.1, lng: 121.7, accuracy: 12 }).ok, true);
});

// 12. V2: 未規劃連接段計算 (起點 / 終點)
test('computeRouteGaps: 差距 < 15m 不畫連接段，>= 15m 產生虛線端點', () => {
    const close = nav.computeRouteGaps(
        { lat: 25.1327, lng: 121.7835 },
        { lat: 25.1202, lng: 121.7568 },
        [[25.1327, 121.7835], [25.1202, 121.7568]]
    );
    assert.strictEqual(close.hasStartGap, false);
    assert.strictEqual(close.hasEndGap, false);
    assert.strictEqual(close.endConnector, null);

    // 終點差約 129m
    const gap = nav.computeRouteGaps(
        { lat: 25.1327, lng: 121.7835 },
        { lat: 25.1202, lng: 121.7568 },
        [[25.1327, 121.7835], [25.12136, 121.7568]]
    );
    assert.strictEqual(gap.hasStartGap, false);
    assert.strictEqual(gap.hasEndGap, true);
    assert(gap.endGapMeters > 110 && gap.endGapMeters < 150, `預期約 129m，實際 ${gap.endGapMeters}`);
    assert.deepStrictEqual(gap.endConnector[1], [25.1202, 121.7568]);
});

// 13. V2: BRouter 登山模式 URL 與 3D GeoJSON 回應解析
test('buildBrouterHikingUrl & parseBrouterRouteResponse', () => {
    const url = nav.buildBrouterHikingUrl({ lat: 25.1327, lng: 121.7835 }, { lat: 25.1202, lng: 121.7568 });
    assert.strictEqual(
        url,
        'https://brouter.de/brouter?lonlats=121.7835,25.1327|121.7568,25.1202&profile=hiking-mountain&alternativeidx=0&format=geojson'
    );

    const parsed = nav.parseBrouterRouteResponse({
        type: 'FeatureCollection',
        features: [{
            type: 'Feature',
            properties: {
                'track-length': '4776',
                'total-time': '3772',
                'filtered ascend': '119',
                messages: [
                    ['Longitude', 'Latitude', 'Elevation', 'Distance', 'CostPerKm', 'ElevCost', 'TurnCost', 'NodeCost', 'InitialCost', 'WayTags'],
                    ['121783470', '25132719', '92', '100', '1440', '0', '0', '0', '0', 'highway=service'],
                    ['121760000', '25122000', '180', '200', '1200', '0', '0', '0', '0', 'highway=path sac_scale=hiking'],
                    ['121757000', '25120300', '210', '150', '1100', '0', '0', '0', '0', 'highway=steps']
                ]
            },
            geometry: {
                coordinates: [[121.7835, 25.1327, 92], [121.7568, 25.1202, 210]]
            }
        }]
    });
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.provider, 'brouter');
    assert.strictEqual(parsed.distance, 4776);
    assert.strictEqual(parsed.duration, 3772);
    assert.strictEqual(parsed.ascent, 119);
    assert.strictEqual(parsed.trailSegments, 2);
    assert.strictEqual(parsed.totalSegments, 3);
    assert.deepStrictEqual(parsed.coordinates[0], [25.1327, 121.7835]);

    const bad = nav.parseBrouterRouteResponse({ type: 'FeatureCollection', features: [] });
    assert.strictEqual(bad.ok, false);
    assert(bad.error.includes('直線導航'));
});

console.log('\n============================================================');
console.log(`導航單元測試總結：共 ${passed + failed} 項，通過 ${passed} 項，失敗 ${failed} 項`);
console.log('============================================================');
if (failed > 0) process.exit(1);
