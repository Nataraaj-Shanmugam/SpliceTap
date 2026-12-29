/**
 * The side panel (feature 21) and what is done from it: any call into a mock
 * in one press (2), why a rule did nothing (3), record and play back (4), just
 * for now (8), breaking a call (13), pause and send again (20), watches (24),
 * "is this real?" (25), and reload without SpliceTap (35).
 */
const { launch, waitFor, pageFetch, sleep, auditA11y } = require('./harness');
const { mock, clean, ok, openPanel, press, pressAt, textOf, sees, shot, settle } = require('./plan-driver');

jest.setTimeout(120000);

describe('the side panel', () => {
    let h;
    let page;
    let panel;
    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await clean(h); page = await h.openPage(); panel = await openPanel(h, page); await waitFor(() => panel.evaluate(() => window.SpliceTapPanel.feed.connected), { label: 'the panel to reach the page' }); });
    afterEach(async () => {
        const wrong = h.errors.filter((e) => e.where === 'panel');
        await panel.close().catch(() => {});
        await page.close().catch(() => {});
        expect(wrong).toEqual([]);
    });
    const inPage = (path, init) => pageFetch(page, path, init);

    test('features 2 and 8: a call becomes the same answer in one press; undo; keep as a rule', async () => {
        const real = await inPage('/api/orders?page=2');
        await sees(panel, '.call-list', '/api/orders?page=2');
        await sees(panel, '.call-list', '200');
        await press(panel, 'Mock', '.call-list');
        await sees(panel, '#now', 'Answers 200');
        h.requests.length = 0;
        const got = await settle(page, '/api/orders?page=2', () => h.requests.every((r) => r.path !== '/api/orders'));
        expect(JSON.stringify(got.body)).toBe(JSON.stringify(real.body));
        await sees(panel, '#real', /1 of \d+ calls here was not real|\d+ of \d+ calls here were not real/);
        await shot(panel, 'panel-calls');
        await press(panel, 'Keep as a rule', '#now');
        await waitFor(async () => (await h.bg({ type: 'getRules' })).rules.length === 1, { label: 'the rule to be kept' });
        await waitFor(async () => (await textOf(panel, '#now')) === null, { label: 'the strip to go' });
    });

    test('feature 2: ten picked calls make ten rules, and no sign-in header reaches one', async () => {
        await page.evaluate(() => Promise.all(Array.from({ length: 10 }, (_, i) => fetch('/api/item/' + i, { headers: { Authorization: 'Bearer secret-token' } }).then((r) => r.text()))));
        await sees(panel, '#show-all', '(10)');
        await panel.evaluate(() => { for (const box of document.querySelectorAll('.call input[type="checkbox"]')) if (!box.checked) box.click(); });
        await sees(panel, '#calls', '10 picked');
        await press(panel, 'Mock all');
        const rules = await waitFor(async () => { const r = (await h.bg({ type: 'getRules' })).rules; return r.length === 10 ? r : null; }, { label: 'ten rules' });
        expect(JSON.stringify(rules)).not.toMatch(/secret-token|authorization/i);
    });

    test('feature 13: broken from the menu, and what the page got against the real answer', async () => {
        await inPage('/api/orders');
        await sees(panel, '.call-list', '/api/orders');
        await pressAt(panel, '.call .more');
        await shot(panel, 'panel-menu');
        await press(panel, '500, server error', '[role="menu"]');
        await settle(page, '/api/orders', (r) => r.status === 500);
        await press(panel, 'GET /api/orders, 500', '.call-list');
        await sees(panel, '#one', 'It was not sent to the server.');
        await shot(panel, 'panel-one');
        await press(panel, '← All calls');
        await sees(panel, '.call-list', '500');
    });

    test('feature 3: why it was not changed, and the change that puts it right', async () => {
        await h.saveRule(mock('Orders are down', { url: '*/api/orders*', method: 'POST' }, { statusCode: 500 }));
        await inPage('/api/orders');
        await sees(panel, '.call-list', '/api/orders');
        await pressAt(panel, '.call .more');
        await press(panel, 'Why was this not changed?', '[role="menu"]');
        await sees(panel, 'dialog', /POST/);
        await shot(panel, 'panel-why');
        await press(panel, 'Let it take GET calls too', 'dialog');
        await settle(page, '/api/orders', (r) => r.status === 500);
    });

    test('feature 20: a paused request, edited, sent; twice at once; closing the panel lets go', async () => {
        await press(panel, 'Tools');
        await press(panel, 'Pause requests');
        await sleep(300);
        const call = inPage('/api/pay', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"amount":499}' });
        await sees(panel, '#heldList', 'Request held');
        await shot(panel, 'panel-held');
        await panel.evaluate(() => { const b = Array.from(document.querySelectorAll('#heldList textarea')).pop(); b.value = '{"amount":-1}'; });
        h.requests.length = 0;
        await press(panel, 'Send', '#heldList');
        expect((await call).status).toBe(200);
        const sent = h.requests.filter((r) => r.path === '/api/pay');
        expect(sent.map((r) => r.body)).toEqual(['{"amount":-1}']);
        // A call that cannot wait goes on, and says so.
        await page.evaluate(() => { const x = new XMLHttpRequest(); x.open('GET', '/api/at-once', false); x.send(); });
        await press(panel, 'Calls', '#tabs');
        await sees(panel, '.call-list', '/api/at-once');
        await pressAt(panel, '#show-all');
        await panel.evaluate(() => Array.from(document.querySelectorAll('.call')).find((c) => /at-once/.test(c.textContent)).querySelector('.call-main').click());
        await waitFor(() => panel.evaluate(() => /cannot wait/.test(document.body.innerText)), { label: 'why it was not paused' });
        await press(panel, 'Tools', '#tabs');
        // Edited so that a mock matches it: said before it is sent, and so it is.
        await h.saveRule({ ...mock('Free', '*/api/free', { body: { free: true } }) });
        const moved = inPage('/api/costly');
        await sees(panel, '#heldList', '/api/costly');
        await panel.evaluate(() => { const i = Array.from(document.querySelectorAll('#heldList input')).find((x) => /costly/.test(x.value)); i.value = i.value.replace('costly', 'free'); i.dispatchEvent(new Event('input', { bubbles: true })); });
        await sees(panel, '#heldList', '"Free" will answer it.');
        await press(panel, 'Send', '#heldList');
        expect((await moved).body).toEqual({ free: true });
        const waiting = inPage('/api/two');
        await sees(panel, '#heldList', '/api/two');
        const from = Date.now();
        await panel.close();
        expect((await waiting).status).toBe(200);
        expect(Date.now() - from).toBeLessThan(2500);
        panel = await openPanel(h, page);
    });

    test('feature 20: a finished call sent again, with the change beside the old answer', async () => {
        await inPage('/echo?x=1');
        await sees(panel, '.call-list', '/echo?x=1');
        await pressAt(panel, '.call .more');
        await press(panel, 'Send again', '[role="menu"]');
        await sees(panel, 'dialog', 'Sent from the page');
        await panel.evaluate(() => { const i = Array.from(document.querySelectorAll('dialog input[type="text"]')).find((x) => /echo/.test(x.value)); i.value = i.value.replace('x=1', 'x=2'); });
        h.requests.length = 0;
        await press(panel, 'Send', 'dialog');
        await sees(panel, 'dialog', /Before: 200/);
        expect(h.requests.filter((r) => r.path === '/echo').map((r) => r.path + r.query)).toEqual(['/echo?x=2']);
        await press(panel, 'Close', 'dialog');
    });

    test('feature 24: "exactly once" waits, and a second call is a cross with the time between', async () => {
        await inPage('/api/pay', { method: 'POST', body: '{"amount":499}' });
        await sees(panel, '.call-list', '/api/pay');
        await pressAt(panel, '.call .more');
        await press(panel, 'Watch it', '[role="menu"]');
        await press(panel, 'Watch', 'dialog .foot');
        await sees(panel, '#watches', '1 so far');
        await page.evaluate(() => Promise.all([1, 2].map(() => fetch('/api/pay', { method: 'POST', body: '{}' }).then((r) => r.text()))));
        await sees(panel, '#watches', /3 sent, \d+ ms apart/);
        // Beacons are not asked for: the browser's own function is untouched.
        expect(await page.evaluate(() => [Object.prototype.hasOwnProperty.call(window.navigator, 'sendBeacon'), /native code/.test(Function.prototype.toString.call(window.navigator.sendBeacon)), window.navigator.sendBeacon === window.Navigator.prototype.sendBeacon])).toEqual([false, true, true]);
        await shot(panel, 'panel-watches');
    });

    test('feature 4: record, stop, name, and the page shows the same data with its API gone', async () => {
        await press(panel, 'Tools');
        await press(panel, 'Record this tab');
        await press(panel, 'Record', 'dialog .foot');
        await sees(panel, '#recording', 'Recording');
        await sleep(400);
        await inPage('/api/orders?n=1');
        await sees(panel, '#recording', /1 call/);
        await press(panel, 'Stop and save', '#recording');
        await sees(panel, 'dialog', '1 call recorded');
        await panel.evaluate(() => { document.querySelector('dialog input[type="text"]').value = 'Tuesday'; });
        await press(panel, 'Save', 'dialog .foot');
        await waitFor(async () => (await h.bg({ type: 'getWork' })).work.scenarios.some((s) => s.name === 'Tuesday'), { label: 'the scenario' });
        await ok(h, { type: 'useScenario', id: (await h.bg({ type: 'getWork' })).work.scenarios[0].id, tabId: panel.tab });
        h.requests.length = 0;
        await settle(page, '/api/orders?n=1', () => h.requests.length === 0 || (h.requests.length = 0, false));
        await sees(panel, '#coverage', '1 of 1 answers used');
    });

    test('feature 26: mocks against the real server: off by default, reads only, one field taken, one ignored', async () => {
        await h.saveRule(mock('User mock', '*/api/readme-user', { body: { id: 1, name: 'mine', extra: true }, bodyText: '{"id":1,"name":"mine","extra":true}' }));
        await h.saveRule(mock('Same mock', '*/api/same', { body: { real: false, id: 9, name: 'x', keep: true, path: 'p' }, bodyText: '{"real":false,"id":9,"name":"x","keep":true,"path":"p"}' }));
        await h.saveRule(mock('Pay mock', { url: '*/api/pay', method: 'POST' }, { body: { ok: true }, bodyText: '{"ok":true}' }));
        const all = () => page.evaluate(async () => { await fetch('/api/pay', { method: 'POST', body: '{}' }); await fetch('/api/same'); return (await fetch('/api/readme-user')).text(); });
        await settle(page, '/api/same', (r) => r.body.id === 9);
        await settle(page, '/api/readme-user', (r) => r.body.name === 'mine');
        h.requests.length = 0;
        await all();
        await sleep(500);
        expect(h.requests.filter((r) => r.path.startsWith('/api/'))).toEqual([]); // off by default
        await panel.evaluate(() => window.SpliceTapPanel.show('tools'));
        await press(panel, 'Also ask the real server', '#tools');
        expect(JSON.parse(await all()).name).toBe('mine'); // the page still gets the mock
        await sees(panel, '#against', /1 mock of 3 differs from the real server, 1 not asked/);
        await all();
        await sleep(300);
        expect(h.requests.filter((r) => r.path.startsWith('/api/')).map((r) => `${r.method} ${r.path}`).sort()).toEqual(['GET /api/readme-user', 'GET /api/same']); // once each, and never the POST
        await press(panel, 'Show', '#against');
        await sees(panel, 'dialog', 'extra: Gone');
        await sees(panel, 'dialog', 'count: New field');
        await shot(panel, 'panel-against');
        await panel.evaluate(() => document.querySelector('dialog [aria-label^="Take: count:"]').click());
        const saved = await waitFor(async () => { const r = (await h.bg({ type: 'getRules' })).rules.find((x) => x.name === 'User mock'); return 'count' in r.response.body ? r : null; }, { label: 'the field to be in the mock' });
        expect(saved.response.body).toMatchObject({ id: 1, name: 'mine', extra: true, count: 3 });
        await panel.evaluate(() => document.querySelector('dialog [aria-label="Always ignore extra"]').click());
        await waitFor(async () => Object.keys((await h.bg({ type: 'getWork' })).work.ignored).length === 1, { label: 'the ignored field to be kept' });
        await press(panel, 'Close', 'dialog');
        await waitFor(() => panel.evaluate(() => !document.querySelector('dialog')), { label: 'the dialog to close, its messages not in the way' });
        await press(panel, 'Stop', '#against');
        await waitFor(async () => (await textOf(panel, '#against')) === null || !/differs/.test(await textOf(panel, '#against')), { label: 'the strip to go' });
    });

    test('feature 35: one load without SpliceTap, then never on this site, then back', async () => {
        await h.saveRule(mock('all', '*/api/*', { statusCode: 503 }));
        await settle(page, '/api/orders', (r) => r.status === 503);
        await press(panel, 'Tools');
        await press(panel, 'Reload without SpliceTap');
        await sees(panel, 'dialog', 'Does the page work now?');
        await waitFor(async () => (await inPage('/api/orders').catch(() => ({}))).status === 200, { label: 'the bare page' });
        await press(panel, 'It works. Never act on', 'dialog');
        await waitFor(async () => (await h.bg({ type: 'getWork' })).work.never.length === 1, { label: 'the Never list' });
        await waitFor(() => page.evaluate(() => window.localStorage.getItem('__splicetap_off__') === 'never'), { label: 'the site to be marked' });
        await page.reload({ waitUntil: 'load' });
        expect((await inPage('/api/orders')).status).toBe(200);
        await ok(h, { type: 'setNever', site: new URL(h.baseUrl).host, on: false });
        await waitFor(() => page.evaluate(() => window.localStorage.getItem('__splicetap_off__') === null), { label: 'the mark to go' });
        await page.reload({ waitUntil: 'load' });
        await settle(page, '/api/orders', (r) => r.status === 503);
    });

    test('works by keyboard at 320 px, and axe finds nothing serious, light and dark', async () => {
        await panel.setViewport({ width: 320, height: 700 });
        await waitFor(() => panel.evaluate(() => window.SpliceTapPanel.feed.connected), { label: 'the panel to reach the page' });
        await inPage('/api/orders');
        await h.bg({ type: 'addNow', tabId: panel.tab, rule: mock('n', '*/x') });
        await sees(panel, '.call-list', '/api/orders');
        expect(await panel.evaluate(() => document.documentElement.scrollWidth <= 320)).toBe(true);
        for (const theme of ['light', 'dark']) {
            const { settings } = await h.bg({ type: 'getRules' });
            await ok(h, { type: 'settingsUpdated', settings: { ...settings, theme } });
            await panel.evaluate(() => window.SpliceTapPanel.refresh());
            for (const tab of ['Calls', 'Rules', 'Watches', 'Tools']) {
                await press(panel, tab, '#tabs');
                const found = (await auditA11y(panel)).filter((v) => ['serious', 'critical'].includes(v.impact));
                expect([theme, tab, found]).toEqual([theme, tab, []]);
            }
            await press(panel, 'Calls', '#tabs');
            await shot(panel, `panel-320-${theme}`);
        }
        // The dialogs too.
        await press(panel, 'Tools', '#tabs');
        for (const [id, words] of [['#shakySet', 'Shaky network']]) {
            await pressAt(panel, id);
            await sees(panel, 'dialog', words);
            const box = await panel.evaluate(() => { const r = document.querySelector('dialog[open]').getBoundingClientRect(); const foot = document.querySelector('dialog[open] .primary').getBoundingClientRect(); return { left: r.left, right: r.right, wide: document.querySelector('dialog[open]').scrollWidth - document.querySelector('dialog[open]').clientWidth, foot: foot.right }; });
            expect(box.left).toBeGreaterThanOrEqual(0);
            expect(box.right).toBeLessThanOrEqual(320);
            expect(box.foot).toBeLessThanOrEqual(320);
            expect(box.wide).toBeLessThanOrEqual(0);
            expect((await auditA11y(panel)).filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([]);
            await press(panel, 'Cancel', 'dialog');
        }
        await press(panel, 'Calls', '#tabs');
        await panel.focus('#show-all');
        await panel.keyboard.press('Tab');
        expect(await panel.evaluate(() => document.activeElement.id)).toBe('show-changed');
        await panel.focus('.call .more');
        await panel.keyboard.press('Enter');
        await waitFor(() => panel.evaluate(() => document.activeElement.getAttribute('role') === 'menuitem'), { label: 'the menu to have the keyboard' });
        await panel.keyboard.press('ArrowDown');
        expect(await panel.evaluate(() => document.activeElement.getAttribute('role'))).toBe('menuitem');
        await panel.keyboard.press('Escape');
        expect(await panel.evaluate(() => document.activeElement.classList.contains('more'))).toBe(true);
    });

    test('no copy of any answer is kept once the panel is closed', async () => {
        const looking = () => h.extensionEval(async (id) => (((await chrome.storage.session.get('spliceTapTabs')).spliceTapTabs || {})[id] || {}).lookers || null, panel.tab);
        await waitFor(looking, { label: 'the panel to be known' });
        await panel.close();
        await waitFor(async () => (await looking()) === null, { label: 'nobody looking' });
        panel = await openPanel(h, page);
    });
});
