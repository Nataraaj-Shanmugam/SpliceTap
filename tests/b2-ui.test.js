/**
 * Batch 2, group G6 (popup + DevTools panel): the parts that need no browser.
 * The behaviour in Chrome is in tests/e2e/b2-ui.e2e.test.js.
 */

const P = require('../popup/popup-helpers.js');

describe('PER-58: the per-tab status line', () => {
    const NOW = 1_000_000;

    test('says so when nothing was intercepted', () => {
        expect(P.tabStatusText([], NOW)).toBe('Nothing intercepted on this tab yet');
        expect(P.tabStatusText(undefined, NOW)).toBe('Nothing intercepted on this tab yet');
        expect(P.tabStatusText(null, NOW)).toBe('Nothing intercepted on this tab yet');
    });

    test('counts the entries and ages the newest one', () => {
        expect(P.tabStatusText([{ ts: NOW - 5000 }], NOW)).toBe('This tab: 1 intercepted · last 5 s ago');
        // Entries are in any order: the newest decides.
        expect(P.tabStatusText([{ ts: NOW - 90000 }, { ts: NOW - 12000 }, { ts: NOW - 30000 }], NOW))
            .toBe('This tab: 3 intercepted · last 12 s ago');
    });

    test('moves up a unit as the age grows, and never reads negative', () => {
        expect(P.formatAgo(0)).toBe('0 s ago');
        expect(P.formatAgo(59999)).toBe('59 s ago');
        expect(P.formatAgo(60000)).toBe('1 min ago');
        expect(P.formatAgo(59 * 60000)).toBe('59 min ago');
        expect(P.formatAgo(3600000)).toBe('1 h ago');
        expect(P.formatAgo(23 * 3600000)).toBe('23 h ago');
        expect(P.formatAgo(24 * 3600000)).toBe('1 d ago');
        expect(P.formatAgo(-5000)).toBe('0 s ago');
        expect(P.formatAgo(NaN)).toBe('0 s ago');
    });

    test('an entry with no usable timestamp counts but has no age', () => {
        expect(P.tabStatusText([{ url: 'x' }, { ts: 'later' }], NOW)).toBe('This tab: 2 intercepted');
    });
});

describe('PER-59: the shadowing chip', () => {
    test('a regex pattern is the only thing the popup cannot ask about', () => {
        expect(P.isRegexPattern('/api\\/users/')).toBe(true);
        expect(P.isRegexPattern('*/api/users*')).toBe(false);
        expect(P.isRegexPattern('https://example.test/api/')).toBe(false);
        expect(P.isRegexPattern('/')).toBe(false);
        expect(P.isRegexPattern('//')).toBe(false);
        expect(P.isRegexPattern('')).toBe(false);
        expect(P.isRegexPattern(undefined)).toBe(false);
    });

    test('names the first shadowing rule and counts the others', () => {
        expect(P.shadowChipText([])).toBe('');
        expect(P.shadowChipText(undefined)).toBe('');
        expect(P.shadowChipText([{ ruleId: 'a', ruleName: 'Mock all' }])).toBe('Shadowed by Mock all');
        expect(P.shadowChipText([{ ruleId: 'a', ruleName: 'Mock all' }, { ruleId: 'b', ruleName: 'Other' }, { ruleId: 'c', ruleName: 'Third' }]))
            .toBe('Shadowed by Mock all +2');
        expect(P.shadowChipText([{ ruleId: 'a' }])).toBe('Shadowed by (unnamed rule)');
    });
});
