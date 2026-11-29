"""Lossless string-dictionary metadata codec for TMAPBIN1 resources."""

import math
import struct
from collections import Counter


def encode_unsigned_varint(output, value):
    if type(value) is not int or not 0 <= value < 2**32:
        raise ValueError("Unsigned varint exceeds 32 bits")
    while value >= 128:
        output.append((value & 127) | 128)
        value >>= 7
    output.append(value)


def encode_signed_varint(output, value):
    if type(value) is not int or not -(2**31) <= value < 2**31:
        raise ValueError("Signed varint exceeds 32 bits")
    encode_unsigned_varint(output, (value << 1) ^ (value >> 31))


def scaled_integer(value, exponent):
    if type(value) not in (int, float):
        return None
    if type(value) is int and abs(value) >= 2**53:
        return None
    if not math.isfinite(value) or (value == 0 and math.copysign(1, value) < 0):
        return None
    scale = 10**exponent
    if not -(2**31) / scale <= value < 2**31 / scale:
        return None
    integer = round(value * scale)
    if -(2**31) <= integer < 2**31 and integer / scale == value:
        return integer
    return None


def encode_metadata(root):
    counts = Counter()

    def collect(value, depth=0):
        if depth > 64:
            raise ValueError("Metadata nesting exceeds 64")
        if isinstance(value, str):
            counts[value] += 1
        elif isinstance(value, dict):
            for key, child in value.items():
                if not isinstance(key, str):
                    raise ValueError("Metadata keys must be strings")
                counts[key] += 1
                collect(child, depth + 1)
        elif isinstance(value, (list, tuple)):
            for child in value:
                collect(child, depth + 1)

    if not isinstance(root, dict):
        raise ValueError("Metadata root must be a map")
    collect(root)
    strings = sorted(counts, key=lambda key: (-counts[key], key))
    indexes = {key: i for i, key in enumerate(strings)}
    output = bytearray()

    def u(value):
        encode_unsigned_varint(output, value)

    def s(value):
        encode_signed_varint(output, value)

    def write(value):
        if value is None or type(value) is bool:
            output.append(0 if value is None else 2 if value else 1)
        elif type(value) is int and 0 <= value < 2**32:
            output.append(3)
            u(value)
        elif type(value) is int and -(2**31) <= value < 0:
            output.append(4)
            s(value)
        elif type(value) in (int, float):
            if (type(value) is int and abs(value) >= 2**53) or not math.isfinite(value):
                raise ValueError("Invalid metadata number")
            for exponent in range(1, 8):
                integer = scaled_integer(value, exponent)
                if integer is not None:
                    output.extend((12, exponent))
                    s(integer)
                    return
            output.append(5)
            output.extend(struct.pack("<d", value))
        elif isinstance(value, str):
            output.append(6)
            u(indexes[value])
        elif isinstance(value, dict):
            output.append(8)
            u(len(value))
            for key, child in value.items():
                u(indexes[key])
                write(child)
        elif isinstance(value, (list, tuple)):
            if value and all(type(v) is int and 0 <= v < 2**32 for v in value):
                output.append(9)
                u(len(value))
                for child in value:
                    u(child)
                return
            if value and all(isinstance(v, str) for v in value):
                output.append(10)
                u(len(value))
                for child in value:
                    u(indexes[child])
                return
            if value and all(type(v) in (int, float) for v in value):
                for exponent in range(1, 8):
                    integers = [scaled_integer(v, exponent) for v in value]
                    if None not in integers:
                        output.append(11)
                        u(len(value))
                        output.append(exponent)
                        for integer in integers:
                            s(integer)
                        return
            output.append(7)
            u(len(value))
            for child in value:
                write(child)
        else:
            raise ValueError(f"Unsupported metadata type: {type(value).__name__}")

    u(len(strings))
    for string in strings:
        raw = string.encode("utf-8")
        u(len(raw))
        output.extend(raw)
    write(root)
    return bytes(output)


def decode_metadata(raw):
    """Read a bounded metadata block (also used by asset-only refresh)."""
    position = 0

    def take(size):
        nonlocal position
        if size > len(raw) - position:
            raise ValueError("Truncated binary metadata")
        result = raw[position : position + size]
        position += size
        return result

    def byte():
        return take(1)[0]

    def u():
        value = 0
        for shift in range(0, 35, 7):
            next_byte = byte()
            if shift == 28 and next_byte > 15:
                raise ValueError("Invalid metadata varint")
            value |= (next_byte & 127) << shift
            if next_byte < 128:
                return value
        raise ValueError("Invalid metadata varint")

    def s():
        value = u()
        return (value >> 1) ^ -(value & 1)

    def count():
        value = u()
        if value > len(raw) - position:
            raise ValueError("Invalid metadata count")
        return value

    strings = [take(u()).decode("utf-8") for _ in range(count())]
    if len(set(strings)) != len(strings):
        raise ValueError("Duplicate metadata string")

    def string():
        index = u()
        if index >= len(strings):
            raise ValueError("Invalid metadata string index")
        return strings[index]

    def scale():
        exponent = byte()
        if not 1 <= exponent <= 7:
            raise ValueError("Invalid metadata decimal scale")
        return 10**exponent

    def read(depth=0):
        if depth > 64:
            raise ValueError("Metadata nesting exceeds 64")
        tag = byte()
        if tag <= 2:
            return (None, False, True)[tag]
        if tag == 3:
            return u()
        if tag == 4:
            return s()
        if tag == 5:
            value = struct.unpack("<d", take(8))[0]
            if not math.isfinite(value):
                raise ValueError("Invalid metadata number")
            return value
        if tag == 6:
            return string()
        if tag == 7:
            return [read(depth + 1) for _ in range(count())]
        if tag == 8:
            result = {}
            for _ in range(count()):
                key = string()
                if key in result:
                    raise ValueError("Duplicate metadata key")
                result[key] = read(depth + 1)
            return result
        if tag == 9:
            return [u() for _ in range(count())]
        if tag == 10:
            return [string() for _ in range(count())]
        if tag == 11:
            size = count()
            divisor = scale()
            return [s() / divisor for _ in range(size)]
        if tag == 12:
            divisor = scale()
            return s() / divisor
        raise ValueError("Unknown metadata tag")

    root = read()
    if not isinstance(root, dict) or position != len(raw):
        raise ValueError("Invalid metadata root or trailing bytes")
    return root
