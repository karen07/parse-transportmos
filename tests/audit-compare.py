#!/usr/bin/env python3
"""Compare two full-build reports by stable OSM IDs, not graph indexes."""

import argparse
import json
from pathlib import Path


def compare(before, after):
    def issues(report):
        return {item["id"]: item for item in report["rail_directed_access"]["issues"]}

    old, new = issues(before), issues(after)
    fields = ["stops", "routes"]
    result = {"counts": {k: [before[k], after[k]] for k in fields}}
    for section, keys in (
        ("pedestrian", ["nodes", "edges", "connected_stops", "transfer_arcs"]),
        ("rail_directed_access", ["counts"]),
    ):
        for key in keys:
            result["counts"][section + "." + key] = [
                before[section][key],
                after[section][key],
            ]
    for section in ("mode_directions", "geometry_distance_rejection_counts"):
        a, b = before[section], after[section]
        result["counts"][section] = {
            k: [a.get(k, 0), b.get(k, 0)] for k in sorted(a.keys() | b.keys())
        }
    result["no_longer_reported"] = [old[k] for k in sorted(old.keys() - new.keys())]
    stations = {
        item["id"]: item for item in after["rail_directed_access"].get("stations", [])
    }
    if "stations" in after["rail_directed_access"]:
        disappeared = old.keys() - new.keys()
        result["restored_access"] = [
            stations[k]
            for k in sorted(disappeared & stations.keys())
            if stations[k]["status"] == "both_directions"
        ]
        result["removed_objects"] = [
            old[k] for k in sorted(disappeared - stations.keys())
        ]
    for section in ("inferred_link_obstacle_rejections", "estimated_transfer_arcs"):
        if section in before or section in after:
            result["counts"][section] = [before.get(section), after.get(section)]
    result["new_issues"] = [new[k] for k in sorted(new.keys() - old.keys())]
    result["changed_status"] = [
        {
            "id": k,
            "name": new[k]["name"],
            "before": old[k]["status"],
            "after": new[k]["status"],
        }
        for k in sorted(old.keys() & new.keys())
        if old[k]["status"] != new[k]["status"]
    ]
    result["unchanged_issue_count"] = sum(
        old[k]["status"] == new[k]["status"] for k in old.keys() & new.keys()
    )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--fail-on-new", action="store_true")
    args = parser.parse_args()
    result = compare(
        json.loads(args.before.read_text()), json.loads(args.after.read_text())
    )
    print(json.dumps(result, ensure_ascii=True, indent=2))
    # A disappeared issue can mean deletion, not repair. A changed status needs review.
    return int(
        args.fail_on_new and bool(result["new_issues"] or result["changed_status"])
    )


if __name__ == "__main__":
    raise SystemExit(main())
