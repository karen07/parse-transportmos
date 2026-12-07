# Essential development context

## Identity and constraints

Observed baseline: parse-transportmos 0.26.0, Python OSM compiler and static
browser application (native JS modules, Leaflet, MapLibre, Canvas). OSM topology
and estimated speeds/waits, not a timetable or verified public accessibility.
The network is limited by the MKAD polygon plus configured buffer and walking
catchments. See [architecture](components/architecture.md) for component ownership.

Required: preserve exact graph semantics when optimizing; prioritize downloaded
bytes, visible wall time, warm/cold startup, browser memory and correctness,
not Python build duration. Follow the architecture simplicity policy; user
convenience is the objective, not maximum throughput or technical scores. No backend, build bundler or legacy data migration
by default. The source-only release includes tests and small fixtures but not
build/site output, downloaded data, caches or test artifacts. Follow
[agent rules](../../AGENTS.md) for text and line-length constraints.

## Critical contracts

- [Graph](components/graph-model.md): stop ID is an OSM object, not a station name.
  Preserve ordered route runs, PTv2 roles, directed walking edges, actual
  topology and separation of estimated links. Virtual station terminals are
  endpoint-only; they cannot be traversed as street shortcuts. Do not invent
  links or boarding points to suppress diagnostics.
- [Routing](components/routing.md): coordinate snapping is distinct from explicit stop
  selection. Forward origin access, reverse destination access, bounded
  RAPTOR with time/walking Pareto labels and boarded/ridden distinction.
  Generation tokens reject cancelled work; commit complete rounds only.
- [Binary](components/binary-format.md): TMAPBIN1 binary metadata, separate core and deferred geometry; typed
  arrays, exact quantized weights, explicit terminal indexes and sparse
  estimated transfer provenance. Python projection anchors own trusted route
  geometry. No format migration; incompatible data requires a rebuild. Cache
  verified compressed resources by content hash, independently and lazily for
  geometry; Cache Storage failure falls back to network, no offline shell.
- [Rendering](components/rendering.md): presentation cannot change reachability.
  Origin coverage starts independently; later tiers appear progressively in
  geographic rings. Hidden layers do not block completion. Theme/language
  changes preserve camera and selection. URL stores query state, not camera.
- [Build operations](components/build-operations.md): distinguish input
  snapshot hashes, intermediate cache keys and publication structure checks; use the
  current binary format for asset-only refresh. Local pinned libraries and
  external map tiles are separate dependencies.

## Entry points and verification

`build-transport-map.py` -> `transport_map/cli.py#main` -> compiler stages ->
`site_builder.py#build_html` -> `publication.py#write_manifest`.
`web/page.html` -> `boot-loader.js` -> `routes-data-worker.js` and `routes.js`.
The entry module owns UI state and the generation; reachability and coverage
modules own computation, and the coverage renderer owns its own frame queue.
Reusable routing modules do not depend on DOM. `.github/workflows/deploy.yml`
requires a source-only checkout, calls tests, builds all Moscow data and site,
validates and publishes Pages plus release provenance. No generated commit.

Use `tests/run.sh fast` for offline regression in Docker and
`tests/run.sh browser` for Docker Chromium. Native macOS CI runs a separate
WebKit cache restart gate; see the validation owner. Only Docker is required
for local Linux tests. For graph changes rebuild with `--report-json build/audit.json`
and compare identical OSM snapshots. See [validation](components/validation.md) for
scope and known test limitations. A source hash establishes freshness only,
not correctness. See [STATE](STATE.md) for actual test results; Moscow and browser acceptance remain open.

## Development lifecycle

Use INDEX to retrieve task owners and dependencies. Distinguish required
behavior from observed code, proposed changes and unresolved conflicts.
Inspect implementation at the point of change; verify acceptance criteria;
update the same owner, coverage and manifest through docs-sync. Preserve
human-facing README. See [coverage](COVERAGE.md) for outstanding analysis.
