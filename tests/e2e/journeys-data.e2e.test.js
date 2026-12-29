/**
 * Journeys around data: recording real responses (the popup's Data tab), backup
 * and restore, and exports from other tools (the manager) (tests/e2e/JOURNEYS.md, CAP, BAK and
 * IMP). The converters are the shipped ones, and what they produce is tried on
 * the page or the server, not only listed.
 */

const { launch, pageFetch, waitFor } = require('./harness');
const ed = require('./editor-driver');
const {
    openPopup, textOf, shown, untilToast, clickAndClose, editorOpen, editorClosed,
    storedRules, storedGroups, openManager, readIn, bringIn, exportFile, mock
} = require('./journeys-driver');

describe('journeys: the Data tab', () => {
    let h;
    let popup;
    let page;
    let manager;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => {
        await h.reset();
        for (const group of await storedGroups(h)) await h.bg({ type: 'deleteGroup', groupId: group.id, deleteRules: true });
    });
    afterEach(async () => {
        for (const p of [popup, page, manager]) if (p && !p.isClosed()) await p.close();
        popup = null;
        page = null;
        manager = null;
    });

    const captures = async () => (await h.bg({ type: 'getCaptures' })).captures;
    const port = () => new URL(h.baseUrl).port;

    /** A page that is recording: the first call that is recorded proves it. */
    async function recordingPage() {
        await h.bg({ type: 'setCaptureArmed', armed: true });
        page = await h.openPage();
        await waitFor(async () => {
            await pageFetch(page, '/api/warm-up');
            return (await captures()).length > 0;
        }, { label: 'the page to be recording' });
        await h.bg({ type: 'clearCaptures' });
        return page;
    }
    const lastCaptured = (path) => waitFor(async () => (await captures()).some((c) => new URL(c.url).pathname === path), { label: `${path} to be recorded` });

    // ---- capture -------------------------------------------------------------

    test('CAP-04: a captured response becomes a patch: the real body arrives with the change', async () => {
        await recordingPage();
        await pageFetch(page, '/api/readme-user');
        await lastCaptured('/api/readme-user');
        await h.bg({ type: 'setCaptureArmed', armed: false });

        popup = await openPopup(h, page);
        await popup.click('#tabData');
        await popup.waitForSelector('[data-capture-action="patch"]');
        await clickAndClose(popup, '[data-capture-action="patch"]');
        await editorOpen(page);
        await page.bringToFront();
        expect(await ed.value(page, 'tmMode')).toBe('patch');
        expect(JSON.parse(await ed.value(page, 'tmRefBody'))).toEqual({ user: { name: 'Real', role: 'user' }, count: 3 });

        await ed.fill(page, 'tmPatch', '{"user":{"role":"admin"}}');
        await ed.click(page, 'tmSave');
        await editorClosed(page);
        const served = await waitFor(async () => {
            const r = await pageFetch(page, '/api/readme-user');
            return r.marker === 'true' ? r : null;
        }, { label: 'the patch' });
        expect(served.body).toEqual({ user: { name: 'Real', role: 'admin' }, count: 3 });
        expect(h.requests.filter((r) => r.path === '/api/readme-user').length).toBeGreaterThanOrEqual(2); // the real one is still asked
    });

    test('CAP-07: Clear removes the captured responses', async () => {
        await recordingPage();
        await pageFetch(page, '/api/one');
        await pageFetch(page, '/api/two');
        await lastCaptured('/api/two');
        popup = await openPopup(h, page);
        await popup.click('#tabData');
        await waitFor(async () => (await textOf(popup, '#captureCount')) === '2', { label: 'two in the list' });

        await popup.click('#clearCapturesBtn');
        await waitFor(async () => (await popup.$$('.capture-item')).length === 0, { label: 'an empty list' });
        expect(await captures()).toEqual([]);
        expect(await textOf(popup, '#captureCount')).toBe('0');
        expect(await popup.$eval('#captureArmed', (e) => e.checked)).toBe(true); // still recording
        await waitFor(async () => !(await shown(popup, '#clearCapturesBtn')), { label: 'the Clear button to go' });
        await waitFor(async () => (await popup.evaluate(() => document.activeElement.id)) === 'captureArmed', { label: 'focus to stay in the section' });
    });

    test('CAP-07: with nothing captured there is no Clear button to press', async () => {
        popup = await openPopup(h);
        await popup.click('#tabData');
        expect(await popup.$$('.capture-item')).toHaveLength(0);
        expect(await shown(popup, '#clearCapturesBtn')).toBe(false);
    });

    test('CAP-08: only the newest 25 responses are kept, newest first', async () => {
        await recordingPage();
        await page.evaluate(async () => {
            for (let n = 1; n <= 27; n++) await fetch(`/api/many/${n}`).then((r) => r.text());
        });
        await lastCaptured('/api/many/27');
        popup = await openPopup(h, page);
        await popup.click('#tabData');
        await popup.waitForSelector('.capture-item');
        const listed = await popup.$$eval('.capture-url', (els) => els.map((e) => new URL(e.textContent).pathname));
        expect(listed).toEqual(Array.from({ length: 25 }, (_, i) => `/api/many/${27 - i}`));
        expect(await textOf(popup, '#captureCount')).toBe('25');
    });

    test('CAP-09: a response over 100 KB and an image are not recorded; the next small one is', async () => {
        await recordingPage();
        await pageFetch(page, '/rt/cap/drip?chunks=3&size=40000&gap=1');
        await pageFetch(page, '/assets/pixel.png');
        await pageFetch(page, '/api/small');
        await lastCaptured('/api/small');
        expect((await captures()).map((c) => new URL(c.url).pathname)).toEqual(['/api/small']);
    });

    test('CAP-10: secret values in a captured URL are hidden everywhere it is shown or kept', async () => {
        await recordingPage();
        await pageFetch(page, '/api/login?access_token=s3cr3t-value&page=2');
        await lastCaptured('/api/login');
        popup = await openPopup(h, page);
        await popup.click('#tabData');
        await popup.waitForSelector('.capture-url');
        expect(decodeURIComponent(await textOf(popup, '.capture-url'))).toBe(`${h.baseUrl}/api/login?access_token=[redacted]&page=2`);
        expect(JSON.stringify((await captures()).map((c) => c.url))).not.toContain('s3cr3t-value');
        expect(await popup.evaluate(() => document.body.innerHTML.includes('s3cr3t-value'))).toBe(false);
    });

    // ---- backup --------------------------------------------------------------

    test('BAK-03: an export carries groups, their state and their rules; importing it puts them back', async () => {
        await h.bg({ type: 'saveGroup', group: { id: 'g-on', name: 'Checkout', enabled: true } });
        await h.bg({ type: 'saveGroup', group: { id: 'g-off', name: 'Retired', enabled: false } });
        await h.saveRule(mock('on', { groupId: 'g-on' }));
        await h.saveRule(mock('off', { groupId: 'g-off' }));
        await h.saveRule(mock('alone'));
        popup = await openPopup(h);
        await popup.click('#tabData');
        expect(await textOf(popup, '#exportCount')).toBe('3');
        manager = await openManager(h, 'export');
        const file = await exportFile(h, manager);
        expect(file.name).toBe('splicetap.splice.json');

        await popup.bringToFront(); // a page behind another one takes no clicks
        await popup.click('#resetAllBtn');
        await popup.click('#resetConfirmBtn');
        await waitFor(async () => (await storedRules(h)).length === 0, { label: 'everything deleted' });
        expect(await storedGroups(h)).toEqual([]);

        await manager.bringToFront();
        await manager.evaluate(() => { window.location.hash = '#import'; });
        await bringIn(manager, file.text);
        await waitFor(async () => (await storedRules(h)).length === 3, { label: 'the import' });
        const groups = await storedGroups(h);
        expect(groups.map((g) => [g.name, g.enabled])).toEqual([['Checkout', true], ['Retired', false]]);
        const groupOf = Object.fromEntries((await storedRules(h)).map((r) => [r.name, (groups.find((g) => g.id === r.groupId) || {}).name]));
        expect(groupOf).toEqual({ 'Rule on': 'Checkout', 'Rule off': 'Retired', 'Rule alone': undefined });

        page = await h.openPage();
        await waitFor(async () => (await pageFetch(page, '/api/on')).marker === 'true', { label: 'the rule in the group that is on' });
        expect((await pageFetch(page, '/api/off')).body.real).toBe(true);
    });

    test('BAK-04: exporting with no rules says there is nothing to export', async () => {
        popup = await openPopup(h);
        await popup.click('#tabData');
        expect(await popup.$eval('#exportRulesBtn', (b) => b.disabled)).toBe(false);
        manager = await openManager(h, 'export');
        expect(await textOf(manager, '#exportWhat option')).toBe('Everything (0 rules)');
        await manager.click('#exportGo');
        await waitFor(async () => /There is nothing to export yet/.test(await textOf(manager, 'body')), { label: 'the reason' });
    });

    test('BAK-10: importing nothing, or JSON without rules, says so and keeps the rules', async () => {
        await h.saveRule(mock('mine'));
        manager = await openManager(h, 'import');
        await manager.waitForSelector('#readPaste');
        await manager.click('#readPaste');
        expect(await manager.evaluate(() => document.activeElement.id)).toBe('paste');
        await readIn(manager, '{"hello":[]}');
        expect((await textOf(manager, '#importError')).length).toBeGreaterThan(10);
        expect((await storedRules(h)).map((r) => r.id)).toEqual(['mine']);
    });

    test('BAK-12: the Data tab says how much is stored, and it grows with the rules', async () => {
        await h.saveRule(mock('small'));
        popup = await openPopup(h);
        const stored = async () => {
            await popup.click('#tabRules');
            await popup.click('#refreshBtn');
            await untilToast(popup, /^Refreshed$/);
            await popup.click('#tabData');
            return waitFor(async () => {
                const m = /^([\d.]+) (B|KB|MB) · (\d+) rules?$/.exec(await textOf(popup, '#storageInfo'));
                return m && { kb: Number(m[1]) * { B: 1 / 1024, KB: 1, MB: 1024 }[m[2]], rules: Number(m[3]) };
            }, { label: 'the size' });
        };
        const before = await stored();
        expect(before.rules).toBe(1);
        await h.saveRule(mock('large', { response: { statusCode: 200, headers: {}, body: 'x'.repeat(50 * 1024), delay: 0, mode: 'static' } }));
        const after = await waitFor(async () => {
            const s = await stored();
            return s.rules === 2 ? s : null;
        }, { label: 'two rules counted' });
        expect(after.kb - before.kb).toBeGreaterThan(49);
        expect(after.kb - before.kb).toBeLessThan(110);
    });

    test('BAK-14: Cancel on "Delete everything" loses nothing', async () => {
        await h.saveRule(mock('kept'));
        popup = await openPopup(h);
        await popup.click('#tabData');
        await popup.click('#resetAllBtn');
        expect(await textOf(popup, '#resetPanel .sub-warn')).toMatch(/cannot be undone/);
        await popup.click('#resetCancelBtn');
        expect(await shown(popup, '#resetPanel')).toBe(false);
        expect((await storedRules(h)).map((r) => r.id)).toEqual(['kept']);
    });

    // ---- other tools ---------------------------------------------------------------

    /** Wait until the page's request comes back as the converted rule makes it. */
    const answered = (url, test, label) => waitFor(async () => {
        const r = await pageFetch(page, url);
        return test(r) ? r : null;
    }, { label });

    test('IMP-03: Requestly groups come in as groups, on or off as they were, and decide what applies', async () => {
        const group = (id, name, status) => ({ id, name, objectType: 'group', status, children: [], schemaVersion: '3.0.0' });
        const cancel = (id, groupId) => ({
            id, name: `Block ${id}`, objectType: 'rule', ruleType: 'Cancel', status: 'Active', groupId,
            pairs: [{ id: `${id}_p`, source: { key: 'Url', operator: 'Contains', value: `/api/${id}` } }]
        });
        manager = await openManager(h, 'import');
        const report = await bringIn(manager, JSON.stringify([
            group('Group_on', 'Staging', 'Active'), group('Group_off', 'Retired', 'Inactive'),
            cancel('metrics', 'Group_on'), cancel('pixels', 'Group_off')
        ]));
        expect(report).toMatch(/Requestly: 2 rules/);
        popup = await openPopup(h);
        const chips = await popup.$$eval('.group-chip', (els) => els.map((e) => [e.querySelector('.group-chip-name').textContent, e.querySelector('input').checked]));
        expect(chips).toEqual([['Staging', true], ['Retired', false]]);

        page = await h.openPage();
        await answered('/api/metrics', (r) => !r.ok, 'the rule in the group that is on to block');
        expect((await pageFetch(page, '/api/pixels')).body.real).toBe(true);
    });

    test('IMP-04: a ModHeader profile: its header reaches the server, its switched-off header does not', async () => {
        manager = await openManager(h, 'import');
        const report = await bringIn(manager, JSON.stringify([{
            version: 2, title: 'Staging', shortTitle: 'S',
            headers: [{ enabled: true, name: 'X-From-ModHeader', value: 'yes' }, { enabled: false, name: 'X-Switched-Off', value: '1' }],
            respHeaders: [],
            urlFilters: [{ enabled: true, urlRegex: '.*127\\.0\\.0\\.1.*/echo.*' }]
        }]));
        expect(report).toMatch(/ModHeader/);
        page = await h.openPage();
        const seen = await answered('/echo', (r) => r.body.headers['x-from-modheader'], 'the header to reach the server');
        expect(seen.body.headers['x-from-modheader']).toBe('yes');
        expect(seen.body.headers['x-switched-off']).toBeUndefined();
    });

    test('IMP-05: a Resource Override export: its redirect and its file answer the page, and the script it injects is reported', async () => {
        manager = await openManager(h, 'import');
        const report = await bringIn(manager, JSON.stringify({ v: 1, data: [{
            id: 'd1', matchUrl: '*', on: true, rules: [
                { type: 'normalOverride', match: `${h.baseUrl}/api/old`, replace: `${h.baseUrl}/api/new`, on: true },
                { type: 'fileOverride', match: `${h.baseUrl}/api/file`, file: '{"from":"the file"}', fileId: 'f1', on: true },
                { type: 'fileInject', fileName: 'inject.js', file: 'alert(1)', fileId: 'f2', fileType: 'js', injectLocation: 'head', on: true }
            ]
        }] }));
        expect(report).toMatch(/Resource Override/);
        expect(report).toMatch(/inject\.js: Injecting a file into pages/);
        page = await h.openPage();
        const file = await answered('/api/file', (r) => r.marker === 'true', 'the file rule');
        expect(file.body).toEqual({ from: 'the file' });
        expect((await pageFetch(page, '/api/old')).body.path).toBe('/api/new');
    });

    const charles = (inner) => `<?xml version='1.0' encoding='UTF-8' ?>\n<?charles serialisation-version='2.0' ?>\n${inner}`;
    const location = (path) => `<protocol>http</protocol><host>127.0.0.1</host><port>${port()}</port><path>${path}</path>`;

    test('IMP-06: a Charles rewrite set: the header it adds reaches the server', async () => {
        manager = await openManager(h, 'import');
        const report = await bringIn(manager, charles(`<rewriteSet-array><rewriteSet>
            <active>true</active><name>Add auth</name>
            <hosts><locationPatterns><locationMatch><location>${location('/echo*')}</location><enabled>true</enabled></locationMatch></locationPatterns></hosts>
            <rules><rewriteRule><active>true</active><ruleType>1</ruleType>
                <matchHeader></matchHeader><matchValue></matchValue><matchHeaderRegex>false</matchHeaderRegex><matchValueRegex>false</matchValueRegex>
                <matchRequest>true</matchRequest><matchResponse>false</matchResponse>
                <newHeader>X-From-Charles</newHeader><newValue>yes</newValue><newHeaderRegex>false</newHeaderRegex><newValueRegex>false</newValueRegex>
                <matchWholeValue>false</matchWholeValue><caseSensitive>false</caseSensitive><replaceType>2</replaceType>
            </rewriteRule></rules>
        </rewriteSet></rewriteSet-array>`));
        expect(report).toMatch(/Charles/);
        page = await h.openPage();
        const seen = await answered('/echo/charles', (r) => r.body.headers['x-from-charles'], 'the header to reach the server');
        expect(seen.body.headers['x-from-charles']).toBe('yes');
    });

    test('IMP-07: a Charles Map Remote: the request goes to the mapped address', async () => {
        manager = await openManager(h, 'import');
        const report = await bringIn(manager, charles(`<map><toolEnabled>true</toolEnabled><mappings><mapMapping>
            <sourceLocation>${location('/api/map-from')}</sourceLocation>
            <destLocation>${location('/api/map-to')}</destLocation>
            <preserveHostHeader>false</preserveHostHeader><enabled>true</enabled>
        </mapMapping></mappings></map>`));
        expect(report).toMatch(/Charles/);
        page = await h.openPage();
        await answered('/api/map-from?id=7', (r) => r.body.path === '/api/map-to', 'the mapped address');
        expect(h.requests.filter((r) => r.path === '/api/map-to').pop().query).toBe('?id=7');
    });

    test('IMP-08: a Charles Block List: the request fails and never reaches the server', async () => {
        manager = await openManager(h, 'import');
        const report = await bringIn(manager, charles(`<blacklist><locations><locationPatterns>
            <locationMatch><location>${location('/api/listed*')}</location><enabled>true</enabled></locationMatch>
        </locationPatterns></locations><toolEnabled>true</toolEnabled><action>0</action></blacklist>`));
        expect(report).toMatch(/Charles/);
        page = await h.openPage();
        await answered('/api/listed', (r) => !r.ok, 'the request to be blocked');
        h.requests.length = 0;
        expect((await pageFetch(page, '/api/listed/again')).error).toBe('Failed to fetch');
        expect(h.requests.filter((r) => r.path.startsWith('/api/listed'))).toEqual([]);
        expect((await pageFetch(page, '/api/unlisted')).body.real).toBe(true);
    });

    test('IMP-09: XML from something else, and XML cut short, are refused with the reason', async () => {
        await h.saveRule(mock('mine'));
        manager = await openManager(h, 'import');
        for (const text of ['<note><to>Someone</to></note>', '<note><to>Someone</to>']) {
            await readIn(manager, text);
            expect(await textOf(manager, '#importError')).toMatch(/XML/);
        }
        expect((await storedRules(h)).map((r) => r.id)).toEqual(['mine']);
    });

    test('IMP-10: a rule that cannot work is skipped by name and reason, and what is here already is not brought in twice', async () => {
        const users = mock('users', { type: 'block', response: undefined, match: { url: '*/users*', method: 'GET' } });
        await h.saveRule(users);
        manager = await openManager(h, 'import');
        const review = await bringIn(manager, JSON.stringify([
            { ...users, id: 'z', name: 'Users again' }, { ...users, id: 'y', name: 'Fresh', match: { url: '*/fresh*', method: 'GET' } },
            { id: 'bad', name: 'Bad header op', enabled: true, type: 'headers', match: { url: '*/echo*', method: '*' }, headersMod: { request: [{ op: 'set', name: 'X-Bad' }], response: [] } }
        ]), { keep: false });
        expect(review).toMatch(/Already here/);
        expect(review).toMatch(/Bad header op.{5,}/);
        const rules = await storedRules(h);
        expect(rules.map((r) => r.name).sort()).toEqual(['Fresh', 'Rule users']);
        expect(rules.find((r) => r.name === 'Fresh').enabled).toBe(false);
        await manager.click('#undoImport');
        await waitFor(async () => (await storedRules(h)).length === 1, { label: 'the undo' });
    });

    test('ran without errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});
