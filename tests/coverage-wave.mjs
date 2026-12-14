// Exercise the production engine directly, without evaluating an app source slice.
import assert from 'node:assert/strict';
import { createCoverageEngine } from '../web/routing/coverage.js';

export function waveHarness(graph, stops, terminals, initialAnchor, radius = 400) {
    let state = null,
        generation = 1,
        anchor = initialAnchor;
    const ready = [];
    const engine = createCoverageEngine(
        graph,
        terminals,
        (a) => (a.node !== undefined ? [[a.node, 0]] : []),
        () => new Promise((resolve) => setImmediate(resolve)),
    );
    return {
        start() {
            const token = generation;
            const wave = engine.start({
                anchor,
                originRadius: radius,
                token,
                isCurrent: () => token === generation,
                onTier: () => ready.push(state.ready.slice()),
                onIdle: () => {},
                onError: (error) => {
                    throw error;
                },
            });
            state = wave.state;
            return {
                ...wave,
                addSource: (tier, index) => wave.addSource(tier, stops[index].walk_node, radius),
            };
        },
        state: () => state,
        ready,
        cancel: () => ++generation,
        setAnchor: (a) => {
            anchor = a;
        },
    };
}

export async function until(predicate) {
    for (let i = 0; i < 30000; ++i) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error('Coverage wave did not finish');
}

if (process.argv[1] && process.argv[1].endsWith('coverage-wave.mjs')) {
    const graph = {
        nodeCount: 5,
        nodeXY: Int32Array.from([0, 0, 500, 0, 1000, 0, 1500, 0, 750, 250]),
        offsets: Uint32Array.from([0, 1, 2, 3, 4, 5]),
        to: Uint32Array.from([1, 4, 3, 2, 2]),
        weight: Float32Array.from([50, 50, 50, 50, 50]),
        edgeAB: Uint32Array.from([0, 1]),
        edgeDirs: Uint8Array.from([2]),
        edgeLengths: Float64Array.from([50]),
    };
    const h = waveHarness(
        graph,
        [{ walk_node: 0 }, { walk_node: 4 }],
        new Set([4]),
        { node: 0 },
        75,
    );
    const wave = h.start();
    wave.begin();
    await until(() => wave.stats().completedTiers[3]);
    assert.deepEqual(h.ready, [[false, false, false, true]]);
    assert.equal(wave.idle(), false);
    wave.addSource(0, 0, 0);
    wave.addSource(0, 1, 0);
    wave.closeTier(0);
    wave.finish();
    await until(() => wave.idle());
    assert.deepEqual(Array.from(h.state().remaining[0]), [75, 25, 25, -1, 75]);
    assert.deepEqual(Array.from(h.state().remaining[3]), [75, 25, -1, -1, -1]);
    assert.deepEqual(wave.stats().completedTiers, [true, true, true, true]);
    h.cancel();
    const abandoned = h.start();
    abandoned.begin();
    abandoned.addSource(0, 1, 0);
    abandoned.closeTier(0); // scheduled, but not yet executing
    h.cancel();
    h.setAnchor({ edgeIndex: 0, t: 0.5, offset: 60 });
    const next = h.start();
    next.begin();
    next.finish();
    await until(() => next.idle());
    assert.deepEqual(h.state().originInterval, { id: 0, from: 0.5, to: 0.8 });
    assert.equal(h.state().settled[0].some(Boolean), false);
    assert.equal(abandoned.stats().completedTiers[0], false);
    console.log('PASS: production coverage wave, terminals, tiers, partial origin and reuse');
}
