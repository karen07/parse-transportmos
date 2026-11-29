# Compiler operation and cache lifecycle

Observed v0.25.0 baseline. CLI contract owner; graph semantics, wire format and
validation remain in the linked canonical documents.

## CLI interface

Entry: `build-transport-map.py` -> `transport_map/cli.py#parse_args`, `#main`.
Defaults and validation from parse_args/main, not proposed requirements.

| Option | Default / meaning |
| --- | --- |
| `-o`, `--output` | `site/routes.html`; output basename determines graph/config names |
| `--cache-dir` | `build`; downloads and intermediate products |
| `--walk-minutes`, `--walk-speed` | 5 min, 80 m/min; positive |
| `--grid-size` | 400 m; positive; transport stop grid, not walking segment grid |
| `--circle-opacity` | 75 percent in full build; optional 0..100 override on refresh |
| `--mkad-buffer-km` | 10; 0..50 km |
| `--mkad-geojson`, `--no-mkad-clip` | Local boundary, or disable default clipping |
| `--through-service-policy` | `strict`; alternative `estimated` (routing owner) |
| `--infer-rail-stops` | Off; opt-in heuristic recovery, not verified stops |
| `--update`, `--rebuild` | Mutually exclusive; update downloads, rebuild extract |
| `--rebuild-walking`, `--rebuild-transfers` | Force individual graph stages |
| `--input-geojson`, `--walking-json` | Normalized fixtures; matching stop_nodes required |
| `--dump-geojson`, `--report-json` | Export normalized collection / diagnostics |
| `--inspect-route-ref REF` | Return after normalization, before clipping/graph; optional report |
| `--audit-rail-access FILE` | Write rail access audit after walking validation; no transfers/site |
| `--audit-rail-radius` | 650 m, 100..2500 |
| `--diagnose-station NAME` | Local raw OSM and connectivity diagnostics |
| `--diagnose-radius` | 700 m, 100..2500 |
| `--diagnose-output`, `--diagnose-geojson` | `station-access.json`, `station-access.geojson` |
| `--diagnose-only` | Requires station name; return before transfers/site |
| `--boot-roads-only`, `--boot-svg-only` | Generate road SVG only unless combined with refresh |
| `--boot-zoom`, `--boot-pbf` | 11 (10/11/12); optional local PBF, requires boot-only flag |
| `--refresh-web-assets` | Reuse existing compatible graph and its config |
| `--version` | Application version |

Fixture mode rejects update/rebuild and station raw-OSM diagnostics; normally
requires a walking fixture, except inspect-route-ref. Audit and station diagnose
conflict. Named station diagnostics require real OSM.
Refresh is an early return: existing config supplies origin, grid, policy,
walk speed/minutes and opacity; only explicit opacity override is honored.
Changing graph parameters requires full build. Output/config absence fails.
Do not treat `--rebuild` as a forced raw-PBF merge: merge reuse is decided by
source signature. Implementation anchors: `cli.py#main`, `osm_sources.py#build_cache`.

## Inputs and stages

1. `common.py#SOURCE_REGIONS`: OSMlab RU-MOW and RU-MOS, local `.osm.pbf` names.
   `osm_sources.py#download_source` uses partial files with validator metadata,
   checks response size, retries transient errors (max five, 3 s pause), rejects
   permanent 400/401/403/404/410 and resets partial on 416. Complete download
   replaces destination. No requirement that regional snapshot dates coincide.
1. `merge_osm_pbf_files` requires pyosmium FileProcessor (4.x), sorted unique
   input by node/way/relation and ID; streaming two-way merge, highest object
   version wins, city wins ties. Differing versions are reported, not resolved
   into a consistent time snapshot. Temporary output and manifest replace cache.
1. `build_transport_extract` uses master discovery then selection with
   BackReferenceWriter (relation_depth=1); fails if no supported routes or masters.
1. Normalize and clip (graph owner), build index, attach walking graph; validate
   node/edge/terminal invariants before diagnostics/transfers. Empty graph fails.
1. Audit, pack, publish; write full-build manifest after site manifest.
   See [binary](../../binary-format.md) and [validation](../../validation.md).

## Intermediate identity (required contract for 0.18.1)

Cache reuse requires exact content identity of direct inputs and matching
implementation/options. Source size and mtime alone are not identity.

| Product | Reuse key | Anchor |
| --- | --- | --- |
| Merged PBF | Regional content signatures, implementation, output SHA-256 | `osm_sources.py#merge_regional_sources` |
| Transport PBF | Merged content signature, implementation, output SHA-256 | `osm_sources.py#build_cache` |
| Pedestrian gzip | Ordered normalized stop records, origin, raw PBF SHA-256, implementation, walk limit | `pedestrian.py#load_or_build_pedestrian` |
| Transfer gzip | Ordered stop IDs/attachment nodes, exact graph nodes/edges/terminals/hints, implementation, radius | `transfers.py#load_or_build_walk_transfers` |

Cache envelopes store a digest of their payload. Corrupt, incomplete or
mismatched cache files are discarded logically and regenerated; raw input
errors and write errors propagate. Writes replace temporary files atomically.
No cross-process locking; single writer required. Full-build provenance is
separate. Regression acceptance: same-size/same-mtime input replacement, changed stop
name/origin, changed edge weight/flag/hints/terminal and corrupt payload all
invalidate the relevant cache; unchanged content reuses it. No wire change. Old intermediate cache envelopes miss automatically.
Full build is required to apply the station policy; downloaded regional PBFs
remain reusable. See `tests/test_cache_contract.py`.

## Publication and failure diagnosis

`publication.py#stage_publication` derives an exact allowlist from current
source and config, verifies the application version, safe nonempty files and
JSON syntax, rejects unexpected manifest paths and existing stage directory.
No publication hashes or source byte comparisons. Copy, add index.html alias
if needed; remove incomplete stage on error. Formatting text is allowed.
GitHub release/workflow_dispatch calls test workflow first, then stages committed
site, decodes graph+geometry and uploads attempt-specific artifact; deploy job
polls REST metadata up to 24 x 5 s and fails if ID does not match. Prereleases
are excluded. This is not an OSM build workflow.

Library distribution: `vendor.py#PACKAGES` pins Leaflet 1.9.4, MapLibre GL 4.7.1,
MapLibre Leaflet 0.0.22. Fetch timeout 60 s, max downloaded archive 64 MiB;
SHA-512 verification before selected regular files/licenses are published.
Cached archive integrity failure is fatal; remove only that corrupt archive
before retrying. No npm executable needed. Browser still needs external tiles.

For a reported issue: preserve the input snapshot and audit, select CLI scope,
compare stable OSM IDs, and distinguish missing input, rejection of an inferred
edge and real mapped connectivity. Tests: `tests/test_model.py#test_clean_build_refresh_stage_and_formatting`,
`#test_source_hash_changes_with_content`, `#test_vendor_integrity`,
`tests/test_osm_parser.py`, `tests/audit-compare.py`. Full Moscow and live
browser behavior remain unverified by this documentation pass.
