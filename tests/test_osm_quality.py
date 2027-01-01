"""OSM policy regressions: use actual collectors and inferred-link search."""

import random
import unittest
from types import SimpleNamespace

from transport_map.station_access import (
    add_station_access_links,
    attach_stops_to_walk_graph,
    station_platform_graph_nodes,
)
from transport_map.station_osm import StationEntranceCollector
from transport_map.transfers import build_walk_transfers, merge_interchange_hints
from transport_map.transport import (
    RelationHandler,
    TransportSelectionHandler,
    merge_rail_station_members,
    transport_mode,
)
from transport_map.walking import (
    InferredLinkObstacles,
    WalkWayCollector,
    obstacle_kind,
    segment_intersects,
)


class ObstacleTests(unittest.TestCase):
    def test_private_station_ways_use_normal_access_policy(self):
        collector = WalkWayCollector({1: (0, 0), 2: (20, 0)}, set())
        refs = [SimpleNamespace(ref=i) for i in (1, 2)]
        tags = {"highway": "footway", "access": "private"}
        collector.way(SimpleNamespace(id=149737448, tags=tags, nodes=refs))
        self.assertEqual(collector.edges, [])
        collector.way(
            SimpleNamespace(id=149737448, tags={**tags, "foot": "yes"}, nodes=refs)
        )
        self.assertEqual(len(collector.edges), 1)

    def test_long_diagonal_is_not_dropped(self):
        index = InferredLinkObstacles([((-10000, -10000), (10000, 10000), "rail")])
        self.assertEqual(index.crossing((-10, 10), (10, -10)), "rail")
        self.assertLess(len(index.grid), 1000)

    def test_spatial_index_against_brute_force(self):
        rng = random.Random(179)
        for _ in range(20):
            segments = [
                (
                    tuple(rng.randint(-500, 500) for _ in range(2)),
                    tuple(rng.randint(-500, 500) for _ in range(2)),
                    "rail",
                )
                for _ in range(40)
            ]
            index = InferredLinkObstacles(segments, cell_size=30)
            for _ in range(60):
                a, b = (
                    tuple(rng.randint(-600, 600) for _ in range(2)) for _ in range(2)
                )
                expected = any(segment_intersects(a, b, x, y) for x, y, _ in segments)
                self.assertEqual(bool(index.crossing(a, b)), expected)

    def test_mapped_connections_preserved_and_next_candidate_used(self):
        nodes = [[-3, -10], [-3, 10], [10, -10], [10, 10]]
        edges = [[0, 1, 20, 1], [2, 3, 20, 1]]
        stop = {"id": "n100", "x": 0, "y": 0, "modes": ["bus"]}
        graph, _ = attach_stops_to_walk_graph(
            nodes,
            edges,
            [stop],
            obstacles=[((-1, -20), (-1, 20), "barrier")],
        )
        self.assertEqual(graph["inferred_link_obstacle_rejections"], {"barrier": 1})
        self.assertIn([0, 1, 20, 1], graph["edges"])
        self.assertIn([10, 0], graph["nodes"])
        self.assertEqual(graph["nodes"][stop["walk_node"]], [0, 0])
        self.assertTrue(any(e[3] == 5 and e[2] == 10 for e in graph["edges"]))

    def test_blocked_link_reason(self):
        stop = {"id": "n100", "x": 0, "y": 0, "modes": ["bus"]}
        graph, _ = attach_stops_to_walk_graph(
            [[-3, -10], [-3, 10]],
            [[0, 1, 20, 1]],
            [stop],
            obstacles=[((-1, -20), (-1, 20), "water")],
        )
        self.assertEqual(stop["walk_node"], -1)
        self.assertEqual(
            graph["attachment_issues"]["n100"], "blocked_inferred_link:water"
        )

    def test_obstacles_and_grade_separation(self):
        self.assertEqual(obstacle_kind({"railway": "rail"}), "rail")
        self.assertEqual(obstacle_kind({"barrier": "wall"}), "barrier")
        self.assertEqual(obstacle_kind({"waterway": "river"}), "water")
        self.assertEqual(obstacle_kind({"natural": "water"}), "water")
        self.assertIsNone(obstacle_kind({"railway": "rail", "tunnel": "yes"}))
        self.assertIsNone(obstacle_kind({"waterway": "river", "layer": "-1"}))
        self.assertIsNone(obstacle_kind({"barrier": "gate"}))
        collector = WalkWayCollector({1: (0, 0), 2: (20, 0)}, set())
        collector.way(
            SimpleNamespace(
                id=1,
                tags={"barrier": "fence"},
                nodes=[SimpleNamespace(ref=i) for i in (1, 2)],
            )
        )
        self.assertEqual(
            collector.inferred_link_obstacles, [((0, 0), (20, 0), "barrier")]
        )
        self.assertEqual(collector.edges, [])


class LifecycleTests(unittest.TestCase):
    def test_inactive_child_cannot_inherit_active_parent(self):
        for key in ("disused", "construction", "abandoned", "proposed"):
            tags = {"type": "route", "route": "bus", key: "yes"}
            self.assertIsNone(transport_mode(tags, "bus"))
            relation = SimpleNamespace(id=5, tags=tags, members=[])
            writer = SimpleNamespace(
                add_relation=lambda _: self.fail("inactive selected")
            )
            selection = TransportSelectionHandler(writer, {5: "bus"})
            selection.relation(relation)
            handler = RelationHandler()
            handler.relation(relation)
            self.assertEqual(handler.routes, [])
        self.assertEqual(transport_mode({"disused": "no"}, "bus"), "bus")


class ProvenanceTests(unittest.TestCase):
    def test_real_path_wins_and_estimates_are_sparse(self):
        graph = {
            "nodes": [[0, 0], [20, 0], [100, 0]],
            "edges": [[0, 1, 20, 1]],
            "interchange_hints": [[0, 1, 5, 9], [0, 2, 250, 9], [0, 2, 220, 10]],
        }
        result = build_walk_transfers(graph, [{"walk_node": i} for i in range(3)], 500)
        indexes = result["estimated_arcs"]
        self.assertEqual(len(indexes), 1)
        self.assertEqual(result["to"][indexes[0]], 2)
        self.assertEqual(result["meters"][indexes[0]], 220)
        self.assertEqual(result["meters"][1], 20)
        self.assertEqual(merge_interchange_hints([0], [], [], [], 0), ([0], [], [], []))


class StationQualityTests(unittest.TestCase):
    def test_multiple_doors_preserve_mapped_path_and_no_street_shortcut(self):
        stop = {
            "id": "n1",
            "name": "Metro",
            "x": 0,
            "y": 0,
            "modes": ["metro"],
            "walk_node": 0,
        }
        # Door 10 already has a long mapped internal path. Door 20 has
        # only street access; 30 is exit-only and 40 is entry-only.
        graph = {
            "nodes": [[0, 0], [50, 0], [100, 0], [300, 0], [400, 0], [500, 0]],
            "edges": [[0, 1, 300, 11], [1, 2, 150, 11]],
        }
        collector = StationEntranceCollector([stop], (37.6, 55.75))
        collector.access["n1"] = {
            10: (100, 0, 11),
            20: (300, 0, 11),
            30: (400, 0, 12),
            40: (500, 0, 13),
            50: (600, 0, 11),
            60: (0, 0, 0),
        }
        doors = [
            {"entrance_id": ident, "walk_node": node}
            for ident, node in ((10, 2), (20, 3), (30, 4), (40, 5), (60, 0))
        ]
        add_station_access_links(
            graph, [stop], collector, doors, direct_access=([1] * 6, [1] * 6)
        )
        hub = stop["walk_node"]
        self.assertEqual(graph["terminal_nodes"], [hub])
        self.assertIn([hub, 0, 0, 11], graph["edges"])
        self.assertNotIn([hub, 2, 150, 11], graph["edges"])
        self.assertIn([hub, 3, 350, 11], graph["edges"])
        self.assertIn([hub, 4, 450, 12], graph["edges"])
        self.assertIn([hub, 5, 550, 13], graph["edges"])
        result = build_walk_transfers(
            graph, [{"walk_node": i} for i in range(len(graph["nodes"]))], 1200
        )
        rows = [
            dict(zip(result["to"][a:b], result["meters"][a:b]))
            for a, b in zip(result["offsets"], result["offsets"][1:])
        ]
        self.assertEqual(rows[hub][2], 450)
        self.assertEqual(rows[2][hub], 450)
        self.assertEqual(rows[hub][3], 350)
        self.assertEqual(rows[hub][4], 450)
        self.assertNotIn(5, rows[hub])
        self.assertNotIn(hub, rows[4])
        self.assertNotIn(3, rows[2])
        self.assertNotIn(4, rows[5])
        audit = graph["station_entrance_audit"]
        self.assertEqual(audit["counts"]["stops_with_multiple_exits"], 1)
        records = {row["id"]: row for row in audit["stations"][0]["entrances"]}
        self.assertEqual(records[10]["exit"], "mapped")
        self.assertEqual(records[30]["entry"], "not_allowed")
        self.assertEqual(records[50]["exit"], "unattached")
        self.assertEqual(records[60]["exit"], "not_allowed")

    def test_platform_and_door_candidates_are_independent(self):
        stop = {"id": "n1", "x": 0, "y": 0, "walk_node": -1, "modes": ["metro"]}
        graph = {"nodes": [[0, 0], [100, 0], [300, 0]], "edges": [[0, 1, 150, 11]]}
        collector = StationEntranceCollector([stop], (37.6, 55.75))
        collector.access["n1"] = {10: (100, 0, 11), 20: (300, 0, 11)}
        collector.platform_access["n1"] = {"n99": "platform"}
        add_station_access_links(
            graph,
            [stop],
            collector,
            [{"entrance_id": 10, "walk_node": 1}, {"entrance_id": 20, "walk_node": 2}],
            osm_node_index={99: 0},
            exterior_parents=[0, 0, 2],
            exterior_roots={0, 2},
            direct_access=([1, 1, 1], [1, 1, 1]),
        )
        self.assertIn([3, 0, 100, 11], graph["edges"])
        self.assertIn([3, 2, 350, 11], graph["edges"])
        rows = graph["station_entrance_audit"]["stations"][0]["entrances"]
        self.assertEqual([row["exit"] for row in rows], ["mapped", "estimated"])

    def test_mapped_one_way_door_does_not_get_reverse_estimate(self):
        stop = {"id": "n1", "x": 0, "y": 0, "walk_node": 0, "modes": ["metro"]}
        graph = {"nodes": [[0, 0], [100, 0]], "edges": [[0, 1, 180, 12]]}
        collector = StationEntranceCollector([stop], (37.6, 55.75))
        collector.access["n1"] = {10: (100, 0, 11)}
        add_station_access_links(
            graph,
            [stop],
            collector,
            [{"entrance_id": 10, "walk_node": 1}],
            direct_access=([1, 1], [1, 1]),
        )
        self.assertEqual(stop["walk_node"], 0)
        self.assertNotIn("terminal_nodes", graph)
        self.assertEqual(graph["edges"], [[0, 1, 180, 12]])
        row = graph["station_entrance_audit"]["stations"][0]["entrances"][0]
        self.assertEqual(row["entry"], "internal_direction_blocked")
        self.assertEqual(row["exit"], "mapped")

    def test_all_estimated_entrances_and_no_distance_cap(self):
        stop = {"id": "n1", "x": 0, "y": 0, "walk_node": -1, "modes": ["metro"]}
        bus = {"id": "n2", "x": 0, "y": 0, "walk_node": 0, "modes": ["bus"]}
        graph = {"nodes": [[100, 0], [800, 0], [400, 0]], "edges": []}
        collector = StationEntranceCollector([stop, bus], (37.6, 55.75))
        collector.access["n1"] = {10: (100, 0, 11), 20: (800, 0, 11), 30: (400, 0, 11)}
        doors = [
            {"entrance_id": ident, "walk_node": i}
            for i, ident in enumerate((10, 20, 30))
        ]
        add_station_access_links(
            graph, [stop, bus], collector, doors, direct_access=([1, 0, 0], [1, 1, 0])
        )
        self.assertEqual(graph["edges"], [[3, 0, 150, 11], [3, 1, 850, 12]])
        self.assertNotIn("station_access_kind", bus)
        row = graph["station_entrance_audit"]["stations"][0]["entrances"][2]
        self.assertEqual(row["exit"], "street_unreachable")

    def test_outdoor_streets_do_not_count_as_internal_connection(self):
        stop = {"id": "n1", "x": 0, "y": 0, "walk_node": 0, "modes": ["metro"]}
        graph = {
            "nodes": [[0, 0], [100, 0], [200, 0]],
            "edges": [[0, 1, 100, 1], [1, 2, 100, 1]],
        }
        collector = StationEntranceCollector([stop], (37.6, 55.75))
        collector.access["n1"] = {10: (200, 0, 11)}
        add_station_access_links(
            graph,
            [stop],
            collector,
            [{"entrance_id": 10, "walk_node": 2}],
            station_edges=[],
            street_anchors=[1, 1, 1],
        )
        self.assertIn([3, 2, 250, 11], graph["edges"])
        self.assertIn([3, 0, 0, 11], graph["edges"])

    def test_same_platform_has_distinct_entry_and_exit_anchors(self):
        result = station_platform_graph_nodes(
            "w5",
            {"x": 0, "y": 0},
            [(0, 0), (10, 0), (20, 0)],
            {},
            {5: [0, 1, 2]},
            [0, 0, 0],
            {0},
            direct_access=([0, 1, 0], [0, 0, 1]),
        )
        self.assertEqual(result, [(1, 13), (2, 12)])

    def test_exact_stop_area_beats_other_same_named_area(self):
        stop = {"id": "n1", "name": "Central", "x": 0, "y": 0, "modes": ["metro"]}
        collector = StationEntranceCollector([stop], (37.6, 55.75))
        collector.entrances = {10: (0, 0, 11), 20: (5, 0, 11)}
        collector.areas = [
            (1, "Central", [("n1", "stop"), ("n10", "entrance")]),
            (2, "Central", [("n20", "entrance")]),
        ]
        collector.resolve([stop])
        self.assertEqual(set(collector.access["n1"]), {10})

    def test_conflicting_ptv2_roles_grant_no_boarding_or_alighting(self):
        route = {
            "rail_members": [("n1", "stop_entry_only"), ("w1", "platform_exit_only")]
        }
        point = {"lon": 37.6, "lat": 55.75, "name": "Central"}
        objects = SimpleNamespace(objects={"n1": point, "w1": point})
        self.assertEqual(merge_rail_station_members(route, objects), 1)
        self.assertEqual(route["stop_members"], ["w1"])
        self.assertEqual(route["stop_roles"], ["platform_no_access"])

    def test_surface_stop_does_not_snap_to_rail_platform(self):
        stop = {"id": "n100", "x": 0, "y": 0, "modes": ["bus"]}
        graph, _ = attach_stops_to_walk_graph(
            [[-3, -10], [-3, 10]],
            [[0, 1, 20, 11]],
            [stop],
        )
        self.assertEqual(stop["walk_node"], -1)
        self.assertEqual(len(graph["edges"]), 1)


class GradeAndLongLinkTests(unittest.TestCase):
    def test_surface_snap_rejects_elevated_way_but_keeps_mapped_topology(self):
        collector = WalkWayCollector(
            {1: (0, 0), 2: (0, 20), 3: (10, 0), 4: (10, 20)}, set()
        )
        for ident, refs, tags in (
            (1, (1, 2), {"highway": "footway", "level": "1"}),
            (2, (3, 4), {"highway": "footway"}),
        ):
            collector.way(
                SimpleNamespace(
                    id=ident, tags=tags, nodes=[SimpleNamespace(ref=i) for i in refs]
                )
            )
        self.assertEqual(len(collector.edges), 2)
        self.assertEqual(collector.exterior_edges, {1})
        stop = {"id": "n100", "x": 0, "y": 10, "modes": ["bus"]}
        graph, _ = attach_stops_to_walk_graph(
            collector.graph_nodes,
            collector.edges,
            [stop],
            surface_edges=collector.exterior_edges,
        )
        self.assertIn([0, 1, 20, 1], graph["edges"])
        self.assertTrue(any(e[3] == 5 and e[2] == 10 for e in graph["edges"]))

    def test_non_surface_stop_needs_mapped_attachment(self):
        for mapped in (False, True):
            stop = {"id": "n100", "x": 0, "y": 0, "modes": ["bus"]}
            graph, _ = attach_stops_to_walk_graph(
                [[0, 0], [0, 20]],
                [[0, 1, 20, 1]],
                [stop],
                non_surface_stop_ids={"n100"},
                osm_node_index={100: 0} if mapped else {},
            )
            self.assertEqual(stop["walk_node"], 0 if mapped else -1)
            if not mapped:
                self.assertEqual(
                    graph["attachment_issues"]["n100"],
                    "non_surface_stop_without_mapped_access",
                )

    def test_platform_level_policy_and_obstacles(self):
        from transport_map.walking import (
            link_platform_surfaces,
            platform_level_compatible,
        )

        platform = {
            "id": 1,
            "ring": [0, 1, 2, 3],
            "level": "1",
            "layer": None,
            "railway": "platform",
        }
        self.assertFalse(platform_level_compatible(platform, (None, None, "footway")))
        self.assertFalse(platform_level_compatible(platform, ("0", None, "footway")))
        self.assertTrue(platform_level_compatible(platform, ("1", None, "footway")))
        platform["level"] = "0"
        nodes = [[0, 0], [20, 0], [20, 20], [0, 20], [10, 10]]
        edges = [[0, 1, 20, 11]]
        audit = link_platform_surfaces(
            nodes,
            edges,
            [platform],
            {4: (None, None, "footway")},
            obstacles=[((8, -1), (8, 21), "barrier")],
        )
        self.assertGreater(audit["blocked_platform_links"], 0)
        self.assertEqual(edges[0], [0, 1, 20, 11])
        self.assertTrue(all(e[1] in (1, 2) for e in edges[1:]))

    def test_long_walk_diagonal_is_indexed(self):
        from transport_map.walking import build_walk_segment_grid, nearest_walk_segment

        nodes = [(-10000, -10000), (10000, 10000)]
        edges = [[0, 1, 28284.3, 1]]
        grid = build_walk_segment_grid(nodes, edges)
        self.assertLess(len(grid), 1000)
        self.assertEqual(
            nearest_walk_segment(0, 0, nodes, edges, grid, 15), (0, 0.5, 0.0)
        )

    def test_covered_ground_walkway_is_eligible_for_surface_stop(self):
        from transport_map.walking import is_exterior_walkway, is_surface_walkway

        tags = {"highway": "footway", "covered": "yes"}
        self.assertTrue(is_surface_walkway(tags))
        self.assertFalse(is_exterior_walkway(tags))

    def test_directed_platform_has_no_inferred_bidirectional_shortcuts(self):
        from transport_map.walking import link_platform_surfaces

        platform = {
            "id": 1,
            "ring": [0, 1, 2, 3],
            "level": "0",
            "layer": None,
            "railway": "platform",
            "direction": 12,
        }
        nodes = [[0, 0], [20, 0], [20, 20], [0, 20], [10, 10]]
        edges = [[0, 1, 20, 12]]
        audit = link_platform_surfaces(
            nodes, edges, [platform], {4: (None, None, "footway")}
        )
        self.assertEqual(audit["directed_platform_no_inferred_links"], 1)
        self.assertEqual(edges, [[0, 1, 20, 12]])

    def test_coincident_platform_stub_is_not_reported_as_connected_without_edge(self):
        from transport_map.walking import link_platform_surfaces

        platform = {
            "id": 1,
            "ring": [0, 1, 2, 3],
            "level": "0",
            "layer": None,
            "railway": "platform",
        }
        nodes = [[0, 0], [200, 0], [200, 200], [0, 200], [0.05, 0.05]]
        edges = [[0, 1, 200, 11]]
        audit = link_platform_surfaces(
            nodes, edges, [platform], {4: (None, None, "footway")}
        )
        self.assertFalse(audit.get("connected_stubs"))
        self.assertEqual(len(edges), 1)
