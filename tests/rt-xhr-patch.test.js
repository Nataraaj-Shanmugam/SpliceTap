/**
 * Sixth pass (real sites), lane FX-2: the XHR patch path and mock delivery.
 *
 * A request the XHR wrapper takes over (patch mode, a code response that
 * falls through, a mocked redirect's next hop) is re-issued through fetch,
 * and mocked responses are delivered by the wrapper. Each block names the
 * defect it pins; the browser-only halves (Document bodies, charsets,
 * progress events against native ones) are in
 * tests/e2e/rt-xhr-patch.e2e.test.js.
 */

const { createInterceptor } = require('./helpers/injected-harness');

function patchRule(overrides = {}) {
    return {
        id: 'p1',
        name: 'Patch',
        enabled: true,
        type: 'mock',
        match: { url: '*/api/*', method: '*' },
        response: { mode: 'patch', patch: { patched: true }, delay: 0, headers: {} },
        ...overrides
    };
}

/** An interceptor whose network (fetch) records each call and answers with `answer()`. */
function patched(rules, answer) {
    const calls = [];
    const h = createInterceptor({
        originalFetch: async (url, init) => {
            calls.push({ url: String(url), init });
            return answer ? answer(url, init) : new Response('{"real":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
    });
    h.syncState({ rules });
    return { h, calls };
}

/** Run one XHR to loadend; `setup(xhr)` runs after open(). */
function run(h, method, url, body, setup) {
    return new Promise((resolve, reject) => {
        const xhr = h.newXHR();
        const guard = setTimeout(() => reject(new Error('XHR never settled')), 3000);
        xhr.addEventListener('loadend', () => { clearTimeout(guard); resolve(xhr); });
        xhr.open(method, url);
        if (setup) setup(xhr);
        xhr.send(body);
    });
}

describe('RC-3: the re-issued request carries the body XHR send() would send', () => {
    test('a ReadableStream body is sent as the text XHR sends, not streamed', async () => {
        const { h, calls } = patched([patchRule()]);
        await run(h, 'POST', 'https://example.test/api/x', new globalThis.ReadableStream({ start(c) { c.close(); } }));
        expect(calls[0].init.body).toBe('[object ReadableStream]');
    });

    test('an object or number body is sent as its string', async () => {
        const { h, calls } = patched([patchRule()]);
        await run(h, 'POST', 'https://example.test/api/x', { toString: () => 'custom' });
        await run(h, 'PUT', 'https://example.test/api/x', 42);
        expect(calls.map((c) => c.init.body)).toEqual(['custom', '42']);
    });

    test('GET and HEAD send no body (fetch rejects one; XHR ignores it)', async () => {
        const { h, calls } = patched([patchRule()]);
        const xhr = await run(h, 'GET', 'https://example.test/api/x', 'ignored');
        await run(h, 'HEAD', 'https://example.test/api/x', 'ignored');
        expect(calls.map((c) => c.init.body)).toEqual([undefined, undefined]);
        expect(xhr.status).toBe(200);
    });

    test("a page's charset becomes UTF-8 for string and URLSearchParams bodies, as send() does", async () => {
        const { h, calls } = patched([patchRule()]);
        const typed = (type) => (xhr) => xhr.setRequestHeader('Content-Type', type);
        await run(h, 'POST', 'https://example.test/api/x', 'café', typed('text/plain; charset=ISO-8859-1'));
        await run(h, 'POST', 'https://example.test/api/x', new URLSearchParams('a=1'), typed('application/x-www-form-urlencoded;charset="latin1"'));
        await run(h, 'POST', 'https://example.test/api/x', new Blob(['x']), typed('text/plain;charset=latin1'));
        await run(h, 'POST', 'https://example.test/api/x', 'x', typed('text/plain;xcharset=latin1'));
        expect(calls.map((c) => c.init.headers.get('content-type'))).toEqual([
            'text/plain; charset=UTF-8',
            'application/x-www-form-urlencoded;charset="UTF-8"',
            'text/plain;charset=latin1',
            'text/plain;xcharset=latin1'
        ]);
    });

    test('a FormData or buffer body changed after send() is sent as it was at send()', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const calls = [];
        const h = createInterceptor({
            originalFetch: async (url, init) => {
                calls.push(init);
                if (calls.length === 1) {
                    await gate;
                    return new Response('', { status: 307, headers: { Location: '/api/next' } });
                }
                return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
            }
        });
        // A mocked 307 is followed with the same body: the hop re-sends what send() took.
        h.syncState({ rules: [
            { id: 'm', name: 'Moved', enabled: true, type: 'mock', match: { url: '*/api/moved*', method: '*' },
                response: { mode: 'static', statusCode: 307, headers: { Location: '/api/next' }, body: '', delay: 0 } }
        ] });
        const fd = new FormData();
        fd.append('a', '1');
        const done = run(h, 'POST', 'https://example.test/api/moved', fd);
        fd.append('b', 'late');
        release();
        await done;
        const sent = calls[0].body;
        expect([...sent.keys()]).toEqual(['a']);
    });
});

describe('RC-4: a header set twice is sent with both values, as XHR combines them', () => {
    test('setRequestHeader twice gives "first, second" on the re-issued request', async () => {
        const { h, calls } = patched([patchRule()]);
        await run(h, 'GET', 'https://example.test/api/x', null, (xhr) => {
            xhr.setRequestHeader('X-Dup', 'first');
            xhr.setRequestHeader('x-dup', ' second ');
            xhr.setRequestHeader('Accept', 'application/json');
            xhr.setRequestHeader('Accept', 'text/plain');
        });
        expect(calls[0].init.headers.get('x-dup')).toBe('first, second');
        expect(calls[0].init.headers.get('accept')).toBe('application/json, text/plain');
    });

    test('a header rule condition sees the combined value', async () => {
        const { h } = patched([{
            id: 'm', name: 'Both', enabled: true, type: 'mock',
            match: { url: '*/api/*', method: '*', headers: { 'X-Dup': 'first, second' } },
            response: { mode: 'static', statusCode: 200, headers: {}, body: { mocked: true }, delay: 0 }
        }]);
        const xhr = await run(h, 'GET', 'https://example.test/api/x', null, (x) => {
            x.setRequestHeader('X-Dup', 'first');
            x.setRequestHeader('X-Dup', 'second');
        });
        expect(JSON.parse(xhr.responseText)).toEqual({ mocked: true });
    });

    test('a value the native setRequestHeader refuses is not recorded', async () => {
        const { h, calls } = patched([patchRule()]);
        // The simulated XHR accepts any name; make it refuse one with a
        // space, as Chrome does, before the instance is created.
        const proto = h.window.XMLHttpRequest.prototype;
        const native = proto.setRequestHeader;
        proto.setRequestHeader = function (name, ...rest) {
            if (/\s/.test(name)) throw new DOMException('bad', 'SyntaxError');
            return native.call(this, name, ...rest);
        };
        try {
            await run(h, 'GET', 'https://example.test/api/x', null, (xhr) => {
                expect(() => xhr.setRequestHeader('Bad Name', 'v')).toThrow('bad');
                xhr.setRequestHeader('X-Ok', 'v');
            });
        } finally {
            proto.setRequestHeader = native;
        }
        expect([...calls[0].init.headers.keys()]).toEqual(['x-ok']);
    });
});

describe('RC-5: only the standard methods are upper-cased', () => {
    test('open("patch") goes out as "patch"; open("get") and open("Delete") are normalised', async () => {
        const { h, calls } = patched([patchRule()]);
        await run(h, 'patch', 'https://example.test/api/x', '{}');
        await run(h, 'get', 'https://example.test/api/x', null);
        await run(h, 'Delete', 'https://example.test/api/x', null);
        await run(h, 'propfind', 'https://example.test/api/x', null);
        expect(calls.map((c) => c.init.method)).toEqual(['patch', 'GET', 'DELETE', 'propfind']);
    });

    test('a rule for PATCH still matches open("patch") (methods match in any case)', async () => {
        const { h, calls } = patched([patchRule({ match: { url: '*/api/*', method: 'PATCH' } })]);
        const xhr = await run(h, 'patch', 'https://example.test/api/x', '{}');
        expect(calls).toHaveLength(1);
        expect(JSON.parse(xhr.responseText)).toEqual({ real: true, patched: true });
    });
});

describe('RC-9: a patched XHR keeps the real reason phrase', () => {
    test("'' stays '' (HTTP/2), for a 200 and a 404", async () => {
        const { h } = patched([patchRule()], (url) => new Response('{"a":1}', {
            status: String(url).includes('missing') ? 404 : 200,
            statusText: '',
            headers: { 'Content-Type': 'application/json' }
        }));
        const ok = await run(h, 'GET', 'https://example.test/api/x', null);
        const missing = await run(h, 'GET', 'https://example.test/api/missing', null);
        expect([ok.status, ok.statusText]).toEqual([200, '']);
        expect([missing.status, missing.statusText]).toEqual([404, '']);
        expect(JSON.parse(ok.responseText)).toEqual({ a: 1, patched: true });
    });

    test('a patchStatus override still uses its own phrase', async () => {
        const { h } = patched([patchRule({ response: { mode: 'patch', patch: { p: 1 }, patchStatus: 404, delay: 0, headers: {} } })]);
        const xhr = await run(h, 'GET', 'https://example.test/api/x', null);
        expect([xhr.status, xhr.statusText]).toEqual([404, 'Not Found']);
    });
});
