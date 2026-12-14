import assert from 'node:assert/strict';
import { createWalkingRouter, transposeCSR } from '../web/routing/walking.js';
import { createRaptorLabels } from '../web/routing/raptor-labels.js';
import { createRouteGeometry } from '../web/rendering/geometry.js';
import { readShareState, writeShareState } from '../web/ui/share-state.js';
import { coverageRingSpans } from '../web/rendering/detail.js';
function graph(nodes, edges, terminalNodes = []) {
    const rows = nodes.map(() => []);
    for (const [a, b, m, d] of edges) {
        if (d !== 3 && d !== 13) rows[a].push([b, m]);
        if (d !== 2 && d !== 12) rows[b].push([a, m]);
    }
    const offsets = [0],
        to = [],
        weight = [];
    for (const row of rows) {
        for (const [n, m] of row) {
            to.push(n);
            weight.push(m);
        }
        offsets.push(to.length);
    }
    return {
        nodeCount: nodes.length,
        edgeCount: edges.length,
        nodeXY: Int32Array.from(nodes.flat().map((n) => n * 10)),
        edgeAB: Uint32Array.from(edges.flatMap((e) => e.slice(0, 2))),
        edgeLengths: Float64Array.from(edges.map((e) => e[2])),
        edgeDirs: Uint8Array.from(edges.map((e) => e[3])),
        offsets: Uint32Array.from(offsets),
        to: Uint32Array.from(to),
        weight: Float32Array.from(weight),
        terminalNodes,
    };
}
const nodes = [
    [0, 0],
    [50, 0],
    [100, 0],
    [150, 0],
    [75, 25],
    [200, 0],
    [250, 0],
];
const g = graph(
    nodes,
    [
        [0, 1, 50, 2],
        [2, 3, 50, 1],
        [4, 1, 50, 13],
        [4, 2, 50, 12],
        [5, 6, 50, 1],
    ],
    [4],
);
const w = createWalkingRouter(
    g,
    nodes.map((_, walk_node) => ({ walk_node })),
);
const a = w.snapWalkXY(25, 0);
assert.deepEqual(w.walkSeeds(a), [[1, 25]]);
assert.deepEqual(w.walkSeeds(a, true), [[0, 25]]);
let f = w.walkDijkstra([[0, 0]], 1000);
assert.equal(f.distance.get(4), 100);
assert.equal(f.distance.has(2), false);
assert.equal(w.walkDijkstra([[4, 0]], 1000).distance.get(3), 100);
assert.equal(w.walkDijkstra([[3, 0]], 1000, false, true).distance.get(4), 100);
assert.equal(w.walkDijkstra([[3, 0]], 1000, false, true).distance.has(1), false);
assert.equal(w.walkDijkstra([[0, 0]], 1000, false, true).distance.has(1), false);
assert.equal(w.snapWalkXY(75, 25).node, undefined);
assert.equal(w.walkPolylineXY(nodes[0], nodes[3], 1000, 0, 3), null);
assert.ok(w.walkPolylineXY(nodes[4], nodes[3], 1000, 4, 3));
const directions = [{ geometry: 0, stops: [0, 1, 2], edge_meters: [10, 10] }],
    routes = { r: { directions } };
const rg = createRouteGeometry({
    stops: [
        { lon: 0, lat: 0, x: 0, y: 0 },
        { lon: 1, lat: 0, x: 1, y: 0 },
        { lon: 2, lat: 0, x: 2, y: 0 },
    ],
    routes,
    project: (x, y) => [x, y],
});
const geom = {
    type: 'LineString',
    coordinates: [
        [0, 0],
        [1, 0],
        [2, 0],
    ],
};
assert.throws(() =>
    rg.installGeometry(
        {
            geometry_id: 'wrong',
            geometries: [geom],
            geometryAnchors: [
                [
                    [0, 0, 0],
                    [0, 1, 0],
                    [0, 1, 1000000],
                ],
            ],
        },
        'right',
    ),
);
assert.equal(directions[0].geometry, 0);
rg.installGeometry(
    {
        geometry_id: 'right',
        geometries: [geom],
        geometryAnchors: [
            [
                [0, 0, 0],
                [0, 1, 0],
                [0, 1, 1000000],
            ],
        ],
    },
    'right',
);
assert.deepEqual(
    rg.routeSinglePartGeometry({ direction: directions[0], startPos: 0, endPos: 2 }).coordinates,
    [
        [0, 0],
        [1, 0],
        [2, 0],
    ],
);
const url = writeShareState(new URL('http://localhost/?zoom=12&custom=1'), {
    origin: { lat: 1, lon: 2 },
    target: { lat: 3, lon: 4, stopId: 'n123' },
    modes: ['bus'],
    walk: 5,
    transfers: 2,
    time: 185,
    opacity: 75,
    panel: 1,
    lang: 'ru',
    theme: 'light',
    alternative: 0,
});
assert.equal(readShareState(url.searchParams).targetStop, 'n123');
assert.equal(url.searchParams.has('zoom'), false);
assert.equal(url.searchParams.get('custom'), '1');
let seen = new Set();
for (const [x, y, dx, dy, n] of coverageRingSpans(-2, -2, 2, 2, 0, 0))
    for (let i = 0; i < n; i++) seen.add(`${x + i * dx}:${y + i * dy}`);
assert.equal(seen.size, 25);
const labels = createRaptorLabels({
    WALK_SPEED_M_PER_MIN: 80,
    WALK_PREFERENCE_EXTRA: 0.8,
    MAX_RAPTOR_ONBOARD_LABELS: 6,
    MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE: 4,
    MAX_RAPTOR_TRANSFER_LABELS_PER_STOP: 24,
});
const map = new Map();
assert.equal(
    labels.addRaptorTransferSource(map, 0, { walkMeters: 10, elapsedMinutes: 5, legs: [] }),
    true,
);
assert.equal(
    labels.addRaptorTransferSource(map, 0, { walkMeters: 20, elapsedMinutes: 7, legs: [] }),
    false,
);
console.log('JS terminal/direction, geometry, URL, coverage ring, RAPTOR labels OK');
const { createDeferredGeometry } = await import('../web/rendering/deferred-geometry.js');
let clock = 0,
    attempts = 0,
    installs = 0,
    errors = 0,
    settles = 0;
const loader = createDeferredGeometry({
    available: true,
    now: () => clock,
    load: async () => {
        if (++attempts === 1) throw new Error('temporary network failure');
        return 'geometry';
    },
    install: (value) => {
        assert.equal(value, 'geometry');
        installs++;
    },
    onReady: () => {},
    onError: () => {
        errors++;
    },
    onSettled: () => {
        settles++;
    },
});
const first = loader.ensure();
assert.equal(loader.ensure(), first);
assert.equal(await first, false);
assert.equal(loader.state, 'failed');
assert.equal(await loader.ensure(), false);
assert.equal(attempts, 1);
clock = 5000;
assert.equal(await loader.ensure(), true);
assert.equal(loader.state, 'ready');
assert.equal(await loader.ensure(), true);
assert.deepEqual([attempts, installs, errors, settles], [2, 1, 1, 2]);
console.log('PASS: lazy geometry retries, deduplicates and preserves fallback');

const { stopAllowsBoarding, stopAllowsAlighting } = await import('../web/routing/legs.js');
const roleDirection = {
    stop_roles: ['', 'platform_entry_only', 'platform_exit_only', 'platform_no_access'],
};
assert.deepEqual(
    [0, 1, 2, 3].map((i) => stopAllowsBoarding(roleDirection, i)),
    [true, true, false, false],
);
assert.deepEqual(
    [0, 1, 2, 3].map((i) => stopAllowsAlighting(roleDirection, i)),
    [true, false, true, false],
);
const { createContinuationPolicy } = await import('../web/routing/continuations.js');
const distance = (a, b) => Math.abs(a - b) * 200;
const ring = { direction_id: 1, stops: [0, 1, 2, 0], roundtrip: 'yes' };
const route = { mode: 'bus', directions: [ring] };
assert.equal(
    createContinuationPolicy({ stopDistanceMeters: distance, allowInferred: false })(route).size,
    0,
);
const continuation = createContinuationPolicy({
    stopDistanceMeters: distance,
    allowInferred: true,
});
assert.equal(continuation(route).get('1')[0].direction, ring);
assert.equal(continuation(route), continuation(route));
const { createTravelMetrics } = await import('../web/routing/metrics.js');
const metrics = createTravelMetrics({
    routes: { b: { mode: 'bus' } },
    stopDistanceMeters: distance,
    MODE_SPEEDS: { bus: 100 },
    BUS_SPEED_M_PER_MIN: 100,
    STOP_DELAY_MIN: 0.5,
    WALK_SPEED_M_PER_MIN: 80,
    WALK_PREFERENCE_EXTRA: 0.8,
    boardingWaitForRoute: () => 3,
});
const leg = {
    routeKey: 'b',
    direction: { stops: [0, 1, 2], edge_meters: [100, null] },
    startPos: 0,
    endPos: 2,
    rideStops: 2,
};
assert.equal(metrics.legDistanceMeters(leg), 350);
assert.deepEqual(metrics.legEstimatedMinutes(leg), { distance: 350, minutes: 4.5 });
const itinerary = metrics.prepareItineraryMetrics({ type: 'direct', walkMeters: 80, leg1: leg });
assert.equal(itinerary.totalMinutes, 8.5);
assert.equal(itinerary.generalizedMinutes, 9.3);
console.log('PASS: PTv2 access roles, continuation policy and travel metrics');

const { runCase } = await import('./raptor-driver.mjs');
const provenance = runCase(
    {
        n: 6,
        initial: { 0: 0 },
        radius: 400,
        limit: 30,
        disabled: [],
        routes: [0, 2, 4].map((i) => ({ stops: [i, i + 1], wait: 1, times: [2], roles: ['', ''] })),
        transfers: [
            [1, 2, 220, true],
            [3, 4, 20, false],
        ],
    },
    true,
);
assert.equal(provenance[1]['3'][0].transferEstimated, true);
assert.equal(provenance[2]['5'][0].transferEstimated, true);
assert.equal(provenance[2]['5'][0].secondTransferEstimated, false);
console.log('PASS: estimated transfer provenance survives two RAPTOR transfers');

// A finite cap is observable, ordinary Pareto rejection is not.
const pruned = {};
const capped = createRaptorLabels({
    WALK_SPEED_M_PER_MIN: 80,
    WALK_PREFERENCE_EXTRA: 0.8,
    MAX_RAPTOR_ONBOARD_LABELS: 1,
    MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE: 1,
    MAX_RAPTOR_TRANSFER_LABELS_PER_STOP: 1,
    pruned,
});
const cappedMap = new Map();
capped.addRaptorTransferSource(cappedMap, 0, { walkMeters: 10, elapsedMinutes: 10, legs: [] });
capped.addRaptorTransferSource(cappedMap, 0, { walkMeters: 80, elapsedMinutes: 1, legs: [] });
assert.equal(pruned.transferSourceRoute, 1);
capped.addRaptorTransferSource(cappedMap, 0, { walkMeters: 100, elapsedMinutes: 20, legs: [] });
assert.equal(pruned.transferSourceRoute, 1);
console.log('PASS: RAPTOR cap instrumentation');

// Coverage queue chunk boundaries, clear and reuse; shared wait model.
{
    const { createEdgeQueue } = await import('../web/rendering/edge-queue.js');
    const { estimatedBoardingWait } = await import('../web/routing/settings.js');
    const q = createEdgeQueue();
    for (let i = 0; i < 33000; i++) q.push(100000 + i);
    assert.equal(q.length, 33000);
    for (let i = 0; i < q.length; i++) assert.equal(q.at(i), 100000 + i);
    assert.equal(q.bytes, 3 * 16384 * 4);
    q.clear();
    assert.equal(q.length, 0);
    assert.equal(q.bytes, 0);
    q.push(42);
    assert.equal(q.at(0), 42);
    assert.equal(estimatedBoardingWait({ mode: 'metro' }), 2.5);
    assert.equal(estimatedBoardingWait({ mode: 'bus', interval_minutes: 11 }), 5.5);
    assert.equal(estimatedBoardingWait({ mode: 'bus', interval_minutes: 0 }), 4);
    assert.equal(estimatedBoardingWait({ mode: 'bus', interval_minutes: '12' }), 4);
}
