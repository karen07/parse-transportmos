"""Regression coverage for audit comparison semantics."""

import importlib.util
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "audit_compare", Path(__file__).with_name("audit-compare.py")
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class AuditTests(unittest.TestCase):
    def test_diff_by_stable_id(self):
        def report(items):
            return {
                "stops": 3,
                "routes": 1,
                "mode_directions": {"bus": 1},
                "geometry_distance_rejection_counts": {},
                "pedestrian": {
                    "nodes": 4,
                    "edges": 3,
                    "connected_stops": 2,
                    "transfer_arcs": 2,
                },
                "rail_directed_access": {
                    "counts": {},
                    "issues": [
                        {"id": key, "name": key, "status": status}
                        for key, status in items
                    ],
                },
            }

        before = report([("n1", "unattached"), ("n2", "exit_only")])
        after = report([("n2", "unattached"), ("n3", "entry_only")])
        diff = MODULE.compare(before, after)
        self.assertEqual([x["id"] for x in diff["no_longer_reported"]], ["n1"])
        self.assertEqual([x["id"] for x in diff["new_issues"]], ["n3"])
        self.assertEqual(diff["changed_status"][0]["id"], "n2")
        self.assertEqual(diff["unchanged_issue_count"], 0)

        after["rail_directed_access"]["stations"] = [
            {"id": "n1", "status": "both_directions"}
        ]
        diff = MODULE.compare(before, after)
        self.assertEqual([x["id"] for x in diff["restored_access"]], ["n1"])
        after["rail_directed_access"]["stations"] = []
        removed = MODULE.compare(before, after)["removed_objects"]
        self.assertEqual([x["id"] for x in removed], ["n1"])
