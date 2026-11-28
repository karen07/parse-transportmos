export function makeCoverageHeap() {
    let capacity = 4096;
    let keys = new Float64Array(capacity);
    let nodes = new Uint32Array(capacity);
    const result = [0, 0];
    let length = 0;
    return {
        get size() {
            return length;
        },
        push(key, node) {
            if (length === capacity) {
                capacity *= 2;
                const nextKeys = new Float64Array(capacity);
                const nextNodes = new Uint32Array(capacity);
                nextKeys.set(keys);
                nextNodes.set(nodes);
                keys = nextKeys;
                nodes = nextNodes;
            }
            let i = length++;
            while (i > 0) {
                const parent = (i - 1) >>> 1;
                if (keys[parent] <= key) break;
                keys[i] = keys[parent];
                nodes[i] = nodes[parent];
                i = parent;
            }
            keys[i] = key;
            nodes[i] = node;
        },
        pop() {
            result[0] = keys[0];
            result[1] = nodes[0];
            const key = keys[--length];
            const node = nodes[length];
            if (length > 0) {
                let i = 0;
                while (i * 2 + 1 < length) {
                    let child = i * 2 + 1;
                    if (child + 1 < length && keys[child + 1] < keys[child]) {
                        child++;
                    }
                    if (key <= keys[child]) break;
                    keys[i] = keys[child];
                    nodes[i] = nodes[child];
                    i = child;
                }
                keys[i] = key;
                nodes[i] = node;
            }
            return result;
        },
    };
}
