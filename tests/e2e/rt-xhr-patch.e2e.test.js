/**
 * Sixth pass (real sites), lane FX-2, in a real browser: a native XHR and a
 * patched or mocked one, side by side in the same Chrome.
 *
 * Every comparison sends the same request twice: once to `/rt/native/...`,
 * which no rule matches, and once to `/rt/patched/...` (a patch rule) or
 * `/rt/mock/...` (a static mock). The harness answers both paths the same
 * (see rtEndpoint in harness.js), so any difference is the extension's.
 */

const { launch } = require('./harness');

const patchRule = {
    id: 'rt-patch', name: 'rt-patch', enabled: true, type: 'mock',
    match: { url: '*/rt/patched/*', method: '*' },
    response: { mode: 'patch', patch: { patched: true }, delay: 0, headers: {} }
};

describe('rt-xhr-patch: patched and mocked XHRs behave as native ones', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => {
        if (page && !page.isClosed()) await page.close();
        page = null;
    });

    async function open(rules) {
        await h.reset();
        const response = await h.bg({ type: 'setRules', rules });
        expect(response && response.success).toBe(true);
        page = await h.openPage('/page');
        await h.waitForRulesInPage(page, rules.map((r) => r.id));
        return page;
    }

    const pageErrors = () => h.errors.filter((e) => e.where === 'page');

    describe('RC-3/RC-4/RC-5: the re-issued request is the one XHR would send', () => {
        test('Document, stream, string, buffer and form bodies arrive as native ones do', async () => {
            await open([patchRule]);
            const out = await page.evaluate(async () => {
                const send = (path, makeBody, headers = []) => new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    x.open('POST', path);
                    for (const [k, v] of headers) x.setRequestHeader(k, v);
                    x.onloadend = () => {
                        const j = JSON.parse(x.responseText);
                        resolve({ method: j.method, contentType: j.contentType, length: j.length, body: j.body, patched: j.patched === true });
                    };
                    x.send(makeBody());
                });
                const bodies = {
                    xml: () => new DOMParser().parseFromString('<?xml version="1.0"?><r a="&amp;"><!--c--><x>é</x></r>', 'application/xml'),
                    html: () => {
                        const d = document.implementation.createHTMLDocument('t');
                        d.body.innerHTML = '<p class="a">x &amp; é</p>';
                        d.documentElement.prepend(d.createComment('c'));
                        return d;
                    },
                    svg: () => new DOMParser().parseFromString('<svg xmlns="http://www.w3.org/2000/svg"><a/></svg>', 'image/svg+xml'),
                    pageDocument: () => document,
                    stream: () => new globalThis.ReadableStream({ start(c) { c.close(); } }),
                    object: () => ({ toString: () => 'custom' }),
                    number: () => 42,
                    bytes: () => new Uint8Array([0xe9, 0, 0x41]),
                    blob: () => new Blob(['blob'], { type: 'text/x-blob' }),
                    params: () => new URLSearchParams('a=1&b=é')
                };
                const out = {};
                for (const [name, make] of Object.entries(bodies)) {
                    out[name] = {
                        native: await send('/rt/native/echo', make),
                        patched: await send('/rt/patched/echo', make)
                    };
                }
                const latin = [['Content-Type', 'text/plain; charset=ISO-8859-1']];
                out.charset = {
                    native: await send('/rt/native/echo', () => 'café', latin),
                    patched: await send('/rt/patched/echo', () => 'café', latin)
                };
                const xmlTyped = [['Content-Type', 'text/xml;charset=latin1']];
                out.xmlTyped = {
                    native: await send('/rt/native/echo', bodies.xml, xmlTyped),
                    patched: await send('/rt/patched/echo', bodies.xml, xmlTyped)
                };
                return out;
            });
            for (const [name, { native, patched }] of Object.entries(out)) {
                expect([name, patched.patched]).toEqual([name, true]);
                expect([name, patched.method, patched.contentType, patched.length, patched.body])
                    .toEqual([name, native.method, native.contentType, native.length, native.body]);
            }
            // The serialisations themselves (not '[object XMLDocument]').
            expect(out.xml.native.body).toContain('<r a="&amp;">');
            expect(out.html.native.contentType).toBe('text/html;charset=UTF-8');
            expect(out.xml.native.contentType).toBe('application/xml;charset=UTF-8');
            expect(pageErrors()).toEqual([]);
        });

        test('a header set twice is sent with both values; non-standard methods keep their case', async () => {
            await open([patchRule]);
            const out = await page.evaluate(async () => {
                const send = (method, path) => new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    x.open(method, path);
                    x.setRequestHeader('X-Dup', 'first');
                    x.setRequestHeader('x-dup', ' second\t');
                    x.onloadend = () => {
                        let j = null;
                        try { j = JSON.parse(x.responseText); } catch (e) { /* not JSON */ }
                        resolve({ status: x.status, method: j && j.method, dup: j && j.headers['x-dup'] });
                    };
                    x.send(method === 'GET' ? null : '{}');
                });
                const out = {};
                for (const method of ['GET', 'get', 'Delete', 'patch', 'PATCH']) {
                    out[method] = { native: await send(method, '/rt/native/echo'), patched: await send(method, '/rt/patched/echo') };
                }
                return out;
            });
            for (const [method, { native, patched }] of Object.entries(out)) {
                expect([method, patched]).toEqual([method, native]);
            }
            expect(out.GET.native.dup).toBe('first, second');
            // The test server refuses a lower-case 'patch' (400) as servers
            // do for an unknown method; upper-casing it would hide that.
            expect(out.patch.native.status).toBe(400);
            expect(out.get.native.method).toBe('GET');
        });
    });

    describe('RC-9: a patched XHR keeps the real reason phrase', () => {
        test('a server phrase reaches statusText unchanged', async () => {
            await open([patchRule]);
            const out = await page.evaluate(async () => {
                const get = (path) => new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    x.open('GET', path + '?type=application/json&body=%7B%22a%22%3A1%7D&reason=All%20Good');
                    x.onloadend = () => resolve({ status: x.status, statusText: x.statusText, body: x.responseText });
                    x.send();
                });
                return { native: await get('/rt/native/text'), patched: await get('/rt/patched/text') };
            });
            expect(out.native.statusText).toBe('All Good');
            expect(out.patched.statusText).toBe('All Good');
            expect(JSON.parse(out.patched.body)).toEqual({ a: 1, patched: true });
        });
    });

    describe('RC-6: charsets and overrideMimeType', () => {
        test('every case decodes (and types) as the native XHR does', async () => {
            await open([patchRule]);
            const hex = (s) => Array.from(s, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
            const allBytes = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0')).join('');
            const xml = hex('<?xml version="1.0" encoding="ISO-8859-1"?><r>\xe9</r>');
            const cases = {
                latin1: { type: 'text/plain;charset=ISO-8859-1', hex: hex('caf\xe9 \x80\x9f') },
                userDefined: { type: 'application/octet-stream', hex: allBytes, mime: 'text/plain; charset=x-user-defined' },
                overrideUtf8: { type: 'text/plain;charset=latin1', hex: hex('caf\xe9'), mime: 'text/x;charset=utf-8' },
                overrideBare: { type: 'text/plain;charset=latin1', hex: hex('caf\xe9'), mime: 'text/plain' },
                overrideBogus: { type: 'text/plain;charset=latin1', hex: hex('caf\xe9'), mime: 'text/plain;charset=bogus' },
                quoted: { type: 'text/plain;charset="ISO-8859-1"', hex: hex('caf\xe9') },
                spaced: { type: 'text/plain; charset = latin1', hex: hex('caf\xe9') },
                bom: { type: 'text/plain;charset=latin1', hex: 'efbbbf63c3a9' },
                utf16Bom: { type: 'text/plain;charset=utf-8', hex: 'fffe63006100' },
                xmlDecl: { type: 'application/xml', hex: xml },
                xmlDeclText: { type: 'application/xml', hex: xml, rt: 'text' },
                blob: { type: 'Text/Plain; Charset=latin1', hex: '6162', rt: 'blob' },
                blobOverride: { type: 'text/plain', hex: '6162', rt: 'blob', mime: 'Application/X-Thing; A=B' },
                jsonLatin1: { type: 'application/json; charset=ISO-8859-1', hex: hex('{"v":"caf\xe9"}') },
                jsonLatin1Json: { type: 'application/json; charset=ISO-8859-1', hex: hex('{"v":"caf\xe9"}'), rt: 'json' }
            };
            const out = await page.evaluate(async (cases) => {
                const codes = (t) => Array.from(t, (c) => c.charCodeAt(0).toString(16)).join(' ');
                const get = (path, c) => new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    x.open('GET', path + '?' + new URLSearchParams({ type: c.type, hex: c.hex }));
                    if (c.mime) x.overrideMimeType(c.mime);
                    if (c.rt) x.responseType = c.rt;
                    x.onloadend = () => {
                        if (c.rt === 'blob') resolve({ type: x.response.type, size: x.response.size });
                        else if (c.rt === 'json') resolve({ v: x.response && x.response.v });
                        else if (/json/.test(c.type)) resolve({ v: JSON.parse(x.responseText).v });
                        else resolve({ text: codes(x.responseText) });
                    };
                    x.send();
                });
                const o = {};
                for (const [name, c] of Object.entries(cases)) {
                    o[name] = { native: await get('/rt/native/bytes', c), patched: await get('/rt/patched/bytes', c) };
                }
                return o;
            }, cases);
            for (const [name, { native, patched }] of Object.entries(out)) {
                expect([name, patched]).toEqual([name, native]);
            }
            expect(out.latin1.native.text).toBe('63 61 66 e9 20 20ac 178');
            expect(out.userDefined.native.text).toContain('7f f780 f781');
            expect(out.jsonLatin1.native.v).toBe('café');
        });
    });

    test('the page logged no errors across the suite', () => {
        expect(h.allErrors.filter((e) => e.where === 'page')).toEqual([]);
    });
});
