/**
 * P6-2: the DevTools panel's All requests view — the pure half
 * (devtools/panel-helpers.js): a HAR entry from chrome.devtools.network as a
 * row, as a rule draft (Mock, Patch, Block, Delay) with credentials left out,
 * the URL redacted and base64 bodies decoded, and as part of a bulk mock
 * (one rule per method and URL, the latest response, most specific first).
 * Plus the P6-3 inputs: what "Why not matched?" sends, and the log entry that
 * says a rule handled the request.
 *
 * The view itself is covered by tests/e2e/px-devtools-requests.e2e.test.js.
 */

const helpers = require('../devtools/panel-helpers');
const RuleSchema = require('../src/rule-schema');
const { redactUrl } = require('../src/redact');

const STARTED = '2026-12-08T10:00:00.000Z';
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

/** A HAR entry shaped as Chrome's onRequestFinished / getHAR hand it over. */
function harEntry({ method = 'GET', url = 'https://api.test/api/users?page=2', status = 200, statusText = 'OK',
    type = 'fetch', contentType = 'application/json', requestHeaders = [], responseHeaders, postData,
    started = STARTED, time = 42, size = 120 } = {}) {
    return {
        startedDateTime: started,
        time,
        _resourceType: type,
        request: { method, url, headers: requestHeaders, ...(postData ? { postData } : {}) },
        response: {
            status,
            statusText,
            headers: responseHeaders || (contentType ? [{ name: 'Content-Type', value: contentType }] : []),
            content: { size, mimeType: (contentType || '').split(';')[0] },
            _transferSize: size + 100
        }
    };
}

const SECRETS = {
    requestHeaders: [
        { name: 'Authorization', value: 'Bearer request-secret' },
        { name: 'Proxy-Authorization', value: 'Basic proxy-secret' },
        { name: 'Cookie', value: 'sid=cookie-secret' },
        { name: 'Accept', value: 'application/json' }
    ],
    responseHeaders: [
        { name: 'Content-Type', value: 'application/json; charset=utf-8' },
        { name: 'Set-Cookie', value: 'sid=set-cookie-secret; HttpOnly' },
        { name: 'Authorization', value: 'Bearer response-secret' },
        { name: 'X-Trace', value: 'trace-1' }
    ]
};

describe('P6-2: a HAR entry as a row', () => {
    test('method, status, type, the redacted URL, size and time', () => {
        const row = helpers.rowFromHarEntry(harEntry({
            method: 'post', url: 'https://api.test/api/items?token=abc&page=1', status: 201, statusText: 'Created', type: 'xhr', time: 12.6
        }));
        expect(row).toMatchObject({
            method: 'POST', status: 201, statusText: 'Created', harType: 'xhr', resourceType: 'fetch-xhr',
            url: 'https://api.test/api/items?token=abc&page=1',
            shownUrl: redactUrl('https://api.test/api/items?token=abc&page=1'),
            size: 220, time: 12.6, started: Date.parse(STARTED)
        });
        expect(row.shownUrl).not.toContain('abc');
    });

    test.each([
        ['fetch', 'fetch-xhr'], ['xhr', 'fetch-xhr'], ['eventsource', 'fetch-xhr'], ['script', 'script'],
        ['stylesheet', 'stylesheet'], ['image', 'image'], ['document', 'document'], ['font', 'font'],
        ['media', 'media'], ['websocket', 'websocket'], ['ping', 'ping'], ['preflight', 'other'],
        ['manifest', 'other'], [undefined, 'other']
    ])('Chrome\'s resource type %s is SpliceTap\'s %s', (type, expected) => {
        expect(helpers.resourceTypeOf({ _resourceType: type })).toBe(expected);
    });

    test('a failed request has status 0; sizes and times format as the Network panel writes them', () => {
        expect(helpers.rowFromHarEntry(harEntry({ status: 0 })).status).toBe(0);
        expect(helpers.formatSize(999)).toBe('999 B');
        expect(helpers.formatSize(1234)).toBe('1.2 kB');
        expect(helpers.formatSize(2500000)).toBe('2.5 MB');
        expect(helpers.formatSize(-1)).toBe('');
        expect(helpers.formatDuration(42.4)).toBe('42 ms');
        expect(helpers.formatDuration(1534)).toBe('1.53 s');
        expect(helpers.formatDuration(-1)).toBe('');
    });

    test('one request reads the same from getHAR and from onRequestFinished', () => {
        const a = harEntry();
        const b = JSON.parse(JSON.stringify(a));
        expect(helpers.entryIdentity(a)).toBe(helpers.entryIdentity(b));
        expect(helpers.entryIdentity(a)).not.toBe(helpers.entryIdentity(harEntry({ started: '2026-12-08T10:00:01.000Z' })));
    });
});

describe('P6-2: the body getContent() hands back', () => {
    test('text as it is', () => {
        expect(helpers.decodeContent('{"a":1}', '', 'application/json')).toEqual({ text: '{"a":1}' });
    });

    test('base64 decoded when the content type is text, with its charset', () => {
        expect(helpers.decodeContent(b64('{"name":"café"}'), 'base64', 'application/json')).toEqual({ text: '{"name":"café"}' });
        expect(helpers.decodeContent(b64('<p>ü</p>'), 'base64', 'text/html; charset=utf-8')).toEqual({ text: '<p>ü</p>' });
        const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString('base64'); // "café" in ISO-8859-1
        expect(helpers.decodeContent(latin1, 'base64', 'text/plain; charset=iso-8859-1')).toEqual({ text: 'café' });
        expect(helpers.decodeContent(b64('x'), 'base64', 'text/plain; charset=no-such-charset')).toEqual({ text: 'x' });
        expect(helpers.decodeContent(b64('<svg/>'), 'base64', 'image/svg+xml')).toEqual({ text: '<svg/>' });
    });

    test('base64 of a body that is not text is not decoded', () => {
        expect(helpers.decodeContent('iVBORwABAgM=', 'base64', 'image/png')).toEqual({ binary: true });
        expect(helpers.decodeContent('AAEC', 'base64', 'application/octet-stream')).toEqual({ binary: true });
        expect(helpers.decodeContent('AAEC', 'base64', '')).toEqual({ binary: true });
        expect(helpers.decodeContent('text DevTools decoded', '', 'image/png')).toEqual({ binary: true });
    });

    test('no content: an empty body, unless the response had bytes DevTools did not keep', () => {
        expect(helpers.decodeContent(null, '', 'application/json')).toEqual({ text: '' });
        expect(helpers.decodeContent(undefined, '', 'application/json', 0)).toEqual({ text: '' });
        expect(helpers.decodeContent('', '', 'application/json', 12)).toEqual({ text: '' });
        expect(helpers.decodeContent(null, '', 'application/json', 12)).toEqual({ unreadable: true });
        expect(helpers.decodeContent(null, 'base64', 'image/png', 40)).toEqual({ unreadable: true });
    });

    test('no body is an empty text', () => {
        expect(helpers.decodeContent(null, '', 'application/json')).toEqual({ text: '' });
        expect(helpers.decodeContent('', 'base64', 'image/png')).toEqual({ text: '' });
    });
});

describe('P6-2: the URL pattern a rule gets', () => {
    test.each([
        ['https://api.test/api/users?page=2', '*/api/users*'],
        ['https://api.test/api/users/42', '*/api/users/42*'],
        ['http://localhost:3000/v1/items#frag', '*/v1/items*'],
        // a token-shaped path segment: the secret stays out, the rule still matches
        ['https://api.test/files/a1b2c3d4e5f6g7h8i9j0k1l2m3n4/download', '*/files/*/download*'],
        ['https://api.test/s;jsessionid=ABC123/x', '*/s;jsessionid=*/x*'],
        // a root path would be every request everywhere: the host is named
        ['https://api.test/', '*://api.test/'],
        ['https://api.test:8443/?q=1', '*://api.test:8443/?*']
    ])('%s -> %s', (url, pattern) => {
        expect(helpers.patternFor(url)).toBe(pattern);
        expect(RuleSchema.validateUrlPattern ? RuleSchema.validateUrlPattern(pattern).isValid !== false : true).toBe(true);
    });

    test('a pattern never holds a redacted secret, and is cut to the schema\'s 500 characters', () => {
        const long = 'https://api.test/' + 'segment/'.repeat(120);
        const pattern = helpers.patternFor(long);
        expect(pattern.length).toBeLessThanOrEqual(500);
        expect(pattern.startsWith('*/segment/')).toBe(true);
        expect(pattern.endsWith('*')).toBe(true);
        expect(helpers.patternFor('https://a.test/x/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl')).toBe('*/x/*');
    });

    test('a GraphQL operation in the body, or in ?operationName=, is part of the match', () => {
        const post = harEntry({ method: 'POST', url: 'https://api.test/graphql', postData: { mimeType: 'application/json', text: '{"operationName":"GetUser","query":"query GetUser { me { id } }"}' } });
        expect(helpers.graphqlOperationOf(post)).toBe('GetUser');
        expect(helpers.graphqlOperationOf(harEntry({ url: 'https://api.test/graphql?operationName=ListItems&query=x' }))).toBe('ListItems');
        expect(helpers.graphqlOperationOf(harEntry({ method: 'POST', postData: { text: '[{"operationName":"A"}]' } }))).toBe('');
        expect(helpers.graphqlOperationOf(harEntry({ method: 'POST', postData: { text: 'not json' } }))).toBe('');
        expect(helpers.graphqlOperationOf(harEntry({ method: 'POST', postData: { text: '{"operationName":"bad name!"}' } }))).toBe('');
    });
});

describe('P6-2: a request as a rule draft', () => {
    const json = '{"zebra":1,"apple":{"n":2}}';

    test('Mock: status, content type and body, switched off, valid for the schema', () => {
        const draft = helpers.ruleDraft(harEntry({ status: 201, statusText: 'Created' }), 'mock', { body: { text: json }, now: 0 });
        expect(draft.ok).toBe(true);
        expect(draft.rule).toEqual({
            name: 'Mock */api/users*',
            enabled: false,
            type: 'mock',
            created: '1970-01-01T00:00:00.000Z',
            lastModified: '1970-01-01T00:00:00.000Z',
            match: { method: 'GET', url: '*/api/users*' },
            response: {
                statusCode: 201, statusText: 'Created',
                headers: { 'Content-Type': 'application/json' },
                body: { zebra: 1, apple: { n: 2 } },
                bodyText: json, // RD-2: the key order as it arrived
                delay: 0,
                mode: 'static'
            }
        });
        expect(draft.referenceBody).toBe(json);
        expect(RuleSchema.validateRule(draft.rule).errors).toEqual([]);
    });

    test('Mock of a text body keeps it as text; an id is kept when given', () => {
        const draft = helpers.ruleDraft(harEntry({ contentType: 'text/plain' }), 'mock', { id: 'r1', body: { text: 'hello' } });
        expect(draft.rule.id).toBe('r1');
        expect(draft.rule.response).toMatchObject({ body: 'hello', headers: { 'Content-Type': 'text/plain' } });
        expect(draft.rule.response.bodyText).toBeUndefined();
        expect(RuleSchema.validateRule(draft.rule).errors).toEqual([]);
    });

    test('Mock of a base64 JSON body: decoded first', () => {
        const entry = harEntry();
        const body = helpers.decodeContent(b64(json), 'base64', helpers.contentTypeOf(entry));
        const draft = helpers.ruleDraft(entry, 'mock', { body });
        expect(draft.rule.response.body).toEqual({ zebra: 1, apple: { n: 2 } });
    });

    test('never copies Authorization, Proxy-Authorization, Cookie or Set-Cookie, from the request or the response', () => {
        const entry = harEntry({ url: 'https://api.test/api/me?api_key=url-secret', ...SECRETS });
        for (const mode of ['mock', 'patch', 'block', 'delay']) {
            const draft = helpers.ruleDraft(entry, mode, { body: { text: '{"me":1}' } });
            expect(draft.ok).toBe(true);
            const text = JSON.stringify(draft.rule);
            for (const secret of ['request-secret', 'proxy-secret', 'cookie-secret', 'set-cookie-secret', 'response-secret', 'url-secret', 'trace-1']) {
                expect(text).not.toContain(secret);
            }
            expect(text).not.toMatch(/authorization|cookie/i);
            expect(RuleSchema.validateRule(draft.rule).errors).toEqual([]);
        }
        // the content type is still the response's own
        const mock = helpers.ruleDraft(entry, 'mock', { body: { text: '{"me":1}' } });
        expect(mock.rule.response.headers).toEqual({ 'Content-Type': 'application/json; charset=utf-8' });
    });

    test('the URL is redacted as captures are: a token in the path never reaches the rule', () => {
        const entry = harEntry({ url: 'https://api.test/users/A1b2C3d4E5f6G7h8I9j0K1l2M3/profile?token=t0k3n' });
        const draft = helpers.ruleDraft(entry, 'mock', { body: { text: '{}' } });
        expect(draft.rule.match.url).toBe('*/users/*/profile*');
        expect(JSON.stringify(draft.rule)).not.toMatch(/A1b2C3d4|t0k3n/);
    });

    test('Patch: only for a JSON object body; an empty patch against the live response', () => {
        const entry = harEntry();
        const draft = helpers.ruleDraft(entry, 'patch', { body: { text: json } });
        expect(draft.ok).toBe(true);
        expect(draft.rule).toMatchObject({
            name: 'Patch */api/users*', enabled: false, type: 'mock',
            response: { mode: 'patch', patch: {}, body: {}, statusCode: 200 }
        });
        expect(draft.referenceBody).toBe(json);
        expect(RuleSchema.validateRule(draft.rule).errors).toEqual([]);
        for (const text of ['[1,2]', '"x"', 'not json', '']) {
            expect(helpers.ruleDraft(entry, 'patch', { body: { text } })).toMatchObject({ ok: false, code: 'notJsonObject' });
        }
        expect(helpers.isJsonObjectText(json)).toBe(true);
    });

    test('Block: all requests, this resource type only, switched off', () => {
        const draft = helpers.ruleDraft(harEntry({ type: 'script', url: 'https://cdn.test/app.js' }), 'block');
        expect(draft.rule).toMatchObject({
            name: 'Block */app.js*', enabled: false, type: 'block', appliesTo: 'all',
            match: { method: 'GET', url: '*/app.js*', resourceTypes: ['script'] }
        });
        expect(RuleSchema.validateRule(draft.rule).errors).toEqual([]);
    });

    test('Delay: fetch, XHR and EventSource only, with the editor\'s default delay', () => {
        const draft = helpers.ruleDraft(harEntry({ method: 'DELETE' }), 'delay');
        expect(draft.rule).toMatchObject({ name: 'Delay DELETE */api/users*', type: 'delay', delayMs: 1000, enabled: false });
        expect(RuleSchema.validateRule(draft.rule).errors).toEqual([]);
        expect(helpers.ruleDraft(harEntry({ type: 'image' }), 'delay')).toMatchObject({ ok: false, code: 'notPageCall' });
    });

    test('a GraphQL request\'s mock names its operation', () => {
        const entry = harEntry({ method: 'POST', url: 'https://api.test/graphql', postData: { text: '{"operationName":"GetUser"}' } });
        const draft = helpers.ruleDraft(entry, 'mock', { body: { text: '{"data":{}}' } });
        expect(draft.rule.name).toBe('Mock POST */graphql* (GetUser)');
        expect(draft.rule.match).toEqual({ method: 'POST', url: '*/graphql*', graphql: { operationName: 'GetUser' } });
        expect(RuleSchema.validateRule(draft.rule).errors).toEqual([]);
    });

    test('what cannot be mocked says why', () => {
        expect(helpers.ruleDraft(harEntry(), 'mock', { body: { binary: true } })).toMatchObject({ ok: false, code: 'notText' });
        // A body DevTools never handed over is not an empty body.
        expect(helpers.ruleDraft(harEntry(), 'mock', { body: { unreadable: true } })).toMatchObject({ ok: false, code: 'unreadable' });
        expect(helpers.ruleDraft(harEntry(), 'patch', { body: { unreadable: true } })).toMatchObject({ ok: false, code: 'unreadable' });
        expect(helpers.ruleDraft(harEntry({ type: 'image' }), 'mock', { body: { text: '' } })).toMatchObject({ ok: false, code: 'notPageCall' });
        expect(helpers.ruleDraft(harEntry({ status: 0 }), 'mock', { body: { text: '' } })).toMatchObject({ ok: false, code: 'noStatus' });
        expect(helpers.ruleDraft(harEntry(), 'mock', { body: { text: 'x'.repeat(1024 * 1024 + 1) } })).toMatchObject({ ok: false, code: 'tooLarge' });
        expect(helpers.ruleDraft(harEntry(), 'redirect')).toMatchObject({ ok: false });
    });

    test('a 304 serves the cached body DevTools holds, as a 200', () => {
        const draft = helpers.ruleDraft(harEntry({ status: 304, statusText: 'Not Modified' }), 'mock', { body: { text: '{}' } });
        expect(draft.rule.response).toMatchObject({ statusCode: 200, statusText: 'OK' });
    });

    test('a long name is cut to the schema\'s 100 characters', () => {
        const draft = helpers.ruleDraft(harEntry({ url: 'https://a.test/' + 'p'.repeat(300) }), 'block');
        expect(draft.rule.name.length).toBe(100);
        expect(RuleSchema.validateRule(draft.rule).errors).toEqual([]);
    });

    test('which actions a row offers before its body is read', () => {
        expect(helpers.actionsFor(harEntry())).toEqual({ mock: true, patch: true, block: true, delay: true });
        expect(helpers.actionsFor(harEntry({ type: 'stylesheet' }))).toEqual({ mock: false, patch: false, block: true, delay: false });
        expect(helpers.actionsFor(harEntry({ status: 0 }))).toEqual({ mock: false, patch: false, block: true, delay: true });
        expect(helpers.actionsFor(harEntry({ status: 304 }))).toMatchObject({ mock: true });
    });
});

describe('P6-2: bulk mock', () => {
    const item = (over, text = '{"ok":true}') => ({ entry: harEntry(over), body: { text } });

    test('one mock per method and URL, from the latest response, in the group, switched on', () => {
        const plan = helpers.planBulkMocks([
            item({ url: 'https://api.test/api/users?page=1', started: '2026-12-08T10:00:00.000Z' }, '{"page":1}'),
            item({ url: 'https://api.test/api/users?page=2', started: '2026-12-08T10:00:05.000Z' }, '{"page":2}'),
            item({ url: 'https://api.test/api/users?page=0', started: '2026-12-08T09:59:00.000Z' }, '{"page":0}'),
            item({ method: 'POST', url: 'https://api.test/api/users' }, '{"created":true}')
        ], { groupId: 'g1' });
        expect(plan.rules).toHaveLength(2);
        expect(plan.duplicates).toBe(2);
        const get = plan.rules.find((r) => r.match.method === 'GET');
        expect(get).toMatchObject({ enabled: true, groupId: 'g1', match: { url: '*/api/users*' }, response: { body: { page: 2 } } });
        expect(get.id).toBeUndefined(); // the background mints ids
        const post = plan.rules.find((r) => r.match.method === 'POST');
        expect(post).toMatchObject({ enabled: true, groupId: 'g1', response: { body: { created: true } } });
        for (const rule of plan.rules) expect(RuleSchema.validateRule(rule).errors).toEqual([]);
    });

    test('GraphQL operations at one URL are separate mocks', () => {
        const gql = (op) => item({ method: 'POST', url: 'https://api.test/graphql', postData: { text: JSON.stringify({ operationName: op }) } });
        const plan = helpers.planBulkMocks([gql('A'), gql('B'), gql('A')]);
        expect(plan.rules.map((r) => r.match.graphql.operationName).sort()).toEqual(['A', 'B']);
        expect(plan.duplicates).toBe(1);
    });

    test('most specific path first, so a shorter path does not take a longer one\'s requests', () => {
        const plan = helpers.planBulkMocks([
            item({ url: 'https://api.test/api/items' }),
            item({ url: 'https://api.test/api/items/7/reviews' }),
            item({ url: 'https://api.test/api/items/7' })
        ]);
        expect(plan.rules.map((r) => r.match.url)).toEqual(['*/api/items/7/reviews*', '*/api/items/7*', '*/api/items*']);
    });

    test('skips bodies that are not text, and says how many and why', () => {
        const plan = helpers.planBulkMocks([
            item({}),
            { entry: harEntry({ url: 'https://api.test/logo', contentType: 'image/png' }), body: { binary: true } },
            { entry: harEntry({ url: 'https://api.test/blob' }), body: { binary: true } },
            item({ type: 'script', url: 'https://cdn.test/app.js' }),
            item({ status: 0, url: 'https://api.test/down' }),
            { entry: harEntry({ url: 'https://api.test/silent' }), body: { unreadable: true } },
            null
        ]);
        expect(plan.rules).toHaveLength(1);
        expect(plan.skipped).toEqual({ notText: 2, notPageCall: 1, noStatus: 1, tooLarge: 0, unreadable: 1 });
        expect(helpers.describeSkipped(plan.skipped))
            .toBe('5 skipped: 2 with a body that is not text, 1 not a fetch or XHR call, 1 with no status a mock can serve, 1 whose body DevTools did not hand over.');
        expect(helpers.describeSkipped({ notText: 0, notPageCall: 0, noStatus: 0, tooLarge: 0, unreadable: 0 })).toBe('');
    });

    test('ids only when asked for; the group is named for the local date and time', () => {
        const plan = helpers.planBulkMocks([item({})], { idFor: (i) => 'id' + i });
        expect(plan.rules[0].id).toBe('id0');
        expect(helpers.bulkGroupName(new Date(2026, 11, 8, 9, 5, 7))).toBe('DevTools mocks 2026-12-08 09:05:07');
        expect(RuleSchema.validateGroup({ id: 'g', name: helpers.bulkGroupName(new Date()), enabled: false })).toEqual({ valid: true, errors: [] });
    });

    test('nothing selected plans nothing', () => {
        expect(helpers.planBulkMocks([])).toEqual({ rules: [], skipped: { notText: 0, notPageCall: 0, noStatus: 0, tooLarge: 0, unreadable: 0 }, duplicates: 0 });
    });
});

describe('P6-3: what "Why not matched?" sends', () => {
    test('URL, method, headers as an object (repeats joined), body up to 64 KiB, page and resource type', () => {
        const entry = harEntry({
            method: 'post',
            requestHeaders: [
                { name: 'X-Tenant', value: 'blue' }, { name: 'Accept', value: 'a' }, { name: 'accept', value: 'b' },
                { name: ':authority', value: 'api.test' }, { name: 'Authorization', value: 'Bearer t' }
            ],
            postData: { mimeType: 'application/json', text: '{"q":1}' }
        });
        expect(helpers.requestFacts(entry, 'https://app.test/home')).toEqual({
            url: 'https://api.test/api/users?page=2',
            method: 'POST',
            headers: { 'x-tenant': 'blue', accept: 'a, b', authorization: 'Bearer t' },
            body: '{"q":1}',
            pageUrl: 'https://app.test/home',
            resourceType: 'fetch-xhr'
        });
    });

    test('a body over 64 KiB is left out, and says so; headers are kept within the background\'s bounds', () => {
        const many = Array.from({ length: 120 }, (_, i) => ({ name: 'h' + i, value: 'v' }));
        const facts = helpers.requestFacts(harEntry({
            requestHeaders: [...many, { name: 'big', value: 'x'.repeat(9000) }],
            postData: { text: 'é'.repeat(40000) } // 80,000 bytes
        }), 'chrome://newtab/');
        expect(facts.body).toBeUndefined();
        expect(facts.bodyLeftOut).toBe(true);
        expect(Object.keys(facts.headers)).toHaveLength(100);
        expect(facts.headers.big).toBeUndefined();
        expect(facts.pageUrl).toBeUndefined();
    });
});

describe('P6-3: the log entry that says a rule handled the request', () => {
    const started = Date.parse(STARTED);
    const log = (over) => ({ ts: started + 30, url: redactUrl('https://api.test/api/users?page=2'), method: 'GET', ruleId: 'r1', ruleName: 'Rule 1', ruleType: 'delay', ...over });

    test('same method and redacted URL, logged around the request', () => {
        const entry = harEntry({ url: 'https://api.test/api/users?page=2' });
        expect(helpers.findHandlingLogEntry(entry, [log({})])).toMatchObject({ ruleId: 'r1' });
        expect(helpers.findHandlingLogEntry(entry, [log({}), log({ ruleId: 'r2', ts: started + 50 })])).toMatchObject({ ruleId: 'r2' });
    });

    test('a token in the URL still matches the log, which stores it redacted', () => {
        const url = 'https://api.test/api/me?access_token=secret';
        expect(helpers.findHandlingLogEntry(harEntry({ url }), [log({ url: redactUrl(url) })])).toMatchObject({ ruleId: 'r1' });
    });

    test('another method, URL, time, a chaos failure or an entry with no rule is not it', () => {
        const entry = harEntry({ url: 'https://api.test/api/users?page=2' });
        expect(helpers.findHandlingLogEntry(entry, [log({ method: 'POST' })])).toBeNull();
        expect(helpers.findHandlingLogEntry(entry, [log({ url: 'https://api.test/api/users?page=3' })])).toBeNull();
        expect(helpers.findHandlingLogEntry(entry, [log({ ts: started - 60000 })])).toBeNull();
        expect(helpers.findHandlingLogEntry(entry, [log({ ts: started + 60000 })])).toBeNull();
        expect(helpers.findHandlingLogEntry(entry, [log({ kind: 'chaos' })])).toBeNull();
        expect(helpers.findHandlingLogEntry(entry, [log({ ruleId: null })])).toBeNull();
        expect(helpers.findHandlingLogEntry(entry, null)).toBeNull();
    });

    test('condition names as the view shows them', () => {
        expect(['url', 'method', 'headers', 'graphql', 'payload', 'pageDomains', 'callFilter', 'network', 'resourceTypes', 'other']
            .map(helpers.conditionLabel))
            .toEqual(['URL', 'Method', 'Header', 'GraphQL', 'Payload', 'Page domain', 'Call filter', 'Network-layer rule', 'Resource type', 'other']);
    });
});
