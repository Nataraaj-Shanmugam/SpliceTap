/**
 * The popup and the first two minutes (features 1, 8, 19, 21, 25): three
 * starts, the practice page, what this tab does, the setup check, and Chrome's
 * own side panel, really opened.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { launch, waitFor, pageFetch, auditA11y } = require('./harness');
const { openPopup } = require('./journeys-driver');
const { mock, clean, ok, press, pressAt, textOf, sees, shot, settle, tabId } = require('./plan-driver');

jest.setTimeout(90000);
const DOCS = path.resolve(__dirname, '..', '..', 'docs');
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.png': 'image/png' };

/** docs/ as GitHub Pages gives it: files only, and no answer to a POST. */
const servePractice = () => new Promise((resolve) => {
    const server = http.createServer((req, res) => {
        const file = path.join(DOCS, path.normalize(decodeURIComponent(req.url.split('?')[0])));
        if (req.method !== 'GET') { res.writeHead(405, { 'Content-Type': 'text/html' }); res.end('405 Not Allowed'); return; }
        if (!file.startsWith(DOCS) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'text/plain' });
        res.end(fs.readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/practice.html`, close: () => new Promise((r) => server.close(r)) }));
});

describe('the popup', () => {
    let h;
    let page;
    let popup;
    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await clean(h); page = await h.openPage(); popup = null; });
    afterEach(async () => {
        for (const p of await h.browser.pages()) if (p !== h.control && /popup\/popup\.html|panel\/panel\.html|options\/options\.html|practice\.html/.test(p.url())) await p.close().catch(() => {});
        await page.close().catch(() => {});
    });
    /** The page that a press in the popup opened. */
    const opened = async (part) => (await h.browser.waitForTarget((t) => t.url().includes(part), { timeout: 10000 })).page();
    const serious = async (p) => (await auditA11y(p)).filter((v) => ['serious', 'critical'].includes(v.impact));

    test('feature 1: from nothing to a changed answer on the practice page in four clicks', async () => {
        const site = await servePractice();
        try {
            const practice = await h.browser.newPage();
            await practice.goto(site.url, { waitUntil: 'load' });
            await sees(practice, '#orders', 'Desk lamp');
            expect(await serious(practice)).toEqual([]);
            await practice.setViewport({ width: 320, height: 700 });
            expect(await practice.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            await practice.setViewport({ width: 1100, height: 800 });
            await shot(practice, 'practice');
            popup = await openPopup(h, practice);
            await sees(popup, '.empty-state', 'See the calls on this page');
            await shot(popup, 'popup-empty');
            expect(await serious(popup)).toEqual([]);
            await press(popup, 'See the calls on this page'); // 1
            const panel = await opened('panel/panel.html');
            await waitFor(() => panel.evaluate(() => window.SpliceTapPanel && window.SpliceTapPanel.feed.connected), { label: 'the panel to reach the page' });
            await practice.bringToFront(); // a page behind another one takes no clicks
            await pressAt(practice, '#again'); // the page is read again, now that someone looks
            await sees(panel, '.call-list', '/practice/orders.json');
            await waitFor(() => panel.evaluate(() => /orders\.json, 200/.test(document.querySelector('.call-list').innerHTML)), { label: 'the orders call to end' });
            await panel.evaluate(() => Array.from(document.querySelectorAll('.call')).find((c) => /orders\.json/.test(c.textContent)).querySelector('.more').click()); // 2
            await panel.bringToFront();
            await press(panel, '500, server error', '[role="menu"]'); // 3
            await practice.bringToFront();
            await waitFor(async () => { await pressAt(practice, '#again'); await new Promise((r) => setTimeout(r, 200)); return /could not load your orders/.test(await textOf(practice, '#orders')); }, { label: 'the broken screen' }); // 4
            await sees(practice, '#fail', 'The call failed with 500');
            // Its server takes no payment: that is the last thing to try.
            await pressAt(practice, '#payNow');
            await sees(practice, '#paid', '(405)');
            // Nothing made this way outlives the tab.
            expect((await h.bg({ type: 'getRules' })).rules).toEqual([]);
        } finally { await site.close(); }
    });

    test('feature 21: while the popup opens, its tabs stand still under the pointer', async () => {
        const here = await openPopup(h, page);
        await here.evaluateOnNewDocument(() => {
            window.__tops = [];
            const look = () => { const el = document.getElementById('tabSettings'); if (el && document.styleSheets.length > 0 && el.getClientRects().length > 0) window.__tops.push(Math.round(el.getBoundingClientRect().top)); requestAnimationFrame(look); };
            requestAnimationFrame(look);
        });
        await here.reload({ waitUntil: 'load' });
        await sees(here, '#hereReal', 'Everything here is real');
        await new Promise((r) => setTimeout(r, 300));
        const tops = await here.evaluate(() => Array.from(new Set(window.__tops)));
        await here.close();
        expect(tops).toHaveLength(1);
    });

    test('features 8, 19 and 25: what is not real here, one press to undo it, and the scenario of all tabs', async () => {
        const id = await tabId(h, page);
        await ok(h, { type: 'setRules', rules: [{ ...mock('Card declined', '*/api/pay*', { statusCode: 402 }), id: 'pay', enabled: false }] });
        await ok(h, { type: 'saveScenario', scenario: { name: 'Payment fails', rules: ['pay'] } });
        await ok(h, { type: 'addNow', tabId: id, until: 'tab', rule: mock('Orders', '*/api/orders*', { statusCode: 503 }) });
        await settle(page, '/api/orders', (r) => r.status === 503);
        popup = await openPopup(h, page);
        await sees(popup, '#hereReal', /not real/);
        await sees(popup, '#here', 'until the tab closes');
        await shot(popup, 'popup-here');
        expect(await serious(popup)).toEqual([]);
        await press(popup, 'Undo', '#here');
        await settle(page, '/api/orders', (r) => r.status === 200);
        await popup.select('#hereScenario', (await h.bg({ type: 'getWork' })).work.scenarios[0].id);
        await settle(page, '/api/pay', (r) => r.status === 402);
        await popup.select('#hereScenario', '');
        await settle(page, '/api/pay', (r) => r.status === 200);
    });

    test('feature 1: a site it is kept from says so in red, with the button that puts it right', async () => {
        await ok(h, { type: 'setNever', site: '127.0.0.1', on: true });
        popup = await openPopup(h, page);
        await sees(popup, '#hereReal', 'never acts on this site');
        await pressAt(popup, '#openCheck');
        await sees(popup, '#here', 'Setup check');
        await shot(popup, 'popup-check');
        expect(await serious(popup)).toEqual([]);
        await press(popup, 'Take it off', '#here');
        await waitFor(async () => (await h.bg({ type: 'getWork' })).work.never.length === 0, { label: 'the site to be off the list' });
        await pressAt(popup, '#closeCheck');
    });

    test('feature 14: the old Chaos mode asks once whether to stay on this site only; and a strip offers to shake the mocks too', async () => {
        await ok(h, { type: 'settingsUpdated', settings: { chaosMode: { enabled: true, failureRate: 1 } } });
        await settle(page, '/api/any', (r) => !r.ok);
        popup = await openPopup(h, page);
        await sees(popup, '#hereShaky', 'on every site: 100%');
        await sees(popup, '#askNarrow', 'Only on 127.0.0.1');
        expect(await serious(popup)).toEqual([]);
        await press(popup, 'Only here', '#askNarrow');
        await waitFor(async () => (await h.bg({ type: 'getRules' })).settings.chaosMode.enabled === false, { label: 'the old switch to go' });
        const other = await h.browser.newPage();
        await other.goto(h.baseUrl.replace('127.0.0.1', 'localhost') + '/page', { waitUntil: 'load' });
        await settle(other, '/api/any', (r) => r.status === 200);
        await settle(page, '/api/any', (r) => !r.ok);
        await other.close();

        // Rules answered every call: nothing left to shake.
        const id = await tabId(h, page);
        await h.saveRule(mock('all', '*/api/*'));
        await ok(h, { type: 'setShaky', where: 'site', tabId: id, settings: { percent: 100, mix: ['500'] } });
        await settle(page, '/api/one', (r) => r.status === 200);
        const panel = await h.browser.newPage();
        await panel.goto(h.extUrl(`panel/panel.html?tab=${id}`), { waitUntil: 'load' });
        await sees(panel, '#shaky', /0 of \d+ calls? can be shaken, rules answered them all/);
        await press(panel, 'Shake my mocks too', '#shaky');
        await settle(page, '/api/one', (r) => r.status === 500);
        await press(panel, 'Stop', '#shaky');
        await settle(page, '/api/one', (r) => r.status === 200);
    });

    test('feature 21: in Chrome\'s own side panel, it opens on a click, follows the tab, and lets go when closed', async () => {
        const id = await tabId(h, page);
        const real = await h.browser.newPage();
        await real.evaluateOnNewDocument((tab) => { const query = chrome.tabs.query.bind(chrome.tabs); chrome.tabs.query = async (q) => (q && q.active ? [await chrome.tabs.get(tab)] : query(q)); }, id);
        await real.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        await real.waitForFunction(() => document.body.classList.contains('loaded'));
        await press(real, 'See the calls on this page');
        const target = await h.browser.waitForTarget((t) => t.url().endsWith('panel/panel.html'), { timeout: 10000 });
        const contexts = await h.extensionEval(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).map((c) => c.documentUrl));
        expect(contexts).toEqual([h.extUrl('panel/panel.html')]);
        const panel = await target.asPage();
        await page.bringToFront();
        await waitFor(() => panel.evaluate(() => window.SpliceTapPanel && window.SpliceTapPanel.feed.connected), { label: 'the side panel to reach the page' });
        await pageFetch(page, '/api/from-page');
        await sees(panel, '.call-list', '/api/from-page');
        // Pressing the page does not close it.
        await page.mouse.click(200, 200);
        await pageFetch(page, '/api/after-a-click');
        await sees(panel, '.call-list', '/api/after-a-click');
        // Another tab in front: the panel is about that one.
        const other = await h.openPage('/page2');
        await other.bringToFront();
        await waitFor(() => panel.evaluate((mine) => window.SpliceTapPanel.feed.tabId !== mine && window.SpliceTapPanel.feed.connected, id), { label: 'the panel to follow' });
        await pageFetch(other, '/api/from-other');
        await sees(panel, '.call-list', '/api/from-other');
        expect(await textOf(panel, '.call-list')).not.toMatch(/from-page/);
        await panel.evaluate(() => window.close()).catch(() => {});
        await waitFor(() => h.extensionEval(async () => Object.values(((await chrome.storage.session.get('spliceTapTabs')).spliceTapTabs) || {}).every((t) => !t.lookers)), { label: 'nobody to look any more' });
        await other.close();
    });
});
