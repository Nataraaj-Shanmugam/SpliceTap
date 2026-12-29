/**
 * Features 2, 6, 8, 9, 14, 16, 18, 19, 20, 25, 30, 34 and 35 in a real Chrome:
 * what only a browser can show (tabs, Chrome's own rules, bytes between
 * worlds, native functions, the worker going to sleep).
 */
const http = require('http');
const nodeCrypto = require('crypto');
const { launch, chromeMajor, waitFor, pageFetch, sleep } = require('./harness');
const { mock, clean, ok, tabId, connect, settle } = require('./plan-driver');
const { MATCHING_TABLE } = require('../fixtures/matching-table');

jest.setTimeout(120000);

describe('one tab at a time', () => {
    let h;
    let pages = [];
    const open = async (path) => { const p = await h.openPage(path); pages.push(p); return p; };
    const status = (want) => (r) => r.status === want;
    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(() => clean(h));
    afterEach(async () => { for (const p of pages) await p.close().catch(() => {}); pages = []; });

    test('feature 8: two tabs of one address show two answers; closing one takes its network rules with it', async () => {
        const [a, b] = [await open(), await open()];
        const [ta, tb] = [await tabId(h, a), await tabId(h, b)];
        await h.saveRule(mock('all', '*/api/orders', { body: 'all' }));
        await ok(h, { type: 'addNow', tabId: ta, rule: mock('now', '*/api/orders', { statusCode: 500, body: 'broken' }) });
        await ok(h, { type: 'addNow', tabId: ta, rule: { id: 'hdr', name: 'hdr', enabled: true, type: 'headers', match: { url: '*/echo*', method: '*' }, headersMod: { request: [{ op: 'set', name: 'X-Only', value: 'here' }], response: [] } } });
        await settle(a, '/api/orders', status(500));
        expect((await settle(b, '/api/orders', (r) => r.marker === 'true')).body).toBe('all');
        expect((await pageFetch(a, '/echo')).body.headers['x-only']).toBe('here');
        expect((await pageFetch(b, '/echo')).body.headers['x-only']).toBe(undefined);
        const rules = () => h.extensionEval(() => chrome.declarativeNetRequest.getSessionRules());
        expect((await rules()).every((r) => r.condition.tabIds[0] === ta)).toBe(true);
        await a.close();
        await waitFor(async () => (await rules()).length === 0, { label: 'the session rules to go' });
        expect(tb).not.toBe(ta);
    });

    test('feature 8: "next use only" changes exactly 1 of 10 calls sent at once', async () => {
        const page = await open();
        const id = await tabId(h, page);
        await ok(h, { type: 'addNow', tabId: id, until: 'next', rule: mock('once', '*/api/ten*', { statusCode: 503 }) });
        await h.waitForRulesInPage(page, 'once');
        const codes = await page.evaluate(() => Promise.all(Array.from({ length: 10 }, (_, i) => fetch('/api/ten?i=' + i).then((r) => r.status))));
        expect(codes.filter((c) => c === 503).length).toBe(1);
        await waitFor(async () => (await h.bg({ type: 'getTab', tabId: id })).tab.now.length === 0, { label: 'the used change to end' });
    });

    test('features 9 and 19: a scenario switches every tab; an answer clicked in one tab stays there', async () => {
        const variants = [{ id: 'a', name: 'Fine', statusCode: 200, headers: {}, body: 'fine' }, { id: 'b', name: 'Refused', statusCode: 402, headers: {}, body: 'no' }];
        await h.saveRule(mock('pay', '*/api/pay', { ...variants[0], id: undefined, name: undefined, variants, active: 'a' }, { enabled: false }));
        const { scenario } = await ok(h, { type: 'saveScenario', scenario: { name: 'Expired card', rules: ['pay'], answers: { pay: 'b' } } });
        const [a, b] = [await open(), await open()];
        await ok(h, { type: 'useScenario', id: scenario.id });
        await settle(a, '/api/pay', status(402));
        await settle(b, '/api/pay', status(402));
        await ok(h, { type: 'useAnswer', ruleId: 'pay', answer: 'a', tabId: await tabId(h, a) });
        await settle(a, '/api/pay', status(200));
        expect((await pageFetch(b, '/api/pay')).status).toBe(402);
        await ok(h, { type: 'useScenario', id: null });
        await settle(a, '/api/pay', (r) => r.marker === null);
    });

    test('feature 19: 50 fast switches on a polling page never mix two scenarios', async () => {
        for (const [id, body] of [['one', 'A'], ['two', 'B']]) {
            await h.saveRule(mock(id + '1', '*/api/x', { body }, { enabled: false }));
            await h.saveRule(mock(id + '2', '*/api/y', { body }, { enabled: false }));
        }
        const s1 = (await ok(h, { type: 'saveScenario', scenario: { name: '1', rules: ['one1', 'one2'] } })).scenario.id;
        const s2 = (await ok(h, { type: 'saveScenario', scenario: { name: '2', rules: ['two1', 'two2'] } })).scenario.id;
        const page = await open();
        for (let i = 0; i < 50; i++) await ok(h, { type: 'useScenario', id: i % 2 ? s2 : s1 });
        await settle(page, '/api/x', (r) => r.body === 'B');
        const pairs = await page.evaluate(async () => {
            const out = [];
            for (let i = 0; i < 20; i++) out.push(await Promise.all(['/api/x', '/api/y'].map((u) => fetch(u).then((r) => r.text()))));
            return out;
        });
        expect(pairs.every((p) => p.join() === 'B,B')).toBe(true);
    });

    test('feature 25: each tab has its own number, and a new page starts at none', async () => {
        await h.saveRule(mock('m', '*/api/count*'));
        const [a, b] = [await open(), await open()];
        const [ta, tb] = [await tabId(h, a), await tabId(h, b)];
        await settle(a, '/api/count', (r) => r.marker === 'true');
        await a.evaluate(() => Promise.all([fetch('/api/count'), fetch('/api/count'), fetch('/api/real'), fetch('/api/real')]));
        const badge = (id) => h.extensionEval((t) => chrome.action.getBadgeText({ tabId: t }), id);
        await waitFor(async () => (await badge(ta)) === '3', { label: 'the badge to say 3' });
        expect(await badge(tb)).toBe('');
        expect((await ok(h, { type: 'getTab', tabId: ta })).tab).toMatchObject({ changed: 3, total: 5 });
        await a.reload({ waitUntil: 'load' });
        await waitFor(async () => (await badge(ta)) === '', { label: 'the badge to clear' });
    });

    test('feature 35: reload without SpliceTap: Chrome\'s own functions, no header rule, this tab only, one load', async () => {
        await h.saveRule(mock('m', '*/api/bare', { body: 'mocked' }));
        await h.saveRule({ id: 'hd', name: 'hd', enabled: true, type: 'headers', match: { url: '*/echo*', method: '*' }, headersMod: { request: [{ op: 'set', name: 'X-Env', value: 'qa' }], response: [] } });
        const page = await open();
        const other = await open();
        await settle(page, '/api/bare', (r) => r.marker === 'true');
        const installed = () => page.evaluate(() => ({
            fetch: !('SpliceTap' in window) && fetch.name, xhrOwn: Object.getOwnPropertyNames(new XMLHttpRequest()).length, native: [window.fetch, window.XMLHttpRequest, window.EventSource, XMLHttpRequest.prototype.open].map((f) => /\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(f)) && f.name),
            toString: Object.getOwnPropertyDescriptor(Function.prototype, 'toString').value === Function.prototype.toString && Function.prototype.toString.call(Function.prototype.toString)
        }));
        const loaded = page.waitForNavigation({ waitUntil: 'load' });
        const { marked } = await ok(h, { type: 'reloadWithout', tabId: await tabId(h, page) });
        expect(marked).toBe(true);
        await loaded;
        expect((await pageFetch(page, '/api/bare')).marker).toBe(null);
        expect((await pageFetch(page, '/echo')).body.headers['x-env']).toBe(undefined);
        expect(await installed()).toMatchObject({ xhrOwn: 0, toString: expect.stringMatching(/^function toString\(\) \{\s*\[native code\]\s*\}$/), native: ['fetch', 'XMLHttpRequest', 'EventSource', 'open'] });
        expect((await pageFetch(other, '/api/bare')).body).toBe('mocked');
        expect((await pageFetch(other, '/echo')).body.headers['x-env']).toBe('qa');
        await page.reload({ waitUntil: 'load' });
        await settle(page, '/api/bare', (r) => r.marker === 'true');
        expect((await settle(page, '/echo', (r) => r.body.headers['x-env'] === 'qa')).ok).toBe(true);
    });

    test('feature 35: never here: nothing acts on that site, and the mark costs under 1 ms at page start', async () => {
        await h.saveRule(mock('m', '*/api/never', { body: 'mocked' }));
        const page = await open();
        await settle(page, '/api/never', (r) => r.marker === 'true');
        await ok(h, { type: 'setNever', site: page.url(), on: true });
        await settle(page, '/api/never', (r) => r.marker === null);
        await waitFor(() => page.evaluate(() => window.localStorage.getItem('__splicetap_off__') === 'never'), { label: 'the mark' });
        await page.reload({ waitUntil: 'load' });
        expect(await page.evaluate(() => Object.getOwnPropertyNames(new XMLHttpRequest()).length)).toBe(0);
        await ok(h, { type: 'setNever', site: page.url(), on: false });
        await waitFor(() => page.evaluate(() => window.localStorage.getItem('__splicetap_off__') === null), { label: 'the mark to go' });
        await page.reload({ waitUntil: 'load' });
        await settle(page, '/api/never', (r) => r.marker === 'true');
        const cost = await page.evaluate(() => {
            const start = performance.now();
            for (let i = 0; i < 100; i++) { window.sessionStorage.getItem('__splicetap_off__'); window.localStorage.getItem('__splicetap_off__'); }
            return (performance.now() - start) / 100;
        });
        expect(cost).toBeLessThan(1);
    });

    test('features 2 and 20: a panel sees calls, holds one, edits it, and closing it lets the rest go within a second', async () => {
        const page = await open();
        const panel = await connect(h, await tabId(h, page));
        await waitFor(() => page.evaluate(async () => { await fetch('/api/seen'); return true; }), { label: 'a call' });
        const { call } = await panel.until('call', (m) => m.call.done && m.call.url.endsWith('/api/seen'));
        expect(call).toMatchObject({ method: 'GET', status: 200, left: true, changed: false });
        await panel.send({ type: 'get', id: call.id, ask: 1 });
        expect(JSON.parse((await panel.until('full')).call.text)).toMatchObject({ real: true });

        await panel.send({ type: 'holds', holds: [{ id: 'h', phase: 'request', match: { url: '*/graphql', method: 'POST' } }] });
        await sleep(100);
        h.requests.length = 0;
        const answer = page.evaluate(() => fetch('/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"price":10}' }).then((r) => r.json()));
        const [held] = (await panel.until('held', (m) => m.calls.length === 1)).calls;
        expect(held).toMatchObject({ method: 'POST', body: '{"price":10}' });
        expect(h.requests.length).toBe(0);
        await panel.send({ type: 'release', id: held.id, reply: { action: 'go', changes: { body: '{"price":-1}' } } });
        expect((await answer).received).toBe('{"price":-1}');
        expect(h.requests.filter((r) => r.path === '/graphql').length).toBe(1);

        const twice = page.evaluate(() => fetch('/graphql', { method: 'POST', body: 'x' }).then((r) => r.status));
        const [second] = (await panel.until('held', (m) => m.calls.length === 1 && m.calls[0].id !== held.id)).calls;
        await panel.send({ type: 'release', id: second.id, reply: { action: 'twice' } });
        expect(await twice).toBe(200);
        await waitFor(() => h.requests.filter((r) => r.path === '/graphql').length === 3, { label: 'both sends' });

        const started = Date.now();
        const last = page.evaluate(() => fetch('/graphql', { method: 'POST', body: 'y' }).then(() => Date.now()));
        await panel.until('held', (m) => m.calls.length === 1 && m.calls[0].id !== second.id);
        const closedAt = Date.now();
        await panel.close();
        expect((await last) - closedAt).toBeLessThan(1000);
        expect(closedAt).toBeGreaterThanOrEqual(started);
    });

    test('feature 16: a 20 MB file has the same SHA-256 in the page; no call, no bytes', async () => {
        const page = await open();
        const bytes = nodeCrypto.randomBytes(20 * 1024 * 1024);
        const wanted = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
        // As a page of ours sends a file: in pieces, as text.
        const step = 3 * 1024 * 1024;
        let body;
        for (let at = 0; at < bytes.length; at += step) {
            ({ body } = await ok(h, { type: 'putBody', upload: 'big', base64: bytes.subarray(at, at + step).toString('base64'), more: at + step < bytes.length }));
        }
        expect(body.id).toBe(wanted);
        await h.saveRule(mock('pdf', '*/api/statement', { headers: {}, file: { id: body.id, name: 'statement.pdf', type: 'application/pdf', size: body.size } }));
        await h.waitForRulesInPage(page, 'pdf');
        const got = await page.evaluate(async () => {
            const started = performance.now();
            const blob = await (await fetch('/api/statement')).blob();
            const ms = performance.now() - started;
            const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
            const part = await fetch('/api/statement', { headers: { Range: 'bytes=0-9' } });
            return { size: blob.size, type: blob.type, ms, hash: Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join(''), part: [part.status, (await part.arrayBuffer()).byteLength, part.headers.get('content-range')] };
        });
        expect(got).toMatchObject({ size: bytes.length, type: 'application/pdf', hash: wanted, part: [206, 10, `bytes 0-9/${bytes.length}`] });
        console.log(`20 MB file reached the page in ${Math.round(got.ms)} ms`);
    });

    test('feature 34: a 3.2 MB answer saves; one kept ready answers a call that cannot wait', async () => {
        const page = await open();
        const big = JSON.stringify({ rows: 'x'.repeat(3.2 * 1024 * 1024) });
        await h.saveRule(mock('big', '*/api/big', { body: big }));
        await h.saveRule(mock('ready', '*/api/ready', { body: big, ready: true }));
        await h.waitForRulesInPage(page, ['big', 'ready']);
        expect((await page.evaluate(() => fetch('/api/big').then((r) => r.text()))).length).toBe(big.length);
        const sync = (url) => page.evaluate((u) => { const x = new XMLHttpRequest(); x.open('GET', u, false); x.send(); return x.responseText.length; }, url);
        expect(await sync('/api/ready')).toBe(big.length);
        expect(await sync('/api/big')).toBeLessThan(1000); // it went to the server, and the log says so
        const { entries } = await ok(h, { type: 'getInterceptionLog' });
        await waitFor(async () => ((await ok(h, { type: 'getInterceptionLog' })).entries || entries).some((e) => /cannot wait/.test(e.note || '')), { label: 'the log line' });
    });

    test('feature 30: a strict page gets the answers of a server on this computer that knows nothing of CORS', async () => {
        const seen = [];
        const mine = http.createServer((req, res) => {
            seen.push({ method: req.method, url: req.url, origin: req.headers.origin, cookie: req.headers.cookie });
            if (req.method === 'OPTIONS') { res.writeHead(405); res.end(); return; }
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => { res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ mine: true, body })); });
        });
        await new Promise((r) => mine.listen(0, '127.0.0.1', r));
        try {
            const to = `http://127.0.0.1:${mine.address().port}`;
            expect(await ok(h, { type: 'testLink', destination: to })).toMatchObject({ reached: true });
            await h.saveRule({ id: 'link', name: 'link', enabled: true, type: 'redirect', match: { url: '*/api/*', method: '*', pageDomains: ['127.0.0.1'] }, redirect: { destination: to, via: 'splicetap', stripPath: '/api', addPath: '/v2' } });
            const page = await open('/csp-page');
            await page.evaluate(() => { document.cookie = 'live=1'; });
            await h.waitForRulesInPage(page, 'link');
            seen.length = 0;
            const got = await pageFetch(page, '/api/orders?page=2', { method: 'PUT', headers: { 'X-Mine': '1' }, body: 'hello' });
            expect(got).toMatchObject({ status: 201, body: { mine: true, body: 'hello' } });
            expect(seen.map((s) => [s.method, s.url, s.cookie])).toEqual([['PUT', '/v2/orders?page=2', undefined]]);
            console.log('Origin a linked server sees: ' + seen[0].origin);
        } finally {
            mine.close();
        }
        await sleep(100);
        expect(await ok(h, { type: 'testLink', destination: 'http://127.0.0.1:9' })).toMatchObject({ reached: false });
    });

    test('feature 6: Chrome judges the table as the page does', async () => {
        const S = require('../../src/rule-schema');
        const D = require('../../service_worker/dnr');
        const cases = MATCHING_TABLE.map(([name, match, method, url, want]) => ({ name, method, url, want, rule: { id: 'h', name: 'h', enabled: true, type: 'headers', dnrRuleId: 1, match: { url: '*', method: '*', ...match }, headersMod: { request: [{ op: 'set', name: 'X-A', value: 'b' }], response: [] } } }))
            .filter((c) => S.validateRule(c.rule).errors.length === 0)
            .map((c) => ({ ...c, dnr: D.ruleToDnr(c.rule) }));
        expect(cases.length).toBeGreaterThan(20);
        const wrong = await h.extensionEval(async (list) => {
            const out = [];
            const dnr = chrome.declarativeNetRequest;
            if (!dnr.testMatchOutcome) return 'unavailable';
            for (const c of list) {
                await dnr.updateSessionRules({ removeRuleIds: [77], addRules: [{ ...c.dnr, id: 77, priority: 5000000 }] });
                const { matchedRules } = await dnr.testMatchOutcome({ url: c.url, method: c.method.toLowerCase(), type: 'xmlhttprequest' });
                if (matchedRules.some((r) => r.ruleId === 77) !== c.want) out.push(c.name);
            }
            await dnr.updateSessionRules({ removeRuleIds: [77] });
            return out;
        }, cases);
        // Chrome 120 has no way to ask; the table is judged there by the unit tests.
        if (chromeMajor() < 128) expect(wrong).toBe('unavailable');
        else expect(wrong).toEqual([]);
    });

    test('feature 14: another site is never touched, and mocks are left alone', async () => {
        const page = await open();
        const other = await h.browser.newPage();
        pages.push(other);
        await other.goto(h.baseUrl.replace('127.0.0.1', 'localhost') + '/page', { waitUntil: 'load' });
        await h.saveRule(mock('m', '*/api/mocked'));
        await ok(h, { type: 'setShaky', where: 'site', tabId: await tabId(h, page), settings: { percent: 100, mix: ['500'] } });
        await settle(page, '/api/any', status(500));
        expect((await pageFetch(page, '/api/mocked')).status).toBe(200);
        for (let i = 0; i < 10; i++) expect((await pageFetch(other, '/api/any')).status).toBe(200);
    });

    test('nothing here logged an error', () => {
        expect(h.allErrors.filter((e) => !/Failed to load resource/.test(e.text))).toEqual([]);
    });
});

describe('the worker asleep', () => {
    let h;
    beforeAll(async () => { h = await launch({ attachWorker: false }); });
    afterAll(async () => { if (h) await h.close(); });

    test('features 8 and 20: a held call and two tabs\' setups outlive the background worker', async () => {
        const [a, b] = [await h.openPage(), await h.openPage()];
        const [ta, tb] = [await tabId(h, a), await tabId(h, b)];
        await ok(h, { type: 'addNow', tabId: ta, rule: mock('na', '*/api/where', { body: 'A' }) });
        await ok(h, { type: 'addNow', tabId: tb, rule: mock('nb', '*/api/where', { body: 'B' }) });
        await settle(a, '/api/where', (r) => r.body === 'A');
        const panel = await connect(h, ta);
        await panel.send({ type: 'holds', holds: [{ id: 'h', phase: 'request', match: { url: '*/graphql', method: '*' } }] });
        await sleep(200);
        const answer = a.evaluate(() => fetch('/graphql', { method: 'POST', body: 'z' }).then((r) => r.json()));
        const [held] = (await panel.until('held', (m) => m.calls.length === 1)).calls;
        await h.waitForWorkerIdleExit(90000);
        await panel.send({ type: 'release', id: held.id, reply: { action: 'go', changes: { body: 'edited' } } });
        expect((await answer).received).toBe('edited');
        expect((await pageFetch(a, '/api/where')).body).toBe('A');
        await b.reload({ waitUntil: 'load' });
        expect((await settle(b, '/api/where', (r) => r.marker === 'true')).body).toBe('B');
    });
});
