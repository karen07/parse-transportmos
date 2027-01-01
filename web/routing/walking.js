import { makeCoverageHeap } from './heap.js';
import { createArcReader, compactWalkingCSR } from './compact-graph.js';
import { buildWalkingCSR } from './walking-csr.js';

import { WALK_GRID_METERS, buildWalkGridSteps, hydrateWalkGrid } from './walk-grid.js';
export { WALK_GRID_METERS } from './walk-grid.js';
export const WALK_MAX_SNAP_METERS = 100;
export const WALK_APPROX_SNAP_METERS = 35;

export function transposeCSR(graph) {
    const {
        offsets,
        to,
        weight,
        nodeMap,
        chainEdges,
        edgeAB,
        edgeLengths,
        chainNodes,
        chainWeights,
    } = graph;
    const reversedOffsets = new Uint32Array(offsets.length);
    const count = nodeMap ? nodeMap.length : offsets.length - 1;
    const rowOf = (node) => (nodeMap ? nodeMap[node] : node);
    // An explicit arc into an interior has an implicit symmetric reverse.
    // Keep it in the same endpoint row rather than allocating an interior row.
    for (let node = 0; node < count; ++node) {
        const row = rowOf(node);
        if (row < 0) continue;
        for (let i = offsets[row]; i < offsets[row + 1]; ++i) {
            const targetRow = rowOf(to[i]);
            reversedOffsets[(targetRow < 0 ? row : targetRow) + 1]++;
        }
    }
    for (let i = 1; i < reversedOffsets.length; ++i) {
        reversedOffsets[i] += reversedOffsets[i - 1];
    }
    const cursor = reversedOffsets.slice(0, -1);
    const reversedTo = new Uint32Array(to.length);
    const reversedWeight = new Float32Array(weight.length);
    for (let node = 0; node < count; ++node) {
        const row = rowOf(node);
        if (row < 0) continue;
        for (let i = offsets[row]; i < offsets[row + 1]; ++i) {
            const targetRow = rowOf(to[i]);
            const index = cursor[targetRow < 0 ? row : targetRow]++;
            reversedTo[index] = targetRow < 0 ? to[i] : node;
            reversedWeight[index] = weight[i];
        }
    }
    return {
        offsets: reversedOffsets,
        to: reversedTo,
        weight: reversedWeight,
        nodeMap,
        chainEdges,
        edgeAB,
        edgeLengths,
        chainNodes,
        chainWeights,
    };
}

export function createWalkingRouter(walking, stops) {
    const {
        nodeXY: walkNodeXY,
        edgeAB: walkEdgeAB,
        edgeLengths: walkEdgeLengths,
        edgeDirs: walkEdgeDirs,
    } = walking;
    const terminals = new Set(walking.terminalNodes);
    const walkStopAtNode = new Map();
    for (let i = 0; i < stops.length; ++i) {
        const node = stops[i].walk_node;
        if (!Number.isInteger(node) || node < 0) continue;
        if (!walkStopAtNode.has(node)) walkStopAtNode.set(node, []);
        walkStopAtNode.get(node).push(i);
    }
    let walkSegmentGrid = walking.segmentGrid ? hydrateWalkGrid(walking.segmentGrid) : null;
    let walkSegmentGridIterator = null;
    let reversed = null;
    function ensureCSR() {
        if (!walking.offsets) {
            buildWalkingCSR(walking);
            const compact = compactWalkingCSR(walking, stops);
            if (compact) Object.assign(walking, compact);
        }
        return walking;
    }
    function reverseCSR() {
        ensureCSR();
        if (!reversed) reversed = transposeCSR(walking);
        return reversed;
    }
    const makeMinHeap = makeCoverageHeap;
    function walkNodeAt(i) {
        return [walkNodeXY[2 * i] / 10, walkNodeXY[2 * i + 1] / 10];
    }

    function walkEdgeAt(i) {
        return [walkEdgeAB[2 * i], walkEdgeAB[2 * i + 1], walkEdgeLengths[i], walkEdgeDirs[i]];
    }

    function* buildWalkSegmentGridSteps() {
        if (!walkSegmentGrid) walkSegmentGrid = hydrateWalkGrid(yield* buildWalkGridSteps(walking));
        walkSegmentGridIterator = null;
        return true;
    }

    function buildWalkSegmentGrid() {
        if (walkSegmentGrid) return;
        if (!walkSegmentGridIterator) {
            walkSegmentGridIterator = buildWalkSegmentGridSteps();
        }
        // Synchronous access is still supported for explicit trip inspection.
        while (!walkSegmentGridIterator.next().done) {}
    }

    function snapWalkXY(x, y) {
        buildWalkSegmentGrid();
        const gx = Math.floor(x / WALK_GRID_METERS);
        const gy = Math.floor(y / WALK_GRID_METERS);
        const checked = new Set();
        let best = null;
        for (let dx = -1; dx <= 1; ++dx) {
            for (let dy = -1; dy <= 1; ++dy) {
                const entries = walkSegmentGrid.get(gx + dx, gy + dy);
                if (!entries) continue;
                for (const edgeIndex of entries) {
                    if (checked.has(edgeIndex)) continue;
                    checked.add(edgeIndex);
                    const a = walkNodeAt(walkEdgeAB[2 * edgeIndex]);
                    const b = walkNodeAt(walkEdgeAB[2 * edgeIndex + 1]);
                    const ux = b[0] - a[0];
                    const uy = b[1] - a[1];
                    const length2 = ux * ux + uy * uy;
                    if (length2 < 0.0001) continue;
                    const t = Math.max(
                        0,
                        Math.min(1, ((x - a[0]) * ux + (y - a[1]) * uy) / length2),
                    );
                    const offset = Math.hypot(x - a[0] - t * ux, y - a[1] - t * uy);
                    if (offset > WALK_MAX_SNAP_METERS) continue;
                    if (!best || offset < best.offset) {
                        best = { edgeIndex, t, offset, x, y };
                    }
                }
            }
        }
        return best;
    }

    function walkSeeds(anchor, reverse = false) {
        if (anchor.node !== undefined) return [[anchor.node, 0]];
        const edge = walkEdgeAt(anchor.edgeIndex);
        const length = edge[2];
        const seeds = [];
        const direction = reverse && edge[3] === 2 ? 3 : reverse && edge[3] === 3 ? 2 : edge[3];
        if (direction !== 2 || anchor.t < 0.000001) {
            seeds.push([edge[0], anchor.offset + length * anchor.t]);
        }
        if (direction !== 3 || anchor.t > 0.999999) {
            seeds.push([edge[1], anchor.offset + length * (1 - anchor.t)]);
        }
        return seeds;
    }

    function* walkDijkstraSteps(seeds, limit, savePrevious = false, reverse = false) {
        const {
            start,
            end,
            target,
            cost: arcCost,
        } = createArcReader(reverse ? reverseCSR() : ensureCSR());
        const sourceTerminals = new Set(
            seeds.filter(([node]) => terminals.has(node)).map(([node]) => node),
        );
        const distance = new Map();
        const stopsReached = new Map();
        const previous = savePrevious ? new Map() : null;
        const heap = makeMinHeap();
        for (const [node, cost] of seeds) {
            if (cost > limit || cost >= (distance.get(node) ?? Infinity)) continue;
            distance.set(node, cost);
            heap.push(cost, node);
            if (previous) previous.set(node, -1);
        }
        let settled = 0;
        while (heap.size) {
            const entry = heap.pop();
            const d = entry[0],
                node = entry[1];
            if (d > limit) break;
            if (d > distance.get(node) + 0.0001) continue;
            const atStop = walkStopAtNode.get(node);
            if (atStop) {
                for (const stopIndex of atStop) {
                    stopsReached.set(stopIndex, d);
                }
            }
            if (terminals.has(node) && !sourceTerminals.has(node)) continue;
            for (let i = start(node); i < end(node); ++i) {
                let parent = node;
                let arc = i;
                let cost = d;
                // Follow a linear chain without heap operations. Keep original
                // distances/predecessors for partial-edge queries and geometry.
                while (true) {
                    const next = target(arc);
                    const nextDistance = cost + arcCost(arc);
                    if (
                        nextDistance > limit + 0.00001 ||
                        nextDistance >= (distance.get(next) ?? Infinity) - 0.00001
                    )
                        break;
                    distance.set(next, nextDistance);
                    if (previous) previous.set(next, parent);
                    const first = start(next);
                    const last = end(next);
                    const linear =
                        last - first === 2 &&
                        !terminals.has(next) &&
                        !walkStopAtNode.has(next) &&
                        nextDistance <= limit;
                    let continuation = null;
                    if (linear && target(first) === parent && target(first + 1) !== parent) {
                        continuation = first + 1;
                    } else if (linear && target(first + 1) === parent && target(first) !== parent) {
                        continuation = first;
                    }
                    if (continuation === null) {
                        heap.push(nextDistance, next);
                        break;
                    }
                    parent = next;
                    cost = nextDistance;
                    arc = continuation;
                    if ((++settled & 127) === 0) yield;
                }
            }
            if ((++settled & 127) === 0) yield;
        }
        return { distance, stopsReached, previous };
    }

    function walkDijkstra(seeds, limit, savePrevious = false, reverse = false) {
        const iterator = walkDijkstraSteps(seeds, limit, savePrevious, reverse);
        while (true) {
            const next = iterator.next();
            if (next.done) return next.value;
        }
    }

    function walkDistanceToAnchor(context, anchor) {
        if (!anchor) return Infinity;
        if (anchor.node !== undefined) {
            return context.distance.get(anchor.node) ?? Infinity;
        }
        const edge = walkEdgeAt(anchor.edgeIndex);
        const length = edge[2];
        let d = Infinity;
        if (edge[3] !== 3 || anchor.t < 0.000001) {
            d = Math.min(
                d,
                (context.distance.get(edge[0]) ?? Infinity) + anchor.t * length + anchor.offset,
            );
        }
        if (edge[3] !== 2 || anchor.t > 0.999999) {
            d = Math.min(
                d,
                (context.distance.get(edge[1]) ?? Infinity) +
                    (1 - anchor.t) * length +
                    anchor.offset,
            );
        }
        const source = context.anchor;
        if (source && source.edgeIndex === anchor.edgeIndex) {
            const delta = anchor.t - source.t;
            if ((delta >= 0 && edge[3] !== 3) || (delta <= 0 && edge[3] !== 2)) {
                d = Math.min(d, Math.abs(delta) * length + source.offset + anchor.offset);
            }
        }
        return d;
    }

    function prepareWalkPolyline(a, b, walkRadius, startNode = null, endNode = null) {
        const start = startNode === null ? snapWalkXY(a[0], a[1]) : { node: startNode };
        const end = endNode === null ? snapWalkXY(b[0], b[1]) : { node: endNode };
        if (!start || !end) return null;
        if (start.edgeIndex !== undefined && start.edgeIndex === end.edgeIndex) {
            const edge = walkEdgeAt(start.edgeIndex);
            const delta = end.t - start.t;
            if (
                ((delta >= 0 && edge[3] !== 3) || (delta <= 0 && edge[3] !== 2)) &&
                Math.abs(delta) * edge[2] + start.offset + end.offset <= walkRadius + 0.00001
            ) {
                const pa = walkNodeAt(edge[0]),
                    pb = walkNodeAt(edge[1]);
                const from = [pa[0] + (pb[0] - pa[0]) * start.t, pa[1] + (pb[1] - pa[1]) * start.t];
                const to = [pa[0] + (pb[0] - pa[0]) * end.t, pa[1] + (pb[1] - pa[1]) * end.t];
                return { direct: [a, from, to, b] };
            }
        }
        const edge = end.node === undefined ? walkEdgeAt(end.edgeIndex) : null;
        const candidates =
            end.node !== undefined
                ? [[end.node, 0]]
                : [
                      ...(edge[3] !== 3 || end.t < 0.000001
                          ? [[edge[0], end.t * edge[2] + end.offset]]
                          : []),
                      ...(edge[3] !== 2 || end.t > 0.999999
                          ? [[edge[1], (1 - end.t) * edge[2] + end.offset]]
                          : []),
                  ];
        return { a, b, start, end, seeds: walkSeeds(start), candidates, walkRadius };
    }
    function walkPath(seeds, candidates, walkRadius) {
        const results = walkDijkstra(seeds, walkRadius, true);
        const sequence = [];
        let target = -1;
        let best = Infinity;
        for (const [node, extra] of candidates) {
            const d = results.distance.get(node);
            if (d !== undefined && d + extra < best) {
                best = d + extra;
                target = node;
            }
        }
        if (target < 0 || best > walkRadius + 0.00001) return null;
        const seen = new Set();
        while (target !== -1 && !seen.has(target)) {
            seen.add(target);
            sequence.push(target);
            target = results.previous.get(target) ?? -1;
        }
        return sequence.reverse();
    }
    function finishWalkPolyline(request, path) {
        if (!request) return null;
        if (request.direct) return request.direct;
        if (!path) return null;
        const { a, b, start, end } = request;
        function anchorXY(anchor) {
            const edge = walkEdgeAt(anchor.edgeIndex);
            const a = walkNodeAt(edge[0]),
                b = walkNodeAt(edge[1]);
            return [a[0] + (b[0] - a[0]) * anchor.t, a[1] + (b[1] - a[1]) * anchor.t];
        }
        return [
            a,
            ...(start.edgeIndex !== undefined ? [anchorXY(start)] : []),
            ...path.map(walkNodeAt),
            ...(end.edgeIndex !== undefined ? [anchorXY(end)] : []),
            b,
        ];
    }
    function walkPolylineXY(a, b, radius, startNode = null, endNode = null) {
        const request = prepareWalkPolyline(a, b, radius, startNode, endNode);
        if (!request || request.direct) return request?.direct || null;
        return finishWalkPolyline(request, walkPath(request.seeds, request.candidates, radius));
    }
    function gridSteps() {
        if (!walkSegmentGridIterator) walkSegmentGridIterator = buildWalkSegmentGridSteps();
        return walkSegmentGridIterator;
    }
    return {
        ensureCSR,
        walkNodeAt,
        walkEdgeAt,
        snapWalkXY,
        walkSeeds,
        walkDijkstraSteps,
        walkDijkstra,
        walkDistanceToAnchor,
        walkPolylineXY,
        prepareWalkPolyline,
        finishWalkPolyline,
        walkPath,
        gridSteps,
        getGrid: () => walkSegmentGrid,
        terminals,
    };
}
