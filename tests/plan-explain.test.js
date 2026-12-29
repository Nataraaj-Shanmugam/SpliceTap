/**
 * Feature 3: "Why wasn't this changed?" Twelve seeded mistakes each name the
 * right cause first, the offered change makes the next call match, and 600
 * rules answer quickly.
 */
const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const quiet = Object.assign({}, console, { log() {}, error() {}, warn() {} });
const PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/panel/panel.html' };

let restore = null;
let bg = null;
async function setup(rules, extra = {}) {
    const mock = createChromeMock({ tabs: [{ id: 1, url: 'https://www.shop.in/cart' }], session: { spliceTapTabs: {} }, initial: { spliceTapRules: rules, spliceTapSchemaVersion: 3, ...extra } });
    restore = installChrome(mock.chrome);
    bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quiet }).default;
    await bg.ready;
    return (message) => mock.dispatchMessage(message, PAGE);
}
afterEach(() => {
    if (bg) for (const t of ['_trailingFlushTimer', '_endTimer', '_tabSaveTimer', '_loadRetryTimer', '_touchTimer']) if (bg[t]) clearTimeout(bg[t]);
    bg = null;
    if (restore) restore();
    restore = null;
});

const rule = (id, match = {}, extra = {}) => ({ id, name: id, enabled: true, type: 'mock', match: { url: '*/orders*', method: 'GET', ...match }, response: { statusCode: 200, headers: {}, body: id }, ...extra });
const CALL = { method: 'GET', url: 'https://api.shop.in/orders?page=2', headers: { 'X-Env': 'dev' }, body: undefined, rule: null, left: true };
const why = async (send, call = CALL) => send({ type: 'explainCall', tabId: 1, call });

describe('the right cause first', () => {
    test.each([
        ['the method', [rule('a', { method: 'POST' })], 'method', /POST.*GET/, 'method'],
        ['the address', [rule('a', { url: '*/order-list*' })], 'url', /./, undefined],
        ['the path', [rule('a', { url: '*', parts: { path: { op: 'equals', value: '/order' } } })], 'path', /./, undefined],
        ['a query value', [rule('a', { url: '*', parts: { path: { op: 'equals', value: '/orders' }, query: [{ name: 'page', op: 'equals', value: '3' }] } })], 'query', /page/, undefined],
        ['a request header', [rule('a', { headerRules: [{ name: 'X-Env', op: 'equals', value: 'qa' }] })], 'headers', /X-Env/i, undefined],
        ['an exception', [rule('a', { not: [{ url: '*page=2*' }] })], 'not', /./, undefined],
        ['the site', [rule('a', { pageDomains: ['other.in'] })], 'pageDomains', /shop\.in/, undefined],
        ['switched off', [rule('a', {}, { enabled: false })], 'off', /is off/, 'on'],
        ['another rule first', [rule('b'), rule('a')], 'order', /"b", higher up, answered first/, 'above'],
        ['used up', [rule('a', { callFilter: { mode: 'first', n: 1 } })], 'count', /used up: only the first 1 call/, 'again'],
        ['a value no environment has', [rule('a', { url: '{{env.api}}/orders*' })], 'value', /env\.api|api/, undefined],
        ['a query rule at network level', [rule('a', {}, { type: 'queryparams', dnrRuleId: 5, response: undefined, queryParams: { add: [{ key: 'x', value: '1' }], remove: [] } })], 'network', /Turn on the network log to confirm/, undefined]
    ])('%s', async (name, rules, condition, text, fix) => {
        const send = await setup(rules);
        const answer = await why(send, name === 'another rule first' ? { ...CALL, rule: { id: 'b', name: 'b' } } : CALL);
        const row = name === 'another rule first' ? answer.closest.find((r) => r.ruleId === 'a') : answer.closest[0];
        expect(row).toMatchObject({ ruleId: 'a', condition });
        expect(row.why).toMatch(text);
        expect(row.fix && row.fix.kind).toBe(fix);
    });

    test('a scenario that does not use the rule, and its switch here', async () => {
        const send = await setup([rule('a'), rule('b', { url: '*/x*' })], { spliceTapScenarios: [{ id: 's1', name: 'Expired card', rules: ['b'], answers: {}, environment: '' }] });
        await send({ type: 'useScenario', id: 's1', tabId: 1 });
        const { closest } = await why(send);
        expect(closest[0].why).toBe('The scenario "Expired card" is on and does not use this rule.');
        expect(await send({ type: 'fixRule', tabId: 1, ruleId: 'a', fix: closest[0].fix })).toMatchObject({ success: true });
        expect((await why(send)).closest[0].condition).toBe('later');
    });

    test('a group that is off, and SpliceTap off, and a site on the Never list', async () => {
        const send = await setup([rule('a', {}, { groupId: 'g1' })], { spliceTapGroups: [{ id: 'g1', name: 'Cart', enabled: false }] });
        const { closest } = await why(send);
        expect(closest[0].why).toBe('Its group "Cart" is off.');
        await send({ type: 'fixRule', tabId: 1, ruleId: 'a', fix: closest[0].fix });
        expect((await why(send)).closest[0].condition).toBe('later');
        await send({ type: 'setNever', site: 'shop.in', on: true });
        expect(await why(send)).toMatchObject({ layer: 'never' });
        await send({ type: 'setNever', site: 'shop.in', on: false });
        await send({ type: 'toggleExtension', enabled: false });
        expect(await why(send)).toMatchObject({ layer: 'off' });
    });
});

describe('the offered change makes the next call match', () => {
    const matches = async (send) => (await why(send)).closest.find((r) => r.ruleId === 'a');
    test.each([
        ['method', [rule('a', { method: 'POST' })]],
        ['on', [rule('a', {}, { enabled: false })]],
        ['above', [rule('b'), rule('a')]]
    ])('%s', async (kind, rules) => {
        const send = await setup(rules);
        const row = await matches(send);
        expect(row.fix.kind).toBe(kind);
        expect(await send({ type: 'fixRule', tabId: 1, ruleId: 'a', fix: row.fix })).toMatchObject({ success: true });
        expect((await matches(send)).condition).toBe('later');
    });
});

test('calls that nearly matched a rule', async () => {
    const send = await setup([rule('a', { method: 'POST' })]);
    const { calls } = await send({ type: 'nearMisses', ruleId: 'a', tabId: 1, pageUrl: 'https://www.shop.in/', calls: [{ id: '1', ...CALL }, { id: '2', ...CALL, url: 'https://api.shop.in/users' }, { id: '3', ...CALL, method: 'POST' }] });
    expect(calls.map((c) => [c.id, c.condition])).toEqual([['1', 'method']]);
});

test('600 rules answer in under 200 ms', async () => {
    const send = await setup(Array.from({ length: 600 }, (_, i) => rule('r' + i, { url: `*/api/v${i}/orders*`, not: [{ url: '*x*' }], parts: undefined })));
    const from = Date.now();
    const { closest } = await why(send);
    expect(closest.length).toBe(3);
    expect(Date.now() - from).toBeLessThan(200);
});
