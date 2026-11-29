# Checkpoint: v0.25.0 final RAPTOR round

Baseline: v0.24.0-flat. Optimize only round index 2: reuse immutable
completed-leg evidence keys, avoid temporary leg arrays, and fast-path
empty or dominated singleton onboard buckets and new evidence buckets.
Keep path alternatives, queue order, dominance tolerances, caps, callback
order and complete-round cache behavior. No graph/wire or rendering change.
VERIFY: inner fast suite passed on Node.js 22.16.0 (42/43 Python tests;
pyosmium unavailable), including JS/Worker and new exact v0.24.0 trace test.
An alternating local before/after synthetic benchmark with 24 overlapping
routes, 80 stops and 240 transfer arcs, 4 warmups and 10 measured runs per
version gave final-round median 18.48 -> 12.94 ms (including callbacks).
All trace digests matched. Not a Moscow or browser speed measurement.
Docker, full browser and Moscow performance remain unverified. Existing
compatible network data can be reused via --refresh-web-assets.
Coverage PARTIAL.

# Checkpoint: v0.24.0 bounded rendering and route intervals

Baseline: v0.23.0-flat. Chunked Uint32 render queues; capacity/deadline-bounded
GPU batches; optional unambiguous OSM intervals shared by Worker and fallback.
Startup benchmark now measures production compact topology and grid. No wire
version change. Ordinary full rebuild required to obtain interval metadata;
asset refresh alone preserves old timing data.
VERIFY: inner fast suite passed (42/43 Python tests, pyosmium unavailable),
all JS, offline fixture and persistent Worker checks. Startup benchmark ran
on the small fixture. Moscow performance, real GPU, Docker and full browser
acceptance remain unverified. Persistent GPU geometry, offline graph/index
serialization, full SoA, detailed station elevation and timetable modeling
remain open. Coverage PARTIAL.

# Checkpoint: v0.23.0 station access

Baseline: v0.22.0-flat. Preserve mapped platform access and add only missing
associated usable doors, respecting entry/exit roles and mapped internal
directionality. Endpoint-only terminals retain the original boarding anchor.
Station entrance audit is included in the build report. Full walking and
transfer rebuild required; no wire change. Five new regression cases.
VERIFY: inner fast suite passed: 40/41 Python tests (pyosmium unavailable),
all JS, offline fixture and persistent Worker checks.
Full Moscow build, pyosmium parser and browser remain unverified.
Coverage PARTIAL.

# Checkpoint: v0.22.0 responsiveness

Baseline: v0.21.0-flat. User profiles showed 143/390 ms long tasks.
Bounded Worker evidence messages replace a monolithic clone and decode;
viewport edge IDs are reused between tiers; evidence filtering yields.
Per-tier composition milestones, Worker phases and long-task intervals
are exposed in the existing diagnostic report. Binary format unchanged.
VERIFY: inner fast suite on Node.js 22.16.0, 35/36 Python tests (pyosmium
unavailable), JS regression and offline fixture Worker integration passed.
Multi-message evidence, stale generation rejection and viewport reuse tests
passed. Browser speedup, real GPU and Docker remain unverified. No new OSM
build required. Coverage PARTIAL.

# Checkpoint: v0.21.0 runtime topology and Worker

Baseline: v0.21.0-preview.1. Runtime compact chain topology preserves original
vertices and weights; persistent data Worker executes routing and coverage.
Geometry and completed coverage buffers transfer to UI; local fallback is lazy.
Offline boarding index and startup spatial grid retained. Automatic WebGL2 with
Canvas fallback; no actual GPU output validation. See validation for measured
Moscow topology equivalence and Worker fixture checks. Wire format unchanged.
Full browser, Docker, fresh Moscow build and Safari remain unverified.
Coverage PARTIAL.

# Checkpoint: v0.21.0-preview.1 optimization preview

Baseline: v0.20.0 source archive. Implemented heap bypass for linear walking
chains (not topology reduction), bitsets for settled/seen flags, lower peak
CSR construction allocation, offline boarding index, spatial grid in the
existing data Worker, and opt-in experimental WebGL2 batch rasterization.
Full routing Worker and reduced serialized walking graph are not implemented.
VERIFY: inner fast suite passed on Node.js 22.16.0, 35/36 Python tests
(pyosmium unavailable), 2916 differential walking queries, coverage/client
flow, offline fixture and index comparisons. Chromium could not create a
WebGL2 context here; GPU raster output and speed are unverified. No full
Moscow build, full browser E2E or Safari benchmark. Use full build for the
new boarding index; old binary data remains readable. Coverage PARTIAL.

# Checkpoint: v0.20.0 unified binary resources

Baseline: supplied v0.19.2 source archive. TMAPBIN1 replaces the JSON metadata
inside both compressed resources with a shared string dictionary and tagged
numeric/array/map codec. Preserve existing walking/transfer/geometry streams,
stop and direction identities, lazy geometry and stable publication filenames.
Full build required; no legacy decoder. No routing algorithm changes.
VERIFY: local inner fast suite on Node.js 22.16.0, 35/36 Python checks passed
(pyosmium unavailable), JS regressions and offline fixture decoder passed.
On a saved earlier Moscow dataset, raw network 25,617,012 -> 20,672,553 B,
gzip 12,432,060 -> 12,211,880 B; raw geometry 7,388,498 -> 7,029,239 B,
gzip 3,080,428 -> 3,055,886 B. This is a metadata-only re-encoding comparison,
not a new OSM compilation. Decoded network (including CSR) and geometry
matched between old and new workers, excluding geometry identity. No Docker,
full current Moscow rebuild or actual browser E2E tested. Coverage PARTIAL.

## Prior checkpoint: v0.19.2 publication without file digests

Baseline: v0.19.1 source archive. Remove publication file digests and source
byte comparisons so generated text may be formatted before release. Manifest
contains the entry and a list of files. Retain path/allowlist, nonempty file,
JSON and version checks, staging cleanup and release binary decoder checks.
Keep cache, input provenance, vendor package and geometry identity hashes.
Refresh existing web assets once to write the new manifest; no wire change.
VERIFY: inner `tests/fast.sh` passed on Node.js 22.16.0, 32/33 Python tests
(pyosmium unavailable), JS regressions and offline fixture decoder. The
publication regression formats JSON, JS, CSS and HTML before staging and
rejects malformed JSON and missing graph. Docker and live Pages not tested.
No routing or UI changes. Coverage remains PARTIAL.

## Prior Docker runner evidence (v0.19.1)

Baseline: v0.19.0 source archive; all baseline manifest source hashes matched.
Both fast and browser tests now use Docker. Fast image includes Node.js 22,
Python and pyosmium 4.x. CI uses the same fast image for regression and
synthetic benchmark; the separate OSM job is superseded.
VERIFY: inner `tests/fast.sh` passed on local Node.js 22.16.0: 32/33 Python
checks (pyosmium missing), all JS and publication checks. Synthetic benchmark
ran. Shell syntax, workflow YAML and mocked Docker dispatch/failure checks
passed. Docker is unavailable here, so real image build, parser with pyosmium
and browser E2E remain unverified. No routing or UI behavior change.

## Prior client boundary evidence (v0.19.0)

Baseline: v0.18.4 source archive; 86/86 source hashes verified against it.
DESIGN: preserve appearance and behavior; separate round orchestration,
walking coverage and coverage rendering. No change to wire format or OSM rules.
IMPLEMENT: shared round generator, independent coverage engine and renderer,
serialized tier jobs and one coverage animation frame scheduler. Existing
boot/UI/style assets byte-identical. Existing data Worker retained.
VERIFY: `./tests/run.sh fast` passed, 32/33 Python tests (pyosmium unavailable),
JS model, differential, walking property, coverage and publication tests.
Real Canvas test on small fixture and old graph comparison: see validation.
Full app browser E2E and current Moscow build not executed. Network registry
DNS and browser HTTP navigation unavailable. Safari slow painting remains open;
no Safari performance improvement claimed. No full routing Worker migration.
SYNC: updated canonical contracts, source hashes and coverage. Coverage PARTIAL.
Next acceptance: clean browser load, same selection/profile, compare trips,
colors, zoom, theme/language and interaction time against v0.18.4.
Reuse existing compatible data via `--refresh-web-assets` or normal full build.
