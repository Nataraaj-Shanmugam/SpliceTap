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
        // SWS-5: nor the top frame's; the in-page editor is an extension page.
        expect((await send({ type: 'getRules' }, contentScript(0))).groups).toBeUndefined();
        expect((await send({ type: 'getRules' })).groups).toEqual([group('g1')]);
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

    test('getRuleStats names the rules whose own switch is off, not the ones their group turns off', async () => {
        const { send } = await setup({ initial: initial() });
        const off = async () => (await send({ type: 'getRuleStats' })).disabledRuleIds;
        const before = (await send({ type: 'getRules' })).rules.filter((r) => r.enabled === false).map((r) => r.id);
        expect(await off()).toEqual(before);

        await send({ type: 'toggleRule', ruleId: 'on-group', enabled: false });
        await send({ type: 'toggleGroup', groupId: 'g1', enabled: false });
        expect((await off()).sort()).toEqual([...new Set([...before, 'on-group'])].sort());

        await send({ type: 'toggleRule', ruleId: 'on-group', enabled: true });
        expect(await off()).toEqual(before);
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

// ---- PER-65: edit history -------------------------------------------------------

const HISTORY = 'spliceTapRuleHistory';
const DELETED = 'spliceTapRuleHistoryDeleted';
const versionsOf = async (send, ruleId) => (await send({ type: 'getRuleHistory', ruleId })).versions;

describe('PER-65: what gets recorded', () => {
    test('saveRule that changes a rule pushes the previous stored copy, newest first', async () => {
        const { mock, send } = await setup({
            initial: { spliceTapRules: [mockRule('a', { lastModified: '2026-01-01T00:00:00.000Z', hitCount: 4 })] }
        });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Second' }) });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Third' }) });

        const versions = await versionsOf(send, 'a');
        expect(versions.map((v) => v.rule.name)).toEqual(['Second', 'Rule a']);
        expect(versions[1].savedAt).toBe('2026-01-01T00:00:00.000Z');
        expect(versions[0].savedAt).toBe(mock.raw[HISTORY].a[0].savedAt);
        expect(Date.parse(versions[0].savedAt)).toBeGreaterThan(Date.parse(versions[1].savedAt));
        // Runtime-only fields are not kept in a version.
        expect(versions[1].rule.hitCount).toBeUndefined();
        expect(mock.raw.spliceTapRules[0].name).toBe('Third');
    });

    test('a new rule has no history', async () => {
        const { mock, send } = await setup();
        await send({ type: 'saveRule', rule: mockRule('n') });
        expect(await versionsOf(send, 'n')).toEqual([]);
        expect(mock.raw[HISTORY]).toBeUndefined();
    });

    test('an enable/disable-only change is not recorded — by saveRule, toggleRule or setRules', async () => {
        const { mock, send } = await setup({ initial: { spliceTapRules: [mockRule('a'), mockRule('b')] } });
        await send({ type: 'saveRule', rule: mockRule('a', { enabled: false }) });
        await send({ type: 'toggleRule', ruleId: 'a', enabled: true });
        const { rules } = await send({ type: 'getRules' });
        await send({ type: 'setRules', rules: rules.map((r) => ({ ...r, enabled: false })) });

        expect(await versionsOf(send, 'a')).toEqual([]);
        expect(await versionsOf(send, 'b')).toEqual([]);
        expect(mock.raw[HISTORY]).toBeUndefined();
    });

    test('runtime-only fields and a reorder are not changes', async () => {
        const { mock, send } = await setup({ initial: { spliceTapRules: [mockRule('a'), mockRule('b')] } });
        const { rules } = await send({ type: 'getRules' });
        const touched = rules.map((r) => ({ ...r, hitCount: 9, testStatus: 'passed', lastModified: 'x', created: 'y' }));
        await send({ type: 'setRules', rules: touched.reverse() });
        await send({ type: 'saveRule', rule: { ...mockRule('a'), hitCount: 3, testStatus: 'failed' } });

        expect(mock.raw[HISTORY]).toBeUndefined();
    });

    test('a content change together with enabled is recorded', async () => {
        const { send } = await setup({ initial: { spliceTapRules: [mockRule('a')] } });
        await send({ type: 'saveRule', rule: mockRule('a', { enabled: false, match: { url: '*/api/z*', method: 'GET' } }) });
        expect((await versionsOf(send, 'a')).map((v) => v.rule.match.url)).toEqual(['*/api/a*']);
    });

    test('setRules records the rules it changes', async () => {
        const { send } = await setup({ initial: { spliceTapRules: [mockRule('a'), mockRule('b')] } });
        const { rules } = await send({ type: 'getRules' });
        await send({ type: 'setRules', rules: [rules[0], { ...rules[1], name: 'Imported b' }] });

        expect(await versionsOf(send, 'a')).toEqual([]);
        expect((await versionsOf(send, 'b')).map((v) => v.rule.name)).toEqual(['Rule b']);
    });

    test('moving a rule between groups, or deleting its group, is not an edit', async () => {
        const { mock, send } = await setup({
            initial: { spliceTapGroups: [group('g')], spliceTapRules: [mockRule('a', { groupId: 'g' })] }
        });
        await send({ type: 'setRuleGroup', ruleId: 'a', groupId: null });
        await send({ type: 'setRuleGroup', ruleId: 'a', groupId: 'g' });
        await send({ type: 'deleteGroup', groupId: 'g' });
        expect(mock.raw[HISTORY]).toBeUndefined();
    });

    test('concurrent saves are each recorded (one mutation chain)', async () => {
        const { send } = await setup({ initial: { spliceTapRules: [mockRule('a'), mockRule('b')] } });
        await Promise.all([
            send({ type: 'saveRule', rule: mockRule('a', { name: 'A2' }) }),
            send({ type: 'saveRule', rule: mockRule('b', { name: 'B2' }) }),
            send({ type: 'saveRule', rule: mockRule('a', { name: 'A3' }) })
        ]);
        expect((await versionsOf(send, 'a')).map((v) => v.rule.name)).toEqual(['A2', 'Rule a']);
        expect((await versionsOf(send, 'b')).map((v) => v.rule.name)).toEqual(['Rule b']);
    });
});

describe('PER-65: limits', () => {
    test('at most 5 versions per rule, oldest dropped', async () => {
        const { send } = await setup({ initial: { spliceTapRules: [mockRule('a', { name: 'v0' })] } });
        for (let i = 1; i <= 7; i++) await send({ type: 'saveRule', rule: mockRule('a', { name: `v${i}` }) });
        expect((await versionsOf(send, 'a')).map((v) => v.rule.name)).toEqual(['v6', 'v5', 'v4', 'v3', 'v2']);
    });

    test('about 500 KB in all: the oldest versions across rules go first', async () => {
        const big = (id, n) => mockRule(id, {
            name: `${id}${n}`,
            response: { statusCode: 200, statusText: 'OK', headers: {}, body: { blob: 'x'.repeat(150 * 1024) }, delay: 0, mode: 'static' }
        });
        const { mock, send } = await setup({
            initial: {
                spliceTapRules: [
                    { ...big('a', 0), lastModified: '2026-01-01T00:00:00.000Z' },
                    { ...big('b', 0), lastModified: '2026-01-02T00:00:00.000Z' },
                    { ...big('c', 0), lastModified: '2026-01-03T00:00:00.000Z' },
                    { ...big('d', 0), lastModified: '2026-01-04T00:00:00.000Z' }
                ]
            }
        });
        for (const id of ['a', 'b', 'c', 'd']) await send({ type: 'saveRule', rule: big(id, 1) });

        const size = Buffer.byteLength(JSON.stringify(mock.raw[HISTORY]));
        expect(size).toBeLessThanOrEqual(512000);
        expect(await versionsOf(send, 'a')).toEqual([]);
        for (const id of ['b', 'c', 'd']) expect((await versionsOf(send, id)).map((v) => v.rule.name)).toEqual([`${id}0`]);
    });
});

describe('PER-65: deleted rules, Undo and resetAll', () => {
    test('a deleted rule keeps its history; Undo (re-saving it) ends the grace', async () => {
        const { mock, send } = await setup({ initial: { spliceTapRules: [mockRule('a')] } });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited' }) });
        const stored = (await send({ type: 'getRules' })).rules[0];

        await send({ type: 'deleteRule', ruleId: 'a' });
        expect((await versionsOf(send, 'a')).map((v) => v.rule.name)).toEqual(['Rule a']);
        expect(mock.raw[DELETED].a).toEqual(expect.any(Number));

        await send({ type: 'saveRule', rule: stored });
        expect(mock.raw[DELETED].a).toBeUndefined();
        expect((await versionsOf(send, 'a')).map((v) => v.rule.name)).toEqual(['Rule a']);
    });

    test('24 hours after a delete the history is gone', async () => {
        const old = Date.now() - 24 * 60 * 60 * 1000 - 1000;
        const { mock, send } = await setup({
            initial: {
                spliceTapRules: [mockRule('live')],
                [HISTORY]: { gone: [{ savedAt: '2026-01-01T00:00:00.000Z', rule: mockRule('gone') }] },
                [DELETED]: { gone: old }
            }
        });
        expect(await versionsOf(send, 'gone')).toEqual([]);
        // The next write drops it from storage.
        await send({ type: 'saveRule', rule: mockRule('live', { name: 'Edited' }) });
        expect(mock.raw[HISTORY].gone).toBeUndefined();
        expect(mock.raw[DELETED].gone).toBeUndefined();
    });

    test('clearRules starts every rule\'s grace', async () => {
        const { mock, send } = await setup({ initial: { spliceTapRules: [mockRule('a')] } });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited' }) });
        await send({ type: 'clearRules' });
        expect(mock.raw[DELETED].a).toEqual(expect.any(Number));
        expect(await versionsOf(send, 'a')).toHaveLength(1);
    });

    test('resetAll clears it', async () => {
        const { mock, send } = await setup({ initial: { spliceTapRules: [mockRule('a')] } });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited' }) });
        await send({ type: 'deleteRule', ruleId: 'a' });
        await send({ type: 'resetAll' });
        expect(mock.raw[HISTORY]).toBeUndefined();
        expect(mock.raw[DELETED]).toBeUndefined();
        expect(await versionsOf(send, 'a')).toEqual([]);
    });
});

describe('BUG-11: a version\'s saved-at is when its content was saved', () => {
    test('an on/off switch or group move after the save does not become the version time', async () => {
        const { send } = await setup({
            initial: {
                spliceTapGroups: [group('g')],
                spliceTapRules: [mockRule('a', { lastModified: '2026-02-05T00:00:00.000Z', contentModified: '2026-01-15T00:00:00.000Z' })]
            }
        });
        await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
        await send({ type: 'setRuleGroup', ruleId: 'a', groupId: 'g' });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited', enabled: false, groupId: 'g' }) });
        expect((await versionsOf(send, 'a')).map((v) => v.savedAt)).toEqual(['2026-01-15T00:00:00.000Z']);
    });

    test('a rule stored before contentModified existed keeps its lastModified as the content time once switched', async () => {
        const { mock, send } = await setup({
            initial: { spliceTapRules: [mockRule('a', { lastModified: '2026-02-01T00:00:00.000Z' })] }
        });
        await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
        expect(mock.raw.spliceTapRules[0].contentModified).toBe('2026-02-01T00:00:00.000Z');
        expect(mock.raw.spliceTapRules[0].lastModified).not.toBe('2026-02-01T00:00:00.000Z');
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited', enabled: false }) });
        expect((await versionsOf(send, 'a')).map((v) => v.savedAt)).toEqual(['2026-02-01T00:00:00.000Z']);
    });

    test('a save that changes content stamps contentModified; one that does not keeps it', async () => {
        const { mock, send } = await setup({
            initial: { spliceTapRules: [mockRule('a', { lastModified: '2026-02-01T00:00:00.000Z', contentModified: '2026-01-15T00:00:00.000Z' })] }
        });
        await send({ type: 'saveRule', rule: mockRule('a') }); // same content
        expect(mock.raw.spliceTapRules[0].contentModified).toBe('2026-01-15T00:00:00.000Z');
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited' }) });
        expect(Date.parse(mock.raw.spliceTapRules[0].contentModified)).toBeGreaterThan(Date.parse('2026-02-01T00:00:00.000Z'));
    });

    test('a restored rule gets a fresh content time, not the version\'s', async () => {
        const { mock, send } = await setup({
            initial: { spliceTapRules: [mockRule('a', { lastModified: '2026-02-01T00:00:00.000Z' })] }
        });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited' }) });
        await send({ type: 'restoreRuleVersion', ruleId: 'a', savedAt: '2026-02-01T00:00:00.000Z' });
        expect(mock.raw.spliceTapRules[0].name).toBe('Rule a');
        expect(Date.parse(mock.raw.spliceTapRules[0].contentModified)).toBeGreaterThan(Date.parse('2026-02-01T00:00:00.000Z'));
    });
});

describe('PER-65: restoreRuleVersion', () => {
    test('saves the version as the current state and pushes the current one first', async () => {
        const { mock, send } = await setup({
            initial: { spliceTapGroups: [group('g')], spliceTapRules: [mockRule('a', { lastModified: '2026-02-01T00:00:00.000Z' })] }
        });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited', match: { url: '*/api/edited*', method: 'GET' } }) });
        await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
        await send({ type: 'setRuleGroup', ruleId: 'a', groupId: 'g' });

        const res = await send({ type: 'restoreRuleVersion', ruleId: 'a', savedAt: '2026-02-01T00:00:00.000Z' });
        expect(res.success).toBe(true);
        expect(res.rule).toMatchObject({ id: 'a', name: 'Rule a', match: { url: '*/api/a*' } });
        // On/off and the group are not versioned: they stay as they are now.
        expect(res.rule.enabled).toBe(false);
        expect(res.rule.groupId).toBe('g');
        expect(mock.raw.spliceTapRules[0]).toMatchObject({ name: 'Rule a', enabled: false, groupId: 'g' });

        const versions = await versionsOf(send, 'a');
        expect(versions.map((v) => v.rule.name)).toEqual(['Edited', 'Rule a']);
    });

    test('goes through the same validation as saveRule', async () => {
        const { mock, send } = await setup({
            initial: {
                spliceTapRules: [mockRule('a')],
                [HISTORY]: { a: [{ savedAt: '2026-01-01T00:00:00.000Z', rule: mockRule('a', { name: 'x'.repeat(120) }) }] }
            }
        });
        const res = await send({ type: 'restoreRuleVersion', ruleId: 'a', savedAt: '2026-01-01T00:00:00.000Z' });
        expect(res.success).toBe(false);
        expect(res.error).toMatch(/cannot be restored: .*100 characters/);
        expect(mock.raw.spliceTapRules[0].name).toBe('Rule a');
    });

    test('an unknown version or rule is refused', async () => {
        const { send } = await setup({ initial: { spliceTapRules: [mockRule('a')] } });
        expect(await send({ type: 'restoreRuleVersion', ruleId: 'a', savedAt: '2020-01-01T00:00:00.000Z' }))
            .toMatchObject({ success: false, error: 'That version is no longer kept' });
        expect((await send({ type: 'restoreRuleVersion', ruleId: 'a' })).success).toBe(false);
        expect((await send({ type: 'getRuleHistory' })).success).toBe(false);
    });

    test('re-creates a rule deleted within 24 hours', async () => {
        const { mock, send } = await setup({ initial: { spliceTapRules: [mockRule('a', { lastModified: '2026-03-01T00:00:00.000Z' })] } });
        await send({ type: 'saveRule', rule: mockRule('a', { name: 'Edited' }) });
        await send({ type: 'deleteRule', ruleId: 'a' });

        const res = await send({ type: 'restoreRuleVersion', ruleId: 'a', savedAt: '2026-03-01T00:00:00.000Z' });
        expect(res.success).toBe(true);
        expect(mock.raw.spliceTapRules.map((r) => r.name)).toEqual(['Rule a']);
        expect(mock.raw[DELETED].a).toBeUndefined();
        expect(await interceptorIds(send)).toEqual(['a']);
    });

    test('a restored network rule keeps its DNR id and is applied', async () => {
        const { mock, send } = await setup({
            initial: { spliceTapRules: [headersRule('h', { dnrRuleId: 41, lastModified: '2026-04-01T00:00:00.000Z' })] }
        });
        await send({ type: 'saveRule', rule: headersRule('h', { dnrRuleId: 41, match: { url: '*/other*', method: '*' } }) });
        await send({ type: 'restoreRuleVersion', ruleId: 'h', savedAt: '2026-04-01T00:00:00.000Z' });
        const dnr = mock.getDynamicRules();
        expect(dnr.map((r) => r.id)).toEqual([41]);
        expect(JSON.stringify(dnr[0].condition)).toMatch(/echo/);
    });
});

describe('PER-65: history messages are for extension pages only', () => {
    test.each([
        ['getRuleHistory', { ruleId: 'a' }],
        ['restoreRuleVersion', { ruleId: 'a', savedAt: '2026-01-01T00:00:00.000Z' }]
    ])('%s is refused from a content script', async (type, body) => {
        const { mock, send } = await setup({
            initial: {
                spliceTapRules: [mockRule('a', { name: 'Now' })],
                [HISTORY]: { a: [{ savedAt: '2026-01-01T00:00:00.000Z', rule: mockRule('a') }] }
            }
        });
        const res = await send({ type, ...body }, contentScript(0));
        expect(res).toMatchObject({ success: false, error: 'This request is not available to web pages' });
        expect(res.versions).toBeUndefined();
        expect(mock.raw.spliceTapRules[0].name).toBe('Now');
    });
});
