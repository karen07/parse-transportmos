"""Compare production JS rounds with exhaustive enumeration on bounded graphs."""

import json
import random
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def exhaustive(case):
    """Enumerate whole rides, not onboard labels; no pruning or shared engine code."""
    sources = [
        (int(s), m / 80, None)
        for s, m in case["initial"].items()
        if 0 <= m <= case["radius"]
    ]
    rounds = []
    for _ in range(3):
        reached = {}
        next_sources = []
        for board, time, last in sources:
            for key, route in enumerate(case["routes"]):
                if key == last or key in case["disabled"]:
                    continue
                for pos, stop in enumerate(route["stops"][:-1]):
                    if stop != board or route["roles"][pos] == "exit":
                        continue
                    elapsed = time + route["wait"]
                    for j in range(pos + 1, len(route["stops"])):
                        duration = route["times"][j - 1]
                        if duration is None:
                            break
                        elapsed += duration
                        if elapsed > case["limit"]:
                            break
                        if route["roles"][j] == "entry":
                            continue
                        target = route["stops"][j]
                        reached[target] = min(
                            reached.get(target, float("inf")), elapsed
                        )
                        for a, b, meters in case["transfers"]:
                            if a == target and meters <= case["radius"]:
                                next_sources.append((b, elapsed + meters / 80, key))
        rounds.append({str(k): v for k, v in reached.items()})
        sources = next_sources
    return rounds


def cases(seed=178, count=500):
    rng = random.Random(seed)
    for _ in range(count):
        n = 8
        # Three sequential route groups, optionally overlapping at endpoints.
        # At most one useful incoming path per group; avoid intentional label-cap loss.
        routes = []
        for seq in ([0, 1, 2, 3], [3, 4, 5], [5, 6, 7]):
            routes.append(
                {
                    "stops": seq,
                    "wait": rng.randint(1, 4),
                    "roles": [rng.choice(["", "", "", "entry", "exit"]) for _ in seq],
                    "times": [rng.choice([1, 2, 3, 6, None]) for _ in seq[:-1]],
                }
            )
        transfers = [[s, s, 0] for s in range(n)]
        transfers += [[2, 3, rng.choice([80, 160, 320])], [4, 5, 80]]
        yield {
            "n": n,
            "routes": routes,
            "transfers": transfers,
            "initial": {"0": rng.choice([0, 80, 160, 320])},
            "radius": rng.choice([80, 160, 320]),
            "limit": rng.randint(5, 40),
            "disabled": [rng.randrange(3)] if rng.randrange(6) == 0 else [],
        }


def mixed_cases(seed=812, count=500):
    rng = random.Random(seed)
    for _ in range(count):
        n = 6
        routes = []
        for _ in range(3):
            seq = rng.sample(range(n), rng.randint(2, 4))
            routes.append(
                {
                    "stops": seq,
                    "wait": rng.randint(1, 4),
                    "roles": [rng.choice(["", "", "entry", "exit"]) for _ in seq],
                    "times": [rng.randint(1, 5) for _ in seq[:-1]],
                }
            )
        initial = {str(rng.randrange(n)): 0, str(rng.randrange(n)): 80}
        transfers = [[s, s, 0] for s in range(n)]
        transfers += [[rng.randrange(n), rng.randrange(n), 80] for _ in range(3)]
        yield {
            "n": n,
            "routes": routes,
            "initial": initial,
            "radius": 160,
            "limit": 30,
            "disabled": [],
            "transfers": transfers,
        }


class DifferentialTests(unittest.TestCase):
    def test_production_raptor_against_exhaustive(self):
        inputs = list(cases()) + list(mixed_cases())
        # Ensure a nontrivial positive case reaches the third boarding round.
        inputs.append(
            {
                "n": 4,
                "initial": {"0": 0},
                "radius": 80,
                "limit": 20,
                "disabled": [],
                "transfers": [[i, i, 0] for i in range(4)],
                "routes": [
                    {"stops": [i, i + 1], "wait": 1, "times": [2], "roles": ["", ""]}
                    for i in range(3)
                ],
            }
        )
        output = subprocess.run(
            [
                "node",
                "--experimental-default-type=module",
                str(ROOT / "raptor-driver.mjs"),
            ],
            input=json.dumps(inputs),
            text=True,
            capture_output=True,
            check=True,
        )
        results = json.loads(output.stdout)
        self.assertEqual(len(results), len(inputs))
        for i, (case, actual) in enumerate(zip(inputs, results)):
            with self.subTest(case=i):
                self.assertEqual(exhaustive(case), actual)
        self.assertEqual(results[-1][-1], {"3": 9})
