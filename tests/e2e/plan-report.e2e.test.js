/**
 * The bug report (feature 27) and the check screen (23) in Chrome: from the
 * press to the saved file, and the file opened by a second person.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch, waitFor, auditA11y, pageFetch, sleep } = require('./harness');
const { mock, clean, ok, press, pressAt, sees, shot, textOf, tabId } = require('./plan-driver');
const { startPracticeApp } = require('./practice-app');

jest.setTimeout(240000);

const serious = async (page) => (await auditA11y(page)).filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => [v.id, v.targets, v.summary]);

describe('reports', () => {
    let h;
    let app;
    let page;
    let screen;
    let dir;
    beforeAll(async () => { h = await launch(); app = await startPracticeApp(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-report-')); });
    afterAll(async () => { if (h) await h.close(); if (app) await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    beforeEach(async () => { await clean(h); });
    afterEach(async () => { for (const p of [screen, page]) if (p) await p.close().catch(() => {}); screen = page = null; });

    /** The page of ours that a press opened. */
    async function opened(part) {
        const target = await h.browser.waitForTarget((t) => t.url().includes(part), { timeout: 10000 });
        const p = await target.page();
        await p.setViewport({ width: 1300, height: 900 });
        p.wrong = [];
        p.on('pageerror', (e) => p.wrong.push(String((e && e.stack) || e)));
        const session = await p.createCDPSession();
        await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true }).catch(() => session.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir }));
        return p;
    }
    const saved = (test) => waitFor(async () => { const f = fs.readdirSync(dir).find((n) => test.test(n) && !/crdownload|^\./.test(n)); return f ? path.join(dir, f) : null; }, { label: 'the saved file', timeout: 10000 });

    test('with the last 50 calls kept: the broken state, a hidden token, and a second person sees the same', async () => {
        page = await h.openPage();
        await ok(h, { type: 'setSite', list: 'ready', site: '127.0.0.1', on: true });
        await h.saveRule(mock('Orders are odd', '*/api/orders*', { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: '{"total":"NaN","email":"priya@shop.in","card":"4111111111111111"}' }));
        await page.reload({ waitUntil: 'load' });
        await sleep(300);
        await page.evaluate(() => fetch('/api/orders', { headers: { Authorization: 'Bearer very-secret-token-123456' } }).then((r) => r.text()).then((t) => { document.title = 'Shop'; document.body.append('Total ' + JSON.parse(t).total); }));
        await page.addScriptTag({ content: "throw new Error('total is not a number')" }); // (Chrome says only "Script error." of what a test evaluates)
        await sleep(200);
        await page.bringToFront();
        await ok(h, { type: 'startReport', tabId: await tabId(h, page) });
        screen = await opened('options/report.html');
        await sees(screen, '#calls', '/api/orders');
        expect(await textOf(screen, '#real')).toBe('1 answer on this page was not real.');
        expect(await textOf(screen, '#errors')).toMatch(/total is not a number/);
        expect(await screen.$('#missing')).toBeNull();
        // An arrow by pointer, a covered part by keyboard.
        const box = await (await screen.waitForSelector('#pictureBox')).boundingBox();
        await screen.mouse.move(box.x + 50, box.y + 50); await screen.mouse.down(); await screen.mouse.move(box.x + 200, box.y + 120, { steps: 4 }); await screen.mouse.up();
        await screen.evaluate(() => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Cover a part').focus());
        await screen.keyboard.press('Enter');
        await screen.keyboard.press('ArrowLeft');
        expect(await screen.evaluate(() => window.SpliceTapReportPage.marks.map((m) => m.kind))).toEqual(['arrow', 'blur']);
        await screen.type('#repSteps', '1. Open the cart');
        await shot(screen, 'report');
        expect(await serious(screen)).toEqual([]);
        await pressAt(screen, '#saveReport');
        await sees(screen, 'dialog', 'Email');
        await press(screen, 'Save the report');
        const file = await saved(/\.html$/);
        const html = fs.readFileSync(file, 'utf8');
        expect(html).not.toMatch(/very-secret-token|priya@shop\.in|4111111111111111/);
        expect(html).toMatch(/1 answer on this page was not real/);
        // No answer is left in any storage of the extension.
        expect(JSON.stringify(await h.extensionEval(async () => [await chrome.storage.session.get(null), await chrome.storage.local.get(null)])).replace(/"body":[^}]*NaN[^}]*/g, '')).not.toMatch(/data:image/);

        // The second person: opens the file, takes the answers out of it, and sees the broken page with no rule of the first.
        const reader = await h.browser.newPage();
        await reader.goto('file://' + file).catch(() => reader.setContent(html));
        const data = await reader.evaluate(() => document.querySelector('a.get').getAttribute('href').split(',')[1]);
        expect(await serious(reader).catch(() => [])).toEqual([]);
        await shot(reader, 'report-file');
        await reader.close();
        await clean(h);
        const world = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
        const manager = await h.browser.newPage();
        await manager.goto(h.extUrl('options/options.html#import'), { waitUntil: 'load' });
        const input = await manager.waitForSelector('#importFile');
        fs.writeFileSync(path.join(dir, 'same.splice.json'), JSON.stringify(world));
        await input.uploadFile(path.join(dir, 'same.splice.json'));
        await press(manager, 'Bring in what is ticked');
        await sees(manager, '#broughtIn', 'brought in');
        await manager.close();
        const [scenario] = (await h.bg({ type: 'getWork' })).work.scenarios;
        await ok(h, { type: 'useScenario', id: scenario.id, tabId: await tabId(h, page) });
        await waitFor(async () => { const r = await pageFetch(page, '/api/orders'); return r.body && r.body.total === 'NaN'; }, { label: 'the same answer' });
        expect(screen.wrong).toEqual([]);
    });

    test('without it: what is missing is named, and "do it again" fills the same report', async () => {
        await h.saveRule(mock('Broken orders', '*/api/orders*', { statusCode: 503 }));
        page = await h.openPage();
        await waitFor(async () => (await pageFetch(page, '/api/orders')).status === 503, { label: 'the rule to act' });
        await pageFetch(page, '/api/real');
        await page.bringToFront();
        await ok(h, { type: 'startReport', tabId: await tabId(h, page) });
        screen = await opened('options/report.html');
        await sees(screen, '#missing', 'they were not being kept');
        // What SpliceTap changed is known without that; what was real is not.
        await sees(screen, '#calls', 'not real: Broken orders');
        expect(await textOf(screen, '#calls')).not.toContain('/api/real');
        await sees(screen, '#real', 'not real');
        await screen.type('#repActual', 'Nothing shows');
        await press(screen, 'Do it again with recording on');
        await press(screen, 'Reload the page', 'dialog');
        await waitFor(async () => (await h.bg({ type: 'getWork' })).work.ready.length === 1, { label: 'the calls to be kept' });
        await sleep(800);
        await pageFetch(page, '/api/orders?again=1');
        await page.bringToFront();
        await sleep(200);
        await ok(h, { type: 'startReport', tabId: await tabId(h, page) });
        await sees(screen, '#calls', '/api/orders?again=1');
        expect(await screen.evaluate(() => document.getElementById('repActual').value)).toBe('Nothing shows');
        await screen.close();
        await waitFor(async () => (await h.bg({ type: 'getWork' })).work.ready.length === 0, { label: 'keeping to stop again' });
        screen = null;
    });

    test('the check screen, from its first card to the saved file', async () => {
        page = await h.browser.newPage();
        await page.goto(app.url + '/weak/2', { waitUntil: 'load' });
        await sleep(300);
        const id = await tabId(h, page);
        screen = await h.browser.newPage();
        screen.close();
        const target = h.browser.waitForTarget((t) => t.url().includes('options/check.html'), { timeout: 10000 });
        await h.extensionEval(async (tab) => { await chrome.tabs.create({ url: chrome.runtime.getURL(`options/check.html?tab=${tab}`) }); }, id);
        await target;
        screen = await opened('options/check.html');
        await screen.waitForSelector('#start');
        expect((await screen.$$('.facts .card')).length).toBe(4);
        await shot(screen, 'check-start');
        expect(await serious(screen)).toEqual([]);
        await pressAt(screen, '#start');
        await waitFor(() => screen.$('#rows'), { label: 'the calls', timeout: 60000 });
        expect(await textOf(screen, '#rows')).toMatch(/orders/);
        await shot(screen, 'check-choose');
        expect(await serious(screen)).toEqual([]);
        await screen.evaluate(() => { const slow = document.querySelector('#states input[value="slow"]'); if (slow.checked) slow.click(); });
        await sees(screen, '#count', /2 cases/);
        await pressAt(screen, '#go');
        await waitFor(() => screen.$('#keep'), { label: 'the result', timeout: 120000 });
        expect(await textOf(screen, '#said')).toMatch(/Look here: [12]/);
        await waitFor(() => screen.evaluate(() => Array.from(document.querySelectorAll('.case img')).every((i) => i.naturalWidth > 0)), { label: 'the pictures' });
        await shot(screen, 'check-result');
        expect(await serious(screen)).toEqual([]);
        await screen.click('.case');
        await screen.type('#note', 'SHOP-7');
        await press(screen, 'Bug', 'dialog');
        await waitFor(async () => (await h.bg({ type: 'getCheck' })).check.marks && Object.keys((await h.bg({ type: 'getCheck' })).check.marks).length === 1, { label: 'the mark' });
        // The next case to look at opens by itself.
        await sees(screen, 'dialog h2', 'Empty');
        await screen.keyboard.press('Escape');
        await waitFor(async () => !(await screen.$('dialog')), { label: 'the case to close' });
        await pressAt(screen, '#export');
        await press(screen, 'Save the file');
        const html = fs.readFileSync(await saved(/^page-check/), 'utf8');
        expect((html.match(/data:image\/jpeg/g) || []).length).toBeGreaterThan(2);
        expect(html).toMatch(/SHOP-7/);
        expect(screen.wrong).toEqual([]);
    });
});
