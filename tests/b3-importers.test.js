/**
 * @jest-environment jsdom
 */
/**
 * B3-IMPORT: the Resource Override, ModHeader and Charles importers, and
 * Requestly groups. Fixtures under tests/fixtures/{resource-override,modheader,
 * charles} mirror the real export formats (see each importer's header for
 * where the format was read). jsdom is for Charles, whose exports are XML and
 * are parsed with DOMParser.
 *
 * Every converted rule must pass the shared schema; the exact output is
 * asserted, not just its shape.
 */
const fs = require('fs');
const path = require('path');
const schema = require('../src/rule-schema.js');
const matcher = require('../src/matcher.js');
const requestly = require('../src/importers/requestly.js');
const resourceOverride = require('../src/importers/resource-override.js');
const modheader = require('../src/importers/modheader.js');

const afterMerge = test.failing; // coordinator flips
void afterMerge;

const fixturePath = (dir, name) => path.join(__dirname, 'fixtures', dir, name);
const jsonFixture = (dir, name) => JSON.parse(fs.readFileSync(fixturePath(dir, name), 'utf8'));

// Ids and timestamps are minted per run; everything else is compared exactly.
const strip = (rules) => rules.map((r) => {
    const { id, created, ...rest } = r;
    expect(typeof id).toBe('string');
    expect(Number.isNaN(Date.parse(created))).toBe(false);
    return rest;
});
const expectAllValid = (rules) => {
    for (const rule of rules) {
        const res = schema.validateRule(rule);
        expect({ name: rule.name, errors: res.errors }).toEqual({ name: rule.name, errors: [] });
    }
};
const messagesFor = (out, name) => out.warnings.filter((w) => w.name === name).map((w) => w.message);

// What a SpliceTap redirect does to a URL: the regex pattern's captures fill $1-$9.
function redirectedTo(rule, url) {
    const pattern = rule.match.url;
    if (!schema.isRegexPattern(pattern)) {
        return matcher.matchUrl(url, pattern) ? rule.redirect.destination : null;
    }
    const m = new RegExp(pattern.slice(1, -1), 'i').exec(url);
    if (!m) return null;
    return rule.redirect.destination.replace(/\$([1-9])/g, (all, n) => (Number(n) < m.length ? m[n] : all));
}

// ===================================================================== Resource Override

describe('Resource Override importer', () => {
    const importer = resourceOverride;
    const fixture = () => jsonFixture('resource-override', 'export.json');

    describe('detect', () => {
        test('recognises the export object, the bare list, and JSON text', () => {
            expect(importer.detect(fixture())).toBe(true);
            expect(importer.detect(fixture().data)).toBe(true);
            expect(importer.detect(JSON.stringify(fixture()))).toBe(true);
        });
        test('refuses everything else', () => {
            expect(importer.detect(null)).toBe(false);
            expect(importer.detect('{bad')).toBe(false);
            expect(importer.detect([])).toBe(false);
            expect(importer.detect({ v: 1, data: [{ foo: 1 }] })).toBe(false);
            expect(importer.detect(jsonFixture('requestly', 'groups.json'))).toBe(false);
            expect(requestly.detect(fixture())).toBe(false);
        });
    });

    describe('the exported file', () => {
        const out = importer.convert(fixture());

        test('every rule passes the schema', () => {
            expect(out.rules).toHaveLength(9);
            expectAllValid(out.rules);
        });

        test('URL to URL becomes a redirect for every kind of request, stars becoming captures', () => {
            expect(strip(out.rules).slice(0, 3)).toEqual([
                {
                    name: 'Resource Override: https://cdn.example.com/lib/v1/*', enabled: true, type: 'redirect', appliesTo: 'all',
                    match: { url: '/^https:\\/\\/cdn\\.example\\.com\\/lib\\/v1\\/(.*)$/', method: '*' },
                    redirect: { destination: 'http://localhost:8080/lib/$1' }
                },
                {
                    name: 'Resource Override: https://api.example.com/*/users/**', enabled: true, type: 'redirect', appliesTo: 'all',
                    match: { url: '/^https:\\/\\/api\\.example\\.com\\/(.*?)\\/users\\/(.*)$/', method: '*' },
                    redirect: { destination: 'https://staging.example.com/v2/users/$2?from=$1' }
                },
                {
                    name: 'Resource Override: https://old.example.com/page.html', enabled: false, type: 'redirect', appliesTo: 'all',
                    match: { url: '/^https:\\/\\/old\\.example\\.com\\/page\\.html$/', method: '*' },
                    redirect: { destination: 'https://new.example.com/page.html' }
                }
            ]);
        });

        test('the redirects send URLs where Resource Override would', () => {
            const [lib, users, exact] = out.rules;
            expect(redirectedTo(lib, 'https://cdn.example.com/lib/v1/a/b.js?x=1')).toBe('http://localhost:8080/lib/a/b.js?x=1');
            expect(redirectedTo(lib, 'https://cdn.example.com/lib/v2/a.js')).toBeNull();
            // "**" is its own group, as in match.js: `*` and `**` are filled independently.
            expect(redirectedTo(users, 'https://api.example.com/v3/users/42/profile')).toBe('https://staging.example.com/v2/users/42/profile?from=v3');
            // A pattern with no star is the exact URL, not a substring.
            expect(redirectedTo(exact, 'https://old.example.com/page.html')).toBe('https://new.example.com/page.html');
            expect(redirectedTo(exact, 'https://old.example.com/page.html?x=1')).toBeNull();
            expect(redirectedTo(exact, 'https://x.old.example.com/page.html')).toBeNull();
        });

        test('file override becomes a static mock whose body is the file and whose Content-Type is inferred', () => {
            expect(strip(out.rules).slice(3, 6)).toEqual([
                {
                    name: 'Resource Override: https://cdn.example.com/app.js', enabled: true, type: 'mock',
                    match: { url: '/^https:\\/\\/cdn\\.example\\.com\\/app\\.js$/', method: '*' },
                    response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'text/javascript' }, delay: 0, body: 'console.log(\'overridden\');\n' }
                },
                {
                    name: 'Resource Override: https://api.example.com/config*', enabled: true, type: 'mock',
                    match: { url: 'https://api.example.com/config*', method: '*' },
                    response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, delay: 0, body: '{\n  "flag": true,\n  "items": [1, 2, 3]\n}\n' }
                },
                {
                    // The "/* mime: ... */" first-line directive wins, and is removed from the body.
                    name: 'Resource Override: https://example.com/theme/*', enabled: true, type: 'mock',
                    match: { url: 'https://example.com/theme/*', method: '*' },
                    response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'text/css' }, delay: 0, body: '\nbody { color: red; }\n' }
                }
            ]);
        });

        test('header rules become headers rules; set and remove survive, URL-encoding is decoded', () => {
            expect(strip(out.rules).slice(6, 8)).toEqual([
                {
                    name: 'Resource Override: https://api.example.com/*', enabled: true, type: 'headers',
                    match: { url: 'https://api.example.com/*', method: '*' },
                    headersMod: {
                        request: [
                            { op: 'set', name: 'X-Debug', value: '1' },
                            { op: 'set', name: 'Authorization', value: 'Bearer abc def' },
                            { op: 'remove', name: 'Accept-Language' }
                        ],
                        response: [{ op: 'set', name: 'Access-Control-Allow-Origin', value: '*' }]
                    }
                },
                {
                    name: 'Resource Override: https://api.example.com/v1/me', enabled: true, type: 'headers',
                    match: { url: '/^https:\\/\\/api\\.example\\.com\\/v1\\/me$/', method: '*', pageDomains: ['app.example.com'] },
                    headersMod: { response: [{ op: 'set', name: 'Cache-Control', value: 'no-store' }] }
                }
            ]);
        });

        test('a domain switched off turns its rules off; the domain URL becomes the page domain', () => {
            const last = out.rules[8];
            expect(last.enabled).toBe(false);
            expect(messagesFor(out, last.name)).toEqual(['Turned off because its domain is switched off in Resource Override.']);
            expect(out.rules[7].match.pageDomains).toEqual(['app.example.com']);
            expect(out.rules[0].match).not.toHaveProperty('pageDomains');
        });

        test('file inject is skipped, with its name and a reason', () => {
            expect(out.skipped).toEqual([
                { name: 'Resource Override: inject.js', reason: 'Injecting a file into pages (JavaScript, CSS or HTML) is not supported by SpliceTap.' }
            ]);
        });

        test('warnings say what changed: the forbidden header, the fetch/XHR reach, the guessed type', () => {
            expect(messagesFor(out, 'Resource Override: https://api.example.com/*')).toEqual([
                'Dropped header operation(s): X-Frame-Options (Header "X-Frame-Options" cannot be modified — it is a security-sensitive header.).',
                'Resource Override applies this to every kind of request; this rule affects fetch and XHR requests only unless you add resource types in the editor.'
            ]);
            expect(messagesFor(out, 'Resource Override: https://cdn.example.com/app.js')).toEqual([
                'Resource Override replaces the file for every kind of request (pages, scripts, stylesheets, images); SpliceTap serves it for fetch and XHR requests only.',
                'The Content-Type is text/javascript, guessed the way Resource Override does it; check it in the editor.'
            ]);
            expect(messagesFor(out, 'Resource Override: https://api.example.com/v1/me')).toContain(
                'The page condition "https://app.example.com/*" became the page domain "app.example.com": the scheme "https" was dropped, so this applies on the whole site.'
            );
        });

        test('the bare list converts the same as the export object', () => {
            const bare = importer.convert(fixture().data);
            expect(strip(bare.rules)).toEqual(strip(out.rules));
            expect(bare.skipped).toEqual(out.skipped);
        });
    });

    describe('the match syntax', () => {
        const domain = (rules, extra) => [Object.assign({ id: 'd1', matchUrl: '*', on: true, rules }, extra)];
        const redirect = (match, replace, extra) => Object.assign({ type: 'normalOverride', match, replace, on: true }, extra);
        const one = (rule, extra) => importer.convert(domain([rule], extra));

        test('a pattern with a star is SpliceTap\'s own wildcard, kept as written', () => {
            const out = one(redirect('https://a.example.com/*', 'https://b.example.com/x'));
            expect(out.rules[0].match.url).toBe('https://a.example.com/*');
            expect(out.rules[0].redirect.destination).toBe('https://b.example.com/x');
        });
        test('a pattern without a star is the exact URL', () => {
            const out = one(redirect('https://a.example.com/x', 'https://b.example.com/x'));
            expect(out.rules[0].match.url).toBe('/^https:\\/\\/a\\.example\\.com\\/x$/');
        });
        test('regex characters in the pattern are literal', () => {
            const out = one(redirect('https://a.example.com/a+b(c)?x=1&y=[2]|*', 'https://b.example.com/$1'.replace('$1', '*')));
            const rule = out.rules[0];
            expect(redirectedTo(rule, 'https://a.example.com/a+b(c)?x=1&y=[2]|tail')).toBe('https://b.example.com/tail');
            expect(redirectedTo(rule, 'https://a.example.com/aab(c)?x=1&y=[2]|tail')).toBeNull();
        });
        test('a star run in the replacement takes the capture of the same length, in order', () => {
            const out = one(redirect('https://*.example.com/*/**', 'https://**.other.com/*/*'));
            const rule = out.rules[0];
            expect(rule.redirect.destination).toBe('https://$3.other.com/$1/$2'.replace('$3', '$3'));
            expect(redirectedTo(rule, 'https://a.example.com/b/c/d')).toBe('https://c/d.other.com/a/b');
        });
        test('a replacement star with no capture left stays a literal star, as in Resource Override', () => {
            const out = one(redirect('https://a.example.com/*', 'https://b.example.com/*/*'));
            expect(out.rules[0].redirect.destination).toBe('https://b.example.com/$1/*');
        });
        test('a pattern that starts with "/" is anchored to the whole URL, not read as a page path', () => {
            const out = one(redirect('/api/*', 'https://b.example.com/*'));
            expect(out.rules[0].match.url).toBe('/^\\/api\\/(.*)$/');
        });
        test('a destination that is a path stays on the page and applies in the page only', () => {
            const out = one(redirect('https://a.example.com/*', '/local/*'));
            expect(out.rules[0].appliesTo).toBe('page');
            expect(out.rules[0].redirect.destination).toBe('/local/$1');
            expect(messagesFor(out, out.rules[0].name)[0]).toContain('relative');
        });

        test.each([
            ['maps the URL to itself', redirect('https://a.example.com/*', 'https://a.example.com/*'), 'maps the URL to itself'],
            ['has an empty destination', redirect('https://a.example.com/*', ''), 'no URL to redirect to'],
            ['has an empty match', redirect('', 'https://b.example.com/'), 'no URL to match'],
            ['redirects to a data: URL', redirect('https://a.example.com/*', 'data:text/plain,hi'), 'does not start with http://'],
            ['has text that looks like a capture', redirect('https://a.example.com/*', 'https://b.example.com/$1'), 'contains the text $1-$9']
        ])('a redirect that %s is skipped', (title, rule, reason) => {
            const out = one(rule);
            expect(out.rules).toEqual([]);
            expect(out.skipped).toHaveLength(1);
            expect(out.skipped[0].reason).toContain(reason);
        });

        test('$ digits are kept when the pattern has no star to confuse them with', () => {
            const out = one(redirect('https://a.example.com/x', 'https://b.example.com/$1'));
            expect(out.rules[0].redirect.destination).toBe('https://b.example.com/$1');
            expectAllValid(out.rules);
        });

        test('more than nine stars reused in the destination is refused', () => {
            const stars = Array.from({ length: 10 }, () => '*').join('/');
            const out = one(redirect(`https://a.example.com/${stars}`, `https://b.example.com/${stars}`));
            expect(out.rules).toEqual([]);
            expect(out.skipped[0].reason).toContain('more than 9');
        });
    });

    describe('Content-Type', () => {
        const mime = (match, file) => {
            const out = resourceOverride.convert([{ id: 'd1', matchUrl: '*', on: true, rules: [{ type: 'fileOverride', match, file, fileId: 'f1', on: true }] }]);
            return out.rules[0].response.headers['Content-Type'];
        };
        test.each([
            ['https://a.test/x.js', 'x', 'text/javascript'],
            ['https://a.test/x.html', 'x', 'text/html'],
            ['https://a.test/x.css', 'x', 'text/css'],
            ['https://a.test/x.xml', 'x', 'text/xml'],
            ['https://a.test/x.json', 'x', 'application/json'],
            ['https://a.test/x.svg', '<svg/>', 'image/svg+xml'],
            ['https://a.test/x.txt', '<html>', 'text/plain'],
            ['https://a.test/*', '<html lang="en"><body></body></html>', 'text/html'],
            ['https://a.test/*', '<?xml version="1.0"?><a/>', 'text/xml'],
            ['https://a.test/*', '{"function": "var x"}', 'application/json'],
            ['https://a.test/*', 'const a = 1;', 'text/javascript'],
            ['https://a.test/*', '.a { color: red }', 'text/css'],
            ['https://a.test/*', 'hello', 'text/plain'],
            ['https://a.test/*', '/* mime: application/x-custom */\nhello', 'application/x-custom'],
            ['https://a.test/x.js', '/* mime: text/plain */\nhello', 'text/plain']
        ])('%s with %j is %s', (match, file, expected) => {
            expect(mime(match, file)).toBe(expected);
        });
    });

    describe('page (domain) conditions', () => {
        const convertWith = (matchUrl) => resourceOverride.convert([{
            id: 'd1', matchUrl, on: true, rules: [{ type: 'normalOverride', match: 'https://a.example.com/*', replace: 'https://b.example.com/x', on: true }]
        }]);
        test.each([
            ['*', null],
            ['*://app.example.com/*', ['app.example.com']],
            ['https://app.example.com:8443/path/*', ['app.example.com']],
            ['*.example.com', ['example.com']],
            ['http://localhost:3000/*', ['localhost']]
        ])('%s', (matchUrl, domains) => {
            const out = convertWith(matchUrl);
            expect(out.rules).toHaveLength(1);
            if (domains) expect(out.rules[0].match.pageDomains).toEqual(domains);
            else expect(out.rules[0].match).not.toHaveProperty('pageDomains');
        });
        test('a narrower condition than a host is widened to the host, with a warning', () => {
            const out = convertWith('https://app.example.com:8443/path/*');
            expect(messagesFor(out, out.rules[0].name)).toEqual([
                'The page condition "https://app.example.com:8443/path/*" became the page domain "app.example.com": the scheme "https", the port 8443, the path "/path/*" were dropped, so this applies on the whole site.'
            ]);
        });
        test.each(['', 'https://*.example.*/*', '*/path/*', 'file:///tmp/x'])('"%s" has no usable host, so its rules are skipped', (matchUrl) => {
            const out = convertWith(matchUrl);
            expect(out.rules).toEqual([]);
            expect(out.skipped).toHaveLength(1);
        });
    });

    describe('header strings', () => {
        const headerRule = (requestRules, responseRules) => [{
            id: 'd1', matchUrl: '*', on: true,
            rules: [{ type: 'headerRule', match: 'https://a.example.com/*', requestRules, responseRules, on: true }]
        }];
        test('a name or value with ";", ":" or non-ASCII text round-trips through its URL encoding', () => {
            const enc = (s) => encodeURIComponent(s);
            const out = resourceOverride.convert(headerRule(`set ${enc('X-A')}: ${enc('a; b: c')}`, `remove ${enc('Server')}`));
            expect(out.rules[0].headersMod).toEqual({
                request: [{ op: 'set', name: 'X-A', value: 'a; b: c' }],
                response: [{ op: 'remove', name: 'Server' }]
            });
        });
        test('a rule whose operations are all refused is skipped, saying why', () => {
            const out = resourceOverride.convert(headerRule('', 'remove X-Frame-Options;set Content-Security-Policy: default-src%20%27self%27'));
            expect(out.rules).toEqual([]);
            expect(out.skipped).toHaveLength(1);
            expect(out.skipped[0].reason).toContain('No header operation could be imported');
            expect(out.skipped[0].reason).toContain('X-Frame-Options');
            expect(out.skipped[0].reason).toContain('Content-Security-Policy');
        });
        test('a repeated header name keeps the first, and says so', () => {
            const out = resourceOverride.convert(headerRule('set X-A: 1;set x-a: 2', ''));
            expect(out.rules[0].headersMod.request).toEqual([{ op: 'set', name: 'X-A', value: '1' }]);
            expect(messagesFor(out, out.rules[0].name)[0]).toContain('x-a (listed twice on the request side; only the first applies)');
        });
        test('malformed pieces are dropped with a note, not guessed at', () => {
            const out = resourceOverride.convert(headerRule('set X-A: 1;bogus;set %E0%A4%A: 2', ''));
            expect(out.rules[0].headersMod.request).toEqual([{ op: 'set', name: 'X-A', value: '1' }]);
            expect(messagesFor(out, out.rules[0].name)[0]).toContain('"bogus" (not a set or remove operation)');
            expect(messagesFor(out, out.rules[0].name)[0]).toContain('not valid URL encoding');
        });
    });

    describe('bad input', () => {
        test('not an export', () => {
            for (const junk of [null, 7, '{bad', {}, { data: 3 }]) {
                const out = resourceOverride.convert(junk);
                expect(out.rules).toEqual([]);
                expect(out.skipped).toEqual([{ name: 'Resource Override file', reason: 'This is not a Resource Override export (expected {"v": 1, "data": [...]}, a list of domains with rules).' }]);
            }
        });
        test('a bad domain, a bad rule and an unknown type are skipped one by one', () => {
            const out = resourceOverride.convert({ v: 1, data: [
                { id: 'd1', matchUrl: '*', on: true, rules: [
                    null,
                    { type: 'mystery', match: 'https://a.test/*' },
                    { type: 'fileOverride', match: 'https://a.test/*' },
                    { type: 'normalOverride', match: 'https://a.test/*', replace: 'https://b.test/', on: true }
                ] },
                'nope'
            ] });
            expect(out.rules).toHaveLength(1);
            expect(out.skipped.map((s) => s.reason)).toEqual([
                'It is not a rule object.',
                'Unknown Resource Override rule type "mystery".',
                'It has no file content.',
                'It is not a Resource Override domain (no matchUrl and list of rules).'
            ]);
        });
        test('a hostile header name cannot reach Object.prototype', () => {
            const out = resourceOverride.convert([{ id: 'd1', matchUrl: '*', on: true, rules: [
                { type: 'headerRule', match: 'https://a.test/*', requestRules: 'set __proto__: x;set X-Ok: 1', responseRules: '', on: true }
            ] }]);
            expect(({}).x).toBeUndefined();
            expect(out.rules[0].headersMod.request).toEqual([{ op: 'set', name: 'X-Ok', value: '1' }]);
        });
        test('a very long match is skipped by the schema, not stored', () => {
            const out = resourceOverride.convert([{ id: 'd1', matchUrl: '*', on: true, rules: [
                { type: 'normalOverride', match: `https://a.test/${'x'.repeat(600)}*`, replace: 'https://b.test/', on: true }
            ] }]);
            expect(out.rules).toEqual([]);
            expect(out.skipped[0].reason).toContain('too long');
        });
        test('a long name is cut to the name limit', () => {
            const out = resourceOverride.convert([{ id: 'd1', matchUrl: '*', on: true, rules: [
                { type: 'normalOverride', match: `https://a.test/${'x'.repeat(200)}*`, replace: 'https://b.test/', on: true }
            ] }], { validate: false });
            expect(out.rules[0].name.length).toBeLessThanOrEqual(100);
        });
    });
});

// ===================================================================== ModHeader

describe('ModHeader importer', () => {
    const importer = modheader;
    const fixture = () => jsonFixture('modheader', 'export.json');
    const profile = (extra) => Object.assign({ version: 2, title: 'P', shortTitle: 'P', headers: [], respHeaders: [] }, extra);
    const hdr = (name, value, extra) => Object.assign({ enabled: true, name, value }, extra);

    describe('detect', () => {
        test('recognises ModHeader profile lists, v1 and v2, a single profile, and {profiles}', () => {
            expect(importer.detect(fixture())).toBe(true);
            expect(importer.detect(JSON.stringify(fixture()))).toBe(true);
            expect(importer.detect(fixture()[0])).toBe(true);
            expect(importer.detect({ profiles: fixture() })).toBe(true);
            expect(importer.detect([{ title: 'Old', headers: [], filters: [] }])).toBe(true);
        });
        test('refuses everything else', () => {
            expect(importer.detect(null)).toBe(false);
            expect(importer.detect([])).toBe(false);
            expect(importer.detect('{bad')).toBe(false);
            expect(importer.detect([{ title: 'No lists' }])).toBe(false);
            expect(importer.detect([{ headers: [] }])).toBe(false);
            expect(importer.detect(jsonFixture('requestly', 'groups.json'))).toBe(false);
            expect(importer.detect(jsonFixture('resource-override', 'export.json'))).toBe(false);
            expect(requestly.detect(fixture())).toBe(false);
            expect(resourceOverride.detect(fixture())).toBe(false);
        });
    });

    describe('the exported file', () => {
        const out = importer.convert(fixture());
        const resourceTypes = ['fetch-xhr', 'document'];
        const authRequest = [{ op: 'set', name: 'Authorization', value: 'Bearer staging-token-0000' }, { op: 'remove', name: 'X-Strip-Me' }];
        const staging = [{ op: 'set', name: 'Access-Control-Allow-Origin', value: '*' }, { op: 'append', name: 'Vary', value: 'Origin' }];

        test('every rule passes the schema', () => {
            expect(out.rules).toHaveLength(6);
            expectAllValid(out.rules);
        });

        test('request and response headers, one rule per URL filter, resource types from the resource filter', () => {
            expect(strip(out.rules).slice(0, 2)).toEqual([
                {
                    name: 'Staging Auth #1', type: 'headers', enabled: true,
                    match: { url: '/.*://.*\\.example\\.com/.*/', method: '*', resourceTypes },
                    headersMod: { request: authRequest, response: staging }
                },
                {
                    name: 'Staging Auth #2', type: 'headers', enabled: true,
                    match: { url: '/^https://api\\.partner\\.test/v[0-9]+//', method: '*', resourceTypes },
                    headersMod: { request: authRequest, response: staging }
                }
            ]);
        });

        test('a switched-off filter is not a filter; a switched-off header becomes its own turned-off rule', () => {
            expect(out.rules.map((r) => r.match.url)).not.toContain('/never-applies/');
            expect(strip(out.rules).slice(2, 4)).toEqual([
                {
                    name: 'Staging Auth (disabled entries) #1', type: 'headers', enabled: false,
                    match: { url: '/.*://.*\\.example\\.com/.*/', method: '*', resourceTypes },
                    headersMod: { request: [{ op: 'set', name: 'X-Debug', value: '1' }] }
                },
                {
                    name: 'Staging Auth (disabled entries) #2', type: 'headers', enabled: false,
                    match: { url: '/^https://api\\.partner\\.test/v[0-9]+//', method: '*', resourceTypes },
                    headersMod: { request: [{ op: 'set', name: 'X-Debug', value: '1' }] }
                }
            ]);
            expect(messagesFor(out, 'Staging Auth (disabled entries) #1')).toContain('These header entries are switched off in ModHeader, so the rule is imported turned off.');
        });

        test('an empty value removes the header, as in ModHeader; blank rows are ignored', () => {
            expect(out.rules[0].headersMod.request).toContainEqual({ op: 'remove', name: 'X-Strip-Me' });
            expect(JSON.stringify(out.rules)).not.toContain('"name":""');
            expect(messagesFor(out, 'Staging Auth #1')).toContain('X-Strip-Me has an empty value, which in ModHeader removes the header; it became a remove operation.');
            // The note belongs to the rule that has the entry, not to the turned-off one.
            expect(messagesFor(out, 'Staging Auth (disabled entries) #1').join(' ')).not.toContain('X-Strip-Me');
        });

        test('a v1 profile with an exclude filter is imported TURNED OFF, never widened, and the warning names the filter', () => {
            expect(strip(out.rules)[4]).toEqual({
                name: 'Legacy Profile', type: 'headers', enabled: false,
                match: { url: '/.*://legacy\\.example\\.com/.*/', method: '*', resourceTypes: ['script'] },
                headersMod: {
                    // sendEmptyHeader (profile-wide in v1) keeps the empty value; request "append" modes become set.
                    request: [{ op: 'set', name: 'X-Legacy', value: 'old' }, { op: 'set', name: 'X-Blank', value: '' }],
                    response: [{ op: 'append', name: 'X-Legacy-Resp', value: 'old' }]
                }
            });
            expect(messagesFor(out, 'Legacy Profile')).toEqual(expect.arrayContaining([
                'Imported turned off: the ModHeader profile has an exclude-URL filter, which SpliceTap cannot express. Turned on as it is, this rule would apply to more requests than ModHeader\'s did.',
                'X-Legacy is appended to the existing value in ModHeader; Chrome cannot append to a request header, so SpliceTap sets it, replacing any existing value.'
            ]));
        });

        test('with no URL filter the rule matches every URL, and says it reaches fetch and XHR only', () => {
            expect(strip(out.rules)[5]).toEqual({
                name: 'Cookies, CSP and rewrites', type: 'headers', enabled: true,
                match: { url: '*', method: '*' },
                headersMod: { request: [{ op: 'set', name: 'X-Only-Me', value: 'yes' }] }
            });
            expect(messagesFor(out, 'Cookies, CSP and rewrites')).toEqual([
                'Dropped header(s): Cookie (Header "Cookie" cannot be modified — it is a security-sensitive header.).',
                'ModHeader applies this to every resource type; this rule affects fetch and XHR requests only unless you add resource types in the editor.'
            ]);
        });

        test('cookie, Set-Cookie, CSP and URL-replacement lists are skipped, each with a reason', () => {
            expect(out.skipped).toEqual([
                { name: 'Cookies, CSP and rewrites (Cookie request header changes)', reason: '1 entry not imported. SpliceTap never edits the Cookie header (it is a protected header).' },
                { name: 'Cookies, CSP and rewrites (Set-Cookie response header changes)', reason: '1 entry not imported. SpliceTap never edits the Set-Cookie header (it is a protected header).' },
                { name: 'Cookies, CSP and rewrites (Content-Security-Policy changes)', reason: '1 entry not imported. SpliceTap never edits Content-Security-Policy (it is a protected header).' },
                { name: 'Cookies, CSP and rewrites (URL replacements)', reason: '1 entry not imported. URL replacements rewrite only the matched part of a URL with a regular expression substitution; SpliceTap\'s redirects replace the whole URL, so they are not imported. Recreate them as redirect rules.' }
            ]);
        });

        test('two active profiles get the first-match-wins warning', () => {
            expect(messagesFor(out, 'ModHeader file')).toEqual([
                'ModHeader applies every active profile to a request; SpliceTap applies only the first matching rule. 2 profiles were imported turned on (Staging Auth, Cookies, CSP and rewrites): where their URL filters overlap, only the first one\'s headers are applied. Merge them into one rule if you need all of them.'
            ]);
        });

        test('the regexes match what ModHeader\'s would (searched anywhere in the URL)', () => {
            const [first, second] = out.rules;
            expect(matcher.matchUrl('https://api.example.com/v1/x', first.match.url)).toBe(true);
            expect(matcher.matchUrl('https://api.other.org/v1/x', first.match.url)).toBe(false);
            expect(matcher.matchUrl('https://api.partner.test/v2/x', second.match.url)).toBe(true);
            expect(matcher.matchUrl('https://evil.test/?u=https://api.partner.test/v2/x', second.match.url)).toBe(false);
        });
    });

    describe('filters SpliceTap cannot express never widen a rule', () => {
        test.each([
            ['excludeUrlFilters', [{ enabled: true, urlRegex: '/health' }], 'an exclude-URL filter'],
            ['excludeRequestDomainFilters', [{ enabled: true, domain: 'a.test' }], 'an exclude-request-domain filter'],
            ['requestMethodFilters', [{ enabled: true, methods: ['GET'] }], 'a request-method filter'],
            ['tabFilters', [{ enabled: true, tabId: 1 }], 'a tab filter'],
            ['tabGroupFilters', [{ enabled: true }], 'a tab-group filter'],
            ['windowFilters', [{ enabled: true }], 'a window filter'],
            ['timeFilters', [{ enabled: true }], 'a time filter']
        ])('%s turns the rule off and is named in the warning', (field, list, label) => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], [field]: list })]);
            expect(out.rules).toHaveLength(1);
            expect(out.rules[0].enabled).toBe(false);
            expect(messagesFor(out, 'P').join(' ')).toContain(`the ModHeader profile has ${label}`);
        });
        test('a filter that is itself switched off is not a blocker', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], excludeUrlFilters: [{ enabled: false, urlRegex: '/health' }] })]);
            expect(out.rules[0].enabled).toBe(true);
        });
        test('several blockers are counted, one of a kind is not', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], excludeUrlFilters: [{ enabled: true, urlRegex: 'a' }, { enabled: true, urlRegex: 'b' }], tabFilters: [{ enabled: true }] })]);
            expect(messagesFor(out, 'P').join(' ')).toContain('an exclude-URL filter (2), a tab filter');
        });
        test('a profile switched off (enabled or isSelected false) imports turned off', () => {
            for (const flag of [{ enabled: false }, { isSelected: false }]) {
                const out = importer.convert([profile(Object.assign({ headers: [hdr('X-A', '1')] }, flag))]);
                expect(out.rules[0].enabled).toBe(false);
                expect(messagesFor(out, 'P')).toContain('The profile is switched off in ModHeader, so the rule is imported turned off.');
            }
        });
    });

    describe('include filters', () => {
        test('initiator domains become page domains', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], initiatorDomainFilters: [{ enabled: true, initiatorDomain: 'app.example.com' }, { enabled: true, domain: 'https://other.test/' }] })]);
            expect(out.rules[0].match.pageDomains).toEqual(['app.example.com', 'other.test']);
            expect(out.rules[0].enabled).toBe(true);
        });
        test('an initiator-domain filter that is not a plain host turns the rule off', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], initiatorDomainFilters: [{ enabled: true, weird: 1 }] })]);
            expect(out.rules[0].enabled).toBe(false);
        });
        test('resource types map to SpliceTap\'s; unknown ones are dropped with a note', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], resourceFilters: [{ enabled: true, resourceType: ['script', 'image'] }, { enabled: true, resourceType: ['sub_frame', 'webtransport'] }] })]);
            expect(out.rules[0].match.resourceTypes).toEqual(['script', 'image', 'subdocument']);
            expect(messagesFor(out, 'P')).toContain('Ignored resource type(s) SpliceTap does not know: webtransport.');
        });
        test('only unknown resource types is a blocker, not "every type"', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], resourceFilters: [{ enabled: true, resourceType: ['webtransport'] }] })]);
            expect(out.rules[0].enabled).toBe(false);
        });
        test('an empty URL regex matches every URL', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], urlFilters: [{ enabled: true, urlRegex: '' }] })]);
            expect(out.rules[0].match.url).toBe('*');
        });
        test.each([
            ['(unclosed', 'not a regular expression SpliceTap can read'],
            ['(?=lookahead)a', 'lookahead, lookbehind or backreference'],
            ['(a)\\1', 'lookahead, lookbehind or backreference']
        ])('the URL filter %s is skipped with a reason, and does not widen the rest', (urlRegex, reason) => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], urlFilters: [{ enabled: true, urlRegex }, { enabled: true, urlRegex: 'good' }] })]);
            expect(out.rules.map((r) => r.match.url)).toEqual(['/good/']);
            expect(out.skipped).toHaveLength(1);
            expect(out.skipped[0].reason).toContain(reason);
        });
        test('when every URL filter is unusable nothing is imported (the rule is not left matching everything)', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1')], urlFilters: [{ enabled: true, urlRegex: '(unclosed' }] })]);
            expect(out.rules).toEqual([]);
            expect(out.skipped).toHaveLength(1);
        });
    });

    describe('headers', () => {
        test('response append modes: "append" and "comma" both become the append operation', () => {
            const out = importer.convert([profile({ respHeaders: [hdr('Vary', 'A', { appendMode: 'append' }), hdr('X-B', 'b', { appendMode: 'comma' })] })]);
            expect(out.rules[0].headersMod.response.map((o) => o.op)).toEqual(['append', 'append']);
            expect(messagesFor(out, 'P')).toContain('Vary is appended without a separator in ModHeader; SpliceTap adds it as a separate value.');
        });
        test('a header the schema refuses is dropped and named; the rest imports', () => {
            const out = importer.convert([profile({ headers: [hdr('Cookie', 'a=1'), hdr('X-Ok', '1'), hdr('Bad Name', 'x'), hdr('X-Ok', '2')] })]);
            expect(out.rules[0].headersMod.request).toEqual([{ op: 'set', name: 'X-Ok', value: '1' }]);
            const message = messagesFor(out, 'P')[0];
            expect(message).toContain('Cookie (');
            expect(message).toContain('Bad Name (');
            expect(message).toContain('X-Ok (listed twice on the request side; only the first applies)');
        });
        test('a profile whose headers are all refused is skipped, saying why', () => {
            const out = importer.convert([profile({ headers: [hdr('Cookie', 'a=1')] })]);
            expect(out.rules).toEqual([]);
            expect(out.skipped).toHaveLength(1);
            expect(out.skipped[0].reason).toContain('No header could be imported: Cookie (');
        });
        test('a profile with only disabled entries is one turned-off rule', () => {
            const out = importer.convert([profile({ headers: [hdr('X-A', '1', { enabled: false })] })]);
            expect(out.rules).toHaveLength(1);
            expect(out.rules[0].enabled).toBe(false);
            expect(out.rules[0].name).toBe('P (disabled entries)');
        });
        test('a hostile header name cannot reach Object.prototype', () => {
            const out = importer.convert(JSON.parse('[{"title":"H","headers":[{"enabled":true,"name":"__proto__","value":"x"},{"enabled":true,"name":"X-Ok","value":"1"}]}]'));
            expect(({}).x).toBeUndefined();
            expect(out.rules[0].headersMod.request).toEqual([{ op: 'set', name: 'X-Ok', value: '1' }]);
        });
    });

    describe('bad input', () => {
        test('not an export', () => {
            for (const junk of [null, 7, '{bad', {}, { profiles: 3 }]) {
                expect(importer.convert(junk)).toEqual({
                    rules: [],
                    skipped: [{ name: 'ModHeader file', reason: 'This is not a ModHeader export (expected the JSON list of profiles that Export > Export JSON saves).' }],
                    warnings: []
                });
            }
        });
        test('a non-profile entry is skipped; the others survive', () => {
            const out = importer.convert([5, profile({ headers: [hdr('X-A', '1')] })]);
            expect(out.rules).toHaveLength(1);
            expect(out.skipped).toEqual([{ name: 'Entry 1', reason: 'It is not a ModHeader profile (no title and lists of headers or filters).' }]);
        });
        test('a long title is cut to the name limit', () => {
            const out = importer.convert([profile({ title: 't'.repeat(150), headers: [hdr('X-A', '1')], urlFilters: [{ enabled: true, urlRegex: 'a' }, { enabled: true, urlRegex: 'b' }] })]);
            for (const rule of out.rules) expect(rule.name.length).toBeLessThanOrEqual(100);
            expect(out.rules[0].name.endsWith(' #1')).toBe(true);
        });
        test('a credentialed CORS pair without a host-named URL is refused by the schema, not stored', () => {
            const out = importer.convert([profile({ respHeaders: [hdr('Access-Control-Allow-Origin', 'https://a.test'), hdr('Access-Control-Allow-Credentials', 'true')] })]);
            expect(out.rules).toEqual([]);
            expect(out.skipped[0].reason).toContain('Access-Control-Allow-Credentials');
        });
    });
});
