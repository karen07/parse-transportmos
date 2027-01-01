"""Transfers for the Moscow transport map."""

import heapq
import math
import time
from array import array
from collections import OrderedDict, defaultdict

from .common import (
    TRANSFERS_CACHE_NAME,
    cache_implementation,
    content_fingerprint,
    read_graph_cache,
    write_graph_cache,
)

# Offline walking transfer graph: directed CSR with network shortest paths.
# This is distinct from the full OSM graph needed for on-map coverage.


def merge_interchange_hints(offsets, targets, meters, hints, stop_count):
    """Merge organizational interchange estimates into directed transfer CSR.

    Existing measured pedestrian routes always win over estimated ones. Only
    missing transfer targets are added; hints do not alter walking geometry.
    """
    if not hints:
        return offsets, targets, meters, []
    by_source = defaultdict(list)
    for a, b, distance, _relation_id in hints:
        if 0 <= a < stop_count and 0 <= b < stop_count and a != b:
            by_source[a].append((b, distance))
    new_offsets = [0]
    new_targets = []
    new_meters = []
    estimated_arcs = []
    for source in range(stop_count):
        current = dict(
            zip(
                targets[offsets[source] : offsets[source + 1]],
                meters[offsets[source] : offsets[source + 1]],
            )
        )
        estimates = {}
        for target, distance in by_source.get(source, ()):
            if target not in current and math.isfinite(distance) and distance > 0:
                estimates[target] = min(distance, estimates.get(target, math.inf))
        current.update(estimates)
        for target, length in sorted(current.items()):
            if target in estimates:
                estimated_arcs.append(len(new_targets))
            new_targets.append(target)
            new_meters.append(length)
        new_offsets.append(len(new_targets))
    print(
        "[station] estimated interchange arcs added to transfers:", len(estimated_arcs)
    )
    return new_offsets, new_targets, new_meters, estimated_arcs


def build_walk_transfers(walking, stops, radius_m):
    started = time.monotonic()
    count = len(walking["nodes"])
    terminals = set(walking.get("terminal_nodes", ()))
    stop_nodes = defaultdict(list)
    for index, stop in enumerate(stops):
        node = stop.get("walk_node", -1)
        if isinstance(node, int) and 0 <= node < count:
            stop_nodes[node].append(index)

    # Directed adjacency exactly matches the browser's walking CSR.
    degree = array("I", [0]) * count
    for a, b, length, direction in walking["edges"]:
        if direction not in (3, 13):
            degree[a] += 1
        if direction not in (2, 12):
            degree[b] += 1
    offsets = array("I", [0]) * (count + 1)
    for node in range(count):
        offsets[node + 1] = offsets[node] + degree[node]
    to = array("I", [0]) * offsets[-1]
    weight = array("f", [0.0]) * offsets[-1]
    cursor = array("I", offsets[:-1])
    for a, b, length, direction in walking["edges"]:
        if direction not in (3, 13):
            slot = cursor[a]
            to[slot] = b
            weight[slot] = length
            cursor[a] += 1
        if direction not in (2, 12):
            slot = cursor[b]
            to[slot] = a
            weight[slot] = length
            cursor[b] += 1
    del degree, cursor

    result_offsets = [0]
    result_to = []
    result_meters = []
    # A search is shared by all stops attached to the same graph vertex.
    # Bounded reuse for stations sharing an identical attachment node.
    reached_by_node = OrderedDict()
    for stop_index, stop in enumerate(stops):
        source = stop.get("walk_node", -1)
        if not isinstance(source, int) or source < 0 or source >= count:
            result_offsets.append(len(result_to))
            continue
        if source in reached_by_node:
            reached = reached_by_node[source]
            reached_by_node.move_to_end(source)
        else:
            best = {source: 0.0}
            heap = [(0.0, source)]
            reached = []
            while heap:
                distance, node = heapq.heappop(heap)
                if distance > radius_m + 0.00001:
                    break
                if distance > best[node] + 0.00001:
                    continue
                for other_stop in stop_nodes.get(node, ()):
                    reached.append((other_stop, round(distance, 2)))
                if node in terminals and node != source:
                    continue
                for edge in range(offsets[node], offsets[node + 1]):
                    next_node = to[edge]
                    next_distance = distance + weight[edge]
                    if next_distance > radius_m + 0.00001:
                        continue
                    if next_distance + 0.00001 >= best.get(next_node, math.inf):
                        continue
                    best[next_node] = next_distance
                    heapq.heappush(heap, (next_distance, next_node))
            reached.sort()
            reached_by_node[source] = reached
            if len(reached_by_node) > 256:
                reached_by_node.popitem(last=False)
        for target, distance in reached:
            result_to.append(target)
            result_meters.append(distance)
        result_offsets.append(len(result_to))
        if (stop_index + 1) % 1000 == 0:
            elapsed = time.monotonic() - started
            print(
                "  transfer graph:",
                stop_index + 1,
                "/",
                len(stops),
                "stops;",
                len(result_to),
                "arcs;",
                f"{elapsed:.1f}s",
            )

    result_offsets, result_to, result_meters, estimated_arcs = merge_interchange_hints(
        result_offsets,
        result_to,
        result_meters,
        walking.get("interchange_hints", ()),
        len(stops),
    )
    print(
        "walking transfer graph:",
        len(result_to),
        "arcs in",
        f"{time.monotonic()-started:.1f}s",
    )
    return {
        "offsets": result_offsets,
        "to": result_to,
        "meters": result_meters,
        "estimated_arcs": estimated_arcs,
    }


def load_or_build_walk_transfers(
    cache_dir,
    walking,
    stops,
    radius_m,
    rebuild=False,
):
    cache_dir.mkdir(parents=True, exist_ok=True)
    path = cache_dir / TRANSFERS_CACHE_NAME
    # Only inputs actually consumed by transfer construction determine reuse.
    metadata = {
        "implementation": cache_implementation(),
        "stop_fingerprint": content_fingerprint(
            [[stop["id"], stop.get("walk_node", -1)] for stop in stops]
        ),
        "graph_sha256": content_fingerprint(
            {
                key: walking.get(key, [])
                for key in (
                    "nodes",
                    "edges",
                    "terminal_nodes",
                    "interchange_hints",
                )
            }
        ),
        "radius_m": radius_m,
    }
    if path.is_file() and not rebuild:
        graph = read_graph_cache(path, metadata)
        if isinstance(graph, dict):
            offsets = graph.get("offsets", [])
            targets = graph.get("to", [])
            weights = graph.get("meters", [])
            if (
                len(offsets) == len(stops) + 1
                and offsets[0] == 0
                and offsets[-1] == len(targets) == len(weights)
                and all(a <= b for a, b in zip(offsets, offsets[1:]))
            ):
                print(f"Using cached walking transfers: {path}")
                return graph
        print("Walking transfer cache invalid or changed; rebuilding...")
    graph = build_walk_transfers(walking, stops, radius_m)
    write_graph_cache(path, metadata, graph)
    print(f"Saved walking transfer cache: {path}")
    return graph
