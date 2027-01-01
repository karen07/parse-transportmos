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
    // Each bucket is bounded by the RAPTOR evidence policy. Preserve map order.
    function* evidenceBatches(evidence, limit = 128) {
        let batch = [];
        for (let tier = 0; tier < evidence.length; tier++) {
            for (const [stop, paths] of evidence[tier]) {
                if (!paths.size) batch.push([tier, stop, null, []]);
                for (const [key, bucket] of paths) {
                    batch.push([tier, stop, key, bucket.map((c) => mapCandidate(c, encode))]);
                    if (batch.length >= limit) {
                        yield batch;
                        batch = [];
                    }
                }
                if (batch.length >= limit) {
                    yield batch;
                    batch = [];
                }
            }
        }
        if (batch.length) yield batch;
    }
    function appendEvidence(evidence, entries) {
        for (const [tier, stop, key, bucket] of entries) {
            let paths = evidence[tier].get(stop);
            if (!paths) evidence[tier].set(stop, (paths = new Map()));
            if (key !== null)
                paths.set(
                    key,
                    bucket.map((c) => mapCandidate(c, decode)),
                );
        }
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
        evidenceBatches,
        appendEvidence,
    };
}
