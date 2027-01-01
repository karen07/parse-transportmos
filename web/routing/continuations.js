import { relationKey } from './legs.js';

export function createContinuationPolicy({ stopDistanceMeters, allowInferred }) {
    // OSM describes route topology, not vehicle blocks. The reachability model
    // allows *estimated* same-line terminal turnaround only for an unambiguous
    // reciprocal pair of directions sharing a corridor and both endpoints.
    // Explicit roundtrip=yes with coincident endpoints is also a loop. None of
    // these static inferences establishes a scheduled in-seat GTFS block transfer.
    const routeContinuationCache = new WeakMap();
    const LOOP_TERMINAL_RADIUS_M = 180.0;
    const LOOP_CORRIDOR_RADIUS_M = 130.0;
    const LOOP_TURNAROUND_MIN = 3.0;

    function directionHasSharedCorridor(a, b) {
        const found = [];
        for (const aStop of a.stops.slice(1, -1)) {
            if (
                !b.stops
                    .slice(1, -1)
                    .some((bStop) => stopDistanceMeters(aStop, bStop) <= LOOP_CORRIDOR_RADIUS_M)
            ) {
                continue;
            }
            if (found.every((old) => stopDistanceMeters(old, aStop) > LOOP_CORRIDOR_RADIUS_M)) {
                found.push(aStop);
                if (found.length >= 3) return true;
            }
        }
        return false;
    }

    function routeDirectionContinuations(route) {
        if (!route) return new Map();
        const cached = routeContinuationCache.get(route);
        if (cached) return cached;
        const directions = (route.directions || []).filter(
            (direction) => !direction.no_inferred_continuation,
        );
        const result = new Map();
        const surface = ['bus', 'tram', 'trolleybus'].includes(route.mode || route.route);
        if (!surface || !allowInferred) {
            routeContinuationCache.set(route, result);
            return result;
        }
        for (const arriving of directions) {
            const a = arriving.stops || [];
            if (a.length < 2) continue;
            const last = a[a.length - 1];
            const selfLoop = String(arriving.roundtrip || '').toLowerCase() === 'yes';
            const sameStopLoop = a[0] === last;
            if (
                (selfLoop || sameStopLoop) &&
                stopDistanceMeters(last, a[0]) <= LOOP_TERMINAL_RADIUS_M
            ) {
                result.set(relationKey(arriving), [{ direction: arriving, terminalMinutes: 0 }]);
                continue;
            }
            // The two half-trips need reciprocal endpoints, an overlapping
            // corridor and a unique partner. Merely equal ref or route_master
            // is intentionally insufficient.
            const candidates = directions.filter((departing) => {
                const b = departing.stops || [];
                return (
                    departing !== arriving &&
                    b.length >= 4 &&
                    a.length >= 4 &&
                    arriving.relation_id !== departing.relation_id &&
                    stopDistanceMeters(last, b[0]) <= LOOP_TERMINAL_RADIUS_M &&
                    stopDistanceMeters(a[0], b[b.length - 1]) <= LOOP_TERMINAL_RADIUS_M &&
                    directionHasSharedCorridor(arriving, departing)
                );
            });
            if (candidates.length === 1) {
                const other = candidates[0];
                const reverseCandidates = directions.filter((test) => {
                    const b = test.stops || [];
                    return (
                        test !== other &&
                        b.length >= 4 &&
                        test.relation_id !== other.relation_id &&
                        stopDistanceMeters(other.stops[other.stops.length - 1], b[0]) <=
                            LOOP_TERMINAL_RADIUS_M &&
                        stopDistanceMeters(other.stops[0], b[b.length - 1]) <=
                            LOOP_TERMINAL_RADIUS_M &&
                        directionHasSharedCorridor(other, test)
                    );
                });
                if (reverseCandidates.length === 1 && reverseCandidates[0] === arriving) {
                    result.set(relationKey(arriving), [
                        {
                            direction: other,
                            terminalMinutes: LOOP_TURNAROUND_MIN,
                        },
                    ]);
                }
            }
        }
        routeContinuationCache.set(route, result);
        return result;
    }

    return routeDirectionContinuations;
}
