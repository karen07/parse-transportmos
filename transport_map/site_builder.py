"""Site builder for the Moscow transport map."""

import gzip
import hashlib
import json
import math
import re
import struct
from array import array
from pathlib import Path
from urllib.parse import quote

from .binary_codec import (
    decode_metadata,
    encode_metadata,
    encode_signed_varint,
    encode_unsigned_varint,
)
from .common import PROJECT_VERSION
from .i18n import load_catalogs, publish_catalogs, render_default, wrap_html_lines
from .publication import binary_identity
from .vendor import publish_vendor

# Standalone HTML/CSS/JavaScript source
# Web UI lives in the web/ source tree. No JavaScript/CSS is embedded in Python.
WEB_SOURCE_DIR = Path(__file__).resolve().parents[1] / "web"


# Pack 0.1 m coordinates and edge lengths into 32-bit integers. This
# changes only the HTML payload; build caches retain the readable graph.
# A 2.3M-node graph otherwise generates tens of millions of JSON digits.
def edge_length_predictor(ax, ay, bx, by):
    """Nearest integer chord in decimeters, or zero for huge deltas."""
    dx, dy = bx - ax, by - ay
    squared = dx * dx + dy * dy
    if squared > 2**53 - 1:
        return 0
    root = math.isqrt(squared)
    return root + (squared - root * root > root)


def pack_walking_payload(data):
    walking = data["walking"]
    vertices = bytearray()
    edge_a, edge_b, edge_meters, edge_dirs = (bytearray() for _ in range(4))
    coordinates = array("i")
    previous_x = 0
    previous_y = 0
    for x, y in walking["nodes"]:
        next_x = round(x * 10)
        next_y = round(y * 10)
        encode_signed_varint(vertices, next_x - previous_x)
        encode_signed_varint(vertices, next_y - previous_y)
        previous_x, previous_y = next_x, next_y
        coordinates.extend((next_x, next_y))
    previous_a = 0
    for a, b, meters, direction in walking["edges"]:
        encode_signed_varint(edge_a, a - previous_a)
        encode_signed_varint(edge_b, b - a)
        weight = round(meters * 10)
        if not 0 <= weight < 2**32:
            raise ValueError("Invalid walking edge weight")
        predicted = edge_length_predictor(
            coordinates[2 * a],
            coordinates[2 * a + 1],
            coordinates[2 * b],
            coordinates[2 * b + 1],
        )
        encode_unsigned_varint(edge_meters, weight ^ predicted)
        edge_dirs.append(direction)
        previous_a = a
    encoded = {
        "format": "column-xor-varint-dm",
        "node_count": len(walking["nodes"]),
        "edge_count": len(walking["edges"]),
        "terminal_nodes": sorted(walking.get("terminal_nodes", ())),
        "nodes": bytes(vertices),
        "edge_a": bytes(edge_a),
        "edge_b": bytes(edge_b),
        "edge_meters": bytes(edge_meters),
        "edge_dirs": bytes(edge_dirs),
    }
    return {**data, "walking": encoded}


def pack_transfers_payload(graph):
    """Encode CSR transfers without changing the cached graph or distances."""
    offsets = graph["offsets"]
    targets = graph["to"]
    meters = graph["meters"]
    if len(offsets) < 1 or offsets[0] != 0:
        raise ValueError("Transfer offsets must begin at zero")
    if offsets[-1] != len(targets) or len(targets) != len(meters):
        raise ValueError("Transfer CSR arrays have inconsistent lengths")
    degrees, target_bytes, weight_bytes = (bytearray() for _ in range(3))
    stop_count = len(offsets) - 1
    for source in range(stop_count):
        first, last = offsets[source : source + 2]
        if not 0 <= first <= last <= len(targets):
            raise ValueError("Transfer CSR offsets are not sorted")
        encode_unsigned_varint(degrees, last - first)
        previous = 0
        for index in range(first, last):
            target = targets[index]
            if not previous <= target < stop_count:
                raise ValueError("Transfer targets must be sorted by stop")
            encode_unsigned_varint(target_bytes, target - previous)
            previous = target
            distance = meters[index]
            centimeters = round(distance * 100)
            if abs(centimeters / 100 - distance) > 0.0000001:
                raise ValueError("Transfer distance would lose precision")
            encode_unsigned_varint(weight_bytes, centimeters)
    estimated = graph["estimated_arcs"]
    if any(type(i) is not int or not 0 <= i < len(targets) for i in estimated):
        raise ValueError("Invalid estimated transfer arc")
    if estimated != sorted(set(estimated)):
        raise ValueError("Estimated transfer arcs must be sorted and unique")
    return {
        "estimated_arcs": estimated,
        "format": "csr-column-varint-cm",
        "stop_count": stop_count,
        "arc_count": len(targets),
        "degrees": bytes(degrees),
        "targets": bytes(target_bytes),
        "weights": bytes(weight_bytes),
    }


def pack_route_geometry_payload(data):
    """Pack line geometry to 1e-7 degrees, about a centimeter at Moscow."""
    packed_routes = {}
    anchors = []
    encoded = bytearray()
    count = 0
    for key, route in data["routes"].items():
        compact_route = dict(route)
        compact_route.pop("stops", None)
        compact_route.pop("network", None)
        compact_route.pop("roundtrip", None)
        directions = []
        for direction in route["directions"]:
            compact_direction = dict(direction)
            compact_direction.pop("geometry_source", None)
            projections = compact_direction.pop("geometry_anchors", None)
            # Keep roundtrip=yes! The browser needs it for topology-based
            # circle continuation.
            geometry = direction.get("geometry") or {}
            kind = geometry.get("type")
            if kind in ("LineString", "MultiLineString"):
                parts = (
                    [geometry["coordinates"]]
                    if kind == "LineString"
                    else geometry["coordinates"]
                )
                encoded.append(1 if kind == "LineString" else 2)
                encode_unsigned_varint(encoded, len(parts))
                for line in parts:
                    encode_unsigned_varint(encoded, len(line))
                    previous_lon = 0
                    previous_lat = 0
                    for lon, lat in line:
                        next_lon = round(lon * 10000000)
                        next_lat = round(lat * 10000000)
                        encode_signed_varint(encoded, next_lon - previous_lon)
                        encode_signed_varint(encoded, next_lat - previous_lat)
                        previous_lon, previous_lat = next_lon, next_lat
                if projections is None or len(projections) != len(direction["stops"]):
                    raise ValueError("Missing route geometry projections")
                anchors.append(projections)
                compact_direction["geometry"] = count
                count += 1
            directions.append(compact_direction)
        compact_route["directions"] = directions
        packed_routes[key] = compact_route
    return packed_routes, {
        "format": "route-delta-varint-e7",
        "count": count,
        "anchors": anchors,
        "data": bytes(encoded),
    }


def build_boarding_index(stops, routes):
    """Index valid boarding positions without changing their iteration order."""
    positions = [{} for _ in stops]
    for key, route in routes.items():
        for direction_index, direction in enumerate(route["directions"]):
            roles = direction.get("stop_roles") or []
            for pos, stop_index in enumerate(direction["stops"]):
                role = roles[pos] if pos < len(roles) else ""
                if (role or "").endswith(("_exit_only", "_no_access")):
                    continue
                entries = positions[stop_index].setdefault(key, [])
                entries.extend((direction_index, pos))
    result = []
    for stop, by_route in zip(stops, positions):
        row = []
        for route_index, key in enumerate(stop["routes"]):
            entries = by_route.get(key, [])
            for i in range(0, len(entries), 2):
                row.extend((route_index, entries[i], entries[i + 1]))
        result.append(row)
    return result


def pack_html_payload(data):
    """Strip build-only indexes and encode routes, walking, and transfers."""
    routes, geometries = pack_route_geometry_payload(data)
    trimmed = {
        **data,
        "routes": routes,
        "boarding_index": build_boarding_index(data["stops"], routes),
        "route_geometries": geometries,
        "walk_transfers": pack_transfers_payload(data["walk_transfers"]),
    }
    trimmed.pop("grid", None)
    trimmed.pop("grid_size", None)
    return pack_walking_payload(trimmed)


# Envelope: versioned magic, metadata length, binary metadata, raw varint streams.
# The metadata records section sizes; the reader rejects missing/trailing bytes.
BINARY_MAGIC = b"TMAPBIN1"
BINARY_SECTIONS = (
    ("walking", "nodes"),
    ("walking", "edge_a"),
    ("walking", "edge_b"),
    ("walking", "edge_meters"),
    ("walking", "edge_dirs"),
    ("walk_transfers", "degrees"),
    ("walk_transfers", "targets"),
    ("walk_transfers", "weights"),
    ("route_geometries", "data"),
)


def encode_binary_payload(packed):
    metadata = dict(packed)
    sections = []
    chunks = []
    for group, key in BINARY_SECTIONS:
        if group not in packed:
            continue
        if group not in [item[0] for item in sections]:
            metadata[group] = dict(packed[group])
        raw = packed[group][key]
        metadata[group].pop(key)
        sections.append([group, key, len(raw)])
        chunks.append(raw)
    metadata["binary_sections"] = sections
    header = encode_metadata(metadata)
    return b"".join((BINARY_MAGIC, struct.pack("<I", len(header)), header, *chunks))


def write_binary_network(packed, output_path):
    """Write the current network and deferred geometry as binary resources."""
    core = dict(packed)
    geometry = core.pop("route_geometries", None)
    geometry_filename = None
    if geometry is not None:
        geometry_id = hashlib.sha256(
            encode_binary_payload(
                {
                    "route_geometries": geometry,
                }
            )
        ).hexdigest()
        core["geometry_id"] = geometry_id
        geometry_raw = encode_binary_payload(
            {
                "geometry_id": geometry_id,
                "route_geometries": geometry,
            }
        )
        geometry_filename = output_path.stem + "-geometry.bin.gz"
        compressed = gzip.compress(geometry_raw, compresslevel=9, mtime=0)
        write_atomic_bytes(output_path.with_name(geometry_filename), compressed)
        print(f"[build] route geometry: {len(compressed) / (1024 * 1024):.2f} MiB")
    raw = encode_binary_payload(core)
    compressed = gzip.compress(raw, compresslevel=9, mtime=0)
    data_filename = output_path.stem + "-network.bin.gz"
    write_atomic_bytes(output_path.with_name(data_filename), compressed)
    print(f"[build] binary network: {len(compressed) / (1024 * 1024):.2f} MiB")
    return data_filename, geometry_filename


# Static page generator (HTML + CSS + JS + worker + compressed payload)
def write_atomic_bytes(path, content):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    try:
        temporary.write_bytes(content)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def publish_boot_svg(cache_dir, output_path):
    """Publish only the final SVG; keep intermediate road geometry in the cache."""
    from .boot_svg import render_svg

    roads_path = Path(cache_dir) / "moscow-major-roads.json"
    svg_path = Path(output_path).with_name("moscow-major-roads.svg")
    if roads_path.is_file() or not svg_path.is_file():
        write_atomic_bytes(svg_path, render_svg(roads_path).encode("ascii"))
    return svg_path


def render_page(
    output_path,
    initial_walk_minutes,
    walk_speed,
    initial_opacity,
    catalogs=None,
):
    """Render and validate HTML without reading or building any transport data."""
    if catalogs is None:
        catalogs = load_catalogs()
    base = Path(output_path).stem
    js_filename = base + ".js"
    css_filename = base + ".css"
    config_filename = base + "-config.json"
    initial_walk_minutes = max(1.0, min(15.0, initial_walk_minutes))
    initial_circle_opacity = max(0.0, min(100.0, initial_opacity))
    html = (WEB_SOURCE_DIR / "page.html").read_text(encoding="ascii")
    html = render_default(html, catalogs, walk_speed)
    replacements = {
        "@@VERSION@@": PROJECT_VERSION,
        "@@LANGUAGES@@": " ".join(sorted(catalogs)),
        "@@PAGE_JS@@": quote(js_filename),
        "@@PAGE_CSS@@": quote(css_filename),
        "@@CONFIG_JSON@@": quote(config_filename),
        "@@INITIAL_WALK_MINUTES@@": f"{initial_walk_minutes:.0f}",
        "@@INITIAL_OPACITY@@": f"{initial_circle_opacity:.0f}",
        "@@WALK_SPEED@@": f"{walk_speed:.0f}",
    }
    for key, value in replacements.items():
        html = html.replace(key, value)
    html = wrap_html_lines(html)
    # Inline raw source only after wrapping markup. Never reflow JavaScript/CSS.
    for token, source in (
        ("/* @@BOOT_CSS@@ */", "boot-loader.css"),
        ("/* @@LANGUAGE_JS@@ */", "language.js"),
        ("/* @@BOOT_THEME_JS@@ */", "boot-theme.js"),
    ):
        content = (WEB_SOURCE_DIR / source).read_text(encoding="ascii")
        html = html.replace(token, "\n" + content.rstrip() + "\n")
    if re.search(r"@@[A-Z_]+@@", html):
        raise ValueError("Unresolved HTML template placeholder")
    # Site CSP has script-src-attr 'none': keep inline event handlers out of HTML.
    if re.search(r"\son[a-z]+\s*=", html, flags=re.IGNORECASE):
        raise ValueError("Generated HTML contains CSP-blocked inline event handlers")
    result = (
        "\n".join(line.rstrip() for line in html.splitlines() if line.strip()) + "\n"
    )
    long_lines = [
        (i, len(line), line)
        for i, line in enumerate(result.splitlines(), 1)
        if len(line) > 100
    ]
    if long_lines:
        details = "\n".join(
            f"  {i}: {length} chars: {line}" for i, length, line in long_lines[:10]
        )
        raise ValueError(f"Generated HTML lines exceed 100:\n{details}")
    return result


def build_html(
    data,
    initial_walk_minutes,
    walk_speed,
    initial_circle_opacity,
    output_path,
    reuse_data=False,
    cache_dir=Path("build"),
):
    output_path = Path(output_path)
    base = output_path.stem
    if not reuse_data:
        data_filename, geometry_filename = write_binary_network(
            pack_html_payload(data), output_path
        )
    else:
        config_path = output_path.with_name(base + "-config.json")
        config = json.loads(config_path.read_text(encoding="ascii"))
        data_filename = config["data_file"]
        geometry_filename = config["geometry_file"]
        if (data_filename, geometry_filename) != (
            base + "-network.bin.gz",
            base + "-geometry.bin.gz",
        ):
            raise ValueError("Run a full build for stable resource filenames")
        for name in (data_filename, geometry_filename):
            if not name or Path(name).name != name or not name.endswith(".bin.gz"):
                raise ValueError(
                    "Run a full build to generate current binary resources"
                )
            if not output_path.with_name(name).is_file():
                raise FileNotFoundError(name)
            with gzip.open(output_path.with_name(name), "rb") as stream:
                if stream.read(len(BINARY_MAGIC)) != BINARY_MAGIC:
                    raise ValueError(
                        "Run a full build to generate current binary resources"
                    )
                size_bytes = stream.read(4)
                if len(size_bytes) != 4:
                    raise ValueError("Truncated binary resource header")
                header_size = struct.unpack("<I", size_bytes)[0]
                header_bytes = stream.read(header_size)
                if len(header_bytes) != header_size:
                    raise ValueError("Truncated binary resource metadata")
                header = decode_metadata(header_bytes)
                if name == data_filename:
                    if (
                        header.get("walking", {}).get("format")
                        != "column-xor-varint-dm"
                        or header.get("walk_transfers", {}).get("format")
                        != "csr-column-varint-cm"
                    ):
                        raise ValueError(
                            "Run a full build for the current graph format"
                        )
                elif "anchors" not in header.get("route_geometries", {}):
                    raise ValueError("Run a full build for route geometry projections")

    origin_lon, origin_lat = data["origin"]
    grid_size = data["grid_size"]

    initial_walk_minutes = max(
        1.0,
        min(15.0, initial_walk_minutes),
    )

    initial_circle_opacity = max(
        0.0,
        min(100.0, initial_circle_opacity),
    )

    catalogs = load_catalogs()

    js_filename = base + ".js"
    css_filename = base + ".css"
    data_worker_filename = base + "-data-worker.js"
    maplibre_worker_filename = "vendor/maplibre/maplibre-gl-csp-worker.js"
    vendor_files = publish_vendor(cache_dir, output_path.parent, write_atomic_bytes)
    config_filename = base + "-config.json"
    from .major_roads import (
        CENTER_LAT,
        CENTER_LON,
        METERS_PER_DEGREE_LON,
        VIEW_X_METERS,
    )

    modules = sorted(
        source
        for directory in ("routing", "rendering", "ui")
        for source in (WEB_SOURCE_DIR / directory).glob("*.js")
    )

    # The language bootstrap and critical CSS are inlined before first paint.
    config = {
        "version": PROJECT_VERSION,
        "boot_view": {
            "lat": CENTER_LAT,
            "lon": CENTER_LON,
            "width_degrees": 2 * VIEW_X_METERS / METERS_PER_DEGREE_LON,
        },
        "data_file": data_filename,
        "geometry_file": geometry_filename,
        "data_identity": binary_identity(output_path.with_name(data_filename)),
        "geometry_identity": binary_identity(output_path.with_name(geometry_filename)),
        "data_worker_file": data_worker_filename,
        "maplibre_worker_file": maplibre_worker_filename,
        "vendor_files": vendor_files,
        "walk_speed": walk_speed,
        "grid_size": grid_size,
        "origin_lon": origin_lon,
        "origin_lat": origin_lat,
        "infer_through_service": data.get("through_service_policy") == "estimated",
        "initial_walk_minutes": initial_walk_minutes,
        "initial_opacity": initial_circle_opacity,
    }
    publish_boot_svg(Path(cache_dir), output_path)
    icon_assets = Path(__file__).resolve().parents[1] / "assets"
    result = render_page(
        output_path,
        initial_walk_minutes,
        walk_speed,
        initial_circle_opacity,
        catalogs,
    )
    output_path.parent.mkdir(parents=True, exist_ok=True)

    for name in (
        "favicon.svg",
        "favicon.ico",
        "favicon-32.png",
        "apple-touch-icon.png",
        "app-icon-192.png",
        "app-icon-512.png",
    ):
        write_atomic_bytes(
            output_path.with_name(name), (icon_assets / name).read_bytes()
        )
    write_atomic_bytes(
        output_path.with_name(config_filename),
        (json.dumps(config, ensure_ascii=True, indent=4) + "\n").encode("ascii"),
    )
    web_manifest = {
        "name": "Moscow Transport Reachability Map",
        "short_name": "Moscow Transport",
        "start_url": "./" + quote(output_path.name),
        "scope": "./",
        "display": "standalone",
        "background_color": "#ffffff",
        "theme_color": "#ffffff",
        "icons": [
            {
                "src": f"app-icon-{size}.png",
                "sizes": f"{size}x{size}",
                "type": "image/png",
            }
            for size in (192, 512)
        ],
    }
    write_atomic_bytes(
        output_path.with_name("manifest.webmanifest"),
        (json.dumps(web_manifest, indent=4) + "\n").encode("ascii"),
    )
    static_assets = {
        js_filename: "routes.js",
        css_filename: "routes.css",
        data_worker_filename: "routes-data-worker.js",
        "boot-loader.js": "boot-loader.js",
        "i18n.js": "i18n.js",
    }
    for destination, source in static_assets.items():
        content = (WEB_SOURCE_DIR / source).read_bytes()
        write_atomic_bytes(output_path.with_name(destination), content)
    for source in modules:
        relative = source.relative_to(WEB_SOURCE_DIR)
        write_atomic_bytes(output_path.parent / relative, source.read_bytes())
    for theme in ("light", "dark"):
        filename = theme + ".json"
        content = (WEB_SOURCE_DIR / "styles" / filename).read_bytes()
        write_atomic_bytes(output_path.parent / "styles" / filename, content)
    publish_catalogs(output_path.parent / "i18n", catalogs, write_atomic_bytes)
    print(
        "[build] web assets:",
        ", ".join(
            (
                data_filename,
                js_filename,
                css_filename,
                data_worker_filename,
                maplibre_worker_filename,
            )
        ),
        flush=True,
    )
    return result
