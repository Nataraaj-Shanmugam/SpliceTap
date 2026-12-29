/** Feature 33: the written, versioned file (src/format.js, docs/format). */
const fs = require('fs');
const path = require('path');
const Format = require('../src/format');
const S = require('../src/rule-schema');
const { checkText } = require('../scripts/check-file');

const DIR = path.join(__dirname, 'fixtures', 'splicetap');
const fixture = (name) => fs.readFileSync(path.join(DIR, name), 'utf8');
const read = (text, app) => Format.read(text, { app: app || '0.2.0', validateRule: S.validateRule });
const UPDATE = process.env.UPDATE_FIXTURES === '1';

const SHA = 'a'.repeat(64);
const WORLD = {
    pack: null,
    groups: [{ id: 'g1', name: 'Payments', enabled: true }],
    rules: [
        { id: 'r1', name: 'Plain', enabled: true, type: 'mock', hitCount: 9, created: 'x', match: { method: 'GET', url: '*/api/me' }, response: { mode: 'static', statusCode: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body: { b: 1, a: 2 }, bodyText: '{"b":1,"a":2}', delay: 0 } },
        { id: 'r2', name: 'Pay', enabled: false, type: 'mock', groupId: 'g1', match: { url: '*', method: '*', parts: { host: { op: 'equals', value: '{{env.host}}' }, path: { op: 'starts', value: '/pay' } }, not: [{ url: '*test*' }] }, until: { kind: 'time', minutes: 30 }, response: { mode: 'static', statusCode: 402, headers: {}, body: 'no', variants: [{ id: 'a', name: 'Works', mode: 'static', statusCode: 200, body: 'ok' }, { id: 'b', name: 'Declined', mode: 'static', statusCode: 402, body: 'no' }], active: 'b', steps: { list: [{ variant: 'b', until: { kind: 'calls', n: 2 } }, { variant: 'a' }], end: 'stay' } } },
        { id: 'r3', name: 'Slow app', enabled: true, type: 'delay', delayMs: 2000, then: 'continue', match: { url: '*', method: '*' } },
        { id: 'r4', name: 'Bill', enabled: true, type: 'mock', match: { url: '*/bill', method: 'GET' }, response: { mode: 'static', statusCode: 200, headers: {}, file: { id: SHA, name: 'bill.pdf', type: 'application/pdf', size: 5 } } },
        { id: 'r5', name: 'Blocked', enabled: true, type: 'block', match: { url: '*/ads/*', method: '*' } }
    ],
    scenarios: [{ id: 's1', name: 'Expired card', rules: ['r2'], answers: { r2: 'b' }, environment: 'QA', shaky: { where: 'tab', percent: 10, mix: ['slow'], seed: 'x', mocks: false, endsAt: 99 }, notes: 'Why', start: 'https://qa.shop.in', watches: ['w1'] }],
    environments: { names: ['QA'], values: [{ name: 'host', values: { QA: 'qa.shop.in' } }, { name: 'token', secret: true, values: { QA: 'TOP-SECRET-1' } }], sites: [{ site: 'qa.shop.in', environment: 'QA' }] },
    recordings: [{ id: 'rec', name: 'Visit', at: '2027-01-01T00:00:00.000Z', page: 'https://qa.shop.in/', calls: [{ method: 'GET', url: 'https://qa.shop.in/api', status: 200, headers: {}, body: '{}' }] }],
    files: [{ id: SHA, name: 'bill.pdf', type: 'application/pdf', size: 5, base64: 'JVBERi0=' }],
    watches: [{ id: 'w1', name: 'One payment', match: { url: '*/pay', method: 'POST' }, checks: [{ kind: 'count', op: 'exactly', n: 1 }] }]
};

describe('writing', () => {
    const text = Format.write(WORLD, { app: '0.2.0' });
    test('is the fixture in the repository, byte for byte', () => {
        if (UPDATE) fs.writeFileSync(path.join(DIR, 'version-3.json'), text);
        expect(text).toBe(fixture('version-3.json'));
    });
    test('write, read, write again: the same bytes', () => {
        const got = read(text);
        expect(got).toMatchObject({ ok: true, version: 3, unknown: [], mistakes: [] });
        expect(Format.write(got.world, { app: '0.2.0' })).toBe(text);
        const shuffled = { ...got.world, rules: got.world.rules.map((r) => Object.fromEntries(Object.entries(r).reverse())) };
        expect(Format.write(shuffled, { app: '0.2.0' })).toBe(text);
    });
    test('never in it: secret values, hit counts, times, what ends when', () => {
        expect(text).not.toMatch(/TOP-SECRET|hitCount|created|endsAt/);
        expect(text).toMatch(/"name": "token",\s+"secret": true\s+}/);
        expect(Format.write(WORLD, { secrets: true })).toMatch(/TOP-SECRET-1/);
    });
    test('needs names what it depends on; a file 0.1.0 can use says so', () => {
        const needs = JSON.parse(text).needs;
        expect(needs).toEqual({ app: '0.2.0', features: ['exact-match', 'together', 'how-long', 'answers', 'steps', 'files', 'scenarios', 'environments', 'recordings', 'watches'] });
        const plain = JSON.parse(Format.write({ rules: [WORLD.rules[0]] }));
        expect(plain.needs).toEqual({ app: '0.1.0', features: [] });
        expect(plain.rules[0].type).toBe('mock');
    });
    test('in a pack, on and off is not part of it', () => {
        const pack = { id: 'p', name: 'Checkout', version: '4' };
        const one = Format.write({ ...WORLD, pack });
        const flipped = Format.write({ ...WORLD, pack, rules: WORLD.rules.map((r) => ({ ...r, enabled: !r.enabled })), groups: [{ ...WORLD.groups[0], enabled: false }] });
        expect(flipped).toBe(one);
    });
});

describe('SpliceTap 0.1.0 opening a version 3 file', () => {
    // Its own validator, as released: what its import keeps or skips.
    const old = require('./fixtures/splicetap/rule-schema-0.1.0');
    test('plain rules load, anything it cannot do is skipped, never half applied; order is kept', () => {
        const rules = JSON.parse(Format.write(WORLD)).rules;
        expect(rules.map((r) => [r.id, r.type, old.validateRule(r).valid])).toEqual([
            ['r1', 'mock', true], ['r2', 'mock@3', false], ['r3', 'delay@3', false], ['r4', 'mock@3', false], ['r5', 'block', true]
        ]);
    });
    test('every new field is one of those', () => {
        const mock = (response, match, extra) => ({ id: 'x', name: 'x', enabled: true, type: 'mock', match: { url: '*a*', method: '*', ...match }, response: { mode: 'static', statusCode: 200, body: '', ...response }, ...extra });
        const each = [
            mock({ fault: { kind: 'offline' } }), mock({ sent: 'lost' }), mock({ stream: { kind: 'sse', items: [{ data: 'a' }] } }), mock({ graphql: { data: 1 } }), mock({ seed: 's' }), mock({ delay: 90000 }),
            mock({ body: '{{in.name}}' }), mock({ body: '{{env.a}}' }), mock({ mode: 'patch', patch: {}, ops: [{ op: 'emptyLists' }] }), mock({ mode: 'patch', patch: {}, replace: [{ find: 'a', with: 'b' }] }), mock({ mode: 'code', code: 'return 1', codeSees: 'answer' }),
            mock({}, { methods: ['GET'] }), mock({}, { caseSensitive: true }), mock({}, { headerRules: [{ name: 'a', op: 'absent' }] }), mock({}, { graphql: { type: 'query' } }), mock({}, {}, { always: true }), mock({}, {}, { until: 'tab' }),
            { ...mock({}), type: 'redirect', match: { url: '*/api/*', method: '*', pageDomains: ['shop.in'] }, redirect: { destination: 'http://localhost:3000', via: 'splicetap' } }, { ...mock({}), type: 'requestBody', requestBody: { mode: 'code', code: 'return {}' } }, { ...mock({}), type: 'socket', socket: { do: 'refuse' } }
        ];
        for (const rule of each) {
            expect([rule, S.validateRule(rule).errors]).toEqual([rule, []]);
            const out = JSON.parse(Format.write({ rules: [rule] })).rules[0];
            expect(out.type).toBe(rule.type + '@3');
            expect(old.validateRule(out).valid).toBe(false);
        }
    });
});

describe('reading', () => {
    test('files from 0.0.1 and 0.1.0 load for ever and mean the same', () => {
        for (const [name, version, groups] of [['from-0.0.1.json', 1, 0], ['from-0.1.0.json', 2, 2]]) {
            const text = fixture(name);
            const got = read(text);
            expect(got).toMatchObject({ ok: true, version, mistakes: [], unknown: [] });
            expect(got.world.rules).toEqual(JSON.parse(text).rules);
            expect(got.world.groups.length).toBe(groups);
            for (const rule of got.world.rules) expect(Format.featuresOf(rule)).toEqual([]);
        }
        expect(read('[]').world.rules).toEqual([]);
    });
    test('a newer file: what it needs decides', () => {
        const newer = (over) => JSON.stringify({ format: 'splicetap', version: 3, needs: { app: '0.2.0', features: [] }, rules: [], ...over });
        expect(read(newer({ needs: { app: '0.10.0' } })).error).toBe('This file needs SpliceTap 0.10.0 or later. You have 0.2.0. Nothing was loaded.');
        expect(read(newer({ needs: { features: ['telepathy'] } })).error).toMatch(/newer SpliceTap \(it uses: telepathy\)/);
        expect(read(newer({ version: 4, needs: undefined })).error).toMatch(/^Line 1: This file is version 4/);
        const text = newer({ version: 4, mood: 'blue', rules: [{ id: 'a', name: 'a', enabled: true, type: 'block', match: { url: '*x*', method: '*' }, colour: 1 }] });
        const got = read(text);
        expect(got.unknown).toEqual(['mood', 'rules: colour']);
        // Kept, not dropped.
        const again = JSON.parse(Format.write(got.world));
        expect([again.mood, again.rules[0].colour]).toEqual(['blue', 1]);
    });
    test('mistakes made by hand show the line; ids used twice are refused', () => {
        const text = fixture('version-3.json');
        expect(read(text.replace('"rules": [', '"rules": [,')).error).toMatch(/^Line \d+, column \d+: this is not valid JSON$|^This is not valid JSON$/);
        const line = text.split('\n').findIndex((l) => l.includes('"id": "r3"')) + 1;
        expect(read(text.replace('"id": "r3"', '"id": "r1"')).error).toMatch(new RegExp(`^Line ${line}: The id "r1" is used twice in "rules"`));
        const wrong = read(text.replace('"delayMs": 2000', '"delayMs": -1'));
        expect(wrong.mistakes).toMatchObject([{ line: text.split('\n').findIndex((l) => l.includes('"id": "r3"')), message: expect.stringMatching(/^"Slow app": Delay must be/) }]);
        expect(wrong.world.rules.map((r) => r.id)).toEqual(['r1', 'r2', 'r4', 'r5']);
        expect(read('{"rules": 5}').error).toMatch(/no list of rules/);
        expect(read('{"format": "other", "rules": []}').error).toMatch(/must be "splicetap"/);
    });
    test('where a path is', () => {
        const text = '{\n  "a": [\n    {"b": "}]\\""},\n    {\n      "c": 1,\n      "d": 2\n    }\n  ]\n}';
        expect([Format.lineOf(text, ['a', 0]), Format.lineOf(text, ['a', 1, 'd']), Format.lineOf(text, ['zz'])]).toEqual([3, 6, 1]);
    });
});

describe('the published schema', () => {
    test('every fixture passes, and its examples in the page of words too', () => {
        for (const name of fs.readdirSync(DIR).filter((n) => n.endsWith('.json'))) expect([name, checkText(fixture(name))]).toEqual([name, []]);
    });
    const text = Format.write(WORLD);
    const change = (fn) => { const data = JSON.parse(text); fn(data, data.rules); return JSON.stringify(data, null, 2); };
    test.each([
        ['format', (d) => { d.format = 'x'; }], ['version text', (d) => { d.version = '3'; }], ['rules missing', (d) => { delete d.rules; }],
        ['rule without a name', (d, r) => { delete r[0].name; }], ['unknown type', (d, r) => { r[0].type = 'mok'; }], ['mock without response', (d, r) => { delete r[0].response; }],
        ['status as text', (d, r) => { r[0].response.statusCode = '200'; }], ['status 999', (d, r) => { r[0].response.statusCode = 999; }], ['delay too long', (d, r) => { r[2].delayMs = 120001; }],
        ['then', (d, r) => { r[2].then = 'go on'; }], ['until without minutes', (d, r) => { r[1].until = { kind: 'time' }; }], ['part op', (d, r) => { r[1].match.parts.host.op = 'is'; }],
        ['unknown part', (d, r) => { r[1].match.parts.port = 1; }], ['step without answer', (d, r) => { delete r[1].response.steps.list[0].variant; }], ['answer without id', (d, r) => { delete r[1].response.variants[0].id; }],
        ['file id', (d, r) => { r[3].response.file.id = 'short'; }], ['base64', (d) => { d.files[0].base64 = '***'; }], ['environment value', (d) => { d.environments.values[0].values.QA = 5; }],
        ['scenario rules', (d) => { d.scenarios[0].rules = 'r2'; }], ['shaky percent', (d) => { d.scenarios[0].shaky.percent = 200; }], ['watch without checks', (d) => { d.watches[0].checks = []; }], ['recording status', (d) => { d.recordings[0].calls[0].status = 'ok'; }]
    ])('refuses a seeded mistake: %s', (name, fn) => {
        const mistakes = checkText(change(fn));
        expect(mistakes.length).toBeGreaterThan(0);
        if (name !== 'rules missing') expect(mistakes.join('\n')).toMatch(/Line \d+: /);
    });
});
