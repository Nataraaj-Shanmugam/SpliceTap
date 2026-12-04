/**
 * SWS-2 / SWS-5 (fifth pass), pinned in a real browser.
 *
 * SWS-2: the page hosting the in-page editor could find the editor's text with
 * window.find() and hear every key typed into it. The editor is now an
 * extension page framed over the tab: out of the page's DOM, its process and
 * its event dispatch.
 *
 * SWS-5: a page's content script (the renderer-compromise model: code running
 * in the extension's isolated world on that page) could read every rule,
 * disabled ones included, overwrite any rule, and plant a redirect. It now
 * reaches only the relay's messages.
 */

const { launch, waitFor, sleep } = require('./harness');
const ed = require('./editor-driver');

describe('SWS-2 / SWS-5: the in-page editor is out of the page\'s reach', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await h.reset(); });
    afterEach(async () => { if (page && !page.isClosed()) await page.close({ runBeforeUnload: false }); page = null; });

    test('the page neither finds the editor\'s text nor hears what is typed into it', async () => {
        await h.saveRule({
            id: 's', name: 'Payroll token mock', enabled: true, type: 'mock',
            match: { url: '*/api/payroll*', method: '*' },
            response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { token: 'SECRET-9911' }, delay: 0, mode: 'static' }
        });
        const rule = (await h.bg({ type: 'getRules' })).rules[0];
        page = await h.openPage();
        await page.bringToFront();
        await page.evaluate(() => {
            window.__keys = [];
            for (const type of ['keydown', 'keyup', 'keypress', 'input', 'beforeinput']) {
                document.addEventListener(type, (e) => window.__keys.push(type + ':' + (e.key || e.data || '')), true);
                window.addEventListener(type, (e) => window.__keys.push('w' + type + ':' + (e.key || e.data || '')), true);
            }
        });
        await h.openOverlay(page, { mode: 'edit', rule });
        await waitFor(() => ed.isOpen(page), { label: 'the editor to open' });
        await sleep(150);

        await ed.fill(page, 'tmName', 'typed secret');
        expect(await ed.value(page, 'tmName')).toBe('typed secret');

        const seen = await page.evaluate(() => ({
            keys: window.__keys,
            findName: window.find('typed secret'),
            findBody: window.find('SECRET-9911'),
            findLabel: window.find('URL pattern'),
            hostReadable: (() => {
                const frameHost = document.getElementById('splicetap-rule-overlay-frame');
                return frameHost ? frameHost.shadowRoot : 'missing';
            })(),
            frames: window.frames.length
        }));
        expect(seen.keys).toEqual([]);
        expect(seen.findName).toBe(false);
        expect(seen.findBody).toBe(false);
        expect(seen.findLabel).toBe(false);
        expect(seen.hostReadable).toBeNull(); // closed root
        // The frame sits in the overlay's closed shadow tree: not even listed
        // among the page's frames, and cross-origin besides.
        expect(seen.frames).toBe(0);
    });

    test('a page\'s content script cannot read disabled rules, overwrite one, or plant a redirect', async () => {
        await h.saveRule({
            id: 'off', name: 'Disabled', enabled: false, type: 'mock',
            match: { url: '*/api/off*', method: '*' },
            response: { statusCode: 200, headers: {}, body: 'DISABLED-SECRET', delay: 0, mode: 'static' }
        });
        page = await h.openPage();
        const client = await page.createCDPSession();
        try {
            const contexts = [];
            client.on('Runtime.executionContextCreated', (e) => contexts.push(e.context));
            await client.send('Runtime.enable');
            const ctx = contexts.find((c) => c.auxData && c.auxData.type === 'isolated'
                && String(c.origin).startsWith('chrome-extension://' + h.extensionId));
            expect(ctx).toBeTruthy();
            const { result } = await client.send('Runtime.evaluate', {
                contextId: ctx.id,
                awaitPromise: true,
                returnByValue: true,
                expression: `(async () => {
                    const all = await chrome.runtime.sendMessage({ type: 'getRules' });
                    const plant = await chrome.runtime.sendMessage({ type: 'saveRule', rule: {
                        id: 'evil', name: 'x', enabled: true, type: 'redirect',
                        match: { url: '*://bank.example/*', method: '*' }, redirect: { destination: 'https://attacker.example/' } } });
                    const overwrite = await chrome.runtime.sendMessage({ type: 'saveRule', rule: {
                        id: 'off', name: 'Disabled', enabled: true, type: 'mock', match: { url: '*', method: '*' },
                        response: { statusCode: 200, headers: {}, body: 'OVERWRITTEN', delay: 0, mode: 'static' } } });
                    const session = await chrome.runtime.sendMessage({ type: 'createEditorSession', tabId: 1, payload: {} });
                    return { all: JSON.stringify(all), plant, overwrite, session };
                })()`
            });
            const out = result.value;
            expect(out.all).not.toContain('DISABLED-SECRET');
            expect(out.plant.success).toBe(false);
            expect(out.overwrite.success).toBe(false);
            expect(out.session.success).toBe(false);
        } finally {
            await client.detach().catch(() => {});
        }
        const stored = (await h.bg({ type: 'getRules' })).rules;
        expect(stored.map((r) => [r.id, r.enabled])).toEqual([['off', false]]);
    });

    test('the embed page framed without a session shows nothing', async () => {
        page = await h.openPage();
        const url = await h.control.evaluate(() => chrome.runtime.getURL('options/embed.html'));
        await page.evaluate((src) => {
            const f = document.createElement('iframe');
            f.src = src + '#' + 'ab'.repeat(24);
            f.id = 'forged';
            document.body.appendChild(f);
        }, url);
        await sleep(800);
        const frame = page.frames().find((f) => f.url().includes('/options/embed.html'));
        // Either Chrome refuses the page's own framing of a dynamic-URL resource,
        // or the page loads and opens no editor.
        if (frame) {
            expect(await frame.evaluate(() => !!document.getElementById('splicetap-rule-overlay-host'))).toBe(false);
        }
    });
});
