import { createCoverageGPU } from './coverage-gpu.js';
import { createEdgeQueue } from './edge-queue.js';
import { bitset, hasBit, setBit } from '../routing/bitset.js';
import { coverageWidthForZoom, coverageRingSpans } from './detail.js';
import { WALK_GRID_METERS } from '../routing/walking.js';

// Owns only presentation state. Completed tier arrays are read-only here.
export function createCoverageRenderer({
    map,
    leaflet,
    graph,
    getGrid,
    project,
    originLon,
    originLat,
    getPoint,
    getOpacity,
    isDark,
    profilePhaseStart,
    profilePhaseEnd,
    onPaintStart,
    onPaint,
    onComposite,
    onTinySkipped,
    onTierMetric = () => {},
    checkRenderIdle,
    useGPU = false,
}) {
    const ORIGIN_LON = originLon,
        ORIGIN_LAT = originLat;
    const ORIGIN_LAT_RAD = (ORIGIN_LAT * Math.PI) / 180;
    const EARTH_RADIUS_M = 6371000;
    const {
        nodeXY: walkNodeXY,
        edgeAB: walkEdgeAB,
        edgeLengths: walkEdgeLengths,
        edgeDirs: walkEdgeDirs,
    } = graph;
    const walkNodes = { length: graph.nodeCount };
    const walkEdges = { length: graph.edgeCount };
    // Paint opaque tiers offscreen, then composite one translucent output.
    // A pixel belongs to the smallest transfer tier, never a blend of tiers.
    const coverageCanvas = document.createElement('canvas');
    coverageCanvas.style.position = 'absolute';
    coverageCanvas.style.pointerEvents = 'none';
    coverageCanvas.style.display = 'block';
    map.getPane('coveragePane').appendChild(coverageCanvas);
    const coverageContext = coverageCanvas.getContext('2d', { alpha: true });
    const coverageCanvases = Array.from({ length: 4 }, () => document.createElement('canvas'));
    const coverageContexts = coverageCanvases.map((canvas) =>
        canvas.getContext('2d', { alpha: true }),
    );

    // Experimental, opt-in backend; a failed batch is replayed on Canvas 2D.
    let gpu = null;
    if (useGPU) {
        try {
            gpu = createCoverageGPU();
        } catch (error) {
            console.warn('[map] coverage WebGL setup failed', error);
        }
    }
    const gpuSegments = gpu ? new Float32Array(8192 * 3 * 4) : null;
    let coverageScale = 1;

    // Painting never owns the search: its cursor may lag behind Dijkstra safely.
    // Canvases preserve the 2/1/0/origin stacking even when sources arrive later.
    function coverageColors() {
        return isDark()
            ? ['#168dff', '#ff9700', '#a347ff', '#ff3954']
            : ['#0065ee', '#f07800', '#7924e9', '#e22236'];
    }
    const coverageCursor = [0, 0, 0, 0];
    // The wave stores per-vertex best budgets. Canvas queues only visible edge IDs.
    let coverageState = null;
    const coverageViewEdges = Array.from({ length: 4 }, createEdgeQueue);
    let coverageViewIterator = null;
    const coverageIndexed = [false, false, false, false];
    const coverageIndexDone = [false, false, false, false];
    const coverageTierDirty = [false, false, false, false];
    const coverageTierComplete = [false, false, false, false];
    let viewportIds = null;
    let viewportCount = 0;
    let viewportCached = false;
    let viewportReuses = 0;
    let gpuBatches = 0;
    let indexTiers = [];
    let coverageBounds = null;
    let coverageWorldSize = 1;
    let coverageWorldOffsetX = 0;
    let coverageWorldOffsetY = 0;
    const coveragePixelX = new Float32Array(walkNodes.length);
    const coveragePixelY = new Float32Array(walkNodes.length);
    const coveragePixelStamp = new Uint32Array(walkNodes.length);
    let coveragePixelGeneration = 0;
    let coverageLastComposite = 0;
    // 2 transfers -> 1 transfer -> direct -> walk from origin (highest).
    const coverageOrder = [2, 1, 0, 3];
    // Composite opaque tier masks at most once per preview interval.
    // A final composite happens as soon as all masks have been painted.
    let coverageMasksDirty = false;
    let coverageCompositeCount = 0;
    // At small zoom levels many OSM edges project onto the same screen pixel.
    // Each tier draws a tiny screen cell only once, without changing routing.
    let coverageTinyStep = 0;
    let coverageTinyColumns = 0;
    let coverageTinyRows = 0;
    let coverageTinySeen = [null, null, null, null];
    let coverageSize = leaflet.point(0, 0);
    let coveragePaintFrame = null;
    let coverageZooming = false;
    let coverageZoomInProgress = false;
    let redrawPending = false;
    let coverageWheelTimer = null;

    function coverageEdgeInViewAB(a, b) {
        const bounds = coverageBounds;
        const ax = walkNodeXY[2 * a] / 10,
            ay = walkNodeXY[2 * a + 1] / 10;
        const bx = walkNodeXY[2 * b] / 10,
            by = walkNodeXY[2 * b + 1] / 10;
        return !(
            Math.max(ax, bx) < bounds[0] ||
            Math.min(ax, bx) > bounds[2] ||
            Math.max(ay, by) < bounds[1] ||
            Math.min(ay, by) > bounds[3]
        );
    }

    function coveragePixel(node) {
        if (coveragePixelStamp[node] !== coveragePixelGeneration) {
            const lon =
                ORIGIN_LON +
                ((walkNodeXY[2 * node] / 10) * 180) /
                    (Math.PI * EARTH_RADIUS_M * Math.cos(ORIGIN_LAT_RAD));
            const lat =
                ORIGIN_LAT + ((walkNodeXY[2 * node + 1] / 10) * 180) / (Math.PI * EARTH_RADIUS_M);
            const phi = (lat * Math.PI) / 180;
            coveragePixelX[node] = (coverageWorldSize * (lon + 180)) / 360 - coverageWorldOffsetX;
            coveragePixelY[node] =
                (coverageWorldSize * (1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI)) /
                    2 -
                coverageWorldOffsetY;
            coveragePixelStamp[node] = coveragePixelGeneration;
        }
    }

    // Reconstruct a viewport from settled wave state, never from all-city strokes.
    function* rebuildCoverageViewSteps(tiers) {
        if (!coverageState || !getGrid()) return;
        const originOnly = tiers.length === 1 && tiers[0] === 3;
        function consider(id, a, b) {
            for (const tier of tiers) {
                const reached = coverageState.settled[tier];
                if (
                    hasBit(reached, a) ||
                    hasBit(reached, b) ||
                    (tier === 3 && coverageState.originInterval?.id === id)
                ) {
                    coverageViewEdges[tier].push(id);
                }
            }
        }
        if (!originOnly && viewportCached) {
            viewportReuses++;
            for (let i = 0; i < viewportCount; i++) {
                if ((i & 2047) === 0) yield;
                const id = viewportIds[i];
                consider(id, walkEdgeAB[2 * id], walkEdgeAB[2 * id + 1]);
            }
            return;
        }
        if (!originOnly) {
            viewportIds ??= new Uint32Array(walkEdges.length);
            viewportCount = 0;
        }
        const seen = bitset(walkEdges.length);
        const grid = getGrid();
        const bounds = coverageBounds;
        let x0 = Math.max(grid.minX, Math.floor(bounds[0] / WALK_GRID_METERS));
        let x1 = Math.min(grid.maxX, Math.floor(bounds[2] / WALK_GRID_METERS));
        let y0 = Math.max(grid.minY, Math.floor(bounds[1] / WALK_GRID_METERS));
        let y1 = Math.min(grid.maxY, Math.floor(bounds[3] / WALK_GRID_METERS));
        // Each drawable edge touches a settled vertex or the snapped origin edge.
        // Its grid references include that vertex's cell, even outside the view.
        // For a small origin wave, visiting these cells avoids scanning the city.
        if (originOnly) {
            const box = coverageState.originBounds;
            if (
                box &&
                (box[2] - box[0] + 1) * (box[3] - box[1] + 1) < (x1 - x0 + 1) * (y1 - y0 + 1)
            ) {
                [x0, y0, x1, y1] = box;
            }
        }
        if (x0 > x1 || y0 > y1) {
            if (!originOnly) viewportCached = true;
            return;
        }
        let checked = 0;
        function* append(ids) {
            for (const id of ids) {
                if ((++checked & 2047) === 0) yield;
                if (hasBit(seen, id)) continue;
                setBit(seen, id);
                const a = walkEdgeAB[2 * id],
                    b = walkEdgeAB[2 * id + 1];
                if (!coverageEdgeInViewAB(a, b)) continue;
                if (!originOnly) viewportIds[viewportCount++] = id;
                consider(id, a, b);
            }
        }
        const xy = project(getPoint().lon, getPoint().lat);
        const cx = Math.max(x0, Math.min(x1, Math.floor(xy[0] / WALK_GRID_METERS)));
        const cy = Math.max(y0, Math.min(y1, Math.floor(xy[1] / WALK_GRID_METERS)));
        if (!grid.dense && (x1 - x0 + 1) * (y1 - y0 + 1) > grid.sparse.size) {
            // For a very sparse grid, bucket occupied cells by ring instead of
            // walking a huge empty rectangle. The Moscow grid uses the dense path.
            const rings = new Map();
            for (const [key, ids] of grid.sparse) {
                if ((++checked & 2047) === 0) yield;
                const split = key.indexOf(':');
                const x = Number(key.slice(0, split)),
                    y = Number(key.slice(split + 1));
                if (x < x0 || x > x1 || y < y0 || y > y1) continue;
                const radius = Math.max(Math.abs(x - cx), Math.abs(y - cy));
                let ring = rings.get(radius);
                if (!ring) rings.set(radius, (ring = []));
                ring.push(ids);
            }
            for (const radius of [...rings.keys()].sort((a, b) => a - b)) {
                for (const ids of rings.get(radius)) yield* append(ids);
            }
        } else {
            for (const [sx, sy, dx, dy, count] of coverageRingSpans(x0, y0, x1, y1, cx, cy)) {
                let x = sx,
                    y = sy;
                for (let i = 0; i < count; ++i, x += dx, y += dy) {
                    if ((++checked & 2047) === 0) yield;
                    const ids = grid.get(x, y);
                    if (ids) yield* append(ids);
                }
            }
        }
        if (!originOnly) viewportCached = true;
    }

    function queueCoverageIndex(schedule = true) {
        if (!coverageState || coverageZooming || coverageViewIterator) return;
        const tiers = [3, 0, 1, 2].filter(
            (tier) => coverageState.ready[tier] && !coverageIndexed[tier],
        );
        if (!tiers.length) return;
        for (const tier of tiers) coverageIndexed[tier] = true;
        indexTiers = tiers;
        coverageViewIterator = rebuildCoverageViewSteps(tiers);
        profilePhaseStart('Coverage viewport index');
        if (schedule) scheduleCoveragePaint();
    }

    function positionCoverageOverlay() {
        const topLeft = map.containerPointToLayerPoint([0, 0]);
        const size = map.getSize();
        const scale = Math.min(window.devicePixelRatio || 1, 1.5);
        coverageScale = scale;
        const width = Math.max(1, Math.round(size.x * scale));
        const height = Math.max(1, Math.round(size.y * scale));
        coverageSize = size;
        const bounds = map.getBounds().pad(0.04);
        const sw = project(bounds.getWest(), bounds.getSouth());
        const ne = project(bounds.getEast(), bounds.getNorth());
        coverageBounds = [sw[0], sw[1], ne[0], ne[1]];
        coverageWorldSize = 256 * Math.pow(2, map.getZoom());
        const origin = map.getPixelOrigin();
        coverageWorldOffsetX = origin.x + topLeft.x;
        coverageWorldOffsetY = origin.y + topLeft.y;
        coveragePixelGeneration++;
        if (coveragePixelGeneration === 0xffffffff) {
            coveragePixelStamp.fill(0);
            coveragePixelGeneration = 1;
        }
        leaflet.DomUtil.setPosition(coverageCanvas, topLeft);
        coverageCanvas.style.width = size.x + 'px';
        coverageCanvas.style.height = size.y + 'px';
        coverageCanvas.style.opacity = String(getOpacity());
        if (coverageCanvas.width !== width || coverageCanvas.height !== height) {
            coverageCanvas.width = width;
            coverageCanvas.height = height;
        }
        coverageContext.setTransform(scale, 0, 0, scale, 0, 0);
        for (let tier = 0; tier < 4; ++tier) {
            const canvas = coverageCanvases[tier];
            const ctx = coverageContexts[tier];
            if (canvas.width !== width || canvas.height !== height) {
                canvas.width = width;
                canvas.height = height;
            }
            ctx.setTransform(scale, 0, 0, scale, 0, 0);
            ctx.lineWidth = coverageWidthForZoom(map.getZoom()) * (tier === 3 ? 0.7 : 1);
            ctx.strokeStyle = coverageColors()[tier];
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
        }
    }

    function cancelCoveragePaint() {
        if (coveragePaintFrame !== null) {
            cancelAnimationFrame(coveragePaintFrame);
            coveragePaintFrame = null;
        }
    }

    function clearCoveragePixels() {
        coverageMasksDirty = false;
        coverageLastComposite = -Infinity;
        coverageTinyStep = map.getZoom() <= 12 ? 2 : 0;
        if (coverageTinyStep) {
            coverageTinyColumns = Math.ceil(coverageSize.x / coverageTinyStep);
            coverageTinyRows = Math.ceil(coverageSize.y / coverageTinyStep);
            const count = coverageTinyColumns * coverageTinyRows;
            coverageTinySeen = Array.from({ length: 4 }, () => new Uint8Array(count));
        } else {
            coverageTinySeen = [null, null, null, null];
        }
        for (const [canvas, ctx] of [
            [coverageCanvas, coverageContext],
            ...coverageCanvases.map((canvas, tier) => [canvas, coverageContexts[tier]]),
        ]) {
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.restore();
        }
    }

    function clearCoverageOverlay() {
        cancelCoveragePaint();
        coverageViewIterator = null;
        coverageIndexed.fill(false);
        coverageIndexDone.fill(false);
        coverageTierDirty.fill(false);
        coverageTierComplete.fill(false);
        viewportCached = false;
        viewportCount = 0;
        indexTiers = [];
        coverageCursor.fill(0);
        for (const entries of coverageViewEdges) entries.clear();
        clearCoveragePixels();
    }

    function hasUnpaintedCoverage() {
        return (
            Boolean(coverageViewIterator) ||
            coverageMasksDirty ||
            coverageCursor.some((position, tier) => position < coverageViewEdges[tier].length)
        );
    }

    // Opaque masks guarantee that pixels never mix transfer-tier colors.
    // Compositing the full viewport once per preview interval is cheaper than marking
    // millions of dirty tiles for every overlapping street segment.
    function compositeCoverageMasks() {
        if (!coverageMasksDirty) return 0;
        const ctx = coverageContext;
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, coverageCanvas.width, coverageCanvas.height);
        for (const tier of coverageOrder) {
            ctx.drawImage(coverageCanvases[tier], 0, 0);
        }
        ctx.restore();
        coverageMasksDirty = false;
        coverageCompositeCount++;
        for (let tier = 0; tier < 4; tier++) {
            if (coverageTierDirty[tier]) onTierMetric(tier, 'firstCompositeMs');
            coverageTierDirty[tier] = false;
        }
        return 1;
    }

    // One stroke for a bounded batch: no one-path-per-edge DOM allocations.
    function drawCoverageBatch(tier, deadline) {
        if (!coverageState) return 0;
        const ids = coverageViewEdges[tier];
        const ctx = coverageContexts[tier];
        const budgets = coverageState.remaining[tier];
        const settled = coverageState.settled[tier];
        let position = coverageCursor[tier];
        let scanned = 0;
        let tinySkipped = 0;
        let drawn = 0;
        if (!gpu) ctx.beginPath();
        while (
            position < ids.length &&
            scanned < 65536 &&
            (!gpu || drawn * 4 + 12 <= gpuSegments.length)
        ) {
            if ((scanned & 255) === 0 && performance.now() >= deadline) break;
            const id = ids.at(position++);
            scanned++;
            const length = walkEdgeLengths[id],
                direction = walkEdgeDirs[id];
            if (length <= 0 || direction === 5 || direction >= 10) continue;
            const a = walkEdgeAB[2 * id],
                b = walkEdgeAB[2 * id + 1];
            // The viewport queue already excluded offscreen edges.
            const left =
                direction === 3 || !hasBit(settled, a)
                    ? 0
                    : Math.min(1, Math.max(0, budgets[a] / length));
            const right =
                direction === 2 || !hasBit(settled, b)
                    ? 0
                    : Math.min(1, Math.max(0, budgets[b] / length));
            const origin =
                tier === 3 && coverageState.originInterval?.id === id
                    ? coverageState.originInterval
                    : null;
            if (left <= 0 && right <= 0 && !origin) continue;
            coveragePixel(a);
            coveragePixel(b);
            const px = coveragePixelX[a],
                py = coveragePixelY[a];
            const dx = coveragePixelX[b] - px;
            const dy = coveragePixelY[b] - py;
            const full = left + right >= 1;
            const parts = full ? 1 : origin ? 3 : 2;
            for (let part = 0; part < parts; ++part) {
                const from = full ? 0 : part === 2 ? origin.from : part ? 1 - right : 0;
                const to = full ? 1 : part === 2 ? origin.to : part ? 1 : left;
                if (to <= from) continue;
                const x0 = px + dx * from,
                    y0 = py + dy * from;
                const x1 = px + dx * to,
                    y1 = py + dy * to;
                if (
                    coverageTinyStep &&
                    Math.abs(x1 - x0) <= coverageTinyStep &&
                    Math.abs(y1 - y0) <= coverageTinyStep
                ) {
                    const cx = Math.floor((x0 + x1) / 2 / coverageTinyStep);
                    const cy = Math.floor((y0 + y1) / 2 / coverageTinyStep);
                    if (cx >= 0 && cy >= 0 && cx < coverageTinyColumns && cy < coverageTinyRows) {
                        const key = cy * coverageTinyColumns + cx;
                        if (coverageTinySeen[tier][key]) {
                            tinySkipped++;
                            continue;
                        }
                        coverageTinySeen[tier][key] = 1;
                    }
                }
                if (gpu) {
                    const offset = drawn * 4;
                    gpuSegments[offset] = x0;
                    gpuSegments[offset + 1] = y0;
                    gpuSegments[offset + 2] = x1;
                    gpuSegments[offset + 3] = y1;
                } else {
                    ctx.moveTo(x0, y0);
                    ctx.lineTo(x1, y1);
                }
                drawn++;
            }
        }
        if (drawn) {
            if (gpu) {
                let success = false;
                try {
                    gpuBatches++;
                    success = gpu.draw(
                        ctx,
                        gpuSegments,
                        drawn,
                        ctx.canvas.width / coverageScale,
                        ctx.canvas.height / coverageScale,
                        coverageScale,
                    );
                } catch (error) {
                    console.warn('[map] coverage WebGL draw failed', error);
                }
                if (!success) {
                    gpu = null;
                    ctx.beginPath();
                    for (let i = 0; i < drawn * 4; i += 4) {
                        ctx.moveTo(gpuSegments[i], gpuSegments[i + 1]);
                        ctx.lineTo(gpuSegments[i + 2], gpuSegments[i + 3]);
                    }
                    ctx.stroke();
                }
            } else ctx.stroke();
            coverageMasksDirty = true;
            coverageTierDirty[tier] = true;
        }
        coverageCursor[tier] = position;
        onTinySkipped(tinySkipped);
        return scanned;
    }

    function paintCoverageFrame() {
        coveragePaintFrame = null;
        if (redrawPending) {
            redrawPending = false;
            positionCoverageOverlay();
            clearCoverageOverlay();
            queueCoverageIndex(false);
            coverageCanvas.style.visibility = 'visible';
        }
        if (!hasUnpaintedCoverage()) {
            checkRenderIdle();
            return;
        }
        const frameStart = performance.now();
        // One long batch per animation frame instead of 1024 edges per tier.
        // The deadline, not an arbitrary low item count, limits main-thread work.
        const deadline = frameStart + 8;
        if (coverageViewIterator) {
            // Share the frame between indexing and painting. Never wait for a
            // full-city index pass before presenting already discovered edges.
            const indexDeadline = frameStart + 4;
            while (performance.now() < indexDeadline) {
                if (coverageViewIterator.next().done) {
                    coverageViewIterator = null;
                    for (const tier of indexTiers) {
                        coverageIndexDone[tier] = true;
                        onTierMetric(tier, 'indexDoneMs');
                    }
                    profilePhaseEnd(
                        'Coverage viewport index',
                        'tier counts: ' + coverageViewEdges.map((items) => items.length).join(','),
                    );
                    queueCoverageIndex(false);
                    break;
                }
            }
        }
        let lines = 0;
        {
            while (performance.now() < deadline) {
                let nextTier = -1;
                for (const tier of [3, 0, 1, 2]) {
                    if (coverageCursor[tier] < coverageViewEdges[tier].length) {
                        nextTier = tier;
                        break;
                    }
                }
                if (nextTier < 0) break;
                onPaintStart();
                lines += drawCoverageBatch(nextTier, deadline);
            }
        }
        const unfinished =
            Boolean(coverageViewIterator) ||
            coverageCursor.some((position, tier) => position < coverageViewEdges[tier].length);
        const compositeStart = performance.now();
        // Show the first nonempty mask immediately, then coalesce previews.
        const shouldComposite =
            coverageMasksDirty && (!unfinished || performance.now() - coverageLastComposite >= 50);
        const composites = shouldComposite ? compositeCoverageMasks() : 0;
        if (composites) {
            coverageLastComposite = performance.now();
        }
        onComposite(performance.now() - compositeStart, composites);
        for (let tier = 0; tier < 4; tier++) {
            if (
                !coverageTierComplete[tier] &&
                coverageIndexDone[tier] &&
                !coverageTierDirty[tier] &&
                coverageCursor[tier] === coverageViewEdges[tier].length
            ) {
                coverageTierComplete[tier] = true;
                onTierMetric(tier, 'completeCompositeMs');
            }
        }
        if (!hasUnpaintedCoverage()) {
            profilePhaseEnd('Coverage Canvas painting', 'fully composited');
        } else {
            scheduleCoveragePaint();
        }
        onPaint(performance.now() - frameStart, lines);
    }

    function scheduleCoveragePaint() {
        if (coverageZooming || coveragePaintFrame !== null) return;
        if (!redrawPending && !hasUnpaintedCoverage()) return;
        coveragePaintFrame = requestAnimationFrame(paintCoverageFrame);
    }

    function suspendCoverageForZoom() {
        if (coverageZooming) return;
        coverageZooming = true;
        redrawPending = false;
        coverageCanvas.style.visibility = 'hidden';
        clearCoverageOverlay();
    }

    // Coalesce zoomend and moveend: redraw from the stored graph only once.
    function requestCoverageViewportRedraw() {
        if (coverageZooming) return;
        redrawPending = true;
        scheduleCoveragePaint();
    }

    function resumeCoverageAfterZoom() {
        coverageZooming = false;
        requestCoverageViewportRedraw();
    }

    // Leaflet debounces wheel zoom. Hide pixels at wheel time, not moveend.
    function onCoverageWheel(event) {
        if (!map.scrollWheelZoom.enabled() || !event.deltaY) return;
        if (coverageZoomInProgress) return;
        const zoom = map.getZoom();
        if (event.deltaY > 0 && zoom <= map.getMinZoom()) return;
        if (event.deltaY < 0 && zoom >= map.getMaxZoom()) return;
        suspendCoverageForZoom();
        if (coverageWheelTimer !== null) clearTimeout(coverageWheelTimer);
        coverageWheelTimer = setTimeout(() => {
            coverageWheelTimer = null;
            resumeCoverageAfterZoom();
        }, 250);
    }

    function onCoverageZoomStart() {
        coverageZoomInProgress = true;
        if (coverageWheelTimer !== null) {
            clearTimeout(coverageWheelTimer);
            coverageWheelTimer = null;
        }
        suspendCoverageForZoom();
    }

    function onCoverageZoomEnd() {
        coverageZoomInProgress = false;
        resumeCoverageAfterZoom();
    }

    positionCoverageOverlay();

    return {
        setResult(result) {
            coverageState = result;
        },
        clear() {
            coverageState = null;
            coverageCompositeCount = 0;
            viewportReuses = 0;
            gpuBatches = 0;
            clearCoverageOverlay();
            if (redrawPending) scheduleCoveragePaint();
        },
        tierReady: queueCoverageIndex,
        hasResult: () => coverageState !== null,
        pending: () =>
            hasUnpaintedCoverage() ||
            coveragePaintFrame !== null ||
            redrawPending ||
            coverageZooming,
        snapshot: () => ({
            walkingLines: coverageViewEdges.map((items) => items.length),
            walkingPaintPending: coverageCursor.map(
                (pos, tier) => coverageViewEdges[tier].length - pos,
            ),
            dirtyCoverageTiles: coverageMasksDirty ? 1 : 0,
            coverageComposites: coverageCompositeCount,
            viewportReuses,
            gpuBatches,
            coverageQueueBytes: coverageViewEdges.reduce((sum, q) => sum + q.bytes, 0),
            viewportCacheBytes: viewportIds?.byteLength ?? 0,
            coverageBackend: gpu ? 'webgl2' : 'canvas2d',
        }),
        bytes: () =>
            [coverageCanvas, ...coverageCanvases].reduce(
                (n, canvas) => n + canvas.width * canvas.height * 4,
                0,
            ),
        setOpacity: () => {
            coverageCanvas.style.opacity = String(getOpacity());
        },
        redraw: requestCoverageViewportRedraw,
        onWheel: onCoverageWheel,
        onZoomStart: onCoverageZoomStart,
        onZoomEnd: onCoverageZoomEnd,
    };
}
