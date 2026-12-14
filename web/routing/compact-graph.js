// Store long symmetric degree-two chains as ordered references to the existing
// geometry edges. All original IDs and Float32 routing weights survive.
export function compactWalkingCSR(graph, stops) {
    const { offsets, to, weight, nodeCount: n, edgeAB, edgeDirs, edgeLengths } = graph;
    const eligible = new Uint8Array(n);
    const incoming = new Uint8Array(n);
    for (let v = 0; v < n; v++) {
        const i = offsets[v];
        if (offsets[v + 1] - i === 2 && to[i] !== to[i + 1] && to[i] !== v && to[i + 1] !== v)
            eligible[v] = 1;
    }
    for (const stop of stops) if (stop.walk_node >= 0) eligible[stop.walk_node] = 0;
    for (const v of graph.terminalNodes) eligible[v] = 0;
    for (let v = 0; v < n; v++) {
        for (let i = offsets[v]; i < offsets[v + 1]; i++) {
            const u = to[i];
            if (!eligible[u]) continue;
            const j = offsets[u];
            const bit =
                to[j] === v && weight[j] === weight[i]
                    ? 1
                    : to[j + 1] === v && weight[j + 1] === weight[i]
                      ? 2
                      : 0;
            if (!bit || incoming[u] & bit) eligible[u] = 0;
            incoming[u] |= bit;
        }
    }
    for (let v = 0; v < n; v++) if (incoming[v] !== 3) eligible[v] = 0;
    if (edgeLengths.length >= 0x80000000) return null;
    // Match the CSR construction order. If a non-production graph has a
    // different ordering, leave it uncompressed rather than guessing.
    const edgeOfArc = new Uint32Array(to.length);
    const next = offsets.slice(0, -1);
    function record(a, b, edge, direction) {
        const i = next[a]++;
        if (i >= offsets[a + 1] || to[i] !== b || weight[i] !== Math.fround(edgeLengths[edge])) {
            return false;
        }
        edgeOfArc[i] = edge * 2 + direction;
        return true;
    }
    for (let i = 0; i < edgeLengths.length; i++) {
        const a = edgeAB[2 * i],
            b = edgeAB[2 * i + 1],
            d = edgeDirs[i];
        if (d !== 3 && d !== 13 && !record(a, b, i, 0)) return null;
        if (d !== 2 && d !== 12 && !record(b, a, i, 1)) return null;
    }
    for (let v = 0; v < n; v++) if (next[v] !== offsets[v + 1]) return null;
    const nodeMap = new Int32Array(n);
    const edges = [];
    let interiors = 0,
        chains = 0;
    for (let v = 0; v < n; v++) {
        if (eligible[v]) continue;
        for (let i = offsets[v]; i < offsets[v + 1]; i++) {
            if (eligible[to[i]] !== 1) continue;
            const path = [v],
                refs = [];
            let parent = v,
                arc = i;
            while (true) {
                const u = to[arc];
                path.push(u);
                refs.push(edgeOfArc[arc]);
                if (!eligible[u]) break;
                if (eligible[u] !== 1) throw new Error('Invalid symmetric chain');
                eligible[u] = 2;
                const j = offsets[u];
                arc = to[j] === parent ? j + 1 : j;
                parent = u;
            }
            if (path.length < 5) continue;
            chains++;
            for (let j = 1; j + 1 < path.length; j++) {
                nodeMap[path[j]] = -(edges.length + j + 1);
                interiors++;
            }
            for (const ref of refs) edges.push(ref);
        }
    }
    const oldBytes = offsets.byteLength + to.byteLength + weight.byteLength;
    const arcs = to.length - interiors * 2;
    const coreCount = n - interiors;
    const newBytes = (coreCount + 1) * 4 + arcs * 8 + nodeMap.byteLength + edges.length * 4;
    if (newBytes >= oldBytes) return null;
    const compactOffsets = new Uint32Array(coreCount + 1);
    const compactTo = new Uint32Array(arcs);
    const compactWeight = new Float32Array(arcs);
    let cursor = 0,
        row = 0;
    for (let v = 0; v < n; v++) {
        if (nodeMap[v] < 0) continue;
        nodeMap[v] = row++;
        const first = offsets[v],
            last = offsets[v + 1];
        compactTo.set(to.subarray(first, last), cursor);
        compactWeight.set(weight.subarray(first, last), cursor);
        cursor += last - first;
        compactOffsets[row] = cursor;
    }
    if (cursor !== arcs || row !== coreCount) throw new Error('Invalid compact arc count');
    return {
        offsets: compactOffsets,
        to: compactTo,
        weight: compactWeight,
        nodeMap,
        chainEdges: Uint32Array.from(edges),
        contraction: {
            interiors,
            chains,
            coreCount,
            originalArcs: to.length,
            arcs,
            oldBytes,
            newBytes,
        },
    };
}

// Negative arc IDs address the two implicit arcs of a chain interior.
// Positive IDs (including zero) address the remaining CSR rows.
export function createArcReader(graph) {
    const {
        offsets,
        to,
        weight,
        nodeMap,
        chainEdges,
        edgeAB,
        edgeLengths,
        chainNodes,
        chainWeights,
    } = graph;
    if (!nodeMap)
        return {
            start: (v) => offsets[v],
            end: (v) => offsets[v + 1],
            target: (i) => to[i],
            cost: (i) => weight[i],
        };
    function chainNode(index) {
        if (!(chainNodes instanceof Uint8Array)) return chainNodes[index];
        const offset = index * 3;
        return chainNodes[offset] | (chainNodes[offset + 1] << 8) | (chainNodes[offset + 2] << 16);
    }
    function reference(i) {
        const position = Math.floor((-i - 1) / 2);
        return chainEdges[position - (i % 2 ? 0 : 1)];
    }
    return {
        start(v) {
            const row = nodeMap[v];
            return row < 0 ? row * 2 : offsets[row];
        },
        end(v) {
            const row = nodeMap[v];
            return row < 0 ? row * 2 + 2 : offsets[row + 1];
        },
        target(i) {
            if (i >= 0) return to[i];
            if (chainNodes) return chainNode(Math.floor((-i - 1) / 2) + (i % 2 ? 1 : -1));
            const ref = reference(i),
                edge = Math.floor(ref / 2),
                dir = ref % 2;
            return edgeAB[edge * 2 + (i % 2 ? 1 - dir : dir)];
        },
        cost(i) {
            if (i >= 0) return weight[i];
            if (chainWeights) return chainWeights[Math.floor((-i - 1) / 2) - (i % 2 ? 0 : 1)];
            return Math.fround(edgeLengths[Math.floor(reference(i) / 2)]);
        },
    };
}

// Remove the dependency on the original drawing geometry before transferring
// it to the UI. The worker retains only chain vertices and Float32 weights.
export function routingTopology(graph) {
    const { nodeCount, terminalNodes, offsets, to, weight, nodeMap, chainEdges } = graph;
    const result = { nodeCount, terminalNodes, offsets, to, weight };
    if (!nodeMap) return result;
    const map = nodeMap.slice();
    const n = chainEdges.length + graph.contraction.chains;
    const narrow = nodeCount <= 0x1000000;
    const chainNodes = narrow ? new Uint8Array(n * 3) : new Uint32Array(n);
    function putNode(index, node) {
        if (!narrow) {
            chainNodes[index] = node;
            return;
        }
        const offset = index * 3;
        chainNodes[offset] = node;
        chainNodes[offset + 1] = node >>> 8;
        chainNodes[offset + 2] = node >>> 16;
    }
    const chainWeights = new Float32Array(n);
    let pos = 0,
        beginning = true;
    for (const ref of chainEdges) {
        const edge = Math.floor(ref / 2),
            dir = ref % 2;
        const a = graph.edgeAB[edge * 2 + dir],
            b = graph.edgeAB[edge * 2 + 1 - dir];
        if (beginning) putNode(pos, a);
        chainWeights[pos] = Math.fround(graph.edgeLengths[edge]);
        putNode(++pos, b);
        if (nodeMap[b] < 0) {
            map[b] = -pos - 1;
            beginning = false;
        } else {
            pos++;
            beginning = true;
        }
    }
    if (pos !== n || !beginning) throw new Error('Invalid chain geometry');
    return { ...result, nodeMap: map, chainNodes, chainWeights };
}
