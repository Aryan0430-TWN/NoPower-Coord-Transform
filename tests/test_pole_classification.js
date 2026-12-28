'use strict';

const assert = require('node:assert/strict');
// 提供最小離線 proj4 stub，避免載入 core.js 時依賴 CDN 或網路
function stubProj4(src, dst, coord) {
    // 僅供 guessCoordinateSystem 呼叫 convertAny 時通過結構與邊界檢查
    if (Array.isArray(coord)) return [121.5, 25.0];
    return {
        forward: () => [300000, 2767000],
        inverse: () => [121.5, 25.0]
    };
}
stubProj4.defs = () => {};
globalThis.proj4 = stubProj4;

const core = require('../core.js');

// 將 guessCoordinateSystem 掛到全域，與瀏覽器載入順序一致
globalThis.guessCoordinateSystem = core.guessCoordinateSystem;
globalThis.convertAny = core.convertAny;

const addon = require('../search_addon.js');

const DEFAULT_URL = 'https://linspace.somee.com/TPCToMap/?Branch=Keelung';

async function main() {
    let passed = 0;
    let failed = 0;

    function record(group, input, ok, detail) {
        if (ok) {
            passed++;
            console.log(`[PASS] [${group}] ${JSON.stringify(input)} -> ${detail}`);
        } else {
            failed++;
            console.error(`[FAIL] [${group}] ${JSON.stringify(input)} -> ${detail}`);
        }
    }

    // 停用 fetch 以確保純離線驗證
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (u) => {
        throw new Error(`Unexpected network fetch during offline test: ${u}`);
    };

    try {
        // 1. 桿號正向案例（含 # 新格式與既有英數字格式）
        const poleCases = [
            { input: '中山高分#2', expected: '中山高分#2' },
            { input: '中山高分 #2', expected: '中山高分#2' },
            { input: '中山高分＃2', expected: '中山高分#2' },
            { input: '中山高分 ＃2', expected: '中山高分#2' },
            { input: '中興48#2', expected: '中興48#2' },
            { input: '深溪幹12#3', expected: '深溪幹12#3' },
            { input: '中山高分#2A', expected: '中山高分#2A' },
            { input: '中山高分#2a', expected: '中山高分#2A' },
            { input: '中山高分#2R1', expected: '中山高分#2R1' },
            { input: '中興#48R1', expected: '中興#48R1' },
            { input: '中興48#2A', expected: '中興48#2A' },
            { input: '中山高分#2-1', expected: '中山高分#2-1' },
            { input: '中興48R#2', expected: '中興48R#2' },
            { input: '中興48R1', expected: '中興48R1' },
            { input: '中興 48R1', expected: '中興48R1' },
            { input: '中興４８Ｒ１', expected: '中興48R1' },
            { input: '深溪幹12A3', expected: '深溪幹12A3' },
            { input: '信義分5L', expected: '信義分5L' },
            { input: '中興48R1A2', expected: '中興48R1A2' }
        ];

        for (const tc of poleCases) {
            const isPole = addon.isPoleNumberQuery(tc.input);
            const isParcel = addon.isParcelQuery(tc.input);
            const coord = core.guessCoordinateSystem(tc.input);
            const norm = addon.normalizePoleNumber(tc.input);
            let omniRes = null;
            let omniErr = null;
            try {
                omniRes = await addon.runOmniSearch(tc.input);
            } catch (e) {
                omniErr = e.message;
            }
            const ok = isPole === true
                && isParcel === false
                && coord === null
                && norm === tc.expected
                && !omniErr
                && omniRes
                && omniRes.type === 'POLE'
                && omniRes.poleNo === tc.expected
                && omniRes.url === DEFAULT_URL;
            record(
                'POLE',
                tc.input,
                ok,
                `isPole=${isPole}, isParcel=${isParcel}, coord=${coord ? coord.type : 'null'}, norm=${norm}, omni=${omniErr ? 'ERR:' + omniErr : omniRes?.type + ':' + omniRes?.poleNo + '@' + omniRes?.url}`
            );
        }

        // 2. 地號案例（應由 isParcelQuery 攔截，且 isPoleNumberQuery 為 false）
        const parcelCases = [
            '基隆市仁愛區海濱段一小段1地號',
            '海濱段123-4',
            '中正段100地號',
            '臺北市中正區中正段一小段12-3地號',
            '仁愛區海濱段1地號',
            '海濱段一小段5-2'
        ];

        for (const input of parcelCases) {
            const isParcel = addon.isParcelQuery(input);
            const isPole = addon.isPoleNumberQuery(input);
            const ok = isParcel === true && isPole === false;
            record('PARCEL', input, ok, `isParcel=${isParcel}, isPole=${isPole}`);
        }

        // 3. 台電圖號與座標案例（應由 guessCoordinateSystem 辨識，且 isPoleNumberQuery 為 false）
        const coordCases = [
            { input: 'R1998EE79', expectedType: 'grid' },
            { input: 'G8150HD78', expectedType: 'grid' },
            { input: 'G8150HD7812', expectedType: 'grid' },
            { input: '25.0176,121.5311', expectedType: 'wgs84' },
            { input: '303598 2767833', expectedType: 'tm2' }
        ];

        for (const tc of coordCases) {
            const coord = core.guessCoordinateSystem(tc.input);
            const isPole = addon.isPoleNumberQuery(tc.input);
            const ok = Boolean(coord) && coord.type === tc.expectedType && isPole === false;
            record('COORD/GRID', tc.input, ok, `coord=${coord ? coord.type : 'null'}, isPole=${isPole}`);
        }

        // 4. 門牌地址與不完整字串（不應誤判為桿號）
        const nonPoleCases = [
            '中山路1號',
            '中山路1',
            '臺北市中正區羅斯福路三段242號',
            '中山路二段12巷3弄4號5樓',
            '中山路1號#2',
            '深溪路36巷#2',
            '深溪路36巷',
            '海濱段#2',
            '信義區',
            '中興48',
            '中山高分#',
            '#2',
            '中興48#2#3',
            ''
        ];

        for (const input of nonPoleCases) {
            const isPole = addon.isPoleNumberQuery(input);
            const ok = isPole === false;
            record('NON-POLE', input, ok, `isPole=${isPole}`);
        }

        // 5. 卡片 HTML 保留既有行為
        const card = addon.buildPoleCardHtml('中山高分#2', 'Keelung');
        const cardOk = card.includes(`href="${DEFAULT_URL}"`)
            && card.includes('data-pole="中山高分#2"')
            && card.includes('js-pole-branch-select')
            && card.includes('target="_blank"');
        assert.ok(cardOk, '桿號卡片 HTML 應包含預設基隆 Branch 連結與 data-pole');
        record('CARD', '中山高分#2', cardOk, `href=${DEFAULT_URL}, data-pole=中山高分#2, target=_blank`);
    } finally {
        globalThis.fetch = origFetch;
    }

    console.log('\n============================================================');
    console.log(`離線分類測試總結：共 ${passed + failed} 項，通過 ${passed} 項，失敗 ${failed} 項`);
    console.log('============================================================');
    if (failed > 0) process.exit(1);
}

main().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
});
