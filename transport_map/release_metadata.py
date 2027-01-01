"""Add public CI provenance and checksums to an already validated Pages stage."""

import argparse
import json
import os
import shutil
from pathlib import Path

from .common import PROJECT_VERSION
from .publication import sha256_file


def write_release_metadata(build, site, environment):
    build, site = Path(build), Path(site)
    if not (site / "site-manifest.json").is_file():
        raise ValueError("Expected validated Pages stage")
    for name in ("build-manifest.json", "report.json"):
        shutil.copyfile(build / name, site / name)
    info = {
        "version": PROJECT_VERSION,
        "commit": environment["GITHUB_SHA"],
        "repository": environment["GITHUB_REPOSITORY"],
        "ref": environment["GITHUB_REF"],
        "run_url": (
            environment["GITHUB_SERVER_URL"]
            + "/"
            + environment["GITHUB_REPOSITORY"]
            + "/actions/runs/"
            + environment["GITHUB_RUN_ID"]
            + "/attempts/"
            + environment["GITHUB_RUN_ATTEMPT"]
        ),
        "run_attempt": environment["GITHUB_RUN_ATTEMPT"],
    }
    (site / "build-info.json").write_text(
        json.dumps(info, indent=2) + "\n", encoding="ascii"
    )
    sums = []
    for path in sorted(site.rglob("*")):
        if path.is_file() and path != site / "SHA256SUMS":
            sums.append(f"{sha256_file(path)}  {path.relative_to(site).as_posix()}\n")
    (site / "SHA256SUMS").write_text("".join(sums), encoding="ascii")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("site", type=Path)
    args = parser.parse_args()
    write_release_metadata(args.build, args.site, os.environ)
