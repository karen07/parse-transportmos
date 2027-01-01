#!/usr/bin/env python3
"""Real Chromium, WebKit, HTTP and Web Workers; no API mocks."""

import argparse
import json
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from playwright.sync_api import sync_playwright
from test_model import build_fixture

# Use the production Worker; its READING CACHE phase follows SHA-256 verification.
WORKER_LOAD = """async config => {
        const results = [];
        for (const [file, identity, geometryOnly] of [
            [config.data_file, config.data_identity, false],
            [config.geometry_file, config.geometry_identity, true],
        ]) {
            const phases = [];
            const worker = new Worker(config.data_worker_file);
            try {
                await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(Error('Worker timeout: ' + file)), 60000);
                    const finish = error => {
                        clearTimeout(timer);
                        if (error) reject(Error(error)); else resolve();
                    };
                    worker.onerror = event => finish(event.message || 'Worker error');
                    worker.onmessage = ({ data }) => {
                        if (data.type === 'phase') phases.push(data.stage);
                        if (data.type === 'error') finish(data.message);
                        if (data.type === 'ready') {
                            const items = geometryOnly ? data.data.geometries : data.data.stops;
                            finish(items.length ? null : 'Empty fixture');
                        }
                    };
                    worker.postMessage({ url: new URL(file, location.href).href,
                        identity, geometryOnly });
                });
            } finally {
                worker.terminate();
            }
            results.push({file, phases});
        }
        return {results, secure: isSecureContext};
    }"""


def check_cache_pass(result, config, warm):
    files = [config["data_file"], config["geometry_file"]]
    assert result["secure"], result
    assert [item["file"] for item in result["results"]] == files, result
    assert all(
        ("READING CACHE" in item["phases"]) == warm for item in result["results"]
    ), result


def check_webkit_cache(
    playwright, url, config, binary_requests, block_binary, artifacts
):
    # Closing a persistent context closes its browser. Relaunch the same profile
    # to test disk persistence, not just reuse within one browser process.
    page_url = url.rsplit("/", 1)[0] + "/cache-test.html"
    expected_requests = [
        urlsplit(urljoin(url, config[file_key])).path
        + "?sha256="
        + config[identity_key]["sha256"]
        for file_key, identity_key in (
            ("data_file", "data_identity"),
            ("geometry_file", "geometry_identity"),
        )
    ]
    start = len(binary_requests)
    console = []

    def load_pass(profile, name):
        with playwright.webkit.launch_persistent_context(profile) as context:
            page = context.pages[0] if context.pages else context.new_page()
            page.on(
                "console", lambda message: console.append(f"{name}: {message.text}")
            )
            page.on("pageerror", lambda error: console.append(f"{name}: {error}"))
            page.goto(page_url)
            result = page.evaluate(WORKER_LOAD, config)
            print(f"WebKit {name}:", result, flush=True)
            return result

    try:
        with tempfile.TemporaryDirectory() as profile:
            cold = load_pass(profile, "cold")
            check_cache_pass(cold, config, warm=False)
            assert binary_requests[start:] == expected_requests, binary_requests
            block_binary.set()
            try:
                warm = load_pass(profile, "warm")
                check_cache_pass(warm, config, warm=True)
                assert binary_requests[start:] == expected_requests, binary_requests
            finally:
                block_binary.clear()
    finally:
        (artifacts / "webkit-console.txt").write_text(
            "\n".join(console), encoding="utf-8"
        )
        (artifacts / "webkit-binary-requests.txt").write_text(
            "\n".join(binary_requests), encoding="utf-8"
        )
    print("PASS: WebKit worker gzip and binary cache across browser restart")


def run(root, artifacts, engine):
    output = build_fixture(root)
    site = output.parent
    config = json.loads((site / "routes-config.json").read_text())
    # A real local GeoJSON map source avoids external tile server flakiness.
    # The same MapLibre renderer, Leaflet bridge, scripts and workers are used.
    for theme, color in (("light", "#dddddd"), ("dark", "#333333")):
        style = {
            "version": 8,
            "sources": {
                "fixture": {
                    "type": "geojson",
                    "data": {
                        "type": "Feature",
                        "properties": {},
                        "geometry": {
                            "type": "Polygon",
                            "coordinates": [
                                [[35, 54], [40, 54], [40, 57], [35, 57], [35, 54]]
                            ],
                        },
                    },
                }
            },
            "layers": [
                {
                    "id": "fixture",
                    "type": "fill",
                    "source": "fixture",
                    "paint": {"fill-color": color},
                }
            ],
        }
        (site / "styles" / (theme + ".json")).write_text(json.dumps(style))
    (site / "cache-test.html").write_text("Cache test", encoding="ascii")
    binary_requests = []
    block_binary = threading.Event()

    class RequestHandler(SimpleHTTPRequestHandler):
        def do_GET(self):
            if urlsplit(self.path).path.endswith(".bin.gz"):
                binary_requests.append(self.path)
                if block_binary.is_set():
                    self.send_error(503, "Binary download forbidden during cache test")
                    return
            super().do_GET()

    server = ThreadingHTTPServer(
        ("127.0.0.1", 0), partial(RequestHandler, directory=site)
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.server_port}/routes.html"
    errors, requests, console = [], [], []
    try:
        with sync_playwright() as playwright:
            if engine == "webkit":
                check_webkit_cache(
                    playwright, url, config, binary_requests, block_binary, artifacts
                )
                return
            browser = playwright.chromium.launch(args=["--enable-unsafe-swiftshader"])
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("console", lambda message: console.append(message.text))
            page.on("request", lambda request: requests.append(request.url))
            try:
                page.goto(
                    url + "?boot-preview=1&lat=55.75&lon=37.6&walk=5&transfers=2",
                    wait_until="networkidle",
                )
                page.wait_for_function(
                    "!document.getElementById('boot-preview-toggle').hidden"
                )
                assert not any(config["data_file"] in request for request in requests)
                page.locator("#boot-preview-toggle").click()
                page.wait_for_function(
                    "window.transportLastProfile !== null && "
                    "window.transportLastProfile !== undefined",
                    timeout=60000,
                )
                assert int(page.locator("#nearby-count").inner_text()) > 0
                assert int(page.locator("#direct-route-count").inner_text()) > 0
                assert page.evaluate("window.transportLastProfile.graph.stops") == 3
                assert not any(
                    config["geometry_file"] in request for request in requests
                )
                page.locator("#info [data-lang='en']").click()
                page.wait_for_function("document.documentElement.lang === 'en'")
                page.locator("#info [data-theme-value='dark']").click()
                page.wait_for_function(
                    "new URL(location.href).searchParams.get('theme') === 'dark'"
                )
                page.goto(
                    url + "?lat=55.75&lon=37.6&to_lat=55.75&to_lon=37.602"
                    "&to_stop=n2&walk=5&transfers=2"
                )
                page.locator("#trip-panel").wait_for(state="visible", timeout=60000)
                assert any(config["geometry_file"] in request for request in requests)
                assert page.locator("#trip-steps").inner_text().strip()
                page.wait_for_function(
                    """async () => {
                    const cache = await caches.open('transport-map-binary-v1');
                    return (await cache.keys()).length === 2;
                }""",
                    timeout=60000,
                )
                # The same browser context must reuse both verified binary resources.
                requests.clear()
                console.clear()
                page.reload()
                page.locator("#trip-panel").wait_for(state="visible", timeout=60000)
                page.wait_for_function(
                    "document.querySelector('#trip-steps').innerText.trim()"
                )
                for _ in range(100):
                    if sum("Binary cache hit" in line for line in console) >= 2:
                        break
                    page.wait_for_timeout(100)
                assert sum("Binary cache hit" in line for line in console) >= 2, console
                assert not any(config["data_file"] in request for request in requests)
                assert not any(
                    config["geometry_file"] in request for request in requests
                )
                assert not errors, errors
                print(
                    "PASS: Chromium preview, routing, locale/theme, lazy data and cache"
                )
            except Exception:
                try:
                    page.screenshot(path=str(artifacts / "failure.png"), timeout=10000)
                    (artifacts / "failure.html").write_text(
                        page.content(), encoding="utf-8"
                    )
                except Exception as diagnostic_error:
                    print(f"Browser diagnostics unavailable: {diagnostic_error}")
                raise
            finally:
                (artifacts / "console.txt").write_text("\n".join(console + errors))
                (artifacts / "requests.txt").write_text("\n".join(requests))
                browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=("chromium", "webkit"), default="chromium")
    parser.add_argument("--artifacts", type=Path, default=Path("tests/.artifacts"))
    args = parser.parse_args()
    args.artifacts.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        run(Path(temp), args.artifacts, args.engine)
