/**
 * Headless end-to-end harness: the real, unpacked extension in a real browser.
 *
 * The unit suites run the shipped files under node with shims. That is fast
 * and catches logic regressions, but it cannot see anything that only exists
 * in Chrome: declarativeNetRequest's own validation, MAIN/ISOLATED world
 * injection order, content-script match behaviour, the service worker
 * lifecycle, real Shadow DOM and focus, or what the popup actually renders.
 * This harness covers that layer.
 *
 * Browser choice: Chrome for Testing, as provisioned by Puppeteer. Branded
 * Google Chrome stopped honouring --load-extension in v137, so the Chrome
 * installed on a developer machine cannot load an unpacked extension
 * headlessly; Chrome for Testing still can. Runs in new headless mode, which
 * supports extensions (the old headless shell never did).
 *
 * Every test talks to the background through a real extension page and
 * chrome.runtime.sendMessage — the same boundary the popup and editors use —
 * rather than reaching into storage, so the handlers, DNR sync and state
 * broadcast are all exercised for real.
 */

const http = require('http');
const path = require('path');
const puppeteer = require('puppeteer');
const { execFileSync } = require('child_process');

const EXTENSION_PATH = path.resolve(__dirname, '..', '..');

/**
 * Endpoints for comparing a native XHR with a patched or mocked one in the
 * same browser (tests/e2e/rt-xhr-patch.e2e.test.js). The last path segment
 * picks the endpoint, so `/rt/native/text` and `/rt/patched/text` answer the
 * same and only a rule's URL pattern tells them apart. No response is cached.
 *
 *   echo      the request as the server received it (method, type, body)
 *   text      ?type=&body=&reason=  the body as UTF-8 text (and that reason phrase)
 *   bytes     ?type=&hex=   the body as raw bytes
 *   drip      ?chunks=&size=&gap=&length=1  chunks `gap` ms apart, with a
 *             Content-Length only when `length` is set
 *   gzip      ?size=  a gzip-encoded text body with its (encoded) Content-Length
 *   status    ?code=  an empty or one-byte body with that status
 *   redirect  ?to=    a 302 to `to`
 */
function rtEndpoint(req, res, url) {
    const name = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
    const q = url.searchParams;
    const base = { 'Cache-Control': 'no-store' };
    const send = (status, headers, buffer, reason) => {
        const all = { ...base, 'Content-Length': buffer.length, ...headers };
        if (reason === undefined) res.writeHead(status, all);
        else res.writeHead(status, reason, all);
        res.end(req.method === 'HEAD' ? undefined : buffer);
    };
    if (name === 'echo') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            send(200, { 'Content-Type': 'application/json' }, Buffer.from(JSON.stringify({
                method: req.method,
                contentType: req.headers['content-type'] === undefined ? null : req.headers['content-type'],
                headers: req.headers,
                length: body.length,
                body: body.toString('utf8')
            })));
        });
        return;
    }
    if (name === 'text') {
        const reason = q.get('reason');
        send(200, { 'Content-Type': q.get('type') || 'text/plain' }, Buffer.from(q.get('body') || '', 'utf8'), reason === null ? undefined : reason);
        return;
    }
    if (name === 'bytes') {
        send(200, { 'Content-Type': q.get('type') || 'application/octet-stream' }, Buffer.from(q.get('hex') || '', 'hex'));
        return;
    }
    if (name === 'drip') {
        const chunks = Number(q.get('chunks') || 4);
        const size = Number(q.get('size') || 1000);
        const gap = Number(q.get('gap') || 120);
        const headers = { ...base, 'Content-Type': q.get('type') || 'text/plain' };
        if (q.get('length')) headers['Content-Length'] = chunks * size;
        res.writeHead(200, headers);
        let sent = 0;
        const next = () => {
            res.write(Buffer.alloc(size, 0x61));
            sent += 1;
            if (sent === chunks) res.end();
            else setTimeout(next, gap);
        };
        next();
        return;
    }
    if (name === 'gzip') {
        const raw = Buffer.alloc(Number(q.get('size') || 5000), 0x62);
        send(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' }, require('zlib').gzipSync(raw));
        return;
    }
    if (name === 'status') {
        const code = Number(q.get('code') || 200);
        const empty = code === 204 || code === 304;
        res.writeHead(code, { ...base, 'Content-Type': 'text/plain', ...(empty ? {} : { 'Content-Length': 1 }) });
        res.end(empty || req.method === 'HEAD' ? undefined : 'x');
        return;
    }
    if (name === 'redirect') {
        res.writeHead(302, { ...base, Location: q.get('to') || '/rt/native/text' });
        res.end();
        return;
    }
    res.writeHead(404, base);
    res.end();
}

/**
 * Local test origin. Endpoints are designed so an assertion can tell a mocked
 * response from a real one, and so DNR effects — which happen in the network
 * stack, invisible to page JavaScript — can be read back from the server's
 * view of the request.
 */
function startServer() {
    const requests = [];

    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const entry = { method: req.method, path: url.pathname, query: url.search, headers: req.headers, body: '' };
        requests.push(entry);
        req.on('data', (part) => { entry.body += part; });

        const json = (status, body, extraHeaders = {}) => {
            res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
            res.end(JSON.stringify(body));
        };

        if (url.pathname === '/favicon.ico') {
            // Answered so the browser's automatic favicon request does not
            // show up as a console error in every test's error log.
            res.writeHead(204);
            res.end();
            return;
        }

        if (url.pathname === '/page' || url.pathname === '/page2') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<!doctype html><html><head><meta charset="utf-8"><title>SpliceTap E2E</title></head>' +
                '<body><h1>SpliceTap e2e target</h1><p id="status">ready</p></body></html>');
            return;
        }

        if (url.pathname === '/csp-page') {
            // A page that locks itself down hard. MAIN-world content scripts
            // are injected by the browser, not by the page, so its CSP must
            // not stop interception — this is what proves that.
            res.writeHead(200, {
                'Content-Type': 'text/html',
                'Content-Security-Policy': "default-src 'none'; script-src 'none'; connect-src 'self'; style-src 'none'"
            });
            res.end('<!doctype html><html><head><meta charset="utf-8"><title>Strict CSP</title></head><body>locked down</body></html>');
            return;
        }

        if (url.pathname === '/frames') {
            // One same-origin and one cross-origin child (127.0.0.1 vs
            // localhost on the same port), for all_frames interception.
            const port = req.socket.localPort;
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<!doctype html><html><head><meta charset="utf-8"><title>Frames</title></head><body>' +
                '<iframe id="same" src="http://127.0.0.1:' + port + '/page"></iframe>' +
                '<iframe id="cross" src="http://localhost:' + port + '/page"></iframe></body></html>');
            return;
        }

        if (url.pathname === '/echo' || url.pathname.startsWith('/echo/')) {
            // Everything the network stack actually delivered: lets a test see
            // a header DNR added or a query param DNR rewrote. RB-2: also under
            // /echo/<anything>, with the path as it arrived (encoded).
            json(200, {
                real: true,
                path: url.pathname,
                headers: req.headers,
                query: Object.fromEntries(url.searchParams.entries())
            });
            return;
        }

        // Page resources (not fetch/XHR), for checking what rule types reach.
        if (url.pathname === '/assets/app.js' || url.pathname === '/assets/app-local.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            res.end(`window.__assetFrom = ${JSON.stringify(url.pathname)};`);
            return;
        }
        if (url.pathname === '/assets/style.css') {
            res.writeHead(200, { 'Content-Type': 'text/css' });
            res.end('#status { color: rgb(1, 2, 3); }');
            return;
        }
        if (url.pathname === '/assets/pixel.png') {
            // 1x1 transparent PNG.
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
            return;
        }

        // Fixed real responses for patch-mode and fidelity comparisons.
        if (url.pathname === '/api/readme-user') {
            json(200, { user: { name: 'Real', role: 'user' }, count: 3 });
            return;
        }
        if (url.pathname === '/api/missing') {
            json(404, { error: 'missing' });
            return;
        }
        if (url.pathname === '/api/list') {
            json(200, [1, 2, 3]);
            return;
        }
        if (url.pathname === '/text/plain') {
            res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Origin-Server': 'yes' });
            res.end('plain real text');
            return;
        }

        if (url.pathname === '/redirect-target') {
            json(200, { real: true, redirected: true });
            return;
        }

        if (url.pathname === '/graphql') {
            let body = '';
            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => json(200, { real: true, received: body }));
            return;
        }

        if (url.pathname.startsWith('/rt/')) {
            rtEndpoint(req, res, url);
            return;
        }

        if (url.pathname.startsWith('/api/')) {
            json(200, { real: true, id: 1, name: 'real', keep: true, path: url.pathname }, {
                'X-Origin-Server': 'yes'
            });
            return;
        }

        json(404, { real: true, error: 'not found' });
    });

    return new Promise((resolve) => {
        server.listen(0, () => {
            const { port } = server.address();
            resolve({ server, requests, baseUrl: `http://127.0.0.1:${port}` });
        });
    });
}

/**
 * SWS-4: turn on "Allow User Scripts" for the extension, as the user does on
 * its chrome://extensions details page (Chrome 138+), or Developer mode,
 * which gated the API before that.
 */
async function allowUserScripts(browser, extensionId) {
    const page = await browser.newPage();
    try {
        await page.goto(`chrome://extensions/?id=${extensionId}`, { waitUntil: 'load' });
        const outcome = await page.evaluate(async (id) => {
            const dp = chrome.developerPrivate;
            const info = await dp.getExtensionInfo(id);
            if (info && info.userScriptsAccess) {
                await dp.updateExtensionConfiguration({ extensionId: id, userScriptsAccess: true });
                return (await dp.getExtensionInfo(id)).userScriptsAccess.isActive ? 'toggle' : 'toggle-failed';
            }
            await dp.updateProfileConfiguration({ inDeveloperMode: true });
            return 'developer-mode';
        }, extensionId);
        if (/failed/.test(outcome)) throw new Error(`could not allow user scripts (${outcome})`);
        return outcome;
    } finally {
        await page.close();
    }
}

// Puppeteer's `enableExtensions` loads through the CDP method
// Extensions.loadUnpacked, which older Chrome lacks: on the manifest's
// minimum, 120, the launch rejects and the suite hangs. Below 137 the
// harness loads with the command-line flags instead (Chrome for Testing
// honours them in every version; branded Chrome dropped them in 137).
let chromeMajorCache;
function chromeMajor() {
    if (chromeMajorCache !== undefined) return chromeMajorCache;
    chromeMajorCache = null;
    try {
        const exe = process.env.PUPPETEER_EXECUTABLE_PATH || puppeteer.executablePath();
        const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 15000 });
        const match = /(\d+)\.\d+\.\d+\.\d+/.exec(out);
        if (match) chromeMajorCache = Number(match[1]);
    } catch (e) {
        // Unknown: keep the default loader.
    }
    return chromeMajorCache;
}

function extensionLaunchOptions(extensionPath) {
    const major = chromeMajor();
    if (major !== null && major < 137) {
        return {
            ignoreDefaultArgs: ['--disable-extensions'],
            args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
        };
    }
    return { enableExtensions: [extensionPath], args: [] };
}

async function launch(options = {}) {
    const extensionPath = options.extensionPath || EXTENSION_PATH;
    const { server, requests, baseUrl } = await startServer();

    const loader = extensionLaunchOptions(extensionPath);
    const browser = await puppeteer.launch({
        // SPLICETAP_E2E_HEADFUL=1 (under xvfb-run in CI): Chrome 120's
        // headless mode does not route mouse input into every frame, though a
        // real display does.
        headless: process.env.SPLICETAP_E2E_HEADFUL !== '1',
        pipe: true,
        ...(options.devtools ? { devtools: true } : null), // DevTools open for every tab
        ...(options.userDataDir ? { userDataDir: options.userDataDir } : null), // a profile a test opens twice
        ...loader,
        // options.args: extra flags, e.g. tests/real's proxy settings.
        args: ['--no-first-run', '--no-default-browser-check', ...loader.args, ...(options.args || [])]
    });

    const swTarget = await browser.waitForTarget(
        (t) => t.type() === 'service_worker' && t.url().endsWith('/service_worker/background.js'),
        { timeout: 20000 }
    );
    const extensionId = new URL(swTarget.url()).host;
    // Attaching a DevTools session to the worker (to collect its console)
    // also changes its lifecycle: an attached worker is never idled out, and
    // one stopped through DevTools can restart paused for the debugger. A
    // test of service-worker termination therefore launches with
    // attachWorker:false and lets Chrome idle the worker out for real.
    const attachWorker = options.attachWorker !== false;
    const worker = attachWorker ? await swTarget.worker() : null;

    // Everything the extension logs at error level, across every context, is
    // collected so a test can assert a flow ran clean — not merely that it
    // produced the right answer while throwing on the side.
    // `errors` is per test (reset() clears it). `allErrors` is never cleared,
    // so a suite's closing "ran without errors" check sees everything any of
    // its tests caused. `startupErrors` is a snapshot taken once the control
    // page has loaded — an earlier version only had the per-test list, and a
    // reset() before the assertion erased the popup crashing on every open.
    const errors = [];
    const allErrors = [];
    const record = (entry) => { errors.push(entry); allErrors.push(entry); };
    if (worker) {
        worker.on('console', (msg) => {
            if (msg.type() === 'error') record({ where: 'service_worker', text: msg.text() });
        });
    }

    const extUrl = (p) => `chrome-extension://${extensionId}/${p}`;

    // Snapshot of tabs before the harness opens anything, so a test can check
    // that installing the extension did not open a page on its own.
    await new Promise((r) => setTimeout(r, 500));
    const initialPages = (await browser.pages()).map((p) => p.url());

    // SWS-4: code responses run through chrome.userScripts, which Chrome opens
    // only once the user allows user scripts for the extension. A test of the
    // state before that launches with userScripts:false.
    if (options.userScripts !== false) await allowUserScripts(browser, extensionId);

    // Control page: a real extension page, used as the sender for background
    // messages. popup.html is the natural choice — it is the surface that
    // sends these messages in production.
    const control = await browser.newPage();
    watchPage(control, 'control', record);
    await control.goto(extUrl('popup/popup.html'), { waitUntil: 'load' });

    // Let the control page finish initialising before the snapshot.
    await new Promise((r) => setTimeout(r, 300));
    const startupErrors = errors.slice();

    async function bg(message) {
        return control.evaluate((m) => chrome.runtime.sendMessage(m), message);
    }

    async function extensionEval(fn, ...args) {
        return control.evaluate(fn, ...args);
    }

    /** Return the extension to a known state between tests. */
    async function reset() {
        await bg({ type: 'toggleExtension', active: true });
        await bg({ type: 'setCaptureArmed', armed: false });
        await bg({ type: 'clearRules' });
        await bg({ type: 'clearInterceptionLog' });
        await bg({ type: 'clearCaptures' });
        requests.length = 0;
        errors.length = 0;
    }

    async function saveRule(rule) {
        const response = await bg({ type: 'saveRule', rule });
        if (!response || !response.success) {
            throw new Error('saveRule failed: ' + JSON.stringify(response));
        }
        return response;
    }

    /**
     * Wait until `page`'s relay (top frame) has applied state that holds
     * every rule in `ruleIds` — or, with `absent: true`, none of them. A
     * rule change reaches tabs after the background has answered the change
     * (PER-31 sends to tabs without waiting), so a test that requests right
     * after a save waits here first rather than racing the broadcast.
     */
    async function waitForRulesInPage(page, ruleIds, { absent = false, timeout = 5000 } = {}) {
        const ids = Array.isArray(ruleIds) ? ruleIds : [ruleIds];
        const cdp = await page.createCDPSession();
        try {
            // The extension has more than one isolated world in a frame: the
            // content scripts', and the USER_SCRIPT world code responses run
            // in (same origin, a different context). Only the content script's
            // sets `__spliceTapAppliedState`, so ask every one and accept the
            // first that has it. Contexts come and go (a user-script world
            // appears when a code response first runs), so track them live.
            const contexts = new Map();
            cdp.on('Runtime.executionContextCreated', (e) => contexts.set(e.context.id, e.context));
            cdp.on('Runtime.executionContextDestroyed', (e) => contexts.delete(e.executionContextId));
            cdp.on('Runtime.executionContextsCleared', () => contexts.clear());
            await cdp.send('Runtime.enable');
            const { frameTree } = await cdp.send('Page.getFrameTree');
            const expression = `(() => {
                if (!('__spliceTapAppliedState' in window)) return null;
                const s = window.__spliceTapAppliedState;
                const have = new Set(((s && s.rules) || []).map((r) => r && r.id));
                const want = ${JSON.stringify(ids)};
                return ${absent ? 'want.every((id) => !have.has(id))' : 'want.every((id) => have.has(id))'};
            })()`;
            await waitFor(async () => {
                const candidates = [...contexts.values()].filter((c) => c.auxData && c.auxData.type === 'isolated'
                    && c.auxData.frameId === frameTree.frame.id && String(c.origin).includes(extensionId));
                for (const ctx of candidates) {
                    const { result } = await cdp.send('Runtime.evaluate', { contextId: ctx.id, expression, returnByValue: true })
                        .catch(() => ({ result: {} }));
                    if (result.value === true) return true;
                }
                return false;
            }, { timeout, label: `rules ${ids.join(', ')} ${absent ? 'gone from' : 'in'} the page` });
        } finally {
            await cdp.detach().catch(() => {});
        }
    }

    /** Open a page on the test origin, with the content scripts loaded. */
    async function openPage(pathname = '/page') {
        const page = await browser.newPage();
        watchPage(page, 'page', record);
        await page.goto(baseUrl + pathname, { waitUntil: 'load' });
        return page;
    }

    /**
     * Feature 21: the rule form in the side panel of this page's tab. The
     * panel is opened as a page of its own (?tab=), as a browser without a side
     * panel shows it: Puppeteer cannot reach into Chrome's own. The editor
     * driver finds it through `page.panel`. `page.panelBefore` runs in it ahead of
     * its scripts. payload: { rule?, prefillUrl?, referenceBody?, fromCapture? }.
     */
    async function openInPanel(page, payload = {}) {
        const pageUrl = page.url();
        const tabId = await control.evaluate(async (url) => { const t = (await chrome.tabs.query({})).find((x) => x.url === url); return t && t.id; }, pageUrl);
        if (!tabId) throw new Error('no tab shows ' + pageUrl);
        if (page.panel && !page.panel.isClosed()) await page.panel.close();
        const panel = await browser.newPage();
        watchPage(panel, 'panel', record);
        const viewport = page.viewport();
        if (viewport) await panel.setViewport(viewport);
        if (page.panelBefore) await panel.evaluateOnNewDocument(page.panelBefore);
        await panel.goto(extUrl(`panel/panel.html?tab=${tabId}`), { waitUntil: 'load' });
        await panel.waitForFunction(() => window.SpliceTapPanel && window.SpliceTapPanel.world.work, { timeout: 10000 });
        await panel.evaluate((p) => window.SpliceTapPanel.openEditor(p), { rule: payload.rule || undefined, prefillUrl: payload.prefillUrl, referenceBody: payload.referenceBody, enableOnSave: payload.fromCapture === true });
        page.panel = panel;
        page.once('close', () => { if (!panel.isClosed()) panel.close().catch(() => {}); });
        return panel;
    }

    const workerRunning = () => browser.targets()
        .some((t) => t.type() === 'service_worker' && t.url().includes(extensionId));

    /** Wait for Chrome's own idle termination (~30s). Needs attachWorker:false. */
    async function waitForWorkerIdleExit(timeout = 60000) {
        if (attachWorker) throw new Error('waitForWorkerIdleExit needs launch({ attachWorker: false })');
        const deadline = Date.now() + timeout;
        while (workerRunning() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
        return !workerRunning();
    }

    async function close() {
        await browser.close();
        await new Promise((resolve) => server.close(resolve));
    }

    return {
        chromeMajor: chromeMajor(),
        browser, worker, control, extensionId, extUrl, baseUrl, requests, errors, allErrors, startupErrors, initialPages, record,
        waitForRulesInPage,
        bg, extensionEval, reset, saveRule, openPage, openInPanel, close,
        workerRunning, waitForWorkerIdleExit
    };
}

function watchPage(page, where, record) {
    page.on('console', (msg) => {
        if (msg.type() !== 'error') return;
        // On a web page under test, Chrome logs the test server's own 4xx/5xx
        // responses as "Failed to load resource" — the server answering as
        // asked, not the extension failing. On an extension page the same
        // message would mean a missing file, so it is only skipped here.
        if (where === 'page' && /^Failed to load resource/.test(msg.text())) return;
        record({ where, text: msg.text() });
    });
    page.on('pageerror', (error) => record({ where, text: 'pageerror: ' + error.message }));
}

/** fetch() from inside a page, reporting what page code would observe. */
function pageFetch(page, url, init) {
    return page.evaluate(async (u, i) => {
        const start = performance.now();
        try {
            const response = await fetch(u, i || {});
            const text = await response.text();
            let body = text;
            try { body = JSON.parse(text); } catch (e) { /* not JSON */ }
            return {
                ok: true,
                status: response.status,
                statusText: response.statusText,
                marker: response.headers.get('x-splicetap'),
                originHeader: response.headers.get('x-origin-server'),
                contentType: response.headers.get('content-type'),
                url: response.url,
                body,
                ms: performance.now() - start
            };
        } catch (error) {
            return { ok: false, error: String(error && error.message || error), name: error && error.name, ms: performance.now() - start };
        }
    }, url, init || null);
}

/** XMLHttpRequest from inside a page. */
function pageXHR(page, url, options = {}) {
    return page.evaluate((u, o) => new Promise((resolve) => {
        const start = performance.now();
        const xhr = new XMLHttpRequest();
        const states = [];
        let loads = 0;
        if (o.responseType) xhr.responseType = o.responseType;
        xhr.onreadystatechange = () => states.push(xhr.readyState);
        xhr.onload = () => { loads++; };
        const finish = (outcome) => {
            let body = o.responseType === 'json' ? xhr.response : xhr.responseText;
            if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { /* text */ } }
            resolve({
                outcome,
                status: xhr.status,
                statusText: xhr.statusText,
                marker: xhr.getResponseHeader('x-splicetap'),
                body,
                states,
                loads,
                ms: performance.now() - start
            });
        };
        xhr.addEventListener('loadend', () => setTimeout(() => finish(xhr.status ? 'load' : 'error'), 0));
        xhr.open(o.method || 'GET', u);
        for (const [k, v] of Object.entries(o.headers || {})) xhr.setRequestHeader(k, v);
        xhr.send(o.body || null);
    }), url, options);
}

const AXE_SOURCE = require('fs').readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

/**
 * Run an axe-core WCAG 2.1/2.2 A+AA audit on a page (optionally scoped to a
 * selector) and return the violations in a compact, assertion-friendly form.
 */
async function auditA11y(page, { include, disableRules = [] } = {}) {
    await page.evaluate(AXE_SOURCE);
    // Colours on their way from one to another are nobody's contrast.
    await page.evaluate(() => Promise.race([
        new Promise((done) => requestAnimationFrame(() => Promise.all(document.getAnimations().filter((a) => a.effect && a.effect.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))).then(done))),
        new Promise((done) => setTimeout(done, 1500))
    ]));
    return page.evaluate(async (inc, disabled) => {
        const rules = {};
        for (const id of disabled) rules[id] = { enabled: false };
        const result = await window.axe.run(inc ? { include: [[inc]] } : document, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
            rules
        });
        return result.violations.map((v) => ({
            id: v.id,
            impact: v.impact,
            help: v.help,
            targets: v.nodes.slice(0, 5).map((n) => n.target.join(' ')),
            summary: v.nodes[0] && v.nodes[0].failureSummary
        }));
    }, include || null, disableRules);
}

/** Poll until fn() returns truthy, or fail with the last observed value. */
async function waitFor(fn, { timeout = 5000, interval = 100, label = 'condition' } = {}) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
        last = await fn();
        if (last) return last;
        await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(last)}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { launch, allowUserScripts, chromeMajor, pageFetch, pageXHR, waitFor, sleep, auditA11y, EXTENSION_PATH };
