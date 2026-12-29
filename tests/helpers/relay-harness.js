/**
 * Boot content/content.js — the ISOLATED-world relay between the background
 * service worker and the MAIN-world interceptor.
 *
 * Same approach and rationale as injected-harness.js: run the shipped file
 * unmodified under node, shimming only the small surface it touches
 * (chrome.runtime, document as an event target, window as a property bag).
 *
 * `document` uses the same capture-flag normalisation as the interceptor
 * harness — see createDocumentTarget there for why Node needs it.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RELAY_SRC = fs.readFileSync(path.join(REPO_ROOT, 'content', 'content.js'), 'utf8');

function createStorage(initial) {
    const map = new Map(Object.entries(initial || {}));
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); } };
}

function createEventTarget() {
    const target = new EventTarget();
    const add = EventTarget.prototype.addEventListener.bind(target);
    const remove = EventTarget.prototype.removeEventListener.bind(target);
    const normalize = (options) => (typeof options === 'boolean' ? { capture: options } : options);

    target.addEventListener = (type, listener, options) => add(type, listener, normalize(options));
    target.removeEventListener = (type, listener, options) => remove(type, listener, normalize(options));
    return target;
}

/**
 * @param {object}   options
 * @param {string}   options.href      page URL (drives shouldInject)
 * @param {Function} options.onMessage handler for chrome.runtime.sendMessage;
 *                                     returns the response, or throws to
 *                                     simulate a sleeping service worker
 */
function createRelay(options = {}) {
    const {
        href = 'https://example.test/page',
        onMessage = async () => ({ success: true, rules: [], active: true, settings: {} })
    } = options;

    const doc = createEventTarget();
    doc.visibilityState = 'visible';

    const win = createEventTarget();
    win.location = { href };
    win.postMessage = () => {};
    // The manifest loads these before content.js in the relay's world (SWS-1).
    win.SpliceTapMatcher = require(path.join(REPO_ROOT, 'src', 'matcher.js'));
    require(path.join(REPO_ROOT, 'src', 'faults.js'));
    require(path.join(REPO_ROOT, 'src', 'tab-plan.js'));
    win.SpliceTapRuleOracle = require(path.join(REPO_ROOT, 'src', 'rule-oracle.js'));
    win.SpliceTapWatches = require(path.join(REPO_ROOT, 'src', 'watches.js'));
    win.SpliceTapRelayTools = require(path.join(REPO_ROOT, 'content', 'relay-tools.js'));
    win.top = win;
    win.sessionStorage = createStorage(options.session);
    win.localStorage = createStorage();

    const sent = [];
    const chrome = {
        runtime: {
            // Set while the extension context is valid; Chrome removes it when
            // the extension is reloaded or removed under an open tab (PER-32).
            // A test deletes it to simulate that.
            id: 'splicetap-test-extension',
            lastError: null,
            onMessage: {
                _listeners: [],
                addListener(fn) { this._listeners.push(fn); }
            },
            onConnect: {
                _listeners: [],
                addListener(fn) { this._listeners.push(fn); }
            },
            sendMessage(message, callback) {
                sent.push(message);
                const result = Promise.resolve().then(() => onMessage(message));
                if (typeof callback === 'function') {
                    result.then((response) => callback(response), () => callback(undefined));
                    return undefined;
                }
                return result;
            }
        }
    };

    const logs = [];
    const quietConsole = {
        log: (...a) => logs.push(['log', ...a]),
        warn: (...a) => logs.push(['warn', ...a]),
        error: (...a) => logs.push(['error', ...a])
    };

    // The relay hands its nonce to the MAIN world in a bootstrap event at
    // document_start; capture it so tests can address the real channels.
    let nonce = null;
    doc.addEventListener('__splicetap_bootstrap__', (event) => {
        nonce = event && event.detail && event.detail.nonce;
    }, true);

    // B2 (Jest exit warning): the relay's own timers outlive a test. A
    // getRules that fails schedules a retry every 2 s, up to five times, so
    // the "rejected sendMessage" test left ~10 s of timers behind, and the
    // worker running this file "failed to exit gracefully". The relay's
    // timers are un-ref'd: they still fire while a test waits on them, but
    // never keep the worker alive on their own.
    const relaySetTimeout = (fn, ms, ...args) => {
        const timer = setTimeout(fn, ms, ...args);
        if (timer && typeof timer.unref === 'function') timer.unref();
        return timer;
    };

    const factory = new Function('window', 'document', 'chrome', 'crypto', 'console', 'setTimeout', RELAY_SRC);
    factory(win, doc, chrome, globalThis.crypto, quietConsole, relaySetTimeout);

    return {
        window: win,
        document: doc,
        chrome,
        logs,
        sent,
        get nonce() { return nonce; },
        channels: {
            sync: () => '__splicetap_sync_state__:' + nonce,
            log: () => '__splicetap_log__:' + nonce,
            capture: () => '__splicetap_capture__:' + nonce,
            query: () => '__splicetap_query__:' + nonce,
            answer: () => '__splicetap_answer__:' + nonce
        },
        /** SWS-1: ask the relay's oracle the way the interceptor does. */
        query(query) {
            let answer;
            const onAnswer = (e) => { if (e.detail && e.detail.seq === query.seq) answer = e.detail.result; };
            doc.addEventListener('__splicetap_answer__:' + nonce, onAnswer, true);
            doc.dispatchEvent(new CustomEvent('__splicetap_query__:' + nonce, { detail: query }));
            doc.removeEventListener('__splicetap_answer__:' + nonce, onAnswer, true);
            return answer;
        },
        /** Connect the way a panel does (chrome.tabs.connect). */
        connect(name = 'splicetap-calls') {
            const got = [];
            const inbox = [];
            const closed = [];
            const port = {
                name, sender: { id: chrome.runtime.id },
                onMessage: { addListener: (fn) => inbox.push(fn) },
                onDisconnect: { addListener: (fn) => closed.push(fn) },
                postMessage: (m) => got.push(JSON.parse(JSON.stringify(m)))
            };
            chrome.runtime.onConnect._listeners.forEach((fn) => fn(port));
            return {
                got, send: (m) => inbox.forEach((fn) => fn(m)), close: () => closed.forEach((fn) => fn()),
                last: (type) => got.filter((m) => m.type === type).pop()
            };
        },
        /** Something the page's script says or asks. */
        ask(kind, payload, id = 0) {
            doc.dispatchEvent(new CustomEvent('__splicetap_ask__:' + nonce, { detail: { id, kind, payload } }));
        },
        /** Emit an interception-log entry the way injected.js does. */
        emitLog(entry) {
            doc.dispatchEvent(new CustomEvent('__splicetap_log__:' + nonce, { detail: entry }));
        },
        emitCapture(entry) {
            doc.dispatchEvent(new CustomEvent('__splicetap_capture__:' + nonce, { detail: entry }));
        },
        /** Messages of one type, in order. */
        sentOfType(type) {
            return sent.filter((m) => m && m.type === type);
        },
        wait(ms) {
            return new Promise((resolve) => setTimeout(resolve, ms));
        }
    };
}

module.exports = { createRelay };
