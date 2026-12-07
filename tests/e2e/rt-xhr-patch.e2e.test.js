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

    describe('RC-7: progress and readystatechange events', () => {
        const mockRule = {
            id: 'rt-mock', name: 'rt-mock', enabled: true, type: 'mock',
            match: { url: '*/rt/mock/*', method: '*' },
            response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: '{"a":"é"}', delay: 0 }
        };

        /** In the page: run one XHR and return its event log (as tests/rt-xhr-patch.test.js records it). */
        async function eventLogs(requests) {
            return page.evaluate(async (requests) => {
                const run = ({ method = 'GET', url, body }) => new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    const log = [];
                    x.addEventListener('readystatechange', () => log.push('rs:' + x.readyState));
                    for (const type of ['progress', 'load', 'loadend']) {
                        x.addEventListener(type, (e) => log.push(`${type}:${x.readyState}[${e.loaded}/${e.total}${e.lengthComputable ? ',c' : ''}]`));
                    }
                    x.upload.addEventListener('loadstart', (e) => log.push('u.loadstart:' + e.total));
                    x.addEventListener('loadend', () => setTimeout(() => resolve(log), 0));
                    x.open(method, url);
                    if (body === 'formdata') {
                        const fd = new FormData();
                        fd.append('na"me\nx', 'line1\nline2\rline3\r\n');
                        fd.append('f', new globalThis.File(['abc'], 'fi"le\n.txt'));
                        fd.append('é', '\ud800');
                        x.send(fd);
                    } else {
                        x.send(body || null);
                    }
                });
                const out = {};
                for (const [name, pair] of Object.entries(requests)) {
                    out[name] = { native: await run(pair.native), other: await run(pair.other) };
                }
                return out;
            }, requests);
        }

        test('patched and mocked responses fire the events a native one fires', async () => {
            await open([patchRule, mockRule]);
            const both = (path, extra = {}) => ({ native: { url: '/rt/native/' + path, ...extra }, other: { url: '/rt/patched/' + path, ...extra } });
            const out = await eventLogs({
                drip: both('drip?chunks=3&size=2000&gap=200&length=1'),
                dripNoLength: both('drip?chunks=3&size=2000&gap=200'),
                noContent: both('status?code=204'),
                head: both('text?type=text/plain&body=hello', { method: 'HEAD' }),
                json: both('text?type=application/json&body=' + encodeURIComponent('{"a":"é"}')),
                mock: {
                    native: { url: '/rt/native/text?type=application/json&body=' + encodeURIComponent('{"a":"é"}') },
                    other: { url: '/rt/mock/json' }
                },
                formUpload: {
                    native: { method: 'POST', url: '/rt/native/echo', body: 'formdata' },
                    other: { method: 'POST', url: '/rt/mock/echo', body: 'formdata' }
                }
            });
            for (const name of ['drip', 'dripNoLength', 'noContent', 'head', 'mock']) {
                expect([name, out[name].other]).toEqual([name, out[name].native]);
            }
            // A patched JSON body is longer than the real one: same events, its own size.
            const shape = (log) => log.map((e) => e.replace(/\[\d+\/\d+/, '[n/n'));
            expect(shape(out.json.other)).toEqual(shape(out.json.native));
            expect(out.formUpload.other[1]).toBe(out.formUpload.native[1]);
            expect(out.drip.native.filter((e) => e === 'rs:3')).toHaveLength(3);
            expect(out.noContent.native).not.toContain('rs:3');
        });

        test('a gzip body has no computable total, natively and patched', async () => {
            await open([patchRule]);
            const out = await eventLogs({ gzip: { native: { url: '/rt/native/gzip?size=50000' }, other: { url: '/rt/patched/gzip?size=50000' } } });
            const finals = (log) => log.filter((e) => /^load:/.test(e));
            expect(finals(out.gzip.other)).toEqual(finals(out.gzip.native));
            expect(finals(out.gzip.native)).toEqual(['load:4[50000/0]']);
            expect(out.gzip.other.filter((e) => e.startsWith('progress') && /,c\]$/.test(e))).toEqual([]);
        });
    });

    describe('RC-8: a response document has the response URL', () => {
        test('URL, documentURI and baseURI of responseXML and a document response, as native', async () => {
            await open([
                patchRule,
                {
                    id: 'rt-mock', name: 'rt-mock', enabled: true, type: 'mock', match: { url: '*/rt/mock/*', method: '*' },
                    response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/xml' }, body: '<r><a/></r>', delay: 0 }
                }
            ]);
            const out = await page.evaluate(async () => {
                const xml = '?type=application/xml&body=' + encodeURIComponent('<r><a/></r>');
                const html = '?type=text/html&body=' + encodeURIComponent('<html><head><base href="/other/"></head><body><a id="l" href="rel">x</a></body></html>');
                const get = (path, responseType) => new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    x.open('GET', path);
                    if (responseType) x.responseType = responseType;
                    x.onloadend = () => {
                        const d = responseType === 'document' ? x.response : x.responseXML;
                        resolve({
                            responseURL: x.responseURL,
                            url: d.URL,
                            documentURI: d.documentURI,
                            base: d.baseURI,
                            childBase: d.documentElement.baseURI
                        });
                    };
                    x.send();
                });
                return {
                    xml: { native: await get('/rt/native/text' + xml), patched: await get('/rt/patched/text' + xml), mocked: await get('/rt/mock/doc.xml') },
                    redirected: {
                        native: await get('/rt/native/redirect?to=' + encodeURIComponent('/rt/native/text' + xml)),
                        patched: await get('/rt/patched/redirect?to=' + encodeURIComponent('/rt/native/text' + xml))
                    },
                    html: { native: await get('/rt/native/text' + html, 'document'), patched: await get('/rt/patched/text' + html, 'document') },
                    pageUrl: document.URL,
                    getter: Object.getOwnPropertyDescriptor(globalThis.Document.prototype, 'URL').get.toString()
                };
            });
            for (const name of ['xml', 'redirected']) {
                for (const [kind, r] of Object.entries(out[name])) {
                    expect([name, kind, r.url, r.documentURI, r.base, r.childBase])
                        .toEqual([name, kind, r.responseURL, r.responseURL, r.responseURL, r.responseURL]);
                }
            }
            expect(out.redirected.patched.url).toMatch(/\/rt\/native\/text\?/);
            const origin = new URL(h.baseUrl).origin;
            for (const [kind, r] of Object.entries(out.html)) {
                expect([kind, r.url, r.base]).toEqual([kind, r.responseURL, origin + '/other/']);
            }
            expect(out.pageUrl).toBe(h.baseUrl + '/page');
            expect(out.getter).toBe('function get URL() { [native code] }');
        });
    });

    describe('RC-12: no own state on patched or mocked objects', () => {
        test('Object.keys and JSON.stringify of an XHR, and own names of a Response, match native ones', async () => {
            await open([
                patchRule,
                {
                    id: 'rt-mock', name: 'rt-mock', enabled: true, type: 'mock', match: { url: '*/rt/mock/*', method: '*' },
                    response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/xml' }, body: '<r/>', delay: 0 }
                },
                { id: 'rt-delay', name: 'rt-delay', enabled: true, type: 'delay', delayMs: 50, match: { url: '*/rt/delayed/*', method: '*' } }
            ]);
            const out = await page.evaluate(async () => {
                const xhr = (path, timeout) => new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    x.open('GET', path);
                    if (timeout) x.timeout = timeout;
                    x.onloadend = () => {
                        void x.responseXML;
                        resolve({ keys: Object.keys(x), json: JSON.stringify(x), assigned: Object.keys(Object.assign({}, x)) });
                    };
                    x.send();
                });
                const response = async (path) => {
                    const r = await fetch(path);
                    return { own: Object.getOwnPropertyNames(r), cloneOwn: Object.getOwnPropertyNames(r.clone()), url: r.url };
                };
                return {
                    native: await xhr('/rt/native/text?type=application/json&body=%7B%7D'),
                    patched: await xhr('/rt/patched/text?type=application/json&body=%7B%7D'),
                    mocked: await xhr('/rt/mock/doc'),
                    delayed: await xhr('/rt/delayed/text?body=x', 5000),
                    nativeResponse: await response('/rt/native/text?body=x'),
                    mockedResponse: await response('/rt/mock/doc')
                };
            });
            for (const name of ['patched', 'mocked', 'delayed']) {
                expect([name, out[name]]).toEqual([name, out.native]);
            }
            expect(out.native).toEqual({ keys: [], json: '{}', assigned: [] });
            expect(out.mockedResponse.own).toEqual(out.nativeResponse.own);
            expect(out.mockedResponse.cloneOwn).toEqual([]);
            expect(out.mockedResponse.url).toMatch(/\/rt\/mock\/doc$/);
        });
    });

    describe('RC-13: a body-less mocked response has an empty stream', () => {
        test('204, 304 and HEAD: mocked as native', async () => {
            const statusMock = (id, url, statusCode) => ({
                id, name: id, enabled: true, type: 'mock', match: { url, method: '*' },
                response: { mode: 'static', statusCode, headers: { 'Content-Type': 'text/plain' }, body: 'ignored', delay: 0 }
            });
            await open([statusMock('m204', '*/rt/mock/s204*', 204), statusMock('m304', '*/rt/mock/s304*', 304), statusMock('mhead', '*/rt/mock/head*', 200)]);
            const out = await page.evaluate(async () => {
                const probe = async (path, method = 'GET') => {
                    const r = await fetch(path, { method });
                    let read;
                    try {
                        read = await r.body.getReader().read();
                    } catch (e) {
                        read = e.name;
                    }
                    return { status: r.status, bodyNull: r.body === null, read: JSON.stringify(read) };
                };
                return {
                    s204: { native: await probe('/rt/native/status?code=204'), mocked: await probe('/rt/mock/s204') },
                    s304: { native: await probe('/rt/native/status?code=304'), mocked: await probe('/rt/mock/s304') },
                    head: { native: await probe('/rt/native/status?code=200', 'HEAD'), mocked: await probe('/rt/mock/head', 'HEAD') }
                };
            });
            for (const [name, { native, mocked }] of Object.entries(out)) {
                expect([name, mocked]).toEqual([name, native]);
            }
            expect(out.s204.native).toEqual({ status: 204, bodyNull: false, read: '{"done":true}' });
        });
    });

    test('the page logged no errors across the suite', () => {
        expect(h.allErrors.filter((e) => e.where === 'page')).toEqual([]);
    });
});
