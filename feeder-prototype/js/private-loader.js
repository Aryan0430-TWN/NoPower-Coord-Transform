/* private-loader.js - 私人資料載入抽象層（本機匯入 / 記憶體權杖 URL）與 NoPower 定位整合 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FeederPrivateLoader = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const FEEDER_ACCESS_CONFIG = {
        mode: 'private-only',
        publicManifestUrl: null, // 公開切換時可填入公開 manifest URL 或移除 token 檢查
        allowSyntheticDemo: true,
        persistTokens: false // 安全原則：權杖絕不寫入 localStorage / sessionStorage
    };

    const TPC_POLE_SITE_URL = 'https://linspace.somee.com/TPCToMap/';
    const TPC_POLE_BRANCH_STORAGE_KEY = 'nopower_tpc_branch';
    const TPC_POLE_DEFAULT_BRANCH = 'Keelung';

    // 純記憶體權杖儲存（重整即清空，不落地）
    const _sessionTokens = new Map();

    function setSessionToken(scope, token) {
        const key = scope || 'default';
        if (!token) _sessionTokens.delete(key);
        else _sessionTokens.set(key, String(token).trim());
    }

    function getSessionToken(scope) {
        return _sessionTokens.get(scope || 'default') || null;
    }

    function clearSessionToken(scope) {
        if (scope) _sessionTokens.delete(scope);
        else _sessionTokens.clear();
    }

    async function fetchPrivateResource(url, opts) {
        const options = opts || {};
        const targetUrl = String(url || '').trim();
        if (!targetUrl) {
            return { ok: false, status: 0, error: '請提供有效的私人資源 URL' };
        }
        const headers = new Headers(options.headers || {});
        const token = options.token || getSessionToken(options.scope);
        const authType = options.authType || (token ? 'bearer' : 'none');

        if (token) {
            if (authType === 'bearer') {
                headers.set('Authorization', `Bearer ${token}`);
            } else if (authType === 'header') {
                headers.set(options.headerName || 'X-Feeder-Token', token);
            }
        }

        const fetchFn = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
        if (!fetchFn) {
            return { ok: false, status: 0, error: '目前環境不支援 fetch' };
        }

        try {
            const resp = await fetchFn(targetUrl, {
                method: 'GET',
                headers,
                credentials: options.credentials || 'omit'
            });
            if (!resp.ok) {
                return {
                    ok: false,
                    status: resp.status,
                    error: resp.status === 401 || resp.status === 403
                        ? `權限不足或權杖無效 (HTTP ${resp.status})`
                        : `讀取私人資源失敗 (HTTP ${resp.status})`
                };
            }
            const rt = options.responseType || 'auto';
            let data;
            if (rt === 'arrayBuffer') data = await resp.arrayBuffer();
            else if (rt === 'json') data = await resp.json();
            else if (rt === 'text') data = await resp.text();
            else {
                const ct = (resp.headers && resp.headers.get && resp.headers.get('content-type')) || '';
                if (ct.includes('json')) data = await resp.json();
                else if (ct.includes('pdf') || ct.includes('octet-stream')) data = await resp.arrayBuffer();
                else data = await resp.text();
            }
            return { ok: true, status: resp.status, data };
        } catch (err) {
            return { ok: false, status: 0, error: `網路或 CORS 錯誤：${err.message || err}` };
        }
    }

    /**
     * 解析使用者從本機選擇的多個檔案（JSON / PDF / SVG / 截圖 PNG, JPG）並自動配對 fileRef
     */
    async function parseImportedFiles(fileList) {
        const files = Array.from(fileList || []);
        const jsons = [];
        const diagrams = new Map(); // filename -> { file, kind, name, mimeType }
        const screenshots = [];
        const errors = [];

        for (const file of files) {
            const name = file.name || 'unnamed';
            const lower = name.toLowerCase();
            try {
                if (lower.endsWith('.json')) {
                    const text = await file.text();
                    jsons.push({ name, parsed: JSON.parse(text) });
                } else if (lower.endsWith('.pdf')) {
                    diagrams.set(name, { file, name, kind: 'pdf', mimeType: 'application/pdf' });
                } else if (lower.endsWith('.svg')) {
                    diagrams.set(name, { file, name, kind: 'svg', mimeType: 'image/svg+xml' });
                } else if (/\.(png|jpe?g|webp)$/.test(lower)) {
                    screenshots.push({ file, name, kind: 'screenshot', mimeType: file.type || 'image/png' });
                } else {
                    errors.push(`不支援的檔案類型：${name}`);
                }
            } catch (e) {
                errors.push(`讀取 ${name} 失敗：${e.message || e}`);
            }
        }

        const paired = [];
        for (const j of jsons) {
            const feeders = Array.isArray(j.parsed?.feeders)
                ? j.parsed.feeders
                : (j.parsed?.feederId ? [j.parsed] : []);
            for (const f of feeders) {
                const ref = f?.diagram?.fileRef;
                if (ref && diagrams.has(ref)) {
                    paired.push({ feederId: f.feederId, jsonName: j.name, diagramName: ref });
                }
            }
        }

        return { jsons, diagrams, screenshots, paired, errors };
    }

    function getStoredTpcBranch() {
        try {
            if (typeof localStorage !== 'undefined') {
                return localStorage.getItem(TPC_POLE_BRANCH_STORAGE_KEY) || TPC_POLE_DEFAULT_BRANCH;
            }
        } catch (e) { /* ignore */ }
        return TPC_POLE_DEFAULT_BRANCH;
    }

    function buildTpcToMapUrl(branch) {
        const b = branch || getStoredTpcBranch();
        return `${TPC_POLE_SITE_URL}?Branch=${encodeURIComponent(b)}`;
    }

    /**
     * 串接 NoPower 主頁現有圖號/座標深層連結（../index.html?q=B8046GA94&lat=...&lng=...&label=...）
     */
    function buildNoPowerMapUrl(equipment, feeder, basePath) {
        const base = basePath || '../index.html';
        const params = new URLSearchParams();
        const q = (equipment?.gridCode || equipment?.address || equipment?.name || '').trim();
        if (q) params.set('q', q);
        if (equipment?.geo && Number.isFinite(equipment.geo.lat) && Number.isFinite(equipment.geo.lng)) {
            params.set('lat', Number(equipment.geo.lat).toFixed(6));
            params.set('lng', Number(equipment.geo.lng).toFixed(6));
            params.set('z', '19');
        }
        const label = [feeder?.feederId, equipment?.switchCode || equipment?.name].filter(Boolean).join(' ');
        if (label && label !== q) params.set('label', label);
        const qs = params.toString();
        return qs ? `${base}?${qs}` : base;
    }

    function basenameOf(pathStr) {
        const s = String(pathStr || '').replace(/\\/g, '/').trim();
        if (!s) return '';
        const noQuery = s.split(/[?#]/)[0];
        const idx = noQuery.lastIndexOf('/');
        return idx === -1 ? noQuery : noQuery.slice(idx + 1);
    }

    /**
     * 依載入的 JSON URL/相對路徑解析同目錄下的 diagram 圖檔候選 URL 清單。
     * - 避免出現 private/private/... 重複前綴
     * - 若 fileRef 含不同子目錄前綴，也會補充同目錄 basename 作為備援候選
     */
    function resolveDiagramAssetUrls(ref, sourceJsonUrl) {
        const rawRef = String(ref || '').trim();
        if (!rawRef) return [];
        if (/^(?:https?:|blob:|data:)/i.test(rawRef) || rawRef.startsWith('/')) {
            return [rawRef];
        }
        const cleanRef = rawRef.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!sourceJsonUrl) return [cleanRef];

        const src = String(sourceJsonUrl || '').replace(/\\/g, '/').trim();
        const isFullUrl = /^https?:\/\//i.test(src);
        const candidates = [];
        const add = (u) => { if (u && !candidates.includes(u)) candidates.push(u); };

        if (isFullUrl) {
            try {
                const resolvedPrimary = new URL(cleanRef, src).href;
                add(resolvedPrimary);
                const base = basenameOf(cleanRef);
                if (cleanRef.includes('/') && base) {
                    add(new URL(base, src).href);
                }
            } catch (e) {
                add(cleanRef);
            }
            return candidates;
        }

        const cleanSrc = src.replace(/^\.\//, '').split(/[?#]/)[0];
        const lastSlash = cleanSrc.lastIndexOf('/');
        const sourceDir = lastSlash >= 0 ? cleanSrc.slice(0, lastSlash + 1) : '';
        if (sourceDir && cleanRef.startsWith(sourceDir)) {
            add(cleanRef);
        } else {
            add(`${sourceDir}${cleanRef}`);
        }
        const base = basenameOf(cleanRef);
        if (cleanRef.includes('/') && base) {
            add(`${sourceDir}${base}`);
        }
        return candidates;
    }

    return {
        FEEDER_ACCESS_CONFIG,
        TPC_POLE_SITE_URL,
        TPC_POLE_BRANCH_STORAGE_KEY,
        TPC_POLE_DEFAULT_BRANCH,
        setSessionToken,
        getSessionToken,
        clearSessionToken,
        fetchPrivateResource,
        parseImportedFiles,
        basenameOf,
        resolveDiagramAssetUrls,
        getStoredTpcBranch,
        buildTpcToMapUrl,
        buildNoPowerMapUrl
    };
}));
