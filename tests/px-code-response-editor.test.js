/** @jest-environment jsdom */
/**
 * P6-1 in the editor: in code mode, "Code receives" chooses between the
 * request and the request and the real response. The code field's hint and
 * placeholder name the `response` argument when it is chosen; only that
 * choice is stored (absent means the request). Mounted for real under jsdom,
 * as tests/feat-editor.test.js does; axe and focus are in the e2e file.
 */

require('../src/templates');
const { create, fieldForError, describeVersionDiff, diffAreas } = require('../src/rule-editor');
const schema = require('../src/rule-schema');

function mount({ settings = { allowCodeResponses: true } } = {}) {
    window.chrome = {
        runtime: {
            lastError: null,
            sendMessage: jest.fn(async (message) => {
                if (message.type === 'getRules') return { success: true, rules: [], settings };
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
    const $ = (id) => mountPoint.firstChild.shadowRoot.getElementById(id);
    return {
        editor, $,
        set(id, value) {
            const el = $(id);
            el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        },
        isShown: (id) => $(id).classList.contains('tm-visible'),
        cleanup() { editor.close(); mountPoint.remove(); }
    };
}

let h;
afterEach(() => { if (h) h.cleanup(); h = null; });
const settle = () => new Promise((r) => setTimeout(r, 0));

const codeRule = (response = {}) => ({
    id: 'c1', name: 'Code', enabled: true, type: 'mock',
    match: { url: '*/api/*', method: '*' },
    response: { statusCode: 200, statusText: 'OK', headers: {}, delay: 0, mode: 'code', code: 'return response.json;', ...response },
    hitCount: 0, created: '2026-01-01T00:00:00.000Z'
});

async function open(rule) {
    h = mount();
    h.editor.open(rule ? { rule } : {});
    await settle();
}

const REQUEST_HINT = 'Body of an async function. request has url, method, headers, body, json. Return a body or {status, headers, body}.';
const RESPONSE_HINT = 'Body of an async function. request has url, method, headers, body, json; response, the real response, has url, status, statusText, headers, body, json. '
    + 'Return a new body, or {status, headers, body} to change only those; undefined leaves the real response as it is.';

describe('P6-1: the "Code receives" control', () => {
    test('a labelled select with the two choices, described by its hint', async () => {
        await open();
        const select = h.$('tmCodeInput');
        expect(select.tagName).toBe('SELECT');
        expect(h.$('tmCodeInputField').querySelector('label[for="tmCodeInput"]').textContent).toBe('Code receives');
        expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
            ['request', 'the request'], ['response', 'the request and the real response']
        ]);
        expect(select.value).toBe('request');
        expect(select.getAttribute('aria-describedby').split(' ')).toContain('tmCodeInputHint');
        expect(h.$('tmCodeInputHint').textContent).toMatch(/not text, is larger than 1 MiB, or has not ended within 30 s \(an event stream never ends\) is passed through unchanged/);
        expect(h.$('tmCodeInputHint').textContent).toMatch(/Try a URL .* has no real response/);
    });

    test('shown in code mode only, on mock rules only', async () => {
        await open();
        expect(h.isShown('tmCodeInputField')).toBe(false);
        h.set('tmMode', 'code');
        expect(h.isShown('tmCodeInputField')).toBe(true);
        h.set('tmMode', 'patch');
        expect(h.isShown('tmCodeInputField')).toBe(false);
        h.set('tmMode', 'code');
        h.set('tmType', 'block');
        expect(h.isShown('tmCodeInputField')).toBe(false);
    });

    test('the hint and placeholder show the response argument when it is chosen, and go back', async () => {
        await open();
        h.set('tmMode', 'code');
        expect(h.$('tmCodeHint').textContent).toBe(REQUEST_HINT);
        expect(h.$('tmCode').placeholder).toBe('return { status: 200, body: { id: 1 } };');
        h.set('tmCodeInput', 'response');
        expect(h.$('tmCodeHint').textContent).toBe(RESPONSE_HINT);
        expect(Array.from(h.$('tmCodeHint').querySelectorAll('code')).map((c) => c.textContent)).toEqual(['request', 'response']);
        expect(h.$('tmCode').placeholder).toBe('return { ...response.json, patched: true };');
        // Still described by the same hint, which now says it.
        expect(h.$('tmCode').getAttribute('aria-describedby').split(' ')).toContain('tmCodeHint');
        h.set('tmCodeInput', 'request');
        expect(h.$('tmCodeHint').textContent).toBe(REQUEST_HINT);
        expect(h.$('tmCodeHint').querySelector('code').textContent).toBe('request');
    });
});

describe('P6-1: what the form stores', () => {
    const fill = () => {
        h.set('tmName', 'Real');
        h.set('tmUrl', '*/api/x*');
        h.set('tmMode', 'code');
        h.set('tmCode', 'return { ...response.json, n: 1 };');
    };

    test('"the request and the real response" stores codeInput "response", valid for the schema', async () => {
        await open();
        fill();
        h.set('tmCodeInput', 'response');
        const { rule, problems } = h.editor.collect();
        expect(problems).toEqual([]);
        expect(rule.response).toMatchObject({ mode: 'code', codeInput: 'response', code: 'return { ...response.json, n: 1 };' });
        expect(schema.validateRule(rule)).toEqual({ valid: true, errors: [] });
    });

    test('"the request" stores no field, as rules had before', async () => {
        await open();
        fill();
        expect('codeInput' in h.editor.collect().rule.response).toBe(false);
    });

    test('a stored rule shows its input, and an unchanged edit gives the same rule back', async () => {
        const stored = codeRule({ codeInput: 'response' });
        await open(stored);
        expect(h.$('tmCodeInput').value).toBe('response');
        expect(h.$('tmCodeHint').textContent).toBe(RESPONSE_HINT);
        expect(h.editor.collect().rule).toEqual(stored);
    });

    test('a stored rule without the field opens on "the request" and keeps having none', async () => {
        const stored = codeRule();
        await open(stored);
        expect(h.$('tmCodeInput').value).toBe('request');
        expect(h.editor.collect().rule).toEqual(stored);
    });

    test('switching back to the request, or away from code mode, drops it', async () => {
        await open(codeRule({ codeInput: 'response' }));
        h.set('tmCodeInput', 'request');
        expect('codeInput' in h.editor.collect().rule.response).toBe(false);
        h.set('tmCodeInput', 'response');
        h.set('tmMode', 'static');
        h.set('tmBody', '{"a":1}');
        expect('codeInput' in h.editor.collect().rule.response).toBe(false);
        h.set('tmMode', 'patch');
        h.set('tmPatch', '{"a":1}');
        expect('codeInput' in h.editor.collect().rule.response).toBe(false);
    });
});

describe('P6-1: errors and versions', () => {
    test('a "Code input" message lands on the control; "Code response" messages still land on the code', () => {
        const rule = codeRule({ codeInput: 'real' });
        const verdict = schema.validateRule(rule);
        expect(verdict.errors.map((m) => fieldForError(m, rule))).toEqual(['tmCodeInput']);
        expect(fieldForError('Code input only applies to a response in code mode, not static mode. Remove it, or switch the response to "code".', rule)).toBe('tmCodeInput');
        expect(fieldForError('Code response needs code: 1 to 20000 characters of JavaScript, written as the body of an async function.', rule)).toBe('tmCode');
    });

    test('the versions list names a changed input; absent and "request" are the same', () => {
        expect(diffAreas(codeRule(), codeRule({ codeInput: 'response' }))).toEqual(['code input']);
        expect(diffAreas(codeRule(), codeRule({ codeInput: 'request' }))).toEqual([]);
        expect(describeVersionDiff(codeRule({ codeInput: 'response' }), codeRule())).toBe('Differs: code input');
    });
});
