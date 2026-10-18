/**
 * Batch 3, group G2 ("background"), against the real extension in headless
 * Chrome: B3-GROUPS (a group switch reaches pages and Chrome's network rules)
 * and PER-65 (edit history).
 */

const { launch, pageFetch, waitFor } = require('./harness');

const json = { 'Content-Type': 'application/json' };
const mock = (id, url, extra = {}) => ({
    id, name: id, enabled: true, type: 'mock', match: { url, method: '*' },
    response: { statusCode: 200, headers: json, body: { from: id }, delay: 0, mode: 'static' },
    ...extra
});
const header = (id, url, name, extra = {}) => ({
    id, name: id, enabled: true, type: 'headers', match: { url, method: '*' },
    headersMod: { request: [{ op: 'set', name, value: 'on' }], response: [] },
    ...extra
});

describe('batch 3 G2 (background)', () => {
    let h;
    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => {
        await h.bg({ type: 'resetAll' });
        await h.reset();
    });

    const dynamicIds = () => h.extensionEval(async () => (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id));

    test('B3-GROUPS: switching a group off stops its mock and withdraws its network rule; on restores both', async () => {
        const saved = await h.bg({ type: 'saveGroup', group: { name: 'Checkout' } });
        expect(saved.success).toBe(true);
        const groupId = saved.group.id;

        await h.saveRule(mock('grouped', '*/api/b3-grouped*', { groupId }));
        await h.saveRule(mock('loose', '*/api/b3-loose*'));
        const hdr = await h.saveRule(header('hdr', '*/echo*', 'X-B3-Group', { groupId }));
        const dnrId = hdr.rule.dnrRuleId;
        expect(await dynamicIds()).toEqual([dnrId]);

        const page = await h.openPage();
        await waitFor(async () => (await pageFetch(page, '/api/b3-grouped')).body.from === 'grouped', { label: 'grouped mock on' });
        await waitFor(async () => (await pageFetch(page, '/echo')).body.headers['x-b3-group'] === 'on', { label: 'grouped header on' });

        const off = await h.bg({ type: 'toggleGroup', groupId, enabled: false });
        expect(off.success).toBe(true);
        expect(await dynamicIds()).toEqual([]);
        await waitFor(async () => (await pageFetch(page, '/api/b3-grouped')).body.real === true, { label: 'grouped mock off' });
        expect((await pageFetch(page, '/echo')).body.headers['x-b3-group']).toBeUndefined();
        // An ungrouped rule is untouched.
        expect((await pageFetch(page, '/api/b3-loose')).body.from).toBe('loose');

        await h.bg({ type: 'toggleGroup', groupId, enabled: true });
        expect(await dynamicIds()).toEqual([dnrId]);
        await waitFor(async () => (await pageFetch(page, '/api/b3-grouped')).body.from === 'grouped', { label: 'grouped mock back' });
        await waitFor(async () => (await pageFetch(page, '/echo')).body.headers['x-b3-group'] === 'on', { label: 'grouped header back' });
        await page.close();
    });

    test('B3-GROUPS: a page loaded while the group is off never gets the rule', async () => {
        const { group } = await h.bg({ type: 'saveGroup', group: { name: 'Off', enabled: false } });
        await h.saveRule(mock('quiet', '*/api/b3-quiet*', { groupId: group.id }));
        const page = await h.openPage();
        expect((await pageFetch(page, '/api/b3-quiet')).body.real).toBe(true);
        await page.close();
    });

    test('B3-GROUPS: deleting a group with its rules removes them from pages', async () => {
        const { group } = await h.bg({ type: 'saveGroup', group: { name: 'Doomed' } });
        await h.saveRule(mock('doomed', '*/api/b3-doomed*', { groupId: group.id }));
        const page = await h.openPage();
        await waitFor(async () => (await pageFetch(page, '/api/b3-doomed')).body.from === 'doomed', { label: 'mock on' });

        const res = await h.bg({ type: 'deleteGroup', groupId: group.id, deleteRules: true });
        expect(res.deletedRuleIds).toEqual(['doomed']);
        await waitFor(async () => (await pageFetch(page, '/api/b3-doomed')).body.real === true, { label: 'mock gone' });
        expect((await h.bg({ type: 'getRules' })).groups).toEqual([]);
        await page.close();
    });

    test('PER-65: an edit is kept as a version, and restoring it serves the old mock again', async () => {
        await h.saveRule(mock('hist', '*/api/b3-hist*'));
        await h.bg({ type: 'toggleRule', ruleId: 'hist', enabled: false });
        await h.bg({ type: 'toggleRule', ruleId: 'hist', enabled: true });
        expect((await h.bg({ type: 'getRuleHistory', ruleId: 'hist' })).versions).toEqual([]);

        const edited = mock('hist', '*/api/b3-hist*');
        edited.response.body = { from: 'edited' };
        await h.saveRule(edited);
        const { versions } = await h.bg({ type: 'getRuleHistory', ruleId: 'hist' });
        expect(versions).toHaveLength(1);
        expect(versions[0].rule.response.body).toEqual({ from: 'hist' });

        const page = await h.openPage();
        await waitFor(async () => (await pageFetch(page, '/api/b3-hist')).body.from === 'edited', { label: 'edited mock' });

        const restored = await h.bg({ type: 'restoreRuleVersion', ruleId: 'hist', savedAt: versions[0].savedAt });
        expect(restored.success).toBe(true);
        await waitFor(async () => (await pageFetch(page, '/api/b3-hist')).body.from === 'hist', { label: 'restored mock' });
        const after = (await h.bg({ type: 'getRuleHistory', ruleId: 'hist' })).versions;
        expect(after.map((v) => v.rule.response.body.from)).toEqual(['edited', 'hist']);
        await page.close();
    });

    test('PER-65: resetAll clears the history', async () => {
        await h.saveRule(mock('gone', '*/api/b3-gone*'));
        await h.saveRule(mock('gone', '*/api/b3-gone-2*'));
        expect((await h.bg({ type: 'getRuleHistory', ruleId: 'gone' })).versions).toHaveLength(1);
        await h.bg({ type: 'resetAll' });
        expect((await h.bg({ type: 'getRuleHistory', ruleId: 'gone' })).versions).toEqual([]);
        expect(await h.extensionEval(() => chrome.storage.local.get('spliceTapRuleHistory'))).toEqual({});
    });
});
