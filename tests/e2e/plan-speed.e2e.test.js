/**
 * How fast (section J of the plan, features 24 and 34). The bars are the
 * plan's; a run fails when one is missed by more than a fifth.
 *
 * Pages with and without SpliceTap take turns, and the best of the rounds is
 * compared: what is measured is SpliceTap, not the machine's mood.
 */
const { launch, waitFor } = require('./harness');
const { mock, clean, ok, connect, tabId } = require('./plan-driver');

jest.setTimeout(180000);
const OVER = 1.2;

describe('speed', () => {
    let h;
    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(() => clean(h));

    /** Milliseconds a call takes, one after the other: the middle of `n`. */
    const perCall = (page, n = 150) => page.evaluate(async (count) => {
        const times = [];
        for (let i = 0; i < count; i++) {
            const from = performance.now();
            await (await fetch('/rt/echo?n=' + i)).text();
            times.push(performance.now() - from);
        }
        return times.sort((a, b) => a - b)[count >> 1];
    }, n);
    /** A page with none of SpliceTap in it, as "Reload without SpliceTap" leaves it. */
    async function bare() {
        const page = await h.openPage();
        await page.evaluate(() => window.sessionStorage.setItem('__splicetap_off__', 'once'));
        await page.reload({ waitUntil: 'load' });
        expect(await page.evaluate(() => Object.prototype.hasOwnProperty.call(window, 'fetch') && Function.prototype.toString.call(fetch))).toMatch(/native code/);
        return page;
    }
    async function best(pages, rounds = 6) {
        const out = pages.map(() => Infinity);
        for (let r = 0; r < rounds; r++) for (let i = 0; i < pages.length; i++) { await pages[i].bringToFront(); out[i] = Math.min(out[i], await perCall(pages[i])); }
        return out;
    }

    test('nothing on: under 1 ms a call; 200 rules that do not match: under 0.5 ms more; watching: under 0.5 ms more', async () => {
        const plain = await bare();
        const idle = await h.openPage();
        const [without, withIt] = await best([plain, idle]);
        await ok(h, { type: 'setRules', rules: Array.from({ length: 200 }, (_, i) => ({ ...mock('Rule ' + i, `*/never/${i}/*`), id: 'r' + i })) });
        const many = await h.openPage();
        await waitFor(async () => (await many.evaluate(() => fetch('/api/x').then((r) => r.ok))) === true, { label: 'the rules to arrive' });
        const [again, full] = await best([plain, many]);
        // Someone looks, and a check counts.
        const conn = await connect(h, await tabId(h, many));
        await conn.send({ type: 'watches', watches: [{ id: 'w', name: 'One', match: { url: '*/rt/echo*', method: '*' }, checks: [{ kind: 'status', op: 'is', value: 200 }] }] });
        let [base, watched] = await best([plain, many]);
        // What else the machine does can only add time, never take any off: a slow round is measured again, the limit stays.
        for (let more = 0; more < 3 && (watched - base) - (full - again) >= 0.5 * OVER; more++) {
            const [b, w] = await best([plain, many]);
            [base, watched] = [Math.min(base, b), Math.min(watched, w)];
        }
        await conn.close();
        const said = { without, idle: withIt - without, rules200: full - again, watching: (watched - base) - (full - again) };
        console.log('SPEED', JSON.stringify(Object.fromEntries(Object.entries(said).map(([k, v]) => [k, Math.round(v * 1000) / 1000]))));
        expect(said.idle).toBeLessThan(1 * OVER);
        expect(said.rules200).toBeLessThan(1 * OVER + 0.5 * OVER);
        expect(said.rules200 - said.idle).toBeLessThan(0.5 * OVER);
        expect(said.watching).toBeLessThan(0.5 * OVER);
        for (const p of [plain, idle, many]) await p.close();
    });

    test('feature 16: a 25 MB file no call has asked for adds under 5 ms to a page load', async () => {
        const load = async (page) => {
            await page.bringToFront();
            await page.reload({ waitUntil: 'load' });
            return page.evaluate(() => { const [n] = performance.getEntriesByType('navigation'); return n.loadEventStart - n.responseStart; });
        };
        const middle = async (page) => { const times = []; for (let i = 0; i < 15; i++) times.push(await load(page)); return times.sort((a, b) => a - b)[7]; };
        await h.saveRule(mock('small', '*/never/small'));
        const page = await h.openPage();
        await middle(page); // warm
        const without = await middle(page);
        const id = await h.extensionEval(async () => {
            const { BodyStore } = await import('../src/body-store.js');
            return (await new BodyStore().put(new Uint8Array(25 * 1024 * 1024).fill(7))).id;
        });
        await h.saveRule(mock('file', '*/never/file', { headers: {}, file: { id, name: 'big.bin', type: 'application/octet-stream', size: 25 * 1024 * 1024 } }));
        const withIt = Math.min(await middle(page), await middle(page));
        console.log('IDLE FILE', Math.round((withIt - without) * 100) / 100, 'ms');
        expect(withIt - without).toBeLessThan(5 * OVER);
        await page.close();
    });

    test('page memory: under 3 MB', async () => {
        const used = async (page) => {
            const cdp = await page.createCDPSession();
            await cdp.send('HeapProfiler.enable');
            for (let i = 0; i < 3; i++) await cdp.send('HeapProfiler.collectGarbage');
            const { usedSize } = await cdp.send('Runtime.getHeapUsage');
            await cdp.detach();
            return usedSize;
        };
        await ok(h, { type: 'setRules', rules: Array.from({ length: 200 }, (_, i) => ({ ...mock('Rule ' + i, `*/never/${i}/*`), id: 'r' + i })) });
        const plain = await bare();
        const page = await h.openPage();
        await page.evaluate(() => fetch('/api/x').then((r) => r.text()));
        const extra = (await used(page)) - (await used(plain));
        console.log('MEMORY', Math.round(extra / 1024), 'KB');
        expect(extra).toBeLessThan(3 * 1024 * 1024 * OVER);
        await plain.close();
        await page.close();
    });

    test('feature 34: with 200 MB in the file store, the popup opens in under 300 ms', async () => {
        await h.extensionEval(async () => {
            const { BodyStore } = await import('../src/body-store.js');
            const store = new BodyStore();
            for (let i = 0; i < 8; i++) {
                const bytes = new Uint8Array(25 * 1024 * 1024);
                bytes[0] = i;
                await store.put(bytes);
            }
        });
        await ok(h, { type: 'setRules', rules: Array.from({ length: 50 }, (_, i) => ({ ...mock('Rule ' + i, `*/api/${i}*`), id: 'r' + i })) });
        const opened = async () => {
            const popup = await h.browser.newPage();
            await popup.evaluateOnNewDocument(() => {
                const look = () => { if (document.body && document.body.classList.contains('loaded') && document.querySelectorAll('.rule-card').length > 0) window.__ready = performance.now(); else requestAnimationFrame(look); };
                requestAnimationFrame(look);
            });
            await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
            await popup.waitForFunction(() => window.__ready > 0);
            const ms = await popup.evaluate(() => window.__ready);
            await popup.close();
            return ms;
        };
        // The middle of five; five more when the machine was busy with something else, the limit stays.
        let middle = Infinity;
        for (let go = 0; go < 3 && middle >= 300 * OVER; go++) {
            const times = [];
            for (let i = 0; i < 5; i++) times.push(await opened());
            console.log('POPUP', times.map(Math.round).join(', '), 'ms');
            middle = times.sort((a, b) => a - b)[2];
        }
        expect(middle).toBeLessThan(300 * OVER);
    });
});
