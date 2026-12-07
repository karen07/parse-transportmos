# Build and validation

## Commands

```sh
./build-transport-map.py --help
./build-transport-map.py --report-json build/audit.json
./build-transport-map.py --audit-rail-access build/rail-access.json
python3 -m http.server 8000 --directory site
```

For UI-only updates of a current graph:

```sh
./build-transport-map.py --refresh-web-assets
```

The generator uses regional PBF caches and source/implementation fingerprints.
A clean build can be made by deleting generated `build/` and `site/`; this
requires downloading source data again. Do not do so if existing PBFs are
needed. Cache fingerprints are implementation-specific, not migration versions.

## Required regression scenarios

| Area | Expected behavior |
| --- | --- |
| One-way edge a->b, point inside edge | Forward seeds b; reverse seeds a |
| Exit-only platform | Reachable from platform to street, not in reverse |
| Entry-only platform | Reachable from street to platform, not in reverse |
| Two streets with shared virtual hub | No walking/transfer shortcut through hub |
| Alighting at virtual hub | Its own exit budget is propagated |
| Other source reaches hub with larger budget | No extra exit budget leaks |
| Obstacle-index lookup | Same intersection result as exhaustive segment checks |
| Inferred stop connector | No crossing mapped at-grade obstacle; try next candidate |
| Surface inferred attachment | No ground-to-elevated or underground snap |
| Platform visibility | No inferred obstacle crossing or one-way shortcut |
| Long walking diagonal | Remains indexed and snappable |
| XOR-coded edge weight | Decoded decimeter weight equals original, even for non-chord costs |
| Explicit stop_area | Not overridden by unrelated same-name area |
| Platform with different entry/exit nodes | Choose nearest usable node per direction |
| Conflicting PTv2 roles | No boarding or alighting at paired object |
| Estimated transfer | Preserve sparse provenance; label estimate; no fake polyline |
| Actual mapped platform passage | Retains real directed connectivity |
| Arbitrary point at station coordinates | Snap to street; no free platform entry |
| Explicit stop destination | Exact alighting object and zero final walk |
| Share URL | Correct point/stop identity, language/theme, no camera |
| Disjoint route intervals | Uncovered intermediate edge is not merged |
| Repeated route geometry | No invalid geometry crossing or wrong direction |
| Cancelled RAPTOR round | No partially committed result |
| Final RAPTOR round optimization | Exact baseline evidence, callbacks and pruning counts |
| Hidden route/stop layers | No endless pending profile; show on zoom |
| Map moving during calculation | Cancel stale painting without losing results |
| Boot preview | Network graph not downloaded until opened |
| Lazy geometry failure | Explicit fallback, no crash |
| Binary data round trip | Same stops, routes, anchors, nodes, distances, flags and terminal indexes |
| Metadata codec | Exact numeric/string round trip; reject truncation and invalid tags |
| Wire version change | Reject old magic; full build required |
| UI-only rebuild | Network/geometry bytes unchanged |
| Published modules | All relative imports resolve at unchanged source paths |

Use small controlled graphs to check directional semantics, not only aggregate
counts. Compare JavaScript searches with Python transfer results; verify
reachable sets and distances. Test a full Moscow rebuild when changing OSM
processing, then inspect `rail_directed_access`, `pedestrian.attachment_issues`,
`geometry_distance_rejection_counts`, `extraction_audit` and the before/after
route counts. A reduction in connectivity can be a correction of false paths.
Do not force warning counts to zero or claim an isolated station is repaired
without checking its actual OSM data.

## Release checks

Run Python compilation and JavaScript syntax checks. Validate JSON and YAML,
ASCII rules, generated HTML line lengths, archive members and hashes. Perform
real browser testing of startup, graph load, walking waves, route visibility,
selection, destination, theme, language, geolocation and warm reload. Use the
same settings and device for before/after performance measurement. Separate
CPU time, wall time, transferred compressed bytes and memory estimates.

Source-only archives include the maintained `tests/` code and small input
fixtures. Exclude downloaded datasets, build/site output, Python bytecode,
temporary fixtures, `tests/.artifacts/` and `.git/`. No full browser or real
OSM verification may be claimed from syntax checks or small fixtures alone.

## Automated checks

```sh
tests/run.sh fast     # Docker: Python, Node.js 22 and pyosmium
tests/run.sh browser  # Docker: Chromium and real fixture site
tests/run.sh          # Both stages
```

Both modes require only Docker on the host. The first image build needs network
access for base images and dependencies; subsequent builds reuse Docker layers.
The fast container runs with a read-only source mount and writes temporary
fixtures outside the checkout. Its regression run needs no network.

The fast suite uses deterministic graph cases, the actual Python compiler and
JS worker decoder, and malformed inputs. Vendor output is substituted only
for the offline publication fixture; this fixture is never served to a browser.
`tests/validate-site.cjs` also executes the published boot script with a minimal
DOM stub for desktop/mobile Safari, Chrome, Chrome iOS, Firefox, Firefox iOS
and Edge. Checks advisory visibility and unchanged single-start behavior;
this is not a browser layout or performance test.
The browser suite downloads the pinned real libraries, serves the generated
site over HTTP and exercises real Chromium, Workers, ES modules, Leaflet and
MapLibre. A local GeoJSON basemap fixture avoids dependence on the live tile
service. Browser logs, screenshots and HTML on failure go to `tests/.artifacts/`.
GitHub Actions runs both Linux suites and the native macOS WebKit job on
push, PR and before a release deployment.
The release builds from source, then validates and decodes the actual staged dataset.
WebKit cache smoke exercises both real Workers twice over loopback HTTP;
the cold pass verifies one download and successful verified decode per resource.
The warm pass requires actual Worker cache hits (including gzip SHA-256
verification) and successful decode after browser restart, with binary HTTP downloads
blocked at the server and no additional binary requests.
Chromium E2E also checks both cache hits on reload. These are CI tests, not
physical iOS acceptance.

## Reproducibility

`build/build-manifest.json` records the full graph build: source URLs, local
input filenames, sizes and SHA-256 hashes, generator module digests, Python
and osmium versions and effective options.
Regional PBF merge and extract cache keys use content and implementation
fingerprints. Keep the exact input files if an identical snapshot is needed;
a later download may contain new OSM edits. An asset-only refresh leaves the
full-build provenance record intact. No manifest claims
bit-identical output across untested Python/osmium versions.

## Differential and property checks

The fast suite runs the production `routing/raptor.js` against an independent
Python exhaustive whole-ride enumerator on 1,001 deterministic small cases,
including mixed route orders, transfer limits, stop roles, unreachable edges
and multiple initial boardings. The synthetic driver supplies edge costs and
boarding options; it does not verify real OSM mapping, terminal continuation,
UI orchestration or global optimality when label caps discard candidates.
Walking uses 200 seeded random directed graphs checked by Bellman-Ford in both
directions with terminal restrictions and bounded budgets. Decoder tests
reject deterministic truncation and malformed section metadata; arbitrary
bit flips may still encode a valid graph and are not all required to fail.

Compare reports using stable OSM IDs rather than generated vertex indexes:

```sh
python3 tests/audit-compare.py old-audit.json build/audit.json
python3 tests/audit-compare.py old-audit.json build/audit.json --fail-on-new
```

Disappeared issues are not automatically repairs: an object may be missing
from the newer dataset. The optional failure gate flags new IDs or changed
statuses for review, not necessarily regressions. Compare identical PBF
snapshots when attributing changes to code.

The optional synthetic CPU benchmark prints median and p95 after warmup:

```sh
node --experimental-default-type=module tests/benchmark.mjs build/benchmark.json
```

Use the same machine and Node version for comparisons. This measures the
round engine and synthetic setup, not a full browser or Moscow workload.
No absolute timing gate is enforced on heterogeneous CI runners.

Columnar stream encoding preserves the order and values of all decoded arrays.
A full rebuild is required when changing the binary contract; UI-only refresh
rejects outdated formats before modifying assets.

The fast image installs pyosmium 4.x and checks its import at build time.
The real OSM parser fixture runs in the same fast suite locally and in CI.
Direct execution of the inner script outside Docker can skip the parser test
if pyosmium is unavailable.
Obstacle intersection tests and station attachment tests still run offline.

For startup measurement on a locally generated site, use the matching source
checkout and the same Node version and host for each release:

```sh
node --expose-gc --experimental-default-type=module \
    tests/benchmark-startup.mjs site build/startup.json
```

This measures gzip decode, CSR construction and walking-grid initialization
with two warmups and ten measured runs. It excludes HTTP, browser scheduling,
map tiles and actual paint. Do not treat these CPU timings as browser E2E.

See [build operations](build-operations.md) for exact
cache keys and operational caveats. `tests/test_cache_contract.py` exercises
content changes with identical file stamps, graph weights/directions/hints,
corrupt cache and PBF outputs, and facility evidence and entrance conflicts.
PBF merge/extract tests mock the parser; they verify cache decisions only.
`tests/model.mjs` checks finite-cap counters independently of Pareto rejection.

## Simplicity regression (0.18.2)

`tests/coverage-wave.mjs` directly imports the production coverage engine with
fixture graph data and stubbed UI callbacks. Check tier order, terminal
restrictions, partial origin intervals, cancellation and buffer reuse. It is
not a browser render test. `test_osm_quality.py` verifies private footways follow normal
access rules even for the former station allowlist.

Performance acceptance: compare identical graph, settings, device and browser
against the prior release. Include first visible coverage and final paint time;
see the architecture simplicity policy. Node wave CPU time is a microbenchmark,
not an end-to-end interaction measure.

## Stable publication paths (0.18.3)

`tests/test_model.py#test_clean_build_refresh_stage_and_corruption` verifies
fixed data names, byte-identical modules and entry, no asset version queries,
recursive HTTP import resolution under a subpath, refresh byte preservation,
source/manifest validation and corruption rejection. Vendor files are
substituted only for offline tests. Browser and full OSM acceptance remain open.

Home Screen installation: check the manifest, relative launch URL, icons and
HTML metadata in the publication fixture and verify that a missing manifest
or invalid launch configuration is rejected. Manual iPhone acceptance: install
from Safari, launch from the Home Screen, check absence of browser chrome,
portrait/landscape safe areas, light/dark theme, geolocation and routing.
The automated fixture does not establish physical iOS acceptance.

## Client boundary regression (0.19.0)

`tests/client-flow.mjs` checks sync/async round reuse, cancelled incomplete
rounds, coverage tier order, Canvas composite order, zoom invalidation and
coalesced viewport scheduling with stubbed map and Canvas calls. The actual
RAPTOR differential driver also checks complete evidence from the shared
controller against direct round expansion.

Release verification used the prior source archive as comparison baseline.
The old archived Moscow graph (1,789,498 nodes, 2,111,210 edges) was decoded
and supplied to both coverage engines with the same synthetic stop sources,
400 m budget and no terminal annotations (old data format). Six runs per
engine, alternating order, produced identical remaining and settled array
SHA-256 values and 1,733,492 settled vertices summed across four tiers.
Node median CPU: old 797.78 ms, new 814.62 ms (+2.1%); wall: old 936.74 ms,
new 890.47 ms (-4.9%). These are isolated coverage measurements, not browser
latency or proof of improved Safari performance.

Separate actual Chromium 144 Canvas comparison with stubbed map projection
used three crossing edges, a partial origin interval, progressive tier
notifications, dark/light and zoom 10.2/15.5 plus redraw. All 12 PNG data URLs
matched the previous renderer. This is a small-scene comparison, not a full
map or browser integration test. HTTP browser navigation was blocked by the
environment and pinned vendor download could not resolve its registry host.
Full browser E2E and current Moscow build remain unverified.

Preview checks: compare boarding index rows with the original route scan,
spatial index before/after structured cloning and walking distances against
Bellman-Ford. Actual WebGL raster output and full browser routing remain
acceptance gates, along with Moscow workload profiling.

## 0.21.0 runtime topology and Worker

Compact graph tests compare original forward/reverse rows, weights, bounded
paths, multi-source coverage and station terminals. The real Node worker
fixture exercises network loading, walking, RAPTOR evidence, paths, coverage
and cancellation. On a saved Moscow network, 1,790,169 original vertices and
4,215,431 directed arcs become 1,081,728 explicit rows and 2,798,549 explicit
arcs plus chain records. All original forward/reverse rows and 100 bounded
walking searches matched the original topology. Original geometry is retained.
These are representation and equivalence measurements, not end-to-end speed
benchmarks or a new OSM compilation. No actual WebGL2 context or HTTP browser
navigation was available. GPU output, Safari, Docker and full Moscow rebuild
remain acceptance gates.

## 0.22.0 responsiveness

Verify streamed evidence equality, round order and cancellation with the real
Worker fixture. Verify viewport reuse and invalidation with renderer tests.
Compare identical coordinates, modes, zoom, viewport and travel budget with
0.21.0; inspect tier milestones, Worker phases and long-task durations. No
speedup is assumed until measured in the target browser.

## 0.23.0 station entrances

Regression cases cover existing mapped access plus missing station doors,
independent platform and entrance candidate lists, directed entrance roles,
known internal one-way paths, disconnected doors, street-only connectivity,
long estimated links and terminal-only transfer semantics. Rebuild walking
and transfers to apply the policy; TMAPBIN1 remains unchanged. Inspect
`station_entrance_audit` in `--report-json` output. Mapped status describes
internal graph connectivity, not a verified platform-to-door travel time.
Full Moscow compilation, pyosmium parser and browser acceptance remain open.

## 0.24.0 bounded rendering and interval estimates

Check interval parsing, agreement across directions, binary/Worker metadata and shared waiting-time
policy. Check chunk boundaries and queue reset, and retain the renderer flow
regression. Startup benchmark measures decode, validation and compact CSR,
then the production spatial grid. Compare saved browser profiles only with
matching settings, graph, camera zoom and renderer. Browser performance and
actual GPU output are acceptance requirements, not inferred from unit tests.

## 0.25.0 final RAPTOR round

`tests/raptor-final-round.mjs` compares exact evidence paths, callback order
and pruning counts for all three rounds against a v0.24.0 trace. The dense
fixture includes competing labels, role restrictions and estimated transfers.
A local paired Node.js 22.16.0 benchmark of the same fixture gave a final-round
median of 18.48 ms before and 12.94 ms after (10 measured runs per version,
4 warmups, alternating order, callbacks recorded). This is not a Moscow or
browser speed measurement; compare the same origin and settings in the
production profile. No data rebuild is required.

## Test execution environment and artifacts

`tests/Dockerfile.fast` installs Python, Node.js 22 and pyosmium 4.x. The
fast runner mounts the project read-only and uses a temporary fixture with
substituted vendor assets. `tests/Dockerfile.browser` uses real pinned libraries
and a local HTTP server with a deterministic GeoJSON basemap. Browser logs
and failures are written to `tests/.artifacts/`. Neither fixture needs the
full regional PBF. The OSM parser fixture needs pyosmium; obstacle tests
are independent. No timing gate is enabled by default.

See `tests/fast.sh` for the actual inner test commands, `tests/run.sh` for
Docker dispatch, and `.github/workflows/test.yml` for CI.

## 0.26.0 binary cache and source-only release

`tests/binary-cache.cjs` runs the production cache loader with Node Web Crypto,
Response and mocked Cache Storage/fetch: cache miss/hit, delayed commit,
independent replacement, bounded slots, incorrect deployment, corruption,
transparent raw HTTP body and unavailable/quota-denied storage. The publication
fixture verifies identity regeneration on refresh, rejection of wrong config
hash, CI metadata fields and all final SHA256SUMS entries. See STATE for actual
execution; the full GitHub Actions run and WebKit tests were not run locally.

### WebKit persistent profile regression

Required for this change: run WebKit cache acceptance as a separate mandatory
macOS 26 ARM64 job, with native Playwright Python 1.62.0 and its matching
WebKit browser. Keep Chromium E2E and the fast suite on Ubuntu/Docker; release
publication depends on all three jobs through the reusable test workflow.
Use `python tests/browser.py --engine webkit --artifacts tests/.artifacts`
with the repository root on PYTHONPATH. No real iPhone is emulated by this
cache-only test. A physical installed PWA check remains separate.

Use a fresh disk-backed profile and a single loopback HTTP origin. On the
cold pass require exactly one hash-qualified request per binary, nonempty
verified decoded data and no cache hits. Close the entire persistent context
(which closes its browser), block binary GETs with HTTP 503, and launch a new
WebKit browser using the same profile and origin. Require READING CACHE from
both fresh Workers, nonempty decoded data and no new binary HTTP requests.
READING CACHE is emitted only after cache.match, header and compressed
SHA-256 checks in the production Worker. Do not query Window cache.keys:
user CI logs showed inconsistent enumeration on both cold and warm passes.
Log both passes and browser console, including cache read/write warnings.
Real cache failure, unexpected download, corrupt data or decode failure must
fail; no retry or skip. A pass establishes reuse across browser processes on
macOS, not immunity to eviction or actual iOS PWA persistence.
Playwright #41618 / #41701 motivated the disk-backed profile and 1.62 upgrade;
root cause of earlier Linux enumeration failures remains unknown.
