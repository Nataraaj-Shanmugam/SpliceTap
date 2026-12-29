/**
 * Boot content/injected.js — the MAIN-world fetch/XHR interceptor — in a
 * controlled environment so its behaviour can be asserted (CQ-8).
 *
 * Environment choice: plain node, not jsdom. injected.js's correctness rests
 * on Response/Headers/Request semantics (status handling, null-body statuses,
 * header merging), and jsdom supplies Headers but neither Response nor
 * Request — so a jsdom run would have to test against hand-written fakes of
 * the exact primitives under test. Node 22 has the real ones. What Node
 * lacks is the DOM, and injected.js needs almost none of it: `document` is
 * used only as an event target for the content-script channel, and `window`
 * only as a property bag. Those are shimmed below; everything that affects
 * the result is genuine.
 *
 * XMLHttpRequest is a working simulation (see mock-xhr.js), so both halves of
 * the interception surface — fetch and XHR — are exercised.
 */

/* global structuredClone */
const fs = require('fs');
const path = require('path');

const { createMockXHRClass, ProgressEventShim } = require('./mock-xhr');
require('../../src/faults.js');
require('../../src/tab-plan.js');
const { createRuleOracle, frameHost } = require('../../src/rule-oracle.js');
const codeBridge = require('../../src/code-bridge.js');
const { loadEsmModule } = require('./load-esm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INJECTED_SRC = fs.readFileSync(path.join(REPO_ROOT, 'content', 'injected.js'), 'utf8');

const BOOTSTRAP_EVENT = '__splicetap_bootstrap__';

// SWS-4: code responses run in a user script the background registers
// (service_worker/code-responses.js). Its entry builders are loaded as shipped.
const codeResponses = loadEsmModule(path.join(REPO_ROOT, 'service_worker', 'code-responses.js'));

class StubDOMParser {
    parseFromString() { return {}; }
}

/**
 * A `document` stand-in whose capture flag behaves the way a browser's does.
 *
 * Node's EventTarget does not honour the *boolean* capture form on removal:
 * `removeEventListener(type, fn, true)` fails to remove a listener added with
 * `addEventListener(type, fn, true)`, so a one-shot self-removing capture
 * listener fires again on the next dispatch. Node accepts the equivalent
 * options-object form correctly, and Chrome handles both.
 *
 * injected.js's bootstrap handshake uses exactly that boolean form, so
 * without this normalisation the harness reports a channel-rekeying hole in
 * SEC-2 that does not exist in the browser. Verified directly in Chrome 148:
 * add(true)/remove(true) invokes the handler once, and the same one-shot
 * pattern on `document` also invokes once. Normalising here makes the tests
 * assert browser behaviour rather than a Node artifact.
 */
function createDocumentTarget() {
    const target = new EventTarget();
    const add = EventTarget.prototype.addEventListener.bind(target);
    const remove = EventTarget.prototype.removeEventListener.bind(target);
    const normalize = (options) => (typeof options === 'boolean' ? { capture: options } : options);

    target.addEventListener = (type, listener, options) => add(type, listener, normalize(options));
    target.removeEventListener = (type, listener, options) => remove(type, listener, normalize(options));
    return target;
}

/**
 * Instantiate the interceptor.
 *
 * @param {object}   options
 * @param {Function} options.originalFetch  stands in for the page's real fetch
 * @param {boolean}  options.withGlobals    load the shared UMD modules (default true);
 *                                          false exercises the missing-globals guard
 * @param {boolean}  options.bootstrap      perform the nonce handshake (default true)
 */
function createInterceptor(options = {}) {
    const {
        originalFetch = async () => new Response('{"origin":true}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        }),
        // Stands in for the network behind XMLHttpRequest, the way
        // originalFetch does for fetch.
        xhrResponder = async () => ({
            status: 200,
            statusText: 'OK',
            headers: { 'Content-Type': 'application/json' },
            body: '{"origin":true}'
        }),
        withGlobals = true,
        bootstrap = true,
        // SWS-4: the user-script bridge is in the page, as when the user has
        // allowed user scripts for SpliceTap. false: as when they have not.
        userScripts = true
    } = options;

    const doc = createDocumentTarget();
    const passthroughCalls = [];

    const xhrCalls = [];
    const MockXHR = createMockXHRClass((request) => {
        xhrCalls.push(request);
        return xhrResponder(request);
    });

    const win = {
        location: { href: 'https://example.test/page' },
        crypto: globalThis.crypto,
        XMLHttpRequest: MockXHR,
        postMessage() {},
        fetch: function (...args) {
            passthroughCalls.push(args);
            return originalFetch.apply(this, args);
        }
    };

    if (options.marks) { // feature 35: what the site's storage holds
        win.fetch = originalFetch;
        for (const area of ['sessionStorage', 'localStorage']) win[area] = { getItem: () => options.marks[area] || null };
    }

    // EVENTSOURCE: node has no EventSource; a test passes a stand-in for
    // the native one (see tests/b3-interceptor.test.js).
    if (options.EventSource) win.EventSource = options.EventSource;

    if (withGlobals) {
        // The UMD modules register on globalThis under node; injected.js reads
        // them off `window`, exactly as it does in the MAIN world, where
        // content/main-world.bundle.js runs them first. The matcher is not
        // among them (REL-7): only the relay below has it.
        win.SpliceTapPlaceholders = require(path.join(REPO_ROOT, 'src', 'placeholders.js'));
        win.SpliceTapPatch = require(path.join(REPO_ROOT, 'src', 'patch.js'));
        win.SpliceTapPipeline = require(path.join(REPO_ROOT, 'src', 'pipeline.js'));
        if (options.live) win.SpliceTapLive = options.live; // feature 15: src/live.js over a stand-in WebSocket
    }

    const logs = [];
    const quietConsole = {
        log: (...a) => logs.push(['log', ...a]),
        warn: (...a) => logs.push(['warn', ...a]),
        error: (...a) => logs.push(['error', ...a])
    };

    // injected.js is an IIFE that reads `window`/`document` from its scope.
    const factory = new Function(
        'window', 'document', 'XMLHttpRequest', 'DOMParser', 'ProgressEvent', 'console',
        INJECTED_SRC
    );
    factory(win, doc, MockXHR, StubDOMParser, ProgressEventShim, quietConsole);

    const nonce = 'test-nonce-' + Math.random().toString(36).slice(2);
    const channels = {
        sync: '__splicetap_sync_state__:' + nonce,
        log: '__splicetap_log__:' + nonce,
        capture: '__splicetap_capture__:' + nonce,
        query: '__splicetap_query__:' + nonce,
        answer: '__splicetap_answer__:' + nonce,
        ask: '__splicetap_ask__:' + nonce,
        reply: '__splicetap_reply__:' + nonce
    };

    // SWS-1: the relay keeps the rules and answers the interceptor's
    // per-request queries (content/content.js + src/rule-oracle.js). The
    // harness plays that relay with the shipped oracle and matcher. A
    // cross-world CustomEvent detail is a structured clone in Chrome; so here.
    const oracle = createRuleOracle(require(path.join(REPO_ROOT, 'src', 'matcher.js')), {
        pageHost: frameHost(win), on: options.on, now: options.now
    });
    // What the relay answers later (files, linked servers, held calls): the
    // test's `onAsk(kind, payload)`; without one, nothing is there to answer.
    const asked = [];
    doc.addEventListener(channels.ask, async (event) => {
        const { id, kind, payload } = structuredClone(event.detail);
        asked.push({ kind, payload });
        const result = options.onAsk ? await options.onAsk(kind, payload, id) : null;
        if (id > 0 && kind !== 'cancel') doc.dispatchEvent(new CustomEvent(channels.reply, { detail: structuredClone({ id, result }) }));
    }, true);
    const queries = [];
    doc.addEventListener(channels.query, (event) => {
        const query = structuredClone(event.detail);
        queries.push(query);
        const result = oracle.answer(query);
        doc.dispatchEvent(new CustomEvent(channels.answer, {
            detail: structuredClone({ seq: query.seq, result })
        }));
    }, true);

    if (bootstrap) {
        doc.dispatchEvent(new CustomEvent(BOOTSTRAP_EVENT, { detail: { nonce } }));
    }

    // SWS-4: the USER_SCRIPT world. The bridge is installed once per document;
    // each sync stands in for a registration (or userScripts.execute into an
    // open tab): every entry the background would register is run as its own
    // script, so one that does not parse leaves the others defined, as in
    // Chrome. A value handed back crosses worlds as a structured clone.
    const userScriptWorld = userScripts
        ? { __spliceTapCodeBridge: codeBridge.install(doc, (v) => (v === undefined ? undefined : structuredClone(v))) }
        : null;
    function register(rules, settings, active) {
        if (!userScriptWorld || active === false || !settings || settings.allowCodeResponses !== true) return;
        const wanted = codeResponses.codeRules(rules);
        if (wanted.length === 0) return;
        const entries = [codeResponses.expectEntry(wanted)].concat(wanted.map((rule) => codeResponses.codeEntry(rule)));
        for (const entry of entries) {
            let script;
            try {
                script = new Function('globalThis', entry);
            } catch (e) {
                continue; // a syntax error: Chrome skips this script, not the others
            }
            script(userScriptWorld);
        }
    }

    /**
     * Push state the way content.js does, over the nonced channel: the rules
     * go to the relay's oracle, the interceptor gets the summary.
     */
    function syncState(state) {
        const { rules = [], tab, ...rest } = state || {};
        oracle.setTab(structuredClone(tab || {}), rest.settings);
        const summary = oracle.setRules(structuredClone(rules));
        register(rules, rest.settings, rest.active);
        doc.dispatchEvent(new CustomEvent(channels.sync, {
            detail: structuredClone({ active: true, settings: {}, ...rest, ...summary })
        }));
    }

    /** Collect events the interceptor emits back toward content.js. */
    function collect(eventName) {
        const seen = [];
        doc.addEventListener(eventName, (e) => seen.push(e.detail), true);
        return seen;
    }

    /**
     * Let fire-and-forget work settle. captureFetchResponse() is intentionally
     * not awaited by the request path — capture must never delay the page's
     * request — so a capture event lands a few microtasks after fetch()
     * resolves. Tests asserting on captures have to yield first.
     */
    function flush() {
        return new Promise((resolve) => setTimeout(resolve, 0));
    }

    return {
        window: win,
        document: doc,
        flush,
        nonce,
        channels,
        syncState,
        collect,
        logs,
        passthroughCalls,
        xhrCalls,
        queries,
        oracle,
        asked,
        /** What the relay tells this side to do (features 2, 20 and 24). */
        command(detail) { doc.dispatchEvent(new CustomEvent('__splicetap_do__:' + nonce, { detail })); },
        BOOTSTRAP_EVENT,
        fetch: (...args) => win.fetch(...args),
        // Construct through window so the patched constructor is the one used.
        newXHR: () => new win.XMLHttpRequest()
    };
}

module.exports = { createInterceptor, BOOTSTRAP_EVENT };
