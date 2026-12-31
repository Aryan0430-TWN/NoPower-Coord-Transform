/* layer-catalog.js - 9 大主題圖層定義、檔名/路徑自動辨識與圖層鍵值管理 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.OverlayLayerCatalog = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const THEMES = [
        {
            id: 'conduit',
            name: '高低壓管路圖',
            shortName: '管路',
            color: '#0f172a',
            aliases: ['高低壓管路圖', '高低壓管路', '管路圖', '管路', 'conduit', 'duct', 'pipe']
        },
        {
            id: 'dist_sys',
            name: '配電系統圖',
            shortName: '配電系統',
            color: '#dc2626',
            aliases: ['配電系統圖', '配電系統', '配電圖', 'dist_sys', 'dist', 'distribution']
        },
        {
            id: 'hv_ug',
            name: '高壓地下線路圖',
            shortName: '高壓地下',
            color: '#b91c1c',
            aliases: ['高壓地下線路圖', '高壓地下線路', '高壓地下', '高壓電纜', 'hv_ug', 'hvug']
        },
        {
            id: 'lv_ug',
            name: '低壓地下線路圖',
            shortName: '低壓地下',
            color: '#ea580c',
            aliases: ['低壓地下線路圖', '低壓地下線路', '低壓地下', '低壓電纜', 'lv_ug', 'lvug']
        },
        {
            id: 'overhead',
            name: '架空線路圖',
            shortName: '架空線路',
            color: '#2563eb',
            aliases: ['架空線路圖', '架空線路', '架空', 'overhead']
        },
        {
            id: 'streetlight',
            name: '路燈系統圖',
            shortName: '路燈',
            color: '#ca8a04',
            aliases: ['路燈系統圖', '路燈系統', '路燈', 'streetlight']
        },
        {
            id: 'fiber',
            name: '光纖系統圖',
            shortName: '光纖',
            color: '#7c3aed',
            aliases: ['光纖系統圖', '光纖系統', '光纖', 'fiber', 'optical']
        },
        {
            id: 'ledger',
            name: '台帳系統圖',
            shortName: '台帳',
            color: '#0d9488',
            aliases: ['台帳系統圖', '台帳系統', '台帳', '臺帳系統圖', '臺帳', 'ledger']
        },
        {
            id: 'topo',
            name: '地形圖',
            shortName: '地形',
            color: '#475569',
            aliases: ['地形圖', '地形', 'topo', 'terrain']
        }
    ];

    const THEME_MAP = new Map(THEMES.map(t => [t.id, t]));

    // 預先依別名長度由長至短排序，確保「高壓地下線路圖」優先於較短詞彙
    const SORTED_ALIASES = [];
    for (const t of THEMES) {
        for (const a of t.aliases) {
            SORTED_ALIASES.push({ alias: a.toLowerCase(), len: a.length, themeId: t.id });
        }
    }
    SORTED_ALIASES.sort((a, b) => b.len - a.len);

    function getAllThemes() {
        return THEMES.slice();
    }

    function getThemeById(id) {
        return THEME_MAP.get(id) || THEMES[0];
    }

    function createDefaultThemePrefs() {
        const prefs = {};
        for (const t of THEMES) {
            prefs[t.id] = {
                visible: true,
                opacity: 0.85,
                strokeWidthScale: 1.0
            };
        }
        return prefs;
    }

    function detectThemeFromString(str) {
        const s = String(str || '').toLowerCase();
        if (!s) return { themeId: 'conduit', matched: false };
        for (const entry of SORTED_ALIASES) {
            if (s.includes(entry.alias)) {
                return { themeId: entry.themeId, matched: true };
            }
        }
        return { themeId: 'conduit', matched: false };
    }

    function parseSheetAndThemeFromPath(filePathOrName, georefMod) {
        const raw = String(filePathOrName || '').replace(/\\/g, '/');
        let sheetCode = null;
        if (georefMod && typeof georefMod.parseSheetCodeFromFilename === 'function') {
            sheetCode = georefMod.parseSheetCodeFromFilename(raw);
        } else {
            const m = raw.toUpperCase().match(/(?:^|[^A-Z0-9])([A-HJ-W]\d{4})(?:$|[^A-Z0-9])/);
            sheetCode = m ? m[1] : null;
        }
        const detected = detectThemeFromString(raw);
        return {
            sheetCode,
            themeId: detected.themeId,
            themeMatched: detected.matched
        };
    }

    function canonicalArchivePath(sheetCode, themeId) {
        const sc = String(sheetCode || 'UNKNOWN').toUpperCase();
        const theme = getThemeById(themeId);
        return `${sc}/${theme.name}.pdf`;
    }

    function canonicalFlatFilename(sheetCode, themeId) {
        const sc = String(sheetCode || 'UNKNOWN').toUpperCase();
        const theme = getThemeById(themeId);
        return `${sc}_${theme.name}.pdf`;
    }

    function makeLayerKey(sheetCode, themeId) {
        return `${String(sheetCode || 'UNKNOWN').toUpperCase()}::${themeId || 'conduit'}`;
    }

    return {
        THEMES,
        getAllThemes,
        getThemeById,
        createDefaultThemePrefs,
        detectThemeFromString,
        parseSheetAndThemeFromPath,
        canonicalArchivePath,
        canonicalFlatFilename,
        makeLayerKey
    };
}));
