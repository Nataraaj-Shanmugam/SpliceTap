/**
 * Sixth pass (real browsers on real sites), fix lane FX-1: the page-world
 * wrappers — fetch, XMLHttpRequest and EventSource — and how they read to
 * the page.
 *
 *   RA-1  a removed frame's fetch/XHR never settled (held for a state that
 *         never comes, by a timer that never fires);
 *   RA-5  window.EventSource printed its source;
 *   RA-6  another frame's Function.prototype.toString printed a wrapper's
 *         source.
 *
 * The browser halves are in tests/e2e/rt-fetch-wrapper.e2e.test.js.
 */
const vm = require('vm');
const { createInterceptor } = require('./helpers/injected-harness');

const { ReadableStream, MessageEvent } = globalThis;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * An interceptor whose realm can be "removed from its page": the shimmed
 * Document.prototype.defaultView reads null once `realm.detached` is set, as
 * a removed frame's document does in Chrome.
 */
function detachableInterceptor(options) {
    const realm = { detached: false };
    class Document {}
    Object.defineProperty(Document.prototype, 'defaultView', {
        configurable: true,
        get() { return realm.detached ? null : {}; }
    });
    globalThis.Document = Document;
    try {
        return { realm, h: createInterceptor(options) };
    } finally {
        delete globalThis.Document;
    }
}

/** A stand-in for the browser's EventSource. */
function nativeEventSource() {
    const built = [];
    class EventSource extends EventTarget {
        constructor(url) {
            super();
            this._url = new URL(url, 'https://example.test/page').href;
            built.push(this);
        }
        get url() { return this._url; }
        get readyState() { return 0; }
        get withCredentials() { return false; }
        close() {}
    }
    for (const [name, value] of [['CONNECTING', 0], ['OPEN', 1], ['CLOSED', 2]]) {
        Object.defineProperty(EventSource, name, { value, enumerable: true });
    }
    return { EventSource, built };
}

describe('RA-1: a call from a removed frame is not held', () => {
    test('fetch before the first state goes to the native fetch at once', () => {
        const { realm, h } = detachableInterceptor();
        realm.detached = true;
        const init = { method: 'POST', body: 'x' };
        const pending = h.fetch('https://example.test/api/detached', init);
        expect(h.passthroughCalls).toHaveLength(1);
        expect(h.passthroughCalls[0]).toEqual(['https://example.test/api/detached', init]);
        expect(h.passthroughCalls[0][1]).toBe(init);
        return pending;
    });

    test('an attached realm still holds for the first state', async () => {
        const { h } = detachableInterceptor();
        const pending = h.fetch('https://example.test/api/attached');
        expect(h.passthroughCalls).toHaveLength(0);
        h.syncState({ rules: [] });
        await pending;
        expect(h.passthroughCalls).toHaveLength(1);
    });

    test('XMLHttpRequest built there is the native object, untouched', () => {
        const { realm, h } = detachableInterceptor();
        realm.detached = true;
        const xhr = h.newXHR();
        expect(Object.getOwnPropertyNames(xhr)).not.toContain('send');
        expect(Object.getOwnPropertyNames(xhr)).not.toContain('open');
    });

    test('an XHR built before the frame was removed sends natively, unheld', async () => {
        const { realm, h } = detachableInterceptor();
        const xhr = h.newXHR();
        xhr.open('GET', 'https://example.test/api/xhr-detached');
        realm.detached = true;
        xhr.send();
        await wait(0);
        expect(h.xhrCalls).toHaveLength(1);
    });

    test('an EventSource built there is the native one', () => {
        const native = nativeEventSource();
        const { realm, h } = detachableInterceptor({ EventSource: native.EventSource });
        realm.detached = true;
        const es = new h.window.EventSource('/sse');
        expect(native.built).toHaveLength(1);
        expect(es).toBe(native.built[0]);
    });
});

describe('RA-5: every installed wrapper reads native', () => {
    const toString = (fn) => Function.prototype.toString.call(fn);

    // The accessors an XHR gets (timeout, responseXML) need Chrome's own
    // XMLHttpRequest: see the e2e half.
    test('window.EventSource', () => {
        const h = createInterceptor({ EventSource: nativeEventSource().EventSource });
        expect(toString(h.window.EventSource)).toBe('function EventSource() { [native code] }');
    });
});

describe('RA-6: another realm\'s copy of a wrapper reads native too', () => {
    // Every frame has its own copy of the interceptor; a function of one
    // frame handed to another frame's toString must still read native.
    const nativeToString = vm.runInNewContext('Function.prototype.toString');

    test('a wrapper made in another realm from this file\'s source', () => {
        const h = createInterceptor();
        const source = nativeToString.call(h.window.fetch);
        expect(source).not.toMatch(/native code/);
        const foreignFetch = vm.runInNewContext('({' + source + '}).fetch');
        expect(Object.getPrototypeOf(foreignFetch)).not.toBe(Function.prototype);
        expect(Function.prototype.toString.call(foreignFetch)).toBe('function fetch() { [native code] }');
    });

    test('another realm\'s own functions keep their source', () => {
        createInterceptor();
        const theirs = vm.runInNewContext('(function pageHelper(a, b) { return a + b; /* page code */ })');
        expect(Function.prototype.toString.call(theirs)).toBe('function pageHelper(a, b) { return a + b; /* page code */ }');
    });

    test('this realm\'s own functions keep their source', () => {
        createInterceptor();
        function mine() { return 'page'; }
        expect(Function.prototype.toString.call(mine)).toMatch(/return 'page'/);
    });
});

// --- RC-1 / RC-2 / RA-2: the fetch call as the browser reads it -------------

const mockRule = (id, match, extra = {}) => ({
    id, name: id, enabled: true, type: 'mock', match: { method: '*', ...match },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { mocked: id }, delay: 0, mode: 'static' },
    ...extra
});
// A rule that matches nothing here, and one with a body condition on every URL.
const elsewhere = mockRule('elsewhere', { url: '*://elsewhere.invalid/*' });
const graphqlEverywhere = mockRule('gql', { url: '*', graphql: { operationName: 'NeverSent' } });
const payloadOn = (url) => mockRule('payload', { url, payload: { path: 'a', operator: 'equals', value: '1' } });

// The browser's fetch, as far as its arguments go: it reads the init as the
// Request constructor does, and rejects what that refuses.
const nativeLikeFetch = async (input, init) => {
    new Request(input, init);
    return new Response('{"origin":true}', { headers: { 'Content-Type': 'application/json' } });
};

function withRules(rules, options = { originalFetch: nativeLikeFetch }) {
    const h = createInterceptor(options);
    h.syncState({ rules });
    return h;
}

/** The keys a RequestInit is asked for, in order. */
function spyInit(extra = {}) {
    const read = [];
    const init = new Proxy(extra, {
        get(target, key) {
            if (typeof key === 'string') read.push(key);
            return Reflect.get(target, key);
        }
    });
    return { init, read };
}

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('RC-1: fetch() never throws, and bad arguments get the browser\'s own answer', () => {
    for (const [label, rules] of [['a rule elsewhere', [elsewhere]], ['a GraphQL condition on every URL', [graphqlEverywhere]]]) {
        describe(label, () => {
            test('an init getter that throws: a rejected promise with that error, not a synchronous throw', async () => {
                const h = withRules(rules);
                const boom = new RangeError('getter boom');
                let pending;
                expect(() => {
                    pending = h.fetch('https://example.test/api/x', { get method() { throw boom; } });
                }).not.toThrow();
                await expect(pending).rejects.toBe(boom);
            });

            test('an init that is not an object goes to the native fetch as it is', async () => {
                const h = withRules(rules);
                await h.fetch('https://example.test/api/x', 42).catch(() => {});
                expect(h.passthroughCalls).toEqual([['https://example.test/api/x', 42]]);
            });

            test('a Request already used goes to the native fetch as it is', async () => {
                const h = withRules(rules);
                const used = new Request('https://example.test/api/used', { method: 'POST', body: 'x' });
                await used.text();
                await h.fetch(used).catch(() => {});
                expect(h.passthroughCalls).toHaveLength(1);
                expect(h.passthroughCalls[0][0]).toBe(used);
            });
        });
    }

    test('arguments the Request constructor refuses: the native fetch gets what was read, and a getter that threw throws again', async () => {
        const h = withRules([elsewhere]);
        let methodReads = 0;
        const boom = new Error('mode boom');
        const pending = h.fetch('https://example.test/api/x', {
            get method() { methodReads++; return 'POST'; },
            get mode() { throw boom; }
        });
        await expect(pending).rejects.toBe(boom);
        expect(methodReads).toBe(1);
        expect(h.passthroughCalls).toHaveLength(1);
        const replay = h.passthroughCalls[0][1];
        expect(() => replay.mode).toThrow(boom);
    });

    test('an invalid member value: the native fetch judges it, with the page\'s value', async () => {
        const h = withRules([elsewhere]);
        await h.fetch('https://example.test/api/x', { mode: 'bogus' }).catch(() => {});
        expect(h.passthroughCalls).toHaveLength(1);
        expect(h.passthroughCalls[0][1].mode).toBe('bogus');
    });
});

describe('RC-2: every member the browser reads is passed on', () => {
    test('the init is asked for exactly what the Request constructor asks for, each once', async () => {
        const native = spyInit();
        new Request('https://example.test/api/x', native.init);
        const h = withRules([elsewhere]);
        const ours = spyInit();
        await h.fetch('https://example.test/api/x', ours.init);
        expect(ours.read).toEqual(native.read);
    });

    test('a member no fixed list knows (this runtime reads `dispatcher`) is passed on', async () => {
        const h = withRules([elsewhere]);
        const dispatcher = { marker: true };
        await h.fetch('https://example.test/api/x', { dispatcher, method: 'POST', body: 'b' });
        const sent = h.passthroughCalls[0][1];
        expect(sent.dispatcher).toBe(dispatcher);
        expect(sent.method).toBe('POST');
        expect(sent.body).toBe('b');
    });

    test('a URL object changed after the call does not change the request', async () => {
        const h = createInterceptor();
        const url = new URL('https://example.test/api/first');
        const pending = h.fetch(url);
        url.pathname = '/api/second';
        h.syncState({ rules: [elsewhere] });
        await pending;
        expect(String(h.passthroughCalls[0][0])).toBe('https://example.test/api/first');
    });
});

describe('RA-2: a request body is read only when a rule needs it, and a stream never', () => {
    // A streaming upload the page has not closed: reading it waits forever.
    const openStream = () => new ReadableStream({ start() { /* never closes */ } });
    const streamingRequest = (url) => new Request(url, { method: 'POST', body: openStream(), duplex: 'half' });

    test('a body condition on another endpoint: a streaming Request leaves at once', async () => {
        const h = withRules([payloadOn('*/api/other*')]);
        h.fetch(streamingRequest('https://example.test/api/upload'));
        await nextTurn();
        expect(h.passthroughCalls).toHaveLength(1);
    });

    test('a body condition on this endpoint: a streaming Request is not waited on (it does not match)', async () => {
        const h = withRules([payloadOn('*/api/upload*')]);
        h.fetch(streamingRequest('https://example.test/api/upload'));
        await nextTurn();
        expect(h.passthroughCalls).toHaveLength(1);
    });

    test('a streaming init body is not waited on either', async () => {
        const h = withRules([payloadOn('*/api/upload*')]);
        h.fetch('https://example.test/api/upload', { method: 'POST', body: openStream(), duplex: 'half' });
        await nextTurn();
        expect(h.passthroughCalls).toHaveLength(1);
    });

    test('held for the first state, then a body rule: the stream is still not waited on', async () => {
        const h = createInterceptor();
        h.fetch(streamingRequest('https://example.test/api/upload'));
        h.syncState({ rules: [payloadOn('*/api/upload*')] });
        await nextTurn();
        await nextTurn();
        expect(h.passthroughCalls).toHaveLength(1);
    });

    test('a Request\'s body is taken by the call, as natively: bodyUsed is true once fetch() returns', async () => {
        for (const rules of [[elsewhere], [payloadOn('*/api/elsewhere*')], [graphqlEverywhere]]) {
            const h = withRules(rules, {});
            const request = new Request('https://example.test/api/submit', { method: 'POST', body: '{"a":2}' });
            const pending = h.fetch(request);
            expect(request.bodyUsed).toBe(true);
            await pending;
            const [sent] = h.passthroughCalls[0];
            expect(await sent.text()).toBe('{"a":2}');
        }
    });

    test('an init body leaves the Request\'s own untouched, as natively', async () => {
        const h = withRules([elsewhere]);
        const request = new Request('https://example.test/api/submit', { method: 'POST', body: 'own' });
        await h.fetch(request, { body: 'init' });
        expect(request.bodyUsed).toBe(false);
        expect(h.passthroughCalls[0][1].body).toBe('init');
    });

    test('a body condition that applies still reads a readable body and matches', async () => {
        const h = withRules([payloadOn('*/api/submit*')]);
        const response = await h.fetch(new Request('https://example.test/api/submit', { method: 'POST', body: '{"a":1}' }));
        expect(await response.json()).toEqual({ mocked: 'payload' });
        const viaInit = await h.fetch('https://example.test/api/submit', { method: 'POST', body: '{"a":1}' });
        expect(await viaInit.json()).toEqual({ mocked: 'payload' });
        expect(h.passthroughCalls).toHaveLength(0);
    });

    test('no body read is asked for a request no body rule\'s URL and method match', async () => {
        const h = withRules([payloadOn('*/api/other*')]);
        await h.fetch('https://example.test/api/submit', { method: 'POST', body: '{"a":1}' });
        expect(h.queries.filter((q) => q.kind === 'needsBody')).toEqual([
            expect.objectContaining({ url: 'https://example.test/api/submit', method: 'POST' })
        ]);
        expect(h.oracle.answer({ kind: 'needsBody', url: 'https://example.test/api/submit', method: 'POST' })).toBe(false);
        expect(h.oracle.answer({ kind: 'needsBody', url: 'https://example.test/api/other', method: 'POST' })).toBe(true);
    });
});

// --- RA-3: objects made before the first state behave natively ----------------

describe('RA-3: an XHR sent before the first state', () => {
    test('fires loadstart from inside send(), once, then completes natively', async () => {
        const h = createInterceptor();
        const xhr = h.newXHR();
        const seen = [];
        xhr.addEventListener('loadstart', () => seen.push('loadstart'));
        xhr.open('GET', 'https://example.test/api/early');
        const done = new Promise((resolve) => xhr.addEventListener('loadend', resolve));
        xhr.send();
        expect(seen).toEqual(['loadstart']);
        h.syncState({ rules: [] });
        await done;
        expect(xhr.status).toBe(200);
        expect(seen).toEqual(['loadstart']);
    });

    test('a rule that mocks it after the hold does not announce the start again', async () => {
        const h = createInterceptor();
        const xhr = h.newXHR();
        const seen = [];
        xhr.addEventListener('loadstart', () => seen.push('loadstart'));
        xhr.open('GET', 'https://example.test/api/early');
        const done = new Promise((resolve) => xhr.addEventListener('loadend', resolve));
        xhr.send();
        h.syncState({ rules: [mockRule('m', { url: '*/api/early*' })] });
        await done;
        expect(JSON.parse(xhr.responseText)).toEqual({ mocked: 'm' });
        expect(seen).toEqual(['loadstart']);
    });
});

describe('RA-3: an EventSource made before the first state', () => {
    test('the stand-in has no own members: EventSource.prototype answers for it', async () => {
        const native = nativeEventSource();
        const h = createInterceptor({ EventSource: native.EventSource });
        const ES = h.window.EventSource;
        const es = new ES('/sse/feed');
        for (const name of ['url', 'withCredentials', 'readyState', 'close', 'addEventListener']) {
            expect(Object.getOwnPropertyNames(es)).not.toContain(name);
        }
        const proto = ES.prototype;
        expect(Object.getOwnPropertyDescriptor(proto, 'url').get.call(es)).toBe('https://example.test/sse/feed');
        expect(Object.getOwnPropertyDescriptor(proto, 'readyState').get.call(es)).toBe(0);
        const updates = [];
        es.addEventListener('update', (event) => updates.push(event.data));
        h.syncState({ rules: [] });
        await wait(0);
        expect(native.built).toHaveLength(1);
        native.built[0].dispatchEvent(new MessageEvent('update', { data: 'u1' }));
        expect(updates).toEqual(['u1']);
        proto.close.call(es);
        expect(Object.getOwnPropertyDescriptor(proto, 'readyState').get.call(es)).toBe(2);
        expect(Function.prototype.toString.call(proto.close)).toBe('function close() { [native code] }');
    });

    test('a native EventSource still gets the native members', () => {
        const native = nativeEventSource();
        const h = createInterceptor({ EventSource: native.EventSource });
        new h.window.EventSource('/sse/early'); // installs the prototype's members
        h.syncState({ rules: [] });
        const es = new h.window.EventSource('/sse/later');
        expect(es).toBe(native.built[native.built.length - 1]);
        expect(es.url).toBe('https://example.test/sse/later');
        expect(es.readyState).toBe(0);
    });
});
