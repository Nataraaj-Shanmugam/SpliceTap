/**
 * Sixth pass (real browsers), matching lane, in the real extension:
 *   RB-2 — a pattern with non-ASCII text matches what the page really sends,
 *          in the page (fetch/XHR) and in the network layer (DNR), and Try a
 *          URL agrees with both.
 *   RB-1 — a header rule with a path-anchored regex is refused, rather than
 *          saved to never apply.
 * Unit coverage: tests/rt-matching.test.js.
 */

const { launch, pageFetch, pageXHR, waitFor } = require('./harness');

const mock = (id, url, body = { mocked: id }) => ({
    id, name: 'Mock ' + id, type: 'mock', enabled: true,
    match: { url, method: '*' },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body, delay: 0, mode: 'static' }
});
const headers = (id, url) => ({
    id, name: 'Header ' + id, type: 'headers', enabled: true,
    match: { url, method: '*' },
    headersMod: { request: [{ op: 'set', name: 'X-RT', value: id }], response: [] }
});

describe('RB-2 / RB-1: URL patterns as the browser sends the URL', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch({ userScripts: false }); });
    afterAll(async () => { if (h) await h.close(); });

    beforeEach(async () => {
        await h.reset();
        page = await h.openPage();
    });
    afterEach(async () => { if (page) await page.close(); });

    test('RB-2: a mock written as the address bar shows the URL answers the encoded request, however the page wrote it', async () => {
        await h.saveRule(mock('sp', '*/api/São_Paulo'));
        await h.waitForRulesInPage(page, 'sp');

        // The page encodes it itself (as Wikipedia's page previews do).
        const encoded = await pageFetch(page, '/api/' + encodeURIComponent('São_Paulo'));
        expect(encoded.body).toEqual({ mocked: 'sp' });
        // The page writes it raw: the browser encodes it on the way out.
        expect((await pageFetch(page, '/api/São_Paulo')).body).toEqual({ mocked: 'sp' });
        expect((await pageXHR(page, '/api/' + encodeURIComponent('São_Paulo'))).body).toEqual({ mocked: 'sp' });
        // Lower-case escapes are the same URL.
        expect((await pageFetch(page, '/api/S%c3%a3o_Paulo')).body).toEqual({ mocked: 'sp' });
        // Not every URL: the real server answers another one.
        expect((await pageFetch(page, '/api/Sao_Paulo')).body).toMatchObject({ real: true });
    });

    test('RB-2: a pattern written percent-encoded matches a URL the page wrote raw', async () => {
        await h.saveRule(mock('enc', '/api/caf%C3%A9*'));
        await h.waitForRulesInPage(page, 'enc');
        expect((await pageFetch(page, '/api/café')).body).toEqual({ mocked: 'enc' });
    });

    test('RB-2: Try a URL says what the page then does', async () => {
        const rule = mock('try', '*/api/São_Paulo');
        const typed = await h.bg({ type: 'explainMatch', rule, url: h.baseUrl + '/api/São_Paulo' });
        expect(typed.success).toBe(true);
        expect(typed.url).toBe(h.baseUrl + '/api/S%C3%A3o_Paulo');
        expect(typed.result.matches).toBe(true);

        // A regex that spells the text is said not to match, as it does not.
        const regexRule = mock('re', '/São_Paulo$/');
        const verdict = await h.bg({ type: 'explainMatch', rule: regexRule, url: h.baseUrl + '/api/São_Paulo' });
        expect(verdict.result.matches).toBe(false);
        await h.saveRule(regexRule);
        await h.waitForRulesInPage(page, 're');
        expect((await pageFetch(page, '/api/São_Paulo')).body).toMatchObject({ real: true });
    });

    test('RB-2: a header rule with non-ASCII text saves, Chrome accepts it, and the header reaches the server', async () => {
        const saved = await h.bg({ type: 'saveRule', rule: headers('dnr', '*/echo/São*') });
        expect(saved).toMatchObject({ success: true });
        expect(saved.dnrWarning).toBeFalsy();
        const dynamic = await h.extensionEval(() => chrome.declarativeNetRequest.getDynamicRules());
        expect(dynamic.map((r) => r.condition.urlFilter)).toEqual(['*/echo/S%C3%A3o*']);

        const seen = await waitFor(async () => {
            const r = await pageFetch(page, '/echo/' + encodeURIComponent('São_Paulo'));
            return r.body && r.body.headers['x-rt'] === 'dnr' ? r.body : null;
        }, { label: 'X-RT to reach the server' });
        expect(seen.path).toBe('/echo/S%C3%A3o_Paulo');
        // The raw spelling is the same request on the wire.
        expect((await pageFetch(page, '/echo/São_Paulo')).body.headers['x-rt']).toBe('dnr');
        // Try a URL agrees.
        const explained = await h.bg({ type: 'explainMatch', ruleId: 'dnr', url: h.baseUrl + '/echo/São_Paulo' });
        expect(explained.network).toBe(true);
        expect(explained.result.matches).toBe(true);
    });

    test('RB-1: a header rule with a path-anchored regex is refused, and Try a URL says it cannot match', async () => {
        const rule = headers('rb1', '/^\\/echo\\/rb1/');
        const explained = await h.bg({ type: 'explainMatch', rule, url: h.baseUrl + '/echo/rb1' });
        expect(explained.success).toBe(true);
        expect(explained.result.matches).toBe(false);
        expect(explained.result.checks.find((c) => c.condition === 'url').detail).toMatch(/full URL/);

        const saved = await h.bg({ type: 'saveRule', rule });
        expect(saved.success).toBe(false);
        expect(saved.error).toMatch(/starting with \^\/ never matches/);

        // The suggested fix works on the wire.
        await h.saveRule(headers('rb1fix', '/^https?:\\/\\/[^\\/]+\\/echo\\/rb1/'));
        const seen = await waitFor(async () => {
            const r = await pageFetch(page, '/echo/rb1');
            return r.body && r.body.headers['x-rt'] === 'rb1fix';
        }, { label: 'the fixed rule to apply' });
        expect(seen).toBe(true);
    });

    /** Evaluate `expression` in the top frame's content-script (relay) world. */
    async function inRelay(target, expression) {
        const cdp = await target.createCDPSession();
        try {
            const contexts = [];
            cdp.on('Runtime.executionContextCreated', (e) => contexts.push(e.context));
            await cdp.send('Runtime.enable');
            const { frameTree } = await cdp.send('Page.getFrameTree');
            // Every isolated world of the extension in this frame; the relay's
            // is the one holding the applied state.
            const worlds = contexts.filter((c) => c.auxData && c.auxData.type === 'isolated'
                && c.auxData.frameId === frameTree.frame.id && String(c.origin).includes(h.extensionId));
            for (const ctx of worlds) {
                const { result } = await cdp.send('Runtime.evaluate', { contextId: ctx.id, expression, returnByValue: true });
                if (result && result.value !== undefined) return result.value;
            }
            return undefined;
        } finally {
            await cdp.detach().catch(() => {});
        }
    }

    test('RA-7: every frame gets the background\'s verdict for each regex rule, and the rules still match', async () => {
        const rules = [];
        for (let i = 0; i < 50; i++) {
            rules.push(mock('rx-' + i, `/^https?:\\/\\/[^\\/]+\\/api\\/ra7-${i}\\/v\\d+$/`, { n: i }));
        }
        const set = await h.bg({ type: 'setRules', rules });
        expect(set.success).toBe(true);
        await page.reload({ waitUntil: 'load' });
        await h.waitForRulesInPage(page, ['rx-0', 'rx-49']);
        const verdicts = await inRelay(page, 'JSON.stringify(window.__spliceTapAppliedState.regexVerdicts)');
        const table = JSON.parse(verdicts);
        expect(Object.keys(table)).toHaveLength(50);
        expect(Object.values(table).every((v) => v === true)).toBe(true);
        expect((await pageFetch(page, '/api/ra7-49/v2')).body).toEqual({ n: 49 });
        expect((await pageFetch(page, '/api/ra7-7/v12')).body).toEqual({ n: 7 });
    });

    test('ran without errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});
