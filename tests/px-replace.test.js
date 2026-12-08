/**
 * P6-7: Replace String. A redirect rule with `redirect.mode: 'replace'` and
 * `redirect.replace: { from, to, regex }` sends a request to its own URL with
 * the first occurrence of `from` replaced by `to` ($1-$9 and $& from a regex
 * `from`), case-insensitively unless match.caseSensitive. A URL it would not
 * change passes on to later rules; a result that is not an http(s) URL
 * passes through, logged with the reason.
 *
 * Covers the matcher (the rewrite itself, precedence, the explanation), the
 * declarativeNetRequest compilation (checked against a model of Chrome's
 * regexSubstitution, URL by URL), the schema, the relay's answer, the
 * background (Try a URL, Chrome's regex check, verdicts, the network
 * observer) and the Requestly importer.
 */

const path = require('path');
const M = require('../src/matcher.js');
const S = require('../src/rule-schema.js');
const dnr = require('../service_worker/dnr.js');
const { createRuleOracle } = require('../src/rule-oracle.js');
const requestly = require('../src/importers/requestly.js');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const replaceRule = (replace, match, extra) => Object.assign({
    id: 'rp', name: 'rp', enabled: true, type: 'redirect',
    match: Object.assign({ method: '*', url: '*' }, match || {}),
    redirect: { mode: 'replace', replace }
}, extra || {});
const rewrite = (url, replace, match) => M.applyReplace(url, replaceRule(replace, match));

// ---- the matcher -----------------------------------------------------------------

describe('P6-7 matcher: the rewrite', () => {
    test('plain text: the first occurrence, whatever its case', () => {
        expect(rewrite('https://a.test/V1/v1?x=v1', { from: 'v1', to: 'v2' })).toEqual({ url: 'https://a.test/v2/v1?x=v1' });
        expect(rewrite('https://staging.example.com/app.js', { from: 'staging.example.com', to: 'localhost:3000' }))
            .toEqual({ url: 'https://localhost:3000/app.js' });
    });

    test('case-sensitive when the rule says so', () => {
        expect(rewrite('https://a.test/V1/v1', { from: 'v1', to: 'v2' }, { caseSensitive: true })).toEqual({ url: 'https://a.test/V1/v2' });
        expect(rewrite('https://a.test/V1', { from: 'v1', to: 'v2' }, { caseSensitive: true })).toBeNull();
    });

    test('a regex: $1-$9 and $& from the first match; $0 and a missing group stay literal', () => {
        const regex = (from, to, match) => rewrite('https://a.test/api/v12/users/v3', { from, to, regex: true }, match);
        expect(regex('/v(\\d+)/', '/version$1/')).toEqual({ url: 'https://a.test/api/version12/users/v3' });
        expect(regex('v\\d+', '[$&]')).toEqual({ url: 'https://a.test/api/[v12]/users/v3' });
        expect(regex('(api)/(v\\d+)', '$2/$1')).toEqual({ url: 'https://a.test/v12/api/users/v3' });
        expect(regex('v(\\d)', 'x$0$5')).toEqual({ url: 'https://a.test/api/x$0$52/users/v3' });
        expect(regex('V(\\d)', 'w$1', { caseSensitive: true })).toBeNull();
        expect(regex('V(\\d)', 'w$1')).toEqual({ url: 'https://a.test/api/w12/users/v3' });
        // An optional group that took no part is empty, as in String.replace.
        expect(regex('/(x)?api', '/$1z')).toEqual({ url: 'https://a.test/z/v12/users/v3' });
    });

    test('To may be empty, to remove what From finds', () => {
        expect(rewrite('https://a.test/debug/app.js', { from: '/debug', to: '' })).toEqual({ url: 'https://a.test/app.js' });
    });

    test('nothing to replace, or nothing changed: null (the rule does not apply)', () => {
        expect(rewrite('https://a.test/x', { from: 'zzz', to: 'y' })).toBeNull();
        expect(rewrite('https://a.test/x', { from: 'x', to: 'x' })).toBeNull();
        expect(rewrite('https://a.test/x', { from: 'x', to: 'X' })).toEqual({ url: 'https://a.test/X' });
        // The parser's spelling undoes a host's case: still the same request.
        expect(rewrite('https://a.test/x', { from: 'a.test', to: 'A.TEST' })).toBeNull();
        expect(rewrite('https://a.test/x', { from: '', to: 'y' })).toBeNull();
    });

    test('a result that is not an http(s) URL is an error, with the reason', () => {
        expect(rewrite('https://a.test/x', { from: 'https:', to: 'ftp:' })).toEqual({ error: 'the result "ftp://a.test/x" is not a valid http(s) URL' });
        expect(rewrite('https://a.test/x', { from: 'https://a.test', to: 'nowhere' })).toEqual({ error: 'the result "nowhere/x" is not a valid http(s) URL' });
        // http <-> https is a scheme change Chrome and the page both allow.
        expect(rewrite('http://a.test/x', { from: 'http:', to: 'https:' })).toEqual({ url: 'https://a.test/x' });
    });

    test('the URL is matched as the browser sends it: plain non-ASCII text is found percent-encoded', () => {
        expect(rewrite('https://a.test/caf%C3%A9', { from: 'café', to: 'tea' })).toEqual({ url: 'https://a.test/tea' });
        expect(rewrite('https://a.test/caf%c3%a9', { from: 'café', to: 'tea' })).toEqual({ url: 'https://a.test/tea' });
    });

    test('a regex that could freeze the page is not run', () => {
        expect(rewrite('https://a.test/aaaa', { from: '(a|a)+$', to: 'b', regex: true }))
            .toEqual({ error: 'its From regular expression is invalid or too slow to run safely' });
    });

    test('resolveRedirect answers a Replace with the rewrite', () => {
        const rule = replaceRule({ from: 'v1', to: 'v2' });
        expect(M.resolveRedirect(rule, 'https://a.test/v1')).toEqual({ url: 'https://a.test/v2' });
        expect(M.resolveRedirect(rule, 'https://a.test/x')).toBeNull();
    });

    test('a regex From gets a ReDoS verdict key of its own', () => {
        expect(M.ruleRegexKeys(replaceRule({ from: 'v(\\d)', to: 'x', regex: true }))).toEqual(['/v(\\d)/']);
        expect(M.ruleRegexKeys(replaceRule({ from: 'v1', to: 'x' }))).toEqual([]);
        expect(M.ruleRegexKeys(replaceRule({ from: 'v(\\d)', to: 'x', regex: true }, { url: '^/a', urlKey: 'path', urlOperator: 'regex' })))
            .toEqual(['/^/a/', '/v(\\d)/']);
    });
});

describe('P6-7 matcher: precedence', () => {
    const mock = { id: 'later', name: 'later', enabled: true, type: 'mock', match: { method: '*', url: '*' }, response: { statusCode: 200, body: {} } };
    const find = (rules, url) => {
        const rule = M.findMatchingRule(rules, { url, method: 'GET' });
        return rule ? rule.id : null;
    };
    test('a Replace that would not change the URL lets a later rule match', () => {
        const rules = [replaceRule({ from: 'v1', to: 'v2' }), mock];
        expect(find(rules, 'https://a.test/v1/x')).toBe('rp');
        expect(find(rules, 'https://a.test/v3/x')).toBe('later');
        expect(find([replaceRule({ from: 'x', to: 'x' }), mock], 'https://a.test/x')).toBe('later');
    });
    test('one whose result cannot be used still applies (the request passes through, logged)', () => {
        expect(find([replaceRule({ from: 'https:', to: 'ftp:' }), mock], 'https://a.test/x')).toBe('rp');
    });
    test('its own URL condition is still checked', () => {
        const rules = [replaceRule({ from: 'v1', to: 'v2' }, { url: 'a.test', urlKey: 'host', urlOperator: 'equals' }), mock];
        expect(find(rules, 'https://a.test/v1')).toBe('rp');
        expect(find(rules, 'https://b.test/v1')).toBe('later');
    });
});

describe('P6-7 explainRuleMatch: a replace check', () => {
    const replaceCheck = (replace, url, match, req) => M.explainRuleMatch(replaceRule(replace, match), Object.assign({ url, method: 'GET' }, req || {}))
        .checks.find((c) => c.condition === 'replace');
    test('what the URL becomes', () => {
        expect(replaceCheck({ from: 'v1', to: 'v2' }, 'https://a.test/v1')).toEqual({ condition: 'replace', ok: true, detail: 'Replacing "v1" with "v2" gives "https://a.test/v2".' });
        expect(replaceCheck({ from: 'v(\\d)', to: 'w$1', regex: true }, 'https://a.test/v1').detail)
            .toBe('Replacing the regular expression v(\\d) with "w$1" gives "https://a.test/w1".');
    });
    test('why it does not apply', () => {
        expect(replaceCheck({ from: 'zzz', to: 'y' }, 'https://a.test/v1')).toEqual({
            condition: 'replace', ok: false,
            detail: 'The URL does not contain "zzz", so there is nothing to replace and the rule does not apply.'
        });
        expect(replaceCheck({ from: 'V1', to: 'y' }, 'https://a.test/v1', { caseSensitive: true }).detail)
            .toBe('The URL does not contain "V1" (case-sensitive), so there is nothing to replace and the rule does not apply.');
        expect(replaceCheck({ from: 'v1', to: 'v1' }, 'https://a.test/v1').detail)
            .toBe('Replacing "v1" with "v1" leaves the URL as it is, so the rule does not apply.');
    });
    test('a result that cannot be used: applies, passes through', () => {
        const check = replaceCheck({ from: 'https:', to: 'ftp:' }, 'https://a.test/x');
        expect(check.ok).toBe(true);
        expect(check.detail).toBe('Replacing "https:" gives a URL that cannot be used: the result "ftp://a.test/x" is not a valid http(s) URL. The request passes through unchanged, and the log says why.');
    });
    test('the absolute URL is rewritten when the request was written relative', () => {
        const check = replaceCheck({ from: 'v1', to: 'v2' }, '/v1', {}, { absoluteUrl: 'https://a.test/v1' });
        expect(check.detail).toBe('Replacing "v1" with "v2" gives "https://a.test/v2".');
    });
    test('a plain redirect has no replace check', () => {
        const checks = M.explainRuleMatch({ type: 'redirect', match: { url: '*' }, redirect: { destination: 'https://b.test/' } }, { url: 'https://a.test/', method: 'GET' }).checks;
        expect(checks.map((c) => c.condition)).toEqual(['url', 'method']);
    });
});

// ---- declarativeNetRequest -----------------------------------------------------------

// A model of what Chrome does with a redirect rule's regexFilter and
// regexSubstitution: \0-\9 are the match's groups, \\ a backslash; the
// substitution replaces the matched part of the URL.
function chromeRewrite(rule, url) {
    const { regexFilter, isUrlFilterCaseSensitive } = rule.condition;
    const found = new RegExp(regexFilter, isUrlFilterCaseSensitive ? '' : 'i').exec(url);
    if (!found) return null;
    const sub = rule.action.redirect.regexSubstitution;
    let out = '';
    for (let i = 0; i < sub.length; i++) {
        if (sub[i] === '\\' && /\d/.test(sub[i + 1] || '')) {
            out += found[Number(sub[i + 1])] || '';
            i++;
        } else if (sub[i] === '\\' && sub[i + 1] === '\\') {
            out += '\\';
            i++;
        } else {
            out += sub[i];
        }
    }
    const result = url.slice(0, found.index) + out + url.slice(found.index + found[0].length);
    return result === url ? null : result;
}
const allRule = (replace, match) => replaceRule(replace, match, { appliesTo: 'all', dnrRuleId: 9 });
const compiledAll = (replace, match) => dnr.ruleToDnr(allRule(replace, match), 0);

describe('P6-7 declarativeNetRequest: regexSubstitution rewrites as the page does', () => {
    test('the rule Chrome is given', () => {
        expect(compiledAll({ from: 'v1.2', to: 'v2' })).toMatchObject({
            condition: { regexFilter: '^(.*?)(v1\\.2)(.*)$', isUrlFilterCaseSensitive: false },
            action: { type: 'redirect', redirect: { regexSubstitution: '\\1v2\\3' } }
        });
        expect(compiledAll({ from: 'v(\\d)', to: '[$&|$1]', regex: true }, { caseSensitive: true })).toMatchObject({
            condition: { regexFilter: '^(.*?)(v(\\d))(.*)$', isUrlFilterCaseSensitive: true },
            action: { redirect: { regexSubstitution: '\\1[\\2|\\3]\\4' } }
        });
        expect(compiledAll({ from: 'a', to: 'b' }).condition).not.toHaveProperty('urlFilter');
    });

    const URLS = [
        'https://a.test/api/v1/users?x=v1',
        'https://A.test/API/V1/x',
        'https://cdn.example.com/app.v12.js',
        'http://a.test/v1',
        'https://a.test/caf%C3%A9/v1',
        'https://a.test/nothing-here'
    ];
    const CASES = [
        [{ from: 'v1', to: 'v2' }],
        [{ from: 'v1', to: 'v2' }, { caseSensitive: true }],
        [{ from: 'API', to: 'rest' }],
        [{ from: 'v(\\d+)', to: 'version$1', regex: true }],
        [{ from: '(api)/(v\\d)', to: '$2/$1', regex: true }],
        [{ from: 'v\\d', to: '<$&>', regex: true }],
        [{ from: 'v1', to: 'a\\b' }],
        [{ from: 'café', to: 'tea' }],
        [{ from: 'http:', to: 'https:' }],
        [{ from: 'v1', to: '$1' }],
        [{ from: '(v)(1)', to: '$2$1$7', regex: true }]
    ];
    test.each(CASES.map((c, i) => [i, c[0], c[1] || {}]))('case %i: Chrome and the page agree, URL by URL', (i, replace, match) => {
        const rule = compiledAll(replace, match);
        expect(rule).not.toBeNull();
        for (const url of URLS) {
            const page = M.applyReplace(url, allRule(replace, match));
            const chrome = chromeRewrite(rule, url);
            // Chrome writes the URL as it substituted it; the page as the
            // URL parser writes it, which only differs in spelling.
            const pageUrl = page && page.url ? page.url : null;
            expect([url, chrome === null ? null : new URL(chrome).href]).toEqual([url, pageUrl]);
        }
    });

    test('what one regexFilter cannot hold is not compiled', () => {
        expect(compiledAll({ from: 'a', to: 'b' }, { url: '*/api/*' })).toBeNull();
        expect(compiledAll({ from: '(a)(b)(c)(d)(e)(f)(g)', to: 'x', regex: true })).toBeNull();
        expect(compiledAll({ from: '', to: 'x' })).toBeNull();
        expect(compiledAll({ from: '(a)(b)(c)(d)(e)(f)', to: 'x', regex: true })).not.toBeNull();
        expect(compiledAll({ from: 'a', to: 'b' }, { url: '*', urlOperator: 'wildcard' })).not.toBeNull();
    });

    test('a page-only Replace is not a network rule', () => {
        expect(dnr.isDnrRule(replaceRule({ from: 'a', to: 'b' }))).toBe(false);
        expect(dnr.isDnrRule(allRule({ from: 'a', to: 'b' }))).toBe(true);
    });
});

// ---- the schema -------------------------------------------------------------------

describe('P6-7 schema', () => {
    const errorsOf = (rule) => S.validateRule(rule).errors;
    test('a Replace rule is valid, page-only or for all requests', () => {
        expect(errorsOf(replaceRule({ from: 'v1', to: 'v2' }, { url: '*/api/*' }))).toEqual([]);
        expect(errorsOf(replaceRule({ from: 'v(\\d)', to: 'w$1', regex: true }))).toEqual([]);
        expect(errorsOf(replaceRule({ from: 'debug/', to: '' }))).toEqual([]);
        expect(errorsOf(allRule({ from: 'v(\\d)', to: 'w$1', regex: true }))).toEqual([]);
        expect(errorsOf(allRule({ from: 'staging.example.com', to: 'localhost:3000' }, { caseSensitive: true }))).toEqual([]);
        // Plain redirects are unchanged, with or without mode 'url'.
        expect(errorsOf({ id: 'r', name: 'r', enabled: true, type: 'redirect', match: { method: '*', url: '*' }, redirect: { destination: 'https://b.test/' } })).toEqual([]);
        expect(errorsOf({ id: 'r', name: 'r', enabled: true, type: 'redirect', match: { method: '*', url: '*' }, redirect: { mode: 'url', destination: 'https://b.test/' } })).toEqual([]);
    });

    test('what a Replace needs, and what it cannot have', () => {
        expect(errorsOf(Object.assign(replaceRule(), { redirect: { mode: 'replace' } })))
            .toEqual(['Replace settings are required: {"from": "text to find", "to": "its replacement", "regex": false}']);
        expect(errorsOf(replaceRule({ from: '', to: 'x' }))[0]).toMatch(/^Replace from is required/);
        expect(errorsOf(replaceRule({ from: 'x' }))).toEqual(['Replace to must be text (it may be empty, to remove what From finds)']);
        expect(errorsOf(replaceRule({ from: 'x', to: 'a\nb' }))).toEqual(['Replace to cannot contain line breaks']);
        expect(errorsOf(replaceRule({ from: 'x', to: 'y', regex: 'yes' }))).toEqual(['Replace regex must be true or false']);
        expect(errorsOf(replaceRule({ from: '(x', to: 'y', regex: true }))[0]).toMatch(/^Replace from is not a valid regular expression: /);
        expect(errorsOf(replaceRule({ from: '(a|a)+$', to: 'y', regex: true }))[0]).toMatch(/^Replace from: this regex can backtrack catastrophically/);
        expect(errorsOf(replaceRule({ from: 'é', to: 'e', regex: true }))[0]).toMatch(/^Replace from: the regular expression spells non-ASCII text/);
        const withDestination = replaceRule({ from: 'x', to: 'y' });
        withDestination.redirect.destination = 'https://b.test/';
        expect(errorsOf(withDestination)[0]).toMatch(/^Replace: a redirect that replaces part of the URL has no destination/);
        expect(errorsOf({ id: 'r', name: 'r', enabled: true, type: 'redirect', match: { method: '*', url: '*' }, redirect: { mode: 'swap', destination: 'https://b.test/' } }))
            .toEqual(['Redirect mode must be "url" (send the request to a destination) or "replace" (replace part of its URL), not "swap"']);
        expect(errorsOf({ id: 'r', name: 'r', enabled: true, type: 'redirect', match: { method: '*', url: '*' }, redirect: { destination: 'https://b.test/', replace: { from: 'a', to: 'b' } } })[0])
            .toMatch(/^Replace settings \(redirect\.replace\) only apply to a redirect in "replace" mode/);
    });

    test('for all requests: what Chrome\'s one regexFilter can hold, with the reason', () => {
        expect(errorsOf(allRule({ from: 'v1', to: 'v2' }, { url: '*/api/*' }))[0]).toMatch(/^URL pattern: a Replace rule that applies to all requests must use \* as its URL pattern/);
        expect(errorsOf(allRule({ from: 'v(?=1)', to: 'w', regex: true }))[0]).toMatch(/lookahead, lookbehind or backreference/);
        expect(errorsOf(allRule({ from: '(a)\\1', to: 'w', regex: true }))[0]).toMatch(/lookahead, lookbehind or backreference/);
        expect(errorsOf(allRule({ from: '(a)(b)(c)(d)(e)(f)(g)', to: 'w', regex: true }))[0]).toMatch(/^Replace from has 7 capture groups; a rule that applies to all requests can have at most 6/);
        expect(errorsOf(allRule({ from: 'é', to: 'e', regex: true }))[0]).toMatch(/which Chrome's network rules refuse/);
        // In the page these are fine.
        expect(errorsOf(replaceRule({ from: 'v(?=1)', to: 'w', regex: true }, { url: '*/api/*' }))).toEqual([]);
        expect(errorsOf(replaceRule({ from: '(a)(b)(c)(d)(e)(f)(g)', to: 'w', regex: true }))).toEqual([]);
    });

    test('every compiled all-requests Replace the schema accepts is one Chrome is given', () => {
        for (const replace of [{ from: 'a.b', to: 'c' }, { from: '(x)(y)', to: '$2$1', regex: true }, { from: 'q=1', to: 'q=2' }]) {
            expect(errorsOf(allRule(replace))).toEqual([]);
            expect(compiledAll(replace)).not.toBeNull();
        }
    });
});

// ---- the relay ----------------------------------------------------------------------

describe('P6-7 relay: the page is told where to go, or why not', () => {
    const answer = (rules, url) => {
        const oracle = createRuleOracle(M, { pageHost: 'a.test' });
        oracle.setRules(rules);
        return oracle.answer({ kind: 'match', url, method: 'GET' });
    };
    test('the rewritten URL as redirectTo', () => {
        expect(answer([replaceRule({ from: 'v1', to: 'v2' })], 'https://a.test/v1/x')).toMatchObject({ id: 'rp', redirectTo: 'https://a.test/v2/x' });
    });
    test('an unusable result as redirectError: the request passes through, logged', () => {
        const rule = answer([replaceRule({ from: 'https:', to: 'ftp:' })], 'https://a.test/x');
        expect(rule).not.toHaveProperty('redirectTo');
        expect(rule.redirectError).toBe('Replace skipped — the result "ftp://a.test/x" is not a valid http(s) URL');
    });
    test('a URL it would not change gets no rule (or a later one)', () => {
        expect(answer([replaceRule({ from: 'zzz', to: 'y' })], 'https://a.test/x')).toBeNull();
    });
});

// ---- the background ----------------------------------------------------------------

describe('P6-7 background', () => {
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

    test('Try a URL shows the rewritten URL', async () => {
        const { send } = await setup();
        const answer = await send({ type: 'explainMatch', rule: replaceRule({ from: 'staging.example.com', to: 'localhost:3000' }), url: 'https://staging.example.com/app.js' });
        expect(answer.success).toBe(true);
        expect(answer.result.matches).toBe(true);
        expect(answer.rewritten).toEqual({ url: 'https://localhost:3000/app.js' });
    });

    test('Try a URL: not rewritten, and why', async () => {
        const { send } = await setup();
        const absent = await send({ type: 'explainMatch', rule: replaceRule({ from: 'zzz', to: 'y' }), url: 'https://a.test/x' });
        expect(absent.result.matches).toBe(false);
        expect(absent.rewritten).toBeNull();
        expect(absent.result.checks.find((c) => c.condition === 'replace').ok).toBe(false);
        const unusable = await send({ type: 'explainMatch', rule: replaceRule({ from: 'https:', to: 'ftp:' }), url: 'https://a.test/x' });
        expect(unusable.result.matches).toBe(true);
        expect(unusable.rewritten).toEqual({ error: 'the result "ftp://a.test/x" is not a valid http(s) URL' });
    });

    test('a relative URL is rewritten as the absolute one it stands for', async () => {
        const { send } = await setup();
        const answer = await send({ type: 'explainMatch', rule: replaceRule({ from: 'v1', to: 'v2' }), url: '/api/v1', pageUrl: 'https://a.test/page' });
        expect(answer.success).toBe(true);
        expect(answer.rewritten).toEqual({ url: 'https://a.test/api/v2' });
        expect(answer.result.checks.find((c) => c.condition === 'replace').detail).toBe('Replacing "v1" with "v2" gives "https://a.test/api/v2".');
    });

    test('Chrome is asked about the regexFilter an all-requests Replace compiles to', async () => {
        const asked = [];
        const { send } = await setup();
        globalThis.chrome.declarativeNetRequest.isRegexSupported = async (options) => {
            asked.push(options);
            return options.regex.includes('[[:alpha:]]') ? { isSupported: false, reason: 'syntaxError' } : { isSupported: true };
        };
        const ok = await send({ type: 'testRule', rule: allRule({ from: 'v(\\d)', to: 'w$1', regex: true }, { caseSensitive: true }) });
        expect(ok.passed).toBe(true);
        expect(asked).toEqual([{ regex: '^(.*?)(v(\\d))(.*)$', isCaseSensitive: true }]);
        const refused = await send({ type: 'testRule', rule: allRule({ from: '[[:alpha:]]', to: 'w', regex: true }) });
        expect(refused.passed).toBe(false);
        expect(JSON.stringify(refused)).toContain('Replace from: this cannot be used for a rule that applies to all requests');
        // A page-only Replace is never Chrome's to judge.
        asked.length = 0;
        await send({ type: 'testRule', rule: replaceRule({ from: '[[:alpha:]]', to: 'w', regex: true }) });
        expect(asked).toEqual([]);
    });

    test('the network observer logs a Replace only where Chrome would rewrite', async () => {
        const event = () => {
            const listeners = [];
            return { addListener(fn) { listeners.push(fn); }, removeListener(fn) { listeners.splice(listeners.indexOf(fn), 1); }, hasListener: (fn) => listeners.includes(fn), emit: (d) => listeners.slice().forEach((fn) => fn(d)) };
        };
        const mock = createChromeMock({ initial: { spliceTapRules: [allRule({ from: '/assets/app.js', to: '/assets/app-local.js' })], spliceTapSettings: { observeNetworkRules: true } } });
        mock.chrome.webRequest = { onBeforeRequest: event(), onSendHeaders: event(), onHeadersReceived: event() };
        mock.chrome.permissions = { onAdded: event(), onRemoved: event() };
        restore = installChrome(mock.chrome);
        background = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quiet }).default;
        await background.ready;
        const send = (message) => mock.dispatchMessage(message, EXTENSION_PAGE);
        const seen = (n, url) => mock.chrome.webRequest.onBeforeRequest.emit({ requestId: String(n), url, method: 'GET', type: 'script', tabId: 3 });
        seen(1, 'http://h.test/assets/app.js?v=1');
        seen(2, 'http://h.test/assets/other.js');
        await new Promise((r) => setTimeout(r, 0));
        const entries = (await send({ type: 'getInterceptionLog' })).entries.filter((e) => e.ruleId === 'rp');
        expect(entries.map((e) => e.url)).toEqual(['http://h.test/assets/app.js?v=1']);
    });

    test('a regex From gets a ReDoS verdict sent with the rules (RA-7)', async () => {
        const { bg } = await setup({ initial: { spliceTapRules: [replaceRule({ from: 'v(\\d)', to: 'w$1', regex: true }), replaceRule({ from: '(a|a)+$', to: 'b', regex: true }, {}, { id: 'slow' })] } });
        expect(bg._stateMessage().regexVerdicts).toEqual({ '/v(\\d)/': true, '/(a|a)+$/': false });
    });
});

// ---- the Requestly importer ---------------------------------------------------------

describe('P6-7 Requestly importer: Replace becomes a Replace rule', () => {
    const src = (key, operator, value) => ({ key, operator, value });
    const rec = (from, to, source) => ({
        id: 'Replace_1', name: 'R', objectType: 'rule', ruleType: 'Replace', status: 'Active', pairs: [{ from, to, source }]
    });
    const only = (record) => {
        const out = requestly.convert([record]);
        expect(out.skipped).toEqual([]);
        expect(out.rules).toHaveLength(1);
        return { rule: out.rules[0], warnings: out.warnings.map((w) => w.message) };
    };
    const skipOf = (record) => {
        const out = requestly.convert([record]);
        expect(out.rules).toEqual([]);
        return out.skipped[0].reason;
    };

    test('an empty condition, or one From contains: Replace for all requests, exactly', () => {
        const empty = only(rec('cdn.test', 'localhost', src('Url', 'Contains', '')));
        expect(empty.rule).toMatchObject({
            type: 'redirect', appliesTo: 'all',
            match: { url: '*', caseSensitive: true },
            redirect: { mode: 'replace', replace: { from: 'cdn.test', to: 'localhost' } }
        });
        expect(empty.warnings).toContain('The URL condition is empty, so this rule applies to every request whose URL contains the replaced text.');
        const implied = only(rec('staging.example.com', 'localhost:3000', src('Url', 'Contains', 'example.com')));
        expect(implied.rule.match).toMatchObject({ url: '*', caseSensitive: true });
        expect(implied.rule.redirect.replace).toEqual({ from: 'staging.example.com', to: 'localhost:3000' });
        expect(implied.warnings).toEqual([]);
        expect(S.validateRule(implied.rule)).toEqual({ valid: true, errors: [] });
    });

    test('a URL Contains or Equals that includes From: a regex From matching the condition', () => {
        const contains = only(rec('/v1', '/v2', src('Url', 'Contains', 'https://api.example.com/v1')));
        expect(contains.rule.redirect.replace).toEqual({ from: '^(https:\\/\\/api\\.example\\.com)\\/v1(.*)$', to: '$1/v2$2', regex: true });
        expect(contains.warnings).toEqual([]);
        const r = contains.rule;
        expect(M.applyReplace('https://api.example.com/v1/users?x=1', r)).toEqual({ url: 'https://api.example.com/v2/users?x=1' });
        expect(M.applyReplace('https://api.example.com/v1/v1/z', r)).toEqual({ url: 'https://api.example.com/v2/v1/z' });
        expect(M.applyReplace('https://other.test/v1/users', r)).toBeNull();
        expect(M.applyReplace('http://api.example.com/v1/users', r)).toBeNull();
        expect(M.applyReplace('https://api.example.com/V1/users', r)).toBeNull(); // case-sensitive, as Requestly
        expect(S.validateRule(r)).toEqual({ valid: true, errors: [] });
        expect(dnr.ruleToDnr({ ...r, dnrRuleId: 3 }, 0)).not.toBeNull();

        // Each From inside the condition is replaced, as Requestly's own converter does.
        const equals = only(rec('x', 'y', src('Url', 'Equals', 'https://a.test/x/x'))).rule;
        expect(M.applyReplace('https://a.test/x/x', equals)).toEqual({ url: 'https://a.test/y/y' });
        expect(M.applyReplace('https://a.test/x/x/more', equals)).toBeNull();
        const unanchored = only(rec('v1', 'v2', src('Url', 'Contains', 'api/v1'))).rule;
        expect(M.applyReplace('https://a.test/api/v1/x', unanchored)).toEqual({ url: 'https://a.test/api/v2/x' });

        // Chrome numbers six groups around a From for all requests: five repeats.
        expect(only(rec('a', 'b', src('Url', 'Contains', 'https://t.test/aaaaa'))).rule.redirect.replace.from).toMatch(/^\^/);
        expect(skipOf(rec('a', 'b', src('Url', 'Contains', 'https://t.test/aaaaaa')))).toBe('The text to replace appears in the condition more than 5 times.');
    });

    test('any other condition stays the rule\'s own, on fetch and XHR', () => {
        const { rule, warnings } = only(rec('a', 'b', src('host', 'Equals', 'a.test')));
        expect(rule).toMatchObject({
            appliesTo: 'page',
            match: { url: 'a.test', urlKey: 'host', urlOperator: 'equals', caseSensitive: true },
            redirect: { mode: 'replace', replace: { from: 'a', to: 'b' } }
        });
        expect(warnings).toContain('Chrome\'s network layer takes a Replace rule as one regular expression around the replaced text, with no room for this URL condition, so the rule applies to fetch and XHR requests only.');
        const regexI = only(rec('a', 'b', src('Url', 'Matches', '/a+/i')));
        expect(regexI.rule.match).not.toHaveProperty('caseSensitive');
        expect(regexI.warnings).toContain('The condition\'s regular expression ignores case, so the text to replace is found whatever its case too; Requestly finds it only as written.');
    });

    test('what used to be skipped and no longer needs to be', () => {
        // A scheme change is a Replace like any other.
        const scheme = only(rec('http://', 'https://', src('Url', 'Contains', 'http://a.test'))).rule;
        expect(M.applyReplace('http://a.test/x', scheme)).toEqual({ url: 'https://a.test/x' });
        // $1 in a plain To is text, as in Requestly.
        const dollar = only(rec('a', '$1', src('Url', 'Contains', ''))).rule;
        expect(dollar.redirect.replace).toEqual({ from: 'a', to: '$1' });
        expect(M.applyReplace('https://x.test/a', dollar)).toEqual({ url: 'https://x.test/$1' });
    });

    test('what is still skipped, with the reason', () => {
        expect(skipOf(rec('', 'y', src('Url', 'Contains', 'a.test')))).toBe('The Replace rule has no text to replace.');
        expect(skipOf(rec('/a/', 'b', src('Url', 'Contains', 'a.test')))).toMatch(/^The text to replace is wrapped in slashes/);
        expect(skipOf(rec('a', '$&b', src('Url', 'Contains', 'a.test')))).toMatch(/^The replacement text contains \$\$, \$&, \$` or \$'/);
        expect(skipOf(rec('x', 'y', src('Url', 'Equals', 'a.test/x')))).toBe('An "equals" condition without a scheme can never match a full URL.');
        expect(skipOf(rec('x', '$1', src('Url', 'Contains', 'a.test/x')))).toBe('The replacement text contains $ followed by a digit, which SpliceTap would read as a capture reference.');
    });
});
