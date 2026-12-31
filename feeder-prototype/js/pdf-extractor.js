/* pdf-extractor.js - Visio 向量版 PDF 文字與向量路徑抽取器 + 自動熱區分群 (UMD)
 * 支援標準 PDF 1.4（BT/Tm/TJ、UTF-16BE 中文）與真實台電 Visio PDF（/Rotate 90、
 * /Encoding /Differences 子集字型、v/y 貝茲曲線、波浪線地下高壓電纜與黃色地下標記）。
 */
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
    const ADDR_RE = /(?:[\u4e00-\u9fff]{2,3}[縣市])?[\u4e00-\u9fff]{2,3}[區鄉鎮市][\u4e00-\u9fff\d]+[路街道巷弄][^\s]{0,20}(?:號|\d+)(?:\([^)]*\)|（[^）]*）)?/;
    const UG_CUE_RE = /(地下|UG|XLPE|手孔|人孔|管路|電纜|DUCT|CABLE|MH|HH|配電室)/i;

    function mulMat(m1, m2) {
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
        if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
            let out = '';
            for (let i = 2; i + 1 < bytes.length; i += 2) {
                out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
            }
            return out;
        }
        return bytes.map(b => String.fromCharCode(b)).join('');
    }

    function decodePdfLiteralBytes(raw) {
        const bytes = [];
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (ch === '\\' && i + 1 < raw.length) {
                const next = raw[++i];
                if (next === 'n') bytes.push(10);
                else if (next === 'r') bytes.push(13);
                else if (next === 't') bytes.push(9);
                else if (next === 'b') bytes.push(8);
                else if (next === 'f') bytes.push(12);
                else if (next === '\n' || next === '\r') {
                    // line continuation
                    if (next === '\r' && raw[i + 1] === '\n') i++;
                } else if (/[0-7]/.test(next)) {
                    let oct = next;
                    if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
                    if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
                    bytes.push(parseInt(oct, 8) & 0xFF);
                } else {
                    bytes.push(next.charCodeAt(0) & 0xFF);
                }
            } else {
                bytes.push(ch.charCodeAt(0) & 0xFF);
            }
        }
        return bytes;
    }

    function mapBytesWithCmap(bytes, cmap) {
        if (!cmap || cmap.size === 0) {
            return bytes.map(b => String.fromCharCode(b)).join('');
        }
        let out = '';
        for (let i = 0; i < bytes.length; i++) {
            const code = bytes[i];
            if (cmap.has(code)) out += cmap.get(code);
            else if (code >= 32 && code < 127) out += String.fromCharCode(code);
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
                tokens.push({ type: 'bytes', value: decodePdfLiteralBytes(str) });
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
                if (i < len) i++; // skip '>'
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
            if (c === '{' || c === '}' || c === '>') {
                // Safeguard: always advance on stray delimiter chars
                tokens.push({ type: 'op', value: c });
                i++;
                continue;
            }
            let word = '';
            while (i < len && !/[\s()<>\[\]{}/%]/.test(streamText[i])) word += streamText[i++];
            if (!word) {
                i++;
                continue;
            }
            if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
                tokens.push({ type: 'num', value: parseFloat(word) });
            } else if (word === 'BI') {
                // Skip inline image binary block: BI ... ID <binary> EI
                const idIdx = streamText.indexOf('ID', i);
                if (idIdx !== -1) {
                    const eiRe = /\sEI(?:\s|$)/g;
                    eiRe.lastIndex = idIdx + 2;
                    const eiMatch = eiRe.exec(streamText);
                    if (eiMatch) {
                        i = eiMatch.index + eiMatch[0].length;
                        continue;
                    }
                }
                tokens.push({ type: 'op', value: word });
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

    function isYellowRgb(rgb) {
        return Array.isArray(rgb) && rgb.length >= 3 && rgb[0] > 0.85 && rgb[1] > 0.85 && rgb[2] < 0.25;
    }

    function parseDifferencesToCmap(diffBody) {
        const cmap = new Map();
        const toks = diffBody.match(/\d+|\/[A-Za-z0-9_.]+/g) || [];
        let cur = 0;
        for (const t of toks) {
            if (t.startsWith('/')) {
                const g = t.slice(1);
                const uni = g.match(/^uni([0-9A-Fa-f]{4})$/);
                if (uni) cmap.set(cur, String.fromCharCode(parseInt(uni[1], 16)));
                else if (g === 'space') cmap.set(cur, ' ');
                else if (g.length === 1) cmap.set(cur, g);
                cur++;
            } else {
                cur = parseInt(t, 10);
            }
        }
        return cmap;
    }

    function parsePdfObjects(latin1) {
        const objs = new Map();
        const re = /(\d+)\s+(\d+)\s+obj\b/g;
        let m;
        while ((m = re.exec(latin1)) !== null) {
            const id = parseInt(m[1], 10);
            const start = m.index + m[0].length;
            const end = latin1.indexOf('endobj', start);
            if (end === -1) continue;
            objs.set(id, { start, end, body: latin1.slice(start, end) });
        }
        return objs;
    }

    function parseFontMapsFromPage(pageBody, objs) {
        const fontMaps = {};
        let fontDictStr = null;

        const inlineMatch = pageBody.match(/\/Font\s*<<([\s\S]*?)>>/);
        const refMatch = pageBody.match(/\/Font\s+(\d+)\s+0\s+R/);
        if (refMatch) {
            const obj = objs.get(parseInt(refMatch[1], 10));
            if (obj) fontDictStr = obj.body;
        } else if (inlineMatch) {
            fontDictStr = inlineMatch[1];
        }
        if (!fontDictStr) return fontMaps;

        const entryRe = /\/([A-Za-z0-9_+-]+)\s+(\d+)\s+0\s+R/g;
        let em;
        while ((em = entryRe.exec(fontDictStr)) !== null) {
            const fontKey = em[1];
            const fObj = objs.get(parseInt(em[2], 10));
            if (!fObj) continue;
            let encStr = null;
            const encRef = fObj.body.match(/\/Encoding\s+(\d+)\s+0\s+R/);
            const encInline = fObj.body.match(/\/Encoding\s*<<([\s\S]*?)>>/);
            if (encRef) {
                const eObj = objs.get(parseInt(encRef[1], 10));
                if (eObj) encStr = eObj.body;
            } else if (encInline) {
                encStr = encInline[1];
            }
            if (encStr) {
                const dm = encStr.match(/\/Differences\s*\[([\s\S]*?)\]/);
                if (dm) {
                    fontMaps[fontKey] = parseDifferencesToCmap(dm[1]);
                }
            }
        }
        return fontMaps;
    }

    function transformPoint(ctm, x, y, mediaW, mediaH, rotate) {
        const p = applyMat(ctm, x, y);
        const r = ((rotate % 360) + 360) % 360;
        if (r === 90) {
            // Landscape rotated 90° CW: user-space y -> viewX, user-space x -> viewY
            return [p[1], p[0]];
        } else if (r === 180) {
            return [mediaW - p[0], p[1]];
        } else if (r === 270) {
            return [mediaH - p[1], mediaW - p[0]];
        }
        return [p[0], mediaH - p[1]];
    }

    function parseContentStreamToGeometry(streamText, pageWidth, pageHeight, opts) {
        const options = opts || {};
        const rotate = options.rotate || 0;
        const mediaW = options.mediaWidth || pageWidth;
        const mediaH = options.mediaHeight || pageHeight;
        const fontMaps = options.fontMaps || {};

        const tokens = tokenizeContentStream(streamText);
        const textItems = [];
        const paths = [];
        const junctionDots = [];
        const undergroundMarkers = [];
        const filledRects = [];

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
        let activeFont = null;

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
            return transformPoint(state.ctm, x, y, mediaW, mediaH, rotate);
        }

        function flushPath(isStroke, isFill) {
            if (currentPath.length === 0) return;
            const bw = currentBbox ? (currentBbox.maxX - currentBbox.minX) : 0;
            const bh = currentBbox ? (currentBbox.maxY - currentBbox.minY) : 0;

            if (isFill) {
                const cx = currentBbox ? (currentBbox.minX + currentBbox.maxX) / 2 : 0;
                const cy = currentBbox ? (currentBbox.minY + currentBbox.maxY) / 2 : 0;
                if (isYellowRgb(state.fillColor) && bw > 2 && bh > 2 && bw <= 32 && bh <= 32) {
                    undergroundMarkers.push({
                        x: Number(cx.toFixed(2)),
                        y: Number(cy.toFixed(2)),
                        w: Number(bw.toFixed(2)),
                        h: Number(bh.toFixed(2)),
                        color: colorToHex(state.fillColor),
                        bbox: { x: currentBbox.minX, y: currentBbox.minY, w: bw, h: bh }
                    });
                } else if (bw > 0 && bw <= 10 && bh > 0 && bh <= 10 && Math.abs(bw - bh) <= 4) {
                    junctionDots.push({
                        x: cx,
                        y: cy,
                        radius: Math.max(bw, bh) / 2,
                        color: colorToHex(state.fillColor)
                    });
                } else if (bw > 4 && bh > 4 && bw < pageWidth * 0.6 && bh < pageHeight * 0.6 && !(state.fillColor[0] > 0.95 && state.fillColor[1] > 0.95 && state.fillColor[2] > 0.95)) {
                    filledRects.push({
                        x: currentBbox.minX, y: currentBbox.minY, w: bw, h: bh, color: colorToHex(state.fillColor)
                    });
                }
            }

            if (isStroke) {
                const hasCurve = currentPath.some(p => p.type === 'curve');
                const pStart = currentPath[0].type === 'line'
                    ? [currentPath[0].x1, currentPath[0].y1]
                    : [currentPath[0].x0, currentPath[0].y0];
                const lastCmd = currentPath[currentPath.length - 1];
                const pEnd = lastCmd.type === 'line'
                    ? [lastCmd.x2, lastCmd.y2]
                    : [lastCmd.x3, lastCmd.y3];
                const chordLen = Math.hypot(pEnd[0] - pStart[0], pEnd[1] - pStart[1]);

                // Visio 波浪/連續半圓弧地下高壓電纜（如 7.4pt 連續貝茲弧）
                const isWavyUnderground = hasCurve && chordLen >= 2 && chordLen <= 18;
                const scaledLineWidth = state.lineWidth * Math.hypot(state.ctm[0], state.ctm[1]);

                const segs = [];
                if (isWavyUnderground) {
                    // 拓樸用弦線段連接前後圓弧，避免弧高干擾端點吸附
                    segs.push({
                        type: 'line',
                        x1: pStart[0], y1: pStart[1],
                        x2: pEnd[0], y2: pEnd[1],
                        fromCurve: true,
                        isWavy: true
                    });
                } else {
                    for (const cmd of currentPath) {
                        if (cmd.type === 'line') segs.push(cmd);
                        else if (cmd.type === 'curve') {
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
                }

                if (segs.length > 0) {
                    paths.push({
                        segments: segs,
                        rawCommands: currentPath.slice(),
                        lineWidth: Number(Math.max(0.5, scaledLineWidth).toFixed(2)),
                        dashArray: [...state.dashArray],
                        isDashed: state.dashArray.length > 0,
                        isWavyUnderground,
                        strokeColor: colorToHex(state.strokeColor),
                        hasCurve,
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

        function decodeOperandText(val) {
            if (typeof val === 'string') return val;
            if (Array.isArray(val)) {
                return mapBytesWithCmap(val, activeFont ? fontMaps[activeFont] : null);
            }
            return '';
        }

        function emitText(str) {
            // IMPORTANT: decode font CMap BEFORE trimming so control bytes mapped to glyphs are preserved
            const text = String(str || '').replace(/[\0\r\n]+/g, '').trim();
            if (!text) return;
            const full = mulMat(state.ctm, tm);
            const pt = transformPoint([1, 0, 0, 1, 0, 0], full[4], full[5], mediaW, mediaH, rotate);
            const effFontSize = Math.max(4, fontSize * Math.hypot(state.ctm[0], state.ctm[1]));
            const estW = Math.max(effFontSize * 0.5, [...text].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? effFontSize : effFontSize * 0.55), 0));
            textItems.push({
                text,
                x: Number(pt[0].toFixed(2)),
                y: Number((pt[1] - effFontSize * 0.8).toFixed(2)),
                baselineY: Number(pt[1].toFixed(2)),
                w: Number(estW.toFixed(2)),
                h: Number(effFontSize.toFixed(2)),
                fontSize: Number(effFontSize.toFixed(2))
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
                currentArray.push(tok);
                continue;
            }
            if (tok.type !== 'op') {
                operands.push(tok);
                continue;
            }

            const op = tok.value;
            const num = (idx) => {
                const o = operands[idx];
                return typeof o === 'object' && o !== null ? Number(o.value) : Number(o);
            };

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
                const base = operands.length - 6;
                const m = [num(base), num(base + 1), num(base + 2), num(base + 3), num(base + 4), num(base + 5)];
                state.ctm = mulMat(state.ctm, m);
            } else if (op === 'w' && operands.length >= 1) {
                state.lineWidth = num(operands.length - 1);
            } else if (op === 'd' && operands.length >= 2) {
                const arrTok = operands[operands.length - 2];
                const arr = Array.isArray(arrTok) ? arrTok.map(t => Number(t.value)).filter(n => Number.isFinite(n) && n > 0) : [];
                state.dashArray = arr;
                state.dashPhase = num(operands.length - 1) || 0;
            } else if (op === 'RG' && operands.length >= 3) {
                const base = operands.length - 3;
                state.strokeColor = [num(base), num(base + 1), num(base + 2)];
            } else if (op === 'rg' && operands.length >= 3) {
                const base = operands.length - 3;
                state.fillColor = [num(base), num(base + 1), num(base + 2)];
            } else if (op === 'G' && operands.length >= 1) {
                const g = num(operands.length - 1);
                state.strokeColor = [g, g, g];
            } else if (op === 'g' && operands.length >= 1) {
                const g = num(operands.length - 1);
                state.fillColor = [g, g, g];
            } else if (op === 'm' && operands.length >= 2) {
                const p = toTopLeft(num(operands.length - 2), num(operands.length - 1));
                lastPt = p;
                subpathStart = p;
                expandBbox(p[0], p[1]);
            } else if (op === 'l' && operands.length >= 2) {
                const p = toTopLeft(num(operands.length - 2), num(operands.length - 1));
                currentPath.push({ type: 'line', x1: lastPt[0], y1: lastPt[1], x2: p[0], y2: p[1] });
                expandBbox(lastPt[0], lastPt[1]);
                expandBbox(p[0], p[1]);
                lastPt = p;
            } else if (op === 'c' && operands.length >= 6) {
                const b = operands.length - 6;
                const c1 = toTopLeft(num(b), num(b + 1));
                const c2 = toTopLeft(num(b + 2), num(b + 3));
                const p3 = toTopLeft(num(b + 4), num(b + 5));
                currentPath.push({
                    type: 'curve',
                    x0: lastPt[0], y0: lastPt[1],
                    cx1: c1[0], cy1: c1[1],
                    cx2: c2[0], cy2: c2[1],
                    x3: p3[0], y3: p3[1]
                });
                expandBbox(c1[0], c1[1]); expandBbox(c2[0], c2[1]); expandBbox(p3[0], p3[1]);
                lastPt = p3;
            } else if (op === 'v' && operands.length >= 4) {
                // initial point replicated as first control point
                const b = operands.length - 4;
                const c2 = toTopLeft(num(b), num(b + 1));
                const p3 = toTopLeft(num(b + 2), num(b + 3));
                currentPath.push({
                    type: 'curve',
                    x0: lastPt[0], y0: lastPt[1],
                    cx1: lastPt[0], cy1: lastPt[1],
                    cx2: c2[0], cy2: c2[1],
                    x3: p3[0], y3: p3[1]
                });
                expandBbox(c2[0], c2[1]); expandBbox(p3[0], p3[1]);
                lastPt = p3;
            } else if (op === 'y' && operands.length >= 4) {
                // final point replicated as second control point
                const b = operands.length - 4;
                const c1 = toTopLeft(num(b), num(b + 1));
                const p3 = toTopLeft(num(b + 2), num(b + 3));
                currentPath.push({
                    type: 'curve',
                    x0: lastPt[0], y0: lastPt[1],
                    cx1: c1[0], cy1: c1[1],
                    cx2: p3[0], cy2: p3[1],
                    x3: p3[0], y3: p3[1]
                });
                expandBbox(c1[0], c1[1]); expandBbox(p3[0], p3[1]);
                lastPt = p3;
            } else if (op === 'h') {
                if (Math.hypot(lastPt[0] - subpathStart[0], lastPt[1] - subpathStart[1]) > 0.01) {
                    currentPath.push({ type: 'line', x1: lastPt[0], y1: lastPt[1], x2: subpathStart[0], y2: subpathStart[1] });
                    lastPt = subpathStart;
                }
            } else if (op === 're' && operands.length >= 4) {
                const b = operands.length - 4;
                const rx = num(b), ry = num(b + 1), rw = num(b + 2), rh = num(b + 3);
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
                const fontTok = operands[operands.length - 2];
                activeFont = (typeof fontTok === 'object' && fontTok !== null) ? fontTok.value : null;
                fontSize = Math.abs(num(operands.length - 1)) || 10;
            } else if (inText && op === 'Tm' && operands.length >= 6) {
                const b = operands.length - 6;
                tm = [num(b), num(b + 1), num(b + 2), num(b + 3), num(b + 4), num(b + 5)];
                tlm = [...tm];
            } else if (inText && (op === 'Td' || op === 'TD') && operands.length >= 2) {
                const tx = num(operands.length - 2);
                const ty = num(operands.length - 1);
                tlm = mulMat(tlm, [1, 0, 0, 1, tx, ty]);
                tm = [...tlm];
            } else if (inText && op === 'Tj' && operands.length >= 1) {
                const val = operands[operands.length - 1];
                emitText(decodeOperandText(val.value));
            } else if (inText && op === 'TJ' && operands.length >= 1) {
                const arr = operands[operands.length - 1];
                if (Array.isArray(arr)) {
                    const combined = arr
                        .filter(x => x && (x.type === 'str' || x.type === 'bytes'))
                        .map(x => decodeOperandText(x.value))
                        .join('');
                    emitText(combined);
                }
            }

            operands.length = 0;
        }

        return {
            width: pageWidth,
            height: pageHeight,
            rotate,
            textItems,
            paths,
            junctionDots,
            undergroundMarkers,
            filledRects
        };
    }

    function decompressStreamFromObj(bytes, objInfo) {
        const body = objInfo.body;
        const idx = body.indexOf('stream');
        if (idx === -1) return null;
        const dict = body.slice(0, idx);
        let nlIdx = body.indexOf('\n', idx);
        if (nlIdx === -1) return null;
        const sStart = objInfo.start + nlIdx + 1;
        const relEnd = body.lastIndexOf('endstream');
        if (relEnd === -1) return null;
        const sEnd = objInfo.start + relEnd;
        let rawSlice = bytes.subarray(sStart, sEnd);
        while (rawSlice.length > 0 && (rawSlice[rawSlice.length - 1] === 10 || rawSlice[rawSlice.length - 1] === 13)) {
            rawSlice = rawSlice.subarray(0, rawSlice.length - 1);
        }
        if (rawSlice.length === 0) return '';
        if (/\/FlateDecode\b/.test(dict)) {
            if (typeof require === 'function') {
                try {
                    const zlib = require('zlib');
                    return zlib.inflateSync(rawSlice).toString('latin1');
                } catch (e) {
                    return null;
                }
            }
            return null;
        }
        return Array.from(rawSlice, b => String.fromCharCode(b)).join('');
    }

    /**
     * 純 JS 離線 PDF 1.3/1.4 解析（只解 /Page /Contents，支援 /Rotate 與 /Encoding /Differences）
     */
    function extractFromRawPdfBuffer(buffer) {
        const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
        const latin1 = Array.from(bytes, b => String.fromCharCode(b)).join('');
        const objs = parsePdfObjects(latin1);

        // 找出第一頁 /Type /Page
        let pageObj = null;
        for (const obj of objs.values()) {
            if (/\/Type\s*\/Page\b(?!s)/.test(obj.body)) {
                pageObj = obj;
                break;
            }
        }

        // MediaBox & Rotate
        let mediaW = 1000, mediaH = 700, rotate = 0;
        const mbSource = (pageObj && pageObj.body.match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/))
            || latin1.match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/);
        if (mbSource) {
            const x0 = parseFloat(mbSource[1]), y0 = parseFloat(mbSource[2]);
            const x1 = parseFloat(mbSource[3]), y1 = parseFloat(mbSource[4]);
            if (x1 > x0 && y1 > y0) { mediaW = x1 - x0; mediaH = y1 - y0; }
        }
        const rotSource = (pageObj && pageObj.body.match(/\/Rotate\s+(\d+)/)) || latin1.match(/\/Rotate\s+(\d+)/);
        if (rotSource) rotate = parseInt(rotSource[1], 10) || 0;

        const normRot = ((rotate % 360) + 360) % 360;
        const viewW = (normRot === 90 || normRot === 270) ? mediaH : mediaW;
        const viewH = (normRot === 90 || normRot === 270) ? mediaW : mediaH;

        const fontMaps = pageObj ? parseFontMapsFromPage(pageObj.body, objs) : {};

        // 收集 /Contents streams
        const contentStreams = [];
        if (pageObj) {
            const arrMatch = pageObj.body.match(/\/Contents\s*\[([\s\S]*?)\]/);
            const singleMatch = pageObj.body.match(/\/Contents\s+(\d+)\s+0\s+R/);
            const refIds = [];
            if (arrMatch) {
                const rm = arrMatch[1].matchAll(/(\d+)\s+0\s+R/g);
                for (const r of rm) refIds.push(parseInt(r[1], 10));
            } else if (singleMatch) {
                refIds.push(parseInt(singleMatch[1], 10));
            }
            for (const rid of refIds) {
                const cObj = objs.get(rid);
                if (!cObj) continue;
                const s = decompressStreamFromObj(bytes, cObj);
                if (s && s.trim()) contentStreams.push(s);
            }
        }

        const mergedText = [];
        const mergedPaths = [];
        const mergedDots = [];
        const mergedMarkers = [];
        const mergedRects = [];

        for (const s of contentStreams) {
            const parsed = parseContentStreamToGeometry(s, viewW, viewH, {
                rotate: normRot,
                mediaWidth: mediaW,
                mediaHeight: mediaH,
                fontMaps
            });
            mergedText.push(...parsed.textItems);
            mergedPaths.push(...parsed.paths);
            mergedDots.push(...parsed.junctionDots);
            mergedMarkers.push(...parsed.undergroundMarkers);
            mergedRects.push(...parsed.filledRects);
        }

        return {
            width: viewW,
            height: viewH,
            rotate: normRot,
            textItems: mergedText,
            paths: mergedPaths,
            junctionDots: mergedDots,
            undergroundMarkers: mergedMarkers,
            filledRects: mergedRects
        };
    }

    /**
     * 將抽取出的 PDF 向量與文字直接渲染為離線 SVG 字串（不依賴 PDF.js CDN）
     */
    function renderExtractedPdfToSvg(extracted) {
        const w = extracted.width || 1191;
        const h = extracted.height || 842;
        const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        const out = [
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`,
            `<rect width="${w}" height="${h}" fill="#ffffff"/>`
        ];

        for (const fr of (extracted.filledRects || [])) {
            out.push(`<rect x="${fr.x.toFixed(1)}" y="${fr.y.toFixed(1)}" width="${fr.w.toFixed(1)}" height="${fr.h.toFixed(1)}" fill="${esc(fr.color)}" opacity="0.22"/>`);
        }

        for (const mk of (extracted.undergroundMarkers || [])) {
            const b = mk.bbox;
            out.push(`<rect x="${b.x.toFixed(1)}" y="${b.y.toFixed(1)}" width="${b.w.toFixed(1)}" height="${b.h.toFixed(1)}" fill="#facc15" stroke="#854d0e" stroke-width="0.8"/>`);
        }

        for (const p of (extracted.paths || [])) {
            const dash = p.isDashed ? ` stroke-dasharray="${p.dashArray.join(' ')}"` : '';
            const stroke = p.strokeColor || '#000000';
            const lw = Math.max(0.6, p.lineWidth || 1);
            if (p.rawCommands && p.rawCommands.length > 0) {
                const dParts = [];
                let last = null;
                for (const cmd of p.rawCommands) {
                    if (cmd.type === 'line') {
                        if (!last || Math.hypot(cmd.x1 - last[0], cmd.y1 - last[1]) > 0.2) {
                            dParts.push(`M ${cmd.x1.toFixed(1)} ${cmd.y1.toFixed(1)}`);
                        }
                        dParts.push(`L ${cmd.x2.toFixed(1)} ${cmd.y2.toFixed(1)}`);
                        last = [cmd.x2, cmd.y2];
                    } else if (cmd.type === 'curve') {
                        if (!last || Math.hypot(cmd.x0 - last[0], cmd.y0 - last[1]) > 0.2) {
                            dParts.push(`M ${cmd.x0.toFixed(1)} ${cmd.y0.toFixed(1)}`);
                        }
                        dParts.push(`C ${cmd.cx1.toFixed(1)} ${cmd.cy1.toFixed(1)} ${cmd.cx2.toFixed(1)} ${cmd.cy2.toFixed(1)} ${cmd.x3.toFixed(1)} ${cmd.y3.toFixed(1)}`);
                        last = [cmd.x3, cmd.y3];
                    }
                }
                out.push(`<path d="${dParts.join(' ')}" fill="none" stroke="${esc(stroke)}" stroke-width="${lw.toFixed(2)}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`);
            } else if (p.segments && p.segments.length > 0) {
                for (const s of p.segments) {
                    out.push(`<line x1="${s.x1.toFixed(1)}" y1="${s.y1.toFixed(1)}" x2="${s.x2.toFixed(1)}" y2="${s.y2.toFixed(1)}" stroke="${esc(stroke)}" stroke-width="${lw.toFixed(2)}"${dash}/>`);
                }
            }
        }

        for (const d of (extracted.junctionDots || [])) {
            out.push(`<circle cx="${d.x.toFixed(1)}" cy="${d.y.toFixed(1)}" r="${Math.max(1.5, d.radius).toFixed(1)}" fill="${esc(d.color || '#000')}"/>`);
        }

        for (const t of (extracted.textItems || [])) {
            const fs = Math.max(7, t.fontSize || 10);
            out.push(`<text x="${t.x.toFixed(1)}" y="${(t.baselineY || t.y + fs).toFixed(1)}" font-family="Noto Sans TC, Microsoft JhengHei, sans-serif" font-size="${fs.toFixed(1)}" fill="#0f172a">${esc(t.text)}</text>`);
        }

        out.push('</svg>');
        return out.join('\n');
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
                const tx = it.transform;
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
        const undergroundMarkers = [];
        if (pdfjsLib && pdfjsLib.OPS && typeof page.getOperatorList === 'function') {
            const OPS = pdfjsLib.OPS;
            const opList = await page.getOperatorList();
            const stack = [];
            let state = { ctm: [1, 0, 0, 1, 0, 0], lineWidth: 1, dashArray: [], strokeColor: '#000000', fillColor: '#000000' };
            let currentSegs = [];
            let bbox = null;
            let hasCurve = false;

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
                            start = last; exp(last[0], last[1]);
                        } else if (sub === OPS.lineTo) {
                            const p = toTL(coords[ci++], coords[ci++]);
                            currentSegs.push({ type: 'line', x1: last[0], y1: last[1], x2: p[0], y2: p[1] });
                            exp(p[0], p[1]); last = p;
                        } else if (sub === OPS.curveTo) {
                            const c1 = toTL(coords[ci++], coords[ci++]);
                            const c2 = toTL(coords[ci++], coords[ci++]);
                            const p3 = toTL(coords[ci++], coords[ci++]);
                            currentSegs.push({ type: 'line', x1: last[0], y1: last[1], x2: p3[0], y2: p3[1], fromCurve: true });
                            hasCurve = true;
                            exp(c1[0], c1[1]); exp(c2[0], c2[1]); exp(p3[0], p3[1]); last = p3;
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
                        const bw = bbox.maxX - bbox.minX;
                        const bh = bbox.maxY - bbox.minY;
                        const isWavy = hasCurve && Math.hypot(bw, bh) >= 2 && Math.hypot(bw, bh) <= 20;
                        paths.push({
                            segments: currentSegs,
                            lineWidth: state.lineWidth,
                            dashArray: [...state.dashArray],
                            isDashed: state.dashArray.length > 0,
                            isWavyUnderground: isWavy,
                            strokeColor: state.strokeColor,
                            hasCurve,
                            bbox: { x: bbox.minX, y: bbox.minY, w: bw, h: bh }
                        });
                    }
                    currentSegs = []; bbox = null; hasCurve = false;
                } else if (fn === OPS.fill || fn === OPS.eoFill) {
                    if (bbox) {
                        const bw = bbox.maxX - bbox.minX;
                        const bh = bbox.maxY - bbox.minY;
                        if (bw > 0 && bw <= 10 && bh > 0 && bh <= 10 && Math.abs(bw - bh) <= 4) {
                            junctionDots.push({ x: (bbox.minX + bbox.maxX) / 2, y: (bbox.minY + bbox.maxY) / 2, radius: Math.max(bw, bh) / 2, color: state.fillColor });
                        }
                    }
                    currentSegs = []; bbox = null; hasCurve = false;
                } else if (fn === OPS.endPath) {
                    currentSegs = []; bbox = null; hasCurve = false;
                }
            }
        }

        return { width: pageWidth, height: pageHeight, rotate: 0, textItems, paths, junctionDots, undergroundMarkers };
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
            tags.push({ kind: 'capacityKw', value: unit === 'MW' ? val * 1000 : val, raw: capMatch[0] });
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

    function isDisclaimerOrTitle(text) {
        const t = String(text || '').trim();
        if (!t) return true;
        if (/簡圖$/.test(t)) return true;
        if (/饋線常變動|請現場確認|並核對配電室卡|本圖僅供參考|修正日期|工程編號/.test(t)) return true;
        if (/^\d{2,3}\.\d{2}\.\d{2}$/.test(t)) return true;
        if (/^[，。；、()（）]$/.test(t)) return true;
        return false;
    }

    /**
     * 從 PDF 文字座標自動建立可點選設備熱區與地下線提示清單
     * 支援兩種模式：合成緊湊標註自動聚類，以及真實 Visio 多配電室/重複開關代號去重與圖號繼承。
     */
    function buildHotspotsFromText(textItems, pageDims, options) {
        const opts = options || {};
        const items = (textItems || []).filter(it => it && !isDisclaimerOrTitle(it.text));

        // 偵測是否為真實多配電室 Visio 簡圖（存在多組圖號或獨立開關代號）
        const distinctGrids = new Set();
        let hasSubstnLabel = false;
        for (const it of items) {
            const gm = it.text.match(GRID_RE);
            if (gm) distinctGrids.add(gm[0].toUpperCase());
            if (/D\/S|S\/S|變電所/.test(it.text)) hasSubstnLabel = true;
        }
        const isMultiVaultVisio = distinctGrids.size >= 2 || hasSubstnLabel;

        const undergroundCues = items
            .filter(it => UG_CUE_RE.test(it.text))
            .map(it => ({ text: it.text, x: it.x + (it.w || 0) / 2, y: it.y + (it.h || 0) / 2 }));

        // 若非真實多配電室 Visio 圖，沿用原本緊湊聚類（確保合成測試完全相容）
        if (!isMultiVaultVisio) {
            const clusterDistX = opts.clusterDistX || 55;
            const clusterDistY = opts.clusterDistY || 28;
            const tagged = items.map(it => ({ ...it, tags: classifyTextItem(it.text) }));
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
                        matched = cl; break;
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
                    clusters.push({ items: [it], minX: it.x, minY: it.y, maxX: it.x + (it.w || 0), maxY: it.y + (it.h || 0), cx, cy });
                }
            }

            const usedIds = new Set();
            const uniqueId = (base) => {
                let id = base;
                let k = 2;
                while (usedIds.has(id)) id = `${base}_${k++}`;
                usedIds.add(id);
                return id;
            };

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

                const id = uniqueId(switchCode || gridCode || tieFeeder || `EQ_${idx + 1}`);
                const nameParts = [];
                if (switchCode) nameParts.push(switchCode);
                if (tieFeeder && tieFeeder !== switchCode) nameParts.push(`聯絡 ${tieFeeder}`);
                if (capacityKw !== null) nameParts.push(`${capacityKw}KW`);
                if (spec) nameParts.push(spec);
                if (gridCode && nameParts.length === 0) nameParts.push(`點位 ${gridCode}`);
                return {
                    id, name: nameParts.join(' ') || rawTexts[0] || id, type,
                    gridCode, switchCode, address, capacityKw, spec, tieFeeder, starred,
                    diagramPos: {
                        x: Number(cl.cx.toFixed(2)), y: Number(cl.cy.toFixed(2)),
                        bbox: { x: Number(cl.minX.toFixed(2)), y: Number(cl.minY.toFixed(2)), w: Number(Math.max(12, cl.maxX - cl.minX).toFixed(2)), h: Number(Math.max(12, cl.maxY - cl.minY).toFixed(2)) }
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

        // === 真實多配電室 Visio 簡圖模式 ===
        const subMap = opts.substationsByCode || {};
        const usedIds = new Set();
        const uniqueId = (base) => {
            const clean = String(base || 'EQ').replace(/[^A-Za-z0-9_]/g, '');
            let id = clean || 'EQ';
            let k = 2;
            while (usedIds.has(id)) id = `${clean}_${k++}`;
            usedIds.add(id);
            return id;
        };

        const centerOf = (it) => [it.x + (it.w || 0) / 2, it.y + (it.h || 0) / 2];
        const distPt = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

        const consumed = new Set();
        const equipments = [];
        const vaults = [];

        // 1. 變電所電源節點（如 茄苳 D/S + 附近 CF54）
        const dsItems = items.filter((it, idx) => /D\/S|S\/S|變電所/.test(it.text) && !consumed.has(idx));
        for (const ds of dsItems) {
            const idx = items.indexOf(ds);
            consumed.add(idx);
            const c = centerOf(ds);
            let subName = ds.text;
            let feederLabel = null;
            items.forEach((o, oi) => {
                if (consumed.has(oi)) return;
                const oc = centerOf(o);
                if (distPt(c, oc) <= 45) {
                    if (/^[\u4e00-\u9fff]{2,4}$/.test(o.text) && !/自/.test(o.text)) {
                        subName = `${o.text} ${ds.text}`;
                        consumed.add(oi);
                    } else if (FEEDER_RE.test(o.text) && opts.feederId && o.text.toUpperCase().includes(opts.feederId.toUpperCase())) {
                        feederLabel = o.text.toUpperCase();
                        consumed.add(oi);
                    }
                }
            });
            const subCode = feederLabel ? feederLabel.slice(0, 2) : (opts.feederId ? opts.feederId.slice(0, 2) : 'SRC');
            const subInfo = subMap instanceof Map ? subMap.get(subCode) : subMap[subCode];
            equipments.push({
                id: uniqueId(`${subCode}_SRC`),
                name: `${subName}${feederLabel ? ` (${feederLabel})` : ''}`,
                type: 'source',
                gridCode: subInfo?.gridCode || null,
                switchCode: null,
                address: subInfo?.district || null,
                capacityKw: null,
                spec: '22.8kV 電源出口',
                tieFeeder: null,
                starred: false,
                diagramPos: { x: Number(c[0].toFixed(2)), y: Number(c[1].toFixed(2)), bbox: { x: ds.x, y: ds.y, w: ds.w || 36, h: ds.h || 20 } },
                geo: null,
                normalState: null,
                currentState: null,
                customerStats: { lvCustomers: null, hvCustomers: null, totalCustomers: null, dataSource: 'unavailable' },
                notes: `變電所出口：${subName}`
            });
        }

        // 2. 圖號配電室節點（9/11 碼台電圖號）
        items.forEach((it, idx) => {
            if (consumed.has(idx)) return;
            const gm = it.text.match(GRID_RE);
            if (!gm) return;
            consumed.add(idx);
            const gridCode = gm[0].toUpperCase();
            const c = centerOf(it);
            // 往下方收集地址行（dx <= 35, 0 <= dy <= 34）
            const addrParts = [];
            items.forEach((o, oi) => {
                if (consumed.has(oi)) return;
                if (GRID_RE.test(o.text) || SWITCH_RE.test(o.text) || SPEC_RE.test(o.text) || CAP_RE.test(o.text) || /^[★☆自G]$/.test(o.text)) return;
                const oc = centerOf(o);
                if (Math.abs(oc[0] - c[0]) <= 38 && oc[1] > c[1] && (oc[1] - c[1]) <= 34) {
                    addrParts.push({ y: oc[1], x: oc[0], text: o.text });
                    consumed.add(oi);
                }
            });
            addrParts.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));
            const address = addrParts.map(p => p.text).join('').replace(/\s+/g, '') || null;
            const vaultEq = {
                id: uniqueId(gridCode),
                name: address ? `${gridCode} 配電室` : `點位 ${gridCode}`,
                type: 'junction',
                gridCode,
                switchCode: null,
                address,
                capacityKw: null,
                spec: /配電室/.test(address || '') ? '地下配電室' : null,
                tieFeeder: null,
                starred: false,
                diagramPos: { x: Number(c[0].toFixed(2)), y: Number(c[1].toFixed(2)), bbox: { x: it.x, y: it.y, w: it.w || 54, h: it.h || 24 } },
                geo: null,
                normalState: null,
                currentState: null,
                customerStats: { lvCustomers: null, hvCustomers: null, totalCustomers: null, dataSource: 'unavailable' },
                notes: `${gridCode} ${address || ''}`.trim()
            };
            vaults.push(vaultEq);
            equipments.push(vaultEq);
        });

        const findNearestVault = (pt, maxDist) => {
            let best = null, bestD = Infinity;
            for (const v of vaults) {
                const d = distPt(pt, [v.diagramPos.x, v.diagramPos.y]);
                if (d < bestD && d <= maxDist) { bestD = d; best = v; }
            }
            return best;
        };

        // 3. 變壓器 / 容量規格節點（例：2250KW PF125E）
        items.forEach((it, idx) => {
            if (consumed.has(idx)) return;
            const specM = it.text.match(SPEC_RE);
            const capM = it.text.match(CAP_RE);
            if (!specM && !capM) return;
            consumed.add(idx);
            const c = centerOf(it);
            let capacityKw = capM ? (capM[2].toUpperCase() === 'MW' ? parseFloat(capM[1]) * 1000 : parseFloat(capM[1])) : null;
            let spec = specM ? specM[0].toUpperCase() : null;
            const extra = [];
            items.forEach((o, oi) => {
                if (consumed.has(oi)) return;
                const oc = centerOf(o);
                if (Math.abs(oc[0] - c[0]) <= 32 && Math.abs(oc[1] - c[1]) <= 26) {
                    const cm2 = o.text.match(CAP_RE);
                    const sm2 = o.text.match(SPEC_RE);
                    if (cm2 && capacityKw === null) { capacityKw = cm2[2].toUpperCase() === 'MW' ? parseFloat(cm2[1]) * 1000 : parseFloat(cm2[1]); consumed.add(oi); }
                    else if (sm2 && !spec) { spec = sm2[0].toUpperCase(); consumed.add(oi); }
                    else if (/小公|大公|表燈|區/.test(o.text)) { extra.push(o.text); consumed.add(oi); }
                }
            });
            const nv = findNearestVault(c, 220);
            const label = [capacityKw != null ? `${capacityKw}KW` : '', spec || '', extra.join('')].filter(Boolean).join(' ');
            const suffix = extra.length ? extra[0].replace(/[^A-Za-z0-9]/g, '') : '';
            equipments.push({
                id: uniqueId(`XF_${spec || capacityKw || 'TR'}${suffix ? '_' + suffix : ''}`),
                name: label || '變壓器',
                type: 'transformer',
                gridCode: nv?.gridCode || null,
                switchCode: null,
                address: nv?.address || null,
                capacityKw,
                spec,
                tieFeeder: null,
                starred: false,
                diagramPos: { x: Number(c[0].toFixed(2)), y: Number(c[1].toFixed(2)), bbox: { x: it.x, y: it.y, w: it.w || 42, h: it.h || 24 } },
                geo: null,
                normalState: null,
                currentState: null,
                customerStats: { lvCustomers: null, hvCustomers: null, totalCustomers: null, dataSource: 'unavailable' },
                notes: `${label}${nv ? `（屬 ${nv.gridCode}）` : ''}`
            });
        });

        // 4. 開關與聯絡饋線節點（S1, S8, J4, J8, J5, F1, F2, CZ56）＋鄰近 ★ 標記
        const starPositions = items
            .filter(it => it.text.includes('★') || it.text.includes('☆'))
            .map(it => centerOf(it));

        items.forEach((it, idx) => {
            if (consumed.has(idx)) return;
            const swM = it.text.match(SWITCH_RE);
            const fdM = it.text.match(FEEDER_RE);
            if (!swM && !fdM) return;
            // 跳過與本饋線同名的標題文字
            if (fdM && !swM && opts.feederId && fdM[1].toUpperCase() === opts.feederId.toUpperCase()) return;

            consumed.add(idx);
            const c = centerOf(it);
            const nv = findNearestVault(c, 120);
            const vaultSuffix = nv && nv.gridCode ? nv.gridCode.slice(-4) : '';
            const starred = starPositions.some(sp => distPt(c, sp) <= 24);

            if (swM) {
                const code = swM[0].toUpperCase();
                equipments.push({
                    id: uniqueId(vaultSuffix ? `${vaultSuffix}_${code}` : code),
                    name: `${code}${vaultSuffix ? ` (${nv.gridCode})` : ''}`,
                    type: 'switch',
                    gridCode: nv?.gridCode || null,
                    switchCode: code,
                    address: nv?.address || null,
                    capacityKw: null,
                    spec: null,
                    tieFeeder: null,
                    starred,
                    diagramPos: { x: Number(c[0].toFixed(2)), y: Number(c[1].toFixed(2)), bbox: { x: it.x, y: it.y, w: it.w || 22, h: it.h || 14 } },
                    geo: null,
                    normalState: 'closed',
                    currentState: 'closed',
                    customerStats: { lvCustomers: null, hvCustomers: null, totalCustomers: null, dataSource: 'unavailable' },
                    notes: `${starred ? '★ ' : ''}開關 ${code}${nv ? ` · 屬 ${nv.gridCode}` : ''}`
                });
            } else if (fdM) {
                const code = fdM[1].toUpperCase();
                equipments.push({
                    id: uniqueId(code),
                    name: `聯絡饋線 ${code}（常開）`,
                    type: 'tie_switch',
                    gridCode: nv?.gridCode || null,
                    switchCode: code,
                    address: nv?.address || null,
                    capacityKw: null,
                    spec: `聯絡饋線 ${code}`,
                    tieFeeder: code,
                    starred,
                    diagramPos: { x: Number(c[0].toFixed(2)), y: Number(c[1].toFixed(2)), bbox: { x: it.x, y: it.y, w: it.w || 32, h: it.h || 14 } },
                    geo: null,
                    normalState: 'open',
                    currentState: 'open',
                    customerStats: { lvCustomers: null, hvCustomers: null, totalCustomers: null, dataSource: 'unavailable' },
                    notes: `聯絡饋線 ${code}${nv ? ` · 鄰近 ${nv.gridCode}` : ''}`
                });
            }
        });

        return { equipments, undergroundCues, rawTaggedCount: items.length };
    }

    return {
        extractFromRawPdfBuffer,
        extractFromPdfJsPage,
        parseContentStreamToGeometry,
        renderExtractedPdfToSvg,
        classifyTextItem,
        buildHotspotsFromText
    };
}));
