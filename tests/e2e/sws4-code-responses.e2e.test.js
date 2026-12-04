/**
 * SWS-4 (fifth pass), pinned in a real browser: code responses run through
 * Chrome's User Scripts API, never compiled in the page.
 *
 * Launched without "Allow User Scripts", as a fresh install is: a code rule
 * passes the request through with a note that says what to turn on, and the
 * popup says so beside the setting. Once the user allows user scripts, the
 * same open page is served without a reload, and nothing the page can hear
 * carries the rule's code.
 */

const { launch, allowUserScripts, pageFetch, waitFor } = require('./harness');

describe('SWS-4: code responses through chrome.userScripts', () => {
    let h;
    let page;
    const SECRET = 'SWS4_CODE_SECRET_7781';

    beforeAll(async () => { h = await launch({ userScripts: false }); });
    afterAll(async () => { if (h) await h.close(); });

    async function logged(ruleId) {
        const { entries } = await h.bg({ type: 'getInterceptionLog' });
        return (entries || []).filter((e) => e.ruleId === ruleId);
    }

    test('before the user allows user scripts: passed through, with the way to turn it on', async () => {
        const base = (await h.bg({ type: 'getRules' })).settings;
        expect((await h.bg({ type: 'settingsUpdated', settings: { ...base, allowCodeResponses: true } })).success).toBe(true);
        await h.saveRule({
            id: 'code-us', name: 'Code via user scripts', enabled: true, type: 'mock',
            match: { url: '*/api/us-code*', method: '*' },
            response: { mode: 'code', code: `const s = "${SECRET}"; return { len: s.length, method: request.method };`, statusCode: 200, delay: 0, headers: {} }
        });
        expect(await h.bg({ type: 'getCodeResponsesStatus' })).toMatchObject({ success: true, available: false, registered: 0 });

        page = await h.openPage();
        await page.evaluate(() => {
            window.__heard = [];
            for (const type of ['__splicetap_code_ping__', '__splicetap_code_run__', '__splicetap_code_result__']) {
                document.addEventListener(type, (e) => window.__heard.push(type + ' ' + JSON.stringify(e.detail)), true);
            }
        });
        const first = await pageFetch(page, '/api/us-code');
        expect(first.marker).not.toBe('true');
        const entries = await waitFor(async () => {
            const list = await logged('code-us');
            return list.length ? list : null;
        }, { label: 'the pass-through note' });
        expect(entries[0].note).toMatch(/Allow User Scripts/);
        expect(entries[0].note).toMatch(/Developer mode before Chrome 138/);

        const popup = await h.browser.newPage();
        try {
            await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
            await waitFor(() => popup.$eval('#codeUserScripts', (el) => !el.hidden), { label: 'the user-scripts note' });
            expect(await popup.$eval('#codeUserScripts', (el) => el.textContent.replace(/\s+/g, ' '))).toContain('Allow User Scripts');
            expect(await popup.$eval('#openExtensionDetails', (el) => el.tagName)).toBe('BUTTON');
        } finally {
            await popup.close();
        }
    });

    test('once allowed: the open page is served (without a reload from Chrome 135), and never hears the code', async () => {
        await allowUserScripts(h.browser, h.extensionId);
        const status = await h.bg({ type: 'getCodeResponsesStatus' });
        expect(status).toMatchObject({ success: true, available: true, registered: 1 });

        // userScripts.execute, which reaches pages already open, is Chrome 135+;
        // before it, the user reloads (the note says so).
        const major = Number((/Chrome\/(\d+)/.exec(await h.browser.version()) || [])[1]);
        if (major < 135) {
            await page.reload({ waitUntil: 'load' });
            await page.evaluate(() => {
                window.__heard = [];
                for (const type of ['__splicetap_code_ping__', '__splicetap_code_run__', '__splicetap_code_result__']) {
                    document.addEventListener(type, (e) => window.__heard.push(type + ' ' + JSON.stringify(e.detail)), true);
                }
            });
        }

        const served = await waitFor(async () => {
            const res = await pageFetch(page, '/api/us-code', { method: 'POST', body: 'x' });
            return res.marker === 'true' ? res : null;
        }, { label: 'the code response on the open page' });
        expect(served.body).toEqual({ len: SECRET.length, method: 'POST' });

        const heard = await page.evaluate(() => window.__heard);
        expect(heard.some((line) => line.startsWith('__splicetap_code_run__'))).toBe(true);
        expect(heard.join('\n')).not.toContain(SECRET);
        // The page cannot reach the bridge or its functions from its own world.
        expect(await page.evaluate(() => typeof window.__spliceTapCodeBridge)).toBe('undefined');

        const popup = await h.browser.newPage();
        try {
            await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
            await new Promise((r) => setTimeout(r, 300));
            expect(await popup.$eval('#codeUserScripts', (el) => el.hidden)).toBe(true);
        } finally {
            await popup.close();
            await page.close();
        }
    });

    test('ran without extension errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});
