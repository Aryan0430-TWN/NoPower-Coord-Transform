/* app.js - NoPower 饋線簡圖原型主控制器 */
(function () {
    'use strict';

    const Schema = window.FeederSchema;
    const Georef = window.FeederGridGeoref;
    const PdfExt = window.FeederPdfExtractor;
    const Topo = window.FeederTopologyAnalyzer;
    const Sim = window.FeederOutageSimulator;
    const Loader = window.FeederPrivateLoader;
    const PanZoomMod = window.FeederPanZoom;

    const state = {
        dataset: null,
        activeFeederId: null,
        selectedEqId: null,
        switchOverrides: {},
        includeUnverifiedEdges: true,
        topoFilter: 'all',
        simResult: null,
        geoAlign: null,
        panZoom: null,
        diagramAssets: new Map(), // filename -> { kind, url/file }
        // Screenshot calibration
        calibImg: null,
        calibGcps: [],
        calibResult: null,
        calibMode: 'gcp',
        tracePixels: [],
        toastTimer: null
    };

    const $ = (id) => document.getElementById(id);

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, (c) => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
        ));
    }

    function showToast(msg) {
        const el = $('toast');
        if (!el) return;
        el.textContent = msg;
        el.classList.remove('hidden');
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
    }

    function copyText(text, label) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => showToast(`已複製${label}：${text}`)).catch(() => fallbackCopy(text, label));
        } else {
            fallbackCopy(text, label);
        }
    }

    function fallbackCopy(text, label) {
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            showToast(`已複製${label}：${text}`);
        } catch (e) {
            showToast(`請手動複製${label}：${text}`);
        }
    }

    function getSubstationsMap() {
        const map = new Map();
        (state.dataset?.substations || []).forEach(s => map.set(s.code, s));
        return map;
    }

    function getActiveFeeder() {
        if (!state.dataset || !state.dataset.feeders.length) return null;
        return state.dataset.feeders.find(f => f.feederId === state.activeFeederId) || state.dataset.feeders[0];
    }

    function recomputeAndRenderAll(fitViewer) {
        const feeder = getActiveFeeder();
        if (!feeder) return;
        state.activeFeederId = feeder.feederId;
        const subMap = getSubstationsMap();

        // Geo alignment
        state.geoAlign = Georef.alignFeederEquipmentToGeo(feeder, subMap);
        // Merge auto-resolved geo back for map URLs
        feeder.equipments = state.geoAlign.equipments;

        // Outage simulation
        state.simResult = Sim.simulateOutage(feeder, state.switchOverrides, {
            includeUnverifiedEdges: state.includeUnverifiedEdges
        });

        renderHeader(feeder, subMap);
        renderViewer(feeder, Boolean(fitViewer));
        renderGeoView(feeder, subMap);
        renderTopologyPanel(feeder);
        renderSimulationPanel(feeder);
        if (state.selectedEqId) {
            const eq = feeder.equipments.find(e => e.id === state.selectedEqId);
            if (eq) openInfoSheet(eq, feeder);
            else closeInfoSheet();
        }
    }

    function renderHeader(feeder, subMap) {
        const sub = feeder.substationCode ? subMap.get(feeder.substationCode) : null;
        const subtitle = $('substationSubtitle');
        if (subtitle) {
            const subLabel = sub ? `${sub.code} ${sub.name}${sub.gridCode ? ` (${sub.gridCode})` : ''}` : (feeder.substationCode || '未指定變電所');
            subtitle.textContent = `${subLabel} · ${feeder.feederId}`;
        }
        const badge = $('demoBadge');
        if (badge) {
            if (feeder.isSyntheticDemo) {
                badge.textContent = '示範假資料';
                badge.className = 'badge badge-warn';
            } else {
                badge.textContent = '私人載入';
                badge.className = 'badge badge-accent';
            }
        }
        const sel = $('feederSelect');
        if (sel) {
            sel.innerHTML = (state.dataset?.feeders || []).map(f =>
                `<option value="${esc(f.feederId)}"${f.feederId === feeder.feederId ? ' selected' : ''}>${esc(f.feederId)}</option>`
            ).join('');
        }
    }

    function stateColor(edgeState, isUg) {
        if (edgeState === 'de_energized') return '#f43f5e';
        if (edgeState === 'backfed') return '#38bdf8';
        return isUg ? '#c084fc' : '#22c55e';
    }

    function renderViewer(feeder, fitViewer) {
        const w = feeder.diagram.width || 1200;
        const h = feeder.diagram.height || 760;
        const baseLayer = $('diagramBaseLayer');
        const pdfCanvas = $('diagramPdfCanvas');
        const overlaySvg = $('diagramOverlaySvg');
        const hotspotLayer = $('hotspotLayer');

        overlaySvg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        overlaySvg.setAttribute('width', String(w));
        overlaySvg.setAttribute('height', String(h));
        hotspotLayer.style.width = `${w}px`;
        hotspotLayer.style.height = `${h}px`;

        const ref = feeder.diagram.fileRef;
        const asset = ref ? state.diagramAssets.get(ref) : null;

        if (asset && asset.kind === 'pdf') {
            baseLayer.innerHTML = '';
            pdfCanvas.classList.remove('hidden');
            // Canvas already rendered when PDF imported
        } else {
            pdfCanvas.classList.add('hidden');
            const imgSrc = asset && asset.url
                ? asset.url
                : (ref && ref.toLowerCase().endsWith('.svg')
                    ? (ref.includes('/') ? ref : (feeder.isSyntheticDemo ? `data/${ref}` : ''))
                    : (feeder.isSyntheticDemo ? 'data/demo-cf54-synthetic.svg' : ''));
            if (imgSrc) {
                baseLayer.innerHTML = `<img src="${esc(imgSrc)}" width="${w}" height="${h}" alt="${esc(feeder.feederId)} 饋線簡圖">`;
            } else {
                baseLayer.innerHTML = `<div style="width:${w}px;height:${h}px;background:#101419;border:1px solid #334155;"></div>`;
            }
        }

        // Draw dynamic state overlay lines
        const eqMap = new Map(feeder.equipments.map(e => [e.id, e]));
        const linesHtml = feeder.connections
            .filter(c => c.reviewStatus !== 'rejected')
            .map(c => {
                const es = state.simResult.edgeStates[c.id] || { state: 'energized' };
                const isUg = c.lineType === 'underground';
                const col = stateColor(es.state, isUg);
                let pts = c.polyline;
                if (!Array.isArray(pts) || pts.length < 2) {
                    const a = eqMap.get(c.from), b = eqMap.get(c.to);
                    if (a && b) pts = [[a.diagramPos.x, a.diagramPos.y], [b.diagramPos.x, b.diagramPos.y]];
                }
                if (!pts || pts.length < 2) return '';
                const d = pts.map(p => `${p[0]},${p[1]}`).join(' ');
                const dash = isUg ? '10 6' : (c.reviewStatus === 'needs_review' ? '6 4' : '');
                return `<polyline points="${d}" fill="none" stroke="${col}" stroke-width="${c.confidence === 'low' ? 5 : 4.5}" stroke-linecap="round" stroke-linejoin="round"${dash ? ` stroke-dasharray="${dash}"` : ''} opacity="0.86"/>`;
            }).join('');
        overlaySvg.innerHTML = linesHtml;

        // Hotspots
        hotspotLayer.innerHTML = feeder.equipments.map(eq => {
            const ns = state.simResult.nodeStates[eq.id] || { state: 'energized', switchState: null, uncertainTopology: false };
            const classes = [
                'hotspot-btn',
                `state-${ns.state}`,
                eq.id === state.selectedEqId ? 'is-selected' : '',
                ns.switchState === 'open' ? 'is-open' : '',
                ns.uncertainTopology ? 'is-uncertain' : ''
            ].filter(Boolean).join(' ');
            const label = eq.switchCode || (eq.starred ? `★ ${eq.name.slice(0, 10)}` : (eq.gridCode ? eq.gridCode : eq.id));
            const sub = ns.switchState ? (ns.switchState === 'open' ? '開' : '閉') : '';
            return `<button type="button" class="${classes}" data-eq-id="${esc(eq.id)}" style="left:${eq.diagramPos.x}px;top:${eq.diagramPos.y}px;" title="${esc(eq.name)}">${esc(label)}${sub ? ` [${sub}]` : ''}</button>`;
        }).join('');

        // Impact Pill
        const pill = $('impactSummaryPill');
        if (pill && state.simResult) {
            const aff = state.simResult.affectedEquipmentCount;
            const bf = state.simResult.backfedEquipmentCount;
            if (aff > 0) {
                pill.textContent = `⚠️ 停電影響 ${aff} 台設備${bf ? ` · 轉供 ${bf} 台` : ''} · 點看明細`;
                pill.classList.add('has-outage');
            } else {
                pill.textContent = `✅ 正常供電 · ${bf ? `轉供 ${bf} 台 · ` : ''}0 台受影響`;
                pill.classList.remove('has-outage');
            }
        }

        if (state.panZoom) {
            state.panZoom.setContentSize(w, h);
            if (fitViewer) state.panZoom.fitToViewport(20);
        }
    }

    function openInfoSheet(eq, feeder) {
        state.selectedEqId = eq.id;
        const sheet = $('infoSheet');
        const ns = state.simResult?.nodeStates[eq.id] || { state: 'energized', switchState: null, uncertainTopology: false };
        const stateLabel = ns.state === 'energized' ? '供電中' : (ns.state === 'backfed' ? '轉供中' : '停電影響');
        const stateClass = ns.state === 'energized' ? 'badge-ok' : (ns.state === 'backfed' ? 'badge-accent' : 'badge-danger');

        $('sheetBadges').innerHTML = [
            `<span class="badge ${stateClass}">${stateLabel}</span>`,
            `<span class="badge">${esc(eq.type)}</span>`,
            eq.starred ? `<span class="badge badge-warn">★ 標記</span>` : '',
            ns.uncertainTopology ? `<span class="badge badge-ug">拓樸待校正</span>` : ''
        ].filter(Boolean).join('');

        $('sheetTitle').textContent = eq.name;

        const geoLine = eq.geo
            ? `<span class="mono">${eq.geo.lat.toFixed(6)}, ${eq.geo.lng.toFixed(6)}</span> (來源: ${esc(eq.geo.source || 'auto')})`
            : '尚未對位真實座標';
        const cs = eq.customerStats || {};
        const custLine = (cs.totalCustomers != null || cs.lvCustomers != null || cs.hvCustomers != null)
            ? `總計 ${cs.totalCustomers ?? '-'} 戶（低壓 ${cs.lvCustomers ?? '-'} / 高壓 ${cs.hvCustomers ?? '-'}）`
            : '尚無用戶數資料（欄位已預留）';

        $('sheetBody').innerHTML = `
            <div><b>圖號：</b><span class="mono">${esc(eq.gridCode || '—')}</span></div>
            <div><b>開關編號：</b><span class="mono">${esc(eq.switchCode || '—')}</span>${ns.switchState ? `（目前：<b>${ns.switchState === 'open' ? '斷開 OPEN' : '投入 CLOSED'}</b>）` : ''}</div>
            <div><b>地址：</b>${esc(eq.address || '—')}</div>
            <div><b>容量/規格：</b>${eq.capacityKw != null ? `${eq.capacityKw} KW ` : ''}${esc(eq.spec || '—')}</div>
            <div><b>地理座標：</b>${geoLine}</div>
            <div><b>用戶數：</b>${esc(custLine)}</div>
            ${eq.notes ? `<div><b>備註：</b>${esc(eq.notes)}</div>` : ''}
        `;

        const mapUrl = Loader.buildNoPowerMapUrl(eq, feeder, '../index.html');
        const tpcUrl = Loader.buildTpcToMapUrl();
        const isSwitch = eq.type === 'switch' || eq.type === 'tie_switch';
        const nextSwState = ns.switchState === 'open' ? 'closed' : 'open';

        $('sheetActions').innerHTML = `
            <a href="${esc(mapUrl)}" target="_blank" rel="noopener" class="pill-btn pill-accent">📍 在地圖定位</a>
            ${eq.gridCode ? `<button type="button" class="pill-btn" id="btnSheetTpc" data-grid="${esc(eq.gridCode)}" data-url="${esc(tpcUrl)}">⚡ 複製圖號並開 TPCToMap ↗</button>` : ''}
            ${isSwitch ? `<button type="button" class="pill-btn" id="btnSheetToggleSw" data-eq="${esc(eq.id)}" data-next="${nextSwState}">${nextSwState === 'open' ? '切換為 斷開 (OPEN)' : '切換為 投入 (CLOSED)'}</button>` : ''}
        `;

        const btnTpc = $('btnSheetTpc');
        if (btnTpc) {
            btnTpc.addEventListener('click', () => {
                copyText(btnTpc.dataset.grid, '台電圖號');
                window.open(btnTpc.dataset.url, '_blank', 'noopener,noreferrer');
            });
        }
        const btnSw = $('btnSheetToggleSw');
        if (btnSw) {
            btnSw.addEventListener('click', () => {
                state.switchOverrides[btnSw.dataset.eq] = btnSw.dataset.next;
                recomputeAndRenderAll(false);
                showToast(`已切換開關 ${eq.switchCode || eq.id} → ${btnSw.dataset.next === 'open' ? '斷開' : '投入'}`);
            });
        }

        sheet.classList.remove('hidden');
        // Refresh highlight
        document.querySelectorAll('.hotspot-btn').forEach(b => b.classList.toggle('is-selected', b.dataset.eqId === eq.id));
    }

    function closeInfoSheet() {
        state.selectedEqId = null;
        $('infoSheet').classList.add('hidden');
        document.querySelectorAll('.hotspot-btn').forEach(b => b.classList.remove('is-selected'));
    }

    function renderGeoView(feeder, subMap) {
        const align = state.geoAlign;
        if (!align) return;
        $('geoAlignStats').textContent = `對位 ${align.stats.alignedCount}/${align.stats.totalEquipments} · 折線 ${align.stats.geoPathCount}/${align.stats.totalConnections}`;

        // Populate GCP sheet selector
        const sheetSel = $('gcpSheetSelect');
        if (sheetSel) {
            const cur = sheetSel.value;
            sheetSel.innerHTML = align.sheets.map(s => `<option value="${esc(s.sheetCode)}">${esc(s.sheetCode)}</option>`).join('');
            if (cur && align.sheets.some(s => s.sheetCode === cur)) sheetSel.value = cur;
        }
        // Populate trace connection selector
        const traceSel = $('traceConnSelect');
        if (traceSel) {
            const cur = traceSel.value;
            traceSel.innerHTML = feeder.connections.map(c =>
                `<option value="${esc(c.id)}">${esc(c.from)} → ${esc(c.to)} (${c.lineType === 'underground' ? '地下' : '架空'})</option>`
            ).join('');
            if (cur) traceSel.value = cur;
        }

        // Compute TWD67 bounding box across all grid sheets
        const svg = $('geoMapSvg');
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const sh of align.sheets) {
            minX = Math.min(minX, sh.twd67Bounds.minX);
            maxX = Math.max(maxX, sh.twd67Bounds.maxX);
            minY = Math.min(minY, sh.twd67Bounds.minY);
            maxY = Math.max(maxY, sh.twd67Bounds.maxY);
        }
        if (!Number.isFinite(minX)) {
            svg.innerHTML = `<text x="450" y="260" text-anchor="middle" fill="#94a3b8" font-size="16">尚無可對位圖號格線資料</text>`;
            return;
        }
        const padM = 240;
        minX -= padM; maxX += padM; minY -= padM; maxY += padM;
        const W = 900, H = 520;
        const scale = Math.min(W / (maxX - minX), H / (maxY - minY));
        const offX = (W - (maxX - minX) * scale) / 2;
        const offY = (H - (maxY - minY) * scale) / 2;
        const proj = (tx, ty) => [offX + (tx - minX) * scale, H - (offY + (ty - minY) * scale)];
        const projWgs = (lat, lng) => {
            const t67 = Georef.wgs84ToTwd67(lat, lng);
            return proj(t67[0], t67[1]);
        };

        let html = `<rect width="${W}" height="${H}" fill="#0d1218"/>`;

        // Red Taipower grid sheets (800m × 500m)
        for (const sh of align.sheets) {
            const b = sh.twd67Bounds;
            const [x1, y1] = proj(b.minX, b.maxY);
            const [x2, y2] = proj(b.maxX, b.minY);
            html += `<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${(x2 - x1).toFixed(1)}" height="${(y2 - y1).toFixed(1)}" fill="rgba(239,68,68,0.06)" stroke="#ef4444" stroke-width="1.5"/>`;
            html += `<text x="${(x1 + 6).toFixed(1)}" y="${(y1 + 16).toFixed(1)}" fill="#fca5a5" font-size="12" font-family="JetBrains Mono, monospace" font-weight="700">${esc(sh.sheetCode)}</text>`;
        }

        // Yellow feeder extent box
        const fb = feeder.geoReference?.feederBounds;
        if (fb?.sw && fb?.ne) {
            const [fx1, fy1] = projWgs(fb.ne.lat, fb.sw.lng);
            const [fx2, fy2] = projWgs(fb.sw.lat, fb.ne.lng);
            html += `<rect x="${fx1.toFixed(1)}" y="${fy1.toFixed(1)}" width="${Math.max(10, fx2 - fx1).toFixed(1)}" height="${Math.max(10, fy2 - fy1).toFixed(1)}" fill="rgba(250,204,21,0.04)" stroke="#facc15" stroke-width="2" stroke-dasharray="8 5"/>`;
        }

        // Purple / outage-colored geoPath polylines
        for (const conn of feeder.connections) {
            if (conn.reviewStatus === 'rejected') continue;
            const es = state.simResult?.edgeStates[conn.id] || { state: 'energized' };
            const isUg = conn.lineType === 'underground' || conn.geoPath?.isUndergroundRoute;
            const col = es.state === 'de_energized' ? '#f43f5e' : (es.state === 'backfed' ? '#38bdf8' : (isUg ? '#a855f7' : '#c084fc'));
            if (conn.geoPath && Array.isArray(conn.geoPath.points) && conn.geoPath.points.length >= 2) {
                const d = conn.geoPath.points.map(p => {
                    const [px, py] = projWgs(p[0], p[1]);
                    return `${px.toFixed(1)},${py.toFixed(1)}`;
                }).join(' ');
                html += `<polyline points="${d}" fill="none" stroke="${col}" stroke-width="${isUg ? 4 : 3}" stroke-linecap="round" stroke-linejoin="round"${isUg ? ' stroke-dasharray="8 5"' : ''}/>`;
            }
        }

        // Equipment pins
        for (const eq of align.equipments) {
            if (!eq.geo) continue;
            const [px, py] = projWgs(eq.geo.lat, eq.geo.lng);
            const ns = state.simResult?.nodeStates[eq.id] || { state: 'energized' };
            const fill = eq.type === 'source' ? '#b8f33b' : (ns.state === 'de_energized' ? '#f43f5e' : (ns.state === 'backfed' ? '#38bdf8' : '#22c55e'));
            const r = eq.id === state.selectedEqId ? 9 : (eq.type === 'source' ? 8 : 6);
            html += `<g class="geo-eq-pin" data-eq-id="${esc(eq.id)}" style="cursor:pointer;">
                <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${r}" fill="${fill}" stroke="#0f1419" stroke-width="2"/>
                <text x="${(px + 9).toFixed(1)}" y="${(py + 4).toFixed(1)}" fill="#f8fafc" font-size="10.5" font-weight="700">${esc(eq.switchCode || (eq.starred ? '★ ' : '') + (eq.gridCode || eq.id))}</text>
            </g>`;
        }

        svg.innerHTML = html;
        svg.querySelectorAll('.geo-eq-pin').forEach(g => {
            g.addEventListener('click', () => {
                const eq = feeder.equipments.find(e => e.id === g.dataset.eqId);
                if (eq) openInfoSheet(eq, feeder);
            });
        });
    }

    function renderTopologyPanel(feeder) {
        const conns = feeder.connections || [];
        const active = conns.filter(c => c.reviewStatus !== 'rejected');
        const needsReview = active.filter(c => c.reviewStatus === 'needs_review').length;
        const low = active.filter(c => c.confidence === 'low').length;
        const ug = active.filter(c => c.lineType === 'underground').length;
        const verified = active.filter(c => c.reviewStatus === 'verified' || c.reviewStatus === 'manual').length;

        $('topoMetrics').innerHTML = `
            <div class="metric-box"><div class="metric-val">${active.length}</div><div class="metric-lbl">有效連線數</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--warn)">${needsReview}</div><div class="metric-lbl">待人工校正</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--ug)">${ug}</div><div class="metric-lbl">地下高壓線</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--deenergized)">${low}</div><div class="metric-lbl">低信心標記</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--energized)">${verified}</div><div class="metric-lbl">已人工確認</div></div>
        `;

        // Manual edge selects
        const eqOpts = feeder.equipments.map(eq => `<option value="${esc(eq.id)}">${esc(eq.switchCode || eq.id)} (${esc(eq.name.slice(0, 8))})</option>`).join('');
        $('manualFrom').innerHTML = eqOpts;
        $('manualTo').innerHTML = eqOpts;
        if (feeder.equipments.length > 1) $('manualTo').selectedIndex = 1;

        const filtered = conns.filter(c => {
            if (state.topoFilter === 'all') return true;
            if (state.topoFilter === 'needs_review') return c.reviewStatus === 'needs_review';
            if (state.topoFilter === 'low') return c.confidence === 'low';
            if (state.topoFilter === 'verified') return c.reviewStatus === 'verified' || c.reviewStatus === 'manual';
            if (state.topoFilter === 'underground') return c.lineType === 'underground';
            return true;
        });

        $('connectionList').innerHTML = filtered.map(c => {
            const cls = [
                'list-item',
                c.confidence === 'low' ? 'is-low' : (c.reviewStatus === 'needs_review' ? 'is-review' : '')
            ].join(' ');
            const confBadge = c.confidence === 'low' ? 'badge-ug' : (c.confidence === 'medium' ? 'badge-warn' : 'badge-ok');
            const reasonsHtml = (c.reasons || []).map(r => `<span class="badge">${esc(r)}</span>`).join('');
            return `<div class="${cls}">
                <div>
                    <div class="item-title">${esc(c.from)} ↔ ${esc(c.to)} <span class="badge ${confBadge}">${esc(c.confidence)} ${c.confidenceScore != null ? Math.round(c.confidenceScore * 100) + '%' : ''}</span></div>
                    <div class="item-meta">類型：${c.lineType === 'underground' ? '地下高壓線' : (c.lineType === 'overhead' ? '架空線' : c.lineType)} · 狀態：${esc(c.reviewStatus)} · 地理折線：${c.geoPath?.points?.length ? `${c.geoPath.points.length} 點` : '無'}</div>
                    <div class="item-badges">${reasonsHtml}</div>
                </div>
                <div class="row-actions">
                    ${c.reviewStatus !== 'verified' && c.reviewStatus !== 'rejected' ? `<button type="button" class="pill-btn js-conn-verify" data-id="${esc(c.id)}">✓ 確認</button>` : ''}
                    ${c.reviewStatus !== 'rejected' ? `<button type="button" class="pill-btn js-conn-reject" data-id="${esc(c.id)}">✕ 刪除</button>` : `<button type="button" class="pill-btn js-conn-restore" data-id="${esc(c.id)}">↺ 復原</button>`}
                </div>
            </div>`;
        }).join('') || `<div class="status-note">此篩選條件下無連線資料。</div>`;

        $('connectionList').querySelectorAll('.js-conn-verify').forEach(b => b.addEventListener('click', () => {
            const c = feeder.connections.find(x => x.id === b.dataset.id);
            if (c) { c.reviewStatus = 'verified'; c.confidence = 'high'; recomputeAndRenderAll(false); showToast('已標記為人工確認'); }
        }));
        $('connectionList').querySelectorAll('.js-conn-reject').forEach(b => b.addEventListener('click', () => {
            const c = feeder.connections.find(x => x.id === b.dataset.id);
            if (c) { c.reviewStatus = 'rejected'; recomputeAndRenderAll(false); showToast('已從拓樸移除連線'); }
        }));
        $('connectionList').querySelectorAll('.js-conn-restore').forEach(b => b.addEventListener('click', () => {
            const c = feeder.connections.find(x => x.id === b.dataset.id);
            if (c) { c.reviewStatus = 'needs_review'; recomputeAndRenderAll(false); showToast('已復原為待校正'); }
        }));
    }

    function renderSimulationPanel(feeder) {
        const res = state.simResult;
        if (!res) return;
        $('parallelTieAlert').classList.toggle('hidden', !res.parallelTieWarning);

        const custVal = res.customerImpact.hasData
            ? `${res.customerImpact.totalCustomers}`
            : '無資料';
        const custLbl = res.customerImpact.hasData
            ? `影響戶數（低${res.customerImpact.lvCustomers}/高${res.customerImpact.hvCustomers}）`
            : '影響戶數（預留欄位）';

        $('simMetrics').innerHTML = `
            <div class="metric-box"><div class="metric-val" style="color:${res.affectedEquipmentCount ? 'var(--deenergized)' : 'var(--energized)'}">${res.affectedEquipmentCount}</div><div class="metric-lbl">受影響設備數</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--backfed)">${res.backfedEquipmentCount}</div><div class="metric-lbl">轉供設備數</div></div>
            <div class="metric-box"><div class="metric-val" style="color:var(--warn)">${res.affectedStarredCount}</div><div class="metric-lbl">受影響 ★ 標記</div></div>
            <div class="metric-box"><div class="metric-val">${res.affectedCapacityKw}</div><div class="metric-lbl">受影響容量 (KW)</div></div>
            <div class="metric-box"><div class="metric-val" style="font-size:1rem;">${custVal}</div><div class="metric-lbl">${custLbl}</div></div>
        `;

        const switches = feeder.equipments.filter(e => e.type === 'switch' || e.type === 'tie_switch');
        $('switchList').innerHTML = switches.map(sw => {
            const cur = res.nodeStates[sw.id]?.switchState || sw.normalState || 'closed';
            const isOpen = cur === 'open';
            return `<div class="list-item">
                <div>
                    <div class="item-title">${esc(sw.switchCode || sw.id)} · ${esc(sw.name)}</div>
                    <div class="item-meta">圖號：${esc(sw.gridCode || '—')} · ${sw.type === 'tie_switch' ? '聯絡開關（常開）' : '分段開關（常閉）'}</div>
                </div>
                <button type="button" class="pill-btn ${isOpen ? 'badge-danger' : 'pill-accent'} js-sim-sw" data-eq="${esc(sw.id)}" data-next="${isOpen ? 'closed' : 'open'}">
                    ${isOpen ? 'OPEN 斷開 → 點此投入' : 'CLOSED 投入 → 點此斷開'}
                </button>
            </div>`;
        }).join('');

        $('switchList').querySelectorAll('.js-sim-sw').forEach(btn => {
            btn.addEventListener('click', () => {
                state.switchOverrides[btn.dataset.eq] = btn.dataset.next;
                recomputeAndRenderAll(false);
            });
        });

        $('affectedList').innerHTML = res.affectedEquipments.map(eq => `
            <div class="list-item is-outage">
                <div>
                    <div class="item-title">${eq.starred ? '★ ' : ''}${esc(eq.name)}</div>
                    <div class="item-meta">圖號：${esc(eq.gridCode || '—')} · 地址：${esc(eq.address || '—')}${eq.capacityKw != null ? ` · ${eq.capacityKw} KW` : ''}</div>
                </div>
                <a href="${esc(Loader.buildNoPowerMapUrl(eq, feeder, '../index.html'))}" target="_blank" rel="noopener" class="pill-btn">📍 定位</a>
            </div>
        `).join('') || `<div class="status-note">✅ 目前無受停電影響設備。</div>`;
    }

    // Screenshot calibration canvas
    function redrawCalibCanvas() {
        const canvas = $('calibCanvas');
        if (!canvas || !state.calibImg) return;
        const ctx = canvas.getContext('2d');
        canvas.width = state.calibImg.width;
        canvas.height = state.calibImg.height;
        ctx.drawImage(state.calibImg, 0, 0);

        // Draw GCPs
        state.calibGcps.forEach((p, idx) => {
            ctx.fillStyle = '#ef4444';
            ctx.beginPath();
            ctx.arc(p.px, p.py, 7, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.fillStyle = '#fef08a';
            ctx.font = 'bold 14px sans-serif';
            ctx.fillText(`${idx + 1}:${p.sheetCode}-${p.corner}`, p.px + 10, p.py - 8);
        });

        // Draw trace polyline
        if (state.tracePixels.length > 0) {
            ctx.strokeStyle = '#c084fc';
            ctx.lineWidth = 4;
            ctx.beginPath();
            state.tracePixels.forEach((pt, i) => {
                if (i === 0) ctx.moveTo(pt[0], pt[1]);
                else ctx.lineTo(pt[0], pt[1]);
            });
            ctx.stroke();
            state.tracePixels.forEach(pt => {
                ctx.fillStyle = '#a855f7';
                ctx.beginPath();
                ctx.arc(pt[0], pt[1], 5, 0, Math.PI * 2);
                ctx.fill();
            });
        }
    }

    async function handlePdfFileImport(file) {
        const buf = await file.arrayBuffer();
        let extracted = null;
        if (window.pdfjsLib && window.pdfjsLib.getDocument) {
            try {
                window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
                const pdf = await window.pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
                const page = await pdf.getPage(1);
                const viewport = page.getViewport({ scale: 1 });
                const canvas = $('diagramPdfCanvas');
                canvas.width = viewport.width;
                canvas.height = viewport.height;
                await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
                extracted = await PdfExt.extractFromPdfJsPage(page, window.pdfjsLib);
            } catch (e) {
                console.warn('PDF.js 解析失敗，改用離線純 JS fallback', e);
            }
        }
        if (!extracted) {
            extracted = PdfExt.extractFromRawPdfBuffer(new Uint8Array(buf));
        }

        const { topoRes, feeder } = await (async () => {
            const hs = PdfExt.buildHotspotsFromText(extracted.textItems, { width: extracted.width, height: extracted.height }, {
                substationsByCode: getSubstationsMap()
            });
            const tr = Topo.analyzeTopologyFromVectors(hs.equipments, extracted.paths, {
                pageWidth: extracted.width,
                pageHeight: extracted.height,
                junctionDots: extracted.junctionDots,
                undergroundCues: hs.undergroundCues,
                undergroundMarkers: extracted.undergroundMarkers || []
            });
            const fid = file.name.replace(/\.pdf$/i, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'PRIVATE1';
            const fd = Schema.normalizeFeeder({
                feederId: fid,
                name: `${file.name}（本機抽取）`,
                isSyntheticDemo: false,
                diagram: { fileRef: file.name, mimeType: 'application/pdf', page: 1, width: extracted.width, height: extracted.height, sourceType: 'visio_pdf' },
                equipments: hs.equipments,
                connections: tr.connections,
                topologyStats: tr.topologyStats
            }, getSubstationsMap());
            return { topoRes: tr, feeder: fd };
        })();

        if (!window.pdfjsLib && typeof PdfExt.renderExtractedPdfToSvg === 'function') {
            const svgStr = PdfExt.renderExtractedPdfToSvg(extracted);
            const svgBlob = new Blob([svgStr], { type: 'image/svg+xml' });
            state.diagramAssets.set(file.name, { kind: 'svg', url: URL.createObjectURL(svgBlob), file });
        } else {
            state.diagramAssets.set(file.name, { kind: 'pdf', file });
        }

        state.dataset = Schema.normalizeFeederDataset({
            substations: state.dataset?.substations || [],
            feeders: [feeder, ...(state.dataset?.feeders || [])]
        });
        state.activeFeederId = feeder.feederId;
        state.switchOverrides = {};
        recomputeAndRenderAll(true);
        return { extracted, topoRes, feeder };
    }

    async function loadDemoData() {
        const resp = await fetch('data/demo-cf54-synthetic.json');
        const json = await resp.json();
        state.dataset = Schema.normalizeFeederDataset(json);
        state.activeFeederId = state.dataset.feeders[0]?.feederId || null;
        state.switchOverrides = {};
        state.selectedEqId = null;
        recomputeAndRenderAll(true);
    }

    async function tryLoadPrivateFromQuery() {
        try {
            const sp = new URLSearchParams(window.location.search || '');
            const rel = (sp.get('private') || '').trim();
            if (!rel) return false;
            // 安全限制：只允許載入已被 .gitignore 忽略的 private/ 或 local-feeders/ 相對路徑
            if (!/^(?:private|local-feeders)\/[A-Za-z0-9._/-]+\.json$/i.test(rel) || rel.includes('..')) {
                showToast('私人快速載入只接受 private/ 或 local-feeders/ 下的 .json 檔');
                return false;
            }
            const resp = await fetch(rel);
            if (!resp.ok) return false;
            const json = await resp.json();
            state.dataset = Schema.normalizeFeederDataset(json);
            state.activeFeederId = state.dataset.feeders[0]?.feederId || null;
            state.switchOverrides = {};
            state.selectedEqId = null;
            recomputeAndRenderAll(true);
            showToast(`已從私人目錄載入 ${state.activeFeederId || ''}`);
            return true;
        } catch (e) {
            return false;
        }
    }

    function bindEvents() {
        // Theme toggle
        $('btnThemeToggle').addEventListener('click', () => {
            const cur = document.documentElement.getAttribute('data-theme') || 'dark';
            const next = cur === 'dark' ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', next);
            try { localStorage.setItem('nopower_theme', next); } catch (e) { /* ignore */ }
            $('btnThemeToggle').textContent = next === 'dark' ? '☀️' : '🌙';
        });

        // Tabs
        document.querySelectorAll('.tab-item').forEach(btn => {
            btn.addEventListener('click', () => {
                const target = btn.dataset.tab;
                document.querySelectorAll('.tab-item').forEach(b => {
                    const active = b.dataset.tab === target;
                    b.classList.toggle('active', active);
                    b.setAttribute('aria-selected', String(active));
                });
                const map = { viewer: 'tabViewer', geo: 'tabGeo', topology: 'tabTopology', sim: 'tabSim' };
                Object.entries(map).forEach(([k, id]) => $(id).classList.toggle('active', k === target));
                if (target === 'viewer' && state.panZoom) state.panZoom.fitToViewport(20);
            });
        });

        $('feederSelect').addEventListener('change', (e) => {
            state.activeFeederId = e.target.value;
            state.switchOverrides = {};
            closeInfoSheet();
            recomputeAndRenderAll(true);
        });

        // Pan / Zoom controls
        state.panZoom = PanZoomMod.createPanZoom($('diagramViewport'), $('diagramStage'), {
            contentWidth: 1200,
            contentHeight: 760
        });
        $('btnZoomIn').addEventListener('click', () => state.panZoom.zoomBy(1.25));
        $('btnZoomOut').addEventListener('click', () => state.panZoom.zoomBy(0.8));
        $('btnZoomFit').addEventListener('click', () => state.panZoom.fitToViewport(20));

        // Hotspot clicks (ignore drag)
        $('hotspotLayer').addEventListener('click', (e) => {
            if (state.panZoom && state.panZoom.wasDragged()) return;
            const btn = e.target.closest('.hotspot-btn');
            if (!btn) return;
            const feeder = getActiveFeeder();
            const eq = feeder?.equipments.find(x => x.id === btn.dataset.eqId);
            if (eq) openInfoSheet(eq, feeder);
        });

        $('btnCloseSheet').addEventListener('click', closeInfoSheet);
        $('impactSummaryPill').addEventListener('click', () => {
            document.querySelector('.tab-item[data-tab="sim"]').click();
        });

        // Topology filters & manual edge
        document.querySelectorAll('.filter-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                state.topoFilter = btn.dataset.filter;
                document.querySelectorAll('.filter-pill').forEach(b => b.classList.toggle('active', b === btn));
                renderTopologyPanel(getActiveFeeder());
            });
        });

        $('btnAddManualEdge').addEventListener('click', () => {
            const feeder = getActiveFeeder();
            const from = $('manualFrom').value;
            const to = $('manualTo').value;
            const lineType = $('manualLineType').value;
            if (!feeder || !from || !to || from === to) return showToast('請選擇不同的起點與終點設備');
            feeder.connections.push({
                id: `manual_${Date.now()}`,
                from, to, lineType,
                confidence: 'high',
                confidenceScore: 1,
                reviewStatus: 'manual',
                reasons: ['人工補建連線'],
                polyline: [],
                geoPath: null
            });
            recomputeAndRenderAll(false);
            showToast(`已新增人工連線 ${from} ↔ ${to}`);
        });

        $('btnExportJson').addEventListener('click', () => {
            if (!state.dataset) return;
            const text = Schema.exportFeederBundle(state.dataset);
            const blob = new Blob([text], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `${state.activeFeederId || 'feeders'}-bundle.private.json`;
            a.click();
            URL.revokeObjectURL(a.href);
            showToast('已匯出饋線資料 JSON');
        });

        // Simulation
        $('chkIncludeUnverified').addEventListener('change', (e) => {
            state.includeUnverifiedEdges = e.target.checked;
            recomputeAndRenderAll(false);
        });
        $('btnResetSwitches').addEventListener('click', () => {
            state.switchOverrides = {};
            recomputeAndRenderAll(false);
            showToast('已恢復所有開關預設狀態');
        });

        // Screenshot calibration
        $('screenshotFileInput').addEventListener('change', (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                state.calibImg = img;
                state.calibGcps = [];
                state.tracePixels = [];
                state.calibResult = null;
                $('calibStageWrap').classList.remove('hidden');
                $('calibStatusText').textContent = `已載入本機截圖：${file.name} (${img.width}×${img.height})。請點選圖號格角點。`;
                redrawCalibCanvas();
            };
            img.src = url;
        });

        $('calibModeSelect').addEventListener('change', (e) => {
            state.calibMode = e.target.value;
            const isTrace = state.calibMode === 'trace';
            $('gcpSheetSelect').classList.toggle('hidden', isTrace);
            $('gcpCornerSelect').classList.toggle('hidden', isTrace);
            $('traceConnSelect').classList.toggle('hidden', !isTrace);
            $('btnSaveTrace').classList.toggle('hidden', !isTrace);
        });

        $('calibCanvas').addEventListener('click', (e) => {
            if (!state.calibImg) return;
            const canvas = $('calibCanvas');
            const rect = canvas.getBoundingClientRect();
            const px = (e.clientX - rect.left) * (canvas.width / rect.width);
            const py = (e.clientY - rect.top) * (canvas.height / rect.height);
            if (state.calibMode === 'gcp') {
                const sheetCode = $('gcpSheetSelect').value;
                const corner = $('gcpCornerSelect').value;
                state.calibGcps.push({ sheetCode, corner, px: Number(px.toFixed(1)), py: Number(py.toFixed(1)) });
                $('gcpList').innerHTML = state.calibGcps.map((p, i) => `<div>#${i + 1} ${esc(p.sheetCode)} ${esc(p.corner)} → (${p.px}, ${p.py})</div>`).join('');
            } else {
                state.tracePixels.push([px, py]);
            }
            redrawCalibCanvas();
        });

        $('btnFitCalib').addEventListener('click', () => {
            const res = Georef.fitAffineFromGridGCPs(state.calibGcps);
            if (!res.ok) return showToast(res.error);
            state.calibResult = res;
            const feeder = getActiveFeeder();
            if (feeder) {
                feeder.geoReference.screenshotCalibration = {
                    imageRef: 'local-screenshot',
                    imageWidth: state.calibImg?.width || null,
                    imageHeight: state.calibImg?.height || null,
                    method: res.method,
                    gridControlPoints: res.gridControlPoints,
                    transformMatrix: res.transformMatrix,
                    rmseMeters: res.rmseMeters
                };
            }
            $('calibStatusText').textContent = `✅ 對位成功（${res.method}，${res.pointCount} 點，RMSE: ${res.rmseMeters} m）`;
            showToast(`截圖對位完成，RMSE ${res.rmseMeters}m`);
        });

        $('btnSaveTrace').addEventListener('click', () => {
            if (!state.calibResult) return showToast('請先完成「求解仿射對位」');
            if (state.tracePixels.length < 2) return showToast('請在截圖上至少點選 2 個折線節點');
            const feeder = getActiveFeeder();
            const conn = feeder?.connections.find(c => c.id === $('traceConnSelect').value);
            if (!conn) return;
            const pts = state.tracePixels.map(p => {
                const g = Georef.pixelToGeo(p[0], p[1], state.calibResult);
                return [g.lat, g.lng];
            });
            conn.geoPath = {
                coordSystem: 'WGS84',
                points: pts,
                source: 'screenshot_digitized',
                isUndergroundRoute: conn.lineType === 'underground',
                verified: false,
                notes: '由本機私人截圖格線對位描繪'
            };
            state.tracePixels = [];
            redrawCalibCanvas();
            recomputeAndRenderAll(false);
            showToast(`已儲存 ${pts.length} 點地理折線至 ${conn.from} ↔ ${conn.to}`);
        });

        $('btnClearCalib').addEventListener('click', () => {
            state.calibGcps = [];
            state.tracePixels = [];
            state.calibResult = null;
            $('gcpList').innerHTML = '';
            redrawCalibCanvas();
            $('calibStatusText').textContent = '已清除控制點與描繪折線。';
        });

        // Private modal
        $('btnOpenPrivateModal').addEventListener('click', () => $('privateModal').classList.remove('hidden'));
        $('btnClosePrivateModal').addEventListener('click', () => $('privateModal').classList.add('hidden'));

        $('privateFileInput').addEventListener('change', async (e) => {
            const files = e.target.files;
            if (!files || !files.length) return;
            const status = $('privateFileStatus');
            status.textContent = '正在讀取本機檔案...';
            try {
                const res = await Loader.parseImportedFiles(files);
                for (const [name, diag] of res.diagrams.entries()) {
                    if (diag.kind === 'svg') state.diagramAssets.set(name, { kind: 'svg', url: URL.createObjectURL(diag.file) });
                    if (diag.kind === 'pdf') await handlePdfFileImport(diag.file);
                }
                if (res.jsons.length > 0) {
                    const merged = Schema.normalizeFeederDataset(res.jsons[0].parsed);
                    state.dataset = merged;
                    state.activeFeederId = merged.feeders[0]?.feederId || state.activeFeederId;
                    state.switchOverrides = {};
                    recomputeAndRenderAll(true);
                }
                status.textContent = `已匯入 JSON ${res.jsons.length} 份、圖檔 ${res.diagrams.size} 份（配對成功 ${res.paired.length}）。${res.errors.join(' ')}`;
                showToast('私人檔案匯入完成');
            } catch (err) {
                status.textContent = `匯入失敗：${err.message || err}`;
            }
        });

        $('btnLoadPrivateUrl').addEventListener('click', async () => {
            const url = $('privateUrlInput').value.trim();
            const authType = $('privateAuthType').value;
            const token = $('privateTokenInput').value;
            if (token) Loader.setSessionToken('private-url', token);
            $('privateUrlStatus').textContent = '連線中...';
            const res = await Loader.fetchPrivateResource(url, { authType, token, scope: 'private-url', responseType: 'json' });
            if (!res.ok) {
                $('privateUrlStatus').textContent = `❌ ${res.error}`;
                return;
            }
            try {
                const ds = Schema.normalizeFeederDataset(res.data);
                state.dataset = ds;
                state.activeFeederId = ds.feeders[0]?.feederId || null;
                state.switchOverrides = {};
                recomputeAndRenderAll(true);
                $('privateUrlStatus').textContent = `✅ 已從私人 URL 載入 ${ds.feeders.length} 條饋線（權杖僅存記憶體）`;
                $('privateModal').classList.add('hidden');
            } catch (err) {
                $('privateUrlStatus').textContent = `❌ JSON 格式錯誤：${err.message || err}`;
            }
        });

        $('btnClearToken').addEventListener('click', () => {
            Loader.clearSessionToken();
            $('privateTokenInput').value = '';
            showToast('已清除記憶體中的私人權杖');
        });

        $('btnReloadDemo').addEventListener('click', async () => {
            state.diagramAssets.clear();
            await loadDemoData();
            $('privateModal').classList.add('hidden');
            showToast('已載回 CF54 示範假資料');
        });

        window.addEventListener('resize', () => {
            if (state.panZoom && $('tabViewer').classList.contains('active')) {
                state.panZoom.fitToViewport(20);
            }
        });
    }

    async function init() {
        const theme = document.documentElement.getAttribute('data-theme') || 'dark';
        $('btnThemeToggle').textContent = theme === 'dark' ? '☀️' : '🌙';
        bindEvents();
        const loadedPrivate = await tryLoadPrivateFromQuery();
        if (!loadedPrivate) await loadDemoData();
    }

    init();
}());
