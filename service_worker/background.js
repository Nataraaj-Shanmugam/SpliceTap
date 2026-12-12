/**
 * SpliceTap Background Service Worker
 * Manages extension state, rules storage, and communication with content scripts.
 * 
 * NOTE: Interception logic has moved to content/content.js (Monkey Patching) 
 * to support dynamic responses and chaos mode in Manifest V3 without blocking permissions.
 */

import { SpliceTapStorage, SCHEMA_VERSION } from '../src/storage.js';
// UMD shared modules: side-effect import, then read the API off globalThis —
// the same pattern injected.js uses via `window.SpliceTapMatcher`. Order
// matters: ES modules evaluate in import order, and rule-schema reads common
// (LIMITS) and matcher (the ReDoS probe) at load, while dnr reads rule-schema.
import '../src/common.js';
import '../src/templates.js'; // status reason phrases, read by storage.normalizeRule
import '../src/matcher.js';
import '../src/rule-schema.js';
import '../src/redact.js';
import '../src/scenarios.js'; // P6-9
import './dnr.js';
import { syncCodeResponses } from './code-responses.js'; // SWS-4

const { syncDnrRules, deepEqual, isDnrRule, isNetworkRule, ruleToDnr, isRuleEffective, groupStates } = globalThis.SpliceTapDnr;
const { generateId } = globalThis.SpliceTapCommon;
const RuleSchema = globalThis.SpliceTapRuleSchema;
const { matchUrlCondition, applyReplace } = globalThis.SpliceTapMatcher;
const { redactUrl } = globalThis.SpliceTapRedact;
const Scenarios = globalThis.SpliceTapScenarios; // P6-9

// F2: the network observer (optional webRequest permission). Each listener
// has its own precomputed candidate list; see _refreshNetworkObserver.
const OBSERVED_NOTE = 'Seen on the network — Chrome applied this rule; SpliceTap matched it independently';
const OBSERVER_PHASES = ['beforeRequest', 'sendHeaders', 'headersReceived'];
const OBSERVER_EVENTS = { beforeRequest: 'onBeforeRequest', sendHeaders: 'onSendHeaders', headersReceived: 'onHeadersReceived' };
// Events that woke the worker before its rules loaded, replayed once they have.
const OBSERVER_PENDING_MAX = 50;
// SWS-7: the observer matches URLs the page chose; a regex pattern is not run on
// one longer than this (the matcher has its own, larger, cap).
const OBSERVER_REGEX_URL_MAX = 2048;
// Request ids already logged per rule: a redirect re-runs the listeners
// under the same id, and the rule must not count twice.
const OBSERVER_SEEN_MAX = 500;
const SETTINGS_BOOLEANS = ['observeNetworkRules', 'allowCodeResponses']; // F2, F4

// B3-GROUPS: a group's shape, as RuleSchema.validateGroup checks it (the
// local check is used only when the schema in a build has no validateGroup).
const COMMON_LIMITS = (globalThis.SpliceTapCommon && globalThis.SpliceTapCommon.LIMITS) || {};
const GROUP_ID_MAX = COMMON_LIMITS.GROUP_ID_MAX || 64;
const GROUP_NAME_MAX = COMMON_LIMITS.GROUP_NAME_MAX || 60;

// PER-34: the rule types the page-side interceptor runs (src/matcher.js
// INTERCEPTOR_TYPES). headers/queryparams rules are applied by Chrome (DNR).
// F3: plus requestBody, which the interceptor runs in its own pass before
// the main first-match (so it is not in the matcher's INTERCEPTOR_TYPES).
const INTERCEPTOR_TYPES = new Set(['mock', 'block', 'delay', 'redirect', 'requestBody']);

// PER-6 / SWS-5: the only messages content scripts send — the relay
// (content.js: getRules, always answered with the interceptor's scope;
// logInterceptionBatch, logCapture; logInterception is its older single-entry
// form). The in-page editor no longer runs as a content script (SWS-2): it is
// an extension page framed over the tab (options/embed.html), so saving a
// rule, drafts, Try a URL, history and groups are for extension pages only.
// A compromised renderer can no longer read disabled rules, overwrite a rule
// or plant a redirect (tests/sws-editor-session.test.js).
const CONTENT_SCRIPT_MESSAGES = new Set([
    'getRules', 'logInterception', 'logInterceptionBatch', 'logCapture'
]);

// SWS-2: an editor session hands what the popup, the context menu or the
// shortcut asked to open to the editor frame in that tab. One-shot, bound to
// the tab, short-lived; kept in session storage so a worker restart between
// asking and claiming loses nothing.
const EDITOR_SESSIONS_KEY = 'spliceTapEditorSessions';
const EDITOR_SESSION_TTL_MS = 2 * 60 * 1000;
const EDITOR_EMBED_PATH = '/options/embed.html';

// PER-63: unsaved editor drafts, in session storage, one per tab (or the
// options page). Each is capped and expires; the oldest go past the count.
const DRAFTS_KEY = 'spliceTapDrafts';
const DRAFT_MAX_BYTES = 200 * 1024;
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const DRAFTS_MAX = 20;

// B2-F10: explainMatch's bounds on what a caller can hand it.
const EXPLAIN_URL_MAX = 4096;
const EXPLAIN_BODY_MAX = 1024 * 1024;
const EXPLAIN_HOST = 'https://example.test';
// P6-3: explainRequest takes those, plus bounds on the request's headers and
// on how many rules it answers with.
const EXPLAIN_HEADERS_MAX = 100;
const EXPLAIN_HEADER_NAME_MAX = 256;
const EXPLAIN_HEADER_VALUE_MAX = 8192;
const EXPLAIN_METHOD_MAX = 16;
const NEAR_MISS_DEFAULT = 3;
const NEAR_MISS_MAX = 10;

// P6-2: addRules appends at most this many new rules per call (the DevTools
// panel's All requests list holds 500, so one bulk mock always fits).
const ADD_RULES_MAX = 500;

// SEC2-7: size caps for what a page-side relay can make the background keep.
// CAPTURE_MAX_BODY matches the interceptor's own limit (injected.js).
const LOG_TEXT_MAX = 256;
// PER-54: a redirect destination is a URL, so it gets the URL cap; the note is a sentence.
const LOG_REDIRECT_MAX = 2048;
const LOG_NOTE_MAX = 200;
const CAPTURE_MAX_BODY = 100 * 1024;
const CAPTURE_MAX_HEADERS = 100;
const CAPTURE_HEADER_VALUE_MAX = 8192;

// P6-4: which rules fired on each tab since its last top-level navigation, in
// session storage (so a worker restart keeps them; the browser closing clears
// them). Per tab, at most TAB_HITS_RULES_MAX rules are kept, the least
// recently fired going first.
const TAB_HITS_KEY = 'spliceTapTabHits';
const TAB_HITS_RULES_MAX = 200;
// Tabs' badges are redrawn this long after their counts change, so a burst of
// requests costs one redraw per tab instead of one per request.
const TAB_BADGE_DEBOUNCE_MS = 150;
// Badge colours. A tab's "rules fired" count is teal, so it is not read as
// the blue "rules on" count every other tab shows.
const BADGE_COLORS = { rulesOn: '#1e63f5', fired: '#0e7490', chaos: '#b91c1c', rec: '#b45309', off: '#6b7280' };

class SpliceTapBackground {
    constructor() {
        this.storage = new SpliceTapStorage();
        this.isActive = true;
        this.rules = [];
        this.groups = []; // B3-GROUPS
        // P6-9: [{ id, name, ruleStates, groupStates, created }] and the id of
        // the one last applied (null: "Custom", the switches as the user set them).
        this.scenarios = [];
        this.activeScenario = null;
        this.stats = {
            intercepted: 0,
            lastReset: new Date().toISOString()
        };
        this.settings = {};
        this.stateVersion = Date.now(); // see _bumpStateVersion
        this.broadcastRetryCount = new Map(); // Track retry attempts per tab
        this.MAX_BROADCAST_RETRIES = 3;

        // Ring buffer of applied-rule log entries.
        // Backed by chrome.storage.session so it survives service-worker
        // suspensions within a browser session (the SW is ephemeral in MV3).
        this.interceptionLog = [];
        this.MAX_INTERCEPTION_LOG = 200;

        // Captured real responses, used to build a rule from an actual payload
        // instead of hand-writing one. Session-backed and capped: these hold
        // response BODIES, the one thing the extension otherwise never keeps,
        // so they are short-lived by construction and cleared when the browser
        // closes. Capture is off unless the user explicitly arms it.
        this.captures = [];
        this.MAX_CAPTURES = 25;

        // P6-4: { [tabId]: { url, since, requests, rules: { [ruleId]: { name,
        // type, hits, lastUrl, lastTs } } } } — the rules that fired on each
        // tab since its last top-level navigation. A tab listed here has its
        // own badge and tooltip; every other tab shows the global ones.
        this.tabHits = {};
        this._tabBadgeDirty = new Set();
        this._tabBadgeTimer = null;
        this._tabBadgeChain = Promise.resolve();

        // Throttle for persisting stats + the interception log, to avoid a
        // storage write on every single intercepted request.
        this._lastPersist = 0;
        this.PERSIST_THROTTLE_MS = 1500;
        this._trailingFlushTimer = null; // Q-16
        this._rulesDirty = false; // Q-26/G-6: hitCount changed in-memory, not yet flushed

        // Q-15: serializes chrome.storage.local read-modify-write DNR-id
        // allocations through a single promise chain. allocateDnrId() itself
        // is a get-then-set with no atomicity; without this, two rules saved
        // in quick succession (e.g. a bulk import) can read the same counter
        // value and be handed the same dnrRuleId, which corrupts the whole
        // DNR ruleset since two rules would collide on one id. Every call is
        // funneled through this single instance, and JS is single-threaded,
        // so chaining through one promise variable serializes the critical
        // section completely.
        this._dnrIdChain = Promise.resolve();

        // PERF-5: id -> rule index, rebuilt when this.rules is replaced.
        this._ruleIndex = new Map();
        this._ruleIndexSource = null;

        // F2: the network observer's state. Candidates are rebuilt whenever
        // rules, settings, the master switch or the permission change.
        this._observerCandidates = { beforeRequest: [], sendHeaders: [], headersReceived: [] };
        this._observerPending = []; // null once the stored state has loaded
        this._observerSeen = new Map(); // requestId -> Set of ruleIds logged
        this._observerHandlers = {};

        // SWS-4: code responses are a user script (service_worker/code-responses.js).
        // Syncs are chained so two state changes never register concurrently.
        this._codeChain = Promise.resolve();
        this._codeSignature = null; // what is registered, as last synced
        this.codeResponses = { available: false, registered: 0 };
        for (const phase of OBSERVER_PHASES) {
            this._observerHandlers[phase] = (details) => this._observeRequest(phase, details);
        }

        // Register event listeners synchronously, in the first turn of the
        // service-worker script. MV3 workers are ephemeral; a listener added
        // only after an `await` can miss the very event that woke the worker.
        // Handlers await `this.ready` before reading state.
        this.setupMessageHandlers();
        this.setupContextMenus();
        this.setupExtensionLifecycle();
        this.setupCommands();
        this.setupSuspendFlush();
        this.setupNetworkObserver();

        this.ready = this.loadStoredData()
            .catch((error) => console.error('Failed to initialize background service worker:', error))
            .then(() => this._drainObserverPending())
            .then(() => this._syncCodeResponses(true));
    }

    /**
     * SWS-4: bring the user-script registration in line with the rules, the
     * settings and the master switch. `force`: register again even if
     * nothing changed (the user may have just allowed user scripts).
     */
    _syncCodeResponses(force) {
        if (this._loadError) return Promise.resolve(this.codeResponses); // REL-6: leave what is registered
        const run = async () => {
            try {
                const outcome = await syncCodeResponses({
                    rules: this.rules,
                    active: this.isActive,
                    settings: this.settings,
                    isEffective: (rule) => this._isEffective(rule),
                    lastSignature: force ? undefined : this._codeSignature
                });
                this._codeSignature = outcome.signature;
                this.codeResponses = { available: outcome.available, registered: outcome.registered };
                if (outcome.error) this.codeResponses.error = outcome.error;
            } catch (error) {
                this._codeSignature = null;
                this.codeResponses = { available: false, registered: 0, error: String(error && error.message || error) };
            }
            return this.codeResponses;
        };
        this._codeChain = this._codeChain.then(run, run);
        return this._codeChain;
    }

    /**
     * PERF-5: O(1) rule lookup by id, for the per-request paths.
     *
     * The index is rebuilt lazily whenever this.rules is replaced — checked by
     * identity, so a reassignment invalidates it without every mutation site
     * having to remember to clear it.
     */
    _ruleById(id) {
        if (this._ruleIndexSource !== this.rules) {
            this._ruleIndex = new Map();
            for (const r of this.rules || []) {
                if (r && r.id) this._ruleIndex.set(r.id, r);
            }
            this._ruleIndexSource = this.rules;
        }
        return this._ruleIndex.get(id) || null;
    }

    /**
     * B3-GROUPS: is this rule in force — enabled, and ungrouped or in a group
     * that is on? Everything that acts on a rule asks this, never `enabled`
     * alone. The group-state map is rebuilt when this.groups is replaced.
     */
    _isEffective(rule) {
        if (this._groupStatesSource !== this.groups) {
            this._groupStates = groupStates(this.groups);
            this._groupStatesSource = this.groups;
        }
        return isRuleEffective(rule, this._groupStates);
    }

    /**
     * SEC-3: is this interception-log entry plausibly one of ours?
     *
     * The entry arrives via a content-script relay living in the page's own
     * document, so it is attacker-influenced input. Every genuine entry is
     * emitted by the interceptor immediately after applying a rule, so it must
     * name a rule that currently exists — a constraint a forging page cannot
     * satisfy without already knowing a real rule id, which SEC-2's nonce now
     * prevents it from learning.
     */
    /**
     * Validate one interception-log entry and fold it into the in-memory log,
     * stats and the rule's hit count. Returns whether it was accepted.
     *
     * SEC-3: the relay runs in a page context, so an entry is untrusted input.
     * It used to be accepted on a bare truthiness check, letting a page fill
     * the DevTools panel with fabricated rows a developer would read as fact,
     * and inflate any rule's persisted hitCount by replaying a known ruleId.
     * The shape is validated, and only an entry whose ruleId names a rule that
     * actually exists is kept.
     *
     * Persistence is deliberately NOT done here — the caller decides, so a
     * batch pays for one write instead of one per entry (PERF-4).
     */
    _recordLogEntry(entry, sender) {
        if (!entry || !this._isPlausibleLogEntry(entry)) return false;

        // An entry for a request made before the log was last cleared, that
        // was still in a tab's batch queue at the time. Dropped, not shown:
        // the user asked for those to be gone. (ts is page-supplied, so a page
        // could only use this to hide its own entries, which it can already do
        // by not sending them.)
        if (this._logClearedAt && typeof entry.ts === 'number' && entry.ts < this._logClearedAt) {
            return false;
        }

        // QA-3: entries carried no tab identity, so the DevTools panel showed
        // every tab's intercepted traffic at once — breaking its premise as a
        // per-tab inspector and leaking one site's request URLs into a window
        // inspecting another. The sender's tab id is taken here rather than
        // trusted from the message body, since the page-side relay could
        // otherwise claim any tab.
        // SEC2-7: copied field by field. Spreading the entry kept any extra
        // field a page put on it, uncapped, in the log and in session storage.
        // PER-54: a chaos-mode failure belongs to no rule, so it is kept with
        // a null ruleId whatever the page put there.
        const isChaos = entry.kind === 'chaos';
        this.interceptionLog.push({
            ts: entry.ts,
            url: entry.url,
            method: entry.method,
            ruleId: isChaos ? null : entry.ruleId,
            // Display only; a rule stored by an older build may have a long name.
            ruleName: entry.ruleName === undefined ? undefined : entry.ruleName.slice(0, LOG_TEXT_MAX),
            ruleType: entry.ruleType,
            status: entry.status,
            // PER-54 / PER-56: each of these is dropped, not the entry, when
            // its value is malformed (see _logOutcomeFields).
            ...this._logOutcomeFields(entry),
            tabId: (sender && sender.tab && typeof sender.tab.id === 'number')
                ? sender.tab.id
                : null
        });
        if (this.interceptionLog.length > this.MAX_INTERCEPTION_LOG) {
            this.interceptionLog.splice(0, this.interceptionLog.length - this.MAX_INTERCEPTION_LOG);
        }
        this._applyStatsIncrement(1);

        // P6-4: the tab's own count, for its badge and the popup's list. A
        // chaos failure is no rule's, so it is not counted.
        if (!isChaos && sender && sender.tab && Number.isInteger(sender.tab.id) && sender.tab.id >= 0) {
            this._countTabHit(sender.tab.id, entry, sender.tab.url);
        }

        // Q-26/G-6: hitCount was defined in the schema and rendered in the UI
        // but nothing ever incremented it. Bumped in-memory immediately (so a
        // getRules() call right after reflects it); the write to storage rides
        // the same throttle as stats/log persistence rather than a save per
        // intercepted request.
        if (!isChaos && entry.ruleId) {
            // PERF-5: this was an Array.find per intercepted request —
            // O(rules × requests) on a busy page.
            const rule = this._ruleById(entry.ruleId);
            // B3-GROUPS: only a rule in force counts a hit — an entry from a
            // tab still running the state before its group was switched off
            // is logged, but does not count against the rule.
            if (rule && this._isEffective(rule)) {
                rule.hitCount = (rule.hitCount || 0) + 1;
                this._rulesDirty = true;
            }
        }

        return true;
    }

    _isPlausibleLogEntry(entry) {
        if (!entry || typeof entry !== 'object') return false;
        if (typeof entry.url !== 'string' || entry.url.length > 2048) return false;
        if (typeof entry.method !== 'string' || entry.method.length > 16) return false;
        // PER-54: a chaos entry names no rule; its ruleId, if any, is ignored.
        const isChaos = entry.kind === 'chaos';
        if (!isChaos && (typeof entry.ruleId !== 'string' || entry.ruleId.length > LOG_TEXT_MAX)) return false;
        if (entry.ruleName !== undefined && typeof entry.ruleName !== 'string') return false;
        if (entry.ruleType !== undefined && (typeof entry.ruleType !== 'string' || entry.ruleType.length > 32)) return false;
        // 'failed': the request errored before any status existed (chaos mode,
        // or a real request that threw).
        if (entry.status !== undefined && entry.status !== null && entry.status !== 'failed' && typeof entry.status !== 'number') return false;
        if (entry.ts !== undefined && typeof entry.ts !== 'number') return false;

        return isChaos || !!this._ruleById(entry.ruleId);
    }

    /**
     * PER-54 / PER-56 (Contract A): the optional outcome fields of a log
     * entry, each copied only if it has the stated type and size, so a
     * malformed value costs the field and never the entry.
     *   kind         'rule' | 'chaos'
     *   elapsedMs    integer >= 0
     *   finalStatus  integer | 'failed'
     *   redirectedTo string <= 2048
     *   note         string <= 200
     */
    _logOutcomeFields(entry) {
        const fields = {};
        if (entry.kind === 'rule' || entry.kind === 'chaos') fields.kind = entry.kind;
        if (Number.isInteger(entry.elapsedMs) && entry.elapsedMs >= 0) fields.elapsedMs = entry.elapsedMs;
        if (Number.isInteger(entry.finalStatus) || entry.finalStatus === 'failed') fields.finalStatus = entry.finalStatus;
        if (typeof entry.redirectedTo === 'string' && entry.redirectedTo.length <= LOG_REDIRECT_MAX) fields.redirectedTo = entry.redirectedTo;
        if (typeof entry.note === 'string' && entry.note.length <= LOG_NOTE_MAX) fields.note = entry.note;
        return fields;
    }

    /**
     * QA-5: reload rules from storage without discarding hitCount increments
     * still waiting on the throttled flush.
     *
     * logInterception bumps hitCount in memory and defers the write by up to
     * PERSIST_THROTTLE_MS. Any rule mutation in that window used to do a plain
     * `this.rules = await getRules()`, replacing the array with the disk copy —
     * which does not have the bump yet — so the increment was lost permanently
     * once the trailing flush wrote the replaced array back.
     */
    /**
     * Re-read the rules and groups after a write. P6-9: when a rule or group
     * that was there before has switched on or off, and the write was not a
     * scenario being applied (`scenarioApplied`), it was switched by hand —
     * a toggle, toggle-all, an editor save, an import over it — so no
     * scenario is active any more. Rules added or deleted are not a switch.
     */
    async reloadRulesPreservingHits({ scenarioApplied = false } = {}) {
        const pending = new Map();
        if (this._rulesDirty) {
            for (const r of this.rules || []) {
                if (r && r.id && r.hitCount) pending.set(r.id, r.hitCount);
            }
        }

        // REL-6: a failed read throws here, to the handler, rather than
        // replacing the rules in memory (and then everywhere) with [].
        const fresh = await this.storage.readRules();
        // B3-GROUPS: groups change alongside rules (deleteGroup, setRules).
        const freshGroups = await this.storage.readGroups();
        const switchedByHand = !scenarioApplied && this.activeScenario !== null
            && Scenarios.statesChanged(this.rules, fresh, this.groups, freshGroups);
        this.groups = freshGroups;

        if (pending.size) {
            for (const rule of fresh) {
                const held = pending.get(rule.id);
                // Keep whichever is higher — a concurrent write may already
                // have persisted a later count than this worker held.
                if (held && (!rule.hitCount || held > rule.hitCount)) {
                    rule.hitCount = held;
                }
            }
        }

        this.rules = fresh;
        if (switchedByHand) await this._clearActiveScenario();
    }

    /**
     * Captures live in session storage only — they contain response bodies, so
     * they must not survive the browser session or reach chrome.storage.local.
     */
    async _persistCaptures() {
        try {
            await chrome.storage.session.set({ spliceTapCaptures: this.captures });
        } catch (error) {
            // Session storage unavailable — captures stay in memory for this
            // service-worker lifetime, which is still useful.
        }
    }

    /**
     * Reflect current state on the toolbar icon.
     *
     * PROD-6: for a tool that silently rewrites network traffic there was no
     * passive signal that it was doing anything — the only way to know was to
     * open the popup.
     *
     * PROD-5: chaos mode matters most here. It fails a percentage of requests
     * on EVERY site with no per-origin scope, so the dangerous case is leaving
     * it on and later debugging something unrelated while requests randomly
     * fail. It therefore outranks the other states and is shown in red.
     */
    async updateBadge() {
        // P6-4: a tab with its own badge holds explicit values, which Chrome
        // shows over the global ones, so every such tab is redrawn too: a
        // CHAOS, REC or OFF that just started must show there as well. Queued
        // before the global calls, from the state as it is now.
        for (const [key, tab] of Object.entries(this.tabHits || {})) {
            if (tab && tab.drawn) this._markTabBadge(Number(key));
        }
        const tabs = this._flushTabBadges();
        try {
            const { text, color, title } = this._badgeFor(null);
            await chrome.action.setBadgeText({ text });
            if (text) await chrome.action.setBadgeBackgroundColor({ color });
            if (typeof chrome.action.setTitle === 'function') await chrome.action.setTitle({ title });
        } catch (error) {
            // Badge is a hint, never a feature — never let it break a state change.
        }
        await tabs;
    }

    /**
     * PROD-5 / PROD-6 / P6-4: the badge text, colour and tooltip, globally
     * (`tabId` null) or for one tab.
     *
     * CHAOS, REC and OFF outrank everything, on every tab: they are the
     * states that must never be left on unnoticed, so a tab's own count can
     * never hide them. Otherwise a tab where rules fired since its last
     * navigation shows how many distinct rules fired there (teal), and every
     * other tab shows how many rules are in force (blue). The tooltip carries
     * both numbers.
     */
    _badgeFor(tabId) {
        const chaosOn = !!(this.settings && this.settings.chaosMode && this.settings.chaosMode.enabled);
        const capturing = !!(this.settings && this.settings.captureArmed);
        // B3-GROUPS: rules in force, not merely switched on.
        const enabledCount = (this.rules || []).filter((r) => this._isEffective(r)).length;
        const tab = tabId === null || tabId === undefined ? null : (this.tabHits || {})[tabId];
        const fired = tab ? Object.keys(tab.rules || {}).length : 0;
        const requests = tab ? tab.requests || 0 : 0;
        const count = (n) => String(n > 99 ? '99+' : n);
        const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

        const rulesOn = `${plural(enabledCount, 'rule')} on`;
        // P6-9: which scenario is applied (the next-scenario command shows it here).
        const scenario = this._activeScenarioInfo();
        const scenarioPart = scenario ? `scenario "${scenario.name}"` : '';
        const firedPart = fired > 0 ? `${plural(fired, 'rule')} fired on this tab (${plural(requests, 'request')})` : '';
        let text = '';
        let color = BADGE_COLORS.rulesOn;
        let state = '';
        if (chaosOn && this.isActive) {
            text = 'CHAOS';
            color = BADGE_COLORS.chaos;
            const rate = Number(this.settings.chaosMode.failureRate);
            state = `chaos mode is on${rate > 0 && rate <= 1 ? ` (${Math.round(rate * 100)}% of requests fail)` : ''}`;
        } else if (capturing && this.isActive) {
            // Capture records real response bodies, so it gets the same
            // treatment as chaos mode: impossible to leave running unnoticed.
            text = 'REC';
            color = BADGE_COLORS.rec;
            state = 'recording responses (Capture is on)';
        } else if (!this.isActive) {
            text = 'OFF';
            color = BADGE_COLORS.off;
            state = 'off';
        } else if (fired > 0) {
            text = count(fired);
            color = BADGE_COLORS.fired;
        } else if (enabledCount > 0) {
            text = count(enabledCount);
        }
        const parts = [state, scenarioPart, firedPart, rulesOn].filter(Boolean);
        return { text, color, title: `SpliceTap: ${parts.join('; ')}` };
    }

    /**
     * P6-4: count one interception-log entry against the tab it came from.
     * An entry stamped before the tab's last navigation (a batch the previous
     * page sent as it unloaded) belongs to that page, and is not counted.
     */
    _countTabHit(tabId, entry, tabUrl) {
        let tab = this.tabHits[tabId];
        if (tab && typeof entry.ts === 'number' && typeof tab.since === 'number' && entry.ts < tab.since) return;
        if (!tab) {
            tab = { url: null, since: null, requests: 0, rules: {} };
            this.tabHits[tabId] = tab;
        }
        // The page's URL, when the tab was not seen loading (it loaded before
        // this worker started): what tells a later #hash change from a new page.
        if (!tab.url && typeof tabUrl === 'string') tab.url = tabUrl;
        const ruleId = entry.ruleId;
        const ts = typeof entry.ts === 'number' ? entry.ts : Date.now();
        const rule = this._ruleById(ruleId);
        const hit = tab.rules[ruleId] || { name: '', type: '', hits: 0, lastUrl: '', lastTs: 0 };
        hit.hits += 1;
        // Already redacted, as the log is: the interceptor redacts what it
        // logs, and the network observer redacts the URL Chrome reports.
        hit.lastUrl = entry.url;
        hit.lastTs = ts;
        hit.name = String((rule && rule.name) || entry.ruleName || '').slice(0, LOG_TEXT_MAX);
        hit.type = String((rule && rule.type) || entry.ruleType || 'mock').slice(0, 32);
        // Re-inserted, so key order is least recently fired first.
        delete tab.rules[ruleId];
        tab.rules[ruleId] = hit;
        const ids = Object.keys(tab.rules);
        for (const old of ids.slice(0, Math.max(0, ids.length - TAB_HITS_RULES_MAX))) delete tab.rules[old];
        tab.requests += 1;
        this._markTabBadge(tabId);
        this._scheduleTabBadges();
    }

    /**
     * P6-4: the tab navigated (a new document, or a new URL other than a
     * fragment change), so its count starts again. Anything stamped before
     * now belongs to the page it left. The tab keeps an entry, so its badge
     * is still redrawn — now with the global count — on the next change.
     */
    _resetTabHits(tabId, url) {
        if (!Number.isInteger(tabId) || tabId < 0) return;
        const before = this.tabHits[tabId];
        const drawn = !!(before && before.drawn);
        this.tabHits[tabId] = {
            url: typeof url === 'string' ? url : (before && before.url) || null,
            since: Date.now(),
            requests: 0,
            rules: {},
            ...(drawn ? { drawn } : {})
        };
        if (drawn) {
            this._markTabBadge(tabId);
            this._flushTabBadges();
        }
        if (before && (before.requests > 0 || drawn)) this._persistTabHits();
    }

    _markTabBadge(tabId) {
        if (Number.isInteger(tabId) && tabId >= 0) this._tabBadgeDirty.add(tabId);
    }

    _scheduleTabBadges() {
        if (this._tabBadgeTimer) return;
        this._tabBadgeTimer = setTimeout(() => {
            this._tabBadgeTimer = null;
            this._flushTabBadges();
        }, TAB_BADGE_DEBOUNCE_MS);
    }

    /**
     * P6-4: draw the badge and tooltip of every tab whose numbers changed.
     *
     * Flushes run one after another: two overlapping ones could otherwise
     * interleave their three calls for the same tab and leave, say, an older
     * tooltip under a newer count. Each computes its values when it runs, so
     * the last one always draws the current state. The returned promise
     * settles once this flush (and every earlier one) has drawn.
     */
    _flushTabBadges() {
        if (this._tabBadgeTimer) {
            clearTimeout(this._tabBadgeTimer);
            this._tabBadgeTimer = null;
        }
        const dirty = Array.from(this._tabBadgeDirty);
        this._tabBadgeDirty.clear();
        const draw = async () => {
            const action = chrome.action;
            if (!action) return;
            for (const tabId of dirty) {
                const tab = this.tabHits[tabId];
                if (!tab) continue;
                const { text, color, title } = this._badgeFor(tabId);
                // From now on this tab holds its own values, so it is redrawn
                // on every global change (updateBadge) until it closes.
                tab.drawn = true;
                try {
                    await action.setBadgeText({ tabId, text });
                    if (text) await action.setBadgeBackgroundColor({ tabId, color });
                    if (typeof action.setTitle === 'function') await action.setTitle({ tabId, title });
                } catch (error) {
                    // The tab has closed, or never could show one: nothing to draw.
                }
            }
        };
        this._tabBadgeChain = this._tabBadgeChain.then(draw, draw);
        return this._tabBadgeChain;
    }

    /** P6-4: the tab counts, in session storage (see _persistVolatile). */
    async _persistTabHits() {
        try {
            await chrome.storage.session.set({ [TAB_HITS_KEY]: this.tabHits });
        } catch (error) {
            // session storage unavailable — the counts stay in memory
        }
    }

    /**
     * P6-4: getTabHits {tabId} -> { success, tabId, since, requests, rules }.
     * rules: [{ ruleId, name, type, hits, lastUrl, lastTs }], most hits
     * first, then most recent. The name is the rule's current one when it
     * still exists.
     */
    _getTabHits(request) {
        const tabId = request.tabId;
        if (!Number.isInteger(tabId) || tabId < 0) return { success: false, error: 'tabId must be a tab id' };
        const tab = this.tabHits[tabId];
        const rules = tab ? Object.entries(tab.rules || {}).map(([ruleId, hit]) => {
            const current = this._ruleById(ruleId);
            return {
                ruleId,
                name: (current && current.name) || hit.name || '',
                type: (current && current.type) || hit.type || 'mock',
                hits: hit.hits,
                lastUrl: hit.lastUrl,
                lastTs: hit.lastTs,
                exists: !!current
            };
        }) : [];
        rules.sort((a, b) => (b.hits - a.hits) || (b.lastTs - a.lastTs));
        return {
            success: true,
            tabId,
            since: tab ? tab.since : null,
            requests: tab ? tab.requests || 0 : 0,
            rules
        };
    }

    /**
     * Serialized wrapper around storage.allocateDnrId() (Q-15).
     */
    allocateDnrIdSerialized() {
        // .catch(() => {}) so a prior failed allocation doesn't permanently
        // wedge the chain into a rejected state for every call after it.
        this._dnrIdChain = this._dnrIdChain
            .catch(() => {})
            .then(() => this.storage.allocateDnrId());
        return this._dnrIdChain;
    }

    async loadStoredData() {
        try {
            const data = await this.storage.loadAll();
            // REL-9: data a later SpliceTap wrote is not applied or changed
            // by this one; older data is brought forward and stamped.
            const schema = await this.storage.migrate(data.schemaVersion);
            if (schema.newer) {
                const error = new Error(`Your rules were saved by a newer version of SpliceTap (data version ${schema.from}; this one understands ${SCHEMA_VERSION}). Update SpliceTap to use them; nothing was applied or changed.`);
                error.schemaNewer = true;
                throw error;
            }
            this._loadError = null;
            this._schemaNewer = false;
            this._loadRetries = 0;
            this.isActive = data.active;
            this.rules = data.rules || [];
            this.groups = data.groups || [];
            this.stats = data.stats || {
                intercepted: 0,
                lastReset: new Date().toISOString()
            };
            this.settings = data.settings || {};
            await this._loadScenarios();

            // Restore the volatile interception log from session storage so the
            // DevTools panel keeps its history across SW suspensions.
            try {
                const sess = await chrome.storage.session.get([
                    'spliceTapInterceptionLog',
                    'spliceTapCaptures',
                    TAB_HITS_KEY
                ]);
                if (Array.isArray(sess.spliceTapInterceptionLog)) {
                    this.interceptionLog = sess.spliceTapInterceptionLog;
                }
                if (Array.isArray(sess.spliceTapCaptures)) {
                    this.captures = sess.spliceTapCaptures;
                }
                // P6-4: merged under what arrived while this was loading.
                this.tabHits = { ...normalizeTabHits(sess[TAB_HITS_KEY]), ...this.tabHits };
            } catch (e) {
                // session storage unavailable — non-fatal
            }

            // PER-31: the broadcast is not awaited — `ready` gates every
            // handler, and one tab paused at a breakpoint held it forever.
            await this._syncThenBroadcast();
        } catch (error) {
            console.error('Failed to load stored data:', error);
            // REL-6: nothing was read, so nothing is applied from it. The
            // in-memory state is empty, but network rules, tab state and
            // user scripts are left as Chrome holds them (see _loadError's
            // checks) until a load succeeds: on the next message, or the
            // retry scheduled here.
            this._loadError = (error && error.message) || String(error);
            this._schemaNewer = !!(error && error.schemaNewer);
            this.isActive = true;
            this.rules = [];
            this.groups = [];
            this.stats = { intercepted: 0, lastReset: new Date().toISOString() };
            this.settings = {};
            if (!this._schemaNewer) this._scheduleLoadRetry();
        }
    }

    /** REL-6: try the load again, backing off to once a minute. */
    _scheduleLoadRetry() {
        if (this._loadRetryTimer) return;
        const attempt = (this._loadRetries = (this._loadRetries || 0) + 1);
        const delay = Math.min(60000, 1000 * 2 ** Math.min(attempt - 1, 6));
        this._loadRetryTimer = setTimeout(() => {
            this._loadRetryTimer = null;
            if (this._loadError) this.loadStoredData();
        }, delay);
    }

    setupMessageHandlers() {
        chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
            this.handleMessage(request, sender)
                .then(sendResponse)
                .catch(error => {
                    console.error('Message handler error:', error);
                    sendResponse({ success: false, error: error.message });
                });
            return true; // Keep channel open for async response
        });
    }

    async handleMessage(request, sender) {
        try {
            // REL-6: the stored state could not be read at start-up; try again
            // now, before anything reads or changes it.
            if (this._loadError) {
                await this.ready;
                if (this._loadError && !this._schemaNewer) await this.loadStoredData();
                // REL-6 / REL-9: until the stored state is read (and
                // understood), only reads are answered; a change would be
                // made against state this worker does not have.
                const type = request && request.type;
                if (this._loadError && !(typeof type === 'string' && /^get/.test(type))) {
                    return { success: false, error: this._loadError };
                }
            }
            // PER-6: any frame of any page runs a content script, so a
            // compromised renderer (or PER-1) could otherwise reach setRules,
            // resetAll, getCaptures and the rest. Content scripts get the
            // messages they actually send; extension pages are unaffected.
            if (this._isContentScript(sender)) {
                const type = request && request.type;
                const allowed = CONTENT_SCRIPT_MESSAGES.has(type);
                if (!allowed) {
                    console.warn(`SpliceTap: "${type}" is not accepted from a web page`);
                    return { success: false, error: 'This request is not available to web pages' };
                }
            }

            // Ensure stored state is loaded before serving any message. On a
            // cold SW start the triggering message can arrive before
            // loadStoredData() resolves; this makes handlers wait for it.
            await this.ready;

            switch (request.type) {
                case 'getRules': {
                    // PER-34: the relay in every frame asks for state on
                    // load. A subframe has no use for disabled rules' mock
                    // bodies or DNR rules — only the top frame hosts the
                    // in-page editor, which checks any rule still exists.
                    // SWS-5: a content script — any frame — gets only that.
                    const interceptorOnly = request.scope === 'interceptor'
                        || this._isContentScript(sender);
                    const interceptorRules = interceptorOnly ? this._interceptorRules() : null;
                    return {
                        success: true,
                        version: this.stateVersion,
                        // REL-6 / REL-9: why the list is empty, when it is.
                        ...(this._loadError ? { storageError: this._loadError } : {}),
                        rules: interceptorOnly ? interceptorRules : this.rules,
                        // RA-7: the relay's matcher runs these instead of the probe.
                        ...(interceptorOnly ? { regexVerdicts: this._regexVerdicts(interceptorRules) } : {}),
                        // B3-GROUPS: for the rule lists and the editors; the
                        // interceptor has already been sent only rules in force.
                        groups: interceptorOnly ? undefined : this.groups,
                        // P6-9: for the popup's scenario selector.
                        scenarios: interceptorOnly ? undefined : this.scenarios,
                        activeScenario: interceptorOnly ? undefined : this.activeScenario,
                        active: this.isActive,
                        stats: this.stats,
                        settings: this.settings,
                        // ruleId -> Chrome's reason, for rules declarativeNetRequest
                        // refused; lets the popup flag the specific rule instead
                        // of only a transient toast.
                        dnrErrors: this.dnrRejected ? Object.fromEntries(this.dnrRejected) : {}
                    };
                }

                case 'toggleExtension': {
                    // PER-31: every mutation persists, syncs the network layer
                    // and answers without waiting on tabs; see broadcastState.
                    this.isActive = request.active;
                    await this.storage.saveActiveState(this.isActive);
                    const dnrWarning = await this._syncThenBroadcast();
                    return { success: true, active: this.isActive, dnrWarning };
                }

                case 'saveRule':
                    return await this._saveRule(request.rule);

                // PER-65: edit history; extension pages only (PER-6).
                case 'getRuleHistory':
                    if (typeof request.ruleId !== 'string' || !request.ruleId) {
                        throw new Error('Rule ID is required');
                    }
                    return { success: true, versions: await this.storage.getRuleHistory(request.ruleId) };

                case 'restoreRuleVersion':
                    return await this._restoreRuleVersion(request);

                case 'setRules': {
                    // Bulk persist path used by reorder, toggle-all and import.
                    // S-2: new and changed rules are validated; invalid ones
                    // are skipped (not silently accepted, not a hard failure
                    // for the whole batch — one bad rule in an imported file
                    // shouldn't block the N good ones). See _prepareBulkRules
                    // for what happens to stored rules (PER-27) and ids
                    // (PER-28). The per-rule decision runs inside the storage
                    // chain, against the exact copy this write replaces.
                    if (!Array.isArray(request.rules)) {
                        throw new Error('rules array is required');
                    }
                    // B3-GROUPS: an optional `groups` array replaces the
                    // stored groups in the same write. Invalid or repeated
                    // ones are left out and reported; rules naming them
                    // count as ungrouped.
                    if (request.groups !== undefined && !Array.isArray(request.groups)) {
                        return { success: false, error: 'Groups must be an array' };
                    }
                    const groupPlan = Array.isArray(request.groups) ? this._prepareGroups(request.groups) : null;
                    let rejected = [];
                    const bulkResult = await this.storage.replaceRules(async (stored) => {
                        const prepared = await this._prepareBulkRules(request.rules, stored);
                        rejected = prepared.rejected;
                        return prepared.rules;
                    }, groupPlan ? groupPlan.groups : undefined);
                    if (!bulkResult || !bulkResult.success) {
                        return { success: false, error: (bulkResult && bulkResult.error) || 'Failed to save rules' };
                    }
                    await this.reloadRulesPreservingHits();
                    const dnrWarning = await this._syncThenBroadcast();
                    return {
                        success: true,
                        rules: this.rules,
                        groups: this.groups,
                        rejected: rejected.length ? rejected : undefined,
                        rejectedGroups: groupPlan && groupPlan.rejected.length ? groupPlan.rejected : undefined,
                        activeScenario: this.activeScenario, // P6-9: null after toggle-all
                        dnrWarning
                    };
                }

                // P6-2: append new rules (and, optionally, a new group for
                // them) in one storage write; extension pages only (PER-6).
                case 'addRules':
                    return this._addRules(request);

                case 'toggleRule':
                    if (!request.ruleId) {
                        throw new Error('Rule ID is required');
                    }
                    const toggleResult = await this.storage.toggleRule(request.ruleId, request.enabled);
                    if (!toggleResult || !toggleResult.success) {
                        return { success: false, error: (toggleResult && toggleResult.error) || 'Failed to toggle rule' };
                    }
                    await this.reloadRulesPreservingHits();
                    // This path used to discard the sync result, so a toggle
                    // Chrome had not applied still answered plain success.
                    // P6-9: activeScenario is null now ("Custom"): a switch by hand.
                    return { success: true, dnrWarning: await this._syncThenBroadcast(), activeScenario: this.activeScenario };

                case 'deleteRule':
                    if (!request.ruleId) {
                        throw new Error('Rule ID is required');
                    }
                    const deleteResult = await this.storage.deleteRule(request.ruleId);
                    if (!deleteResult || !deleteResult.success) {
                        return { success: false, error: (deleteResult && deleteResult.error) || 'Failed to delete rule' };
                    }
                    await this.reloadRulesPreservingHits();
                    return { success: true, dnrWarning: await this._syncThenBroadcast() };

                case 'saveGroup':
                case 'deleteGroup':
                case 'toggleGroup':
                case 'setRuleGroup':
                    return await this._groupMessage(request);

                // P6-9: scenarios; extension pages only (PER-6).
                case 'saveScenario':
                case 'deleteScenario':
                case 'applyScenario':
                case 'cycleScenario':
                case 'importScenarios':
                    return await this._scenarioMessage(request);

                case 'resetStats':
                    this.stats = {
                        intercepted: 0,
                        lastReset: new Date().toISOString()
                    };
                    await this.storage.updateStats(this.stats);
                    return { success: true, stats: this.stats };

                case 'clearRules': {
                    // QA-1: "delete everything" reporting success while the
                    // write failed is the worst version of this bug — the user
                    // believes their rules are gone when they are not.
                    const clearResult = await this.storage.replaceRules([]);
                    if (!clearResult || !clearResult.success) {
                        return { success: false, error: (clearResult && clearResult.error) || 'Failed to clear rules' };
                    }
                    this.rules = [];
                    return { success: true, dnrWarning: await this._syncThenBroadcast() };
                }

                case 'resetAll': {
                    // "Delete all SpliceTap data". The popup used to do this
                    // itself — clearRules plus removing a list of local keys —
                    // and announced "All SpliceTap data deleted" while leaving
                    // session storage untouched: captured response BODIES and
                    // the interception log survived. Worse, it removed the
                    // stored settings but not this worker's in-memory copy, so
                    // an armed Capture kept recording response bodies after the
                    // user had been told everything was wiped. Verified
                    // headless. Only this worker holds the in-memory state, so
                    // the reset lives here.
                    if (this._trailingFlushTimer) {
                        clearTimeout(this._trailingFlushTimer);
                        this._trailingFlushTimer = null;
                    }
                    this._rulesDirty = false;
                    this.rules = [];
                    this.groups = [];
                    this.scenarios = []; // P6-9
                    this.activeScenario = null;
                    this.captures = [];
                    this.interceptionLog = [];
                    this.settings = {};
                    this.isActive = true;
                    this.stats = { intercepted: 0, lastReset: new Date().toISOString() };
                    this.dnrRejected = new Map();
                    this._logClearedAt = Date.now();
                    this._draftsFallback = null; // PER-63: drafts are in session storage, cleared below
                    // P6-4: the tab counts are in session storage too. Tabs
                    // with their own badge keep an (empty) entry, so the
                    // broadcast below redraws them with the global badge.
                    for (const key of Object.keys(this.tabHits)) {
                        const tab = this.tabHits[key];
                        if (tab && tab.drawn) this.tabHits[key] = { url: tab.url, since: Date.now(), requests: 0, rules: {}, drawn: true };
                        else delete this.tabHits[key];
                    }

                    const cleared = await this.storage.clearAll();
                    try {
                        await chrome.storage.session.clear();
                    } catch (e) {
                        // session storage unavailable — nothing was stored there
                    }
                    if (!cleared || !cleared.success) {
                        return { success: false, error: (cleared && cleared.error) || 'Failed to delete stored data' };
                    }

                    // Tell every tab: no rules, nothing armed, interception on.
                    return { success: true, dnrWarning: await this._syncThenBroadcast() };
                }

                case 'testRule':
                    if (!request.rule) {
                        throw new Error('Rule data is required');
                    }
                    return await this.validateRule(request.rule);

                case 'explainMatch':
                    return this._explainMatch(request);

                // P6-3: every rule in force against one real request (DevTools'
                // "Why not matched?"); extension pages only (PER-6).
                case 'explainRequest':
                    return this._explainRequest(request);

                case 'saveEditorDraft':
                case 'getEditorDraft':
                case 'clearEditorDraft':
                    return this._editorDraft(request, sender);

                // SWS-2: the popup asks for a session, then tells the tab.
                case 'createEditorSession':
                    return this._createEditorSession(request.tabId, request.payload);

                // SWS-2: the editor frame in that tab claims it, once.
                case 'claimEditorSession':
                    return this._claimEditorSession(request.token, sender);

                // P6-10: the usage meter (popup's Data tab, options page);
                // extension pages only (PER-6).
                case 'getStorageUsage':
                    return { success: true, ...(await this.storage.getUsage()) };

                // SWS-4: is the user-script route open, and how many rules ride it?
                case 'getCodeResponsesStatus':
                    return { success: true, ...(await this._syncCodeResponses(true)) };

                case 'settingsUpdated': {
                    if (request.settings) {
                        const settings = request.settings;
                        if (typeof settings !== 'object' || Array.isArray(settings)) {
                            return { success: false, error: 'Settings must be an object' };
                        }
                        // F2/F4: switches that widen what SpliceTap does
                        // (observe all traffic, run rule code in pages) are
                        // turned on only by a literal true, never by a
                        // truthy string a caller got wrong.
                        const invalid = SETTINGS_BOOLEANS.find((key) =>
                            settings[key] !== undefined && typeof settings[key] !== 'boolean');
                        if (invalid) {
                            return { success: false, error: `"${invalid}" must be true or false` };
                        }
                        this.settings = settings;
                        // QA-1: the popup's Settings tab saves on every change
                        // with no Save button, so a silently failed write would
                        // leave the UI showing a setting that was never stored.
                        const settingsResult = await this.storage.saveSettings(this.settings);
                        if (settingsResult && settingsResult.success === false) {
                            return { success: false, error: settingsResult.error || 'Failed to save settings' };
                        }
                        this.broadcastState();
                    }
                    return { success: true };
                }

                case 'logInterception':
                    // SEC-3 validation and the per-entry bookkeeping both live
                    // in _recordLogEntry; see there for the threat model.
                    if (this._recordLogEntry(request.entry, sender)) {
                        await this._persistVolatile();
                    }
                    return { success: true };

                case 'logInterceptionBatch': {
                    // PERF-4: the relay coalesces a busy page's entries into
                    // one message. Each is validated individually — batching
                    // is a transport change, not a relaxation of SEC-3 — but
                    // the storage write happens once for the whole batch
                    // rather than once per intercepted request.
                    const batch = Array.isArray(request.entries) ? request.entries : [];
                    let accepted = 0;
                    for (const entry of batch.slice(0, this.MAX_INTERCEPTION_LOG)) {
                        if (this._recordLogEntry(entry, sender)) accepted++;
                    }
                    if (accepted > 0) {
                        await this._persistVolatile();
                    }
                    return { success: true, accepted };
                }

                case 'logCapture': {
                    const e = request.entry;
                    if (!e || typeof e.body !== 'string') return { success: true };
                    // Only accept captures while armed. The relay runs in a page
                    // context, so a compromised one must not be able to push
                    // response bodies into storage when the user has not asked.
                    if (!(this.settings && this.settings.captureArmed)) return { success: true };
                    // SEC2-7: the interceptor never sends a larger body, so a
                    // larger one did not come from it. Every field below is
                    // copied and capped here rather than trusting page-side
                    // limits; headers kept the page's object as-is.
                    if (e.body.length > CAPTURE_MAX_BODY) return { success: true };

                    const headers = {};
                    if (e.headers && typeof e.headers === 'object') {
                        for (const [name, value] of Object.entries(e.headers).slice(0, CAPTURE_MAX_HEADERS)) {
                            if (typeof value === 'string' && name.length <= LOG_TEXT_MAX) {
                                headers[name] = value.slice(0, CAPTURE_HEADER_VALUE_MAX);
                            }
                        }
                    }
                    const status = Number(e.status);

                    this.captures.push({
                        id: `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                        ts: Number(e.ts) || Date.now(),
                        url: String(e.url || '').slice(0, 4096),
                        method: String(e.method || 'GET').toUpperCase().slice(0, 16),
                        status: (Number.isInteger(status) && status >= 100 && status <= 999) ? status : 200,
                        statusText: String(e.statusText || '').slice(0, LOG_TEXT_MAX),
                        contentType: String(e.contentType || '').slice(0, LOG_TEXT_MAX),
                        headers,
                        body: e.body,
                        tabId: (sender && sender.tab && typeof sender.tab.id === 'number') ? sender.tab.id : null
                    });
                    if (this.captures.length > this.MAX_CAPTURES) {
                        this.captures.splice(0, this.captures.length - this.MAX_CAPTURES);
                    }
                    await this._persistCaptures();
                    return { success: true };
                }

                case 'getCaptures':
                    return { success: true, captures: this.captures, armed: !!(this.settings && this.settings.captureArmed) };

                case 'clearCaptures':
                    this.captures = [];
                    await this._persistCaptures();
                    return { success: true };

                case 'setCaptureArmed': {
                    this.settings = { ...this.settings, captureArmed: !!request.armed };
                    const armResult = await this.storage.saveSettings(this.settings);
                    if (armResult && armResult.success === false) {
                        return { success: false, error: armResult.error || 'Failed to change capture state' };
                    }
                    this.broadcastState();
                    return { success: true, armed: !!this.settings.captureArmed };
                }

                case 'getRuleStats':
                    // PERF-2: the DevTools panel polls every 3s and needs two
                    // integers, but 'getRules' hands back every rule object —
                    // including embedded mock bodies — to be structured-cloned
                    // across the message boundary each time. Compute the
                    // numbers here instead.
                    return {
                        success: true,
                        intercepted: (this.stats && this.stats.intercepted) || 0,
                        activeRules: (this.rules || []).filter((r) => this._isEffective(r)).length, // B3-GROUPS
                        settings: this.settings
                    };

                case 'getInterceptionLog': {
                    // The panel passes the tab it is inspecting. Entries logged
                    // before this change (or from a frame with no tab id) have
                    // no tabId and are kept, so an upgrade doesn't blank the
                    // panel; omitting tabId entirely returns everything.
                    const forTab = request.tabId;
                    const entries = (typeof forTab === 'number')
                        ? this.interceptionLog.filter((e) => e.tabId === forTab || e.tabId == null)
                        : this.interceptionLog;
                    return { success: true, entries };
                }

                // P6-4: the rules that fired on one tab since it last
                // navigated (the popup's "This tab" list); extension pages only.
                case 'getTabHits':
                    return this._getTabHits(request);

                case 'clearInterceptionLog':
                    this.interceptionLog = [];
                    // Requests made just before the clear may still be in a
                    // tab's batch queue (PERF-4's 250ms window) and would land
                    // afterwards, refilling a log the user just emptied. Clear
                    // means "forget everything before now"; see _recordLogEntry.
                    this._logClearedAt = Date.now();
                    try {
                        await chrome.storage.session.remove('spliceTapInterceptionLog');
                    } catch (e) {
                        // non-fatal
                    }
                    return { success: true };

                default:
                    throw new Error(`Unknown message type: ${request.type}`);
            }
        } catch (error) {
            console.error('Error handling message:', error);
            return { success: false, error: error.message };
        }
    }

    /**
     * Apply a stats increment, honoring the daily-reset rule: if a day or
     * more has passed since `this.stats.lastReset`, stats restart at
     * `incrementBy` (default 1) instead of accumulating. Called by the
     * 'logInterception' handler.
     */
    _applyStatsIncrement(incrementBy) {
        const amount = incrementBy || 1;
        const lastReset = new Date(this.stats.lastReset);
        const now = new Date();
        // Q-31: an unparseable/missing lastReset produces an Invalid Date;
        // (now - lastReset) is then NaN, and `NaN >= 1` is false, so the
        // reset silently never fires again for the lifetime of that stats
        // object. Treat "can't tell how long it's been" as "reset is due".
        const lastResetValid = !isNaN(lastReset.getTime());
        const daysSinceReset = lastResetValid
            ? Math.floor((now - lastReset) / (1000 * 60 * 60 * 24))
            : Infinity;

        if (daysSinceReset >= 1) {
            // Reset stats for new day
            this.stats = {
                intercepted: amount,
                lastReset: now.toISOString()
            };
        } else {
            // Increment existing stats
            this.stats.intercepted = (this.stats.intercepted || 0) + amount;
        }
    }

    /**
     * Persist the interception log (to session storage), stats, and any
     * dirty hitCount changes (to local storage), throttled so a busy page
     * making many mocked requests doesn't trigger a storage write per
     * request. In-memory state is always current; this only bounds how
     * often it is flushed to disk/session.
     *
     * Q-16: also schedules a trailing-edge flush so the last write inside a
     * throttle window isn't lost forever if no further event arrives to
     * trigger the next flush (previously: a burst of requests early in a
     * window, then silence, meant that window's tail was never persisted
     * until something else happened to call this again).
     */
    async _persistVolatile(force = false) {
        const now = Date.now();
        if (!force && (now - this._lastPersist) < this.PERSIST_THROTTLE_MS) {
            if (!this._trailingFlushTimer) {
                const remaining = this.PERSIST_THROTTLE_MS - (now - this._lastPersist);
                this._trailingFlushTimer = setTimeout(() => {
                    this._trailingFlushTimer = null;
                    this._persistVolatile(true);
                }, remaining);
            }
            return;
        }
        if (this._trailingFlushTimer) {
            clearTimeout(this._trailingFlushTimer);
            this._trailingFlushTimer = null;
        }
        this._lastPersist = now;

        try {
            // P6-4: the tab counts ride the same write.
            await chrome.storage.session.set({ spliceTapInterceptionLog: this.interceptionLog, [TAB_HITS_KEY]: this.tabHits });
        } catch (e) {
            // session storage unavailable — non-fatal
        }

        // P-14: write the already-authoritative in-memory stats object
        // directly rather than going through updateStats(), which does its
        // own get-then-merge — redundant here since `this.stats` already IS
        // the full, current stats object.
        await this.storage.setStatsDirect(this.stats);

        if (this._rulesDirty) {
            this._rulesDirty = false;
            // This wrote `this.rules` whole, outside storage's mutation chain,
            // so it could land between a saveRule's write and the reload after
            // it: storage got back a snapshot without the rule just saved, the
            // reload adopted it, and the rule vanished from storage and from
            // every tab while the save answered success (1 in 120 headless
            // runs under load). Only the counts are written now, inside the
            // chain, onto whatever is stored.
            await this.storage.mergeHitCounts(() => {
                const counts = {};
                for (const rule of this.rules) {
                    if (rule && rule.id && rule.hitCount) counts[rule.id] = rule.hitCount;
                }
                return counts;
            });
        }
    }

    /**
     * Validate a rule structure. Branches per rule type (Q-21/G-3) — only
     * `type: 'mock'` rules have a `response` object in the v2 schema; the
     * old unconditional `if (!rule.response)` check meant the Test button
     * (and, since this is also the S-2 save/import gate, saving itself)
     * hard-failed every block/delay/redirect/headers/queryparams rule even
     * when perfectly well-formed.
     */
    /**
     * Apply the current rules to declarativeNetRequest and return a warning
     * string if Chrome refused any of them (undefined when all applied).
     *
     * Every handler goes through here. Several used to call the sync and
     * discard its result, so a toggle or delete Chrome did not apply still
     * answered plain success. Refused rules are also kept by rule id, so
     * getRules can tell the popup which specific rule is not being applied.
     */
    async _syncNetworkRules() {
        // REL-6: rules that were never read must not replace the ones Chrome holds.
        if (this._loadError) return 'SpliceTap could not read its stored rules, so the network rules were left as they are.';
        const outcome = await syncDnrRules(this.rules, this.isActive, this.groups); // B3-GROUPS
        this.dnrRejected = new Map((outcome.rejected || []).map((r) => [r.id, r.error]));
        return outcome.success ? undefined : outcome.error;
    }

    /**
     * PER-31: the tail of every rule or on/off mutation, once the change is
     * persisted. The network layer is synced before the caller is answered —
     * its warning is part of the answer — while tabs are told without waiting.
     */
    async _syncThenBroadcast() {
        const dnrWarning = await this._syncNetworkRules();
        this.broadcastState();
        return dnrWarning;
    }

    /**
     * Decide what a bulk write (setRules) stores, rule by rule.
     *
     * PER-27: every incoming rule used to be re-validated, and any that failed
     * was dropped — so Move up/down, Toggle-all and a merge import permanently
     * deleted stored rules an earlier build had accepted, once a later build
     * tightened the schema (a 120-character name, for one). Now:
     *   - a rule identical to its stored copy (ignoring runtime-only fields)
     *     is kept as stored, without re-validation — nothing about it changed;
     *   - a new or changed rule is validated, and refused if invalid;
     *   - a refused change to a stored rule keeps the stored copy, so a bulk
     *     write can never delete a rule the caller did not leave out.
     *
     * PER-28: a replace-mode import could store two rules under one id, and
     * toggle/delete by id then hit the wrong one or both. A repeated id is
     * re-issued. Network-rule ids must be unique too (Chrome refuses the
     * whole batch otherwise): stored copies keep theirs, and a new rule never
     * trusts one it brought — it came from another profile's counter.
     */
    async _prepareBulkRules(incoming, stored) {
        const storedById = new Map();
        for (const rule of stored) {
            if (rule && typeof rule.id === 'string' && !storedById.has(rule.id)) storedById.set(rule.id, rule);
        }

        const seenIds = new Set();
        const rejected = [];
        const chosen = []; // { rule, previous, asStored }
        for (const raw of incoming) {
            const rule = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? { ...raw } : raw;
            let previous = null;
            if (rule && typeof rule === 'object') {
                if (typeof rule.id !== 'string' || !rule.id.trim() || seenIds.has(rule.id)) {
                    rule.id = generateId();
                } else {
                    previous = storedById.get(rule.id) || null;
                }
                seenIds.add(rule.id);
            }

            if (previous && this._sameStoredRule(rule, previous)) {
                chosen.push({ rule: previous, previous, asStored: true });
                continue;
            }

            const validation = await this.validateRule(rule);
            if (!validation.passed) {
                rejected.push({
                    id: rule && rule.id,
                    name: rule && rule.name,
                    errors: validation.results.map((r) => r.message),
                    // The change was refused; the rule itself is still there.
                    keptStored: previous ? true : undefined
                });
                if (previous) chosen.push({ rule: previous, previous, asStored: true });
                continue;
            }
            chosen.push({ rule, previous, asStored: false });
        }

        const isDnr = (r) => isDnrRule(r); // F1: includes appliesTo:'all' redirect/block
        const usedDnrIds = new Set();
        const keepsOwnId = new Set();
        for (const entry of chosen) {
            const id = entry.rule.dnrRuleId;
            if (entry.asStored && isDnr(entry.rule) && id && !usedDnrIds.has(id)) {
                usedDnrIds.add(id);
                keepsOwnId.add(entry);
            }
        }

        const rules = [];
        for (const entry of chosen) {
            let rule = entry.rule;
            if (isDnr(rule) && !keepsOwnId.has(entry)) {
                const own = entry.previous && entry.previous.dnrRuleId;
                const dnrRuleId = (own && !usedDnrIds.has(own)) ? own : await this.allocateDnrIdSerialized();
                usedDnrIds.add(dnrRuleId);
                rule = { ...rule, dnrRuleId };
            }
            rules.push(rule);
        }
        return { rules, rejected };
    }

    /**
     * P6-2: the addRules message. Appends `rules` after the stored ones, and
     * creates `group` (when given) for them, in ONE storage mutation on the
     * chain setRules uses, so it never writes back a stored rule: a rule
     * edited or switched elsewhere while the caller was busy keeps that
     * change. (DevTools' bulk mock used to read the list and write it all
     * back with setRules, undoing any change made in between.)
     *
     * Every rule is new: an id it brings is dropped and a fresh one minted,
     * so it can never replace a stored rule. Each is then checked as
     * setRules checks a new rule (_prepareBulkRules: validation, a network
     * rule id); refused ones are reported, the rest added. That needs no
     * stored state, so it runs before the write, and a call where nothing
     * passes writes nothing (no empty group). The group is checked as
     * setRules checks groups (_prepareGroups) and always gets a fresh id;
     * when given, every added rule is put in it.
     *
     * Returns { success, added, rejected, groupId, rules, dnrWarning }:
     * `added` counts the rules added, `rules` are those rules as stored.
     */
    async _addRules(request) {
        const incoming = request.rules;
        if (!Array.isArray(incoming) || incoming.length === 0) {
            return { success: false, error: 'At least one rule is required' };
        }
        if (incoming.length > ADD_RULES_MAX) {
            return { success: false, error: `At most ${ADD_RULES_MAX} rules can be added at once` };
        }
        let group = null;
        if (request.group !== undefined && request.group !== null) {
            const raw = request.group;
            if (typeof raw !== 'object' || Array.isArray(raw)) {
                return { success: false, error: 'Group must be an object with a name' };
            }
            // A fresh id, always: "create the group", never update one.
            const plan = this._prepareGroups([{ name: raw.name, enabled: raw.enabled }]);
            if (plan.rejected.length) return { success: false, error: plan.rejected[0].errors.join('; ') };
            group = plan.groups[0];
        }

        const fresh = incoming.map((raw) => {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
            const rule = { ...raw };
            delete rule.id;
            if (group) rule.groupId = group.id;
            return rule;
        });
        const prepared = await this._prepareBulkRules(fresh, []);
        const rejected = prepared.rejected.map(({ keptStored: _kept, ...entry }) => entry);
        if (prepared.rules.length === 0) {
            return {
                success: false,
                error: 'No rule was added: ' + (rejected[0] ? rejected[0].errors.join('; ') : 'none was valid'),
                added: 0,
                rejected,
                groupId: null
            };
        }

        let added = prepared.rules;
        const result = await this.storage.replaceRules(async (stored) => {
            // A network rule id must be unique across the whole list (Chrome
            // refuses the batch otherwise). New ones come from the counter,
            // which is ahead of every id it issued; one a stored rule holds
            // all the same (a list older than the counter) is re-issued here,
            // against the list as it is. Stored rules keep theirs.
            const taken = new Set(stored.filter((rule) => rule && isDnrRule(rule) && rule.dnrRuleId)
                .map((rule) => rule.dnrRuleId));
            const appended = [];
            for (const rule of prepared.rules) {
                let next = rule;
                if (isDnrRule(rule) && taken.has(rule.dnrRuleId)) {
                    let id = await this.allocateDnrIdSerialized();
                    while (taken.has(id)) id = await this.allocateDnrIdSerialized();
                    next = { ...rule, dnrRuleId: id };
                }
                if (isDnrRule(next)) taken.add(next.dnrRuleId);
                appended.push(next);
            }
            added = appended;
            return stored.concat(appended);
        }, group ? (storedGroups) => storedGroups.concat([group]) : undefined);
        if (!result || !result.success) {
            return { success: false, error: (result && result.error) || 'Failed to save rules', added: 0, rejected, groupId: null };
        }
        await this.reloadRulesPreservingHits();
        const dnrWarning = await this._syncThenBroadcast();
        const ids = new Set(added.map((rule) => rule.id));
        return {
            success: true,
            added: added.length,
            rejected,
            groupId: group ? group.id : null,
            rules: this.rules.filter((rule) => ids.has(rule.id)),
            groups: this.groups,
            dnrWarning
        };
    }

    /**
     * The saveRule message, and PER-65's restoreRuleVersion: both go through
     * this one path, so a restored version meets the same checks as a save.
     */
    async _saveRule(rule) {
        if (!rule) {
            throw new Error('Rule data is required');
        }

        // S-2: server-side validation before persisting. The
        // options page and overlay both validate client-side, but
        // a client-side-only check can be bypassed (a hand-edited
        // storage entry, a future caller, a compromised page
        // context) — this is the one place ALL rule writes funnel
        // through, so it's the actual trust boundary.
        const validation = await this.validateRule(rule);
        if (!validation.passed) {
            return {
                success: false,
                error: validation.results.map((r) => r.message).join('; ')
            };
        }

        const ruleToSave = { ...rule };
        if (typeof ruleToSave.id !== 'string' || !ruleToSave.id.trim()) {
            ruleToSave.id = generateId();
        }
        // F1: appliesTo:'all' redirect/block rules are network
        // rules too. One flipped back to 'page' keeps its id; the
        // sync withdraws its DNR rule.
        if (isDnrRule(ruleToSave) && !ruleToSave.dnrRuleId) {
            ruleToSave.dnrRuleId = await this.allocateDnrIdSerialized();
        }
        // QA-1: the storage layer's own result used to be discarded
        // here, so a quota-exceeded write still answered
        // success:true and the editor reported "Rule saved
        // successfully!" over a rule that was never persisted.
        const saveResult = await this.storage.saveRule(ruleToSave);
        if (!saveResult || !saveResult.success) {
            return { success: false, error: (saveResult && saveResult.error) || 'Failed to save rule' };
        }
        await this.reloadRulesPreservingHits();
        const dnrWarning = await this._syncThenBroadcast();
        return { success: true, rule: saveResult.rule, dnrWarning };
    }

    /**
     * PER-65: restoreRuleVersion {ruleId, savedAt} -> {success, rule}.
     *
     * The version becomes the rule's current state through _saveRule — the
     * same validation as any save, so a version today's schema refuses is
     * refused — and the current state is pushed to history first. What a
     * version restores is what the rule does: whether it is on, its group
     * and its hit count are not versioned, and stay as they are now. A rule
     * deleted within the last 24 hours is re-created.
     */
    async _restoreRuleVersion(request) {
        if (typeof request.ruleId !== 'string' || !request.ruleId) {
            throw new Error('Rule ID is required');
        }
        if (typeof request.savedAt !== 'string' || !request.savedAt) {
            return { success: false, error: 'savedAt is required' };
        }
        const versions = await this.storage.getRuleHistory(request.ruleId);
        const version = versions.find((v) => v.savedAt === request.savedAt);
        if (!version) return { success: false, error: 'That version is no longer kept' };

        const rule = { ...version.rule, id: request.ruleId };
        delete rule.hitCount;
        delete rule.testStatus;
        delete rule.lastModified;
        delete rule.contentModified;
        const current = this._ruleById(request.ruleId);
        if (current) {
            rule.enabled = current.enabled;
            if (typeof current.groupId === 'string') rule.groupId = current.groupId;
            else delete rule.groupId;
            if (current.hitCount !== undefined) rule.hitCount = current.hitCount;
            if (current.dnrRuleId) rule.dnrRuleId = current.dnrRuleId;
        }
        const saved = await this._saveRule(rule);
        if (!saved.success) {
            return { ...saved, error: `This version cannot be restored: ${saved.error}` };
        }
        return { ...saved, rule: this._ruleById(request.ruleId) || saved.rule };
    }

    // ---- P6-9: scenarios ---------------------------------------------------

    /**
     * P6-9: read the scenarios at start-up. One that cannot be read does not
     * stop the rules loading; every scenario write reads storage afresh
     * inside the mutation chain, so nothing is written over what is there.
     */
    async _loadScenarios() {
        try {
            const stored = await this.storage.readScenarios();
            this.scenarios = Scenarios.normalizeScenarios(stored.scenarios);
            this.activeScenario = Scenarios.normalizeActive(stored.active, this.scenarios);
        } catch (error) {
            console.error('Failed to load scenarios:', error);
            this.scenarios = [];
            this.activeScenario = null;
        }
    }

    /** The active scenario's { id, name }, or null ("Custom"). */
    _activeScenarioInfo() {
        const scenario = this.activeScenario && (this.scenarios || []).find((s) => s.id === this.activeScenario);
        return scenario ? { id: scenario.id, name: scenario.name } : null;
    }

    /** Take the stored list and active id an update answered with. */
    _takeScenarios(outcome) {
        this.scenarios = Scenarios.normalizeScenarios(outcome.scenarios);
        this.activeScenario = Scenarios.normalizeActive(outcome.active, this.scenarios);
    }

    /**
     * P6-9: saveScenario {name} saves the switches as they are now and makes
     * it the active scenario; saveScenario {id, name} renames one;
     * deleteScenario {id}; applyScenario {id}; cycleScenario {} applies the
     * one after the active one (the next-scenario command's action);
     * importScenarios {scenarios, ruleIds, groupIds} adds an export's
     * scenarios. Extension pages only (PER-6: none is a content-script
     * message). Every answer carries the list and the active id.
     */
    async _scenarioMessage(request) {
        let answer;
        if (request.type === 'saveScenario') answer = await this._saveScenario(request);
        else if (request.type === 'deleteScenario') answer = await this._deleteScenario(request);
        else if (request.type === 'applyScenario') return this._applyScenario(request.id);
        else if (request.type === 'cycleScenario') return this._cycleScenario();
        else answer = await this._importScenarios(request);
        if (answer.success) this.updateBadge(); // the tooltip names the active scenario
        return { ...answer, scenarios: this.scenarios, activeScenario: this.activeScenario };
    }

    async _saveScenario(request) {
        const named = Scenarios.checkName(request.name);
        if (named.error) return { success: false, error: named.error };
        const renaming = request.id !== undefined && request.id !== null;
        if (renaming && (typeof request.id !== 'string' || !request.id)) return { success: false, error: 'Scenario id must be text' };
        const outcome = await this.storage.updateScenarios(async ({ scenarios: stored, active }) => {
            const scenarios = Scenarios.normalizeScenarios(stored);
            const lower = named.name.toLowerCase();
            const clash = scenarios.find((s) => s.id !== request.id && s.name.toLowerCase() === lower);
            if (clash) return { error: `A scenario named "${clash.name}" already exists` };
            if (renaming) {
                const at = scenarios.findIndex((s) => s.id === request.id);
                if (at < 0) return { error: 'Scenario not found' };
                scenarios[at] = { ...scenarios[at], name: named.name };
                return { scenarios, active: Scenarios.normalizeActive(active, scenarios), result: { scenario: scenarios[at] } };
            }
            if (scenarios.length >= Scenarios.LIMITS.SCENARIOS_MAX) {
                return { error: `At most ${Scenarios.LIMITS.SCENARIOS_MAX} scenarios can be saved; delete one first` };
            }
            // Read here, inside the chain, so the states are the stored ones
            // as of this write, not a toggle behind.
            const states = Scenarios.capture(await this.storage.readRules(), await this.storage.readGroups());
            const scenario = { id: Scenarios.generateId(), name: named.name, ...states, created: new Date().toISOString() };
            const errors = Scenarios.validateScenario(scenario);
            if (errors.length) return { error: errors.join('; ') };
            scenarios.push(scenario);
            // The switches are exactly this scenario now, so it is the active one.
            return { scenarios, active: scenario.id, result: { scenario } };
        });
        if (!outcome.success) return { success: false, error: outcome.error };
        this._takeScenarios(outcome);
        return { success: true, scenario: outcome.scenario };
    }

    async _deleteScenario(request) {
        if (typeof request.id !== 'string' || !request.id) return { success: false, error: 'Scenario id is required' };
        const outcome = await this.storage.updateScenarios(({ scenarios: stored, active }) => {
            const scenarios = Scenarios.normalizeScenarios(stored);
            const kept = scenarios.filter((s) => s.id !== request.id);
            if (kept.length === scenarios.length) return { error: 'Scenario not found' };
            return { scenarios: kept, active: Scenarios.normalizeActive(active, kept) };
        });
        if (!outcome.success) return { success: false, error: outcome.error };
        this._takeScenarios(outcome);
        return { success: true };
    }

    /**
     * P6-9: apply a scenario. The rules, the groups and the active id are one
     * storage write (storage.applyScenario), so there is one network sync and
     * no reader ever sees half a scenario. Rules and groups it does not name
     * — made after it was saved — keep their state; ids it names that are
     * gone are ignored.
     */
    async _applyScenario(id) {
        if (typeof id !== 'string' || !id) {
            return { success: false, error: 'Scenario id is required', scenarios: this.scenarios, activeScenario: this.activeScenario };
        }
        const outcome = await this.storage.applyScenario(id, {
            find: (stored, wanted) => Scenarios.normalizeScenarios(stored).find((s) => s.id === wanted) || null,
            plan: (scenario, rules, groups) => {
                const now = new Date().toISOString();
                // BUG-11: a switch is not a content edit.
                return Scenarios.applyStates(scenario, rules, groups,
                    (rule) => ({ contentModified: this.storage._contentTime(rule), lastModified: now }));
            }
        });
        if (!outcome || !outcome.success) {
            return { success: false, error: (outcome && outcome.error) || 'Failed to apply the scenario', scenarios: this.scenarios, activeScenario: this.activeScenario };
        }
        await this.reloadRulesPreservingHits({ scenarioApplied: true });
        // What storage holds once this write (and any queued before it) is
        // done: a switch by hand that raced it may have cleared it again.
        try {
            this._takeScenarios(await this.storage.readScenariosAfterWrites());
        } catch (error) {
            this.activeScenario = outcome.scenario.id;
        }
        const dnrWarning = await this._syncThenBroadcast();
        return {
            success: true,
            scenario: { id: outcome.scenario.id, name: outcome.scenario.name },
            changedRules: outcome.changedRules,
            changedGroups: outcome.changedGroups,
            rules: this.rules,
            groups: this.groups,
            scenarios: this.scenarios,
            activeScenario: this.activeScenario,
            dnrWarning
        };
    }

    /** P6-9: the next-scenario command: apply the scenario after the active one (the first, from "Custom"). */
    async _cycleScenario() {
        const id = Scenarios.nextScenarioId(this.scenarios, this.activeScenario);
        if (!id) return { success: false, error: 'There are no scenarios to switch to', scenarios: this.scenarios, activeScenario: this.activeScenario };
        return this._applyScenario(id);
    }

    /**
     * P6-9: add an export's scenarios. `ruleIds` and `groupIds` map the ids
     * in the file to the ids the import stored (the import flow knows both);
     * states for anything that did not arrive are dropped, and a scenario
     * left naming nothing is skipped. Names that clash get " (2)"; past the
     * limit of 50 the rest are skipped. Each skip comes back with its reason.
     */
    async _importScenarios(request) {
        const list = request.scenarios;
        if (!Array.isArray(list) || list.length === 0) return { success: false, error: 'Scenarios must be a non-empty array' };
        const isMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
        const ruleIds = isMap(request.ruleIds) ? request.ruleIds : {};
        const groupIds = isMap(request.groupIds) ? request.groupIds : {};
        const outcome = await this.storage.updateScenarios(async ({ scenarios: stored, active }) => {
            const scenarios = Scenarios.normalizeScenarios(stored);
            const known = {
                rules: new Set((await this.storage.readRules()).map((rule) => rule && rule.id)),
                groups: new Set((await this.storage.readGroups()).map((group) => group.id))
            };
            const added = [];
            const skipped = [];
            for (const raw of list) {
                if (!isMap(raw)) {
                    skipped.push({ name: '', errors: ['Not a scenario'] });
                    continue;
                }
                const label = typeof raw.name === 'string' ? raw.name.trim().slice(0, Scenarios.LIMITS.NAME_MAX) : '';
                const named = Scenarios.checkName(raw.name);
                // The shape as the file has it, before any id is carried over.
                const errors = named.error ? [named.error]
                    : Scenarios.validateScenario({ id: 'imported', name: named.name, ruleStates: raw.ruleStates, groupStates: raw.groupStates });
                if (errors.length) {
                    skipped.push({ name: label, errors });
                    continue;
                }
                if (scenarios.length >= Scenarios.LIMITS.SCENARIOS_MAX) {
                    skipped.push({ name: label, errors: [`At most ${Scenarios.LIMITS.SCENARIOS_MAX} scenarios can be saved`] });
                    continue;
                }
                const states = Scenarios.remapStates(raw, ruleIds, groupIds, known);
                if (!Object.keys(states.ruleStates).length && !Object.keys(states.groupStates).length) {
                    skipped.push({ name: label, errors: ['None of the rules or groups it switches was imported'] });
                    continue;
                }
                const scenario = {
                    id: Scenarios.generateId(),
                    name: Scenarios.uniqueName(named.name, scenarios.map((s) => s.name)),
                    ...states,
                    created: new Date().toISOString()
                };
                scenarios.push(scenario);
                added.push({ id: scenario.id, name: scenario.name });
            }
            return { scenarios, active: Scenarios.normalizeActive(active, scenarios), result: { added, skipped } };
        });
        if (!outcome.success) return { success: false, error: outcome.error };
        this._takeScenarios(outcome);
        return { success: true, added: outcome.added, skipped: outcome.skipped };
    }

    /** P6-9: a rule or group was switched by hand, so no scenario is active ("Custom"). */
    async _clearActiveScenario() {
        const outcome = await this.storage.clearActiveScenario();
        if (outcome && outcome.success) this.activeScenario = null;
    }

    /**
     * B3-GROUPS: saveGroup {group} / deleteGroup {groupId, deleteRules?} /
     * toggleGroup {groupId, enabled} / setRuleGroup {ruleId, groupId|null}.
     *
     * Each is a storage mutation on the same serialized chain as the rules
     * (QA-2), then the same tail as a rule change: reload, sync the network
     * layer — its warning is part of the answer — and tell tabs without
     * waiting on them (PER-31).
     */
    async _groupMessage(request) {
        let outcome;
        if (request.type === 'saveGroup') {
            const raw = request.group;
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                return { success: false, error: 'Group data is required' };
            }
            const group = this._groupFrom(raw, { mintId: true });
            const errors = this._validateGroup({ ...group, enabled: group.enabled === undefined ? true : group.enabled });
            if (errors.length) return { success: false, error: errors.join('; ') };
            outcome = await this.storage.saveGroup(group);
        } else if (request.type === 'toggleGroup') {
            if (typeof request.groupId !== 'string') return { success: false, error: 'Group id is required' };
            if (typeof request.enabled !== 'boolean') return { success: false, error: 'Group "enabled" must be true or false' };
            outcome = await this.storage.toggleGroup(request.groupId, request.enabled);
        } else if (request.type === 'deleteGroup') {
            if (typeof request.groupId !== 'string') return { success: false, error: 'Group id is required' };
            outcome = await this.storage.deleteGroup(request.groupId, request.deleteRules === true);
        } else {
            if (typeof request.ruleId !== 'string' || !request.ruleId) return { success: false, error: 'Rule ID is required' };
            const groupId = request.groupId === undefined ? null : request.groupId;
            if (groupId !== null && (typeof groupId !== 'string' || !groupId || groupId.length > GROUP_ID_MAX)) {
                return { success: false, error: `Group id must be text of at most ${GROUP_ID_MAX} characters, or null` };
            }
            outcome = await this.storage.setRuleGroup(request.ruleId, groupId);
        }
        if (!outcome || !outcome.success) {
            return { success: false, error: (outcome && outcome.error) || 'Failed to change the group' };
        }

        await this.reloadRulesPreservingHits();
        const dnrWarning = await this._syncThenBroadcast();
        const answer = { success: true, groups: this.groups, activeScenario: this.activeScenario, dnrWarning };
        if (outcome.group) answer.group = outcome.group;
        if (outcome.rule) answer.rule = this._ruleById(outcome.rule.id) || outcome.rule;
        if (outcome.deletedRuleIds) answer.deletedRuleIds = outcome.deletedRuleIds;
        return answer;
    }

    /** B3-GROUPS: the stored fields of an incoming group; the name trimmed. */
    _groupFrom(raw, { mintId } = {}) {
        const group = {
            id: raw.id,
            name: typeof raw.name === 'string' ? raw.name.trim() : raw.name,
            enabled: raw.enabled
        };
        if (mintId && (group.id === undefined || group.id === null || group.id === '')) {
            group.id = generateId('group');
        }
        return group;
    }

    /**
     * B3-GROUPS: a group's shape, by RuleSchema.validateGroup when this build
     * has it, else by the same contract here. Returns error sentences, each
     * opening "Group".
     */
    _validateGroup(group) {
        if (RuleSchema && typeof RuleSchema.validateGroup === 'function') {
            const out = RuleSchema.validateGroup(group);
            return Array.isArray(out) ? out : ((out && out.errors) || []);
        }
        if (!group || typeof group !== 'object' || Array.isArray(group)) return ['Group data is required'];
        const errors = [];
        if (typeof group.id !== 'string' || !group.id || group.id.length > GROUP_ID_MAX || /[\u0000-\u001f\u007f]/.test(group.id)) {
            errors.push(`Group id must be text of 1 to ${GROUP_ID_MAX} characters`);
        }
        if (typeof group.name !== 'string' || !group.name.trim()) {
            errors.push('Group name is required');
        } else if (group.name.length > GROUP_NAME_MAX) {
            errors.push(`Group name must be ${GROUP_NAME_MAX} characters or less`);
        }
        if (typeof group.enabled !== 'boolean') errors.push('Group "enabled" must be true or false');
        return errors;
    }

    /**
     * B3-GROUPS: the groups a setRules call stores. A group without an id
     * gets one; an invalid or repeated group is left out and reported, as an
     * invalid rule is — the rules naming it then count as ungrouped.
     */
    _prepareGroups(list) {
        const seen = new Set();
        const groups = [];
        const rejected = [];
        for (const raw of list) {
            const group = (raw && typeof raw === 'object' && !Array.isArray(raw))
                ? this._groupFrom(raw, { mintId: true })
                : raw;
            if (group && typeof group === 'object' && group.enabled === undefined) group.enabled = true;
            const errors = this._validateGroup(group);
            if (errors.length === 0 && seen.has(group.id)) errors.push('Group id is used by another group in this list');
            if (errors.length) {
                rejected.push({ id: group && group.id, name: group && group.name, errors });
                continue;
            }
            seen.add(group.id);
            groups.push(group);
        }
        return { groups, rejected };
    }

    /**
     * PER-27: is an incoming rule the stored rule, unchanged? hitCount moves
     * on its own and testStatus is popup display state, so neither counts.
     */
    _sameStoredRule(incoming, stored) {
        const comparable = (rule) => {
            const copy = { ...this.storage.normalizeRule(rule) };
            delete copy.hitCount;
            delete copy.testStatus;
            return copy;
        };
        return deepEqual(comparable(incoming), comparable(stored));
    }

    async validateRule(rule) {
        // The checks themselves live in src/rule-schema.js, shared with both
        // editors, so a rule the editor accepts is a rule this boundary
        // accepts — and an import, which bypasses the editors, meets the
        // exact same rules (CQ-1).
        const { errors } = RuleSchema.validateRule(rule);

        // The one check that needs Chrome: declarativeNetRequest evaluates
        // regexFilter with RE2, not JavaScript's engine. Lookarounds,
        // backreferences and oversized patterns are valid JS but rejected by
        // DNR — and a rejected rule takes its whole updateDynamicRules batch
        // down with it. Ask Chrome rather than approximate RE2 here.
        // F1: an appliesTo:'all' redirect/block rule's regex runs in RE2 too.
        // P6-5: so does one under the Regex operator (and with its case).
        const networkRule = isNetworkRule(rule);
        const dnrBacked = isDnrRule(rule);
        const match = rule && rule.match && typeof rule.match === 'object' ? rule.match : {};
        const regexBody = RuleSchema.conditionRegexBody(match);
        const canAsk = chrome.declarativeNetRequest && typeof chrome.declarativeNetRequest.isRegexSupported === 'function';
        if (errors.length === 0 && dnrBacked && regexBody !== null && canAsk) {
            try {
                const support = await chrome.declarativeNetRequest.isRegexSupported({
                    regex: regexBody,
                    isCaseSensitive: match.caseSensitive === true
                });
                if (support && support.isSupported === false) {
                    const why = support.reason === 'memoryLimitExceeded'
                        ? "it is too complex for Chrome's network rules"
                        : "Chrome's network rules do not support its syntax (no lookarounds or backreferences)";
                    errors.push(networkRule
                        ? `Invalid URL pattern: this regex cannot be used for a rule that applies to all requests — ${why}. Untick "all requests" or simplify it.`
                        : `Invalid URL pattern: this regex cannot be used for header or query-parameter rules — ${why}`);
                }
            } catch (error) {
                // Availability check only; the resilient sync in dnr.js still
                // isolates a rule Chrome refuses.
            }
        }
        // P6-7: a Replace that applies to all requests is one regexFilter
        // built around From (dnr.js buildReplaceRule); Chrome judges that.
        if (errors.length === 0 && networkRule && canAsk && rule.redirect && rule.redirect.mode === 'replace') {
            let compiled = null;
            try {
                compiled = ruleToDnr({ ...rule, dnrRuleId: rule.dnrRuleId || 1 }, 0);
            } catch (error) {
                compiled = null;
            }
            const filter = compiled && compiled.condition && compiled.condition.regexFilter;
            if (typeof filter === 'string') {
                try {
                    const support = await chrome.declarativeNetRequest.isRegexSupported({
                        regex: filter,
                        isCaseSensitive: match.caseSensitive === true
                    });
                    if (support && support.isSupported === false) {
                        const why = support.reason === 'memoryLimitExceeded'
                            ? "it is too complex for Chrome's network rules"
                            : "Chrome's network rules do not support its syntax (no lookarounds or backreferences)";
                        errors.push(`Replace from: this cannot be used for a rule that applies to all requests — ${why}. Untick "all requests" or simplify it.`);
                    }
                } catch (error) {
                    // As above: availability check only.
                }
            }
        }

        if (errors.length > 0) {
            return {
                success: true,
                passed: false,
                results: errors.map((message) => ({ status: 'failed', message }))
            };
        }
        return {
            success: true,
            passed: true,
            results: [{ status: 'passed', message: 'Rule validation passed' }]
        };
    }

    /**
     * B2-F10: "Try a URL". Would this rule match this request, condition by
     * condition, and which earlier rules would win it instead?
     *
     * In:  { rule? | ruleId?, url?, method?, pageUrl?, resourceType?, body? }
     * Out: { success, url, result, shadowedBy: [{ ruleId, ruleName }], network,
     *        effective, group } — B3-GROUPS: effective is false for a rule
     *        switched off or in a group that is off; group is { id, name,
     *        enabled } of the rule's group, or null.
     *
     * With no url, one is made from a wildcard pattern (each * becomes x,
     * https://example.test in front when there is no scheme), and the rest of
     * the request from the rule — its method, page domain, resource type,
     * header conditions and GraphQL/payload filter — so it describes a request
     * the rule targets. A regex pattern cannot be turned into a URL:
     * needsUrl:true.
     *
     * shadowedBy: earlier enabled rules, in stored order, of the same family
     * (in-page: mock/block/delay/redirect; requestBody among its own kind;
     * network: headers/queryparams/all-request — see familyFor) that also
     * match. A rule not yet stored would be saved last, so every stored rule
     * is earlier. network: the rule is applied by Chrome, so the result is
     * SpliceTap's own judgement of what Chrome does.
     */
    _explainMatch(request) {
        let rule = request.rule;
        if (rule === undefined && request.ruleId !== undefined) {
            rule = typeof request.ruleId === 'string' ? this._ruleById(request.ruleId) : null;
            if (!rule) return { success: false, error: 'Rule not found' };
        }
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
            return { success: false, error: 'A rule or ruleId is required' };
        }

        const match = (rule.match && typeof rule.match === 'object') ? rule.match : {};
        const network = ruleFamily(rule) === 'network';
        const resourceTypes = Array.isArray(match.resourceTypes) ? match.resourceTypes : [];
        // A request of a type the rule targets: the one named, else the
        // rule's first, else a fetch/XHR call.
        const resourceType = (typeof request.resourceType === 'string' && request.resourceType)
            || (typeof resourceTypes[0] === 'string' ? resourceTypes[0] : 'fetch-xhr');
        const family = familyFor(rule, resourceType);

        if (request.url !== undefined && (typeof request.url !== 'string' || request.url.length > EXPLAIN_URL_MAX)) {
            return { success: false, error: `The URL must be text of at most ${EXPLAIN_URL_MAX} characters` };
        }
        const given = typeof request.url === 'string' ? request.url.trim() : '';
        const synthesized = !given;
        let example = null;
        if (synthesized) {
            example = synthesizeUrl(match, family);
            if (!example) {
                return {
                    success: false,
                    needsUrl: true,
                    error: RuleSchema.conditionRegexBody(match) !== null
                        ? 'Enter a URL to try: an example cannot be made from a regex pattern'
                        : 'Enter a URL to try',
                    url: null,
                    result: null,
                    shadowedBy: [],
                    network
                };
            }
        }

        const pageUrl = typeof request.pageUrl === 'string' ? request.pageUrl.slice(0, EXPLAIN_URL_MAX) : '';
        let forms = example;
        if (!forms) {
            // A relative URL is resolved against the page, as the page would.
            try {
                forms = { absolute: new URL(given, hostOf(pageUrl) ? pageUrl : EXPLAIN_HOST + '/').href, raw: given };
            } catch (error) {
                return { success: false, error: 'That is not a URL that can be tried' };
            }
        }
        const absolute = forms.absolute;

        let bodyText = request.body;
        if (bodyText !== undefined && bodyText !== null && typeof bodyText !== 'string') {
            try {
                bodyText = JSON.stringify(bodyText);
            } catch (error) {
                bodyText = undefined;
            }
        }
        if (typeof bodyText !== 'string') bodyText = synthesized ? synthesizedBody(match) : undefined;
        if (bodyText !== undefined && bodyText.length > EXPLAIN_BODY_MAX) {
            return { success: false, error: 'The request body is too large to try' };
        }

        const methodGiven = typeof request.method === 'string' && request.method.trim();
        const ruleMethod = String(match.method || '*').toUpperCase();
        const pageDomains = Array.isArray(match.pageDomains) ? match.pageDomains : [];
        const req = {
            method: methodGiven ? request.method.trim().toUpperCase().slice(0, 16) : (ruleMethod !== '*' ? ruleMethod : 'GET'),
            headers: (request.headers && typeof request.headers === 'object' && !Array.isArray(request.headers))
                ? request.headers
                : (synthesized ? synthesizedHeaders(match) : {}),
            bodyText,
            // The page making the request: the one named, else one the rule
            // targets, else the request's own host (a same-origin call).
            pageHost: hostOf(pageUrl)
                || (typeof pageDomains[0] === 'string' ? pageDomains[0].toLowerCase() : '')
                || hostOf(absolute),
            resourceType
        };

        let result;
        try {
            result = explainRule(rule, req, forms);
        } catch (error) {
            return { success: false, error: 'This rule could not be tried: ' + String((error && error.message) || error) };
        }

        const stored = this.rules || [];
        const ownIndex = typeof rule.id === 'string' ? stored.findIndex((r) => r && r.id === rule.id) : -1;
        // BUG-7: in the page's first-match, an earlier rule wins. In Chrome's
        // network layer the winner is the one with the higher DNR priority
        // (an all-request block/redirect is 100000 - its list index, a query
        // rule is 1), then the action type (dnrBeats), so a later query rule
        // can lose to a block placed anywhere, and a block always beats a
        // query rule. The candidates are then every other rule, not just the
        // earlier ones; the rule's own place is its stored one, or last.
        const ownPosition = ownIndex === -1 ? stored.length : ownIndex;
        const earlier = family === 'network' ? stored : (ownIndex === -1 ? stored : stored.slice(0, ownIndex));
        const shadowedBy = [];
        // Chrome applies every matching modifyHeaders rule on top of whatever
        // else wins, so a headers rule neither hides nor is hidden by another
        // network rule; reporting it would put false "Shadowed by" chips in
        // the popup. Query transforms and all-request block/redirect do
        // compete — only one of those actions applies to a request.
        const combines = (r) => r && r.type === 'headers';
        for (let otherIndex = 0; otherIndex < earlier.length; otherIndex++) {
            const other = earlier[otherIndex];
            // B3-GROUPS: only a rule in force can win a request.
            if (!family || !other || !this._isEffective(other) || other.id === rule.id || familyFor(other, resourceType) !== family) continue;
            if (family === 'network' && (combines(rule) || combines(other))) continue;
            if (family === 'network' && !dnrBeats(other, otherIndex, rule, ownPosition)) continue;
            let hit = false;
            try {
                hit = !!explainRule(other, req, forms).matches;
            } catch (error) {
                hit = false; // a malformed stored rule matches nothing
            }
            if (hit) shadowedBy.push({ ruleId: other.id, ruleName: other.name });
        }

        // B3-GROUPS: whether the rule is in force at all. A rule can match
        // and still never apply: switched off, or in a group that is off.
        const group = typeof rule.groupId === 'string'
            ? (this.groups || []).find((g) => g && g.id === rule.groupId) || null
            : null;
        const answer = {
            success: true,
            url: absolute,
            result,
            shadowedBy,
            network,
            effective: this._isEffective(rule),
            group: group ? { id: group.id, name: group.name, enabled: group.enabled } : null
        };
        // P6-7: what a Replace rule makes of the tried URL: { url } or
        // { error } (the request would pass through), or null when From is
        // not found or the URL comes out unchanged.
        if (rule.type === 'redirect' && rule.redirect && rule.redirect.mode === 'replace' && typeof applyReplace === 'function') {
            const outcome = applyReplace(absolute, rule);
            answer.rewritten = outcome ? { ...outcome } : null;
        }
        return answer;
    }

    /**
     * P6-3: "Why not matched?" for a real request (the DevTools panel's All
     * requests view). Every rule in force is tried against the request, each
     * as Try a URL tries one (explainRule), in one call.
     *
     * In:  { url, method?, headers?, body?, pageUrl?, resourceType?, limit? }
     *      — url absolute; bounded as explainMatch's (B2-F10), plus at most
     *      EXPLAIN_HEADERS_MAX headers of bounded size and a limit of 1 to
     *      NEAR_MISS_MAX rules (default NEAR_MISS_DEFAULT).
     * Out: { success, url, considered, matching, closest }, each rule as
     *      { ruleId, ruleName, type, network, passed, total, failed, checks }.
     *
     * matching: rules every condition holds for, in stored order — in the
     * page's first-match the first of the page family is the one that would
     * answer. closest: the rest, ranked by how many conditions pass, then by
     * rule order. Two things a condition check cannot settle count as the
     * condition that failed, so such a rule is a near miss, not a match: a
     * network-layer rule (Chrome applies it and does not say so), and a call
     * filter (whether this call was one it counts is the page's to know).
     */
    _explainRequest(request) {
        const url = request.url;
        if (typeof url !== 'string' || !url.trim() || url.length > EXPLAIN_URL_MAX) {
            return { success: false, error: `The URL must be text of 1 to ${EXPLAIN_URL_MAX} characters` };
        }
        let absolute;
        try {
            absolute = new URL(url.trim()).href;
        } catch (error) {
            return { success: false, error: 'The URL must be a full URL, with its scheme' };
        }
        if (request.method !== undefined && (typeof request.method !== 'string' || request.method.length > EXPLAIN_METHOD_MAX)) {
            return { success: false, error: `The method must be text of at most ${EXPLAIN_METHOD_MAX} characters` };
        }
        const headers = request.headers === undefined ? {} : request.headers;
        if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
            return { success: false, error: 'The headers must be an object of names and values' };
        }
        const names = Object.keys(headers);
        if (names.length > EXPLAIN_HEADERS_MAX) {
            return { success: false, error: `At most ${EXPLAIN_HEADERS_MAX} headers can be tried` };
        }
        for (const name of names) {
            const value = headers[name];
            if (name.length > EXPLAIN_HEADER_NAME_MAX || typeof value !== 'string' || value.length > EXPLAIN_HEADER_VALUE_MAX) {
                return {
                    success: false,
                    error: `Each header must be a name of at most ${EXPLAIN_HEADER_NAME_MAX} characters with a text value of at most ${EXPLAIN_HEADER_VALUE_MAX}`
                };
            }
        }
        const body = request.body === null ? undefined : request.body;
        if (body !== undefined && typeof body !== 'string') {
            return { success: false, error: 'The request body must be text' };
        }
        if (body !== undefined && body.length > EXPLAIN_BODY_MAX) {
            return { success: false, error: 'The request body is too large to try' };
        }
        const types = (RuleSchema && RuleSchema.RESOURCE_TYPES) || [];
        if (request.resourceType !== undefined && !types.includes(request.resourceType)) {
            return { success: false, error: 'Unknown resource type' };
        }
        const limit = request.limit === undefined ? NEAR_MISS_DEFAULT : request.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > NEAR_MISS_MAX) {
            return { success: false, error: `The limit must be a whole number from 1 to ${NEAR_MISS_MAX}` };
        }

        const resourceType = request.resourceType || 'fetch-xhr';
        const pageUrl = typeof request.pageUrl === 'string' ? request.pageUrl.slice(0, EXPLAIN_URL_MAX) : '';
        const method = typeof request.method === 'string' && request.method.trim()
            ? request.method.trim().toUpperCase() : 'GET';
        const req = {
            method,
            headers: { ...headers },
            bodyText: body,
            // The page making the request: the one named, else the request's
            // own host (a same-origin call), as explainMatch takes it.
            pageHost: hostOf(pageUrl) || hostOf(absolute),
            resourceType
        };
        // Only the absolute URL is known; the matcher also tries its path, as
        // a page that calls the API by a relative URL would spell it.
        const forms = { absolute };

        const matching = [];
        const misses = [];
        let considered = 0;
        (this.rules || []).forEach((rule, index) => {
            // B3-GROUPS: only a rule in force can handle a request.
            if (!rule || typeof rule !== 'object' || !this._isEffective(rule)) return;
            const family = familyFor(rule, resourceType);
            if (!family) return;
            let result;
            try {
                result = explainRule(rule, req, forms);
            } catch (error) {
                return; // a malformed stored rule matches nothing
            }
            considered++;
            const checks = Array.isArray(result.checks) ? result.checks.slice() : [];
            if (checks.every((c) => c.ok)) {
                const callFilter = rule.match && rule.match.callFilter;
                if (family === 'network') {
                    checks.push({ condition: 'network', ok: false, detail: networkRuleNote(rule) });
                } else if (callFilter && typeof callFilter === 'object') {
                    checks.push({ condition: 'callFilter', ok: false, detail: callFilterNote(callFilter) });
                }
            }
            const failed = checks.filter((c) => !c.ok).map((c) => ({ condition: c.condition, detail: c.detail }));
            const summary = {
                ruleId: rule.id,
                ruleName: rule.name,
                type: rule.type || 'mock',
                network: family === 'network',
                passed: checks.length - failed.length,
                total: checks.length,
                failed,
                checks,
                order: index
            };
            (failed.length === 0 ? matching : misses).push(summary);
        });
        misses.sort((a, b) => (b.passed - a.passed) || (a.order - b.order));
        const strip = ({ order: _order, ...rest }) => rest;
        return {
            success: true,
            url: absolute,
            considered,
            matching: matching.slice(0, NEAR_MISS_MAX).map(strip),
            closest: misses.slice(0, limit).map(strip)
        };
    }

    /**
     * PER-63: saveEditorDraft {draft} / getEditorDraft / clearEditorDraft.
     *
     * Only extension pages reach this (SWS-5): the options page ('options')
     * and the framed in-page editor, which names its tab (`tabId`).
     * Drafts live in chrome.storage.session under spliceTapDrafts — gone
     * when the browser closes, not readable from content scripts — each at
     * most DRAFT_MAX_BYTES and DRAFT_TTL_MS old.
     */
    async _editorDraft(request, sender) {
        // SWS-5: content scripts never get here (the allowlist refuses them);
        // the in-page editor is the framed embed page, which names its tab.
        let key;
        if (request.tabId === 'options') {
            key = 'options';
        } else if (Number.isInteger(request.tabId) && request.tabId >= 0) {
            key = String(request.tabId);
        } else {
            return { success: false, error: 'tabId must be a tab id or "options"' };
        }

        if (request.type === 'getEditorDraft') {
            let found = null;
            await this._updateDrafts((drafts) => { found = drafts[key] || null; });
            return { success: true, draft: found ? found.draft : null, savedAt: found ? found.ts : null };
        }

        if (request.type === 'clearEditorDraft') {
            await this._updateDrafts((drafts) => { delete drafts[key]; });
            return { success: true };
        }

        const draft = request.draft;
        if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
            return { success: false, error: 'The draft must be an object' };
        }
        let size;
        try {
            size = new TextEncoder().encode(JSON.stringify(draft)).length;
        } catch (error) {
            return { success: false, error: 'The draft cannot be stored' };
        }
        if (size > DRAFT_MAX_BYTES) {
            return { success: false, error: `The draft is too large to keep (over ${DRAFT_MAX_BYTES / 1024} KB)` };
        }
        const ts = Date.now();
        await this._updateDrafts((drafts) => {
            drafts[key] = { draft, ts };
            // Past the count, the least recently saved go (tab-id keys are
            // integer-like, so key order says nothing about age).
            const byAge = Object.keys(drafts).sort((a, b) => drafts[a].ts - drafts[b].ts || (a === key) - (b === key));
            for (const old of byAge.slice(0, Math.max(0, byAge.length - DRAFTS_MAX))) delete drafts[old];
        });
        return { success: true, savedAt: ts };
    }

    /**
     * PER-63: read-modify-write the drafts map, one at a time, dropping
     * expired drafts on the way. `change` edits the map in place.
     */
    _updateDrafts(change) {
        const run = (this._draftChain || Promise.resolve()).then(async () => {
            let stored = {};
            try {
                stored = (await chrome.storage.session.get(DRAFTS_KEY))[DRAFTS_KEY] || {};
            } catch (error) {
                stored = this._draftsFallback || {};
            }
            const now = Date.now();
            const drafts = {};
            for (const [key, entry] of Object.entries(stored)) {
                if (entry && typeof entry.ts === 'number' && now - entry.ts < DRAFT_TTL_MS && entry.ts <= now) drafts[key] = entry;
            }
            const before = JSON.stringify(stored);
            change(drafts);
            if (JSON.stringify(drafts) === before) return;
            this._draftsFallback = drafts;
            try {
                await chrome.storage.session.set({ [DRAFTS_KEY]: drafts });
            } catch (error) {
                // Kept in memory for this worker's lifetime instead.
            }
        });
        this._draftChain = run.catch(() => undefined);
        return run;
    }

    /**
     * Broadcast current rules/settings to all content scripts with retry logic
     */
    /**
     * The state message tabs receive, built from the CURRENT state at the
     * moment it is sent.
     *
     * Every delayed send used to carry a snapshot captured earlier: the
     * load-complete push captured state and sent it 500ms later, and a failed
     * broadcast retried 1-3s later with the state of its first attempt. Any
     * change in between was overwritten in that tab by the older snapshot.
     * Verified headless: saving rules while a page loaded left it running an
     * older rule set in 29 of 30 trials — the newest rule silently missing.
     *
     * `version` lets the relay discard anything older than what it already
     * applied, which also covers a reply to its own initial getRules arriving
     * after a newer push: two channels, no ordering guarantee between them.
     */
    _stateMessage() {
        const rules = this._interceptorRules();
        return {
            type: 'syncState',
            rules,
            regexVerdicts: this._regexVerdicts(rules), // RA-7
            active: this.isActive,
            settings: this.settings,
            version: this.stateVersion
        };
    }

    /**
     * RA-7: the ReDoS verdict for each /regex/ pattern of `rules` — true when
     * the matcher may run it, false when it refuses it — computed here once
     * per pattern (the timing probe, isCatastrophicRegex) and sent with the
     * rules. Every frame's relay used to run the probe itself at the frame's
     * first request: 20-43 ms of the page's main thread with 50 regex rules.
     * Kept for the worker's lifetime, for the patterns still in use.
     */
    _regexVerdicts(rules) {
        const matcher = globalThis.SpliceTapMatcher;
        const verdicts = {};
        if (!matcher || typeof matcher.regexSafe !== 'function') return verdicts;
        const previous = this._regexVerdictCache || new Map();
        const cache = new Map();
        for (const rule of rules || []) {
            // P6-5 / P6-7: every regex the rule runs, in the /regex/ form the
            // matcher keys verdicts by: a /regex/ URL pattern, one under the
            // Regex operator, and a Replace's regex From.
            const patterns = typeof matcher.ruleRegexKeys === 'function'
                ? matcher.ruleRegexKeys(rule)
                : [rule && rule.match && rule.match.url];
            for (const pattern of patterns) {
                if (!RuleSchema.isRegexPattern(pattern) || cache.has(pattern)) continue;
                let safe = previous.get(pattern);
                if (safe === undefined) {
                    try {
                        safe = matcher.regexSafe(pattern) === true;
                    } catch (error) {
                        safe = false;
                    }
                }
                cache.set(pattern, safe);
                verdicts[pattern] = safe;
            }
        }
        this._regexVerdictCache = cache;
        return verdicts;
    }

    /**
     * PER-34 (contract 3): what tabs are sent — enabled interceptor rules
     * only. Every frame of every tab got the whole rule list, disabled rules'
     * mock bodies included: 58 MB retained on a page with 20 iframes with
     * every rule disabled, and more for PER-1/PER-2 to expose.
     */
    _interceptorRules() {
        return (this.rules || []).filter((rule) =>
            this._isEffective(rule) && INTERCEPTOR_TYPES.has(rule.type || 'mock') && !networkOnly(rule)); // B3-GROUPS
    }

    /**
     * PER-6: is this message from a content script — code running in a web
     * page's frame — rather than one of the extension's own pages? Extension
     * pages (popup, options, DevTools panel) send from this extension's
     * chrome-extension:// URL; a content script's sender URL is the page's.
     * Anything not shown to be an extension page counts as a content script.
     */
    /**
     * SWS-2: open an editor session for `tabId`. `payload` is what the editor
     * opens with: { mode, rule?, prefillUrl?, referenceBody?, fromCapture? }. Returns
     * { success, token }; the token goes to the tab's overlay, which frames
     * options/embed.html#<token>, which claims the payload.
     */
    async _createEditorSession(tabId, payload) {
        if (!Number.isInteger(tabId) || tabId < 0) {
            return { success: false, error: 'tabId must be a tab id' };
        }
        const bytes = new Uint8Array(24);
        crypto.getRandomValues(bytes);
        const token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        const clean = payload && typeof payload === 'object' ? payload : {};
        const entry = {
            tabId,
            ts: Date.now(),
            payload: {
                mode: clean.mode === 'edit' ? 'edit' : 'new',
                rule: clean.rule && typeof clean.rule === 'object' ? clean.rule : null,
                prefillUrl: typeof clean.prefillUrl === 'string' ? clean.prefillUrl : undefined,
                referenceBody: typeof clean.referenceBody === 'string' ? clean.referenceBody : undefined,
                // RD-1: opened from a capture, so Save switches the rule on.
                fromCapture: clean.fromCapture === true
            }
        };
        await this._updateEditorSessions((sessions) => { sessions[token] = entry; });
        return { success: true, token };
    }

    async _claimEditorSession(token, sender) {
        const base = this._extensionBase();
        let path = '';
        try {
            path = new URL((sender && sender.url) || '').pathname;
        } catch (e) {
            path = '';
        }
        const tabId = sender && sender.tab && sender.tab.id;
        if (typeof token !== 'string' || !token || path !== EDITOR_EMBED_PATH
            || !String((sender && sender.url) || '').startsWith(base + '/') || !Number.isInteger(tabId)) {
            return { success: false, error: 'No such editor session' };
        }
        let found = null;
        await this._updateEditorSessions((sessions) => {
            const entry = sessions[token];
            if (entry && entry.tabId === tabId) {
                found = entry;
                delete sessions[token];
            }
        });
        if (!found) return { success: false, error: 'No such editor session' };
        return { success: true, tabId: found.tabId, payload: found.payload };
    }

    async _updateEditorSessions(mutate) {
        const area = chrome.storage && chrome.storage.session;
        if (!area) {
            this._editorSessions = this._editorSessions || {};
            mutate(this._editorSessions);
            return;
        }
        this._editorSessionChain = (this._editorSessionChain || Promise.resolve()).then(async () => {
            const stored = (await area.get(EDITOR_SESSIONS_KEY))[EDITOR_SESSIONS_KEY];
            const sessions = stored && typeof stored === 'object' ? stored : {};
            const now = Date.now();
            for (const key of Object.keys(sessions)) {
                if (!sessions[key] || now - sessions[key].ts > EDITOR_SESSION_TTL_MS) delete sessions[key];
            }
            mutate(sessions);
            await area.set({ [EDITOR_SESSIONS_KEY]: sessions });
        });
        return this._editorSessionChain;
    }

    /**
     * SWS-2: open the in-page editor on a tab from the background (context
     * menu, shortcut). True when the tab's overlay framed it.
     */
    async _openEditorInTab(tabId, payload) {
        try {
            const { token } = await this._createEditorSession(tabId, payload);
            if (!token) return false;
            const response = await chrome.tabs.sendMessage(tabId, { type: 'openRuleOverlay', token }, { frameId: 0 });
            return !!(response && response.success);
        } catch (error) {
            return false; // no overlay here
        }
    }

    _extensionBase() {
        return chrome.runtime.getURL
            ? chrome.runtime.getURL('').replace(/\/$/, '')
            : `chrome-extension://${chrome.runtime.id}`;
    }

    _isContentScript(sender) {
        const base = this._extensionBase();
        const from = (sender && (sender.url || sender.origin)) || '';
        return !(from === base || from.startsWith(base + '/'));
    }

    /**
     * Advance the state version. Time-based so it keeps increasing across
     * service-worker restarts without persisting anything (a restarted worker
     * starting from 0 would have every open tab ignore it), and +1 so two
     * changes in the same millisecond still order.
     */
    _bumpStateVersion() {
        this.stateVersion = Math.max(Date.now(), (this.stateVersion || 0) + 1);
        return this.stateVersion;
    }

    /**
     * Push the current state to every tab. Callers do NOT await this.
     *
     * PER-31: every mutation used to await it, and it waited on
     * tabs.sendMessage to every tab — which never settles for a tab paused at
     * a breakpoint. Saving, toggling and the master switch all hung until the
     * developer resumed, and switching off withdrew the network rules only
     * after the broadcast. The version is bumped synchronously here, and each
     * message is built when it is sent, so a late delivery is never stale:
     * the relay drops anything older than what it already applied.
     */
    broadcastState() {
        // Every state change funnels through here, so this is the one place the
        // badge needs to be refreshed from — and (F2) the network observer's
        // candidate lists.
        if (this._loadError) return Promise.resolve(); // REL-6: tabs keep what they have
        this.updateBadge();
        this._refreshNetworkObserver();
        this._bumpStateVersion();
        const sent = this._sendStateToTabs();
        this._syncCodeResponses(); // SWS-4, after the tabs are on their way
        return sent;
    }

    async _sendStateToTabs() {
        try {
            // PERF-6: this queried every tab in every window and sent the full
            // rules array to each on every edit — including chrome:// tabs,
            // extension pages and the PDF viewer, none of which can have a
            // content script. The manifest only injects into http(s), so
            // filtering here removes work that could never have landed.
            const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
            // Settled per tab (with retries); one unresponsive tab delays nobody.
            await Promise.allSettled(tabs.map((tab) => this.broadcastToTab(tab.id)));
        } catch (error) {
            console.error('Failed to query tabs for broadcast:', error);
        }
    }

    /**
     * Broadcast to a specific tab with retry logic
     */
    async broadcastToTab(tabId) {
        try {
            await chrome.tabs.sendMessage(tabId, this._stateMessage());

            // Reset retry count on success
            this.broadcastRetryCount.delete(tabId);
        } catch (error) {
            // Q-29: "Could not establish connection. Receiving end does not
            // exist." means this tab structurally has no (and will never
            // get, without a navigation) our content script — a chrome://
            // page, another extension's page, the Web Store, a PDF viewer,
            // etc. Retrying those wastes timers and CPU for a request that
            // can never succeed; give up immediately instead.
            if (error && /receiving end does not exist/i.test(error.message || '')) {
                this.broadcastRetryCount.delete(tabId);
                return;
            }

            const retries = this.broadcastRetryCount.get(tabId) || 0;

            if (retries < this.MAX_BROADCAST_RETRIES) {
                // Retry after delay
                this.broadcastRetryCount.set(tabId, retries + 1);
                console.warn(`Failed to sync state to tab ${tabId}, attempt ${retries + 1}/${this.MAX_BROADCAST_RETRIES}:`, error.message);
                
                // The retry sends the state as it is THEN, not this attempt's.
                setTimeout(() => {
                    this.broadcastToTab(tabId);
                }, 1000 * (retries + 1)); // Exponential backoff
            } else {
                // Max retries reached, give up and log
                console.error(`Failed to sync state to tab ${tabId} after ${this.MAX_BROADCAST_RETRIES} attempts, giving up`);
                this.broadcastRetryCount.delete(tabId);
            }
        }
    }

    setupContextMenus() {
        chrome.runtime.onInstalled.addListener(() => {
            try {
                chrome.contextMenus.create({
                    id: "splicetap-add-rule",
                    // PER-67: it opens a blank editor prefilled with this
                    // site's host; "Mock this request" promised a request it
                    // never had.
                    title: "New SpliceTap rule for this site…",
                    contexts: ["action", "page"]
                });
            } catch (error) {
                console.error('Failed to create context menu:', error);
            }
        });

        chrome.contextMenus.onClicked.addListener(async (info, tab) => {
            if (info.menuItemId !== "splicetap-add-rule") return;

            // Prefer the in-page overlay so the user never leaves the page.
            if (tab && tab.id && tab.url && /^https?:/i.test(tab.url)) {
                let prefillUrl;
                try {
                    prefillUrl = `*${new URL(tab.url).host}*`;
                } catch (e) {
                    prefillUrl = undefined;
                }

                // SWS-2: through an editor session; false when the tab has
                // no overlay to frame it (falls through to the tab).
                if (await this._openEditorInTab(tab.id, { mode: 'new', prefillUrl })) return;

                try {
                    await chrome.storage.local.set({
                        spliceTapPrefill: { url: prefillUrl, ts: Date.now() }
                    });
                } catch (error) {
                    console.error('Failed to store rule prefill data:', error);
                }
            }

            chrome.runtime.openOptionsPage();
        });
    }

    setupExtensionLifecycle() {
        // Handle installation
        chrome.runtime.onInstalled.addListener((details) => {
            if (details.reason === 'install') {
                // Deliberately does NOT open the options page. Everything a
                // user needs — rules, data, settings — now lives in the popup;
                // the options page only hosts the rule editor for cases the
                // in-page overlay can't reach, so opening it on install landed
                // people on a near-empty tab that explained nothing.
                //
                // No install badge either: the badge now carries live state
                // (rule count, OFF, CHAOS) and a one-off "NEW" would either be
                // overwritten by the first state change or, worse, mask the
                // CHAOS warning. Chrome's own "Extension added" pin prompt
                // already points at the toolbar, and the popup's empty state
                // carries the getting-started copy.
                this.updateBadge();
            }
            // REL-9: an update needs nothing here — stored data is migrated
            // on every load (loadStoredData), which also covers a worker that
            // wakes before this event arrives.
        });

        // P6-4: a tab's "rules fired" count is since its last top-level
        // navigation: a document starting to load, or a new URL (a
        // same-document navigation such as history.pushState). Chrome reports
        // each of those as status 'loading' — a #hash change too, with the
        // new URL — so a URL that differs from the known one only in its
        // fragment is the same page, and keeps its count. 'loading' with no
        // URL is a reload (or the same URL again): a new document. Host
        // permissions give us the URLs; nothing here needs webNavigation.
        chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
            if (!changeInfo || (changeInfo.status !== 'loading' && typeof changeInfo.url !== 'string')) return;
            const known = this.tabHits[tabId];
            const next = changeInfo.url;
            if (typeof next === 'string' && known && known.url && withoutFragment(known.url) === withoutFragment(next)) {
                known.url = next;
                return;
            }
            this._resetTabHits(tabId, next || (tab && tab.url));
        });

        // Handle tab updates - broadcast state to newly loaded pages
        chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
            if (changeInfo.status === 'complete' && tab.url && !tab.url.startsWith('chrome://')) {
                // C-7: on a cold SW start, this event can fire before
                // loadStoredData() resolves — at that point this.rules is
                // still [] and this.isActive is still its constructor
                // default, so the tab would be handed an empty ruleset and
                // mocking would look silently disabled until the next
                // unrelated broadcast. Wait for the real state first.
                await this.ready;

                // Give the content script time to load, then send the state as
                // it is at that moment — not as it was when the load finished.
                setTimeout(() => {
                    this.broadcastToTab(tabId);
                }, 500);
            }
        });

        // Clean up retry counts when tabs close
        chrome.tabs.onRemoved.addListener((tabId) => {
            this.broadcastRetryCount.delete(tabId);
            // PER-63: a closed tab's draft can never be restored.
            this._updateDrafts((drafts) => { delete drafts[String(tabId)]; }).catch(() => undefined);
            // P6-4: Chrome drops a closed tab's badge itself.
            this._tabBadgeDirty.delete(tabId);
            if (this.tabHits[tabId]) {
                delete this.tabHits[tabId];
                this._persistTabHits();
            }
        });
    }

    /**
     * C-6/Q-20/G-10: the manifest declares two keyboard shortcuts
     * (toggle-extension, new-rule) but nothing ever handled
     * chrome.commands.onCommand — both were advertised in the UI and did
     * nothing when pressed.
     */
    setupCommands() {
        chrome.commands.onCommand.addListener(async (command) => {
            try {
                if (command === 'toggle-extension') {
                    await this.ready;
                    this.isActive = !this.isActive;
                    await this.storage.saveActiveState(this.isActive);
                    await this._syncThenBroadcast();
                } else if (command === 'new-rule') {
                    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
                    if (tab && tab.id && tab.url && /^https?:/i.test(tab.url)) {
                        let prefillUrl;
                        try {
                            prefillUrl = `*${new URL(tab.url).host}*`;
                        } catch (e) {
                            prefillUrl = undefined;
                        }
                        if (await this._openEditorInTab(tab.id, { mode: 'new', prefillUrl })) return;
                    }
                    chrome.runtime.openOptionsPage();
                } else if (command === 'next-scenario') {
                    // P6-9: no default key (the user assigns one); the badge
                    // tooltip names the scenario it switched to.
                    await this.ready;
                    if (this._loadError) return;
                    await this._cycleScenario();
                }
            } catch (error) {
                console.error(`Failed to handle command "${command}":`, error);
            }
        });
    }

    /**
     * C-22/Q-16: chrome.runtime.onSuspend is not guaranteed to fire for an
     * abrupt service-worker termination, but it IS the closest available
     * hook, and attempting a flush here is strictly better than not trying —
     * it closes the window where up to PERSIST_THROTTLE_MS of buffered stats
     * and log entries would otherwise be silently dropped on suspend.
     */
    setupSuspendFlush() {
        if (chrome.runtime.onSuspend && chrome.runtime.onSuspend.addListener) {
            chrome.runtime.onSuspend.addListener(() => {
                this._persistVolatile(true);
            });
        }
    }

    /**
     * F2: header, query-param and all-request rules run inside Chrome (DNR),
     * which reports nothing back, so they never reached the log (PER-54).
     * With the optional webRequest permission and the observeNetworkRules
     * setting, non-blocking listeners match each request against those rules
     * independently and log the ones Chrome applied. They only observe:
     * nothing waits on them, and they never read storage.
     *
     * The listeners are attached here, in the first turn, whenever the
     * permission is held, so the event that woke the worker is not lost; it
     * is queued until the rules have loaded, and the listeners are detached
     * then if the setting is off.
     */
    setupNetworkObserver() {
        const permissions = chrome.permissions;
        if (permissions && permissions.onAdded && permissions.onRemoved) {
            const refresh = () => this.ready.then(() => this._refreshNetworkObserver());
            permissions.onAdded.addListener(refresh);
            permissions.onRemoved.addListener(refresh);
        }
        if (chrome.webRequest) {
            for (const phase of OBSERVER_PHASES) this._setObserverListener(phase, true);
        }
    }

    _setObserverListener(phase, on) {
        const api = chrome.webRequest;
        const event = api && api[OBSERVER_EVENTS[phase]];
        if (!event) return;
        const handler = this._observerHandlers[phase];
        const attached = event.hasListener(handler);
        if (on && !attached) event.addListener(handler, { urls: ['<all_urls>'] });
        else if (!on && attached) event.removeListener(handler);
    }

    /**
     * F2: rebuild each listener's candidate list and attach only the
     * listeners that have candidates. Called from broadcastState (every rule,
     * settings and on/off change) and on permission changes.
     *
     * A candidate is a rule as Chrome holds it: compiled by ruleToDnr, so the
     * resource types and methods are exactly the DNR rule's, and skipped when
     * Chrome refused it (this.dnrRejected).
     */
    _refreshNetworkObserver() {
        const candidates = { beforeRequest: [], sendHeaders: [], headersReceived: [] };
        const queryRedirects = [];
        const on = !!chrome.webRequest && this.isActive
            && !!this.settings && this.settings.observeNetworkRules === true;

        if (on) {
            const rejected = this.dnrRejected || new Map();
            (this.rules || []).forEach((rule, index) => {
                if (!this._isEffective(rule) || rejected.has(rule.id)) return; // B3-GROUPS
                const compiled = ruleToDnr(rule, index);
                if (!compiled) return;
                const { condition, action } = compiled;
                const candidate = {
                    rule,
                    // P6-5: the whole URL condition (pattern, key, operator, case).
                    match: rule.match || {},
                    // P6-7: Chrome redirects only where From is found.
                    replace: rule.type === 'redirect' && !!rule.redirect && rule.redirect.mode === 'replace',
                    types: new Set(condition.resourceTypes),
                    methods: condition.requestMethods ? new Set(condition.requestMethods) : null,
                    // B2-F7: the DNR rule's initiatorDomains (match.pageDomains).
                    domains: condition.initiatorDomains || null,
                    // A query-param rule's transform (queryTransform, or
                    // B2-F9's whole-query replacement).
                    transform: action.redirect && action.redirect.transform ? action.redirect.transform : null
                };
                if (rule.type === 'headers') {
                    if (action.requestHeaders) candidates.sendHeaders.push(candidate);
                    if (action.responseHeaders) candidates.headersReceived.push(candidate);
                } else if (isNetworkRule(rule)) {
                    candidates.beforeRequest.push(candidate);
                } else {
                    queryRedirects.push(candidate);
                }
            });
            // Network rules (priority 100000 - index) outrank every
            // query-param redirect (priority 1), wherever they sit in the list.
            candidates.beforeRequest.push(...queryRedirects);
        }

        this._observerCandidates = candidates;
        // While the stored state is still loading, stay attached to queue.
        if (this._observerPending) return;
        try {
            for (const phase of OBSERVER_PHASES) {
                this._setObserverListener(phase, candidates[phase].length > 0);
            }
        } catch (error) {
            // The log is a view; never let it fail a rule or settings change.
            console.error('SpliceTap: could not update the network observer:', error);
        }
    }

    /** Replay what arrived before the rules loaded, then settle the listeners. */
    _drainObserverPending() {
        const pending = this._observerPending || [];
        this._observerPending = null;
        // `ready` must resolve whatever happens here: every handler awaits it.
        try {
            this._refreshNetworkObserver();
            for (const [phase, details] of pending) this._observeRequest(phase, details);
        } catch (error) {
            console.error('SpliceTap: could not replay network events:', error);
        }
    }

    _observeRequest(phase, details) {
        if (this._observerPending) {
            if (this._observerPending.length < OBSERVER_PENDING_MAX) this._observerPending.push([phase, details]);
            return;
        }
        const candidates = this._observerCandidates[phase];
        if (!candidates || candidates.length === 0 || !details) return;

        const url = details.url;
        const method = String(details.method || '').toLowerCase();
        let logged = 0;
        for (const candidate of candidates) {
            if (!candidate.types.has(details.type)) continue;
            if (candidate.methods && !candidate.methods.has(method)) continue;
            if (candidate.domains && !initiatorInDomains(details.initiator, candidate.domains)) continue;
            if (!observedUrlMatches(url, candidate.match)) continue;
            if (candidate.replace && !replaceRewrites(url, candidate.rule)) continue;
            // Chrome skips a query transform that would not change the URL —
            // including on the request it just redirected.
            if (candidate.transform && !queryTransformChanges(url, candidate.transform)) continue;

            if (this._markObserved(details.requestId, candidate.rule.id) && this._logObserved(candidate.rule, phase, details)) {
                logged++;
            }
            // Only one block or redirect applies to a request: the highest
            // priority, i.e. the first network rule, else a query-param
            // redirect. Every matching headers rule applies.
            if (phase === 'beforeRequest') break;
        }
        if (logged > 0) this._persistVolatile().catch(() => undefined);
    }

    /** True the first time this rule is seen for this request. */
    _markObserved(requestId, ruleId) {
        const key = String(requestId);
        let ruleIds = this._observerSeen.get(key);
        if (!ruleIds) {
            ruleIds = new Set();
            this._observerSeen.set(key, ruleIds);
            if (this._observerSeen.size > OBSERVER_SEEN_MAX) {
                this._observerSeen.delete(this._observerSeen.keys().next().value);
            }
        }
        if (ruleIds.has(ruleId)) return false;
        ruleIds.add(ruleId);
        return true;
    }

    /** One hit, through the same path (and checks) as the interceptor's. */
    _logObserved(rule, phase, details) {
        const entry = {
            ts: Date.now(),
            kind: 'rule',
            ruleId: rule.id,
            ruleName: rule.name,
            ruleType: rule.type,
            method: String(details.method || 'GET').toUpperCase(),
            url: redactUrl(details.url),
            note: OBSERVED_NOTE
        };
        if (phase === 'headersReceived' && Number.isInteger(details.statusCode)) {
            entry.finalStatus = details.statusCode;
        }
        // P6-4: documentUrl is the tab's own URL only for its main frame.
        const tabUrl = details.frameId === 0 && typeof details.documentUrl === 'string' ? details.documentUrl : undefined;
        const sender = (typeof details.tabId === 'number' && details.tabId >= 0) ? { tab: { id: details.tabId, url: tabUrl } } : null;
        return this._recordLogEntry(entry, sender);
    }
}

/**
 * P6-4: the tab counts as session storage holds them, with anything not
 * shaped like one dropped (session storage is the extension's own, but a
 * count that cannot be read must not break the badge).
 */
function normalizeTabHits(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, tab] of Object.entries(raw)) {
        const tabId = Number(key);
        if (!Number.isInteger(tabId) || tabId < 0 || !tab || typeof tab !== 'object') continue;
        const rules = {};
        if (tab.rules && typeof tab.rules === 'object' && !Array.isArray(tab.rules)) {
            for (const [ruleId, hit] of Object.entries(tab.rules)) {
                if (!hit || typeof hit !== 'object' || !Number.isInteger(hit.hits) || hit.hits < 1) continue;
                rules[ruleId] = {
                    name: typeof hit.name === 'string' ? hit.name : '',
                    type: typeof hit.type === 'string' ? hit.type : 'mock',
                    hits: hit.hits,
                    lastUrl: typeof hit.lastUrl === 'string' ? hit.lastUrl : '',
                    lastTs: typeof hit.lastTs === 'number' ? hit.lastTs : 0
                };
            }
        }
        out[tabId] = {
            url: typeof tab.url === 'string' ? tab.url : null,
            since: typeof tab.since === 'number' ? tab.since : null,
            requests: Number.isInteger(tab.requests) && tab.requests >= 0 ? tab.requests : 0,
            rules,
            ...(tab.drawn === true ? { drawn: true } : {})
        };
    }
    return out;
}

/** P6-4: the URL without its fragment, to tell a navigation from a #hash change. */
function withoutFragment(url) {
    if (typeof url !== 'string') return '';
    const at = url.indexOf('#');
    return at === -1 ? url : url.slice(0, at);
}

/**
 * F2: does a URL Chrome reports match a rule's pattern, as the DNR condition
 * does? matchUrl compares the absolute URL; a wildcard pattern starting with
 * '/' is matched from the path (and '//' from after the scheme), as the DNR
 * condition anchors it (PER-21) and the interceptor matches a relative URL.
 */
function observedUrlMatches(url, match) {
    return networkUrlForm(url, match) !== null;
}

/** P6-7: would Chrome redirect `url` for this Replace rule (From is found, and the URL changes)? */
function replaceRewrites(url, rule) {
    const outcome = typeof applyReplace === 'function' ? applyReplace(url, rule) : null;
    return !!outcome && typeof outcome.url === 'string';
}

/**
 * The form of `url` a network rule's pattern matches, as the DNR condition
 * judges it — the URL itself, or for a wildcard pattern starting with '/' its
 * path ('//': from after the scheme) — or null when it does not match.
 *
 * P6-5: `match` is the rule's match (or, as before, just its pattern). An
 * Equals or Wildcard on the URL starting with '/' is anchored at the path the
 * same way (dnr.js urlLiteralCondition); a host or path condition reads its
 * part of the URL whatever the form.
 */
function networkUrlForm(url, match) {
    const condition = typeof match === 'string' ? { url: match } : (match || {});
    const pattern = condition.url;
    if (typeof url !== 'string' || typeof pattern !== 'string' || !pattern) return null;
    const regex = RuleSchema.conditionRegexBody(condition) !== null;
    if (url.length > OBSERVER_REGEX_URL_MAX && regex) return null;
    if (matchUrlCondition(url, condition)) return url;
    const key = condition.urlKey === undefined ? 'url' : condition.urlKey;
    const operator = condition.urlOperator === undefined ? 'auto' : condition.urlOperator;
    if (key !== 'url' || pattern[0] !== '/' || regex) return null;
    if (operator === 'contains' || (operator === 'auto' && pattern.indexOf('*') === -1)) return null;
    const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(url);
    if (!scheme) return null;
    const afterScheme = url.slice(scheme[0].length);
    const form = pattern.startsWith('//') ? afterScheme : afterScheme.replace(/^\/\/[^/?#]*/, '');
    return matchUrlCondition(form, condition) ? form : null;
}

// ---- B2-F10: explainMatch -----------------------------------------------------

// BUG-7: Chrome's order among declarativeNetRequest actions at EQUAL priority.
// Only block, redirect and modifyHeaders are generated (dnr.js), but the whole
// documented order is kept so a new action type slots in correctly.
const DNR_ACTION_RANK = {
    allow: 0, allowAllRequests: 1, block: 2, upgradeScheme: 3, redirect: 4, modifyHeaders: 5
};

/**
 * BUG-7: the priority and action type Chrome would hold for `rule` at list
 * position `index`, built by the same ruleToDnr the sync uses (a not-yet-saved
 * rule has no dnrRuleId, so a stand-in id is given just to compile it). null
 * when the rule compiles to nothing.
 */
function dnrStanding(rule, index) {
    let compiled = null;
    try {
        compiled = ruleToDnr({ ...rule, dnrRuleId: rule.dnrRuleId || 1 }, index);
    } catch (error) {
        compiled = null;
    }
    if (!compiled || !compiled.action) return null;
    const rank = DNR_ACTION_RANK[compiled.action.type];
    return { priority: compiled.priority, rank: rank === undefined ? Number.MAX_SAFE_INTEGER : rank };
}

/**
 * BUG-7: would Chrome pick `a` (at list index `ai`) over `b` (at `bi`) for a
 * request both match? Higher priority wins; at equal priority the action type
 * (DNR_ACTION_RANK); at equal action type Chrome does not say, so the earlier
 * list position is taken. A rule that compiles to nothing is judged by list
 * order alone.
 */
function dnrBeats(a, ai, b, bi) {
    const x = dnrStanding(a, ai);
    const y = dnrStanding(b, bi);
    if (!x || !y) return ai < bi;
    if (x.priority !== y.priority) return x.priority > y.priority;
    if (x.rank !== y.rank) return x.rank < y.rank;
    return ai < bi;
}

const PAGE_FAMILY_TYPES = new Set(['mock', 'block', 'delay', 'redirect']);

/**
 * B2-F10: which rules can shadow which. 'page': the interceptor's
 * first-match (mock/block/delay/redirect); 'requestBody': its own pass;
 * 'network': what Chrome applies (headers, queryparams, all-request
 * redirect/block). null for a type SpliceTap does not know.
 */
function ruleFamily(rule) {
    const type = (rule && rule.type) || 'mock';
    if (type === 'requestBody') return 'requestBody';
    if (type === 'headers' || type === 'queryparams' || isNetworkRule(rule)) return 'network';
    return PAGE_FAMILY_TYPES.has(type) ? 'page' : null;
}

/**
 * The family a rule competes in for a request of this resource type. An
 * all-request redirect/block is a network rule, except for a fetch/XHR call
 * the interceptor runs it for: there it is in the page's first-match, where
 * an earlier mock wins over it and it wins over a later one.
 */
function familyFor(rule, resourceType) {
    const family = ruleFamily(rule);
    if (family === 'network' && resourceType === 'fetch-xhr' && isNetworkRule(rule) && !networkOnly(rule)) return 'page';
    return family;
}

/**
 * The form of the tried URL a rule's pattern is judged on: the interceptor
 * tries the absolute URL and the URL as the page wrote it (PER-8); Chrome
 * judges the absolute URL, a '/'-wildcard from the path (PER-21). The
 * absolute URL when no form matches, so the url check says so.
 */
function urlFormFor(rule, forms, family) {
    const match = rule.match || {}; // P6-5: with its key, operator and case
    if (family === 'network') return networkUrlForm(forms.absolute, match) || forms.absolute;
    if (matchUrlCondition(forms.absolute, match)) return forms.absolute;
    if (forms.raw && forms.raw !== forms.absolute && matchUrlCondition(forms.raw, match)) return forms.raw;
    return forms.absolute;
}

/**
 * One rule against one request: { matches, checks }. Uses the matcher's
 * explainRuleMatch (B2-F10, src/matcher.js) when it exists; until then, a
 * url and method check built here.
 */
function explainRule(rule, req, forms) {
    const family = familyFor(rule, req.resourceType);
    const full = { ...req, url: urlFormFor(rule, forms, family) };
    // RB-1: Chrome matches a network rule against the absolute URL only, so
    // the page's relative spelling must not be tried on its behalf.
    if (family === 'network') full.absoluteOnly = true;
    // P6-7: a Replace rewrites the absolute URL, whichever form matched.
    if (rule.type === 'redirect' && rule.redirect && rule.redirect.mode === 'replace') full.absoluteUrl = forms.absolute;
    const matcher = globalThis.SpliceTapMatcher;
    if (matcher && typeof matcher.explainRuleMatch === 'function') {
        return matcher.explainRuleMatch(rule, full);
    }
    const match = rule.match || {};
    const urlOk = matchUrlCondition(full.url, match);
    const ruleMethod = String(match.method || '*').toUpperCase();
    const methodOk = ruleMethod === '*' || ruleMethod === String(full.method || '').toUpperCase();
    const checks = [
        {
            condition: 'url',
            ok: urlOk,
            detail: urlOk ? `The URL matches "${match.url}".` : `The URL does not match "${match.url}".`
        },
        {
            condition: 'method',
            ok: methodOk,
            detail: ruleMethod === '*'
                ? 'Any method matches.'
                : (methodOk ? `The method is ${ruleMethod}.` : `The rule needs ${ruleMethod}, not ${full.method}.`)
        }
    ];
    return { matches: urlOk && methodOk, checks };
}

/**
 * B2-F10: an example request URL for a wildcard or substring pattern, as
 * { absolute, raw } (raw: the URL as a page would write it). Each * becomes
 * x, with https://example.test in front when there is no scheme. A pattern
 * starting with '/' is a call the page makes to its own origin ('/api/x'),
 * and one starting with '//' a scheme-relative call (https:). '*://host/*'
 * is tried as https://host/x, whose scheme the rule matches. null for a
 * regex pattern, which has no example.
 *
 * P6-5: `match` is the rule's match (or just its pattern). A host condition
 * is tried as https://<host>/, a path condition on example.test, and an
 * Equals or Contains takes '*' as the character it is.
 */
function synthesizeUrl(match, family) {
    const condition = typeof match === 'string' ? { url: match } : (match || {});
    const pattern = condition.url;
    if (typeof pattern !== 'string' || !pattern.trim() || RuleSchema.conditionRegexBody(condition) !== null) return null;
    const key = condition.urlKey === undefined ? 'url' : condition.urlKey;
    const operator = condition.urlOperator === undefined ? 'auto' : condition.urlOperator;
    const literal = operator === 'equals' || operator === 'contains';
    if (key !== 'url') {
        const text = literal ? pattern : pattern.replace(/\*/g, 'x');
        const candidate = key === 'host' ? 'https://' + text + '/' : EXPLAIN_HOST + (text.startsWith('/') ? '' : '/') + text;
        try {
            const absolute = new URL(candidate).href;
            return matchUrlCondition(absolute, condition) ? { absolute, raw: absolute } : null;
        } catch (error) {
            return null;
        }
    }
    const trimmed = pattern.trim();
    const filled = literal ? trimmed : trimmed.replace(/\*/g, 'x');
    const parse = (u) => {
        try {
            return new URL(u).href;
        } catch (error) {
            return null;
        }
    };

    if (filled.startsWith('/')) {
        const absolute = parse(filled.startsWith('//') ? 'https:' + filled : EXPLAIN_HOST + filled);
        return absolute ? { absolute, raw: filled } : null;
    }

    const candidates = [];
    if (trimmed.startsWith('*://')) candidates.push('https://' + filled.slice(4));
    candidates.push(/^[a-z][a-z0-9+.-]*:/i.test(filled) ? filled : EXPLAIN_HOST + filled);
    let first = null;
    for (const candidate of candidates) {
        const absolute = parse(candidate);
        if (!absolute) continue;
        const forms = { absolute, raw: candidate };
        if (!first) first = forms;
        const hit = family === 'network'
            ? networkUrlForm(absolute, condition) !== null
            : matchUrlCondition(absolute, condition) || matchUrlCondition(candidate, condition);
        if (hit) return forms;
    }
    return first;
}

/**
 * P6-3: why a network-layer rule whose conditions all hold is still a near
 * miss: Chrome applies it, and does not report which rules it applied.
 */
function networkRuleNote(rule) {
    const what = rule.type === 'headers' ? 'its headers'
        : rule.type === 'queryparams' ? 'its URL'
            : 'whether it was blocked or redirected';
    return 'Network-layer rule: applied by Chrome, which does not say which rules it applied. Its conditions hold, so ' +
        'check this request\'s Network entry for ' + what + '; to see these rules in the log, switch on "Show header, ' +
        'query-param and all-request rules in the log" in Settings.';
}

/** P6-3: why a rule with a call filter (PER-66) may not have applied to this call. */
function callFilterNote(filter) {
    const n = Number.isInteger(filter.n) ? filter.n : 1;
    const firstN = n === 1 ? 'the first matching call' : `the first ${n} matching calls`;
    if (filter.mode === 'after') {
        return `Its other conditions hold, but it skips ${firstN} on each page load, so this call may have been one of those.`;
    }
    if (filter.mode === 'every') {
        return `Its other conditions hold, but it applies only to every ${n === 1 ? '' : ordinal(n) + ' '}matching call, ` +
            'so this call may have fallen between them.';
    }
    return `Its other conditions hold, but it applies only to ${firstN} on each page load, so this call may have come after them.`;
}

function ordinal(n) {
    const mod100 = n % 100;
    const suffix = mod100 >= 11 && mod100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
    return n + suffix;
}

/** B2-F10: the rule's own header conditions, as a request that meets them. */
function synthesizedHeaders(match) {
    const headers = {};
    if (match.headers && typeof match.headers === 'object' && !Array.isArray(match.headers)) {
        for (const [name, value] of Object.entries(match.headers)) {
            if (typeof value === 'string') headers[name] = value;
        }
    }
    return headers;
}

/**
 * B2-F10: a JSON body meeting the rule's GraphQL operation and payload
 * filter (a dot path holding the value), or undefined when it has neither.
 */
function synthesizedBody(match) {
    const body = {};
    let any = false;
    if (match.graphql && typeof match.graphql.operationName === 'string' && match.graphql.operationName) {
        body.operationName = match.graphql.operationName;
        any = true;
    }
    const payload = match.payload;
    if (payload && typeof payload.path === 'string' && payload.path && typeof payload.value === 'string') {
        const keys = payload.path.split('.');
        let at = body;
        for (let i = 0; i < keys.length - 1; i++) {
            const key = keys[i];
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') return any ? JSON.stringify(body) : undefined;
            if (!at[key] || typeof at[key] !== 'object') at[key] = {};
            at = at[key];
        }
        const last = keys[keys.length - 1];
        if (last !== '__proto__' && last !== 'constructor' && last !== 'prototype') {
            at[last] = payload.value;
            any = true;
        }
    }
    return any ? JSON.stringify(body) : undefined;
}

/**
 * B2-F7: an appliesTo:'all' rule whose resource types leave out 'fetch-xhr'
 * is Chrome's alone — the interceptor has nothing to do with it, so it is not
 * sent to tabs (PER-34).
 */
function networkOnly(rule) {
    const types = rule.match && rule.match.resourceTypes;
    return isNetworkRule(rule) && Array.isArray(types) && !types.includes('fetch-xhr');
}

/**
 * B2-F7: is the request's initiator (an origin, as webRequest reports it) on
 * one of these domains or a subdomain, as DNR's initiatorDomains judges it?
 * No initiator (a navigation from the address bar) or an opaque one never is.
 */
function initiatorInDomains(initiator, domains) {
    const host = hostOf(initiator);
    if (!host) return false;
    return domains.some((domain) => host === domain || host.endsWith('.' + domain));
}

/** Lowercase hostname of a URL or origin, or '' when it has none. */
function hostOf(url) {
    if (typeof url !== 'string' || !url || url === 'null') return '';
    try {
        return new URL(url).hostname.toLowerCase();
    } catch (error) {
        return '';
    }
}

/** F2: would Chrome's queryTransform (B2-F9: or query replacement) change this URL? */
function queryTransformChanges(url, transform) {
    if (typeof transform.query === 'string') {
        // B2-F9: removeAll. The query as the URL spells it, '?' included.
        const noFragment = String(url).split('#')[0];
        const at = noFragment.indexOf('?');
        return (at === -1 ? '' : noFragment.slice(at)) !== transform.query;
    }
    const queryTransform = transform.queryTransform || {};
    let params;
    try {
        params = new URL(url).searchParams;
    } catch (error) {
        return true;
    }
    for (const key of queryTransform.removeParams || []) {
        if (params.has(key)) return true;
    }
    for (const param of queryTransform.addOrReplaceParams || []) {
        if (params.get(param.key) !== param.value) return true;
    }
    return false;
}

// Initialize
const backgroundService = new SpliceTapBackground();

// Export for testing if needed
export default backgroundService;