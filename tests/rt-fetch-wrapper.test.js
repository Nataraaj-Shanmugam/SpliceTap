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
