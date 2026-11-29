import { bitset, hasBit, setBit } from './bitset.js';
import { createArcReader } from './compact-graph.js';
import { makeCoverageHeap } from './heap.js';
import { WALK_GRID_METERS } from './walking.js';

// Pure walking coverage. A run owns one heap and a sequence of completed tiers.
// The caller supplies a cooperative yield and a generation check, not a renderer.
export function createCoverageEngine(graph, terminals, walkSeeds, yieldTask) {
    const { nodeCount, nodeXY, edgeAB, edgeDirs, edgeLengths } = graph;
    const { start: arcStart, end: arcEnd, target, cost } = createArcReader(graph);
    let pool = null;

    function start({
        anchor,
        originRadius,
        originInfo,
        token,
        isCurrent,
        onTier,
        onIdle,
        onError,
    }) {
        if (!pool || pool.token === token || pool.remaining.some((a) => a.length !== nodeCount)) {
            pool = {
                remaining: Array.from({ length: 4 }, () => new Float32Array(nodeCount)),
                settled: Array.from({ length: 4 }, () => bitset(nodeCount)),
                token,
            };
        }
        pool.token = token;
        const { remaining, settled } = pool;
        for (const array of remaining) array.fill(-1);
        for (const array of settled) array.fill(0);
        const state = {
            remaining,
            settled,
            originInterval: null,
            originBounds: null,
            ready: [false, false, false, false],
        };
        const sources = Array.from({ length: 3 }, () => new Map());
        const closed = [false, false, false, false];
        const completed = [false, false, false, false];
        const heap = makeCoverageHeap();
        const counters = { sources: 0, popped: 0, settled: 0, cpuMs: 0, yields: 0, peakHeap: 0 };
        let tail = Promise.resolve();
        let outstanding = 0;
        let sourcesClosed = false;
        let failed = false;

        function includeOriginNode(node) {
            if (!nodeXY) return;
            const x = Math.floor(nodeXY[2 * node] / (10 * WALK_GRID_METERS));
            const y = Math.floor(nodeXY[2 * node + 1] / (10 * WALK_GRID_METERS));
            const box = state.originBounds;
            if (!box) state.originBounds = [x, y, x, y];
            else {
                box[0] = Math.min(box[0], x);
                box[1] = Math.min(box[1], y);
                box[2] = Math.max(box[2], x);
                box[3] = Math.max(box[3], y);
            }
        }

        function seed(tier, node, budget) {
            if (!Number.isInteger(node) || node < 0 || budget <= 0) return;
            if (budget <= remaining[tier][node] + 0.0001) return;
            remaining[tier][node] = budget;
            heap.push(-budget, node);
        }

        function seedOrigin() {
            if (originInfo) {
                state.originInterval = originInfo.interval;
                for (const [node, distance] of originInfo.seeds)
                    seed(3, node, originRadius - distance);
                return;
            }
            if (!anchor || originRadius <= 0) return;
            if (anchor.edgeIndex !== undefined && originRadius > anchor.offset) {
                const id = anchor.edgeIndex;
                const length = edgeLengths[id];
                const direction = edgeDirs[id];
                if (length > 0) {
                    const span = (originRadius - anchor.offset) / length;
                    state.originInterval = {
                        id,
                        from: direction === 2 ? anchor.t : Math.max(0, anchor.t - span),
                        to: direction === 3 ? anchor.t : Math.min(1, anchor.t + span),
                    };
                    includeOriginNode(edgeAB[2 * id]);
                    includeOriginNode(edgeAB[2 * id + 1]);
                }
            }
            for (const [node, distance] of walkSeeds(anchor)) {
                seed(3, node, originRadius - distance);
            }
        }

        async function expand(tier) {
            if (!isCurrent() || failed) return;
            if (tier === 3) seedOrigin();
            else {
                for (const [node, radius] of sources[tier]) {
                    seed(tier, node, radius);
                    // A terminal is a valid trip endpoint, not a street shortcut.
                    if (terminals.has(node)) {
                        for (let i = arcStart(node); i < arcEnd(node); ++i) {
                            seed(tier, target(i), radius - cost(i));
                        }
                    }
                }
                sources[tier].clear();
            }
            let hasCoverage = tier === 3 && state.originInterval !== null;
            while (heap.size && isCurrent()) {
                const started = performance.now();
                let processed = 0;
                while (heap.size && ((processed & 63) !== 0 || performance.now() - started < 8)) {
                    const [negative, node] = heap.pop();
                    const budget = -negative;
                    counters.popped++;
                    processed++;
                    if (hasBit(settled[tier], node) || budget + 0.001 < remaining[tier][node])
                        continue;
                    setBit(settled[tier], node);
                    hasCoverage = true;
                    if (tier === 3) includeOriginNode(node);
                    counters.settled++;
                    if (terminals.has(node)) continue;
                    for (let i = arcStart(node); i < arcEnd(node); ++i) {
                        seed(tier, target(i), budget - cost(i));
                    }
                }
                counters.cpuMs += performance.now() - started;
                counters.peakHeap = Math.max(counters.peakHeap, heap.size);
                if (heap.size) {
                    counters.yields++;
                    await yieldTask();
                }
            }
            if (!isCurrent()) return;
            completed[tier] = true;
            state.ready[tier] = hasCoverage;
            onTier(tier);
        }

        function idle() {
            return sourcesClosed && outstanding === 0 && !failed;
        }

        function closeTier(tier) {
            if (!isCurrent() || closed[tier] || failed) return;
            closed[tier] = true;
            outstanding++;
            // One promise chain replaces the pending/running/scheduled state machine.
            // Start the origin immediately; later tiers yield before taking the heap.
            const job =
                tier === 3
                    ? expand(tier)
                    : tail.then(async () => {
                          if (!isCurrent() || failed) return;
                          counters.yields++;
                          await yieldTask();
                          await expand(tier);
                      });
            tail = job
                .catch((error) => {
                    failed = true;
                    if (isCurrent()) onError(error);
                })
                .finally(() => {
                    outstanding--;
                    if (isCurrent() && idle()) onIdle();
                });
        }

        return {
            state,
            begin() {
                closeTier(3);
            },
            closeTier,
            finish() {
                closeTier(3);
                for (let tier = 0; tier < 3; ++tier) closeTier(tier);
                sourcesClosed = true;
                if (idle()) onIdle();
            },
            addSource(tier, node, radius) {
                if (!isCurrent() || tier < 0 || tier > 2 || node < 0 || radius <= 0) return;
                counters.sources++;
                if (closed[tier]) return;
                if (radius > (sources[tier].get(node) || -1)) sources[tier].set(node, radius);
            },
            idle,
            stats() {
                return {
                    ...counters,
                    heapSize: heap.size,
                    running: outstanding > 0,
                    started: closed[3],
                    completedTiers: completed.slice(),
                    sourcesClosed,
                };
            },
        };
    }

    return {
        start,
        release() {
            pool = null;
        },
    };
}
