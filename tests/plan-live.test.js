/* global MessageEvent */
/**
 * Feature 15: streams and sockets. src/live.js over a stand-in for Chrome's
 * WebSocket (the real one is in tests/e2e/plan-live.e2e.test.js), the
 * EventSource scripts, and what a recording makes of both.
 */
const path = require('path');
const { createInterceptor } = require('./helpers/injected-harness');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CloseEventStandIn extends Event {
    constructor(type, init = {}) { super(type); this.code = init.code || 0; this.reason = init.reason || ''; this.wasClean = !!init.wasClean; }
}
class NativeSocket extends EventTarget {
    constructor(url, protocols) {
        super();
        if (!/^wss?:/.test(String(url))) throw new SyntaxError('native says no');
        this._ = { url: String(url), protocols, state: 0, sent: [], binaryType: 'blob', protocol: '' };
        NativeSocket.all.push(this);
    }
    get url() { return this._.url; }
    get readyState() { return this._.state; }
    get bufferedAmount() { return 7; }
    get extensions() { return ''; }
    get protocol() { return this._.protocol; }
    get binaryType() { return this._.binaryType; }
    set binaryType(v) { this._.binaryType = v; }
    get onmessage() { return this._.onmessage || null; }
    set onmessage(v) { this._.onmessage = v; }
    get onopen() { return null; }
    set onopen(v) { this._.onopen = v; }
    get onerror() { return null; }
    set onerror(v) { this._.onerror = v; }
    get onclose() { return null; }
    set onclose(v) { this._.onclose = v; }
    send(data) { this._.sent.push(data); }
    close(...args) { this._.closed = args; this._.state = 3; this.dispatchEvent(new CloseEventStandIn('close', { code: args[0] || 1005, reason: args[1] || '', wasClean: true })); }
    // the server's side
    open(protocol = '') { this._.protocol = protocol; this._.state = 1; this.dispatchEvent(new Event('open')); }
    says(data) { this.dispatchEvent(new MessageEvent('message', { data, origin: 'wss://chat.test' })); }
    drop() { this._.state = 3; this.dispatchEvent(new Event('error')); this.dispatchEvent(new CloseEventStandIn('close', { code: 1006 })); }
}
NativeSocket.all = [];

const live = (() => {
    const kept = [globalThis.WebSocket, globalThis.CloseEvent];
    globalThis.WebSocket = NativeSocket;
    globalThis.CloseEvent = CloseEventStandIn;
    delete require.cache[require.resolve('../src/live.js')];
    const api = require('../src/live.js');
    globalThis.WebSocket = kept[0];
    globalThis.CloseEvent = kept[1];
    return api;
})();

const socketRule = (socket, extra) => ({ id: 's', name: 'Live', enabled: true, type: 'socket', match: { url: 'wss://chat.test/*', method: '*' }, socket, ...extra });
function page(rules = [], { on = true, tab = {}, sync = true, ...options } = {}) {
    NativeSocket.all = [];
    const h = createInterceptor({ live, ...options });
    h.window.WebSocket = NativeSocket;
    if (on) h.command({ do: 'live' });
    const state = { rules, tab: { live: true, ...tab } };
    if (sync) h.syncState(state);
    const open = (url = 'wss://chat.test/room', protocols) => {
        const ws = protocols === undefined ? new h.window.WebSocket(url) : new h.window.WebSocket(url, protocols);
        const events = [];
        for (const type of ['open', 'message', 'error', 'close']) ws.addEventListener(type, (e) => events.push(type === 'message' ? e.data : type === 'close' ? `close ${e.code}` : type));
        return { ws, events, native: () => NativeSocket.all[NativeSocket.all.length - 1] };
    };
    return { h, open, state };
}

describe('WebSocket is Chrome\'s own until it has to be more', () => {
    test('site off: untouched; site on with no rule for it: Chrome\'s own object', () => {
        const off = page([socketRule({ do: 'refuse' })], { on: false });
        expect(off.h.window.WebSocket).toBe(NativeSocket);
        const { h, open } = page([socketRule({ do: 'refuse' }, { match: { url: 'wss://other.test/*', method: '*' } })]);
        expect(h.window.WebSocket).not.toBe(NativeSocket);
        const { ws, native } = open();
        expect(ws).toBe(native());
        expect(ws instanceof h.window.WebSocket).toBe(true);
        expect([h.window.WebSocket.CONNECTING, h.window.WebSocket.OPEN, h.window.WebSocket.CLOSING, h.window.WebSocket.CLOSED]).toEqual([0, 1, 2, 3]);
        expect(h.window.WebSocket.name).toBe('WebSocket');
        expect(h.window.WebSocket.length).toBe(1);
        expect(() => h.window.WebSocket('wss://a.test')).toThrow(/Please use the 'new' operator/);
        expect(() => new h.window.WebSocket('nonsense://x')).toThrow('native says no');
    });

    test('before rules arrive it is connecting; then the real one opens', async () => {
        const { h, open, state } = page([socketRule({ do: 'change', from: 'server', find: 'x', with: 'y' })], { sync: false });
        const { ws, events } = open();
        expect(ws.readyState).toBe(0);
        expect(NativeSocket.all.length).toBe(0);
        expect(() => ws.send('early')).toThrow(/Still in CONNECTING state/);
        h.syncState(state);
        await sleep(0);
        expect(NativeSocket.all.length).toBe(1);
        NativeSocket.all[0].open('v2');
        NativeSocket.all[0].says('max');
        expect(events).toEqual(['open', 'may']);
        expect(ws.protocol).toBe('v2');
        expect(ws.bufferedAmount).toBe(7);
    });

    test('a page that leaves before the rules arrive', async () => {
        const { h, open, state } = page([socketRule({ do: 'change', from: 'server', delay: 1 })], { sync: false });
        const { ws, events } = open();
        ws.close();
        expect(ws.readyState).toBe(2);
        h.syncState(state);
        await sleep(10);
        expect(NativeSocket.all.length).toBe(0);
        expect(events).toEqual(['error', 'close 1006']);
        expect(ws.readyState).toBe(3);
    });
});

describe('a stand-in is a WebSocket to the page', () => {
    test('subclass, handlers, binaryType, constants, close checks', async () => {
        const { h } = page([socketRule({ do: 'change', from: 'server', find: 'a', with: 'b' })]);
        class Chat extends h.window.WebSocket { get mine() { return this.url; } }
        const ws = new Chat('wss://chat.test/x', ['one', 'two']);
        expect(ws instanceof Chat && ws instanceof h.window.WebSocket && ws instanceof EventTarget).toBe(true);
        expect(ws.mine).toBe('wss://chat.test/x');
        ws.binaryType = 'arraybuffer';
        expect(ws.binaryType).toBe('arraybuffer');
        ws.binaryType = 'nonsense';
        expect(ws.binaryType).toBe('arraybuffer');
        const native = NativeSocket.all[0];
        expect(native._.binaryType).toBe('arraybuffer');
        expect(native._.protocols).toEqual(['one', 'two']);
        const got = [];
        ws.onmessage = (e) => got.push('first ' + e.data);
        ws.onmessage = (e) => got.push(e.data, e.origin, e.isTrusted);
        native.open('two');
        native.says('banana');
        const bytes = new Uint8Array([1, 2]).buffer;
        native.says(bytes);
        expect(got).toEqual(['bbnbnb', 'wss://chat.test', false, bytes, 'wss://chat.test', false]);
        expect(() => ws.close(1001)).toThrow(/must be either 1000/);
        expect(() => ws.close(1000, 'x'.repeat(124))).toThrow(/123 bytes/);
        expect(() => ws.send()).toThrow(/1 argument required/);
        let closed = null;
        ws.onclose = (e) => { closed = [e.code, e.reason, e.wasClean]; };
        ws.close(3001, 'bye');
        expect(closed).toEqual([3001, 'bye', true]);
        expect(ws.readyState).toBe(3);
        expect(ws.send('late')).toBe(undefined);
        expect(Object.getOwnPropertyNames(ws)).toEqual([]);
        expect(() => new h.window.WebSocket('wss://chat.test/#part')).not.toThrow(); // Chrome's own answer, whatever it is
    });
});

describe('rules', () => {
    test('drop, change and delay, in each direction', async () => {
        const { h, open } = page([
            socketRule({ do: 'change', from: 'server', drop: 'ping' }, { id: 'a' }),
            socketRule({ do: 'change', from: 'page', find: 'qa', with: 'live' }, { id: 'b' }),
            socketRule({ do: 'change', from: 'server', delay: 30 }, { id: 'c' })
        ]);
        const logs = h.collect(h.channels.log);
        const { ws, events, native } = open();
        native().open();
        native().says('ping 1');
        native().says('one');
        native().says('two');
        ws.send('go to qa');
        expect(native()._.sent).toEqual(['go to live']);
        expect(events).toEqual(['open']);
        native().drop();
        await sleep(60);
        expect(events).toEqual(['open', 'one', 'two', 'error', 'close 1006']); // in order, then the close
        expect(logs.map((l) => l.note)).toEqual(['Message from the server dropped', 'Message to the server changed']);
    });
    test('refused: an error, then 1006, and no connection at all', async () => {
        const { open } = page([socketRule({ do: 'refuse' })]);
        const { ws, events } = open();
        expect(ws.readyState).toBe(0);
        await sleep(5);
        expect(events).toEqual(['error', 'close 1006']);
        expect(NativeSocket.all.length).toBe(0);
    });
    test('off means off, also while a rule is there', () => {
        const { h, open } = page([]);
        h.syncState({ active: false, rules: [socketRule({ do: 'refuse' })], tab: {} });
        expect(open().ws).toBe(NativeSocket.all[0]);
    });
});

describe('a script instead of a server', () => {
    test('messages, waits, repeat, "when the page sends", close', async () => {
        const { open } = page([socketRule({
            do: 'script', repeat: 2,
            items: [{ wait: 5, send: 'tick' }, { when: 'hello', wait: 1, send: 'hi {{request.body}}' }, { when: 'bye', wait: 0, close: 4001, reason: 'done' }]
        })]);
        const { ws, events } = open(undefined, ['chat.v1']);
        await sleep(3);
        expect(ws.protocol).toBe('chat.v1');
        ws.send('hello there');
        await sleep(40);
        expect(events.filter((e) => e === 'tick').length).toBe(2);
        expect(events.some((e) => /^hi /.test(e))).toBe(true);
        ws.send('bye');
        await sleep(5);
        expect(events[events.length - 1]).toBe('close 4001');
        expect(NativeSocket.all.length).toBe(0);
        expect(ws.bufferedAmount).toBe(0);
    });
    test('50 messages keep their times within 50 ms', async () => {
        const { h } = page([socketRule({ do: 'script', items: Array.from({ length: 50 }, (_, i) => ({ wait: 10, send: String(i) })) })]);
        const ws = new h.window.WebSocket('wss://chat.test/');
        const at = [];
        let start = 0;
        ws.onopen = () => { start = Date.now(); };
        ws.onmessage = (e) => at.push([Number(e.data), Date.now() - start]);
        await sleep(700);
        expect(at.map((a) => a[0])).toEqual(Array.from({ length: 50 }, (_, i) => i));
        for (const [i, ms] of at) expect(Math.abs(ms - (i + 1) * 10)).toBeLessThan(50);
    });
    test('a dropped connection: an error, then 1006', async () => {
        const { open } = page([socketRule({ do: 'script', items: [{ wait: 1, send: 'a' }, { wait: 1, close: 1006 }] })]);
        const { events } = open();
        await sleep(20);
        expect(events).toEqual(['open', 'a', 'error', 'close 1006']);
    });
});

describe('seen, and by hand', () => {
    test('messages both ways are told; one can be sent by hand either way, or the socket closed', () => {
        const { h, open } = page([], { tab: { observe: 1000 } });
        const { ws, events, native } = open();
        native().open();
        native().says('one');
        ws.send('two');
        ws.send(new Uint8Array(3));
        const seen = () => h.asked.filter((a) => a.kind === 'seen').map((a) => a.payload);
        const first = seen()[0];
        expect(first).toMatchObject({ kind: 'socket', url: 'wss://chat.test/room', method: 'GET' });
        const id = first.socket;
        h.command({ do: 'socket', message: { id, to: 'page', data: 'by hand' } });
        h.command({ do: 'socket', message: { id, to: 'server', data: 'to server' } });
        expect(events).toEqual(['open', 'one', 'by hand']);
        expect(native()._.sent).toEqual(['two', new Uint8Array(3), 'to server']);
        h.command({ do: 'socket', message: { id, close: 4000, reason: 'test' } });
        expect(events[events.length - 1]).toBe('close 4000');
        expect(seen().filter((s) => s.item).map(({ item: i }) => (i.open ? 'open' : `${i.dir} ${i.data === undefined ? i.binary + ' bytes' : i.data}`)))
            .toEqual(['open', 'in one', 'out two', 'out 3 bytes', 'in by hand', 'out to server']);
        expect(seen()[seen().length - 1]).toMatchObject({ done: true, status: 101, closed: { code: 4000, reason: 'test' } });
    });
});

describe('EventSource', () => {
    class NativeES extends EventTarget {
        constructor(url) { super(); this._ = { url, state: 0 }; NativeES.all.push(this); }
        get url() { return this._.url; }
        get readyState() { return this._.state; }
        get withCredentials() { return false; }
        get onopen() { return null; } set onopen(v) { this._.o = v; }
        get onmessage() { return null; } set onmessage(v) { this._.m = v; }
        get onerror() { return null; } set onerror(v) { this._.e = v; }
        close() { this._.state = 2; }
    }
    Object.assign(NativeES, { CONNECTING: 0, OPEN: 1, CLOSED: 2, all: [] });
    const esPage = (rules, tab) => {
        NativeES.all = [];
        const h = createInterceptor({ EventSource: NativeES });
        h.syncState({ rules, tab });
        const es = new h.window.EventSource('https://example.test/api/events');
        const events = [];
        for (const type of ['open', 'message', 'price', 'error']) es.addEventListener(type, (e) => events.push(e.data === undefined ? type : `${type} ${e.data} ${e.lastEventId}`));
        return { h, es, events };
    };
    const mock = (response, extra) => ({ id: 'e', name: 'E', enabled: true, type: 'mock', match: { url: '*/api/*', method: '*' }, response: { mode: 'static', statusCode: 200, headers: {}, ...response }, ...extra });

    test('a script: names, ids, waits, repeat, and a break', async () => {
        const { es, events } = esPage([mock({ stream: { kind: 'sse', repeat: 2, end: 'break', items: [{ wait: 2, data: 'a', id: '1' }, { wait: 2, event: 'price', data: '{{request.method}}' }] } })]);
        await sleep(60);
        expect(events).toEqual(['open', 'message a 1', 'price GET 1', 'message a 1', 'price GET 1', 'error']);
        expect(es.readyState).toBe(2);
    });
    test('a wait works with it; no connection fails it; the real one after its steps', async () => {
        const wait = { id: 'w', name: 'W', enabled: true, type: 'delay', then: 'continue', delayMs: 30, match: { url: '*/api/*', method: '*' } };
        const slow = esPage([wait, mock({ stream: { kind: 'text', items: [{ wait: 0, data: 'data: x\n\n' }] } })]);
        await sleep(15);
        expect(slow.events).toEqual([]);
        await sleep(40);
        expect(slow.events).toEqual(['open', 'message x ']);
        const lost = esPage([mock({ fault: { kind: 'offline' } })]);
        await sleep(5);
        expect(lost.events).toEqual(['error']);
    });
    test('looked at: the real stream, told message by message', async () => {
        const { h, es, events } = esPage([], { observe: 1000 });
        expect(NativeES.all.length).toBe(1);
        NativeES.all[0].dispatchEvent(new Event('open'));
        NativeES.all[0].dispatchEvent(new MessageEvent('price', { data: '5', lastEventId: '9' }));
        expect(events).toEqual(['open', 'price 5 9']);
        es.close();
        const seen = h.asked.filter((a) => a.kind === 'seen').map((a) => a.payload);
        expect(seen.map((s) => (s.item ? s.item.event || 'open' : s.done ? 'done ' + s.status : s.kind))).toEqual(['eventsource', 'open', 'price', 'done 200']);
    });
});

describe('the background', () => {
    const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
    const quiet = Object.assign({}, console, { log() {}, error() {}, warn() {} });
    test('the word is registered for the chosen sites only, and put back at a start', async () => {
        const start = async (mock) => {
            const restore = installChrome(mock.chrome);
            const bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quiet }).default;
            await bg.ready;
            await sleep(10);
            return { restore, bg, send: (message) => mock.dispatchMessage(message, { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/x.html' }) };
        };
        const mock = createChromeMock({ session: { spliceTapTabs: {} } });
        const scripts = () => Array.from(mock.chrome.scripting._all.values());
        const a = await start(mock);
        expect(scripts()).toEqual([]);
        await a.send({ type: 'setSite', list: 'live', site: 'https://shop.in/x', on: true });
        await a.send({ type: 'setSite', list: 'live', site: 'http://localhost:3000', on: true });
        expect(scripts()).toMatchObject([{ id: 'splicetap-live', js: ['content/live-on.js'], matches: ['*://*.shop.in/*', '*://localhost/*', '*://shop.in/*'], runAt: 'document_start', allFrames: true }]);
        a.restore();
        const again = createChromeMock({ initial: JSON.parse(JSON.stringify(mock.raw)), session: { spliceTapTabs: {} } });
        const b = await start(again);
        expect(again.chrome.scripting._all.size).toBe(1);
        await b.send({ type: 'setSite', list: 'live', site: 'shop.in', on: false });
        await b.send({ type: 'setSite', list: 'live', site: 'localhost:3000', on: false });
        expect(again.chrome.scripting._all.size).toBe(0);
        b.restore();
    });
});

test('a test tool\'s own WebSocket: members one prototype up, some of them plain fields', async () => {
    class Tool extends EventTarget {
        constructor(url) { super(); this.url = url; this.readyState = 0; this.extensions = ''; this.protocol = ''; this.bufferedAmount = 0; this._on = {}; Tool.last = this; }
        get binaryType() { return 'blob'; }
        set binaryType(v) { this._b = v; }
        send(data) { this.sent = data; }
        close() { this.readyState = 3; }
    }
    for (const type of ['open', 'message', 'error', 'close']) Object.defineProperty(Tool.prototype, 'on' + type, { configurable: true, get() { return this._on[type] || null; }, set(f) { this._on[type] = f; this.addEventListener(type, f); } });
    class TheirSocket extends Tool {}
    const kept = [globalThis.WebSocket, globalThis.CloseEvent];
    globalThis.WebSocket = TheirSocket;
    globalThis.CloseEvent = CloseEventStandIn;
    delete require.cache[require.resolve('../src/live.js')];
    if (typeof jest.resetModules === 'function') jest.resetModules();
    const theirs = require('../src/live.js');
    globalThis.WebSocket = kept[0];
    globalThis.CloseEvent = kept[1];
    const h = createInterceptor({ live: theirs });
    h.window.WebSocket = TheirSocket;
    h.command({ do: 'live' });
    h.syncState({ rules: [socketRule({ do: 'refuse' }, { match: { url: 'wss://chat.test/no*', method: '*' } }), socketRule({ do: 'change', from: 'server', find: 'a', with: 'b' }, { id: 't' })], tab: { live: true } });
    const said = [];
    const refused = new h.window.WebSocket('wss://chat.test/no');
    refused.onclose = (e) => said.push(e.code);
    expect(refused.readyState).toBe(0);
    await sleep(30);
    expect([said, refused.readyState]).toEqual([[1006], 3]);
    const ws = new h.window.WebSocket('wss://chat.test/room');
    ws.onmessage = (e) => said.push(e.data);
    Tool.last.readyState = 1;
    Tool.last.dispatchEvent(new Event('open'));
    Tool.last.dispatchEvent(new MessageEvent('message', { data: 'cat' }));
    ws.send('hi');
    expect([said, Tool.last.sent, ws.readyState, ws.url]).toEqual([[1006, 'cbt'], 'hi', 1, 'wss://chat.test/room']);
    const plain = new TheirSocket('wss://elsewhere.test/');
    plain.readyState = 2;
    expect(plain.readyState).toBe(2);
});
