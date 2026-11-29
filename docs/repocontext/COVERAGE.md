# Coverage and unresolved queue

Status: PARTIAL. Inventory from the validated source archive (109 regular files outside the RepoContext pack);
all paths classified exactly once. Review status refers to semantic evidence,
not hash coverage. Existing docs are baseline evidence, not exhaustive proof.
Fast regression tests executed in the 0.25.0 pass; see STATE.

| Group | Files | Owner | Status | Evidence / remaining work |
| --- | ---: | --- | --- | --- |
| Build and inputs | 5 | [build-operations](components/build-operations.md) | partial | Traced cache identity and invalidation, verified recovery tests; final report output branches remain. |
| Transport normalization and area | 3 | [graph-model](../graph-model.md) | partial | Verified clipping and geometry matcher; complete relation mode/role normalization, route pairing and recovery still require review. |
| Pedestrian and station topology | 5 | [graph-model](../graph-model.md) | partial | Traced facility matching, entrance role merge, transfer/cache dependencies; added tests. Remaining stop_area ambiguity, polygon linking and obstacle/level cases pending. |
| Diagnostics | 1 | [validation](../validation.md) | partial | CLI audit integration verified; detailed report schema, named audits and local diagnostic internals pending. |
| Serialization and publication | 5 | [binary-format](../binary-format.md) | partial | Verified stable paths, HTTP import closure, refresh and staging after text formatting; vendor policy, worker message and edge decode paths reviewed; binary metadata round trips and malformed section rejection verified; remaining bounds pending. |
| Routing engine | 19 | [routing](../routing.md) | partial | Verified label caps and instrumentation, metrics/continuation policy; shared round lifecycle and coverage engine now directly tested; final-round trace matched v0.24.0; full RAPTOR expansion, walking seed/path reconstruction and cache helpers pending semantic trace. |
| App orchestration | 1 | [routing](../routing.md) | partial | Reviewed round scheduling, unified coverage and focus reuse; full Canvas lifetime and itinerary alternatives pending. |
| Boot, localization and UI | 22 | [rendering](../rendering.md) | partial | Verified share state, geolocation, locale/theme selection, geometry retry and boot preview toggle; Safari advisory and nonblocking boot tested in a DOM stub; new coverage renderer compared in real Canvas with stubbed map; actual full browser layout and remaining rendering helpers pending. |
| Tests and CI | 34 | [validation](../validation.md) | partial | Ran fast suite, reviewed Docker dispatch and CI (real Docker build unverified), cache and evidence tests; browser flow and remaining assertions/fixtures not exhaustively audited. |
| Repository instructions and public docs | 9 | [architecture](../architecture.md) | partial | All six existing contracts and AGENTS read; README headings reviewed, full unique requirements cross-check pending. |
| License and icons | 5 | [architecture](../architecture.md) | excluded | Static artwork and license contents excluded from semantic code review; preserve unchanged in source. Asset publication interface belongs to binary contract. |

Exact source groups are in MANIFEST.json under coverage; query locally.
Excluded from input: generated build/site, caches, vendor packages and git
objects are not present in the original archive. Fast tests were executed after source inspection.

## Unresolved contracts

- Name-only station facility association remains a deliberately retained estimate,
  not proof of identity; ambiguous explicit candidates are rejected. Other
  name-based stop_area associations still require broader semantic review.
- Cache identity and interchange docstring discrepancies fixed in 0.18.1.
- Station-specific private access experiment and obsolete coverage path removed in 0.18.2.
- RAPTOR finite caps remain; profile counts measure actual pruning only.
- Full parser, Moscow data, browser behavior and performance require runtime tests.
- Complete the pending traces in the table before claiming comprehensive BUILD.
