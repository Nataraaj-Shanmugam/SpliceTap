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
