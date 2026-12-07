# Repository development contract

DDD means Documentation-Driven Development. Start with
[RepoContext INDEX](docs/repocontext/INDEX.md) and
[CONTEXT](docs/repocontext/CONTEXT.md). Load only the relevant owners and
their dependency closure; inspect source/tests at the point of change.
README is a public usage guide, not the routing contract.

## Lifecycle

1. LOAD: select the canonical owners, check source freshness and coverage.
1. DESIGN: record intended behavior, constraints and acceptance criteria in
   the owner before significant behavior changes. Separate required, observed,
   proposed, inferred, unknown and conflicting evidence.
1. IMPLEMENT: make the smallest sufficient authorized change.
1. VERIFY: run targeted and relevant regression checks; distinguish static
   inspection, execution, failure and skipped checks.
1. SYNC: update affected owners, coverage and manifest. Record unfinished work
   in STATE, not a cumulative chat transcript.

Never duplicate normative rules. Do not erase known gaps or invent guarantees.
Preserve graph semantics and user-visible convenience. Follow the simplicity
policy in [architecture](docs/repocontext/components/architecture.md).
Do not introduce a backend, npm build tool, compatibility layer or data
migration by default.

Source-only archives include tests, small fixtures and required source icons;
exclude build/, site/, caches, bytecode and test artifacts. Do not manually
change generated behavior; generated text formatting is allowed. Official publication
builds the site in CI from a source-only checkout (see build operations). Python and JavaScript
must be ASCII. Keep source Python and generated HTML lines within 100
characters. Other text may contain Russian letters, no decorative Unicode.
