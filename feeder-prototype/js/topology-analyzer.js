/* topology-analyzer.js - 實驗性向量路徑拓樸判讀器（含地下高壓線低信心強制標記與無接點交叉防護） (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FeederTopologyAnalyzer = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    function dist(x1, y1, x2, y2) {
        return Math.hypot(x2 - x1, y2 - y1);
    }

    function pointToSegmentDist(px, py, s) {
        const dx = s.x2 - s.x1;
        const dy = s.y2 - s.y1;
        const lenSq = dx * dx + dy * dy;
        if (lenSq < 1e-6) return { d: dist(px, py, s.x1, s.y1), t: 0, x: s.x1, y: s.y1 };
        const t = Math.max(0, Math.min(1, ((px - s.x1) * dx + (py - s.y1) * dy) / lenSq));
        const projX = s.x1 + t * dx;
        const projY = s.y1 + t * dy;
        return { d: dist(px, py, projX, projY), t, x: projX, y: projY };
    }

    function segmentInteriorIntersection(a, b) {
        const d = (a.x2 - a.x1) * (b.y2 - b.y1) - (a.y2 - a.y1) * (b.x2 - b.x1);
        if (Math.abs(d) < 1e-6) return null;
        const t = ((b.x1 - a.x1) * (b.y2 - b.y1) - (b.y1 - a.y1) * (b.x2 - b.x1)) / d;
        const u = ((b.x1 - a.x1) * (a.y2 - a.y1) - (b.y1 - a.y1) * (a.x2 - a.x1)) / d;
        if (t > 0.04 && t < 0.96 && u > 0.04 && u < 0.96) {
            return {
                x: a.x1 + t * (a.x2 - a.x1),
                y: a.y1 + t * (a.y2 - a.y1),
                t, u
            };
        }
        return null;
    }

    function segAngleDeg(s) {
        let ang = Math.atan2(s.y2 - s.y1, s.x2 - s.x1) * 180 / Math.PI;
        if (ang < 0) ang += 180;
        return ang;
    }

    function isUndergroundColor(hex) {
        const c = String(hex || '').toLowerCase();
        // 常見台電地下高壓/電纜線色：紫/藍/棕/洋紅（偏離純黑）
        if (!c.startsWith('#') || c.length !== 7) return false;
        const r = parseInt(c.slice(1, 3), 16);
        const g = parseInt(c.slice(3, 5), 16);
        const b = parseInt(c.slice(5, 7), 16);
        const isPurple = b > 100 && r > 60 && g < 110 && (b - g) > 35;
        const isStrongBlue = b > 140 && r < 90 && g < 130;
        const isBrown = r > 110 && g > 50 && g < 120 && b < 60;
        return isPurple || isStrongBlue || isBrown;
    }

    function detectParallelBundles(segs) {
        const bundledIds = new Set();
        for (let i = 0; i < segs.length; i++) {
            const a = segs[i];
            const la = dist(a.x1, a.y1, a.x2, a.y2);
            if (la < 18) continue;
            const angA = segAngleDeg(a);
            const ux = (a.x2 - a.x1) / la;
            const uy = (a.y2 - a.y1) / la;

            for (let j = i + 1; j < segs.length; j++) {
                const b = segs[j];
                const lb = dist(b.x1, b.y1, b.x2, b.y2);
                if (lb < 18) continue;
                let diffAng = Math.abs(angA - segAngleDeg(b));
                if (diffAng > 90) diffAng = 180 - diffAng;
                if (diffAng >= 12) continue;

                // 垂直距離（平行線間距）
                const midBx = (b.x1 + b.x2) / 2;
                const midBy = (b.y1 + b.y2) / 2;
                const perp = Math.abs((midBx - a.x1) * (-uy) + (midBy - a.y1) * ux);
                if (perp < 1 || perp >= 18) continue;

                // 投影重疊比例 > 40%
                const p1 = (b.x1 - a.x1) * ux + (b.y1 - a.y1) * uy;
                const p2 = (b.x2 - a.x1) * ux + (b.y2 - a.y1) * uy;
                const lo = Math.max(0, Math.min(p1, p2));
                const hi = Math.min(la, Math.max(p1, p2));
                const overlap = Math.max(0, hi - lo);
                if (overlap / Math.min(la, lb) > 0.4) {
                    bundledIds.add(a.sid);
                    bundledIds.add(b.sid);
                }
            }
        }
        return bundledIds;
    }

    /**
     * 實驗性拓樸判讀主函式
     * @param {Array} equipments 設備熱區清單（含 diagramPos: {x, y}）
     * @param {Array} paths 向量線段清單（含 segments, isDashed, strokeColor, hasCurve, bbox）
     * @param {Object} options { pageWidth, pageHeight, junctionDots, undergroundCues, snapTolerance, nodeAttachRadius }
     */
    function analyzeTopologyFromVectors(equipments, paths, options) {
        const opts = options || {};
        const pageW = opts.pageWidth || 1200;
        const pageH = opts.pageHeight || 800;
        const snapTol = opts.snapTolerance || 8;
        const nodeAttachRadius = opts.nodeAttachRadius || 42;
        const dotRadius = opts.junctionDotTolerance || 10;
        const junctionDots = opts.junctionDots || [];
        const undergroundCues = opts.undergroundCues || [];

        // 1. 攤平線段並過濾圖框邊界（>80% 寬高）
        const rawSegs = [];
        let sidCounter = 0;
        for (const p of (paths || [])) {
            const bw = p.bbox ? p.bbox.w : 0;
            const bh = p.bbox ? p.bbox.h : 0;
            if (bw > pageW * 0.8 && bh > pageH * 0.8) continue;

            for (const s of (p.segments || [])) {
                const len = dist(s.x1, s.y1, s.x2, s.y2);
                if (len < 1.5) continue;
                const reasons = new Set();
                if (p.isDashed || (p.dashArray && p.dashArray.length > 0)) reasons.add('underground_dashed_stroke');
                if (isUndergroundColor(p.strokeColor)) reasons.add('underground_color_cue');
                if (p.hasCurve || s.fromCurve) reasons.add('curved_cable_route');

                // 檢查是否鄰近地下線文字提示
                for (const cue of undergroundCues) {
                    if (pointToSegmentDist(cue.x, cue.y, s).d <= 36) {
                        reasons.add('underground_text_cue');
                        break;
                    }
                }

                rawSegs.push({
                    sid: `seg_${++sidCounter}`,
                    x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2,
                    isDashed: Boolean(p.isDashed || (p.dashArray && p.dashArray.length > 0)),
                    strokeColor: p.strokeColor || '#000000',
                    hasCurve: Boolean(p.hasCurve || s.fromCurve),
                    ugReasons: reasons
                });
            }
        }

        // 2. 偵測平行密集走線（管路多迴路 / underground duct bundle）
        const parallelSet = detectParallelBundles(rawSegs);
        for (const s of rawSegs) {
            if (parallelSet.has(s.sid)) s.ugReasons.add('parallel_bundled_lines');
        }

        // 3. 偵測交叉點：無實心接點圓點之十字交叉不得合併
        const crossingsDetected = [];
        const tSplits = new Map(); // sid -> array of {t, x, y}
        const addSplit = (sid, t, x, y) => {
            if (!tSplits.has(sid)) tSplits.set(sid, []);
            const arr = tSplits.get(sid);
            if (!arr.some(pt => Math.abs(pt.t - t) < 0.02)) arr.push({ t, x, y });
        };

        for (let i = 0; i < rawSegs.length; i++) {
            const a = rawSegs[i];
            for (let j = i + 1; j < rawSegs.length; j++) {
                const b = rawSegs[j];
                const inter = segmentInteriorIntersection(a, b);
                if (!inter) continue;
                const hasDot = junctionDots.some(dot => dist(inter.x, inter.y, dot.x, dot.y) <= dotRadius);
                if (hasDot) {
                    addSplit(a.sid, inter.t, inter.x, inter.y);
                    addSplit(b.sid, inter.u, inter.x, inter.y);
                } else {
                    crossingsDetected.push({
                        x: Number(inter.x.toFixed(2)),
                        y: Number(inter.y.toFixed(2)),
                        segA: a.sid,
                        segB: b.sid,
                        merged: false,
                        reason: 'ambiguous_crossing_no_dot'
                    });
                }
            }
        }

        // 4. T 型接點切分（線段端點落在另一線段內部）
        for (let i = 0; i < rawSegs.length; i++) {
            const a = rawSegs[i];
            for (let j = 0; j < rawSegs.length; j++) {
                if (i === j) continue;
                const b = rawSegs[j];
                for (const [ex, ey] of [[a.x1, a.y1], [a.x2, a.y2]]) {
                    const pr = pointToSegmentDist(ex, ey, b);
                    if (pr.d <= snapTol && pr.t > 0.04 && pr.t < 0.96) {
                        addSplit(b.sid, pr.t, pr.x, pr.y);
                    }
                }
            }
        }

        // 依切分點重建原子線段
        const atomicSegs = [];
        for (const s of rawSegs) {
            const splits = (tSplits.get(s.sid) || []).sort((p, q) => p.t - q.t);
            if (splits.length === 0) {
                atomicSegs.push(s);
            } else {
                const pts = [{ x: s.x1, y: s.y1 }, ...splits, { x: s.x2, y: s.y2 }];
                for (let k = 0; k < pts.length - 1; k++) {
                    if (dist(pts[k].x, pts[k].y, pts[k + 1].x, pts[k + 1].y) < 1) continue;
                    atomicSegs.push({
                        ...s,
                        sid: `${s.sid}_${k}`,
                        x1: pts[k].x, y1: pts[k].y,
                        x2: pts[k + 1].x, y2: pts[k + 1].y
                    });
                }
            }
        }

        // 5. 建立圖頂點（端點吸附合併）
        const vertices = [];
        const adj = new Map(); // vid -> [{ to, seg }]
        const getVertex = (x, y) => {
            for (const v of vertices) {
                if (dist(x, y, v.x, v.y) <= snapTol) return v.id;
            }
            const id = `v_${vertices.length}`;
            vertices.push({ id, x, y, eqIds: [] });
            adj.set(id, []);
            return id;
        };

        for (const s of atomicSegs) {
            const u = getVertex(s.x1, s.y1);
            const v = getVertex(s.x2, s.y2);
            if (u === v) continue;
            adj.get(u).push({ to: v, seg: s });
            adj.get(v).push({ to: u, seg: s });
        }

        // 6. 將設備熱區掛載到最近圖頂點/線段
        const eqAttach = new Map();
        const unattachedEquipments = [];
        for (const eq of (equipments || [])) {
            const ex = eq.diagramPos?.x ?? 0;
            const ey = eq.diagramPos?.y ?? 0;
            let bestV = null;
            let bestD = Infinity;
            const nearVerts = [];
            for (const v of vertices) {
                const d = dist(ex, ey, v.x, v.y);
                if (d <= nodeAttachRadius) nearVerts.push({ v, d });
                if (d < bestD) { bestD = d; bestV = v; }
            }
            if (bestV && bestD <= nodeAttachRadius) {
                bestV.eqIds.push(eq.id);
                const ambiguousAttach = nearVerts.length >= 2 && (nearVerts.sort((a, b) => a.d - b.d)[1].d - bestD) < 8;
                eqAttach.set(eq.id, { vid: bestV.id, dist: bestD, ambiguousAttach });
            } else {
                unattachedEquipments.push(eq.id);
            }
        }

        // 7. 沿圖邊追蹤設備之間的直接連接（遇到其他設備則停，避免跨接）
        const vertexById = new Map(vertices.map(v => [v.id, v]));
        const seenPairs = new Set();
        const connections = [];

        const REASON_LABELS = {
            underground_dashed_stroke: '虛線/點劃線（疑為地下高壓電纜）',
            underground_color_cue: '線色疑為地下電纜色',
            underground_text_cue: '鄰近地下/管路/電纜文字標註',
            curved_cable_route: '曲線路徑（非典型架空直線）',
            parallel_bundled_lines: '平行密集走線（管路多迴路易混淆）',
            ambiguous_crossing_no_dot: '路徑存在無接點交叉（未自動合併）',
            ambiguous_node_attach: '設備熱區鄰近多條線段（掛載不確定）'
        };

        for (const eq of (equipments || [])) {
            const startInfo = eqAttach.get(eq.id);
            if (!startInfo) continue;

            // BFS / DFS 追蹤不經過其他設備的路徑
            const queue = [{ vid: startInfo.vid, pathSegs: [], pathVerts: [startInfo.vid], visited: new Set([startInfo.vid]) }];
            while (queue.length > 0) {
                const cur = queue.shift();
                const curV = vertexById.get(cur.vid);

                // 如果到達另一個設備
                const otherEqs = curV.eqIds.filter(id => id !== eq.id);
                if (cur.pathSegs.length > 0 && otherEqs.length > 0) {
                    for (const targetId of otherEqs) {
                        const key = [eq.id, targetId].sort().join('||');
                        if (seenPairs.has(key)) continue;
                        seenPairs.add(key);

                        const targetInfo = eqAttach.get(targetId);
                        const reasonCodes = new Set();
                        let isUnderground = false;
                        for (const seg of cur.pathSegs) {
                            for (const rc of seg.ugReasons) {
                                reasonCodes.add(rc);
                                if (rc === 'underground_dashed_stroke' || rc === 'underground_text_cue' || rc === 'underground_color_cue') {
                                    isUnderground = true;
                                }
                            }
                        }

                        // 檢查是否鄰近無接點交叉
                        const touchesCrossing = cur.pathSegs.some(seg =>
                            crossingsDetected.some(cr => cr.segA === seg.sid.split('_').slice(0, 2).join('_') || cr.segB === seg.sid.split('_').slice(0, 2).join('_'))
                        );
                        if (touchesCrossing) reasonCodes.add('ambiguous_crossing_no_dot');
                        if (startInfo.ambiguousAttach || (targetInfo && targetInfo.ambiguousAttach)) {
                            reasonCodes.add('ambiguous_node_attach');
                        }

                        // 計算信心分數
                        let score = 0.94;
                        if (reasonCodes.has('underground_dashed_stroke')) score -= 0.45;
                        if (reasonCodes.has('underground_text_cue')) score -= 0.30;
                        if (reasonCodes.has('underground_color_cue')) score -= 0.25;
                        if (reasonCodes.has('parallel_bundled_lines')) score -= 0.22;
                        if (reasonCodes.has('curved_cable_route')) score -= 0.15;
                        if (reasonCodes.has('ambiguous_crossing_no_dot')) score -= 0.18;
                        if (reasonCodes.has('ambiguous_node_attach')) score -= 0.15;
                        score = Math.max(0.05, Math.min(0.98, Number(score.toFixed(2))));

                        // 強制誠實規則：地下線一律硬上限為 low + needs_review
                        let lineType = isUnderground ? 'underground' : 'overhead';
                        let confidence;
                        let reviewStatus;
                        if (isUnderground || reasonCodes.has('parallel_bundled_lines')) {
                            if (isUnderground) score = Math.min(score, 0.42);
                            confidence = 'low';
                            reviewStatus = 'needs_review';
                        } else if (score >= 0.80 && !touchesCrossing) {
                            confidence = 'high';
                            reviewStatus = 'auto_high';
                        } else if (score >= 0.55) {
                            confidence = 'medium';
                            reviewStatus = 'needs_review';
                        } else {
                            confidence = 'low';
                            reviewStatus = 'needs_review';
                        }

                        const polyline = cur.pathVerts.map(vid => {
                            const vv = vertexById.get(vid);
                            return [Number(vv.x.toFixed(1)), Number(vv.y.toFixed(1))];
                        });

                        connections.push({
                            id: `c_${eq.id}_${targetId}`,
                            from: eq.id,
                            to: targetId,
                            lineType,
                            confidence,
                            confidenceScore: score,
                            reviewStatus,
                            reasons: [...reasonCodes].map(c => REASON_LABELS[c] || c),
                            reasonCodes: [...reasonCodes],
                            polyline,
                            geoPath: null
                        });
                    }
                    continue;
                }

                for (const edge of (adj.get(cur.vid) || [])) {
                    if (cur.visited.has(edge.to)) continue;
                    const nextVisited = new Set(cur.visited);
                    nextVisited.add(edge.to);
                    queue.push({
                        vid: edge.to,
                        pathSegs: [...cur.pathSegs, edge.seg],
                        pathVerts: [...cur.pathVerts, edge.to],
                        visited: nextVisited
                    });
                }
            }
        }

        const total = connections.length;
        const highCount = connections.filter(c => c.confidence === 'high').length;
        const medCount = connections.filter(c => c.confidence === 'medium').length;
        const lowCount = connections.filter(c => c.confidence === 'low').length;
        const ugCount = connections.filter(c => c.lineType === 'underground').length;
        const needsReviewCount = connections.filter(c => c.reviewStatus === 'needs_review').length;

        return {
            connections,
            unattachedEquipments,
            crossingsDetected,
            topologyStats: {
                rawSegments: rawSegs.length,
                atomicSegments: atomicSegs.length,
                crossingsCount: crossingsDetected.length,
                totalConnections: total,
                highConfidenceCount: highCount,
                mediumConfidenceCount: medCount,
                lowConfidenceCount: lowCount,
                undergroundCount: ugCount,
                needsReviewCount,
                unattachedCount: unattachedEquipments.length
            }
        };
    }

    return {
        analyzeTopologyFromVectors,
        detectParallelBundles,
        segmentInteriorIntersection,
        pointToSegmentDist
    };
}));
