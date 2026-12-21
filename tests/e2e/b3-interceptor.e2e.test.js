/* global EventSource, location */
/**
 * Batch 3, group G1 "interceptor", in a real browser: EVENTSOURCE
 * (EventSource interception), EARLY (requests made before the first state)
 * and PER-42's XHR half (XHR follows a mocked 3xx).
 *
 * The harness server has no event-stream route, so this file runs its own
 * server for the pages and streams. Its streams are finite (two events, then
 * the response ends), so a local proxy that buffers text/event-stream only
 * delays them; nothing here waits on a stream staying open.
 */

const http = require('http');
const { launch, pageFetch, pageXHR, waitFor, sleep } = require('./harness');

const JSON_HEADERS = { 'Content-Type': 'application/json' };

const mock = (id, url, match = {}, response = {}) => ({
    id, name: id, enabled: true, type: 'mock', match: { url, method: '*', ...match },
    response: { statusCode: 200, headers: JSON_HEADERS, body: { mocked: id }, delay: 0, mode: 'static', ...response }
});
const typed = (id, type, url, extra = {}) => ({ id, name: id, enabled: true, type, match: { url, method: '*' }, ...extra });
const control = mock('control', '*/api/control*');

const HTML = (head, body = '') => '<!doctype html><html><head><meta charset="utf-8"><title>b3</title>' + head +
    '</head><body>' + body + '</body></html>';

function startServer() {
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        requests.push({ method: req.method, path: url.pathname, at: Date.now(), headers: req.headers });
        const port = req.socket.localPort;

        if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
        if (url.pathname === '/page') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(HTML('', '<p>b3</p>'));
            return;
        }
        if (url.pathname === '/early') {
            // EARLY: an inline <head> script that calls the API while the
            // document is still parsing — before the relay's state arrives.
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(HTML('<script>' +
                'window.__early = {};' +
                'window.__earlyStart = performance.now();' +
                'fetch("/api/early-fetch").then(r => r.json()).then(b => { window.__early.fetch = b; }, e => { window.__early.fetch = String(e); });' +
                'var x = new XMLHttpRequest(); x.open("GET", "/api/early-xhr");' +
                'x.onloadend = function () { try { window.__early.xhr = JSON.parse(x.responseText); } catch (e) { window.__early.xhr = x.responseText; } };' +
                'x.send();' +
                'var es = new EventSource("/sse/early"); es.onmessage = function (e) { window.__early.es = e.data; es.close(); };' +
                '</script>'));
            return;
        }
        if (url.pathname === '/data-frame') {
            // PER-20: a data: frame has an opaque origin, so its relay cannot
            // inherit its creator's state and waits for the background's.
            const api = `http://127.0.0.1:${port}/api/data-frame`;
            const frame = '<script>fetch(' + JSON.stringify(api) + ').then(r => r.json())' +
                '.then(b => parent.postMessage({ dataFrame: b }, "*"), e => parent.postMessage({ dataFrame: String(e) }, "*"));</script>';
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(HTML('<script>window.addEventListener("message", e => { if (e.data && e.data.dataFrame) window.__dataFrame = e.data.dataFrame; });</script>',
                '<iframe src="data:text/html,' + encodeURIComponent(frame) + '"></iframe>'));
            return;
        }
        if (url.pathname.startsWith('/sse/')) {
            const name = url.pathname.slice(5);
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' });
            res.write(`retry: 60000\nid: real-1\ndata: real-${name}\n\n`);
            res.end(`event: update\ndata: second-${name}\n\n`);
            return;
        }
        if (url.pathname.startsWith('/api/')) {
            let body = '';
            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => {
                res.writeHead(200, { ...JSON_HEADERS, 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({
                    real: true, path: url.pathname, method: req.method, body, contentType: req.headers['content-type'] || null
                }));
            });
            return;
        }
        res.writeHead(404, JSON_HEADERS);
        res.end('{"real":true,"error":"not found"}');
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
        resolve({ server, requests, base: `http://127.0.0.1:${server.address().port}` });
    }));
}

/**
 * Open an EventSource in the page and collect its events until `messages`
 * non-open events arrived, it is CLOSED, or `timeout` ms pass.
 */
function esRun(page, url, { messages = 2, timeout = 4000, init = null } = {}) {
    return page.evaluate((u, n, t, i) => new Promise((resolve) => {
        const t0 = performance.now();
        const es = i ? new EventSource(u, i) : new EventSource(u);
        const events = [];
        const initial = es.readyState;
        let finished = false;
        const done = () => {
            if (finished) return;
            finished = true;
            const out = {
                events, initial, url: es.url, readyState: es.readyState,
                isEventSource: es instanceof EventSource, ctor: es.constructor === EventSource,
                tag: Object.prototype.toString.call(es)
            };
            es.close();
            resolve(out);
        };
        const onEvent = (e) => {
            events.push({ type: e.type, data: e.data, id: e.lastEventId, rs: es.readyState, ms: Math.round(performance.now() - t0) });
            if (events.filter((x) => x.type === 'message' || x.type === 'update').length >= n) done();
            if (e.type === 'error' && es.readyState === 2) done();
        };
        for (const type of ['open', 'message', 'update', 'error']) es.addEventListener(type, onEvent);
        setTimeout(done, t);
    }), url, messages, timeout, init);
}

describe('b3-interceptor: EventSource, early requests and XHR redirects', () => {
    let h;
    let srv;
    let page;

    beforeAll(async () => {
        h = await launch();
        srv = await startServer();
    });
    afterAll(async () => {
        if (h) await h.close();
        if (srv) await new Promise((r) => srv.server.close(r));
    });
    afterEach(async () => {
        if (page && !page.isClosed()) await page.close();
        page = null;
    });

    async function setRules(rules) {
        await h.reset();
        srv.requests.length = 0;
        const response = await h.bg({ type: 'setRules', rules: [control, ...rules] });
        expect(response && response.success).toBe(true);
    }

    function watch(p) {
        p.on('pageerror', (e) => h.record({ where: 'page', text: 'pageerror: ' + e.message }));
        p.on('console', (msg) => {
            if (msg.type() === 'error' && !/^Failed to load resource/.test(msg.text())) h.record({ where: 'page', text: msg.text() });
        });
    }

    /** Open a page of this file's server once the control rule is live there. */
    async function open(pathname = '/page') {
        page = await h.browser.newPage();
        watch(page);
        await page.goto(srv.base + pathname, { waitUntil: 'load' });
        await waitFor(async () => (await pageFetch(page, '/api/control')).marker === 'true', { label: 'rules on page' });
        return page;
    }

    const pageErrors = () => h.errors.filter((e) => e.where === 'page');
    const hits = (path) => srv.requests.filter((r) => r.path === path);
    const logEntries = async () => {
        await sleep(400);
        const response = await h.bg({ type: 'getInterceptionLog' });
        return (response && (response.log || response.entries)) || [];
    };

    // --- EVENTSOURCE ---------------------------------------------------------

    describe('EVENTSOURCE', () => {
        test('no rule: the real stream, on the native object', async () => {
            await setRules([mock('other', '*/sse/other*')]);
            await open();
            const r = await esRun(page, '/sse/plain');
            expect(r.events.map((e) => [e.type, e.data])).toEqual([['open', undefined], ['message', 'real-plain'], ['update', 'second-plain']]);
            expect(r.events[1].id).toBe('real-1');
            expect(r).toMatchObject({ isEventSource: true, ctor: true, tag: '[object EventSource]', url: srv.base + '/sse/plain' });
            expect(hits('/sse/plain')).toHaveLength(1);
            expect(pageErrors()).toEqual([]);
        });

        test('the wrapper is native-shaped in the page', async () => {
            await setRules([mock('m', '*/sse/mocked*', {}, { body: 'data: x\n\n' })]);
            await open();
            const shape = await page.evaluate(() => {
                let threw = null;
                try { EventSource('/sse/x'); } catch (e) { threw = e.constructor.name; }
                class Feed extends EventSource { label() { return 'feed:' + this.url; } }
                const real = new Feed('/sse/sub-real');
                const mocked = new Feed('/sse/mocked');
                const out = {
                    name: EventSource.name,
                    length: EventSource.length,
                    threw,
                    statics: [EventSource.CONNECTING, EventSource.OPEN, EventSource.CLOSED],
                    protoCtor: EventSource.prototype.constructor === EventSource,
                    realSub: real instanceof Feed && real.label() === 'feed:' + location.origin + '/sse/sub-real',
                    mockedSub: mocked instanceof Feed && mocked instanceof EventSource && mocked.label() === 'feed:' + location.origin + '/sse/mocked',
                    mockedTag: Object.prototype.toString.call(mocked),
                    mockedKeys: Object.keys(mocked)
                };
                real.close();
                mocked.close();
                return out;
            });
            expect(shape).toEqual({
                name: 'EventSource', length: 1, threw: 'TypeError', statics: [0, 1, 2], protoCtor: true,
                realSub: true, mockedSub: true, mockedTag: '[object EventSource]', mockedKeys: []
            });
        });

        test('block: error, CLOSED, and nothing reaches the server', async () => {
            await setRules([typed('b', 'block', '*/sse/blocked*')]);
            await open();
            const r = await esRun(page, '/sse/blocked');
            expect(r.events.map((e) => [e.type, e.rs])).toEqual([['error', 2]]);
            expect(r.readyState).toBe(2);
            expect(hits('/sse/blocked')).toHaveLength(0);
            const log = await logEntries();
            expect(log.find((e) => e.ruleId === 'b')).toMatchObject({ ruleType: 'block', note: 'EventSource' });
        });

        test('redirect: the native EventSource connects to the new URL', async () => {
            await setRules([typed('r', 'redirect', '*/sse/old*', { redirect: { destination: srv.base + '/sse/new' } })]);
            await open();
            const r = await esRun(page, '/sse/old');
            expect(r.events.map((e) => e.data)).toEqual([undefined, 'real-new', 'second-new']);
            expect(r.url).toBe(srv.base + '/sse/new');
            expect(hits('/sse/old')).toHaveLength(0);
            expect(hits('/sse/new')).toHaveLength(1);
            const log = await logEntries();
            expect(log.find((e) => e.ruleId === 'r')).toMatchObject({ ruleType: 'redirect', note: 'EventSource', redirectedTo: srv.base + '/sse/new' });
        });

        test('delay: CONNECTING until delayMs, then the real stream', async () => {
            await setRules([typed('d', 'delay', '*/sse/slow*', { delayMs: 700 })]);
            await open();
            const before = Date.now();
            const midway = page.evaluate(() => new Promise((resolve) => {
                const es = new EventSource('/sse/slow-probe');
                setTimeout(() => { resolve(es.readyState); es.close(); }, 300);
            }));
            const [stateAt300, r] = await Promise.all([midway, esRun(page, '/sse/slow')]);
            expect(stateAt300).toBe(0);
            expect(r.initial).toBe(0);
            expect(r.events.map((e) => e.data)).toEqual([undefined, 'real-slow', 'second-slow']);
            expect(r.events[0].ms).toBeGreaterThanOrEqual(650);
            expect(hits('/sse/slow')[0].at - before).toBeGreaterThanOrEqual(650);
            expect(hits('/sse/slow-probe')).toHaveLength(0); // closed during its delay
        });

        test('mock from SSE text: open, then each event, then OPEN with no reconnect', async () => {
            const body = 'data: one\n\nevent: update\nid: 9\ndata: two-a\ndata: two-b\n\n';
            await setRules([mock('sse', '*/sse/mocked*', {}, { body, headers: { 'Content-Type': 'text/event-stream' } })]);
            await open();
            const r = await esRun(page, '/sse/mocked', { messages: 3, timeout: 1200 });
            expect(r.events.map((e) => [e.type, e.data, e.id, e.rs])).toEqual([
                ['open', undefined, undefined, 1],
                ['message', 'one', '', 1],
                ['update', 'two-a\ntwo-b', '9', 1]
            ]);
            expect(r.readyState).toBe(1); // still open when the run timed out
            expect(hits('/sse/mocked')).toHaveLength(0);
            const log = await logEntries();
            expect(log.find((e) => e.ruleId === 'sse')).toMatchObject({ ruleType: 'mock', status: 200, note: 'EventSource' });
        });

        test('mock from a JSON body: one message carrying the JSON', async () => {
            await setRules([mock('json', '*/sse/mocked*', {}, { body: { price: 42, live: true } })]);
            await open();
            const r = await esRun(page, '/sse/mocked', { messages: 1 });
            // (Key order is storage's.)
            expect(r.events.map((e) => e.type)).toEqual(['open', 'message']);
            expect(JSON.parse(r.events[1].data)).toEqual({ price: 42, live: true });
        });

        test('mock response.delay holds open; callFilter and pageDomains apply', async () => {
            await setRules([
                mock('elsewhere', '*/sse/mocked*', { pageDomains: ['example.test'] }, { body: 'data: wrong\n\n' }),
                mock('once', '*/sse/mocked*', { callFilter: { mode: 'first', n: 1 } }, { body: 'data: first-only\n\n', delay: 400 })
            ]);
            await open();
            const first = await esRun(page, '/sse/mocked', { messages: 1 });
            const second = await esRun(page, '/sse/mocked', { messages: 1 });
            expect(first.events.map((e) => e.data)).toEqual([undefined, 'first-only']);
            expect(first.events[0].ms).toBeGreaterThanOrEqual(380);
            expect(second.events.map((e) => e.data)).toEqual([undefined, 'real-mocked']);
            expect(hits('/sse/mocked')).toHaveLength(1);
            expect(pageErrors()).toEqual([]);
        });
    });

    // --- EARLY -----------------------------------------------------------------

    describe('EARLY', () => {
        test('an inline <head> script\'s fetch, XHR and EventSource at load get the mocks', async () => {
            await setRules([
                mock('ef', '*/api/early-fetch*'),
                mock('ex', '*/api/early-xhr*'),
                mock('es', '*/sse/early*', {}, { body: 'data: mocked-early\n\n' })
            ]);
            page = await h.browser.newPage();
            watch(page);
            // A warm service worker can answer the relay's getRules before
            // the parser reaches the inline script. Keep it busy for 200 ms
            // so the state is certain to arrive after the script's calls —
            // and still inside the 300 ms hold.
            const busy = h.worker.evaluate(() => { const end = Date.now() + 200; while (Date.now() < end) { /* busy */ } });
            await page.goto(srv.base + '/early', { waitUntil: 'load' });
            await busy;
            const early = await waitFor(() => page.evaluate(() => {
                const e = window.__early;
                return e && e.fetch && e.xhr && e.es ? e : null;
            }), { label: 'early results' });
            expect(early).toEqual({ fetch: { mocked: 'ef' }, xhr: { mocked: 'ex' }, es: 'mocked-early' });
            expect(hits('/api/early-fetch')).toHaveLength(0);
            expect(hits('/api/early-xhr')).toHaveLength(0);
            expect(hits('/sse/early')).toHaveLength(0);

            // The hold lasted only until the state came: well under 300 ms.
            const log = await logEntries();
            const held = log.filter((e) => ['ef', 'ex', 'es'].includes(e.ruleId));
            expect(held).toHaveLength(3);
            for (const entry of held) {
                expect(entry.elapsedMs).toBeGreaterThan(20);
                expect(entry.elapsedMs).toBeLessThanOrEqual(320);
            }
            expect(pageErrors()).toEqual([]);
        });

        test('PER-20: a data: frame\'s request made while it parses is mocked', async () => {
            await setRules([mock('df', '*/api/data-frame*')]);
            page = await h.browser.newPage();
            watch(page);
            await page.goto(srv.base + '/data-frame', { waitUntil: 'load' });
            const result = await waitFor(() => page.evaluate(() => window.__dataFrame || null), { label: 'data: frame result' });
            expect(result).toEqual({ mocked: 'df' });
            expect(hits('/api/data-frame')).toHaveLength(0);
        });

        test('once the state is applied nothing is held: a request leaves at once', async () => {
            await setRules([mock('m', '*/api/elsewhere*')]);
            await open();
            const timing = await page.evaluate(async () => {
                const out = [];
                for (let i = 0; i < 5; i++) {
                    const url = location.origin + '/api/nohold?' + i;
                    const t = performance.now();
                    await fetch(url).then((r) => r.text());
                    const x = await new Promise((resolve) => {
                        const xhr = new XMLHttpRequest();
                        const tx = performance.now();
                        xhr.open('GET', url + 'x');
                        xhr.onloadend = () => resolve(tx);
                        xhr.send();
                    });
                    const fetchEntry = performance.getEntriesByName(url)[0];
                    const xhrEntry = performance.getEntriesByName(url + 'x')[0];
                    out.push(Math.max(fetchEntry.startTime - t, xhrEntry.startTime - x));
                }
                return out;
            });
            for (const added of timing) expect(added).toBeLessThan(20);
        });
    });

    // --- PER-42 (XHR) -------------------------------------------------------------

    describe('PER-42: XHR follows a mocked 3xx', () => {
        const redirect = (id, url, status, location) =>
            mock(id, url, {}, { statusCode: status, headers: { Location: location }, body: { hop: id } });

        test('every redirect status, to a URL a mock answers: the final response and URL, no visible 3xx', async () => {
            const statuses = [301, 302, 303, 307, 308];
            await setRules([
                ...statuses.map((s) => redirect(`r${s}`, `*/api/r${s}x*`, s, '/api/final-mock')),
                mock('final', '*/api/final-mock*', {}, { headers: { 'Content-Type': 'application/json', 'X-Final': 'yes' } })
            ]);
            await open();
            for (const status of statuses) {
                const r = await page.evaluate((s) => new Promise((resolve) => {
                    const xhr = new XMLHttpRequest();
                    const seen = [];
                    xhr.onreadystatechange = () => seen.push(xhr.status);
                    xhr.onloadend = () => resolve({
                        status: xhr.status, body: JSON.parse(xhr.responseText), url: xhr.responseURL,
                        header: xhr.getResponseHeader('x-final'), seen
                    });
                    xhr.open('GET', `/api/r${s}x`);
                    xhr.send();
                }), status);
                expect(r).toEqual({ status: 200, body: { mocked: 'final' }, url: srv.base + '/api/final-mock', header: 'yes', seen: [0, 200, 200, 200] }); // 0: open()'s OPENED
            }
            expect(hits('/api/final-mock')).toHaveLength(0);
            const log = await logEntries();
            expect(log.find((e) => e.ruleId === 'r307')).toMatchObject({ status: 307, note: 'Mocked 307 redirect followed' });
            expect(pageErrors()).toEqual([]);
        });

        test('method changes on the way to the network: 301/302/303 POST becomes GET without its body; 307/308 keep both', async () => {
            const statuses = [301, 302, 303, 307, 308];
            await setRules(statuses.map((s) => redirect(`p${s}`, `*/api/p${s}x*`, s, `/api/landed-${s}`)));
            await open();
            const results = {};
            for (const status of statuses) {
                results[status] = await page.evaluate((s) => new Promise((resolve) => {
                    const xhr = new XMLHttpRequest();
                    xhr.onloadend = () => resolve({ status: xhr.status, body: JSON.parse(xhr.responseText), url: xhr.responseURL });
                    xhr.open('POST', `/api/p${s}x`);
                    xhr.setRequestHeader('Content-Type', 'text/plain');
                    xhr.send('payload');
                }), status);
            }
            for (const status of [301, 302, 303]) {
                expect(results[status]).toMatchObject({ status: 200, url: `${srv.base}/api/landed-${status}`,
                    body: { real: true, method: 'GET', body: '', contentType: null } });
            }
            for (const status of [307, 308]) {
                expect(results[status]).toMatchObject({ status: 200, url: `${srv.base}/api/landed-${status}`,
                    body: { real: true, method: 'POST', body: 'payload', contentType: 'text/plain' } });
            }
            for (const status of statuses) expect(hits(`/api/p${status}x`)).toHaveLength(0);
        });

        test('a redirect loop fires error; a mocked hop that is a block too', async () => {
            await setRules([
                redirect('a', '*/api/loop-a*', 302, '/api/loop-b'),
                redirect('b', '*/api/loop-b*', 302, '/api/loop-a'),
                redirect('tob', '*/api/to-blocked*', 307, '/api/blocked-hop'),
                typed('blk', 'block', '*/api/blocked-hop*')
            ]);
            await open();
            const loop = await pageXHR(page, '/api/loop-a');
            const blocked = await pageXHR(page, '/api/to-blocked');
            expect(loop).toMatchObject({ outcome: 'error', status: 0, loads: 0 });
            expect(blocked).toMatchObject({ outcome: 'error', status: 0 });
            expect(srv.requests.filter((r) => r.path.startsWith('/api/loop') || r.path === '/api/blocked-hop')).toHaveLength(0);
        });

        test('a synchronous XHR follows a mocked 3xx to the network, without the body after a 303', async () => {
            await setRules([redirect('s303', '*/api/sync303*', 303, '/api/sync-landed')]);
            await open();
            const r = await page.evaluate(() => {
                const xhr = new XMLHttpRequest();
                xhr.open('POST', '/api/sync303', false);
                xhr.setRequestHeader('Content-Type', 'text/plain');
                xhr.setRequestHeader('X-Keep', 'kept');
                xhr.send('payload');
                return { status: xhr.status, body: JSON.parse(xhr.responseText), url: xhr.responseURL };
            });
            expect(r).toMatchObject({ status: 200, url: srv.base + '/api/sync-landed', body: { method: 'GET', body: '', contentType: null } });
            expect(hits('/api/sync-landed')[0].headers['x-keep']).toBe('kept');
        });
    });
});
