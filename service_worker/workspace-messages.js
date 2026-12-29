/**
 * SpliceTap background, part two: messages about scenarios, environments,
 * tabs, files and sites (features 8, 9, 14, 16, 18, 19, 25, 30, 34, 35).
 *
 * `workspaceMethods` is mixed into the background class: `this` is that class,
 * `this.work` its Workspace and `this.bodies` its BodyStore. Everything in
 * PAGE_MESSAGES comes from SpliceTap's own pages only; TAB_MESSAGES are what a
 * tab's relay may send, and every field of those is checked here (SEC-3).
 */
import '../src/setup.js';
import '../src/matcher.js';
import '../src/common.js';
import './dnr.js';
import { Workspace, environmentErrors, siteOf, LIMITS } from './workspace.js';
import { bytesOf, fromBase64, toBase64 } from '../src/body-store.js';
import { libraryMethods, LIBRARY_MESSAGES } from './library.js';
import { sweepMethods, SWEEP_MESSAGES } from './sweep.js';
import { EXPLAIN_MESSAGES } from './explain.js';
import { panelMethods, PANEL_MESSAGES } from './panels.js';
import { bulkMethods, BULK_MESSAGES } from './bulk.js';
import { recorderMethods, RECORDER_MESSAGES } from './recorder.js';

const Setup = globalThis.SpliceTapSetup;
const Matcher = globalThis.SpliceTapMatcher;
const Dnr = globalThis.SpliceTapDnr;
const { generateId } = globalThis.SpliceTapCommon;

const DAY = 24 * 60 * 60 * 1000;
export const KEEP_ASK_MS = 3 * DAY;
export const INLINE_MAX = 256 * 1024;      // feature 34: up to here an answer stays in its rule
export const FILE_MAX = 25 * 1024 * 1024;
export const UPLOAD_MAX = 10 * 1024 * 1024;
const PIECE = 4 * 1024 * 1024;
const LINK_FIRST_BYTE_MS = 30000;
const ENDS_ALARM = 'splicetap-ends';
const JUST_USED_MS = 60000;
const FOR_NOW = 'spliceTapForNow'; // sites kept ready for one open report: { tabId: site }

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTab = (id) => Number.isInteger(id) && id >= 0;

export const TAB_MESSAGES = new Set(['tabEvents', 'bodyPiece', 'linkFetch', 'recordCall', 'checkEvents']);

/** The key a piece of code, or an address calls are sent to, waits for approval under (feature 32). */
export const codeWait = (code) => 'code:' + code;
export const linkWait = (destination) => 'link:' + String(destination).toLowerCase().replace(/\/+$/, '');

/** Every body a rule or recording names. */
export function bodiesOf(value, found = new Set()) {
    if (Array.isArray(value)) value.forEach((v) => bodiesOf(v, found));
    else if (isObject(value)) {
        if (isObject(value.file) && typeof value.file.id === 'string') found.add(value.file.id);
        if (typeof value.fileId === 'string') found.add(value.fileId);
        for (const v of Object.values(value)) if (v !== null && typeof v === 'object') bodiesOf(v, found);
    }
    return found;
}

/** Feature 30: where a linked call goes, or null when the destination is not a plain server address. */
export function linkTarget(redirect, url) {
    let from;
    let base;
    try {
        from = new URL(url);
        base = new URL(redirect.destination);
    } catch (e) {
        return null;
    }
    if (!/^https?:$/.test(base.protocol)) return null;
    let path = from.pathname;
    const strip = redirect.stripPath || '';
    if (strip && (path === strip || path.startsWith(strip.replace(/\/$/, '') + '/'))) path = path.slice(strip.replace(/\/$/, '').length) || '/';
    const add = (redirect.addPath || '').replace(/\/$/, '');
    const to = new URL(base.origin);
    to.pathname = add + (path.startsWith('/') ? path : '/' + path);
    to.search = from.search;
    return to.href;
}

// What a page may not have the worker say for it.
const LINK_HEADERS_DROPPED = /^(?:cookie|cookie2|host|origin|referer|content-length|connection|accept-encoding|proxy-.*|sec-.*)$/i;
const LINK_ANSWER_DROPPED = /^(?:content-encoding|content-length|transfer-encoding|connection|set-cookie|set-cookie2)$/i;

export const workspaceMethods = {
    _initWorkspace() {
        this.work = new Workspace({});
        this._workRev = 0;
        this._tabUrls = new Map();
        this._recordings = new Map(); // id -> prepared playback (feature 4)
        this._initLibrary();
        this._initSweep();
        this._sessionRuleSources = new Map(); // other parts' session rules (feature 23): name -> [{ rule, dnr }]
        if (chrome.alarms && chrome.alarms.onAlarm) {
            chrome.alarms.onAlarm.addListener((alarm) => {
                if (alarm.name === ENDS_ALARM) this.ready.then(() => this._end({ kind: 'time' }));
            });
        }
        if (chrome.tabs && chrome.tabs.onRemoved) {
            chrome.tabs.onRemoved.addListener((tabId) => {
                this.ready.then(async () => {
                    await this._end({ kind: 'closed', tabId });
                    const { [FOR_NOW]: held = {} } = await chrome.storage.session.get(FOR_NOW);
                    if (held[tabId]) await this._workMessage({ type: 'setSite', list: 'ready', site: held[tabId], on: false });
                });
                this._tabUrls.delete(tabId);
            });
        }
        if (chrome.tabs && chrome.tabs.onCreated) {
            // A window the tab opened takes its setup only when that is ticked.
            chrome.tabs.onCreated.addListener((tab) => this.ready.then(() => {
                const from = isTab(tab && tab.openerTabId) ? this.work.tab(tab.openerTabId) : null;
                if (!from || from.inherit !== true || !isTab(tab.id)) return;
                const copy = JSON.parse(JSON.stringify(from));
                for (const field of ['documentId', 'url', 'changed', 'kinds', 'totals', 'shakable', 'worker', 'kept', 'off', 'bareLoads']) delete copy[field];
                this.work.tabs[String(tab.id)] = copy;
                return this._tabChanged(tab.id);
            }));
        }
    },

    async _loadWorkspace() {
        await this.work.load();
        this._workRev++;
        await this._checkRun().catch(() => null); // feature 23: a run goes on where it was
        const session = this.work.newSession ? this.work.end({ kind: 'session' }) : { off: [], changed: false };
        const timed = this.work.end({ kind: 'time' });
        const off = session.off.concat(timed.off);
        if (off.length > 0) {
            await this.storage.setEnabled(off, false);
            this.rules = await this.storage.readRules();
            await this.work.save(['runs']);
        }
        if (this.work.newSession) {
            await this.work.saveTabs();
            this._dropUnsaved(); // feature 4
        }
        this._syncSocketScript();
        for (const tab of Object.values(this.work.tabs)) if (tab.playback) await this._recording(tab.playback.id);
        await this._prepareScenarioRecordings();
        this._scheduleEnd();
    },

    // --- What acts where -------------------------------------------------------

    /** The browser's own setup: no tab, no site. Worked out once per state. */
    _base() {
        const key = this._baseKey;
        if (key && key.rules === this.rules && key.groups === this.groups && key.active === this.isActive && key.rev === this._workRev) return this._baseSetup;
        this._baseSetup = this.work.setup({ rules: this.rules, groups: this.groups, active: this.isActive });
        this._baseIds = new Set(this._baseSetup.rules.map((r) => r.id));
        this._baseKey = { rules: this.rules, groups: this.groups, active: this.isActive, rev: this._workRev };
        return this._baseSetup;
    },

    _tabSetup(tabId, url) {
        if (!isTab(tabId)) return this._base();
        const at = url || this._tabUrls.get(tabId) || '';
        const cache = this._setupCache;
        const fresh = cache && cache.rules === this.rules && cache.groups === this.groups && cache.active === this.isActive && cache.rev === this._workRev;
        if (!fresh) this._setupCache = { rules: this.rules, groups: this.groups, active: this.isActive, rev: this._workRev, tabs: new Map() };
        const known = this._setupCache.tabs.get(tabId);
        if (known && known.at === at) return known.setup;
        const setup = this.work.setup({ rules: this.rules, groups: this.groups, active: this.isActive }, tabId, at);
        this._setupCache.tabs.set(tabId, { at, setup });
        return setup;
    },

    /** Is this rule acting in this tab? */
    _actsIn(rule, tabId) {
        if (this.work.plain && !this.work.tab(tabId)) return this._isEffective(rule);
        return this._tabSetup(tabId).rules.some((r) => r.id === rule.id);
    },

    /** What a tab's page is told besides its rules, or undefined when that is nothing. */
    _tabPart(tabId, url, setup) {
        const out = {};
        const tab = this.work.tab(tabId) || {};
        const epoch = (tab.epoch || 0) + (this.work.epoch || 0);
        if (epoch) out.epoch = epoch;
        if (tab.kept && Object.keys(tab.kept).length > 0) out.kept = tab.kept;
        if (tab.keepGoing) out.keepGoing = tab.keepGoing;
        if (setup.shaky) out.shaky = tab.replay ? Object.assign({}, setup.shaky, { replay: tab.replay }) : setup.shaky;
        const site = siteOf(url || '');
        const listed = (list) => site !== '' && list.some((host) => Setup.hostMatches(site, host));
        if (this.work.liveEverywhere === true || listed(this.work.live)) out.live = true; // everywhere: the test helper
        if (listed(this.work.ready)) out.ready = true;
        if (listed(this.work.never)) out.never = true;
        if (tab.off === 'once') out.bare = true;
        if (tab.lookers) out.observe = true;
        if (tab.record) out.record = { id: tab.record.id };
        const scenario = setup.scenario;
        const playing = tab.playback || (scenario && scenario.recordingId ? {
            id: scenario.recordingId, name: scenario.name, unrecorded: scenario.unrecorded, live: scenario.keepLive
        } : null);
        const recording = playing && this._recordings.get(playing.id);
        if (recording) out.playback = Object.assign({ live: [], ignore: [], unrecorded: 'real' }, playing, { calls: recording.calls, sockets: recording.sockets, ignore: recording.ignore });
        if (this.settings && this.settings.pageTag === true && (scenario || setup.rules.length > 0 || out.shaky || out.playback)) out.tag = { name: scenario ? scenario.name : '' };
        // Feature 23: a page being checked has the check's setup and no other.
        const check = this._checkPart(tabId);
        if (check) {
            for (const field of ['shaky', 'playback', 'tag', 'bare']) delete out[field];
            Object.assign(out, check);
        }
        return Object.keys(out).length > 0 ? out : undefined;
    },

    /** Code of every setup in use anywhere, less what is still waiting for approval. */
    _codeRules() {
        const lists = [this._base().rules];
        for (const key of Object.keys(this.work.tabs)) lists.push(this._tabSetup(Number(key)).rules);
        return [].concat(...lists);
    },
    _codeAllowed(rule, code) { return this.work.waiting[codeWait(code)] === undefined; },

    // --- Chrome's network rules for single tabs ------------------------------------

    /** The tab shows this address now: another site can mean another environment. */
    _tabMoved(tabId, url) {
        const before = this._tabUrls.get(tabId);
        this._tabUrls.set(tabId, url);
        if (this.work.environments.sites.length > 0 && siteOf(before || '') !== siteOf(url)) return this._syncTabNetwork();
        return undefined;
    },

    async _syncTabNetwork() {
        const wanted = [];
        for (const entries of this._sessionRuleSources.values()) wanted.push(...entries);
        const known = Object.keys(this.work.tabs).map(Number);
        let tabs = known;
        if (this.work.environments.sites.length > 0 && this.isActive) {
            try {
                for (const tab of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })) this._tabUrls.set(tab.id, tab.url);
            } catch (e) { /* the ones already known */ }
            tabs = Array.from(new Set(known.concat(Array.from(this._tabUrls.keys()))));
        }
        const refusedBefore = this.dnrRejected || new Map();
        const compile = (rules) => Dnr.compileSetup(rules.filter((r) => !refusedBefore.has(r.id)));
        const signature = (compiled) => JSON.stringify(compiled.map((c) => c.dnr));
        let base = null;
        for (const tabId of tabs) {
            const compiled = compile(this._tabSetup(tabId).rules);
            if (base === null) base = signature(compile(this._base().rules));
            if (signature(compiled) !== base) wanted.push(...Dnr.tabSessionRules(tabId, compiled));
        }
        if (wanted.length === 0 && !this._hadSessionRules) {
            // Rules of an earlier worker may still be there.
            this._hadSessionRules = true;
        }
        try {
            return await Dnr.syncSessionRules(wanted);
        } catch (error) {
            console.error('SpliceTap: tab network rules could not be updated:', error);
            return [{ id: null, name: null, error: String(error && error.message || error) }];
        }
    },

    // --- Live connections (feature 15) --------------------------------------------

    /**
     * content/live-on.js, registered for exactly the sites where Live
     * connections is on. Chrome drops registered scripts when the extension
     * updates, so this also runs at every start.
     */
    async _syncSocketScript() {
        if (!chrome.scripting || !chrome.scripting.getRegisteredContentScripts) return;
        const id = 'splicetap-live';
        const matches = Array.from(new Set([].concat(...this.work.live.map((host) => {
            const name = host.replace(/:\d+$/, '');
            return /^[\d.]+$|^\[|^localhost$/.test(name) ? [`*://${name}/*`] : [`*://${name}/*`, `*://*.${name}/*`];
        })))).sort();
        try {
            const had = (await chrome.scripting.getRegisteredContentScripts({ ids: [id] }))[0];
            if (matches.length === 0) {
                if (had) await chrome.scripting.unregisterContentScripts({ ids: [id] });
                return;
            }
            if (had && JSON.stringify((had.matches || []).slice().sort()) === JSON.stringify(matches)) return;
            const script = { id, matches, js: ['content/live-on.js'], runAt: 'document_start', allFrames: true, matchOriginAsFallback: true, persistAcrossSessions: true };
            if (had) await chrome.scripting.updateContentScripts([script]);
            else await chrome.scripting.registerContentScripts([script]);
        } catch (error) {
            console.error('SpliceTap: Live connections could not be turned on:', error);
        }
    },

    // --- After a change ----------------------------------------------------------

    /** Something the whole browser uses changed. */
    async _workChanged() {
        this._workRev++;
        this._scheduleEnd();
        await this._prepareScenarioRecordings();
        return this._syncThenBroadcast();
    },

    /** Only this tab's setup changed: only this tab is told. */
    async _tabChanged(tabId) {
        this._workRev++;
        this._scheduleEnd();
        const saved = this.work.saveTabs();
        const refused = await this._syncTabNetwork();
        this._bumpStateVersion();
        this.broadcastToTab(tabId);
        this._tellPages();
        this._syncCodeResponses();
        this.updateTabBadge(tabId);
        await saved;
        return refused.length > 0 ? `Chrome refused ${refused.length === 1 ? 'a network rule' : refused.length + ' network rules'} for this tab: ${refused[0].error}` : undefined;
    },

    /** Take away what `event` ended, and tell whoever used it. */
    async _end(event) {
        if (this._loadError) return;
        if (event.kind === 'used') {
            const rule = this._tabSetup(event.tabId).rules.find((r) => r.id === event.ruleId);
            const had = (this._used1 || []).filter((u) => Date.now() - u.at < JUST_USED_MS);
            if (rule) had.push({ tabId: event.tabId, rule, at: Date.now() });
            this._used1 = had;
        }
        const { off, changed } = this.work.end(event);
        this._scheduleEnd();
        if (!changed && off.length === 0) return;
        this._workRev++;
        if (off.length > 0) {
            await this.storage.setEnabled(off, false);
            await this.reloadRulesPreservingHits();
        }
        await this.work.save(['runs', 'browser']);
        await this.work.saveTabs();
        await this._syncThenBroadcast();
    },

    /** A rule for one use whose call is still under way: its file or your server is asked for after the use. */
    _justUsed(tabId, ruleId) {
        const list = (this._used1 || []).filter((u) => u.tabId === tabId && Date.now() - u.at < JUST_USED_MS).map((u) => u.rule);
        return ruleId === undefined ? list : list.find((r) => r.id === ruleId);
    },

    _scheduleEnd() {
        const at = this.work.nextEnd();
        if (at === this._endsAt) return;
        this._endsAt = at;
        if (this._endTimer) clearTimeout(this._endTimer);
        this._endTimer = null;
        if (chrome.alarms) {
            if (at === null) chrome.alarms.clear(ENDS_ALARM);
            else chrome.alarms.create(ENDS_ALARM, { when: Math.max(at, Date.now() + 1000) });
        }
        // The worker is often awake at that moment, and is then more exact
        // than an alarm (30 s steps).
        if (at !== null && at - Date.now() < 25000) {
            this._endTimer = setTimeout(() => this._end({ kind: 'time' }), Math.max(0, at - Date.now()) + 5);
            if (this._endTimer && this._endTimer.unref) this._endTimer.unref();
        }
    },

    _touch() {
        if (!Array.isArray(this.rules) || this.rules.length === 0) return; // nothing that could be left on
        const now = Date.now();
        if (now - (this.work.touched || 0) < 60 * 60 * 1000) return;
        this.work.touched = now;
        // Not together with the change itself, and not after a reset.
        if (this._touchTimer) return;
        this._touchTimer = setTimeout(() => {
            this._touchTimer = null;
            if (this.work.touched) this.work.save(['touched']).catch(() => undefined);
        }, 1000);
        if (this._touchTimer && this._touchTimer.unref) this._touchTimer.unref();
    },

    // --- Rules ---------------------------------------------------------------------

    /** Change the stored rules in one write; `change` gets the stored list and returns the new one. */
    async _changeRules(change, extraGroups) {
        let rejected = [];
        const result = await this.storage.replaceRules(async (stored) => {
            const prepared = await this._prepareBulkRules(await change(stored), stored);
            rejected = prepared.rejected;
            return prepared.rules;
        }, extraGroups);
        if (!result || !result.success) return { success: false, error: (result && result.error) || 'Failed to save rules' };
        await this.reloadRulesPreservingHits();
        this._workRev++;
        const dnrWarning = await this._syncThenBroadcast();
        return { success: true, rejected: rejected.length > 0 ? rejected : undefined, dnrWarning };
    },

    /**
     * Feature 34: an answer over 256 KB moves to the body store, unless it is
     * to be "Ready for calls that cannot wait". One already stored inside its
     * rule (0.1.0) keeps working from there.
     */
    async _moveBigAnswers(rule) {
        const stored = this._ruleById(rule.id);
        // The text a mock serves: as written, else its JSON.
        const textOf = (r) => {
            if (!isObject(r) || (r.mode !== undefined && r.mode !== 'static')) return '';
            if (typeof r.bodyText === 'string') return r.bodyText;
            if (typeof r.body === 'string') return r.body;
            return r.body === undefined || r.body === null ? '' : JSON.stringify(r.body);
        };
        const move = async (response, before) => {
            const text = textOf(response);
            if (text.length <= INLINE_MAX) return response;
            if (response.ready === true || (response.ready === undefined && textOf(before).length > INLINE_MAX)) {
                return Object.assign({}, response, { ready: true });
            }
            const { id, size } = await this.bodies.put(text);
            const next = Object.assign({}, response, { file: { id, size, name: 'answer', text: true } });
            delete next.bodyText;
            delete next.body;
            delete next.ready;
            return next;
        };
        if ((rule.type || 'mock') !== 'mock' || !isObject(rule.response)) return rule;
        const response = await move(rule.response, stored && stored.response);
        if (Array.isArray(response.variants)) {
            const variants = [];
            for (const variant of response.variants) {
                const old = stored && stored.response && (stored.response.variants || []).find((v) => v && v.id === variant.id);
                variants.push(await move(variant, old));
            }
            response.variants = variants;
        }
        return Object.assign({}, rule, { response });
    },

    // --- Messages from SpliceTap's pages ------------------------------------------

    /** Undefined when the message is not one of these. */
    async _workMessage(request, sender) {
        const handler = Object.prototype.hasOwnProperty.call(PAGE_MESSAGES, request.type) ? PAGE_MESSAGES[request.type] : null;
        if (!handler) return undefined;
        if (isTab(request.tabId) && !this._tabUrls.has(request.tabId) && chrome.tabs.get) {
            try {
                this._tabUrls.set(request.tabId, (await chrome.tabs.get(request.tabId)).url);
            } catch (e) { /* closed */ }
        }
        const answer = await handler.call(this, request, sender);
        if (answer && answer.error) return Object.assign({ success: false }, answer);
        return Object.assign({ success: true }, answer);
    },

    /** Everything a page needs to show one tab. */
    async _tabView(tabId) {
        const tab = this.work.tab(tabId) || {};
        const url = this._tabUrls.get(tabId) || tab.url || '';
        const setup = this._tabSetup(tabId, url);
        const site = siteOf(url);
        const totals = Object.values(tab.totals || {}).reduce((sum, n) => sum + n, 0);
        const left = site !== '' && this.work.never.some((host) => Setup.hostMatches(site, host));
        // Feature 14: the old switch for every site is shaky network too.
        const shaky = setup.shaky || (this.isActive && !left ? globalThis.SpliceTapTabPlan.shakyFromSettings(this.settings) : null);
        const [could, seen] = Object.values(tab.shakable || {}).reduce((sum, [c, all]) => [sum[0] + c, sum[1] + all], [0, 0]);
        return {
            tabId, url, site,
            active: this.isActive,
            acts: setup.acts,
            left,
            bare: tab.off === 'once',
            needsReload: tab.needsReload === true,
            scenario: setup.scenario ? { id: setup.scenario.id, name: setup.scenario.name, here: tab.scenario !== undefined, endsAt: tab.scenarioEndsAt } : null,
            follows: tab.scenario === undefined,
            environment: setup.environment,
            shaky: shaky && Object.assign({}, shaky, seen > 0 ? { could, seen } : null),
            changes: setup.changes,
            problems: setup.problems,
            now: tab.now || [],
            inherit: tab.inherit === true,
            worker: tab.worker === true,
            changed: tab.changed || 0,
            kinds: tab.kinds || {},
            total: Math.max(totals, tab.changed || 0),
            paused: tab.paused || [],
            coverage: tab.coverage || null,
            record: tab.record || null,
            playback: tab.playback || (setup.scenario && setup.scenario.recordingId ? { id: setup.scenario.recordingId } : null),
            live: site !== '' && this.work.live.some((host) => Setup.hostMatches(site, host)),
            ready: site !== '' && this.work.ready.some((host) => Setup.hostMatches(site, host)),
            acting: setup.rules.map((r) => ({ id: r.id, now: r.now === true, answer: r.answerName, endsAt: r.endsAt, once: r.once === true })),
            switches: tab.enabled || {},
            answers: tab.answers || {},
            // Header and query rules act unseen unless the network log is on.
            network: setup.rules.some((r) => Dnr.isDnrRule(r)),
            networkLog: !!(chrome.webRequest && this.settings && this.settings.observeNetworkRules === true)
        };
    },

    /** Ask every frame how many calls it has made, and wait a moment for the answers. */
    async _askTotals(tabId) {
        try {
            await Promise.race([
                // Each frame tells by a message of its own; the first answer
                // only says that they are on their way.
                chrome.tabs.sendMessage(tabId, { type: 'howMany' }).then(() => new Promise((resolve) => setTimeout(resolve, 40))),
                new Promise((resolve) => setTimeout(resolve, 250))
            ]);
        } catch (e) { /* no relay there */ }
    },

    // --- Messages from a tab -----------------------------------------------------------

    async _tabMessage(request, sender) {
        const tabId = sender && sender.tab && sender.tab.id;
        if (!isTab(tabId)) return { success: false };
        const url = sender.tab.url || this._tabUrls.get(tabId) || sender.url || '';
        if (request.type === 'tabEvents') return this._tabEvents(tabId, sender, request.events);
        if (request.type === 'checkEvents') return this._checkEvents(tabId, sender, request);
        if (request.type === 'recordCall') return this._recordCall(tabId, request);
        if (request.type === 'bodyPiece') return this._bodyPiece(tabId, url, request);
        return this._linkFetch(tabId, url, sender, request);
    },

    async _tabEvents(tabId, sender, events) {
        if (!Array.isArray(events)) return { success: false };
        const tab = this.work.tab(tabId, true);
        let badge = false;
        for (const event of events.slice(0, 200)) {
            if (!isObject(event)) continue;
            const ruleId = typeof event.ruleId === 'string' && event.ruleId.length <= 256 ? event.ruleId : null;
            if (event.kind === 'used' && ruleId) {
                await this._end({ kind: 'used', ruleId, tabId });
                this._guideUsed(tabId, ruleId);
            } else if (event.kind === 'counters' && ruleId && isObject(event.state) && this._tabSetup(tabId).rules.some((r) => r.id === ruleId)) {
                const { i, n, since, seen, end } = event.state;
                if (!Number.isInteger(i) || !Number.isInteger(n) || i < 0 || i > 100 || n < 0) continue;
                tab.kept = tab.kept || {};
                tab.kept[ruleId] = {
                    key: Number(event.key) >>> 0,
                    state: { i, n, since: Number(since) || 0, seen: seen === true, end: ['stay', 'real', 'next'].includes(end) ? end : '' }
                };
            } else if (event.kind === 'paused' && ruleId) {
                tab.paused = Array.from(new Set((tab.paused || []).concat(ruleId))).slice(0, 100);
                badge = true;
            } else if (event.kind === 'worker') {
                tab.worker = true;
            } else if (event.kind === 'reload') {
                tab.needsReload = true;
            } else if (event.kind === 'coverage' && Number.isInteger(event.used) && Number.isInteger(event.total)) {
                tab.coverage = {
                    used: event.used, total: event.total,
                    missed: (Array.isArray(event.missed) ? event.missed : []).slice(0, 200).map((m) => ({
                        method: String(m && m.method).slice(0, 16), url: String(m && m.url).slice(0, 2048), near: m && typeof m.near === 'string' ? m.near.slice(0, 2048) : null,
                        fields: this._bodyDiffers(tabId, m)
                    }))
                };
            } else if (event.kind === 'total' && Number.isInteger(event.n) && event.n >= 0) {
                tab.totals = tab.totals || {};
                tab.totals[String(sender.frameId || 0)] = event.n;
            } else if (event.kind === 'shakable' && Number.isInteger(event.could) && Number.isInteger(event.all) && event.could >= 0 && event.all >= event.could) {
                tab.shakable = tab.shakable || {};
                tab.shakable[String(sender.frameId || 0)] = [event.could, event.all];
            } else if (event.kind === 'shaken' && Number.isInteger(event.n) && event.n >= 0 && event.n < LIMITS.SHAKEN_KEPT) {
                tab.shaken = tab.shaken || [];
                tab.shaken[event.n] = typeof event.fault === 'string' ? event.fault.slice(0, 32) : null;
            }
        }
        this._saveTabsSoon();
        if (badge) this.updateTabBadge(tabId);
        return { success: true };
    },

    _saveTabsSoon() {
        if (this._tabSaveTimer) return;
        this._tabSaveTimer = setTimeout(() => {
            this._tabSaveTimer = null;
            this.work.saveTabs();
        }, 250);
        if (this._tabSaveTimer && this._tabSaveTimer.unref) this._tabSaveTimer.unref();
    },

    /** Feature 16: part of a file, for a tab one of whose answers uses it. */
    async _bodyPiece(tabId, url, request) {
        const setup = this._tabSetup(tabId, url);
        const allowed = bodiesOf(setup.rules.concat(this._justUsed(tabId)).map((r) => r.response));
        const part = this._tabPart(tabId, url, setup);
        if (part && part.playback) bodiesOf(part.playback.calls, allowed);
        if (part && part.check) bodiesOf(part.check, allowed);
        if (typeof request.id !== 'string' || !allowed.has(request.id)) return { success: false, error: 'No such file here' };
        const from = Number.isInteger(request.from) && request.from >= 0 ? request.from : 0;
        const piece = await this.bodies.piece(request.id, from, PIECE);
        return piece ? Object.assign({ success: true }, piece) : { success: false, error: 'The file is missing' };
    },

    /**
     * Feature 30: a page's call, made by this worker to the one address the
     * person mapped. The page never says where: the rule does, and the rule
     * must be acting in this tab and match the call the relay says it saw, for
     * the frame Chrome says it came from.
     */
    async _linkFetch(tabId, url, sender, request) {
        const setup = this._tabSetup(tabId, url);
        const rule = setup.rules.find((r) => r.id === request.ruleId) || this._justUsed(tabId, request.ruleId);
        if (!rule || rule.type !== 'redirect' || !rule.redirect || rule.redirect.via !== 'splicetap') return { success: false, error: 'This link to your server is not on' };
        if (!isObject(rule.match) || !Array.isArray(rule.match.pageDomains) || rule.match.pageDomains.length === 0) return { success: false, error: 'The rule does not say which sites may use your server' };
        if (this.work.waiting[linkWait(rule.redirect.destination)] !== undefined) return { success: false, error: 'This address came in a file and is not approved yet' };
        const method = String(request.method || 'GET').toUpperCase();
        const headers = {};
        for (const [name, value] of Object.entries(isObject(request.headers) ? request.headers : {}).slice(0, 100)) {
            if (typeof value === 'string' && !LINK_HEADERS_DROPPED.test(name)) headers[name] = value;
        }
        let pageHost = '';
        try {
            pageHost = new URL(sender.url || sender.origin || url).hostname;
        } catch (e) { /* an opaque frame: no page host */ }
        const matched = Matcher.findMatchingRule([Object.assign({}, rule, { match: Object.assign({}, rule.match, { callFilter: undefined }) })], {
            url: String(request.url || ''), method, headers: isObject(request.headers) ? request.headers : {}, pageHost, resourceType: 'fetch-xhr',
            bodyText: typeof request.text === 'string' ? request.text : undefined
        });
        if (!matched) return { success: false, error: 'This call does not match the link' };
        const to = linkTarget(rule.redirect, request.url);
        if (!to) return { success: false, error: 'The address of your server cannot be used' };
        let body;
        if (typeof request.body === 'string' && method !== 'GET' && method !== 'HEAD') {
            body = fromBase64(request.body);
            if (body.length > UPLOAD_MAX) return { success: false, error: 'The request is larger than 10 MB' };
        }
        return this._askServer(to, { method, headers, body });
    },

    async _askServer(to, init) {
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), LINK_FIRST_BYTE_MS);
        const started = Date.now();
        try {
            const response = await fetch(to, Object.assign({
                // Only the mapped address is contacted: a redirect is not followed.
                redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: stop.signal
            }, init));
            clearTimeout(timer);
            if (response.type === 'opaqueredirect') {
                return { success: false, to, error: 'Your server answered with a redirect. SpliceTap contacts only the address you mapped, so call the final address, or add the missing path.' };
            }
            const bytes = bytesOf(await response.arrayBuffer());
            if (bytes.length > FILE_MAX) return { success: false, to, error: 'The answer of your server is larger than 25 MB' };
            const headers = {};
            response.headers.forEach((value, name) => { if (!LINK_ANSWER_DROPPED.test(name)) headers[name] = value; });
            return { success: true, to, status: response.status, statusText: response.statusText, headers, base64: toBase64(bytes), ms: Date.now() - started };
        } catch (error) {
            const slow = stop.signal.aborted;
            return { success: false, to, slow, error: slow ? 'Your server did not answer within 30 seconds' : serverError(to, error) };
        } finally {
            clearTimeout(timer);
        }
    },

    // --- Toolbar ------------------------------------------------------------------------

    /** Feature 25: how many calls on this tab were not real, and why. */
    async updateTabBadge(tabId) {
        if (!isTab(tabId) || !chrome.action) return;
        const tab = this.work.tab(tabId) || {};
        const setup = this.isActive ? this._tabSetup(tabId) : null;
        let text = null;
        let color = '#1e63f5';
        if (this.isActive && !(this.settings && ((this.settings.chaosMode && this.settings.chaosMode.enabled) || this.settings.captureArmed))) {
            const kinds = tab.kinds || {};
            const count = tab.changed || 0;
            if (count > 0) text = (kinds.shaky ? '~' : kinds.recording ? '>' : setup.scenario ? '*' : '') + (count > 999 ? '999' : String(count));
            if ((tab.paused || []).length > 0) text = '!';
            if (kinds.shaky) color = '#b45309';
            if (text === '!') color = '#b91c1c';
        }
        try {
            await chrome.action.setBadgeText({ tabId, text: text === null ? undefined : text });
            if (text) await chrome.action.setBadgeBackgroundColor({ tabId, color });
        } catch (e) { /* the tab is gone */ }
    },

    /** One more changed call on a tab. */
    _countChanged(tabId, kind) {
        if (!isTab(tabId)) return;
        const tab = this.work.tab(tabId, true);
        tab.changed = (tab.changed || 0) + 1;
        if (kind) {
            tab.kinds = tab.kinds || {};
            tab.kinds[kind] = (tab.kinds[kind] || 0) + 1;
        }
        this._saveTabsSoon();
        if (this._badgeTimers && this._badgeTimers.has(tabId)) return;
        this._badgeTimers = this._badgeTimers || new Set();
        this._badgeTimers.add(tabId);
        const timer = setTimeout(() => { this._badgeTimers.delete(tabId); this.updateTabBadge(tabId); }, 100);
        if (timer && timer.unref) timer.unref();
    },

    // --- Recordings a setup plays (feature 4) ---------------------------------------------

    async _recording(id) {
        if (this._recordings.has(id)) return this._recordings.get(id);
        let found = null;
        try {
            found = await this.bodies.load('recordings', id);
        } catch (e) { /* damaged store: nothing to play */ }
        if (!found) return null;
        const TabPlan = globalThis.SpliceTapTabPlan;
        const prepared = {
            id, name: found.name,
            calls: found.calls.filter((c) => c.response).map((c) => ({
                key: TabPlan.callKey(c.method, c.url, c.requestBody, found.ignore), path: TabPlan.pathKey(c.method, c.url),
                method: c.method, url: c.url, response: c.response
            })),
            sockets: (found.sockets || []).filter((s) => s.items.length > 0).map((s) => ({ url: s.url, items: s.items })),
            ignore: found.ignore || [],
            bodies: found.calls.filter((c) => c.requestBody).map((c) => ({ path: TabPlan.pathKey(c.method, c.url), fields: TabPlan.bodyFields(c.requestBody) }))
        };
        this._recordings.set(id, prepared);
        return prepared;
    },

    /** The body fields in which a call that was not recorded differs from the recorded one nearest to it. */
    _bodyDiffers(tabId, missed) {
        if (!isObject(missed) || !isObject(missed.fields)) return [];
        const playing = (this._tabPart(tabId, this._tabUrls.get(tabId) || '', this._tabSetup(tabId)) || {}).playback;
        const recording = playing && this._recordings.get(playing.id);
        if (!recording) return [];
        const path = globalThis.SpliceTapTabPlan.pathKey(missed.method, missed.url);
        const mine = missed.fields;
        const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
        const lists = recording.bodies.filter((b) => b.path === path)
            .map((b) => Array.from(new Set(Object.keys(b.fields).concat(Object.keys(mine)))).filter((k) => !has(mine, k) || !has(b.fields, k) || mine[k] !== b.fields[k]));
        return lists.sort((a, b) => a.length - b.length).slice(0, 1).flat().slice(0, 5).map((k) => k.slice(0, 100));
    },

    async _prepareScenarioRecordings() {
        const ids = new Set();
        const using = [this.work.browser.scenario].concat(Object.values(this.work.tabs).map((t) => t.scenario));
        for (const scenario of this.work.scenarios) if (scenario.recordingId && using.includes(scenario.id)) ids.add(scenario.recordingId);
        for (const tab of Object.values(this.work.tabs)) if (tab.playback) ids.add(tab.playback.id);
        for (const id of ids) await this._recording(id);
        for (const id of Array.from(this._recordings.keys())) if (!ids.has(id)) this._recordings.delete(id);
    }
};

function serverError(to, error) {
    const https = to.startsWith('https:');
    const local = /^https?:\/\/(?:localhost|127\.|\[::1\]|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(to);
    const version = Number((/Chrome\/(\d+)/.exec(globalThis.navigator && globalThis.navigator.userAgent) || [])[1]);
    if (local && (version === 142 || version === 143)) return 'Your server could not be reached. Chrome 142 and 143 can stop extensions from reaching this computer: update Chrome to 144 or later.';
    return https
        ? 'Your server could not be reached: it is not running, or its certificate is not trusted. Open the address in a tab to see which.'
        : 'Your server refused the connection: nothing is running at this address.';
}

const needTab = (request) => (isTab(request.tabId) ? null : { error: 'Which tab?' });

/** type -> handler(request) with `this` the background. Returns fields for the answer, or { error }. */
export const PAGE_MESSAGES = {
    getWork() {
        const { scenarios, environments, browser, runs, never, live, ready, packs, watches, waiting, templates, touched, used, ignored } = this.work;
        const acts = this.isActive && (this.rules || []).some((r) => this._isEffective(r));
        return {
            work: { scenarios, environments, browser, runs, never, live, ready, packs, watches, templates, used, ignored, waiting: Object.keys(waiting) },
            askKeep: acts && touched > 0 && Date.now() - touched > KEEP_ASK_MS
        };
    },

    async getTab(request) {
        const bad = needTab(request);
        if (bad) return bad;
        if (request.count !== false) await this._askTotals(request.tabId);
        return { tab: await this._tabView(request.tabId) };
    },

    /** "Rules have been on for three days": keep them on, or pause everything. */
    async answerKeep(request) {
        this.work.touched = Date.now();
        await this.work.save(['touched']);
        if (request.keep !== false) return {};
        this.isActive = false;
        await this.storage.saveActiveState(false);
        return { dnrWarning: await this._syncThenBroadcast() };
    },

    // Feature 19.
    async saveScenario(request) {
        const { scenario, error } = this.work.saveScenario(request.scenario);
        if (error) return { error };
        await this.work.save(['scenarios']);
        return { scenario, dnrWarning: await this._workChanged() };
    },
    async deleteScenario(request) {
        const gone = this.work.scenarios.find((s) => s.id === request.id);
        if (!gone) return { error: 'That scenario no longer exists' };
        this.work.deleteScenario(request.id);
        await this.work.save(['scenarios', 'browser']);
        await this.work.saveTabs();
        return { scenario: gone, dnrWarning: await this._workChanged() };
    },
    async useScenario(request) {
        const here = isTab(request.tabId);
        const { error } = this.work.useScenario(request.id === undefined ? null : request.id, here ? request.tabId : undefined, request.until);
        if (error) return { error };
        await this._prepareScenarioRecordings();
        if (here) return { dnrWarning: await this._tabChanged(request.tabId) };
        await this.work.save(['browser']);
        await this.work.saveTabs();
        return { dnrWarning: await this._workChanged() };
    },
    async followBrowser(request) {
        const bad = needTab(request);
        if (bad) return bad;
        this.work.followBrowser(request.tabId);
        return { dnrWarning: await this._tabChanged(request.tabId) };
    },
    /** The next scenario in the list; after the last, none. */
    async nextScenario(request) {
        const tab = isTab(request.tabId) ? this.work.tab(request.tabId) : null;
        const here = !!tab && tab.scenario !== undefined;
        const now = here ? tab.scenario : this.work.browser.scenario;
        const at = this.work.scenarios.findIndex((s) => s.id === now);
        const next = this.work.scenarios[at + 1] || null;
        const answer = await PAGE_MESSAGES.useScenario.call(this, { id: next ? next.id : null, tabId: here ? request.tabId : undefined });
        return Object.assign({ scenario: next }, answer);
    },
    async scenarioFromNow(request) {
        const tab = (isTab(request.tabId) && this.work.tab(request.tabId)) || {};
        const made = Setup.scenarioFromNow(this._tabSetup(request.tabId), tab, this.rules, request.name || 'Scenario', generateId('sc'));
        return PAGE_MESSAGES.saveScenario.call(this, { scenario: made });
    },
    /** "1 change: Save to scenario, Undo". */
    async saveTabChanges(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const tab = this.work.tab(request.tabId) || {};
        const scenario = this._tabSetup(request.tabId).scenario;
        if (!scenario) return { error: 'No scenario is on in this tab' };
        const saved = this.work.saveScenario(Setup.saveChanges(scenario, tab, this.rules));
        if (saved.error) return saved;
        delete tab.enabled;
        delete tab.answers;
        await this.work.save(['scenarios']);
        await this.work.saveTabs();
        return { scenario: saved.scenario, before: scenario, dnrWarning: await this._workChanged() };
    },
    async undoTabChanges(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const tab = this.work.tab(request.tabId, true);
        delete tab.enabled;
        delete tab.answers;
        return { dnrWarning: await this._tabChanged(request.tabId) };
    },
    /** With a scenario on, a rule's switch is a change just for now in this tab. */
    async tabSwitch(request) {
        const bad = needTab(request);
        if (bad) return bad;
        if (!this._ruleById(request.ruleId)) return { error: 'Rule not found' };
        const setup = this._tabSetup(request.tabId);
        if (!setup.scenario) return { error: 'No scenario is on in this tab' };
        const tab = this.work.tab(request.tabId, true);
        tab.enabled = Object.assign({}, tab.enabled, { [request.ruleId]: request.enabled === true });
        return { dnrWarning: await this._tabChanged(request.tabId) };
    },
    /** Another answer of a rule (feature 9): in this tab while a scenario is on, else in the rule itself. */
    async useAnswer(request) {
        const rule = this._ruleById(request.ruleId);
        if (!rule || !rule.response || !Array.isArray(rule.response.variants)) return { error: 'Rule not found' };
        const inOrder = request.answer === 'steps';
        const variant = rule.response.variants.find((v) => v && v.id === request.answer);
        if (!variant && !(inOrder && rule.response.steps)) return { error: 'That answer no longer exists' };
        const scenario = isTab(request.tabId) ? this._tabSetup(request.tabId).scenario : null;
        if (scenario || (isTab(request.tabId) && request.here === true)) {
            const tab = this.work.tab(request.tabId, true);
            tab.answers = Object.assign({}, tab.answers, { [rule.id]: request.answer });
            return { here: true, dnrWarning: await this._tabChanged(request.tabId) };
        }
        const saved = await this._saveRule(Object.assign({}, rule, { response: withActive(rule.response, variant) }));
        return saved.success ? { rule: saved.rule, dnrWarning: saved.dnrWarning } : { error: saved.error };
    },
    /** Every counter of a tab goes back to zero. */
    async startAgain(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const tab = this.work.tab(request.tabId, true);
        tab.epoch = (tab.epoch || 0) + 1;
        delete tab.kept;
        return { dnrWarning: await this._tabChanged(request.tabId) };
    },

    // Feature 18.
    async saveEnvironments(request) {
        const errors = environmentErrors(request.environments);
        if (errors.length > 0) return { error: errors.join('. ') };
        const { names, values, sites } = request.environments;
        this.work.environments = { names, values, sites: sites || [] };
        if (!names.includes(this.work.browser.environment)) this.work.browser.environment = null;
        await this.work.save(['environments', 'browser']);
        return { dnrWarning: await this._workChanged() };
    },
    async useEnvironment(request) {
        const name = request.name || null;
        if (name !== null && !this.work.environments.names.includes(name)) return { error: 'That environment no longer exists' };
        if (isTab(request.tabId)) {
            const tab = this.work.tab(request.tabId, true);
            if (name) tab.environment = name;
            else delete tab.environment;
            return { dnrWarning: await this._tabChanged(request.tabId) };
        }
        this.work.browser.environment = name;
        await this.work.save(['browser']);
        return { dnrWarning: await this._workChanged() };
    },

    // Feature 8.
    async addNow(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const rule = Object.assign({ name: 'Just for now' }, request.rule, { enabled: true });
        if (!rule.id) rule.id = generateId('now');
        const checked = await this.validateRule(rule);
        if (!checked.passed) return { error: checked.results.map((r) => r.message).join('; ') };
        const added = this.work.addNow(request.tabId, await this._moveBigAnswers(rule), request.until);
        if (added.error) return added;
        return { rule: added.rule, dnrWarning: await this._tabChanged(request.tabId) };
    },
    async undoNow(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const rule = this.work.removeNow(request.tabId, request.id);
        return rule ? { rule, dnrWarning: await this._tabChanged(request.tabId) } : { error: 'That change has already ended' };
    },
    /** Keep as a rule: at the top of the list, so it goes on winning. */
    async keepNow(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const found = this.work.removeNow(request.tabId, request.id);
        if (!found) return { error: 'That change has already ended' };
        const rule = Object.assign({}, found, { id: generateId('rule'), name: request.name || found.name });
        for (const field of ['endsAt', 'once', 'until', 'now']) delete rule[field];
        const result = await this._changeRules((stored) => [rule].concat(stored));
        if (!result.success || result.rejected) {
            this.work.addNow(request.tabId, found, found.until);
            return { error: result.error || result.rejected[0].errors.join('; ') };
        }
        await this.work.saveTabs();
        return { rule: this._ruleById(rule.id), dnrWarning: result.dnrWarning };
    },
    /** How long a saved rule stays on, and where. */
    async limitRule(request) {
        const rule = this._ruleById(request.ruleId);
        if (!rule) return { error: 'Rule not found' };
        const until = request.until || null;
        if (until && Dnr.isDnrRule(rule) && (until === 'next' || until.kind === 'next')) return { error: '"Next use only" needs a rule handled in the page, because Chrome does not say when it has applied one of its own' };
        this.work.limitRule(rule.id, until, request.tabId);
        await this.work.save(['runs']);
        return { dnrWarning: await this._workChanged() };
    },
    async setInherit(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const tab = this.work.tab(request.tabId, true);
        if (request.on === true) tab.inherit = true;
        else delete tab.inherit;
        await this.work.saveTabs();
        return {};
    },

    // Feature 14.
    async setShaky(request) {
        const where = request.where;
        if (!['tab', 'site', 'pattern', 'all'].includes(where)) return { error: 'Shaky network needs a place: this tab, this site, a pattern or every site' };
        const settings = request.settings || null;
        if (settings) {
            const percent = Number(settings.percent);
            if (!(percent > 0 && percent <= 100)) return { error: 'Say how often: 1 to 100 percent' };
            if (where === 'pattern' && !settings.pattern) return { error: 'Which calls? Give a pattern' };
        }
        if (where === 'tab') {
            const bad = needTab(request);
            if (bad) return bad;
            const tab = this.work.tab(request.tabId, true);
            delete tab.replay;
            if (settings && Array.isArray(request.replay)) tab.replay = request.replay.slice(0, LIMITS.SHAKEN_KEPT);
            const shaky = this.work.setShaky(where, settings, request.tabId);
            tab.epoch = (tab.epoch || 0) + 1;
            return { shaky, dnrWarning: await this._tabChanged(request.tabId) };
        }
        const site = request.site || (isTab(request.tabId) ? siteOf(this._tabUrls.get(request.tabId) || '') : '');
        if (where === 'site' && !site) return { error: 'This page is not on a site' };
        const shaky = this.work.setShaky(where, settings, undefined, site);
        await this.work.save(['browser']);
        // The old every-site switch, once narrowed or switched off, is gone.
        if (this.settings.chaosMode && this.settings.chaosMode.enabled) {
            this.settings = Object.assign({}, this.settings, { chaosMode: Object.assign({}, this.settings.chaosMode, { enabled: false }) });
            await this.storage.saveSettings(this.settings);
        }
        return { shaky, dnrWarning: await this._workChanged() };
    },
    /** What shaky network decided on this page, for "replay exactly". */
    getShaken(request) {
        const tab = (isTab(request.tabId) && this.work.tab(request.tabId)) || {};
        return { shaken: Array.from(tab.shaken || [], (f) => f || null) };
    },

    // Feature 35.
    async reloadWithout(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const tab = this.work.tab(request.tabId, true);
        tab.off = 'once';
        tab.bareLoads = 0;
        await this._tabChanged(request.tabId);
        let marked = false;
        try {
            const answer = await chrome.tabs.sendMessage(request.tabId, { type: 'bareNext' }, { frameId: 0 });
            marked = !!(answer && answer.success);
        } catch (e) { /* no relay in this page */ }
        await chrome.tabs.reload(request.tabId, { bypassCache: false });
        return { marked };
    },
    async setNever(request) {
        const host = siteOf(String(request.site || '').includes('://') ? request.site : 'https://' + request.site);
        if (!host) return { error: 'That is not a site' };
        this.work.never = this.work.never.filter((h) => h !== host);
        if (request.on === true) this.work.never.push(host);
        await this.work.save(['never']);
        return { never: this.work.never, dnrWarning: await this._workChanged() };
    },
    /** Feature 26, "Always ignore": a path that differs and is no news. */
    async ignoreDifference(request) {
        const key = String(request.key || '').slice(0, 2000);
        const path = String(request.path || '').slice(0, 500);
        if (!key || !path) return { error: 'Nothing to ignore' };
        const had = Object.prototype.hasOwnProperty.call(this.work.ignored, key) ? this.work.ignored[key] : [];
        const next = had.filter((p) => p !== path).concat(request.on === false ? [] : path).slice(-200);
        const all = Object.entries(this.work.ignored).filter(([k]) => k !== key).slice(-499);
        this.work.ignored = Object.fromEntries(next.length > 0 ? all.concat([[key, next]]) : all);
        await this.work.save(['ignored']);
        return { ignored: next };
    },
    async keepGoing(request) {
        const bad = needTab(request);
        if (bad) return bad;
        const tab = this.work.tab(request.tabId, true);
        tab.keepGoing = Array.from(new Set((tab.keepGoing || []).concat(tab.paused || [])));
        delete tab.paused;
        return { dnrWarning: await this._tabChanged(request.tabId) };
    },

    /** Live connections (15) and "keep the last 50 calls ready" (27), per site. */
    async setSite(request, sender) {
        if (request.list !== 'live' && request.list !== 'ready') return { error: 'Unknown setting' };
        const host = siteOf(String(request.site || '').includes('://') ? request.site : 'https://' + request.site);
        if (!host) return { error: 'That is not a site' };
        this.work[request.list] = this.work[request.list].filter((h) => h !== host);
        if (request.on === true) this.work[request.list].push(host);
        await this.work.save([request.list]);
        const { [FOR_NOW]: held = {} } = await chrome.storage.session.get(FOR_NOW);
        // Only while the page that asked is open: a closing page cannot be relied on to say so.
        if (request.on === true && request.whileOpen === true && sender && sender.tab) held[sender.tab.id] = host;
        else for (const [id, h] of Object.entries(held)) if (h === host) delete held[id];
        await chrome.storage.session.set({ [FOR_NOW]: held });
        if (request.list === 'live') await this._syncSocketScript();
        return { sites: this.work[request.list], dnrWarning: await this._workChanged() };
    },

    // Feature 5: "Save as my template".
    async saveTemplate(request) {
        const t = request.template;
        if (!isObject(t) || typeof t.name !== 'string' || !t.name.trim() || !isObject(t.rule)) return { error: 'A template needs a name and a rule' };
        const id = t.id || generateId('tpl');
        const rule = Object.assign({}, t.rule);
        for (const field of ['id', 'dnrRuleId', 'groupId', 'packId', 'hitCount', 'created', 'lastModified', 'contentModified', 'enabled']) delete rule[field];
        this.work.templates = this.work.templates.filter((x) => x.id !== id).concat({ id, name: t.name.trim().slice(0, 100), rule }).slice(-100);
        await this.work.save(['templates']);
        return { templates: this.work.templates };
    },
    async deleteTemplate(request) {
        this.work.templates = this.work.templates.filter((x) => x.id !== request.id);
        await this.work.save(['templates']);
        return { templates: this.work.templates };
    },

    // Feature 24.
    async saveWatch(request) {
        const w = request.watch;
        if (!isObject(w) || typeof w.name !== 'string' || !isObject(w.match) || !Array.isArray(w.checks) || w.checks.length === 0) return { error: 'A watch needs a name, the calls it is for and one check' };
        const watch = Object.assign({}, w, { id: w.id || generateId('w') });
        const at = this.work.watches.findIndex((x) => x.id === watch.id);
        if (at === -1) this.work.watches.push(watch);
        else this.work.watches[at] = watch;
        await this.work.save(['watches']);
        return { watch };
    },
    async deleteWatch(request) {
        this.work.watches = this.work.watches.filter((w) => w.id !== request.id);
        await this.work.save(['watches']);
        return {};
    },

    // Feature 16: files, from a page of ours, as text in pieces.
    async putBody(request) {
        if (typeof request.base64 !== 'string') return { error: 'No file' };
        this._uploads = this._uploads || new Map();
        const key = String(request.upload || 'one');
        const parts = this._uploads.get(key) || [];
        parts.push(fromBase64(request.base64));
        this._uploads.set(key, parts);
        const size = parts.reduce((sum, p) => sum + p.length, 0);
        if (size > FILE_MAX) {
            this._uploads.delete(key);
            return { error: 'The file is larger than 25 MB' };
        }
        if (request.more === true) return { size };
        this._uploads.delete(key);
        const whole = new Uint8Array(size);
        let at = 0;
        for (const part of parts) { whole.set(part, at); at += part.length; }
        return { body: await this.bodies.put(whole) };
    },
    async getBody(request) {
        const piece = await this.bodies.piece(String(request.id), Number.isInteger(request.from) ? request.from : 0, PIECE);
        return piece || { error: 'The file is missing' };
    },

    /** Feature 30's Test button: only ever the address the person typed there. */
    async testLink(request) {
        const to = linkTarget({ destination: request.destination, addPath: request.addPath }, 'https://x.test/');
        if (!to) return { error: 'Give an address like http://localhost:3000' };
        const result = await this._askServer(to, { method: 'GET', headers: {} });
        const redirected = !result.success && /redirect/.test(result.error || '');
        return {
            to, reached: result.success || redirected, status: result.status || null, ms: result.ms || null,
            message: result.success || redirected ? (result.ms > 3000 ? `Reached, but slow: ${(result.ms / 1000).toFixed(1)} s` : 'Reached') : result.error
        };
    }
};

Object.assign(workspaceMethods, recorderMethods, libraryMethods, sweepMethods, panelMethods, bulkMethods, { _bodiesOf: (value) => bodiesOf(value) });
Object.assign(PAGE_MESSAGES, RECORDER_MESSAGES, LIBRARY_MESSAGES, SWEEP_MESSAGES, EXPLAIN_MESSAGES, PANEL_MESSAGES, BULK_MESSAGES);

/** A rule's response with this one of its answers in use: the fields 0.1.0 reads repeat it. */
export function withActive(response, variant) {
    const next = { variants: response.variants };
    if (!variant) return Object.assign({}, response, { variants: response.variants });
    for (const [key, value] of Object.entries(variant)) if (key !== 'id' && key !== 'name') next[key] = value;
    next.active = variant.id;
    return next;
}
