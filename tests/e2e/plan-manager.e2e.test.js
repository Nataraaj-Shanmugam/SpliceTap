/**
 * The full-page manager in Chrome (features 1, 18, 19, 22, 28, 29, 32, 34).
 * What each section does with the background is in tests/plan-manager.test.js;
 * here: speed, files, workers, the real store, keyboard, contrast and width.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch, waitFor, auditA11y, sleep } = require('./harness');
const Format = require('../../src/format');
const { download } = require('./journeys-driver');
const { mock, clean, ok, press, pressAt, sees, shot, settle, textOf } = require('./plan-driver');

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

    test('feature 29: a newer version of a pack updates in place: 3 new, 2 changed, 1 gone, and 1 of mine kept', async () => {
        const of = (id, body = id) => mock(id, `*/api/${id}*`, { body });
        const pack = (version, rules) => Format.write({ rules, scenarios: [], environments: { names: [], values: [], sites: [] }, recordings: [], files: [], watches: [], pack: { id: 'qa', name: 'QA mocks', version, notes: 'For everyone' } }, { app: '0.2.0' });
        await open('#import');
        await drop('qa-1.json', pack('1', [of('same'), of('one'), of('two'), of('gone'), of('edited')]));
        await press(page, 'Bring in what is ticked');
        await sees(page, '#broughtIn', 'brought in');
        await ok(h, { type: 'saveRule', rule: { ...(await rules()).find((r) => r.id === 'edited'), response: { mode: 'static', statusCode: 200, headers: {}, body: 'mine' } } });
        await page.close();
        await open('#import');
        await drop('qa-2.json', pack('2', [of('same'), of('one', 'newer'), of('two', 'newer'), of('edited', 'theirs'), of('n1'), of('n2'), of('n3')]));
        await sees(page, '#main', 'You have version 1 of "QA mocks". This is version 2.');
        await sees(page, '#review', 'Changed here and in the file');
        await shot(page, 'manager-pack');
        await page.evaluate(() => { const s = document.querySelector('#review select[aria-label="Which edited"]'); s.value = 'mine'; s.dispatchEvent(new Event('change')); });
        await press(page, 'Update the pack');
        await sees(page, '#main', /[Uu]pdated|brought in/);
        const now = Object.fromEntries((await rules()).map((r) => [r.id, r.response.body]));
        expect(now).toEqual({ same: 'same', one: 'newer', two: 'newer', edited: 'mine', n1: 'n1', n2: 'n2', n3: 'n3' });
        await go('#packs');
        await sees(page, '#packs', 'version 2');
        await sees(page, '#packs', '1 changed here');
        expect(wrong).toEqual([]);
    });

    test('feature 29: a pack linked to a file: saved there twice it is the same to the byte; changed by someone else, it says so', async () => {
        await ok(h, { type: 'setRules', rules: [{ ...mock('one', '*/api/one'), id: 'one' }] });
        const made = await ok(h, { type: 'savePack', pack: { name: 'Team', version: '1' }, rules: ['one'] });
        await open('#packs');
        // Chrome's own window cannot be pressed in a test; the file is real, in the site's own folder.
        await page.evaluate(async () => {
            const dir = await window.navigator.storage.getDirectory();
            window.__file = await dir.getFileHandle('team.splice.json', { create: true });
            window.showSaveFilePicker = async () => window.__file;
            for (const name of ['queryPermission', 'requestPermission']) if (!window.FileSystemHandle.prototype[name]) window.FileSystemHandle.prototype[name] = async () => 'granted';
        });
        const text = () => page.evaluate(async () => (await window.__file.getFile()).text());
        await sees(page, '#packs', 'Team');
        await press(page, 'Link a file', '#packs');
        const pass = () => page.evaluate(() => { const b = document.querySelector('dialog[open] .primary'); if (b) b.click(); return !!b; });
        await waitFor(async () => { await pass(); return (await text()).length > 0; }, { label: 'the file to be written' });
        const first = await text();
        expect(JSON.parse(first).pack.name).toBe('Team');
        await sees(page, '#packs', 'The same as here');
        await page.evaluate(() => document.querySelectorAll('.toast').forEach((x) => x.remove()));
        await press(page, 'Save to the linked file', '#packs');
        // Someone else changes the file once this save is over, not in the middle of it.
        await waitFor(async () => { await pass(); return page.evaluate(() => !document.querySelector('dialog[open]') && Array.from(document.querySelectorAll('.toast')).some((x) => /Saved to/.test(x.textContent))); }, { label: 'the second save' });
        await sleep(300);
        await sees(page, '#packs', 'The same as here');
        expect(await text()).toBe(first);
        await page.evaluate(async (t) => { const s = await window.__file.createWritable(); await s.write(t.replace('"version": "1"', '"version": "2"').replace('"version":"1"', '"version":"2"')); await s.close(); window.dispatchEvent(new Event('focus')); }, first);
        await sees(page, '#packs', 'The linked file has changed.');
        await press(page, 'Open what changed', '#packs');
        await sees(page, '#main', /version 1 of "Team". This is version 2/);
        expect([!!made, wrong]).toEqual([true, []]);
    });

    test('feature 22: a folder removed by mistake comes back; the page tag and Shaky network are switched here', async () => {
        await ok(h, { type: 'saveGroup', group: { id: 'g', name: 'Checkout' } });
        await ok(h, { type: 'setRules', rules: [{ ...mock('one', '*/api/one'), id: 'one', groupId: 'g' }], groups: [{ id: 'g', name: 'Checkout', enabled: true }] });
        await open('#rules');
        await press(page, 'Folders');
        await press(page, 'Remove', 'dialog');
        await waitFor(async () => (await h.bg({ type: 'getRules' })).groups.length === 0, { label: 'the folder to go' });
        await press(page, 'Undo');
        await waitFor(async () => { const now = await h.bg({ type: 'getRules' }); return now.groups.length === 1 && now.rules[0].groupId === 'g'; }, { label: 'the folder to be back with its rule' });
        await page.keyboard.press('Escape');
        await go('#settings');
const flip = async (id) => { const at = `[data-setting="${id}"] button`; await page.waitForSelector(at); await page.$eval(at, (b) => b.click()); };
        await flip('chaos');
        await waitFor(async () => { const { settings } = await h.bg({ type: 'getRules' }); return settings.chaosMode && settings.chaosMode.enabled && settings.chaosMode.failureRate; }, { label: 'shaky network to be on' });
        expect((await h.bg({ type: 'getRules' })).settings.chaosMode.failureRate).toBeLessThanOrEqual(1);
        await flip('pageTag');
        await waitFor(async () => (await h.bg({ type: 'getRules' })).settings.pageTag === true, { label: 'the tag to be on' });
        expect(wrong).toEqual([]);
    });

    test('features 28 and 31: rules go out as a Playwright test, masked, and as a file that comes back the same', async () => {
        await ok(h, { type: 'setRules', rules: [{ ...mock('Orders', '*/api/orders*', { body: '{"token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop","email":"priya@shop.in"}' }), id: 'o' }] });
        await open('#export');
        await page.select('#exportAs', 'playwright');
        await pressAt(page, '#exportGo');
        await sees(page, 'dialog', 'Email');
        await shot(page, 'manager-private');
        await press(page, 'Make it', 'dialog');
        await sees(page, '#code', "require('@playwright/test')");
        const code = await textOf(page, '#code');
        expect(code).not.toMatch(/eyJzdWIi|priya@/);
        const { name, text } = await (async () => { await page.evaluate(() => { Array.from(document.querySelectorAll('#exported button')).find((b) => b.textContent === 'Save the file').id = 'saveCode'; }); return download(h, page, '#saveCode'); })();
        expect([/\.spec\.js$/.test(name), text.includes('/api/orders') || text.includes('api')]).toEqual([true, true]);
        expect(() => new Function(text.replace(/^const .*require.*$/gm, '').replace(/^module\.exports.*$/gm, ''))).not.toThrow();
        expect(wrong).toEqual([]);
    });

    test('feature 22: everything deleted by mistake comes back from a backup', async () => {
        await ok(h, { type: 'setRules', rules: [{ ...mock('Kept', '*/api/kept*'), id: 'k' }] });
        await ok(h, { type: 'saveScenario', scenario: { name: 'A day', rules: ['k'] } });
        await open('#storage');
        await pressAt(page, '#backupNow');
        await sees(page, '#backups', '1 rule, 1 scenario');
        await ok(h, { type: 'setRules', rules: [] });
        await press(page, 'Put it all back', '#backups');
        await press(page, 'Put it back', 'dialog');
        await waitFor(async () => (await rules()).length === 1, { label: 'the rule to be back' });
        const site = await h.openPage();
        await settle(site, '/api/kept', (r) => r.marker === 'true');
        await site.close();
        expect((await h.bg({ type: 'getWork' })).work.scenarios.map((s) => s.name)).toEqual(['A day']);
    });

    test('feature 9: an environment made in the manager fills a rule, and an unknown name sends no token', async () => {
        await ok(h, { type: 'setRules', rules: [{ ...mock('By name', '*{{env.path}}*', { body: 'env' }), id: 'e' }, { ...mock('Unknown', '*{{env.nope}}*', { body: 'nope' }), id: 'n' }] });
        await ok(h, { type: 'saveEnvironments', environments: { names: ['QA', 'Dev'], values: [{ id: 'v', name: 'path', values: { QA: '/api/qa', Dev: '/api/dev' } }], sites: [] } });
        await open('#environments');
        const field = await page.waitForSelector('[aria-label="path in Dev"]');
        await field.click({ clickCount: 3 });
        await field.type('/api/local');
        await pressAt(page, '#saveEnvironments');
        await waitFor(async () => (await h.bg({ type: 'getWork' })).work.environments.values[0].values.Dev === '/api/local', { label: 'the value to be saved' });
        const site = await h.openPage();
        await ok(h, { type: 'useEnvironment', name: 'Dev' });
        await settle(site, '/api/local/x', (r) => r.marker === 'true');
        await settle(site, '/api/qa/x', (r) => r.marker !== 'true');
        await ok(h, { type: 'useEnvironment', name: 'QA' });
        await settle(site, '/api/qa/x', (r) => r.marker === 'true');
        expect((await settle(site, '/api/%7B%7Benv.nope%7D%7D', (r) => r.status === 200)).marker).not.toBe('true');
        await site.close();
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
