/**
 * P6-5, in a real browser: URL operators (match.urlKey, match.urlOperator,
 * match.caseSensitive). In-page mocks with a host Equals, a path Contains and
 * a case-sensitive regex against the harness's local server; a header rule
 * with a host Equals, compiled for Chrome's network layer and read back from
 * the server's echo; and the editor's Match / Operator / Case sensitive
 * controls with Try a URL, plus axe on them.
 *
 * The harness serves one port on two hosts: 127.0.0.1 and localhost. A page
 * on each tells a host condition's match from its miss.
 */

const { launch, pageFetch, pageXHR, waitFor, sleep, auditA11y } = require('./harness');
const ed = require('./editor-driver');

const mock = (id, match, body) => ({
    id, name: id, enabled: true, type: 'mock', match: { method: '*', ...match },
    response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: body || { mocked: id }, delay: 0 }
});

describe('P6-5: URL operators in the page and on the network', () => {
    let h;
    let page;
    let port;

    beforeAll(async () => {
        h = await launch();
        port = new URL(h.baseUrl).port;
    });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => {
        if (page && !page.isClosed()) await page.close();
        page = null;
    });

    async function setRules(rules) {
        await h.reset();
        for (const rule of rules) await h.saveRule(rule);
    }
    async function openOn(host) {
        page = await h.browser.newPage();
        await page.goto(`http://${host}:${port}/page`, { waitUntil: 'load' });
        return page;
    }

    test('a host Equals mock answers on that host only', async () => {
        await setRules([mock('host-eq', { url: '127.0.0.1', urlKey: 'host', urlOperator: 'equals' })]);
        await openOn('127.0.0.1');
        await h.waitForRulesInPage(page, ['host-eq']);
        const onHost = await pageFetch(page, '/api/px65-host');
        expect(onHost.body).toEqual({ mocked: 'host-eq' });
        expect((await pageXHR(page, '/api/px65-host')).body).toEqual({ mocked: 'host-eq' });
        await page.close();

        await openOn('localhost');
        await h.waitForRulesInPage(page, ['host-eq']);
        const elsewhere = await pageFetch(page, '/api/px65-host');
        expect(elsewhere.body).toMatchObject({ real: true, path: '/api/px65-host' });
    });

    test('a path Contains mock looks at the path, not the query string', async () => {
        await setRules([mock('path-has', { url: '/px65-path/', urlKey: 'path', urlOperator: 'contains' })]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['path-has']);
        expect((await pageFetch(page, '/api/px65-path/users?x=1')).body).toEqual({ mocked: 'path-has' });
        expect((await pageFetch(page, '/api/PX65-PATH/users')).body).toEqual({ mocked: 'path-has' }); // case-insensitive by default
        expect((await pageFetch(page, '/api/other?next=/px65-path/')).body).toMatchObject({ real: true });
        // An absolute URL to the same path matches too.
        expect((await pageFetch(page, h.baseUrl + '/api/px65-path/abs')).body).toEqual({ mocked: 'path-has' });
    });

    test('a case-sensitive regex tells /CaseTest from /casetest; without the box ticked both match', async () => {
        await setRules([
            mock('cs', { url: '/api/px65/CaseTest$', urlKey: 'path', urlOperator: 'regex', caseSensitive: true }),
            mock('ci', { url: '/api/px65-ci/CaseTest$', urlKey: 'path', urlOperator: 'regex' })
        ]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['cs', 'ci']);
        expect((await pageFetch(page, '/api/px65/CaseTest')).body).toEqual({ mocked: 'cs' });
        expect((await pageFetch(page, '/api/px65/casetest')).body).toMatchObject({ real: true });
        expect((await pageXHR(page, '/api/px65/casetest')).body).toMatchObject({ real: true });
        expect((await pageFetch(page, '/api/px65-ci/casetest')).body).toEqual({ mocked: 'ci' });
    });

    test('a URL Equals is the whole URL, query string included', async () => {
        await setRules([mock('url-eq', { url: '/api/px65-eq?a=1', urlOperator: 'equals' })]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['url-eq']);
        expect((await pageFetch(page, '/api/px65-eq?a=1')).body).toEqual({ mocked: 'url-eq' });
        expect((await pageFetch(page, '/api/px65-eq?a=12')).body).toMatchObject({ real: true });
        expect((await pageFetch(page, '/api/px65-eq')).body).toMatchObject({ real: true });
    });

    test('a header rule with a host Equals: Chrome adds the header on that host only', async () => {
        await setRules([{
            id: 'hdr-host', name: 'hdr-host', enabled: true, type: 'headers',
            match: { url: 'localhost', urlKey: 'host', urlOperator: 'equals', method: '*' },
            headersMod: { request: [{ op: 'set', name: 'X-Px65', value: 'host-equals' }] }
        }]);
        const [registered] = await h.extensionEval(() => chrome.declarativeNetRequest.getDynamicRules());
        expect(registered.condition).toMatchObject({ requestDomains: ['localhost'], isUrlFilterCaseSensitive: false });
        expect(registered.condition.regexFilter).toMatch(/^\^/);

        await openOn('localhost');
        const onHost = await pageFetch(page, '/echo?n=1');
        expect(onHost.body.headers['x-px65']).toBe('host-equals');
        await page.close();

        await openOn('127.0.0.1');
        const elsewhere = await pageFetch(page, '/echo?n=2');
        expect(elsewhere.body.real).toBe(true);
        expect(elsewhere.body.headers['x-px65']).toBeUndefined();
    });

    test('a header rule with a case-sensitive path Equals', async () => {
        await setRules([{
            id: 'hdr-path', name: 'hdr-path', enabled: true, type: 'headers',
            match: { url: '/echo/Px65', urlKey: 'path', urlOperator: 'equals', caseSensitive: true, method: '*' },
            headersMod: { request: [{ op: 'set', name: 'X-Px65', value: 'path-equals' }] }
        }]);
        page = await h.openPage();
        expect((await pageFetch(page, '/echo/Px65?q=1')).body.headers['x-px65']).toBe('path-equals');
        expect((await pageFetch(page, '/echo/px65')).body.headers['x-px65']).toBeUndefined();
        expect((await pageFetch(page, '/echo/Px65/more')).body.headers['x-px65']).toBeUndefined();
    });

    test('a rule saved without the new fields behaves as before', async () => {
        await setRules([mock('old', { url: '*/api/px65-old*' })]);
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['old']);
        expect((await pageFetch(page, '/api/PX65-OLD/x')).body).toEqual({ mocked: 'old' });
        const stored = (await h.bg({ type: 'getRules' })).rules[0];
        expect(stored.match).toEqual({ url: '*/api/px65-old*', method: '*' });
    });
});

describe('P6-5: the editor\'s Match, Operator and Case sensitive controls', () => {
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

    test('the controls are labelled, follow the selection, and save only what differs from the defaults', async () => {
        await openOverlay();
        const labels = await ed.inShadow(page, (root) => ['tmUrlKey', 'tmUrlOp', 'tmUrlCase'].map((id) => {
            const el = root.getElementById(id);
            return { id, value: el.type === 'checkbox' ? el.checked : el.value, label: el.labels && el.labels[0] ? el.labels[0].textContent.trim() : null };
        }));
        expect(labels).toEqual([
            { id: 'tmUrlKey', value: 'url', label: 'Match' },
            { id: 'tmUrlOp', value: 'auto', label: 'Operator' },
            { id: 'tmUrlCase', value: false, label: 'Case sensitive' }
        ]);
        const placeholder = () => ed.inShadow(page, (root) => [root.getElementById('tmUrl').placeholder, root.getElementById('tmUrlHint').textContent]);
        expect(await placeholder()).toEqual(['*/api/users*', 'Use * for wildcards, or wrap in /.../ for regex.']);
        await ed.fill(page, 'tmUrlKey', 'host');
        await ed.fill(page, 'tmUrlOp', 'equals');
        const [hostPlaceholder, hostHint] = await placeholder();
        expect(hostPlaceholder).toBe('api.example.com');
        expect(hostHint).toMatch(/^This host exactly \(not its subdomains\), without the port\./);

        await ed.fill(page, 'tmName', 'Host equals');
        await ed.fill(page, 'tmUrl', '127.0.0.1');
        await ed.fill(page, 'tmUrlCase', true);
        await ed.fill(page, 'tmBody', '{"ok": true}');
        await ed.click(page, 'tmSave');
        // PER-61: a mock on a host Equals answers that whole site, so the
        // first Save is held with the warning; the second keeps it.
        const warning = await waitFor(async () => ed.inShadow(page, (root) => {
            const note = root.getElementById('tmWholeSite');
            return note && !note.hidden ? note.textContent : null;
        }), { label: 'the whole-site warning' });
        expect(warning).toMatch(/127\.0\.0\.1/);
        await ed.click(page, 'tmSave');
        const [saved] = await waitFor(async () => {
            const rules = (await h.bg({ type: 'getRules' })).rules;
            return rules.length === 1 ? rules : null;
        }, { label: 'the rule to save' });
        expect(saved.match).toEqual({ url: '127.0.0.1', urlKey: 'host', urlOperator: 'equals', caseSensitive: true, method: '*' });

        // Opened again, the form shows what was saved; put back to the defaults, the fields go.
        await page.close();
        page = await h.openPage();
        await h.openOverlay(page, { mode: 'edit', rule: saved });
        await waitFor(() => ed.isOpen(page), { label: 'the editor again' });
        await sleep(200);
        expect([await ed.value(page, 'tmUrlKey'), await ed.value(page, 'tmUrlOp'), await ed.value(page, 'tmUrlCase')]).toEqual(['host', 'equals', true]);
        await ed.fill(page, 'tmUrlKey', 'url');
        await ed.fill(page, 'tmUrlOp', 'auto');
        await ed.fill(page, 'tmUrlCase', false);
        await ed.fill(page, 'tmUrl', '*/api/px65-back*');
        await ed.click(page, 'tmSave');
        const [back] = await waitFor(async () => {
            const rules = (await h.bg({ type: 'getRules' })).rules;
            return rules[0] && rules[0].match.url === '*/api/px65-back*' ? rules : null;
        }, { label: 'the rule saved back' });
        expect(back.match).toEqual({ url: '*/api/px65-back*', method: '*' });
    });

    test('Try a URL says which part was compared, and how', async () => {
        await openOverlay();
        await ed.fill(page, 'tmName', 'Try host');
        await ed.fill(page, 'tmUrlKey', 'host');
        await ed.fill(page, 'tmUrlOp', 'equals');
        await ed.fill(page, 'tmUrl', 'api.example.com');
        await ed.fill(page, 'tmTryUrl', 'https://api.example.com:8443/v1/users');
        await ed.click(page, 'tmTryCheck');
        await waitFor(async () => /would handle/.test(await tryText()), { label: 'the result' });
        expect(await tryText()).toContain('The host "api.example.com" equals "api.example.com".');

        await ed.fill(page, 'tmUrlKey', 'path');
        await ed.fill(page, 'tmUrlOp', 'contains');
        await ed.fill(page, 'tmUrlCase', true);
        await ed.fill(page, 'tmUrl', '/V1/');
        await ed.click(page, 'tmTryCheck');
        await waitFor(async () => /would not handle/.test(await tryText()), { label: 'the second result' });
        expect(await tryText()).toContain('The path "/v1/users" does not contain "/V1/" (case-sensitive).');
    });

    test('a save the schema refuses puts the error on the control it is about', async () => {
        await openOverlay();
        await ed.fill(page, 'tmName', 'Port');
        await ed.fill(page, 'tmUrlKey', 'host');
        await ed.fill(page, 'tmUrl', 'localhost:3000');
        await ed.fill(page, 'tmBody', '{}');
        await ed.click(page, 'tmSave');
        await waitFor(async () => (await ed.errorText(page)).length > 0, { label: 'the error' });
        const marked = await ed.inShadow(page, (root) => ({
            invalid: root.getElementById('tmUrl').getAttribute('aria-invalid'),
            text: (root.getElementById('tmUrlErr') || {}).textContent || ''
        }));
        expect(marked.invalid).toBe('true');
        expect(marked.text).toMatch(/The host is compared without its port/);
    });

    test('the controls have no WCAG A/AA violations (options host), and are reachable by keyboard', async () => {
        await h.reset();
        page = await h.browser.newPage();
        await page.setViewport({ width: 1100, height: 900 });
        await page.goto(h.extUrl('options/options.html?action=new'), { waitUntil: 'load' });
        await waitFor(() => ed.isOpen(page), { label: 'the editor to open' });
        await sleep(300);
        await ed.fill(page, 'tmUrlKey', 'path');
        await ed.fill(page, 'tmUrlOp', 'regex');
        await ed.fill(page, 'tmUrlCase', true);
        await sleep(100);
        expect(await auditA11y(page)).toEqual([]);

        // Tab from the URL field reaches Match, then Operator, then Case sensitive.
        await ed.inShadow(page, (root) => root.getElementById('tmUrl').focus());
        const order = [];
        for (let i = 0; i < 3; i++) {
            await page.keyboard.press('Tab');
            order.push(await ed.activeElementId(page));
        }
        expect(order).toEqual(['tmUrlKey', 'tmUrlOp', 'tmUrlCase']);
    });
});
