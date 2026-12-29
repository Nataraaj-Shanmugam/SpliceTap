/** Feature 26: has the API changed? (src/shape.js) */
const S = require('../src/shape');
const matcher = require('../src/matcher');

const base = () => ({ id: 1, name: 'A', price: 10.5, tags: ['x'], active: true, address: { city: 'Pune', pin: '411001' }, orders: [{ id: 1, status: 'paid', total: 5 }, { id: 2, status: 'new', total: 6 }], note: null });
const answer = (body, extra) => ({ status: 200, type: 'application/json; charset=utf-8', text: JSON.stringify(body), ...extra });
const compare = (change, options) => {
    const real = base();
    const changed = change(real) || real;
    return S.compareAnswers(answer(base()), answer(changed), options);
};
const paths = (result) => result.differences.map((d) => `${d.kind} ${d.path}`);

describe('10 shape changes, each found and nothing else', () => {
    test.each([
        ['a field renamed', (r) => { r.fullName = r.name; delete r.name; }, ['gone name', 'added fullName']],
        ['a number became text', (r) => { r.price = '10.5'; }, ['type price']],
        ['a field gone from a list\'s items', (r) => { r.orders.forEach((o) => { delete o.total; }); }, ['gone orders[*].total']],
        ['a field new in a list\'s items', (r) => { r.orders.forEach((o) => { o.currency = 'INR'; }); }, ['added orders[*].currency']],
        ['now null', (r) => { r.address = null; }, ['null address']],
        ['null in one item', (r) => { r.orders[1].status = null; }, ['null orders[*].status']],
        ['missing in one item', (r) => { delete r.orders[1].status; }, ['maybe orders[*].status']],
        ['an object became a list', (r) => { r.address = [r.address]; }, ['type address']],
        ['true became 1', (r) => { r.active = 1; }, ['type active']],
        ['deep inside', (r) => { r.address.pin = 411001; }, ['type address.pin']]
    ])('%s', (name, change, want) => {
        expect(paths(compare(change)).sort()).toEqual(want.sort());
    });
    test('other status, other content type', () => {
        expect(paths(S.compareAnswers(answer(base()), answer(base(), { status: 201 })))).toEqual(['status (status)']);
        expect(paths(S.compareAnswers(answer(base()), { status: 200, type: 'text/html', text: '<html>' }))).toEqual(['content (content type)', 'type (the whole answer)']);
    });
});

test('values alone are not a change, unless asked', () => {
    const change = (r) => { r.name = 'B'; r.price = 99; r.orders.push({ id: 3, status: 'x', total: 1 }); };
    expect(compare(change).differences).toEqual([]);
    expect(paths(compare(change, { values: true }))).toEqual(['value name', 'value price', 'value orders']);
    expect(compare((r) => { r.orders = []; }).differences).toEqual([]);
    expect(compare((r) => { r.price = 'x'; r.name = 5; }, { ignore: ['price'] }).differences.map((d) => d.path)).toEqual(['name']);
});

test('what cannot be compared says so', () => {
    expect(S.compareAnswers(answer({}), { status: 401, text: '' })).toMatchObject({ could: false, note: expect.stringMatching(/refused \(401\)/) });
    expect(S.compareAnswers(answer({}), { status: 0 })).toMatchObject({ could: false, note: 'The server did not answer' });
    expect(S.compareAnswers(answer([1]), answer([])).note).toMatch(/proves nothing/);
});

describe('two recordings', () => {
    const call = (method, path, body, extra) => ({ method, url: 'https://qa.shop.in' + path, status: 200, headers: { 'content-type': 'application/json' }, text: JSON.stringify(body), ms: 100, ...extra });
    const visit = () => [call('GET', '/orders/71', { id: 71, total: 5 }), call('GET', '/orders/72', { id: 72, total: 6 }), call('GET', '/me', { name: 'A' }), call('POST', '/graphql', { data: { cart: { n: 1 } } }, { requestBody: '{"query":"query GetCart { cart { n } }"}' })];
    const compareCalls = (after) => S.compareRecordings({ calls: visit() }, { calls: after }, { matcher });
    test('the same app twice: no differences, whatever the ids, hosts and values', () => {
        const again = visit().map((c) => ({ ...c, url: c.url.replace('qa.', 'staging.').replace('/71', '/9071'), text: c.text.replace(/\d+/g, (n) => String(Number(n) + 1)), ms: 130 }));
        expect(compareCalls(again)).toEqual({ rows: [], same: 3 });
    });
    test('values too, when asked: each place once', () => {
        const after = visit().map((c) => ({ ...c, text: c.text.replace(/"total":\d+/, '"total":50').replace('"A"', '"B"') }));
        const { rows } = S.compareRecordings({ calls: visit() }, { calls: after }, { matcher, values: true });
        expect(rows.map((r) => [r.kind, r.name, paths(r)])).toEqual([['changed', 'GET /orders/{id}', ['value total']], ['changed', 'GET /me', ['value name']]]);
    });
    test('new, gone, more often, changed, slower', () => {
        const after = [call('GET', '/orders/71', { id: 71, sum: 5 }), call('GET', '/orders/72', { id: 72, sum: 6 }), call('GET', '/orders/73', { id: 73, sum: 6 }), call('POST', '/graphql', { data: { cart: { n: 1 } } }, { requestBody: '{"query":"query GetCart { cart { n } }"}', ms: 900 }), call('GET', '/offers', [])];
        const { rows } = compareCalls(after);
        expect(rows.map((r) => [r.kind, r.name])).toEqual([['changed', 'GET /orders/{id}'], ['gone', 'GET /me'], ['slower', 'POST /graphql (GetCart)'], ['new', 'GET /offers']]);
        expect(rows[0]).toMatchObject({ before: 2, after: 3 });
        expect(paths(rows[0]).sort()).toEqual(['added sum', 'gone total']);
        expect(rows[2].slower).toEqual({ from: 100, to: 900 });
    });
    test('ids in paths', () => {
        expect(S.generalPath('https://a.in/users/3f2504e0-4f89-11d3-9a0c-0305e82c3301/orders/9?b=2&a=1')).toBe('/users/{id}/orders/{id}?a&b');
        expect(S.generalPath('https://a.in/v2/checkout/payment-methods')).toBe('/v2/checkout/payment-methods');
    });
});

describe('one difference taken into the mock (feature 26)', () => {
    const mine = { id: 1, name: 'A', price: 1, address: { city: 'Pune' }, orders: [{ id: 1, total: 5 }, { id: 2, total: 6 }], 'odd key': 1 };
    const after = (change) => {
        const real = JSON.parse(JSON.stringify(mine));
        change(real);
        real.id = 77; // a value of the real answer must not come along
        const [a, b] = [JSON.stringify(mine), JSON.stringify(real)];
        const found = S.compareAnswers(answer(mine), answer(real)).differences;
        const texts = found.reduce((text, d) => S.take(text, b, d), a);
        expect(texts).not.toBeNull();
        expect(S.compareAnswers({ status: 200, type: 'application/json', text: texts }, answer(real)).differences).toEqual([]);
        return JSON.parse(texts);
    };
    test.each([
        ['renamed', (r) => { r.fullName = r.name; delete r.name; }, (m) => { expect(m.fullName).toBe('A'); expect(m.id).toBe(1); expect('name' in m).toBe(false); }],
        ['new in a list, by its place', (r) => { r.orders[0].cur = 'INR'; r.orders[1].cur = 'USD'; }, (m) => expect(m.orders).toEqual([{ id: 1, total: 5, cur: 'INR' }, { id: 2, total: 6, cur: 'USD' }])],
        ['another type in a list', (r) => { r.orders.forEach((o) => { o.total = String(o.total); }); }, (m) => expect(m.orders.map((o) => o.total)).toEqual(['5', '6'])],
        ['null in one item', (r) => { r.orders[1].total = null; }, (m) => expect(m.orders.map((o) => o.total)).toEqual([5, null])],
        ['missing in one item', (r) => { delete r.orders[0].total; }, (m) => expect(m.orders).toEqual([{ id: 1, total: 5 }, { id: 2 }])],
        ['null', (r) => { r.address = null; }, (m) => expect(m.address).toBeNull()],
        ['a name with a space', (r) => { r['odd key'] = 'x'; }, (m) => expect(m['odd key']).toBe('x')],
        ['deep', (r) => { r.address.pin = '411001'; }, (m) => expect(m.address).toEqual({ city: 'Pune', pin: '411001' })]
    ])('%s', (name, change, check) => check(after(change)));
    test('a list of plain values, and the whole answer', () => {
        const d = S.compareAnswers(answer([1, 2]), answer(['a', 'b'])).differences;
        expect(JSON.parse(S.take('[1,2]', '["a","b"]', d[0]))).toEqual(['a', 'b']);
        const whole = S.compareAnswers(answer([1]), answer({ items: [1] })).differences;
        expect(JSON.parse(S.take('[1]', '{"items":[1]}', whole[0]))).toEqual({ items: [1] });
    });
    test('what cannot be done safely is left to a person', () => {
        const d = { path: 'b', kind: 'added', from: '', to: 'number' };
        expect(S.take('{"a": {{uuid}}}', '{"b":1}', d)).toBeNull();
        expect(S.take('{"a":12345678901234567890}', '{"b":1}', d)).toBeNull();
        expect(S.take('{"a":1}', '{"c":1}', d)).toBeNull();
        expect(S.take('{"a":1}', '{"b":1}', { path: 'x["', kind: 'gone' })).toBeNull();
        expect(JSON.parse(S.take('{"a":1}', '{"__proto__":{"x":1},"b":1}', { path: '__proto__', kind: 'added', to: 'object' })).x).toBeUndefined();
    });
});

describe('which calls are asked of the real server, and what a rule becomes', () => {
    let A;
    let D;
    beforeAll(() => {
        const had = { Kit: globalThis.Kit, SpliceTapShape: globalThis.SpliceTapShape, SpliceTapMatcher: globalThis.SpliceTapMatcher };
        Object.assign(globalThis, { Kit: { h: () => null }, SpliceTapShape: S, SpliceTapMatcher: matcher });
        require('../ui/differences');
        require('../panel/against');
        A = globalThis.SpliceTapAgainst;
        D = globalThis.SpliceTapDifferences;
        Object.assign(globalThis, had);
    });
    test('reads only', () => {
        const matcherThere = globalThis.SpliceTapMatcher;
        globalThis.SpliceTapMatcher = matcher;
        const call = (method, body, url) => A.reads({ method, body, url: url || 'https://a.in/graphql' });
        expect([call('GET'), call('HEAD'), call('POST', '{"query":"query A { a }"}'), call('POST', '{"query":"{ a }"}')]).toEqual([true, true, true, true]);
        expect([call('POST', '{"id":1}'), call('POST'), call('PUT', '{"query":"{ a }"}'), call('DELETE'), call('POST', '{"query":"mutation B { b }"}'),
            call('POST', '[{"query":"{ a }"},{"query":"mutation B { b }"}]'), call('POST', '{"extensions":{"persistedQuery":{"sha256Hash":"x"}}}'), call('GET', null, 'https://a.in/graphql?query=mutation%20B%20%7Bb%7D')]).toEqual(Array(8).fill(false));
        globalThis.SpliceTapMatcher = matcherThere;
    });
    test('status, content type and a field, in the answer the page got', () => {
        const rule = { id: 'r', type: 'mock', response: { mode: 'static', statusCode: 200, headers: { 'content-type': 'text/plain' }, body: { a: 1 }, bodyText: '{"a":1}', variants: [{ id: 'v', name: 'Empty', statusCode: 200, body: '{"a":[]}' }] } };
        const real = { status: 201, type: 'application/json', text: '{"a":1,"b":2}' };
        expect(A.taken(rule, undefined, real, { kind: 'status', path: '(status)' }).response.statusCode).toBe(201);
        expect(A.taken(rule, undefined, real, { kind: 'content', path: '(content type)' }).response.headers).toEqual({ 'Content-Type': 'application/json' });
        const b = { kind: 'added', path: 'b', from: '', to: 'number' };
        const next = A.taken(rule, undefined, real, b).response;
        expect([next.body, JSON.parse(next.bodyText)]).toEqual([{ a: 1, b: 2 }, { a: 1, b: 2 }]);
        expect(JSON.parse(A.taken(rule, 'Empty', real, b).response.variants[0].body)).toEqual({ a: [], b: 2 });
        expect(rule.response.body).toEqual({ a: 1 });
        expect(A.taken({ response: { mode: 'static', file: { id: 'f' } } }, undefined, real, b)).toBeNull();
        expect(A.taken({ response: { mode: 'dynamic', code: 'x' } }, undefined, real, b)).toBeNull();
    });
    test('what is always ignored is left out of two recordings', () => {
        const rows = [{ name: 'GET /a', kind: 'changed', before: 1, after: 1, differences: [{ path: 'x' }] }, { name: 'GET /b', kind: 'changed', before: 1, after: 2, differences: [{ path: 'x' }, { path: 'y' }] }, { name: 'GET /c', kind: 'gone', differences: [] }];
        expect(D.leaveOut(rows, { 'GET /a': ['x'], 'GET /b': ['x'] }).map((r) => [r.name, r.differences.length])).toEqual([['GET /b', 1], ['GET /c', 0]]);
        expect(D.leaveOut([{ name: 'a', kind: 'changed', before: 1, after: 2, differences: [{ path: 'x' }] }], { a: ['x'] })[0].kind).toBe('count');
        expect(D.say({ path: 'b', kind: 'added', from: '', to: 'number' })).toBe('b: New field (nothing, now number)');
    });
});
