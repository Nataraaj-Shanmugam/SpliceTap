/**
 * SpliceTap background: the side panel (feature 21).
 *
 * Which tabs somebody is looking at (their pages keep what they need for a
 * list of calls, and nothing is kept in any other tab), and opening the panel
 * with something to do. The panel itself talks straight to the tab.
 */
const ASK_KEY = 'spliceTapPanelAsk';
export const PANEL_PAGE = 'panel/panel.html';
const isTab = (id) => Number.isInteger(id) && id >= 0;

export const panelMethods = {
    _startPanels() {
        const onConnect = chrome.runtime.onConnect;
        if (!onConnect || !onConnect.addListener) return;
        onConnect.addListener((port) => {
            if (this._isContentScript(port.sender)) return;
            if (port.name.startsWith('splicetap-through ')) { this._through(port); return; }
            if (port.name !== 'splicetap-look') return;
            let looking = null;
            port.onMessage.addListener((message) => {
                if (!message || typeof message.page !== 'string') return;
                if (looking && looking.tabId !== message.tabId) this._look(looking.tabId, looking.page, false);
                looking = isTab(message.tabId) ? { tabId: message.tabId, page: message.page } : null;
                if (looking) this._look(looking.tabId, looking.page, true);
            });
            port.onDisconnect.addListener(() => {
                if (looking) this._look(looking.tabId, looking.page, false);
            });
        });
    },

    /** The panel's page inside DevTools, which has no tabs API, to a frame of its tab (panel/bridge.js). */
    _through(port) {
        const [, tabId, frameId, name] = port.name.split(' ');
        const gone = () => { try { port.postMessage({ through: 'gone' }); } catch (e) { /* closed too */ } };
        let there;
        try { there = chrome.tabs.connect(Number(tabId), { name, frameId: Number(frameId) }); } catch (e) { gone(); return; }
        there.onMessage.addListener((message) => { try { port.postMessage(message); } catch (e) { /* closing */ } });
        there.onDisconnect.addListener(() => { void chrome.runtime.lastError; gone(); });
        port.onMessage.addListener((message) => { try { there.postMessage(message); } catch (e) { /* closing */ } });
        port.onDisconnect.addListener(() => there.disconnect());
    },

    async _look(tabId, page, on) {
        await this.ready;
        const tab = this.work.tab(tabId, on);
        if (!tab) return;
        const had = tab.lookers || [];
        const now = had.filter((p) => p !== page).concat(on ? [page] : []);
        if (now.length === had.length && on === had.includes(page)) return;
        if (now.length > 0) tab.lookers = now;
        else delete tab.lookers;
        this._bumpStateVersion();
        this.broadcastToTab(tabId);
        this._saveTabsSoon();
    },

    /** A frame of a tab that is looked at has just arrived: the panel connects to it. */
    _frameHere(tabId, frameId) {
        const tab = this.work.tab(tabId);
        if (!tab || !tab.lookers) return;
        const sent = chrome.runtime.sendMessage({ type: 'frameHere', tabId, frameId: frameId || 0 });
        if (sent && sent.catch) sent.catch(() => undefined); // nobody there
    },

    /** Pages of ours that are open draw themselves again. Many changes at once tell once. */
    _tellPages() {
        if (this._pagesTold) return;
        this._pagesTold = setTimeout(() => {
            this._pagesTold = null;
            const sent = chrome.runtime.sendMessage && chrome.runtime.sendMessage({ type: 'workChanged' });
            if (sent && sent.catch) sent.catch(() => undefined); // none is open
        }, 60);
        if (this._pagesTold && this._pagesTold.unref) this._pagesTold.unref();
    },

    /** The part of a tab that is on screen, without SpliceTap's own tag; null where Chrome does not allow it. */
    async _snap(tab) {
        const tag = (on) => chrome.tabs.sendMessage(tab.id, { type: 'hideTag', on }, { frameId: 0 }).catch(() => undefined);
        await tag(true);
        // Password fields are covered in every picture (feature 28).
        const probe = (what) => chrome.scripting.executeScript({ target: { tabId: tab.id }, args: [what], func: (name) => window.__spliceTapProbe[name]([]) }).catch(() => undefined);
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/check-probe.js'] }).catch(() => undefined);
        await probe('cover');
        await new Promise((resolve) => setTimeout(resolve, 60));
        try {
            return await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 85 });
        } catch (e) {
            return null;
        } finally {
            probe('uncover');
            tag(false);
        }
    },

    /** Something for the panel of this window to do, now or as soon as it is open. */
    async _askPanel(ask) {
        const kept = Object.assign({ id: Math.random().toString(36).slice(2), ts: Date.now() }, ask);
        const got = await chrome.storage.session.get(ASK_KEY);
        const list = (Array.isArray(got[ASK_KEY]) ? got[ASK_KEY] : []).filter((a) => Date.now() - a.ts < 30000);
        await chrome.storage.session.set({ [ASK_KEY]: list.concat(kept).slice(-10) });
    },

    /**
     * Open the panel. The first step has to be the call itself: Chrome wants
     * it while the click still counts. A browser without a side panel, or one
     * that refuses, gets the same page in a tab.
     */
    _openPanel(tab, ask, already) {
        const opened = already !== undefined ? Promise.resolve(already) : chrome.sidePanel && chrome.sidePanel.open && tab && Number.isInteger(tab.windowId)
            // (An async function: a refusal that is thrown becomes one that is answered.)
            ? (async () => chrome.sidePanel.open({ windowId: tab.windowId }))().then(() => true, () => false)
            : Promise.resolve(false);
        return (async () => {
            const tabId = tab && isTab(tab.id) ? tab.id : undefined;
            if (await opened) {
                if (ask) await this._askPanel(Object.assign({ windowId: tab.windowId, tabId }, ask));
                return true;
            }
            if (ask) await this._askPanel(Object.assign({ tabId, page: true }, ask));
            await chrome.tabs.create({ url: chrome.runtime.getURL(PANEL_PAGE) + (tabId === undefined ? '' : `?tab=${tabId}`), ...(tab && Number.isInteger(tab.index) ? { index: tab.index + 1, windowId: tab.windowId } : {}) });
            return false;
        })();
    },

    /** "New rule here" from the menu or the shortcut. */
    _newRuleHere(tab) {
        // Chrome names the tab; a browser that does not is asked, and gets the page in a tab.
        if (!tab) return chrome.tabs.query({ active: true, currentWindow: true }).then(([found]) => (found ? this._newRuleHere(found) : undefined));
        let prefillUrl;
        try {
            if (/^https?:/i.test(tab.url)) prefillUrl = `*${new URL(tab.url).host}*`;
        } catch (e) { /* no address */ }
        return this._openPanel(tab, { do: 'new', prefillUrl });
    }
};

/** What the panel's page may have done for it when it is inside DevTools. */
const FOR_DEVTOOLS = {
    'tabs.get': (id) => chrome.tabs.get(id),
    'tabs.query': (q) => chrome.tabs.query(q),
    'tabs.create': (p) => chrome.tabs.create(p),
    'tabs.reload': (id, p) => chrome.tabs.reload(id, p),
    'tabs.update': (id, p) => chrome.tabs.update(id, p),
    'windows.create': (p) => chrome.windows.create(p),
    'permissions.contains': (p) => chrome.permissions.contains(p),
    frames: async (tabId) => (await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => true })).map((r) => ({ frameId: r.frameId }))
};
for (const area of ['local', 'session']) for (const what of ['get', 'set', 'remove']) FOR_DEVTOOLS[`storage.${area}.${what}`] = (x) => chrome.storage[area][what](x);

export const PANEL_MESSAGES = {
    async callFor(request) {
        const todo = Object.prototype.hasOwnProperty.call(FOR_DEVTOOLS, request.name) ? FOR_DEVTOOLS[request.name] : null;
        if (!todo) return { error: 'Unknown call' };
        try { return { value: await todo(...(Array.isArray(request.args) ? request.args : [])) }; } catch (e) { return { error: e.message }; }
    },
    /** From a page that is closing, when its connection had already gone with the worker. */
    async lookAt(request) {
        await this._look(request.tabId, String(request.page), request.on === true);
        return {};
    },
    /** Feature 27: the picture first, while the page is as it is; then the report's own page. */
    async startReport(request) {
        const tab = await chrome.tabs.get(request.tabId).catch(() => null);
        if (!tab) return { error: 'That tab is closed' };
        const picture = tab.active ? await this._snap(tab) : null;
        await chrome.storage.session.set({ spliceTapReport: { tabId: tab.id, title: tab.title || '', url: tab.url || '', size: tab.width ? `${tab.width} by ${tab.height}` : '', picture, at: Date.now() } });
        // A report of this tab that is open already takes the new picture.
        const [open] = await chrome.tabs.query({ url: chrome.runtime.getURL(`options/report.html?tab=${tab.id}`) }).catch(() => []);
        if (open) {
            await chrome.tabs.update(open.id, { active: true });
            return {};
        }
        await chrome.tabs.create({ url: chrome.runtime.getURL(`options/report.html?tab=${tab.id}`), index: tab.index + 1, windowId: tab.windowId });
        return {};
    },
    /** From the popup, DevTools and other pages of ours: { tabId, ask, opened: whether the panel is open already }. */
    async askPanel(request) {
        let tab = null;
        if (request.tabId !== undefined) {
            try { tab = await chrome.tabs.get(request.tabId); } catch (e) { return { error: 'That tab is closed' }; }
        }
        return { panel: await this._openPanel(tab, request.ask, typeof request.opened === 'boolean' ? request.opened : undefined) };
    }
};
