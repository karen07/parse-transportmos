import { readShareState, writeShareState } from './ui/share-state.js';
import { createLocationRequest } from './ui/location.js';
import { zoomFade } from './rendering/detail.js';
import { createCoverageRenderer } from './rendering/coverage.js';
import { createCoverageEngine } from './routing/coverage.js';
import { cacheGetRecent, cacheSetBounded } from './routing/cache.js';
import {
    legParts,
    legStartStopIndex,
    legEndStopIndex,
    relationKey,
    stopAllowsBoarding,
    stopAllowsAlighting,
} from './routing/legs.js';
import { createWalkingRouter, WALK_APPROX_SNAP_METERS } from './routing/walking.js';
import { createRouteGeometry } from './rendering/geometry.js';
import { createDeferredGeometry } from './rendering/deferred-geometry.js';
import { createItineraryOrdering } from './routing/itinerary-order.js';
import { createRaptorEngine } from './routing/raptor.js';
import { createReachabilitySearch } from './routing/reachability.js';
import { createContinuationPolicy } from './routing/continuations.js';
import { createTravelMetrics, MODE_DISTANCE_FACTORS } from './routing/metrics.js';
import { createEngineClient } from './routing/engine-client.js';
import {
    MODE_SPEEDS,
    estimatedBoardingWait,
    BUS_SPEED_M_PER_MIN,
    STOP_DELAY_MIN,
    WALK_PREFERENCE_EXTRA,
    MAX_EVIDENCE_PER_PATH,
    RAPTOR_ROUNDS,
    MAX_RAPTOR_ONBOARD_LABELS,
    MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE,
    MAX_RAPTOR_TRANSFER_LABELS_PER_STOP,
    REACHABILITY_CACHE_LIMIT,
} from './routing/settings.js';

let transportConfig = null;

function loadExternalScript(url, isLoaded) {
    return new Promise((resolve, reject) => {
        if (isLoaded()) {
            resolve();
            return;
        }

        const script = document.createElement('script');
        script.src = url;
        script.onload = () => {
            if (isLoaded()) {
                resolve();
            } else {
                reject(new Error('Map library did not initialize: ' + url));
            }
        };
        script.onerror = () => {
            reject(new Error('Failed to load map library: ' + url));
        };
        document.head.appendChild(script);
    });
}

function mapLabelExpression() {
    const lang = transportI18n.language;
    const names =
        lang === 'en'
            ? ['name:en', 'name_en', 'name:latin', 'name']
            : ['name:' + lang, 'name_' + lang, 'name', 'name:latin'];
    return ['coalesce', ...names.map((name) => ['get', name]), ''];
}

function localizeMapStyle(style) {
    for (const layer of style.layers) {
        if (layer.type === 'symbol' && layer.layout?.['text-field']) {
            layer.layout['text-field'] = mapLabelExpression();
        }
    }
}

async function loadMapStyles() {
    const styles = {};
    await Promise.all(
        ['light', 'dark'].map(async (theme) => {
            const url = new URL('styles/' + theme + '.json', document.baseURI);
            const response = await fetch(url, { cache: 'no-cache' });
            if (!response.ok) throw new Error('Map style HTTP ' + response.status);
            const style = await response.json();
            localizeMapStyle(style);
            styles[theme] = style;
        }),
    );
    return styles;
}

async function loadMapLibraries() {
    await loadExternalScript('vendor/leaflet/leaflet.js', () => !!window.L);
    await loadExternalScript('vendor/maplibre/maplibre-gl-csp.js', () => !!window.maplibregl);
    // v4 CSP bundle with a same-origin classic Worker: no blob: exception.
    window.maplibregl.setWorkerUrl(
        new URL(transportConfig.maplibre_worker_file, document.baseURI).href,
    );
    await loadExternalScript('vendor/bridge/leaflet-maplibre-gl.js', () => !!window.L.maplibreGL);
}

const RAIL_ROUTE_MIN_ZOOM = 12.0;
const SURFACE_ROUTE_MIN_ZOOM = 13.5;
const STOP_MIN_ZOOM = 15.0;
const ROUTE_LABEL_MIN_ZOOM = 15.5;

const ROUTE_LINE_WIDTHS = [3.2, 2.2, 1.7];
const ROUTE_LINE_OPACITIES = [0.72, 0.38, 0.26];

// One-shot browser geolocation. Invalidating the token ignores callbacks from
// a request superseded by a manual selection or a second button press.

(async () => {
    const initialShare = readShareState(new URL(location.href).searchParams);
    const bootStarted = performance.now();
    console.info('[map] BOOT START');
    // Read the tiny generated configuration before starting the expensive work.
    const configUrl = document.querySelector('meta[name="transport-config"]').content;
    const configResponse = await fetch(new URL(configUrl, document.baseURI), { cache: 'no-cache' });
    if (!configResponse.ok) {
        throw new Error('Failed to load site config: HTTP ' + configResponse.status);
    }
    transportConfig = await configResponse.json();
    if (
        transportConfig.version !==
        document.querySelector('meta[name="application-version"]').content
    ) {
        throw new Error('Inconsistent site assets; reload the page');
    }
    // Installed web apps may qualify for persistent storage. Never block startup.
    if (navigator.standalone || matchMedia('(display-mode: standalone)').matches) {
        Promise.resolve()
            .then(() => navigator.storage?.persist?.())
            .catch(() => {});
    }
    // Library scripts and large compressed network payload load concurrently.
    const [data, , mapStyles] = await Promise.all([
        loadTransportData(transportConfig),
        loadMapLibraries(),
        loadMapStyles(),
    ]);
    bootPhase('RENDERING MAP', 'Preparing controls and map layers...');
    console.info('[map] BOOT libraries', Math.round(performance.now() - bootStarted), 'ms');
    console.info('[map] BOOT data decoded', Math.round(performance.now() - bootStarted), 'ms');

    const WALK_SPEED_M_PER_MIN = transportConfig.walk_speed;
    const MAX_TRIP_ALTERNATIVES = 8;
    const REASONABLE_TIME_FACTOR = 1.5;
    const REASONABLE_TIME_EXTRA_MIN = 10.0;
    const GRID_SIZE = transportConfig.grid_size;
    const EARTH_RADIUS_M = 6371000.0;

    const ORIGIN_LON = transportConfig.origin_lon;
    const ORIGIN_LAT = transportConfig.origin_lat;
    const ORIGIN_LAT_RAD = (ORIGIN_LAT * Math.PI) / 180.0;

    const stops = data.stops;
    const routes = data.routes;
    const engineClient = createEngineClient(data.engineWorker, routes);
    // Geometry is not needed by RAPTOR or the walking wave. Fetch once when
    // a visible route, focused route, or destination itinerary needs it.
    const geometryLoader = createDeferredGeometry({
        available: !!transportConfig.geometry_file,
        load: () =>
            new Promise((resolve, reject) => {
                const worker = new Worker(
                    new URL(transportConfig.data_worker_file, document.baseURI),
                );
                worker.onmessage = ({ data: message }) => {
                    if (message.type !== 'ready' && message.type !== 'error') return;
                    worker.terminate();
                    if (message.type === 'error') reject(new Error(message.message));
                    else resolve(message.data);
                };
                worker.onerror = (event) => {
                    worker.terminate();
                    reject(new Error(event.message || 'Geometry Worker failed'));
                };
                worker.postMessage({
                    url: new URL(transportConfig.geometry_file, document.baseURI).href,
                    geometryOnly: true,
                    identity: transportConfig.geometry_identity,
                });
            }),
        install: (payload) => routeGeometry.installGeometry(payload, data.geometry_id),
        onReady: () => {
            routePaintGeometryCache.clear();
            redrawProgressiveRoutes();
        },
        onError: (error) => {
            console.error('[map] Geometry unavailable; using stop chains', error);
            showLocationStatus('geometryUnavailable');
        },
        onSettled: () => {
            scheduleRoutePaint();
            checkRenderIdle();
        },
    });
    const ensureRouteGeometry = geometryLoader.ensure;

    const modeInputs = Array.from(document.querySelectorAll('.mode-input'));
    if (initialShare.modes !== null) {
        for (const input of modeInputs) input.checked = initialShare.modes.includes(input.value);
    }
    function selectedTransportModes() {
        const modes = new Set(
            modeInputs.filter((input) => input.checked).map((input) => input.value),
        );
        if (modes.delete('rail')) {
            modes.add('mcd');
            modes.add('train');
        }
        return modes;
    }
    let enabledModes = selectedTransportModes();

    function isRouteEnabled(routeKey) {
        const route = routes[routeKey];
        return !!route && enabledModes.has(route.mode || route.route);
    }

    function boardingWaitForRoute(routeKey) {
        return estimatedBoardingWait(routes[routeKey]);
    }

    const TEXT = transportI18n.messages;

    const walkTimeInput = document.getElementById('walk-time');
    const transferCountInput = document.getElementById('transfer-count');
    const travelTimeLimitInput = document.getElementById('travel-time-limit');
    const circleOpacityInput = document.getElementById('circle-opacity');
    const infoCollapseInput = document.getElementById('info-collapse');
    for (const [input, value] of [
        [walkTimeInput, initialShare.walk],
        [transferCountInput, initialShare.transfers],
        [travelTimeLimitInput, initialShare.time],
        [circleOpacityInput, initialShare.opacity],
    ]) {
        if (value !== null) input.value = String(value);
    }
    if (initialShare.panel !== null) infoCollapseInput.checked = initialShare.panel === 1;
    const walkTimeValue = document.getElementById('walk-time-value');
    const transferModeValue = document.getElementById('transfer-mode-value');
    const travelTimeLimitValue = document.getElementById('travel-time-limit-value');
    const transferLabel = document.getElementById('transfer-label');
    const circleOpacityValue = document.getElementById('circle-opacity-value');
    const legendOriginText = document.getElementById('legend-origin-text');
    const analysisSummary = document.getElementById('analysis-summary');
    const tripPanel = document.getElementById('trip-panel');
    const tripTitle = document.getElementById('trip-title');
    const tripAlternatives = document.getElementById('trip-alternatives');
    const tripSteps = document.getElementById('trip-steps');
    const tripBackTop = document.getElementById('trip-back-top');
    const tripBack = document.getElementById('trip-back');
    const resetOrigin = document.getElementById('reset-origin');
    const timingStatus = document.getElementById('timing-status');
    timingStatus.dataset.i18nDynamic = 'true';
    let timingText = () => TEXT.ready;
    function setTiming(format) {
        timingText = format;
        timingStatus.textContent = format();
    }

    const TRAVEL_TIME_INFINITY_SLIDER_VALUE = 185;
    let walkMinutes = Number(walkTimeInput.value);
    let walkRadius = walkMinutes * WALK_SPEED_M_PER_MIN;
    let maxTransfers = Number(transferCountInput.value);
    let maxTravelMinutes =
        Number(travelTimeLimitInput.value) === TRAVEL_TIME_INFINITY_SLIDER_VALUE
            ? Infinity
            : Number(travelTimeLimitInput.value);
    let circleOpacity = Number(circleOpacityInput.value) / 100.0;
    let selectedPoint = null;
    let selectedRouteFocus = null;
    let presentationFocus = false;
    let basePresentationKey = null;
    let renderFrame = null;
    let renderGeneration = 0;
    // Profiling reports wall time to FULLY IDLE, not just the end of RAPTOR.
    // Measurement overhead is deliberately small: aggregate once per frame/batch.
    let runProfile = null;
    let runSerial = 0;
    const PROFILE_HEARTBEAT_MS = 5000;
    const verboseProfile = new URLSearchParams(location.search).get('profile') === '1';

    function profileElapsed(p) {
        return Math.round(performance.now() - p.started);
    }

    function canvasAllocation() {
        const bytes = (canvas) => canvas.width * canvas.height * 4;
        const coverage = coverageRenderer.bytes();
        const routes = [...routeCanvases, routeLabelCanvas].reduce((n, c) => n + bytes(c), 0);
        const stops = bytes(stopCanvas);
        return { coverage, routes, stops, total: coverage + routes + stops };
    }

    function routeQueueCounts(remaining = false, visible = null) {
        const counts = [0, 0, 0];
        for (let i = 0; i < routeEdgeRecords.length; ++i) {
            if (visible !== null && visible !== routeQueueVisible(i)) continue;
            counts[Math.floor(i / 2)] +=
                routeEdgeRecords[i].length - (remaining ? routeCanvasCursors[i] : 0);
        }
        return counts;
    }

    function profileSnapshot(p) {
        const wave = p.wave;
        const walk = wave ? wave.stats() : null;
        const stopPending = Math.max(0, stopPaintQueue.length - stopPaintCursor);
        return {
            elapsedMs: profileElapsed(p),
            phase: p.finished
                ? 'Fully idle'
                : p.searchDone
                  ? wave && !wave.idle()
                      ? 'Walking coverage wave'
                      : 'Finishing Canvas'
                  : p.currentPhase,
            zoom: map.getZoom(),
            visibility: {
                rail: zoomFade(map.getZoom(), RAIL_ROUTE_MIN_ZOOM),
                surface: zoomFade(map.getZoom(), SURFACE_ROUTE_MIN_ZOOM),
                stops: zoomFade(map.getZoom(), STOP_MIN_ZOOM),
                routeLabels: zoomFade(map.getZoom(), ROUTE_LABEL_MIN_ZOOM),
            },
            transportDone: p.searchDone,
            geometryState: geometryLoader.state,
            wave: walk,
            ...coverageRenderer.snapshot(),
            routeEdges: routeQueueCounts(),
            routePaintPending: routeQueueCounts(true, true),
            routePaintDeferred: routeQueueCounts(true, false),
            stopCount: displayedStopIndexes.size,
            visibleStopCount: visibleStopIndexes.size,
            canvasBytesEstimate: canvasAllocation(),
            engineWorker: engineClient.available,
            contraction: walking.contraction || null,
            walkingIndex: walkingRouter.getGrid()
                ? {
                      type: walkingRouter.getGrid().dense ? 'csr' : 'sparse',
                      bytes: walkingRouter.getGrid().bytes,
                  }
                : null,
            cacheEntries: {
                reachability: reachabilitySearchCache.size,
                itineraries: itineraryCache.size,
                walkingPoints: walkPointCache.size,
                boarding: boardingOptionsCache.size,
                routeEdgeMetrics: routeEdgeMetricsCache.size,
                routePaintGeometry: routePaintGeometryCache.size,
            },
            stopPaintPending: stopPending,
            stopRedrawPending: stopCanvasRedrawItems.length - stopCanvasRedrawIndex,
            cpuMs: { ...p.cpu },
            frames: { ...p.frames },
            evidenceEvents: p.evidenceEvents,
            tierTiming: p.tierTiming,
            workerPhases: p.workerPhases,
            workerEvidence: p.workerEvidence,
            raptorPruned: Object.fromEntries(
                Object.entries(raptorPruned).map(([key, count]) => [
                    key,
                    count - (p.prunedBefore[key] || 0),
                ]),
            ),
            longTasks: { ...p.longTasks },
        };
    }

    function renderPending(p) {
        if (!p.searchDone || !p.wave || !p.wave.idle()) return true;
        if (coverageRenderer.pending()) return true;
        if (routePaintFrame !== null || routeViewFrame !== null || routeCanvasZooming) return true;
        if (hasPendingRoutePaint()) return true;
        if (
            stopPaintFrame !== null ||
            stopCanvasRedrawFrame !== null ||
            stopCanvasRepaintTimer !== null ||
            stopCanvasZooming
        )
            return true;
        if (stopPaintCursor < stopPaintQueue.length) return true;
        if (stopCanvasRedrawIndex < stopCanvasRedrawItems.length) return true;
        return false;
    }

    function profileUpdateStatus(p) {
        if (!p || p !== runProfile) return;
        const seconds = (profileElapsed(p) / 1000).toFixed(1);
        if (p.searchDone) {
            setTiming(() =>
                transportI18n.t('resultsDrawing', {
                    result: (p.resultsReadyMs / 1000).toFixed(1),
                    total: seconds,
                }),
            );
        } else {
            setTiming(() =>
                transportI18n.t('phaseTime', {
                    phase: transportI18n.label(p.currentPhase),
                    seconds,
                }),
            );
        }
    }

    function finishRenderWhenIdle(p) {
        if (p !== runProfile || p.finished || renderPending(p)) return;
        if (p.finalFrame) return;
        // Wait for the browser to present the final completed Canvas frame.
        p.finalFrame = requestAnimationFrame(() => {
            p.finalFrame = null;
            if (p !== runProfile || p.finished || renderPending(p)) return;
            p.finished = true;
            clearInterval(p.timer);
            if (p.longTaskObserver) {
                recordLongTasks(p, p.longTaskObserver.takeRecords());
                p.longTaskObserver.disconnect();
            }
            if (!selectedRouteFocus && coverageRenderer.hasResult())
                basePresentationKey = selectionKey();
            const report = {
                applicationVersion: transportConfig.version,
                run: p.serial,
                settings: p.settings,
                totalWallMs: profileElapsed(p),
                resultsReadyMs: p.resultsReadyMs,
                graph: {
                    walkNodes: walkNodes.length,
                    walkEdges: walkEdges.length,
                    stops: stops.length,
                    routeKeys: Object.keys(routes).length,
                },
                phases: p.phases,
                cpuMs: p.cpu,
                frames: p.frames,
                firstVisibleMs: p.firstVisible,
                tierTiming: p.tierTiming,
                workerPhases: p.workerPhases,
                workerEvidence: p.workerEvidence,
                final: profileSnapshot(p),
                longTasks: p.longTasks,
            };
            window.transportLastProfile = report;
            setTiming(() =>
                transportI18n.t('resultsDone', {
                    result: (report.resultsReadyMs / 1000).toFixed(1),
                    total: (report.totalWallMs / 1000).toFixed(1),
                }),
            );
            if (verboseProfile) {
                console.info('[map] FULLY IDLE', report.totalWallMs + ' ms');
                console.table(p.phases);
                console.info('[map] FINAL REPORT (copy window.transportLastProfile)', report);
            }
        });
    }

    function checkRenderIdle() {
        if (runProfile && runProfile.searchDone) finishRenderWhenIdle(runProfile);
    }

    function profileMarkPaint(name, elapsed, count = 0) {
        const p = runProfile;
        if (!p || p.finished) return;
        p.cpu[name] = (p.cpu[name] || 0) + elapsed;
        p.frames[name] = (p.frames[name] || 0) + 1;
        p.frames[name + 'Items'] = (p.frames[name + 'Items'] || 0) + count;
        if (!p.firstVisible[name] && count > 0) {
            p.firstVisible[name] = profileElapsed(p);
            if (verboseProfile) console.info('[map] FIRST', name, p.firstVisible[name] + ' ms');
        }
        if (p.searchDone) finishRenderWhenIdle(p);
    }

    function profilePhaseStart(name) {
        const p = runProfile;
        if (!p || p.finished) return;
        p.currentPhase = name;
        p.active[name] = performance.now();
        if (verboseProfile) console.info('[map] START', name, '+' + profileElapsed(p) + ' ms');
        profileUpdateStatus(p);
    }

    function profilePhaseEnd(name, details = null) {
        const p = runProfile;
        if (!p || p.finished || p.active[name] === undefined) return;
        const started = p.active[name];
        delete p.active[name];
        const elapsed = Math.round(performance.now() - started);
        p.phases.push({
            phase: name,
            startMs: Math.round(started - p.started),
            endMs: profileElapsed(p),
            wallMs: elapsed,
            details: details || '',
        });
        if (verboseProfile) console.info('[map] DONE', name, elapsed + ' ms', details || '');
        profileUpdateStatus(p);
    }

    function profileAbort(reason) {
        const p = runProfile;
        if (!p || p.finished) return;
        clearInterval(p.timer);
        if (p.longTaskObserver) p.longTaskObserver.disconnect();
        if (p.finalFrame !== null) cancelAnimationFrame(p.finalFrame);
        p.finished = true;
        if (verboseProfile)
            console.info(
                '[map] ABORT',
                reason,
                '+' + profileElapsed(p) + ' ms',
                profileSnapshot(p),
            );
        setTiming(() => transportI18n.t('stopped', { reason: transportI18n.label(reason) }));
        runProfile = null;
    }

    function profileTier(tier, metric) {
        const p = runProfile;
        if (!p || p.finished) return;
        const name = ['direct', 'oneTransfer', 'twoTransfers', 'walking'][tier];
        if (name) p.tierTiming[name][metric] ??= profileElapsed(p);
    }

    function recordLongTasks(p, entries) {
        for (const entry of entries) {
            if (entry.startTime < p.started) continue;
            p.longTasks.count++;
            p.longTasks.totalMs += entry.duration;
            p.longTasks.maxMs = Math.max(p.longTasks.maxMs, entry.duration);
            if (p.longTasks.entries.length < 100)
                p.longTasks.entries.push({
                    startMs: Math.round(entry.startTime - p.started),
                    durationMs: entry.duration,
                });
        }
    }

    function profileBegin(token) {
        const p = {
            token,
            serial: ++runSerial,
            started: performance.now(),
            finished: false,
            searchDone: false,
            resultsReadyMs: null,
            wave: null,
            finalFrame: null,
            currentPhase: 'Preparing',
            active: {},
            phases: [],
            cpu: {},
            frames: {},
            evidenceEvents: 0,
            tierTiming: Object.fromEntries(
                ['direct', 'oneTransfer', 'twoTransfers', 'walking'].map((name) => [name, {}]),
            ),
            workerPhases: [],
            workerEvidence: { batches: 0, buckets: 0, decodeMs: 0, maxBatchMs: 0 },
            prunedBefore: { ...raptorPruned },
            firstVisible: {},
            settings: {
                walkMinutes,
                maxTransfers,
                maxTravelMinutes,
                enabledModes: Array.from(enabledModes),
                start: [selectedPoint.lat, selectedPoint.lon],
            },
            timer: null,
            longTasks: { measured: false, count: 0, totalMs: 0, maxMs: 0, entries: [] },
            longTaskObserver: null,
        };
        runProfile = p;
        window.transportCurrentProfile = () => {
            if (!runProfile || runProfile.finished) return null;
            return profileSnapshot(runProfile);
        };
        if (verboseProfile && typeof PerformanceObserver === 'function') {
            try {
                p.longTaskObserver = new PerformanceObserver((list) => {
                    if (!p.finished) recordLongTasks(p, list.getEntries());
                });
                p.longTaskObserver.observe({ entryTypes: ['longtask'] });
                p.longTasks.measured = true;
            } catch (_) {
                p.longTaskObserver = null;
            }
        }
        window.transportLastProfile = null;
        if (verboseProfile) console.info('[map] RUN', p.serial, 'START', p.settings);
        setTiming(() => TEXT.preparing);
        p.timer = setInterval(() => {
            if (p !== runProfile || p.finished) return;
            if (verboseProfile) console.info('[map] STILL WORKING', profileSnapshot(p));
            profileUpdateStatus(p);
            finishRenderWhenIdle(p);
        }, PROFILE_HEARTBEAT_MS);
        return p;
    }

    let analysisCacheKey = null;
    let analysisCache = null;
    let targetPoint = null;
    let targetPickMode = false;
    let tripAlternativeIndex = 0;
    const MAP_DOUBLE_CLICK_DELAY_MS = 260;
    let pendingMapClickTimer = null;
    let suppressMapClickUntil = 0;
    let displayedStopIndexes = new Set();
    // Stop dots use one Canvas, not one Leaflet object per stop.
    const routePaintGeometryCache = new Map();
    const ROUTE_PAINT_GEOMETRY_LIMIT = 4096;
    const boardingOptionsCache = new Map();
    const routeEdgeMetricsCache = new Map();
    const reachabilitySearchCache = new Map();
    const itineraryCache = new Map();
    const ITINERARY_CACHE_LIMIT = 16;
    const WALK_POINT_CACHE_LIMIT = 12;

    let travelRenderTimer = null;

    const map = L.map('map', {
        preferCanvas: true,
        minZoom: 1,
        zoomSnap: 0,
    });
    // The loader SVG is a 3:2 equidistant drawing with a known geographic extent.
    // Match its horizontal meters per CSS pixel in the Web Mercator map.
    const bootView = transportConfig.boot_view;
    const bootRoads = document.getElementById('boot-roads');
    const bootCenter = [bootView.lat, bootView.lon];
    const zoomZeroWidth = (256 * bootView.width_degrees) / 360;
    function syncBootCamera() {
        const width = bootRoads.getBoundingClientRect().width;
        if (width <= 0) return;
        const zoom = Math.max(1, Math.min(18, Math.log2(width / zoomZeroWidth)));
        map.setView(bootCenter, zoom, { animate: false });
    }
    syncBootCamera();
    const bootCameraObserver = new ResizeObserver(syncBootCamera);
    bootCameraObserver.observe(bootRoads);

    let shareReady = false;
    let shareTimer = null;
    function syncShareUrl() {
        if (!shareReady) return;
        clearTimeout(shareTimer);
        shareTimer = null;
        const url = writeShareState(new URL(location.href), {
            origin: selectedPoint,
            target: targetPoint,
            modes: modeInputs.filter((input) => input.checked).map((input) => input.value),
            walk: Number(walkTimeInput.value),
            transfers: Number(transferCountInput.value),
            time: Number(travelTimeLimitInput.value),
            opacity: Number(circleOpacityInput.value),
            panel: Number(infoCollapseInput.checked),
            lang: transportI18n.language,
            theme: transportBootTheme.dark ? 'dark' : 'light',
            alternative: tripAlternativeIndex,
            focus: selectedRouteFocus,
        });
        if (url.href !== location.href) {
            try {
                history.replaceState(history.state, '', url.href);
            } catch (error) {
                console.warn('[map] URL update failed:', error);
            }
        }
    }
    function queueShareUrl() {
        if (!shareReady) return;
        clearTimeout(shareTimer);
        shareTimer = setTimeout(syncShareUrl, 150);
    }

    map.doubleClickZoom.disable();

    function createMapPane(name, zIndex, pointerEvents) {
        const pane = map.createPane(name);
        pane.style.zIndex = String(zIndex);
        pane.style.pointerEvents = pointerEvents;
    }

    createMapPane('coveragePane', 410, 'none');
    createMapPane('routeOutlinePane', 419, 'none');
    createMapPane('routePane', 420, 'none');
    createMapPane('tripWalkPane', 430, 'none');
    createMapPane('tripOutlinePane', 439, 'none');
    createMapPane('tripRoutePane', 440, 'none');
    createMapPane('stopPane', 650, 'auto');
    createMapPane('tripMarkerPane', 660, 'auto');
    createMapPane('originPane', 700, 'none');

    const MODE_NAMES = {
        heading: TEXT.modeHeading,
        bus: TEXT.bus,
        tram: TEXT.tram,
        trolleybus: TEXT.trolleybus,
        metro: TEXT.metro,
        mcc: TEXT.mcc,
        rail: TEXT.rail,
    };
    const MODE_HINT = TEXT.modeHint;

    const modeHeading = document.getElementById('transport-modes-heading');
    modeHeading.textContent = MODE_NAMES.heading;
    document
        .querySelector('#transport-modes .mode-grid')
        .setAttribute('aria-label', MODE_NAMES.heading);

    document.querySelectorAll('[data-mode-name]').forEach((element) => {
        element.textContent = MODE_NAMES[element.dataset.modeName];
    });
    document.getElementById('transport-modes-hint').textContent = MODE_HINT;

    for (const style of Object.values(mapStyles)) localizeMapStyle(style);
    let activeTheme = transportBootTheme.dark ? 'dark' : 'light';
    const vectorMapLayer = L.maplibreGL({
        style: mapStyles[activeTheme],
        attribution:
            '<a href="https://openfreemap.org/">OpenFreeMap</a> | ' +
            '(c) <a href="https://openmaptiles.org/">OpenMapTiles</a> | ' +
            '<a href="https://www.openstreetmap.org/copyright">' +
            'OpenStreetMap contributors</a>',
    }).addTo(map);
    // The Leaflet transport layers are independent of the MapLibre basemap.
    // Both styles share source and layer IDs, allowing a paint-only style diff.
    const gl = vectorMapLayer.getMaplibreMap();
    document.addEventListener('transport-theme-change', () => {
        const theme = transportBootTheme.dark ? 'dark' : 'light';
        if (theme === activeTheme) return;
        activeTheme = theme;
        gl.setStyle(mapStyles[theme]);
    });
    // Start listening while the rest of the UI is constructed.
    const baseMapReady = waitForBaseMapReady(vectorMapLayer);
    // Attach the rejection handler immediately even if other initialization is slow.
    baseMapReady.catch(() => {});

    const themedRouteKeys = new WeakMap();
    const routeOutlineLayers = L.layerGroup().addTo(map);
    const twoTransferRouteLayer = L.layerGroup().addTo(map);
    const transferRouteLayer = L.layerGroup().addTo(map);
    const directRouteLayer = L.layerGroup().addTo(map);
    const stopLayer = L.layerGroup().addTo(map);
    // Separate rail and surface canvases allow uniform opacity even where
    // multiple edges overlap. Each pair still belongs to one transfer tier.
    const routeCanvases = Array.from({ length: 6 }, (_, index) => {
        const tier = Math.floor(index / 2);
        const canvas = document.createElement('canvas');
        canvas.style.position = 'absolute';
        canvas.style.pointerEvents = 'none';
        canvas.style.zIndex = String(3 - tier);
        canvas.style.opacity = '0';
        map.getPane('routePane').appendChild(canvas);
        return canvas;
    });
    const routeContexts = routeCanvases.map((canvas) => canvas.getContext('2d', { alpha: true }));
    const routeLabelCanvas = document.createElement('canvas');
    routeLabelCanvas.style.position = 'absolute';
    routeLabelCanvas.style.pointerEvents = 'none';
    routeLabelCanvas.style.zIndex = '5';
    map.getPane('routePane').appendChild(routeLabelCanvas);
    const routeLabelContext = routeLabelCanvas.getContext('2d');
    const routeLabelCells = new Set();
    const routeLabelKeys = new Set();
    const stopCanvas = document.createElement('canvas');
    stopCanvas.style.position = 'absolute';
    stopCanvas.style.pointerEvents = 'none';
    map.getPane('stopPane').appendChild(stopCanvas);
    const stopContext = stopCanvas.getContext('2d', { alpha: true });
    let stopCanvasOrigin = L.point(0, 0);
    let stopCanvasScale = 1;
    let stopCanvasRedrawFrame = null;
    let stopCanvasRepaintTimer = null;
    let stopCanvasZooming = false;
    let stopCanvasRedrawItems = [];
    let stopCanvasRedrawIndex = 0;
    let stopCanvasBounds = null;
    const visibleStopIndexes = new Set();
    const stopHitGrid = new Map();
    const STOP_HIT_CELL = 32;
    const originLayer = L.layerGroup().addTo(map);
    const tripWalkLayer = L.layerGroup().addTo(map);
    const tripRouteLayer = L.layerGroup().addTo(map);
    const tripOutlineLayer = L.layerGroup().addTo(map);
    const tripMarkerLayer = L.layerGroup().addTo(map);

    function escapeHtml(value) {
        if (value === null || value === undefined) {
            return '';
        }

        return String(value)
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;');
    }

    function project(lon, lat) {
        const x =
            EARTH_RADIUS_M * (((lon - ORIGIN_LON) * Math.PI) / 180.0) * Math.cos(ORIGIN_LAT_RAD);

        const y = EARTH_RADIUS_M * (((lat - ORIGIN_LAT) * Math.PI) / 180.0);

        return [x, y];
    }

    function routeColor(key, onMap = false) {
        let hash = 0;

        for (let i = 0; i < key.length; ++i) {
            hash = (hash << 5) - hash + key.charCodeAt(i);
            hash |= 0;
        }

        const saturation = onMap ? 85 : 80;
        const lightness = onMap ? (transportBootTheme.dark ? 60 : 37) : 38;
        return 'hsl(' + (Math.abs(hash) % 360) + ',' + saturation + '%,' + lightness + '%)';
    }

    function routeOutlineColor() {
        return transportBootTheme.dark ? '#101318' : '#ffffff';
    }

    function routeModeOf(routeKey) {
        const route = routes[routeKey];
        return route ? route.mode || route.route || 'bus' : 'bus';
    }

    function isRailRouteMode(mode) {
        return ['metro', 'mcc', 'mcd', 'train', 'rail', 'subway', 'light_rail'].includes(mode);
    }

    function shouldShowStopDots() {
        return !presentationFocus && zoomFade(map.getZoom(), STOP_MIN_ZOOM) > 0;
    }

    function routeFade(routeKey) {
        const rail = isRailRouteMode(routeModeOf(routeKey));
        return zoomFade(map.getZoom(), rail ? RAIL_ROUTE_MIN_ZOOM : SURFACE_ROUTE_MIN_ZOOM);
    }

    function shouldShowBackgroundRoute(routeKey) {
        return !presentationFocus && routeFade(routeKey) > 0;
    }

    function updateTargetControls() {
        map.getContainer().classList.toggle('target-pick-mode', targetPickMode);
    }

    function setTargetPickMode(enabled) {
        targetPickMode = Boolean(enabled && selectedPoint);
        updateTargetControls();
    }

    function updateControls() {
        const newWalkMinutes = Number(walkTimeInput.value);
        const newWalkRadius = newWalkMinutes * WALK_SPEED_M_PER_MIN;
        const newMaxTransfers = Number(transferCountInput.value);
        const rawTravelTimeLimit = Number(travelTimeLimitInput.value);
        const newMaxTravelMinutes =
            rawTravelTimeLimit >= TRAVEL_TIME_INFINITY_SLIDER_VALUE ? Infinity : rawTravelTimeLimit;

        if (newWalkRadius !== walkRadius) {
            reachabilitySearchCache.clear();
            itineraryCache.clear();
        }

        if (newMaxTransfers !== maxTransfers || newMaxTravelMinutes !== maxTravelMinutes) {
            itineraryCache.clear();
        }

        walkMinutes = newWalkMinutes;
        walkRadius = newWalkRadius;
        maxTransfers = newMaxTransfers;
        maxTravelMinutes = newMaxTravelMinutes;
        circleOpacity = Number(circleOpacityInput.value) / 100.0;

        walkTimeValue.textContent = transportI18n.t('walkValue', {
            minutes: walkMinutes.toFixed(0),
            meters: Math.round(walkRadius),
        });

        transferLabel.textContent = TEXT.transfers;
        tripTitle.textContent = TEXT.tripTitle;
        tripBackTop.textContent = TEXT.backToReachability;
        tripBack.textContent = TEXT.backToReachability;

        const transferModeLabels = [TEXT.noTransfers, TEXT.oneTransfer, TEXT.twoTransfers];
        transferModeValue.textContent = transferModeLabels[maxTransfers];

        travelTimeLimitValue.textContent = Number.isFinite(maxTravelMinutes)
            ? transportI18n.t('timeValue', { minutes: Math.round(maxTravelMinutes) })
            : TEXT.noLimit;

        circleOpacityValue.textContent = Math.round(circleOpacity * 100) + '%';

        legendOriginText.textContent = transportI18n.t('originValue', {
            minutes: walkMinutes.toFixed(0),
            meters: Math.round(walkRadius),
        });

        updateTargetControls();
    }

    // Walk-only graph: actual OSM topology, never an Euclidean catchment disk.
    // Direction: 1=both, 2=a->b, 3=b->a, 5=stop access connector.
    const walking = data.walking;
    if (
        !walking ||
        !walking.nodeXY ||
        !walking.edgeAB ||
        !walking.edgeLengths ||
        !walking.edgeDirs
    ) {
        throw new Error('Missing packed pedestrian graph in transport data');
    }
    const walkNodes = { length: walking.nodeCount };
    const walkEdges = { length: walking.edgeCount };
    const walkTransfers = data.walk_transfers;
    if (!walkTransfers || walkTransfers.offsets.length !== stops.length + 1) {
        throw new Error('Missing precomputed walking transfer graph');
    }
    // CSR adjacency avoids millions of per-node JavaScript arrays.
    const walkingRouter = createWalkingRouter(walking, stops);
    const {
        walkNodeAt,
        walkEdgeAt,
        snapWalkXY,
        walkSeeds,
        walkDijkstraSteps,
        walkDijkstra,
        walkDistanceToAnchor,
        walkPolylineXY,
        terminals: walkingTerminals,
    } = walkingRouter;
    const routeGeometry = createRouteGeometry({ stops, routes, project });
    const {
        geometryLines,
        routeSegmentGeometry,
        fallbackTripLegLatLngs,
        tripLegLatLngLines,
        routeSinglePartGeometry,
        stopChainGeometry,
    } = routeGeometry;

    // Local generators are a fallback for unavailable workers and diagnostics.
    const walkingStats = { queries: 0, cpuMs: 0, yields: 0, yieldMs: 0 };
    const WALK_SLICE_MS = 6;

    async function drainWalkingSteps(iterator, token, countStats = false) {
        let started = performance.now();
        if (countStats) walkingStats.queries++;
        while (token === renderGeneration) {
            const next = iterator.next();
            if (next.done) {
                if (countStats) walkingStats.cpuMs += performance.now() - started;
                return next.value;
            }
            if (performance.now() - started < WALK_SLICE_MS) continue;
            if (countStats) {
                walkingStats.cpuMs += performance.now() - started;
                walkingStats.yields++;
            }
            const waiting = performance.now();
            await eventLoopYield();
            if (countStats) walkingStats.yieldMs += performance.now() - waiting;
            started = performance.now();
        }
        return null;
    }

    async function warmWalkingPoint(point, token, reverse = false) {
        const xy = project(point.lon, point.lat);
        const key =
            xy[0].toFixed(1) +
            ':' +
            xy[1].toFixed(1) +
            ':' +
            walkRadius +
            (reverse ? ':reverse' : '');
        if (cacheGetRecent(walkPointCache, key)) return true;
        if (!(await warmWalkSegmentGrid(token)) || token !== renderGeneration) return false;
        const anchor = snapWalkXY(xy[0], xy[1]);
        if (!anchor) {
            cacheSetBounded(
                walkPointCache,
                key,
                {
                    anchor: null,
                    distance: new Map(),
                    stopsReached: new Map(),
                },
                WALK_POINT_CACHE_LIMIT,
            );
            return true;
        }
        let result;
        const seeds = walkSeeds(anchor, reverse);
        if (engineClient.available) {
            try {
                walkingStats.queries++;
                result = await engineClient.request(
                    'engine-walk',
                    {
                        seeds,
                        limit: walkRadius,
                        reverse,
                    },
                    token,
                );
            } catch (error) {
                engineClient.disable(error);
            }
        }
        if (!result && token === renderGeneration && !engineClient.available) {
            result = await drainWalkingSteps(
                walkDijkstraSteps(seeds, walkRadius, false, reverse),
                token,
                true,
            );
        }
        if (!result || token !== renderGeneration) return false;
        cacheSetBounded(walkPointCache, key, { anchor, ...result }, WALK_POINT_CACHE_LIMIT);
        return true;
    }

    let walkPointCache = new Map();

    async function warmWalkSegmentGrid(token) {
        if (walkingRouter.getGrid()) return true;
        return Boolean(await drainWalkingSteps(walkingRouter.gridSteps(), token));
    }

    function walkContextForXY(x, y, reverse = false) {
        const key =
            x.toFixed(1) + ':' + y.toFixed(1) + ':' + walkRadius + (reverse ? ':reverse' : '');
        const cached = cacheGetRecent(walkPointCache, key);
        if (cached) return cached;
        const anchor = snapWalkXY(x, y);
        const context = anchor
            ? { anchor, ...walkDijkstra(walkSeeds(anchor, reverse), walkRadius, false, reverse) }
            : { anchor: null, distance: new Map(), stopsReached: new Map() };
        cacheSetBounded(walkPointCache, key, context, WALK_POINT_CACHE_LIMIT);
        return context;
    }

    function walkContextForPoint(point, reverse = false) {
        const xy = project(point.lon, point.lat);
        return walkContextForXY(xy[0], xy[1], reverse);
    }

    // DevTools diagnostic; helpers above are scoped inside the map async IIFE.
    // Usage: transportDebugStation("Station name")
    window.transportDebugStation = function (query) {
        const wanted = String(query || '')
            .trim()
            .toLocaleLowerCase();
        if (!wanted) {
            console.warn('Pass part of a station name to transportDebugStation().');
            return [];
        }
        const xy = selectedPoint ? project(selectedPoint.lon, selectedPoint.lat) : null;
        const reached = selectedPoint ? walkContextForPoint(selectedPoint).stopsReached : null;
        const result = [];
        for (let i = 0; i < stops.length; ++i) {
            const stop = stops[i];
            if (
                !String(stop.name || '')
                    .toLocaleLowerCase()
                    .includes(wanted)
            ) {
                continue;
            }
            const modes = Array.from(
                new Set(stop.routes.map((key) => routes[key]?.mode).filter(Boolean)),
            );
            result.push({
                index: i,
                name: stop.name,
                id: stop.id,
                modes: modes.join(', '),
                straight_m: xy ? Math.round(Math.hypot(stop.x - xy[0], stop.y - xy[1])) : null,
                walking_m: reached ? Math.round(reached.get(i) ?? Infinity) : null,
                walk_node: stop.walk_node,
                enabled_route: stop.routes.some(isRouteEnabled),
                route_count: stop.routes.length,
            });
        }
        result.sort((a, b) => (a.straight_m ?? 0) - (b.straight_m ?? 0));
        console.table(result);
        return result;
    };

    function findNearbyStopsXY(x, y) {
        return Array.from(walkContextForXY(x, y).stopsReached.keys()).filter((index) =>
            stops[index].routes.some(isRouteEnabled),
        );
    }

    function findNearbyStops(lat, lon) {
        const point = project(lon, lat);
        return findNearbyStopsXY(point[0], point[1]);
    }

    function walkXYToLatLng(point) {
        return [
            ORIGIN_LAT + (point[1] * 180) / (Math.PI * EARTH_RADIUS_M),
            ORIGIN_LON + (point[0] * 180) / (Math.PI * EARTH_RADIUS_M * Math.cos(ORIGIN_LAT_RAD)),
        ];
    }

    function clearResult() {
        presentationFocus = false;
        basePresentationKey = null;
        clearProgressiveRoutes();
        clearProgressiveStops();
        coverageRenderer.clear();
        routeOutlineLayers.clearLayers();
        twoTransferRouteLayer.clearLayers();
        transferRouteLayer.clearLayers();
        directRouteLayer.clearLayers();
        stopLayer.clearLayers();
        originLayer.clearLayers();
        tripWalkLayer.clearLayers();
        tripRouteLayer.clearLayers();
        tripOutlineLayer.clearLayers();
        tripMarkerLayer.clearLayers();
        displayedStopIndexes.clear();
        cancelStopCanvasRedraw();
        clearStopPixels();
    }

    function routeLabel(route) {
        if (!route) {
            return '?';
        }
        const names = {
            bus: TEXT.bus,
            tram: TEXT.tram,
            trolleybus: TEXT.trolleybus,
            metro: TEXT.metro,
            mcc: TEXT.mcc,
            mcd: TEXT.mcd,
            train: TEXT.train,
        };
        const type = route.mode || route.route || '';
        const ref = route.ref || '?';
        return (names[type] || type) + ' ' + ref;
    }

    function drawOrigin(lat, lon) {
        const gps = selectedPoint?.accuracy != null;
        if (gps && selectedPoint.accuracy > 0) {
            L.circle([lat, lon], {
                radius: selectedPoint.accuracy,
                weight: 1,
                color: '#2563eb',
                fillColor: '#3b82f6',
                fillOpacity: 0.12,
                interactive: false,
                pane: 'originPane',
            }).addTo(originLayer);
        }
        L.circleMarker([lat, lon], {
            radius: 7,
            weight: 2,
            color: gps ? '#fff' : '#111',
            fillColor: gps ? '#2563eb' : '#fff',
            fillOpacity: 1,
            interactive: false,
            pane: 'originPane',
        }).addTo(originLayer);
    }

    function drawRoute(routeKey, transferCount, reachableSegments) {
        const route = routes[routeKey];

        if (!route || !reachableSegments) {
            return;
        }

        const color = routeColor(routeKey, true);
        const routeLayers = [directRouteLayer, transferRouteLayer, twoTransferRouteLayer];
        const targetLayer = routeLayers[transferCount];
        const weights = ROUTE_LINE_WIDTHS;
        const opacities = ROUTE_LINE_OPACITIES;
        const accessLabels = ['accessDirect', 'accessTransfer', 'accessTwoTransfers'];

        for (const segment of reachableSegments.values()) {
            const geometry = routeSegmentGeometry(segment);

            if (!geometry) {
                continue;
            }

            const direction = segment.direction;
            const feature = {
                type: 'Feature',
                properties: {},
                geometry: geometry,
            };

            if (isFocusedRoute(routeKey, transferCount)) {
                L.geoJSON(feature, {
                    pane: 'routeOutlinePane',
                    interactive: false,
                    style: { color: routeOutlineColor(), weight: 9, opacity: 1 },
                }).addTo(routeOutlineLayers);
            }
            const layer = L.geoJSON(feature, {
                pane: 'routePane',
                interactive: false,
                style: {
                    color: color,
                    weight: isFocusedRoute(routeKey, transferCount) ? 5 : weights[transferCount],
                    opacity: isFocusedRoute(routeKey, transferCount)
                        ? 1
                        : opacities[transferCount] * routeFade(routeKey),
                },
            });

            const from = stops[direction.stops[segment.startPos]];
            const to = stops[direction.stops[segment.endPos]];

            layer.bindPopup(
                () =>
                    '<b>' +
                    escapeHtml(routeLabel(route)) +
                    '</b><br>' +
                    escapeHtml(from ? from.name : '?') +
                    ' &rarr; ' +
                    escapeHtml(to ? to.name : '?') +
                    '<br>' +
                    TEXT[accessLabels[transferCount]],
            );

            themedRouteKeys.set(layer, routeKey);
            layer.addTo(targetLayer);
            if (isFocusedRoute(routeKey, transferCount) || shouldShowBackgroundRoute(routeKey)) {
                paintRouteLabel(routeKey, geometry);
            }
        }
    }

    // Route drawing is incremental and independent of the walking wave.
    // Each confirmed traversed edge is retained once per transfer tier, so
    // a zoom/pan redraw does not require repeating the transport search.
    const routeEdgeRecords = Array.from({ length: 6 }, () => []);
    const routeEdgeKeys = Array.from({ length: 6 }, () => new Set());
    const routeCanvasCursors = Array(6).fill(0);
    let routePaintFrame = null;
    let routeViewFrame = null;
    let routeCanvasOrigin = L.point(0, 0);
    let routeCanvasBounds = null;
    let routeCanvasScale = 1;
    let routeCanvasZooming = false;
    let routePaintTier = 0;
    let routeFirstPaintMs = null;

    function routeQueueVisible(index) {
        if (presentationFocus) return false;
        const minimum = index % 2 === 0 ? RAIL_ROUTE_MIN_ZOOM : SURFACE_ROUTE_MIN_ZOOM;
        return zoomFade(map.getZoom(), minimum) > 0;
    }

    function hasPendingRoutePaint() {
        return routeEdgeRecords.some(
            (items, i) => routeQueueVisible(i) && routeCanvasCursors[i] < items.length,
        );
    }

    // Keep hidden canvas backing stores at 1 x 1, not viewport size.
    function resizePaintCanvas(canvas, width, height, visible) {
        const w = visible ? width : 1;
        const h = visible ? height : 1;
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
    }

    function positionRouteCanvases() {
        const size = map.getSize();
        const scale = Math.min(window.devicePixelRatio || 1, 1.5);
        const width = Math.max(1, Math.round(size.x * scale));
        const height = Math.max(1, Math.round(size.y * scale));
        routeCanvasOrigin = map.containerPointToLayerPoint([0, 0]);
        routeCanvasBounds = map.getBounds().pad(0.05);
        routeCanvasScale = scale;
        L.DomUtil.setPosition(routeLabelCanvas, routeCanvasOrigin);
        routeLabelCanvas.style.width = size.x + 'px';
        routeLabelCanvas.style.height = size.y + 'px';
        routeLabelCanvas.style.opacity = String(zoomFade(map.getZoom(), ROUTE_LABEL_MIN_ZOOM));
        resizePaintCanvas(
            routeLabelCanvas,
            width,
            height,
            zoomFade(map.getZoom(), ROUTE_LABEL_MIN_ZOOM) > 0,
        );
        routeLabelContext.setTransform(scale, 0, 0, scale, 0, 0);
        for (let index = 0; index < routeCanvases.length; ++index) {
            const tier = Math.floor(index / 2);
            const canvas = routeCanvases[index];
            const fade = presentationFocus
                ? 0
                : zoomFade(
                      map.getZoom(),
                      index % 2 === 0 ? RAIL_ROUTE_MIN_ZOOM : SURFACE_ROUTE_MIN_ZOOM,
                  );
            canvas.style.opacity = String(ROUTE_LINE_OPACITIES[tier] * fade);
            canvas.style.width = size.x + 'px';
            canvas.style.height = size.y + 'px';
            L.DomUtil.setPosition(canvas, routeCanvasOrigin);
            resizePaintCanvas(canvas, width, height, fade > 0);
            routeContexts[index].setTransform(scale, 0, 0, scale, 0, 0);
            routeContexts[index].lineWidth = ROUTE_LINE_WIDTHS[tier];
            routeContexts[index].lineCap = 'round';
            routeContexts[index].lineJoin = 'round';
        }
    }

    function clearRouteCanvasPixels() {
        routeLabelContext.clearRect(
            0,
            0,
            routeLabelCanvas.width / routeCanvasScale,
            routeLabelCanvas.height / routeCanvasScale,
        );
        routeLabelCells.clear();
        routeLabelKeys.clear();
        for (let index = 0; index < routeCanvases.length; ++index) {
            const canvas = routeCanvases[index];
            const ctx = routeContexts[index];
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.restore();
        }
    }

    function cancelRoutePaint() {
        if (routePaintFrame !== null) cancelAnimationFrame(routePaintFrame);
        if (routeViewFrame !== null) cancelAnimationFrame(routeViewFrame);
        routePaintFrame = null;
        routeViewFrame = null;
    }

    function clearProgressiveRoutes() {
        cancelRoutePaint();
        for (let tier = 0; tier < routeEdgeRecords.length; ++tier) {
            routeEdgeRecords[tier].length = 0;
            routeEdgeKeys[tier].clear();
            routeCanvasCursors[tier] = 0;
        }
        routeFirstPaintMs = null;
        clearRouteCanvasPixels();
    }

    function queueProgressiveRouteEdge(routeKey, direction, pos, tier, token) {
        if (token !== renderGeneration || selectedRouteFocus) return;
        if (tier < 0 || tier > 2 || pos <= 0 || !direction) return;
        if (!direction.stops || pos >= direction.stops.length) return;
        const key = routeKey + ':' + relationKey(direction) + ':' + pos;
        const rail = isRailRouteMode(routeModeOf(routeKey));
        const index = tier * 2 + (rail ? 0 : 1);
        if (routeEdgeKeys[index].has(key)) return;
        routeEdgeKeys[index].add(key);
        routeEdgeRecords[index].push({ routeKey, direction, pos });
        scheduleRoutePaint();
    }

    function queueProgressiveCandidateLeg(candidate, tier, token) {
        const legs = candidateLegs(candidate);
        const leg = legs[legs.length - 1];
        if (!leg) return;
        for (const part of legParts(leg)) {
            for (let pos = part.startPos + 1; pos <= part.endPos; ++pos) {
                queueProgressiveRouteEdge(
                    part.routeKey || leg.routeKey,
                    part.direction,
                    pos,
                    tier,
                    token,
                );
            }
        }
    }

    function paintRouteLabel(routeKey, geometry) {
        if (
            routeCanvasZooming ||
            zoomFade(map.getZoom(), ROUTE_LABEL_MIN_ZOOM) <= 0 ||
            routeLabelKeys.has(routeKey)
        )
            return;
        const ref = routes[routeKey]?.ref;
        if (!ref || String(ref).length > 16) return;
        const ctx = routeLabelContext;
        const size = map.getSize();
        ctx.font = 'bold 11px sans-serif';
        const width = ctx.measureText(String(ref)).width + 12;
        for (const line of geometryLines(geometry)) {
            for (const coord of line) {
                const pt = map.latLngToLayerPoint([coord[1], coord[0]]);
                const x = pt.x - routeCanvasOrigin.x;
                const y = pt.y - routeCanvasOrigin.y;
                if (x < width || x > size.x - width || y < 12 || y > size.y - 12) continue;
                const cells = [];
                for (
                    let cx = Math.floor((x - width / 2 - 6) / 32);
                    cx <= Math.floor((x + width / 2 + 6) / 32);
                    ++cx
                ) {
                    for (let cy = Math.floor((y - 13) / 24); cy <= Math.floor((y + 13) / 24); ++cy)
                        cells.push(cx + ':' + cy);
                }
                if (cells.some((cell) => routeLabelCells.has(cell))) continue;
                for (const cell of cells) routeLabelCells.add(cell);
                routeLabelKeys.add(routeKey);
                ctx.fillStyle = routeOutlineColor();
                ctx.fillRect(x - width / 2 - 1, y - 9, width + 2, 18);
                ctx.fillStyle = routeColor(routeKey, true);
                ctx.fillRect(x - width / 2, y - 8, width, 16);
                ctx.fillStyle = transportBootTheme.dark ? '#101318' : '#ffffff';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(String(ref), x, y);
                return;
            }
        }
    }

    function paintOneRouteEdge(item, tier) {
        if (!shouldShowBackgroundRoute(item.routeKey)) return;
        const key = item.routeKey + ':' + relationKey(item.direction) + ':' + item.pos;
        let cached = cacheGetRecent(routePaintGeometryCache, key);
        if (!cached) {
            const part = { direction: item.direction, startPos: item.pos - 1, endPos: item.pos };
            const geometry =
                routeSinglePartGeometry(part) ||
                stopChainGeometry(item.direction, part.startPos, part.endPos);
            if (!geometry) return;
            const lines = [];
            for (const line of geometryLines(geometry)) {
                if (line.length < 2) continue;
                let minLon = Infinity,
                    maxLon = -Infinity;
                let minLat = Infinity,
                    maxLat = -Infinity;
                for (const [lon, lat] of line) {
                    minLon = Math.min(minLon, lon);
                    maxLon = Math.max(maxLon, lon);
                    minLat = Math.min(minLat, lat);
                    maxLat = Math.max(maxLat, lat);
                }
                lines.push({ line, minLon, maxLon, minLat, maxLat });
            }
            cached = { geometry, lines };
            cacheSetBounded(routePaintGeometryCache, key, cached, ROUTE_PAINT_GEOMETRY_LIMIT);
        }
        const rail = isRailRouteMode(routeModeOf(item.routeKey));
        const ctx = routeContexts[tier * 2 + (rail ? 0 : 1)];
        ctx.strokeStyle = routeColor(item.routeKey, true);
        ctx.beginPath();
        let visible = false;
        const box = routeCanvasBounds;
        const west = box.getWest(),
            east = box.getEast();
        const south = box.getSouth(),
            north = box.getNorth();
        for (const { line, minLon, maxLon, minLat, maxLat } of cached.lines) {
            if (maxLon < west || minLon > east || maxLat < south || minLat > north) continue;
            let first = true;
            for (const coord of line) {
                const pt = map.latLngToLayerPoint([coord[1], coord[0]]);
                const x = pt.x - routeCanvasOrigin.x;
                const y = pt.y - routeCanvasOrigin.y;
                if (first) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
                first = false;
            }
            visible = true;
        }
        if (visible) {
            ctx.stroke();
            paintRouteLabel(item.routeKey, cached.geometry);
        }
    }

    function paintProgressiveRouteFrame() {
        const frameStart = performance.now();
        routePaintFrame = null;
        if (routeCanvasZooming) return;
        const deadline = performance.now() + 3;
        let painted = 0;
        let empty = 0;
        // Rotate visible queues only; hidden geometry stays available for zoom-in.
        while (performance.now() < deadline) {
            const index = routePaintTier;
            routePaintTier = (routePaintTier + 1) % routeEdgeRecords.length;
            if (
                !routeQueueVisible(index) ||
                routeCanvasCursors[index] >= routeEdgeRecords[index].length
            ) {
                if (++empty >= routeEdgeRecords.length) break;
                continue;
            }
            empty = 0;
            const item = routeEdgeRecords[index][routeCanvasCursors[index]++];
            paintOneRouteEdge(item, Math.floor(index / 2));
            painted++;
        }
        if (painted && routeFirstPaintMs === null) {
            routeFirstPaintMs = performance.now();
        }
        scheduleRoutePaint();
        profileMarkPaint('routePaint', performance.now() - frameStart, painted);
    }

    function scheduleRoutePaint() {
        if (routeCanvasZooming || routePaintFrame !== null || !hasPendingRoutePaint()) return;
        if (geometryLoader.needsLoad()) {
            void ensureRouteGeometry();
            return;
        }
        routePaintFrame = requestAnimationFrame(paintProgressiveRouteFrame);
    }

    function updateFallbackRouteVisibility() {
        const groups = [directRouteLayer, transferRouteLayer, twoTransferRouteLayer];
        groups.forEach((group, tier) =>
            group.eachLayer((layer) => {
                const key = themedRouteKeys.get(layer);
                if (!key || !layer.setStyle) return;
                const opacity = isFocusedRoute(key, tier)
                    ? 1
                    : ROUTE_LINE_OPACITIES[tier] * routeFade(key);
                layer.setStyle({ opacity });
            }),
        );
    }

    function redrawProgressiveRoutes() {
        if (routeCanvasZooming) return;
        cancelRoutePaint();
        positionRouteCanvases();
        clearRouteCanvasPixels();
        routeCanvasCursors.fill(0);
        const groups = [directRouteLayer, transferRouteLayer, twoTransferRouteLayer];
        groups.forEach((group, tier) =>
            group.eachLayer((layer) => {
                const key = themedRouteKeys.get(layer);
                if (
                    !key ||
                    zoomFade(map.getZoom(), ROUTE_LABEL_MIN_ZOOM) <= 0 ||
                    !(isFocusedRoute(key, tier) || shouldShowBackgroundRoute(key))
                )
                    return;
                for (const feature of layer.toGeoJSON().features || []) {
                    if (feature.geometry) paintRouteLabel(key, feature.geometry);
                }
            }),
        );
        scheduleRoutePaint();
    }

    function scheduleRouteViewportRedraw() {
        if (routeCanvasZooming || routeViewFrame !== null) return;
        routeViewFrame = requestAnimationFrame(() => {
            routeViewFrame = null;
            redrawProgressiveRoutes();
            checkRenderIdle();
        });
    }

    function suspendRoutesForZoom() {
        routeCanvasZooming = true;
        cancelRoutePaint();
        for (const canvas of [...routeCanvases, routeLabelCanvas]) {
            canvas.style.visibility = 'hidden';
        }
        clearRouteCanvasPixels();
    }

    function resumeRoutesAfterZoom() {
        routeCanvasZooming = false;
        updateFallbackRouteVisibility();
        redrawProgressiveRoutes();
        for (const canvas of [...routeCanvases, routeLabelCanvas]) {
            canvas.style.visibility = 'visible';
        }
    }

    function coverageRadiusForArrival(arrivalMinutes) {
        if (!Number.isFinite(maxTravelMinutes)) {
            return walkRadius;
        }

        if (!Number.isFinite(arrivalMinutes)) {
            return 0;
        }

        const remainingMinutes = Math.max(0, maxTravelMinutes - arrivalMinutes);

        return Math.min(walkRadius, remainingMinutes * WALK_SPEED_M_PER_MIN);
    }

    const coverageRenderer = createCoverageRenderer({
        map,
        leaflet: L,
        graph: walking,
        useGPU: new URL(location.href).searchParams.get('coverage-gpu') !== '0',
        getGrid: () => walkingRouter.getGrid(),
        project,
        originLon: ORIGIN_LON,
        originLat: ORIGIN_LAT,
        getPoint: () => selectedPoint,
        getOpacity: () => circleOpacity,
        isDark: () => transportBootTheme.dark,
        profilePhaseStart,
        profilePhaseEnd,
        checkRenderIdle,
        onTierMetric: profileTier,
        onPaintStart() {
            if (
                runProfile &&
                !runProfile.finished &&
                runProfile.active['Coverage Canvas painting'] === undefined
            ) {
                profilePhaseStart('Coverage Canvas painting');
            }
        },
        onPaint: (elapsed, count) => profileMarkPaint('coveragePaint', elapsed, count),
        onComposite(elapsed, count) {
            const p = runProfile;
            if (!p || p.finished) return;
            p.cpu.coverageComposite = (p.cpu.coverageComposite || 0) + elapsed;
            p.frames.coverageTiles = (p.frames.coverageTiles || 0) + count;
            if (count && p.firstVisible.coverageComposite === undefined) {
                p.firstVisible.coverageComposite = profileElapsed(p);
            }
        },
        onTinySkipped(count) {
            if (runProfile && !runProfile.finished) {
                runProfile.frames.coverageTinySkipped =
                    (runProfile.frames.coverageTinySkipped || 0) + count;
            }
        },
    });
    let localCoverageEngine = null;
    function getLocalCoverageEngine() {
        return (localCoverageEngine ??= createCoverageEngine(
            walkingRouter.ensureCSR(),
            walkingTerminals,
            walkSeeds,
            eventLoopYield,
        ));
    }

    function startProgressiveCoverage(token, anchor) {
        const radius = Math.min(walkRadius, maxTravelMinutes * WALK_SPEED_M_PER_MIN);
        const remote = engineClient.available;
        const start = remote ? engineClient.startWave : getLocalCoverageEngine().start;
        let interval = null;
        if (anchor?.edgeIndex !== undefined && radius > anchor.offset) {
            const id = anchor.edgeIndex;
            const [, , length, direction] = walkEdgeAt(id);
            if (length > 0) {
                const span = (radius - anchor.offset) / length;
                interval = {
                    id,
                    from: direction === 2 ? anchor.t : Math.max(0, anchor.t - span),
                    to: direction === 3 ? anchor.t : Math.min(1, anchor.t + span),
                };
            }
        }
        const wave = start({
            anchor,
            originRadius: radius,
            originInfo: remote ? { interval, seeds: anchor ? walkSeeds(anchor) : [] } : undefined,
            token,
            isCurrent: () => token === renderGeneration,
            onTier: (tier) => {
                profileTier(tier, 'waveReadyMs');
                if (remote && tier === 3) {
                    const state = wave.state;
                    const bits = state.settled[tier];
                    const include = (node) => {
                        const [x, y] = walkNodeAt(node).map((value) => Math.floor(value / 100));
                        const box = state.originBounds;
                        if (!box) state.originBounds = [x, y, x, y];
                        else {
                            box[0] = Math.min(box[0], x);
                            box[1] = Math.min(box[1], y);
                            box[2] = Math.max(box[2], x);
                            box[3] = Math.max(box[3], y);
                        }
                    };
                    if (state.originInterval) {
                        const [a, b] = walkEdgeAt(state.originInterval.id);
                        include(a);
                        include(b);
                    }
                    for (let i = 0; i < bits.length; i++) {
                        if (bits[i])
                            for (let bit = 0; bit < 8; bit++)
                                if (bits[i] & (1 << bit)) include(i * 8 + bit);
                    }
                }
                coverageRenderer.tierReady();
            },
            onIdle() {
                profilePhaseEnd('Walking coverage wave', 'settled: ' + wave.stats().settled);
                checkRenderIdle();
            },
            onError(error) {
                console.error('[map] COVERAGE FAILED', error);
                profileAbort('error: ' + error.message);
                if (remote && token === renderGeneration) {
                    engineClient.disable(error);
                    scheduleRender();
                }
            },
        });
        coverageRenderer.setResult(wave.state);
        profilePhaseStart('Walking coverage wave');
        return wave;
    }

    function stopRouteDetails(stopIndex) {
        const stop = stops[stopIndex];
        const rows = [];
        const ordered = Array.from(stop.routes).sort((a, b) =>
            routeLabel(routes[a]).localeCompare(routeLabel(routes[b]), transportI18n.language, {
                numeric: true,
            }),
        );

        for (const routeKey of ordered) {
            const route = routes[routeKey];

            if (!route || !isRouteEnabled(routeKey)) {
                continue;
            }

            const directions = [];

            for (const direction of route.directions) {
                if (!direction.stops.includes(stopIndex)) {
                    continue;
                }

                directions.push(
                    escapeHtml(direction.from || '?') +
                        ' &rarr; ' +
                        escapeHtml(direction.to || '?'),
                );
            }

            rows.push(
                '<div><b>' +
                    escapeHtml(routeLabel(route)) +
                    '</b>' +
                    (directions.length ? ': ' + directions.join(' / ') : '') +
                    '</div>',
            );
        }

        return rows.join('');
    }

    // A single viewport-sized Canvas replaces thousands of Leaflet circleMarkers.
    // All hit testing and popups are handled by the existing map events.
    function stopOutlineColors() {
        return transportBootTheme.dark
            ? ['#08477e', '#8b4b00', '#58218e']
            : ['#0044a5', '#a94c00', '#4f139c'];
    }

    function stopFillColors() {
        return transportBootTheme.dark
            ? ['#35a4ff', '#ffab22', '#b665ff']
            : ['#087bff', '#ff8a00', '#963cff'];
    }

    function stopMarkerRadiusForZoom() {
        const zoom = map.getZoom();
        if (zoom <= 10) return 1.4;
        if (zoom <= 11) return 1.7;
        if (zoom <= 12) return 2.0;
        if (zoom <= 13) return 2.4;
        if (zoom <= 15) return 2.8;
        return 3.5;
    }

    function positionStopCanvas() {
        const size = map.getSize();
        const scale = Math.min(window.devicePixelRatio || 1, 1.5);
        stopCanvasOrigin = map.containerPointToLayerPoint([0, 0]);
        stopCanvasScale = scale;
        stopCanvasBounds = map.getBounds().pad(0.02);
        stopCanvas.style.opacity = String(zoomFade(map.getZoom(), STOP_MIN_ZOOM));
        L.DomUtil.setPosition(stopCanvas, stopCanvasOrigin);
        stopCanvas.style.width = size.x + 'px';
        stopCanvas.style.height = size.y + 'px';
        const width = Math.max(1, Math.round(size.x * scale));
        const height = Math.max(1, Math.round(size.y * scale));
        resizePaintCanvas(stopCanvas, width, height, shouldShowStopDots());
        stopContext.setTransform(scale, 0, 0, scale, 0, 0);
    }

    function clearStopPixels() {
        stopContext.clearRect(
            0,
            0,
            stopCanvas.width / stopCanvasScale,
            stopCanvas.height / stopCanvasScale,
        );
        visibleStopIndexes.clear();
        stopHitGrid.clear();
    }

    function paintStopDot(stopIndex, tier) {
        if (!shouldShowStopDots()) return;
        const stop = stops[stopIndex];
        if (!stop || !stopCanvasBounds.contains([stop.lat, stop.lon])) {
            return;
        }
        const point = map.latLngToLayerPoint([stop.lat, stop.lon]);
        const x = point.x - stopCanvasOrigin.x;
        const y = point.y - stopCanvasOrigin.y;
        stopContext.beginPath();
        stopContext.arc(x, y, stopMarkerRadiusForZoom(), 0, Math.PI * 2);
        const fills = stopFillColors();
        const outlines = stopOutlineColors();
        stopContext.fillStyle = fills[tier];
        stopContext.strokeStyle = outlines[tier];
        stopContext.lineWidth = 0.7;
        stopContext.fill();
        stopContext.stroke();
        if (!visibleStopIndexes.has(stopIndex)) {
            const key = Math.floor(x / STOP_HIT_CELL) + ':' + Math.floor(y / STOP_HIT_CELL);
            const list = stopHitGrid.get(key) || [];
            list.push(stopIndex);
            stopHitGrid.set(key, list);
            visibleStopIndexes.add(stopIndex);
        }
    }

    function cancelStopCanvasRedraw() {
        if (stopCanvasRedrawFrame !== null) {
            cancelAnimationFrame(stopCanvasRedrawFrame);
            stopCanvasRedrawFrame = null;
        }
        if (stopCanvasRepaintTimer !== null) {
            clearTimeout(stopCanvasRepaintTimer);
            stopCanvasRepaintTimer = null;
        }
        stopCanvasRedrawItems = [];
        stopCanvasRedrawIndex = 0;
    }

    function paintStopCanvasFrame() {
        const frameStart = performance.now();
        stopCanvasRedrawFrame = null;
        if (stopCanvasZooming) return;
        const start = performance.now();
        let count = 0;
        while (
            stopCanvasRedrawIndex < stopCanvasRedrawItems.length &&
            count < 512 &&
            performance.now() - start < 3
        ) {
            const [stopIndex, tier] = stopCanvasRedrawItems[stopCanvasRedrawIndex++];
            // A better route may have been discovered while the frame was pending.
            paintStopDot(stopIndex, renderedStopTiers.get(stopIndex) ?? tier);
            count++;
        }
        if (stopCanvasRedrawIndex < stopCanvasRedrawItems.length) {
            stopCanvasRedrawFrame = requestAnimationFrame(paintStopCanvasFrame);
        } else {
            stopCanvasRedrawItems = [];
            stopCanvasRedrawIndex = 0;
        }
        profileMarkPaint('stopRedraw', performance.now() - frameStart, count);
    }

    function redrawStopCanvas() {
        cancelStopCanvasRedraw();
        if (stopCanvasZooming) return;
        positionStopCanvas();
        clearStopPixels();
        if (!shouldShowStopDots()) {
            stopCanvas.style.visibility = 'hidden';
            checkRenderIdle();
            return;
        }
        stopCanvas.style.visibility = 'visible';
        const bounds = map.getBounds().pad(0.02);
        stopCanvasRedrawItems = Array.from(renderedStopTiers).filter(([index]) =>
            bounds.contains([stops[index].lat, stops[index].lon]),
        );
        stopCanvasRedrawIndex = 0;
        if (stopCanvasRedrawItems.length) {
            stopCanvasRedrawFrame = requestAnimationFrame(paintStopCanvasFrame);
        } else {
            checkRenderIdle();
        }
    }

    function scheduleStopCanvasRepaint() {
        if (stopCanvasRepaintTimer !== null || stopCanvasZooming) return;
        stopCanvasRepaintTimer = setTimeout(() => {
            stopCanvasRepaintTimer = null;
            redrawStopCanvas();
        }, 120);
    }

    function updateStopMarkerSizes() {
        redrawStopCanvas();
    }

    function stopPopupContent(stopIndex, transferCount) {
        const stop = stops[stopIndex];
        const access = [TEXT.accessDirect, TEXT.accessTransfer, TEXT.accessTwoTransfers][
            transferCount
        ];
        return (
            '<b>' +
            escapeHtml(stop.name || TEXT.stop) +
            '</b><br>' +
            access +
            '<br><br>' +
            stopRouteDetails(stopIndex) +
            '<br><span class="map-muted">' +
            TEXT.doubleClick +
            '</span>'
        );
    }

    function updateStopMarkerTier(stopIndex, transferCount) {
        if (!renderedStopTiers.has(stopIndex)) {
            drawStop(stopIndex, transferCount);
            return;
        }
        // Clearing a single dot may erase neighbors. Repaint in bounded frames.
        scheduleStopCanvasRepaint();
    }

    function drawStop(stopIndex, transferCount) {
        displayedStopIndexes.add(stopIndex);
        renderedStopTiers.set(stopIndex, transferCount);
        if (!stopCanvasZooming) paintStopDot(stopIndex, transferCount);
    }

    positionStopCanvas();

    // Marker creation must not wait for all route-search rounds to finish.
    // Queue a stop only once, and keep its best (fewest transfers) tier.
    const pendingStopTiers = new Map();
    const renderedStopTiers = new Map();
    const stopPaintQueue = [];
    let stopPaintCursor = 0;
    let stopPaintFrame = null;
    const progressiveStopCounts = [0, 0, 0];

    function clearProgressiveStops() {
        cancelStopCanvasRedraw();
        if (stopPaintFrame !== null) cancelAnimationFrame(stopPaintFrame);
        stopPaintFrame = null;
        stopPaintQueue.length = 0;
        stopPaintCursor = 0;
        pendingStopTiers.clear();
        renderedStopTiers.clear();
        progressiveStopCounts.fill(0);
    }

    function updateProgressiveStopCounts() {
        for (let tier = 0; tier < 3; ++tier) {
            const id = ['direct-stop-count', 'transfer-stop-count', 'two-transfer-stop-count'][
                tier
            ];
            document.getElementById(id).textContent = progressiveStopCounts[tier];
        }
    }

    function paintProgressiveStops(token) {
        const frameStart = performance.now();
        stopPaintFrame = null;
        if (token !== renderGeneration || !selectedPoint) return;
        const started = performance.now();
        let count = 0;
        while (
            stopPaintCursor < stopPaintQueue.length &&
            count < 512 &&
            performance.now() - started < 3
        ) {
            const stopIndex = stopPaintQueue[stopPaintCursor++];
            const tier = pendingStopTiers.get(stopIndex);
            if (tier === undefined || renderedStopTiers.get(stopIndex) === tier) {
                continue;
            }
            updateStopMarkerTier(stopIndex, tier);
            renderedStopTiers.set(stopIndex, tier);
            count++;
        }
        updateProgressiveStopCounts();
        if (stopPaintCursor < stopPaintQueue.length) {
            stopPaintFrame = requestAnimationFrame(() => paintProgressiveStops(token));
        } else {
            stopPaintQueue.length = 0;
            stopPaintCursor = 0;
        }
        profileMarkPaint('stopPaint', performance.now() - frameStart, count);
    }

    function queueProgressiveStop(stopIndex, tier, token) {
        if (token !== renderGeneration || selectedRouteFocus) return;
        if (tier < 0 || tier > 2 || !stops[stopIndex]) return;
        const previous = pendingStopTiers.get(stopIndex);
        if (previous !== undefined && previous <= tier) return;
        if (previous !== undefined) progressiveStopCounts[previous]--;
        progressiveStopCounts[tier]++;
        pendingStopTiers.set(stopIndex, tier);
        if (!shouldShowStopDots()) {
            // Store results immediately. A later zoom redraw uses the same tiers.
            displayedStopIndexes.add(stopIndex);
            renderedStopTiers.set(stopIndex, tier);
            if (runProfile && !runProfile.finished) {
                runProfile.frames.stopPaintDeferred =
                    (runProfile.frames.stopPaintDeferred || 0) + 1;
            }
        } else if (previous === undefined || renderedStopTiers.has(stopIndex)) {
            stopPaintQueue.push(stopIndex);
        }
        if (stopPaintFrame === null) {
            stopPaintFrame = requestAnimationFrame(() => paintProgressiveStops(token));
        }
    }

    function nearestDisplayedStop(latlng, maxPixels) {
        if (!shouldShowStopDots() || !visibleStopIndexes.size) return null;
        const clickPoint = map.latLngToContainerPoint(latlng);
        const gx = Math.floor(clickPoint.x / STOP_HIT_CELL);
        const gy = Math.floor(clickPoint.y / STOP_HIT_CELL);
        let bestIndex = null;
        let bestDistance2 = maxPixels * maxPixels;
        const span = Math.ceil(maxPixels / STOP_HIT_CELL);
        for (let dx = -span; dx <= span; ++dx) {
            for (let dy = -span; dy <= span; ++dy) {
                const cell = stopHitGrid.get(gx + dx + ':' + (gy + dy));
                if (!cell) continue;
                for (const stopIndex of cell) {
                    const stop = stops[stopIndex];
                    const point = map.latLngToContainerPoint([stop.lat, stop.lon]);
                    const distance2 = (point.x - clickPoint.x) ** 2 + (point.y - clickPoint.y) ** 2;
                    if (distance2 <= bestDistance2) {
                        bestDistance2 = distance2;
                        bestIndex = stopIndex;
                    }
                }
            }
        }
        return bestIndex;
    }

    let openLocalizedStop = null;
    function openStopPopup(stopIndex) {
        const stop = stops[stopIndex];
        const tier = renderedStopTiers.get(stopIndex);
        if (!stop || tier === undefined) return;
        openLocalizedStop = L.popup({ maxWidth: 320 })
            .setLatLng([stop.lat, stop.lon])
            .setContent(stopPopupContent(stopIndex, tier))
            .openOn(map);
        openLocalizedStop.localeStopIndex = stopIndex;
    }

    function stopDistanceMeters(aIndex, bIndex) {
        const a = stops[aIndex];
        const b = stops[bIndex];
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    function pointToStopDistanceMeters(point, stopIndex) {
        return walkContextForPoint(point).stopsReached.get(stopIndex) ?? Infinity;
    }

    function pointToPointDistanceMeters(a, b) {
        const context = walkContextForPoint(a);
        const coords = project(b.lon, b.lat);
        const anchor = snapWalkXY(coords[0], coords[1]);
        return walkDistanceToAnchor(context, anchor);
    }

    function stopPositions(direction, stopIndex) {
        const result = [];

        for (let pos = 0; pos < direction.stops.length; ++pos) {
            if (direction.stops[pos] === stopIndex) {
                result.push(pos);
            }
        }

        return result;
    }

    const { routeSpeedMetersPerMin, legEstimatedMinutes, prepareItineraryMetrics } =
        createTravelMetrics({
            routes,
            stopDistanceMeters,
            MODE_SPEEDS,
            BUS_SPEED_M_PER_MIN,
            STOP_DELAY_MIN,
            WALK_SPEED_M_PER_MIN,
            WALK_PREFERENCE_EXTRA,
            boardingWaitForRoute,
        });

    function withinTravelTimeLimit(itinerary) {
        if (!Number.isFinite(maxTravelMinutes)) {
            return true;
        }

        prepareItineraryMetrics(itinerary);
        return itinerary.totalMinutes <= maxTravelMinutes + 1e-7;
    }

    function flattenEvidence(byPath) {
        const result = [];

        if (!byPath) {
            return result;
        }

        for (const bucket of byPath.values()) {
            result.push(...bucket);
        }

        return result;
    }

    function itineraryIdentityKey(itinerary) {
        if (itinerary.type === 'walk') {
            return 'walk';
        }

        const legs = candidateLegs(itinerary).map((leg) =>
            [
                leg.routeKey,
                String(legStartStopIndex(leg)),
                String(legEndStopIndex(leg)),
                routeLegPathKey(leg),
            ].join(':'),
        );
        const transfers = [];

        if (itinerary.leg2) {
            transfers.push(
                [itinerary.transferAlightStopIndex, itinerary.transferBoardStopIndex].join('-'),
            );
        }

        if (itinerary.leg3) {
            transfers.push(
                [
                    itinerary.secondTransferAlightStopIndex,
                    itinerary.secondTransferBoardStopIndex,
                ].join('-'),
            );
        }

        return legs.join('>') + '|' + transfers.join('>');
    }

    function filterReasonableItineraries(itineraries) {
        const unique = new Map();

        for (const itinerary of itineraries) {
            if (!withinTravelTimeLimit(itinerary) || itineraryHasTechnicalSamePlaceLeg(itinerary)) {
                continue;
            }

            const identity = itineraryIdentityKey(itinerary);
            const current = unique.get(identity);

            if (!current || compareItineraries(itinerary, current) < 0) {
                unique.set(identity, itinerary);
            }
        }

        const sorted = Array.from(unique.values());

        for (const itinerary of sorted) {
            prepareItineraryMetrics(itinerary);
        }

        sorted.sort(compareItineraries);
        const pareto = [];

        for (const candidate of sorted) {
            if (pareto.some((item) => itineraryDominates(item, candidate))) {
                continue;
            }

            pareto.push(candidate);
        }

        const byTransferCount = new Map();

        for (const candidate of pareto) {
            const count = itineraryTransferCount(candidate);
            const group = byTransferCount.get(count) || [];
            group.push(candidate);
            byTransferCount.set(count, group);
        }

        const reasonable = [];

        for (const group of byTransferCount.values()) {
            const bestTime = Math.min(...group.map((item) => item.totalMinutes));
            const maxTime = Math.max(
                bestTime * REASONABLE_TIME_FACTOR,
                bestTime + REASONABLE_TIME_EXTRA_MIN,
            );

            reasonable.push(...group.filter((item) => item.totalMinutes <= maxTime));
        }

        return reasonable.sort(compareItineraries).slice(0, MAX_TRIP_ALTERNATIVES);
    }

    function findDirectItineraries(targetStopIndex, analysis) {
        const byDirection = analysis.directEvidence.get(targetStopIndex);

        return flattenEvidence(byDirection).sort(compareItineraries);
    }

    function findTransferItineraries(targetStopIndex, analysis) {
        if (maxTransfers < 1) {
            return [];
        }

        const byPair = analysis.transferEvidence.get(targetStopIndex);

        return flattenEvidence(byPair).sort(compareItineraries);
    }

    function findTwoTransferItineraries(targetStopIndex, analysis) {
        if (maxTransfers < 2) {
            return [];
        }

        const byTriple = analysis.twoTransferEvidence.get(targetStopIndex);

        return flattenEvidence(byTriple).sort(compareItineraries);
    }

    function findItineraries(targetStopIndex) {
        const key = selectionKey() + ':' + String(targetStopIndex);
        const cached = cacheGetRecent(itineraryCache, key);

        if (cached) {
            return cached;
        }

        const result = [];
        const targetWalk = pointToStopDistanceMeters(selectedPoint, targetStopIndex);

        if (targetWalk <= walkRadius) {
            result.push({
                type: 'walk',
                walkMeters: targetWalk,
                rideStops: 0,
                initialWalk: targetWalk,
            });
        }

        const analysis = analyzeSelection();

        result.push(...findDirectItineraries(targetStopIndex, analysis));

        if (maxTransfers >= 1) {
            result.push(...findTransferItineraries(targetStopIndex, analysis));
        }

        if (maxTransfers >= 2) {
            result.push(...findTwoTransferItineraries(targetStopIndex, analysis));
        }

        const filtered = filterReasonableItineraries(result);
        cacheSetBounded(itineraryCache, key, filtered, ITINERARY_CACHE_LIMIT);
        return filtered;
    }

    function copyItineraryForTargetPoint(itinerary, targetStopIndex, finalWalk) {
        prepareItineraryMetrics(itinerary);
        const finalWalkMinutes = finalWalk / WALK_SPEED_M_PER_MIN;

        return {
            ...itinerary,
            targetStopIndex: targetStopIndex,
            finalWalk: finalWalk,
            walkMeters: itinerary.walkMeters + finalWalk,
            walkMinutes: itinerary.walkMinutes + finalWalkMinutes,
            totalMinutes: itinerary.totalMinutes + finalWalkMinutes,
            generalizedMinutes:
                itinerary.generalizedMinutes + finalWalkMinutes * (1.0 + WALK_PREFERENCE_EXTRA),
        };
    }

    function targetPointKey(point) {
        return [point.lat.toFixed(6), point.lon.toFixed(6), point.stopId ?? ''].join(':');
    }

    function findPointItineraries(point) {
        const key = selectionKey() + ':point:' + targetPointKey(point);
        const cached = cacheGetRecent(itineraryCache, key);

        if (cached) {
            return cached;
        }

        const result = [];
        const explicitStop = point.stopIndex ?? null;
        const directWalk =
            explicitStop === null
                ? pointToPointDistanceMeters(selectedPoint, point)
                : pointToStopDistanceMeters(selectedPoint, explicitStop);

        if (directWalk <= walkRadius) {
            result.push({
                type: 'walk',
                walkMeters: directWalk,
                rideStops: 0,
                initialWalk: directWalk,
                finalWalk: directWalk,
                targetStopIndex: null,
            });
        }

        const analysis = analyzeSelection();
        const targetContext = explicitStop === null ? walkContextForPoint(point, true) : null;
        const targetStops = (
            targetContext ? Array.from(targetContext.stopsReached.keys()) : [explicitStop]
        ).filter((index) => stops[index].routes.some(isRouteEnabled));

        for (const stopIndex of targetStops) {
            const finalWalk = targetContext ? targetContext.stopsReached.get(stopIndex) : 0;

            const direct = findDirectItineraries(stopIndex, analysis);

            for (const itinerary of direct) {
                result.push(copyItineraryForTargetPoint(itinerary, stopIndex, finalWalk));
            }

            if (maxTransfers >= 1) {
                const transfer = findTransferItineraries(stopIndex, analysis);

                for (const itinerary of transfer) {
                    result.push(copyItineraryForTargetPoint(itinerary, stopIndex, finalWalk));
                }
            }

            if (maxTransfers >= 2) {
                const twoTransfer = findTwoTransferItineraries(stopIndex, analysis);

                for (const itinerary of twoTransfer) {
                    result.push(copyItineraryForTargetPoint(itinerary, stopIndex, finalWalk));
                }
            }
        }

        const filtered = filterReasonableItineraries(result);
        cacheSetBounded(itineraryCache, key, filtered, ITINERARY_CACHE_LIMIT);
        return filtered;
    }

    function drawTripRouteLeg(leg, color) {
        const route = routes[leg.routeKey];

        if (!route) {
            return false;
        }

        const lines = tripLegLatLngLines(leg);

        if (!lines.length) {
            console.warn('No drawable trip geometry', leg);
            return false;
        }

        const startStopIndex = legStartStopIndex(leg);
        const endStopIndex = legEndStopIndex(leg);
        const startStop = stops[startStopIndex];
        const endStop = stops[endStopIndex];
        const popupHtml =
            startStop && endStop
                ? '<b>' +
                  escapeHtml(routeLabel(route)) +
                  '</b><br>' +
                  escapeHtml(startStop.name || TEXT.stop) +
                  ' &rarr; ' +
                  escapeHtml(endStop.name || TEXT.stop)
                : null;

        let drawn = false;

        for (const latlngs of lines) {
            const cleanLatLngs = latlngs.filter(
                (latlng) =>
                    latlng &&
                    latlng.length >= 2 &&
                    Number.isFinite(latlng[0]) &&
                    Number.isFinite(latlng[1]),
            );

            if (cleanLatLngs.length < 2) {
                continue;
            }

            try {
                const layer = L.polyline(cleanLatLngs, {
                    pane: 'tripRoutePane',
                    interactive: false,
                    color: color,
                    weight: 6,
                    opacity: 0.95,
                    lineCap: 'round',
                    lineJoin: 'round',
                });

                if (popupHtml) {
                    layer.bindPopup(popupHtml);
                }

                L.polyline(cleanLatLngs, {
                    pane: 'tripOutlinePane',
                    interactive: false,
                    color: routeOutlineColor(),
                    weight: 10,
                    opacity: 1,
                }).addTo(tripOutlineLayer);
                layer.addTo(tripRouteLayer);
                drawn = true;
            } catch (error) {
                console.warn('Trip polyline pane fallback', error);

                try {
                    const fallbackLayer = L.polyline(cleanLatLngs, {
                        interactive: false,
                        color: color,
                        weight: 6,
                        opacity: 0.95,
                    });

                    if (popupHtml) {
                        fallbackLayer.bindPopup(popupHtml);
                    }

                    fallbackLayer.addTo(tripRouteLayer);
                    drawn = true;
                } catch (fallbackError) {
                    console.error('Unable to draw trip polyline', fallbackError, cleanLatLngs);
                }
            }
        }

        return drawn;
    }

    function drawTripWalk(lat1, lon1, lat2, lon2, fromStop = null, toStop = null) {
        const start = project(lon1, lat1);
        const end = project(lon2, lat2);
        const startNode = fromStop === null ? null : stops[fromStop]?.walk_node;
        const endNode = toStop === null ? null : stops[toStop]?.walk_node;
        if (startNode === undefined || endNode === undefined || startNode < 0 || endNode < 0)
            return;
        const token = renderGeneration,
            serial = tripRenderSerial;
        const radius = walkRadius;
        const current = () => token === renderGeneration && serial === tripRenderSerial;
        const draw = (xy) => {
            if (!xy || !current()) return;
            L.polyline(xy.map(walkXYToLatLng), {
                color: transportBootTheme.dark ? '#c3cbd6' : '#555',
                weight: 3,
                opacity: 0.85,
                dashArray: '5 7',
                interactive: false,
                pane: 'tripWalkPane',
            }).addTo(tripWalkLayer);
        };
        if (engineClient.available) {
            const request = walkingRouter.prepareWalkPolyline(
                start,
                end,
                radius,
                startNode,
                endNode,
            );
            if (!request || request.direct) {
                draw(request?.direct);
                return;
            }
            void engineClient
                .request('engine-path', [request.seeds, request.candidates, radius], token)
                .then((path) => draw(walkingRouter.finishWalkPolyline(request, path)))
                .catch((error) => {
                    engineClient.disable(error);
                    if (current()) draw(walkPolylineXY(start, end, radius, startNode, endNode));
                });
        } else draw(walkPolylineXY(start, end, radius, startNode, endNode));
    }

    function drawTripMarker(stopIndex, label, color) {
        const stop = stops[stopIndex];
        const marker = L.circleMarker([stop.lat, stop.lon], {
            radius: 7,
            weight: 2,
            color: color,
            fillColor: '#fff',
            fillOpacity: 1,
            bubblingMouseEvents: false,
            pane: 'tripMarkerPane',
        });

        marker.bindPopup(
            '<b>' +
                escapeHtml(label) +
                '</b><br>' +
                escapeHtml(stop.name || TEXT.stop) +
                '<br><br>' +
                stopRouteDetails(stopIndex),
        );

        marker.addTo(tripMarkerLayer);
    }

    function drawTripPoint(point, label, color) {
        const marker = L.circleMarker([point.lat, point.lon], {
            radius: 8,
            weight: 3,
            color: color,
            fillColor: '#fff',
            fillOpacity: 1,
            bubblingMouseEvents: false,
            interactive: false,
            pane: 'tripMarkerPane',
        });

        marker.bindPopup('<b>' + escapeHtml(label) + '</b>');
        marker.addTo(tripMarkerLayer);

        // Walking reachability is drawn on OSM paths, not as a disk.
    }

    function minutesForMeters(meters) {
        return Math.max(0, meters / WALK_SPEED_M_PER_MIN);
    }

    function addTripStep(text, className) {
        const step = document.createElement('div');
        step.className = 'trip-step ' + className;
        step.innerHTML = text;
        tripSteps.appendChild(step);
    }

    function legSummary(leg) {
        const route = routes[leg.routeKey];
        const startStopIndex = legStartStopIndex(leg);
        const endStopIndex = legEndStopIndex(leg);
        const startStop = stops[startStopIndex];
        const endStop = stops[endStopIndex];
        let result = routeLabel(route);

        if (startStop || endStop) {
            result +=
                ' (' +
                (startStop && startStop.name ? startStop.name : '?') +
                ' -> ' +
                (endStop && endStop.name ? endStop.name : '?') +
                ')';
        }

        return result;
    }

    function itinerarySummary(itinerary, index) {
        const prefix = TEXT.optionPrefix + String(index + 1) + ': ';

        prepareItineraryMetrics(itinerary);

        if (itinerary.type === 'walk') {
            return (
                prefix +
                TEXT.walkOnly +
                ' ~' +
                itinerary.totalMinutes.toFixed(1) +
                ' ' +
                TEXT.minutesShort
            );
        }

        let routeText = legSummary(itinerary.leg1);

        if (itinerary.type === 'transfer' || itinerary.type === 'two-transfer') {
            routeText += ' -> ' + legSummary(itinerary.leg2);
        }

        if (itinerary.type === 'two-transfer') {
            routeText += ' -> ' + legSummary(itinerary.leg3);
        }

        return (
            prefix +
            routeText +
            ', ~' +
            itinerary.totalMinutes.toFixed(1) +
            ' ' +
            TEXT.minutesShort +
            ', ' +
            TEXT.walkShort +
            ' ' +
            minutesForMeters(itinerary.walkMeters).toFixed(1) +
            ' ' +
            TEXT.minutesShort +
            ', ' +
            String(itinerary.rideStops) +
            ' ' +
            TEXT.stopsShort
        );
    }

    function drawTripAlternatives(point, itineraries, selectedIndex) {
        tripAlternatives.innerHTML = '';

        if (itineraries.length <= 1) {
            return;
        }

        itineraries.forEach((itinerary, index) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'trip-option';
            button.textContent = itinerarySummary(itinerary, index);

            if (index === selectedIndex) {
                button.classList.add('trip-option-active');
            }

            button.addEventListener('click', () => {
                tripAlternativeIndex = index;
                renderTrip(point);
            });

            tripAlternatives.appendChild(button);
        });
    }

    function addFinalWalkStep(stop, meters) {
        if (meters <= 1.0) {
            return;
        }

        addTripStep(
            TEXT.walkPrefix +
                minutesForMeters(meters).toFixed(1) +
                TEXT.minutesColon +
                escapeHtml(stop.name || TEXT.stop) +
                ' &rarr; ' +
                escapeHtml(TEXT.destination) +
                '.',
            'trip-step-walk',
        );
    }

    let tripRenderSerial = 0;
    function renderTrip(point) {
        const serial = ++tripRenderSerial;
        const token = renderGeneration;
        void prepareTrip(point, token, serial).catch((error) => {
            if (token === renderGeneration && serial === tripRenderSerial)
                console.error('[map] Trip rendering failed', error);
        });
    }
    async function prepareTrip(point, token, serial) {
        const current = () =>
            token === renderGeneration && serial === tripRenderSerial && targetPoint === point;
        if (!selectedPoint || !point || !current()) return;
        engineClient.begin(token);
        if (geometryLoader.needsLoad()) {
            clearResult();
            await ensureRouteGeometry();
            if (!current()) return;
        }
        if (engineClient.available) {
            if (!(await warmWalkingPoint(selectedPoint, token)) || !current()) return;
            if (
                point.stopIndex === undefined &&
                (!(await warmWalkingPoint(point, token, true)) || !current())
            )
                return;
            if (!(await ensureReachabilitySearchAsync(token)) || !current()) return;
        }
        if (current()) renderTripReady(point);
    }
    function renderTripReady(point) {
        if (geometryLoader.needsLoad()) {
            clearResult();
            const token = renderGeneration;
            void ensureRouteGeometry().then(() => {
                if (token === renderGeneration && targetPoint === point) renderTrip(point);
            });
            return;
        }
        clearResult();
        updateControls();

        if (!selectedPoint || !point) {
            return;
        }

        const itineraries = findPointItineraries(point);

        analysisSummary.hidden = true;
        tripPanel.hidden = false;
        tripSteps.innerHTML = '';

        if (tripAlternativeIndex >= itineraries.length) {
            tripAlternativeIndex = 0;
        }

        syncShareUrl();
        drawTripAlternatives(point, itineraries, tripAlternativeIndex);

        L.circleMarker([selectedPoint.lat, selectedPoint.lon], {
            radius: 7,
            weight: 2,
            color: '#111',
            fillColor: '#fff',
            fillOpacity: 1,
            bubblingMouseEvents: false,
            interactive: false,
            pane: 'originPane',
        }).addTo(originLayer);

        drawTripPoint(point, TEXT.destination, '#16a34a');

        if (itineraries.length === 0) {
            addTripStep(TEXT.noRoute, 'trip-step-walk');
            return;
        }

        const itinerary = itineraries[tripAlternativeIndex];

        if (itinerary.type === 'walk') {
            drawTripWalk(
                selectedPoint.lat,
                selectedPoint.lon,
                point.lat,
                point.lon,
                null,
                point.stopIndex ?? null,
            );
            addTripStep(
                TEXT.walkPrefix +
                    minutesForMeters(itinerary.walkMeters).toFixed(1) +
                    TEXT.minutesColon +
                    escapeHtml(TEXT.destination) +
                    '.',
                'trip-step-walk',
            );
            return;
        }

        const targetStopIndex = itinerary.targetStopIndex;
        const targetStop = stops[targetStopIndex];
        const leg1 = itinerary.leg1;
        const leg1StartStopIndex = legStartStopIndex(leg1);
        const leg1EndStopIndex = legEndStopIndex(leg1);
        const board = stops[leg1StartStopIndex];
        const alight1 = stops[leg1EndStopIndex];
        const route1 = routes[leg1.routeKey];

        if (!targetStop || !board || !alight1 || !route1) {
            console.error('Invalid first trip leg', itinerary);
            addTripStep(TEXT.unableDraw, 'trip-step-walk');
            return;
        }

        drawTripWalk(
            selectedPoint.lat,
            selectedPoint.lon,
            board.lat,
            board.lon,
            null,
            leg1StartStopIndex,
        );
        drawTripMarker(leg1StartStopIndex, TEXT.boarding, '#1565c0');
        drawTripRouteLeg(leg1, '#1565c0');

        addTripStep(
            TEXT.walkPrefix +
                minutesForMeters(itinerary.initialWalk).toFixed(1) +
                TEXT.walkToStop +
                escapeHtml(board.name || TEXT.stop) +
                '</b>.',
            'trip-step-walk',
        );

        addTripStep(
            '<b>' +
                escapeHtml(routeLabel(route1)) +
                '</b>: ' +
                escapeHtml(board.name || TEXT.stop) +
                ' &rarr; ' +
                escapeHtml(alight1.name || TEXT.stop) +
                ' (' +
                leg1.rideStops +
                TEXT.rideStopsSuffix,
            'trip-step-leg1',
        );

        if (itinerary.type === 'direct') {
            drawTripMarker(targetStopIndex, TEXT.destination, '#1565c0');
            if (point.stopIndex === undefined) {
                drawTripWalk(targetStop.lat, targetStop.lon, point.lat, point.lon, targetStopIndex);
            }
            addFinalWalkStep(targetStop, itinerary.finalWalk || 0);
            return;
        }

        const transferBoard = stops[itinerary.transferBoardStopIndex];
        const leg2 = itinerary.leg2;
        const leg2EndStopIndex = legEndStopIndex(leg2);
        const route2 = routes[leg2.routeKey];

        if (!transferBoard || !route2 || stops[leg2EndStopIndex] === undefined) {
            console.error('Invalid second trip leg', itinerary);
            addTripStep(TEXT.unableDraw, 'trip-step-walk');
            return;
        }

        drawTripMarker(itinerary.transferAlightStopIndex, TEXT.transferExit, '#1565c0');
        drawTripMarker(itinerary.transferBoardStopIndex, TEXT.transferBoarding, '#ef6c00');

        if (
            !itinerary.transferEstimated &&
            itinerary.transferAlightStopIndex !== itinerary.transferBoardStopIndex
        ) {
            drawTripWalk(
                alight1.lat,
                alight1.lon,
                transferBoard.lat,
                transferBoard.lon,
                itinerary.transferAlightStopIndex,
                itinerary.transferBoardStopIndex,
            );
        }

        drawTripRouteLeg(leg2, '#ef6c00');

        addTripStep(
            (itinerary.transferEstimated ? TEXT.estimatedTransferPrefix : TEXT.transferWalkPrefix) +
                minutesForMeters(itinerary.transferWalk).toFixed(1) +
                TEXT.minutesColon +
                escapeHtml(alight1.name || TEXT.stop) +
                ' &rarr; ' +
                escapeHtml(transferBoard.name || TEXT.stop) +
                '.',
            'trip-step-walk',
        );

        const alight2 = stops[leg2EndStopIndex];

        addTripStep(
            '<b>' +
                escapeHtml(routeLabel(route2)) +
                '</b>: ' +
                escapeHtml(transferBoard.name || TEXT.stop) +
                ' &rarr; ' +
                escapeHtml(alight2.name || TEXT.stop) +
                ' (' +
                leg2.rideStops +
                TEXT.rideStopsSuffix,
            'trip-step-leg2',
        );

        if (itinerary.type === 'transfer') {
            drawTripMarker(targetStopIndex, TEXT.destination, '#ef6c00');
            if (point.stopIndex === undefined) {
                drawTripWalk(targetStop.lat, targetStop.lon, point.lat, point.lon, targetStopIndex);
            }
            addFinalWalkStep(targetStop, itinerary.finalWalk || 0);
            return;
        }

        const secondTransferBoard = stops[itinerary.secondTransferBoardStopIndex];
        const leg3 = itinerary.leg3;
        const leg3EndStopIndex = legEndStopIndex(leg3);
        const route3 = routes[leg3.routeKey];

        if (!route3 || stops[leg3EndStopIndex] === undefined) {
            console.error('Invalid third trip leg', itinerary);
            addTripStep(TEXT.unableDraw, 'trip-step-walk');
            return;
        }

        drawTripMarker(itinerary.secondTransferAlightStopIndex, TEXT.transferExit, '#ef6c00');
        drawTripMarker(itinerary.secondTransferBoardStopIndex, TEXT.transferBoarding, '#7c3aed');

        if (
            !itinerary.secondTransferEstimated &&
            itinerary.secondTransferAlightStopIndex !== itinerary.secondTransferBoardStopIndex
        ) {
            drawTripWalk(
                alight2.lat,
                alight2.lon,
                secondTransferBoard.lat,
                secondTransferBoard.lon,
                itinerary.secondTransferAlightStopIndex,
                itinerary.secondTransferBoardStopIndex,
            );
        }

        addTripStep(
            (itinerary.secondTransferEstimated
                ? TEXT.estimatedTransferPrefix
                : TEXT.transferWalkPrefix) +
                minutesForMeters(itinerary.secondTransferWalk).toFixed(1) +
                TEXT.minutesColon +
                escapeHtml(alight2.name || TEXT.stop) +
                ' &rarr; ' +
                escapeHtml(secondTransferBoard.name || TEXT.stop) +
                '.',
            'trip-step-walk',
        );

        drawTripRouteLeg(leg3, '#7c3aed');
        drawTripMarker(targetStopIndex, TEXT.destination, '#7c3aed');

        addTripStep(
            '<b>' +
                escapeHtml(routeLabel(route3)) +
                '</b>: ' +
                escapeHtml(secondTransferBoard.name || TEXT.stop) +
                ' &rarr; ' +
                escapeHtml(targetStop.name || TEXT.stop) +
                ' (' +
                leg3.rideStops +
                TEXT.rideStopsSuffix,
            'trip-step-leg3',
        );

        if (point.stopIndex === undefined) {
            drawTripWalk(targetStop.lat, targetStop.lon, point.lat, point.lon, targetStopIndex);
        }
        addFinalWalkStep(targetStop, itinerary.finalWalk || 0);
    }

    function showTripToPoint(point) {
        if (!selectedPoint) {
            return;
        }

        const wrapped = map.wrapLatLng([point.lat, point.lon]);
        targetPoint = { lat: wrapped.lat, lon: wrapped.lng };
        if (Number.isInteger(point.stopIndex) && stops[point.stopIndex]) {
            targetPoint.stopIndex = point.stopIndex;
            targetPoint.stopId = stops[point.stopIndex].id;
        }
        // A pending reachability run must not paint over a destination trip.
        profileAbort('new destination');
        ++renderGeneration;
        engineClient.begin(renderGeneration);
        if (renderFrame !== null) cancelAnimationFrame(renderFrame);
        renderFrame = null;
        setTiming(() => TEXT.ready);
        setTargetPickMode(false);
        tripAlternativeIndex = 0;
        syncShareUrl();
        renderTrip(targetPoint);
    }

    function showTripToStop(stopIndex) {
        if (!selectedPoint) {
            return;
        }

        const stop = stops[stopIndex];
        showTripToPoint({
            lat: stop.lat,
            lon: stop.lon,
            stopIndex,
        });
    }

    function selectionKey() {
        if (!selectedPoint) {
            return '';
        }

        return [
            selectedPoint.lat.toFixed(6),
            selectedPoint.lon.toFixed(6),
            walkRadius.toFixed(1),
            Number.isFinite(maxTravelMinutes) ? maxTravelMinutes : 'unlimited',
            Array.from(enabledModes).sort().join(','),
            String(maxTransfers),
            Number.isFinite(maxTravelMinutes) ? maxTravelMinutes.toFixed(0) : 'inf',
        ].join(':');
    }

    function addReachableRouteSegment(routeSegments, segment) {
        if (!segment || segment.endPos <= segment.startPos) {
            return;
        }

        const directionId = relationKey(segment.direction);
        let startPos = segment.startPos;
        let endPos = segment.endPos;
        let startStopIndex = segment.startStopIndex;
        let endStopIndex = segment.endStopIndex;
        const removeKeys = [];

        for (const [key, current] of routeSegments.entries()) {
            if (relationKey(current.direction) !== directionId) {
                continue;
            }

            if (endPos < current.startPos || current.endPos < startPos) {
                continue;
            }

            if (current.startPos < startPos) {
                startPos = current.startPos;
                startStopIndex = current.startStopIndex;
            }

            if (current.endPos > endPos) {
                endPos = current.endPos;
                endStopIndex = current.endStopIndex;
            }

            removeKeys.push(key);
        }

        for (const key of removeKeys) {
            routeSegments.delete(key);
        }

        const key = directionId + ':' + startPos + ':' + endPos;
        routeSegments.set(key, {
            routeKey: segment.routeKey,
            direction: segment.direction,
            startStopIndex: startStopIndex,
            endStopIndex: endStopIndex,
            startPos: startPos,
            endPos: endPos,
            rideStops: endPos - startPos,
        });
    }

    const routeDirectionContinuations = createContinuationPolicy({
        stopDistanceMeters,
        allowInferred: transportConfig.infer_through_service,
    });

    function routeLegPathKey(leg) {
        return legParts(leg)
            .map(
                (part) =>
                    (part.routeKey || leg.routeKey) +
                    ':' +
                    relationKey(part.direction) +
                    ':' +
                    String(part.startPos) +
                    '-' +
                    String(part.endPos),
            )
            .join('>');
    }

    function* collectReachableRouteDataSteps(evidence, legName) {
        const segmentsByRoute = new Map();
        const stopsByRoute = new Map();

        let routeStopCounter = 0;
        for (const [stopIndex, paths] of evidence.entries()) {
            if (++routeStopCounter % 32 === 0) yield null;
            for (const path of flattenEvidence(paths)) {
                const leg = path[legName];

                if (!leg) {
                    continue;
                }

                let routeStops = stopsByRoute.get(leg.routeKey);

                if (!routeStops) {
                    routeStops = new Set();
                    stopsByRoute.set(leg.routeKey, routeStops);
                }

                routeStops.add(stopIndex);

                let routeSegments = segmentsByRoute.get(leg.routeKey);

                if (!routeSegments) {
                    routeSegments = new Map();
                    segmentsByRoute.set(leg.routeKey, routeSegments);
                }

                for (const part of legParts(leg)) {
                    if (part.endPos <= part.startPos) {
                        continue;
                    }

                    addReachableRouteSegment(routeSegments, {
                        routeKey: leg.routeKey,
                        direction: part.direction,
                        startStopIndex: part.direction.stops[part.startPos],
                        endStopIndex: part.direction.stops[part.endPos],
                        startPos: part.startPos,
                        endPos: part.endPos,
                        rideStops: part.endPos - part.startPos,
                    });
                }
            }
        }

        return {
            segmentsByRoute: segmentsByRoute,
            stopsByRoute: stopsByRoute,
        };
    }

    function* collectBestArrivalMinutesSteps(evidence) {
        const result = new Map();

        if (!Number.isFinite(maxTravelMinutes)) {
            return result;
        }

        let arrivalStopCounter = 0;
        for (const [stopIndex, paths] of evidence.entries()) {
            if (++arrivalStopCounter % 32 === 0) yield null;
            let best = Infinity;

            for (const path of flattenEvidence(paths)) {
                prepareItineraryMetrics(path);
                best = Math.min(best, path.totalMinutes);
            }

            if (Number.isFinite(best)) {
                result.set(stopIndex, best);
            }
        }

        return result;
    }

    function normalizedStopName(stopIndex) {
        const stop = stops[stopIndex];
        return stop && stop.name ? stop.name.trim().toLocaleLowerCase() : '';
    }

    function isTechnicalSamePlaceLeg(leg) {
        if (!leg || leg.rideStops > 2) {
            return false;
        }

        const startStopIndex = legStartStopIndex(leg);
        const endStopIndex = legEndStopIndex(leg);

        if (startStopIndex === endStopIndex) {
            return true;
        }

        const startName = normalizedStopName(startStopIndex);
        const endName = normalizedStopName(endStopIndex);

        if (!startName || startName !== endName) {
            return false;
        }

        return stopDistanceMeters(startStopIndex, endStopIndex) <= 300.0;
    }

    function itineraryHasTechnicalSamePlaceLeg(itinerary) {
        return candidateLegs(itinerary).some(isTechnicalSamePlaceLeg);
    }

    function boardingOptionsAtStop(stopIndex) {
        const cached = boardingOptionsCache.get(stopIndex);

        if (cached) {
            return cached;
        }

        const result = [];
        const stop = stops[stopIndex];
        const indexed = data.boarding_index?.[stopIndex];
        if (indexed) {
            for (let i = 0; i < indexed.length; i += 3) {
                const routeKey = stop.routes[indexed[i]];
                if (!isRouteEnabled(routeKey)) continue;
                result.push({
                    routeKey,
                    direction: routes[routeKey].directions[indexed[i + 1]],
                    boardPos: indexed[i + 2],
                });
            }
            boardingOptionsCache.set(stopIndex, result);
            return result;
        }

        for (const routeKey of stop.routes) {
            const route = routes[routeKey];

            if (!route || !isRouteEnabled(routeKey)) {
                continue;
            }

            for (const direction of route.directions) {
                for (const boardPos of stopPositions(direction, stopIndex)) {
                    if (!stopAllowsBoarding(direction, boardPos)) {
                        continue;
                    }

                    result.push({
                        routeKey: routeKey,
                        direction: direction,
                        boardPos: boardPos,
                    });
                }
            }
        }

        boardingOptionsCache.set(stopIndex, result);
        return result;
    }

    function routeEdgeMetrics(routeKey, direction, pos) {
        const key = routeKey + '|' + relationKey(direction) + '|' + String(pos);
        const cached = routeEdgeMetricsCache.get(key);

        if (cached) {
            return cached;
        }

        if (pos < 0 || pos + 1 >= direction.stops.length) {
            return null;
        }

        const edge = {
            routeKey: routeKey,
            direction: direction,
            startStopIndex: direction.stops[pos],
            endStopIndex: direction.stops[pos + 1],
            startPos: pos,
            endPos: pos + 1,
            rideStops: 1,
        };
        const metrics = legEstimatedMinutes(edge);
        routeEdgeMetricsCache.set(key, metrics);
        return metrics;
    }

    /*
     * RAPTOR-style reachability engine.
     * Round 0 = first ride, round 1 = one transfer, round 2 = two transfers.
     * Travel-time is part of the cache key. Increasing the transfer limit
     * computes only missing rounds for the same search settings.
     */
    function reachabilitySearchKey() {
        if (!selectedPoint) {
            return '';
        }

        return [
            selectedPoint.lat.toFixed(6),
            selectedPoint.lon.toFixed(6),
            walkRadius.toFixed(1),
            Number.isFinite(maxTravelMinutes) ? maxTravelMinutes.toFixed(1) : 'inf',
            Array.from(enabledModes).sort().join(','),
        ].join(':');
    }

    const { compareItineraries, itineraryDominates, itineraryTransferCount } =
        createItineraryOrdering(prepareItineraryMetrics);
    const {
        scanRaptorRoundSteps,
        buildRaptorTransferSourcesSteps,
        createInitialRaptorSources,
        candidateLegs,
        candidateTransfers,
        transferStats,
        pruned: raptorPruned,
    } = createRaptorEngine({
        stops,
        routes,
        walkTransfers,
        getMaxTravelMinutes: () => maxTravelMinutes,
        getWalkRadius: () => walkRadius,
        initialWalkMeters: (index) => pointToStopDistanceMeters(selectedPoint, index),
        boardingOptionsAtStop,
        boardingWaitForRoute,
        stopAllowsAlighting,
        routeEdgeMetrics,
        routeDirectionContinuations,
        stopDistanceMeters,
        routeSpeedMetersPerMin,
        isRouteEnabled,
        prepareItineraryMetrics,
        compareItineraries,
        routeLegPathKey,
        flattenEvidence,
        WALK_SPEED_M_PER_MIN,
        WALK_PREFERENCE_EXTRA,
        MODE_DISTANCE_FACTORS,
        MAX_EVIDENCE_PER_PATH,
        MAX_RAPTOR_ONBOARD_LABELS,
        MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE,
        MAX_RAPTOR_TRANSFER_LABELS_PER_STOP,
    });

    // scheduler.yield() is available in Chromium, but not in Safari.
    // Safari's setTimeout(0) fallback can be clamped to ~4 ms per yield, so use
    // MessageChannel tasks to let the browser process input without timer clamping.
    let yieldMessageChannel = null;
    const yieldResolvers = [];
    function eventLoopYield() {
        if (globalThis.scheduler && typeof globalThis.scheduler.yield === 'function') {
            return globalThis.scheduler.yield();
        }
        if (typeof MessageChannel !== 'undefined') {
            if (!yieldMessageChannel) {
                yieldMessageChannel = new MessageChannel();
                yieldMessageChannel.port1.onmessage = () => {
                    const resolve = yieldResolvers.shift();
                    if (resolve) resolve();
                };
            }
            return new Promise((resolve) => {
                yieldResolvers.push(resolve);
                yieldMessageChannel.port2.postMessage(0);
            });
        }
        return new Promise((resolve) => setTimeout(resolve, 0));
    }

    const reachability = createReachabilitySearch({
        cache: reachabilitySearchCache,
        limit: REACHABILITY_CACHE_LIMIT,
        rounds: RAPTOR_ROUNDS,
        initialSources: createInitialRaptorSources,
        scanRound: scanRaptorRoundSteps,
        transferSources: buildRaptorTransferSourcesSteps,
        flattenEvidence,
    });
    const nearbyForSelection = () => findNearbyStops(selectedPoint.lat, selectedPoint.lon);

    function ensureReachabilitySearch() {
        return reachability.sync(reachabilitySearchKey(), maxTransfers + 1, nearbyForSelection);
    }

    async function ensureReachabilitySearchAsync(token, onEvidence, onRideEdge, onRoundDone) {
        const key = reachabilitySearchKey();
        const cached = reachabilitySearchCache.get(key);
        if (engineClient.available && (!cached || cached.builtRounds < maxTransfers + 1)) {
            profilePhaseStart('Walking from start point');
            if (!(await warmWalkingPoint(selectedPoint, token)) || token !== renderGeneration)
                return false;
            profilePhaseEnd('Walking from start point');
            if (engineClient.available) {
                try {
                    const result = await engineClient.search(
                        {
                            key,
                            required: maxTransfers + 1,
                            modes: Array.from(enabledModes),
                            maxTravelMinutes,
                            walkRadius,
                            nearbyStops: nearbyForSelection(),
                            distances: walkContextForPoint(selectedPoint).stopsReached,
                            progress: Boolean(onEvidence || onRideEdge || onRoundDone),
                        },
                        token,
                        {
                            onEvidence,
                            onRideEdge,
                            onRoundDone,
                            onPhase(name, elapsed, details) {
                                const p = runProfile;
                                if (p && !p.finished && p.token === token)
                                    p.workerPhases.push({
                                        phase: name,
                                        wallMs: Math.round(elapsed),
                                        receivedMs: profileElapsed(p),
                                        details,
                                    });
                            },
                            onEvidenceBatch(count, elapsed) {
                                const p = runProfile;
                                if (!p || p.finished || p.token !== token) return;
                                const stats = p.workerEvidence;
                                stats.batches++;
                                stats.buckets += count;
                                stats.decodeMs += elapsed;
                                stats.maxBatchMs = Math.max(stats.maxBatchMs, elapsed);
                            },
                        },
                    );
                    if (!result || token !== renderGeneration) return false;
                    cacheSetBounded(reachabilitySearchCache, key, result, REACHABILITY_CACHE_LIMIT);
                    return true;
                } catch (error) {
                    engineClient.disable(error);
                    if (token !== renderGeneration) return false;
                }
            }
        }
        const result = await reachability.run(reachabilitySearchKey(), maxTransfers + 1, {
            isCurrent: () => token === renderGeneration,
            yieldTask: eventLoopYield,
            getNearbyStops: nearbyForSelection,
            async warm() {
                profilePhaseStart('Walking from start point');
                if (!(await warmWalkingPoint(selectedPoint, token)) || token !== renderGeneration)
                    return false;
                profilePhaseEnd('Walking from start point');
                return true;
            },
            onEvidence,
            onRideEdge,
            onRoundDone,
            onStart: profilePhaseStart,
            onEnd: profilePhaseEnd,
            onRideStep(elapsed) {
                if (runProfile) runProfile.cpu.raptor = (runProfile.cpu.raptor || 0) + elapsed;
            },
            onTransferStep(elapsed) {
                transferStats.cpuMs += elapsed;
                transferStats.steps++;
            },
        });
        return result !== null && token === renderGeneration;
    }

    function* filterEvidenceByTravelLimit(evidence) {
        if (!Number.isFinite(maxTravelMinutes)) {
            return evidence;
        }

        const result = new Map();

        let checked = 0;
        for (const [stopIndex, byPath] of evidence.entries()) {
            const filteredPaths = new Map();

            for (const [pathKey, bucket] of byPath.entries()) {
                if ((++checked & 255) === 0) yield;
                const filtered = bucket.filter(
                    (candidate) => candidate.totalMinutes <= maxTravelMinutes + 1e-7,
                );

                if (filtered.length > 0) {
                    filteredPaths.set(pathKey, filtered);
                }
            }

            if (filteredPaths.size > 0) {
                result.set(stopIndex, filteredPaths);
            }
        }

        return result;
    }

    function* analyzeSelectionSteps(skipGeometry = false) {
        const key = selectionKey();

        if (
            key === analysisCacheKey &&
            analysisCache &&
            (skipGeometry || analysisCache.includesGeometry)
        ) {
            return analysisCache;
        }

        const search = ensureReachabilitySearch();
        const nearbyStops = search.nearbyStops;
        const directEvidence = yield* filterEvidenceByTravelLimit(search.evidence[0]);
        const transferEvidence =
            maxTransfers >= 1 ? yield* filterEvidenceByTravelLimit(search.evidence[1]) : new Map();
        const twoTransferEvidence =
            maxTransfers >= 2 ? yield* filterEvidenceByTravelLimit(search.evidence[2]) : new Map();
        const directRoutes = new Set();
        const directDirectionIds = new Set();

        let analyzed = 0;
        for (const paths of directEvidence.values()) {
            if (++analyzed % 32 === 0) yield null;
            for (const path of flattenEvidence(paths)) {
                directRoutes.add(path.leg1.routeKey);
                directDirectionIds.add(relationKey(path.leg1.direction));
            }
        }

        const directStops = new Set(directEvidence.keys());
        const directTransitStops = new Set(directStops);
        const transferBoardingStops = new Set();
        const transferRoutes = new Set();
        const transferDirectionIds = new Set();
        const transferTransitStops = new Set(transferEvidence.keys());
        const transferOnlyStops = new Set();

        for (const [stopIndex, paths] of transferEvidence.entries()) {
            if (++analyzed % 32 === 0) yield null;
            if (!directStops.has(stopIndex)) {
                transferOnlyStops.add(stopIndex);
            }

            for (const path of flattenEvidence(paths)) {
                transferBoardingStops.add(path.transferBoardStopIndex);
                transferRoutes.add(path.leg2.routeKey);
                transferDirectionIds.add(relationKey(path.leg2.direction));
            }
        }

        const twoTransferBoardingStops = new Set();
        const twoTransferRoutes = new Set();
        const twoTransferDirectionIds = new Set();
        const twoTransferTransitStops = new Set(twoTransferEvidence.keys());
        const twoTransferOnlyStops = new Set();

        for (const [stopIndex, paths] of twoTransferEvidence.entries()) {
            if (++analyzed % 32 === 0) yield null;
            if (!directStops.has(stopIndex) && !transferEvidence.has(stopIndex)) {
                twoTransferOnlyStops.add(stopIndex);
            }

            for (const path of flattenEvidence(paths)) {
                twoTransferBoardingStops.add(path.secondTransferBoardStopIndex);
                twoTransferRoutes.add(path.leg3.routeKey);
                twoTransferDirectionIds.add(relationKey(path.leg3.direction));
            }
        }

        // The progressive route and walking canvases already contain the
        // geometry. Do not rebuild expensive route segments during finalization.
        const emptyData = () => ({
            segmentsByRoute: new Map(),
            stopsByRoute: new Map(),
        });
        const directRouteData = skipGeometry
            ? emptyData()
            : yield* collectReachableRouteDataSteps(directEvidence, 'leg1');
        const transferRouteData = skipGeometry
            ? emptyData()
            : yield* collectReachableRouteDataSteps(transferEvidence, 'leg2');
        const twoTransferRouteData = skipGeometry
            ? emptyData()
            : yield* collectReachableRouteDataSteps(twoTransferEvidence, 'leg3');
        const directArrivalMinutes = skipGeometry
            ? new Map()
            : yield* collectBestArrivalMinutesSteps(directEvidence);
        const transferArrivalMinutes = skipGeometry
            ? new Map()
            : yield* collectBestArrivalMinutesSteps(transferEvidence);
        const twoTransferArrivalMinutes = skipGeometry
            ? new Map()
            : yield* collectBestArrivalMinutesSteps(twoTransferEvidence);

        analysisCacheKey = key;
        analysisCache = {
            includesGeometry: !skipGeometry,
            nearbyStops: nearbyStops,
            directRoutes: directRoutes,
            directDirectionIds: directDirectionIds,
            directTransitStops: directTransitStops,
            directStops: directStops,
            directEvidence: directEvidence,
            directRouteSegments: directRouteData.segmentsByRoute,
            directRouteStops: directRouteData.stopsByRoute,
            directArrivalMinutes: directArrivalMinutes,
            transferBoardingStops: transferBoardingStops,
            transferRoutes: transferRoutes,
            transferDirectionIds: transferDirectionIds,
            transferTransitStops: transferTransitStops,
            transferOnlyStops: transferOnlyStops,
            transferEvidence: transferEvidence,
            transferRouteSegments: transferRouteData.segmentsByRoute,
            transferRouteStops: transferRouteData.stopsByRoute,
            transferArrivalMinutes: transferArrivalMinutes,
            twoTransferBoardingStops: twoTransferBoardingStops,
            twoTransferRoutes: twoTransferRoutes,
            twoTransferDirectionIds: twoTransferDirectionIds,
            twoTransferTransitStops: twoTransferTransitStops,
            twoTransferOnlyStops: twoTransferOnlyStops,
            twoTransferEvidence: twoTransferEvidence,
            twoTransferRouteSegments: twoTransferRouteData.segmentsByRoute,
            twoTransferRouteStops: twoTransferRouteData.stopsByRoute,
            twoTransferArrivalMinutes: twoTransferArrivalMinutes,
        };

        return analysisCache;
    }

    // Keep synchronous API for individual trip lookups; map refresh is async.
    function drainSteps(iterator) {
        while (true) {
            const next = iterator.next();
            if (next.done) return next.value;
        }
    }

    function analyzeSelection() {
        return drainSteps(analyzeSelectionSteps());
    }

    async function analyzeSelectionAsync(token, skipGeometry = false) {
        const iterator = analyzeSelectionSteps(skipGeometry);
        let started = performance.now();
        while (true) {
            if (token !== renderGeneration) return null;
            const next = iterator.next();
            if (next.done) return next.value;
            if (performance.now() - started >= 3) {
                await eventLoopYield();
                started = performance.now();
            }
        }
    }

    async function appendRouteGroup(container, titleKey, routeKeys, transferCount, token) {
        if (token !== renderGeneration || routeKeys.size === 0) {
            return;
        }

        const heading = document.createElement('div');
        heading.className = 'route-group-title';

        if (transferCount === 0) {
            heading.classList.add('route-group-title-direct');
        }

        heading.dataset.i18n = titleKey;
        heading.textContent = TEXT[titleKey];
        container.appendChild(heading);

        const ordered = Array.from(routeKeys);

        const collator = new Intl.Collator(transportI18n.language, { numeric: true });
        ordered.sort((a, b) => {
            const ar = routes[a];
            const br = routes[b];
            const aa = ar && ar.ref ? ar.ref : '';
            const bb = br && br.ref ? br.ref : '';

            return collator.compare(aa, bb);
        });

        let processedChips = 0;
        for (const key of ordered) {
            if (++processedChips % 32 === 0) {
                await eventLoopYield();
                if (token !== renderGeneration) return;
            }
            const route = routes[key];

            if (!route) {
                continue;
            }

            const item = document.createElement('span');
            item.className = 'route-chip';
            item.style.background = routeColor(key);
            item.style.opacity = ['1', '0.65', '0.5'][transferCount];
            item.dataset.routeKey = key;
            item.textContent = routeLabel(route);
            item.style.cursor = 'pointer';

            if (
                selectedRouteFocus &&
                selectedRouteFocus.routeKey === key &&
                selectedRouteFocus.transferCount === transferCount
            ) {
                item.style.outline = '3px solid var(--ui-text)';
                item.style.outlineOffset = '2px';
            }

            item.addEventListener('click', () => {
                const same =
                    selectedRouteFocus &&
                    selectedRouteFocus.routeKey === key &&
                    selectedRouteFocus.transferCount === transferCount;

                selectedRouteFocus = same ? null : { routeKey: key, transferCount: transferCount };
                scheduleFocusRender();
            });

            container.appendChild(item);
        }
    }

    function focusedRouteStops(analysis) {
        if (!selectedRouteFocus) {
            return null;
        }

        const stopMaps = [
            analysis.directRouteStops,
            analysis.transferRouteStops,
            analysis.twoTransferRouteStops,
        ];
        const routeStops = stopMaps[selectedRouteFocus.transferCount].get(
            selectedRouteFocus.routeKey,
        );

        if (!routeStops) {
            selectedRouteFocus = null;
            syncShareUrl();
            return null;
        }

        return routeStops;
    }

    function isFocusedRoute(routeKey, transferCount) {
        return (
            selectedRouteFocus &&
            selectedRouteFocus.routeKey === routeKey &&
            selectedRouteFocus.transferCount === transferCount
        );
    }

    function drawFocusedRouteStops(analysis) {
        const routeStops = focusedRouteStops(analysis);

        if (!routeStops || !selectedRouteFocus) {
            return;
        }

        const color = routeColor(selectedRouteFocus.routeKey, true);

        for (const stopIndex of routeStops) {
            const stop = stops[stopIndex];
            const marker = L.circleMarker([stop.lat, stop.lon], {
                radius: 7,
                weight: 3,
                color: color,
                fillColor: '#fff',
                fillOpacity: 1,
                bubblingMouseEvents: false,
                pane: 'stopPane',
            });

            marker.bindPopup(
                () =>
                    '<b>' +
                    escapeHtml(stop.name || TEXT.stop) +
                    '</b><br>' +
                    escapeHtml(routeLabel(routes[selectedRouteFocus.routeKey])) +
                    "<br><span class='map-muted'>" +
                    TEXT.doubleClick +
                    '</span>',
            );

            marker.on('click', (event) => {
                suppressMapClickUntil = performance.now() + 600;

                if (event.originalEvent) {
                    L.DomEvent.stop(event.originalEvent);
                }
            });

            marker.on('dblclick', (event) => {
                suppressMapClickUntil = performance.now() + 600;

                if (event.originalEvent) {
                    L.DomEvent.stop(event.originalEvent);
                }

                marker.closePopup();
                showTripToStop(stopIndex);
            });

            themedRouteKeys.set(marker, selectedRouteFocus.routeKey);
            marker.addTo(stopLayer);
        }
    }

    async function updateRouteList(directRoutes, transferRoutes, twoTransferRoutes, token) {
        const container = document.getElementById('routes');
        container.innerHTML = '';

        await appendRouteGroup(container, 'groupDirect', directRoutes, 0, token);

        if (maxTransfers >= 1) {
            await appendRouteGroup(container, 'groupTransfer', transferRoutes, 1, token);
        }

        if (maxTransfers >= 2) {
            await appendRouteGroup(container, 'groupTwoTransfers', twoTransferRoutes, 2, token);
        }
    }

    async function renderSelection(token) {
        updateControls();
        if (!selectedPoint) return;
        analysisSummary.hidden = false;
        tripPanel.hidden = true;

        if (selectedRouteFocus) {
            await ensureRouteGeometry();
            if (token !== renderGeneration) return;
        }
        const analysis = await analyzeSelectionAsync(token, !selectedRouteFocus);
        if (!analysis || token !== renderGeneration) return;
        const focusStops = focusedRouteStops(analysis);
        const hasFocus = !!selectedRouteFocus && !!focusStops;
        if (hasFocus) clearProgressiveRoutes();
        const tiers = [
            [analysis.directRoutes, analysis.directRouteSegments, analysis.directStops],
            [analysis.transferRoutes, analysis.transferRouteSegments, analysis.transferOnlyStops],
            [
                analysis.twoTransferRoutes,
                analysis.twoTransferRouteSegments,
                analysis.twoTransferOnlyStops,
            ],
        ];
        for (let tier = maxTransfers; tier >= 0; --tier) {
            const [routeKeys, segments, stopIndexes] = tiers[tier];
            if (hasFocus) {
                let painted = 0;
                for (const routeKey of routeKeys) {
                    if (++painted % 4 === 0) {
                        await eventLoopYield();
                        if (token !== renderGeneration) return;
                    }
                    if (isFocusedRoute(routeKey, tier)) {
                        drawRoute(routeKey, tier, segments.get(routeKey));
                    }
                }
            } else {
                let placed = performance.now();
                for (const stopIndex of stopIndexes) {
                    if (performance.now() - placed >= 3) {
                        await eventLoopYield();
                        if (token !== renderGeneration) return;
                        placed = performance.now();
                    }
                    queueProgressiveStop(stopIndex, tier, token);
                }
            }
        }

        document.getElementById('nearby-count').textContent = analysis.nearbyStops.length;

        document.getElementById('direct-route-count').textContent = analysis.directRoutes.size;

        document.getElementById('direct-stop-count').textContent = analysis.directStops.size;

        document.getElementById('transfer-route-count').textContent =
            maxTransfers >= 1 ? analysis.transferRoutes.size : 0;

        document.getElementById('transfer-stop-count').textContent =
            maxTransfers >= 1 ? analysis.transferOnlyStops.size : 0;

        document.getElementById('two-transfer-route-count').textContent =
            maxTransfers >= 2 ? analysis.twoTransferRoutes.size : 0;

        document.getElementById('two-transfer-stop-count').textContent =
            maxTransfers >= 2 ? analysis.twoTransferOnlyStops.size : 0;

        if (hasFocus) {
            drawFocusedRouteStops(analysis);
        }

        await updateRouteList(
            analysis.directRoutes,
            analysis.transferRoutes,
            analysis.twoTransferRoutes,
            token,
        );
    }

    // A completed unfiltered coverage wave is independent of route focus.
    // Keep its route records, stop tiers and walking buffers for the next view.
    function scheduleFocusRender() {
        if (
            !basePresentationKey ||
            basePresentationKey !== selectionKey() ||
            targetPoint ||
            !coverageRenderer.hasResult() ||
            !reachabilitySearchCache.has(reachabilitySearchKey())
        ) {
            scheduleRender();
            return;
        }
        queueShareUrl();
        const token = ++renderGeneration;
        presentationFocus = !!selectedRouteFocus;
        for (const group of [
            routeOutlineLayers,
            directRouteLayer,
            transferRouteLayer,
            twoTransferRouteLayer,
            stopLayer,
        ])
            group.clearLayers();
        redrawProgressiveRoutes();
        redrawStopCanvas();
        void (async () => {
            if (selectedRouteFocus) {
                await ensureRouteGeometry();
                if (token !== renderGeneration) return;
            }
            const analysis = await analyzeSelectionAsync(token, !selectedRouteFocus);
            if (!analysis || token !== renderGeneration) return;
            const focused = focusedRouteStops(analysis);
            if (focused && selectedRouteFocus) {
                const tier = selectedRouteFocus.transferCount;
                const maps = [
                    analysis.directRouteSegments,
                    analysis.transferRouteSegments,
                    analysis.twoTransferRouteSegments,
                ];
                const key = selectedRouteFocus.routeKey;
                drawRoute(key, tier, maps[tier].get(key));
                drawFocusedRouteStops(analysis);
            } else if (presentationFocus) {
                presentationFocus = false;
                redrawProgressiveRoutes();
                redrawStopCanvas();
            }
            await updateRouteList(
                analysis.directRoutes,
                analysis.transferRoutes,
                analysis.twoTransferRoutes,
                token,
            );
        })().catch((error) => {
            console.error('[map] Focus redraw failed', error);
            if (token === renderGeneration) scheduleRender();
        });
    }

    function scheduleRender() {
        queueShareUrl();
        profileAbort('new settings or point');
        updateControls();
        const token = ++renderGeneration;
        engineClient.begin(token);
        if (renderFrame !== null) cancelAnimationFrame(renderFrame);
        if (!selectedPoint) return;
        if (!targetPoint) profileBegin(token);
        else setTiming(() => TEXT.ready);
        profilePhaseStart('Clear previous results');
        clearResult();
        document.getElementById('routes').replaceChildren();
        for (const id of [
            'nearby-count',
            'direct-route-count',
            'direct-stop-count',
            'transfer-route-count',
            'transfer-stop-count',
            'two-transfer-route-count',
            'two-transfer-stop-count',
        ]) {
            document.getElementById(id).textContent = '0';
        }
        profilePhaseEnd('Clear previous results');
        renderFrame = requestAnimationFrame(async () => {
            renderFrame = null;
            try {
                if (token !== renderGeneration) return;
                if (targetPoint) {
                    renderTrip(targetPoint);
                    return;
                }
                // Show the origin first; build the wave indexes without blocking the UI.
                drawOrigin(selectedPoint.lat, selectedPoint.lon);
                analysisSummary.hidden = false;
                tripPanel.hidden = true;
                const started = performance.now();
                const walkBefore = { ...walkingStats };
                const transferBefore = { ...transferStats };
                // Only the spatial index is needed. Do not construct an unused
                // 2 * edges reverse-lookup index (tens of MB on the Moscow graph).
                profilePhaseStart('Walking snap index');
                if (!(await warmWalkSegmentGrid(token)) || token !== renderGeneration) return;
                profilePhaseEnd('Walking snap index');
                const xy = project(selectedPoint.lon, selectedPoint.lat);
                const anchor = snapWalkXY(xy[0], xy[1]);
                if (!anchor) {
                    showLocationStatus('locationNoGraph');
                } else if (anchor.offset > WALK_APPROX_SNAP_METERS) {
                    const edge = walkEdgeAt(anchor.edgeIndex);
                    const a = walkNodeAt(edge[0]),
                        b = walkNodeAt(edge[1]);
                    const snapped = walkXYToLatLng([
                        a[0] + (b[0] - a[0]) * anchor.t,
                        a[1] + (b[1] - a[1]) * anchor.t,
                    ]);
                    L.polyline([[selectedPoint.lat, selectedPoint.lon], snapped], {
                        color: '#e22236',
                        weight: 2,
                        dashArray: '5 5',
                        interactive: false,
                        pane: 'originPane',
                    }).addTo(originLayer);
                    showLocationStatus('locationApproxGraph', { meters: Math.ceil(anchor.offset) });
                } else if (
                    locationStatusKey === 'locationApproxGraph' ||
                    locationStatusKey === 'locationNoGraph'
                ) {
                    showLocationStatus(null);
                }
                profilePhaseStart('Start coverage wave');
                const wave = startProgressiveCoverage(token, anchor);
                if (runProfile) runProfile.wave = wave;
                wave.begin();
                positionRouteCanvases();
                profilePhaseEnd('Start coverage wave');
                const onEvidence = (stopIndex, candidate, tier, cached = false) => {
                    if (token !== renderGeneration) return;
                    if (runProfile) runProfile.evidenceEvents++;
                    if (candidate.totalMinutes <= maxTravelMinutes + 0.0001) {
                        wave.addSource(
                            tier,
                            stops[stopIndex].walk_node,
                            coverageRadiusForArrival(candidate.totalMinutes),
                        );
                        queueProgressiveStop(stopIndex, tier, token);
                        if (cached) queueProgressiveCandidateLeg(candidate, tier, token);
                    }
                };
                const onRideEdge = (routeKey, direction, pos, tier) => {
                    queueProgressiveRouteEdge(routeKey, direction, pos, tier, token);
                };
                profilePhaseStart('Total transport routing');
                if (
                    !(await ensureReachabilitySearchAsync(token, onEvidence, onRideEdge, (tier) => {
                        profileTier(tier, 'roundReadyMs');
                        wave.closeTier(tier);
                    }))
                )
                    return;
                profilePhaseEnd('Total transport routing');
                if (token !== renderGeneration) return;
                // Close any empty/unrequested tiers as well, then let painting finish.
                profilePhaseStart('Close walking wave sources');
                wave.finish();
                profilePhaseEnd('Close walking wave sources');
                const searchMs = performance.now() - started;
                profilePhaseStart('Final result analysis and DOM');
                await renderSelection(token);
                if (token !== renderGeneration) return;
                profilePhaseEnd('Final result analysis and DOM');
                if (verboseProfile)
                    console.info('Reachability search complete (painting may continue):', {
                        search: Math.round(searchMs),
                        finalize: Math.round(performance.now() - started - searchMs),
                        stopCount: displayedStopIndexes.size,
                        transitEdges: routeQueueCounts(),
                        firstTransitPaint:
                            routeFirstPaintMs === null
                                ? null
                                : Math.round(routeFirstPaintMs - started),
                        transferArcs: transferStats.arcsScanned - transferBefore.arcsScanned,
                        transferCpuMs: Math.round(transferStats.cpuMs - transferBefore.cpuMs),
                        walkingQueries: walkingStats.queries - walkBefore.queries,
                        walkingCpuMs: Math.round(walkingStats.cpuMs - walkBefore.cpuMs),
                        walkingYields: walkingStats.yields - walkBefore.yields,
                        walkingYieldMs: Math.round(walkingStats.yieldMs - walkBefore.yieldMs),
                    });
                const p = runProfile;
                if (p && p.token === token) {
                    p.resultsReadyMs = profileElapsed(p);
                    p.searchDone = true;
                    p.currentPhase = 'Finishing Canvas';
                    p.cpu.walkingDijkstra = walkingStats.cpuMs - walkBefore.cpuMs;
                    p.cpu.walkingYieldsMs = walkingStats.yieldMs - walkBefore.yieldMs;
                    p.cpu.transferCompute = transferStats.cpuMs - transferBefore.cpuMs;
                    p.frames.transferArcs = transferStats.arcsScanned - transferBefore.arcsScanned;
                    if (verboseProfile)
                        console.info(
                            '[map] ROUTING COMPLETE; waiting for Canvas',
                            profileSnapshot(p),
                        );
                    profileUpdateStatus(p);
                    finishRenderWhenIdle(p);
                }
            } catch (error) {
                console.error('[map] RUN FAILED', error);
                if (runProfile && runProfile.token === token) {
                    profileAbort('error: ' + error.message);
                }
            }
        });
    }

    for (const input of modeInputs) {
        input.addEventListener('change', () => {
            enabledModes = selectedTransportModes();
            boardingOptionsCache.clear();
            reachabilitySearchCache.clear();
            itineraryCache.clear();
            analysisCacheKey = null;
            analysisCache = null;
            selectedRouteFocus = null;
            tripAlternativeIndex = 0;
            scheduleRender();
        });
    }

    walkTimeInput.addEventListener('input', scheduleRender);

    transferCountInput.addEventListener('input', scheduleRender);

    travelTimeLimitInput.addEventListener('input', scheduleRender);
    for (const input of [
        walkTimeInput,
        transferCountInput,
        travelTimeLimitInput,
        circleOpacityInput,
        infoCollapseInput,
        ...modeInputs,
    ]) {
        input.addEventListener('change', syncShareUrl);
    }

    map.on('zoomstart', () => {
        suspendRoutesForZoom();
        stopCanvasZooming = true;
        cancelStopCanvasRedraw();
        stopCanvas.style.visibility = 'hidden';
        clearStopPixels();
    });
    map.on('zoomend', () => {
        resumeRoutesAfterZoom();
        stopCanvasZooming = false;
        redrawStopCanvas();
    });
    map.on('moveend', () => {
        if (!stopCanvasZooming) redrawStopCanvas();
        scheduleRouteViewportRedraw();
    });
    map.on('resize', () => {
        redrawStopCanvas();
        scheduleRouteViewportRedraw();
    });
    map.on('zoomstart', coverageRenderer.onZoomStart);
    map.on('zoomend', coverageRenderer.onZoomEnd);
    map.getContainer().addEventListener('wheel', coverageRenderer.onWheel, { passive: true });

    // Pan and resize reuse cached geometry; zoom never shows stale pixels.
    map.on('moveend', coverageRenderer.redraw);
    map.on('resize', coverageRenderer.redraw);

    circleOpacityInput.addEventListener('input', () => {
        circleOpacity = Number(circleOpacityInput.value) / 100.0;
        circleOpacityValue.textContent = Math.round(circleOpacity * 100) + '%';
        coverageRenderer.setOpacity();
        queueShareUrl();
    });

    function backToReachability() {
        targetPoint = null;
        setTargetPickMode(false);
        tripAlternativeIndex = 0;
        syncShareUrl();
        scheduleRender();
    }

    tripBackTop.addEventListener('click', backToReachability);
    tripBack.addEventListener('click', backToReachability);

    function resetSelection() {
        locationRequest.cancel();
        profileAbort('Reset');
        setTiming(() => TEXT.ready);
        ++renderGeneration;
        engineClient.begin(renderGeneration);
        if (renderFrame !== null) cancelAnimationFrame(renderFrame);
        renderFrame = null;
        cancelPendingMapClick();
        map.closePopup();
        selectedPoint = null;
        targetPoint = null;
        selectedRouteFocus = null;
        tripAlternativeIndex = 0;
        analysisCacheKey = null;
        analysisCache = null;
        reachabilitySearchCache.clear();
        itineraryCache.clear();
        setTargetPickMode(false);
        clearResult();
        localCoverageEngine?.release();
        engineClient.begin(renderGeneration, true);
        analysisSummary.hidden = true;
        tripPanel.hidden = true;
        tripAlternatives.replaceChildren();
        tripSteps.replaceChildren();
        document.getElementById('routes').replaceChildren();
        for (const id of [
            'nearby-count',
            'direct-route-count',
            'direct-stop-count',
            'transfer-route-count',
            'transfer-stop-count',
            'two-transfer-route-count',
            'two-transfer-stop-count',
        ]) {
            document.getElementById(id).textContent = '0';
        }
        resetOrigin.disabled = true;
        legendOriginText.textContent = TEXT.chooseStart;
        syncShareUrl();
    }

    // Native Leaflet control: the permission prompt is only triggered by a click.
    let locationButton, locationStatus, locationStatusKey, locationStatusParams;
    function showLocationStatus(key, params) {
        locationStatusKey = key;
        locationStatusParams = params;
        const pending = key === 'locationPending';
        locationButton.setAttribute('aria-busy', String(pending));
        locationButton.setAttribute(
            'aria-label',
            pending ? TEXT.locationCancel : TEXT.locationTitle,
        );
        locationButton.title = pending ? TEXT.locationCancel : TEXT.locationTitle;
        locationStatus.textContent = key ? transportI18n.t(key, params) : '';
        locationStatus.hidden = !key;
        locationStatus.classList.toggle(
            'location-error',
            !!key && !['locationPending', 'locationFound', 'locationApproxGraph'].includes(key),
        );
    }
    const locationRequest = createLocationRequest({
        geolocation: navigator.geolocation,
        secure: window.isSecureContext,
        status: showLocationStatus,
        onLocation: (position) => {
            cancelPendingMapClick();
            map.closePopup();
            map.setView([position.lat, position.lng], Math.max(map.getZoom(), 15));
            selectStartPoint(position, position.accuracy);
        },
    });
    const locationControl = L.control({ position: 'topleft' });
    locationControl.onAdd = () => {
        const container = L.DomUtil.create('div', 'leaflet-location-control');
        locationButton = L.DomUtil.create('button', 'location-button', container);
        locationButton.type = 'button';
        locationButton.innerHTML =
            '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" ' +
            'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
            '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2" fill="currentColor"/>' +
            '<path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>';
        locationStatus = L.DomUtil.create('div', 'location-status', container);
        locationStatus.setAttribute('role', 'status');
        locationStatus.setAttribute('aria-live', 'polite');
        showLocationStatus(null);
        L.DomEvent.disableClickPropagation(container);
        L.DomEvent.disableScrollPropagation(container);
        locationButton.addEventListener('click', () => {
            cancelPendingMapClick();
            locationRequest.toggle();
        });
        return container;
    };
    locationControl.addTo(map);

    resetOrigin.addEventListener('click', resetSelection);

    function selectStartPoint(latlng, accuracy = null) {
        if (accuracy === null) locationRequest.cancel();
        const point = map.wrapLatLng(latlng);
        selectedPoint = {
            lat: point.lat,
            lon: point.lng,
            accuracy,
        };
        resetOrigin.disabled = false;
        targetPoint = null;
        setTargetPickMode(false);
        tripAlternativeIndex = 0;
        selectedRouteFocus = null;

        analysisCacheKey = null;
        analysisCache = null;
        reachabilitySearchCache.clear();
        itineraryCache.clear();
        syncShareUrl();
        scheduleRender();
    }

    function cancelPendingMapClick() {
        if (pendingMapClickTimer === null) {
            return;
        }

        clearTimeout(pendingMapClickTimer);
        pendingMapClickTimer = null;
    }

    map.on('click', (event) => {
        locationRequest.cancel();
        if (targetPickMode && selectedPoint) {
            cancelPendingMapClick();
            suppressMapClickUntil = performance.now() + 600;
            showTripToPoint({
                lat: event.latlng.lat,
                lon: event.latlng.lng,
            });
            return;
        }

        const stopIndex = nearestDisplayedStop(event.latlng, 14);

        if (stopIndex !== null) {
            cancelPendingMapClick();
            suppressMapClickUntil = performance.now() + 600;
            openStopPopup(stopIndex);
            return;
        }

        if (performance.now() < suppressMapClickUntil) {
            return;
        }

        if (event.originalEvent && event.originalEvent._stopped) {
            return;
        }

        const latlng = {
            lat: event.latlng.lat,
            lng: event.latlng.lng,
        };

        cancelPendingMapClick();
        pendingMapClickTimer = setTimeout(() => {
            pendingMapClickTimer = null;
            selectStartPoint(latlng);
        }, MAP_DOUBLE_CLICK_DELAY_MS);
    });

    map.on('dblclick', (event) => {
        locationRequest.cancel();
        cancelPendingMapClick();
        suppressMapClickUntil = performance.now() + 600;

        if (event.originalEvent) {
            L.DomEvent.stop(event.originalEvent);
        }

        if (!selectedPoint) {
            selectStartPoint(event.latlng);
            return;
        }

        const stopIndex = nearestDisplayedStop(event.latlng, 14);
        if (stopIndex !== null) {
            showTripToStop(stopIndex);
            return;
        }

        tripAlternativeIndex = 0;
        showTripToPoint({
            lat: event.latlng.lat,
            lon: event.latlng.lng,
        });
    });

    function updateMapLabels() {
        const expression = mapLabelExpression();
        const style = gl.getStyle();
        for (const layer of style?.layers || []) {
            if (
                layer.type === 'symbol' &&
                layer.layout?.['text-field'] &&
                JSON.stringify(layer.layout['text-field']) !== JSON.stringify(expression)
            ) {
                gl.setLayoutProperty(layer.id, 'text-field', expression);
            }
        }
    }
    gl.on('style.load', updateMapLabels);
    document.addEventListener('transport-language-change', () => {
        for (const style of Object.values(mapStyles)) localizeMapStyle(style);
        // Update only text fields; never replace the transport layers or camera.
        if (gl.isStyleLoaded()) updateMapLabels();
        else if (gl.getStyle()?.layers?.length) {
            // The style may already be installed while individual tiles are loading.
            try {
                updateMapLabels();
            } catch (_) {
                /* Retry on style.load. */
            }
        }
        updateControls();
        timingStatus.textContent = timingText();
        if (locationButton) showLocationStatus(locationStatusKey, locationStatusParams);
        for (const chip of document.querySelectorAll('#routes [data-route-key]')) {
            chip.textContent = routeLabel(routes[chip.dataset.routeKey]);
        }
        if (targetPoint && !tripPanel.hidden) {
            // The existing itinerary cache is reused; selected alternative stays unchanged.
            renderTrip(targetPoint);
        } else if (openLocalizedStop && map.hasLayer(openLocalizedStop)) {
            const index = openLocalizedStop.localeStopIndex;
            openLocalizedStop.setContent(stopPopupContent(index, renderedStopTiers.get(index)));
        } else {
            map.closePopup();
        }
    });
    document.addEventListener('transport-theme-change', () => {
        redrawProgressiveRoutes();
        redrawStopCanvas();
        coverageRenderer.redraw();
        routeOutlineLayers.eachLayer((layer) => layer.setStyle({ color: routeOutlineColor() }));
        tripOutlineLayer.eachLayer((layer) => layer.setStyle({ color: routeOutlineColor() }));
        for (const group of [
            directRouteLayer,
            transferRouteLayer,
            twoTransferRouteLayer,
            stopLayer,
        ]) {
            group.eachLayer((layer) => {
                const key = themedRouteKeys.get(layer);
                if (key && layer.setStyle) layer.setStyle({ color: routeColor(key, true) });
            });
        }
        tripWalkLayer.eachLayer((layer) => {
            layer.setStyle({ color: transportBootTheme.dark ? '#c3cbd6' : '#555' });
        });
    });
    positionRouteCanvases();
    updateControls();
    analysisSummary.hidden = true;
    bootPhase('LOADING MAP TILES', 'Waiting for vector map tiles to become visible...');
    await baseMapReady;
    console.info('[map] BASE MAP READY', Math.round(performance.now() - bootStarted), 'ms');
    console.info(
        '[map] BOOT COMPLETE',
        Math.round(performance.now() - bootStarted),
        'ms; ready to select origin',
    );
    bootCameraObserver.disconnect();
    if (initialShare.origin) {
        selectedPoint = { ...initialShare.origin, accuracy: null };
        targetPoint = initialShare.target;
        if (targetPoint && initialShare.targetStop !== null) {
            const index = stops.findIndex((stop) => stop.id === initialShare.targetStop);
            if (index >= 0) {
                targetPoint = {
                    lat: stops[index].lat,
                    lon: stops[index].lon,
                    stopIndex: index,
                    stopId: stops[index].id,
                };
            }
        }
        tripAlternativeIndex = targetPoint ? initialShare.alternative : 0;
        if (
            !targetPoint &&
            initialShare.focus &&
            initialShare.tier !== null &&
            Object.hasOwn(routes, initialShare.focus)
        ) {
            selectedRouteFocus = {
                routeKey: initialShare.focus,
                transferCount: initialShare.tier,
            };
        }
        resetOrigin.disabled = false;
    }
    shareReady = true;
    syncShareUrl();
    bootComplete();
    if (selectedPoint) scheduleRender();
})().catch((error) => {
    console.error('Transport map initialization failed:', error);
    bootFailed(error);
    const container = document.getElementById('map');
    if (container) {
        container.textContent = transportI18n.t('initError', { error: error.message });
        container.style.padding = '24px';
        container.style.boxSizing = 'border-box';
        container.style.color = 'var(--ui-danger)';
    }
});
