# Transport map regression tests

Run from the repository root:

```sh
tests/run.sh fast
tests/run.sh browser
tests/run.sh
```

Both modes run in Docker; no host Python or Node.js is required. The first
image build downloads the base images and dependencies. Fast tests use
Python unittest and Node.js 22 with pyosmium 4.x. They test directed walking,
terminal nodes, route geometry, RAPTOR labels, spatial rings, URL state,
geometry retries, clean fixture compilation, asset refresh, publication
integrity and the real worker decoder. Only the vendor download is replaced
in the offline fixture. Browser tests use Docker and real pinned libraries.
They compile their own fixture and run real Chromium against a local HTTP
server and a deterministic local GeoJSON basemap. They do not need the full
Moscow OSM extract. Logs and failure artifacts are stored under `.artifacts/`.
The full published graph is decoded separately by the release workflow.
See [validation](../docs/validation.md) for the authoritative contract.

The fast suite includes independent differential RAPTOR and walking tests,
structural decoder corruption tests, binary metadata round trips, cross-language
golden metadata and audit comparison tests. See the
validation contract for exact coverage, audit comparison and benchmark commands.

The OSM parser fixture exercises real extraction when pyosmium is installed.
The fast image installs pyosmium for both local and CI runs.
The obstacle index also has offline differential tests independent of pyosmium.

For full-data startup timings, see `tests/benchmark-startup.mjs` and the
command in the validation contract. No timing gate is enabled by default.

Cache-contract tests exercise invalidation on changed content and recovery
from damaged derived files without a real regional PBF. See validation.

The fast suite exercises the production coverage wave with stubbed UI callbacks;
see the validation contract for scope and limits.

Compact topology equivalence is checked in `compact-graph.mjs`. The fast suite
also runs `engine-worker.mjs` against the offline site using real Node worker
threads. These checks do not replace browser or GPU acceptance.
