/** Feature 31's table in the extension. The helper's half is tests/runner/helper.pw.test.js. */
const fs = require('fs');
const path = require('path');
const { launch, waitFor } = require('./harness');
const { clean, ok } = require('./plan-driver');
const { cases, makeCalls, verdict, startSites, tableFile } = require('../runner/table');

jest.setTimeout(120000);

describe('100 cases', () => {
    let h;
    let sites;
    let page;
    const gave = {};
    beforeAll(async () => {
        sites = await startSites();
        h = await launch();
        await clean(h);
        const file = tableFile(sites);
        await ok(h, { type: 'putBody', base64: file.files[0].base64 });
        const { settings } = await h.bg({ type: 'getRules' });
        await h.extensionEval(async (s) => { await chrome.storage.local.set({ spliceTapSettings: s }); }, { ...settings, allowCodeResponses: true });
        await h.bg({ type: 'settingsUpdated', settings: { ...settings, allowCodeResponses: true } });
        await ok(h, { type: 'setRules', rules: file.rules });
        await ok(h, { type: 'setSite', list: 'live', site: '127.0.0.1', on: true });
        const got = await h.bg({ type: 'getRules' });
        expect(got.rules.length).toBe(file.rules.length);
        page = await h.browser.newPage();
        await page.goto(sites.base, { waitUntil: 'load' });
        await waitFor(async () => (await page.evaluate(makeCalls, [{ path: '/api/c1/list' }]))[0].status === 400, { label: 'the rules to act' });
    });
    afterAll(async () => {
        if (process.env.SPLICETAP_TABLE_OUT) fs.writeFileSync(path.resolve(process.env.SPLICETAP_TABLE_OUT), JSON.stringify(gave, null, 1));
        if (h) await h.close();
        if (sites) await sites.close();
    });
    test.each(cases.map((c) => [c.name, c]))('%s', async (name, c) => {
        const mine = sites.fill({ calls: c.calls, args: c.args, want: c.want });
        const got = c.run ? await page.evaluate(c.run, ...mine.args) : await page.evaluate(makeCalls, mine.calls);
        const { wrong, plain } = verdict({ ...c, ...mine }, got);
        gave[name] = plain;
        expect(wrong).toEqual([]);
    });
});
