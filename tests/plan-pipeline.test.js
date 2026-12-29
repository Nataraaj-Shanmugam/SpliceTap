/**
 * What happens to one call, for fetch and XHR alike: src/pipeline.js with
 * src/tab-plan.js, through the shipped interceptor (features 7, 9 to 16, 20,
 * 26's groundwork and 30).
 */
const { createInterceptor } = require('./helpers/injected-harness');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const URL1 = 'https://example.test/api/orders?page=2';
const REAL = { total: 2, orders: [{ id: 12345678901234567, status: 'paid' }, { id: 2, status: 'paid' }] };
const json = (value, status = 200, headers = {}) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const at = (extra) => ({ url: '*/api/*', method: '*', ...extra });
const mock = (response, extra) => ({ id: 'm', name: 'M', enabled: true, type: 'mock', match: at(), response: { statusCode: 200, headers: {}, body: '', ...response }, ...extra });
const delay = (ms, extra) => ({ id: 'd', name: 'D', enabled: true, type: 'delay', match: at(), delayMs: ms, ...extra });
const redirect = (r, extra) => ({ id: 'r', name: 'R', enabled: true, type: 'redirect', match: at(), redirect: typeof r === 'string' ? { destination: r } : r, ...extra });
const block = (extra) => ({ id: 'b', name: 'B', enabled: true, type: 'block', match: at(), ...extra });

/** An interceptor with `rules`; `server(url, init)` stands in for the network. */
function page(rules, { server = () => json(REAL), tab, settings = {}, ...options } = {}) {
    const sent = [];
    const h = createInterceptor({
        ...options,
        // A call nothing touches leaves through the page's own XHR.
        xhrResponder: async (request) => {
            const seen = { url: request.url, method: request.method, headers: {}, body: request.body };
            sent.push(seen);
            const r = await server(seen);
            return { status: r.status, statusText: r.statusText, headers: Object.fromEntries(r.headers), body: await r.text() };
        },
        originalFetch: async (input, init) => {
            const request = new Request(input, init);
            const seen = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: request.method === 'GET' || request.method === 'HEAD' ? null : await request.text() };
            sent.push(seen);
            return server(seen, init);
        }
    });
    h.syncState({ rules, tab, settings });
    const log = h.collect(h.channels.log);
    const viaFetch = async (url, init = {}) => {
        const started = Date.now();
        try {
            const r = await h.fetch(url, init);
            const out = { status: r.status, headers: Object.fromEntries(r.headers), url: r.url };
            try { out.text = await r.text(); } catch (e) { out.broken = e.name; }
            return { ...out, ms: Date.now() - started };
        } catch (e) {
            return { failed: e.name, message: e.message, ms: Date.now() - started };
        }
    };
    const viaXhr = (url, init = {}) => new Promise((resolve) => {
        const started = Date.now();
        const xhr = h.newXHR();
        const events = [];
        for (const type of ['load', 'error', 'timeout', 'abort']) xhr.addEventListener(type, () => events.push(type));
        let partial = 0;
        xhr.addEventListener('progress', () => { partial = Math.max(partial, (xhr.responseText || '').length); });
        xhr.addEventListener('loadend', () => {
            const ms = Date.now() - started;
            if (events.includes('load')) {
                const headers = Object.fromEntries(xhr.getAllResponseHeaders().trim().split(/\r?\n/).filter(Boolean).map((l) => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
                resolve({ status: xhr.status, headers, url: xhr.responseURL, text: xhr.responseText, ms });
            } else resolve(partial > 0 ? { status: 200, broken: 'TypeError', partial, ms } : { failed: 'TypeError', events, ms });
        });
        xhr.open(init.method || 'GET', url);
        for (const [k, v] of Object.entries(init.headers || {})) xhr.setRequestHeader(k, v);
        if (init.timeout) xhr.timeout = init.timeout;
        xhr.send(init.body);
    });
    return { h, sent, log, ways: { fetch: viaFetch, xhr: viaXhr }, viaFetch, viaXhr };
}
const both = [['fetch'], ['xhr']];

describe.each(both)('feature 7 over %s: rules that work together', (way) => {
    const go = async (rules, options) => {
        const p = page(rules, options);
        const got = await p.ways[way](URL1);
        await sleep(0);
        return { ...got, sent: p.sent, log: p.log };
    };
    test('wait, new address and mock: mocked after the wait, nothing sent, the redirect says so', async () => {
        const got = await go([delay(40, { then: 'continue' }), redirect('https://my.test/x', { then: 'continue' }), mock({ body: { a: 1 } })]);
        expect(got).toMatchObject({ status: 200, text: '{"a":1}' });
        expect(got.ms).toBeGreaterThanOrEqual(38);
        expect(got.sent).toEqual([]);
        expect(got.log.map((e) => [e.ruleId, e.finalStatus])).toEqual([['m', 200], ['r', 200], ['d', 200]]);
        expect(got.log[1].note).toBe('No effect here: "M" answered');
    });
    test('new address and patch: the answer from the new place is patched', async () => {
        const got = await go([redirect('https://my.test/x', { then: 'continue' }), mock({ mode: 'patch', patch: { total: 9 } })]);
        expect(got.sent.map((s) => s.url)).toEqual(['https://my.test/x']);
        expect(got.text).toBe('{"total":9,"orders":[{"id":12345678901234567,"status":"paid"},{"id":2,"status":"paid"}]}'.replace('12345678901234567', '12345678901234568'));
    });
    test('wait and block: waits, then fails', async () => {
        const got = await go([delay(40, { then: 'continue' }), block()]);
        expect(got.failed).toBe('TypeError');
        expect(got.ms).toBeGreaterThanOrEqual(38);
        expect(got.log.map((e) => [e.ruleId, e.status])).toEqual([['b', 0], ['d', 0]]);
    });
    test('wait and new address, no answer rule: the real call, elsewhere, later', async () => {
        const got = await go([redirect('https://my.test/x', { then: 'continue' }), delay(40)]);
        expect(got.sent.map((s) => s.url)).toEqual(['https://my.test/x']);
        expect(got.status).toBe(200);
        expect(got.ms).toBeGreaterThanOrEqual(38);
    });
    test('find and replace in the address', async () => {
        const got = await go([redirect({ replace: [{ find: 'page=(\\d)', with: 'p=$1&x=1', regex: true }] })]);
        expect(got.sent[0].url).toBe('https://example.test/api/orders?p=2&x=1');
        expect(got.log[0].redirectedTo).toBe('https://example.test/api/orders?p=2&x=1');
    });
});

describe.each(both)('feature 9 over %s: several answers', (way) => {
    const variants = [
        { id: 'bad', name: 'Fails', statusCode: 500, body: 'no' }, { id: 'ok', name: 'Works', statusCode: 200, body: 'yes' }
    ];
    const steps = (list, extra) => mock({ variants, steps: { list, ...extra } });
    const calls = async (p, n, url = URL1, init) => {
        const out = [];
        for (let i = 0; i < n; i++) out.push((await p.ways[way](url, init)).status);
        return out;
    };
    test('fail, fail, succeed, and stay there', async () => {
        const p = page([steps([{ variant: 'bad', until: { kind: 'calls', n: 2 } }, { variant: 'ok' }])]);
        expect(await calls(p, 5)).toEqual([500, 500, 200, 200, 200]);
        expect(p.log[0].note).toBe('Answer "Fails"');
    });
    test('at the end: again, the real server, the next rule', async () => {
        const list = [{ variant: 'bad', until: { kind: 'calls', n: 1 } }, { variant: 'ok', until: { kind: 'calls', n: 1 } }];
        expect(await calls(page([steps(list, { end: 'again' })]), 5)).toEqual([500, 200, 500, 200, 500]);
        const real = page([steps(list, { end: 'real' })], { server: () => json('{}', 201) });
        expect(await calls(real, 4)).toEqual([500, 200, 201, 201]);
        expect(real.log[2].note).toMatch(/used up/);
        const next = page([steps(list, { end: 'next' }), mock({ statusCode: 404 }, { id: 'n' })]);
        expect(await calls(next, 4)).toEqual([500, 200, 404, 404]);
    });
    test('after a time, and after another call', async () => {
        const timed = page([steps([{ variant: 'bad', until: { kind: 'time', ms: 60 } }, { variant: 'ok' }])]);
        expect(await calls(timed, 2)).toEqual([500, 500]);
        await sleep(70);
        expect(await calls(timed, 1)).toEqual([200]);
        const post = page([steps([{ variant: 'bad', until: { kind: 'after', method: 'POST', url: '*/api/orders*' } }, { variant: 'ok' }], {})].map((r) => ({ ...r, match: at({ method: 'GET' }) })), { server: () => json('{}', 201) });
        expect(await calls(post, 2)).toEqual([500, 500]);
        expect(await calls(post, 1, URL1, { method: 'POST', body: '{}' })).toEqual([201]);
        expect(await calls(post, 2)).toEqual([200, 200]);
    });
    test('parallel calls take the steps in the order they were sent', async () => {
        const p = page([steps([{ variant: 'bad', until: { kind: 'calls', n: 2 } }, { variant: 'ok' }])]);
        expect((await Promise.all([1, 2, 3, 4].map(() => p.ways[way](URL1)))).map((r) => r.status)).toEqual([500, 500, 200, 200]);
    });
    test('counters: zero on a scenario switch or an edit, untouched by other rules; kept ones are told', async () => {
        const told = [];
        const rule = steps([{ variant: 'bad', until: { kind: 'calls', n: 1 } }, { variant: 'ok' }], { keep: true });
        const p = page([rule], { tab: { epoch: 1 }, on: { counters: (id, state) => told.push([id, state]) } });
        expect(await calls(p, 2)).toEqual([500, 200]);
        p.h.syncState({ rules: [rule, block({ match: at({ url: '*zz*' }) })], tab: { epoch: 1 } });
        expect(await calls(p, 1)).toEqual([200]);
        p.h.syncState({ rules: [rule], tab: { epoch: 2 } });
        expect(await calls(p, 1)).toEqual([500]);
        p.h.syncState({ rules: [{ ...rule, response: { ...rule.response, variants: [...variants, { id: 'z', name: 'Z' }] } }], tab: { epoch: 2 } });
        expect(await calls(p, 1)).toEqual([500]);
        // A reload with what was kept goes on where it stopped.
        const again = page([rule], { tab: { epoch: 1, kept: { m: told[1][1] } } });
        expect(await calls(again, 1)).toEqual([200]);
    });
    test('the page never receives the other answers', async () => {
        const p = page([steps([{ variant: 'bad' }])]);
        await p.ways[way](URL1);
        expect(JSON.stringify(p.h.oracle.answer({ kind: 'match', url: URL1, method: 'GET', counted: false }))).not.toMatch(/Works|steps/);
    });
});

describe.each(both)('features 10 and 11 over %s', (way) => {
    test('the answer echoes the request, counts, and repeats by seed', async () => {
        const p = page([mock({ seed: 's', body: '{"id":"{{request.body.user.id}}","h":"{{request.header.x-a}}","n":"{{counter}}","r":[{{#repeat 3}}"{{in.name}}"{{/repeat}}],"gone":"{{request.body.nope}}"}' })]);
        const init = { method: 'POST', headers: { 'X-A': 'one' }, body: '{"user":{"id":7}}' };
        const one = JSON.parse((await p.ways[way](URL1, init)).text);
        const two = JSON.parse((await p.ways[way](URL1, init)).text);
        expect(one).toMatchObject({ id: 7, h: 'one', n: 1, gone: '' });
        expect(two.n).toBe(2);
        expect(two.r).toEqual(one.r);
        expect(p.log[0].note).toBe('The request has no body.nope');
    });
    test('operations and find and replace on the real answer; what was not found is told', async () => {
        const p = page([mock({ mode: 'patch', patch: {}, ops: [{ op: 'set', path: 'orders[1].status', value: 'cancelled' }, { op: 'remove', path: 'nope.x' }], replace: [{ find: 'paid', with: 'PAID' }] })],
            { server: () => json('{"big":12345678901234567890,"orders":[{"status":"paid"},{"status":"paid"}]}') });
        const got = await p.ways[way](URL1);
        expect(got.text).toBe('{"big":12345678901234567890,"orders":[{"status":"PAID"},{"status":"cancelled"}]}');
        expect(got.headers['x-splicetap']).toBe('true');
        expect(p.log[0]).toMatchObject({ note: 'Nothing found at nope.x', status: 200 });
    });
    test('text and HTML can be replaced in, JSON changes leave them alone', async () => {
        const html = () => new Response('<b>Old</b>', { headers: { 'Content-Type': 'text/html' } });
        expect((await page([mock({ mode: 'patch', replace: [{ find: 'Old', with: 'New' }] })], { server: html }).ways[way](URL1)).text).toBe('<b>New</b>');
        const p = page([mock({ mode: 'patch', ops: [{ op: 'emptyLists' }] })], { server: html });
        expect((await p.ways[way](URL1)).text).toBe('<b>Old</b>');
        expect(p.log[0].note).toMatch(/not JSON \(text\/html\)/);
    });
    test('code that sees the real answer; a throwing one delivers it, with one log line', async () => {
        const settings = { allowCodeResponses: true };
        const code = (text) => mock({ mode: 'code', codeSees: 'answer', code: text });
        const p = page([code('const all = response.json; all.total = response.status + request.url.length; return all;')], { settings });
        expect(JSON.parse((await p.ways[way](URL1)).text).total).toBe(200 + URL1.length);
        const full = page([code('return { status: 418, headers: { "X-T": "1" }, body: "tea" };')], { settings });
        expect(await full.ways[way](URL1)).toMatchObject({ status: 418, text: 'tea' });
        const bad = page([code('throw new Error("oops")')], { settings });
        expect((await bad.ways[way](URL1)).text).toBe(JSON.stringify(REAL));
        expect(bad.log.length).toBe(1);
        expect(bad.log[0].note).toBe('Code response threw: oops');
        expect(bad.sent.length).toBe(1);
    });
    test('code that rewrites the request before it leaves', async () => {
        const rule = { id: 'q', name: 'Q', enabled: true, type: 'requestBody', match: at({ method: 'POST' }), requestBody: { mode: 'code', code: 'return { url: request.url + "&x=1", method: "PUT", headers: { "X-New": "1" }, body: { ...request.json, extra: true } };' } };
        const p = page([rule], { settings: { allowCodeResponses: true } });
        const got = await p.ways[way](URL1, { method: 'POST', headers: { 'X-Old': '0', 'Content-Type': 'application/json' }, body: '{"a":1}' });
        expect(got.status).toBe(200);
        expect(p.sent.length).toBe(1);
        expect(p.sent[0]).toMatchObject({ url: URL1 + '&x=1', method: 'PUT', body: '{"a":1,"extra":true}', headers: { 'x-old': '0', 'x-new': '1' } });
        expect(p.log[0]).toMatchObject({ ruleId: 'q', note: 'Request rewritten by code', status: 200 });
    });
    test('code cannot change the headers the browser keeps to itself: the call goes, and the log names them; one header however it is written', async () => {
        const rule = { id: 'q', name: 'Q', enabled: true, type: 'requestBody', match: at({ method: 'POST' }), requestBody: { mode: 'code', code: 'return { headers: { Cookie: "a=1", ORIGIN: "https://x.in", "X-OLD": "2" } };' } };
        const p = page([rule], { settings: { allowCodeResponses: true } });
        await p.ways[way](URL1, { method: 'POST', headers: { 'X-Old': '0' }, body: '{}' });
        expect(p.sent[0].headers['x-old']).toBe('2');
        expect(JSON.stringify(p.sent[0].headers)).not.toMatch(/a=1|x\.in/);
        expect(p.log[0].note).toBe("Request rewritten by code. Cookie, ORIGIN: the browser's own, left as it was");
    });
    test('a static request body can echo the request', async () => {
        const rule = { id: 'q', name: 'Q', enabled: true, type: 'requestBody', match: at({ method: 'POST' }), requestBody: { mode: 'static', body: { was: '{{request.body.a}}' } } };
        const p = page([rule]);
        await p.ways[way](URL1, { method: 'POST', body: '{"a":1}' });
        expect(p.sent[0].body).toBe('{"was":1}');
    });
});

test('feature 13: every entry of the menu makes a rule that can be saved', () => {
    const F = require('../src/faults');
    const { validateRule } = require('../src/rule-schema');
    const wrong = F.FAULTS.map((f) => [f.id, validateRule({ id: 'x', name: 'x', enabled: true, type: 'mock', match: { url: '*/a', method: '*' }, response: F.makeResponse(f.id) }).errors]).filter(([, errors]) => errors.length > 0);
    expect(wrong).toEqual([]);
});

describe.each(both)('feature 13 over %s: ways a call goes wrong', (way) => {
    const F = require('../src/faults');
    const fault = (id, options) => mock(F.makeResponse(id, options));
    test('no connection: never sent; sent and lost: the server gets it exactly once', async () => {
        const never = page([fault('offline')]);
        expect((await never.ways[way](URL1, { method: 'POST', body: 'x' })).failed).toBe('TypeError');
        expect(never.sent.length).toBe(0);
        for (const id of ['offline', '500']) {
            const lost = page([fault(id, { sent: 'lost' })]);
            const got = await lost.ways[way](URL1, { method: 'POST', body: 'x' });
            expect(id === '500' ? got.status : got.failed).toBe(id === '500' ? 500 : 'TypeError');
            expect(lost.sent.map((s) => s.body)).toEqual(['x']);
        }
    });
    test('never answers: until the page gives up', async () => {
        const p = page([fault('never')]);
        if (way === 'xhr') {
            const got = await p.viaXhr(URL1, { timeout: 50 });
            expect(got.events).toEqual(['timeout']);
            expect(got.ms).toBeGreaterThanOrEqual(45);
        } else {
            const control = new AbortController();
            setTimeout(() => control.abort(), 90);
            expect((await p.viaFetch(URL1, { signal: control.signal })).failed).toBe('AbortError');
            expect(p.log.map((e) => e.note)).toEqual(['Never answers', 'The page gave up after 0.1 s']);
        }
        expect(p.sent.length).toBe(0);
    });
    test('drops after half: the page has part of it, then an error', async () => {
        const got = await page([fault('half')]).ways[way](URL1);
        expect(got).toMatchObject({ status: 200, broken: 'TypeError' });
        const own = await page([mock({ body: 'abcdefgh', fault: { kind: 'half' } })]).ways[way](URL1);
        expect(own.broken).toBe('TypeError');
        if (way === 'xhr') expect(own.partial).toBe(4);
    });
    test('trickles in, and slow: whole, and late', async () => {
        const trickle = await page([fault('trickle', { ms: 200 })]).ways[way](URL1);
        expect(trickle).toMatchObject({ status: 200, text: JSON.stringify(REAL) });
        expect(trickle.ms).toBeGreaterThanOrEqual(150);
        const slow = await page([fault('slow', { ms: 60 })]).ways[way](URL1);
        expect(slow.text).toBe(JSON.stringify(REAL));
        expect(slow.ms).toBeGreaterThanOrEqual(58);
    });
    test('wrong and empty answers', async () => {
        const of = async (id) => (await page([fault(id)]).ways[way](URL1)).text;
        expect(await of('emptyBody')).toBe('');
        expect(() => JSON.parse('{"items": [{"id": 1, "name": "Fir')).toThrow();
        expect(await of('html')).toMatch(/^<!doctype html>/);
        expect(JSON.parse(await of('missingField'))).toEqual({ orders: REAL.orders });
        expect(JSON.parse(await of('nullField')).total).toBe(null);
        expect(JSON.parse(await of('wrongType')).total).toBe('2');
        const p = page([fault('empty')]);
        expect(JSON.parse((await p.ways[way](URL1)).text)).toEqual({ total: 2, orders: [] });
        expect(p.log[0].note).toBe('Emptied orders');
        expect((await page([fault('204')]).ways[way](URL1)).status).toBe(204);
        expect((await page([fault('429')]).ways[way](URL1)).headers['retry-after']).toBe('30');
    });
    test('every entry of the menu is a rule that can be saved', () => {
        const S = require('../src/rule-schema');
        for (const f of F.FAULTS) for (const sent of ['never', 'lost']) expect([f.id, S.validateRule(fault(f.id, { sent })).errors]).toEqual([f.id, []]);
    });
});

describe.each(both)('feature 12 over %s: part of a batch', (way) => {
    const op = (name) => ({ operationName: name, query: `query ${name} { x }`, variables: { n: 1 } });
    const gql = (name, response, extra) => mock(response, { id: name, match: at({ method: 'POST', graphql: { operationName: name } }), ...extra });
    const batch = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([op('A'), op('B'), op('C')]) };
    const server = (seen) => json(JSON.parse(seen.body).map((o) => ({ data: { from: o.operationName } })));
    test('1 of 3 mocked: three answers in order, the server sees two', async () => {
        const p = page([gql('B', { graphql: { data: { from: 'mock' }, errors: [{ message: 'partly' }] } })], { server });
        const got = await p.ways[way](URL1, batch);
        expect(JSON.parse(got.text)).toEqual([{ data: { from: 'A' } }, { data: { from: 'mock' }, errors: [{ message: 'partly' }] }, { data: { from: 'C' } }]);
        expect(JSON.parse(p.sent[0].body).map((o) => o.operationName)).toEqual(['A', 'C']);
        expect(p.log.map((e) => e.ruleId)).toEqual(['B']);
    });
    test('all mocked: nothing is sent; one patched: only its part changes', async () => {
        const all = page(['A', 'B', 'C'].map((n) => gql(n, { body: { data: n } })), { server });
        expect(JSON.parse((await all.ways[way](URL1, batch)).text)).toEqual([{ data: 'A' }, { data: 'B' }, { data: 'C' }]);
        expect(all.sent.length).toBe(0);
        const one = page([gql('C', { mode: 'patch', patch: { data: { from: 'patched' } } })], { server });
        expect(JSON.parse((await one.ways[way](URL1, batch)).text)[2]).toEqual({ data: { from: 'patched' } });
        expect(one.sent.length).toBe(1);
    });
    test('code for one operation: the batch is sent once, whether the code sees the answer, fails or answers', async () => {
        for (const [response, want] of [
            [{ mode: 'code', codeSees: 'answer', code: 'return { data: { was: response.json.data.from } }' }, { data: { was: 'B' } }],
            [{ mode: 'code', codeSees: 'answer', code: 'throw new Error("no")' }, { data: { from: 'B' } }],
            [{ mode: 'code', code: 'throw new Error("no")' }, { data: { from: 'B' } }],
            [{ mode: 'code', code: 'return { data: 1 }' }, { data: 1 }]
        ]) {
            const p = page([gql('B', response)], { server, settings: { allowCodeResponses: true } });
            expect(JSON.parse((await p.ways[way](URL1, batch)).text)).toEqual([{ data: { from: 'A' } }, want, { data: { from: 'C' } }]);
            expect(p.sent.length).toBe(1);
        }
    });
    test('a mock written for the whole batch still answers it whole', async () => {
        const p = page([gql('A', { body: [{ data: 1 }, { data: 2 }, { data: 3 }] })], { server });
        expect((await p.ways[way](URL1, batch)).text).toBe('[{"data":1},{"data":2},{"data":3}]');
        expect(p.log.length).toBe(1);
    });
    test('a counted rule counts its operation once', async () => {
        const rule = gql('B', { body: { data: 'mock' } });
        rule.match.callFilter = { mode: 'first', n: 1 };
        const p = page([rule], { server });
        expect(JSON.parse((await p.ways[way](URL1, batch)).text)[1].data).toBe('mock');
        expect(JSON.parse((await p.ways[way](URL1, batch)).text)[1].data).toEqual({ from: 'B' });
    });
});

describe.each(both)('feature 15 over %s: an answer in pieces', (way) => {
    test('events with their waits, and a break in the middle', async () => {
        const items = [{ data: 'one', event: 'price', id: '1' }, { data: 'two\nlines', wait: 30 }];
        const got = await page([mock({ stream: { kind: 'sse', items, repeat: 2 } })]).ways[way](URL1);
        expect(got.headers['content-type']).toBe('text/event-stream');
        expect(got.text).toBe('event: price\nid: 1\ndata: one\n\ndata: two\ndata: lines\n\n'.repeat(2));
        expect(got.ms).toBeGreaterThanOrEqual(55);
        expect((await page([mock({ stream: { kind: 'text', items: [{ data: 'abcd' }], end: 'break' } })]).ways[way](URL1)).broken).toBe('TypeError');
    });
});

describe.each(both)('feature 16 over %s: a file as the answer', (way) => {
    const file = { id: 'a'.repeat(64), name: 'bill.pdf', type: 'application/pdf', size: 5, download: 'bill "1".pdf' };
    const bytes = new TextEncoder().encode('%PDF-').buffer;
    test('its bytes, type and name; asked for only when called', async () => {
        const p = page([mock({ file })], { onAsk: async () => ({ bytes }) });
        await p.ways[way]('https://example.test/other');
        expect(p.h.asked).toEqual([]);
        const got = await p.ways[way](URL1);
        expect(got).toMatchObject({ status: 200, text: '%PDF-' });
        expect(got.headers).toMatchObject({ 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="bill _1_.pdf"' });
        expect(p.h.asked).toEqual([{ kind: 'body', payload: { id: file.id } }]);
        const part = await p.ways[way](URL1, { headers: { Range: 'bytes=1-3' } });
        expect(part).toMatchObject({ status: 206, text: 'PDF' });
        expect(part.headers['content-range']).toBe('bytes 1-3/5');
    });
    test('missing: the real server, and a line that says so', async () => {
        const p = page([mock({ file })]);
        expect((await p.ways[way](URL1)).text).toBe(JSON.stringify(REAL));
        expect(p.log[0].note).toMatch(/"bill.pdf" is missing/);
    });
});

describe.each(both)('feature 30 over %s: your own server', (way) => {
    const link = redirect({ destination: 'http://localhost:3000', via: 'splicetap' });
    test('the worker makes the call; the page gets the answer as its own', async () => {
        const p = page([link], { onAsk: async () => ({ status: 201, statusText: 'Created', headers: { 'content-type': 'application/json' }, bytes: new TextEncoder().encode('{"local":1}').buffer, to: 'http://localhost:3000/api/orders?page=2' }) });
        const got = await p.ways[way](URL1, { method: 'POST', headers: { 'X-A': '1' }, body: 'hello' });
        expect(got).toMatchObject({ status: 201, text: '{"local":1}', url: URL1 });
        expect(p.sent).toEqual([]);
        const asked = p.h.asked[0];
        expect(asked.payload).toMatchObject({ ruleId: 'r', url: URL1, method: 'POST', headers: { 'x-a': '1' } });
        expect(new TextDecoder().decode(asked.payload.body)).toBe('hello');
        expect(p.log[0]).toMatchObject({ redirectedTo: 'http://localhost:3000/api/orders?page=2', status: 201 });
    });
    test('not reachable: the call fails and the log says why', async () => {
        const p = page([link], { onAsk: async () => ({ error: 'Refused: nothing listens on localhost:3000' }) });
        expect((await p.ways[way](URL1)).failed).toBe('TypeError');
        expect(p.log[0].note).toMatch(/nothing listens/);
    });
});

describe.each(both)('feature 14 over %s: shaky network', (way) => {
    const shaky = (extra) => ({ shaky: { where: 'tab', percent: 100, mix: ['500'], seed: 's', mocks: false, ...extra } });
    test('calls no rule answered; never a mock unless ticked; never a failing or delayed one', async () => {
        const p = page([], { tab: shaky() });
        expect((await p.ways[way](URL1)).status).toBe(500);
        expect(p.log[0]).toMatchObject({ kind: 'chaos', ruleId: null, ruleName: 'Shaky network', note: '500, server error' });
        expect((await page([mock({ body: 'ok' })], { tab: shaky() }).ways[way](URL1)).text).toBe('ok');
        expect((await page([mock({ body: 'ok' })], { tab: shaky({ mocks: true }) }).ways[way](URL1)).status).toBe(500);
        expect((await page([mock({ statusCode: 404 })], { tab: shaky({ mocks: true }) }).ways[way](URL1)).status).toBe(404);
        expect((await page([mock({ body: 'ok' }, { now: true })], { tab: shaky({ mocks: true }) }).ways[way](URL1)).text).toBe('ok');
    });
    test('sign-in calls are left out, and it ends', async () => {
        expect((await page([], { tab: shaky() }).ways[way]('https://example.test/oauth/token')).status).toBe(200);
        expect((await page([], { tab: shaky({ skipSignIn: false }) }).ways[way]('https://example.test/oauth/token')).status).toBe(500);
        expect((await page([], { tab: shaky({ endsAt: Date.now() - 1 }) }).ways[way](URL1)).status).toBe(200);
        expect((await page([], { tab: shaky({ where: 'pattern', pattern: '*/never/*' }) }).ways[way](URL1)).status).toBe(200);
    });
    test('a shaken mock has its own answer broken', async () => {
        expect((await page([mock({ body: { list: [1], a: 2 } })], { tab: shaky({ mocks: true, mix: ['empty'] }) }).ways[way](URL1)).text).toBe('{"list":[],"a":2}');
    });
});

describe('feature 14: how often, and the same again', () => {
    test('1,000 calls at 10% land within 7 to 13%; one seed gives one list; replay repeats it', async () => {
        const run = async (extra) => {
            const told = [];
            const p = page([], { tab: { shaky: { where: 'tab', percent: 10, mix: ['500', 'offline'], seed: 'x', ...extra } }, on: { shaken: (e) => told.push(e.fault) } });
            for (let i = 0; i < 1000; i++) await p.viaFetch(URL1);
            return told;
        };
        const one = await run();
        const count = one.filter(Boolean).length;
        expect(count).toBeGreaterThanOrEqual(70);
        expect(count).toBeLessThanOrEqual(130);
        expect(await run()).toEqual(one);
        expect(await run({ seed: 'y' })).not.toEqual(one);
        expect(await run({ seed: 'z', replay: one })).toEqual(one);
        const status = page([], { tab: { shaky: { percent: 10, mix: ['500'], seed: 'x' } } });
        await status.viaFetch(URL1);
        expect(status.h.oracle.status().shaky).toEqual({ could: 1, all: 1 });
    });
});

describe.each(both)('feature 4 over %s: playing a recording back', (way) => {
    const T = require('../src/tab-plan');
    const call = (url, body, extra) => ({ method: 'GET', url, key: T.callKey('GET', url, null), path: T.pathKey('GET', url), response: { mode: 'static', statusCode: 200, headers: {}, bodyText: body, body, ...extra } });
    const recording = { id: 'rec', name: 'Visit', unrecorded: 'fail', calls: [call(URL1, '{"state":"pending"}'), call('https://example.test/api/me', '{"me":1}'), call(URL1, '{"state":"done"}')] };
    test('answers in order; then the last one; anything else fails and is listed', async () => {
        const told = [];
        const p = page([], { tab: { playback: recording }, on: { coverage: (c) => told.push(c) } });
        const texts = [];
        for (let i = 0; i < 3; i++) texts.push((await p.ways[way](URL1)).text);
        expect(texts).toEqual(['{"state":"pending"}', '{"state":"done"}', '{"state":"done"}']);
        expect((await p.ways[way]('https://example.test/api/orders?page=3')).failed).toBe('TypeError');
        expect(p.sent).toEqual([]);
        expect(told[told.length - 1]).toMatchObject({ used: 2, total: 3, missed: [{ url: 'https://example.test/api/orders?page=3', near: URL1 }] });
        expect(p.log.map((e) => e.kind)).toEqual(['recording', 'recording', 'recording', 'recording']);
    });
    test('or goes to the real server; "keep live" and rules come first', async () => {
        expect((await page([], { tab: { playback: { ...recording, unrecorded: 'real' } } }).ways[way]('https://example.test/api/zz')).status).toBe(200);
        expect((await page([], { tab: { playback: { ...recording, live: ['*/api/me'] } } }).ways[way]('https://example.test/api/me')).text).toBe(JSON.stringify(REAL));
        expect((await page([mock({ body: 'mine' })], { tab: { playback: recording } }).ways[way](URL1)).text).toBe('mine');
    });
    test('fields that change by themselves can be left out', () => {
        const ignore = ['ts'];
        expect(T.callKey('POST', 'https://a.in/x?ts=1&a=2', '{"ts":5,"b":{"ts":6,"c":1}}', ignore)).toBe(T.callKey('POST', 'https://a.in/x?ts=9&a=2', '{"b":{"c":1},"ts":7}', ignore));
        expect(T.callKey('POST', 'https://a.in/x', '{"a":1}')).not.toBe(T.callKey('POST', 'https://a.in/x', '{"a":2}'));
    });
});

describe.each(both)('feature 20 over %s: a held call', (way) => {
    const hold = (phase, reply, more = {}) => ({ tab: { holds: [{ id: 'h', phase, match: at() }] }, onAsk: async (kind, payload, id) => (kind === 'hold' ? reply(payload, id) : null), ...more });
    const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"price":5}' };
    test('edited and sent: once, as edited, and body rules leave it alone', async () => {
        const bodyRule = { id: 'q', name: 'Q', enabled: true, type: 'requestBody', match: at({ method: 'POST' }), requestBody: { mode: 'patch', patch: { z: 1 } } };
        const p = page([bodyRule], hold('request', (seen) => {
            expect(seen).toMatchObject({ phase: 'request', method: 'POST', url: URL1, body: '{"price":5}' });
            return { action: 'go', changes: { body: '{"price":-1}', headers: { ...seen.headers, 'X-E': '1' } } };
        }));
        expect((await p.ways[way](URL1, post)).status).toBe(200);
        expect(p.sent.map((s) => [s.body, s.headers['x-e']])).toEqual([['{"price":-1}', '1']]);
        const untouched = page([bodyRule], hold('request', () => ({ action: 'go' })));
        await untouched.ways[way](URL1, post);
        expect(untouched.sent[0].body).toBe('{"price":5,"z":1}');
    });
    test('sent twice, answered from here, failed; a mock may answer the edited call', async () => {
        const twice = page([], hold('request', () => ({ action: 'twice' })));
        await twice.ways[way](URL1, post);
        expect(twice.sent.length).toBe(2);
        if (way === 'fetch') { // a Request's body can be read once, and is sent twice
            await twice.viaFetch(new Request(URL1, post));
            expect(twice.sent.slice(2).map((s) => s.body)).toEqual([post.body, post.body]);
        }
        const typed = page([], hold('request', () => ({ action: 'answer', status: 402, body: '{"no":1}' })));
        expect(await typed.ways[way](URL1, post)).toMatchObject({ status: 402, text: '{"no":1}' });
        expect((await page([], hold('request', () => ({ action: 'fail' }))).ways[way](URL1, post)).failed).toBe('TypeError');
        const mocked = page([mock({ body: 'mocked' }, { match: at({ url: '*page=9*' }) })], hold('request', () => ({ action: 'go', changes: { url: URL1.replace('2', '9') } })));
        expect((await mocked.ways[way](URL1, post)).text).toBe('mocked');
        expect([typed.sent.length, mocked.sent.length]).toEqual([0, 0]);
    });
    test('an answer is held last, whatever gave it, and can be changed', async () => {
        const p = page([mock({ statusCode: 201, body: { a: 1 } })], hold('answer', (seen) => {
            expect(seen.response).toMatchObject({ status: 201, body: '{"a":1}' });
            return { action: 'go', response: { status: 500, body: 'changed' } };
        }));
        expect(await p.ways[way](URL1)).toMatchObject({ status: 500, text: 'changed' });
    });
    test('calls the pause does not name go straight through; no relay: everything goes on', async () => {
        const p = page([], hold('request', () => { throw new Error('asked'); }));
        expect((await p.ways[way]('https://example.test/other')).status).toBe(200);
        const alone = page([], hold('request', () => new Promise(() => {})));
        const pending = alone.ways[way](URL1);
        await sleep(20);
        alone.h.document.dispatchEvent(new CustomEvent('__splicetap_deactivate__:' + alone.h.nonce));
        expect((await pending).status).toBe(200);
    });
});

describe('synchronous XHR: what can be said at once is', () => {
    const sync = (rules, options) => {
        const p = page(rules, options);
        const xhr = p.h.newXHR();
        xhr.open('GET', URL1, false);
        try { xhr.send(); } catch (e) { return { threw: true, log: p.log }; }
        return { status: xhr.status, text: xhr.responseText, log: p.log };
    };
    test('an answer in order, a wait skipped for a mock, a file not', () => {
        const got = sync([delay(5000, { then: 'continue' }), mock({ body: 'now' })]);
        expect([got.status, got.text]).toEqual([200, 'now']);
        const steps = mock({ variants: [{ id: 'a', name: 'A', statusCode: 503, body: 'x' }], steps: { list: [{ variant: 'a' }] } });
        expect(sync([steps]).status).toBe(503);
    });
});

describe.each(both)('feature 35 over %s: a circle of redirects in the page', (way) => {
    test('ends by itself, at once, and says what it was', async () => {
        const to = (id, path, location) => mock({ statusCode: 302, headers: { Location: location } }, { id, match: at({ url: path }) });
        const p = page([to('a', '*/circle-a*', '/circle-b'), to('b', '*/circle-b*', '/circle-a')]);
        const got = await p.ways[way](new URL('/circle-a', URL1).href);
        expect(got.failed).toBe('TypeError');
        expect(got.ms).toBeLessThan(1000);
        expect(p.sent.length).toBe(0);
        expect(p.log.some((e) => /redirect/i.test(e.note || ''))).toBe(true);
    });
});
