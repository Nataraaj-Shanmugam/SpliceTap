/**
 * REL-6, REL-9, REL-14 (fifth pass): stored state is never overwritten from a
 * read that failed, carries a schema version, and a quota error is recognised
 * in either of the wordings Chrome has used.
 */
const path = require('path');
const { loadEsm, loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const quietConsole = Object.assign({}, console, { log() {}, error() {}, warn() {} });
const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };

function storageSetup(options) {
    const mock = createChromeMock(options);
    const SpliceTapStorage = loadEsm('src/storage.js', 'SpliceTapStorage', { chrome: mock.chrome, console: quietConsole });
    const SCHEMA_VERSION = loadEsm('src/storage.js', 'SCHEMA_VERSION', { chrome: mock.chrome, console: quietConsole });
    return { mock, storage: new SpliceTapStorage(), SCHEMA_VERSION };
}

const rule = (id, extra = {}) => ({
    id, name: `Rule ${id}`, type: 'mock', enabled: true,
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, statusText: 'OK', headers: {}, body: { id }, delay: 0, mode: 'static' },
    ...extra
});

describe('REL-6: a failed read fails the change', () => {
    const stored = () => ({
        spliceTapRules: [rule('a'), rule('b', { groupId: 'g' })],
        spliceTapGroups: [{ id: 'g', name: 'G', enabled: true }]
    });

    const mutations = [
        ['saveRule', (s) => s.saveRule(rule('c'))],
        ['deleteRule', (s) => s.deleteRule('a')],
        ['toggleRule', (s) => s.toggleRule('a', false)],
        ['replaceRules', (s) => s.replaceRules((current) => current.concat([rule('c')]))],
        ['mergeHitCounts', (s) => s.mergeHitCounts({ a: 5 })],
        ['saveGroup', (s) => s.saveGroup({ id: 'h', name: 'H' })],
        ['toggleGroup', (s) => s.toggleGroup('g', false)],
        ['deleteGroup', (s) => s.deleteGroup('g', false)],
        ['setRuleGroup', (s) => s.setRuleGroup('a', null)]
    ];

    test.each(mutations)('%s: reports failure and writes nothing', async (name, run) => {
        const { mock, storage } = storageSetup({ initial: stored() });
        const before = JSON.stringify(mock.raw);
        const setsBefore = mock.calls.set;
        mock.fail.get = 'IO error: the profile is damaged';
        const result = await run(storage);
        expect(result).toMatchObject({ success: false, error: 'IO error: the profile is damaged' });
        expect(mock.calls.set).toBe(setsBefore);
        expect(JSON.stringify(mock.raw)).toBe(before);
    });

    test('the finding\'s case: stored [a, b] is not replaced by [c]', async () => {
        const { mock, storage } = storageSetup({ initial: stored() });
        mock.fail.get = 'unavailable';
        expect((await storage.saveRule(rule('c'))).success).toBe(false);
        mock.fail.get = null;
        expect((await storage.getRules()).map((r) => r.id)).toEqual(['a', 'b']);
        // And once reads work again, the same save lands on top of what is there.
        expect((await storage.saveRule(rule('c'))).success).toBe(true);
        expect(mock.raw.spliceTapRules.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    });

    test('reading for display still degrades to [] (getRules, getGroups)', async () => {
        const { mock, storage } = storageSetup({ initial: stored() });
        mock.fail.get = 'unavailable';
        expect(await storage.getRules()).toEqual([]);
        expect(await storage.getGroups()).toEqual([]);
        await expect(storage.readRules()).rejects.toThrow('unavailable');
        await expect(storage.readGroups()).rejects.toThrow('unavailable');
    });

    test('loadAll throws instead of booting from defaults', async () => {
        const { mock, storage } = storageSetup({ initial: stored() });
        mock.fail.get = 'unavailable';
        await expect(storage.loadAll()).rejects.toThrow('unavailable');
    });
});

describe('REL-6: the background keeps what is applied when it cannot read', () => {
    let restore = null;
    let bg = null;
    afterEach(() => {
        if (bg && bg._loadRetryTimer) clearTimeout(bg._loadRetryTimer);
        if (bg && bg._trailingFlushTimer) clearTimeout(bg._trailingFlushTimer);
        if (restore) restore();
        restore = null;
        bg = null;
    });

    async function boot(options, failGet) {
        const mock = createChromeMock(options);
        if (failGet) mock.fail.get = failGet;
        restore = installChrome(mock.chrome);
        bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quietConsole }).default;
        await bg.ready;
        const send = (message, sender = EXTENSION_PAGE) => mock.dispatchMessage(message, sender);
        return { mock, send };
    }

    test('no network-rule sync, no tab broadcast, changes refused, reads explain', async () => {
        const { mock, send } = await boot({ initial: { spliceTapRules: [rule('a')] } }, 'IO error');
        expect(mock.calls.updateDynamicRules).toBe(0);
        expect(mock.calls.tabsSendMessage).toBe(0);
        const listed = await send({ type: 'getRules' });
        expect(listed).toMatchObject({ success: true, rules: [], storageError: 'IO error' });
        const saved = await send({ type: 'saveRule', rule: rule('c') });
        expect(saved).toMatchObject({ success: false, error: 'IO error' });
        expect(mock.raw.spliceTapRules.map((r) => r.id)).toEqual(['a']);
        expect(mock.calls.updateDynamicRules).toBe(0);
    });

    test('once storage reads again, the next message loads it and carries on', async () => {
        const { mock, send } = await boot({ initial: { spliceTapRules: [rule('a')] } }, 'IO error');
        mock.fail.get = null;
        const listed = await send({ type: 'getRules' });
        expect(listed.storageError).toBeUndefined();
        expect(listed.rules.map((r) => r.id)).toEqual(['a']);
        expect((await send({ type: 'saveRule', rule: rule('c') })).success).toBe(true);
        expect(mock.raw.spliceTapRules.map((r) => r.id)).toEqual(['a', 'c']);
    });
});

describe('REL-9: a schema version, and a migration hook', () => {
    test('unstamped data is stamped; current data is left alone', async () => {
        const { mock, storage, SCHEMA_VERSION } = storageSetup({ initial: { spliceTapRules: [rule('a')] } });
        expect(SCHEMA_VERSION).toBe(3);
        expect((await storage.loadAll()).schemaVersion).toBeUndefined();
        expect(await storage.migrate(undefined)).toEqual({ from: null, to: 3, newer: false });
        expect(mock.raw.spliceTapSchemaVersion).toBe(3);
        expect((await storage.loadAll()).schemaVersion).toBe(3);
        const sets = mock.calls.set;
        expect(await storage.migrate(3)).toEqual({ from: 3, to: 3, newer: false });
        expect(mock.calls.set).toBe(sets);
    });

    test('data from a newer SpliceTap is reported, not rewritten', async () => {
        const { mock, storage } = storageSetup({ initial: { spliceTapSchemaVersion: 7 } });
        expect(await storage.migrate(7)).toEqual({ from: 7, to: 7, newer: true });
        expect(mock.raw.spliceTapSchemaVersion).toBe(7);
    });

    test('the background stamps on load, and refuses to apply or change newer data', async () => {
        let mock = createChromeMock({ initial: { spliceTapRules: [rule('a')] } });
        let restore = installChrome(mock.chrome);
        let bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quietConsole }).default;
        await bg.ready;
        expect(mock.raw.spliceTapSchemaVersion).toBe(3);
        restore();

        mock = createChromeMock({ initial: { spliceTapRules: [rule('a')], spliceTapSchemaVersion: 4 } });
        restore = installChrome(mock.chrome);
        bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quietConsole }).default;
        await bg.ready;
        try {
            const send = (message) => mock.dispatchMessage(message, EXTENSION_PAGE);
            expect(mock.calls.updateDynamicRules).toBe(0);
            const listed = await send({ type: 'getRules' });
            expect(listed.storageError).toMatch(/newer version of SpliceTap/);
            expect(await send({ type: 'toggleExtension', active: false })).toMatchObject({ success: false });
            expect(bg._loadRetryTimer).toBeFalsy(); // retrying cannot help
            expect(mock.raw.spliceTapSchemaVersion).toBe(4);
        } finally {
            if (bg._trailingFlushTimer) clearTimeout(bg._trailingFlushTimer);
            restore();
        }
    });
});

describe('REL-14: the quota message in either wording', () => {
    test.each([
        'QUOTA_BYTES quota exceeded',
        'Resource::kQuotaBytes quota exceeded'
    ])('%s', async (message) => {
        const { mock, storage } = storageSetup();
        mock.fail.set = message;
        const result = await storage.saveRules([rule('a')]);
        expect(result).toEqual({ success: false, error: 'Storage quota exceeded. Please delete some rules or clear old data.' });
    });

    test('other errors keep their message', async () => {
        const { mock, storage } = storageSetup();
        mock.fail.set = 'IO error';
        expect(await storage.saveRules([rule('a')])).toEqual({ success: false, error: 'IO error' });
    });
});
