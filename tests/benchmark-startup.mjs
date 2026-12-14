// Run on an already generated site. No HTTP or browser timing is implied.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const root = path.resolve(process.argv[2] || 'site');
const config = JSON.parse(fs.readFileSync(path.join(root, 'routes-config.json'), 'utf8'));
const source = fs.readFileSync(path.join(root, config.data_worker_file), 'utf8');
const worker = new Function(
    'self',
    source + '\nreturn {decodeTransportBytes,validateNetwork,buildWalkingCSR};',
)({
    postMessage() {},
});
import { compactWalkingCSR } from '../web/routing/compact-graph.js';
import { buildWalkGrid } from '../web/routing/walk-grid.js';
const bytes = fs.readFileSync(path.join(root, config.data_file));
const timings = [];
for (let i = -2; i < 10; ++i) {
    global.gc?.();
    const start = performance.now();
    const network = await worker.decodeTransportBytes(bytes);
    const decoded = performance.now();
    worker.validateNetwork(network);
    worker.buildWalkingCSR(network.walking);
    const compact = compactWalkingCSR(network.walking, network.stops);
    if (compact) Object.assign(network.walking, compact);
    const csr = performance.now();
    buildWalkGrid(network.walking);
    const end = performance.now();
    if (i >= 0)
        timings.push({
            decode: decoded - start,
            compactCSR: csr - decoded,
            decodeCSR: csr - start,
            grid: end - csr,
            total: end - start,
        });
}
function summary(key) {
    const values = timings.map((row) => row[key]).sort((a, b) => a - b);
    return { median: (values[4] + values[5]) / 2, p95: values[9] };
}
const result = {
    node: process.version,
    compressedBytes: bytes.length,
    iterations: timings.length,
    decode: summary('decode'),
    compactCSR: summary('compactCSR'),
    decodeCSR: summary('decodeCSR'),
    grid: summary('grid'),
    total: summary('total'),
};
console.log(JSON.stringify(result, null, 2));
if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(result, null, 2) + '\n');
