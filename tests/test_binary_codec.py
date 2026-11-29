"""Metadata round trips and malformed payload rejection."""

import math
import random
import unittest

from transport_map.binary_codec import decode_metadata, encode_metadata


class BinaryCodecTests(unittest.TestCase):
    def test_round_trip(self):
        value = {
            "stops": [{"name": "\u041c\u0435\u0442\u0440\u043e", "x": -1825.5}],
            "flags": [None, True, False],
            "ints": [0, 127, 128, 2**32 - 1],
            "strings": ["x", "x", "", "\ufeffa"],
            "decimals": [0.1, -1825.5, 55.1234567],
            "wide": [2**53 - 1, -(2**53 - 1), math.pi, -0.0],
            "misc": [{}, [], 1, -1, 0.123456789012345, "__proto__"],
        }
        encoded = encode_metadata(value)
        self.assertEqual(decode_metadata(encoded), value)
        self.assertEqual(math.copysign(1, decode_metadata(encoded)["wide"][-1]), -1)
        self.assertEqual(encode_metadata(value), encoded)
        for i in range(len(encoded)):
            with self.assertRaises((ValueError, UnicodeError)):
                decode_metadata(encoded[:i])
        with self.assertRaises(ValueError):
            decode_metadata(encoded + b"\0")

    def test_random_exact_numeric_round_trip(self):
        rng = random.Random(421)
        values = [
            rng.randint(-(2**31), 2**31 - 1) / 10 ** rng.randint(0, 7)
            for _ in range(1000)
        ]
        values.extend(rng.uniform(-1e12, 1e12) for _ in range(1000))
        self.assertEqual(decode_metadata(encode_metadata({"v": values}))["v"], values)

    def test_invalid(self):
        for value in (float("nan"), float("inf"), 2**53, 10**1000, object()):
            with self.assertRaises(ValueError):
                encode_metadata({"v": value})
        for raw in (b"\0\xff", b"\x01\x01\xff", b"\0\x08\0\0", b"\x80"):
            with self.assertRaises((ValueError, UnicodeError)):
                decode_metadata(raw)
