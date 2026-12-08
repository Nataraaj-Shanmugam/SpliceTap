/**
 * P6-6: the HAR importer (src/importers/har.js). A HAR becomes mocks the way
 * the DevTools panel's "Mock selected" makes them: one per method and URL,
 * the last response winning; status, Content-Type and body only (base64
 * decoded when it is text); fetch and XHR unless every type is asked for;
 * credentials never copied and URLs redacted; over 1 MiB, non-text and
 * body-less entries skipped with the reason; at most 500 rules; all in one
 * new group named after the file, switched off.
 */

const har = require('../src/importers/har.js');
const panel = require('../devtools/panel-helpers.js');
const helpers = require('../popup/popup-helpers.js');
const schema = require('../src/rule-schema.js');

let clock = Date.parse('2026-12-01T10:00:00Z');
function entry({
    url = 'https://app.test/api/users', method = 'GET', type = 'fetch', status = 200, statusText = 'OK',
    mime = 'application/json', text = '{"ok":true}', noText = false, encoding, size, headers = [], started
} = {}) {
    clock += 1000;
    const content = { size: size === undefined ? (typeof text === 'string' ? text.length : 0) : size, mimeType: mime };
    if (!noText) content.text = text; // a HAR saved without content has no text at all
    if (encoding) content.encoding = encoding;
    const e = {
        startedDateTime: new Date(started === undefined ? clock : started).toISOString(),
        request: { method, url, headers: [{ name: 'Authorization', value: 'Bearer req-secret' }, { name: 'Cookie', value: 'sid=req-cookie' }] },
        response: {
            status, statusText,
            headers: [{ name: 'Content-Type', value: mime }, { name: 'Set-Cookie', value: 'sid=resp-cookie' },
                { name: 'Proxy-Authorization', value: 'Basic proxy-secret' }, ...headers],
            content
        }
    };
    if (type !== null) e._resourceType = type;
    return e;
}
const harOf = (...entries) => ({ log: { version: '1.2', creator: { name: 'WebInspector' }, entries } });
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

describe('detect', () => {
    test('a HAR has log.entries with requests', () => {
        expect(har.detect(harOf(entry()))).toBe(true);
        expect(har.detect(harOf())).toBe(true);
        expect(har.detect({ log: { entries: [{ nope: 1 }] } })).toBe(false);
        expect(har.detect({ rules: [] })).toBe(false);
        expect(har.detect([])).toBe(false);
        expect(har.detect(null)).toBe(false);
        expect(har.detect('{"log":{}}')).toBe(false);
    });

    test('the popup helpers list it as "HAR", and a SpliceTap export is never taken for one', () => {
        const scope = { SpliceTapImporters: { har } };
        expect(helpers.availableImporters(scope).map((e) => [e.id, e.label])).toEqual([['har', 'HAR']]);
        expect(helpers.looksNative(harOf(entry()))).toBe(false);
    });
});

describe('convert', () => {
    test('one mock per method and URL, the last response winning, in a new group named after the file, switched off', () => {
        const result = har.convert(harOf(
            entry({ url: 'https://app.test/api/users?page=1', text: '{"page":1}' }),
            entry({ url: 'https://app.test/api/orders', method: 'POST', status: 201, statusText: 'Created', text: '{"id":7}' }),
            entry({ url: 'https://app.test/api/users?page=2', text: '{"page":2}' })
        ), { fileName: 'C:\\Users\\me\\Downloads\\checkout.har' });

        expect(result.groups).toEqual([{ id: expect.any(String), name: 'checkout.har', enabled: false }]);
        expect(result.newGroup).toBe(true);
        expect(result.rules).toHaveLength(2);
        const users = result.rules.find((r) => r.match.url === '*/api/users*');
        expect(users).toMatchObject({
            type: 'mock', enabled: true, groupId: result.groups[0].id,
            match: { method: 'GET', url: '*/api/users*' },
            response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { page: 2 }, mode: 'static', bodyText: '{"page":2}' }
        });
        const orders = result.rules.find((r) => r.match.method === 'POST');
        expect(orders.response).toMatchObject({ statusCode: 201, statusText: 'Created', body: { id: 7 } });
        // The report counts requests: three in, three converted (one superseded).
        expect(result).toMatchObject({ total: 3, converted: 3, unit: 'request', skipped: [] });
        expect(result.warnings.map((w) => w.message)).toEqual([
            '1 earlier response to the same method and URL was left out: the last one is the mock.',
            'The 2 mocks are in a new group, "checkout.har", switched off: switch the group on to use them.'
        ]);
        for (const rule of result.rules) expect(schema.validateRule(rule).valid).toBe(true);
    });

    test('"last" is by start time, and an equal time goes to the later entry', () => {
        const late = entry({ url: 'https://app.test/api/a', text: '{"v":"late"}', started: Date.parse('2026-12-01T12:00:00Z') });
        const early = entry({ url: 'https://app.test/api/a', text: '{"v":"early"}', started: Date.parse('2026-12-01T09:00:00Z') });
        expect(har.convert(harOf(late, early)).rules[0].response.body).toEqual({ v: 'late' });
        const t = Date.parse('2026-12-01T09:00:00Z');
        const first = entry({ url: 'https://app.test/api/b', text: '{"v":"first"}', started: t });
        const second = entry({ url: 'https://app.test/api/b', text: '{"v":"second"}', started: t });
        expect(har.convert(harOf(first, second)).rules[0].response.body).toEqual({ v: 'second' });
    });

    test('a base64 body is decoded when it is text, with its charset', () => {
        const result = har.convert(harOf(
            entry({ url: 'https://app.test/api/u', text: b64('{"name":"Zoë"}'), encoding: 'base64', mime: 'application/json; charset=utf-8' }),
            entry({ url: 'https://app.test/api/t', text: b64('plain words'), encoding: 'base64', mime: 'text/plain' })
        ));
        expect(result.rules.map((r) => r.response.body)).toEqual([{ name: 'Zoë' }, 'plain words']);
    });

    test('credentials never reach a rule: only status, Content-Type and body are copied', () => {
        const result = har.convert(harOf(entry({ headers: [{ name: 'X-Trace', value: 'trace-1' }] })));
        const json = JSON.stringify(result.rules);
        for (const secret of ['req-secret', 'req-cookie', 'resp-cookie', 'proxy-secret', 'trace-1', 'Authorization', 'Cookie']) {
            expect(json).not.toContain(secret);
        }
        expect(result.rules[0].response.headers).toEqual({ 'Content-Type': 'application/json' });
    });

    test('URLs are redacted: a token in the path becomes a wildcard, the query is never in the pattern or the report', () => {
        const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
        const result = har.convert(harOf(
            entry({ url: `https://app.test/api/reset/${token}/confirm?access_token=qsecret` }),
            entry({ url: `https://app.test/img/${token}?sig=qsig`, type: 'image', mime: 'image/png', text: 'AAAA', encoding: 'base64' })
        ));
        expect(result.rules[0].match.url).toBe('*/api/reset/*/confirm*');
        const all = JSON.stringify(result);
        expect(all).not.toContain(token);
        expect(all).not.toContain('qsecret');
        expect(all).not.toContain('qsig');
        expect(result.skipped[0].name).toMatch(/^GET https:\/\/app\.test\/img\/\[redacted\]/);
    });

    test('fetch and XHR only by default; the other entries are skipped with the reason', () => {
        const result = har.convert(harOf(
            entry({ url: 'https://app.test/api/x', type: 'xhr' }),
            entry({ url: 'https://app.test/app.js', type: 'script', mime: 'text/javascript', text: 'void 0' }),
            entry({ url: 'https://app.test/', type: 'document', mime: 'text/html', text: '<p>hi</p>' }),
            entry({ url: 'https://app.test/api/untyped', type: null })
        ));
        expect(result.rules.map((r) => r.match.url)).toEqual(['*/api/x*']);
        expect(result.skipped).toEqual([
            { name: 'GET https://app.test/app.js', reason: 'Not a fetch or XHR call (tick "Include every request type" to mock it anyway)' },
            { name: 'GET https://app.test/', reason: expect.stringMatching(/^Not a fetch or XHR call/) },
            { name: 'GET https://app.test/api/untyped', reason: expect.stringMatching(/^Not a fetch or XHR call/) }
        ]);
    });

    test('includeAll takes every request type (a HAR from another tool has no _resourceType)', () => {
        const result = har.convert(harOf(
            entry({ url: 'https://app.test/app.js', type: 'script', mime: 'text/javascript', text: 'void 0' }),
            entry({ url: 'https://app.test/api/untyped', type: null })
        ), { includeAll: true });
        expect(result.rules.map((r) => [r.match.url, r.response.body])).toEqual([['*/api/untyped*', { ok: true }], ['*/app.js*', 'void 0']]);
        expect(result.skipped).toEqual([]);
    });

    test('a body over 1 MiB, one that is not text, one the file left out, and a status a mock cannot serve are skipped, each with its reason', () => {
        const big = 'x'.repeat(1024 * 1024 + 1);
        const huge = 'y'.repeat(3 * 1024 * 1024);
        const result = har.convert(harOf(
            entry({ url: 'https://app.test/api/big', mime: 'text/plain', text: big }),
            entry({ url: 'https://app.test/api/huge', mime: 'text/plain', text: b64(huge), encoding: 'base64' }),
            entry({ url: 'https://app.test/api/pdf', mime: 'application/pdf', text: 'JVBERi0=', encoding: 'base64' }),
            entry({ url: 'https://app.test/api/gone', noText: true, size: 120 }),
            entry({ url: 'https://app.test/api/failed', status: 0, text: '' }),
            entry({ url: 'https://app.test/api/info', status: 101, text: '' }),
            entry({ url: 'https://app.test/api/empty', noText: true, size: 0 })
        ));
        expect(result.skipped).toEqual([
            { name: 'GET https://app.test/api/big', reason: 'Its response body is over 1 MiB' },
            { name: 'GET https://app.test/api/huge', reason: 'Its response body is over 1 MiB' },
            { name: 'GET https://app.test/api/pdf', reason: 'Its response body is not text' },
            { name: 'GET https://app.test/api/gone', reason: 'The file does not include its response body (save the HAR "with content")' },
            { name: 'GET https://app.test/api/failed', reason: 'It has no response status a mock can serve (200 to 599)' },
            { name: 'GET https://app.test/api/info', reason: 'It has no response status a mock can serve (200 to 599)' }
        ]);
        // An empty body that was empty is a mock of an empty response.
        expect(result.rules.map((r) => [r.match.url, r.response.body])).toEqual([['*/api/empty*', '']]);
    });

    test('the import stops at 500 rules; the rest are skipped with that reason', () => {
        const entries = Array.from({ length: 503 }, (_, i) => entry({ url: `https://app.test/api/item${i}` }));
        // A later response for a URL already taken still replaces it.
        entries.push(entry({ url: 'https://app.test/api/item0', text: '{"latest":true}' }));
        const result = har.convert(harOf(...entries));
        expect(result.rules).toHaveLength(500);
        expect(result.skipped.map((s) => s.name)).toEqual(['GET https://app.test/api/item500', 'GET https://app.test/api/item501', 'GET https://app.test/api/item502']);
        expect(new Set(result.skipped.map((s) => s.reason))).toEqual(new Set(['The import stops at 500 rules']));
        expect(result.rules.find((r) => r.match.url === '*/api/item0*').response.body).toEqual({ latest: true });
    });

    test('a group name is the file\'s name, trimmed to 60 characters; without one it is dated', () => {
        expect(har.groupNameFor('/tmp/a/b/session.har')).toBe('session.har');
        const long = 'n'.repeat(80) + '.har';
        expect(har.groupNameFor(long)).toHaveLength(60);
        expect(har.groupNameFor(long).endsWith('…')).toBe(true);
        expect(har.groupNameFor('', Date.parse('2026-12-01T10:05:00'))).toBe('HAR import 2026-12-01 10:05');
        expect(har.groupNameFor('bad\u0007name.har')).toBe('bad name.har');
    });

    test('nothing usable: no rules and no group', () => {
        const result = har.convert(harOf(entry({ type: 'image', mime: 'image/png', text: 'AAAA', encoding: 'base64' })));
        expect(result.rules).toEqual([]);
        expect(result.groups).toEqual([]);
        expect(result.skipped).toHaveLength(1);
    });

    test('not a HAR, or a malformed entry, is reported rather than thrown', () => {
        expect(har.convert({ rules: [] }).skipped).toEqual([{ name: 'HAR file', reason: expect.stringMatching(/not a HAR file/) }]);
        const result = har.convert({ log: { entries: [entry(), null, 'x', { request: 5 }] } });
        expect(result.rules).toHaveLength(1);
        expect(result.skipped.map((s) => s.name)).toEqual(['Entry 2', 'Entry 3', 'Entry 4']);
    });
});

describe('count, preview and the action label', () => {
    const file = harOf(
        entry({ url: 'https://app.test/api/a' }),
        entry({ url: 'https://app.test/api/b' }),
        entry({ url: 'https://app.test/logo.svg', type: 'image', mime: 'image/svg+xml', text: '<svg/>' })
    );

    test('count is the mocks convert makes, and follows includeAll', () => {
        expect(har.count(file)).toBe(2);
        expect(har.count(file, { includeAll: true })).toBe(3);
        expect(helpers.countImportable({ id: 'har', importer: har }, file, { includeAll: true })).toBe(3);
    });

    test('the preview says how many mocks, the group, that it starts off, and that skips are reported', () => {
        expect(har.preview(file, { fileName: 'shop.har' })).toBe('This is a HAR file with 3 requests. SpliceTap makes 2 mocks, one per method and URL, '
            + 'in a new group "shop.har" that starts switched off; 1 request is skipped, and the report says why.');
        expect(har.preview(harOf(entry({ type: 'script', mime: 'text/javascript', text: '1' })), { fileName: 'x.har' }))
            .toBe('This is a HAR file with 1 request, but none can become a mock (only fetch and XHR calls are used unless "Include every request type" is ticked).');
        expect(har.actionLabel(1)).toBe('Import 1 mock from the HAR');
        expect(har.actionLabel(14)).toBe('Import 14 mocks from the HAR');
    });
});

describe('popup helpers for a conversion counted in requests', () => {
    test('normalizeConversion keeps newGroup, total, converted and unit; others are unchanged', () => {
        const out = helpers.normalizeConversion(har.convert(harOf(entry()), { fileName: 'a.har' }));
        expect(out).toMatchObject({ newGroup: true, total: 1, converted: 1, unit: 'request' });
        expect(helpers.normalizeConversion({ rules: [], skipped: [], warnings: [] })).toEqual({ rules: [], skipped: [], warnings: [], groups: [] });
        expect(helpers.normalizeConversion({ rules: [], groups: [{}, {}], newGroup: true }).newGroup).toBeUndefined();
    });

    test('importSummary names the unit', () => {
        expect(helpers.importSummary({ added: 14, total: 120, converted: 20, tool: 'HAR', unit: 'request', notConverted: 100, groupsAdded: 1 }))
            .toBe('Converted 20 of 120 HAR requests, imported 14, added 1 group, skipped 100 (100 not converted)');
        expect(helpers.importSummary({ added: 2, total: 3, tool: 'ModHeader', notConverted: 1 }))
            .toBe('Converted 2 of 3 ModHeader rules, imported 2, skipped 1 (1 not converted)');
    });
});

describe('panel helpers: the options the HAR importer uses leave DevTools\' results as they were', () => {
    const item = (over) => ({ entry: entry(over), body: { text: (over && over.text) || '{"ok":true}' } });

    test('without them, planBulkMocks answers exactly as before', () => {
        const plan = panel.planBulkMocks([item({ type: 'script' }), item({})]);
        expect(Object.keys(plan)).toEqual(['rules', 'skipped', 'duplicates']);
        expect(plan.skipped.notPageCall).toBe(1);
    });

    test('anyResourceType, max and itemized', () => {
        const items = [item({ url: 'https://a.test/x.js', type: 'script' }), item({ url: 'https://a.test/api/1' }), item({ url: 'https://a.test/api/2' })];
        const plan = panel.planBulkMocks(items, { anyResourceType: true, max: 2, itemized: true });
        expect(plan.rules).toHaveLength(2);
        expect(plan.overLimit).toBe(1);
        expect(plan.skippedItems).toEqual([{ index: 2, code: 'overLimit', reason: 'The import stops at 2 rules' }]);
        expect(panel.actionsFor(entry({ type: 'script' }), { anyResourceType: true })).toMatchObject({ mock: true, delay: true });
        // A status a mock cannot serve is still that, not "not a fetch call".
        expect(panel.ruleDraft(entry({ type: 'script', status: 0 }), 'mock', { anyResourceType: true }).code).toBe('noStatus');
    });
});
