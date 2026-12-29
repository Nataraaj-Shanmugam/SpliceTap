/** @jest-environment jsdom */
/**
 * The rule form's newer parts (features 5 to 13, 15, 16, 19, 30): every field
 * comes back as it was saved, a rule that uses none of them is stored as it
 * was before, and the words that read a rule back.
 */
globalThis.SpliceTapFaults = require('../src/faults');
globalThis.SpliceTapPatch = require('../src/patch');
globalThis.SpliceTapPlaceholders = require('../src/placeholders');
const Json = require('../src/json-text');
const Words = require('../src/describe');
require('../src/templates');
require('../src/rule-editor-more');
const { create } = require('../src/rule-editor');
const { validateRule } = require('../src/rule-schema');

function mount(stored, handlers = {}) {
    const sent = [];
    window.chrome = {
        runtime: {
            lastError: null,
            sendMessage: async (message) => {
                sent.push(message);
                if (handlers[message.type]) return handlers[message.type](message);
                if (message.type === 'getRules') return { success: true, rules: stored ? [stored] : [], settings: { allowCodeResponses: true } };
                if (message.type === 'getWork') return { success: true, templates: [], environments: { names: ['QA'], values: {}, sites: [] } };
                return { success: true, rule: message.rule };
            }
        },
        storage: { local: { get: (keys, cb) => cb({ tmOverlayHintSeen: true }), set: () => {} } }
    };
    window.Element.prototype.scrollIntoView = () => {};
    window.matchMedia = window.matchMedia || (() => ({ matches: true }));
    const mountPoint = document.createElement('div');
    document.body.appendChild(mountPoint);
    const editor = create({ shadowMode: 'open', mountPoint });
    const root = () => mountPoint.firstChild.shadowRoot;
    const $ = (id) => root().getElementById(id);
    const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
    return {
        editor, sent, $, root, tick,
        set(id, value) {
            const el = $(id);
            if (el.type === 'checkbox') el.checked = !!value;
            else el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        },
        async save() {
            editor.save();
            for (let i = 0; i < 40 && !sent.some((m) => m.type === 'saveRule'); i++) await tick(5);
            const saved = sent.find((m) => m.type === 'saveRule');
            if (!saved) throw new Error('Not saved: ' + $('tmError').textContent);
            return saved.rule;
        },
        gone: (id) => { const el = $(id); return !!el.closest('.tm-gone') || (!!el.closest('[data-types]') && !el.closest('[data-types]').classList.contains('tm-visible')); },
        done() { editor.close(); mountPoint.remove(); }
    };
}

const base = (more) => Object.assign({ id: 'r1', name: 'Orders', enabled: true, type: 'mock', match: { url: '*/orders*', method: 'GET' }, response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: '{"ok":1}', delay: 0 } }, more);
const answer = (more) => ({ response: Object.assign({}, base().response, more) });

const RULES = {
    'exactly which calls': base({
        match: {
            url: '*', method: '*', methods: ['GET', 'POST'], caseSensitive: true, parts: { host: { op: 'equals', value: 'api.shop.in' }, path: { op: 'starts', value: '/orders' }, query: [{ name: 'page', op: 'equals', value: '2' }, { name: 'debug', op: 'absent' }] },
            not: [{ url: '*/orders/export*' }, { parts: { host: { op: 'equals', value: 'old.shop.in' } } }], headerRules: [{ name: 'X-Env', op: 'equals', value: 'dev' }], graphql: { operationName: 'GetCart', type: 'query', variables: [{ path: 'id', operator: 'equals', value: '7' }] }, pageDomains: ['shop.in']
        }
    }),
    'how it works with others': base({ type: 'delay', delayMs: 300, then: 'continue', always: true, notes: 'For the demo', until: { kind: 'time', minutes: 45 }, response: undefined }),
    'answers in order': base(answer({
        variants: [{ id: 'a1', name: 'First', mode: 'static', statusCode: 500, headers: {}, body: 'no', delay: 0 }, { id: 'a2', name: 'Then', mode: 'static', statusCode: 200, headers: {}, body: '{"ok":true}', delay: 20 }],
        active: 'a1', statusCode: 500, headers: {}, body: 'no',
        steps: { list: [{ variant: 'a1', until: { kind: 'calls', n: 2 } }, { variant: 'a2', until: { kind: 'after', method: 'POST', url: '*/orders' } }, { variant: 'a1' }], end: 'again', keep: true }
    })),
    'a failure': base(answer({ fault: { kind: 'offline' }, sent: 'lost', body: '' })),
    'changes to the real answer': base({ response: { mode: 'patch', patch: {}, ops: [{ op: 'set', path: 'orders[*].price', value: 0 }, { op: 'rename', path: 'a', to: 'b' }, { op: 'first', path: 'orders', n: 3 }, { op: 'emptyLists', path: 'rows' }], replace: [{ find: 'a+', with: 'b', regex: true }], delay: 0 } }),
    'graphql': base(answer({ graphql: { data: { cart: null }, errors: [{ message: 'Not found' }] }, body: '' })),
    'a file': base(answer({ file: { id: 'ab'.repeat(32), name: 'bill.pdf', type: 'application/pdf', size: 2048, download: 'bill.pdf' }, body: '' })),
    'server-sent events': base(answer({ stream: { kind: 'sse', items: [{ wait: 0, event: 'tick', data: '1' }, { wait: 50, data: '2' }], end: 'break', repeat: 3 }, body: '' })),
    'the same data every time': base(answer({ body: '{"id":"{{guid}}"}', seed: 'demo' })),
    'a socket script': { id: 'r1', name: 'Prices', enabled: true, type: 'socket', match: { url: '*/live*', method: '*' }, socket: { do: 'script', items: [{ wait: 10, send: '{"price":1}' }, { when: 'ping', send: 'pong' }, { wait: 0, close: 1011 }], repeat: 2 } },
    'your own server': base({ type: 'redirect', match: { url: '*/api/*', method: '*', pageDomains: ['shop.in'] }, redirect: { destination: 'http://localhost:3000', via: 'splicetap', stripPath: '/api', addPath: '/v2' }, response: undefined }),
    'the same address with parts replaced': base({ type: 'redirect', redirect: { replace: [{ find: 'prod', with: 'qa' }] }, response: undefined }),
    'code for the request': base({ type: 'requestBody', match: { url: '*/orders*', method: 'POST' }, requestBody: { mode: 'code', code: 'return { method: "PUT" };' }, response: undefined })
};
// JSON bodies are stored read, with their text beside them.
const less = (r) => JSON.parse(JSON.stringify(r, (k, v) => (k === 'bodyText' || k === 'statusText' || (k === 'delay' && v === 0) || (k === 'headers' && Object.keys(v).length === 0) ? undefined : k === 'body' && typeof v === 'string' && /^[[{]/.test(v) ? JSON.parse(v) : v)));
const tidy = (v) => JSON.parse(JSON.stringify(v));

describe('a rule opened and saved again', () => {
    test.each(Object.keys(RULES))('%s: is the same rule', async (name) => {
        const rule = tidy(RULES[name]);
        expect(validateRule(rule)).toMatchObject({ valid: true });
        const m = mount(rule);
        m.editor.open({ rule });
        await m.tick(20);
        const saved = tidy(await m.save());
        for (const key of Object.keys(rule)) {
            if (key === 'response') expect(less(saved.response)).toMatchObject(less(rule.response));
            else expect([key, saved[key]]).toEqual([key, key === 'match' || key === 'redirect' ? expect.objectContaining(rule[key]) : rule[key]]);
        }
        // Nothing is said that the person did not ask for.
        for (const key of Object.keys(saved)) if (!(key in rule)) expect([key, ['groupId', 'created', 'hitCount', 'appliesTo', 'group', 'delay', 'delayMs', 'until'].includes(key)]).toEqual([key, true]);
        m.done();
    });

    test('one that uses none of the newer parts is stored without them', async () => {
        const m = mount(base());
        m.editor.open({ rule: base() });
        await m.tick(10);
        const saved = await m.save();
        for (const key of ['then', 'until', 'always', 'notes', 'socket']) expect(saved).not.toHaveProperty(key);
        expect(Object.keys(saved.match).sort()).toEqual(['method', 'url']);
        for (const key of ['variants', 'steps', 'fault', 'sent', 'file', 'stream', 'graphql', 'seed', 'ops', 'replace']) expect(saved.response).not.toHaveProperty(key);
        m.done();
    });
});

describe('making one', () => {
    let m;
    beforeEach(async () => { m = mount(); m.editor.open({}); await m.tick(10); m.set('tmName', 'Orders'); });
    afterEach(() => m.done());

    test('the menu of ways to fail sets the answer, which can then be changed', async () => {
        m.set('tmUrl', '*/orders*');
        m.set('tmFault', '503');
        expect(m.$('tmStatus').value).toBe('503');
        expect(m.$('tmFaultHint').textContent).toMatch(/A good screen/);
        m.set('tmBody', '{"message":"back soon"}');
        const rule = await m.save();
        expect(rule.response).toMatchObject({ statusCode: 503, body: { message: 'back soon' } });
    });
    test('no connection hides what cannot be sent', () => {
        m.set('tmFault', 'offline');
        expect([m.gone('tmBody'), m.gone('tmStatus')]).toEqual([true, true]);
        m.set('tmFault', '');
        expect([m.gone('tmBody'), m.gone('tmStatus')]).toEqual([false, false]);
    });
    test('an answer whose JSON cannot be read is not left, so what was typed is not lost', async () => {
        m.set('tmUrl', '*/orders*');
        m.$('tmAnswerAdd').click();
        m.set('tmMode', 'patch');
        m.set('tmPatch', '{"a":');
        m.root().querySelectorAll('.tm-answers [role="tab"]')[0].click();
        expect(m.$('tmPatch').value).toBe('{"a":');
        expect(m.$('tmAnswersSay').textContent).toMatch(/^Put this answer right first: .*JSON/);
        m.set('tmPatch', '{"a":1}');
        m.root().querySelectorAll('.tm-answers [role="tab"]')[0].click();
        expect(m.$('tmMode').value).toBe('static');
        expect((await m.save()).response.variants[1].patch).toEqual({ a: 1 });
    });
    test('a second answer copies the first; deleting the one in use says which is used now', async () => {
        m.set('tmUrl', '*/orders*');
        m.set('tmBody', 'one');
        m.$('tmAnswerAdd').click();
        m.set('tmBody', 'two');
        m.set('tmAnswerName', 'Second');
        m.$('tmAnswerUse').click();
        m.$('tmAnswerRemove').click();
        expect(m.$('tmAnswersSay').textContent).toBe('"Second" is deleted. "Answer 1" is in use now.');
        const rule = await m.save();
        expect(rule.response.body).toBe('one');
        expect(rule.response).not.toHaveProperty('variants');
    });
    test('two answers, in order, one step each', async () => {
        m.set('tmUrl', '*/orders*');
        m.set('tmBody', 'one');
        m.$('tmAnswerAdd').click();
        m.set('tmBody', 'two');
        m.set('tmOrder', 'steps');
        const { response } = await m.save();
        expect(response.variants.map((v) => v.body)).toEqual(['one', 'two']);
        expect(response.steps.list).toEqual([{ variant: 'a1', until: { kind: 'calls', n: 1 } }, { variant: 'a2' }]);
    });
    test('the body box: line numbers, the first mistake by line and column, Format', async () => {
        m.set('tmBody', '{"a": 1,\n  "b": 2,,}');
        expect(m.$('tmBodyNote').textContent).toMatch(/Line 2, column 10/);
        expect(m.$('tmBody').parentNode.querySelector('.tm-lines').textContent).toBe('1\n2');
        m.set('tmBody', '{"id":12345678901234567890,"b":[1,2]}');
        Array.from(m.root().querySelectorAll('button')).find((b) => b.textContent === 'Format').click();
        expect(m.$('tmBody').value).toBe('{\n  "id": 12345678901234567890,\n  "b": [\n    1,\n    2\n  ]\n}');
        m.set('tmBody', '{"a":"{{nope}}"}');
        expect(m.$('tmBodyNote').textContent).toMatch(/Not known, so sent as it is: {{nope}}/);
    });
    test('the rule is read back in words while it is typed', async () => {
        m.set('tmUrl', '*/orders*');
        m.set('tmMethod', 'GET');
        await m.tick(150);
        expect(m.$('tmReadback').textContent).toMatch(/GET.*orders/);
        m.$('tmNotAdd').click();
        m.root().querySelector('#tmNot [data-key="url"], #tmNotBox [data-key="url"]').value = '*/export*';
        m.set('tmUrl', '*/orders*');
        await m.tick(150);
        expect(m.$('tmReadback').textContent).toMatch(/export/);
        expect(m.$('tmMoreCount').textContent).toBe('(1 set)');
    });
    test('a mistake in a folded part unfolds it', async () => {
        m.set('tmUrl', '*/a*');
        m.set('tmPathOp', 'regex');
        m.set('tmPath', '([');
        m.editor.save();
        await m.tick(30);
        expect(m.sent.some((x) => x.type === 'saveRule')).toBe(false);
        expect(m.$('tmMore').open).toBe(true);
    });
    test('Save as new leaves the old rule; Save as my template keeps no id', async () => {
        m.done();
        m = mount(base());
        m.editor.open({ rule: base() });
        await m.tick(10);
        m.$('tmSaveTemplate').click();
        await m.tick(20);
        const template = m.sent.find((x) => x.type === 'saveTemplate');
        expect(template.template).toMatchObject({ name: 'Orders', rule: { type: 'mock' } });
        m.$('tmSaveNew').click();
        await m.tick(30);
        const { rule } = m.sent.find((x) => x.type === 'saveRule');
        expect(rule.id).not.toBe('r1');
    });
});

describe('the form at work', () => {
    const RULE = { id: 'r1', name: 'Orders', enabled: true, type: 'mock', match: { url: '*/api/orders', method: 'GET' }, response: { mode: 'static', statusCode: 200, headers: {}, body: { rows: ['one', 'two', 'One more'] }, delay: 0 }, contentModified: '2026-01-01T00:00:00.000Z' };
    test('find in the body: next, previous, round the end, whatever the case; and what is not there', async () => {
        const f = mount();
        await f.editor.open({ rule: RULE });
        const area = f.$('tmBody');
        area.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
        expect(f.gone('tmBodyFind')).toBe(false);
        f.$('tmBodyFind').value = 'ONE';
        const enter = (shiftKey) => { f.$('tmBodyFind').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true })); return [area.value.slice(area.selectionStart, area.selectionEnd), f.$('tmBodyNote').textContent]; };
        area.setSelectionRange(0, 0);
        expect(enter()).toEqual(['one', expect.stringMatching(/^1 of 2, line \d+$/)]);
        expect(enter()).toEqual(['One', expect.stringMatching(/^2 of 2/)]);
        expect(enter()).toEqual(['one', expect.stringMatching(/^1 of 2/)]);
        expect(enter(true)).toEqual(['One', expect.stringMatching(/^2 of 2/)]);
        f.$('tmBodyFind').value = 'three';
        expect(enter()[1]).toBe('"three" is not in it.');
        f.done();
    });
    test('changed somewhere else while it was open: load the other one, or keep yours; only switched or moved: that stands', async () => {
        let there = RULE;
        const f = mount(null, { getRules: () => ({ success: true, rules: [there], groups: [], settings: {} }), saveRule: (m) => ({ success: true, rule: m.rule }) });
        await f.editor.open({ rule: RULE });
        f.set('tmName', 'Mine');
        there = Object.assign({}, RULE, { name: 'Theirs', contentModified: '2026-02-02T00:00:00.000Z' });
        await f.editor.save();
        await f.tick(20);
        expect(f.sent.some((m) => m.type === 'saveRule')).toBe(false);
        expect(f.$('tmError').textContent).toMatch(/changed somewhere else/);
        f.$('tmLoadOther').click();
        expect(f.$('tmName').value).toBe('Theirs');
        f.set('tmName', 'Mine again');
        there = Object.assign({}, RULE, { name: 'Theirs 2', contentModified: '2026-03-03T00:00:00.000Z', enabled: false });
        await f.editor.save();
        await f.tick(20);
        expect(f.$('tmError').textContent).toMatch(/Save again to keep yours/);
        const saved = await f.save();
        expect(saved).toMatchObject({ name: 'Mine again', enabled: false });
        f.done();
    });
    test('feature 19: an answer changed for one scenario only leaves the others theirs', async () => {
        const scenarios = [{ id: 's1', name: 'Paid', rules: ['r1'], answers: {} }, { id: 's2', name: 'Expired card', rules: ['r1'], answers: { other: 'a' } }, { id: 's3', name: 'Elsewhere', rules: ['x'] }];
        const f = mount(RULE, { getWork: () => ({ success: true, work: { templates: [], scenarios, browser: { scenario: 's2' } } }) });
        await f.editor.open({ rule: RULE });
        await f.tick(10);
        expect(f.$('tmUsedSay').textContent).toMatch(/^Used by 2 scenarios: Paid, Expired card\./);
        expect(f.$('tmUsedPick').value).toBe('s2');
        f.set('tmStatus', '402');
        f.$('tmForScenario').click();
        for (let i = 0; i < 40 && !f.sent.some((m) => m.type === 'saveScenario'); i++) await f.tick(5);
        const { rule } = f.sent.find((m) => m.type === 'saveRule');
        expect(rule.response.statusCode).toBe(200);
        expect(rule.response.variants.map((v) => [v.id, v.name, v.statusCode])).toEqual([['a1', 'Answer 1', 200], ['a2', 'Expired card', 402]]);
        expect(rule.response.active).toBe('a1');
        expect(validateRule(rule).valid).toBe(true);
        expect(f.sent.find((m) => m.type === 'saveScenario').scenario).toMatchObject({ id: 's2', answers: { other: 'a', r1: 'a2' } });
        f.done();
        // Not used by any: nothing about it.
        const g = mount(RULE);
        await g.editor.open({ rule: RULE });
        await g.tick(10);
        expect(g.gone('tmUsedBy')).toBe(true);
        g.done();
    });
    test('a file dropped on the answer becomes the answer', async () => {
        const f = mount(RULE, { putBody: (m) => ({ success: true, body: { id: 'b'.repeat(64), size: atob(m.base64).length } }) });
        await f.editor.open({ rule: RULE });
        const file = new window.File(['%PDF-1'], 'statement.pdf', { type: 'application/pdf' });
        if (!file.arrayBuffer) file.slice = () => ({ arrayBuffer: async () => new Uint8Array([37, 80, 68, 70, 45, 49]).buffer });
        const drop = new Event('drop', { bubbles: true, cancelable: true });
        drop.dataTransfer = { files: [file], types: ['Files'] };
        f.$('tmBody').dispatchEvent(drop);
        expect(drop.defaultPrevented).toBe(true);
        await f.tick(30);
        expect(f.$('tmFileSay').textContent).toMatch(/^statement\.pdf, 6 bytes/);
        const saved = await f.save();
        expect(saved.response.headers).toEqual({}); // not JSON any more: the file says its own type
        expect(saved.response.file).toMatchObject({ id: 'b'.repeat(64), name: 'statement.pdf', type: 'application/pdf' });
        f.done();
    });
});

describe('JSON text', () => {
    test.each([['{"a": 1,,}', 1, 9], ['{"a": 1', 1, 8], ["{'a': 1}", 1, 2], ['[1, 2,]', 1, 7], ['{"a": tru}', 1, 7], ["{\n\"a\": \"x\n\"}", 2, 6]])('%j: line %i, column %i', (text, line, column) => {
        const bad = Json.mistake(text);
        expect([bad.line, bad.column]).toEqual([line, column]);
        expect(bad.message.length).toBeGreaterThan(5);
    });
    test('valid JSON has no mistake, and keeps its numbers and order through Format and Minify', () => {
        const text = '{"z":1.10,"a":[{},[]],"id":9007199254740993,"s":"a\\"b, c: {d}"}';
        expect(Json.mistake(text)).toBe(null);
        expect(Json.minify(Json.format(text))).toBe(text);
    });
});

describe('in words', () => {
    test('every rule of the list above reads as a sentence, with no code words in it', () => {
        for (const [name, rule] of Object.entries(RULES)) {
            const text = `${Words.calls(rule.match)}. ${Words.does(rule)}.`;
            expect([name, /undefined|\[object|null\b|NaN/.test(text)]).toEqual([name, false]);
            expect(text.length).toBeGreaterThan(15);
        }
    });
});
