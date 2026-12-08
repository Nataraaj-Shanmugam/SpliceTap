/**
 * P6-2 / P6-3: the DevTools panel's "All requests" view, in a real browser.
 *
 * How DevTools is stood in for: a test cannot open a real DevTools window
 * and drive the extension's panel inside it, so the panel page is opened
 * directly (as the other panel suites do) with a fake
 * `chrome.devtools` installed before its scripts run
 * (page.evaluateOnNewDocument). The fake has what the view uses and no more:
 * `inspectedWindow.tabId` (a real tab on the test origin, with the content
 * scripts, so a row's Mock opens the real in-page editor there),
 * `network.getHAR`, `network.onRequestFinished` and `network.onNavigated`,
 * with entries in the shape Chrome hands over (HAR 1.2 plus `_resourceType`,
 * `_transferSize` and `getContent(callback(content, encoding))`). The fake
 * also records every message the panel sends to the background, so the
 * editor session's payload can be checked as sent. Everything else is real:
 * the background, storage, the content scripts, the overlay and the editor.
 */

const { launch, waitFor, sleep, auditA11y, pageFetch } = require('./harness');
const ed = require('./editor-driver');

/** Runs in the panel page before its scripts. */
function installFakeDevtools(config) {
    const finished = [];
    const navigated = [];
    const make = (spec) => {
        const entry = JSON.parse(JSON.stringify(spec.har));
        entry.getContent = (callback) => setTimeout(() => callback(spec.content, spec.encoding), 0);
        return entry;
    };
    window.__fakeNet = {
        sent: [],
        harReads: 0,
        finish(specs) {
            specs.forEach((spec) => {
                const entry = make(spec);
                finished.forEach((fn) => fn(entry));
            });
        },
        navigate(url) {
            navigated.forEach((fn) => fn(url));
        }
    };
    chrome.devtools = {
        inspectedWindow: { tabId: config.tabId },
        network: {
            getHAR(callback) {
                window.__fakeNet.harReads++;
                setTimeout(() => callback({ version: '1.2', entries: config.seed.map(make) }), 0);
            },
            onRequestFinished: { addListener: (fn) => finished.push(fn) },
            onNavigated: { addListener: (fn) => navigated.push(fn) }
        }
    };
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = function (message, ...rest) {
        try {
            window.__fakeNet.sent.push(JSON.parse(JSON.stringify(message)));
        } catch (error) {
            // not recordable; still sent
        }
        return send.call(chrome.runtime, message, ...rest);
    };
}

let clock = Date.now() - 120000;

/**
 * One finished request as DevTools reports it. `content`/`encoding` are what
 * getContent hands back: text with '' for a text body, base64 for binary.
 */
function har({
    method = 'GET', url, status = 200, statusText = 'OK', mime = 'application/json', type = 'fetch',
    content = '', encoding = '', requestHeaders = [], responseHeaders, postData, time = 12, at, bodySize
}) {
    const startedDateTime = new Date(at !== undefined ? at : (clock += 50)).toISOString();
    const size = bodySize !== undefined ? bodySize
        : (encoding === 'base64' ? Math.floor(content.length * 3 / 4) : content.length);
    return {
        har: {
            startedDateTime,
            time,
            request: {
                method, url, httpVersion: 'HTTP/1.1', headers: requestHeaders, queryString: [], cookies: [],
                headersSize: -1, bodySize: postData ? postData.text.length : 0, ...(postData ? { postData } : {})
            },
            response: {
                status, statusText, httpVersion: 'HTTP/1.1',
                headers: responseHeaders || [{ name: 'Content-Type', value: mime }],
                cookies: [], content: { size, mimeType: mime }, redirectURL: '', headersSize: -1, bodySize: size,
                _transferSize: size + 150
            },
            cache: {},
            timings: { send: 1, wait: Math.max(0, time - 2), receive: 1 },
            _resourceType: type
        },
        content,
        encoding
    };
}

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('DevTools panel: All requests (P6-2) and Why not matched? (P6-3)', () => {
    let h;
    let page;
    let panel;
    let panelErrors;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => {
        if (panel && !panel.isClosed()) await panel.close();
        if (page && !page.isClosed()) await page.close({ runBeforeUnload: false });
        panel = null;
        page = null;
    });

    const base = () => h.baseUrl;

    /** A test page (the inspected tab) and the panel over it, on All requests. */
    async function openPanel(seed, { theme = 'dark', width = 1000, devtools = true, show = true } = {}) {
        await h.reset();
        await h.extensionEval((t) => chrome.storage.local.get('spliceTapSettings').then((r) =>
            chrome.storage.local.set({ spliceTapSettings: { ...(r.spliceTapSettings || {}), theme: t } })), theme);
        page = await h.openPage('/page');
        const tabId = await h.extensionEval(async (url) => {
            const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
            return tab ? tab.id : null;
        }, page.url());
        expect(typeof tabId).toBe('number');
        panel = await h.browser.newPage();
        panelErrors = [];
        panel.on('console', (msg) => { if (msg.type() === 'error') panelErrors.push(msg.text()); });
        panel.on('pageerror', (err) => panelErrors.push(String(err)));
        await panel.setViewport({ width, height: 900 });
        if (devtools) await panel.evaluateOnNewDocument(installFakeDevtools, { tabId, seed });
        await panel.goto(h.extUrl('devtools/panel.html'), { waitUntil: 'load' });
        await panel.bringToFront();
        if (show) {
            await panel.click('#tabAllRequests');
            if (seed.length) await waitForRows(seed.length);
        }
        return tabId;
    }

    const waitForRows = (n) => waitFor(async () => (await panel.$$('#allItems .net-row')).length === n,
        { timeout: 8000, label: n + ' rows' });

    const rows = () => panel.$$eval('#allItems .net-row', (els) => els.map((el) => ({
        method: el.querySelector('.request-method').textContent,
        status: el.querySelector('.request-status').textContent,
        type: el.querySelector('.net-type').textContent,
        url: el.querySelector('.net-url-btn').title,
        size: el.querySelector('.net-size').textContent,
        time: el.querySelector('.net-time').textContent
    })));

    /** Open a row (by a piece of its URL) and wait for its actions. */
    async function openRow(fragment, method) {
        await panel.evaluate((frag, m) => {
            const row = Array.from(document.querySelectorAll('#allItems .net-row'))
                .find((r) => r.querySelector('.net-url-btn').title.includes(frag)
                    && (!m || r.querySelector('.request-method').textContent === m));
            row.querySelector('.net-url-btn').click();
        }, fragment, method || null);
        return waitFor(() => actionsOf(fragment, method), { label: 'the actions of ' + fragment });
    }

    const rowSelector = (fragment, method) => panel.evaluateHandle((frag, m) =>
        Array.from(document.querySelectorAll('#allItems .net-row'))
            .find((r) => r.querySelector('.net-url-btn').title.includes(frag)
                && (!m || r.querySelector('.request-method').textContent === m)), fragment, method || null);

    async function actionsOf(fragment, method) {
        const row = await rowSelector(fragment, method);
        const out = await row.evaluate((r) => {
            const detail = r.querySelector('.net-detail');
            if (!detail || detail.hidden || !r.querySelector('.net-actions button')) return null;
            if (r.querySelector('.net-note').textContent.startsWith('Reading')) return null;
            return {
                actions: Array.from(r.querySelectorAll('.net-actions button')).map((b) => b.textContent),
                labels: Array.from(r.querySelectorAll('.net-actions button')).map((b) => b.getAttribute('aria-label')),
                note: r.querySelector('.net-note').textContent
            };
        });
        await row.dispose();
        return out;
    }

    async function clickAction(fragment, label, method) {
        const row = await rowSelector(fragment, method);
        await row.evaluate((r, l) => Array.from(r.querySelectorAll('.net-actions button')).find((b) => b.textContent === l).click(), label);
        await row.dispose();
    }

    const noteOf = async (fragment) => {
        const row = await rowSelector(fragment);
        const text = await row.evaluate((r) => r.querySelector('.net-note').textContent);
        await row.dispose();
        return text;
    };

    const sent = (type) => panel.evaluate((t) => window.__fakeNet.sent.filter((m) => m.type === t), type);

    test('lists what getHAR held and what finishes after, once each, newest first, with every column', async () => {
        const a = har({ url: base() + '/api/list?page=1', content: '[1,2]', time: 31 });
        const b = har({ method: 'POST', url: base() + '/api/save', status: 201, statusText: 'Created', content: '{"ok":true}' });
        const c = har({ url: base() + '/app.js', mime: 'text/javascript', type: 'script', content: 'void 0;', time: 1500 });
        await openPanel([a, b, c]);
        expect(await panel.evaluate(() => window.__fakeNet.harReads)).toBe(1);

        let shown = await rows();
        expect(shown.map((r) => r.method + ' ' + r.url)).toEqual([
            'GET ' + base() + '/app.js',
            'POST ' + base() + '/api/save',
            'GET ' + base() + '/api/list?page=1'
        ]);
        expect(shown[0]).toEqual(expect.objectContaining({ status: '200', type: 'script', time: '1.50 s' }));
        expect(shown[1]).toEqual(expect.objectContaining({ status: '201', type: 'fetch' }));
        expect(shown[2].time).toBe('31 ms');
        expect(shown[2].size).toMatch(/B$/);
        const headers = await panel.$$eval('#allTable [role="columnheader"]', (els) => els.map((e) => e.textContent.trim()));
        expect(headers).toEqual(['Select', 'Method', 'Status', 'Type', 'URL', 'Size', 'Time']);

        // A request DevTools reports again (seeded and then live) is listed once.
        const d = har({ method: 'DELETE', url: base() + '/api/item/7', status: 204, statusText: 'No Content', content: '' });
        await panel.evaluate((specs) => window.__fakeNet.finish(specs), [b, d]);
        await waitForRows(4);
        shown = await rows();
        expect(shown[0].method).toBe('DELETE');
        expect(await panel.$eval('#allRequestsCount', (e) => e.textContent)).toBe('(4)');

        // The filter reads method, status, type and URL.
        await panel.type('#allFilterText', 'post');
        await waitForRows(1);
        await panel.$eval('#allFilterText', (e) => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
        await panel.type('#allFilterText', 'script');
        await waitForRows(1);
        expect((await rows())[0].url).toContain('/app.js');
        await panel.$eval('#allFilterText', (e) => { e.value = 'zzz-nothing'; e.dispatchEvent(new Event('input', { bubbles: true })); });
        await waitForRows(0);
        expect(await panel.$eval('#allEmptyState .empty-title', (e) => e.textContent)).toBe('No matching requests');
        expect(panelErrors).toEqual([]);
    });

    test('navigation clears the list unless "Preserve log" is ticked; Pause holds new requests until resumed', async () => {
        await openPanel([har({ url: base() + '/api/one', content: '{}' }), har({ url: base() + '/api/two', content: '{}' })]);
        await panel.evaluate((url) => window.__fakeNet.navigate(url), base() + '/page2');
        await waitForRows(0);
        expect(await panel.$eval('#allEmptyState .empty-title', (e) => e.textContent)).toBe('No requests yet');

        await panel.evaluate((specs) => window.__fakeNet.finish(specs), [har({ url: base() + '/api/three', content: '{}' })]);
        await waitForRows(1);
        await panel.click('#preserveLog');
        await panel.evaluate((url) => window.__fakeNet.navigate(url), base() + '/page');
        await sleep(300);
        expect((await rows()).map((r) => r.url)).toEqual([base() + '/api/three']);

        await panel.click('#allPauseBtn');
        expect(await panel.$eval('#allPauseBtn', (b) => b.getAttribute('aria-pressed'))).toBe('true');
        await panel.evaluate((specs) => window.__fakeNet.finish(specs), [har({ url: base() + '/api/four', content: '{}' })]);
        await sleep(300);
        expect(await rows()).toHaveLength(1);
        await panel.click('#allPauseBtn');
        await waitForRows(2);
        expect((await rows())[0].url).toBe(base() + '/api/four');
    });

    test('the list holds the latest 500 requests and no more', async () => {
        await openPanel([]);
        await panel.evaluate((specs) => window.__fakeNet.finish(specs),
            Array.from({ length: 510 }, (_, i) => har({ url: base() + '/api/n/' + i, content: '{}' })));
        await waitForRows(500);
        const shown = await rows();
        expect(shown[0].url).toBe(base() + '/api/n/509');
        expect(shown[499].url).toBe(base() + '/api/n/10');
        expect(await panel.$eval('#allRequestsCount', (e) => e.textContent)).toBe('(500)');
    });

    test('Mock from a row opens the editor over the inspected tab, pre-filled, with credentials and URL secrets left out', async () => {
        const body = JSON.stringify({ id: 7, name: 'Ada', roles: ['admin'] });
        const entry = har({
            url: base() + '/api/users/7?token=SECRET-QUERY&v=2',
            content: body,
            requestHeaders: [
                { name: 'Authorization', value: 'Bearer SECRET-BEARER' },
                { name: 'Cookie', value: 'sid=SECRET-COOKIE' },
                { name: 'Accept', value: 'application/json' }
            ],
            responseHeaders: [
                { name: 'Content-Type', value: 'application/json; charset=utf-8' },
                { name: 'Set-Cookie', value: 'sid=SECRET-SET-COOKIE; HttpOnly' },
                { name: 'X-Trace', value: 'abc' }
            ]
        });
        const tabId = await openPanel([entry]);

        const offered = await openRow('/api/users/7');
        expect(offered.actions).toEqual(['Mock', 'Patch', 'Block', 'Delay', 'Why not matched?']);
        // Each name says which request, without its query (S-8).
        expect(offered.labels[0]).toBe('Mock GET ' + base() + '/api/users/7');
        await clickAction('/api/users/7', 'Mock');

        // The rule is saved switched off first (the editor edits a stored
        // rule), then opened through an editor session for the inspected tab.
        const [session] = await waitFor(async () => {
            const list = await sent('createEditorSession');
            return list.length ? list : null;
        }, { label: 'the editor session' });
        expect(session.tabId).toBe(tabId);
        expect(session.payload).toEqual({
            mode: 'edit',
            fromCapture: true,
            referenceBody: body,
            rule: expect.objectContaining({
                type: 'mock',
                enabled: false,
                name: 'Mock */api/users/7*',
                match: { method: 'GET', url: '*/api/users/7*' },
                response: expect.objectContaining({
                    statusCode: 200,
                    headers: { 'Content-Type': 'application/json; charset=utf-8' },
                    body: { id: 7, name: 'Ada', roles: ['admin'] },
                    mode: 'static'
                })
            })
        });
        const everything = JSON.stringify(await panel.evaluate(() => window.__fakeNet.sent));
        for (const secret of ['SECRET-BEARER', 'SECRET-COOKIE', 'SECRET-SET-COOKIE', 'SECRET-QUERY', 'X-Trace']) {
            expect(everything).not.toContain(secret);
        }

        const stored = (await h.bg({ type: 'getRules' })).rules;
        expect(stored).toHaveLength(1);
        expect(stored[0]).toEqual(expect.objectContaining({ id: session.payload.rule.id, enabled: false }));

        // The real overlay opened in the inspected tab, on that rule.
        await waitFor(() => ed.isOpen(page), { timeout: 8000, label: 'the editor in the page' });
        expect(await ed.value(page, 'tmName')).toBe('Mock */api/users/7*');
        expect(await ed.value(page, 'tmUrl')).toBe('*/api/users/7*');
        expect(JSON.parse(await ed.value(page, 'tmBody'))).toEqual({ id: 7, name: 'Ada', roles: ['admin'] });
        expect(await noteOf('/api/users/7')).toMatch(/^Created "Mock \*\/api\/users\/7\*", switched off\. It is open in the editor over the page; Save there switches it on\.$/);
        expect(panelErrors).toEqual([]);
    });

    test('Patch, Block and Delay pre-fill their rule types; a tab with no overlay falls back to the options page', async () => {
        const entry = har({ method: 'POST', url: base() + '/api/orders', content: '{"total":3}', postData: { mimeType: 'application/json', text: '{"q":1}' } });
        await openPanel([entry]);
        await openRow('/api/orders');

        await clickAction('/api/orders', 'Patch');
        await waitFor(async () => (await sent('createEditorSession')).length === 1, { label: 'the Patch session' });
        await clickAction('/api/orders', 'Block');
        await waitFor(async () => (await sent('createEditorSession')).length === 2, { label: 'the Block session' });
        await clickAction('/api/orders', 'Delay');
        await waitFor(async () => (await sent('createEditorSession')).length === 3, { label: 'the Delay session' });
        const [patch, block, delay] = (await sent('createEditorSession')).map((m) => m.payload);
        expect(patch.fromCapture && block.fromCapture && delay.fromCapture).toBe(true);
        expect(patch.rule).toEqual(expect.objectContaining({
            type: 'mock', name: 'Patch POST */api/orders*', match: { method: 'POST', url: '*/api/orders*' },
            response: expect.objectContaining({ mode: 'patch', patch: {}, statusCode: 200 })
        }));
        expect(block.rule).toEqual(expect.objectContaining({
            type: 'block', appliesTo: 'all', match: { method: 'POST', url: '*/api/orders*', resourceTypes: ['fetch-xhr'] }
        }));
        expect(delay.rule).toEqual(expect.objectContaining({ type: 'delay', delayMs: 1000 }));
        const stored = (await h.bg({ type: 'getRules' })).rules;
        expect(stored.map((r) => r.type).sort()).toEqual(['block', 'delay', 'mock']);
        expect(stored.every((r) => r.enabled === false)).toBe(true);

        // A tab the panel cannot reach (no content script answers there):
        // the options page opens on the new rule instead.
        await panel.evaluate(() => { chrome.devtools.inspectedWindow.tabId = 999999999; });
        const before = (await sent('saveRule')).length;
        const opened = h.browser.waitForTarget((t) => t.url().includes('/options/options.html?editRule='), { timeout: 8000 });
        await clickAction('/api/orders', 'Block');
        const target = await opened;
        expect(target.url()).toMatch(/editRule=[^&]+&fromCapture=1$/);
        expect((await sent('saveRule')).length).toBe(before + 1);
        await waitFor(async () => /in a new tab/.test(await noteOf('/api/orders')), { label: 'the note' });
        const optionsPage = await target.page();
        if (optionsPage) await optionsPage.close();
    });

    test('the actions follow the response: Patch only for a JSON object, no Mock for binary, script or failed requests', async () => {
        await openPanel([
            har({ url: base() + '/api/text', mime: 'text/plain', content: 'plain words' }),
            har({ url: base() + '/api/array', content: '[1,2,3]' }),
            har({ url: base() + '/logo.png', mime: 'image/png', type: 'fetch', content: PNG_BASE64, encoding: 'base64' }),
            har({ url: base() + '/feed.svg', mime: 'image/svg+xml', type: 'fetch', content: Buffer.from('<svg/>').toString('base64'), encoding: 'base64' }),
            har({ url: base() + '/vendor.js', mime: 'text/javascript', type: 'script', content: 'void 0' }),
            har({ url: base() + '/api/down', status: 0, statusText: '', content: '' }),
            // A body DevTools no longer holds: getContent hands back null.
            har({ url: base() + '/api/gone', content: null, bodySize: 300 })
        ]);
        expect((await openRow('/api/text')).actions).toEqual(['Mock', 'Block', 'Delay', 'Why not matched?']);
        expect((await openRow('/api/array')).actions).toEqual(['Mock', 'Block', 'Delay', 'Why not matched?']);
        const png = await openRow('/logo.png');
        expect(png.actions).toEqual(['Block', 'Delay', 'Why not matched?']);
        expect(png.note).toBe('This response is not text, so it cannot be mocked or patched from here.');
        // base64 is decoded when the type is text: an SVG can be mocked.
        expect((await openRow('/feed.svg')).actions).toEqual(['Mock', 'Block', 'Delay', 'Why not matched?']);
        const script = await openRow('/vendor.js');
        expect(script.actions).toEqual(['Block', 'Why not matched?']);
        expect(script.note).toBe('Mock, Patch and Delay act on fetch, XHR and EventSource requests only.');
        const failed = await openRow('/api/down');
        expect(failed.actions).toEqual(['Block', 'Delay', 'Why not matched?']);
        expect(failed.note).toBe('This request has no response a mock can serve.');
        const gone = await openRow('/api/gone');
        expect(gone.actions).toEqual(['Block', 'Delay', 'Why not matched?']);
        expect(gone.note).toBe('DevTools did not hand over this response\u2019s body, so it cannot be mocked from here.');
        expect(panelErrors).toEqual([]);
    });

    test('Mock selected: one mock per method and URL, in a new group that is off, with what was skipped said', async () => {
        await openPanel([
            har({ url: base() + '/api/a', content: '{"v":"old"}' }),
            har({ url: base() + '/api/a', content: '{"v":"new"}' }),
            har({ method: 'POST', url: base() + '/api/b', status: 201, statusText: 'Created', content: '{"made":true}' }),
            har({ url: base() + '/api/c', mime: 'text/plain', content: 'see' }),
            har({ url: base() + '/img/x.png', mime: 'image/png', content: PNG_BASE64, encoding: 'base64' })
        ]);
        await h.saveRule({ id: 'keep', name: 'Existing rule', enabled: true, type: 'block', match: { url: '*/keep*', method: '*' } });

        await panel.click('#selectAllShown');
        expect(await panel.$eval('#mockSelectedBtn', (b) => [b.textContent, b.disabled])).toEqual(['Mock selected (5)', false]);
        await panel.click('#mockSelectedBtn');
        const text = await waitFor(async () => {
            const t = await panel.$eval('#bulkStatusText', (p) => p.textContent);
            return t.startsWith('Created') ? t : null;
        }, { timeout: 8000, label: 'the bulk status' });

        const state = await h.bg({ type: 'getRules' });
        const group = state.groups.find((g) => g.name.startsWith('DevTools mocks '));
        expect(group).toBeTruthy();
        expect(group.enabled).toBe(false);
        expect(group.name).toMatch(/^DevTools mocks \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        const mocks = state.rules.filter((r) => r.groupId === group.id);
        expect(mocks.map((r) => r.match.method + ' ' + r.match.url).sort()).toEqual(['GET */api/a*', 'GET */api/c*', 'POST */api/b*']);
        expect(mocks.find((r) => r.match.url === '*/api/a*').response.body).toEqual({ v: 'new' }); // the latest
        expect(mocks.find((r) => r.match.url === '*/api/b*').response.statusCode).toBe(201);
        expect(mocks.find((r) => r.match.url === '*/api/c*').response.body).toBe('see');
        // The rules are on; the group is what keeps them from answering.
        expect(mocks.every((r) => r.enabled === true && r.type === 'mock')).toBe(true);
        expect(state.rules.find((r) => r.id === 'keep')).toEqual(expect.objectContaining({ name: 'Existing rule', enabled: true }));
        expect(state.rules).toHaveLength(4);

        expect(text).toBe('Created 3 mocks in the group "' + group.name + '". The group is switched off, so they do nothing until you switch it on. ' +
            '1 repeat was merged (one mock per method and URL, from the latest response). 1 skipped: 1 with a body that is not text.');
        expect(await panel.$eval('#logAnnouncer', (e) => e.textContent)).toBe(text);
        expect(await panel.$eval('#mockSelectedBtn', (b) => [b.textContent, b.disabled])).toEqual(['Mock selected (0)', true]);
        // One addRules message added the group and its mocks, after the
        // rules already stored: the panel never sends the whole list back
        // (setRules), so a rule changed elsewhere meanwhile keeps its change.
        const adds = await sent('addRules');
        expect(adds).toHaveLength(1);
        expect(adds[0].group).toEqual({ name: group.name, enabled: false });
        expect(adds[0].rules).toHaveLength(3);
        expect(adds[0].rules.some((r) => 'id' in r)).toBe(false);
        for (const type of ['setRules', 'saveGroup', 'deleteGroup']) expect(await sent(type)).toEqual([]);
        expect(state.rules[0].id).toBe('keep'); // appended after it

        expect(await panel.$eval('#switchGroupOnBtn', (b) => b.hidden)).toBe(false);
        await panel.click('#switchGroupOnBtn');
        await waitFor(async () => (await h.bg({ type: 'getRules' })).groups.find((g) => g.id === group.id).enabled === true, { label: 'the group on' });
        await waitFor(() => panel.$eval('#switchGroupOnBtn', (b) => b.hidden), { label: 'the button gone' });
        expect(await panel.evaluate(() => document.activeElement.id)).toBe('bulkStatusText');
        expect(await panel.$eval('#bulkStatusText', (p) => p.textContent)).toContain('is on');
        expect(panelErrors).toEqual([]);
    });

    test('shift-click selects a range; "Select all shown" follows the filter; nothing mockable says so and creates nothing', async () => {
        await openPanel([
            har({ url: base() + '/api/r1', content: '{}' }),
            har({ url: base() + '/api/r2', content: '{}' }),
            har({ url: base() + '/api/r3', content: '{}' }),
            har({ url: base() + '/api/r4', content: '{}' }),
            har({ url: base() + '/pic.png', mime: 'image/png', content: PNG_BASE64, encoding: 'base64' })
        ]);
        const boxes = await panel.$$('#allItems .net-check'); // newest first: pic, r4, r3, r2, r1
        await boxes[1].click();
        await panel.keyboard.down('Shift');
        await boxes[3].click();
        await panel.keyboard.up('Shift');
        const checked = () => panel.$$eval('#allItems .net-row', (els) => els.filter((e) => e.querySelector('.net-check').checked)
            .map((e) => e.querySelector('.net-url-btn').title.split('/').pop()));
        expect(await checked()).toEqual(['r4', 'r3', 'r2']);
        expect(await panel.$eval('#selectAllShown', (b) => b.indeterminate)).toBe(true);
        expect(await panel.$eval('#mockSelectedBtn', (b) => b.textContent)).toBe('Mock selected (3)');

        // Shift-click again un-ticks the range from the last box clicked.
        await panel.keyboard.down('Shift');
        await boxes[2].click();
        await panel.keyboard.up('Shift');
        expect(await checked()).toEqual(['r4']);

        await panel.$eval('#selectAllShown', (b) => b.click()); // all 5
        await panel.$eval('#selectAllShown', (b) => b.click()); // none
        expect(await checked()).toEqual([]);
        // (reset() leaves groups an earlier test made; none is added here.)
        const groupsBefore = (await h.bg({ type: 'getRules' })).groups;
        await panel.type('#allFilterText', 'png');
        await waitForRows(1);
        await panel.click('#selectAllShown');
        expect(await panel.$eval('#mockSelectedBtn', (b) => b.textContent)).toBe('Mock selected (1)');
        await panel.click('#mockSelectedBtn');
        await waitFor(async () => (await panel.$eval('#bulkStatusText', (p) => p.textContent)).startsWith('No mocks'), { label: 'the status' });
        expect(await panel.$eval('#bulkStatusText', (p) => p.textContent)).toBe('No mocks created. 1 skipped: 1 with a body that is not text.');
        expect(await panel.$eval('#switchGroupOnBtn', (b) => b.hidden)).toBe(true);
        const state = await h.bg({ type: 'getRules' });
        expect(state.rules).toEqual([]);
        expect(state.groups).toEqual(groupsBefore);
        expect(await sent('addRules')).toEqual([]);
    });

    test('Why not matched?: the closest rules with the condition each fails, and the rule that handled it when one did', async () => {
        await openPanel([
            har({ url: base() + '/api/users?id=1', content: '{"users":[]}', requestHeaders: [{ name: 'Accept', value: 'application/json' }] })
        ]);
        const mock = (id, name, match) => ({
            id, name, enabled: true, type: 'mock', match,
            response: { statusCode: 200, headers: {}, body: {}, delay: 0, mode: 'static' }
        });
        await h.saveRule(mock('nm-method', 'Users by POST', { url: '*/api/users*', method: 'POST' }));
        await h.saveRule(mock('nm-url', 'Orders', { url: '*/api/orders*', method: 'GET' }));
        await h.saveRule({ ...mock('nm-off', 'Switched off', { url: '*/api/users*', method: 'GET' }), enabled: false });
        await h.saveRule({ id: 'nm-delay', name: 'Slow down', enabled: true, type: 'delay', delayMs: 50, match: { url: '*/api/slow*', method: 'GET' } });

        await openRow('/api/users');
        await clickAction('/api/users', 'Why not matched?');
        const why = await waitFor(async () => {
            const row = await rowSelector('/api/users');
            const out = await row.evaluate((r) => {
                const box = r.querySelector('.net-why');
                if (!box.textContent) return null;
                return {
                    text: Array.from(box.children).map((c) => c.textContent.replace(/\s+/g, ' ').trim()).join(' '),
                    items: Array.from(box.querySelectorAll('ol > li')).map((li) => ({
                        rule: li.querySelector('.net-rule-btn').textContent,
                        meta: li.querySelector('.net-rule-meta').textContent.trim(),
                        failed: Array.from(li.querySelectorAll('ul > li')).map((x) => x.textContent)
                    }))
                };
            });
            await row.dispose();
            return out;
        }, { label: 'the explanation' });
        expect(why.text).toMatch(/^No rule handled this request\. The closest rules:/);
        expect(why.items).toEqual([
            { rule: 'Users by POST', meta: '(mock) · 2 of 3 conditions hold', failed: ['Method: The rule needs POST, but this request is GET.'] },
            { rule: 'Orders', meta: '(mock) · 2 of 3 conditions hold', failed: ['URL: The URL does not match the wildcard pattern "*/api/orders*".'] },
            { rule: 'Slow down', meta: '(delay) · 2 of 3 conditions hold', failed: ['URL: The URL does not match the wildcard pattern "*/api/slow*".'] }
        ]);
        expect(why.text).not.toContain('Switched off');
        const [explained] = await sent('explainRequest');
        expect(explained).toEqual(expect.objectContaining({
            url: base() + '/api/users?id=1', method: 'GET', resourceType: 'fetch-xhr', headers: { accept: 'application/json' }
        }));
        expect(await panel.$eval('#logAnnouncer', (e) => e.textContent))
            .toBe('No rule handled this request. Closest: "Users by POST", which fails on Method.');

        // A rule name opens that rule in the editor.
        const opened = h.browser.waitForTarget((t) => t.url().includes('/options/options.html?editRule=nm-method'), { timeout: 8000 });
        const row = await rowSelector('/api/users');
        await row.evaluate((r) => r.querySelector('.net-rule-btn').click());
        await row.dispose();
        const editor = await (await opened).page();
        if (editor) await editor.close();

        // A request a rule handled (for real: the page's fetch, delayed by the
        // rule and logged by the interceptor for that tab) names that rule.
        await h.waitForRulesInPage(page, ['nm-delay']);
        const at = Date.now();
        expect((await pageFetch(page, base() + '/api/slow')).ok).toBe(true);
        await waitFor(async () => (await h.bg({ type: 'getInterceptionLog' })).entries.some((e) => e.ruleId === 'nm-delay'),
            { label: 'the delay in the log' });
        await panel.evaluate((specs) => window.__fakeNet.finish(specs), [har({ url: base() + '/api/slow', content: '{}', at, time: 80 })]);
        await waitForRows(2);
        await openRow('/api/slow');
        await clickAction('/api/slow', 'Why not matched?');
        const handled = await waitFor(async () => {
            const r = await rowSelector('/api/slow');
            const t = await r.evaluate((x) => x.querySelector('.net-why').textContent.replace(/\s+/g, ' ').trim());
            await r.dispose();
            return t || null;
        }, { label: 'the handled-by line' });
        expect(handled).toBe('Handled by Slow down (delay), as the Intercepted view logged it.');
        expect(panelErrors).toEqual([]);
    });

    test('the view is keyboard-operable: arrow keys move between the tabs, Enter opens a row', async () => {
        await openPanel([har({ url: base() + '/api/kb', content: '{}' })], { show: false });
        await panel.focus('#tabIntercepted');
        await panel.keyboard.press('ArrowRight');
        expect(await panel.evaluate(() => [document.activeElement.id, document.getElementById('allRequestsView').hidden,
            document.getElementById('interceptedView').hidden, document.getElementById('tabAllRequests').tabIndex])).toEqual(['tabAllRequests', false, true, 0]);
        await waitForRows(1);
        await panel.keyboard.press('Home');
        expect(await panel.evaluate(() => [document.activeElement.id, document.getElementById('interceptedView').hidden])).toEqual(['tabIntercepted', false]);
        await panel.keyboard.press('End');
        expect(await panel.evaluate(() => document.activeElement.id)).toBe('tabAllRequests');

        await panel.focus('#allItems .net-url-btn');
        await panel.keyboard.press('Enter');
        await waitFor(() => actionsOf('/api/kb'), { label: 'the actions' });
        expect(await panel.$eval('#allItems .net-url-btn', (b) => b.getAttribute('aria-expanded'))).toBe('true');
        await panel.keyboard.press('Tab');
        expect(await panel.evaluate(() => document.activeElement.getAttribute('aria-label'))).toBe('Mock GET ' + base() + '/api/kb');
        // New traffic arriving does not take focus away.
        await panel.evaluate((specs) => window.__fakeNet.finish(specs), [har({ url: base() + '/api/later', content: '{}' })]);
        await waitForRows(2);
        expect(await panel.evaluate(() => document.activeElement.getAttribute('aria-label'))).toBe('Mock GET ' + base() + '/api/kb');
    });

    test('opened outside DevTools, the view says so and nothing errors', async () => {
        await openPanel([], { devtools: false });
        expect(await panel.$eval('#allEmptyState .empty-title', (e) => e.textContent)).toBe('Not in DevTools');
        expect(await panel.$eval('#allRequestsCount', (e) => e.textContent)).toBe('');
        expect(await panel.$eval('#mockSelectedBtn', (b) => b.disabled)).toBe(true);
        expect(panelErrors).toEqual([]);
    });

    for (const theme of ['dark', 'light']) {
        test(`axe: no violations in the All requests view (${theme}), with a row open, its explanation and a bulk status`, async () => {
            await openPanel([
                har({ url: base() + '/api/a11y?x=1', content: '{"a":1}' }),
                har({ method: 'POST', url: base() + '/api/a11y-post', status: 500, statusText: 'Server Error', content: '{"e":1}' }),
                har({ url: base() + '/pic.png', mime: 'image/png', content: PNG_BASE64, encoding: 'base64' })
            ], { theme });
            await h.saveRule({ id: 'ax', name: 'Near miss', enabled: true, type: 'mock', match: { url: '*/api/a11y*', method: 'PUT' },
                response: { statusCode: 200, headers: {}, body: {}, delay: 0, mode: 'static' } });
            await openRow('/api/a11y?x=1');
            await clickAction('/api/a11y?x=1', 'Why not matched?');
            await waitFor(async () => (await panel.$$('.net-why li')).length > 0, { label: 'the explanation' });
            await openRow('/pic.png');
            await panel.click('#selectAllShown');
            await panel.click('#mockSelectedBtn');
            await waitFor(() => panel.$eval('#switchGroupOnBtn', (b) => !b.hidden), { timeout: 8000, label: 'the bulk status' });
            expect(await auditA11y(panel)).toEqual([]);

            // Narrow (a docked DevTools): the rows stack.
            await panel.setViewport({ width: 360, height: 800 });
            await sleep(200);
            expect(await auditA11y(panel)).toEqual([]);
            expect(panelErrors).toEqual([]);
        });
    }
});
