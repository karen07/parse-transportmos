import assert from 'node:assert/strict';
import { createReachabilitySearch } from '../web/routing/reachability.js';
import { createCoverageRenderer } from '../web/rendering/coverage.js';
import { directionCodec } from '../web/routing/engine-wire.js';
import { createEngineClient } from '../web/routing/engine-client.js';

// Bounded evidence messages preserve direction identity and map order. A partial
// reply is never committed, including cancellation between chunks.
{
    const direction = { stops: [0, 1] };
    const routes = { bus: { directions: [direction] } };
    const codec = directionCodec(routes);
    const candidate = { totalMinutes: 1, leg1: { direction, parts: [{ direction }] } };
    const evidence = [
        new Map([
            [0, new Map()],
            [
                1,
                new Map([
                    ...Array.from({ length: 300 }, (_, i) => ['p' + i, [candidate]]),
                    ['empty', []],
                ]),
            ],
        ]),
        new Map(),
        new Map(),
    ];
    const batches = [...codec.evidenceBatches(evidence)];
    assert.equal(batches.length, 3);
    assert(batches.every((batch) => batch.length <= 128));
    const listeners = new Map();
    const sent = [];
    const client = createEngineClient(
        {
            postMessage: (m) => sent.push(m),
            terminate() {},
            addEventListener: (name, cb) => listeners.set(name, cb),
        },
        routes,
    );
    const emit = (data) => listeners.get('message')({ data });
    const first = client.search({}, 1, {});
    const id = sent.at(-1).id;
    emit({ type: 'engine-evidence', token: 1, id, rounds: 3, entries: batches[0] });
    client.begin(2);
    assert.equal(await first, null);
    const second = client.search({}, 2, {});
    const nextId = sent.at(-1).id;
    emit({ type: 'engine-result', token: 1, id, value: { evidenceRounds: 3 } });
    for (const entries of batches)
        emit({ type: 'engine-evidence', token: 2, id: nextId, rounds: 3, entries });
    emit({ type: 'engine-result', token: 2, id: nextId, value: { evidenceRounds: 3 } });
    const result = await second;
    assert.deepEqual(result.evidence, evidence);
    assert.equal(result.evidence[0].get(1).get('p0')[0].leg1.direction, direction);
    assert.equal(result.evidence[0].get(1).get('p0')[0].leg1.parts[0].direction, direction);
}

// Both entry points share round lifetime and do not publish incomplete rounds.
{
    const cache = new Map();
    let scanned = 0;
    const search = createReachabilitySearch({
        cache,
        limit: 4,
        rounds: 3,
        initialSources: () => new Map([[0, []]]),
        *scanRound(sources, round, onEvidence) {
            scanned++;
            const stop = round + 1;
            const candidate = { round };
            onEvidence?.(stop, candidate, round);
            yield;
            return new Map([[stop, new Map([['path', [candidate]]])]]);
        },
        *transferSources(evidence) {
            yield;
            return evidence;
        },
        flattenEvidence: (paths) => [...paths.values()].flat(),
    });
    const first = search.sync('origin', 1, () => [0]);
    assert.equal(first.builtRounds, 1);
    const events = [];
    const second = await search.run('origin', 3, {
        isCurrent: () => true,
        yieldTask: async () => {},
        warm: () => assert.fail('cached context must not warm'),
        getNearbyStops: () => assert.fail('cached context must not snap'),
        onEvidence: (stop, candidate, round, cached) => events.push([stop, round, !!cached]),
    });
    assert.equal(first, second);
    assert.equal(second.builtRounds, 3);
    assert.equal(scanned, 3);
    assert.deepEqual(events, [
        [1, 0, true],
        [2, 1, false],
        [3, 2, false],
    ]);
    assert.equal(
        search.sync('origin', 3, () => []),
        second,
    );
    let current = true;
    // Cancel between generator steps without publishing partial evidence.
    const clock = globalThis.performance;
    let tick = 0;
    globalThis.performance = { now: () => ++tick * 10 };
    try {
        const result = await search.run('cancel', 3, {
            isCurrent: () => current,
            yieldTask: async () => {
                current = false;
            },
            warm: async () => true,
            getNearbyStops: () => [0],
        });
        assert.equal(result, null);
        assert.equal(cache.get('cancel').builtRounds, 0);
        assert.equal(cache.get('cancel').evidence[0].size, 0);
    } finally {
        globalThis.performance = clock;
    }
}

// Exercise the real renderer's scheduling without browser layout dependencies.
{
    const callbacks = new Map();
    let frameId = 0;
    const canvases = [];
    const composites = [];
    const strokes = [];
    globalThis.window = { devicePixelRatio: 1 };
    globalThis.requestAnimationFrame = (fn) => {
        const id = ++frameId;
        callbacks.set(id, fn);
        return id;
    };
    globalThis.cancelAnimationFrame = (id) => callbacks.delete(id);
    globalThis.document = {
        createElement() {
            const index = canvases.length;
            const canvas = { style: {}, width: 300, height: 150, getContext: () => ctx };
            const ctx = {
                setTransform() {},
                clearRect() {},
                save() {},
                restore() {},
                beginPath() {},
                moveTo() {},
                lineTo() {},
                stroke() {
                    strokes.push(index);
                },
                drawImage(other) {
                    composites.push(canvases.indexOf(other));
                },
            };
            canvases.push(canvas);
            return canvas;
        },
    };
    const pane = { appendChild() {} };
    const map = {
        getPane: () => pane,
        getZoom: () => 15,
        getSize: () => ({ x: 300, y: 200 }),
        containerPointToLayerPoint: () => ({ x: 0, y: 0 }),
        getBounds: () => ({
            pad() {
                return this;
            },
            getWest: () => -1,
            getEast: () => 1,
            getSouth: () => -1,
            getNorth: () => 1,
        }),
        getPixelOrigin: () => ({ x: 0, y: 0 }),
    };
    const graph = {
        nodeCount: 2,
        edgeCount: 1,
        nodeXY: Int32Array.from([0, 0, 500, 0]),
        edgeAB: Uint32Array.from([0, 1]),
        edgeLengths: Float64Array.from([50]),
        edgeDirs: Uint8Array.from([1]),
    };
    let gridReads = 0;
    const grid = {
        minX: 0,
        maxX: 0,
        minY: 0,
        maxY: 0,
        dense: true,
        get: () => {
            gridReads++;
            return [0];
        },
    };
    const milestones = [];
    const noop = () => {};
    const renderer = createCoverageRenderer({
        map,
        leaflet: { point: (x, y) => ({ x, y }), DomUtil: { setPosition: noop } },
        graph,
        getGrid: () => grid,
        project: (x, y) => [x * 1000, y * 1000],
        originLon: 0,
        originLat: 0,
        getPoint: () => ({ lat: 0, lon: 0 }),
        getOpacity: () => 0.75,
        isDark: () => false,
        profilePhaseStart: noop,
        profilePhaseEnd: noop,
        onPaintStart: noop,
        onPaint: noop,
        onComposite: noop,
        onTinySkipped: noop,
        onTierMetric: (tier, metric) => milestones.push([tier, metric]),
        checkRenderIdle: noop,
    });
    const drain = () => {
        for (let i = 0; callbacks.size && i < 100; ++i) {
            const batch = [...callbacks.values()];
            callbacks.clear();
            for (const cb of batch) cb();
        }
        assert.equal(callbacks.size, 0);
    };
    const state = {
        remaining: Array.from({ length: 4 }, () => Float32Array.from([50, 0])),
        settled: Array.from({ length: 4 }, () => Uint8Array.from([1])),
        ready: [false, false, false, true],
        originBounds: [0, 0, 0, 0],
        originInterval: null,
    };
    renderer.clear();
    renderer.setResult(state);
    renderer.tierReady();
    drain();
    assert.deepEqual(strokes, [4]);
    assert.deepEqual(composites.slice(-4), [3, 2, 1, 4]);
    state.ready[0] = true;
    renderer.tierReady();
    drain();
    assert.deepEqual(renderer.snapshot().walkingLines, [1, 0, 0, 1]);
    assert.equal(renderer.pending(), false);
    const reads = gridReads;
    state.ready[1] = true;
    renderer.tierReady();
    drain();
    assert.equal(gridReads, reads);
    assert.equal(renderer.snapshot().viewportReuses, 1);
    assert.deepEqual(renderer.snapshot().walkingLines, [1, 1, 0, 1]);
    assert(milestones.some(([tier, metric]) => tier === 1 && metric === 'firstCompositeMs'));
    assert(milestones.some(([tier, metric]) => tier === 1 && metric === 'completeCompositeMs'));
    renderer.onZoomStart();
    assert.equal(canvases[0].style.visibility, 'hidden');
    renderer.onZoomEnd();
    renderer.redraw();
    renderer.redraw();
    assert.equal(callbacks.size, 1);
    drain();
    assert.equal(canvases[0].style.visibility, 'visible');
    assert(gridReads > reads);
    assert.deepEqual(renderer.snapshot().walkingPaintPending, [0, 0, 0, 0]);
    assert.equal(renderer.pending(), false);
    renderer.clear();
    assert.equal(renderer.hasResult(), false);
    assert.equal(renderer.snapshot().coverageComposites, 0);
    assert.equal(renderer.pending(), false);
}
console.log(
    'PASS: shared round lifecycle, cancellation, renderer tier order and viewport scheduling',
);
