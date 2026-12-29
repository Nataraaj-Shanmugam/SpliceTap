/**
 * Feature 31: a scenario as code. The MSW file is run here for real (its few
 * imports stood in for) against a real server, with every case of the shared
 * table it says it can do; the other two files have the same middle, and run
 * in their own tools in the "Exports" job.
 */
const { exportCode, HELPERS } = require('../src/exporters/code');
const { exportHar } = require('../src/exporters/har');
const Patch = require('../src/patch');
const har = require('../src/importers/har');
const { cases, startSites, tableFile } = require('./runner/table');

const mock = (id, response, match) => ({ id, name: id, enabled: true, type: 'mock', match: { url: '*/x*', method: '*', ...match }, response: { mode: 'static', statusCode: 200, headers: {}, body: '', ...response } });

/** The generated handlers, with the parts of MSW they use. */
function handlersOf(text) {
    const module = { exports: {} };
    const HttpResponse = class extends Response {};
    HttpResponse.error = () => Response.error();
    const parts = { msw: { http: { all: (path, run) => run }, HttpResponse, bypass: (r) => r } };
    new Function('require', 'module', text)((name) => parts[name], module);
    return module.exports.handlers;
}

describe('what the generated MSW handlers do', () => {
    let sites;
    let handler;
    let left;
    beforeAll(async () => {
        sites = await startSites();
        const file = tableFile(sites);
        const made = exportCode({ tool: 'msw', title: 'Table', rules: file.rules, files: file.files });
        left = made.cannot;
        [handler] = handlersOf(made.text);
    });
    afterAll(() => sites.close());
    const call = async (c) => {
        const request = new Request(sites.base + c.path, { method: c.method, headers: c.headers, body: c.body });
        const work = (async () => {
            const got = await handler({ request: request.clone() });
            const r = got === undefined ? await fetch(request) : got;
            if (r.type === 'error') return { error: 'TypeError' };
            return { status: r.status, statusText: r.statusText, type: r.headers.get('content-type'), shown: r.headers.get('x-shown'), text: c.as === 'bytes' ? Array.from(new Uint8Array(await r.arrayBuffer())).join() : await r.text() };
        })();
        return c.timeout ? Promise.race([work, new Promise((resolve) => setTimeout(resolve, c.timeout, { error: 'timeout' }))]) : work;
    };
    test('what it cannot say is said, by rule', () => {
        const names = new Set(left.map((l) => cases.find((c) => c.rules.some((r) => r.name === l.rule)).name));
        expect(Array.from(names)).toEqual([
            'menu: Drops after half the answer', 'menu: Trickles in', 'menu: A field is missing', 'menu: A field is null', 'menu: A field has another type', 'menu: One field is null, with an error',
            'xhr: half', 'xhr: trickle', 'answer: values filled in', 'answer: request body in the answer', 'change: shuffle', 'change: the server got it, the answer is lost', 'steps: until another call',
            'stream: events by EventSource', 'stream: text in pieces', 'stream: breaks off', 'socket: refused', 'socket: a script', 'socket: messages changed'
        ]);
    });
    const possible = (c) => c.calls && !c.name.startsWith('xhr') && !/one of a graphql batch|random values/.test(c.name);
    test.each(cases.filter(possible).map((c) => [c.name, c]))('%s', async (name, c) => {
        if (left.some((l) => c.rules.some((r) => r.name === l.rule))) return;
        const mine = sites.fill({ calls: c.calls, want: c.want });
        for (let i = 0; i < mine.calls.length; i++) {
            const got = await call(mine.calls[i]);
            const { json, not, ...want } = mine.want[i];
            expect(got).toMatchObject(want);
            if (json) expect(JSON.parse(got.text)).toEqual(json);
            if (not) expect(got.text).not.toBe(not);
        }
    });
});

test('the changes come out as the extension makes them', () => {
    const doc = { items: [{ id: 1, price: 5, tags: ['a'] }, { id: 2, price: 7, tags: [] }], total: 2, deep: { list: [1], more: { list: [2] } } };
    const ops = [
        [{ op: 'set', path: 'items[*].price', value: { a: 1 } }], [{ op: 'remove', path: 'items[*].id' }], [{ op: 'remove', path: 'items[0]' }], [{ op: 'first', path: 'items', n: 1 }],
        [{ op: 'repeat', path: 'items', n: 3 }], [{ op: 'emptyLists' }], [{ op: 'emptyLists', path: 'deep.list' }], [{ op: 'null', path: 'total' }], [{ op: 'negate', path: 'items[*].price' }], [{ op: 'rename', path: 'deep.list', to: 'l' }]
    ];
    for (const list of ops) {
        const { text } = exportCode({ tool: 'msw', title: 't', rules: [mock('a', { mode: 'patch', patch: {}, ops: list })] });
        const lines = /value: \(v\) => \{([\s\S]*?)return v;/.exec(text)[1];
        const run = new Function('v', `${Object.values(HELPERS).join('\n')}\n${lines}\nreturn v;`);
        // Placed at the end or in place, a renamed member means the same.
        expect([list, run(JSON.parse(JSON.stringify(doc)))]).toEqual([list, JSON.parse(Patch.applyAnswerOps(JSON.stringify(doc), list).text)]);
    }
});

test('the files: valid JavaScript, whatever is in the rules', () => {
    const nasty = "'; process.exit() // */ \n\u2028 `${1}` </script> \\";
    const rules = [mock(nasty, { body: nasty, headers: { 'X-A': nasty.replace(/[\n\u2028]/g, '') } }, { url: 'https://a.in/' + nasty }), mock('b', { mode: 'code', code: 'return { status: 200, body: "`" };' })];
    for (const tool of ['playwright', 'msw', 'cypress']) {
        const { text, name } = exportCode({ tool, title: nasty, rules, start: nasty });
        expect(() => new Function('require', 'module', text)).not.toThrow();
        expect(name).toMatch(/^process-exit-1-script\./);
    }
});

test('Playwright: the start page, checks on calls, and what is left out', () => {
    const watches = [
        { id: 'w', name: 'One POST', match: { url: '*/pay*', method: 'POST' }, checks: [{ kind: 'count', op: 'exactly', n: 1 }, { kind: 'body', path: 'amount', op: 'equals', value: 499 }] },
        { id: 'v', name: 'Quick', match: { url: '*' }, checks: [{ kind: 'time', ms: 500 }] }
    ];
    const { text, cannot } = exportCode({ tool: 'playwright', title: 'Expired card', rules: [mock('a')], start: 'https://a.in/cart', watches, shaky: {}, recording: 'Shop' });
    expect(text).toContain("await page.goto('https://a.in/cart');");
    expect(text).toContain("expect(of0.length, 'One POST').toBe(1);");
    expect(text).toContain("toHaveProperty('amount', 499)");
    expect(cannot).toEqual([{ rule: 'Shaky network', reason: 'failures that come at random' }, { rule: 'Shop', reason: 'a recording played back: export it as a HAR file and use page.routeFromHAR()' }, { rule: 'Quick', reason: 'a check on how long the call took' }]);
    expect(text).toContain(' *   Shaky network: failures that come at random');
});

test('a recording as HAR, and back', () => {
    const recording = {
        name: 'Shop', calls: [
            { method: 'GET', url: 'https://a.in/api/list?page=1', at: 1000, ms: 40, status: 200, response: { statusCode: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body: '{"a":1}', raw: true } },
            { method: 'POST', url: 'https://a.in/api/pay', at: 2000, ms: 10, requestBody: '{"b":2}', status: 500, response: { statusCode: 500, headers: { 'content-type': 'text/plain' }, body: 'no' } },
            { method: 'GET', url: 'https://a.in/pic', at: 3000, status: 200, response: { statusCode: 200, headers: {}, file: { id: 'f', type: 'image/png', size: 3 } } },
            { method: 'GET', url: 'https://a.in/gone', at: 4000, status: 0, response: { fault: { kind: 'offline' } } },
            { method: 'GET', url: 'https://a.in/big', at: 5000, status: 200, response: null, note: 'Its answer is larger than 5 MB' }
        ]
    };
    const out = exportHar({ recording, app: '0.2.0', bodyOf: () => ({ base64: 'AQID' }) });
    expect(out.entries).toBe(3);
    expect(out.cannot).toEqual([{ rule: 'GET https://a.in/gone', reason: 'it got no answer, and a HAR file has no place for that' }, { rule: 'GET https://a.in/big', reason: 'Its answer is larger than 5 MB' }]);
    const back = har.convert(JSON.parse(out.text), {});
    expect(back.rules.length).toBeGreaterThanOrEqual(2);
    expect(back.rules.map((r) => r.response.statusCode)).toEqual(expect.arrayContaining([200, 500]));
    const plain = exportHar({ rules: [mock('one', { body: 'x' }, { url: 'https://a.in/one' }), mock('many')] });
    expect(plain.entries).toBe(1);
    expect(plain.cannot).toMatchObject([{ rule: 'many' }]);
});

describe('as the extension does it', () => {
    const run = async (rules, url = 'https://x.test/x/1') => {
        const [handler] = handlersOf(exportCode({ tool: 'msw', title: 'T', rules }).text);
        const from = Date.now();
        const got = await handler({ request: new Request(url) });
        return { status: got && got.status, text: got && await got.text(), ms: Date.now() - from };
    };
    const slow = (id, delayMs) => ({ id, name: id, enabled: true, type: 'delay', match: { url: '*/x*', method: '*' }, delayMs, then: 'continue' });
    test('the first delay is the one that counts, as in the list', async () => {
        const got = await run([slow('a', 60), slow('b', 5000), mock('m', { body: 'now' })]);
        expect([got.status, got.text]).toEqual([200, 'now']);
        expect(got.ms).toBeLessThan(2000);
        expect(got.ms).toBeGreaterThanOrEqual(55);
    });
    test('the first "send elsewhere" is the one that counts', async () => {
        const to = (id, destination) => ({ id, name: id, enabled: true, type: 'redirect', match: { url: '*/x*', method: '*' }, redirect: { destination }, then: 'continue' });
        const asked = [];
        const real = globalThis.fetch;
        globalThis.fetch = async (r) => { asked.push(r.url); return new Response('there'); };
        try {
            expect((await run([to('a', 'https://one.test/'), to('b', 'https://two.test/')])).text).toBe('there');
        } finally { globalThis.fetch = real; }
        expect(asked).toEqual(['https://one.test/']);
    });
    test('Playwright: a rule for calls leaves the page itself and its pictures alone', async () => {
        const { text } = exportCode({ tool: 'playwright', title: 'T', rules: [{ id: 'b', name: 'b', enabled: true, type: 'block', match: { url: '*x.test*', method: '*' } }] });
        const module = { exports: {} };
        new Function('require', 'module', text)(() => ({ test() {}, expect() {} }), module);
        let handler;
        await module.exports.setUp({ route: async (_url, fn) => { handler = fn; } });
        const ask = async (type) => {
            let out = '';
            const route = { request: () => ({ url: () => 'https://x.test/x', method: () => 'GET', headers: () => ({}), postData: () => null, resourceType: () => type }), abort: async () => { out = 'failed'; }, fallback: async () => { out = 'real'; } };
            await handler(route);
            return out;
        };
        expect([await ask('document'), await ask('image'), await ask('fetch'), await ask('xhr')]).toEqual(['real', 'real', 'failed', 'failed']);
    });
});
