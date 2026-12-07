/* global location, EventSource */
/**
 * Sixth pass, fix lane FX-1, in a real browser: the page-world wrappers —
 * fetch, XMLHttpRequest and EventSource — as a page sees them.
 *
 *   RA-5  window.EventSource (and an XHR's own accessors) printed source;
 *   RA-6  another frame's Function.prototype.toString printed a wrapper's
 *         source.
 *
 * Its own server, for pages with inline <head> scripts (they run before the
 * relay's first state arrives).
 */

const http = require('http');
const { launch, waitFor, sleep } = require('./harness');

const HTML = (head, body = '') => '<!doctype html><html><head><meta charset="utf-8"><title>rt</title>' + head +
    '</head><body>' + body + '</body></html>';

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

    test('no page errors', async () => {
        await sleep(100);
        expect(h.errors.filter((e) => e.where === 'page')).toEqual([]);
    });
});
