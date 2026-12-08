/**
 * Real-site harness: the unpacked extension in a real Chrome, against live
 * public sites and APIs instead of the local test server.
 *
 * Not part of `npm test` or CI: results depend on third-party sites and on
 * network access. Run with `npm run test:real` (headful under xvfb-run when
 * SPLICETAP_E2E_HEADFUL=1). Requests leave through the HTTPS proxy in
 * HTTPS_PROXY when one is set.
 *
 * Builds on tests/e2e/harness.js: `launchReal()` returns everything `launch()`
 * does (bg, saveRule, waitForRulesInPage, control page, error collection) plus
 * helpers for real pages. `launchBaseline()` starts the same Chrome without
 * the extension, so a difference between the two is the extension's doing.
 */

const puppeteer = require('puppeteer');
const { launch, pageFetch, pageXHR, waitFor, sleep } = require('../e2e/harness');

function proxyArgs() {
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
    return proxy ? [`--proxy-server=${proxy}`, '--proxy-bypass-list=127.0.0.1;localhost;<-loopback>'] : [];
}

const headless = () => process.env.SPLICETAP_E2E_HEADFUL !== '1';

/** Chrome with SpliceTap loaded, wired for real sites. */
async function launchReal(options = {}) {
    const h = await launch({ ...options, args: [...proxyArgs(), ...(options.args || [])] });
    return { ...h, openReal: (url, o) => openReal(h.browser, url, o) };
}

/** The same Chrome without the extension: the control for A/B comparisons. */
async function launchBaseline() {
    const browser = await puppeteer.launch({
        headless: headless(),
        pipe: true,
        args: ['--no-first-run', '--no-default-browser-check', ...proxyArgs()]
    });
    return { browser, openReal: (url, o) => openReal(browser, url, o), close: () => browser.close() };
}

/**
 * Open a real URL and record what the page did: console errors, uncaught
 * exceptions, failed requests and every response's status. `log` keeps
 * growing after the call returns, so a test can act on the page and read it
 * again.
 */
async function openReal(browser, url, { waitUntil = 'networkidle2', timeout = 45000 } = {}) {
    const page = await browser.newPage();
    const log = { console: [], pageErrors: [], failed: [], responses: [] };
    page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') log.console.push({ type: m.type(), text: m.text() });
    });
    page.on('pageerror', (e) => log.pageErrors.push(String(e && e.message || e)));
    page.on('requestfailed', (r) => log.failed.push({
        url: r.url(), type: r.resourceType(), error: r.failure() && r.failure().errorText
    }));
    page.on('response', (r) => log.responses.push({
        url: r.url(), status: r.status(), type: r.request().resourceType(), fromSW: r.fromServiceWorker()
    }));
    const start = Date.now();
    const response = await page.goto(url, { waitUntil, timeout });
    log.loadMs = Date.now() - start;
    log.status = response ? response.status() : null;
    return { page, log };
}

module.exports = { launchReal, launchBaseline, openReal, proxyArgs, pageFetch, pageXHR, waitFor, sleep };
