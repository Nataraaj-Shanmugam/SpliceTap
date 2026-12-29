/** Feature 2 in DevTools: Chrome's own list beside the page's, the bridge to the tab, and a masked HAR file. */
const path = require('path');
const Net = require('../panel/network-calls');
const Mask = require('../src/mask');
const Har = require('../devtools/har');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const at = '2026-12-29T06:00:00.000Z';
const entry = (over = {}, request = {}) => ({
    _resourceType: 'fetch', startedDateTime: at, time: 12.4, request: { method: 'GET', url: 'https://api.shop.in/x?a=1#h', headers: [{ name: ':path', value: '/x' }, { name: 'Accept', value: '*/*' }], ...request },
    response: { status: 200, statusText: 'OK', headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Set-Cookie', value: 'a' }, { name: 'set-cookie', value: 'b' }], content: { size: 2 } }, getContent: (done) => done('{}', ''), ...over
});

describe('Chrome\'s own list', () => {
    test('a data call becomes a call of the list; files and other schemes do not', () => {
        const call = Net.callOf(entry(), 'net.1');
        expect(call).toMatchObject({ id: 'net.1', kind: 'fetch', url: 'https://api.shop.in/x?a=1', method: 'GET', status: 200, ms: 12, done: true, changed: false, outside: true, headers: { accept: '*/*' }, headers2: { 'content-type': 'application/json', 'set-cookie': 'a, b' } });
        expect(Net.callOf(entry({ _resourceType: 'image' }), 'n')).toBeNull();
        expect(Net.callOf(entry({}, { url: 'data:text/plain,x' }), 'n')).toBeNull();
        expect(Net.callOf(entry({ response: { status: 0, _error: 'net::ERR_FAILED', headers: [] } }), 'n').failed).toBe('net::ERR_FAILED');
    });
    test('a call the page\'s list has shows once, a worker\'s call shows too, with its answer', async () => {
        jest.useFakeTimers();
        const calls = [{ id: 'p.1', method: 'GET', at: Date.parse(at) + 900, url: 'https://www.shop.in/old', to: 'https://api.shop.in/x?a=1' }];
        const feed = { list: () => calls, outside: (c) => calls.push(c) };
        let finished;
        let left;
        const network = { onRequestFinished: { addListener: (f) => { finished = f; } }, onNavigated: { addListener: (f) => { left = f; } }, getHAR: (done) => done({ entries: [entry({}, { url: 'https://api.shop.in/early' })] }) };
        Net.start(feed, network);
        finished(entry()); // the page's own, sent elsewhere by a rule
        finished(entry({ getContent: (done) => done(Buffer.from('é').toString('base64'), 'base64') }, { method: 'POST', postData: { text: 'q' } })); // a worker's
        jest.advanceTimersByTime(2000);
        jest.useRealTimers();
        expect(calls.map((c) => c.url + ' ' + c.method)).toEqual(['https://www.shop.in/old GET', 'https://api.shop.in/early GET', 'https://api.shop.in/x?a=1 POST']);
        expect((await feed.more(calls[2].id)).text).toBe('é');
        expect(await feed.more('p.1')).toBeNull();
        left();
        expect(await feed.more(calls[2].id)).toBeNull();
    });
});

test('a HAR file is masked: address, headers and answer; numbers of other things stay', () => {
    const har = Har.buildHar([{ ts: 1, url: 'https://a.in/x?token=abcdef123456', method: 'GET', status: 200 }], [{ ts: 1, url: 'https://a.in/x?token=abcdef123456', method: 'GET', headers: { authorization: 'Bearer abcdefghijkl' }, contentType: 'application/json', body: '{"email":"priya@shop.in","n":5}' }], { now: 1 });
    const { har: out, found } = Mask.maskHar(har, {});
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/abcdef123456|abcdefghijkl|priya@/);
    expect(out.log.entries[0].response.content.text).toMatch(/"n":5/);
    expect(found.length).toBeGreaterThan(1);
    expect(JSON.stringify(har)).toMatch(/priya@/); // the log itself is as it was
});

describe('the background, for the panel\'s page inside DevTools', () => {
    const quiet = { ...console, log() {}, error() {}, warn() {} };
    const port = (name) => {
        const on = { message: [], disconnect: [] };
        return { name, sent: [], closed: false, on, sender: { url: 'chrome-extension://test-extension-id/panel/panel.html' }, postMessage(m) { this.sent.push(m); }, disconnect() { this.closed = true; }, onMessage: { addListener: (f) => on.message.push(f) }, onDisconnect: { addListener: (f) => on.disconnect.push(f) } };
    };
    let restore = null;
    let bg = null;
    afterEach(() => {
        if (bg) for (const t of ['_trailingFlushTimer', '_endTimer', '_tabSaveTimer', '_loadRetryTimer', '_libraryTimer', '_sweepTimer']) if (bg[t]) clearTimeout(bg[t]);
        if (restore) restore();
        bg = restore = null;
    });
    async function boot() {
        const connectors = [];
        const m = createChromeMock({ tabs: [{ id: 7, url: 'https://www.shop.in/' }], session: { spliceTapTabs: {} }, initial: { spliceTapSchemaVersion: 3 } });
        m.chrome.runtime.onConnect = { addListener: (f) => connectors.push(f) };
        const there = port('there');
        m.chrome.tabs.connect = jest.fn(() => there);
        m.chrome.tabs.reload = jest.fn(async () => undefined);
        restore = installChrome(m.chrome);
        bg = loadEsmModule(path.resolve(__dirname, '..', 'service_worker', 'background.js'), { chrome: m.chrome, console: quiet }).default;
        await bg.ready;
        const send = (message) => m.dispatchMessage(message, { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/panel/panel.html' });
        return { m, connectors, there, send };
    }
    test('messages go both ways, and the end of one side ends the other', async () => {
        const { m, connectors, there } = await boot();
        const page = port('splicetap-through 7 3 splicetap-calls');
        connectors.forEach((f) => f(page));
        expect(m.chrome.tabs.connect).toHaveBeenCalledWith(7, { name: 'splicetap-calls', frameId: 3 });
        there.on.message[0]({ type: 'hello' });
        page.on.message[0]({ type: 'get' });
        expect([page.sent, there.sent]).toEqual([[{ type: 'hello' }], [{ type: 'get' }]]);
        there.on.disconnect[0]();
        expect(page.sent.pop()).toEqual({ through: 'gone' });
        page.on.disconnect[0]();
        expect(there.closed).toBe(true);
    });
    test('a page of the web gets no such connection', async () => {
        const { m, connectors } = await boot();
        connectors.forEach((f) => f({ ...port('splicetap-through 7 0 splicetap-calls'), sender: { id: 'test-extension-id', tab: { id: 1 }, frameId: 0, url: 'https://evil.example/' } }));
        expect(m.chrome.tabs.connect).not.toHaveBeenCalled();
    });
    test('only the few calls that the page needs', async () => {
        const { m, send } = await boot();
        expect(await send({ type: 'callFor', name: 'tabs.reload', args: [7] })).toMatchObject({ success: true });
        expect(m.chrome.tabs.reload).toHaveBeenCalledWith(7, undefined);
        for (const name of ['tabs.remove', 'constructor', undefined]) expect((await send({ type: 'callFor', name, args: [] })).error).toBe('Unknown call');
    });
});
