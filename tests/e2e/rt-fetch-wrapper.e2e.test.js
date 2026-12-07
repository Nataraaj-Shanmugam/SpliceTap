/* global location, EventSource, ReadableStream */
/**
 * Sixth pass, fix lane FX-1, in a real browser: the page-world wrappers —
 * fetch, XMLHttpRequest and EventSource — as a page sees them.
 *
 *   RA-1  fetch/XHR from a removed frame never settled;
 *   RA-5  window.EventSource (and an XHR's own accessors) printed source;
 *   RA-6  another frame's Function.prototype.toString printed a wrapper's
 *         source;
 *   RC-1  fetch() threw synchronously, and bad arguments got internal errors;
 *   RC-2  RequestInit members outside a fixed list never reached Chrome;
 *   RA-2  every fetch waited for its body to be read (a stream: forever).
 *
 * Its own server, for pages with inline <head> scripts (they run before the
 * relay's first state arrives).
 */

const http = require('http');
const { launch, waitFor, sleep } = require('./harness');

const HTML = (head, body = '') => '<!doctype html><html><head><meta charset="utf-8"><title>rt</title>' + head +
    '</head><body>' + body + '</body></html>';

// RA-1: the "clean realm" pattern — a head script takes fetch and
// XMLHttpRequest from a throw-away iframe, removes it, and uses them.
const DETACHED_HEAD = '<script>' +
    'window.R = {};' +
    'var race = function (p) { return Promise.race([p, new Promise(function (r) { setTimeout(function () { r("never settled"); }, 4000); })]); };' +
    'var f = document.createElement("iframe"); f.style.display = "none"; document.head.appendChild(f);' +
    // Held in the frame (it has no state yet), then the frame is removed.
    'var held = f.contentWindow.fetch.call(window, "/api/rt-held-then-removed");' +
    'window.cleanFetch = f.contentWindow.fetch.bind(window);' +
    'window.CleanXHR = f.contentWindow.XMLHttpRequest;' +
    'f.remove();' +
    'race(held.then(function (r) { return "status " + r.status; }, function (e) { return "rejected " + e.message; })).then(function (v) { R.held = v; });' +
    'race(cleanFetch("/api/rt-detached-early").then(function (r) { return "status " + r.status; }, function (e) { return "rejected " + e.message; })).then(function (v) { R.early = v; });' +
    '</script>';

// RA-3: an XHR and an EventSource made before the relay's first state
// arrives (no rule applies to either).
const EARLY_HEAD = '<script>' +
    'window.E = { starts: 0 };' +
    'var x = new XMLHttpRequest(); x.open("GET", "/api/rt-early-xhr");' +
    'x.addEventListener("loadstart", function () { E.starts++; });' +
    'x.onloadend = function () { E.xhr = { status: x.status, starts: E.starts }; };' +
    'x.send();' +
    'E.startsWhenSendReturned = E.starts;' +
    'window.earlyES = new EventSource("/sse/rt-early");' +
    'earlyES.addEventListener("update", function (e) { E.update = e.data; });' +
    'earlyES.onmessage = function (e) { E.message = e.data; };' +
    '</script>';

function startServer() {
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            requests.push({ method: req.method, path: url.pathname, body, at: Date.now() });
            if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
            if (url.pathname === '/page') {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(HTML('', '<p>rt</p>'));
                return;
            }
            if (url.pathname === '/detached') {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(HTML(DETACHED_HEAD, '<p>detached</p>'));
                return;
            }
            if (url.pathname === '/early') {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(HTML(EARLY_HEAD, '<p>early</p>'));
                return;
            }
            if (url.pathname.startsWith('/sse/')) {
                const name = url.pathname.slice(5);
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
                res.write(`retry: 60000\nid: real-1\ndata: real-${name}\n\n`);
                res.end(`event: update\ndata: second-${name}\n\n`);
                return;
            }
            if (url.pathname === '/xml') {
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                res.end('<root><a>1</a></root>');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ real: true, path: url.pathname, method: req.method, body }));
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, requests, base: `http://127.0.0.1:${server.address().port}` }));
    });
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const mock = (id, url, match = {}, response = {}) => ({
    id, name: id, enabled: true, type: 'mock', match: { url, method: '*', ...match },
    response: { statusCode: 200, headers: JSON_HEADERS, body: { mocked: id }, delay: 0, mode: 'static', ...response }
});
const control = mock('control', '*/api/control*');

describe('rt-fetch-wrapper: fetch, XHR and EventSource as the page sees them', () => {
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

    /** Open a page of this file's server once the control rule is live there. */
    async function open(pathname = '/page') {
        page = await h.browser.newPage();
        await page.goto(srv.base + pathname, { waitUntil: 'load' });
        await waitFor(async () => (await page.evaluate(() => fetch('/api/control').then((r) => r.headers.get('x-splicetap'))
            .catch(() => null))) === 'true', { label: 'rules on page' });
        return page;
    }

    describe('RA-1: a removed frame\'s fetch and XMLHttpRequest', () => {
        test('settle as they do without SpliceTap: fetch resolves, XHR throws that the document is detached', async () => {
            await setRules([]);
            page = await h.browser.newPage();
            await page.goto(srv.base + '/detached', { waitUntil: 'load' });
            const early = await waitFor(() => page.evaluate(() => (window.R.held && window.R.early ? window.R : null)),
                { timeout: 6000, label: 'early calls settled' });
            expect(early).toEqual({ held: 'status 200', early: 'status 200' });

            const late = await page.evaluate(async () => {
                const race = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('never settled'), 4000))]);
                const fetched = await race(window.cleanFetch('/api/rt-detached-late').then((r) => 'status ' + r.status, (e) => 'rejected ' + e.message));
                let xhr;
                try {
                    xhr = await race(new Promise((resolve) => {
                        const x = new window.CleanXHR();
                        x.open('GET', '/api/rt-detached-xhr');
                        x.onloadend = () => resolve('loadend ' + x.status);
                        x.send();
                    }));
                } catch (e) {
                    xhr = 'threw ' + e.name + ': ' + e.message;
                }
                return { fetched, xhr };
            });
            expect(late.fetched).toBe('status 200');
            expect(late.xhr).toMatch(/^threw NetworkError: .*Document is already detached/);
        });
    });

    describe('RA-5 / RA-6: every wrapper reads native, from any frame', () => {
        test('window.EventSource, fetch and XMLHttpRequest', async () => {
            await setRules([]);
            await open();
            const shown = await page.evaluate(() => [String(EventSource), String(fetch), String(XMLHttpRequest),
                Function.prototype.toString.call(EventSource)]);
            expect(shown).toEqual(['function EventSource() { [native code] }', 'function fetch() { [native code] }',
                'function XMLHttpRequest() { [native code] }', 'function EventSource() { [native code] }']);
        });

        test('a same-origin frame\'s toString asked about the top frame\'s wrappers, and the other way round', async () => {
            await setRules([]);
            await open();
            const shown = await page.evaluate(async () => {
                const f = document.createElement('iframe');
                f.src = '/page';
                document.body.appendChild(f);
                await new Promise((r) => f.addEventListener('load', r, { once: true }));
                const W = f.contentWindow;
                const theirs = W.Function.prototype.toString;
                const out = {};
                out.topFetch = theirs.call(fetch);
                out.topXHR = theirs.call(XMLHttpRequest);
                out.topEventSource = theirs.call(EventSource);
                out.topToString = theirs.call(Function.prototype.toString);
                out.frameFetch = Function.prototype.toString.call(W.fetch);
                out.frameXHR = Function.prototype.toString.call(W.XMLHttpRequest);
                // A page function keeps its source either way.
                out.pageFunction = theirs.call(function pageOwn() { return 1; });
                return out;
            });
            expect(shown).toEqual({
                topFetch: 'function fetch() { [native code] }',
                topXHR: 'function XMLHttpRequest() { [native code] }',
                topEventSource: 'function EventSource() { [native code] }',
                topToString: 'function toString() { [native code] }',
                frameFetch: 'function fetch() { [native code] }',
                frameXHR: 'function XMLHttpRequest() { [native code] }',
                pageFunction: expect.stringMatching(/^function pageOwn\(\) \{\s*return 1;\s*\}$/)
            });
        });

        test('the accessors a held XHR (timeout) and a mocked XML response (responseXML) get', async () => {
            await setRules([
                { id: 'slow', name: 'slow', enabled: true, type: 'delay', match: { url: '*/api/rt-slow*', method: '*' }, delayMs: 50 },
                mock('xml', '*/api/rt-xml*', {}, { headers: { 'Content-Type': 'application/xml' }, body: '<root><a>1</a></root>' })
            ]);
            await open();
            const shown = await page.evaluate(async () => {
                const toString = (fn) => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : String(fn));
                const send = (url, timeout) => new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    x.open('GET', url);
                    if (timeout) x.timeout = timeout;
                    x.onloadend = () => resolve(x);
                    x.send();
                });
                const slow = await send(location.origin + '/api/rt-slow', 5000);
                const xml = await send(location.origin + '/api/rt-xml');
                const timeout = Object.getOwnPropertyDescriptor(slow, 'timeout') || {};
                const responseXML = Object.getOwnPropertyDescriptor(xml, 'responseXML') || {};
                return [toString(timeout.get), toString(timeout.set), toString(responseXML.get)];
            });
            // An accessor the wrapper did not need is not there at all (native).
            for (const text of shown) {
                if (text !== 'undefined') expect(text).toMatch(/^function [\w ]*\(\) \{ \[native code\] \}$/);
            }
            expect(shown[0]).toBe('function get timeout() { [native code] }');
        });
    });

    describe('RC-1 / RC-2: the fetch call as Chrome reads it', () => {
        // A rule that never matches, with a GraphQL condition on every URL:
        // the interceptor then reads every request body it may.
        const graphqlEverywhere = mock('gql', '*', { graphql: { operationName: 'NeverSent' } });

        test('never a synchronous throw; arguments Chrome refuses get Chrome\'s own rejection', async () => {
            await setRules([graphqlEverywhere]);
            await open();
            const result = await page.evaluate(async () => {
                const described = (x) => ({ name: x && x.name, message: x && x.message });
                const call = (fn) => {
                    try {
                        return fn().then((r) => ({ resolved: r.status }), (x) => ({ rejected: described(x) }));
                    } catch (x) {
                        return Promise.resolve({ threwSynchronously: described(x) });
                    }
                };
                // What fetch() itself answers: the Request constructor's error, as fetch words it.
                const expected = (fn) => {
                    try {
                        fn();
                        return 'accepted';
                    } catch (x) {
                        return { rejected: { name: x.name, message: x.message.replace("Failed to construct 'Request'", "Failed to execute 'fetch' on 'Window'") } };
                    }
                };
                const used = new Request('/api/rt-used', { method: 'POST', body: 'x' });
                await used.text();
                const url = location.origin + '/api/rt-args';
                const out = { got: {}, want: {} };
                out.got.getter = await call(() => fetch(url, { get method() { throw new RangeError('getter boom'); } }));
                out.want.getter = { rejected: { name: 'RangeError', message: 'getter boom' } };
                out.got.notAnObject = await call(() => fetch(url, 42));
                out.want.notAnObject = expected(() => new Request(url, 42));
                out.got.usedRequest = await call(() => fetch(used));
                out.want.usedRequest = expected(() => new Request(used));
                out.got.badEnum = await call(() => fetch(url, { mode: 'bogus' }));
                out.want.badEnum = expected(() => new Request(url, { mode: 'bogus' }));
                out.got.targetAddressSpace = await call(() => fetch(url, { targetAddressSpace: 'bogus-value' }));
                out.want.targetAddressSpace = expected(() => new Request(url, { targetAddressSpace: 'bogus-value' }));
                if (out.want.targetAddressSpace === 'accepted') out.want.targetAddressSpace = { resolved: 200 };
                return out;
            });
            expect(result.got).toEqual(result.want);
        });

        test('the init is asked for exactly the members Chrome\'s Request constructor reads, each once', async () => {
            await setRules([graphqlEverywhere]);
            await open();
            const read = await page.evaluate(async () => {
                const spy = () => {
                    const keys = [];
                    return { keys, init: new Proxy({}, { get(t, k) { if (typeof k === 'string') keys.push(k); return undefined; } }) };
                };
                const native = spy();
                new Request(location.href, native.init);
                const ours = spy();
                await fetch(location.origin + '/api/rt-members', ours.init).then((r) => r.text());
                return { native: native.keys, ours: ours.keys };
            });
            expect(read.native.length).toBeGreaterThan(5);
            expect(read.ours).toEqual(read.native);
        });
    });

    describe('RA-2: request bodies', () => {
        // Chrome sends a streaming upload only over HTTP/2; here (HTTP/1.1)
        // it rejects at once — what matters is that it is not held until
        // the page closes the stream.
        const streamingCalls = () => page.evaluate(async () => {
            const race = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('never settled'), 3000))]);
            const settle = (p) => race(p.then((r) => 'resolved ' + r.status, (e) => 'rejected ' + e.name));
            const open = () => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"a":1}')); } });
            const viaRequest = settle(fetch(new Request('/api/rt-stream', { method: 'POST', body: open(), duplex: 'half' })));
            const viaInit = settle(fetch('/api/rt-stream', { method: 'POST', body: open(), duplex: 'half' }));
            return { viaRequest: await viaRequest, viaInit: await viaInit };
        });

        test('a body condition elsewhere: a streaming upload is not held for its stream', async () => {
            await setRules([mock('payload', '*/api/rt-other*', { payload: { path: 'a', operator: 'equals', value: '1' } })]);
            await open();
            const result = await streamingCalls();
            expect(result.viaRequest).not.toBe('never settled');
            expect(result.viaInit).not.toBe('never settled');
        });

        test('a body condition on that endpoint: the stream is not waited on either', async () => {
            await setRules([mock('payload', '*/api/rt-stream*', { payload: { path: 'a', operator: 'equals', value: '1' } })]);
            await open();
            const result = await streamingCalls();
            expect(result.viaRequest).not.toBe('never settled');
            expect(result.viaInit).not.toBe('never settled');
        });

        test('fetch(request) takes the request\'s body, as natively, and a readable body still matches', async () => {
            await setRules([mock('payload', '*/api/rt-body*', { payload: { path: 'a', operator: 'equals', value: '1' } })]);
            await open();
            const result = await page.evaluate(async () => {
                const plain = new Request('/api/rt-plain', { method: 'POST', body: '{"a":1}' });
                const pending = fetch(plain);
                const bodyUsedAtReturn = plain.bodyUsed;
                const plainBody = await (await pending).json();
                const matching = await (await fetch(new Request('/api/rt-body', { method: 'POST', body: '{"a":1}' }))).json();
                return { bodyUsedAtReturn, plainBody, matching };
            });
            expect(result.bodyUsedAtReturn).toBe(true);
            expect(result.plainBody).toMatchObject({ real: true, body: '{"a":1}' });
            expect(result.matching).toEqual({ mocked: 'payload' });
        });
    });

    describe('RA-3: an XHR and an EventSource made before the first state', () => {
        async function openEarly() {
            await setRules([]);
            page = await h.browser.newPage();
            // A warm service worker can answer the relay before the parser
            // reaches the inline script: keep it busy so the calls are held.
            const busy = h.worker.evaluate(() => { const end = Date.now() + 200; while (Date.now() < end) { /* busy */ } });
            await page.goto(srv.base + '/early', { waitUntil: 'load' });
            await busy;
            return waitFor(() => page.evaluate(() => (window.E.xhr && window.E.update && window.E.message ? window.E : null)),
                { timeout: 6000, label: 'early results' });
        }

        test('XHR: loadstart fires from inside send(), once', async () => {
            const early = await openEarly();
            expect(early.startsWhenSendReturned).toBe(1);
            expect(early.xhr).toEqual({ status: 200, starts: 1 });
        });

        test('EventSource: the object behaves as a native one — prototype members, no own properties', async () => {
            const early = await openEarly();
            expect(early.message).toBe('real-rt-early');
            expect(early.update).toBe('second-rt-early');
            const shape = await page.evaluate(() => {
                const es = window.earlyES;
                const proto = EventSource.prototype;
                const out = { own: Object.getOwnPropertyNames(es) };
                out.url = Object.getOwnPropertyDescriptor(proto, 'url').get.call(es);
                out.withCredentials = Object.getOwnPropertyDescriptor(proto, 'withCredentials').get.call(es);
                out.handler = Object.getOwnPropertyDescriptor(proto, 'onmessage').get.call(es) === es.onmessage;
                try {
                    proto.close.call(es);
                    out.closed = Object.getOwnPropertyDescriptor(proto, 'readyState').get.call(es);
                } catch (e) {
                    out.closed = 'threw ' + e.message;
                }
                out.masked = [Object.getOwnPropertyDescriptor(proto, 'readyState').get, proto.close, proto.addEventListener,
                    Object.getOwnPropertyDescriptor(proto, 'onmessage').set].map((fn) => Function.prototype.toString.call(fn));
                // A native one built now is untouched by the stand-in's members.
                const native = new EventSource('/sse/rt-native');
                out.native = { readyState: native.readyState, url: native.url };
                native.close();
                out.nativeClosed = native.readyState;
                return out;
            });
            expect(shape).toEqual({
                own: [],
                url: srv.base + '/sse/rt-early',
                withCredentials: false,
                handler: true,
                closed: 2,
                masked: ['function get readyState() { [native code] }', 'function close() { [native code] }',
                    'function addEventListener() { [native code] }', 'function set onmessage() { [native code] }'],
                native: { readyState: 0, url: srv.base + '/sse/rt-native' },
                nativeClosed: 2
            });
        });
    });

    test('no page errors', async () => {
        await sleep(100);
        expect(h.errors.filter((e) => e.where === 'page')).toEqual([]);
    });
});
