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
