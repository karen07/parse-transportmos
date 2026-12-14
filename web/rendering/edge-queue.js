// Bounded append-only chunks avoid growing a multi-million-entry JS array.
const SHIFT = 14;
const SIZE = 1 << SHIFT;
const MASK = SIZE - 1;

export function createEdgeQueue() {
    let length = 0;
    const chunks = [];
    return {
        get length() {
            return length;
        },
        get bytes() {
            return chunks.length * SIZE * 4;
        },
        push(id) {
            const index = length >>> SHIFT;
            if (index === chunks.length) chunks.push(new Uint32Array(SIZE));
            chunks[index][length & MASK] = id;
            length++;
        },
        at(index) {
            return chunks[index >>> SHIFT][index & MASK];
        },
        clear() {
            chunks.length = 0;
            length = 0;
        },
    };
}
