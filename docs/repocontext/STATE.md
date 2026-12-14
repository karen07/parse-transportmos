# Current handoff: v0.26.0 PWA, binary cache and source-only CI

Baseline: supplied parse-transportmos-ddd.tar.gz (v0.25.0). Implemented the
approved release and cache contracts; retained existing PWA manifest and icons.
Stable binary names with hash query (no wire-format change), two identities in
config, per-URL Cache Storage replacement, verification and network fallback.
CI builds from source on release/manual dispatch; publishes provenance and
checksums. Source-only export excludes site/build and generated artifacts.

VERIFY: `bash tests/fast.sh` on Node 22.16.0 and Python 3.13.5 exited 0.
43 Python tests, 42 passed, one actual OSM parser test skipped (osmium absent).
All invoked JS checks passed, including cache regressions, 2916 differential
walking queries, 258 structural corruption cases, fixture stage, release
metadata and persistent Worker. Node cache tests use mocked storage and fetch.
The previous full Moscow gzip dataset also passed the new worker decode and
network validation (14,195 stops, 1,790,320 walking nodes, 2,761 geometries)
and network/geometry identity match. This is not a new OSM build.
Both workflows parsed as YAML; build/validate/upload ordering checked statically.
Local real Chromium E2E attempted using actual vendor files from prior PWA
archive and system Chromium; navigation blocked by administrator
(ERR_BLOCKED_BY_ADMINISTRATOR). No Docker, WebKit or physical iPhone execution.
Full Moscow compile, GitHub-hosted runner resource use and Pages deployment
unverified. Build dependency pinned but not installed locally. CI browser
suite now includes WebKit cache and Chromium reload checks; first run pending.

SYNC: affected contract docs, README, source snapshot and coverage updated.
Coverage remains PARTIAL; unrelated graph algorithm audit not completed.
Next: push source-only tree; configure Pages source GitHub Actions; dispatch
Deploy website and examine first full build / runner peak memory / test logs.
Install from Safari on iPhone, verify standalone UI and warm load. No claim
of offline launch, permanent storage or bit-identical rebuild.

Formatting hotfix (same application version): `tests/browser.py` now starts
with a Python shebang and serves a plain-text HTML fixture. MIME detection
via `file -bi` changed from text/html to text/x-script.python. Source checks
(`python tests/check-source.py`) and `node tests/binary-cache.cjs` passed.
External format.py and real browser tests were not run for this hotfix.

WebKit CI follow-up (same application version): user-supplied logs show
Playwright 1.51.0 failed the first Window cache count assertion. The upgrade
of both Docker and Python package to 1.62.0 and disk-backed profile is
retained. A subsequent log confirmed both cold entries with expected hashes,
then both warm Worker READING CACHE phases and no new binary HTTP requests,
but empty Window enumeration. The latest log reports empty cold enumeration
and stops before the warm pass. Exact cache visibility/storage cause unknown.

DESIGN/IMPLEMENT: remove both Window cache enumeration dependencies from
WebKit smoke. Require one exact hash-qualified HTTP GET per resource and
successful initial decode. Reload with fresh Workers; the fixture HTTP server
rejects and counts all binary GETs until the warm pass ends. Require both
verified READING CACHE phases and nonempty decoded data, with no additional
binary requests. Production Worker verifies SHA-256 before reporting hits;
no cache failure skip or retry. Chromium E2E and loader unchanged.
VERIFY: `bash tests/fast.sh` exit 0 (42 Python passed, 1 skipped for osmium;
all invoked JS checks passed). Source ASCII/syntax/length, Python MIME and
embedded JS syntax checks passed. Mocked test-control replay accepts both
hits and rejects missing hit/resource, extra download and decode failure;
server gate is restored even on failure. This is not a real browser run.
Docker absent; local Playwright WebKit executable missing. Real CI rerun,
full browser restart, Moscow release and iPhone remain unverified. If a
warm Worker fails, inspect the 503 request and Worker console; do not weaken
cache-hit acceptance. See validation owner for current contract.

## Native macOS WebKit acceptance change

Baseline: parse-transportmos-0.26.0-cache-behavior-fix.tar.gz. Application
and binary loader are unchanged. The Linux browser container now runs only
Chromium. Native macOS 26 runs Playwright 1.62.0 WebKit as an independent
mandatory job of test.yml (including reusable release checks). The test
closes the disk-backed context/browser after the cold pass and launches a
new one on the same origin and profile; binary GETs are blocked during the
warm pass. No retry, skip or continue-on-error. Separate diagnostics artifacts
include the actual request list and browser console.

VERIFY: bash tests/fast.sh exit 0 (43 Python tests, 42 passed, 1 skipped
because osmium is absent; all invoked JS tests passed). Source ASCII/Python
syntax/length, Python MIME, embedded JS syntax and workflow YAML checks
passed. Test-control replay with fake contexts checks close before relaunch,
same profile, gate restoration and rejection of missing hits, extra GETs,
decode failure and missing files. This is not a real browser run. Static
workflow inspection confirms all three jobs are mandatory before release
build and release/manual triggers are unchanged.

Actual macOS runner and WebKit cannot be executed in this Linux environment;
new CI and physical iPhone persistence remain unverified. Next: inspect the
three CI jobs and WebKit cold/warm logs, then run a full release build. Do not
claim cache persistence on iOS from a macOS test alone.

## Version line reset to v0.3.0

`PROJECT_VERSION` changed from 0.26.0 to 0.3.0; no behavior, wire format or
site change. Previous tags v0.16.22, v0.19.0, v0.19.2, v0.21.0, v0.25.0 and
v0.26.0 were removed locally and on origin; v0.25.0 pointed outside the
previous history. The previous 49 commits were squashed into this single
commit, which carries tag v0.3.0. Version declarations in INDEX, CONTEXT and
MANIFEST and the release-ref fixture in `tests/test_model.py` now say 0.3.0;
historical review notes still name v0.26.0 and earlier releases.
Pending: delete the old GitHub releases and publish release v0.3.0 to trigger
Deploy website. MANIFEST `source_hashes` and `fingerprint_sha256` predate this
change and are stale for ten source files; a full docs-sync is still pending.
