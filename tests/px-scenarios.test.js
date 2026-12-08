/**
 * P6-9: scenarios — a named set of which rules and groups are switched on,
 * applied in one step.
 *
 *   - src/scenarios.js: the shape (names of 1 to 60 characters, at most 50
 *     scenarios), capture, apply, the hand-switch check, cycling, import remap;
 *   - the background: saveScenario (save the current switches / rename),
 *     deleteScenario, applyScenario (rules, groups and the active id in ONE
 *     storage set, so one network sync), cycleScenario and the next-scenario
 *     command (the badge tooltip names it), importScenarios (ids remapped),
 *     a switch by hand clearing the active scenario, getRules carrying both;
 *   - Export's additive `scenarios` key and the import summary.
 *
 * The popup's selector and the import offer are covered end to end by
 * tests/e2e/px-scenarios.e2e.test.js; the import flow's id mapping is below.
 */

const path = require('path');
const fs = require('fs');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');
const S = require('../src/scenarios.js');
const H = require('../popup/popup-helpers');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };
const CONTENT_SCRIPT = { id: 'test-extension-id', url: 'https://site.test/app', origin: 'https://site.test', frameId: 0, tab: { id: 7 } };
const quietConsole = Object.assign({}, console, { log() {}, error() {}, warn() {} });

let restoreChrome = null;
let activeBackground = null;

async function setup(options = {}) {
    const mock = createChromeMock(options);
    restoreChrome = installChrome(mock.chrome);
    const bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quietConsole }).default;
    activeBackground = bg;
    await bg.ready;
    const send = (message, sender = EXTENSION_PAGE) => mock.dispatchMessage(message, sender);
    // Every set call's keys, to check what was written together.
    const sets = [];
    const realSet = mock.chrome.storage.local.set;
    mock.chrome.storage.local.set = async (items) => {
        sets.push(Object.keys(items).sort());
        return realSet(items);
    };
    return { mock, bg, send, sets };
}

afterEach(() => {
    if (activeBackground) {
        clearTimeout(activeBackground._trailingFlushTimer);
        activeBackground._trailingFlushTimer = null;
        clearTimeout(activeBackground._tabBadgeTimer);
        activeBackground._tabBadgeTimer = null;
    }
    activeBackground = null;
    if (restoreChrome) restoreChrome();
    restoreChrome = null;
});

const rule = (id, overrides = {}) => ({
    id,
    name: `Rule ${id}`,
    type: 'mock',
    enabled: true,
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, headers: {}, body: { id }, delay: 0, mode: 'static' },
    created: '2026-01-01T00:00:00.000Z',
    ...overrides
});
const headerRule = (id, overrides = {}) => ({
    id,
    name: `Header ${id}`,
    type: 'headers',
    enabled: true,
    match: { url: `*/h/${id}*`, method: '*' },
    headersMod: { request: [{ op: 'set', name: 'X-Test', value: id }], response: [] },
    created: '2026-01-01T00:00:00.000Z',
    ...overrides
});
const group = (id, enabled = true, name = `Group ${id}`) => ({ id, name, enabled });

// ---------------------------------------------------------------------------
describe('src/scenarios.js', () => {
    const good = { id: 'scenario_1', name: 'Staging', ruleStates: { a: true, b: false }, groupStates: { g: true }, created: '2026-01-01T00:00:00Z' };

    test('validateScenario accepts the stored shape and names every problem', () => {
        expect(S.validateScenario(good)).toEqual([]);
        expect(S.validateScenario(null)).toEqual(['Scenario data is required']);
        expect(S.validateScenario({ ...good, name: '' })).toContain('Scenario name is required');
        expect(S.validateScenario({ ...good, name: 'x'.repeat(61) })).toContain('Scenario name must be 60 characters or less');
        expect(S.validateScenario({ ...good, name: 'x'.repeat(60) })).toEqual([]);
        expect(S.validateScenario({ ...good, name: ' Padded ' })).toContain('Scenario name has spaces at either end');
        expect(S.validateScenario({ ...good, name: 'Bad\nname' })).toContain('Scenario name cannot contain control characters');
        expect(S.validateScenario({ ...good, id: '' })).toEqual([expect.stringMatching(/^Scenario id must be text/)]);
        expect(S.validateScenario({ ...good, ruleStates: [] })).toEqual([expect.stringMatching(/rule states must be an object/)]);
        expect(S.validateScenario({ ...good, ruleStates: { a: 'yes' } })).toEqual(['Scenario rule states must be true or false']);
        expect(S.validateScenario({ ...good, groupStates: { ['g'.repeat(201)]: true } })).toEqual([expect.stringMatching(/group ids must be text/)]);
        const many = Object.fromEntries(Array.from({ length: S.LIMITS.STATES_MAX + 1 }, (_, i) => [`r${i}`, true]));
        expect(S.validateScenario({ ...good, ruleStates: many })).toEqual([`A scenario can name at most ${S.LIMITS.STATES_MAX} rules`]);
        expect(S.validateScenario({ ...good, created: 5 })).toEqual(['Scenario "created" must be a date string']);
    });

    test('checkName trims, and refuses empty, over-long and control-character names', () => {
        expect(S.checkName('  Offline  ')).toEqual({ name: 'Offline' });
        expect(S.checkName('   ').error).toBe('Scenario name is required');
        expect(S.checkName(42).error).toBe('Scenario name is required');
        expect(S.checkName('y'.repeat(61)).error).toMatch(/60 characters or less/);
        expect(S.checkName('a\u0007b').error).toMatch(/control characters/);
    });

    test('normalizeScenarios drops malformed and repeated entries, keeps the stored fields only, and caps at 50', () => {
        const list = [good, { ...good }, { ...good, id: 'x', name: '' }, 'junk', { ...good, id: 'y', extra: 'dropped' }];
        const out = S.normalizeScenarios(list);
        expect(out.map((s) => s.id)).toEqual(['scenario_1', 'y']);
        expect(out[1]).not.toHaveProperty('extra');
        expect(S.normalizeScenarios('nope')).toEqual([]);
        const sixty = Array.from({ length: 60 }, (_, i) => ({ ...good, id: `s${i}`, name: `S${i}` }));
        expect(S.normalizeScenarios(sixty)).toHaveLength(S.LIMITS.SCENARIOS_MAX);
        expect(S.LIMITS.SCENARIOS_MAX).toBe(50);
        expect(S.normalizeActive('y', out)).toBe('y');
        expect(S.normalizeActive('gone', out)).toBeNull();
        expect(S.normalizeActive(null, out)).toBeNull();
    });

    test('capture records each rule and group as on or off, skipping ids no scenario can hold', () => {
        const captured = S.capture(
            [rule('a'), rule('b', { enabled: false }), rule('c', { enabled: undefined }), { id: 'x'.repeat(201), enabled: true }, null],
            [group('g1'), group('g2', false)]
        );
        expect(captured).toEqual({ ruleStates: { a: true, b: false, c: false }, groupStates: { g1: true, g2: false } });
    });

    test('applyStates switches only what the scenario names: newer rules keep their state, deleted ids are ignored', () => {
        const scenario = { ruleStates: { a: false, b: true, gone: true }, groupStates: { g1: false, goneGroup: true } };
        const a = rule('a');
        const b = rule('b', { enabled: false });
        const newer = rule('newer', { enabled: false });
        const g2 = group('g2', false);
        const out = S.applyStates(scenario, [a, b, newer], [group('g1'), g2], () => ({ lastModified: 'now' }));
        expect(out.rules.map((r) => [r.id, r.enabled])).toEqual([['a', false], ['b', true], ['newer', false]]);
        expect(out.rules[0].lastModified).toBe('now');
        expect(out.rules[2]).toBe(newer); // untouched, same object
        expect(out.groups.map((g) => [g.id, g.enabled])).toEqual([['g1', false], ['g2', false]]);
        expect(out.groups[1]).toBe(g2);
        expect(out.changedRules).toBe(2);
        expect(out.changedGroups).toBe(1);
        // Already as it says: nothing changes.
        const again = S.applyStates(scenario, out.rules, out.groups);
        expect(again.changedRules + again.changedGroups).toBe(0);
    });

    test('statesChanged sees a rule or group switched, not one added or deleted', () => {
        const before = [rule('a'), rule('b', { enabled: false })];
        expect(S.statesChanged(before, [rule('a', { enabled: false }), before[1]], [], [])).toBe(true);
        expect(S.statesChanged(before, [...before, rule('c', { enabled: false })], [], [])).toBe(false);
        expect(S.statesChanged(before, [before[0]], [], [])).toBe(false);
        expect(S.statesChanged(before, before, [group('g')], [group('g', false)])).toBe(true);
        expect(S.statesChanged(before, before.slice().reverse(), [group('g')], [group('g')])).toBe(false);
    });

    test('nextScenarioId cycles in list order and wraps; from "Custom" it starts at the first', () => {
        const list = [{ id: 's1' }, { id: 's2' }, { id: 's3' }];
        expect(S.nextScenarioId(list, null)).toBe('s1');
        expect(S.nextScenarioId(list, 's1')).toBe('s2');
        expect(S.nextScenarioId(list, 's3')).toBe('s1');
        expect(S.nextScenarioId(list, 'deleted')).toBe('s1');
        expect(S.nextScenarioId([], null)).toBeNull();
    });

    test('uniqueName adds " (2)", " (3)"... ignoring case, and stays within 60 characters', () => {
        expect(S.uniqueName('Staging', ['Offline'])).toBe('Staging');
        expect(S.uniqueName('Staging', ['staging'])).toBe('Staging (2)');
        expect(S.uniqueName('Staging', ['Staging', 'Staging (2)'])).toBe('Staging (3)');
        const long = 'L'.repeat(60);
        const named = S.uniqueName(long, [long]);
        expect(named.length).toBeLessThanOrEqual(60);
        expect(named.endsWith(' (2)')).toBe(true);
    });

    test('remapStates carries ids over the maps and drops what did not arrive or does not exist', () => {
        const out = S.remapStates(
            { ruleStates: { old1: true, old2: false, skipped: true }, groupStates: { gOld: false, gGone: true } },
            { old1: 'new1', old2: 'new2', skipped: 'never-stored' },
            { gOld: 'gNew', gGone: 'gMissing' },
            { rules: new Set(['new1', 'new2']), groups: new Set(['gNew']) }
        );
        expect(out).toEqual({ ruleStates: { new1: true, new2: false }, groupStates: { gNew: false } });
    });
});

// ---------------------------------------------------------------------------
describe('the background', () => {
    async function withRules(rules, groups = [], extra = {}) {
        return setup({ initial: { spliceTapRules: rules, spliceTapGroups: groups, ...extra } });
    }

    test('saveScenario stores the current switches, makes it the active one, and getRules carries both', async () => {
        const { send, mock, bg } = await withRules([rule('a'), rule('b', { enabled: false }), rule('c', { groupId: 'g' })], [group('g', false)]);
        const saved = await send({ type: 'saveScenario', name: '  Staging  ' });
        expect(saved.success).toBe(true);
        expect(saved.scenario).toMatchObject({ name: 'Staging', ruleStates: { a: true, b: false, c: true }, groupStates: { g: false } });
        expect(saved.activeScenario).toBe(saved.scenario.id);
        expect(mock.raw.spliceTapScenarios).toEqual([expect.objectContaining({ id: saved.scenario.id, name: 'Staging', created: expect.any(String) })]);
        expect(mock.raw.spliceTapActiveScenario).toBe(saved.scenario.id);
        const state = await send({ type: 'getRules' });
        expect(state.scenarios.map((s) => s.name)).toEqual(['Staging']);
        expect(state.activeScenario).toBe(saved.scenario.id);
        // The interceptor's view has neither.
        const relay = await send({ type: 'getRules', scope: 'interceptor' });
        expect(relay.scenarios).toBeUndefined();
        expect(relay.activeScenario).toBeUndefined();
        expect(bg.scenarios).toHaveLength(1);
    });

    test('names must be 1 to 60 characters and unique; at most 50 scenarios', async () => {
        const { send } = await withRules([rule('a')]);
        expect(await send({ type: 'saveScenario', name: '' })).toMatchObject({ success: false, error: 'Scenario name is required' });
        expect(await send({ type: 'saveScenario', name: 'n'.repeat(61) })).toMatchObject({ success: false, error: 'Scenario name must be 60 characters or less' });
        expect((await send({ type: 'saveScenario', name: 'n'.repeat(60) })).success).toBe(true);
        expect((await send({ type: 'saveScenario', name: 'Offline' })).success).toBe(true);
        expect(await send({ type: 'saveScenario', name: 'OFFLINE' })).toMatchObject({ success: false, error: 'A scenario named "Offline" already exists' });
        for (let i = 3; i <= 50; i++) expect((await send({ type: 'saveScenario', name: `S${i}` })).success).toBe(true);
        const full = await send({ type: 'saveScenario', name: 'One too many' });
        expect(full).toMatchObject({ success: false, error: 'At most 50 scenarios can be saved; delete one first' });
        expect(full.scenarios).toHaveLength(50);
    });

    test('a stored list with malformed entries loads without them, and an active id naming nothing is dropped', async () => {
        const ok = { id: 'scenario_ok', name: 'Fine', ruleStates: { a: false }, groupStates: {}, created: '2026-01-01T00:00:00Z' };
        const { send } = await withRules([rule('a')], [], {
            spliceTapScenarios: [ok, { id: 'bad', name: '', ruleStates: {}, groupStates: {} }, 'junk', { ...ok }],
            spliceTapActiveScenario: 'bad'
        });
        const state = await send({ type: 'getRules' });
        expect(state.scenarios.map((s) => s.id)).toEqual(['scenario_ok']);
        expect(state.activeScenario).toBeNull();
    });

    test('rename keeps the switches; a clashing name or an unknown id is refused', async () => {
        const { send } = await withRules([rule('a')]);
        const one = (await send({ type: 'saveScenario', name: 'One' })).scenario;
        await send({ type: 'saveScenario', name: 'Two' });
        const renamed = await send({ type: 'saveScenario', id: one.id, name: 'First' });
        expect(renamed.success).toBe(true);
        expect(renamed.scenario).toMatchObject({ id: one.id, name: 'First', ruleStates: one.ruleStates });
        expect(renamed.scenarios.map((s) => s.name)).toEqual(['First', 'Two']);
        // Renaming to its own name in other letters is fine; to another's is not.
        expect((await send({ type: 'saveScenario', id: one.id, name: 'FIRST' })).success).toBe(true);
        expect(await send({ type: 'saveScenario', id: one.id, name: 'two' })).toMatchObject({ success: false, error: 'A scenario named "Two" already exists' });
        expect(await send({ type: 'saveScenario', id: 'nope', name: 'X' })).toMatchObject({ success: false, error: 'Scenario not found' });
        expect(await send({ type: 'saveScenario', id: 5, name: 'X' })).toMatchObject({ success: false });
    });

    test('deleting the active scenario leaves "Custom"; deleting an unknown one is refused', async () => {
        const { send, mock } = await withRules([rule('a')]);
        const one = (await send({ type: 'saveScenario', name: 'One' })).scenario;
        const two = (await send({ type: 'saveScenario', name: 'Two' })).scenario;
        expect((await send({ type: 'getRules' })).activeScenario).toBe(two.id);
        const gone = await send({ type: 'deleteScenario', id: two.id });
        expect(gone).toMatchObject({ success: true, activeScenario: null });
        expect(gone.scenarios.map((s) => s.id)).toEqual([one.id]);
        expect(mock.raw.spliceTapActiveScenario).toBeNull();
        expect(await send({ type: 'deleteScenario', id: two.id })).toMatchObject({ success: false, error: 'Scenario not found' });
        expect(await send({ type: 'deleteScenario' })).toMatchObject({ success: false, error: 'Scenario id is required' });
    });

    test('applyScenario writes rules, groups and the active id in one set, and syncs the network once', async () => {
        const { send, mock, sets } = await withRules(
            [headerRule('h1', { dnrRuleId: 1 }), headerRule('h2', { enabled: false, dnrRuleId: 2 }), rule('m', { groupId: 'g' })],
            [group('g', true)]
        );
        const offline = (await send({ type: 'saveScenario', name: 'Everything off' })).scenario;
        // Change the switches by hand, then save that as a second scenario.
        await send({ type: 'toggleRule', ruleId: 'h1', enabled: false });
        await send({ type: 'toggleGroup', groupId: 'g', enabled: false });
        const quiet = (await send({ type: 'saveScenario', name: 'Quiet' })).scenario;
        expect(quiet.ruleStates).toEqual({ h1: false, h2: false, m: true });

        sets.length = 0;
        const dnrBefore = mock.calls.updateDynamicRules;
        const applied = await send({ type: 'applyScenario', id: offline.id });
        expect(applied).toMatchObject({ success: true, scenario: { id: offline.id, name: 'Everything off' }, changedRules: 1, changedGroups: 1, activeScenario: offline.id });
        expect(applied.rules.map((r) => [r.id, r.enabled])).toEqual([['h1', true], ['h2', false], ['m', true]]);
        expect(applied.groups).toEqual([group('g', true)]);
        // One set holds all three keys: no reader can see half a scenario.
        const together = sets.filter((keys) => keys.includes('spliceTapRules'));
        expect(together).toEqual([expect.arrayContaining(['spliceTapRules', 'spliceTapGroups', 'spliceTapActiveScenario'])]);
        expect(mock.calls.updateDynamicRules - dnrBefore).toBe(1);
        expect(mock.getDynamicRules()).toHaveLength(1);
        expect(mock.raw.spliceTapActiveScenario).toBe(offline.id);
        // A switch is not an edit: no history was recorded for it.
        expect(mock.raw.spliceTapRuleHistory || {}).toEqual({});
    });

    test('rules and groups made after a scenario keep their state; ids it names that are deleted are ignored', async () => {
        const { send } = await withRules([rule('a'), rule('b')], [group('g')]);
        const saved = (await send({ type: 'saveScenario', name: 'Base' })).scenario;
        await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
        await send({ type: 'deleteRule', ruleId: 'b' });
        await send({ type: 'saveRule', rule: rule('later', { enabled: false }) });
        await send({ type: 'saveGroup', group: { name: 'Later group', enabled: false } });
        const applied = await send({ type: 'applyScenario', id: saved.id });
        expect(applied.success).toBe(true);
        expect(applied.changedRules).toBe(1);
        expect(applied.rules.map((r) => [r.id, r.enabled])).toEqual([['a', true], ['later', false]]);
        expect(applied.groups.find((g) => g.name === 'Later group').enabled).toBe(false);
    });

    test('applyScenario refuses an unknown or missing id', async () => {
        const { send } = await withRules([rule('a')]);
        expect(await send({ type: 'applyScenario', id: 'nope' })).toMatchObject({ success: false, error: 'Scenario not found' });
        expect(await send({ type: 'applyScenario' })).toMatchObject({ success: false, error: 'Scenario id is required' });
    });

    describe('a switch by hand clears the active scenario ("Custom")', () => {
        async function active() {
            const ctx = await withRules([rule('a'), rule('b', { enabled: false }), rule('c', { groupId: 'g' })], [group('g')]);
            const saved = (await ctx.send({ type: 'saveScenario', name: 'Saved' })).scenario;
            return { ...ctx, saved };
        }

        test('toggleRule', async () => {
            const { send, mock } = await active();
            const answer = await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
            expect(answer).toMatchObject({ success: true, activeScenario: null });
            expect(mock.raw.spliceTapActiveScenario).toBeNull();
            expect((await send({ type: 'getRules' })).activeScenario).toBeNull();
        });

        test('toggleGroup', async () => {
            const { send } = await active();
            expect(await send({ type: 'toggleGroup', groupId: 'g', enabled: false })).toMatchObject({ success: true, activeScenario: null });
        });

        test('toggle-all through setRules', async () => {
            const { send } = await active();
            const rules = (await send({ type: 'getRules' })).rules.map((r) => ({ ...r, enabled: false }));
            expect(await send({ type: 'setRules', rules })).toMatchObject({ success: true, activeScenario: null });
        });

        test('an editor save that switches the rule', async () => {
            const { send } = await active();
            const [stored] = (await send({ type: 'getRules' })).rules;
            await send({ type: 'saveRule', rule: { ...stored, enabled: false } });
            expect((await send({ type: 'getRules' })).activeScenario).toBeNull();
        });

        test('but not a reorder, a new rule, an edit that keeps the switch, or a delete', async () => {
            const { send, saved } = await active();
            const rules = (await send({ type: 'getRules' })).rules;
            expect(await send({ type: 'setRules', rules: rules.slice().reverse() })).toMatchObject({ success: true, activeScenario: saved.id });
            await send({ type: 'saveRule', rule: rule('new') });
            await send({ type: 'saveRule', rule: { ...rules[0], name: 'Renamed' } });
            await send({ type: 'deleteRule', ruleId: 'b' });
            expect((await send({ type: 'getRules' })).activeScenario).toBe(saved.id);
        });
    });

    test('the badge tooltip names the active scenario, on every tab', async () => {
        const { send, mock, bg } = await withRules([rule('a')]);
        await send({ type: 'saveScenario', name: 'Staging' });
        await bg.updateBadge();
        expect(mock.badge.title).toBe('SpliceTap: scenario "Staging"; 1 rule on');
        await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
        await bg.updateBadge();
        expect(mock.badge.title).toBe('SpliceTap: 0 rules on');
    });

    test('the next-scenario command applies the scenario after the active one, wrapping, and the tooltip names it', async () => {
        const { send, mock, bg } = await withRules([rule('a'), rule('b')]);
        const one = (await send({ type: 'saveScenario', name: 'One' })).scenario;
        await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
        const two = (await send({ type: 'saveScenario', name: 'Two' })).scenario;
        await send({ type: 'toggleRule', ruleId: 'b', enabled: false }); // "Custom"

        const press = async () => {
            await Promise.all(mock.events.onCommand._emit('next-scenario'));
            await bg.updateBadge();
        };
        await press();
        expect((await send({ type: 'getRules' })).activeScenario).toBe(one.id);
        expect(mock.badge.title).toBe('SpliceTap: scenario "One"; 2 rules on');
        await press();
        expect((await send({ type: 'getRules' })).activeScenario).toBe(two.id);
        expect(mock.badge.title).toBe('SpliceTap: scenario "Two"; 1 rule on');
        await press();
        expect((await send({ type: 'getRules' })).activeScenario).toBe(one.id);

        // cycleScenario is the same action, for extension pages.
        const cycled = await send({ type: 'cycleScenario' });
        expect(cycled).toMatchObject({ success: true, activeScenario: two.id });
    });

    test('with no scenarios the command does nothing and cycleScenario says why', async () => {
        const { send, mock } = await withRules([rule('a')]);
        await Promise.all(mock.events.onCommand._emit('next-scenario'));
        expect(mock.raw.spliceTapActiveScenario).toBeUndefined();
        expect(await send({ type: 'cycleScenario' })).toMatchObject({ success: false, error: 'There are no scenarios to switch to' });
    });

    test('importScenarios carries ids over, drops what did not arrive, renames clashes and reports skips', async () => {
        const { send } = await withRules([rule('new1'), rule('new2', { enabled: false })], [group('gNew')]);
        await send({ type: 'saveScenario', name: 'Staging' });
        const answer = await send({
            type: 'importScenarios',
            scenarios: [
                { id: 'x1', name: 'Staging', ruleStates: { old1: false, old2: true, oldGone: true }, groupStates: { gOld: false } },
                { id: 'x2', name: 'Nothing left', ruleStates: { oldGone: true }, groupStates: {} },
                { id: 'x3', name: '', ruleStates: {}, groupStates: {} },
                { id: 'x4', name: 'Bad states', ruleStates: { old1: 'on' }, groupStates: {} },
                'junk'
            ],
            ruleIds: { old1: 'new1', old2: 'new2', oldGone: 'refused-rule' },
            groupIds: { gOld: 'gNew' }
        });
        expect(answer.success).toBe(true);
        expect(answer.added).toEqual([{ id: expect.any(String), name: 'Staging (2)' }]);
        const imported = answer.scenarios.find((s) => s.name === 'Staging (2)');
        expect(imported.ruleStates).toEqual({ new1: false, new2: true });
        expect(imported.groupStates).toEqual({ gNew: false });
        expect(answer.skipped).toEqual([
            { name: 'Nothing left', errors: ['None of the rules or groups it switches was imported'] },
            { name: '', errors: ['Scenario name is required'] },
            { name: 'Bad states', errors: ['Scenario rule states must be true or false'] },
            { name: '', errors: ['Not a scenario'] }
        ]);
        // Importing does not apply anything: the active scenario is the one saved here.
        expect(answer.activeScenario).toBe(answer.scenarios[0].id);
        expect(await send({ type: 'importScenarios', scenarios: [] })).toMatchObject({ success: false });
    });

    test('importScenarios stops at 50, naming each scenario it skipped', async () => {
        const { send } = await withRules([rule('a')]);
        for (let i = 1; i <= 49; i++) await send({ type: 'saveScenario', name: `S${i}` });
        const answer = await send({
            type: 'importScenarios',
            scenarios: [{ name: 'Fits', ruleStates: { x: true }, groupStates: {} }, { name: 'Over', ruleStates: { x: true }, groupStates: {} }],
            ruleIds: { x: 'a' }
        });
        expect(answer.added.map((s) => s.name)).toEqual(['Fits']);
        expect(answer.skipped).toEqual([{ name: 'Over', errors: ['At most 50 scenarios can be saved'] }]);
        expect(answer.scenarios).toHaveLength(50);
    });

    test('resetAll deletes the scenarios', async () => {
        const { send, mock } = await withRules([rule('a')]);
        await send({ type: 'saveScenario', name: 'One' });
        expect((await send({ type: 'resetAll' })).success).toBe(true);
        expect(mock.raw.spliceTapScenarios).toBeUndefined();
        expect(await send({ type: 'getRules' })).toMatchObject({ scenarios: [], activeScenario: null });
    });

    test('a web page cannot reach any scenario message', async () => {
        const { send } = await withRules([rule('a')]);
        for (const type of ['saveScenario', 'deleteScenario', 'applyScenario', 'cycleScenario', 'importScenarios']) {
            expect(await send({ type, name: 'x', id: 'x', scenarios: [] }, CONTENT_SCRIPT))
                .toEqual({ success: false, error: 'This request is not available to web pages' });
        }
    });
});

// ---------------------------------------------------------------------------
describe('the manifest command', () => {
    test('next-scenario has a description and no suggested key (the user assigns one)', () => {
        const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'manifest.json'), 'utf8'));
        expect(manifest.commands['next-scenario']).toEqual({ description: 'Switch to the next scenario' });
    });
});

// ---------------------------------------------------------------------------
describe('export and the import summary', () => {
    const scenario = { id: 's1', name: 'Staging', ruleStates: { r1: true }, groupStates: { g: false }, created: 'T0' };

    test('Export adds `scenarios` only when there are some, beside either format', () => {
        expect(H.exportPayload([{ id: 'r1' }], [], 'T')).toEqual({ exportedAt: 'T', rules: [{ id: 'r1' }] });
        expect(H.exportPayload([{ id: 'r1' }], [], 'T', [])).toEqual({ exportedAt: 'T', rules: [{ id: 'r1' }] });
        expect(H.exportPayload([{ id: 'r1' }], [], 'T', [scenario])).toEqual({ exportedAt: 'T', rules: [{ id: 'r1' }], scenarios: [scenario] });
        const v2 = H.exportPayload([{ id: 'r1', groupId: 'g' }], [{ id: 'g', name: 'G', enabled: false }], 'T', [scenario, { junk: true }]);
        expect(v2).toEqual({ version: 2, exportedAt: 'T', rules: [{ id: 'r1', groupId: 'g' }], groups: [{ id: 'g', name: 'G', enabled: false }], scenarios: [scenario] });
    });

    test('the import summary counts scenarios added', () => {
        expect(H.importSummary({ added: 2, scenariosAdded: 1 })).toBe('Imported 2 rules, added 1 scenario');
        expect(H.importSummary({ added: 0, duplicates: 2, scenariosAdded: 3 })).toBe('Imported 0 rules, added 3 scenarios, skipped 2 (2 duplicates)');
        expect(H.importSummary({ added: 1 })).toBe('Imported 1 rule');
    });
});
