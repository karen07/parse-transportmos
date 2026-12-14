import assert from 'node:assert/strict';
import { createWalkingRouter } from '../web/routing/walking.js';
let seed = 178;
function random(n) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
}
let queries = 0;
for (let trial = 0; trial < 200; ++trial) {
    const n = 3 + random(10),
        terminalNodes = [n - 1];
    const arcs = Array.from({ length: n }, () => []);
    const edges = [];
    for (let a = 0; a < n; ++a)
        for (let b = a + 1; b < n; ++b) {
            if (random(4) !== 0) continue;
            const w = 1 + random(70),
                d = 1 + random(3);
            edges.push([a, b, w, d + (b === n - 1 ? 10 : 0)]);
            if (d !== 3) arcs[a].push([b, w]);
            if (d !== 2) arcs[b].push([a, w]);
        }
    const offsets = [0],
        to = [],
        weight = [];
    for (const row of arcs) {
        for (const [b, w] of row) {
            to.push(b);
            weight.push(w);
        }
        offsets.push(to.length);
    }
    const graph = {
        nodeCount: n,
        edgeCount: edges.length,
        terminalNodes,
        nodeXY: Int32Array.from({ length: n * 2 }, (_, i) => i * 100),
        edgeAB: Uint32Array.from(edges.flatMap((e) => e.slice(0, 2))),
        edgeLengths: Float64Array.from(edges.map((e) => e[2])),
        edgeDirs: Uint8Array.from(edges.map((e) => e[3])),
        offsets: Uint32Array.from(offsets),
        to: Uint32Array.from(to),
        weight: Float32Array.from(weight),
    };
    const router = createWalkingRouter(
        graph,
        Array.from({ length: n }, (_, walk_node) => ({ walk_node })),
    );
    for (const reverse of [false, true])
        for (let start = 0; start < n; ++start) {
            const limit = random(120),
                expected = Array(n).fill(Infinity);
            expected[start] = 0;
            // Independent Bellman-Ford, with non-source terminals as sinks.
            for (let pass = 0; pass < n - 1; ++pass) {
                for (let a = 0; a < n; ++a)
                    for (const [b, w] of arcs[a]) {
                        const u = reverse ? b : a,
                            v = reverse ? a : b;
                        if (terminalNodes.includes(u) && u !== start) continue;
                        expected[v] = Math.min(expected[v], expected[u] + w);
                    }
            }
            const result = router.walkDijkstra([[start, 0]], limit, true, reverse);
            for (let i = 0; i < n; ++i) {
                assert.equal(
                    result.distance.get(i),
                    expected[i] <= limit ? expected[i] : undefined,
                    `trial ${trial}, reverse ${reverse}, start ${start}, node ${i}`,
                );
            }
            ++queries;
        }
}
console.log(`PASS: ${queries} walking queries on 200 random directed graphs vs Bellman-Ford`);
const longGraph = {
    nodeCount: 2,
    edgeCount: 1,
    terminalNodes: [],
    nodeXY: Int32Array.from([-100000, -100000, 100000, 100000]),
    edgeAB: Uint32Array.from([0, 1]),
    edgeLengths: Float64Array.from([28284.3]),
    edgeDirs: Uint8Array.from([1]),
    offsets: Uint32Array.from([0, 1, 2]),
    to: Uint32Array.from([1, 0]),
    weight: Float32Array.from([28284.3, 28284.3]),
};
const longRouter = createWalkingRouter(longGraph, []);
assert.equal(longRouter.snapWalkXY(0, 0).t, 0.5);
assert.equal(longRouter.getGrid().get(0, 0).length, 1);
console.log('PASS: long diagonal street segment remains snappable');
