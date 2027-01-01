# Directed transport and pedestrian graph

## Identity and transport topology

A stop is an OSM boarding/alighting object, not necessarily a physical station.
Several stops can represent different platforms or directions of one station.
Route direction identity includes the route key, relation ID and clipped
variant. Route children retain their own supported transport type; incompatible
parents are not authoritative. Multiple compatible parents are ambiguous and
the direction remains independent. Missing ordered stop members break the
sequence rather than create an invented connection. Region clipping cannot
rejoin excluded runs. Do not synthesize boarding stops for express services.

`transport_index.py` is responsible for ride distances. Mapped geometry is
preferred; suspect geometry uses an estimate with a recorded rejection reason.
Sequence matching considers repeated portions and order for surface routes.
Selected projection anchors are the single source for trusted ride geometry.
`strict` is the default terminal continuity policy; an explicit optional
estimated policy is not proof of a same-vehicle continuation.

## Pedestrian edges

Node positions use projected meters relative to the network origin. An edge is
`[a, b, meters, flag]`. Flags 0 and 1 are bidirectional; 2 is a to b; 3 is b to a.
Flag 5 is a bidirectional stop connector. Flags 11, 12 and 13 encode
bidirectional, a to b, and b to a station/estimated connections respectively.
Flags 5 and >=10 are excluded from street snapping and coverage drawing.
Their use in routing does not prove physical public access.

All endpoints must exist, weights must be finite and nonnegative, and flags
must be recognized. Stop attachment is a valid node index or -1. Preserve
one-way restrictions in every search and in transfer preprocessing.

## Virtual station terminals

Virtual boarding hubs created by `add_station_access_links` and
`add_station_facility_fallback` are explicitly listed in `walking.terminal_nodes`.
Do not infer terminal identity from the edge flag: other station geometry uses
flags 11-13 as well. A terminal is a stop attachment and has only station
connectors, never a terminal-to-terminal edge.

A pedestrian search may reach a terminal as its destination. It may start at a
terminal only when explicitly originating at a stop (e.g. after alighting).
It MUST NOT traverse an intermediate terminal and leave it for another street.
This rule applies to forward/reverse searches, offline transfers, street access
audit and both coverage implementations. In a multi-source coverage wave, each
explicit alighting source can emit its own initial budget through its permitted
exit edges; reaching that hub with a larger budget from another source cannot
increase the budget emitted by the hub.

Example: two streets A and B connect only through estimated boarding hub H.
A -> H and H -> B are valid endpoint walks; A -> H -> B is not a street walk.
An actual mapped passage between A and B remains usable. This distinction is
required even if both connectors are bidirectional.

## Station attachment policy

Preserve an existing reachable mapped attachment, including when extra
entrances require an endpoint-only hub. Exact stop_area membership supersedes name-only matches to other areas. Select the
nearest reachable vertex of the selected platform separately for entry and exit.
Contradictory paired PTv2 roles grant neither boarding nor alighting; through
travel remains possible. A contradictory entrance tag and relation role grants
neither direction, even if a duplicate unrestricted member exists. Inferred surface stops cannot snap to rail platforms or non-surface paths.
Known nonzero source levels require mapped topology, including stop ways.
Ground-level covered ways may anchor surface stops but are not outdoor street
anchors. Unknown levels do not authorize an inferred link to an explicitly
nonzero platform level. Inferred ground-platform interior links obey mapped
obstacles. A directed platform perimeter does not authorize bidirectional
interior shortcuts. A coincident but distinct stub is not a connected vertex
unless an actual edge exists.
Prefer exact
OSM platform membership over ambiguous nearby geometry. Evaluate access roles,
levels and actual graph connectivity. Building-boundary entrances can be used
when the building belongs to the relevant stop_area. Inferred stop, platform and entrance links must not cross mapped at-grade
rail tracks, physical fences/walls or water boundaries/centerlines. This rule
never removes actual mapped paths or shared OSM topology. Long obstacle and walking segments must remain indexed. Explicit lifecycle flags exclude inactive
route relations even when a parent advertises an active service. Nonzero-level entrances require
existing topology. A named station point fallback requires a reachable outdoor anchor;
see the observed identity policy and conflict below. It remains estimated. Do not force
all stops to connect or add station-specific exceptions merely to clear warnings.

`rail_directed_access` independently checks street-to-stop and stop-to-street
reachability under terminal semantics. Its statuses are `both_directions`,
`entry_only`, `exit_only`, `isolated`, `unattached`. Weak component metrics are
only diagnostic and may include virtual connectivity. Neither audit proves
physical public access. Candidate IDs and rejection reasons are build-only.

## Transfer provenance and limitations

Offline transfer CSR stores directed distances in centimeters. Mapped walking
paths take precedence over organizational `stop_area_group` estimates. An
estimate does not add street edges. Sparse CSR metadata identifies organizational estimate arcs; real graph paths
always take precedence. The itinerary labels estimates and does not draw
a fictitious walking polyline for them. Missing or incomplete obstacle data,
platforms, water interiors and level ambiguity remain data-quality risks.
The terminal rule prevents virtual hubs from acting as street shortcuts; it
does not validate all other inferred connectors or interchange hints.

## Compiler evidence and rejection policy

Observed implementation anchors: `transport.py#choose_route_master`,
`#resolved_route_member_runs`, `#build_transport_data`; `area.py#clip_transport_features`.
Clipping keeps only consecutive runs of >=2 in-region stops; clipped runs are
marked incomplete; remove stops unused by surviving routes. Geometry is clipped
separately. The retained extraction audit counts relation IDs with surviving
runs, not proof that missing members fall within the catchment. MKAD accepts
one Polygon exterior ring from a FeatureCollection, Feature or geometry;
`MKADRegion` uses projected meters, cached 800 m tiles and 2 km edge buckets.

`transport_index.py#conservative_geometry_edge_lengths` builds a shared distance
axis over LineString/MultiLineString segments. Gaps >80 m split components.
Candidate snap thresholds: 100 m surface, 150 m rail. At most 12 candidates per
stop, within 15 m of nearest projection; nearby positions within 10 m on the
same component are deduplicated. Reject non-forward projection, distinct
components, chord \<25 m, distance \<0.98*chord or >max(4*chord,chord+300 m).
Surface DP may recover rejected edges, preserving already accepted distances
within max(10 m, 5% of old length); choose the new sequence only if it
reduces rejected edge count. Rejected edge uses estimate; anchors are serialized only
as the shared geometry contract specifies. Tests: `tests/test_model.py#test_loop_geometry`.

Walking build (`pedestrian.py#build_pedestrian_graph`) collects nodes in the
union of stop catchments: max UI walk 15 min times configured speed plus
130 m margin; topology uses shared OSM nodes, not geometric intersections.
`walking.py#is_walkable_way` checks foot/access restrictions, motorroad,
waterway, area, motorway and trunk explicit foot permission; contradictory
oneway:foot and directional foot restrictions reject an unusable way.
No station-specific access overrides. Private ways require explicit permitted
foot access under the normal walking policy.

Offline transfers (`transfers.py#build_walk_transfers`) use directed CSR and
bounded shortest paths from stop nodes; same-node stops share access. Merge
organizational estimates only for missing targets, finite positive distance,
valid distinct endpoints. `merge_interchange_hints` itself does not enforce
the radius; consumers must still enforce their walking budget. A sparse arc
index marks organizational estimates; it does not certify every other path
as physically mapped because ordinary paths can include inferred connectors.
See `tests/test_osm_quality.py` for level, obstacle, platform and estimate checks.

## Station cost and evidence limits

`station_access.py#add_station_access_links` evaluates every associated entrance,
including when the boarding node already has both street directions. A known
internal path from a usable mapped boarding anchor takes precedence over an
estimated connector. Internal evidence uses the pre-hub graph without outdoor
street edges; traversal stops at exterior street anchors other than its root.
A weak internal connection without a permitted directed path does not authorize
an estimated reverse passage. Ordinary mapped paths remain intact. If additional
usable entrances need estimates, create an endpoint-only hub and link its exact
existing boarding node with a zero-cost identity connector in the previously
reachable directions. A fully mapped stop without new links needs no hub.
For other usable entrance/platform candidates, intersect roles with directed
street reachability. Estimated hub cost = round(max(100,chord+50),1) meters;
there is no cap that could make a long link shorter than its chord.
Entry and exit are evaluated independently, not assumed symmetric. Mapped
stairs, corridors and platform geometry retain their graph weights. Separate
vertical travel times and verified entrance-to-platform timing are unavailable;
the graph still uses planar walking distances and an estimated access penalty.
`station_entrance_audit` is build-only, with per-stop and per-entrance directional
status, estimated weights, and aggregate counts. Association is not proof of
physical public access.
`match_station_facility_anchors`: mcc/mcd/train only, ground-level same canonical
name within 30 m; a unique explicit facility member may extend to 150 m;
reject two candidates within 5 m of each other in distance. Facility fallback
only for unattached stops, exactly one usable anchor with both directions;
cost max(180,chord+120) m. It creates a terminal, not a street path.
Name/distance-only fallback remains an estimate, not proof of station identity.
Distinguish explicit-area and name-only evidence in build audit source labels.
Multiple explicit facility candidates are ambiguous; do not fall back to a
name-only choice in that case.

`station_interchange_hints`: between distinct member stop_areas of a
stop_area_group, \<=350 m chord; both directions, min duplicate penalty
max(220,chord+120) m. Stops without a walk_node are eligible. Street attachment is not required. This is a transfer estimate, not street connectivity.

## Compact runtime walking topology

After binary validation and CSR construction, the data Worker may replace the
CSR rows of bidirectionally traversable degree-two interior nodes by ordered
chain records. Stops, virtual terminals, directed/unequal arcs, isolated cycles
and short chains remain explicit. Original vertex and edge IDs, geometry and
Float32 CSR arc weights are preserved; a chain is not a straight-line edge.
A compact arc reader exposes the original neighbors in both directions, even
for a query seeded inside a chain. Walking search can bypass heap operations
through these interiors; coverage continues to settle each original vertex.
Reverse adjacency shares chain storage and transposes only the explicit arcs.
Keep the original CSR if the compact representation is not smaller. The wire
format does not change; contraction is a runtime topology optimization.
