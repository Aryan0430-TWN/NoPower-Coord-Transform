/* feeder-schema.js - 變電所與饋線資料結構驗證、命名解析、批次正規化與匯出 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FeederSchema = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const SCHEMA_VERSION = '1.1.0';
    const GRID_CODE_REGEX = /^[A-Z]\d{4}[A-H][A-E]\d{2}(\d{2})?$/;
    const SHEET_CODE_REGEX = /^[A-Z]\d{4}$/;
    const FEEDER_ID_REGEX = /^([A-Z]{2,3})[-_\s]?(\d{1,3}[A-Z]?)$/;

    const EQUIPMENT_TYPES = ['source', 'switch', 'tie_switch', 'transformer', 'junction', 'customer_load', 'feeder_label', 'other'];
    const LINE_TYPES = ['overhead', 'underground', 'busbar', 'unknown'];
    const CONFIDENCE_LEVELS = ['high', 'medium', 'low'];
    const REVIEW_STATUSES = ['auto_high', 'needs_review', 'verified', 'manual', 'rejected'];

    function emptyCustomerStats(source) {
        return {
            lvCustomers: null,
            hvCustomers: null,
            totalCustomers: null,
            dataSource: source || 'unavailable'
        };
    }

    /**
     * 解析饋線命名規則：變電所代號 + 編號，例如 CF54 -> { substationCode: 'CF', feederNumber: '54' }
     */
    function parseFeederCode(feederId, substationsByCode) {
        const cleaned = String(feederId || '').trim().toUpperCase();
        const m = cleaned.match(FEEDER_ID_REGEX);
        if (!m) {
            return {
                raw: cleaned,
                substationCode: null,
                feederNumber: null,
                substation: null,
                displayLabel: cleaned
            };
        }
        const substationCode = m[1];
        const feederNumber = m[2];
        const substation = substationsByCode
            ? (substationsByCode instanceof Map ? substationsByCode.get(substationCode) : substationsByCode[substationCode]) || null
            : null;
        return {
            raw: cleaned,
            substationCode,
            feederNumber,
            substation,
            displayLabel: substation ? `${substation.name} 第${feederNumber}饋線 (${substationCode}${feederNumber})` : `${substationCode}${feederNumber}`
        };
    }

    function validateSubstation(sub) {
        const errors = [];
        if (!sub || typeof sub !== 'object') {
            return { valid: false, errors: ['變電所必須為物件'] };
        }
        if (!sub.code || typeof sub.code !== 'string' || !/^[A-Z]{2,3}$/.test(sub.code.trim().toUpperCase())) {
            errors.push(`變電所代號格式錯誤: ${sub.code}`);
        }
        if (!sub.name || typeof sub.name !== 'string' || !sub.name.trim()) {
            errors.push('變電所缺少 name 欄位');
        }
        if (sub.gridCode !== undefined && sub.gridCode !== null && sub.gridCode !== '') {
            if (!GRID_CODE_REGEX.test(String(sub.gridCode).trim().toUpperCase())) {
                errors.push(`變電所圖號格式錯誤: ${sub.gridCode}`);
            }
        }
        if (sub.customerStats && typeof sub.customerStats === 'object') {
            for (const key of ['lvCustomers', 'hvCustomers', 'totalCustomers']) {
                const v = sub.customerStats[key];
                if (v !== null && v !== undefined && (!Number.isInteger(v) || v < 0)) {
                    errors.push(`變電所 customerStats.${key} 必須為非負整數或 null`);
                }
            }
        }
        return { valid: errors.length === 0, errors };
    }

    function validateEquipment(eq, idx) {
        const errors = [];
        const prefix = `equipments[${idx}]`;
        if (!eq || typeof eq !== 'object') return [`${prefix} 必須為物件`];
        if (!eq.id || typeof eq.id !== 'string') errors.push(`${prefix} 缺少 id`);
        if (!eq.name || typeof eq.name !== 'string') errors.push(`${prefix} 缺少 name`);
        if (!EQUIPMENT_TYPES.includes(eq.type)) errors.push(`${prefix}.type 不合法: ${eq.type}`);
        if (!eq.diagramPos || typeof eq.diagramPos.x !== 'number' || typeof eq.diagramPos.y !== 'number') {
            errors.push(`${prefix}.diagramPos 必須含數值 x, y`);
        }
        if (eq.gridCode && !GRID_CODE_REGEX.test(String(eq.gridCode).trim().toUpperCase())) {
            errors.push(`${prefix}.gridCode 格式錯誤: ${eq.gridCode}`);
        }
        if (eq.geo && (typeof eq.geo.lat !== 'number' || typeof eq.geo.lng !== 'number')) {
            errors.push(`${prefix}.geo 若提供必須含數值 lat, lng`);
        }
        if (eq.customerStats && typeof eq.customerStats === 'object') {
            for (const key of ['lvCustomers', 'hvCustomers', 'totalCustomers']) {
                const v = eq.customerStats[key];
                if (v !== null && v !== undefined && (!Number.isInteger(v) || v < 0)) {
                    errors.push(`${prefix}.customerStats.${key} 必須為非負整數或 null`);
                }
            }
        }
        return errors;
    }

    function validateConnection(conn, idx, eqIds) {
        const errors = [];
        const prefix = `connections[${idx}]`;
        if (!conn || typeof conn !== 'object') return [`${prefix} 必須為物件`];
        if (!conn.id || typeof conn.id !== 'string') errors.push(`${prefix} 缺少 id`);
        if (!conn.from || !eqIds.has(conn.from)) errors.push(`${prefix}.from 指向不存在設備: ${conn.from}`);
        if (!conn.to || !eqIds.has(conn.to)) errors.push(`${prefix}.to 指向不存在設備: ${conn.to}`);
        if (!LINE_TYPES.includes(conn.lineType)) errors.push(`${prefix}.lineType 不合法: ${conn.lineType}`);
        if (!CONFIDENCE_LEVELS.includes(conn.confidence)) errors.push(`${prefix}.confidence 不合法: ${conn.confidence}`);
        if (!REVIEW_STATUSES.includes(conn.reviewStatus)) errors.push(`${prefix}.reviewStatus 不合法: ${conn.reviewStatus}`);
        if (conn.geoPath && conn.geoPath.points !== undefined) {
            if (!Array.isArray(conn.geoPath.points)) {
                errors.push(`${prefix}.geoPath.points 必須為陣列`);
            } else {
                for (let i = 0; i < conn.geoPath.points.length; i++) {
                    const pt = conn.geoPath.points[i];
                    if (!Array.isArray(pt) || pt.length < 2 || typeof pt[0] !== 'number' || typeof pt[1] !== 'number') {
                        errors.push(`${prefix}.geoPath.points[${i}] 必須為 [lat, lng] 數值座標`);
                        break;
                    }
                }
            }
        }
        return errors;
    }

    function validateFeeder(feeder) {
        const errors = [];
        if (!feeder || typeof feeder !== 'object') {
            return { valid: false, errors: ['饋線必須為物件'] };
        }
        if (!feeder.feederId || typeof feeder.feederId !== 'string') {
            errors.push('饋線缺少 feederId');
        }
        if (!feeder.diagram || typeof feeder.diagram.width !== 'number' || typeof feeder.diagram.height !== 'number' ||
            feeder.diagram.width <= 0 || feeder.diagram.height <= 0) {
            errors.push('饋線 diagram 必須含大於 0 的數值 width/height');
        }
        if (!Array.isArray(feeder.equipments)) {
            errors.push('饋線 equipments 必須為陣列');
        }
        if (!Array.isArray(feeder.connections)) {
            errors.push('饋線 connections 必須為陣列');
        }

        const eqIds = new Set();
        if (Array.isArray(feeder.equipments)) {
            feeder.equipments.forEach((eq, i) => {
                errors.push(...validateEquipment(eq, i));
                if (eq && eq.id) {
                    if (eqIds.has(eq.id)) errors.push(`設備 id 重複: ${eq.id}`);
                    eqIds.add(eq.id);
                }
            });
        }
        if (Array.isArray(feeder.connections)) {
            feeder.connections.forEach((conn, i) => {
                errors.push(...validateConnection(conn, i, eqIds));
            });
        }
        if (feeder.geoReference && feeder.geoReference.feederBounds && Array.isArray(feeder.geoReference.feederBounds.gridSheets)) {
            feeder.geoReference.feederBounds.gridSheets.forEach((sh) => {
                if (!SHEET_CODE_REGEX.test(String(sh).trim().toUpperCase())) {
                    errors.push(`gridSheets 圖幅格式錯誤: ${sh}`);
                }
            });
        }
        return { valid: errors.length === 0, errors };
    }

    function validateFeederBundle(bundle) {
        const errors = [];
        if (!bundle || typeof bundle !== 'object') {
            return { valid: false, errors: ['bundle 必須為物件'] };
        }
        if (bundle.kind !== 'feeder-bundle') {
            errors.push(`bundle.kind 應為 "feeder-bundle"，實際為: ${bundle.kind}`);
        }
        if (!Array.isArray(bundle.substations)) {
            errors.push('bundle.substations 必須為陣列');
        } else {
            bundle.substations.forEach((sub, i) => {
                const res = validateSubstation(sub);
                res.errors.forEach(e => errors.push(`substations[${i}]: ${e}`));
            });
        }
        if (!Array.isArray(bundle.feeders)) {
            errors.push('bundle.feeders 必須為陣列');
        } else {
            bundle.feeders.forEach((fd, i) => {
                const res = validateFeeder(fd);
                res.errors.forEach(e => errors.push(`feeders[${i}]: ${e}`));
            });
        }
        return { valid: errors.length === 0, errors };
    }

    function normalizeSubstation(sub) {
        const code = String(sub.code || '').trim().toUpperCase();
        const cs = sub.customerStats || {};
        return {
            kind: 'substation',
            code,
            name: String(sub.name || code).trim(),
            gridCode: sub.gridCode ? String(sub.gridCode).trim().toUpperCase() : null,
            geo: sub.geo || null,
            district: sub.district || '',
            isCrossDistrict: Boolean(sub.isCrossDistrict),
            substationType: sub.substationType || '',
            voltageLevel: sub.voltageLevel || '',
            feederCount: Number.isInteger(sub.feederCount) ? sub.feederCount : null,
            customerStats: {
                lvCustomers: cs.lvCustomers ?? null,
                hvCustomers: cs.hvCustomers ?? null,
                totalCustomers: cs.totalCustomers ?? ((cs.lvCustomers != null || cs.hvCustomers != null)
                    ? (cs.lvCustomers || 0) + (cs.hvCustomers || 0) : null),
                dataSource: cs.dataSource || 'unavailable'
            },
            feederIds: Array.isArray(sub.feederIds) ? [...new Set(sub.feederIds)] : [],
            isSyntheticDemo: Boolean(sub.isSyntheticDemo),
            notes: sub.notes || ''
        };
    }

    function normalizeFeeder(feeder, substationsByCode) {
        const parsed = parseFeederCode(feeder.feederId, substationsByCode);
        const switches = Object.assign({}, feeder.switches || {});
        const equipments = (feeder.equipments || []).map((eq) => {
            const normalState = eq.normalState ?? (eq.type === 'switch' ? 'closed' : (eq.type === 'tie_switch' ? 'open' : null));
            const currentState = eq.currentState ?? switches[eq.switchCode || eq.id] ?? normalState;
            if ((eq.type === 'switch' || eq.type === 'tie_switch') && currentState) {
                switches[eq.switchCode || eq.id] = currentState;
            }
            const cs = eq.customerStats || {};
            return {
                id: eq.id,
                name: eq.name,
                type: eq.type || 'other',
                gridCode: eq.gridCode ? String(eq.gridCode).trim().toUpperCase() : null,
                switchCode: eq.switchCode || null,
                address: eq.address || null,
                capacityKw: typeof eq.capacityKw === 'number' ? eq.capacityKw : null,
                spec: eq.spec || null,
                tieFeeder: eq.tieFeeder || null,
                starred: Boolean(eq.starred),
                diagramPos: {
                    x: Number(eq.diagramPos?.x || 0),
                    y: Number(eq.diagramPos?.y || 0),
                    bbox: eq.diagramPos?.bbox || null
                },
                geo: eq.geo || null,
                normalState,
                currentState,
                customerStats: {
                    lvCustomers: cs.lvCustomers ?? null,
                    hvCustomers: cs.hvCustomers ?? null,
                    totalCustomers: cs.totalCustomers ?? ((cs.lvCustomers != null || cs.hvCustomers != null)
                        ? (cs.lvCustomers || 0) + (cs.hvCustomers || 0) : null),
                    dataSource: cs.dataSource || 'unavailable'
                },
                notes: eq.notes || ''
            };
        });

        const connections = (feeder.connections || []).map((conn) => ({
            id: conn.id,
            from: conn.from,
            to: conn.to,
            lineType: conn.lineType || 'unknown',
            confidence: conn.confidence || 'low',
            confidenceScore: typeof conn.confidenceScore === 'number' ? conn.confidenceScore : null,
            reviewStatus: conn.reviewStatus || (conn.confidence === 'high' ? 'auto_high' : 'needs_review'),
            reasons: Array.isArray(conn.reasons) ? conn.reasons : [],
            polyline: Array.isArray(conn.polyline) ? conn.polyline : [],
            geoPath: conn.geoPath || null
        }));

        const geoRef = feeder.geoReference || {};
        return {
            schemaVersion: feeder.schemaVersion || SCHEMA_VERSION,
            kind: 'feeder',
            feederId: parsed.raw || String(feeder.feederId || '').trim().toUpperCase(),
            substationCode: feeder.substationCode || parsed.substationCode || null,
            feederNumber: feeder.feederNumber || parsed.feederNumber || null,
            name: feeder.name || parsed.displayLabel,
            district: feeder.district || '',
            isSyntheticDemo: Boolean(feeder.isSyntheticDemo),
            diagram: {
                fileRef: feeder.diagram?.fileRef || null,
                pdfRef: feeder.diagram?.pdfRef || null,
                fallbackSvgRef: feeder.diagram?.fallbackSvgRef || null,
                mimeType: feeder.diagram?.mimeType || 'image/svg+xml',
                page: feeder.diagram?.page || 1,
                width: Number(feeder.diagram?.width || 1200),
                height: Number(feeder.diagram?.height || 800),
                coordOrigin: 'top-left',
                sourceType: feeder.diagram?.sourceType || 'manual_schema'
            },
            geoReference: {
                feederBounds: {
                    sw: geoRef.feederBounds?.sw || null,
                    ne: geoRef.feederBounds?.ne || null,
                    gridSheets: Array.isArray(geoRef.feederBounds?.gridSheets)
                        ? geoRef.feederBounds.gridSheets.map(s => String(s).trim().toUpperCase())
                        : []
                },
                screenshotCalibration: {
                    imageRef: geoRef.screenshotCalibration?.imageRef || null,
                    imageWidth: geoRef.screenshotCalibration?.imageWidth || null,
                    imageHeight: geoRef.screenshotCalibration?.imageHeight || null,
                    method: geoRef.screenshotCalibration?.method || 'none',
                    gridControlPoints: Array.isArray(geoRef.screenshotCalibration?.gridControlPoints)
                        ? geoRef.screenshotCalibration.gridControlPoints : [],
                    transformMatrix: geoRef.screenshotCalibration?.transformMatrix || null,
                    rmseMeters: geoRef.screenshotCalibration?.rmseMeters ?? null
                }
            },
            equipments,
            connections,
            switches,
            topologyStats: feeder.topologyStats || {}
        };
    }

    /**
     * 統一正規化單一饋線、批次 bundle、或純變電所清單陣列/物件
     */
    function normalizeFeederDataset(input) {
        if (!input || typeof input !== 'object') {
            throw new Error('無效的輸入資料：預期 JSON 物件或陣列');
        }
        let rawSubs = [];
        let rawFeeders = [];
        let isSyntheticDemo = Boolean(input.isSyntheticDemo);

        if (Array.isArray(input)) {
            if (input.every(x => x && (x.kind === 'substation' || (x.code && !x.feederId)))) {
                rawSubs = input;
            } else {
                rawFeeders = input;
            }
        } else if (input.kind === 'feeder-bundle' || Array.isArray(input.feeders) || Array.isArray(input.substations)) {
            rawSubs = Array.isArray(input.substations) ? input.substations : [];
            rawFeeders = Array.isArray(input.feeders) ? input.feeders : [];
        } else if (input.kind === 'substation' || (input.code && !input.feederId)) {
            rawSubs = [input];
        } else if (input.feederId) {
            rawFeeders = [input];
        } else {
            throw new Error('無法辨識的 JSON 格式：請提供 Feeder、FeederBundle 或 Substation 清單');
        }

        const substations = rawSubs.map(normalizeSubstation);
        const subMap = new Map();
        substations.forEach(s => subMap.set(s.code, s));

        const feeders = rawFeeders.map(f => {
            const nf = normalizeFeeder(f, subMap);
            if (nf.isSyntheticDemo) isSyntheticDemo = true;
            if (nf.substationCode) {
                let parent = subMap.get(nf.substationCode);
                if (!parent) {
                    parent = normalizeSubstation({
                        code: nf.substationCode,
                        name: `${nf.substationCode} 變電所（未提供清單）`,
                        isSyntheticDemo: nf.isSyntheticDemo
                    });
                    substations.push(parent);
                    subMap.set(parent.code, parent);
                }
                if (!parent.feederIds.includes(nf.feederId)) {
                    parent.feederIds.push(nf.feederId);
                }
            }
            return nf;
        });

        return {
            schemaVersion: SCHEMA_VERSION,
            kind: 'feeder-bundle',
            exportedAt: input.exportedAt || new Date().toISOString(),
            isSyntheticDemo,
            substations,
            feeders
        };
    }

    function exportFeederBundle(dataset) {
        const normalized = normalizeFeederDataset(dataset);
        return JSON.stringify(normalized, null, 2);
    }

    return {
        SCHEMA_VERSION,
        GRID_CODE_REGEX,
        SHEET_CODE_REGEX,
        EQUIPMENT_TYPES,
        LINE_TYPES,
        CONFIDENCE_LEVELS,
        REVIEW_STATUSES,
        emptyCustomerStats,
        parseFeederCode,
        validateSubstation,
        validateFeeder,
        validateFeederBundle,
        normalizeSubstation,
        normalizeFeeder,
        normalizeFeederDataset,
        exportFeederBundle
    };
}));
