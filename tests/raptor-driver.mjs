import fs from 'node:fs';
import assert from 'node:assert/strict';
import { createReachabilitySearch } from '../web/routing/reachability.js';
import { createRaptorEngine } from '../web/routing/raptor.js';
import { createItineraryOrdering } from '../web/routing/itinerary-order.js';
import { legParts, relationKey } from '../web/routing/legs.js';

export function runCase(c, detailed = false, trace = null) {
    const routes = Object.fromEntries(
        c.routes.map((r, i) => [
            String(i),
            {
                mode: 'bus',
                directions: [{ ...r, direction_id: i }],
                wait: r.wait,
            },
        ]),
    );
    const stops = Array.from({ length: c.n }, (_, i) => ({
        routes: Object.keys(routes).filter((key) => routes[key].directions[0].stops.includes(i)),
    }));
    const offsets = [0],
        to = [],
        meters = [],
        estimatedArcs = [];
    for (let i = 0; i < c.n; ++i) {
        for (const [a, b, m, estimated] of c.transfers)
            if (a === i) {
                if (estimated) estimatedArcs.push(to.length);
                to.push(b);
                meters.push(m);
            }
        offsets.push(to.length);
    }
    const flattenEvidence = (byPath) => [...byPath.values()].flat();
    const prepareItineraryMetrics = (c) => c;
    const engine = createRaptorEngine({
        stops,
        routes,
        walkTransfers: { offsets, to, meters, estimatedArcs },
        getMaxTravelMinutes: () => c.limit,
        getWalkRadius: () => c.radius,
        initialWalkMeters: (i) => c.initial[i] ?? Infinity,
        boardingOptionsAtStop: (i) =>
            stops[i].routes.flatMap((routeKey) => {
                if (c.disabled?.includes(Number(routeKey))) return [];
                const direction = routes[routeKey].directions[0];
                return direction.stops.flatMap((s, boardPos) =>
                    s === i && direction.roles[boardPos] !== 'exit'
                        ? [{ routeKey, direction, boardPos }]
                        : [],
                );
            }),
        boardingWaitForRoute: (key) => routes[key].wait,
        stopAllowsAlighting: (d, pos) => d.roles[pos] !== 'entry',
        routeEdgeMetrics: (_, d, pos) =>
            d.times[pos] === null ? null : { minutes: d.times[pos], distance: d.times[pos] * 100 },
        routeDirectionContinuations: () => new Map(),
        stopDistanceMeters: () => 0,
        routeSpeedMetersPerMin: () => 100,
        isRouteEnabled: (k) => !c.disabled?.includes(Number(k)),
        prepareItineraryMetrics,
        ...createItineraryOrdering(prepareItineraryMetrics),
        routeLegPathKey: (leg) =>
            legParts(leg)
                .map((p) => [relationKey(p.direction), p.startPos, p.endPos].join(':'))
                .join('>'),
        flattenEvidence,
        WALK_SPEED_M_PER_MIN: 80,
        WALK_PREFERENCE_EXTRA: 0.8,
        MODE_DISTANCE_FACTORS: { bus: 1 },
        MAX_EVIDENCE_PER_PATH: 4,
        MAX_RAPTOR_ONBOARD_LABELS: 6,
        MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE: 4,
        MAX_RAPTOR_TRANSFER_LABELS_PER_STOP: 24,
    });
    const nearby = Object.keys(c.initial).map(Number);
    let sources = engine.createInitialRaptorSources(nearby);
    const baseline = [];
    for (let round = 0; round < 3; ++round) {
        let evidence;
        if (trace) {
            const events = [];
            const started = performance.now();
            const iterator = engine.scanRaptorRoundSteps(
                sources,
                round,
                (stop, candidate, tier) => events.push([stop, candidate, tier]),
                (key, direction, pos, tier) =>
                    events.push([key, relationKey(direction), pos, tier]),
            );
            while (true) {
                const next = iterator.next();
                if (next.done) {
                    evidence = next.value;
                    break;
                }
            }
            trace.rounds.push({
                ms: performance.now() - started,
                events,
                evidence: [...evidence].map(([stop, paths]) => [stop, [...paths]]),
                pruned: { ...engine.pruned },
            });
        } else {
            evidence = engine.scanRaptorRound(sources, round);
        }
        baseline.push(evidence);
        sources = engine.buildRaptorTransferSources(evidence);
    }
    const controller = createReachabilitySearch({
        cache: new Map(),
        limit: 4,
        rounds: 3,
        initialSources: engine.createInitialRaptorSources,
        scanRound: engine.scanRaptorRoundSteps,
        transferSources: engine.buildRaptorTransferSourcesSteps,
        flattenEvidence,
    });
    const result = controller.sync('fixture', 3, () => nearby);
    assert.deepEqual(result.evidence, baseline);
    const rounds = result.evidence.map((evidence) =>
        Object.fromEntries(
            [...evidence].map(([stop, paths]) => [
                stop,
                detailed
                    ? flattenEvidence(paths)
                    : Math.min(...flattenEvidence(paths).map((x) => x.totalMinutes)),
            ]),
        ),
    );
    return rounds;
}
if (process.argv[1]?.endsWith('raptor-driver.mjs')) {
    const cases = JSON.parse(fs.readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(cases.map((c) => runCase(c))));
}
