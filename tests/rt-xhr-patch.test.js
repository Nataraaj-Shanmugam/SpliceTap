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

describe('RC-6: a re-delivered response is decoded as XHR decodes it', () => {
    const latin1 = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
    const codes = (text) => Array.from(text, (c) => c.charCodeAt(0).toString(16));
    /** A real response of `chunks` with Content-Type `type` (none for null). */
    function answer(type, ...chunks) {
        return () => new Response(new globalThis.ReadableStream({
            start(c) {
                for (const chunk of chunks) c.enqueue(chunk);
                c.close();
            }
        }), { status: 200, headers: type === null ? {} : { 'Content-Type': type } });
    }

    test('a latin-1 JSON response is read as latin-1, then patched', async () => {
        const { h } = patched([patchRule()], answer('application/json; charset=ISO-8859-1', latin1('{"v":"caf\xe9 \x80"}')));
        const xhr = await run(h, 'GET', 'https://example.test/api/x', null);
        expect(JSON.parse(xhr.responseText)).toEqual({ v: 'café €', patched: true });
    });

    test("responseType 'json' is always UTF-8, as natively", async () => {
        const { h } = patched([patchRule()], answer('application/json; charset=ISO-8859-1', latin1('{"v":"caf\xe9"}')));
        const xhr = await run(h, 'GET', 'https://example.test/api/x', null, (x) => { x.responseType = 'json'; });
        expect(xhr.response).toEqual({ v: 'caf�', patched: true });
    });

    test('overrideMimeType x-user-defined keeps every byte (U+F780-U+F7FF), across chunks', async () => {
        const { h } = patched([patchRule()], answer('application/octet-stream', new Uint8Array([0x61, 0xe9]), new Uint8Array([0x80, 0xff, 0x00])));
        const xhr = await run(h, 'GET', 'https://example.test/api/x', null,
            (x) => x.overrideMimeType('text/plain; charset=x-user-defined'));
        expect(codes(xhr.responseText)).toEqual(['61', 'f7e9', 'f780', 'f7ff', '0']);
    });

    test("an override's charset wins over the response's; one without a charset keeps it", async () => {
        const body = latin1('caf\xe9');
        const { h } = patched([patchRule()], answer('text/plain;charset=latin1', body));
        const utf8 = await run(h, 'GET', 'https://example.test/api/x', null, (x) => x.overrideMimeType('text/x; charset=utf-8'));
        const bare = await run(h, 'GET', 'https://example.test/api/x', null, (x) => x.overrideMimeType('text/plain'));
        const bogus = await run(h, 'GET', 'https://example.test/api/x', null, (x) => x.overrideMimeType('text/plain;charset=bogus'));
        expect([utf8.responseText, bare.responseText, bogus.responseText]).toEqual(['caf�', 'café', 'caf�']);
    });

    test('a quoted charset counts; `charset = x` (spaces) does not', async () => {
        const body = latin1('caf\xe9');
        const quoted = patched([patchRule()], answer('text/plain;charset="ISO-8859-1"', body));
        const spaced = patched([patchRule()], answer('text/plain; charset = latin1', body));
        expect((await run(quoted.h, 'GET', 'https://example.test/api/x', null)).responseText).toBe('café');
        expect((await run(spaced.h, 'GET', 'https://example.test/api/x', null)).responseText).toBe('caf�');
    });

    test('a byte order mark wins over the declared charset', async () => {
        const { h } = patched([patchRule()], answer('text/plain;charset=latin1', new Uint8Array([0xef, 0xbb]), new Uint8Array([0xbf, 0x63, 0xc3, 0xa9])));
        const utf16 = patched([patchRule()], answer('text/plain;charset=utf-8', new Uint8Array([0xff, 0xfe, 0x63, 0x00])));
        expect((await run(h, 'GET', 'https://example.test/api/x', null)).responseText).toBe('cé');
        expect((await run(utf16.h, 'GET', 'https://example.test/api/x', null)).responseText).toBe('c');
    });

    test("an XML declaration names the encoding for responseType '' only", async () => {
        const body = latin1('<?xml version="1.0" encoding="ISO-8859-1"?><r>\xe9</r>');
        const { h } = patched([patchRule()], answer('application/xml', body.slice(0, 10), body.slice(10)));
        const plain = await run(h, 'GET', 'https://example.test/api/x', null);
        const text = await run(h, 'GET', 'https://example.test/api/x', null, (x) => { x.responseType = 'text'; });
        expect(plain.responseText).toBe('<?xml version="1.0" encoding="ISO-8859-1"?><r>é</r>');
        expect(text.responseText).toBe('<?xml version="1.0" encoding="ISO-8859-1"?><r>�</r>');
    });

    test('UTF-8 split across chunks decodes whole; arraybuffer keeps the raw bytes', async () => {
        const { h } = patched([patchRule()], answer('text/plain', new Uint8Array([0x63, 0xc3]), new Uint8Array([0xa9])));
        const xhr = await run(h, 'GET', 'https://example.test/api/x', null);
        const buffer = await run(h, 'GET', 'https://example.test/api/x', null, (x) => { x.responseType = 'arraybuffer'; });
        expect(xhr.responseText).toBe('cé');
        expect([...new Uint8Array(buffer.response)]).toEqual([0x63, 0xc3, 0xa9]);
    });

    test("a blob's type is the overridden type's essence", async () => {
        const { h } = patched([patchRule()], answer('Text/Plain; Charset=latin1', latin1('ab')));
        const typed = await run(h, 'GET', 'https://example.test/api/x', null, (x) => { x.responseType = 'blob'; });
        const over = await run(h, 'GET', 'https://example.test/api/x', null, (x) => {
            x.responseType = 'blob';
            x.overrideMimeType('Application/X-Thing; A=B');
        });
        expect([typed.response.type, over.response.type]).toEqual(['text/plain', 'application/x-thing']);
    });

    test('overrideMimeType() once a mocked response is DONE throws, as natively', async () => {
        const { h } = patched([{
            id: 'm', name: 'M', enabled: true, type: 'mock', match: { url: '*/api/*', method: '*' },
            response: { mode: 'static', statusCode: 200, headers: {}, body: { a: 1 }, delay: 0 }
        }]);
        const xhr = await run(h, 'GET', 'https://example.test/api/x', null);
        expect(() => xhr.overrideMimeType('text/plain')).toThrow(/LOADING or DONE/);
    });
});

describe('RC-7: progress and readystatechange as Chrome fires them', () => {
    /** Records "type:readyState[loaded/total(,c)]" for every event, as the e2e probe does. */
    function recorder(log) {
        return (xhr) => {
            xhr.addEventListener('readystatechange', () => log.push('rs:' + xhr.readyState));
            for (const type of ['progress', 'load', 'loadend']) {
                xhr.addEventListener(type, (e) => log.push(`${type}:${xhr.readyState}[${e.loaded}/${e.total}${e.lengthComputable ? ',c' : ''}]`));
            }
        };
    }
    const mockRule = (response) => ({
        id: 'm', name: 'M', enabled: true, type: 'mock', match: { url: '*/api/*', method: '*' },
        response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'text/plain' }, body: 'é', delay: 0, ...response }
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    /** A real response that streams `chunks` with `gap` ms between them. */
    function streamed(headers, chunks, gap) {
        return () => new Response(new globalThis.ReadableStream({
            async start(c) {
                for (let i = 0; i < chunks.length; i++) {
                    if (i && gap) await sleep(gap);
                    c.enqueue(new TextEncoder().encode(chunks[i]));
                }
                c.close();
            }
        }), { status: 200, headers });
    }

    test('a mock fires LOADING and one progress event, counting bytes', async () => {
        const { h } = patched([mockRule()]);
        const log = [];
        await run(h, 'GET', 'https://example.test/api/x', null, recorder(log));
        expect(log).toEqual(['rs:2', 'rs:3', 'progress:3[2/2,c]', 'rs:4', 'load:4[2/2,c]', 'loadend:4[2/2,c]']);
    });

    test('a 204, a HEAD and an empty body never reach LOADING, and total is not computable', async () => {
        for (const [method, response] of [['GET', { statusCode: 204 }], ['HEAD', {}], ['GET', { body: '' }]]) {
            const { h } = patched([mockRule(response)]);
            const log = [];
            await run(h, method, 'https://example.test/api/x', null, recorder(log));
            expect([method, log]).toEqual([method, ['rs:2', 'rs:4', 'load:4[0/0]', 'loadend:4[0/0]']]);
        }
    });

    test('a delayed mock reports whole, rising byte counts and never 100% twice', async () => {
        const { h } = patched([mockRule({ body: 'x'.repeat(1003), delay: 400 })]);
        const log = [];
        await run(h, 'GET', 'https://example.test/api/x', null, recorder(log));
        const progress = log.filter((e) => e.startsWith('progress'));
        const loaded = progress.map((e) => Number(/\[(\d+)\//.exec(e)[1]));
        expect(loaded.length).toBeGreaterThanOrEqual(2);
        for (let i = 1; i < loaded.length; i++) expect(loaded[i]).toBeGreaterThan(loaded[i - 1]);
        expect(loaded[loaded.length - 1]).toBe(1003);
        expect(loaded.every(Number.isInteger)).toBe(true);
        // Each progress event after the first follows a readystatechange (LOADING), or comes at DONE.
        for (let i = log.indexOf(progress[1]); i < log.length; i++) {
            if (log[i].startsWith('progress:3')) expect(log[i - 1]).toBe('rs:3');
        }
        expect(log.slice(-3)).toEqual(['rs:4', 'load:4[1003/1003,c]', 'loadend:4[1003/1003,c]']);
    });

    test('a streamed response fires LOADING and progress per part, 50 ms apart', async () => {
        const { h } = patched([patchRule()], streamed({ 'Content-Type': 'text/plain', 'Content-Length': '9' }, ['aaa', 'bbb', 'ccc'], 120));
        const log = [];
        await run(h, 'GET', 'https://example.test/api/x', null, recorder(log));
        expect(log).toEqual([
            'rs:2', 'rs:3', 'progress:3[3/9,c]', 'rs:3', 'progress:3[6/9,c]', 'rs:3', 'progress:3[9/9,c]',
            'rs:4', 'load:4[9/9,c]', 'loadend:4[9/9,c]'
        ]);
    });

    test('parts inside 50 ms are throttled, and DONE flushes the last at readyState 4', async () => {
        const { h } = patched([patchRule()], streamed({ 'Content-Type': 'text/plain' }, ['aaa', 'bbb', 'ccc'], 5));
        const log = [];
        await run(h, 'GET', 'https://example.test/api/x', null, recorder(log));
        expect(log).toEqual(['rs:2', 'rs:3', 'progress:3[3/0]', 'progress:4[9/0]', 'rs:4', 'load:4[9/0]', 'loadend:4[9/0]']);
    });

    test('a content-encoded body has no computable total (its Content-Length is of the encoded bytes)', async () => {
        const { h } = patched([patchRule()], streamed({ 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip', 'Content-Length': '4' }, ['decoded text'], 0));
        const log = [];
        await run(h, 'GET', 'https://example.test/api/x', null, recorder(log));
        expect(log.filter((e) => /^(progress|load):/.test(e))).toEqual(['progress:3[12/0]', 'load:4[12/0]']);
    });

    test('a buffered patch fires LOADING and progress before DONE', async () => {
        const { h } = patched([patchRule()], () => new Response('{"a":"é"}', {
            headers: { 'Content-Type': 'application/json', 'Content-Length': '10' }
        }));
        const log = [];
        const xhr = await run(h, 'GET', 'https://example.test/api/x', null, recorder(log));
        const size = new TextEncoder().encode(xhr.responseText).byteLength;
        expect(log).toEqual(['rs:2', 'rs:3', `progress:3[${size}/${size},c]`, 'rs:4', `load:4[${size}/${size},c]`, `loadend:4[${size}/${size},c]`]);
    });

    test("a FormData upload reports its encoded size (Chrome's multipart encoding)", async () => {
        const { h } = patched([mockRule()]);
        const fd = new FormData();
        fd.append('na"me\nx', 'line1\nline2\rline3\r\n');
        fd.append('f', new globalThis.File(['abc'], 'fi"le\n.txt'));
        fd.append('b', new Blob(['zz'], { type: 'text/x' }));
        fd.append('é', '\ud800');
        const totals = [];
        await run(h, 'POST', 'https://example.test/api/x', fd, (xhr) => {
            xhr.upload = new EventTarget();
            xhr.upload.addEventListener('loadstart', (e) => totals.push(e.total));
            xhr.upload.addEventListener('load', (e) => totals.push(e.total));
        });
        // 545 is what Chrome 158 sends for this FormData (measured).
        expect(totals).toEqual([545, 545]);
    });
});

describe('RC-12: no enumerable or own state on what the interceptor hands the page', () => {
    const STATE = ['readyState', 'status', 'statusText', 'responseText', 'response', 'responseURL'];
    const mockRule = {
        id: 'm', name: 'M', enabled: true, type: 'mock', match: { url: '*/api/*', method: '*' },
        response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/xml' }, body: '<r/>', delay: 0 }
    };

    test('a mocked or patched XHR state is not enumerable (Object.keys, JSON.stringify, Object.assign)', async () => {
        for (const rules of [[mockRule], [patchRule()]]) {
            const { h } = patched(rules);
            const xhr = await run(h, 'GET', 'https://example.test/api/x', null);
            void xhr.responseXML;
            const enumerable = Object.getOwnPropertyNames(xhr)
                .filter((name) => [...STATE, 'responseXML'].includes(name) && Object.getOwnPropertyDescriptor(xhr, name).enumerable);
            expect(enumerable).toEqual([]);
        }
    });

    test('a mocked Response has no own properties; url, type and clone() still read as a real one', async () => {
        const { h } = patched([{
            id: 'm', name: 'M', enabled: true, type: 'mock', match: { url: '*/api/*', method: '*' },
            response: { mode: 'static', statusCode: 299, headers: {}, body: { a: 1 }, delay: 0 }
        }]);
        const response = await h.fetch('https://example.test/api/x');
        expect(Object.getOwnPropertyNames(response)).toEqual([]);
        expect([response.url, response.type, response.status]).toEqual(['https://example.test/api/x', 'basic', 299]);
        const copy = response.clone();
        expect(Object.getOwnPropertyNames(copy)).toEqual([]);
        expect([copy.url, copy.status]).toEqual(['https://example.test/api/x', 299]);
        expect(await copy.json()).toEqual({ a: 1 });
        // The prototype's getters and clone still read as native code.
        expect(Object.getOwnPropertyDescriptor(Response.prototype, 'url').get.toString()).toBe('function get url() { [native code] }');
        expect(Object.getOwnPropertyDescriptor(Response.prototype, 'url').get.name).toBe('get url');
        expect(Response.prototype.clone.toString()).toBe('function clone() { [native code] }');
        // A Response the interceptor did not make is untouched.
        expect(new Response('x').url).toBe('');
    });
});

describe('RC-13: a mocked response without a body has an empty stream, not null', () => {
    const statusRule = (statusCode) => ({
        id: 's' + statusCode, name: 'S', enabled: true, type: 'mock', match: { url: '*/api/*', method: '*' },
        response: { mode: 'static', statusCode, headers: {}, body: { ignored: true }, delay: 0 }
    });

    test.each([204, 205, 304])('a mocked %i: body.getReader() works; status, ok and headers are its own', async (status) => {
        const { h } = patched([statusRule(status)]);
        const response = await h.fetch('https://example.test/api/x');
        expect([response.status, response.ok]).toEqual([status, status < 300]);
        expect(response.body).not.toBeNull();
        expect(await response.body.getReader().read()).toEqual({ done: true, value: undefined });
        // The empty body adds no Content-Type (a string body would).
        expect(response.headers.get('content-type')).toBe('application/json');
        const copy = (await h.fetch('https://example.test/api/x')).clone();
        expect([copy.status, await copy.text()]).toEqual([status, '']);
    });

    test('a mocked HEAD response too', async () => {
        const { h } = patched([statusRule(200)]);
        const response = await h.fetch('https://example.test/api/x', { method: 'HEAD' });
        expect(response.body).not.toBeNull();
        expect(await response.arrayBuffer()).toEqual(new ArrayBuffer(0));
    });
});
