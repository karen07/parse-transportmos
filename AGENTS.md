# Repository contract

Read this file, `docs/repocontext/INDEX.md` and `docs/repocontext/CONTEXT.md`
before changing implementation. Follow the relevant contract links.
Load only the owner documents relevant to the task. They define the contract;
README is the public usage guide, not the source of routing rules.

| Task | Required document |
| --- | --- |
| OSM, station access, transfer topology | `docs/graph-model.md` |
| Dijkstra, RAPTOR, trip selection, caches | `docs/routing.md` |
| Packed resources, worker, asset publication | `docs/binary-format.md` |
| Canvas, map state, boot, localization | `docs/rendering.md` |
| Build, release, regression verification | `docs/validation.md` |

Change requirements and invariants in their owning document before changing
implementation. Update the same owner when intentional behavior changes.
Never duplicate normative facts in multiple documents. Record known gaps as
limitations, not as guarantees. Verify the change against the code and the
relevant scenarios in `docs/validation.md`.

Source-only releases include committed automated tests and fixtures, but exclude
generated `build/`, `site/`, caches and test artifacts.
Do not manually change generated behavior; text formatting is allowed. Python and JavaScript must be ASCII. Keep source
Python and generated HTML lines within 100 characters. Other text may contain
Russian letters, but no decorative Unicode characters. Do not introduce a
backend, npm build tool, compatibility layer or data migration by default.

Apply the simplicity policy in `docs/architecture.md`. Prefer user-facing
correctness and convenience over optimization scores or module counts.
