/**
 * DevTools (feature 2): the page's calls with everything the side panel can do
 * to one, through a page that Chrome gives no tabs API. The panel is opened as
 * a page with DevTools' own objects put in; the last test opens the real one.
 */
const { launch, waitFor, pageFetch, auditA11y } = require('./harness');
const { mock, clean, press, pressAt, sees, settle, shot, tabId } = require('./plan-driver');

jest.setTimeout(90000);

describe('the DevTools panel', () => {
    let h;
    let page;
    let outer;
    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await clean(h); page = await h.openPage(); });
    afterEach(async () => { for (const p of [outer, page]) if (p) await p.close().catch(() => {}); });

    /** devtools/panel.html as DevTools would have it: a tab to look at, a network list, and no tabs API. Returns the frame with the calls. */
    async function openDevtools(width = 900) {
        const id = await tabId(h, page);
        outer = await h.browser.newPage();
        outer.wrong = [];
        outer.on('pageerror', (e) => outer.wrong.push(String((e && e.stack) || e)));
        await outer.setViewport({ width, height: 700 });
        await outer.evaluateOnNewDocument((tab) => {
            for (const api of ['tabs', 'scripting', 'permissions', 'windows', 'storage']) Object.defineProperty(chrome, api, { value: undefined, configurable: true, writable: true });
            if (window.parent !== window) return;
            const told = window.__finished = [];
            Object.defineProperty(chrome, 'devtools', { value: { inspectedWindow: { tabId: tab }, network: { onRequestFinished: { addListener: (f) => told.push(f) }, onNavigated: { addListener() {} }, getHAR: (done) => done({ entries: [] }) } } });
        }, id);
        await outer.goto(h.extUrl('devtools/panel.html'), { waitUntil: 'load' });
        const frame = await waitFor(() => outer.frames().find((f) => f.url().includes('panel/panel.html')), { label: 'the page inside' });
        await frame.waitForFunction(() => window.SpliceTapPanel && window.SpliceTapPanel.feed.connected, { timeout: 10000 });
        return frame;
    }

    test('a call shows, becomes a mock in one press, and a reload of the page keeps it connected', async () => {
        const frame = await openDevtools();
        await pageFetch(page, '/api/orders?page=2');
        await sees(frame, '.call-list', '/api/orders?page=2');
        await sees(frame, '.call-list', '200'); // its answer is kept a moment after the page has it
        await press(frame, 'Mock', '.call-list');
        await sees(frame, '#now', 'Answers 200');
        h.requests.length = 0;
        await settle(page, '/api/orders?page=2', () => h.requests.every((r) => r.path !== '/api/orders'));
        await shot(outer, 'devtools');
        await page.reload({ waitUntil: 'load' });
        await sees(frame, '.call-list', /^\s*$/);
        await pageFetch(page, '/api/after');
        await sees(frame, '.call-list', '/api/after');
        expect(outer.wrong).toEqual([]);
    });

    test('a worker\'s call comes from Chrome\'s own list; one the page made shows once', async () => {
        const frame = await openDevtools();
        const entry = (path) => ({ _resourceType: 'fetch', startedDateTime: new Date().toISOString(), time: 5, request: { method: 'GET', url: h.baseUrl + path, headers: [] }, response: { status: 200, statusText: 'OK', headers: [{ name: 'content-type', value: 'application/json' }], content: { size: 14 } } });
        await pageFetch(page, '/api/mine');
        await outer.evaluate((entries) => { for (const e of entries) for (const f of window.__finished) f(Object.assign(e, { getContent: (done) => done('{"from":"wrk"}', '') })); }, [entry('/api/mine'), entry('/api/from-worker')]);
        await sees(frame, '.call-list', '/api/from-worker');
        await sees(frame, '#show-all', '(2)');
        await press(frame, 'GET /api/from-worker, 200', '.call-list');
        await sees(frame, '#one', '"from": "wrk"');
        await sees(frame, '#one', /a worker made it/);
    });

    test('the log is one press away; both ways by keyboard; nothing serious from axe', async () => {
        await h.saveRule(mock('Users', '*/api/users*'));
        const frame = await openDevtools();
        await settle(page, '/api/users', (r) => r.marker === 'true');
        await pressAt(outer, '#showLog');
        await waitFor(async () => (await outer.$$('#requestItems .request-item')).length > 0, { label: 'the log', timeout: 8000 });
        expect((await auditA11y(outer)).filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([]);
        await outer.focus('#showPage');
        await outer.keyboard.press('Enter');
        expect(await outer.$eval('#thisPage', (f) => f.hidden)).toBe(false);
        await sees(frame, '.call-list', '/api/users');
    });

    // Chrome opens DevTools for a test only with a real screen (the Chrome 120 job has one).
    (process.env.SPLICETAP_E2E_HEADFUL === '1' ? test : test.skip)('in the real DevTools, the panel shows the page\'s calls', async () => {
        const own = await launch({ devtools: true });
        try {
            const site = await own.openPage();
            await pageFetch(site, '/api/first');
            const target = await own.browser.waitForTarget((t) => t.url().startsWith('devtools://'), { timeout: 15000 }).catch((e) => { throw new Error(`${e.message}; there are ${own.browser.targets().map((t) => `${t.type()} ${t.url()}`).join(', ')}`); });
            const tools = await target.asPage();
            // Its panels are pages of the extension inside DevTools; showing ours by DevTools' own means.
            const show = () => tools.evaluate(async () => {
                const { ViewManager } = await import('./ui/legacy/legacy.js').then((m) => m.ViewManager || m);
                const manager = ViewManager.instance();
                const id = Array.from(manager.views.keys()).find((k) => /splicetap/i.test(k));
                if (!id) return null;
                await manager.showView(id);
                return id;
            }).catch((e) => { console.log('DevTools:', e.message); return null; });
            console.log('DevTools shows', await waitFor(show, { label: 'our panel in DevTools', timeout: 15000, interval: 500 }));
            const frame = await waitFor(() => tools.frames().find((f) => f.url().includes('panel/panel.html')), { label: 'the panel\'s page', timeout: 10000 });
            console.log('In DevTools:', JSON.stringify(await frame.evaluate(() => ({ bridged: String(chrome.tabs && chrome.tabs.connect).includes('ended'), apis: Object.keys(chrome) }))));
            await frame.waitForFunction(() => window.SpliceTapPanel && window.SpliceTapPanel.feed.connected, { timeout: 10000 });
            await pageFetch(site, '/api/second');
            await sees(frame, '.call-list', '/api/second');
        } finally {
            await own.close();
        }
    });
});
