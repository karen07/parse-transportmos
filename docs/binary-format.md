# Binary resources and publication

## Envelope

`TMAPDATA` (8 ASCII bytes), unsigned uint32 little-endian JSON header length,
UTF-8 JSON metadata, then raw binary sections in `binary_sections` order. Each
section descriptor gives group name, field name and byte length. The entire
resource is gzip compressed. Reject missing, unknown or trailing sections as
specified by the decoder. There is no legacy JSON/Base64 reader or migration.

| Format | Contents |
| --- | --- |
| `column-xor-varint-dm` | node count, edge count, terminal_nodes, coordinate and edge streams |
| `csr-column-varint-cm` | stop count, arc count, sorted targets and centimeter distances |
| `route-delta-varint-e7` | geometry count, line types, line/point counts and coordinates |

Unsigned integers are base-128 varints (7 payload bits per byte); signed deltas
use ZigZag. Walking XY is in decimeters, delta from the preceding node. Walking
edges encode signed a delta, signed b-a delta, unsigned XOR-coded decimeter weight and
one byte direction in four separate streams. For integer decimeter coordinates,
let `s = (bx-ax)^2 + (by-ay)^2`. If `s <= 2^53-1`, let `r = floor(sqrt(s))`
and `p = r + (s-r*r > r)`; otherwise `p = 0`. Encode `weight_dm XOR p`
as an unsigned varint. The worker reverses XOR before dividing by ten.
This is lossless relative to the existing decimeter quantization, including
non-geometric weights; do not replace weights with chord estimates. The same
checked varint reader handles every binary stream. `terminal_nodes` is the sorted list of virtual node indexes
in the walking metadata; even the empty list must be present. Flags and terminal
semantics are defined in [graph-model.md](graph-model.md). Transfer rows encode
count, unsigned target deltas and centimeter weights in three separate streams. The transfer header
contains sorted unique `estimated_arcs` (CSR indexes of organizational
interchange estimates); the decoder validates their bounds. Geometry lines reset
coordinate deltas to zero at each line; coordinate precision is 1e-7 degree.
The deferred geometry header includes one anchor list per geometry index. Each
stop anchor is null or `[line_index, segment_index, fraction_millionths]`,
selected by the Python distance matcher. The geometry identity covers both
anchors and encoded lines. The client validates assignments before mutation.

The worker reconstructs typed XY, edge and CSR arrays. It validates endpoints,
flags, terminal indexes, stream lengths and transfer counts. The forward CSR
uses uint32 offsets/targets and float32 weights; edge lengths and transfer
weights use float64. Source metadata is stripped from browser payload where
it is only needed for the audit.

## Publication

Network and geometry use stable filenames `<entry>-network.bin.gz` and
`<entry>-geometry.bin.gz`. The network includes `geometry_id`, verified before
lazy geometry assignment; this internal digest is not a URL or cache key.
`routes-config.json` identifies both resources. Copy `web/routing`,
`web/rendering`, `web/ui` and the entry script unchanged, retaining relative
paths. No hashed directories, import rewriting, asset tags or query versions.
The application version in HTML and config must agree. Fetch requests use
HTTP revalidation for mutable config, catalogs, styles and binary data;
script and stylesheet caching is controlled by the HTTP server/browser.
Reload without browser cache after replacing a deployment if necessary.

Library files are served from `vendor/`, using exact npm release tarballs
pinned by SHA-512 in `transport_map/vendor.py`. The generator checks archive
integrity before extracting selected regular files and license notices.
Downloaded packages live in `build/vendor/`; first build requires npm registry
access, but not npm itself. External vector basemap still needs network access.

`site-manifest.json` lists the entry and publication paths, without digests.
Only listed files are staged for GitHub Pages. Stage validates the exact
allowlist, safe nonempty files, JSON syntax and HTML/config application version.
Formatting generated text is allowed; byte equality with source is not required.
The release workflow decodes the published graph and geometry before upload.
Stage does not certify byte integrity or semantic equality with source. Build
into a clean site directory when changing publication layout; no migration of old hashed paths. One writer per site;
stop local serving during rebuild. Reload open tabs after deployment. Stable
URLs do not guarantee atomic updates for cached clients across deployments.

Asset-only refresh requires an existing site with current stable filenames and
binary format; preserves binary bytes and regenerates the manifest. Do not
manually change generated behavior. Acceptance: byte-identical entry and modules
at generation, all relative imports resolve over HTTP, no version queries, fixed
binary names, refresh preserves data, staging accepts reformatted text and rejects
missing files, invalid JSON and version mismatch.

Geometry errors retain the stop-chain fallback. The single-flight loader in
`rendering/deferred-geometry.js` retries on a later demand after a five-second
cooldown, not continuously. Successful loading invalidates cached paint
geometry. Network validation rejects invalid counts, out-of-range varints,
coordinates, stop references, terminal connectors and route edge metadata.
