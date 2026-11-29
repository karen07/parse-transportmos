"""Conservative OSM service interval policy and grouped routes."""

import copy
import json
import unittest
from pathlib import Path

from transport_map.transport_index import build_index, parse_interval_minutes


class IntervalTests(unittest.TestCase):
    def test_parse(self):
        for value, expected in (("12", 12), ("00:12", 12), ("01:30", 90), ("180", 180)):
            with self.subTest(value=value):
                self.assertEqual(parse_interval_minutes(value), expected)
        for value in (None, 12, "0", "181", "00:60", "5-10", "5;10", "10 @ (Mo-Fr)"):
            with self.subTest(value=value):
                self.assertIsNone(parse_interval_minutes(value))

    def test_route_group(self):
        fixture = Path(__file__).parent / "fixtures" / "routes.json"
        data = json.loads(fixture.read_text())
        route = next(
            f for f in data["features"] if f["properties"]["feature_type"] == "route"
        )
        route["properties"]["interval"] = "12"
        key = route["properties"]["route_key"]
        self.assertEqual(build_index(data, 100)["routes"][key]["interval_minutes"], 12)
        other = copy.deepcopy(route)
        other["properties"]["relation_id"] = 99999
        data["features"].append(other)
        other["properties"]["interval"] = "00:12"
        self.assertEqual(build_index(data, 100)["routes"][key]["interval_minutes"], 12)
        for value in (None, "20", "5-10"):
            other["properties"]["interval"] = value
            self.assertNotIn("interval_minutes", build_index(data, 100)["routes"][key])
