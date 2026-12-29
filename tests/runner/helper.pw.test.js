/**
 * Feature 31, the test helper in a real browser through Playwright:
 *
 *   npx jest --config jest.runner.config.js
 *
 * Needs playwright-core (`npm install --no-save playwright-core`) and
 * SPLICETAP_CHROME, the path of a Chromium.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { splice, checkPage } = require('../../tools/runner');
const { cases, makeCalls, verdict, startSites, tableFile } = require('./table');
const { startPracticeApp } = require('../e2e/practice-app');

jest.setTimeout(120000);

let browser;
let sites;
beforeAll(async () => {
    sites = await startSites();
    browser = await chromium.launch({ executablePath: process.env.SPLICETAP_CHROME, args: ['--no-sandbox'] });
});
afterAll(async () => {
    if (browser) await browser.close();
    if (sites) await sites.close();
});

describe('the table', () => {
    let page;
    let s;
    const other = process.env.SPLICETAP_TABLE_OUT && fs.existsSync(path.resolve(process.env.SPLICETAP_TABLE_OUT)) ? JSON.parse(fs.readFileSync(path.resolve(process.env.SPLICETAP_TABLE_OUT), 'utf8')) : null;
    beforeAll(async () => {
        page = await (await browser.newContext()).newPage();
        s = await splice(page, tableFile(sites), { allowCode: true });
        await page.goto(sites.base);
    });
    test.each(cases.map((c) => [c.name, c]))('%s', async (name, c) => {
        const mine = sites.fill({ calls: c.calls, args: c.args, want: c.want });
        const got = c.run ? await page.evaluate(`(${c.run})(...${JSON.stringify(mine.args)})`) : await page.evaluate(makeCalls, mine.calls);
        const { wrong, plain } = verdict({ ...c, ...mine }, got);
        expect(wrong).toEqual([]);
        // Word for word what the extension gave, ports aside.
        const ports = (v) => JSON.stringify(v).replace(/(?:127\.0\.0\.1|localhost):\d+/g, 'HOST');
        if (!other) return;
        // Chrome's storage sorts the names inside a rule's JSON, a file does
        // not: JSON made from a rule's fields is compared as JSON.
        const same = (one) => { let json; try { json = JSON.parse(one.text); } catch (e) { return one; } return { ...one, text: json }; };
        if (/graphql|menu: (?:Errors|One field|Not auth)/i.test(name) && Array.isArray(plain)) expect(JSON.parse(ports(plain)).map(same)).toEqual(JSON.parse(ports(other[name])).map(same));
        else expect(ports(plain)).toBe(ports(other[name]));
    });
    test('what it tells the test: calls and rules used', async () => {
        const calls = s.calls('/api/c1/list');
        expect(calls).toMatchObject([{ method: 'GET', status: 400, rule: 'c1-0' }]);
        const { used, unused } = s.rulesUsed();
        console.log('unused:', unused.join());
        expect(used.length).toBeGreaterThan(90);
        expect(used.map((u) => u.name)).toEqual(expect.arrayContaining(['c1-0']));
    });
});

const mock = (id, body) => ({ id, name: id, enabled: true, type: 'mock', match: { url: '*/api/list*', method: '*' }, response: { mode: 'static', statusCode: 200, headers: {}, body } });

test('the very first call of a page, scenarios, steps across a reload, two pages at once', async () => {
    const http = require('http');
    const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(req.url === '/' ? '<script>fetch("/api/list").then((r) => r.text()).then((t) => { document.title = t; });</script>' : 'real'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const step = (id, body) => ({ id, name: id, mode: 'static', statusCode: 200, headers: {}, body, delay: 0 });
    const file = {
        format: 'splicetap', version: 3, needs: { app: '0.2.0' },
        rules: [{ ...mock('steps', 'one'), enabled: true, response: { ...mock('steps', 'one').response, variants: [step('a', 'one'), step('b', 'two')], active: 'a', steps: { list: [{ variant: 'a', until: { kind: 'calls', n: 1 } }, { variant: 'b' }], end: 'stay', keep: true } } }, { ...mock('other', 'other'), enabled: false }],
        scenarios: [{ id: 's', name: 'Other', rules: ['other'] }]
    };
    const context = await browser.newContext();
    try {
        const [a, b] = [await context.newPage(), await context.newPage()];
        await splice(a, file);
        const sb = await splice(b, file, { scenario: 'Other' });
        await Promise.all([a.goto(url), b.goto(url)]);
        const title = (p, t) => p.waitForFunction((x) => document.title === x, t, { timeout: 5000 });
        await title(a, 'one');
        await title(b, 'other');
        await a.waitForTimeout(400); // the count is told a moment later, as in the extension
        await a.reload();
        await title(a, 'two');
        await sb.use(null);
        expect(await b.evaluate(() => fetch('/api/list').then((r) => r.text()))).toBe('one');
        await sb.stop();
        expect(await b.evaluate(() => fetch('/api/list').then((r) => r.text()))).toBe('real');
    } finally {
        await context.close();
        server.close();
    }
});

test('a link to a server that is not running fails, and the call says why', async () => {
    const page = await browser.newPage();
    const s = await splice(page, { format: 'splicetap', version: 3, needs: { app: '0.2.0' }, rules: [{ id: 'l', name: 'l', enabled: true, type: 'redirect', match: { url: '*/api/*', method: '*', pageDomains: ['127.0.0.1', 'localhost'] }, redirect: { destination: 'http://localhost:9', via: 'splicetap' } }] });
    await page.goto(sites.base);
    expect(await page.evaluate(() => fetch('/api/x/list').then(() => 'answered', (e) => e.name))).toBe('TypeError');
    await page.waitForTimeout(200);
    expect(JSON.stringify(s.calls('/api/x/list'))).toMatch(/nothing is running at this address/);
    await page.close();
});

test('checkPage: a weak page is reported, a good one is not, and nothing is written', async () => {
    const app = await startPracticeApp();
    try {
        const run = async (where) => {
            const page = await browser.newPage();
            const got = await checkPage(page, { reach: (p) => p.goto(app.url + where), states: ['500', 'empty'], calls: (r) => /orders/.test(r.url) });
            await page.close();
            return got;
        };
        const [good, weak] = await Promise.all([run('/good/1'), run('/weak/2')]);
        expect(good.cases.map((c) => [c.state, c.word])).toEqual([['500', 'Nothing noticed'], ['empty', 'Look here']]);
        expect(weak.cases[0]).toMatchObject({ word: 'Look here' });
        expect(weak.cases[0].clues.join()).toMatch(/undefined/);
        expect(weak.cases[0].picture.length).toBeGreaterThan(1000);
        const page = await browser.newPage();
        await expect(checkPage(page, { reach: (p) => p.goto(app.url + '/weak/1'), states: ['500'], failOn: [/shows no text/] })).rejects.toThrow(/look at/);
        await page.close();
    } finally {
        await app.close();
    }
});
