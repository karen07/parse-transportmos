export const WALK_GRID_METERS = 100;

export function* buildWalkGridSteps(walking) {
    const { nodeXY: walkNodeXY, edgeAB: walkEdgeAB, edgeDirs: walkEdgeDirs } = walking;
    const walkNodes = { length: walking.nodeCount };
    const walkEdges = { length: walking.edgeCount };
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
    return { minX, minY, maxX, maxY, dense, sparse, offsets, edges };
}

export function hydrateWalkGrid(data) {
    const { minX, minY, maxX, maxY, dense, sparse, offsets, edges } = data;
    const width = maxX - minX + 1;
    return {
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
}

export function buildWalkGrid(walking) {
    const iterator = buildWalkGridSteps(walking);
    while (true) {
        const step = iterator.next();
        if (step.done) return step.value;
    }
}
