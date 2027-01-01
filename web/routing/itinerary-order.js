export function createItineraryOrdering(prepareItineraryMetrics) {
    function itineraryTransferCount(itinerary) {
        if (itinerary.type === 'two-transfer') {
            return 2;
        }

        return itinerary.type === 'transfer' ? 1 : 0;
    }

    function compareItineraries(a, b) {
        prepareItineraryMetrics(a);
        prepareItineraryMetrics(b);

        const transferDiff = itineraryTransferCount(a) - itineraryTransferCount(b);

        if (transferDiff !== 0) {
            return transferDiff;
        }

        const scoreDiff = a.generalizedMinutes - b.generalizedMinutes;

        if (Math.abs(scoreDiff) > 0.05) {
            return scoreDiff;
        }

        if (a.walkMeters !== b.walkMeters) {
            return a.walkMeters - b.walkMeters;
        }

        const timeDiff = a.totalMinutes - b.totalMinutes;

        if (Math.abs(timeDiff) > 0.05) {
            return timeDiff;
        }

        if (a.rideStops !== b.rideStops) {
            return a.rideStops - b.rideStops;
        }

        if (a.transitMeters !== b.transitMeters) {
            return a.transitMeters - b.transitMeters;
        }

        return a.initialWalk - b.initialWalk;
    }

    function itineraryDominates(a, b) {
        prepareItineraryMetrics(a);
        prepareItineraryMetrics(b);

        const noSlower = a.totalMinutes <= b.totalMinutes + 0.1;
        const noMoreWalk = a.walkMeters <= b.walkMeters + 20.0;
        const noMoreBoardings = a.boardings <= b.boardings;
        const strictlyBetter =
            a.totalMinutes < b.totalMinutes - 0.1 ||
            a.walkMeters < b.walkMeters - 20.0 ||
            a.boardings < b.boardings;

        return noSlower && noMoreWalk && noMoreBoardings && strictlyBetter;
    }

    return { compareItineraries, itineraryDominates, itineraryTransferCount };
}
