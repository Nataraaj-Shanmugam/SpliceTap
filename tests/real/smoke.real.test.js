/**
 * Real-site smoke: SpliceTap against live public pages and APIs.
 *
 * The headless e2e suite proves behaviour against a local server; this one
 * proves the same paths survive real-world traffic — CDNs, compression,
 * HTTP/2, real CORS, sites' own CSPs. Opt-in (`npm run test:real`): it needs
 * network access to the hosts below.
 */

const { launchReal, pageFetch, pageXHR } = require('./harness');

const API = 'https://jsonplaceholder.typicode.com';

const mockRule = (id, url, body, extra = {}) => ({
    id,
    name: `Real ${id}`,
    enabled: true,
    type: 'mock',
    match: { url, method: '*' },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body, delay: 0, mode: 'static' },
    ...extra
});

describe('real sites: smoke', () => {
    let h;

    beforeAll(async () => { h = await launchReal(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await h.reset(); });

    test('a static mock answers fetch and XHR on a live origin; other calls stay real', async () => {
        await h.saveRule(mockRule('smoke-mock', `${API}/todos/1`, { mocked: true }));
        const { page } = await h.openReal(`${API}/`);
        try {
            await h.waitForRulesInPage(page, 'smoke-mock');

            const mocked = await pageFetch(page, `${API}/todos/1`);
            expect(mocked.status).toBe(200);
            expect(mocked.body).toEqual({ mocked: true });

            const xhr = await pageXHR(page, `${API}/todos/1`);
            expect(xhr.body).toEqual({ mocked: true });

            const real = await pageFetch(page, `${API}/todos/2`);
            expect(real.status).toBe(200);
            expect(real.body).toMatchObject({ id: 2, userId: 1 });
            expect(real.marker).toBeNull();
        } finally {
            await page.close();
        }
        expect(h.errors).toEqual([]);
    });

    test('patch mode merges into the real live response', async () => {
        await h.saveRule(mockRule('smoke-patch', `${API}/todos/3`, {}, {
            response: { headers: {}, delay: 0, mode: 'patch', patch: { title: 'patched' } }
        }));
        const { page } = await h.openReal(`${API}/`);
        try {
            await h.waitForRulesInPage(page, 'smoke-patch');
            const result = await pageFetch(page, `${API}/todos/3`);
            expect(result.status).toBe(200);
            expect(result.body).toMatchObject({ id: 3, userId: 1, title: 'patched' });
        } finally {
            await page.close();
        }
        expect(h.errors).toEqual([]);
    });

    test('with no rules, a real article loads without extension errors', async () => {
        const { page, log } = await h.openReal('https://en.wikipedia.org/wiki/HTTP');
        try {
            expect(log.status).toBe(200);
            expect(log.pageErrors).toEqual([]);
            expect(await page.$eval('#firstHeading', (el) => el.textContent.trim())).toBe('HTTP');
        } finally {
            await page.close();
        }
        expect(h.errors).toEqual([]);
    });
});
