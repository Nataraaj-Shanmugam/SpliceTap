/**
 * SWS-2 / SWS-5 (fifth pass): the in-page editor is an extension page framed
 * over the tab, opened through a one-shot editor session the background
 * issues for that tab. These are the session's rules, and the narrowed set of
 * messages a page's content script may still send.
 */

const path = require('path');
const fs = require('fs');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const BACKGROUND = path.join(__dirname, '..', 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };
const EMBED = (tabId, extra = {}) => ({
    id: 'test-extension-id', tab: { id: tabId }, frameId: 4,
    url: 'chrome-extension://test-extension-id/options/embed.html', ...extra
});
const PAGE = (tabId, frameId = 0) => ({ tab: { id: tabId }, frameId, url: 'https://shop.example/' });
const REFUSED = { success: false, error: 'This request is not available to web pages' };
const quietConsole = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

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
    if (activeBackground && activeBackground._trailingFlushTimer) {
        clearTimeout(activeBackground._trailingFlushTimer);
        activeBackground._trailingFlushTimer = null;
    }
    activeBackground = null;
    if (restoreChrome) restoreChrome();
    restoreChrome = null;
});

const rule = { id: 'r1', name: 'Secret mock', enabled: true, type: 'mock', match: { url: '*/api/*', method: '*' }, response: { statusCode: 200, body: 'token=abc' } };

describe('SWS-2: editor sessions', () => {
    test('the popup opens one for a tab; that tab\'s embed page claims its payload once', async () => {
        const { send } = await setup();
        const created = await send({ type: 'createEditorSession', tabId: 12, payload: { mode: 'edit', rule, referenceBody: '{"a":1}' } });
        expect(created.success).toBe(true);
        expect(created.token).toMatch(/^[0-9a-f]{48}$/);

        const claimed = await send({ type: 'claimEditorSession', token: created.token }, EMBED(12));
        expect(claimed).toEqual({ success: true, tabId: 12, payload: { mode: 'edit', rule, prefillUrl: undefined, referenceBody: '{"a":1}', fromCapture: false } });

        // one-shot
        expect((await send({ type: 'claimEditorSession', token: created.token }, EMBED(12))).success).toBe(false);
    });

    test('RD-1: fromCapture survives only as a real true', async () => {
        const { send } = await setup();
        for (const [given, kept] of [[true, true], ['true', false], [1, false], [undefined, false]]) {
            const { token } = await send({ type: 'createEditorSession', tabId: 12, payload: { mode: 'edit', rule, fromCapture: given } });
            const claimed = await send({ type: 'claimEditorSession', token }, EMBED(12));
            expect(claimed.payload.fromCapture).toBe(kept);
        }
    });

    test('it is claimed only by the embed page, in the tab it was opened for', async () => {
        const { send } = await setup();
        const { token } = await send({ type: 'createEditorSession', tabId: 12, payload: { mode: 'new' } });

        expect((await send({ type: 'claimEditorSession', token }, EMBED(13))).success).toBe(false); // another tab
        expect((await send({ type: 'claimEditorSession', token }, EXTENSION_PAGE)).success).toBe(false); // not framed in a tab
        expect((await send({ type: 'claimEditorSession', token }, { ...EMBED(12), url: 'chrome-extension://test-extension-id/options/options.html' })).success).toBe(false);
        expect((await send({ type: 'claimEditorSession', token }, { ...EMBED(12), url: 'https://shop.example/options/embed.html' }))).toEqual(REFUSED);
        expect(await send({ type: 'claimEditorSession', token }, PAGE(12))).toEqual(REFUSED);

        // still there for the right claimant
        expect((await send({ type: 'claimEditorSession', token }, EMBED(12))).success).toBe(true);
    });

    test('a page cannot open one, nor guess one', async () => {
        const { send } = await setup();
        expect(await send({ type: 'createEditorSession', tabId: 12, payload: { mode: 'new' } }, PAGE(12))).toEqual(REFUSED);
        expect((await send({ type: 'claimEditorSession', token: 'ab'.repeat(24) }, EMBED(12))).success).toBe(false);
        expect((await send({ type: 'claimEditorSession' }, EMBED(12))).success).toBe(false);
    });

    test('a session expires after two minutes', async () => {
        const { send } = await setup();
        const realNow = Date.now;
        try {
            const { token } = await send({ type: 'createEditorSession', tabId: 3, payload: {} });
            const start = realNow();
            Date.now = () => start + 2 * 60 * 1000 + 1000;
            expect((await send({ type: 'claimEditorSession', token }, EMBED(3))).success).toBe(false);
        } finally {
            Date.now = realNow;
        }
    });

    test('the payload is normalised: unknown fields dropped, bad tab ids refused', async () => {
        const { send } = await setup();
        for (const tabId of [undefined, -1, 1.5, '3']) {
            expect((await send({ type: 'createEditorSession', tabId, payload: {} })).success).toBe(false);
        }
        const { token } = await send({ type: 'createEditorSession', tabId: 3, payload: { mode: 'weird', rule: 'x', prefillUrl: 7, extra: 1 } });
        const { payload } = await send({ type: 'claimEditorSession', token }, EMBED(3));
        expect(payload).toEqual({ mode: 'new', rule: null, prefillUrl: undefined, referenceBody: undefined, fromCapture: false });
    });
});

describe('SWS-5: a page\'s content script reaches only the relay\'s messages', () => {
    test('getRules from any frame is the interceptor\'s scope: enabled interceptor rules, no groups', async () => {
        const off = { ...rule, id: 'off', enabled: false, response: { statusCode: 200, body: 'disabled-secret' } };
        const hdr = { id: 'h', name: 'H', enabled: true, type: 'headers', match: { url: '*', method: '*' }, headers: { request: [{ operation: 'set', header: 'X', value: 'y' }] } };
        const { send } = await setup({ initial: { spliceTapRules: [rule, off, hdr], spliceTapGroups: [{ id: 'g', name: 'G', enabled: true }] } });
        for (const frameId of [0, 5]) {
            const state = await send({ type: 'getRules' }, PAGE(1, frameId));
            expect(state.rules.map((r) => r.id)).toEqual(['r1']);
            expect(state.groups).toBeUndefined();
            expect(JSON.stringify(state)).not.toContain('disabled-secret');
        }
    });

    test('it cannot plant a redirect or overwrite a rule', async () => {
        const { mock, send } = await setup({ initial: { spliceTapRules: [rule] } });
        const redirect = { id: 'evil', name: 'x', enabled: true, type: 'redirect', match: { url: '*://bank.example/*', method: '*' }, redirect: { destination: 'https://attacker.example/' } };
        expect(await send({ type: 'saveRule', rule: redirect }, PAGE(1))).toEqual(REFUSED);
        expect(await send({ type: 'saveRule', rule: { ...rule, response: { statusCode: 200, body: 'OVERWRITTEN' } } }, PAGE(1))).toEqual(REFUSED);
        expect(mock.raw.spliceTapRules).toEqual([rule]);
    });
});

describe('SWS-2: the manifest', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));

    test('only the embed page is web-accessible', () => {
        const resources = (manifest.web_accessible_resources || []).flatMap((entry) => entry.resources);
        expect(resources).toEqual(['options/embed.html']);
    });

    test('the top-frame overlay entry is just the frame host: no editor code runs in the page', () => {
        const overlay = manifest.content_scripts.find((entry) => entry.run_at === 'document_idle');
        expect(overlay.js).toEqual(['content/overlay.js']);
        expect(overlay.all_frames).toBe(false);
    });
});
