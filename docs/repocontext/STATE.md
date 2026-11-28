# Checkpoint: v0.19.2 publication without file digests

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
