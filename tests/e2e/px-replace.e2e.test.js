/* global EventSource */
/**
 * P6-7, in a real browser: Replace String (a redirect with redirect.mode
 * 'replace'). In the page, fetch, XHR and EventSource go to their own URL
 * with the first From replaced by To; a result that is not an http(s) URL
 * passes through, logged with the reason. With "all requests" Chrome's
 * network layer rewrites a <script> src through regexSubstitution. The
 * editor's "Replace part of the URL" mode, Try a URL's rewritten URL, and axe.
 */

const { launch, pageFetch, pageXHR, waitFor, sleep, auditA11y } = require('./harness');
const ed = require('./editor-driver');

const replaceRule = (id, replace, match, extra) => Object.assign({
    id, name: id, enabled: true, type: 'redirect',
    match: Object.assign({ method: '*', url: '*' }, match || {}),
    redirect: { mode: 'replace', replace }
}, extra || {});

/** Load a <script> and report which asset ran (or 'error'). */
function loadScript(page, src) {
    return page.evaluate((s) => new Promise((resolve) => {
        window.__assetFrom = undefined;
        const el = document.createElement('script');
        el.onload = () => resolve(window.__assetFrom);
        el.onerror = () => resolve('error');
        el.src = s;
        document.head.appendChild(el);
    }), src);
}

/** Open an EventSource, and report its URL and first message. */
function firstEvent(page, url) {
    return page.evaluate((u) => new Promise((resolve) => {
        const es = new EventSource(u);
        const timer = setTimeout(() => { es.close(); resolve({ url: es.url, data: null }); }, 4000);
        es.onmessage = (e) => {
            clearTimeout(timer);
            es.close();
            resolve({ url: es.url, data: e.data });
        };
    }), url);
}

const unique = () => Math.random().toString(36).slice(2);

describe('P6-7: Replace part of the URL, in the page and on the network', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => {
        if (page && !page.isClosed()) await page.close();
        page = null;
    });

    async function setRules(rules) {
        await h.reset();
        for (const rule of rules) await h.saveRule(rule);
    }
    const served = (pathname) => h.requests.filter((r) => r.path === pathname).length;
    const logFor = async (ruleId) => {
        await sleep(400);
        return (await h.bg({ type: 'getInterceptionLog' })).entries.filter((e) => e.ruleId === ruleId);
    };

    test('fetch and XHR go to the URL with the first From replaced', async () => {
        await setRules([replaceRule('rp', { from: 'px67-old', to: 'px67-new' }, { url: '*/api/px67-*' })]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['rp']);
        const viaFetch = await pageFetch(page, '/api/px67-old/px67-old?q=1');
        expect(viaFetch.body).toMatchObject({ real: true, path: '/api/px67-new/px67-old' });
        const viaXhr = await pageXHR(page, '/api/PX67-OLD/x');
        expect(viaXhr.body).toMatchObject({ real: true, path: '/api/px67-new/x' }); // case-insensitive by default
        expect(served('/api/px67-old/px67-old')).toBe(0);
        const [entry] = await logFor('rp');
        expect(entry).toMatchObject({ ruleType: 'redirect', redirectedTo: h.baseUrl + '/api/px67-new/px67-old?q=1' });
    });

    test('a regex From with $1 and Case sensitive', async () => {
        await setRules([replaceRule('rx', { from: '/v(\\d+)/', to: '/version-$1/', regex: true }, { url: '*/api/px67-rx/*', caseSensitive: true })]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['rx']);
        expect((await pageFetch(page, '/api/px67-rx/v12/users')).body).toMatchObject({ path: '/api/px67-rx/version-12/users' });
        expect((await pageFetch(page, '/api/px67-rx/V12/users')).body).toMatchObject({ path: '/api/px67-rx/V12/users' });
    });

    test('an EventSource connects to the rewritten URL', async () => {
        await setRules([replaceRule('es', { from: '/px67-es-old/', to: '/px67-es-new/' })]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['es']);
        const result = await firstEvent(page, '/rt/px67-es-old/sse');
        expect(result).toEqual({ url: h.baseUrl + '/rt/px67-es-new/sse', data: 'tick 1' });
        expect(served('/rt/px67-es-old/sse')).toBe(0);
    });

    test('a URL it would not change goes on to the next rule', async () => {
        await setRules([
            replaceRule('nothing', { from: 'zzz-not-there', to: 'y' }),
            { id: 'later', name: 'later', enabled: true, type: 'mock', match: { method: '*', url: '*/api/px67-later*' }, response: { mode: 'static', statusCode: 200, headers: {}, body: { mocked: 'later' }, delay: 0 } }
        ]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['nothing', 'later']);
        expect((await pageFetch(page, '/api/px67-later')).body).toEqual({ mocked: 'later' });
        expect(await logFor('nothing')).toEqual([]);
    });

    test('a result that is not an http(s) URL passes through, and the log says why', async () => {
        await setRules([replaceRule('bad', { from: 'http:', to: 'ftp:' }, { url: '*/api/px67-bad*' })]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['bad']);
        expect((await pageFetch(page, '/api/px67-bad')).body).toMatchObject({ real: true, path: '/api/px67-bad' });
        expect((await pageXHR(page, '/api/px67-bad?x=1')).body).toMatchObject({ real: true, path: '/api/px67-bad' });
        const entries = await logFor('bad');
        expect(entries.length).toBeGreaterThanOrEqual(1);
        expect(entries[0]).not.toHaveProperty('redirectedTo');
        expect(entries[0].note).toMatch(/^Replace skipped — the result "ftp:\/\/127\.0\.0\.1:\d+\/api\/px67-bad" is not a valid http\(s\) URL/);
    });

    test('for all requests, Chrome rewrites a <script> src (regexSubstitution)', async () => {
        await setRules([replaceRule('all', { from: '/assets/app.js', to: '/assets/app-local.js' }, {}, { appliesTo: 'all' })]);
        const [registered] = await h.extensionEval(() => chrome.declarativeNetRequest.getDynamicRules());
        expect(registered).toMatchObject({
            condition: { regexFilter: '^(.*?)(/assets/app\\.js)(.*)$', isUrlFilterCaseSensitive: false },
            action: { type: 'redirect', redirect: { regexSubstitution: '\\1/assets/app-local.js\\3' } }
        });
        page = await h.openPage();
        const n = unique();
        expect(await loadScript(page, '/assets/app.js?n=' + n)).toBe('/assets/app-local.js');
        expect(served('/assets/app.js')).toBe(0);
        // The query string came along.
        expect(h.requests.find((r) => r.path === '/assets/app-local.js' && r.query === '?n=' + n)).toBeTruthy();
        // A script whose URL does not contain From is left alone.
        expect(await loadScript(page, '/assets/app-local.js?n=' + unique())).toBe('/assets/app-local.js');
    });

    test('a regex From for all requests, with a group, and Case sensitive', async () => {
        await setRules([replaceRule('all-rx', { from: '/assets/(app)\\.js', to: '/assets/$1-local.js', regex: true }, { caseSensitive: true }, { appliesTo: 'all' })]);
        page = await h.openPage();
        expect(await loadScript(page, '/assets/app.js?n=' + unique())).toBe('/assets/app-local.js');
        // Case-sensitive: /assets/APP.js is not rewritten (and does not exist).
        expect(await loadScript(page, '/assets/APP.js?n=' + unique())).toBe('error');
    });
});

describe('P6-7: the editor\'s "Replace part of the URL" mode', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => {
        if (page && !page.isClosed()) await page.close();
        page = null;
    });

    async function openOverlay(payload) {
        await h.reset();
        page = await h.openPage();
        await h.openOverlay(page, payload || { mode: 'new' });
        await waitFor(() => ed.isOpen(page), { label: 'the editor' });
        await sleep(200);
    }
    const tryText = () => ed.inShadow(page, (root) => root.getElementById('tmTryResult').textContent);

    test('the mode shows From, To and Regex in place of the destination, and saves them', async () => {
        await openOverlay();
        await ed.fill(page, 'tmType', 'redirect');
        let visible = await ed.visibleFieldIds(page);
        expect(visible).toContain('tmRedirectMode');
        expect(visible).toContain('tmRedirect');
        expect(visible).not.toContain('tmReplaceFrom');
        expect(await ed.value(page, 'tmRedirectMode')).toBe('url');

        await ed.fill(page, 'tmRedirectMode', 'replace');
        visible = await ed.visibleFieldIds(page);
        expect(visible).toEqual(expect.arrayContaining(['tmReplaceFrom', 'tmReplaceTo', 'tmReplaceRegex']));
        expect(visible).not.toContain('tmRedirect');
        const labels = await ed.inShadow(page, (root) => ['tmRedirectMode', 'tmReplaceFrom', 'tmReplaceTo', 'tmReplaceRegex']
            .map((id) => root.getElementById(id).labels[0].textContent.replace(/\s+/g, ' ').trim()));
        expect(labels).toEqual(['Redirect', 'From*', 'To', 'Regex (From is a regular expression; use $1-$9 and $& in To)']);

        await ed.fill(page, 'tmName', 'Staging to local');
        await ed.fill(page, 'tmUrl', '*');
        await ed.fill(page, 'tmReplaceFrom', ' staging.example.com ');
        await ed.fill(page, 'tmReplaceTo', 'localhost:3000');
        await ed.click(page, 'tmSave');
        const [saved] = await waitFor(async () => {
            const rules = (await h.bg({ type: 'getRules' })).rules;
            return rules.length === 1 ? rules : null;
        }, { label: 'the rule to save' });
        expect(saved).toMatchObject({ type: 'redirect', appliesTo: 'all', redirect: { mode: 'replace', replace: { from: 'staging.example.com', to: 'localhost:3000' } } });
        expect(saved.redirect).not.toHaveProperty('destination');

        // Opened again, the form shows it; switched back to a destination, the replace settings go.
        await page.close();
        page = await h.openPage();
        await h.openOverlay(page, { mode: 'edit', rule: saved });
        await waitFor(() => ed.isOpen(page), { label: 'the editor again' });
        await sleep(200);
        expect([await ed.value(page, 'tmRedirectMode'), await ed.value(page, 'tmReplaceFrom'), await ed.value(page, 'tmReplaceTo'), await ed.value(page, 'tmReplaceRegex')])
            .toEqual(['replace', 'staging.example.com', 'localhost:3000', false]);
        await ed.fill(page, 'tmRedirectMode', 'url');
        await ed.fill(page, 'tmRedirect', 'https://localhost:3000/');
        await ed.click(page, 'tmSave');
        const [back] = await waitFor(async () => {
            const rules = (await h.bg({ type: 'getRules' })).rules;
            return rules[0] && rules[0].redirect && rules[0].redirect.destination ? rules : null;
        }, { label: 'the rule saved back' });
        expect(back.redirect).toEqual({ destination: 'https://localhost:3000/' });
    });

    test('Try a URL shows the rewritten URL, or why there is none', async () => {
        await openOverlay();
        await ed.fill(page, 'tmType', 'redirect');
        await ed.fill(page, 'tmRedirectMode', 'replace');
        await ed.fill(page, 'tmName', 'Try replace');
        await ed.fill(page, 'tmUrl', '*');
        await ed.fill(page, 'tmReplaceFrom', 'v(\\d+)');
        await ed.fill(page, 'tmReplaceTo', 'version$1');
        await ed.fill(page, 'tmReplaceRegex', true);
        await ed.fill(page, 'tmTryUrl', 'https://api.example.com/v2/users');
        await ed.click(page, 'tmTryCheck');
        await waitFor(async () => /would handle/.test(await tryText()), { label: 'the result' });
        const text = await tryText();
        expect(text).toContain('Rewritten URL: https://api.example.com/version2/users');
        expect(text).toContain('Replacing the regular expression v(\\d+) with "version$1" gives "https://api.example.com/version2/users".');

        await ed.fill(page, 'tmTryUrl', 'https://api.example.com/users');
        await ed.click(page, 'tmTryCheck');
        await waitFor(async () => /would not handle/.test(await tryText()), { label: 'the second result' });
        expect(await tryText()).toContain('No part of the URL matches the regular expression v(\\d+), so there is nothing to replace and the rule does not apply.');
    });

    test('a save the schema refuses puts the error on the field it is about', async () => {
        await openOverlay();
        await ed.fill(page, 'tmType', 'redirect');
        await ed.fill(page, 'tmRedirectMode', 'replace');
        await ed.fill(page, 'tmName', 'Bad regex');
        await ed.fill(page, 'tmUrl', '*');
        await ed.fill(page, 'tmReplaceFrom', '(x');
        await ed.fill(page, 'tmReplaceRegex', true);
        await ed.click(page, 'tmSave');
        await waitFor(async () => (await ed.errorText(page)).length > 0, { label: 'the error' });
        const marked = await ed.inShadow(page, (root) => ({
            invalid: root.getElementById('tmReplaceFrom').getAttribute('aria-invalid'),
            text: (root.getElementById('tmReplaceFromErr') || {}).textContent || ''
        }));
        expect(marked.invalid).toBe('true');
        expect(marked.text).toMatch(/^Replace from is not a valid regular expression/);
    });

    test('the mode has no WCAG A/AA violations (options host), and is reachable by keyboard', async () => {
        await h.reset();
        page = await h.browser.newPage();
        await page.setViewport({ width: 1100, height: 900 });
        await page.goto(h.extUrl('options/options.html?action=new'), { waitUntil: 'load' });
        await waitFor(() => ed.isOpen(page), { label: 'the editor to open' });
        await sleep(300);
        await ed.fill(page, 'tmType', 'redirect');
        await ed.fill(page, 'tmRedirectMode', 'replace');
        await ed.fill(page, 'tmReplaceRegex', true);
        await sleep(100);
        expect(await auditA11y(page)).toEqual([]);

        await ed.inShadow(page, (root) => root.getElementById('tmRedirectMode').focus());
        const order = [];
        for (let i = 0; i < 3; i++) {
            await page.keyboard.press('Tab');
            order.push(await ed.activeElementId(page));
        }
        expect(order).toEqual(['tmReplaceFrom', 'tmReplaceTo', 'tmReplaceRegex']);
    });
});
