/* global AbortSignal */
/**
 * BUG-3, BUG-6, BUG-12 and SWS-6 in a real browser (fifth-pass audit).
 */

const { launch, pageFetch, waitFor, sleep } = require('./harness');

const JSON_HEADERS = { 'Content-Type': 'application/json' };

const mock = (id, url, extra = {}, response = {}) => ({
    id, name: id, enabled: true, type: 'mock', match: { url, method: '*' },
    response: { statusCode: 200, headers: JSON_HEADERS, body: { mocked: id }, delay: 0, mode: 'static', ...response },
    ...extra
});
const control = mock('control', '*/api/control*');

describe('sws-bug-interceptor: real browser', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => { if (page && !page.isClosed()) await page.close(); page = null; });

    async function withRules(...rules) {
        await h.reset();
        const response = await h.bg({ type: 'setRules', rules: [control, ...rules] });
        expect(response && response.success).toBe(true);
        page = await h.openPage();
        await waitFor(async () => (await pageFetch(page, '/api/control')).marker === 'true', { label: 'rules on page' });
        h.requests.length = 0;
        return page;
    }

    test('BUG-3: fetch(Request, init) through a mocked 307 delivers the init body and headers', async () => {
        await withRules(mock('start', '*/api/start*', {}, { statusCode: 307, headers: { Location: '/echo' }, body: '' }));
        const result = await page.evaluate(async () => {
            const res = await fetch(new Request('/api/start', { method: 'POST' }), {
                body: 'payload', headers: { 'X-From-Init': 'yes', 'Content-Type': 'text/plain' }
            });
            return { redirected: res.redirected, body: await res.json() };
        });
        expect(result.redirected).toBe(true);
        expect(result.body.headers['x-from-init']).toBe('yes');
        const echoed = h.requests.filter((r) => r.path === '/echo');
        expect(echoed).toHaveLength(1);
        expect(echoed[0].method).toBe('POST');
        expect(echoed[0].headers['content-length']).toBe('7');
    });

    test('BUG-3: a 303 turns the POST into a GET; the init signal aborts', async () => {
        await withRules(mock('start', '*/api/start*', {}, { statusCode: 303, headers: { Location: '/echo' }, body: '' }));
        await page.evaluate(() => fetch(new Request('/api/start', { method: 'POST' }), { body: 'payload' }).then((r) => r.json()));
        expect(h.requests.filter((r) => r.path === '/echo')[0].method).toBe('GET');

        const aborted = await page.evaluate(async () => {
            const controller = new AbortController();
            setTimeout(() => controller.abort(), 50);
            const started = performance.now();
            try {
                await fetch(new Request('/api/start', { method: 'POST' }), { signal: controller.signal, body: 'x' });
                return { settled: 'resolved' };
            } catch (e) {
                return { settled: e.name, ms: performance.now() - started };
            }
        });
        // The redirect target answers at once, so either the follow completed
        // before the abort or it aborted: it must never hang past the abort.
        expect(['resolved', 'AbortError']).toContain(aborted.settled);
    });

    test('BUG-6: AbortSignal.timeout and abort(reason) keep their reasons', async () => {
        await withRules(mock('slow', '*/api/slow*', {}, { delay: 400 }));
        const r = await page.evaluate(async () => {
            const out = {};
            try { await fetch('/api/slow', { signal: AbortSignal.timeout(50) }); } catch (e) { out.timeout = e.name; }
            const controller = new AbortController();
            setTimeout(() => controller.abort(new Error('custom')), 50);
            try { await fetch('/api/slow', { signal: controller.signal }); } catch (e) { out.reason = e.message; }
            const done = new AbortController();
            done.abort('str');
            try { await fetch('/api/unmatched', { signal: done.signal }); } catch (e) { out.unmatched = e; }
            return out;
        });
        expect(r).toEqual({ timeout: 'TimeoutError', reason: 'custom', unmatched: 'str' });
    });

    test('BUG-12: aborting a held XHR fires loadstart before abort and loadend', async () => {
        await withRules({ id: 'd', name: 'Slow', enabled: true, type: 'delay', match: { url: '*/api/x*', method: '*' }, delayMs: 500 });
        const events = await page.evaluate(async () => {
            const xhr = new XMLHttpRequest();
            const seen = [];
            for (const t of ['readystatechange', 'loadstart', 'abort', 'error', 'loadend']) xhr.addEventListener(t, () => seen.push(`${t}@${xhr.readyState}`));
            xhr.open('GET', '/api/x');
            xhr.send();
            await new Promise((r) => setTimeout(r, 50));
            xhr.abort();
            await new Promise((r) => setTimeout(r, 50));
            return seen;
        });
        expect(events).toEqual(['readystatechange@1', 'loadstart@1', 'readystatechange@4', 'abort@4', 'loadend@4']);
    });

    test('SWS-6: nothing on the page names the extension', async () => {
        await withRules(mock('Internal admin rule', '*/api/named*', { name: 'Internal admin rule' }));
        const r = await page.evaluate(async () => {
            const res = await fetch('/api/named');
            const xhr = new XMLHttpRequest();
            xhr.open('GET', '/api/named');
            const headersText = await new Promise((resolve) => {
                xhr.onloadend = () => resolve(xhr.getAllResponseHeaders());
                xhr.send();
            });
            return {
                flag: Object.getOwnPropertyNames(window).filter((n) => /splicetap/i.test(n)),
                fetchSource: fetch.toString(),
                callSource: Function.prototype.toString.call(fetch),
                xhrSource: XMLHttpRequest.toString(),
                sendSource: xhr.send.toString(),
                selfSource: Function.prototype.toString.toString(),
                marker: res.headers.get('x-splicetap-rule'),
                headersText
            };
        });
        expect(r.flag).toEqual([]);
        expect(r.fetchSource).toBe('function fetch() { [native code] }');
        expect(r.callSource).toBe('function fetch() { [native code] }');
        expect(r.xhrSource).toBe('function XMLHttpRequest() { [native code] }');
        expect(r.sendSource).toBe('function send() { [native code] }');
        expect(r.selfSource).toBe('function toString() { [native code] }');
        expect(r.marker).toMatch(/^[0-9a-f]{8}$/);
        expect(r.headersText).not.toMatch(/Internal/i);
        await sleep(0);
    });
});
