/**
 * REL-8: the popup's Settings "About and support" row, in real Chrome: the
 * version, redacted diagnostics copied on request, and a prefilled issue link.
 */

const { launch, waitFor, sleep, auditA11y } = require('./harness');

const POPUP_SIZE = { width: 400, height: 600 };

describe('REL-8: about and support', () => {
    let h;
    let popup;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => {
        if (popup && !popup.isClosed()) await popup.close();
        popup = null;
    });

    async function openSettings({ forcedColors = false } = {}) {
        await h.reset();
        await h.bg({ type: 'settingsUpdated', settings: { debugMode: true } });
        await h.saveRule({
            id: 'secret-1', name: 'Very Private Rule Name', enabled: true, type: 'mock',
            match: { url: 'https://private.example/api/secret-path', method: 'GET' },
            response: { statusCode: 200, headers: { 'X-Secret': 'hunter2' }, body: { token: 'hunter2' }, delay: 0, mode: 'static' }
        });
        await h.saveRule({
            id: 'blk-1', name: 'Another Name', enabled: false, type: 'block',
            match: { url: 'https://private.example/ads/*', method: '*' }
        });
        popup = await h.browser.newPage();
        await popup.setViewport(POPUP_SIZE);
        if (forcedColors) {
            const cdp = await popup.createCDPSession();
            await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
        }
        // Capture what the page asks the clipboard to hold, whatever Chrome's permission policy says.
        await popup.evaluateOnNewDocument(() => {
            globalThis.__copied = [];
            Object.defineProperty(window.navigator, 'clipboard', {
                configurable: true,
                value: { writeText: (text) => { globalThis.__copied.push(text); return Promise.resolve(); } }
            });
        });
        await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        await popup.waitForSelector('#rulesContainer');
        await popup.click('#tabSettings');
        await popup.waitForSelector('#aboutVersion');
        await waitFor(() => popup.evaluate(() => document.getElementById('aboutVersion').textContent !== '…'), { label: 'the version' });
        return popup;
    }

    test('shows the manifest version, and only the version when the build carries no id', async () => {
        await openSettings();
        const { shown, manifest } = await popup.evaluate(() => ({
            shown: document.getElementById('aboutVersion').textContent,
            manifest: chrome.runtime.getManifest()
        }));
        expect(shown).toBe(manifest.version_name && manifest.version_name !== manifest.version
            ? `${manifest.version} (${manifest.version_name})`
            : manifest.version);
    });

    test('Copy diagnostics copies redacted JSON: counts and switches, nothing from the rules', async () => {
        await openSettings();
        await popup.focus('#copyDiagBtn');
        await popup.keyboard.press('Enter');
        const copied = await waitFor(async () => {
            const list = await popup.evaluate(() => globalThis.__copied);
            return list.length ? list[0] : null;
        }, { label: 'the copy' });
        const data = JSON.parse(copied);
        expect(data.rules).toEqual({ total: 2, enabled: 1, byType: { mock: 1, block: 1 } });
        expect(data.settings.debugMode).toBe(true);
        expect(data.extensionEnabled).toBe(true);
        expect(data.browserMajor).toMatch(/^\d+$/);
        for (const secret of ['Very Private', 'Another Name', 'private.example', 'secret-path', 'hunter2', 'X-Secret', 'secret-1']) {
            expect(copied).not.toContain(secret);
        }
        expect(await popup.evaluate(() => document.getElementById('liveRegion').textContent)).toMatch(/Diagnostics copied/);
    });

    test('Report a bug is a safe external link to a prefilled new issue, with no rule data in it', async () => {
        await openSettings();
        const link = await popup.evaluate(() => {
            const a = document.getElementById('reportBugLink');
            return { href: a.href, target: a.target, rel: a.rel, name: a.getAttribute('aria-labelledby') };
        });
        const url = new URL(link.href);
        expect(url.origin + url.pathname).toBe('https://github.com/Nataraaj-Shanmugam/SpliceTap/issues/new');
        expect(url.searchParams.get('title')).toBe('[Bug] ');
        const body = url.searchParams.get('body');
        expect(body).toMatch(/SpliceTap: \d/);
        for (const secret of ['Very Private', 'private.example', 'hunter2']) expect(body).not.toContain(secret);
        expect(link.target).toBe('_blank');
        expect(link.rel).toContain('noopener');
        expect(link.name).toBe('bugTitle');
    });

    test('both controls are reachable by keyboard and show a focus ring; no WCAG A/AA violations', async () => {
        await openSettings();
        // Tab from the control above, so :focus-visible applies as it does for a keyboard user.
        await popup.focus('#setupCheckBtn');
        for (const id of ['copyDiagBtn', 'reportBugLink']) {
            await popup.keyboard.press('Tab');
            const ring = await popup.evaluate((i) => {
                const el = document.getElementById(i);
                const cs = window.getComputedStyle(el);
                return { focused: document.activeElement === el, width: parseFloat(cs.outlineWidth), style: cs.outlineStyle };
            }, id);
            expect(ring.focused).toBe(true);
            expect(ring.style).not.toBe('none');
            expect(ring.width).toBeGreaterThan(0);
        }
        expect(await auditA11y(popup)).toEqual([]);
    });

    test('in forced colours the buttons keep a system-colour edge and focus ring', async () => {
        await openSettings({ forcedColors: true });
        await popup.focus('#setupCheckBtn');
        await popup.keyboard.press('Tab');
        const style = await popup.evaluate(() => {
            const cs = window.getComputedStyle(document.getElementById('copyDiagBtn'));
            return { forced: window.matchMedia('(forced-colors: active)').matches, border: cs.borderTopColor, outline: cs.outlineStyle, width: cs.borderTopWidth };
        });
        expect(style.forced).toBe(true);
        expect(style.outline).not.toBe('none');
        expect(parseFloat(style.width)).toBeGreaterThan(0);
        await sleep(50);
    });
});
