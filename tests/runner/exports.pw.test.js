/** Feature 31: the exported files run unedited, each in its own tool. Needs @playwright/test and msw. */
const fs = require('fs');
const path = require('path');
const execFile = require('util').promisify(require('child_process').execFile);
const { chromium } = require('playwright-core');
const { exportCode } = require('../../src/exporters/code');
const { write, serve, callAll, WANT, BASE } = require('./exports');

jest.setTimeout(120000);
const ROOT = path.resolve(__dirname, '..', '..');

let server;
let folder;
beforeAll(() => {
    server = serve();
    folder = fs.mkdtempSync(path.join(ROOT, '.exports-'));
    write(folder);
});
afterAll(() => {
    server.close();
    fs.rmSync(folder, { recursive: true, force: true });
});

const TITLE = "\\n    await expect(page).toHaveTitle('All 15 right');";

test('Playwright runs the spec', async () => {
    fs.writeFileSync(path.join(folder, 'playwright.config.js'), `module.exports = { testDir: '.', testMatch: 'look.spec.js', use: { launchOptions: { executablePath: ${JSON.stringify(process.env.SPLICETAP_CHROME)} } } };`);
    // Unedited: a second test only looks at what the first file's setUp did.
    fs.writeFileSync(path.join(folder, 'look.spec.js'), `const { test, expect } = require('@playwright/test');
const { setUp } = require('./fifteen-rules.spec.js');
test('the page is right', async ({ page }) => {
    await setUp(page);
    await page.goto('${BASE}/');${TITLE.replace(/\\n/, '\n')}
});`);
    // Not the Sync kind: the site they talk to runs in this process. Playwright
    // refuses to run where it sees Jest's own mark.
    const { JEST_WORKER_ID: _jest, ...env } = process.env;
    const { stdout: out } = await execFile('npx', ['playwright', 'test', '--config', path.join(folder, 'playwright.config.js'), '--reporter', 'line'], { cwd: ROOT, encoding: 'utf8', env }).catch((e) => ({ stdout: e.stdout + e.stderr }));
    expect(out).toMatch(/2 passed/);
});

test('a watch exported as a test passes on one POST and fails on two, and on a wrong amount', async () => {
    const watches = (amount) => [{ id: 'w', name: 'One POST', match: { url: '*/api/pay*', method: 'POST' }, checks: [{ kind: 'count', op: 'exactly', n: 1 }, { kind: 'body', path: 'amount', op: 'equals', value: amount }] }];
    const { JEST_WORKER_ID: _jest, ...env } = process.env;
    const run = async (name, times, amount) => {
        const dir = path.join(folder, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'playwright.config.js'), `module.exports = { testDir: '.', use: { launchOptions: { executablePath: ${JSON.stringify(process.env.SPLICETAP_CHROME)} } } };`);
        const made = exportCode({ tool: 'playwright', title: 'Pay once', rules: [], start: `${BASE}/pay?times=${times}`, watches: watches(amount) });
        fs.writeFileSync(path.join(dir, 'pay.spec.js'), made.text);
        return (await execFile('npx', ['playwright', 'test', '--config', path.join(dir, 'playwright.config.js'), '--reporter', 'line'], { cwd: ROOT, encoding: 'utf8', env }).catch((e) => ({ stdout: e.stdout + e.stderr }))).stdout;
    };
    expect(await run('once', 1, 499)).toMatch(/1 passed/);
    const twice = await run('twice', 2, 499);
    expect(twice).toMatch(/1 failed/);
    expect(twice).toMatch(/One POST/);
    expect(await run('amount', 1, 500)).toMatch(/1 failed/);
});

test('MSW 2 takes the handlers', async () => {
    const run = path.join(folder, 'run.js');
    fs.writeFileSync(run, `const { setupServer } = require('msw/node');
const { handlers } = require('./fifteen-rules.handlers.js');
const server = setupServer(...handlers);
server.listen({ onUnhandledRequest: 'bypass' });
(${callAll})(${JSON.stringify(BASE)}).then((got) => { console.log(JSON.stringify(got)); server.close(); });`);
    const { stdout: out } = await execFile('node', [run], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '' } });
    expect(JSON.parse(out)).toEqual(WANT);
});

test('Playwright plays the HAR file', async () => {
    const browser = await chromium.launch({ executablePath: process.env.SPLICETAP_CHROME, args: ['--no-sandbox'] });
    try {
        const page = await browser.newPage();
        await page.routeFromHAR(path.join(folder, 'shop.har'), { notFound: 'fallback' });
        await page.goto(BASE + '/');
        expect(await page.evaluate(() => fetch('/recorded').then((r) => r.text()))).toBe('from the HAR file');
    } finally {
        await browser.close();
    }
});
