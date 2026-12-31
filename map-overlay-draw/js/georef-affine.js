/* georef-affine.js - 台電圖號格線四角座標、DGN 8×5 內框自動偵測、≥3 點仿射校正與 Canvas 疊圖變形 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.OverlayGeoref = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const TAIPOWER_ZONES = {
        'A': [170000, 2750000], 'B': [250000, 2750000], 'C': [330000, 2750000],
        'D': [170000, 2700000], 'E': [250000, 2700000], 'F': [330000, 2700000],
        'G': [170000, 2650000], 'H': [250000, 2650000], 'J': [330000, 2650000],
        'K': [170000, 2600000], 'L': [250000, 2600000], 'M': [330000, 2600000],
        'N': [170000, 2550000], 'O': [250000, 2550000], 'P': [330000, 2550000],
        'Q': [170000, 2500000], 'R': [250000, 2500000], 'T': [330000, 2500000],
        'U': [170000, 2450000], 'V': [250000, 2450000], 'W': [330000, 2450000]
    };
    const SHEET_WIDTH_M = 800;
    const SHEET_HEIGHT_M = 500;
    const R_MERC = 6378137.0;

    // 離線 TWD67 TM2 (EPSG:3828) -> WGS84 參數（與 NoPower core.js 一致）
    const LON0 = 121 * Math.PI / 180;
    const K0 = 0.9999;
    const X0 = 250000;
    const A_GRS80 = 6378137.0;
    const F_GRS80 = 1 / 298.257222101;
    const E2_GRS80 = 2 * F_GRS80 - F_GRS80 * F_GRS80;
    const A_TWD67 = 6378160.0;
    const F_TWD67 = 1 / 298.25;
    const E2_TWD67 = 2 * F_TWD67 - F_TWD67 * F_TWD67;
    const TWD67_SHIFT = { dx: -752, dy: -358, dz: -179, rx: -0.0000011698, ry: 0.0000018398, rz: 0.0000009822, ds: 0.00002329 };

    function tmInverse(x, y, a, e2) {
        const ep2 = e2 / (1 - e2);
        const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
        const mu = (y / K0) / (a * (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 * e2 * e2 / 256));
        const phi1 = mu
            + (3 * e1 / 2 - 27 * Math.pow(e1, 3) / 32) * Math.sin(2 * mu)
            + (21 * e1 * e1 / 16 - 55 * Math.pow(e1, 4) / 32) * Math.sin(4 * mu)
            + (151 * Math.pow(e1, 3) / 96) * Math.sin(6 * mu)
            + (1097 * Math.pow(e1, 4) / 512) * Math.sin(8 * mu);
        const s1 = Math.sin(phi1), c1 = Math.cos(phi1), t1 = Math.tan(phi1);
        const N1 = a / Math.sqrt(1 - e2 * s1 * s1);
        const T1 = t1 * t1, C1 = ep2 * c1 * c1;
        const R1 = a * (1 - e2) / Math.pow(1 - e2 * s1 * s1, 1.5);
        const D = (x - X0) / (N1 * K0);
        const phi = phi1 - (N1 * t1 / R1) * (
            D * D / 2
            - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * Math.pow(D, 4) / 24
            + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * Math.pow(D, 6) / 720
        );
        const lam = LON0 + (
            D - (1 + 2 * T1 + C1) * Math.pow(D, 3) / 6
            + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * Math.pow(D, 5) / 120
        ) / c1;
        return [phi * 180 / Math.PI, lam * 180 / Math.PI];
    }

    function geodeticToEcef(latDeg, lngDeg, a, e2) {
        const phi = latDeg * Math.PI / 180, lam = lngDeg * Math.PI / 180;
        const sP = Math.sin(phi), cP = Math.cos(phi);
        const N = a / Math.sqrt(1 - e2 * sP * sP);
        return [N * cP * Math.cos(lam), N * cP * Math.sin(lam), N * (1 - e2) * sP];
    }

    function ecefToGeodetic(X, Y, Z, a, e2) {
        const p = Math.sqrt(X * X + Y * Y);
        const lam = Math.atan2(Y, X);
        let phi = Math.atan2(Z, p * (1 - e2));
        for (let i = 0; i < 6; i++) {
            const sP = Math.sin(phi);
            const N = a / Math.sqrt(1 - e2 * sP * sP);
            phi = Math.atan2(Z + e2 * N * sP, p);
        }
        return [phi * 180 / Math.PI, lam * 180 / Math.PI];
    }

    function twd67ToWgs84(x, y) {
        if (typeof globalThis !== 'undefined' && typeof globalThis.convertAny === 'function' &&
            typeof globalThis.proj4 === 'function' && !globalThis.proj4.__isNoPowerFallbackStub) {
            const res = globalThis.convertAny(`${x},${y}`, 'twd67_tm2');
            if (res && !res.error) return { lat: res.lat, lng: res.lng };
        }
        const [lat67, lng67] = tmInverse(x, y, A_TWD67, E2_TWD67);
        const [X, Y, Z] = geodeticToEcef(lat67, lng67, A_TWD67, E2_TWD67);
        const s = 1 + TWD67_SHIFT.ds;
        const Xw = TWD67_SHIFT.dx + s * (X - TWD67_SHIFT.rz * Y + TWD67_SHIFT.ry * Z);
        const Yw = TWD67_SHIFT.dy + s * (TWD67_SHIFT.rz * X + Y - TWD67_SHIFT.rx * Z);
        const Zw = TWD67_SHIFT.dz + s * (-TWD67_SHIFT.ry * X + TWD67_SHIFT.rx * Y + Z);
        const [lat, lng] = ecefToGeodetic(Xw, Yw, Zw, A_GRS80, E2_GRS80);
        return { lat, lng };
    }

    function wgs84ToMercator(lat, lng) {
        const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
        const mx = R_MERC * (lng * Math.PI / 180);
        const my = R_MERC * Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI / 180) / 2));
        return [mx, my];
    }

    function mercatorToWgs84(mx, my) {
        const lng = (mx / R_MERC) * (180 / Math.PI);
        const lat = (2 * Math.atan(Math.exp(my / R_MERC)) - Math.PI / 2) * (180 / Math.PI);
        return { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
    }

    function parseSheetCodeFromFilename(name) {
        const m = String(name || '').toUpperCase().match(/\b([A-HJ-W]\d{4})(?:[_.-]|\b)/);
        if (!m) return null;
        return TAIPOWER_ZONES[m[1].charAt(0)] ? m[1] : null;
    }

    function getTaipowerSheetBounds(sheetCode) {
        const s = String(sheetCode || '').toUpperCase().replace(/\s+/g, '');
        if (!/^[A-Z]\d{4}$/.test(s)) return null;
        const zone = s.charAt(0);
        if (!TAIPOWER_ZONES[zone]) return null;
        const [oX, oY] = TAIPOWER_ZONES[zone];
        const pp = parseInt(s.substring(1, 3), 10);
        const qq = parseInt(s.substring(3, 5), 10);
        const minX = oX + pp * SHEET_WIDTH_M;
        const minY = oY + qq * SHEET_HEIGHT_M;
        const maxX = minX + SHEET_WIDTH_M;
        const maxY = minY + SHEET_HEIGHT_M;

        const corners67 = {
            SW: [minX, minY],
            SE: [maxX, minY],
            NW: [minX, maxY],
            NE: [maxX, maxY],
            CENTER: [minX + SHEET_WIDTH_M / 2, minY + SHEET_HEIGHT_M / 2]
        };
        const corners = {};
        for (const [k, pt] of Object.entries(corners67)) {
            const wgs = twd67ToWgs84(pt[0], pt[1]);
            corners[k] = { lat: Number(wgs.lat.toFixed(6)), lng: Number(wgs.lng.toFixed(6)), twd67: pt };
        }
        return {
            sheetCode: s,
            widthMeters: SHEET_WIDTH_M,
            heightMeters: SHEET_HEIGHT_M,
            twd67Bounds: { minX, minY, maxX, maxY },
            corners
        };
    }

    /**
     * 將水平/垂直座標聚類（容許 3pt 誤差）
     */
    function clusterValues(vals, tol) {
        if (!vals.length) return [];
        const sorted = vals.slice().sort((a, b) => a - b);
        const groups = [[sorted[0]]];
        for (let i = 1; i < sorted.length; i++) {
            const g = groups[groups.length - 1];
            if (sorted[i] - g[g.length - 1] <= tol) g.push(sorted[i]);
            else groups.push([sorted[i]]);
        }
        return groups.map(g => g.reduce((a, b) => a + b, 0) / g.length);
    }

    /**
     * 從一系列值中尋找長度為 count 的最佳等距數列（例如 8×5 圖格 = 9 條垂線 × 6 條水平線）
     */
    function findBestEquispacedRun(sortedCoords, count, minSpan) {
        let best = null;
        const n = sortedCoords.length;
        if (n < count) return null;

        function dfs(run, startIdx, expectedStep) {
            if (run.length === count) {
                const span = run[run.length - 1] - run[0];
                if (span < minSpan) return;
                const avgStep = span / (count - 1);
                let maxErr = 0;
                for (let k = 1; k < run.length; k++) {
                    maxErr = Math.max(maxErr, Math.abs((run[k] - run[k - 1]) - avgStep));
                }
                if (maxErr <= Math.max(4, avgStep * 0.035)) {
                    if (!best || maxErr < best.maxErr) {
                        best = { coords: run.slice(), avgStep, maxErr, span };
                    }
                }
                return;
            }
            const last = run[run.length - 1];
            for (let i = startIdx; i < n; i++) {
                const step = sortedCoords[i] - last;
                if (step < 15) continue;
                if (expectedStep !== null && Math.abs(step - expectedStep) > Math.max(6, expectedStep * 0.06)) continue;
                run.push(sortedCoords[i]);
                dfs(run, i + 1, expectedStep === null ? step : expectedStep);
                run.pop();
            }
        }

        for (let i = 0; i <= n - count; i++) {
            dfs([sortedCoords[i]], i + 1, null);
        }
        return best;
    }

    /**
     * 自動偵測台電 DGN 列印 A1 PDF 內的 8×5 百米格線內框（排除邊界與下方圖例欄）
     */
    function detectTaipower8x5GridFromLines(segments, pageW, pageH) {
        const w = Number(pageW) || 1;
        const h = Number(pageH) || 1;
        const hYs = [];
        const vXs = [];
        for (const s of (segments || [])) {
            const dx = Math.abs(s.x2 - s.x1);
            const dy = Math.abs(s.y2 - s.y1);
            if (dx >= w * 0.45 && dy <= Math.max(2.5, h * 0.003)) {
                hYs.push((s.y1 + s.y2) / 2);
            } else if (dy >= h * 0.40 && dx <= Math.max(2.5, w * 0.003)) {
                vXs.push((s.x1 + s.x2) / 2);
            }
        }

        const horiz = clusterValues(hYs, 3.5);
        const vert = clusterValues(vXs, 3.5);
        const hRun = findBestEquispacedRun(horiz, 6, h * 0.42);
        const vRun = findBestEquispacedRun(vert, 9, w * 0.45);
        if (!hRun || !vRun) {
            return { detected: false, reason: '未能找到等距 6×9 格線（可改用人工控制點校正）' };
        }
        const ratio = vRun.span / hRun.span;
        if (Math.abs(ratio - 1.6) > 0.12) {
            return { detected: false, reason: `格線長寬比 (${ratio.toFixed(3)}) 偏離 1.60` };
        }
        const xMin = vRun.coords[0];
        const xMax = vRun.coords[vRun.coords.length - 1];
        const yMin = hRun.coords[0];
        const yMax = hRun.coords[hRun.coords.length - 1];
        return {
            detected: true,
            pixelBounds: { xMin, yMin, xMax, yMax },
            normBounds: {
                xMin: xMin / w,
                yMin: yMin / h,
                xMax: xMax / w,
                yMax: yMax / h
            },
            spacingX: vRun.avgStep,
            spacingY: hRun.avgStep,
            aspectRatio: Number(ratio.toFixed(4))
        };
    }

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

    /**
     * 從 PDF.js operatorList 抽取長直線供 8×5 格線自動偵測（依 viewport.transform 正確處理 /Rotate 90）
     */
    function extractStraightSegmentsFromPdfJsOpList(opList, pdfjsLib, viewport) {
        if (!opList || !pdfjsLib || !pdfjsLib.OPS || !viewport) return [];
        const OPS = pdfjsLib.OPS;
        const vt = viewport.transform;
        const stack = [];
        let ctm = [1, 0, 0, 1, 0, 0];
        const segs = [];
        const toView = (x, y) => applyMat(mulMat(vt, ctm), x, y);

        for (let i = 0; i < opList.fnArray.length; i++) {
            const fn = opList.fnArray[i];
            const args = opList.argsArray[i] || [];
            if (fn === OPS.save) stack.push(ctm.slice());
            else if (fn === OPS.restore) { if (stack.length) ctm = stack.pop(); }
            else if (fn === OPS.transform && args.length >= 6) ctm = mulMat(ctm, args);
            else if (fn === OPS.constructPath && Array.isArray(args[0]) && Array.isArray(args[1])) {
                const ops = args[0], coords = args[1];
                let ci = 0, last = [0, 0], start = [0, 0];
                for (const sub of ops) {
                    if (sub === OPS.moveTo) {
                        last = toView(coords[ci++], coords[ci++]);
                        start = last;
                    } else if (sub === OPS.lineTo) {
                        const nxt = toView(coords[ci++], coords[ci++]);
                        if (Math.hypot(nxt[0] - last[0], nxt[1] - last[1]) > 50) {
                            segs.push({ x1: last[0], y1: last[1], x2: nxt[0], y2: nxt[1] });
                        }
                        last = nxt;
                    } else if (sub === OPS.curveTo) {
                        ci += 4;
                        last = toView(coords[ci++], coords[ci++]);
                    } else if (sub === OPS.curveTo2 || sub === OPS.curveTo3) {
                        ci += 2;
                        last = toView(coords[ci++], coords[ci++]);
                    } else if (sub === OPS.rectangle) {
                        const rx = coords[ci++], ry = coords[ci++], rw = coords[ci++], rh = coords[ci++];
                        const p0 = toView(rx, ry), p1 = toView(rx + rw, ry), p2 = toView(rx + rw, ry + rh), p3 = toView(rx, ry + rh);
                        segs.push({ x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1] });
                        segs.push({ x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] });
                        segs.push({ x1: p2[0], y1: p2[1], x2: p3[0], y2: p3[1] });
                        segs.push({ x1: p3[0], y1: p3[1], x2: p0[0], y2: p0[1] });
                    } else if (sub === OPS.closePath) {
                        if (Math.hypot(last[0] - start[0], last[1] - start[1]) > 50) {
                            segs.push({ x1: last[0], y1: last[1], x2: start[0], y2: start[1] });
                        }
                        last = start;
                    }
                }
            }
        }
        return segs;
    }

    function solve3x3(A, b) {
        const M = A.map((row, i) => [row[0], row[1], row[2], b[i]]);
        for (let col = 0; col < 3; col++) {
            let pRow = col;
            for (let r = col + 1; r < 3; r++) {
                if (Math.abs(M[r][col]) > Math.abs(M[pRow][col])) pRow = r;
            }
            if (Math.abs(M[pRow][col]) < 1e-10) return null;
            [M[col], M[pRow]] = [M[pRow], M[col]];
            const div = M[col][col];
            for (let c = col; c < 4; c++) M[col][c] /= div;
            for (let r = 0; r < 3; r++) {
                if (r === col) continue;
                const f = M[r][col];
                for (let c = col; c < 4; c++) M[r][c] -= f * M[col][c];
            }
        }
        return [M[0][3], M[1][3], M[2][3]];
    }

    /**
     * ≥ 3 點最小平方法 2D 仿射校正（影像像素 px,py -> Web Mercator mx,my）
     * 自動處理 TWD67 經線收斂角傾斜、縮放與平移，並回傳地面公尺 RMSE。
     */
    function fitMercatorAffineFromGCPs(gcps) {
        const valid = (gcps || []).filter(g =>
            g && Number.isFinite(g.px) && Number.isFinite(g.py) &&
            Number.isFinite(g.lat) && Number.isFinite(g.lng)
        );
        if (valid.length < 3) {
            return { ok: false, error: '至少需要 3 個不共線控制點才能進行 2D 仿射校正' };
        }

        const pts = valid.map(g => {
            const [mx, my] = wgs84ToMercator(g.lat, g.lng);
            return { ...g, mx, my };
        });

        const XtX = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
        const XtMx = [0, 0, 0];
        const XtMy = [0, 0, 0];
        let latSum = 0;
        for (const p of pts) {
            latSum += p.lat;
            const v = [p.px, p.py, 1];
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) XtX[r][c] += v[r] * v[c];
                XtMx[r] += v[r] * p.mx;
                XtMy[r] += v[r] * p.my;
            }
        }

        const cmx = solve3x3(XtX, XtMx);
        const cmy = solve3x3(XtX, XtMy);
        if (!cmx || !cmy) {
            return { ok: false, error: '控制點共線或分布退化，請分散選取至少 3 個不同角落的點' };
        }

        const matrix = { a: cmx[0], b: cmx[1], c: cmx[2], d: cmy[0], e: cmy[1], f: cmy[2] };
        const det = matrix.a * matrix.e - matrix.b * matrix.d;
        if (Math.abs(det) < 1e-10) {
            return { ok: false, error: '仿射矩陣退化不可逆，請重新選取控制點' };
        }

        const meanLat = latSum / pts.length;
        const cosLat = Math.cos(meanLat * Math.PI / 180);
        let sumSq = 0;
        const residuals = pts.map((p) => {
            const pmx = matrix.a * p.px + matrix.b * p.py + matrix.c;
            const pmy = matrix.d * p.px + matrix.e * p.py + matrix.f;
            const errMeters = Math.hypot(pmx - p.mx, pmy - p.my) * cosLat;
            sumSq += errMeters * errMeters;
            return { label: p.label || '', errorMeters: Number(errMeters.toFixed(3)) };
        });

        return {
            ok: true,
            method: valid.length === 4 && valid.every(g => /^(NW|NE|SW|SE)$/.test(g.label || ''))
                ? 'sheet_four_corner_affine'
                : 'manual_gcp_affine',
            matrix,
            pointCount: pts.length,
            residuals,
            rmseMeters: Number(Math.sqrt(sumSq / pts.length).toFixed(3)),
            gcps: valid.map(g => ({ px: g.px, py: g.py, lat: g.lat, lng: g.lng, label: g.label || '' }))
        };
    }

    function pixelToWgs84(px, py, affineResult) {
        const m = affineResult && affineResult.matrix;
        if (!m) return null;
        return mercatorToWgs84(m.a * px + m.b * py + m.c, m.d * px + m.e * py + m.f);
    }

    function buildSheetFourCornerGCPs(sheetCode, pixelBounds) {
        const b = getTaipowerSheetBounds(sheetCode);
        if (!b || !pixelBounds) return null;
        const { xMin, yMin, xMax, yMax } = pixelBounds;
        return [
            { label: 'NW', px: xMin, py: yMin, lat: b.corners.NW.lat, lng: b.corners.NW.lng },
            { label: 'NE', px: xMax, py: yMin, lat: b.corners.NE.lat, lng: b.corners.NE.lng },
            { label: 'SW', px: xMin, py: yMax, lat: b.corners.SW.lat, lng: b.corners.SW.lng },
            { label: 'SE', px: xMax, py: yMax, lat: b.corners.SE.lat, lng: b.corners.SE.lng }
        ];
    }

    /**
     * 將原始 PDF Canvas 裁切（選用）、去背透明/反白線條並依 2D 仿射矩陣變形為 Leaflet imageOverlay
     */
    function warpCanvasToLeafletOverlay(sourceCanvas, affineResult, options) {
        const opts = options || {};
        const crop = opts.cropBounds || { xMin: 0, yMin: 0, xMax: sourceCanvas.width, yMax: sourceCanvas.height };
        const maxDim = opts.maxOutputDim || 2200;
        const m = affineResult.matrix;

        const cornersPx = [
            [crop.xMin, crop.yMin],
            [crop.xMax, crop.yMin],
            [crop.xMax, crop.yMax],
            [crop.xMin, crop.yMax]
        ];
        const cornersM = cornersPx.map(([x, y]) => [m.a * x + m.b * y + m.c, m.d * x + m.e * y + m.f]);
        const minMx = Math.min(...cornersM.map(p => p[0]));
        const maxMx = Math.max(...cornersM.map(p => p[0]));
        const minMy = Math.min(...cornersM.map(p => p[1]));
        const maxMy = Math.max(...cornersM.map(p => p[1]));

        const spanMx = maxMx - minMx;
        const spanMy = maxMy - minMy;
        const scale = Math.min(maxDim / spanMx, maxDim / spanMy);
        const outW = Math.max(16, Math.round(spanMx * scale));
        const outH = Math.max(16, Math.round(spanMy * scale));

        // 先裁切並處理白底透明 / 深色底圖反白
        const cw = Math.max(1, Math.round(crop.xMax - crop.xMin));
        const ch = Math.max(1, Math.round(crop.yMax - crop.yMin));
        const prep = document.createElement('canvas');
        prep.width = cw;
        prep.height = ch;
        const pctx = prep.getContext('2d');
        pctx.drawImage(sourceCanvas, crop.xMin, crop.yMin, cw, ch, 0, 0, cw, ch);

        if (opts.transparentWhite || opts.invertForDarkMap) {
            const img = pctx.getImageData(0, 0, cw, ch);
            const d = img.data;
            for (let i = 0; i < d.length; i += 4) {
                const r = d[i], g = d[i + 1], b = d[i + 2];
                const isWhite = r > 235 && g > 235 && b > 235;
                if (opts.transparentWhite && isWhite) {
                    d[i + 3] = 0;
                } else if (opts.invertForDarkMap && !isWhite) {
                    // 將深色向量線轉為高對比青藍色，方便疊加於 Google 衛星影像
                    const lum = (r + g + b) / 3;
                    if (lum < 185) {
                        d[i] = 56; d[i + 1] = 189; d[i + 2] = 248; d[i + 3] = 255;
                    }
                }
            }
            pctx.putImageData(img, 0, 0);
        }

        // 將 prep canvas (u,v) = (px - crop.xMin, py - crop.yMin) 仿射貼到輸出 Web Mercator 畫布
        const out = document.createElement('canvas');
        out.width = outW;
        out.height = outH;
        const octx = out.getContext('2d');
        const A = m.a * scale;
        const B = -m.d * scale;
        const C = m.b * scale;
        const D = -m.e * scale;
        const E = ((m.a * crop.xMin + m.b * crop.yMin + m.c) - minMx) * scale;
        const F = (maxMy - (m.d * crop.xMin + m.e * crop.yMin + m.f)) * scale;
        octx.setTransform(A, B, C, D, E, F);
        octx.drawImage(prep, 0, 0);
        octx.setTransform(1, 0, 0, 1, 0, 0);

        const sw = mercatorToWgs84(minMx, minMy);
        const ne = mercatorToWgs84(maxMx, maxMy);
        return {
            canvas: out,
            wgs84Bounds: [[sw.lat, sw.lng], [ne.lat, ne.lng]],
            width: outW,
            height: outH
        };
    }

    return {
        TAIPOWER_ZONES,
        SHEET_WIDTH_M,
        SHEET_HEIGHT_M,
        twd67ToWgs84,
        wgs84ToMercator,
        mercatorToWgs84,
        parseSheetCodeFromFilename,
        getTaipowerSheetBounds,
        detectTaipower8x5GridFromLines,
        extractStraightSegmentsFromPdfJsOpList,
        fitMercatorAffineFromGCPs,
        pixelToWgs84,
        buildSheetFourCornerGCPs,
        warpCanvasToLeafletOverlay
    };
}));
