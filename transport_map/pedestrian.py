"""Pedestrian for the Moscow transport map."""

import time
from array import array
from collections import Counter, defaultdict
from pathlib import Path

from .common import (
    PEDESTRIAN_CACHE_NAME,
    cache_implementation,
    osmium,
    read_graph_cache,
    stop_fingerprint,
    write_graph_cache,
)
from .publication import sha256_file
from .station_access import (
    add_station_access_links,
    add_station_facility_fallback,
    attach_stops_to_walk_graph,
    match_station_facility_anchors,
    station_interchange_hints,
)
from .station_osm import StationEntranceCollector
from .walking import (
    WalkNodeCollector,
    WalkWayCollector,
    choose_boarding_platforms,
    exterior_component_edges,
    inferred_platform_point_stops,
    is_surface_level,
    link_platform_surfaces,
    match_linear_and_point_platforms,
    match_nearby_platform_polygons,
)


def build_pedestrian_graph(source_path, stops, origin, limit_m):
    if osmium is None:
        raise RuntimeError("Install osmium for walking graph: pip install osmium")
    if not stops:
        raise ValueError("Walking graph needs transport stops")
    # The graph is the union of 15-minute catchments around all stops.
    # Any true path to a stop within 1200 m stays within that stop's circle.
    # A small margin permits snapping and short OSM edges at the boundary.
    started = time.monotonic()
    print("Pedestrian graph: reading OSM nodes near transit stops...")
    points = WalkNodeCollector(stops, origin, limit_m)
    points.apply_file(str(source_path))
    print(f"pedestrian candidate nodes: {len(points.nodes)}")
    # Node and stop_area discovery piggybacks on WalkNodeCollector's PBF pass.
    entrances = points.entrances
    print("Pedestrian graph: reading walkable highways...")
    ways = WalkWayCollector(
        points.nodes,
        points.blocked,
        station_way_ids={
            int(stop["id"][1:]) for stop in stops if stop["id"].startswith("w")
        },
        node_levels=points.node_levels,
    )
    ways.apply_file(str(source_path))
    entrances.resolve(
        stops,
        ways.station_way_names,
        ways.station_way_centers,
        ways.platform_way_ids,
        facility_way_nodes=ways.station_facility_way_nodes,
    )
    platform_link_audit = link_platform_surfaces(
        ways.graph_nodes,
        ways.edges,
        ways.platform_polygons,
        ways.walk_stubs,
        ways.station_way_nodes,
        obstacles=ways.inferred_link_obstacles,
    )
    entrances._way_platform_names = ways.station_way_names
    platform_match_audit = match_nearby_platform_polygons(
        entrances, stops, ways.platform_polygons, ways.graph_nodes
    )
    # Platforms can be mapped as nodes, open ways, or closed OSM areas.
    point_match_audit = match_linear_and_point_platforms(
        entrances,
        stops,
        {
            id: items
            for id, items in ways.station_way_nodes.items()
            if id in ways.platform_way_ids
        },
        ways.graph_nodes,
    )
    entrances.platform_objects.update("w" + str(i) for i in ways.platform_way_ids)
    boarding_select_audit = choose_boarding_platforms(
        entrances, stops, ways.station_way_nodes, ways.graph_nodes
    )
    facility_match_audit = match_station_facility_anchors(entrances, stops)
    non_surface_stop_ids = {
        stop["id"]
        for stop in stops
        if stop["id"].startswith("n")
        and not is_surface_level(
            *points.node_levels.get(int(stop["id"][1:]), (None, None))
        )
    } | ways.non_surface_station_way_ids
    del points
    print(f"pedestrian walkable ways: {ways.ways_count}")
    print(f"pedestrian walking segments: {len(ways.edges)}")
    (
        exterior_parents,
        exterior_roots,
        trusted_roots,
        exterior_edges,
        preferred_exterior,
    ) = exterior_component_edges(
        len(ways.graph_nodes),
        ways.edges,
        ways.exterior_edges,
        ways.preferred_exterior_edges,
    )
    # Preserve actual mapped outdoor endpoints, not arbitrary weak roots.
    street_anchors = bytearray(len(ways.graph_nodes))
    for edge_index in ways.exterior_edges:
        a, b, _, _ = ways.edges[edge_index]
        street_anchors[a] = street_anchors[b] = 1
    platform_stops = inferred_platform_point_stops(
        entrances, ways, exterior_parents, trusted_roots
    )
    used_entrances = {
        entrance_id for area in entrances.access.values() for entrance_id in area
    }
    entrance_stops = [
        {
            "id": "n" + str(entrance_id),
            "entrance_id": entrance_id,
            "x": entry[0],
            "y": entry[1],
            "snap_limit": 35.0,
            "surface_snap": entrances.entrance_surface.get(entrance_id, True),
            "modes": [],
        }
        for entrance_id, entry in entrances.entrances.items()
        if entrance_id in used_entrances
    ]
    # Facility points are station identity markers, not stop_area doors.
    # They require a nearby mapped public outdoor footway; otherwise they
    # remain unattached and cannot invent access across railway tracks.
    used_facilities = {
        facility_id
        for matches in entrances.facility_access.values()
        for facility_id in matches
    }
    facility_stops = [
        {
            "id": "n" + str(facility_id),
            "entrance_id": facility_id,
            "facility_id": facility_id,
            "x": facility["x"],
            "y": facility["y"],
            "snap_limit": 45.0,
            "facility_only_footways": True,
            "modes": [],
        }
        for facility_id, facility in entrances.facility_nodes.items()
        if facility_id in used_facilities
    ]
    all_stops = stops + entrance_stops + facility_stops + platform_stops
    graph, missed = attach_stops_to_walk_graph(
        ways.graph_nodes,
        ways.edges,
        all_stops,
        osm_node_index=ways.graph_index,
        osm_way_index=ways.station_way_nodes,
        street_edges=exterior_edges,
        street_nodes=ways.street_nodes,
        station_access_ids=set(entrances.access),
        exterior_parents=exterior_parents,
        exterior_roots=exterior_roots,
        trusted_exterior_roots=trusted_roots,
        preferred_exterior_edges=preferred_exterior,
        obstacles=ways.inferred_link_obstacles,
        surface_edges=ways.surface_edges,
        non_surface_stop_ids=non_surface_stop_ids,
    )
    del exterior_edges, preferred_exterior
    snapped_platform_nodes = defaultdict(list)
    for point in platform_stops:
        if point.get("walk_node", -1) >= 0:
            snapped_platform_nodes[point["platform_key"]].append(point["walk_node"])
    direct_access = directed_street_reachability(graph, street_anchors)
    add_station_access_links(
        graph,
        stops,
        entrances,
        entrance_stops,
        snapped_platform_nodes=snapped_platform_nodes,
        osm_node_index=ways.graph_index,
        osm_way_index=ways.station_way_nodes,
        exterior_parents=exterior_parents,
        exterior_roots=exterior_roots,
        direct_access=direct_access,
        station_edges=(
            edge for i, edge in enumerate(ways.edges) if i not in ways.exterior_edges
        ),
        street_anchors=street_anchors,
    )
    facility_link_audit = add_station_facility_fallback(
        graph, stops, entrances, facility_stops, direct_access=direct_access
    )
    graph["interchange_hints"] = station_interchange_hints(entrances, stops)
    graph["rail_access_quality"] = rail_access_quality_report(
        graph, stops, exterior_roots, trusted_roots
    )
    graph["rail_directed_access"] = rail_directed_access_report(
        graph, stops, street_anchors
    )
    entrance_nodes = {item["entrance_id"]: item["walk_node"] for item in entrance_stops}
    facility_nodes = {item["facility_id"]: item["walk_node"] for item in facility_stops}
    for issue in graph["rail_directed_access"]["issues"]:
        stop_id = issue["id"]
        issue["platform_selection"] = entrances.platform_selection.get(stop_id, "none")
        issue["platform_candidates"] = (
            entrances.platform_candidates_before_selection.get(stop_id, {})
        )
        issue["selected_platforms"] = dict(entrances.platform_access.get(stop_id, {}))
        issue["entrance_candidates"] = [
            {
                "id": ident,
                "direction": value[2],
                "walk_node": entrance_nodes.get(ident, -1),
            }
            for ident, value in sorted(entrances.access.get(stop_id, {}).items())
        ]
        issue["facility_candidates"] = [
            {"id": ident, "walk_node": facility_nodes.get(ident, -1)}
            for ident in sorted(entrances.facility_access.get(stop_id, {}))
        ]
    graph["platform_link_audit"] = {
        **platform_link_audit,
        **platform_match_audit,
        **facility_match_audit,
        **facility_link_audit,
        **point_match_audit,
        **boarding_select_audit,
        "inferred_platform_endpoint_anchors": len(platform_stops),
        "attached_platform_endpoint_anchors": sum(
            point.get("walk_node", -1) >= 0 for point in platform_stops
        ),
    }
    graph["stop_attachment_issues"] = {
        stop["id"]: graph["attachment_issues"].get(stop["id"], "no_usable_attachment")
        for stop in stops
        if stop.get("walk_node", -1) < 0
    }
    del graph["attachment_issues"]
    if not graph["edges"]:
        raise RuntimeError("No walking edges extracted from the source PBF")
    print(f"pedestrian graph nodes: {len(graph['nodes'])}")
    print(f"pedestrian stops without walkway: {sum(missed.values())}")
    print(f"pedestrian graph build took: {time.monotonic()-started:.1f}s")
    return graph


def rail_access_quality_report(graph, stops, mapped_street_roots, major_street_roots):
    """Validate final weak connectivity, AFTER inserting station connectors.

    This is not a directed pedestrian reachability proof: one-way entrance
    constraints are still enforced by the routing algorithm. The report
    distinguishes mapped topology from heuristic boarding connections.
    """
    count = len(graph["nodes"])
    parent = array("I", range(count))
    size = array("I", [1]) * count

    def find(node, parents=parent):
        while parents[node] != node:
            parents[node] = parents[parents[node]]
            node = parents[node]
        return node

    for a, b, _distance, _direction in graph["edges"]:
        a, b = find(a), find(b)
        if a != b:
            if size[a] < size[b]:
                a, b = b, a
            parent[b] = a
            size[a] += size[b]
    major = {find(node) for node in major_street_roots if node < count}
    mapped = {find(node) for node in mapped_street_roots if node < count}
    counts = Counter()
    by_mode = defaultdict(Counter)
    samples = []
    for stop in stops:
        modes = set(stop.get("modes", ())) & StationEntranceCollector.RAIL_MODES
        if not modes:
            continue
        node = stop.get("walk_node", -1)
        if node < 0 or node >= count:
            status = "unattached"
        else:
            root = find(node)
            if root in major:
                status = "connected_to_major_street"
            elif root in mapped:
                status = "connected_to_short_mapped_street"
            else:
                status = "isolated_from_mapped_street"
        counts[status] += 1
        for mode in modes:
            by_mode[mode][status] += 1
        if status != "connected_to_major_street" and len(samples) < 120:
            samples.append(
                {
                    "id": stop["id"],
                    "name": stop.get("name"),
                    "mode": sorted(modes),
                    "status": status,
                    "source": stop.get("station_access_kind", "none"),
                }
            )
    del find, parent, size
    print("[rail-quality] final graph components:", dict(counts), flush=True)
    return {
        "metric": "weak_connectivity_not_directed_access",
        "counts": dict(counts),
        "by_mode": {key: dict(value) for key, value in sorted(by_mode.items())},
        "review_samples": samples,
    }


def directed_street_reachability(graph, street_anchors):
    """Find paths from/to mapped outdoor endpoints on the actual directed graph.

    Paths may use existing estimated connectors; this is a topology audit,
    not proof of public access, walking time, or a particular entrance.
    """
    count = len(graph["nodes"])
    if len(street_anchors) > count:
        raise ValueError("Invalid street anchor count")

    terminals = set(graph.get("terminal_nodes", ()))

    def visit(reverse):
        degree = array("I", [0]) * count
        edges = graph["edges"]
        for a, b, _, flag in edges:
            if reverse:
                a, b = b, a
            if flag not in (3, 13):
                degree[a] += 1
            if flag not in (2, 12):
                degree[b] += 1
        offsets = array("I", [0]) * (count + 1)
        for i in range(count):
            offsets[i + 1] = offsets[i] + degree[i]
        to = array("I", [0]) * offsets[-1]
        cursor = array("I", offsets[:-1])
        for a, b, _, flag in edges:
            if reverse:
                a, b = b, a
            if flag not in (3, 13):
                to[cursor[a]] = b
                cursor[a] += 1
            if flag not in (2, 12):
                to[cursor[b]] = a
                cursor[b] += 1
        del degree, cursor
        seen = bytearray(count)
        queue = array("I")
        for i, anchor in enumerate(street_anchors):
            if anchor:
                seen[i] = 1
                queue.append(i)
        for node in queue:
            if node in terminals:
                continue
            for pos in range(offsets[node], offsets[node + 1]):
                other = to[pos]
                if not seen[other]:
                    seen[other] = 1
                    queue.append(other)
        return seen

    return visit(False), visit(True)


def rail_directed_access_report(graph, stops, street_anchors):
    count = len(graph["nodes"])
    from_street, to_street = directed_street_reachability(graph, street_anchors)
    counts = Counter()
    issues = []
    stations = []
    for stop in stops:
        modes = set(stop.get("modes", ())) & StationEntranceCollector.RAIL_MODES
        if not modes:
            continue
        node = stop.get("walk_node", -1)
        attached = 0 <= node < count
        entry = bool(attached and from_street[node])
        exit_ = bool(attached and to_street[node])
        if not attached:
            status = "unattached"
        elif entry and exit_:
            status = "both_directions"
        elif entry:
            status = "entry_only"
        elif exit_:
            status = "exit_only"
        else:
            status = "isolated"
        counts[status] += 1
        item = {
            "id": stop["id"],
            "name": stop.get("name"),
            "lon": stop.get("lon"),
            "lat": stop.get("lat"),
            "modes": sorted(modes),
            "walk_node": node,
            "entry_from_street": entry,
            "exit_to_street": exit_,
            "status": status,
            "source": stop.get("station_access_kind", "none"),
        }
        stations.append(item)
        if status != "both_directions":
            issues.append(item)
    print("[rail-quality] directed outdoor access:", dict(counts), flush=True)
    return {
        "metric": "directed_paths_with_terminal_station_access",
        "street_anchor_count": sum(street_anchors),
        "counts": dict(counts),
        "issues": issues,
        "stations": stations,
    }


def load_or_build_pedestrian(cache_dir, source, index, limit_m, rebuild=False):
    path = cache_dir / PEDESTRIAN_CACHE_NAME
    implementation = cache_implementation()
    fingerprint = stop_fingerprint(index["stops"])
    metadata = {
        "implementation": implementation,
        "stop_fingerprint": fingerprint,
        "origin": index["origin"],
        "walk_limit_m": limit_m,
        "source_sha256": sha256_file(Path(source)),
    }
    if path.is_file() and not rebuild:
        cached = read_graph_cache(path, metadata)
        if isinstance(cached, dict):
            graph = cached.get("walking")
            nodes = cached.get("stop_nodes", [])
            kinds = cached.get("stop_access_kinds", [])
            if (
                isinstance(graph, dict)
                and graph.get("nodes")
                and graph.get("edges")
                and len(nodes) == len(kinds) == len(index["stops"])
                and all(
                    isinstance(n, int) and -1 <= n < len(graph["nodes"]) for n in nodes
                )
            ):
                print(f"Using cached: {path}")
                for stop, node, kind in zip(index["stops"], nodes, kinds):
                    stop["walk_node"] = node
                    if kind:
                        stop["station_access_kind"] = kind
                return graph
        print("Pedestrian cache invalid or changed; rebuilding...")
    graph = build_pedestrian_graph(
        source,
        index["stops"],
        index["origin"],
        limit_m,
    )
    payload = {
        "stop_nodes": [stop["walk_node"] for stop in index["stops"]],
        "stop_access_kinds": [
            stop.get("station_access_kind") for stop in index["stops"]
        ],
        "walking": graph,
    }
    write_graph_cache(path, metadata, payload)
    print(f"Saved pedestrian cache: {path}")
    return graph
