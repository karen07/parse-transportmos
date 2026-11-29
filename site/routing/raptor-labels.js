import { legStartStopIndex, legEndStopIndex, relationKey } from './legs.js';

export function createRaptorLabels({
    WALK_SPEED_M_PER_MIN,
    WALK_PREFERENCE_EXTRA,
    MAX_RAPTOR_ONBOARD_LABELS,
    MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE,
    MAX_RAPTOR_TRANSFER_LABELS_PER_STOP,
    pruned = {},
}) {
    function countPruned(key, count) {
        pruned[key] = (pruned[key] || 0) + count;
    }
    function raptorSourcePathKey(source) {
        if (!source.legs || source.legs.length === 0) {
            return 'walk';
        }

        return source.legs
            .map(
                (leg) =>
                    leg.routeKey +
                    ':' +
                    String(legStartStopIndex(leg)) +
                    '-' +
                    String(legEndStopIndex(leg)),
            )
            .join('>');
    }

    function raptorSourceDominates(a, b) {
        const noSlower = a.elapsedMinutes <= b.elapsedMinutes + 1e-7;
        const noMoreWalk = a.walkMeters <= b.walkMeters + 1e-7;
        const strictlyBetter =
            a.elapsedMinutes < b.elapsedMinutes - 1e-7 || a.walkMeters < b.walkMeters - 1e-7;

        return noSlower && noMoreWalk && strictlyBetter;
    }

    function raptorSourceScore(source) {
        return (
            source.elapsedMinutes +
            (source.walkMeters / WALK_SPEED_M_PER_MIN) * WALK_PREFERENCE_EXTRA
        );
    }

    function addRaptorTransferSource(sourcesByStop, stopIndex, source) {
        let byLastRoute = sourcesByStop.get(stopIndex);

        if (!byLastRoute) {
            byLastRoute = new Map();
            sourcesByStop.set(stopIndex, byLastRoute);
        }

        const lastRouteKey = source.lastRouteKey || '';
        let bucket = byLastRoute.get(lastRouteKey) || [];

        if (bucket.some((item) => raptorSourceDominates(item, source))) {
            return false;
        }

        bucket = bucket.filter((item) => !raptorSourceDominates(source, item));

        const pathKey = raptorSourcePathKey(source);
        const samePathIndex = bucket.findIndex(
            (item) =>
                raptorSourcePathKey(item) === pathKey &&
                Math.abs(item.elapsedMinutes - source.elapsedMinutes) <= 1e-7 &&
                Math.abs(item.walkMeters - source.walkMeters) <= 1e-7,
        );

        if (samePathIndex >= 0) {
            const current = bucket[samePathIndex];

            if (raptorSourceScore(current) <= raptorSourceScore(source)) {
                return false;
            }

            bucket.splice(samePathIndex, 1);
        }

        bucket.push(source);
        bucket.sort((a, b) => raptorSourceScore(a) - raptorSourceScore(b));

        if (bucket.length > MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE) {
            countPruned(
                'transferSourceRoute',
                bucket.length - MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE,
            );
            bucket = bucket.slice(0, MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE);
        }

        byLastRoute.set(lastRouteKey, bucket);

        const all = [];

        for (const [routeKey, routeBucket] of byLastRoute.entries()) {
            for (const item of routeBucket) {
                all.push({ routeKey: routeKey, source: item });
            }
        }

        if (all.length > MAX_RAPTOR_TRANSFER_LABELS_PER_STOP) {
            countPruned('transferSourceStop', all.length - MAX_RAPTOR_TRANSFER_LABELS_PER_STOP);
            all.sort((a, b) => raptorSourceScore(a.source) - raptorSourceScore(b.source));
            const keep = new Set(
                all.slice(0, MAX_RAPTOR_TRANSFER_LABELS_PER_STOP).map((item) => item.source),
            );

            for (const [routeKey, routeBucket] of byLastRoute.entries()) {
                const filtered = routeBucket.filter((item) => keep.has(item));

                if (filtered.length) {
                    byLastRoute.set(routeKey, filtered);
                } else {
                    byLastRoute.delete(routeKey);
                }
            }
        }

        return true;
    }

    function flattenRaptorSources(byLastRoute) {
        const result = [];

        if (!byLastRoute) {
            return result;
        }

        for (const bucket of byLastRoute.values()) {
            result.push(...bucket);
        }

        return result;
    }

    function raptorOnboardNodeKey(state) {
        // A freshly boarded state cannot alight until it has traversed a ride edge.
        return [
            state.routeKey,
            relationKey(state.direction),
            String(state.pos),
            state.currentLeg.rideStops > 0 ? 'ridden' : 'boarded',
        ].join('|');
    }

    function raptorOnboardPathKey(state) {
        return [
            ...state.legs.map((leg) => leg.routeKey),
            state.routeKey,
            String(legStartStopIndex(state.currentLeg)),
        ].join('>');
    }

    function raptorOnboardDominates(a, b) {
        const noSlower = a.elapsedMinutes <= b.elapsedMinutes + 1e-7;
        const noMoreWalk = a.walkMeters <= b.walkMeters + 1e-7;
        const strictlyBetter =
            a.elapsedMinutes < b.elapsedMinutes - 1e-7 || a.walkMeters < b.walkMeters - 1e-7;

        return noSlower && noMoreWalk && strictlyBetter;
    }

    function raptorOnboardScore(state) {
        return (
            state.elapsedMinutes + (state.walkMeters / WALK_SPEED_M_PER_MIN) * WALK_PREFERENCE_EXTRA
        );
    }

    function addRaptorOnboardState(nodeLabels, queue, state) {
        const nodeKey = raptorOnboardNodeKey(state);
        let bucket = nodeLabels.get(nodeKey);
        const finalRound = state.transfersUsed === 2;
        if (finalRound && !bucket && MAX_RAPTOR_ONBOARD_LABELS > 0) {
            nodeLabels.set(nodeKey, [state]);
            queue.push(state);
            return true;
        }
        if (finalRound && bucket?.length === 1 && MAX_RAPTOR_ONBOARD_LABELS > 0) {
            const current = bucket[0];
            if (raptorOnboardDominates(current, state)) return false;
            if (raptorOnboardDominates(state, current)) {
                nodeLabels.set(nodeKey, [state]);
                queue.push(state);
                return true;
            }
        }
        bucket = bucket || [];

        if (bucket.some((item) => raptorOnboardDominates(item, state))) {
            return false;
        }

        bucket = bucket.filter((item) => !raptorOnboardDominates(state, item));

        // In the final round, only equal-metric labels need a path key.
        let pathKey = finalRound ? undefined : raptorOnboardPathKey(state);
        const samePathIndex = bucket.findIndex((item) => {
            if (finalRound) {
                if (
                    Math.abs(item.elapsedMinutes - state.elapsedMinutes) > 1e-7 ||
                    Math.abs(item.walkMeters - state.walkMeters) > 1e-7
                )
                    return false;
                pathKey ??= raptorOnboardPathKey(state);
            }
            return (
                raptorOnboardPathKey(item) === pathKey &&
                Math.abs(item.elapsedMinutes - state.elapsedMinutes) <= 1e-7 &&
                Math.abs(item.walkMeters - state.walkMeters) <= 1e-7
            );
        });

        if (samePathIndex >= 0) {
            const current = bucket[samePathIndex];

            if (raptorOnboardScore(current) <= raptorOnboardScore(state)) {
                return false;
            }

            bucket.splice(samePathIndex, 1);
        }

        bucket.push(state);
        bucket.sort((a, b) => raptorOnboardScore(a) - raptorOnboardScore(b));

        if (bucket.length > MAX_RAPTOR_ONBOARD_LABELS) {
            countPruned('onboard', bucket.length - MAX_RAPTOR_ONBOARD_LABELS);
            bucket = bucket.slice(0, MAX_RAPTOR_ONBOARD_LABELS);
        }

        if (!bucket.includes(state)) {
            nodeLabels.set(nodeKey, bucket);
            return false;
        }

        nodeLabels.set(nodeKey, bucket);
        queue.push(state);
        return true;
    }
    return {
        raptorSourceScore,
        addRaptorTransferSource,
        flattenRaptorSources,
        raptorOnboardNodeKey,
        addRaptorOnboardState,
    };
}
