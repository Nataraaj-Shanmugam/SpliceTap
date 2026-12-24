/**
 * Journeys through the Settings tab, the keyboard shortcuts, the right-click
 * menu, the editor tab, and closing and reopening the browser
 * (tests/e2e/JOURNEYS.md, SET, SHO, INS and POP-08).
 *
 * A test cannot press a browser-level shortcut or open Chrome's own menu, so
 * those start where Chrome hands over: its event, fired in the background
 * worker with the arguments Chrome sends. Everything after that is real.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch, pageFetch, waitFor } = require('./harness');
const ed = require('./editor-driver');
const {
    tabAt, openPopup, textOf, shown, untilToast, editorOpen, editorClosed, press,
    storedRules, openUnreachable, fireInWorker, copyWithWebRequest, mock
} = require('./journeys-driver');

const flip = (popup, id) => popup.click(`#${id} ~ .switch-track`);
const isOn = (popup, id) => popup.$eval('#' + id, (e) => e.checked);
const settingsOf = async (h) => (await h.bg({ type: 'getRules' })).settings;
const until = (page, url, mocked) => waitFor(async () => {
    const r = await pageFetch(page, url);
    return r.ok && (r.marker === 'true') === mocked;
}, { label: `${url} ${mocked ? 'mocked' : 'real'}` });

describe('journeys: settings, shortcuts and the editor tab', () => {
    let h;
    let popup;
    let page;
    let late;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => {
        await h.reset();
        await h.bg({ type: 'settingsUpdated', settings: { chaosMode: { enabled: false, failureRate: 0.1 }, debugMode: false, observeNetworkRules: false } });
    });
    afterEach(async () => {
        for (const p of [popup, page]) if (p && !p.isClosed()) await p.close();
        for (const p of await h.browser.pages()) if (p.url().startsWith(h.extUrl('options/')) && !p.isClosed()) await p.close();
        if (late) await late.close();
        popup = null;
        page = null;
        late = null;
    });

    const openSettings = async (app = h, over = null) => {
        const p = await openPopup(app, over);
        await p.click('#tabSettings');
        return p;
    };
    const typeRate = async (text) => {
        await popup.$eval('#chaosFailureRate', (e) => { e.focus(); e.select(); });
        await popup.keyboard.press('Backspace');
        await popup.keyboard.type(text);
        await popup.keyboard.press('Tab');
    };
    const badge = () => h.extensionEval(() => chrome.action.getBadgeText({}));

    // ---- settings ------------------------------------------------------------

    test('SET-03, SET-05: chaos mode at 100% fails the page\'s requests and marks the toolbar CHAOS, until it is off', async () => {
        page = await h.openPage();
        popup = await openSettings();
        expect(await popup.$eval('#chaosFailureRate', (e) => e.disabled)).toBe(true);
        await flip(popup, 'chaosModeEnabled');
        await typeRate('100');
        await waitFor(async () => (await settingsOf(h)).chaosMode.failureRate === 1, { label: 'the rate to be saved' });
        await waitFor(async () => {
            const r = await pageFetch(page, '/api/anything');
            return !r.ok && /^Failed to fetch/.test(r.error);
        }, { label: 'requests to fail' });
        for (let i = 0; i < 5; i++) expect((await pageFetch(page, '/api/anything')).ok).toBe(false);
        await waitFor(async () => (await badge()) === 'CHAOS', { label: 'CHAOS on the toolbar' });

        await flip(popup, 'chaosModeEnabled');
        await until(page, '/api/anything', false);
        for (let i = 0; i < 5; i++) expect((await pageFetch(page, '/api/anything')).ok).toBe(true);
        await waitFor(async () => (await badge()) !== 'CHAOS', { label: 'CHAOS gone from the toolbar' });
    });

    test('SET-04: a failure rate of 0, 101 or nothing goes back to the last good one', async () => {
        popup = await openSettings();
        await flip(popup, 'chaosModeEnabled');
        await typeRate('25');
        await waitFor(async () => (await settingsOf(h)).chaosMode.failureRate === 0.25, { label: '25% saved' });
        for (const bad of ['0', '101', '']) {
            await typeRate(bad);
            expect(await popup.$eval('#chaosFailureRate', (e) => e.value)).toBe('25');
        }
        expect((await settingsOf(h)).chaosMode).toMatchObject({ enabled: true, failureRate: 0.25 });
    });

    test('SET-09: with the setting on but Chrome\'s permission gone, the switch shows off and says why', async () => {
        await h.bg({ type: 'settingsUpdated', settings: { observeNetworkRules: true } });
        popup = await openSettings();
        await popup.waitForSelector('#observeNote:not([hidden])');
        expect(await isOn(popup, 'observeNetworkRules')).toBe(false);
        expect(await textOf(popup, '#observeNote')).toMatch(/permission is no longer granted, so this is off\. Switch it on to grant it again\.$/);
    });

    test('SET-13: debug mode writes what was intercepted to the page\'s console, and stops when it is off', async () => {
        await h.saveRule(mock('traced'));
        page = await h.openPage();
        const lines = [];
        page.on('console', (m) => { if (/\[SpliceTap\] Intercepted/.test(m.text())) lines.push(m.text()); });
        await until(page, '/api/traced', true);
        expect(lines).toEqual([]);

        popup = await openSettings();
        await flip(popup, 'debugMode');
        await waitFor(async () => {
            await pageFetch(page, '/api/traced');
            return lines.length > 0;
        }, { label: 'a line in the console' });
        expect(lines[0]).toContain(`Intercepted GET ${h.baseUrl}/api/traced (Rule: Rule traced)`);

        await flip(popup, 'debugMode');
        await waitFor(async () => {
            lines.length = 0;
            await pageFetch(page, '/api/traced');
            await pageFetch(page, '/api/traced');
            return lines.length === 0;
        }, { label: 'the console to go quiet' });
    });

    // ---- shortcuts and menu --------------------------------------------------------

    test('SHO-02: the on/off shortcut switches SpliceTap off and on for the open page', async () => {
        await h.saveRule(mock('switched'));
        page = await h.openPage();
        await until(page, '/api/switched', true);
        await fireInWorker(h, 'commands', 'onCommand', 'toggle-extension');
        await until(page, '/api/switched', false);
        popup = await openPopup(h, page);
        expect(await textOf(popup, '#statusText')).not.toBe('Active');
        await fireInWorker(h, 'commands', 'onCommand', 'toggle-extension');
        await until(page, '/api/switched', true);
    });

    test('SHO-03: the new-rule shortcut opens the editor over the page, with the site filled in, and the rule works', async () => {
        page = await h.openPage();
        await page.bringToFront();
        await fireInWorker(h, 'commands', 'onCommand', 'new-rule');
        await editorOpen(page);
        const host = new URL(h.baseUrl).host;
        await waitFor(async () => (await ed.value(page, 'tmUrl')) === `*${host}*`, { label: 'the site to be filled in' });
        await ed.fill(page, 'tmName', 'From the shortcut');
        await ed.fill(page, 'tmUrl', `*${host}/api/shortcut*`);
        await press(page, 'tmSave');
        await editorClosed(page);
        await until(page, '/api/shortcut', true);
    });

    test('SHO-04: the new-rule shortcut opens the editor tab where a page cannot show the editor', async () => {
        late = await openUnreachable(h);
        await late.page.bringToFront();
        await fireInWorker(h, 'commands', 'onCommand', 'new-rule');
        const target = await h.browser.waitForTarget((t) => t.url().startsWith(h.extUrl('options/options.html')), { timeout: 10000 });
        const tab = await target.page();
        await tab.waitForSelector('#newRuleBtn');
        await waitFor(() => tab.$eval('#version', (e) => /^v\d/.test(e.textContent)), { label: 'the tab to be ready' });
        await tab.click('#newRuleBtn');
        await editorOpen(tab);
    });

    test('SHO-05: the menu entry opens the editor over the page, with the site filled in', async () => {
        page = await h.openPage();
        await page.bringToFront();
        await fireInWorker(h, 'contextMenus', 'onClicked', { menuItemId: 'splicetap-add-rule', editable: false, pageUrl: page.url() }, await tabAt(h, page.url()));
        await editorOpen(page);
        await waitFor(async () => (await ed.value(page, 'tmUrl')) === `*${new URL(h.baseUrl).host}*`, { label: 'the site to be filled in' });
        expect(await ed.value(page, 'tmName')).toBe('');
    });

    test('SHO-06, SHO-09: the menu entry where a page cannot show the editor: a tab with the site filled in, closed by its own button', async () => {
        late = await openUnreachable(h);
        await fireInWorker(h, 'contextMenus', 'onClicked', { menuItemId: 'splicetap-add-rule', editable: false, pageUrl: late.tab.url }, late.tab);
        const target = await h.browser.waitForTarget((t) => t.url().startsWith(h.extUrl('options/options.html')), { timeout: 10000 });
        const tab = await target.page();
        await editorOpen(tab);
        await waitFor(async () => (await ed.value(tab, 'tmUrl')) === `*${late.host}*`, { label: 'the site to be filled in' });

        await press(tab, 'tmCancel');
        await editorClosed(tab);
        const closed = new Promise((resolve) => tab.once('close', () => resolve(true)));
        await tab.click('#closeTabBtn').catch((error) => { if (!tab.isClosed()) throw error; });
        expect(await closed).toBe(true);
    });

    test('SHO-07: in the editor tab, saving says so, the rule works, and New rule starts another', async () => {
        page = await h.openPage();
        const tab = await h.browser.newPage();
        await tab.goto(h.extUrl('options/options.html?action=new'), { waitUntil: 'load' });
        await editorOpen(tab);
        await ed.fill(tab, 'tmName', 'From the tab');
        await ed.fill(tab, 'tmUrl', '*/api/from-tab*');
        await press(tab, 'tmSave');
        await editorClosed(tab);
        expect(await textOf(tab, '#status')).toBe('Saved "From the tab". You can close this tab, or create another rule.');
        await page.bringToFront();
        await until(page, '/api/from-tab', true);

        await tab.bringToFront();
        await tab.click('#newRuleBtn');
        await editorOpen(tab);
        expect([await ed.value(tab, 'tmName'), await ed.value(tab, 'tmUrl')]).toEqual(['', '']);
        expect(await storedRules(h)).toHaveLength(1);
    });

    test('SHO-08: the editor tab says so when the rule to edit no longer exists', async () => {
        await h.saveRule(mock('gone'));
        await h.bg({ type: 'deleteRule', ruleId: 'gone' });
        const tab = await h.browser.newPage();
        await tab.goto(h.extUrl('options/options.html?editRule=gone'), { waitUntil: 'load' });
        await waitFor(async () => /^That rule no longer exists/.test(await textOf(tab, '#status')), { label: 'the message' });
        expect(await ed.isOpen(tab)).toBe(false);
        expect(await shown(tab, '#newRuleBtn')).toBe(true);
    });

    test('ran without errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});

describe('journeys: the log for rules Chrome applies itself', () => {
    let copy;
    let h;
    beforeAll(async () => {
        copy = copyWithWebRequest();
        h = await launch({ extensionPath: copy.dir });
    });
    afterAll(async () => {
        if (h) await h.close();
        if (copy) copy.remove();
    });

    test('SET-06: switched on in Settings, a header rule\'s requests are in the log; switched off, they are not', async () => {
        await h.saveRule({
            id: 'hdr', name: 'Add a header', enabled: true, type: 'headers',
            match: { url: '*/echo*', method: '*' },
            headersMod: { request: [{ op: 'set', name: 'X-Journey', value: 'on' }], response: [] }
        });
        const page = await h.openPage();
        const popup = await openPopup(h, page);
        await popup.click('#tabSettings');
        await flip(popup, 'observeNetworkRules');
        await waitFor(async () => (await settingsOf(h)).observeNetworkRules === true, { label: 'the setting to be saved' });
        expect(await isOn(popup, 'observeNetworkRules')).toBe(true);

        const panel = await h.browser.newPage();
        await panel.goto(h.extUrl('devtools/panel.html'), { waitUntil: 'load' });
        const rows = () => panel.$$eval('#requestItems [role="row"]', (els) => els.map((e) => e.textContent));
        await waitFor(async () => {
            await pageFetch(page, '/echo?listed');
            return (await rows()).some((r) => r.includes('Add a header'));
        }, { timeout: 15000, interval: 1000, label: 'the header rule in the panel' });

        await popup.bringToFront();
        await flip(popup, 'observeNetworkRules');
        await waitFor(async () => (await settingsOf(h)).observeNetworkRules === false, { label: 'the setting to be off' });
        await h.bg({ type: 'clearInterceptionLog' });
        expect((await pageFetch(page, '/echo')).body.headers['x-journey']).toBe('on'); // the rule still works
        await new Promise((r) => setTimeout(r, 1000));
        expect((await h.bg({ type: 'getInterceptionLog' })).entries).toEqual([]);
    });
});

describe('journeys: before Chrome allows user scripts', () => {
    let h;
    beforeAll(async () => { h = await launch({ userScripts: false }); });
    afterAll(async () => { if (h) await h.close(); });

    test('SET-12: the button beside the note opens SpliceTap\'s page in chrome://extensions', async () => {
        const popup = await openPopup(h);
        await popup.click('#tabSettings');
        await flip(popup, 'allowCodeResponses');
        await popup.waitForSelector('#codeUserScripts:not([hidden])');
        const opened = h.browser.waitForTarget((t) => t.url() === `chrome://extensions/?id=${h.extensionId}`, { timeout: 10000 });
        await popup.click('#openExtensionDetails').catch((error) => { if (!popup.isClosed()) throw error; });
        expect((await opened).url()).toContain(h.extensionId);
    });
});

describe('journeys: closing the browser and opening it again', () => {
    let dir;
    let h;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-profile-')); });
    afterEach(async () => {
        if (h) await h.close();
        h = null;
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });
    // attachWorker: a worker with DevTools attached can come back paused.
    const start = async () => { h = await launch({ args: [`--user-data-dir=${dir}`], attachWorker: false }); };
    const restart = async () => {
        const id = h.extensionId;
        await h.close();
        await start();
        expect(h.extensionId).toBe(id);
    };

    test('INS-05, INS-06: the rules are still there and answer the page; the log and the captured bodies are gone', async () => {
        await start();
        await h.saveRule(mock('lasting'));
        await h.bg({ type: 'setCaptureArmed', armed: true });
        let page = await h.openPage();
        await until(page, '/api/lasting', true);
        await waitFor(async () => {
            await pageFetch(page, '/api/recorded');
            return (await h.bg({ type: 'getCaptures' })).captures.length > 0;
        }, { label: 'a captured response' });
        await waitFor(async () => (await h.bg({ type: 'getInterceptionLog' })).entries.length > 0, { label: 'a logged request' });

        await restart();
        const popup = await openPopup(h);
        expect(await popup.$$eval('.rule-card .rule-name-btn', (els) => els.map((e) => e.firstChild.textContent))).toEqual(['Rule lasting']);
        await popup.click('#tabData');
        expect(await popup.$$('.capture-item')).toHaveLength(0);
        const panel = await h.browser.newPage();
        await panel.goto(h.extUrl('devtools/panel.html'), { waitUntil: 'load' });
        await new Promise((r) => setTimeout(r, 1000));
        expect(await panel.$$('#requestItems [role="row"]')).toHaveLength(0);
        expect((await h.bg({ type: 'getInterceptionLog' })).entries).toEqual([]);
        expect((await h.bg({ type: 'getCaptures' })).captures).toEqual([]);

        page = await h.openPage();
        await until(page, '/api/lasting', true);
    }, 90000);

    test('INS-08: data from a newer version is not applied and not changed, and the popup says why', async () => {
        await start();
        await h.saveRule(mock('newer'));
        const before = await h.extensionEval(async () => {
            await chrome.storage.local.set({ spliceTapSchemaVersion: 99 });
            return chrome.storage.local.get(['spliceTapRules', 'spliceTapSchemaVersion']);
        });
        await restart();
        const page = await h.openPage();
        await new Promise((r) => setTimeout(r, 1000)); // past the push that follows a page load
        expect((await pageFetch(page, '/api/newer')).body.real).toBe(true);
        const popup = await openPopup(h);
        await untilToast(popup, /^Your rules were saved by a newer version of SpliceTap \(data version 99;/);
        expect(await h.extensionEval(() => chrome.storage.local.get(['spliceTapRules', 'spliceTapSchemaVersion']))).toEqual(before);
    }, 90000);

    /** Reopen the browser with a count of 7, last started again `hours` ago. */
    async function countFrom(hours) {
        await start();
        await h.extensionEval((iso) => chrome.storage.local.set({ spliceTapStats: { intercepted: 7, lastReset: iso } }),
            new Date(Date.now() - hours * 3600 * 1000).toISOString());
        await restart();
        return openPopup(h);
    }

    test('the "today" count is kept when the browser is reopened the same hour', async () => {
        const popup = await countFrom(0.01);
        expect(await textOf(popup, '#statsText')).toBe('7 intercepts today');
    }, 90000);

    // Bug 1 in JOURNEYS.md: it starts again only once another request is logged.
    test.failing('POP-08: a count from two days ago is not shown as today\'s', async () => {
        const popup = await countFrom(48);
        expect(await textOf(popup, '#statsText')).toBe('0 intercepts today');
    }, 90000);
});
