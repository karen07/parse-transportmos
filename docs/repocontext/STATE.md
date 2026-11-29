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
