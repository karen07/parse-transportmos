import { legStartStopIndex, legEndStopIndex, relationKey } from './legs.js';
import { createRaptorLabels } from './raptor-labels.js';

// UI-independent bounded round engine. The app owns caching, cancellation and painting.
export function createRaptorEngine({
    stops,
    routes,
    walkTransfers,
    getMaxTravelMinutes,
    getWalkRadius,
    initialWalkMeters,
    boardingOptionsAtStop,
    boardingWaitForRoute,
    stopAllowsAlighting,
    routeEdgeMetrics,
    routeDirectionContinuations,
    stopDistanceMeters,
    routeSpeedMetersPerMin,
    isRouteEnabled,
    prepareItineraryMetrics,
    compareItineraries,
    routeLegPathKey,
    flattenEvidence,
    WALK_SPEED_M_PER_MIN,
    WALK_PREFERENCE_EXTRA,
    MODE_DISTANCE_FACTORS,
    MAX_EVIDENCE_PER_PATH,
    MAX_RAPTOR_ONBOARD_LABELS,
    MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE,
    MAX_RAPTOR_TRANSFER_LABELS_PER_STOP,
}) {
    const pruned = {
        onboard: 0,
        evidence: 0,
        transferSourceRoute: 0,
        transferSourceStop: 0,
        transferCandidateRoute: 0,
        transferCandidateStop: 0,
    };
    const {
        addRaptorTransferSource,
        flattenRaptorSources,
        raptorOnboardNodeKey,
        addRaptorOnboardState,
    } = createRaptorLabels({
        WALK_SPEED_M_PER_MIN,
        WALK_PREFERENCE_EXTRA,
        MAX_RAPTOR_ONBOARD_LABELS,
        MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE,
        MAX_RAPTOR_TRANSFER_LABELS_PER_STOP,
        pruned,
    });
    function itineraryDominates(a, b) {
        prepareItineraryMetrics(a);
        prepareItineraryMetrics(b);
        return (
            a.totalMinutes <= b.totalMinutes + 1e-7 &&
            a.walkMeters <= b.walkMeters + 1e-7 &&
            a.boardings <= b.boardings &&
            (a.totalMinutes < b.totalMinutes - 1e-7 ||
                a.walkMeters < b.walkMeters - 1e-7 ||
                a.boardings < b.boardings)
        );
    }

    function cloneLegParts(parts) {
        return parts.slice();
    }

    function initialRideLeg(routeKey, direction, boardPos) {
        const stopIndex = direction.stops[boardPos];

        return {
            routeKey: routeKey,
            direction: direction,
            startStopIndex: stopIndex,
            endStopIndex: stopIndex,
            startPos: boardPos,
            endPos: boardPos,
            rideStops: 0,
            parts: [
                {
                    routeKey: routeKey,
                    direction: direction,
                    startPos: boardPos,
                    endPos: boardPos,
                },
            ],
        };
    }

    function extendRideLeg(leg, direction, nextPos) {
        const parts = cloneLegParts(leg.parts);
        const index = parts.length - 1;
        parts[index] = { ...parts[index], endPos: nextPos };

        return {
            ...leg,
            endStopIndex: direction.stops[nextPos],
            endPos: nextPos,
            rideStops: leg.rideStops + 1,
            parts: parts,
        };
    }

    function continueRideLeg(leg, nextDirection, terminalMinutes = 0) {
        const parts = cloneLegParts(leg.parts);
        parts.push({
            routeKey: leg.routeKey,
            direction: nextDirection,
            startPos: 0,
            endPos: 0,
            terminalMinutes: terminalMinutes,
        });

        return {
            ...leg,
            endStopIndex: nextDirection.stops[0],
            endPos: 0,
            parts: parts,
        };
    }

    const estimatedTransferArcs = new Set(walkTransfers.estimatedArcs ?? []);

    function itineraryFromRaptorState(state) {
        const transferCount = state.transfersUsed;
        const legs = transferCount === 2 ? state.legs : state.legs.concat([state.currentLeg]);
        const walkMinutes = state.walkMeters / WALK_SPEED_M_PER_MIN;
        const candidate = {
            type:
                transferCount === 0 ? 'direct' : transferCount === 1 ? 'transfer' : 'two-transfer',
            walkMeters: state.walkMeters,
            walkMinutes: walkMinutes,
            rideStops: state.rideStops,
            initialWalk: state.initialWalk,
            transitMeters: state.transitMeters,
            boardings: transferCount + 1,
            totalMinutes: state.elapsedMinutes,
            generalizedMinutes: state.elapsedMinutes + walkMinutes * WALK_PREFERENCE_EXTRA,
            leg1: legs[0],
        };

        if (transferCount >= 1) {
            const transfer = state.transfers[0];
            candidate.leg2 = legs[1];
            candidate.transferWalk = transfer.walkMeters;
            candidate.transferEstimated = transfer.estimated;
            candidate.transferAlightStopIndex = transfer.alightStopIndex;
            candidate.transferBoardStopIndex = transfer.boardStopIndex;
        }

        if (transferCount >= 2) {
            const transfer = state.transfers[1];
            candidate.leg3 = state.currentLeg;
            candidate.secondTransferWalk = transfer.walkMeters;
            candidate.secondTransferEstimated = transfer.estimated;
            candidate.secondTransferAlightStopIndex = transfer.alightStopIndex;
            candidate.secondTransferBoardStopIndex = transfer.boardStopIndex;
        }

        return candidate;
    }

    function candidateLegs(candidate) {
        const result = [];

        if (candidate.leg1) {
            result.push(candidate.leg1);
        }

        if (candidate.leg2) {
            result.push(candidate.leg2);
        }

        if (candidate.leg3) {
            result.push(candidate.leg3);
        }

        return result;
    }

    function candidateTransfers(candidate) {
        const result = [];

        if (candidate.leg2) {
            result.push({
                alightStopIndex: candidate.transferAlightStopIndex,
                boardStopIndex: candidate.transferBoardStopIndex,
                walkMeters: candidate.transferWalk || 0,
                estimated: candidate.transferEstimated,
            });
        }

        if (candidate.leg3) {
            result.push({
                alightStopIndex: candidate.secondTransferAlightStopIndex,
                boardStopIndex: candidate.secondTransferBoardStopIndex,
                walkMeters: candidate.secondTransferWalk || 0,
                estimated: candidate.secondTransferEstimated,
            });
        }

        return result;
    }

    function evidenceLegKey(leg) {
        return (
            leg.routeKey +
            ':' +
            String(legStartStopIndex(leg)) +
            '-' +
            String(legEndStopIndex(leg)) +
            ':' +
            routeLegPathKey(leg)
        );
    }

    function searchEvidencePathKey(candidate) {
        return candidateLegs(candidate).map(evidenceLegKey).join('>');
    }

    function completedEvidenceLegKey(keys, leg) {
        let key = keys.get(leg);
        if (key === undefined) {
            key = evidenceLegKey(leg);
            keys.set(leg, key);
        }
        return key;
    }

    function updateSearchEvidence(evidence, stopIndex, candidate, finalLegKeys = null) {
        const pathKey = finalLegKeys
            ? completedEvidenceLegKey(finalLegKeys, candidate.leg1) +
              '>' +
              completedEvidenceLegKey(finalLegKeys, candidate.leg2) +
              '>' +
              evidenceLegKey(candidate.leg3)
            : searchEvidencePathKey(candidate);
        let byPath = evidence.get(stopIndex);

        if (!byPath) {
            byPath = new Map();
            evidence.set(stopIndex, byPath);
        }

        let bucket = byPath.get(pathKey);
        if (finalLegKeys && !bucket && MAX_EVIDENCE_PER_PATH > 0) {
            byPath.set(pathKey, [candidate]);
            return;
        }
        bucket = bucket || [];

        if (bucket.some((item) => itineraryDominates(item, candidate))) {
            return;
        }

        bucket = bucket.filter((item) => !itineraryDominates(candidate, item));
        bucket.push(candidate);
        bucket.sort(compareItineraries);

        if (bucket.length > MAX_EVIDENCE_PER_PATH) {
            pruned.evidence += bucket.length - MAX_EVIDENCE_PER_PATH;
            bucket = bucket.slice(0, MAX_EVIDENCE_PER_PATH);
        }

        byPath.set(pathKey, bucket);
    }

    function* seedRaptorRoundSteps(boardSources, roundIndex) {
        const nodeLabels = new Map();
        const queue = [];

        let seededStops = 0;
        for (const [boardStopIndex, byLastRoute] of boardSources.entries()) {
            if (++seededStops % 8 === 0) yield null;
            const sources = flattenRaptorSources(byLastRoute);
            const options = boardingOptionsAtStop(boardStopIndex);

            for (const source of sources) {
                for (const option of options) {
                    if (source.lastRouteKey && source.lastRouteKey === option.routeKey) {
                        continue;
                    }

                    const boardingTime =
                        source.elapsedMinutes + boardingWaitForRoute(option.routeKey);
                    if (boardingTime > getMaxTravelMinutes() + 0.00001) continue;
                    addRaptorOnboardState(nodeLabels, queue, {
                        routeKey: option.routeKey,
                        direction: option.direction,
                        pos: option.boardPos,
                        transfersUsed: roundIndex,
                        elapsedMinutes: boardingTime,
                        walkMeters: source.walkMeters,
                        initialWalk: source.initialWalk,
                        rideStops: source.rideStops,
                        transitMeters: source.transitMeters,
                        legs: source.legs,
                        currentLeg: initialRideLeg(
                            option.routeKey,
                            option.direction,
                            option.boardPos,
                        ),
                        transfers: source.transfers,
                    });
                }
            }
        }

        return { nodeLabels: nodeLabels, queue: queue };
    }

    function* scanRaptorRoundSteps(boardSources, roundIndex, onEvidence = null, onRideEdge = null) {
        const seeded = yield* seedRaptorRoundSteps(boardSources, roundIndex);
        const nodeLabels = seeded.nodeLabels;
        const queue = seeded.queue;
        const evidence = new Map();
        const finalLegKeys = roundIndex === 2 ? new WeakMap() : null;
        let head = 0;

        while (head < queue.length) {
            const state = queue[head++];
            if (head % 128 === 0) yield null;
            const nodeKey = raptorOnboardNodeKey(state);
            const currentBucket = nodeLabels.get(nodeKey);

            if (!currentBucket || !currentBucket.includes(state)) {
                continue;
            }
            if (state.elapsedMinutes > getMaxTravelMinutes() + 0.00001) continue;

            const currentStopIndex = state.direction.stops[state.pos];

            if (
                onRideEdge &&
                state.pos > 0 &&
                state.currentLeg.rideStops > 0 &&
                state.elapsedMinutes <= getMaxTravelMinutes() + 1e-7
            ) {
                onRideEdge(state.routeKey, state.direction, state.pos, roundIndex);
            }

            if (state.currentLeg.rideStops > 0 && stopAllowsAlighting(state.direction, state.pos)) {
                const candidate = itineraryFromRaptorState(state);
                updateSearchEvidence(evidence, currentStopIndex, candidate, finalLegKeys);
                if (onEvidence) onEvidence(currentStopIndex, candidate, roundIndex);
            }

            if (state.pos + 1 < state.direction.stops.length) {
                const metrics = routeEdgeMetrics(state.routeKey, state.direction, state.pos);

                if (!metrics) {
                    continue;
                }

                const nextPos = state.pos + 1;
                if (state.elapsedMinutes + metrics.minutes > getMaxTravelMinutes() + 0.00001)
                    continue;
                addRaptorOnboardState(nodeLabels, queue, {
                    ...state,
                    pos: nextPos,
                    elapsedMinutes: state.elapsedMinutes + metrics.minutes,
                    rideStops: state.rideStops + 1,
                    transitMeters: state.transitMeters + metrics.distance,
                    currentLeg: extendRideLeg(state.currentLeg, state.direction, nextPos),
                });
                continue;
            }

            const route = routes[state.routeKey];
            const continuations = routeDirectionContinuations(route);

            for (const next of continuations.get(relationKey(state.direction)) || []) {
                const nextDirection = next.direction;
                if (!nextDirection.stops || nextDirection.stops.length === 0) {
                    continue;
                }

                const gapMeters =
                    stopDistanceMeters(currentStopIndex, nextDirection.stops[0]) *
                    MODE_DISTANCE_FACTORS[route.mode || route.route];
                const gapMinutes =
                    gapMeters / routeSpeedMetersPerMin(state.routeKey) + next.terminalMinutes;
                if (state.elapsedMinutes + gapMinutes > getMaxTravelMinutes() + 0.00001) continue;
                addRaptorOnboardState(nodeLabels, queue, {
                    ...state,
                    direction: nextDirection,
                    pos: 0,
                    elapsedMinutes: state.elapsedMinutes + gapMinutes,
                    transitMeters: state.transitMeters + gapMeters,
                    currentLeg: continueRideLeg(
                        state.currentLeg,
                        nextDirection,
                        next.terminalMinutes,
                    ),
                });
            }
        }

        return evidence;
    }

    function scanRaptorRound(boardSources, roundIndex) {
        const iterator = scanRaptorRoundSteps(boardSources, roundIndex);
        while (true) {
            const next = iterator.next();
            if (next.done) return next.value;
        }
    }

    function bestRaptorTransferCandidates(byPath) {
        const byLastRoute = new Map();

        for (const candidate of flattenEvidence(byPath)) {
            const legs = candidateLegs(candidate);
            const lastLeg = legs[legs.length - 1];

            if (!lastLeg) {
                continue;
            }

            const routeKey = lastLeg.routeKey;
            let bucket = byLastRoute.get(routeKey) || [];

            if (bucket.some((item) => itineraryDominates(item, candidate))) {
                continue;
            }

            bucket = bucket.filter((item) => !itineraryDominates(candidate, item));
            bucket.push(candidate);
            bucket.sort(compareItineraries);

            if (bucket.length > MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE) {
                pruned.transferCandidateRoute +=
                    bucket.length - MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE;
                bucket = bucket.slice(0, MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE);
            }

            byLastRoute.set(routeKey, bucket);
        }

        const result = [];

        for (const bucket of byLastRoute.values()) {
            result.push(...bucket);
        }

        result.sort(compareItineraries);
        pruned.transferCandidateStop += Math.max(
            0,
            result.length - MAX_RAPTOR_TRANSFER_LABELS_PER_STOP,
        );
        return result.slice(0, MAX_RAPTOR_TRANSFER_LABELS_PER_STOP);
    }

    const transferStats = { arcsScanned: 0, cpuMs: 0, steps: 0 };

    function* buildRaptorTransferSourcesSteps(evidence) {
        const result = new Map();
        // Check enabled routes once per round, not for every transfer edge.
        const canBoard = new Uint8Array(stops.length);
        for (let index = 0; index < stops.length; ++index) {
            canBoard[index] = stops[index].routes.some(isRouteEnabled) ? 1 : 0;
        }

        let scanned = 0;
        for (const [alightStopIndex, byPath] of evidence.entries()) {
            if (++scanned % 16 === 0) yield null;
            const candidates = bestRaptorTransferCandidates(byPath);

            for (const candidate of candidates) {
                prepareItineraryMetrics(candidate);
                if (candidate.totalMinutes > getMaxTravelMinutes() + 0.00001) continue;
                const legs = candidateLegs(candidate);
                const lastLeg = legs[legs.length - 1];
                if (!lastLeg) continue;
                const transfers = candidateTransfers(candidate);
                const offsets = walkTransfers.offsets;
                for (
                    let edge = offsets[alightStopIndex];
                    edge < offsets[alightStopIndex + 1];
                    ++edge
                ) {
                    transferStats.arcsScanned++;
                    const boardStopIndex = walkTransfers.to[edge];
                    const transferWalk = walkTransfers.meters[edge];
                    if (transferWalk > getWalkRadius() + 0.00001) continue;
                    if (!canBoard[boardStopIndex]) continue;
                    if ((edge & 255) === 0) yield null;
                    const arrival = candidate.totalMinutes + transferWalk / WALK_SPEED_M_PER_MIN;
                    if (arrival > getMaxTravelMinutes() + 0.00001) continue;
                    const source = {
                        elapsedMinutes: arrival,
                        walkMeters: candidate.walkMeters + transferWalk,
                        initialWalk: candidate.initialWalk,
                        rideStops: candidate.rideStops,
                        transitMeters: candidate.transitMeters,
                        legs: legs,
                        transfers: transfers.concat([
                            {
                                alightStopIndex: alightStopIndex,
                                boardStopIndex: boardStopIndex,
                                walkMeters: transferWalk,
                                estimated: estimatedTransferArcs.has(edge),
                            },
                        ]),
                        lastRouteKey: lastLeg.routeKey,
                    };
                    addRaptorTransferSource(result, boardStopIndex, source);
                }
            }
        }

        return result;
    }

    function buildRaptorTransferSources(evidence) {
        const iterator = buildRaptorTransferSourcesSteps(evidence);
        while (true) {
            const next = iterator.next();
            if (next.done) return next.value;
        }
    }

    function createInitialRaptorSources(nearbyStops) {
        const result = new Map();

        for (const boardStopIndex of nearbyStops) {
            const initialWalk = initialWalkMeters(boardStopIndex);

            if (
                !Number.isFinite(initialWalk) ||
                initialWalk < 0 ||
                initialWalk > getWalkRadius() + 0.00001
            )
                continue;
            const arrival = initialWalk / WALK_SPEED_M_PER_MIN;
            if (arrival > getMaxTravelMinutes() + 0.00001) continue;
            addRaptorTransferSource(result, boardStopIndex, {
                elapsedMinutes: arrival,
                walkMeters: initialWalk,
                initialWalk: initialWalk,
                rideStops: 0,
                transitMeters: 0,
                legs: [],
                transfers: [],
                lastRouteKey: null,
            });
        }

        return result;
    }

    return {
        scanRaptorRound,
        scanRaptorRoundSteps,
        buildRaptorTransferSources,
        buildRaptorTransferSourcesSteps,
        createInitialRaptorSources,
        candidateLegs,
        candidateTransfers,
        transferStats,
        pruned,
    };
}
