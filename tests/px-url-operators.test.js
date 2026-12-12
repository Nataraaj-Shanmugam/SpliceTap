/**
 * P6-5: URL operators. `match.urlKey` (url | host | path) says what part of
 * the request URL `match.url` is compared with, `match.urlOperator` (auto |
 * equals | contains | wildcard | regex) how, and `match.caseSensitive`
 * whether case matters. Absent, all three mean what a rule always meant.
 *
 * Covers the matcher (every key x operator x case, the canonical form, the
 * page's relative spelling), the declarativeNetRequest compilation (checked
 * against a model of Chrome's matching, URL by URL, for every combination it
 * can express), the schema's refusals, Try a URL's explanation, the ReDoS
 * verdicts, the relay's answer, and the Requestly importer's mapping.
 */

const path = require('path');
const M = require('../src/matcher.js');
const S = require('../src/rule-schema.js');
const dnr = require('../service_worker/dnr.js');
const { createRuleOracle } = require('../src/rule-oracle.js');
const requestly = require('../src/importers/requestly.js');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const cond = (url, urlKey, urlOperator, caseSensitive) => {
    const match = { url };
    if (urlKey !== undefined) match.urlKey = urlKey;
    if (urlOperator !== undefined) match.urlOperator = urlOperator;
    if (caseSensitive !== undefined) match.caseSensitive = caseSensitive;
    return match;
};
const hit = (url, match) => M.matchUrlCondition(url, match);

// ---- the matcher -----------------------------------------------------------------

describe('P6-5 matcher: key x operator x case', () => {
    const URL_ = 'https://api.example.com:8443/V1/Users?q=Big';
    // [key, operator, pattern, matches case-insensitively, matches case-sensitively]
    const table = [
        ['url', 'equals', 'https://api.example.com:8443/V1/Users?q=Big', true, true],
        ['url', 'equals', 'https://api.example.com:8443/v1/users?q=big', true, false],
        ['url', 'equals', 'https://api.example.com:8443/V1/Users', false, false], // the query is part of the URL
        ['url', 'contains', '/v1/users', true, false],
        ['url', 'contains', '/V1/Users?q=B', true, true],
        ['url', 'contains', 'example.org', false, false],
        ['url', 'wildcard', 'https://*.example.com:8443/v1/*', true, false],
        ['url', 'wildcard', 'https://*.example.com:8443/V1/*', true, true],
        ['url', 'wildcard', '*/V1/Users', false, false], // a wildcard covers the whole URL
        ['url', 'regex', '^https://api\\.example\\.com:8443/v\\d+/', true, false],
        ['url', 'regex', '^https://api\\.example\\.com:8443/V\\d+/', true, true],
        ['host', 'equals', 'api.example.com', true, true], // the port is not part of the host
        ['host', 'equals', 'example.com', false, false], // equals is never a subdomain
        ['host', 'contains', 'example', true, true],
        ['host', 'contains', '8443', false, false],
        ['host', 'wildcard', '*.example.com', true, true],
        ['host', 'wildcard', 'api.*', true, true],
        ['host', 'wildcard', '*.example', false, false],
        ['host', 'regex', '^api\\.example\\.com$', true, true],
        ['path', 'equals', '/V1/Users', true, true], // the query is not part of the path
        ['path', 'equals', '/v1/users', true, false],
        ['path', 'contains', 'users', true, false],
        ['path', 'contains', 'q=Big', false, false],
        ['path', 'wildcard', '/v1/*', true, false],
        ['path', 'wildcard', '/*/Users', true, true],
        ['path', 'regex', '^/v\\d+/users$', true, false],
        ['path', 'regex', '^/V\\d+/Users$', true, true]
    ];
    test.each(table)('%s %s %p', (key, operator, pattern, insensitive, sensitive) => {
        expect(hit(URL_, cond(pattern, key, operator))).toBe(insensitive);
        expect(hit(URL_, cond(pattern, key, operator, false))).toBe(insensitive);
        expect(hit(URL_, cond(pattern, key, operator, true))).toBe(sensitive);
    });

    test('Auto keeps today\'s inference, on any key', () => {
        expect(hit(URL_, cond('*/v1/*'))).toBe(true);
        expect(hit(URL_, cond('/\\/v\\d+\\//'))).toBe(true);
        expect(hit(URL_, cond('users'))).toBe(true);
        expect(hit(URL_, cond('*.example.com', 'host'))).toBe(true); // a wildcard on the host
        expect(hit(URL_, cond('/^api\\./', 'host'))).toBe(true); // a /regex/ on the host
        expect(hit(URL_, cond('example', 'host'))).toBe(true); // contains
        expect(hit(URL_, cond('/^\\/V1\\//', 'path', 'auto', true))).toBe(true);
        expect(hit(URL_, cond('/^\\/v1\\//', 'path', 'auto', true))).toBe(false);
    });

    test('an explicit operator takes the pattern literally', () => {
        // * is a character for equals and contains, and a regex has no slashes around it.
        expect(hit('https://x.test/a*b', cond('a*b', 'url', 'contains'))).toBe(true);
        expect(hit('https://x.test/aXb', cond('a*b', 'url', 'contains'))).toBe(false);
        expect(hit('https://x.test/a*b', cond('https://x.test/a*b', 'url', 'equals'))).toBe(true);
        expect(hit('https://x.test/aXb', cond('https://x.test/a*b', 'url', 'equals'))).toBe(false);
        expect(hit('https://x.test/v2', cond('/v\\d/', 'url', 'regex'))).toBe(false);
        expect(hit('https://x.test/v2', cond('v\\d', 'url', 'regex'))).toBe(true);
        // A wildcard without * is the whole text exactly.
        expect(hit('https://x.test/a', cond('https://x.test/a', 'url', 'wildcard'))).toBe(true);
        expect(hit('https://x.test/ab', cond('https://x.test/a', 'url', 'wildcard'))).toBe(false);
    });

    test('the defaults, spelled out, are the same rule', () => {
        const urls = ['https://a.test/api/x', 'https://a.test/API/X?y=1', '/api/x', 'https://b.test/other'];
        for (const pattern of ['*/api/*', '/\\/api\\//', 'api', '*']) {
            for (const url of urls) {
                expect([pattern, url, hit(url, cond(pattern, 'url', 'auto', false))]).toEqual([pattern, url, M.matchUrl(url, pattern)]);
            }
        }
    });

    describe('the canonical form', () => {
        test('a non-ASCII path is compared percent-encoded, however it was typed', () => {
            const url = 'https://a.test/S%C3%A3o/x';
            expect(hit(url, cond('/São/x', 'path', 'equals'))).toBe(true);
            expect(hit(url, cond('/S%C3%A3o/x', 'path', 'equals'))).toBe(true);
            expect(hit(url, cond('/s%c3%a3o/x', 'path', 'equals'))).toBe(true);
            expect(hit(url, cond('são', 'path', 'contains'))).toBe(true);
            // Case-sensitive: the letters count, the hex digits of an escape do not.
            expect(hit(url, cond('/S%c3%a3o/x', 'path', 'equals', true))).toBe(true);
            expect(hit(url, cond('/são/x', 'path', 'equals', true))).toBe(false);
            expect(hit(url, cond('https://a.test/São/x', 'url', 'equals', true))).toBe(true);
        });
        test('an IDN host is compared in its punycode form, however it was typed', () => {
            const url = 'https://xn--bcher-kva.de/x';
            expect(hit(url, cond('bücher.de', 'host', 'equals'))).toBe(true);
            expect(hit(url, cond('xn--bcher-kva.de', 'host', 'equals'))).toBe(true);
            expect(hit(url, cond('BÜCHER.de', 'host', 'equals', true))).toBe(true); // a host has no case
            expect(hit(url, cond('*.de', 'host', 'wildcard'))).toBe(true);
            expect(hit(url, cond('https://bücher.de/x', 'url', 'equals'))).toBe(true);
        });
        test('the host has no port, no user info; an IPv6 host keeps its brackets', () => {
            expect(hit('http://user:pw@a.test:8080/x', cond('a.test', 'host', 'equals'))).toBe(true);
            expect(hit('http://[::1]:8080/x', cond('[::1]', 'host', 'equals'))).toBe(true);
            expect(hit('http://127.0.0.1:8080/x', cond('127.0.0.1', 'host', 'equals'))).toBe(true);
        });
        test('the path of an origin with no path is "/"', () => {
            expect(hit('https://a.test', cond('/', 'path', 'equals'))).toBe(true);
            expect(hit('https://a.test/?x=1', cond('/', 'path', 'equals'))).toBe(true);
            expect(hit('https://a.test/a', cond('/', 'path', 'equals'))).toBe(false);
        });
        test('a URL as the page wrote it (relative) has a path and no host', () => {
            expect(hit('/api/x?y=1', cond('/api/x', 'path', 'equals'))).toBe(true);
            expect(hit('/api/x?y=1', cond('/api/x?y=1', 'url', 'equals'))).toBe(true);
            expect(hit('/api/x?y=1', cond('api', 'host', 'contains'))).toBe(false);
        });
    });

    test('a rule matches the page\'s relative spelling too, for path and url conditions (PER-8)', () => {
        const rules = (match) => [{ id: 'r', enabled: true, type: 'mock', match: { method: '*', ...match }, response: { statusCode: 200, body: {} } }];
        const request = { url: 'https://a.test/api/x?y=1', altUrl: '/api/x?y=1', method: 'GET' };
        expect(M.findMatchingRule(rules(cond('/api/x', 'path', 'equals')), request)).not.toBeNull();
        expect(M.findMatchingRule(rules(cond('/api/x?y=1', 'url', 'equals')), request)).not.toBeNull();
        expect(M.findMatchingRule(rules(cond('a.test', 'host', 'equals')), request)).not.toBeNull();
        expect(M.findMatchingRule(rules(cond('b.test', 'host', 'equals')), request)).toBeNull();
        expect(M.findMatchingRule(rules(cond('/API/x', 'path', 'equals', true)), request)).toBeNull();
    });

    test('a regex that would backtrack catastrophically never runs, under any key', () => {
        for (const key of ['url', 'host', 'path']) {
            expect(hit('https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.test/aaaaaaaaaaaaaaaaaaaaaaaa!', cond('(a|a)+$', key, 'regex'))).toBe(false);
        }
    });

    test('a redirect takes $1-$9 from a Regex operator on the host or path', () => {
        const rule = (match, destination) => ({ type: 'redirect', match, redirect: { destination } });
        expect(M.resolveRedirect(rule(cond('^/u/(\\d+)$', 'path', 'regex'), 'https://x.test/users/$1'), 'https://a.test/u/42?z=1').url)
            .toBe('https://x.test/users/42');
        expect(M.resolveRedirect(rule(cond('^([a-z]+)\\.a\\.test$', 'host', 'regex'), 'https://x.test/$1'), 'https://api.a.test/').url)
            .toBe('https://x.test/api');
        // The capture keeps the URL's own case, though matching ignores it.
        expect(M.resolveRedirect(rule(cond('/(V\\d)/', 'url', 'regex'), 'https://x.test/$1'), 'https://a.test/v2/').url)
            .toBe('https://x.test/v2');
        // An equals or contains has no groups: the destination is used as written.
        expect(M.resolveRedirect(rule(cond('/u/', 'path', 'contains'), 'https://x.test/'), 'https://a.test/u/').url).toBe('https://x.test/');
    });

    test('every regex a rule runs gets a ReDoS verdict key', () => {
        expect(M.ruleRegexKeys({ match: cond('/a+/') })).toEqual(['/a+/']);
        expect(M.ruleRegexKeys({ match: cond('^/v\\d+', 'path', 'regex') })).toEqual(['/^/v\\d+/']);
        expect(M.ruleRegexKeys({ match: cond('*/a/*') })).toEqual([]);
        expect(M.ruleRegexKeys({ match: cond('a', 'host', 'contains') })).toEqual([]);
        // A refused verdict is obeyed for an operator regex too (RA-7).
        // (Before its first use: as for a /regex/, a compiled pattern stays cached.)
        M.setRegexVerdicts({ '/^/px65-refused$/': false });
        try {
            expect(hit('https://a.test/px65-refused', cond('^/px65-refused$', 'path', 'regex'))).toBe(false);
            expect(hit('https://a.test/px65-allowed', cond('^/px65-allowed$', 'path', 'regex'))).toBe(true);
        } finally {
            M.setRegexVerdicts({});
        }
    });
});

// ---- explain ------------------------------------------------------------------

describe('P6-5 explainRuleMatch: the URL check names the key and operator', () => {
    const urlCheck = (match, url, extra) => M.explainRuleMatch({ type: 'mock', match: { method: '*', ...match } }, { url, ...extra }).checks[0];
    test('pass and fail sentences', () => {
        expect(urlCheck(cond('api.example.com', 'host', 'equals'), 'https://api.example.com/x')).toEqual({
            condition: 'url', ok: true, detail: 'The host "api.example.com" equals "api.example.com".'
        });
        expect(urlCheck(cond('example.org', 'host', 'equals'), 'https://example.com/x')).toEqual({
            condition: 'url', ok: false, detail: 'The host "example.com" does not equal "example.org".'
        });
        expect(urlCheck(cond('/v1/', 'path', 'contains', true), 'https://a.test/V1/x')).toEqual({
            condition: 'url', ok: false, detail: 'The path "/V1/x" does not contain "/v1/" (case-sensitive).'
        });
    });
    test('every operator has its own words; Auto speaks as the operator it reads', () => {
        const details = ['equals', 'contains', 'wildcard', 'regex'].map((op) => urlCheck(cond('/a', 'path', op), 'https://a.test/a').detail);
        expect(details).toEqual([
            'The path "/a" equals "/a".',
            'The path "/a" contains "/a".',
            'The path "/a" matches the wildcard pattern "/a".',
            'The path "/a" matches the regular expression /a.'
        ]);
        expect(urlCheck(cond('/a', 'path', 'auto'), 'https://a.test/a').detail).toBe('The path "/a" contains "/a".');
    });
    test('the default condition keeps its old wording', () => {
        const old = urlCheck(cond('*/a*'), 'https://a.test/a');
        expect(old).toEqual(urlCheck({ url: '*/a*' }, 'https://a.test/a'));
        expect(old.ok).toBe(true);
    });
    test('the page\'s relative spelling is named when it is what matched', () => {
        const check = urlCheck(cond('/api/x', 'url', 'equals'), 'https://a.test/api/x', { rawUrl: '/api/x' });
        expect(check.ok).toBe(true);
        expect(check.detail).toMatch(/As the page writes it/);
    });
});

// ---- declarativeNetRequest ------------------------------------------------------

// A model of Chrome's matching for the conditions dnr.js emits: urlFilter with
// '|' anchors and '*', regexFilter, isUrlFilterCaseSensitive for both, and
// requestDomains (the host or a subdomain of it).
function urlFilterMatches(filter, url, caseSensitive) {
    let body = filter;
    const start = body.startsWith('|');
    const end = body.endsWith('|') && body.length > 1;
    if (start) body = body.slice(1);
    if (end) body = body.slice(0, -1);
    expect(body).not.toMatch(/[|^]/);
    const source = body.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp((start ? '^' : '') + source + (end ? '$' : ''), caseSensitive ? '' : 'i').test(url);
}
function chromeMatches(condition, url) {
    const cs = condition.isUrlFilterCaseSensitive === true;
    if (condition.requestDomains) {
        const host = new URL(url).hostname;
        if (!condition.requestDomains.some((d) => host === d || host.endsWith('.' + d))) return false;
    }
    if (condition.regexFilter !== undefined) return new RegExp(condition.regexFilter, cs ? '' : 'i').test(url);
    if (condition.urlFilter !== undefined) return urlFilterMatches(condition.urlFilter, url, cs);
    return true;
}
const headersRule = (match) => ({
    id: 'h', name: 'h', type: 'headers', enabled: true, dnrRuleId: 7,
    match: { method: '*', ...match },
    headersMod: { request: [{ op: 'set', name: 'X-A', value: '1' }] }
});
const compiled = (match) => dnr.ruleToDnr(headersRule(match), 0);

describe('P6-5 declarativeNetRequest: what Chrome is given matches what the page matches', () => {
    const urls = [
        'https://api.example.com/v1/users?page=2',
        'https://api.example.com:8443/V1/Users?q=Big',
        'https://sub.api.example.com/v1/users',
        'https://example.com/',
        'http://example.com/v1/users/',
        'https://other.test/api.example.com/v1/users',
        'https://other.test/x?next=https://api.example.com/v1/users',
        'https://xn--bcher-kva.de/S%C3%A3o',
        'http://127.0.0.1:8080/echo?x=1',
        'https://a.test/a*b|c^d'
    ];
    const combos = [
        ['url', 'equals', 'https://api.example.com/v1/users?page=2'],
        ['url', 'equals', 'http://127.0.0.1:8080/echo?x=1'],
        ['url', 'equals', 'https://a.test/a*b|c^d'],
        ['url', 'equals', '/v1/users?page=2'],
        ['url', 'contains', '/v1/users'],
        ['url', 'contains', 'a*b|c^d'],
        ['url', 'contains', 'S%C3%A3o'],
        ['url', 'wildcard', 'https://*.example.com/*'],
        ['url', 'wildcard', '*/V1/*'],
        ['url', 'wildcard', '/v1/*'],
        ['url', 'regex', '^https://[^/]+/v\\d+/'],
        ['host', 'equals', 'api.example.com'],
        ['host', 'equals', 'example.com'],
        ['host', 'equals', 'bücher.de'],
        ['host', 'equals', '127.0.0.1'],
        ['host', 'contains', 'example'],
        ['host', 'contains', 'api.example'],
        ['host', 'wildcard', '*.example.com'],
        ['host', 'wildcard', '*.api.*'],
        ['host', 'auto', '*.example.com'],
        ['host', 'auto', 'example'],
        ['path', 'equals', '/v1/users'],
        ['path', 'equals', '/'],
        ['path', 'equals', '/São'],
        ['path', 'contains', 'users'],
        ['path', 'contains', 'next='],
        ['path', 'wildcard', '/v1/*'],
        ['path', 'wildcard', '*/users'],
        ['path', 'auto', '/v1/*']
    ];
    const rows = [];
    for (const [key, operator, pattern] of combos) {
        rows.push([key, operator, pattern, false], [key, operator, pattern, true]);
    }
    test.each(rows)('%s %s %p (case-sensitive: %p)', (key, operator, pattern, caseSensitive) => {
        const match = cond(pattern, key, operator, caseSensitive);
        expect(S.validateRule(headersRule(match))).toEqual({ valid: true, errors: [] });
        const { condition } = compiled(match);
        expect(condition.isUrlFilterCaseSensitive).toBe(caseSensitive);
        // PER-21: a URL pattern starting with / is anchored at the path, as
        // the page matches a same-site call it writes relative.
        const relative = (url) => url.replace(/^[a-z]+:\/\/[^/?#]*/i, '');
        const pageMatches = (url) => hit(url, match) || (key === 'url' && pattern.startsWith('/') && hit(relative(url), match));
        for (const url of urls) {
            expect([url, chromeMatches(condition, url)]).toEqual([url, pageMatches(url)]);
        }
    });

    test('host equals is that host exactly: an anchored regexFilter, requestDomains only to narrow', () => {
        const { condition } = compiled(cond('api.example.com', 'host', 'equals'));
        expect(condition.requestDomains).toEqual(['api.example.com']);
        expect(typeof condition.regexFilter).toBe('string');
        expect(condition.regexFilter.startsWith('^')).toBe(true);
        expect(chromeMatches(condition, 'https://sub.api.example.com/')).toBe(false);
        // An IP address is not a domain name: no requestDomains.
        expect(compiled(cond('127.0.0.1', 'host', 'equals')).condition).not.toHaveProperty('requestDomains');
        // A non-ASCII host is given to Chrome in its punycode form.
        expect(compiled(cond('bücher.de', 'host', 'equals')).condition.requestDomains).toEqual(['xn--bcher-kva.de']);
    });

    test('a URL Regex is passed on as a regexFilter, with the rule\'s case', () => {
        expect(compiled(cond('^https://a\\.test/V\\d', 'url', 'regex', true)).condition)
            .toMatchObject({ regexFilter: '^https://a\\.test/V\\d', isUrlFilterCaseSensitive: true });
    });

    test('existing rules compile exactly as before', () => {
        for (const pattern of ['*/api/*', 'api.example.com', '/\\/v\\d+\\//', '/api/*', '*://*.example.com/*']) {
            const before = dnr.ruleToDnr(headersRule({ url: pattern }), 0);
            const spelled = dnr.ruleToDnr(headersRule(cond(pattern, 'url', 'auto', false)), 0);
            expect(spelled).toEqual(before);
            expect(before.condition.isUrlFilterCaseSensitive).toBe(false);
        }
    });

    test('a host or path regex is not compiled (the schema refuses it for a network rule)', () => {
        expect(compiled(cond('^api', 'host', 'regex'))).toBeNull();
        expect(compiled(cond('^/v1', 'path', 'regex'))).toBeNull();
        expect(compiled(cond('/^api/', 'host'))).toBeNull();
    });

    test('an all-request block rule uses the same condition', () => {
        const rule = { id: 'b', name: 'b', type: 'block', enabled: true, appliesTo: 'all', dnrRuleId: 9, match: { method: '*', ...cond('ads.test', 'host', 'equals') } };
        expect(S.validateRule(rule).valid).toBe(true);
        const out = dnr.ruleToDnr(rule, 0);
        expect(out.condition.requestDomains).toEqual(['ads.test']);
        expect(chromeMatches(out.condition, 'https://ads.test/pixel.gif')).toBe(true);
        expect(chromeMatches(out.condition, 'https://cdn.ads.test/pixel.gif')).toBe(false);
    });
});

// ---- the schema -----------------------------------------------------------------

describe('P6-5 schema', () => {
    const mock = (match) => ({ id: 'm', name: 'm', enabled: true, type: 'mock', match: { method: '*', ...match }, response: { statusCode: 200, body: {} } });
    const errorsOf = (rule) => S.validateRule(rule).errors;

    test('the new fields are optional, and every combination is valid on an in-page rule', () => {
        for (const key of [undefined, 'url', 'host', 'path']) {
            for (const operator of [undefined, 'auto', 'equals', 'contains', 'wildcard', 'regex']) {
                for (const caseSensitive of [undefined, false, true]) {
                    const pattern = key === 'path' ? '/api' : 'api';
                    expect([key, operator, caseSensitive, errorsOf(mock(cond(pattern, key, operator, caseSensitive)))]).toEqual([key, operator, caseSensitive, []]);
                }
            }
        }
    });

    test('a bad value is refused, naming the field', () => {
        expect(errorsOf(mock({ url: 'x', urlKey: 'domain' }))).toEqual(['URL key must be "url", "host" or "path", not "domain"']);
        expect(errorsOf(mock({ url: 'x', urlOperator: 'startsWith' }))).toEqual(['URL operator must be "auto", "equals", "contains", "wildcard" or "regex", not "startsWith"']);
        expect(errorsOf(mock({ url: 'x', caseSensitive: 'yes' }))).toEqual(['Case sensitive ("caseSensitive") must be true or false']);
    });

    test('a pattern its key can never match is refused with the reason', () => {
        expect(errorsOf(mock(cond('a.test:8080', 'host', 'equals')))[0]).toMatch(/^Invalid URL pattern: The host is compared without its port/);
        expect(errorsOf(mock(cond('a.test/x', 'host', 'contains')))[0]).toMatch(/^Invalid URL pattern: A host never contains "\/"/);
        expect(errorsOf(mock(cond('/a?b=1', 'path', 'equals')))[0]).toMatch(/^Invalid URL pattern: A path never contains "\?" or "#"/);
        // An IPv6 host keeps its colons.
        expect(errorsOf(mock(cond('[::1]', 'host', 'equals')))).toEqual([]);
    });

    test('a Regex operator pattern is checked as a regex, with the rule\'s case', () => {
        expect(errorsOf(mock(cond('(a', 'url', 'regex')))).toEqual(['Invalid URL pattern: Invalid regex "(a": Unterminated group']);
        expect(errorsOf(mock(cond('(a|a)+$', 'path', 'regex')))[0]).toMatch(/backtrack catastrophically/);
        // Slashes around it are text to match: allowed, with a warning.
        const verdict = S.validateRule(mock(cond('/a/', 'url', 'regex')));
        expect(verdict.valid).toBe(true);
        expect(verdict.warnings[0]).toMatch(/^URL pattern: with the Regex operator the pattern is the regular expression itself/);
    });

    test('a /regex/ with flags points at Case sensitive', () => {
        expect(errorsOf(mock(cond('/a+b/i', 'url', 'auto', true)))[0]).toMatch(/use the Case sensitive option instead/);
        // The old message is unchanged for an old rule.
        expect(errorsOf(mock({ url: '/a+b/i' }))[0]).toMatch(/matching is already case-insensitive/);
    });

    test('what Chrome\'s network layer cannot express is refused, saying why', () => {
        const hdr = (match) => headersRule(match);
        expect(errorsOf(hdr(cond('^api', 'host', 'regex')))[0]).toMatch(/^URL pattern: Chrome's network rules run a regular expression on the whole URL, so a regular expression on the host alone cannot be used for header and query-parameter rules/);
        expect(errorsOf(hdr(cond('/^\\/v1/', 'path')))[0]).toMatch(/regular expression on the path alone/);
        expect(errorsOf(hdr(cond('api/x', 'path', 'equals')))[0]).toMatch(/whose path always starts with "\/", so the path "api\/x" never matches/);
        expect(errorsOf(hdr(cond('api/*', 'path', 'wildcard')))[0]).toMatch(/never matches/);
        // A contains can be anywhere in the path.
        expect(errorsOf(hdr(cond('api/x', 'path', 'contains')))).toEqual([]);
        const all = { id: 'b', name: 'b', enabled: true, type: 'block', appliesTo: 'all', match: { method: '*', ...cond('^api', 'host', 'regex') } };
        expect(errorsOf(all)[0]).toMatch(/rules that apply to all requests \(untick "all requests" to keep it for fetch and XHR\)/);
        // The same rule in the page is fine.
        expect(errorsOf({ ...all, appliesTo: 'page' })).toEqual([]);
    });

    test('RB-1 and RB-2 hold for a URL Regex operator as for a /regex/', () => {
        expect(errorsOf(headersRule(cond('^/api', 'url', 'regex')))[0]).toMatch(/a regular expression starting with \^\/ never matches/);
        expect(errorsOf(headersRule(cond('São', 'url', 'regex')))[0]).toMatch(/can only contain plain ASCII characters/);
        expect(S.validateRule(mock(cond('São', 'url', 'regex'))).warnings[0]).toMatch(/spells non-ASCII text/);
    });

    test('$1-$9 in a redirect destination work with any Regex operator', () => {
        const redirect = (match, destination) => ({ id: 'r', name: 'r', enabled: true, type: 'redirect', match: { method: '*', ...match }, redirect: { destination } });
        expect(errorsOf(redirect(cond('^/u/(\\d+)', 'path', 'regex'), 'https://x.test/$1'))).toEqual([]);
        expect(errorsOf(redirect(cond('/u/', 'path', 'contains'), 'https://x.test/$1'))[0]).toMatch(/only work with a \/regex\/ URL pattern \(or the Regex operator\)/);
    });
});

// ---- the relay's answer -----------------------------------------------------------

describe('P6-5 relay: a keyed redirect carries its target', () => {
    const redirect = (match, destination) => ({ id: 'rd', name: 'rd', enabled: true, type: 'redirect', match: { method: '*', ...match }, redirect: { destination } });
    test('the target is worked out with the key\'s regex', () => {
        const oracle = createRuleOracle(M, { pageHost: 'a.test' });
        oracle.setRules([redirect(cond('^/u/(\\d+)$', 'path', 'regex'), 'https://x.test/users/$1')]);
        const rule = oracle.answer({ kind: 'match', url: 'https://a.test/u/7', altUrl: '/u/7', method: 'GET' });
        expect(rule).toMatchObject({ id: 'rd', redirectTo: 'https://x.test/users/7' });
    });
    test('a path Equals pattern that looks like /regex/ is not read as one by the page', () => {
        const oracle = createRuleOracle(M, { pageHost: 'a.test' });
        oracle.setRules([redirect(cond('/api/', 'path', 'equals'), 'https://x.test/$1')]);
        expect(oracle.answer({ kind: 'match', url: 'https://a.test/api/', method: 'GET' })).toMatchObject({ redirectTo: 'https://x.test/$1' });
    });
    test('an old rule is answered as before (the page works it out)', () => {
        const oracle = createRuleOracle(M, { pageHost: 'a.test' });
        oracle.setRules([redirect({ url: '/\\/u\\/(\\d+)/' }, 'https://x.test/$1')]);
        const rule = oracle.answer({ kind: 'match', url: 'https://a.test/u/7', method: 'GET' });
        expect(rule).not.toHaveProperty('redirectTo');
        expect(rule.regexSafe).toBe(true);
    });
    test('conditions ahead are judged with the key and operator', () => {
        const oracle = createRuleOracle(M, { pageHost: 'a.test' });
        oracle.setRules([
            { id: 'h', name: 'h', enabled: true, type: 'mock', match: { method: '*', headers: { 'X-A': '1' }, ...cond('a.test', 'host', 'equals') }, response: { statusCode: 200, body: {} } },
            redirect({ url: '*' }, 'https://x.test/')
        ]);
        expect(oracle.answer({ kind: 'ahead', targetId: 'rd', url: 'https://a.test/x', method: 'GET' })).toBe(true);
        expect(oracle.answer({ kind: 'ahead', targetId: 'rd', url: 'https://b.test/x', method: 'GET' })).toBe(false);
    });
});

// ---- the background ----------------------------------------------------------------

describe('P6-5 background: Try a URL, verdicts and the network observer', () => {
    const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
    const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };
    const quiet = Object.assign({}, console, { log() {}, error() {}, warn() {} });
    let restore = null;
    let background = null;
    async function setup(options = {}) {
        const mock = createChromeMock(options);
        restore = installChrome(mock.chrome);
        background = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quiet }).default;
        await background.ready;
        return { bg: background, send: (message, sender = EXTENSION_PAGE) => mock.dispatchMessage(message, sender) };
    }
    afterEach(() => {
        if (background && background._trailingFlushTimer) clearTimeout(background._trailingFlushTimer);
        background = null;
        if (restore) restore();
        restore = null;
    });
    const mock = (id, match) => ({ id, name: id, enabled: true, type: 'mock', match: { method: '*', ...match }, response: { statusCode: 200, body: {} } });

    test('Try a URL reports the key and operator', async () => {
        const { send } = await setup();
        const answer = await send({ type: 'explainMatch', rule: mock('t', cond('api.example.com', 'host', 'equals')), url: 'https://api.example.com:8443/x' });
        expect(answer.success).toBe(true);
        expect(answer.result.matches).toBe(true);
        expect(answer.result.checks[0].detail).toBe('The host "api.example.com" equals "api.example.com".');
    });

    test('with no URL, one is made up from a host or path condition', async () => {
        const { send } = await setup();
        const host = await send({ type: 'explainMatch', rule: mock('t', cond('api.example.com', 'host', 'equals')) });
        expect(host).toMatchObject({ success: true, url: 'https://api.example.com/' });
        expect(host.result.matches).toBe(true);
        const pathRule = await send({ type: 'explainMatch', rule: mock('t', cond('/v1/*', 'path', 'wildcard')) });
        expect(pathRule.success).toBe(true);
        expect(pathRule.result.matches).toBe(true);
        expect(new URL(pathRule.url).pathname).toBe('/v1/x');
        // An Equals takes * as the character it is.
        const literal = await send({ type: 'explainMatch', rule: mock('t', cond('https://a.test/a*b', 'url', 'equals')) });
        expect(literal.result.matches).toBe(true);
        const regex = await send({ type: 'explainMatch', rule: mock('t', cond('^/v\\d', 'path', 'regex')) });
        expect(regex).toMatchObject({ success: false, needsUrl: true });
    });

    test('shadowing is judged with each rule\'s own condition', async () => {
        const { send } = await setup({ initial: { spliceTapRules: [mock('first', cond('a.test', 'host', 'equals')), mock('other', cond('b.test', 'host', 'equals'))] } });
        const answer = await send({ type: 'explainMatch', rule: mock('mine', cond('/x', 'path', 'equals')), url: 'https://a.test/x' });
        expect(answer.shadowedBy).toEqual([{ ruleId: 'first', ruleName: 'first' }]);
    });

    test('the near-miss view (explainRequest) runs the same checks', async () => {
        const { send } = await setup({ initial: { spliceTapRules: [mock('host', cond('a.test', 'host', 'equals')), mock('path', cond('/y', 'path', 'equals'))] } });
        const answer = await send({ type: 'explainRequest', url: 'https://a.test/x', method: 'GET' });
        expect(answer.success).toBe(true);
        expect(answer.matching.map((r) => r.ruleId)).toEqual(['host']);
        const miss = answer.closest.find((r) => r.ruleId === 'path');
        expect(miss.failed.map((f) => f.condition)).toEqual(['url']);
        expect(miss.checks.find((c) => c.condition === 'url').detail).toBe('The path "/x" does not equal "/y".');
    });

    test('an operator regex gets a ReDoS verdict sent with the rules (RA-7)', async () => {
        const { bg } = await setup({ initial: { spliceTapRules: [mock('safe', cond('^/v\\d+/', 'path', 'regex')), mock('slow', cond('(a|a)+$', 'url', 'regex'))] } });
        expect(bg._stateMessage().regexVerdicts).toEqual({ '/^/v\\d+//': true, '/(a|a)+$/': false });
    });

    test('Chrome is asked about an operator regex with the rule\'s case', async () => {
        const asked = [];
        const { send } = await setup();
        globalThis.chrome.declarativeNetRequest.isRegexSupported = async (options) => {
            asked.push(options);
            return { isSupported: true };
        };
        const verdict = await send({ type: 'testRule', rule: headersRule(cond('^https://a\\.test/V\\d', 'url', 'regex', true)) });
        expect(verdict.passed).toBe(true);
        expect(asked).toEqual([{ regex: '^https://a\\.test/V\\d', isCaseSensitive: true }]);
    });
});

// ---- the Requestly importer ---------------------------------------------------------

describe('P6-5 Requestly importer: key and operator are mapped, not approximated', () => {
    const src = (key, operator, value, filters) => ({ key, operator, value, ...(filters ? { filters } : {}) });
    const rec = (ruleType, pairs, extra) => Object.assign({
        id: `${ruleType}_1`, name: `${ruleType} test`, objectType: 'rule', ruleType, status: 'Active', pairs: [].concat(pairs)
    }, extra);
    const pageRule = (source) => rec('Delay', { source, delay: '100' });
    const networkRule = (source) => rec('Cancel', { source });
    const only = (record) => {
        const out = requestly.convert([record]);
        expect(out.skipped).toEqual([]);
        expect(out.rules).toHaveLength(1);
        return { match: out.rules[0].match, warnings: out.warnings.map((w) => w.message), rule: out.rules[0] };
    };

    test.each([
        ['Url', 'Equals', 'https://a.test/x', { url: 'https://a.test/x', urlOperator: 'equals' }],
        ['Url', 'Contains', '/api/', { url: '/api/', urlOperator: 'contains' }],
        ['Url', 'Matches', '/^https:\\/\\/a\\.test\\//', { url: '^https:\\/\\/a\\.test\\/', urlOperator: 'regex' }],
        ['Url', 'Wildcard_Matches', 'https://*.a.test/*', { url: 'https://*.a.test/*', urlOperator: 'wildcard' }],
        ['host', 'Equals', 'api.a.test', { url: 'api.a.test', urlKey: 'host', urlOperator: 'equals' }],
        ['host', 'Contains', 'a.test', { url: 'a.test', urlKey: 'host', urlOperator: 'contains' }],
        ['host', 'Matches', '/^api\\./', { url: '^api\\.', urlKey: 'host', urlOperator: 'regex' }],
        ['host', 'Wildcard_Matches', '*.a.test', { url: '*.a.test', urlKey: 'host', urlOperator: 'wildcard' }],
        ['path', 'Equals', '/v1/users', { url: '/v1/users', urlKey: 'path', urlOperator: 'equals' }],
        ['path', 'Contains', 'users', { url: 'users', urlKey: 'path', urlOperator: 'contains' }],
        ['path', 'Matches', '/^\\/v\\d+\\//', { url: '^\\/v\\d+\\/', urlKey: 'path', urlOperator: 'regex' }],
        ['path', 'Wildcard_Matches', '/v1/*', { url: '/v1/*', urlKey: 'path', urlOperator: 'wildcard' }]
    ])('%s %s %p, in the page', (key, operator, value, expected) => {
        const { match, rule } = only(pageRule(src(key, operator, value)));
        expect(match).toEqual({ ...expected, caseSensitive: true, method: '*' });
        expect(S.validateRule(rule)).toEqual({ valid: true, errors: [] });
    });

    test('on a network rule, what Chrome can run is mapped too', () => {
        expect(only(networkRule(src('host', 'Equals', 'ads.test'))).match).toEqual({ url: 'ads.test', urlKey: 'host', urlOperator: 'equals', caseSensitive: true, method: '*' });
        expect(only(networkRule(src('path', 'Wildcard_Matches', '/px/*'))).match).toEqual({ url: '/px/*', urlKey: 'path', urlOperator: 'wildcard', caseSensitive: true, method: '*' });
        // A host or path regex cannot be a network condition: it is still moved onto the URL.
        const moved = only(networkRule(src('path', 'Matches', '/^\\/px\\//')));
        expect(moved.match.urlKey).toBeUndefined();
        expect(moved.match.caseSensitive).toBe(true);
        expect(moved.warnings).toContain('The path pattern was rewritten to look only at the URL\'s path; check it still matches what you expect.');
    });

    test('a regex with the i flag is not case-sensitive', () => {
        const { match, warnings } = only(pageRule(src('Url', 'Matches', '/abc/i')));
        expect(match).toEqual({ url: 'abc', urlOperator: 'regex', method: '*' });
        expect(warnings).toEqual(['SpliceTap delays fetch and XHR requests only; Requestly delays every request.']);
    });

    test('a host condition says the port is not compared; a host with a port is matched on the URL', () => {
        expect(only(pageRule(src('host', 'Equals', 'a.test'))).warnings).toContain(
            'SpliceTap compares the host without its port, so this condition also matches the same host on any port; Requestly\'s host includes a port other than the default.'
        );
        const withPort = only(pageRule(src('host', 'Equals', 'localhost:3000')));
        expect(withPort.match.urlKey).toBeUndefined();
        expect(hit('http://localhost:3000/x', withPort.match)).toBe(true);
        expect(hit('http://localhost:3001/x', withPort.match)).toBe(false);
        expect(withPort.warnings).toContain('The host condition names a port, and SpliceTap compares the host without it, so this condition is matched on the whole URL instead.');
    });

    test('$1-$9 in a redirect keep their groups through a Regex operator', () => {
        const { match, rule } = only(rec('Redirect', { source: src('path', 'Wildcard_Matches', '/u/*'), destination: '/users/$1' }));
        expect(match).toMatchObject({ urlKey: 'path', urlOperator: 'regex', url: '^/u/(.*)$' });
        expect(M.resolveRedirect(rule, 'https://a.test/u/7').url).toBe('/users/7');
    });

    describe('GAP-18: what the importer used to broaden silently is said', () => {
        test('a page domain or page URL with a port', () => {
            const withFilters = (filters) => pageRule(src('Url', 'Contains', 'a.test', [filters]));
            const fromUrl = only(withFilters({ pageUrl: { operator: 'Contains', value: 'localhost:3000' } }));
            expect(fromUrl.match.pageDomains).toEqual(['localhost']);
            expect(fromUrl.warnings).toContain('The page domain "localhost:3000" names port 3000, which SpliceTap page domains cannot hold, so this rule applies on "localhost" on every port.');
            const fromDomains = only(withFilters({ pageDomains: ['http://app.test:8080/x'] }));
            expect(fromDomains.match.pageDomains).toEqual(['app.test']);
            expect(fromDomains.warnings).toContain('The page domain "http://app.test:8080/x" names port 8080, which SpliceTap page domains cannot hold, so this rule applies on "app.test" on every port.');
            expect(only(withFilters({ pageDomains: ['app.test'] })).warnings.join(' ')).not.toMatch(/port/);
        });
        test('a response that Requestly serves after sending the request', () => {
            const response = (serveWithoutRequest) => rec('Response', {
                source: src('Url', 'Contains', 'a.test'),
                response: { type: 'static', value: '{}', statusCode: '200', serveWithoutRequest }
            });
            expect(only(response(false)).warnings).toContain('Requestly sends this request to the server and serves this response in place of its answer ("serve without request" is off); SpliceTap answers without sending the request.');
            expect(only(response(true)).warnings.join(' ')).not.toMatch(/serve without request/);
            expect(only(response(undefined)).warnings.join(' ')).not.toMatch(/serve without request/);
        });
    });
});
