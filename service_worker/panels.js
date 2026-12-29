/**
 * SpliceTap background: the side panel (feature 21).
 *
 * Which tabs somebody is looking at (their pages keep what they need for a
 * list of calls, and nothing is kept in any other tab), and opening the panel
 * with something to do. The panel itself talks straight to the tab.
 */
const { generateId } = globalThis.SpliceTapCommon;

const ASK_KEY = 'spliceTapPanelAsk';
export const PANEL_PAGE = 'panel/panel.html';
const isTab = (id) => Number.isInteger(id) && id >= 0;

export const panelMethods = {
    _startPanels() {
        const onConnect = chrome.runtime.onConnect;
        if (!onConnect || !onConnect.addListener) return;
        onConnect.addListener((port) => {
            if (port.name !== 'splicetap-look' || this._isContentScript(port.sender)) return;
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
        await new Promise((resolve) => setTimeout(resolve, 60));
        try {
            return await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 85 });
        } catch (e) {
            return null;
        } finally {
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
    _openPanel(tab, ask) {
        const opened = chrome.sidePanel && chrome.sidePanel.open && tab && Number.isInteger(tab.windowId)
            ? Promise.resolve(chrome.sidePanel.open({ windowId: tab.windowId })).then(() => true, () => false)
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
        let prefillUrl;
        try {
            if (/^https?:/i.test(tab.url)) prefillUrl = `*${new URL(tab.url).host}*`;
        } catch (e) { /* no address */ }
        return this._openPanel(tab, { do: 'new', prefillUrl });
    }
};

export const PANEL_MESSAGES = {
    /** From a page that is closing, when its connection had already gone with the worker. */
    async lookAt(request) {
        await this._look(request.tabId, String(request.page), request.on === true);
        return {};
    },
    /** Several rules at once, at the top of the list: one write (feature 2). */
    async addRules(request) {
        const rules = (Array.isArray(request.rules) ? request.rules : []).map((r) => Object.assign({ enabled: true }, r, { id: r.id || generateId('rule') }));
        for (const rule of rules) {
            const checked = await this.validateRule(rule);
            if (!checked.passed) return { error: `${rule.name || 'A rule'}: ${checked.results.map((r) => r.message).join('; ')}` };
        }
        const ready = [];
        for (const rule of rules) ready.push(await this._moveBigAnswers(rule));
        const result = await this._changeRules((stored) => ready.concat(stored));
        if (!result.success) return { error: result.error };
        if (result.rejected && result.rejected.length > 0) return { error: result.rejected[0].errors.join('; ') };
        return { rules: rules.map((r) => this._ruleById(r.id)).filter(Boolean), dnrWarning: result.dnrWarning };
    },
    /** Several rules at once, gone. The rules come back in the answer, with their places, for Undo. */
    async removeRules(request) {
        const ids = new Set(request.ids || []);
        const gone = [];
        const result = await this._changeRules((stored) => stored.filter((r, at) => {
            if (!ids.has(r.id)) return true;
            gone.push({ at, rule: r });
            return false;
        }));
        return result.success ? { gone, dnrWarning: result.dnrWarning } : { error: result.error };
    },
    /** Feature 27: the picture first, while the page is as it is; then the report's own page. */
    async startReport(request) {
        const tab = await chrome.tabs.get(request.tabId).catch(() => null);
        if (!tab) return { error: 'That tab is closed' };
        const picture = tab.active ? await this._snap(tab) : null;
        await chrome.storage.session.set({ spliceTapReport: { tabId: tab.id, title: tab.title || '', url: tab.url || '', picture, at: Date.now() } });
        await chrome.tabs.create({ url: chrome.runtime.getURL(`options/report.html?tab=${tab.id}`), index: tab.index + 1, windowId: tab.windowId });
        return {};
    },
    /** From DevTools and other pages of ours: { tabId, ask }. */
    async askPanel(request) {
        let tab = null;
        try { tab = await chrome.tabs.get(request.tabId); } catch (e) { return { error: 'That tab is closed' }; }
        return { panel: await this._openPanel(tab, request.ask) };
    }
};
