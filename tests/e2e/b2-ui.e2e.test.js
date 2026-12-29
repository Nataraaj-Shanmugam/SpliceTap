/**
 * Batch 2, group G6 "popup + panel": the per-tab status line (PER-58),
 * shadowing chips (PER-59), the capture to editor hand-off (PER-60), the
 * DevTools row actions (PER-57), and two fix-ups. (Bringing in a Requestly
 * export is in the manager now: deep-workflows and journeys-data.)
 *
 * The background's `explainMatch` is stood in for by wrapping
 * chrome.runtime.sendMessage in the popup page before it loads.
 * Tests that can only pass with the real thing are marked afterMerge.
 */

const { launch, pageFetch, waitFor, sleep, auditA11y } = require('./harness');

// The coordinator flips this to `test` once every group is merged.
const afterMerge = test; // flipped after the batch-2 merge

const POPUP_SIZE = { width: 400, height: 600 };

const rule = (id, overrides = {}) => ({
    id,
    name: `Rule ${id}`,
    enabled: true,
    type: 'mock',
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, headers: {}, body: {}, delay: 0, mode: 'static' },
    ...overrides
});

describe('batch 2: popup and DevTools panel', () => {
    let h;
    let popup;
    let page;
    let panel;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => {
        for (const p of [popup, page, panel]) if (p && !p.isClosed()) await p.close();
        popup = null;
        page = null;
        panel = null;
    });

    /**
     * Seed rules, then open a fresh popup at its real size. `beforeLoad` is a
     * function run in the popup page before any of its own script, which is
     * where a stub for a background message has to go.
     */
    async function openPopup(rules = [], { settings = {}, viewport = POPUP_SIZE, beforeLoad = null, beforeLoadArg = null, reset = true } = {}) {
        if (reset) await h.reset();
        await h.bg({ type: 'settingsUpdated', settings });
        for (const r of rules) await h.saveRule(r);
        popup = await h.browser.newPage();
        popup.on('pageerror', (e) => h.record({ where: 'popup', text: 'pageerror: ' + e.message }));
        popup.on('console', (m) => { if (m.type() === 'error') h.record({ where: 'popup', text: m.text() }); });
        await popup.setViewport(viewport);
        if (beforeLoad) await popup.evaluateOnNewDocument(beforeLoad, beforeLoadArg);
        await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        await popup.waitForSelector('#rulesContainer');
        await sleep(200);
        return popup;
    }

    /** Wait out transitions and move the pointer off everything, so an audit reads settled colours. */
    async function settle(p) {
        await p.mouse.move(0, 0);
        await p.evaluate(() => Promise.race([
            Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))),
            new Promise((resolve) => setTimeout(resolve, 2000))
        ]));
        await sleep(100);
    }

    const storedRules = async () => (await h.bg({ type: 'getRules' })).rules;
    const toastTexts = () => popup.evaluate(() =>
        Array.from(document.querySelectorAll('.toast:not(.closing)')).map((t) => t.innerText.replace(/\s+/g, ' ').trim()));

    // ============================================================ PER-58 ===
    describe('PER-58: the per-tab status line', () => {
        /** The id Chrome gave the test page's tab. */
        const tabIdOf = (p) => h.control.evaluate(async (url) => {
            const tabs = await chrome.tabs.query({});
            const tab = tabs.find((t) => t.url === url);
            return tab ? tab.id : null;
        }, p.url());

        /** The popup sees `tab` as the active tab, as it does when opened from the toolbar on that page. */
        const asActiveTab = (tab) => (arg) => {
            chrome.tabs.query = async () => [arg];
        };
        const statusText = () => popup.$eval('#tabStatus', (e) => (e.hidden ? null : e.textContent.trim()));

        test('says nothing has been intercepted on a tab with no traffic', async () => {
            await h.reset();
            page = await h.openPage();
            await openPopup([rule('users')], { beforeLoad: asActiveTab(), beforeLoadArg: { id: await tabIdOf(page), url: page.url(), active: true } });
            await waitFor(statusText, { label: 'the status line' });
            expect(await statusText()).toBe('Nothing intercepted on this tab yet');
        });

        test('counts what was intercepted on that tab and says how long ago', async () => {
            await h.reset();
            await h.saveRule(rule('users'));
            page = await h.openPage();
            await waitFor(async () => (await pageFetch(page, '/api/users')).marker === 'true', { label: 'mock active' });
            await pageFetch(page, '/api/users?again=1');
            const tabId = await tabIdOf(page);
            await waitFor(async () => (await h.bg({ type: 'getInterceptionLog', tabId })).entries.length >= 2, { label: 'two log entries' });

            await openPopup([], { reset: false, beforeLoad: asActiveTab(), beforeLoadArg: { id: tabId, url: page.url(), active: true } });
            await waitFor(async () => /^This tab: \d+ intercepted · last \d+ s ago$/.test(await statusText() || ''), { label: 'the status line' });
            const n = Number((await statusText()).match(/This tab: (\d+)/)[1]);
            expect(n).toBeGreaterThanOrEqual(2);

            // A new request moves the count on the next refresh.
            await pageFetch(page, '/api/users?third=1');
            await waitFor(async () => (await h.bg({ type: 'getInterceptionLog', tabId })).entries.length > n, { label: 'third entry' });
            await popup.click('#refreshBtn');
            await waitFor(async () => Number(((await statusText()) || '').match(/This tab: (\d+)/)?.[1]) > n, { label: 'the count to rise' });
        });

        test('counts only the active tab: another tab\'s traffic is not in it', async () => {
            await h.reset();
            await h.saveRule(rule('users'));
            page = await h.openPage();
            const other = await h.openPage();
            await waitFor(async () => (await pageFetch(other, '/api/users')).marker === 'true', { label: 'mock active' });
            await pageFetch(other, '/api/users?x=1');
            await waitFor(async () => (await h.bg({ type: 'getInterceptionLog' })).entries.length >= 2, { label: 'entries' });
            const quiet = await tabIdOf(page);
            await other.close();

            popup = await h.browser.newPage();
            await popup.evaluateOnNewDocument(asActiveTab(), { id: quiet, url: page.url(), active: true });
            await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
            await waitFor(statusText, { label: 'the status line' });
            expect(await statusText()).toBe('Nothing intercepted on this tab yet');
        });

        test('is a plain line under the header: not a live region, and no axe violations (dark and light)', async () => {
            for (const theme of ['dark', 'light']) {
                await h.reset();
                page = await h.openPage();
                await openPopup([rule('users')], { settings: { theme }, beforeLoad: asActiveTab(), beforeLoadArg: { id: await tabIdOf(page), url: page.url(), active: true } });
                await waitFor(statusText, { label: 'the status line' });
                const info = await popup.$eval('#tabStatus', (e) => ({
                    live: e.closest('[aria-live]'), prevIsHeader: e.previousElementSibling.classList.contains('header')
                }));
                expect(info).toEqual({ live: null, prevIsHeader: true });
                await settle(popup);
                expect(await auditA11y(popup)).toEqual([]);
                await popup.close();
                await page.close();
            }
        });
    });

    // ============================================================ PER-59 ===
    describe('PER-59: "Shadowed by" chips', () => {
        // Stands in for the background's explainMatch (another group) by answering it
        // in the popup page, and notes how many rows were on screen when each question was asked.
        const stubExplain = (cfg) => {
            const original = chrome.runtime.sendMessage.bind(chrome.runtime);
            window.__explainCalls = [];
            chrome.runtime.sendMessage = (message, ...rest) => {
                if (message && message.type === 'explainMatch') {
                    window.__explainCalls.push({ ruleId: message.ruleId, cards: document.querySelectorAll('.rule-card').length });
                    const answer = (cfg.needsUrl || []).includes(message.ruleId)
                        ? { success: true, needsUrl: true, shadowedBy: [] }
                        : { success: true, url: 'https://example.test/x', result: {}, shadowedBy: (cfg.shadows || {})[message.ruleId] || [], network: false };
                    return new Promise((resolve) => setTimeout(() => resolve(answer), cfg.delayMs || 0));
                }
                return original(message, ...rest);
            };
        };
        const calls = () => popup.evaluate(() => window.__explainCalls);
        const chips = () => popup.$$eval('.rule-card', (cards) => cards.map((c) => {
            const chip = c.querySelector('.rule-shadow-chip');
            return { id: c.dataset.ruleId, chip: chip ? chip.textContent : null };
        }));
        const RULES = [rule('broad', { name: 'Broad', match: { url: '*/api/*', method: 'GET' } }), rule('users', { name: 'Users' }), rule('rx', { name: 'Regex', match: { url: '/api\\/rx/', method: 'GET' } })];
        const CFG = { shadows: { users: [{ ruleId: 'broad', ruleName: 'Broad' }] }, needsUrl: ['rx'] };

        test('a shadowed rule\'s row says "Shadowed by <name>"; the rest do not, and a regex rule is never asked about', async () => {
            await openPopup(RULES, { beforeLoad: stubExplain, beforeLoadArg: CFG });
            await waitFor(async () => (await chips()).some((c) => c.chip), { label: 'a chip' });
            expect(await chips()).toEqual([
                { id: 'broad', chip: null },
                { id: 'users', chip: 'Shadowed by Broad' },
                { id: 'rx', chip: null }
            ]);
            expect((await calls()).map((c) => c.ruleId).sort()).toEqual(['broad', 'users']);
            // The chip sits on the detail line with the other chips, before the URL.
            expect(await popup.$eval('.rule-card[data-rule-id="users"] .rule-details', (d) =>
                d.querySelector('.rule-shadow-chip').nextElementSibling.classList.contains('rule-url'))).toBe(true);
        });

        test('it is asked after the rows are on screen: the first render does not wait for it', async () => {
            await openPopup(RULES, { beforeLoad: stubExplain, beforeLoadArg: { ...CFG, delayMs: 1500 } });
            // All three rows are drawn while the answers are still 1.5 s away...
            expect(await popup.$$eval('.rule-card', (c) => c.length)).toBe(3);
            expect((await chips()).every((c) => c.chip === null)).toBe(true);
            await waitFor(async () => (await calls()).length >= 1, { label: 'the first question' });
            // ...and every question was asked with all of them already there.
            expect((await calls()).every((c) => c.cards === 3)).toBe(true);
            await waitFor(async () => (await chips()).some((c) => c.chip), { label: 'the chip', timeout: 6000 });
        });

        test('typing in the search box does not ask again, and the chip survives the redraw', async () => {
            await openPopup(RULES, { beforeLoad: stubExplain, beforeLoadArg: CFG });
            await waitFor(async () => (await chips()).some((c) => c.chip), { label: 'a chip' });
            const before = (await calls()).length;
            await popup.type('#searchInput', 'users');
            await sleep(500);
            expect(await chips()).toEqual([{ id: 'users', chip: 'Shadowed by Broad' }]);
            expect((await calls()).length).toBe(before);
        });

        test('switching a rule on or off asks again, because who shadows whom has changed', async () => {
            await openPopup(RULES, { beforeLoad: stubExplain, beforeLoadArg: CFG });
            await waitFor(async () => (await calls()).length >= 2, { label: 'first pass' });
            const before = (await calls()).length;
            await popup.click('.rule-checkbox[data-rule-id="broad"]');
            await waitFor(async () => (await calls()).length >= before + 2, { label: 'a second pass' });
        });

        test.each(['dark', 'light'])('axe: shadow chips on an enabled and a disabled row (%s)', async (theme) => {
            await openPopup([RULES[0], { ...RULES[1], enabled: false }], {
                settings: { theme }, beforeLoad: stubExplain, beforeLoadArg: CFG
            });
            await waitFor(async () => (await chips()).some((c) => c.chip), { label: 'a chip' });
            await settle(popup);
            expect(await auditA11y(popup)).toEqual([]);
        });

        test('in forced colours the chip keeps an outline', async () => {
            await openPopup(RULES, { beforeLoad: stubExplain, beforeLoadArg: CFG });
            const cdp = await popup.createCDPSession();
            await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
            await waitFor(async () => (await chips()).some((c) => c.chip), { label: 'a chip' });
            expect(await popup.$eval('.rule-shadow-chip', (c) => window.getComputedStyle(c).borderTopWidth)).toBe('1px');
        });

        afterMerge('with the real background: a broad rule above a narrow one puts the chip on the narrow one', async () => {
            await openPopup([rule('broad', { name: 'Broad', match: { url: '*/api/*', method: 'GET' } }), rule('users', { name: 'Users' })]);
            await waitFor(async () => (await chips()).some((c) => c.chip), { label: 'a chip', timeout: 4000 });
            expect(await chips()).toEqual([{ id: 'broad', chip: null }, { id: 'users', chip: 'Shadowed by Broad' }]);
        });
    });

    // ============================================================ PER-60 ===
    describe('PER-60: capture to editor hand-off', () => {
        const ed = require('./editor-driver');

        /** `tab` is the active tab; Chrome says no to the side panel; window.close is recorded, not obeyed. */
        const handOffEnv = ({ tab }) => {
            window.__closed = 0;
            window.close = () => { window.__closed++; };
            chrome.tabs.query = async () => [tab];
            chrome.sidePanel.open = async () => { throw new Error('no side panel in this test'); };
        };
        const panels = async () => (await h.browser.pages()).filter((p) => p.url().includes('panel/panel.html'));

        /** A page on the test origin whose real response has been captured; returns its tab id. */
        async function pageWithCapture() {
            await h.reset();
            await h.bg({ type: 'setCaptureArmed', armed: true });
            page = await h.openPage();
            await waitFor(async () => {
                await pageFetch(page, '/api/readme-user');
                return (await h.bg({ type: 'getCaptures' })).captures.length >= 1;
            }, { label: 'a capture' });
            await h.bg({ type: 'setCaptureArmed', armed: false });
            return h.control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url).id, page.url());
        }

        async function clickCapture(action) {
            await popup.bringToFront();
            await popup.reload({ waitUntil: 'load' });
            await popup.waitForFunction(() => document.body.classList.contains('loaded'));
            await popup.evaluate(() => window.SpliceTapPopupHere.first);
            await popup.click('#tabData');
            await popup.waitForSelector(`[data-capture-action="${action}"]`);
            await popup.click(`[data-capture-action="${action}"]`);
        }

        test.each(['mock', 'patch'])('%s: opens the editor in the side panel with the rule and the captured body, still switching to the Rules tab', async (action) => {
            const tabId = await pageWithCapture();
            await openPopup([], { reset: false, beforeLoad: handOffEnv, beforeLoadArg: { tab: { id: tabId, url: page.url(), active: true } } });
            await clickCapture(action);

            const stored = await waitFor(async () => (await storedRules())[0], { label: 'the new rule' });
            const body = (await h.bg({ type: 'getCaptures' })).captures[0].body;
            await waitFor(async () => (await ed.findPanel(page)) && ed.isOpen(page), { label: 'the editor beside the page' });
            expect(page.panel.url()).toContain(`?tab=${tabId}`);
            expect(await ed.value(page, 'tmName')).toBe(stored.name);
            expect(JSON.parse(await ed.value(page, 'tmRefBody'))).toEqual(JSON.parse(body)); // shown pretty-printed
            if (action === 'patch') expect(await ed.value(page, 'tmMode')).toBe('patch');
            // Rules tab, as before, and the popup then closes.
            expect(await popup.$eval('#tabRules', (t) => t.getAttribute('aria-selected'))).toBe('true');
            await waitFor(() => popup.evaluate(() => window.__closed >= 1), { label: 'the popup to close' });
        });

        test('it works on a tab where SpliceTap cannot run, too', async () => {
            await pageWithCapture();
            const other = await h.browser.newPage();
            await other.goto('chrome://version/');
            const tabId = await h.control.evaluate(async () => (await chrome.tabs.query({ active: true })).find((t) => !t.url).id);
            await openPopup([], { reset: false, beforeLoad: handOffEnv, beforeLoadArg: { tab: { id: tabId, url: 'chrome://version/', active: true } } });
            await clickCapture('mock');
            const stored = await waitFor(async () => (await storedRules())[0], { label: 'the new rule' });
            await waitFor(async () => (await ed.findPanel(other)) && ed.isOpen(other), { label: 'the editor' });
            expect(await ed.value(other, 'tmName')).toBe(stored.name);
            await other.close();
        });

        test('a refused save hands nothing off', async () => {
            const tabId = await pageWithCapture();
            await openPopup([], { reset: false, beforeLoad: handOffEnv, beforeLoadArg: { tab: { id: tabId, url: page.url(), active: true } } });
            await popup.bringToFront();
            await popup.reload({ waitUntil: 'load' });
            await popup.waitForFunction(() => document.body.classList.contains('loaded'));
            await popup.evaluate(() => window.SpliceTapPopupHere.first);
            await popup.click('#tabData');
            await popup.waitForSelector('[data-capture-action="mock"]');
            await popup.evaluate(() => {
                const p = window.spliceTapPopup;
                const original = p.sendMessage.bind(p);
                p.sendMessage = async (m) => (m && m.type === 'saveRule' ? { success: false, error: 'nope' } : original(m));
            });
            await popup.click('[data-capture-action="mock"]');
            await waitFor(async () => (await toastTexts()).some((t) => /nope/.test(t)), { label: 'the refusal' });
            expect(await panels()).toEqual([]);
        });
    });

    // ============================================================ PER-57 ===
    describe('PER-57: DevTools panel row actions', () => {
        let tick = 0;
        const entry = (over) => ({
            ts: Date.now() + (tick++), url: `${h.baseUrl}/api/users`, method: 'GET',
            ruleId: 'users', ruleName: 'Rule users', ruleType: 'mock', status: 200, kind: 'rule', ...over
        });

        /** A rule, a real capture of /api/readme-user, and log entries for it and for other URLs. */
        async function openPanel({ width = 900, theme = 'dark', entries, keep = false } = {}) {
            if (!keep) await h.reset();
            await h.extensionEval((t) => chrome.storage.local.get('spliceTapSettings').then((r) =>
                chrome.storage.local.set({ spliceTapSettings: { ...(r.spliceTapSettings || {}), theme: t } })), theme);
            await h.saveRule(rule('users'));
            await h.bg({ type: 'setCaptureArmed', armed: true });
            page = await h.openPage();
            await waitFor(async () => {
                await pageFetch(page, '/api/readme-user');
                return (await h.bg({ type: 'getCaptures' })).captures.length >= 1;
            }, { label: 'a capture' });
            await h.bg({ type: 'setCaptureArmed', armed: false });
            // Saved only now: a rule answering the request would have stopped it being captured. The log
            // refuses entries for rules that do not exist, so the row's rule has to.
            await h.saveRule(rule('readme-user', { name: 'Readme user', match: { url: '*/api/readme-user*', method: 'GET' } }));

            const list = entries ? entries() : [
                entry({ url: `${h.baseUrl}/api/readme-user`, ruleId: 'readme-user', ruleName: 'Readme user' }),
                entry({ url: `${h.baseUrl}/api/users`, ruleId: 'users', ruleName: 'Rule users' }),
                entry({ url: `${h.baseUrl}/api/chaos`, ruleId: null, ruleName: 'Shaky network', ruleType: undefined, status: 'failed', kind: 'chaos' })
            ];
            await h.bg({ type: 'logInterceptionBatch', entries: list });
            panel = await h.browser.newPage();
            await panel.setViewport({ width, height: 800 });
            await panel.goto(h.extUrl('devtools/panel.html'), { waitUntil: 'load' });
            await panel.bringToFront();
            await waitFor(async () => (await panel.$$('#requestItems .request-item')).length >= list.length, { timeout: 8000, label: 'the rows' });
            // The capture list arrives just after the rows.
            if (!entries) await waitFor(() => panel.$('[data-tool="view"]'), { label: 'the View response button', timeout: 6000 });
        }
        const rowFor = (fragment) => panel.evaluateHandle((frag) =>
            Array.from(document.querySelectorAll('#requestItems .request-item')).find((r) => r.querySelector('.url-toggle').title.includes(frag)), fragment);
        const inRow = async (fragment, selector) => (await (await rowFor(fragment)).asElement()).$(selector);
        const announced = () => panel.$eval('#logAnnouncer', (e) => e.textContent);

        test('the rule name is a button that opens options.html?editRule=<id> in a new tab; a chaos row has none', async () => {
            await openPanel();
            const btn = await inRow('/api/users', '.rule-name');
            expect(await btn.evaluate((b) => ({ tag: b.tagName, text: b.textContent, label: b.getAttribute('aria-label') })))
                .toEqual({ tag: 'BUTTON', text: 'Rule users', label: 'Rule users, edit rule' });
            const chaos = await inRow('/api/chaos', '.rule-name');
            expect(await chaos.evaluate((b) => b.tagName)).toBe('SPAN');

            const opened = h.browser.waitForTarget((t) => t.url().includes('options/options.html?editRule=users'), { timeout: 8000 });
            await btn.click();
            const target = await opened;
            expect(target.url()).toBe(h.extUrl('options/options.html?editRule=users'));
            const editor = await target.page();
            if (editor) await editor.close();
        });

        test('Disable rule turns the rule off, says so, and offers Enable rule; again turns it back on', async () => {
            await openPanel();
            const btn = await inRow('/api/users', '[data-tool="toggle"]');
            expect(await btn.evaluate((b) => [b.textContent, b.getAttribute('aria-label')])).toEqual(['Disable rule', 'Disable rule Rule users']);
            await btn.click();
            await waitFor(async () => (await h.bg({ type: 'getRules' })).rules.find((r) => r.id === 'users').enabled === false, { label: 'the rule to be disabled' });
            expect(await announced()).toBe('Rule "Rule users" disabled.');
            expect(await (await inRow('/api/users', '[data-tool="toggle"]')).evaluate((b) => b.textContent)).toBe('Enable rule');
            // Other rules are untouched.
            expect((await h.bg({ type: 'getRules' })).rules.find((r) => r.id === 'readme-user').enabled).toBe(true);

            await (await inRow('/api/users', '[data-tool="toggle"]')).click();
            await waitFor(async () => (await h.bg({ type: 'getRules' })).rules.find((r) => r.id === 'users').enabled === true, { label: 'the rule to be enabled again' });
            expect(await announced()).toBe('Rule "Rule users" enabled.');
        });

        test('every row of that rule changes, and the button the keyboard is on keeps focus', async () => {
            await openPanel({ entries: () => [entry({ url: `${h.baseUrl}/api/users/a` }), entry({ url: `${h.baseUrl}/api/users/b` })] });
            await panel.evaluate(() => document.querySelectorAll('[data-tool="toggle"]')[0].focus());
            await panel.keyboard.press('Enter');
            await waitFor(async () => (await panel.$$eval('[data-tool="toggle"]', (els) => els.map((e) => e.textContent))).every((t) => t === 'Enable rule'), { label: 'both rows to change' });
            expect(await panel.evaluate(() => document.activeElement.dataset.tool)).toBe('toggle');
        });

        test('a rule that no longer exists reports the failure instead of pretending', async () => {
            await h.reset();
            await h.saveRule(rule('gone', { name: 'Gone rule' }));
            await openPanel({ entries: () => [entry({ ruleId: 'gone', ruleName: 'Gone rule', url: `${h.baseUrl}/api/gone` })], keep: true });
            await h.bg({ type: 'deleteRule', ruleId: 'gone' });
            await (await inRow('/api/gone', '[data-tool="toggle"]')).click();
            await waitFor(async () => /^Could not disable rule "Gone rule"/.test(await announced()), { label: 'a failure announcement' });
            expect(await (await inRow('/api/gone', '[data-tool="toggle"]')).evaluate((b) => b.textContent)).toBe('Disable rule');
        });

        test('View response is offered only for a URL that was captured, and shows status, headers and body read-only', async () => {
            await openPanel();
            expect(await inRow('/api/users', '[data-tool="view"]')).toBeNull();
            expect(await inRow('/api/chaos', '[data-tool="view"]')).toBeNull();
            const btn = await inRow('/api/readme-user', '[data-tool="view"]');
            expect(await btn.evaluate((b) => [b.textContent, b.getAttribute('aria-expanded'), b.getAttribute('aria-label')]))
                .toEqual(['View response', 'false', `View response, GET ${h.baseUrl}/api/readme-user`]);
            expect(await panel.$eval('.response-view', (v) => v.hidden)).toBe(true);

            await btn.click();
            const view = await panel.$eval('.response-view', (v) => ({
                hidden: v.hidden, role: v.getAttribute('role'), label: v.getAttribute('aria-label'),
                status: v.querySelector('.response-status').textContent,
                headers: v.querySelector('.response-headers').textContent,
                body: v.querySelector('.response-body').textContent,
                editable: !!v.querySelector('input, textarea, [contenteditable]')
            }));
            expect(view.hidden).toBe(false);
            expect(view).toMatchObject({ role: 'region', editable: false });
            expect(view.label).toBe(`Captured response for GET ${h.baseUrl}/api/readme-user`);
            expect(view.status).toMatch(/^200 /);
            expect(view.headers).toMatch(/content-type: application\/json/i);
            expect(JSON.parse(view.body)).toEqual({ user: { name: 'Real', role: 'user' }, count: 3 });
            // (the button is rebuilt when it opens, so ask for it again)
            const open = await inRow('/api/readme-user', '[data-tool="view"]');
            expect(await open.evaluate((b) => b.getAttribute('aria-expanded'))).toBe('true');
            expect(await open.evaluate((b) => document.getElementById(b.getAttribute('aria-controls')) === document.querySelector('.response-view'))).toBe(true);

            // A poll tick leaves it open.
            await sleep(3600);
            expect(await panel.$eval('.response-view', (v) => v.hidden)).toBe(false);
            await (await inRow('/api/readme-user', '[data-tool="view"]')).click();
            expect(await panel.$eval('.response-view', (v) => v.hidden)).toBe(true);
        });

        test('at 320 px nothing scrolls sideways with the actions and an open response in the rows', async () => {
            await openPanel({ width: 320 });
            await (await inRow('/api/readme-user', '[data-tool="view"]')).click();
            const g = await panel.evaluate(() => {
                const list = document.getElementById('requestsList');
                return {
                    listOk: list.scrollWidth <= list.clientWidth,
                    rows: Array.from(document.querySelectorAll('#requestItems .request-item')).map((r) => r.scrollWidth <= r.clientWidth),
                    urlW: Math.min(...Array.from(document.querySelectorAll('.request-url')).map((e) => e.getBoundingClientRect().width))
                };
            });
            expect(g.listOk).toBe(true);
            expect(g.rows.every(Boolean)).toBe(true);
            expect(g.urlW).toBeGreaterThan(200);
        });

        test('at 900 px the rule and time columns still start in the same place on every row', async () => {
            await openPanel({ width: 900 });
            await (await inRow('/api/readme-user', '[data-tool="view"]')).click();
            const lefts = await panel.$$eval('#requestItems .request-item', (rows) => rows.map((r) => [
                Math.round(r.querySelector('.rule-info').getBoundingClientRect().left),
                Math.round(r.querySelector('.timestamp').getBoundingClientRect().left)
            ]));
            expect(new Set(lefts.map((l) => l[0])).size).toBe(1);
            expect(new Set(lefts.map((l) => l[1])).size).toBe(1);
        });

        test.each([['dark', 900], ['light', 900], ['dark', 320], ['light', 320]])('axe: rows with the actions and an open response (%s theme, %d px)', async (theme, width) => {
            await openPanel({ width, theme });
            await (await inRow('/api/readme-user', '[data-tool="view"]')).click();
            await settle(panel);
            expect(await auditA11y(panel)).toEqual([]);
            await (await inRow('/api/users', '[data-tool="toggle"]')).click();
            await waitFor(async () => /disabled/.test(await announced()), { label: 'disabled' });
            await settle(panel);
            expect(await auditA11y(panel)).toEqual([]);
        });
    });

    // ================================================ fix-up: badge colour ===
    describe('fix-up: a disabled rule\'s type badge is neutral in both themes', () => {
        const TYPES = ['mock', 'block', 'delay', 'redirect', 'headers', 'queryparams', 'requestBody'];
        const sample = (type) => ({
            mock: rule('mock'),
            block: { id: 'block', name: 'Block', enabled: true, type: 'block', match: { url: '*/b*', method: 'GET' } },
            delay: { id: 'delay', name: 'Delay', enabled: true, type: 'delay', delayMs: 100, match: { url: '*/d*', method: 'GET' } },
            redirect: { id: 'redirect', name: 'Redirect', enabled: true, type: 'redirect', redirect: { destination: 'https://example.test/x' }, match: { url: '*/r*', method: 'GET' } },
            headers: { id: 'headers', name: 'Headers', enabled: true, type: 'headers', headersMod: { request: [], response: [{ op: 'set', name: 'X-A', value: '1' }] }, match: { url: '*/h*', method: 'GET' } },
            queryparams: { id: 'queryparams', name: 'Query', enabled: true, type: 'queryparams', queryParams: { add: [{ key: 'a', value: '1' }], remove: [] }, match: { url: '*/q*', method: 'GET' } },
            requestBody: { id: 'requestBody', name: 'Body', enabled: true, type: 'requestBody', requestBody: { mode: 'static', body: { a: 1 } }, match: { url: '*/rb*', method: 'POST' } }
        })[type];
        const badgeColours = () => popup.$$eval('.rule-card', (cards) => cards.map((c) => {
            const b = c.querySelector('.rule-type-badge');
            const chip = document.createElement('span');
            chip.style.color = 'var(--text-muted)';
            document.body.appendChild(chip);
            const muted = window.getComputedStyle(chip).color;
            chip.remove();
            return { id: c.dataset.ruleId, disabled: c.classList.contains('disabled'), color: window.getComputedStyle(b).color, muted };
        }));

        test.each(['light', 'dark'])('every type, %s theme: disabled is the muted colour, enabled keeps its own', async (theme) => {
            const rules = [];
            for (const t of TYPES) {
                rules.push({ ...sample(t), enabled: true, id: `${t}-on`, name: `${t} on` });
                rules.push({ ...sample(t), enabled: false, id: `${t}-off`, name: `${t} off` });
            }
            await openPopup(rules, { settings: { theme } });
            const seen = await badgeColours();
            expect(seen).toHaveLength(rules.length);
            for (const s of seen) {
                if (s.disabled) expect({ id: s.id, neutral: s.color === s.muted }).toEqual({ id: s.id, neutral: true });
                else expect({ id: s.id, neutral: s.color === s.muted }).toEqual({ id: s.id, neutral: false });
            }
        });
    });

    test('ran without errors', async () => {
        await openPopup([rule('a')]);
        // Until the importer group merges, popup.html's <script src="../src/importers/requestly.js"> 404s on
        // every popup load. That one message is expected here and goes away with the merge.
        // Likewise the background logs an error for each explainMatch it does not know yet (the popup asks
        // once per popup, then stops).
        const beforeMerge = (e) => (e.where !== 'page' && /ERR_FILE_NOT_FOUND/.test(e.text))
            || /Unknown message type: explainMatch/.test(e.text);
        expect(h.allErrors.filter((e) => !beforeMerge(e))).toEqual([]);
    });
});
