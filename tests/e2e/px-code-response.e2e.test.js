/* global EventSource */
/**
 * P6-1, in a real browser: a code response that receives the REAL response
 * (response.codeInput 'response'). The request reaches the harness's local
 * server first; the code sees its status, headers and JSON and returns what
 * changes. A body that is not text, an event stream or over 1 MiB, and
 * code that throws, pass the real response through unchanged; an
 * EventSource connects natively at once. Without codeInput a code rule
 * behaves as before: no request leaves. Then the editor's "Code receives"
 * control, in both hosts, and axe on the options host.
 *
 * Code responses run as user scripts (SWS-4): the harness allows user
 * scripts at launch, and each suite turns "Allow code responses" on, as the
 * existing code-response suites do.
 */

const { launch, pageFetch, pageXHR, waitFor, sleep, auditA11y } = require('./harness');
const ed = require('./editor-driver');

const realRule = (id, url, code, response = {}) => ({
    id, name: id, enabled: true, type: 'mock', match: { url, method: '*' },
    response: { mode: 'code', codeInput: 'response', code, statusCode: 200, delay: 0, headers: {}, ...response }
});
const control = {
    id: 'control', name: 'control', enabled: true, type: 'mock', match: { url: '*/api/control*', method: '*' },
    response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { control: true }, delay: 0 }
};

describe('P6-1: code on the real response, fetch and XHR', () => {
    let h;
    let page;
    let baseSettings;

    beforeAll(async () => {
        h = await launch();
        baseSettings = (await h.bg({ type: 'getRules' })).settings;
    });
    afterAll(async () => {
        if (h) {
            await h.bg({ type: 'settingsUpdated', settings: baseSettings });
            await h.close();
        }
    });
    afterEach(async () => {
        if (page && !page.isClosed()) await page.close();
        page = null;
    });

    async function setRules(rules) {
        await h.reset();
        const settings = await h.bg({ type: 'settingsUpdated', settings: { ...baseSettings, allowCodeResponses: true } });
        expect(settings && settings.success).toBe(true);
        expect((await h.bg({ type: 'setRules', rules: [control, ...rules] })).success).toBe(true);
        await waitFor(async () => (await h.bg({ type: 'getCodeResponsesStatus' })).registered === rules.filter((r) => r.response.mode === 'code').length,
            { label: 'the code rules registered' });
        page = await h.openPage();
        await waitFor(async () => (await pageFetch(page, '/api/control')).marker === 'true', { label: 'rules on the page' });
        await h.waitForRulesInPage(page, rules.map((r) => r.id));
    }

    async function logFor(ruleId, count = 1) {
        return waitFor(async () => {
            const { entries } = await h.bg({ type: 'getInterceptionLog' });
            const mine = entries.filter((e) => e.ruleId === ruleId);
            return mine.length >= count ? mine : null;
        }, { label: `log entries for ${ruleId}` });
    }

    const reached = (path) => h.requests.filter((r) => r.path === path).length;
    const pageErrors = () => h.errors.filter((e) => e.where === 'page');

    const SEES = 'return { seen: { status: response.status, statusText: response.statusText, origin: response.headers["x-origin-server"], '
        + 'type: response.headers["content-type"], json: response.json, url: response.url, hasUpper: Object.keys(response.headers).some((k) => k !== k.toLowerCase()) }, '
        + 'method: request.method };';

    test('fetch: the code gets the real status, headers and JSON; the page gets its answer with the real headers', async () => {
        await setRules([realRule('sees', '*/api/real-sees*', SEES)]);
        const res = await pageFetch(page, '/api/real-sees?x=1', { method: 'POST', body: '{}' });
        expect(res.status).toBe(200);
        expect(res.marker).toBe('true');
        expect(res.originHeader).toBe('yes');
        expect(res.body.method).toBe('POST');
        expect(res.body.seen).toEqual({
            status: 200, statusText: 'OK', origin: 'yes', type: 'application/json',
            json: { real: true, id: 1, name: 'real', keep: true, path: '/api/real-sees' },
            url: `${h.baseUrl}/api/real-sees?x=1`, hasUpper: false
        });
        expect(res.url).toBe(`${h.baseUrl}/api/real-sees?x=1`);
        expect(reached('/api/real-sees')).toBe(1);
        const [entry] = await logFor('sees');
        expect(entry).toEqual(expect.objectContaining({ ruleType: 'mock', status: 200, note: 'Code (real response)' }));
        expect(pageErrors()).toEqual([]);
    });

    test('XHR: the same, through the re-issued request', async () => {
        await setRules([realRule('sees-xhr', '*/api/real-xhr*', SEES)]);
        const res = await pageXHR(page, '/api/real-xhr', { method: 'PUT', body: '{"a":1}', headers: { 'Content-Type': 'application/json' } });
        expect(res.outcome).toBe('load');
        expect(res.status).toBe(200);
        expect(res.marker).toBe('true');
        expect(res.loads).toBe(1);
        expect(res.body.method).toBe('PUT');
        expect(res.body.seen.json).toEqual({ real: true, id: 1, name: 'real', keep: true, path: '/api/real-xhr' });
        expect(res.body.seen.origin).toBe('yes');
        expect(reached('/api/real-xhr')).toBe(1);
        const [entry] = await logFor('sees-xhr');
        expect(entry.note).toBe('Code (real response)');
        expect(pageErrors()).toEqual([]);
    });

    test('a transformed body, for fetch and XHR, with the real Content-Type and no stale length', async () => {
        await setRules([realRule('transform', '*/api/real-transform*',
            'return { ...response.json, name: response.json.name.toUpperCase(), added: true };')]);
        const want = { real: true, id: 1, name: 'REAL', keep: true, path: '/api/real-transform', added: true };
        const res = await pageFetch(page, '/api/real-transform');
        expect(res.body).toEqual(want);
        expect(res.contentType).toBe('application/json');
        // The real Content-Length described the real bytes, so it is dropped.
        const length = await page.evaluate(async () => (await fetch('/api/real-transform')).headers.get('content-length'));
        expect(length).toBeNull();
        const xhr = await pageXHR(page, '/api/real-transform');
        expect(xhr.body).toEqual(want);
        expect(xhr.marker).toBe('true');
    });

    test('an overridden status keeps the real body and headers, for fetch and XHR', async () => {
        await setRules([realRule('status', '*/api/real-status*', 'return { status: 503 };')]);
        const res = await pageFetch(page, '/api/real-status');
        expect(res.status).toBe(503);
        expect(res.statusText).toBe('Service Unavailable');
        expect(res.body).toEqual({ real: true, id: 1, name: 'real', keep: true, path: '/api/real-status' });
        expect(res.originHeader).toBe('yes');
        expect(res.marker).toBe('true');
        const xhr = await pageXHR(page, '/api/real-status');
        expect(xhr.status).toBe(503);
        expect(xhr.statusText).toBe('Service Unavailable');
        expect(xhr.body.path).toBe('/api/real-status');
        const entries = await logFor('status', 2);
        expect(entries.map((e) => [e.status, e.note])).toEqual([[503, 'Code (real response)'], [503, 'Code (real response)']]);
    });

    test('XHR decodes by the response charset, fetch as UTF-8, as each does natively', async () => {
        await setRules([realRule('charset', '*/rt/latin/*', 'return response.body;')]);
        const url = '/rt/latin/bytes?type=' + encodeURIComponent('text/plain; charset=iso-8859-1') + '&hex=636166e9';
        const res = await pageFetch(page, url);
        expect(res.body).toBe('caf�');
        const xhr = await pageXHR(page, url);
        expect(xhr.body).toBe('café');
    });

    test('a streamed response is read to its end before the code runs', async () => {
        await setRules([realRule('stream', '*/rt/stream/*', 'return { length: response.body.length };')]);
        const started = Date.now();
        const res = await pageFetch(page, '/rt/stream/drip?chunks=4&size=1000&gap=150&type=text/plain');
        expect(res.body).toEqual({ length: 4000 });
        expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    });

    test('a body that is not text passes through unchanged and unread', async () => {
        await setRules([realRule('binary', '*/assets/pixel.png*', 'return "changed";')]);
        const res = await page.evaluate(async () => {
            const r = await fetch('/assets/pixel.png');
            const bytes = new Uint8Array(await r.arrayBuffer());
            return { status: r.status, marker: r.headers.get('x-splicetap'), type: r.headers.get('content-type'), first: Array.from(bytes.slice(0, 4)), length: bytes.length };
        });
        expect(res).toEqual({ status: 200, marker: null, type: 'image/png', first: [0x89, 0x50, 0x4e, 0x47], length: 68 });
        const xhr = await page.evaluate(() => new Promise((resolve) => {
            const x = new XMLHttpRequest();
            x.responseType = 'arraybuffer';
            x.onloadend = () => resolve({ status: x.status, marker: x.getResponseHeader('x-splicetap'), length: x.response.byteLength });
            x.open('GET', '/assets/pixel.png');
            x.send();
        }));
        expect(xhr).toEqual({ status: 200, marker: null, length: 68 });
        const entries = await logFor('binary', 2);
        for (const entry of entries) {
            expect(entry.note).toBe('Code (real response) skipped — the response is not text (image/png)');
            expect(entry.status).toBe(200);
        }
        expect(reached('/assets/pixel.png')).toBe(2); // once each, never re-sent
    });

    test('a body over 1 MiB passes through unchanged', async () => {
        await setRules([realRule('big', '*/rt/big/*', 'return "changed";')]);
        const url = '/rt/big/drip?chunks=2&size=600000&gap=0&type=text/plain&length=1';
        const res = await page.evaluate(async (u) => {
            const r = await fetch(u);
            const text = await r.text();
            return { marker: r.headers.get('x-splicetap'), length: text.length, length2: r.headers.get('content-length') };
        }, url);
        expect(res).toEqual({ marker: null, length: 1200000, length2: '1200000' });
        const xhr = await page.evaluate((u) => new Promise((resolve) => {
            const x = new XMLHttpRequest();
            x.onloadend = () => resolve({ status: x.status, marker: x.getResponseHeader('x-splicetap'), length: x.responseText.length });
            x.open('GET', u);
            x.send();
        }), url);
        expect(xhr).toEqual({ status: 200, marker: null, length: 1200000 });
        const entries = await logFor('big', 2);
        expect(entries.map((e) => e.note)).toEqual([
            'Code (real response) skipped — the response is larger than 1 MiB',
            'Code (real response) skipped — the response is larger than 1 MiB'
        ]);
    });

    test('code that throws passes the real response through, for fetch and XHR, sending the request once each', async () => {
        await setRules([realRule('throws', '*/api/real-throws*', 'throw new Error("deliberate failure");')]);
        const res = await pageFetch(page, '/api/real-throws');
        expect(res.status).toBe(200);
        expect(res.marker).toBeNull();
        expect(res.body).toEqual({ real: true, id: 1, name: 'real', keep: true, path: '/api/real-throws' });
        const xhr = await pageXHR(page, '/api/real-throws');
        expect(xhr.status).toBe(200);
        expect(xhr.marker).toBeNull();
        expect(xhr.body.path).toBe('/api/real-throws');
        expect(reached('/api/real-throws')).toBe(2);
        const entries = await logFor('throws', 2);
        expect(entries.map((e) => e.note)).toEqual(['Code response threw: deliberate failure', 'Code response threw: deliberate failure']);
        expect(pageErrors()).toEqual([]);
    });

    test('without codeInput a code rule is as before: it answers from the request alone, and nothing is sent', async () => {
        const rule = realRule('plain', '*/api/real-plain*', 'return { n: arguments.length, response: typeof response };');
        delete rule.response.codeInput;
        await setRules([rule]);
        const res = await pageFetch(page, '/api/real-plain');
        expect(res.status).toBe(200);
        expect(res.marker).toBe('true');
        expect(res.body).toEqual({ n: 1, response: 'undefined' });
        const xhr = await pageXHR(page, '/api/real-plain');
        expect(xhr.body).toEqual({ n: 1, response: 'undefined' });
        expect(reached('/api/real-plain')).toBe(0);
        const entries = await logFor('plain', 2);
        expect(entries.every((e) => e.note === undefined)).toBe(true);
    });

    test('EventSource: connects natively at once and gets the server\'s events, with one request at the server', async () => {
        await setRules([realRule('es', '*/rt/es/*', 'return "changed";')]);
        const seen = await page.evaluate((u) => new Promise((resolve) => {
            const es = new EventSource(u);
            const events = [];
            const done = () => { es.close(); resolve(events); };
            es.onopen = () => events.push('open');
            es.onmessage = (e) => {
                events.push(e.data);
                if (events.length === 3) done();
            };
            es.onerror = () => { events.push('error'); done(); };
            setTimeout(done, 4000);
        }), '/rt/es/sse?gap=100');
        expect(seen).toEqual(['open', 'tick 1', 'tick 2']);
        const [entry] = await logFor('es');
        expect(entry.note).toBe('EventSource — Code (real response) skipped — an EventSource stream does not end');
        await sleep(300);
        expect(reached('/rt/es/sse')).toBe(1);
        expect(pageErrors()).toEqual([]);
    });

    test('a fetch or XHR of an event stream that never ends passes through unread, its first chunk at once', async () => {
        await setRules([realRule('sse', '*/rt/sse-real/*', 'return "changed";')]);
        const url = '/rt/sse-real/sse?gap=500';
        const res = await page.evaluate(async (u) => {
            const started = performance.now();
            const r = await fetch(u);
            const reader = r.body.getReader();
            const { value } = await reader.read();
            const ms = performance.now() - started;
            await reader.cancel();
            return { status: r.status, marker: r.headers.get('x-splicetap'), type: r.headers.get('content-type'), first: new TextDecoder().decode(value), ms };
        }, url);
        expect(res).toEqual(expect.objectContaining({ status: 200, marker: null, type: 'text/event-stream' }));
        expect(res.first).toMatch(/^data: tick 1\n\n/);
        expect(res.ms).toBeLessThan(2000);
        const xhr = await page.evaluate((u) => new Promise((resolve) => {
            const x = new XMLHttpRequest();
            const started = performance.now();
            x.onprogress = () => {
                if (!x.responseText.includes('tick 1')) return;
                const out = { readyState: x.readyState, status: x.status, marker: x.getResponseHeader('x-splicetap'), text: x.responseText, ms: performance.now() - started };
                x.abort();
                resolve(out);
            };
            x.open('GET', u);
            x.send();
            setTimeout(() => resolve(null), 5000);
        }), url);
        expect(xhr).toEqual(expect.objectContaining({ readyState: 3, status: 200, marker: null }));
        expect(xhr.text).toMatch(/^data: tick 1\n\n/);
        expect(xhr.ms).toBeLessThan(2000);
        const entries = await logFor('sse', 2);
        expect(entries.map((e) => e.note)).toEqual([
            'Code (real response) skipped — a server-sent event stream does not end',
            'Code (real response) skipped — a server-sent event stream does not end'
        ]);
        expect(reached('/rt/sse-real/sse')).toBe(2); // once each, never re-sent
        expect(pageErrors()).toEqual([]);
    });

    test('ran without extension errors', () => {
        expect(h.allErrors.filter((e) => e.where !== 'page')).toEqual([]);
    });
});

describe.each(['overlay', 'options'])('P6-1: "Code receives" in the editor — %s host', (hostKind) => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await h.reset(); });
    afterEach(async () => { if (page && !page.isClosed()) await page.close(); page = null; });

    async function openEditor(rule) {
        if (rule) await h.saveRule(rule);
        if (hostKind === 'overlay') {
            page = await h.openPage();
            await h.openOverlay(page, rule ? { mode: 'edit', rule } : { mode: 'new' });
        } else {
            page = await h.browser.newPage();
            await page.setViewport({ width: 1100, height: 900 });
            await page.goto(h.extUrl('options/options.html' + (rule ? `?editRule=${encodeURIComponent(rule.id)}` : '?action=new')), { waitUntil: 'load' });
        }
        await waitFor(() => ed.isOpen(page), { label: 'the editor to open' });
        await sleep(100);
    }

    const hint = () => ed.inShadow(page, (root) => ({
        text: root.getElementById('tmCodeHint').textContent,
        placeholder: root.getElementById('tmCode').placeholder
    }));

    test('in code mode only; choosing the real response names the response argument; saving stores it', async () => {
        await openEditor();
        expect(await ed.visibleFieldIds(page)).not.toContain('tmCodeInput');
        await ed.fill(page, 'tmMode', 'code');
        expect(await ed.visibleFieldIds(page)).toContain('tmCodeInput');
        const wiring = await ed.inShadow(page, (root) => {
            const select = root.getElementById('tmCodeInput');
            return {
                label: root.querySelector('label[for="tmCodeInput"]').textContent,
                options: Array.from(select.options).map((o) => o.textContent),
                described: root.getElementById(select.getAttribute('aria-describedby')).textContent
            };
        });
        expect(wiring.label).toBe('Code receives');
        expect(wiring.options).toEqual(['the request', 'the request and the real response']);
        expect(wiring.described).toMatch(/passed through unchanged/);
        expect((await hint()).text).toMatch(/^Body of an async function\. request has url, method, headers, body, json\. Return/);

        await ed.fill(page, 'tmCodeInput', 'response');
        const after = await hint();
        expect(after.text).toMatch(/response, the real response, has url, status, statusText, headers, body, json/);
        expect(after.placeholder).toBe('return { ...response.json, patched: true };');

        await ed.fill(page, 'tmName', 'Real code');
        await ed.fill(page, 'tmUrl', '*/api/real*');
        await ed.fill(page, 'tmCode', 'return { ...response.json, edited: true };');
        await ed.click(page, 'tmSave');
        const rules = await waitFor(async () => {
            const list = (await h.bg({ type: 'getRules' })).rules;
            return list.length === 1 ? list : null;
        }, { label: 'the rule to save' });
        expect(rules[0].response).toMatchObject({ mode: 'code', codeInput: 'response', code: 'return { ...response.json, edited: true };' });
    });

    test('a saved rule opens on its input, and "the request" saves without the field', async () => {
        await openEditor({
            id: 'seed', name: 'Seed', enabled: true, type: 'mock', match: { url: '*/api/seed*', method: '*' },
            response: { mode: 'code', codeInput: 'response', code: 'return 1;', statusCode: 200, statusText: 'OK', headers: {}, delay: 0 }
        });
        expect(await ed.value(page, 'tmCodeInput')).toBe('response');
        expect((await hint()).text).toMatch(/the real response/);
        await ed.fill(page, 'tmCodeInput', 'request');
        await ed.click(page, 'tmSave');
        const rules = await waitFor(async () => {
            const list = (await h.bg({ type: 'getRules' })).rules;
            return list.length === 1 && !('codeInput' in list[0].response) ? list : null;
        }, { label: 'the edit to save' });
        expect(rules[0].response.mode).toBe('code');
    });

    if (hostKind === 'options') {
        test('no WCAG A/AA violations with the real response chosen, in both themes', async () => {
            const violations = [];
            for (const theme of ['dark', 'light']) {
                const { settings } = await h.bg({ type: 'getRules' });
                await h.bg({ type: 'settingsUpdated', settings: { ...settings, theme, allowCodeResponses: true } });
                if (page && !page.isClosed()) await page.close();
                await openEditor();
                await sleep(300);
                await ed.fill(page, 'tmMode', 'code');
                await ed.fill(page, 'tmCodeInput', 'response');
                for (const v of await auditA11y(page)) violations.push({ theme, ...v });
            }
            expect(violations).toEqual([]);
        });
    }

    test('ran without extension errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});
