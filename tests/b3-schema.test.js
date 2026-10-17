/**
 * Batch 3, group G3 — schema for rule groups:
 *   B3-GROUPS  rule.groupId, RuleSchema.validateGroup, and the LIMITS for
 *              groups and edit history (B3-PER-65).
 *
 * Every message is pinned by its opening words: "Group id…" / "Group…".
 */

const S = require('../src/rule-schema');
const { LIMITS } = require('../src/common');

const mockRule = (extra = {}) => ({
    name: 'R', type: 'mock', enabled: true,
    match: { url: '*/api/x*', method: 'GET' },
    response: { statusCode: 200, headers: {}, body: {}, mode: 'static' },
    ...extra
});
const TYPED = {
    mock: () => mockRule(),
    block: () => ({ name: 'R', type: 'block', match: { url: '*/api/x*', method: 'GET' } }),
    delay: () => ({ name: 'R', type: 'delay', delayMs: 100, match: { url: '*/api/x*', method: 'GET' } }),
    redirect: () => ({ name: 'R', type: 'redirect', redirect: { destination: 'https://example.test/y' }, match: { url: '*/api/x*', method: 'GET' } }),
    headers: () => ({ name: 'R', type: 'headers', headersMod: { request: [{ op: 'set', name: 'X-A', value: '1' }] }, match: { url: '*/api/x*', method: 'GET' } }),
    queryparams: () => ({ name: 'R', type: 'queryparams', queryParams: { add: [{ key: 'a', value: '1' }] }, match: { url: '*/api/x*', method: 'GET' } }),
    requestBody: () => ({ name: 'R', type: 'requestBody', requestBody: { mode: 'static', body: 'x' }, match: { url: '*/api/x*', method: 'POST' } })
};

describe('B3-GROUPS LIMITS', () => {
    test('the shared LIMITS define the group and history bounds', () => {
        expect(LIMITS).toMatchObject({
            GROUP_NAME_MAX: 60, GROUP_ID_MAX: 64, HISTORY_PER_RULE: 5, HISTORY_BYTES_MAX: 512000
        });
    });

    test('the schema exposes the same bounds', () => {
        expect(S.LIMITS).toMatchObject({
            GROUP_NAME_MAX: 60, GROUP_ID_MAX: 64, HISTORY_PER_RULE: 5, HISTORY_BYTES_MAX: 512000
        });
    });
});

describe('B3-GROUPS rule.groupId', () => {
    test.each(Object.keys(TYPED))('is optional and accepted on a %s rule', (type) => {
        expect(S.validateRule(TYPED[type]())).toEqual({ valid: true, errors: [] });
        expect(S.validateRule({ ...TYPED[type](), groupId: 'grp_1' })).toEqual({ valid: true, errors: [] });
    });

    test('absent means undefined and is valid', () => {
        const rule = mockRule();
        expect(rule.groupId).toBeUndefined();
        expect(S.validateRule(rule).valid).toBe(true);
    });

    test('1 and 64 characters are accepted', () => {
        expect(S.validateRule(mockRule({ groupId: 'a' })).valid).toBe(true);
        expect(S.validateRule(mockRule({ groupId: 'a'.repeat(64) })).valid).toBe(true);
    });

    test('null is refused', () => {
        const r = S.validateRule(mockRule({ groupId: null }));
        expect(r.valid).toBe(false);
        expect(r.errors).toEqual(['Group id must be text of 1 to 64 characters']);
    });

    test('an empty string is refused', () => {
        expect(S.validateRule(mockRule({ groupId: '' })).errors).toEqual(['Group id cannot be empty']);
    });

    test('65 characters is refused', () => {
        expect(S.validateRule(mockRule({ groupId: 'a'.repeat(65) })).errors)
            .toEqual(['Group id is too long (max 64 characters)']);
    });

    test.each([123, true, {}, [], ['g']])('a non-string (%p) is refused', (value) => {
        expect(S.validateRule(mockRule({ groupId: value })).errors)
            .toEqual(['Group id must be text of 1 to 64 characters']);
    });

    test.each(['a\nb', 'a\u0000b', 'a\tb', 'a\u007fb', 'a\rb'])('control characters (%j) are refused', (id) => {
        expect(S.validateRule(mockRule({ groupId: id })).errors)
            .toEqual(['Group id cannot contain control characters']);
    });

    test('every groupId message opens "Group id"', () => {
        for (const bad of [null, '', 'a'.repeat(65), 5, 'x\ny']) {
            const [message] = S.validateRule(mockRule({ groupId: bad })).errors;
            expect(message.startsWith('Group id')).toBe(true);
        }
    });

    test('a bad groupId does not hide other errors', () => {
        const r = S.validateRule(mockRule({ name: '', groupId: null }));
        expect(r.errors).toEqual(expect.arrayContaining(['Rule name is required', 'Group id must be text of 1 to 64 characters']));
    });
});

describe('B3-GROUPS validateGroup', () => {
    const group = (extra = {}) => ({ id: 'grp_1', name: 'Checkout', enabled: true, ...extra });

    test('a well-formed group is valid, with the validateRule result shape', () => {
        expect(S.validateGroup(group())).toEqual({ valid: true, errors: [] });
        expect(S.validateGroup(group({ enabled: false }))).toEqual({ valid: true, errors: [] });
    });

    test('is exported', () => {
        expect(typeof S.validateGroup).toBe('function');
    });

    test('unknown fields are ignored', () => {
        expect(S.validateGroup(group({ color: 'red', rules: [1, 2], extra: null })).valid).toBe(true);
    });

    test.each([null, undefined, 'g', 5, [], [group()]])('a non-object (%p) is refused', (value) => {
        expect(S.validateGroup(value)).toEqual({ valid: false, errors: ['Group data is required'] });
    });

    describe('id', () => {
        test('1 and 64 characters are accepted', () => {
            expect(S.validateGroup(group({ id: 'a' })).valid).toBe(true);
            expect(S.validateGroup(group({ id: 'a'.repeat(64) })).valid).toBe(true);
        });
        test('missing, empty, too long, non-string and control characters are refused', () => {
            expect(S.validateGroup(group({ id: undefined })).errors).toEqual(['Group id must be text of 1 to 64 characters']);
            expect(S.validateGroup(group({ id: null })).errors).toEqual(['Group id must be text of 1 to 64 characters']);
            expect(S.validateGroup(group({ id: 7 })).errors).toEqual(['Group id must be text of 1 to 64 characters']);
            expect(S.validateGroup(group({ id: '' })).errors).toEqual(['Group id cannot be empty']);
            expect(S.validateGroup(group({ id: 'a'.repeat(65) })).errors).toEqual(['Group id is too long (max 64 characters)']);
            expect(S.validateGroup(group({ id: 'a\nb' })).errors).toEqual(['Group id cannot contain control characters']);
        });
    });

    describe('name', () => {
        test('1 and 60 characters are accepted', () => {
            expect(S.validateGroup(group({ name: 'a' })).valid).toBe(true);
            expect(S.validateGroup(group({ name: 'a'.repeat(60) })).valid).toBe(true);
        });
        test('the length is measured after trimming', () => {
            expect(S.validateGroup(group({ name: `  ${'a'.repeat(60)}  ` })).valid).toBe(true);
            expect(S.validateGroup(group({ name: `  ${'a'.repeat(61)}  ` })).errors)
                .toEqual(['Group name must be 60 characters or less']);
        });
        test('missing, blank and non-string names are refused', () => {
            for (const name of [undefined, null, '', '   ', 5, {}]) {
                expect(S.validateGroup(group({ name })).errors).toEqual(['Group name is required']);
            }
        });
        test('control characters are refused', () => {
            for (const name of ['a\nb', 'a\u0000b', 'tab\there', '\u007f']) {
                expect(S.validateGroup(group({ name })).errors).toContain('Group name cannot contain control characters');
            }
        });
    });

    describe('enabled', () => {
        test('must be a boolean', () => {
            for (const enabled of [undefined, null, 'true', 'false', 0, 1, {}]) {
                expect(S.validateGroup(group({ enabled })).errors).toEqual(['Group "enabled" must be true or false']);
            }
        });
    });

    test('all problems are reported together and every message opens "Group"', () => {
        const r = S.validateGroup({ id: '', name: ' ', enabled: 'yes' });
        expect(r.valid).toBe(false);
        expect(r.errors).toEqual(['Group id cannot be empty', 'Group name is required', 'Group "enabled" must be true or false']);
        expect(r.errors.every((m) => m.startsWith('Group'))).toBe(true);
    });
});
