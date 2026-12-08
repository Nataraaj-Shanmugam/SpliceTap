/* global DataTransfer, File, DragEvent */
/**
 * P6-6, in a real browser: importing a file on the options page, through the
 * file input and by dropping it on the drop zone (and the drop zone by
 * keyboard), with the same flow as the popup's paste. A SpliceTap export, and
 * a HAR whose fetch and XHR calls become mocks in a new group named after the
 * file, switched off — so the page's request is untouched until the group is
 * switched on. Then the popup's link to it, and axe on the options page.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch, pageFetch, waitFor, sleep, auditA11y } = require('./harness');

const rule = (id, overrides = {}) => ({
    id, name: `Rule ${id}`, enabled: true, type: 'mock',
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { from: id }, delay: 0, mode: 'static' },
    ...overrides
});

function harFor(baseUrl) {
    const entry = (pathname, { type = 'fetch', mime = 'application/json', text, encoding, status = 200, t }) => ({
        startedDateTime: new Date(Date.parse('2026-12-01T10:00:00Z') + t * 1000).toISOString(),
        _resourceType: type,
        request: { method: 'GET', url: baseUrl + pathname, headers: [{ name: 'Cookie', value: 'sid=har-cookie' }] },
        response: {
            status, statusText: 'OK',
            headers: [{ name: 'Content-Type', value: mime }, { name: 'Set-Cookie', value: 'sid=har-set-cookie' }],
            content: { size: (text || '').length, mimeType: mime, text, ...(encoding ? { encoding } : {}) }
        }
    });
    return {
        log: {
            version: '1.2',
            creator: { name: 'WebInspector', version: '537.36' },
            entries: [
                entry('/api/har-users?page=1', { text: '{"from":"har","page":1}', t: 1 }),
                entry('/api/har-users?page=2', { text: Buffer.from('{"from":"har","page":2}').toString('base64'), encoding: 'base64', t: 2 }),
                entry('/api/har-orders', { type: 'xhr', text: '{"orders":[]}', t: 3 }),
                entry('/assets/pixel.png', { type: 'image', mime: 'image/png', text: 'iVBORw0KGgo=', encoding: 'base64', t: 4 }),
                entry('/assets/app.js', { type: 'script', mime: 'text/javascript', text: 'window.x = 1;', t: 5 })
            ]
        }
    };
}

describe('P6-6: import from a file on the options page', () => {
    let h;
    let page;
    let options;
    let popup;
    let dir;

    beforeAll(async () => {
        h = await launch();
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-px-import-'));
    });
    afterAll(async () => {
        if (h) await h.close();
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });
    afterEach(async () => {
        for (const p of [page, options, popup]) if (p && !p.isClosed()) await p.close();
        page = null;
        options = null;
        popup = null;
    });

    function writeFile(name, content) {
        const file = path.join(dir, name);
        fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
        return file;
    }

    /** Rules, groups and settings back to a fresh install's. */
    async function fresh() {
        expect((await h.bg({ type: 'resetAll' })).success).toBe(true);
        await h.reset();
    }

    async function openOptions(hash = '#import') {
        options = await h.browser.newPage();
        options.on('pageerror', (e) => h.record({ where: 'options', text: 'pageerror: ' + e.message }));
        options.on('console', (m) => { if (m.type() === 'error') h.record({ where: 'options', text: m.text() }); });
        await options.goto(h.extUrl('options/options.html' + hash), { waitUntil: 'load' });
        await options.waitForSelector('#importDropZone');
        // The tab in front, as a user's would be: a file dialog opens only from the focused page.
        await options.bringToFront();
        return options;
    }

    /** Drop a file on the drop zone, as the browser does: dragenter, dragover, drop with a DataTransfer holding it. */
    async function dropFile(name, content, type = 'application/json') {
        await options.evaluate((n, c, t) => {
            const zone = document.getElementById('importDropZone');
            const dt = new DataTransfer();
            dt.items.add(new File([c], n, { type: t }));
            for (const kind of ['dragenter', 'dragover', 'drop']) {
                zone.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: dt }));
            }
        }, name, typeof content === 'string' ? content : JSON.stringify(content), type);
    }

    const info = () => options.$eval('#importFileInfo', (e) => (e.hidden ? null : e.textContent.trim()));
    const offer = () => options.$eval('#importOffer', (e) => (e.hidden ? null : e.textContent.trim()));
    const visibleButton = () => options.evaluate(() => {
        const b = ['importConfirmBtn', 'importConvertBtn'].map((id) => document.getElementById(id)).find((x) => !x.hidden);
        return { id: b.id, text: b.textContent.trim() };
    });
    const message = () => options.$eval('#importMessage', (e) => e.textContent.trim());

    test('the popup\'s Data tab links to it, and #import starts at the file input', async () => {
        await fresh();
        popup = await h.browser.newPage();
        await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        const link = await popup.$eval('#importFileLink', (a) => ({ href: a.href, target: a.target, text: a.textContent.trim(), desc: document.getElementById(a.getAttribute('aria-describedby')).textContent }));
        expect(link).toMatchObject({ href: h.extUrl('options/options.html#import'), target: '_blank', text: 'Choose a file…' });
        expect(link.desc).toMatch(/HAR/);
        // No file input in the popup: a file dialog would close it.
        expect(await popup.$('input[type="file"]')).toBeNull();

        await openOptions();
        await waitFor(() => options.evaluate(() => document.activeElement && document.activeElement.id === 'importFile'), { label: 'focus on the file input' });
    });

    test('a SpliceTap export through the file input: what it holds first, then Import appends it', async () => {
        await fresh();
        await h.saveRule(rule('mine'));
        // An export holding a copy of the stored rule (an exact duplicate) and a new one in a group.
        const [stored] = (await h.bg({ type: 'getRules' })).rules;
        const file = writeFile('team-rules.json', { version: 2, exportedAt: '2026-12-01T00:00:00Z', rules: [rule('shared', { groupId: 'g_team' }), { ...stored, id: 'copy' }], groups: [{ id: 'g_team', name: 'Team', enabled: true }] });
        await openOptions();
        const input = await options.$('#importFile');
        await input.uploadFile(file);
        await waitFor(info, { label: 'the file preview' });
        expect(await info()).toMatch(/^team-rules\.json \(\d+(\.\d)? KB\): A SpliceTap export with 2 rules in 1 group\.$/);
        expect(await offer()).toBeNull();
        expect(await visibleButton()).toEqual({ id: 'importConfirmBtn', text: 'Import' });
        // Nothing is written before Import.
        expect((await h.bg({ type: 'getRules' })).rules.map((r) => r.name)).toEqual(['Rule mine']);

        await options.click('#importConfirmBtn');
        await waitFor(async () => /^Imported 1 rule/.test(await message()), { label: 'the summary' });
        expect(await message()).toBe('Imported 1 rule, added 1 group, skipped 1 (1 duplicate)');
        const { rules, groups } = await h.bg({ type: 'getRules' });
        expect(rules.map((r) => r.name)).toEqual(['Rule mine', 'Rule shared']);
        expect(groups.map((g) => g.name)).toEqual(['Team']);
        expect(rules[1].groupId).toBe(groups[0].id);
        // The file is forgotten; the report stays until dismissed.
        expect(await info()).toBeNull();
        expect(await options.$eval('#importReport', (r) => !r.hidden && /Exact duplicate of "Rule mine"/.test(r.textContent))).toBe(true);
        expect(await auditA11y(options)).toEqual([]);
        expect(h.errors.filter((e) => e.where === 'options')).toEqual([]);
    });

    test('a HAR by drop: mocks in a new group named after the file, switched off, so the page is untouched until it is switched on', async () => {
        await fresh();
        await h.saveRule(rule('mine'));
        const har = harFor(h.baseUrl);
        await openOptions();
        await dropFile('checkout-flow.har', har);
        await waitFor(offer, { label: 'the HAR offer' });
        expect(await offer()).toBe('This is a HAR file with 5 requests. SpliceTap makes 2 mocks, one per method and URL, in a new group "checkout-flow.har" that starts switched off; 2 requests are skipped, and the report says why.');
        expect(await info()).toMatch(/^checkout-flow\.har \(\d+(\.\d)? KB\)$/);
        expect(await visibleButton()).toEqual({ id: 'importConvertBtn', text: 'Import 2 mocks from the HAR' });
        expect(await auditA11y(options)).toEqual([]);

        await options.click('#importConvertBtn');
        await waitFor(async () => /^Converted/.test(await message()), { label: 'the summary' });
        expect(await message()).toBe('Converted 3 of 5 HAR requests, imported 2, added 1 group, skipped 2 (2 not converted)');
        const report = await options.$eval('#importReport', (r) => r.innerText.replace(/\s+/g, ' '));
        expect(report).toMatch(/Skipped \(2\)/);
        expect(report).toMatch(/GET http:\/\/127\.0\.0\.1:\d+\/assets\/pixel\.png Not a fetch or XHR call/);
        expect(report).toMatch(/in a new group, "checkout-flow\.har", switched off/);
        expect(await auditA11y(options)).toEqual([]);

        const { rules, groups } = await h.bg({ type: 'getRules' });
        const group = groups.find((g) => g.name === 'checkout-flow.har');
        expect(group).toMatchObject({ enabled: false });
        const mocks = rules.filter((r) => r.groupId === group.id);
        expect(mocks.map((r) => [r.match.method, r.match.url, r.enabled])).toEqual([
            ['GET', '*/api/har-orders*', true],
            ['GET', '*/api/har-users*', true]
        ]);
        expect(rules[0].name).toBe('Rule mine'); // appended, the stored rule first and untouched
        expect(JSON.stringify(mocks)).not.toMatch(/har-cookie|har-set-cookie|Cookie/);
        expect(mocks.find((r) => r.match.url === '*/api/har-users*').response.body).toEqual({ from: 'har', page: 2 });

        // The group is off: the page's request reaches the server.
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['mine']);
        const before = await pageFetch(page, '/api/har-users?page=9');
        expect(before.originHeader).toBe('yes');
        expect(before.marker).toBeNull();
        // Switched on, the HAR's last response answers it.
        expect((await h.bg({ type: 'toggleGroup', groupId: group.id, enabled: true })).success).toBe(true);
        const after = await waitFor(async () => {
            const res = await pageFetch(page, '/api/har-users?page=9');
            return res.marker === 'true' ? res : null;
        }, { label: 'the HAR mock answering' });
        expect(after.body).toEqual({ from: 'har', page: 2 });
        expect(h.errors.filter((e) => e.where === 'options')).toEqual([]);
    });

    test('a HAR through the input, with every request type: the script becomes a mock too', async () => {
        await fresh();
        const file = writeFile('all-types.har', harFor(h.baseUrl));
        await openOptions();
        await options.click('#importIncludeAll');
        await (await options.$('#importFile')).uploadFile(file);
        await waitFor(offer, { label: 'the HAR offer' });
        expect(await offer()).toMatch(/SpliceTap makes 3 mocks.*"all-types\.har".*1 request is skipped/);
        // Unticking redoes the preview.
        await options.click('#importIncludeAll');
        await waitFor(async () => /makes 2 mocks/.test(await offer() || ''), { label: 'the preview redone' });
        await options.click('#importIncludeAll');
        await waitFor(async () => /makes 3 mocks/.test(await offer() || ''), { label: 'the preview redone again' });
        await options.click('#importConvertBtn');
        await waitFor(async () => /^Converted/.test(await message()), { label: 'the summary' });
        const { rules, groups } = await h.bg({ type: 'getRules' });
        const group = groups.find((g) => g.name === 'all-types.har');
        expect(group).toMatchObject({ enabled: false });
        expect(rules.filter((r) => r.groupId === group.id).map((r) => r.match.url).sort()).toEqual(['*/api/har-orders*', '*/api/har-users*', '*/assets/app.js*']);
    });

    test('the drop zone works by keyboard: Enter opens the file dialog', async () => {
        await fresh();
        const file = writeFile('keyboard.json', [rule('kbd')]);
        await openOptions('');
        // Enter reaches the zone only once this tab really has focus; under a
        // loaded run, bringToFront() can land after the key. Wait for it, and
        // give a key lost to a late focus change one more try. A zone that
        // never opens the dialog still fails.
        let chooser = null;
        for (let attempt = 0; attempt < 2 && !chooser; attempt++) {
            await options.bringToFront();
            await options.focus('#importDropZone');
            await options.waitForFunction(() => document.hasFocus() && document.activeElement && document.activeElement.id === 'importDropZone', { timeout: 5000 });
            [chooser] = await Promise.all([
                options.waitForFileChooser({ timeout: 5000 }).catch(() => null),
                options.keyboard.press('Enter')
            ]);
        }
        expect(chooser).not.toBeNull();
        await chooser.accept([file]);
        await waitFor(info, { label: 'the file preview' });
        expect(await info()).toMatch(/^keyboard\.json .*A SpliceTap export with 1 rule\.$/);
        const zone = await options.$eval('#importDropZone', (z) => ({
            role: z.getAttribute('role'), tabIndex: z.tabIndex,
            name: z.getAttribute('aria-labelledby').split(' ').map((id) => document.getElementById(id).textContent.trim()).join(' ')
        }));
        expect(zone).toEqual({ role: 'button', tabIndex: 0, name: 'Drop a file here to import it or press Enter to choose one' });
        // Clear forgets it, and Import then asks for a file.
        await options.click('#importClearBtn');
        expect(await info()).toBeNull();
        await options.click('#importConfirmBtn');
        await waitFor(async () => (await message()) === 'Choose a file to import first', { label: 'the empty message' });
        expect((await h.bg({ type: 'getRules' })).rules).toEqual([]);
    });

    test('replace mode through a file asks for the confirming click', async () => {
        await fresh();
        await h.saveRule(rule('old'));
        const file = writeFile('replace.json', [rule('new')]);
        await openOptions();
        await options.click('#importMerge');
        await (await options.$('#importFile')).uploadFile(file);
        await waitFor(info, { label: 'the file preview' });
        expect(await visibleButton()).toEqual({ id: 'importConfirmBtn', text: 'Replace all 1 rule' });
        await options.click('#importConfirmBtn');
        await waitFor(async () => (await visibleButton()).text === 'Replace all 1 rule — confirm', { label: 'armed' });
        expect(await options.$eval('#importReplaceWarn', (w) => !w.hidden && w.textContent)).toMatch(/This deletes your 1 rule/);
        expect((await h.bg({ type: 'getRules' })).rules.map((r) => r.id)).toEqual(['old']);
        await options.click('#importConfirmBtn');
        await waitFor(async () => (await message()) === 'Imported 1 rule, replacing 1', { label: 'replaced' });
        expect((await h.bg({ type: 'getRules' })).rules.map((r) => r.name)).toEqual(['Rule new']);
    });

    test('a file that is not an import says so, and writes nothing; a dropped non-file is ignored', async () => {
        await fresh();
        await openOptions();
        await dropFile('notes.txt', 'just some words', 'text/plain');
        await waitFor(info, { label: 'the preview' });
        expect(await info()).toMatch(/^notes\.txt \(\d+ B\): This is not JSON or XML that SpliceTap can read\.$/);
        await options.click('#importConfirmBtn');
        await waitFor(async () => (await message()) === 'That is not valid JSON', { label: 'the error' });
        expect((await h.bg({ type: 'getRules' })).rules).toEqual([]);
        // Text dragged in (not a file) is not taken.
        await options.evaluate(() => {
            const dt = new DataTransfer();
            dt.setData('text/plain', '[]');
            document.getElementById('importDropZone').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        });
        await sleep(200);
        expect(await info()).toMatch(/^notes\.txt/);
    });
});
