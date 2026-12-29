/**
 * Features 17 and 32: the readers of HAR, cURL, Postman and OpenAPI files.
 * YAML files are read by vendor/yaml in the browser tests
 * (tests/e2e/plan-manager.e2e.test.js).
 */
const matcher = require('../src/matcher');
const schema = require('../src/rule-schema');
const Setup = require('../src/setup');
const FromCalls = require('../src/from-calls');
const har = require('../src/importers/har');
const curl = require('../src/importers/curl');
const postman = require('../src/importers/postman');
const openapi = require('../src/importers/openapi');
const { check } = require('../scripts/json-schema');

const fine = (rules) => rules.map((r) => schema.validateRule(r)).filter((v) => !v.valid).flatMap((v) => v.errors);
const hit = (rule, url, method = 'GET', bodyText) => matcher.findMatchingRule([rule], { url, method, headers: {}, bodyText }) !== null;
const entry = (method, url, status, text, extra = {}, response = {}) => ({
    startedDateTime: '2026-01-01T00:00:00Z', time: 12, _resourceType: 'fetch', request: { method, url, headers: [{ name: 'Authorization', value: 'Bearer x' }] },
    response: { status, statusText: 'OK', headers: [{ name: 'content-type', value: 'application/json' }, { name: 'Set-Cookie', value: 'sid=1' }, { name: 'X-Total', value: '2' }, { name: 'date', value: 'today' }], content: { mimeType: 'application/json', size: (text || '').length, ...(text === undefined ? {} : { text }) }, ...response }, ...extra
});
const file = (...entries) => ({ log: { version: '1.2', entries } });

describe('HAR', () => {
    test('one rule per address and method; repeated calls become steps; sign-in stays out', () => {
        const json = file(
            entry('GET', 'https://api.shop.in/orders?b=2&a=1', 200, '{"state":"pending"}'), entry('GET', 'https://api.shop.in/orders?b=2&a=1', 200, '{"state":"pending"}'),
            entry('GET', 'https://api.shop.in/orders?b=2&a=1', 200, '{"id":12345678901234567890}'), entry('POST', 'https://api.shop.in/orders', 201, 'plain'),
            entry('GET', 'https://www.shop.in/app.js', 200, 'x', { _resourceType: 'script' })
        );
        expect(har.detect(json)).toEqual({ count: 5 });
        const { rules, warnings } = har.convert(json, { matcher });
        expect(fine(rules)).toEqual([]);
        expect(rules.map((r) => r.name)).toEqual(['GET /orders?b=2&a=1', 'POST /orders']);
        expect(rules[0].response.steps).toEqual({ list: [{ variant: 'a1', until: { kind: 'calls', n: 2 } }, { variant: 'a2', until: { kind: 'calls', n: 1 } }], end: 'stay' });
        expect(rules[0].response.variants[1].bodyText).toBe('{"id":12345678901234567890}');
        expect(rules[0].response.headers).toEqual({ 'content-type': 'application/json', 'X-Total': '2' });
        expect(JSON.stringify(rules)).not.toMatch(/Bearer|sid=1/);
        expect(hit(rules[0], 'https://api.shop.in/orders?a=1&b=2')).toBe(true);
        expect(hit(rules[0], 'https://api.shop.in/orders?a=1')).toBe(false);
        expect(hit(rules[0], 'https://api.shop.in/orders/7?a=1&b=2')).toBe(false);
        expect(warnings.map((w) => w.message).join()).toMatch(/1 of 5 calls were left out.*Sign-in headers/s);
    });
    test('hosts to choose from; bodies missing; bytes; GraphQL operations told apart; the same file again gives the same rules', () => {
        const gql = (name) => entry('POST', 'https://b.in/graphql', 200, `{"data":{"${name}":1}}`, { request: { method: 'POST', url: 'https://b.in/graphql', headers: [], postData: { text: `{"query":"query ${name} { a }"}` } } });
        const json = file(gql('GetA'), gql('GetB'), entry('GET', 'https://a.in/none', 200, undefined, {}, { content: { mimeType: 'application/json', size: 40 } }),
            entry('GET', 'https://a.in/pic', 200, undefined, {}, { headers: [], content: { mimeType: 'image/png', size: 4, encoding: 'base64', text: 'iVBORw==' } }),
            entry('GET', 'https://a.in/b64', 200, undefined, {}, { content: { mimeType: 'application/json', size: 2, encoding: 'base64', text: btoa('{}') } }), entry('GET', 'https://a.in/lost', 0, ''));
        expect(har.hosts(json)).toEqual([{ host: 'a.in', calls: 4, api: 4 }, { host: 'b.in', calls: 2, api: 2 }]);
        const all = har.convert(json, { matcher });
        expect(all.rules.filter((r) => r.match.graphql).map((r) => r.match.graphql.operationName)).toEqual(['GetA', 'GetB']);
        expect(all.files).toMatchObject([{ name: 'pic', type: 'image/png', size: 4, base64: 'iVBORw==' }]);
        expect(all.rules.find((r) => /pic/.test(r.name)).response.file.id).toBe(all.files[0].id);
        expect(all.rules.find((r) => /b64/.test(r.name)).response.body).toEqual({});
        expect(all.skipped).toEqual([{ name: 'GET /lost', reason: 'It has no answer' }]);
        expect(all.warnings.map((w) => w.message).join()).toMatch(/1 answers have no body/);
        expect(har.convert(json, { matcher, hosts: ['b.in'] }).rules.length).toBe(2);
        expect(har.convert(json, { matcher }).rules).toEqual(all.rules);
    });
});

describe('cURL', () => {
    test.each([
        ['Chrome, bash', "curl 'https://api.shop.in/orders?x=1' \\\n  -H 'accept: application/json' \\\n  -H 'authorization: Bearer abc' \\\n  --data-raw $'{\"note\":\"it\\'s \\u0021\"}' \\\n  --compressed", 'POST', 'https://api.shop.in/orders?x=1', '{"note":"it\'s !"}'],
        ['Chrome, cmd', 'curl ^"https://api.shop.in/a^?x=1^&y=2^" ^\r\n  -H ^"accept: */*^" ^\r\n  -X ^"PUT^"', 'PUT', 'https://api.shop.in/a?x=1&y=2', undefined],
        ['by hand', 'curl -XDELETE api.shop.in/orders/7 -u me:secret -o out.txt; rm -rf /', 'DELETE', 'http://api.shop.in/orders/7', undefined],
        ['-G puts the data in the address', 'curl -G https://a.in/s -d q=1 -d p=2', 'GET', 'https://a.in/s?q=1&p=2', undefined],
        ['--json and a prompt sign', '$ curl --json \'{"a":1}\' https://a.in/j', 'POST', 'https://a.in/j', '{"a":1}'],
        ['-I', 'curl -I https://a.in/h', 'HEAD', 'https://a.in/h', undefined]
    ])('%s', (name, text, method, url, body) => {
        expect(curl.detect(text)).toEqual({ count: 1 });
        const { rules, call } = curl.convert(text, { matcher });
        expect([call.method, call.url, call.requestBody]).toEqual([method, url, body]);
        expect(fine(rules)).toEqual([]);
        expect(hit(rules[0], url, method, body)).toBe(true);
        expect(JSON.stringify(rules)).not.toMatch(/secret|Bearer/);
    });
    test('what is not one', () => {
        expect(curl.detect('curling is a sport')).toBe(null);
        expect(curl.detect('curl --help')).toBe(null);
        expect(curl.detect('{"a":1}')).toBe(null);
    });
});

describe('Postman', () => {
    const collection = {
        info: { name: 'Shop API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        variable: [{ key: 'baseUrl', value: 'https://api.shop.in/v1/' }, { key: 'api-key', value: 'zzz', type: 'secret' }],
        item: [
            { name: 'Orders', item: [{
                name: 'Get one', request: { method: 'GET', url: { raw: '{{baseUrl}}/orders/:id?full=true', variable: [{ key: 'id' }] } },
                response: [
                    { name: 'Found', status: 'OK', code: 200, header: [{ key: 'Content-Type', value: 'application/json' }], body: '{"id": 7}' },
                    { name: 'Missing', status: 'Not Found', code: 404, header: [], body: '{"error":"none"}' }
                ]
            }] },
            { name: 'No example', request: 'https://api.shop.in/x' },
            { name: 'Other', request: { method: 'POST', url: 'https://{{tenant host}}.shop.in/a.b?x=1' }, response: [{ name: 'ok', code: 201, body: '' }] }
        ]
    };
    test('saved examples become named answers, variables become values', () => {
        expect(postman.detect(collection)).toEqual({ count: 3 });
        const made = postman.convert(collection);
        expect(fine(made.rules)).toEqual([]);
        expect(made.rules.map((r) => r.name)).toEqual(['Orders / Get one', 'Other']);
        expect(made.rules[0].response.variants.map((v) => [v.name, v.statusCode])).toEqual([['Found', 200], ['Missing', 404]]);
        expect(made.skipped).toEqual([{ name: 'No example', reason: expect.stringMatching(/no saved example/) }]);
        expect(made.environments).toEqual({ names: ['Shop API'], values: [{ name: 'baseUrl', values: { 'Shop API': 'https://api.shop.in/v1' } }, { name: 'tenant_host', values: { 'Shop API': '' } }], sites: [] });
        expect(made.warnings.map((w) => w.message).join()).toMatch(/Give a value to: tenant_host/);
        const filled = Setup.fillRule(made.rules[0], { baseUrl: 'https://api.shop.in/v1' }).rule;
        expect(hit(filled, 'https://api.shop.in/v1/orders/42?full=true')).toBe(true);
        expect(hit(filled, 'https://api.shop.in/v1/orders/42/items')).toBe(false);
        expect(hit(filled, 'https://apixshop.in/v1/orders/42')).toBe(false);
        expect(hit(Setup.fillRule(made.rules[1], { tenant_host: 'acme' }).rule, 'https://acme.shop.in/a.b', 'POST')).toBe(true);
    });
    test('v2.0 and a file wrapped by the API', () => {
        expect(postman.detect({ collection })).toEqual({ count: 3 });
        expect(postman.detect({ info: { schema: 'https://schema.getpostman.com/json/collection/v2.0.0/collection.json' }, item: [] })).toEqual({ count: 0 });
        expect(postman.detect({ info: { schema: 'https://schema.getpostman.com/json/collection/v1.0.0/' }, item: [] })).toBe(null);
    });
});

describe('OpenAPI (feature 17)', () => {
    /** 3.0's `nullable` and `example` say nothing a checker needs; the rest is JSON Schema. */
    const bodies = (doc, made) => {
        const out = [];
        for (const rule of made.rules) {
            const [, method, path] = /([A-Z]+) (\/[^)]*)\)?$/.exec(rule.name);
            const op = doc.paths[path][method.toLowerCase()];
            for (const answer of rule.response.variants || [rule.response]) {
                const code = Object.keys(op.responses).find((c) => c === String(answer.statusCode)) || 'default';
                let r = op.responses[code];
                if (r.$ref) r = r.$ref.split('/').slice(1).reduce((at, k) => at[k], doc);
                const s = doc.swagger ? r.schema : r.content && (r.content['application/json'] || {}).schema;
                if (!s || !/json/.test(answer.headers['Content-Type'] || '')) continue;
                out.push([rule.name, answer.statusCode, check(JSON.parse(answer.bodyText || answer.body), s, doc)]);
            }
        }
        return out;
    };
    test.each([['petstore-3.0.json', 20], ['petstore-3.1.json', 20], ['petstore-2.0-expanded.json', 4]])('%s: no rule is refused, every body satisfies its schema', (name, count) => {
        const doc = require('./fixtures/openapi/' + name);
        const made = openapi.convert(doc);
        expect(openapi.detect(doc).count).toBe(count);
        expect(made.rules.length + made.skipped.length).toBe(count);
        expect(made.skipped).toEqual([]);
        expect(fine(made.rules)).toEqual([]);
        const checked = bodies(doc, made);
        expect(checked.length).toBeGreaterThan(3);
        expect(checked.filter((c) => c[2].length > 0)).toEqual([]);
        // The same file again: the same bytes.
        expect(JSON.stringify(openapi.convert(JSON.parse(JSON.stringify(doc))))).toBe(JSON.stringify(made));
        const get = made.rules.find((r) => /GET \/pets?\/\{/.test(r.name));
        const base = made.environments.values[0].values[made.environments.names[0]];
        const filled = Setup.fillRule(get, { apiBase: base.startsWith('http') ? base : 'https://x.in' + base }).rule;
        expect(hit(filled, (base.startsWith('http') ? base : 'https://x.in' + base) + /GET (\/[^)]*)/.exec(get.name)[1].replace(/{.*?}/, '5'))).toBe(true);
    });

    const doc = (schemas, responses) => ({
        openapi: '3.1.0', info: { title: 'T', version: '3' }, servers: [{ url: 'https://{region}.api.in/v1', variables: { region: { default: 'eu' } } }, { url: 'https://b.in' }],
        paths: { '/a/{id}': { get: { summary: 'Read', responses } } }, components: { schemas }
    });
    const ok = (s) => ({ 200: { description: 'Fine. Really', content: { 'application/json': { schema: s } } } });
    const body = (d) => openapi.convert(d).rules[0].response.body;

    test('circles stop, oneOf takes the first and says so, allOf is put together', () => {
        const d = doc({
            Node: { type: 'object', required: ['id', 'next'], properties: { id: { type: 'integer', minimum: 5, maximum: 6 }, next: { anyOf: [{ $ref: '#/components/schemas/Node' }, { type: 'null' }] }, kids: { type: 'array', items: { $ref: '#/components/schemas/Node' } } } },
            Cat: { type: 'object', required: ['kind', 'meow'], properties: { kind: { type: 'string' }, meow: { type: 'boolean' } } }, Dog: { type: 'object', properties: { bark: { type: 'boolean' } } },
            Pet: { oneOf: [{ $ref: '#/components/schemas/Cat' }, { $ref: '#/components/schemas/Dog' }], discriminator: { propertyName: 'kind', mapping: { cat: '#/components/schemas/Cat' } } },
            Both: { allOf: [{ $ref: '#/components/schemas/Cat' }, { type: 'object', required: ['age'], properties: { age: { type: 'number', exclusiveMinimum: 1, maximum: 2, multipleOf: 0.5 } } }] }
        }, ok({ type: 'object', properties: { node: { $ref: '#/components/schemas/Node' }, pet: { $ref: '#/components/schemas/Pet' }, both: { $ref: '#/components/schemas/Both' }, far: { $ref: 'other.yaml#/X' } } }));
        const made = openapi.convert(d);
        const value = made.rules[0].response.body;
        expect(JSON.stringify(value).length).toBeLessThan(5000);
        expect(value.pet).toMatchObject({ kind: 'cat' });
        expect([1.5, 2]).toContain(value.both.age);
        expect(typeof value.both.meow).toBe('boolean');
        const said = made.warnings.map((w) => w.message).join('\n');
        expect(said).toMatch(/first one is used/);
        expect(said).toMatch(/other\.yaml/);
        expect(said).toMatch(/2 servers/);
        expect(made.environments.values[0].values.T).toBe('https://eu.api.in/v1');
        expect(made.pack).toMatchObject({ name: 'T', version: '3' });
    });

    test.each([
        ['pattern', { type: 'string', pattern: '^[A-Z]{3}-\\d{4}(?:x|yz)?$' }], ['length', { type: 'string', minLength: 30, maxLength: 32 }], ['short', { type: 'string', maxLength: 2 }],
        ['integer', { type: 'integer', minimum: 10, maximum: 12 }], ['3.1 type list', { type: ['string', 'null'], minLength: 3 }], ['enum', { type: 'string', enum: ['a', 'b'] }], ['const', { const: 4 }],
        ['list', { type: 'array', minItems: 3, maxItems: 3, items: { type: 'integer', minimum: 1, maximum: 3 }, uniqueItems: true }], ['negative', { type: 'number', maximum: -5 }]
    ])('a value for %s satisfies it', (name, s) => {
        for (const seed of ['a', 'b', 'c', 'd']) expect(check(openapi.makeValue({}, s, seed), s)).toEqual([]);
    });

    test('examples win; several statuses; no body; nothing documented', () => {
        const d = doc({}, {
            '2XX': { description: 'ok', content: { 'application/vnd.x+json': { examples: { one: { value: { a: 1 } } } } }, headers: { 'X-Rate': { schema: { type: 'integer', example: 5 } }, 'Set-Cookie': { schema: { type: 'string' } } } },
            404: { description: 'Missing', content: { 'text/plain': { example: 'gone' } } }, 204: { description: 'Nothing' }, default: { $ref: '#/components/responses/E' }
        });
        d.components.responses = { E: { description: 'Any error' } };
        d.paths['/none'] = { get: { responses: {} } };
        const made = openapi.convert(d);
        expect(made.rules[0].response.variants.map((v) => [v.name, v.statusCode, v.body])).toEqual([['204 Nothing', 204, ''], ['404 Missing', 404, 'gone'], ['2XX ok', 200, { a: 1 }], ['default Any error', 500, '']]);
        expect(made.rules[0].response.variants[2].headers).toEqual({ 'X-Rate': '5', 'Content-Type': 'application/vnd.x+json' });
        expect(made.skipped).toEqual([{ name: 'GET /none', reason: 'It documents no answer' }]);
        expect(body(d)).toBe('');
    });

    test('only the picked operations, and at most 300', () => {
        const big = { openapi: '3.0.0', info: { title: 'Big' }, paths: {} };
        for (let i = 0; i < 310; i++) big.paths['/p' + i] = { get: { responses: { 200: { description: 'x' } } } };
        const made = openapi.convert(big);
        expect([made.rules.length, made.skipped.length]).toEqual([300, 10]);
        expect(openapi.convert(big, { pick: ['GET /p305', 'GET /p2'] }).rules.map((r) => r.name)).toEqual(['GET /p2', 'GET /p305']);
        expect(made.warnings[0].message).toMatch(/does not say where the API is/);
    });
    test('hostile files end', () => {
        const loop = doc({ A: { $ref: '#/components/schemas/B' }, B: { $ref: '#/components/schemas/A' } }, ok({ $ref: '#/components/schemas/A' }));
        expect(openapi.convert(loop).rules.length).toBe(1);
        const wide = { type: 'object', properties: {}, required: [] };
        for (let i = 0; i < 6; i++) { wide.properties['k' + i] = { $ref: '#/components/schemas/W' }; wide.required.push('k' + i); }
        const started = Date.now();
        openapi.convert(doc({ W: wide }, ok({ $ref: '#/components/schemas/W' })));
        expect(Date.now() - started).toBeLessThan(3000);
    });
});

test('ids come from the content alone', () => {
    expect(FromCalls.fingerprint('a')).toMatch(/^[0-9a-f]{32}$/);
    expect(FromCalls.fingerprint('a')).not.toBe(FromCalls.fingerprint('b'));
});
