# RepoContext index

Project: parse-transportmos, v0.25.0. Static Moscow transport reachability map.
Read [CONTEXT](CONTEXT.md) and [agent rules](../../AGENTS.md) first. The existing
technical contracts remain authoritative; this index is a retrieval layer.

| Task / keywords | Load owner | Follow when relevant |
| --- | --- | --- |
| Architecture, boundaries, new feature | [architecture](../architecture.md) | Relevant owner below |
| PBF download, extract, CLI, caches, build failure | [build operations](components/build-operations.md) | [graph](../graph-model.md), [binary](../binary-format.md) |
| OSM relations, platform, station, levels, obstacles | [graph](../graph-model.md) | [build operations](components/build-operations.md), [validation](../validation.md) |
| RAPTOR, Dijkstra, transfer, time, route selection | [routing](../routing.md) | [graph](../graph-model.md), [binary](../binary-format.md) |
| Worker, compression, asset identity, deploy | [binary](../binary-format.md) | [build operations](components/build-operations.md), [validation](../validation.md) |
| Boot, Canvas, themes, URL, localization, geolocation | [rendering](../rendering.md) | [routing](../routing.md), [binary](../binary-format.md) |
| Tests, audits, benchmarks, regression | [validation](../validation.md) | Affected owner |

[Coverage](COVERAGE.md) identifies reviewed and pending evidence. Query
[manifest](MANIFEST.json) locally for document/source ownership and freshness;
do not load every hash into the prompt. [State](STATE.md) records the checkpoint.

DESIGN in the owning contract before changing behavior; IMPLEMENT and VERIFY
against source and tests; SYNC contracts and hashes before TRANSFER. Do not
rebuild documentation merely because the session changes. Check affected
source hashes, not only the archive version. The current review is partial;
follow the explicit gap queue instead of treating the index as a certification.
