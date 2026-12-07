# Architecture and requirements

## Purpose

Explore possible public transport journeys and pedestrian reachability within
Moscow and the configured MKAD buffer. OSM is the topology source, not a live
schedule. Results are estimates and must not be represented as actual arrival
predictions or verified station accessibility.

The application is a static website. All interactive routing is client-side;
no routing backend, API key or user account is required. The map tiles still require network access. Browser libraries are published
locally from integrity-pinned distributions. Build latency is not a
product priority. Evaluate optimizations against downloaded bytes, cold and
warm load, wall time to visible results, memory, and correctness.

## Data flow and ownership

1. `osm_sources.py`: download and merge regional PBFs; extract transit relations.
1. `transport.py`, `area.py`, `transport_index.py`: normalize relations, clip to
   the configured region, assign stop and direction IDs and compute ride lengths.
1. `walking.py`, `pedestrian.py`, `station_osm.py`, `station_access.py`: construct
   directed pedestrian topology and attach transit stops.
1. `transfers.py`: compute bounded directed stop-to-stop walking transfers.
1. `diagnostics.py`, `cli.py`: validate, audit, orchestrate and report.
1. `site_builder.py`, `vendor.py`, `publication.py`: pack resources, vendor pinned
   libraries, validate and stage an exact publication.
1. `web/routes-data-worker.js`: fetch, inflate, validate and decode data, build
   compact walking topology and spatial grid. Retain the query engine and
   transfer drawing geometry and spatial buffers to the application.
1. `web/boot-loader.js`: display splash, initialize network loading and start
   the ES module entry point only when preview mode permits it.
1. `web/routes.js`: coordinate selection, controls, route/stop layers, itinerary
   UI and generation cancellation. Delegate coverage and RAPTOR round lifetime.

Python creates the model once; static data is not recomputed unnecessarily by
clients. No loss of topology or geometry is allowed merely to save bytes.
Derived indexes may be rebuilt from compact data when sending them costs more.

## Client modules

| Source module | Responsibility |
| --- | --- |
| `ui/share-state.js` | Pure URL state parsing and writing |
| `ui/location.js` | Cancellable one-shot geolocation |
| `routing/cache.js` | Bounded LRU primitives |
| `routing/heap.js` | Typed min-heap |
| `routing/compact-graph.js` | Compact chain topology and arc access |
| `routing/walking-csr.js` | Lazy local fallback adjacency |
| `routing/engine-worker.js` | Persistent query service |
| `routing/engine-client.js`, `engine-wire.js` | Query lifetime and evidence transport |
| `routing/legs.js` | Stable direction identity and leg endpoints |
| `routing/walking.js` | Spatial grid, snap, forward/reverse Dijkstra, paths |
| `routing/continuations.js` | Strict/estimated direction continuation policy |
| `routing/metrics.js` | Distance, speed, boarding and travel-time metrics |
| `routing/raptor.js` | UI-independent ride rounds and transfer expansion |
| `routing/reachability.js` | Shared sync/async round loop and complete-round cache |
| `routing/coverage.js` | Multi-source walking coverage and serialized tier jobs |
| `rendering/coverage.js` | Coverage viewport, masks and one frame scheduler |
| `rendering/edge-queue.js` | Chunked Uint32 coverage edge queue |
| `routing/itinerary-order.js` | Presentation itinerary ordering |
| `routing/raptor-labels.js` | Bounded labels, dominance and path pruning |
| `rendering/detail.js` | Zoom interpolation and grid ring traversal |
| `rendering/geometry.js` | Projection-based route shapes and trip lines |
| `rendering/deferred-geometry.js` | Single-flight lazy geometry and retry state |

Factories take explicit graph data and policy parameters. They do not read the
DOM or mutable application globals. The application owns the lifetime of a
calculation and decides when to paint. The worker remains a classic worker;
boot and localization scripts remain classic scripts. The map application is
an ES module. No package manager or bundler is required.

The walking coverage engine owns graph traversal and the completed tier result.
The coverage renderer owns viewport, Canvas masks and pending paint work. The
app passes a run token, graph sources and completed tiers across the boundary.
The engine has no DOM, map or profiler dependency; the renderer never computes
reachability. Keep RAPTOR, trip selection, route/stop layers and boot behavior
unchanged in this redesign. Do not duplicate the full graph in a second worker
without measuring memory, itinerary latency and cancellation first.

## Authoritative contracts

- Graph semantics and OSM interpretation: [graph-model.md](graph-model.md).
- Search rules and cache lifetime: [routing.md](routing.md).
- Serialized bytes and publication: [binary-format.md](binary-format.md).
- Interaction and visual behavior: [rendering.md](rendering.md).
- Verification and release procedure: [validation.md](validation.md).

## Simplicity policy (required)

User-visible convenience and correctness take precedence over technical scores.
Prefer the simplest implementation meeting measured user-facing needs. Do not
add speculative abstractions, compatibility paths, station-specific exceptions,
or optimizations without a demonstrated bottleneck. Remove superseded paths.
A small regression (target at most 5% on representative end-to-end workloads)
is acceptable for meaningful simplification, never for incorrect results or
unresponsive interaction. This is a measurement target, not a verified SLA.
Keep existing compact arrays, bounded caches and binary encoding while they
provide material benefit. Additional graph or rendering optimizations require measured user benefit.

## From click to pixels (0.22.0)

1. `routes.js#scheduleRender` captures the generation and snaps the origin.
1. `routing/coverage.js` begins the small origin tier; `routing/walking.js`
   finds boarding stops. The same compact directed topology serves both searches.
1. `routing/reachability.js` builds or reuses RAPTOR rounds. Each evidence
   event adds an alighting node and remaining budget to the coverage engine.
1. Closing a round schedules one heap traversal in the coverage engine. A
   completed tier notifies the renderer; the app may continue the next round.
1. `rendering/coverage.js` reads completed arrays, scans visible graph edges
   in geographic rings, paints opaque masks and composites the output.
1. The app observes engine and layer readiness, then publishes the final timing.

No new runtime dependencies. The persistent data Worker owns query topology;
geometry and completed coverage arrays transfer to the UI. Route metadata
and transfers are shared by value with the UI for presentation and fallback.
Local fallback builds its own adjacency only when required.

## 0.26.0 release and browser storage boundary

Required: official Pages builds use source-only Git checkout and CI tests;
no generated site commits. Browser Cache Storage holds the two compressed
binary resources independently; no Service Worker or routing backend.
See [build operations](build-operations.md) and [binary format](binary-format.md).
