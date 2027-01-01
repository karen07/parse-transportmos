#!/bin/sh
set -eu
ROOT=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
export PYTHONDONTWRITEBYTECODE=1
export PYTHONPATH="$ROOT${PYTHONPATH:+:$PYTHONPATH}"
python3 tests/check-source.py
find web tests -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' \) \
    -not -path 'tests/.artifacts/*' -print | while IFS= read -r file; do
        node --experimental-default-type=module --check "$file" || exit 1
    done
python3 -m unittest discover -s tests -p 'test_*.py' -v
node --experimental-default-type=module tests/model.mjs
node --experimental-default-type=module tests/raptor-final-round.mjs
node --experimental-default-type=module tests/walking-property.mjs
node --experimental-default-type=module tests/compact-graph.mjs
node --experimental-default-type=module tests/coverage-wave.mjs
node --experimental-default-type=module tests/client-flow.mjs
node tests/binary-cache.cjs
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
python3 tests/build-fixture.py "$work" --offline
node --experimental-default-type=module tests/validate-site.cjs "$work/site"
node --experimental-default-type=module tests/engine-worker.mjs "$work/site"
