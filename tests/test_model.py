"""Deterministic graph and publication regressions without network access."""

import base64
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from transport_map import cli, site_builder
from transport_map.osm_sources import source_signature
from transport_map.pedestrian import directed_street_reachability
from transport_map.publication import sha256_file, stage_publication
from transport_map.release_metadata import write_release_metadata
from transport_map.transfers import build_walk_transfers
from transport_map.transport_index import conservative_geometry_edge_lengths
from transport_map.vendor import verify_package

ROOT = Path(__file__).resolve().parent


class GraphTests(unittest.TestCase):
    def test_direction_and_terminal(self):
        nodes = [[0, 0], [50, 0], [100, 0], [150, 0], [75, 25]]
        edges = [[0, 1, 50, 2], [2, 3, 50, 1], [4, 1, 50, 13], [4, 2, 50, 12]]
        graph = {"nodes": nodes, "edges": edges, "terminal_nodes": [4]}
        stops = [{"walk_node": i} for i in range(len(nodes))]
        data = build_walk_transfers(graph, stops, 1000)
        rows = []
        for a, b in zip(data["offsets"], data["offsets"][1:]):
            rows.append(dict(zip(data["to"][a:b], data["meters"][a:b])))
        self.assertEqual(rows[0][4], 100)
        self.assertNotIn(2, rows[0])
        self.assertNotIn(0, rows[1])
        self.assertEqual(rows[4][3], 100)
        self.assertNotIn(1, rows[4])
        forward, reverse = directed_street_reachability(graph, [1, 0, 0, 0, 0])
        self.assertTrue(forward[4])
        self.assertFalse(forward[2])
        self.assertFalse(reverse[4])
        forward, reverse = directed_street_reachability(graph, [0, 0, 0, 1, 0])
        self.assertTrue(reverse[4])
        self.assertFalse(reverse[1])
        self.assertFalse(forward[4])

    def test_loop_geometry(self):
        coords = [
            [37.6, 55.75],
            [37.602, 55.75],
            [37.602, 55.751],
            [37.6, 55.751],
            [37.6, 55.75],
            [37.599, 55.75],
        ]
        shape = {"type": "LineString", "coordinates": coords}
        stops = [{"lon": x, "lat": y} for x, y in coords]
        reasons, anchors = [], []
        lengths = conservative_geometry_edge_lengths(
            shape,
            list(range(len(stops))),
            stops,
            "bus",
            reasons,
            anchors,
        )
        self.assertEqual(len(lengths), len(stops) - 1)
        self.assertTrue(all(value is not None and value > 0 for value in lengths))
        self.assertTrue(all(anchor is not None for anchor in anchors))

    def test_vendor_integrity(self):
        content = b"fixture package"
        expected = base64.b64encode(hashlib.sha512(content).digest()).decode("ascii")
        verify_package(content, expected)
        with self.assertRaises(ValueError):
            verify_package(content + b"!", expected)

    def test_source_hash_changes_with_content(self):
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "source.pbf"
            source.write_bytes(b"abc")
            before = source_signature([source])
            source.write_bytes(b"xyz")
            self.assertNotEqual(before, source_signature([source]))


def test_vendor(_cache, site, write_bytes):
    # Not used by browser E2E or deployment; no browser behavior is mocked.
    from transport_map.vendor import PACKAGES

    paths = []
    for _, _, _, folder, files in PACKAGES:
        for filename in (*files, "LICENSE"):
            name = f"vendor/{folder}/{filename.removeprefix('dist/')}"
            write_bytes(site / name, b"offline publication fixture\n")
            paths.append(name)
    return paths


def build_fixture(root, offline=False):
    """Use the real CLI. Only fast tests substitute the vendor download step."""
    root = Path(root)
    cache = root / "build"
    cache.mkdir(parents=True, exist_ok=True)
    output = root / "site" / "routes.html"
    args = [
        "build-transport-map.py",
        "--input-geojson",
        str(ROOT / "fixtures/routes.json"),
        "--walking-json",
        str(ROOT / "fixtures/walking.json"),
        "--no-mkad-clip",
        "--cache-dir",
        str(cache),
        "--output",
        str(output),
        "--report-json",
        str(cache / "audit.json"),
    ]

    from contextlib import nullcontext

    vendor = (
        patch.object(site_builder, "publish_vendor", test_vendor)
        if offline
        else nullcontext()
    )
    with vendor, patch("sys.argv", args):
        cli.main()
    return output


class PublicationTests(unittest.TestCase):
    def test_clean_build_refresh_stage_and_formatting(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            output = build_fixture(root, offline=True)
            site = output.parent
            config = json.loads((site / "routes-config.json").read_text())
            network = site / config["data_file"]
            original = sha256_file(network)
            self.assertTrue((root / "build/build-manifest.json").is_file())
            original_geometry = sha256_file(site / config["geometry_file"])
            args = [
                "build-transport-map.py",
                "--refresh-web-assets",
                "--output",
                str(output),
                "--cache-dir",
                str(root / "build"),
                "--circle-opacity",
                "60",
            ]
            with patch.object(site_builder, "publish_vendor", test_vendor), patch(
                "sys.argv", args
            ):
                cli.main()
            refreshed = json.loads((site / "routes-config.json").read_text())
            self.assertEqual(config["data_file"], refreshed["data_file"])
            self.assertEqual(config["data_identity"], refreshed["data_identity"])
            self.assertEqual(
                config["geometry_identity"], refreshed["geometry_identity"]
            )
            self.assertEqual(original, refreshed["data_identity"]["sha256"])
            self.assertEqual(
                original_geometry, refreshed["geometry_identity"]["sha256"]
            )
            self.assertEqual(
                original_geometry, sha256_file(site / refreshed["geometry_file"])
            )
            self.assertEqual(refreshed["initial_opacity"], 60)
            self.assertEqual(refreshed["data_file"], "routes-network.bin.gz")
            self.assertEqual(refreshed["geometry_file"], "routes-geometry.bin.gz")
            self.assertNotIn("asset_tag", refreshed)
            self.assertNotIn("module_dir", refreshed)
            self.assertNotIn("?v=", output.read_text())
            self.assertFalse(list(site.glob("modules-*")))
            source = ROOT.parent / "web"
            self.assertEqual(
                (site / "routes.js").read_bytes(), (source / "routes.js").read_bytes()
            )
            for folder in ("routing", "rendering", "ui"):
                for path in (source / folder).glob("*.js"):
                    self.assertEqual(
                        (site / folder / path.name).read_bytes(), path.read_bytes()
                    )
            site_builder.write_atomic_bytes(site / "unrelated.txt", b"keep")
            self.assertEqual(original, sha256_file(network))
            # Formatting generated text must not invalidate publication.
            for path in site.rglob("*.json"):
                payload = json.loads(path.read_text(encoding="utf-8"))
                path.write_text(
                    json.dumps(payload, indent=4, ensure_ascii=False) + "\n",
                    encoding="utf-8",
                )
            for pattern in ("*.js", "*.css"):
                for path in site.rglob(pattern):
                    path.write_bytes(path.read_bytes() + b"\n")
            output.write_text(
                output.read_text().replace(
                    'name="application-version" content=',
                    'name="application-version"\n content=',
                )
            )
            manifest = json.loads((site / "site-manifest.json").read_text())
            self.assertIsInstance(manifest["files"], list)
            self.assertNotIn(
                "site_manifest_sha256",
                json.loads((root / "build/build-manifest.json").read_text()),
            )
            web_manifest_path = site / "manifest.webmanifest"
            web_manifest = json.loads(web_manifest_path.read_text())
            self.assertEqual(web_manifest["display"], "standalone")
            self.assertEqual(web_manifest["start_url"], "./routes.html")
            self.assertEqual(web_manifest["scope"], "./")
            self.assertNotIn("id", web_manifest)
            self.assertIn(
                'rel="manifest" href="manifest.webmanifest"', output.read_text()
            )
            self.assertIn('name="apple-mobile-web-app-capable"', output.read_text())
            self.assertIn("manifest.webmanifest", manifest["files"])
            for icon in web_manifest["icons"]:
                self.assertIn(icon["src"], manifest["files"])
                self.assertTrue((site / icon["src"]).is_file())
            valid_manifest = web_manifest_path.read_bytes()
            web_manifest_path.unlink()
            with self.assertRaises(ValueError):
                stage_publication(site, root / "missing-web-manifest")
            web_manifest["start_url"] = "/"
            web_manifest_path.write_text(json.dumps(web_manifest))
            with self.assertRaises(ValueError):
                stage_publication(site, root / "invalid-web-manifest")
            web_manifest_path.write_bytes(valid_manifest)
            target = root / "staged"
            stage_publication(site, target)
            self.assertEqual((target / "index.html").read_bytes(), output.read_bytes())
            self.assertFalse((target / "unrelated.txt").exists())
            self.assertEqual(
                (target / "manifest.webmanifest").read_bytes(), valid_manifest
            )
            config_path = site / "routes-config.json"
            valid_config = config_path.read_bytes()
            wrong = json.loads(valid_config)
            wrong["data_identity"]["sha256"] = "0" * 64
            config_path.write_text(json.dumps(wrong))
            with self.assertRaisesRegex(ValueError, "resource identity"):
                stage_publication(site, root / "invalid-hash")
            config_path.write_bytes(valid_config)
            self.check_module_http(root, "site")
            self.check_module_http(root, "staged")
            build = root / "build"
            (build / "report.json").write_bytes((build / "audit.json").read_bytes())
            env = {
                "GITHUB_SHA": "a" * 40,
                "GITHUB_REPOSITORY": "owner/repo",
                "GITHUB_REF": "refs/tags/v0.26.0",
                "GITHUB_SERVER_URL": "https://github.com",
                "GITHUB_RUN_ID": "123",
                "GITHUB_RUN_ATTEMPT": "2",
            }
            write_release_metadata(build, target, env)
            info = json.loads((target / "build-info.json").read_text())
            self.assertEqual(info["commit"], env["GITHUB_SHA"])
            self.assertEqual(
                info["run_url"],
                "https://github.com/owner/repo/actions/runs/123/attempts/2",
            )
            checksums = dict(
                line.split("  ", 1)[::-1]
                for line in (target / "SHA256SUMS").read_text().splitlines()
            )
            self.assertEqual(
                checksums,
                {
                    path.relative_to(target).as_posix(): sha256_file(path)
                    for path in target.rglob("*")
                    if path.is_file() and path.name != "SHA256SUMS"
                },
            )
            catalog = site / "i18n/en.json"
            valid = catalog.read_bytes()
            catalog.write_bytes(b"not json")
            with self.assertRaises(ValueError):
                stage_publication(site, root / "invalid-json")
            self.assertFalse((root / "invalid-json").exists())
            catalog.write_bytes(valid)
            network.unlink()
            with self.assertRaises(ValueError):
                stage_publication(site, root / "invalid")
            self.assertFalse((root / "invalid").exists())

    def check_module_http(self, root, folder):
        import functools
        import http.server
        import re
        import threading
        import urllib.parse
        import urllib.request

        class QuietHandler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *_args):
                pass

        handler = functools.partial(QuietHandler, directory=str(root))
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                base = f"http://127.0.0.1:{server.server_port}/{folder}/"
                pending = [base + "routes.js", base + "routes-data-worker.js"]
                visited = set()
                while pending:
                    url = pending.pop()
                    if url in visited:
                        continue
                    visited.add(url)
                    self.assertTrue(url.startswith(base))
                    with urllib.request.urlopen(url, timeout=5) as response:
                        self.assertEqual(response.status, 200)
                        text = response.read().decode("ascii")
                    for relative in re.findall(
                        r'(?:from\s+|import\(\s*)["\'](\.[^"\']+)["\']', text
                    ):
                        pending.append(urllib.parse.urljoin(url, relative))
                expected = sum(
                    len(list((ROOT.parent / "web" / name).glob("*.js")))
                    for name in ("routing", "rendering", "ui")
                )
                self.assertEqual(len(visited), 2 + expected)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()


class EdgePredictionTests(unittest.TestCase):
    def test_chord_predictor_and_xor_preserve_weights(self):
        from transport_map.site_builder import (
            edge_length_predictor,
            pack_walking_payload,
        )

        nodes = [[0, 0], [3, 4], [3.1, 4.1], [200000000, 200000000]]
        edges = [[0, 1, 5, 1], [1, 2, 2.3, 11], [0, 3, 100, 1]]
        payload = pack_walking_payload({"walking": {"nodes": nodes, "edges": edges}})[
            "walking"
        ]
        self.assertEqual(payload["format"], "column-xor-varint-dm")
        self.assertEqual(edge_length_predictor(0, 0, 30, 40), 50)
        self.assertEqual(edge_length_predictor(0, 0, 2000000000, 2000000000), 0)
        expected = bytearray()
        for a, b, weight, _ in edges:
            point_a = [round(x * 10) for x in nodes[a]]
            point_b = [round(x * 10) for x in nodes[b]]
            residual = round(weight * 10) ^ edge_length_predictor(*point_a, *point_b)
            site_builder.encode_unsigned_varint(expected, residual)
        self.assertEqual(payload["edge_meters"], expected)
