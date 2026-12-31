/* bookmarklet-builder.js - 內網圖資系統書籤工具產生器（單一 ZIP 打包 + 進度/失敗重試 + ZIP 匯入解壓） (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.OverlayBookmarklet = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const DEFAULT_MAX_SHEETS_PER_BATCH = 10;

    // 預計算 IEEE 802.3 CRC-32 查表（0xEDB88320）
    const CRC32_TABLE = (() => {
        const t = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) {
                c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            }
            t[i] = c >>> 0;
        }
        return t;
    })();

    function crc32(inputBytes) {
        const b = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes || 0);
        let c = 0xFFFFFFFF;
        for (let i = 0; i < b.length; i++) {
            c = CRC32_TABLE[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
        }
        return (c ^ 0xFFFFFFFF) >>> 0;
    }

    function encodeUtf8(str) {
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(String(str || ''));
        }
        return new Uint8Array(Buffer.from(String(str || ''), 'utf8'));
    }

    function decodeUtf8(bytes) {
        if (typeof TextDecoder !== 'undefined') {
            return new TextDecoder('utf-8').decode(bytes);
        }
        return Buffer.from(bytes).toString('utf8');
    }

    /**
     * 零相依標準 PKZIP STORE 打包器（UTF-8 檔名旗標 0x0800 + CRC-32），
     * 確保內網無外網/無法載入 JSZip 時仍可單次打包下載。
     * @param {Array<{path: string, bytes: Uint8Array|ArrayBuffer}>} entries
     * @returns {Uint8Array}
     */
    function buildStoreZipBytes(entries) {
        const list = Array.isArray(entries) ? entries : [];
        const localParts = [];
        const centralParts = [];
        let offset = 0;

        for (const item of list) {
            if (!item || !item.path) continue;
            const cleanPath = String(item.path).replace(/\\/g, '/').replace(/^\/+/, '');
            if (!cleanPath) continue;
            const nameBytes = encodeUtf8(cleanPath);
            const dataBytes = item.bytes instanceof Uint8Array
                ? item.bytes
                : new Uint8Array(item.bytes || 0);
            const crc = crc32(dataBytes);
            const size = dataBytes.length;

            // Local file header (30 bytes + name)
            const lh = new Uint8Array(30 + nameBytes.length);
            const lv = new DataView(lh.buffer);
            lv.setUint32(0, 0x04034B50, true);
            lv.setUint16(4, 20, true);       // version needed (2.0)
            lv.setUint16(6, 0x0800, true);   // UTF-8 filename flag
            lv.setUint16(8, 0, true);        // compression method: 0 (STORE)
            lv.setUint16(10, 0x0000, true);  // mod time
            lv.setUint16(12, 0x5421, true);  // mod date (2022-01-01)
            lv.setUint32(14, crc, true);
            lv.setUint32(18, size, true);    // compressed size
            lv.setUint32(22, size, true);    // uncompressed size
            lv.setUint16(26, nameBytes.length, true);
            lv.setUint16(28, 0, true);       // extra len
            lh.set(nameBytes, 30);

            localParts.push(lh, dataBytes);

            // Central directory header (46 bytes + name)
            const ch = new Uint8Array(46 + nameBytes.length);
            const cv = new DataView(ch.buffer);
            cv.setUint32(0, 0x02014B50, true);
            cv.setUint16(4, 20, true);       // version made by
            cv.setUint16(6, 20, true);       // version needed
            cv.setUint16(8, 0x0800, true);   // UTF-8 filename flag
            cv.setUint16(10, 0, true);       // compression method: 0 (STORE)
            cv.setUint16(12, 0x0000, true);
            cv.setUint16(14, 0x5421, true);
            cv.setUint32(16, crc, true);
            cv.setUint32(20, size, true);
            cv.setUint32(24, size, true);
            cv.setUint16(28, nameBytes.length, true);
            cv.setUint16(30, 0, true);       // extra len
            cv.setUint16(32, 0, true);       // comment len
            cv.setUint16(34, 0, true);       // disk number start
            cv.setUint16(36, 0, true);       // internal attrs
            cv.setUint32(38, 0, true);       // external attrs
            cv.setUint32(42, offset, true);  // relative offset of local header
            ch.set(nameBytes, 46);

            centralParts.push(ch);
            offset += lh.length + dataBytes.length;
        }

        let cdSize = 0;
        for (const p of centralParts) cdSize += p.length;

        // End of central directory record (22 bytes)
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054B50, true);
        ev.setUint16(4, 0, true);
        ev.setUint16(6, 0, true);
        ev.setUint16(8, centralParts.length, true);
        ev.setUint16(10, centralParts.length, true);
        ev.setUint32(12, cdSize, true);
        ev.setUint32(16, offset, true);
        ev.setUint16(20, 0, true);

        const total = offset + cdSize + eocd.length;
        const out = new Uint8Array(total);
        let pos = 0;
        for (const p of localParts) { out.set(p, pos); pos += p.length; }
        for (const p of centralParts) { out.set(p, pos); pos += p.length; }
        out.set(eocd, pos);
        return out;
    }

    async function inflateRawBytes(compBytes) {
        if (typeof DecompressionStream === 'function') {
            const ds = new DecompressionStream('deflate-raw');
            const stream = new Blob([compBytes]).stream().pipeThrough(ds);
            const buf = await new Response(stream).arrayBuffer();
            return new Uint8Array(buf);
        }
        if (typeof require === 'function') {
            const zlib = require('zlib');
            const res = zlib.inflateRawSync(compBytes);
            return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
        }
        throw new Error('此環境不支援解壓 DEFLATE ZIP 項目');
    }

    /**
     * 解析標準 ZIP 壓縮包（支援 STORE 與 DEFLATE、UTF-8 中文檔名）
     * @param {ArrayBuffer|Uint8Array} arrayBuffer
     * @returns {Promise<Array<{path: string, bytes: Uint8Array}>>}
     */
    async function extractZipEntries(arrayBuffer) {
        const buf = arrayBuffer instanceof Uint8Array
            ? arrayBuffer
            : new Uint8Array(arrayBuffer || 0);
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const minEocd = buf.length - 22;
        if (minEocd < 0) throw new Error('無效的 ZIP 檔案（長度過短）');

        const searchStart = Math.max(0, buf.length - 65557);
        let eocdOffset = -1;
        for (let i = minEocd; i >= searchStart; i--) {
            if (view.getUint32(i, true) === 0x06054B50) {
                eocdOffset = i;
                break;
            }
        }
        if (eocdOffset === -1) throw new Error('找不到 ZIP 目錄結尾標記（EOCD）');

        const entryCount = view.getUint16(eocdOffset + 10, true);
        let cdOffset = view.getUint32(eocdOffset + 16, true);
        const results = [];

        for (let i = 0; i < entryCount; i++) {
            if (cdOffset + 46 > buf.length) throw new Error('ZIP 中央目錄損毀');
            if (view.getUint32(cdOffset, true) !== 0x02014B50) throw new Error('ZIP 中央目錄標記錯誤');

            const method = view.getUint16(cdOffset + 10, true);
            const compSize = view.getUint32(cdOffset + 20, true);
            const nameLen = view.getUint16(cdOffset + 28, true);
            const extraLen = view.getUint16(cdOffset + 30, true);
            const commentLen = view.getUint16(cdOffset + 32, true);
            const localOff = view.getUint32(cdOffset + 42, true);

            const nameBytes = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen);
            const entryPath = decodeUtf8(nameBytes).replace(/\\/g, '/');
            cdOffset += 46 + nameLen + extraLen + commentLen;

            if (!entryPath || entryPath.endsWith('/')) continue;
            if (localOff + 30 > buf.length || view.getUint32(localOff, true) !== 0x04034B50) {
                throw new Error(`ZIP 項目檔頭錯誤：${entryPath}`);
            }
            const lNameLen = view.getUint16(localOff + 26, true);
            const lExtraLen = view.getUint16(localOff + 28, true);
            const dataStart = localOff + 30 + lNameLen + lExtraLen;
            const dataEnd = dataStart + compSize;
            if (dataEnd > buf.length) throw new Error(`ZIP 項目資料截斷：${entryPath}`);

            const rawData = buf.subarray(dataStart, dataEnd);
            let finalBytes;
            if (method === 0) {
                finalBytes = rawData.slice();
            } else if (method === 8) {
                finalBytes = await inflateRawBytes(rawData);
            } else {
                throw new Error(`不支援的 ZIP 壓縮方式 (${method})：${entryPath}`);
            }
            results.push({ path: entryPath, bytes: finalBytes });
        }
        return results;
    }

    function buildDownloadManifest(sheetCodes, themeIds, catalogMod) {
        const sheets = Array.from(new Set(
            (Array.isArray(sheetCodes) ? sheetCodes : [])
                .map(s => String(s || '').trim().toUpperCase())
                .filter(Boolean)
        ));
        const themes = Array.from(new Set(
            (Array.isArray(themeIds) ? themeIds : [])
                .map(t => String(t || '').trim())
                .filter(Boolean)
        ));
        const jobs = [];
        for (const sc of sheets) {
            for (const tid of themes) {
                const tInfo = catalogMod && typeof catalogMod.getThemeById === 'function'
                    ? catalogMod.getThemeById(tid)
                    : { id: tid, name: tid };
                const archivePath = catalogMod && typeof catalogMod.canonicalArchivePath === 'function'
                    ? catalogMod.canonicalArchivePath(sc, tid)
                    : `${sc}/${tInfo.name}.pdf`;
                const flatFilename = catalogMod && typeof catalogMod.canonicalFlatFilename === 'function'
                    ? catalogMod.canonicalFlatFilename(sc, tid)
                    : `${sc}_${tInfo.name}.pdf`;
                jobs.push({
                    sheetCode: sc,
                    themeId: tid,
                    themeName: tInfo.name,
                    archivePath,
                    flatFilename
                });
            }
        }
        return {
            version: 1,
            createdAt: new Date().toISOString(),
            sheets,
            themes,
            jobs
        };
    }

    function getUsageGuideLines() {
        return [
            '步驟 1：在地圖上使用「🔲 圈選」拖曳矩形框出圖號格（注意單次圖號上限），並勾選要下載的主題圖層。',
            '步驟 2：將「🔖 台電圖資批次下載」拖曳到瀏覽器書籤列，或點「📋 複製書籤碼」手動新增書籤貼入網址欄。',
            '步驟 3：切換至公司內網圖資查詢頁面並登入後點擊該書籤，視窗會浮現下載助手：',
            '   • 模式 A（推薦：Fetch + 單一 ZIP 打包）：預設勾選「打包成單一 ZIP 一次下載」，於頁面內 fetch+Blob 取得 PDF 後優先以 JSZip（離線內網自動改用內建純 JS 打包器）打包為單一 .zip 一次下載，避免 Chrome 逐檔攔截；亦可取消勾選改用逐檔 Blob URL 下載。下載時會顯示進度條、成功／失敗計數與失敗清單（可一鍵「重試失敗項」或複製失敗清單）。',
            '   • 模式 B（頁面表單半自動輔助）：一鍵複製下一張圖號與建議檔名，或填入輸入框與下載鈕 CSS Selector 自動代填。',
            '步驟 4：若 Chrome 仍跳出「網站未使用安全連線，檔案可能已遭竄改」或因混合內容被擋，請依序設定：',
            '   ① 點擊 Chrome 網址列左側「不安全」或設定圖示 →「網站設定（Site settings）」。',
            '   ② 找到「不安全內容（Insecure content）」→ 改為「允許（Allow）」。',
            '   ③ 若改用逐檔下載，同步將「自動下載（Automatic downloads）」改為「允許（Allow）」。',
            '   ④ 重新整理內網查詢頁後再執行書籤；單一 ZIP 模式若仍出現單次提示，按一次「保留」即可取得全批圖資。',
            '步驟 5：下載完成後，直接將 .zip 壓縮包（或解壓後的資料夾／多張 PDF）拖放至疊圖地圖上即可自動辨識圖號與主題並對位。'
        ];
    }

    function normalizeSheetLimit(val) {
        const n = parseInt(val, 10);
        if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_SHEETS_PER_BATCH;
        return Math.max(1, Math.min(200, n));
    }

    function evaluateBatchSheetLimit(sheetCodes, maxSheets) {
        const unique = Array.from(new Set(
            (Array.isArray(sheetCodes) ? sheetCodes : [])
                .map(s => String(s || '').trim().toUpperCase())
                .filter(Boolean)
        ));
        const sheetCount = unique.length;
        const limit = normalizeSheetLimit(maxSheets);
        const exceeded = sheetCount > limit;
        const message = exceeded
            ? `已圈選 ${sheetCount} 個圖號，超過單次上限 ${limit} 個（主題圖層不另計）。請縮小圈選範圍、移除部分圖號，或調高上限後再執行下載。`
            : `圖號數 ${sheetCount} / ${limit}（符合單次上限）`;
        return { sheetCount, limit, exceeded, message };
    }

    /**
     * 產生可在內網圖資查詢頁執行的 javascript: 書籤工具字串（不含任何真實內網網址或憑證）。
     * 支援：fetch+Blob 單一 ZIP 打包（JSZip 優先，內網離線自動退回內建 PKZIP STORE）、
     * 逐檔 Blob 下載備選、進度條、失敗清單與僅重試失敗項、Chrome 不安全內容設定說明。
     */
    function buildBookmarkletCode(config) {
        const cfg = config || {};
        const jobs = Array.isArray(cfg.jobs)
            ? cfg.jobs
            : buildDownloadManifest(cfg.sheets, cfg.themes, cfg.catalogMod).jobs;
        const payload = {
            jobs: jobs.map(j => ({
                s: j.sheetCode,
                t: j.themeId,
                n: j.themeName,
                a: j.archivePath,
                f: j.flatFilename
            })),
            maxSheets: normalizeSheetLimit(cfg.maxSheets),
            urlTpl: String(cfg.urlTemplate || '').trim(),
            uploadUrl: String(cfg.uploadEndpoint || '').trim(),
            delayMs: Math.max(200, Number(cfg.delayMs) || 600)
        };

        const fnBody = `(function(){` +
            `var C=${JSON.stringify(payload)};` +
            `var old=document.getElementById('nopower-bm-panel');if(old)old.remove();` +
            `var d=document.createElement('div');d.id='nopower-bm-panel';` +
            `d.style.cssText='position:fixed;top:14px;right:14px;z-index:2147483647;width:356px;max-height:88vh;overflow:auto;background:#111827;color:#f9fafb;border:1px solid #374151;border-radius:12px;padding:12px;font:12px/1.45 sans-serif;box-shadow:0 12px 32px rgba(0,0,0,.45)';` +
            `var h='<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><b>NoPower 圖資下載助手 ('+C.jobs.length+')</b><button id="npbm-x" style="background:#374151;color:#fff;border:0;border-radius:6px;padding:2px 8px;cursor:pointer">✕</button></div>';` +
            `h+='<div style="margin-bottom:6px"><label style="display:block;color:#9ca3af;margin-bottom:2px">模式 A：匯出 URL 樣板 ({sheet} / {theme} / {themeId})</label><input id="npbm-url" placeholder="https://intranet/pdf?sheet={sheet}&layer={theme}" style="width:100%;box-sizing:border-box;padding:4px 6px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff"></div>';` +
            `h+='<label style="display:flex;align-items:flex-start;gap:6px;margin-bottom:6px;color:#d1d5db;cursor:pointer"><input id="npbm-zip" type="checkbox" checked style="margin-top:2px"><span><b>打包成單一 ZIP 一次下載</b>（推薦，避免 Chrome 逐檔攔截；取消則逐檔 Blob 下載）</span></label>';` +
            `h+='<div style="margin-bottom:6px"><label style="display:block;color:#9ca3af;margin-bottom:2px">選填：私人歸檔 POST 端點 & 權杖</label><input id="npbm-up" placeholder="https://private.local/upload" style="width:100%;box-sizing:border-box;padding:4px 6px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;margin-bottom:4px"><input id="npbm-tk" type="password" placeholder="Bearer 權杖 (選填)" style="width:100%;box-sizing:border-box;padding:4px 6px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff"></div>';` +
            `h+='<div style="display:flex;gap:6px;margin-bottom:6px"><button id="npbm-go" style="flex:1;background:#a6e61e;color:#0a0f08;font-weight:700;border:0;border-radius:8px;padding:6px;cursor:pointer">開始批次下載</button><button id="npbm-retry" style="display:none;background:#d97706;color:#fff;font-weight:700;border:0;border-radius:8px;padding:6px 8px;cursor:pointer">重試失敗項</button><button id="npbm-stop" style="background:#dc2626;color:#fff;border:0;border-radius:8px;padding:6px 10px;cursor:pointer">停止</button></div>';` +
            `h+='<div id="npbm-prog-wrap" style="background:#1f2937;border-radius:999px;height:8px;overflow:hidden;margin-bottom:4px"><div id="npbm-bar" style="height:100%;width:0%;background:#a6e61e;transition:width .2s"></div></div>';` +
            `h+='<div id="npbm-counts" style="color:#9ca3af;font-size:11px;margin-bottom:4px">進度 0 / '+C.jobs.length+' · 成功 0 · 失敗 0</div>';` +
            `h+='<div id="npbm-st" style="color:#d1d5db;margin-bottom:6px">就緒</div>';` +
            `h+='<div id="npbm-fail-box" style="display:none;background:#3b0d15;border:1px solid #be123c;border-radius:8px;padding:6px 8px;margin-bottom:6px"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px"><b style="color:#fda4af">失敗清單</b><button id="npbm-copy-fail" style="background:#881337;color:#fff;border:0;border-radius:5px;padding:2px 6px;cursor:pointer;font-size:11px">複製失敗清單</button></div><div id="npbm-fail-list" style="max-height:95px;overflow:auto;color:#fecdd3;font-size:11px"></div></div>';` +
            `h+='<details style="margin-bottom:6px;background:#1f2937;border-radius:8px;padding:5px 8px"><summary style="cursor:pointer;color:#fbbf24;font-weight:700">Chrome 攔截「不安全下載」或混合內容處理步驟</summary><ol style="margin:5px 0 2px 16px;padding:0;color:#e5e7eb;font-size:11px;line-height:1.5"><li>點擊網址列左側「不安全」或設定圖示 → <b>網站設定</b>。</li><li>將<b>「不安全內容（Insecure content）」</b>改為<b>「允許（Allow）」</b>。</li><li>若取消 ZIP 改用逐檔下載，同步將<b>「自動下載」</b>改為<b>「允許」</b>。</li><li>重新整理內網頁面後重試；單一 ZIP 若仍跳提示，按一次「保留」即可。</li></ol></details>';` +
            `h+='<details style="margin-bottom:8px"><summary style="cursor:pointer;color:#93c5fd">模式 B：頁面表單輔助 (Selector)</summary><input id="npbm-sel-in" placeholder="圖號輸入框 Selector" style="width:100%;box-sizing:border-box;padding:3px 6px;margin:4px 0;background:#1f2937;color:#fff;border:1px solid #4b5563;border-radius:6px"><input id="npbm-sel-btn" placeholder="下載按鈕 Selector" style="width:100%;box-sizing:border-box;padding:3px 6px;margin-bottom:4px;background:#1f2937;color:#fff;border:1px solid #4b5563;border-radius:6px"><button id="npbm-next" style="width:100%;background:#2563eb;color:#fff;border:0;border-radius:6px;padding:5px;cursor:pointer">代填下一張並複製檔名</button></details>';` +
            `h+='<div id="npbm-list" style="max-height:180px;overflow:auto;border-top:1px solid #374151;padding-top:6px"></div>';` +
            `d.innerHTML=h;document.body.appendChild(d);` +
            `var $=function(id){return document.getElementById(id);};` +
            `$('npbm-url').value=C.urlTpl||'';$('npbm-up').value=C.uploadUrl||'';` +
            `var list=$('npbm-list'),st=$('npbm-st'),bar=$('npbm-bar'),cnt=$('npbm-counts'),failBox=$('npbm-fail-box'),failList=$('npbm-fail-list'),retryBtn=$('npbm-retry');` +
            `var stop=false,running=false,idx=0,lastFailed=[];` +
            `var rows=C.jobs.map(function(j,i){` +
            `var r=document.createElement('div');r.style.cssText='display:flex;justify-content:space-between;align-items:center;padding:3px 0;border-bottom:1px solid #1f2937;gap:4px';` +
            `var lb=document.createElement('span');lb.textContent=(i+1)+'. '+j.s+' / '+j.n;` +
            `var cp=document.createElement('button');cp.textContent='複製';cp.style.cssText='background:#374151;color:#fff;border:0;border-radius:5px;padding:1px 6px;cursor:pointer';` +
            `cp.onclick=function(){navigator.clipboard&&navigator.clipboard.writeText(j.s);st.textContent='已複製 '+j.s+'（建議檔名：'+j.f+'）';};` +
            `var b=document.createElement('span');b.textContent='待辦';b.style.color='#9ca3af';` +
            `r.append(lb,cp,b);list.appendChild(r);return b;});` +
            `function crc32(b){var c=-1;for(var i=0;i<b.length;i++){c^=b[i];for(var k=0;k<8;k++)c=(c>>>1)^(0xEDB88320&-(c&1));}return(c^-1)>>>0;}` +
            `function makeStoreZip(es){var te=new TextEncoder(),lp=[],cp=[],off=0;for(var i=0;i<es.length;i++){var n=te.encode(es[i].p),dt=es[i].b,cr=crc32(dt),sz=dt.length;` +
            `var lh=new Uint8Array(30+n.length),lv=new DataView(lh.buffer);lv.setUint32(0,67324752,true);lv.setUint16(4,20,true);lv.setUint16(6,2048,true);lv.setUint16(12,21537,true);lv.setUint32(14,cr,true);lv.setUint32(18,sz,true);lv.setUint32(22,sz,true);lv.setUint16(26,n.length,true);lh.set(n,30);lp.push(lh,dt);` +
            `var ch=new Uint8Array(46+n.length),cv=new DataView(ch.buffer);cv.setUint32(0,33639248,true);cv.setUint16(4,20,true);cv.setUint16(6,20,true);cv.setUint16(8,2048,true);cv.setUint16(14,21537,true);cv.setUint32(16,cr,true);cv.setUint32(20,sz,true);cv.setUint32(24,sz,true);cv.setUint16(28,n.length,true);cv.setUint32(42,off,true);ch.set(n,46);cp.push(ch);off+=lh.length+sz;}` +
            `var cdSz=0;cp.forEach(function(p){cdSz+=p.length;});var eo=new Uint8Array(22),ev=new DataView(eo.buffer);ev.setUint32(0,101010256,true);ev.setUint16(8,cp.length,true);ev.setUint16(10,cp.length,true);ev.setUint32(12,cdSz,true);ev.setUint32(16,off,true);` +
            `var o=new Uint8Array(off+cdSz+22),pos=0;lp.forEach(function(p){o.set(p,pos);pos+=p.length;});cp.forEach(function(p){o.set(p,pos);pos+=p.length;});o.set(eo,pos);return o;}` +
            `function loadJSZip(){if(window.JSZip)return Promise.resolve(window.JSZip);return new Promise(function(res){var done=false,tm=setTimeout(function(){if(!done){done=true;res(null);}},2500);var sc=document.createElement('script');sc.src='https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';sc.onload=function(){clearTimeout(tm);if(!done){done=true;res(window.JSZip||null);}};sc.onerror=function(){clearTimeout(tm);if(!done){done=true;res(null);}};document.head.appendChild(sc);});}` +
            `function triggerBlob(blob,name){var u=URL.createObjectURL(blob),a=document.createElement('a');a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(u);},5000);}` +
            `function updateFailUi(fails){lastFailed=fails.map(function(x){return x.i;});if(!fails.length){failBox.style.display='none';retryBtn.style.display='none';failList.innerHTML='';return;}failBox.style.display='block';retryBtn.style.display='inline-block';failList.innerHTML='';fails.forEach(function(f){var item=document.createElement('div');item.style.padding='1px 0';item.textContent='• '+f.label+' — '+f.reason;failList.appendChild(item);});}` +
            `$('npbm-copy-fail').onclick=function(){var txt=Array.prototype.map.call(failList.children,function(el){return el.textContent;}).join('\\n');if(navigator.clipboard)navigator.clipboard.writeText(txt);st.textContent='已複製失敗清單（'+lastFailed.length+' 項）';};` +
            `$('npbm-x').onclick=function(){stop=true;d.remove();};` +
            `$('npbm-stop').onclick=function(){stop=true;st.textContent='已請求停止…';};` +
            `$('npbm-next').onclick=function(){` +
            `if(idx>=C.jobs.length){st.textContent='全部完成';return;}` +
            `var j=C.jobs[idx],si=$('npbm-sel-in').value.trim(),sb=$('npbm-sel-btn').value.trim();` +
            `if(si){var el=document.querySelector(si);if(el){el.value=j.s;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));}}` +
            `if(navigator.clipboard)navigator.clipboard.writeText(j.f);` +
            `if(sb){var bt=document.querySelector(sb);if(bt)bt.click();}` +
            `rows[idx].textContent='已處理';rows[idx].style.color='#4ade80';` +
            `st.textContent='已處理 '+j.s+' / '+j.n+'（已複製檔名 '+j.f+'）';idx++;};` +
            `async function runBatch(indices){` +
            `if(running)return;` +
            `var uSet={};C.jobs.forEach(function(j){uSet[j.s]=1;});var uCnt=Object.keys(uSet).length;` +
            `if(uCnt>C.maxSheets){st.textContent='已超過單次圖號上限（'+uCnt+' / '+C.maxSheets+'），已阻止下載';return;}` +
            `var tpl=$('npbm-url').value.trim(),up=$('npbm-up').value.trim(),tk=$('npbm-tk').value.trim(),useZip=$('npbm-zip').checked;` +
            `if(!tpl){st.textContent='請填入 URL 樣板，或改用下方模式 B';return;}` +
            `running=true;stop=false;var total=indices.length,done=0,ok=0,fails=[],packed=[];` +
            `bar.style.width='0%';bar.style.background='#a6e61e';cnt.textContent='進度 0 / '+total+' · 成功 0 · 失敗 0';updateFailUi([]);` +
            `for(var k=0;k<total;k++){` +
            `if(stop)break;var i=indices[k],j=C.jobs[i];` +
            `var u=tpl.replace(/\\{sheet\\}/g,encodeURIComponent(j.s)).replace(/\\{theme\\}/g,encodeURIComponent(j.n)).replace(/\\{themeId\\}/g,encodeURIComponent(j.t));` +
            `rows[i].textContent='抓取中';rows[i].style.color='#fbbf24';rows[i].title='';st.textContent='('+done+'/'+total+') 取得 '+j.a;` +
            `try{var res=await fetch(u,{credentials:'include'});if(!res.ok)throw new Error('HTTP '+res.status);var blob=await res.blob();` +
            `if(up){var fd=new FormData();fd.append('file',blob,j.f);fd.append('sheetCode',j.s);fd.append('themeId',j.t);fd.append('archivePath',j.a);var hdr=tk?{Authorization:'Bearer '+tk}:{};var ur=await fetch(up,{method:'POST',headers:hdr,body:fd});if(!ur.ok)throw new Error('上傳 HTTP '+ur.status);}` +
            `if(useZip){packed.push({p:j.a,b:new Uint8Array(await blob.arrayBuffer())});rows[i].textContent='已收錄';}else{triggerBlob(blob,j.f);rows[i].textContent='已下載';}` +
            `rows[i].style.color='#4ade80';ok++;` +
            `}catch(err){var msg=err&&err.message?err.message:String(err);if(/failed to fetch|networkerror/i.test(msg))msg+='（可能受 CORS 或混合內容阻擋，請允許 Chrome 不安全內容）';rows[i].textContent='失敗';rows[i].style.color='#f87171';rows[i].title=msg;fails.push({i:i,label:j.s+' / '+j.n,reason:msg});}` +
            `done++;bar.style.width=Math.round((done/total)*100)+'%';cnt.textContent='進度 '+done+' / '+total+' · 成功 '+ok+' · 失敗 '+fails.length;` +
            `if(k<total-1&&!stop)await new Promise(function(r){setTimeout(r,C.delayMs);});}` +
            `var zipNote='';if(useZip&&packed.length>0){st.textContent='正在打包 '+packed.length+' 份 PDF 為單一 ZIP…';` +
            `var JZ=await loadJSZip(),zipName='NoPower_圖資批次_'+packed.length+'份.zip';` +
            `if(JZ){var z=new JZ();packed.forEach(function(it){z.file(it.p,it.b);});var zb=await z.generateAsync({type:'blob',compression:'STORE'});triggerBlob(zb,zipName);zipNote='（JSZip 打包：'+zipName+'）';}` +
            `else{var raw=makeStoreZip(packed);triggerBlob(new Blob([raw],{type:'application/zip'}),zipName);zipNote='（內建打包：'+zipName+'）';}}` +
            `if(fails.length)bar.style.background='#f59e0b';updateFailUi(fails);` +
            `st.textContent=(stop?'已停止':'執行完畢')+'：成功 '+ok+' / 失敗 '+fails.length+zipNote;running=false;}` +
            `$('npbm-go').onclick=function(){runBatch(C.jobs.map(function(_,i){return i;}));};` +
            `retryBtn.onclick=function(){if(lastFailed.length)runBatch(lastFailed.slice());};` +
            `})();`;

        return 'javascript:' + fnBody;
    }

    return {
        DEFAULT_MAX_SHEETS_PER_BATCH,
        crc32,
        buildStoreZipBytes,
        extractZipEntries,
        normalizeSheetLimit,
        evaluateBatchSheetLimit,
        buildDownloadManifest,
        buildBookmarkletCode,
        getUsageGuideLines
    };
}));
