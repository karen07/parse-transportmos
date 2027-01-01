import { legParts } from './legs.js';

// OSM-only model: these are estimates, not GTFS departure or travel times.
// Distances use consecutive mapped route stops and mode circuity factors.
export const MODE_DISTANCE_FACTORS = {
    bus: 1.25,
    tram: 1.18,
    trolleybus: 1.25,
    metro: 1.1,
    mcc: 1.08,
    mcd: 1.08,
    train: 1.08,
};

export function createTravelMetrics({
    routes,
    stopDistanceMeters,
    MODE_SPEEDS,
    BUS_SPEED_M_PER_MIN,
    STOP_DELAY_MIN,
    WALK_SPEED_M_PER_MIN,
    WALK_PREFERENCE_EXTRA,
    boardingWaitForRoute,
}) {
    function routeSpeedMetersPerMin(routeKey) {
        const route = routes[routeKey];
        const mode = route ? route.mode || route.route : 'bus';
        return MODE_SPEEDS[mode] ?? BUS_SPEED_M_PER_MIN;
    }

    function legDistanceMeters(leg) {
        const route = routes[leg.routeKey];
        const mode = route ? route.mode || route.route : 'bus';
        const factor = MODE_DISTANCE_FACTORS[mode] ?? 1.2;
        let distance = 0;
        let previousEnd = null;

        for (const part of legParts(leg)) {
            const first = part.direction.stops[part.startPos];
            if (previousEnd !== null) {
                distance += stopDistanceMeters(previousEnd, first) * factor;
            }
            const edges = part.direction.edge_meters || [];
            for (let pos = part.startPos; pos < part.endPos; ++pos) {
                const mapped = edges[pos];
                if (Number.isFinite(mapped) && mapped > 0) {
                    distance += mapped;
                } else {
                    const a = part.direction.stops[pos];
                    const b = part.direction.stops[pos + 1];
                    distance += stopDistanceMeters(a, b) * factor;
                }
            }
            previousEnd = part.direction.stops[part.endPos];
        }
        return distance;
    }

    function legEstimatedMinutes(leg) {
        const distance = legDistanceMeters(leg);
        const speed = routeSpeedMetersPerMin(leg.routeKey);
        // Count same-line terminal dwell in final itinerary metrics too, not
        // only in the RAPTOR scan (otherwise summaries understate travel time).
        const terminalMinutes = legParts(leg).reduce(
            (total, part) => total + (part.terminalMinutes || 0),
            0,
        );
        return {
            distance: distance,
            minutes: distance / speed + leg.rideStops * STOP_DELAY_MIN + terminalMinutes,
        };
    }

    function prepareItineraryMetrics(itinerary) {
        if (Number.isFinite(itinerary.generalizedMinutes)) {
            return itinerary;
        }

        const walkTime = itinerary.walkMeters / WALK_SPEED_M_PER_MIN;
        itinerary.walkMinutes = walkTime;

        if (itinerary.type === 'walk') {
            itinerary.transitMeters = 0;
            itinerary.boardings = 0;
            itinerary.totalMinutes = walkTime;
            itinerary.generalizedMinutes = walkTime * (1.0 + WALK_PREFERENCE_EXTRA);
            return itinerary;
        }

        const leg1 = legEstimatedMinutes(itinerary.leg1);
        let transitMeters = leg1.distance;
        let transitMinutes = leg1.minutes;
        let boardings = 1;

        if (itinerary.type === 'transfer' || itinerary.type === 'two-transfer') {
            const leg2 = legEstimatedMinutes(itinerary.leg2);
            transitMeters += leg2.distance;
            transitMinutes += leg2.minutes;
            boardings = 2;
        }

        if (itinerary.type === 'two-transfer') {
            const leg3 = legEstimatedMinutes(itinerary.leg3);
            transitMeters += leg3.distance;
            transitMinutes += leg3.minutes;
            boardings = 3;
        }

        itinerary.transitMeters = transitMeters;
        itinerary.boardings = boardings;
        const waitingMinutes = [itinerary.leg1, itinerary.leg2, itinerary.leg3]
            .filter(Boolean)
            .reduce((total, leg) => total + boardingWaitForRoute(leg.routeKey), 0);
        itinerary.totalMinutes = walkTime + transitMinutes + waitingMinutes;
        itinerary.generalizedMinutes = itinerary.totalMinutes + walkTime * WALK_PREFERENCE_EXTRA;

        return itinerary;
    }

    return {
        routeSpeedMetersPerMin,
        legDistanceMeters,
        legEstimatedMinutes,
        prepareItineraryMetrics,
    };
}
