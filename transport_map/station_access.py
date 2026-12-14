"""Station access for the Moscow transport map."""

import math
from collections import Counter, defaultdict

from .station_osm import StationEntranceCollector, canonical_station_name
from .walking import (
    InferredLinkObstacles,
    build_walk_segment_grid,
    nearest_walk_segment,
    node_in_exterior_component,
)


def match_station_facility_anchors(entrances, stops):
    """Find a mapped railway station point for stops without platform areas.

    This establishes station identity, NOT a verified pedestrian passage.
    Final access must be anchored to a permitted mapped outdoor footway,
    and the resulting connection is reported as an estimated boarding link.
    """
    by_name = defaultdict(list)
    for osm_id, facility in entrances.facility_nodes.items():
        name = canonical_station_name(facility["name"])
        if not name:
            continue
        # An underground railway marker is not a surface door. Matching
        # it to an unrelated sidewalk would bypass levels or rail tracks.
        if str(facility["layer"] or "0") not in ("0", "0.0"):
            continue
        if str(facility["level"] or "0") not in ("0", "0.0"):
            continue
        by_name[name].append((osm_id, facility))
    counts = Counter()
    for stop in stops:
        modes = set(stop.get("modes", ()))
        if not modes.intersection({"mcc", "mcd", "train"}):
            continue
        name = canonical_station_name(stop.get("name"))
        if not name:
            continue
        choices = []
        for osm_id, facility in by_name.get(name, ()):
            distance = math.hypot(stop["x"] - facility["x"], stop["y"] - facility["y"])
            if distance <= 30.0:
                choices.append((distance, osm_id))
        explicit = []
        for osm_id, facility in by_name.get(name, ()):
            if osm_id not in entrances.explicit_facility_access.get(stop["id"], ()):
                continue
            distance = math.hypot(stop["x"] - facility["x"], stop["y"] - facility["y"])
            if distance <= 150.0:
                explicit.append((distance, osm_id))
        if len(explicit) > 1:
            counts["ambiguous_explicit_facility"] += 1
            continue
        if len(explicit) == 1:
            choices = explicit
            counts["explicit_area_facility_candidate"] += 1
        choices.sort()
        if not choices:
            counts["no_named_facility_within_30m"] += 1
            continue
        if len(choices) > 1 and choices[1][0] - choices[0][0] < 5.0:
            counts["ambiguous_facility"] += 1
            continue
        # A nearby point is only an identity candidate. Physical street
        # attachment is checked independently after actual graph extraction.
        entrances.facility_access[stop["id"]][choices[0][1]] = choices[0][0]
        counts["matched_facility_stops"] += 1
    print("[facility] station point matching:", dict(counts), flush=True)
    return dict(counts)


def add_station_facility_fallback(
    graph, stops, entrances, facility_stops, direct_access=None
):
    """Use a named station point only when its outdoor footway is reachable.

    This is an *estimated* station-to-platform boarding cost. The same
    facility cannot make an inaccessible motorway, private path or railway
    track into a pedestrian edge. A stop with verified platform or entrance
    access is never replaced by this fallback.
    """
    anchors = {
        item["facility_id"]: item.get("walk_node", -1) for item in facility_stops
    }
    counts = Counter()
    for stop in stops:
        if stop.get("walk_node", -1) >= 0:
            continue
        facility_ids = entrances.facility_access.get(stop["id"], {})
        usable = [
            facility_id
            for facility_id in facility_ids
            if anchors.get(facility_id, -1) >= 0
            and (
                direct_access is None
                or (
                    direct_access[0][anchors[facility_id]]
                    and direct_access[1][anchors[facility_id]]
                )
            )
        ]
        if len(usable) != 1:
            if facility_ids:
                counts["matched_but_no_walkable_facility"] += 1
            continue
        facility_id = usable[0]
        anchor = anchors[facility_id]
        node = len(graph["nodes"])
        graph["nodes"].append([stop["x"], stop["y"]])
        graph.setdefault("terminal_nodes", []).append(node)
        direct_distance = math.hypot(
            stop["x"] - graph["nodes"][anchor][0],
            stop["y"] - graph["nodes"][anchor][1],
        )
        # Conservative estimate for boarding, circulation and uncertainty.
        # Never treat a station-point association as a zero-cost transfer.
        cost = round(max(180.0, direct_distance + 120.0), 1)
        graph["edges"].append([node, anchor, cost, 11])
        stop["walk_node"] = node
        explicit = facility_id in entrances.explicit_facility_access.get(stop["id"], ())
        evidence = "explicit_area" if explicit else "name_distance"
        stop["station_access_kind"] = "station_facility_estimated_" + evidence
        counts[stop["station_access_kind"]] += 1
        counts["estimated_station_facility_links"] += 1
    print("[facility] station boarding fallback:", dict(counts), flush=True)
    return dict(counts)


def station_platform_graph_nodes(
    key,
    stop,
    nodes,
    osm_node_index,
    osm_way_index,
    parents,
    exterior_roots,
    snapped_platform_nodes=None,
    direct_access=None,
):
    """Choose the nearest reachable vertex for each direction of one platform.

    A weakly connected nearest vertex can lack a directed path. Do not discard
    other vertices of the *same* platform or choose a different platform.
    """
    inferred = set((snapped_platform_nodes or {}).get(key, ()))
    if key.startswith("n"):
        candidate = osm_node_index.get(int(key[1:]))
        candidates = [candidate] if candidate is not None else []
    elif key.startswith("w"):
        candidates = osm_way_index.get(int(key[1:]), ())
    else:
        candidates = ()
    valid = sorted(
        inferred
        | {
            node
            for node in candidates
            if 0 <= node < len(parents)
            and node_in_exterior_component(node, parents, exterior_roots)
        },
        key=lambda node: (
            math.hypot(nodes[node][0] - stop["x"], nodes[node][1] - stop["y"]),
            node,
        ),
    )
    if not valid:
        return []
    if direct_access is None:
        return [(valid[0], 11)]
    result = {}
    for access, direction in zip(direct_access, (13, 12)):
        for node in valid:
            if access[node]:
                result[node] = 11 if node in result else direction
                break
    return list(result.items())


def station_internal_reachability(edges, street_anchors):
    """Index pre-hub internal topology, without walking around on streets."""
    forward = defaultdict(list)
    reverse = defaultdict(list)
    weak = defaultdict(list)
    for a, b, _, flag in edges:
        if flag not in (3, 13):
            forward[a].append(b)
            reverse[b].append(a)
        if flag not in (2, 12):
            forward[b].append(a)
            reverse[a].append(b)
        weak[a].append(b)
        weak[b].append(a)

    def visit(source, adjacency):
        seen = {source}
        queue = [source]
        for node in queue:
            if node != source and node < len(street_anchors) and street_anchors[node]:
                continue
            for target in adjacency.get(node, ()):
                if target not in seen:
                    seen.add(target)
                    queue.append(target)
        return seen

    def reach(source):
        return visit(source, forward), visit(source, reverse), visit(source, weak)

    return reach


def add_station_access_links(
    graph,
    stops,
    entrances,
    entrance_stops,
    osm_node_index=None,
    osm_way_index=None,
    exterior_parents=None,
    exterior_roots=None,
    snapped_platform_nodes=None,
    direct_access=None,
    station_edges=None,
    street_anchors=(),
):
    """Retain mapped paths and complement them with associated station doors."""
    nodes = graph["nodes"]
    edges = graph["edges"]
    original_count = len(nodes)
    osm_node_index = osm_node_index or {}
    osm_way_index = osm_way_index or {}
    entrance_nodes = {item["entrance_id"]: item["walk_node"] for item in entrance_stops}
    # The compiler supplies original non-exterior edges, before virtual hubs.
    reach = station_internal_reachability(
        edges if station_edges is None else station_edges, street_anchors
    )
    attached = 0
    counts = Counter()
    stations = []

    def allowed_direction(node, direction):
        if not 0 <= node < original_count or direction not in (11, 12, 13):
            return 0
        entry = direction in (11, 13) and (
            direct_access is None or direct_access[0][node]
        )
        exit_ = direction in (11, 12) and (
            direct_access is None or direct_access[1][node]
        )
        return 11 if entry and exit_ else 13 if entry else 12 if exit_ else 0

    def directions(flag):
        return {11: {"entry", "exit"}, 12: {"exit"}, 13: {"entry"}}.get(flag, set())

    for stop in stops:
        candidates = entrances.access.get(stop["id"], {})
        platforms = entrances.platform_access.get(stop["id"], {})
        if not candidates and not platforms:
            continue
        available = {}
        existing = stop.get("walk_node", -1)
        existing_direction = allowed_direction(existing, 11)

        def add_available(node, x, y, direction, source):
            direction = allowed_direction(node, direction)
            if not direction:
                return
            key = (node, source)
            old = available.get(key)
            if old is not None and old[2] != direction:
                direction = 11
            available[key] = (x, y, direction)

        for key, role in platforms.items():
            if exterior_parents is None or exterior_roots is None:
                continue
            if role == "conflicting_roles":
                continue
            platform_nodes = station_platform_graph_nodes(
                key,
                stop,
                nodes,
                osm_node_index,
                osm_way_index,
                exterior_parents,
                exterior_roots,
                snapped_platform_nodes=snapped_platform_nodes,
                direct_access=direct_access,
            )
            role_direction = (
                13 if "entry_only" in role else 12 if "exit_only" in role else 11
            )
            for node, direction in platform_nodes:
                if role_direction != 11:
                    if direction not in (11, role_direction):
                        continue
                    direction = role_direction
                x, y = nodes[node]
                source = (
                    "platform_geometry" if role == "platform_geometry" else "platform"
                )
                add_available(node, x, y, direction, source)

        # A complete mapped stop remains authoritative over platform estimates.
        if existing_direction == 11:
            available.clear()
        elif existing_direction:
            available = {
                key: value for key, value in available.items() if key[0] != existing
            }
        anchors = [(node, value[2]) for (node, _), value in available.items()]
        if existing_direction:
            anchors.append((existing, existing_direction))
        mapped_exit = set()
        mapped_entry = set()
        internally_connected = set()
        if candidates:
            for node, direction in anchors:
                forward, reverse, weak = reach(node)
                internally_connected.update(weak)
                if "entry" in directions(direction):
                    mapped_entry.update(reverse)
                if "exit" in directions(direction):
                    mapped_exit.update(forward)

        entrance_audit = []
        for entrance_id, (x, y, direction) in sorted(candidates.items()):
            node = entrance_nodes.get(entrance_id, -1)
            usable = directions(allowed_direction(node, direction))
            permitted = directions(direction)
            row = {"id": entrance_id, "walk_node": node, "direction": direction}
            estimated = set()
            for label, mapped in (("entry", mapped_entry), ("exit", mapped_exit)):
                if label not in permitted:
                    status = "not_allowed"
                elif not 0 <= node < original_count:
                    status = "unattached"
                elif label not in usable:
                    status = "street_unreachable"
                elif node in mapped:
                    status = "mapped"
                elif node in internally_connected:
                    # A known one-way internal passage must not be bypassed.
                    status = "internal_direction_blocked"
                else:
                    status = "estimated"
                    estimated.add(label)
                row[label] = status
                counts[label + "_" + status] += 1
            if estimated:
                flag = 11 if len(estimated) == 2 else 13 if "entry" in estimated else 12
                add_available(node, x, y, flag, "entrance")
                row["estimated_meters"] = round(
                    max(100.0, math.hypot(x - stop["x"], y - stop["y"]) + 50.0), 1
                )
            entrance_audit.append(row)

        if entrance_audit:
            counts["stops_with_candidates"] += 1
            counts["entrance_candidates"] += len(entrance_audit)
            counts["stops_with_multiple_exits"] += (
                sum(row["exit"] in ("mapped", "estimated") for row in entrance_audit)
                > 1
            )
            stations.append(
                {
                    "id": stop["id"],
                    "name": stop.get("name", ""),
                    "modes": stop.get("modes", []),
                    "entrances": entrance_audit,
                }
            )
        if not available:
            if existing_direction:
                stop["station_access_kind"] = "other_mapped_walk"
                attached += 1
            elif candidates or platforms:
                counts["stops_without_usable_station_links"] += 1
            continue

        hub = len(nodes)
        nodes.append([stop["x"], stop["y"]])
        graph.setdefault("terminal_nodes", []).append(hub)
        stop["walk_node"] = hub
        if existing_direction:
            # Identity link, not an estimated walk: preserve the exact old
            # stop access without opening a street shortcut through the hub.
            edges.append([hub, existing, 0.0, existing_direction])
            counts["preserved_mapped_anchors"] += 1
        source_types = {source for _node, source in available}
        if "entrance" in source_types and existing_direction:
            kind = "mapped_walk+stop_area_entrance"
        elif "entrance" in source_types and len(source_types) > 1:
            kind = "stop_area_entrance+platform"
        elif "entrance" in source_types:
            kind = "stop_area_entrance"
        elif "platform_geometry" in source_types:
            kind = "platform_geometry_inferred"
        else:
            kind = "stop_area_platform"
        stop["station_access_kind"] = kind
        for (node, source), (x, y, direction) in available.items():
            straight = math.hypot(x - stop["x"], y - stop["y"])
            length = round(max(100.0, straight + 50.0), 1)
            edges.append([hub, node, length, direction])
            counts[source + "_links"] += 1
        attached += 1

    graph["station_entrance_audit"] = {"counts": dict(counts), "stations": stations}
    print(
        "[station] stop_area:",
        entrances.matched_areas,
        "station access:",
        attached,
        "entrance audit:",
        dict(counts),
        flush=True,
    )
    return attached


def station_interchange_hints(entrances, stops):
    """Transfer-only estimates authorized by an OSM stop_area_group.

    A group is evidence of an interchange, not a mapped walkway. Hints never
    enter the on-map pedestrian graph; a conservative interchange cost is
    charged. Street attachment is not required for either stop.
    """
    index_by_id = {stop["id"]: idx for idx, stop in enumerate(stops)}
    hints = {}
    for relation_id, members in entrances.area_groups:
        area_ids = [
            int(key[1:])
            for key, _role in members
            if key.startswith("r") and int(key[1:]) in entrances.area_route_stops
        ]
        if len(area_ids) < 2:
            continue
        for first_pos, left_id in enumerate(area_ids):
            for right_id in area_ids[first_pos + 1 :]:
                for a_id in entrances.area_route_stops[left_id]:
                    for b_id in entrances.area_route_stops[right_id]:
                        a, b = index_by_id.get(a_id), index_by_id.get(b_id)
                        if a is None or b is None or a == b:
                            continue
                        # Interchange transfer is independent of street
                        # entrance accessibility. A platform can have no
                        # street walk_node and still connect to another
                        # platform through a mapped stop_area_group.
                        distance = math.hypot(
                            stops[a]["x"] - stops[b]["x"],
                            stops[a]["y"] - stops[b]["y"],
                        )
                        # Avoid linking separate terminals that merely share
                        # a regional station/group name.
                        if distance > 350.0:
                            continue
                        penalty = round(max(220.0, distance + 120.0), 2)
                        for source, target in ((a, b), (b, a)):
                            key = source, target
                            old = hints.get(key)
                            if old is None or penalty < old[0]:
                                hints[key] = (penalty, relation_id)
    result = [
        [a, b, length, relation_id]
        for (a, b), (length, relation_id) in sorted(hints.items())
    ]
    print(
        "[station] stop_area_group transfer hints:",
        len(result),
        "from groups:",
        len(entrances.area_groups),
        "(estimated; never street shortcuts)",
    )
    return result


def attach_stops_to_walk_graph(
    nodes,
    edges,
    stops,
    osm_node_index=None,
    osm_way_index=None,
    street_edges=None,
    street_nodes=None,
    station_access_ids=None,
    exterior_parents=None,
    exterior_roots=None,
    trusted_exterior_roots=None,
    preferred_exterior_edges=None,
    obstacles=None,
    surface_edges=None,
    non_surface_stop_ids=(),
):
    """Attach stops to mapped ways and station entrances to trusted streets."""
    grid = build_walk_segment_grid(nodes, edges)
    obstacle_index = InferredLinkObstacles(obstacles or ())
    rejected_obstacles = Counter()
    attachments = defaultdict(list)
    stop_nodes = [-1] * len(stops)
    missed = Counter()
    attachment_issues = {}
    direct = 0
    direct_ways = 0
    inferred_exits = 0
    exact_outdoor_fallback = {}
    for idx, stop in enumerate(stops):
        # A shared OSM node ID is real topology. Snapping by coordinates
        # instead might choose the wrong side of a railway or an overpass.
        stop_id = stop["id"]
        is_entrance = "entrance_id" in stop
        only_footways = stop.get("facility_only_footways", False)
        # Retain real direct OSM walking attachments even if stop_area names
        # entrances. An unavailable entrance must not erase a valid platform.
        if osm_node_index is not None and stop_id.startswith("n"):
            walk_node = osm_node_index.get(int(stop_id[1:]))
            if walk_node is not None:
                if not is_entrance or exterior_parents is None:
                    stop_nodes[idx] = walk_node
                    direct += 1
                    continue
                # A short mapped outdoor sidewalk is real, but may end
                # abruptly before the rest of the walking network. Retain
                # its exact node and *also* try a conservative street link.
                is_outdoor = node_in_exterior_component(
                    walk_node, exterior_parents, exterior_roots
                )
                if is_outdoor:
                    exact_outdoor_fallback[idx] = walk_node
                if is_outdoor and (
                    trusted_exterior_roots is None
                    or node_in_exterior_component(
                        walk_node, exterior_parents, trusted_exterior_roots
                    )
                ):
                    stop_nodes[idx] = walk_node
                    direct += 1
                    continue
        if osm_way_index is not None and stop_id.startswith("w"):
            vertices = osm_way_index.get(int(stop_id[1:]), ())
            if vertices:
                stop_nodes[idx] = min(
                    vertices,
                    key=lambda node: math.hypot(
                        nodes[node][0] - stop["x"],
                        nodes[node][1] - stop["y"],
                    ),
                )
                direct_ways += 1
                continue
        # Railway track points are not street points. Without a confirmed
        # entrance or a real shared OSM way/node, geometric proximity alone
        # does not authorize pedestrian access across tracks or levels.
        modes = stop.get("modes", ())
        if not is_entrance and set(modes) & StationEntranceCollector.RAIL_MODES:
            missed["rail_stop_without_mapped_access"] += 1
            attachment_issues[stop_id] = "rail_stop_without_mapped_access"
            continue
        if not is_entrance and stop_id in non_surface_stop_ids:
            missed["non_surface_stop_without_mapped_access"] += 1
            attachment_issues[stop_id] = "non_surface_stop_without_mapped_access"
            continue
        if is_entrance and stop.get("surface_snap") is False:
            if idx in exact_outdoor_fallback:
                stop_nodes[idx] = exact_outdoor_fallback[idx]
            else:
                missed["non_surface_entrance_without_mapped_access"] += 1
                attachment_issues[stop_id] = (
                    "non_surface_entrance_without_mapped_access"
                )
            continue

        rejected_here = set()

        def candidate_allowed(edge_idx, t):
            if not is_entrance and edges[edge_idx][3] not in (0, 1, 2, 3):
                return False
            a_idx, b_idx = edges[edge_idx][:2]
            start, end = nodes[a_idx], nodes[b_idx]
            projected = (
                start[0] + t * (end[0] - start[0]),
                start[1] + t * (end[1] - start[1]),
            )
            if math.hypot(stop["x"] - projected[0], stop["y"] - projected[1]) < 0.15:
                return True
            kind = obstacle_index.crossing((stop["x"], stop["y"]), projected)
            if kind:
                rejected_here.add(kind)
                return False
            return True

        allowed = candidate_allowed
        snap_limit = stop.get("snap_limit")
        if snap_limit is None:
            snap_limit = (
                100.0
                if any(mode in ("metro", "mcc", "mcd") for mode in modes)
                else 45.0
            )
        if only_footways:
            # A railway=station point can be on the rails. A short *mapped*
            # public outdoor footway is essential for this estimated fallback.
            # Never snap this semantic station marker to a road carriageway.
            nearest = nearest_walk_segment(
                stop["x"],
                stop["y"],
                nodes,
                edges,
                grid,
                snap_limit,
                allowed_edges=preferred_exterior_edges or set(),
                candidate_allowed=allowed,
            )
        elif is_entrance and preferred_exterior_edges:
            # A station door is not a license to cross a four-lane road.
            # Prefer a nearby mapped sidewalk; use a road axis only when
            # the door is very close and no suitable footway is mapped.
            nearest = nearest_walk_segment(
                stop["x"],
                stop["y"],
                nodes,
                edges,
                grid,
                snap_limit,
                allowed_edges=preferred_exterior_edges,
                candidate_allowed=allowed,
            )
            if nearest is None:
                nearest = nearest_walk_segment(
                    stop["x"],
                    stop["y"],
                    nodes,
                    edges,
                    grid,
                    min(snap_limit, 18.0),
                    allowed_edges=street_edges,
                    candidate_allowed=allowed,
                )
        else:
            nearest = nearest_walk_segment(
                stop["x"],
                stop["y"],
                nodes,
                edges,
                grid,
                snap_limit,
                allowed_edges=street_edges if is_entrance else surface_edges,
                candidate_allowed=allowed,
            )
        for kind in rejected_here:
            rejected_obstacles[kind] += 1
        if nearest is None:
            if idx in exact_outdoor_fallback:
                stop_nodes[idx] = exact_outdoor_fallback[idx]
                direct += 1
                continue
            missed["no_pedestrian_path_near_stop"] += 1
            attachment_issues[stop_id] = (
                "blocked_inferred_link:" + ",".join(sorted(rejected_here))
                if rejected_here
                else "no_pedestrian_path_near_stop"
            )
            continue
        edge_idx, t, lateral = nearest
        attachments[edge_idx].append((t, idx, lateral))
    del grid
    result_edges = []
    for edge_idx, (a, b, length, direction) in enumerate(edges):
        matches = sorted(attachments.get(edge_idx, ()))
        if not matches:
            result_edges.append([a, b, length, direction])
            continue
        sequence = [(0.0, a)]
        for t, stop_index, lateral in matches:
            if t <= 0.000001:
                walk_node = a
            elif t >= 0.999999:
                walk_node = b
            elif sequence[-1][0] == t:
                walk_node = sequence[-1][1]
            else:
                first, second = nodes[a], nodes[b]
                nodes.append(
                    [
                        round(first[0] + (second[0] - first[0]) * t, 1),
                        round(first[1] + (second[1] - first[1]) * t, 1),
                    ]
                )
                walk_node = len(nodes) - 1
                sequence.append((t, walk_node))
            stop = stops[stop_index]
            # Preserve a real OSM station entrance node and its existing
            # internal stair connections when attaching to a surface road.
            existing = None
            if "entrance_id" in stop and osm_node_index is not None:
                existing = osm_node_index.get(stop["entrance_id"])
            if existing is not None and existing != walk_node:
                stop_nodes[stop_index] = existing
                result_edges.append(
                    [walk_node, existing, max(0.1, round(lateral, 1)), 5]
                )
                inferred_exits += 1
            elif lateral < 0.15:
                stop_nodes[stop_index] = walk_node
            else:
                nodes.append([stop["x"], stop["y"]])
                stop_node = len(nodes) - 1
                stop_nodes[stop_index] = stop_node
                # Local stop-to-street connector, never a stop-to-stop shortcut.
                result_edges.append([walk_node, stop_node, round(lateral, 1), 5])
                if "entrance_id" in stop:
                    inferred_exits += 1
        sequence.append((1.0, b))
        for (t0, n0), (t1, n1) in zip(sequence, sequence[1:]):
            if n0 != n1 and t1 - t0 > 0.0000001:
                piece = max(0.1, round(length * (t1 - t0), 1))
                result_edges.append([n0, n1, piece, direction])
    for index, node in enumerate(stop_nodes):
        stops[index]["walk_node"] = node
    print(f"pedestrian stops attached by exact OSM node: {direct}")
    print(f"pedestrian stops attached by platform way: {direct_ways}")
    print(f"[station] inferred entrance-to-street links (<=35m): {inferred_exits}")
    return {
        "nodes": nodes,
        "edges": result_edges,
        "attachment_issues": attachment_issues,
        "inferred_link_obstacle_rejections": dict(rejected_obstacles),
    }, dict(missed)
