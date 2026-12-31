/* grid-georef.js - 台電圖號座標解析、800m×500m 圖幅邊界、截圖格線仿射校正與設備地理對位 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FeederGridGeoref = factory();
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
    const C2N = { 'A': 0, 'B': 1, 'C': 2, 'D': 3, 'E': 4, 'F': 5, 'G': 6, 'H': 7 };
    const SHEET_WIDTH_M = 800;
    const SHEET_HEIGHT_M = 500;

    // 離線 Transverse Mercator 參數（無 proj4 CDN 時仍可精準互轉）
    const LON0 = 121 * Math.PI / 180;
    const K0 = 0.9999;
    const X0 = 250000;
    const A_GRS80 = 6378137.0;
    const F_GRS80 = 1 / 298.257222101;
    const E2_GRS80 = 2 * F_GRS80 - F_GRS80 * F_GRS80;

    const A_TWD67 = 6378160.0;
    const F_TWD67 = 1 / 298.25;
    const E2_TWD67 = 2 * F_TWD67 - F_TWD67 * F_TWD67;

    // EPSG:3828 towgs84 (core.js: -752,-358,-179, rx=-1.1698e-6, ry=1.8398e-6, rz=9.822e-7, ds=23.29e-6)
    const TWD67_TO_WGS84_SHIFT = { dx: -752, dy: -358, dz: -179, rx: -0.0000011698, ry: 0.0000018398, rz: 0.0000009822, ds: 0.00002329 };

    function tmForward(latDeg, lngDeg, a, e2) {
        const phi = latDeg * Math.PI / 180;
        const lam = lngDeg * Math.PI / 180;
        const ep2 = e2 / (1 - e2);
        const sinP = Math.sin(phi), cosP = Math.cos(phi), tanP = Math.tan(phi);
        const N = a / Math.sqrt(1 - e2 * sinP * sinP);
        const T = tanP * tanP;
        const C = ep2 * cosP * cosP;
        const A = (lam - LON0) * cosP;
        const M = a * (
            (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 * e2 * e2 / 256) * phi
            - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * e2 * e2 * e2 / 1024) * Math.sin(2 * phi)
            + (15 * e2 * e2 / 256 + 45 * e2 * e2 * e2 / 1024) * Math.sin(4 * phi)
            - (35 * e2 * e2 * e2 / 3072) * Math.sin(6 * phi)
        );
        const x = X0 + K0 * N * (
            A + (1 - T + C) * Math.pow(A, 3) / 6
            + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * Math.pow(A, 5) / 120
        );
        const y = K0 * (
            M + N * tanP * (
                A * A / 2
                + (5 - T + 9 * C + 4 * C * C) * Math.pow(A, 4) / 24
                + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * Math.pow(A, 6) / 720
            )
        );
        return [x, y];
    }

    function tmInverse(x, y, a, e2) {
        const ep2 = e2 / (1 - e2);
        const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
        const M = y / K0;
        const mu = M / (a * (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 * e2 * e2 / 256));
        const phi1 = mu
            + (3 * e1 / 2 - 27 * Math.pow(e1, 3) / 32) * Math.sin(2 * mu)
            + (21 * e1 * e1 / 16 - 55 * Math.pow(e1, 4) / 32) * Math.sin(4 * mu)
            + (151 * Math.pow(e1, 3) / 96) * Math.sin(6 * mu)
            + (1097 * Math.pow(e1, 4) / 512) * Math.sin(8 * mu);
        const sin1 = Math.sin(phi1), cos1 = Math.cos(phi1), tan1 = Math.tan(phi1);
        const N1 = a / Math.sqrt(1 - e2 * sin1 * sin1);
        const T1 = tan1 * tan1;
        const C1 = ep2 * cos1 * cos1;
        const R1 = a * (1 - e2) / Math.pow(1 - e2 * sin1 * sin1, 1.5);
        const D = (x - X0) / (N1 * K0);

        const phi = phi1 - (N1 * tan1 / R1) * (
            D * D / 2
            - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * Math.pow(D, 4) / 24
            + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * Math.pow(D, 6) / 720
        );
        const lam = LON0 + (
            D - (1 + 2 * T1 + C1) * Math.pow(D, 3) / 6
            + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * Math.pow(D, 5) / 120
        ) / cos1;
        return [phi * 180 / Math.PI, lam * 180 / Math.PI]; // [lat, lng]
    }

    function geodeticToEcef(latDeg, lngDeg, h, a, e2) {
        const phi = latDeg * Math.PI / 180;
        const lam = lngDeg * Math.PI / 180;
        const sinP = Math.sin(phi), cosP = Math.cos(phi);
        const N = a / Math.sqrt(1 - e2 * sinP * sinP);
        return [
            (N + h) * cosP * Math.cos(lam),
            (N + h) * cosP * Math.sin(lam),
            (N * (1 - e2) + h) * sinP
        ];
    }

    function ecefToGeodetic(X, Y, Z, a, e2) {
        const p = Math.sqrt(X * X + Y * Y);
        const lam = Math.atan2(Y, X);
        let phi = Math.atan2(Z, p * (1 - e2));
        for (let i = 0; i < 6; i++) {
            const sinP = Math.sin(phi);
            const N = a / Math.sqrt(1 - e2 * sinP * sinP);
            phi = Math.atan2(Z + e2 * N * sinP, p);
        }
        return [phi * 180 / Math.PI, lam * 180 / Math.PI];
    }

    function applyHelmert7(X, Y, Z, p, inverse) {
        const sgn = inverse ? -1 : 1;
        const dx = sgn * p.dx, dy = sgn * p.dy, dz = sgn * p.dz;
        const rx = sgn * p.rx, ry = sgn * p.ry, rz = sgn * p.rz;
        const s = 1 + sgn * p.ds;
        return [
            dx + s * (X - rz * Y + ry * Z),
            dy + s * (rz * X + Y - rx * Z),
            dz + s * (-ry * X + rx * Y + Z)
        ];
    }

    function hasRealCoreProj4() {
        return typeof globalThis !== 'undefined' &&
            typeof globalThis.parseTaipowerGrid === 'function' &&
            typeof globalThis.convertAny === 'function' &&
            typeof globalThis.proj4 === 'function' &&
            !globalThis.proj4.__isNoPowerFallbackStub;
    }

    function twd67ToWgs84(x, y) {
        if (hasRealCoreProj4()) {
            const res = globalThis.convertAny(`${x},${y}`, 'twd67_tm2');
            if (res && !res.error) return { lat: res.lat, lng: res.lng };
        }
        const [lat67, lng67] = tmInverse(x, y, A_TWD67, E2_TWD67);
        const [X, Y, Z] = geodeticToEcef(lat67, lng67, 0, A_TWD67, E2_TWD67);
        const [Xw, Yw, Zw] = applyHelmert7(X, Y, Z, TWD67_TO_WGS84_SHIFT, false);
        const [lat, lng] = ecefToGeodetic(Xw, Yw, Zw, A_GRS80, E2_GRS80);
        return { lat, lng };
    }

    function wgs84ToTwd67(lat, lng) {
        if (hasRealCoreProj4()) {
            const res = globalThis.convertAny(`${lat},${lng}`, 'wgs84_dd');
            if (res && !res.error && res.all && res.all.twd67_tm2) {
                const parts = res.all.twd67_tm2.split(',').map(Number);
                if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
                    return [parts[0], parts[1]];
                }
            }
        }
        const [Xw, Yw, Zw] = geodeticToEcef(lat, lng, 0, A_GRS80, E2_GRS80);
        const [X, Y, Z] = applyHelmert7(Xw, Yw, Zw, TWD67_TO_WGS84_SHIFT, true);
        const [lat67, lng67] = ecefToGeodetic(X, Y, Z, A_TWD67, E2_TWD67);
        return tmForward(lat67, lng67, A_TWD67, E2_TWD67);
    }

    function wgs84ToTwd97(lat, lng) {
        if (hasRealCoreProj4()) {
            const res = globalThis.convertAny(`${lat},${lng}`, 'wgs84_dd');
            if (res && !res.error && res.all && res.all.twd97_tm2) {
                const parts = res.all.twd97_tm2.split(',').map(Number);
                if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
                    return [parts[0], parts[1]];
                }
            }
        }
        return tmForward(lat, lng, A_GRS80, E2_GRS80);
    }

    /**
     * 解析 9 碼或 11 碼台電圖號座標 (如 B8046GA94, B8347DD48)
     */
    function parseTaipowerGridCode(gridCode) {
        const g = String(gridCode || '').toUpperCase().replace(/\s+/g, '');
        if (!/^[A-Z]\d{4}[A-H][A-E]\d{2}(\d{2})?$/.test(g)) return null;
        const zone = g.charAt(0);
        if (!TAIPOWER_ZONES[zone]) return null;
        const [oX, oY] = TAIPOWER_ZONES[zone];
        const pp = parseInt(g.substring(1, 3), 10);
        const qq = parseInt(g.substring(3, 5), 10);
        const xc = C2N[g.charAt(5)];
        const yc = C2N[g.charAt(6)];
        const t = parseInt(g.charAt(7), 10);
        const u = parseInt(g.charAt(8), 10);
        let v = 0, w = 0;
        if (g.length === 11) {
            v = parseInt(g.charAt(9), 10);
            w = parseInt(g.charAt(10), 10);
        }
        const x = oX + pp * SHEET_WIDTH_M + xc * 100 + t * 10 + v;
        const y = oY + qq * SHEET_HEIGHT_M + yc * 100 + u * 10 + w;
        const wgs = twd67ToWgs84(x, y);
        const t97 = wgs84ToTwd97(wgs.lat, wgs.lng);
        return {
            gridCode: g,
            sheetCode: g.substring(0, 5),
            twd67: [x, y],
            twd97: [Number(t97[0].toFixed(2)), Number(t97[1].toFixed(2))],
            lat: Number(wgs.lat.toFixed(6)),
            lng: Number(wgs.lng.toFixed(6)),
            accuracyMeters: g.length === 11 ? 1 : 10
        };
    }

    /**
     * 取得 5 碼台電圖幅格線邊界（每格 800m × 500m，如 B8046 / B8147 / B8247 / B8347 / B8447）
     */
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
        const cornersWgs = {};
        for (const [key, pt] of Object.entries(corners67)) {
            const wgs = twd67ToWgs84(pt[0], pt[1]);
            cornersWgs[key] = { lat: Number(wgs.lat.toFixed(6)), lng: Number(wgs.lng.toFixed(6)), twd67: pt };
        }
        return {
            sheetCode: s,
            widthMeters: SHEET_WIDTH_M,
            heightMeters: SHEET_HEIGHT_M,
            twd67Bounds: { minX, minY, maxX, maxY },
            corners: cornersWgs
        };
    }

    function resolveGcpTwd67(gcp) {
        if (Array.isArray(gcp.twd67) && gcp.twd67.length === 2 && Number.isFinite(gcp.twd67[0]) && Number.isFinite(gcp.twd67[1])) {
            return gcp.twd67;
        }
        if (gcp.gridCode) {
            const parsed = parseTaipowerGridCode(gcp.gridCode);
            if (parsed) return parsed.twd67;
        }
        if (gcp.sheetCode) {
            const bounds = getTaipowerSheetBounds(gcp.sheetCode);
            if (bounds) {
                const c = bounds.corners[gcp.corner || 'SW'];
                if (c) return c.twd67;
            }
        }
        if (Number.isFinite(gcp.lat) && Number.isFinite(gcp.lng)) {
            return wgs84ToTwd67(gcp.lat, gcp.lng);
        }
        return null;
    }

    function solve3x3(A, b) {
        // 高斯消去法（含主元選擇）
        const M = A.map((row, i) => [row[0], row[1], row[2], b[i]]);
        for (let col = 0; col < 3; col++) {
            let pivotRow = col;
            for (let r = col + 1; r < 3; r++) {
                if (Math.abs(M[r][col]) > Math.abs(M[pivotRow][col])) pivotRow = r;
            }
            if (Math.abs(M[pivotRow][col]) < 1e-10) return null;
            [M[col], M[pivotRow]] = [M[pivotRow], M[col]];
            const div = M[col][col];
            for (let c = col; c < 4; c++) M[col][c] /= div;
            for (let r = 0; r < 3; r++) {
                if (r === col) continue;
                const factor = M[r][col];
                for (let c = col; c < 4; c++) M[r][c] -= factor * M[col][c];
            }
        }
        return [M[0][3], M[1][3], M[2][3]];
    }

    function invertAffine(m) {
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

    /**
     * 以台電圖號格線角點 / 已知控制點擬合截圖像素 -> TWD67 TM2 轉換矩陣
     * 支援：2 點北朝上等比縮放平移、>=3 點最小平方法 2D 仿射轉換
     */
    function fitAffineFromGridGCPs(gcps) {
        const resolved = [];
        for (const g of (gcps || [])) {
            const xy = resolveGcpTwd67(g);
            if (xy && Number.isFinite(g.px) && Number.isFinite(g.py)) {
                resolved.push({ ...g, twd67: xy });
            }
        }
        if (resolved.length < 2) {
            return { ok: false, error: '至少需要 2 個有效圖號格線控制點（3 個以上可做旋轉/斜切仿射校正）' };
        }

        let method = 'north_up_scale_offset';
        let matrix = null;

        if (resolved.length === 2) {
            const p0 = resolved[0], p1 = resolved[1];
            const dpx = p1.px - p0.px;
            const dpy = p1.py - p0.py;
            const dx = p1.twd67[0] - p0.twd67[0];
            const dy = p1.twd67[1] - p0.twd67[1];
            if (Math.abs(dpx) < 1e-3 || Math.abs(dpy) < 1e-3) {
                return { ok: false, error: '2 點模式中兩控制點不可在同一垂直或水平線上，請改選對角兩點' };
            }
            const sx = dx / dpx;
            const sy = dy / dpy; // 通常為負值（影像 y 向下，TM2 y 向北）
            matrix = {
                a: sx, b: 0, c: p0.twd67[0] - sx * p0.px,
                d: 0, e: sy, f: p0.twd67[1] - sy * p0.py
            };
        } else {
            method = 'taipower_grid_affine';
            // Normal equations for [px, py, 1] * [a, b, c]^T = x and [d, e, f]^T = y
            const XtX = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
            const Xtx = [0, 0, 0];
            const Xty = [0, 0, 0];
            for (const p of resolved) {
                const v = [p.px, p.py, 1];
                for (let r = 0; r < 3; r++) {
                    for (let c = 0; c < 3; c++) XtX[r][c] += v[r] * v[c];
                    Xtx[r] += v[r] * p.twd67[0];
                    Xty[r] += v[r] * p.twd67[1];
                }
            }
            const cx = solve3x3(XtX, Xtx);
            const cy = solve3x3(XtX, Xty);
            if (!cx || !cy) {
                return { ok: false, error: '控制點共線或幾何退化，無法求解 2D 仿射矩陣，請選取分布於不同列/欄的格線角點' };
            }
            matrix = { a: cx[0], b: cx[1], c: cx[2], d: cy[0], e: cy[1], f: cy[2] };
        }

        const inverse = invertAffine(matrix);
        if (!inverse) {
            return { ok: false, error: '轉換矩陣不可逆，請重新選取控制點' };
        }

        let sumSqErr = 0;
        const residuals = resolved.map((p) => {
            const predX = matrix.a * p.px + matrix.b * p.py + matrix.c;
            const predY = matrix.d * p.px + matrix.e * p.py + matrix.f;
            const err = Math.hypot(predX - p.twd67[0], predY - p.twd67[1]);
            sumSqErr += err * err;
            return { label: p.label || p.sheetCode || p.gridCode || '', errorMeters: Number(err.toFixed(3)) };
        });
        const rmseMeters = Math.sqrt(sumSqErr / resolved.length);

        return {
            ok: true,
            method,
            transformMatrix: matrix,
            inverseMatrix: inverse,
            rmseMeters: Number(rmseMeters.toFixed(3)),
            pointCount: resolved.length,
            residuals,
            gridControlPoints: resolved
        };
    }

    function pixelToGeo(px, py, calibration) {
        const m = calibration && calibration.transformMatrix;
        if (!m) return null;
        const x = m.a * px + m.b * py + m.c;
        const y = m.d * px + m.e * py + m.f;
        const wgs = twd67ToWgs84(x, y);
        const t97 = wgs84ToTwd97(wgs.lat, wgs.lng);
        return {
            lat: Number(wgs.lat.toFixed(6)),
            lng: Number(wgs.lng.toFixed(6)),
            twd67: [Number(x.toFixed(2)), Number(y.toFixed(2))],
            twd97: [Number(t97[0].toFixed(2)), Number(t97[1].toFixed(2))]
        };
    }

    function twd67ToPixel(x, y, calibration) {
        const inv = (calibration && calibration.inverseMatrix) ||
            (calibration && calibration.transformMatrix ? invertAffine(calibration.transformMatrix) : null);
        if (!inv) return null;
        return {
            px: inv.a * x + inv.b * y + inv.c,
            py: inv.d * x + inv.e * y + inv.f
        };
    }

    function geoToPixel(lat, lng, calibration) {
        const [x, y] = wgs84ToTwd67(lat, lng);
        return twd67ToPixel(x, y, calibration);
    }

    /**
     * 將饋線設備、變電所與地下線路徑進行地理對位與統計
     */
    function alignFeederEquipmentToGeo(feeder, substationsByCode) {
        let alignedCount = 0;
        let autoResolvedFromGrid = 0;
        const unalignedIds = [];
        const sheetSet = new Set(feeder?.geoReference?.feederBounds?.gridSheets || []);

        const equipments = (feeder?.equipments || []).map((eq) => {
            let geo = eq.geo || null;
            if (!geo && eq.gridCode) {
                const parsed = parseTaipowerGridCode(eq.gridCode);
                if (parsed) {
                    geo = {
                        lat: parsed.lat,
                        lng: parsed.lng,
                        twd67: parsed.twd67,
                        twd97: parsed.twd97,
                        source: 'taipower_grid',
                        accuracyMeters: parsed.accuracyMeters
                    };
                    autoResolvedFromGrid++;
                    sheetSet.add(parsed.sheetCode);
                }
            } else if (geo && eq.gridCode) {
                const sh = String(eq.gridCode).toUpperCase().substring(0, 5);
                if (/^[A-Z]\d{4}$/.test(sh)) sheetSet.add(sh);
            }
            if (geo && Number.isFinite(geo.lat) && Number.isFinite(geo.lng)) {
                alignedCount++;
            } else {
                unalignedIds.push(eq.id);
            }
            return { ...eq, geo };
        });

        let substationGeo = null;
        if (feeder?.substationCode && substationsByCode) {
            const sub = substationsByCode instanceof Map
                ? substationsByCode.get(feeder.substationCode)
                : substationsByCode[feeder.substationCode];
            if (sub) {
                if (sub.geo && Number.isFinite(sub.geo.lat)) {
                    substationGeo = sub.geo;
                } else if (sub.gridCode) {
                    const p = parseTaipowerGridCode(sub.gridCode);
                    if (p) {
                        substationGeo = {
                            lat: p.lat, lng: p.lng, twd67: p.twd67, twd97: p.twd97,
                            source: 'taipower_grid', accuracyMeters: p.accuracyMeters
                        };
                        sheetSet.add(p.sheetCode);
                    }
                }
            }
        }

        const totalConnections = (feeder?.connections || []).length;
        const geoPathCount = (feeder?.connections || []).filter(c => c.geoPath && Array.isArray(c.geoPath.points) && c.geoPath.points.length >= 2).length;
        const undergroundConnections = (feeder?.connections || []).filter(c => c.lineType === 'underground');
        const undergroundWithGeoPath = undergroundConnections.filter(c => c.geoPath && Array.isArray(c.geoPath.points) && c.geoPath.points.length >= 2).length;

        const sheets = [...sheetSet].sort().map(getTaipowerSheetBounds).filter(Boolean);
        return {
            equipments,
            substationGeo,
            sheets,
            stats: {
                totalEquipments: equipments.length,
                alignedCount,
                autoResolvedFromGrid,
                unalignedCount: unalignedIds.length,
                unalignedIds,
                alignmentRate: equipments.length ? Number((alignedCount / equipments.length).toFixed(3)) : 0,
                totalConnections,
                geoPathCount,
                undergroundTotal: undergroundConnections.length,
                undergroundWithGeoPath
            }
        };
    }

    /**
     * 計算地圖標記顯示位置（不修改 eq.geo 真實座標）。
     * 若多台設備共用同一組 (lat, lng)（如同一配電室內的多顆開關），
     * 保留主節點在原始真實座標，其餘節點以約 4.5m 半徑圓形微調錯開，確保 Leaflet 每個標記皆可點擊。
     */
    function computeDisplayMarkerPositions(equipments, options) {
        const radiusDeg = (options && typeof options.radiusDeg === 'number') ? options.radiusDeg : 0.000045;
        const groups = new Map();
        (equipments || []).forEach((eq) => {
            if (!eq || !eq.geo || !Number.isFinite(eq.geo.lat) || !Number.isFinite(eq.geo.lng)) return;
            const key = `${eq.geo.lat.toFixed(6)},${eq.geo.lng.toFixed(6)}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(eq);
        });

        const posMap = new Map();
        for (const items of groups.values()) {
            // 優先讓配電室 / 電源 / 變壓器保留中心真實座標
            items.sort((a, b) => {
                const rank = (e) => (e.type === 'source' ? 0 : e.type === 'junction' ? 1 : e.type === 'transformer' ? 2 : 3);
                return rank(a) - rank(b);
            });
            items.forEach((eq, idx) => {
                const lat = eq.geo.lat;
                const lng = eq.geo.lng;
                if (idx === 0 || items.length === 1) {
                    posMap.set(eq.id, { displayLat: lat, displayLng: lng, offsetApplied: false, groupSize: items.length });
                } else {
                    const count = items.length - 1;
                    const angle = (2 * Math.PI * (idx - 1)) / count;
                    // 台灣緯度 ~25°N，經度度距約為緯度的 cos(25°) 倍
                    const dLat = radiusDeg * Math.sin(angle);
                    const dLng = (radiusDeg * Math.cos(angle)) / Math.cos(lat * Math.PI / 180);
                    posMap.set(eq.id, {
                        displayLat: Number((lat + dLat).toFixed(6)),
                        displayLng: Number((lng + dLng).toFixed(6)),
                        offsetApplied: true,
                        groupSize: items.length
                    });
                }
            });
        }
        return posMap;
    }

    /**
     * 決定簡圖渲染方式：優先使用 PDF.js 渲染原 PDF，無 PDF.js 或僅有 SVG 時退回 SVG。
     */
    function resolveDiagramRenderPlan(diagram, hasPdfJs) {
        const d = diagram || {};
        const pdfRef = d.pdfRef || (d.fileRef && String(d.fileRef).toLowerCase().endsWith('.pdf') ? d.fileRef : null);
        const fallbackSvgRef = d.fallbackSvgRef || (d.fileRef && String(d.fileRef).toLowerCase().endsWith('.svg') ? d.fileRef : null);
        if (pdfRef && hasPdfJs) {
            return { mode: 'pdfjs', src: pdfRef, fallbackSrc: fallbackSvgRef || null };
        }
        if (fallbackSvgRef) {
            return { mode: 'svg', src: fallbackSvgRef, fallbackSrc: null };
        }
        if (pdfRef) {
            return { mode: 'pdfjs', src: pdfRef, fallbackSrc: null };
        }
        return { mode: 'svg', src: null, fallbackSrc: null };
    }

    return {
        TAIPOWER_ZONES,
        SHEET_WIDTH_M,
        SHEET_HEIGHT_M,
        twd67ToWgs84,
        wgs84ToTwd67,
        wgs84ToTwd97,
        parseTaipowerGridCode,
        getTaipowerSheetBounds,
        fitAffineFromGridGCPs,
        invertAffine,
        pixelToGeo,
        geoToPixel,
        twd67ToPixel,
        alignFeederEquipmentToGeo,
        computeDisplayMarkerPositions,
        resolveDiagramRenderPlan
    };
}));
