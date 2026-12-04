/**
 * REL-7 (fifth pass): the page-world bundle, which Chrome injects into every
 * frame of every page, does without src/matcher.js. Matching was already the
 * relay's (SWS-1); the ReDoS verdict a regex redirect's $1..$9 substitution
 * needs now comes with the relay's answer as `regexSafe`.
 */
const fs = require('fs');
const path = require('path');
const { BUNDLES } = require('../scripts/build-bundles');
const matcher = require('../src/matcher.js');
const { createRuleOracle } = require('../src/rule-oracle.js');
const { createInterceptor } = require('./helpers/injected-harness');

const ROOT = path.join(__dirname, '..');

function redirectRule(url, destination, id = 'rd') {
    return { id, name: 'Redirect', enabled: true, type: 'redirect', match: { url, method: '*' }, redirect: { destination } };
}

describe('REL-7: the MAIN-world bundle', () => {
    const main = BUNDLES.find((b) => b.world === 'MAIN');
    const relay = BUNDLES.find((b) => b.world === 'ISOLATED');

    test('does not load the matcher; the relay does', () => {
        expect(main.sources).not.toContain('src/matcher.js');
        expect(relay.sources).toContain('src/matcher.js');
        const text = fs.readFileSync(path.join(ROOT, main.out), 'utf8');
        expect(text).not.toContain('// ---- src/matcher.js ----');
        expect(text).not.toMatch(/function isCatastrophicRegex\b/);
    });
});

describe('REL-7: the relay answers with the ReDoS verdict', () => {
    test('a matched /regex/ redirect carries regexSafe: true', () => {
        const oracle = createRuleOracle(matcher, { pageHost: 'example.test' });
        oracle.setRules([redirectRule('/\\/api\\/old\\/(\\d+)/', 'http://localhost:3000/echo?id=$1')]);
        const rule = oracle.answer({ kind: 'match', url: 'https://example.test/api/old/5', method: 'GET' });
        expect(rule).toMatchObject({ id: 'rd', regexSafe: true });
    });

    test('a wildcard or substring pattern carries no verdict', () => {
        const oracle = createRuleOracle(matcher, { pageHost: 'example.test' });
        oracle.setRules([redirectRule('*/api/old/*', 'http://localhost:3000/echo')]);
        const rule = oracle.answer({ kind: 'match', url: 'https://example.test/api/old/5', method: 'GET' });
        expect(rule.id).toBe('rd');
        expect(rule).not.toHaveProperty('regexSafe');
    });

    test('the verdict is the matcher\'s, once per pattern while the rules stand', () => {
        const spy = jest.fn(matcher.isCatastrophicRegex);
        const oracle = createRuleOracle({ ...matcher, isCatastrophicRegex: spy }, { pageHost: 'example.test' });
        oracle.setRules([redirectRule('/\\/api\\/old\\/(\\d+)/', 'http://localhost:3000/echo?id=$1')]);
        for (let i = 0; i < 3; i++) oracle.answer({ kind: 'match', url: `https://example.test/api/old/${i}`, method: 'GET' });
        expect(spy).toHaveBeenCalledTimes(1);
        oracle.setRules([redirectRule('/\\/api\\/old\\/(\\d+)/', 'http://localhost:3000/v2/$1', 'rd2')]);
        oracle.answer({ kind: 'match', url: 'https://example.test/api/old/9', method: 'GET' });
        expect(spy).toHaveBeenCalledTimes(2);
    });

    test('a matcher that says unsafe (or throws) leaves the plain destination', () => {
        for (const isCatastrophicRegex of [() => true, () => { throw new Error('probe failed'); }]) {
            const oracle = createRuleOracle({ ...matcher, isCatastrophicRegex }, { pageHost: 'example.test' });
            oracle.setRules([redirectRule('/\\/api\\/old\\/(\\d+)/', 'http://localhost:3000/echo?id=$1')]);
            expect(oracle.answer({ kind: 'match', url: 'https://example.test/api/old/5', method: 'GET' }).regexSafe).toBe(false);
        }
    });
});

describe('REL-7: the interceptor substitutes $1..$9 only on the relay\'s word', () => {
    test('end to end through the harness relay: captures are substituted', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [redirectRule('/\\/api\\/old\\/(\\d+)/', 'http://localhost:3000/echo?id=$1')] });
        await h.fetch('https://example.test/api/old/42');
        expect(String(h.passthroughCalls[0][0])).toBe('http://localhost:3000/echo?id=42');
    });

    test('the interceptor holds no matcher of its own', () => {
        const h = createInterceptor();
        expect(h.window.SpliceTapMatcher).toBeUndefined();
    });
});
