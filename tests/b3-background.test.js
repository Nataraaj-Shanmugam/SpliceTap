/**
 * Batch 3, group G2 ("background"): service_worker/background.js,
 * service_worker/dnr.js and src/storage.js.
 *
 *   B3-GROUPS — rule groups: storage, messages, and "effective" (enabled AND
 *               group on) everywhere a rule is acted on;
 *   PER-65    — edit history (spliceTapRuleHistory, getRuleHistory,
 *               restoreRuleVersion).
 *
 * Same harness as tests/fix-background.test.js: the real onMessage listener
 * driven through tests/helpers/chrome-mock.js.
 */

const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');
const path = require('path');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');

const quietConsole = Object.assign({}, console, { log() {}, error() {}, warn() {} });

const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };
const contentScript = (frameId = 0, tabId = 7) => ({
    id: 'test-extension-id', url: 'https://site.test/app', origin: 'https://site.test', frameId, tab: { id: tabId }
});

let restoreChrome = null;
let activeBackground = null;

async function setup(options = {}) {
    const mock = createChromeMock(options);
    if (options.extend) options.extend(mock);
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

const mockRule = (id, overrides = {}) => ({
    id,
    name: `Rule ${id}`,
    type: 'mock',
    enabled: true,
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, statusText: 'OK', headers: {}, body: { from: id }, delay: 0, mode: 'static' },
    ...overrides
});

const headersRule = (id, overrides = {}) => ({
    id, name: `Header ${id}`, type: 'headers', enabled: true, dnrRuleId: overrides.dnrRuleId || 11,
    match: { url: '*/echo*', method: '*' },
    headersMod: { request: [{ op: 'set', name: 'X-B3', value: '1' }], response: [] },
    ...overrides
});

const group = (id, enabled = true, name = `Group ${id}`) => ({ id, name, enabled });

const tick = () => new Promise((r) => setTimeout(r, 0));
const lastSyncState = (mock) => {
    const sent = mock.sentTabMessages.filter((m) => m.message && m.message.type === 'syncState');
    return sent.length ? sent[sent.length - 1].message : null;
};
const interceptorIds = async (send) => (await send({ type: 'getRules', scope: 'interceptor' })).rules.map((r) => r.id);

// ---- B3-GROUPS: storage and messages ---------------------------------------------

describe('B3-GROUPS: getRules and storage', () => {
    test('getRules returns the stored groups, [] when there are none', async () => {
        const { send } = await setup();
        expect((await send({ type: 'getRules' })).groups).toEqual([]);

        const second = await setup({ initial: { spliceTapGroups: [group('g1', false)] } });
        expect((await second.send({ type: 'getRules' })).groups).toEqual([group('g1', false)]);
    });

    test('the interceptor scope and subframes are not sent groups', async () => {
        const { send } = await setup({ initial: { spliceTapGroups: [group('g1')] } });
        expect((await send({ type: 'getRules', scope: 'interceptor' })).groups).toBeUndefined();
        expect((await send({ type: 'getRules' }, contentScript(3))).groups).toBeUndefined();
        // The top frame hosts the in-page editor, which offers the groups.
        expect((await send({ type: 'getRules' }, contentScript(0))).groups).toEqual([group('g1')]);
    });

    test('malformed stored groups are dropped, repeated ids keep the first', async () => {
        const { send } = await setup({
            initial: { spliceTapGroups: [null, 'x', { name: 'no id' }, group('a'), group('a', false, 'dup')] }
        });
        expect((await send({ type: 'getRules' })).groups).toEqual([group('a')]);
    });
});

describe('B3-GROUPS: saveGroup', () => {
    test('mints an id when absent, starts enabled, and stores it', async () => {
        const { mock, send } = await setup();
        const res = await send({ type: 'saveGroup', group: { name: '  Checkout  ' } });

        expect(res.success).toBe(true);
        expect(res.group).toEqual({ id: expect.any(String), name: 'Checkout', enabled: true });
        expect(res.group.id.length).toBeLessThanOrEqual(64);
        expect(mock.raw.spliceTapGroups).toEqual([res.group]);
        expect((await send({ type: 'getRules' })).groups).toEqual([res.group]);
    });

    test('upserts by id; a save without `enabled` keeps the stored value', async () => {
        const { mock, send } = await setup({ initial: { spliceTapGroups: [group('g1', false), group('g2')] } });
        const res = await send({ type: 'saveGroup', group: { id: 'g1', name: 'Renamed' } });

        expect(res.group).toEqual({ id: 'g1', name: 'Renamed', enabled: false });
        expect(mock.raw.spliceTapGroups).toEqual([{ id: 'g1', name: 'Renamed', enabled: false }, group('g2')]);
    });

    test.each([
        [{ id: 'g', name: '' }, /^Group name/],
        [{ id: 'g', name: 'x'.repeat(61) }, /^Group name/],
        [{ id: 'x'.repeat(65), name: 'ok' }, /^Group id/],
        [{ id: 'g', name: 'ok', enabled: 'yes' }, /^Group/],
        [{ id: 7, name: 'ok' }, /^Group id/]
    ])('refuses %j with a message opening "Group"', async (bad, message) => {
        const { mock, send } = await setup();
        const res = await send({ type: 'saveGroup', group: bad });
        expect(res.success).toBe(false);
        expect(res.error).toMatch(message);
        expect(mock.raw.spliceTapGroups).toBeUndefined();
    });

    test('refuses a missing group', async () => {
        const { send } = await setup();
        expect(await send({ type: 'saveGroup' })).toMatchObject({ success: false, error: 'Group data is required' });
    });
});

describe('B3-GROUPS: toggleGroup, deleteGroup, setRuleGroup', () => {
    const initial = () => ({
        spliceTapGroups: [group('g1'), group('g2')],
        spliceTapRules: [mockRule('a', { groupId: 'g1' }), mockRule('b', { groupId: 'g1' }), mockRule('c')]
    });

    test('toggleGroup stores the switch; enabled must be a boolean; unknown group refused', async () => {
        const { mock, send } = await setup({ initial: initial() });
        expect((await send({ type: 'toggleGroup', groupId: 'g1', enabled: false })).success).toBe(true);
        expect(mock.raw.spliceTapGroups[0]).toEqual(group('g1', false));

        expect(await send({ type: 'toggleGroup', groupId: 'g1', enabled: 'false' }))
            .toMatchObject({ success: false, error: expect.stringMatching(/^Group/) });
        expect(await send({ type: 'toggleGroup', groupId: 'nope', enabled: true }))
            .toMatchObject({ success: false, error: 'Group not found' });
        // Rules are untouched: the group switch is separate from each rule's.
        expect(mock.raw.spliceTapRules.every((r) => r.enabled === true)).toBe(true);
    });

    test('deleteGroup ungroups its rules by default', async () => {
        const { mock, send } = await setup({ initial: initial() });
        const res = await send({ type: 'deleteGroup', groupId: 'g1' });

        expect(res.success).toBe(true);
        expect(res.deletedRuleIds).toEqual([]);
        expect(mock.raw.spliceTapGroups).toEqual([group('g2')]);
        expect(mock.raw.spliceTapRules.map((r) => [r.id, r.groupId])).toEqual([['a', undefined], ['b', undefined], ['c', undefined]]);
        expect((await send({ type: 'getRules' })).groups).toEqual([group('g2')]);
    });

    test('deleteGroup with deleteRules deletes its rules too', async () => {
        const { mock, send } = await setup({ initial: initial() });
        const res = await send({ type: 'deleteGroup', groupId: 'g1', deleteRules: true });

        expect(res.deletedRuleIds).toEqual(['a', 'b']);
        expect(mock.raw.spliceTapRules.map((r) => r.id)).toEqual(['c']);
        expect((await send({ type: 'getRules' })).rules.map((r) => r.id)).toEqual(['c']);
    });

    test('deleteGroup refuses an unknown group', async () => {
        const { send } = await setup({ initial: initial() });
        expect(await send({ type: 'deleteGroup', groupId: 'nope' })).toMatchObject({ success: false, error: 'Group not found' });
    });

    test('setRuleGroup moves a rule in, across and out', async () => {
        const { mock, send } = await setup({ initial: initial() });

        const moved = await send({ type: 'setRuleGroup', ruleId: 'c', groupId: 'g2' });
        expect(moved.success).toBe(true);
        expect(moved.rule).toMatchObject({ id: 'c', groupId: 'g2' });
        expect(mock.raw.spliceTapRules[2].groupId).toBe('g2');

        expect((await send({ type: 'setRuleGroup', ruleId: 'c', groupId: null })).success).toBe(true);
        expect('groupId' in mock.raw.spliceTapRules[2]).toBe(false);
        // Order never changes: groups do not reorder rules.
        expect(mock.raw.spliceTapRules.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    });

    test('setRuleGroup refuses an unknown group or rule', async () => {
        const { send } = await setup({ initial: initial() });
        expect(await send({ type: 'setRuleGroup', ruleId: 'c', groupId: 'nope' })).toMatchObject({ success: false, error: 'Group not found' });
        expect(await send({ type: 'setRuleGroup', ruleId: 'zz', groupId: 'g1' })).toMatchObject({ success: false, error: 'Rule not found' });
        expect((await send({ type: 'setRuleGroup', ruleId: 'c', groupId: 'x'.repeat(65) })).success).toBe(false);
    });
});

describe('B3-GROUPS: setRules with groups', () => {
    test('a groups array replaces the stored groups in the same write', async () => {
        const { mock, send } = await setup({ initial: { spliceTapGroups: [group('old')] } });
        const setsBefore = mock.calls.set;
        const res = await send({
            type: 'setRules',
            rules: [mockRule('a', { groupId: 'new' })],
            groups: [group('new', false)]
        });

        expect(res.success).toBe(true);
        expect(res.groups).toEqual([group('new', false)]);
        expect(mock.raw.spliceTapGroups).toEqual([group('new', false)]);
        // Rules and groups land in one storage write (plus the stats update).
        expect(mock.calls.set - setsBefore).toBe(2);
        expect(await interceptorIds(send)).toEqual([]);
    });

    test('without groups the stored groups are left alone', async () => {
        const { mock, send } = await setup({ initial: { spliceTapGroups: [group('keep')] } });
        await send({ type: 'setRules', rules: [mockRule('a')] });
        expect(mock.raw.spliceTapGroups).toEqual([group('keep')]);
    });

    test('invalid and repeated groups are left out and reported; the rest are stored', async () => {
        const { mock, send } = await setup();
        const res = await send({
            type: 'setRules',
            rules: [mockRule('a', { groupId: 'bad' })],
            groups: [group('ok'), { id: 'bad', name: '' }, group('ok', false, 'again'), { name: 'minted' }]
        });

        expect(res.success).toBe(true);
        expect(mock.raw.spliceTapGroups.map((g) => g.name)).toEqual(['Group ok', 'minted']);
        expect(res.rejectedGroups).toHaveLength(2);
        expect(res.rejectedGroups[0].errors[0]).toMatch(/^Group name/);
        expect(res.rejectedGroups[1].errors[0]).toMatch(/^Group id/);
        // A rule naming a group that is not stored counts as ungrouped.
        expect(await interceptorIds(send)).toEqual(['a']);
    });

    test('a groups value that is not an array is refused', async () => {
        const { send } = await setup();
        expect(await send({ type: 'setRules', rules: [], groups: {} }))
            .toMatchObject({ success: false, error: 'Groups must be an array' });
    });
});

// ---- B3-GROUPS: effectiveness everywhere ------------------------------------------

describe('B3-GROUPS: a rule in a group that is off is not in force', () => {
    const initial = (extra = {}) => ({
        spliceTapGroups: [group('g1', false), group('g2')],
        spliceTapRules: [
            mockRule('off-group', { groupId: 'g1' }),
            mockRule('on-group', { groupId: 'g2' }),
            mockRule('unknown-group', { groupId: 'ghost' }),
            mockRule('ungrouped'),
            mockRule('disabled', { enabled: false, groupId: 'g2' })
        ],
        ...extra
    });

    test('state for tabs: only effective rules', async () => {
        const { mock, send } = await setup({ initial: initial(), tabs: [{ id: 1, url: 'https://a.test/' }] });
        expect(await interceptorIds(send)).toEqual(['on-group', 'unknown-group', 'ungrouped']);

        await send({ type: 'toggleGroup', groupId: 'g1', enabled: true });
        await tick(); await tick();
        expect(await interceptorIds(send)).toEqual(['off-group', 'on-group', 'unknown-group', 'ungrouped']);
        expect(lastSyncState(mock).rules.map((r) => r.id)).toEqual(['off-group', 'on-group', 'unknown-group', 'ungrouped']);

        await send({ type: 'toggleGroup', groupId: 'g2', enabled: false });
        await tick(); await tick();
        expect(lastSyncState(mock).rules.map((r) => r.id)).toEqual(['off-group', 'unknown-group', 'ungrouped']);
    });

    test('the badge and getRuleStats count effective rules', async () => {
        const { mock, send } = await setup({ initial: initial() });
        await send({ type: 'toggleRule', ruleId: 'ungrouped', enabled: true });
        expect(mock.badge.text).toBe('3');
        expect((await send({ type: 'getRuleStats' })).activeRules).toBe(3);

        await send({ type: 'toggleGroup', groupId: 'g1', enabled: true });
        expect(mock.badge.text).toBe('4');
        expect((await send({ type: 'getRuleStats' })).activeRules).toBe(4);
    });

    test('DNR: a network rule in a group that is off is withdrawn, and restored when it is on', async () => {
        const { mock, send } = await setup({
            initial: { spliceTapGroups: [group('net')], spliceTapRules: [headersRule('h', { groupId: 'net', dnrRuleId: 21 })] }
        });
        await send({ type: 'toggleRule', ruleId: 'h', enabled: true });
        expect(mock.getDynamicRules().map((r) => r.id)).toEqual([21]);

        expect((await send({ type: 'toggleGroup', groupId: 'net', enabled: false })).success).toBe(true);
        expect(mock.getDynamicRules()).toEqual([]);

        await send({ type: 'toggleGroup', groupId: 'net', enabled: true });
        expect(mock.getDynamicRules().map((r) => r.id)).toEqual([21]);
    });

    test('DNR: priority still follows the full list order, groups or not', async () => {
        const { mock, send } = await setup({
            initial: {
                spliceTapGroups: [group('g', false)],
                spliceTapRules: [
                    headersRule('first', { groupId: 'g', dnrRuleId: 31 }),
                    { id: 'blk', name: 'Block', type: 'block', enabled: true, appliesTo: 'all', dnrRuleId: 32, match: { url: '*/px*', method: '*' } }
                ]
            }
        });
        await send({ type: 'toggleRule', ruleId: 'blk', enabled: true });
        const before = mock.getDynamicRules().find((r) => r.id === 32).priority;
        await send({ type: 'toggleGroup', groupId: 'g', enabled: true });
        expect(mock.getDynamicRules().find((r) => r.id === 32).priority).toBe(before);
    });

    test('a hit for a rule in a group that is off is logged but not counted', async () => {
        const { bg, send } = await setup({ initial: initial() });
        const entry = (ruleId) => ({ ts: Date.now(), url: 'https://a.test/api/x', method: 'GET', ruleId, status: 200 });

        await send({ type: 'logInterception', entry: entry('off-group') }, contentScript());
        await send({ type: 'logInterception', entry: entry('on-group') }, contentScript());

        expect(bg._ruleById('off-group').hitCount).toBeUndefined();
        expect(bg._ruleById('on-group').hitCount).toBe(1);
        expect((await send({ type: 'getInterceptionLog' })).entries.map((e) => e.ruleId)).toEqual(['off-group', 'on-group']);
    });

    test('explainMatch: a rule in a group that is off shadows nothing', async () => {
        const { send } = await setup({
            initial: {
                spliceTapGroups: [group('g', false)],
                spliceTapRules: [
                    mockRule('early', { groupId: 'g', match: { url: '*/api/x*', method: 'GET' } }),
                    mockRule('late', { match: { url: '*/api/x*', method: 'GET' } })
                ]
            }
        });
        const off = await send({ type: 'explainMatch', ruleId: 'late', url: 'https://a.test/api/x' });
        expect(off.result.matches).toBe(true);
        expect(off.shadowedBy).toEqual([]);

        await send({ type: 'toggleGroup', groupId: 'g', enabled: true });
        const on = await send({ type: 'explainMatch', ruleId: 'late', url: 'https://a.test/api/x' });
        expect(on.shadowedBy).toEqual([{ ruleId: 'early', ruleName: 'Rule early' }]);
    });

    test('explainMatch: says whether the target is in force, and names its group', async () => {
        const { send } = await setup({ initial: initial() });
        const target = await send({ type: 'explainMatch', ruleId: 'off-group', url: 'https://a.test/api/off-group' });
        expect(target.result.matches).toBe(true);
        expect(target.effective).toBe(false);
        expect(target.group).toEqual({ id: 'g1', name: 'Group g1', enabled: false });

        const plain = await send({ type: 'explainMatch', ruleId: 'ungrouped', url: 'https://a.test/api/ungrouped' });
        expect(plain.effective).toBe(true);
        expect(plain.group).toBeNull();

        const unknown = await send({ type: 'explainMatch', ruleId: 'unknown-group', url: 'https://a.test/api/unknown-group' });
        expect(unknown.effective).toBe(true);
        expect(unknown.group).toBeNull();
    });
});

describe('B3-GROUPS: the network observer honours groups', () => {
    function webRequestEvent() {
        const listeners = [];
        return {
            addListener(fn) { listeners.push(fn); },
            removeListener(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
            hasListener(fn) { return listeners.includes(fn); },
            _listeners: listeners
        };
    }
    const grant = (mock) => {
        mock.chrome.webRequest = {
            onBeforeRequest: webRequestEvent(), onSendHeaders: webRequestEvent(), onHeadersReceived: webRequestEvent()
        };
        mock.chrome.permissions = { onAdded: webRequestEvent(), onRemoved: webRequestEvent() };
    };

    test('a headers rule in a group that is off is no candidate; on again, it is', async () => {
        const { bg, send } = await setup({
            initial: {
                spliceTapGroups: [group('g', false)],
                spliceTapRules: [headersRule('h', { groupId: 'g' })],
                spliceTapSettings: { observeNetworkRules: true }
            },
            extend: grant
        });
        expect(bg._observerCandidates.sendHeaders).toHaveLength(0);
        expect(bg.storage && globalThis.chrome.webRequest.onSendHeaders._listeners).toHaveLength(0);

        await send({ type: 'toggleGroup', groupId: 'g', enabled: true });
        expect(bg._observerCandidates.sendHeaders.map((c) => c.rule.id)).toEqual(['h']);
        expect(globalThis.chrome.webRequest.onSendHeaders._listeners).toHaveLength(1);
    });
});

describe('B3-GROUPS: group changes share the rules\' serialized mutation chain (QA-2)', () => {
    test('a group switch and a rule save racing each other both land', async () => {
        const { mock, send } = await setup({ initial: { spliceTapGroups: [group('g')], spliceTapRules: [mockRule('a', { groupId: 'g' })] } });
        const results = await Promise.all([
            send({ type: 'saveRule', rule: mockRule('b') }),
            send({ type: 'toggleGroup', groupId: 'g', enabled: false }),
            send({ type: 'saveGroup', group: { id: 'h', name: 'H' } }),
            send({ type: 'setRuleGroup', ruleId: 'a', groupId: null }),
            send({ type: 'saveRule', rule: mockRule('c', { groupId: 'g' }) })
        ]);
        expect(results.every((r) => r.success)).toBe(true);
        expect(mock.raw.spliceTapRules.map((r) => [r.id, r.groupId])).toEqual([['a', undefined], ['b', undefined], ['c', 'g']]);
        expect(mock.raw.spliceTapGroups).toEqual([group('g', false), { id: 'h', name: 'H', enabled: true }]);
        expect(await interceptorIds(send)).toEqual(['a', 'b']);
    });

    test('two group saves at once both land', async () => {
        const { mock, send } = await setup();
        await Promise.all([
            send({ type: 'saveGroup', group: { id: 'x', name: 'X' } }),
            send({ type: 'saveGroup', group: { id: 'y', name: 'Y' } })
        ]);
        expect(mock.raw.spliceTapGroups.map((g) => g.id).sort()).toEqual(['x', 'y']);
    });

    test('a group change answers without waiting on a tab that never responds (PER-31)', async () => {
        const { mock, send } = await setup({ initial: { spliceTapGroups: [group('g')] }, tabs: [{ id: 1, url: 'https://a.test/' }] });
        mock.chrome.tabs.sendMessage = () => new Promise(() => {});
        const res = await send({ type: 'toggleGroup', groupId: 'g', enabled: false });
        expect(res.success).toBe(true);
    });
});

describe('B3-GROUPS: every group message is for extension pages only', () => {
    test.each([
        ['saveGroup', { group: { name: 'x' } }],
        ['deleteGroup', { groupId: 'g' }],
        ['toggleGroup', { groupId: 'g', enabled: false }],
        ['setRuleGroup', { ruleId: 'a', groupId: null }]
    ])('%s is refused from a content script', async (type, body) => {
        const { mock, send } = await setup({ initial: { spliceTapGroups: [group('g')], spliceTapRules: [mockRule('a', { groupId: 'g' })] } });
        const res = await send({ type, ...body }, contentScript(0));
        expect(res).toMatchObject({ success: false, error: 'This request is not available to web pages' });
        expect(mock.raw.spliceTapGroups).toEqual([group('g')]);
        expect(mock.raw.spliceTapRules[0].groupId).toBe('g');
    });

    test('setRules with groups is refused from a content script', async () => {
        const { mock, send } = await setup({ initial: { spliceTapGroups: [group('g')] } });
        const res = await send({ type: 'setRules', rules: [], groups: [] }, contentScript(0));
        expect(res.success).toBe(false);
        expect(mock.raw.spliceTapGroups).toEqual([group('g')]);
    });
});

describe('B3-GROUPS: resetAll and clearRules', () => {
    test('resetAll removes the groups', async () => {
        const { mock, send } = await setup({ initial: { spliceTapGroups: [group('g')] } });
        expect((await send({ type: 'resetAll' })).success).toBe(true);
        expect(mock.raw.spliceTapGroups).toBeUndefined();
        expect((await send({ type: 'getRules' })).groups).toEqual([]);
    });
});

describe('B3-GROUPS: dnr.isRuleEffective', () => {
    require('../src/common.js');
    const { isRuleEffective } = require('../service_worker/dnr.js');

    test.each([
        [{ enabled: true }, [], true],
        [{ enabled: 'true' }, [], false],
        [{ enabled: false, groupId: 'g' }, [group('g')], false],
        [{ enabled: true, groupId: 'g' }, [group('g', false)], false],
        [{ enabled: true, groupId: 'g' }, [group('g')], true],
        [{ enabled: true, groupId: 'ghost' }, [group('g', false)], true],
        [{ enabled: true, groupId: 'g' }, undefined, true]
    ])('%j in %j -> %s', (rule, groups, expected) => {
        expect(isRuleEffective(rule, groups)).toBe(expected);
    });
});
