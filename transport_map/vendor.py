"""Fetch exact, integrity-pinned browser distributions without npm."""

import base64
import hashlib
import io
import tarfile
import urllib.request
from pathlib import Path

# npm tarball SHA-512 integrity from registry metadata / OSM yarn.lock.
PACKAGES = (
    (
        "leaflet",
        "1.9.4",
        "nxS1ynzJOmOlHp+iL3FyWqK89GtNL8U8rvlMOsQdTTssxZwCXh8N2NB3GDQOL+"
        "YR3XnWyZAxwQixURb+FA74PA==",
        "leaflet",
        (
            "dist/leaflet.js",
            "dist/leaflet.css",
            "dist/images/layers.png",
            "dist/images/layers-2x.png",
            "dist/images/marker-icon.png",
            "dist/images/marker-icon-2x.png",
            "dist/images/marker-shadow.png",
        ),
    ),
    (
        "maplibre-gl",
        "4.7.1",
        "lgL7XpIwsgICiL82ITplfS7IGwrB1OJIw/pCvprDp2dhmSSEBgmPzYRvwYYYvJGJD7"
        "fxUv1Tvpih4nZ6VrLuaA==",
        "maplibre",
        (
            "dist/maplibre-gl-csp.js",
            "dist/maplibre-gl-csp-worker.js",
            "dist/maplibre-gl.css",
        ),
    ),
    (
        "@maplibre/maplibre-gl-leaflet",
        "0.0.22",
        "9p4DSPLUE5t0StXH/IcZw37/UL7Ekea4jcVdkSsb2jWI+sM3K7mYHLOnti/2wn+HqxG4"
        "jMVUHah7Xun3bs00AQ==",
        "bridge",
        ("leaflet-maplibre-gl.js",),
    ),
)


def verify_package(content, integrity):
    if hashlib.sha512(content).digest() != base64.b64decode(integrity, validate=True):
        raise ValueError("Browser dependency integrity mismatch")


def publish_vendor(cache_dir, site, write_bytes):
    """Only extract selected regular files, including upstream license notices."""
    cache = Path(cache_dir) / "vendor"
    paths = []
    for name, version, integrity, folder, files in PACKAGES:
        short = name.rsplit("/", 1)[-1]
        archive = cache / f"{short}-{version}.tgz"
        if archive.is_file():
            content = archive.read_bytes()
            verify_package(content, integrity)
        else:
            url = f"https://registry.npmjs.org/{name}/-/{short}-{version}.tgz"
            with urllib.request.urlopen(url, timeout=60) as response:
                content = response.read(64 * 1024 * 1024 + 1)
            if len(content) > 64 * 1024 * 1024:
                raise ValueError("Browser dependency exceeds size limit")
            verify_package(content, integrity)
            write_bytes(archive, content)
        with tarfile.open(fileobj=io.BytesIO(content), mode="r:gz") as package:
            notices = [
                m.name[8:]
                for m in package.getmembers()
                if m.isfile()
                and m.name.startswith("package/")
                and "/" not in m.name[8:]
                and m.name[8:].lower().startswith(("license", "notice"))
            ]
            if not notices:
                raise ValueError(f"Missing license notice: {name}")
            for filename in (*files, *notices):
                member = package.getmember("package/" + filename)
                if not member.isfile():
                    raise ValueError(f"Invalid browser dependency file: {filename}")
                relative = Path("vendor") / folder / filename.removeprefix("dist/")
                write_bytes(site / relative, package.extractfile(member).read())
                paths.append(relative.as_posix())
    return paths
