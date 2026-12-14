export function zoomFade(zoom, minimum) {
    return Math.max(0, Math.min(1, zoom - minimum));
}

export function coverageWidthForZoom(zoom) {
    const stops = [
        [11, 10],
        [12, 8],
        [13, 6],
        [14, 5],
        [15, 4],
        [16, 3],
    ];
    if (zoom <= stops[0][0]) return stops[0][1];
    for (let i = 1; i < stops.length; ++i) {
        const [z, width] = stops[i];
        if (zoom <= z) {
            const [prevZ, prevWidth] = stops[i - 1];
            return prevWidth + ((width - prevWidth) * (zoom - prevZ)) / (z - prevZ);
        }
    }
    return 3;
}

export function* coverageRingSpans(x0, y0, x1, y1, cx, cy) {
    if (x0 > x1 || y0 > y1) return;
    cx = Math.max(x0, Math.min(x1, cx));
    cy = Math.max(y0, Math.min(y1, cy));
    yield [cx, cy, 1, 0, 1];
    const radius = Math.max(cx - x0, x1 - cx, cy - y0, y1 - cy);
    for (let r = 1; r <= radius; ++r) {
        const left = cx - r,
            right = cx + r;
        const bottom = cy - r,
            top = cy + r;
        const firstX = Math.max(x0, left),
            lastX = Math.min(x1, right);
        const firstY = Math.max(y0, bottom + 1),
            lastY = Math.min(y1, top - 1);
        if (bottom >= y0) yield [firstX, bottom, 1, 0, lastX - firstX + 1];
        if (top <= y1) yield [firstX, top, 1, 0, lastX - firstX + 1];
        if (firstY <= lastY) {
            if (left >= x0) yield [left, firstY, 0, 1, lastY - firstY + 1];
            if (right <= x1) yield [right, firstY, 0, 1, lastY - firstY + 1];
        }
    }
}
