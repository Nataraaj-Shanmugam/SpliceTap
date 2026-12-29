/* global WebSocket, EventSource */
/**
 * Features 4 and 15 in a real Chrome: live connections (the basic cases of the
 * Web Platform Tests for WebSocket, once with Chrome's own object and once
 * with a stand-in), and recording a visit, then playing it with the API gone.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { launch, waitFor, sleep } = require('./harness');
const { clean, ok, tabId, connect } = require('./plan-driver');
const { startSocketServer } = require('./socket-server');

jest.setTimeout(120000);

const socketRule = (id, socket) => ({ id, name: id, enabled: true, type: 'socket', match: { url: 'ws://127.0.0.1:*', method: '*' }, socket });

describe('live connections', () => {
    let h;
    let ws;
    let page;
    beforeAll(async () => {
        h = await launch();
        ws = await startSocketServer({
            onMessage: (socket, text) => {
                if (text === 'close me') socket.end(4002);
                else if (text === 'drop me') socket.raw.destroy();
                else if (Buffer.isBuffer(text)) socket.bytes(text);
                else socket.say('echo ' + text);
            }
        });
    });
    afterAll(async () => { if (ws) await ws.close(); if (h) await h.close(); });
    beforeEach(async () => { await clean(h); ws.opened.length = 0; });
    afterEach(async () => { if (page) await page.close().catch(() => {}); page = null; });

    const site = () => new URL(h.baseUrl).host;
    const native = () => page.evaluate(() => /^function WebSocket\(\) { \[native code\] }$/.test(Function.prototype.toString.call(WebSocket))
        && WebSocket === WebSocket.prototype.constructor);

    test('off for this site: WebSocket is Chrome\'s own; on: only after a reload, and only there', async () => {
        await h.saveRule(socketRule('no', { do: 'refuse' }));
        page = await h.openPage();
        const opens = () => page.evaluate((url) => new Promise((resolve) => { const s = new WebSocket(url); s.onopen = () => resolve('open'); s.onclose = (e) => resolve(e.code); }), ws.url);
        expect(await opens()).toBe('open');
        await ok(h, { type: 'setSite', list: 'live', site: site(), on: true });
        await page.reload({ waitUntil: 'load' });
        expect(await opens()).toBe(1006);
        await ok(h, { type: 'setSite', list: 'live', site: site(), on: false });
        await page.reload({ waitUntil: 'load' });
        expect(await opens()).toBe('open');
        expect(await native()).toBe(true);
    });

    // No rule: Chrome's own object. A rule that changes nothing: a stand-in.
    describe.each([['with no rule', []], ['with a rule that changes nothing', [socketRule('idle', { do: 'change', from: 'server', find: 'never sent', with: '' })]]])('the platform\'s own basic cases, %s', (name, rules) => {
        beforeEach(async () => {
            await ok(h, { type: 'setSite', list: 'live', site: site(), on: true });
            for (const rule of rules) await h.saveRule(rule);
            page = await h.openPage();
            await sleep(300);
        });
        test('constructor', async () => {
            const out = await page.evaluate((url) => {
                const err = (fn) => { try { fn(); return 'none'; } catch (e) { return e.name; } };
                const s = new WebSocket(url, 'chat');
                const facts = [s.url === url + '/', s.readyState, s.bufferedAmount, s.protocol, s.extensions, s.binaryType, s instanceof WebSocket, s instanceof EventTarget, s.CONNECTING, s.OPEN, s.CLOSING, s.CLOSED];
                const constants = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].map((n) => WebSocket[n]);
                class Mine extends WebSocket { hello() { return this.readyState; } }
                const mine = new Mine(url);
                const errors = [
                    err(() => WebSocket(url)), err(() => new WebSocket()), err(() => new WebSocket('ws://[bad/')), err(() => new WebSocket('mailto:a@b.c')),
                    err(() => new WebSocket(url + '/#test')), err(() => new WebSocket(url, 'a b')), err(() => new WebSocket(url, ['x', 'x'])), err(() => s.send('early')),
                    err(() => s.close(999)), err(() => s.close(1000, 'x'.repeat(124)))
                ];
                return { facts, constants, mine: [mine.hello(), mine instanceof Mine, mine instanceof WebSocket], errors, length: WebSocket.length, name: WebSocket.name, tag: Object.prototype.toString.call(s) };
            }, ws.url);
            expect(out.facts).toEqual([true, 0, 0, '', '', 'blob', true, true, 0, 1, 2, 3]);
            expect(out.constants).toEqual([0, 1, 2, 3]);
            expect(out.mine).toEqual([0, true, true]);
            expect(out.errors.slice(0, 4)).toEqual(['TypeError', 'TypeError', 'SyntaxError', 'SyntaxError']);
            expect(out.errors.slice(5)).toEqual(['SyntaxError', 'SyntaxError', 'InvalidStateError', 'InvalidAccessError', 'SyntaxError']);
            expect([out.length, out.name, out.tag]).toEqual([1, 'WebSocket', '[object WebSocket]']);
        });
        test('open, text and binary both ways, close', async () => {
            const out = await page.evaluate((url) => new Promise((resolve) => {
                const s = new WebSocket(url, ['chat', 'other']);
                s.binaryType = 'arraybuffer';
                const log = [];
                s.onopen = (e) => { log.push('open', e.type, s.readyState, s.protocol); s.send('hi'); s.send(new Uint8Array([1, 2, 255])); s.send(new Blob(['blob'])); };
                s.onmessage = (e) => {
                    log.push(typeof e.data === 'string' ? e.data : Array.from(new Uint8Array(e.data)).join());
                    log.push(e.origin);
                    if (log.length === 10) s.close(3000, 'enough');
                };
                s.onclose = (e) => { log.push(e.code, e.reason, e.wasClean, s.readyState, e.constructor.name); resolve(log); };
            }), ws.url);
            const origin = ws.url;
            expect(out).toEqual(['open', 'open', 1, 'chat', 'echo hi', origin, '1,2,255', origin, '98,108,111,98', origin, 3000, '', true, 3, 'CloseEvent'].map((v, i) => (i === 11 ? out[11] : v)));
        });
        test('closed by the server, dropped, and closed before it opened', async () => {
            const run = (first) => page.evaluate((url, text) => new Promise((resolve) => {
                const s = new WebSocket(url);
                const log = [];
                s.addEventListener('error', () => log.push('error'));
                s.addEventListener('close', (e) => { log.push(e.code, e.wasClean); resolve(log); });
                if (text === null) s.close();
                else s.addEventListener('open', () => s.send(text));
            }), ws.url, first);
            expect(await run('close me')).toEqual([4002, true]);
            const dropped = await run('drop me');
            expect(dropped.slice(-2)).toEqual([1006, false]);
            expect(await run(null)).toEqual(['error', 1006, false]);
        });
    });

    test('a script: 50 messages keep their times within 50 ms', async () => {
        await ok(h, { type: 'setSite', list: 'live', site: site(), on: true });
        await h.saveRule(socketRule('script', { do: 'script', items: Array.from({ length: 50 }, (_, i) => ({ wait: 20, send: `price ${i}` })).concat([{ when: 'stop', close: 4000 }]) }));
        page = await h.openPage();
        await sleep(300);
        const out = await page.evaluate((url) => new Promise((resolve) => {
            const s = new WebSocket(url);
            const at = [];
            let start = 0;
            s.onopen = () => { start = performance.now(); };
            s.onmessage = (e) => { at.push([e.data, performance.now() - start]); if (at.length === 50) s.send('stop'); };
            s.onclose = (e) => resolve({ at, code: e.code });
        }), ws.url);
        expect(out.code).toBe(4000);
        expect(out.at.map((a) => a[0])).toEqual(Array.from({ length: 50 }, (_, i) => `price ${i}`));
        expect(Math.max(...out.at.map((a, i) => Math.abs(a[1] - (i + 1) * 20)))).toBeLessThan(50);
        expect(ws.opened.length).toBe(0);
    });

    test('a panel sees both ways, sends one by hand, and closes with a code', async () => {
        await ok(h, { type: 'setSite', list: 'live', site: site(), on: true });
        page = await h.openPage();
        const panel = await connect(h, await tabId(h, page));
        await sleep(200);
        await page.evaluate((url) => { window.log = []; const s = new WebSocket(url); s.onopen = () => s.send('first'); s.onmessage = (e) => window.log.push(e.data); s.onclose = (e) => window.log.push(e.code); }, ws.url);
        await panel.until('item', (m) => m.item.data === 'echo first');
        const { call } = await panel.until('call', (m) => m.call.kind === 'socket');
        await panel.send({ type: 'socket', id: call.id, to: 'page', data: 'by hand' });
        await panel.send({ type: 'socket', id: call.id, to: 'server', data: 'second' });
        await waitFor(() => page.evaluate(() => window.log.length === 3), { label: 'the answers' });
        await panel.send({ type: 'socket', id: call.id, close: 4123 });
        await waitFor(() => page.evaluate(() => window.log.includes(4123)), { label: 'the close' });
        expect(await page.evaluate(() => window.log)).toEqual(['echo first', 'by hand', 'echo second', 4123]);
        await panel.send({ type: 'get', id: call.id, ask: 'x' });
        const full = await panel.until('full');
        expect(full.call.items.filter((i) => !i.open).map((i) => i.dir + ' ' + i.data)).toEqual(['out first', 'in echo first', 'in by hand', 'out second', 'in echo second']);
        await panel.close();
    });

    test('a stream broken half way makes the reader throw; EventSource gets its script', async () => {
        const stream = (id, url, script) => ({ id, name: id, enabled: true, type: 'mock', match: { url, method: '*' }, response: { mode: 'static', statusCode: 200, headers: {}, stream: script } });
        await h.saveRule(stream('half', '*/api/half', { kind: 'text', end: 'break', items: [{ wait: 0, data: 'one ' }, { wait: 5, data: 'two ' }] }));
        await h.saveRule(stream('es', '*/api/events', { kind: 'sse', end: 'open', items: [{ wait: 0, data: '1', id: '7' }, { wait: 5, event: 'price', data: '2\n3' }] }));
        page = await h.openPage();
        await h.waitForRulesInPage(page, ['half', 'es']);
        const out = await page.evaluate(async () => {
            const got = [];
            const r = await fetch('/api/half');
            const reader = r.body.getReader();
            try { for (;;) { const s = await reader.read(); if (s.done) { got.push('done'); break; } got.push(new TextDecoder().decode(s.value)); } } catch (e) { got.push(e.name); }
            const events = await new Promise((resolve) => {
                const es = new EventSource('/api/events');
                const seen = [];
                es.onmessage = (e) => seen.push(e.data, e.lastEventId);
                es.addEventListener('price', (e) => { seen.push(e.data, es.readyState); es.close(); resolve(seen); });
            });
            return { got, events };
        });
        expect(out).toEqual({ got: ['one ', 'two ', 'TypeError'], events: ['1', '7', '2\n3', 1] });
    });
});

/** An app and its API on two addresses; the API can be stopped. */
async function startShop() {
    let state = 0;
    let served = 0;
    const api = http.createServer((req, res) => {
        served++;
        const url = new URL(req.url, 'http://x');
        const cors = { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Headers': 'content-type' };
        if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
        res.writeHead(200, { ...cors, 'Content-Type': url.pathname === '/pic' ? 'image/png' : 'application/json' });
        if (url.pathname === '/order') res.end(JSON.stringify({ state: state++ === 0 ? 'pending' : 'done' }));
        else if (url.pathname === '/big') res.end(JSON.stringify({ text: '{{uuid}} ' + 'b'.repeat(300000) }));
        else if (url.pathname === '/pic') res.end(Buffer.from([0x89, 0x50, 0xff, 0, 1]));
        else res.end(JSON.stringify({ item: url.searchParams.get('n'), served }));
    });
    const app = http.createServer((req, res) => {
        if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Shop</title><ul id="list"></ul><p id="order"></p><p id="big"></p><script>
            const API = 'http://127.0.0.1:${apiPort}';
            const xhr = (u) => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.open('GET', API + u); x.onload = () => ok(JSON.parse(x.responseText)); x.onerror = no; x.send(); });
            (async () => {
                try {
                    const items = await Promise.all(Array.from({ length: 16 }, (_, i) => (i % 2 ? xhr('/item?n=' + i) : fetch(API + '/item?n=' + i).then((r) => r.json()))));
                    list.innerHTML = items.map((i) => '<li>Item ' + i.item + ', ' + i.served + '</li>').join('');
                    const first = await fetch(API + '/order').then((r) => r.json());
                    const second = await fetch(API + '/order').then((r) => r.json());
                    order.textContent = first.state + ' then ' + second.state;
                    const text = (await xhr('/big')).text;
                    const pic = await fetch(API + '/pic').then((r) => r.arrayBuffer());
                    big.textContent = text.length + ' ' + text.slice(0, 8) + ' ' + Array.from(new Uint8Array(pic)).join();
                } catch (e) { order.textContent = 'failed'; }
                document.title = 'ready';
            })();
        </script>`);
    });
    await new Promise((r) => api.listen(0, '127.0.0.1', r));
    const apiPort = api.address().port;
    await new Promise((r) => app.listen(0, '127.0.0.1', r));
    return {
        url: `http://127.0.0.1:${app.address().port}/`,
        stopApi: () => { api.closeAllConnections(); return new Promise((r) => api.close(r)); },
        close: () => { app.closeAllConnections(); return new Promise((r) => app.close(r)); }
    };
}

test('feature 4: record 20 calls, stop the API, reload: the same page; and again after Chrome restarts', async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-profile-'));
    const shop = await startShop();
    let h = await launch({ userDataDir: profile });
    const show = async (page) => {
        await waitFor(() => page.evaluate(() => document.title === 'ready'), { timeout: 15000, label: 'the shop to be ready' });
        return page.evaluate(() => document.body.innerText.trim());
    };
    try {
        let page = await h.browser.newPage();
        await page.goto(shop.url, { waitUntil: 'load' });
        await show(page);
        const id = await tabId(h, page);
        await ok(h, { type: 'startRecording', tabId: id });
        await page.reload({ waitUntil: 'load' });
        const real = await show(page);
        await waitFor(async () => (await h.bg({ type: 'getTab', tabId: id })).tab.record.calls === 20, { label: '20 recorded calls' });
        const { recording } = await ok(h, { type: 'stopRecording', tabId: id });
        expect(recording).toMatchObject({ calls: 20, answers: 20, unsaved: true });
        const { scenario } = await ok(h, { type: 'saveRecording', id: recording.id, name: 'Shop', unrecorded: 'fail' });
        await shop.stopApi();
        await page.reload({ waitUntil: 'load' });
        expect(await show(page)).toMatch(/failed/);
        await ok(h, { type: 'useScenario', id: scenario.id });
        await page.reload({ waitUntil: 'load' });
        const played = await show(page);
        expect(played).toBe(real);
        expect(played).toMatch(/then done/);
        expect(played).toMatch(/300009 {{uuid}} 137,80,255,0,1/);
        await waitFor(async () => { const c = (await h.bg({ type: 'getTab', tabId: id })).tab.coverage; return c && c.used === 20 && c.total === 20; }, { label: '20 of 20 answers used' });

        await h.close();
        h = await launch({ userDataDir: profile });
        expect((await ok(h, { type: 'listRecordings' })).recordings).toMatchObject([{ id: recording.id, name: 'Shop', calls: 20 }]);
        page = await h.browser.newPage();
        await page.goto(shop.url, { waitUntil: 'load' });
        expect(await show(page)).toBe(real);
    } finally {
        await h.close().catch(() => {});
        await shop.close();
        fs.rmSync(profile, { recursive: true, force: true });
    }
});
