export function buildWalkingCSR(walking) {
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
