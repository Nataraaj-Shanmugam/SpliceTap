/** @jest-environment jsdom */
/** Features 23 and 27: the reports as files, and the check screen's states. */
const R = require('../src/report');
const Mask = require('../src/mask');
const { openExtensionPage } = require('./helpers/extension-page');

if (!globalThis.TextEncoder) Object.assign(globalThis, { TextEncoder: require('util').TextEncoder }); // jsdom has none

const call = (id, more) => ({ id, method: 'GET', url: `https://api.shop.in/${id}`, status: 200, ms: 12, at: 1, done: true, kind: 'fetch', headers: { Accept: '*/*' }, headers2: { 'content-type': 'application/json' }, text: `{"id":"${id}"}`, changed: false, ...more });
const report = (more) => ({
    title: 'Total is wrong', steps: '1. Open cart', expected: '499', actual: 'NaN', picture: 'data:image/jpeg;base64,AAAA', at: 1767225600000, page: { url: 'https://www.shop.in/cart', title: 'Cart' }, about: [['Browser', 'Chrome']],
    calls: [call('a'), call('b', { status: 500, changed: true, by: 'Down' })], suspect: 'b', errors: [{ message: 'x is undefined', source: 'a.js:1:2', stack: 'at f' }], watches: [{ name: 'Pay once', state: 'bad', lines: [{ text: 'sent twice', detail: '80 ms apart' }] }],
    missing: ['Errors'], app: '0.2.0', file: { name: 's.splice.json', scenario: 'Cart', text: '{"a":"é"}' }, ...more
});

describe('the bug report as a file', () => {
    const doc = (html) => new window.DOMParser().parseFromString(html, 'text/html');
    test('says first that answers were not real, puts the suspect on top, and carries the answers', () => {
        const html = R.bug(report());
        const d = doc(html);
        expect(d.body.textContent.trim().startsWith('1 answer on this page was not real.')).toBe(true);
        expect(d.querySelectorAll('summary code')[0].textContent).toBe('GET https://api.shop.in/b');
        const link = d.querySelector('a.get');
        expect(link.textContent).toBe('Open this page with the same answers');
        expect(Buffer.from(link.getAttribute('href').split(',')[1], 'base64').toString('utf8')).toBe('{"a":"é"}');
        expect(d.body.textContent).toMatch(/then follow the steps/);
        expect(html).toMatch(/Content-Security-Policy/);
        expect(html).not.toMatch(/<script/i);
    });
    test('hostile names and answers stay text', () => {
        const bad = '"><img src=x onerror=alert(1)><script>alert(1)</script>';
        const d = doc(R.bug(report({ title: bad, steps: bad, calls: [call('a', { url: 'https://x/' + bad, text: bad, by: bad, changed: true })], errors: [{ message: bad, source: bad, stack: bad }], about: [[bad, bad]], file: { name: bad, scenario: bad, text: bad } })));
        expect(d.querySelectorAll('script, img[src="x"], [onerror]').length).toBe(0);
    });
    test('nothing not real: no such line. As text: the same facts, and code that holds backticks', () => {
        expect(R.realLine([call('a')])).toBe('');
        const md = R.bugText(report({ calls: [call('b', { text: '```\nx' })] }));
        expect(md).toMatch(/^# Total is wrong/);
        expect(md).toMatch(/`{4}\n```\nx\n`{4}/);
        expect(md).toMatch(/\*\*does not hold\*\*/);
    });
    test('60 planted values: none is left in the file', () => {
        const planted = [];
        const body = {};
        for (let i = 0; i < 10; i++) { const set = { [`password${i}`]: `Secr3t-${i}-pw`, [`email${i}`]: `person${i}@mail.example`, [`token${i}`]: `tok_${i}_abcdefghijkl`, [`phone${i}`]: `+91 98450 1234${i}`, [`otp${i}`]: `48${i}91${i}`, [`cvv${i}`]: `71${i}` }; Object.assign(body, set); planted.push(...Object.values(set)); }
        const masker = Mask.createMasker({ own: [] });
        const calls = [call('a', { text: JSON.stringify(body), headers: { Authorization: 'Bearer abc.def.ghi' }, url: 'https://api.shop.in/a?token=tok_9_abcdefghijkl' })].map((c) => Mask.maskCall(masker, c));
        const all = R.bug(report({ calls, errors: [{ message: masker.text(`failed for person1@mail.example`), source: '', stack: '' }] })) + R.bugText(report({ calls, suspect: 'a' }));
        expect(planted.filter((v) => v.length > 5 && all.includes(v))).toEqual([]);
        // Short ones by their field: three digits turn up by chance.
        expect(Object.entries(body).filter(([k, v]) => all.includes(`&quot;${k}&quot;: &quot;${v}&quot;`) || all.includes(`"${k}": "${v}"`))).toEqual([]);
        expect(all).not.toContain('abc.def.ghi');
    });
});

test('the page check as a file: every case with its picture, clue and mark', () => {
    const cells = new Map([['k|500', { call: 'GET /orders', label: '500', word: 'Look here', clues: ['Nothing says so'], notes: [], picture: 'data:image/jpeg;base64,BBBB', other: 'data:image/jpeg;base64,CCCC', mark: { mark: 'bug', note: 'SHOP-7 <b>' } }]]);
    const html = R.check({ name: 'Cart', url: 'https://www.shop.in/', at: 1767225600000, first: null, rows: [{ key: 'k', name: 'GET /orders' }], states: [{ id: '500', label: '500, server error' }, { id: 'slow', label: 'Slow' }], cells, notCovered: ['POST /pay: it writes'], app: '0.2.0' });
    for (const part of ['BBBB', 'CCCC', 'Nothing says so', 'SHOP-7 &lt;b&gt;', 'Not checked', 'it writes', 'does not say that a screen is good']) expect(html).toContain(part);
});

describe('the check screen', () => {
    let p = null;
    afterEach(() => { if (p) p.close(); p = null; });
    const row = (key, more) => ({ key, method: 'GET', url: `https://shop.in/${key}`, host: 'shop.in', status: 200, name: '', why: '', made: 1, tick: true, ...more });
    const base = { id: 'c1', name: 'Cart', url: 'https://shop.in/', host: 'shop.in', at: 1767225600000, runs: [], marks: {}, ignore: [], changes: [], recorded: 2, rows: [row('orders'), row('pay', { method: 'POST', why: 'It writes', tick: false })] };
    async function open(answers) {
        const sent = [];
        p = await openExtensionPage('options/check.html', { query: '?tab=7', answers: (message) => { sent.push(message); const a = answers[message.type]; return a === undefined ? undefined : typeof a === 'function' ? a(message) : { success: true, ...a }; } });
        p.sent = sent;
        return p;
    }
    test('before Start: four facts, and the other tabs of the site are named and closed first', async () => {
        await open({ prepareCheck: { page: { title: 'Cart', url: 'https://shop.in/', host: 'shop.in' }, others: [{ id: 9, title: 'Orders', url: 'https://shop.in/orders' }], running: false }, listChecks: { checks: [] }, startCheck: {}, getCheck: { step: { phase: 'first', state: 'running' }, check: base } });
        await p.sees('Orders', '#others');
        expect(document.querySelectorAll('.facts .card').length).toBe(4);
        await p.press('Close it and start');
        await p.sees('Loading the page twice', '#said');
        expect(p.sent.find((m) => m.type === 'startCheck')).toMatchObject({ tabId: 7, close: [9] });
    });
    test('choosing: reads are ticked, a write says why it is not, and the minutes are said before Start', async () => {
        await open({ prepareCheck: { page: { host: 'shop.in', url: 'https://shop.in/' }, others: [], running: true }, getCheck: { step: { phase: 'choose', state: 'running' }, check: { ...base, changedItself: true, changes: [{ at: 'b3', was: '10:01', now: '10:02' }] } }, runCases: { cases: 3 } });
        await p.wait(() => document.getElementById('rows'), 'the calls');
        expect(Array.from(document.querySelectorAll('#rows input'), (i) => i.checked)).toEqual([true, false]);
        expect(document.getElementById('rows').textContent).toMatch(/It writes/);
        expect(document.getElementById('count').textContent).toMatch(/1 call in 3 states: 3 cases.*about 1 minute/);
        document.querySelector('#changes input').click();
        await p.press('Check them');
        expect(p.sent.find((m) => m.type === 'runCases')).toMatchObject({ rows: ['orders'], states: ['500', 'slow', 'empty'], ignore: ['b3'] });
    });
    test('covered: it says so. Over: a grid, a mark by hand, and nothing is called good', async () => {
        const cells = [{ key: 'orders', state: '500', word: 'Look here', clues: ['Nothing says so'], notes: [], ms: 9000 }, { key: 'orders', state: 'empty', word: 'Nothing noticed', clues: [], notes: [], ms: 5000 }];
        let step = { phase: 'cases', state: 'running', covered: true };
        const check = { ...base, runs: [{ id: 'r', at: 1767225600000, cells: [cells[0], { key: 'orders', state: 'empty' }], ended: null }] };
        await open({ prepareCheck: { page: { host: 'shop.in', url: 'https://shop.in/' }, others: [], running: true }, getCheck: () => ({ success: true, step, check }), saveCheck: (m) => { check.marks = Object.assign({}, check.marks, m.marks); return { success: true, check }; } });
        await p.sees('Uncover the check window', '#covered');
        step = null;
        check.runs[0] = { ...check.runs[0], cells, ended: 'done' };
        await p.wait(() => document.getElementById('keep'), 'the result');
        expect(document.getElementById('said').textContent).toMatch(/Look here: 1\. Nothing noticed: 1/);
        document.querySelector('[data-case="orders|500"]').click();
        document.getElementById('note').value = 'SHOP-7';
        await p.press('Bug', 'dialog');
        await p.wait(() => check.marks['orders|500'], 'the mark');
        expect(check.marks['orders|500']).toEqual({ mark: 'bug', note: 'SHOP-7' });
        expect(p.errors).toEqual([]);
    });
});
