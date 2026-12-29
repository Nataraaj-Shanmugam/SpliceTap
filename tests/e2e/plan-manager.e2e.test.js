/**
 * The full-page manager in Chrome (features 1, 18, 19, 22, 28, 29, 32, 34).
 * What each section does with the background is in tests/plan-manager.test.js;
 * here: speed, files, workers, the real store, keyboard, contrast and width.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch, waitFor, auditA11y } = require('./harness');
const { mock, clean, ok, press, sees, shot, textOf } = require('./plan-driver');

jest.setTimeout(120000);

describe('the manager', () => {
    let h;
    let page;
    let dir;
    beforeAll(async () => { h = await launch(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-')); });
    afterAll(async () => { if (h) await h.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    beforeEach(async () => { await clean(h); });
    afterEach(async () => { if (page) await page.close().catch(() => {}); page = null; });
    const wrong = [];
    const open = async (hash = '#rules', width = 1400) => {
        page = await h.browser.newPage();
        wrong.length = 0;
        page.on('pageerror', (e) => wrong.push(String((e && e.stack) || e)));
        await page.setViewport({ width, height: 900 });
        await page.goto(h.extUrl('options/options.html' + hash), { waitUntil: 'load' });
        await page.waitForSelector('#main h2');
    };
    const go = (hash) => page.evaluate((x) => { window.location.hash = x; }, hash);
    const rules = async () => (await h.bg({ type: 'getRules' })).rules;
    const drop = async (name, text) => { const file = path.join(dir, name); fs.writeFileSync(file, text); const input = await page.waitForSelector('#importFile'); await input.uploadFile(file); };

    test('feature 22: 1,000 rules filter in under 100 ms; 200 switched off and put back in order', async () => {
        await ok(h, { type: 'setRules', rules: Array.from({ length: 1000 }, (_, i) => ({ ...mock('Rule ' + i, `*/api/${i}/*`), id: 'r' + i })) });
        await open();
        await sees(page, '#said', '1,000 rules');
        const ms = await page.evaluate(() => { const s = document.getElementById('search'); let worst = 0; for (const t of ['7', '77', '777', 'api', '']) { s.value = t; const from = performance.now(); s.dispatchEvent(new Event('input')); void document.body.offsetHeight; worst = Math.max(worst, performance.now() - from); } return worst; });
        expect(ms).toBeLessThan(100);
        await shot(page, 'manager-rules');
        const answer = await h.bg({ type: 'editRules', ids: Array.from({ length: 200 }, (_, i) => 'r' + (i * 3)), change: { enabled: false } });
        expect((await rules()).filter((r) => !r.enabled).length).toBe(200);
        await ok(h, { type: 'undoEdit', undo: answer.undo });
        expect((await rules()).map((r) => r.id + r.enabled)).toEqual(Array.from({ length: 1000 }, (_, i) => `r${i}true`));
        expect(wrong).toEqual([]);
    });

    test('feature 22: a rule is edited beside the list, and moved by keyboard', async () => {
        await ok(h, { type: 'setRules', rules: ['One', 'Two', 'Three'].map((n) => ({ ...mock(n, '*/' + n), id: n })) });
        await open();
        await press(page, 'Two', '#ruleList');
        await waitFor(() => page.evaluate(() => document.body.classList.contains('beside') && window.Manager.editor.isOpen()), { label: 'the form beside the list' });
        await shot(page, 'manager-beside');
        await page.keyboard.press('Escape');
        await waitFor(() => page.evaluate(() => !window.Manager.editor.isOpen()), { label: 'the form to close' });
        await page.focus('#ruleList .rule:nth-child(3) .handle');
        await page.keyboard.press('ArrowUp');
        await waitFor(async () => (await rules()).map((r) => r.id).join() === 'One,Three,Two', { label: 'the new order' });
    });

    test('feature 32: a YAML description through the worker; the same file twice changes nothing', async () => {
        await open('#import');
        const yaml = fs.readdirSync(path.join(__dirname, '..', 'fixtures', 'openapi')).find((f) => /\.ya?ml$/.test(f));
        await drop('shop.yaml', fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'openapi', yaml), 'utf8'));
        await sees(page, '#recognised', /OpenAPI|Swagger/);
        await page.evaluate(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => x.textContent === 'All'); if (b) b.click(); });
        await press(page, 'Go on');
        await sees(page, '#review', 'New');
        await shot(page, 'manager-review');
        expect((await auditA11y(page)).map((v) => v.id)).toEqual([]);
        await press(page, 'Bring in what is ticked');
        await sees(page, '#broughtIn', 'brought in');
        const before = await rules();
        expect(before.length).toBeGreaterThan(0);
        expect(before.some((r) => r.enabled)).toBe(false);
        await h.bg({ type: 'getEverything' });
        const exported = await page.evaluate(async () => { const all = await window.Kit.ask({ type: 'getEverything' }); return window.SpliceTapFormat.write({ ...window.SpliceTapTransfer.select(all, { all: true }), recordings: [], files: [] }, { app: '0.2.0' }); });
        await drop('again.splice.json', exported);
        await sees(page, '#recognised', 'SpliceTap');
        await sees(page, '#review', 'Already here');
        expect(await page.evaluate(() => document.querySelectorAll('#review input:checked').length)).toBe(0);
        expect(wrong).toEqual([]);
    });

    test('feature 32: a 50 MB HAR lists its hosts in under 5 s, and the page never stops', async () => {
        await open('#import');
        const body = 'x'.repeat(100 * 1024);
        const entries = Array.from({ length: 500 }, (_, i) => ({ startedDateTime: new Date(1767225600000 + i * 10).toISOString(), time: 5, request: { method: 'GET', url: `https://${i % 2 ? 'api' : 'static'}.shop.in/${i}`, headers: [], queryString: [] }, response: { status: 200, statusText: 'OK', headers: [], content: { mimeType: i % 2 ? 'application/json' : 'image/png', text: i % 2 ? JSON.stringify({ i, body }) : body } } }));
        await page.evaluate(() => { window.longest = 0; let last = performance.now(); setInterval(() => { const now = performance.now(); window.longest = Math.max(window.longest, now - last); last = now; }, 20); });
        const from = Date.now();
        await drop('big.har', JSON.stringify({ log: { version: '1.2', creator: { name: 'x', version: '1' }, entries } }));
        await waitFor(() => page.$('#goOn'), { label: 'the hosts', timeout: 20000 });
        const took = Date.now() - from;
        const longest = await page.evaluate(() => window.longest);
        console.log(`50 MB HAR: ${took} ms, longest stop of the page ${Math.round(longest)} ms`);
        expect(took).toBeLessThan(5000);
        expect(longest).toBeLessThan(1000);
    });

    test('feature 34: a 3 MB answer comes in as a file, is served, and its size shows', async () => {
        await open('#import');
        const text = JSON.stringify({ big: 'y'.repeat(3 * 1024 * 1024) });
        await drop('big.splice.json', JSON.stringify({ format: 'splicetap', version: 3, needs: { app: '0.2.0' }, rules: [{ ...mock('Big', '*/api/big*'), response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: text } }] }));
        await press(page, 'Bring in what is ticked');
        await sees(page, '#broughtIn', 'brought in');
        const [rule] = await rules();
        expect(rule.response.file).toMatchObject({ text: true, size: text.length });
        await ok(h, { type: 'editRules', ids: [rule.id], change: { enabled: true } });
        const site = await h.openPage();
        await waitFor(() => site.evaluate((n) => fetch('/api/big').then((r) => r.text()).then((t) => t.length === n), text.length), { label: 'the big answer' });
        await site.close();
        await go('#storage');
        await sees(page, '#kinds', /1, 3(\.\d)? MB/);
        await shot(page, 'manager-storage');
        expect(wrong).toEqual([]);
    });

    test('every section, light and dark, wide and at 320 px: nothing serious from axe, and no sideways scroll', async () => {
        await ok(h, { type: 'setRules', rules: [{ ...mock('A rule', '*/a'), id: 'a' }, { ...mock('Odd', '*/a'), id: 'b', enabled: false }] });
        await ok(h, { type: 'saveScenario', scenario: { name: 'Expired card', rules: ['a'] } });
        await ok(h, { type: 'saveEnvironments', environments: { names: ['QA', 'Dev'], values: [{ id: 'v1', name: 'host', values: { QA: 'qa.shop.in', Dev: 'localhost' } }], sites: [] } });
        await ok(h, { type: 'backupNow' });
        const found = [];
        for (const theme of ['light', 'dark']) {
            const { settings } = await h.bg({ type: 'getRules' });
            await ok(h, { type: 'settingsUpdated', settings: { ...settings, theme } });
            for (const width of theme === 'light' ? [1400, 320] : [1400]) {
                await open('#rules', width);
                for (const id of ['rules', 'scenarios', 'environments', 'import', 'export', 'packs', 'recordings', 'checks', 'storage', 'settings', 'setup', 'help']) {
                    await go('#' + id);
                    await waitFor(() => page.evaluate((x) => document.querySelector('#nav [aria-current="page"]').hash === '#' + x && document.getElementById('main').children.length > 1, id), { label: id });
                    await new Promise((r) => setTimeout(r, 250));
                    for (const v of (await auditA11y(page)).filter((x) => ['serious', 'critical'].includes(x.impact))) found.push([theme, width, id, v.id, v.targets, v.summary]);
                    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
                    if (over > 0) found.push([theme, width, id, `${over} px too wide`]);
                    if (width === 1400 || ['rules', 'settings'].includes(id)) await shot(page, `manager-${id}-${theme}-${width}`);
                }
                expect(wrong).toEqual([]);
                await page.close();
            }
        }
        expect(found).toEqual([]);
    });

    test('feature 1: in Chrome itself the setup check finds what is really so', async () => {
        const site = await h.openPage();
        await open('#setup');
        await waitFor(() => page.$('#check-shortcut'), { label: 'the check', timeout: 10000 });
        expect(await page.evaluate(() => ['chrome', 'access', 'page'].map((id) => document.getElementById('check-' + id).dataset.state))).toEqual(['ok', 'ok', 'ok']);
        expect(await textOf(page, '#oldTabs')).toBeNull();
        await site.close();
    });
});
