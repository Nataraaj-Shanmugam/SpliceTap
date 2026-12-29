/**
 * Batch 3, group G6 (popup + panel): the parts that need no browser - rule
 * groups and version history wording.
 * The behaviour in Chrome is in tests/e2e/b3-ui.e2e.test.js.
 */

const P = require('../popup/popup-helpers.js');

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
