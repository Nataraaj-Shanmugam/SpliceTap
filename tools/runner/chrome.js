/**
 * The parts of chrome.* the background uses, for a page driven by Playwright.
 * Storage is this page's own and is gone with it; network rules are kept for
 * network.js; tabs are the pages. What a test has no use for (menus, badge)
 * does nothing.
 */
'use strict';

const engine = require('./engine');

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function event() {
    const heard = new Set();
    return { addListener: (fn) => heard.add(fn), removeListener: (fn) => heard.delete(fn), hasListener: (fn) => heard.has(fn), emit: (...args) => Array.from(heard, (fn) => fn(...args)) };
}

function area() {
    const data = new Map();
    const list = (keys) => (Array.isArray(keys) ? keys : [keys]);
    return {
        QUOTA_BYTES: Infinity,
        async get(keys) {
            const wanted = keys === null || keys === undefined ? Array.from(data.keys()) : typeof keys === 'object' && !Array.isArray(keys) ? Object.keys(keys) : list(keys);
            const out = {};
            for (const key of wanted) if (data.has(key)) out[key] = clone(data.get(key));
            return out;
        },
        async set(items) { for (const [key, value] of Object.entries(items)) data.set(key, clone(value)); },
        async remove(keys) { for (const key of list(keys)) data.delete(key); },
        async clear() { data.clear(); },
        async getBytesInUse() { return 0; }
    };
}

/**
 * pages: { byId(tabId) -> Page or null, list() -> [[tabId, Page]] , tell(tabId, message, frameId) }
 */
function createChrome({ version, pages, allowCode }) {
    const rules = { dynamic: [], session: [] };
    const scripts = new Map();
    const nothing = async () => undefined;
    const tabOf = async (id, page) => ({ id, windowId: 1, index: 0, active: true, url: page.url(), title: await page.title().catch(() => ''), status: 'complete' });
    const need = (id) => {
        const page = pages.byId(id);
        if (!page) throw new Error(`No tab with id: ${id}`);
        return page;
    };
    const update = (kind) => async ({ removeRuleIds = [], addRules = [] }) => {
        rules[kind] = rules[kind].filter((r) => !removeRuleIds.includes(r.id)).concat(clone(addRules));
        if (pages.networkChanged) pages.networkChanged();
    };
    const registered = {
        async getRegisteredContentScripts({ ids } = {}) { return Array.from(scripts.values()).filter((s) => !ids || ids.includes(s.id)); },
        async registerContentScripts(list) { for (const s of list) scripts.set(s.id, s); },
        async updateContentScripts(list) { for (const s of list) scripts.set(s.id, Object.assign({}, scripts.get(s.id), s)); },
        async unregisterContentScripts({ ids } = {}) { for (const id of ids || Array.from(scripts.keys())) scripts.delete(id); }
    };
    const chrome = {
        runtime: {
            id: 'splicetap-test-helper', lastError: undefined,
            getManifest: () => ({ version }), getURL: (path) => 'chrome-extension://splicetap-test-helper/' + path, openOptionsPage: nothing, sendMessage: nothing,
            onMessage: event(), onInstalled: event(), onSuspend: event(), onStartup: event(), onConnect: event()
        },
        storage: { local: area(), session: area(), onChanged: event() },
        declarativeNetRequest: {
            MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES: 5000, MAX_NUMBER_OF_REGEX_RULES: 1000,
            getDynamicRules: async () => clone(rules.dynamic), getSessionRules: async () => clone(rules.session),
            updateDynamicRules: update('dynamic'), updateSessionRules: update('session'),
            async isRegexSupported({ regex }) {
                try { return { isSupported: !!new RegExp(regex) }; } catch (e) { return { isSupported: false, reason: 'syntaxError' }; }
            }
        },
        tabs: {
            onCreated: event(), onUpdated: event(), onRemoved: event(), onActivated: event(),
            get: async (id) => tabOf(id, need(id)),
            query: async () => Promise.all(pages.list().map(([id, page]) => tabOf(id, page))),
            sendMessage: async (id, message, options) => { need(id); return pages.tell(id, message, options && options.frameId); },
            reload: async (id) => { await need(id).reload({ waitUntil: 'commit' }); },
            update: nothing, move: nothing, remove: nothing, create: nothing,
            async captureVisibleTab() {
                const [, page] = pages.list()[0];
                return 'data:image/jpeg;base64,' + (await page.screenshot({ type: 'jpeg', quality: 70 })).toString('base64');
            }
        },
        // The page being checked is in view already.
        windows: { create: async () => ({ id: 1 }), update: nothing, get: async (id) => ({ id }) },
        scripting: Object.assign({
            async executeScript({ target, files, func, args }) {
                const page = need(target.tabId);
                if (files) {
                    for (const name of files) await page.evaluate(engine.file(name));
                    return [];
                }
                // As text, as Chrome does: a page's policy has no say in it.
                const result = await page.evaluate(`(${func.toString()})(...${JSON.stringify(args || [])})`);
                return [{ frameId: 0, result }];
            }
        }, registered),
        action: { setBadgeText: nothing, setBadgeBackgroundColor: nothing, setTitle: nothing, setIcon: nothing },
        alarms: { create: nothing, clear: nothing, get: nothing, onAlarm: event() },
        contextMenus: { create: () => undefined, removeAll: nothing, onClicked: event() },
        commands: { onCommand: event() }
    };
    // Code answers: index.js puts their code into the page itself.
    if (allowCode) chrome.userScripts = { getScripts: async () => [], register: nothing, unregister: nothing, execute: nothing };
    return { chrome, rules };
}

module.exports = { createChrome };
