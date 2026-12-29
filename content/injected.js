/**
 * SpliceTap Injected Interceptor
 *
 * This script runs in the MAIN world (same context as the page).
 * It monkey-patches window.fetch and XMLHttpRequest to intercept requests.
 *
 * Placeholder and patch logic lives in the shared UMD modules
 * (src/placeholders.js -> window.SpliceTapPlaceholders,
 *  src/patch.js        -> window.SpliceTapPatch), which come before this
 * file in content/main-world.bundle.js (scripts/build-bundles.js). It takes
 * those globals into its closure on load and deletes them (PER-2). Rule
 * matching is not done here at all: the relay answers (SWS-1), so this
 * world does not load src/matcher.js (REL-7).
 *
 * State transport note (P-13 / S-4 / C-5 / Q-14): state sync from
 * content/content.js (ISOLATED world) arrives via a namespaced CustomEvent
 * on `document` rather than `window.postMessage`/'message'. See the comment
 * at the top of content/content.js for why.
 */

(function spliceTapInterceptor() {
    // PER-2: take the shared modules into this closure, then remove their
    // globals. The page shares this realm, and these functions receive every
    // rule: the request path used to look them up on `window` per request, so
    // a page that wrapped window.SpliceTapMatcher.findMatchingRule received
    // the whole rule set, mock bodies included, on its next fetch. This runs
    // at document_start, before any page script, and before the double-
    // injection guard so a second load's globals are removed as well.
    const sharedPlaceholders = window.SpliceTapPlaceholders;
    const sharedPatch = window.SpliceTapPatch;
    const sharedPipeline = window.SpliceTapPipeline;
    const sharedLive = window.SpliceTapLive;
    try { delete window.SpliceTapPlaceholders; } catch (e) { /* non-configurable: leave it */ }
    try { delete window.SpliceTapPatch; } catch (e) { /* non-configurable: leave it */ }
    try { delete window.SpliceTapPipeline; } catch (e) { /* non-configurable: leave it */ }
    try { delete window.SpliceTapLive; } catch (e) { /* non-configurable: leave it */ }

    // Feature 35: "Reload without SpliceTap" and "Never here" leave a mark in
    // the site's own storage, read before anything is installed: with it,
    // fetch, XHR and EventSource stay Chrome's own. A page that refuses its
    // storage has no mark, and its rules are off by state instead.
    // Feature 23: 'wait' is a check window, whose calls wait for the check's
    // rules for as long as it takes.
    let siteMark = null;
    try {
        siteMark = window.sessionStorage.getItem('__splicetap_off__') || window.localStorage.getItem('__splicetap_off__');
    } catch (e) { /* no storage here */ }
    if (siteMark === 'once' || siteMark === 'never') return;

    // SWS-1 / REL-7: rule matching happens in the relay (src/rule-oracle.js,
    // ISOLATED world), and so does the ReDoS check: an answered rule with a
    // /regex/ pattern carries `regexSafe`. This world has no matcher.
    const processDynamicResponse = sharedPlaceholders && sharedPlaceholders.processDynamicResponse;
    const processDynamicResponseToString = sharedPlaceholders && sharedPlaceholders.processDynamicResponseToString; // RD-2
    const jsonMergePatch = sharedPatch && sharedPatch.jsonMergePatch;
    // RC-11: the merge applied to the body's text, so what it does not
    // touch keeps its source text (big integers, 1e400, -0, formatting).
    const jsonMergePatchText = sharedPatch && sharedPatch.jsonMergePatchText;
    const isJsonMimeEssence = sharedPatch && sharedPatch.isJsonMimeEssence; // RC-10
    const isPatchApplicable = sharedPatch && sharedPatch.isPatchApplicable;
    const reasonPhrase = (sharedPatch && sharedPatch.reasonPhrase) || (() => ''); // B2-F8

    // PER-2: the built-ins this file applies to rule data, captured for the
    // same reason. A page that later replaced JSON.stringify or Array.isArray
    // would otherwise see each rule this file handed to them.
    const jsonParse = JSON.parse;
    const jsonStringify = JSON.stringify;
    const objectAssign = Object.assign;
    const objectKeys = Object.keys;
    const isArray = Array.isArray;
    const NativeURL = URL;
    const NativeRequest = Request;
    const NativeHeaders = Headers; // RC-4: re-issued XHR headers
    const reflectApply = Reflect.apply;
    const reflectConstruct = Reflect.construct;
    const reflectDeleteProperty = Reflect.deleteProperty;
    const objectCreate = Object.create;
    const defineProperty = Object.defineProperty;
    const getPrototypeOf = Object.getPrototypeOf;
    const setPrototypeOf = Object.setPrototypeOf;
    const NativeMap = Map;
    const mapGet = Map.prototype.get;
    const mapSet = Map.prototype.set;
    const mapDelete = Map.prototype.delete;
    const NativeWeakMap = WeakMap;
    const weakMapGet = WeakMap.prototype.get;
    const weakMapSet = WeakMap.prototype.set;

    // Contract B (PER-2 residual): a page can also reach rule data through
    // prototypes it hooks before its first request — a getter on
    // Object.prototype fires when a rule lacks the property read (`this` is
    // the rule's own object), String.prototype and RegExp.prototype methods
    // receive patterns, Array.prototype's iterator sees the rule list, and a
    // wrapped dispatchEvent or CustomEvent `detail` getter sees the nonced
    // channel (and with it, on the next sync, every rule). These scripts run
    // at document_start, before any page script, so what is captured here is
    // genuine. Rule data is copied into null-prototype objects on every sync
    // (toNullProto), and the paths that handle it call these instead of
    // looking methods up on the data.
    const hasOwnProperty = Object.prototype.hasOwnProperty;
    const stringIndexOf = String.prototype.indexOf;
    const stringSlice = String.prototype.slice;
    const stringTrim = String.prototype.trim;
    const stringToLowerCase = String.prototype.toLowerCase;
    const regexpExec = RegExp.prototype.exec;
    const NativeRegExp = RegExp;
    const SymbolIterator = Symbol.iterator;
    const eventDispatch = document.dispatchEvent; // EventTarget.prototype's, before any page script
    const NativeCustomEvent = CustomEvent;
    const customEventDetail = (Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail') || {}).get;
    const consoleLog = console.log;

    // B2-F7: the host of the page or frame making the requests, for a rule's
    // `match.pageDomains`. Read once, here, before any page script runs; a
    // document's host cannot change. An about:blank or srcdoc frame (or a
    // blob: document) has no host of its own: it has its creator's origin,
    // and so its creator's host — as its relay has its creator's rules.
    const PAGE_HOST = (() => {
        try {
            const loc = window.location;
            const host = loc && typeof loc.hostname === 'string' ? loc.hostname : '';
            if (host) return host;
            const origin = window.origin;
            if (typeof origin === 'string' && origin !== '' && origin !== 'null') return new NativeURL(origin).hostname;
            return loc && typeof loc.href === 'string' ? new NativeURL(loc.href).hostname : '';
        } catch (e) {
            return '';
        }
    })();

    const hasOwn = (object, key) => reflectApply(hasOwnProperty, object, [key]);
    const indexOf = (text, search) => reflectApply(stringIndexOf, text, [search]);
    const slice = (text, start, end) => reflectApply(stringSlice, text, [start, end]);
    const trim = (text) => reflectApply(stringTrim, text, []);
    const lower = (text) => reflectApply(stringToLowerCase, text, []);
    const matches = (regex, text) => reflectApply(regexpExec, regex, [text]) !== null;
    /** list.indexOf(value) !== -1, without Array.prototype. */
    function contains(list, value) {
        for (let i = 0; i < list.length; i++) if (list[i] === value) return true;
        return false;
    }

    /** CustomEvent `detail` through the captured getter. */
    function eventDetail(event) {
        return customEventDetail ? reflectApply(customEventDetail, event, []) : event && event.detail;
    }

    /** Dispatch a CustomEvent on the document with the captured built-ins. */
    function emit(type, detail) {
        const event = detail === undefined
            ? new NativeCustomEvent(type)
            : new NativeCustomEvent(type, { __proto__: null, detail });
        return reflectApply(eventDispatch, document, [event]);
    }

    // The iterator a copied rule list carries: `for...of` over it then reads
    // only own properties (Array.prototype[Symbol.iterator] and the array
    // iterator's next() are page-replaceable).
    function ownValues() {
        const list = this;
        let index = 0;
        const iterator = objectCreate(null);
        iterator.next = function next() {
            const step = objectCreate(null);
            step.done = index >= list.length;
            step.value = step.done ? undefined : list[index++];
            return step;
        };
        return iterator;
    }

    const MAX_COPY_DEPTH = 100;

    /**
     * A deep copy made of null-prototype objects and arrays, so a property
     * a rule lacks reads as undefined without consulting Object.prototype.
     * Only own enumerable properties are read from the source, and nothing
     * is assigned until the copy's prototype is null (an assignment would
     * otherwise run a setter the page put on Object.prototype).
     * `iterable`: arrays get an own iterator (ownValues).
     */
    function toNullProto(value, iterable, depth) {
        if (value === null || typeof value !== 'object') return value;
        const level = depth || 0;
        if (level > MAX_COPY_DEPTH) return null;
        if (isArray(value)) {
            const out = [];
            setPrototypeOf(out, null);
            for (let i = 0; i < value.length; i++) {
                out[i] = hasOwn(value, i) ? toNullProto(value[i], iterable, level + 1) : undefined;
            }
            if (iterable) defineProperty(out, SymbolIterator, { __proto__: null, value: ownValues });
            return out;
        }
        const out = objectCreate(null);
        const keys = objectKeys(value);
        for (let i = 0; i < keys.length; i++) out[keys[i]] = toNullProto(value[keys[i]], iterable, level + 1);
        return out;
    }

    function ownValue(object, key) {
        return object && typeof object === 'object' && hasOwn(object, key) ? object[key] : undefined;
    }

    // PER-43: an own property defined on the instance. Plain assignment
    // (`xhr.open = fn`) silently does nothing once a page has frozen
    // XMLHttpRequest.prototype — an inherited read-only property blocks the
    // assignment — so every override was skipped and nothing was mocked.
    function defineOwn(target, name, value) {
        if (typeof value === 'function') maskNative(value, name);
        defineProperty(target, name, { __proto__: null, value, writable: true, enumerable: false, configurable: true });
    }

    // SWS-6: no window flag. A page can read `window.__SPLICETAP_INITIALIZED__`
    // (or any property this file leaves on a shared object) to detect the
    // extension. Chrome injects the main-world bundle once per frame, so a
    // second load in one realm does not happen in practice; the one guard
    // that remains is the registry below, a binding in this scope.

    // SWS-6: the functions this file installs read as native from
    // Function.prototype.toString (`function fetch() { [native code] }`).
    // The registry is a WeakMap in this closure; the replacement toString is
    // itself registered, so asking it about itself reads native too.
    const functionToString = Function.prototype.toString;
    const nativeSources = new NativeWeakMap();
    function maskNative(fn, name) {
        try {
            reflectApply(weakMapSet, nativeSources, [fn, 'function ' + (name === undefined ? fn.name : name) + '() { [native code] }']);
        } catch (e) { /* leave it */ }
        return fn;
    }

    // RA-6: the registry is per realm, and every frame has its own copy of
    // this file. A frame's toString asked about another frame's wrapper
    // (`frame.contentWindow.Function.prototype.toString.call(top.fetch)`)
    // found nothing in its registry and printed the source. Every realm's
    // copy has the same source text, so a function from another realm whose
    // source is part of this file's own is one of ours, and reads native.
    // Same-realm functions are only ever judged by the registry (this realm's
    // own functions are all registered), so a page's own functions cost one
    // prototype comparison. What stays out of reach: a realm this file never
    // ran in — a same-origin document Chrome injects no content script into
    // (for instance a frame or popup whose URL no manifest pattern matches)
    // — keeps its untouched toString and can still print a wrapper's source.
    const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
    const thisRealmFunctionProtos = [Function.prototype];
    try {
        thisRealmFunctionProtos[1] = getPrototypeOf(async function () { /* probe */ });
        thisRealmFunctionProtos[2] = getPrototypeOf(function* () { /* probe */ });
        thisRealmFunctionProtos[3] = getPrototypeOf(async function* () { /* probe */ });
    } catch (e) { /* older engine: plain functions only */ }
    const foreignVerdicts = new NativeWeakMap();
    let ownSource = null;
    const MIN_OWN_SOURCE = 24;
    function maskedForeign(fn, source) {
        // Native, bound and proxied functions already read as native.
        const length = source.length;
        if (length < MIN_OWN_SOURCE || indexOf(source, '[native code]') !== -1) return source;
        // Not a proxy (that reads as native), so this runs no page code.
        if (contains(thisRealmFunctionProtos, getPrototypeOf(fn))) return source;
        const known = reflectApply(weakMapGet, foreignVerdicts, [fn]);
        if (known !== undefined) return known === '' ? source : known;
        if (ownSource === null) {
            try { ownSource = reflectApply(functionToString, spliceTapInterceptor, []); } catch (e) { ownSource = ''; }
        }
        let verdict = '';
        if (indexOf(ownSource, source) !== -1) {
            const named = reflectApply(objectGetOwnPropertyDescriptor, null, [fn, 'name']);
            const name = named && typeof named.value === 'string' ? named.value : '';
            verdict = 'function ' + name + '() { [native code] }';
        }
        try { reflectApply(weakMapSet, foreignVerdicts, [fn, verdict]); } catch (e) { /* leave it */ }
        return verdict === '' ? source : verdict;
    }

    // Method syntax: like the native one, it has no `prototype` and cannot
    // be constructed (a plain function expression would give both away).
    const maskedToString = ({
        toString() {
            const masked = reflectApply(weakMapGet, nativeSources, [this]);
            if (masked !== undefined) return masked;
            const source = reflectApply(functionToString, this, []);
            return maskedForeign(this, source);
        }
    }).toString;
    maskNative(maskedToString);
    try {
        defineProperty(Function.prototype, 'toString', {
            __proto__: null, value: maskedToString, writable: true, enumerable: false, configurable: true
        });
    } catch (e) { /* a frozen Function.prototype: functions keep their source */ }

    // SEC-2: these were fixed, guessable names. Because a MAIN-world script
    // shares the page's realm, ANY page script — or any third-party iframe on
    // the page — could simply
    //     document.addEventListener('__splicetap_sync_state__', e => exfil(e.detail))
    // and receive the user's entire rule set on every sync: mock bodies,
    // redirect destinations, and the URL patterns of internal endpoints. It
    // could equally dispatch a forged event to disable interception for itself
    // while the popup still showed the rules as active.
    //
    // The channel is now keyed by a per-frame random nonce handed over in a
    // single bootstrap event. Content scripts run at document_start, before any
    // page script executes, so the page cannot have a listener registered in
    // time to observe the handover, and cannot guess the nonce afterwards.
    //
    // Honest limitation: this is not airtight against a same-realm adversary —
    // sharing a realm is inherent to MAIN-world injection, and a sufficiently
    // determined script could still tamper with globals. It removes the
    // trivial, zero-effort eavesdropping and forgery the fixed names allowed.
    const BOOTSTRAP_EVENT = '__splicetap_bootstrap__';
    let SYNC_STATE_EVENT = null;
    let LOG_INTERCEPTION_EVENT = null;
    let CAPTURE_EVENT = null;
    let PING_EVENT = null;
    let DEACTIVATE_EVENT = null;
    let QUERY_EVENT = null;  // SWS-1: "which rule decides this request?"
    let ANSWER_EVENT = null; // SWS-1: the relay's synchronous answer
    let ASK_EVENT = null;    // what the relay has to fetch or wait for: a file, a linked server, a held call
    let REPLY_EVENT = null;

    // PER-32: set once the relay reports that its extension is gone (reloaded,
    // updated or removed). Sticky: nothing can bring this frame's relay back.
    let orphaned = false;

    // Store originals
    const originalFetch = window.fetch;
    const originalXHR = window.XMLHttpRequest;
    let spliceTapFetch = null; // the wrapper installed as window.fetch

    // State
    let tmState = {
        active: true,
        // SWS-1: whether the relay holds any enabled interceptor rule. The
        // rules themselves stay in the relay; see askRelay().
        hasRules: false,
        settings: {},
        // Derived flags, recomputed whenever rules are synced (perf: avoid
        // rescanning/reallocating on every single request — P-1/P-3/P-10/P-16).
        _anyRuleUsesHeaders: false,
        _anyRuleUsesGraphQL: false,
        _hasRedirectRules: false,
        _hasRequestBodyRules: false, // F3
        _anyRuleUsesPayload: false, // B2-F7
        // Calls may have to be taken over from their start (held calls, code
        // that rewrites requests).
        _whole: false,
        // Someone is looking (a call list, a recording, a watch): each call is
        // told to the relay, bodies up to this many bytes. 0: nobody is.
        _observe: 0
    };

    // EARLY: until this realm has applied its first state, an async fetch,
    // an async XHR send() and an EventSource construction wait for it — or
    // for EARLY_HOLD_MS, whichever comes first — and are then matched
    // against whatever state is present (none: they pass through). A page's
    // inline <head> script runs before the relay's getRules round trip
    // returns, so its first calls used to pass through unmocked. Once the
    // first state is applied nothing is ever held again.
    const EARLY_HOLD_MS = 300;
    let stateApplied = false;
    let stateWaiters = [];

    function markStateApplied() {
        if (stateApplied) return;
        stateApplied = true;
        releaseHolds();
    }

    function releaseHolds() {
        const waiters = stateWaiters;
        stateWaiters = [];
        for (let i = 0; i < waiters.length; i++) waiters[i]();
    }

    // RA-1: a frame removed from its page (the "clean realm" pattern: a
    // throw-away about:blank iframe whose fetch or XMLHttpRequest a library
    // keeps) never gets a first state — its relay went with it — and its
    // timers never fire, EARLY_HOLD_MS's included, so a call made through it
    // waited forever. A call from such a realm is not held: it goes straight
    // to the native function (fetch bound to the parent resolves; XHR throws
    // that the document is detached, as without SpliceTap). A removed frame's
    // document has no window any more; pagehide (fired in the frame as it is
    // removed, and on every navigation away) releases what is already held.
    const documentDefaultView = (() => {
        try {
            // Off globalThis: eslint's browser globals do not list Document.
            const descriptor = Object.getOwnPropertyDescriptor(globalThis.Document.prototype, 'defaultView');
            return descriptor && typeof descriptor.get === 'function' ? descriptor.get : null;
        } catch (e) {
            return null;
        }
    })();
    let pageHidden = false;

    function realmDetached() {
        if (!documentDefaultView) return false;
        try {
            return reflectApply(documentDefaultView, document, []) === null;
        } catch (e) {
            return false;
        }
    }

    /** RA-1: may a call made now wait for the first state? */
    function mayHold() {
        return !pageHidden && !realmDetached();
    }

    try {
        const windowAddListener = typeof window.addEventListener === 'function' ? window.addEventListener : null;
        if (windowAddListener) {
            reflectApply(windowAddListener, window, ['pagehide', (event) => {
                if (event && event.persisted === true) return; // into the back/forward cache: it comes back
                pageHidden = true;
                releaseHolds();
            }, { __proto__: null, capture: true }]);
        }
    } catch (e) { /* no window events: nothing to release */ }

    // RA-1: the hold's timer, as this realm had it before any page script.
    const holdTimeout = typeof setTimeout === 'function' ? setTimeout : null;
    const holdClearTimeout = typeof clearTimeout === 'function' ? clearTimeout : null;

    /**
     * EARLY: resolves when the first state is applied or EARLY_HOLD_MS pass;
     * rejects with an AbortError if `signal` aborts first.
     */
    function holdForState(signal) {
        return new Promise((resolve, reject) => {
            if (stateApplied) {
                resolve();
                return;
            }
            if (signal && signal.aborted) {
                reject(abortError(signal));
                return;
            }
            let settled = false;
            let timer = null;
            const stopTimer = () => { if (timer !== null && holdClearTimeout) holdClearTimeout(timer); };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                stopTimer();
                reject(abortError(signal));
            };
            const finish = () => {
                if (settled) return;
                settled = true;
                stopTimer();
                if (signal) signal.removeEventListener('abort', onAbort);
                resolve();
            };
            if (holdTimeout && siteMark !== 'wait') timer = holdTimeout(finish, EARLY_HOLD_MS);
            stateWaiters[stateWaiters.length] = finish;
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    // PER-66: call counts for rules with a call filter are kept by the relay's
    // oracle (src/rule-oracle.js), which resets them when the rule set changes.

    // Helper: Logging with debug mode check
    function log(msg, ...args) {
        if (tmState.settings?.debugMode) {
            reflectApply(consoleLog, console, [`%c[SpliceTap] ${msg}`, 'color: #2563eb; font-weight: bold;', ...args]);
        }
    }

    // Capture mode: record real responses so a rule can be built from one,
    // instead of hand-writing a mock body from scratch. It has
    // no rule dependency — the whole point is to use it BEFORE any rule exists —
    // so it has to gate the zero-rule early-outs too.
    //
    // Off by default and explicitly armed by the user. While disarmed this is a
    // single property read and nothing else on the request path changes.
    function isCaptureArmed() {
        return !!(tmState.settings && tmState.settings.captureArmed);
    }

    // Response bodies are the one thing this extension otherwise never touches
    // at rest, so capture is deliberately bounded: only bodies that look like
    // text/JSON, only up to this size, and only while armed.
    const CAPTURE_MAX_BODY = 100 * 1024;
    const CAPTURE_TEXTUAL = /^(application\/(json|.*\+json|xml|javascript|x-www-form-urlencoded)|text\/)/i;

    /** A body's text, or null once it passes `limit` bytes (the rest is left unread). */
    async function readCapped(body, limit) {
        if (!body) return '';
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let bytes = 0;
        let text = '';
        for (;;) {
            const step = await reader.read();
            if (step.done) break;
            bytes += step.value.byteLength;
            if (bytes > limit) {
                reader.cancel().catch(() => {});
                return null;
            }
            text += decoder.decode(step.value, { stream: true });
        }
        return text + decoder.decode();
    }

    function emitCapture(entry) {
        if (!CAPTURE_EVENT) return;
        emit(CAPTURE_EVENT, entry);
    }

    /**
     * Record a passed-through response without altering it.
     *
     * Takes a clone so the page still gets an unread body — reading the real
     * one would consume the stream and break the very request we are observing.
     */
    async function captureFetchResponse(response, url, method) {
        try {
            const contentType = response.headers.get('content-type') || '';
            if (!CAPTURE_TEXTUAL.test(contentType)) return;
            // PER-18: an event stream is never complete, so it is not a
            // response a rule can be built from.
            if (mimeEssence(contentType) === 'text/event-stream') return;
            if (Number(response.headers.get('content-length')) > CAPTURE_MAX_BODY) return;

            // PER-18: read at most the cap, then stop. clone().text() read
            // the whole body first, so an endless text stream was buffered
            // without bound while capture was armed.
            const text = await readCapped(response.clone().body, CAPTURE_MAX_BODY);
            if (text === null) return;

            const headers = {};
            response.headers.forEach((v, k) => { headers[k] = v; });

            emitCapture({
                ts: Date.now(),
                url: sanitizeUrlForLog(url),
                method,
                status: response.status,
                statusText: response.statusText,
                contentType,
                headers,
                body: text
            });
        } catch (e) {
            // Capture is best-effort and must never affect the real request.
        }
    }

    // Guard: the shared UMD modules must be present (loaded earlier in the
    // manifest's MAIN-world content_scripts array). If they're missing, log
    // once and leave fetch/XHR unpatched rather than throwing.
    const spliceTapGlobalsReady = !!(
        typeof processDynamicResponse === 'function' &&
        typeof jsonMergePatch === 'function' &&
        typeof jsonMergePatchText === 'function'
    );

    if (!spliceTapGlobalsReady) {
        console.error(
            '[SpliceTap] Required globals (SpliceTapPlaceholders / SpliceTapPatch) were not found. ' +
            'fetch/XHR interception is disabled for this page load.'
        );
    }

    // Helper: report an applied rule to content.js -> background (1.5 step 1)
    // `outcome` (optional, contract A — PER-54 / PER-56): what happened to
    // the request in the end. `elapsedMs` from the page's call, `finalStatus`
    // (a number, or 'failed') the page finally received, `redirectedTo`
    // (redacted like the URL) and a short human-readable `note`.
    function logInterception(rule, url, method, status, outcome) {
        // Null until the bootstrap handshake completes. Dispatching on a null
        // name would throw inside the interception path and break the request.
        if (!LOG_INTERCEPTION_EVENT) return;
        const detail = {
            ts: Date.now(),
            url: sanitizeUrlForLog(url),
            method,
            ruleId: rule.id,
            ruleName: rule.name,
            ruleType: rule.type || 'mock',
            status,
            ...(outcome ? outcomeFields(outcome) : null)
        };
        // Feature 9: which of the rule's answers it was.
        if (typeof rule.answerName === 'string') detail.note = slice(`Answer "${rule.answerName}"` + (detail.note ? '. ' + detail.note : ''), 0, LOG_NOTE_MAX);
        // PER-54, feature 14: a shaken call, a recorded answer and a refusal
        // belong to no rule of the person's.
        if (rule.shaky !== undefined || rule.played !== undefined || rule.refused === true) {
            detail.kind = rule.shaky !== undefined ? 'chaos' : 'recording';
            detail.ruleId = null;
            if (rule.shaky !== undefined && !(status > 0)) detail.status = 'failed';
        }
        emit(LOG_INTERCEPTION_EVENT, detail);
    }

    const LOG_NOTE_MAX = 200;
    const MAX_REDIRECTED_TO_LENGTH = 2048;

    // Collected in a null-prototype object and spread into the entry (a
    // literal defines its properties; assigning them could run a setter a
    // page put on Object.prototype — contract B).
    function outcomeFields(outcome) {
        const fields = objectCreate(null);
        if (typeof outcome.startedAt === 'number') {
            fields.elapsedMs = Math.max(0, Math.round(Date.now() - outcome.startedAt));
        }
        if (outcome.finalStatus !== undefined) fields.finalStatus = outcome.finalStatus;
        if (typeof outcome.redirectedTo === 'string') {
            fields.redirectedTo = slice(sanitizeUrlForLog(outcome.redirectedTo), 0, MAX_REDIRECTED_TO_LENGTH);
        }
        if (typeof outcome.note === 'string') fields.note = slice(outcome.note, 0, LOG_NOTE_MAX);
        return fields;
    }

    /**
     * PER-56: delay and redirect rules are logged when the real response
     * settles, with the status the page received, instead of at decision
     * time as "pending" (delay) or a red "302" (a redirect that worked).
     */
    function logWhenSettled(promise, rule, url, method, outcome) {
        return promise.then((response) => {
            logInterception(rule, url, method, response.status, { __proto__: null, finalStatus: response.status, ...outcome });
            return response;
        }, (error) => {
            logInterception(rule, url, method, null, { __proto__: null, finalStatus: 'failed', ...outcome });
            throw error;
        });
    }

    /**
     * PER-19: why jsonMergePatch would leave `target` as it is, or null when
     * the patch applies. Patching an array-root response with {} used to
     * serve {} instead of the real data.
     */
    function patchSkipReason(target, patch) {
        if (!isPatchApplicable || isPatchApplicable(target, patch)) return null;
        if (patch !== null && typeof patch === 'object' && !isArray(patch) && objectKeys(patch).length === 0) {
            return 'Patch skipped — the patch is empty';
        }
        const kind = isArray(target) ? 'array' : (target === null ? 'null' : typeof target);
        return `Patch skipped — response is not a JSON object (${kind})`;
    }

    const PATCH_NOT_JSON_NOTE = 'Patch skipped — response body is not valid JSON';

    // Helper: redact obviously-sensitive values and cap length before a URL
    // is persisted into the interception log or a capture (S-8). Best-effort:
    // if the URL can't be parsed, log it as-is rather than throwing.
    //
    // PER-4: this redacted only a fixed list of exact names, so session_id,
    // JSESSIONID, id_token, refresh_token, access-token, code, client_secret,
    // jwt, X-Amz-Signature, sig, user[token], an #access_token= fragment and
    // a /reset/<token> path all reached the log and captures. A query or
    // fragment key is now sensitive when its name CONTAINS any of these, in
    // any letter case and with any separator; that redacts some harmless
    // keys too (author, keyword), which only costs a value in the log.
    const SENSITIVE_KEY_PARTS = [
        'token', 'secret', 'session', 'sid', 'sig', 'signature', 'auth', 'key', 'password',
        'passwd', 'pwd', 'code', 'jwt', 'credential', 'nonce', 'otp'
    ];
    const REDACTED = '[redacted]';
    // A path segment that looks like a token: 24+ URL-safe characters with
    // both letters and digits (opaque ids, signed links), or a JWT.
    const TOKEN_SEGMENT = /^[A-Za-z0-9_-]{24,}$/;
    const JWT_SEGMENT = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/;
    const MAX_LOGGED_URL_LENGTH = 2000;

    function isSensitiveKey(name) {
        const lower = String(name).toLowerCase();
        for (let i = 0; i < SENSITIVE_KEY_PARTS.length; i++) {
            if (lower.indexOf(SENSITIVE_KEY_PARTS[i]) !== -1) return true;
        }
        return false;
    }

    function looksLikeToken(segment) {
        if (JWT_SEGMENT.test(segment)) return true;
        return TOKEN_SEGMENT.test(segment) && /[A-Za-z]/.test(segment) && /[0-9]/.test(segment);
    }

    /** Redact sensitive keys in place; true when anything changed. */
    function redactParams(params) {
        const keys = [];
        params.forEach((value, key) => { keys.push(key); });
        let changed = false;
        for (let i = 0; i < keys.length; i++) {
            if (isSensitiveKey(keys[i])) {
                params.set(keys[i], REDACTED);
                changed = true;
            }
        }
        return changed;
    }

    // '#a=b&c=d' (an OAuth implicit-flow fragment) or '#/route?a=b'.
    function redactFragment(hash) {
        const fragment = hash.slice(1);
        if (fragment.indexOf('=') === -1) return hash;
        const query = fragment.indexOf('?');
        const prefix = query === -1 ? '' : fragment.slice(0, query + 1);
        const params = new URLSearchParams(query === -1 ? fragment : fragment.slice(query + 1));
        return redactParams(params) ? '#' + prefix + params.toString() : hash;
    }

    // Token-shaped segments, and ;name=value path parameters (;jsessionid=…).
    function redactPath(pathname) {
        const segments = pathname.split('/');
        let changed = false;
        for (let i = 0; i < segments.length; i++) {
            const parts = segments[i].split(';');
            let decoded = parts[0];
            try { decoded = decodeURIComponent(parts[0]); } catch (e) { /* keep it encoded */ }
            if (looksLikeToken(decoded)) {
                parts[0] = REDACTED;
                changed = true;
            }
            for (let j = 1; j < parts.length; j++) {
                const eq = parts[j].indexOf('=');
                if (eq > 0 && isSensitiveKey(parts[j].slice(0, eq))) {
                    parts[j] = parts[j].slice(0, eq + 1) + REDACTED;
                    changed = true;
                }
            }
            segments[i] = parts.join(';');
        }
        return changed ? segments.join('/') : pathname;
    }

    function sanitizeUrlForLog(rawUrl) {
        let safeUrl = rawUrl;
        try {
            const parsed = new NativeURL(rawUrl, baseUrl());
            redactParams(parsed.searchParams);
            if (parsed.hash) parsed.hash = redactFragment(parsed.hash);
            if (/^https?:$/.test(parsed.protocol)) {
                const path = redactPath(parsed.pathname);
                if (path !== parsed.pathname) parsed.pathname = path;
            }
            // Always the absolute URL. A page calling fetch('/api/x') used to
            // be logged — and captured — as the bare relative path, so the
            // DevTools log lost the origin, and a rule built from a capture
            // took the raw path as its pattern: including the query string,
            // and for a path like '/api/' a pattern the matcher reads as the
            // regex /api/, matching every URL that contains "api".
            safeUrl = parsed.href;
        } catch (e) {
            safeUrl = rawUrl;
        }
        if (typeof safeUrl === 'string' && safeUrl.length > MAX_LOGGED_URL_LENGTH) {
            safeUrl = safeUrl.slice(0, MAX_LOGGED_URL_LENGTH) + '…[truncated]';
        }
        return safeUrl;
    }

    // PER-8 / PER-20: the base a relative request URL resolves against — the
    // document's base URL, as fetch and XHR use. It equals location.href on an
    // ordinary page, and in an about:blank or srcdoc frame it is the creator's
    // URL, where location.href ('about:blank') cannot resolve anything.
    function baseUrl() {
        return document.baseURI || window.location.href;
    }

    // PER-8: rules see the absolute URL, like DNR-backed rules and the
    // browser's own network log. Unparseable input is returned unchanged.
    function resolveUrl(raw) {
        try {
            return new NativeURL(raw, baseUrl()).href;
        } catch (e) {
            return raw;
        }
    }

    /**
     * PER-8: the first rule matching the request's absolute URL — or, so
     * patterns written against the relative form ('/api/x*', /^\/api\//) keep
     * working, the URL as the page wrote it. Matching only the raw string made
     * a host-scoped or full-URL pattern miss every relative call, which is
     * how most single-page apps call their own API.
     *
     * One scan, in which a rule matches if either URL form does, keeps
     * findMatchingRule's first-match order exactly. (B2-F7: this was two
     * scans, one per form, merged by list position. Equivalent, but a rule's
     * call counter, PER-66, must see each call once.)
     *
     * `pass` (optional) is 'requestBody' for the F3 pass.
     *
     * PER-66: `counted` makes this scan the call's deciding one, which
     * counts the call for every call-filtered rule it reaches. Each request
     * has exactly one deciding scan per pass; XHR open()'s look-ahead is not
     * one.
     *
     * SWS-1: the scan runs in the relay (src/rule-oracle.js), which alone
     * holds the rules; this realm receives the one rule that decides the
     * request, copied into null-prototype objects (Contract B).
     */
    function findRule(request, rawUrl, pass, counted) {
        const query = matchRequest(request, rawUrl);
        if (request.whole === true) query.whole = true; // a batch that cannot be split
        query.kind = pass === 'requestBody' ? 'requestBody' : 'match';
        query.counted = counted === true;
        const rule = askRelay(query);
        return rule && typeof rule === 'object' ? toNullProto(rule, true) : null;
    }

    // Contract B: the request record the matcher reads, with no prototype.
    // B2-F7: with the frame's host, and fetch/XHR as the resource type.
    function matchRequest(request, rawUrl) {
        const record = objectCreate(null);
        record.url = request.url;
        record.altUrl = rawUrl;
        record.method = request.method;
        record.headers = request.headers;
        record.bodyText = request.bodyText;
        record.pageHost = PAGE_HOST;
        record.resourceType = 'fetch-xhr';
        return record;
    }

    // SWS-1: one synchronous round trip to the relay. dispatchEvent runs every
    // listener before it returns, across worlds, so the relay's answer event
    // has been handled by the time emit() returns. Only an answer carrying
    // this query's sequence number, arriving while it is outstanding, counts.
    let querySeq = 0;
    let pendingSeq = -1;
    let pendingAnswer = null;

    function onAnswer(event) {
        const detail = eventDetail(event);
        if (pendingSeq < 0 || ownValue(detail, 'seq') !== pendingSeq) return;
        pendingAnswer = ownValue(detail, 'result');
        pendingSeq = -1;
    }

    function askRelay(query) {
        if (!QUERY_EVENT || orphaned) return null;
        querySeq++;
        query.seq = querySeq;
        pendingSeq = querySeq;
        pendingAnswer = null;
        emit(QUERY_EVENT, query);
        const answer = pendingSeq === -1 ? pendingAnswer : null;
        pendingSeq = -1;
        pendingAnswer = null;
        return answer === undefined ? null : answer;
    }

    // Asked of the relay and answered later. `kind`: 'body' (a stored file's
    // bytes), 'link' (a call SpliceTap's own worker makes) or 'hold'. Resolves
    // null when there is no relay any more; rejects when the page gives up.
    const asks = new NativeMap();
    let askSeq = 0;

    function onReply(event) {
        const detail = eventDetail(event);
        const id = ownValue(detail, 'id');
        const done = reflectApply(mapGet, asks, [id]);
        if (typeof done !== 'function') return;
        reflectApply(mapDelete, asks, [id]);
        done(ownValue(detail, 'result'));
    }

    function askLater(kind, payload, signal) {
        return new Promise((resolve, reject) => {
            if (!ASK_EVENT || orphaned) {
                resolve(null);
                return;
            }
            const id = ++askSeq;
            const onAbort = () => {
                reflectApply(mapDelete, asks, [id]);
                emit(ASK_EVENT, { __proto__: null, id, kind: 'cancel' });
                reject(abortError(signal));
            };
            reflectApply(mapSet, asks, [id, (result) => {
                if (signal) signal.removeEventListener('abort', onAbort);
                resolve(replyValue(result));
            }]);
            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            }
            emit(ASK_EVENT, { __proto__: null, id, kind, payload });
        });
    }

    /** A reply without prototypes; its bytes stay as they are. */
    function replyValue(result) {
        if (result === null || typeof result !== 'object') return null;
        const out = objectCreate(null);
        const keys = objectKeys(result);
        for (let i = 0; i < keys.length; i++) {
            const value = result[keys[i]];
            out[keys[i]] = value instanceof NativeArrayBuffer ? value : toNullProto(value, true);
        }
        return out;
    }

    /** Said to the relay, with nothing expected back. */
    function tellRelay(kind, payload) {
        if (ASK_EVENT && !orphaned) emit(ASK_EVENT, { __proto__: null, id: 0, kind, payload });
    }

    // --- The page's errors, for a bug report and a page check (23, 27) ------------
    // Chrome gives an uncaught error to listeners of the world it was thrown in
    // and to no other, so the relay cannot hear one: it is told from here, and
    // only while someone looks. Errors before the first state wait for it.
    let errorsWaiting = [];
    function onPageError(event) {
        try {
            const looking = tmState._observe > 0;
            if (orphaned || (stateApplied && !looking)) return;
            const reason = event.reason;
            const thrown = event.error || (reason && typeof reason === 'object' ? reason : null);
            const one = objectCreate(null);
            one.at = Date.now();
            one.message = slice(`${event.message || (reason && reason.message) || reason || 'Error'}`, 0, 1000);
            one.source = event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : '';
            one.stack = slice(`${(thrown && thrown.stack) || ''}`, 0, 4000);
            if (stateApplied) tellRelay('error', one);
            else if (errorsWaiting.length < 20) errorsWaiting[errorsWaiting.length] = one;
        } catch (e) { /* an error that cannot be read is left out */ }
    }
    function tellErrors() {
        const waiting = errorsWaiting;
        errorsWaiting = [];
        if (tmState._observe > 0) for (let i = 0; i < waiting.length; i++) tellRelay('error', waiting[i]);
    }
    try {
        for (const type of ['error', 'unhandledrejection']) window.addEventListener(type, onPageError);
    } catch (e) { /* no window events here */ }

    // --- Seeing calls (features 2, 4, 20, 24, 27) --------------------------------

    let DO_EVENT = null;
    // Every fetch and XHR call this page made: "3 of 24 calls were not real".
    let callsMade = 0;
    let seenSeq = 0;
    const NOT_TEXT = /^(?:image|audio|video|font)\//;
    const ENDLESS = /^(?:text\/event-stream|application\/x-ndjson)/i;

    function splitText(text, mark) {
        const out = [];
        let rest = text;
        for (let at = indexOf(rest, mark); at !== -1; at = indexOf(rest, mark)) {
            out[out.length] = slice(rest, 0, at);
            rest = slice(rest, at + mark.length);
        }
        out[out.length] = rest;
        return out;
    }

    function beginSeen(kind) {
        const seen = objectCreate(null);
        seen.id = ++seenSeq;
        seen.kind = kind;
        seen.at = Date.now();
        seen.waits = [];
        return seen;
    }

    /** The request as the page made it. */
    function seenRequest(seen, url, method, headers, bodyText, body) {
        const out = objectCreate(null);
        out.id = seen.id;
        out.kind = seen.kind;
        out.at = seen.at;
        out.url = url;
        out.method = method;
        out.headers = objectAssign({}, headers);
        const text = typeof bodyText === 'string' ? bodyText : null;
        out.body = text !== null && text.length <= tmState._observe ? text : null;
        if (out.body === null && body !== null && body !== undefined) {
            out.bodyNote = text !== null ? 'Too large to keep' : (NativeFormData && body instanceof NativeFormData ? 'A form with files' : 'Not text');
        }
        tellRelay('seen', out);
    }

    /** src/pipeline.js: this rule decided, or worked with the one that did. */
    function seenRule(seen, rule, notes, main) {
        const one = objectCreate(null);
        one.id = rule.id;
        one.name = `${rule.name}`;
        one.type = rule.type || 'mock';
        if (typeof rule.answerName === 'string') one.answer = rule.answerName;
        if (rule.now === true) one.now = true;
        if (rule.shaky !== undefined) one.by = 'shaky';
        else if (rule.played !== undefined) one.by = 'recording';
        else if (rule.refused === true) one.by = 'refused';
        if (main) {
            seen.rule = one;
            if (typeof notes === 'string') seen.note = seen.note && notes ? `${notes}. ${seen.note}` : notes || seen.note;
        } else {
            seen.with = seen.with || [];
            seen.with[seen.with.length] = one;
        }
    }

    /** The bytes of a clone, as { text } or { bytes }, or { more: true } past the limit. */
    async function bodyOf(response, contentType, seen) {
        const out = objectCreate(null);
        if (!response.body) return objectAssign(out, { text: '' });
        const reader = response.body.getReader();
        const parts = [];
        const limit = tmState._observe;
        const endless = matches(ENDLESS, contentType);
        const pieces = endless ? [] : null;
        let size = 0;
        let last = Date.now();
        let told = last;
        try {
            for (;;) {
                const step = await reader.read();
                if (step.done) break;
                size += step.value.byteLength;
                if (size > limit) {
                    reader.cancel().then(undefined, () => {});
                    out.more = true;
                    if (!pieces) return out;
                    break;
                }
                if (!pieces) {
                    parts[parts.length] = step.value;
                    continue;
                }
                const now = Date.now();
                pieces[pieces.length] = { __proto__: null, wait: now - last, text: decodeUtf8(step.value) || '' };
                last = now;
                if (now - told > 1000) {
                    told = now;
                    tellRelay('seen', { __proto__: null, id: seen.id, pieces: slicePieces(pieces) });
                }
            }
        } catch (error) {
            out.broke = true; // the connection was lost half way
        }
        if (pieces) {
            out.pieces = pieces;
            return out;
        }
        const whole = new NativeUint8Array(size);
        let at = 0;
        for (let i = 0; i < parts.length; i++) {
            whole.set(parts[i], at);
            at += parts[i].byteLength;
        }
        const text = matches(NOT_TEXT, contentType) ? null : decodeUtf8(whole);
        if (text !== null) out.text = text;
        else out.bytes = whole.buffer;
        return out;
    }
    const slicePieces = (pieces) => {
        const out = [];
        for (let i = 0; i < pieces.length; i++) out[i] = pieces[i];
        return out;
    };

    /** The real answer a rule is about to change. */
    function seenReal(seen, response) {
        const copy = response.clone();
        const type = copy.headers.get('content-type') || '';
        seen.waits[seen.waits.length] = bodyOf(copy, type, seen).then((body) => {
            seen.real = objectAssign(objectCreate(null), { status: response.status, headers: objectAssign({}, plainHeaders(response.headers)) }, body);
        }, () => {});
    }

    function finishSeen(seen, fields) {
        const out = objectAssign(objectCreate(null), fields);
        out.id = seen.id;
        out.done = true;
        out.ms = seen.ms === undefined ? Date.now() - seen.at : seen.ms;
        for (const key of ['rule', 'with', 'note', 'left', 'to', 'sent', 'real', 'held', 'credentials']) if (seen[key] !== undefined) out[key] = seen[key];
        tellRelay('seen', out);
    }

    /** What the page's fetch got. */
    async function seenResponse(seen, response) {
        seen.ms = Date.now() - seen.at;
        const fields = objectCreate(null);
        try {
            const copy = response.clone();
            // The page first: its answer is with it before this one is read.
            await new Promise((resolve) => { holdTimeout(resolve, 0); });
            fields.status = copy.status;
            fields.statusText = copy.statusText;
            fields.type = copy.type;
            fields.headers = objectAssign({}, plainHeaders(copy.headers));
            const type = copy.headers.get('content-type') || '';
            objectAssign(fields, await bodyOf(copy, type, seen));
            for (let i = 0; i < seen.waits.length; i++) await seen.waits[i];
        } catch (error) { /* told without its body */ }
        finishSeen(seen, fields);
    }

    async function seenFailure(seen, error) {
        seen.ms = Date.now() - seen.at;
        for (let i = 0; i < seen.waits.length; i++) await seen.waits[i];
        finishSeen(seen, { __proto__: null, status: 0, failed: error && error.name === 'AbortError' ? 'The page gave up' : seen.why || 'No answer' });
    }

    /** A finished XHR, read through the object the page reads. */
    async function seenXhr(seen, xhr, how) {
        seen.ms = Date.now() - seen.at;
        const fields = objectCreate(null);
        try {
            fields.status = xhr.status;
            fields.statusText = xhr.statusText;
            if (how !== 'load') fields.failed = how === 'abort' ? 'The page gave up' : (how === 'timeout' ? 'Timed out' : seen.why || 'No answer');
            const headers = {};
            const lines = splitText(xhr.getAllResponseHeaders() || '', '\n');
            for (let i = 0; i < lines.length; i++) {
                const at = indexOf(lines[i], ':');
                if (at > 0) headers[lower(trimHttpWhitespace(slice(lines[i], 0, at)))] = trimHttpWhitespace(slice(lines[i], at + 1));
            }
            fields.headers = headers;
            const type = xhr.responseType;
            let got = type === '' || type === 'text' ? xhr.responseText : xhr.response;
            if (type === 'json') {
                got = got === null ? '' : jsonStringify(got);
                fields.rebuilt = true; // its text is gone: the same values, perhaps not the same spacing
            } else if (type === 'document') {
                got = null;
                fields.more = true;
            } else if (got && typeof got === 'object' && typeof got.arrayBuffer === 'function') {
                got = await got.arrayBuffer();
            }
            if (typeof got === 'string') {
                if (got.length > tmState._observe) fields.more = true;
                else fields.text = got;
            } else if (got) {
                const bytes = new NativeUint8Array(got);
                const text = matches(NOT_TEXT, headers['content-type'] || '') ? null : decodeUtf8(bytes);
                if (bytes.byteLength > tmState._observe) fields.more = true;
                else if (text !== null) fields.text = text;
                else fields.bytes = reflectApply(arrayBufferSlice, bytes.buffer, [0]);
            }
            for (let i = 0; i < seen.waits.length; i++) await seen.waits[i];
        } catch (error) { /* told without its body */ }
        finishSeen(seen, fields);
    }

    // What the relay asks this side to do: { do, ... }.
    function onCommand(event) {
        const detail = eventDetail(event);
        const what = ownValue(detail, 'do');
        if (what === 'count') tellRelay('count', { __proto__: null, n: callsMade });
        else if (what === 'again') sendAgain(ownValue(detail, 'id'), toNullProto(ownValue(detail, 'request'), true));
        else if (what === 'beacons') watchBeacons(ownValue(detail, 'on') === true);
        else if (what === 'live') startLive();
        else if (what === 'socket' && sockets) sockets.hand(toNullProto(ownValue(detail, 'message'), true));
    }

    // Feature 15: WebSocket, on sites where Live connections is on. The relay
    // says so as the page starts (content/live-on.js); everywhere else
    // window.WebSocket is never touched. The sockets are in src/live.js.
    const liveApi = sharedLive;
    let sockets = null;
    function startLive() {
        if (sockets || !liveApi || !liveApi.available || !spliceTapGlobalsReady) return;
        const said = new NativeMap(); // rule id + address -> told already
        sockets = liveApi.createSockets({
            window,
            URL: NativeURL,
            baseUrl,
            construct: reflectConstruct,
            apply: reflectApply,
            maskNative,
            later: holdTimeout,
            known: () => stateApplied || !mayHold(),
            ready: () => holdForState(),
            late: () => !stateApplied,
            active: () => tmState.active && !orphaned,
            rules: (url) => {
                const query = matchRequest({ __proto__: null, url, method: 'GET', headers: EMPTY_HEADERS, bodyText: null }, url);
                query.kind = 'sockets';
                const found = askRelay(query);
                return isArray(found) && relayAlive() ? found : [];
            },
            log: (rule, url, note) => {
                const key = `${rule.id} ${note} ${url}`;
                const now = Date.now();
                // A busy socket has thousands of messages: once a second is enough.
                if (now - (reflectApply(mapGet, said, [key]) || 0) < 1000) return;
                reflectApply(mapSet, said, [key, now]);
                logInterception(rule, url, 'GET', null, { __proto__: null, note });
            },
            render: (text, message) => renderBody(text, { __proto__: null, url: '', method: 'GET', body: message }),
            utf8Length: (text) => new TextEncoder().encode(text).length,
            seen: {
                on: () => tmState._observe > 0 && !orphaned,
                begin: (url, socketId, note) => {
                    const seen = beginSeen('socket');
                    seen.socket = socketId;
                    if (note) seen.note = note;
                    tellRelay('seen', { __proto__: null, id: seen.id, kind: 'socket', socket: socketId, at: seen.at, url, method: 'GET', headers: {}, body: null, note });
                    return seen;
                },
                rule: (seen, rule) => seenRule(seen, rule, undefined, !seen.rule),
                item: (seen, item) => tellRelay('seen', { __proto__: null, id: seen.id, item }),
                end: (seen, fields) => finishSeen(seen, { __proto__: null, status: 101, closed: fields })
            }
        });
        sockets.install();
    }

    /** Feature 20, "Send again": the page's session, never the page's handlers. */
    async function sendAgain(id, request) {
        const started = Date.now();
        const out = objectCreate(null);
        out.id = id;
        try {
            const init = objectCreate(null);
            init.method = request.method;
            init.headers = buildHeadersSafe(request.headers || EMPTY_RECORD);
            init.credentials = request.credentials === 'include' || request.credentials === 'omit' ? request.credentials : 'same-origin';
            if (request.method !== 'GET' && request.method !== 'HEAD' && typeof request.body === 'string') init.body = request.body;
            const response = await originalFetch(request.url, init);
            out.status = response.status;
            out.statusText = response.statusText;
            out.headers = objectAssign({}, plainHeaders(response.headers));
            const limit = tmState._observe;
            if (limit === 0) tmState._observe = 2097152;
            objectAssign(out, await bodyOf(response, response.headers.get('content-type') || '', out));
            tmState._observe = limit;
        } catch (error) {
            out.status = 0;
            out.failed = 'No answer. If the address is on another site, that site may not allow this page to read it.';
        }
        out.ms = Date.now() - started;
        tellRelay('again', out);
    }

    // Feature 24, "Include beacons": wrapped only while a watch asks for it.
    let nativeBeacon = null;
    function watchBeacons(on) {
        const nav = window.navigator;
        if (on && nativeBeacon === null && nav && typeof nav.sendBeacon === 'function') {
            nativeBeacon = nav.sendBeacon;
            const native = nativeBeacon;
            const wrapper = ({
                sendBeacon(url) {
                    const sent = reflectApply(native, this, arguments);
                    try {
                        const body = arguments.length > 1 ? arguments[1] : null;
                        const seen = beginSeen('beacon');
                        seen.left = sent;
                        const text = xhrBodyText(body);
                        const tell = (value) => {
                            seenRequest(seen, resolveUrl(`${url}`), 'POST', EMPTY_RECORD, value, body);
                            finishSeen(seen, { __proto__: null, status: null });
                        };
                        if (text === null && body && typeof body.text === 'function') body.text().then(tell, () => tell(null));
                        else tell(text);
                    } catch (e) { /* watching never breaks sending */ }
                    return sent;
                }
            }).sendBeacon;
            maskNative(wrapper);
            try { Object.defineProperty(nav, 'sendBeacon', { __proto__: null, value: wrapper, writable: true, enumerable: true, configurable: true }); } catch (e) { nativeBeacon = null; }
        } else if (!on && nativeBeacon !== null) {
            nativeBeacon = null;
            try { reflectDeleteProperty(nav, 'sendBeacon'); } catch (e) { /* leave it: it only looks */ }
        }
    }

    /** Feature 20: does a "pause here" want this call? */
    function askHold(request, rawUrl, phase) {
        const query = matchRequest(request, rawUrl);
        query.kind = 'hold';
        query.phase = phase;
        const hold = askRelay(query);
        return hold && typeof hold === 'object' ? toNullProto(hold) : null;
    }

    /** PER-66: does this rule only apply to some of its calls? */
    function hasCallFilter(rule) {
        const match = rule && rule.match;
        return !!(match && match.callFilter && typeof match.callFilter === 'object');
    }

    /**
     * PER-10: is there an enabled rule above `target` whose URL and method
     * match, but whose header or GraphQL condition can only be judged once
     * the request's headers and body exist? XHR open() cannot tell whether
     * such a rule wins, so it leaves the decision to send(). SWS-1: asked of
     * the relay, which holds the rule order.
     */
    function conditionalRuleAhead(target, absUrl, rawUrl, method) {
        const query = objectCreate(null);
        query.kind = 'ahead';
        query.targetId = target && typeof target.id === 'string' ? target.id : null;
        query.url = absUrl;
        query.altUrl = rawUrl;
        query.method = method;
        return askRelay(query) === true;
    }

    /**
     * RA-2: does a rule whose URL and method match this request have a
     * GraphQL or payload condition (so the body must be read)? Asked of the
     * relay, which holds the rules.
     */
    function bodyConditionApplies(absUrl, rawUrl, method) {
        const query = objectCreate(null);
        query.kind = 'needsBody';
        query.url = absUrl;
        query.altUrl = rawUrl;
        query.method = method;
        return askRelay(query) === true;
    }

    /**
     * PER-32: confirm the relay's extension still exists before applying a
     * rule. After a reload, update or uninstall the relay in an open tab is
     * cut off, but this frame would keep serving its last rules. The relay
     * answers this synchronously — with a deactivate event when the runtime
     * is gone — so the request about to be mocked passes through instead.
     */
    function relayAlive() {
        if (orphaned) return false;
        // Contract B: through the captured dispatch — a page that wrapped
        // dispatchEvent read the nonce off this ping's event type.
        if (PING_EVENT) emit(PING_EVENT);
        return !orphaned;
    }

    // SWS-6: the response header names no rule — a page (or a third-party
    // script) could read the rule names of every mocked call. It carries an
    // opaque 8-hex-digit hash of the rule's id (FNV-1a), which still tells
    // two rules apart; the rule name stays in the extension.
    function ruleMarker(rule) {
        const value = String(rule && rule.id !== undefined && rule.id !== null ? rule.id : (rule && rule.name));
        let hash = 0x811c9dc5;
        for (let i = 0; i < value.length; i++) {
            hash ^= value.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        let out = (hash >>> 0).toString(16);
        while (out.length < 8) out = '0' + out;
        return out;
    }

    // Helper: an AbortError matching what native fetch throws (Q-13).
    // BUG-6: a signal that carries a reason (abort(reason), AbortSignal.timeout)
    // rejects with exactly that reason, as native fetch does.
    function abortError(signal) {
        if (signal && signal.reason !== undefined) return signal.reason;
        try {
            return new DOMException('The user aborted a request.', 'AbortError');
        } catch (e) {
            const err = new Error('The user aborted a request.');
            err.name = 'AbortError';
            return err;
        }
    }

    // Helper: sleep that rejects early if `signal` aborts mid-wait (Q-13).
    function sleepAbortable(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal && signal.aborted) {
                reject(abortError(signal));
                return;
            }
            const timer = setTimeout(() => {
                if (signal) signal.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            function onAbort() {
                clearTimeout(timer);
                reject(abortError(signal));
            }
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    const EMPTY_RECORD = Object.freeze(objectCreate(null));

    // Helper: resolve rule.response with defaults so a legacy/hand-written
    // rule missing the `response` object entirely (or missing individual
    // fields) never throws (Q-5). Does not change the documented schema
    // Only fills in what a well-formed rule would have had.
    function getResponseConfig(rule) {
        const r = rule.response || EMPTY_RECORD;
        return {
            __proto__: null,
            mode: r.mode || 'static',
            body: preferBodyText(r), // RD-2
            patch: r.patch !== undefined ? r.patch : objectCreate(null),
            delay: r.delay || 0,
            statusCode: r.statusCode || 200,
            // The background fills a missing reason phrase from the status
            // code when it normalises stored rules (storage.normalizeRule), so
            // this fallback only covers a rule that somehow lacks one. It used
            // to be 'OK' whatever the code — a 404 mock reported "OK".
            // An explicit '' is kept: HTTP/2 responses have no reason phrase,
            // so a rule captured from one is faithful with an empty string.
            statusText: r.statusText !== undefined ? r.statusText : reasonPhrase(r.statusCode || 200),
            headers: r.headers,
            // F4 / SWS-4: the relay sends the code's key, never the code.
            codeKey: typeof r.codeKey === 'string' ? r.codeKey : '',
            // B2-F8: patch mode's status override (200-599), or null to keep
            // the real response's status.
            patchStatus: Number.isInteger(r.patchStatus) && r.patchStatus >= 200 && r.patchStatus <= 599 ? r.patchStatus : null
        };
    }

    /**
     * B2-F8: the status and reason phrase a patch-mode rule serves: its
     * patchStatus with the phrase from SpliceTap's table, or the real ones.
     */
    function patchedStatus(cfg, real) {
        const out = objectCreate(null);
        out.status = cfg.patchStatus !== null ? cfg.patchStatus : real.status;
        out.statusText = cfg.patchStatus !== null ? reasonPhrase(cfg.patchStatus) : real.statusText;
        return out;
    }

    // RD-2: prefer bodyText. chrome.storage sorts an object's keys, so a JSON
    // body stored parsed comes back alphabetised; the rule also carries the
    // text as it was typed, imported or captured (`response.bodyText`, which
    // the schema keeps the same JSON as `body`), and that text is served.
    // It reaches renderBody in a box only this closure can make, so its
    // placeholders are still filled in JSON string context (QA-4). A rule
    // without one is served from `body`, as before.
    const BODY_TEXT = Symbol('bodyText');
    function preferBodyText(r) {
        const body = r.body !== undefined ? r.body : objectCreate(null);
        if (typeof r.bodyText !== 'string' || body === null || typeof body !== 'object') return body;
        const box = objectCreate(null);
        box[BODY_TEXT] = r.bodyText;
        return box;
    }

    /**
     * A rule's mock body as response text. Contract B: serialised with the
     * captured JSON.stringify (a null-prototype body has no toJSON to look
     * up), and handed to the placeholder engine only when it holds a `{{`
     * token — so a body without placeholders never reaches a String method.
     */
    function renderBody(body, details) {
        if (body !== null && typeof body === 'object' && typeof body[BODY_TEXT] === 'string') { // RD-2
            const source = body[BODY_TEXT];
            if (indexOf(source, '{{') === -1 || typeof processDynamicResponseToString !== 'function') return source;
            return processDynamicResponseToString(source, details, true);
        }
        const text = typeof body === 'string' ? body : jsonStringify(body);
        if (typeof text !== 'string' || indexOf(text, '{{') === -1) return text === undefined ? '' : text;
        if (typeof body === 'string' && details && details.json === true && typeof processDynamicResponseToString === 'function') {
            return processDynamicResponseToString(text, details, true); // JSON text already
        }
        const processed = processDynamicResponse(body, details);
        return typeof processed === 'string' ? processed : jsonStringify(toNullProto(processed));
    }

    /** The text a body stands for, nothing filled in. */
    function plainBody(body) {
        if (body !== null && typeof body === 'object' && typeof body[BODY_TEXT] === 'string') return body[BODY_TEXT];
        const text = typeof body === 'string' ? body : jsonStringify(body);
        return text === undefined ? '' : text;
    }

    /** A rule's patch with its placeholders filled, as a null-prototype value. */
    function renderPatch(patch, details) {
        const text = typeof patch === 'string' ? patch : jsonStringify(patch);
        if (typeof text !== 'string' || indexOf(text, '{{') === -1) return patch;
        return toNullProto(processDynamicResponse(patch, details));
    }

    // Helper: compute the destination URL for a redirect rule (supports $1..$9
    // capture references when match.url is a /regex/ pattern). Consistent with
    // src/matcher.js's matchUrl: the /regex/ delimited form is the only branch
    // that supports capture substitution here (there is no separate wildcard
    // branch to mis-order relative to it — a wildcard pattern simply falls
    // through to the plain destination, same as a substring pattern).
    //
    // `sourceUrl` is the absolute request URL and `rawUrl` the URL as the page
    // wrote it (PER-8): the regex is tried against the absolute form first,
    // then the raw one, mirroring how the rule was matched.
    const REDIRECT_REGEX_URL_MAX = 8192; // src/matcher.js's MAX_REGEX_URL_LENGTH
    function computeRedirectUrl(sourceUrl, rule, rawUrl) {
        const destination = (rule.redirect && rule.redirect.destination) || sourceUrl; // Q-5: missing rule.redirect
        const pattern = rule.match && rule.match.url;
        if (typeof pattern === 'string' && pattern.length >= 2 && pattern[0] === '/' && pattern[pattern.length - 1] === '/') {
            const regexBody = slice(pattern, 1, -1);
            try {
                // SEC-1: this compiled the raw body directly, bypassing the
                // matcher's ReDoS guard entirely — so a pattern the matcher
                // refused to run could still hang the page here. REL-7: the
                // relay ran the matcher's check and says so (`regexSafe`);
                // anything else keeps the plain destination.
                if (rule.regexSafe !== true) {
                    return destination;
                }
                // PER-9: the destination replaces the whole URL, with $1..$9
                // taken from the match. This used String.replace, which kept
                // the unmatched prefix: an absolute URL against /\/api\/(.*)/
                // became "https://hosthttp://localhost:3000/...".
                // Contract B: RegExp.prototype.exec captured; the
                // substitution is a loop, not String.replace (which looks up
                // the page-replaceable RegExp.prototype[Symbol.replace]).
                const regex = new NativeRegExp(regexBody, 'i');
                // SWS-7: not on a URL past the matcher's length cap.
                const tryUrl = (u) => (typeof u === 'string' && u.length <= REDIRECT_REGEX_URL_MAX ? reflectApply(regexpExec, regex, [u]) : null);
                const match = tryUrl(sourceUrl) ||
                    (rawUrl !== undefined && rawUrl !== sourceUrl ? tryUrl(rawUrl) : null);
                if (!match) return destination;
                const text = String(destination);
                let out = '';
                for (let i = 0; i < text.length; i++) {
                    const digit = text[i + 1];
                    if (text[i] === '$' && digit !== undefined && digit >= '0' && digit <= '9') {
                        const n = Number(digit);
                        // $0 and references past the last group stay
                        // literal, as they do in String.replace.
                        out += (n === 0 || n >= match.length) ? '$' + digit : (match[n] === undefined ? '' : match[n]);
                        i++;
                    } else {
                        out += text[i];
                    }
                }
                return out;
            } catch (e) {
                return destination;
            }
        }
        return destination;
    }

    // Helper: normalize request headers (plain object / Headers / entries array) into a lowercase-keyed plain object
    function collectHeadersInto(target, source) {
        if (!source) return;
        if (typeof Headers !== 'undefined' && source instanceof Headers) {
            source.forEach((value, key) => { target[String(key).toLowerCase()] = value; });
        } else if (Array.isArray(source)) {
            source.forEach((entry) => {
                if (Array.isArray(entry) && entry.length >= 2) {
                    target[String(entry[0]).toLowerCase()] = entry[1];
                }
            });
        } else if (typeof source === 'object') {
            Object.keys(source).forEach((key) => { target[key.toLowerCase()] = source[key]; });
        }
    }

    function collectRequestHeaders(resource, config, isRequestObj) {
        const headers = {};
        if (config && config.headers) {
            collectHeadersInto(headers, config.headers);
        } else if (isRequestObj) {
            collectHeadersInto(headers, resource.headers);
        }
        return headers;
    }

    // Helper: best-effort synchronous/async body-text extraction for GraphQL
    // matching (Q-17). Handles string bodies, URLSearchParams, the
    // graphql-upload FormData convention (an "operations" field carrying the
    // JSON payload), and Request objects. Returns null (rather than throwing)
    // when the body can't be read as text.
    //
    // RA-2: an init's body is the body (a Request's own is not read in its
    // place), and a body that is a stream is never waited on: a streaming
    // upload (duplex: 'half') ends when the page closes it, and the request
    // used to wait for that before it left. Unreadable: no body condition
    // matches it.
    async function readBodyText(resource, config, isRequestObj) {
        const raw = config && typeof config === 'object' && 'body' in config ? config.body : undefined;
        if (raw !== undefined && raw !== null) {
            if (typeof raw === 'string') return raw;
            if (typeof URLSearchParams !== 'undefined' && raw instanceof URLSearchParams) {
                return raw.toString();
            }
            if (typeof FormData !== 'undefined' && raw instanceof FormData) {
                const ops = typeof raw.get === 'function' ? raw.get('operations') : null;
                return typeof ops === 'string' ? ops : null;
            }
            return null;
        }
        if (isRequestObj) return readRequestText(resource);
        return null;
    }

    // RA-2: a Request built from a stream cannot be made 'no-cors' (Chrome
    // refuses only that body), so this probe tells one apart without
    // touching the stream; any other body is read from the probe, a copy.
    const STREAM_PROBE = { __proto__: null, mode: 'no-cors', method: 'POST', cache: 'default' };
    async function readRequestText(request) {
        let probe;
        try {
            probe = new NativeRequest(request.clone(), STREAM_PROBE);
        } catch (e) {
            return null; // a stream (or an unusable Request): not waited on
        }
        try {
            return await probe.text();
        } catch (e) {
            return null;
        }
    }

    // RC-1: a Request whose body a fetch() call took (as fetch does) -> the
    // page's own Request, whose signal is the one the page aborts.
    const takenRequests = new NativeWeakMap();

    /** The page's own signal for a Request this file may have taken over. */
    function requestSignal(request) {
        const original = reflectApply(weakMapGet, takenRequests, [request]);
        return (original || request).signal;
    }

    // PER-11: everything a Request carries, as a fetch init for a new URL.
    // The body is read into a buffer, since a stream body cannot be uploaded
    // over HTTP/1.1. 'navigate' is not a mode an init may set.
    async function requestInit(request) {
        const init = {
            method: request.method,
            headers: request.headers,
            credentials: request.credentials,
            cache: request.cache,
            redirect: request.redirect,
            referrer: request.referrer,
            referrerPolicy: request.referrerPolicy,
            integrity: request.integrity,
            keepalive: request.keepalive,
            signal: requestSignal(request)
        };
        if (request.mode !== 'navigate') init.mode = request.mode;
        if (request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null) {
            init.body = await request.clone().arrayBuffer();
        }
        return init;
    }

    /** A request's headers and body as they go to SpliceTap's own worker (feature 30). */
    async function bytesToSend(headers, body) {
        const out = objectCreate(null);
        const sent = new NativeHeaders(headers === undefined || headers === null ? undefined : headers);
        out.body = null;
        if (body !== undefined && body !== null) {
            const packed = new Response(body);
            const type = packed.headers.get('content-type');
            if (type !== null && !sent.has('content-type')) sent.set('Content-Type', type);
            out.body = await packed.arrayBuffer();
        }
        out.headers = {};
        sent.forEach((value, key) => { out.headers[key] = value; });
        return out;
    }

    // --- F3: request-body rules ---

    const REQUEST_BODY_REPLACED = 'Request body replaced';
    const REQUEST_BODY_PATCHED = 'Request body patched';
    const REQUEST_BODY_SKIP = 'Request body not patched — ';

    // Captured so a page replacing the globals cannot change how a body is read.
    const NativeFormData = typeof FormData !== 'undefined' ? FormData : null;
    const NativeBlob = typeof Blob !== 'undefined' ? Blob : null;
    const NativeURLSearchParams = typeof URLSearchParams !== 'undefined' ? URLSearchParams : null;
    const NativeReadableStream = typeof window.ReadableStream !== 'undefined' ? window.ReadableStream : null;
    const NativeTextDecoder = typeof TextDecoder !== 'undefined' ? TextDecoder : null;
    const NativeArrayBuffer = ArrayBuffer;
    const isArrayBufferView = ArrayBuffer.isView;

    /** What a fetch or XHR body is: 'none', 'text', 'bytes', or its type's name. */
    function bodyKind(body) {
        if (body === null || body === undefined) return 'none';
        if (typeof body === 'string') return 'text';
        if (body instanceof NativeArrayBuffer || isArrayBufferView(body)) return 'bytes';
        if (NativeFormData && body instanceof NativeFormData) return 'FormData';
        if (NativeURLSearchParams && body instanceof NativeURLSearchParams) return 'URLSearchParams';
        if (NativeBlob && body instanceof NativeBlob) return 'Blob';
        if (NativeReadableStream && body instanceof NativeReadableStream) return 'ReadableStream';
        return 'not text'; // an XHR Document, or anything else
    }

    /**
     * BUG-1: a body as it is now. Native fetch() and XHR send() serialise the
     * body when they are called; a request the interceptor holds or delays
     * leaves later, and must not pick up what the page did to the same
     * FormData, URLSearchParams or buffer in the meantime. Strings, Blobs and
     * streams cannot change and are passed as they are.
     */
    function snapshotBody(body) {
        if (body === null || body === undefined || typeof body === 'string') return body;
        try {
            if (body instanceof NativeArrayBuffer) return reflectApply(arrayBufferSlice, body, [0]);
            if (isArrayBufferView(body)) {
                return new NativeUint8Array(reflectApply(arrayBufferSlice, body.buffer, [body.byteOffset, body.byteOffset + body.byteLength]));
            }
            if (NativeURLSearchParams && body instanceof NativeURLSearchParams) return new NativeURLSearchParams(body);
            if (NativeFormData && body instanceof NativeFormData) {
                const copy = new NativeFormData();
                const entries = reflectApply(formDataEntries, body, []);
                for (let step = entries.next(); !step.done; step = entries.next()) {
                    const name = step.value[0];
                    const value = step.value[1];
                    if (NativeFile && value instanceof NativeFile) reflectApply(formDataAppend, copy, [name, value, value.name]);
                    else reflectApply(formDataAppend, copy, [name, value]);
                }
                return copy;
            }
        } catch (e) {
            // Not copyable as such: leave it to the native call to judge.
        }
        return body;
    }
    const arrayBufferSlice = NativeArrayBuffer.prototype.slice;
    const NativeUint8Array = Uint8Array;
    const NativeFile = typeof window.File === 'function' ? window.File : null;
    const formDataEntries = NativeFormData ? NativeFormData.prototype.entries : null;
    const formDataAppend = NativeFormData ? NativeFormData.prototype.append : null;

    /** UTF-8 text from bytes, or null when they are not valid UTF-8. */
    function decodeUtf8(bytes) {
        if (!NativeTextDecoder) return null;
        try {
            return new NativeTextDecoder('utf-8', { __proto__: null, fatal: true }).decode(bytes);
        } catch (e) {
            return null;
        }
    }

    // Q-17: an XHR body as text for GraphQL matching — a string, a
    // URLSearchParams, or the graphql-upload FormData's "operations" field.
    function xhrBodyText(body) {
        if (typeof body === 'string') return body;
        if (NativeURLSearchParams && body instanceof NativeURLSearchParams) return body.toString();
        if (NativeFormData && body instanceof NativeFormData && typeof body.get === 'function') {
            const operations = body.get('operations');
            return typeof operations === 'string' ? operations : null;
        }
        return null;
    }

    // --- RC-3: an XHR body as XHR send() transmits it ---
    //
    // A request the XHR wrapper takes over is re-issued through fetch (patch
    // mode, a code response that falls through, a mocked redirect's next
    // hop). fetch's BodyInit is not XHR's: fetch has no Document body (it
    // sent "[object XMLDocument]" as text/plain), and it streams a
    // ReadableStream that XHR sends as the text "[object ReadableStream]".
    // These helpers do what Chrome's send() does (measured on Chrome 158):
    // an HTML document is serialised as HTML with text/html;charset=UTF-8,
    // any other document with XMLSerializer and application/xml;charset=UTF-8
    // (a bare `new Document()` gets no type); a Blob, buffer or FormData goes
    // as it is; anything else becomes a string. For a string, Document or
    // URLSearchParams body, a charset the page put in Content-Type is
    // rewritten to UTF-8, since that is what the body is.
    const NativeXMLSerializer = typeof window.XMLSerializer === 'function' ? window.XMLSerializer : null;
    const xmlSerializeToString = NativeXMLSerializer ? NativeXMLSerializer.prototype.serializeToString : null;
    function protoGetter(Ctor, name) {
        const descriptor = typeof Ctor === 'function' && Ctor.prototype
            ? Object.getOwnPropertyDescriptor(Ctor.prototype, name)
            : null;
        return descriptor && typeof descriptor.get === 'function' ? descriptor.get : null;
    }
    const nodeTypeGet = protoGetter(window.Node, 'nodeType');
    const childNodesGet = protoGetter(window.Node, 'childNodes');
    const documentContentTypeGet = protoGetter(window.Document, 'contentType');
    const outerHTMLGet = protoGetter(window.Element, 'outerHTML');
    const doctypeNameGet = protoGetter(window.DocumentType, 'name');
    const characterDataGet = protoGetter(window.CharacterData, 'data');
    const piTargetGet = protoGetter(window.ProcessingInstruction, 'target');
    const objectToString = Object.prototype.toString;
    const NODE_ELEMENT = 1;
    const NODE_PI = 7;
    const NODE_COMMENT = 8;
    const NODE_DOCUMENT = 9;
    const NODE_DOCTYPE = 10;

    /** A DOM node's nodeType (of any realm), or 0 for anything else. */
    function nodeTypeOf(value) {
        if (!nodeTypeGet || value === null || typeof value !== 'object') return 0;
        try {
            return reflectApply(nodeTypeGet, value, []);
        } catch (e) {
            return 0;
        }
    }

    /** 'html' for an HTML document, 'xml' for an XMLDocument, '' for a bare Document. */
    function documentKind(doc) {
        try {
            if (documentContentTypeGet && reflectApply(documentContentTypeGet, doc, []) === 'text/html') return 'html';
        } catch (e) {
            // Not readable: judged by its class below.
        }
        return reflectApply(objectToString, doc, []) === '[object XMLDocument]' ? 'xml' : '';
    }

    function serializeDocument(doc, kind) {
        if (kind !== 'html') {
            return xmlSerializeToString ? reflectApply(xmlSerializeToString, new NativeXMLSerializer(), [doc]) : '';
        }
        // The HTML serialisation of the document's children — doctype,
        // comments and the root element — which is what XHR sends.
        let out = '';
        const children = reflectApply(childNodesGet, doc, []);
        for (let i = 0; i < children.length; i++) {
            const node = children[i];
            const type = nodeTypeOf(node);
            if (type === NODE_ELEMENT) out += reflectApply(outerHTMLGet, node, []);
            else if (type === NODE_DOCTYPE) out += '<!DOCTYPE ' + reflectApply(doctypeNameGet, node, []) + '>';
            else if (type === NODE_COMMENT) out += '<!--' + reflectApply(characterDataGet, node, []) + '-->';
            else if (type === NODE_PI) out += '<?' + reflectApply(piTargetGet, node, []) + ' ' + reflectApply(characterDataGet, node, []) + '>';
        }
        return out;
    }

    /**
     * RC-3: the body XHR send() extracts, for a request re-issued through
     * fetch: a record with `body` (a fetch body with the same bytes, copied
     * as it is now — BUG-1), `type` (the Content-Type send() sets when the
     * page set none, or null) and `utf8` (send() rewrites the page's
     * charset to UTF-8). Null when nothing is sent: no body, GET or HEAD.
     * Throws where send() would (a Symbol cannot become a string).
     */
    function extractXhrBody(body, method) {
        if (body === null || body === undefined || method === 'GET' || method === 'HEAD') return null;
        const out = objectCreate(null);
        out.type = null;
        out.utf8 = false;
        if (typeof body === 'string') {
            out.body = body;
            out.utf8 = true;
            return out;
        }
        if (nodeTypeOf(body) === NODE_DOCUMENT) {
            const kind = documentKind(body);
            out.body = serializeDocument(body, kind);
            out.type = kind === 'html' ? 'text/html;charset=UTF-8' : (kind === 'xml' ? 'application/xml;charset=UTF-8' : null);
            out.utf8 = true;
            return out;
        }
        const kind = bodyKind(body);
        if (kind === 'bytes' || kind === 'FormData' || kind === 'Blob' || kind === 'URLSearchParams') {
            out.body = snapshotBody(body);
            out.utf8 = kind === 'URLSearchParams';
            return out;
        }
        out.body = `${body}`;
        out.utf8 = true;
        return out;
    }

    // Chrome's send(): every charset parameter's value becomes UTF-8. The
    // parameter must start a word (after ';' or whitespace, never at the
    // start), and the header's spacing and quotes are kept.
    const CHARSET_PARAM = '([\\x00-\\x20;])(charset[\\x00-\\x20]*=[\\x00-\\x20"\']*)([^\\x00-\\x20"\';]+)';
    function withUtf8Charset(value) {
        const regex = new NativeRegExp(CHARSET_PARAM, 'gi');
        let out = '';
        let last = 0;
        for (let match = reflectApply(regexpExec, regex, [value]); match !== null; match = reflectApply(regexpExec, regex, [value])) {
            const start = match.index + match[1].length + match[2].length;
            out += slice(value, last, start) + 'UTF-8';
            last = start + match[3].length;
        }
        return out + slice(value, last);
    }

    /** RC-4: a header value as XHR stores it: without leading or trailing HTTP whitespace. */
    function trimHttpWhitespace(value) {
        let start = 0;
        let end = value.length;
        const space = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r';
        while (start < end && space(value[start])) start++;
        while (end > start && space(value[end - 1])) end--;
        return slice(value, start, end);
    }

    // RC-5: the methods the Fetch standard normalises (upper-cases) when
    // they match case-insensitively; any other method is sent as written.
    const NORMALIZED_METHODS = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'];
    const stringToUpperCase = String.prototype.toUpperCase;
    function normalizeMethod(method) {
        const upper = reflectApply(stringToUpperCase, method, []);
        return contains(NORMALIZED_METHODS, upper) ? upper : method;
    }

    /** The body as text when it is text or bytes, else null — readable synchronously. */
    function bodyAsText(body) {
        const kind = bodyKind(body);
        if (kind === 'text') return body;
        return kind === 'bytes' ? decodeUtf8(body) : null;
    }

    // PER-19's skip reasons, worded for a request body.
    function requestPatchSkipReason(target, patch) {
        if (!isPatchApplicable || isPatchApplicable(target, patch)) return null;
        if (patch !== null && typeof patch === 'object' && !isArray(patch) && objectKeys(patch).length === 0) {
            return REQUEST_BODY_SKIP + 'the patch is empty';
        }
        const kind = isArray(target) ? 'array' : (target === null ? 'null' : typeof target);
        return `${REQUEST_BODY_SKIP}the body is not a JSON object (${kind})`;
    }

    /**
     * F3: a requestBody rule applied to `body`, synchronously (XHR send()
     * cannot wait). Null for a mode this build does not know. Otherwise a
     * null-prototype record: `body` to send, `changed`, `json` (a static
     * object/array body, which wants a JSON Content-Type) and the log `note`.
     * Static: the rule's body through placeholders, as a mock body is.
     * Patch: a JSON merge patch onto JSON text only — FormData, Blob,
     * URLSearchParams, a stream or a non-object JSON body is left as it is.
     */
    function rewriteRequestBody(rule, body, details) {
        const config = rule.requestBody || EMPTY_RECORD;
        const mode = config.mode || 'static';
        if (mode !== 'static' && mode !== 'patch') return null;
        const out = objectCreate(null);
        out.body = body;
        out.changed = false;
        out.json = false;

        if (mode === 'static') {
            const value = config.body === undefined ? '' : config.body;
            out.body = renderBody(value, details);
            out.json = value !== null && typeof value === 'object';
            out.changed = true;
            out.note = REQUEST_BODY_REPLACED;
            return out;
        }

        const text = bodyAsText(body);
        if (text === null) {
            const kind = bodyKind(body);
            out.note = REQUEST_BODY_SKIP + (kind === 'none' ? 'the request has no body' : `the body is ${kind}, not JSON text`);
            return out;
        }
        let data;
        try {
            data = jsonParse(text);
        } catch (e) {
            out.note = REQUEST_BODY_SKIP + 'the body is not valid JSON';
            return out;
        }
        const patch = renderPatch(config.patch === undefined ? objectCreate(null) : config.patch, details);
        const skipped = requestPatchSkipReason(data, patch);
        if (skipped) {
            out.note = skipped;
            return out;
        }
        // RC-11: on the text, so what the patch does not touch is sent as written.
        out.body = jsonMergePatchText(text, patch, true);
        out.changed = true;
        out.note = REQUEST_BODY_PATCHED;
        return out;
    }

    // Every member fetch() reads from an init, own or inherited.
    const REQUEST_INIT_MEMBERS = ['method', 'headers', 'body', 'referrer', 'referrerPolicy', 'mode', 'credentials',
        'cache', 'redirect', 'integrity', 'keepalive', 'signal', 'duplex', 'priority', 'window'];

    /**
     * Copy a page's fetch init onto `init` as fetch would read it: inherited
     * members included, and an undefined member treated as absent (so
     * `{body: undefined}` keeps a Request's own body).
     */
    function copyRequestInit(init, config) {
        const keys = objectKeys(config);
        for (let i = 0; i < keys.length; i++) {
            const value = config[keys[i]];
            if (value !== undefined) init[keys[i]] = value;
        }
        for (let i = 0; i < REQUEST_INIT_MEMBERS.length; i++) {
            const value = config[REQUEST_INIT_MEMBERS[i]];
            if (value !== undefined) init[REQUEST_INIT_MEMBERS[i]] = value;
        }
        return init;
    }

    /**
     * F3: a requestBody rule applied to a fetch. Null when it does not apply;
     * otherwise `note`, and — when the body changed — `args`: the URL and a
     * null-prototype init that send the new body. A Request is rebuilt with
     * every field it carries (PER-11), with the page's init over it.
     */
    async function rewriteFetchBody(rule, resource, config, isRequestObj, url, method) {
        const init = objectCreate(null);
        if (isRequestObj) objectAssign(init, await requestInit(resource));
        if (config) copyRequestInit(init, config);

        const rewritten = rewriteRequestBody(rule, init.body, { __proto__: null, url, method });
        if (!rewritten) return null;
        const out = objectCreate(null);
        out.note = rewritten.note;
        if (!rewritten.changed) return out;

        if (rewritten.note === REQUEST_BODY_REPLACED) {
            try {
                const headers = new Headers(init.headers === undefined ? undefined : init.headers);
                // A multipart type names a boundary the new body does not
                // have (a Request built from FormData carries one).
                if (mimeEssence(headers.get('content-type')) === 'multipart/form-data') headers.delete('content-type');
                if (rewritten.json && !headers.has('content-type')) headers.set('Content-Type', 'application/json');
                init.headers = headers;
            } catch (e) {
                // Headers fetch itself will refuse: leave them for it to report.
            }
        }
        init.body = rewritten.body;
        out.args = [isRequestObj ? resource.url : resource, init];
        return out;
    }

    // --- Response construction helpers (Q-2, Q-24, Q-28) ---

    // Statuses the Fetch spec forbids from carrying a body at all.
    const NULL_BODY_STATUSES = [101, 103, 204, 205, 304];

    // `new Headers(...)` throws on an invalid header name/value (Q-24, e.g. a
    // typo'd "Content Type" instead of "Content-Type"). Never let a bad rule
    // turn a mock into a network-level failure.
    //
    // PER-12: drop only the offending header. The fallback used to replace
    // every header with a bare JSON Content-Type, so one value above U+00FF
    // (an en dash in a rule name, "café" in a header) cost the mock its
    // status-relevant headers, Content-Type included.
    function buildHeadersSafe(headersInit) {
        try {
            return new Headers(headersInit);
        } catch (e) {
            // Fall through and add the headers one at a time.
        }
        const headers = new Headers();
        if (!headersInit || typeof headersInit !== 'object') return headers;
        const names = objectKeys(headersInit);
        let droppedContentType = false;
        for (let i = 0; i < names.length; i++) {
            try {
                headers.append(names[i], headersInit[names[i]]);
            } catch (e) {
                log(`Dropping invalid response header "${names[i]}" from rule`, e);
                if (lower(String(names[i])) === 'content-type') droppedContentType = true;
            }
        }
        // Keep the mock's JSON default rather than letting Response() pick
        // text/plain when the rule's own Content-Type was the bad one.
        if (droppedContentType && !headers.has('content-type')) {
            headers.set('Content-Type', 'application/json');
        }
        return headers;
    }

    // Build a fetch Response for an arbitrary mock/patch status, including
    // statuses the Response() constructor can't represent directly:
    // - 101/103/204/205/304 (and anything else) forbid a non-null body.
    // - anything outside [200, 599] makes the constructor itself throw.
    // Both cases previously made the returned promise REJECT instead of
    // resolving (Q-2), which XHR mocking of the same rule never suffered
    // from. We construct with a legal placeholder status when necessary and
    // override the visible `status`/`ok` afterwards.
    /**
     * A rule's response headers, with Content-Type defaulted to JSON unless
     * the rule sets one in ANY letter case. The default used to be merged in
     * by exact key, so a rule with `content-type: text/html` produced two keys
     * that Headers joined into "application/json, text/html".
     */
    function withDefaultContentType(userHeaders, fallback) {
        // Contract B: a null-prototype copy. new Headers() looks up
        // Symbol.iterator on its argument, and the markers are assigned
        // next — on an ordinary object both reach Object.prototype.
        const headers = objectCreate(null);
        let hasContentType = false;
        if (userHeaders && typeof userHeaders === 'object') {
            const names = objectKeys(userHeaders);
            for (let i = 0; i < names.length; i++) {
                headers[names[i]] = userHeaders[names[i]];
                if (lower(names[i]) === 'content-type') hasContentType = true;
            }
        }
        if (!hasContentType) headers['Content-Type'] = fallback || 'application/json'; // F4: text/plain for a code response's text
        return headers;
    }

    // `overrides` (optional): url, redirected, type — what a real response
    // would report and a constructed one cannot (Q-28, PER-42).
    function buildMockResponse(bodyText, status, statusText, headersInit, overrides) {
        const numericStatus = Number.isFinite(status) ? status : 200;
        const inRange = numericStatus >= 200 && numericStatus <= 599;
        const nullBody = bodyText === null || contains(NULL_BODY_STATUSES, numericStatus) || !inRange;
        // RC-13: Chrome gives a real 204, 304 or HEAD response an empty
        // body stream, not null. The Response constructor refuses any body
        // with a null-body status, so such a mock is built as a 200 with
        // an empty (typeless) body and reports its own status.
        const constructStatus = inRange && !contains(NULL_BODY_STATUSES, numericStatus) ? numericStatus : 200;
        const headers = buildHeadersSafe(headersInit);

        let response;
        try {
            response = new Response(nullBody ? new NativeUint8Array(0) : bodyText, {
                status: constructStatus,
                statusText,
                headers
            });
        } catch (e) {
            response = new Response(null, { status: 200, statusText, headers });
        }

        const props = objectAssign(objectCreate(null), overrides || EMPTY_RECORD);
        if (constructStatus !== numericStatus) {
            props.status = numericStatus;
            props.ok = numericStatus >= 200 && numericStatus < 300;
        }
        return overrideResponse(response, props);
    }

    // Response.prototype.clone, captured: overrideResponse() reapplies its
    // properties to every clone through it.
    const NativeResponse = Response;
    const nativeResponseClone = Response.prototype.clone;

    // RC-12: values this file overrides on objects it hands the page (a
    // mocked Response's url, status…) are read through the prototype's
    // getter, from a WeakMap, so the objects carry no own properties —
    // Object.getOwnPropertyNames(response) is [], as natively; it showed
    // url, type and clone. A hook wraps whatever getter is current when it
    // is first needed and reads native (masked) through toString.
    const getOwnDescriptor = Object.getOwnPropertyDescriptor;

    /** A getter named `get <name>`, without a prototype, as native ones are. */
    function namedGetter(name, read) {
        const holder = { __proto__: null, get [name]() { return read(this); } };
        return reflectApply(getOwnDescriptor, null, [holder, name]).get;
    }

    /** Replace `proto`'s `name` getter by `make(current getter)`; false when it cannot be. */
    function hookGetter(proto, name, make) {
        try {
            const descriptor = proto ? reflectApply(getOwnDescriptor, null, [proto, name]) : undefined;
            if (!descriptor || typeof descriptor.get !== 'function' || !descriptor.configurable) return false;
            const getter = maskNative(make(descriptor.get), 'get ' + name);
            defineProperty(proto, name, {
                __proto__: null, get: getter, set: descriptor.set, enumerable: descriptor.enumerable, configurable: true
            });
            return true;
        } catch (e) {
            return false;
        }
    }

    const responseOverrides = new NativeWeakMap();
    const responseHooks = objectCreate(null); // name → true (hooked) or false (cannot be)

    function responseHook(name) {
        if (responseHooks[name] === undefined) {
            responseHooks[name] = hookGetter(NativeResponse.prototype, name, (current) => namedGetter(name, (self) => {
                const props = reflectApply(weakMapGet, responseOverrides, [self]);
                return props !== undefined && hasOwn(props, name) ? props[name] : reflectApply(current, self, []);
            }));
        }
        return responseHooks[name];
    }

    let cloneHooked;
    function responseCloneHook() {
        if (cloneHooked === undefined) {
            cloneHooked = false;
            try {
                const descriptor = reflectApply(getOwnDescriptor, null, [NativeResponse.prototype, 'clone']);
                const current = descriptor && descriptor.value;
                if (typeof current === 'function' && descriptor.configurable) {
                    // Method syntax: no prototype, not constructible, as the native one.
                    const clone = maskNative(({
                        clone() {
                            const copy = reflectApply(current, this, []);
                            const props = reflectApply(weakMapGet, responseOverrides, [this]);
                            if (props !== undefined) reflectApply(weakMapSet, responseOverrides, [copy, props]);
                            return copy;
                        }
                    }).clone, 'clone');
                    defineProperty(NativeResponse.prototype, 'clone', {
                        __proto__: null, value: clone, writable: descriptor.writable, enumerable: descriptor.enumerable, configurable: true
                    });
                    cloneHooked = true;
                }
            } catch (e) {
                cloneHooked = false;
            }
        }
        return cloneHooked;
    }

    /**
     * Overrides on a Response (url, status, ok, type, redirected). PER-42:
     * clone() returned a plain clone, so a mocked response's clone lost its
     * url (and the status of a 1xx/6xx mock); the overrides now carry over
     * to every clone. RC-12: kept in a WeakMap the prototype reads; own
     * (non-enumerable) properties only where a prototype cannot be hooked.
     */
    function overrideResponse(response, props) {
        const names = objectKeys(props);
        if (names.length === 0) return response;
        let hooked = responseCloneHook();
        for (let i = 0; i < names.length; i++) {
            if (!responseHook(names[i])) hooked = false;
        }
        if (hooked) {
            // Added to what the response already overrides (a followed
            // redirect marks a mock's response redirected).
            const earlier = reflectApply(weakMapGet, responseOverrides, [response]);
            reflectApply(weakMapSet, responseOverrides, [response,
                earlier === undefined ? props : objectAssign(objectCreate(null), earlier, props)]);
            return response;
        }
        try {
            for (let i = 0; i < names.length; i++) {
                defineProperty(response, names[i], { __proto__: null, value: props[names[i]], configurable: true });
            }
            defineOwn(response, 'clone', function clone() {
                return overrideResponse(reflectApply(nativeResponseClone, this, []), props);
            });
        } catch (e) {
            // Environment won't allow the override — keep the constructed values.
        }
        return response;
    }

    /**
     * B2-F8: a real response a patch rule leaves unpatched (not JSON, an
     * empty patch…) still has the rule's status override: the same
     * response, unread, reporting that status.
     */
    function withServedStatus(real, cfg, served) {
        if (cfg.patchStatus === null) return real;
        return overrideResponse(real, {
            __proto__: null,
            status: served.status,
            statusText: served.statusText,
            ok: served.status >= 200 && served.status < 300
        });
    }

    function absoluteHref(url) {
        try {
            return new NativeURL(url).href;
        } catch (e) {
            return url;
        }
    }

    // A real fetch response's type: 'basic' from this origin, else 'cors'.
    // (A no-cors request to another origin really gets an unreadable
    // 'opaque' response; a mock stays readable, as the README says.)
    function responseTypeFor(url) {
        try {
            return new NativeURL(url).origin === new NativeURL(baseUrl()).origin ? 'basic' : 'cors';
        } catch (e) {
            return 'basic';
        }
    }

    // PER-42: what fetch returns for a 3xx under redirect: 'manual' — an
    // 'opaqueredirect' response: status 0, no headers, no body.
    function opaqueRedirect(url) {
        return overrideResponse(Response.error(), { type: 'opaqueredirect', url: absoluteHref(url) });
    }

    const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
    const MAX_REDIRECTS = 20;
    // Marks an init this file built to follow a mocked redirect, with the hop count.
    const REDIRECT_HOPS = typeof Symbol === 'function' ? Symbol('splicetapRedirectHops') : '__splicetapRedirectHops';
    // RC-2: the inits this file builds to follow a mocked redirect, with
    // their hop count (the snapshot of an init reads no symbol of it).
    const redirectInitHops = new NativeWeakMap();
    // Headers that describe a request body, dropped when a redirect turns the request into a GET.
    const REQUEST_BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type'];

    /**
     * PER-42: follow a mocked 3xx with a Location under the default
     * redirect: 'follow', as fetch does — up to 20 hops, 303 (and a POST
     * answered by 301/302) becoming a GET without its body. The target may
     * itself be mocked. The page gets the final response with
     * `redirected: true`.
     */
    async function followMockedRedirect(thisArg, rule, status, url, method, location, resource, config, isRequestObj, startedAt) {
        let target;
        try {
            target = new NativeURL(location, url).href;
        } catch (e) {
            return Promise.reject(new TypeError('Failed to fetch'));
        }
        const hops = ((config && config[REDIRECT_HOPS]) || 0) + 1;
        if (hops > MAX_REDIRECTS) {
            logInterception(rule, url, method, status, { finalStatus: 'failed', startedAt, note: 'Too many redirects' });
            return Promise.reject(new TypeError('Failed to fetch'));
        }

        // BUG-3: a Request's fields first, the page's init over them (as fetch does).
        const init = isRequestObj ? copyRequestInit(await requestInit(resource), config || {}) : objectAssign({}, config || {});
        init.method = method;
        if ((status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST')) {
            init.method = 'GET';
            delete init.body;
            const headers = new Headers(init.headers || undefined);
            for (let i = 0; i < REQUEST_BODY_HEADERS.length; i++) headers.delete(REQUEST_BODY_HEADERS[i]);
            init.headers = headers;
        }
        init.redirect = 'follow';
        reflectApply(weakMapSet, redirectInitHops, [init, hops]);

        // Through this file's own fetch, not window.fetch: a page wrapper
        // around fetch would otherwise see one call twice.
        const followed = reflectApply(spliceTapFetch, thisArg, [target, init])
            .then((response) => overrideResponse(response, { redirected: true }));
        return logWhenSettled(followed, rule, url, method, {
            startedAt, redirectedTo: target, note: `Mocked ${status} redirect followed`
        });
    }

    // PER-41: a patched body is new, so the real response's length,
    // encoding and digests no longer describe it — a gzip response kept
    // `Content-Encoding: gzip` over the decoded, re-serialised JSON.
    const STALE_AFTER_PATCH = ['content-length', 'content-encoding', 'content-md5', 'digest'];

    function patchedHeaders(headers) {
        const out = objectCreate(null);
        headers.forEach((value, key) => {
            if (!contains(STALE_AFTER_PATCH, lower(String(key)))) out[key] = value;
        });
        return out;
    }

    // RC-10: a JSON MIME type as the WHATWG MIME Sniffing standard defines
    // it — application/json, text/json, or a "+json" subtype. text/json
    // responses were never patched.
    function isJsonMime(essence) {
        return isJsonMimeEssence(essence);
    }

    /**
     * PER-18 / PER-42: why a patch cannot apply, judged from the status and
     * headers alone, before any of the body is read — or null.
     */
    function patchSkipBeforeReading(real, method) {
        if (hasNoBody(real.status, method)) return 'Patch skipped — response has no body';
        const essence = mimeEssence(real.headers.get('content-type'));
        if (!isJsonMime(essence)) {
            return `Patch skipped — response is not a JSON object (${(essence || 'no content type').slice(0, 80)})`;
        }
        return null;
    }

    const EMPTY_HEADERS = Object.freeze({});

    // --- XHR delivery helpers (PER-16, PER-40, PER-47, PER-52) ---

    /** The type/subtype of a Content-Type value, lowercased ('' when absent). */
    function mimeEssence(contentType) {
        if (typeof contentType !== 'string') return '';
        const semi = indexOf(contentType, ';');
        return lower(trim(semi === -1 ? contentType : slice(contentType, 0, semi)));
    }

    function isXmlMime(essence) {
        return essence === 'text/xml' || essence === 'application/xml' || matches(/\+xml$/, essence);
    }

    // --- RC-6: XHR's text decoding ---
    //
    // A real response the XHR wrapper delivers (patch mode, a code
    // response's fallthrough, a mocked redirect's network hop) is decoded as
    // XHR decodes it: a byte order mark wins; then the overrideMimeType()
    // charset, else the response's; then, for responseType '' and an XML
    // type, the document's own XML declaration; else UTF-8. responseType
    // 'json' is always UTF-8. It was a bare UTF-8 TextDecoder: latin-1 text
    // came out as U+FFFD, and so did binary read through x-user-defined.

    const MIME_TOKEN_CHARS = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
    const MIME_VALUE_CHARS = /^[\t\x20-\x7e\x80-\xff]*$/;
    const isHttpSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r';

    /**
     * A MIME type as WHATWG MIME Sniffing parses one: its essence and the
     * first valid `charset` parameter (null for none), or null when the
     * value is not a MIME type. `charset = x` (spaces) is no charset.
     */
    function parseMimeType(value) {
        if (typeof value !== 'string') return null;
        const text = trimHttpWhitespace(value);
        const slash = indexOf(text, '/');
        if (slash <= 0) return null;
        const type = slice(text, 0, slash);
        let pos = slash + 1;
        while (pos < text.length && text[pos] !== ';') pos++;
        const subtype = trimHttpWhitespace(slice(text, slash + 1, pos));
        if (!matches(MIME_TOKEN_CHARS, type) || !matches(MIME_TOKEN_CHARS, subtype)) return null;
        let charset = null;
        while (pos < text.length) {
            pos++; // past ';'
            while (pos < text.length && isHttpSpace(text[pos])) pos++;
            const nameStart = pos;
            while (pos < text.length && text[pos] !== ';' && text[pos] !== '=') pos++;
            const name = lower(slice(text, nameStart, pos));
            if (pos >= text.length) break;
            if (text[pos] === ';') continue;
            pos++; // past '='
            if (pos >= text.length) break;
            let parameterValue = '';
            if (text[pos] === '"') {
                pos++;
                while (pos < text.length && text[pos] !== '"') {
                    if (text[pos] === '\\' && pos + 1 < text.length) pos++;
                    parameterValue += text[pos];
                    pos++;
                }
                while (pos < text.length && text[pos] !== ';') pos++;
            } else {
                const valueStart = pos;
                while (pos < text.length && text[pos] !== ';') pos++;
                parameterValue = trimHttpWhitespace(slice(text, valueStart, pos));
                if (parameterValue === '') continue;
            }
            if (charset === null && name === 'charset' && matches(MIME_VALUE_CHARS, parameterValue)) {
                charset = parameterValue;
            }
        }
        return { __proto__: null, essence: lower(type) + '/' + lower(subtype), charset };
    }

    // Labels the Encoding Standard maps to its "replacement" encoding, which
    // TextDecoder refuses: the whole body decodes to one U+FFFD.
    const REPLACEMENT_LABELS = ['csiso2022kr', 'hz-gb-2312', 'iso-2022-cn', 'iso-2022-cn-ext', 'iso-2022-kr', 'replacement'];
    const textDecoderDecode = NativeTextDecoder ? NativeTextDecoder.prototype.decode : null;
    const textDecoderEncodingGet = protoGetter(NativeTextDecoder, 'encoding');
    const stringFromCharCode = String.fromCharCode;
    const STREAM_DECODE = { __proto__: null, stream: true };

    /** The encoding a charset label names ('x-user-defined', 'replacement', or a TextDecoder name), or null. */
    function encodingForLabel(label) {
        if (typeof label !== 'string' || !NativeTextDecoder) return null;
        const name = lower(trimHttpWhitespace(label));
        if (name === 'x-user-defined') return name;
        if (contains(REPLACEMENT_LABELS, name)) return 'replacement';
        try {
            const decoder = new NativeTextDecoder(name);
            return textDecoderEncodingGet ? reflectApply(textDecoderEncodingGet, decoder, []) : name;
        } catch (e) {
            return null;
        }
    }

    /** x-user-defined: ASCII as it is, 0x80-0xFF to U+F780-U+F7FF. */
    function decodeUserDefined(bytes) {
        let text = '';
        const codes = [];
        for (let i = 0; i < bytes.length; i++) {
            const byte = bytes[i];
            codes[codes.length] = byte < 0x80 ? byte : 0xf700 + byte;
            if (codes.length === 4096) {
                text += reflectApply(stringFromCharCode, null, codes);
                codes.length = 0;
            }
        }
        return codes.length ? text + reflectApply(stringFromCharCode, null, codes) : text;
    }

    /** The encoding an XML declaration at the start of `bytes` names, or null. */
    function xmlDeclaredEncoding(bytes) {
        const head = decodeUserDefined(bytes.length > 1024 ? new NativeUint8Array(bytes.buffer, bytes.byteOffset, 1024) : bytes);
        const found = reflectApply(regexpExec, /^<\?xml\s[^>]*?\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/, [head]);
        if (!found) return null;
        return encodingForLabel(found[1] !== undefined ? found[1] : found[2]);
    }

    /**
     * A streaming decoder for an XHR response's bytes. `charset`: the
     * overrideMimeType() or response charset label (null for none);
     * `sniffXml`: responseType '' with an XML type, where the declaration
     * names the encoding. `push(bytes)` returns the text those bytes end
     * (it may hold back the first few until it has seen the BOM or the
     * declaration); `end()` returns the rest.
     */
    function createXhrDecoder(charset, sniffXml, utf8Only) {
        let encoding = null;
        let decoder = null;
        let held = null;
        let replaced = false;
        function choose(head, final) {
            if (head.length < 3 && !final) return false;
            let skip = 0;
            const b0 = head[0];
            const b1 = head[1];
            if (b0 === 0xef && b1 === 0xbb && head[2] === 0xbf) { encoding = 'utf-8'; skip = 3; }
            else if (!utf8Only && b0 === 0xfe && b1 === 0xff) { encoding = 'utf-16be'; skip = 2; }
            else if (!utf8Only && b0 === 0xff && b1 === 0xfe) { encoding = 'utf-16le'; skip = 2; }
            else if (utf8Only) encoding = 'utf-8';
            else {
                encoding = encodingForLabel(charset);
                if (encoding === null && sniffXml) {
                    if (!final && head.length < 1024 && indexOf(decodeUserDefined(head), '>') === -1) {
                        encoding = null;
                        return false;
                    }
                    encoding = xmlDeclaredEncoding(head);
                }
                if (encoding === null) encoding = 'utf-8';
            }
            if (encoding !== 'x-user-defined' && encoding !== 'replacement') {
                decoder = new NativeTextDecoder(encoding, { __proto__: null, ignoreBOM: true });
            }
            held = skip ? new NativeUint8Array(head.buffer, head.byteOffset + skip, head.length - skip) : head;
            return true;
        }
        function run(bytes, final) {
            if (encoding === 'x-user-defined') return decodeUserDefined(bytes);
            if (encoding === 'replacement') {
                if (replaced || bytes.length === 0) return '';
                replaced = true;
                return '�';
            }
            return final
                ? reflectApply(textDecoderDecode, decoder, [bytes])
                : reflectApply(textDecoderDecode, decoder, [bytes, STREAM_DECODE]);
        }
        function join(a, b) {
            if (!a || a.length === 0) return b;
            const out = new NativeUint8Array(a.length + b.length);
            out.set(a, 0);
            out.set(b, a.length);
            return out;
        }
        return {
            __proto__: null,
            push(chunk) {
                const bytes = new NativeUint8Array(chunk.buffer || chunk, chunk.byteOffset || 0, chunk.byteLength);
                if (encoding === null) {
                    held = join(held, bytes);
                    if (!choose(held, false)) return '';
                    const first = held;
                    held = null;
                    return run(first, false);
                }
                return run(bytes, false);
            },
            end() {
                if (encoding === null) {
                    choose(held || new NativeUint8Array(0), true);
                    const first = held;
                    held = null;
                    return run(first, true);
                }
                return run(new NativeUint8Array(0), true);
            }
        };
    }

    /** A header's value from a plain header object, by name in any letter case. */
    function headerValue(headers, name) {
        if (!headers) return undefined;
        const names = objectKeys(headers);
        for (let i = 0; i < names.length; i++) {
            if (lower(names[i]) === name) return headers[names[i]];
        }
        return undefined;
    }

    // PER-52: what a fetch mock already does — no body for 204/205/304, for
    // a status the Response constructor cannot carry, or for HEAD. An XHR
    // mock of a 204 delivered the configured body.
    function hasNoBody(status, method) {
        return method === 'HEAD' || contains(NULL_BODY_STATUSES, status) || !(status >= 200 && status <= 599);
    }

    // PER-16: the size an upload progress event reports for a request body.
    function bodyByteLength(body) {
        try {
            if (typeof body === 'string') return new TextEncoder().encode(body).byteLength;
            if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
            if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
            if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
                return new TextEncoder().encode(body.toString()).byteLength;
            }
            if (NativeFormData && body instanceof NativeFormData) return multipartByteLength(body);
        } catch (e) {
            // Unknown size: reported as 0.
        }
        return 0;
    }

    // RC-7: the size of a FormData as Chrome encodes it (multipart/form-data
    // with a 38-character boundary): per entry a delimiter line, the
    // Content-Disposition (name escaped, newlines normalised to CRLF; a file
    // adds its filename and Content-Type), a blank line, the value (CRLF
    // newlines) and CRLF; then the closing delimiter. Uploads of a FormData
    // reported 0 bytes.
    const MULTIPART_BOUNDARY_LENGTH = 38; // '----WebKitFormBoundary' + 16
    const DELIMITER_LENGTH = 2 + MULTIPART_BOUNDARY_LENGTH + 2; // '--' boundary CRLF

    /** Bytes `text` gains when each lone CR or LF becomes CRLF. */
    function loneNewlines(text) {
        let count = 0;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (c === '\r') {
                if (text[i + 1] === '\n') i++;
                else count++;
            } else if (c === '\n') {
                count++;
            }
        }
        return count;
    }

    /** UTF-8 length of a multipart header value: '"', CR and LF become %22, %0D, %0A. */
    function escapedLength(text) {
        let extra = 0;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (c === '"' || c === '\r' || c === '\n') extra += 2;
        }
        return utf8ByteLength(text) + extra;
    }

    function multipartByteLength(formData) {
        let total = 0;
        const entries = reflectApply(formDataEntries, formData, []);
        for (let step = entries.next(); !step.done; step = entries.next()) {
            const name = step.value[0];
            const value = step.value[1];
            // The name's newlines are normalised (one CRLF each), then escaped (%0D%0A).
            const nameLength = escapedLength(name) + loneNewlines(name) * 3;
            total += DELIMITER_LENGTH + 39 /* 'Content-Disposition: form-data; name=""' */ + nameLength;
            if (typeof value === 'string') {
                total += 4 + utf8ByteLength(value) + loneNewlines(value);
            } else {
                const type = value.type === '' ? 'application/octet-stream' : value.type;
                total += 13 /* '; filename=""' */ + escapedLength(value.name) + 2 + 14 /* 'Content-Type: ' */ + utf8ByteLength(type) + 4 + value.size;
            }
            total += 2;
        }
        return total + 2 + MULTIPART_BOUNDARY_LENGTH + 4; // '--' boundary '--' CRLF
    }

    /** UTF-8 bytes of `text` (lone surrogates as U+FFFD), or null without TextEncoder. */
    function utf8Bytes(text) {
        try {
            return new TextEncoder().encode(text);
        } catch (e) {
            return null;
        }
    }

    function utf8ByteLength(text) {
        const bytes = utf8Bytes(text);
        return bytes ? bytes.byteLength : text.length;
    }

    /**
     * RC-7: the length XHR expects a body to have — Content-Length, but
     * only when the body is not content-encoded: Chrome's loaded counts
     * decoded bytes, so an encoded body's length is not computable (0).
     */
    function expectedLengthOf(contentLength, contentEncoding) {
        if (contentEncoding !== null && contentEncoding !== undefined && `${contentEncoding}` !== '') return 0;
        if (contentLength === null || contentLength === undefined) return 0;
        const text = trimHttpWhitespace(`${contentLength}`);
        return matches(/^[0-9]+$/, text) ? Number(text) : 0;
    }

    function realExpectedLength(response) {
        return expectedLengthOf(response.headers.get('content-length'), response.headers.get('content-encoding'));
    }

    /**
     * A mock's expected length: its own Content-Length header when it sets
     * one, else its body's length (it is a complete body, as a server with
     * a Content-Length sends); none when it claims a Content-Encoding.
     */
    function mockExpectedLength(headers, bytes) {
        const encoding = headerValue(headers, 'content-encoding');
        const length = headerValue(headers, 'content-length');
        if (length === undefined || length === null) return expectedLengthOf(bytes, encoding);
        return expectedLengthOf(length, encoding);
    }

    // PER-47: DOMParser's input is a Trusted Types sink, so on a page that
    // enforces Trusted Types a mocked 'document' response was refused — a
    // policy violation in the console — and the page got the raw string. A
    // private pass-through policy (its createHTML is reachable only from
    // here) lets the mock's own markup through. If the page restricts policy
    // names, none can be made: the document is then built without an HTML
    // sink, with the text as its body's content.
    const DOM_PARSER_TYPES = ['text/html', 'text/xml', 'application/xml', 'application/xhtml+xml', 'image/svg+xml'];
    const NativeDOMParser = typeof DOMParser !== 'undefined' ? DOMParser : null;
    const domParse = NativeDOMParser && NativeDOMParser.prototype.parseFromString;
    const trustedTypesFactory = window.trustedTypes && typeof window.trustedTypes.createPolicy === 'function'
        ? window.trustedTypes
        : null;
    const ttCreatePolicy = trustedTypesFactory && trustedTypesFactory.createPolicy;
    const ttCreateHTML = window.TrustedTypePolicy ? window.TrustedTypePolicy.prototype.createHTML : null;
    let ttPolicy; // undefined: not tried yet; null: the page refused it

    /** The parser input for `text`, or null when this page will not accept one. */
    function parserInput(text) {
        if (!trustedTypesFactory) return text;
        if (ttPolicy === undefined) {
            try {
                ttPolicy = reflectApply(ttCreatePolicy, trustedTypesFactory,
                    ['splicetap-mock', { __proto__: null, createHTML: (s) => s }]);
            } catch (e) {
                ttPolicy = null;
            }
        }
        if (!ttPolicy) return null;
        return ttCreateHTML ? reflectApply(ttCreateHTML, ttPolicy, [text]) : ttPolicy.createHTML(text);
    }

    /**
     * PER-40: the Document an XHR exposes for an HTML or XML response, or
     * null for any other type, as natively. Never a string (PER-47).
     * RC-8: `url` (the response's URL) is the document's URL.
     */
    function buildDocument(text, essence, url) {
        const html = essence === 'text/html';
        if (!html && !isXmlMime(essence)) return null;
        const type = contains(DOM_PARSER_TYPES, essence) ? essence : 'application/xml';
        const input = parserInput(text);
        if (input !== null && domParse) {
            try {
                return withDocumentUrl(reflectApply(domParse, new NativeDOMParser(), [input, type]), url);
            } catch (e) {
                // Fall through to the sink-free document.
            }
        }
        try {
            const doc = document.implementation.createHTMLDocument('');
            doc.body.textContent = text;
            return withDocumentUrl(doc, url);
        } catch (e) {
            return null;
        }
    }

    // RC-8: a document built for an XHR response reports the response's
    // URL — doc.URL, doc.documentURI, and every node's baseURI (against
    // the first <base href> of an HTML document) — through the Document
    // and Node prototypes' getters, which read a WeakMap; hooked on first
    // use, as Response's are (RC-12). It had the page's URL (DOMParser's).
    // No API sets a document's URL, so what elements resolve internally
    // (a.href, img.src, form.action…) still uses the page's.
    const xhrDocumentUrls = new NativeWeakMap();
    const DOCUMENT_URL_GETTERS = ['URL', 'documentURI'];
    const ownerDocumentGet = protoGetter(window.Node, 'ownerDocument');
    const documentQuerySelector = window.Document && window.Document.prototype
        ? window.Document.prototype.querySelector
        : null;
    const elementGetAttribute = window.Element && window.Element.prototype
        ? window.Element.prototype.getAttribute
        : null;
    let documentUrlHooked = false;

    function withDocumentUrl(doc, url) {
        if (!doc || typeof url !== 'string' || url === '') return doc;
        reflectApply(weakMapSet, xhrDocumentUrls, [doc, url]);
        if (!documentUrlHooked) {
            documentUrlHooked = true;
            const documentProto = window.Document && window.Document.prototype;
            for (let i = 0; i < DOCUMENT_URL_GETTERS.length; i++) {
                const name = DOCUMENT_URL_GETTERS[i];
                hookGetter(documentProto, name, (current) => namedGetter(name, (self) => {
                    const own = reflectApply(weakMapGet, xhrDocumentUrls, [self]);
                    return own !== undefined ? own : reflectApply(current, self, []);
                }));
            }
            hookGetter(window.Node && window.Node.prototype, 'baseURI', (current) => namedGetter('baseURI', (self) => {
                const base = responseBaseUrl(self);
                return base !== null ? base : reflectApply(current, self, []);
            }));
        }
        return doc;
    }

    /** RC-8: a node's base URL when its document was built for a response, else null. */
    function responseBaseUrl(node) {
        const type = nodeTypeOf(node);
        if (type === 0) return null;
        let doc = node;
        if (type !== NODE_DOCUMENT) {
            try {
                doc = ownerDocumentGet ? reflectApply(ownerDocumentGet, node, []) : null;
            } catch (e) {
                return null;
            }
        }
        const url = doc ? reflectApply(weakMapGet, xhrDocumentUrls, [doc]) : undefined;
        if (url === undefined) return null;
        if (documentKind(doc) === 'html' && documentQuerySelector && elementGetAttribute) {
            try {
                const base = reflectApply(documentQuerySelector, doc, ['base[href]']);
                if (base) return new NativeURL(reflectApply(elementGetAttribute, base, ['href']), url).href;
            } catch (e) {
                // An unparseable base: the document's URL.
            }
        }
        return url;
    }

    // --- F4: code responses ---
    //
    // A mock with response.mode 'code' runs the rule's code — the body of an
    // async function of `request` — and serves what it returns through the
    // same response builders as a static mock. It runs only while Settings
    // allow it; otherwise, and whenever it cannot run, the request goes to the
    // network with a note in the log.
    //
    // SWS-4: the code no longer runs here. It used to be compiled in the page
    // with the AsyncFunction constructor; it now runs as a user script in the
    // USER_SCRIPT world (src/code-bridge.js, registered by the background
    // through Chrome's User Scripts API), and this frame asks it for a run
    // over the document. Nothing is compiled in the page.

    const CODE_OFF_NOTE = 'Code responses are turned off in Settings';
    // Chrome 120-137 has no per-extension switch: Developer mode allows user
    // scripts. Before 135 a page open when it was turned on needs a reload
    // (no userScripts.execute to reach it).
    const CODE_UNAVAILABLE_NOTE = "Code responses need Chrome's \u201cAllow User Scripts\u201d for SpliceTap (chrome://extensions \u2192 SpliceTap \u2192 Details; Developer mode before Chrome 138). Before Chrome 135, reload pages that were open when you turned it on";
    const CODE_STALE_NOTE = 'This code response changed after the page loaded; reload the page to use it';
    const CODE_THREW_NOTE = 'Code response threw: ';
    const CODE_INVALID_NOTE = CODE_THREW_NOTE + 'SyntaxError: the code does not parse; open the rule to fix it';
    const CODE_MESSAGE_MAX = 150;
    const ENVELOPE_KEYS = ['status', 'headers', 'body'];

    const CODE_PING_EVENT = '__splicetap_code_ping__';
    const CODE_RUN_EVENT = '__splicetap_code_run__';
    const CODE_RESULT_EVENT = '__splicetap_code_result__';
    const CODE_RUN_TIMEOUT_MS = 30000;

    function noteRecord(note) {
        const record = objectCreate(null);
        record.note = note;
        return record;
    }

    function codeThrewNote(error) {
        let message;
        try {
            message = error !== null && typeof error === 'object' && 'message' in error ? `${error.message}` : `${error}`;
        } catch (e) {
            message = 'an unreadable error';
        }
        return CODE_THREW_NOTE + slice(message, 0, CODE_MESSAGE_MAX);
    }

    /** Is the bridge in this document? It cancels the ping, synchronously. */
    function bridgePresent() {
        const ping = new NativeCustomEvent(CODE_PING_EVENT, { __proto__: null, cancelable: true });
        return reflectApply(eventDispatch, document, [ping]) === false;
    }

    // seq -> resolve, for runs the bridge has not answered yet.
    const codeRuns = new NativeMap();
    let codeSeq = 0;
    document.addEventListener(CODE_RESULT_EVENT, (event) => {
        const detail = eventDetail(event);
        const seq = ownValue(detail, 'seq');
        const resolve = reflectApply(mapGet, codeRuns, [seq]);
        if (typeof resolve !== 'function') return;
        reflectApply(mapDelete, codeRuns, [seq]);
        resolve(toNullProto(detail));
    }, true);

    /** One run of the rule's code in the bridge: resolves the bridge's answer record. */
    function bridgeRun(rule, key, request, seen) {
        return new Promise((resolve) => {
            const seq = ++codeSeq;
            const timer = setTimeout(() => {
                reflectApply(mapDelete, codeRuns, [seq]);
                resolve(noteRecord('Code response did not answer within 30 s'));
            }, CODE_RUN_TIMEOUT_MS);
            reflectApply(mapSet, codeRuns, [seq, (answer) => { clearTimeout(timer); resolve(answer); }]);
            const ask = objectCreate(null);
            ask.seq = seq;
            ask.ruleId = rule && typeof rule.id === 'string' ? rule.id : '';
            ask.key = key;
            ask.request = request;
            if (seen !== undefined) ask.response = seen; // feature 11: the real answer
            emit(CODE_RUN_EVENT, ask);
        });
    }

    /**
     * The rule's code as an async function of `request` that runs it in the
     * bridge — or a {note} record: code responses are off, or the bridge is
     * not in this page (the user has not allowed user scripts).
     */
    function codeFunction(rule, key) {
        if (!tmState.settings || tmState.settings.allowCodeResponses !== true) return noteRecord(CODE_OFF_NOTE);
        if (!bridgePresent()) return noteRecord(CODE_UNAVAILABLE_NOTE);
        return (request, seen) => bridgeRun(rule, key, request, seen);
    }

    /** A request body as text for code: text, bytes (UTF-8), URLSearchParams or a Blob; else null. */
    async function bodyTextForCode(body) {
        const kind = bodyKind(body);
        if (kind === 'URLSearchParams') return body.toString();
        if (kind === 'Blob') {
            try {
                return await body.text();
            } catch (e) {
                return null;
            }
        }
        return bodyAsText(body);
    }

    /** The text a fetch would send, for code (null when it has none, or none as text). */
    async function fetchBodyTextForCode(resource, config, isRequestObj, method) {
        if (method === 'GET' || method === 'HEAD') return null;
        if (config && config.body !== undefined) return bodyTextForCode(config.body);
        if (!isRequestObj || resource.body === null) return null;
        try {
            return await resource.clone().text();
        } catch (e) {
            return null;
        }
    }

    /**
     * What the code receives: {url, method, headers, body, json}, built fresh
     * for every call so nothing persists between requests through it. `url`
     * is absolute, `headers` a plain object with lowercase names, `body` the
     * text sent or null, `json` the body parsed (undefined when it is not JSON).
     */
    function codeRequest(url, method, headers, bodyText) {
        const plainHeaders = {};
        const names = headers ? objectKeys(headers) : [];
        for (let i = 0; i < names.length; i++) plainHeaders[lower(names[i])] = `${headers[names[i]]}`;
        let json;
        if (typeof bodyText === 'string') {
            try {
                json = jsonParse(bodyText);
            } catch (e) {
                json = undefined;
            }
        }
        return { url, method, headers: plainHeaders, body: typeof bodyText === 'string' ? bodyText : null, json };
    }

    /** {status?, headers?, body}: an object whose own keys are only those, with `body`. */
    function isEnvelope(value) {
        if (value === null || typeof value !== 'object' || isArray(value) || !hasOwn(value, 'body')) return false;
        const keys = objectKeys(value);
        for (let i = 0; i < keys.length; i++) if (!contains(ENVELOPE_KEYS, keys[i])) return false;
        return !hasOwn(value, 'status') || typeof value.status === 'number';
    }

    /** A returned headers value (a plain object or a Headers) as a null-prototype record. */
    function codeHeaders(value) {
        const out = objectCreate(null);
        if (value === null || typeof value !== 'object') return out;
        if (value instanceof Headers) {
            value.forEach((v, k) => { out[k] = v; });
            return out;
        }
        const names = objectKeys(value);
        for (let i = 0; i < names.length; i++) out[names[i]] = `${value[names[i]]}`;
        return out;
    }

    /**
     * What the code returned, as a response record {status, statusText,
     * headers, text}: status 200 unless the envelope gives an integer
     * 100–999; Content-Type JSON for an object or array body, else
     * text/plain, unless set; the x-splicetap markers as for static mocks.
     */
    function codeResponse(value, rule) {
        let status = 200;
        let headers = null;
        let body = value;
        if (isEnvelope(value)) {
            const given = value.status;
            if (typeof given === 'number' && given % 1 === 0 && given >= 100 && given <= 999) status = given;
            headers = codeHeaders(value.headers);
            body = value.body;
        }
        let text;
        let json = false;
        if (typeof body === 'string') {
            text = body;
        } else if (body === undefined || body === null) {
            text = '';
        } else if (typeof body === 'object') {
            text = jsonStringify(body);
            json = true;
        } else {
            text = `${body}`;
        }
        const out = objectCreate(null);
        out.envelope = body !== value || isEnvelope(value);
        out.status = status;
        out.statusText = status === 200 ? 'OK' : '';
        out.headers = withDefaultContentType(headers, json ? 'application/json' : 'text/plain');
        out.headers['x-splicetap'] = 'true';
        out.headers['x-splicetap-rule'] = ruleMarker(rule);
        out.text = typeof text === 'string' ? text : '';
        return out;
    }

    /**
     * Run compiled code: a response record, or a {note} record when it threw
     * (or returned something that cannot be a response).
     */
    async function runCode(fn, request, rule, seen) {
        const answer = await runRaw(fn, request, seen);
        if (answer.note !== undefined) return answer;
        try {
            return codeResponse(answer.value, rule);
        } catch (error) {
            return noteRecord(codeThrewNote(error));
        }
    }

    /** What the code returned, as { value }, or a {note} record. */
    async function runRaw(fn, request, seen) {
        try {
            const answer = await fn(request, seen);
            if (ownValue(answer, 'note') !== undefined) return answer;
            if (ownValue(answer, 'missing') === true) return noteRecord(CODE_STALE_NOTE);
            if (ownValue(answer, 'invalid') === true) return noteRecord(CODE_INVALID_NOTE);
            if (ownValue(answer, 'ok') !== true) return noteRecord(CODE_THREW_NOTE + slice(`${ownValue(answer, 'error')}`, 0, CODE_MESSAGE_MAX));
            const out = objectCreate(null);
            out.value = ownValue(answer, 'value');
            return out;
        } catch (error) {
            return noteRecord(codeThrewNote(error));
        }
    }

    // PER-17: the native timeout setter, to hand a delayed request only the
    // time its xhr.timeout has left.
    const nativeTimeoutAccessor = (originalXHR && originalXHR.prototype &&
        Object.getOwnPropertyDescriptor(originalXHR.prototype, 'timeout')) || null;

    // Everything newer than 0.1.0 that happens to a call: src/pipeline.js.
    const stringReplaceChars = (text, bad, put) => {
        let out = '';
        for (let i = 0; i < text.length; i++) out += contains(bad, text[i]) ? put : text[i];
        return out;
    };
    const joinText = (list, separator) => {
        let out = '';
        for (let i = 0; i < list.length; i++) out += (i > 0 ? separator : '') + list[i];
        return out;
    };
    const plainHeaders = (headers) => {
        const record = {};
        headers.forEach((value, key) => { record[key] = value; });
        return record;
    };
    const pipeline = spliceTapGlobalsReady && sharedPipeline ? sharedPipeline.createPipeline({
        abortError, absoluteHref, askHold, buildMockResponse, codeFunction, codeRequest, computeRedirectUrl, decodeUtf8, findRule,
        hasNoBody, headerValue, isJsonMime, logInterception, matches, mimeEssence, overrideResponse, patchedHeaders,
        patchSkipReason, plainBody, preferBodyText, readCapped, reasonPhrase, renderBody, renderPatch, resolveUrl, responseTypeFor,
        rewriteRequestBody, ruleMarker, runCode, runRaw, seenReal, seenRule, sleepAbortable, slice, utf8Bytes, withDefaultContentType,
        jsonMergePatchText,
        applyAnswerOps: sharedPatch.applyAnswerOps,
        replaceText: sharedPatch.replaceText,
        splitArray: sharedPatch.splitArray,
        seeded: sharedPatch.seeded,
        ask: askLater,
        tell: tellRelay,
        exec: (regex, text) => reflectApply(regexpExec, regex, [text]),
        fileName: (name) => stringReplaceChars(`${name}`, ['"', '\\', '\r', '\n'], '_'),
        join: joinText,
        plainHeaders,
        plainRecord: (record) => objectAssign({}, record),
        upper: (text) => reflectApply(stringToUpperCase, text, []),
        lower
    }) : null;

    // --- INTERCEPTOR: FETCH ---
    if (spliceTapGlobalsReady) {
        // Sync outer wrapper: P-1/P-2. Bails to the real fetch, with zero
        // extra allocation, before any promise/array/object is created, for
        // the common "installed but nothing to do" case. A shaky network has no
        // rule dependency, so it must still gate this bail (correctness).
        // PER-7: named and sized like the native fetch (name 'fetch', length 1).
        // SWS-6: method syntax, so it has no `prototype` and `new fetch()`
        // throws, as the native one.
        spliceTapFetch = ({
            fetch(...args) {
                callsMade++;
                if (!stateApplied) {
                    if (!mayHold()) return reflectApply(originalFetch, this, args); // RA-1
                    const held = snapshotFetchArgs(this, args); // EARLY
                    return isArray(held) ? heldFetch(this, held) : held;
                }
                if (!tmState.active || (!tmState.hasRules && !isCaptureArmed())) {
                    return originalFetch.apply(this, args);
                }
                const call = snapshotFetchArgs(this, args);
                return isArray(call) ? reflectApply(handleInterceptedFetch, this, [Date.now(), call, false]) : call;
            }
        }).fetch;

        // BUG-1: the request as it is at the call. Native fetch() copies the
        // init — its headers and body — before it returns; the interceptor
        // may wait (for the first state, a body read, a delay) before the
        // request leaves, and used to send whatever the page's shared init
        // object held by then.
        //
        // RC-2: which members are read is the browser's business, not a list
        // here: a fixed list dropped every member it lacked
        // (targetAddressSpace, privateToken, browsingTopics,
        // adAuctionHeaders, sharedStorageWritable, and whatever comes next),
        // so Chrome never saw them. The init is read once, by the browser's
        // own Request constructor through a recording proxy; what it read is
        // what the copy holds, and what is passed on.
        //
        // RC-1: fetch() never throws: arguments that constructor refuses go to
        // the native fetch with what was read (a member whose getter threw
        // throws again), so the page gets the browser's own rejection, with
        // the browser's own message.
        const requestGetter = (name) => (objectGetOwnPropertyDescriptor(NativeRequest.prototype, name) || EMPTY_RECORD).get;
        const requestUrlOf = requestGetter('url');
        const requestMethodOf = requestGetter('method');
        const requestHeadersOf = requestGetter('headers');
        const requestBodyOf = requestGetter('body');
        const requestBodyUsed = requestGetter('bodyUsed');
        const requestClone = NativeRequest.prototype.clone;
        const NativeProxy = Proxy;
        const reflectGet = Reflect.get;

        /** A Request object of this realm's (a brand check, not instanceof: no page code runs). */
        function isRequestObject(value) {
            if (value === null || typeof value !== 'object' || !requestUrlOf) return false;
            try {
                reflectApply(requestUrlOf, value, []);
                return true;
            } catch (e) {
                return false;
            }
        }

        /** A Request whose body native fetch() would take, unread and unused. */
        function hasUnusedBody(request) {
            try {
                return !reflectApply(requestBodyUsed, request, []) &&
                    (!requestBodyOf || reflectApply(requestBodyOf, request, []) !== null);
            } catch (e) {
                return false;
            }
        }

        /**
         * The call's arguments as they are now ([resource, init, ...rest]),
         * or — when fetch() itself must answer — its promise.
         */
        function snapshotFetchArgs(thisArg, args) {
            try {
                return snapshotFetchCall(thisArg, args);
            } catch (e) {
                // Not expected: leave the call to the browser.
                return reflectApply(originalFetch, thisArg, args);
            }
        }

        function snapshotFetchCall(thisArg, args) {
            const input = args[0];
            const init = args[1];
            const inputIsRequest = isRequestObject(input);
            let resource = input;
            if (!inputIsRequest) {
                if (args.length === 0 || typeof input === 'symbol') return reflectApply(originalFetch, thisArg, args);
                // Converted once, as fetch does: a URL object changed after
                // the call does not change the request.
                try {
                    resource = `${input}`;
                } catch (error) {
                    return Promise.reject(error);
                }
            }
            const out = [resource];
            for (let i = 1; i < args.length; i++) out[i] = args[i];
            if (init === undefined || init === null) {
                // A Request's body is the call's: taken now, as fetch() does
                // (request.bodyUsed is true once it returns).
                if (inputIsRequest && hasUnusedBody(input)) out[0] = takeRequest(input);
                return out;
            }
            if (typeof init !== 'object' && typeof init !== 'function') {
                return reflectApply(originalFetch, thisArg, [resource, init]); // not a RequestInit: the browser says so
            }

            const reads = objectCreate(null);
            const keys = [];
            let failedKey = null;
            let failure;
            const recorder = new NativeProxy(init, {
                __proto__: null,
                get(target, key) {
                    let value;
                    try {
                        value = reflectGet(target, key);
                    } catch (error) {
                        if (typeof key === 'string') {
                            failedKey = key;
                            failure = error;
                        }
                        throw error;
                    }
                    if (typeof key !== 'string') return value;
                    if (!hasOwn(reads, key)) keys[keys.length] = key;
                    reads[key] = value;
                    // The body is copied below, not here: a stream would be
                    // taken, and an object's toString would run twice.
                    return key === 'body' ? undefined : value;
                }
            });
            const takesInputBody = inputIsRequest && hasUnusedBody(input);
            let checked;
            try {
                // A Request whose body is not the call's to take is checked
                // through a clone, so the check takes nothing.
                const checkInput = inputIsRequest ? (takesInputBody ? reflectApply(requestClone, input, []) : input) : resolveUrl(resource);
                checked = new NativeRequest(checkInput, recorder);
            } catch (error) {
                return replayToNative(thisArg, inputIsRequest ? input : resource, keys, reads, failedKey, failure);
            }

            const copy = objectCreate(null);
            for (let i = 0; i < keys.length; i++) {
                const value = reads[keys[i]];
                if (value !== undefined) copy[keys[i]] = value;
            }
            if (copy.method !== undefined && requestMethodOf) copy.method = reflectApply(requestMethodOf, checked, []);
            // The headers as the constructor read them (the page's own
            // object, record or list is not read again).
            if (copy.headers !== undefined && requestHeadersOf) copy.headers = reflectApply(requestHeadersOf, checked, []);
            if (copy.body !== undefined) copy.body = snapshotBody(copy.body);
            const hops = reflectApply(weakMapGet, redirectInitHops, [init]);
            if (hops !== undefined) copy[REDIRECT_HOPS] = hops;
            out[1] = copy;
            if (takesInputBody && (copy.body === undefined || copy.body === null)) {
                out[0] = takeRequest(input); // the input's body is the call's (see above)
            }
            return out;
        }

        /** The page's Request, its body taken by a copy (bodyUsed is now true, as natively). */
        function takeRequest(request) {
            const taken = new NativeRequest(request);
            reflectApply(weakMapSet, takenRequests, [taken, request]);
            return taken;
        }

        /**
         * RC-1: what fetch() answers for arguments the Request constructor
         * refused: the same members, read once already, given to the native
         * fetch — its rejection, its message.
         */
        function replayToNative(thisArg, input, keys, reads, failedKey, failure) {
            const replay = objectCreate(null);
            for (let i = 0; i < keys.length; i++) replay[keys[i]] = reads[keys[i]];
            if (failedKey !== null) {
                const thrown = failure;
                defineProperty(replay, failedKey, {
                    __proto__: null, enumerable: true, configurable: true, get() { throw thrown; }
                });
            }
            return reflectApply(originalFetch, thisArg, [input, replay]);
        }
        defineProperty(spliceTapFetch, 'length', { __proto__: null, value: 1 });
        maskNative(spliceTapFetch);
        window.fetch = spliceTapFetch;

        /** EARLY: a fetch made before the first state, held for it. */
        async function heldFetch(thisArg, args) {
            const startedAt = Date.now();
            const init = args[1];
            const signal = (init && init.signal) || (args[0] instanceof NativeRequest ? requestSignal(args[0]) : null);
            await holdForState(signal);
            if (!tmState.active || (!tmState.hasRules && !isCaptureArmed())) {
                return reflectApply(originalFetch, thisArg, args);
            }
            return reflectApply(handleInterceptedFetch, thisArg, [startedAt, args, true]);
        }

        // `held` (EARLY): the call waited for the first state since
        // `startedAt`, so every log entry carries elapsedMs.
        async function handleInterceptedFetch(startedAt, args, held) {
            if (tmState._observe === 0) return reflectApply(interceptFetch, this, [startedAt, args, held, null]);
            // Seen from inside the promise the page gets, so a rejection the
            // page does not handle is still the page's own.
            const seen = beginSeen('fetch');
            seen.at = startedAt;
            try {
                const response = await reflectApply(interceptFetch, this, [startedAt, args, held, seen]);
                seenResponse(seen, response);
                return response;
            } catch (error) {
                seenFailure(seen, error);
                throw error;
            }
        }

        async function interceptFetch(startedAt, args, held, seen) {
            let [resource, config] = args;
            let isRequestObj = resource instanceof NativeRequest;
            const isURLObj = resource instanceof NativeURL;
            // Q-6: fetch(new URL(...)) previously left `url` as a non-string
            // object, breaking matchUrl's .toLowerCase() and later crashing
            // logInterception's postMessage/CustomEvent with a DataCloneError.
            const rawUrl = isRequestObj ? resource.url : (isURLObj ? resource.href : String(resource));
            // PER-8: match, redirect and fill {{request.url}} with the
            // absolute URL; rawUrl is the fallback for relative patterns.
            const url = resolveUrl(rawUrl);
            const method = ((config && config.method) || (isRequestObj && resource.method) || 'GET').toUpperCase();
            const self = this;

            // Q-13: honor AbortController/signal on the mock/patch paths (the
            // real originalFetch calls below already honor it themselves).
            const signal = (config && config.signal) || (isRequestObj ? requestSignal(resource) : null);
            if (signal && signal.aborted) {
                return Promise.reject(abortError(signal));
            }

            // 2. Read request headers into a lowercase-keyed plain object —
            // only if some enabled rule actually has a header condition (P-3).
            let headers = tmState._anyRuleUsesHeaders
                ? collectRequestHeaders(resource, config, isRequestObj)
                : EMPTY_HEADERS;

            // 3. Body text: only read it if some enabled rule needs graphql
            //    matching (perf: avoid consuming/reading the body otherwise).
            //    B2-F7: or has a payload condition.
            // RA-2: and only when such a rule's URL and method match this
            // request — a rule for one endpoint made every fetch wait.
            let bodyText = null;
            if ((tmState._anyRuleUsesGraphQL || tmState._anyRuleUsesPayload) && bodyConditionApplies(url, rawUrl, method)) {
                bodyText = await readBodyText(resource, config, isRequestObj);
                if (bodyText === null) {
                    log('A rule matches on the request body, but this request body could not be read as text', { url, method });
                }
            }

            if (seen) {
                seen.credentials = (config && config.credentials) || (isRequestObj ? resource.credentials : 'same-origin');
                seenRequest(seen, url, method, headers, bodyText, config && config.body !== undefined ? config.body : (isRequestObj && method !== 'GET' && method !== 'HEAD' ? resource : null));
            }

            if (tmState._whole && pipeline && !(config && config[REDIRECT_HOPS])) {
                const call = fetchCall(self, args, { __proto__: null, startedAt, resource, config, isRequestObj, rawUrl, url, method, signal, bodyText, seen });
                const taken = pipeline.takesWhole(call);
                if (taken && relayAlive()) return pipeline.whole(call, taken);
            }

            // F3: the request-body pass, before the main first-match, which
            // then sees the new body and Content-Type. Not on a mocked
            // redirect's next hop: a browser re-sends the body it already had.
            let bodyRule = null;
            let bodyNote = null;
            if (tmState._hasRequestBodyRules && method !== 'GET' && method !== 'HEAD' && !(config && config[REDIRECT_HOPS])) {
                const candidate = findRule({ url, method, headers, bodyText }, rawUrl, 'requestBody', true);
                const rewritten = candidate && relayAlive()
                    ? await rewriteFetchBody(candidate, resource, config, isRequestObj, url, method)
                    : null;
                if (rewritten) {
                    bodyRule = candidate;
                    bodyNote = rewritten.note;
                    log(`${bodyNote}: ${method} ${url} (Rule: ${candidate.name})`);
                    if (rewritten.args) {
                        args = rewritten.args;
                        resource = args[0];
                        config = args[1];
                        isRequestObj = false;
                        if (tmState._anyRuleUsesHeaders) headers = collectRequestHeaders(resource, config, false);
                        if ((tmState._anyRuleUsesGraphQL || tmState._anyRuleUsesPayload) && bodyConditionApplies(url, rawUrl, method)) {
                            bodyText = await readBodyText(resource, config, false);
                        }
                        if (seen) seen.sent = { __proto__: null, body: bodyText };
                    }
                }
            }

            const context = { __proto__: null, startedAt, resource, config, isRequestObj, rawUrl, url, method, signal, headers, bodyText, held, seen };
            const outcome = reflectApply(fetchMainPass, this, [args, context]);
            // Logged once the page has its answer, like a delay (PER-56).
            return bodyRule ? logWhenSettled(outcome, bodyRule, url, method, { startedAt, note: bodyNote }) : outcome;
        }

        /** A fetch as src/pipeline.js takes it (see its header). */
        function fetchCall(thisArg, args, context) {
            const { startedAt, resource, config, isRequestObj, rawUrl, url, method, signal, bodyText } = context;
            const call = objectCreate(null);
            call.seen = context.seen || null;
            call.url = url;
            call.rawUrl = rawUrl;
            call.method = method;
            call.bodyText = bodyText;
            const kind = config && config.body !== undefined && config.body !== null ? bodyKind(config.body) : null;
            call.bodyIsText = typeof bodyText === 'string' && (kind === 'text' || (kind === null && isRequestObj));
            call.signal = signal;
            call.startedAt = startedAt;
            call.keepalive = !!((config && config.keepalive) || (isRequestObj && resource.keepalive));
            let headers = null;
            call.headers = () => headers || (headers = collectRequestHeaders(resource, config, isRequestObj));
            const changedInit = async (changes) => {
                const init = objectCreate(null);
                if (isRequestObj) objectAssign(init, await requestInit(resource));
                if (config) copyRequestInit(init, config);
                if (changes.method !== undefined) init.method = changes.method;
                if (changes.headers !== undefined) init.headers = buildHeadersSafe(changes.headers);
                if (changes.body !== undefined) init.body = changes.body;
                const finalMethod = init.method === undefined ? 'GET' : init.method;
                if (finalMethod === 'GET' || finalMethod === 'HEAD') delete init.body;
                return init;
            };
            call.send = async (changes, again) => {
                // Sent twice (feature 20): a Request's body can be read only once.
                if (!changes || objectKeys(changes).length === 0) return reflectApply(originalFetch, thisArg, again && isRequestObj ? [resource.clone(), config] : args);
                return reflectApply(originalFetch, thisArg, [changes.url !== undefined ? changes.url : url, await changedInit(changes)]);
            };
            call.bodyBytes = async (changes) => {
                const init = await changedInit(changes || EMPTY_RECORD);
                return bytesToSend(init.headers, method === 'GET' || method === 'HEAD' ? null : init.body);
            };
            call.follow = (rule, status, location) => {
                const mode = (config && config.redirect) || (isRequestObj ? resource.redirect : 'follow');
                if (mode === 'error') {
                    logInterception(rule, url, method, status, { __proto__: null, note: "Redirect refused — the request's redirect mode is 'error'" });
                    return Promise.reject(new TypeError('Failed to fetch'));
                }
                if (mode === 'manual') {
                    logInterception(rule, url, method, status);
                    return opaqueRedirect(url);
                }
                return followMockedRedirect(thisArg, rule, status, url, method, location, resource, config, isRequestObj, startedAt);
            };
            return call;
        }

        // The main first-match pass over mock/block/delay/redirect, on the
        // request as the F3 pass left it.
        async function fetchMainPass(args, context) {
            const { startedAt, resource, config, isRequestObj, rawUrl, url, method, signal, headers, bodyText } = context;
            // EARLY: entries that otherwise carry no timing get elapsedMs
            // when the call was held for the first state.
            const heldAt = context.held ? startedAt : undefined;
            const timing = (fields) => objectAssign(objectCreate(null), fields || EMPTY_RECORD, { startedAt: heldAt });

            // 4. Find matching rule (the counted scan, PER-66)
            const rule = findRule({ url, method, headers, bodyText }, rawUrl, null, true);
            if (!rule || !relayAlive()) {
                // Nothing to apply — but this is exactly the response worth
                // capturing, since a rule for it does not exist yet.
                if (isCaptureArmed()) {
                    const passed = await reflectApply(originalFetch, this, args);
                    captureFetchResponse(passed, url, method);
                    return passed;
                }
                return reflectApply(originalFetch, this, args);
            }

            const effectiveType = rule.type || 'mock';

            // Anything 0.1.0 did not have is carried out by src/pipeline.js.
            if (rule.adv && pipeline) return pipeline.run(fetchCall(this, args, context), rule, null);

            // 5. Branch on rule.type
            if (effectiveType === 'block') {
                log(`Blocked ${method} ${url} (Rule: ${rule.name})`);
                logInterception(rule, url, method, 0, timing());
                return Promise.reject(new TypeError('Failed to fetch'));
            }

            if (effectiveType === 'delay') {
                // PER-45: a keepalive request is how a page reports on its
                // way out; held in page JavaScript it died with the page.
                // It leaves at once.
                if ((config && config.keepalive) || (isRequestObj && resource.keepalive)) {
                    logInterception(rule, url, method, null, { startedAt, note: 'Delay skipped — keepalive request' });
                    return reflectApply(originalFetch, this, args);
                }
                log(`Delaying ${method} ${url} by ${rule.delayMs}ms (Rule: ${rule.name})`);
                try {
                    await sleepAbortable(rule.delayMs, signal);
                } catch (error) {
                    logInterception(rule, url, method, null, { finalStatus: 'failed', startedAt, note: 'Aborted during the delay' });
                    throw error;
                }
                return logWhenSettled(reflectApply(originalFetch, this, args), rule, url, method, { startedAt });
            }

            if (effectiveType === 'redirect') {
                const newUrl = computeRedirectUrl(url, rule, rawUrl);
                log(`Redirecting ${method} ${url} -> ${newUrl} (Rule: ${rule.name})`);
                const outcome = { startedAt, redirectedTo: newUrl };
                if (!isRequestObj) {
                    return logWhenSettled(reflectApply(originalFetch, this, [newUrl, config]), rule, url, method, outcome);
                }
                // PER-11: `new Request(newUrl, resource)` carried the body over
                // as a stream, and Chrome refuses a streaming upload on
                // HTTP/1.1 — every redirected fetch(Request) with a body failed
                // with "Failed to fetch". Rebuild the init with a buffered body.
                const init = await requestInit(resource);
                return logWhenSettled(
                    reflectApply(originalFetch, this, [newUrl, config ? objectAssign(init, config) : init]),
                    rule, url, method, outcome
                );
            }

            // effectiveType === 'mock'
            const cfg = getResponseConfig(rule);

            if (cfg.mode === 'patch') {
                const real = await reflectApply(originalFetch, this, args);
                // B2-F8: the status served, whatever happens to the body.
                const served = patchedStatus(cfg, real);

                // PER-18: only a JSON response is patched. Waiting for any
                // other body held an event stream or NDJSON feed back until
                // it ended (and one that never ends, forever); those now pass
                // straight through, unread.
                const skippedUnread = patchSkipBeforeReading(real, method);
                if (skippedUnread) {
                    logInterception(rule, url, method, served.status, timing({ note: skippedUnread }));
                    return withServedStatus(real, cfg, served);
                }

                // RC-11: the text, as .json() would decode it (UTF-8), so the
                // merge can keep what it does not touch byte for byte.
                let realText;
                let data;
                try {
                    realText = await real.clone().text();
                    data = jsonParse(realText);
                } catch (e) {
                    log('Patch mode: real response is not valid JSON, returning it unmodified', e);
                    logInterception(rule, url, method, served.status, timing({ note: PATCH_NOT_JSON_NOTE }));
                    return withServedStatus(real, cfg, served);
                }

                const patchPayload = renderPatch(cfg.patch, { url, method });
                // PER-19: a patch that would not change the response leaves
                // the real one untouched (no markers) and says why in the log.
                const skipped = patchSkipReason(data, patchPayload);
                if (skipped) {
                    logInterception(rule, url, method, served.status, timing({ note: skipped }));
                    return withServedStatus(real, cfg, served);
                }
                const mergedText = jsonMergePatchText(realText, patchPayload, true);

                if (cfg.delay > 0) {
                    await sleepAbortable(cfg.delay, signal);
                }
                if (signal && signal.aborted) {
                    return Promise.reject(abortError(signal));
                }

                const mergedHeaders = patchedHeaders(real.headers);
                mergedHeaders['x-splicetap'] = 'true';
                mergedHeaders['x-splicetap-rule'] = ruleMarker(rule);

                log(`Patched ${method} ${url} (Rule: ${rule.name})`);
                logInterception(rule, url, method, served.status, timing());

                // Q-28: a freshly constructed Response can't carry url,
                // redirected or type, but patch mode is "the real response,
                // plus a merge" — restore them from the real response.
                return buildMockResponse(mergedText, served.status, served.statusText, mergedHeaders,
                    { url: real.url, redirected: real.redirected, type: real.type });
            }

            // mode === 'static' (existing behavior), or F4's 'code': the code
            // runs first, and what it returns takes the static path from here.
            let status = cfg.statusCode;
            let statusText = cfg.statusText;
            let headerObj;
            let codeText = null;
            if (cfg.mode === 'code') {
                const fn = codeFunction(rule, cfg.codeKey);
                const produced = typeof fn === 'function'
                    ? await runCode(fn, codeRequest(url, method, collectRequestHeaders(resource, config, isRequestObj),
                        await fetchBodyTextForCode(resource, config, isRequestObj, method)), rule)
                    : fn;
                if (produced.note !== undefined) {
                    log(`Code response not served for ${method} ${url} (Rule: ${rule.name}): ${produced.note}`);
                    return logWhenSettled(reflectApply(originalFetch, this, args), rule, url, method, { startedAt, note: produced.note });
                }
                status = produced.status;
                statusText = produced.statusText;
                headerObj = produced.headers;
                codeText = produced.text;
            } else {
                headerObj = withDefaultContentType(cfg.headers);
            }
            log(`Intercepted ${method} ${url} (Rule: ${rule.name})`);

            if (cfg.delay > 0) {
                await sleepAbortable(cfg.delay, signal);
            }
            if (signal && signal.aborted) {
                return Promise.reject(abortError(signal));
            }

            // PER-42: a 3xx mock follows the request's redirect mode, as a
            // real one does. It was handed to the page as a 302 whatever the
            // mode: 'error' resolved, and the default 'follow' stopped there.
            if (contains(REDIRECT_STATUSES, status)) {
                const mode = (config && config.redirect) || (isRequestObj ? resource.redirect : 'follow');
                if (mode === 'error') {
                    logInterception(rule, url, method, status, timing({ note: "Redirect refused — the request's redirect mode is 'error'" }));
                    return Promise.reject(new TypeError('Failed to fetch'));
                }
                if (mode === 'manual') {
                    logInterception(rule, url, method, status, timing());
                    return opaqueRedirect(url);
                }
                const location = headerValue(headerObj, 'location');
                if (location !== undefined && location !== null && String(location) !== '') {
                    return followMockedRedirect(this, rule, status, url, method, String(location), resource, config, isRequestObj, startedAt);
                }
            }

            // PER-42: no body for HEAD, as for a null-body status (Q-2).
            let responseBody = null;
            if (!hasNoBody(status, method)) {
                responseBody = codeText !== null ? codeText : renderBody(cfg.body, { url, method });
            }

            headerObj['x-splicetap'] = 'true';
            headerObj['x-splicetap-rule'] = ruleMarker(rule);

            logInterception(rule, url, method, status, timing());

            // A constructed Response has an empty `url` and type 'default'.
            // Real ones report the URL that was fetched and 'basic' (same
            // origin) or 'cors'; code that logs the URL or resolves relative
            // links against it saw "" from a mock.
            return buildMockResponse(responseBody, status, statusText, headerObj,
                { url: absoluteHref(url), type: responseTypeFor(url) });
        }
    }

    // --- INTERCEPTOR: XHR (COMPLETE IMPLEMENTATION) ---
    if (spliceTapGlobalsReady) {
        // PER-14: the instance is built with Reflect.construct and new.target,
        // so `class Sub extends XMLHttpRequest` gets a Sub. The wrapper used to
        // `return new originalXHR()`, and an object returned from a base
        // constructor replaces `this` in a derived class: every subclass
        // instance lost its own methods (instanceof Sub was false), even with
        // SpliceTap off and no rules.
        // PER-7: named XMLHttpRequest, and a TypeError without `new`, as the
        // native constructor behaves.
        const XMLHttpRequestWrapper = function XMLHttpRequest() {
            if (new.target === undefined) {
                throw new TypeError("Failed to construct 'XMLHttpRequest': Please use the 'new' operator, " +
                    'this DOM object constructor cannot be called as a function.');
            }
            const xhr = reflectConstruct(originalXHR, [], new.target);
            // P-1/P-10: a pristine native XHR (zero own-property overrides)
            // when there's nothing this instance could ever need to do. A shaky
            // mode has no rule dependency, so it must still gate this bail.
            // EARLY: before the first state every instance is taken over, so
            // its send() can wait for it.
            if (stateApplied && (!tmState.active || (!tmState.hasRules && !isCaptureArmed()))) {
                callsMade++; // its send() is the browser's own: counted here
                return xhr;
            }
            if (!stateApplied && realmDetached()) return xhr; // RA-1: nothing will ever answer here
            interceptXHR(xhr);
            return xhr;
        };

        maskNative(XMLHttpRequestWrapper);
        installXHRWrapper(XMLHttpRequestWrapper);
    }

    function installXHRWrapper(Wrapper) {
        const nativePrototype = originalXHR.prototype;
        defineProperty(Wrapper, 'prototype', { __proto__: null, value: nativePrototype, writable: false });
        // PER-7: `new XMLHttpRequest().constructor === XMLHttpRequest`, and
        // static lookups (Sub.DONE) resolve as they do natively.
        try {
            defineProperty(nativePrototype, 'constructor', {
                __proto__: null, value: Wrapper, writable: true, enumerable: false, configurable: true
            });
        } catch (e) {
            // A prototype frozen before this ran: leave its constructor.
        }
        try { setPrototypeOf(Wrapper, getPrototypeOf(originalXHR)); } catch (e) { /* keep Function.prototype */ }

        // Q-27: the static readyState constants. Only .prototype was carried
        // over at first, so `XMLHttpRequest.DONE` was undefined for every page.
        const statics = ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE'];
        for (let i = 0; i < statics.length; i++) {
            defineProperty(Wrapper, statics[i], {
                __proto__: null, value: originalXHR[statics[i]], writable: false, enumerable: true, configurable: false
            });
        }
        window.XMLHttpRequest = Wrapper;
    }

    // RA-3: EventTarget.prototype.addEventListener, before any page script.
    const xhrEventTargetRemove = typeof globalThis.EventTarget === 'function' ? globalThis.EventTarget.prototype.removeEventListener : null;
    const ENDS = ['load', 'error', 'abort', 'timeout'];
    const xhrEventTargetAdd = typeof globalThis.EventTarget === 'function' ? globalThis.EventTarget.prototype.addEventListener : null;

    /** Take over one XHR instance: every override is an own property (PER-43). */
    function interceptXHR(xhr) {
        // Request tracking
        let requestUrl = '';
        let requestAbsUrl = '';  // PER-8: requestUrl resolved against the document
        let requestMethod = 'GET';
        let requestHeaders = {};
        // PER-10: what open() and setRequestHeader() were given, in order,
        // so send() can re-open for a redirect it could only decide there.
        let openMethod = 'GET';
        let openRest = [];
        let requestHeaderList = [];
        let requestIsAsync = true; // Q-12: sync XHR (open(..., false)) needs different delivery
        let isMocked = false;      // true while WE own the response lifecycle for this request
        let mockDone = false;      // PER-39: that response has reached DONE
        let redirectHandled = false; // true once open() rewrote the URL for a redirect rule
        let isAborted = false;
        let patchAbort = null;   // QA-6: AbortController for patch mode's real request
        let headersTimer = null;
        let mockTimeout = null;
        let chunkTimer = null; // RC-7: the next part of a delayed mock's body
        let timeoutTimer = null; // PER-17
        let mockResponseHeaders = null; // Q-7: headers exposed via getResponseHeader(All)?
        let sendStart = 0;
        let seen = null; // this request, as someone looking at the page's calls is told of it
        // PER-15: bumped by open() and abort(). A timer or fetch callback
        // belonging to an earlier request compares it and stands down, so an
        // abandoned mock can no longer fire load on the object's next request.
        let generation = 0;
        // PER-15: own properties defined for a mocked response, removed by
        // open() so a reused object reads the native state again.
        let overridden = objectCreate(null);
        let restoreTimeout = null; // PER-17: undoes the budget handed to a delayed request
        // PER-16: the request body's upload, emulated for a mocked request.
        let uploadPending = false;
        let uploadTotal = 0;
        // PER-56: a redirect open() applied, logged once the response settles.
        let pendingRedirect = null;
        let logEpoch = 0; // bumped by open(): logs still pending for the last request are dropped
        // F3: the URL as open() was given it, before a redirect rewrote it.
        let sourceUrl = '';
        let sourceAbsUrl = '';
        // EARLY: send() is waiting for the first state (holding), since
        // heldSince; `held` marks the request it then sent.
        let holding = false;
        // BUG-12: true once `loadstart` has been fired for the current request.
        let startFired = false;
        // RA-3: that loadstart was fired by a held send(); the native send()'s
        // own, if the request leaves through it, is a duplicate.
        let heldStart = false;
        let heldSince = 0;
        // BUG-1: send() was called and the native object may not know it yet
        // (held, delayed or answered here): setRequestHeader() now throws, as
        // it natively does once send() has been called.
        let sendFlag = false;
        let held = false;
        // PER-42: the body a taken-over request sends, and the mocked
        // redirects it has followed.
        let requestBody = null;
        let redirectHops = 0;
        // RC-7: the response body's progress, as Chrome reports it — bytes
        // received, the expected length (Content-Length when not
        // content-encoded; null until a flow sets it), and the 50 ms
        // progress throttle (XMLHttpRequestProgressEventThrottle).
        let receivedBytes = 0;
        let expectedBytes = null;
        let progressThrottle = null;
        let progressDeferred = false;
        let progressSent = false;
        // RC-6: what overrideMimeType() set ({ essence, charset }), or null.
        // Kept across open(), as the native override is.
        let overrideMime = null;

        /** EARLY: a log outcome with elapsedMs from send() when the request was held. */
        function xhrTiming(fields) {
            return objectAssign(objectCreate(null), fields || EMPTY_RECORD, { startedAt: held ? sendStart : undefined });
        }

        // Store original methods
        const originalOpen = xhr.open;
        const originalSend = xhr.send;
        const originalAbort = xhr.abort;
        const originalSetRequestHeader = xhr.setRequestHeader;
        const originalGetResponseHeader = xhr.getResponseHeader;
        const originalGetAllResponseHeaders = xhr.getAllResponseHeaders;
        const originalOverrideMimeType = xhr.overrideMimeType;

        // Build the header set exposed to the page for a mocked response —
        // user headers (defaulted) plus the x-splicetap markers (Q-7).
        function buildMockHeaders(userHeaders, rule) {
            const merged = withDefaultContentType(userHeaders);
            merged['x-splicetap'] = 'true';
            merged['x-splicetap-rule'] = ruleMarker(rule); // PER-12: same value as fetch
            return merged;
        }

        /** A read-only own property standing in for the native one (PER-15 records it); RC-12: not enumerable, so Object.keys(xhr) and JSON.stringify(xhr) see none. */
        function setState(name, value) {
            defineProperty(xhr, name, { __proto__: null, value, writable: false, enumerable: false, configurable: true });
            overridden[name] = true;
        }

        function clearOverrides() {
            const names = objectKeys(overridden);
            for (let i = 0; i < names.length; i++) reflectDeleteProperty(xhr, names[i]);
            overridden = objectCreate(null);
            if (restoreTimeout) {
                const restore = restoreTimeout;
                restoreTimeout = null;
                restore();
            }
        }

        function clearTimers() {
            if (headersTimer) { clearTimeout(headersTimer); headersTimer = null; }
            if (mockTimeout) { clearTimeout(mockTimeout); mockTimeout = null; }
            if (chunkTimer) { clearTimeout(chunkTimer); chunkTimer = null; }
            // A deferred progress event survives: DONE flushes it (RC-7).
            if (progressThrottle) { clearTimeout(progressThrottle); progressThrottle = null; }
            if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
        }

        // QA-6: cancel the real request patch mode has in flight, not just
        // its delivery — otherwise the backend still completes the call.
        function cancelPatchFetch() {
            if (patchAbort) {
                try { patchAbort.abort(); } catch (e) { /* already settled */ }
                patchAbort = null;
            }
        }

        /**
         * PER-56: log `rule` when this request's response settles, with the
         * status the page received ('failed' for an error, abort or
         * timeout). A later open() cancels it. F3: a request can have two —
         * its requestBody rule's and its main rule's.
         */
        function logAtLoadend(rule, url, method, outcome) {
            const epoch = logEpoch;
            const onLoadend = () => {
                xhr.removeEventListener('loadend', onLoadend);
                if (logEpoch !== epoch) return;
                const status = xhr.status;
                logInterception(rule, url, method, status > 0 ? status : null,
                    { __proto__: null, finalStatus: status > 0 ? status : 'failed', ...outcome });
            };
            xhr.addEventListener('loadend', onLoadend);
        }

        /** setTimeout for the current request only (PER-15). */
        function later(fn, ms) {
            const gen = generation;
            return setTimeout(() => { if (gen === generation) fn(); }, ms);
        }

        function fireProgress(target, type, loaded, total, lengthComputable) {
            target.dispatchEvent(new ProgressEvent(type, { lengthComputable, loaded, total }));
        }

        function uploadTarget() {
            try {
                return xhr.upload || null;
            } catch (e) {
                return null;
            }
        }

        // PER-16: a real XHR reports its request body's upload on
        // xhr.upload — loadstart inside send(), then progress, load and
        // loadend before the response's headers arrive. Mocks fired none of
        // them, so upload progress UIs stayed at 0%. GET and HEAD send no
        // body, and a synchronous request reports no upload, as natively.
        // `extracted`: the body as send() extracts it (RC-3), null for none.
        function startUpload(extracted) {
            uploadPending = requestIsAsync && extracted !== null;
            uploadTotal = uploadPending ? bodyByteLength(extracted.body) : 0;
            const upload = uploadPending && uploadTarget();
            if (upload) fireProgress(upload, 'loadstart', 0, uploadTotal, true);
        }

        function completeUpload() {
            if (!uploadPending) return;
            uploadPending = false;
            const upload = uploadTarget();
            if (!upload) return;
            fireProgress(upload, 'progress', uploadTotal, uploadTotal, true);
            fireProgress(upload, 'load', uploadTotal, uploadTotal, true);
            fireProgress(upload, 'loadend', uploadTotal, uploadTotal, true);
        }

        // Shared response-delivery flow (defineProperty + event dispatch),
        // used by BOTH static mock and patch mock so behavior is identical.
        //
        // Q-1: dispatchEvent() already invokes any assigned `on*` handler
        // (onload/onerror/etc. are standard EventTarget event-handler IDL
        // attributes — setting them registers a listener the same
        // dispatch fires). The manual `if (xhr.onX) xhr.onX(...)` calls
        // that used to follow every dispatchEvent() call in this file
        // caused every handler to run twice; they've been removed
        // throughout. Q-8: block/chaos/timeout also dispatch
        // 'readystatechange' before their terminal event, matching load/
        // error/abort, so `onreadystatechange`-only code (readyState ===
        // 4 checks) sees those outcomes too.
        /**
         * Walk readyState up to `state` the way a real response does —
         * HEADERS_RECEIVED (2), then LOADING (3) — with status and headers
         * readable from 2 on. Mocks used to jump straight to 3 (static) or
         * 4 (patch) and set status only at 4, so code that reads status or
         * headers at HEADERS_RECEIVED, as the spec allows, saw 0 and none.
         * Async only: a synchronous XHR reports just the final state.
         */
        function advanceTo(state, status, statusText, headers) {
            if (!requestIsAsync) return;
            mockResponseHeaders = headers || {};
            setState('status', status);
            setState('statusText', statusText);
            for (let next = 2; next <= state; next++) {
                if (xhr.readyState >= next) continue;
                setState('readyState', next);
                xhr.dispatchEvent(new Event('readystatechange'));
            }
        }

        // RC-7: progress as Chrome reports it. Each part of the body that
        // arrives moves to LOADING (the first) and fires `progress` —
        // at most one per 50 ms: a part inside that window is deferred to
        // its end, with readystatechange (LOADING) fired again before it,
        // and DONE flushes one still deferred (readyState 4) before its
        // readystatechange. `loaded` counts bytes; `total` is the expected
        // length while `loaded` is within it, else 0 (not computable). A
        // response with no body never reaches LOADING.
        function fireBodyProgress(type) {
            const expected = expectedBytes || 0;
            const computable = expected > 0 && receivedBytes <= expected;
            fireProgress(xhr, type, receivedBytes, computable ? expected : 0, computable);
        }

        function dispatchBodyProgress() {
            if (xhr.readyState === 3 && progressSent) {
                const gen = generation;
                xhr.dispatchEvent(new Event('readystatechange'));
                if (gen !== generation || mockDone || xhr.readyState !== 3) return;
            }
            progressSent = true;
            fireBodyProgress('progress');
        }

        function armProgressThrottle() {
            progressThrottle = later(() => {
                progressThrottle = null;
                if (!progressDeferred || mockDone) return;
                progressDeferred = false;
                dispatchBodyProgress();
                if (!mockDone) armProgressThrottle();
            }, 50);
        }

        /** `count` more bytes of the body arrived (the text state already includes them). */
        function receiveBytes(count) {
            receivedBytes += count;
            if (!requestIsAsync) return;
            if (xhr.readyState < 3) {
                const gen = generation;
                setState('readyState', 3);
                xhr.dispatchEvent(new Event('readystatechange'));
                if (gen !== generation || mockDone) return;
            }
            if (progressThrottle) {
                progressDeferred = true;
                return;
            }
            dispatchBodyProgress();
            if (!mockDone) armProgressThrottle();
        }

        /** The text a textual responseType shows while LOADING. */
        function setLoadingText(text) {
            const responseType = xhr.responseType || '';
            if (responseType !== '' && responseType !== 'text') return;
            setState('responseText', text);
            setState('response', text);
        }

        /**
         * Take the request over from the native XHR. A real XHR fires
         * `loadstart` from inside send() (async requests only), and every
         * takeover path skipped it — so progress UIs and libraries keyed
         * off loadstart saw a request that never started.
         *
         * Not used by the delay rule, which hands the request back to the
         * native send() after waiting: that fires its own loadstart then.
         * Announcing the start early as well would deliver it twice, and
         * the native one cannot be suppressed — on an XHR, listeners run
         * in registration order even when ours is capture-phase (verified
         * in Chrome), so a page listener added before send() always sees
         * it. One late loadstart is better than two.
         */
        function takeOver(body) {
            // RC-3: extracted now, as send() does: a Document serialised, a
            // stream or object stringified, a mutable body copied. Every
            // later re-issue (patch, code fallthrough, a redirect hop) and
            // the upload's size use this. A body send() refuses throws here,
            // before anything has changed.
            const extracted = extractXhrBody(body, requestMethod);
            isMocked = true;
            requestBody = extracted;
            if (!requestIsAsync) return;
            if (!startFired) { // RA-3: a send() held for the first state announced it already
                startFired = true;
                fireProgress(xhr, 'loadstart', 0, 0, false);
            }
            startUpload(extracted);
        }

        /**
         * The spec's "request error steps" for a request this wrapper owns:
         * DONE with a network error, readystatechange, then `type` and
         * loadend on the upload (if it had not finished) and on the XHR.
         * `type` is 'error' (block, chaos, a failed patch fetch), 'abort' or
         * 'timeout'.
         */
        function failRequest(type) {
            clearTimers();
            // BUG-12: a request held (before the first state, or by a delay
            // rule) and failed before it left has not yet announced its
            // start; the spec fires loadstart from send(), before any abort,
            // timeout or error.
            if (requestIsAsync && !startFired) {
                startFired = true;
                fireProgress(xhr, 'loadstart', 0, 0, false);
            }
            mockDone = true;
            progressDeferred = false; // RC-7: an error drops a deferred progress event
            mockResponseHeaders = objectCreate(null);
            const responseType = xhr.responseType || '';
            if (overridden.responseText) setState('responseText', '');
            if (overridden.response) setState('response', responseType === '' || responseType === 'text' ? '' : null);
            if (overridden.responseURL) setState('responseURL', '');
            if (overridden.responseXML) setState('responseXML', null);
            setState('status', 0);
            setState('statusText', '');
            setState('readyState', 4);
            xhr.dispatchEvent(new Event('readystatechange'));
            if (uploadPending) {
                uploadPending = false;
                const upload = uploadTarget();
                if (upload) {
                    fireProgress(upload, type, 0, 0, false);
                    fireProgress(upload, 'loadend', 0, 0, false);
                }
            }
            fireProgress(xhr, type, 0, 0, false);
            fireProgress(xhr, 'loadend', 0, 0, false);
        }

        // PER-17: a mocked response honours xhr.timeout, counted from send().
        function armTimeout() {
            let limit = 0;
            try { limit = xhr.timeout; } catch (e) { /* no timeout */ }
            if (!requestIsAsync || !(limit > 0)) return;
            timeoutTimer = later(() => {
                timeoutTimer = null;
                if (mockDone) return;
                cancelPatchFetch();
                failRequest('timeout');
            }, Math.max(0, limit - (Date.now() - sendStart)));
        }

        /**
         * PER-17: a delay rule's hold counts toward xhr.timeout. The native
         * request it hands over to gets only the time left; reading
         * xhr.timeout still shows what the page set.
         */
        function passTimeoutBudget(limit, elapsed) {
            const setter = nativeTimeoutAccessor && nativeTimeoutAccessor.set;
            if (!setter || !(limit > 0)) return;
            let pageValue = limit;
            const budget = (value) => (value > 0 ? Math.max(1, value - elapsed) : value);
            reflectApply(setter, xhr, [budget(limit)]);
            const accessor = {
                __proto__: null,
                configurable: true,
                enumerable: false, // RC-12
                get() { return pageValue; },
                set(value) { pageValue = value; reflectApply(setter, xhr, [budget(value)]); }
            };
            maskNative(accessor.get, 'get timeout'); // RA-5
            maskNative(accessor.set, 'set timeout');
            defineProperty(xhr, 'timeout', accessor);
            overridden.timeout = true;
            restoreTimeout = () => reflectApply(setter, xhr, [pageValue]);
        }

        // PER-40: responseXML, as natively — for responseType 'document' the
        // response itself; for '' an XML response parsed on first read (HTML
        // is only parsed for 'document'); otherwise null.
        function defineResponseXML(responseType, responseText, essence, documentValue, documentUrl) {
            if (responseType === 'document') {
                setState('responseXML', documentValue);
                return;
            }
            if (!isXmlMime(essence)) {
                setState('responseXML', null);
                return;
            }
            let parsed;
            let built = false;
            const accessor = {
                __proto__: null,
                configurable: true,
                enumerable: false, // RC-12
                get() {
                    if (!built) {
                        built = true;
                        parsed = buildDocument(responseText, essence, documentUrl);
                    }
                    return parsed;
                }
            };
            maskNative(accessor.get, 'get responseXML'); // RA-5
            defineProperty(xhr, 'responseXML', accessor);
            overridden.responseXML = true;
        }

        /** RC-6: the response's type, as overrideMimeType() left it ('' for none). */
        function finalEssence(headers) {
            return overrideMime ? overrideMime.essence : mimeEssence(headerValue(headers, 'content-type'));
        }

        /**
         * RC-6: a decoder for a real response with this Content-Type, as XHR
         * decodes for the current responseType and overrideMimeType().
         */
        function responseDecoder(contentType) {
            const responseType = xhr.responseType || '';
            if (responseType === 'json') return createXhrDecoder(null, false, true);
            const response = parseMimeType(contentType);
            const charset = overrideMime && overrideMime.charset !== null
                ? overrideMime.charset
                : (response ? response.charset : null);
            // Without a (valid) Content-Type, XHR takes the response as text/xml.
            const essence = overrideMime ? overrideMime.essence : (response ? response.essence : 'text/xml');
            const sniffXml = (responseType === '' || responseType === 'document') && isXmlMime(essence);
            return createXhrDecoder(charset, sniffXml, false);
        }

        function decodeResponse(buffer, contentType) {
            const decoder = responseDecoder(contentType);
            return decoder.push(new NativeUint8Array(buffer)) + decoder.end();
        }

        // `rawBody` (optional): the response's own bytes, for a real
        // response delivered unchanged (PER-13), so arraybuffer and blob
        // reads see them rather than a UTF-8 re-encoding of the text.
        // `responseUrl` (optional): the URL the real response came from.
        function finishMock(responseText, status, statusText, headers, rawBody, responseUrl) {
            if (isAborted || mockDone) return;
            clearTimers();
            const gen = generation;
            try {
                completeUpload();
                advanceTo(2, status, statusText, headers);
                if (gen !== generation || mockDone) return;
                // Real responses report the URL that was fetched; a mock
                // left it empty. (fetch mocks already set response.url.)
                let documentUrl = '';
                try {
                    documentUrl = responseUrl || new NativeURL(requestAbsUrl).href;
                    setState('responseURL', documentUrl);
                } catch (e) {
                    // unparseable URL — leave responseURL as the browser has it
                }
                mockResponseHeaders = headers || {};

                // RC-7: what has not arrived yet arrives now, in one part:
                // LOADING and a progress event (not for an empty body).
                const bytes = rawBody ? rawBody.byteLength : utf8ByteLength(responseText);
                if (expectedBytes === null) expectedBytes = mockExpectedLength(headers, bytes);
                if (bytes > receivedBytes) {
                    setLoadingText(responseText);
                    receiveBytes(bytes - receivedBytes);
                    if (gen !== generation || mockDone) return;
                }

                // Q-7: respect responseType instead of always returning text.
                const responseType = xhr.responseType || '';
                const essence = finalEssence(headers);
                let responseValue = responseText;
                if (responseType === 'json') {
                    try {
                        responseValue = responseText === '' ? null : jsonParse(responseText);
                    } catch (e) {
                        responseValue = null;
                    }
                } else if (responseType === 'arraybuffer' && rawBody) {
                    responseValue = rawBody;
                } else if (responseType === 'arraybuffer' && typeof TextEncoder !== 'undefined') {
                    try {
                        responseValue = new TextEncoder().encode(responseText).buffer;
                    } catch (e) {
                        // keep text fallback
                    }
                } else if (responseType === 'blob' && typeof Blob !== 'undefined') {
                    try {
                        // RC-6: Chrome's type for a response with none is text/xml.
                        responseValue = new Blob([rawBody || responseText], { type: essence || 'text/xml' });
                    } catch (e) {
                        // keep text fallback
                    }
                } else if (responseType === 'document') {
                    // QA-7 / PER-40 / PER-47: a Document for HTML or XML,
                    // null for anything else — never the text.
                    responseValue = buildDocument(responseText, essence, documentUrl);
                }

                setState('responseText', responseText);
                setState('response', responseValue);
                if (responseType === '' || responseType === 'document') {
                    defineResponseXML(responseType, responseText, essence, responseValue, documentUrl);
                }
                setState('status', status);
                setState('statusText', statusText);
                setState('readyState', 4);
                // PER-39: DONE from here on, so an abort() from a load
                // handler is the silent after-completion kind.
                mockDone = true;

                // RC-7: a progress event the throttle still holds fires
                // now, at DONE, before its readystatechange.
                if (progressThrottle) { clearTimeout(progressThrottle); progressThrottle = null; }
                if (progressDeferred && requestIsAsync) {
                    progressDeferred = false;
                    fireBodyProgress('progress');
                    if (gen !== generation) return;
                }
                xhr.dispatchEvent(new Event('readystatechange'));
                fireBodyProgress('load');
                fireBodyProgress('loadend');
            } catch (error) {
                console.error('Error processing mock response:', error);
                if (!mockDone) failRequest('error');
            }
        }

        // Static-mock flow: upload, headers and progress events, then hands
        // off to finishMock(). Q-33/P-15: total is derived from the real
        // body length, and the 50ms progress interval is skipped entirely
        // for near-zero delay — a single 100%-loaded progress event is
        // emitted right before delivery instead.
        function runStaticMockFlow(rule) {
            const cfg = getResponseConfig(rule);
            let responseText = '';
            if (!hasNoBody(cfg.statusCode, requestMethod)) {
                responseText = renderBody(cfg.body, { url: requestAbsUrl, method: requestMethod });
            }
            scheduleMockDelivery(responseText, cfg.statusCode, cfg.statusText, buildMockHeaders(cfg.headers, rule), cfg.delay);

            // After the delivery timer, so a timeout equal to the delay loses.
            armTimeout();
        }

        // The timers that deliver a built response (static mocks, F4 code).
        function scheduleMockDelivery(responseText, status, statusText, headers, delay) {
            // PER-42: a 3xx with a Location is followed, as a real one is —
            // invisibly: readyState stays OPENED until the final response.
            const location = redirectLocation(status, headers);
            if (location !== null) {
                headersTimer = later(() => {
                    headersTimer = null;
                    completeUpload();
                }, 0);
                mockTimeout = later(() => {
                    mockTimeout = null;
                    followRedirect(status, location);
                }, delay > 10 ? delay : 10);
                return;
            }

            const wait = delay > 10 ? delay : 10;
            const encoded = utf8Bytes(responseText);
            const bytes = encoded ? encoded.byteLength : responseText.length;
            expectedBytes = mockExpectedLength(headers, bytes);

            // The upload finishes, then HEADERS_RECEIVED, on a later task —
            // as a real response's do, never inside send().
            headersTimer = later(() => {
                headersTimer = null;
                completeUpload();
                advanceTo(2, status, statusText, headers);
            }, 0);

            // RC-7: a delayed mock's body arrives over the delay, in four
            // parts of whole bytes (the fifth is delivered with DONE), each
            // reported as a native part is: LOADING with the text so far
            // and a progress event, never the same total twice. A mock
            // with no delay arrives in one part.
            if (delay > 50 && requestIsAsync && encoded && bytes > 1) {
                const PARTS = 5;
                let part = 1;
                const prefixDecoder = NativeTextDecoder ? new NativeTextDecoder() : null;
                let shown = '';
                const nextPart = () => {
                    chunkTimer = null;
                    if (mockDone || isAborted) return;
                    const loaded = Math.floor(bytes * part / PARTS);
                    if (loaded > receivedBytes && loaded < bytes && xhr.readyState >= 2) {
                        if (prefixDecoder) {
                            shown += reflectApply(textDecoderDecode, prefixDecoder,
                                [new NativeUint8Array(encoded.buffer, receivedBytes, loaded - receivedBytes), STREAM_DECODE]);
                        }
                        setLoadingText(shown);
                        receiveBytes(loaded - receivedBytes);
                    }
                    part++;
                    if (part < PARTS) chunkTimer = later(nextPart, wait / PARTS);
                };
                chunkTimer = later(nextPart, wait / PARTS);
            }

            mockTimeout = later(() => {
                mockTimeout = null;
                finishMock(responseText, status, statusText, headers);
            }, wait);
        }

        /**
         * PER-42: the Location a mocked 3xx sends the request to — the
         * header's value, unresolved — or null when the response is not a
         * redirect to follow.
         */
        function redirectLocation(status, headers) {
            if (!contains(REDIRECT_STATUSES, status)) return null;
            const value = headerValue(headers, 'location');
            return value === undefined || value === null || `${value}` === '' ? null : `${value}`;
        }

        /**
         * PER-42: the request a redirect turns this one into, as fetch's
         * HTTP-redirect fetch does: 303 (other than HEAD), and 301/302 of a
         * POST, become a GET without the body or its headers; 307/308 keep
         * method and body. Mutates the request state; true when it became GET.
         */
        function redirectRequest(status) {
            if (!((status === 303 && requestMethod !== 'HEAD') || ((status === 301 || status === 302) && requestMethod === 'POST'))) {
                return false;
            }
            requestMethod = 'GET';
            requestBody = null;
            const names = objectKeys(requestHeaders);
            for (let i = 0; i < names.length; i++) {
                if (contains(REQUEST_BODY_HEADERS, lower(names[i]))) reflectDeleteProperty(requestHeaders, names[i]);
            }
            return true;
        }

        /**
         * PER-42: follow a mocked 3xx — up to MAX_REDIRECTS hops, each
         * matched against the rules (a mock can answer it) or else sent to
         * the network. The page sees the final response, its status and
         * headers, with responseURL the final URL; a loop or too many hops
         * is a network error.
         */
        function followRedirect(status, location) {
            let target;
            try {
                target = new NativeURL(location, requestAbsUrl).href;
            } catch (e) {
                failRequest('error');
                return;
            }
            redirectHops++;
            if (redirectHops > MAX_REDIRECTS) {
                log(`XHR: too many redirects at ${target}`);
                failRequest('error');
                return;
            }
            redirectRequest(status);
            requestUrl = target;
            requestAbsUrl = target;
            if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }

            const rule = findRule({
                url: target, method: requestMethod, headers: requestHeaders, bodyText: xhrBodyText(requestBody ? requestBody.body : null)
            }, target, null, true);
            if (!rule || !relayAlive()) {
                hopToNetwork();
                return;
            }
            const type = rule.type || 'mock';
            if (type === 'block') {
                logInterception(rule, target, requestMethod, 0, xhrTiming());
                failRequest('error');
                return;
            }
            if (type === 'redirect') {
                const newUrl = computeRedirectUrl(target, rule, target);
                logAtLoadend(rule, target, requestMethod, { __proto__: null, startedAt: sendStart, redirectedTo: newUrl });
                requestUrl = newUrl;
                requestAbsUrl = resolveUrl(newUrl);
                hopToNetwork();
                return;
            }
            if (type === 'delay') {
                logAtLoadend(rule, target, requestMethod, { __proto__: null, startedAt: sendStart });
                armTimeout();
                mockTimeout = later(() => {
                    mockTimeout = null;
                    hopToNetwork();
                }, rule.delayMs > 0 ? rule.delayMs : 0);
                return;
            }
            const cfg = getResponseConfig(rule);
            if (cfg.mode === 'patch') {
                runPatchFlow(rule);
                return;
            }
            if (cfg.mode === 'code') {
                const fn = codeFunction(rule, cfg.codeKey);
                if (typeof fn === 'function') {
                    runCodeFlow(rule, fn);
                } else {
                    logAtLoadend(rule, target, requestMethod, { __proto__: null, startedAt: sendStart, note: fn.note });
                    hopToNetwork();
                }
                return;
            }
            const nextLocation = redirectLocation(cfg.statusCode, buildMockHeaders(cfg.headers, rule));
            logInterception(rule, target, requestMethod, cfg.statusCode, xhrTiming(nextLocation === null ? null : { note: `Mocked ${cfg.statusCode} redirect followed` }));
            runStaticMockFlow(rule);
        }

        /**
         * PER-42 for a synchronous XHR: the same hops, decided inside send().
         * A static mock can answer a hop at once; any other hop re-opens the
         * native request at that URL and sends it synchronously (the
         * browser then follows real redirects itself).
         */
        function followSyncRedirect(firstRule, firstStatus, firstHeaders, body) {
            let rule = firstRule;
            let status = firstStatus;
            let headers = firstHeaders;
            let sendBody = body;
            for (;;) {
                const location = redirectLocation(status, headers);
                logInterception(rule, requestAbsUrl, requestMethod, status,
                    location === null ? null : { __proto__: null, note: `Mocked ${status} redirect followed` });
                if (location === null) {
                    const cfg = getResponseConfig(rule);
                    const text = hasNoBody(status, requestMethod) ? '' : renderBody(cfg.body, { url: requestAbsUrl, method: requestMethod });
                    takeOver(sendBody);
                    finishMock(text, status, cfg.statusText, headers);
                    return undefined;
                }
                let target;
                try {
                    target = new NativeURL(location, requestAbsUrl).href;
                } catch (e) {
                    target = null;
                }
                redirectHops++;
                if (target === null || redirectHops > MAX_REDIRECTS) {
                    takeOver(sendBody);
                    failRequest('error');
                    return undefined;
                }
                const toGet = redirectRequest(status);
                if (toGet) sendBody = null;
                requestUrl = target;
                requestAbsUrl = target;

                const next = findRule({
                    url: target, method: requestMethod, headers: requestHeaders, bodyText: xhrBodyText(sendBody)
                }, target, null, true);
                const nextType = next && relayAlive() ? (next.type || 'mock') : null;
                if (nextType === 'block') {
                    takeOver(sendBody);
                    logInterception(next, target, requestMethod, 0);
                    failRequest('error');
                    return undefined;
                }
                if (nextType === 'mock' && getResponseConfig(next).mode === 'static') {
                    rule = next;
                    status = getResponseConfig(next).statusCode;
                    headers = buildMockHeaders(getResponseConfig(next).headers, next);
                    continue;
                }
                // To the network, synchronously, from this hop.
                let url = target;
                if (nextType === 'redirect') {
                    url = computeRedirectUrl(target, next, target);
                    logInterception(next, target, requestMethod, null, { __proto__: null, redirectedTo: url });
                }
                reflectApply(originalOpen, xhr, [requestMethod, url, false]);
                for (let i = 0; i < requestHeaderList.length; i++) {
                    // Body headers a GET conversion dropped stay dropped.
                    if (!hasOwn(requestHeaders, lower(String(requestHeaderList[i][0])))) continue;
                    reflectApply(originalSetRequestHeader, xhr, requestHeaderList[i]);
                }
                return reflectApply(originalSend, xhr, [sendBody]);
            }
        }

        /** PER-42: a redirect hop no rule answers, sent through fetch (which follows real redirects). */
        function hopToNetwork() {
            const gen = generation;
            const stale = () => gen !== generation || mockDone;
            armTimeout();
            (async () => {
                const real = await fetchForXHR(stale);
                if (!real || stale()) return;
                await deliverStreaming(real, responseHeaderRecord(real), stale);
            })();
        }

        /**
         * RC-3 / RC-4: the request headers a re-issued request sends, as
         * XHR's author request headers: setRequestHeader() calls in order, a
         * repeated name combined ("first, second" — the record kept only the
         * last value), without those a redirect's GET conversion dropped;
         * then the Content-Type send() derives from the body.
         */
        function headersForFetch(extracted) {
            const headers = new NativeHeaders();
            for (let i = 0; i < requestHeaderList.length; i++) {
                const entry = requestHeaderList[i];
                if (!hasOwn(requestHeaders, lower(String(entry[0])))) continue;
                headers.append(entry[0], entry[1]);
            }
            if (extracted) {
                const type = headers.get('content-type');
                if (type === null) {
                    if (extracted.type) headers.set('Content-Type', extracted.type);
                } else if (extracted.utf8) {
                    headers.set('Content-Type', withUtf8Charset(type));
                }
            }
            return headers;
        }

        /**
         * The real request, made through fetch, for a request this wrapper
         * has taken over (patch mode; a code response that fell through).
         * Null once a failure has been delivered.
         *
         * PER-13: the request is sent once, here, and never again. Every
         * patch failure used to fall back to originalSend(), so a non-JSON
         * or empty response (text, a 204) reached the server twice.
         */
        async function fetchForXHR(stale) {
            try {
                // S-7/Q-18: map withCredentials instead of hard-coding
                // 'include'. QA-6: with a signal, so xhr.abort() cancels
                // the request itself, not just its delivery. No prototype:
                // fetch reads the members an init lacks through it (F3's
                // body may be rule data). RC-3: the body send() extracted
                // (none once a redirect made the request a GET); RC-4: every
                // header value the page set.
                const extracted = requestMethod === 'GET' || requestMethod === 'HEAD' ? null : requestBody;
                patchAbort = new AbortController();
                return await originalFetch(requestUrl, {
                    __proto__: null,
                    method: requestMethod,
                    headers: headersForFetch(extracted),
                    body: extracted ? extracted.body : undefined,
                    credentials: xhr.withCredentials ? 'include' : 'same-origin',
                    signal: patchAbort.signal
                });
            } catch (error) {
                // A network failure, as the native XHR would have seen it.
                if (stale()) return null;
                log('XHR: the request failed:', error);
                failRequest('error');
                return null;
            }
        }

        /** A response's headers as a plain record. */
        function responseHeaderRecord(response) {
            const record = {};
            response.headers.forEach((value, key) => { record[key] = value; });
            return record;
        }

        // Patch mode: one real request through fetch, merged and delivered.
        function runPatchFlow(rule) {
            const cfg = getResponseConfig(rule);
            const gen = generation;
            const stale = () => gen !== generation || mockDone;
            armTimeout();

            (async () => {
                const real = await fetchForXHR(stale);
                if (!real || stale()) return;

                const realHeaders = responseHeaderRecord(real);
                // B2-F8: the status served, whatever happens to the body.
                const served = patchedStatus(cfg, real);

                // PER-18: only JSON is patched. Anything else (an event
                // stream, NDJSON) is delivered as it arrives, unchanged.
                const skippedUnread = patchSkipBeforeReading(real, requestMethod);
                if (skippedUnread) {
                    logInterception(rule, requestAbsUrl, requestMethod, served.status, xhrTiming({ note: skippedUnread }));
                    await deliverStreaming(real, realHeaders, stale, served);
                    return;
                }

                let rawBody;
                try {
                    rawBody = await real.arrayBuffer();
                } catch (error) {
                    if (stale()) return;
                    failRequest('error');
                    return;
                }
                if (stale()) return;
                patchAbort = null;

                const realText = decodeResponse(rawBody, real.headers.get('content-type')); // RC-6
                let mergedText;
                try {
                    const data = jsonParse(realText);
                    const patchPayload = renderPatch(cfg.patch, { url: requestAbsUrl, method: requestMethod });
                    // PER-19: a patch that would not change the response
                    // delivers the real one, and the log says why.
                    const skipped = patchSkipReason(data, patchPayload);
                    if (skipped) {
                        logInterception(rule, requestAbsUrl, requestMethod, served.status, xhrTiming({ note: skipped }));
                        expectedBytes = realExpectedLength(real);
                        finishMock(realText, served.status, served.statusText, realHeaders, rawBody, real.url);
                        return;
                    }
                    mergedText = jsonMergePatchText(realText, patchPayload, true); // RC-11
                } catch (error) {
                    // Not JSON (or nothing to merge into): deliver the real
                    // response unchanged, as fetch does.
                    log('XHR patch mode: real response is not valid JSON, delivering it unmodified', error);
                    logInterception(rule, requestAbsUrl, requestMethod, served.status, xhrTiming({ note: PATCH_NOT_JSON_NOTE }));
                    expectedBytes = realExpectedLength(real);
                    finishMock(realText, served.status, served.statusText, realHeaders, rawBody, real.url);
                    return;
                }

                // PER-41: without the real body's length and encoding.
                const mergedHeaders = patchedHeaders(real.headers);
                mergedHeaders['x-splicetap'] = 'true';
                mergedHeaders['x-splicetap-rule'] = ruleMarker(rule);

                log(`Patched XHR ${requestMethod} ${requestUrl} (Rule: ${rule.name})`);
                logInterception(rule, requestAbsUrl, requestMethod, served.status, xhrTiming());

                // RC-9: the real reason phrase as it is — '' over HTTP/2 —
                // as the fetch path serves it (it was `|| 'OK'`).
                // RC-7: a length was announced for the real body: the
                // patched one's is reported instead (no length, none).
                expectedBytes = realExpectedLength(real) > 0 ? utf8ByteLength(mergedText) : 0;
                finishMock(mergedText, served.status, served.statusText, mergedHeaders, undefined, real.url);
            })();
        }

        /**
         * F4: a code response. send() has taken the request over, so the
         * code's answer is delivered exactly as a static mock's is. Code
         * that throws hands the request to the network through fetch, as
         * patch mode does — the native send() would announce it twice.
         */
        function runCodeFlow(rule, fn) {
            const cfg = getResponseConfig(rule);
            const gen = generation;
            const stale = () => gen !== generation || mockDone;
            armTimeout();

            (async () => {
                const request = codeRequest(requestAbsUrl, requestMethod, requestHeaders,
                    await bodyTextForCode(requestBody ? requestBody.body : null));
                const produced = await runCode(fn, request, rule);
                if (stale()) return;

                if (produced.note !== undefined) {
                    log(`Code response not served for XHR ${requestMethod} ${requestUrl} (Rule: ${rule.name}): ${produced.note}`);
                    logAtLoadend(rule, requestAbsUrl, requestMethod, { __proto__: null, startedAt: sendStart, note: produced.note });
                    const real = await fetchForXHR(stale);
                    if (!real || stale()) return;
                    await deliverStreaming(real, responseHeaderRecord(real), stale);
                    return;
                }

                log(`Intercepted XHR ${requestMethod} ${requestUrl} (Rule: ${rule.name})`);
                logInterception(rule, requestUrl, requestMethod, produced.status, xhrTiming());
                const text = hasNoBody(produced.status, requestMethod) ? '' : produced.text;
                scheduleMockDelivery(text, produced.status, produced.statusText, produced.headers, cfg.delay);
            })();
        }

        /**
         * PER-18: hand a real response to the page chunk by chunk, as a
         * native XHR does — LOADING with the text so far and a progress
         * event per chunk — so a stream is not held back until it ends.
         */
        // B2-F8: `served` (optional) is the status and reason phrase to
        // report instead of the real ones.
        async function deliverStreaming(real, headers, stale, served) {
            const status = served ? served.status : real.status;
            const statusText = served ? served.statusText : real.statusText;
            completeUpload();
            advanceTo(2, status, statusText, headers);
            // RC-7: Content-Length is the expected length only when the body
            // is not content-encoded (it counts encoded bytes; loaded does not).
            expectedBytes = realExpectedLength(real);
            const chunks = [];
            let loaded = 0;
            let text = '';
            if (real.body) {
                const reader = real.body.getReader();
                const decoder = responseDecoder(real.headers.get('content-type')); // RC-6
                for (;;) {
                    let step;
                    try {
                        step = await reader.read();
                    } catch (error) {
                        if (!stale()) failRequest('error');
                        return;
                    }
                    if (stale()) {
                        reader.cancel().catch(() => {});
                        return;
                    }
                    if (step.done) break;
                    chunks.push(step.value);
                    loaded += step.value.byteLength;
                    text += decoder.push(step.value);
                    setLoadingText(text);
                    receiveBytes(step.value.byteLength);
                    if (stale()) {
                        reader.cancel().catch(() => {});
                        return;
                    }
                }
                text += decoder.end();
            }
            patchAbort = null;
            const raw = new Uint8Array(loaded);
            let offset = 0;
            for (let i = 0; i < chunks.length; i++) {
                raw.set(chunks[i], offset);
                offset += chunks[i].byteLength;
            }
            finishMock(text, status, statusText, headers, raw.buffer, real.url);
        }

        /** This request as src/pipeline.js takes it (see its header). */
        function xhrCall(body) {
            const call = objectCreate(null);
            call.seen = seen;
            call.url = requestAbsUrl;
            call.rawUrl = requestUrl;
            call.method = requestMethod;
            call.bodyText = xhrBodyText(body);
            call.bodyIsText = typeof body === 'string';
            call.startedAt = sendStart;
            call.keepalive = false;
            const headers = objectCreate(null);
            const names = objectKeys(requestHeaders);
            for (let i = 0; i < names.length; i++) headers[lower(names[i])] = requestHeaders[names[i]];
            call.headers = () => headers;
            return call;
        }

        /**
         * Hand the request to src/pipeline.js: this wrapper owns it from here,
         * and the Response that comes back is delivered as a real one is.
         */
        function runXhrPipeline(call, body, start) {
            takeOver(body);
            const gen = generation;
            const stale = () => gen !== generation || mockDone;
            const control = new AbortController();
            patchAbort = control;
            call.signal = control.signal;
            const sent = (changes) => {
                const ch = changes || EMPTY_RECORD;
                const method = ch.method !== undefined ? ch.method : requestMethod;
                const bodyless = method === 'GET' || method === 'HEAD';
                const extracted = bodyless ? null : requestBody;
                const init = objectCreate(null);
                init.method = method;
                init.headers = ch.headers !== undefined ? buildHeadersSafe(ch.headers) : headersForFetch(ch.body !== undefined ? null : extracted);
                if (!bodyless) init.body = ch.body !== undefined ? ch.body : (extracted ? extracted.body : undefined);
                init.credentials = xhr.withCredentials ? 'include' : 'same-origin';
                init.signal = control.signal;
                return init;
            };
            call.send = (changes) => originalFetch(changes && changes.url !== undefined ? changes.url : requestAbsUrl, sent(changes));
            call.bodyBytes = (changes) => {
                const init = sent(changes);
                return bytesToSend(init.headers, init.body);
            };
            call.follow = (rule, status, location) => followMockedRedirect(window, rule, status, requestAbsUrl, requestMethod, location,
                requestAbsUrl, sent(null), false, sendStart);
            armTimeout();
            start().then((response) => {
                if (stale()) return undefined;
                return deliverStreaming(response, responseHeaderRecord(response), stale);
            }, () => {
                if (!stale()) failRequest('error');
            });
        }

        /** A synchronous XHR cannot wait: what can be answered at once is, the rest goes to the server. */
        function sendAtOnce(call, rule, body, sendArgs) {
            const type = rule.type || 'mock';
            if (type === 'block') {
                takeOver(body);
                logInterception(rule, requestUrl, requestMethod, 0, xhrTiming());
                failRequest('error');
                return undefined;
            }
            const made = pipeline.atOnce(call, rule);
            if (made !== null) {
                takeOver(body);
                logInterception(rule, requestUrl, requestMethod, made.failed ? 0 : made.status, xhrTiming());
                if (made.failed) failRequest('error');
                else finishMock(hasNoBody(made.status, requestMethod) ? '' : made.text, made.status, made.statusText, made.headers);
                return undefined;
            }
            const where = type === 'redirect' ? rule : (rule.also ? rule.also.where : null);
            const moves = where && !(where.redirect && where.redirect.via) && (type !== 'mock' || (rule.response && rule.response.mode === 'patch'));
            const newUrl = moves ? pipeline.newAddress(where, call) : null;
            logAtLoadend(rule, requestAbsUrl, requestMethod, {
                __proto__: null, startedAt: sendStart, redirectedTo: newUrl === null ? undefined : newUrl,
                note: type === 'redirect' && moves ? undefined : 'Not applied: a synchronous request cannot wait, so it went to the server'
            });
            if (newUrl !== null) {
                reflectApply(originalOpen, xhr, [openMethod, newUrl, ...openRest]);
                for (let i = 0; i < requestHeaderList.length; i++) reflectApply(originalSetRequestHeader, xhr, requestHeaderList[i]);
                requestUrl = newUrl;
                requestAbsUrl = resolveUrl(newUrl);
            }
            return reflectApply(originalSend, xhr, sendArgs);
        }

        // RA-3: a send() held for the first state fires loadstart from inside
        // send(), as natively; when the request then leaves through the
        // native send(), that one's own loadstart is the second, and is
        // stopped here. This listener is the object's first (the page has
        // had no chance to add one), so no page listener sees the duplicate.
        // Not on xhr.upload: a listener there makes a cross-origin request
        // preflighted.
        if (!stateApplied && xhrEventTargetAdd) {
            reflectApply(xhrEventTargetAdd, xhr, ['loadstart', function onNativeLoadstart(event) {
                if (heldStart && event.isTrusted) {
                    heldStart = false;
                    event.stopImmediatePropagation();
                }
            }]);
        }

        // Override open
        defineOwn(xhr, 'open', function open(method, url, ...args) {
            // PER-15: open() starts over, as natively. A mocked response's
            // state was left in place, so a reused object reported DONE and
            // the old status straight after open(), and a later real response
            // still read back as the mock; a mock still pending fired its
            // load into the next request.
            generation++;
            clearTimers();
            cancelPatchFetch();
            clearOverrides();
            isMocked = false;
            mockDone = false;
            isAborted = false;
            uploadPending = false;
            pendingRedirect = null;
            logEpoch++;
            holding = false; // EARLY: a held send() of the last request stands down (generation)
            startFired = false;
            heldStart = false;
            sendFlag = false;
            heldSince = 0;
            held = false;
            requestBody = null;
            redirectHops = 0;
            receivedBytes = 0;
            expectedBytes = null;
            progressDeferred = false;
            progressSent = false;

            // RC-5: normalised as XHR's open() does — only DELETE, GET, HEAD,
            // OPTIONS, POST and PUT are upper-cased; open('patch') sends
            // "patch" (it was sent as PATCH, which hid the app's bug).
            requestMethod = normalizeMethod(String(method));
            requestUrl = url instanceof NativeURL ? url.href : String(url);
            requestAbsUrl = resolveUrl(requestUrl);
            sourceUrl = requestUrl;
            sourceAbsUrl = requestAbsUrl;
            requestHeaders = {};
            openMethod = method;
            openRest = args;
            requestHeaderList = [];
            redirectHandled = false;
            mockResponseHeaders = null;
            // Q-12: 3rd arg is `async`, defaulting to true only when omitted.
            // PER-46: when passed it converts to a boolean, as natively —
            // open(m, u, undefined) is synchronous. `!== false` made it async.
            requestIsAsync = args.length === 0 ? true : !!args[0];

            let finalUrl = url;

            // Redirect pre-match (url+method only) so we can rewrite the
            // URL passed to originalOpen. Request headers do not exist yet at
            // open() — setRequestHeader() runs after it — so a header or
            // GraphQL condition cannot be evaluated at this point.
            //
            // CQ-4: background.js validateRule() rejects a redirect rule
            // carrying a header condition, so url+method is sufficient to
            // decide whether a redirect rule matches.
            //
            // PER-10: but it is not sufficient to decide that the redirect
            // is the FIRST match. This used to scan redirect rules only, so
            // a mock or block above a broader redirect lost to it on XHR
            // while winning on fetch. It now runs the normal first-match
            // over every rule type and redirects only when the winner is a
            // redirect. If a rule above it has a header or GraphQL
            // condition, the decision waits for send(), which can judge it.
            // P-10c: skip the scan entirely when no enabled redirect rule exists.
            if (tmState.active && tmState._hasRedirectRules) {
                const first = findRule({
                    url: requestAbsUrl, method: requestMethod, headers: EMPTY_HEADERS, bodyText: null
                }, requestUrl);

                // PER-66: a call-filtered redirect is decided by send(),
                // which counts the call.
                if (first && (first.type || 'mock') === 'redirect' && !first.adv && !tmState._whole && !hasCallFilter(first) &&
                    !conditionalRuleAhead(first, requestAbsUrl, requestUrl, requestMethod) &&
                    relayAlive()) {
                    const newUrl = computeRedirectUrl(requestAbsUrl, first, requestUrl);
                    log(`Redirecting XHR ${requestMethod} ${requestUrl} -> ${newUrl} (Rule: ${first.name})`);
                    pendingRedirect = { rule: first, url: requestAbsUrl, redirectedTo: newUrl };
                    finalUrl = newUrl;
                    requestUrl = newUrl;
                    requestAbsUrl = resolveUrl(newUrl);
                    redirectHandled = true;
                }
            }

            return reflectApply(originalOpen, this, [method, finalUrl, ...args]);
        });

        // Override abort
        defineOwn(xhr, 'abort', function abort() {
            if (holding) {
                // EARLY: the native request was never sent, so the native
                // abort() would fire nothing. Run the request error steps
                // as a sent request's abort does.
                holding = false;
                heldSince = 0;
                generation++;
                isMocked = true;
                isAborted = true;
                failRequest('abort');
                setState('readyState', 0);
                return undefined;
            }
            if (!isMocked) return reflectApply(originalAbort, this, arguments);

            generation++;
            clearTimers();
            cancelPatchFetch();
            isAborted = true;

            if (mockDone) {
                // PER-39: abort() after the response completed fires no
                // event, natively — it only returns the object to UNSENT
                // with an empty, network-error response. Mocks fired abort
                // and a second loadend.
                clearOverrides();
                mockResponseHeaders = objectCreate(null);
                setState('readyState', 0);
                return undefined;
            }

            // PER-39: in flight, the request error steps run with readyState
            // DONE (readystatechange first, which mocks skipped), then the
            // object is UNSENT.
            failRequest('abort');
            setState('readyState', 0);
            return undefined;
        });

        // Override getResponseHeader/getAllResponseHeaders so mocked
        // responses expose the rule's response headers (Q-7) instead of
        // silently dropping them (only meaningful once mocked; otherwise
        // pass through to the real network response headers untouched).
        defineOwn(xhr, 'getResponseHeader', function getResponseHeader(name) {
            if (isMocked && mockResponseHeaders) {
                const value = headerValue(mockResponseHeaders, String(name).toLowerCase());
                return value !== undefined ? String(value) : null;
            }
            return reflectApply(originalGetResponseHeader, this, arguments);
        });

        // RC-6: overrideMimeType() is recorded, so a response this wrapper
        // delivers is decoded (and typed) by it, as a native one is.
        defineOwn(xhr, 'overrideMimeType', function overrideMimeType(mime) {
            if (isMocked && overridden.readyState && (xhr.readyState === 3 || xhr.readyState === 4)) {
                throw new DOMException("Failed to execute 'overrideMimeType' on 'XMLHttpRequest': MimeType cannot be overridden when the state is LOADING or DONE.",
                    'InvalidStateError');
            }
            const result = reflectApply(originalOverrideMimeType, this, arguments);
            overrideMime = parseMimeType(String(mime)) || { __proto__: null, essence: 'application/octet-stream', charset: null };
            return result;
        });

        defineOwn(xhr, 'getAllResponseHeaders', function getAllResponseHeaders() {
            if (isMocked && mockResponseHeaders) {
                const keys = objectKeys(mockResponseHeaders);
                let text = '';
                for (let i = 0; i < keys.length; i++) {
                    text += `${lower(keys[i])}: ${mockResponseHeaders[keys[i]]}\r\n`;
                }
                return text;
            }
            return reflectApply(originalGetAllResponseHeaders, this, arguments);
        });

        /**
         * EARLY: hold an async send() made before the first state. The
         * request leaves (or is answered) once the state arrives or
         * EARLY_HOLD_MS pass; xhr.timeout counts from this call.
         */
        function holdSend(args) {
            const gen = generation;
            holding = true;
            heldSince = Date.now();
            let limit = 0;
            try { limit = xhr.timeout; } catch (e) { /* no timeout */ }
            if (limit > 0) {
                timeoutTimer = later(() => {
                    timeoutTimer = null;
                    if (!holding) return;
                    holding = false;
                    heldSince = 0;
                    isMocked = true;
                    failRequest('timeout');
                }, limit);
            }
            holdForState().then(() => {
                if (gen !== generation || !holding) return;
                holding = false;
                if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
                // The native request, if it is the one that leaves, gets
                // only the time its timeout has left (as a delay rule's does).
                let current = 0;
                try { current = xhr.timeout; } catch (e) { /* no timeout */ }
                passTimeoutBudget(current, Date.now() - heldSince);
                try {
                    reflectApply(sendOverride, xhr, args);
                } catch (error) {
                    // RA-1: released because the frame was removed — its
                    // document is gone, and so is anyone to tell.
                    if (!realmDetached()) throw error;
                }
            });
            // RA-3: loadstart from inside send(), as natively, though the
            // request waits (an upload's loadstart comes when it leaves).
            if (gen === generation && holding && !startFired) {
                startFired = true;
                heldStart = true;
                fireProgress(xhr, 'loadstart', 0, 0, false);
            }
        }

        // Override send — this is where matching now happens (headers + body are only known here)
        const sendOverride = function send(body) {
            if (isAborted) return undefined;
            if (holding) {
                // As natively: send() again while the first is in flight.
                throw new DOMException("Failed to execute 'send' on 'XMLHttpRequest': The object's state must be OPENED.",
                    'InvalidStateError');
            }
            // RA-1: a removed frame's (or a page going away) cannot wait.
            if (!stateApplied && heldSince === 0 && !mayHold()) {
                sendFlag = true;
                return reflectApply(originalSend, this, arguments);
            }
            // EARLY: synchronous XHR cannot wait, and passes through.
            if (!stateApplied && requestIsAsync && heldSince === 0) {
                sendFlag = true;
                holdSend(arguments.length > 0 ? [snapshotBody(body)] : []); // BUG-1
                return undefined;
            }
            sendFlag = true;
            const resumedFrom = heldSince;
            heldSince = 0;
            held = resumedFrom > 0;

            if (resumedFrom === 0) callsMade++;
            if (!tmState.active) {
                return reflectApply(originalSend, this, arguments);
            }
            sendStart = held ? resumedFrom : Date.now();
            seen = null;
            if (tmState._observe > 0) {
                const mine = beginSeen('xhr');
                seen = mine;
                mine.at = sendStart;
                mine.credentials = xhr.withCredentials ? 'include' : 'same-origin';
                seenRequest(mine, requestAbsUrl, requestMethod, requestHeaders, xhrBodyText(body), body);
                const done = (event) => {
                    reflectApply(xhrEventTargetRemove, xhr, ['loadend', done]);
                    for (let i = 0; i < ENDS.length; i++) reflectApply(xhrEventTargetRemove, xhr, [ENDS[i], ended]);
                    if (event && seen === mine) seenXhr(mine, xhr, how);
                };
                let how = 'load';
                const ended = (event) => { how = event.type; };
                for (let i = 0; i < ENDS.length; i++) reflectApply(xhrEventTargetAdd, xhr, [ENDS[i], ended]);
                reflectApply(xhrEventTargetAdd, xhr, ['loadend', done]);
            }

            // Held calls and code that rewrites requests take it over first.
            if (tmState._whole && pipeline && requestIsAsync) {
                const call = xhrCall(body);
                const taken = pipeline.takesWhole(call);
                if (taken && relayAlive()) {
                    pendingRedirect = null;
                    runXhrPipeline(call, body, () => pipeline.whole(call, taken));
                    return undefined;
                }
            }

            if (tmState._whole && pipeline && !requestIsAsync && seen !== null) {
                const wanted = pipeline.takesWhole(xhrCall(body));
                if (wanted && (wanted.request || wanted.reply)) seen.note = 'Not paused: a synchronous request cannot wait';
            }

            // F3: the request-body pass, before the main first-match below,
            // which then matches the new body. It runs before the redirect
            // open() applied, so a redirect sends the new body too; it
            // matches the URL as the page opened it.
            let sendArgs = arguments;
            if (tmState._hasRequestBodyRules && requestMethod !== 'GET' && requestMethod !== 'HEAD') {
                const bodyRule = findRule({
                    url: sourceAbsUrl, method: requestMethod, headers: requestHeaders, bodyText: xhrBodyText(body)
                }, sourceUrl, 'requestBody', true);
                const rewritten = bodyRule && relayAlive()
                    ? rewriteRequestBody(bodyRule, body, { __proto__: null, url: sourceAbsUrl, method: requestMethod })
                    : null;
                if (rewritten) {
                    log(`${rewritten.note}: XHR ${requestMethod} ${sourceUrl} (Rule: ${bodyRule.name})`);
                    if (rewritten.changed) {
                        body = rewritten.body;
                        sendArgs = [body];
                        if (rewritten.json && headerValue(requestHeaders, 'content-type') === undefined) {
                            reflectApply(originalSetRequestHeader, xhr, ['Content-Type', 'application/json']);
                            requestHeaders['content-type'] = 'application/json';
                            requestHeaderList[requestHeaderList.length] = ['Content-Type', 'application/json'];
                        }
                    }
                    logAtLoadend(bodyRule, sourceAbsUrl, requestMethod, { __proto__: null, startedAt: sendStart, note: rewritten.note });
                }
            }

            // A redirect rule was already applied (URL rewritten) in open() —
            // the real network call now goes to the redirected URL; it is
            // logged when that response settles (PER-56).
            if (redirectHandled) {
                if (pendingRedirect) {
                    logAtLoadend(pendingRedirect.rule, pendingRedirect.url, requestMethod,
                        { startedAt: sendStart, redirectedTo: pendingRedirect.redirectedTo });
                    pendingRedirect = null;
                }
                return reflectApply(originalSend, this, sendArgs);
            }

            const bodyText = xhrBodyText(body);

            const rule = findRule({
                url: requestAbsUrl,
                method: requestMethod,
                headers: requestHeaders,
                bodyText
            }, requestUrl, null, true); // the counted scan (PER-66)

            if (!rule || !relayAlive()) {
                // No rule applies, so this response is a capture candidate.
                // XHR has no clone(), but reading responseText after the
                // fact is non-destructive — unlike a fetch body stream.
                if (isCaptureArmed()) {
                    xhr.addEventListener('load', function onCaptureLoad() {
                        xhr.removeEventListener('load', onCaptureLoad);
                        try {
                            const ct = xhr.getResponseHeader('content-type') || '';
                            if (!CAPTURE_TEXTUAL.test(ct)) return;
                            // responseText throws for arraybuffer/blob types.
                            const rt = (xhr.responseType === '' || xhr.responseType === 'text')
                                ? xhr.responseText
                                : null;
                            if (typeof rt !== 'string' || rt.length > CAPTURE_MAX_BODY) return;

                            const headers = {};
                            (xhr.getAllResponseHeaders() || '').trim().split(/[\r\n]+/).forEach((line) => {
                                const i = line.indexOf(':');
                                if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
                            });

                            emitCapture({
                                ts: Date.now(),
                                url: sanitizeUrlForLog(requestUrl),
                                method: requestMethod,
                                status: xhr.status,
                                statusText: xhr.statusText,
                                contentType: ct,
                                headers,
                                body: rt
                            });
                        } catch (e) {
                            // Best-effort only.
                        }
                    });
                }
                return reflectApply(originalSend, this, sendArgs);
            }

            // Anything 0.1.0 did not have is carried out by src/pipeline.js.
            if (rule.adv && pipeline) {
                const call = xhrCall(body);
                if (requestIsAsync) {
                    runXhrPipeline(call, body, () => pipeline.run(call, rule, null));
                    return undefined;
                }
                return sendAtOnce(call, rule, body, sendArgs);
            }

            const effectiveType = rule.type || 'mock';

            // PER-10: open() left this redirect undecided because a
            // conditional rule above it needed the headers or body (or the
            // rules changed in between). Re-opening an OPENED XHR fires no
            // event and keeps withCredentials, timeout and responseType;
            // it does clear the request headers, so they are replayed.
            if (effectiveType === 'redirect') {
                const newUrl = computeRedirectUrl(requestAbsUrl, rule, requestUrl);
                log(`Redirecting XHR ${requestMethod} ${requestUrl} -> ${newUrl} (Rule: ${rule.name})`);
                logAtLoadend(rule, requestAbsUrl, requestMethod, { startedAt: sendStart, redirectedTo: newUrl });
                reflectApply(originalOpen, xhr, [openMethod, newUrl, ...openRest]);
                for (let i = 0; i < requestHeaderList.length; i++) {
                    reflectApply(originalSetRequestHeader, xhr, requestHeaderList[i]);
                }
                requestUrl = newUrl;
                requestAbsUrl = resolveUrl(newUrl);
                redirectHandled = true;
                return reflectApply(originalSend, this, sendArgs);
            }

            // Q-12: synchronous XHR (open(..., false)) blocks the calling
            // thread inside this very call — none of the setTimeout-based
            // delivery below can run before the caller reads
            // status/responseText immediately after send() returns. Only
            // the paths that can be delivered synchronously are honored;
            // anything that inherently needs async work (patch mode's
            // real fetch, an explicit delay) falls back to a real
            // synchronous network call rather than silently doing nothing.
            if (!requestIsAsync) {
                if (effectiveType === 'block') {
                    takeOver(body);
                    logInterception(rule, requestUrl, requestMethod, 0, xhrTiming());
                    failRequest('error');
                    return undefined;
                }

                if (effectiveType === 'mock' && ((rule.response && rule.response.mode) || 'static') === 'static') {
                    const cfg = getResponseConfig(rule);
                    let responseText = '';
                    if (!hasNoBody(cfg.statusCode, requestMethod)) {
                        responseText = renderBody(cfg.body, { url: requestAbsUrl, method: requestMethod });
                    }
                    const mockHeaders = buildMockHeaders(cfg.headers, rule);
                    if (redirectLocation(cfg.statusCode, mockHeaders) !== null) {
                        return followSyncRedirect(rule, cfg.statusCode, mockHeaders, body);
                    }
                    takeOver(body);
                    logInterception(rule, requestUrl, requestMethod, cfg.statusCode, xhrTiming());
                    finishMock(responseText, cfg.statusCode, cfg.statusText, mockHeaders);
                    return undefined;
                }

                // delay / patch / anything else can't be honored without
                // blocking the thread — pass through to a real synchronous request.
                log(`Rule "${rule.name}" (type ${effectiveType}) cannot be mocked on a synchronous XHR; passing through`);
                return reflectApply(originalSend, this, sendArgs);
            }

            if (effectiveType === 'block') {
                log(`Blocked XHR ${requestMethod} ${requestUrl} (Rule: ${rule.name})`);
                takeOver(body);
                logInterception(rule, requestUrl, requestMethod, 0, xhrTiming());
                mockTimeout = later(() => { mockTimeout = null; failRequest('error'); }, 10);
                return undefined;
            }

            if (effectiveType === 'delay') {
                log(`Delaying XHR ${requestMethod} ${requestUrl} by ${rule.delayMs}ms (Rule: ${rule.name})`);
                // Not takeOver(): see its comment — the native send() below
                // fires this request's loadstart (and upload events), once,
                // when it leaves.
                isMocked = true;
                logAtLoadend(rule, requestAbsUrl, requestMethod, { startedAt: sendStart });

                // PER-17: the hold counts toward xhr.timeout. A delay of at
                // least the timeout times out at the timeout, as the real
                // request would have; a shorter one hands the native request
                // only the time left. The hold used to be free, so axios
                // `timeout: 1000` against a 3 s delay rule succeeded.
                let limit = 0;
                try { limit = xhr.timeout; } catch (e) { /* no timeout */ }
                if (limit > 0 && rule.delayMs >= limit) {
                    timeoutTimer = later(() => { timeoutTimer = null; failRequest('timeout'); }, limit);
                    return undefined;
                }
                const delayedBody = snapshotBody(body); // BUG-1: as it was at send()
                mockTimeout = later(() => {
                    mockTimeout = null;
                    isMocked = false; // hand off to the real network request
                    let current = 0;
                    try { current = xhr.timeout; } catch (e) { /* no timeout */ }
                    passTimeoutBudget(current, Date.now() - sendStart);
                    reflectApply(originalSend, xhr, [delayedBody]);
                }, rule.delayMs);
                return undefined;
            }

            if (effectiveType === 'mock') {
                const cfg = getResponseConfig(rule);

                if (cfg.mode === 'patch') {
                    takeOver(body);
                    runPatchFlow(rule);
                    return undefined;
                }

                // F4: off in Settings, or refused by the page's CSP, is
                // known now — the native send() takes the request as is.
                if (cfg.mode === 'code') {
                    const fn = codeFunction(rule, cfg.codeKey);
                    if (typeof fn !== 'function') {
                        log(`Code response not served for XHR ${requestMethod} ${requestUrl} (Rule: ${rule.name}): ${fn.note}`);
                        logAtLoadend(rule, requestAbsUrl, requestMethod, { __proto__: null, startedAt: sendStart, note: fn.note });
                        return reflectApply(originalSend, this, sendArgs);
                    }
                    takeOver(body);
                    runCodeFlow(rule, fn);
                    return undefined;
                }

                // mode === 'static'
                log(`Intercepted XHR ${requestMethod} ${requestUrl} (Rule: ${rule.name})`);
                takeOver(body);
                // PER-42: a followed 3xx says so in the log.
                const followed = redirectLocation(cfg.statusCode, buildMockHeaders(cfg.headers, rule)) !== null;
                logInterception(rule, requestUrl, requestMethod, cfg.statusCode,
                    xhrTiming(followed ? { note: `Mocked ${cfg.statusCode} redirect followed` } : null));
                runStaticMockFlow(rule);
                return undefined;
            }

            // Anything else — passthrough.
            return reflectApply(originalSend, this, sendArgs);
        };
        defineOwn(xhr, 'send', sendOverride);

        // Override setRequestHeader — record it AND always call through so
        // headers still reach the network for the passthrough case.
        defineOwn(xhr, 'setRequestHeader', function setRequestHeader(name, value) {
            if (sendFlag) {
                throw new DOMException("Failed to execute 'setRequestHeader' on 'XMLHttpRequest': The object's state must be OPENED.",
                    'InvalidStateError');
            }
            // The native call first: a name or value it refuses throws
            // before anything is recorded.
            const result = reflectApply(originalSetRequestHeader, this, arguments);
            // RC-4: a repeated name combines ("first, second"), as XHR's
            // author request headers do; the record kept only the last.
            const key = lower(String(name));
            const text = trimHttpWhitespace(String(value));
            requestHeaders[key] = hasOwn(requestHeaders, key) ? requestHeaders[key] + ', ' + text : text;
            requestHeaderList[requestHeaderList.length] = [name, value];
            return result;
        });
    }

    // --- INTERCEPTOR: EVENTSOURCE ---
    //
    // EVENTSOURCE: `new EventSource(url)` is matched like a fetch — method
    // GET, resource type fetch-xhr, the absolute URL and this frame's host —
    // and the first matching interceptor rule applies:
    //   block    — an `error` event, and readyState CLOSED;
    //   redirect — the native EventSource is constructed with the new URL;
    //   delay    — the real connection opens after delayMs, CONNECTING meanwhile;
    //   mock     — `open`, then the body as events (SSE text, or the whole
    //              body as one message), then OPEN with no reconnect until
    //              close().
    // With no rule the page gets the native object itself. A rule that defers
    // or replaces the connection gets a stand-in: a real EventTarget whose
    // prototype is EventSource.prototype, with the EventSource members as own
    // properties (as the XHR overrides are, PER-43).
    const NativeEventSource = typeof window.EventSource === 'function' ? window.EventSource : null;
    // Read off globalThis (the page's window here): eslint's browser globals list neither.
    const NativeEventTarget = typeof globalThis.EventTarget === 'function' ? globalThis.EventTarget : null;
    const NativeEvent = typeof Event === 'function' ? Event : null;
    const NativeMessageEvent = typeof globalThis.MessageEvent === 'function' ? globalThis.MessageEvent : null;
    const eventTargetAdd = NativeEventTarget ? NativeEventTarget.prototype.addEventListener : null;
    const eventTargetDispatch = NativeEventTarget ? NativeEventTarget.prototype.dispatchEvent : null;
    const nativeEventSourceState = NativeEventSource
        ? (Object.getOwnPropertyDescriptor(NativeEventSource.prototype, 'readyState') || EMPTY_RECORD).get
        : null;
    const nativeEventSourceClose = NativeEventSource ? NativeEventSource.prototype.close : null;
    const messageEventData = NativeMessageEvent
        ? (Object.getOwnPropertyDescriptor(NativeMessageEvent.prototype, 'data') || EMPTY_RECORD).get
        : null;
    const ES_NOTE = 'EventSource';
    const ES_CONNECTING = 0;
    const ES_OPEN = 1;
    const ES_CLOSED = 2;
    const SSE_DATA_LINE = /(^|[\r\n])data(:|[\r\n]|$)/;

    if (spliceTapGlobalsReady && NativeEventSource && NativeEventTarget && NativeEvent && NativeMessageEvent) {
        // PER-7 / PER-14 shape: named EventSource, length 1, a TypeError
        // without `new`, and Reflect.construct with new.target so a subclass
        // gets its own prototype.
        const EventSourceWrapper = function EventSource(url) {
            if (new.target === undefined) {
                throw new TypeError("Failed to construct 'EventSource': Please use the 'new' operator, " +
                    'this DOM object constructor cannot be called as a function.');
            }
            const args = arguments;
            if (stateApplied && (!tmState.active || !tmState.hasRules) && !(tmState._observe > 0)) {
                return reflectConstruct(NativeEventSource, args, new.target);
            }
            return openEventSource(args, new.target);
        };
        maskNative(EventSourceWrapper); // RA-5
        installEventSourceWrapper(EventSourceWrapper);
    }

    function installEventSourceWrapper(Wrapper) {
        const nativePrototype = NativeEventSource.prototype;
        defineProperty(Wrapper, 'prototype', { __proto__: null, value: nativePrototype, writable: false });
        try {
            defineProperty(nativePrototype, 'constructor', {
                __proto__: null, value: Wrapper, writable: true, enumerable: false, configurable: true
            });
        } catch (e) {
            // A prototype frozen before this ran: leave its constructor.
        }
        try { setPrototypeOf(Wrapper, getPrototypeOf(NativeEventSource)); } catch (e) { /* keep Function.prototype */ }
        const statics = ['CONNECTING', 'OPEN', 'CLOSED'];
        for (let i = 0; i < statics.length; i++) {
            defineProperty(Wrapper, statics[i], {
                __proto__: null, value: NativeEventSource[statics[i]], writable: false, enumerable: true, configurable: false
            });
        }
        window.EventSource = Wrapper;
    }

    /** The first interceptor rule for an EventSource URL (the counted scan, PER-66), or null. */
    function eventSourceRule(absUrl, rawUrl) {
        if (!tmState.active || !tmState.hasRules) return null;
        const rule = findRule({ url: absUrl, method: 'GET', headers: EMPTY_HEADERS, bodyText: null }, rawUrl, null, true);
        return rule && relayAlive() ? rule : null;
    }

    /** The constructor arguments with the URL replaced. */
    function eventSourceArgs(args, url) {
        return args.length > 1 ? [url, args[1]] : [url];
    }

    /**
     * EVENTSOURCE: decide what `new EventSource(...)` gets. Anything the
     * native constructor would refuse (no URL, an unparseable one) goes to it
     * so the page sees its own error.
     */
    function openEventSource(args, newTarget) {
        if (args.length === 0) return reflectConstruct(NativeEventSource, args, newTarget);
        const rawUrl = `${args[0]}`;
        let absUrl;
        try {
            absUrl = new NativeURL(rawUrl, baseUrl()).href;
        } catch (e) {
            return reflectConstruct(NativeEventSource, args, newTarget);
        }

        if (!stateApplied && !mayHold()) return reflectConstruct(NativeEventSource, args, newTarget); // RA-1
        if (!stateApplied) {
            // EARLY: CONNECTING on a stand-in until the first state (or
            // EARLY_HOLD_MS); then the rule now present, or the real stream.
            const heldSince = Date.now();
            const pending = createEventSourceFacade(newTarget, absUrl, args);
            holdForState().then(() => {
                if (pending.state.closed) return;
                const found = eventSourceRule(absUrl, rawUrl);
                if (found) applyEventSourceRule(pending, found, absUrl, rawUrl, heldSince);
                else pending.connect(absUrl);
            });
            return pending.target;
        }

        const rule = eventSourceRule(absUrl, rawUrl);
        if (!rule) {
            if (!(tmState._observe > 0)) return reflectConstruct(NativeEventSource, args, newTarget);
            const watched = createEventSourceFacade(newTarget, absUrl, args);
            watched.connect(absUrl);
            return watched.target;
        }
        const type = rule.type || 'mock';
        if (type === 'redirect' && !(tmState._observe > 0) && rule.adv !== true) {
            const newUrl = computeRedirectUrl(absUrl, rule, rawUrl);
            log(`Redirecting EventSource ${absUrl} -> ${newUrl} (Rule: ${rule.name})`);
            logInterception(rule, absUrl, 'GET', null, { __proto__: null, redirectedTo: newUrl, note: ES_NOTE });
            return reflectConstruct(NativeEventSource, eventSourceArgs(args, newUrl), newTarget);
        }
        const facade = createEventSourceFacade(newTarget, absUrl, args);
        applyEventSourceRule(facade, rule, absUrl, rawUrl, null);
        return facade.target;
    }

    /**
     * The stand-in an EventSource rule controls. `connect(url)` hands it to
     * a native EventSource whose events it re-dispatches; until then (or for
     * a mock, ever) it reports its own readyState and dispatches its own
     * events.
     */
    function createEventSourceFacade(newTarget, absUrl, args) {
        const target = reflectConstruct(NativeEventTarget, [], newTarget);
        const init = args.length > 1 ? args[1] : undefined;
        const withCredentials = !!(init !== null && typeof init === 'object' && init.withCredentials);
        const state = objectCreate(null);
        state.readyState = ES_CONNECTING;
        state.native = null;
        state.closed = false;
        state.timers = [];
        state.lastEventId = '';
        const wanted = objectCreate(null); // event types to re-dispatch from the native object
        const forwarded = objectCreate(null);
        let origin = '';
        try { origin = new NativeURL(absUrl).origin; } catch (e) { /* leave it empty */ }

        const facade = objectCreate(null);
        facade.target = target;
        facade.state = state;
        facade.args = args;
        facade.origin = origin;
        // Someone looks at this page's calls: the stream is one of them.
        const seen = tmState._observe > 0 && !orphaned ? beginSeen('eventsource') : null;
        facade.seen = seen;
        if (seen) tellRelay('seen', { __proto__: null, id: seen.id, kind: 'eventsource', at: seen.at, url: absUrl, method: 'GET', headers: { Accept: 'text/event-stream' }, body: null });
        const endSeen = (status) => {
            if (!seen || seen.over) return;
            seen.over = true;
            finishSeen(seen, { __proto__: null, status, headers: { 'content-type': 'text/event-stream' }, failed: status === 0 ? 'No answer' : undefined });
        };
        facade.endSeen = endSeen;

        function dispatch(event) {
            if (seen && !seen.over) {
                if (event instanceof NativeMessageEvent) {
                    const item = objectCreate(null);
                    item.dir = 'in';
                    item.at = Date.now();
                    item.data = `${messageEventData ? reflectApply(messageEventData, event, []) : event.data}`;
                    if (event.type !== 'message') item.event = event.type;
                    if (event.lastEventId) item.eventId = event.lastEventId;
                    tellRelay('seen', { __proto__: null, id: seen.id, item });
                } else if (event.type === 'open') {
                    seen.opened = true;
                    tellRelay('seen', { __proto__: null, id: seen.id, item: { open: true, at: Date.now() } });
                } else if (event.type === 'error' && readyState() === ES_CLOSED) endSeen(seen.opened ? 200 : 0);
            }
            return reflectApply(eventTargetDispatch, target, [event]);
        }
        facade.dispatch = dispatch;

        function relay(event) {
            if (state.closed) return;
            const type = event.type;
            if (event instanceof NativeMessageEvent) {
                dispatch(new NativeMessageEvent(type, {
                    __proto__: null,
                    data: messageEventData ? reflectApply(messageEventData, event, []) : event.data,
                    origin: event.origin,
                    lastEventId: event.lastEventId
                }));
            } else {
                dispatch(new NativeEvent(type));
            }
        }

        function forward(type) {
            const name = `${type}`;
            wanted[name] = true;
            if (state.native && !forwarded[name]) {
                forwarded[name] = true;
                reflectApply(eventTargetAdd, state.native, [name, relay]);
            }
        }

        facade.later = (fn, ms) => {
            const timer = setTimeout(() => { if (!state.closed) fn(); }, ms);
            state.timers[state.timers.length] = timer;
            return timer;
        };

        /** Open the real connection, to `url`, behind the stand-in. */
        facade.connect = (url) => {
            if (state.closed || state.native) return;
            state.native = reflectConstruct(NativeEventSource, eventSourceArgs(args, url));
            forward('open');
            forward('message');
            forward('error');
            const names = objectKeys(wanted);
            for (let i = 0; i < names.length; i++) forward(names[i]);
        };

        function readyState() {
            if (state.closed) return ES_CLOSED;
            if (!state.native) return state.readyState;
            return nativeEventSourceState ? reflectApply(nativeEventSourceState, state.native, []) : state.native.readyState;
        }

        function close() {
            if (state.closed) return undefined;
            endSeen(seen && seen.opened ? 200 : null);
            state.closed = true;
            state.readyState = ES_CLOSED;
            for (let i = 0; i < state.timers.length; i++) clearTimeout(state.timers[i]);
            state.timers = [];
            if (state.native) {
                if (nativeEventSourceClose) reflectApply(nativeEventSourceClose, state.native, []);
                else state.native.close();
            }
            return undefined;
        }
        facade.close = close;

        // RA-3: the stand-in has no own properties: EventSource.prototype's
        // own members answer for it (see installFacadeHooks), so
        // EventSource.prototype.close.call(es), the readyState getter and
        // Object.getOwnPropertyNames(es) behave as on a native one.
        facade.url = absUrl;
        facade.withCredentials = withCredentials;
        facade.readyState = readyState;
        facade.forward = forward;
        facade.handlers = objectCreate(null);
        facadeHandlers(facade);
        installFacadeHooks();
        for (let i = 0; i < ES_HANDLER_TYPES.length; i++) {
            const type = ES_HANDLER_TYPES[i];
            if (contains(prototypeHandlers, type)) continue;
            // A runtime whose EventSource.prototype lacks the attribute (not Chrome): an own one.
            defineProperty(target, 'on' + type, {
                __proto__: null,
                enumerable: false,
                configurable: true,
                get() { return facade.getHandler(type); },
                set(value) { facade.setHandler(type, value); }
            });
        }
        reflectApply(weakMapSet, eventSourceFacades, [target, facade]);
        return facade;
    }

    // RA-3: stand-in EventSource -> its facade.
    const eventSourceFacades = new NativeWeakMap();
    let facadeHooksInstalled = false;
    const ES_HANDLER_TYPES = ['open', 'message', 'error'];

    /**
     * RA-3: EventSource.prototype's own accessors and close() answer for a
     * stand-in as for a native object: each one serves a stand-in from its
     * facade and anything else through the native member. Installed the
     * first time a stand-in is made (a page that never opens an EventSource
     * early or under a rule keeps the native prototype untouched).
     * addEventListener on the prototype learns which event types a stand-in
     * must re-dispatch from its real connection; for anything else it is
     * EventTarget.prototype's, looked up at each call as inheritance would.
     */
    function installFacadeHooks() {
        if (facadeHooksInstalled) return;
        facadeHooksInstalled = true;
        const proto = NativeEventSource.prototype;
        const facadeOf = (object) => reflectApply(weakMapGet, eventSourceFacades, [object]);
        const define = (name, descriptor) => {
            try {
                defineProperty(proto, name, descriptor);
            } catch (e) { /* a frozen prototype: its stand-ins keep the native members */ }
        };
        const nativeDescriptor = (name) => objectGetOwnPropertyDescriptor(proto, name) || EMPTY_RECORD;

        const getters = {
            __proto__: null,
            get url() { const f = facadeOf(this); return f ? f.url : reflectApply(nativeUrlGet, this, []); },
            get withCredentials() { const f = facadeOf(this); return f ? f.withCredentials : reflectApply(nativeWithCredentialsGet, this, []); },
            get readyState() { const f = facadeOf(this); return f ? f.readyState() : reflectApply(nativeReadyStateGet, this, []); }
        };
        const nativeUrlGet = nativeDescriptor('url').get;
        const nativeWithCredentialsGet = nativeDescriptor('withCredentials').get;
        const nativeReadyStateGet = nativeDescriptor('readyState').get;
        const names = ['url', 'withCredentials', 'readyState'];
        for (let i = 0; i < names.length; i++) {
            const original = nativeDescriptor(names[i]);
            if (typeof original.get !== 'function') continue;
            const get = objectGetOwnPropertyDescriptor(getters, names[i]).get;
            maskNative(get, 'get ' + names[i]);
            define(names[i], { __proto__: null, get, set: undefined, enumerable: original.enumerable, configurable: true });
        }

        const nativeClose = nativeEventSourceClose;
        const methods = {
            __proto__: null,
            close() {
                const f = facadeOf(this);
                return f ? f.close() : reflectApply(nativeClose, this, []);
            },
            addEventListener(type, listener) {
                const f = facadeOf(this);
                if (f && arguments.length > 0) f.forward(type);
                const inherited = NativeEventTarget.prototype.addEventListener;
                return reflectApply(inherited, this, arguments);
            }
        };
        if (typeof nativeClose === 'function') {
            maskNative(methods.close, 'close');
            define('close', { __proto__: null, value: methods.close, writable: true, enumerable: nativeDescriptor('close').enumerable, configurable: true });
        }
        maskNative(methods.addEventListener, 'addEventListener');
        define('addEventListener', { __proto__: null, value: methods.addEventListener, writable: true, enumerable: true, configurable: true });

        for (let i = 0; i < ES_HANDLER_TYPES.length; i++) {
            const type = ES_HANDLER_TYPES[i];
            const name = 'on' + type;
            const original = nativeDescriptor(name);
            if (typeof original.get !== 'function' || typeof original.set !== 'function') continue;
            const accessor = {
                __proto__: null,
                get() {
                    const f = facadeOf(this);
                    return f ? f.getHandler(type) : reflectApply(original.get, this, []);
                },
                set(value) {
                    const f = facadeOf(this);
                    if (f) f.setHandler(type, value);
                    else reflectApply(original.set, this, [value]);
                }
            };
            maskNative(accessor.get, 'get ' + name);
            maskNative(accessor.set, 'set ' + name);
            define(name, { __proto__: null, get: accessor.get, set: accessor.set, enumerable: original.enumerable, configurable: true });
            prototypeHandlers[prototypeHandlers.length] = type;
        }
    }
    const prototypeHandlers = [];

    /**
     * An `on<type>` event handler attribute of a stand-in: its listener is
     * registered when it is first set, and calls whatever handler is
     * current, as natively.
     */
    function facadeHandlers(facade) {
        const registered = objectCreate(null);
        facade.getHandler = (type) => (facade.handlers[type] === undefined ? null : facade.handlers[type]);
        facade.setHandler = (type, value) => {
            facade.handlers[type] = typeof value === 'function' || (value !== null && typeof value === 'object') ? value : null;
            if (facade.handlers[type] !== null && !registered[type]) {
                registered[type] = true;
                facade.forward(type);
                reflectApply(eventTargetAdd, facade.target, [type, function invoke(event) {
                    const handler = facade.handlers[type];
                    if (typeof handler === 'function') return reflectApply(handler, facade.target, [event]);
                    return undefined;
                }]);
            }
        };
    }

    /**
     * EVENTSOURCE: parse SSE text into events, as the event-stream
     * interpretation does — `event:`, `id:` and multi-line `data:`, comments
     * and `retry:` ignored, an event dispatched at each blank line. The end
     * of a mock body ends its last event too, so a body need not finish with
     * a blank line.
     */
    function parseEventStream(text) {
        const events = [];
        let data = '';
        let hasData = false;
        let type = '';
        let id = null;
        let lastId = null;
        function flush() {
            if (id !== null) lastId = id;
            id = null;
            if (hasData) {
                const event = objectCreate(null);
                event.type = type || 'message';
                event.data = slice(data, 0, data.length - 1);
                event.lastEventId = lastId;
                events[events.length] = event;
            }
            data = '';
            hasData = false;
            type = '';
        }
        let start = 0;
        for (let i = 0; i <= text.length; i++) {
            const ch = i < text.length ? text[i] : '\n';
            if (ch !== '\n' && ch !== '\r') continue;
            const line = slice(text, start, i);
            if (ch === '\r' && text[i + 1] === '\n') i++;
            start = i + 1;
            if (line === '') {
                flush();
                continue;
            }
            if (line[0] === ':') continue;
            const colon = indexOf(line, ':');
            const field = colon === -1 ? line : slice(line, 0, colon);
            let value = colon === -1 ? '' : slice(line, colon + 1);
            if (value[0] === ' ') value = slice(value, 1);
            if (field === 'data') {
                data += value + '\n';
                hasData = true;
            } else if (field === 'event') {
                type = value;
            } else if (field === 'id' && indexOf(value, '\u0000') === -1) {
                id = value;
            }
        }
        flush();
        return events;
    }

    /** A mock body's events: SSE text event by event, anything else as one message. */
    function mockEvents(text) {
        if (matches(SSE_DATA_LINE, text)) return parseEventStream(text);
        if (text === '') return [];
        const event = objectCreate(null);
        event.type = 'message';
        event.data = text;
        event.lastEventId = null;
        return [event];
    }

    /**
     * EVENTSOURCE: apply a block, delay or mock rule to a stand-in.
     * `heldSince` (EARLY): when the construction was held for state, its
     * start, so the log's elapsedMs covers the hold.
     */
    function applyEventSourceRule(facade, rule, absUrl, rawUrl, heldSince) {
        const type = rule.type || 'mock';
        const startedAt = typeof heldSince === 'number' ? heldSince : undefined;
        const outcome = (fields) => objectAssign(objectCreate(null), { note: ES_NOTE, startedAt }, fields || EMPTY_RECORD);
        if (facade.seen) seenRule(facade.seen, rule, undefined, true);

        // Feature 7: a wait worked with whatever decides.
        const wait = rule.also && rule.also.wait ? rule.also.wait : null;
        if (wait && !rule.waited) {
            facade.later(() => {
                logInterception(wait, absUrl, 'GET', null, outcome());
                applyEventSourceRule(facade, objectAssign(objectCreate(null), rule, { waited: true }), absUrl, rawUrl, heldSince);
            }, wait.delayMs > 0 ? wait.delayMs : 0);
            return;
        }
        const where = rule.also && rule.also.where ? rule.also.where : null;
        if (rule.real === true) {
            logInterception(rule, absUrl, 'GET', null, outcome({ note: `${ES_NOTE}. The real one, after its steps` }));
            facade.connect(absUrl);
            return;
        }
        if (type === 'redirect' && rule.redirect && rule.redirect.via === 'splicetap') {
            logInterception(rule, absUrl, 'GET', null, outcome({ note: `${ES_NOTE}. A stream cannot go through SpliceTap; it went to the site` }));
            facade.connect(absUrl);
            return;
        }

        if (type === 'redirect') {
            const newUrl = computeRedirectUrl(absUrl, rule, rawUrl);
            log(`Redirecting EventSource ${absUrl} -> ${newUrl} (Rule: ${rule.name})`);
            logInterception(rule, absUrl, 'GET', null, outcome({ redirectedTo: newUrl }));
            facade.connect(newUrl);
            return;
        }

        if (type === 'block') {
            log(`Blocked EventSource ${absUrl} (Rule: ${rule.name})`);
            logInterception(rule, absUrl, 'GET', 0, outcome());
            facade.later(() => failEventSource(facade), 0);
            return;
        }

        if (type === 'delay') {
            const delayMs = rule.delayMs > 0 ? rule.delayMs : 0;
            log(`Delaying EventSource ${absUrl} by ${delayMs}ms (Rule: ${rule.name})`);
            const since = typeof heldSince === 'number' ? heldSince : Date.now();
            facade.later(() => {
                logInterception(rule, absUrl, 'GET', null, outcome({ startedAt: since }));
                facade.connect(absUrl);
            }, delayMs);
            return;
        }

        // mock
        const r = rule.response;
        if (r && r.fault && (r.fault.kind === 'offline' || r.fault.kind === 'never')) {
            logInterception(rule, absUrl, 'GET', null, outcome({ finalStatus: 'failed' }));
            if (r.fault.kind === 'offline') facade.later(() => failEventSource(facade), r.delay > 0 ? r.delay : 0);
            return;
        }
        if (r && r.stream) {
            playEventStream(facade, rule, absUrl, outcome());
            return;
        }
        if (r && r.file) {
            askLater('body', { __proto__: null, id: r.file.id }).then((got) => {
                if (facade.state.closed) return;
                const text = got && got.bytes ? decodeUtf8(got.bytes) : null;
                if (text === null) {
                    logInterception(rule, absUrl, 'GET', null, outcome({ note: `${ES_NOTE}. The file is missing; the real stream was used` }));
                    facade.connect(absUrl);
                    return;
                }
                serveEventSourceMock(facade, rule, absUrl, r.statusCode || 200, r.raw === true ? text : renderBody(text, { __proto__: null, url: absUrl, method: 'GET' }), r.delay || 0, outcome());
            });
            return;
        }
        const cfg = getResponseConfig(rule);
        if (cfg.mode === 'patch') {
            // Patch mode merges into a JSON body; an event stream has none.
            const slow = r && r.delay > 0 ? r.delay : 0;
            const why = slow > 0 ? ES_NOTE : `${ES_NOTE} — patch mode does not apply to an event stream`;
            const go = () => {
                logInterception(rule, absUrl, 'GET', null, outcome({ note: why }));
                const to = where ? computeRedirectUrl(absUrl, where, rawUrl) : absUrl;
                facade.connect(to);
            };
            if (slow > 0) facade.later(go, slow);
            else go();
            return;
        }
        if (cfg.mode === 'code') {
            const fn = codeFunction(rule, cfg.codeKey);
            if (typeof fn !== 'function') {
                logInterception(rule, absUrl, 'GET', null, outcome({ note: `${ES_NOTE} — ${fn.note}` }));
                facade.connect(absUrl);
                return;
            }
            (async () => {
                const produced = await runCode(fn, codeRequest(absUrl, 'GET', EMPTY_RECORD, null), rule);
                if (facade.state.closed) return;
                if (produced.note !== undefined) {
                    logInterception(rule, absUrl, 'GET', null, outcome({ note: `${ES_NOTE} — ${produced.note}` }));
                    facade.connect(absUrl);
                    return;
                }
                serveEventSourceMock(facade, rule, absUrl, produced.status, produced.text, cfg.delay, outcome());
            })();
            return;
        }
        serveEventSourceMock(facade, rule, absUrl, cfg.statusCode,
            r && r.raw === true ? plainBody(cfg.body) : renderBody(cfg.body, { __proto__: null, url: absUrl, method: 'GET' }),
            cfg.delay, outcome());
    }

    /** Feature 15: a script of messages, each after its own wait, and how it ends. */
    function playEventStream(facade, rule, absUrl, outcome) {
        const r = rule.response;
        const script = r.stream;
        const items = script.items || [];
        const rounds = script.repeat > 0 ? script.repeat : 1;
        const status = r.statusCode || 200;
        log(`Intercepted EventSource ${absUrl} (Rule: ${rule.name})`);
        logInterception(rule, absUrl, 'GET', status, outcome);
        const say = (event) => {
            if (event.lastEventId !== null) facade.state.lastEventId = event.lastEventId;
            facade.dispatch(new NativeMessageEvent(event.type, {
                __proto__: null, data: event.data, origin: facade.origin, lastEventId: facade.state.lastEventId
            }));
        };
        const fill = (text) => (r.raw === true ? `${text}` : renderBody(text, { __proto__: null, url: absUrl, method: 'GET' }));
        facade.later(() => {
            if (status !== 200) {
                failEventSource(facade);
                return;
            }
            facade.state.readyState = ES_OPEN;
            facade.dispatch(new NativeEvent('open'));
            const start = Date.now();
            let due = 0;
            let text = ''; // a script of plain pieces is read as the text of a stream
            const run = (n) => {
                if (n >= items.length * rounds) {
                    if (script.kind !== 'sse') {
                        const events = mockEvents(text);
                        for (let i = 0; i < events.length && !facade.state.closed; i++) say(events[i]);
                    }
                    // A server that closes makes a page connect again; a break does too.
                    if (script.end === 'break') facade.later(() => failEventSource(facade), 0);
                    return;
                }
                const item = items[n % items.length];
                due += item.wait > 0 ? item.wait : 0;
                facade.later(() => {
                    const data = fill(item.data);
                    if (script.kind === 'sse') say({ __proto__: null, type: item.event || 'message', data, lastEventId: item.id !== undefined && item.id !== '' ? `${item.id}` : null });
                    else text += data;
                    run(n + 1);
                }, Math.max(0, start + due - Date.now()));
            };
            run(0);
        }, r.delay > 0 ? r.delay : 0);
    }

    /** The connection fails: `error`, and CLOSED with no reconnect. */
    function failEventSource(facade) {
        facade.state.readyState = ES_CLOSED;
        facade.state.closed = true;
        facade.dispatch(new NativeEvent('error'));
    }

    /**
     * EVENTSOURCE: a mock's response. After `delay`, `open`, then each event
     * in a task of its own (so close() from a handler stops the rest), then
     * OPEN until close(). A status other than 200 fails the connection, as
     * natively.
     */
    function serveEventSourceMock(facade, rule, absUrl, status, text, delay, outcome) {
        log(`Intercepted EventSource ${absUrl} (Rule: ${rule.name})`);
        logInterception(rule, absUrl, 'GET', status, outcome);
        facade.later(() => {
            if (status !== 200) {
                failEventSource(facade);
                return;
            }
            facade.state.readyState = ES_OPEN;
            facade.dispatch(new NativeEvent('open'));
            const events = mockEvents(typeof text === 'string' ? text : '');
            // One task after `open`; close() from any handler stops the rest.
            // (A timer per event is clamped to 4 ms once nested, so a long
            // mock would trickle in.)
            facade.later(() => {
                for (let i = 0; i < events.length && !facade.state.closed; i++) {
                    const event = events[i];
                    if (event.lastEventId !== null) facade.state.lastEventId = event.lastEventId;
                    facade.dispatch(new NativeMessageEvent(event.type, {
                        __proto__: null, data: event.data, origin: facade.origin, lastEventId: facade.state.lastEventId
                    }));
                }
            }, 0);
        }, delay > 0 ? delay : 0);
    }

    // --- SYNC STATE ---
    // Transport note: see the header comment and content/content.js — this is
    // a nonce-keyed CustomEvent on `document`, not window.postMessage/'message'.
    function onSyncState(event) {
        // Contract B: through the captured `detail` getter — a page that
        // wrapped CustomEvent.prototype's would get the whole payload.
        const payload = eventDetail(event);

        // Validate payload
        if (!payload || typeof payload !== 'object') {
            console.warn('Invalid state payload received');
            return;
        }
        if (orphaned) return;

        // SWS-1: the rules themselves stay with the relay (src/rule-oracle.js).
        // This frame gets a summary — are there rules, which request parts
        // must be read — and asks the relay per request. Contract B: read
        // through own properties only.
        const settings = ownValue(payload, 'settings');
        tmState.active = ownValue(payload, 'active') !== false;
        tmState.hasRules = ownValue(payload, 'hasRules') === true;
        tmState.settings = settings && typeof settings === 'object' ? toNullProto(settings, true) : objectCreate(null);
        tmState._anyRuleUsesHeaders = ownValue(payload, 'usesHeaders') === true;
        tmState._anyRuleUsesGraphQL = ownValue(payload, 'usesGraphQL') === true;
        tmState._hasRedirectRules = ownValue(payload, 'hasRedirect') === true;
        tmState._hasRequestBodyRules = ownValue(payload, 'hasRequestBody') === true;
        tmState._anyRuleUsesPayload = ownValue(payload, 'usesPayload') === true; // B2-F7
        tmState._whole = ownValue(payload, 'whole') === true;
        tmState._observe = Number(ownValue(payload, 'observe')) || 0;
        tellErrors();
        markStateApplied(); // EARLY: release what was held, and hold nothing again

        if (tmState.settings.debugMode) {
            log('State synced:', {
                active: tmState.active,
                hasRules: tmState.hasRules,
                settings: tmState.settings
            });
        }
    }

    // One-shot handshake: the relay hands over this frame's nonce, we bind the
    // real listener to the nonced name, then stop listening on the fixed one so
    // a later page script cannot re-key the channel by dispatching its own
    // bootstrap event.
    function onBootstrap(event) {
        document.removeEventListener(BOOTSTRAP_EVENT, onBootstrap, true);
        const nonce = ownValue(eventDetail(event), 'nonce');
        if (typeof nonce !== 'string' || !nonce) return;

        // PER-1: tell the relay the nonce landed. When this script ran first,
        // the relay's own bootstrap is the handover, and this is how it knows
        // to stop answering "ready" — which a page script could otherwise
        // replay after load to have the nonce broadcast again.
        if (event.cancelable) event.preventDefault();

        SYNC_STATE_EVENT = '__splicetap_sync_state__:' + nonce;
        LOG_INTERCEPTION_EVENT = '__splicetap_log__:' + nonce;
        CAPTURE_EVENT = '__splicetap_capture__:' + nonce;
        PING_EVENT = '__splicetap_ping__:' + nonce;
        DEACTIVATE_EVENT = '__splicetap_deactivate__:' + nonce;
        QUERY_EVENT = '__splicetap_query__:' + nonce;
        ANSWER_EVENT = '__splicetap_answer__:' + nonce;
        ASK_EVENT = '__splicetap_ask__:' + nonce;
        REPLY_EVENT = '__splicetap_reply__:' + nonce;
        DO_EVENT = '__splicetap_do__:' + nonce;
        document.addEventListener(DO_EVENT, onCommand, true);
        document.addEventListener(REPLY_EVENT, onReply, true);
        document.addEventListener(SYNC_STATE_EVENT, onSyncState, true);
        document.addEventListener(ANSWER_EVENT, onAnswer, true);
        document.addEventListener(DEACTIVATE_EVENT, onDeactivate, true);
    }

    // PER-32: the relay's extension was reloaded, updated or removed. The
    // tab keeps this script, but no rule change or OFF switch can reach it
    // any more, so it stops intercepting and drops what it holds.
    function onDeactivate() {
        orphaned = true;
        tmState.active = false;
        tmState.hasRules = false;
        tmState.settings = {};
        tmState._anyRuleUsesHeaders = false;
        tmState._anyRuleUsesGraphQL = false;
        tmState._hasRedirectRules = false;
        tmState._hasRequestBodyRules = false;
        tmState._anyRuleUsesPayload = false;
        tmState._whole = false;
        tmState._observe = 0;
        if (REPLY_EVENT) document.removeEventListener(REPLY_EVENT, onReply, true);
        if (DO_EVENT) document.removeEventListener(DO_EVENT, onCommand, true);
        watchBeacons(false);
        // Nothing asked will be answered now: every held call goes on.
        const waiting = [];
        asks.forEach((done) => { waiting[waiting.length] = done; });
        asks.clear();
        for (let i = 0; i < waiting.length; i++) waiting[i](null);
        document.removeEventListener(SYNC_STATE_EVENT, onSyncState, true);
        if (ANSWER_EVENT) document.removeEventListener(ANSWER_EVENT, onAnswer, true);
        markStateApplied(); // EARLY: no state is coming; let held requests go
        log('Extension context gone; interception stopped for this page');
    }

    document.addEventListener(BOOTSTRAP_EVENT, onBootstrap, true);

    // Announce ourselves so the relay can hand the nonce over even if it ran
    // before this script did. Carries no payload — it is purely a "listener is
    // bound now" signal, so nothing is disclosed if the page observes it.
    document.dispatchEvent(new CustomEvent('__splicetap_ready__'));

    log(spliceTapGlobalsReady ? 'Interceptor injected and active' : 'Interceptor injected but INACTIVE (missing shared modules)');

})();
