/**
 * Batch 3, group G6 "popup + panel": rule groups (the group bar, the group on
 * each row, Move to group) and a rule's version history (PER-65). What goes
 * out and comes in is in the manager: journeys-data and plan-manager.
 *
 * The background's group and history messages are answered by a stub the popup
 * page installs over chrome.runtime.sendMessage before it loads (everything
 * else reaches the real background).
 * Tests that can only pass with the real thing are marked afterMerge.
 */

const { launch, waitFor, sleep, auditA11y } = require('./harness');

const afterMerge = test; // flipped after the batch-3 merge

const POPUP_SIZE = { width: 400, height: 600 };

const rule = (id, overrides = {}) => ({
    id,
    name: `Rule ${id}`,
    enabled: true,
    type: 'mock',
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, headers: {}, body: {}, delay: 0, mode: 'static' },
    ...overrides
});

/**
 * Runs in the popup page before its own script. Answers the group and history
 * messages from page state; getRules/setRules go to the real background with
 * groupId taken off (the real schema in this tree does not know it yet) and
 * put back on the way out. Everything is recorded in window.__b3.calls.
 */
const stubBackend = (cfg) => {
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    const state = {
        groups: (cfg.groups || []).map((g) => ({ ...g })),
        map: { ...(cfg.ruleGroups || {}) },
        history: cfg.history || {},
        calls: [],
        minted: 0
    };
    window.__b3 = state;
    window.__blobs = [];
    window.__downloads = [];
    const createObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { window.__blobs.push(blob); return createObjectURL(blob); };
    window.HTMLAnchorElement.prototype.click = function click() { window.__downloads.push(this.download); };

    const clone = (value) => JSON.parse(JSON.stringify(value));
    const out = (response) => {
        if (!response || !Array.isArray(response.rules)) return response;
        return {
            ...response,
            groups: clone(state.groups),
            rules: response.rules.map((r) => (state.map[r.id] ? { ...r, groupId: state.map[r.id] } : r))
        };
    };

    chrome.runtime.sendMessage = async (message, ...rest) => {
        const type = message && message.type;
        if (type === 'getRules') return out(await real(message, ...rest));
        if (type === 'setRules') {
            state.calls.push(clone(message));
            const rules = message.rules.map(({ groupId, ...plain }) => {
                if (groupId) state.map[plain.id] = groupId;
                else delete state.map[plain.id];
                return plain;
            });
            if (Array.isArray(message.groups)) state.groups = clone(message.groups);
            return out(await real({ type: 'setRules', rules }, ...rest));
        }
        if (type === 'saveGroup') {
            state.calls.push(clone(message));
            const group = { ...message.group };
            if (!group.id) group.id = `group_stub_${++state.minted}`;
            const at = state.groups.findIndex((g) => g.id === group.id);
            if (at >= 0) state.groups[at] = group; else state.groups.push(group);
            return { success: true, group };
        }
        if (type === 'toggleGroup') {
            state.calls.push(clone(message));
            const group = state.groups.find((g) => g.id === message.groupId);
            if (!group) return { success: false, error: 'Group not found' };
            group.enabled = !!message.enabled;
            return { success: true, group };
        }
        if (type === 'deleteGroup') {
            state.calls.push(clone(message));
            state.groups = state.groups.filter((g) => g.id !== message.groupId);
            for (const id of Object.keys(state.map)) {
                if (state.map[id] !== message.groupId) continue;
                delete state.map[id];
                if (message.deleteRules) await real({ type: 'deleteRule', ruleId: id });
            }
            return { success: true };
        }
        if (type === 'setRuleGroup') {
            state.calls.push(clone(message));
            if (message.groupId) state.map[message.ruleId] = message.groupId; else delete state.map[message.ruleId];
            return { success: true };
        }
        if (type === 'getRuleHistory') {
            state.calls.push(clone(message));
            if (cfg.historyUnsupported) return { success: false, error: 'Unknown message type' };
            return { success: true, versions: clone(state.history[message.ruleId] || []) };
        }
        if (type === 'restoreRuleVersion') {
            state.calls.push(clone(message));
            const version = (state.history[message.ruleId] || []).find((v) => v.savedAt === message.savedAt);
            if (!version) return { success: false, error: 'No such version' };
            await real({ type: 'saveRule', rule: version.rule });
            return { success: true, rule: version.rule };
        }
        return real(message, ...rest);
    };
};

describe('batch 3: popup groups and history', () => {
    let h;
    let popup;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => {
        if (popup && !popup.isClosed()) await popup.close();
        popup = null;
    });

    async function openPopup(rules = [], { settings = {}, viewport = POPUP_SIZE, cfg = {}, beforeLoad = null, colorScheme = null } = {}) {
        await h.reset();
        await h.bg({ type: 'settingsUpdated', settings });
        for (const r of rules) await h.saveRule(r);
        popup = await h.browser.newPage();
        popup.on('pageerror', (e) => h.record({ where: 'popup', text: 'pageerror: ' + e.message }));
        popup.on('console', (m) => { if (m.type() === 'error') h.record({ where: 'popup', text: m.text() }); });
        await popup.setViewport(viewport);
        if (colorScheme) {
            const cdp = await popup.createCDPSession();
            await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: colorScheme }] });
        }
        await popup.evaluateOnNewDocument(stubBackend, cfg);
        if (beforeLoad) await popup.evaluateOnNewDocument(beforeLoad);
        await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        await popup.waitForSelector('#rulesContainer .rule-card, #rulesContainer .empty-state');
        await sleep(200);
        return popup;
    }

    async function settle(p) {
        await p.mouse.move(0, 0);
        await p.evaluate(() => Promise.race([
            Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))),
            new Promise((resolve) => setTimeout(resolve, 2000))
        ]));
        await sleep(100);
    }

    const calls = (type) => popup.evaluate((t) => window.__b3.calls.filter((c) => !t || c.type === t), type || null);
    const toastTexts = () => popup.evaluate(() =>
        Array.from(document.querySelectorAll('.toast:not(.closing)')).map((t) => t.innerText.replace(/\s+/g, ' ').trim()));
    const liveText = () => popup.$eval('#liveRegion', (r) => r.textContent);
    const storedRules = async () => (await h.bg({ type: 'getRules' })).rules;
    const rows = () => popup.$$eval('.rule-card', (cards) => cards.map((c) => ({
        id: c.dataset.ruleId,
        inactive: c.classList.contains('disabled'),
        group: c.querySelector('.rule-group-label') ? c.querySelector('.rule-group-label').textContent.replace(/^Group: /, '') : null,
        groupOff: !!c.querySelector('.group-off-chip'),
        disabledChip: !!c.querySelector('.disabled-chip')
    })));
    const chips = () => popup.$$eval('#groupChips .group-chip', (list) => list.map((c) => ({
        id: c.dataset.groupId,
        name: c.querySelector('.group-chip-name').textContent,
        count: c.querySelector('.group-chip-count').textContent.replace(/\s*rules?$/, ''),
        on: c.querySelector('input[type=checkbox]').checked,
        off: c.classList.contains('is-off')
    })));
    const focusedLabel = () => popup.evaluate(() => {
        const el = document.activeElement;
        return el ? (el.getAttribute('aria-label') || el.id || el.textContent.trim()) : null;
    });
    const hoverRow = async (id) => {
        await popup.hover(`.rule-card[data-rule-id="${id}"] .rule-name-btn`);
    };

    const G = [{ id: 'g1', name: 'Auth', enabled: true }, { id: 'g2', name: 'Payments', enabled: false }];
    const RULES = [rule('a'), rule('b'), rule('c'), rule('d')];
    const MAP = { a: 'g1', b: 'g1', c: 'g2' };
    const WITH_GROUPS = { cfg: { groups: G, ruleGroups: MAP } };

    // =========================================================== GROUPS ===
    describe('B3-GROUPS: the group bar', () => {
        test('with no groups: a New group button, no chips, no filter and no help text', async () => {
            await openPopup(RULES);
            expect(await popup.$eval('#newGroupBtn', (b) => b.textContent.trim())).toBe('New group');
            expect(await popup.$eval('#groupChips', (c) => c.hidden)).toBe(true);
            expect(await popup.$eval('#groupFilterWrap', (c) => c.hidden)).toBe(true);
            expect(await popup.$eval('#groupHelp', (c) => c.hidden)).toBe(true);
            expect((await rows()).every((r) => r.group === null)).toBe(true);
            // no group, so nothing to move a rule to
            expect(await popup.$$('.rule-action[data-action="group"]')).toHaveLength(0);
        });

        test('chips show name, rule count and an on/off switch; the help says precedence follows the full list', async () => {
            await openPopup(RULES, WITH_GROUPS);
            expect(await chips()).toEqual([
                { id: 'g1', name: 'Auth', count: '2', on: true, off: false },
                { id: 'g2', name: 'Payments', count: '1', on: false, off: true }
            ]);
            const help = await popup.$eval('#groupHelp', (p) => ({ hidden: p.hidden, text: p.textContent }));
            expect(help.hidden).toBe(false);
            expect(help.text).toMatch(/never change precedence/);
            expect(help.text).toMatch(/full list/);
            expect(await popup.$eval('#groupFilter', (s) => Array.from(s.options).map((o) => o.textContent)))
                .toEqual(['All rules (4)', 'Ungrouped (1)', 'Auth (2)', 'Payments (1)']);
        });

        test('each row names its group; a rule in an off group renders inactive, and says why in words', async () => {
            await openPopup(RULES, WITH_GROUPS);
            expect(await rows()).toEqual([
                { id: 'a', inactive: false, group: 'Auth', groupOff: false, disabledChip: false },
                { id: 'b', inactive: false, group: 'Auth', groupOff: false, disabledChip: false },
                { id: 'c', inactive: true, group: 'Payments', groupOff: true, disabledChip: false },
                { id: 'd', inactive: false, group: null, groupOff: false, disabledChip: false }
            ]);
            expect(await popup.$eval('.rule-card[data-rule-id="c"] .group-off-chip', (c) => c.textContent)).toMatch(/Group off.*switched off/);
            // the rule's own switch still says it is on: it is the group that is off
            expect(await popup.$eval('.rule-card[data-rule-id="c"] .rule-checkbox', (c) => c.getAttribute('aria-checked'))).toBe('true');
            // the status badge counts rules that can act: a, b and d
            expect(await popup.$eval('#statusText', (t) => t.textContent)).toBe('Active (3)');
        });

        test('switching a group sends toggleGroup, re-renders its rows and announces it', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.click('#groupChips [data-group-id="g1"] .switch');
            await waitFor(async () => (await calls('toggleGroup')).length === 1, { label: 'toggleGroup' });
            expect((await calls('toggleGroup'))[0]).toMatchObject({ groupId: 'g1', enabled: false });
            await waitFor(async () => (await rows()).filter((r) => r.inactive).length === 3, { label: 'rows to go inactive' });
            expect((await chips())[0]).toMatchObject({ on: false, off: true });
            expect(await liveText()).toMatch(/Group "Auth" off .* its 2 rules are paused/);
            expect(await popup.$eval('#statusText', (t) => t.textContent)).toBe('Active (1)');
            // focus stays on the switch that was used
            expect(await focusedLabel()).toBe('Enable group Auth');
            await popup.click('#groupChips [data-group-id="g2"] .switch');
            await waitFor(async () => (await rows()).find((r) => r.id === 'c').inactive === false, { label: 'c to come back' });
            expect(await liveText()).toMatch(/Group "Payments" on/);
        });

        test('a rule switched off by itself still shows Disabled, whatever its group does', async () => {
            await openPopup([rule('a', { enabled: false }), rule('b')], { cfg: { groups: G, ruleGroups: { a: 'g1', b: 'g1' } } });
            expect((await rows())[0]).toMatchObject({ inactive: true, disabledChip: true, groupOff: false });
        });

        test('a switch the background refuses snaps back and says so', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.evaluate(() => {
                const send = chrome.runtime.sendMessage;
                chrome.runtime.sendMessage = (m, ...r) => (m && m.type === 'toggleGroup' ? Promise.resolve({ success: false, error: 'nope' }) : send(m, ...r));
            });
            await popup.click('#groupChips [data-group-id="g1"] .switch');
            await waitFor(async () => (await toastTexts()).some((t) => /nope/.test(t)), { label: 'error toast' });
            expect((await chips())[0].on).toBe(true);
        });
    });

    describe('B3-GROUPS: New, rename, delete', () => {
        test('New group: type a name, Enter creates it; focus returns to the button and it is announced', async () => {
            await openPopup(RULES);
            await popup.click('#newGroupBtn');
            expect(await popup.$eval('#newGroupBtn', (b) => b.getAttribute('aria-expanded'))).toBe('true');
            expect(await focusedLabel()).toBe('groupNameInput');
            await popup.keyboard.type('Checkout');
            await popup.keyboard.press('Enter');
            await waitFor(async () => (await chips()).length === 1, { label: 'a chip' });
            expect((await calls('saveGroup'))[0].group).toEqual({ name: 'Checkout', enabled: true });
            expect((await chips())[0]).toMatchObject({ name: 'Checkout', count: '0', on: true });
            expect(await popup.$eval('#groupForm', (f) => f.hidden)).toBe(true);
            expect(await focusedLabel()).toBe('newGroupBtn');
            expect(await liveText()).toMatch(/Group "Checkout" created/);
            expect(await popup.$eval('#groupHelp', (p) => p.hidden)).toBe(false);
        });

        test('an empty or duplicate name is refused inline, with the field marked invalid and the error announced', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.click('#newGroupBtn');
            await popup.keyboard.press('Enter');
            expect(await popup.$eval('#groupNameError', (e) => e.textContent)).toBe('Enter a name for the group.');
            expect(await popup.$eval('#groupNameInput', (i) => i.getAttribute('aria-invalid'))).toBe('true');
            expect(await liveText()).toBe('Enter a name for the group.');

            await popup.keyboard.type('auth');
            expect(await popup.$eval('#groupNameError', (e) => e.hidden)).toBe(true); // typing clears it
            await popup.keyboard.press('Enter');
            expect(await popup.$eval('#groupNameError', (e) => e.textContent)).toBe('A group named "Auth" already exists.');
            expect(await calls('saveGroup')).toHaveLength(0);
            expect(await popup.$eval('#groupNameInput', (i) => i.maxLength)).toBe(60);
        });

        test('Escape closes the form and gives focus back; Cancel does too', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.click('#newGroupBtn');
            await popup.keyboard.press('Escape');
            expect(await popup.$eval('#groupForm', (f) => f.hidden)).toBe(true);
            expect(await focusedLabel()).toBe('newGroupBtn');
            expect(popup.isClosed()).toBe(false);

            await popup.click('#newGroupBtn');
            await popup.click('#groupFormCancel');
            expect(await popup.$eval('#groupForm', (f) => f.hidden)).toBe(true);
        });

        test('Rename: prefilled, saves the same id with the new name, focus returns to the Rename button', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.click('#groupChips [data-group-id="g1"] [data-group-action="rename"]');
            expect(await popup.$eval('#groupFormTitle', (t) => t.textContent)).toBe('Rename group "Auth"');
            expect(await popup.$eval('#groupNameInput', (i) => i.value)).toBe('Auth');
            expect(await popup.$eval('#groupFormSave', (b) => b.textContent)).toBe('Save name');
            await popup.keyboard.type('Auth & Sessions'); // the field opens selected
            await popup.keyboard.press('Enter');
            await waitFor(async () => (await chips())[0].name === 'Auth & Sessions', { label: 'the new name' });
            expect((await calls('saveGroup'))[0].group).toEqual({ id: 'g1', name: 'Auth & Sessions', enabled: true });
            expect(await focusedLabel()).toBe('Rename group Auth & Sessions');
            expect((await rows())[0].group).toBe('Auth & Sessions');
        });

        test('Delete: keeps its rules, ungrouped, by default', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.click('#groupChips [data-group-id="g1"] [data-group-action="delete"]');
            expect(await popup.$eval('#groupDeleteTitle', (t) => t.textContent)).toBe('Delete group "Auth"? Its 2 rules stay, ungrouped.');
            expect(await popup.$eval('#groupDeleteConfirm', (b) => b.textContent)).toBe('Delete group');
            expect(await focusedLabel()).toBe('groupDeleteRules');
            await popup.click('#groupDeleteConfirm');
            await waitFor(async () => (await chips()).length === 1, { label: 'chip to go' });
            expect((await calls('deleteGroup'))[0]).toEqual({ type: 'deleteGroup', groupId: 'g1', deleteRules: false });
            expect((await storedRules()).map((r) => r.id)).toEqual(['a', 'b', 'c', 'd']);
            expect((await rows()).slice(0, 2).every((r) => r.group === null)).toBe(true);
            expect(await liveText()).toMatch(/Deleted group "Auth"; its 2 rules are now ungrouped/);
            expect(await focusedLabel()).toBe('newGroupBtn');
        });

        test('Delete with "also delete its rules" says so before it does it, and deletes them', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.click('#groupChips [data-group-id="g1"] [data-group-action="delete"]');
            await popup.click('#groupDeleteRules');
            expect(await popup.$eval('#groupDeleteTitle', (t) => t.textContent)).toMatch(/and its 2 rules\? The rules are deleted too and this cannot be undone/);
            expect(await popup.$eval('#groupDeleteConfirm', (b) => b.textContent)).toBe('Delete group and 2 rules');
            expect(await liveText()).toMatch(/cannot be undone/);
            await popup.click('#groupDeleteConfirm');
            await waitFor(async () => (await storedRules()).length === 2, { label: 'rules to be deleted' });
            expect((await calls('deleteGroup'))[0]).toMatchObject({ groupId: 'g1', deleteRules: true });
            expect((await storedRules()).map((r) => r.id).sort()).toEqual(['c', 'd']);
            expect(await popup.$eval('#tabRuleCount', (t) => t.textContent)).toBe('2');
        });

        test('Cancel and Escape leave the group alone and return focus to its Delete button', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.click('#groupChips [data-group-id="g2"] [data-group-action="delete"]');
            await popup.keyboard.press('Escape');
            expect(await popup.$eval('#groupDeletePanel', (p) => p.hidden)).toBe(true);
            expect(await focusedLabel()).toBe('Delete group Payments');
            expect(await calls('deleteGroup')).toHaveLength(0);
            expect(await chips()).toHaveLength(2);
        });
    });

    describe('B3-GROUPS: Move to group and the filter', () => {
        test('Move to group: pick a group, Move; the row shows it and the move is announced', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await hoverRow('d');
            await popup.click('.rule-action[data-action="group"][data-rule-id="d"]');
            expect(await focusedLabel()).toBe('ruleGroupSelect');
            expect(await popup.$eval('.rule-card[data-rule-id="d"] .rule-panel', (p) => p.getAttribute('aria-label'))).toBe('Move Rule d to a group');
            expect(await popup.$eval('#ruleGroupSelect', (s) => Array.from(s.options).map((o) => o.textContent))).toEqual(['No group', 'Auth', 'Payments']);
            await popup.select('#ruleGroupSelect', 'g1');
            await popup.click('.rule-panel [data-panel-apply]');
            await waitFor(async () => (await rows()).find((r) => r.id === 'd').group === 'Auth', { label: 'group on the row' });
            expect((await calls('setRuleGroup'))[0]).toEqual({ type: 'setRuleGroup', ruleId: 'd', groupId: 'g1' });
            expect(await liveText()).toBe('Moved "Rule d" to group "Auth"');
            expect(await popup.$('.rule-panel')).toBeNull();
            expect(await focusedLabel()).toBe('Move Rule d to a group');
            expect((await chips())[0].count).toBe('3');
        });

        test('choosing "No group" removes it from its group', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await hoverRow('a');
            await popup.click('.rule-action[data-action="group"][data-rule-id="a"]');
            expect(await popup.$eval('#ruleGroupSelect', (s) => s.value)).toBe('g1'); // starts at the current group
            await popup.select('#ruleGroupSelect', '');
            await popup.click('.rule-panel [data-panel-apply]');
            await waitFor(async () => (await rows())[0].group === null, { label: 'group to go' });
            expect((await calls('setRuleGroup'))[0]).toEqual({ type: 'setRuleGroup', ruleId: 'a', groupId: null });
            expect(await liveText()).toBe('Removed "Rule a" from its group');
        });

        test('Escape closes the panel without moving anything, and a click inside does not open the editor', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await hoverRow('d');
            await popup.click('.rule-action[data-action="group"][data-rule-id="d"]');
            // A click on the panel's own background (not on the <label for>, which on
            // current Chrome opens the select's native picker and swallows the first Escape).
            await popup.click('.rule-panel', { offset: { x: 2, y: 2 } });
            expect(await popup.$('.rule-panel')).not.toBeNull();
            await popup.keyboard.press('Escape');
            expect(await popup.$('.rule-panel')).toBeNull();
            expect(await focusedLabel()).toBe('Move Rule d to a group');
            expect(await calls('setRuleGroup')).toHaveLength(0);
            expect(popup.isClosed()).toBe(false);
        });

        test('the filter narrows the list to a group, hides reordering, and counts', async () => {
            await openPopup(RULES, WITH_GROUPS);
            expect(await popup.$$('.rule-action[data-action="move-up"]')).toHaveLength(4);
            await popup.focus('#groupFilter');
            await popup.select('#groupFilter', 'g1');
            await waitFor(async () => (await rows()).length === 2, { label: 'filtered rows' });
            expect((await rows()).map((r) => r.id)).toEqual(['a', 'b']);
            expect(await popup.$$('.rule-action[data-action="move-up"]')).toHaveLength(0);
            expect(await popup.$eval('#searchResultCount', (c) => ({ hidden: c.hidden, text: c.textContent }))).toEqual({ hidden: false, text: '2 of 4 rules' });
            expect(await liveText()).toBe('Showing 2 of 4 rules');
            expect(await focusedLabel()).toBe('groupFilter');

            await popup.select('#groupFilter', 'none');
            await waitFor(async () => (await rows()).length === 1, { label: 'ungrouped rows' });
            expect((await rows())[0].id).toBe('d');

            await popup.select('#groupFilter', '');
            await waitFor(async () => (await rows()).length === 4, { label: 'all rows' });
            expect(await popup.$$('.rule-action[data-action="move-up"]')).toHaveLength(4);
        });

        test('the filter and the search combine, and an empty group says so', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.select('#groupFilter', 'g1');
            await popup.type('#searchInput', 'Rule b');
            await waitFor(async () => (await rows()).length === 1, { label: 'combined filter' });
            expect((await rows())[0].id).toBe('b');
            await popup.click('#searchClearBtn');
            await popup.evaluate(() => { document.getElementById('groupFilter').value = 'g1'; });
            // move everything out of Auth, then look at it
            for (const id of ['a', 'b']) {
                await hoverRow(id);
                await popup.click(`.rule-action[data-action="group"][data-rule-id="${id}"]`);
                await popup.select('#ruleGroupSelect', '');
                await popup.click('.rule-panel [data-panel-apply]');
                await waitFor(async () => (await rows()).every((r) => r.id !== id), { label: `${id} to leave` });
            }
            expect(await popup.$eval('.empty-state h2', (h2) => h2.textContent)).toBe('No rules in this group');
        });

        test('a filter on a group that gets deleted falls back to all rules', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.select('#groupFilter', 'g1');
            await popup.click('#groupChips [data-group-id="g1"] [data-group-action="delete"]');
            await popup.click('#groupDeleteConfirm');
            await waitFor(async () => (await rows()).length === 4, { label: 'all rows back' });
            expect(await popup.$eval('#groupFilter', (s) => s.value)).toBe('');
        });
    });

    // ================================================================ PER-65 ===
    describe('PER-65: a rule\'s version history', () => {
        const NOW = Date.now();
        const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
        const HISTORY = {
            a: [
                { savedAt: iso(5 * 60000), rule: rule('a', { name: 'Rule a v2' }) },
                { savedAt: iso(2 * 3600000), rule: rule('a', { name: 'Rule a v1', type: 'block', match: { url: '*/old*', method: 'GET' } }) }
            ]
        };

        test('History lists the versions, newest first, each with a Restore named for its age', async () => {
            await openPopup(RULES, { cfg: { history: HISTORY } });
            await hoverRow('a');
            await popup.click('.rule-action[data-action="history"][data-rule-id="a"]');
            await popup.waitForSelector('.rule-panel .history-item');
            expect((await calls('getRuleHistory'))[0]).toEqual({ type: 'getRuleHistory', ruleId: 'a' });
            const items = await popup.$$eval('.history-item', (list) => list.map((li) => ({
                when: li.querySelector('.history-when').textContent,
                what: li.querySelector('.history-what').textContent,
                label: li.querySelector('button').getAttribute('aria-label')
            })));
            expect(items).toEqual([
                { when: '5 min ago', what: 'Rule a v2 — mock · */api/a*', label: 'Restore the version from 5 min ago of Rule a' },
                { when: '2 h ago', what: 'Rule a v1 — block · */old*', label: 'Restore the version from 2 h ago of Rule a' }
            ]);
            expect(await popup.$eval('.rule-panel', (p) => p.getAttribute('aria-label'))).toBe('Version history of Rule a');
            expect(await liveText()).toBe('2 earlier versions, newest first');
            expect(await focusedLabel()).toBe('Restore the version from 5 min ago of Rule a');
            expect(await popup.$eval('.rule-action[data-action="history"][data-rule-id="a"]', (b) => b.getAttribute('aria-expanded'))).toBe('true');
        });

        test('Restore sends restoreRuleVersion with the savedAt, refreshes the row and announces it', async () => {
            await openPopup(RULES, { cfg: { history: HISTORY } });
            await hoverRow('a');
            await popup.click('.rule-action[data-action="history"][data-rule-id="a"]');
            await popup.waitForSelector('.history-item');
            await popup.click('.history-item:nth-child(2) button');
            await waitFor(async () => (await calls('restoreRuleVersion')).length === 1, { label: 'restoreRuleVersion' });
            expect((await calls('restoreRuleVersion'))[0]).toEqual({ type: 'restoreRuleVersion', ruleId: 'a', savedAt: HISTORY.a[1].savedAt });
            await waitFor(async () => (await popup.$eval('.rule-card[data-rule-id="a"] .rule-name-btn', (b) => b.textContent)).startsWith('Rule a v1'), { label: 'the restored name' });
            expect(await liveText()).toBe('Restored "Rule a v1" to the version from 2 h ago');
            expect(await popup.$('.rule-panel')).toBeNull();
            expect(await focusedLabel()).toBe('Version history of Rule a v1');
        });

        test('no versions yet: says so, and Close returns focus to History', async () => {
            await openPopup(RULES);
            await hoverRow('b');
            await popup.click('.rule-action[data-action="history"][data-rule-id="b"]');
            await popup.waitForSelector('.rule-panel-note');
            expect(await popup.$eval('.rule-panel-note', (n) => n.textContent)).toMatch(/No earlier versions yet/);
            expect(await liveText()).toBe('No earlier versions of this rule');
            await popup.click('.rule-panel [data-panel-cancel]');
            expect(await popup.$('.rule-panel')).toBeNull();
            expect(await focusedLabel()).toBe('Version history of Rule b');
        });

        test('a background that does not know the message gets "not available", not a crash', async () => {
            await openPopup(RULES, { cfg: { historyUnsupported: true } });
            await hoverRow('b');
            await popup.click('.rule-action[data-action="history"][data-rule-id="b"]');
            await popup.waitForSelector('.rule-panel-note');
            expect(await popup.$eval('.rule-panel-note', (n) => n.textContent)).toBe('Version history is not available.');
        });

        test('History again closes the panel; Escape closes it and keeps focus on the button', async () => {
            await openPopup(RULES, { cfg: { history: HISTORY } });
            await hoverRow('a');
            const btn = '.rule-action[data-action="history"][data-rule-id="a"]';
            await popup.click(btn);
            await popup.waitForSelector('.history-item');
            await popup.keyboard.press('Escape');
            expect(await popup.$('.rule-panel')).toBeNull();
            expect(await focusedLabel()).toBe('Version history of Rule a');
            await popup.click(btn);
            await popup.waitForSelector('.history-item');
            await popup.click(btn);
            expect(await popup.$('.rule-panel')).toBeNull();
        });

        afterMerge('with the real background: History answers for a rule that was edited', async () => {
            await openPopup(RULES);
            // not stubbed: talk to the real background
            const saved = await h.bg({ type: 'saveRule', rule: rule('a', { name: 'Edited' }) });
            expect(saved.success).toBe(true);
            const response = await h.bg({ type: 'getRuleHistory', ruleId: 'a' });
            expect(response.success).toBe(true);
            expect(response.versions[0].rule.name).toBe('Rule a');
        });
    });

    // ========================================================= ACCESSIBILITY ===
    describe('accessibility of the new states', () => {
        test.each(['dark', 'light'])('axe: the group bar with chips, an off group and the filter (%s)', async (theme) => {
            await openPopup(RULES, { settings: { theme }, ...WITH_GROUPS });
            await settle(popup);
            expect(await auditA11y(popup)).toEqual([]);
        });

        test.each(['dark', 'light'])('axe: the New group form with an error, and the delete panel (%s)', async (theme) => {
            await openPopup(RULES, { settings: { theme }, ...WITH_GROUPS });
            await popup.click('#newGroupBtn');
            await popup.keyboard.press('Enter');
            await settle(popup);
            expect(await auditA11y(popup)).toEqual([]);

            await popup.click('#groupChips [data-group-id="g1"] [data-group-action="delete"]');
            await popup.click('#groupDeleteRules');
            await settle(popup);
            expect(await auditA11y(popup)).toEqual([]);
        });

        test.each(['dark', 'light'])('axe: Move to group and History panels open under their rows (%s)', async (theme) => {
            const now = Date.now();
            await openPopup(RULES, {
                settings: { theme },
                cfg: { groups: G, ruleGroups: MAP, history: { b: [{ savedAt: new Date(now - 60000).toISOString(), rule: rule('b', { name: 'Older' }) }] } }
            });
            await hoverRow('d');
            await popup.click('.rule-action[data-action="group"][data-rule-id="d"]');
            await settle(popup);
            expect(await auditA11y(popup)).toEqual([]);

            await hoverRow('b');
            await popup.click('.rule-action[data-action="history"][data-rule-id="b"]');
            await popup.waitForSelector('.history-item');
            await settle(popup);
            expect(await auditA11y(popup)).toEqual([]);
        });

        test('the group form and the delete panel are reachable by keyboard alone, in order', async () => {
            await openPopup(RULES, WITH_GROUPS);
            await popup.focus('#newGroupBtn');
            await popup.keyboard.press('Enter');
            const order = [];
            for (let i = 0; i < 3; i++) {
                order.push(await focusedLabel());
                await popup.keyboard.press('Tab');
            }
            expect(order).toEqual(['groupNameInput', 'groupFormCancel', 'groupFormSave']);
        });

        test('forced colours: chips, labels and panels keep a visible edge, and the off state is in words', async () => {
            await openPopup(RULES, { ...WITH_GROUPS, colorScheme: 'active' });
            expect(await popup.evaluate(() => window.matchMedia('(forced-colors: active)').matches)).toBe(true);
            // CDP emulation flips the media query but does not always re-resolve the
            // palette, so compare against what the system colours actually are here
            // (a probe styled CanvasText, as b2-ui does) rather than against body colour.
            const styles = await popup.evaluate(() => {
                const probe = document.createElement('div');
                probe.style.color = 'CanvasText';
                document.body.appendChild(probe);
                const canvasText = window.getComputedStyle(probe).color;
                probe.remove();
                const edge = (sel) => { const cs = window.getComputedStyle(document.querySelector(sel)); return { width: cs.borderTopWidth, style: cs.borderTopStyle, color: cs.borderTopColor }; };
                return { canvasText, chip: edge('.group-chip'), label: edge('.rule-group-label'), off: edge('.group-off-chip'), state: document.querySelector('.group-chip-state').textContent };
            });
            for (const key of ['chip', 'label', 'off']) {
                expect(styles[key].style).not.toBe('none');
                expect(styles[key].width).not.toBe('0px');
                expect(styles[key].color).not.toBe('rgba(0, 0, 0, 0)');
            }
            expect(styles.state).toBe('Off');
        });

        test('reflow: at 200px wide (400% zoom) the bar and panels do not scroll sideways', async () => {
            await openPopup(RULES, { ...WITH_GROUPS, viewport: { width: 200, height: 300 } });
            await popup.click('#newGroupBtn');
            const overflow = () => popup.evaluate(() => {
                const wide = Array.from(document.querySelectorAll('.group-bar *')).filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1 && el.getClientRects().length);
                return { page: document.documentElement.scrollWidth - window.innerWidth, wide: wide.map((el) => el.className || el.tagName).slice(0, 5) };
            });
            expect(await overflow()).toEqual({ page: expect.any(Number), wide: [] });
            expect((await overflow()).page).toBeLessThanOrEqual(1);
        });
    });

    test('ran without errors', async () => {
        await openPopup([rule('a')], WITH_GROUPS);
        // Until the importer group merges, popup.html's importer <script> tags 404 on every popup load.
        const beforeMerge = (e) => (e.where !== 'page' && /ERR_FILE_NOT_FOUND/.test(e.text))
            || /Unknown message type: (explainMatch|getRuleHistory|restoreRuleVersion|saveGroup|deleteGroup|toggleGroup|setRuleGroup)/.test(e.text);
        expect(h.allErrors.filter((e) => !beforeMerge(e))).toEqual([]);
    });
});
