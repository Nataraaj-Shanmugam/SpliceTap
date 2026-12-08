/**
 * P6-10: no storage ceiling.
 *
 *   - the manifest asks for `unlimitedStorage` (a required permission; it
 *     brings no install warning — checked in Chrome by
 *     tests/e2e/px-storage.e2e.test.js);
 *   - storage.js no longer warns at 80% of the 10 MB chrome.storage.local
 *     reports as QUOTA_BYTES: the only line left is a sanity check at
 *     LARGE_STORE_WARNING_BYTES (100 MB), and nothing is refused;
 *   - the usage meter: storage.getUsage() and the background's
 *     getStorageUsage (total, rules, rule history, other keys), and the
 *     helpers that word it ("Storage: 1.2 MB used").
 */

const fs = require('fs');
const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');
const H = require('../popup/popup-helpers');

const ROOT = path.resolve(__dirname, '..');
const STORAGE = path.join(ROOT, 'src', 'storage.js');
const BACKGROUND = path.join(ROOT, 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };
const CONTENT_SCRIPT = { id: 'test-extension-id', url: 'https://site.test/app', origin: 'https://site.test', frameId: 0, tab: { id: 7 } };
const MB = 1024 * 1024;

let restoreChrome = null;
let activeBackground = null;

afterEach(() => {
    if (activeBackground) {
        clearTimeout(activeBackground._trailingFlushTimer);
        activeBackground._trailingFlushTimer = null;
    }
    activeBackground = null;
    if (restoreChrome) restoreChrome();
    restoreChrome = null;
});

/**
 * getBytesInUse as Chrome counts it, near enough: each key's name plus its
 * JSON. The shared mock answers one number whatever the keys; the meter
 * asks per key.
 */
function measureByKey(mock) {
    mock.chrome.storage.local.getBytesInUse = async (keys) => {
        const data = mock.raw;
        const wanted = keys === null || keys === undefined ? Object.keys(data) : (Array.isArray(keys) ? keys : [keys]);
        return wanted.filter((k) => k in data).reduce((sum, k) => sum + k.length + JSON.stringify(data[k]).length, 0);
    };
}

function storageWith(options = {}) {
    const mock = createChromeMock(options);
    restoreChrome = installChrome(mock.chrome);
    const mod = loadEsmModule(STORAGE, { chrome: mock.chrome });
    return { mock, storage: new mod.SpliceTapStorage(), mod };
}

describe('the manifest', () => {
    test('asks for unlimitedStorage as a required permission', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
        expect(manifest.permissions).toContain('unlimitedStorage');
        expect(manifest.optional_permissions || []).not.toContain('unlimitedStorage');
    });
});

describe('storage.js: a sanity line at 100 MB, not a 10 MB quota', () => {
    test('LARGE_STORE_WARNING_BYTES is 100 MB, and the 10 MB quota fields are gone', () => {
        const { storage, mod } = storageWith();
        expect(mod.LARGE_STORE_WARNING_BYTES).toBe(100 * MB);
        expect(storage.LARGE_STORE_WARNING_BYTES).toBe(100 * MB);
        expect(storage).not.toHaveProperty('QUOTA_BYTES');
        expect(storage).not.toHaveProperty('QUOTA_WARNING_THRESHOLD');
    });

    test('a store past the old 80% of 10 MB, or past 10 MB, is not warned about', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { mock, storage } = storageWith();
            for (const bytes of [8.5 * MB, 12 * MB, 99 * MB]) {
                mock.setBytesInUse(bytes);
                const check = await storage.checkQuota();
                expect(check).toMatchObject({ bytesInUse: bytes, limit: 100 * MB, warning: false });
            }
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    test('past 100 MB it logs once per check, and still refuses nothing', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { mock, storage } = storageWith();
            mock.setBytesInUse(150 * MB);
            const check = await storage.checkQuota();
            expect(check).toMatchObject({ warning: true, limit: 100 * MB });
            expect(Math.round(check.percentUsed)).toBe(150);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0][0])).toMatch(/stores 150 MB, more than the 100 MB it expects/);
            expect((await storage.saveRules([{ id: 'a', name: 'A', enabled: true }])).success).toBe(true);
        } finally {
            warn.mockRestore();
        }
    });

    test('getUsage splits the store into rules, rule history and the rest', async () => {
        const { mock, storage } = storageWith({
            initial: {
                spliceTapRules: [{ id: 'a', body: 'x'.repeat(1000) }],
                spliceTapRuleHistory: { a: [{ savedAt: 'T', rule: { id: 'a' } }] },
                spliceTapRuleHistoryDeleted: { b: 1 },
                spliceTapSettings: { theme: 'auto' },
                spliceTapScenarios: []
            }
        });
        measureByKey(mock);
        const usage = await storage.getUsage();
        const size = (k) => k.length + JSON.stringify(mock.raw[k]).length;
        expect(usage.rules).toBe(size('spliceTapRules'));
        expect(usage.history).toBe(size('spliceTapRuleHistory') + size('spliceTapRuleHistoryDeleted'));
        expect(usage.other).toBe(size('spliceTapSettings') + size('spliceTapScenarios'));
        expect(usage.total).toBe(usage.rules + usage.history + usage.other);
    });
});

describe('the background: getStorageUsage', () => {
    async function setup(initial) {
        const mock = createChromeMock({ initial });
        measureByKey(mock);
        restoreChrome = installChrome(mock.chrome);
        const bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: Object.assign({}, console, { log() {}, error() {}, warn() {} }) }).default;
        activeBackground = bg;
        await bg.ready;
        return { mock, send: (m, sender = EXTENSION_PAGE) => mock.dispatchMessage(m, sender) };
    }

    test('answers the total and its parts for an extension page', async () => {
        const { send } = await setup({ spliceTapRules: [{ id: 'a', name: 'A', type: 'mock', enabled: true, match: { url: '*/a*', method: 'GET' }, response: { statusCode: 200, headers: {}, body: 'b', delay: 0, mode: 'static' } }] });
        const usage = await send({ type: 'getStorageUsage' });
        expect(usage).toMatchObject({ success: true, rules: expect.any(Number), history: 0, other: expect.any(Number) });
        expect(usage.rules).toBeGreaterThan(0);
        expect(usage.total).toBe(usage.rules + usage.history + usage.other);
    });

    test('a web page cannot ask', async () => {
        const { send } = await setup({});
        expect(await send({ type: 'getStorageUsage' }, CONTENT_SCRIPT)).toEqual({ success: false, error: 'This request is not available to web pages' });
    });
});

describe('the meter\'s wording', () => {
    test('formatSize', () => {
        expect(H.formatSize(0)).toBe('0 B');
        expect(H.formatSize(512)).toBe('512 B');
        expect(H.formatSize(1536)).toBe('1.5 KB');
        expect(H.formatSize(1.2 * MB)).toBe('1.2 MB');
        expect(H.formatSize(2.5 * 1024 * MB)).toBe('2.5 GB');
        expect(H.formatSize(undefined)).toBe('0 B');
    });

    test('usageText and usageParts', () => {
        const usage = { total: 1.2 * MB, rules: MB, history: 150 * 1024, other: 50 * 1024 };
        expect(H.usageText(usage)).toBe('Storage: 1.2 MB used');
        expect(H.usageParts(usage)).toEqual([
            ['Rules', '1.0 MB'],
            ['Rule history', '150.0 KB'],
            ['Other (settings, groups, scenarios, stats)', '50.0 KB']
        ]);
    });
});
