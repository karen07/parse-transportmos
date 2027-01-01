const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
global.self = { postMessage() {} };
vm.runInThisContext(fs.readFileSync('web/routes-data-worker.js', 'utf8'));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fixture = (text) => {
    const raw = Buffer.from(text);
    const bytes = gzipSync(raw);
    return { raw, bytes, identity: { sha256: digest(bytes), raw_sha256: digest(raw) } };
};
const a = fixture('network A'),
    b = fixture('network B'),
    g = fixture('geometry');
const net = 'https://example.test/map/routes-network.bin.gz';
const geo = 'https://example.test/map/routes-geometry.bin.gz';
const slots = new Map();
const storage = {
    async match(key) {
        return slots.get(key)?.clone();
    },
    async put(key, response) {
        slots.set(key, response.clone());
    },
};
global.caches = {
    async open(name) {
        assert.equal(name, BINARY_CACHE);
        return storage;
    },
};
let requests = [],
    next = a.bytes;
global.fetch = async (url, options) => {
    requests.push(url);
    assert.equal(options.cache, 'no-cache');
    return new Response(next);
};
async function load(url, item, store = true) {
    const resource = await loadBinaryResource(url, item.identity);
    if (store) await resource.store();
    return Buffer.from(resource.bytes);
}
(async () => {
    assert.deepEqual(await load(net, a, false), a.bytes);
    assert.equal(slots.size, 0);
    await load(net, a);
    assert.equal(requests.length, 2);
    assert.equal(requests[0], net + '?sha256=' + a.identity.sha256);
    await load(net, a);
    assert.equal(requests.length, 2);
    next = g.bytes;
    await load(geo, g);
    next = b.bytes;
    await load(net, b);
    assert.equal(slots.size, 2);
    assert.equal(requests.length, 4);
    await load(geo, g);
    assert.equal(requests.length, 4);
    await assert.rejects(load(net, a), /identity mismatch/);
    await load(net, b);
    assert.equal(requests.length, 5);
    slots.set(net, new Response(a.bytes, { headers: { 'X-Transport-SHA256': b.identity.sha256 } }));
    await load(net, b);
    assert.equal(requests.length, 6);
    next = a.raw;
    assert.deepEqual(await load(net, a), a.raw);
    assert.equal(requests.length, 7);
    await load(net, b);
    assert.equal(requests.length, 7);
    global.caches = {
        async open() {
            throw Error('denied');
        },
    };
    next = a.bytes;
    await load(net, a);
    global.caches = {
        async open() {
            return {
                ...storage,
                async put() {
                    throw Error('quota');
                },
            };
        },
    };
    await load(net, a);
    global.caches = undefined;
    await load(net, a);
    assert.equal(requests.length, 10);
    console.log(
        'PASS: binary cache hit, invalidation, bounded slots, corruption, raw and fallback',
    );
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
