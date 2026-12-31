/* bookmarklet-builder.js - 內網圖資系統書籤工具產生器與任務清單 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.OverlayBookmarklet = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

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
            '步驟 1：在地圖上使用「🔲 圈選」拖曳矩形框出圖號格，並勾選要下載的主題圖層。',
            '步驟 2：將「🔖 台電圖資批次下載」按鈕拖曳到瀏覽器書籤列，或點「📋 複製書籤碼」手動新增書籤。',
            '步驟 3：切換至公司內網圖資查詢頁面並登入後點擊該書籤，視窗會自動浮現待下載清單：',
            '   • 模式 A（URL 樣板批次下載）：填入內網匯出 PDF 網址樣板（支援 {sheet}、{theme}、{themeId}），可選填私人區上傳端點，按下開始後逐張下載並命名為「圖號_主題.pdf」。',
            '   • 模式 B（表單半自動輔助）：一鍵複製下一張圖號與建議檔名，也可填入頁面輸入框與下載鈕 CSS Selector 自動代填。',
            '步驟 4：將下載好的 PDF 整批拖放至疊圖地圖上（或點「📂 匯入歸檔資料夾」），系統會自動辨識圖號與主題並對位疊加。'
        ];
    }

    const DEFAULT_MAX_SHEETS_PER_BATCH = 10;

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
            delayMs: Math.max(200, Number(cfg.delayMs) || 800)
        };

        const fnBody = `(function(){` +
            `var C=${JSON.stringify(payload)};` +
            `var old=document.getElementById('nopower-bm-panel');if(old)old.remove();` +
            `var d=document.createElement('div');d.id='nopower-bm-panel';` +
            `d.style.cssText='position:fixed;top:14px;right:14px;z-index:2147483647;width:320px;max-height:85vh;overflow:auto;background:#111827;color:#f9fafb;border:1px solid #374151;border-radius:12px;padding:12px;font:12px/1.45 sans-serif;box-shadow:0 12px 32px rgba(0,0,0,.45)';` +
            `var h='<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><b>NoPower 圖資下載助手 ('+C.jobs.length+')</b><button id="npbm-x" style="background:#374151;color:#fff;border:0;border-radius:6px;padding:2px 8px;cursor:pointer">✕</button></div>';` +
            `h+='<div style="margin-bottom:6px"><label style="display:block;color:#9ca3af;margin-bottom:2px">模式 A：匯出 URL 樣板 ({sheet} / {theme} / {themeId})</label><input id="npbm-url" placeholder="https://intranet/pdf?sheet={sheet}&layer={theme}" style="width:100%;box-sizing:border-box;padding:4px 6px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff"></div>';` +
            `h+='<div style="margin-bottom:6px"><label style="display:block;color:#9ca3af;margin-bottom:2px">選填：私人歸檔 POST 端點 & 權杖</label><input id="npbm-up" placeholder="https://private.local/upload" style="width:100%;box-sizing:border-box;padding:4px 6px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;margin-bottom:4px"><input id="npbm-tk" type="password" placeholder="Bearer 權杖 (選填)" style="width:100%;box-sizing:border-box;padding:4px 6px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff"></div>';` +
            `h+='<div style="display:flex;gap:6px;margin-bottom:8px"><button id="npbm-go" style="flex:1;background:#a6e61e;color:#0a0f08;font-weight:700;border:0;border-radius:8px;padding:6px;cursor:pointer">開始批次下載</button><button id="npbm-stop" style="background:#dc2626;color:#fff;border:0;border-radius:8px;padding:6px 10px;cursor:pointer">停止</button></div>';` +
            `h+='<div id="npbm-st" style="color:#d1d5db;margin-bottom:6px">就緒</div>';` +
            `h+='<details style="margin-bottom:8px"><summary style="cursor:pointer;color:#93c5fd">模式 B：頁面表單輔助 (Selector)</summary><input id="npbm-sel-in" placeholder="圖號輸入框 Selector" style="width:100%;box-sizing:border-box;padding:3px 6px;margin:4px 0;background:#1f2937;color:#fff;border:1px solid #4b5563;border-radius:6px"><input id="npbm-sel-btn" placeholder="下載按鈕 Selector" style="width:100%;box-sizing:border-box;padding:3px 6px;margin-bottom:4px;background:#1f2937;color:#fff;border:1px solid #4b5563;border-radius:6px"><button id="npbm-next" style="width:100%;background:#2563eb;color:#fff;border:0;border-radius:6px;padding:5px;cursor:pointer">代填下一張並複製檔名</button></details>';` +
            `h+='<div id="npbm-list" style="max-height:190px;overflow:auto;border-top:1px solid #374151;padding-top:6px"></div>';` +
            `d.innerHTML=h;document.body.appendChild(d);` +
            `document.getElementById('npbm-url').value=C.urlTpl||'';` +
            `document.getElementById('npbm-up').value=C.uploadUrl||'';` +
            `var list=document.getElementById('npbm-list'),st=document.getElementById('npbm-st'),stop=false,idx=0;` +
            `var rows=C.jobs.map(function(j,i){` +
            `var r=document.createElement('div');r.style.cssText='display:flex;justify-content:space-between;align-items:center;padding:3px 0;border-bottom:1px solid #1f2937;gap:4px';` +
            `var lb=document.createElement('span');lb.textContent=(i+1)+'. '+j.s+' / '+j.n;` +
            `var cp=document.createElement('button');cp.textContent='複製';cp.style.cssText='background:#374151;color:#fff;border:0;border-radius:5px;padding:1px 6px;cursor:pointer';` +
            `cp.onclick=function(){navigator.clipboard&&navigator.clipboard.writeText(j.s);st.textContent='已複製 '+j.s+'（建議檔名：'+j.f+'）';};` +
            `var b=document.createElement('span');b.textContent='待辦';b.style.color='#9ca3af';` +
            `r.append(lb,cp,b);list.appendChild(r);return b;});` +
            `document.getElementById('npbm-x').onclick=function(){stop=true;d.remove();};` +
            `document.getElementById('npbm-stop').onclick=function(){stop=true;st.textContent='已停止';};` +
            `document.getElementById('npbm-next').onclick=function(){` +
            `if(idx>=C.jobs.length){st.textContent='全部完成';return;}` +
            `var j=C.jobs[idx],si=document.getElementById('npbm-sel-in').value.trim(),sb=document.getElementById('npbm-sel-btn').value.trim();` +
            `if(si){var el=document.querySelector(si);if(el){el.value=j.s;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));}}` +
            `if(navigator.clipboard)navigator.clipboard.writeText(j.f);` +
            `if(sb){var bt=document.querySelector(sb);if(bt)bt.click();}` +
            `rows[idx].textContent='已處理';rows[idx].style.color='#4ade80';` +
            `st.textContent='已處理 '+j.s+' / '+j.n+'（已複製檔名 '+j.f+'）';idx++;};` +
            `document.getElementById('npbm-go').onclick=async function(){` +
            `var uSet={};C.jobs.forEach(function(j){uSet[j.s]=1;});var uCnt=Object.keys(uSet).length;` +
            `if(uCnt>C.maxSheets){st.textContent='已超過單次圖號上限（'+uCnt+' / '+C.maxSheets+'），已阻止下載';return;}` +
            `var tpl=document.getElementById('npbm-url').value.trim();` +
            `var up=document.getElementById('npbm-up').value.trim();` +
            `var tk=document.getElementById('npbm-tk').value.trim();` +
            `if(!tpl){st.textContent='請填入 URL 樣板，或改用下方模式 B';return;}` +
            `stop=false;` +
            `for(var i=0;i<C.jobs.length;i++){` +
            `if(stop)break;var j=C.jobs[i];` +
            `var u=tpl.replace(/\\{sheet\\}/g,encodeURIComponent(j.s)).replace(/\\{theme\\}/g,encodeURIComponent(j.n)).replace(/\\{themeId\\}/g,encodeURIComponent(j.t));` +
            `rows[i].textContent='下載中';rows[i].style.color='#fbbf24';st.textContent='('+(i+1)+'/'+C.jobs.length+') '+j.a;` +
            `try{var res=await fetch(u,{credentials:'include'});if(!res.ok)throw new Error('HTTP '+res.status);var blob=await res.blob();` +
            `var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=j.f;document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(a.href);},3000);` +
            `if(up){var fd=new FormData();fd.append('file',blob,j.f);fd.append('sheetCode',j.s);fd.append('themeId',j.t);fd.append('archivePath',j.a);` +
            `var hdr=tk?{Authorization:'Bearer '+tk}:{};var ur=await fetch(up,{method:'POST',headers:hdr,body:fd});if(!ur.ok)throw new Error('上傳 HTTP '+ur.status);}` +
            `rows[i].textContent='完成';rows[i].style.color='#4ade80';` +
            `}catch(err){rows[i].textContent='失敗';rows[i].style.color='#f87171';st.textContent='失敗：'+err.message;}` +
            `await new Promise(function(r){setTimeout(r,C.delayMs);});}` +
            `if(!stop)st.textContent='批次執行完畢（'+C.jobs.length+' 份）';};` +
            `})();`;

        return 'javascript:' + fnBody;
    }

    return {
        DEFAULT_MAX_SHEETS_PER_BATCH,
        normalizeSheetLimit,
        evaluateBatchSheetLimit,
        buildDownloadManifest,
        buildBookmarkletCode,
        getUsageGuideLines
    };
}));
