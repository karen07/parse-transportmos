# Map presentation and interaction

The splash uses a locally generated SVG of major roads. Boot preview mode does
not request the graph until the user chooses to open the map. Splash and map
initial camera must agree. Russian is the default locale; switching language
or theme must not reload the page or reset selection/camera. Map styling is
local; vector tiles remain external, libraries are locally published. URL state is handled
by `ui/share-state.js`: preserve unknown query parameters and never save camera
position or zoom. A target may be a point or a specific stop (see routing.md).
Geolocation is a one-shot, user-triggered request with cancellation; callbacks
from a superseded request are ignored. Approximate snap distance is visible.

## Home Screen web app

The HTML links the Web App Manifest and Apple touch icon, and requests
standalone display on iOS, including legacy Apple capability metadata.
Keep browser and standalone UI behavior identical, including the existing
viewport safe-area handling, locale, theme and geolocation. Installation is
user-triggered through the browser; it is not an offline mode or native binary.

## Browser recommendation

Required: Safari receives a localized, nonblocking startup warning recommending
Google Chrome on a desktop computer because coverage painting can be slow.
Use a best-effort Safari user-agent check only for this message. Other browsers
must not see it; never gate loading, routing, preview or controls on the check.
The warning uses the existing locale/theme system. It does not guarantee
performance in Chrome, particularly on iOS. No browser-specific renderer.
Acceptance: the warning is visible in Safari, hidden in Chrome and Firefox,
and switching language updates its text without reloading. Map startup is
unchanged. See `web/boot-loader.js`, `web/page.html`, `tests/validate-site.cjs`.

## Presentation layers

Coverage masks are progressive and ordered by initial walking, direct routes,
one transfer and two transfers. Each completed transport round can launch its
own walking wave; do not wait for all transport rounds to show the origin.
Viewport grid cells are visited in rectangular rings around the selected
point. This is geographic presentation order, not transit arrival time.
Do not reset completed masks when adding later tiers.

Background rail routes fade in from zoom 12, surface from 13.5, stops from 15,
route numbers from 15.5. Coverage stroke width interpolates from 10 pixels at
zoom 11 to 3 pixels at zoom 16. Focused routes remain visible independently of
background detail. Hidden layers retain their data, not full-size pixel
buffers, and do not block profile completion. Visible geometry may be loaded
on demand; a failed geometry request uses stop-chain fallback until retry succeeds.

`rendering/detail.js` owns zoom interpolation and ring traversal;
`rendering/geometry.js` reconstructs Python-selected anchors and fallback lines. Coverage Canvas scheduling and viewport state belong to `rendering/coverage.js`;
route/stop Canvas scheduling and map event coordination remain in `routes.js`. Do not use
rendered geometry as a routing graph. A station walking path must use the same
stop attachment as its itinerary. Estimated interchange hints may lack a
mapped drawable walk; do not invent a physical line to compensate.

## Performance metrics

`window.transportLastProfile` contains the final reachability report;
`transportCurrentProfile()` returns an active snapshot. `resultsReadyMs` and
`totalWallMs` distinguish search completion from visible queue completion.
`firstVisibleMs.coverageComposite` is first nonempty composite, not monitor
presentation. `routePaintDeferred` counts hidden work; `routePaintPending`
counts visible work. Canvas byte estimates omit internal GPU/browser copies.
No timing metric alone proves route correctness. The final report remains
available by default; verbose console logs and long-task observation require
`profile=1`. `longTasks.measured` indicates whether long-task observation started. Completion
and focus reuse use actual queue readiness, not the presence of a report.

## Query state and UI interfaces

Observed `web/ui/share-state.js#readShareState`, `#writeShareState`:

| Key | Input contract |
| --- | --- |
| `lat`, `lon` | Decimal coordinates, both valid, +/-90 and +/-180 |
| `to_lat`, `to_lon`, `to_stop` | Target requires origin; OSM stop ID optional |
| `modes` | Comma list: bus, tram, trolleybus, metro, mcc, rail; empty disables all |
| `walk` | Integer 1..15 minutes |
| `transfers` | Integer 0..2 |
| `time` | 0..185, multiples of 5; `unlimited` maps to 185 |
| `opacity`, `panel` | Integer 0..100 and 0..1 respectively |
| `alternative` | Integer 0..7; invalid defaults to 0 |
| `route`, `tier` | Focus key and tier 0..2; emitted only without target |
| `lang`, `theme` | Selected locale and light/dark |
| `boot-preview` | 1 holds map opening; does not cancel already started load |

Invalid numeric settings return null (caller applies defaults); coordinates
are serialized to six decimals. Unknown parameters survive; obsolete camera
keys `map_lat`, `map_lon`, `zoom` are removed. `boot-theme.js` precedence:
valid URL, valid localStorage (`transport-map-boot-theme`), light default.
Theme updates use history.replaceState, dispatch `transport-theme-change`.
Storage failure is tolerated. `language.js`: valid URL locale, then valid saved `transport-map-language`,
then Russian. Normalize lowercase and fall back to primary language code. Locale catalog
contract (`transport_map/i18n.py#load_catalogs`): valid locale filename, name,
string messages, same keys and placeholder multiset as English; Russian is
required. Build escapes default template text and publishes catalog index.

`ui/location.js#createLocationRequest`: secure context required, no watch;
getCurrentPosition with high accuracy, maximumAge=0, timeout=15000 ms. Toggle
cancels by generation token, not a browser abort. Validate finite coordinates
and nonnegative accuracy; permission/unavailable/timeout are distinct statuses.

`rendering/deferred-geometry.js#createDeferredGeometry`: deferred -> loading ->
ready or failed. One pending promise shared by callers. Install before ready;
on failure preserve fallback and set retry deadline now+5000 ms; another
ensure call after deadline retries (not a background timer). Clear pending in
finally. Source anchors: `web/routes.js` geometryLoader, `tests/model.mjs`.

## Single coverage pipeline (required)

Only the progressive round-driven coverage pipeline is supported. Each tier
owns one independent heap traversal; heap entries need only a vertex and
budget. Preserve generation cancellation, terminal restrictions, partial
origin intervals and mask ordering. Route focus may reuse completed base
presentation without depending on whether a diagnostic report is enabled.
Detailed console diagnostics should not determine correctness or readiness.

The renderer receives the coverage result and notification of completed tiers.
Keep all four masks, opacity, colors, geographic rings, zoom hide/rebuild,
tiny-cell filtering and partial edge rules unchanged. The app observes paint
readiness and diagnostic counters, but does not own the coverage queues.
A single animation-frame scheduler
coalesces viewport redraw and painting; wheel debounce is retained. The
coverageComposite count is reset per new result, rather than cumulative.

## Coverage storage and GPU backend

Settled flags are bitsets indexed by original walking vertex. Coverage masks
retain tier order and fractional edge clipping. WebGL2 is an optional
accelerated raster backend, enabled by default when available. Use
`?coverage-gpu=0` to force Canvas 2D. It batches
round-capped segments into a WebGL2 scratch canvas, then composites into the
existing Canvas 2D masks. CPU selection and clipping are unchanged. Context
setup or draw failure falls back to Canvas 2D. No GPU result may alter routing.
The actual GPU path and its performance still require browser acceptance.

For each selection and viewport, retain the ring-ordered visible edge IDs
from the first non-origin index pass and reuse them for subsequent tiers.
Invalidate on clear or viewport redraw. The origin retains its bounded scan.
The diagnostic profile records per-tier round receipt, wave receipt, index
completion, first nonempty mask composite and completed mask composite, all
relative to query start. Compositing timestamps are not display timestamps.

Coverage queues use bounded Uint32 chunks instead of growing JavaScript arrays.
Clear releases all chunks; no full-queue copy is needed during append. GPU
batches are bounded by actual segment capacity and the frame deadline, not
by a smaller scanned-edge limit when most edges are rejected by tiny-cell
filtering. Preserve order, clipping, and CPU fallback. Report queue bytes
and GPU batch counts for measurement; these are not browser heap totals.

## Privacy boundary

The share URL contains selected coordinates, including user-triggered
geolocation; sharing or opening it can expose those coordinates to recipients,
browser history and the page server. GPS accuracy is not serialized. The app
does not watch location or persist coordinates separately in localStorage.
External tile providers receive the viewed area through tile requests.
`web/page.html` sets the strict-origin referrer policy; it does not prevent
the site origin itself from seeing a request URL. See `web/ui/share-state.js`,
`web/ui/location.js`, and `web/routes.js` for the state flow.

## 0.26.0 startup cache

The boot loader passes `data_identity` and deferred geometry passes
`geometry_identity` to the data Worker. A hit emits `READING CACHE` / localized
cached-graph detail rather than download progress. Installed standalone mode
requests `navigator.storage.persist()` best-effort, without blocking startup.
Cache correctness and fallback belong to [binary-format](binary-format.md).
