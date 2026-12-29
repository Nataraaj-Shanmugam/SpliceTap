/**
 * What the journeys-*.e2e.test.js files share: a popup opened "over" a page,
 * the things people read in it, and the setups the harness does not have.
 *
 * Nothing here answers for the extension. The one thing a test has to supply
 * is which tab is active: a popup opened from the toolbar is over the page's
 * tab, while one opened by a test is a tab itself and would find itself.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { waitFor } = require('./harness');
const ed = require('./editor-driver');

const POPUP_SIZE = { width: 400, height: 600 };

/** Chrome's own description of a page's tab. */
function tabOf(h, page) {
    const url = page.url().startsWith('chrome-error:') ? null : page.url();
    return tabAt(h, url);
}

function tabAt(h, url) {
    return waitFor(() => h.extensionEval(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u) || null, url), { label: 'a tab at ' + url });
}

/** Open the popup over `on` (a page, or a tab as tabAt gives it), or on its own. */
async function openPopup(h, on) {
    const tab = on && typeof on.url === 'function' ? await tabOf(h, on) : on || null;
    const popup = await h.browser.newPage();
    popup.on('pageerror', (e) => h.record({ where: 'popup', text: 'pageerror: ' + e.message }));
    popup.on('console', (m) => { if (m.type() === 'error') h.record({ where: 'popup', text: m.text() }); });
    await popup.setViewport(POPUP_SIZE);
    // A test cannot look into Chrome's own side panel, so the browser says no
    // and the same page opens in a tab. (With a real one: plan-popup.e2e.test.js.)
    await popup.evaluateOnNewDocument(() => { chrome.sidePanel.open = async () => { throw new Error('No side panel in this test'); }; });
    if (tab) {
        await popup.evaluateOnNewDocument((active) => {
            const query = chrome.tabs.query.bind(chrome.tabs);
            chrome.tabs.query = async (q) => (q && q.active ? [active] : query(q));
        }, tab);
    }
    await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
    await popup.waitForFunction(() => document.body.classList.contains('loaded'));
    await popup.evaluate(() => window.SpliceTapPopupHere.first);
    return popup;
}

const textOf = (page, selector) => page.$eval(selector, (el) => el.textContent.replace(/\s+/g, ' ').trim());
const shown = (page, selector) => page.evaluate((s) => {
    const el = document.querySelector(s);
    return !!el && el.getClientRects().length > 0;
}, selector);
const toasts = (popup) => popup.$$eval('.toast:not(.closing) .toast-message', (els) => els.map((e) => e.textContent));
const untilToast = (popup, pattern) => waitFor(async () => (await toasts(popup)).find((t) => pattern.test(t)), { label: `a message like ${pattern}` });
const cardNames = (popup) => popup.$$eval('.rule-card .rule-name-btn', (els) => els.map((e) => e.firstChild.textContent));
const actionOn = (id, action) => `.rule-action[data-action="${action}"][data-rule-id="${id}"]`;

/** Click something that closes the popup, and wait until it has. */
async function clickAndClose(popup, selector) {
    const closed = new Promise((resolve) => popup.once('close', resolve));
    await popup.click(selector).catch((error) => { if (!popup.isClosed()) throw error; });
    await closed;
}

const editorOpen = (page) => waitFor(async () => { await ed.findPanel(page); return ed.isOpen(page); }, { timeout: 10000, label: 'the editor to open' });
async function editorClosed(page) {
    await waitFor(async () => !(await ed.isOpen(page)), { label: 'the editor to close' }).catch(async (error) => {
        throw new Error(`${error.message}; the editor says: ${await ed.errorText(page).catch(() => '?')}`);
    });
}

/**
 * Click in the open editor, at a control (by id) or at a point outside the
 * form, once the pointer is seen to be over it. The editor's frame takes a
 * moment after opening before Chrome sends it the mouse, and its lists and tip
 * arrive a little later and move the rest down.
 */
async function press(page, target) {
    const at = typeof target === 'string' ? null : target;
    const over = () => ed.inShadow(page, (root, id) => {
        const el = id ? root.getElementById(id) : root.querySelector('.tm-backdrop');
        const r = el.getBoundingClientRect();
        el.scrollIntoView({ block: 'center' });
        const s = el.getBoundingClientRect();
        return { x: s.x + s.width / 2, y: s.y + s.height / 2, ready: el.matches(':hover') && r.x === s.x && r.y === s.y };
    }, at ? null : target);
    await ed.where(page).bringToFront();
    let wiggle = 0;
    await waitFor(async () => {
        const now = await over();
        if (now.ready) return true;
        wiggle = 1 - wiggle; // a pointer that does not move sends nothing
        await ed.where(page).mouse.move((at ? at.x : now.x) + wiggle, at ? at.y : now.y);
        return false;
    }, { label: `the pointer to be over ${at ? 'the page around the form' : '#' + target}` });
    await ed.where(page).mouse.down();
    await ed.where(page).mouse.up();
}

const storedRules = async (h) => (await h.bg({ type: 'getRules' })).rules;
const storedGroups = async (h) => (await h.bg({ type: 'getRules' })).groups;

/** The manager at one of its sections. */
async function openManager(h, section) {
    const manager = await h.browser.newPage();
    manager.on('pageerror', (e) => h.record({ where: 'manager', text: 'pageerror: ' + e.message }));
    await manager.setViewport({ width: 1200, height: 900 });
    await manager.goto(h.extUrl(`options/options.html#${section}`), { waitUntil: 'load' });
    await manager.waitForSelector('#main h2');
    return manager;
}

/** Give the manager a file's text, as a paste does. Its answer is a review, or #importError. */
async function readIn(manager, text) {
    await manager.waitForSelector('#paste');
    await manager.$eval('#paste', (el, v) => { el.value = v; }, text);
    await manager.click('#readPaste');
    await manager.waitForSelector('#review, #importError', { timeout: 10000 });
}

/**
 * Bring a file in, with its folders and what is on in it (`keep`), or as it
 * comes otherwise: off, in a new folder. Returns what the review said.
 */
async function bringIn(manager, text, { keep = true } = {}) {
    await readIn(manager, text);
    const review = await textOf(manager, '#main');
    if (keep && await manager.$('#keepAsItWas')) await manager.click('#keepAsItWas');
    await manager.click('#bringIn');
    await manager.waitForSelector('#broughtIn', { timeout: 10000 });
    return review;
}

/** Export what is chosen: through the one screen that everything passes on its way out. */
async function exportFile(h, manager) {
    await manager.click('#exportGo');
    await manager.waitForSelector('dialog[open] .primary');
    return download(h, manager, 'dialog[open] .primary');
}

/** Save the file a click downloads, and return its name and text. */
async function download(h, page, selector) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-download-'));
    const cdp = await h.browser.target().createCDPSession();
    try {
        await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true });
        await page.click(selector);
        const name = await waitFor(() => fs.readdirSync(dir).find((f) => !f.endsWith('.crdownload')), { timeout: 8000, label: 'the downloaded file' });
        return { name, text: fs.readFileSync(path.join(dir, name), 'utf8') };
    } finally {
        await cdp.detach().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * A tab whose page never loaded, because its server is not up yet: Chrome runs
 * no content script there. start() brings the server up.
 */
async function openUnreachable(h) {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': req.url.startsWith('/api/') ? 'application/json' : 'text/html' });
        res.end(req.url.startsWith('/api/') ? '{"real":true}' : '<!doctype html><title>Late</title><h1>Late</h1>');
    });
    const listen = (port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    await listen(0);
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));

    const url = `http://127.0.0.1:${port}/late`;
    const page = await h.browser.newPage();
    await page.goto(url).catch(() => {}); // refused: that is the point
    return {
        page,
        host: `127.0.0.1:${port}`,
        tab: await tabAt(h, url),
        start: () => listen(port),
        async close() {
            if (!page.isClosed()) await page.close();
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        }
    };
}

/** Fire one of the background worker's Chrome events with real arguments. */
const fireInWorker = (h, api, event, ...args) => h.worker.evaluate((a, e, list) => {
    chrome[a][e].dispatch(...list);
}, api, event, args);

/**
 * The extension with webRequest already granted, the state after someone has
 * said yes to Chrome's question, which a test cannot answer. (The same copy as
 * feat-network.e2e.test.js makes.)
 */
function copyWithWebRequest() {
    const { buildAllowlist, ROOT } = require('../../scripts/package-extension');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-journeys-'));
    for (const rel of buildAllowlist(manifest)) {
        const to = path.join(dir, rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(ROOT, rel), to);
    }
    manifest.permissions = manifest.permissions.concat('webRequest');
    delete manifest.optional_permissions;
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    return { dir, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const mock = (id, over = {}) => ({
    id, name: `Rule ${id}`, enabled: true, type: 'mock',
    match: { url: `*/api/${id}*`, method: '*' },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { mocked: id }, delay: 0, mode: 'static' },
    ...over
});

module.exports = {
    tabAt, openPopup, textOf, shown, toasts, untilToast, cardNames, actionOn, clickAndClose, editorOpen, editorClosed, press,
    storedRules, storedGroups, openManager, readIn, bringIn, exportFile, download, openUnreachable, fireInWorker, copyWithWebRequest, mock
};
