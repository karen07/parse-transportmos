export function readShareState(params) {
    function number(key, min, max) {
        const raw = params.get(key);
        if (raw === null || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
        const value = Number(raw);
        return Number.isFinite(value) && value >= min && value <= max ? value : null;
    }
    function point(latKey, lonKey) {
        const lat = number(latKey, -90, 90);
        const lon = number(lonKey, -180, 180);
        return lat === null || lon === null ? null : { lat, lon };
    }
    function integer(key, min, max) {
        const value = number(key, min, max);
        return Number.isInteger(value) ? value : null;
    }
    const modes = params.get('modes');
    const allowedModes = ['bus', 'tram', 'trolleybus', 'metro', 'mcc', 'rail'];
    const modeList = modes === null ? null : modes === '' ? [] : modes.split(',');
    const time = params.get('time') === 'unlimited' ? 185 : integer('time', 0, 185);
    const origin = point('lat', 'lon');
    const target = origin ? point('to_lat', 'to_lon') : null;
    const targetStop = target ? params.get('to_stop') : null;
    return {
        origin,
        target,
        targetStop,
        modes: modeList && modeList.every((mode) => allowedModes.includes(mode)) ? modeList : null,
        walk: integer('walk', 1, 15),
        transfers: integer('transfers', 0, 2),
        time: time !== null && time % 5 === 0 ? time : null,
        opacity: integer('opacity', 0, 100),
        panel: integer('panel', 0, 1),
        alternative: integer('alternative', 0, 7) ?? 0,
        focus: params.get('route'),
        tier: integer('tier', 0, 2),
    };
}

export function writeShareState(url, state) {
    const params = url.searchParams;
    function set(key, value) {
        if (value === null || value === undefined) params.delete(key);
        else params.set(key, String(value));
    }
    function point(latKey, lonKey, value) {
        set(latKey, value ? value.lat.toFixed(6) : null);
        set(lonKey, value ? value.lon.toFixed(6) : null);
    }
    point('lat', 'lon', state.origin);
    point('to_lat', 'to_lon', state.target);
    set('to_stop', state.target ? state.target.stopId : null);
    // Camera position is never part of the shared state.
    for (const key of ['map_lat', 'map_lon', 'zoom']) params.delete(key);
    set('modes', state.modes.join(','));
    set('walk', state.walk);
    set('transfers', state.transfers);
    set('time', state.time === 185 ? 'unlimited' : state.time);
    set('opacity', state.opacity);
    set('panel', state.panel);
    set('lang', state.lang);
    set('theme', state.theme);
    set('alternative', state.target ? state.alternative : null);
    set('route', state.origin && !state.target ? state.focus?.routeKey : null);
    set('tier', state.origin && !state.target ? state.focus?.transferCount : null);
    return url;
}
