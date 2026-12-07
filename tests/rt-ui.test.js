/** Sixth-pass UI defects that are testable without a browser. */

const S = require('../src/rule-schema');

describe('RD-10: the bad-regex message', () => {
    test('says it once, with the pattern as typed and no compiled flags', () => {
        const { isValid, error } = S.validateUrlPattern('/api/(users/');
        expect(isValid).toBe(false);
        expect(error).toBe('Invalid regex /api/(users/: Unterminated group');
        expect(error).not.toMatch(/Invalid regular expression/);
        expect(error).not.toMatch(/\/i\b/);
    });

    test('the rule-level message does not repeat itself either', () => {
        const rule = {
            id: 'x', name: 'x', enabled: true, type: 'block', match: { url: '/api/(users/', method: 'GET' }
        };
        const result = S.validateRule(rule);
        const text = (result.errors || []).join(' | ');
        expect(text).toMatch(/Invalid URL pattern: Invalid regex \/api\/\(users\/: /);
        expect(text.match(/nvalid regex/gi)).toHaveLength(1);
    });
});
