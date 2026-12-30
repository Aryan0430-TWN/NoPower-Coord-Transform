/**
 * tests/run_tests.js - 自動化測試套件 (Node.js 內建 assert，零外部建置依賴)
 *
 * 測試範圍：
 * 1. 地號偵測與單行自動拆解 (縣市/區/段名/小段/地號、缺漏欄位提示、道路分段門牌不誤判)
 * 2. 地號路徑攔截驗證 (絕不送往 geocode.arcgis.com) 與 NLSC 實網地段核驗 / PERMISSION DENIED 處理
 * 3. NLSC 授權回應解析 (GeoJSON / WKT / GML / KML 土地邊界、CadasMapPosition、面積/地目/權利人類別有給才顯示)
 * 4. ArcGIS 門牌修正 (maxLocations=5、location/distance、台灣範圍 21.5~25.5 / 119~122.5 過濾、score+Addr_type 排序、實網「中山路1號」不飛青島)
 * 5. 座標轉換核心抽測 (台電圖號 9/11 碼、TWD67 TM2、TWD97 TM2、WGS84 互轉精度)
 * 6. 現場作業功能抽測 (Dark/Light 主題預設與記憶、分享連結 URL 參數編解碼、收藏與歷史 localStorage)
 */

const assert = require('node:assert/strict');
const https = require('node:https');
const vm = require('node:vm');

function fetchTextHttps(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => resolve(data));
        }).on('error', reject);
    });
}

function createMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
        clear: () => map.clear()
    };
}

async function loadProj4Global() {
    if (typeof globalThis.proj4 === 'function') return;
    const code = await fetchTextHttps('https://cdn.jsdelivr.net/npm/proj4@2.9.0/dist/proj4.min.js');
    const sandbox = { window: globalThis, self: globalThis, globalThis };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    globalThis.proj4 = sandbox.proj4 || globalThis.proj4;
    assert.equal(typeof globalThis.proj4, 'function', 'proj4 should be loaded for coordinate conversion tests');
}

async function main() {
    const results = [];
    async function runTest(name, fn) {
        const t0 = Date.now();
        try {
            await fn();
            const ms = Date.now() - t0;
            results.push({ name, status: 'PASS', ms });
            console.log(`✅ [PASS] ${name} (${ms}ms)`);
        } catch (err) {
            const ms = Date.now() - t0;
            results.push({ name, status: 'FAIL', ms, error: err.message });
            console.error(`❌ [FAIL] ${name} (${ms}ms)\n   ${err.stack || err}`);
        }
    }

    await loadProj4Global();
    const core = require('../core.js');
    globalThis.guessCoordinateSystem = core.guessCoordinateSystem;
    globalThis.convertAny = core.convertAny;
    const addon = require('../search_addon.js');

    // ========================================================================
    // 1. 地號偵測與單行解析測試
    // ========================================================================
    await runTest('1.1 地號偵測：標準格式、之字號、空格、小段皆走地號路徑', () => {
        const positives = [
            '基隆市仁愛區○○段123-4地號',
            '基隆市仁愛區海濱段一小段123之4地號',
            '基隆市 仁愛區 海濱段 一小段 123 - 4 地號',
            '台北市大安區瑞安段2小段15之2',
            '臺中市西屯區惠國段 88',
            '高雄市小港區小港段100-1地號',
            '○○段123-4地號',
            '基隆市仁愛區海濱段',
            '123-4地號'
        ];
        for (const q of positives) {
            assert.equal(addon.isParcelQuery(q), true, `Expected parcel detection true for: ${q}`);
        }
    });

    await runTest('1.2 道路分段門牌與座標圖號不誤判為地號', () => {
        const negatives = [
            '臺北市中正區羅斯福路三段242號',
            '台北市大安區忠孝東路四段100-1號',
            '台中市西屯區台灣大道三段99之1號',
            '中山路1號',
            '基隆市仁愛區成功一路',
            '段純貞牛肉麵',
            'R1998EE79',
            'G8150HD78',
            '25.01761, 121.53106'
        ];
        for (const q of negatives) {
            assert.equal(addon.isParcelQuery(q), false, `Expected parcel detection false for: ${q}`);
        }
    });

    await runTest('1.3 單行地號完整拆解：縣市/區/段名/小段/8碼地號', () => {
        const p1 = addon.parseParcelInput('基隆市仁愛區○○段123-4地號');
        assert.equal(p1.isValid, true);
        assert.equal(p1.county, '基隆市');
        assert.equal(p1.countyCode, 'C');
        assert.equal(p1.district, '仁愛區');
        assert.equal(p1.section, '○○段');
        assert.equal(p1.subsection, '');
        assert.equal(p1.landNo8, '01230004');
        assert.equal(p1.formattedLandNo, '123-4');

        const p2 = addon.parseParcelInput('台北市 大安區 瑞安段 2小段 15 之 2 地號');
        assert.equal(p2.isValid, true);
        assert.equal(p2.county, '臺北市');
        assert.equal(p2.countyCode, 'A');
        assert.equal(p2.district, '大安區');
        assert.equal(p2.section, '瑞安段');
        assert.equal(p2.subsection, '二小段');
        assert.equal(p2.fullSection, '瑞安段二小段');
        assert.equal(p2.landNo8, '00150002');

        const p3 = addon.parseParcelInput('高雄市小港區小港段88地號');
        assert.equal(p3.isValid, true);
        assert.equal(p3.section, '小港段');
        assert.equal(p3.subsection, '');
        assert.equal(p3.landNo8, '00880000');

        const p4 = addon.parseParcelInput('新竹市光復段100-1地號');
        assert.equal(p4.isValid, true);
        assert.equal(p4.countyCode, 'O');
        assert.equal(p4.district, '新竹市');
        assert.equal(p4.landNo8, '01000001');
    });

    await runTest('1.4 解析不完整時明確提示缺少欄位，絕不亂猜', () => {
        const m1 = addon.parseParcelInput('○○段123-4地號');
        assert.equal(m1.isValid, false);
        assert.deepEqual(m1.missing, ['縣市', '鄉鎮市區']);
        assert.match(m1.errorMessage, /縣市/);
        assert.match(m1.errorMessage, /鄉鎮市區/);

        const m2 = addon.parseParcelInput('基隆市海濱段123地號');
        assert.equal(m2.isValid, false);
        assert.deepEqual(m2.missing, ['鄉鎮市區']);

        const m3 = addon.parseParcelInput('基隆市仁愛區123-4地號');
        assert.equal(m3.isValid, false);
        assert.deepEqual(m3.missing, ['段名']);

        const m4 = addon.parseParcelInput('基隆市仁愛區海濱段');
        assert.equal(m4.isValid, false);
        assert.deepEqual(m4.missing, ['地號']);

        // 防止把「新鎮段」誤當成「新鎮」行政區
        const m5 = addon.parseParcelInput('臺中市新鎮段123地號');
        assert.equal(m5.isValid, false);
        assert.deepEqual(m5.missing, ['鄉鎮市區']);
        assert.equal(m5.section, '新鎮段');
    });

    // ========================================================================
    // 2. 地號路徑絕不送 ArcGIS + NLSC 實網核驗與授權解析測試
    // ========================================================================
    await runTest('2.1 地號送入 searchExternalAddress 時強制攔截轉走 NLSC，0 次呼叫 ArcGIS', async () => {
        const calledUrls = [];
        const spyFetch = async (url) => {
            calledUrls.push(url);
            if (url.includes('/other/ListTown/C')) {
                return { ok: true, status: 200, text: async () => '<townItems><townItem><towncode>C04</towncode><townname>仁愛區</townname></townItem></townItems>' };
            }
            if (url.includes('/other/ListLandSection/C/C04')) {
                return { ok: true, status: 200, text: async () => '<sectItems><sectItem><sectcode>0069</sectcode><sectstr>海濱段一小段</sectstr><office>CD</office></sectItem></sectItems>' };
            }
            return { ok: false, status: 404, text: async () => 'PERMISSION DENIED' };
        };

        const res = await globalThis.searchExternalAddress('基隆市仁愛區○○段123-4地號', { fetchImpl: spyFetch });
        assert.equal(calledUrls.some(u => u.includes('arcgis.com')), false, 'Must NEVER call geocode.arcgis.com for parcel input');
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'SECTION_NOT_FOUND');
    });

    await runTest('2.2 實網測試 NLSC：基隆市仁愛區海濱段一小段1地號 核驗段碼 0069 並正確識別需授權狀態', async () => {
        const res = await addon.searchParcelLocation('基隆市仁愛區海濱段一小段1地號');
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'AUTH_REQUIRED');
        assert.equal(res.resolved.countyCode, 'C');
        assert.equal(res.resolved.townCode, 'C04');
        assert.equal(res.resolved.sectCode, '0069');
        assert.equal(res.resolved.landNo8, '00010000');
        assert.match(res.message, /PERMISSION DENIED/);
    });

    await runTest('2.3 實網測試 NLSC：漏填小段（基隆市仁愛區海濱段1地號）明確提示可用小段而不亂猜', async () => {
        const res = await addon.searchParcelLocation('基隆市仁愛區海濱段1地號');
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'MISSING_SUBSECTION');
        assert.ok(Array.isArray(res.availableSubsections) && res.availableSubsections.includes('海濱段一小段'));
    });

    await runTest('2.4 NLSC 授權回應解析：GML / WKT / GeoJSON 邊界與面積、地目、權利人類別（有給才顯示）', async () => {
        const mockAuthorizedFetch = async (url) => {
            if (url.includes('CadasMapQuery')) {
                return {
                    ok: true,
                    status: 200,
                    text: async () => `
                        <wfs:FeatureCollection>
                            <WFS:AREA>5625.32</WFS:AREA>
                            <gml:Polygon srsName="EPSG:4326">
                                <gml:posList>25.1280 121.7410 25.1280 121.7420 25.1290 121.7420 25.1290 121.7410 25.1280 121.7410</gml:posList>
                            </gml:Polygon>
                        </wfs:FeatureCollection>`
                };
            }
            if (url.includes('CadasMapPosition')) {
                return {
                    ok: true,
                    status: 200,
                    text: async () => '<cadsPositionItem><repX>121.741500</repX><repY>25.128500</repY><ldX>121.741000</ldX><ldY>25.128000</ldY><rtX>121.742000</rtX><rtY>25.129000</rtY></cadsPositionItem>'
                };
            }
            if (url.includes('CadasAttrQuery')) {
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify([{ AA05: '0540415', AA08: '建', AA10: 5625.32, AA11: 'AC', AA12: 'EP' }])
                };
            }
            if (url.includes('CadasLandInfo')) {
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({ buildList: ['00001000'], ownerType: { '本國人': '99.25%', '本國私法人': '0.75%' } })
                };
            }
            return { ok: true, status: 200, text: async () => '<LISERVICERSGMSG><STATUS>0</STATUS></LISERVICERSGMSG>' };
        };

        const resolved = {
            county: '基隆市', countyCode: 'C', townCode: 'C04', townName: '仁愛區',
            sectCode: '0069', sectName: '海濱段一小段', landNo8: '01230004', formattedLandNo: '123-4'
        };
        const out = await addon.queryNlscParcelApis(resolved, { endpoint: 'https://proxy.example.com', apiKey: 'TEST_TOKEN' }, mockAuthorizedFetch);
        assert.equal(out.ok, true);
        assert.equal(out.lat, 25.1285);
        assert.equal(out.lng, 121.7415);
        assert.equal(out.geometryFormat, 'GML');
        assert.equal(out.polygons[0][0].length, 5);
        assert.equal(out.attributes.areaSqm, 5625.32);
        assert.equal(out.attributes.landCategory, '建');
        assert.match(out.attributes.ownerType, /本國人 99\.25%/);

        // WKT (TWD97 EPSG:3826 自動轉 WGS84) 與空屬性不編造測試
        const wktGeom = addon.parseParcelGeometry('POLYGON ((303500 2767700, 303600 2767700, 303600 2767800, 303500 2767800, 303500 2767700))');
        assert.equal(wktGeom.format, 'WKT');
        assert.equal(addon.isWithinTaiwanBounds(wktGeom.center.lat, wktGeom.center.lng), true);

        const emptyAttr = addon.extractParcelAttributes([{}], {}, {});
        assert.equal(emptyAttr.area, undefined);
        assert.equal(emptyAttr.landCategory, undefined);
        assert.equal(emptyAttr.ownerType, undefined);
    });

    // ========================================================================
    // 3. ArcGIS 門牌修正、台灣範圍過濾與「中山路1號」實網測試
    // ========================================================================
    await runTest('3.1 台灣經緯度範圍過濾與候選排序 (過濾青島/北京，PointAddress 優先於 StreetName)', () => {
        const rawCandidates = [
            { address: '山东省青岛市市南区中山路1号', score: 100, location: { x: 120.31438, y: 36.06283 }, attributes: { Addr_type: 'PointAddress' } },
            { address: '北京市東城區長安街1號', score: 95, location: { x: 116.41004, y: 39.92690 }, attributes: { Addr_type: 'PointAddress' } },
            { address: '高雄市前鎮區中山路', score: 100, location: { x: 120.305, y: 22.612 }, attributes: { Addr_type: 'StreetName' } },
            { address: '高雄市前鎮區中山路1號', score: 99.2, location: { x: 120.306, y: 22.613 }, attributes: { Addr_type: 'PointAddress' } }
        ];
        const sorted = addon.filterAndSortTaiwanCandidates(rawCandidates, { lat: 22.61, lng: 120.30 });
        assert.equal(sorted.length, 2, 'Qingdao and Beijing must be filtered out');
        assert.equal(sorted[0].address, '高雄市前鎮區中山路1號', 'PointAddress (99.2) should rank above StreetName (100)');
        assert.equal(sorted[1].address, '高雄市前鎮區中山路');

        // 街道中心結果不得自動直接飛
        const streetOnlyEval = addon.evaluateAddressCandidates([sorted[1]], '高雄市前鎮區中山路');
        assert.equal(streetOnlyEval.action, 'LIST');

        // 全部為境外結果時明確回傳 NONE
        const noneSorted = addon.filterAndSortTaiwanCandidates([rawCandidates[0], rawCandidates[1]]);
        const noneEval = addon.evaluateAddressCandidates(noneSorted, '青島市中山路1號');
        assert.equal(noneEval.action, 'NONE');
    });

    await runTest('3.2 實網測試 ArcGIS 門牌「中山路1號」：不飛青島/台灣境外，全部候選皆在台灣且列清單供選', async () => {
        const res = await globalThis.searchExternalAddress('中山路1號', {
            center: { lat: 25.0478, lng: 121.5170 },
            distance: 50000
        });
        assert.ok(res && res.evaluation, 'Should receive evaluation from live ArcGIS');
        assert.ok(res.url.includes('maxLocations=5'), 'URL must set maxLocations=5');
        assert.ok(res.url.includes('location='), 'URL must include location bias');
        assert.ok(res.url.includes('distance=50000'), 'URL must include distance preference');
        assert.ok(res.evaluation.candidates.length > 0, 'Should find Taiwan candidates for 中山路1號');
        for (const c of res.evaluation.candidates) {
            assert.equal(addon.isWithinTaiwanBounds(c.lat, c.lng), true, `Candidate ${c.address} (${c.lat}, ${c.lng}) must be inside Taiwan`);
        }
        assert.equal(res.evaluation.action, 'LIST', 'Ambiguous multi-district 中山路1號 should list candidates rather than blindly flying');
    });

    await runTest('3.3 實網測試 ArcGIS 完整門牌「臺北市中正區羅斯福路三段242號」：高吻合 PointAddress 直接定位', async () => {
        const res = await globalThis.searchExternalAddress('臺北市中正區羅斯福路三段242號', {
            center: { lat: 25.0478, lng: 121.5170 }
        });
        assert.equal(res.evaluation.action, 'LOCATE');
        assert.equal(res.evaluation.selected.addrType, 'PointAddress');
        assert.ok(res.evaluation.selected.score >= 95);
        assert.ok(Math.abs(res.evaluation.selected.lat - 25.0176) < 0.005);
        assert.ok(Math.abs(res.evaluation.selected.lng - 121.5311) < 0.005);
    });

    await runTest('3.4 局部地址智慧搜尋：前處理、轄區前綴/基隆中心偏權、放寬查詢與 6 個必測案例', async () => {
        // 前處理正規化
        assert.equal(addon.normalizeAddressQuery('深溪路３６巷'), '深溪路36巷');
        assert.equal(addon.normalizeAddressQuery('深溪路 36 巷'), '深溪路36巷');
        assert.equal(addon.normalizeAddressQuery('基隆市 信義區 深溪路 36 號'), '基隆市信義區深溪路36號');
        assert.equal(addon.hasTaiwanCountyPrefix('基隆市信義區深溪路36號'), true);
        assert.equal(addon.hasTaiwanCountyPrefix('台北市中正區中山南路1號'), true);
        assert.equal(addon.hasTaiwanCountyPrefix('深溪路36巷'), false);
        assert.equal(addon.extractRoadNameFromQuery('基隆市信義區深溪路36號'), '深溪路');
        assert.equal(addon.extractRoadNameFromQuery('基隆市中山區中山路1號'), '中山路');
        assert.deepEqual(addon.buildRelaxedAddressQueries('深溪路36巷5弄2號'), ['深溪路36巷', '深溪路']);

        // 必測案例 1~3：深溪路36巷 / 深溪路 36 巷 / 深溪路３６巷
        for (const q of ['深溪路36巷', '深溪路 36 巷', '深溪路３６巷']) {
            const res = await globalThis.searchExternalAddress(q);
            assert.equal(res.normalizedQuery, '深溪路36巷', `正規化失敗：${q}`);
            assert.equal(res.evaluation.action, 'LIST', `道路/巷層級應列候選：${q}`);
            assert.ok(res.evaluation.candidates.length > 0, `應有候選結果：${q}`);
            const top = res.evaluation.candidates[0];
            assert.ok(top.address.includes('基隆市') && top.address.includes('深溪路36巷'),
                `首筆應為基隆市深溪路36巷，實得：${top.address} (${q})`);
            console.log(`      [案例] ${q} -> ${res.evaluation.action} (${res.evaluation.candidates.length}筆) top=${top.address} (score=${top.score})`);
        }

        // 必測案例 4：深溪路36號
        const resNo36 = await globalThis.searchExternalAddress('深溪路36號');
        assert.ok(resNo36.evaluation.candidates.length > 0, '深溪路36號應有候選');
        assert.ok(resNo36.evaluation.candidates[0].address.includes('基隆市信義區深溪路36號'),
            `首筆應為基隆市信義區深溪路36號，實得：${resNo36.evaluation.candidates[0].address}`);
        console.log(`      [案例] 深溪路36號 -> ${resNo36.evaluation.action} (${resNo36.evaluation.candidates.length}筆) top=${resNo36.evaluation.candidates[0].address} (score=${resNo36.evaluation.candidates[0].score})`);

        // 必測案例 5：中山路1號（多縣市同名，應列候選）
        const resZs = await globalThis.searchExternalAddress('中山路1號');
        assert.equal(resZs.evaluation.action, 'LIST', '中山路1號多縣市同名應列候選');
        assert.ok(resZs.evaluation.candidates.length >= 2, '中山路1號應有多筆台灣候選');
        for (const c of resZs.evaluation.candidates) {
            assert.equal(addon.isWithinTaiwanBounds(c.lat, c.lng), true);
        }
        console.log(`      [案例] 中山路1號 -> ${resZs.evaluation.action} (${resZs.evaluation.candidates.length}筆) top=${resZs.evaluation.candidates[0].address} (score=${resZs.evaluation.candidates[0].score})`);

        // 必測案例 6：基隆市信義區深溪路36號
        const resFull = await globalThis.searchExternalAddress('基隆市信義區深溪路36號');
        assert.ok(resFull.evaluation.candidates.length > 0);
        assert.ok(resFull.evaluation.candidates[0].address.includes('基隆市信義區深溪路36號'));
        console.log(`      [案例] 基隆市信義區深溪路36號 -> ${resFull.evaluation.action} (${resFull.evaluation.candidates.length}筆) top=${resFull.evaluation.candidates[0].address} (score=${resFull.evaluation.candidates[0].score})`);

        // 策略 C 放寬查詢驗證（mock：原查詢無結果，放寬至「深溪路」有結果）
        const seenQueries = [];
        const mockRelaxFetch = async (url) => {
            const m = String(url).match(/singleLine=([^&]+)/);
            const qText = m ? decodeURIComponent(m[1]) : '';
            seenQueries.push(qText);
            if (qText === '基隆市深溪路') {
                return {
                    json: async () => ({
                        candidates: [{
                            address: '基隆市信義區深溪路, 201',
                            score: 100,
                            location: { x: 121.78047, y: 25.12845 },
                            attributes: { Addr_type: 'StreetName', Country: 'TWN' }
                        }]
                    })
                };
            }
            return { json: async () => ({ candidates: [] }) };
        };
        const resRelax = await globalThis.searchExternalAddress('深溪路9999巷88弄77號', { fetchImpl: mockRelaxFetch });
        assert.equal(resRelax.strategyUsed, 'relaxed');
        assert.equal(resRelax.evaluation.action, 'LIST');
        assert.ok(resRelax.evaluation.reason.includes('已放寬查詢'));
        assert.ok(resRelax.evaluation.candidates[0].address.includes('深溪路'));
        assert.ok(seenQueries.some(q => q.includes('深溪路9999巷')));
        console.log(`      [案例] 策略C放寬(深溪路9999巷88弄77號) -> ${resRelax.evaluation.action} top=${resRelax.evaluation.candidates[0].address} reason=${resRelax.evaluation.reason}`);
    });

    // ========================================================================
    // 4. 座標轉換核心抽測 (core.js)
    // ========================================================================
    await runTest('4.1 座標轉換抽測：台電圖號 (9碼/11碼) <-> TWD67 <-> TWD97 <-> WGS84 雙向精度與一致性', () => {
        const samples = ['R1998EE79', 'G8150HD78', 'A6635FE6977', 'R1998EE7955'];
        for (const code of samples) {
            const c1 = core.convertAny(code, 'taipower');
            assert.equal(c1.error, undefined, `Should convert ${code}`);
            assert.equal(addon.isWithinTaiwanBounds(c1.lat, c1.lng), true, `${code} -> (${c1.lat}, ${c1.lng}) should lie in Taiwan`);

            // WGS84 -> 台電圖號逆轉換驗證空間誤差 <= 1.5 公尺 (11碼格網精度為 1m)
            const cBack = core.convertAny(`${c1.lat}, ${c1.lng}`, 'wgs84_dd');
            const pOrig = core.parseTaipowerGrid(code);
            const pBack = core.parseTaipowerGrid(cBack.all.taipower_long);
            assert.ok(pOrig && pBack, `Both original and round-trip grids must parse for ${code}`);
            assert.ok(Math.hypot(pOrig.x - pBack.x, pOrig.y - pBack.y) <= 1.5, `Spatial round-trip error > 1.5m for ${code}`);

            // 格網內部點 (非 10m 整數邊界線，如尾碼 55 / 77) 逆轉換前 9 碼完全一致
            if (code.length === 11) {
                assert.equal(cBack.all.taipower, code.slice(0, 9), `Round-trip 9-char Taipower grid mismatch for ${code}`);
            }

            // TWD97 TM2 -> WGS84 雙向精度驗證 (< 2cm)
            const c97 = core.convertAny(c1.all.twd97_tm2, 'twd97_tm2');
            assert.ok(Math.abs(c97.lat - c1.lat) < 0.00002);
            assert.ok(Math.abs(c97.lng - c1.lng) < 0.00002);
        }
    });

    // ========================================================================
    // 5. 現場作業功能抽測 (主題、分享連結、localStorage 收藏/歷史)
    // ========================================================================
    await runTest('5.1 主題跟隨系統 prefers-color-scheme 與 localStorage 記憶、分享連結參數與收藏', () => {
        const mem = createMemoryStorage();
        assert.equal(addon.resolveActiveTheme(mem, true), 'light');
        assert.equal(addon.resolveActiveTheme(mem, false), 'dark');
        mem.setItem('nopower_theme', 'light');
        assert.equal(addon.resolveActiveTheme(mem, false), 'light');

        // NLSC Key & Endpoint 設定儲存讀取
        addon.saveNlscConfig('MY_PROXY_KEY', 'https://nlsc-proxy.example.tw/', mem);
        const cfg = addon.getNlscConfig(mem);
        assert.equal(cfg.apiKey, 'MY_PROXY_KEY');
        assert.equal(cfg.endpoint, 'https://nlsc-proxy.example.tw');
        assert.equal(cfg.hasKey, true);
        assert.equal(cfg.isCustomEndpoint, true);

        // 分享連結編解碼
        const url = addon.buildShareUrl('https://example.com/map/index.html', {
            lat: 25.017612,
            lng: 121.531064,
            zoom: 19,
            query: '臺北市中正區羅斯福路三段242號',
            title: '台電總管理處'
        });
        const decoded = addon.parseShareUrlParams(url.split('?')[1]);
        assert.equal(decoded.hasCoords, true);
        assert.equal(decoded.lat, 25.017612);
        assert.equal(decoded.lng, 121.531064);
        assert.equal(decoded.query, '臺北市中正區羅斯福路三段242號');
        assert.equal(decoded.label, '台電總管理處');

        // 收藏與查詢歷史 localStorage
        const fav1 = addon.toggleFieldFavorite({ lat: 25.01761, lng: 121.53106, title: '台電總處', query: 'R1998EE79' }, mem);
        assert.equal(fav1.added, true);
        assert.equal(fav1.favorites.length, 1);
        const fav2 = addon.toggleFieldFavorite({ lat: 25.01761, lng: 121.53106, title: '台電總處', query: 'R1998EE79' }, mem);
        assert.equal(fav2.added, false);
        assert.equal(fav2.favorites.length, 0);

        const hist = addon.recordFieldHistory({ lat: 25.01761, lng: 121.53106, title: '台電總處' }, mem);
        assert.equal(hist.length, 1);
    });

    // ========================================================================
    // 6. 本輪新增：OSM 移除 / 桿號跳轉 / 免 key 國土測繪圖臺按鈕 / 地籍圖層設定
    // ========================================================================
    const fs = require('node:fs');
    const path = require('node:path');
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

    const addonSrc = fs.readFileSync(path.join(__dirname, '..', 'search_addon.js'), 'utf8');
    await runTest('6.1 底圖清單已移除 OSM，其餘六種底圖（含魯地圖）與左下圖層控制都在，冗餘UI已精簡', async () => {
        assert.equal(/tile\.openstreetmap\.org/i.test(appSrc), false, 'app.js 不應再有 OSM 圖磚');
        assert.equal(/OpenStreetMap|OSM 開放街圖/.test(htmlSrc), false, 'index.html 不應再有 OSM 按鈕');
        for (const name of ['國土測繪通用電子地圖', 'Google 混合圖', 'Google 衛星影像', 'Google 街道圖', '全球地形圖 (OpenTopoMap)', '魯地圖']) {
            assert.ok(appSrc.includes(`"${name}": L.tileLayer(`), `app.js 缺底圖 ${name}`);
        }
        assert.ok(appSrc.includes("L.control.layers(baseLayers, overlayLayers, { collapsed: true, position: 'bottomleft' })"), 'app.js 應保留左下 Leaflet 圖層控制');
        for (const removed of ['btnQuickEmap', 'btnQuickSat', 'btnQuickCadas', 'btnQuickGrid', 'panelLayerMatrix', '底圖與專業疊圖控制', 'data-base-layer=', 'data-overlay-toggle=']) {
            assert.equal(htmlSrc.includes(removed), false, `index.html 不應再有已移除 UI：${removed}`);
        }
        for (const kept of [
            'id="btnQuickGps"', 'id="btnToggleNav"', 'id="btnMoreMenu"', 'id="wsMoreMenu"',
            'id="btnThemeToggle"', 'id="btnOpenGuide"', 'id="totalConverted"',
            'id="btnSecondaryConverter"', 'id="btnMenuConverter"', 'id="layersAdvancedTools"',
            'id="navMetricsGrid"', 'id="fitBoundsBtn"', 'id="clearMapBtn"',
            'id="fullscreenMapBtn"', 'id="layerManagerContainer"', 'id="panelExcel"', 'id="panelMerge"'
        ]) {
            assert.ok(htmlSrc.includes(kept), `index.html 缺少保留元素：${kept}`);
        }
        assert.ok(addonSrc.includes('function setActiveBaseLayer('), 'search_addon.js 應保留 setActiveBaseLayer');
        assert.ok(addonSrc.includes('function toggleOverlayGroup('), 'search_addon.js 應保留 toggleOverlayGroup');
        assert.ok(appSrc.includes('https://tiles.rudymap.tw/latest/{z}/{x}/{y}.png'), 'app.js 缺魯地圖圖磚網址');
        assert.ok(/魯地圖[^\n]*maxNativeZoom: 18/.test(appSrc), '魯地圖應設定 maxNativeZoom: 18');
        assert.ok(appSrc.includes('魯地圖 MOI.OSM Taiwan TOPO © OpenStreetMap contributors'), '魯地圖應標註正確 attribution');
    });

    await runTest('6.2 桿號辨識（中山高分#2、中興48R1 等）且不誤判地址/地號/座標/圖號', async () => {
        for (const s of [
            '中興48R1', '中興 48R1', '中興４８Ｒ１', '深溪幹12A3', '信義分5L', '中興48R1A2',
            '中山高分#2', '中山高分 #2', '中山高分＃2', '中興48#2', '深溪幹12#3',
            '中山高分#2A', '中山高分#2R1', '中興#48R1', '中興48#2A', '中山高分#2-1', '中興48R#2'
        ]) {
            assert.equal(addon.isPoleNumberQuery(s), true, `應辨識為桿號：${s}`);
        }
        for (const s of [
            '中山路1號', '中山路1', '基隆市仁愛區海濱段一小段1地號', '海濱段123-4', 'R1998EE79', 'G8150HD78',
            'G8150HD7812', '25.0176,121.5311', '303598.05 2767833.13', '臺北市中正區羅斯福路三段242號',
            '中山路二段12巷3弄4號5樓', '中山路1號#2', '深溪路36巷#2', '海濱段#2', '中正段100地號',
            '深溪路36巷', '信義區', '中興48', '中山高分#', '#2', '中興48#2#3'
        ]) {
            assert.equal(addon.isPoleNumberQuery(s), false, `不應辨識為桿號：${s}`);
        }
        assert.equal(addon.normalizePoleNumber('中興 48r1'), '中興48R1');
        assert.equal(addon.normalizePoleNumber('中山高分 ＃2'), '中山高分#2');
        assert.equal(addon.isParcelQuery('中興48R1'), false, '桿號不應被當地號');
        assert.equal(addon.isParcelQuery('中山高分#2'), false, '含 # 桿號不應被當地號');
        assert.equal(core.guessCoordinateSystem('中興48R1') ? true : false, false, '桿號不應被當座標/圖號');
        assert.equal(Boolean(core.guessCoordinateSystem('中山高分#2')), false, '含 # 桿號不應被當座標/圖號');
    });

    await runTest('6.3 桿號跳轉：預設 Branch=Keelung、可切換區處（值取自 TPCToMap 選單）、按鈕帶桿號', async () => {
        const mem = createMemoryStorage();
        assert.equal(addon.TPC_POLE_BRANCHES.length, 23);
        assert.equal(addon.getTpcPoleBranch(mem), 'Keelung');
        assert.equal(addon.buildTpcPoleUrl(addon.getTpcPoleBranch(mem)), 'https://linspace.somee.com/TPCToMap/?Branch=Keelung');
        assert.equal(addon.setTpcPoleBranch('Taipei City', mem), true);
        assert.equal(addon.getTpcPoleBranch(mem), 'Taipei City');
        assert.equal(addon.buildTpcPoleUrl('Taipei City'), 'https://linspace.somee.com/TPCToMap/?Branch=Taipei%20City');
        assert.equal(addon.setTpcPoleBranch('NotABranch', mem), false, '未知區處不寫入');
        const html = addon.buildPoleCardHtml('中興48R1', 'Keelung');
        assert.ok(html.includes('href="https://linspace.somee.com/TPCToMap/?Branch=Keelung"'));
        assert.ok(html.includes('data-pole="中興48R1"'));
        assert.ok(html.includes('js-pole-branch-select') && html.includes('value="Hualien"'));
        assert.ok(html.includes('target="_blank"'));
        const htmlHash = addon.buildPoleCardHtml('中山高分#2', 'Keelung');
        assert.ok(htmlHash.includes('href="https://linspace.somee.com/TPCToMap/?Branch=Keelung"'));
        assert.ok(htmlHash.includes('data-pole="中山高分#2"'));
        // 透過統一搜尋入口觸發（無 DOM 環境下回傳結果物件），確認不走 ArcGIS
        const origFetch = globalThis.fetch;
        let arcgisCalls = 0;
        globalThis.fetch = async (u) => { if (String(u).includes('arcgis')) arcgisCalls++; throw new Error('should not fetch'); };
        try {
            const res = await addon.runOmniSearch('中興48R1');
            assert.equal(res.type, 'POLE');
            assert.equal(res.poleNo, '中興48R1');
            const resHash = await addon.runOmniSearch('中山高分#2');
            assert.equal(resHash.type, 'POLE');
            assert.equal(resHash.poleNo, '中山高分#2');
            assert.equal(resHash.url, 'https://linspace.somee.com/TPCToMap/?Branch=Keelung');
            assert.equal(arcgisCalls, 0);
        } finally { globalThis.fetch = origFetch; }
    });

    await runTest('6.4 地號未授權（PERMISSION DENIED）出現免 key 國土測繪圖臺按鈕且連結正確', async () => {
        assert.equal(addon.buildNlscGolandUrl('C', '0069', '00010000'), 'https://maps.nlsc.gov.tw/goland/C/006900010000/EMAP_B/DMAPS');
        assert.equal(addon.buildNlscGolandUrl('C', '69', '00010000'), '', '段碼格式不符不產生連結');
        const parsed = addon.parseParcelInput('基隆市仁愛區海濱段一小段1地號');
        // 開放 API（ListTown/ListLandSection）走實網核驗段碼；地籍 API 一律模擬 404 PERMISSION DENIED
        const mockFetch = async (u, init) => {
            const url = String(u);
            if (url.includes('/other/')) return fetch(url, init);
            return { ok: false, status: 404, text: async () => 'PERMISSION DENIED', json: async () => { throw new Error('x'); } };
        };
        const cfg = { endpoint: 'https://api.nlsc.gov.tw', apiKey: '', isCustomEndpoint: false };
        const sec = await addon.resolveNlscSection(parsed, cfg, mockFetch);
        assert.equal(sec.ok, true, JSON.stringify(sec));
        const out = await addon.queryNlscParcelApis(sec, cfg, mockFetch);
        assert.equal(out.reason, 'AUTH_REQUIRED');
        const html = addon.buildParcelStatusCardHtml(parsed, out);
        assert.ok(html.includes('在國土測繪圖臺開啟此地號（免 key）'));
        assert.ok(html.includes('href="https://maps.nlsc.gov.tw/goland/C/006900010000/EMAP_B/DMAPS"'));
        assert.ok(html.includes('target="_blank"'));
        // 非 AUTH_REQUIRED（例如查無地號）不顯示免 key 按鈕
        const html2 = addon.buildParcelStatusCardHtml(parsed, { ok: false, reason: 'PARCEL_NOT_FOUND', resolved: sec, message: 'x' });
        assert.equal(html2.includes('免 key'), false);
    });

    await runTest('6.5 地籍/段籍 WMTS 圖層設定 maxNativeZoom=18 並有圖磚錯誤重試', async () => {
        assert.ok(/LAND_OPENDATA[^\n]*maxNativeZoom: 18/.test(appSrc));
        assert.ok(/LANDSECT[^\n]*maxNativeZoom: 18/.test(appSrc));
        assert.ok(appSrc.includes("layer.on('tileerror'") && appSrc.includes('nlscRetried'));
    });

    const failed = results.filter(r => r.status === 'FAIL');
    console.log('\n============================================================');
    console.log(`測試總結：共 ${results.length} 項，通過 ${results.length - failed.length} 項，失敗 ${failed.length} 項`);
    console.log('============================================================');
    if (failed.length > 0) process.exit(1);
}

main().catch(err => {
    console.error('Fatal test runner error:', err);
    process.exit(1);
});
