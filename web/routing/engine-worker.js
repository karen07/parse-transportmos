import { createWalkingRouter } from './walking.js';
import { createCoverageEngine } from './coverage.js';
import { createRaptorEngine } from './raptor.js';
import { createReachabilitySearch } from './reachability.js';
import { createTravelMetrics, MODE_DISTANCE_FACTORS } from './metrics.js';
import { createItineraryOrdering } from './itinerary-order.js';
import { createContinuationPolicy } from './continuations.js';
import { legParts, relationKey, stopAllowsBoarding, stopAllowsAlighting } from './legs.js';
import { directionCodec } from './engine-wire.js';
import * as S from './settings.js';

export function createEngineService(
    data,
    config,
    post,
    yieldTask = () => new Promise((resolve) => setTimeout(resolve, 0)),
) {
    const { stops, routes, walking, walk_transfers: walkTransfers } = data;
    const router = createWalkingRouter(walking, stops);
    const coverage = createCoverageEngine(walking, router.terminals, router.walkSeeds, yieldTask);
    const codec = directionCodec(routes);
    const cache = new Map();
    let generation = -1,
        wave = null;
    const stopDistanceMeters = (a, b) =>
        Math.hypot(stops[a].x - stops[b].x, stops[a].y - stops[b].y);
    const boardingWaitForRoute = (key) => S.estimatedBoardingWait(routes[key]);
    const metrics = createTravelMetrics({
        ...S,
        routes,
        stopDistanceMeters,
        WALK_SPEED_M_PER_MIN: config.walk_speed,
        boardingWaitForRoute,
    });
    const routeDirectionContinuations = createContinuationPolicy({
        stopDistanceMeters,
        allowInferred: config.infer_through_service,
    });
    const edgeCache = new WeakMap();
    function routeEdgeMetrics(routeKey, direction, pos) {
        if (pos < 0 || pos + 1 >= direction.stops.length) return null;
        let entries = edgeCache.get(direction);
        if (!entries) edgeCache.set(direction, (entries = []));
        return (entries[pos] ??= metrics.legEstimatedMinutes({
            routeKey,
            direction,
            startStopIndex: direction.stops[pos],
            endStopIndex: direction.stops[pos + 1],
            startPos: pos,
            endPos: pos + 1,
            rideStops: 1,
        }));
    }
    const flattenEvidence = (byPath) => (byPath ? [...byPath.values()].flat() : []);
    const routeLegPathKey = (leg) =>
        legParts(leg)
            .map(
                (part) =>
                    (part.routeKey || leg.routeKey) +
                    ':' +
                    relationKey(part.direction) +
                    ':' +
                    part.startPos +
                    '-' +
                    part.endPos,
            )
            .join('>');
    function transit(request) {
        const modes = new Set(request.modes);
        const isRouteEnabled = (key) =>
            !!routes[key] && modes.has(routes[key].mode || routes[key].route);
        const boardingCache = new Map();
        function boardingOptionsAtStop(stop) {
            if (boardingCache.has(stop)) return boardingCache.get(stop);
            const keys = stops[stop].routes;
            const result = [];
            const indexed = data.boarding_index?.[stop];
            if (indexed) {
                for (let i = 0; i < indexed.length; i += 3) {
                    const routeKey = keys[indexed[i]];
                    if (isRouteEnabled(routeKey))
                        result.push({
                            routeKey,
                            direction: routes[routeKey].directions[indexed[i + 1]],
                            boardPos: indexed[i + 2],
                        });
                }
            } else {
                for (const routeKey of keys) {
                    if (!isRouteEnabled(routeKey)) continue;
                    for (const direction of routes[routeKey].directions) {
                        for (let p = 0; p < direction.stops.length; p++) {
                            if (direction.stops[p] === stop && stopAllowsBoarding(direction, p))
                                result.push({ routeKey, direction, boardPos: p });
                        }
                    }
                }
            }
            boardingCache.set(stop, result);
            return result;
        }
        const engine = createRaptorEngine({
            ...S,
            ...metrics,
            ...createItineraryOrdering(metrics.prepareItineraryMetrics),
            stops,
            routes,
            walkTransfers,
            MODE_DISTANCE_FACTORS,
            WALK_SPEED_M_PER_MIN: config.walk_speed,
            getMaxTravelMinutes: () => request.maxTravelMinutes,
            getWalkRadius: () => request.walkRadius,
            initialWalkMeters: (index) => request.distances.get(index) ?? Infinity,
            boardingOptionsAtStop,
            boardingWaitForRoute,
            stopAllowsAlighting,
            routeEdgeMetrics,
            routeDirectionContinuations,
            stopDistanceMeters,
            isRouteEnabled,
            routeLegPathKey,
            flattenEvidence,
        });
        return createReachabilitySearch({
            cache,
            limit: 1,
            rounds: S.RAPTOR_ROUNDS,
            initialSources: engine.createInitialRaptorSources,
            scanRound: engine.scanRaptorRoundSteps,
            transferSources: engine.buildRaptorTransferSourcesSteps,
            flattenEvidence,
        });
    }
    async function search(message) {
        const { id, token, args } = message;
        const controller = transit(args);
        let events = [];
        function flush() {
            if (events.length && token === generation)
                post({ type: 'engine-events', id, token, events });
            events = [];
        }
        function event(value) {
            if (!args.progress) return;
            events.push(value);
            if (events.length >= 512) flush();
        }
        const phaseStarts = new Map();
        const result = await controller.run(args.key, args.required, {
            isCurrent: () => token === generation,
            yieldTask: async () => {
                flush();
                await yieldTask();
            },
            warm: async () => true,
            getNearbyStops: () => args.nearbyStops,
            onEvidence: args.progress
                ? (stop, candidate, tier, cached) =>
                      event([
                          'evidence',
                          stop,
                          cached ? codec.packCandidate(candidate) : candidate.totalMinutes,
                          tier,
                          Boolean(cached),
                      ])
                : undefined,
            onRideEdge: args.progress
                ? (key, direction, pos, tier) =>
                      event(['ride', key, codec.encode(direction), pos, tier])
                : undefined,
            onStart(name) {
                phaseStarts.set(name, performance.now());
            },
            onEnd(name, details) {
                event(['phase', name, performance.now() - phaseStarts.get(name), details]);
            },
            onRoundDone: (tier) => {
                event(['round', tier]);
                flush();
            },
        });
        flush();
        if (!result || token !== generation) return null;
        const rounds = result.evidence.length;
        let started = performance.now();
        for (const entries of codec.evidenceBatches(result.evidence)) {
            if (token !== generation) return null;
            post({ type: 'engine-evidence', id, token, rounds, entries });
            if (performance.now() - started >= 7) {
                await yieldTask();
                started = performance.now();
            }
        }
        return {
            nearbyStops: result.nearbyStops,
            builtRounds: result.builtRounds,
            evidenceRounds: rounds,
            boardSources: null,
        };
    }
    async function walk(message) {
        const { token, args } = message;
        const steps = router.walkDijkstraSteps(args.seeds, args.limit, false, args.reverse);
        let started = performance.now();
        while (token === generation) {
            const step = steps.next();
            if (step.done) return step.value;
            if (performance.now() - started >= 8) {
                await yieldTask();
                started = performance.now();
            }
        }
        return null;
    }
    function beginWave(message) {
        const { token, args } = message;
        let active;
        active = coverage.start({
            ...args,
            token,
            isCurrent: () => token === generation && wave === active,
            onTier(tier) {
                const { state } = active;
                const remaining = state.remaining[tier],
                    settled = state.settled[tier];
                post(
                    {
                        type: 'engine-tier',
                        token,
                        tier,
                        remaining,
                        settled,
                        ready: state.ready[tier],
                        originBounds: state.originBounds,
                        originInterval: state.originInterval,
                        stats: active.stats(),
                    },
                    [remaining.buffer, settled.buffer],
                );
            },
            onIdle: () => post({ type: 'engine-idle', token, stats: active.stats() }),
            onError: (error) => post({ type: 'engine-wave-error', token, message: String(error) }),
        });
        wave = active;
        active.begin();
    }
    return async function handle(message) {
        const { type, id, token, args } = message;
        if (type === 'engine-generation') {
            if (token > generation) {
                generation = token;
                wave = null;
            }
            if (args?.release) coverage.release();
            return;
        }
        if (token !== generation) return;
        try {
            let value;
            if (type === 'engine-search') value = await search(message);
            else if (type === 'engine-walk') value = await walk(message);
            else if (type === 'engine-path') value = router.walkPath(...args);
            else if (type === 'engine-wave-start') {
                beginWave(message);
                return;
            } else if (type === 'engine-wave-close') {
                if (wave) {
                    for (const [node, radius] of args.sources)
                        wave.addSource(args.tier, node, radius);
                    wave.closeTier(args.tier);
                }
                return;
            } else if (type === 'engine-wave-finish') {
                wave?.finish();
                return;
            } else throw new Error('Unknown engine request');
            if (token === generation) post({ type: 'engine-result', id, token, value });
        } catch (error) {
            if (token === generation)
                post({
                    type: id ? 'engine-error' : 'engine-wave-error',
                    id,
                    token,
                    message: String(error.message || error),
                });
        }
    };
}
