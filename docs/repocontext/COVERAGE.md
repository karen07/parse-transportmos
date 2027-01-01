# Coverage and unresolved work

Status: PARTIAL semantic BUILD, scoped v0.26.0 SYNC. The source-only release,
PWA binary cache and CI implementation were reviewed in scope. Source snapshot
hashes show byte identity, not semantic completeness. See STATE for executed
checks and limitations. Unrelated graph algorithm review remains partial.

| Group | Files | Owner | Status | Evidence / remaining work |
| --- | ---: | --- | --- | --- | --- |
| Build and inputs | 7 | [build-operations](components/build-operations.md) | partial | Cache identity and recovery traced and tested. Remaining final report branches. Current CLI flags and release boundary reviewed. |
| Transport normalization and area | 3 | [graph-model](components/graph-model.md) | partial | Verified clipping and geometry matcher; complete relation mode/role normalization, route pairing and recovery still require review. |
| Pedestrian and station topology | 5 | [graph-model](components/graph-model.md) | partial | Facility evidence, role conflict, transfer/cache dependencies traced and tested; remaining area ambiguity, polygon and obstacle/level cases pending. |
| Diagnostics | 1 | [validation](components/validation.md) | partial | CLI audit integration verified; detailed report schema, named audits and local diagnostic internals pending. |
| Serialization and publication | 5 | [binary-format](components/binary-format.md) | partial | TMAPBIN1 binary metadata, shared varint streams, round trips and malformed section rejection verified; full browser E2E and current Moscow build pending. Home Screen manifest generation and validation tested; supplied Moscow binary decode passed. Current fetch/stream and PWA generation/staging branches directly inspected. |
| Routing engine | 19 | [routing](components/routing.md) | partial | Label-cap instrumentation tested; full expansion and walking path reconstruction trace pending. Shared round generator and independent coverage engine verified by direct/differential tests and old graph comparison. Compact topology equivalence and persistent Worker fixture verified; browser acceptance pending. v0.25.0 final-round evidence and label optimizations compared with baseline trace. |
| App orchestration | 1 | [routing](components/routing.md) | partial | Profile counter integration inspected; full Canvas and selection lifecycle pending. Unified coverage and final route loops; full browser lifetime still pending. Coverage and round drivers extracted; full browser lifecycle not verified. |
| Boot, localization and UI | 22 | [rendering](components/rendering.md) | partial | Verified share state, geolocation, locale/theme selection, geometry retry and boot preview toggle; complete boot asset generator, CSS, style/catalog keys and rendering helpers pending. Safari advisory and single-start DOM stub checked in 0.18.4; real layout pending. Coverage Canvas fixture comparison in Chromium passed; full browser E2E pending. Standalone metadata checked; actual iOS acceptance pending. |
| Tests and CI | 34 | [validation](components/validation.md) | partial | Fast suite executed; cache and evidence regressions reviewed. Full browser acceptance and complete fixture audit pending. Production-wave and private access policy regressions executed in 0.18.2. Direct client-flow tests and prior direct-round evidence comparison passed. v0.19.1 Docker dispatch and CI inspected; inner fast tests and mocked CLI passed; real Docker build unverified. v0.25.0 final-round baseline trace regression passed. Current fast runner and CI deploy sequence inspected; see STATE for current execution. |
| Repository instructions and public docs | 3 | [architecture](components/architecture.md) | partial | AGENTS and README rebuilt; source-only release boundary inspected. Existing owner requirements retained. |
| License and icons | 7 | [architecture](components/architecture.md) | excluded | Static artwork and license excluded from semantic review; existing SVG reused for app icons. Asset publication belongs to binary contract. |

## Open work and acceptance boundaries

- Complete transport normalization, relation pairing, station area/obstacle
  ambiguity, full RAPTOR expansion and walking path/seed reconstruction traces.
- Review diagnostics report fields and the remaining Canvas/UI lifecycles.
- Full pyosmium parser regression, real Moscow compilation, Docker browser/GPU
  acceptance and actual iPhone installation remain unverified in this pass.
- Name-only facility associations remain estimates; finite RAPTOR label caps
  remain. Do not equate complete path counts with physical access.
- Source-only release workflow and Cache Storage are implemented; the first GitHub
  Actions WebKit cache test failed. Second CI log confirms verified cold
  storage and both warm Worker hits; Window enumeration disagrees after reload.
  Third CI log reports empty cold enumeration before warm testing. Replace both
  enumeration checks with mandatory verified Worker hits and blocked binary HTTP.
  WebKit now runs natively on macOS and requires a full browser restart with the
  same disk profile. Actual new CI execution and iPhone acceptance remain open.
  See STATE.

The manifest enumerates the exact source groups. The next deep-review batch
is the graph compiler and its station/transfer evidence; follow the existing
contract and test anchors. No new runtime requirement is inferred from hashes.
