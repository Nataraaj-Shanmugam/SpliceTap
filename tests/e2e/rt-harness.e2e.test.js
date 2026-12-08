/**
 * TT-1 (sixth pass): `waitForRulesInPage` must find the content script's
 * world even after a code response has run in the page.
 *
 * Chrome runs a code response in the USER_SCRIPT world, which is a second
 * isolated execution context with the extension's origin. The helper used to
 * take the first isolated context it saw, so once the user-script world
 * existed it could pick that one, which has no `__spliceTapAppliedState`,
 * and time out waiting for rules that had long since arrived.
 */

const { launch, pageFetch, waitFor } = require('./harness');

describe('TT-1: waitForRulesInPage after a code response has run', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });

    test('finds a newly saved rule once the user-script world exists', async () => {
        const base = (await h.bg({ type: 'getRules' })).settings;
        expect((await h.bg({ type: 'settingsUpdated', settings: { ...base, allowCodeResponses: true } })).success).toBe(true);
        await h.saveRule({
            id: 'rt-code', name: 'Code response', enabled: true, type: 'mock',
            match: { url: '*/api/rt-code*', method: '*' },
            response: { mode: 'code', code: 'return { ok: true };', statusCode: 200, delay: 0, headers: {} }
        });
        expect(await h.bg({ type: 'getCodeResponsesStatus' })).toMatchObject({ success: true, available: true, registered: 1 });

        page = await h.openPage();
        await h.waitForRulesInPage(page, 'rt-code');
        const served = await waitFor(async () => {
            const res = await pageFetch(page, '/api/rt-code');
            return res.marker === 'true' ? res : null;
        }, { label: 'the code response has run in the page' });
        expect(served.body).toEqual({ ok: true });

        // The user-script world now exists beside the content script's world.
        await h.saveRule({
            id: 'rt-after', name: 'Saved after the code ran', enabled: true, type: 'mock',
            match: { url: '*/api/rt-after*', method: '*' },
            response: { mode: 'static', body: { fine: true }, statusCode: 200, delay: 0, headers: {} }
        });
        await h.waitForRulesInPage(page, ['rt-code', 'rt-after']);
        await page.close();
    });

    test('ran without extension errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});
