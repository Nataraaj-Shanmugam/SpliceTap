/**
 * SpliceTap's own background and page scripts, for Node.
 *
 * Nothing is rewritten for the tests: the extension's files are wrapped in
 * functions, so that each page tested gets a background of its own with its
 * own stand-in for chrome.*. In this repository they are read from where the
 * extension has them; the npm package carries them in dist/engine.json
 * (`node engine.js --write`, run by `npm pack`).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const PACKED = path.join(__dirname, 'dist', 'engine.json');
const ENTRY = 'service_worker/background.js';

const SIDE_EFFECT = /^[ \t]*import\s+['"]([^'"]+)['"]\s*;?[ \t]*(?:\/\/.*)?$/gm;
const NAMED = /^[ \t]*import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]\s*;?[ \t]*(?:\/\/.*)?$/gm;

/** The files the background is made of, in the order Chrome runs them: { path: source }. */
function readModules(entry) {
    const modules = {};
    const visit = (file) => {
        if (file in modules) return;
        const source = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
        modules[file] = null; // being read
        const imports = [];
        for (const re of [SIDE_EFFECT, NAMED]) for (const m of source.matchAll(re)) imports.push([m.index, m[m.length - 1]]);
        for (const [, spec] of imports.sort((a, b) => a[0] - b[0])) visit(path.posix.join(path.posix.dirname(file), spec));
        delete modules[file];
        modules[file] = source;
    };
    visit(entry);
    return modules;
}

function read() {
    if (fs.existsSync(PACKED)) return JSON.parse(fs.readFileSync(PACKED, 'utf8'));
    const text = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
    return {
        version: JSON.parse(text('manifest.json')).version,
        modules: readModules(ENTRY),
        extra: Object.fromEntries(['src/watches.js', 'src/importers/har.js'].map((f) => [f, text(f)])),
        page: text('content/main-world.bundle.js'),
        relay: text('content/relay.bundle.js'),
        files: Object.fromEntries(['content/check-probe.js', 'src/code-bridge.js'].map((f) => [f, text(f)]))
    };
}

let parts = null;
const source = () => (parts = parts || read());

/** One file as the body of a function that returns what it exports. */
function asFunction(file, text) {
    const names = [];
    let body = text.replace(NAMED, (all, clause, spec) => {
        const from = JSON.stringify(path.posix.join(path.posix.dirname(file), spec));
        return `const { ${clause.split(',').map((n) => n.trim().replace(/\s+as\s+/, ': ')).filter(Boolean).join(', ')} } = __from[${from}];`;
    }).replace(SIDE_EFFECT, '');
    body = body.replace(/^([ \t]*)export\s+(?:default\s+)?(?:(async\s+function|class|function|const|let|var)\s+([A-Za-z_$][\w$]*))?/gm, (all, space, kind, name) => {
        if (!kind) return `${space}const __default = `;
        names.push(name);
        return `${space}${kind} ${name}`;
    });
    if (/const __default = /.test(body)) names.push('default: __default');
    return `${body}\n;return { ${names.join(', ')} };`;
}

const HIDDEN = ['module', 'exports', 'require', 'window', 'self'];

/**
 * Start a background. `chrome`: the stand-in; `fetch`: for links to your own server.
 * -> { background, api: everything the shared files offer, version }
 */
function startBackground({ chrome, fetch }) {
    const { modules, extra, version } = source();
    // What the shared files register goes here, not on Node's own global.
    const own = Object.create(globalThis);
    own.chrome = chrome;
    // Nothing of a finished test keeps Node running.
    const quiet = (start) => (...args) => {
        const timer = start(...args);
        if (timer && timer.unref) timer.unref();
        return timer;
    };
    const given = { chrome, fetch, globalThis: own, setTimeout: quiet(setTimeout), setInterval: quiet(setInterval) };
    const names = HIDDEN.concat(Object.keys(given), '__from');
    const from = {};
    for (const [file, text] of Object.entries(Object.assign({}, modules, extra))) {
        const run = new Function(...names, asFunction(file, text) + `\n//# sourceURL=splicetap/${file}`);
        from[file] = run(...HIDDEN.map(() => undefined), ...Object.values(given), from);
    }
    return { background: from[ENTRY].default, api: own, from, version };
}

/** The script a page gets before any of its own. `key`: the name both sides know. */
function pageScript({ key, binding, live, code }) {
    const { page, relay } = source();
    const js = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
    return `(() => {
    'use strict';
    if (Object.prototype.hasOwnProperty.call(document, ${js(key)})) return;
    const ask = window[${js(binding)}];
    try { delete window[${js(binding)}]; } catch (e) { /* stays */ }
    if (typeof ask !== 'function') return;
    const MARK = '__splicetap_off__';
    const doc = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16)).join('');
    const listeners = [];
    const send = (kind, message) => ask(JSON.stringify({ kind, doc, url: location.href, message })).then((text) => (text === undefined ? undefined : JSON.parse(text)));
    const chrome = { runtime: {
        id: 'splicetap-test-helper', lastError: undefined,
        onMessage: { addListener: (fn) => listeners.push(fn) },
        // The side panel's connection: every call is told, with its bodies.
        onConnect: { addListener: (fn) => {
            const heard = [];
            fn({
                name: 'splicetap-calls', sender: { id: 'splicetap-test-helper' },
                onDisconnect: { addListener: () => {} }, onMessage: { addListener: (f) => heard.push(f) },
                postMessage: (m) => {
                    if (m.type === 'full' || m.type === 'error') { send('panel', m).catch(() => {}); return; }
                    if (m.type === 'call' && m.call.done) heard.forEach((f) => f({ type: 'get', id: m.call.id }));
                }
            });
        } },
        sendMessage: (message, callback) => {
            const answer = send('message', message);
            if (typeof callback !== 'function') return answer;
            answer.then(callback, (error) => { chrome.runtime.lastError = { message: String(error) }; callback(); chrome.runtime.lastError = undefined; });
        }
    } };
    Object.defineProperty(document, ${js(key)}, { enumerable: false, value: (message) => new Promise((resolve) => {
        let waits = false;
        for (const fn of listeners) if (fn(message, { id: chrome.runtime.id }, resolve) === true) waits = true;
        if (!waits) setTimeout(resolve, 0);
    }) });
    // Tests have no use for a site's service worker answering behind their back.
    if (window.ServiceWorkerContainer) {
        ServiceWorkerContainer.prototype.register = function register(url) {
            send('serviceWorker', String(url)).catch(() => {});
            return Promise.reject(new DOMException('Service workers are blocked while SpliceTap tests this page', 'SecurityError'));
        };
    }
    // The first calls wait for the rules, however slow the test machine is.
    let marked = false;
    try { if (!sessionStorage.getItem(MARK)) { sessionStorage.setItem(MARK, 'wait'); marked = true; } } catch (e) { /* no storage here */ }
    try {
        ${page}
    } finally {
        if (marked) try { sessionStorage.removeItem(MARK); } catch (e) { /* as above */ }
    }
    ${code || ''}
    (() => {
        ${live ? 'window.__spliceTapLive = true;' : ''}
        ${relay}
        for (const name of Object.getOwnPropertyNames(window)) if (/^(?:SpliceTap|__spliceTap(?!Applied))/.test(name)) try { delete window[name]; } catch (e) { /* stays */ }
    })();
})();`;
}

const file = (name) => source().files[name];

module.exports = { startBackground, pageScript, file, version: () => source().version };

if (require.main === module && process.argv.includes('--write')) {
    if (fs.existsSync(PACKED)) fs.unlinkSync(PACKED);
    fs.mkdirSync(path.dirname(PACKED), { recursive: true });
    fs.writeFileSync(PACKED, JSON.stringify(read()));
}
