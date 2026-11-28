"""Build a small deterministic site using the same CLI as production."""

import argparse
from pathlib import Path

from test_model import build_fixture

parser = argparse.ArgumentParser()
parser.add_argument("destination", type=Path)
parser.add_argument("--offline", action="store_true")
args = parser.parse_args()
build_fixture(args.destination, offline=args.offline)
