import { cacheGetRecent, cacheSetBounded } from './cache.js';

// Round lifetime and reuse are independent of map presentation. Both trip and
// coverage queries use the same round loop, not two implementations.
export function createReachabilitySearch({
    cache,
    limit,
    rounds,
    initialSources,
    scanRound,
    transferSources,
    flattenEvidence,
}) {
    function contextFor(key, nearbyStops) {
        const existing = cacheGetRecent(cache, key);
        if (existing) return existing;
        const context = {
            nearbyStops,
            evidence: Array.from({ length: rounds }, () => new Map()),
            boardSources: initialSources(nearbyStops),
            builtRounds: 0,
        };
        cacheSetBounded(cache, key, context, limit);
        return context;
    }

    // Yield one algorithm step at a time. The caller chooses synchronous or
    // cooperative execution; no incomplete round is written into the cache.
    function* build(context, required, hooks = {}) {
        while (context.builtRounds < Math.min(rounds, required)) {
            const round = context.builtRounds;
            if (round > 0 && context.boardSources === null) {
                const name = 'Walking transfers after round ' + (round - 1);
                hooks.onStart?.(name);
                const sources = yield* measured(
                    transferSources(context.evidence[round - 1]),
                    hooks.onTransferStep,
                );
                context.boardSources = sources;
                hooks.onEnd?.(name, 'boarding stops: ' + sources.size);
            }
            if (!context.boardSources || !context.boardSources.size) {
                context.builtRounds = rounds;
                break;
            }
            const name = 'RAPTOR round ' + round;
            hooks.onStart?.(name);
            const evidence = yield* measured(
                scanRound(context.boardSources, round, hooks.onEvidence, hooks.onRideEdge),
                hooks.onRideStep,
            );
            context.evidence[round] = evidence;
            context.boardSources = null;
            context.builtRounds = round + 1;
            hooks.onEnd?.(name, 'evidence stops: ' + evidence.size);
            hooks.onRoundDone?.(round);
        }
        return context;
    }

    function* measured(iterator, onStep) {
        while (true) {
            const started = onStep ? performance.now() : 0;
            const next = iterator.next();
            if (onStep) onStep(performance.now() - started);
            if (next.done) return next.value;
            yield;
        }
    }

    function sync(key, required, getNearbyStops) {
        const context = cacheGetRecent(cache, key) || contextFor(key, getNearbyStops());
        const iterator = build(context, required);
        while (true) {
            const next = iterator.next();
            if (next.done) return next.value;
        }
    }

    async function run(key, required, { isCurrent, yieldTask, warm, getNearbyStops, ...hooks }) {
        let context = cacheGetRecent(cache, key);
        if (!context) {
            if (!(await warm()) || !isCurrent()) return null;
            context = contextFor(key, getNearbyStops());
        }
        if (hooks.onEvidence) {
            let started = performance.now();
            for (let round = 0; round < Math.min(context.builtRounds, required); ++round) {
                for (const [stop, byPath] of context.evidence[round]) {
                    for (const candidate of flattenEvidence(byPath)) {
                        if (!isCurrent()) return null;
                        hooks.onEvidence(stop, candidate, round, true);
                    }
                    if (performance.now() - started >= 4) {
                        await yieldTask();
                        started = performance.now();
                    }
                }
                if (!isCurrent()) return null;
                hooks.onRoundDone?.(round);
            }
        }
        const iterator = build(context, required, hooks);
        let started = performance.now();
        while (isCurrent()) {
            const next = iterator.next();
            if (next.done) return next.value;
            if (performance.now() - started >= 7) {
                await yieldTask();
                started = performance.now();
            }
        }
        return null;
    }

    return { sync, run };
}
