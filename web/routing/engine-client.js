import { directionCodec } from './engine-wire.js';

export function createEngineClient(worker, routes) {
    const codec = directionCodec(routes);
    let generation = -1,
        serial = 0,
        activeWave = null,
        available = Boolean(worker);
    const pending = new Map();
    function disable(error = new Error('Engine Worker unavailable')) {
        if (!available) return;
        available = false;
        worker.terminate();
        for (const job of pending.values()) job.reject(error);
        pending.clear();
        const wave = activeWave;
        activeWave = null;
        if (wave && !wave.idle()) wave.fail(error);
    }
    function send(type, args, id) {
        if (!available) throw new Error('Engine Worker unavailable');
        worker.postMessage({ type, token: generation, args, id });
    }
    function begin(token, release = false) {
        if (token < generation) return false;
        if (token > generation) {
            generation = token;
            activeWave = null;
            for (const job of pending.values()) job.resolve(null);
            pending.clear();
            if (available) send('engine-generation', { release });
        } else if (release && available) send('engine-generation', { release });
        return available;
    }
    function request(type, args, token, hooks = {}) {
        if (!begin(token)) return Promise.resolve(null);
        const id = ++serial;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject, hooks });
            try {
                send(type, args, id);
            } catch (error) {
                pending.delete(id);
                reject(error);
            }
        });
    }
    worker?.addEventListener('message', (event) => {
        const m = event.data;
        if (m.token !== generation) return;
        const job = pending.get(m.id);
        try {
            if (m.type === 'engine-result' && job) {
                pending.delete(m.id);
                if (m.value?.evidenceRounds !== undefined) {
                    const { evidenceRounds, ...value } = m.value;
                    value.evidence =
                        job.evidence ?? Array.from({ length: evidenceRounds }, () => new Map());
                    job.resolve(value);
                } else job.resolve(m.value);
            } else if (m.type === 'engine-evidence' && job) {
                const started = performance.now();
                job.evidence ??= Array.from({ length: m.rounds }, () => new Map());
                codec.appendEvidence(job.evidence, m.entries);
                job.hooks.onEvidenceBatch?.(m.entries.length, performance.now() - started);
            } else if (m.type === 'engine-error' && job) {
                pending.delete(m.id);
                job.reject(new Error(m.message));
            } else if (m.type === 'engine-events' && job) {
                for (const item of m.events) {
                    if (item[0] === 'evidence')
                        job.hooks.onEvidence?.(
                            item[1],
                            item[4] ? codec.unpackCandidate(item[2]) : { totalMinutes: item[2] },
                            item[3],
                            item[4],
                        );
                    else if (item[0] === 'ride')
                        job.hooks.onRideEdge?.(item[1], codec.decode(item[2]), item[3], item[4]);
                    else if (item[0] === 'round') job.hooks.onRoundDone?.(item[1]);
                    else if (item[0] === 'phase') job.hooks.onPhase?.(item[1], item[2], item[3]);
                }
            } else if (m.type === 'engine-tier') activeWave?.tier(m);
            else if (m.type === 'engine-idle') activeWave?.complete(m.stats);
            else if (m.type === 'engine-wave-error') disable(new Error(m.message));
        } catch (error) {
            disable(error);
        }
    });
    worker?.addEventListener('error', (event) =>
        disable(new Error(event.message || 'Engine Worker failed')),
    );
    worker?.addEventListener('messageerror', () => disable(new Error('Engine message failed')));
    function startWave(options) {
        if (!begin(options.token)) throw new Error('Engine Worker unavailable');
        const state = {
            remaining: [null, null, null, null],
            settled: [null, null, null, null],
            ready: [false, false, false, false],
            originBounds: null,
            originInterval: null,
        };
        const sources = Array.from({ length: 3 }, () => new Map());
        const closed = [false, false, false];
        let done = false,
            stats = { settled: 0, running: false, completedTiers: [false, false, false, false] };
        const current = () => options.isCurrent() && generation === options.token;
        function closeTier(tier) {
            if (!current() || tier >= 3 || closed[tier]) return;
            closed[tier] = true;
            send('engine-wave-close', { tier, sources: sources[tier] });
            sources[tier].clear();
        }
        const result = {
            state,
            idle: () => done,
            stats: () => stats,
            closeTier,
            begin() {
                if (current())
                    send('engine-wave-start', {
                        anchor: options.anchor,
                        originRadius: options.originRadius,
                        originInfo: options.originInfo,
                    });
            },
            addSource(tier, node, radius) {
                if (!current() || closed[tier] || tier < 0 || tier >= 3 || node < 0 || radius <= 0)
                    return;
                if (radius > (sources[tier].get(node) || -1)) sources[tier].set(node, radius);
            },
            finish() {
                if (!current()) return;
                for (let tier = 0; tier < 3; tier++) closeTier(tier);
                send('engine-wave-finish');
            },
            tier(message) {
                if (!current()) return;
                const { tier } = message;
                state.remaining[tier] = message.remaining;
                state.settled[tier] = message.settled;
                state.ready[tier] = message.ready;
                if (tier === 3) {
                    state.originBounds = message.originBounds;
                    state.originInterval = message.originInterval;
                }
                stats = message.stats;
                options.onTier(tier);
            },
            complete(value) {
                if (current()) {
                    stats = value;
                    done = true;
                    options.onIdle();
                }
            },
            fail(error) {
                if (current()) {
                    done = true;
                    options.onError(error);
                }
            },
        };
        activeWave = result;
        return result;
    }
    return {
        get available() {
            return available;
        },
        begin,
        request,
        disable,
        startWave,
        search: (args, token, hooks) => request('engine-search', args, token, hooks),
    };
}
