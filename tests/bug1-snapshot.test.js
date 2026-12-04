/**
 * BUG-1 (fifth pass): a request leaves as it was when the page made it.
 *
 * Native fetch() copies its init (headers, body) before it returns, and XHR
 * send() serialises the body when called; setRequestHeader() after send()
 * throws. The interceptor holds some requests (before its first state, while
 * it reads a body for a GraphQL or payload condition, for a delay rule) and
 * used to send whatever the page's shared objects held by then — with no rule
 * involved, and even with SpliceTap off before the first state.
 */

const { createInterceptor } = require('./helpers/injected-harness');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const payloadRule = (id = 'p') => ({
    id, name: id, enabled: true, type: 'mock',
    match: { url: '*/api/elsewhere*', method: '*', payload: { path: 'a', op: 'equals', value: 1 } },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { mocked: id }, delay: 0, mode: 'static' }
});

function sentInit(h, index = 0) {
    const [, init] = h.passthroughCalls[index];
    return init;
}

describe('BUG-1: fetch() — what the page passed is what leaves', () => {
    test('held for the first state: a later change to the shared init is not sent', async () => {
        const h = createInterceptor();
        const opts = { method: 'POST', headers: { 'X-N': '1' }, body: 'one' };
        const pending = h.fetch('https://example.test/api/m1', opts);
        opts.headers['X-N'] = '2';
        opts.body = 'two';
        opts.method = 'PUT';
        h.syncState({ rules: [] });
        await pending;
        const init = sentInit(h);
        expect(init.method).toBe('POST');
        expect(new Headers(init.headers).get('x-n')).toBe('1');
        expect(init.body).toBe('one');
    });

    test('held for the first state: a FormData appended to after the call is sent as it was', async () => {
        const h = createInterceptor();
        const form = new FormData();
        form.append('a', '1');
        const pending = h.fetch('https://example.test/api/form', { method: 'POST', body: form });
        form.append('late', 'x');
        h.syncState({ rules: [] });
        await pending;
        const body = sentInit(h).body;
        expect([...body.keys()]).toEqual(['a']);
    });

    test('held for the first state: bytes changed after the call are not sent', async () => {
        const h = createInterceptor();
        const bytes = new Uint8Array([1, 2, 3]);
        const pending = h.fetch('https://example.test/api/bytes', { method: 'POST', body: bytes });
        bytes[0] = 9;
        h.syncState({ rules: [] });
        await pending;
        expect([...new Uint8Array(sentInit(h).body)]).toEqual([1, 2, 3]);
    });

    test('a payload rule anywhere makes the interceptor read the body first: the init is still the call\'s', async () => {
        const h = createInterceptor();
        h.syncState({ rules: [payloadRule()] });
        const opts = { method: 'POST', headers: { 'X-N': '1' }, body: 'one' };
        const first = h.fetch('https://example.test/api/m1', opts);
        opts.headers['X-N'] = '2';
        opts.body = 'two';
        const second = h.fetch('https://example.test/api/m2', opts);
        await Promise.all([first, second]);
        expect(h.passthroughCalls.map(([, init]) => [new Headers(init.headers).get('x-n'), init.body])).toEqual([['1', 'one'], ['2', 'two']]);
    });

    test('the init\'s members are read once, at the call', async () => {
        const h = createInterceptor();
        let reads = 0;
        const opts = { get method() { reads++; return 'POST'; }, body: 'b' };
        const pending = h.fetch('https://example.test/api/once', opts);
        h.syncState({ rules: [] });
        await pending;
        expect(reads).toBe(1);
        expect(sentInit(h).method).toBe('POST');
    });

    test('the signal is the page\'s own: aborting it after the call still aborts', async () => {
        const h = createInterceptor({ originalFetch: (url, init) => new Promise((resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }) });
        h.syncState({ rules: [payloadRule()] });
        const controller = new AbortController();
        const pending = h.fetch('https://example.test/api/abort', { method: 'POST', body: 'x', signal: controller.signal });
        await wait(10);
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });
});

describe('BUG-1: XMLHttpRequest — send() takes the body as it is, and closes the headers', () => {
    test('held for the first state: setRequestHeader() after send() throws, as natively', async () => {
        const h = createInterceptor();
        const xhr = h.newXHR();
        xhr.open('POST', 'https://example.test/api/x');
        xhr.setRequestHeader('X-A', '1');
        xhr.send('body');
        expect(() => xhr.setRequestHeader('X-Late', '1')).toThrow(/OPENED/);
        h.syncState({ rules: [] });
        await wait(30);
        expect(h.xhrCalls).toHaveLength(1);
        expect(h.xhrCalls[0].headers['x-late']).toBeUndefined();
    });

    test('held for the first state: a FormData appended to after send() is sent as it was', async () => {
        const h = createInterceptor();
        const form = new FormData();
        form.append('a', '1');
        const xhr = h.newXHR();
        xhr.open('POST', 'https://example.test/api/x');
        xhr.send(form);
        form.append('late', 'x');
        h.syncState({ rules: [] });
        await wait(30);
        expect([...h.xhrCalls[0].body.keys()]).toEqual(['a']);
    });

    test('open() starts over: headers may be set again', () => {
        const h = createInterceptor();
        h.syncState({ rules: [] });
        const xhr = h.newXHR();
        xhr.open('GET', 'https://example.test/api/x');
        xhr.send();
        xhr.open('GET', 'https://example.test/api/y');
        expect(() => xhr.setRequestHeader('X-Again', '1')).not.toThrow();
    });
});
