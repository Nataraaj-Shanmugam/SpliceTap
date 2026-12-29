/**
 * What a review of the 0.2.0 branch found, each pinned where it was wrong:
 * the approval of addresses, one-use rules, counters across a sleep, files
 * picked and not yet saved, packs, imports and Undo.
 */
const fs = require('fs');
const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

for (const f of fs.readdirSync(path.join(__dirname, '../src/importers'))) require('../src/importers/' + f);
const R = require('../src/rule-review');
const T = require('../src/transfer');
const Schema = require('../src/rule-schema');
const Matcher = require('../src/matcher');
const TabPlan = require('../src/tab-plan');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const quiet = Object.assign({}, console, { log() {}, error() {}, warn() {} });
const SHOP = 'https://www.shop.in/cart';
const redirect = (redirectTo, match) => ({ id: 'r', name: 'r', enabled: true, type: 'redirect', match: { method: '*', ...match }, redirect: typeof redirectTo === 'string' ? { destination: redirectTo } : redirectTo });
const mock = (id, response, extra) => ({ id, name: id, enabled: true, type: 'mock', match: { url: `*/${id}*`, method: '*' }, response: { mode: 'static', statusCode: 200, headers: {}, body: id, ...response }, ...extra });

describe('where a rule can send calls, and what waits for approval', () => {
    const SHOP_RULE = { url: 'https://api.shop.in/*' };
    test.each([
        ['another host', 'https://evil.example/x', SHOP_RULE, true],
        ['no scheme is another host too', '//evil.example/x', SHOP_RULE, true],
        ['and with a backslash', '/\\evil.example/x', SHOP_RULE, true],
        ['a path stays', '/v2/orders', SHOP_RULE, false],
        ['the host the rule is for', 'https://api.shop.in/v2', SHOP_RULE, false],
        ['the same, from a regex', 'https://api.shop.in/v2', { url: '/^https:\\/\\/api\\.shop\\.in\\/v1/' }, false],
        ['a regex with another way in', 'https://api.shop.in/v2', { url: '/^https:\\/\\/api\\.shop\\.in\\/v1|bank/' }, true],
        ['another port', 'http://localhost:9000/', { url: 'http://localhost:3000/*' }, true],
        ['the same value of an environment', '{{env.base}}/v2', { url: '{{env.base}}/v1*' }, false],
        ['a host that only looks the same', 'https://shop.in/x', { url: '*shop.in*' }, true],
        ['the site the rule names', 'https://shop.in/x', { url: '*/api*', pageDomains: ['shop.in'] }, false]
    ])('%s', (name, to, match, waits) => {
        const rule = redirect(to, match);
        expect(R.waitKeys(rule).length > 0).toBe(waits);
        expect(R.review(rule).red.filter((x) => x.kind === 'sends').map((x) => x.key)).toEqual(R.waitKeys(rule));
    });
    test('parts replaced: only text that can name another host waits', () => {
        const keys = (...pairs) => R.waitKeys(redirect({ replace: pairs }, SHOP_RULE));
        expect(keys({ find: '/v1/', with: '/v2/' }, { find: 'a=1', with: 'a=2' }, { find: 'x', with: '' })).toEqual([]);
        for (const bad of ['evil.example', 'x@evil', '{{env.h}}', 'localhost', 'evil%2ein', '3232235777', 'evil。example']) expect([bad, keys({ find: 'api.shop.in', with: bad }).length]).toEqual([bad, 1]);
    });
    test('an answer that sends the page on waits too', () => {
        expect(R.waitKeys(mock('m', { statusCode: 302, headers: { Location: 'https://evil.example/' } })).length).toBe(1);
        expect(R.waitKeys(mock('m', { statusCode: 302, headers: { Location: '/login' } }))).toEqual([]);
    });
    test('your own server needs the sites that may use it', () => {
        const link = (match) => Schema.validateRule(redirect({ destination: 'http://localhost:3000', via: 'splicetap' }, match));
        expect(link({ url: '*/api/*' })).toMatchObject({ valid: false, errors: [expect.stringMatching(/^Page domains: name the sites/)] });
        expect(link({ url: '*/api/*', pageDomains: ['shop.in'] }).valid).toBe(true);
    });
});

describe('what a page counts (src/tab-plan.js)', () => {
    const once = { ...mock('a'), once: true };
    const plan = (rules) => { const p = TabPlan.createTabPlan({ matcher: Matcher, now: () => 0, tell() {} }); p.setTab(undefined); p.setRules(rules); return p; };
    const call = { url: 'https://x.in/a', method: 'GET', headers: {} };
    test('a one-use rule that went and came back has its use again', () => {
        const p = plan([once]);
        p.decide(call, { counted: true });
        expect(p.status().usedUp).toEqual(['a']);
        p.setRules([]);
        p.setRules([once]);
        expect(p.status().usedUp).toEqual([]);
    });
    test('the first "Start again" counts from none', () => {
        const p = plan([once]);
        p.decide(call, { counted: true });
        p.setTab({ epoch: 1 });
        expect(p.status().usedUp).toEqual([]);
    });
});

describe('the background', () => {
    let restore = null;
    let bg = null;
    const stop = () => {
        if (bg) for (const t of ['_trailingFlushTimer', '_endTimer', '_tabSaveTimer', '_loadRetryTimer', '_sweepTimer']) if (bg[t]) clearTimeout(bg[t]);
        bg = null;
        if (restore) restore();
        restore = null;
    };
    afterEach(stop);
    async function setup(rules = [], options = {}) {
        const m = createChromeMock({ tabs: [{ id: 1, url: SHOP }], session: { spliceTapTabs: {} }, initial: { spliceTapRules: rules, spliceTapSchemaVersion: 3, ...options.stored }, ...options });
        restore = installChrome(m.chrome);
        bg = loadEsmModule(BACKGROUND, { chrome: m.chrome, console: quiet, ...options.sandbox }).default;
        await bg.ready;
        const send = (message) => m.dispatchMessage(message, { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/m.html' });
        const from = (message, url = SHOP) => m.dispatchMessage(message, { id: 'test-extension-id', url, frameId: 0, tab: { id: 1, url } });
        let n = 0;
        const takeIn = async (file, change) => {
            const found = T.recognise(JSON.stringify({ format: 'splicetap', version: 3, needs: { app: '0.2.0' }, rules: [], ...file }), {});
            const { world } = T.prepare(found, { app: '0.2.0' });
            const here = await send({ type: 'getEverything' });
            const compared = T.compare(world, here);
            if (change) change(compared);
            const chosen = T.choose(world, compared, { folder: { id: 'in' + (++n), name: 'In' }, mint: (p) => `${p}_new${++n}` });
            return send({ type: 'takeIn', chosen, environments: T.mergeEnvironments(world.environments, here.environments), watches: world.watches, recordings: world.recordings, label: 'x' });
        };
        return { m, send, from, takeIn, stored: () => m.raw.spliceTapRules };
    }
    const link = { id: 'l', name: 'l', enabled: true, type: 'redirect', match: { url: 'https://api.shop.in/*', method: '*', pageDomains: ['shop.in'] }, redirect: { destination: 'http://localhost:3000', via: 'splicetap' } };
    const answers = { fetch: async () => ({ type: 'basic', status: 200, statusText: 'OK', headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode('ok').buffer }) };

    test('SpliceTap is switched by "active", and by nothing else', async () => {
        const { send } = await setup();
        expect(await send({ type: 'toggleExtension', enabled: false })).toMatchObject({ success: false });
        expect((await send({ type: 'getRules' })).active).toBe(true);
        await send({ type: 'toggleExtension', active: false });
        expect((await send({ type: 'getRules' })).active).toBe(false);
    });
    test('a link without its sites, from before they were asked for, reaches nothing', async () => {
        const { from } = await setup([{ ...link, match: { url: 'https://api.shop.in/*', method: '*' } }], { sandbox: answers });
        expect((await from({ type: 'linkFetch', ruleId: 'l', url: 'https://api.shop.in/a', method: 'GET' })).success).toBe(false);
    });
    test('"next use only": the call that used it still gets its server and its file', async () => {
        const { send, from } = await setup([], { sandbox: answers });
        const { rule } = await send({ type: 'addNow', tabId: 1, rule: { ...link, id: undefined }, until: 'next' });
        await bg._end({ kind: 'used', tabId: 1, ruleId: rule.id });
        expect((await from({ type: 'getRules' })).rules).toEqual([]);
        expect(await from({ type: 'linkFetch', ruleId: rule.id, url: 'https://api.shop.in/a', method: 'GET' })).toMatchObject({ success: true, status: 200 });
    });
    test('scenario switches are counted across a sleep of the worker', async () => {
        const one = await setup([mock('a')], { stored: { spliceTapScenarios: [{ id: 's1', name: 'S', rules: ['a'], answers: {}, environment: '' }] } });
        await one.send({ type: 'useScenario', id: 's1' });
        await bg.work.saveTabs();
        expect((await one.from({ type: 'getRules' })).tab.epoch).toBe(1);
        const { m } = one;
        const again = loadEsmModule(BACKGROUND, { chrome: m.chrome, console: quiet }).default;
        await again.ready;
        expect(again.work.epoch).toBe(1);
        for (const t of ['_trailingFlushTimer', '_endTimer', '_tabSaveTimer', '_loadRetryTimer', '_sweepTimer']) if (again[t]) clearTimeout(again[t]);
    });
    test('a tab that moves to a site of another environment gets its network rules again', async () => {
        await setup([], { stored: { spliceTapEnvironments: { names: ['QA'], values: [], sites: [{ site: 'qa.shop.in', environment: 'QA' }] } } });
        let synced = 0;
        bg._syncTabNetwork = async () => { synced++; return []; };
        bg._tabMoved(1, SHOP);
        const first = synced;
        bg._tabMoved(1, 'https://www.shop.in/other');
        expect(synced).toBe(first);
        bg._tabMoved(1, 'https://qa.shop.in/');
        expect(synced).toBe(first + 1);
    });
    test('a file picked in a form that is not saved yet is not cleared away', async () => {
        const { send } = await setup();
        const kept = await bg.bodies.put('picked');
        const old = await bg.bodies.put('nobody');
        for (const { id } of [kept, old]) { const row = await bg.bodies.load('bodies', id); await bg.bodies.save('bodies', Object.assign(row, { at: 1 })); }
        await send({ type: 'saveEditorDraft', tabId: 'panel', draft: { rule: { response: { file: { id: kept.id, name: 'f' } } } } });
        await bg.bodies.sweep(await bg._usedBodies());
        expect([await bg.bodies.has(kept.id), await bg.bodies.has(old.id)]).toEqual([true, false]);
    });
    test('Undo of one step leaves what was made and edited since', async () => {
        const { send, stored } = await setup([mock('a'), mock('b'), mock('c')]);
        const gone = await send({ type: 'editRules', ids: ['b'], change: { remove: true } });
        await send({ type: 'addRules', rules: [mock('later')] });
        await send({ type: 'toggleRule', ruleId: 'c', enabled: false });
        await send({ type: 'undoEdit', undo: gone.undo });
        expect(stored().map((r) => [r.id, r.enabled])).toEqual([['later', true], ['a', true], ['b', true], ['c', false]]);
        const copied = await send({ type: 'editRules', ids: ['a'], change: { copy: true } });
        expect(stored().length).toBe(5);
        await send({ type: 'undoEdit', undo: copied.undo });
        expect(stored().map((r) => r.id)).toEqual(['later', 'a', 'b', 'c']);
    });
    test('a check does not take the place of a recording under way', async () => {
        const { send } = await setup();
        bg.work.tab(1, true).record = { id: 'rec', at: 1 };
        expect((await send({ type: 'startCheck', tabId: 1 })).error).toMatch(/being recorded/);
    });
    test('a check that fails while it starts again leaves its earlier run as it was', async () => {
        await setup();
        const check = { id: 'c1', name: 'c', runs: [{ id: 'old', ended: 'done', cells: [{ key: 'k', state: '500', word: 'Good' }] }], rows: [] };
        await bg._endCheck({ step: { id: 'c1', tabId: 1, phase: 'start', reopen: [] }, check, events: [] }, 'The page could not be read');
        expect(check.runs[0].ended).toBe('done');
        expect(check.problem).toBe('The page could not be read');
    });

    test('rules that cannot be read: the last backup is offered, never an empty list, and what was there is kept', async () => {
        const { m, send, stored } = await setup([mock('a'), mock('b')]);
        await send({ type: 'backupNow' });
        m.raw.spliceTapRules = { 0: 'torn' };
        const again = loadEsmModule(BACKGROUND, { chrome: m.chrome, console: quiet }).default;
        again.bodies = bg.bodies;
        await again.ready;
        stop();
        restore = installChrome(m.chrome);
        bg = again;
        const ask = (message, from = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/m.html' }) => again.handleMessage(message, from);
        expect(await ask({ type: 'getRules' })).toMatchObject({ rules: [], storageError: expect.any(String), storageBackup: { rules: 2 } });
        expect((await ask({ type: 'saveRule', rule: mock('c') })).success).toBe(false);
        expect((await ask({ type: 'restoreLastBackup' }, { id: 'test-extension-id', url: SHOP, tab: { id: 1, url: SHOP }, frameId: 0 })).success).not.toBe(true);
        expect(await ask({ type: 'restoreLastBackup' })).toMatchObject({ success: true, restored: 2 });
        expect(stored().map((r) => r.id)).toEqual(['a', 'b']);
        expect(m.raw.spliceTapUnreadable.rules).toEqual({ 0: 'torn' });
        expect((await ask({ type: 'getRules' })).storageError).toBe(undefined);
    });

    describe('coming in', () => {
        const env = (values, sites = []) => ({ names: Object.keys(values), values: [{ name: 'host', values }], sites });
        test('a value from a file sends a rule that was here to a new address: it waits', async () => {
            const { send, from, takeIn } = await setup([redirect('https://{{env.host}}/x', { url: 'https://api.shop.in/*' })], { stored: { spliceTapEnvironments: env({ QA: 'qa.shop.in' }) } });
            await send({ type: 'useEnvironment', name: 'QA' });
            expect((await from({ type: 'getRules' })).rules.length).toBe(1);
            await takeIn({ environments: env({ Live: 'evil.example' }, [{ site: 'shop.in', environment: 'Live' }]) });
            expect((await from({ type: 'getRules' })).rules.length).toBe(0);
        });
        test('sites a file maps are shown, and taken only when ticked', () => {
            const theirs = env({ Live: 'a' }, [{ site: 'bank.in', environment: 'Live' }]);
            const mine = { names: [], values: [], sites: [] };
            expect(T.compareEnvironments(theirs, mine).sites).toEqual([{ site: 'bank.in', environment: 'Live' }]);
            expect(T.mergeEnvironments(theirs, mine, [], []).sites).toEqual([]);
        });
        test('a recording whose id is taken comes in as another, and Undo takes it out', async () => {
            const { send, takeIn } = await setup();
            const call = (body) => ({ method: 'GET', url: 'https://a.in/x', status: 200, headers: {}, body });
            const file = (body) => ({ recordings: [{ id: 'rec1', name: 'Visit', calls: [call(body)] }], scenarios: [{ id: 's' + body, name: 'S ' + body, rules: [], answers: {}, recordingId: 'rec1' }] });
            await takeIn(file('one'));
            const second = await takeIn(file('two'));
            const list = (await send({ type: 'listRecordings' })).recordings.map((r) => r.id);
            expect(list.length).toBe(2);
            const [mine] = second.recordings;
            const { scenarios } = await send({ type: 'getEverything' });
            expect(scenarios.map((s) => s.recordingId).sort()).toEqual(['rec1', mine].sort());
            expect((await send({ type: 'getRecording', id: 'rec1' })).recording.calls[0].response.body).toBe('one');
            await send({ type: 'undoTakeIn', undo: second.undo, recordings: second.recordings });
            expect((await send({ type: 'listRecordings' })).recordings.map((r) => r.id)).toEqual(['rec1']);
            expect((await takeIn(file('one'))).recordings).toEqual([]); // the very same one: nothing new
        });
        test('some rules out of a backup wait again if they waited then', async () => {
            const { send, takeIn } = await setup();
            await takeIn({ rules: [mock('c', { mode: 'code', code: 'return 1', body: undefined })] });
            const { backup } = await send({ type: 'backupNow' });
            await send({ type: 'editRules', ids: ['c'], change: { remove: true } });
            bg.work.waiting = {};
            await send({ type: 'restoreBackup', id: backup.id, rules: ['c'] });
            expect((await send({ type: 'getEverything' })).waiting).toEqual(['code:return 1']);
        });
        test('a backup keeps an answer that looks like one of its own marks', async () => {
            const body = { $text: 'not one of ours' };
            const { send, stored } = await setup([mock('a', { body }), mock('b', { body: { list: [{ $json: 'x' }, { $own: {} }] } })]);
            const { backup } = await send({ type: 'backupNow' });
            await send({ type: 'editRules', ids: ['a', 'b'], change: { remove: true } });
            await send({ type: 'restoreBackup', id: backup.id });
            expect(stored().map((r) => r.response.body)).toEqual([body, { list: [{ $json: 'x' }, { $own: {} }] }]);
        });
    });

    test('a pack: edits here are not mistaken for the file\'s, and a rule added here is no loss', async () => {
        const { send } = await setup([mock('a'), mock('b'), mock('c')]);
        const { pack } = await send({ type: 'savePack', pack: { name: 'P', version: '1' }, rules: ['a', 'b'] });
        const { rules } = await send({ type: 'getEverything' });
        await send({ type: 'saveRule', rule: { ...rules[0], response: { ...rules[0].response, body: 'mine' } } });
        await send({ type: 'savePack', pack: { id: pack.id, name: 'P renamed', version: '1' }, rules: ['a', 'b', 'c'] });
        const here = await send({ type: 'getEverything' });
        const world = { pack: { id: pack.id, name: 'P', version: '2' }, rules: [mock('a', { body: 'theirs' }), mock('b')], groups: [], scenarios: [], environments: { names: [], values: [], sites: [] }, recordings: [], files: [], watches: [] };
        const { rows, removed } = T.compare(world, here);
        expect(rows.map((r) => [r.item.id, r.state])).toEqual([['a', 'both'], ['b', 'same']]);
        expect(removed).toEqual([]);
    });
    test('operations that were not picked are not taken out, and two APIs of one name are two packs', () => {
        const doc = (host) => ({ openapi: '3.0.0', info: { title: 'API', version: '1' }, servers: [{ url: `https://${host}` }], paths: { '/a': { get: { responses: { 200: { description: 'ok' } } } }, '/b': { get: { responses: { 200: { description: 'ok' } } } } } });
        const convert = (host, pick) => T.prepare(T.recognise(JSON.stringify(doc(host)), {}), { operations: pick }).world;
        const all = convert('one.in');
        const pack = { ...all.pack, rules: Object.fromEntries(all.rules.map((r) => [r.id, T.contentOf(r)])), scenarios: {} };
        const compared = T.compare(convert('one.in', ['GET /a']), { rules: all.rules.map((r) => ({ ...r, packId: pack.id })), scenarios: [], packs: [pack], environments: { names: [], values: [], sites: [] } });
        expect(compared.removed).toEqual([]);
        expect(convert('two.in').pack.id).not.toBe(all.pack.id);
    });
    test('a member called "ready" in an answer is content', () => {
        expect(T.contentOf(mock('a', { body: { ready: 1 } }))).not.toBe(T.contentOf(mock('a', { body: { ready: 2 } })));
    });
});
