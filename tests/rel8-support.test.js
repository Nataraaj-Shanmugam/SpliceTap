/**
 * REL-8: the popup's version row, redacted diagnostics and bug-report link.
 * The behaviour in Chrome is in tests/e2e/rel8-support.e2e.test.js.
 */

const fs = require('fs');
const path = require('path');
const P = require('../popup/popup-helpers.js');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.7000.1 Safari/537.36';

describe('REL-8: browserMajor and buildLabel', () => {
    test('reads the Chrome major only', () => {
        expect(P.browserMajor(UA)).toBe('158');
        expect(P.browserMajor('Mozilla/5.0 Edg/141.0.1 Chrome/141.0.0.0')).toBe('141');
        expect(P.browserMajor('Mozilla/5.0 HeadlessChrome/158.0.7000.1')).toBe('158');
        expect(P.browserMajor('curl/8')).toBe('');
        expect(P.browserMajor(undefined)).toBe('');
    });

    test('a build.json sha is shortened to 7 characters', () => {
        expect(P.buildLabel({ version: '1.0.0' }, { sha: 'ABCDEF0123456789abcdef0123456789abcdef01' })).toBe('abcdef0');
    });

    test('a manifest version_name is used when it differs from the version', () => {
        expect(P.buildLabel({ version: '1.0.0', version_name: '1.0.0-beta' }, null)).toBe('1.0.0-beta');
        expect(P.buildLabel({ version: '1.0.0', version_name: '49f50c5d1e' }, null)).toBe('49f50c5');
    });

    test('nothing is invented: no build.json and no version_name gives an empty label', () => {
        expect(P.buildLabel({ version: '1.0.0' }, null)).toBe('');
        expect(P.buildLabel({ version: '1.0.0', version_name: '1.0.0' }, {})).toBe('');
        expect(P.buildLabel({ version: '1.0.0' }, { sha: 'not a sha <script>' })).toBe('');
        expect(P.buildLabel({ version: '1.0.0', version_name: 'has spaces <b>' }, null)).toBe('');
        expect(P.versionText('1.0.0', '')).toBe('1.0.0');
        expect(P.versionText('1.0.0', 'abc1234')).toBe('1.0.0 (abc1234)');
    });
});

describe('REL-8: buildDiagnostics', () => {
    const SECRETS = ['https://secret.example/api/token', 'My secret rule', 'Bearer s3cr3t', 'private-group', 'hunter2'];
    const rules = [
        { id: 'a', name: 'My secret rule', type: 'mock', enabled: true, match: { url: SECRETS[0], headers: { Authorization: 'Bearer s3cr3t' } }, response: { body: 'hunter2' } },
        { id: 'b', name: 'My secret rule', type: 'mock', enabled: false, groupId: 'private-group', match: { url: SECRETS[0] } },
        { id: 'c', name: 'x', type: 'headers', headersMod: { request: [{ op: 'set', name: 'X-Token', value: 'hunter2' }] } },
        { id: 'd', name: 'x', type: 'weird' },
        null
    ];

    const diag = () => P.buildDiagnostics({
        version: '1.2.3', build: 'abc1234', userAgent: UA, rules,
        groups: [{ id: 'private-group', name: 'private-group' }],
        settings: { theme: 'dark', debugMode: true, chaosMode: { enabled: true, failureRate: 0.5 }, allowCodeResponses: false, observeNetworkRules: 'yes' },
        active: false
    });

    test('has version, build, browser major, enabled state, counts by type and settings booleans', () => {
        expect(diag()).toEqual({
            splicetap: '1.2.3',
            build: 'abc1234',
            browserMajor: '158',
            extensionEnabled: false,
            rules: { total: 5, enabled: 3, byType: { mock: 2, headers: 1, other: 1 } },
            groups: 1,
            settings: { debugMode: true, chaosMode: true, allowCodeResponses: false, observeNetworkRules: false }
        });
    });

    test('contains no URL, rule name, body, header, secret or group id', () => {
        const text = JSON.stringify(diag());
        for (const secret of SECRETS) expect(text).not.toContain(secret);
        expect(text).not.toMatch(/https?:/);
        expect(text).not.toContain('Mozilla'); // the full user agent is not copied, only its major
    });

    test('survives empty input', () => {
        expect(P.buildDiagnostics()).toMatchObject({ rules: { total: 0, enabled: 0, byType: {} }, groups: 0, build: null, browserMajor: null, extensionEnabled: true });
    });
});

describe('REL-8: bugReportUrl', () => {
    test('is the project issue form with a title and body template', () => {
        const url = new URL(P.bugReportUrl({ version: '1.2.3', build: 'abc1234', userAgent: UA }));
        expect(url.origin + url.pathname).toBe('https://github.com/Nataraaj-Shanmugam/SpliceTap/issues/new');
        expect(url.searchParams.get('title')).toBe('[Bug] ');
        const body = url.searchParams.get('body');
        expect(body).toContain('SpliceTap: 1.2.3 (abc1234)');
        expect(body).toContain('Chrome: 158');
        expect(body).toContain('Steps to reproduce');
    });

    test('embeds no diagnostics: only the version, build and Chrome major', () => {
        const body = new URL(P.bugReportUrl({ version: '1', userAgent: UA })).searchParams.get('body');
        expect(body).not.toContain('"rules"');
        expect(body).not.toContain('Mozilla');
        expect(body).toContain('SpliceTap: 1\n');
    });
});

describe('REL-8: the Settings markup', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.html'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.css'), 'utf8');

    test('has a labelled section with version, a copy button and a safe external link', () => {
        expect(html).toMatch(/<section class="set-group" aria-labelledby="setAbout">/);
        expect(html).toMatch(/id="aboutVersion"/);
        expect(html).toMatch(/<button type="button" class="mini-btn" id="copyDiagBtn" aria-labelledby="diagTitle" aria-describedby="diagDesc">/);
        const link = /<a [^>]*id="reportBugLink"[^>]*>/.exec(html)[0];
        expect(link).toContain('href="https://github.com/Nataraaj-Shanmugam/SpliceTap/issues/new"');
        expect(link).toContain('rel="noopener noreferrer"');
        expect(link).toContain('aria-labelledby="bugTitle"');
    });

    test('the link-as-button and forced-colours rules exist', () => {
        expect(css).toMatch(/a\.mini-btn\s*\{/);
        expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*\.mini-btn:focus-visible/);
    });
});
