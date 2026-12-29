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

module.exports = { mock, clean, ok, tabId, connect, settle };
