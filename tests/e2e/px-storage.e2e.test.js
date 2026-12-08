/**
 * P6-10, in a real browser: no storage ceiling.
 *
 *   - the extension holds `unlimitedStorage`, and Chrome's own install
 *     warnings for the manifest are the same with it as without it;
 *   - more than chrome.storage.local's 10 MB default is saved and read back;
 *   - the usage meter: "Storage: … used" with its breakdown in the popup's
 *     Data tab and on the options page, axe at 0 on both.
 */

const fs = require('fs');
const path = require('path');
const { launch, pageFetch, waitFor, sleep, auditA11y } = require('./harness');

const POPUP_SIZE = { width: 400, height: 600 };
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'manifest.json'), 'utf8'));
const MB = 1024 * 1024;

/** A mock rule whose body is about `size` bytes of text. */
const bigMock = (id, size) => ({
    id,
    name: `Big ${id}`,
    enabled: true,
    type: 'mock',
    match: { url: `*/api/big-${id}*`, method: 'GET' },
    response: {
        statusCode: 200,
        headers: { 'Content-Type': 'text/plain' },
        body: id.charAt(0).repeat(size),
        delay: 0,
        mode: 'static'
    }
});

describe('P6-10: no storage ceiling', () => {
    let h;
    let popup;
    let options;
    let page;

    beforeAll(async () => {
        h = await launch();
    });
    afterAll(async () => {
        if (h) await h.close();
    });
    afterEach(async () => {
        for (const p of [popup, options, page]) if (p && !p.isClosed()) await p.close();
        popup = null;
        options = null;
        page = null;
    });

    async function fresh() {
        expect((await h.bg({ type: 'resetAll' })).success).toBe(true);
        await h.reset();
    }

    async function openPopupData() {
        popup = await h.browser.newPage();
        popup.on('pageerror', (e) => h.record({ where: 'popup', text: 'pageerror: ' + e.message }));
        popup.on('console', (m) => { if (m.type() === 'error') h.record({ where: 'popup', text: m.text() }); });
        await popup.setViewport(POPUP_SIZE);
        await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        await sleep(300); // past the popup's opening fade, which axe would read mid-way
        await popup.click('#tabData');
        await waitFor(() => popup.$eval('#storageInfo', (el) => /used/.test(el.textContent)), { label: 'the popup meter' });
        return popup;
    }

    const popupMeter = () => popup.evaluate(() => ({
        info: document.getElementById('storageInfo').textContent,
        breakdown: document.getElementById('storageBreakdown').textContent
    }));

    async function openOptions() {
        options = await h.browser.newPage();
        options.on('pageerror', (e) => h.record({ where: 'options', text: 'pageerror: ' + e.message }));
        options.on('console', (m) => { if (m.type() === 'error') h.record({ where: 'options', text: m.text() }); });
        await options.goto(h.extUrl('options/options.html'), { waitUntil: 'load' });
        await waitFor(() => options.$eval('#storageUsage', (el) => /used/.test(el.textContent)), { label: 'the options meter' });
        return options;
    }

    const optionsMeter = () => options.evaluate(() => ({
        total: document.getElementById('storageUsage').textContent,
        items: Array.from(document.querySelectorAll('#storageBreakdown li')).map((li) => li.textContent),
        heading: document.getElementById('storageHeading').textContent,
        listLabel: document.getElementById('storageBreakdown').getAttribute('aria-labelledby')
    }));

    test('the permission is granted and adds no install warning', async () => {
        expect(MANIFEST.permissions).toContain('unlimitedStorage');
        expect(await h.extensionEval(() => chrome.permissions.contains({ permissions: ['unlimitedStorage'] }))).toBe(true);

        // Chrome's own wording of what the install dialog lists, for the
        // shipped manifest and for the same manifest without the permission.
        const without = { ...MANIFEST, permissions: MANIFEST.permissions.filter((p) => p !== 'unlimitedStorage') };
        const [withIt, withoutIt] = await h.extensionEval((a, b) => Promise.all([
            chrome.management.getPermissionWarningsByManifest(a),
            chrome.management.getPermissionWarningsByManifest(b)
        ]), JSON.stringify(MANIFEST), JSON.stringify(without));
        expect(withIt.length).toBeGreaterThan(0); // the call does report warnings: host access, at least
        expect(withIt).toEqual(withoutIt);
    });

    test('more than 10 MB is saved, read back and served, and the meters say so', async () => {
        await fresh();
        const ids = ['a1', 'b2', 'c3', 'd4'];
        for (const id of ids) await h.saveRule(bigMock(id, 3 * MB));

        const stored = await h.extensionEval(async () => {
            const bytes = await chrome.storage.local.getBytesInUse(null);
            const { spliceTapRules } = await chrome.storage.local.get('spliceTapRules');
            return { bytes, lengths: spliceTapRules.map((r) => [r.id, r.response.body.length]) };
        });
        expect(stored.bytes).toBeGreaterThan(12 * MB);
        expect(stored.lengths).toEqual(ids.map((id) => [id, 3 * MB]));

        const usage = await h.bg({ type: 'getStorageUsage' });
        expect(usage).toMatchObject({ success: true });
        expect(usage.total).toBe(stored.bytes);
        expect(usage.rules).toBeGreaterThan(12 * MB);
        expect(usage.rules + usage.history + usage.other).toBe(usage.total);

        // The rules still work: a page gets the 3 MB body.
        page = await h.openPage();
        await h.waitForRulesInPage(page, ids, { timeout: 20000 });
        const res = await pageFetch(page, `${h.baseUrl}/api/big-c3?x=1`);
        expect(res).toMatchObject({ ok: true, status: 200 });
        expect(res.body.length).toBe(3 * MB);
        expect(res.body.slice(0, 3)).toBe('ccc');

        await openPopupData();
        const p = await popupMeter();
        expect(p.info).toMatch(/^Storage: 1[2-9]\.\d MB used · 4 rules$/);
        expect(p.breakdown).toMatch(/^Rules 1[2-9]\.\d MB · rule history [\d.]+ (B|KB) · other \(settings, groups, scenarios, stats\) [\d.]+ (B|KB)$/);

        await openOptions();
        const o = await optionsMeter();
        expect(o.total).toMatch(/^Storage: 1[2-9]\.\d MB used$/);
        expect(o.items).toHaveLength(3);
        expect(o.items[0]).toMatch(/^Rules: 1[2-9]\.\d MB$/);
        expect(o.items[1]).toMatch(/^Rule history: [\d.]+ (B|KB)$/);
        expect(o.items[2]).toMatch(/^Other \(settings, groups, scenarios, stats\): [\d.]+ (B|KB)$/);

        await fresh();
    });

    test('the popup meter follows an edit, and axe finds nothing (dark and light)', async () => {
        await fresh();
        await h.saveRule(bigMock('e5', 200 * 1024));
        await openPopupData();
        const before = await popupMeter();
        expect(before.info).toMatch(/^Storage: [\d.]+ KB used · 1 rule$/);
        expect(before.breakdown).toMatch(/^Rules [\d.]+ KB · rule history [\d.]+ (B|KB) · other/);
        expect(await popup.$eval('#storageInfo', (el) => el.closest('[role="tabpanel"]').id)).toBe('paneData');
        expect(await auditA11y(popup)).toEqual([]);

        await popup.evaluate(() => { document.body.classList.remove('theme-dark'); document.body.classList.add('theme-light'); });
        await sleep(100);
        expect(await auditA11y(popup)).toEqual([]);
        await popup.close();

        // An edit keeps the earlier copy as history, and the meter counts it there.
        const rule = bigMock('e5', 200 * 1024);
        rule.response.body = 'f'.repeat(100 * 1024);
        expect((await h.bg({ type: 'saveRule', rule })).success).toBe(true);
        await openPopupData();
        const after = await popupMeter();
        expect(after.breakdown).toMatch(/· rule history 2\d\d\.\d KB ·/);
        await fresh();
    });

    test('the options page meter, with axe at 0', async () => {
        await fresh();
        await h.saveRule(bigMock('g7', 2 * MB));
        await openOptions();
        const o = await optionsMeter();
        expect(o).toMatchObject({ heading: 'Stored data', listLabel: 'storageUsage' });
        expect(o.total).toMatch(/^Storage: 2\.\d MB used$/);
        expect(o.items[0]).toMatch(/^Rules: 2\.\d MB$/);
        expect(await auditA11y(options)).toEqual([]);

        await options.evaluate(() => { document.body.classList.remove('theme-dark'); document.body.classList.add('theme-light'); });
        await sleep(100);
        expect(await auditA11y(options)).toEqual([]);
        await fresh();
    });

    test('no page errors', () => {
        expect(h.errors.filter((e) => e.where === 'popup' || e.where === 'options')).toEqual([]);
    });
});
