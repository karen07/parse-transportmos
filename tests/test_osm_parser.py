"""Real pyosmium parser/extraction integration; required in CI."""

import tempfile
import unittest
from pathlib import Path

from transport_map.common import osmium
from transport_map.osm_sources import build_transport_extract
from transport_map.pedestrian import build_pedestrian_graph
from transport_map.transport import build_transport_data
from transport_map.transport_index import build_index


@unittest.skipIf(osmium is None, "pyosmium required for actual OSM parser regression")
class OSMParserTests(unittest.TestCase):
    def test_extract_active_route_and_preserve_mapped_street(self):
        source = Path(__file__).resolve().parent / "fixtures/osm-quality.osm"
        with tempfile.TemporaryDirectory() as temp:
            extract = Path(temp) / "transport.osm.pbf"
            build_transport_extract(source, extract)
            data = build_transport_data(extract)
            ids = [
                feature["properties"]["relation_id"]
                for feature in data["features"]
                if feature["properties"]["feature_type"] == "route"
            ]
            self.assertEqual(ids, [20])
            index = build_index(data, 100)
            graph = build_pedestrian_graph(
                source, index["stops"], index["origin"], 1200
            )
            self.assertEqual(len(index["stops"]), 2)
            self.assertTrue(all(stop["walk_node"] >= 0 for stop in index["stops"]))
            self.assertEqual(len(graph["edges"]), 1)
