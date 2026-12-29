/** What the plan-*.e2e.test.js files share (features 1 to 35). */
const { waitFor, pageFetch } = require('./harness');

const mock = (id, match, response = {}, extra = {}) => ({
    id, name: id, enabled: true, type: 'mock', match: { method: '*', ...(typeof match === 'string' ? { url: match } : { url: '*', ...match }) },
    response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: '', ...response }, ...extra
});

/** Everything back to an empty SpliceTap, scenarios and tabs included. */
async function clean(h) {
    await h.bg({ type: 'resetAll' });
    h.requests.length = 0;
    h.errors.length = 0;
}

const ok = async (h, message) => {
    const answer = await h.bg(message);
    if (!answer || answer.success === false) throw new Error(`${message.type}: ${JSON.stringify(answer)}`);
    return answer;
};

async function tabId(h, page) {
    const mark = 'tab-' + Math.random().toString(36).slice(2);
    const url = page.url();
    const title = await page.title();
    await page.evaluate((m) => { document.title = m; }, mark);
    const tab = await waitFor(() => h.extensionEval(async (m) => (await chrome.tabs.query({})).find((t) => t.title === m) || null, mark), { label: 'the tab of ' + url });
    await page.evaluate((t) => { document.title = t; }, title);
    return tab.id;
}

/**
 * A connection to a tab, as the side panel makes one. Lives in the control
 * page: { send(message), got(type), last(type), close() }.
 */
async function connect(h, id) {
    const key = 'port' + Math.random().toString(36).slice(2);
    await h.extensionEval((tab, k) => {
        const port = chrome.tabs.connect(tab, { name: 'splicetap-calls' });
        const got = [];
        port.onMessage.addListener((m) => got.push(m));
        window[k] = { port, got, beat: setInterval(() => { try { port.postMessage({ type: 'beat' }); } catch (e) { /* closed */ } }, 1000) };
    }, id, key);
    const got = (type) => h.extensionEval((k, t) => window[k].got.filter((m) => m.type === t), key, type);
    const conn = {
        send: (message) => h.extensionEval((k, m) => { window[k].port.postMessage(m); }, key, message),
        got,
        last: async (type) => (await got(type)).pop(),
        until: (type, test = () => true) => waitFor(async () => (await got(type)).filter(test).pop() || null, { label: `a "${type}" message` }),
        close: () => h.extensionEval((k) => { clearInterval(window[k].beat); window[k].port.disconnect(); }, key)
    };
    await conn.until('hello');
    return conn;
}

/** The page's fetch, until it answers what `test` wants (a change reaches tabs a moment later). */
const settle = (page, url, test, init) => waitFor(async () => {
    const r = await pageFetch(page, url, init);
    return test(r) ? r : null;
}, { label: `${url} to answer as set up` });

/**
 * The side panel for a page, as a page of its own (?tab=): what a browser
 * without a side panel shows, and the only way a test can press its buttons.
 */
async function openPanel(h, page, query = '') {
    const id = await tabId(h, page);
    const panel = await h.browser.newPage();
    await panel.setViewport({ width: 380, height: 800 });
    panel.on('pageerror', (error) => h.errors.push({ where: 'panel', text: String(error && error.stack || error) }));
    await panel.goto(h.extUrl(`panel/panel.html?tab=${id}${query}`), { waitUntil: 'load' });
    await panel.waitForFunction(() => window.SpliceTapPanel && window.SpliceTapPanel.world.tab, { timeout: 10000 });
    panel.tab = id;
    return panel;
}
/** Press the button (or link) with these words, inside `where` when given. */
async function press(page, text, where = 'body') {
    for (let go = 1; ; go++) {
        const handle = await waitFor(() => page.evaluateHandle((t, sel) => {
            const visible = (el) => el.getClientRects().length > 0;
            const all = Array.from(document.querySelectorAll(sel)).filter(visible).flatMap((root) => Array.from(root.querySelectorAll('button, [role="menuitem"], a, summary'))).filter((b) => visible(b) && !b.disabled);
            const words = (b) => [b.textContent.trim(), b.getAttribute('aria-label') || ''];
            return all.find((b) => words(b).includes(t)) || all.find((b) => words(b).some((w) => w.startsWith(t))) || null;
        }, text, where).then((x) => (x.asElement() ? x : null)), { label: `a button "${text}" in ${where}` }).catch((error) => failed(page, error));
        try {
            await handle.asElement().evaluate((el) => el.scrollIntoView({ block: 'center' }));
            await handle.asElement().click();
            return;
        } catch (error) {
            // Drawn anew between finding and pressing it: a person would just press the new one.
            if (go === 5 || !/detached|not clickable/i.test(error.message)) throw error;
        }
    }
}
/** The same for a button found by selector. */
async function pressAt(page, selector) {
    for (let go = 1; ; go++) {
        try { await page.waitForSelector(selector, { timeout: 5000 }); await page.click(selector); return; } catch (error) { if (go === 5 || !/detached|not clickable/i.test(error.message)) throw error; }
    }
}
const textOf = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? el.innerText : null; }, sel);
async function sees(page, sel, test) {
    let last = null;
    const has = async () => { last = await textOf(page, sel); return last !== null && (test instanceof RegExp ? test.test(last) : last.includes(test)) ? last || true : null; };
    try { return await waitFor(has, { label: `${test} in ${sel}` }); } catch (error) { return failed(page, new Error(`${error.message}; it says ${JSON.stringify(last && last.slice(0, 600))}`)); }
}
/** The page as it is when a test gives up on it, for whoever reads the log. */
let failures = 0;
async function failed(page, error) {
    if (++failures <= 6) await shot(page, `failed-${failures}`).catch(() => {});
    throw error;
}
/** A picture for people to look at, kept in the folder SPLICETAP_SHOTS names. */
async function shot(page, name) {
    if (!process.env.SPLICETAP_SHOTS) return;
    require('fs').mkdirSync(process.env.SPLICETAP_SHOTS, { recursive: true });
    if (!page.screenshot) return; // a frame
    await page.screenshot({ path: `${process.env.SPLICETAP_SHOTS}/${name}.jpg`, type: 'jpeg', quality: 55 });
}

module.exports = { openPanel, press, pressAt, textOf, sees, shot, mock, clean, ok, tabId, connect, settle };
