/* viewer-panzoom.js - 手機優先雙指縮放 / 拖曳平移 / 滾輪縮放控制器 (Pointer Events) */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.FeederPanZoom = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    function createPanZoom(viewportEl, stageEl, options) {
        const opts = options || {};
        const minScale = opts.minScale || 0.2;
        const maxScale = opts.maxScale || 8;
        let contentW = opts.contentWidth || 1200;
        let contentH = opts.contentHeight || 800;

        let scale = 1;
        let tx = 0;
        let ty = 0;
        let lastTapTime = 0;
        let didDrag = false;
        let dragOrigin = null;
        let pinchOrigin = null;
        const pointers = new Map();

        function clampScale(s) {
            return Math.max(minScale, Math.min(maxScale, s));
        }

        function apply() {
            stageEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
            if (typeof opts.onChange === 'function') opts.onChange({ scale, tx, ty });
        }

        function fitToViewport(pad) {
            const p = pad ?? 24;
            const vw = viewportEl.clientWidth || 800;
            const vh = viewportEl.clientHeight || 600;
            const sx = (vw - p * 2) / contentW;
            const sy = (vh - p * 2) / contentH;
            scale = clampScale(Math.min(sx, sy, 1.5));
            tx = (vw - contentW * scale) / 2;
            ty = (vh - contentH * scale) / 2;
            apply();
        }

        function zoomAt(clientX, clientY, nextScale) {
            const rect = viewportEl.getBoundingClientRect();
            const px = clientX - rect.left;
            const py = clientY - rect.top;
            const clamped = clampScale(nextScale);
            const ratio = clamped / scale;
            tx = px - (px - tx) * ratio;
            ty = py - (py - ty) * ratio;
            scale = clamped;
            apply();
        }

        function zoomBy(factor) {
            const rect = viewportEl.getBoundingClientRect();
            zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, scale * factor);
        }

        function focusPoint(x, y, targetScale) {
            const vw = viewportEl.clientWidth || 800;
            const vh = viewportEl.clientHeight || 600;
            if (typeof targetScale === 'number') scale = clampScale(targetScale);
            tx = vw / 2 - x * scale;
            ty = vh / 2 - y * scale;
            apply();
        }

        function setContentSize(w, h) {
            contentW = w || 1200;
            contentH = h || 800;
        }

        function onPointerDown(e) {
            if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
            pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            didDrag = false;
            if (pointers.size === 1) {
                dragOrigin = { x: e.clientX, y: e.clientY, tx, ty };
                pinchOrigin = null;
                // Double-tap zoom on touch
                if (e.pointerType === 'touch') {
                    const now = Date.now();
                    if (now - lastTapTime < 280) {
                        zoomAt(e.clientX, e.clientY, scale < 1.8 ? 2.2 : 1);
                        lastTapTime = 0;
                    } else {
                        lastTapTime = now;
                    }
                }
            } else if (pointers.size === 2) {
                const pts = Array.from(pointers.values());
                pinchOrigin = {
                    dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1,
                    scale,
                    tx,
                    ty,
                    midX: (pts[0].x + pts[1].x) / 2,
                    midY: (pts[0].y + pts[1].y) / 2
                };
                dragOrigin = null;
                didDrag = true;
            }
        }

        function onPointerMove(e) {
            if (!pointers.has(e.pointerId)) return;
            pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

            if (pointers.size === 1 && dragOrigin) {
                const dx = e.clientX - dragOrigin.x;
                const dy = e.clientY - dragOrigin.y;
                if (Math.hypot(dx, dy) > 6) didDrag = true;
                tx = dragOrigin.tx + dx;
                ty = dragOrigin.ty + dy;
                apply();
            } else if (pointers.size === 2 && pinchOrigin) {
                const pts = Array.from(pointers.values());
                const curDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
                const curMidX = (pts[0].x + pts[1].x) / 2;
                const curMidY = (pts[0].y + pts[1].y) / 2;
                const rect = viewportEl.getBoundingClientRect();
                const startMidLocalX = pinchOrigin.midX - rect.left;
                const startMidLocalY = pinchOrigin.midY - rect.top;
                const curMidLocalX = curMidX - rect.left;
                const curMidLocalY = curMidY - rect.top;

                const nextScale = clampScale(pinchOrigin.scale * (curDist / pinchOrigin.dist));
                const worldX = (startMidLocalX - pinchOrigin.tx) / pinchOrigin.scale;
                const worldY = (startMidLocalY - pinchOrigin.ty) / pinchOrigin.scale;

                scale = nextScale;
                tx = curMidLocalX - worldX * scale;
                ty = curMidLocalY - worldY * scale;
                didDrag = true;
                apply();
            }
        }

        function onPointerUp(e) {
            pointers.delete(e.pointerId);
            if (pointers.size === 1) {
                const rem = Array.from(pointers.values())[0];
                dragOrigin = { x: rem.x, y: rem.y, tx, ty };
                pinchOrigin = null;
            } else if (pointers.size === 0) {
                dragOrigin = null;
                pinchOrigin = null;
            }
        }

        function onWheel(e) {
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.15 : 0.87;
            zoomAt(e.clientX, e.clientY, scale * factor);
        }

        viewportEl.style.touchAction = 'none';
        stageEl.style.transformOrigin = '0 0';
        viewportEl.addEventListener('pointerdown', onPointerDown);
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerUp);
        viewportEl.addEventListener('wheel', onWheel, { passive: false });

        return {
            fitToViewport,
            zoomBy,
            zoomAt,
            focusPoint,
            setContentSize,
            getState: () => ({ scale, tx, ty }),
            wasDragged: () => didDrag,
            destroy() {
                viewportEl.removeEventListener('pointerdown', onPointerDown);
                window.removeEventListener('pointermove', onPointerMove);
                window.removeEventListener('pointerup', onPointerUp);
                window.removeEventListener('pointercancel', onPointerUp);
                viewportEl.removeEventListener('wheel', onWheel);
            }
        };
    }

    return { createPanZoom };
}));
