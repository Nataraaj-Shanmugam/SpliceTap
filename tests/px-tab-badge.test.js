/**
 * P6-4: the per-tab badge and the "fired on this tab" list.
 *
 * The background counts, per tab, the distinct rules that fired there since
 * the tab's last top-level navigation — from the interceptor's log entries
 * (logInterception, logInterceptionBatch, by sender.tab.id) and from the
 * network observer's — and draws that tab's badge and tooltip with
 * chrome.action's { tabId } calls. CHAOS, REC and OFF still outrank it on
 * every tab. Counts live in chrome.storage.session, survive a worker restart,
 * reset on navigation and go when the tab closes. getTabHits serves the
 * popup's list.
 *
 * The popup's side (the disclosure and the list) is covered by
 * tests/e2e/px-tab-badge.e2e.test.js; its wording helpers are below.
 */

const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');
const H = require('../popup/popup-helpers');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };
const pageIn = (tabId, frameId = 0) => ({
    id: 'test-extension-id', url: 'https://site.test/app', origin: 'https://site.test', frameId, tab: { id: tabId }
});
const quietConsole = Object.assign({}, console, { log() {}, error() {}, warn() {} });

const BLUE = '#1e63f5';
const TEAL = '#0e7490';

let restoreChrome = null;
let activeBackground = null;

async function setup(options = {}) {
    const mock = createChromeMock(options);
    restoreChrome = installChrome(mock.chrome);
    const bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quietConsole }).default;
    activeBackground = bg;
    await bg.ready;
    const send = (message, sender = EXTENSION_PAGE) => mock.dispatchMessage(message, sender);
    return { mock, bg, send };
}

afterEach(() => {
    if (activeBackground) {
        clearTimeout(activeBackground._trailingFlushTimer);
        activeBackground._trailingFlushTimer = null;
        clearTimeout(activeBackground._tabBadgeTimer);
        activeBackground._tabBadgeTimer = null;
    }
    activeBackground = null;
    if (restoreChrome) restoreChrome();
    restoreChrome = null;
});

const rule = (id, overrides = {}) => ({
    id,
    name: `Rule ${id}`,
    type: 'mock',
    enabled: true,
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, statusText: 'OK', headers: {}, body: { from: id }, delay: 0, mode: 'static' },
    ...overrides
});

let seq = 0;
const entry = (ruleId, extra = {}) => ({
    ts: Date.now() + (seq++), url: `https://site.test/api/${ruleId}?n=${seq}`, method: 'GET',
    ruleId, ruleName: `Rule ${ruleId}`, ruleType: 'mock', status: 200, kind: 'rule', ...extra
});

/** Log one entry from `tabId`'s page, then draw the badges now (they are debounced). */
async function hit({ send, bg }, tabId, ruleId, extra) {
    const res = await send({ type: 'logInterception', entry: entry(ruleId, extra) }, pageIn(tabId));
    await bg._flushTabBadges();
    return res;
}

const twoRules = () => ({ initial: { spliceTapRules: [rule('a'), rule('b'), rule('c', { enabled: false })] } });

describe('P6-4: a tab\'s badge counts the rules that fired there', () => {
    test('the tab shows how many distinct rules fired; the global badge still counts the rules on', async () => {
        const ctx = await setup(twoRules());
        expect(ctx.mock.badge.text).toBe('2');
        expect(ctx.mock.badge.title).toBe('SpliceTap: 2 rules on');

        await hit(ctx, 7, 'a');
        expect(ctx.mock.badge.tabs[7]).toEqual({
            text: '1', color: TEAL, title: 'SpliceTap: 1 rule fired on this tab (1 request); 2 rules on'
        });
        await hit(ctx, 7, 'a');
        await hit(ctx, 7, 'b');
        expect(ctx.mock.badge.tabs[7]).toEqual({
            text: '2', color: TEAL, title: 'SpliceTap: 2 rules fired on this tab (3 requests); 2 rules on'
        });
        // Global, and other tabs, untouched.
        expect(ctx.mock.badge.text).toBe('2');
        expect(ctx.mock.badge.tabs[8]).toBeUndefined();
    });

    test('a batch counts each entry it accepts, against the sender\'s tab (never one named in the body)', async () => {
        const ctx = await setup(twoRules());
        const res = await ctx.send({
            type: 'logInterceptionBatch',
            entries: [entry('a', { tabId: 99 }), entry('b'), entry('nope'), entry('a')]
        }, pageIn(5, 3));
        expect(res.accepted).toBe(3);
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[5]).toMatchObject({ text: '2', title: 'SpliceTap: 2 rules fired on this tab (3 requests); 2 rules on' });
        expect(ctx.mock.badge.tabs[99]).toBeUndefined();
    });

    test('network-layer matches the observer logs count too', async () => {
        const headers = {
            id: 'h', name: 'Add header', type: 'headers', enabled: true, dnrRuleId: 3,
            match: { url: '*/echo*', method: '*' },
            headersMod: { request: [{ op: 'set', name: 'X-T', value: '1' }], response: [] }
        };
        const ctx = await setup({ initial: { spliceTapRules: [headers] } });
        expect(ctx.bg._logObserved(headers, 'sendHeaders', { tabId: 4, url: 'https://site.test/echo?token=s3cret', method: 'GET' })).toBe(true);
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[4]).toMatchObject({ text: '1', color: TEAL });
        const hits = await ctx.send({ type: 'getTabHits', tabId: 4 });
        // Redacted, as the log is.
        expect(hits.rules).toEqual([expect.objectContaining({ ruleId: 'h', name: 'Add header', hits: 1 })]);
        expect(hits.rules[0].lastUrl).not.toMatch(/s3cret/);
        // A request with no tab (a worker's, a prefetch) has no badge to count on.
        expect(ctx.bg._logObserved(headers, 'sendHeaders', { tabId: -1, url: 'https://site.test/echo', method: 'GET' })).toBe(true);
        expect(Object.keys(ctx.bg.tabHits)).toEqual(['4']);
    });

    test('a chaos failure is no rule\'s, so it is not counted', async () => {
        const ctx = await setup(twoRules());
        await ctx.send({ type: 'logInterception', entry: { ts: Date.now(), url: 'https://site.test/x', method: 'GET', kind: 'chaos', status: 'failed' } }, pageIn(7));
        await ctx.bg._flushTabBadges();
        expect(ctx.bg.tabHits[7]).toBeUndefined();
        expect(ctx.mock.badge.tabs[7]).toBeUndefined();
    });

    test('over 99 rules reads 99+', async () => {
        const rules = Array.from({ length: 101 }, (_, i) => rule(`r${i}`));
        const ctx = await setup({ initial: { spliceTapRules: rules } });
        expect(ctx.mock.badge.text).toBe('99+');
        await ctx.send({ type: 'logInterceptionBatch', entries: rules.map((r) => entry(r.id)) }, pageIn(7));
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[7].text).toBe('99+');
        expect(ctx.mock.badge.tabs[7].title).toBe('SpliceTap: 101 rules fired on this tab (101 requests); 101 rules on');
    });
});

describe('P6-4: CHAOS, REC and OFF still win on every tab', () => {
    test.each([
        ['CHAOS', (send) => send({ type: 'settingsUpdated', settings: { chaosMode: { enabled: true, failureRate: 0.25 } } }),
            '#b91c1c', 'SpliceTap: chaos mode is on (25% of requests fail); 1 rule fired on this tab (1 request); 2 rules on'],
        ['REC', (send) => send({ type: 'setCaptureArmed', armed: true }),
            '#b45309', 'SpliceTap: recording responses (Capture is on); 1 rule fired on this tab (1 request); 2 rules on'],
        ['OFF', (send) => send({ type: 'toggleExtension', active: false }),
            '#6b7280', 'SpliceTap: off; 1 rule fired on this tab (1 request); 2 rules on']
    ])('%s replaces the tab\'s count, and the count comes back after', async (text, turnOn, color, title) => {
        const ctx = await setup(twoRules());
        await hit(ctx, 7, 'a');
        expect(ctx.mock.badge.tabs[7].text).toBe('1');

        await turnOn(ctx.send);
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.text).toBe(text);
        expect(ctx.mock.badge.tabs[7]).toEqual({ text, color, title });

        // A hit while it is on does not take the state's place either.
        await hit(ctx, 7, 'b');
        expect(ctx.mock.badge.tabs[7].text).toBe(text);

        if (text === 'CHAOS') await ctx.send({ type: 'settingsUpdated', settings: { chaosMode: { enabled: false, failureRate: 0.25 } } });
        if (text === 'REC') await ctx.send({ type: 'setCaptureArmed', armed: false });
        if (text === 'OFF') await ctx.send({ type: 'toggleExtension', active: true });
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[7]).toMatchObject({ text: '2', color: TEAL });
    });

    test('a rule change redraws the tab\'s tooltip with the new "rules on" count', async () => {
        const ctx = await setup(twoRules());
        await hit(ctx, 7, 'a');
        await ctx.send({ type: 'toggleRule', ruleId: 'c', enabled: true });
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[7].title).toBe('SpliceTap: 1 rule fired on this tab (1 request); 3 rules on');
    });
});

describe('P6-4: counts start again on navigation and go with the tab', () => {
    const updated = (mock, tabId, changeInfo, tab = {}) => mock.events.onTabUpdated._emit(tabId, changeInfo, { id: tabId, ...tab });

    test('a top-level load resets the tab to the global badge', async () => {
        const ctx = await setup(twoRules());
        updated(ctx.mock, 7, { status: 'loading', url: 'https://site.test/one' });
        await hit(ctx, 7, 'a');
        expect(ctx.mock.badge.tabs[7].text).toBe('1');

        updated(ctx.mock, 7, { status: 'loading', url: 'https://site.test/two' });
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[7]).toEqual({ text: '2', color: BLUE, title: 'SpliceTap: 2 rules on' });
        expect((await ctx.send({ type: 'getTabHits', tabId: 7 })).rules).toEqual([]);
    });

    test('a reload (loading, same URL) resets; a same-document URL change resets; a fragment change does not', async () => {
        const ctx = await setup(twoRules());
        updated(ctx.mock, 7, { status: 'loading', url: 'https://site.test/app' });
        await hit(ctx, 7, 'a');
        updated(ctx.mock, 7, { status: 'complete' });
        updated(ctx.mock, 7, { url: 'https://site.test/app#section' });
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[7].text).toBe('1');
        // The same URL reported again, apart from its fragment: no reset either.
        updated(ctx.mock, 7, { url: 'https://site.test/app' });
        expect(ctx.bg.tabHits[7].requests).toBe(1);

        updated(ctx.mock, 7, { url: 'https://site.test/app/settings' }); // history.pushState
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[7].text).toBe('2');
        expect(ctx.bg.tabHits[7].requests).toBe(0);

        await hit(ctx, 7, 'b');
        updated(ctx.mock, 7, { status: 'loading' }); // a reload carries no URL
        expect(ctx.bg.tabHits[7].requests).toBe(0);
    });

    test('Chrome reports a #hash change as "loading" with the new URL: still the same page', async () => {
        const ctx = await setup(twoRules());
        updated(ctx.mock, 7, { status: 'loading', url: 'https://site.test/app' });
        await hit(ctx, 7, 'a');
        updated(ctx.mock, 7, { status: 'loading', url: 'https://site.test/app#top' });
        updated(ctx.mock, 7, { status: 'complete' });
        expect(ctx.bg.tabHits[7]).toMatchObject({ url: 'https://site.test/app#top', requests: 1 });
        updated(ctx.mock, 7, { status: 'loading', url: 'https://site.test/other#top' });
        expect(ctx.bg.tabHits[7].requests).toBe(0);
    });

    test('a tab never seen loading takes its URL from the page that logged, so its #hash change is still recognised', async () => {
        const ctx = await setup(twoRules());
        const sender = { ...pageIn(7), tab: { id: 7, url: 'https://site.test/app?q=1' } };
        await ctx.send({ type: 'logInterception', entry: entry('a') }, sender);
        expect(ctx.bg.tabHits[7].url).toBe('https://site.test/app?q=1');
        updated(ctx.mock, 7, { status: 'loading', url: 'https://site.test/app?q=1#x' });
        expect(ctx.bg.tabHits[7].requests).toBe(1);
    });

    test('an entry stamped before the navigation belongs to the page that left, and is not counted', async () => {
        const ctx = await setup(twoRules());
        const before = Date.now() - 1000;
        updated(ctx.mock, 7, { status: 'loading', url: 'https://site.test/new' });
        await ctx.send({ type: 'logInterception', entry: entry('a', { ts: before }) }, pageIn(7));
        await ctx.bg._flushTabBadges();
        expect(ctx.bg.tabHits[7].requests).toBe(0);
        // It is still in the log, which is not per page.
        expect((await ctx.send({ type: 'getInterceptionLog', tabId: 7 })).entries).toHaveLength(1);
    });

    test('closing the tab drops its counts, in memory and in session storage', async () => {
        const ctx = await setup(twoRules());
        await hit(ctx, 7, 'a');
        await hit(ctx, 8, 'b');
        await ctx.bg._persistVolatile(true);
        expect(Object.keys(ctx.mock.rawSession.spliceTapTabHits).sort()).toEqual(['7', '8']);
        ctx.mock.events.onTabRemoved._emit(7);
        await new Promise((r) => setTimeout(r, 5));
        expect(Object.keys(ctx.bg.tabHits)).toEqual(['8']);
        expect(Object.keys(ctx.mock.rawSession.spliceTapTabHits)).toEqual(['8']);
    });

    test('Delete all data clears every count, and the tabs fall back to the global badge', async () => {
        const ctx = await setup(twoRules());
        await hit(ctx, 7, 'a');
        await ctx.send({ type: 'resetAll' });
        await ctx.bg._flushTabBadges();
        expect(ctx.mock.badge.tabs[7]).toMatchObject({ text: '', title: 'SpliceTap: 0 rules on' });
        expect((await ctx.send({ type: 'getTabHits', tabId: 7 })).rules).toEqual([]);
    });
});

describe('P6-4: counts survive a worker restart (session storage)', () => {
    test('a new worker reads them back, and the badge is redrawn from them', async () => {
        const first = await setup(twoRules());
        await hit(first, 7, 'a');
        await hit(first, 7, 'a');
        await first.bg._persistVolatile(true);
        const session = JSON.parse(JSON.stringify(first.mock.rawSession));
        clearTimeout(first.bg._trailingFlushTimer);
        restoreChrome();

        const second = await setup({ ...twoRules(), session });
        await second.bg._flushTabBadges();
        const hits = await second.send({ type: 'getTabHits', tabId: 7 });
        expect(hits).toMatchObject({ success: true, requests: 2, rules: [expect.objectContaining({ ruleId: 'a', hits: 2 })] });
        expect(second.mock.badge.tabs[7]).toMatchObject({ text: '1', color: TEAL });
    });

    test('malformed stored counts are dropped, not trusted', async () => {
        const ctx = await setup({
            ...twoRules(),
            session: { spliceTapTabHits: { 7: { rules: { a: { hits: 'x' }, b: { hits: 2, lastUrl: 5 } }, requests: -1 }, x: {}, 9: null } }
        });
        expect(ctx.bg.tabHits).toEqual({ 7: { url: null, since: null, requests: 0, rules: { b: { name: '', type: 'mock', hits: 2, lastUrl: '', lastTs: 0 } } } });
    });
});

describe('P6-4: getTabHits', () => {
    test('lists each rule once, with its hits, last URL and current name, most hits first', async () => {
        const ctx = await setup(twoRules());
        await hit(ctx, 7, 'a', { url: 'https://site.test/api/a?first' });
        await hit(ctx, 7, 'b', { url: 'https://site.test/api/b?only' });
        await hit(ctx, 7, 'b', { url: 'https://site.test/api/b?last' });
        await ctx.send({ type: 'saveRule', rule: rule('b', { name: 'Renamed b' }) });
        const res = await ctx.send({ type: 'getTabHits', tabId: 7 });
        expect(res).toMatchObject({ success: true, tabId: 7, requests: 3 });
        expect(res.rules.map((r) => [r.ruleId, r.name, r.hits, r.lastUrl])).toEqual([
            ['b', 'Renamed b', 2, 'https://site.test/api/b?last'],
            ['a', 'Rule a', 1, 'https://site.test/api/a?first']
        ]);
    });

    test('a tab with nothing counted answers an empty list; a bad tab id is refused', async () => {
        const { send } = await setup(twoRules());
        expect(await send({ type: 'getTabHits', tabId: 3 })).toEqual({ success: true, tabId: 3, since: null, requests: 0, rules: [] });
        expect((await send({ type: 'getTabHits', tabId: 'x' })).success).toBe(false);
        expect((await send({ type: 'getTabHits', tabId: -1 })).success).toBe(false);
    });

    test('is for extension pages only: a web page cannot read another tab\'s list', async () => {
        const ctx = await setup(twoRules());
        await hit(ctx, 7, 'a');
        const res = await ctx.send({ type: 'getTabHits', tabId: 7 }, pageIn(8));
        expect(res).toEqual({ success: false, error: 'This request is not available to web pages' });
    });
});

describe('P6-4: the popup\'s wording', () => {
    test('hitsLabel', () => {
        expect(H.hitsLabel(1)).toBe('1 hit');
        expect(H.hitsLabel(12)).toBe('12 hits');
        expect(H.hitsLabel(undefined)).toBe('0 hits');
    });

    test('tabFiredSummary', () => {
        expect(H.tabFiredSummary(null)).toBe('No rule has fired on this tab since it last loaded.');
        expect(H.tabFiredSummary({ rules: [], requests: 0 })).toBe('No rule has fired on this tab since it last loaded.');
        expect(H.tabFiredSummary({ rules: [{}], requests: 1 })).toBe('1 rule fired since this tab last loaded (1 request).');
        expect(H.tabFiredSummary({ rules: [{}, {}, {}], requests: 12 })).toBe('3 rules fired since this tab last loaded (12 requests).');
    });

    test('tabFiredAnnouncement names the first three rules', () => {
        const rules = [{ name: 'A', hits: 4 }, { name: 'B', hits: 1 }, { name: '', hits: 2 }, { name: 'D', hits: 1 }];
        expect(H.tabFiredAnnouncement({ rules, requests: 8 }))
            .toBe('4 rules fired since this tab last loaded (8 requests). A, 4 hits; B, 1 hit; (unnamed rule), 2 hits; and 1 more.');
        expect(H.tabFiredAnnouncement({ rules: [], requests: 0 })).toBe('No rule has fired on this tab since it last loaded.');
    });
});
