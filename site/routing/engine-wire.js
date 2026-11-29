export function directionCodec(routes) {
    const directions = Object.values(routes).flatMap((route) => route.directions);
    const ids = new WeakMap(directions.map((direction, index) => [direction, index]));
    function mapLeg(leg, transform) {
        if (!leg) return leg;
        const result = { ...leg, direction: transform(leg.direction) };
        if (leg.parts)
            result.parts = leg.parts.map((part) => ({
                ...part,
                direction: transform(part.direction),
            }));
        return result;
    }
    function mapCandidate(candidate, transform) {
        const result = { ...candidate };
        for (const key of ['leg1', 'leg2', 'leg3']) {
            if (candidate[key]) result[key] = mapLeg(candidate[key], transform);
        }
        return result;
    }
    function mapEvidence(evidence, transform) {
        return evidence.map(
            (round) =>
                new Map(
                    [...round].map(([stop, paths]) => [
                        stop,
                        new Map(
                            [...paths].map(([key, bucket]) => [
                                key,
                                bucket.map((candidate) => mapCandidate(candidate, transform)),
                            ]),
                        ),
                    ]),
                ),
        );
    }
    function encode(direction) {
        const id = ids.get(direction);
        if (id === undefined) throw new Error('Unknown route direction');
        return id;
    }
    function decode(id) {
        if (!Number.isInteger(id) || !directions[id]) throw new Error('Unknown direction ID');
        return directions[id];
    }
    return {
        encode,
        decode,
        packCandidate: (candidate) => mapCandidate(candidate, encode),
        unpackCandidate: (candidate) => mapCandidate(candidate, decode),
        packEvidence: (evidence) => mapEvidence(evidence, encode),
        unpackEvidence: (evidence) => mapEvidence(evidence, decode),
    };
}
