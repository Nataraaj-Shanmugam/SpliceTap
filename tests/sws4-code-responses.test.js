/**
 * SWS-4 (fifth pass): code responses no longer compile stored strings into
 * functions in the page. They run as a user script that the background
 * registers through chrome.userScripts (service_worker/code-responses.js),
 * in the USER_SCRIPT world (src/code-bridge.js); the interceptor asks for a
 * run over the document, and never holds the code.
 */
/* global structuredClone */

const fs = require('fs');
const path = require('path');
const { createInterceptor } = require('./helpers/injected-harness');
const { loadEsmModule } = require('./helpers/load-esm');
const bridgeApi = require('../src/code-bridge.js');
const oracleApi = require('../src/rule-oracle.js');
const matcher = require('../src/matcher.js');

const ROOT = path.resolve(__dirname, '..');
const codeResponses = loadEsmModule(path.join(ROOT, 'service_worker', 'code-responses.js'));

const CODE_ON = { allowCodeResponses: true };
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function codeRule(code, overrides = {}) {
    return {
        id: 'c1', name: 'Code rule', enabled: true, type: 'mock',
        match: { url: '*/api/code*', method: '*' },
        response: { mode: 'code', code, delay: 0, statusCode: 200, headers: {} },
        ...overrides
    };
}

function withRules(rules, settings, options) {
    const h = createInterceptor(options);
    h.syncState({ rules, settings });
    return h;
}

describe('SWS-4: nothing is compiled in the page', () => {
    test('injected.js has no AsyncFunction, Function or eval route left', () => {
        const src = fs.readFileSync(path.join(ROOT, 'content', 'injected.js'), 'utf8');
        expect(src).not.toMatch(/AsyncFunction\s*[,)]|reflectConstruct\(\s*AsyncFunction|new Function\b|\beval\s*\(/);
        for (const bundle of ['main-world.bundle.js', 'relay.bundle.js']) {
            const text = fs.readFileSync(path.join(ROOT, 'content', bundle), 'utf8');
            expect(text).not.toMatch(/reflectConstruct\(\s*AsyncFunction|new Function\b/);
        }
    });

    test('the code never crosses into the page: the relay answers with a key', async () => {
        const secret = 'return { token: "CODE-SECRET-4411" };';
        const h = withRules([codeRule(secret)], CODE_ON);
        const answers = h.collect(h.channels.answer);
        const runs = h.collect('__splicetap_code_run__');
        const res = await h.fetch('https://example.test/api/code');
        expect(await res.json()).toEqual({ token: 'CODE-SECRET-4411' });
        expect(answers.length).toBeGreaterThan(0);
        expect(JSON.stringify(answers)).not.toContain('CODE-SECRET-4411');
        expect(JSON.stringify(answers)).toContain(codeResponses.codeKey(secret));
        expect(runs).toHaveLength(1);
        expect(JSON.stringify(runs)).not.toContain('CODE-SECRET-4411');
        expect(runs[0].key).toBe(codeResponses.codeKey(secret));
    });
});

describe('SWS-4: when the code cannot run, the request goes to the network with a note', () => {
    test('user scripts not allowed: the bridge is absent', async () => {
        const h = withRules([codeRule('return "mock";')], CODE_ON, { userScripts: false });
        const logged = h.collect(h.channels.log);
        const res = await h.fetch('https://example.test/api/code');
        expect(await res.json()).toEqual({ origin: true });
        await settle();
        expect(logged).toEqual([expect.objectContaining({
            ruleId: 'c1',
            note: expect.stringContaining('Allow User Scripts'),
            finalStatus: 200
        })]);
    });

    test('code edited after the page loaded: reload to use it', async () => {
        const h = withRules([codeRule('return "old";')], CODE_ON);
        // The relay has the new code; this page's user script still has the old.
        h.oracle.setRules([codeRule('return "new";')]);
        const logged = h.collect(h.channels.log);
        const res = await h.fetch('https://example.test/api/code');
        expect(await res.json()).toEqual({ origin: true });
        await settle();
        expect(logged[0].note).toBe('This code response changed after the page loaded; reload the page to use it');
    });

    test('code responses off: nothing is registered, and the note says Settings', async () => {
        const h = withRules([codeRule('return "mock";')], { allowCodeResponses: false });
        const runs = h.collect('__splicetap_code_run__');
        const logged = h.collect(h.channels.log);
        await h.fetch('https://example.test/api/code');
        await settle();
        expect(runs).toHaveLength(0);
        expect(logged[0].note).toBe('Code responses are turned off in Settings');
    });

    test('a value that cannot be cloned is reported, not served', async () => {
        const h = withRules([codeRule('return { body: () => 1 };')], CODE_ON);
        const logged = h.collect(h.channels.log);
        const res = await h.fetch('https://example.test/api/code');
        expect(await res.json()).toEqual({ origin: true });
        await settle();
        expect(logged[0].note).toMatch(/^Code response threw: it returned a value that cannot be handed back to the page/);
    });
});

describe('SWS-4: the code key is the same everywhere', () => {
    const samples = ['', 'return 1;', 'return "é—ü ☃ 𝄞";', 'x'.repeat(10000), 'return { a: [1, 2, 3] };\n// end'];
    test.each(samples.map((s) => [s.slice(0, 20), s]))('%s', (label, text) => {
        const key = codeResponses.codeKey(text);
        expect(key).toMatch(/^[0-9a-f]{8}$/);
        expect(bridgeApi.codeKey(text)).toBe(key);
        expect(oracleApi.codeKey(text)).toBe(key);
    });

    test('different code, different key', () => {
        expect(codeResponses.codeKey('return 1;')).not.toBe(codeResponses.codeKey('return 2;'));
    });
});

describe('SWS-4: the bridge (src/code-bridge.js)', () => {
    function bridgeOn() {
        const doc = new EventTarget();
        const replies = [];
        doc.addEventListener('__splicetap_code_result__', (e) => replies.push(e.detail));
        const bridge = bridgeApi.install(doc, (v) => (v === undefined ? undefined : structuredClone(v)));
        const run = (detail) => doc.dispatchEvent(new CustomEvent('__splicetap_code_run__', { detail }));
        return { doc, bridge, replies, run };
    }

    test('it answers the ping by cancelling it', () => {
        const { doc } = bridgeOn();
        const ping = new CustomEvent('__splicetap_code_ping__', { cancelable: true });
        expect(doc.dispatchEvent(ping)).toBe(false);
    });

    test('missing, invalid, threw and ok', async () => {
        const { bridge, replies, run } = bridgeOn();
        bridge.expect([['bad', bridgeApi.codeKey('return {;')], ['ok', bridgeApi.codeKey('A')], ['boom', bridgeApi.codeKey('B')]]);
        bridge.define('ok', 'A', async (request) => ({ got: request.url }));
        bridge.define('boom', 'B', async () => { throw new TypeError('nope'); });
        run({ seq: 1, ruleId: 'gone', key: '00000000', request: {} });
        run({ seq: 2, ruleId: 'bad', key: bridgeApi.codeKey('return {;'), request: {} });
        run({ seq: 3, ruleId: 'boom', key: bridgeApi.codeKey('B'), request: {} });
        run({ seq: 4, ruleId: 'ok', key: bridgeApi.codeKey('A'), request: { url: 'u' } });
        run({ seq: 5, ruleId: 'ok', key: bridgeApi.codeKey('A-edited'), request: {} });
        run({ nope: true });
        await settle();
        const bySeq = Object.fromEntries(replies.map((r) => [r.seq, r]));
        expect(bySeq[1]).toEqual({ seq: 1, missing: true });
        expect(bySeq[2]).toEqual({ seq: 2, invalid: true });
        expect(bySeq[3]).toEqual({ seq: 3, ok: false, error: 'nope' });
        expect(bySeq[4]).toEqual({ seq: 4, ok: true, value: { got: 'u' } });
        expect(bySeq[5]).toEqual({ seq: 5, missing: true });
        expect(replies).toHaveLength(5);
    });

    test('an envelope\'s Headers become a plain object before the clone', () => {
        const out = bridgeApi.cloneable({ headers: new Headers({ 'X-A': '1' }), body: 'b' });
        expect(out).toEqual({ headers: { 'x-a': '1' }, body: 'b' });
        expect(() => structuredClone(out)).not.toThrow();
    });
});

describe('SWS-4: registration (service_worker/code-responses.js)', () => {
    function userScriptsMock({ withExecute = true } = {}) {
        const state = { registered: [], executed: [], unregistered: 0 };
        const api = {
            getScripts: jest.fn(async (filter) => state.registered.filter((s) => !filter || !filter.ids || filter.ids.includes(s.id))),
            register: jest.fn(async (scripts) => { state.registered.push(...scripts); }),
            unregister: jest.fn(async () => { state.registered = []; state.unregistered++; })
        };
        if (withExecute) api.execute = jest.fn(async (injection) => { state.executed.push(injection); return []; });
        return { api, state };
    }

    let saved;
    beforeEach(() => { saved = globalThis.chrome; });
    afterEach(() => { globalThis.chrome = saved; });

    function install(api, tabs = [{ id: 7 }, { id: 9 }]) {
        globalThis.chrome = { userScripts: api, tabs: { query: jest.fn(async () => tabs) } };
    }

    const rules = [
        codeRule('return 1;', { id: 'a' }),
        codeRule('return 2;', { id: 'off', enabled: false }),
        codeRule('return 3;', { id: 'grouped' }),
        { id: 'static', enabled: true, type: 'mock', match: { url: '*' }, response: { mode: 'static', body: 'x' } },
        codeRule('   ', { id: 'blank' })
    ];
    const isEffective = (rule) => rule.id !== 'grouped';

    test('unavailable until the user allows user scripts', async () => {
        globalThis.chrome = {};
        expect(await codeResponses.syncCodeResponses({ rules, active: true, settings: CODE_ON })).toEqual({ available: false, registered: 0, signature: null });
        globalThis.chrome = { userScripts: { getScripts: async () => { throw new Error('not allowed'); } } };
        expect((await codeResponses.syncCodeResponses({ rules, active: true, settings: CODE_ON })).available).toBe(false);
    });

    test('one USER_SCRIPT-world script: the bridge, the list, then each effective code rule', async () => {
        const { api, state } = userScriptsMock();
        install(api);
        const out = await codeResponses.syncCodeResponses({ rules, active: true, settings: CODE_ON, isEffective });
        expect(out).toMatchObject({ available: true, registered: 1 });
        expect(state.registered).toHaveLength(1);
        const script = state.registered[0];
        expect(script).toMatchObject({ id: 'splicetap-code-responses', world: 'USER_SCRIPT', runAt: 'document_start', allFrames: true, matches: ['<all_urls>'] });
        expect(script.js[0]).toEqual({ file: 'src/code-bridge.js' });
        expect(script.js[1].code).toContain(`["a","${codeResponses.codeKey('return 1;')}"]`);
        expect(script.js).toHaveLength(3);
        expect(script.js[2].code).toContain('return 1;');
        // Open tabs get it now, in every frame.
        expect(state.executed.map((e) => e.target)).toEqual([{ tabId: 7, allFrames: true }, { tabId: 9, allFrames: true }]);
        expect(state.executed[0].world).toBe('USER_SCRIPT');
    });

    test('the file the registration names exists, and ships', () => {
        expect(fs.existsSync(path.join(ROOT, codeResponses.BRIDGE_FILE))).toBe(true);
    });

    test('nothing registered when code responses are off, SpliceTap is off, or no rule uses code', async () => {
        for (const state of [{ active: true, settings: {} }, { active: false, settings: CODE_ON }, { active: true, settings: CODE_ON, rules: [rules[3]] }]) {
            const mock = userScriptsMock();
            mock.state.registered.push({ id: 'splicetap-code-responses' });
            install(mock.api);
            const out = await codeResponses.syncCodeResponses({ rules, ...state });
            expect(out).toMatchObject({ available: true, registered: 0 });
            expect(mock.state.registered).toEqual([]);
            expect(mock.state.executed).toEqual([]);
        }
    });

    test('an unchanged state registers nothing again; a changed one does', async () => {
        const { api, state } = userScriptsMock();
        install(api);
        const first = await codeResponses.syncCodeResponses({ rules, active: true, settings: CODE_ON, isEffective });
        const again = await codeResponses.syncCodeResponses({ rules, active: true, settings: CODE_ON, isEffective, lastSignature: first.signature });
        expect(again.unchanged).toBe(true);
        expect(api.register).toHaveBeenCalledTimes(1);
        const edited = rules.map((r) => (r.id === 'a' ? codeRule('return 11;', { id: 'a' }) : r));
        const third = await codeResponses.syncCodeResponses({ rules: edited, active: true, settings: CODE_ON, isEffective, lastSignature: first.signature });
        expect(third.signature).not.toBe(first.signature);
        expect(api.register).toHaveBeenCalledTimes(2);
        expect(state.registered).toHaveLength(1);
    });

    test('without userScripts.execute (Chrome before 135) the registration still happens', async () => {
        const { api, state } = userScriptsMock({ withExecute: false });
        install(api);
        expect((await codeResponses.syncCodeResponses({ rules, active: true, settings: CODE_ON })).registered).toBe(2);
        expect(state.registered).toHaveLength(1);
    });

    test('a registration Chrome refuses is reported, not thrown', async () => {
        const { api } = userScriptsMock();
        api.register = jest.fn(async () => { throw new Error('Invalid script'); });
        install(api);
        expect(await codeResponses.syncCodeResponses({ rules, active: true, settings: CODE_ON })).toMatchObject({ available: true, registered: 0, error: 'Invalid script' });
    });

    test('the entries run as scripts define what the bridge serves', async () => {
        const doc = new EventTarget();
        const world = { __spliceTapCodeBridge: bridgeApi.install(doc, (v) => structuredClone(v)) };
        const wanted = codeResponses.codeRules([codeRule('return { n: request.n * 2 };')]);
        new Function('globalThis', codeResponses.expectEntry(wanted))(world);
        new Function('globalThis', codeResponses.codeEntry(wanted[0]))(world);
        const replies = [];
        doc.addEventListener('__splicetap_code_result__', (e) => replies.push(e.detail));
        doc.dispatchEvent(new CustomEvent('__splicetap_code_run__', {
            detail: { seq: 1, ruleId: 'c1', key: codeResponses.codeKey('return { n: request.n * 2 };'), request: { n: 21 } }
        }));
        await settle();
        expect(replies).toEqual([{ seq: 1, ok: true, value: { n: 42 } }]);
    });
});

describe('SWS-4: the oracle hands the page a key, not the code', () => {
    test('a matched code rule arrives with codeKey and an empty code', () => {
        const oracle = oracleApi.createRuleOracle(matcher, { pageHost: 'example.test' });
        oracle.setRules([codeRule('return "x";')]);
        const rule = oracle.answer({ kind: 'match', url: 'https://example.test/api/code', method: 'GET', headers: {}, pageHost: 'example.test' });
        expect(rule.response.code).toBe('');
        expect(rule.response.codeKey).toBe(oracleApi.codeKey('return "x";'));
        // The oracle's own copy is untouched.
        expect(oracle.rules()[0].response.code).toBe('return "x";');
    });
});
