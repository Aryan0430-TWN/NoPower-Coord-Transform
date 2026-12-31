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

    function tmForward(latDeg, lngDeg, a, e2) {
        const phi = latDeg * Math.PI / 180;
        const lam = lngDeg * Math.PI / 180;
        const ep2 = e2 / (1 - e2);
        const sP = Math.sin(phi), cP = Math.cos(phi), tP = Math.tan(phi);
        const N = a / Math.sqrt(1 - e2 * sP * sP);
        const T = tP * tP;
        const C = ep2 * cP * cP;
        const A = (lam - LON0) * cP;
        const M = a * (
            (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * Math.pow(e2, 3) / 256) * phi
            - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * Math.pow(e2, 3) / 1024) * Math.sin(2 * phi)
            + (15 * e2 * e2 / 256 + 45 * Math.pow(e2, 3) / 1024) * Math.sin(4 * phi)
            - (35 * Math.pow(e2, 3) / 3072) * Math.sin(6 * phi)
        );
        const x = X0 + K0 * N * (
            A + (1 - T + C) * Math.pow(A, 3) / 6
            + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * Math.pow(A, 5) / 120
        );
        const y = K0 * (
            M + N * tP * (
                A * A / 2
                + (5 - T + 9 * C + 4 * C * C) * Math.pow(A, 4) / 24
                + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * Math.pow(A, 6) / 720
            )
        );
        return { x, y };
    }

    function wgs84ToTwd67(lat, lng) {
        const [Xw, Yw, Zw] = geodeticToEcef(lat, lng, A_GRS80, E2_GRS80);
        const dx = -TWD67_SHIFT.dx, dy = -TWD67_SHIFT.dy, dz = -TWD67_SHIFT.dz;
        const rx = -TWD67_SHIFT.rx, ry = -TWD67_SHIFT.ry, rz = -TWD67_SHIFT.rz;
        const s = 1 - TWD67_SHIFT.ds;
        const X = dx + s * (Xw - rz * Yw + ry * Zw);
        const Y = dy + s * (rz * Xw + Yw - rx * Zw);
        const Z = dz + s * (-ry * Xw + rx * Yw + Zw);
        const [lat67, lng67] = ecefToGeodetic(X, Y, Z, A_TWD67, E2_TWD67);
        return tmForward(lat67, lng67, A_TWD67, E2_TWD67);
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
        const m = String(name || '').toUpperCase().match(/(?:^|[^A-Z0-9])([A-HJ-W]\d{4})(?:$|[^A-Z0-9])/);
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

    function findTaipowerSheetsInWgs84Bounds(south, west, north, east, maxSheets) {
        const limit = Number.isFinite(maxSheets) ? Math.max(1, Math.floor(maxSheets)) : 200;
        const s = Math.min(Number(south), Number(north));
        const n = Math.max(Number(south), Number(north));
        const w = Math.min(Number(west), Number(east));
        const e = Math.max(Number(west), Number(east));
        const corners = [
            wgs84ToTwd67(s, w),
            wgs84ToTwd67(s, e),
            wgs84ToTwd67(n, w),
            wgs84ToTwd67(n, e)
        ];
        const minX = Math.min(...corners.map(c => c.x));
        const maxX = Math.max(...corners.map(c => c.x));
        const minY = Math.min(...corners.map(c => c.y));
        const maxY = Math.max(...corners.map(c => c.y));

        const codes = [];
        let totalCount = 0;
        for (const [zone, [oX, oY]] of Object.entries(TAIPOWER_ZONES)) {
            if (maxX < oX || minX >= oX + 100 * SHEET_WIDTH_M || maxY < oY || minY >= oY + 100 * SHEET_HEIGHT_M) {
                continue;
            }
            const pp0 = Math.max(0, Math.floor((minX - oX) / SHEET_WIDTH_M));
            const pp1 = Math.min(99, Math.floor((maxX - oX - 1e-6) / SHEET_WIDTH_M));
            const qq0 = Math.max(0, Math.floor((minY - oY) / SHEET_HEIGHT_M));
            const qq1 = Math.min(99, Math.floor((maxY - oY - 1e-6) / SHEET_HEIGHT_M));
            for (let pp = pp0; pp <= pp1; pp++) {
                for (let qq = qq0; qq <= qq1; qq++) {
                    totalCount++;
                    if (codes.length < limit) {
                        codes.push(`${zone}${String(pp).padStart(2, '0')}${String(qq).padStart(2, '0')}`);
                    }
                }
            }
        }
        codes.sort();
        const sheets = codes.map(code => ({
            sheetCode: code,
            bounds: getTaipowerSheetBounds(code)
        }));
        return {
            sheets,
            totalCount,
            truncated: totalCount > sheets.length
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
            meanLat: Number(meanLat.toFixed(6)),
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

    function offsetMercatorAffine(affineResult, dxMeters, dyMeters) {
        if (!affineResult || !affineResult.ok || !affineResult.matrix) return affineResult;
        const dx = Number((Number(dxMeters) || 0).toFixed(2));
        const dy = Number((Number(dyMeters) || 0).toFixed(2));
        let refLat = 25.0;
        if (Number.isFinite(affineResult.meanLat)) {
            refLat = affineResult.meanLat;
        } else if (Array.isArray(affineResult.gcps) && affineResult.gcps.length > 0) {
            const validLats = affineResult.gcps.map(g => Number(g.lat)).filter(Number.isFinite);
            if (validLats.length > 0) {
                refLat = validLats.reduce((a, b) => a + b, 0) / validLats.length;
            }
        }
        const cosLat = Math.max(0.1, Math.cos(refLat * Math.PI / 180));
        const dMx = dx / cosLat;
        const dMy = dy / cosLat;
        return {
            ...affineResult,
            matrix: {
                ...affineResult.matrix,
                c: affineResult.matrix.c + dMx,
                f: affineResult.matrix.f + dMy
            },
            offsetMeters: { dx, dy }
        };
    }

    function compareAffineTransforms(beforeAffine, afterAffine, pixelBounds) {
        if (!beforeAffine || !beforeAffine.ok || !beforeAffine.matrix ||
            !afterAffine || !afterAffine.ok || !afterAffine.matrix || !pixelBounds) {
            return null;
        }
        const m1 = beforeAffine.matrix;
        const m2 = afterAffine.matrix;
        const refLat = Number.isFinite(afterAffine.meanLat)
            ? afterAffine.meanLat
            : (Number.isFinite(beforeAffine.meanLat) ? beforeAffine.meanLat : 25.0);
        const cosLat = Math.max(0.1, Math.cos(refLat * Math.PI / 180));

        const shiftAt = (px, py) => {
            const dxM = ((m2.a * px + m2.b * py + m2.c) - (m1.a * px + m1.b * py + m1.c)) * cosLat;
            const dyM = ((m2.d * px + m2.e * py + m2.f) - (m1.d * px + m1.e * py + m1.f)) * cosLat;
            return { dxM, dyM, distM: Math.hypot(dxM, dyM) };
        };

        const { xMin, yMin, xMax, yMax } = pixelBounds;
        const cx = (xMin + xMax) / 2;
        const cy = (yMin + yMax) / 2;
        const centerShift = shiftAt(cx, cy);
        const cornerPixels = [
            [xMin, yMax], // SW
            [xMax, yMax], // SE
            [xMax, yMin], // NE
            [xMin, yMin]  // NW
        ];
        let maxCornerDist = 0;
        const previewCornersLatLng = cornerPixels.map(([x, y]) => {
            const s = shiftAt(x, y);
            if (s.distM > maxCornerDist) maxCornerDist = s.distM;
            const ll = pixelToWgs84(x, y, afterAffine);
            return [ll.lat, ll.lng];
        });
        const afterRmse = Number(afterAffine.rmseMeters) || 0;
        const maxCornerShiftMeters = Number(maxCornerDist.toFixed(2));
        return {
            beforeRmseMeters: Number(beforeAffine.rmseMeters) || 0,
            afterRmseMeters: afterRmse,
            dxMeters: Number(centerShift.dxM.toFixed(2)),
            dyMeters: Number(centerShift.dyM.toFixed(2)),
            centerShiftMeters: Number(centerShift.distM.toFixed(2)),
            maxCornerShiftMeters,
            warning: afterRmse > 5 || maxCornerShiftMeters > 40,
            previewCornersLatLng
        };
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

    function invertAffineMatrix(m) {
        if (!m) return null;
        const det = m.a * m.e - m.b * m.d;
        if (Math.abs(det) < 1e-12) return null;
        return {
            a: m.e / det,
            b: -m.b / det,
            c: (m.b * m.f - m.c * m.e) / det,
            d: -m.d / det,
            e: m.a / det,
            f: (m.c * m.d - m.a * m.f) / det
        };
    }

    function wgs84ToPixel(lat, lng, affineResult) {
        const inv = invertAffineMatrix(affineResult && affineResult.matrix);
        if (!inv) return null;
        const [mx, my] = wgs84ToMercator(lat, lng);
        return {
            px: inv.a * mx + inv.b * my + inv.c,
            py: inv.d * mx + inv.e * my + inv.f
        };
    }

    function normalizePdfColor(args) {
        if (!Array.isArray(args) || args.length === 0) return '#000000';
        if (typeof args[0] === 'string' && args[0].startsWith('#')) return args[0].toLowerCase();
        const toHex = (n) => Math.max(0, Math.min(255, Math.round(Number(n) * 255))).toString(16).padStart(2, '0');
        if (args.length >= 3) {
            // If values > 1 assume 0..255 byte range
            const scale = (args[0] > 1 || args[1] > 1 || args[2] > 1) ? (1 / 255) : 1;
            return `#${toHex(args[0] * scale)}${toHex(args[1] * scale)}${toHex(args[2] * scale)}`;
        }
        if (args.length === 1) {
            const g = args[0] > 1 ? args[0] / 255 : args[0];
            return `#${toHex(g)}${toHex(g)}${toHex(g)}`;
        }
        return '#000000';
    }

    /**
     * 從 PDF.js operatorList 抽取全部向量路徑並依 (顏色, 線寬, 虛線) 分組，
     * 讓純向量 DGN PDF（如 B5989 的 4164 路徑）可以極少 <path> 節點實現無限清晰 SVG 疊圖。
     */
    function extractVectorPathsFromPdfJsOpList(opList, pdfjsLib, viewport) {
        const w = viewport ? viewport.width : 1000;
        const h = viewport ? viewport.height : 700;
        if (!opList || !pdfjsLib || !pdfjsLib.OPS || !viewport) {
            return { groups: [], elements: [], straightSegments: [], totalPaths: 0, totalSegments: 0, hasImages: false, hasText: false, width: w, height: h };
        }
        const OPS = pdfjsLib.OPS;
        const vt = viewport.transform;
        const stack = [];
        let state = {
            ctm: [1, 0, 0, 1, 0, 0],
            lineWidth: 1,
            strokeColor: '#000000',
            dashArray: []
        };
        const groupMap = new Map();
        const elements = [];
        const straightSegments = [];
        let totalPaths = 0;
        let totalSegments = 0;
        let hasImages = false;
        let hasText = false;
        let pendingPathD = [];
        let pendingSegCount = 0;
        let pendingPolylines = [];
        let currentPoly = null;
        let pendingBbox = null;

        const fmt = (n) => Number(n).toFixed(2);
        const effScale = (m) => (Math.hypot(m[0], m[1]) + Math.hypot(m[2], m[3])) / 2;
        const expandBbox = (x, y) => {
            if (!pendingBbox) pendingBbox = [x, y, x, y];
            else {
                if (x < pendingBbox[0]) pendingBbox[0] = x;
                if (y < pendingBbox[1]) pendingBbox[1] = y;
                if (x > pendingBbox[2]) pendingBbox[2] = x;
                if (y > pendingBbox[3]) pendingBbox[3] = y;
            }
        };
        const addPolyPt = (x, y, startNew) => {
            const rx = Number(x.toFixed(1));
            const ry = Number(y.toFixed(1));
            expandBbox(rx, ry);
            if (startNew || !currentPoly) {
                currentPoly = [[rx, ry]];
                pendingPolylines.push(currentPoly);
            } else {
                currentPoly.push([rx, ry]);
            }
        };

        const flushStroke = () => {
            if (pendingPathD.length === 0) return;
            const full = mulMat(vt, state.ctm);
            const rawW = state.lineWidth * effScale(full);
            const baseWidth = Math.max(0.15, Number(rawW.toFixed(2)));
            const dashScaled = state.dashArray.length > 0
                ? state.dashArray.map(v => Math.max(0.5, Number((v * effScale(full)).toFixed(2))))
                : [];
            const dashKey = dashScaled.join(',');
            const key = `${state.strokeColor}|${baseWidth}|${dashKey}`;
            let grp = groupMap.get(key);
            if (!grp) {
                grp = {
                    groupIdx: groupMap.size,
                    strokeColor: state.strokeColor,
                    baseWidth,
                    dashArray: dashScaled,
                    dParts: [],
                    pathCount: 0,
                    segmentCount: 0
                };
                groupMap.set(key, grp);
            }
            const pathD = pendingPathD.join(' ');
            grp.dParts.push(pathD);
            grp.pathCount++;
            grp.segmentCount += pendingSegCount;
            elements.push({
                id: totalPaths,
                groupIdx: grp.groupIdx,
                d: pathD,
                bbox: pendingBbox || [0, 0, 0, 0],
                polylines: pendingPolylines
            });
            totalPaths++;
            totalSegments += pendingSegCount;
            pendingPathD = [];
            pendingSegCount = 0;
            pendingPolylines = [];
            currentPoly = null;
            pendingBbox = null;
        };

        for (let i = 0; i < opList.fnArray.length; i++) {
            const fn = opList.fnArray[i];
            const args = opList.argsArray[i] || [];
            if (fn === OPS.save) {
                stack.push({ ctm: state.ctm.slice(), lineWidth: state.lineWidth, strokeColor: state.strokeColor, dashArray: state.dashArray.slice() });
            } else if (fn === OPS.restore) {
                if (stack.length) state = stack.pop();
            } else if (fn === OPS.transform && args.length >= 6) {
                state.ctm = mulMat(state.ctm, args);
            } else if (fn === OPS.setLineWidth) {
                state.lineWidth = Number(args[0]) || 1;
            } else if (fn === OPS.setStrokeRGBColor) {
                state.strokeColor = normalizePdfColor(args);
            } else if (fn === OPS.setStrokeGray) {
                state.strokeColor = normalizePdfColor(args);
            } else if (fn === OPS.setStrokeCMYKColor && args.length >= 4) {
                const [c, m, y, k] = args.map(Number);
                state.strokeColor = normalizePdfColor([(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]);
            } else if (fn === OPS.setDash) {
                state.dashArray = Array.isArray(args[0]) ? args[0].map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
            } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) {
                hasImages = true;
            } else if (fn === OPS.showText || fn === OPS.showSpacedText) {
                hasText = true;
            } else if (fn === OPS.constructPath && Array.isArray(args[0]) && Array.isArray(args[1])) {
                const ops = args[0], coords = args[1];
                const full = mulMat(vt, state.ctm);
                const toView = (x, y) => applyMat(full, x, y);
                let ci = 0, last = [0, 0], start = [0, 0];
                for (const sub of ops) {
                    if (sub === OPS.moveTo) {
                        last = toView(coords[ci++], coords[ci++]);
                        start = last;
                        pendingPathD.push(`M ${fmt(last[0])} ${fmt(last[1])}`);
                        addPolyPt(last[0], last[1], true);
                    } else if (sub === OPS.lineTo) {
                        const nxt = toView(coords[ci++], coords[ci++]);
                        pendingPathD.push(`L ${fmt(nxt[0])} ${fmt(nxt[1])}`);
                        pendingSegCount++;
                        addPolyPt(nxt[0], nxt[1], false);
                        if (Math.hypot(nxt[0] - last[0], nxt[1] - last[1]) > 50) {
                            straightSegments.push({ x1: last[0], y1: last[1], x2: nxt[0], y2: nxt[1] });
                        }
                        last = nxt;
                    } else if (sub === OPS.curveTo) {
                        const c1 = toView(coords[ci++], coords[ci++]);
                        const c2 = toView(coords[ci++], coords[ci++]);
                        const p3 = toView(coords[ci++], coords[ci++]);
                        pendingPathD.push(`C ${fmt(c1[0])} ${fmt(c1[1])} ${fmt(c2[0])} ${fmt(c2[1])} ${fmt(p3[0])} ${fmt(p3[1])}`);
                        pendingSegCount++;
                        addPolyPt(c1[0], c1[1], false);
                        addPolyPt(c2[0], c2[1], false);
                        addPolyPt(p3[0], p3[1], false);
                        last = p3;
                    } else if (sub === OPS.curveTo2) {
                        const c2 = toView(coords[ci++], coords[ci++]);
                        const p3 = toView(coords[ci++], coords[ci++]);
                        pendingPathD.push(`C ${fmt(last[0])} ${fmt(last[1])} ${fmt(c2[0])} ${fmt(c2[1])} ${fmt(p3[0])} ${fmt(p3[1])}`);
                        pendingSegCount++;
                        addPolyPt(c2[0], c2[1], false);
                        addPolyPt(p3[0], p3[1], false);
                        last = p3;
                    } else if (sub === OPS.curveTo3) {
                        const c1 = toView(coords[ci++], coords[ci++]);
                        const p3 = toView(coords[ci++], coords[ci++]);
                        pendingPathD.push(`C ${fmt(c1[0])} ${fmt(c1[1])} ${fmt(p3[0])} ${fmt(p3[1])} ${fmt(p3[0])} ${fmt(p3[1])}`);
                        pendingSegCount++;
                        addPolyPt(c1[0], c1[1], false);
                        addPolyPt(p3[0], p3[1], false);
                        last = p3;
                    } else if (sub === OPS.rectangle) {
                        const rx = coords[ci++], ry = coords[ci++], rw = coords[ci++], rh = coords[ci++];
                        const p0 = toView(rx, ry), p1 = toView(rx + rw, ry), p2 = toView(rx + rw, ry + rh), p3 = toView(rx, ry + rh);
                        pendingPathD.push(`M ${fmt(p0[0])} ${fmt(p0[1])} L ${fmt(p1[0])} ${fmt(p1[1])} L ${fmt(p2[0])} ${fmt(p2[1])} L ${fmt(p3[0])} ${fmt(p3[1])} Z`);
                        pendingSegCount += 4;
                        addPolyPt(p0[0], p0[1], true);
                        addPolyPt(p1[0], p1[1], false);
                        addPolyPt(p2[0], p2[1], false);
                        addPolyPt(p3[0], p3[1], false);
                        addPolyPt(p0[0], p0[1], false);
                        currentPoly = null;
                        straightSegments.push({ x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1] });
                        straightSegments.push({ x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] });
                        straightSegments.push({ x1: p2[0], y1: p2[1], x2: p3[0], y2: p3[1] });
                        straightSegments.push({ x1: p3[0], y1: p3[1], x2: p0[0], y2: p0[1] });
                    } else if (sub === OPS.closePath) {
                        pendingPathD.push('Z');
                        addPolyPt(start[0], start[1], false);
                        if (Math.hypot(last[0] - start[0], last[1] - start[1]) > 50) {
                            straightSegments.push({ x1: last[0], y1: last[1], x2: start[0], y2: start[1] });
                        }
                        last = start;
                        currentPoly = null;
                    }
                }
            } else if (fn === OPS.stroke || fn === OPS.closeStroke || fn === OPS.fillStroke || fn === OPS.eoFillStroke) {
                flushStroke();
            } else if (fn === OPS.endPath || fn === OPS.fill || fn === OPS.eoFill) {
                pendingPathD = [];
                pendingSegCount = 0;
                pendingPolylines = [];
                currentPoly = null;
                pendingBbox = null;
            }
        }

        const groups = Array.from(groupMap.values()).map(g => ({
            groupIdx: g.groupIdx,
            strokeColor: g.strokeColor,
            baseWidth: g.baseWidth,
            dashArray: g.dashArray,
            d: g.dParts.join(' '),
            pathCount: g.pathCount,
            segmentCount: g.segmentCount
        }));

        return { groups, elements, straightSegments, totalPaths, totalSegments, hasImages, hasText, width: w, height: h };
    }

    function computeMercatorOverlayTransform(srcWidth, srcHeight, affineResult, cropBounds, maxOutputDim) {
        const crop = cropBounds || { xMin: 0, yMin: 0, xMax: srcWidth, yMax: srcHeight };
        const maxDim = maxOutputDim || 2200;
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

        // 完整 PDF 像素 (px, py) -> 輸出 viewBox (outX, outY) 的仿射矩陣
        const A = m.a * scale;
        const B = -m.d * scale;
        const C = m.b * scale;
        const D = -m.e * scale;
        const E = (m.c - minMx) * scale;
        const F = (maxMy - m.f) * scale;

        const sw = mercatorToWgs84(minMx, minMy);
        const ne = mercatorToWgs84(maxMx, maxMy);
        return {
            outW,
            outH,
            scale,
            minMx,
            maxMy,
            matrix: { A, B, C, D, E, F },
            wgs84Bounds: [[sw.lat, sw.lng], [ne.lat, ne.lng]]
        };
    }

    function escapeAttr(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function eraserStrokeToPathD(stroke) {
        const pts = stroke && Array.isArray(stroke.points) ? stroke.points : [];
        if (pts.length === 0) return '';
        if (pts.length === 1) return `M ${pts[0][0]} ${pts[0][1]} L ${(pts[0][0] + 0.1).toFixed(2)} ${pts[0][1]}`;
        return pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0]} ${p[1]}`).join(' ');
    }

    function pointToSegmentDistSq(px, py, x1, y1, x2, y2) {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const lenSq = dx * dx + dy * dy;
        if (lenSq <= 1e-9) {
            const ox = px - x1, oy = py - y1;
            return ox * ox + oy * oy;
        }
        let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const projX = x1 + t * dx;
        const projY = y1 + t * dy;
        const ox = px - projX, oy = py - projY;
        return ox * ox + oy * oy;
    }

    function hitTestVectorElements(vectorData, px, py, tolerancePx, excludedIdsSet) {
        const elements = vectorData && Array.isArray(vectorData.elements) ? vectorData.elements : [];
        const tol = Math.max(1, Number(tolerancePx) || 6);
        const tolSq = tol * tol;
        let bestEl = null;
        let bestDistSq = tolSq;
        const allHitIds = [];
        const excl = excludedIdsSet instanceof Set
            ? excludedIdsSet
            : (Array.isArray(excludedIdsSet) ? new Set(excludedIdsSet) : null);

        for (let i = 0; i < elements.length; i++) {
            const el = elements[i];
            if (excl && excl.has(el.id)) continue;
            const bb = el.bbox;
            if (bb && (px < bb[0] - tol || px > bb[2] + tol || py < bb[1] - tol || py > bb[3] + tol)) {
                continue;
            }
            let minDSq = Infinity;
            const polys = Array.isArray(el.polylines) ? el.polylines : [];
            for (let p = 0; p < polys.length; p++) {
                const pts = polys[p];
                if (!pts || pts.length === 0) continue;
                if (pts.length === 1) {
                    const ox = px - pts[0][0], oy = py - pts[0][1];
                    const dSq = ox * ox + oy * oy;
                    if (dSq < minDSq) minDSq = dSq;
                } else {
                    for (let k = 0; k < pts.length - 1; k++) {
                        const dSq = pointToSegmentDistSq(px, py, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]);
                        if (dSq < minDSq) minDSq = dSq;
                    }
                }
                if (minDSq <= 0.25) break;
            }
            if (minDSq <= tolSq) {
                allHitIds.push(el.id);
                if (minDSq <= bestDistSq) {
                    bestDistSq = minDSq;
                    bestEl = el;
                }
            }
        }
        return {
            hit: bestEl,
            distance: bestEl ? Math.sqrt(bestDistSq) : Infinity,
            allHitIds
        };
    }

    function rebuildGroupedPathsD(vectorData, deletedElementIds) {
        const groups = vectorData && Array.isArray(vectorData.groups) ? vectorData.groups : [];
        const deletedSet = deletedElementIds instanceof Set
            ? deletedElementIds
            : new Set(Array.isArray(deletedElementIds) ? deletedElementIds : []);
        if (deletedSet.size === 0 || !vectorData || !Array.isArray(vectorData.elements) || vectorData.elements.length === 0) {
            return groups.map(g => g.d);
        }
        const parts = groups.map(() => []);
        for (let i = 0; i < vectorData.elements.length; i++) {
            const el = vectorData.elements[i];
            if (deletedSet.has(el.id)) continue;
            if (parts[el.groupIdx]) parts[el.groupIdx].push(el.d);
        }
        return parts.map(arr => arr.join(' '));
    }

    function computeEffectiveSvgStrokeWidth(baseWidth, strokeScale) {
        const bw = Math.max(0.75, Number(baseWidth) || 0.75);
        const sc = Number.isFinite(strokeScale) ? Math.max(0.2, Math.min(5, strokeScale)) : 1.0;
        return Number(Math.max(0.3, bw * sc).toFixed(2));
    }

    function buildVectorSvgMarkup(vectorData, affineResult, options) {
        const opts = options || {};
        const idPrefix = typeof opts.idPrefix === 'string' ? opts.idPrefix : '';
        const cropId = `${idPrefix}overlayCropClip`;
        const maskId = `${idPrefix}overlayEraserMask`;
        const maskStrokesId = `${idPrefix}eraserMaskStrokes`;
        const strokeScale = Number.isFinite(opts.strokeWidthScale) ? Math.max(0.2, Math.min(5, opts.strokeWidthScale)) : 1.0;
        const invert = Boolean(opts.invertForDarkMap);
        const srcW = vectorData.width || 1000;
        const srcH = vectorData.height || 700;
        const crop = opts.cropBounds || null;
        const xform = computeMercatorOverlayTransform(srcW, srcH, affineResult, crop, opts.maxOutputDim || 2400);
        const { A, B, C, D, E, F } = xform.matrix;

        const clipDef = crop
            ? `<clipPath id="${escapeAttr(cropId)}"><rect x="${crop.xMin.toFixed(2)}" y="${crop.yMin.toFixed(2)}" width="${(crop.xMax - crop.xMin).toFixed(2)}" height="${(crop.yMax - crop.yMin).toFixed(2)}"/></clipPath>`
            : '';

        const eraserPaths = (opts.eraserStrokes || []).map(st => {
            const d = eraserStrokeToPathD(st);
            if (!d) return '';
            const sw = Math.max(1, (Number(st.radius) || 6) * 2).toFixed(2);
            return `<path d="${d}" fill="none" stroke="#000000" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
        }).filter(Boolean).join('');

        const maskDef = `<mask id="${escapeAttr(maskId)}" maskUnits="userSpaceOnUse" x="-1000" y="-1000" width="${srcW + 2000}" height="${srcH + 2000}">` +
            `<rect x="-1000" y="-1000" width="${srcW + 2000}" height="${srcH + 2000}" fill="#ffffff"/>` +
            `<g id="${escapeAttr(maskStrokesId)}" class="js-eraser-mask-strokes">${eraserPaths}</g></mask>`;

        const rebuiltDs = rebuildGroupedPathsD(vectorData, opts.deletedElementIds);
        const pathsMarkup = (vectorData.groups || []).map((g, idx) => {
            const color = invert ? '#38bdf8' : (opts.overrideColor || g.strokeColor);
            const sw = computeEffectiveSvgStrokeWidth(g.baseWidth, strokeScale).toFixed(2);
            const dash = g.dashArray && g.dashArray.length > 0
                ? ` stroke-dasharray="${g.dashArray.join(' ')}"`
                : '';
            const dStr = rebuiltDs[idx] !== undefined ? rebuiltDs[idx] : g.d;
            return `<path data-group-idx="${idx}" data-base-width="${g.baseWidth}" data-base-stroke="${escapeAttr(opts.overrideColor || g.strokeColor)}" d="${dStr}" fill="none" stroke="${escapeAttr(color)}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`;
        }).join('');

        const markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${xform.outW} ${xform.outH}" preserveAspectRatio="none">` +
            `<defs>${clipDef}${maskDef}</defs>` +
            `<g transform="matrix(${A.toFixed(6)} ${B.toFixed(6)} ${C.toFixed(6)} ${D.toFixed(6)} ${E.toFixed(4)} ${F.toFixed(4)})">` +
            `<g${crop ? ` clip-path="url(#${escapeAttr(cropId)})"` : ''} mask="url(#${escapeAttr(maskId)})">${pathsMarkup}</g>` +
            `<g${crop ? ` clip-path="url(#${escapeAttr(cropId)})"` : ''} class="js-eraser-element-preview" pointer-events="none"></g>` +
            `</g></svg>`;

        return { markup, wgs84Bounds: xform.wgs84Bounds, outW: xform.outW, outH: xform.outH, transform: xform };
    }

    function buildVectorSvgElement(vectorData, affineResult, options) {
        const res = buildVectorSvgMarkup(vectorData, affineResult, options);
        const parser = new DOMParser();
        const doc = parser.parseFromString(res.markup, 'image/svg+xml');
        const rawSvg = doc.documentElement;
        const svgEl = (typeof document !== 'undefined' && typeof document.importNode === 'function')
            ? document.importNode(rawSvg, true)
            : rawSvg;
        return { svgEl, wgs84Bounds: res.wgs84Bounds, outW: res.outW, outH: res.outH, transform: res.transform };
    }

    /**
     * 高解析點陣模式（無羽化銳利去背、可調粗細加粗、非破壞性橡皮擦遮罩重播）
     */
    function warpCanvasToLeafletOverlay(sourceCanvas, affineResult, options) {
        const opts = options || {};
        const crop = opts.cropBounds || { xMin: 0, yMin: 0, xMax: sourceCanvas.width, yMax: sourceCanvas.height };
        const maxDim = opts.maxOutputDim || 6000;
        const strokeScale = Number.isFinite(opts.strokeWidthScale) ? opts.strokeWidthScale : 1.0;
        const m = affineResult.matrix;

        const cornersPx = [
            [crop.xMin, crop.yMin], [crop.xMax, crop.yMin],
            [crop.xMax, crop.yMax], [crop.xMin, crop.yMax]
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
                const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                if (opts.transparentWhite && lum >= 240) {
                    d[i + 3] = 0;
                } else if (lum <= 239) {
                    // 銳利無羽化對比曲線，避免放大時灰邊暈開
                    const alpha = lum <= 165 ? 255 : Math.round(((240 - lum) / 75) * 255);
                    if (opts.invertForDarkMap) {
                        d[i] = 56; d[i + 1] = 189; d[i + 2] = 248; d[i + 3] = alpha;
                    } else {
                        d[i] = 15; d[i + 1] = 23; d[i + 2] = 42; d[i + 3] = alpha;
                    }
                }
            }
            pctx.putImageData(img, 0, 0);
        }

        // 點陣描邊加粗處理（當 strokeWidthScale > 1.15）
        let drawSource = prep;
        if (strokeScale > 1.15) {
            const r = Math.min(4, Math.round((strokeScale - 1.0) * 1.4));
            if (r >= 1) {
                const thick = document.createElement('canvas');
                thick.width = cw;
                thick.height = ch;
                const tctx = thick.getContext('2d');
                const offsets = [[0, 0], [-r, 0], [r, 0], [0, -r], [0, r]];
                for (const [ox, oy] of offsets) tctx.drawImage(prep, ox, oy);
                drawSource = thick;
            }
        }

        // 重播非破壞性橡皮擦遮罩
        if (Array.isArray(opts.eraserStrokes) && opts.eraserStrokes.length > 0) {
            const ectx = drawSource.getContext('2d');
            ectx.save();
            ectx.globalCompositeOperation = 'destination-out';
            ectx.lineCap = 'round';
            ectx.lineJoin = 'round';
            for (const st of opts.eraserStrokes) {
                if (!st.points || !st.points.length) continue;
                ectx.lineWidth = Math.max(1, (Number(st.radius) || 6) * 2);
                ectx.beginPath();
                st.points.forEach((p, idx) => {
                    const lx = p[0] - crop.xMin;
                    const ly = p[1] - crop.yMin;
                    if (idx === 0) ectx.moveTo(lx, ly);
                    else ectx.lineTo(lx, ly);
                });
                if (st.points.length === 1) ectx.lineTo(st.points[0][0] - crop.xMin + 0.1, st.points[0][1] - crop.yMin);
                ectx.stroke();
            }
            ectx.restore();
        }

        const out = document.createElement('canvas');
        out.width = outW;
        out.height = outH;
        const octx = out.getContext('2d');
        octx.imageSmoothingEnabled = false;
        const A = m.a * scale;
        const B = -m.d * scale;
        const C = m.b * scale;
        const D = -m.e * scale;
        const E = ((m.a * crop.xMin + m.b * crop.yMin + m.c) - minMx) * scale;
        const F = (maxMy - (m.d * crop.xMin + m.e * crop.yMin + m.f)) * scale;
        octx.setTransform(A, B, C, D, E, F);
        octx.drawImage(drawSource, 0, 0);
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
        wgs84ToTwd67,
        wgs84ToMercator,
        mercatorToWgs84,
        parseSheetCodeFromFilename,
        getTaipowerSheetBounds,
        findTaipowerSheetsInWgs84Bounds,
        detectTaipower8x5GridFromLines,
        extractStraightSegmentsFromPdfJsOpList,
        extractVectorPathsFromPdfJsOpList,
        hitTestVectorElements,
        rebuildGroupedPathsD,
        fitMercatorAffineFromGCPs,
        invertAffineMatrix,
        pixelToWgs84,
        wgs84ToPixel,
        offsetMercatorAffine,
        compareAffineTransforms,
        buildSheetFourCornerGCPs,
        computeMercatorOverlayTransform,
        buildVectorSvgMarkup,
        buildVectorSvgElement,
        computeEffectiveSvgStrokeWidth,
        warpCanvasToLeafletOverlay
    };
}));
