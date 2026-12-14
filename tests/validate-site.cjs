const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const path = require('node:path');
const zlib = require('node:zlib');
const root = process.argv[2];
const config = JSON.parse(fs.readFileSync(path.join(root, 'routes-config.json')));
global.self = { postMessage() {} };
vm.runInThisContext(fs.readFileSync(path.join(root, config.data_worker_file), 'utf8'));
// Independent minimal encoder for mutations of the Python-generated fixture.
function encodeTestMetadata(root) {
    const strings = new Map();
    function intern(value) {
        if (!strings.has(value)) strings.set(value, strings.size);
    }
    function collect(value) {
        if (typeof value === 'string') intern(value);
        else if (Array.isArray(value)) value.forEach(collect);
        else if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
                intern(key);
                collect(child);
            }
        }
    }
    collect(root);
    const output = [];
    function u(value) {
        while (value >= 128) {
            output.push((value & 127) | 128);
            value = Math.floor(value / 128);
        }
        output.push(value);
    }
    u(strings.size);
    for (const value of strings.keys()) {
        const bytes = Buffer.from(value);
        u(bytes.length);
        for (const byte of bytes) output.push(byte);
    }
    function write(value) {
        if (value === null) output.push(0);
        else if (typeof value === 'boolean') output.push(value ? 2 : 1);
        else if (typeof value === 'number') {
            output.push(5);
            const bytes = Buffer.alloc(8);
            bytes.writeDoubleLE(value);
            output.push(...bytes);
        } else if (typeof value === 'string') {
            output.push(6);
            u(strings.get(value));
        } else if (Array.isArray(value)) {
            output.push(7);
            u(value.length);
            value.forEach(write);
        } else {
            const entries = Object.entries(value);
            output.push(8);
            u(entries.length);
            for (const [key, child] of entries) {
                u(strings.get(key));
                write(child);
            }
        }
    }
    write(root);
    return Buffer.from(output);
}

// Golden metadata produced by the Python codec; values are independently asserted.
const goldenMetadata = Buffer.from(
    '080001610162016305666c61677307737472696e67730ad09cd0b5d182d180d0be08efbbbf68656c' +
        '6c6f0805050a03070600010903008001ffffffff0f020b0201029d9d0203070504010301059b2ba1' +
        '869b84063d05ffffffffffff3f43050000000000000080040703000201',
    'hex',
);
assert.deepEqual(decodeMetadata(goldenMetadata), {
    strings: ['\ufeffhello', '\u041c\u0435\u0442\u0440\u043e', ''],
    a: [0, 128, 4294967295],
    b: [0.1, -1825.5],
    c: [-1, 1, 1e-14, 9007199254740991, -0],
    flags: [null, true, false],
});

function checkBootBrowserWarning() {
    const script = fs.readFileSync(path.join(root, 'boot-loader.js'), 'utf8');
    const html = fs.readFileSync(path.join(root, 'routes.html'), 'utf8');
    assert.match(html, /id="boot-browser-warning"[^>]*hidden/);
    for (const [ua, expected] of [
        ['Mozilla/5.0 Version/26.0 Safari/605.1.15', true],
        ['Mozilla/5.0 Version/18.0 Mobile/15E148 Safari/604.1', true],
        ['Mozilla/5.0 Chrome/140.0 Safari/537.36', false],
        ['Mozilla/5.0 CriOS/140.0 Mobile/15E148 Safari/604.1', false],
        ['Mozilla/5.0 Firefox/140.0', false],
        ['Mozilla/5.0 Version/18.0 FxiOS/140.0 Safari/604.1', false],
        ['Mozilla/5.0 Chrome/140.0 Safari/537.36 Edg/140.0', false],
    ]) {
        const elements = new Map();
        let scripts = 0;
        const document = {
            getElementById(id) {
                if (!elements.has(id))
                    elements.set(id, {
                        hidden: true,
                        dataset: {},
                        addEventListener() {},
                    });
                return elements.get(id);
            },
            currentScript: { dataset: { mapScript: 'routes.js' } },
            querySelectorAll: () => [],
            addEventListener() {},
            createElement: () => ({}),
            body: {
                appendChild(value) {
                    assert.equal(value.src, 'routes.js');
                    scripts++;
                },
            },
        };
        vm.runInNewContext(script + '\nstartMap(); startMap();', {
            document,
            navigator: { userAgent: ua },
            location: { search: '' },
            URLSearchParams,
            window: { matchMedia: () => ({ matches: true }) },
            transportI18n: { ready: new Promise(() => {}) },
        });
        assert.equal(document.getElementById('boot-browser-warning').hidden, !expected, ua);
        assert.equal(scripts, 1, ua);
    }
    console.log('PASS: Safari advisory, other browser exclusion, nonblocking startup');
}
checkBootBrowserWarning();
async function main() {
    const bytes = new Uint8Array(fs.readFileSync(path.join(root, config.data_file)));
    for (const value of [0, 1, 127, 128, 16383, 16384, 2 ** 28, 0xffffffff]) {
        let n = value,
            encoded = [];
        while (n >= 128) {
            encoded.push((n & 127) | 128);
            n = Math.floor(n / 128);
        }
        encoded.push(n);
        const input = varintReader(Uint8Array.from(encoded));
        assert.equal(input.unsigned(), value);
        assert(input.complete());
    }
    assert.throws(() => varintReader(Uint8Array.from([128])).unsigned());
    assert.throws(() => varintReader(Uint8Array.from([255, 255, 255, 255, 16])).unsigned());
    assert.equal(edgeLengthPredictor(0, 0, 30, 40), 50);
    assert.equal(edgeLengthPredictor(0, 0, 2000000000, 2000000000), 0);
    const network = await decodeTransportBytes(bytes);
    validateNetwork(network);
    if (network.boarding_index) {
        assert.equal(network.boarding_index.length, network.stops.length);
        for (const [index, stop] of network.stops.entries()) {
            const expected = [];
            for (const [r, key] of stop.routes.entries()) {
                for (const [d, direction] of network.routes[key].directions.entries()) {
                    for (const [p, value] of direction.stops.entries()) {
                        const role = direction.stop_roles?.[p] || '';
                        if (
                            value === index &&
                            !role.endsWith('_exit_only') &&
                            !role.endsWith('_no_access')
                        )
                            expected.push(r, d, p);
                    }
                }
            }
            assert.deepEqual(network.boarding_index[index], expected);
        }
    }
    buildWalkingCSR(network.walking);
    const { buildWalkGrid, hydrateWalkGrid } = await import('../web/routing/walk-grid.js');
    const { createWalkingRouter } = await import('../web/routing/walking.js');
    const originalRouter = createWalkingRouter(network.walking, network.stops);
    const steps = originalRouter.gridSteps();
    while (!steps.next().done) {}
    const originalGrid = originalRouter.getGrid();
    const precomputed = buildWalkGrid(network.walking);
    const transferred = hydrateWalkGrid(structuredClone(precomputed));
    for (let y = originalGrid.minY; y <= originalGrid.maxY; y++) {
        for (let x = originalGrid.minX; x <= originalGrid.maxX; x++) {
            assert.deepEqual(transferred.get(x, y), originalGrid.get(x, y));
        }
    }
    const geo = await decodeTransportBytes(
        new Uint8Array(fs.readFileSync(path.join(root, config.geometry_file))),
    );
    assert.equal(network.geometry_id, geo.geometry_id);
    assert.equal(geo.geometries.length, geo.geometryAnchors.length);
    assert.equal(network.walking.offsets.length, network.walking.nodeCount + 1);
    const { createRouteGeometry } = await import('../web/rendering/geometry.js');
    const model = createRouteGeometry({
        stops: network.stops,
        routes: network.routes,
        project: (x, y) => [x, y],
    });
    model.installGeometry(geo, network.geometry_id);
    if (network.walking.nodeCount > 1000) {
        console.log('PASS: full worker decode, CSR and geometry');
        return;
    }
    assert.deepEqual(Array.from(network.walking.edgeLengths), [50, 50, 65, 55]);
    assert.equal(network.walk_transfers.estimatedArcs.length, 1);
    const estimatedIndex = network.walk_transfers.estimatedArcs[0];
    assert.equal(network.walk_transfers.to[estimatedIndex], 2);
    assert.equal(network.walk_transfers.meters[estimatedIndex], 220);
    // Corrupt the metadata while preserving the original streams.
    const raw = zlib.gunzipSync(bytes);
    const size = raw.readUInt32LE(8);
    const header = decodeMetadata(raw.subarray(12, 12 + size));
    const streams = raw.subarray(12 + size);
    const encode = (value) => {
        const text = encodeTestMetadata(value);
        const prefix = Buffer.alloc(12);
        prefix.write('TMAPBIN1');
        prefix.writeUInt32LE(text.length, 8);
        return Buffer.concat([prefix, text, streams]);
    };
    const broken = structuredClone(header);
    broken.walking.node_count = 2 ** 40;
    await assert.rejects(decodeTransportBytes(encode(broken)), /counts|terminals/);
    await assert.rejects(decodeTransportBytes(raw.subarray(0, -1)));
    const invalidStop = structuredClone(header);
    invalidStop.stops[0].walk_node = header.walking.node_count;
    const decoded = await decodeTransportBytes(encode(invalidStop));
    assert.throws(() => validateNetwork(decoded), /stop metadata/);
    let seed = 178;
    for (let i = 0; i < 128; ++i) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const truncated = raw.subarray(0, seed % raw.length);
        await assert.rejects(decodeTransportBytes(truncated));
        const badSection = structuredClone(header);
        const section = badSection.binary_sections[i % badSection.binary_sections.length];
        section[2] = i % 2 ? -1 : raw.length + i;
        await assert.rejects(decodeTransportBytes(encode(badSection)));
    }
    await assert.rejects(decodeTransportBytes(Buffer.concat([raw, Buffer.from([0])])));
    for (const invalid of [[-1], [header.walk_transfers.arc_count], [0, 0], [0.5]]) {
        const bad = structuredClone(header);
        bad.walk_transfers.estimated_arcs = invalid;
        await assert.rejects(decodeTransportBytes(encode(bad)), /estimated transfer/);
    }
    const missing = structuredClone(header);
    missing.binary_sections.pop();
    await assert.rejects(decodeTransportBytes(encode(missing)), /Missing binary network section/);
    const duplicate = structuredClone(header);
    duplicate.binary_sections.push(duplicate.binary_sections[0]);
    await assert.rejects(decodeTransportBytes(encode(duplicate)), /Invalid binary network section/);
    const old = Buffer.from(raw);
    old.write('TMAPDATA');
    await assert.rejects(decodeTransportBytes(old), /magic/);
    assert.throws(() => decodeMetadata(Uint8Array.of(0, 255)), /tag/);
    assert.throws(() => decodeMetadata(Uint8Array.of(1, 1, 255)), /UTF-8|encoded data/i);
    assert.throws(() => decodeMetadata(Uint8Array.of(0, 8, 0, 0)), /trailing/);
    const badTerminal = structuredClone(header);
    badTerminal.walking.terminal_nodes = [header.walking.node_count];
    await assert.rejects(decodeTransportBytes(encode(badTerminal)), /terminals/);
    console.log('PASS: 258 additional structural binary corruption cases');
    console.log('PASS: worker decode, CSR, geometry and malformed binary rejection');
}
main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
