import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runCase } from './raptor-driver.mjs';

// Overlapping routes, competing labels, role restrictions and estimated transfers.
// The golden trace was captured from the unchanged v0.24.0 routing engine.
const c = {
    n: 80,
    routes: [],
    transfers: [],
    initial: { 0: 0, 1: 40, 2: 80 },
    radius: 320,
    limit: 120,
    disabled: [],
};
for (let r = 0; r < 24; ++r) {
    const stops = Array.from({ length: 20 }, (_, i) => (r * 3 + i * (1 + (r % 3))) % 80);
    c.routes.push({
        stops,
        wait: 1 + (r % 4),
        times: stops.slice(1).map((_, i) => 1 + ((i + r) % 4)),
        roles: stops.map((_, i) => (i % 13 === 7 ? 'entry' : i % 17 === 9 ? 'exit' : '')),
    });
}
for (let i = 0; i < c.n; ++i) {
    c.transfers.push([i, i, 0], [i, (i + 1) % c.n, 80], [i, (i + 3) % c.n, 160, true]);
}
const trace = { rounds: [] };
runCase(c, true, trace);
const digest = createHash('sha256')
    .update(JSON.stringify(trace.rounds.map(({ ms, ...rest }) => rest)))
    .digest('hex');
assert.equal(digest, '3fa729ca132317752ac40b96ec443097068b1f5b29650750f17bcd7490782e8e');
assert.deepEqual(
    trace.rounds.map((r) => r.events.length),
    [266, 2292, 5029],
);
console.log('PASS: final RAPTOR round preserves v0.24.0 evidence, events and pruning');
