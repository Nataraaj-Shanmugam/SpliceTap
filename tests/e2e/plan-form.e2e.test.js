/**
 * What the separate review asked to see in Chrome itself: the rule form
 * (features 5, 16, 19, 22), failures beside the real thing (13), the same
 * seeded data in Chrome and Node (10), GraphQL as Apollo and urql send it
 * (12), and a site with a service worker of its own (8).
 */
const http = require('http');
const { launch, waitFor, pageFetch, sleep } = require('./harness');
const ed = require('./editor-driver');
const { press: pressInForm } = require('./journeys-driver');
const { mock, clean, ok, openPanel, press, pressAt, sees, shot, settle, tabId } = require('./plan-driver');
const Faults = require('../../src/faults');
const Placeholders = require('../../src/placeholders');
const { seeded } = require('../../src/patch');

jest.setTimeout(120000);

const ORDERS = JSON.stringify({ orders: Array.from({ length: 200 }, (_, i) => ({ id: i, name: 'Order number ' + i })) });

/** A server whose faults are real, open to every origin. */
function startReal() {
    const seen = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': '*' };
        if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen.push({ path: url.pathname, query: url.search, method: req.method, body });
            const send = (status, type, text, more) => { res.writeHead(status, { ...cors, 'Content-Type': type, 'Content-Length': Buffer.byteLength(text), ...more }); res.end(text); };
            if (url.pathname === '/page') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>Real</title><p>ready</p>'); return; }
            if (url.pathname === '/sw.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end('self.addEventListener("install", () => self.skipWaiting()); self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));'); return; }
            if (url.pathname === '/graphql') {
                const one = (o) => ({ data: { [o.operationName]: { from: 'server' } } });
                const asked = req.method === 'GET' ? { operationName: url.searchParams.get('operationName') } : JSON.parse(body);
                send(200, 'application/json', JSON.stringify(Array.isArray(asked) ? asked.map(one) : one(asked)));
                return;
            }
            const id = url.pathname === '/real' ? url.searchParams.get('fault') : null; // under a mock the server is well
            if (id === 'offline') { req.socket.destroy(); return; }
            if (id === 'half') { res.writeHead(200, { ...cors, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(ORDERS) }); res.write(ORDERS.slice(0, ORDERS.length / 2)); setTimeout(() => req.socket.destroy(), 100); return; }
            if (id === 'trickle') {
                res.writeHead(200, { ...cors, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(ORDERS) });
                const step = Math.ceil(ORDERS.length / 5);
                let at = 0;
                const next = () => { res.write(ORDERS.slice(at, at + step)); at += step; if (at < ORDERS.length) setTimeout(next, 200); else res.end(); };
                next();
                return;
            }
            const fault = id && Faults.find(id) && Faults.makeResponse(id);
            if (fault && fault.mode === 'static' && !fault.graphql) {
                const text = typeof fault.body === 'string' ? fault.body : fault.bodyText;
                if (fault.statusCode === 204) { res.writeHead(204, cors); res.end(); return; }
                const { 'Content-Type': type, ...rest } = fault.headers;
                send(fault.statusCode, type, text, rest);
                return;
            }
            send(200, 'application/json', ORDERS);
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ seen, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) })));
}

describe('beside the real thing', () => {
    let h;
    let real;
    let page;
    beforeAll(async () => { h = await launch(); real = await startReal(); });
    afterAll(async () => { if (h) await h.close(); if (real) await real.close(); });
    beforeEach(async () => { await clean(h); page = await h.browser.newPage(); await page.goto(real.base + '/page', { waitUntil: 'load' }); });
    afterEach(async () => {
        for (const p of await h.browser.pages()) if (p !== h.control && /panel\/panel\.html|options\/options\.html/.test(p.url())) await p.close().catch(() => {});
        await page.close().catch(() => {});
    });

    /** What a page can tell of one call, over fetch and over XHR. */
    const told = (url) => page.evaluate(async (u) => {
        const out = {};
        try {
            const r = await fetch(u);
            out.fetch = { status: r.status, statusText: r.statusText, ok: r.ok, type: r.headers.get('content-type'), retry: r.headers.get('retry-after') };
            try { const text = await r.text(); out.fetch.text = text.length > 400 ? text.length : text; } catch (e) { out.fetch.text = e.name; }
        } catch (e) { out.fetch = e.name; }
        out.xhr = await new Promise((resolve) => {
            const x = new XMLHttpRequest();
            const events = [];
            for (const name of ['load', 'error', 'abort', 'timeout']) x.addEventListener(name, () => events.push(name));
            let progress = 0;
            x.addEventListener('progress', () => { progress++; });
            x.addEventListener('loadend', () => resolve({ events, status: x.status, text: x.responseText.length > 400 ? x.responseText.length : x.responseText, type: x.getResponseHeader('content-type'), pieces: progress > 1 }));
            x.open('GET', u);
            x.send();
        });
        return out;
    }, url);

    test('feature 13: each failure looks to fetch and XHR as the real one does', async () => {
        const ids = Faults.FAULTS.filter((f) => !f.graphql && !f.field && !f.list && !['never', 'slow'].includes(f.id)).map((f) => f.id);
        await ok(h, { type: 'setRules', rules: ids.map((id) => ({ ...mock(id, `*/mocked?fault=${id}`), id, response: Object.assign({ mode: 'static' }, Faults.makeResponse(id, { ms: 900 })) })) });
        await settle(page, '/mocked?fault=500', (r) => r.status === 500 && r.marker === 'true');
        const wrong = [];
        for (const id of ids) {
            const [a, b] = [await told('/real?fault=' + id), await told('/mocked?fault=' + id)];
            // A mock without a body has always kept a content type (RC-13); a server sends none.
            if (id === '204') for (const x of [a, b]) { delete x.fetch.type; delete x.xhr.type; }
            if (JSON.stringify(a) !== JSON.stringify(b)) wrong.push({ id, real: a, mocked: b });
        }
        expect(wrong).toEqual([]);
        expect(ids.length).toBeGreaterThan(14);
        // "Sent, and the answer lost": the server gets it once.
        await ok(h, { type: 'setRules', rules: [{ ...mock('lost', '*/lost'), id: 'lost', response: Faults.makeResponse('offline', { sent: 'lost' }) }] });
        await waitFor(async () => { real.seen.length = 0; return !(await pageFetch(page, '/lost', { method: 'POST', body: 'x' })).ok; }, { label: 'the answer to be lost' });
        expect(real.seen.filter((r) => r.method === 'POST').map((r) => r.body)).toEqual(['x']);
    });

    test('feature 10: seeded data is the same in Chrome as in Node', async () => {
        const text = '[{{#repeat 200}}{"id":"{{index}}","g":"{{guid}}","n":"{{randomInt}}","who":"{{in.name}}","rs":"{{in.amount}}"}{{/repeat}}]';
        await h.saveRule(mock('seeded', '*/seeded', { body: text, seed: 'demo' }));
        const served = () => page.evaluate(async () => { const r = await fetch('/seeded'); return r.headers.get('x-splicetap') === 'true' ? r.text() : null; });
        const got = await waitFor(served, { label: 'the rows' });
        expect(JSON.parse(got).length).toBe(200);
        expect(await served()).toBe(got);
        expect(got).toBe(Placeholders.processDynamicResponseToString(text, { url: real.base + '/seeded', method: 'GET', random: seeded('demo') }, true));
    });

    test('feature 12: as Apollo and urql send it, a page gets partial data with an error', async () => {
        const partial = { graphql: { data: { orders: null, me: { name: 'Asha' } }, errors: [{ message: 'Orders are not available', path: ['orders'] }] } };
        await h.saveRule({ ...mock('GetOrders', '*/graphql'), match: { url: '*/graphql*', method: '*', graphql: { operationName: 'GetOrders' } }, response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: '', delay: 0, ...partial } });
        const ask = (init, query = '') => page.evaluate(async (i, q) => { const r = await fetch('/graphql' + q, i); return r.json(); }, init, query);
        const post = (body) => ({ method: 'POST', headers: { accept: '*/*', 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const query = 'query GetOrders($first: Int) { orders(first: $first) { id __typename } me { name __typename } }';
        // Apollo Client's HttpLink.
        const apollo = { operationName: 'GetOrders', variables: { first: 2 }, extensions: { clientLibrary: { name: '@apollo/client', version: '3.11.0' } }, query };
        await waitFor(async () => (await ask(post(apollo))).errors, { label: 'the rule to act' });
        expect(await ask(post(apollo))).toEqual(partial.graphql);
        // Its BatchHttpLink: the others really go.
        real.seen.length = 0;
        const batch = await ask(post([{ operationName: 'Me', variables: {}, query: 'query Me { me { name } }' }, apollo, { operationName: 'Cart', variables: {}, query: 'query Cart { cart { n } }' }]));
        expect(batch).toEqual([{ data: { Me: { from: 'server' } } }, partial.graphql, { data: { Cart: { from: 'server' } } }]);
        expect(JSON.parse(real.seen.find((r) => r.path === '/graphql').body).map((o) => o.operationName)).toEqual(['Me', 'Cart']);
        // Its persisted queries, over GET.
        const extensions = JSON.stringify({ persistedQuery: { version: 1, sha256Hash: 'a'.repeat(64) } });
        expect(await ask({ method: 'GET' }, '?' + new URLSearchParams({ operationName: 'GetOrders', variables: '{"first":2}', extensions }))).toEqual(partial.graphql);
        // urql's fetchExchange: no operation name but in the query, and another accept.
        expect(await ask({ method: 'POST', headers: { accept: 'application/graphql-response+json, application/graphql+json, application/json, text/event-stream, multipart/mixed', 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { first: 2 }, operationName: 'GetOrders', extensions: undefined }) })).toEqual(partial.graphql);
        expect(await ask(post({ query, variables: {} }))).toEqual(partial.graphql);
    });

    test('feature 8: on a site with its own service worker, "just for now" says what it does not reach; and windows the tab opens can get the same', async () => {
        await page.evaluate(async () => { await window.navigator.serviceWorker.register('/sw.js'); await window.navigator.serviceWorker.ready; if (!window.navigator.serviceWorker.controller) await new Promise((r) => window.navigator.serviceWorker.addEventListener('controllerchange', r, { once: true })); });
        const id = await tabId(h, page);
        await ok(h, { type: 'addNow', tabId: id, rule: mock('now', '*/api/now') });
        await page.reload({ waitUntil: 'load' });
        await settle(page, '/api/now', (r) => r.marker === 'true');
        const panel = await openPanel(h, page);
        await sees(panel, '#inPageOnly', 'service worker of its own');
        await press(panel, 'Tools');
        await pressAt(panel, '#inherit');
        await waitFor(() => panel.$eval('#inherit', (b) => b.getAttribute('aria-checked') === 'true'), { label: 'the switch to be on' });
        await page.bringToFront();
        const opened = h.browser.waitForTarget((t) => t.url().endsWith('/page?child'));
        await page.evaluate(() => { window.open('/page?child'); });
        const child = await (await opened).page();
        await settle(child, '/api/now', (r) => r.marker === 'true');
        await child.close();
    });

    // --- The form ---------------------------------------------------------------------

    async function form(hash = '#rules') {
        const m = await h.browser.newPage();
        m.on('pageerror', (e) => h.record({ where: 'manager', text: 'pageerror: ' + e.message }));
        await m.setViewport({ width: 1280, height: 800 });
        await m.goto(h.extUrl('options/options.html' + hash), { waitUntil: 'load' });
        await m.waitForSelector('#main h2');
        return m;
    }

    test('feature 5: a simple mock is made and saved at 800 px without scrolling; find works from the keyboard', async () => {
        const m = await form();
        await press(m, 'New rule');
        await waitFor(() => ed.isOpen(m), { label: 'the form' });
        const inView = (id) => ed.inShadow(m, (root, x) => {
            const box = root.getElementById(x).getBoundingClientRect();
            const body = root.querySelector('.tm-body').getBoundingClientRect();
            const within = x === 'tmSave' ? { top: 0, bottom: window.innerHeight } : body;
            return box.height > 0 && box.top >= within.top - 1 && box.top + Math.min(box.height, 24) <= within.bottom + 1 && box.bottom <= window.innerHeight + 200;
        }, id);
        await shot(m, 'form-new');
        for (const id of ['tmName', 'tmUrl', 'tmStatus', 'tmBody', 'tmSave']) expect([id, await inView(id)]).toEqual([id, true]);
        await ed.fill(m, 'tmName', 'Simple');
        await ed.fill(m, 'tmUrl', '*/simple');
        await ed.fill(m, 'tmBody', '{"first": 1,\n"second": 2,\n"First": 3}');
        expect(await ed.inShadow(m, (root) => root.querySelector('.tm-body').scrollTop)).toBe(0);
        await m.keyboard.down('Control');
        await m.keyboard.press('f');
        await m.keyboard.up('Control');
        await m.keyboard.type('FIRST');
        await m.keyboard.press('Enter');
        await waitFor(async () => /^\d of 2, line [13]$/.test(await ed.inShadow(m, (root) => root.getElementById('tmBodyNote').textContent)), { label: 'the place found' });
        await shot(m, 'form-find');
        await m.keyboard.press('Escape');
        expect(await ed.isOpen(m)).toBe(true); // Escape closed the finder, not the form
        await pressInForm(m, 'tmSave');
        await waitFor(async () => !(await ed.isOpen(m)), { label: 'the form to close' });
        const r = await settle(page, '/simple', (x) => x.marker === 'true');
        expect(r.body).toEqual({ first: 1, second: 2, First: 3 });
        await m.close();
    });

    test('feature 16: a file dropped on the form is what the page gets', async () => {
        const m = await form();
        await press(m, 'New rule');
        await waitFor(() => ed.isOpen(m), { label: 'the form' });
        await ed.fill(m, 'tmName', 'Statement');
        await ed.fill(m, 'tmUrl', '*/statement');
        await ed.inShadow(m, (root) => {
            const data = new window.DataTransfer();
            data.items.add(new window.File([new Uint8Array(300000).map((_, i) => i % 251)], 'statement.pdf', { type: 'application/pdf' }));
            for (const type of ['dragover', 'drop']) root.getElementById('tmBody').dispatchEvent(new window.DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: data }));
        });
        await waitFor(async () => /statement\.pdf, 293 KB/.test(await ed.inShadow(m, (root) => root.getElementById('tmFileSay').textContent)), { label: 'the file to be kept' });
        await pressInForm(m, 'tmSave');
        await waitFor(async () => !(await ed.isOpen(m)), { label: 'the form to close' });
        const got = await waitFor(() => page.evaluate(async () => { const r = await fetch('/statement'); if (r.headers.get('x-splicetap') !== 'true') return null; const b = new Uint8Array(await r.arrayBuffer()); return { type: r.headers.get('content-type'), size: b.length, right: b.every((x, i) => x === i % 251) }; }), { label: 'the file to be served' });
        expect(got).toEqual({ type: 'application/pdf', size: 300000, right: true });
        await m.close();
    });

    test('features 19 and 22: changed elsewhere while open; and an answer for one scenario only', async () => {
        await h.saveRule({ ...mock('pay', '*/pay', { body: { state: 'paid' } }), id: 'pay' });
        const made = [];
        for (const name of ['All well', 'Card expired']) made.push((await ok(h, { type: 'saveScenario', scenario: { name, rules: ['pay'] } })).scenario);
        const m = await form();
        const openIt = async () => { await press(m, 'pay', '#ruleList'); await waitFor(() => ed.isOpen(m), { label: 'the form' }); };
        await openIt();
        await waitFor(async () => /Used by 2 scenarios/.test(await ed.inShadow(m, (root) => root.getElementById('tmUsedSay').textContent)), { label: 'who uses it' });
        await ed.fill(m, 'tmBody', '{"state": "mine"}');
        await sleep(20); // the clock of "last changed" has moved on
        await h.saveRule({ ...(await h.bg({ type: 'getRules' })).rules[0], response: { mode: 'static', statusCode: 200, headers: {}, body: { state: 'theirs' }, delay: 0 } });
        await pressInForm(m, 'tmSave');
        await waitFor(async () => /changed somewhere else/.test(await ed.errorText(m)), { label: 'the warning' });
        await shot(m, 'form-elsewhere');
        await pressInForm(m, 'tmLoadOther');
        await waitFor(async () => /theirs/.test(await ed.value(m, 'tmBody')), { label: 'the other version' });
        await ed.fill(m, 'tmStatus', '402');
        await ed.fill(m, 'tmBody', '{"state": "expired"}');
        await ed.fill(m, 'tmUsedPick', made[1].id);
        await pressInForm(m, 'tmForScenario');
        await waitFor(async () => !(await ed.isOpen(m)), { label: 'the form to close' });
        await ok(h, { type: 'useScenario', id: made[1].id });
        expect((await settle(page, '/pay', (r) => r.status === 402)).body).toEqual({ state: 'expired' });
        await ok(h, { type: 'useScenario', id: made[0].id });
        expect((await settle(page, '/pay', (r) => r.status === 200 && r.marker === 'true')).body).toEqual({ state: 'theirs' });
        await m.close();
    });
});
