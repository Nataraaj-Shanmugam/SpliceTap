/**
 * SWS-5: the messages a page's content script may send, and nothing more. The
 * editor over the page is gone (feature 21): no page of ours can be framed by
 * a site, and no part of the rule form is in one.
 */

const path = require('path');
const fs = require('fs');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const BACKGROUND = path.join(__dirname, '..', 'service_worker', 'background.js');
const EXTENSION_PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup/popup.html' };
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

describe('feature 21: the manifest', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));

    test('no page of ours can be opened or framed by a site', () => {
        expect(manifest.web_accessible_resources).toBeUndefined();
    });

    test('two scripts in every page: the interceptor and its relay, no editor', () => {
        expect(manifest.content_scripts.map((entry) => entry.js)).toEqual([['content/main-world.bundle.js'], ['content/relay.bundle.js']]);
        const ours = manifest.content_scripts.flatMap((entry) => entry.js).map((file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('');
        expect(ours).not.toMatch(/openRuleOverlay|splicetap-rule-editor-host|SpliceTapRuleEditor/);
    });

    test('the menu and the shortcut open the side panel with this site filled in', async () => {
        const asked = [];
        const { mock, bg } = await setup({ tabs: [{ id: 7, url: 'https://www.shop.in/cart', windowId: 3, index: 0 }] });
        mock.chrome.sidePanel = { open: async (o) => { asked.push(o); } };
        await bg._newRuleHere({ id: 7, url: 'https://www.shop.in/cart', windowId: 3, index: 0 });
        expect(asked).toEqual([{ windowId: 3 }]);
        expect(mock.rawSession.spliceTapPanelAsk).toMatchObject([{ do: 'new', prefillUrl: '*www.shop.in*', windowId: 3, tabId: 7 }]);
    });
});
