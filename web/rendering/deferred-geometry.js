// One in-flight request; a failure keeps the stop-chain fallback usable.
export function createDeferredGeometry({
    available,
    load,
    install,
    onReady,
    onError,
    onSettled,
    now = () => performance.now(),
    retryMs = 5000,
}) {
    let state = available ? 'deferred' : 'ready';
    let pending = null;
    let retryAt = 0;
    function needsLoad() {
        return (
            state === 'deferred' || state === 'loading' || (state === 'failed' && now() >= retryAt)
        );
    }
    function ensure() {
        if (pending) return pending;
        if (!needsLoad()) return Promise.resolve(state === 'ready');
        state = 'loading';
        pending = Promise.resolve()
            .then(load)
            .then(install)
            .then(
                () => {
                    state = 'ready';
                    return true;
                },
                (error) => {
                    state = 'failed';
                    retryAt = now() + retryMs;
                    onError(error);
                    return false;
                },
            )
            .then((ready) => {
                if (ready) onReady();
                return ready;
            })
            .finally(() => {
                pending = null;
                onSettled();
            });
        return pending;
    }
    return {
        get state() {
            return state;
        },
        needsLoad,
        ensure,
    };
}
