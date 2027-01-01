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
command -v docker >/dev/null 2>&1 || {
    echo 'Docker is required for tests' >&2
    exit 1
}
docker info >/dev/null 2>&1 || {
    echo 'Docker daemon unavailable' >&2
    exit 1
}
if [ "$mode" != browser ]; then
    docker build -t transport-map-fast-test -f tests/Dockerfile.fast tests
    docker run --rm --network=none -v "$ROOT:/project:ro" transport-map-fast-test
fi
if [ "$mode" != fast ]; then
    mkdir -p tests/.artifacts
    docker build -t transport-map-browser-test -f tests/Dockerfile.browser tests
    docker run --rm --ipc=host -v "$ROOT:/project:ro" \
        -v "$ROOT/tests/.artifacts:/artifacts" transport-map-browser-test
fi
