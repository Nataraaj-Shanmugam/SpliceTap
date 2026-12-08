/* global structuredClone */
/**
 * SpliceTap code-response bridge (SWS-4).
 *
 * Code responses used to be compiled in the page with the AsyncFunction
 * constructor — code built from a stored string, in every matching page, which
 * the Chrome Web Store treats as remotely hosted / dynamically evaluated code.
 * They now run through Chrome's User Scripts API, the sanctioned route for
 * code the user writes: the background registers this file and one entry per
 * code-response rule (service_worker/code-responses.js) as a user script in
 * the USER_SCRIPT world. Chrome runs them only once the user has turned on
 * "Allow User Scripts" for SpliceTap, and never in the page's own world: the
 * page cannot read the code or reach the functions.
 *
 * The interceptor (content/injected.js, MAIN world) asks for a run over the
 * shared document, the same way the relay answers it:
 *
 *   __splicetap_code_ping__    cancelable; cancelled here = the bridge is up
 *   __splicetap_code_run__     { seq, ruleId, key, request }
 *                              { seq, ruleId, key, request, response }   P6-1
 *   __splicetap_code_result__  { seq, ok: true, value }
 *                              { seq, ok: false, error }
 *                              { seq, invalid: true }   registered, but did not parse
 *                              { seq, missing: true }   no such code here
 *
 * `key` is runKey(code, input): codeKey(code), and for code that receives
 * the real response (P6-1, response.codeInput 'response') a suffix saying
 * so — its function takes a second argument, so switching the input is a
 * new key too. A rule edited since this page loaded has a new key
 * and is reported missing until the page has the new entry. The registration
 * lists every rule it carries (expect) before the rules' own entries, each a
 * separate script: an entry with a syntax error never calls define(), and the
 * list tells that apart from code this page has not been given.
 *
 * Nothing in these events is beyond what the page could learn by making the
 * request itself: the request is the page's own, and the value is the response
 * the page is about to be served. P6-1: so is `response`, the real response to
 * a request the page made with its own fetch, credentials and CORS. A page
 * that replays a run event gets the same output a request of its own would.
 */
(function (global) {
    'use strict';

    /** FNV-1a, 32-bit, as 8 hex digits. Must match injected.js's codeKey(). */
    function codeKey(text) {
        let hash = 0x811c9dc5;
        const str = String(text);
        for (let i = 0; i < str.length; i++) {
            hash ^= str.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return ('0000000' + hash.toString(16)).slice(-8);
    }

    /**
     * P6-1: the key a run asks for. Code that receives the real response
     * gets a suffix, so it never shares a key with the same text written for
     * the request alone. Must match service_worker/code-responses.js and
     * src/rule-oracle.js.
     */
    const RESPONSE_KEY_SUFFIX = '+response';
    function runKey(code, input) {
        return codeKey(code) + (input === 'response' ? RESPONSE_KEY_SUFFIX : '');
    }

    function messageOf(error) {
        try {
            return error !== null && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
        } catch (e) {
            return 'an unreadable error';
        }
    }

    /**
     * What crosses to the page is a structured clone, and a Headers object
     * cannot be cloned: an envelope's Headers become a plain object first,
     * as the interceptor reads them (lower-case names).
     */
    function cloneable(value) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
        const headers = value.headers;
        if (typeof Headers !== 'function' || !(headers instanceof Headers)) return value;
        const plain = {};
        headers.forEach((v, k) => { plain[k] = v; });
        return Object.assign({}, value, { headers: plain });
    }

    function install(doc, clone) {
        const fns = new Map();
        const expected = new Set();
        /** `input` (P6-1): 'response' for code that also receives the real response. */
        const define = (ruleId, code, fn, input) => {
            if (typeof ruleId === 'string' && typeof code === 'string' && typeof fn === 'function') {
                fns.set(ruleId + ':' + runKey(code, input), fn);
            }
        };
        /** pairs: [[ruleId, runKey(code, input)], ...] — what this registration carries. */
        const expect = (pairs) => {
            if (!Array.isArray(pairs)) return;
            for (const pair of pairs) {
                if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
                    expected.add(pair[0] + ':' + pair[1]);
                }
            }
        };
        const reply = (detail) => doc.dispatchEvent(new CustomEvent('__splicetap_code_result__', { detail }));

        doc.addEventListener('__splicetap_code_ping__', (event) => event.preventDefault(), true);
        doc.addEventListener('__splicetap_code_run__', (event) => {
            const ask = event && event.detail;
            if (!ask || typeof ask !== 'object' || typeof ask.seq !== 'number') return;
            const seq = ask.seq;
            const id = String(ask.ruleId) + ':' + String(ask.key);
            const fn = fns.get(id);
            if (!fn) {
                reply(expected.has(id) ? { seq, invalid: true } : { seq, missing: true });
                return;
            }
            // P6-1: the real response is a second argument, only for code
            // that receives it; request code is called exactly as before.
            const args = 'response' in ask ? [ask.request, ask.response] : [ask.request];
            Promise.resolve()
                .then(() => fn.apply(undefined, args))
                .then((value) => {
                    let out;
                    try {
                        out = clone(cloneable(value));
                    } catch (error) {
                        reply({ seq, ok: false, error: 'it returned a value that cannot be handed back to the page (' + messageOf(error) + ')' });
                        return;
                    }
                    reply({ seq, ok: true, value: out });
                }, (error) => reply({ seq, ok: false, error: messageOf(error) }));
        }, true);
        return { define, expect };
    }

    const api = { codeKey, runKey, cloneable, install };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
        return;
    }
    // In the USER_SCRIPT world: install once per document; the rule entries
    // registered after this file call define().
    if (!global.__spliceTapCodeBridge && typeof document !== 'undefined') {
        const bridge = install(document, (value) => (value === undefined ? undefined : structuredClone(value)));
        Object.defineProperty(global, '__spliceTapCodeBridge', { value: Object.freeze(bridge) });
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
