/**
 * Feature 4: record a visit and play its answers back. The background's part
 * through its real message listener; playing back through the shipped
 * interceptor and relay oracle.
 */
const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');
const { createInterceptor } = require('./helpers/injected-harness');
const { createRelay } = require('./helpers/relay-harness');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const { scriptOf, RECORD_LIMITS } = loadEsmModule(path.resolve(__dirname, '..', 'service_worker', 'recorder.js'));
const quiet = Object.assign({}, console, { log() {}, error() {}, warn() {} });
const PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/panel/panel.html' };
const TABS = [{ id: 1, url: 'https://www.shop.in/cart' }, { id: 2, url: 'https://www.shop.in/cart' }];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let restore = null;
let bg = null;
async function setup(options = {}) {
    const mock = createChromeMock({ tabs: TABS, session: { spliceTapTabs: {} }, ...options });
    restore = installChrome(mock.chrome);
    bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quiet }).default;
    if (options.bodies) bg.bodies = options.bodies;
    await bg.ready;
    const send = (message) => mock.dispatchMessage(message, PAGE);
    const from = (tabId, message) => mock.dispatchMessage(message, { id: 'test-extension-id', url: TABS[tabId - 1].url, frameId: 0, tab: TABS[tabId - 1] });
    let n = 0;
    const call = (url, text, extra) => ({ key: 'f.' + (++n), at: 1000 + n, ms: 5, method: 'GET', url: 'https://api.shop.in' + url, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json', 'content-encoding': 'br', 'set-cookie': 'a=b' }, text, kind: 'fetch', ...extra });
    const record = async (calls, options2) => {
        const { recording } = await send({ type: 'startRecording', tabId: 1, ...options2 });
        for (const c of calls) await from(1, { type: 'recordCall', id: recording.id, call: c });
        return recording.id;
    };
    return { mock, bg, send, from, call, record };
}
afterEach(() => {
    if (bg) for (const t of ['_trailingFlushTimer', '_endTimer', '_tabSaveTimer', '_loadRetryTimer']) if (bg[t]) clearTimeout(bg[t]);
    bg = null;
    if (restore) restore();
    restore = null;
});

/** A page playing what the background hands its tab. */
async function play(from, bodies) {
    const state = await from(1, { type: 'getRules' });
    const server = [];
    const h = createInterceptor({
        originalFetch: async (input, init) => { const r = new Request(input, init); server.push(r.url); return new Response('real'); },
        onAsk: async (kind, payload) => { const bytes = await bodies.get(payload.id); return { bytes: bytes.slice().buffer }; }
    });
    h.syncState({ rules: state.rules, tab: state.tab });
    const get = async (url, init) => { try { const r = await h.fetch('https://api.shop.in' + url, init); return { status: r.status, type: r.headers.get('content-type'), text: await r.text() }; } catch (e) { return e.message; } };
    return { h, get, server };
}

describe('recording', () => {
    test('a tab, from its first call: the tab is told, the page reloaded, one at a time', async () => {
        const { mock, send, from } = await setup();
        const { recording } = await send({ type: 'startRecording', tabId: 1, reload: true });
        expect((await from(1, { type: 'getRules' })).tab.record).toEqual({ id: recording.id });
        expect((await from(2, { type: 'getRules' })).tab).toBe(undefined);
        expect(mock.chrome.tabs._reloaded).toEqual([1]);
        expect((await send({ type: 'startRecording', tabId: 1 })).error).toMatch(/already/);
        expect((await send({ type: 'startRecording', tabId: 2 })).error).toMatch(/Another tab/);
        expect((await send({ type: 'stopRecording', tabId: 2 })).error).toMatch(/not being recorded/);
    });

    test('stopped, named, played: the same answers in the same order', async () => {
        const { bg: b, send, from, call, record } = await setup();
        const big = JSON.stringify({ rows: 'x'.repeat(5000), n: '{{timestamp}}' });
        const id = await record([
            call('/orders', '{"state":"pending"}'), call('/orders', '{"state":"done {{uuid}}"}'), call('/big', big),
            call('/logo', undefined, { bytes: btoa('\x89PNG'), headers: { 'Content-Type': 'image/png' } }),
            call('/broken', '', { failed: 'No answer', status: 0 }),
            call('/gone', '', { failed: 'The page gave up', status: 0 }),
            call('/search', '{"found":1}', { method: 'POST', requestBody: '{"q":"a","at":1}' }),
            call('/ai', undefined, { pieces: [{ wait: 1, text: 'data: a\n\n' }, { wait: 2, text: 'data: b\n\n' }], headers: { 'content-type': 'text/event-stream' } })
        ]);
        expect((await send({ type: 'getTab', tabId: 1, count: false })).tab.record).toMatchObject({ id, calls: 8 });
        const { recording } = await send({ type: 'stopRecording', tabId: 1 });
        expect(recording).toMatchObject({ id, unsaved: true, calls: 8, answers: 7 });
        const saved = await send({ type: 'saveRecording', id, name: 'Checkout', unrecorded: 'fail', ignore: ['at'] });
        expect(saved.scenario).toMatchObject({ name: 'Checkout', recordingId: id, unrecorded: 'fail', start: 'https://www.shop.in/cart' });
        await send({ type: 'useScenario', id: saved.scenario.id, tabId: 1 });

        const { get, server, h } = await play(from, b.bodies);
        expect((await get('/orders')).text).toBe('{"state":"pending"}');
        expect((await get('/orders')).text).toBe('{"state":"done {{uuid}}"}'); // exactly as it was
        expect((await get('/orders')).text).toBe('{"state":"done {{uuid}}"}');
        expect((await get('/big')).text).toBe(big);
        expect(await get('/logo')).toMatchObject({ type: 'image/png', status: 200 });
        expect(await get('/broken')).toMatch(/Failed to fetch/);
        expect((await get('/search', { method: 'POST', body: '{"at":99,"q":"a"}' })).text).toBe('{"found":1}');
        expect((await get('/ai')).text).toBe('data: a\n\ndata: b\n\n');
        expect(await get('/never')).toMatch(/Failed to fetch/);
        expect(server).toEqual([]);
        expect(h.oracle.status().playback).toMatchObject({ used: 7, total: 7, missed: [{ url: 'https://api.shop.in/never' }] });
    });

    test('a near miss, and "ignore this field"', async () => {
        const { bg: b, send, from, call, record } = await setup();
        const id = await record([call('/a?ts=1&page=2', '1')]);
        await send({ type: 'stopRecording', tabId: 1 });
        const { scenario } = await send({ type: 'saveRecording', id, name: 'R' });
        await send({ type: 'useScenario', id: scenario.id, tabId: 1 });
        const one = await play(from, b.bodies);
        expect((await one.get('/a?ts=2&page=2')).text).toBe('real');
        expect(one.h.oracle.status().playback.missed[0].near).toBe('https://api.shop.in/a?ts=1&page=2');
        await send({ type: 'ignoreField', id, field: 'ts' });
        expect((await (await play(from, b.bodies)).get('/a?ts=2&page=2')).text).toBe('1');
    });

    test('a near miss in the body names the field that changed, never its value', async () => {
        const { bg: b, send, from, call, record } = await setup();
        const post = (body) => ({ method: 'POST', requestBody: JSON.stringify(body) });
        const id = await record([call('/pay', '1', post({ order: { id: 7, sentAt: 1 }, tags: ['a'] })), call('/pay', '2', post({ order: { id: 9, sentAt: 5 }, tags: ['b'] }))]);
        await send({ type: 'stopRecording', tabId: 1 });
        const { scenario } = await send({ type: 'saveRecording', id, name: 'R' });
        await send({ type: 'useScenario', id: scenario.id, tabId: 1 });
        const body = JSON.stringify({ tags: ['a'], order: { id: 7, sentAt: 'secret-now' } });
        const one = await play(from, b.bodies);
        expect((await one.get('/pay', { method: 'POST', body })).text).toBe('real');
        const coverage = one.h.oracle.status().playback;
        expect(JSON.stringify(coverage)).not.toMatch(/secret-now/);
        await from(1, { type: 'tabEvents', events: [Object.assign({ kind: 'coverage' }, coverage)] });
        const [missed] = (await send({ type: 'getTab', tabId: 1 })).tab.coverage.missed;
        expect(missed).toMatchObject({ near: 'https://api.shop.in/pay', fields: ['sentAt'] });
        await send({ type: 'ignoreField', id, field: 'sentAt' });
        expect((await (await play(from, b.bodies)).get('/pay', { method: 'POST', body })).text).toBe('1');
    });

    test('an unsaved one goes when Chrome closes, a named one stays', async () => {
        const first = await setup();
        const a = await first.record([first.call('/a', '1')]);
        await first.send({ type: 'stopRecording', tabId: 1 });
        await first.send({ type: 'saveRecording', id: a, name: 'Kept' });
        const b2 = await first.record([first.call('/b', '2')]);
        const bodies = first.bg.bodies;
        await first.send({ type: 'stopRecording', tabId: 1 });
        restore();
        // The same browser, the worker started again: both are there.
        let next = await setup({ initial: JSON.parse(JSON.stringify(first.mock.raw)), bodies });
        expect((await next.send({ type: 'listRecordings' })).recordings.map((r) => r.id).sort()).toEqual([a, b2].sort());
        restore();
        next = await setup({ initial: JSON.parse(JSON.stringify(first.mock.raw)), session: {}, bodies });
        await sleep(20);
        expect((await next.send({ type: 'listRecordings' })).recordings).toMatchObject([{ id: a, name: 'Kept', calls: 1 }]);
    });

    test('a worker that slept goes on with the same recording', async () => {
        const first = await setup();
        const id = await first.record([first.call('/a', '1')]);
        await sleep(600); // written by then
        const { bodies } = first.bg;
        const session = JSON.parse(JSON.stringify(first.mock.rawSession));
        restore();
        const next = await setup({ initial: JSON.parse(JSON.stringify(first.mock.raw)), session, bodies });
        await next.from(1, { type: 'recordCall', id, call: next.call('/b', '2', { key: 'g.1', at: 5000 }) });
        expect((await next.send({ type: 'stopRecording', tabId: 1 })).recording).toMatchObject({ id, calls: 2 });
    });

    test('its limits: 500 calls, 5 MB an answer, and it says so', async () => {
        const { send, from, call } = await setup();
        const { recording } = await send({ type: 'startRecording', tabId: 1 });
        await from(1, { type: 'recordCall', id: recording.id, call: call('/more', undefined, { more: true }) });
        await Promise.all(Array.from({ length: RECORD_LIMITS.CALLS + 5 }, (_, i) => from(1, { type: 'recordCall', id: recording.id, call: call('/' + i, String(i)) })));
        const { recordings } = await send({ type: 'listRecordings' });
        expect(recordings).toMatchObject([{ calls: 500, answers: 499, full: 'Stopped at 500 calls' }]);
        expect((await from(1, { type: 'getRules' })).tab).toBe(undefined);
    });

    test('what a page says is not trusted: another recording\'s id, no tab recording, wrong shapes', async () => {
        const { send, from, call } = await setup();
        expect((await from(1, { type: 'recordCall', id: 'x', call: call('/a', '1') })).success).toBe(false);
        const { recording } = await send({ type: 'startRecording', tabId: 1 });
        expect((await from(1, { type: 'recordCall', id: 'other', call: call('/a', '1') })).success).toBe(false);
        expect((await from(2, { type: 'recordCall', id: recording.id, call: call('/a', '1') })).success).toBe(false);
        for (const bad of [null, 5, {}, { url: 7 }]) expect((await from(1, { type: 'recordCall', id: recording.id, call: bad })).success).toBe(false);
        await from(1, { type: 'recordCall', id: recording.id, call: { url: 'https://a.in/', headers: 'x', items: 4, status: 'x', at: 'y', text: 5 } });
        expect((await send({ type: 'stopRecording', tabId: 1 })).recording).toMatchObject({ calls: 1, answers: 0 });
    });

    test('"mask while recording": the store never has the real values, and the same value stays the same', async () => {
        const { bg: b, send, call, record } = await setup();
        const id = await record([
            call('/login', '{"email":"asha@bank.in","token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"}', { method: 'POST', requestBody: '{"email":"asha@bank.in"}' }),
            call('/me?email=asha%40bank.in', '{"email":"asha@bank.in"}')
        ], { mask: true });
        await send({ type: 'stopRecording', tabId: 1 });
        const { recording } = await send({ type: 'getRecording', id });
        expect(JSON.stringify(recording)).not.toMatch(/asha|eyJhbGci/);
        const email = JSON.parse(recording.calls[1].response.body).email;
        expect(recording.calls[0].requestBody).toContain(email);
        expect(b._maskers.has(id)).toBe(true);
    });

    test('deleted and put back, its scenario with it', async () => {
        const { send, call, record } = await setup();
        const id = await record([call('/a', '1')]);
        await send({ type: 'stopRecording', tabId: 1 });
        const { scenario } = await send({ type: 'saveRecording', id, name: 'R' });
        const gone = await send({ type: 'deleteRecording', id });
        expect(gone.scenarios.map((s) => s.id)).toEqual([scenario.id]);
        expect((await send({ type: 'getWork' })).work.scenarios).toEqual([]);
        await send({ type: 'restoreRecording', recording: gone.recording, scenarios: gone.scenarios });
        expect((await send({ type: 'getWork' })).work.scenarios).toMatchObject([{ id: scenario.id, recordingId: id }]);
        expect((await send({ type: 'listRecordings' })).recordings.length).toBe(1);
    });

    test('live connections: the longest version counts, and becomes a script', async () => {
        const { send, from, bg: b } = await setup();
        const { recording } = await send({ type: 'startRecording', tabId: 1 });
        const items = [{ open: true, at: 100 }, { dir: 'in', at: 110, data: 'welcome' }, { dir: 'out', at: 200, data: 'price?' }, { dir: 'in', at: 230, data: '5' }, { dir: 'in', at: 260, data: '6' }, { dir: 'out', at: 300, data: 'price?' }, { dir: 'in', at: 310, data: '7' }, { dir: 'in', at: 1, binary: 5 }];
        const socket = (list) => ({ type: 'recordCall', id: recording.id, call: { key: 's.1', kind: 'socket', at: 100, url: 'wss://live.shop.in/p?token=1', items: list } });
        await from(1, socket(items.slice(0, 2)));
        await from(1, socket(items));
        await send({ type: 'stopRecording', tabId: 1 });
        const { scenario } = await send({ type: 'saveRecording', id: recording.id, name: 'Live' });
        await send({ type: 'useScenario', id: scenario.id, tabId: 1 });
        const state = await from(1, { type: 'getRules' });
        expect(state.tab.playback.sockets).toEqual([{ url: 'wss://live.shop.in/p?token=1', items: [{ wait: 10, send: 'welcome' }, { when: 'price?', wait: 30, send: '5' }, { wait: 30, send: '6' }] }]);
        const { h } = await play(from, b.bodies);
        expect(h.oracle.answer({ kind: 'sockets', url: 'wss://live.shop.in/p?token=2' })).toMatchObject([{ played: 0, socket: { do: 'script', raw: true } }]);
        expect(h.oracle.answer({ kind: 'sockets', url: 'wss://other.in/' })).toEqual([]);
        expect(scriptOf('eventsource', [{ open: true, at: 5 }, { dir: 'in', at: 9, data: 'a', event: 'x', eventId: '1' }])).toEqual([{ wait: 4, data: 'a', event: 'x', id: '1' }]);
    });
});

describe('the relay', () => {
    test('ships each finished call while its tab is recorded, and open ones when asked', async () => {
        const r = createRelay({ onMessage: async (m) => (m.type === 'getRules' ? { success: true, active: true, rules: [], settings: {}, tab: { record: { id: 'rec1' }, live: true } } : { success: true }) });
        await sleep(10);
        r.ask('seen', { id: 1, kind: 'fetch', at: 1, url: 'https://a.in/x', method: 'POST', headers: { a: 'b' }, body: 'q' });
        r.ask('seen', { id: 1, done: true, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' }, text: 'hi', ms: 4 });
        r.ask('seen', { id: 2, kind: 'socket', socket: 1, at: 2, url: 'wss://a.in/', method: 'GET', headers: {}, body: null });
        r.ask('seen', { id: 2, item: { open: true, at: 3 } });
        r.ask('seen', { id: 2, item: { dir: 'in', at: 4, data: 'm' } });
        const shipped = () => r.sent.filter((m) => m.type === 'recordCall').map((m) => m.call);
        expect(shipped()).toMatchObject([{ method: 'POST', requestBody: 'q', text: 'hi', headers: { 'content-type': 'text/plain' }, ms: 4 }]);
        await new Promise((resolve) => r.chrome.runtime.onMessage._listeners.forEach((fn) => fn({ type: 'recordRest' }, {}, resolve)));
        expect(shipped()[1]).toMatchObject({ kind: 'socket', url: 'wss://a.in/', items: [{ open: true }, { data: 'm' }] });
    });
});
