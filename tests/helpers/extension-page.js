/**
 * One of SpliceTap's own pages in jsdom, with its real scripts, talking to the
 * real background (tests/plan-manager.test.js). What jsdom has not (a store
 * for files, workers, dialogs) is stood in for here; the browser suites cover
 * the real ones.
 */
const fs = require('fs');
const path = require('path');
const { loadEsmModule, installChrome } = require('./load-esm');
const { createChromeMock } = require('./chrome-mock');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const quiet = Object.assign({}, console, { log() {}, error() {}, warn() {} });

async function openExtensionPage(file, options = {}) {
    const url = `chrome-extension://test-extension-id/${file}`;
    const mock = createChromeMock({ tabs: options.tabs || [{ id: 1, url: 'https://www.shop.in/cart' }], session: { spliceTapTabs: {} }, initial: options.initial });
    const restore = installChrome(mock.chrome);
    const store = loadEsmModule(path.join(ROOT, 'src/body-store.js'));
    const bodies = new store.BodyStore(store.memoryBackend());
    const bg = loadEsmModule(path.join(ROOT, 'service_worker/background.js'), { chrome: mock.chrome, console: quiet }).default;
    bg.bodies = bodies;
    await bg.ready;
    const listeners = [];
    const none = { addListener() {}, removeListener() {} };
    const opened = [];
    const real = (message) => mock.dispatchMessage(JSON.parse(JSON.stringify(message)), { id: 'test-extension-id', url }).then((v) => JSON.parse(JSON.stringify(v)));
    const page = Object.assign(Object.create(mock.chrome), {
        runtime: Object.assign(Object.create(mock.chrome.runtime), {
            id: 'test-extension-id', getURL: (p) => `chrome-extension://test-extension-id/${p}`, getManifest: () => JSON.parse(read('manifest.json')),
            sendMessage: (message) => (options.answers ? Promise.resolve(options.answers(message)).then((v) => (v === undefined ? real(message) : v)) : real(message)),
            onMessage: { addListener: (fn) => listeners.push(fn), removeListener() {} }
        }),
        tabs: Object.assign(Object.create(mock.chrome.tabs), { create: async (t) => { opened.push(t.url); return t; }, query: async () => options.tabs || [], sendMessage: options.answerTab || (async () => null), reload: async () => undefined, onActivated: none, onUpdated: none, onRemoved: none }),
        permissions: Object.assign({ contains: async () => true, request: async () => true, remove: async () => true }, options.permissions),
        commands: { getAll: async () => options.commands || [{ name: 'toggle-extension', description: 'Toggle SpliceTap on/off', shortcut: 'Alt+Shift+M' }, { name: 'new-rule', description: 'New rule', shortcut: 'Alt+Shift+E' }] },
        extension: { isAllowedIncognitoAccess: async () => options.incognito === true, isAllowedFileSchemeAccess: async () => false }
    });
    const w = window;
    w.document.documentElement.innerHTML = read(file).replace(/^[\s\S]*?<head>/, '<head>').replace(/<\/html>\s*$/, '').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<link[^>]*>/g, '');
    w.history.replaceState(null, '', '/' + (options.query || '') + (options.hash || ''));
    w.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, addListener() {}, removeEventListener() {} });
    w.Element.prototype.scrollIntoView = () => {};
    const D = (w.HTMLDialogElement || w.HTMLElement).prototype;
    D.showModal = function () { this.setAttribute('open', ''); };
    D.close = function () { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')); };
    const saved = [];
    for (const U of new Set([w.URL, URL])) Object.assign(U, { createObjectURL: (blob) => { saved.push(blob); return 'blob:x'; }, revokeObjectURL() {} });
    w.TextEncoder = w.TextEncoder || require('util').TextEncoder;
    w.TextDecoder = w.TextDecoder || require('util').TextDecoder;
    w.Worker = class {
        constructor() {
            const handlers = this.handlers = new Set();
            const api = path.join(ROOT, 'src/transfer.js');
            ['matcher', 'templates', 'rule-schema', 'faults', 'placeholders', 'format', 'from-calls', 'rule-review', 'importers/requestly', 'importers/modheader', 'importers/resource-override', 'importers/charles', 'importers/curl', 'importers/har', 'importers/openapi', 'importers/postman'].forEach((m) => require(path.join(ROOT, 'src', m)));
            require(api);
            const self = this.self = { postMessage: (data) => handlers.forEach((fn) => fn({ data: JSON.parse(JSON.stringify(data)) })) };
            new Function('self', 'importScripts', 'globalThis', read('options/import-worker.js').replace(/await import\([^)]*\)/, "require_yaml()").replace('let found', "const require_yaml = () => { throw new Error('no YAML here'); };\nlet found"))(self, () => {}, globalThis);
        }
        addEventListener(type, fn) { this.handlers.add(fn); }
        removeEventListener(type, fn) { this.handlers.delete(fn); }
        postMessage(data) { this.self.onmessage({ data }); }
    };
    const errors = [];
    w.addEventListener('unhandledrejection', (e) => errors.push(e.reason));
    const dir = path.dirname(file);
    const scripts = Array.from(read(file).matchAll(/<script src="([^"]+)"/g), (m) => path.join(dir, m[1]));
    for (const script of scripts) {
        // Scripts of a page: no `module`, and this page's chrome.
        new Function('chrome', 'module', 'require', `${read(script)}\n//# sourceURL=${script}`).call(w, page, undefined, undefined);
        if (script.endsWith('kit.js')) w.SpliceTapStore = { store: bodies, toBase64: store.toBase64 };
        if (script.endsWith('options.js')) w.Manager.store = async () => ({ store: bodies, fromBase64: store.fromBase64, toBase64: store.toBase64, sha256: store.sha256 });
    }
    const wait = async (test, label) => { for (let i = 0; i < 300; i++) { const v = await test(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error(`waited for ${label || test}: ${(w.document.querySelector('dialog[open]') || w.document.getElementById('main') || w.document.body).textContent.slice(0, 800)}`); };
    const button = (text, where) => Array.from((where ? w.document.querySelector(where) || w.document.createElement('i') : w.document).querySelectorAll('button, a, summary')).find((b) => b.textContent.trim() === text || b.getAttribute('aria-label') === text);
    return {
        bg, mock, page, opened, saved, errors, bodies, wait, button,
        tell: (message) => listeners.forEach((fn) => fn(message, {}, () => {})),
        send: (message) => page.runtime.sendMessage(message),
        press: async (text, where) => { const b = await wait(() => button(text, where), `a button "${text}"`); b.click(); await new Promise((r) => setTimeout(r, 0)); },
        sees: (text, sel = '#main') => wait(() => { const el = w.document.querySelector(sel); return el && (text instanceof RegExp ? text.test(el.textContent) : el.textContent.includes(text)); }, `${text} in ${sel}`),
        go: async (hash) => { w.history.replaceState(null, '', '/' + hash); w.Manager.show(hash.slice(1)); await new Promise((r) => setTimeout(r, 0)); },
        close() { for (const t of ['_trailingFlushTimer', '_endTimer', '_tabSaveTimer', '_loadRetryTimer']) if (bg[t]) clearTimeout(bg[t]); restore(); w.document.documentElement.innerHTML = '<head></head><body></body>'; }
    };
}

module.exports = { openExtensionPage };
