/* private-loader.js - 私人圖資與 GeoJSON 載入抽象層（純記憶體權杖、同目錄相對路徑解析） (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.OverlayPrivateLoader = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const OVERLAY_ACCESS_CONFIG = {
        mode: 'private-only',
        publicManifestUrl: null,
        persistTokens: false // 安全原則：權杖絕不寫入 localStorage / sessionStorage
    };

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

    function basenameOf(pathStr) {
        const s = String(pathStr || '').replace(/\\/g, '/').trim();
        if (!s) return '';
        const noQ = s.split(/[?#]/)[0];
        const idx = noQ.lastIndexOf('/');
        return idx === -1 ? noQ : noQ.slice(idx + 1);
    }

    function resolveRelativeAssetUrl(ref, sourceJsonUrl) {
        const raw = String(ref || '').trim();
        if (!raw) return null;
        if (/^(?:https?:|blob:|data:)/i.test(raw) || raw.startsWith('/')) return raw;
        const cleanRef = raw.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!sourceJsonUrl) return cleanRef;
        const src = String(sourceJsonUrl || '').replace(/\\/g, '/').trim();
        if (/^https?:\/\//i.test(src)) {
            try { return new URL(cleanRef, src).href; } catch (e) { return cleanRef; }
        }
        const cleanSrc = src.replace(/^\.\//, '').split(/[?#]/)[0];
        const lastSlash = cleanSrc.lastIndexOf('/');
        const dir = lastSlash >= 0 ? cleanSrc.slice(0, lastSlash + 1) : '';
        if (dir && cleanRef.startsWith(dir)) return cleanRef;
        return `${dir}${cleanRef}`;
    }

    function isSafePrivateQueryPath(rel) {
        const s = String(rel || '').trim();
        if (!s || s.includes('..') || /[\\:?#]/.test(s)) return false;
        return /^(?:private|local-maps|local-feeders)\/[^\\:?#]+\.(?:json|geojson)$/i.test(s);
    }

    async function fetchPrivateResource(url, opts) {
        const options = opts || {};
        const target = String(url || '').trim();
        if (!target) return { ok: false, status: 0, error: '請提供有效的 URL' };
        const headers = new Headers(options.headers || {});
        const token = options.token || getSessionToken(options.scope);
        const authType = options.authType || (token ? 'bearer' : 'none');

        if (token) {
            if (authType === 'bearer') headers.set('Authorization', `Bearer ${token}`);
            else if (authType === 'header') headers.set(options.headerName || 'X-Overlay-Token', token);
        }

        const fetchFn = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
        if (!fetchFn) return { ok: false, status: 0, error: '目前環境不支援 fetch' };

        try {
            const resp = await fetchFn(target, { method: 'GET', headers, credentials: 'omit' });
            if (!resp.ok) {
                return {
                    ok: false,
                    status: resp.status,
                    error: resp.status === 401 || resp.status === 403
                        ? `權限不足或權杖無效 (HTTP ${resp.status})`
                        : `讀取資源失敗 (HTTP ${resp.status})`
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

    return {
        OVERLAY_ACCESS_CONFIG,
        setSessionToken,
        getSessionToken,
        clearSessionToken,
        basenameOf,
        resolveRelativeAssetUrl,
        isSafePrivateQueryPath,
        fetchPrivateResource
    };
}));
