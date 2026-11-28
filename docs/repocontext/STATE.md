# Checkpoint: v0.19.0 client boundary candidate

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
