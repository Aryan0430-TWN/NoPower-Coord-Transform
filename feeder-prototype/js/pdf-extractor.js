/* pdf-extractor.js - Visio 向量版 PDF 文字與向量路徑抽取器 + 自動熱區分群 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FeederPdfExtractor = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const GRID_RE = /\b[A-Z]\d{4}[A-H][A-E]\d{2}(?:\d{2})?\b/;
    const SWITCH_RE = /\b(?:S|J|F|L|CB|DS|SW|LBS|ABSW|OLCB|NFB)\d{1,3}[A-Z]?\b/i;
    const FEEDER_RE = /\b([A-Z]{2,3}\d{2,3}[A-Z]?)\b/;
    const CAP_RE = /(\d+(?:\.\d+)?)\s*(KW|KVA|MW)/i;
    const SPEC_RE = /\b(PF\d+[A-Z]?|XLPE\s*\d+|OC\s*\d+|CV\s*\d+)\b/i;
    const ADDR_RE = /(?:[\u4e00-\u9fff]{2,3}[縣市])?[\u4e00-\u9fff]{2,3}[區鄉鎮市][\u4e00-\u9fff\d]+[路街道巷弄][^\s]{0,16}(?:號|\d+)/;
    const UG_CUE_RE = /(地下|UG|XLPE|手孔|人孔|管路|電纜|DUCT|CABLE|MH|HH)/i;

    function mulMat(m1, m2) {
        // Affine [a, b, c, d, e, f]
        return [
            m1[0] * m2[0] + m1[2] * m2[1],
            m1[1] * m2[0] + m1[3] * m2[1],
            m1[0] * m2[2] + m1[2] * m2[3],
            m1[1] * m2[2] + m1[3] * m2[3],
            m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
            m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
        ];
    }

    function applyMat(m, x, y) {
        return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    }

    function decodePdfHexString(hex) {
        const clean = String(hex || '').replace(/\s+/g, '');
        if (!clean) return '';
        const padded = clean.length % 2 === 1 ? clean + '0' : clean;
        const bytes = [];
        for (let i = 0; i < padded.length; i += 2) {
            bytes.push(parseInt(padded.substring(i, i + 2), 16));
        }
        // UTF-16BE BOM (FE FF)
        if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
            let out = '';
            for (let i = 2; i + 1 < bytes.length; i += 2) {
                out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
            }
            return out;
        }
        return bytes.map(b => String.fromCharCode(b)).join('');
    }

    function decodePdfLiteralString(raw) {
        let out = '';
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (ch === '\\' && i + 1 < raw.length) {
                const next = raw[++i];
                if (next === 'n') out += '\n';
                else if (next === 'r') out += '\r';
                else if (next === 't') out += '\t';
                else if (next === 'b') out += '\b';
                else if (next === 'f') out += '\f';
                else if (/[0-7]/.test(next)) {
                    let oct = next;
                    if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
                    if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
                    out += String.fromCharCode(parseInt(oct, 8));
                } else {
                    out += next;
                }
            } else {
                out += ch;
            }
        }
        return out;
    }

    function tokenizeContentStream(streamText) {
        const tokens = [];
        let i = 0;
        const len = streamText.length;
        while (i < len) {
            const c = streamText[i];
            if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\0') {
                i++;
                continue;
            }
            if (c === '%') {
                while (i < len && streamText[i] !== '\n' && streamText[i] !== '\r') i++;
                continue;
            }
            if (c === '(') {
                let depth = 1;
                let str = '';
                i++;
                while (i < len && depth > 0) {
                    const ch = streamText[i++];
                    if (ch === '\\' && i < len) {
                        str += ch + streamText[i++];
                    } else if (ch === '(') {
                        depth++;
                        str += ch;
                    } else if (ch === ')') {
                        depth--;
                        if (depth > 0) str += ch;
                    } else {
                        str += ch;
                    }
                }
                tokens.push({ type: 'str', value: decodePdfLiteralString(str) });
                continue;
            }
            if (c === '<') {
                if (streamText[i + 1] === '<') {
                    tokens.push({ type: 'op', value: '<<' });
                    i += 2;
                    continue;
                }
                let hex = '';
                i++;
                while (i < len && streamText[i] !== '>') hex += streamText[i++];
                i++; // skip '>'
                tokens.push({ type: 'str', value: decodePdfHexString(hex) });
                continue;
            }
            if (c === '>' && streamText[i + 1] === '>') {
                tokens.push({ type: 'op', value: '>>' });
                i += 2;
                continue;
            }
            if (c === '[') {
                tokens.push({ type: 'arr_start', value: '[' });
                i++;
                continue;
            }
            if (c === ']') {
                tokens.push({ type: 'arr_end', value: ']' });
                i++;
                continue;
            }
            if (c === '/') {
                let name = '';
                i++;
                while (i < len && !/[\s()<>\[\]{}/%]/.test(streamText[i])) name += streamText[i++];
                tokens.push({ type: 'name', value: name });
                continue;
            }
            let word = '';
            while (i < len && !/[\s()<>\[\]{}/%]/.test(streamText[i])) word += streamText[i++];
            if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
                tokens.push({ type: 'num', value: parseFloat(word) });
            } else {
                tokens.push({ type: 'op', value: word });
            }
        }
        return tokens;
    }

    function colorToHex(rgb) {
        if (!rgb || rgb.length < 3) return '#000000';
        const h = (n) => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, '0');
        return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`;
    }

    function parseContentStreamToGeometry(streamText, pageWidth, pageHeight) {
        const tokens = tokenizeContentStream(streamText);
        const textItems = [];
        const paths = [];
        const junctionDots = [];

        const stateStack = [];
        let state = {
            ctm: [1, 0, 0, 1, 0, 0],
            lineWidth: 1,
            dashArray: [],
            dashPhase: 0,
            strokeColor: [0, 0, 0],
            fillColor: [0, 0, 0]
        };

        let inText = false;
        let tm = [1, 0, 0, 1, 0, 0];
        let tlm = [1, 0, 0, 1, 0, 0];
        let fontSize = 10;

        let currentPath = [];
        let currentBbox = null;

        function expandBbox(x, y) {
            if (!currentBbox) currentBbox = { minX: x, minY: y, maxX: x, maxY: y };
            else {
                if (x < currentBbox.minX) currentBbox.minX = x;
                if (y < currentBbox.minY) currentBbox.minY = y;
                if (x > currentBbox.maxX) currentBbox.maxX = x;
                if (y > currentBbox.maxY) currentBbox.maxY = y;
            }
        }

        function toTopLeft(x, y) {
            const p = applyMat(state.ctm, x, y);
            return [p[0], pageHeight - p[1]];
        }

        function flushPath(isStroke, isFill) {
            if (currentPath.length === 0) return;
            const bw = currentBbox ? (currentBbox.maxX - currentBbox.minX) : 0;
            const bh = currentBbox ? (currentBbox.maxY - currentBbox.minY) : 0;

            if (isFill && bw > 0 && bw <= 10 && bh > 0 && bh <= 10 && Math.abs(bw - bh) <= 4) {
                junctionDots.push({
                    x: (currentBbox.minX + currentBbox.maxX) / 2,
                    y: (currentBbox.minY + currentBbox.maxY) / 2,
                    radius: Math.max(bw, bh) / 2,
                    color: colorToHex(state.fillColor)
                });
            }

            if (isStroke) {
                const segs = [];
                for (const cmd of currentPath) {
                    if (cmd.type === 'line') segs.push(cmd);
                    else if (cmd.type === 'curve') {
                        // 將貝茲曲線簡化為 4 段折線近似
                        const pts = [];
                        for (let s = 0; s <= 4; s++) {
                            const t = s / 4;
                            const mt = 1 - t;
                            const x = mt * mt * mt * cmd.x0 + 3 * mt * mt * t * cmd.cx1 + 3 * mt * t * t * cmd.cx2 + t * t * t * cmd.x3;
                            const y = mt * mt * mt * cmd.y0 + 3 * mt * mt * t * cmd.cy1 + 3 * mt * t * t * cmd.cy2 + t * t * t * cmd.y3;
                            pts.push([x, y]);
                        }
                        for (let s = 0; s < pts.length - 1; s++) {
                            segs.push({ type: 'line', x1: pts[s][0], y1: pts[s][1], x2: pts[s + 1][0], y2: pts[s + 1][1], fromCurve: true });
                        }
                    }
                }
                if (segs.length > 0) {
                    paths.push({
                        segments: segs,
                        lineWidth: state.lineWidth,
                        dashArray: [...state.dashArray],
                        isDashed: state.dashArray.length > 0,
                        strokeColor: colorToHex(state.strokeColor),
                        hasCurve: currentPath.some(p => p.type === 'curve'),
                        bbox: currentBbox ? {
                            x: currentBbox.minX,
                            y: currentBbox.minY,
                            w: bw,
                            h: bh
                        } : null
                    });
                }
            }
            currentPath = [];
            currentBbox = null;
        }

        function emitText(str) {
            const text = String(str || '').trim();
            if (!text) return;
            const full = mulMat(state.ctm, tm);
            const x = full[4];
            const y = pageHeight - full[5];
            const estW = Math.max(fontSize * 0.6, [...text].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? fontSize : fontSize * 0.56), 0));
            textItems.push({
                text,
                x: Number(x.toFixed(2)),
                y: Number((y - fontSize * 0.85).toFixed(2)),
                baselineY: Number(y.toFixed(2)),
                w: Number(estW.toFixed(2)),
                h: Number(fontSize.toFixed(2)),
                fontSize: Number(fontSize.toFixed(2))
            });
        }

        const operands = [];
        let inArray = false;
        let currentArray = [];
        let lastPt = [0, 0];
        let subpathStart = [0, 0];

        for (const tok of tokens) {
            if (tok.type === 'arr_start') {
                inArray = true;
                currentArray = [];
                continue;
            }
            if (tok.type === 'arr_end') {
                inArray = false;
                operands.push(currentArray);
                continue;
            }
            if (inArray) {
                currentArray.push(tok.value);
                continue;
            }
            if (tok.type !== 'op') {
                operands.push(tok.value);
                continue;
            }

            const op = tok.value;
            if (op === 'q') {
                stateStack.push({
                    ctm: [...state.ctm],
                    lineWidth: state.lineWidth,
                    dashArray: [...state.dashArray],
                    dashPhase: state.dashPhase,
                    strokeColor: [...state.strokeColor],
                    fillColor: [...state.fillColor]
                });
            } else if (op === 'Q') {
                if (stateStack.length > 0) state = stateStack.pop();
            } else if (op === 'cm' && operands.length >= 6) {
                const m = operands.slice(-6).map(Number);
                state.ctm = mulMat(state.ctm, m);
            } else if (op === 'w' && operands.length >= 1) {
                state.lineWidth = Number(operands[operands.length - 1]);
            } else if (op === 'd' && operands.length >= 2) {
                const arr = operands[operands.length - 2];
                const ph = Number(operands[operands.length - 1]);
                state.dashArray = Array.isArray(arr) ? arr.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
                state.dashPhase = Number.isFinite(ph) ? ph : 0;
            } else if (op === 'RG' && operands.length >= 3) {
                state.strokeColor = operands.slice(-3).map(Number);
            } else if (op === 'rg' && operands.length >= 3) {
                state.fillColor = operands.slice(-3).map(Number);
            } else if (op === 'G' && operands.length >= 1) {
                const g = Number(operands[operands.length - 1]);
                state.strokeColor = [g, g, g];
            } else if (op === 'g' && operands.length >= 1) {
                const g = Number(operands[operands.length - 1]);
                state.fillColor = [g, g, g];
            } else if (op === 'm' && operands.length >= 2) {
                const p = toTopLeft(Number(operands[operands.length - 2]), Number(operands[operands.length - 1]));
                lastPt = p;
                subpathStart = p;
                expandBbox(p[0], p[1]);
            } else if (op === 'l' && operands.length >= 2) {
                const p = toTopLeft(Number(operands[operands.length - 2]), Number(operands[operands.length - 1]));
                currentPath.push({ type: 'line', x1: lastPt[0], y1: lastPt[1], x2: p[0], y2: p[1] });
                expandBbox(lastPt[0], lastPt[1]);
                expandBbox(p[0], p[1]);
                lastPt = p;
            } else if (op === 'c' && operands.length >= 6) {
                const nums = operands.slice(-6).map(Number);
                const c1 = toTopLeft(nums[0], nums[1]);
                const c2 = toTopLeft(nums[2], nums[3]);
                const p3 = toTopLeft(nums[4], nums[5]);
                currentPath.push({
                    type: 'curve',
                    x0: lastPt[0], y0: lastPt[1],
                    cx1: c1[0], cy1: c1[1],
                    cx2: c2[0], cy2: c2[1],
                    x3: p3[0], y3: p3[1]
                });
                expandBbox(c1[0], c1[1]);
                expandBbox(c2[0], c2[1]);
                expandBbox(p3[0], p3[1]);
                lastPt = p3;
            } else if (op === 'h') {
                if (Math.hypot(lastPt[0] - subpathStart[0], lastPt[1] - subpathStart[1]) > 0.01) {
                    currentPath.push({ type: 'line', x1: lastPt[0], y1: lastPt[1], x2: subpathStart[0], y2: subpathStart[1] });
                    lastPt = subpathStart;
                }
            } else if (op === 're' && operands.length >= 4) {
                const [rx, ry, rw, rh] = operands.slice(-4).map(Number);
                const p0 = toTopLeft(rx, ry);
                const p1 = toTopLeft(rx + rw, ry);
                const p2 = toTopLeft(rx + rw, ry + rh);
                const p3 = toTopLeft(rx, ry + rh);
                currentPath.push({ type: 'line', x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1] });
                currentPath.push({ type: 'line', x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] });
                currentPath.push({ type: 'line', x1: p2[0], y1: p2[1], x2: p3[0], y2: p3[1] });
                currentPath.push({ type: 'line', x1: p3[0], y1: p3[1], x2: p0[0], y2: p0[1] });
                [p0, p1, p2, p3].forEach(pt => expandBbox(pt[0], pt[1]));
            } else if (op === 'S' || op === 's') {
                if (op === 's' && Math.hypot(lastPt[0] - subpathStart[0], lastPt[1] - subpathStart[1]) > 0.01) {
                    currentPath.push({ type: 'line', x1: lastPt[0], y1: lastPt[1], x2: subpathStart[0], y2: subpathStart[1] });
                }
                flushPath(true, false);
            } else if (op === 'f' || op === 'F' || op === 'f*') {
                flushPath(false, true);
            } else if (op === 'B' || op === 'B*' || op === 'b' || op === 'b*') {
                flushPath(true, true);
            } else if (op === 'n') {
                currentPath = [];
                currentBbox = null;
            } else if (op === 'BT') {
                inText = true;
                tm = [1, 0, 0, 1, 0, 0];
                tlm = [1, 0, 0, 1, 0, 0];
            } else if (op === 'ET') {
                inText = false;
            } else if (inText && op === 'Tf' && operands.length >= 2) {
                fontSize = Math.abs(Number(operands[operands.length - 1])) || 10;
            } else if (inText && op === 'Tm' && operands.length >= 6) {
                tm = operands.slice(-6).map(Number);
                tlm = [...tm];
            } else if (inText && (op === 'Td' || op === 'TD') && operands.length >= 2) {
                const tx = Number(operands[operands.length - 2]);
                const ty = Number(operands[operands.length - 1]);
                tlm = mulMat(tlm, [1, 0, 0, 1, tx, ty]);
                tm = [...tlm];
            } else if (inText && op === 'Tj' && operands.length >= 1) {
                emitText(operands[operands.length - 1]);
            } else if (inText && op === 'TJ' && operands.length >= 1) {
                const arr = operands[operands.length - 1];
                if (Array.isArray(arr)) {
                    const combined = arr.filter(x => typeof x === 'string').join('');
                    emitText(combined);
                }
            }

            operands.length = 0;
        }

        return {
            width: pageWidth,
            height: pageHeight,
            textItems,
            paths,
            junctionDots
        };
    }

    /**
     * 純 JS 離線 PDF 1.4 緩衝區解析（支援未壓縮與 Node zlib FlateDecode stream）
     */
    function extractFromRawPdfBuffer(buffer) {
        const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
        const latin1 = Array.from(bytes, b => String.fromCharCode(b)).join('');

        // 抓取 MediaBox
        let pageWidth = 1000;
        let pageHeight = 700;
        const mbMatch = latin1.match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/);
        if (mbMatch) {
            const x0 = parseFloat(mbMatch[1]);
            const y0 = parseFloat(mbMatch[2]);
            const x1 = parseFloat(mbMatch[3]);
            const y1 = parseFloat(mbMatch[4]);
            if (x1 > x0 && y1 > y0) {
                pageWidth = x1 - x0;
                pageHeight = y1 - y0;
            }
        }

        // 收集所有 stream ... endstream
        const streams = [];
        const streamRe = /<<([\s\S]*?)>>\s*stream\r?\n/g;
        let m;
        while ((m = streamRe.exec(latin1)) !== null) {
            const dict = m[1];
            const start = m.index + m[0].length;
            const end = latin1.indexOf('endstream', start);
            if (end === -1) continue;
            let rawSlice = bytes.subarray(start, end);
            // 去除尾端換行
            while (rawSlice.length > 0 && (rawSlice[rawSlice.length - 1] === 10 || rawSlice[rawSlice.length - 1] === 13)) {
                rawSlice = rawSlice.subarray(0, rawSlice.length - 1);
            }
            let content = null;
            if (/\/FlateDecode\b/.test(dict)) {
                try {
                    // Node 環境支援 zlib
                    if (typeof require === 'function') {
                        const zlib = require('zlib');
                        content = zlib.inflateSync(rawSlice).toString('latin1');
                    }
                } catch (e) {
                    content = null;
                }
            } else {
                content = Array.from(rawSlice, b => String.fromCharCode(b)).join('');
            }
            if (content && (/\bBT\b/.test(content) || /\s[mlcS]\b/.test(content))) {
                streams.push(content);
            }
        }

        const mergedText = [];
        const mergedPaths = [];
        const mergedDots = [];
        for (const s of streams) {
            const parsed = parseContentStreamToGeometry(s, pageWidth, pageHeight);
            mergedText.push(...parsed.textItems);
            mergedPaths.push(...parsed.paths);
            mergedDots.push(...parsed.junctionDots);
        }

        return {
            width: pageWidth,
            height: pageHeight,
            textItems: mergedText,
            paths: mergedPaths,
            junctionDots: mergedDots
        };
    }

    /**
     * 瀏覽器端 PDF.js 頁面抽取（支援文字座標與 vector operatorList）
     */
    async function extractFromPdfJsPage(page, pdfjsLib) {
        const viewport = page.getViewport({ scale: 1 });
        const pageWidth = viewport.width;
        const pageHeight = viewport.height;

        const textContent = await page.getTextContent();
        const textItems = (textContent.items || [])
            .filter(it => it && typeof it.str === 'string' && it.str.trim())
            .map(it => {
                const tx = it.transform; // [a, b, c, d, e, f]
                const fontSize = Math.hypot(tx[0], tx[1]) || it.height || 10;
                const x = tx[4];
                const baselineY = pageHeight - tx[5];
                return {
                    text: it.str.trim(),
                    x: Number(x.toFixed(2)),
                    y: Number((baselineY - fontSize * 0.85).toFixed(2)),
                    baselineY: Number(baselineY.toFixed(2)),
                    w: Number((it.width || fontSize * 0.6 * it.str.length).toFixed(2)),
                    h: Number(fontSize.toFixed(2)),
                    fontSize: Number(fontSize.toFixed(2))
                };
            });

        const paths = [];
        const junctionDots = [];
        if (pdfjsLib && pdfjsLib.OPS && typeof page.getOperatorList === 'function') {
            const OPS = pdfjsLib.OPS;
            const opList = await page.getOperatorList();
            const stack = [];
            let state = { ctm: [1, 0, 0, 1, 0, 0], lineWidth: 1, dashArray: [], strokeColor: '#000000', fillColor: '#000000' };
            let currentSegs = [];
            let bbox = null;

            const toTL = (x, y) => {
                const p = applyMat(state.ctm, x, y);
                return [p[0], pageHeight - p[1]];
            };
            const exp = (x, y) => {
                if (!bbox) bbox = { minX: x, minY: y, maxX: x, maxY: y };
                else {
                    bbox.minX = Math.min(bbox.minX, x);
                    bbox.minY = Math.min(bbox.minY, y);
                    bbox.maxX = Math.max(bbox.maxX, x);
                    bbox.maxY = Math.max(bbox.maxY, y);
                }
            };

            for (let i = 0; i < opList.fnArray.length; i++) {
                const fn = opList.fnArray[i];
                const args = opList.argsArray[i] || [];
                if (fn === OPS.save) {
                    stack.push({ ctm: [...state.ctm], lineWidth: state.lineWidth, dashArray: [...state.dashArray], strokeColor: state.strokeColor, fillColor: state.fillColor });
                } else if (fn === OPS.restore) {
                    if (stack.length) state = stack.pop();
                } else if (fn === OPS.transform && args.length >= 6) {
                    state.ctm = mulMat(state.ctm, args);
                } else if (fn === OPS.setLineWidth) {
                    state.lineWidth = Number(args[0]) || 1;
                } else if (fn === OPS.setDash) {
                    state.dashArray = Array.isArray(args[0]) ? args[0].filter(n => n > 0) : [];
                } else if (fn === OPS.setStrokeRGBColor && args.length >= 3) {
                    state.strokeColor = typeof args[0] === 'string' ? args[0] : colorToHex(args);
                } else if (fn === OPS.setFillRGBColor && args.length >= 3) {
                    state.fillColor = typeof args[0] === 'string' ? args[0] : colorToHex(args);
                } else if (fn === OPS.constructPath && Array.isArray(args[0]) && Array.isArray(args[1])) {
                    const ops = args[0];
                    const coords = args[1];
                    let ci = 0;
                    let last = [0, 0];
                    let start = [0, 0];
                    for (const sub of ops) {
                        if (sub === OPS.moveTo) {
                            last = toTL(coords[ci++], coords[ci++]);
                            start = last;
                            exp(last[0], last[1]);
                        } else if (sub === OPS.lineTo) {
                            const p = toTL(coords[ci++], coords[ci++]);
                            currentSegs.push({ type: 'line', x1: last[0], y1: last[1], x2: p[0], y2: p[1] });
                            exp(p[0], p[1]);
                            last = p;
                        } else if (sub === OPS.curveTo) {
                            const c1 = toTL(coords[ci++], coords[ci++]);
                            const c2 = toTL(coords[ci++], coords[ci++]);
                            const p3 = toTL(coords[ci++], coords[ci++]);
                            currentSegs.push({ type: 'line', x1: last[0], y1: last[1], x2: p3[0], y2: p3[1], fromCurve: true });
                            exp(c1[0], c1[1]); exp(c2[0], c2[1]); exp(p3[0], p3[1]);
                            last = p3;
                        } else if (sub === OPS.rectangle) {
                            const rx = coords[ci++], ry = coords[ci++], rw = coords[ci++], rh = coords[ci++];
                            const p0 = toTL(rx, ry), p1 = toTL(rx + rw, ry), p2 = toTL(rx + rw, ry + rh), p3 = toTL(rx, ry + rh);
                            currentSegs.push({ type: 'line', x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1] });
                            currentSegs.push({ type: 'line', x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] });
                            currentSegs.push({ type: 'line', x1: p2[0], y1: p2[1], x2: p3[0], y2: p3[1] });
                            currentSegs.push({ type: 'line', x1: p3[0], y1: p3[1], x2: p0[0], y2: p0[1] });
                            [p0, p1, p2, p3].forEach(pt => exp(pt[0], pt[1]));
                        } else if (sub === OPS.closePath) {
                            if (Math.hypot(last[0] - start[0], last[1] - start[1]) > 0.01) {
                                currentSegs.push({ type: 'line', x1: last[0], y1: last[1], x2: start[0], y2: start[1] });
                                last = start;
                            }
                        }
                    }
                } else if (fn === OPS.stroke || fn === OPS.closeStroke) {
                    if (currentSegs.length && bbox) {
                        paths.push({
                            segments: currentSegs,
                            lineWidth: state.lineWidth,
                            dashArray: [...state.dashArray],
                            isDashed: state.dashArray.length > 0,
                            strokeColor: state.strokeColor,
                            hasCurve: currentSegs.some(s => s.fromCurve),
                            bbox: { x: bbox.minX, y: bbox.minY, w: bbox.maxX - bbox.minX, h: bbox.maxY - bbox.minY }
                        });
                    }
                    currentSegs = [];
                    bbox = null;
                } else if (fn === OPS.fill || fn === OPS.eoFill) {
                    if (bbox) {
                        const bw = bbox.maxX - bbox.minX;
                        const bh = bbox.maxY - bbox.minY;
                        if (bw > 0 && bw <= 10 && bh > 0 && bh <= 10 && Math.abs(bw - bh) <= 4) {
                            junctionDots.push({
                                x: (bbox.minX + bbox.maxX) / 2,
                                y: (bbox.minY + bbox.maxY) / 2,
                                radius: Math.max(bw, bh) / 2,
                                color: state.fillColor
                            });
                        }
                    }
                    currentSegs = [];
                    bbox = null;
                } else if (fn === OPS.endPath) {
                    currentSegs = [];
                    bbox = null;
                }
            }
        }

        return { width: pageWidth, height: pageHeight, textItems, paths, junctionDots };
    }

    function classifyTextItem(raw) {
        const text = String(raw || '').trim();
        const tags = [];
        const gridMatch = text.match(GRID_RE);
        if (gridMatch) tags.push({ kind: 'gridCode', value: gridMatch[0].toUpperCase() });
        const swMatch = text.match(SWITCH_RE);
        if (swMatch && !gridMatch) tags.push({ kind: 'switchCode', value: swMatch[0].toUpperCase() });
        const capMatch = text.match(CAP_RE);
        if (capMatch) {
            const val = parseFloat(capMatch[1]);
            const unit = capMatch[2].toUpperCase();
            const kw = unit === 'MW' ? val * 1000 : val;
            tags.push({ kind: 'capacityKw', value: kw, raw: capMatch[0] });
        }
        const specMatch = text.match(SPEC_RE);
        if (specMatch) tags.push({ kind: 'spec', value: specMatch[0].toUpperCase() });
        if (text.includes('★') || text.includes('☆')) tags.push({ kind: 'starred', value: true });
        const addrMatch = text.match(ADDR_RE);
        if (addrMatch) tags.push({ kind: 'address', value: addrMatch[0] });
        const feederMatch = text.match(FEEDER_RE);
        if (feederMatch && !gridMatch && !swMatch) tags.push({ kind: 'feederCode', value: feederMatch[1].toUpperCase() });
        if (UG_CUE_RE.test(text)) tags.push({ kind: 'undergroundCue', value: text });
        return tags;
    }

    /**
     * 從 PDF 文字座標自動建立可點選設備熱區與地下線提示文字清單
     */
    function buildHotspotsFromText(textItems, pageDims, options) {
        const opts = options || {};
        const clusterDistX = opts.clusterDistX || 55;
        const clusterDistY = opts.clusterDistY || 28;

        const tagged = (textItems || []).map(it => ({
            ...it,
            tags: classifyTextItem(it.text)
        }));

        const undergroundCues = tagged
            .filter(it => it.tags.some(t => t.kind === 'undergroundCue'))
            .map(it => ({ text: it.text, x: it.x + (it.w || 0) / 2, y: it.y + (it.h || 0) / 2 }));

        // 僅保留含設備資訊價值的文字進行熱區聚類
        const anchors = tagged.filter(it => it.tags.some(t =>
            ['gridCode', 'switchCode', 'capacityKw', 'spec', 'starred', 'address', 'feederCode'].includes(t.kind)
        ));

        const clusters = [];
        for (const it of anchors) {
            const cx = it.x + (it.w || 0) / 2;
            const cy = it.y + (it.h || 0) / 2;
            let matched = null;
            for (const cl of clusters) {
                if (Math.abs(cx - cl.cx) <= clusterDistX && Math.abs(cy - cl.cy) <= clusterDistY) {
                    matched = cl;
                    break;
                }
            }
            if (matched) {
                matched.items.push(it);
                matched.minX = Math.min(matched.minX, it.x);
                matched.minY = Math.min(matched.minY, it.y);
                matched.maxX = Math.max(matched.maxX, it.x + (it.w || 0));
                matched.maxY = Math.max(matched.maxY, it.y + (it.h || 0));
                matched.cx = (matched.minX + matched.maxX) / 2;
                matched.cy = (matched.minY + matched.maxY) / 2;
            } else {
                clusters.push({
                    items: [it],
                    minX: it.x,
                    minY: it.y,
                    maxX: it.x + (it.w || 0),
                    maxY: it.y + (it.h || 0),
                    cx,
                    cy
                });
            }
        }

        const equipments = clusters.map((cl, idx) => {
            let gridCode = null, switchCode = null, address = null, capacityKw = null, spec = null, tieFeeder = null, starred = false;
            const rawTexts = [];
            for (const it of cl.items) {
                rawTexts.push(it.text);
                for (const t of it.tags) {
                    if (t.kind === 'gridCode' && !gridCode) gridCode = t.value;
                    if (t.kind === 'switchCode' && !switchCode) switchCode = t.value;
                    if (t.kind === 'address' && !address) address = t.value;
                    if (t.kind === 'capacityKw' && capacityKw === null) capacityKw = t.value;
                    if (t.kind === 'spec' && !spec) spec = t.value;
                    if (t.kind === 'starred') starred = true;
                    if (t.kind === 'feederCode' && !tieFeeder) tieFeeder = t.value;
                }
            }

            let type = 'other';
            if (switchCode) type = tieFeeder ? 'tie_switch' : 'switch';
            else if (tieFeeder && /連絡|聯絡|TIE/i.test(rawTexts.join(' '))) type = 'tie_switch';
            else if (capacityKw !== null) type = 'transformer';
            else if (gridCode) type = 'junction';
            else if (tieFeeder) type = 'feeder_label';

            const id = switchCode || gridCode || tieFeeder || `EQ_${idx + 1}`;
            const nameParts = [];
            if (switchCode) nameParts.push(switchCode);
            if (tieFeeder && tieFeeder !== switchCode) nameParts.push(`聯絡 ${tieFeeder}`);
            if (capacityKw !== null) nameParts.push(`${capacityKw}KW`);
            if (spec) nameParts.push(spec);
            if (gridCode && nameParts.length === 0) nameParts.push(`點位 ${gridCode}`);
            const name = nameParts.join(' ') || rawTexts[0] || id;

            return {
                id,
                name,
                type,
                gridCode,
                switchCode,
                address,
                capacityKw,
                spec,
                tieFeeder,
                starred,
                diagramPos: {
                    x: Number(cl.cx.toFixed(2)),
                    y: Number(cl.cy.toFixed(2)),
                    bbox: {
                        x: Number(cl.minX.toFixed(2)),
                        y: Number(cl.minY.toFixed(2)),
                        w: Number(Math.max(12, cl.maxX - cl.minX).toFixed(2)),
                        h: Number(Math.max(12, cl.maxY - cl.minY).toFixed(2))
                    }
                },
                geo: null,
                normalState: type === 'switch' ? 'closed' : (type === 'tie_switch' ? 'open' : null),
                currentState: type === 'switch' ? 'closed' : (type === 'tie_switch' ? 'open' : null),
                customerStats: { lvCustomers: null, hvCustomers: null, totalCustomers: null, dataSource: 'unavailable' },
                notes: rawTexts.join(' | ')
            };
        });

        return { equipments, undergroundCues, rawTaggedCount: tagged.length };
    }

    return {
        extractFromRawPdfBuffer,
        extractFromPdfJsPage,
        parseContentStreamToGeometry,
        classifyTextItem,
        buildHotspotsFromText
    };
}));
