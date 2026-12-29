/**
 * SpliceTap Content Script Relay
 *
 * This script runs in the isolated content script context.
 * The MAIN-world interceptor (content/injected.js) is now loaded declaratively
 * via a separate manifest content_scripts entry ("world": "MAIN"), so this
 * script no longer injects it via a <script> tag. It only relays state
 * between the background script and the page (MAIN world).
 *
 * Transport note (P-13 / S-4 / C-5 / Q-14): the ISOLATED and MAIN worlds
 * share the same `document`, so instead of `window.postMessage`/'message'
 * (which delivers, and forces a structured-clone of, EVERY postMessage the
 * page itself sends — ad frames, GTM, payment iframes, etc. — before we can
 * even check whether it's ours) we use namespaced CustomEvents dispatched on
 * `document`. The browser only invokes a listener for the exact event type
 * it's registered for, so page traffic on other event types (including the
 * generic 'message' event) never reaches us and is never cloned for us. This
 * also means a child iframe's `parent.postMessage(...)` can no longer forge
 * state into this frame's relay — CustomEvents dispatched on a document only
 * reach listeners on that same document, never a parent/sibling frame's.
 * A same-frame page script that knows the event names can still dispatch
 * them (an inherent limit of MAIN-world content scripts sharing the page's
 * realm), so payload shape validation below is kept as
 * defense in depth.
 */

(function() {
    'use strict';

    // SEC-2: the channel names are keyed by a per-frame random nonce so a page
    // script (or a third-party iframe) cannot listen in on the rule set or
    // forge state into the interceptor. See the long note in content/injected.js
    // for the threat model and its honest limits.
    //
    // The handover happens here, synchronously, at document_start — before any
    // page script has executed — so nothing on the page can be listening for
    // the bootstrap event yet, and the nonce is unguessable afterwards.
    const nonce = (() => {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    })();

    const SYNC_STATE_EVENT = '__splicetap_sync_state__:' + nonce;
    const LOG_INTERCEPTION_EVENT = '__splicetap_log__:' + nonce;
    const CAPTURE_EVENT = '__splicetap_capture__:' + nonce;
    const PING_EVENT = '__splicetap_ping__:' + nonce;             // PER-32
    const DEACTIVATE_EVENT = '__splicetap_deactivate__:' + nonce; // PER-32
    // SWS-1: the interceptor's per-request question and this relay's answer.
    const QUERY_EVENT = '__splicetap_query__:' + nonce;
    const ANSWER_EVENT = '__splicetap_answer__:' + nonce;

    // SWS-1: the rules stay here, in the isolated world. The interceptor is
    // sent a summary and asks, per request, which rule decides it; see
    // src/rule-oracle.js. The answer is computed for this frame's own host,
    // whatever host a query claims.
    const oracleApi = window.SpliceTapRuleOracle;
    const oracle = oracleApi && window.SpliceTapMatcher
        ? oracleApi.createRuleOracle(window.SpliceTapMatcher, {
            pageHost: oracleApi.frameHost(window),
            on: {
                used: (ruleId) => { tabEvent({ kind: 'used', ruleId }); flushLogQueue(); },
                counters: (ruleId, state) => tabEvent({ kind: 'counters', ruleId, key: state.key, state: state.state }, 'counters:' + ruleId),
                paused: (ruleId) => tabEvent({ kind: 'paused', ruleId }),
                coverage: (coverage) => tabEvent(Object.assign({ kind: 'coverage' }, coverage), 'coverage'),
                shaken: (entry) => tabEvent({ kind: 'shaken', n: entry.n, fault: entry.fault }),
                shakable: (count) => tabEvent({ kind: 'shakable', could: count.could, all: count.all }, 'shakable')
            }
        })
        : null;

    // Everything else a page's calls need of this side (relay-tools.js).
    const ASK_EVENT = '__splicetap_ask__:' + nonce;
    const REPLY_EVENT = '__splicetap_reply__:' + nonce;
    const DO_EVENT = '__splicetap_do__:' + nonce;
    const say = (type, detail) => document.dispatchEvent(new CustomEvent(type, { detail }));
    const toolsApi = window.SpliceTapRelayTools;
    const tools = toolsApi && window.SpliceTapMatcher ? toolsApi.createRelayTools({
        window, document, runtime: chrome.runtime, matcher: window.SpliceTapMatcher, watches: window.SpliceTapWatches,
        reply: (id, result) => say(REPLY_EVENT, { id, result }),
        command: (detail) => say(DO_EVENT, detail),
        changed: () => { if (appliedState) applyState(appliedState); },
        event: (event) => tabEvent(event),
        later: (fn, ms) => setTimeout(fn, ms),
        callKey: window.SpliceTapTabPlan && window.SpliceTapTabPlan.callKey,
        send: (message) => {
            if (checkOrphaned()) return Promise.reject(new Error('SpliceTap was updated or removed; reload the page'));
            return Promise.resolve(chrome.runtime.sendMessage(message));
        }
    }) : null;
    if (tools) document.addEventListener(ASK_EVENT, (event) => tools.onAsk(event && event.detail), true);

    // dispatchEvent is synchronous across worlds: the interceptor reads the
    // answer the moment its own dispatch of the query returns.
    document.addEventListener(QUERY_EVENT, (event) => {
        const query = event && event.detail;
        if (!oracle || !query || typeof query !== 'object' || typeof query.seq !== 'number') return;
        let result = null;
        try {
            result = oracle.answer(query);
        } catch (e) {
            result = null;
        }
        document.dispatchEvent(new CustomEvent(ANSWER_EVENT, { detail: { seq: query.seq, result } }));
    }, true);

    // Manifest injection order across worlds is not something to bet the
    // feature on, so the handshake works whichever script runs first:
    //   injected first -> it is listening, this dispatch lands.
    //   relay first    -> this dispatch is lost, but injected announces itself
    //                     on load and we re-send once.
    // Only the first handover is honoured on both sides, so a page script
    // cannot replay "ready" later to make us re-broadcast the nonce.
    let readyHandled = false;

    // Returns true when the interceptor took the nonce: it cancels the event.
    function dispatchBootstrap() {
        return !document.dispatchEvent(new CustomEvent('__splicetap_bootstrap__', {
            detail: { nonce },
            cancelable: true
        }));
    }

    function onInjectedReady() {
        // Answer exactly one "ready", then stop listening — otherwise a page
        // script could replay it after document_start to make us re-broadcast
        // the nonce at a moment when it *can* be listening.
        if (readyHandled) return;
        readyHandled = true;
        document.removeEventListener('__splicetap_ready__', onInjectedReady, true);
        dispatchBootstrap();
    }

    // PER-1: when the interceptor ran first, this dispatch IS the handover,
    // and its "ready" went out before anyone was listening. The ready listener
    // used to be armed regardless and stayed armed for the life of the page,
    // so the first page script to dispatch "ready" got the nonce re-broadcast
    // to its own bootstrap listener — and with it every rule. Arm it only
    // when the handover has not happened yet.
    if (dispatchBootstrap()) {
        readyHandled = true;
    } else {
        document.addEventListener('__splicetap_ready__', onInjectedReady, true);
    }

    // Feature 15: content/live-on.js, registered only for sites where Live
    // connections is on, runs in this same isolated world, before or after us.
    const startLive = () => say(DO_EVENT, { do: 'live' });
    if (window.__spliceTapLive === true) startLive();
    else window.__spliceTapStartLive = startLive;

    // State
    let stateRequestTimeout = null;
    let stateRequestAttempts = 0;
    const MAX_STATE_REQUEST_ATTEMPTS = 5;

    // PER-32: after the extension is reloaded, updated or removed, this script
    // keeps running in every open tab, cut off from it: chrome.runtime.id goes
    // away and every runtime call throws "Extension context invalidated". The
    // interceptor in the same frame kept serving its last rules — mocks the
    // popup no longer showed, which no OFF switch could reach any more.
    //
    // A runtime.connect() port reports this as a disconnect, but only while
    // the background holds an onConnect listener, and an MV3 worker drops its
    // ports every time it idles out; holding one would also keep the page out
    // of the back/forward cache. So the check runs where it matters: the
    // interceptor pings this relay synchronously before it applies a rule,
    // and every runtime call below is guarded by it.
    let orphaned = false;

    function runtimeAlive() {
        try {
            return !!(chrome.runtime && chrome.runtime.id);
        } catch (e) {
            return false;
        }
    }

    /** True (and the interceptor told to stand down) once the runtime is gone. */
    function checkOrphaned() {
        if (orphaned) return true;
        if (runtimeAlive()) return false;
        orphaned = true;
        if (stateRequestTimeout) {
            clearTimeout(stateRequestTimeout);
            stateRequestTimeout = null;
        }
        if (tools) tools.stop(); // held calls go on
        document.dispatchEvent(new CustomEvent(DEACTIVATE_EVENT));
        return true;
    }

    /**
     * Request initial state from background script
     */
    function requestInitialState() {
        // Clear any existing timeout
        if (stateRequestTimeout) {
            clearTimeout(stateRequestTimeout);
            stateRequestTimeout = null;
        }
        if (checkOrphaned()) return;

        try {
            // PER-34: the interceptor needs only enabled interceptor rules —
            // not disabled rules' mock bodies or the DNR-backed ones.
            chrome.runtime.sendMessage({ type: 'getRules', scope: 'interceptor' }, (response) => {
                if (chrome.runtime.lastError) {
                    console.error('Failed to get rules from background:', chrome.runtime.lastError);
                    scheduleRetry();
                    return;
                }

                if (response && response.success) {
                    stateRequestAttempts = 0;
                    forwardStateToInjected(response);
                } else {
                    console.warn('Invalid response from background script:', response);
                    scheduleRetry();
                }
            });
        } catch (error) {
            // Invalidated between the check and the call.
            if (!checkOrphaned()) scheduleRetry();
        }
    }

    /**
     * Schedule a retry of requestInitialState, capped at
     * MAX_STATE_REQUEST_ATTEMPTS (P-11c) so an unreachable background script
     * doesn't keep this content script (and the service worker it keeps
     * waking) retrying forever.
     */
    function scheduleRetry() {
        stateRequestAttempts++;
        if (stateRequestAttempts > MAX_STATE_REQUEST_ATTEMPTS) {
            console.error(
                `SpliceTap: failed to reach the background script after ${MAX_STATE_REQUEST_ATTEMPTS} attempts; ` +
                'giving up for this page load. Mocking stays inactive here unless a later syncState push arrives.'
            );
            // EARLY: the interceptor holds requests until a first state;
            // none is coming, so it gets an inactive one.
            if (!forwardedAny) releaseInterceptor();
            return;
        }
        stateRequestTimeout = setTimeout(requestInitialState, 2000);
    }

    /**
     * Forward state to injected script
     */
    // Highest state version applied in this frame. State reaches the relay on
    // two channels — the reply to its own getRules, and pushed syncState
    // messages — with no ordering between them, and the background used to
    // send delayed snapshots too. Anything older than what is already applied
    // is dropped, so a late, stale state can never overwrite a newer one.
    let appliedVersion = -1;

    function forwardStateToInjected(state) {
        // Validate state before forwarding
        if (!validateState(state)) {
            console.error('Invalid state received, not forwarding to injected script');
            return;
        }

        if (typeof state.version === 'number') {
            if (state.version < appliedVersion) return;
            appliedVersion = state.version;
        }

        // SWS-1: only interceptor rules (P-8) are kept, and only here; the
        // interceptor gets the summary.
        const isInterceptorRule = oracleApi ? oracleApi.isInterceptorRule : () => false;
        const rules = state.rules.filter((rule) => isInterceptorRule(rule) || (rule && rule.type === 'socket'));
        // RA-7: the background's ReDoS verdicts, so this frame's matcher does
        // not time every regex pattern again at its first request.
        const regexVerdicts = state.regexVerdicts && typeof state.regexVerdicts === 'object' ? state.regexVerdicts : null;
        const settings = state.settings || {};
        // The tab's own part: scenario switches, shaky network, recordings,
        // held calls (src/setup.js tabState).
        const tab = state.tab && typeof state.tab === 'object' ? state.tab : {};
        if (tools) tools.setTab(tab);
        keepMark(tab.never === true);
        applyState({ active: state.active, rules, tab, settings, version: state.version, regexVerdicts });
    }

    let workerTold = false;
    /** Hand a state on: the background's, with what this frame adds (a panel looking, held calls). */
    function applyState(state) {
        // Feature 8: calls of a site's own worker belong to no tab. Said once.
        if (!workerTold && state.tab && Object.keys(state.tab).length > 0 && window === window.top) {
            try {
                if (window.navigator.serviceWorker.controller) {
                    workerTold = true;
                    tabEvent({ kind: 'worker' });
                }
            } catch (e) { /* a page that may have none */ }
        }
        appliedState = state;
        if (oracle) oracle.setTab(tools ? Object.assign({}, state.tab, tools.local()) : state.tab, state.settings);
        const summary = oracle ? oracle.setRules(state.rules, state.regexVerdicts) : { hasRules: false };
        const detail = Object.assign({ active: state.active, settings: state.settings }, summary);
        forwardedAny = true;
        document.dispatchEvent(new CustomEvent(SYNC_STATE_EVENT, { detail }));
    }

    // Feature 35: the marks the page script reads before anything else (see
    // content/injected.js). "once" is for one load of this tab: gone as that
    // load ends. "never" stays with the site until it is taken off the list.
    const MARK = '__splicetap_off__';
    let bareLoad = false;
    let bareNext = false;
    let markedNever = false;
    try {
        bareLoad = window.sessionStorage.getItem(MARK) === 'once';
        markedNever = !bareLoad && window.localStorage.getItem(MARK) === 'never';
    } catch (e) { /* no storage in this page */ }
    // Feature 23: a window being checked is marked "wait". What the site has
    // stored is read before any script of the page has run.
    let checking = false;
    try { checking = window.sessionStorage.getItem(MARK) === 'wait'; } catch (e) { /* no storage */ }
    if (checking && tools) {
        const top = window === window.top;
        if (top) tools.checkEvent({ kind: 'start', hash: storedHash(), url: window.location.href, hidden: document.visibilityState === 'hidden' });
        window.addEventListener('load', () => tools.checkEvent({ kind: 'load' }));
        if (top) document.addEventListener('visibilitychange', () => tools.checkEvent({ kind: document.visibilityState }));
    }
    /** One number for all the site keeps in localStorage and sessionStorage, our mark aside. */
    function storedHash() {
        let hash = 0x811c9dc5;
        try {
            for (const area of [window.localStorage, window.sessionStorage]) {
                const keys = [];
                for (let i = 0; i < area.length; i++) if (area.key(i) !== MARK) keys.push(area.key(i));
                for (const key of keys.sort()) {
                    const text = `${key.length}:${key}=${area.getItem(key)};`;
                    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
                }
                hash = Math.imul(hash ^ 0xff, 0x01000193) >>> 0;
            }
        } catch (e) { return null; }
        return hash;
    }

    window.addEventListener('pagehide', () => {
        if (!bareLoad || bareNext) return;
        try { window.sessionStorage.removeItem(MARK); } catch (e) { /* as above */ }
    });

    function markTab(value) {
        try {
            if (value) window.sessionStorage.setItem(MARK, value);
            else window.sessionStorage.removeItem(MARK);
            bareNext = value === 'once';
            return true;
        } catch (e) {
            return false; // the rules are off by state instead
        }
    }

    let neverMark = null;
    function keepMark(never) {
        if (neverMark === never) return;
        const was = neverMark;
        neverMark = never;
        // Not in the way of the page's start.
        setTimeout(() => {
            try {
                const has = window.localStorage.getItem(MARK) === 'never';
                if (never && !has) window.localStorage.setItem(MARK, 'never');
                else if (!never && has) window.localStorage.removeItem(MARK);
            } catch (e) { /* as above */ }
            // Loaded without us because of a mark that no longer holds.
            if (!never && was === null && markedNever) tabEvent({ kind: 'reload' });
        }, never || was || markedNever ? 0 : 1000);
    }

    // EARLY: whether the interceptor has had any state from this relay.
    let forwardedAny = false;

    /**
     * EARLY: the interceptor holds a page's first requests (up to 300 ms
     * each) until it has a state. A frame that will never get one — this
     * relay does not run here, or the background cannot be reached — is
     * told so with an inactive state, and holds nothing.
     */
    function releaseInterceptor() {
        document.dispatchEvent(new CustomEvent(SYNC_STATE_EVENT, {
            detail: { active: false, hasRules: false, settings: {} }
        }));
    }

    // PER-20: the state this frame applied last, readable by the relay in an
    // about:blank or srcdoc frame this page creates. Such a frame's content
    // scripts run inside appendChild() (or window.open()), and a page that
    // uses the frame straight away — appendChild, then frame.contentWindow
    // .fetch() — would otherwise beat its getRules round trip. The value
    // lives on this extension's isolated-world view of `window`, which page
    // scripts and other extensions cannot see.
    let appliedState = null;
    try {
        Object.defineProperty(window, '__spliceTapAppliedState', {
            get: () => appliedState,
            configurable: false
        });
    } catch (e) {
        // A second relay in this frame: the first one's state is as good.
    }

    function inheritCreatorState() {
        let creator = null;
        try {
            creator = window.parent !== window ? window.parent : window.opener;
            const state = creator && creator.__spliceTapAppliedState;
            if (state) forwardStateToInjected(state);
        } catch (e) {
            // A cross-origin creator: nothing to inherit, getRules follows.
        }
    }

    /**
     * Validate state structure
     */
    function validateState(state) {
        if (!state || typeof state !== 'object') {
            return false;
        }

        // Required fields
        if (!Array.isArray(state.rules)) {
            console.warn('State missing rules array');
            return false;
        }

        if (typeof state.active !== 'boolean') {
            console.warn('State missing active flag');
            return false;
        }

        return true;
    }

    /**
     * Listen for state updates from background script
     */
    function setupMessageListener() {
        chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
            // Only claim messages this relay actually handles. Returning true
            // unconditionally would hold the response channel open for other
            // listeners' messages.
            if (request && request.type === 'howMany') { // feature 25
                if (tools) tabEvent({ kind: 'total', n: tools.count() }, 'total');
                flushLogQueue();
                sendResponse({ success: true });
                return false;
            }
            if (request && request.type === 'bareNext') { // feature 35
                sendResponse({ success: markTab('once') });
                return false;
            }
            if (request && request.type === 'markWait') { // feature 23
                sendResponse({ success: markTab(request.on ? 'wait' : null) });
                return false;
            }
            if (request && request.type === 'hideTag') {
                if (tools) tools.hideTag(request.on === true);
                sendResponse({ success: true });
                return false;
            }
            if (request && request.type === 'recordRest') { // feature 4
                if (!tools) return false;
                tools.recordRest().then(() => sendResponse({ success: true }));
                return true;
            }
            if (request && request.type === 'collect') { // feature 27
                if (!tools || window !== window.top) return false;
                sendResponse({ success: true, page: tools.collect() });
                return false;
            }
            if (!request || request.type !== 'syncState') {
                return false;
            }

            try {
                forwardStateToInjected(request);
                sendResponse({ success: true });
            } catch (error) {
                console.error('Error handling message:', error);
                sendResponse({ success: false, error: error.message });
            }
            return true;
        });
    }

    /**
     * Listen for interception-log CustomEvents from the MAIN-world injected
     * script and forward them to the background script (the 1.5 pipeline).
     */
    function setupPageMessageListener() {
        document.addEventListener(CAPTURE_EVENT, (event) => {
            const entry = event && event.detail;
            if (!entry || typeof entry !== 'object' || typeof entry.body !== 'string') return;
            if (checkOrphaned()) return;

            try {
                chrome.runtime.sendMessage({
                    type: 'logCapture',
                    entry
                }).catch(() => {
                    // Background may be asleep or the page closing — captures are
                    // a convenience, never worth surfacing an error for.
                });
            } catch (error) {
                checkOrphaned();
            }
        });

        document.addEventListener(LOG_INTERCEPTION_EVENT, (event) => {
            const entry = event && event.detail;
            if (!entry || typeof entry !== 'object') {
                console.warn('Invalid interception log entry received from injected script');
                return;
            }

            if (tools) tools.changedCall();
            queueLogEntry(entry);
        });
        if (tools && chrome.runtime.onConnect) chrome.runtime.onConnect.addListener(tools.onPort);
    }

    // PERF-4: this used to be one chrome.runtime.sendMessage per intercepted
    // request. On a page whose rules match a polling or streaming endpoint
    // that is a continuous stream of messages, and each one is a reason for
    // the service worker to stay awake — so a busy mocked page could keep it
    // resident indefinitely, which is exactly what MV3's ephemeral worker
    // model is trying to avoid.
    //
    // Entries are coalesced into one message per window instead. The log is a
    // diagnostic the user reads after the fact, so a sub-second delay costs
    // nothing; losing entries would matter, so the queue also flushes when it
    // fills and when the page goes away.
    const LOG_BATCH_WINDOW_MS = 250;
    const LOG_BATCH_MAX = 25;

    let logQueue = [];
    let logFlushTimer = null;

    // What this frame has to say about the tab: a rule used up, counters to
    // keep, coverage. `key`: only the latest of its kind is worth sending.
    let tabEvents = [];
    function tabEvent(event, key) {
        if (key) {
            const at = tabEvents.findIndex((e) => e.key === key);
            if (at !== -1) tabEvents.splice(at, 1);
        }
        tabEvents.push({ key, event });
        if (logFlushTimer === null) logFlushTimer = setTimeout(flushLogQueue, LOG_BATCH_WINDOW_MS);
    }
    function flushTabEvents() {
        if (tabEvents.length === 0) return;
        const events = tabEvents.map((e) => e.event);
        tabEvents = [];
        if (checkOrphaned()) return;
        try {
            chrome.runtime.sendMessage({ type: 'tabEvents', events }).catch(() => undefined);
        } catch (error) {
            checkOrphaned();
        }
    }

    function flushLogQueue() {
        if (logFlushTimer !== null) {
            clearTimeout(logFlushTimer);
            logFlushTimer = null;
        }
        flushTabEvents();
        if (logQueue.length === 0) return;

        const entries = logQueue;
        logQueue = [];

        // PER-32: this flush threw an uncaught "Extension context
        // invalidated" in every orphaned tab — a synchronous throw, which the
        // .catch() below never sees.
        if (checkOrphaned()) return;
        try {
            chrome.runtime.sendMessage({
                type: 'logInterceptionBatch',
                entries
            }).catch(error => {
                if (checkOrphaned()) return;
                console.error('Failed to send interception log entries to background:', error);
            });
        } catch (error) {
            checkOrphaned();
        }
    }

    function queueLogEntry(entry) {
        logQueue.push(entry);

        if (logQueue.length >= LOG_BATCH_MAX) {
            flushLogQueue();
            return;
        }
        if (logFlushTimer === null) {
            logFlushTimer = setTimeout(flushLogQueue, LOG_BATCH_WINDOW_MS);
        }
    }

    // A navigation or tab close would otherwise discard whatever is still
    // queued. 'pagehide' fires for both, including bfcache eviction, where
    // 'unload' is unreliable.
    window.addEventListener('pagehide', () => {
        if (tools) tools.recordRest();
        flushLogQueue();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushLogQueue();
    });

    /**
     * Check if we should inject on this page
     */
    function shouldInject() {
        const url = window.location.href;

        // Don't inject on chrome:// pages
        if (url.startsWith('chrome://') || url.startsWith('chrome-extension://')) {
            return false;
        }

        // PER-20: about:blank and about:srcdoc frames are the page's own
        // documents (the manifest's match_about_blank / match_origin_as_fallback
        // only reach them under an http(s) parent), and their requests go to
        // the page's backend like any other. Other about: pages are internal.
        if (url.startsWith('about:blank') || url.startsWith('about:srcdoc')) {
            return true;
        }

        // Don't inject on internal browser pages
        if (url.startsWith('about:') || url.startsWith('edge://')) {
            return false;
        }

        return true;
    }

    /**
     * Initialize content script
     */
    function initialize() {
        if (!shouldInject()) {
            releaseInterceptor(); // EARLY
            return;
        }

        // Setup listeners first
        setupMessageListener();
        setupPageMessageListener();
        document.addEventListener(PING_EVENT, checkOrphaned, true); // PER-32

        // PER-35: a prerendered page gets its state while still hidden, and the
        // background's syncState broadcasts reach a tab's active page only, so
        // a rule change made before activation never arrived: the page ran the
        // old rules once shown. A back/forward-cache restore resumes a page
        // frozen with whatever it had. Ask again in both cases; the version
        // check in forwardStateToInjected drops anything older.
        document.addEventListener('prerenderingchange', () => requestInitialState(), { once: true });
        window.addEventListener('pageshow', (event) => {
            if (event && event.persisted) requestInitialState();
        });

        // PER-20: a frame the page made itself starts from its creator's rules
        // synchronously; the background's answer below still follows. (A
        // data: frame has an opaque origin, so it cannot read its creator and
        // waits for that answer like any page.)
        const href = window.location.href;
        if (href.startsWith('about:') || href.startsWith('blob:')) inheritCreatorState();

        // The interceptor now loads declaratively (manifest MAIN-world content
        // script), so document_start is already the right timing to request
        // state — no need to wait for DOMContentLoaded.
        requestInitialState();
    }

    initialize();

    // Cleanup on page unload
    window.addEventListener('beforeunload', () => {
        if (stateRequestTimeout) {
            clearTimeout(stateRequestTimeout);
        }
    });

})();
