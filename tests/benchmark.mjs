import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { runCase } from './raptor-driver.mjs';
const c = {
    n: 301,
    routes: [],
    transfers: [],
    initial: { 0: 0 },
    radius: 400,
    limit: 400,
    disabled: [],
};
for (let r = 0; r < 3; ++r) {
    const stops = Array.from({ length: 101 }, (_, i) => r * 100 + i);
    c.routes.push({
        stops,
        wait: 2,
        times: stops.slice(1).map(() => 1),
        roles: stops.map(() => ''),
    });
}
for (let i = 0; i < c.n; ++i) c.transfers.push([i, i, 0]);
for (let i = 0; i < 20; ++i) runCase(c);
const durations = [];
for (let i = 0; i < 100; ++i) {
    const start = performance.now();
    const result = runCase(c);
    durations.push(performance.now() - start);
    if (result[2]['300'] !== 306) throw new Error('Benchmark result mismatch');
}
durations.sort((a, b) => a - b);
const report = {
    scenario: 'raptor-three-rides-300-edges',
    runs: durations.length,
    node: process.version,
    median_ms: durations[49],
    p95_ms: durations[94],
};
console.log(JSON.stringify(report, null, 2));
if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(report, null, 2) + '\n');
