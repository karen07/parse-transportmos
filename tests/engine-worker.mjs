import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createEngineClient } from '../web/routing/engine-client.js';
import { createWalkingRouter } from '../web/routing/walking.js';
import { createCoverageEngine } from '../web/routing/coverage.js';
const root = path.resolve(process.argv[2]);
const config = JSON.parse(fs.readFileSync(path.join(root, 'routes-config.json')));
const worker = new Worker(new URL('./engine-node-host.mjs', import.meta.url), {
    workerData: {
        worker: path.join(root, config.data_worker_file),
        data: path.join(root, config.data_file),
    },
});
let client;
const watchdog = setTimeout(() => {
    console.error('Engine integration timed out');
    process.exit(1);
}, 20000);
try {
    const ready = await new Promise((resolve, reject) => {
        worker.on('error', reject);
        worker.on('message', (m) => {
            if (m.type === 'ready') resolve(m);
            if (m.type === 'error') reject(Error(m.message));
        });
        worker.postMessage({ url: 'fixture', engineConfig: config });
    });
    assert.equal(ready.engine, true);
    const data = ready.data;
    assert.equal(data.routes['bus:1'].interval_minutes, 12);
    assert.equal(data.walking.offsets, undefined);
    assert(data.walking.nodeXY.length > 0 && data.walking.edgeAB.length > 0);
    const adapter = {
        postMessage: (m) => worker.postMessage(m),
        terminate: () => worker.terminate(),
        addEventListener: (type, cb) =>
            worker.on(type, (value) => cb(type === 'message' ? { data: value } : value)),
    };
    client = createEngineClient(adapter, data.routes);
    const router = createWalkingRouter(data.walking, data.stops);
    const seeds = [[data.stops[0].walk_node, 0]],
        limit = 400;
    const actual = await client.request('engine-walk', { seeds, limit, reverse: false }, 1);
    const expected = router.walkDijkstra(seeds, limit);
    assert.deepEqual(actual, expected);
    const reverse = await client.request('engine-walk', { seeds, limit, reverse: true }, 1);
    assert.deepEqual(reverse, router.walkDijkstra(seeds, limit, false, true));
    const args = {
        key: 'fixture',
        required: 1,
        modes: ['bus'],
        maxTravelMinutes: 60,
        walkRadius: limit,
        nearbyStops: [0],
        distances: new Map([[0, 0]]),
        progress: true,
    };
    const events = [];
    const result = await client.search(args, 1, {
        onEvidence: (...x) => events.push(x),
        onRideEdge: (...x) => events.push(x),
        onRoundDone: (t) => events.push(['round', t]),
    });
    assert(result.evidence[0].has(2));
    const direction = data.routes['bus:1'].directions[0];
    for (const paths of result.evidence[0].values())
        for (const bucket of paths.values())
            for (const candidate of bucket) assert.equal(candidate.leg1.direction, direction);
    assert(events.some((e) => e[0] === 'round' && e[1] === 0));
    // A second request reuses the first round and extends the cached search.
    const extended = await client.search({ ...args, required: 3 }, 1, {});
    assert.equal(extended.builtRounds, 3);
    assert.deepEqual(extended.evidence[0], result.evidence[0]);
    const pathRequest = router.prepareWalkPolyline([-100, 0], [-50, 0], 400, 0, 1);
    const pathNodes = await client.request(
        'engine-path',
        [pathRequest.seeds, pathRequest.candidates, 400],
        1,
    );
    assert.deepEqual(
        router.finishWalkPolyline(pathRequest, pathNodes),
        router.walkPolylineXY([-100, 0], [-50, 0], 400, 0, 1),
    );
    const originInfo = { interval: null, seeds };
    let remoteWave;
    await new Promise((resolve, reject) => {
        remoteWave = client.startWave({
            token: 1,
            anchor: { node: seeds[0][0] },
            originRadius: limit,
            originInfo,
            isCurrent: () => true,
            onTier() {},
            onIdle: resolve,
            onError: reject,
        });
        remoteWave.begin();
        remoteWave.addSource(0, 4, 200);
        remoteWave.finish();
    });
    const localEngine = createCoverageEngine(
        router.ensureCSR(),
        router.terminals,
        router.walkSeeds,
        () => new Promise((resolve) => setImmediate(resolve)),
    );
    let localWave;
    await new Promise((resolve, reject) => {
        localWave = localEngine.start({
            token: 1,
            anchor: { node: seeds[0][0] },
            originRadius: limit,
            isCurrent: () => true,
            onTier() {},
            onIdle: resolve,
            onError: reject,
        });
        localWave.begin();
        localWave.addSource(0, 4, 200);
        localWave.finish();
    });
    assert.deepEqual(remoteWave.state.remaining, localWave.state.remaining);
    assert.deepEqual(remoteWave.state.settled, localWave.state.settled);
    // Cancellation discards the pending reply and the new generation works.
    const pending = client.request('engine-walk', { seeds, limit }, 2);
    client.begin(3);
    assert.equal(await pending, null);
    assert.deepEqual(await client.request('engine-walk', { seeds, limit }, 3), expected);
    console.log(
        'PASS: persistent production Worker, transfers, RAPTOR, paths, waves and cancellation',
    );
} finally {
    clearTimeout(watchdog);
    await worker.terminate();
}
