import { makeCoverageHeap } from './heap.js';

export const WALK_GRID_METERS = 100;
export const WALK_MAX_SNAP_METERS = 100;
export const WALK_APPROX_SNAP_METERS = 35;

export function transposeCSR({ offsets, to, weight }) {
    const reversedOffsets = new Uint32Array(offsets.length);
    for (const node of to) reversedOffsets[node + 1]++;
    for (let i = 1; i < reversedOffsets.length; ++i) {
        reversedOffsets[i] += reversedOffsets[i - 1];
    }
    const cursor = reversedOffsets.slice(0, -1);
    const reversedTo = new Uint32Array(to.length);
    const reversedWeight = new Float32Array(weight.length);
    for (let node = 0; node + 1 < offsets.length; ++node) {
        for (let i = offsets[node]; i < offsets[node + 1]; ++i) {
            const index = cursor[to[i]]++;
            reversedTo[index] = node;
            reversedWeight[index] = weight[i];
        }
    }
    return { offsets: reversedOffsets, to: reversedTo, weight: reversedWeight };
}

export function createWalkingRouter(walking, stops) {
    const {
        nodeXY: walkNodeXY,
        edgeAB: walkEdgeAB,
        edgeLengths: walkEdgeLengths,
        edgeDirs: walkEdgeDirs,
        offsets: walkOffsets,
        to: walkTo,
        weight: walkWeight,
    } = walking;
    const walkNodes = { length: walking.nodeCount };
    const walkEdges = { length: walking.edgeCount };
    const terminals = new Set(walking.terminalNodes);
    const walkStopAtNode = new Map();
    for (let i = 0; i < stops.length; ++i) {
        const node = stops[i].walk_node;
        if (!Number.isInteger(node) || node < 0) continue;
        if (!walkStopAtNode.has(node)) walkStopAtNode.set(node, []);
        walkStopAtNode.get(node).push(i);
    }
    let walkSegmentGrid = null;
    let walkSegmentGridIterator = null;
    let reversed = null;
    function reverseCSR() {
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
        const cellSize = WALK_GRID_METERS * 10;
        const cellX = new Int32Array(walkNodes.length);
        const cellY = new Int32Array(walkNodes.length);
        let minX = Infinity,
            minY = Infinity,
            maxX = -Infinity,
            maxY = -Infinity;
        for (let i = 0; i < walkNodes.length; ++i) {
            const x = Math.floor(walkNodeXY[2 * i] / cellSize);
            const y = Math.floor(walkNodeXY[2 * i + 1] / cellSize);
            cellX[i] = x;
            cellY[i] = y;
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
            if ((i & 4095) === 0) yield;
        }
        const width = maxX - minX + 1;
        const height = maxY - minY + 1;
        const dense = width > 0 && height > 0 && width * height <= 4000000;
        const offsets = dense ? new Uint32Array(width * height + 1) : null;
        const sparse = dense ? null : new Map();
        function* scan(fill, edges, cursor) {
            for (let i = 0; i < walkEdges.length; ++i) {
                if ((i & 1023) === 0) yield;
                const direction = walkEdgeDirs[i];
                if (direction === 5 || direction >= 10) continue;
                const a = walkEdgeAB[2 * i],
                    b = walkEdgeAB[2 * i + 1];
                // Valid terminal connectors have flags >= 11, already excluded.
                const ax = cellX[a],
                    ay = cellY[a],
                    bx = cellX[b],
                    by = cellY[b];
                const x0 = Math.min(ax, bx),
                    x1 = Math.max(ax, bx);
                const y0 = Math.min(ay, by),
                    y1 = Math.max(ay, by);
                if (dense && x0 === x1 && y0 === y1) {
                    const cell = (y0 - minY) * width + x0 - minX;
                    if (fill) edges[cursor[cell]++] = i;
                    else offsets[cell + 1]++;
                    continue;
                }
                if ((x1 - x0 + 1) * (y1 - y0 + 1) > 10000) {
                    // Long diagonal segments must not vanish from snapping/painting.
                    const startX = walkNodeXY[2 * a],
                        startY = walkNodeXY[2 * a + 1];
                    const dx = walkNodeXY[2 * b] - startX,
                        dy = walkNodeXY[2 * b + 1] - startY;
                    const pieces = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / cellSize);
                    const cells = new Set();
                    for (let part = 0; part < pieces; ++part) {
                        const px = startX + (dx * part) / pieces;
                        const py = startY + (dy * part) / pieces;
                        const qx = startX + (dx * (part + 1)) / pieces;
                        const qy = startY + (dy * (part + 1)) / pieces;
                        for (
                            let y = Math.floor(Math.min(py, qy) / cellSize);
                            y <= Math.floor(Math.max(py, qy) / cellSize);
                            ++y
                        ) {
                            for (
                                let x = Math.floor(Math.min(px, qx) / cellSize);
                                x <= Math.floor(Math.max(px, qx) / cellSize);
                                ++x
                            ) {
                                const key = dense ? (y - minY) * width + x - minX : x + ':' + y;
                                cells.add(key);
                            }
                        }
                        if ((part & 1023) === 0) yield;
                    }
                    for (const cell of cells) {
                        if (dense) {
                            if (fill) edges[cursor[cell]++] = i;
                            else offsets[cell + 1]++;
                        } else {
                            let entries = sparse.get(cell);
                            if (!entries) sparse.set(cell, (entries = []));
                            entries.push(i);
                        }
                    }
                    continue;
                }
                for (let y = y0; y <= y1; ++y) {
                    for (let x = x0; x <= x1; ++x) {
                        if (dense) {
                            const cell = (y - minY) * width + x - minX;
                            if (fill) edges[cursor[cell]++] = i;
                            else offsets[cell + 1]++;
                        } else {
                            const key = x + ':' + y;
                            let entries = sparse.get(key);
                            if (!entries) sparse.set(key, (entries = []));
                            entries.push(i);
                        }
                    }
                }
            }
        }
        yield* scan(false);
        let edges = null;
        if (dense) {
            for (let i = 1; i < offsets.length; ++i) {
                offsets[i] += offsets[i - 1];
                if ((i & 16383) === 0) yield;
            }
            edges = new Uint32Array(offsets[offsets.length - 1]);
            yield* scan(true, edges, offsets.slice(0, -1));
        }
        walkSegmentGrid = {
            minX,
            minY,
            maxX,
            maxY,
            dense,
            sparse,
            bytes: dense ? offsets.byteLength + edges.byteLength : null,
            get(x, y) {
                if (x < minX || x > maxX || y < minY || y > maxY) return null;
                if (!dense) return sparse.get(x + ':' + y);
                const cell = (y - minY) * width + x - minX;
                if (offsets[cell] === offsets[cell + 1]) return null;
                return edges.subarray(offsets[cell], offsets[cell + 1]);
            },
        };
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
        const { offsets, to, weight } = reverse ? reverseCSR() : walking;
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
            for (let i = offsets[node]; i < offsets[node + 1]; ++i) {
                const next = to[i];
                const nextDistance = d + weight[i];
                if (nextDistance > limit + 0.00001) continue;
                if (nextDistance >= (distance.get(next) ?? Infinity) - 0.00001) {
                    continue;
                }
                distance.set(next, nextDistance);
                if (previous) previous.set(next, node);
                heap.push(nextDistance, next);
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

    function walkPolylineXY(a, b, walkRadius, startNode = null, endNode = null) {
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
                return [a, from, to, b];
            }
        }
        const results = walkDijkstra(walkSeeds(start), walkRadius, true);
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
        function anchorXY(anchor) {
            const edge = walkEdgeAt(anchor.edgeIndex);
            const a = walkNodeAt(edge[0]),
                b = walkNodeAt(edge[1]);
            return [a[0] + (b[0] - a[0]) * anchor.t, a[1] + (b[1] - a[1]) * anchor.t];
        }
        const sequence = [b];
        if (end.edgeIndex !== undefined) sequence.push(anchorXY(end));
        const seen = new Set();
        while (target !== -1 && !seen.has(target)) {
            seen.add(target);
            sequence.push(walkNodeAt(target));
            target = results.previous.get(target) ?? -1;
        }
        if (start.edgeIndex !== undefined) sequence.push(anchorXY(start));
        sequence.push(a);
        sequence.reverse();
        return sequence;
    }
    function gridSteps() {
        if (!walkSegmentGridIterator) walkSegmentGridIterator = buildWalkSegmentGridSteps();
        return walkSegmentGridIterator;
    }
    return {
        walkNodeAt,
        walkEdgeAt,
        snapWalkXY,
        walkSeeds,
        walkDijkstraSteps,
        walkDijkstra,
        walkDistanceToAnchor,
        walkPolylineXY,
        gridSteps,
        getGrid: () => walkSegmentGrid,
        terminals,
    };
}
