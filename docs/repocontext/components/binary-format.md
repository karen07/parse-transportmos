# Binary resources and publication

## Envelope

`TMAPBIN1` (8 ASCII bytes, wire version 1), unsigned uint32 little-endian
metadata length, binary metadata, then raw binary sections in `binary_sections`
order. Each descriptor gives group name, field name and byte length. The whole
resource is gzip compressed. Core and deferred geometry share this envelope;
walking and transfer streams remain specialized rather than forcing one graph
representation on both. There is no legacy reader or migration.

### Metadata codec

The metadata starts with a varint string count and then each string as varint
UTF-8 byte length followed by its bytes. Strings are unique and ordered by
frequency (descending), then lexicographically by Unicode code point. All map
keys and string values refer to zero-based dictionary indexes. One tagged root
map follows. Tags are one byte; `u` means unsigned uint32 varint and `s` means
ZigZag int32 varint. Lengths and counts are `u`.

| Tag | Value encoding |
| --- | --- |
| 0, 1, 2 | null, false, true |
| 3, 4 | u, s |
| 5 | IEEE 754 finite float64, little-endian |
| 6 | string index u |
| 7 | count, then tagged values |
| 8 | count, then (key index u, tagged value) pairs |
| 9 | count, then u values (integer array) |
| 10 | count, then string indexes u |
| 11 | count, one-byte exponent 1..7, then s values divided by 10^exponent |
| 12 | one-byte exponent 1..7, then s divided by 10^exponent |

Decimal encoding is allowed only when decoding reproduces the original numeric
value exactly; otherwise use float64. Integers must be JS-safe. No stop IDs,
route roles, access flags or provenance are removed by the codec. The existing
zero-based stop indexes are shared by route directions and transfer CSR rows;
walking node indexes remain a separate namespace. Map and array order is
preserved (subject to JavaScript property enumeration). Decode rejects invalid
UTF-8, dictionary references, duplicate keys, tags, lengths, non-finite numbers,
metadata nesting beyond 64 levels and trailing bytes. The section directory
must contain exactly the expected streams for the resource kind. Asset refresh
rejects old wire versions; full build is required.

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

The optional `boarding_index` is a per-stop flat list of triples: index into
`stop.routes`, direction index within that route, and stop position. It preserves
route/direction/position order and excludes exit-only and no-access roles. Old
TMAPBIN1 resources without the index remain usable for an asset-only refresh.

## Publication

Network and geometry use stable filenames `<entry>-network.bin.gz` and
`<entry>-geometry.bin.gz`. The network includes `geometry_id`, verified before
lazy geometry assignment; this internal digest is not a URL or cache key.
`routes-config.json` identifies both resources. Copy `web/routing`,
`web/rendering`, `web/ui` and the entry script unchanged, retaining relative
paths. No hashed directories, import rewriting or asset tags. Binary HTTP requests use content-hash queries.
The application version in HTML and config must agree. Fetch requests use
HTTP revalidation for mutable config, catalogs and styles; binary data uses the cache contract below;
script and stylesheet caching is controlled by the HTTP server/browser.
Reload without browser cache after replacing a deployment if necessary.

Library files are served from `vendor/`, using exact npm release tarballs
pinned by SHA-512 in `transport_map/vendor.py`. The generator checks archive
integrity before extracting selected regular files and license notices.
Downloaded packages live in `build/vendor/`; first build requires npm registry
access, but not npm itself. External vector basemap still needs network access.

The generated `manifest.webmanifest` is a separate Web App Manifest for Home
Screen installation. Its relative scope and start URL use the site directory;
identity defaults to the resolved start URL, which opens the generated entry
without a saved query. Publish it
with the Apple touch icon and 192/512-pixel app icons. No service worker is introduced. Binary Cache Storage does not cache the app shell or external tiles.

`site-manifest.json` lists the entry and publication paths, without digests.
Only listed files are staged for GitHub Pages. Stage validates the exact
allowlist, safe nonempty files, JSON syntax and HTML/config application version.
Formatting generated text is allowed; byte equality with source is not required.
The release workflow decodes the published graph and geometry before upload.
Stage verifies the two binary content identities; it does not certify semantic equality with source. Build
into a clean site directory when changing publication layout; no migration of old hashed paths. One writer per site;
stop local serving during rebuild. Reload open tabs after deployment. Stable
URLs do not guarantee atomic updates for cached clients across deployments.

Asset-only refresh requires an existing site with current stable filenames and
binary format; preserves binary bytes and regenerates the manifest. Do not
manually change generated behavior. Acceptance: byte-identical entry and modules
at generation, all relative imports resolve over HTTP, fixed
binary names, refresh preserves data, staging accepts reformatted text and rejects
missing files, invalid JSON and version mismatch.

Geometry errors retain the stop-chain fallback. The single-flight loader in
`rendering/deferred-geometry.js` retries on a later demand after a five-second
cooldown, not continuously. Successful loading invalidates cached paint
geometry. Network validation rejects invalid counts, out-of-range varints,
coordinates, stop references, terminal connectors and route edge metadata.

The data Worker also builds the pedestrian spatial grid during startup and
transfers its dense CSR buffers with the graph. Import or grid construction
failures leave the existing cooperative UI-thread grid builder available.
The Worker persists for walking, RAPTOR and coverage queries, keeping compact
query topology while transferring original geometry to the UI. Wire bytes
remain compatible; the compact topology is derived at startup.

## HTTP fetch and installation identity (v0.26.0)

`web/routes-data-worker.js#self.onmessage` receives `url`, `geometryOnly`
and `engineConfig`, plus `identity` for binary content. On a network miss it fetches with HTTP revalidation and the compressed hash query, checks
HTTP success, reads stream chunks (or arrayBuffer fallback), emits progress
at most every 75 ms plus a final update, and rejects length mismatch when
Content-Length is meaningful. Content-Encoding disables that denominator.
It concatenates chunks, decodes the resource and returns geometry directly
when geometryOnly is set. Network requests validate the decoded network,
build CSR, attempt compact topology and grid, then create the persistent
engine when engineConfig has positive walk_speed. Compact/grid/engine
failures have fallback paths; outer errors return a type:error message.
Binary Cache Storage is separate from in-memory routing caches. See `tests/validate-site.cjs`, `tests/engine-worker.mjs`.

`transport_map/site_builder.py#build_html` writes a relative `start_url`
(quoted entry filename), scope `./`, display `standalone`, white theme and
background colors, 192/512 PNG icons and no explicit id. Assets are copied
from `assets/`; those source files must remain even in a source-only archive.
`publication.py#stage_publication` checks the entry, scope, display and both
icon references before copying. The generated index.html is a staging alias,
not a second canonical application entry. Actual iPhone installation is
unverified in this pass.

## Persistent binary cache (required for v0.26.0)

- Config contains `data_identity` and `geometry_identity`, each with `sha256`
  (gzip bytes), `raw_sha256` (decompressed bytes). The generator computes both
  from the published resource, including on asset refresh. Stage verifies both.
- Worker uses Cache Storage `transport-map-binary-v1`, canonical absolute URL
  without query/fragment as the per-resource slot. Cache hits require matching
  identity header and SHA-256 of actual compressed bytes. Store only verified
  gzip bytes; raw bytes from HTTP transparent decompression are verified against
  raw_sha256 but not persisted. No dependency on an application version.
- On miss, request stable URL with `sha256` query and `cache: no-cache`.
  Reject identity mismatch rather than mixing deployments. Without Web Crypto
  fall back to ordinary network decode without persistent caching. Cache
  API failures, quota denial and eviction are not fatal; use the network.
- Write only after successful decode and resource validation. One slot per
  URL replaces old content after success; concurrent tabs can replace each
  other's slots but cannot consume wrong content. Old open tabs may need reload
  if their resource version no longer exists on the server. Geometry remains
  lazy and `geometry_id` still protects the network/geometry pairing.
- In standalone mode request persistent storage best-effort if available.
  HTTPS (or localhost) required for storage APIs. No full offline startup or
  basemap tile guarantee. Cache may be evicted by the browser.
- Acceptance: second load with same identity does not fetch binary bytes;
  independent update fetches only changed resource; corrupt cache, storage
  errors and raw HTTP decoding handled; stage rejects wrong hashes.
