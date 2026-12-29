/** Features 6, 8, 30 and 35: what Chrome's network rules are given (service_worker/dnr.js). */
const D = require('../service_worker/dnr');
const S = require('../src/rule-schema');
const { MATCHING_TABLE } = require('./fixtures/matching-table');
const { createChromeMock } = require('./helpers/chrome-mock');
const { installChrome } = require('./helpers/load-esm');

const headers = (match, extra = {}) => ({
    id: 'h', name: 'H', enabled: true, type: 'headers', dnrRuleId: 1, match: { url: '*', method: '*', ...match },
    headersMod: { request: [{ op: 'set', name: 'X-Env', value: 'qa' }], response: [] }, ...extra
});

/** Chrome's reading of a condition, near enough for the shapes SpliceTap writes. */
function applies(condition, method, url) {
    if (condition.requestMethods && !condition.requestMethods.includes(method.toLowerCase())) return false;
    const flags = condition.isUrlFilterCaseSensitive ? '' : 'i';
    if (condition.regexFilter) return new RegExp(condition.regexFilter, flags).test(url);
    if (!condition.urlFilter) return true;
    let filter = condition.urlFilter;
    const start = filter.startsWith('|');
    const end = filter.endsWith('|') && filter.length > 1;
    filter = filter.slice(start ? 1 : 0, end ? -1 : undefined);
    const source = filter.split('*').map((t) => t.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp((start ? '^' : '') + source + (end ? '$' : ''), flags).test(url);
}

describe('feature 6: exact conditions in the network layer', () => {
    const allowed = MATCHING_TABLE.filter(([, match]) => S.validateRule(headers(match)).errors.length === 0);

    test('what Chrome cannot say is refused at save, with the reason', () => {
        const refused = MATCHING_TABLE.filter((c) => !allowed.includes(c));
        expect(refused.length).toBeGreaterThan(8);
        for (const [name, match] of refused) {
            expect([name, S.validateRule(headers(match)).errors.join(' ')]).toEqual([name, expect.stringMatching(/Chrome applies this kind of rule itself and cannot|can check one/)]);
        }
    });

    test.each(allowed)('%s', (name, match, method, url, wanted) => {
        const dnr = D.ruleToDnr(headers(match));
        expect(applies(dnr.condition, method, url)).toBe(wanted);
        expect(JSON.stringify(dnr)).not.toMatch(/\(\?[=!<]/); // nothing RE2 refuses
    });

    test('a rule stored with conditions Chrome cannot check is not applied wider', () => {
        expect(D.ruleToDnr(headers({ not: [{ url: '*x*' }] }))).toBe(null);
        expect(D.ruleToDnr(headers({ headerRules: [{ name: 'A', op: 'present' }] }))).toBe(null);
        expect(D.ruleToDnr(headers({ parts: { query: [{ name: 'q', op: 'absent' }] } }))).toBe(null);
    });

    test('old rules compile to what they compiled to', () => {
        expect(D.ruleToDnr(headers({ url: '*/api/*', method: 'GET' })).condition).toEqual({
            urlFilter: '*/api/*', isUrlFilterCaseSensitive: false, requestMethods: ['get'], resourceTypes: ['xmlhttprequest', 'other']
        });
    });
});

describe('feature 30: scripts and styles by find and replace in the address', () => {
    const swap = (url, find, to, extra = {}) => ({
        id: 'r', name: 'R', enabled: true, type: 'redirect', appliesTo: 'all', dnrRuleId: 1, match: { url, method: '*' },
        redirect: { replace: [{ find, with: to, ...extra }] }
    });
    const rewritten = (rule, url) => {
        const { condition, action } = D.ruleToDnr(rule);
        const m = new RegExp(condition.regexFilter, 'i').exec(url);
        return m && action.redirect.regexSubstitution.replace(/\\(\d)/g, (w, n) => m[Number(n)]);
    };

    test('one text is swapped, the rest of the address stays', () => {
        const rule = swap('https://cdn.shop.in/*', 'https://cdn.shop.in', 'http://localhost:3000');
        expect(S.validateRule(rule).errors).toEqual([]);
        expect(rewritten(rule, 'https://cdn.shop.in/app/main.js?v=2')).toBe('http://localhost:3000/app/main.js?v=2');
        expect(rewritten(rule, 'https://other.in/app/main.js')).toBe(null);
        expect(rewritten(swap('*', '/v1/', '/v2/'), 'https://a.in/v1/x.css')).toBe('https://a.in/v2/x.css');
        expect(rewritten(swap('main.js', 'main.js', 'main.debug.js'), 'https://a.in/main.js?x')).toBe('https://a.in/main.debug.js?x');
    });

    test('text that is not in the pattern, a regex or two pairs are refused', () => {
        for (const rule of [swap('https://a.in/*', 'zzz', 'b'), swap('*', 'a+', 'b', { regex: true }), swap('/api/*', '/api', '/v2')]) {
            expect(S.validateRule(rule).errors.join()).toMatch(/must be plain text that is part of the URL pattern/);
            expect(D.ruleToDnr(rule)).toBe(null);
        }
    });
});

describe('features 8 and 35: one tab, and sites left alone', () => {
    let restore;
    let mock;
    const setup = (options) => { mock = createChromeMock(options); restore = installChrome(mock.chrome); };
    afterEach(() => { if (restore) restore(); restore = null; });

    test('a tab gets a wall above the browser\'s rules, and its own above that', async () => {
        setup();
        const rules = D.compileSetup([headers({}), { id: 'b', name: 'B', enabled: true, type: 'block', appliesTo: 'all', match: { url: '*ads*', method: '*' } }]);
        expect(await D.syncSessionRules(D.tabSessionRules(7, rules))).toEqual([]);
        const got = mock.getSessionRules();
        expect(got.map((r) => r.action.type)).toEqual(['allow', 'modifyHeaders', 'block']);
        expect(got.every((r) => r.condition.tabIds.join() === '7')).toBe(true);
        expect(got[0].priority).toBeGreaterThan(100000);
        expect(got[1].priority).toBeGreaterThan(got[0].priority);
        expect(got[2].priority).toBeGreaterThan(got[1].priority);
        expect(got[0].condition.resourceTypes).toContain('main_frame'); // Chrome leaves it out when none is named
    });

    test('the same again writes nothing; closing the tab takes them away', async () => {
        setup();
        const wanted = D.tabSessionRules(7, D.compileSetup([headers({})]));
        await D.syncSessionRules(wanted);
        await D.syncSessionRules(wanted);
        expect(mock.calls.updateSessionRules).toBe(1);
        await D.syncSessionRules([]);
        expect(mock.getSessionRules()).toEqual([]);
    });

    test('a rule Chrome refuses is named and the others apply', async () => {
        setup({ refuseRule: (r) => r.action.type === 'modifyHeaders' });
        const refused = await D.syncSessionRules(D.tabSessionRules(7, D.compileSetup([headers({})])));
        expect(refused).toEqual([expect.objectContaining({ id: 'h', name: 'H' })]);
        expect(mock.getSessionRules().map((r) => r.action.type)).toEqual(['allow']);
    });

    test('Never here: one rule above the others, only while something acts', async () => {
        setup();
        await D.syncDnrRules([headers({})], true, [], { never: ['www.shop.in', 'not a host!'] });
        const never = mock.getDynamicRules().find((r) => r.action.type === 'allowAllRequests');
        expect(never.condition).toEqual({ requestDomains: ['www.shop.in'], resourceTypes: ['main_frame'] });
        expect(never.priority).toBeGreaterThan(100000);
        await D.syncDnrRules([], true, [], { never: ['www.shop.in'] });
        expect(mock.getDynamicRules()).toEqual([]);
    });
});
