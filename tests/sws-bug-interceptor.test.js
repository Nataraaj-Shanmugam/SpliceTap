/* global AbortSignal */
/**
 * Regression tests for BUG-3, BUG-6, BUG-12, SWS-6 and SWS-7 (fifth-pass audit):
 * content/injected.js and src/matcher.js. Browser-observable parts are also in
 * tests/e2e/sws-bug-interceptor.e2e.test.js.
 */

const { createInterceptor } = require('./helpers/injected-harness');
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function redirectRule(status, location, url = '*/api/start*') {
    return {
        id: 'start',
        name: 'Secret rule name',
        enabled: true,
        type: 'mock',
        match: { url, method: '*' },
        response: { statusCode: status, headers: { Location: location }, body: '', delay: 0, mode: 'static' }
    };
}

function delayedMock(delay) {
    return {
        id: 'slow',
        name: 'Slow',
        enabled: true,
        type: 'mock',
        match: { url: '*/api/slow*', method: '*' },
        response: { statusCode: 200, headers: JSON_HEADERS, body: { ok: true }, delay, mode: 'static' }
    };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------

describe('BUG-3: fetch(Request, init) through a mocked 3xx keeps the init', () => {
    async function follow(status, { method = 'POST' } = {}) {
        const h = createInterceptor();
        h.syncState({ rules: [redirectRule(status, 'https://example.test/api/next')] });
        const controller = new AbortController();
        const request = new Request('https://example.test/api/start', { method });
        await h.fetch(request, {
            method,
            headers: { 'X-From-Init': 'yes', 'Content-Type': 'application/json' },
            body: '{"a":1}',
            signal: controller.signal
        });
        expect(h.passthroughCalls).toHaveLength(1);
        const [url, init] = h.passthroughCalls[0];
        expect(url).toBe('https://example.test/api/next');
        return { init, signal: controller.signal, headers: new Headers(init.headers) };
    }

    test.each([307, 308])('%i keeps the method, the init headers, the body and the signal', async (status) => {
        const { init, signal, headers } = await follow(status);
        expect(init.method).toBe('POST');
        expect(init.body).toBe('{"a":1}');
        expect(headers.get('x-from-init')).toBe('yes');
        expect(init.signal).toBe(signal);
    });

    test.each([301, 302, 303])('%i turns a POST into a GET without a body, keeping headers and the signal', async (status) => {
        const { init, signal, headers } = await follow(status);
        expect(init.method).toBe('GET');
        expect(init.body).toBeUndefined();
        expect(headers.get('content-type')).toBeNull();
        expect(headers.get('x-from-init')).toBe('yes');
        expect(init.signal).toBe(signal);
    });

    test('301 and 302 keep a PUT; 303 turns it into a GET', async () => {
        expect((await follow(302, { method: 'PUT' })).init.method).toBe('PUT');
        expect((await follow(303, { method: 'PUT' })).init.method).toBe('GET');
    });

    test('aborting the init signal aborts the followed request', async () => {
        const h = createInterceptor({
            originalFetch: (resource, init) => new Promise((resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
            })
        });
        h.syncState({ rules: [redirectRule(307, 'https://example.test/api/next')] });
        const controller = new AbortController();
        const pending = h.fetch(new Request('https://example.test/api/start', { method: 'POST' }),
            { body: 'x', signal: controller.signal });
        setTimeout(() => controller.abort(), 20);
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });
});

// ---------------------------------------------------------------------------

describe('BUG-6: an aborted fetch rejects with the signal\'s reason', () => {
    test('AbortSignal.timeout gives a TimeoutError on a delayed mock', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [delayedMock(300)] });
        const error = await h.fetch('https://example.test/api/slow', { signal: AbortSignal.timeout(20) }).catch((e) => e);
        expect(error.name).toBe('TimeoutError');
    });

    test('abort(reason) rejects with that reason, mid-delay', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [delayedMock(300)] });
        const controller = new AbortController();
        const reason = new Error('user navigated away');
        const pending = h.fetch('https://example.test/api/slow', { signal: controller.signal }).catch((e) => e);
        setTimeout(() => controller.abort(reason), 20);
        expect(await pending).toBe(reason);
    });

    test('an already-aborted signal rejects with its reason, on a matched and an unmatched URL', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [delayedMock(0)] });
        for (const url of ['https://example.test/api/slow', 'https://example.test/other']) {
            const controller = new AbortController();
            controller.abort('plain string reason');
            const error = await h.fetch(url, { signal: controller.signal }).catch((e) => e);
            expect(error).toBe('plain string reason');
        }
    });

    test('a plain abort() is the AbortError native fetch gives', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [delayedMock(0)] });
        const controller = new AbortController();
        controller.abort();
        const error = await h.fetch('https://example.test/other', { signal: controller.signal }).catch((e) => e);
        expect(error.name).toBe('AbortError');
    });

    test('a Request\'s own signal is honoured the same way', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [delayedMock(300)] });
        const request = new Request('https://example.test/api/slow', { signal: AbortSignal.timeout(20) });
        const error = await h.fetch(request).catch((e) => e);
        expect(error.name).toBe('TimeoutError');
    });
});

// ---------------------------------------------------------------------------

describe('BUG-12: aborting a held XHR fires loadstart first', () => {
    function record(xhr) {
        const events = [];
        for (const type of ['readystatechange', 'loadstart', 'progress', 'load', 'error', 'abort', 'timeout', 'loadend']) {
            xhr.addEventListener(type, () => events.push(`${type}@${xhr.readyState}`));
        }
        return events;
    }

    test('abort() while send() waits for the first state', async () => {
        const h = createInterceptor(); // no state synced yet: send() is held
        const xhr = h.newXHR();
        const events = record(xhr);
        xhr.open('GET', '/api/x');
        xhr.send();
        xhr.abort();
        await sleep(10);
        expect(events).toEqual(['readystatechange@1', 'loadstart@1', 'readystatechange@4', 'abort@4', 'loadend@4']);
        expect(xhr.readyState).toBe(0);
    });

    test('abort() while a delay rule holds the request', async () => {
        const h = createInterceptor();
        h.syncState({
            rules: [{ id: 'd', name: 'Slow', enabled: true, type: 'delay', match: { url: '*/api/x*', method: '*' }, delayMs: 300 }]
        });
        const xhr = h.newXHR();
        const events = record(xhr);
        xhr.open('GET', '/api/x');
        xhr.send();
        await sleep(10);
        xhr.abort();
        await sleep(10);
        expect(events).toEqual(['readystatechange@1', 'loadstart@1', 'readystatechange@4', 'abort@4', 'loadend@4']);
        expect(h.xhrCalls).toHaveLength(0);
    });

    test('a mocked XHR aborted in flight still has one loadstart, before the abort', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [delayedMock(300)] });
        const xhr = h.newXHR();
        const events = record(xhr);
        xhr.open('GET', '/api/slow');
        xhr.send();
        xhr.abort();
        await sleep(10);
        expect(events.filter((e) => e.startsWith('loadstart'))).toHaveLength(1);
        expect(events.indexOf('loadstart@1')).toBeLessThan(events.indexOf('loadend@4'));
        expect(events.slice(-3)).toEqual(['readystatechange@4', 'abort@4', 'loadend@4']);
    });
});

// ---------------------------------------------------------------------------

describe('SWS-6: the page cannot detect the interceptor', () => {
    test('no window flag is left behind', () => {
        const h = createInterceptor();
        const names = Object.getOwnPropertyNames(h.window);
        expect(names.filter((n) => /splicetap/i.test(n))).toEqual([]);
        expect(h.window.__SPLICETAP_INITIALIZED__).toBeUndefined();
    });

    test('the wrappers read as native from Function.prototype.toString', () => {
        const h = createInterceptor();
        expect(h.window.fetch.toString()).toBe('function fetch() { [native code] }');
        expect(Function.prototype.toString.call(h.window.fetch)).toBe('function fetch() { [native code] }');
        // (the harness's EventTarget comes from another realm, so .toString() would bypass; the e2e suite checks the browser)
        expect(Function.prototype.toString.call(h.window.XMLHttpRequest)).toBe('function XMLHttpRequest() { [native code] }');
        h.syncState({ rules: [delayedMock(0)] });
        const xhr = h.newXHR();
        expect(xhr.send.toString()).toBe('function send() { [native code] }');
        expect(xhr.open.toString()).toBe('function open() { [native code] }');
    });

    test('toString masks itself, and leaves other functions alone', () => {
        createInterceptor();
        expect(Function.prototype.toString.toString()).toBe('function toString() { [native code] }');
        function plain(a) { return a + 1; }
        expect(plain.toString()).toContain('return a + 1');
        expect(Function.prototype.toString.call(Math.max)).toContain('[native code]');
    });

    test('the rule marker header does not carry the rule name', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [{ ...delayedMock(0), name: 'Internal admin mock' }] });
        const res = await h.fetch('https://example.test/api/slow');
        const marker = res.headers.get('x-splicetap-rule');
        expect(marker).toMatch(/^[0-9a-f]{8}$/);
        expect([...res.headers.entries()].join('|')).not.toMatch(/Internal|admin/i);
    });

    test('two rules get two different markers', async () => {
        const h = createInterceptor();
        h.syncState({
            rules: [
                { ...delayedMock(0), id: 'one', match: { url: '*/api/one*', method: '*' } },
                { ...delayedMock(0), id: 'two', match: { url: '*/api/two*', method: '*' } }
            ]
        });
        const a = (await h.fetch('https://example.test/api/one')).headers.get('x-splicetap-rule');
        const b = (await h.fetch('https://example.test/api/two')).headers.get('x-splicetap-rule');
        expect(a).not.toBe(b);
    });
});

// ---------------------------------------------------------------------------

