# RepoContext index

Project: parse-transportmos 0.26.0. Read [CONTEXT](CONTEXT.md) and
[AGENTS](../../AGENTS.md), then retrieve only task owners and their dependencies.

| Task | Canonical owner | Follow if relevant |
| --- | --- | --- |
| Boundaries, architectural policy | [architecture](components/architecture.md) | Task owner |
| CLI, PBF, cache, source-only release | [build operations](components/build-operations.md) | graph, binary, validation |
| OSM, station access, directed graph, transfers | [graph model](components/graph-model.md) | build operations, routing |
| Dijkstra, RAPTOR, coverage, cancellation | [routing](components/routing.md) | graph, binary, rendering |
| Wire format, workers, fetch, PWA, publication | [binary format](components/binary-format.md) | build operations, rendering |
| UI, share URL, themes, locale, boot, Canvas | [rendering](components/rendering.md) | routing, binary |
| Tests, audits, benchmarks, releases | [validation](components/validation.md) | Affected owner |

[COVERAGE](COVERAGE.md) records semantic review and pending work.
[MANIFEST.json](MANIFEST.json) maps documents to source paths and snapshot
hashes; query it locally. [STATE](STATE.md) is the current handoff.

DESIGN in the owner before changing behavior. IMPLEMENT after inspecting
source, VERIFY with relevant tests, then SYNC contracts and freshness. Do not
reload all owners or rebuild the pack for every task. Required behavior,
observed code, proposals and verification are distinct.
