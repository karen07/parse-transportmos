import { legParts, relationKey } from '../routing/legs.js';

export function createRouteGeometry({ stops, routes, project }) {
    const directionShapeCache = new WeakMap();
    function geometryLines(geometry) {
        if (!geometry) {
            return [];
        }

        if (geometry.type === 'LineString') {
            return geometry.coordinates ? [geometry.coordinates] : [];
        }

        if (geometry.type === 'MultiLineString') {
            return geometry.coordinates || [];
        }

        if (geometry.type === 'GeometryCollection') {
            const result = [];

            for (const item of geometry.geometries || []) {
                result.push(...geometryLines(item));
            }

            return result;
        }

        return [];
    }

    function getDirectionShape(direction) {
        const cached = directionShapeCache.get(direction);
        if (cached) return cached;
        const parts = geometryLines(direction.geometry);
        if (!Array.isArray(direction.geometryAnchors)) return { parts: [], anchors: [] };
        const offsets = [];
        let offset = 0;
        for (const line of parts) {
            offsets.push(offset);
            offset += Math.max(0, line.length - 1);
        }
        const anchors = direction.geometryAnchors.map((item) => {
            if (!item) return null;
            const [partIndex, segmentIndex, fraction] = item;
            const t = fraction / 1000000;
            const a = parts[partIndex][segmentIndex];
            const b = parts[partIndex][segmentIndex + 1];
            return {
                partIndex,
                segmentIndex,
                t,
                progress: offsets[partIndex] + segmentIndex + t,
                coord: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
            };
        });
        const shape = { parts, anchors };
        directionShapeCache.set(direction, shape);
        return shape;
    }

    // Validate every assignment before any route is mutated. A failed payload
    // leaves the complete stop-chain fallback available.
    function installGeometry(payload, expectedId) {
        if (payload.geometry_id !== expectedId) throw new Error('Geometry version mismatch');
        const assignments = [];
        for (const route of Object.values(routes)) {
            for (const direction of route.directions) {
                if (typeof direction.geometry !== 'number') continue;
                const shape = payload.geometries[direction.geometry];
                const anchors = payload.geometryAnchors[direction.geometry];
                if (
                    !shape ||
                    !Array.isArray(anchors) ||
                    anchors.length !== direction.stops.length
                ) {
                    throw new Error('Unknown geometry or projection index');
                }
                const parts = geometryLines(shape);
                for (const item of anchors) {
                    if (item === null) continue;
                    if (
                        !Array.isArray(item) ||
                        item.length !== 3 ||
                        !item.every(Number.isInteger) ||
                        !parts[item[0]] ||
                        item[1] < 0 ||
                        item[1] + 1 >= parts[item[0]].length ||
                        item[2] < 0 ||
                        item[2] > 1000000
                    ) {
                        throw new Error('Invalid geometry projection');
                    }
                }
                for (let i = 0; i < direction.edge_meters.length; ++i) {
                    if (direction.edge_meters[i] !== null && (!anchors[i] || !anchors[i + 1])) {
                        throw new Error('Mapped distance without geometry projections');
                    }
                }
                assignments.push([direction, shape, anchors]);
            }
        }
        for (const [direction, shape, anchors] of assignments) {
            direction.geometry = shape;
            direction.geometryAnchors = anchors;
        }
    }

    function pushUniqueCoord(target, coord) {
        if (target.length === 0) {
            target.push(coord);
            return;
        }

        const last = target[target.length - 1];

        if (last[0] === coord[0] && last[1] === coord[1]) {
            return;
        }

        target.push(coord);
    }

    function samePartSegment(part, start, end) {
        const result = [];

        pushUniqueCoord(result, start.coord);

        if (start.segmentIndex === end.segmentIndex) {
            pushUniqueCoord(result, end.coord);
            return result;
        }

        for (let i = start.segmentIndex + 1; i <= end.segmentIndex; ++i) {
            pushUniqueCoord(result, part[i]);
        }

        pushUniqueCoord(result, end.coord);
        return result;
    }

    function firstPartSegment(part, start) {
        const result = [];

        pushUniqueCoord(result, start.coord);

        for (let i = start.segmentIndex + 1; i < part.length; ++i) {
            pushUniqueCoord(result, part[i]);
        }

        return result;
    }

    function lastPartSegment(part, end) {
        const result = [];

        for (let i = 0; i <= end.segmentIndex; ++i) {
            pushUniqueCoord(result, part[i]);
        }

        pushUniqueCoord(result, end.coord);
        return result;
    }

    function routeSinglePartGeometry(part) {
        const direction = part.direction;
        const startPos = part.startPos;
        const endPos = part.endPos;

        if (startPos === undefined || endPos === undefined || startPos < 0 || endPos <= startPos) {
            return null;
        }

        // A rejected metric edge has no trusted shape. For a longer leg retain
        // each accepted edge and use an explicit stop-chain fallback for others.
        if (direction.edge_meters.slice(startPos, endPos).some((value) => value === null)) {
            if (endPos === startPos + 1) return null;
            const lines = [];
            for (let pos = startPos; pos < endPos; ++pos) {
                const edge =
                    routeSinglePartGeometry({ direction, startPos: pos, endPos: pos + 1 }) ||
                    stopChainGeometry(direction, pos, pos + 1);
                lines.push(...geometryLines(edge));
            }
            return lines.length ? { type: 'MultiLineString', coordinates: lines } : null;
        }

        const shape = getDirectionShape(direction);
        const start = shape.anchors[startPos];
        const end = shape.anchors[endPos];

        if (!start || !end || end.progress <= start.progress) {
            return null;
        }

        if (start.partIndex === end.partIndex) {
            const coordinates = samePartSegment(shape.parts[start.partIndex], start, end);

            if (coordinates.length < 2) {
                return null;
            }

            return {
                type: 'LineString',
                coordinates: coordinates,
            };
        }

        const lines = [];
        const first = firstPartSegment(shape.parts[start.partIndex], start);

        if (first.length >= 2) {
            lines.push(first);
        }

        for (let partIndex = start.partIndex + 1; partIndex < end.partIndex; ++partIndex) {
            const part = shape.parts[partIndex];

            if (part.length >= 2) {
                lines.push(part);
            }
        }

        const last = lastPartSegment(shape.parts[end.partIndex], end);

        if (last.length >= 2) {
            lines.push(last);
        }

        if (lines.length === 0) {
            return null;
        }

        if (lines.length === 1) {
            return {
                type: 'LineString',
                coordinates: lines[0],
            };
        }

        return {
            type: 'MultiLineString',
            coordinates: lines,
        };
    }

    function stopChainGeometry(direction, startPos, endPos) {
        if (!direction || !direction.stops || endPos <= startPos) {
            return null;
        }

        const coords = [];

        for (let pos = startPos; pos <= endPos; ++pos) {
            const stop = stops[direction.stops[pos]];

            if (!stop || !Number.isFinite(stop.lon) || !Number.isFinite(stop.lat)) {
                continue;
            }

            const coord = [stop.lon, stop.lat];
            const previous = coords[coords.length - 1];

            if (!previous || previous[0] !== coord[0] || previous[1] !== coord[1]) {
                coords.push(coord);
            }
        }

        if (coords.length < 2) {
            return null;
        }

        return { type: 'LineString', coordinates: coords };
    }

    function routeSegmentGeometry(leg) {
        const lines = [];

        for (const part of legParts(leg)) {
            if (part.endPos <= part.startPos) {
                continue;
            }

            // Rail route ways may be incomplete or unordered in OSM.
            // Never hide an otherwise reachable segment merely because map
            // matching failed: join its ordered stations as a fallback.
            const geometry =
                routeSinglePartGeometry(part) ||
                stopChainGeometry(part.direction, part.startPos, part.endPos);

            if (geometry) {
                lines.push(...geometryLines(geometry));
            }
        }

        if (lines.length === 0) {
            return null;
        }

        if (lines.length === 1) {
            return {
                type: 'LineString',
                coordinates: lines[0],
            };
        }

        return {
            type: 'MultiLineString',
            coordinates: lines,
        };
    }

    function fallbackTripLegLatLngs(leg) {
        const result = [];

        function pushStop(stopIndex) {
            const stop = stops[stopIndex];

            if (!stop) {
                return;
            }

            const latlng = [stop.lat, stop.lon];
            const last = result[result.length - 1];

            if (last && last[0] === latlng[0] && last[1] === latlng[1]) {
                return;
            }

            result.push(latlng);
        }

        for (const part of legParts(leg)) {
            if (!part || !part.direction || !part.direction.stops) {
                continue;
            }

            const startPos = Math.max(0, Number(part.startPos) || 0);
            const endPos = Math.min(part.direction.stops.length - 1, Number(part.endPos) || 0);

            if (endPos < startPos) {
                continue;
            }

            for (let pos = startPos; pos <= endPos; ++pos) {
                pushStop(part.direction.stops[pos]);
            }
        }

        return result;
    }

    function tripGeometryEndpointDistanceMeters(latlng, stopIndex) {
        const stop = stops[stopIndex];

        if (
            !stop ||
            !latlng ||
            latlng.length < 2 ||
            !Number.isFinite(latlng[0]) ||
            !Number.isFinite(latlng[1])
        ) {
            return Infinity;
        }

        const xy = project(latlng[1], latlng[0]);
        return Math.hypot(stop.x - xy[0], stop.y - xy[1]);
    }

    function tripEdgeGeometryLines(direction, startPos, endPos) {
        const startStopIndex = direction.stops[startPos];
        const endStopIndex = direction.stops[endPos];
        const fallback = [
            [stops[startStopIndex].lat, stops[startStopIndex].lon],
            [stops[endStopIndex].lat, stops[endStopIndex].lon],
        ];

        try {
            const geometry = routeSinglePartGeometry({
                direction: direction,
                startPos: startPos,
                endPos: endPos,
            });

            if (!geometry) {
                return [fallback];
            }

            const lines = geometryLines(geometry)
                .filter((line) => line && line.length >= 2)
                .map((line) =>
                    line
                        .map((coord) => [coord[1], coord[0]])
                        .filter(
                            (latlng) => Number.isFinite(latlng[0]) && Number.isFinite(latlng[1]),
                        ),
                )
                .filter((line) => line.length >= 2);

            if (!lines.length) {
                return [fallback];
            }

            const first = lines[0][0];
            const lastLine = lines[lines.length - 1];
            const last = lastLine[lastLine.length - 1];
            const startError = tripGeometryEndpointDistanceMeters(first, startStopIndex);
            const endError = tripGeometryEndpointDistanceMeters(last, endStopIndex);

            /*
             * A route geometry can pass close to the same stop several times.
             * If map matching selected another branch of a loop, reject only
             * this stop-to-stop edge instead of corrupting the whole trip leg.
             */
            if (startError > 250.0 || endError > 250.0) {
                console.warn(
                    'Trip edge geometry rejected',
                    startError,
                    endError,
                    startStopIndex,
                    endStopIndex,
                );
                return [fallback];
            }

            return lines;
        } catch (error) {
            console.warn('Trip edge geometry fallback', error, startStopIndex, endStopIndex);
            return [fallback];
        }
    }

    function tripLegLatLngLines(leg) {
        const result = [];
        const route = routes[leg.routeKey];

        for (const part of legParts(leg)) {
            if (!part || !part.direction || !part.direction.stops) {
                continue;
            }

            const directionBelongsToRoute =
                route && route.directions && route.directions.includes(part.direction);

            if ((part.routeKey && part.routeKey !== leg.routeKey) || !directionBelongsToRoute) {
                console.error(
                    'Trip leg/geometry route mismatch',
                    leg.routeKey,
                    part.routeKey,
                    relationKey(part.direction),
                );
                continue;
            }

            const startPos = Math.max(0, Number(part.startPos) || 0);
            const endPos = Math.min(part.direction.stops.length - 1, Number(part.endPos) || 0);

            for (let pos = startPos; pos < endPos; ++pos) {
                result.push(...tripEdgeGeometryLines(part.direction, pos, pos + 1));
            }
        }

        if (result.length) {
            return result;
        }

        const fallback = fallbackTripLegLatLngs(leg);
        return fallback.length >= 2 ? [fallback] : [];
    }
    return {
        geometryLines,
        routeSegmentGeometry,
        fallbackTripLegLatLngs,
        tripLegLatLngLines,
        routeSinglePartGeometry,
        stopChainGeometry,
        installGeometry,
    };
}
