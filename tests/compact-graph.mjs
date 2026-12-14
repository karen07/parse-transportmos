import assert from 'node:assert/strict';
import {
    compactWalkingCSR,
    createArcReader,
    routingTopology,
} from '../web/routing/compact-graph.js';
import { buildWalkingCSR } from '../web/routing/walking-csr.js';
import { createWalkingRouter, transposeCSR } from '../web/routing/walking.js';
import { createCoverageEngine } from '../web/routing/coverage.js';

// Long chains, a protected stop, a terminal and a directed spur. Include a
// disconnected pure cycle and parallel directed edges; neither may vanish.
const edges = [];
const chain = (a, b) => {
    for (let i = a; i < b; i++) edges.push([i, i + 1, 1.25 + i / 100, 1]);
};
chain(0, 60);
chain(61, 95);
chain(96, 100);
edges.push([96, 100, 5, 1], [60, 61, 2.25, 2], [95, 101, 3.5, 12], [101, 60, 4, 13]);
edges.push([0, 102, 2, 2], [0, 102, 2, 2], [102, 103, 2, 1]);
const graph = {
    nodeCount: 104,
    edgeCount: edges.length,
    terminalNodes: [101],
    nodeXY: Int32Array.from({ length: 208 }, (_, i) => i * 10),
    edgeAB: Uint32Array.from(edges.flatMap((e) => e.slice(0, 2))),
    edgeLengths: Float64Array.from(edges.map((e) => e[2])),
    edgeDirs: Uint8Array.from(edges.map((e) => e[3])),
};
const stops = [0, 30, 60, 95, 101].map((walk_node) => ({ walk_node }));
buildWalkingCSR(graph);
const compact = compactWalkingCSR(graph, stops);
assert(compact && compact.contraction.interiors > 70);
const full = { ...graph, ...compact },
    detached = routingTopology(full);
function row(reader, node) {
    const result = [];
    for (let arc = reader.start(node); arc < reader.end(node); arc++) {
        result.push([reader.target(arc), reader.cost(arc)]);
    }
    return result.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}
const reference = createWalkingRouter(graph, stops);
for (const other of [full, detached]) {
    for (const reverse of [false, true]) {
        const a = createArcReader(reverse ? transposeCSR(graph) : graph);
        const b = createArcReader(reverse ? transposeCSR(other) : other);
        for (let i = 0; i < graph.nodeCount; i++) assert.deepEqual(row(b, i), row(a, i));
        const router = createWalkingRouter(other, stops);
        for (let start = 0; start < graph.nodeCount; start++) {
            const seeds = [
                [start, 0.25],
                [(start + 17) % graph.nodeCount, 3.5],
            ];
            const limit = 15 + (start % 30);
            const expected = reference.walkDijkstra(seeds, limit, true, reverse);
            const actual = router.walkDijkstra(seeds, limit, true, reverse);
            assert.deepEqual(actual.distance, expected.distance);
            assert.deepEqual(actual.stopsReached, expected.stopsReached);
            for (const [node, parent] of actual.previous)
                if (parent !== -1) {
                    assert(
                        row(b, parent).some(
                            ([v, w]) =>
                                v === node &&
                                Math.abs(
                                    actual.distance.get(parent) + w - actual.distance.get(node),
                                ) < 0.0001,
                        ),
                    );
                }
        }
    }
}
async function waveFor(g) {
    const engine = createCoverageEngine(
        g,
        new Set(graph.terminalNodes),
        () => [],
        () => new Promise((resolve) => setImmediate(resolve)),
    );
    return new Promise((resolve, reject) => {
        const wave = engine.start({
            originRadius: 25,
            token: 1,
            isCurrent: () => true,
            originInfo: {
                interval: null,
                seeds: [
                    [5, 0.5],
                    [10, 0.8],
                ],
            },
            onTier() {},
            onIdle: () => resolve(wave.state),
            onError: reject,
        });
        wave.begin();
        wave.addSource(0, 101, 16);
        wave.addSource(0, 60, 30);
        wave.finish();
    });
}
const a = await waveFor(graph),
    b = await waveFor(detached);
assert.deepEqual(a.remaining, b.remaining);
assert.deepEqual(a.settled, b.settled);
console.log('PASS: compact graph forward/reverse arcs, multi-source distances, paths, coverage');
