/** Features 6, 7 and 12: which calls a rule takes, and rules that work together (src/matcher.js). */
const M = require('../src/matcher');
const S = require('../src/rule-schema');
const { MATCHING_TABLE } = require('./fixtures/matching-table');

const call = (method, url, extra = {}) => ({ url, method, headers: {}, bodyText: null, ...extra });
const mock = (match, extra = {}) => ({ id: 'm', name: 'M', enabled: true, type: 'mock', match: { url: '*', method: '*', ...match }, response: { statusCode: 200, body: '' }, ...extra });
const hits = (match, request) => {
    const rule = mock(match);
    const found = M.findMatchingRule([rule], request) !== null;
    // Try a URL must agree with the page, every time.
    const told = M.explainRuleMatch(rule, request);
    expect(told.matches).toBe(found);
    if (!found) expect(told.checks.some((c) => !c.ok && c.detail)).toBe(true);
    return found;
};
const eq = (value) => ({ op: 'equals', value });
const API = 'https://api.shop.in/orders?page=2&tag=a&tag=b';

describe('feature 6: the table (page and Try a URL agree)', () => {
    const cases = MATCHING_TABLE;
    test('it has forty rows, and each is a rule that can be saved', () => {
        expect(cases.length).toBe(40);
        for (const [name, match] of cases) expect([name, S.validateRule(mock(match)).errors]).toEqual([name, []]);
    });
    test.each(cases)('%s', (name, match, method, url, expected) => {
        expect(hits(match, call(method, url))).toBe(expected);
    });
    test('header conditions: equals, contains, present, absent', () => {
        const headers = { 'X-Env': 'dev-1' };
        const at = (op, value, name = 'x-env') => hits({ headerRules: [{ name, op, value }] }, call('GET', API, { headers }));
        expect([at('equals', 'dev-1'), at('equals', 'dev'), at('contains', 'dev'), at('present'), at('absent'), at('absent', undefined, 'x-no')])
            .toEqual([true, false, true, true, false, true]);
    });
});

describe('feature 6: rules Chrome applies refuse what Chrome cannot say', () => {
    const headers = (match) => S.validateRule({ name: 'h', type: 'headers', match: { url: '*', method: '*', ...match }, headersMod: { request: [{ op: 'remove', name: 'X-A' }] } }).errors;
    test('each with its reason', () => {
        expect(headers({ parts: { host: eq('a.in'), path: eq('/x') }, methods: ['GET', 'POST'] })).toEqual([]);
        expect(headers({ not: [{ url: '*x*' }] })[0]).toMatch(/^Exceptions: Chrome applies this kind of rule itself/);
        expect(headers({ parts: { query: [{ name: 'a', op: 'absent' }] } })[0]).toMatch(/absent/);
        expect(headers({ url: '*x*', parts: { host: eq('a.in') } })[0]).toMatch(/cannot combine/);
        expect(headers({ headerRules: [{ name: 'X-A', op: 'present' }] }).length).toBe(1);
    });
});

describe('feature 12: GraphQL by operation, type, variables and hash', () => {
    const post = (body) => call('POST', 'https://x.in/graphql', { bodyText: JSON.stringify(body) });
    const cart = post({ operationName: 'GetCart', query: 'query GetCart($id: ID) { cart(id: $id) { id } }', variables: { id: 7, user: { city: 'Pune' } } });
    const g = (graphql) => ({ method: 'POST', graphql });
    test.each([
        ['name and type', { operationName: 'GetCart', type: 'query' }, true],
        ['another type', { operationName: 'GetCart', type: 'mutation' }, false],
        ['type alone', { type: 'query' }, true],
        ['a variable', { operationName: 'GetCart', variables: [{ path: 'id', operator: 'equals', value: '7' }] }, true],
        ['a nested variable', { variables: [{ path: 'user.city', operator: 'contains', value: 'Pu' }] }, true],
        ['another value', { variables: [{ path: 'id', operator: 'equals', value: '8' }] }, false]
    ])('%s', (name, graphql, expected) => expect(hits(g(graphql), cart)).toBe(expected));
    test('persisted by hash; unnamed by its first field; any one of a batch', () => {
        const hash = 'a'.repeat(64);
        expect(hits(g({ hash }), post({ extensions: { persistedQuery: { version: 1, sha256Hash: hash } } }))).toBe(true);
        expect(hits(g({ hash }), post({ extensions: { persistedQuery: { version: 1, sha256Hash: 'b' } } }))).toBe(false);
        expect(hits(g({ operationName: 'cart', type: 'query' }), post({ query: '{ cart { id } }' }))).toBe(true);
        expect(hits(g({ operationName: 'B', type: 'mutation' }), post([{ query: 'query A { a }' }, { query: 'mutation B { b }' }]))).toBe(true);
    });
});

describe('feature 7: rules that work together', () => {
    const at = { url: '*', method: '*' };
    const rule = {
        slow: { id: 'slow', name: 'slow', type: 'delay', delayMs: 2000 },
        slow2: { id: 'slow2', name: 'slow2', type: 'delay', delayMs: 9 },
        move: { id: 'move', name: 'move', type: 'redirect', redirect: { destination: 'https://b.in/' } },
        move2: { id: 'move2', name: 'move2', type: 'redirect', redirect: { destination: 'https://c.in/' } },
        mock: { id: 'mock', name: 'mock', type: 'mock', response: { mode: 'static' } },
        patch: { id: 'patch', name: 'patch', type: 'mock', response: { mode: 'patch', patch: { a: 1 } } },
        block: { id: 'block', name: 'block', type: 'block' }
    };
    const plan = (...names) => {
        const rules = names.map((n) => {
            const goOn = n.endsWith('+');
            const now = n.startsWith('!');
            const base = rule[n.replace(/[!+]/g, '')];
            return { ...base, enabled: true, match: at, ...(goOn ? { then: 'continue' } : null), ...(now ? { now: true } : null) };
        });
        const got = M.findMatchingPlan(rules, call('GET', API));
        if (!got) return null;
        return [got.id, got.also && got.also.where ? got.also.where.id : null, got.also && got.also.wait ? got.also.wait.id : null];
    };
    test.each([
        // no tick: the first one alone, as before
        [['slow', 'mock'], ['slow', null, null]], [['move', 'mock'], ['move', null, null]],
        // delay with the tick, followed by every other type
        [['slow+', 'mock'], ['mock', null, 'slow']], [['slow+', 'patch'], ['patch', null, 'slow']], [['slow+', 'block'], ['block', null, 'slow']],
        [['slow+', 'move'], ['move', null, 'slow']], [['slow+', 'slow2'], ['slow', null, null]],
        // redirect with the tick, followed by every other type
        [['move+', 'mock'], ['mock', 'move', null]], [['move+', 'patch'], ['patch', 'move', null]], [['move+', 'block'], ['block', 'move', null]],
        [['move+', 'slow'], ['move', null, 'slow']], [['move+', 'move2'], ['move', null, null]],
        // the sentence of the plan: everything slower, orders mocked, config from my laptop
        [['slow+', 'move+', 'mock'], ['mock', 'move', 'slow']], [['slow+', 'move+', 'slow2', 'mock'], ['mock', 'move', 'slow']],
        // mock, patch and block always end it
        [['mock', 'slow+'], ['mock', null, null]], [['block', 'slow+'], ['block', null, null]],
        // just for now (feature 8): a wait or a new address goes on by itself; after an address only a wait or a patch
        [['!slow', 'mock'], ['mock', null, 'slow']], [['!move', 'mock'], ['move', null, null]], [['!move', 'patch'], ['patch', 'move', null]],
        [['!move', 'mock', 'slow'], ['move', null, 'slow']], [['!block', 'mock'], ['block', null, null]]
    ])('%j', (names, expected) => expect(plan(...names)).toEqual(expected));
    test('nothing matches', () => expect(M.findMatchingPlan([{ ...rule.mock, enabled: false, match: at }], call('GET', API))).toBe(null));
    test('a counter moves only when the walk reaches its rule', () => {
        const counts = Object.create(null);
        const first = { ...rule.mock, enabled: true, match: { ...at, callFilter: { mode: 'first', n: 1 } } };
        const stop = { ...rule.block, enabled: true, match: at };
        M.findMatchingPlan([stop, first], call('GET', API, { callCounts: counts }));
        expect(Object.keys(counts)).toEqual([]);
        expect(M.findMatchingPlan([first, stop], call('GET', API, { callCounts: counts })).id).toBe('mock');
        expect(M.findMatchingPlan([first, stop], call('GET', API, { callCounts: counts })).id).toBe('block');
    });
    test('the tick is for delay and redirect rules, not network ones', () => {
        const errors = (r) => S.validateRule({ ...r, match: at, then: 'continue' }).errors;
        expect(errors(rule.slow)).toEqual([]);
        expect(errors({ ...rule.block })[0]).toMatch(/is for delay and redirect rules/);
        expect(errors({ ...rule.move, appliesTo: 'all' })[0]).toMatch(/not available on rules that apply to all requests/);
    });
});
