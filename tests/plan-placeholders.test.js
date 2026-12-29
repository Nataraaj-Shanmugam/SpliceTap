/** Feature 10: answers that fill themselves in (src/placeholders.js). */
const P = require('../src/placeholders');
const { seeded } = require('../src/patch');

const fill = (text, details = {}, json = true) => P.processDynamicResponseToString(text, details, json);
const DETAILS = {
    url: 'https://api.shop.in/orders/7?page=2&q=a%22b', method: 'POST', headers: { 'X-Id': 'h1' },
    bodyText: '{"user":{"id":7,"name":"Ravi \\"R\\"","ok":true,"tags":["a","b"]},"items":[{"sku":"s1"}],"none":null}'
};

describe('feature 10: request parts', () => {
    test('a whole quoted token keeps the type it stands for', () => {
        expect(JSON.parse(fill('{"id":"{{request.body.user.id}}","ok":"{{request.body.user.ok}}","u":"{{request.body.user.tags}}","n":"{{request.body.none}}","sku":"{{request.body.items[0].sku}}"}', DETAILS)))
            .toEqual({ id: 7, ok: true, u: ['a', 'b'], n: null, sku: 's1' });
    });
    test('inside other text it is text, escaped for JSON', () => {
        expect(JSON.parse(fill('{"m":"Hi {{request.body.user.name}}, {{request.body.user.id}}","q":"{{request.query.q}}","p":"{{request.query.page}}","h":"{{request.header.x-id}}","at":"{{request.path}}"}', DETAILS)))
            .toEqual({ m: 'Hi Ravi "R", 7', q: 'a"b', p: '2', h: 'h1', at: '/orders/7' });
    });
    test('a missing field is empty and is named', () => {
        const missing = [];
        expect(fill('{"a":"{{request.body.user.age}}","b":"{{request.query.zz}}"}', { ...DETAILS, onMissing: (t) => missing.push(t) })).toBe('{"a":"","b":""}');
        expect(missing).toEqual(['request.body.user.age', 'request.query.zz']);
    });
    test('a form body, plain text bodies and the whole body', () => {
        expect(fill('x={{request.body.a}}', { bodyText: 'a=1&b=2' }, false)).toBe('x=1');
        expect(JSON.parse(fill('{"echo":"{{request.body}}"}', { bodyText: '{"a":1}' }))).toEqual({ echo: { a: 1 } });
        expect(fill('got {{request.body}}', { bodyText: 'plain "text"' }, false)).toBe('got plain "text"');
    });
    test('two tokens side by side in one string', () => {
        expect(fill('{"a":"{{request.body.user.id}}{{request.query.page}}","b":"{{request.body.user.id}}"}', DETAILS)).toBe('{"a":"72","b":7}');
    });
});

describe('feature 10: dates, counters and people', () => {
    const now = Date.now;
    afterEach(() => { Date.now = now; });
    test('relative dates with a format', () => {
        Date.now = () => new Date(2027, 0, 31, 9, 5, 7).getTime();
        expect(fill('{{date:+30d}} {{date:+1mo}} {{date:-1y|DD/MM/YY}} {{date:+1d|DD MMM YYYY}} {{date:+0d|MMMM HH:mm:ss}} {{date:+2w}}', {}, false))
            .toBe('2027-03-02 2027-02-28 31/01/26 01 Feb 2027 January 09:05:07 2027-02-14');
        expect(fill('{{timestamp:-2h}}', {}, false)).toBe(new Date(2027, 0, 31, 7, 5, 7).toISOString());
        expect(fill('{{date:soon}}', {}, false)).toBe('{{date:soon}}');
    });
    test('a counter goes up for each call the caller counts', () => {
        let n = 0;
        const details = { counter: () => n++ };
        expect([fill('"{{counter}}"', details), fill('"{{counter}}"', details), fill('{"no":"{{counter:100}}"}', details)]).toEqual(['1', '2', '{"no":102}']);
    });
    test('made up people use forms nobody owns', () => {
        for (let i = 0; i < 200; i++) {
            expect(fill('{{in.phone}}', {}, false)).toMatch(/^\+91 5\d{4} \d{5}$/);
            expect(fill('{{us.phone}}', {}, false)).toMatch(/^\+1 \d{3}-555-01\d\d$/);
            expect(fill('{{us.email}}', {}, false)).toMatch(/^[a-z]+\.[a-z]+\d\d@example\.com$/);
            expect(fill('{{in.amount}}', {}, false)).toMatch(/^\u20b9(\d{1,2},)*(\d{1,3})\.\d\d$|^\u20b9\d{1,2},\d{3}\.\d\d$/);
            expect(fill('{{in.postcode}}', {}, false)).toMatch(/^\d{6}$/);
        }
        expect(typeof JSON.parse(fill('{"a":"{{amount}}"}')).a).toBe('number');
        expect(fill('{{in.address}}|{{us.name}}|{{us.company}}|{{in.state}}', {}, false)).not.toMatch(/\{\{|undefined/);
    });
});

describe('feature 10: repeat', () => {
    const rows = '[{{#repeat 200}}{"id":"{{index}}","no":"{{number}}","name":"{{in.name}}","r":"{{randomInt}}","g":"{{guid}}"}{{/repeat}}]';
    test('200 rows, seeded: the same every time', () => {
        const one = fill(rows, { random: seeded('demo') });
        expect(fill(rows, { random: seeded('demo') })).toBe(one);
        expect(fill(rows, { random: seeded('other') })).not.toBe(one);
        const list = JSON.parse(one);
        expect(list.length).toBe(200);
        expect(list[199]).toMatchObject({ id: 199, no: 200 });

        expect(list[0].name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    });
    test('the form that is valid JSON as written, plain text rows, and two blocks', () => {
        expect(JSON.parse(fill('{"list":["{{#repeat 3}}", {"id":"{{index}}"}, "{{/repeat}}"],"n":3}'))).toEqual({ list: [{ id: 0 }, { id: 1 }, { id: 2 }], n: 3 });
        expect(fill('id,name\n{{#repeat 2}}{{index}},x\n{{/repeat}}', {}, false)).toBe('id,name\n0,x\n1,x\n');
        expect(fill('[{{#repeat 2}}{{index}}{{/repeat}}] {{#repeat 1}}{{number}}{{/repeat}}', {}, false)).toBe('[0,1] 1');
        expect(JSON.parse(fill('[{{#repeat 0}}{"a":1}{{/repeat}}]'))).toEqual([]);
    });
    test('too many rows, too many bytes', () => {
        expect(() => fill('[{{#repeat 10001}}{"a":1}{{/repeat}}]')).toThrow(/10000 rows/);
        expect(() => fill(`[{{#repeat 10000}}"${'x'.repeat(2000)}"{{/repeat}}]`)).toThrow(/10 MB/);
    });
});

describe('feature 10: what is not a placeholder is told before saving', () => {
    test('unknown ones are listed once, known ones never', () => {
        expect(P.unknownPlaceholders('{{randmInt}} {{randmInt}} {{in.nme}} {{date:soon}} {{request.bod.x}}')).toEqual(['{{randmInt}}', '{{in.nme}}', '{{date:soon}}', '{{request.bod.x}}']);
        expect(P.unknownPlaceholders('{{timestamp}}{{timestamp_ms}}{{date}}{{time}}{{guid}}{{randomInt:5}}{{randomString:4}}{{randomEmail}}{{randomBool}}{{randomFloat}}{{request.url}}{{request.method}}{{request.body}}{{request.body[0].a}}{{request.query.a}}{{index}}{{#repeat 5}}{{/repeat}}{{env.host}}{{us.city}}{{date:+3d|DD}}{{counter:5}}')).toEqual([]);
    });
});
