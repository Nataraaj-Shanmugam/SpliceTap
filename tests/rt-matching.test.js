/**
 * Sixth pass (real browsers), matching lane:
 *   RB-2 — a URL pattern with non-ASCII text, written as the address bar shows
 *          it, never matched the percent-encoded URL a page sends, while "Try
 *          a URL" said it did. Patterns and URLs are now compared in the URL
 *          parser's form, in the page and in the network layer alike.
 *   RB-1 — "Try a URL" said a header/query-parameter rule with a path-anchored
 *          regex matched, though Chrome only sees absolute URLs; it saved
 *          without a word.
 *   RA-7 — every frame probed every regex rule for ReDoS before its first
 *          request; the background's verdicts now come with the rules.
 *   RD-2 — a JSON mock body was served with its keys alphabetised (as
 *          chrome.storage returns an object); the text as written is kept
 *          (`response.bodyText`) and served. The editor's half is in
 *          tests/b3-editor.test.js.
 *
 * What only Chrome can show (the request on the wire, DNR accepting the
 * compiled filter) is in tests/e2e/rt-matching.e2e.test.js.
 */

const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');
const M = require('../src/matcher');
const S = require('../src/rule-schema');
const dnr = require('../service_worker/dnr');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };
const quietConsole = Object.assign({}, console, { log() {}, error() {}, warn() {} });

let restoreChrome = null;
let activeBackground = null;

async function setup(options = {}) {
    const mock = createChromeMock(options);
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

const mock = (url, extra = {}) => ({
    id: 'm', name: 'Mock', type: 'mock', enabled: true,
    match: { url, method: '*' },
    response: { statusCode: 200, headers: {}, body: { mocked: true }, delay: 0, mode: 'static' },
    ...extra
});
const headers = (url, extra = {}) => ({
    id: 'h', name: 'Header', type: 'headers', enabled: true, dnrRuleId: 1,
    match: { url, method: '*' },
    headersMod: { request: [{ op: 'set', name: 'X-Test', value: '1' }] },
    ...extra
});
const queryparams = (url) => ({
    id: 'q', name: 'Query', type: 'queryparams', enabled: true, dnrRuleId: 2,
    match: { url, method: '*' },
    queryParams: { add: [{ key: 'flag', value: 'on' }], remove: [] }
});

const ENCODED = 'https://pt.wikipedia.org/wiki/S%C3%A3o_Paulo';
const RAW = 'https://pt.wikipedia.org/wiki/São_Paulo';

// ---- RB-2 -----------------------------------------------------------------------

describe('RB-2: a pattern and a URL match however either spells non-ASCII text', () => {
    test.each([
        ['raw pattern, encoded URL (what the browser sends)', '*/wiki/São_Paulo', ENCODED],
        ['encoded pattern, raw URL (as a page may write it)', '*/wiki/S%C3%A3o_Paulo', RAW],
        ['raw pattern, raw URL', '*/wiki/São_Paulo', RAW],
        ['encoded pattern, encoded URL', '*/wiki/S%C3%A3o_Paulo', ENCODED],
        ['lower-case escapes in the URL', '*/wiki/São_Paulo', 'https://pt.wikipedia.org/wiki/S%c3%a3o_Paulo'],
        ['lower-case escapes in the pattern', '*/wiki/s%c3%a3o_paulo', ENCODED],
        ['a substring pattern', 'São_Paulo', ENCODED],
        ['a prefix wildcard from the path', '/wiki/São*', '/wiki/S%C3%A3o_Paulo'],
        ['a multi-part wildcard', '*/wiki/*ã*Paulo', ENCODED],
        ['text outside the BMP', '*/emoji/😀', 'https://a.test/emoji/%F0%9F%98%80'],
        ['a space, which the parser encodes', '*/search?q=a b', 'https://a.test/search?q=a%20b'],
        ['an internationalised host, written in Unicode', '*://bücher.de/*', 'https://xn--bcher-kva.de/a'],
        ['an internationalised host, written upper-case', 'https://BÜCHER.de/*', 'https://xn--bcher-kva.de/a'],
        ['an internationalised host under a wildcard subdomain', '*://*.bücher.de/*', 'https://www.xn--bcher-kva.de/a'],
        ['a punycode pattern against a Unicode URL', '*://xn--bcher-kva.de/*', 'https://bücher.de/a']
    ])('%s', (label, pattern, url) => {
        expect(M.matchUrl(url, pattern)).toBe(true);
    });

    test('non-matches stay non-matches', () => {
        expect(M.matchUrl(ENCODED, '*/wiki/Sao_Paulo')).toBe(false);
        expect(M.matchUrl(ENCODED, '*/wiki/S%C3%A4o_Paulo')).toBe(false); // ä, not ã
        // Non-ASCII letters compare by their encoded bytes, as in the network layer.
        expect(M.matchUrl(ENCODED, '*/wiki/SÃo_Paulo')).toBe(false);
        // A host label with a * in it cannot be punycoded: it matches no host.
        expect(M.matchUrl('https://xn--bcher-kva.de/a', '*://*ücher.de/*')).toBe(false);
    });

    test('the page\'s real request (absolute URL encoded, the raw form as the page wrote it) finds the rule', () => {
        const rule = mock('*/wiki/São_Paulo');
        expect(M.findMatchingRule([rule], { url: ENCODED, method: 'GET' })).toBe(rule);
        expect(M.findMatchingRule([rule], { url: ENCODED, altUrl: '/wiki/S%C3%A3o_Paulo', method: 'GET' })).toBe(rule);
        // A pattern written encoded and relative, against a page that wrote the URL raw.
        const relative = mock('/wiki/S%C3%A3o*');
        expect(M.findMatchingRule([relative], { url: ENCODED, altUrl: '/wiki/São_Paulo', method: 'GET' })).toBe(relative);
    });

    test('a /regex/ sees the encoded form: its encoded spelling matches, a literal one never does', () => {
        expect(M.matchUrl(ENCODED, '/S%C3%A3o_Paulo$/')).toBe(true);
        expect(M.matchUrl(RAW, '/S%C3%A3o_Paulo$/')).toBe(true);
        expect(M.matchUrl(ENCODED, '/São_Paulo$/')).toBe(false);
        // Even when the page wrote the URL raw: it is matched as it is sent.
        expect(M.findMatchingRule([mock('/São_Paulo$/')], { url: ENCODED, altUrl: '/wiki/São_Paulo', method: 'GET' })).toBeNull();
        expect(M.regexHasLiteralNonAscii('/São/')).toBe(true);
        expect(M.regexHasLiteralNonAscii('/S%C3%A3o/')).toBe(false);
        expect(M.regexHasLiteralNonAscii('*/São*')).toBe(false); // not a regex
    });

    test('canonicalPattern: the URL parser\'s spelling of the literal parts; a regex is left alone', () => {
        expect(M.canonicalPattern('*/wiki/São_Paulo')).toBe('*/wiki/S%C3%A3o_Paulo');
        expect(M.canonicalPattern('*://*.bücher.de/São?q=ü#ä')).toBe('*://*.xn--bcher-kva.de/S%C3%A3o?q=%C3%BC#%C3%A4');
        expect(M.canonicalPattern('//bücher.de/x')).toBe('//xn--bcher-kva.de/x');
        // A '://' inside the query names no host.
        expect(M.canonicalPattern('*/r?to=https://bücher.de/x')).toBe('*/r?to=https://b%C3%BCcher.de/x');
        expect(M.canonicalPattern('*/x\uD800y')).toBe('*/x%EF%BF%BDy'); // a lone surrogate, as the URL parser does
        expect(M.canonicalPattern('/São/')).toBe('/São/');
        expect(M.canonicalPattern('*/api/*')).toBe('*/api/*');
        // It is the URL parser's own form: new URL() writes the same.
        expect(M.canonicalUrlText('https://bücher.de/São Paulo?q="ü"')).toBe(new URL('https://bücher.de/São Paulo?q="ü"').href);
    });

    test('the network layer compiles the same form, which Chrome accepts (ASCII only)', () => {
        const condition = (url) => dnr.ruleToDnr(headers(url)).condition;
        expect(condition('*/wiki/São_Paulo')).toMatchObject({ urlFilter: '*/wiki/S%C3%A3o_Paulo|' });
        expect(condition('São_Paulo')).toMatchObject({ urlFilter: 'S%C3%A3o_Paulo' });
        expect(condition('*://bücher.de/*')).toMatchObject({ urlFilter: '*://xn--bcher-kva.de/*' });
        expect(condition('/wiki/São*').regexFilter).toBe('^[^:/?#]+://[^/?#]*/wiki/S%C3%A3o');
        for (const url of ['*/wiki/São_Paulo', '/wiki/São*', '*://*.bücher.de/ä*']) {
            const c = condition(url);
            expect(/^[\x20-\x7e]*$/.test(c.urlFilter || c.regexFilter)).toBe(true);
        }
    });

    test('the schema accepts a non-ASCII wildcard for network rules, refuses a non-ASCII network regex, warns for an in-page one', () => {
        expect(S.validateRule(headers('*/wiki/São_Paulo'))).toEqual({ valid: true, errors: [] });
        expect(S.validateRule(queryparams('*/wiki/São_Paulo')).valid).toBe(true);
        expect(S.validateRule(headers('/São_Paulo/')).errors.join(' ')).toMatch(/plain ASCII characters as a \/regex\/.*"ã" is %C3%A3/);
        const page = S.validateRule(mock('/wiki\/São_Paulo/'));
        expect(page.valid).toBe(true);
        expect(page.warnings).toHaveLength(1);
        expect(page.warnings[0]).toMatch(/^URL pattern: .*"ã" is %C3%A3\. Write that encoded form in the regex, or use a wildcard pattern \(\*ã\*\)/);
        expect(S.validateRule(mock('/wiki\/S%C3%A3o_Paulo/')).warnings).toBeUndefined();
        expect(S.validateRule(mock('*/wiki/São_Paulo')).warnings).toBeUndefined();
    });

    test('a host check (PER-5) sees an internationalised host as a host', () => {
        expect(S.patternNamesHost('*://bücher.de/*')).toBe(true);
    });
});

describe('RB-2: Try a URL agrees with what the page and the network layer do', () => {
    test('an in-page rule written as the address bar shows the URL matches the encoded URL the browser sends', async () => {
        const { send } = await setup();
        const response = await send({ type: 'explainMatch', rule: mock('*/wiki/São_Paulo'), url: ENCODED });
        expect(response.success).toBe(true);
        expect(response.result.matches).toBe(true);
        // and the URL typed as the address bar shows it, which the page would send encoded
        const typed = await send({ type: 'explainMatch', rule: mock('*/wiki/São_Paulo'), url: RAW });
        expect(typed.url).toBe(ENCODED);
        expect(typed.result.matches).toBe(true);
    });

    test('a regex spelling non-ASCII text is not said to match the typed URL, since the request is encoded', async () => {
        const { send } = await setup();
        const response = await send({ type: 'explainMatch', rule: mock('/São_Paulo$/'), url: RAW });
        expect(response.result.matches).toBe(false);
        const url = response.result.checks.find((c) => c.condition === 'url');
        expect(url.detail).toMatch(/spells non-ASCII text.*percent-encoded \(é is %C3%A9\)/);
    });

    test('a network rule with a non-ASCII wildcard is explained as Chrome applies the compiled filter', async () => {
        const { send } = await setup();
        const response = await send({ type: 'explainMatch', rule: headers('*/wiki/São_Paulo'), url: RAW });
        expect(response.network).toBe(true);
        expect(response.result.matches).toBe(true);
    });

    test('a non-ASCII header rule saves, and reaches DNR encoded', async () => {
        const { send, mock: chromeMock } = await setup();
        const saved = await send({ type: 'saveRule', rule: headers('*/wiki/São_Paulo', { dnrRuleId: undefined }) });
        expect(saved.success).toBe(true);
        const dynamic = await chromeMock.chrome.declarativeNetRequest.getDynamicRules();
        expect(dynamic).toHaveLength(1);
        expect(dynamic[0].condition.urlFilter).toBe('*/wiki/S%C3%A3o_Paulo|');
    });
});

// ---- RB-1 -----------------------------------------------------------------------

describe('RB-1: a path-anchored regex on a network rule', () => {
    const anchored = '/^\\/anything\\/rb1/';

    test.each([
        ['^\\/anything', anchored, true],
        ['^/anything', '/^/anything/', true],
        ['^(?:\\/anything)', '/^(?:\\/anything)/', true],
        ['^(\\/anything)', '/^(\\/anything)/', true],
        ['a top-level alternative', '/^\\/anything|https:\\/\\/x/', false],
        ['anchored at the scheme', '/^https?:\\/\\/[^\\/]+\\/anything/', false],
        ['not anchored', '/\\/anything\\/rb1/', false],
        ['not a regex', '/anything/rb1*', false]
    ])('%s: anchored at the path is %s', (label, pattern, expected) => {
        expect(M.regexAnchoredAtPath(pattern)).toBe(expected);
    });

    test('Try a URL does not say a headers rule matches through the relative form Chrome never sees', async () => {
        const { send } = await setup();
        const response = await send({ type: 'explainMatch', rule: headers(anchored), url: 'https://httpbin.org/anything/rb1' });
        expect(response.success).toBe(true);
        expect(response.network).toBe(true);
        expect(response.result.matches).toBe(false);
        const url = response.result.checks.find((c) => c.condition === 'url');
        expect(url.ok).toBe(false);
        expect(url.detail).toMatch(/full URL \(https:\/\/…\), never to the path alone.*Remove the \^/);
        expect(url.detail).not.toMatch(/relative path/);
    });

    test('a query-parameter rule likewise', async () => {
        const { send } = await setup();
        const response = await send({ type: 'explainMatch', rule: queryparams(anchored), url: 'https://httpbin.org/anything/rb1' });
        expect(response.result.matches).toBe(false);
    });

    test('a regex anchored at the scheme still matches, and an in-page rule still tries the relative form', async () => {
        const { send } = await setup();
        const fixed = await send({ type: 'explainMatch', rule: headers('/^https?:\\/\\/[^\\/]+\\/anything\\/rb1/'), url: 'https://httpbin.org/anything/rb1' });
        expect(fixed.result.matches).toBe(true);
        const inPage = await send({ type: 'explainMatch', rule: mock(anchored), url: 'https://httpbin.org/anything/rb1' });
        expect(inPage.result.matches).toBe(true);
    });

    test('the schema refuses it for header and query-parameter rules, with the fix; warns for an all-request rule', () => {
        for (const rule of [headers(anchored), queryparams(anchored)]) {
            const verdict = S.validateRule(rule);
            expect(verdict.valid).toBe(false);
            expect(verdict.errors).toEqual([expect.stringMatching(/^URL pattern: Chrome matches header and query-parameter rules against the full URL .* starting with \^\/ never matches\. Remove the \^, or start the pattern with \^https\?:\\\/\\\/\[\^\\\/\]\+\\\//)]);
        }
        const all = S.validateRule({ name: 'b', type: 'block', enabled: true, appliesTo: 'all', match: { url: anchored, method: '*' } });
        expect(all.valid).toBe(true);
        expect(all.warnings).toEqual([expect.stringMatching(/^URL pattern: .*only ever matches fetch and XHR calls the page writes as a relative URL/)]);
        // An in-page rule is matched against the relative form too: nothing to say.
        expect(S.validateRule(mock(anchored))).toEqual({ valid: true, errors: [] });
    });

    test('the background refuses to save one', async () => {
        const { send } = await setup();
        const saved = await send({ type: 'saveRule', rule: headers(anchored, { dnrRuleId: undefined }) });
        expect(saved.success).toBe(false);
        expect(saved.error).toMatch(/never matches/);
    });
});

// ---- RA-7 -----------------------------------------------------------------------

describe('RA-7: regex verdicts are computed once, by the background, not per frame', () => {
    const { createRuleOracle } = require('../src/rule-oracle');
    const regexRule = (id, url, extra = {}) => ({
        id, name: id, type: 'mock', enabled: true, match: { url, method: '*' },
        response: { statusCode: 200, headers: {}, body: { id }, delay: 0, mode: 'static' }, ...extra
    });

    /** A fresh matcher whose timing probe is counted: it is the only caller of performance.now. */
    function countingMatcher() {
        const calls = { n: 0 };
        const real = globalThis.performance;
        globalThis.performance = { now: () => { calls.n++; return real.now(); } };
        let matcher;
        try {
            jest.isolateModules(() => { matcher = require('../src/matcher'); });
        } finally {
            globalThis.performance = real;
        }
        return { matcher, calls };
    }

    test('the matcher runs a pattern the background judged without the timing probe; an unknown one is still probed', () => {
        const { matcher, calls } = countingMatcher();
        const known = '/^https:\\/\\/api1\\.example\\/v\\d+\\/items/';
        const unknown = '/^https:\\/\\/api2\\.example\\/v\\d+\\/items/';
        matcher.setRegexVerdicts({ [known]: true });
        expect(matcher.matchUrl('https://api1.example/v2/items', known)).toBe(true);
        expect(calls.n).toBe(0);
        expect(matcher.matchUrl('https://api2.example/v2/items', unknown)).toBe(true);
        expect(calls.n).toBeGreaterThan(0);
    });

    test('a refusing verdict is obeyed, and junk in the table is ignored', () => {
        const { matcher, calls } = countingMatcher();
        matcher.setRegexVerdicts({ '/ra7-refused/': false, '/ra7-junk/': 'yes', '*/not-a-regex*': true, '/ra7-ok/': true });
        expect(matcher.matchUrl('https://a.test/ra7-refused', '/ra7-refused/')).toBe(false);
        expect(matcher.matchUrl('https://a.test/ra7-ok', '/ra7-ok/')).toBe(true);
        expect(calls.n).toBe(0);
        expect(matcher.regexSafe('/ra7-junk/')).toBe(true); // no verdict: probed
        expect(calls.n).toBeGreaterThan(0);
        expect(matcher.regexSafe('/(a|a)+$/')).toBe(false);
    });

    test('the background sends a verdict for each regex pattern with the rules, on both channels', async () => {
        const stored = [
            regexRule('safe', '/^https:\\/\\/a\\.test\\/v\\d+\\//'),
            // Stored before the save-time check existed: the verdict refuses it.
            regexRule('slow', '/(a|a)+$/'),
            regexRule('glob', '*/api/*'),
            regexRule('off', '/off/', { enabled: false })
        ];
        const { send, bg } = await setup({ initial: { spliceTapRules: stored } });
        const expected = { '/^https:\\/\\/a\\.test\\/v\\d+\\//': true, '/(a|a)+$/': false };
        const reply = await send({ type: 'getRules', scope: 'interceptor' }, { tab: { id: 1 }, frameId: 0, url: 'https://a.test/' });
        expect(reply.regexVerdicts).toEqual(expected);
        expect(bg._stateMessage().regexVerdicts).toEqual(expected);
        // Extension pages get the full list, and no verdicts they have no use for.
        expect((await send({ type: 'getRules' })).regexVerdicts).toBeUndefined();
    });

    test('the background probes each pattern once per worker, not once per frame', async () => {
        const { send } = await setup({ initial: { spliceTapRules: [regexRule('safe', '/^https:\\/\\/b\\.test\\//')] } });
        const matcher = globalThis.SpliceTapMatcher;
        const real = matcher.regexSafe;
        const spy = jest.fn(real);
        matcher.regexSafe = spy;
        try {
            for (let i = 0; i < 3; i++) await send({ type: 'getRules', scope: 'interceptor' }, { tab: { id: 1 }, frameId: i, url: 'https://b.test/' });
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            matcher.regexSafe = real;
        }
    });

    test('the oracle hands the verdicts to the matcher, and uses them for a redirect\'s $1..$9', () => {
        const pattern = '/\\/api\\/ra7\\/(\\d+)/';
        const isCatastrophicRegex = jest.fn(() => false);
        const setRegexVerdicts = jest.fn(M.setRegexVerdicts);
        const oracle = createRuleOracle({ ...M, isCatastrophicRegex, setRegexVerdicts }, { pageHost: 'a.test' });
        const redirect = {
            id: 'rd', name: 'rd', type: 'redirect', enabled: true,
            match: { url: pattern, method: '*' }, redirect: { destination: 'https://b.test/$1' }
        };
        oracle.setRules([redirect], { [pattern]: true });
        expect(setRegexVerdicts).toHaveBeenCalledWith({ [pattern]: true });
        expect(oracle.answer({ kind: 'match', url: 'https://a.test/api/ra7/5', method: 'GET' })).toMatchObject({ id: 'rd', regexSafe: true });
        expect(isCatastrophicRegex).not.toHaveBeenCalled();
    });

    test('the relay passes the background\'s verdicts to its matcher', async () => {
        const { createRelay } = require('./helpers/relay-harness');
        const refused = '/ra7-relay-refused/';
        const allowed = '/ra7-relay-allowed/';
        const relay = createRelay({
            onMessage: async () => ({
                success: true, active: true, settings: {}, version: 1,
                rules: [regexRule('no', refused), regexRule('yes', allowed)],
                regexVerdicts: { [refused]: false, [allowed]: true }
            })
        });
        await relay.wait(10);
        const ask = (url) => relay.query({ seq: 1, kind: 'match', url, method: 'GET' });
        expect(ask('https://a.test/ra7-relay-refused')).toBeNull(); // the verdict, not the probe (which passes it)
        expect(ask('https://a.test/ra7-relay-allowed')).toMatchObject({ id: 'yes' });
    });
});

// ---- RD-2 ---------------------------------------------------------------------

describe('RD-2: a JSON mock body is served as it was written', () => {
    const { createInterceptor } = require('./helpers/injected-harness');
    // As chrome.storage hands the rule back: the object's keys sorted, and
    // the text exactly as the user typed it.
    const TYPED = '{\n  "zebra": 1,\n  "apple": 2,\n  "mango": {"z": true, "a": [3, 1.50]}\n}';
    const stored = (response = {}) => ({
        id: 'rd2', name: 'rd2', type: 'mock', enabled: true,
        match: { url: '*/api/*', method: '*' },
        response: {
            statusCode: 200, headers: { 'Content-Type': 'application/json' }, delay: 0, mode: 'static',
            body: { apple: 2, mango: { a: [3, 1.5], z: true }, zebra: 1 }, bodyText: TYPED, ...response
        }
    });
    function xhrText(h, url) {
        return new Promise((resolve, reject) => {
            const xhr = h.newXHR();
            const timer = setTimeout(() => reject(new Error('XHR never settled')), 3000);
            xhr.addEventListener('loadend', () => { clearTimeout(timer); resolve(xhr.responseText); });
            xhr.open('GET', url);
            xhr.send();
        });
    }

    test('fetch and XHR serve the text, keys in the order written', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [stored()] });
        const response = await h.fetch('https://example.test/api/rd2');
        expect(await response.text()).toBe(TYPED);
        expect(await xhrText(h, 'https://example.test/api/rd2')).toBe(TYPED);
        expect(h.passthroughCalls).toHaveLength(0);
    });

    test('placeholders are filled in the text, escaped for a JSON string', async () => {
        const text = '{"zebra":"{{request.url}}","apple":"{{request.method}}","n":1}';
        const h = createInterceptor();
        h.syncState({ rules: [stored({ body: { apple: '{{request.method}}', n: 1, zebra: '{{request.url}}' }, bodyText: text })] });
        // A backslash survives in a query string, and would break the JSON raw.
        const url = 'https://example.test/api/rd2?q=\\d+';
        const served = await (await h.fetch(url)).text();
        expect(Object.keys(JSON.parse(served))).toEqual(['zebra', 'apple', 'n']);
        expect(JSON.parse(served)).toEqual({ zebra: url, apple: 'GET', n: 1 });
    });

    test('a rule saved before bodyText is served from its body, as before', async () => {
        const h = createInterceptor();
        const old = stored();
        delete old.response.bodyText;
        h.syncState({ rules: [old] });
        expect(await (await h.fetch('https://example.test/api/rd2')).text()).toBe('{"apple":2,"mango":{"a":[3,1.5],"z":true},"zebra":1}');
    });

    test('a text body is served as it is, whatever else the rule carries', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [stored({ body: 'plain text', bodyText: '{"other":1}' })] });
        expect(await (await h.fetch('https://example.test/api/rd2')).text()).toBe('plain text');
    });

    describe('the schema keeps bodyText the text of the body', () => {
        const rule = (response) => stored(response);
        test('the same JSON, keys and spacing as written, is valid', () => {
            expect(S.validateRule(rule())).toEqual({ valid: true, errors: [] });
            expect(S.validateRule(rule({ body: [{ b: 1, a: 2 }], bodyText: '[{"b":1,"a":2}]' })).valid).toBe(true);
            expect(S.validateRule(rule({ body: { n: 100 }, bodyText: '{"n":1e2}' })).valid).toBe(true);
        });
        test.each([
            ['not a string', { bodyText: 42 }, /must be a string/],
            ['not JSON', { bodyText: '{"zebra":1,' }, /is not valid JSON/],
            ['other JSON', { bodyText: '{"zebra":1,"apple":2,"mango":{}}' }, /is not the same JSON as the body/],
            ['an array for an object', { bodyText: '[1]' }, /is not the same JSON as the body/],
            ['with a text body', { body: 'plain', bodyText: '"plain"' }, /only goes with a JSON object or array body/],
            ['with no body', { body: undefined }, /only goes with a JSON object or array body/]
        ])('%s is refused, on the body field', (label, response, message) => {
            const verdict = S.validateRule(rule(response));
            expect(verdict.valid).toBe(false);
            expect(verdict.errors).toHaveLength(1);
            expect(verdict.errors[0]).toMatch(message);
            expect(verdict.errors[0]).toMatch(/^The response body's text \(bodyText\) .* Remove bodyText, or set it to the body's JSON text\.$/);
        });
    });

    test('the background stores the text with the rule, sends it to tabs, and refuses one that disagrees', async () => {
        const { send } = await setup();
        const saved = await send({ type: 'saveRule', rule: stored() });
        expect(saved.success).toBe(true);
        const forTabs = await send({ type: 'getRules', scope: 'interceptor' });
        expect(forTabs.rules.find((r) => r.id === 'rd2').response.bodyText).toBe(TYPED);

        const stale = stored({ bodyText: '{"zebra":2,"apple":2,"mango":{"z":true,"a":[3,1.5]}}' });
        const refused = await send({ type: 'saveRule', rule: { ...stale, id: 'rd2-stale' } });
        expect(refused.success).toBe(false);
        expect(refused.error).toMatch(/is not the same JSON as the body/);
    });
});
