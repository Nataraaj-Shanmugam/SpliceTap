/**
 * P6-3: "Why not matched?" — the background's explainRequest message, which
 * tries one real request (from the DevTools panel's All requests view)
 * against every rule in force, in one call: which rules match, and the
 * closest of the rest with the condition that failed for each, ranked by how
 * many conditions pass, then by rule order. Bounded as explainMatch (B2-F10).
 *
 * The panel that sends it is covered by tests/e2e/px-devtools-requests.e2e.test.js.
 */

const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/devtools/panel.html' };
const quietConsole = Object.assign({}, console, { log() {}, error() {}, warn() {} });

let restoreChrome = null;
let activeBackground = null;

async function setup(initial = {}) {
    const mock = createChromeMock({ initial });
    restoreChrome = installChrome(mock.chrome);
    const bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quietConsole }).default;
    activeBackground = bg;
    await bg.ready;
    const send = (message, sender = EXTENSION_PAGE) => mock.dispatchMessage(message, sender);
    return { mock, bg, send };
}

afterEach(() => {
    if (activeBackground && activeBackground._trailingFlushTimer) {
        clearTimeout(activeBackground._trailingFlushTimer);
        activeBackground._trailingFlushTimer = null;
    }
    activeBackground = null;
    if (restoreChrome) restoreChrome();
    restoreChrome = null;
});

const mock = (id, match, extra = {}) => ({
    id, name: `Rule ${id}`, type: 'mock', enabled: true,
    match: { method: '*', ...match },
    response: { statusCode: 200, headers: {}, body: { ok: true }, delay: 0, mode: 'static' },
    ...extra
});
const URL_ = 'https://api.test/api/users?page=2';
const explain = (send, extra = {}) => send({ type: 'explainRequest', url: URL_, method: 'GET', ...extra });
const ids = (list) => list.map((r) => r.ruleId);
const failedOf = (result, id) => result.closest.find((r) => r.ruleId === id).failed.map((f) => f.condition);

describe('P6-3: explainRequest — which rules match, and the closest of the rest', () => {
    test('a rule failing on its method and one failing on its URL, each with the condition that failed', async () => {
        const { send } = await setup({
            spliceTapRules: [
                mock('post', { url: '*/api/users*', method: 'POST' }),
                mock('other', { url: '*/api/orders*', method: 'GET' })
            ]
        });
        const result = await explain(send);
        expect(result).toMatchObject({ success: true, url: URL_, considered: 2, matching: [] });
        expect(ids(result.closest)).toEqual(['post', 'other']);
        expect(failedOf(result, 'post')).toEqual(['method']);
        expect(result.closest[0].failed[0].detail).toBe('The rule needs POST, but this request is GET.');
        expect(failedOf(result, 'other')).toEqual(['url']);
        expect(result.closest[1]).toMatchObject({ passed: 2, total: 3, type: 'mock', network: false, ruleName: 'Rule other' });
    });

    test('ranked by how many conditions pass, then by rule order; at most `limit` (3 by default)', async () => {
        const { send } = await setup({
            spliceTapRules: [
                mock('url-and-method', { url: '*/nope*', method: 'POST' }),          // passes 1 (resource type)
                mock('url-only', { url: '*/nope*' }),                               // passes 2
                mock('header', { url: '*/api/users*', headers: { 'X-Mode': 'a' } }), // passes 3 of 4
                mock('url-only-2', { url: '*/also-nope*' }),                        // passes 2, later
                mock('domain', { url: '*/api/users*', pageDomains: ['other.test'] }) // passes 3 of 4, later
            ]
        });
        const result = await explain(send);
        expect(ids(result.closest)).toEqual(['header', 'domain', 'url-only']);
        expect(result.closest.map((r) => r.passed)).toEqual([3, 3, 2]);
        expect(failedOf(result, 'header')).toEqual(['headers']);
        expect(failedOf(result, 'domain')).toEqual(['pageDomains']);

        const five = await explain(send, { limit: 5 });
        expect(ids(five.closest)).toEqual(['header', 'domain', 'url-only', 'url-only-2', 'url-and-method']);
    });

    test('a rule every condition holds for is matching, in stored order, and not a near miss', async () => {
        const { send } = await setup({
            spliceTapRules: [
                mock('miss', { url: '*/nope*' }),
                mock('hit', { url: '*/api/users*', method: 'GET' }),
                { id: 'slow', name: 'Slow', type: 'delay', enabled: true, delayMs: 100, match: { url: '*api.test*', method: '*' } }
            ]
        });
        const result = await explain(send);
        expect(ids(result.matching)).toEqual(['hit', 'slow']);
        expect(result.matching[0]).toMatchObject({ failed: [], network: false });
        expect(ids(result.closest)).toEqual(['miss']);
    });

    test('only rules in force are tried: a rule switched off, or in a group that is off, is left out', async () => {
        const { send } = await setup({
            spliceTapRules: [
                mock('off', { url: '*/api/users*' }, { enabled: false }),
                mock('grouped', { url: '*/api/users*' }, { groupId: 'g1' }),
                mock('on', { url: '*/nope*' })
            ],
            spliceTapGroups: [{ id: 'g1', name: 'Group', enabled: false }]
        });
        const result = await explain(send);
        expect(result.considered).toBe(1);
        expect(result.matching).toEqual([]);
        expect(ids(result.closest)).toEqual(['on']);
    });

    test('GraphQL and payload conditions are judged on the body sent', async () => {
        const { send } = await setup({
            spliceTapRules: [
                mock('gql', { url: '*/graphql*', method: 'POST', graphql: { operationName: 'GetUser' } }),
                mock('payload', { url: '*/graphql*', method: 'POST', payload: { path: 'variables.id', operator: 'equals', value: '7' } })
            ]
        });
        const body = JSON.stringify({ operationName: 'ListUsers', query: 'query ListUsers { users { id } }', variables: { id: 8 } });
        const result = await send({ type: 'explainRequest', url: 'https://api.test/graphql', method: 'POST', body });
        expect(failedOf(result, 'gql')).toEqual(['graphql']);
        expect(result.closest.find((r) => r.ruleId === 'gql').failed[0].detail).toMatch(/"ListUsers", not "GetUser"/);
        expect(failedOf(result, 'payload')).toEqual(['payload']);

        const none = await send({ type: 'explainRequest', url: 'https://api.test/graphql', method: 'POST' });
        expect(none.closest.find((r) => r.ruleId === 'gql').failed[0].detail).toMatch(/No request body was given/);
    });

    test('a header or query rule whose conditions hold is a near miss: "network-layer rule: applied by Chrome"', async () => {
        const { send } = await setup({
            spliceTapRules: [
                {
                    id: 'hdr', name: 'Add header', type: 'headers', enabled: true, dnrRuleId: 1,
                    match: { url: '*/api/users*', method: '*' },
                    headersMod: { request: [{ op: 'set', name: 'X-A', value: '1' }] }
                },
                {
                    id: 'qp', name: 'Add flag', type: 'queryparams', enabled: true, dnrRuleId: 2,
                    match: { url: '*/nope*', method: '*' },
                    queryParams: { add: [{ key: 'flag', value: 'on' }], remove: [] }
                }
            ]
        });
        const result = await explain(send);
        expect(result.matching).toEqual([]);
        const hdr = result.closest.find((r) => r.ruleId === 'hdr');
        expect(hdr).toMatchObject({ network: true });
        expect(hdr.failed).toHaveLength(1);
        expect(hdr.failed[0].condition).toBe('network');
        expect(hdr.failed[0].detail).toMatch(/^Network-layer rule: applied by Chrome/);
        expect(hdr.failed[0].detail).toMatch(/its headers/);
        // A network rule that fails a real condition says that condition, not the note.
        expect(failedOf(result, 'qp')).toEqual(['url']);
        expect(ids(result.closest)).toEqual(['hdr', 'qp']);
    });

    test.each([
        [{ mode: 'first', n: 1 }, /only to the first matching call on each page load/],
        [{ mode: 'first', n: 3 }, /only to the first 3 matching calls/],
        [{ mode: 'after', n: 2 }, /skips the first 2 matching calls/],
        [{ mode: 'every', n: 3 }, /every 3rd matching call/]
    ])('a rule with call filter %j whose other conditions hold is a near miss on its call filter', async (callFilter, detail) => {
        const { send } = await setup({ spliceTapRules: [mock('cf', { url: '*/api/users*', callFilter })] });
        const result = await explain(send);
        expect(result.matching).toEqual([]);
        expect(result.closest[0].failed).toEqual([{ condition: 'callFilter', detail: expect.stringMatching(detail) }]);
    });

    test('the resource type decides: a mock never answers a script, an all-request block does', async () => {
        const { send } = await setup({
            spliceTapRules: [
                mock('m', { url: '*/app.js*' }),
                { id: 'b', name: 'Block script', type: 'block', enabled: true, appliesTo: 'all', dnrRuleId: 3, match: { url: '*/app.js*', method: '*' } }
            ]
        });
        const result = await send({ type: 'explainRequest', url: 'https://cdn.test/app.js', method: 'GET', resourceType: 'script' });
        expect(failedOf(result, 'm')).toEqual(['resourceTypes']);
        expect(failedOf(result, 'b')).toEqual(['network']);
    });

    test('a page domain is judged against the page named, else the request\'s own host', async () => {
        const { send } = await setup({ spliceTapRules: [mock('d', { url: '*/api/users*', pageDomains: ['app.test'] })] });
        expect(ids((await explain(send, { pageUrl: 'https://www.app.test/home' })).matching)).toEqual(['d']);
        expect(failedOf(await explain(send), 'd')).toEqual(['pageDomains']);
    });

    test('request headers take part, in any letter case', async () => {
        const { send } = await setup({ spliceTapRules: [mock('h', { url: '*/api/users*', headers: { 'X-Tenant': 'blue' } })] });
        expect(ids((await explain(send, { headers: { 'x-tenant': 'light-blue' } })).matching)).toEqual(['h']);
        expect(failedOf(await explain(send, { headers: { 'x-tenant': 'red' } }), 'h')).toEqual(['headers']);
    });

    test('with no rules in force, nothing matches and nothing is close', async () => {
        const { send } = await setup();
        expect(await explain(send)).toEqual({ success: true, url: URL_, considered: 0, matching: [], closest: [] });
    });
});

describe('P6-3: explainRequest — who may ask, and the bounds on what it takes', () => {
    test('an extension page may; a content script may not (PER-6)', async () => {
        const { send } = await setup({ spliceTapRules: [mock('m', { url: '*/api/*' })] });
        expect((await explain(send)).success).toBe(true);
        const refused = await send({ type: 'explainRequest', url: URL_ }, { tab: { id: 1 }, frameId: 0, url: 'https://a.test/' });
        expect(refused).toEqual({ success: false, error: 'This request is not available to web pages' });
    });

    test.each([
        ['no URL', {}, /URL must be text of 1 to 4096/],
        ['an empty URL', { url: '  ' }, /URL must be text/],
        ['a URL that is not text', { url: 7 }, /URL must be text/],
        ['a URL over 4096 characters', { url: 'https://a.test/' + 'x'.repeat(4096) }, /4096/],
        ['a relative URL', { url: '/api/users' }, /full URL/],
        ['a method that is not text', { url: URL_, method: 5 }, /method must be text/],
        ['a method over 16 characters', { url: URL_, method: 'X'.repeat(17) }, /at most 16/],
        ['headers as a list', { url: URL_, headers: [['a', 'b']] }, /headers must be an object/],
        ['more than 100 headers', { url: URL_, headers: Object.fromEntries(Array.from({ length: 101 }, (_, i) => ['h' + i, 'v'])) }, /At most 100 headers/],
        ['a header value over 8192 characters', { url: URL_, headers: { a: 'x'.repeat(8193) } }, /at most 8192/],
        ['a header name over 256 characters', { url: URL_, headers: { ['n'.repeat(257)]: 'v' } }, /at most 256/],
        ['a header value that is not text', { url: URL_, headers: { a: 1 } }, /text value/],
        ['a body that is not text', { url: URL_, body: { a: 1 } }, /body must be text/],
        ['a body over 1 MiB', { url: URL_, body: 'x'.repeat(1024 * 1024 + 1) }, /too large/],
        ['an unknown resource type', { url: URL_, resourceType: 'xhr' }, /Unknown resource type/],
        ['a limit of 0', { url: URL_, limit: 0 }, /1 to 10/],
        ['a limit of 11', { url: URL_, limit: 11 }, /1 to 10/],
        ['a fractional limit', { url: URL_, limit: 2.5 }, /1 to 10/]
    ])('refuses %s', async (_label, fields, error) => {
        const { send } = await setup({ spliceTapRules: [mock('m', { url: '*/api/*' })] });
        const result = await send({ type: 'explainRequest', ...fields });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(error);
    });

    test('accepts the bounds themselves', async () => {
        const { send } = await setup({ spliceTapRules: [mock('m', { url: '*/api/*' })] });
        const headers = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['h' + i, 'v'.repeat(8192)]));
        const result = await send({
            type: 'explainRequest', url: 'https://a.test/api/' + 'x'.repeat(4096 - 'https://a.test/api/'.length),
            method: 'X'.repeat(16), headers, body: 'x'.repeat(1024 * 1024), limit: 10, resourceType: 'fetch-xhr',
            pageUrl: 'https://p.test/' + 'y'.repeat(10000)
        });
        expect(result.success).toBe(true);
    });

    test('never changes a rule or the log', async () => {
        const { send, bg } = await setup({ spliceTapRules: [mock('m', { url: '*/api/*' })] });
        const before = JSON.stringify(bg.rules);
        await explain(send, { body: '{"a":1}', headers: { a: 'b' } });
        expect(JSON.stringify(bg.rules)).toBe(before);
        expect(bg.interceptionLog).toEqual([]);
    });
});
