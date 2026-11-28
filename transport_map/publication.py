"""Validate a complete publication and stage only its declared files."""

import hashlib
import json
import shutil
from pathlib import Path

MANIFEST = "site-manifest.json"


def sha256_file(path):
    with Path(path).open("rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()


def safe_file(root, name):
    relative = Path(name)
    if relative.is_absolute() or ".." in relative.parts or relative.as_posix() != name:
        raise ValueError(f"Invalid publication path: {name}")
    path = root / relative
    if not path.is_file() or path.resolve() != root.resolve() / relative:
        raise ValueError(f"Missing or unsafe publication file: {name}")
    return path


def publication_names(root, entry):
    """Derive the allowlist from current configuration and source module/catalog files."""
    if Path(entry).name != entry or not entry.endswith(".html"):
        raise ValueError("Invalid publication entry")
    base = Path(entry).stem
    config_name = base + "-config.json"
    config = json.loads(safe_file(root, config_name).read_text(encoding="ascii"))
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
        "styles/light.json",
        "styles/dark.json",
        "i18n/index.json",
    }
    for key, kind in (("data_file", "network"), ("geometry_file", "geometry")):
        filename = config[key]
        if filename != f"{base}-{kind}.bin.gz":
            raise ValueError(f"Invalid {kind} resource name")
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
    records = {name: sha256_file(safe_file(root, name)) for name in sorted(names)}
    manifest = {"entry": output.name, "files": records}
    write_bytes(
        root / MANIFEST, (json.dumps(manifest, indent=2) + "\n").encode("ascii")
    )


def stage_publication(root, destination):
    root, destination = Path(root), Path(destination)
    manifest = json.loads((root / MANIFEST).read_text(encoding="ascii"))
    records = manifest["files"]
    expected_names, config = publication_names(root, manifest["entry"])
    if set(records) != expected_names:
        raise ValueError("Incomplete publication manifest")
    source = Path(__file__).resolve().parents[1] / "web"
    base = Path(manifest["entry"]).stem
    from .common import PROJECT_VERSION

    if config["version"] != PROJECT_VERSION:
        raise ValueError("Generated application version differs from source")
    html = safe_file(root, manifest["entry"]).read_text(encoding="utf-8")
    if f'name="application-version" content="{config["version"]}"' not in html:
        raise ValueError("Generated HTML/config identity mismatch")
    entry = (source / "routes.js").read_bytes()
    if safe_file(root, base + ".js").read_bytes() != entry:
        raise ValueError("Generated entry differs from source")
    for generated, original in (
        (base + ".css", "routes.css"),
        (config["data_worker_file"], "routes-data-worker.js"),
        ("boot-loader.js", "boot-loader.js"),
        ("i18n.js", "i18n.js"),
        ("styles/light.json", "styles/light.json"),
        ("styles/dark.json", "styles/dark.json"),
    ):
        if safe_file(root, generated).read_bytes() != (source / original).read_bytes():
            raise ValueError(f"Generated asset differs from source: {generated}")
    for name in records:
        if name.startswith(("routing/", "rendering/", "ui/")):
            relative = name
            if safe_file(root, name).read_bytes() != (source / relative).read_bytes():
                raise ValueError(f"Generated module differs from source: {relative}")
    if destination.exists():
        raise FileExistsError(destination)
    for name, expected in records.items():
        if sha256_file(safe_file(root, name)) != expected:
            raise ValueError(f"Publication checksum mismatch: {name}")
    destination.mkdir(parents=True)
    try:
        for name in records:
            target = destination / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(safe_file(root, name), target)
            if sha256_file(target) != records[name]:
                raise ValueError(f"Publication changed while staging: {name}")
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
