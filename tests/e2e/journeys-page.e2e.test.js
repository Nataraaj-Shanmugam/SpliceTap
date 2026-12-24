/**
 * Journeys on the page itself and in the DevTools panel (tests/e2e/JOURNEYS.md,
 * BDR-03, DEV and REL): pages and frames that do not open, pages run by a
 * service worker, web workers, and the panel's figures.
 */

const http = require('http');
const { launch, chromeMajor, pageFetch, waitFor } = require('./harness');
const { textOf, mock } = require('./journeys-driver');

const SW = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
    if (new URL(e.request.url).pathname.startsWith('/api/')) {
        e.respondWith(new Response('{"from":"the service worker"}', { headers: { 'Content-Type': 'application/json' } }));
    }
});`;

/** A site whose own service worker answers every /api/ call. */
async function startSiteWithServiceWorker() {
    const server = http.createServer((req, res) => {
        const js = req.url === '/sw.js';
        res.writeHead(200, { 'Content-Type': js ? 'application/javascript' : 'text/html' });
        res.end(js ? SW : '<!doctype html><title>PWA</title><h1>PWA</h1>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}/`,
        close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); }
    };
}

describe('journeys: the page and the DevTools panel', () => {
    let h;
    let page;
    let panel;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await h.reset(); });
    afterEach(async () => {
        for (const p of [panel, page]) if (p && !p.isClosed()) await p.close();
        panel = null;
        page = null;
    });

    const mocked = (url) => waitFor(async () => (await pageFetch(page, url)).marker === 'true', { label: `${url} mocked` });

    // ---- the page --------------------------------------------------------------

    const blockAll = (url) => ({ id: 'blk', name: 'No page', enabled: true, type: 'block', appliesTo: 'all', match: { url, method: '*' } });

    test('BDR-03: a page blocked for all requests does not open, and opens again when the rule is off', async () => {
        await h.saveRule(blockAll('*/page2*'));
        page = await h.browser.newPage();
        await expect(page.goto(h.baseUrl + '/page2')).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
        expect(h.requests.filter((r) => r.path === '/page2')).toEqual([]);
        await h.bg({ type: 'toggleRule', ruleId: 'blk', enabled: false });
        await page.goto(h.baseUrl + '/page2', { waitUntil: 'load' });
        expect(await textOf(page, '#status')).toBe('ready');
    });

    test('BDR-03: so is a frame inside a page that does open', async () => {
        await h.saveRule(blockAll('*/page2*'));
        page = await h.openPage();
        const frame = (path) => page.evaluate((src) => new Promise((resolve) => {
            const f = document.createElement('iframe');
            f.onload = () => {
                let text = null; // a blocked frame is Chrome's error page, which the page cannot read
                try { text = f.contentDocument && f.contentDocument.title; } catch (e) { text = null; }
                resolve(text);
            };
            f.src = src;
            document.body.appendChild(f);
        }), path);
        expect(await frame('/page')).toBe('SpliceTap E2E');
        expect(await frame('/page2')).not.toBe('SpliceTap E2E');
        expect(h.requests.filter((r) => r.path === '/page2')).toEqual([]);
    });

    test('REL-08: on a page run by a service worker the page\'s own calls are still mocked, the rest go to it', async () => {
        const site = await startSiteWithServiceWorker();
        try {
            await h.saveRule(mock('users'));
            page = await h.browser.newPage();
            await page.goto(site.url, { waitUntil: 'load' });
            await page.evaluate(() => window.navigator.serviceWorker.register('/sw.js').then(() => window.navigator.serviceWorker.ready));
            await page.reload({ waitUntil: 'load' });
            expect(await page.evaluate(() => !!window.navigator.serviceWorker.controller)).toBe(true);
            await mocked('/api/users');
            expect((await pageFetch(page, '/api/users')).body).toEqual({ mocked: 'users' });
            expect((await pageFetch(page, '/api/other')).body).toEqual({ from: 'the service worker' });
        } finally {
            await site.close();
        }
    });

    test('REL-10: a call from a web worker is not mocked, but a header rule reaches it', async () => {
        await h.saveRule(mock('users'));
        await h.saveRule({
            id: 'hdr', name: 'Header', enabled: true, type: 'headers', match: { url: '*/echo*', method: '*' },
            headersMod: { request: [{ op: 'set', name: 'X-Reaches-Workers', value: 'yes' }], response: [] }
        });
        page = await h.openPage();
        await mocked('/api/users');
        const fromWorker = (url) => page.evaluate((u) => new Promise((resolve, reject) => {
            const source = 'onmessage = (e) => fetch(e.data).then((r) => r.json()).then(postMessage)';
            const worker = new window.Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
            worker.onmessage = (e) => { worker.terminate(); resolve(e.data); };
            worker.onerror = (e) => reject(new Error(e.message));
            worker.postMessage(new URL(u, document.baseURI).href);
        }), url);
        expect((await fromWorker('/api/users')).real).toBe(true);
        expect((await fromWorker('/echo')).headers['x-reaches-workers']).toBe('yes');
    });

    // ---- the panel ---------------------------------------------------------------

    async function openPanel() {
        panel = await h.browser.newPage();
        await panel.setViewport({ width: 900, height: 600 });
        await panel.goto(h.extUrl('devtools/panel.html'), { waitUntil: 'load' });
    }
    const rowFor = (name) => `#requestItems [role="row"]:has([data-tool="toggle"][data-rule-id="${name}"])`;

    test('DEV-05: a row hides the query until its URL is clicked, and hides it again', async () => {
        await h.saveRule(mock('users'));
        page = await h.openPage();
        await mocked('/api/users?token=abc&page=2');
        await openPanel();
        await panel.waitForSelector('.url-toggle');
        const url = () => textOf(panel, '.url-toggle');
        expect(await url()).toBe(`${h.baseUrl}/api/users ⋯`);
        await panel.click('.url-toggle');
        const revealed = await url();
        expect(revealed.startsWith(`${h.baseUrl}/api/users?`)).toBe(true);
        expect(revealed).toContain('page=2');
        await panel.click('.url-toggle');
        expect(await url()).toBe(`${h.baseUrl}/api/users ⋯`);
    });

    test('DEV-09: the four totals match what happened on the page', async () => {
        await h.saveRule(mock('good'));
        await h.saveRule(mock('bad', { response: { statusCode: 500, headers: {}, body: 'no', delay: 0, mode: 'static' } }));
        await h.saveRule(mock('idle', { enabled: false }));
        page = await h.openPage();
        await mocked('/api/good');
        await waitFor(async () => (await h.bg({ type: 'getInterceptionLog' })).entries.length > 0, { label: 'the first request to be logged' });
        await h.bg({ type: 'clearInterceptionLog' });
        const before = (await h.bg({ type: 'getRuleStats' })).intercepted;
        for (const url of ['/api/good', '/api/good', '/api/good', '/api/bad', '/api/idle']) await pageFetch(page, url);

        await openPanel();
        const totals = async () => [await textOf(panel, '#totalRequests'), await textOf(panel, '#mockedRequests'), await textOf(panel, '#activeRules'), await textOf(panel, '#successRate')];
        await waitFor(async () => (await textOf(panel, '#totalRequests')) === '4', { timeout: 8000, label: 'four requests in the list' });
        await waitFor(async () => (await textOf(panel, '#mockedRequests')) === String(before + 4), { timeout: 8000, label: 'the day\'s count' });
        expect(await totals()).toEqual(['4', String(before + 4), '2', '75%']);
    });

    /** The panel, showing a request by a rule that has since been switched off in the popup. */
    async function panelWithRuleOff() {
        await h.saveRule(mock('users'));
        page = await h.openPage();
        await mocked('/api/users');
        await h.bg({ type: 'toggleRule', ruleId: 'users', enabled: false });
        await openPanel();
        await panel.waitForSelector(rowFor('users'));
    }

    test('DEV-12 (the first half): the row for a rule that is off is still there, with its button', async () => {
        await panelWithRuleOff();
        expect(await panel.$$(`${rowFor('users')} [data-tool="toggle"]`)).toHaveLength(1);
    });

    test('DEV-12: a rule that is already off is offered "Enable rule"', async () => {
        await panelWithRuleOff();
        const label = () => textOf(panel, `${rowFor('users')} [data-tool="toggle"]`);
        await waitFor(async () => (await label()) === 'Enable rule', { timeout: 4000, label: 'Enable rule' });
        // It does what it says, and follows a change made elsewhere while the panel is open.
        await panel.click(`${rowFor('users')} [data-tool="toggle"]`);
        await waitFor(async () => (await label()) === 'Disable rule', { timeout: 4000, label: 'Disable rule' });
        expect((await h.bg({ type: 'getRules' })).rules.map((r) => r.enabled)).toEqual([true]);
        await h.bg({ type: 'toggleRule', ruleId: 'users', enabled: false });
        await waitFor(async () => (await label()) === 'Enable rule', { timeout: 8000, label: 'Enable rule again' });
    });

    test('ran without errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});

describe('journeys: inside Chrome\'s DevTools', () => {
    let h;
    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });

    // Chrome 120 has no way for a test to reach DevTools (Target.getDevToolsTarget came later).
    const noDevTools = chromeMajor() !== null && chromeMajor() < 137;

    (noDevTools ? test.skip : test)('DEV-01: DevTools gets a SpliceTap panel, and it lists only the inspected tab\'s requests', async () => {
        await h.saveRule(mock('mine'));
        await h.saveRule(mock('theirs'));
        const page = await h.openPage();
        const other = await h.openPage('/page2');
        await waitFor(async () => (await pageFetch(page, '/api/mine')).marker === 'true', { label: 'the inspected tab' });
        await waitFor(async () => (await pageFetch(other, '/api/theirs')).marker === 'true', { label: 'the other tab' });

        const devtools = await page.openDevTools();
        const tabs = () => devtools.evaluate(`(() => {
            const found = [];
            const walk = (root) => root.querySelectorAll('*').forEach((el) => {
                if (el.getAttribute('role') === 'tab' && el.getAttribute('aria-selected') === 'true') found.push(el.textContent.trim());
                if (el.shadowRoot) walk(el.shadowRoot);
            });
            walk(document);
            return found;
        })()`);
        // The tab is behind the "More tabs" arrow in a window this size, in a
        // menu a test cannot press, so DevTools is asked to show it by name.
        // It can only show a panel that the extension has added.
        const panel = await waitFor(async () => {
            await devtools.evaluate(`window.InspectorFrontendAPI && window.InspectorFrontendAPI.showPanel(${JSON.stringify(`chrome-extension://${h.extensionId}SpliceTap`)})`);
            return devtools.frames().find((f) => f.url() === h.extUrl('devtools/panel.html'));
        }, { timeout: 15000, interval: 500, label: 'the SpliceTap panel' });
        expect(await tabs()).toContain('SpliceTap');

        const rows = () => panel.evaluate('[...document.querySelectorAll("#requestItems [role=row] .rule-name")].map((e) => e.textContent)');
        await waitFor(async () => (await rows()).length > 0, { timeout: 8000, label: 'a request in the panel' });
        await pageFetch(other, '/api/theirs');
        await pageFetch(page, '/api/mine?again');
        await waitFor(async () => (await rows()).length > 1, { timeout: 8000, label: 'the next request in the panel' });
        expect([...new Set(await rows())]).toEqual(['Rule mine']);
    });
});
