"""Validate a complete publication and stage only its declared files."""

import gzip
import hashlib
import json
import re
import shutil
from pathlib import Path
from urllib.parse import quote

MANIFEST = "site-manifest.json"


def sha256_file(path):
    with Path(path).open("rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()


def binary_identity(path):
    """Identity of the published gzip and its transparently decoded HTTP body."""
    digest = hashlib.sha256()
    with gzip.open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return {"sha256": sha256_file(path), "raw_sha256": digest.hexdigest()}


def safe_file(root, name):
    relative = Path(name)
    if relative.is_absolute() or ".." in relative.parts or relative.as_posix() != name:
        raise ValueError(f"Invalid publication path: {name}")
    path = root / relative
    if (
        not path.is_file()
        or path.stat().st_size == 0
        or path.resolve() != root.resolve() / relative
    ):
        raise ValueError(f"Missing or unsafe publication file: {name}")
    return path


def publication_names(root, entry):
    """Derive the allowlist from current configuration and source module/catalog files."""
    if Path(entry).name != entry or not entry.endswith(".html"):
        raise ValueError("Invalid publication entry")
    base = Path(entry).stem
    config_name = base + "-config.json"
    config = json.loads(safe_file(root, config_name).read_text(encoding="utf-8"))
    names = {
        entry,
        config_name,
        base + ".js",
        base + ".css",
        config["data_worker_file"],
        config["maplibre_worker_file"],
        config["data_file"],
        config["geometry_file"],
        "boot-loader.js",
        "i18n.js",
        "moscow-major-roads.svg",
        "favicon.svg",
        "favicon.ico",
        "favicon-32.png",
        "apple-touch-icon.png",
        "app-icon-192.png",
        "app-icon-512.png",
        "manifest.webmanifest",
        "styles/light.json",
        "styles/dark.json",
        "i18n/index.json",
    }
    for key, kind in (("data_file", "network"), ("geometry_file", "geometry")):
        filename = config[key]
        if filename != f"{base}-{kind}.bin.gz":
            raise ValueError(f"Invalid {kind} resource name")
        identity_key = key.replace("_file", "_identity")
        if config.get(identity_key) != binary_identity(safe_file(root, filename)):
            raise ValueError(f"Invalid {kind} resource identity")
    source = Path(__file__).resolve().parents[1] / "web"
    for directory in ("routing", "rendering", "ui"):
        for path in (source / directory).glob("*.js"):
            names.add(f"{directory}/{path.name}")
    names.update(f"i18n/{path.name}" for path in (source / "i18n").glob("*.json"))
    vendor_files = config["vendor_files"]
    if not isinstance(vendor_files, list) or not all(
        isinstance(name, str) and name.startswith("vendor/") for name in vendor_files
    ):
        raise ValueError("Invalid vendor paths")
    from .vendor import PACKAGES

    for _, _, _, folder, files in PACKAGES:
        required = {f"vendor/{folder}/{name.removeprefix('dist/')}" for name in files}
        if not required.issubset(vendor_files):
            raise ValueError(f"Incomplete vendor bundle: {folder}")
        if not any(
            name.startswith(f"vendor/{folder}/")
            and Path(name).name.lower().startswith(("license", "notice"))
            for name in vendor_files
        ):
            raise ValueError(f"Missing vendor license: {folder}")
    names.update(vendor_files)
    return names, config


def write_manifest(output, write_bytes):
    root = output.parent
    names, _ = publication_names(root, output.name)
    for name in names:
        safe_file(root, name)
    manifest = {"entry": output.name, "files": sorted(names)}
    write_bytes(
        root / MANIFEST, (json.dumps(manifest, indent=2) + "\n").encode("ascii")
    )


def stage_publication(root, destination):
    root, destination = Path(root), Path(destination)
    manifest = json.loads(safe_file(root, MANIFEST).read_text(encoding="utf-8"))
    names = manifest["files"]
    expected_names, config = publication_names(root, manifest["entry"])
    if (
        not isinstance(names, list)
        or len(names) != len(expected_names)
        or set(names) != expected_names
    ):
        raise ValueError("Incomplete publication manifest")
    from .common import PROJECT_VERSION

    if config["version"] != PROJECT_VERSION:
        raise ValueError("Generated application version differs from source")
    html = safe_file(root, manifest["entry"]).read_text(encoding="utf-8")
    version = re.escape(config["version"])
    if not re.search(r'name="application-version"\s+content="' + version + '"', html):
        raise ValueError("Generated HTML/config identity mismatch")
    web_manifest = json.loads(
        safe_file(root, "manifest.webmanifest").read_text(encoding="utf-8")
    )
    if (
        "id" in web_manifest
        or web_manifest.get("scope") != "./"
        or web_manifest.get("start_url") != "./" + quote(manifest["entry"])
        or web_manifest.get("display") != "standalone"
        or not {"app-icon-192.png", "app-icon-512.png"}.issubset(
            {icon["src"] for icon in web_manifest.get("icons", [])}
        )
    ):
        raise ValueError("Invalid Web App Manifest")
    if destination.exists():
        raise FileExistsError(destination)
    for name in names:
        path = safe_file(root, name)
        if name.endswith(".json"):
            json.loads(path.read_text(encoding="utf-8"))
    destination.mkdir(parents=True)
    try:
        for name in names:
            target = destination / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(safe_file(root, name), target)
        if manifest["entry"] != "index.html":
            shutil.copyfile(destination / manifest["entry"], destination / "index.html")
        shutil.copyfile(root / MANIFEST, destination / MANIFEST)
    except Exception:
        shutil.rmtree(destination)
        raise


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("site", type=Path)
    parser.add_argument("destination", type=Path)
    options = parser.parse_args()
    stage_publication(options.site, options.destination)
