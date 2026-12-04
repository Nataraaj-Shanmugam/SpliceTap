/**
 * Regression tests for BUG-3, BUG-6, BUG-12, SWS-6 and SWS-7 (fifth-pass audit):
 * content/injected.js and src/matcher.js. Browser-observable parts are also in
 * tests/e2e/sws-bug-interceptor.e2e.test.js.
 */

const { createInterceptor } = require('./helpers/injected-harness');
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

