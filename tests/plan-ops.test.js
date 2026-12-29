/** Feature 11: operations on a real answer (src/patch.js applyAnswerOps, replaceText). */
const P = require('../src/patch');

const run = (value, ...ops) => P.applyAnswerOps(typeof value === 'string' ? value : JSON.stringify(value), ops);
const after = (value, ...ops) => JSON.parse(run(value, ...ops).text);

const ORDERS = { total: 3, orders: [{ id: 1, status: 'paid', price: 10.5 }, { id: 2, status: 'paid', price: 0 }, { id: 3, status: 'open', price: -4 }] };

describe('feature 11: each operation, five cases each', () => {
    test('set: one item, every item, a new member, a missing path, an empty list', () => {
        expect(after(ORDERS, { op: 'set', path: 'orders[2].status', value: 'cancelled' }).orders[2].status).toBe('cancelled');
        expect(after(ORDERS, { op: 'set', path: 'orders[*].price', value: { a: 1 } }).orders.map((o) => o.price)).toEqual([{ a: 1 }, { a: 1 }, { a: 1 }]);
        expect(after({ a: 1 }, { op: 'set', path: 'b', value: null })).toEqual({ a: 1, b: null });
        expect(run(ORDERS, { op: 'set', path: 'nope.deep', value: 1 }).missing).toEqual(['nope.deep']);
        expect(run({ l: [] }, { op: 'set', path: 'l[*].x', value: 1 })).toMatchObject({ changed: false, missing: ['l[*].x'] });
    });
    test('remove: member, item, every item, a missing one, from an empty list', () => {
        expect(after({ a: 1, b: 2 }, { op: 'remove', path: 'a' })).toEqual({ b: 2 });
        expect(after([1, 2, 3], { op: 'remove', path: '[1]' })).toEqual([1, 3]);
        expect(after([1, 2, 3], { op: 'remove', path: '[*]' })).toEqual([]);
        expect(run({ a: 1 }, { op: 'remove', path: 'b' }).missing).toEqual(['b']);
        expect(run([], { op: 'remove', path: '[0]' }).missing).toEqual(['[0]']);
    });
    test('rename: keeps the place and the value; not for items or a missing member', () => {
        expect(run('{"a":1,"b":2}', { op: 'rename', path: 'a', to: 'c' }).text).toBe('{"c":1,"b":2}');
        expect(after(ORDERS, { op: 'rename', path: 'orders[*].id', to: 'key' }).orders[1].key).toBe(2);
        expect(run([1], { op: 'rename', path: '[0]', to: 'x' }).missing).toEqual(['[0]']);
        expect(run({ a: 1 }, { op: 'rename', path: 'z', to: 'x' }).missing).toEqual(['z']);
        expect(run({ l: [] }, { op: 'rename', path: 'l[*].a', to: 'x' }).changed).toBe(false);
    });
    test('first: fewer, more than there are, none, not a list, an empty list', () => {
        expect(after([1, 2, 3], { op: 'first', path: '[*]', n: 1 })).toEqual([1, 2, 3]); // not lists
        expect(after(ORDERS, { op: 'first', path: 'orders', n: 2 }).orders.length).toBe(2);
        expect(after(ORDERS, { op: 'first', path: 'orders', n: 9 }).orders.length).toBe(3);
        expect(after(ORDERS, { op: 'first', path: 'orders', n: 0 }).orders).toEqual([]);
        expect(run(ORDERS, { op: 'first', path: 'total', n: 1 }).missing).toEqual(['total']);
        expect(after({ l: [] }, { op: 'first', path: 'l', n: 3 })).toEqual({ l: [] });
    });
    test('repeat: grows round and round, never shrinks, needs one item', () => {
        expect(after({ l: [1, 2] }, { op: 'repeat', path: 'l', n: 5 }).l).toEqual([1, 2, 1, 2, 1]);
        expect(after({ l: [1, 2, 3] }, { op: 'repeat', path: 'l', n: 2 }).l).toEqual([1, 2, 3]);
        expect(run({ l: [] }, { op: 'repeat', path: 'l', n: 5 }).missing).toEqual(['l']);
        expect(run({ l: 1 }, { op: 'repeat', path: 'l', n: 5 }).missing).toEqual(['l']);
        expect(after(ORDERS, { op: 'repeat', path: 'orders', n: 5000 }).orders.length).toBe(5000);
        // A later step changes each one once, and one alone alone.
        expect(after({ l: [{ p: 2 }] }, { op: 'repeat', path: 'l', n: 3 }, { op: 'negate', path: 'l[*].p' }, { op: 'set', path: 'l[1].p', value: 7 }).l).toEqual([{ p: -2 }, { p: 7 }, { p: -2 }]);
    });
    test('shuffle: same seed same order, all items kept, empty and missing lists', () => {
        const list = Array.from({ length: 30 }, (_, i) => i);
        const once = after({ l: list }, { op: 'shuffle', path: 'l', seed: 's' }).l;
        expect(after({ l: list }, { op: 'shuffle', path: 'l', seed: 's' }).l).toEqual(once);
        expect(after({ l: list }, { op: 'shuffle', path: 'l', seed: 't' }).l).not.toEqual(once);
        expect(once).not.toEqual(list);
        expect(once.slice().sort((a, b) => a - b)).toEqual(list);
        expect(after({ l: [] }, { op: 'shuffle', path: 'l' }).l).toEqual([]);
        expect(run({}, { op: 'shuffle', path: 'l' }).missing).toEqual(['l']);
    });
    test('emptyLists: the top two levels, counts left alone, what was emptied is named', () => {
        const got = run({ count: 2, orders: [1], summary: { items: [2], deep: { list: [3] } } }, { op: 'emptyLists' });
        expect(JSON.parse(got.text)).toEqual({ count: 2, orders: [], summary: { items: [], deep: { list: [3] } } });
        expect(got.emptied).toEqual(['orders', 'summary.items']);
        expect(run([1, 2], { op: 'emptyLists' }).text).toBe('[]');
        expect(run({ a: 1 }, { op: 'emptyLists' })).toMatchObject({ changed: false, missing: ['a list'] });
        expect(after({ a: [1], b: [2] }, { op: 'emptyLists', path: 'b' })).toEqual({ a: [1], b: [] });
        expect(run('5', { op: 'emptyLists' }).changed).toBe(false);
    });
    test('null, type and negate', () => {
        expect(after(ORDERS, { op: 'null', path: 'orders[0].status' }).orders[0].status).toBe(null);
        expect(after({ a: 'x', b: 1, c: true, d: null, e: [], f: {} }, ...'abcdef'.split('').map((path) => ({ op: 'type', path }))))
            .toEqual({ a: 0, b: '1', c: 'true', d: 0, e: {}, f: [] });
        expect(run('{"p":[10.50,0,-4,"7"]}', { op: 'negate', path: 'p[*]' }).text).toBe('{"p":[-10.50,0,4,"7"]}');
        expect(run({ a: 'x' }, { op: 'negate', path: 'a' }).missing).toEqual(['a']);
        expect(run({}, { op: 'null', path: 'a' }).missing).toEqual(['a']);
    });
});

describe('feature 11: safety', () => {
    test('long numbers elsewhere are untouched', () => {
        expect(run('{"id":12345678901234567890,"x":1e400,"z":-0,"s":"a\\u0041"}', { op: 'set', path: 'n', value: 1 }).text)
            .toBe('{"id":12345678901234567890,"x":1e400,"z":-0,"s":"a\\u0041","n":1}');
    });
    test('nothing hit: the very same text comes back', () => {
        const text = '{ "a" : [ 1, 2 ] }';
        expect(run(text, { op: 'remove', path: 'q' }).text).toBe(text);
    });
    test('"$first" is the first plain value in reading order, in every row', () => {
        expect(after({ list: [{ id: 1, n: 2 }, { id: 3 }] }, { op: 'remove', path: '$first' })).toEqual({ list: [{ n: 2 }, {}] });
        expect(run('[]', { op: 'null', path: '$first' }).missing).toEqual(['$first']);
    });
    test('quoted names, __proto__ and not JSON', () => {
        expect(after('{"a.b":{"c]":1}}', { op: 'set', path: '["a.b"]["c]"]', value: 2 })).toEqual({ 'a.b': { 'c]': 2 } });
        expect(run('{"__proto__":{"x":1}}', { op: 'set', path: '__proto__.x', value: 2 }).text).toBe('{"__proto__":{"x":2}}');
        expect(() => run('<html>', { op: 'set', path: 'a', value: 1 })).toThrow(SyntaxError);
    });
    test.each([['a.b[0]', ['a', 'b', 0]], ['[*].x', [true, 'x']], ['a["b.c"]', ['a', 'b.c']], ['', null], ['.a', null], ['a..b', null], ['a[x]', null], ['a[', null]])('path %j', (text, steps) => {
        const got = P.parsePath(text);
        expect(got === null ? null : Array.from(got)).toEqual(steps);
        if (steps) expect(P.parsePath(P.pathText(got))).toEqual(got);
    });
});

describe('feature 11: find and replace', () => {
    test('plain text, regex with groups, several pairs, nothing found', () => {
        expect(P.replaceText('a.b a.b', [{ find: 'a.b', with: '$1' }])).toMatchObject({ text: '$1 $1', count: 2 });
        expect(P.replaceText('id=12;id=9', [{ find: 'id=(\\d+)', with: 'n:$1', regex: true }])).toMatchObject({ text: 'n:12;n:9', count: 2 });
        expect(P.replaceText('ab', [{ find: 'a', with: 'b' }, { find: 'b', with: 'c' }]).text).toBe('cc');
        expect(P.replaceText('ab', [{ find: 'z', with: 'c' }])).toMatchObject({ text: 'ab', count: 0 });
        expect(P.replaceText('ab', [{ find: 'x*', with: '-', regex: true }]).text).toBe('-a-b-');
    });
});
