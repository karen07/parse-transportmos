export function legParts(leg) {
    if (leg.parts && leg.parts.length) {
        return leg.parts;
    }

    return [
        {
            direction: leg.direction,
            startPos: leg.startPos,
            endPos: leg.endPos,
        },
    ];
}

export function legStartStopIndex(leg) {
    const parts = legParts(leg);

    for (const part of parts) {
        if (
            part &&
            part.direction &&
            part.direction.stops &&
            part.startPos !== undefined &&
            part.startPos >= 0 &&
            part.startPos < part.direction.stops.length
        ) {
            return part.direction.stops[part.startPos];
        }
    }

    return leg.startStopIndex;
}

export function legEndStopIndex(leg) {
    const parts = legParts(leg);

    for (let i = parts.length - 1; i >= 0; --i) {
        const part = parts[i];

        if (
            part &&
            part.direction &&
            part.direction.stops &&
            part.endPos !== undefined &&
            part.endPos >= 0 &&
            part.endPos < part.direction.stops.length
        ) {
            return part.direction.stops[part.endPos];
        }
    }

    return leg.endStopIndex;
}

export function relationKey(direction) {
    // Distinguish clipped variants of the same OSM relation.
    if (direction.direction_id !== undefined && direction.direction_id !== null) {
        return String(direction.direction_id);
    }
    if (direction.relation_id !== null && direction.relation_id !== undefined) {
        return String(direction.relation_id);
    }

    return [direction.from || '', direction.to || '', direction.stops.join(',')].join(':');
}

// Pairing contradictory PTv2 roles keeps through travel but grants no access.
export function stopAllowsBoarding(direction, pos) {
    const role = direction?.stop_roles?.[pos] || '';
    return !role.endsWith('_exit_only') && !role.endsWith('_no_access');
}

export function stopAllowsAlighting(direction, pos) {
    const role = direction?.stop_roles?.[pos] || '';
    return !role.endsWith('_entry_only') && !role.endsWith('_no_access');
}
