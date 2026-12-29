/**
 * Feature 23, "Check this page", against the practice app in a real Chrome,
 * driven through the same messages the check screen sends.
 */
const { launch, waitFor, sleep } = require('./harness');
const { clean, ok, tabId } = require('./plan-driver');
const { startPracticeApp } = require('./practice-app');

jest.setTimeout(420000);

const state = async (h) => h.bg({ type: 'getCheck' });
/** Start, and wait for the choice of cases (or the end). */
async function first(h, page, extra) {
    const id = await tabId(h, page);
    await ok(h, { type: 'startCheck', tabId: id, ...extra });
    return waitFor(async () => { const s = await state(h); return !s.step || s.step.phase === 'choose' ? s : null; }, { timeout: 60000, interval: 300, label: 'the first two loads' });
}
/** Run the ticked rows through these states, to the end. */
async function cases(h, got, states, options = {}) {
    await ok(h, { type: 'runCases', rows: options.rows || got.check.rows.filter((r) => r.tick).map((r) => r.key), states, ignore: options.ignore });
    const done = await waitFor(async () => { const s = await state(h); return s.step ? null : s; }, { timeout: 200000, interval: 300, label: 'the cases to finish' });
    return done.check;
}
const rulesLeft = (h) => h.extensionEval(async () => (await chrome.declarativeNetRequest.getSessionRules()).filter((r) => r.priority >= 3000000).length);

describe('the practice app', () => {
    let app;
    beforeAll(async () => { app = await startPracticeApp(); });
    afterAll(async () => { if (app) await app.close(); });

    test('at least 8 of 10 weak screens say Look here, at most 3 of 10 good ones', async () => {
        const jobs = [];
        for (let i = 1; i <= 10; i++) jobs.push('weak/' + i, 'good/' + i);
        const results = {};
        const worker = async () => {
            const h = await launch();
            try {
                for (let job = jobs.shift(); job; job = jobs.shift()) {
                    const page = await h.browser.newPage();
                    await page.goto(`${app.url}/${job}`, { waitUntil: 'load' });
                    await sleep(300);
                    const got = await first(h, page);
                    const check = await cases(h, got, ['500', 'slow', 'empty']);
                    results[job] = check.runs[0].cells.map((c) => `${c.state}: ${c.word}${c.clues.length ? ' (' + c.clues.join('; ') + ')' : ''}`);
                    await page.close();
                }
            } finally {
                await h.close();
            }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
        const flagged = (kind) => Object.keys(results).filter((k) => k.startsWith(kind) && results[k].some((r) => /Look here/.test(r)));
        const said = JSON.stringify(results, null, 1);
        expect([flagged('weak').length >= 8, flagged('good').length <= 3, said]).toEqual([true, true, said]);
        expect(Object.values(results).every((r) => r.length === 3 && !r.some((x) => /Could not run/.test(x)))).toBe(true);
    });
});

describe('what it must never do', () => {
    let h;
    let app;
    let page;
    beforeAll(async () => { app = await startPracticeApp(); h = await launch(); });
    afterAll(async () => { if (h) await h.close(); if (app) await app.close(); });
    beforeEach(async () => { await clean(h); page = await h.browser.newPage(); });
    afterEach(async () => { await h.bg({ type: 'stopCheck' }); await page.close().catch(() => {}); });
    const open = async (path) => { await page.goto(app.url + path, { waitUntil: 'load' }); await sleep(500); };

    test('not one write from load 2 on: fetch, synchronous XHR, form, beacon, worker, service worker, socket', async () => {
        await open('/writer');
        await waitFor(() => new Set(app.writes).size >= 8, { label: 'every way of writing to work without SpliceTap' });
        const id = await tabId(h, page);
        await ok(h, { type: 'startCheck', tabId: id });
        await waitFor(async () => { const s = await state(h); return s.check && s.check.first ? s : null; }, { timeout: 60000, label: 'load 1' });
        app.writes.length = 0;
        const got = await waitFor(async () => { const s = await state(h); return s.step && s.step.phase === 'choose' ? s : null; }, { timeout: 60000, label: 'load 2' });
        expect(got.check.rows.find((r) => /orders/.test(r.url))).toMatchObject({ why: '', tick: true });
        expect(got.check.rows.filter((r) => /write/.test(r.url)).every((r) => !r.tick)).toBe(true);
        const check = await cases(h, got, ['500', 'empty']);
        expect(check.runs[0].cells.map((c) => c.word)).not.toContain('Could not run');
        // At the end the tab goes back and loads as on any day, writes and all.
        await waitFor(() => app.writes.includes('/write/fetch'), { label: 'the page to be back at work' });
        expect(app.writes.slice(0, app.writes.lastIndexOf('(load)')).filter((w) => w !== '(load)')).toEqual([]); // not even the beacon of the last page as it goes
        expect(app.writes).not.toContain('/write/leaving');
        await waitFor(async () => (await rulesLeft(h)) === 0, { label: 'the rules to go' });
    });

    test('covered: it waits, does that case again, and never keeps a picture of something else', async () => {
        await open('/good/1');
        const got = await first(h, page);
        const { tick } = got.check.rows[0];
        expect(tick).toBe(true);
        await ok(h, { type: 'runCases', rows: [got.check.rows[0].key], states: ['500', 'empty'] });
        const id = await tabId(h, page);
        // Another tab in front of it, in its own window: hidden, as when covered.
        const front = await h.extensionEval(async (tab) => (await chrome.tabs.create({ windowId: (await chrome.tabs.get(tab)).windowId, active: true, url: 'about:blank' })).id, id);
        await waitFor(async () => { const s = await state(h); return s.step && s.step.covered; }, { timeout: 20000, label: 'the check to say it is covered' });
        await sleep(3000);
        expect((await state(h)).check.runs[0].cells.filter((c) => c.word)).toEqual([]);
        await h.extensionEval(async ([tab, other]) => { await chrome.tabs.remove(other); await chrome.tabs.update(tab, { active: true }); }, [id, front]);
        const { check } = await waitFor(async () => { const s = await state(h); return s.step === null ? s : null; }, { timeout: 90000, label: 'the run to finish' });
        expect(check.runs[0].cells.map((c) => [c.word === 'Could not run', !!c.picture])).toEqual([[false, true], [false, true]]);
    });

    test('a page that tries again three times: the picture is of its message, not of its spinner', async () => {
        await open('/good/2');
        const got = await first(h, page);
        const check = await cases(h, got, ['500']);
        const [cell] = check.runs[0].cells;
        expect(cell).toMatchObject({ word: 'Nothing noticed', picture: expect.any(String), other: expect.any(String) });
        expect(cell.ms).toBeGreaterThan(7000);
        const { marks } = (await ok(h, { type: 'saveCheck', id: check.id, name: 'Kept', keep: true, marks: { [`${cell.key}|500`]: { mark: 'ok', note: 'fine' } } })).check;
        expect(marks[`${cell.key}|500`]).toMatchObject({ mark: 'ok', note: 'fine' });
        // Again, against the saved recording: the server is not asked.
        const before = app.reads();
        const again = await first(h, page, { check: check.id });
        expect(again.check.rows).toMatchObject([{ tick: true }]);
        expect(app.reads()).toBe(before);
        await h.bg({ type: 'stopCheck' });
    });

    test('pages with nothing to check, that keep their data, or change by themselves, say so', async () => {
        await open('/ready-made');
        const none = await first(h, page);
        expect(none.step).toBe(null);
        expect(none.check.nothing).toMatch(/arrives with its data already in it/);
        await open('/keeps');
        const keeps = await first(h, page);
        expect(keeps.check.nothing || keeps.check.rows[0].why).toMatch(/data already|on this device/);
        await h.bg({ type: 'stopCheck' });
        await open('/clock');
        const clock = await first(h, page);
        expect(clock.check.changes).toEqual([{ at: '#clock', was: expect.any(String), now: expect.any(String) }]);
        const done = await cases(h, clock, ['empty'], { ignore: ['#clock'] });
        expect(done.runs[0].cells[0].word).toBe('Look here');
    });

    test('a long page: a picture a screen, six at most', async () => {
        await open('/good/1');
        const got = await first(h, page);
        await page.evaluate(() => 1);
        const { check } = await (async () => {
            await ok(h, { type: 'runCases', rows: [got.check.rows[0].key], states: ['500'], long: true });
            return waitFor(async () => { const s = await state(h); return s.step ? null : s; }, { timeout: 90000, interval: 300, label: 'the case to finish' });
        })();
        const short = check.runs[0].cells[0];
        expect(short.more).toBe(undefined); // it fits one screen
        await open('/long');
        const long = await first(h, page);
        await ok(h, { type: 'runCases', rows: [long.check.rows[0].key], states: ['500'], long: true });
        const done = await waitFor(async () => { const s = await state(h); return s.step ? null : s; }, { timeout: 90000, interval: 300, label: 'the case to finish' });
        expect(done.check.runs[0].cells[0].more.length).toBe(5);
        expect(new Set(done.check.runs[0].cells[0].more).size).toBe(5);
    });

    test('a state behind a click, by hand: the write never leaves, however often it is tried, and both pictures are taken', async () => {
        await open('/good/1');
        app.writes.length = 0;
        const id = await tabId(h, page);
        const { id: rule } = await ok(h, { type: 'guide', tabId: id, state: '500', match: { url: `${app.url}/write/*`, method: 'POST' } });
        const save = () => page.evaluate(async () => { const out = []; for (let i = 0; i < 3; i++) { out.push((await fetch('/write/save', { method: 'POST', body: 'x' })).status); await new Promise((r) => setTimeout(r, 700)); } return out; });
        await waitFor(async () => ((await h.bg({ type: 'getTab', tabId: id })).tab.now || []).some((r) => r.id === rule), { label: 'the state to be ready' });
        await sleep(300);
        expect(await save()).toEqual([500, 500, 500]);
        const guided = await waitFor(async () => { const g = (await h.bg({ type: 'getGuided' })).guided; return g && g.done ? g : null; }, { timeout: 15000, label: 'the pictures' });
        expect(guided).toMatchObject({ state: '500', used: true, picture: expect.any(String), other: expect.any(String) });
        expect(app.writes).toEqual([]);
        await waitFor(async () => ((await h.bg({ type: 'getTab', tabId: id })).tab.now || []).length === 0, { label: 'nothing to stay behind' });
        await sleep(300);
        expect((await page.evaluate(async () => (await fetch('/write/save', { method: 'POST', body: 'x' })).status))).toBe(200);
    });

    test('stopped, or its window closed: no rule stays, the tab is back and works', async () => {
        await open('/good/1');
        const windowOf = () => h.extensionEval(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).windowId, page.url());
        const home = await windowOf();
        await first(h, page);
        expect(await windowOf()).not.toBe(home);
        expect(await rulesLeft(h)).toBeGreaterThan(2);
        await ok(h, { type: 'stopCheck' });
        await waitFor(async () => (await rulesLeft(h)) === 0, { label: 'the rules to go' });
        await waitFor(async () => (await windowOf()) === home, { label: 'the tab to come back' });
        await waitFor(() => page.evaluate(() => /Blue lamp/.test(document.body.innerText)).catch(() => false), { label: 'the page to work again' });
        expect(await page.evaluate(() => window.sessionStorage.length)).toBe(0);
        await first(h, page);
        await page.close();
        await waitFor(async () => (await rulesLeft(h)) === 0, { label: 'the rules to go with the window' });
        expect((await state(h)).check.problem).toMatch(/closed/);
        page = await h.browser.newPage();
    });
});

test('Chrome stops the worker during a run: it goes on at the next case', async () => {
    const app = await startPracticeApp();
    const h = await launch({ attachWorker: false });
    try {
        const page = await h.browser.newPage();
        await page.goto(app.url + '/good/3', { waitUntil: 'load' });
        await sleep(300);
        const got = await first(h, page);
        await ok(h, { type: 'runCases', rows: got.check.rows.filter((r) => r.tick).map((r) => r.key), states: ['empty', '500', '404', 'offline'] });
        await waitFor(async () => { const s = await state(h); return s.check.runs[0].cells[0].word ? s : null; }, { timeout: 30000, label: 'the first case' });
        const target = h.browser.targets().find((t) => t.type() === 'service_worker' && t.url().includes(h.extensionId));
        const cdp = await h.browser.target().createCDPSession();
        await cdp.send('Target.closeTarget', { targetId: target._targetId }).catch(() => undefined);
        const done = await waitFor(async () => { const s = await state(h); return s.step ? null : s; }, { timeout: 90000, interval: 500, label: 'the run to finish' });
        expect(done.check.runs[0].cells.map((c) => c.word)).toEqual(['Nothing noticed', 'Nothing noticed', 'Nothing noticed', 'Nothing noticed']);
        expect(await rulesLeft(h)).toBe(0);
    } finally {
        await h.close();
        await app.close();
    }
});
