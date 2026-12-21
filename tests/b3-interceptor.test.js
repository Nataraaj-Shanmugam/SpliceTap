/* global MessageEvent */
/**
 * Batch 3, group G1 "interceptor": EVENTSOURCE (EventSource interception),
 * EARLY (requests made before the first state are held) and PER-42's XHR
 * half (XHR follows a mocked 3xx), in content/injected.js and
 * content/content.js.
 *
 * The interceptor runs under the shared harness (page https://example.test/page).
 * Node has no EventSource, so a stand-in for the native one is passed in;
 * what only Chrome can show is in tests/e2e/b3-interceptor.e2e.test.js.
 */

const { createInterceptor } = require('./helpers/injected-harness');

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function mockRule(id, match = {}, response = {}, extra = {}) {
    return {
        id,
        name: id,
        enabled: true,
        type: 'mock',
        match: { url: '*/api/*', method: '*', ...match },
        response: { statusCode: 200, headers: JSON_HEADERS, body: { mocked: id }, delay: 0, mode: 'static', ...response },
        ...extra
    };
}

const typedRule = (id, type, match = {}, extra = {}) =>
    ({ id, name: id, enabled: true, type, match: { url: '*/api/*', method: '*', ...match }, ...extra });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in for the browser's EventSource: records what it was built with. */
function createNativeEventSource() {
    const built = [];
    class EventSource extends EventTarget {
        constructor(url, init) {
            super();
            if (arguments.length === 0) throw new TypeError("Failed to construct 'EventSource': 1 argument required");
            this._url = new URL(url, 'https://example.test/page').href;
            this._init = init;
            this._state = 0;
            built.push(this);
        }
        get url() { return this._url; }
        get readyState() { return this._state; }
        get withCredentials() { return !!(this._init && this._init.withCredentials); }
        close() { this._state = 2; }
        // Test hooks: what the network would do.
        serverOpen() { this._state = 1; this.dispatchEvent(new Event('open')); }
        serverEvent(type, data, lastEventId = '') {
            this.dispatchEvent(new MessageEvent(type, { data, lastEventId, origin: new URL(this._url).origin }));
        }
    }
    for (const [name, value] of [['CONNECTING', 0], ['OPEN', 1], ['CLOSED', 2]]) {
        Object.defineProperty(EventSource, name, { value, enumerable: true });
        Object.defineProperty(EventSource.prototype, name, { value, enumerable: true });
    }
    return { EventSource, built };
}

/** An interceptor with a native EventSource stand-in, holding these rules. */
function esHarness(rules, settings = {}) {
    const native = createNativeEventSource();
    const h = createInterceptor({ EventSource: native.EventSource });
    const logs = h.collect(h.channels.log);
    if (rules) h.syncState({ rules, settings });
    return { h, native, logs, ES: () => h.window.EventSource };
}

/** Every event an EventSource dispatches, in order. */
function record(es, types = ['open', 'message', 'error']) {
    const seen = [];
    for (const type of types) {
        es.addEventListener(type, (event) => seen.push({
            type: event.type,
            data: event.data,
            lastEventId: event.lastEventId,
            origin: event.origin,
            readyState: es.readyState
        }));
    }
    return seen;
}

describe('EVENTSOURCE: the wrapper is native-shaped', () => {
    test('named EventSource, length 1, a TypeError without new, statics and a consistent prototype', () => {
        const { native, ES } = esHarness([mockRule('m')]);
        const Wrapper = ES();
        expect(Wrapper).not.toBe(native.EventSource);
        expect(Wrapper.name).toBe('EventSource');
        expect(Wrapper.length).toBe(1);
        expect(() => Wrapper('https://example.test/api/x')).toThrow(TypeError);
        expect(Wrapper.prototype).toBe(native.EventSource.prototype);
        expect(Wrapper.prototype.constructor).toBe(Wrapper);
        expect([Wrapper.CONNECTING, Wrapper.OPEN, Wrapper.CLOSED]).toEqual([0, 1, 2]);
    });

    test('with no matching rule the page gets the native object itself', () => {
        const { native, ES } = esHarness([mockRule('m', { url: '*/other/*' })]);
        const es = new (ES())('/stream', { withCredentials: true });
        expect(native.built).toHaveLength(1);
        expect(es).toBe(native.built[0]);
        expect(es.url).toBe('https://example.test/stream');
        expect(es.withCredentials).toBe(true);
    });

    test('a mocked instance is an EventSource: instanceof, constructor, url, withCredentials, readyState', () => {
        const { native, ES } = esHarness([mockRule('m')]);
        const Wrapper = ES();
        const es = new Wrapper('/api/feed', { withCredentials: true });
        expect(native.built).toHaveLength(0);
        expect(es instanceof Wrapper).toBe(true);
        expect(Object.getPrototypeOf(es)).toBe(Wrapper.prototype);
        expect(es.constructor).toBe(Wrapper);
        expect(es.url).toBe('https://example.test/api/feed');
        expect(es.withCredentials).toBe(true);
        expect(es.readyState).toBe(0);
        expect(es.CLOSED).toBe(2);
        expect(Object.keys(es)).toEqual([]);
        es.close();
    });

    test('subclassing works, with and without a rule', async () => {
        const { native, ES } = esHarness([mockRule('m', { url: '*/api/mock*' })]);
        class Feed extends ES() {
            constructor(url) {
                super(url);
                this.tag = 'feed';
            }
            describe() { return `${this.tag}:${this.url}`; }
        }
        const passed = new Feed('/api/passthrough');
        const mocked = new Feed('/api/mocked');
        for (const es of [passed, mocked]) {
            expect(es instanceof Feed).toBe(true);
            expect(es instanceof ES()).toBe(true);
            expect(es.tag).toBe('feed');
        }
        expect(passed).toBe(native.built[0]);
        expect(mocked.describe()).toBe('feed:https://example.test/api/mocked');
        const seen = record(mocked);
        await wait(30);
        expect(seen.map((e) => e.type)).toEqual(['open', 'message']);
        mocked.close();
    });

    test('a call the native constructor refuses throws its own error', () => {
        const { ES } = esHarness([mockRule('m')]);
        expect(() => new (ES())()).toThrow(/1 argument required/);
    });

    test('with no rules at all the native object is returned untouched', () => {
        const { native, ES } = esHarness([]);
        const es = new (ES())('/api/x');
        expect(es).toBe(native.built[0]);
    });
});

describe('EVENTSOURCE: rule types', () => {
    test('block: error, CLOSED, no connection, logged with note EventSource', async () => {
        const { native, ES, logs } = esHarness([typedRule('b', 'block')]);
        const es = new (ES())('/api/feed');
        const seen = record(es);
        let handlerThis = null;
        es.onerror = function () { handlerThis = this; };
        expect(es.readyState).toBe(0);
        await wait(20);
        expect(native.built).toHaveLength(0);
        expect(seen).toEqual([{ type: 'error', data: undefined, lastEventId: undefined, origin: undefined, readyState: 2 }]);
        expect(handlerThis).toBe(es);
        expect(es.readyState).toBe(2);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ ruleId: 'b', ruleType: 'block', method: 'GET', status: 0, note: 'EventSource', url: 'https://example.test/api/feed' });
    });

    test('redirect: the native EventSource is constructed with the new URL', () => {
        const { native, ES, logs } = esHarness([
            typedRule('r', 'redirect', { url: '/\\/api\\/(\\w+)/' }, { redirect: { destination: 'https://cdn.test/v2/$1' } })
        ]);
        const es = new (ES())('/api/feed', { withCredentials: true });
        expect(native.built).toHaveLength(1);
        expect(es).toBe(native.built[0]);
        expect(es.url).toBe('https://cdn.test/v2/feed');
        expect(es.withCredentials).toBe(true);
        expect(logs[0]).toMatchObject({ ruleId: 'r', ruleType: 'redirect', redirectedTo: 'https://cdn.test/v2/feed', note: 'EventSource' });
    });

    test('delay: CONNECTING with no connection until delayMs, then the real one, its events re-dispatched', async () => {
        const { native, ES, logs } = esHarness([typedRule('d', 'delay', {}, { delayMs: 80 })]);
        const es = new (ES())('/api/feed');
        const seen = record(es, ['open', 'message', 'error', 'tick']);
        const handled = [];
        es.onmessage = (event) => handled.push(event.data);
        await wait(40);
        expect(native.built).toHaveLength(0);
        expect(es.readyState).toBe(0);
        expect(logs).toHaveLength(0);

        await wait(70);
        expect(native.built).toHaveLength(1);
        const real = native.built[0];
        expect(real.url).toBe('https://example.test/api/feed');
        expect(logs[0]).toMatchObject({ ruleId: 'd', ruleType: 'delay', note: 'EventSource' });
        expect(logs[0].elapsedMs).toBeGreaterThanOrEqual(75);

        real.serverOpen();
        real.serverEvent('message', 'one', '7');
        real.serverEvent('tick', 'custom');
        expect(es.readyState).toBe(1);
        expect(seen.map((e) => [e.type, e.data])).toEqual([['open', undefined], ['message', 'one'], ['tick', 'custom']]);
        expect(seen[1]).toMatchObject({ lastEventId: '7', origin: 'https://example.test' });
        expect(handled).toEqual(['one']);

        es.close();
        expect(es.readyState).toBe(2);
        expect(real.readyState).toBe(2);
        real.serverEvent('message', 'after close');
        expect(seen).toHaveLength(3);
    });

    test('delay: close() during the delay means no connection is ever made', async () => {
        const { native, ES } = esHarness([typedRule('d', 'delay', {}, { delayMs: 30 })]);
        const es = new (ES())('/api/feed');
        es.close();
        await wait(60);
        expect(native.built).toHaveLength(0);
        expect(es.readyState).toBe(2);
    });

    test('mock with SSE text: open first, then each event — event:, id:, multi-line data:', async () => {
        const body = ': a comment\n' +
            'data: first\n\n' +
            'event: update\nid: 42\ndata: line one\ndata: line two\n\n' +
            'retry: 1000\n' +
            'data:no-space\n\n' +
            'id: 43\nevent: update\ndata: {"n":3}';
        const { native, ES, logs } = esHarness([mockRule('sse', {}, { body, headers: { 'Content-Type': 'text/event-stream' } })]);
        const es = new (ES())('/api/feed');
        const seen = record(es, ['open', 'message', 'update', 'error']);
        expect(es.readyState).toBe(0);
        await wait(40);
        expect(native.built).toHaveLength(0);
        expect(seen.map((e) => [e.type, e.data, e.lastEventId])).toEqual([
            ['open', undefined, undefined],
            ['message', 'first', ''],
            ['update', 'line one\nline two', '42'],
            ['message', 'no-space', '42'],
            ['update', '{"n":3}', '43']
        ]);
        expect(seen[0].readyState).toBe(1);
        expect(seen[1].origin).toBe('https://example.test');
        expect(es.readyState).toBe(1);
        expect(logs[0]).toMatchObject({ ruleId: 'sse', ruleType: 'mock', status: 200, note: 'EventSource' });

        // Stays OPEN, no reconnect, until close().
        await wait(40);
        expect(es.readyState).toBe(1);
        expect(seen).toHaveLength(5);
        es.close();
        expect(es.readyState).toBe(2);
    });

    test('mock with a JSON body: one message carrying the JSON text', async () => {
        const { ES } = esHarness([mockRule('json', {}, { body: { items: [1, 2], ok: true } })]);
        const es = new (ES())('/api/feed');
        const seen = record(es);
        await wait(30);
        expect(seen.map((e) => [e.type, e.data])).toEqual([['open', undefined], ['message', '{"items":[1,2],"ok":true}']]);
        es.close();
    });

    test('mock with a plain string body and no data: lines: one message', async () => {
        const { ES } = esHarness([mockRule('text', {}, { body: 'just text\nsecond line' })]);
        const es = new (ES())('/api/feed');
        const seen = record(es);
        await wait(30);
        expect(seen.map((e) => e.data)).toEqual([undefined, 'just text\nsecond line']);
        es.close();
    });

    test('mock placeholders are filled in an SSE body', async () => {
        const { ES } = esHarness([mockRule('ph', {}, { body: 'data: {{request.method}} {{request.url}}\n\n' })]);
        const es = new (ES())('/api/feed');
        const seen = record(es);
        await wait(30);
        expect(seen[1].data).toBe('GET https://example.test/api/feed');
        es.close();
    });

    test('mock response.delay applies before open', async () => {
        const { ES } = esHarness([mockRule('slow', {}, { body: 'data: x\n\n', delay: 80 })]);
        const es = new (ES())('/api/feed');
        const seen = record(es);
        await wait(40);
        expect(seen).toEqual([]);
        expect(es.readyState).toBe(0);
        await wait(70);
        expect(seen.map((e) => e.type)).toEqual(['open', 'message']);
        es.close();
    });

    test('close() from a message handler stops the remaining events', async () => {
        const { ES } = esHarness([mockRule('m', {}, { body: 'data: 1\n\ndata: 2\n\ndata: 3\n\n' })]);
        const es = new (ES())('/api/feed');
        const seen = [];
        es.onmessage = (event) => {
            seen.push(event.data);
            if (event.data === '2') es.close();
        };
        await wait(40);
        expect(seen).toEqual(['1', '2']);
        expect(es.readyState).toBe(2);
    });

    test('a mock whose status is not 200 fails the connection, as natively', async () => {
        const { ES } = esHarness([mockRule('m', {}, { statusCode: 500, body: 'data: x\n\n' })]);
        const es = new (ES())('/api/feed');
        const seen = record(es);
        await wait(30);
        expect(seen.map((e) => e.type)).toEqual(['error']);
        expect(es.readyState).toBe(2);
    });

    test('a patch-mode mock leaves the stream to the network, with a note', () => {
        const { native, ES, logs } = esHarness([mockRule('p', {}, { mode: 'patch', patch: { a: 1 } })]);
        new (ES())('/api/feed');
        expect(native.built).toHaveLength(1);
        expect(logs[0].note).toMatch(/^EventSource — patch mode/);
    });

    test('first enabled match wins, and rule types other than interceptor ones are skipped', async () => {
        const { native, ES, logs } = esHarness([
            { ...mockRule('off'), enabled: false },
            typedRule('hdr', 'headers'),
            typedRule('b', 'block', { url: '*/api/feed*' }),
            mockRule('m')
        ]);
        new (ES())('/api/feed');
        await wait(20);
        expect(native.built).toHaveLength(0);
        expect(logs.map((l) => l.ruleId)).toEqual(['b']);
    });

    test('pageDomains apply', () => {
        const { native, ES } = esHarness([mockRule('elsewhere', { pageDomains: ['other.test'] })]);
        const es = new (ES())('/api/feed');
        expect(es).toBe(native.built[0]);
    });

    test('a header condition cannot match an EventSource (it sends none of the page\'s headers)', () => {
        const { native, ES } = esHarness([mockRule('h', { headers: { 'x-a': '1' } })]);
        new (ES())('/api/feed');
        expect(native.built).toHaveLength(1);
    });

    test('callFilter applies: only the first construction is mocked', async () => {
        const { native, ES } = esHarness([mockRule('first', { callFilter: { mode: 'first', n: 1 } })]);
        const first = new (ES())('/api/feed');
        const second = new (ES())('/api/feed');
        expect(native.built).toEqual([second]);
        expect(first).not.toBe(second);
        first.close();
    });

    test('the rule data never reaches the page: the mocked instance has no own enumerable state', () => {
        const { ES } = esHarness([mockRule('secret', {}, { body: 'data: hidden\n\n' })]);
        const es = new (ES())('/api/feed');
        // RA-3: EventSource.prototype's own members answer for the stand-in,
        // so it has no own property where the prototype has the member. This
        // stand-in prototype has no on<type> attributes (Chrome's has), so
        // only those are own here; in Chrome the list is empty.
        expect(JSON.stringify(Object.getOwnPropertyNames(es).sort()))
            .toBe(JSON.stringify(['onerror', 'onmessage', 'onopen']));
        for (const name of Object.getOwnPropertyNames(es)) {
            expect(Object.getOwnPropertyDescriptor(es, name).enumerable).toBe(false);
        }
        es.close();
    });

    test('OFF: the native constructor, untouched', () => {
        const native = createNativeEventSource();
        const h = createInterceptor({ EventSource: native.EventSource });
        h.syncState({ active: false, rules: [mockRule('m')] });
        const es = new h.window.EventSource('/api/feed');
        expect(es).toBe(native.built[0]);
    });
});

describe('EARLY: requests made before the first state', () => {
    /** An interceptor with its channel bootstrapped but no state yet. */
    function early(options = {}) {
        const native = createNativeEventSource();
        const h = createInterceptor({ EventSource: native.EventSource, ...options });
        const logs = h.collect(h.channels.log);
        return { h, native, logs };
    }

    test('a fetch made before the state waits for it and gets the mock, logged with elapsedMs covering the hold', async () => {
        const { h, logs } = early();
        const t0 = Date.now();
        const pending = h.fetch('https://example.test/api/early');
        await wait(60);
        expect(h.passthroughCalls).toHaveLength(0);
        h.syncState({ rules: [mockRule('m')] });
        const response = await pending;
        expect(await response.json()).toEqual({ mocked: 'm' });
        expect(Date.now() - t0).toBeLessThan(250);
        expect(h.passthroughCalls).toHaveLength(0);
        expect(logs).toHaveLength(1);
        expect(logs[0].elapsedMs).toBeGreaterThanOrEqual(55);
    });

    test('no state ever: the fetch passes through after about 300 ms, no more', async () => {
        const { h } = early();
        const t0 = Date.now();
        const response = await h.fetch('https://example.test/api/early');
        const added = Date.now() - t0;
        expect(await response.json()).toEqual({ origin: true });
        expect(added).toBeGreaterThanOrEqual(280);
        expect(added).toBeLessThan(400);
    });

    test('once the state is applied nothing is held: the call reaches the network synchronously', async () => {
        const { h } = early();
        h.syncState({ rules: [] });
        const pending = h.fetch('https://example.test/api/x');
        expect(h.passthroughCalls).toHaveLength(1); // inside the fetch() call itself
        await pending;

        h.syncState({ rules: [mockRule('m', { url: '*/other/*' })] });
        const t0 = Date.now();
        await h.fetch('https://example.test/api/x');
        expect(Date.now() - t0).toBeLessThan(50);
        expect(h.passthroughCalls).toHaveLength(2);
    });

    test('an inactive state releases the hold too (OFF, or a frame the relay does not serve)', async () => {
        const { h } = early();
        const pending = h.fetch('https://example.test/api/x');
        h.syncState({ active: false, rules: [mockRule('m')] });
        const t0 = Date.now();
        expect(await (await pending).json()).toEqual({ origin: true });
        expect(Date.now() - t0).toBeLessThan(100);
    });

    test('an AbortSignal aborting during the hold rejects at once', async () => {
        const { h } = early();
        const controller = new AbortController();
        const t0 = Date.now();
        const pending = h.fetch('https://example.test/api/x', { signal: controller.signal });
        setTimeout(() => controller.abort(), 20);
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(Date.now() - t0).toBeLessThan(200);
        expect(h.passthroughCalls).toHaveLength(0);
    });

    test('an async XHR sent before the state is mocked once it arrives; elapsedMs covers the hold', async () => {
        const { h, logs } = early();
        const xhr = h.newXHR();
        const done = new Promise((resolve) => xhr.addEventListener('loadend', resolve));
        const events = [];
        for (const type of ['loadstart', 'load', 'loadend']) xhr.addEventListener(type, () => events.push(type));
        xhr.open('GET', 'https://example.test/api/early');
        xhr.send();
        await wait(50);
        expect(xhr.readyState).toBe(1);
        expect(h.xhrCalls).toHaveLength(0);
        h.syncState({ rules: [mockRule('m')] });
        await done;
        expect(JSON.parse(xhr.responseText)).toEqual({ mocked: 'm' });
        expect(events).toEqual(['loadstart', 'load', 'loadend']);
        expect(h.xhrCalls).toHaveLength(0);
        expect(logs[0].elapsedMs).toBeGreaterThanOrEqual(45);
    });

    test('an async XHR with no state ever goes to the network after about 300 ms', async () => {
        const { h } = early();
        const xhr = h.newXHR();
        const t0 = Date.now();
        const done = new Promise((resolve) => xhr.addEventListener('loadend', resolve));
        xhr.open('GET', 'https://example.test/api/early');
        xhr.send();
        await done;
        expect(h.xhrCalls).toHaveLength(1);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
        expect(Date.now() - t0).toBeLessThan(400);
    });

    test('a synchronous XHR cannot wait and passes through at once', () => {
        const { h } = early();
        const xhr = h.newXHR();
        xhr.open('GET', 'https://example.test/api/sync', false);
        xhr.send();
        expect(h.xhrCalls).toHaveLength(1);
    });

    test('abort() during the hold fires abort and loadend, and nothing is sent', async () => {
        const { h } = early();
        const xhr = h.newXHR();
        const events = [];
        for (const type of ['readystatechange', 'abort', 'loadend', 'load']) xhr.addEventListener(type, () => events.push(`${type}:${xhr.readyState}`));
        xhr.open('GET', 'https://example.test/api/x');
        events.length = 0;
        xhr.send();
        xhr.abort();
        expect(events).toEqual(['readystatechange:4', 'abort:4', 'loadend:4']);
        expect(xhr.readyState).toBe(0);
        h.syncState({ rules: [] });
        await wait(20);
        expect(h.xhrCalls).toHaveLength(0);
        expect(events).toHaveLength(3);
    });

    test('xhr.timeout shorter than the hold times out during it', async () => {
        const { h } = early();
        const xhr = h.newXHR();
        const events = [];
        for (const type of ['timeout', 'load', 'loadend']) xhr.addEventListener(type, () => events.push(type));
        xhr.open('GET', 'https://example.test/api/x');
        xhr.timeout = 50;
        xhr.send();
        await wait(120);
        expect(events).toEqual(['timeout', 'loadend']);
        h.syncState({ rules: [] });
        await wait(20);
        expect(h.xhrCalls).toHaveLength(0);
    });

    test('a second send() during the hold throws InvalidStateError, as natively', () => {
        const { h } = early();
        const xhr = h.newXHR();
        xhr.open('GET', 'https://example.test/api/x');
        xhr.send();
        expect(() => xhr.send()).toThrow(/OPENED/);
        xhr.abort();
    });

    test('open() during the hold drops the held request', async () => {
        const { h } = early();
        const xhr = h.newXHR();
        xhr.open('GET', 'https://example.test/api/first');
        xhr.send();
        xhr.open('GET', 'https://example.test/api/second');
        h.syncState({ rules: [] });
        await wait(20);
        expect(h.xhrCalls).toHaveLength(0);
    });

    test('an EventSource built before the state is CONNECTING, then mocked once it arrives', async () => {
        const { h, native, logs } = early();
        const es = new h.window.EventSource('/api/feed');
        const seen = record(es);
        await wait(40);
        expect(es.readyState).toBe(0);
        h.syncState({ rules: [mockRule('m', {}, { body: 'data: hi\n\n' })] });
        await wait(30);
        expect(native.built).toHaveLength(0);
        expect(seen.map((e) => [e.type, e.data])).toEqual([['open', undefined], ['message', 'hi']]);
        expect(logs[0]).toMatchObject({ note: 'EventSource' });
        expect(logs[0].elapsedMs).toBeGreaterThanOrEqual(35);
        es.close();
    });

    test('an EventSource built before the state, with no rule for it, connects for real', async () => {
        const { h, native } = early();
        const es = new h.window.EventSource('/stream');
        h.syncState({ rules: [mockRule('m')] });
        await wait(10);
        expect(native.built).toHaveLength(1);
        expect(native.built[0].url).toBe('https://example.test/stream');
        native.built[0].serverOpen();
        expect(es.readyState).toBe(1);
        es.close();
    });

    test('the extension going away releases what is held', async () => {
        const { h } = early();
        const pending = h.fetch('https://example.test/api/x');
        h.document.dispatchEvent(new CustomEvent('__splicetap_deactivate__:' + h.nonce));
        const t0 = Date.now();
        expect(await (await pending).json()).toEqual({ origin: true });
        expect(Date.now() - t0).toBeLessThan(100);
    });
});

describe('EARLY: the relay releases a frame it will not serve', () => {
    const { createRelay } = require('./helpers/relay-harness');
    const syncEvents = (spy) => spy.mock.calls.map(([event]) => event)
        .filter((event) => event.type.startsWith('__splicetap_sync_state__:'));

    test('a page the relay does not inject into gets an inactive state at once', () => {
        const spy = jest.spyOn(EventTarget.prototype, 'dispatchEvent');
        try {
            createRelay({ href: 'chrome://settings/' });
            const syncs = syncEvents(spy);
            expect(syncs).toHaveLength(1);
            expect(syncs[0].detail).toEqual({ active: false, hasRules: false, settings: {} });
        } finally {
            spy.mockRestore();
        }
    });

    test('a page it serves gets no such placeholder', async () => {
        const spy = jest.spyOn(EventTarget.prototype, 'dispatchEvent');
        try {
            const relay = createRelay({ onMessage: async () => ({ success: true, rules: [mockRule('m')], active: true, settings: {} }) });
            await relay.wait(10);
            const syncs = syncEvents(spy);
            expect(syncs).toHaveLength(1);
            expect(syncs[0].detail.active).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });
});

describe('PER-42: XHR follows a mocked 3xx', () => {
    const redirectRule = (id, url, status, location, extra = {}) =>
        mockRule(id, { url, ...extra.match }, { statusCode: status, headers: location === null ? {} : { Location: location }, body: { hop: id } });

    /** Drive one XHR to loadend, recording each readystatechange's state and status. */
    function drive(h, { method = 'GET', url = 'https://example.test/api/start', body = null, headers = {} } = {}) {
        const xhr = h.newXHR();
        const states = [];
        return new Promise((resolve, reject) => {
            const guard = setTimeout(() => reject(new Error('XHR never settled')), 3000);
            xhr.addEventListener('readystatechange', () => states.push([xhr.readyState, xhr.status]));
            xhr.addEventListener('loadend', (event) => {
                clearTimeout(guard);
                let parsed = xhr.responseText;
                try { parsed = JSON.parse(parsed); } catch (e) { /* text */ }
                resolve({ xhr, outcome: xhr.status ? 'load' : 'error', status: xhr.status, body: parsed, url: xhr.responseURL, states, loaded: event.loaded });
            });
            xhr.open(method, url);
            for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
            xhr.send(body);
        });
    }

    test.each([301, 302, 303, 307, 308])('%i to a mocked URL: the final response, its URL, never a visible 3xx', async (status) => {
        const h = createInterceptor();
        const logs = h.collect(h.channels.log);
        h.syncState({
            rules: [
                redirectRule('start', '*/api/start*', status, '/api/final'),
                mockRule('final', { url: '*/api/final*' }, { headers: { 'Content-Type': 'application/json', 'X-Final': 'yes' } })
            ]
        });
        const r = await drive(h);
        expect(r.outcome).toBe('load');
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ mocked: 'final' });
        expect(r.url).toBe('https://example.test/api/final');
        expect(r.xhr.getResponseHeader('x-final')).toBe('yes');
        expect(r.states.map(([, s]) => s)).not.toContain(status);
        expect(r.states.map(([state]) => state)).toEqual([1, 2, 3, 4]); // 1 is open()'s
        expect(h.passthroughCalls).toHaveLength(0);
        expect(h.xhrCalls).toHaveLength(0);
        expect(logs.map((l) => [l.ruleId, l.status, l.note])).toEqual([
            ['start', status, `Mocked ${status} redirect followed`],
            ['final', 200, undefined]
        ]);
    });

    test.each([
        [301, 'POST', 'GET', false],
        [302, 'POST', 'GET', false],
        [303, 'POST', 'GET', false],
        [303, 'PUT', 'GET', false],
        [307, 'POST', 'POST', true],
        [308, 'POST', 'POST', true],
        [301, 'PUT', 'PUT', true],
        [302, 'DELETE', 'DELETE', true]
    ])('%i of a %s: the next hop is a %s (body kept: %s), sent to the network', async (status, method, nextMethod, bodyKept) => {
        const h = createInterceptor();
        h.syncState({ rules: [redirectRule('start', '*/api/start*', status, 'https://example.test/api/next')] });
        const r = await drive(h, { method, body: '{"a":1}', headers: { 'Content-Type': 'application/json', 'X-Keep': '1' } });
        expect(r.outcome).toBe('load');
        expect(r.body).toEqual({ origin: true });
        expect(r.url).toBe('https://example.test/api/next');
        expect(h.passthroughCalls).toHaveLength(1);
        const [url, init] = h.passthroughCalls[0];
        expect(url).toBe('https://example.test/api/next');
        expect(init.method).toBe(nextMethod);
        expect(init.body).toBe(bodyKept ? '{"a":1}' : undefined);
        // Read as fetch reads them (RC-4 sends a Headers, which a plain record could not combine).
        const sent = new Headers(init.headers);
        expect(sent.get('content-type')).toBe(bodyKept ? 'application/json' : null);
        expect(sent.get('x-keep')).toBe('1');
    });

    test('a 303 of a HEAD stays a HEAD', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [redirectRule('start', '*/api/start*', 303, '/api/next')] });
        await drive(h, { method: 'HEAD' });
        expect(h.passthroughCalls[0][1].method).toBe('HEAD');
    });

    test('a redirect loop fires error', async () => {
        const h = createInterceptor();
        h.syncState({
            rules: [
                redirectRule('a', '*/api/a*', 302, '/api/b'),
                redirectRule('b', '*/api/b*', 302, '/api/a')
            ]
        });
        const r = await drive(h, { url: 'https://example.test/api/a' });
        expect(r.outcome).toBe('error');
        expect(r.status).toBe(0);
        expect(r.url).toBe('');
        expect(h.passthroughCalls).toHaveLength(0);
    });

    test('20 hops are followed; the 21st is an error', async () => {
        const chain = (length) => {
            const rules = [];
            for (let i = 0; i < length; i++) rules.push(redirectRule(`h${i}`, `*/api/h${i}x*`, 307, `/api/h${i + 1}x`));
            rules.push(mockRule('end', { url: `*/api/h${length}x*` }));
            return rules;
        };
        const ok = createInterceptor();
        ok.syncState({ rules: chain(20) });
        const r20 = await drive(ok, { url: 'https://example.test/api/h0x' });
        expect(r20.body).toEqual({ mocked: 'end' });
        expect(r20.url).toBe('https://example.test/api/h20x');

        const tooMany = createInterceptor();
        tooMany.syncState({ rules: chain(21) });
        const r21 = await drive(tooMany, { url: 'https://example.test/api/h0x' });
        expect(r21.outcome).toBe('error');
    });

    test('a hop a block rule answers is a network error', async () => {
        const h = createInterceptor();
        h.syncState({
            rules: [
                redirectRule('start', '*/api/start*', 302, '/api/blocked'),
                typedRule('b', 'block', { url: '*/api/blocked*' })
            ]
        });
        const r = await drive(h);
        expect(r.outcome).toBe('error');
        expect(h.passthroughCalls).toHaveLength(0);
    });

    test('a hop a redirect rule matches goes to its destination', async () => {
        const h = createInterceptor();
        h.syncState({
            rules: [
                redirectRule('start', '*/api/start*', 302, '/api/moved'),
                typedRule('r', 'redirect', { url: '*/api/moved*' }, { redirect: { destination: 'https://example.test/api/dest' } })
            ]
        });
        const r = await drive(h);
        expect(r.outcome).toBe('load');
        expect(h.passthroughCalls[0][0]).toBe('https://example.test/api/dest');
    });

    test('a 3xx without a Location is delivered as it is', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [redirectRule('start', '*/api/start*', 302, null)] });
        const r = await drive(h);
        expect(r.status).toBe(302);
        expect(r.body).toEqual({ hop: 'start' });
    });

    test('the mock delay of each hop applies', async () => {
        const h = createInterceptor();
        h.syncState({
            rules: [
                { ...redirectRule('start', '*/api/start*', 302, '/api/final'), response: { statusCode: 302, headers: { Location: '/api/final' }, body: '', delay: 60, mode: 'static' } },
                mockRule('final', { url: '*/api/final*' }, { delay: 60 })
            ]
        });
        const t0 = Date.now();
        const r = await drive(h);
        expect(r.body).toEqual({ mocked: 'final' });
        expect(Date.now() - t0).toBeGreaterThanOrEqual(110);
    });

    test('abort() mid-chain stops it', async () => {
        const h = createInterceptor();
        h.syncState({
            rules: [
                { ...redirectRule('start', '*/api/start*', 302, '/api/final'), response: { statusCode: 302, headers: { Location: '/api/final' }, body: '', delay: 40, mode: 'static' } },
                mockRule('final', { url: '*/api/final*' })
            ]
        });
        const xhr = h.newXHR();
        const events = [];
        for (const type of ['load', 'abort', 'loadend']) xhr.addEventListener(type, () => events.push(type));
        xhr.open('GET', 'https://example.test/api/start');
        xhr.send();
        await wait(20);
        xhr.abort();
        await wait(60);
        expect(events).toEqual(['abort', 'loadend']);
    });

    test('a synchronous XHR follows too: a mocked hop at once, a network hop through the native request', () => {
        const h = createInterceptor();
        h.syncState({
            rules: [
                redirectRule('start', '*/api/start*', 301, '/api/mid'),
                redirectRule('mid', '*/api/mid*', 307, '/api/final'),
                mockRule('final', { url: '*/api/final*' }),
                redirectRule('tonet', '*/api/tonet*', 303, '/api/net')
            ]
        });
        const xhr = h.newXHR();
        xhr.open('GET', 'https://example.test/api/start', false);
        xhr.send();
        expect(xhr.status).toBe(200);
        expect(JSON.parse(xhr.responseText)).toEqual({ mocked: 'final' });
        expect(xhr.responseURL).toBe('https://example.test/api/final');

        const net = h.newXHR();
        net.open('POST', 'https://example.test/api/tonet', false);
        net.setRequestHeader('Content-Type', 'text/plain');
        net.send('payload');
        expect(h.xhrCalls).toHaveLength(1);
        expect(h.xhrCalls[0]).toMatchObject({ method: 'GET', url: 'https://example.test/api/net', body: null });
    });
});
