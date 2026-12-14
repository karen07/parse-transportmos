export function bitset(size) {
    return new Uint8Array(Math.ceil(size / 8));
}

export function hasBit(bits, index) {
    return (bits[index >>> 3] & (1 << (index & 7))) !== 0;
}

export function setBit(bits, index) {
    bits[index >>> 3] |= 1 << (index & 7);
}
