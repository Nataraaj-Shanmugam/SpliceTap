/* global location, history */
/**
 * P6-4, in a real browser: each tab's badge counts the distinct rules that
 * fired on it since its last top-level navigation, with a tooltip that says
 * so; a tab where nothing fired shows the global badge; a navigation starts
 * the count again; CHAOS still wins on every tab. Then the popup's "This
 * tab" line as a disclosure for the list of rules that fired there, and axe.
 *
 * The badge is read back with chrome.action.getBadgeText / getTitle from an
 * extension page, per tab and globally.
 */

const { launch, pageFetch, waitFor, sleep, auditA11y } = require('./harness');

const POPUP_SIZE = { width: 400, height: 600 };
const TEAL = [14, 116, 144, 255];

const mock = (id, overrides = {}) => ({
    id,
    name: `Mock ${id}`,
    enabled: true,
    type: 'mock',
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, headers: {}, body: { from: id }, delay: 0, mode: 'static' },
    ...overrides
});

describe('P6-4: the per-tab badge', () => {
    let h;
    let page;
    let other;
    let popup;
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
        for (const p of [page, other, popup]) if (p && !p.isClosed()) await p.close();
        page = null;
        other = null;
        popup = null;
        await h.bg({ type: 'settingsUpdated', settings: baseSettings });
    });

    const tabIdOf = (p) => h.control.evaluate(async (url) => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => t.url === url);
        return tab ? tab.id : null;
    }, p.url());

    /** What the toolbar shows: for one tab, or (tabId null) the global default. */
    const badge = (tabId) => h.control.evaluate(async (id) => {
        const details = id === null ? {} : { tabId: id };
        return {
            text: await chrome.action.getBadgeText(details),
            title: await chrome.action.getTitle(details),
            color: await chrome.action.getBadgeBackgroundColor(details)
        };
    }, tabId);

    async function seed(rules) {
        await h.reset();
        for (const r of rules) await h.saveRule(r);
        page = await h.openPage();
        await h.waitForRulesInPage(page, rules.filter((r) => r.type === 'mock').map((r) => r.id));
        return tabIdOf(page);
    }

    test('a mocked fetch shows on its tab only: the count, in teal, with a tooltip that says so', async () => {
        const tabId = await seed([mock('users'), mock('orders'), mock('idle')]);
        other = await h.openPage('/page2');
        const otherId = await tabIdOf(other);

        expect((await pageFetch(page, '/api/users?token=s3cret')).marker).toBe('true');
        await pageFetch(page, '/api/users?n=2');
        await pageFetch(page, '/api/orders');

        const mine = await waitFor(async () => {
            const b = await badge(tabId);
            return b.text === '2' && /\(3 requests\)/.test(b.title) ? b : null;
        }, { label: 'the tab\'s badge to count two rules' });
        expect(mine.title).toBe('SpliceTap: 2 rules fired on this tab (3 requests); 3 rules on');
        expect(mine.color).toEqual(TEAL);

        // The other tab, and the global default, still count the rules on.
        expect(await badge(otherId)).toMatchObject({ text: '3', title: 'SpliceTap: 3 rules on' });
        expect(await badge(null)).toMatchObject({ text: '3', title: 'SpliceTap: 3 rules on' });

        // What the popup's list reads: the URL redacted, as the log is.
        const hits = await h.bg({ type: 'getTabHits', tabId });
        expect(hits.rules.map((r) => [r.ruleId, r.hits])).toEqual([['users', 2], ['orders', 1]]);
        expect(JSON.stringify(hits)).not.toMatch(/s3cret/);
    });

    test('a navigation starts the count again; a fragment change does not', async () => {
        const tabId = await seed([mock('users'), mock('orders')]);
        await pageFetch(page, '/api/users');
        await waitFor(async () => (await badge(tabId)).text === '1', { label: 'the count' });

        // Same document, new fragment (Chrome reports it as 'loading' with
        // the new URL): the same page, the same count.
        await page.evaluate(() => { location.hash = 'section'; });
        await sleep(400);
        expect((await badge(tabId)).text).toBe('1');

        // A same-document navigation to a new URL (history.pushState) is a new page.
        await page.evaluate(() => { history.pushState({}, '', '/page?view=2'); });
        await waitFor(async () => (await badge(tabId)).title === 'SpliceTap: 2 rules on', { label: 'reset on pushState' });
        await pageFetch(page, '/api/users');
        await waitFor(async () => (await badge(tabId)).text === '1', { label: 'counting again' });

        // A new document: back to the global badge.
        await page.goto(h.baseUrl + '/page2', { waitUntil: 'load' });
        const after = await waitFor(async () => {
            const b = await badge(tabId);
            return b.title === 'SpliceTap: 2 rules on' ? b : null;
        }, { label: 'the tab back on the global badge' });
        expect(after.text).toBe('2');
        expect((await h.bg({ type: 'getTabHits', tabId })).rules).toEqual([]);

        // It counts again from there, and a reload resets it again.
        await h.waitForRulesInPage(page, ['orders']);
        await pageFetch(page, '/api/orders');
        await waitFor(async () => (await badge(tabId)).title.startsWith('SpliceTap: 1 rule fired'), { label: 'the new count' });
        await page.reload({ waitUntil: 'load' });
        await waitFor(async () => (await badge(tabId)).title === 'SpliceTap: 2 rules on', { label: 'reset on reload' });
    });

    test('CHAOS outranks the tab\'s count, and the count is back when chaos is off', async () => {
        const tabId = await seed([mock('users')]);
        await pageFetch(page, '/api/users');
        await waitFor(async () => (await badge(tabId)).text === '1' && (await badge(tabId)).color[0] === TEAL[0], { label: 'the count' });

        await h.bg({ type: 'settingsUpdated', settings: { ...baseSettings, chaosMode: { enabled: true, failureRate: 0.01 } } });
        const chaos = await waitFor(async () => {
            const b = await badge(tabId);
            return b.text === 'CHAOS' ? b : null;
        }, { label: 'CHAOS on the tab' });
        expect(chaos.title).toBe('SpliceTap: chaos mode is on (1% of requests fail); 1 rule fired on this tab (1 request); 1 rule on');
        expect((await badge(null)).text).toBe('CHAOS');

        await h.bg({ type: 'settingsUpdated', settings: { ...baseSettings, chaosMode: { enabled: false, failureRate: 0.01 } } });
        await waitFor(async () => (await badge(tabId)).text === '1', { label: 'the count back' });
    });

    test('closing the tab drops its counts', async () => {
        const tabId = await seed([mock('users')]);
        await pageFetch(page, '/api/users');
        await waitFor(async () => (await h.bg({ type: 'getTabHits', tabId })).rules.length === 1, { label: 'the hit' });
        await page.close();
        await waitFor(async () => {
            const stored = await h.control.evaluate(() => chrome.storage.session.get('spliceTapTabHits'));
            return !Object.keys(stored.spliceTapTabHits || {}).includes(String(tabId));
        }, { label: 'the closed tab gone from session storage' });
    });

    describe('the popup\'s "fired on this tab" list', () => {
        /** The popup sees `tab` as the active tab, as it does when opened from the toolbar on that page. */
        const asActiveTab = () => (arg) => { chrome.tabs.query = async () => [arg]; };

        async function openPopupFor(tabId, url) {
            popup = await h.browser.newPage();
            popup.on('pageerror', (e) => h.record({ where: 'popup', text: 'pageerror: ' + e.message }));
            popup.on('console', (m) => { if (m.type() === 'error') h.record({ where: 'popup', text: m.text() }); });
            await popup.setViewport(POPUP_SIZE);
            await popup.evaluateOnNewDocument(asActiveTab(), { id: tabId, url, active: true });
            await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
            await popup.waitForSelector('#rulesContainer');
            await sleep(300); // past the popup's opening fade, which axe would read mid-way
        }

        test('the line is a disclosure: it opens the list (name, hits, last URL) and announces it', async () => {
            const tabId = await seed([mock('users'), mock('orders')]);
            await pageFetch(page, '/api/users?token=s3cret');
            await pageFetch(page, '/api/users?n=2');
            await pageFetch(page, '/api/orders');
            await waitFor(async () => (await h.bg({ type: 'getTabHits', tabId })).requests === 3, { label: 'three hits' });

            await openPopupFor(tabId, page.url());
            await popup.waitForSelector('#tabFiredToggle');
            const toggle = await popup.$eval('#tabFiredToggle', (b) => ({
                tag: b.tagName, expanded: b.getAttribute('aria-expanded'), controls: b.getAttribute('aria-controls'),
                text: b.textContent.trim(), line: document.getElementById('tabStatus').textContent.trim()
            }));
            expect(toggle).toMatchObject({ tag: 'BUTTON', expanded: 'false', controls: 'tabFiredPanel' });
            expect(toggle.line).toMatch(/^This tab: \d+ intercepted · last \d+ s ago$/);
            expect(await popup.$eval('#tabFiredPanel', (p) => p.hidden)).toBe(true);

            // By keyboard: focus it and press Enter.
            await popup.focus('#tabFiredToggle');
            await popup.keyboard.press('Enter');
            await waitFor(() => popup.$eval('#tabFiredPanel', (p) => !p.hidden), { label: 'the list open' });
            expect(await popup.$eval('#tabFiredToggle', (b) => b.getAttribute('aria-expanded'))).toBe('true');
            const panel = await popup.$eval('#tabFiredPanel', (p) => ({
                label: document.getElementById(p.getAttribute('aria-labelledby')).textContent.trim(),
                summary: p.querySelector('#tabFiredSummary').textContent.trim(),
                items: [...p.querySelectorAll('.tab-fired-item')].map((li) => ({
                    name: li.querySelector('.tf-name').textContent.trim(),
                    hits: li.querySelector('.tf-hits').textContent.trim(),
                    url: li.querySelector('.tf-url').textContent.trim()
                }))
            }));
            expect(panel.label).toBe('Rules that fired on this tab');
            expect(panel.summary).toBe('2 rules fired since this tab last loaded (3 requests).');
            expect(panel.items).toEqual([
                { name: 'Mock users', hits: '2 hits', url: expect.stringMatching(/^last URL .*\/api\/users\?n=2$/) },
                { name: 'Mock orders', hits: '1 hit', url: expect.stringMatching(/^last URL .*\/api\/orders$/) }
            ]);
            await waitFor(async () => (await popup.$eval('#liveRegion', (r) => r.textContent))
                === '2 rules fired since this tab last loaded (3 requests). Mock users, 2 hits; Mock orders, 1 hit.', { label: 'the announcement' });

            const violations = await auditA11y(popup);
            expect(violations).toEqual([]);

            // Closing it again.
            await popup.click('#tabFiredToggle');
            expect(await popup.$eval('#tabFiredToggle', (b) => b.getAttribute('aria-expanded'))).toBe('false');
            expect(await popup.$eval('#tabFiredPanel', (p) => p.hidden)).toBe(true);
            expect(h.errors.filter((e) => e.where === 'popup')).toEqual([]);
        });

        test('the redacted URL is what the list shows', async () => {
            const tabId = await seed([mock('users')]);
            await pageFetch(page, '/api/users?token=s3cret');
            await waitFor(async () => (await h.bg({ type: 'getTabHits', tabId })).requests === 1, { label: 'the hit' });
            await openPopupFor(tabId, page.url());
            await popup.waitForSelector('#tabFiredToggle');
            await popup.click('#tabFiredToggle');
            const url = await popup.$eval('.tab-fired-item .tf-url', (e) => e.textContent);
            expect(url).not.toMatch(/s3cret/);
            expect(url).toMatch(/token=/);
        });

        test('a tab where nothing was intercepted keeps the plain line, with no disclosure', async () => {
            const tabId = await seed([mock('users')]);
            await openPopupFor(tabId, page.url());
            await waitFor(() => popup.$eval('#tabStatus', (e) => !e.hidden && e.textContent.trim() === 'Nothing intercepted on this tab yet'), { label: 'the line' });
            expect(await popup.$('#tabFiredToggle')).toBeNull();
            expect(await auditA11y(popup)).toEqual([]);
        });
    });
});
