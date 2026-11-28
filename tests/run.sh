#!/bin/sh
set -eu
ROOT=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
case "${1:-all}" in
    all | fast | browser) mode=${1:-all} ;;
    *)
        echo 'Usage: tests/run.sh [all|fast|browser]' >&2
        exit 2
        ;;
esac
export PYTHONDONTWRITEBYTECODE=1
export PYTHONPATH="$ROOT${PYTHONPATH:+:$PYTHONPATH}"
if [ "$mode" != browser ]; then
    python3 tests/check-source.py
    find web tests -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' \) \
        -not -path 'tests/.artifacts/*' -print | while IFS= read -r file; do
        node --experimental-default-type=module --check "$file" || exit 1
    done
    python3 -m unittest discover -s tests -p 'test_*.py' -v
    node --experimental-default-type=module tests/model.mjs
    node --experimental-default-type=module tests/walking-property.mjs
    node --experimental-default-type=module tests/coverage-wave.mjs
    node --experimental-default-type=module tests/client-flow.mjs
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT HUP INT TERM
    python3 tests/build-fixture.py "$work" --offline
    node --experimental-default-type=module tests/validate-site.cjs "$work/site"
fi
if [ "$mode" != fast ]; then
    command -v docker >/dev/null 2>&1 || {
        echo 'Docker is required for E2E' >&2
        exit 1
    }
    docker info >/dev/null 2>&1 || {
        echo 'Docker daemon unavailable' >&2
        exit 1
    }
    mkdir -p tests/.artifacts
    docker build -t transport-map-browser-test -f tests/Dockerfile.browser tests
    docker run --rm --ipc=host -v "$ROOT:/project:ro" \
        -v "$ROOT/tests/.artifacts:/artifacts" transport-map-browser-test
fi
