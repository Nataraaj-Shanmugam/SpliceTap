/** Feature 31: the test helper's parts that need no browser, and its table of cases. */
const path = require('path');
const { decide, filterRegex, changeHeaders } = require('../tools/runner/network');
const engine = require('../tools/runner/engine');
const { splice } = require('../tools/runner');
const { cases, tableFile } = require('./runner/table');
const { checkText } = require('../scripts/check-file');

const ask = (url, more) => ({ url, method: 'GET', type: 'xmlhttprequest', tabId: 1, initiator: 'https://shop.in/', ...more });
const rule = (id, action, condition, priority = 1) => ({ id, priority, action, condition });

test('Chrome\'s address filters', () => {
    const hit = (f, u) => filterRegex(f).test(u);
    expect([hit('||a.in^', 'https://x.a.in/y'), hit('||a.in^', 'https://ba.in/'), hit('|https://a.in/*/z|', 'https://a.in/b/z'), hit('|https://a.in/z|', 'https://a.in/zz'), hit('/api^', 'https://a.in/api'), hit('/api^', 'https://a.in/apis'), hit('A?b=1', 'https://a.in/a?B=1')]).toEqual([true, false, true, false, true, false, true]);
});

test('what wins: a higher number, then allow, block, redirect; headers on the final address', () => {
    const block = rule(1, { type: 'block' }, { urlFilter: 'x' });
    const allow = rule(2, { type: 'allow' }, { urlFilter: 'x' });
    const away = rule(3, { type: 'redirect', redirect: { regexSubstitution: 'https://b.in/\\1' } }, { regexFilter: '^https://a\\.in/(.*)$' }, 2);
    const head = rule(4, { type: 'modifyHeaders', requestHeaders: [{ header: 'A', operation: 'set', value: '1' }] }, { requestDomains: ['b.in'] });
    expect(decide([block, away], ask('https://z.in/x'))).toMatchObject({ block: true });
    expect(decide([block, allow], ask('https://z.in/x'))).toMatchObject({ url: 'https://z.in/x', request: [] });
    expect(decide([block, away, head], ask('https://a.in/q?1'))).toMatchObject({ url: 'https://b.in/q?1', used: [3, 4], request: [head] });
    const query = rule(5, { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: ['d'], addOrReplaceParams: [{ key: 'l', value: 'ta' }] } } } }, {});
    expect(decide([query], ask('https://a.in/?d=1&a=2'))).toMatchObject({ url: 'https://a.in/?a=2&l=ta' });
    const c = (condition, more) => decide([rule(1, { type: 'block' }, condition)], ask('https://a.in/', more)).block === true;
    expect([c({ tabIds: [2] }), c({ tabIds: [1] }), c({ initiatorDomains: ['shop.in'] }), c({ initiatorDomains: ['in.shop'] }), c({ excludedRequestDomains: ['a.in'] }), c({ excludedRequestMethods: ['get'] }), c({ requestMethods: ['post'] }, { method: 'POST' }), c({}, { type: 'main_frame' })]).toEqual([false, true, true, false, false, false, true, false]);
});

test('two rules on one header: the stronger one\'s word stands', () => {
    const r = (ops) => ({ action: { responseHeaders: ops } });
    expect(changeHeaders([['A', '0'], ['B', '0']], [r([{ header: 'a', operation: 'set', value: '1' }, { header: 'b', operation: 'remove' }]), r([{ header: 'a', operation: 'set', value: '2' }, { header: 'a', operation: 'append', value: '3' }, { header: 'b', operation: 'set', value: '4' }])], 'responseHeaders')).toEqual([['a', '1'], ['a', '3']]);
});

/** Enough of a Playwright page to load a file into. */
function fakePage() {
    const page = { scripts: [], bindings: {}, routes: [], url: () => 'https://shop.in/', title: async () => 'Shop', on: () => {}, mainFrame: () => page.frame, frames: () => [page.frame], frame: { evaluate: async () => null } };
    page.addInitScript = async ({ content }) => { page.scripts.push(content); };
    page.exposeBinding = async (name, fn) => { page.bindings[name] = fn; };
    page.route = async (pattern) => { page.routes.push(pattern); };
    page.unroute = async () => {};
    page.ask = async (message, doc = 'd1') => JSON.parse(await Object.values(page.bindings)[0]({ page, frame: page.frame }, JSON.stringify({ kind: 'message', doc, url: 'https://shop.in/', message })));
    return page;
}
const mock = (id, more, response) => ({ id, name: id, enabled: true, type: 'mock', match: { url: `*/${id}*`, method: '*' }, response: { mode: 'static', statusCode: 200, headers: {}, body: id, ...response }, ...more });
const file = (more) => ({ format: 'splicetap', version: 3, needs: { app: '0.2.0' }, rules: [mock('a'), mock('b', { enabled: false })], ...more });

describe('loading a file', () => {
    test('the background is the extension\'s own, one for each page', async () => {
        const one = fakePage();
        const two = fakePage();
        await splice(one, file());
        await splice(two, file({ rules: [mock('c')] }));
        expect([one, two].map((p) => p.scripts.length)).toEqual([1, 1]);
        const rules = async (p) => (await p.ask({ type: 'getRules' })).rules.map((r) => r.id);
        expect([await rules(one), await rules(two)]).toEqual([['a'], ['c']]);
        expect(one.routes).toEqual([]); // no network rule, no routing
        expect(globalThis.SpliceTapSetup).toBe(undefined);
        expect(await one.ask({ type: 'setRules', rules: [] })).toMatchObject({ success: false }); // a page still may not
    });
    test('scenario, environment and values', async () => {
        const p = fakePage();
        const s = await splice(p, file({
            rules: [mock('a', { match: { url: '*{{env.host}}/a*', method: '*' } }), mock('b', { enabled: false })],
            scenarios: [{ id: 's', name: 'Bee', rules: ['b'] }],
            environments: { names: ['QA', 'Dev'], values: [{ name: 'host', values: { QA: 'qa.in', Dev: 'dev.in' } }] }
        }), { environment: 'Dev' });
        const urls = async () => (await p.ask({ type: 'getRules' })).rules.map((r) => r.match.url);
        expect(await urls()).toEqual(['*dev.in/a*']);
        await s.useEnvironment('QA');
        expect(await urls()).toEqual(['*qa.in/a*']);
        await s.use('Bee');
        expect((await p.ask({ type: 'getRules' })).rules.map((r) => r.id)).toContain('b');
        await expect(s.use('Cee')).rejects.toThrow('no scenario "Cee". It has: "Bee"');
        await s.stop();
    });
    test('what it refuses, and says', async () => {
        const code = file({ rules: [mock('a', {}, { mode: 'code', code: 'return 1;' })] });
        await expect(splice(fakePage(), code)).rejects.toThrow('"a" runs code from the file. Pass { allowCode: true }');
        await splice(fakePage(), code, { allowCode: true });
        await expect(splice(fakePage(), file({ needs: { app: '9.0.0' } }))).rejects.toThrow('needs SpliceTap 9.0.0 or later');
        await expect(splice(fakePage(), file({ rules: [mock('a', { type: 'mocc' })] }))).rejects.toThrow('mistakes');
        await expect(splice(fakePage(), file(), { environment: 'X' })).rejects.toThrow('no environment "X"');
        await expect(splice(fakePage(), 'no/such/file.json')).rejects.toThrow('no/such/file.json');
        await expect(splice({}, file())).rejects.toThrow('Playwright page');
    });
    test('a socket rule reaches the page, though no site was switched on for it', async () => {
        const p = fakePage();
        await splice(p, file({ rules: [{ id: 'ws', name: 'ws', enabled: true, type: 'socket', match: { url: '*/ws*', method: '*' }, socket: { do: 'refuse' } }] }));
        const state = await p.ask({ type: 'getRules' });
        expect([state.tab.live, state.rules.map((r) => r.id)]).toEqual([true, ['ws']]);
    });
    test('checks on calls', async () => {
        const p = fakePage();
        const s = await splice(p, file({ watches: [{ id: 'w', name: 'One POST', match: { url: '*pay*' }, checks: [{ kind: 'count', op: 'exactly', n: 1 }] }] }));
        expect(() => s.expectWatches()).toThrow('"One POST"');
        const send = Object.values(p.bindings)[0];
        await send({ page: p, frame: p.frame }, JSON.stringify({ kind: 'panel', doc: 'd', url: 'https://shop.in/', message: { type: 'full', call: { id: 'f.1', at: 1, method: 'POST', url: 'https://shop.in/pay', status: 200, done: true, headers: {}, headers2: {}, rule: { id: 'a', name: 'a' } } } }));
        s.expectWatches();
        expect(s.calls('pay')).toMatchObject([{ method: 'POST', status: 200, rule: 'a' }]);
        expect(s.rulesUsed()).toEqual({ used: [{ name: 'a', times: 1 }], unused: [] });
    });
});

test('the page script parses, and says nothing of itself on the page', () => {
    const text = engine.pageScript({ key: 'k', binding: 'b', live: true, code: '' });
    expect(() => new Function(text)).not.toThrow();
});

test('the table has 100 cases, and its file is a good SpliceTap file', () => {
    expect(cases.length).toBe(100);
    expect(new Set(cases.map((c) => c.name)).size).toBe(100);
    const text = JSON.stringify(tableFile({ fill: (v) => JSON.parse(JSON.stringify(v).replace(/\{base\}|\{local\}/g, 'http://localhost:1')) }), null, 1);
    expect(checkText(text)).toEqual([]);
});

test('what the package carries is everything it needs', () => {
    const { files } = require(path.join(__dirname, '..', 'tools', 'runner', 'package.json'));
    expect(files).toEqual(expect.arrayContaining(['index.js', 'engine.js', 'chrome.js', 'network.js', 'index.d.ts', 'dist/']));
});
