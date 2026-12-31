/* outage-simulator.js - 開關狀態模擬與下游停電範圍/影響戶數預留計算 (UMD) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FeederOutageSimulator = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    function runBfs(startIds, adj, switchStates, blockedEdgePredicate) {
        const visited = new Set();
        const queue = [];
        for (const id of startIds) {
            if (!visited.has(id)) {
                visited.add(id);
                queue.push(id);
            }
        }
        while (queue.length > 0) {
            const cur = queue.shift();
            // 若當前節點為斷開（open）之開關，電流無法通過它繼續往下游傳遞
            if (switchStates.get(cur) === 'open') continue;
            const neighbors = adj.get(cur) || [];
            for (const item of neighbors) {
                if (blockedEdgePredicate && blockedEdgePredicate(item.conn)) continue;
                if (!visited.has(item.to)) {
                    visited.add(item.to);
                    queue.push(item.to);
                }
            }
        }
        return visited;
    }

    /**
     * 模擬饋線開關狀態與下游停電範圍
     * @param {Object} feeder 饋線資料物件
     * @param {Object} switchOverrides 覆寫開關狀態 { [eqIdOrSwitchCode]: 'open' | 'closed' }
     * @param {Object} options { includeUnverifiedEdges: true }
     */
    function simulateOutage(feeder, switchOverrides, options) {
        const opts = options || {};
        const includeUnverifiedEdges = opts.includeUnverifiedEdges !== false;
        const overrides = switchOverrides || {};
        const equipments = feeder?.equipments || [];
        const connections = (feeder?.connections || []).filter(c => c.reviewStatus !== 'rejected');

        const eqMap = new Map(equipments.map(eq => [eq.id, eq]));
        const switchStates = new Map();
        const primarySources = [];
        const closedTieSources = [];
        const openSwitches = [];

        for (const eq of equipments) {
            if (eq.type === 'source') primarySources.push(eq.id);
            if (eq.type === 'switch' || eq.type === 'tie_switch') {
                const keyCode = eq.switchCode || eq.id;
                const state = overrides[eq.id] ?? overrides[keyCode] ?? eq.currentState ?? eq.normalState ?? (eq.type === 'tie_switch' ? 'open' : 'closed');
                switchStates.set(eq.id, state);
                if (state === 'open') openSwitches.push(eq.id);
                if (eq.type === 'tie_switch' && state === 'closed') {
                    closedTieSources.push(eq.id);
                }
            }
        }

        const adj = new Map();
        for (const eq of equipments) adj.set(eq.id, []);
        for (const conn of connections) {
            if (!eqMap.has(conn.from) || !eqMap.has(conn.to)) continue;
            adj.get(conn.from).push({ to: conn.to, conn });
            adj.get(conn.to).push({ to: conn.from, conn });
        }

        const isUnverified = (conn) => conn.reviewStatus === 'needs_review' || conn.confidence === 'low';
        const edgeFilter = includeUnverifiedEdges ? null : (conn) => isUnverified(conn);

        const primaryReachable = runBfs(primarySources, adj, switchStates, edgeFilter);
        const tieReachable = runBfs(closedTieSources, adj, switchStates, edgeFilter);

        // 聯絡開關與主電源若同時導通到同一個節點，發出並聯/環路警示
        const parallelTieWarning = closedTieSources.some(tid => primaryReachable.has(tid) && (
            (adj.get(tid) || []).some(n => primaryReachable.has(n.to))
        ));

        // 輔助 BFS：永遠排除待校正/低信心邊，用來標記哪些設備的供電狀態依賴未驗證拓樸
        const strictPrimary = runBfs(primarySources, adj, switchStates, (c) => isUnverified(c));
        const strictTie = runBfs(closedTieSources, adj, switchStates, (c) => isUnverified(c));

        const nodeStates = {};
        const affectedEquipments = [];
        const backfedEquipments = [];
        let affectedStarredCount = 0;
        let affectedCapacityKw = 0;
        let lvSum = 0, hvSum = 0, totalCustSum = 0, custCoverageCount = 0;

        for (const eq of equipments) {
            const id = eq.id;
            const swState = switchStates.get(id) || null;
            let state;
            if (eq.type === 'source') {
                state = 'energized';
            } else if (primaryReachable.has(id)) {
                state = 'energized';
            } else if (tieReachable.has(id) || (eq.type === 'tie_switch' && swState === 'closed')) {
                state = 'backfed';
                backfedEquipments.push(eq);
            } else {
                state = 'de_energized';
                affectedEquipments.push(eq);
                if (eq.starred) affectedStarredCount++;
                if (typeof eq.capacityKw === 'number') affectedCapacityKw += eq.capacityKw;
                const cs = eq.customerStats || {};
                const hasLv = typeof cs.lvCustomers === 'number';
                const hasHv = typeof cs.hvCustomers === 'number';
                const hasTot = typeof cs.totalCustomers === 'number';
                if (hasLv || hasHv || hasTot) {
                    custCoverageCount++;
                    lvSum += hasLv ? cs.lvCustomers : 0;
                    hvSum += hasHv ? cs.hvCustomers : 0;
                    totalCustSum += hasTot ? cs.totalCustomers : ((hasLv ? cs.lvCustomers : 0) + (hasHv ? cs.hvCustomers : 0));
                }
            }

            const strictState = (eq.type === 'source' || strictPrimary.has(id))
                ? 'energized'
                : (strictTie.has(id) || (eq.type === 'tie_switch' && swState === 'closed') ? 'backfed' : 'de_energized');

            const uncertainTopology = includeUnverifiedEdges
                ? (state !== strictState)
                : (state === 'de_energized' && connections.some(c => isUnverified(c) && (c.from === id || c.to === id)));

            nodeStates[id] = {
                state,
                switchState: swState,
                uncertainTopology
            };
        }

        const edgeStates = {};
        for (const conn of connections) {
            const a = nodeStates[conn.from]?.state || 'de_energized';
            const b = nodeStates[conn.to]?.state || 'de_energized';
            const aSw = switchStates.get(conn.from);
            const bSw = switchStates.get(conn.to);
            let state = 'de_energized';
            if (a === 'energized' && b === 'energized' && aSw !== 'open' && bSw !== 'open') state = 'energized';
            else if ((a === 'backfed' || b === 'backfed') && a !== 'de_energized' && b !== 'de_energized' && aSw !== 'open' && bSw !== 'open') state = 'backfed';
            else if ((a === 'energized' && b === 'energized') && (aSw === 'open' || bSw === 'open')) state = 'energized';
            edgeStates[conn.id] = {
                state,
                uncertainTopology: isUnverified(conn)
            };
        }

        const hasCustomerData = custCoverageCount > 0;
        const customerImpact = {
            lvCustomers: hasCustomerData ? lvSum : null,
            hvCustomers: hasCustomerData ? hvSum : null,
            totalCustomers: hasCustomerData ? totalCustSum : null,
            hasData: hasCustomerData,
            coverageCount: custCoverageCount,
            displaySummary: hasCustomerData
                ? `${totalCustSum} 戶（低壓 ${lvSum} / 高壓 ${hvSum}），影響設備 ${affectedEquipments.length} 台`
                : `影響設備 ${affectedEquipments.length} 台（尚無用戶數資料）`
        };

        return {
            nodeStates,
            edgeStates,
            openSwitches,
            closedTieSwitches: closedTieSources,
            parallelTieWarning,
            affectedEquipments,
            backfedEquipments,
            affectedEquipmentCount: affectedEquipments.length,
            backfedEquipmentCount: backfedEquipments.length,
            affectedStarredCount,
            affectedCapacityKw: Number(affectedCapacityKw.toFixed(1)),
            customerImpact,
            includeUnverifiedEdges
        };
    }

    return {
        simulateOutage
    };
}));
