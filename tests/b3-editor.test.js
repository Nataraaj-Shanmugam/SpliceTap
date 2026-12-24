/** @jest-environment jsdom */
/**
 * Batch 3, group G5 (editor): PER-64 key/value row editors with a JSON toggle,
 * PER-61 the whole-site Save guard, the Group select (B3-GROUPS) and PER-65
 * "Versions". Mounted for real under jsdom (open shadow root), as
 * tests/b2-editor.test.js does; the background's group and history messages
 * are stubbed here. What needs real Chrome (trusted clicks, focus, axe, the
 * closed overlay root) is in tests/e2e/b3-editor.e2e.test.js.
 */

require('../src/templates');
require('../src/rule-schema'); // the editor validates with it on Save, as in the extension
const {
    create, fieldForError, wholeSiteScope, describeVersionDiff, diffAreas, KV_FIELDS
} = require('../src/rule-editor');

function mount({ rules = [], groups, settings, handlers = {} } = {}) {
    const sent = [];
    window.chrome = {
        runtime: {
            lastError: null,
            sendMessage: jest.fn(async (message) => {
                sent.push(message);
                if (handlers[message.type]) return handlers[message.type](message);
                if (message.type === 'getRules') return { success: true, rules, settings, groups };
                if (message.type === 'saveRule') return { success: true, rule: message.rule };
                return { success: true };
            })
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

    return {
        editor, sent, mountPoint, $, root,
        set(id, value) {
            const el = $(id);
            if (el.hasAttribute('data-kv-json') && el.hidden) {
                $(id + 'Json').checked = true;
                $(id + 'Json').dispatchEvent(new Event('change', { bubbles: true }));
            }
            if (el.type === 'checkbox') el.checked = !!value;
            else el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        },
        /** The rows of a list, as plain data: [{op?, name, value?}]. */
        rows(key) {
            return Array.from($(key + 'Rows').children).map((row) => {
                const field = (f) => row.querySelector(`[data-field="${f}"]`);
                return {
                    id: row.id,
                    op: field('op') && field('op').value,
                    name: field('name').value,
                    value: field('value') && field('value').value
                };
            });
        },
        /** Type into row n (1-based) of a list, firing the events a user's input does. */
        typeRow(key, n, cells) {
            const row = $(`${key}_${n}`);
            for (const [f, v] of Object.entries(cells)) {
                const el = row.querySelector(`[data-field="${f}"]`);
                el.value = v;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            }
        },
        click(id) { $(id).dispatchEvent(new window.MouseEvent('click', { bubbles: true })); },
        cleanup() {
            editor.close();
            mountPoint.remove();
        }
    };
}

let h;
afterEach(() => { if (h) h.cleanup(); h = null; });
const settle = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 6; i++) await settle(); };

// jsdom has no layout; see tests/b2-editor.test.js for why this is what the editor's own rules amount to.
beforeAll(() => {
    Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', {
        configurable: true,
        get() {
            for (let el = this; el && el.nodeType === 1; el = el.parentElement) {
                if (el.hidden) return null;
                if (el.style && el.style.display === 'none') return null;
                if (el.hasAttribute('data-types') && !el.classList.contains('tm-visible')) return null;
            }
            return this.parentNode;
        }
    });
});

const mockRule = (over = {}) => ({
    id: 'm1', name: 'Mock', enabled: true, type: 'mock',
    match: { url: '*/api/*', method: '*' },
    response: { statusCode: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body: { a: 1 }, delay: 0, mode: 'static' },
    hitCount: 2, created: '2026-01-01T00:00:00.000Z', ...over
});
const headersRule = (over = {}) => ({
    id: 'h1', name: 'Hdr', enabled: true, type: 'headers',
    match: { url: '*/api/*', method: '*' },
    headersMod: {
        request: [{ op: 'set', name: 'X-A', value: '1' }, { op: 'remove', name: 'X-B' }],
        response: [{ op: 'append', name: 'Set-Cookie', value: 'a=1' }]
    },
    hitCount: 0, created: '2026-01-01T00:00:00.000Z', ...over
});
const queryRule = (over = {}) => ({
    id: 'q1', name: 'Qp', enabled: true, type: 'queryparams',
    match: { url: '*/api/*', method: '*' },
    queryParams: { add: [{ key: 'debug', value: '1' }], remove: ['token', 'sid'] },
    hitCount: 0, created: '2026-01-01T00:00:00.000Z', ...over
});

function fillBasics(type, url = '*/api/*') {
    h.set('tmType', type);
    h.set('tmName', 'Rule');
    h.set('tmUrl', url);
}

// ---- PER-64 -------------------------------------------------------------------

describe('PER-64 rows replace the JSON textareas', () => {
    test('a new mock rule starts with its Content-Type as a row, and the JSON view is hidden', () => {
        h = mount();
        h.editor.open({});
        expect(h.rows('tmResHeaders')).toEqual([{ id: 'tmResHeaders_1', op: null, name: 'Content-Type', value: 'application/json' }]);
        expect(h.$('tmResHeaders').hidden).toBe(true);
        expect(h.$('tmResHeadersJson').checked).toBe(false);
        expect(h.editor.collect().rule.response.headers).toEqual({ 'Content-Type': 'application/json' });
    });

    test('mock response headers: typed rows are collected, a blank row is skipped', () => {
        h = mount();
        h.editor.open({});
        h.click('tmResHeadersAdd'); // row 2, blank
        h.click('tmResHeadersAdd'); // row 3
        h.typeRow('tmResHeaders', 3, { name: 'X-Trace', value: 'abc' });
        const { rule, problems } = h.editor.collect();
        expect(problems).toEqual([]);
        expect(rule.response.headers).toEqual({ 'Content-Type': 'application/json', 'X-Trace': 'abc' });
    });

    test('match.headers: rows round-trip through an existing rule', () => {
        h = mount();
        const rule = mockRule({ match: { url: '*/api/*', method: '*', headers: { 'x-env': 'dev', 'x-api-key': 'ab' } } });
        h.editor.open({ rule });
        expect(h.rows('tmMatchHeaders').map((r) => [r.name, r.value])).toEqual([['x-env', 'dev'], ['x-api-key', 'ab']]);
        expect(h.editor.collect().rule.match.headers).toEqual({ 'x-env': 'dev', 'x-api-key': 'ab' });
    });

    test('headers-rule ops: set, remove and append round-trip exactly, and a remove row has no value', () => {
        h = mount();
        const rule = headersRule();
        h.editor.open({ rule });
        expect(h.rows('tmHdrReq').map((r) => [r.op, r.name, r.value])).toEqual([['set', 'X-A', '1'], ['remove', 'X-B', '']]);
        expect(h.$('tmHdrReq_2').querySelector('[data-field="value"]').disabled).toBe(true);
        const out = h.editor.collect().rule.headersMod;
        expect(out).toEqual(rule.headersMod);
        expect(out.request[1]).not.toHaveProperty('value');
        expect(out.response[0].op).toBe('append');
    });

    test('append is offered on response headers only', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        const ops = (key) => Array.from(h.$(key + '_1').querySelector('[data-field="op"]').options).map((o) => o.value);
        expect(ops('tmHdrReq')).toEqual(['set', 'remove']);
        expect(ops('tmHdrRes')).toEqual(['set', 'remove', 'append']);
    });

    test('changing an op to remove disables its value', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        h.typeRow('tmHdrReq', 1, { op: 'remove' });
        expect(h.$('tmHdrReq_1').querySelector('[data-field="value"]').disabled).toBe(true);
        expect(h.editor.collect().rule.headersMod.request[0]).toEqual({ op: 'remove', name: 'X-A' });
    });

    test('query rules: add pairs and remove names are rows and round-trip', () => {
        h = mount();
        const rule = queryRule();
        h.editor.open({ rule });
        expect(h.rows('tmQpAdd').map((r) => [r.name, r.value])).toEqual([['debug', '1']]);
        expect(h.rows('tmQpRemove').map((r) => r.name)).toEqual(['token', 'sid']);
        expect(h.editor.collect().rule.queryParams).toEqual(rule.queryParams);
    });

    test('entries the rows do not show are kept: extra keys on an op, a numeric header value', () => {
        h = mount();
        const rule = mockRule({ response: { statusCode: 200, headers: { 'Content-Length': 5 }, body: '', delay: 0, mode: 'static' } });
        h.editor.open({ rule });
        expect(h.editor.collect().rule.response.headers).toEqual({ 'Content-Length': 5 }); // not the string "5"
        h.typeRow('tmResHeaders', 1, { value: '6' });
        expect(h.editor.collect().rule.response.headers).toEqual({ 'Content-Length': '6' });

        h.editor.open({ rule: headersRule({ headersMod: { request: [{ op: 'set', name: 'X', value: '1', note: 'keep' }], response: [] } }) });
        expect(h.editor.collect().rule.headersMod.request).toEqual([{ op: 'set', name: 'X', value: '1', note: 'keep' }]);
    });

    test('Add and Remove: rows are renumbered and labelled per row', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        h.click('tmHdrReqAdd');
        expect(h.rows('tmHdrReq').map((r) => r.id)).toEqual(['tmHdrReq_1', 'tmHdrReq_2', 'tmHdrReq_3']);
        const row = h.$('tmHdrReq_2');
        expect(row.querySelector('[data-field="name"]').getAttribute('aria-label')).toBe('Request header 2 name');
        expect(row.querySelector('[data-field="value"]').getAttribute('aria-label')).toBe('Request header 2 value');
        expect(row.querySelector('[data-field="op"]').getAttribute('aria-label')).toBe('Request header 2 operation');
        expect(row.querySelector('.tm-kv-remove').getAttribute('aria-label')).toBe('Remove request header 2');
        expect(h.$('tmHdrReqAdd').textContent).toBe('Add header');

        row.querySelector('.tm-kv-remove').click();
        expect(h.rows('tmHdrReq').map((r) => r.id)).toEqual(['tmHdrReq_1', 'tmHdrReq_2']);
        expect(h.$('tmHdrReq_2').querySelector('[data-field="name"]').getAttribute('aria-label')).toBe('Request header 2 name');
        h.$('tmHdrReq_1').querySelector('.tm-kv-remove').click();
        h.$('tmHdrReq_1').querySelector('.tm-kv-remove').click();
        expect(h.rows('tmHdrReq')).toEqual([]);
        expect(h.editor.collect().rule.headersMod.request).toEqual([]);
    });

    test('the query add button says "Add parameter"', () => {
        h = mount();
        h.editor.open({});
        expect(h.$('tmQpAddAdd').textContent).toBe('Add parameter');
        expect(h.root().getElementById('tmQpAdd').id).toBe('tmQpAdd'); // the JSON view keeps its id
        expect(h.$('tmQpRemoveAdd').textContent).toBe('Add parameter');
    });

    test('a header name used twice in a map is a problem on the second row', () => {
        h = mount();
        h.editor.open({});
        h.click('tmResHeadersAdd');
        h.typeRow('tmResHeaders', 2, { name: 'content-type', value: 'text/plain' });
        const { problems } = h.editor.collect();
        expect(problems).toHaveLength(1);
        expect(problems[0].fieldId).toBe('tmResHeaders_2');
        expect(problems[0].message).toMatch(/^Response headers: "content-type" is listed twice/);
    });
});

describe('PER-64 JSON toggle', () => {
    test('rows -> JSON shows the same data; editing it and switching back rebuilds the rows', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        h.$('tmHdrReqJson').checked = true;
        h.$('tmHdrReqJson').dispatchEvent(new Event('change', { bubbles: true }));
        expect(h.$('tmHdrReq').hidden).toBe(false);
        expect(h.$('tmHdrReqRows').hidden).toBe(true);
        expect(JSON.parse(h.$('tmHdrReq').value)).toEqual(headersRule().headersMod.request);

        h.$('tmHdrReq').value = '[{"op":"set","name":"X-New","value":"v"}]';
        h.$('tmHdrReq').dispatchEvent(new Event('input', { bubbles: true }));
        expect(h.editor.collect().rule.headersMod.request).toEqual([{ op: 'set', name: 'X-New', value: 'v' }]); // JSON is live

        h.$('tmHdrReqJson').checked = false;
        h.$('tmHdrReqJson').dispatchEvent(new Event('change', { bubbles: true }));
        expect(h.$('tmHdrReq').hidden).toBe(true);
        expect(h.rows('tmHdrReq').map((r) => [r.op, r.name, r.value])).toEqual([['set', 'X-New', 'v']]);
    });

    test('invalid JSON blocks the switch back, says why, and keeps the JSON view', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        h.set('tmHdrReq', '[{"op":'); // opens the JSON view
        h.$('tmHdrReqJson').checked = false;
        h.$('tmHdrReqJson').dispatchEvent(new Event('change', { bubbles: true }));
        expect(h.$('tmHdrReqJson').checked).toBe(true);
        expect(h.$('tmHdrReq').hidden).toBe(false);
        expect(h.$('tmHdrReqMsg').hidden).toBe(false);
        expect(h.$('tmHdrReqMsg').textContent).toMatch(/^Fix the JSON before switching back to rows: invalid JSON/);
        expect(h.$('tmHdrReq').getAttribute('aria-invalid')).toBe('true');
        expect(h.$('tmHdrReq').getAttribute('aria-describedby')).toContain('tmHdrReqMsg');
        // fixing it answers the message
        h.set('tmHdrReq', '[]');
        expect(h.$('tmHdrReqMsg').hidden).toBe(true);
        expect(h.$('tmHdrReq').hasAttribute('aria-invalid')).toBe(false);
    });

    test('JSON the rows cannot hold (an unknown op, a non-object item) also blocks the switch', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        h.set('tmHdrReq', '[{"op":"append","name":"X","value":"1"}]');
        h.$('tmHdrReqJson').checked = false;
        h.$('tmHdrReqJson').dispatchEvent(new Event('change', { bubbles: true }));
        expect(h.$('tmHdrReqJson').checked).toBe(true);
        expect(h.$('tmHdrReqMsg').textContent).toMatch(/cannot show this JSON: every "op" must be "set" or "remove"/);

        h.set('tmHdrReq', '["x"]');
        h.$('tmHdrReqJson').checked = false;
        h.$('tmHdrReqJson').dispatchEvent(new Event('change', { bubbles: true }));
        expect(h.$('tmHdrReqMsg').textContent).toMatch(/every item must be an object/);
    });

    test('a stored value the rows cannot show opens in the JSON view, untouched', () => {
        h = mount();
        const rule = headersRule({ headersMod: { request: [{ op: 'append', name: 'X', value: '1' }], response: [] } });
        h.editor.open({ rule });
        expect(h.$('tmHdrReqJson').checked).toBe(true);
        expect(h.$('tmHdrReq').hidden).toBe(false);
        expect(h.editor.collect().rule.headersMod.request).toEqual([{ op: 'append', name: 'X', value: '1' }]);
    });

    test('JSON typed in the match-headers view is collected, and bad JSON is a problem on that field', () => {
        h = mount();
        h.editor.open({});
        h.set('tmMatchHeaders', '{"x-env": "dev"}');
        expect(h.editor.collect().rule.match.headers).toEqual({ 'x-env': 'dev' });
        h.set('tmMatchHeaders', '{"x-env": ');
        const { problems } = h.editor.collect();
        expect(problems.map((p) => p.fieldId)).toEqual(['tmMatchHeaders']);
        expect(problems[0].message).toMatch(/^Match Request Headers: invalid JSON/);
    });

    test('toggling the view is not an edit: the form stays clean', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        h.$('tmHdrReqJson').checked = true;
        h.$('tmHdrReqJson').dispatchEvent(new Event('change', { bubbles: true }));
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(h.editor.isOpen()).toBe(false); // a clean form closes at once
    });

    test('a template that carries header ops fills the rows', () => {
        h = mount();
        h.editor.open({});
        h.set('tmTemplate', 'corsUnblock');
        const rows = h.rows('tmHdrRes');
        expect(rows.length).toBeGreaterThan(0);
        expect(h.editor.collect().rule.headersMod.response.length).toBe(rows.filter((r) => r.name).length);
    });
});

describe('picking a template after another one', () => {
    const ids = window.SpliceTapTemplates.listTemplates().map((t) => t.id);

    /** The whole form, hidden fields too, and the rule it makes. */
    const state = () => {
        const values = {};
        h.root().querySelectorAll('input, select, textarea').forEach((el) => {
            if (el.id && el.id !== 'tmTemplate') values[el.id] = el.type === 'checkbox' ? el.checked : el.value;
        });
        const rule = { ...h.editor.collect().rule };
        delete rule.id;
        delete rule.created;
        return { values, rule, rows: Object.keys(KV_FIELDS).map((key) => h.rows(key)) };
    };
    const pick = (...picked) => {
        h.editor.open({});
        for (const id of picked) h.set('tmTemplate', id);
        return state();
    };

    test.each(ids)('%s is the same whichever template was picked before it', (id) => {
        h = mount();
        const alone = pick(id);
        for (const first of ids) expect({ first, ...pick(first, id) }).toEqual({ first, ...alone });
        expect(pick('corsUnblock', 'graphqlMock', 'modifyRequestBody', id)).toEqual(alone);
    });

    test('it takes back only what the first one filled: the rest of the form is kept', () => {
        h = mount();
        h.editor.open({});
        h.set('tmName', 'Mine');
        h.set('tmGraphql', 'getOrders');
        h.set('tmDelay', '250');
        h.set('tmTemplate', 'graphqlMock');
        expect(h.$('tmGraphql').value).toBe('getUsers');
        h.set('tmPageDomains', 'a.test');
        h.set('tmTemplate', 'patchResponse');

        const { rule } = h.editor.collect();
        expect(rule.name).toBe('Mine');
        expect(rule.match.graphql).toEqual({ operationName: 'getOrders' }); // typed before any template
        expect(rule.match.pageDomains).toEqual(['a.test']);
        expect(rule.response.delay).toBe(250);
        expect(rule.response.patch).toEqual({ data: null });
    });

    test('a header list goes back to its rows, or to the JSON it was left as', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        const before = h.rows('tmHdrRes');
        h.set('tmTemplate', 'corsUnblock');
        h.set('tmTemplate', 'customUserAgent');
        expect(h.rows('tmHdrRes')).toEqual(before);

        h.editor.open({});
        h.set('tmType', 'headers');
        h.set('tmHdrRes', '[{"op": "set"'); // JSON view, not finished
        h.set('tmTemplate', 'corsUnblock');
        expect(h.$('tmHdrResJson').checked).toBe(false);
        h.set('tmTemplate', 'customUserAgent');
        expect(h.$('tmHdrResJson').checked).toBe(true);
        expect(h.$('tmHdrRes').value).toBe('[{"op": "set"');
    });

    test('nothing is carried over to the next rule opened', () => {
        h = mount();
        pick('corsUnblock');
        h.editor.open({ rule: headersRule() });
        const before = h.rows('tmHdrRes');
        h.set('tmTemplate', 'customUserAgent');
        expect(h.rows('tmHdrRes')).toEqual(before);
    });

    test('it still works on a restored draft', async () => {
        let draft = null;
        h = mount({
            handlers: {
                saveEditorDraft: (m) => { draft = JSON.parse(JSON.stringify(m.draft)); return { success: true }; },
                getEditorDraft: () => ({ success: true, draft })
            }
        });
        h.editor.open({});
        await flush();
        h.set('tmTemplate', 'corsUnblock');
        window.dispatchEvent(new window.Event('pagehide')); // hands the draft over at once
        await flush();
        expect(draft).not.toBeNull();
        h.mountPoint.remove(); // the page reloads: this editor is gone, its draft is not
        const kept = draft;
        h = mount({ handlers: { getEditorDraft: () => ({ success: true, draft: kept }) } });
        h.editor.open({});
        await flush();
        h.click('tmDraftRestore');
        expect(h.editor.collect().rule.headersMod.response).toHaveLength(3);
        h.set('tmTemplate', 'customUserAgent');
        expect(h.editor.collect().rule.headersMod.response).toEqual([]);
    });
});

describe('PER-64 errors land on the row', () => {
    test.each([
        ['Request header #2: "op" must be "set" or "remove"', 'tmHdrReq_2'],
        ['Response header #3: header name is required', 'tmHdrRes_3'],
        ['Added parameter #2: "key" is required', 'tmQpAdd_2']
    ])('%s -> %s', (message, field) => {
        expect(fieldForError(message, { type: 'headers' })).toBe(field);
    });

    test('header-map messages name the row by the header they quote', () => {
        const rule = { type: 'mock', response: { headers: { 'X-Ok': '1', 'bad name': 'v' } }, match: { headers: { a: '1', 'also bad': 'x' } } };
        expect(fieldForError('Response headers: "bad name" is not a valid header name', rule)).toBe('tmResHeaders_2');
        expect(fieldForError('Match request headers: "also bad" is not a valid header name', rule)).toBe('tmMatchHeaders_2');
        expect(fieldForError('Response headers: the value for "X-Ok" cannot contain line breaks', rule)).toBe('tmResHeaders_1');
        expect(fieldForError('Response headers: "zzz" is not a valid header name', rule)).toBe('tmResHeaders'); // not in the rule: the list
    });

    test('a failed save focuses the row the message is about, marks it and describes it', () => {
        h = mount();
        h.editor.open({ rule: headersRule({ headersMod: { request: [{ op: 'set', name: 'X-A', value: '1' }, { op: 'set', name: 'bad name', value: '2' }], response: [] } }) });
        h.editor.showProblems([{ message: 'Request header #2: "bad name" is not a valid header name', fieldId: 'tmHdrReq_2' }]);
        const control = h.$('tmHdrReq_2').querySelector('select');
        expect(control.getAttribute('aria-invalid')).toBe('true');
        expect(control.getAttribute('aria-describedby')).toContain('tmHdrReq_2Err');
        expect(h.$('tmHdrReq_2Err').textContent).toMatch(/bad name/);
        expect(h.$('tmHdrReq_2').nextElementSibling).toBe(h.$('tmHdrReq_2Err'));
        expect(h.$('tmHdrReq_1').querySelector('select').hasAttribute('aria-invalid')).toBe(false);
        expect(h.root().activeElement).toBe(control);
    });

    test('touching the list answers its errors', () => {
        h = mount();
        h.editor.open({ rule: headersRule() });
        h.editor.showProblems([{ message: 'Request header #2: x', fieldId: 'tmHdrReq_2' }]);
        h.typeRow('tmHdrReq', 1, { name: 'X-Z' });
        expect(h.$('tmHdrReq_2Err')).toBeNull();
        expect(h.root().querySelector('#tmHdrReqField [aria-invalid]')).toBeNull();
    });

    test('with blank rows skipped, the schema\'s entry number still lands on the screen row', async () => {
        h = mount({});
        h.editor.open({});
        fillBasics('headers');
        h.click('tmHdrResAdd');
        h.click('tmHdrResAdd');
        h.typeRow('tmHdrRes', 2, { name: 'bad name', value: 'v' }); // row 1 is blank, so this is entry #1
        const { rule } = h.editor.collect();
        expect(rule.headersMod.response).toEqual([{ op: 'set', name: 'bad name', value: 'v' }]);
        expect(fieldForError('Response header #1: "bad name" is not a valid header name', rule)).toBe('tmHdrRes_1');
        // save() maps it through the rows; exercised here via the real schema + Save path in the e2e file
    });

    test('a hidden list is never marked (its type is not showing)', () => {
        h = mount();
        h.editor.open({});
        h.editor.showProblems([{ message: 'x', fieldId: 'tmHdrReq_1' }]);
        expect(h.root().querySelector('[aria-invalid="true"]')).toBeNull();
    });
});

describe('PER-64 a real Save maps schema messages onto screen rows', () => {
    test('with a blank row first, entry #1 is marked on screen row 2 and takes focus', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('headers');
        h.click('tmHdrResAdd');
        h.click('tmHdrResAdd');
        h.typeRow('tmHdrRes', 2, { name: 'bad name', value: 'v' });
        await h.editor.save();
        const control = h.$('tmHdrRes_2').querySelector('select');
        expect(control.getAttribute('aria-invalid')).toBe('true');
        expect(h.$('tmHdrRes_2Err').textContent).toMatch(/bad name/);
        expect(h.root().activeElement).toBe(control);
        expect(h.sent.filter((m) => m.type === 'saveRule')).toHaveLength(0);
    });

    test('a duplicate header name in a map is marked on the second row by Save', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('mock');
        h.click('tmResHeadersAdd');
        h.typeRow('tmResHeaders', 2, { name: 'CONTENT-TYPE', value: 'x' });
        await h.editor.save();
        expect(h.$('tmResHeaders_2').querySelector('input').getAttribute('aria-invalid')).toBe('true');
    });
});

describe('PER-64 drafts keep the lists', () => {
    test('captured rows come back as rows; a draft left in the JSON view comes back there', async () => {
        const store = {};
        h = mount({ handlers: {
            saveEditorDraft: (m) => { store.draft = m.draft; return { success: true }; },
            getEditorDraft: () => ({ success: true, draft: store.draft || null }),
            clearEditorDraft: () => ({ success: true })
        } });
        h.editor.open({});
        h.set('tmType', 'headers');
        h.click('tmHdrResAdd');
        h.typeRow('tmHdrRes', 1, { name: 'X-D', value: '9' });
        h.set('tmHdrReq', '[{"op":"set","name":"J","value":"1"}]'); // JSON view
        window.dispatchEvent(new Event('pagehide')); // flush the draft now
        await flush();
        expect(JSON.parse(store.draft.values.tmHdrRes)).toEqual([{ op: 'set', name: 'X-D', value: '9' }]);
        expect(store.draft.values.tmHdrReqJson).toBe(true);

        h.editor.close();
        h.editor.open({});
        await new Promise((r) => setTimeout(r, 100));
        h.click('tmDraftRestore');
        expect(h.rows('tmHdrRes').map((r) => [r.op, r.name, r.value])).toEqual([['set', 'X-D', '9']]);
        expect(h.$('tmHdrResJson').checked).toBe(false);
        expect(h.$('tmHdrReqJson').checked).toBe(true);
        expect(h.editor.collect().rule.headersMod.request).toEqual([{ op: 'set', name: 'J', value: '1' }]);
    });
});

describe('PER-64 the lists are labelled', () => {
    test('each list is a labelled group with a JSON toggle, an Add button and a labelled JSON view', () => {
        h = mount();
        h.editor.open({});
        for (const key of Object.keys(KV_FIELDS)) {
            const field = h.$(key + 'Field');
            expect(field.getAttribute('role')).toBe('group');
            expect(h.$(field.getAttribute('aria-labelledby')).textContent).toBe(KV_FIELDS[key].title);
            expect(h.$(key + 'Json').closest('label').textContent.trim()).toBe('JSON');
            expect(h.$(key + 'Add').getAttribute('aria-labelledby')).toBe(`${key}Add ${key}Label`);
            expect(h.$(key).getAttribute('aria-label')).toMatch(/ as JSON$/);
        }
    });

    test('the Add button and toggle show with their list\'s rule type only', () => {
        h = mount();
        h.editor.open({});
        expect(h.$('tmResHeadersJson').offsetParent).not.toBeNull();
        expect(h.$('tmHdrReqJson').offsetParent).toBeNull();
        h.set('tmType', 'headers');
        expect(h.$('tmHdrReqJson').offsetParent).not.toBeNull();
        expect(h.$('tmResHeadersJson').offsetParent).toBeNull();
        h.set('tmType', 'queryparams');
        expect(h.$('tmQpRemoveJson').offsetParent).not.toBeNull();
    });
});

// ---- PER-61 -------------------------------------------------------------------

describe('PER-61 wholeSiteScope', () => {
    test.each([
        ['*', null],
        ['*example.com*', 'example.com'],
        ['*example.com/*', 'example.com'],
        ['*localhost:3000/*', 'localhost:3000'],
        ['*localhost*', 'localhost'],
        ['https://example.com/*', 'example.com'],
        ['http://localhost:3000/*', 'localhost:3000'],
        ['*://api.example.com/*', 'api.example.com'],
        ['https://*.example.com/*', '*.example.com']
    ])('%s answers a whole site (%s)', (pattern, host) => {
        expect(wholeSiteScope(pattern)).toEqual({ host });
    });

    test.each([
        ['*/api/*'], ['*api/*'], ['*login*'], ['https://example.com/api/*'], ['https://example.com/'],
        ['/^https:\\/\\/example\\.com\\/.*$/'], ['*example.com/api*'], [''], [undefined]
    ])('%s is narrower than a site', (pattern) => {
        expect(wholeSiteScope(pattern)).toBeNull();
    });
});

describe('PER-61 the Save guard', () => {
    // Save ignores untrusted clicks (S-1), so the guard is reached through the controller's save().
    function trustedSave() {
        h.editor.save();
        return flush();
    }
    const saved = () => h.sent.filter((m) => m.type === 'saveRule');

    test('a mock on a whole host is held with a warning; the same Save again keeps it', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('mock', '*example.com/*');
        await trustedSave();
        expect(saved()).toHaveLength(0);
        const warn = h.$('tmWholeSite');
        expect(warn.hidden).toBe(false);
        expect(warn.getAttribute('role')).toBe('alert');
        expect(warn.textContent).toBe('This rule answers every request on example.com. Narrow the URL pattern, or press Save again to keep it.');
        expect(h.$('tmUrl').getAttribute('aria-describedby')).toContain('tmWholeSite');
        expect(h.root().activeElement).toBe(h.$('tmUrl'));

        await trustedSave();
        expect(saved()).toHaveLength(1);
        expect(saved()[0].rule.match.url).toBe('*example.com/*');
    });

    test('a block on * says "every site"', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('block', '*');
        await trustedSave();
        expect(h.$('tmWholeSite').textContent).toBe('This rule answers every request on every site. Narrow the URL pattern, or press Save again to keep it.');
        expect(saved()).toHaveLength(0);
    });

    test('editing the pattern resets the warning, and a changed whole-site pattern warns again', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('mock', 'https://example.com/*');
        await trustedSave();
        expect(h.$('tmWholeSite').hidden).toBe(false);
        h.set('tmUrl', 'https://example.org/*');
        expect(h.$('tmWholeSite').hidden).toBe(true);
        expect(h.$('tmUrl').getAttribute('aria-describedby')).not.toContain('tmWholeSite');
        await trustedSave(); // a different whole-site pattern: held again
        expect(saved()).toHaveLength(0);
        expect(h.$('tmWholeSite').textContent).toContain('example.org');
        h.set('tmUrl', 'https://example.org/api/*');
        await trustedSave(); // narrowed: saves with no warning
        expect(saved()).toHaveLength(1);
    });

    test('only mock and block are guarded', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('delay', '*example.com/*');
        await trustedSave();
        expect(saved()).toHaveLength(1);
    });

    test('a rule with other problems shows those first, not the warning', async () => {
        h = mount();
        h.editor.open({});
        h.set('tmType', 'mock');
        h.set('tmUrl', '*'); // no name
        await trustedSave();
        expect(h.$('tmWholeSite').hidden).toBe(true);
        expect(h.$('tmError').textContent).toMatch(/Rule name/);
    });

    test('opening the editor again starts without the warning', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('mock', '*');
        await trustedSave();
        h.editor.close();
        h.editor.open({});
        expect(h.$('tmWholeSite').hidden).toBe(true);
        fillBasics('mock', '*');
        await trustedSave();
        expect(saved()).toHaveLength(0); // asked again, not carried over
    });

    // RB-2: the schema's pattern warnings use the same once-only hold.
    test('RB-2: a regex that spells non-ASCII text is held once with the schema\'s warning; Save again keeps it', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('delay', '/wiki\\/São_Paulo/');
        await trustedSave();
        expect(saved()).toHaveLength(0);
        const warn = h.$('tmWholeSite');
        expect(warn.hidden).toBe(false);
        expect(warn.textContent).toMatch(/^URL pattern: this \/regex\/ spells non-ASCII text.*"ã" is %C3%A3\..* Press Save again to keep it\.$/);
        expect(h.$('tmUrl').getAttribute('aria-describedby')).toContain('tmWholeSite');
        await trustedSave();
        expect(saved()).toHaveLength(1);
        expect(saved()[0].rule.match.url).toBe('/wiki\\/São_Paulo/');
    });

    test('RB-2: the encoded spelling saves with no warning', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('delay', '/wiki\\/S%C3%A3o_Paulo/');
        await trustedSave();
        expect(saved()).toHaveLength(1); // saved at the first Save: nothing held
    });
});

// ---- RD-2 the body as typed ------------------------------------------------------

describe('RD-2 a JSON body keeps the text as typed', () => {
    // chrome.storage sorts an object's keys; the text typed is what is served.
    const TYPED = '{\n  "zebra": 1,\n  "apple": 2,\n  "mango": 3\n}';
    const saved = () => h.sent.filter((m) => m.type === 'saveRule').map((m) => m.rule);
    async function save() {
        h.editor.save();
        await flush();
    }

    test('saving a JSON body stores the text typed beside the parsed body', async () => {
        h = mount();
        h.editor.open({});
        fillBasics('mock');
        h.set('tmBody', '  ' + TYPED + '\n');
        await save();
        expect(saved()).toHaveLength(1);
        expect(saved()[0].response.body).toEqual({ zebra: 1, apple: 2, mango: 3 });
        expect(saved()[0].response.bodyText).toBe(TYPED);
    });

    test('reopening shows the text as written, not the stored object\'s sorted keys', () => {
        h = mount();
        h.editor.open({ rule: mockRule({ response: { ...mockRule().response, body: { apple: 2, mango: 3, zebra: 1 }, bodyText: TYPED } }) });
        expect(h.$('tmBody').value).toBe(TYPED);
    });

    test('a rule saved before bodyText opens pretty-printed, and saving it keeps that text', async () => {
        const rule = mockRule({ response: { ...mockRule().response, body: { b: 1, a: 2 } } });
        h = mount({ rules: [rule] }); // Save checks the rule still exists
        h.editor.open({ rule });
        expect(h.$('tmBody').value).toBe('{\n  "b": 1,\n  "a": 2\n}');
        await save();
        expect(saved()[0].response.bodyText).toBe('{\n  "b": 1,\n  "a": 2\n}');
    });

    test.each([
        ['a text body', (x) => x.set('tmBody', 'hello')],
        ['patch mode', (x) => { x.set('tmMode', 'patch'); x.set('tmPatch', '{"a":1}'); }],
        ['code mode', (x) => { x.set('tmMode', 'code'); x.set('tmCode', 'return { body: {} };'); }]
    ])('%s drops the text the rule had', async (label, change) => {
        const rule = mockRule({ response: { ...mockRule().response, body: { a: 1 }, bodyText: '{"a":1}' } });
        h = mount({ rules: [rule] });
        h.editor.open({ rule });
        change(h);
        await save();
        expect(saved()).toHaveLength(1);
        expect(saved()[0].response).not.toHaveProperty('bodyText');
    });
});

// ---- Group field --------------------------------------------------------------

describe('B3-GROUPS the Group select', () => {
    const groups = [{ id: 'g1', name: 'Checkout', enabled: true }, { id: 'g2', name: 'Admin', enabled: false }];
    const optionsOf = () => Array.from(h.$('tmGroup').options).map((o) => [o.value, o.textContent]);

    test('lists "No group" and the groups getRules returns', async () => {
        h = mount({ groups });
        h.editor.open({});
        await flush();
        expect(optionsOf()).toEqual([['', 'No group'], ['g1', 'Checkout'], ['g2', 'Admin (off)']]);
        expect(h.$('tmGroup').value).toBe('');
        expect(h.root().querySelector('label[for="tmGroup"]').textContent).toBe('Group');
        expect(h.$('tmGroup').getAttribute('aria-describedby')).toBe('tmGroupHint');
    });

    test('picking a group writes groupId; No group omits it', async () => {
        h = mount({ groups });
        h.editor.open({});
        await flush();
        expect(h.editor.collect().rule).not.toHaveProperty('groupId');
        h.set('tmGroup', 'g1');
        expect(h.editor.collect().rule.groupId).toBe('g1');
        h.set('tmGroup', '');
        expect(h.editor.collect().rule).not.toHaveProperty('groupId');
    });

    test('an existing rule opens on its group, and moving it to No group drops the id', async () => {
        h = mount({ groups });
        h.editor.open({ rule: mockRule({ groupId: 'g2' }) });
        await flush();
        expect(h.$('tmGroup').value).toBe('g2');
        expect(h.editor.collect().rule.groupId).toBe('g2');
        h.set('tmGroup', '');
        expect(h.editor.collect().rule).not.toHaveProperty('groupId');
    });

    test('an unknown groupId counts as ungrouped once the groups are known', async () => {
        h = mount({ groups });
        h.editor.open({ rule: mockRule({ groupId: 'gone' }) });
        await flush();
        expect(h.$('tmGroup').value).toBe('');
        expect(h.editor.collect().rule).not.toHaveProperty('groupId');
    });

    test('before the groups arrive, or when the background has none to give, the rule\'s own group is kept', async () => {
        h = mount({ groups: undefined });
        h.editor.open({ rule: mockRule({ groupId: 'g1' }) });
        expect(optionsOf()).toEqual([['', 'No group'], ['g1', 'Current group']]);
        expect(h.editor.collect().rule.groupId).toBe('g1');
        await flush();
        expect(h.editor.collect().rule.groupId).toBe('g1');
    });

    test('a "Group id" schema message is tied to the select', () => {
        expect(fieldForError('Group id must be 1 to 64 characters, without control characters', { type: 'mock' })).toBe('tmGroup');
    });

    test('a saved rule carries the group id to the background', async () => {
        h = mount({ groups });
        h.editor.open({});
        await flush();
        fillBasics('mock', '*/api/x/*');
        h.set('tmGroup', 'g1');
        h.editor.save();
        await flush();
        const [save] = h.sent.filter((m) => m.type === 'saveRule');
        expect(save.rule.groupId).toBe('g1');
    });
});

// ---- PER-65 Versions ----------------------------------------------------------

describe('PER-65 describeVersionDiff', () => {
    test('names what differs, ignoring runtime-only fields', () => {
        const now = mockRule();
        const old = mockRule({ name: 'Old name', hitCount: 99, lastTested: 'x', response: { ...now.response, statusCode: 404 } });
        expect(describeVersionDiff(old, now)).toBe('Differs: name, status code');
        expect(describeVersionDiff(mockRule({ hitCount: 7 }), now)).toBe('Same as the current version');
    });

    test('caps the list at three and counts the rest', () => {
        const now = mockRule();
        const old = mockRule({
            name: 'a', enabled: false, groupId: 'g', match: { url: '*/x/*', method: 'POST' },
            response: { ...now.response, body: 'z' }
        });
        // BUG-10: enabled and groupId are live state that Restore keeps, so they are not listed.
        expect(describeVersionDiff(old, now)).toBe('Differs: name, method, URL pattern and 1 more');
    });

    test('BUG-10: a version that differs only in on/off state or group is the same as the current one', () => {
        const now = mockRule();
        expect(describeVersionDiff(mockRule({ enabled: false }), now)).toBe('Same as the current version');
        expect(describeVersionDiff(mockRule({ groupId: 'g' }), now)).toBe('Same as the current version');
        expect(diffAreas(mockRule({ enabled: false, groupId: 'g' }), now)).toEqual([]);
    });

    test('key order inside objects is not a difference', () => {
        const a = mockRule({ response: { statusCode: 200, headers: { A: '1', B: '2' }, body: { x: 1, y: 2 }, delay: 0, mode: 'static', statusText: 'OK' } });
        const b = mockRule({ response: { mode: 'static', delay: 0, body: { y: 2, x: 1 }, headers: { B: '2', A: '1' }, statusCode: 200, statusText: 'OK' } });
        expect(describeVersionDiff(a, b)).toBe('Same as the current version');
    });
});

describe('PER-65 the Versions disclosure', () => {
    const when1 = '2026-03-02T10:00:00.000Z';
    const when2 = '2026-03-01T09:00:00.000Z';
    const history = (current) => [
        { savedAt: when1, rule: { ...current, name: 'Previous' } },
        { savedAt: when2, rule: { ...current, match: { ...current.match, url: '*/older/*' } } }
    ];
    const openVersions = async () => {
        h.$('tmVersions').open = true;
        h.$('tmVersions').dispatchEvent(new Event('toggle'));
        await flush();
    };
    const historyCalls = () => h.sent.filter((m) => m.type === 'getRuleHistory');

    test('not offered for a new rule; offered, closed and unread, for an existing one', () => {
        h = mount();
        h.editor.open({});
        expect(h.$('tmVersions').hidden).toBe(true);
        h.editor.open({ rule: mockRule() });
        expect(h.$('tmVersions').hidden).toBe(false);
        expect(h.$('tmVersions').open).toBe(false);
        expect(h.$('tmVersionsSummary').textContent).toBe('Versions');
        expect(historyCalls()).toHaveLength(0); // read only when opened
    });

    test('opening it asks getRuleHistory for this rule and lists time, a one-line summary and Restore', async () => {
        const rule = mockRule();
        h = mount({ handlers: { getRuleHistory: () => ({ success: true, versions: history(rule) }) } });
        h.editor.open({ rule });
        await openVersions();
        expect(historyCalls()[0]).toEqual({ type: 'getRuleHistory', ruleId: 'm1' });
        const items = Array.from(h.$('tmVersionsList').children);
        expect(items).toHaveLength(2);
        expect(items[0].querySelector('time').getAttribute('datetime')).toBe(when1);
        expect(items[0].querySelector('.tm-version-diff').textContent).toBe('Differs: name');
        expect(items[1].querySelector('.tm-version-diff').textContent).toBe('Differs: URL pattern');
        const button = items[0].querySelector('button');
        expect(button.textContent).toBe('Restore');
        expect(button.getAttribute('aria-label')).toMatch(/^Restore the version from /);
        expect(h.$('tmVersionsStatus').textContent).toBe('2 earlier versions.');
    });

    test('no history says so; a failed read says that instead of an empty list', async () => {
        h = mount({ handlers: { getRuleHistory: () => ({ success: true, versions: [] }) } });
        h.editor.open({ rule: mockRule() });
        await openVersions();
        expect(h.$('tmVersionsStatus').textContent).toMatch(/^No earlier versions yet/);
        h.cleanup();

        h = mount({ handlers: { getRuleHistory: () => ({ success: false, error: 'Unknown message type: getRuleHistory' }) } });
        h.editor.open({ rule: mockRule() });
        await openVersions();
        expect(h.$('tmVersionsStatus').textContent).toBe('Versions could not be loaded: Unknown message type: getRuleHistory');
        expect(h.$('tmVersionsList').children).toHaveLength(0);
    });

    test('Restore sends restoreRuleVersion and reloads the form with the returned rule', async () => {
        const rule = mockRule();
        const restored = mockRule({ name: 'Previous', response: { ...rule.response, statusCode: 418 } });
        h = mount({ handlers: {
            getRuleHistory: () => ({ success: true, versions: history(rule) }),
            restoreRuleVersion: () => ({ success: true, rule: restored })
        } });
        h.editor.open({ rule });
        await openVersions();
        h.$('tmVersionsList').querySelector('button').click();
        await flush();
        expect(h.sent.find((m) => m.type === 'restoreRuleVersion')).toEqual({ type: 'restoreRuleVersion', ruleId: 'm1', savedAt: when1 });
        expect(h.$('tmName').value).toBe('Previous');
        expect(h.$('tmStatus').value).toBe('418');
        expect(h.editor.collect().rule.name).toBe('Previous');
        expect(h.editor.isOpen()).toBe(true);
        expect(h.$('tmVersions').open).toBe(true);
        expect(h.$('tmVersionsStatus').textContent).toMatch(/^Restored the version from /);
        expect(historyCalls().length).toBeGreaterThanOrEqual(2); // the list is read again
        expect(h.root().activeElement).toBe(h.$('tmVersionsSummary'));
    });

    test('with unsaved edits, the first press asks; the second goes ahead', async () => {
        const rule = mockRule();
        h = mount({ handlers: {
            getRuleHistory: () => ({ success: true, versions: history(rule) }),
            restoreRuleVersion: () => ({ success: true, rule: mockRule({ name: 'Previous' }) })
        } });
        h.editor.open({ rule });
        h.set('tmName', 'My unsaved edit');
        await openVersions();
        const button = h.$('tmVersionsList').querySelector('button');
        button.click();
        await flush();
        expect(h.sent.some((m) => m.type === 'restoreRuleVersion')).toBe(false);
        expect(button.textContent).toBe('Discard my edits and restore');
        expect(h.$('tmVersionsStatus').textContent).toMatch(/replaces the changes you have made/);
        expect(h.$('tmName').value).toBe('My unsaved edit');
        button.click();
        await flush();
        expect(h.$('tmName').value).toBe('Previous');
    });

    test('a refused restore says why and leaves the form alone', async () => {
        const rule = mockRule();
        h = mount({ handlers: {
            getRuleHistory: () => ({ success: true, versions: history(rule) }),
            restoreRuleVersion: () => ({ success: false, error: 'That version is no longer kept.' })
        } });
        h.editor.open({ rule });
        await openVersions();
        const button = h.$('tmVersionsList').querySelector('button');
        button.click();
        await flush();
        expect(h.$('tmVersionsStatus').textContent).toBe('Could not restore that version: That version is no longer kept.');
        expect(button.disabled).toBe(false);
        expect(h.$('tmName').value).toBe('Mock');
    });

    test('a restore makes the form clean again (Escape closes at once)', async () => {
        const rule = mockRule();
        h = mount({ handlers: {
            getRuleHistory: () => ({ success: true, versions: history(rule) }),
            restoreRuleVersion: () => ({ success: true, rule: mockRule({ name: 'Previous' }) })
        } });
        h.editor.open({ rule });
        h.set('tmName', 'dirty');
        await openVersions();
        const button = h.$('tmVersionsList').querySelector('button');
        button.click(); // asks
        button.click(); // goes ahead
        await flush();
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(h.editor.isOpen()).toBe(false);
    });

    test('opening another rule resets the disclosure', async () => {
        const rule = mockRule();
        h = mount({ handlers: { getRuleHistory: () => ({ success: true, versions: history(rule) }) } });
        h.editor.open({ rule });
        await openVersions();
        h.editor.open({ rule: mockRule({ id: 'm2' }) });
        expect(h.$('tmVersions').open).toBe(false);
        expect(h.$('tmVersionsList').children).toHaveLength(0);
    });
});
