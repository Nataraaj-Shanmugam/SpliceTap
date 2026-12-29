/**
 * SpliceTap workspace: everything about "which setup acts where" that is not
 * the rule list itself (features 8, 9, 18, 19, 25, 35).
 *
 *   for good, chrome.storage.local    scenarios, environments, watches, the
 *                                     browser's choices, how long a rule lasts,
 *                                     sites left alone, sites with live
 *                                     connections, packs, code not yet approved
 *   until Chrome closes, .session     what each tab was told
 *
 * src/setup.js turns these into the rules of one tab; this class holds them,
 * changes them and says when they end. It never talks to tabs or to Chrome's
 * network rules: background.js does, after `changed`.
 */
import '../src/setup.js';
import '../src/common.js';
import '../src/matcher.js';
import '../src/rule-review.js';

const Setup = globalThis.SpliceTapSetup;
const Review = globalThis.SpliceTapRuleReview;
const { generateId } = globalThis.SpliceTapCommon;

export const LIMITS = {
    SCENARIOS: 100, ENVIRONMENTS: 10, VALUES: 100, VALUE_LENGTH: 5000, WATCHES_PER_TAB: 20, NOW_PER_TAB: 50, SHAKEN_KEPT: 2000
};

const KEYS = {
    scenarios: 'spliceTapScenarios',
    environments: 'spliceTapEnvironments',
    browser: 'spliceTapBrowser',
    runs: 'spliceTapRuns',
    never: 'spliceTapNever',
    live: 'spliceTapLiveSites',
    ready: 'spliceTapReadySites',
    packs: 'spliceTapPacks',
    watches: 'spliceTapWatches',
    waiting: 'spliceTapWaiting',
    templates: 'spliceTapMyTemplates',
    touched: 'spliceTapTouched',
    used: 'spliceTapUsed',
    ignored: 'spliceTapIgnored'
};
const TABS_KEY = 'spliceTapTabs';
const EPOCH_KEY = 'spliceTapEpoch';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const empty = () => ({
    scenarios: [],
    environments: { names: [], values: [], sites: [] },
    browser: { scenario: null, environment: null, shaky: [] },
    runs: {},
    never: [],
    live: [],    // sites where Live connections is on (feature 15)
    ready: [],   // sites that keep the last 50 calls ready (feature 27)
    packs: [],
    watches: [], // saved checks on calls (feature 24)
    waiting: {}, // key of code or an address that came in and is not approved yet (feature 32)
    templates: [],
    touched: 0,
    used: {},     // rule id -> the last day it did something, in days since 1970 (feature 22)
    ignored: {}  // rule id, or a call of a recording -> paths whose difference is no news (feature 26)
});

export const siteOf = (url) => {
    try {
        const u = new URL(url);
        return /^https?:$/.test(u.protocol) ? u.host.toLowerCase() : '';
    } catch (e) {
        return '';
    }
};

/** Every problem with a set of environments, as sentences. */
export function environmentErrors(environments) {
    const errors = [];
    if (!isObject(environments) || !Array.isArray(environments.names) || !Array.isArray(environments.values)) return ['Environments must have names and values'];
    if (environments.names.length > LIMITS.ENVIRONMENTS) errors.push(`At most ${LIMITS.ENVIRONMENTS} environments`);
    if (environments.values.length > LIMITS.VALUES) errors.push(`At most ${LIMITS.VALUES} values`);
    const names = new Set();
    for (const name of environments.names) {
        if (typeof name !== 'string' || !name.trim() || name.length > 60) errors.push('An environment needs a name of 1 to 60 characters');
        else if (names.has(name)) errors.push(`Two environments are called "${name}"`);
        names.add(name);
    }
    const values = new Set();
    for (const value of environments.values) {
        if (!isObject(value) || typeof value.name !== 'string' || !/^[A-Za-z_][\w-]*$/.test(value.name)) {
            errors.push(`A value's name starts with a letter and has letters, digits, _ and - only: "${value && value.name}"`);
            continue;
        }
        if (values.has(value.name)) errors.push(`Two values are called "${value.name}"`);
        values.add(value.name);
        for (const [name, text] of Object.entries(value.values || {})) {
            if (typeof text !== 'string') errors.push(`"${value.name}" for ${name} must be text`);
            else if (text.length > LIMITS.VALUE_LENGTH) errors.push(`"${value.name}" for ${name} is longer than ${LIMITS.VALUE_LENGTH} characters`);
        }
    }
    for (const site of environments.sites || []) {
        if (!isObject(site) || typeof site.site !== 'string' || !site.site.trim() || !names.has(site.environment)) errors.push('A site rule needs a site and one of the environments');
    }
    return errors;
}

export class Workspace {
    /** @param {object} deps { now, changed(what) } */
    constructor(deps) {
        this.now = (deps && deps.now) || Date.now;
        Object.assign(this, empty());
        this.tabs = {}; // tab id -> what that tab was told
        this._chain = Promise.resolve();
    }

    async load() {
        const stored = await chrome.storage.local.get(Object.values(KEYS));
        const fresh = empty();
        for (const [name, key] of Object.entries(KEYS)) {
            const value = stored[key];
            const wanted = fresh[name];
            if (value === undefined || Array.isArray(value) !== Array.isArray(wanted) || typeof value !== typeof wanted) continue;
            this[name] = isObject(wanted) ? Object.assign(wanted, value) : value;
        }
        for (const name of Object.keys(fresh)) if (stored[KEYS[name]] === undefined) this[name] = fresh[name];
        let session = {};
        try {
            session = await chrome.storage.session.get([TABS_KEY, EPOCH_KEY]);
        } catch (e) { /* memory only */ }
        const known = session[TABS_KEY];
        this.newSession = known === undefined;
        this.tabs = isObject(known) ? known : {};
        this.epoch = Number(session[EPOCH_KEY]) || 0; // scenario switches of the whole browser
        return this;
    }

    /** Write some of the lasting parts, in one storage write (with `extra` keys). */
    save(names, extra) {
        const items = Object.assign({}, extra);
        for (const name of names) items[KEYS[name]] = this[name];
        this._chain = this._chain.catch(() => undefined).then(() => chrome.storage.local.set(items));
        return this._chain;
    }

    saveTabs() {
        const items = { [TABS_KEY]: this.tabs, [EPOCH_KEY]: this.epoch || 0 };
        this._tabChain = (this._tabChain || Promise.resolve()).then(() => chrome.storage.session.set(items)).catch(() => undefined);
        return this._tabChain;
    }

    clear() {
        Object.assign(this, empty());
        this.tabs = {};
    }

    /** A tab's state, made when asked to change it. */
    tab(tabId, make) {
        const key = String(tabId);
        if (!this.tabs[key] && make) this.tabs[key] = {};
        return this.tabs[key] || null;
    }

    /** Is anything here in use? When not, the rule list alone decides, exactly as before. */
    get plain() {
        return !this.browser.scenario && !this.browser.environment && this.environments.names.length === 0
            && this.browser.shaky.length === 0 && Object.keys(this.runs).length === 0 && Object.keys(this.waiting).length === 0;
    }

    /** Has every piece of code in this rule, and every address it sends calls to, been approved? (feature 32) */
    approved(rule) {
        return Review.waitKeys(rule).every((key) => this.waiting[key] === undefined);
    }

    /** The setup of a tab, or with no tab id of the browser as a whole. */
    setup(world, tabId, url) {
        const site = siteOf(url || '');
        const tab = (tabId !== undefined && tabId !== null && this.tab(tabId)) || {};
        const rules = Object.keys(this.waiting).length > 0 ? world.rules.filter((r) => this.approved(r)) : world.rules;
        const left = site !== '' && this.never.some((host) => Setup.hostMatches(site, host));
        return Setup.tabSetup({
            rules, groups: world.groups,
            scenarios: this.scenarios, environments: this.environments,
            browser: Object.assign({ active: world.active }, this.browser),
            tab: left ? Object.assign({}, tab, { off: true }) : tab,
            runs: this.runs, tabId: tabId === undefined ? null : tabId, host: site, now: this.now()
        });
    }

    // --- Scenarios (feature 19) ------------------------------------------------

    saveScenario(raw) {
        if (!isObject(raw) || typeof raw.name !== 'string' || !raw.name.trim()) return { error: 'A scenario needs a name' };
        const at = this.scenarios.findIndex((s) => s.id === raw.id);
        if (at === -1 && this.scenarios.length >= LIMITS.SCENARIOS) return { error: `At most ${LIMITS.SCENARIOS} scenarios` };
        const scenario = {
            id: typeof raw.id === 'string' && raw.id ? raw.id : generateId('sc'),
            name: raw.name.trim().slice(0, 100),
            rules: Array.from(new Set((raw.rules || []).filter((id) => typeof id === 'string'))),
            answers: isObject(raw.answers) ? Object.assign({}, raw.answers) : {},
            environment: typeof raw.environment === 'string' ? raw.environment : '',
            shaky: isObject(raw.shaky) ? raw.shaky : null,
            notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 5000) : '',
            start: typeof raw.start === 'string' ? raw.start.slice(0, 2000) : '',
            watches: Array.isArray(raw.watches) ? raw.watches.filter((id) => typeof id === 'string') : []
        };
        if (raw.recordingId) {
            scenario.recordingId = String(raw.recordingId);
            scenario.unrecorded = raw.unrecorded === 'fail' ? 'fail' : 'real';
        }
        if (raw.packId) scenario.packId = String(raw.packId);
        if (Array.isArray(raw.keepLive)) scenario.keepLive = raw.keepLive.slice(0, 50).map(String);
        if (Array.isArray(raw.ignore)) scenario.ignore = raw.ignore.slice(0, 50).map(String);
        if (scenario.start && !/^https?:\/\//i.test(scenario.start)) return { error: 'The start address begins with http:// or https://' };
        if (at === -1) this.scenarios.push(scenario);
        else this.scenarios[at] = scenario;
        return { scenario };
    }

    deleteScenario(id) {
        this.scenarios = this.scenarios.filter((s) => s.id !== id);
        if (this.browser.scenario === id) this.browser.scenario = null;
        for (const tab of Object.values(this.tabs)) {
            if (tab.scenario === id) delete tab.scenario;
        }
    }

    /**
     * Turn a scenario on, or off with null, for one tab (`until` says how
     * long) or the browser. Every change made just now, and every counter, is
     * forgotten (K: "until switch").
     */
    useScenario(id, tabId, until) {
        if (id !== null && !this.scenarios.some((s) => s.id === id)) return { error: 'That scenario no longer exists' };
        if (Number.isInteger(tabId)) {
            const tab = this.tab(tabId, true);
            const life = until ? Setup.endOf(until, this.now()) : {};
            const next = Setup.switchScenario(tab, id, { thisTab: true, endsAt: life.endsAt });
            next.scenarioUntil = until || 'tab';
            this.tabs[String(tabId)] = next;
        } else {
            this.browser.scenario = id;
            for (const key of Object.keys(this.tabs)) this.tabs[key] = Setup.switchScenario(this.tabs[key], null, {});
            this.epoch = (this.epoch || 0) + 1;
        }
        return {};
    }

    /** A tab goes back to what the browser uses. */
    followBrowser(tabId) {
        const tab = this.tab(tabId, true);
        this.tabs[String(tabId)] = Setup.switchScenario(tab, null, {});
    }

    // --- Just for now (feature 8) ------------------------------------------------

    addNow(tabId, rule, until) {
        const tab = this.tab(tabId, true);
        const list = tab.now || [];
        if (list.length >= LIMITS.NOW_PER_TAB) return { error: `At most ${LIMITS.NOW_PER_TAB} changes just for now. Undo some, or keep them as rules.` };
        const kind = until || 'tab';
        const added = Object.assign({}, rule, { id: rule.id || generateId('now'), enabled: true }, Setup.endOf(kind, this.now()), {
            until: typeof kind === 'string' ? { kind } : kind
        });
        delete added.groupId;
        delete added.dnrRuleId;
        delete added.always;
        tab.now = [added].concat(list.filter((r) => r.id !== added.id));
        return { rule: added };
    }

    removeNow(tabId, id) {
        const tab = this.tab(tabId);
        if (!tab || !tab.now) return null;
        const found = tab.now.find((r) => r.id === id) || null;
        tab.now = tab.now.filter((r) => r.id !== id);
        if (tab.now.length === 0) delete tab.now;
        return found;
    }

    nowRule(id, tabId) {
        const tab = this.tab(tabId);
        return (tab && tab.now && tab.now.find((r) => r.id === id)) || null;
    }

    /** How long a saved rule stays on, and in which tab. `until` null: until switched off, everywhere. */
    limitRule(ruleId, until, tabId) {
        const kind = isObject(until) ? until.kind : until;
        const forTab = Number.isInteger(tabId);
        if (!kind && !forTab) {
            delete this.runs[ruleId];
            return;
        }
        const run = Object.assign({ kind: kind || 'tab' }, kind ? Setup.endOf(until, this.now()) : {});
        if (forTab) run.tabId = tabId;
        this.runs[ruleId] = run;
    }

    /**
     * What has ended, or ends because of `event`: { kind: 'time' }, { kind:
     * 'load', tabId }, { kind: 'closed', tabId }, { kind: 'used', ruleId, tabId },
     * { kind: 'session' }. Returns { off: [rule ids to switch off], changed }.
     */
    end(event) {
        const now = this.now();
        const off = [];
        let changed = false;
        for (const [ruleId, run] of Object.entries(this.runs)) {
            const mine = run.tabId === undefined || run.tabId === event.tabId;
            const over = (typeof run.endsAt === 'number' && now >= run.endsAt)
                || (event.kind === 'closed' && run.tabId === event.tabId && run.tabId !== undefined)
                || (event.kind === 'load' && run.kind === 'reload' && mine)
                || (event.kind === 'used' && run.once === true && event.ruleId === ruleId)
                || (event.kind === 'session' && (run.tabId !== undefined || run.kind === 'reload' || run.kind === 'tab'));
            if (!over) continue;
            off.push(ruleId);
            delete this.runs[ruleId];
            changed = true;
        }
        for (const [key, tab] of Object.entries(this.tabs)) {
            const here = event.tabId !== undefined && key === String(event.tabId);
            if (tab.now) {
                const left = tab.now.filter((rule) => !(typeof rule.endsAt === 'number' && now >= rule.endsAt)
                    && !(here && event.kind === 'load' && rule.until && rule.until.kind === 'reload')
                    && !(here && event.kind === 'used' && rule.once === true && rule.id === event.ruleId));
                if (left.length !== tab.now.length) {
                    changed = true;
                    if (left.length > 0) tab.now = left;
                    else delete tab.now;
                }
            }
            if (typeof tab.scenarioEndsAt === 'number' && now >= tab.scenarioEndsAt
                || (here && event.kind === 'load' && tab.scenario !== undefined && (tab.scenarioUntil === 'reload' || (tab.scenarioUntil && tab.scenarioUntil.kind === 'reload')))) {
                this.tabs[key] = Setup.switchScenario(tab, null, {});
                delete this.tabs[key].scenarioUntil;
                changed = true;
            }
            const shaky = this.tabs[key].shaky;
            if (shaky && typeof shaky.endsAt === 'number' && now >= shaky.endsAt) {
                delete this.tabs[key].shaky;
                changed = true;
            }
        }
        const before = this.browser.shaky.length;
        this.browser.shaky = this.browser.shaky.filter((s) => !(typeof s.endsAt === 'number' && now >= s.endsAt));
        if (this.browser.shaky.length !== before) changed = true;
        if (event.kind === 'closed' && this.tabs[String(event.tabId)]) {
            delete this.tabs[String(event.tabId)];
            changed = true;
        }
        return { off, changed };
    }

    /** The next moment something ends by the clock, or null. */
    nextEnd() {
        const times = [];
        const add = (thing) => { if (thing && typeof thing.endsAt === 'number') times.push(thing.endsAt); };
        Object.values(this.runs).forEach(add);
        this.browser.shaky.forEach(add);
        for (const tab of Object.values(this.tabs)) {
            (tab.now || []).forEach(add);
            add(tab.shaky);
            if (typeof tab.scenarioEndsAt === 'number') times.push(tab.scenarioEndsAt);
        }
        return times.length > 0 ? Math.min(...times) : null;
    }

    // --- Shaky network (feature 14) ------------------------------------------------

    /** `settings` null: off. `where`: tab, site, pattern or all. */
    setShaky(where, settings, tabId, site) {
        const end = settings && settings.minutes !== null ? this.now() + (Number(settings.minutes) || 30) * 60000 : undefined;
        const next = settings ? Object.assign({
            percent: 10, mix: ['offline'], mocks: false, skipSignIn: true
        }, settings, { where, seed: settings.seed || String(Math.floor(this.now() % 1e6)) }) : null;
        if (next) {
            delete next.minutes;
            if (end !== undefined) next.endsAt = end;
            else delete next.endsAt;
        }
        if (where === 'tab') {
            const tab = this.tab(tabId, true);
            if (next) tab.shaky = next;
            else delete tab.shaky;
            delete tab.shaken;
            delete tab.shakable;
            return next;
        }
        if (next && where === 'site') next.site = site;
        this.browser.shaky = this.browser.shaky.filter((s) => (where === 'site' ? !(s.where === 'site' && s.site === site) : s.where === 'site'));
        if (next) this.browser.shaky.push(next);
        return next;
    }

    // --- Pages ------------------------------------------------------------------

    /** A new document in a tab's top frame: what counts per page starts again. */
    newPage(tabId, documentId, url) {
        const tab = this.tab(tabId, true);
        if (documentId && tab.documentId === documentId) return false;
        const first = tab.documentId === undefined;
        tab.documentId = documentId;
        tab.url = url;
        tab.changed = 0;
        delete tab.kinds;
        delete tab.totals;
        delete tab.shakable;
        delete tab.worker;
        delete tab.needsReload;
        delete tab.paused;
        delete tab.keepGoing;
        delete tab.coverage;
        delete tab.shaken;
        if (tab.off === 'once') {
            // The bare load itself, then the one after it puts SpliceTap back.
            tab.bareLoads = (tab.bareLoads || 0) + 1;
            if (tab.bareLoads > 1) {
                delete tab.off;
                delete tab.bareLoads;
            }
        }
        return !first;
    }
}
