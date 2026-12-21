/**
 * Sixth pass (real sites), lane FX-2: JSON patch semantics.
 *
 * RC-11: a patch rule reparsed and restringified the whole body, so members
 * it never touched changed: 12345678901234567890 became 12345678901234567000,
 * 1e400 became null and -0 became 0. jsonMergePatchText applies the merge to
 * the text and keeps every untouched byte. Both response patches (fetch and
 * XHR) and request-body patches go through it.
 *
 * RC-10: a patch never applied to JSON served as text/json, which the WHATWG
 * MIME Sniffing standard counts as a JSON MIME type.
 */

const { jsonMergePatch, jsonMergePatchText, isJsonMimeEssence } = require('../src/patch.js');
const { createInterceptor } = require('./helpers/injected-harness');

const nullProto = (value) => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(nullProto);
    const out = Object.create(null);
    for (const key of Object.keys(value)) out[key] = nullProto(value[key]);
    return out;
};

describe('RC-11: jsonMergePatchText keeps what the patch does not touch', () => {
    test('untouched numbers keep their source text: big integers, 1e400, -0', () => {
        const text = '{"id":12345678901234567890,"exp":1e400,"neg0":-0,"price":1.50,"keep":"x"}';
        const out = jsonMergePatchText(text, nullProto({ keep: 'y' }));
        expect(out).toBe('{"id":12345678901234567890,"exp":1e400,"neg0":-0,"price":1.50,"keep":"y"}');
    });

    test('formatting, key order and escapes outside the patch are kept byte for byte', () => {
        const text = '{\n  "b": 1,\n  "2": "two",\n  "s": "\\u00e9\\/",\n  "nested": { "x": [1, 2.0, 3e2], "y": true }\n}\n';
        const out = jsonMergePatchText(text, nullProto({ nested: { y: false } }));
        expect(out).toBe('{\n  "b": 1,\n  "2": "two",\n  "s": "\\u00e9\\/",\n  "nested": { "x": [1, 2.0, 3e2], "y": false }\n}\n');
    });

    test('null deletes a member wherever it sits, with its separator', () => {
        const text = '{ "a": 1, "b": 2, "c": 3 }';
        expect(jsonMergePatchText(text, nullProto({ a: null }))).toBe('{ "b": 2, "c": 3 }');
        expect(jsonMergePatchText(text, nullProto({ b: null }))).toBe('{ "a": 1, "c": 3 }');
        expect(jsonMergePatchText(text, nullProto({ c: null }))).toBe('{ "a": 1, "b": 2 }');
        expect(jsonMergePatchText(text, nullProto({ a: null, b: null, c: null }))).toBe('{}');
        expect(jsonMergePatchText(text, nullProto({ missing: null }))).toBe(text);
    });

    test('new members are appended; a nested object patch creates or merges', () => {
        expect(jsonMergePatchText('{"a":1}', nullProto({ b: { c: 2, d: null } }))).toBe('{"a":1,"b":{"c":2}}');
        expect(jsonMergePatchText('{}', nullProto({ b: 1 }))).toBe('{"b":1}');
        expect(jsonMergePatchText('{"a":{"keep":9007199254740993,"x":1}}', nullProto({ a: { x: 2 } })))
            .toBe('{"a":{"keep":9007199254740993,"x":2}}');
        // A nested object patch on a scalar replaces it with the merged object (RFC 7386).
        expect(jsonMergePatchText('{"a":5}', nullProto({ a: { b: 1, c: null } }))).toBe('{"a":{"b":1}}');
        // Arrays replace whole.
        expect(jsonMergePatchText('{"a":[1,2,3]}', nullProto({ a: [4] }))).toBe('{"a":[4]}');
    });

    test('a key written with escapes is the same key', () => {
        expect(jsonMergePatchText('{"\\u0061":1,"b":2}', nullProto({ a: 3 }))).toBe('{"\\u0061":3,"b":2}');
    });

    test('a duplicate key is patched where JSON.parse reads it (the last), and null removes every copy', () => {
        const text = '{"a":1,"b":2,"a":3}';
        const set = jsonMergePatchText(text, nullProto({ a: 4 }));
        expect(JSON.parse(set)).toEqual({ a: 4, b: 2 });
        expect(jsonMergePatchText(text, nullProto({ a: null }))).toBe('{"b":2}');
    });

    test('__proto__ is an ordinary key', () => {
        const patch = Object.create(null);
        patch.__proto__ = { x: 1 };
        const out = jsonMergePatchText('{"__proto__":{"y":2},"z":1}', patch);
        expect(out).toBe('{"__proto__":{"y":2,"x":1},"z":1}');
    });

    test('the root cases follow jsonMergePatch (PER-19)', () => {
        expect(jsonMergePatchText('[1,2]', nullProto({ a: 1 }))).toBe('[1,2]');
        expect(jsonMergePatchText(' 12345678901234567890 ', nullProto({ a: 1 }))).toBe(' 12345678901234567890 ');
        expect(jsonMergePatchText('null', nullProto({ a: 1, b: null }))).toBe('{"a":1}');
        expect(jsonMergePatchText('{"a":1}', nullProto({}))).toBe('{"a":1}');
        expect(jsonMergePatchText('{"a":1}', 'replaced')).toBe('"replaced"');
        expect(jsonMergePatchText('{"a":1}', nullProto([1, 2]))).toBe('[1,2]');
        expect(jsonMergePatchText('{"a":1}', null)).toBe('null');
    });

    test('invalid JSON throws exactly where JSON.parse does', () => {
        for (const bad of ['', '{', '{"a":1,}', "{'a':1}", '{"a":01}', '[1,]', 'NaN', '{"a":1} x', '﻿{}']) {
            expect(() => JSON.parse(bad)).toThrow(SyntaxError);
            expect(() => jsonMergePatchText(bad, nullProto({ a: 2 }))).toThrow(SyntaxError);
        }
    });

    test('agrees with jsonMergePatch on random documents and patches', () => {
        let seed = 7;
        const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
        const pick = (list) => list[Math.floor(rand() * list.length)];
        const keys = ['a', 'b', 'c', 'd', 'é', 'k"q', '0', '10'];
        const scalar = () => pick([0, -1, 2.5, 'x', 's\n"', true, false, null]);
        const value = (depth) => {
            const r = rand();
            if (depth > 2 || r < 0.45) return scalar();
            if (r < 0.6) return [scalar(), scalar()];
            const o = {};
            const n = Math.floor(rand() * 4);
            for (let i = 0; i < n; i++) o[pick(keys)] = value(depth + 1);
            return o;
        };
        const patchValue = (depth) => {
            const r = rand();
            if (r < 0.25) return null;
            if (depth > 2 || r < 0.6) return scalar();
            const o = {};
            const n = 1 + Math.floor(rand() * 3);
            for (let i = 0; i < n; i++) o[pick(keys)] = patchValue(depth + 1);
            return o;
        };
        const spaced = (v) => JSON.stringify(v, null, pick([0, 1, 2, '\t']));
        for (let round = 0; round < 500; round++) {
            const doc = value(0);
            const root = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : { root: doc };
            const patch = {};
            const n = 1 + Math.floor(rand() * 3);
            for (let i = 0; i < n; i++) patch[pick(keys)] = patchValue(1);
            const text = spaced(root);
            const viaText = JSON.parse(jsonMergePatchText(text, nullProto(patch)));
            const viaValues = JSON.parse(JSON.stringify(jsonMergePatch(JSON.parse(text), nullProto(patch))));
            expect(viaText).toEqual(viaValues);
        }
    });

    test('a 1 MB body is patched quickly, and only the patched member changes', () => {
        const items = [];
        for (let i = 0; i < 13000; i++) items.push(`{"id":${10000000000000000000 + i},"name":"item ${i}","tags":["a","b\\"c"],"score":${i}.10}`);
        const text = `{"items":[${items.join(',')}],"meta":{"page":1,"big":123456789012345678901234567890}}`;
        expect(text.length).toBeGreaterThan(1000000);
        const started = process.hrtime.bigint();
        const out = jsonMergePatchText(text, nullProto({ meta: { page: 2 } }));
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        expect(out).toBe(text.replace('"page":1', '"page":2'));
        expect(ms).toBeLessThan(500);
    });

    test('a page hooking String.prototype and Object.prototype sees neither the text nor the patch', () => {
        const seen = [];
        const saved = {};
        const methods = ['slice', 'indexOf', 'charCodeAt', 'substring', 'concat'];
        for (const name of methods) {
            saved[name] = String.prototype[name];
            String.prototype[name] = function hooked(...args) { seen.push(String(this)); return saved[name].apply(this, args); };
        }
        Object.defineProperty(Object.prototype, '0', { configurable: true, set(v) { seen.push(v); } });
        let out;
        try {
            out = jsonMergePatchText('{"a":1,"secret":"T0P"}', nullProto({ b: 'ZQ7-PATCH' }));
        } finally {
            for (const name of methods) String.prototype[name] = saved[name];
            delete Object.prototype['0'];
        }
        expect(out).toBe('{"a":1,"secret":"T0P","b":"ZQ7-PATCH"}');
        expect(seen.filter((v) => /T0P|ZQ7/.test(String(v)))).toEqual([]);
    });
});

describe('RC-10: JSON MIME types per the WHATWG MIME Sniffing standard', () => {
    test('application/json, text/json and +json subtypes, nothing else', () => {
        for (const yes of ['application/json', 'text/json', 'application/ld+json', 'application/vnd.api+json', 'text/x+json']) {
            expect(isJsonMimeEssence(yes)).toBe(true);
        }
        for (const no of ['', 'json', '+json', '/json', 'text/plain', 'application/jsonp', 'application/json5',
            'text/javascript', 'application/+json/x', 'application/x-json', 'application/ json']) {
            expect(isJsonMimeEssence(no)).toBe(false);
        }
    });
});

describe('RC-10 / RC-11 through the interceptor', () => {
    const patchRule = (patch, extra = {}) => ({
        id: 'p1',
        name: 'Patch',
        enabled: true,
        type: 'mock',
        match: { url: '*/api/*', method: '*' },
        response: { mode: 'patch', patch, delay: 0, headers: {} },
        ...extra
    });
    const realBody = '{"id":12345678901234567890,"exp":1e400,"neg0":-0,"lane":"real"}';
    const expected = '{"id":12345678901234567890,"exp":1e400,"neg0":-0,"lane":"patched"}';

    function harness(contentType) {
        const respond = () => ({ status: 200, statusText: 'OK', headers: { 'Content-Type': contentType }, body: realBody });
        const h = createInterceptor({
            originalFetch: async () => new Response(realBody, { status: 200, headers: { 'Content-Type': contentType } }),
            xhrResponder: async () => respond()
        });
        h.syncState({ rules: [patchRule({ lane: 'patched' })] });
        return h;
    }

    function xhrText(h, url) {
        return new Promise((resolve, reject) => {
            const xhr = h.newXHR();
            xhr.addEventListener('loadend', () => resolve(xhr.responseText));
            xhr.addEventListener('error', () => reject(new Error('error')));
            xhr.open('GET', url);
            xhr.send();
        });
    }

    test('fetch: the patched body keeps untouched numbers', async () => {
        const h = harness('application/json');
        const response = await h.fetch('https://example.test/api/n');
        expect(await response.text()).toBe(expected);
    });

    test('XHR: the patched body keeps untouched numbers', async () => {
        const h = harness('application/json');
        expect(await xhrText(h, 'https://example.test/api/n')).toBe(expected);
    });

    test('fetch and XHR patch a text/json response (parameters and letter case ignored)', async () => {
        const h = harness('Text/JSON; charset=utf-8');
        const response = await h.fetch('https://example.test/api/t');
        expect(response.headers.get('x-splicetap')).toBe('true');
        expect(await response.text()).toBe(expected);
        expect(await xhrText(h, 'https://example.test/api/t')).toBe(expected);
    });

    test('a request-body patch keeps untouched numbers too', async () => {
        const seen = [];
        const h = createInterceptor({
            originalFetch: async (url, init) => { seen.push(init && init.body); return new Response('{}', { headers: { 'Content-Type': 'application/json' } }); }
        });
        h.syncState({ rules: [{
            id: 'rb', name: 'Body', enabled: true, type: 'requestBody',
            match: { url: '*/api/*', method: '*' },
            requestBody: { mode: 'patch', patch: { lane: 'patched' } }
        }] });
        await h.fetch('https://example.test/api/b', { method: 'POST', body: realBody, headers: { 'Content-Type': 'application/json' } });
        expect(seen[0]).toBe(expected);
    });

    test('invalid JSON is still left alone, with the reason logged', async () => {
        const h = createInterceptor({
            originalFetch: async () => new Response('{"a":1,}', { status: 200, headers: { 'Content-Type': 'application/json' } })
        });
        h.syncState({ rules: [patchRule({ lane: 'patched' })] });
        const logged = h.collect(h.channels.log);
        const response = await h.fetch('https://example.test/api/bad');
        expect(await response.text()).toBe('{"a":1,}');
        expect(logged[0].note).toMatch(/not valid JSON/);
    });
});
