/**
 * P6-9, in a real browser: scenarios.
 *
 *   - the popup's selector in the Rules tab: "Save current as scenario…",
 *     choosing one and Apply (arrowing through the list applies nothing),
 *     Rename, Delete, Escape, and "Custom" after a switch by hand;
 *   - a page's requests follow the scenario applied (the interceptor and
 *     Chrome's network rules both get the one write);
 *   - the next-scenario command: in chrome.commands with no default key, and
 *     its action naming the scenario in the toolbar tooltip;
 *   - importing an export's scenarios from the popup's Data tab, ids remapped;
 *   - axe at 0 on the popup with the bar, the form and the delete panel open.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch, pageFetch, waitFor, sleep, auditA11y } = require('./harness');

const POPUP_SIZE = { width: 400, height: 600 };

const mock = (id, overrides = {}) => ({
    id,
    name: `Mock ${id}`,
    enabled: true,
    type: 'mock',
    match: { url: `*/api/scn-${id}*`, method: 'GET' },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { from: id }, delay: 0, mode: 'static' },
    ...overrides
});

describe('P6-9: scenarios', () => {
    let h;
    let popup;
    let page;

    beforeAll(async () => {
        h = await launch();
    });
    afterAll(async () => {
        if (h) await h.close();
    });
    afterEach(async () => {
        for (const p of [popup, page]) if (p && !p.isClosed()) await p.close();
        popup = null;
        page = null;
    });

    /** Rules, groups, scenarios and settings back to a fresh install's, then these rules. */
    async function fresh(rules = []) {
        expect((await h.bg({ type: 'resetAll' })).success).toBe(true);
        await h.reset();
        for (const r of rules) await h.saveRule(r);
    }

    async function openPopup() {
        popup = await h.browser.newPage();
        popup.on('pageerror', (e) => h.record({ where: 'popup', text: 'pageerror: ' + e.message }));
        popup.on('console', (m) => { if (m.type() === 'error') h.record({ where: 'popup', text: m.text() }); });
        await popup.setViewport(POPUP_SIZE);
        await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        await popup.waitForSelector('#rulesContainer .rule-card');
        await sleep(300); // past the popup's opening fade, which axe would read mid-way
        return popup;
    }

    const bar = () => popup.evaluate(() => {
        const select = document.getElementById('scenarioSelect');
        const visible = (id) => !document.getElementById(id).hidden;
        return {
            shown: !document.getElementById('scenarioBar').hidden,
            options: Array.from(select.options).map((o) => o.textContent),
            value: select.value,
            selected: select.options[select.selectedIndex] ? select.options[select.selectedIndex].textContent : null,
            applyDisabled: document.getElementById('scenarioApplyBtn').disabled,
            applyLabel: document.getElementById('scenarioApplyBtn').getAttribute('aria-label'),
            rename: visible('scenarioRenameBtn') ? document.getElementById('scenarioRenameBtn').getAttribute('aria-label') : null,
            del: visible('scenarioDeleteBtn') ? document.getElementById('scenarioDeleteBtn').getAttribute('aria-label') : null,
            form: visible('scenarioForm'),
            focus: document.activeElement && document.activeElement.id
        };
    });
    const switchOf = (ruleId) => popup.$eval(`.rule-card[data-rule-id="${ruleId}"] .rule-checkbox`, (s) => s.getAttribute('aria-checked'));
    const enabledInBackground = async () => Object.fromEntries((await h.bg({ type: 'getRules' })).rules.map((r) => [r.id, r.enabled]));
    const lastToast = () => popup.evaluate(() => {
        const toasts = document.querySelectorAll('.toast');
        return toasts.length ? toasts[toasts.length - 1].textContent.trim() : '';
    });

    async function saveAs(name) {
        await popup.click('#scenarioSaveBtn');
        await waitFor(async () => (await bar()).form, { label: 'the save form' });
        expect((await bar()).focus).toBe('scenarioNameInput');
        await popup.type('#scenarioNameInput', name);
        await popup.click('#scenarioFormSave');
        await waitFor(async () => !(await bar()).form, { label: 'the form closed' });
    }

    test('save, choose, Apply, and a switch by hand goes back to "Custom"', async () => {
        await fresh([mock('a'), mock('b'), mock('c')]);
        await openPopup();
        let state = await bar();
        expect(state).toMatchObject({ shown: true, options: ['Custom (switched by hand)'], value: '', applyDisabled: true, rename: null, del: null });
        expect(await popup.$eval('#scenarioSelect', (s) => document.querySelector(`label[for="${s.id}"]`).textContent.trim())).toBe('Scenario');

        await saveAs('All on');
        state = await bar();
        expect(state).toMatchObject({ options: ['All on (active)'], selected: 'All on (active)', applyDisabled: true, rename: 'Rename scenario All on', del: 'Delete scenario All on', focus: 'scenarioSaveBtn' });
        expect(await lastToast()).toMatch(/Saved scenario "All on" with the switches of 3 rules/);
        expect(await popup.$eval('#scenarioSaveBtn', (b) => b.getAttribute('aria-expanded'))).toBe('false');

        // A switch by hand: no scenario is in force any more.
        await popup.click('.rule-card[data-rule-id="b"] .rule-checkbox');
        await waitFor(async () => (await bar()).options[0] === 'Custom (switched by hand)', { label: '"Custom" back' });
        state = await bar();
        expect(state).toMatchObject({ options: ['Custom (switched by hand)', 'All on'], value: '', applyDisabled: true });
        expect((await h.bg({ type: 'getRules' })).activeScenario).toBeNull();

        await saveAs('Without b');
        expect((await bar()).options).toEqual(['All on', 'Without b (active)']);

        // Choosing does not apply; Apply does, in one go, and focus stays on the selector.
        await popup.select('#scenarioSelect', (await h.bg({ type: 'getRules' })).scenarios[0].id);
        state = await bar();
        expect(state).toMatchObject({ applyDisabled: false, applyLabel: 'Apply scenario All on' });
        expect(await enabledInBackground()).toEqual({ a: true, b: false, c: true });
        await popup.click('#scenarioApplyBtn');
        await waitFor(async () => (await bar()).selected === 'All on (active)', { label: 'All on applied' });
        expect(await enabledInBackground()).toEqual({ a: true, b: true, c: true });
        expect(await switchOf('b')).toBe('true');
        expect((await bar()).focus).toBe('scenarioSelect');
        expect(await lastToast()).toBe('Scenario "All on" applied — switched 1 rule');
        expect(h.errors).toEqual([]);
    });

    test('by keyboard: arrowing through the list applies nothing; Tab to Apply and Enter does', async () => {
        await fresh([mock('a'), mock('b')]);
        const first = await h.bg({ type: 'saveScenario', name: 'Both' });
        await h.bg({ type: 'toggleRule', ruleId: 'a', enabled: false });
        await h.bg({ type: 'saveScenario', name: 'Only b' });
        await openPopup();
        expect((await bar()).options).toEqual(['Both', 'Only b (active)']);

        await popup.focus('#scenarioSelect');
        await popup.keyboard.press('ArrowUp');
        await sleep(200);
        expect((await bar()).value).toBe(first.scenario.id);
        expect(await enabledInBackground()).toEqual({ a: false, b: true }); // nothing applied yet
        await popup.keyboard.press('Tab');
        expect((await bar()).focus).toBe('scenarioApplyBtn');
        await popup.keyboard.press('Enter');
        await waitFor(async () => (await bar()).selected === 'Both (active)', { label: 'Both applied' });
        expect(await enabledInBackground()).toEqual({ a: true, b: true });
    });

    test('a page\'s requests follow the scenario applied', async () => {
        await fresh([mock('one'), mock('two')]);
        const both = (await h.bg({ type: 'saveScenario', name: 'Both mocked' })).scenario;
        await h.bg({ type: 'toggleRule', ruleId: 'one', enabled: false });
        const onlyTwo = (await h.bg({ type: 'saveScenario', name: 'Only two' })).scenario;

        page = await h.openPage();
        await h.waitForRulesInPage(page, ['two']);
        await h.waitForRulesInPage(page, ['one'], { absent: true });
        expect((await pageFetch(page, '/api/scn-one')).body).toMatchObject({ real: true });
        expect((await pageFetch(page, '/api/scn-two')).body).toEqual({ from: 'two' });

        const applied = await h.bg({ type: 'applyScenario', id: both.id });
        expect(applied).toMatchObject({ success: true, changedRules: 1, activeScenario: both.id });
        await h.waitForRulesInPage(page, ['one', 'two']);
        expect((await pageFetch(page, '/api/scn-one')).body).toEqual({ from: 'one' });

        await h.bg({ type: 'applyScenario', id: onlyTwo.id });
        await h.waitForRulesInPage(page, ['one'], { absent: true });
        expect((await pageFetch(page, '/api/scn-one')).body).toMatchObject({ real: true });
        expect((await pageFetch(page, '/api/scn-two')).body).toEqual({ from: 'two' });
    });

    test('Rename and Delete act on the scenario chosen; a clashing name is refused in the form; Escape closes it', async () => {
        await fresh([mock('a')]);
        await h.bg({ type: 'saveScenario', name: 'Staging' });
        await h.bg({ type: 'saveScenario', name: 'Prod' });
        await openPopup();
        expect((await bar()).selected).toBe('Prod (active)');

        await popup.click('#scenarioRenameBtn');
        await waitFor(async () => (await bar()).form, { label: 'the rename form' });
        expect(await popup.$eval('#scenarioFormTitle', (e) => e.textContent)).toBe('Rename scenario "Prod"');
        expect(await popup.$eval('#scenarioNameInput', (e) => e.value)).toBe('Prod');
        expect(await popup.$eval('#scenarioRenameBtn', (b) => b.getAttribute('aria-expanded'))).toBe('true');
        await popup.evaluate(() => { document.getElementById('scenarioNameInput').value = ''; });
        await popup.type('#scenarioNameInput', 'staging');
        await popup.click('#scenarioFormSave');
        await waitFor(() => popup.$eval('#scenarioNameError', (e) => !e.hidden), { label: 'the clash error' });
        expect(await popup.$eval('#scenarioNameError', (e) => e.textContent)).toBe('A scenario named "Staging" already exists.');
        expect(await popup.$eval('#scenarioNameInput', (e) => e.getAttribute('aria-invalid'))).toBe('true');
        expect(await auditA11y(popup)).toEqual([]);

        await popup.evaluate(() => { document.getElementById('scenarioNameInput').value = ''; });
        await popup.type('#scenarioNameInput', 'Production');
        await popup.click('#scenarioFormSave');
        await waitFor(async () => (await bar()).selected === 'Production (active)', { label: 'the new name' });
        expect((await bar()).focus).toBe('scenarioRenameBtn');

        // Escape closes the form and gives focus back to what opened it
        // (after dismissing the rename's toast: PER-81 takes toasts first).
        await popup.click('#scenarioSaveBtn');
        await waitFor(async () => (await bar()).form, { label: 'the save form' });
        for (let i = 0; i < 3 && (await bar()).form; i++) await popup.keyboard.press('Escape');
        await waitFor(async () => !(await bar()).form, { label: 'the form closed' });
        expect((await bar()).focus).toBe('scenarioSaveBtn');

        // Delete the other one: choose it first.
        const staging = (await h.bg({ type: 'getRules' })).scenarios.find((s) => s.name === 'Staging');
        await popup.select('#scenarioSelect', staging.id);
        await popup.click('#scenarioDeleteBtn');
        await waitFor(() => popup.$eval('#scenarioDeletePanel', (p) => !p.hidden), { label: 'the delete panel' });
        expect(await popup.$eval('#scenarioDeleteTitle', (e) => e.textContent)).toBe('Delete scenario "Staging"? No rule or group is switched or deleted.');
        expect(await popup.evaluate(() => document.activeElement.id)).toBe('scenarioDeleteCancel');
        await sleep(400); // past the dismissed toast's slide-out, which axe would read mid-way
        expect(await auditA11y(popup)).toEqual([]);
        await popup.click('#scenarioDeleteConfirm');
        await waitFor(async () => (await bar()).options.length === 1, { label: 'Staging gone' });
        expect((await bar()).options).toEqual(['Production (active)']);
        expect((await bar()).focus).toBe('scenarioSelect');
        expect((await h.bg({ type: 'getRules' })).scenarios.map((s) => s.name)).toEqual(['Production']);
    });

    test('the next-scenario command has no default key, and its action names the scenario in the tooltip', async () => {
        await fresh([mock('a'), mock('b')]);
        const commands = await h.extensionEval(() => chrome.commands.getAll());
        const next = commands.find((c) => c.name === 'next-scenario');
        expect(next).toMatchObject({ description: 'Switch to the next scenario', shortcut: '' });

        const one = (await h.bg({ type: 'saveScenario', name: 'One' })).scenario;
        await h.bg({ type: 'toggleRule', ruleId: 'a', enabled: false });
        const two = (await h.bg({ type: 'saveScenario', name: 'Two' })).scenario;
        const title = () => h.control.evaluate(() => chrome.action.getTitle({}));
        await waitFor(async () => /scenario "Two"/.test(await title()), { label: 'the tooltip names Two' });

        // cycleScenario is the command's action (a key cannot be pressed for a command with none assigned).
        expect(await h.bg({ type: 'cycleScenario' })).toMatchObject({ success: true, activeScenario: one.id });
        await waitFor(async () => (await title()) === 'SpliceTap: scenario "One"; 2 rules on', { label: 'the tooltip names One' });
        expect(await h.bg({ type: 'cycleScenario' })).toMatchObject({ success: true, activeScenario: two.id });
        await waitFor(async () => (await title()) === 'SpliceTap: scenario "Two"; 1 rule on', { label: 'the tooltip names Two again' });
    });

    test('importing an export from the Data tab offers its scenarios, and their ids follow the rules', async () => {
        await fresh([mock('mine')]);
        const exported = {
            version: 2,
            exportedAt: '2026-12-01T00:00:00Z',
            rules: [mock('x1', { id: 'file-x1' }), mock('x2', { id: 'file-x2', groupId: 'g_file' })],
            groups: [{ id: 'g_file', name: 'From file', enabled: true }],
            scenarios: [
                { id: 'f1', name: 'x1 only', ruleStates: { 'file-x1': true, 'file-x2': false }, groupStates: { g_file: true } },
                { id: 'f2', name: 'Group off', ruleStates: { 'file-x1': false }, groupStates: { g_file: false } }
            ]
        };
        await openPopup();
        await popup.click('#tabData');
        await popup.click('#importToggleBtn');
        await popup.$eval('#importJson', (ta, json) => {
            ta.value = json;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }, JSON.stringify(exported));
        await waitFor(() => popup.$eval('#importScenariosRow', (r) => !r.hidden), { label: 'the scenario offer' });
        expect(await popup.$eval('#importScenariosLabel', (e) => e.textContent)).toBe('Also import its 2 scenarios');
        expect(await popup.$eval('#importScenarios', (e) => e.checked)).toBe(true);
        expect(await auditA11y(popup)).toEqual([]);
        await popup.click('#importConfirmBtn');
        await waitFor(async () => (await h.bg({ type: 'getRules' })).scenarios.length === 2, { label: 'the scenarios imported' });
        expect(await lastToast()).toBe('Imported 2 rules, added 1 group, added 2 scenarios');

        const state = await h.bg({ type: 'getRules' });
        const byName = Object.fromEntries(state.rules.map((r) => [r.name, r]));
        const group = state.groups.find((g) => g.name === 'From file');
        const [x1Only, groupOff] = state.scenarios;
        expect(x1Only.ruleStates).toEqual({ [byName['Mock x1'].id]: true, [byName['Mock x2'].id]: false });
        expect(x1Only.groupStates).toEqual({ [group.id]: true });
        expect(groupOff.groupStates).toEqual({ [group.id]: false });
        // Importing applies nothing; applying one switches the imported rules, and not the user's own.
        expect(state.activeScenario).toBeNull();
        await h.bg({ type: 'applyScenario', id: groupOff.id });
        const after = await h.bg({ type: 'getRules' });
        expect(Object.fromEntries(after.rules.map((r) => [r.name, r.enabled]))).toEqual({ 'Mock mine': true, 'Mock x1': false, 'Mock x2': true });
        expect(after.groups.find((g) => g.id === group.id).enabled).toBe(false);
        expect(h.errors).toEqual([]);
    });

    test('the options page\'s file import offers an export\'s scenarios too (axe at 0 with the offer showing)', async () => {
        await fresh([]);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-px-scenarios-'));
        try {
            const file = path.join(dir, 'with-scenarios.json');
            fs.writeFileSync(file, JSON.stringify({
                exportedAt: '2026-12-01T00:00:00Z',
                rules: [mock('f1', { id: 'file-f1' })],
                scenarios: [{ id: 's', name: 'From file', ruleStates: { 'file-f1': false }, groupStates: {} }]
            }));
            page = await h.browser.newPage();
            await page.goto(h.extUrl('options/options.html#import'), { waitUntil: 'load' });
            await page.bringToFront();
            const input = await page.waitForSelector('#importFile');
            await input.uploadFile(file);
            await waitFor(() => page.$eval('#importScenariosRow', (r) => !r.hidden), { label: 'the scenario offer' });
            expect(await page.$eval('#importFileInfo', (e) => e.textContent)).toMatch(/A SpliceTap export with 1 rule, and 1 scenario\.$/);
            expect(await page.$eval('#importScenariosLabel', (e) => e.textContent)).toBe('Also import its 1 scenario');
            expect(await auditA11y(page)).toEqual([]);
            await page.click('#importConfirmBtn');
            await waitFor(async () => (await h.bg({ type: 'getRules' })).scenarios.length === 1, { label: 'the scenario imported' });
            const state = await h.bg({ type: 'getRules' });
            expect(state.scenarios[0]).toMatchObject({ name: 'From file', ruleStates: { [state.rules[0].id]: false } });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('axe: the popup with the scenario bar, and with the save form open, has no violations', async () => {
        await fresh([mock('a'), mock('b')]);
        await h.bg({ type: 'saveScenario', name: 'Saved' });
        await h.bg({ type: 'toggleRule', ruleId: 'a', enabled: false });
        await openPopup();
        expect((await bar()).options).toEqual(['Custom (switched by hand)', 'Saved']);
        expect(await auditA11y(popup)).toEqual([]);
        await popup.click('#scenarioSaveBtn');
        await waitFor(async () => (await bar()).form, { label: 'the save form' });
        expect(await auditA11y(popup)).toEqual([]);
        // Light theme too: the bar's colours come from the theme's variables.
        await popup.evaluate(() => { document.body.classList.add('theme-light'); });
        expect(await auditA11y(popup)).toEqual([]);
    });
});
