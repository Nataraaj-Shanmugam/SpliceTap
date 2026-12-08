/* global ReadableStream, structuredClone, MessageEvent */
/**
 * P6-1: code that transforms the REAL response (mock rules,
 * response.mode 'code', response.codeInput 'response').
 *
 * The interceptor makes the real request first — fetch with the call's own
 * arguments, XHR through the patch path's re-issue — reads the body, and
 * runs the code with (request, response). What it returns replaces only
 * what it names. Whenever the code cannot apply (the body is not text, is
 * over the cap, cannot be read; the code throws, returns undefined, is off,
 * or user scripts are not allowed) the real response passes through
 * unchanged and the log says why. Absent or 'request' is the code response
 * there was before.
 *
 * These run content/injected.js under node with the shipped bridge and
 * registration (tests/helpers/injected-harness.js); what needs Chrome is in
 * tests/e2e/px-code-response.e2e.test.js.
 */

const path = require('path');
const { createInterceptor } = require('./helpers/injected-harness');
const { loadEsmModule } = require('./helpers/load-esm');
const bridgeApi = require('../src/code-bridge.js');
const oracleApi = require('../src/rule-oracle.js');
const patchApi = require('../src/patch.js');
const schema = require('../src/rule-schema.js');

const codeResponses = loadEsmModule(path.join(__dirname, '..', 'service_worker', 'code-responses.js'));

const CODE_ON = { allowCodeResponses: true };
const MIB = 1024 * 1024;
const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

function realRule(code, overrides = {}) {
    return {
        id: 'real1', name: 'Real code', enabled: true, type: 'mock',
        match: { url: '*/api/*', method: '*' },
        response: { mode: 'code', codeInput: 'response', code, delay: 0, statusCode: 200, headers: {} },
        ...overrides
    };
}

/** An interceptor whose network answers every request with `respond()` (a fresh Response each time). */
function withReal(respond, rules, { settings = CODE_ON, userScripts = true } = {}) {
    const made = [];
    const h = createInterceptor({
        userScripts,
        originalFetch: async (...args) => {
            const response = respond(...args);
            made.push(response);
            return response;
        }
    });
    h.syncState({ rules, settings });
    return { h, made, logs: h.collect(h.channels.log), runs: h.collect('__splicetap_code_run__') };
}

const jsonReal = (body = { user: { name: 'Real', role: 'user' }, count: 3 }, init = {}) => () => new Response(JSON.stringify(body), {
    status: 200,
    statusText: 'OK',
    ...init,
    headers: { 'Content-Type': 'application/json', 'X-Origin-Server': 'yes', 'Content-Length': '999', 'Content-Encoding': 'gzip', ...(init.headers || {}) }
});

function xhrGet(h, url, setup) {
    const xhr = h.newXHR();
    return new Promise((resolve) => {
        xhr.addEventListener('loadend', () => resolve(xhr));
        xhr.open('GET', url);
        if (setup) setup(xhr);
        xhr.send();
    });
}

describe('P6-1: what the code receives', () => {
    test('fetch: the request, and the real response as {url, status, statusText, headers, body, json}', async () => {
        const { h, runs } = withReal(jsonReal({ a: 1 }, { status: 201, statusText: 'Created' }),
            [realRule('return { got: response, req: { method: request.method, url: request.url }, n: arguments.length };')]);
        const res = await h.fetch('https://example.test/api/one', { method: 'POST', body: '{"q":1}', headers: { 'X-Ask': 'y' } });
        const out = await res.json();
        expect(out.n).toBe(2);
        expect(out.req).toEqual({ method: 'POST', url: 'https://example.test/api/one' });
        expect(out.got).toEqual({
            url: '',
            status: 201,
            statusText: 'Created',
            headers: { 'content-type': 'application/json', 'x-origin-server': 'yes', 'content-length': '999', 'content-encoding': 'gzip' },
            body: '{"a":1}',
            json: { a: 1 }
        });
        expect(runs).toHaveLength(1);
        expect(runs[0].request).toMatchObject({ method: 'POST', body: '{"q":1}', json: { q: 1 } });
        expect(runs[0].response.status).toBe(201);
    });

    test('json is undefined when the body is not JSON', async () => {
        const { h } = withReal(() => new Response('plain text', { headers: { 'Content-Type': 'text/plain' } }),
            [realRule('return { body: response.body, isUndefined: response.json === undefined };')]);
        // An envelope with only `body` (and an extra key) is a bare value: serve it as JSON.
        const res = await h.fetch('https://example.test/api/text');
        expect(await res.json()).toEqual({ body: 'plain text', isUndefined: true });
    });

    test('fetch decodes as Body.text() does (UTF-8); XHR as XHR does (the response charset)', async () => {
        const latin1 = () => new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), { headers: { 'Content-Type': 'text/plain; charset=iso-8859-1' } });
        const { h } = withReal(latin1, [realRule('return { text: response.body };')]);
        const res = await h.fetch('https://example.test/api/latin');
        expect(await res.json()).toEqual({ text: 'caf�' });
        const xhr = await xhrGet(h, 'https://example.test/api/latin');
        expect(JSON.parse(xhr.responseText)).toEqual({ text: 'café' });
    });

    test('XHR: overrideMimeType() picks the charset the code sees', async () => {
        const bytes = () => new Response(new Uint8Array([0x80]), { headers: { 'Content-Type': 'text/plain' } });
        const { h } = withReal(bytes, [realRule('return response.body;')]);
        const xhr = await xhrGet(h, 'https://example.test/api/euro', (x) => x.overrideMimeType('text/plain; charset=windows-1252'));
        expect(xhr.responseText).toBe('€');
    });

    test('XHR re-issues the request as patch mode does: method, headers and body', async () => {
        const { h, made } = withReal(jsonReal({ ok: true }), [realRule('return { echoed: request.json };')]);
        const calls = h.passthroughCalls;
        const xhr = h.newXHR();
        await new Promise((resolve) => {
            xhr.addEventListener('loadend', resolve);
            xhr.open('PUT', 'https://example.test/api/put');
            xhr.setRequestHeader('X-Token', 't');
            xhr.send('{"k":2}');
        });
        expect(made).toHaveLength(1);
        expect(calls).toHaveLength(1);
        const [url, init] = calls[0];
        expect(url).toBe('https://example.test/api/put');
        expect(init.method).toBe('PUT');
        expect(init.body).toBe('{"k":2}');
        expect(init.headers.get('x-token')).toBe('t');
        expect(JSON.parse(xhr.responseText)).toEqual({ echoed: { k: 2 } });
    });
});

describe('P6-1: result semantics', () => {
    async function served(code, real = jsonReal()) {
        const { h, logs } = withReal(real, [realRule(code)]);
        const res = await h.fetch('https://example.test/api/r');
        const text = await res.text();
        await settle();
        return { res, text, headers: Object.fromEntries(res.headers), logs };
    }

    test('a bare value is the new body, with the real status and the real headers less length and encoding', async () => {
        const { res, text, headers, logs } = await served('return { ...response.json, count: response.json.count + 1 };',
            jsonReal(undefined, { status: 202, statusText: 'Accepted' }));
        expect(res.status).toBe(202);
        expect(res.statusText).toBe('Accepted');
        expect(JSON.parse(text)).toEqual({ user: { name: 'Real', role: 'user' }, count: 4 });
        expect(headers['x-origin-server']).toBe('yes');
        expect(headers['content-type']).toBe('application/json');
        expect(headers['content-length']).toBeUndefined();
        expect(headers['content-encoding']).toBeUndefined();
        expect(headers['x-splicetap']).toBe('true');
        expect(headers['x-splicetap-rule']).toMatch(/^[0-9a-f]{8}$/);
        expect(logs).toEqual([expect.objectContaining({ ruleId: 'real1', status: 202, note: 'Code (real response)' })]);
    });

    test('a string is the new body as it is; the real Content-Type stays', async () => {
        const { text, headers } = await served('return "<b>" + response.body + "</b>";',
            () => new Response('hi', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
        expect(text).toBe('<b>hi</b>');
        expect(headers['content-type']).toBe('text/html; charset=utf-8');
    });

    test('null is an empty body; a number its text', async () => {
        expect((await served('return null;')).text).toBe('');
        expect((await served('return 42;')).text).toBe('42');
    });

    test('{status} alone: the real body and headers, with that status and its reason phrase', async () => {
        const { res, text, headers } = await served('return { status: 503 };');
        expect(res.status).toBe(503);
        expect(res.statusText).toBe('Service Unavailable');
        expect(JSON.parse(text)).toEqual({ user: { name: 'Real', role: 'user' }, count: 3 });
        // The body is the real one, so what describes it stays.
        expect(headers['content-length']).toBe('999');
        expect(headers['x-origin-server']).toBe('yes');
        expect(headers['x-splicetap']).toBe('true');
    });

    test('the same status keeps the real reason phrase', async () => {
        const { res } = await served('return { status: response.status, body: "x" };',
            jsonReal(undefined, { status: 200, statusText: 'Fine Thanks' }));
        expect(res.statusText).toBe('Fine Thanks');
    });

    test('a kept real body is served as its own bytes, not re-encoded text', async () => {
        const bytes = [0x63, 0x61, 0x66, 0xe9];
        const { h } = withReal(() => new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'text/plain; charset=iso-8859-1' } }),
            [realRule('return { status: 299 };')]);
        const res = await h.fetch('https://example.test/api/r');
        expect(res.status).toBe(299);
        expect([...new Uint8Array(await res.arrayBuffer())]).toEqual(bytes);
    });

    test('{headers} replaces the whole header set; Content-Type falls back to the real one', async () => {
        const { text, headers } = await served('return { headers: { "X-Mine": "1" } };');
        expect(JSON.parse(text).count).toBe(3);
        expect(headers['x-mine']).toBe('1');
        expect(headers['x-origin-server']).toBeUndefined();
        expect(headers['content-type']).toBe('application/json');
        expect(headers['x-splicetap']).toBe('true');
    });

    test('{body, headers}: a new body under exactly the headers given, Content-Type filled as request code fills it', async () => {
        const { text, headers } = await served('return { body: { replaced: true }, headers: { "X-Mine": "2" } };');
        expect(JSON.parse(text)).toEqual({ replaced: true });
        expect(headers['x-mine']).toBe('2');
        expect(headers['content-type']).toBe('application/json');
        expect(headers['x-origin-server']).toBeUndefined();
    });

    test('an object with any other key, or none, is a body', async () => {
        expect(JSON.parse((await served('return { status: 1, data: 2 };')).text)).toEqual({ status: 1, data: 2 });
        expect((await served('return {};')).text).toBe('{}');
        expect(JSON.parse((await served('return { status: "ok" };')).text)).toEqual({ status: 'ok' });
    });

    test('a status outside 100-999 is ignored', async () => {
        const { res } = await served('return { status: 42, body: "x" };');
        expect(res.status).toBe(200);
    });

    test('a transformed response keeps the real one\'s url, redirected and type', async () => {
        const real = () => {
            const response = new Response('{}', { headers: { 'Content-Type': 'application/json' } });
            Object.defineProperty(response, 'url', { value: 'https://example.test/api/final' });
            Object.defineProperty(response, 'redirected', { value: true });
            return response;
        };
        const { res } = await served('return { status: 201 };', real);
        expect(res.url).toBe('https://example.test/api/final');
        expect(res.redirected).toBe(true);
    });

    test('a delay applies after the code', async () => {
        const { h } = withReal(jsonReal(), [realRule('return "x";', { response: { mode: 'code', codeInput: 'response', code: 'return "x";', delay: 120 } })]);
        const started = Date.now();
        const res = await h.fetch('https://example.test/api/slow');
        expect(await res.text()).toBe('x');
        expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    });

    test('XHR: the transformed status, headers and body, with the markers', async () => {
        const { h, logs } = withReal(jsonReal(undefined, { status: 200 }),
            [realRule('return { status: 418, body: { teapot: response.json.user.name } };')]);
        const xhr = await xhrGet(h, 'https://example.test/api/x');
        expect(xhr.status).toBe(418);
        expect(xhr.statusText).toBe("I'm a Teapot");
        expect(JSON.parse(xhr.responseText)).toEqual({ teapot: 'Real' });
        expect(xhr.getResponseHeader('x-splicetap')).toBe('true');
        expect(xhr.getResponseHeader('x-origin-server')).toBe('yes');
        expect(xhr.getResponseHeader('content-length')).toBeNull();
        expect(xhr.getResponseHeader('content-encoding')).toBeNull();
        expect(logs).toEqual([expect.objectContaining({ ruleId: 'real1', status: 418, note: 'Code (real response)' })]);
    });

    test('XHR: a kept body arrives as its own bytes for responseType arraybuffer', async () => {
        const bytes = [0x63, 0x61, 0x66, 0xe9];
        const { h } = withReal(() => new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'text/plain; charset=iso-8859-1' } }),
            [realRule('return { status: 299 };')]);
        const xhr = await xhrGet(h, 'https://example.test/api/b', (x) => { x.responseType = 'arraybuffer'; });
        expect(xhr.status).toBe(299);
        expect([...new Uint8Array(xhr.response)]).toEqual(bytes);
    });
});

describe('P6-1: textual detection', () => {
    test.each([
        'application/json', 'text/json', 'application/problem+json', 'application/vnd.api+json', 'application/graphql-response+json',
        'text/plain', 'text/html', 'text/csv', 'text/css', 'text/event-stream', 'text/javascript',
        'application/xml', 'text/xml', 'application/atom+xml', 'image/svg+xml',
        'application/javascript', 'application/x-javascript', 'application/ecmascript',
        'application/x-www-form-urlencoded', 'application/graphql'
    ])('%s is text', (essence) => {
        expect(patchApi.isTextualMimeEssence(essence)).toBe(true);
    });

    test.each([
        'image/png', 'image/jpeg', 'audio/mpeg', 'video/mp4', 'font/woff2', 'application/octet-stream',
        'application/pdf', 'application/zip', 'multipart/form-data', 'application/wasm', 'application/x-protobuf',
        '', 'json', '/json', 'text/', 'text/pl ain', undefined, null, 42
    ])('%p is not', (essence) => {
        expect(patchApi.isTextualMimeEssence(essence)).toBe(false);
    });
});

describe('P6-1: the size cap (1 MiB, counted in bytes)', () => {
    const textOf = (body) => () => new Response(body, { headers: { 'Content-Type': 'text/plain' } });

    test('exactly 1 MiB reaches the code', async () => {
        const { h, logs } = withReal(textOf('a'.repeat(MIB)), [realRule('return String(response.body.length);')]);
        const res = await h.fetch('https://example.test/api/big');
        expect(await res.text()).toBe(String(MIB));
        await settle();
        expect(logs[0].note).toBe('Code (real response)');
    });

    test('one byte more passes the real response through, unchanged', async () => {
        const { h, made, logs, runs } = withReal(textOf('a'.repeat(MIB + 1)), [realRule('return "changed";')]);
        const res = await h.fetch('https://example.test/api/big');
        expect(res).toBe(made[0]);
        expect((await res.text()).length).toBe(MIB + 1);
        expect(res.headers.get('x-splicetap')).toBeNull();
        await settle();
        expect(runs).toHaveLength(0);
        expect(logs).toEqual([expect.objectContaining({ ruleId: 'real1', status: 200, note: 'Code (real response) skipped — the response is larger than 1 MiB' })]);
    });

    test('bytes, not UTF-16 units: 600,000 two-byte characters are over the cap', async () => {
        const body = 'é'.repeat(600000); // 600,000 units, 1,200,000 bytes
        const { h, made, logs } = withReal(textOf(body), [realRule('return "changed";')]);
        const res = await h.fetch('https://example.test/api/wide');
        expect(res).toBe(made[0]);
        expect(await res.text()).toBe(body);
        await settle();
        expect(logs[0].note).toMatch(/larger than 1 MiB/);
    });

    test('XHR: an over-cap body is delivered unchanged, all of it', async () => {
        const { h, logs } = withReal(textOf('b'.repeat(MIB + 10)), [realRule('return "changed";')]);
        const xhr = await xhrGet(h, 'https://example.test/api/big');
        expect(xhr.status).toBe(200);
        expect(xhr.responseText.length).toBe(MIB + 10);
        expect(xhr.getResponseHeader('x-splicetap')).toBeNull();
        expect(logs[0].note).toMatch(/larger than 1 MiB/);
    });
});

describe('P6-1: when the code does not apply, the real response passes through and the log says why', () => {
    async function passed(code, real, options) {
        const env = withReal(real || jsonReal(), [realRule(code)], options);
        const res = await env.h.fetch('https://example.test/api/p');
        await settle();
        return { ...env, res };
    }

    test('a body that is not text: unread, the code never runs', async () => {
        const png = () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'Content-Type': 'image/png' } });
        const { res, made, runs, logs } = await passed('return "changed";', png);
        expect(res).toBe(made[0]);
        expect(res.bodyUsed).toBe(false);
        expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(runs).toHaveLength(0);
        expect(logs).toEqual([expect.objectContaining({ status: 200, note: 'Code (real response) skipped — the response is not text (image/png)' })]);
    });

    test('no Content-Type is not text', async () => {
        const { logs } = await passed('return 1;', () => new Response(new Uint8Array([1, 2])));
        expect(logs[0].note).toBe('Code (real response) skipped — the response is not text (no content type)');
    });

    test('a response with no body (204) reaches the code with body ""', async () => {
        const { res, logs } = await passed('return { status: 200, body: { was: response.status, body: response.body } };',
            () => new Response(null, { status: 204 }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ was: 204, body: '' });
        expect(logs[0].note).toBe('Code (real response)');
    });

    test('an opaque response cannot be read', async () => {
        const opaque = () => {
            const response = new Response(null, { status: 200 });
            Object.defineProperty(response, 'type', { value: 'opaque' });
            return response;
        };
        const { res, made, logs } = await passed('return 1;', opaque);
        expect(res).toBe(made[0]);
        expect(logs[0].note).toMatch(/^Code \(real response\) skipped — the response is opaque/);
    });

    test('a body that fails while it is read', async () => {
        const broken = () => new Response(new ReadableStream({ start(c) { c.error(new Error('reset')); } }),
            { headers: { 'Content-Type': 'application/json' } });
        const { res, made, logs } = await passed('return 1;', broken);
        expect(res).toBe(made[0]);
        expect(logs[0].note).toBe('Code (real response) skipped — the response could not be read');
    });

    test('code that throws', async () => {
        const { res, made, logs } = await passed('throw new TypeError("boom");');
        expect(res).toBe(made[0]);
        expect((await res.json()).count).toBe(3);
        expect(res.headers.get('x-splicetap')).toBeNull();
        expect(logs).toEqual([expect.objectContaining({ ruleId: 'real1', status: 200, note: 'Code response threw: boom' })]);
    });

    test('code that returns undefined', async () => {
        const { res, made, logs } = await passed('response.json.count = 9;');
        expect(res).toBe(made[0]);
        expect((await res.json()).count).toBe(3);
        expect(logs[0].note).toBe('Code (real response) skipped — the code returned undefined');
    });

    test('code that does not parse', async () => {
        const { res, made, logs } = await passed('return {;');
        expect(res).toBe(made[0]);
        expect(logs[0].note).toBe('Code response threw: SyntaxError: the code does not parse; open the rule to fix it');
    });

    test('code responses off: the request goes out once, natively, as before', async () => {
        const { h, made, runs, logs, res } = await passed('return 1;', undefined, { settings: { allowCodeResponses: false } });
        expect(made).toHaveLength(1);
        expect(h.passthroughCalls).toHaveLength(1);
        expect(res).toBe(made[0]);
        expect(runs).toHaveLength(0);
        expect(logs[0].note).toBe('Code responses are turned off in Settings');
    });

    test('user scripts not allowed', async () => {
        const { made, res, logs } = await passed('return 1;', undefined, { userScripts: false });
        expect(made).toHaveLength(1);
        expect(res).toBe(made[0]);
        expect(logs[0].note).toMatch(/Allow User Scripts/);
    });

    test('a run that does not answer within 30 s', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
        try {
            const env = withReal(jsonReal(), [realRule('await new Promise(() => {}); return 1;')]);
            const pending = env.h.fetch('https://example.test/api/hang');
            await jest.advanceTimersByTimeAsync(29000);
            let done = false;
            pending.then(() => { done = true; });
            await jest.advanceTimersByTimeAsync(0);
            expect(done).toBe(false);
            await jest.advanceTimersByTimeAsync(1500);
            const res = await pending;
            expect(res).toBe(env.made[0]);
            expect(env.logs[0].note).toBe('Code response did not answer within 30 s');
        } finally {
            jest.useRealTimers();
        }
    });

    /** A body that sends `first` and then never ends; `state.cancelled` says whether its source was cancelled. */
    function neverEnding(type, first = 'data: one\n\n') {
        const state = { cancelled: false };
        const respond = () => new Response(new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode(first)); },
            cancel() { state.cancelled = true; }
        }), { headers: { 'Content-Type': type } });
        return { respond, state };
    }

    async function firstChunk(res) {
        const reader = res.body.getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        return new TextDecoder().decode(value);
    }

    test.each(['text/event-stream', 'Text/Event-Stream; charset=utf-8'])('a server-sent event stream (%s) passes through unread, at once', async (type) => {
        const { respond } = neverEnding(type);
        const { res, made, runs, logs } = await passed('return "changed";', respond);
        expect(res).toBe(made[0]);
        expect(res.bodyUsed).toBe(false);
        expect(await firstChunk(res)).toBe('data: one\n\n');
        expect(runs).toHaveLength(0);
        expect(logs).toEqual([expect.objectContaining({ status: 200, note: 'Code (real response) skipped — a server-sent event stream does not end' })]);
    });

    test('XHR: a server-sent event stream is delivered as it arrives, unread by the code', async () => {
        const { respond } = neverEnding('text/event-stream');
        const { h, made, runs, logs } = withReal(respond, [realRule('return "changed";')]);
        const xhr = h.newXHR();
        xhr.open('GET', 'https://example.test/api/sse');
        xhr.send();
        await settle(40);
        expect(made).toHaveLength(1);
        expect(xhr.readyState).toBe(3);
        expect(xhr.responseText).toBe('data: one\n\n');
        expect(xhr.getResponseHeader('x-splicetap')).toBeNull();
        expect(runs).toHaveLength(0);
        expect(logs[0].note).toBe('Code (real response) skipped — a server-sent event stream does not end');
        xhr.abort();
    });

    describe('a body that has not ended 30 s after its headers', () => {
        beforeEach(() => jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] }));
        afterEach(() => jest.useRealTimers());

        test('fetch: the reader is cancelled and the real response passes through as it is', async () => {
            const { respond, state } = neverEnding('application/json', '{"partial":');
            const env = withReal(respond, [realRule('return "changed";')]);
            const pending = env.h.fetch('https://example.test/api/slow');
            let done = false;
            pending.then(() => { done = true; });
            await jest.advanceTimersByTimeAsync(29900);
            expect(done).toBe(false);
            await jest.advanceTimersByTimeAsync(200);
            const res = await pending;
            expect(res).toBe(env.made[0]);
            expect(res.bodyUsed).toBe(false);
            expect(await firstChunk(res)).toBe('{"partial":');
            // Only the clone was cancelled: the page's branch still flows, so
            // the source itself is not cancelled.
            expect(state.cancelled).toBe(false);
            expect(env.runs).toHaveLength(0);
            expect(env.logs).toEqual([expect.objectContaining({ status: 200, note: 'Code (real response) skipped — the response did not finish within 30 s' })]);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('XHR: the real response is delivered, what had arrived first', async () => {
            const { respond } = neverEnding('application/json', '{"partial":');
            const env = withReal(respond, [realRule('return "changed";')]);
            const xhr = env.h.newXHR();
            xhr.open('GET', 'https://example.test/api/slow');
            xhr.send();
            await jest.advanceTimersByTimeAsync(29900);
            expect(xhr.readyState).toBe(1);
            await jest.advanceTimersByTimeAsync(200);
            expect(xhr.readyState).toBe(3);
            expect(xhr.responseText).toBe('{"partial":');
            expect(xhr.getResponseHeader('x-splicetap')).toBeNull();
            expect(env.runs).toHaveLength(0);
            expect(env.logs[0].note).toBe('Code (real response) skipped — the response did not finish within 30 s');
            xhr.abort();
        });

        test('a body that ends in time reaches the code, and leaves no timer behind', async () => {
            let close;
            const respond = () => new Response(new ReadableStream({
                start(c) {
                    c.enqueue(new TextEncoder().encode('{"slow":'));
                    close = () => { c.enqueue(new TextEncoder().encode('true}')); c.close(); };
                }
            }), { headers: { 'Content-Type': 'application/json' } });
            const env = withReal(respond, [realRule('return { got: response.json };')]);
            const pending = env.h.fetch('https://example.test/api/slow-ok');
            await jest.advanceTimersByTimeAsync(29000);
            close();
            await jest.advanceTimersByTimeAsync(0);
            const res = await pending;
            expect(await res.json()).toEqual({ got: { slow: true } });
            expect(env.logs[0].note).toBe('Code (real response)');
            expect(jest.getTimerCount()).toBe(0);
        });

        test.each([
            ['over the cap', () => new Response('x'.repeat(MIB + 1), { headers: { 'Content-Type': 'text/plain' } }), /larger than 1 MiB/],
            ['unreadable', () => new Response(new ReadableStream({ start(c) { c.error(new Error('reset')); } }), { headers: { 'Content-Type': 'application/json' } }), /could not be read/],
            ['an event stream (never read)', () => neverEnding('text/event-stream').respond(), /event stream does not end/]
        ])('%s: no timer is left behind', async (label, respond, note) => {
            const env = withReal(respond, [realRule('return "changed";')]);
            const res = await env.h.fetch('https://example.test/api/x');
            expect(res).toBe(env.made[0]);
            expect(env.logs[0].note).toMatch(note);
            expect(jest.getTimerCount()).toBe(0);
        });
    });

    test('XHR: a body that is not text is delivered as it arrives, unchanged', async () => {
        const { h, logs } = withReal(() => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'application/octet-stream' } }),
            [realRule('return "changed";')]);
        const xhr = await xhrGet(h, 'https://example.test/api/bin', (x) => { x.responseType = 'arraybuffer'; });
        expect(xhr.status).toBe(200);
        expect([...new Uint8Array(xhr.response)]).toEqual([1, 2, 3]);
        expect(xhr.getResponseHeader('x-splicetap')).toBeNull();
        expect(logs).toEqual([expect.objectContaining({ note: 'Code (real response) skipped — the response is not text (application/octet-stream)' })]);
    });

    test('XHR: code that throws delivers the real response, sent once', async () => {
        const { h, made, logs } = withReal(jsonReal(), [realRule('throw new Error("nope");')]);
        const xhr = await xhrGet(h, 'https://example.test/api/t');
        expect(made).toHaveLength(1);
        expect(JSON.parse(xhr.responseText).count).toBe(3);
        expect(xhr.getResponseHeader('x-splicetap')).toBeNull();
        expect(logs[0].note).toBe('Code response threw: nope');
    });
});

describe('P6-1: codeInput absent or "request" is the code response there was before', () => {
    test.each([['absent', undefined], ['request', 'request']])('%s: no real request, one argument', async (label, codeInput) => {
        const rule = realRule('return { n: arguments.length, r: typeof response };');
        if (codeInput === undefined) delete rule.response.codeInput;
        else rule.response.codeInput = codeInput;
        const { h, made, runs, logs } = withReal(jsonReal(), [rule]);
        const res = await h.fetch('https://example.test/api/req');
        expect(await res.json()).toEqual({ n: 1, r: 'undefined' });
        expect(res.status).toBe(200);
        expect(made).toHaveLength(0);
        expect('response' in runs[0]).toBe(false);
        await settle();
        expect(logs[0].note).toBeUndefined();
    });
});

describe('P6-1: the key names the input, everywhere', () => {
    test('runKey agrees across the registration, the bridge and the relay', () => {
        for (const code of ['return 1;', '', 'return "é";']) {
            for (const input of [undefined, 'request', 'response']) {
                const key = codeResponses.runKey(code, input);
                expect(bridgeApi.runKey(code, input)).toBe(key);
                expect(oracleApi.runKey(code, input)).toBe(key);
            }
            expect(codeResponses.runKey(code, 'request')).toBe(codeResponses.codeKey(code));
            expect(codeResponses.runKey(code, 'response')).not.toBe(codeResponses.codeKey(code));
        }
    });

    test('the entry for real-response code takes (request, response); request code is unchanged', () => {
        const request = codeResponses.codeRules([realRule('return 1;', { response: { mode: 'code', code: 'return 1;' } })])[0];
        const response = codeResponses.codeRules([realRule('return 1;')])[0];
        expect(codeResponses.codeEntry(request)).toContain('async function (request) {');
        expect(codeResponses.codeEntry(request)).not.toContain('"response"');
        expect(codeResponses.codeEntry(response)).toContain('async function (request, response) {');
        expect(codeResponses.codeEntry(response)).toMatch(/\}, "response"\);$/);
        expect(codeResponses.expectEntry([response])).toContain(JSON.stringify(['real1', codeResponses.runKey('return 1;', 'response')]));
    });

    test('request code that declares its own `response` still parses', () => {
        const rule = codeResponses.codeRules([realRule('const response = 1; return response;', { response: { mode: 'code', code: 'const response = 1; return response;' } })])[0];
        expect(() => new Function('globalThis', codeResponses.codeEntry(rule))).not.toThrow();
    });

    test('switching the input re-registers', () => {
        const before = codeResponses.codeSignature(codeResponses.codeRules([realRule('return 1;', { response: { mode: 'code', code: 'return 1;' } })]));
        const after = codeResponses.codeSignature(codeResponses.codeRules([realRule('return 1;')]));
        expect(after).not.toBe(before);
    });

    test('the relay hands the page the input\'s key', () => {
        const oracle = oracleApi.createRuleOracle(require('../src/matcher.js'), { pageHost: 'example.test' });
        oracle.setRules([realRule('return 1;')]);
        const rule = oracle.answer({ kind: 'match', url: 'https://example.test/api/x', method: 'GET', headers: {}, pageHost: 'example.test' });
        expect(rule.response.code).toBe('');
        expect(rule.response.codeInput).toBe('response');
        expect(rule.response.codeKey).toBe(oracleApi.runKey('return 1;', 'response'));
    });

    test('a page whose code was registered for the request alone reports it stale, and passes the real response through', async () => {
        const requestOnly = realRule('return 1;', { response: { mode: 'code', code: 'return 1;' } });
        const { h, made, logs } = withReal(jsonReal(), [requestOnly]);
        h.oracle.setRules([realRule('return 1;')]); // the relay has the new input; this page's user script does not
        const res = await h.fetch('https://example.test/api/x');
        expect(res).toBe(made[0]);
        await settle();
        expect(logs[0].note).toBe('This code response changed after the page loaded; reload the page to use it');
    });

    test('the bridge calls request code with one argument, response code with two', async () => {
        const doc = new EventTarget();
        const bridge = bridgeApi.install(doc, (v) => structuredClone(v));
        bridge.define('q', 'A', async function () { return arguments.length; });
        bridge.define('s', 'A', async function (request, response) { return [arguments.length, response.status]; }, 'response');
        const replies = [];
        doc.addEventListener('__splicetap_code_result__', (e) => replies.push(e.detail));
        doc.dispatchEvent(new CustomEvent('__splicetap_code_run__', { detail: { seq: 1, ruleId: 'q', key: bridgeApi.runKey('A'), request: {} } }));
        doc.dispatchEvent(new CustomEvent('__splicetap_code_run__', {
            detail: { seq: 2, ruleId: 's', key: bridgeApi.runKey('A', 'response'), request: {}, response: { status: 404 } }
        }));
        doc.dispatchEvent(new CustomEvent('__splicetap_code_run__', { detail: { seq: 3, ruleId: 's', key: bridgeApi.runKey('A'), request: {} } }));
        await settle();
        const bySeq = Object.fromEntries(replies.map((r) => [r.seq, r]));
        expect(bySeq[1]).toEqual({ seq: 1, ok: true, value: 1 });
        expect(bySeq[2]).toEqual({ seq: 2, ok: true, value: [2, 404] });
        expect(bySeq[3]).toEqual({ seq: 3, missing: true });
    });
});

describe('P6-1: EventSource connects natively at once', () => {
    function esWithReal(rules, settings = CODE_ON) {
        const built = [];
        class NativeES extends EventTarget {
            constructor(url, init) { super(); this._url = url; this._init = init; this._state = 0; built.push(this); }
            get url() { return this._url; }
            get readyState() { return this._state; }
            get withCredentials() { return !!(this._init && this._init.withCredentials); }
            close() { this._state = 2; }
            serverOpen() { this._state = 1; this.dispatchEvent(new Event('open')); }
            serverEvent(data) { this.dispatchEvent(new MessageEvent('message', { data, origin: new URL(this._url).origin })); }
        }
        for (const [name, value] of [['CONNECTING', 0], ['OPEN', 1], ['CLOSED', 2]]) {
            Object.defineProperty(NativeES, name, { value, enumerable: true });
            Object.defineProperty(NativeES.prototype, name, { value, enumerable: true });
        }
        const calls = [];
        const h = createInterceptor({ EventSource: NativeES, originalFetch: async (...args) => { calls.push(args); return new Response(''); } });
        const logs = h.collect(h.channels.log);
        const runs = h.collect('__splicetap_code_run__');
        h.syncState({ rules, settings });
        return { h, built, calls, logs, runs };
    }

    test('no fetch and no run: the native stream opens and its events reach the page, and the log says why', async () => {
        const { h, built, calls, logs, runs } = esWithReal([realRule('return "changed";')]);
        const es = new h.window.EventSource('https://example.test/api/stream', { withCredentials: true });
        const seen = [];
        es.addEventListener('open', () => seen.push('open'));
        es.addEventListener('message', (e) => seen.push(e.data));
        await settle(30);
        expect(built).toHaveLength(1);
        expect(built[0].url).toBe('https://example.test/api/stream');
        expect(built[0].withCredentials).toBe(true);
        built[0].serverOpen();
        built[0].serverEvent('one');
        built[0].serverEvent('two');
        expect(seen).toEqual(['open', 'one', 'two']);
        expect(calls).toHaveLength(0);
        expect(runs).toHaveLength(0);
        expect(logs).toEqual([expect.objectContaining({
            ruleId: 'real1', note: 'EventSource — Code (real response) skipped — an EventSource stream does not end'
        })]);
        es.close();
    });

    test('code responses off still says so, and connects natively as before', async () => {
        const { h, built, calls, logs } = esWithReal([realRule('return 1;')], { allowCodeResponses: false });
        const es = new h.window.EventSource('https://example.test/api/stream');
        await settle(30);
        expect(built).toHaveLength(1);
        expect(calls).toHaveLength(0);
        expect(logs[0].note).toBe('EventSource — Code responses are turned off in Settings');
        es.close();
    });
});

describe('P6-1: schema', () => {
    const base = (response, type = 'mock') => ({
        id: 's1', name: 'S', enabled: true, type, match: { url: '*/api/*', method: '*' },
        ...(response ? { response } : {}),
        ...(type === 'delay' ? { delayMs: 10 } : {})
    });

    test.each(['request', 'response'])('code mode accepts %s', (codeInput) => {
        expect(schema.validateRule(base({ mode: 'code', code: 'return 1;', codeInput }))).toEqual({ valid: true, errors: [] });
    });

    test('absent is still valid, so stored rules are unchanged', () => {
        expect(schema.validateRule(base({ mode: 'code', code: 'return 1;' }))).toEqual({ valid: true, errors: [] });
    });

    test.each([['real', '"real"'], ['Response', '"Response"'], ['', '""'], [5, '5'], [null, 'null'], [true, 'true'], [['response'], 'a list'], [{}, 'an object']])(
        'refuses %p with a clear message', (codeInput, shown) => {
            const verdict = schema.validateRule(base({ mode: 'code', code: 'return 1;', codeInput }));
            expect(verdict.valid).toBe(false);
            expect(verdict.errors).toEqual([`Code input must be "request" (the code receives the request) or "response" (the request and the real response), not ${shown}`]);
        });

    test.each([['static', { statusCode: 200, body: {} }], ['patch', { patch: {} }], ['no mode (static)', { statusCode: 200 }]])(
        'refuses it in %s mode', (label, rest) => {
            const mode = label.startsWith('no mode') ? undefined : label;
            const verdict = schema.validateRule(base({ ...(mode ? { mode } : {}), ...rest, codeInput: 'response' }));
            expect(verdict.valid).toBe(false);
            expect(verdict.errors).toEqual([`Code input only applies to a response in code mode, not ${mode || 'static'} mode. Remove it, or switch the response to "code".`]);
        });

    test.each(['block', 'delay', 'redirect'])('refuses it on a %s rule', (type) => {
        const rule = base({ codeInput: 'response' }, type);
        if (type === 'redirect') rule.redirect = { destination: 'https://example.test/x' };
        const verdict = schema.validateRule(rule);
        expect(verdict.valid).toBe(false);
        expect(verdict.errors).toContain(`Code input is only available on mock rules with a code response, not ${type} rules`);
    });

    test('CODE_INPUTS is exported', () => {
        expect(schema.CODE_INPUTS).toEqual(['request', 'response']);
    });
});
