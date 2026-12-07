/* The standalone SVG provides the static scene and the Canvas alpha mask. */
const bootUI = {
    overlay: document.getElementById('boot-overlay'),
    canvas: document.getElementById('boot-network'),
    stage: document.getElementById('boot-stage'),
    percent: document.getElementById('boot-percent'),
    meter: document.getElementById('boot-meter'),
    fill: document.getElementById('boot-meter-fill'),
    details: document.getElementById('boot-details'),
    error: document.getElementById('boot-error'),
    errorMessage: document.getElementById('boot-error-message'),
};
const bootReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const bootMainScript = document.currentScript.dataset.mapScript;
let bootStopAnimation = () => {};
let bootPreview = new URLSearchParams(location.search).get('boot-preview') === '1';
const bootPreviewButton = document.getElementById('boot-preview-toggle');
let bootMapStarted = false;
let bootMapReady = false;
let bootLeaving = false;

// Advisory only: never change map startup based on browser identity.
const bootUA = navigator.userAgent;
const bootSafari =
    /Version\/[\d.]+.*Safari\//.test(bootUA) &&
    !/Chrome|Chromium|CriOS|FxiOS|Edg|OPR|OPiOS|DuckDuckGo|YaBrowser/i.test(bootUA);
document.getElementById('boot-browser-warning').hidden = !bootSafari;

function updateBootPreviewButton() {
    bootPreviewButton.dataset.i18n = bootPreview ? 'bootOpenMap' : 'bootStay';
    bootPreviewButton.textContent = transportI18n.t(bootPreviewButton.dataset.i18n);
    bootPreviewButton.hidden = bootLeaving || !bootMainScript;
}
function setBootPreview(value) {
    const url = new URL(location.href);
    if (value) url.searchParams.set('boot-preview', '1');
    else url.searchParams.delete('boot-preview');
    history.replaceState(history.state, '', url.href);
    bootPreview = value;
    updateBootPreviewButton();
    if (bootPreview) {
        if (bootMapReady) bootPhase('PREVIEW', 'Map is ready');
        return;
    }
    if (bootMapReady) bootComplete();
    else if (!bootMapStarted) startMap();
}
bootPreviewButton.addEventListener('click', () => setBootPreview(!bootPreview));

// Enable preloaded styles without inline HTML handlers (CSP script-src-attr 'none').
// Switching rel works even when preload finished before this deferred script runs.
for (const link of document.querySelectorAll(
    'link[rel="preload"][as="style"][data-activate-stylesheet]',
)) {
    link.rel = 'stylesheet';
    link.removeAttribute('as');
}

(() => {
    'use strict';
    const canvas = bootUI.canvas;
    const image = document.getElementById('boot-roads');
    // The separate Canvas is decorative only. The image paints without JS.
    if (!image || !canvas || bootReducedMotion) return;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;
    let width = 1,
        height = 1,
        dpr = 1;
    let mask = null,
        front = null,
        raf = null,
        lastFrame = 0;
    let paused = false;
    let observer = null;
    let start = 0;
    let ready = false;
    const duration = 6800;
    const waveInterval = 3400;

    function surface() {
        const offscreen = document.createElement('canvas');
        offscreen.width = canvas.width;
        offscreen.height = canvas.height;
        return offscreen;
    }

    function resize() {
        const bounds = canvas.getBoundingClientRect();
        const nextWidth = Math.max(1, bounds.width);
        const nextHeight = Math.max(1, bounds.height);
        const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
        if (mask && width === nextWidth && height === nextHeight && dpr === nextDpr) return;
        width = nextWidth;
        height = nextHeight;
        dpr = nextDpr;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        mask = surface();
        front = surface();
        const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
        const imageWidth = scale * image.naturalWidth;
        const imageHeight = scale * image.naturalHeight;
        const x = (width - imageWidth) / 2;
        const y = (height - imageHeight) / 2;
        const painter = mask.getContext('2d');
        painter.setTransform(dpr, 0, 0, dpr, 0, 0);
        painter.drawImage(image, x, y, imageWidth, imageHeight);
    }

    function frame(now) {
        raf = null;
        if (paused || bootUI.overlay.hidden || document.hidden) return;
        raf = requestAnimationFrame(frame);
        if (now - lastFrame < 50) return; // At most 20 FPS.
        lastFrame = now;
        render(Math.max(0, now - start));
    }

    function render(elapsed) {
        ctx.clearRect(0, 0, width, height);
        const youngestAge = elapsed % waveInterval;
        // Draw the older wave first. Never launch a wave before the animation starts.
        const oldestAge =
            Math.min(Math.floor(elapsed / waveInterval), Math.ceil(duration / waveInterval) - 1) *
                waveInterval +
            youngestAge;
        for (let age = oldestAge; age >= 0; age -= waveInterval) {
            if (age < duration) drawWave(age / duration);
        }
    }

    function drawWave(phase) {
        const radius = 4 + phase * Math.hypot(width, height) * 0.43;
        const fade = Math.max(0, Math.min(1, phase * 9, (1 - phase) * 7));
        if (!fade) return;
        const f = front.getContext('2d');
        f.setTransform(dpr, 0, 0, dpr, 0, 0);
        f.clearRect(0, 0, width, height);
        f.drawImage(mask, 0, 0, width, height);
        f.globalCompositeOperation = 'source-in';
        const gradient = f.createRadialGradient(
            width / 2,
            height / 2,
            0,
            width / 2,
            height / 2,
            radius,
        );
        const waveColor = transportBootTheme.dark ? '253,180,143' : '213,77,12';
        const trailColor = transportBootTheme.dark ? '237,139,125' : '225,99,23';
        gradient.addColorStop(0, `rgba(${trailColor},.2)`);
        gradient.addColorStop(0.48, `rgba(${trailColor},.06)`);
        gradient.addColorStop(0.73, `rgba(${trailColor},.28)`);
        gradient.addColorStop(0.91, `rgba(${waveColor},.96)`);
        gradient.addColorStop(1, `rgba(${waveColor},0)`);
        f.fillStyle = gradient;
        f.fillRect(0, 0, width, height);
        f.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = fade;
        ctx.drawImage(front, 0, 0, width, height);
        ctx.globalAlpha = 1;
    }

    function onVisibility() {
        if (!document.hidden && !paused && ready && raf === null) {
            raf = requestAnimationFrame(frame);
        }
    }
    function begin() {
        if (paused || bootUI.overlay.hidden || !image.naturalWidth || !image.naturalHeight) {
            return;
        }
        start = performance.now();
        ready = true;
        resize();
        raf = requestAnimationFrame(frame);
        window.addEventListener('resize', resize, { passive: true });
        if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(resize);
            observer.observe(canvas);
        }
        document.addEventListener('visibilitychange', onVisibility);
    }
    bootStopAnimation = () => {
        paused = true;
        if (raf !== null) cancelAnimationFrame(raf);
        image.removeEventListener('load', begin);
        window.removeEventListener('resize', resize);
        if (observer) observer.disconnect();
        document.removeEventListener('visibilitychange', onVisibility);
    };
    if (image.complete) begin();
    else image.addEventListener('load', begin, { once: true });
})();

let bootStage = 'INITIALIZING';
let bootDetail = 'Connecting to the data source...';
let bootDownload = null;
let bootHasFailed = false;
bootUI.stage.dataset.i18nDynamic = 'true';
bootUI.details.dataset.i18nDynamic = 'true';
document.addEventListener('transport-language-change', () => {
    bootUI.stage.textContent = bootHasFailed
        ? transportI18n.t('bootFailed')
        : transportI18n.label(bootStage);
    if (bootDownload) bootProgress(...bootDownload);
    else bootUI.details.textContent = transportI18n.label(bootDetail);
});
function bootPhase(stage, detail) {
    bootStage = stage;
    bootDownload = null;
    if (detail) bootDetail = detail;
    bootUI.stage.textContent = transportI18n.label(stage);
    // Non-download phases have no measurable percentage. Do not fake progress.
    bootUI.meter.classList.add('is-indeterminate');
    bootUI.meter.removeAttribute('aria-valuenow');
    bootUI.percent.hidden = true;
    bootUI.percent.textContent = '';
    if (detail) bootUI.details.textContent = transportI18n.label(detail);
}
function bootProgress(received, total) {
    if (bootStage !== 'FETCHING DATA') return;
    bootDownload = [received, total];
    if (total > 0) {
        const percent = Math.max(0, Math.min(100, Math.floor((received * 100) / total)));
        bootUI.meter.classList.remove('is-indeterminate');
        bootUI.fill.style.width = percent + '%';
        bootUI.meter.setAttribute('aria-valuenow', String(percent));
        bootUI.percent.hidden = false;
        bootUI.percent.textContent = percent + '%';
        bootUI.details.textContent = transportI18n.t('downloadedTotal', {
            received: (received / 1048576).toFixed(1),
            total: (total / 1048576).toFixed(1),
        });
    } else {
        bootUI.meter.classList.add('is-indeterminate');
        bootUI.meter.removeAttribute('aria-valuenow');
        bootUI.percent.hidden = true;
        bootUI.percent.textContent = '';
        bootUI.details.textContent = transportI18n.t('downloaded', {
            received: (received / 1048576).toFixed(1),
        });
    }
}
function bootComplete() {
    bootMapReady = true;
    if (bootPreview) {
        bootPhase('PREVIEW', 'Map is ready');
        return;
    }
    if (bootLeaving) return;
    bootLeaving = true;
    updateBootPreviewButton();
    bootStopAnimation();
    if (bootReducedMotion) {
        bootUI.overlay.hidden = true;
        return;
    }
    bootUI.overlay.classList.add('is-complete');
    setTimeout(() => {
        bootUI.overlay.hidden = true;
    }, 350);
}
function bootFailed(error) {
    // Keep the scene animated so a failed request cannot freeze the page.
    bootHasFailed = true;
    bootUI.overlay.hidden = false;
    bootUI.stage.textContent = transportI18n.t('bootFailed');
    bootUI.percent.hidden = true;
    bootUI.error.hidden = false;
    bootUI.errorMessage.textContent = String((error && error.message) || error);
}
document.getElementById('boot-retry').addEventListener('click', () => location.reload());
// Transport data decoding alone does not mean the visual base map is ready.
// Wait for *visible* vector features rather than an idle event: a single failed
// tile, a style transition, or a missed sourcedata callback can prevent idle
// indefinitely, even when the actual map has been painted. A bounded fallback
// accepts a visible (possibly partially loaded) base map without hiding the
// overlay on a still-empty WebGL canvas.
function waitForBaseMapReady(layer, timeoutMs = 30000) {
    const gl = layer.getMaplibreMap();
    if (!gl) return Promise.reject(new Error('MapLibre map was not initialized'));
    return new Promise((resolve, reject) => {
        let finished = false;
        let firstVisibleAt = null;
        let lastCheckAt = 0;
        let lastError = '';
        const timeout = setTimeout(() => {
            const detail = lastError ? ' Last map error: ' + lastError : '';
            fail(
                new Error(
                    'Map tiles were not visible after ' +
                        timeoutMs / 1000 +
                        's.' +
                        detail +
                        ' Check the tile server, network and WebGL support.',
                ),
            );
        }, timeoutMs);
        // Poll as well as listening to render: MapLibre can stop emitting idle
        // when one tile fails or the style keeps repainting.
        const poll = setInterval(check, 200);
        function cleanup() {
            clearTimeout(timeout);
            clearInterval(poll);
            gl.off('load', check);
            gl.off('render', check);
            gl.off('idle', check);
            gl.off('error', onError);
        }
        function fail(error) {
            if (finished) return;
            finished = true;
            cleanup();
            reject(error);
        }
        function onError(event) {
            lastError = String(event.error?.message || event.error || 'unknown error');
            console.warn('[map] BASE MAP RESOURCE ERROR:', lastError);
        }
        function check() {
            if (finished) return;
            const now = Date.now();
            if (now - lastCheckAt < 180) return; // queryRenderedFeatures is costly.
            lastCheckAt = now;
            const canvas = gl.getCanvas();
            if (!canvas || !canvas.width || !canvas.height) return;
            let features;
            try {
                // Unlike 'load', 'idle' and areTilesLoaded(), this proves that
                // a real vector layer has made it into a rendered frame.
                features = gl.queryRenderedFeatures();
            } catch (_) {
                return;
            } // Style is not ready for querying yet.
            if (!features || features.length === 0) {
                firstVisibleAt = null;
                return;
            }
            if (firstVisibleAt === null) firstVisibleAt = now;
            const tilesLoaded = typeof gl.areTilesLoaded === 'function' && gl.areTilesLoaded();
            const visibleFor = now - firstVisibleAt;
            // Prefer fully loaded tiles, but don't block forever on an idle
            // event or an unrelated tile that never finishes. Allow the map
            // some time to fill the viewport before accepting partial tiles.
            if (!(tilesLoaded && visibleFor >= 400) && visibleFor < 2500) return;
            finished = true;
            cleanup();
            console.info(
                '[map] BASE MAP PAINTED',
                tilesLoaded ? 'tiles loaded' : 'visible tiles; other tiles pending',
            );
            // Let the compositing frame hit the screen before removing overlay.
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(frameFallback);
                resolve();
            };
            // A hidden Safari tab may suspend requestAnimationFrame entirely.
            const frameFallback = setTimeout(done, 500);
            requestAnimationFrame(() => requestAnimationFrame(done));
        }
        gl.on('load', check);
        gl.on('render', check);
        gl.on('idle', check);
        gl.on('error', onError);
        check(); // Cached map may be rendered already.
    });
}
function loadTransportData(transportConfig) {
    bootPhase('FETCHING DATA', 'Starting download...');
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL(transportConfig.data_worker_file, document.baseURI));
        worker.onmessage = (event) => {
            const message = event.data;
            if (message.type === 'progress') bootProgress(message.received, message.total);
            else if (message.type === 'phase') bootPhase(message.stage, message.detail);
            else if (message.type === 'ready') {
                console.info('[map] WORKER decode', message.decodeMs, 'ms');
                console.info('[map] WORKER pedestrian CSR', message.csrMs, 'ms');
                console.info('[map] WORKER spatial grid', message.gridMs, 'ms');
                if (message.engine) {
                    worker.onmessage = null;
                    worker.onerror = null;
                    message.data.engineWorker = worker;
                } else worker.terminate();
                resolve(message.data);
            } else if (message.type === 'error') {
                worker.terminate();
                reject(new Error(message.message));
            }
        };
        worker.onerror = (event) => {
            worker.terminate();
            reject(new Error(event.message || 'Data Worker could not start'));
        };
        worker.postMessage({
            url: new URL(transportConfig.data_file, document.baseURI).href,
            identity: transportConfig.data_identity,
            engineConfig: transportConfig,
        });
    });
}

// Start the application at most once. A direct preview does not load the graph.
function startMap() {
    if (bootMapStarted || bootPreview || !bootMainScript) return;
    bootMapStarted = true;
    const script = document.createElement('script');
    script.type = 'module';
    script.src = bootMainScript;
    script.onerror = () => bootFailed(new Error('Could not load the map script'));
    document.body.appendChild(script);
}
// Let the initial loader paint before starting expensive work.
transportI18n.ready
    .then(() => {
        updateBootPreviewButton();
        if (bootPreview || !bootMainScript) {
            bootPhase('PREVIEW', 'Loading screen preview / no transport data requested');
            return;
        }
        requestAnimationFrame(() => requestAnimationFrame(startMap));
        setTimeout(startMap, 300);
    })
    .catch(bootFailed);
