"""Cache identity and station evidence regressions."""

import copy
import gzip
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from transport_map.common import (
    MERGED_SOURCE_NAME,
    PEDESTRIAN_CACHE_NAME,
    TRANSFERS_CACHE_NAME,
    TRANSPORT_CACHE_NAME,
)
from transport_map.osm_sources import build_cache, merge_regional_sources
from transport_map.pedestrian import load_or_build_pedestrian
from transport_map.station_access import (
    add_station_facility_fallback,
    match_station_facility_anchors,
)
from transport_map.station_osm import StationEntranceCollector
from transport_map.transfers import load_or_build_walk_transfers


class CacheTests(unittest.TestCase):
    def test_transfer_inputs_and_corruption(self):
        graph = {"nodes": [[0, 0], [100, 0]], "edges": [[0, 1, 100, 1]]}
        stops = [{"id": "n1", "walk_node": 0}, {"id": "n2", "walk_node": 1}]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)

            def load():
                return load_or_build_walk_transfers(root, graph, stops, 500)

            first = load()
            with patch(
                "transport_map.transfers.build_walk_transfers",
                side_effect=AssertionError("unexpected rebuild"),
            ):
                self.assertEqual(load(), first)
            graph["edges"][0][2] = 200
            self.assertIn(200, load()["meters"])
            graph["edges"][0][3] = 2
            directed = load()
            self.assertEqual(directed["offsets"], [0, 2, 3])
            graph["interchange_hints"] = [[1, 0, 220, 99]]
            hinted = load()
            self.assertEqual(hinted["estimated_arcs"], [2])
            path = root / TRANSFERS_CACHE_NAME
            with gzip.open(path, "rt", encoding="ascii") as stream:
                bad = json.load(stream)
            bad["payload"]["meters"][0] = 999
            with gzip.open(path, "wt", encoding="ascii") as stream:
                json.dump(bad, stream)
            self.assertEqual(load(), hinted)
            path.write_bytes(b"invalid gzip")
            self.assertEqual(load(), hinted)
            graph["terminal_nodes"] = [0]
            with patch(
                "transport_map.transfers.build_walk_transfers", return_value=hinted
            ) as rebuild:
                load()
                rebuild.assert_called_once()

    def test_pedestrian_names_origin_and_same_stamp(self):
        index = {
            "origin": [37, 55],
            "stops": [
                {"id": "n1", "lat": 55, "lon": 37, "name": "A", "modes": ["train"]}
            ],
        }
        graph = {"nodes": [[0, 0], [1, 0]], "edges": [[0, 1, 1, 1]]}

        def fake(_source, stops, *_args, **_kwargs):
            stops[0]["walk_node"] = 0
            return graph

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "raw.pbf"
            source.write_bytes(b"abc")
            stamp = source.stat()

            def load():
                return load_or_build_pedestrian(
                    root, source, copy.deepcopy(index), 1200
                )

            with patch(
                "transport_map.pedestrian.build_pedestrian_graph", side_effect=fake
            ) as b:
                self.assertEqual(load(), graph)
                self.assertEqual(load(), graph)
                self.assertEqual(b.call_count, 1)
                index["stops"][0]["name"] = "B"
                load()
                index["origin"][0] = 38
                load()
                source.write_bytes(b"xyz")
                os.utime(source, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
                load()
                (root / PEDESTRIAN_CACHE_NAME).write_bytes(b"invalid")
                load()
                self.assertEqual(b.call_count, 5)

    def test_pbf_outputs_are_checked(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "raw.pbf"
            source.write_bytes(b"input")

            def merge(_sources, dest):
                dest.write_bytes(b"merged")
                return 1

            with patch(
                "transport_map.osm_sources.merge_osm_pbf_files", side_effect=merge
            ) as m:
                merge_regional_sources(root, [source])
                merge_regional_sources(root, [source])
                self.assertEqual(m.call_count, 1)
                (root / MERGED_SOURCE_NAME).write_bytes(b"broken")
                merge_regional_sources(root, [source])
                self.assertEqual(m.call_count, 2)

            def extract(_source, dest):
                dest.write_bytes(b"extract")

            with patch(
                "transport_map.osm_sources.prepare_raw_source",
                return_value=(source, False),
            ):
                with patch(
                    "transport_map.osm_sources.build_transport_extract",
                    side_effect=extract,
                ) as e:
                    build_cache(root)
                    build_cache(root)
                    self.assertEqual(e.call_count, 1)
                    (root / TRANSPORT_CACHE_NAME).write_bytes(b"broken!")
                    build_cache(root)
                    self.assertEqual(e.call_count, 2)


class StationEvidenceTests(unittest.TestCase):
    def test_facility_provenance_and_ambiguity(self):
        for explicit in (False, True):
            stop = {"id": "n1", "name": "A", "x": 0, "y": 0, "modes": ["train"]}
            collector = StationEntranceCollector([stop], [37, 55])
            collector.facility_nodes[2] = {
                "name": "A",
                "x": 10,
                "y": 0,
                "layer": None,
                "level": None,
            }
            if explicit:
                collector.explicit_facility_access["n1"].add(2)
            match_station_facility_anchors(collector, [stop])
            graph = {"nodes": [[10, 0]], "edges": []}
            add_station_facility_fallback(
                graph, [stop], collector, [{"facility_id": 2, "walk_node": 0}]
            )
            suffix = "explicit_area" if explicit else "name_distance"
            self.assertEqual(
                stop["station_access_kind"], "station_facility_estimated_" + suffix
            )
            self.assertEqual(graph["terminal_nodes"], [1])
        collector.facility_access.clear()
        collector.facility_nodes[3] = dict(collector.facility_nodes[2], x=100)
        collector.explicit_facility_access["n1"].update((2, 3))
        result = match_station_facility_anchors(collector, [stop])
        self.assertEqual(result["ambiguous_explicit_facility"], 1)
        self.assertFalse(collector.facility_access["n1"])

    def test_contradictory_entrance_tag_and_role(self):
        stop = {"id": "n1", "name": "A", "x": 0, "y": 0, "modes": ["metro"]}
        for roles in (("exit_only", ""), ("", "exit_only")):
            collector = StationEntranceCollector([stop], [37, 55])
            collector.entrances[10] = (0, 0, 13)
            collector.areas = [(1, "A", [("n1", "stop"), *(("n10", r) for r in roles)])]
            collector.resolve([stop])
            self.assertEqual(collector.access["n1"][10][2], 0)
