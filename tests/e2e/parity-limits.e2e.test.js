/**
 * Documented limitations that stay (see PARITY.md), pinned as tests.
 *
 * These assert what SpliceTap does NOT do and does not plan to, where
 * Requestly does (or where the browser does not let an extension):
 *   a. mock and patch rules change fetch, XHR and EventSource bodies only,
 *      never a <script>, stylesheet or image;
 *   b. a delay rule does not hold back a <script> or an image;
 *   c. there is no Insert Script rule type;
 *   d. Map Local and file:// destinations are refused.
 *
 * If one of these is ever lifted the test fails, and PARITY.md has to be
 * updated with it rather than drifting. Limits that are planned to be lifted
 * (a header-only User-Agent) are listed in PARITY.md as planned and
 * deliberately not pinned here. (Import from a file, Host/Path operators and
 * Replace String, once planned here too, are done: P6-6, P6-5 and P6-7.)
 */

const { launch, pageFetch, waitFor, sleep } = require('./harness');

/** Load a <script> and report which asset ran, or 'error', and how long it took. */
function loadScript(page, src) {
    return page.evaluate((s) => new Promise((resolve) => {
        window.__assetFrom = undefined;
        window.__injectedByRule = undefined;
        const start = performance.now();
        const el = document.createElement('script');
        el.onload = () => resolve({ ran: window.__assetFrom, injected: window.__injectedByRule, ms: performance.now() - start });
        el.onerror = () => resolve({ ran: 'error', ms: performance.now() - start });
        el.src = s;
        document.head.appendChild(el);
    }), src);
}

/** Load an <img> and report whether it loaded, its size and how long it took. */
function loadImage(page, src) {
    return page.evaluate((s) => new Promise((resolve) => {
        const start = performance.now();
        const img = document.createElement('img');
        img.onload = () => resolve({ loaded: true, width: img.naturalWidth, ms: performance.now() - start });
        img.onerror = () => resolve({ loaded: false, ms: performance.now() - start });
        img.src = s;
    }), src);
}

/** Add a stylesheet and report the colour it gives #status. */
function loadStylesheet(page, href) {
    return page.evaluate((u) => new Promise((resolve) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.onload = () => resolve(window.getComputedStyle(document.getElementById('status')).color);
        link.onerror = () => resolve('error');
        link.href = u;
        document.head.appendChild(link);
    }), href);
}

const mockRule = (id, url, response) => ({
    id, name: `Mock ${id}`, enabled: true, type: 'mock',
    match: { url, method: '*' },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: {}, delay: 0, mode: 'static', ...response }
});

describe('documented limitations that remain (PARITY.md)', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });

    beforeEach(async () => {
        await h.reset();
        page = await h.openPage();
    });
    afterEach(async () => { if (page && !page.isClosed()) await page.close(); page = null; });

    describe('(a) mock and patch act on fetch, XHR and EventSource only', () => {
        test('a mock that matches a <script>, stylesheet and image leaves their real bodies alone', async () => {
            await h.saveRule(mockRule('lim-mock-js', '*/assets/app.js*', { headers: { 'Content-Type': 'application/javascript' }, body: 'window.__assetFrom = "mocked";' }));
            await h.saveRule(mockRule('lim-mock-css', '*/assets/style.css*', { headers: { 'Content-Type': 'text/css' }, body: '#status { color: rgb(9, 9, 9); }' }));
            await h.saveRule(mockRule('lim-mock-img', '*/assets/pixel.png*', { headers: { 'Content-Type': 'image/png' }, body: 'not a png' }));
            await h.waitForRulesInPage(page, ['lim-mock-js', 'lim-mock-css', 'lim-mock-img']);

            expect((await loadScript(page, '/assets/app.js')).ran).toBe('/assets/app.js');
            expect(await loadStylesheet(page, '/assets/style.css')).toBe('rgb(1, 2, 3)');
            expect(await loadImage(page, '/assets/pixel.png')).toMatchObject({ loaded: true, width: 1 });

            // The same rules do answer fetch, so the rules are live and the limit is the resource type.
            const viaFetch = await pageFetch(page, '/assets/app.js');
            expect(viaFetch.marker).toBe('true');
            expect(viaFetch.body).toBe('window.__assetFrom = "mocked";');
        });

        test('a patch rule that matches a <script> or an image does not change the real response', async () => {
            await h.saveRule(mockRule('lim-patch-js', '*/assets/app.js*', { mode: 'patch', patch: { a: 1 } }));
            await h.saveRule(mockRule('lim-patch-img', '*/assets/pixel.png*', { mode: 'patch', patch: { a: 1 } }));
            await h.waitForRulesInPage(page, ['lim-patch-js', 'lim-patch-img']);

            expect((await loadScript(page, '/assets/app.js')).ran).toBe('/assets/app.js');
            expect(await loadImage(page, '/assets/pixel.png')).toMatchObject({ loaded: true, width: 1 });
            const hits = (await h.bg({ type: 'getInterceptionLog' })).entries.filter((e) => /lim-patch/.test(e.ruleId || ''));
            expect(hits).toEqual([]);
        });
    });

    describe('(b) a delay rule does not delay a <script> or an image', () => {
        test('fetch is held for the delay; the same URLs loaded as a script and an image are not', async () => {
            await h.saveRule({
                id: 'lim-delay', name: 'Delay assets', enabled: true, type: 'delay', delayMs: 1500,
                match: { url: '*/assets/*', method: '*' }
            });
            await h.waitForRulesInPage(page, 'lim-delay');

            const viaFetch = await pageFetch(page, '/assets/app.js');
            expect(viaFetch.ms).toBeGreaterThanOrEqual(1400);

            const script = await loadScript(page, '/assets/app.js?s=1');
            expect(script.ran).toBe('/assets/app.js');
            expect(script.ms).toBeLessThan(1000);
            const image = await loadImage(page, '/assets/pixel.png?i=1');
            expect(image.loaded).toBe(true);
            expect(image.ms).toBeLessThan(1000);
        });
    });

    describe('(c) there is no Insert Script rule type', () => {
        test('the schema and the background refuse it, and nothing is stored', async () => {
            for (const type of ['insertScript', 'script', 'insert']) {
                const response = await h.bg({
                    type: 'saveRule',
                    rule: { id: 'lim-insert-' + type, name: 'Insert Script', enabled: true, type, match: { url: '*/page*', method: '*' }, script: 'document.title = "x"' }
                });
                expect(response.success).toBe(false);
                expect(JSON.stringify(response)).toMatch(/Unknown rule type/);
            }
            const rules = (await h.bg({ type: 'getRules' })).rules;
            expect(rules.filter((r) => /^lim-insert-/.test(r.id))).toEqual([]);
            await sleep(100);
            expect(await page.evaluate(() => document.title)).toBe('SpliceTap E2E');
        });
    });

    describe('(d) Map Local and file:// destinations are refused', () => {
        test.each([
            ['redirect', 'file:///etc/hostname'],
            ['redirect with all requests', 'file:///tmp/app.js']
        ])('a %s to %s is not saved', async (label, destination) => {
            const rule = {
                id: 'lim-file', name: 'Map Local', enabled: true, type: 'redirect',
                match: { url: '*/assets/app.js*', method: '*' }, redirect: { destination }
            };
            if (label.includes('all requests')) rule.appliesTo = 'all';
            const response = await h.bg({ type: 'saveRule', rule });
            expect(response.success).toBe(false);
            expect(JSON.stringify(response)).toMatch(/http or https/);
            const rules = (await h.bg({ type: 'getRules' })).rules;
            expect(rules.find((r) => r.id === 'lim-file')).toBeUndefined();
        });

        test('a Map Local type is not a rule type either', async () => {
            const response = await h.bg({
                type: 'saveRule',
                rule: { id: 'lim-local', name: 'Map Local', enabled: true, type: 'mapLocal', match: { url: '*/assets/app.js*', method: '*' }, file: '/tmp/app.js' }
            });
            expect(response.success).toBe(false);
            expect(JSON.stringify(response)).toMatch(/Unknown rule type/);
        });
    });

    test('ran without errors', async () => {
        await waitFor(async () => true, { label: 'noop' });
        expect(h.allErrors).toEqual([]);
    });
});
