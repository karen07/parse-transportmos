function validCount(value, max) {
    return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

// A single checked reader, optimized for the common one- and two-byte values.
function varintReader(bytes) {
    let position = 0;
    function byte() {
        if (position >= bytes.length) throw new Error('Truncated compact transport data');
        return bytes[position++];
    }
    function unsigned() {
        let value = byte();
        if (value < 128) return value;
        let next = byte();
        value = (value & 127) | ((next & 127) << 7);
        if (next < 128) return value;
        next = byte();
        value |= (next & 127) << 14;
        if (next < 128) return value;
        next = byte();
        value |= (next & 127) << 21;
        if (next < 128) return value;
        next = byte();
        if (next > 15) throw new Error('Invalid transport varint');
        return (value | (next << 28)) >>> 0;
    }
    return {
        unsigned,
        signed() {
            const value = unsigned();
            return (value >>> 1) ^ -(value & 1);
        },
        byte,
        remaining: () => bytes.length - position,
        take(size) {
            if (!validCount(size, bytes.length - position)) {
                throw new Error('Truncated binary metadata');
            }
            const result = bytes.subarray(position, position + size);
            position += size;
            return result;
        },
        complete: () => position === bytes.length,
    };
}

// The same checked varint reader is used for metadata and all graph streams.
function decodeMetadata(bytes) {
    const input = varintReader(bytes);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    function count() {
        const size = input.unsigned();
        if (size > input.remaining()) throw new Error('Invalid metadata count');
        return size;
    }
    const strings = [];
    const unique = new Set();
    const stringCount = count();
    for (let i = 0; i < stringCount; i++) {
        const value = decoder.decode(input.take(input.unsigned()));
        if (unique.has(value)) throw new Error('Duplicate metadata string');
        strings.push(value);
        unique.add(value);
    }
    function string() {
        const index = input.unsigned();
        if (index >= strings.length) throw new Error('Invalid metadata string index');
        return strings[index];
    }
    function scale() {
        const exponent = input.byte();
        if (exponent < 1 || exponent > 7) throw new Error('Invalid metadata decimal scale');
        return 10 ** exponent;
    }
    function read(depth = 0) {
        if (depth > 64) throw new Error('Metadata nesting exceeds 64');
        const tag = input.byte();
        switch (tag) {
            case 0:
                return null;
            case 1:
                return false;
            case 2:
                return true;
            case 3:
                return input.unsigned();
            case 4:
                return input.signed();
            case 5: {
                const raw = input.take(8);
                const value = new DataView(raw.buffer, raw.byteOffset, 8).getFloat64(0, true);
                if (!Number.isFinite(value)) throw new Error('Invalid metadata number');
                return value;
            }
            case 6:
                return string();
            case 7: {
                const size = count();
                const result = [];
                for (let i = 0; i < size; i++) result.push(read(depth + 1));
                return result;
            }
            case 8: {
                const size = count();
                const result = {};
                for (let i = 0; i < size; i++) {
                    const key = string();
                    if (Object.hasOwn(result, key)) throw new Error('Duplicate metadata key');
                    const value = read(depth + 1);
                    if (key === '__proto__') {
                        Object.defineProperty(result, key, {
                            value,
                            writable: true,
                            enumerable: true,
                            configurable: true,
                        });
                    } else {
                        result[key] = value;
                    }
                }
                return result;
            }
            case 9:
            case 10:
            case 11: {
                const size = count();
                const divisor = tag === 11 ? scale() : 1;
                const result = [];
                for (let i = 0; i < size; i++) {
                    result.push(
                        tag === 9
                            ? input.unsigned()
                            : tag === 10
                              ? string()
                              : input.signed() / divisor,
                    );
                }
                return result;
            }
            case 12: {
                const divisor = scale();
                return input.signed() / divisor;
            }
            default:
                throw new Error('Unknown metadata tag');
        }
    }
    const root = read();
    if (!root || typeof root !== 'object' || Array.isArray(root) || !input.complete()) {
        throw new Error('Invalid metadata root or trailing bytes');
    }
    return root;
}

const integerSqrt = Math.sqrt;
function edgeLengthPredictor(ax, ay, bx, by) {
    const dx = bx - ax,
        dy = by - ay;
    const squared = dx * dx + dy * dy;
    if (squared > 9007199254740991) return 0;
    const root = integerSqrt(squared) | 0;
    const exact = root * root > squared ? root - 1 : root;
    return exact + (squared - exact * exact > exact ? 1 : 0);
}

function unpackCompactPayload(data) {
    const transfers = data.walk_transfers;
    if (transfers) {
        if (
            transfers.format !== 'csr-column-varint-cm' ||
            !['degrees', 'targets', 'weights'].every((key) => transfers[key] instanceof Uint8Array)
        ) {
            throw new Error('Invalid transfer format');
        }
        if (
            !Array.isArray(data.stops) ||
            transfers.stop_count !== data.stops.length ||
            !validCount(transfers.stop_count, transfers.degrees.length) ||
            !validCount(
                transfers.arc_count,
                Math.min(transfers.targets.length, transfers.weights.length),
            )
        ) {
            throw new Error('Invalid transfer metadata counts');
        }
        const degrees = varintReader(transfers.degrees);
        const targets = varintReader(transfers.targets);
        const weights = varintReader(transfers.weights);
        const offsets = new Uint32Array(transfers.stop_count + 1);
        const to = new Uint32Array(transfers.arc_count);
        const meters = new Float64Array(transfers.arc_count);
        let cursor = 0;
        for (let stop = 0; stop < transfers.stop_count; stop++) {
            const degree = degrees.unsigned();
            if (degree > transfers.arc_count - cursor) {
                throw new Error('Invalid walking transfer degree');
            }
            let previous = 0;
            for (let j = 0; j < degree; j++) {
                const target = previous + targets.unsigned();
                if (target >= transfers.stop_count) {
                    throw new Error('Invalid walking transfer target');
                }
                to[cursor] = target;
                meters[cursor] = weights.unsigned() / 100;
                previous = target;
                cursor++;
            }
            offsets[stop + 1] = cursor;
        }
        if (
            cursor !== transfers.arc_count ||
            !degrees.complete() ||
            !targets.complete() ||
            !weights.complete()
        ) {
            throw new Error('Invalid walking transfer count');
        }
        const estimated = transfers.estimated_arcs;
        if (
            !Array.isArray(estimated) ||
            estimated.some(
                (value, i) =>
                    !Number.isInteger(value) ||
                    value < 0 ||
                    value >= cursor ||
                    (i > 0 && value <= estimated[i - 1]),
            )
        ) {
            throw new Error('Invalid estimated transfer arcs');
        }
        data.walk_transfers = { offsets, to, meters, estimatedArcs: Uint32Array.from(estimated) };
    }

    const packed = data.route_geometries;
    if (packed) {
        if (packed.format !== 'route-delta-varint-e7' || !(packed.data instanceof Uint8Array)) {
            throw new Error('Invalid geometry format');
        }
        if (!validCount(packed.count, Math.floor(packed.data.length / 2))) {
            throw new Error('Invalid geometry count');
        }
        const input = varintReader(packed.data);
        const geometries = [];
        for (let i = 0; i < packed.count; i++) {
            const type = input.byte();
            if (type !== 1 && type !== 2) {
                throw new Error('Invalid transport geometry type');
            }
            const count = input.unsigned();
            if (!validCount(count, packed.data.length) || !count || (type === 1 && count !== 1)) {
                throw new Error('Invalid geometry line count');
            }
            const lines = [];
            for (let j = 0; j < count; j++) {
                const pointCount = input.unsigned();
                const line = [];
                let lon = 0;
                let lat = 0;
                for (let k = 0; k < pointCount; k++) {
                    lon += input.signed();
                    lat += input.signed();
                    if (Math.abs(lon) > 1800000000 || Math.abs(lat) > 900000000) {
                        throw new Error('Invalid geographic coordinate');
                    }
                    line.push([lon / 10000000, lat / 10000000]);
                }
                lines.push(line);
            }
            geometries.push(
                type === 1
                    ? { type: 'LineString', coordinates: lines[0] }
                    : { type: 'MultiLineString', coordinates: lines },
            );
        }
        if (!input.complete()) {
            throw new Error('Trailing transport geometry bytes');
        }
        if (data.routes) throw new Error('Geometry must be a separate resource');
        if (!Array.isArray(packed.anchors) || packed.anchors.length !== geometries.length) {
            throw new Error('Missing route geometry projections');
        }
        data.geometries = geometries;
        data.geometryAnchors = packed.anchors;
        delete data.route_geometries;
    }
}

async function decodeTransportBytes(bytes) {
    if (!bytes.length) throw new Error('Downloaded data file is empty');
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
        if (typeof DecompressionStream !== 'function') {
            throw new Error('This browser requires DecompressionStream(gzip)');
        }
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const binary =
        bytes.length >= 12 &&
        bytes[0] === 84 &&
        bytes[1] === 77 &&
        decoder.decode(bytes.subarray(0, 8)) === 'TMAPBIN1';
    self.postMessage({
        type: 'phase',
        stage: 'DECODING DATA',
        detail: 'Decoding the transport network...',
    });
    if (!binary) throw new Error('Invalid binary network magic');
    let data;
    {
        const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
            8,
            true,
        );
        let cursor = 12 + length;
        if (cursor > bytes.length) throw new Error('Truncated binary network header');
        data = decodeMetadata(bytes.subarray(12, cursor));
        const geometry = Object.hasOwn(data, 'route_geometries');
        if (
            geometry
                ? Object.hasOwn(data, 'walking') ||
                  Object.hasOwn(data, 'walk_transfers') ||
                  Object.hasOwn(data, 'routes') ||
                  Object.hasOwn(data, 'stops')
                : !Object.hasOwn(data, 'walking') ||
                  !Object.hasOwn(data, 'walk_transfers') ||
                  !Object.hasOwn(data, 'routes') ||
                  !Object.hasOwn(data, 'stops')
        ) {
            throw new Error('Invalid binary resource kind');
        }
        const allowed = new Set(
            geometry
                ? ['route_geometries.data']
                : [
                      'walking.nodes',
                      'walking.edge_a',
                      'walking.edge_b',
                      'walking.edge_meters',
                      'walking.edge_dirs',
                      'walk_transfers.degrees',
                      'walk_transfers.targets',
                      'walk_transfers.weights',
                  ],
        );
        if (!Array.isArray(data.binary_sections)) throw new Error('Missing binary sections');
        for (const descriptor of data.binary_sections) {
            if (!Array.isArray(descriptor) || descriptor.length !== 3) {
                throw new Error('Invalid binary network section');
            }
            const [group, key, size] = descriptor;
            if (
                typeof group !== 'string' ||
                typeof key !== 'string' ||
                !allowed.delete(group + '.' + key) ||
                !data[group] ||
                typeof data[group] !== 'object' ||
                Array.isArray(data[group]) ||
                Object.hasOwn(data[group], key) ||
                !Number.isSafeInteger(size) ||
                size < 0 ||
                size > bytes.length - cursor
            ) {
                throw new Error('Invalid binary network section');
            }
            data[group][key] = bytes.subarray(cursor, cursor + size);
            cursor += size;
        }
        if (allowed.size) throw new Error('Missing binary network section');
        if (cursor !== bytes.length) throw new Error('Trailing binary network bytes');
        delete data.binary_sections;
    }
    unpackCompactPayload(data);
    if (data.walking) {
        const graph = data.walking;
        if (
            graph.format !== 'column-xor-varint-dm' ||
            !['nodes', 'edge_a', 'edge_b', 'edge_meters', 'edge_dirs'].every(
                (key) => graph[key] instanceof Uint8Array,
            )
        ) {
            throw new Error('Invalid walking graph format');
        }
        if (
            !Array.isArray(graph.terminal_nodes) ||
            graph.terminal_nodes.some(
                (node) => !Number.isInteger(node) || node < 0 || node >= graph.node_count,
            ) ||
            new Set(graph.terminal_nodes).size !== graph.terminal_nodes.length
        ) {
            throw new Error('Missing or invalid station terminals; rebuild the network');
        }
        if (
            !validCount(graph.node_count, Math.floor(graph.nodes.length / 2)) ||
            !validCount(
                graph.edge_count,
                Math.min(graph.edge_a.length, graph.edge_b.length, graph.edge_meters.length),
            ) ||
            graph.edge_dirs.length !== graph.edge_count
        ) {
            throw new Error('Invalid walking graph counts');
        }
        const xy = varintReader(graph.nodes);
        const edgeA = varintReader(graph.edge_a);
        const edgeB = varintReader(graph.edge_b);
        const lengths = varintReader(graph.edge_meters);
        // Packed, transferable arrays avoid cloning millions of small JS arrays.
        const nodeXY = new Int32Array(graph.node_count * 2);
        const edgeAB = new Uint32Array(graph.edge_count * 2);
        const edgeLengths = new Float64Array(graph.edge_count);
        const edgeDirs = new Uint8Array(graph.edge_count);
        let x = 0,
            y = 0,
            previousA = 0;
        for (let i = 0; i < graph.node_count; i++) {
            x += xy.signed();
            y += xy.signed();
            if (x < -2147483648 || x > 2147483647 || y < -2147483648 || y > 2147483647) {
                throw new Error('Walking coordinate overflow');
            }
            nodeXY[2 * i] = x;
            nodeXY[2 * i + 1] = y;
        }
        const validDirections = new Set([0, 1, 2, 3, 5, 11, 12, 13]);
        for (let i = 0; i < graph.edge_count; i++) {
            const a = previousA + edgeA.signed();
            const b = a + edgeB.signed();
            const direction = graph.edge_dirs[i];
            if (a < 0 || a >= graph.node_count || b < 0 || b >= graph.node_count) {
                throw new Error('Walking graph edge references invalid node');
            }
            if (!validDirections.has(direction)) {
                throw new Error('Invalid walking direction');
            }
            edgeAB[2 * i] = a;
            edgeAB[2 * i + 1] = b;
            const predicted = edgeLengthPredictor(
                nodeXY[2 * a],
                nodeXY[2 * a + 1],
                nodeXY[2 * b],
                nodeXY[2 * b + 1],
            );
            edgeLengths[i] = ((lengths.unsigned() ^ predicted) >>> 0) / 10;
            edgeDirs[i] = direction;
            previousA = a;
        }
        if (!xy.complete() || !edgeA.complete() || !edgeB.complete() || !lengths.complete()) {
            throw new Error('Trailing walking graph data');
        }
        data.walking = {
            nodeXY,
            edgeAB,
            edgeLengths,
            edgeDirs,
            nodeCount: graph.node_count,
            edgeCount: graph.edge_count,
            terminalNodes: graph.terminal_nodes,
        };
    }
    return data;
}

function validateNetwork(data) {
    const { walking, stops, routes, walk_transfers: transfers } = data;
    if (
        !walking ||
        !Array.isArray(stops) ||
        !routes ||
        Array.isArray(routes) ||
        !transfers ||
        transfers.offsets.length !== stops.length + 1
    ) {
        throw new Error('Invalid network metadata');
    }
    const stopNodes = new Set();
    for (const stop of stops) {
        if (
            !Number.isInteger(stop.walk_node) ||
            stop.walk_node < -1 ||
            stop.walk_node >= walking.nodeCount ||
            !Number.isFinite(stop.lat) ||
            !Number.isFinite(stop.lon) ||
            !Number.isFinite(stop.x) ||
            !Number.isFinite(stop.y) ||
            Math.abs(stop.lat) > 90 ||
            Math.abs(stop.lon) > 180
        ) {
            throw new Error('Invalid stop metadata');
        }
        stopNodes.add(stop.walk_node);
    }
    const terminals = new Set(walking.terminalNodes);
    for (const node of terminals) {
        if (!stopNodes.has(node)) throw new Error('Terminal without stop');
    }
    for (let i = 0; i < walking.edgeCount; i++) {
        const a = terminals.has(walking.edgeAB[i * 2]);
        const b = terminals.has(walking.edgeAB[i * 2 + 1]);
        if ((a || b) && ((a && b) || walking.edgeDirs[i] < 11)) {
            throw new Error('Invalid terminal connector');
        }
    }
    for (const route of Object.values(routes)) {
        if (!Array.isArray(route.directions)) throw new Error('Invalid route directions');
        if (
            route.interval_minutes !== undefined &&
            (!Number.isInteger(route.interval_minutes) ||
                route.interval_minutes < 1 ||
                route.interval_minutes > 180)
        ) {
            throw new Error('Invalid route interval');
        }
        for (const direction of route.directions) {
            if (
                !Array.isArray(direction.stops) ||
                direction.stops.some((n) => !Number.isInteger(n) || n < 0 || n >= stops.length) ||
                !Array.isArray(direction.edge_meters) ||
                direction.edge_meters.length !== Math.max(0, direction.stops.length - 1) ||
                direction.edge_meters.some((n) => n !== null && (!Number.isFinite(n) || n < 0))
            ) {
                throw new Error('Invalid route stop or distance metadata');
            }
        }
    }
    if (data.boarding_index !== undefined) {
        const rows = data.boarding_index;
        if (!Array.isArray(rows) || rows.length !== stops.length) {
            throw new Error('Invalid boarding index');
        }
        for (let stop = 0; stop < rows.length; ++stop) {
            const row = rows[stop];
            if (!Array.isArray(row) || row.length % 3) throw new Error('Invalid boarding row');
            for (let i = 0; i < row.length; i += 3) {
                const [r, d, p] = [row[i], row[i + 1], row[i + 2]];
                const key = stops[stop].routes?.[r];
                const direction = routes[key]?.directions?.[d];
                const role = direction?.stop_roles?.[p] || '';
                if (
                    ![r, d, p].every((n) => Number.isInteger(n) && n >= 0) ||
                    direction?.stops?.[p] !== stop ||
                    role.endsWith('_exit_only') ||
                    role.endsWith('_no_access')
                )
                    throw new Error('Invalid boarding entry');
            }
        }
    }
}

// Build adjacency off the UI thread; all three buffers are transferred.
function buildWalkingCSR(walking) {
    const walkNodes = { length: walking.nodeCount };
    const walkEdges = { length: walking.edgeCount };
    const walkEdgeAB = walking.edgeAB;
    const walkEdgeDirs = walking.edgeDirs;
    const walkEdgeLengths = walking.edgeLengths;
    const walkOffsets = new Uint32Array(walkNodes.length + 1);
    for (let i = 0; i < walkEdges.length; ++i) {
        const direction = walkEdgeDirs[i];
        if (direction !== 3 && direction !== 13) walkOffsets[walkEdgeAB[2 * i] + 1]++;
        if (direction !== 2 && direction !== 12) walkOffsets[walkEdgeAB[2 * i + 1] + 1]++;
    }
    for (let i = 0; i < walkNodes.length; ++i) {
        walkOffsets[i + 1] += walkOffsets[i];
    }
    const walkTo = new Uint32Array(walkOffsets[walkNodes.length]);
    const walkWeight = new Float32Array(walkTo.length);
    const walkNext = walkOffsets.slice(0, walkNodes.length);
    for (let i = 0; i < walkEdges.length; ++i) {
        const a = walkEdgeAB[2 * i],
            b = walkEdgeAB[2 * i + 1];
        const length = walkEdgeLengths[i],
            direction = walkEdgeDirs[i];
        if (direction !== 3 && direction !== 13) {
            const slot = walkNext[a]++;
            walkTo[slot] = b;
            walkWeight[slot] = length;
        }
        if (direction !== 2 && direction !== 12) {
            const slot = walkNext[b]++;
            walkTo[slot] = a;
            walkWeight[slot] = length;
        }
    }

    walking.offsets = walkOffsets;
    walking.to = walkTo;
    walking.weight = walkWeight;
}

// Cache one verified compressed version per canonical resource URL. Storage
// failures are advisory; content mismatches are not.
const BINARY_CACHE = 'transport-map-binary-v1';
function isGzip(bytes) {
    return bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function matchesIdentity(bytes, expected) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === expected;
}

async function readBinaryResponse(response, url) {
    if (!response.ok) {
        throw new Error('HTTP ' + response.status + ' for ' + url);
    }
    const header = Number(response.headers.get('Content-Length'));
    // fetch() may transparently decode Content-Encoding. Then the
    // encoded Content-Length is not a valid progress denominator.
    const encoded = response.headers.has('Content-Encoding');
    const total = !encoded && Number.isFinite(header) && header > 0 ? header : 0;
    const parts = [];
    let received = 0,
        lastReport = 0;
    if (response.body) {
        const reader = response.body.getReader();
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            parts.push(value);
            received += value.byteLength;
            if (Date.now() - lastReport >= 75) {
                self.postMessage({ type: 'progress', received, total });
                lastReport = Date.now();
            }
        }
    } else {
        const arrayBuffer = await response.arrayBuffer();
        parts.push(new Uint8Array(arrayBuffer));
        received = arrayBuffer.byteLength;
    }
    self.postMessage({ type: 'progress', received, total });
    if (total && received !== total) {
        throw new Error('Incomplete data: ' + received + '/' + total);
    }
    const bytes = new Uint8Array(received);
    let cursor = 0;
    for (const part of parts) {
        bytes.set(part, cursor);
        cursor += part.byteLength;
    }
    return bytes;
}

async function loadBinaryResource(url, identity) {
    const verified = !!identity && !!globalThis.crypto?.subtle;
    if (
        identity &&
        (!/^[a-f0-9]{64}$/.test(identity.sha256) || !/^[a-f0-9]{64}$/.test(identity.raw_sha256))
    ) {
        throw new Error('Invalid binary resource identity');
    }
    let cache, key;
    let requestUrl = url;
    if (identity) {
        const resource = new URL(url);
        resource.search = '';
        resource.hash = '';
        key = resource.href;
        resource.searchParams.set('sha256', identity.sha256);
        requestUrl = resource.href;
    }
    if (verified) {
        try {
            cache = await globalThis.caches?.open(BINARY_CACHE);
            const cached = await cache?.match(key);
            if (cached?.headers.get('X-Transport-SHA256') === identity.sha256) {
                const bytes = new Uint8Array(await cached.arrayBuffer());
                if (isGzip(bytes) && (await matchesIdentity(bytes, identity.sha256))) {
                    console.info('[map] Binary cache hit', key);
                    self.postMessage({
                        type: 'phase',
                        stage: 'READING CACHE',
                        detail: 'Using the locally cached transport graph...',
                    });
                    return { bytes, store: async () => {} };
                }
            }
        } catch (error) {
            console.warn('[map] Binary cache read failed', error);
        }
    }
    const bytes = await readBinaryResponse(
        await fetch(requestUrl, { cache: 'no-cache' }),
        requestUrl,
    );
    if (
        verified &&
        !(await matchesIdentity(bytes, isGzip(bytes) ? identity.sha256 : identity.raw_sha256))
    ) {
        throw new Error('Transport resource identity mismatch; reload the page');
    }
    return {
        bytes,
        async store() {
            if (!verified || !cache || !isGzip(bytes)) return;
            try {
                await cache.put(
                    key,
                    new Response(bytes, {
                        headers: { 'X-Transport-SHA256': identity.sha256 },
                    }),
                );
            } catch (error) {
                console.warn('[map] Binary cache write failed', error);
            }
        },
    };
}

// Graph decode uses transferable typed arrays, not deep structured cloning.
let engineHandler = null;
self.onmessage = async (event) => {
    if (engineHandler && event.data.type?.startsWith('engine-')) {
        await engineHandler(event.data);
        return;
    }
    try {
        const { url, geometryOnly, engineConfig } = event.data;
        self.postMessage({
            type: 'phase',
            stage: 'FETCHING DATA',
            detail: 'Downloading the compressed transport graph...',
        });
        const resource = await loadBinaryResource(url, event.data.identity);
        const { bytes } = resource;
        self.postMessage({
            type: 'phase',
            stage: 'DECOMPRESSING',
            detail: 'Unpacking gzip (running in a Web Worker)...',
        });
        const decodedStarted = performance.now();
        const data = await decodeTransportBytes(bytes);
        const decodeMs = Math.round(performance.now() - decodedStarted);
        if (geometryOnly) {
            if (!Array.isArray(data.geometries)) throw new Error('Missing route geometry');
            await resource.store();
            self.postMessage({ type: 'ready', data, decodeMs });
            return;
        }
        const csrStarted = performance.now();
        if (!data.walking || !data.walk_transfers || !data.routes || !Array.isArray(data.stops)) {
            throw new Error('Missing required network data');
        }
        validateNetwork(data);
        await resource.store();
        buildWalkingCSR(data.walking);
        try {
            const { compactWalkingCSR } = await import('./routing/compact-graph.js');
            const compact = compactWalkingCSR(data.walking, data.stops);
            if (compact) Object.assign(data.walking, compact);
        } catch (error) {
            console.warn('[map] Compact walking topology fallback', error);
        }
        const csrMs = Math.round(performance.now() - csrStarted);
        // Index geometry before transferring its buffers; no graph cloning.
        const gridStarted = performance.now();
        try {
            const { buildWalkGrid } = await import('./routing/walk-grid.js');
            data.walking.segmentGrid = buildWalkGrid(data.walking);
        } catch (error) {
            console.warn('[map] Worker grid fallback', error);
        }
        const gridMs = Math.round(performance.now() - gridStarted);
        // Retain the compact adjacency in the persistent engine. The renderer
        // receives only geometry, the grid and small route/transfer metadata.
        if (engineConfig && engineConfig.walk_speed > 0) {
            try {
                const { createEngineService } = await import('./routing/engine-worker.js');
                const grid = data.walking.segmentGrid;
                const { routingTopology } = await import('./routing/compact-graph.js');
                const topology = routingTopology(data.walking);
                engineHandler = createEngineService(
                    { ...data, walking: topology },
                    engineConfig,
                    (message, transfer = []) => self.postMessage(message, transfer),
                );
                const {
                    nodeCount,
                    edgeCount,
                    terminalNodes,
                    nodeXY,
                    edgeAB,
                    edgeDirs,
                    edgeLengths,
                    contraction,
                } = data.walking;
                const uiWalking = {
                    nodeCount,
                    edgeCount,
                    terminalNodes,
                    nodeXY,
                    edgeAB,
                    edgeDirs,
                    edgeLengths,
                    contraction,
                    segmentGrid: grid,
                };
                const transfer = [
                    nodeXY,
                    edgeAB,
                    edgeDirs,
                    edgeLengths,
                    ...Object.values(grid || {}).filter(ArrayBuffer.isView),
                ].map((value) => value.buffer);
                self.postMessage(
                    {
                        type: 'ready',
                        engine: true,
                        data: { ...data, walking: uiWalking },
                        decodeMs,
                        csrMs,
                        gridMs,
                    },
                    transfer,
                );
                return;
            } catch (error) {
                engineHandler = null;
                console.warn('[map] Engine Worker fallback', error);
            }
        }
        const transfer = [];
        for (const value of Object.values(data.walking)) {
            if (ArrayBuffer.isView(value)) transfer.push(value.buffer);
        }
        for (const value of Object.values(data.walking.segmentGrid || {})) {
            if (ArrayBuffer.isView(value)) transfer.push(value.buffer);
        }
        for (const value of Object.values(data.walk_transfers || {})) {
            if (ArrayBuffer.isView(value)) transfer.push(value.buffer);
        }
        self.postMessage({
            type: 'phase',
            stage: 'BUILDING GRAPH',
            detail: 'Transferring binary graph buffers to the map...',
        });
        self.postMessage({ type: 'ready', data, decodeMs, csrMs, gridMs }, transfer);
    } catch (error) {
        self.postMessage({ type: 'error', message: String(error.message || error) });
    }
};
