/**
 * P6-2: the background's addRules message, which the DevTools panel's
 * "Mock selected (N)" uses. It appends new rules, and optionally a new group
 * for them, in ONE storage mutation on the chain setRules uses, so it never
 * writes back a stored rule: a rule edited or switched elsewhere while the
 * panel was busy keeps that change. (The panel used to read the list and
 * write it all back with setRules, which undid any change made in between.)
 *
 * The panel side is covered by tests/e2e/px-devtools-requests.e2e.test.js.
 */

const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/devtools/panel.html' };
const WEB_PAGE = { id: 'test-extension-id', url: 'https://site.test/page', tab: { id: 7 }, frameId: 0 };
const quietConsole = Object.assign({}, console, { log() {}, error() {}, warn() {} });

let restoreChrome = null;
let activeBackground = null;

async function setup(initial = {}) {
    const mock = createChromeMock({ initial });
    restoreChrome = installChrome(mock.chrome);
    const bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quietConsole }).default;
    activeBackground = bg;
    await bg.ready;
    const send = (message, sender = EXTENSION_PAGE) => mock.dispatchMessage(message, sender);
    return { mock, bg, send };
}

afterEach(() => {
    if (activeBackground && activeBackground._trailingFlushTimer) {
        clearTimeout(activeBackground._trailingFlushTimer);
        activeBackground._trailingFlushTimer = null;
    }
    activeBackground = null;
    if (restoreChrome) restoreChrome();
    restoreChrome = null;
});

const stored = (mock) => mock.raw.spliceTapRules || [];
const storedGroups = (mock) => mock.raw.spliceTapGroups || [];

const mock = (url, extra = {}) => ({
    name: `Mock ${url}`, enabled: true, type: 'mock',
    match: { method: 'GET', url },
    response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { ok: true }, delay: 0, mode: 'static' },
    ...extra
});
const existing = (id, extra = {}) => ({ id, ...mock(`*/existing/${id}*`), name: `Existing ${id}`, ...extra });

describe('P6-2: addRules — append new rules (and a group) in one write', () => {
    test('appends after the stored rules, in order, with fresh ids, and creates the group for them in the same write', async () => {
        const { mock: m, send } = await setup({ spliceTapRules: [existing('a'), existing('b')] });
        const writes = [];
        const set = m.chrome.storage.local.set;
        m.chrome.storage.local.set = function (items) {
            writes.push(Object.keys(items).sort());
            return set.call(this, items);
        };
        const result = await send({
            type: 'addRules',
            rules: [mock('*/api/one*'), mock('*/api/two*')],
            group: { name: 'DevTools mocks 2026-12-08 09:00:00', enabled: false }
        });
        expect(result).toMatchObject({ success: true, added: 2, rejected: [] });
        expect(typeof result.groupId).toBe('string');

        const rules = stored(m);
        expect(rules.map((r) => r.name)).toEqual(['Existing a', 'Existing b', 'Mock */api/one*', 'Mock */api/two*']);
        const added = rules.slice(2);
        expect(added.every((r) => r.groupId === result.groupId && typeof r.id === 'string' && r.id)).toBe(true);
        expect(new Set(rules.map((r) => r.id)).size).toBe(4);
        expect(storedGroups(m)).toEqual([{ id: result.groupId, name: 'DevTools mocks 2026-12-08 09:00:00', enabled: false }]);
        expect(result.rules.map((r) => r.id)).toEqual(added.map((r) => r.id));
        expect(result.groups).toEqual(storedGroups(m));
        // The rules and the group landed in ONE storage write; nothing else
        // wrote either key (the other writes are stats and the like).
        const touching = writes.filter((keys) => keys.includes('spliceTapRules') || keys.includes('spliceTapGroups'));
        expect(touching).toHaveLength(1);
        expect(touching[0]).toEqual(expect.arrayContaining(['spliceTapGroups', 'spliceTapRules']));
    });

    test('never touches a stored rule: one written by an older build stays exactly as stored, with no history entry', async () => {
        // A 120-character name: the schema now refuses it, setRules keeps it as stored (PER-27).
        const legacy = existing('legacy', { name: 'L'.repeat(120), hitCount: 9 });
        const { mock: m, send, bg } = await setup({ spliceTapRules: [legacy, existing('b')] });
        // Every write stores the list as storage reads it (normalized: a
        // default statusText filled in), whichever rule it is for; that is
        // the stored form compared here.
        const before = JSON.parse(JSON.stringify(await bg.storage.readRules()));
        const result = await send({ type: 'addRules', rules: [mock('*/api/new*')] });
        expect(result).toMatchObject({ success: true, added: 1, groupId: null });
        expect(stored(m).slice(0, 2)).toEqual(before);
        expect(m.raw.spliceTapRuleHistory || {}).toEqual({});
    });

    test('a change made elsewhere after the caller read the rules survives (the old getRules then setRules path undid it)', async () => {
        const { mock: m, send } = await setup({ spliceTapRules: [existing('a'), existing('b')] });
        // The panel's view of the rules, taken before the edit...
        const snapshot = (await send({ type: 'getRules' })).rules;
        // ...then the user switches "a" off and renames "b" in the popup...
        await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
        await send({ type: 'saveRule', rule: { ...existing('b'), name: 'Renamed b' } });
        // ...then the bulk mock lands.
        const result = await send({ type: 'addRules', rules: [mock('*/api/x*')], group: { name: 'Bulk', enabled: false } });
        expect(result.success).toBe(true);
        const rules = stored(m);
        expect(rules.find((r) => r.id === 'a').enabled).toBe(false);
        expect(rules.find((r) => r.id === 'b').name).toBe('Renamed b');
        expect(rules).toHaveLength(3);
        // The snapshot the panel held still says otherwise: writing it back
        // is what used to undo the change.
        expect(snapshot.find((r) => r.id === 'a').enabled).toBe(true);
    });

    test('a change racing the append (both in flight at once) survives too, and so does the append', async () => {
        const { mock: m, send } = await setup({ spliceTapRules: [existing('a')] });
        const [added, toggled, saved] = await Promise.all([
            send({ type: 'addRules', rules: [mock('*/api/one*'), mock('*/api/two*')], group: { name: 'Race', enabled: false } }),
            send({ type: 'toggleRule', ruleId: 'a', enabled: false }),
            send({ type: 'saveRule', rule: mock('*/api/elsewhere*') })
        ]);
        expect(added.success && toggled.success && saved.success).toBe(true);
        const rules = stored(m);
        expect(rules.find((r) => r.id === 'a').enabled).toBe(false);
        expect(rules.map((r) => r.match.url).sort()).toEqual(['*/api/elsewhere*', '*/api/one*', '*/api/two*', '*/existing/a*']);
        expect(storedGroups(m).map((g) => g.name)).toEqual(['Race']);
    });

    test('an id a rule brings is replaced, so it can never overwrite a stored rule; repeats within the call get distinct ids', async () => {
        const { mock: m, send, bg } = await setup({ spliceTapRules: [existing('a')] });
        const storedA = bg.storage.normalizeRule(existing('a'));
        const result = await send({
            type: 'addRules',
            rules: [{ ...mock('*/api/one*'), id: 'a' }, { ...mock('*/api/two*'), id: 'same' }, { ...mock('*/api/three*'), id: 'same' }]
        });
        expect(result).toMatchObject({ success: true, added: 3 });
        const rules = stored(m);
        expect(rules[0]).toEqual(storedA);
        expect(rules).toHaveLength(4);
        const ids = rules.map((r) => r.id);
        expect(new Set(ids).size).toBe(4);
        expect(ids.slice(1)).not.toContain('a');
        expect(ids.slice(1)).not.toContain('same');
    });

    test('each rule is validated as setRules validates a new one: refused rules are reported, the rest added', async () => {
        const { mock: m, send } = await setup({ spliceTapRules: [existing('a')] });
        const result = await send({
            type: 'addRules',
            rules: [
                mock('*/api/good*'),
                { ...mock(''), name: 'No URL' },
                { ...mock('*/api/bad-status*'), name: 'Bad status', response: { ...mock('').response, statusCode: 99 } },
                null
            ],
            group: { name: 'Mixed', enabled: false }
        });
        expect(result.success).toBe(true);
        expect(result.added).toBe(1);
        expect(result.rejected).toHaveLength(3);
        expect(result.rejected.map((r) => r.name)).toEqual(['No URL', 'Bad status', null]);
        for (const entry of result.rejected) {
            expect(entry.errors.length).toBeGreaterThan(0);
            expect(entry).not.toHaveProperty('keptStored');
        }
        expect(stored(m).map((r) => r.name)).toEqual(['Existing a', 'Mock */api/good*']);
    });

    test('nothing valid: nothing is written, and no empty group is left behind', async () => {
        const { mock: m, send } = await setup({ spliceTapRules: [existing('a')] });
        const setsBefore = m.calls.set;
        const result = await send({ type: 'addRules', rules: [{ ...mock(''), name: 'No URL' }], group: { name: 'Empty', enabled: false } });
        expect(result).toMatchObject({ success: false, added: 0, groupId: null });
        expect(result.error).toMatch(/^No rule was added: /);
        expect(result.rejected).toHaveLength(1);
        expect(m.calls.set).toBe(setsBefore);
        expect(stored(m)).toEqual([existing('a')]);
        expect(storedGroups(m)).toEqual([]);
    });

    test('the group is validated and always created fresh: an id it brings is not used, so an existing group is never changed', async () => {
        const { mock: m, send } = await setup({
            spliceTapRules: [existing('a')],
            spliceTapGroups: [{ id: 'g1', name: 'Mine', enabled: true }]
        });
        const result = await send({ type: 'addRules', rules: [mock('*/api/x*')], group: { id: 'g1', name: 'Bulk', enabled: false } });
        expect(result.success).toBe(true);
        expect(result.groupId).not.toBe('g1');
        expect(storedGroups(m)).toEqual([
            { id: 'g1', name: 'Mine', enabled: true },
            { id: result.groupId, name: 'Bulk', enabled: false }
        ]);

        for (const group of [{ name: '' }, { name: 'x'.repeat(61) }, { name: 'Ok', enabled: 'no' }, 'Bulk', ['Bulk']]) {
            const refused = await send({ type: 'addRules', rules: [mock('*/api/y*')], group });
            expect(refused.success).toBe(false);
            expect(refused.error).toMatch(/Group/);
        }
        expect(stored(m)).toHaveLength(2);
        expect(storedGroups(m)).toHaveLength(2);
    });

    test('with a group, every rule goes in it; without one, a rule keeps the group it names', async () => {
        const { mock: m, send } = await setup({ spliceTapGroups: [{ id: 'g1', name: 'Mine', enabled: true }] });
        const into = await send({ type: 'addRules', rules: [mock('*/api/x*', { groupId: 'g1' })], group: { name: 'New', enabled: false } });
        expect(stored(m)[0].groupId).toBe(into.groupId);
        const kept = await send({ type: 'addRules', rules: [mock('*/api/y*', { groupId: 'g1' })] });
        expect(kept.groupId).toBeNull();
        expect(stored(m)[1].groupId).toBe('g1');
    });

    test('a network-layer rule gets its own network rule id, never one a stored rule holds, and the network rules are synced', async () => {
        const block = (id) => ({
            id, name: 'Block ' + id, enabled: true, type: 'block', appliesTo: 'all',
            match: { url: `*/${id}*`, method: '*', resourceTypes: ['script'] }
        });
        const { mock: m, send, bg } = await setup({ spliceTapRules: [{ ...block('old'), dnrRuleId: 1 }] });
        const result = await send({ type: 'addRules', rules: [{ ...block('new'), dnrRuleId: 1 }] });
        expect(result.success).toBe(true);
        const rules = stored(m);
        expect(rules[0].dnrRuleId).toBe(1);
        expect(typeof rules[1].dnrRuleId).toBe('number');
        expect(rules[1].dnrRuleId).not.toBe(1);
        expect(bg.rules.map((r) => r.name)).toEqual(['Block old', 'Block new']);
        const dynamic = m.getDynamicRules().map((r) => r.id).sort((x, y) => x - y);
        expect(dynamic).toEqual([1, rules[1].dnrRuleId].sort((x, y) => x - y));
    });

    test('bounded: an array of 1 to 500 rules', async () => {
        const { mock: m, send } = await setup();
        for (const rules of [undefined, null, 'rules', {}, []]) {
            const refused = await send({ type: 'addRules', rules });
            expect(refused).toEqual({ success: false, error: 'At least one rule is required' });
        }
        const tooMany = Array.from({ length: 501 }, (_, i) => mock(`*/api/n${i}*`));
        expect(await send({ type: 'addRules', rules: tooMany })).toEqual({ success: false, error: 'At most 500 rules can be added at once' });
        expect(stored(m)).toEqual([]);
        const result = await send({ type: 'addRules', rules: tooMany.slice(0, 500) });
        expect(result).toMatchObject({ success: true, added: 500 });
        expect(stored(m)).toHaveLength(500);
    });

    test('extension pages only: a web page\'s content script is refused, and nothing is written', async () => {
        const { mock: m, send } = await setup({ spliceTapRules: [existing('a')] });
        const setsBefore = m.calls.set;
        const refused = await send({ type: 'addRules', rules: [mock('*/api/x*')], group: { name: 'G', enabled: false } }, WEB_PAGE);
        expect(refused).toEqual({ success: false, error: 'This request is not available to web pages' });
        expect(m.calls.set).toBe(setsBefore);
        expect(stored(m)).toEqual([existing('a')]);
        expect(storedGroups(m)).toEqual([]);
    });
});
