/**
 * Batch 3, group G6 (popup + panel): the parts that need no browser - rule
 * groups, export v2, version history wording and the importer registry.
 * The behaviour in Chrome is in tests/e2e/b3-ui.e2e.test.js.
 */

const P = require('../popup/popup-helpers.js');

const afterMerge = test; // flipped after the batch-3 merge

const rule = (id, over = {}) => ({ id, name: `Rule ${id}`, enabled: true, type: 'block', match: { url: `*/${id}*`, method: 'GET' }, ...over });
const group = (id, enabled = true, name = `Group ${id}`) => ({ id, name, enabled });

describe('B3-GROUPS: which rules act', () => {
    const groups = [group('on'), group('off', false)];

    test('a rule is effective when it is on and ungrouped or in a group that is on', () => {
        expect(P.isEffective(rule('a'), groups)).toBe(true);
        expect(P.isEffective(rule('a', { groupId: 'on' }), groups)).toBe(true);
        expect(P.isEffective(rule('a', { groupId: 'off' }), groups)).toBe(false);
        expect(P.isEffective(rule('a', { enabled: false }), groups)).toBe(false);
        expect(P.isEffective(rule('a', { enabled: false, groupId: 'on' }), groups)).toBe(false);
    });

    test('an unknown groupId counts as ungrouped', () => {
        expect(P.groupOf(rule('a', { groupId: 'gone' }), groups)).toBeNull();
        expect(P.isEffective(rule('a', { groupId: 'gone' }), groups)).toBe(true);
    });

    test('"on, but its group is off" is told apart from "off"', () => {
        expect(P.isGroupOff(rule('a', { groupId: 'off' }), groups)).toBe(true);
        expect(P.isGroupOff(rule('a', { groupId: 'off', enabled: false }), groups)).toBe(false);
        expect(P.isGroupOff(rule('a', { groupId: 'on' }), groups)).toBe(false);
        expect(P.isGroupOff(rule('a'), groups)).toBe(false);
    });

    test('counts per group, and ungrouped, ignore unknown ids', () => {
        const rules = [rule('1', { groupId: 'on' }), rule('2', { groupId: 'on' }), rule('3', { groupId: 'off' }), rule('4'), rule('5', { groupId: 'gone' })];
        const { counts, ungrouped } = P.groupCounts(rules, groups);
        expect(counts.get('on')).toBe(2);
        expect(counts.get('off')).toBe(1);
        expect(ungrouped).toBe(2);
    });

    test('the filter keeps the stored order', () => {
        const rules = [rule('1', { groupId: 'on' }), rule('2'), rule('3', { groupId: 'on' }), rule('4', { groupId: 'off' })];
        expect(P.filterByGroup(rules, groups, '').map((r) => r.id)).toEqual(['1', '2', '3', '4']);
        expect(P.filterByGroup(rules, groups, 'on').map((r) => r.id)).toEqual(['1', '3']);
        expect(P.filterByGroup(rules, groups, 'none').map((r) => r.id)).toEqual(['2']);
        expect(P.filterByGroup(rules, groups, 'gone')).toEqual([]);
    });
});

describe('B3-GROUPS: importing groups', () => {
    test('a group is checked like the schema checks it, and its messages open with "Group"', () => {
        expect(P.sanitizeGroup({ id: 'g', name: '  Auth ', enabled: false }).group).toEqual({ id: 'g', name: 'Auth', enabled: false });
        expect(P.sanitizeGroup({ name: 'No id' }).group.id).toMatch(/^group_/);
        expect(P.sanitizeGroup({ name: 'On by default' }).group.enabled).toBe(true);
        for (const bad of [null, 'x', [], {}, { name: '   ' }, { name: 'x'.repeat(61) }, { id: 'x'.repeat(65), name: 'ok' }, { id: 'bad\u0001id', name: 'ok' }]) {
            expect(P.sanitizeGroup(bad).error).toMatch(/^Group/);
        }
    });

    test('merge mode appends the groups that are new by id or name and keeps the rest', () => {
        const existing = [group('a', true, 'Auth'), group('b', false, 'Payments')];
        const incoming = [group('a', true, 'renamed elsewhere'), group('z', false, 'payments'), group('n', true, 'New one')];
        const plan = P.planGroupImport(existing, incoming, { merge: true });
        expect(plan.groups.map((g) => g.id)).toEqual(['a', 'b', 'n']);
        expect(plan.groups[0]).toEqual(existing[0]); // an existing group is never overwritten
        expect(plan.added).toBe(1);
        expect(plan.remap).toEqual({ z: 'b' }); // matched by name: its rules join the existing group
    });

    test('BUG-4: an incoming group never joins a same-named group in the other on/off state', () => {
        const existing = [group('a', true, 'Auth'), group('b', false, 'Payments')];
        const incoming = [group('x', false, 'auth'), group('y', true, 'Payments'), group('a', false, 'Other')];
        const mint = (() => { let n = 0; return () => `minted${++n}`; })();
        const plan = P.planGroupImport(existing, incoming, { merge: true, mint });
        // Nothing is joined: every incoming group is its own, keeping its own state.
        expect(plan.groups.slice(0, 2)).toEqual(existing);
        expect(plan.groups.slice(2)).toEqual([
            { id: 'x', name: 'auth (imported, off)', enabled: false },
            { id: 'y', name: 'Payments (imported, on)', enabled: true },
            { id: 'minted1', name: 'Other (imported, off)', enabled: false }
        ]);
        expect(plan.remap).toEqual({ a: 'minted1' });
        expect(plan.separated.map((s) => s.into)).toEqual(['auth (imported, off)', 'Payments (imported, on)', 'Other (imported, off)']);
        // So an off-group's rules cannot become live through the existing on group.
        const carried = P.carryRuleGroup(rule('1', { groupId: 'x' }), plan.remap, plan.groups);
        expect(P.isEffective(carried, plan.groups)).toBe(false);
    });

    test('BUG-4: an incoming group with the same state still joins', () => {
        const plan = P.planGroupImport([group('a', false, 'Auth')], [group('x', false, 'AUTH')], { merge: true });
        expect(plan.groups).toHaveLength(1);
        expect(plan.remap).toEqual({ x: 'a' });
        expect(plan.separated).toEqual([]);
    });

    test('replace mode takes the incoming groups as the whole set', () => {
        const plan = P.planGroupImport([group('a')], [group('x'), group('y')], { merge: false });
        expect(plan.groups.map((g) => g.id)).toEqual(['x', 'y']);
        expect(plan.added).toBe(2);
        expect(P.planGroupImport([group('a')], [], { merge: false }).groups).toEqual([]);
    });

    test('invalid incoming groups are reported, not added', () => {
        const plan = P.planGroupImport([], [{ name: '' }, group('ok')], { merge: true });
        expect(plan.groups.map((g) => g.id)).toEqual(['ok']);
        expect(plan.skipped).toEqual([{ name: '', errors: ['Group name is required'] }]);
    });

    test('a rule follows its group over the remap and loses a group that does not exist', () => {
        const groups = [group('b')];
        expect(P.carryRuleGroup(rule('1', { groupId: 'z' }), { z: 'b' }, groups).groupId).toBe('b');
        expect(P.carryRuleGroup(rule('1', { groupId: 'b' }), {}, groups).groupId).toBe('b');
        expect('groupId' in P.carryRuleGroup(rule('1', { groupId: 'nope' }), {}, groups)).toBe(false);
        const plain = rule('1');
        expect(P.carryRuleGroup(plain, {}, groups)).toBe(plain);
    });
});

describe('B3-GROUPS: export', () => {
    test('keeps today\'s format without groups and writes version 2 with them', () => {
        expect(P.exportPayload([rule('1')], [], 'T')).toEqual({ exportedAt: 'T', rules: [rule('1')] });
        const v2 = P.exportPayload([rule('1', { groupId: 'g' })], [group('g', false, 'Auth')], 'T');
        expect(v2).toEqual({ version: 2, exportedAt: 'T', rules: [rule('1', { groupId: 'g' })], groups: [{ id: 'g', name: 'Auth', enabled: false }] });
        expect(Object.keys(v2)[0]).toBe('version');
    });
});

describe('B3-GROUPS: the conversion keeps its groups', () => {
    test('groups come through normalizeConversion and are named in the summary', () => {
        const out = P.normalizeConversion({ rules: [{ name: 'a' }], groups: [group('g'), null, 'junk'] });
        expect(out.groups).toEqual([group('g')]);
        expect(P.importSummary({ added: 3, groupsAdded: 2 })).toBe('Imported 3 rules, added 2 groups');
        expect(P.importSummary({ added: 1, groupsAdded: 1 })).toBe('Imported 1 rule, added 1 group');
    });
});

describe('PER-65: version history wording', () => {
    test('a version is described by name, type and pattern', () => {
        expect(P.versionSummary(rule('1', { name: 'Users', type: 'mock' }))).toBe('Users — mock · */1*');
        expect(P.versionSummary({})).toBe('Unnamed Rule — mock');
        expect(P.versionSummary(null)).toBe('Unnamed Rule — mock');
    });

    test('its age reads like the status line, and a bad date does not throw', () => {
        const now = Date.parse('2026-01-01T00:10:00Z');
        expect(P.versionAge('2026-01-01T00:07:00Z', now)).toBe('3 min ago');
        expect(P.versionAge('garbage', now)).toBe('an unknown time');
    });
});

describe('B3-IMPORTERS: the registry', () => {
    const tool = (name) => ({ detect: () => name === 'hit', convert: () => ({ rules: [], skipped: [], warnings: [] }) });

    test('finds every importer that has detect and convert, known tools first', () => {
        const scope = { SpliceTapImporters: { charles: tool('c'), requestly: tool('r'), resourceOverride: tool('o'), modheader: tool('m'), broken: { detect() {} } } };
        const found = P.availableImporters(scope);
        expect(found.map((f) => f.label)).toEqual(['Requestly', 'ModHeader', 'Resource Override', 'Charles']);
    });

    test('keys are matched loosely', () => {
        for (const key of ['resource-override', 'ResourceOverride', 'resourceoverride']) {
            expect(P.availableImporters({ SpliceTapImporters: { [key]: tool('x') } })[0].label).toBe('Resource Override');
        }
        expect(P.availableImporters({})).toEqual([]);
    });

    test('the first importer that recognises an input wins, and detect() never throws out', () => {
        const entries = [
            { id: 'a', label: 'A', importer: { detect: () => { throw new Error('boom'); }, convert() {} } },
            { id: 'b', label: 'B', importer: { detect: (x) => x === 'doc', convert() {} } }
        ];
        const hit = P.findImporter(entries, ['text', 'doc']);
        expect(hit.entry.id).toBe('b');
        expect(hit.candidate).toBe('doc');
        expect(P.findImporter(entries, ['nothing'])).toBeNull();
    });

    test('the label names the tool', () => {
        expect(P.convertLabel(3)).toBe('Convert 3 Requestly rules');
        expect(P.convertLabel(1, 'ModHeader')).toBe('Convert 1 ModHeader rule');
        expect(P.convertLabel(2, 'Charles')).toBe('Convert 2 Charles rules');
        expect(P.importSummary({ total: 2, added: 2, tool: 'Charles' })).toBe('Converted 2 of 2 Charles rules, imported 2');
    });

    test('a count comes from the importer or, failing that, from converting', () => {
        const entry = { id: 'modheader', importer: { detect: () => true, convert: () => ({ rules: [{}, {}], skipped: [{ name: 's', reason: 'r' }] }) } };
        expect(P.countImportable(entry, [])).toBe(3);
        expect(P.countImportable({ id: 'x', importer: { count: () => 7, convert() {}, detect() {} } }, [])).toBe(7);
        expect(P.countImportable({ id: 'x', importer: { convert() { throw new Error('x'); } } }, [])).toBe(0);
    });

    test('SpliceTap\'s own files are never offered for conversion', () => {
        expect(P.looksNative({ version: 2, rules: [], groups: [] })).toBe(true);
        expect(P.looksNative({ rules: [rule('1')] })).toBe(true);
        expect(P.looksNative([rule('1')])).toBe(true);
        expect(P.looksNative([{ ruleType: 'Cancel', pairs: [] }])).toBe(false);
        expect(P.looksNative(null)).toBe(false);
    });

    test('Charles exports are recognised as markup, JSON is not', () => {
        expect(P.looksLikeXml('<?xml version="1.0"?>\n<rewriteSet-array></rewriteSet-array>')).toBe(true);
        expect(P.looksLikeXml('  <charles-config/>')).toBe(true);
        expect(P.looksLikeXml('<!-- c --><a/>')).toBe(true);
        expect(P.looksLikeXml('{ "rules": [] }')).toBe(false);
        expect(P.looksLikeXml('plain words')).toBe(false);
        expect(P.looksLikeXml('< 3')).toBe(false);
    });

    // The real converters are written by another group.
    afterMerge('the real converters register under keys the popup finds', () => {
        require('../src/importers/modheader.js');
        require('../src/importers/resource-override.js');
        require('../src/importers/charles.js');
        const labels = P.availableImporters(globalThis).map((f) => f.label);
        expect(labels).toEqual(expect.arrayContaining(['ModHeader', 'Resource Override', 'Charles']));
    });
});
