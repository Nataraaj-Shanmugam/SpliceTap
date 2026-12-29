/** Feature 23, the parts that are only thinking: clues, settling, hosts, rows, Chrome's rules. */
const path = require('path');
const C = require('../src/check-clues');
const { looksLikeSignIn } = require('../src/faults');
const { loadEsmModule } = require('./helpers/load-esm');
const { checkRules, responseFor } = loadEsmModule(path.resolve(__dirname, '..', 'service_worker', 'sweep.js'));

const probe = (lines, extra = {}) => ({ url: 'https://a.in/', text: lines.join(' '), blocks: lines.map((text, i) => ({ at: 'p:' + i, text })), headings: [], alerts: [], loading: [], odd: [], ...extra });
const BASE = probe(['Orders', 'Order 71 paid', 'Order 72 pending', 'Total 3,400']);
const judge = (c) => C.judge({ group: 'Refused', reached: true, base: BASE, errors: [], baseErrors: [], ...c });
const look = (c) => judge(c).clues;

describe('each clue, and what is not one', () => {
    test.each([
        ['almost no text', { probe: probe(['O']) }, /Almost all text is gone: 1 characters/],
        ['no text', { probe: probe([]) }, /no text at all/],
        ['an uncaught error', { probe: probe(['Orders', 'Something went wrong here']), errors: ['x is not a function'] }, /nobody caught: "x is not a function"/],
        ['undefined', { probe: probe(['Orders', 'Total undefined'], { odd: ['Total undefined'] }) }, /shows "Total undefined"/],
        ['the same page', { probe: BASE }, /looks the same/],
        ['still loading', { probe: probe(['Orders', 'Loading orders'], { loading: ['Loading orders'] }) }, /still says it is loading, 5 seconds/],
        ['keeps trying', { probe: probe(['Orders'], { loading: ['spin'] }), repeating: true }, /keeps trying for 30 seconds/],
        ['moved', { probe: probe(['Sign in']), elsewhere: 'https://a.in/login' }, /moved to another address/],
        ['slow with no sign', { group: 'Slow', early: probe(['Orders']), before: probe(['Orders']), probe: BASE }, /Nothing on the page changed/],
        ['the list is gone', { group: 'Empty', probe: probe(['Orders', 'Total 3,400']) }, /nothing says that it is empty/]
    ])('%s', (name, c, want) => {
        const got = judge(c);
        expect(got.word).toBe('Look here');
        expect(got.clues.join('\n')).toMatch(want);
        expect(got.clues.length).toBe(1);
    });
    test('a good screen in each state', () => {
        const good = [
            { probe: probe(['Orders', 'Orders could not be loaded. Try again']) },
            { group: 'Slow', early: probe(['Orders', 'Loading orders'], { loading: ['Loading orders'] }), before: probe(['Orders']), probe: BASE },
            { group: 'Slow', early: probe(['Orders'], { loading: ['skeleton'] }), before: probe(['Orders'], { loading: ['skeleton'] }), probe: BASE },
            { group: 'Empty', probe: probe(['Orders', 'You have no orders yet']) },
            { probe: probe(['Orders', 'Failed'], { odd: ['NaN'] }), base: { ...BASE, odd: ['NaN'] } }
        ];
        for (const c of good) expect(judge(c)).toEqual({ word: 'Nothing noticed', clues: [], notes: [] });
    });
    test('what could not run says why, and is never shown as clean', () => {
        expect(judge({ reached: false })).toMatchObject({ word: 'Could not run', clues: ['The page did not make this call this time'] });
        expect(judge({ nothingToEmpty: true }).clues[0]).toMatch(/no list/);
        expect(judge({ probe: null }).word).toBe('Could not run');
        expect(judge({ probe: probe(['Orders', 'Failed to load']), storageDiffers: true }).notes[0]).toMatch(/different state/);
    });
    test('areas that change by themselves are left out once ticked', () => {
        const a = probe(['Orders', '10:01:02']);
        const b = probe(['Orders', '10:01:09']);
        expect(C.changesItself(a, b)).toEqual({ same: false, areas: [{ at: 'p:1', was: '10:01:02', now: '10:01:09' }] });
        expect(C.changesItself(a, b, ['p:1']).same).toBe(true);
        expect(look({ base: a, probe: b, ignore: ['p:1'] })[0]).toMatch(/looks the same/);
        expect(look({ group: 'Empty', base: probe(['10:01', 'Orders', 'Lamp']), probe: probe(['10:02', 'Orders']), ignore: ['p:0'] })[0]).toMatch(/list is gone/);
    });
});

test('how long a page has to try again: 4 s, then twice the last gap and a second', () => {
    expect([C.waitForRepeat([0]), C.waitForRepeat([0, 1000]), C.waitForRepeat([0, 1000, 3000]), C.waitForRepeat([0, 1000, 3000, 7000])]).toEqual([4000, 3000, 5000, 9000]);
});

test('whose host it is', () => {
    expect(['api.shop.co.in', 'shop.in', 'a.b.shop.com', 'localhost:3000', '10.0.0.1', 'me.github.io', 'x.y.bank.in'].map(C.ownedPart)).toEqual(['shop.co.in', 'shop.in', 'shop.com', 'localhost', '10.0.0.1', 'me.github.io', 'y.bank.in']);
    expect(C.sameCompany('api.shop.co.in', 'www.shop.co.in')).toBe(true);
    expect(C.sameCompany('a.co.in', 'b.co.in')).toBe(false);
});

test('what is ticked at first', () => {
    const call = (method, url, extra) => ({ key: method + url, method, url, at: 0, status: 200, response: {}, ...extra });
    const poll = [0, 2000, 4000].map((at) => call('GET', 'https://api.shop.in/poll', { at }));
    const calls = [call('GET', 'https://api.shop.in/orders'), call('POST', 'https://api.shop.in/orders'), call('POST', 'https://api.shop.in/graphql', { requestBody: 'q' }), call('GET', 'https://cdn.other.com/x'), call('GET', 'https://api.shop.in/auth/refresh'), call('GET', 'https://api.shop.in/big', { response: null }), ...poll];
    const rows = C.rowsOf(calls, 'www.shop.in', { looksLikeSignIn, operations: (c) => (c.requestBody ? [{ name: 'GetCart', type: 'query' }] : []) });
    expect(rows.map((r) => [r.tick, r.why, r.name, r.made])).toEqual([[true, '', '', 1], [false, 'It writes', '', 1], [true, '', 'GetCart', 1], [false, 'Another company', '', 1], [false, 'Sign-in', '', 1], [false, 'Its answer could not be recorded', '', 1], [false, 'It repeats by itself', '', 3]]);
});

test('a later run: new, gone, and "same call?"', () => {
    const row = (method, url) => ({ key: method + url, method, url });
    const got = C.compareCalls([row('GET', 'https://a.in/api/orders'), row('GET', 'https://a.in/api/me')], [row('GET', 'https://a.in/api/v2/orders'), row('GET', 'https://a.in/api/me')]);
    expect(got.fresh.map((r) => r.url)).toEqual(['https://a.in/api/v2/orders']);
    expect(got.gone).toEqual([{ row: row('GET', 'https://a.in/api/orders'), like: 'GEThttps://a.in/api/v2/orders' }]);
});

test('Chrome\'s own rules: sockets from load 1, writes and strangers from load 2, above every other rule', () => {
    const one = checkRules({ load: 1, tabId: 7, host: 'www.shop.in' });
    expect(one.map((r) => r.dnr.condition)).toEqual([{ tabIds: [7], resourceTypes: ['websocket', 'webtransport'] }]);
    const two = checkRules({ load: 2, tabId: 7, host: 'www.shop.in:8080', imageHosts: ['img.other.com'] }).map((r) => r.dnr);
    expect(two.every((r) => r.priority >= 3000000 && r.action.type === 'block')).toBe(true);
    const writes = two.filter((r) => r.condition.excludedRequestMethods);
    expect(writes.map((r) => [r.condition.tabIds, r.condition.initiatorDomains])).toEqual([[[7], undefined], [[-1], ['www.shop.in']]]);
    for (const w of writes) expect(w.condition.resourceTypes).toEqual(expect.arrayContaining(['main_frame', 'sub_frame', 'ping', 'xmlhttprequest', 'other']));
    expect(two.find((r) => r.condition.resourceTypes.join() === 'image').condition.excludedRequestDomains).toEqual(['shop.in', 'img.other.com']);
});

test('nothing to empty', () => {
    expect(responseFor('empty', { body: '{"a":{"b":{"c":[1]}}}' })).toEqual({ nothing: true });
    expect(responseFor('empty', { body: '{"data":{"items":[1]}}' }).response.ops[0].op).toBe('emptyLists');
    expect(responseFor('500', { body: 'x' }).response.statusCode).toBe(500);
});
