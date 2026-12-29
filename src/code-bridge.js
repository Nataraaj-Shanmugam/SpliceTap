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
 *   __splicetap_code_run__     { seq, ruleId, key, request, response? }
 *   __splicetap_code_result__  { seq, ok: true, value }
 *                              { seq, ok: false, error }
 *                              { seq, invalid: true }   registered, but did not parse
 *                              { seq, missing: true }   no such code here
 *
 * `key` is codeKey(code): a rule edited since this page loaded has a new key
 * and is reported missing until the page has the new entry. The registration
 * lists every rule it carries (expect) before the rules' own entries, each a
 * separate script: an entry with a syntax error never calls define(), and the
 * list tells that apart from code this page has not been given.
 *
 * Nothing in these events is beyond what the page could learn by making the
 * request itself: the request is the page's own, and the value is the response
 * the page is about to be served. A page that replays a run event gets the
 * same output a request of its own would.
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
        const define = (ruleId, code, fn) => {
            if (typeof ruleId === 'string' && typeof code === 'string' && typeof fn === 'function') {
                fns.set(ruleId + ':' + codeKey(code), fn);
            }
        };
        /** pairs: [[ruleId, codeKey(code)], ...] — what this registration carries. */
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
            Promise.resolve()
                .then(() => fn.call(undefined, ask.request, ask.response))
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

    const api = { codeKey, cloneable, install };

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
