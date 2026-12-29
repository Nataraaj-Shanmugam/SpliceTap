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
