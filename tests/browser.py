"""Real Chromium, HTTP, Web Workers and generated application; no API mocks."""

import json
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright
from test_model import build_fixture


def run(root, artifacts):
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
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=site)
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.server_port}/routes.html"
    errors, requests, console = [], [], []
    try:
        with sync_playwright() as playwright:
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
                assert not errors, errors
                print(
                    "PASS: preview, routing, profile, locale/theme, destination, lazy data"
                )
            except Exception:
                page.screenshot(path=str(artifacts / "failure.png"), timeout=10000)
                (artifacts / "failure.html").write_text(
                    page.content(), encoding="utf-8"
                )
                raise
            finally:
                (artifacts / "console.txt").write_text("\n".join(console + errors))
                (artifacts / "requests.txt").write_text("\n".join(requests))
                browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    artifacts = Path("/artifacts")
    artifacts.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        run(Path(temp), artifacts)
