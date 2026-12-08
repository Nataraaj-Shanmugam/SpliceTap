/**
 * @jest-environment jsdom
 */
/**
 * P6-6: the import flow shared by the popup (a paste) and the options page (a
 * file), src/import-flow.js. The popup's own behaviour is pinned end to end by
 * its e2e suites (b2-ui, b3-ui, fix-popup, deep-workflows); this covers the
 * module on its own: the read, the offer, the replace confirmation, the
 * duplicate check, the write (setRules, or addRules for a HAR's new group)
 * and the report — with a host that is not the popup.
 * P6-9: a SpliceTap export's scenarios — the offer, and the ids each one's
 * states are carried over to — are at the end.
 */

// jsdom has no TextEncoder/TextDecoder; the DevTools helpers measure and decode bodies with them.
const util = require('util');
globalThis.TextEncoder = util.TextEncoder;
globalThis.TextDecoder = util.TextDecoder;
globalThis.SpliceTapCommon = require('../src/common.js');
globalThis.SpliceTapRuleSchema = require('../src/rule-schema.js');
globalThis.SpliceTapRedact = require('../src/redact.js');
globalThis.SpliceTapPatch = require('../src/patch.js');
globalThis.SpliceTapPanelHelpers = require('../devtools/panel-helpers.js');
const har = require('../src/importers/har.js');
const helpers = require('../popup/popup-helpers.js');
const Flow = require('../src/import-flow.js');

function dom() {
    document.body.innerHTML = `
        <button id="importToggleBtn">Import</button>
        <textarea id="importJson"></textarea>
        <p id="importOffer" hidden></p>
        <input type="checkbox" id="importMerge" checked>
        <label id="importScenariosRow" hidden><input type="checkbox" id="importScenarios" checked><span id="importScenariosLabel"></span></label>
        <p id="importReplaceWarn" hidden></p>
        <button id="importConfirmBtn">Import</button>
        <button id="importConvertBtn" hidden>Convert</button>
        <div id="importReport" hidden></div>`;
}

const rule = (id, over = {}) => ({
    id, name: `Rule ${id}`, enabled: true, type: 'mock',
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, headers: {}, body: { id }, delay: 0, mode: 'static' },
    ...over
});

/** A stand-in background: getRules, setRules and addRules over an in-memory list. */
function fakeBackground(initial = [], groups = []) {
    const state = { rules: initial.slice(), groups: groups.slice(), sent: [] };
    let n = 0;
    state.send = async (m) => {
        state.sent.push(m);
        if (m.type === 'getRules') return { success: true, rules: state.rules.slice(), groups: state.groups.slice() };
        if (m.type === 'setRules') {
            state.rules = m.rules.slice();
            if (m.groups) state.groups = m.groups.slice();
            return { success: true, rules: state.rules, groups: state.groups, rejected: [] };
        }
        if (m.type === 'addRules') {
            const group = m.group ? { id: `grp_${++n}`, name: m.group.name, enabled: m.group.enabled } : null;
            const added = m.rules.map((r) => ({ ...r, id: `rule_new_${++n}`, ...(group ? { groupId: group.id } : {}) }));
            state.rules = state.rules.concat(added);
            if (group) state.groups = state.groups.concat(group);
            return { success: true, added: added.length, rejected: [], groupId: group ? group.id : null, rules: added };
        }
        if (m.type === 'importScenarios') {
            const added = m.scenarios.map((sc, i) => ({ id: `scn_${i}`, name: sc.name }));
            state.scenarios = added;
            return { success: true, added, skipped: [], scenarios: added, activeScenario: null };
        }
        return { success: false, error: 'unexpected ' + m.type };
    };
    return state;
}

function flowWith(bg, extra = {}) {
    const said = [];
    let snap = { rules: bg.rules.slice(), groups: bg.groups.slice() };
    const flow = Flow.create({
        helpers,
        sendMessage: (m) => bg.send(m),
        announce: (text, type) => said.push(['announce', type || 'info', text]),
        showError: (text) => said.push(['error', text]),
        showNotification: (text) => said.push(['ok', text]),
        snapshot: () => snap,
        onImported: ({ rules, groups }) => { snap = { rules, groups: groups || snap.groups }; },
        ...extra
    });
    return { flow, said, snapshot: () => snap };
}

beforeEach(() => {
    dom();
    delete globalThis.SpliceTapImporters;
});

const paste = (value) => { document.getElementById('importJson').value = typeof value === 'string' ? value : JSON.stringify(value); };
const text = (id) => document.getElementById(id).textContent.trim();

describe('a SpliceTap export', () => {
    test('merge appends after the stored rules with fresh ids, skips exact duplicates, and reports them', async () => {
        const bg = fakeBackground([rule('a')]);
        const { flow, said } = flowWith(bg);
        paste({ rules: [rule('a', { name: 'Same as a' }), rule('b')] });
        await flow.confirmImport();
        const set = bg.sent.find((m) => m.type === 'setRules');
        expect(set.rules.map((r) => r.name)).toEqual(['Rule a', 'Rule b']);
        expect(set.rules[1].id).not.toBe('b');
        expect(said).toContainEqual(['error', 'Imported 1 rule, skipped 1 (1 duplicate)']);
        expect(text('importReport')).toMatch(/Same as a.*Exact duplicate of "Rule a"/s);
        expect(document.getElementById('importJson').value).toBe('');
    });

    test('replace mode arms first, then replaces on the second click', async () => {
        const bg = fakeBackground([rule('a'), rule('b')]);
        const { flow, said } = flowWith(bg);
        document.getElementById('importMerge').checked = false;
        flow.updateImportMode();
        expect(text('importConfirmBtn')).toBe('Replace all 2 rules');
        paste([rule('c')]);
        await flow.confirmImport();
        expect(bg.sent.some((m) => m.type === 'setRules')).toBe(false);
        expect(text('importConfirmBtn')).toBe('Replace all 2 rules — confirm');
        expect(said).toContainEqual(['announce', 'error', expect.stringMatching(/^This deletes your 2 rules/)]);
        await flow.confirmImport();
        expect(bg.rules.map((r) => r.id)).toEqual(['c']);
        expect(said).toContainEqual(['ok', 'Imported 1 rule, replacing 2']);
    });

    test('nothing to import, bad JSON, and a HAR where no HAR converter is loaded each say so', async () => {
        const bg = fakeBackground();
        const { flow, said } = flowWith(bg, { messages: { empty: 'Choose a file first', harElsewhere: 'Use the options page' } });
        await flow.confirmImport();
        paste('{ nope');
        await flow.confirmImport();
        paste({ log: { entries: [] } });
        await flow.confirmImport();
        paste({ rules: [] });
        await flow.confirmImport();
        expect(said).toEqual([['error', 'Choose a file first'], ['error', 'That is not valid JSON'], ['error', 'Use the options page'], ['error', 'No rules found in that JSON']]);
        expect(bg.sent).toEqual([]);
    });

    test('describeSource says what a file holds, for a host that does not show the text', () => {
        const bg = fakeBackground();
        let source = '';
        const { flow } = flowWith(bg, { readSource: () => source });
        expect(flow.describeSource()).toBeNull();
        source = JSON.stringify({ version: 2, rules: [rule('a'), rule('b')], groups: [{ id: 'g', name: 'G', enabled: true }] });
        expect(flow.describeSource()).toBe('A SpliceTap export with 2 rules in 1 group.');
        source = JSON.stringify([rule('a')]);
        expect(flow.describeSource()).toBe('A SpliceTap export with 1 rule.');
        source = 'not json';
        expect(flow.describeSource()).toBe('This is not JSON or XML that SpliceTap can read.');
        source = '{"hello":1}';
        expect(flow.describeSource()).toBe('No rules were found in this file.');
    });
});

describe('a HAR, with the HAR converter loaded', () => {
    const harFile = () => ({
        log: {
            entries: [
                { startedDateTime: '2026-12-01T10:00:00Z', _resourceType: 'fetch', request: { method: 'GET', url: 'https://shop.test/api/cart?session=abc' },
                    response: { status: 200, statusText: 'OK', headers: [{ name: 'Content-Type', value: 'application/json' }], content: { size: 9, mimeType: 'application/json', text: '{"n":2}' } } },
                { startedDateTime: '2026-12-01T10:00:01Z', _resourceType: 'image', request: { method: 'GET', url: 'https://shop.test/logo.png' },
                    response: { status: 200, statusText: 'OK', headers: [], content: { size: 4, mimeType: 'image/png', text: 'AAAA', encoding: 'base64' } } }
            ]
        }
    });

    beforeEach(() => { globalThis.SpliceTapImporters = { har }; });

    test('the offer is the importer\'s: its preview and its action label', () => {
        const bg = fakeBackground();
        const { flow, said } = flowWith(bg, { converterOptions: () => ({ fileName: 'shop.har' }) });
        paste(harFile());
        const offer = flow.refreshImportOffer({ announce: true });
        expect(offer).toMatchObject({ id: 'har', label: 'HAR', count: 1 });
        expect(document.getElementById('importConfirmBtn').hidden).toBe(true);
        expect(text('importConvertBtn')).toBe('Import 1 mock from the HAR');
        expect(text('importOffer')).toBe('This is a HAR file with 2 requests. SpliceTap makes 1 mock, one per method and URL, in a new group "shop.har" that starts switched off; 1 request is skipped, and the report says why.');
        expect(said[0][2]).toMatch(/starts switched off.*Use "Import 1 mock from the HAR" to import them\.$/);
        expect(flow.describeSource()).toBe(text('importOffer'));
    });

    test('converting adds the mocks and their new, switched-off group with addRules (stored rules untouched), and reports the skips', async () => {
        const bg = fakeBackground([rule('a')], [{ id: 'g1', name: 'Mine', enabled: true }]);
        const { flow, said, snapshot } = flowWith(bg, { converterOptions: () => ({ fileName: 'shop.har' }) });
        paste(harFile());
        flow.refreshImportOffer();
        await flow.convertImport();

        expect(bg.sent.map((m) => m.type)).toEqual(['getRules', 'addRules', 'getRules']);
        const add = bg.sent.find((m) => m.type === 'addRules');
        expect(add.group).toEqual({ name: 'shop.har', enabled: false });
        expect(add.rules).toHaveLength(1);
        expect(add.rules[0]).not.toHaveProperty('id');
        expect(add.rules[0]).not.toHaveProperty('groupId');
        expect(add.rules[0].match).toEqual({ method: 'GET', url: '*/api/cart*' });
        expect(bg.sent.some((m) => m.type === 'setRules')).toBe(false);

        expect(snapshot().rules.map((r) => r.id)).toEqual(['a', 'rule_new_2']);
        expect(snapshot().groups.map((g) => [g.name, g.enabled])).toEqual([['Mine', true], ['shop.har', false]]);
        expect(said).toContainEqual(['error', 'Converted 1 of 2 HAR requests, imported 1, added 1 group, skipped 1 (1 not converted)']);
        const report = document.getElementById('importReport');
        expect(report.hidden).toBe(false);
        expect(report.textContent).toMatch(/GET https:\/\/shop\.test\/logo\.png\s*Not a fetch or XHR call/);
        expect(report.textContent).toMatch(/in a new group, "shop\.har", switched off/);
    });

    test('a second import of the same HAR finds only duplicates and writes nothing', async () => {
        const bg = fakeBackground();
        const { flow, said } = flowWith(bg, { converterOptions: () => ({ fileName: 'shop.har' }) });
        paste(harFile());
        await flow.convertImport();
        paste(harFile());
        await flow.convertImport();
        expect(bg.sent.filter((m) => m.type === 'addRules')).toHaveLength(1);
        expect(said[said.length - 1][1]).toMatch(/imported 0, skipped 2 \(1 not converted, 1 duplicate\)$/);
    });

    test('replace mode replaces everything with the HAR\'s mocks and its group, after the confirmation', async () => {
        const bg = fakeBackground([rule('a')], [{ id: 'g1', name: 'Mine', enabled: true }]);
        const { flow } = flowWith(bg, { converterOptions: () => ({ fileName: 'shop.har' }) });
        document.getElementById('importMerge').checked = false;
        paste(harFile());
        await flow.convertImport();
        expect(text('importConvertBtn')).toBe('Replace all 1 rule — confirm');
        await flow.convertImport();
        const set = bg.sent.find((m) => m.type === 'setRules');
        expect(set.groups.map((g) => [g.name, g.enabled])).toEqual([['shop.har', false]]);
        expect(set.rules).toHaveLength(1);
        expect(set.rules[0].groupId).toBe(set.groups[0].id);
    });

    test('an addRules refusal of every rule is reported like setRules\' refusals', async () => {
        const bg = fakeBackground();
        const real = bg.send;
        bg.send = async (m) => (m.type === 'addRules'
            ? { success: false, error: 'No rule was added: bad', added: 0, rejected: [{ name: 'Mock */api/cart*', errors: ['bad'] }] }
            : real(m));
        const { flow, said } = flowWith(bg, { converterOptions: () => ({ fileName: 'shop.har' }) });
        paste(harFile());
        await flow.convertImport();
        expect(said[said.length - 1]).toEqual(['error', 'Converted 1 of 2 HAR requests, imported 0, skipped 2 (1 not converted, 1 invalid)']);
        expect(document.getElementById('importReport').textContent).toMatch(/Mock \*\/api\/cart\*\s*bad/);
    });
});

describe('the report', () => {
    test('Dismiss hides it and returns focus to the trigger (an id the host chooses)', async () => {
        const bg = fakeBackground([rule('a')]);
        const { flow } = flowWith(bg, { ids: { trigger: 'importJson' } });
        paste([rule('a')]);
        await flow.confirmImport();
        const report = document.getElementById('importReport');
        expect(report.getAttribute('aria-labelledby')).toBe('importReportTitle');
        document.getElementById('importReportDismiss').click();
        expect(report.hidden).toBe(true);
        expect(document.activeElement.id).toBe('importJson');
    });

    test('ruleSignature and stripRuntimeFields are the module\'s', () => {
        expect(Flow.ruleSignature(rule('x', { hitCount: 4, dnrRuleId: 9 }))).toBe(Flow.ruleSignature({ ...rule('x'), id: 'y', name: 'other', enabled: false }));
        expect(Flow.stripRuntimeFields(rule('x', { hitCount: 4, testStatus: 'ok', testError: '', dnrRuleId: 9 }))).toEqual(rule('x'));
    });
});

describe('P6-9: an export with scenarios', () => {
    const exported = (over = {}) => ({
        version: 2,
        exportedAt: '2026-12-01T00:00:00Z',
        rules: [rule('a'), rule('b', { groupId: 'gx' })],
        groups: [{ id: 'gx', name: 'Team', enabled: true }],
        scenarios: [
            { id: 's1', name: 'Staging', ruleStates: { a: false, b: true }, groupStates: { gx: false } },
            { id: 's2', name: 'All on', ruleStates: { a: true, b: true }, groupStates: { gx: true } }
        ],
        ...over
    });

    test('the offer appears, ticked, with the count, and the description mentions them', () => {
        const { flow } = flowWith(fakeBackground());
        paste(exported());
        flow.refreshImportOffer();
        expect(document.getElementById('importScenariosRow').hidden).toBe(false);
        expect(document.getElementById('importScenarios').checked).toBe(true);
        expect(text('importScenariosLabel')).toBe('Also import its 2 scenarios');
        expect(flow.describeSource()).toBe('A SpliceTap export with 2 rules in 1 group, and 2 scenarios.');
        // An export without them, or another tool's file, has no offer.
        paste({ rules: [rule('a')] });
        flow.refreshImportOffer();
        expect(document.getElementById('importScenariosRow').hidden).toBe(true);
    });

    test('merge: each state is carried to the id the rule was stored under, a duplicate to the rule already here', async () => {
        const bg = fakeBackground([rule('a', { id: 'mine' })], [{ id: 'g_team', name: 'Team', enabled: true }]);
        const { flow, said } = flowWith(bg, {
            onImported: (state) => { bg.handed = state; }
        });
        paste(exported());
        await flow.confirmImport();
        const set = bg.sent.find((m) => m.type === 'setRules');
        const storedB = set.rules.find((r) => r.name === 'Rule b');
        const call = bg.sent.find((m) => m.type === 'importScenarios');
        expect(call.scenarios.map((sc) => sc.name)).toEqual(['Staging', 'All on']);
        // 'a' is an exact duplicate of the stored 'mine'; 'b' was stored under a fresh id.
        expect(call.ruleIds).toEqual({ a: 'mine', b: storedB.id });
        // The file's group joined the user's group of the same name.
        expect(call.groupIds).toEqual({ gx: 'g_team' });
        expect(bg.sent.map((m) => m.type)).toEqual(['getRules', 'setRules', 'importScenarios']);
        expect(said[said.length - 1]).toEqual(['error', 'Imported 1 rule, added 2 scenarios, skipped 1 (1 duplicate)']);
        // The host is handed the scenarios with the rules, to redraw its selector.
        expect(bg.handed.scenarios.map((sc) => sc.name)).toEqual(['Staging', 'All on']);
    });

    test('replace: the file\'s own ids are kept, so the map is the identity for what was stored', async () => {
        const bg = fakeBackground([rule('old')]);
        const { flow } = flowWith(bg);
        document.getElementById('importMerge').checked = false;
        paste(exported());
        await flow.confirmImport(); // arms
        await flow.confirmImport();
        const call = bg.sent.find((m) => m.type === 'importScenarios');
        expect(call.ruleIds).toEqual({ a: 'a', b: 'b' });
        expect(call.groupIds).toEqual({ gx: 'gx' });
    });

    test('unticked, only the rules are imported', async () => {
        const bg = fakeBackground();
        const { flow, said } = flowWith(bg);
        paste(exported());
        flow.refreshImportOffer();
        document.getElementById('importScenarios').checked = false;
        await flow.confirmImport();
        expect(bg.sent.some((m) => m.type === 'importScenarios')).toBe(false);
        expect(said[said.length - 1]).toEqual(['ok', 'Imported 2 rules, added 1 group']);
    });

    test('a scenario the background skips is a note in the report; a failure never undoes the rules', async () => {
        const bg = fakeBackground();
        const real = bg.send;
        bg.send = async (m) => (m.type === 'importScenarios'
            ? { success: true, added: [{ id: 'n1', name: 'Staging' }], skipped: [{ name: 'All on', errors: ['At most 50 scenarios can be saved'] }], scenarios: [], activeScenario: null }
            : real(m));
        const { flow, said } = flowWith(bg);
        paste(exported());
        await flow.confirmImport();
        expect(said[said.length - 1]).toEqual(['ok', 'Imported 2 rules, added 1 group, added 1 scenario']);
        expect(text('importReport')).toMatch(/Scenario "All on"\s*Not imported: At most 50 scenarios can be saved/);

        bg.send = async (m) => (m.type === 'importScenarios' ? { success: false, error: 'storage is full' } : real(m));
        paste(exported());
        await flow.confirmImport();
        expect(said[said.length - 1][1]).toMatch(/^Imported 0 rules, skipped 2/);
        expect(text('importReport')).toMatch(/Scenarios\s*Not imported: storage is full/);
    });

    test('sourceScenarios reads only a SpliceTap export object', () => {
        expect(Flow.sourceScenarios(exported())).toHaveLength(2);
        expect(Flow.sourceScenarios([rule('a')])).toEqual([]);
        expect(Flow.sourceScenarios({ scenarios: [{ name: 'x' }] })).toEqual([]);
        expect(Flow.sourceScenarios({ rules: [], scenarios: 'no' })).toEqual([]);
    });
});
