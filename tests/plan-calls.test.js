/* global ReadableStream */
/**
 * Seeing a page's calls, holding them, sending them again and checking them
 * (features 2, 4, 20, 24, 25, 27, 35): the page side through the shipped
 * interceptor, the relay side through the shipped relay.
 */
const { createInterceptor } = require('./helpers/injected-harness');
const { createRelay } = require('./helpers/relay-harness');
const W = require('../src/watches');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const LOOK = 2 * 1024 * 1024;
const BODY = '{ "id": 12345678901234567890,\n  "status":"paid" }';
const reply = (text = BODY, status = 200, headers = {}) => new Response(text, { status, headers: { 'Content-Type': 'application/json', 'X-Real': 'yes', ...headers } });
const rule = (type, extra) => ({ id: 'r', name: 'Rule', enabled: true, type, match: { url: '*/api/*', method: '*' }, ...extra });

function page(rules, { server = () => reply(), tab = {}, ...options } = {}) {
    const sent = [];
    const h = createInterceptor({
        xhrResponder: async (request) => {
            sent.push(request);
            const r = await server(request);
            return { status: r.status, statusText: r.statusText, headers: Object.fromEntries(r.headers), body: await r.text() };
        },
        originalFetch: async (input, init) => {
            const request = new Request(input, init);
            sent.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: request.method === 'GET' ? null : await request.text(), credentials: request.credentials });
            return server(request);
        },
        ...options
    });
    h.syncState({ rules, tab: { observe: LOOK, ...tab } });
    /** Each call as the relay would put it together. */
    const calls = () => {
        const out = new Map();
        for (const { kind, payload } of h.asked) if (kind === 'seen') out.set(payload.id, { ...(out.get(payload.id) || {}), ...payload, ...(payload.done ? { answer: payload.headers, headers: (out.get(payload.id) || {}).headers } : {}) });
        return Array.from(out.values());
    };
    const xhr = (url, { method = 'GET', headers = {}, body, type } = {}) => new Promise((resolve) => {
        const x = h.newXHR();
        x.open(method, url);
        if (type) x.responseType = type;
        for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
        x.addEventListener('loadend', () => resolve(x));
        x.send(body);
    });
    const ways = {
        fetch: async (url, init) => { try { const r = await h.fetch(url, init); return await r.text(); } catch (e) { return e.message; } },
        xhr: async (url, init) => { const x = await xhr(url, init); return x.status ? x.responseText : 'Failed to fetch'; }
    };
    return { h, sent, calls, xhr, ways };
}
const API = 'https://example.test/api/orders?page=2';

describe.each([['fetch'], ['xhr']])('the page says what each call was, over %s', (way) => {
    const go = async (rules, init, options) => {
        const p = page(rules, options);
        const text = await p.ways[way](API, init);
        await sleep(10);
        return { p, text, calls: p.calls() };
    };

    test('a call no rule touches: byte for byte what came, and the page is served as always', async () => {
        const { text, calls } = await go([], { method: 'POST', headers: { 'X-Mine': '1', 'Content-Type': 'application/json' }, body: '{"a":1}' });
        expect(text).toBe(BODY);
        expect(calls.length).toBe(1);
        expect(calls[0]).toMatchObject({ kind: way, url: API, method: 'POST', body: '{"a":1}', status: 200, text: BODY, done: true });
        expect(calls[0].headers['x-mine']).toBe('1');
        expect(calls[0].answer['x-real']).toBe('yes');
        expect(calls[0].rule).toBe(undefined);
    });
    test('a mock: which rule, which answer, never left', async () => {
        const { calls } = await go([rule('mock', { response: { statusCode: 402, headers: {}, body: 'no', variants: [{ id: 'a', name: 'Refused', statusCode: 402, headers: {}, body: 'no' }], active: 'a', steps: { list: [{ variant: 'a', until: { kind: 'calls', n: 9 } }], end: 'stay' } } })]);
        expect(calls[0]).toMatchObject({ status: 402, text: 'no', rule: { id: 'r', name: 'Rule', type: 'mock', answer: 'Refused' } });
        expect(calls[0].left).toBe(undefined);
    });
    test('a changed answer: before and after', async () => {
        const { calls } = await go([rule('mock', { response: { mode: 'patch', patch: { status: 'gone' }, statusCode: 200, headers: {} } })]);
        expect(calls[0].left).toBe(true);
        expect(calls[0].real.text).toBe(BODY);
        expect(calls[0].text).toBe('{ "id": 12345678901234567890,\n  "status":"gone" }');
    });
    test('blocked, sent elsewhere, delayed with a mock', async () => {
        expect((await go([rule('block')])).calls[0]).toMatchObject({ status: 0, failed: 'No answer', rule: { type: 'block' } });
        expect((await go([rule('redirect', { redirect: { destination: 'https://other.test/x' } })])).calls[0]).toMatchObject({ to: 'https://other.test/x', left: true });
        const both = await go([rule('delay', { id: 'd', delayMs: 20, then: 'continue' }), rule('mock', { response: { statusCode: 200, headers: {}, body: 'm' } })]);
        expect(both.calls[0].with).toEqual([expect.objectContaining({ id: 'd', type: 'delay' })]);
        expect(both.calls[0].ms).toBeGreaterThanOrEqual(18);
    });
    test('a changed request: what was asked and what was sent', async () => {
        const { calls, p } = await go([rule('requestBody', { requestBody: { mode: 'patch', patch: { b: 2 } } })], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
        expect(calls[0].body).toBe('{"a":1}');
        if (way === 'fetch') expect(calls[0].sent.body).toBe('{"a":1,"b":2}');
        expect(p.sent[0].body).toBe('{"a":1,"b":2}');
    });
    test('an image stays bytes; a big body is left out, and says so', async () => {
        const bytes = new Uint8Array([137, 80, 78, 71, 0, 255]);
        if (way === 'fetch') {
            const got = await go([], undefined, { server: () => new Response(bytes, { headers: { 'Content-Type': 'image/png' } }) });
            expect(Array.from(new Uint8Array(got.calls[0].bytes))).toEqual(Array.from(bytes));
        }
        const big = await go([], undefined, { server: () => reply('x'.repeat(2000)), tab: { observe: 1000 } });
        expect(big.calls[0].more).toBe(true);
        expect(big.calls[0].text).toBe(undefined);
        expect(big.text.length).toBe(2000);
    });
    test('nobody looking: nothing told, still counted', async () => {
        const p = page([], { tab: { observe: 0 } });
        await p.ways[way](API);
        await p.ways[way](API);
        expect(p.h.asked).toEqual([]);
        p.h.command({ do: 'count' });
        expect(p.h.asked).toEqual([{ kind: 'count', payload: { n: 2 } }]);
    });
});

describe('the page side, more', () => {
    test('a rejection the page does not handle is still the page\'s own', async () => {
        const p = page([rule('block')]);
        const promise = p.h.fetch(API);
        await expect(promise).rejects.toThrow('Failed to fetch');
        await sleep(5);
        expect(p.calls()[0].failed).toBe('No answer');
    });
    test('a stream is told piece by piece, with its waits', async () => {
        const server = () => new Response(new ReadableStream({
            async start(c) { for (const t of ['data: 1\n\n', 'data: 2\n\n']) { c.enqueue(new TextEncoder().encode(t)); await sleep(30); } c.close(); }
        }), { headers: { 'Content-Type': 'text/event-stream' } });
        const p = page([], { server });
        await (await p.h.fetch(API)).text();
        await sleep(20);
        const { pieces } = p.calls()[0];
        expect(pieces.map((x) => x.text)).toEqual(['data: 1\n\n', 'data: 2\n\n']);
        expect(pieces[1].wait).toBeGreaterThanOrEqual(20);
    });
    test('send again: with the page\'s session, and the page never knows', async () => {
        const p = page([rule('mock', { response: { statusCode: 200, headers: {}, body: 'mocked' } })], { tab: { observe: 0 } });
        p.h.command({ do: 'again', id: 'x1', request: { url: API, method: 'PUT', headers: { 'X-A': '1' }, body: '{"price":1}', credentials: 'include' } });
        await sleep(20);
        expect(p.sent).toEqual([expect.objectContaining({ method: 'PUT', body: '{"price":1}', credentials: 'include' })]);
        expect(p.h.asked.map((a) => a.kind)).toEqual(['again']);
        expect(p.h.asked[0].payload).toMatchObject({ id: 'x1', status: 200, text: BODY }); // the server's own answer, not the mock
        p.h.command({ do: 'count' });
        expect(p.h.asked.pop().payload.n).toBe(0);
    });
    test.each([['once'], ['never']])('with the mark "%s" nothing is installed', (mark) => {
        const native = async () => reply();
        const h = createInterceptor({ originalFetch: native, marks: { [mark === 'once' ? 'sessionStorage' : 'localStorage']: mark } });
        expect(h.window.fetch).toBe(native);
        expect(h.window.SpliceTapPatch).toBe(undefined);
    });
});

// --- The relay ------------------------------------------------------------------------

const relay = async (state = {}, options = {}) => {
    const r = createRelay({ onMessage: async (m) => (m.type === 'getRules' ? { success: true, active: true, rules: [], settings: {}, ...state } : options.answer ? options.answer(m) : { success: true }) });
    await sleep(5);
    r.states = [];
    r.document.addEventListener(r.channels.sync(), (e) => r.states.push(e.detail), true);
    r.commands = [];
    r.document.addEventListener('__splicetap_do__:' + r.nonce, (e) => r.commands.push(e.detail), true);
    r.replies = [];
    r.document.addEventListener('__splicetap_reply__:' + r.nonce, (e) => r.replies.push(e.detail), true);
    r.call = (id, extra = {}, done = {}) => {
        r.ask('seen', { id, kind: 'fetch', at: 1000 + id, url: API, method: 'POST', headers: { a: '1' }, body: '{"amount":499}', ...extra });
        if (done) r.ask('seen', { id, done: true, ms: 40, status: 200, headers: { 'content-type': 'application/json' }, text: '{"ok":true}', ...done });
    };
    return r;
};

describe('feature 2: a list of calls', () => {
    test('the page is watched only while a list is open', async () => {
        const r = await relay();
        const panel = r.connect();
        expect(r.states.pop()).toMatchObject({ observe: LOOK, hasRules: true });
        panel.close();
        expect(r.states.pop().observe).toBe(undefined);
    });
    test('calls come without bodies; one is asked for whole; bodies can be searched', async () => {
        const r = await relay();
        const panel = r.connect();
        r.call(1);
        r.call(2, { body: '{"query":"mutation Pay { pay }"}' }, { text: 'needle', rule: { id: 'm', name: 'M', type: 'mock' } });
        const [one, two] = [panel.got.filter((m) => m.type === 'call')[1].call, panel.last('call').call];
        expect(one).toMatchObject({ method: 'POST', status: 200, ms: 40, left: true, changed: false, size: 11 });
        expect(one.body).toBe(undefined);
        expect(two).toMatchObject({ left: false, changed: true, graphql: [{ name: 'Pay', type: 'mutation' }] });
        panel.send({ type: 'get', id: one.id, ask: 7 });
        expect(panel.last('full')).toMatchObject({ ask: 7, call: { body: '{"amount":499}', text: '{"ok":true}', headers: { a: '1' }, headers2: { 'content-type': 'application/json' } } });
        panel.send({ type: 'search', text: 'NEEDLE', ask: 8 });
        expect(panel.last('found').ids).toEqual([two.id]);
        const late = r.connect();
        expect(late.last('hello').calls.length).toBe(2);
    });
    test('1,000 calls and 20 MB at most, the oldest go first', async () => {
        const r = await relay();
        const panel = r.connect();
        for (let i = 1; i <= 1005; i++) r.call(i);
        expect(r.connect().last('hello').calls.length).toBe(1000);
        for (let i = 2000; i < 2012; i++) r.call(i, {}, { text: 'x'.repeat(2 * 1024 * 1024) });
        const left = r.connect().last('hello').calls;
        expect(left.length).toBeLessThan(11);
        expect(left[left.length - 1].id.endsWith('.2011')).toBe(true);
        panel.close();
    });
    test('another extension cannot listen in', async () => {
        const r = await relay();
        const got = [];
        r.chrome.runtime.onConnect._listeners.forEach((fn) => fn({ name: 'splicetap-calls', sender: { id: 'somebody-else' }, onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage: (m) => got.push(m) }));
        r.call(1);
        expect(got).toEqual([]);
    });
});

describe('feature 20: held calls', () => {
    const hold = { id: 'h1', phase: 'request', match: { url: '*', method: '*' } };
    test('held, shown, released with a change', async () => {
        const r = await relay();
        const panel = r.connect();
        panel.send({ type: 'holds', holds: [hold] });
        expect(r.states.pop().whole).toBe(true);
        r.ask('hold', { url: API, method: 'POST', phase: 'request' }, 5);
        const [held] = panel.last('held').calls;
        expect(held).toMatchObject({ url: API, method: 'POST' });
        panel.send({ type: 'release', id: held.id, reply: { action: 'go', changes: { body: '{"price":0}' } } });
        expect(r.replies).toEqual([{ id: 5, result: { action: 'go', changes: { body: '{"price":0}' } } }]);
        expect(panel.last('held').calls).toEqual([]);
    });
    test('closing the panel releases every call at once; so does "let everything go"', async () => {
        const r = await relay();
        const panel = r.connect();
        panel.send({ type: 'holds', holds: [hold] });
        r.ask('hold', { url: API, method: 'GET' }, 1);
        r.ask('hold', { url: API, method: 'GET' }, 2);
        panel.close();
        expect(r.replies.map((x) => [x.id, x.result.action])).toEqual([[1, 'go'], [2, 'go']]);
        r.ask('hold', { url: API, method: 'GET' }, 3); // nobody there any more
        expect(r.replies.pop()).toEqual({ id: 3, result: { action: 'go' } });
    });
    test('three missed heartbeats release them', async () => {
        const r = await relay();
        const panel = r.connect();
        panel.send({ type: 'holds', holds: [hold] });
        r.ask('hold', { url: API, method: 'GET' }, 1);
        const beats = setInterval(() => panel.send({ type: 'beat' }), 500);
        await sleep(1200);
        expect(r.replies).toEqual([]);
        clearInterval(beats);
        await sleep(4400);
        expect(r.replies).toEqual([{ id: 1, result: { action: 'go' } }]);
    }, 15000);
    test('20 at most; the page giving up takes its call off the list', async () => {
        const r = await relay();
        const panel = r.connect();
        panel.send({ type: 'holds', holds: [hold] });
        for (let i = 1; i <= 21; i++) r.ask('hold', { url: API, method: 'GET' }, i);
        expect(panel.last('held').calls.length).toBe(20);
        expect(r.replies).toEqual([{ id: 21, result: { action: 'go' } }]);
        expect(panel.last('note').text).toMatch(/20 calls are held/);
        r.ask('cancel', null, 4);
        expect(panel.last('held').calls.length).toBe(19);
    });
    test('send again is done by the frame that made the call', async () => {
        const r = await relay();
        const panel = r.connect();
        const { frame } = panel.last('hello');
        panel.send({ type: 'again', frame: 'other', ask: 1, request: {} });
        expect(r.commands).toEqual([]);
        panel.send({ type: 'again', frame, ask: 2, request: { url: API, method: 'GET' } });
        expect(r.commands).toEqual([{ do: 'again', id: 2, request: { url: API, method: 'GET' } }]);
        r.ask('again', { id: 2, status: 403, text: 'no' });
        expect(panel.last('again')).toMatchObject({ ask: 2, result: { status: 403, text: 'no' } });
    });
});

describe('features 16 and 30: what the page asks for comes through the background', () => {
    test('a file in pieces, put together, and asked for once', async () => {
        const bytes = Buffer.from('0123456789');
        const r = await relay({}, { answer: (m) => (m.type === 'bodyPiece' ? { success: true, size: 10, base64: bytes.subarray(m.from, m.from + 4).toString('base64') } : { success: true }) });
        r.ask('body', { id: 'f1' }, 1);
        await sleep(20);
        expect(Buffer.from(r.replies[0].result.bytes).toString()).toBe('0123456789');
        expect(r.sentOfType('bodyPiece').map((m) => m.from)).toEqual([0, 4, 8]);
        r.ask('body', { id: 'f1' }, 2);
        await sleep(10);
        expect(r.replies.length).toBe(2);
        expect(r.sentOfType('bodyPiece').length).toBe(3);
    });
    test('a linked call goes out with its bytes and comes back with them', async () => {
        const r = await relay({}, { answer: () => ({ success: true, status: 201, statusText: 'Created', headers: { a: 'b' }, base64: Buffer.from('ok').toString('base64'), to: 'http://localhost:3000/x' }) });
        r.ask('link', { ruleId: 'l', url: API, method: 'POST', headers: {}, body: new TextEncoder().encode('hi').buffer }, 1);
        await sleep(10);
        expect(r.sentOfType('linkFetch')[0]).toMatchObject({ ruleId: 'l', url: API, method: 'POST', body: Buffer.from('hi').toString('base64') });
        expect(r.replies[0].result).toMatchObject({ status: 201, to: 'http://localhost:3000/x' });
        expect(Buffer.from(r.replies[0].result.bytes).toString()).toBe('ok');
    });
    test('nothing there is an error, not silence', async () => {
        const r = await relay({}, { answer: () => ({ success: false, error: 'Nothing is running' }) });
        r.ask('link', { ruleId: 'l', url: API, method: 'GET' }, 1);
        r.ask('body', { id: 'x' }, 2);
        await sleep(10);
        expect(r.replies.map((x) => x.result.error).sort()).toEqual(['Nothing is running', 'The file is missing']);
    });
});

describe('features 4, 25, 27 and 35 in the relay', () => {
    test('a recording ships each finished call to the background, once', async () => {
        const r = await relay({ tab: { record: { id: 'rec1' } } });
        r.call(1);
        r.call(2, {}, null); // still going
        await sleep(5);
        expect(r.sentOfType('recordCall')).toEqual([expect.objectContaining({ id: 'rec1', call: expect.objectContaining({ method: 'POST', requestBody: '{"amount":499}', text: '{"ok":true}', status: 200, headers: { 'content-type': 'application/json' } }) })]);
    });
    test('"keep the last 50 calls ready": 50 calls, small bodies, nothing stored', async () => {
        const r = await relay({ tab: { ready: true } });
        for (let i = 1; i <= 60; i++) r.call(i);
        let got;
        r.chrome.runtime.onMessage._listeners.forEach((fn) => fn({ type: 'collect' }, {}, (x) => { got = x; }));
        expect(got.page.calls.length).toBe(50);
        expect(r.sent.filter((m) => m.type !== 'getRules')).toEqual([]);
    });
    test('how many calls the page made', async () => {
        const r = await relay();
        r.document.addEventListener('__splicetap_do__:' + r.nonce, () => r.ask('count', { n: 24 }), true);
        r.chrome.runtime.onMessage._listeners.forEach((fn) => fn({ type: 'howMany' }, {}, () => {}));
        expect(r.sentOfType('tabEvents')).toEqual([{ type: 'tabEvents', events: [{ kind: 'total', n: 24 }] }]);
    });
    test('the mark for one load is set, and gone after it', async () => {
        const r = await relay();
        let ok;
        r.chrome.runtime.onMessage._listeners.forEach((fn) => fn({ type: 'bareNext' }, {}, (x) => { ok = x.success; }));
        expect(ok).toBe(true);
        r.window.dispatchEvent(new Event('pagehide'));
        expect(r.window.sessionStorage.getItem('__splicetap_off__')).toBe('once'); // the next load reads it
        const bare = createRelay({ session: { __splicetap_off__: 'once' }, onMessage: async () => ({ success: true, active: false, rules: [], settings: {} }) });
        expect(bare.window.sessionStorage.getItem('__splicetap_off__')).toBe('once');
        bare.window.dispatchEvent(new Event('pagehide'));
        expect(bare.window.sessionStorage.getItem('__splicetap_off__')).toBe(null);
    });
    test('a site on the Never list keeps a mark; taken off, it goes', async () => {
        const r = await relay({ tab: { never: true }, active: false });
        await sleep(10);
        expect(r.window.localStorage.getItem('__splicetap_off__')).toBe('never');
        r.chrome.runtime.onMessage._listeners.forEach((fn) => fn({ type: 'syncState', active: true, rules: [], settings: {} }, {}, () => {}));
        await sleep(1050);
        expect(r.window.localStorage.getItem('__splicetap_off__')).toBe(null);
    });
});

describe('feature 24: watches', () => {
    const pay = (id, extra = {}) => ({ id: String(id), at: 1000 + id * 41, kind: 'fetch', url: 'https://x.test/pay', method: 'POST', body: '{"amount":499,"coupon":"NEW"}', done: true, status: 200, ms: 90, text: '{"ok":true}', ...extra });
    const watch = (checks, extra = {}) => ({ id: 'w', name: 'Pay', match: { url: '*/pay', method: 'POST' }, checks, ...extra });
    const once = { kind: 'count', op: 'exactly', n: 1 };
    const run = (checks, calls, { done = false, ...extra } = {}) => {
        const w = W.createWatches();
        w.set([watch(checks, extra)]);
        calls.forEach((c) => w.add(c));
        if (done) w.done();
        return w.results()[0];
    };

    test('exactly 1 is "1 so far" until Done', () => {
        expect(run([once], [pay(1)])).toMatchObject({ state: 'waiting', lines: [{ detail: '1 so far' }] });
        expect(run([once], [pay(1)], { done: true }).state).toBe('ok');
        expect(run([once], [], { done: true })).toMatchObject({ state: 'bad', lines: [{ detail: '0 sent' }] });
    });
    test('the same call again after it failed is said to be a retry; a double click is not', () => {
        const failed = pay(1, { done: true, status: 503, ms: 10 });
        expect(run([{ kind: 'count', op: 'atMost', n: 5 }], [failed, pay(2)]).lines[0].detail).toBe('2 so far, 1 of them a retry after a failure');
        expect(run([once], [pay(1), pay(2)]).lines[0].detail).not.toMatch(/retry/);
    });
    test('a double click: 2 sent, 41 ms apart', () => {
        expect(run([once], [pay(1), pay(2)])).toMatchObject({ state: 'bad', lines: [{ detail: '2 sent, 41 ms apart' }] });
    });
    test('never, at least, at most', () => {
        const never = { kind: 'count', op: 'atMost', n: 0 };
        expect(run([never], [])).toMatchObject({ state: 'waiting', lines: [{ text: 'Never sent' }] });
        expect(run([never], [], { done: true }).state).toBe('ok');
        expect(run([never], [pay(1)]).state).toBe('bad');
        expect(run([{ kind: 'count', op: 'atLeast', n: 2 }], [pay(1), pay(2)]).state).toBe('ok');
        expect(run([{ kind: 'count', op: 'atMost', n: 2 }], [pay(1), pay(2)]).state).toBe('waiting');
    });
    test('wrong values show what was expected and what came', () => {
        const body = (path, op, value) => ({ kind: 'body', path, op, value });
        expect(run([body('amount', 'equals', '499')], [pay(1)]).state).toBe('ok');
        expect(run([body('amount', 'equals', '500')], [pay(1)]).lines[0].detail).toBe('amount was 499, not 500');
        expect(run([body('coupon', 'contains', 'OLD')], [pay(1)]).lines[0].detail).toBe('coupon was NEW, without OLD');
        expect(run([body('gift', 'present')], [pay(1)]).lines[0].detail).toBe('gift was not sent');
        expect(run([{ kind: 'answer', path: 'ok', op: 'equals', value: 'true' }], [pay(1)]).state).toBe('ok');
        expect(run([{ kind: 'status', value: 201 }], [pay(1)]).lines[0].detail).toBe('Status was 200, not 201');
        expect(run([{ kind: 'time', ms: 50 }], [pay(1)]).lines[0].detail).toBe('It took 90 ms, over 50');
        expect(run([body('amount', 'equals', '499')], [pay(1, { body: 'amount=499&x=1' })]).state).toBe('ok');
    });
    test('an answer still on its way is waiting; other calls and beacons are not counted unless asked', () => {
        expect(run([{ kind: 'status', value: 200 }], [pay(1, { done: false, status: undefined })]).state).toBe('waiting');
        expect(run([once], [pay(1), pay(2, { url: 'https://x.test/other' })]).lines[0].detail).toBe('1 so far');
        expect(run([once], [pay(1, { kind: 'beacon' })]).lines[0].detail).toBe('0 so far');
        expect(run([once], [pay(1, { kind: 'beacon' })], { beacons: true }).lines[0].detail).toBe('1 so far');
    });
    test('says what left the browser', () => {
        expect(run([once], [pay(1, { left: false })]).note).toBe('0 of 1 left the browser; SpliceTap answered the rest');
    });
    test('through the relay: results as calls come, beacons only when ticked', async () => {
        const r = await relay();
        const panel = r.connect();
        panel.send({ type: 'watches', watches: [watch([once], { match: { url: '*/api/*', method: 'POST' } })] });
        expect(r.commands).toEqual([{ do: 'beacons', on: false }]);
        r.call(1);
        r.call(2);
        expect(panel.last('watches').results[0]).toMatchObject({ state: 'bad', lines: [{ detail: '2 sent, 1 ms apart' }] });
        panel.send({ type: 'watchesAgain' });
        expect(panel.last('watches').results[0].lines[0].detail).toBe('0 so far');
    });
    test('under half a millisecond a call with 20 watches', () => {
        const w = W.createWatches();
        w.set(Array.from({ length: 20 }, (_, i) => watch([once], { id: 'w' + i })));
        const start = performance.now();
        for (let i = 0; i < 1000; i++) w.add(pay(i, { url: 'https://x.test/other' + i }));
        expect((performance.now() - start) / 1000).toBeLessThan(0.5);
    });
});
