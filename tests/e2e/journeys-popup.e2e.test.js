/**
 * Journeys through the toolbar popup: its header and tabs, the rule list,
 * groups and rule history (tests/e2e/JOURNEYS.md, POP, RUL, GRP and HIS).
 * Every answer comes from the real background worker, and where a journey
 * changes what a page gets, the page is asked.
 */

const { launch, pageFetch, waitFor, sleep } = require('./harness');
const ed = require('./editor-driver');
const {
    openPopup, textOf, shown, toasts, untilToast, cardNames, actionOn, clickAndClose, editorOpen,
    storedRules, storedGroups, openUnreachable, mock
} = require('./journeys-driver');

describe('journeys: the popup', () => {
    let h;
    let popup;
    let page;
    let late;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => {
        await h.reset();
        for (const group of await storedGroups(h)) await h.bg({ type: 'deleteGroup', groupId: group.id, deleteRules: true });
    });
    afterEach(async () => {
        for (const p of [popup, page]) if (p && !p.isClosed()) await p.close();
        if (late) await late.close();
        popup = null;
        page = null;
        late = null;
    });

    const withControl = async (key) => {
        await popup.keyboard.down('Control');
        await popup.keyboard.press(key);
        await popup.keyboard.up('Control');
    };
    const isMocked = async (url) => (await pageFetch(page, url)).marker === 'true';
    const until = (url, mocked) => waitFor(async () => (await isMocked(url)) === mocked, { label: `${url} to be ${mocked ? 'mocked' : 'real'}` });

    // ---- header, tabs and footer --------------------------------------------

    test('POP-03: the header names the site the popup was opened on, and no site on a browser page', async () => {
        page = await h.openPage();
        popup = await openPopup(h, page);
        await waitFor(async () => (await textOf(popup, '#hostLabel')) === '127.0.0.1', { label: 'the site name' });
        await popup.close();

        popup = await openPopup(h);
        await waitFor(async () => (await textOf(popup, '#hostLabel')) === 'this tab', { label: 'no site name' });
    });

    test('POP-04: each tab shows its own pane, and the rule buttons only on Rules', async () => {
        popup = await openPopup(h);
        const visible = async () => ({
            rules: await shown(popup, '#paneRules'),
            data: await shown(popup, '#paneData'),
            settings: await shown(popup, '#paneSettings'),
            newRule: await shown(popup, '#newRuleBtn')
        });
        expect(await visible()).toEqual({ rules: true, data: false, settings: false, newRule: true });
        await popup.click('#tabData');
        expect(await visible()).toEqual({ rules: false, data: true, settings: false, newRule: false });
        await popup.click('#tabSettings');
        expect(await visible()).toEqual({ rules: false, data: false, settings: true, newRule: false });
        await popup.click('#tabRules');
        expect(await visible()).toEqual({ rules: true, data: false, settings: false, newRule: true });
    });

    test('POP-07: "intercepts today" counts the requests answered on the page', async () => {
        await h.saveRule(mock('counted'));
        await h.bg({ type: 'resetStats' });
        page = await h.openPage();
        await h.waitForRulesInPage(page, 'counted');
        popup = await openPopup(h, page);
        expect(await textOf(popup, '#statsText')).toBe('0 intercepts today');

        await pageFetch(page, '/api/counted/1');
        await pageFetch(page, '/api/counted/2');
        await pageFetch(page, '/api/other'); // no rule: not counted
        await waitFor(async () => (await h.bg({ type: 'getInterceptionLog' })).entries.length === 2, { label: 'both in the log' });
        await popup.click('#refreshBtn');
        await waitFor(async () => (await textOf(popup, '#statsText')) === '2 intercepts today', { label: 'the new count' });
    });

    test.each([
        ['POP-09: the Refresh button', () => popup.click('#refreshBtn')],
        ['POP-10: Ctrl+R', () => withControl('r')]
    ])('%s shows a rule added elsewhere since the popup opened', async (label, refresh) => {
        await h.saveRule(mock('first'));
        popup = await openPopup(h);
        await h.saveRule(mock('second'));
        expect(await cardNames(popup)).toEqual(['Rule first']);
        await refresh();
        await waitFor(async () => (await cardNames(popup)).length === 2, { label: 'the added rule' });
        expect(await cardNames(popup)).toEqual(['Rule first', 'Rule second']);
        await untilToast(popup, /^Refreshed$/);
    });

    test('POP-13: Ctrl+T checks the enabled rules and says how many are valid', async () => {
        await h.saveRule(mock('a'));
        await h.saveRule(mock('b'));
        await h.saveRule(mock('off', { enabled: false }));
        popup = await openPopup(h);
        await withControl('t');
        await untilToast(popup, /^Checked 2: 2 valid, 0 invalid \(syntax only\)$/);
        const marks = await popup.$$eval('.status-indicator', (els) => els.map((e) => e.getAttribute('aria-label')));
        expect(marks).toEqual(['Valid (syntax check only)', 'Valid (syntax check only)', 'Not checked']);
    });

    test('POP-14: Escape closes the message, then the open panel, then the search, then the popup', async () => {
        await h.saveRule(mock('a'));
        popup = await openPopup(h);
        await popup.type('#searchInput', 'Rule');
        await popup.click('#newGroupBtn');
        await popup.click('.rule-checkbox[data-rule-id="a"]');
        await untilToast(popup, /^Rule disabled$/);

        await popup.keyboard.press('Escape');
        expect(await toasts(popup)).toEqual([]);
        expect(await shown(popup, '#groupForm')).toBe(true);

        await popup.keyboard.press('Escape');
        expect(await shown(popup, '#groupForm')).toBe(false);
        expect(await popup.$eval('#searchInput', (e) => e.value)).toBe('Rule');

        await popup.keyboard.press('Escape');
        expect(await popup.$eval('#searchInput', (e) => e.value)).toBe('');
        expect(popup.isClosed()).toBe(false);

        const closed = new Promise((resolve) => popup.once('close', resolve));
        await popup.keyboard.press('Escape').catch(() => {});
        await closed;
    });

    test('POP-16: when Chrome withholds the site, the popup says so and offers to grant it', async () => {
        const setAccess = async (hostAccess) => {
            const details = await h.browser.newPage();
            try {
                await details.goto(`chrome://extensions/?id=${h.extensionId}`, { waitUntil: 'load' });
                await details.evaluate((extensionId, access) =>
                    chrome.developerPrivate.updateExtensionConfiguration({ extensionId, hostAccess: access }), h.extensionId, hostAccess);
            } finally {
                await details.close();
            }
        };
        page = await h.openPage();
        popup = await openPopup(h, page);
        expect(await popup.$('#siteAccessNotice')).toBeNull();
        await popup.close();

        // What "This can read and change site data: when you click" sets. The
        // popup is still told the tab's address, as it is after that click.
        const pageTab = await h.extensionEval(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u), page.url());
        await setAccess('ON_CLICK');
        try {
            expect(await h.extensionEval((o) => chrome.permissions.contains({ origins: [o] }), h.baseUrl + '/*')).toBe(false);
            popup = await openPopup(h, pageTab);
            await popup.waitForSelector('#siteAccessNotice');
            expect(await textOf(popup, '#siteAccessNotice span')).toBe("SpliceTap doesn't have access to this site.");
            expect(await textOf(popup, '#siteAccessNotice button')).toBe('Grant access');
            await popup.close();
        } finally {
            await setAccess('ON_ALL_SITES');
        }

        popup = await openPopup(h, pageTab);
        expect(await popup.$('#siteAccessNotice')).toBeNull();
    });

    test('POP-17: on a tab with no content script New rule offers a reload, and after it New rule works', async () => {
        late = await openUnreachable(h);
        popup = await openPopup(h, late.tab);
        await popup.click('#newRuleBtn');
        await popup.waitForSelector('#reloadNotice');
        expect(await textOf(popup, '#reloadNotice span')).toBe('Reload this tab to start intercepting.');

        await late.start();
        await popup.click('#reloadTabBtn');
        await untilToast(popup, /^Tab reloaded/);
        expect(await popup.$('#reloadNotice')).toBeNull();
        await waitFor(() => late.page.evaluate(() => document.title === 'Late' && document.readyState === 'complete').catch(() => false), { timeout: 10000, label: 'the page to load' });
        await sleep(300); // the overlay script loads at document_idle

        await clickAndClose(popup, '#newRuleBtn');
        await editorOpen(late.page);
    });

    // ---- the rule list -------------------------------------------------------

    test('RUL-05: Space and Enter on a rule\'s switch turn it off and on, and the page follows', async () => {
        await h.saveRule(mock('keys'));
        page = await h.openPage();
        await until('/api/keys', true);
        popup = await openPopup(h, page);
        const checked = () => popup.$eval('.rule-checkbox[data-rule-id="keys"]', (e) => e.getAttribute('aria-checked'));

        await popup.focus('.rule-checkbox[data-rule-id="keys"]');
        await popup.keyboard.press('Space');
        await waitFor(async () => (await checked()) === 'false', { label: 'the switch to be off' });
        await until('/api/keys', false);

        await popup.keyboard.press('Enter');
        await waitFor(async () => (await checked()) === 'true', { label: 'the switch to be on' });
        await until('/api/keys', true);
    });

    test('RUL-06: New rule opens the editor over the page, with the site filled in, and closes the popup', async () => {
        page = await h.openPage();
        popup = await openPopup(h, page);
        await clickAndClose(popup, '#newRuleBtn');
        await editorOpen(page);
        expect(await textOfTitle()).toBe('New Rule');
        expect(await ed.value(page, 'tmUrl')).toBe(`*${new URL(h.baseUrl).host}*`);
        expect(await ed.value(page, 'tmName')).toBe('');
    });
    const textOfTitle = () => ed.inShadow(page, (root) => root.getElementById('tmTitle').textContent);

    test.each([
        ['its pencil', actionOn('edit-me', 'edit')],
        ['its name', '.rule-name-btn[data-rule-id="edit-me"]'],
        ['its row', '.rule-card[data-rule-id="edit-me"] .rule-method']
    ])('RUL-08: a rule opens in the editor from %s', async (from, selector) => {
        await h.saveRule(mock('edit-me'));
        page = await h.openPage();
        popup = await openPopup(h, page);
        await clickAndClose(popup, selector);
        await editorOpen(page);
        expect(await textOfTitle()).toBe('Edit Rule');
        expect(await ed.value(page, 'tmName')).toBe('Rule edit-me');
        expect(await ed.value(page, 'tmUrl')).toBe('*/api/edit-me*');
    });

    test('RUL-14: the check button counts valid and invalid rules and marks each one', async () => {
        await h.saveRule(mock('good'));
        // An invalid rule can only be there from an older version, so it goes
        // straight into storage; the next save makes the worker read it.
        const stored = await storedRules(h);
        await h.extensionEval((rules) => chrome.storage.local.set({ spliceTapRules: rules }), [
            ...stored, mock('bad', { response: { statusCode: 99, headers: {}, body: {}, delay: 0, mode: 'static' } })
        ]);
        await h.saveRule(mock('good', { name: 'Rule good' }));

        popup = await openPopup(h);
        await popup.click('#testAllBtn');
        await untilToast(popup, /^Checked 2: 1 valid, 1 invalid \(syntax only\)$/);
        const mark = (id) => popup.$eval(`.rule-card[data-rule-id="${id}"] .status-indicator`, (e) => e.getAttribute('aria-label'));
        expect(await mark('good')).toBe('Valid (syntax check only)');
        expect(await mark('bad')).toMatch(/^Invalid: .*status/i);
    });

    test('RUL-17: clearing the search brings the whole list back', async () => {
        await h.saveRule(mock('alpha'));
        await h.saveRule(mock('beta'));
        popup = await openPopup(h);
        expect(await shown(popup, '#searchClearBtn')).toBe(false);
        await popup.type('#searchInput', 'alpha');
        await waitFor(async () => (await cardNames(popup)).length === 1, { label: 'the search' });
        expect(await textOf(popup, '#searchResultCount')).toBe('1 of 2 rules');

        await popup.click('#searchClearBtn');
        expect(await cardNames(popup)).toEqual(['Rule alpha', 'Rule beta']);
        expect(await popup.$eval('#searchInput', (e) => [e.value, document.activeElement === e])).toEqual(['', true]);
        expect(await shown(popup, '#searchResultCount')).toBe(false);
        expect(await shown(popup, '#searchClearBtn')).toBe(false);
    });

    test('RUL-21: rows say which rules reach all requests, change the request body or run code', async () => {
        const base = { response: undefined };
        await h.saveRule(mock('all', { ...base, type: 'block', appliesTo: 'all' }));
        await h.saveRule(mock('page', { ...base, type: 'block', appliesTo: 'page' }));
        await h.saveRule(mock('body', { ...base, type: 'requestBody', match: { url: '*/api/body*', method: 'POST' }, requestBody: { mode: 'patch', patch: { a: 1 } } }));
        await h.saveRule(mock('code', { response: { mode: 'code', code: 'return { ok: 1 };', statusCode: 200, headers: {}, delay: 0 } }));
        popup = await openPopup(h);
        const row = (id, selector) => popup.$$eval(`.rule-card[data-rule-id="${id}"] ${selector}`, (els) => els.map((e) => e.textContent.trim()));

        expect(await row('all', '.rule-scope-chip')).toEqual(['All requests']);
        expect(await row('page', '.rule-scope-chip')).toEqual([]);
        expect(await row('body', '.rule-type-badge')).toEqual(['Request body']);
        expect(await row('body', '.rule-outcome')).toEqual(['→ Patch body']);
        expect(await row('code', '.rule-outcome')).toEqual(['→ Code response']);
        expect(await row('code', '.rule-scope-chip')).toEqual(['Code (off in Settings)']);

        await popup.click('#tabSettings');
        await popup.click('#allowCodeResponses');
        await waitFor(async () => (await row('code', '.rule-scope-chip'))[0] === 'Code', { label: 'the chip to change' });
        await popup.click('#allowCodeResponses');
        await waitFor(async () => (await h.bg({ type: 'getRules' })).settings.allowCodeResponses === false, { label: 'code off again' });
    });

    // ---- groups ----------------------------------------------------------------

    const chipNames = () => popup.$$eval('.group-chip-name', (els) => els.map((e) => e.textContent));
    const groupButton = (id, action) => `.group-chip[data-group-id="${id}"] [data-group-action="${action}"]`;
    const seedGroup = (id, name) => h.bg({ type: 'saveGroup', group: { id, name, enabled: true } });

    test('GRP-01: create a group', async () => {
        popup = await openPopup(h);
        await popup.click('#newGroupBtn');
        await popup.keyboard.type('Checkout');
        await popup.keyboard.press('Enter');
        await waitFor(async () => (await chipNames()).length === 1, { label: 'the group' });
        expect(await chipNames()).toEqual(['Checkout']);
        expect(await storedGroups(h)).toEqual([{ id: expect.any(String), name: 'Checkout', enabled: true }]);
        await untilToast(popup, /^Group "Checkout" created/);
    });

    test('GRP-02: an empty name and a name already used are refused, with the reason', async () => {
        await seedGroup('g1', 'Checkout');
        popup = await openPopup(h);
        await popup.click('#newGroupBtn');
        await popup.keyboard.press('Enter');
        expect(await textOf(popup, '#groupNameError')).toBe('Enter a name for the group.');
        await popup.keyboard.type('checkout');
        expect(await shown(popup, '#groupNameError')).toBe(false);
        await popup.click('#groupFormSave');
        expect(await textOf(popup, '#groupNameError')).toBe('A group named "Checkout" already exists.');
        expect((await storedGroups(h)).map((g) => g.name)).toEqual(['Checkout']);
    });

    test('GRP-03: rename a group; its rules stay in it', async () => {
        await seedGroup('g1', 'Checkout');
        await h.saveRule(mock('a', { groupId: 'g1' }));
        popup = await openPopup(h);
        await popup.click(groupButton('g1', 'rename'));
        expect(await popup.$eval('#groupNameInput', (e) => e.value)).toBe('Checkout');
        await popup.keyboard.type('Payments'); // the old name is selected
        await popup.keyboard.press('Enter');
        await waitFor(async () => (await chipNames())[0] === 'Payments', { label: 'the new name' });
        expect(await storedGroups(h)).toEqual([{ id: 'g1', name: 'Payments', enabled: true }]);
        expect(await textOf(popup, '.rule-card[data-rule-id="a"] .rule-group-label')).toBe('Group: Payments');
    });

    test('GRP-04: move a rule into a group, and out again', async () => {
        await seedGroup('g1', 'Checkout');
        await h.saveRule(mock('a'));
        popup = await openPopup(h);
        const move = async (value) => {
            await popup.click(actionOn('a', 'group'));
            await popup.select('#ruleGroupSelect', value);
            await popup.click('[data-panel-apply]');
        };
        await move('g1');
        await untilToast(popup, /^Moved "Rule a" to group "Checkout"$/);
        expect((await storedRules(h))[0].groupId).toBe('g1');
        expect(await textOf(popup, '.rule-card[data-rule-id="a"] .rule-group-label')).toBe('Group: Checkout');

        await move('');
        await untilToast(popup, /^Removed "Rule a" from its group$/);
        expect((await storedRules(h))[0].groupId).toBeUndefined();
        expect(await popup.$('.rule-card[data-rule-id="a"] .rule-group-label')).toBeNull();
    });

    test('GRP-05: switching a group off stops its rules on the page, and on starts them again', async () => {
        await seedGroup('g1', 'Checkout');
        await h.saveRule(mock('in', { groupId: 'g1' }));
        await h.saveRule(mock('out'));
        page = await h.openPage();
        await until('/api/in', true);
        await until('/api/out', true);
        popup = await openPopup(h, page);

        await popup.click('.group-chip[data-group-id="g1"] .group-switch');
        await untilToast(popup, /^Group "Checkout" off/);
        await until('/api/in', false);
        expect(await isMocked('/api/out')).toBe(true);
        expect(await textOf(popup, '#statusText')).toBe('Active (1)');
        expect(await textOf(popup, '.rule-card[data-rule-id="in"] .group-off-chip')).toMatch(/^Group off/);

        await popup.click('.group-chip[data-group-id="g1"] .group-switch');
        await until('/api/in', true);
        expect(await textOf(popup, '#statusText')).toBe('Active (2)');
        expect(await popup.$('.group-off-chip')).toBeNull();
    });

    test('GRP-06: show one group\'s rules, the ungrouped ones, and all of them', async () => {
        await seedGroup('g1', 'Checkout');
        await h.saveRule(mock('in', { groupId: 'g1' }));
        await h.saveRule(mock('out'));
        popup = await openPopup(h);
        await popup.select('#groupFilter', 'g1');
        expect(await cardNames(popup)).toEqual(['Rule in']);
        await popup.select('#groupFilter', 'none');
        expect(await cardNames(popup)).toEqual(['Rule out']);
        await popup.select('#groupFilter', '');
        expect(await cardNames(popup)).toEqual(['Rule in', 'Rule out']);
    });

    test('GRP-07: deleting a group keeps its rules, and they still answer the page', async () => {
        await seedGroup('g1', 'Checkout');
        await h.saveRule(mock('kept', { groupId: 'g1' }));
        page = await h.openPage();
        await until('/api/kept', true);
        popup = await openPopup(h, page);
        await popup.click(groupButton('g1', 'delete'));
        expect(await textOf(popup, '#groupDeleteTitle')).toMatch(/^Delete group "Checkout"\? Its 1 rule .*ungrouped\.$/);
        await popup.click('#groupDeleteConfirm');
        await untilToast(popup, /^Deleted group "Checkout"/);
        expect(await storedGroups(h)).toEqual([]);
        expect((await storedRules(h)).map((r) => [r.id, r.groupId])).toEqual([['kept', undefined]]);
        expect(await cardNames(popup)).toEqual(['Rule kept']);
        expect(await isMocked('/api/kept')).toBe(true);
    });

    test('GRP-07: deleting a group with no rules does not offer to delete them', async () => {
        await seedGroup('g1', 'Empty');
        popup = await openPopup(h);
        await popup.click(groupButton('g1', 'delete'));
        expect(await textOf(popup, '#groupDeleteTitle')).toBe('Delete group "Empty"? It has no rules.');
        expect(await shown(popup, '#groupDeleteRules')).toBe(false);
        expect(await shown(popup, '#groupDeleteRulesLabel')).toBe(false);
        await popup.click('#groupDeleteConfirm');
        await untilToast(popup, /^Deleted group "Empty"$/);
        expect(await storedGroups(h)).toEqual([]);
    });

    test('GRP-08: deleting a group with its rules removes them from the list and the page, and no others', async () => {
        await seedGroup('g1', 'Checkout');
        await h.saveRule(mock('in', { groupId: 'g1' }));
        await h.saveRule(mock('out'));
        page = await h.openPage();
        await until('/api/in', true);
        popup = await openPopup(h, page);
        await popup.click(groupButton('g1', 'delete'));
        await popup.click('#groupDeleteRules');
        expect(await textOf(popup, '#groupDeleteConfirm')).toBe('Delete group and 1 rule');
        await popup.click('#groupDeleteConfirm');
        await waitFor(async () => (await cardNames(popup)).length === 1, { label: 'the rule to go' });
        expect(await cardNames(popup)).toEqual(['Rule out']);
        expect(await storedGroups(h)).toEqual([]);
        await until('/api/in', false);
        expect(await isMocked('/api/out')).toBe(true);
    });

    test('GRP-05, GRP-07: with one rule in the group, the messages are about one rule', async () => {
        await seedGroup('g1', 'Checkout');
        await h.saveRule(mock('only', { groupId: 'g1' }));
        popup = await openPopup(h);
        await popup.click(groupButton('g1', 'delete'));
        const question = await textOf(popup, '#groupDeleteTitle');
        await popup.click('#groupDeleteRules');
        const both = await textOf(popup, '#groupDeleteTitle');
        await popup.click('#groupDeleteCancel');
        const flip = () => popup.click('.group-chip[data-group-id="g1"] .group-switch');
        await flip();
        const off = await untilToast(popup, /^Group "Checkout" off/);
        await flip();
        const on = await untilToast(popup, /^Group "Checkout" on/);
        await popup.click(groupButton('g1', 'delete'));
        await popup.click('#groupDeleteConfirm');
        const deleted = await untilToast(popup, /^Deleted group "Checkout"/);
        expect([question, both, off, on, deleted]).toEqual([
            expect.stringContaining('Its 1 rule stays, ungrouped.'),
            expect.stringContaining('and its 1 rule? The rule is deleted too'),
            expect.stringContaining('its 1 rule is paused'),
            expect.stringContaining('its 1 rule applies again'),
            expect.stringContaining('its 1 rule is now ungrouped')
        ]);
    });

    // ---- history -----------------------------------------------------------------

    const versionOf = (n) => mock('v', { response: { statusCode: 200, headers: {}, body: { version: n }, delay: 0, mode: 'static' }, name: `Version ${n}` });
    const historyRows = () => popup.$$eval('.history-item .history-what', (els) => els.map((e) => e.textContent));

    test('HIS-01, HIS-02: a rule\'s earlier version is listed, and restoring it gives the page the old answer', async () => {
        await h.saveRule(versionOf(1));
        await h.saveRule(versionOf(2));
        page = await h.openPage();
        await waitFor(async () => (await pageFetch(page, '/api/v')).body.version === 2, { label: 'version 2 on the page' });

        popup = await openPopup(h, page);
        await popup.click(actionOn('v', 'history'));
        await popup.waitForSelector('.history-item');
        expect(await historyRows()).toEqual(['Version 1 — mock · */api/v*']);

        await popup.click('[data-history-restore="0"]');
        await untilToast(popup, /^Restored "Version 1" to the version from /);
        expect(await cardNames(popup)).toEqual(['Version 1']);
        await waitFor(async () => (await pageFetch(page, '/api/v')).body.version === 1, { label: 'version 1 on the page' });
    });

    test('HIS-04: a rule that was never changed says there are no earlier versions', async () => {
        await h.saveRule(mock('unchanged'));
        popup = await openPopup(h);
        await popup.click(actionOn('unchanged', 'history'));
        await popup.waitForSelector('.rule-panel-note');
        expect(await textOf(popup, '.rule-panel-note')).toMatch(/^No earlier versions yet\./);
        await popup.click('[data-panel-cancel]');
        expect(await popup.$('.rule-panel')).toBeNull();
    });

    test('HIS-05: after seven changes the last five versions are there, newest first', async () => {
        for (let n = 1; n <= 8; n++) await h.saveRule(versionOf(n));
        popup = await openPopup(h);
        await popup.click(actionOn('v', 'history'));
        await popup.waitForSelector('.history-item');
        expect(await historyRows()).toEqual([7, 6, 5, 4, 3].map((n) => `Version ${n} — mock · */api/v*`));
    });

    test('ran without errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});
