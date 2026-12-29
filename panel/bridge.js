/**
 * SpliceTap: the side panel's page inside DevTools (feature 2). Chrome gives a
 * page there no tabs, scripting or permissions, so the background does those
 * few things for it (PANEL_MESSAGES.callFor and "splicetap-through" in
 * service_worker/panels.js). Everywhere else this file does nothing.
 */
(function (global) {
    'use strict';

    const { chrome } = global;
    if (!chrome || !chrome.runtime || (chrome.tabs && chrome.tabs.connect)) return;

    const call = (name) => async (...args) => {
        const answer = await chrome.runtime.sendMessage({ type: 'callFor', name, args });
        if (!answer || answer.success === false) throw new Error((answer && answer.error) || 'SpliceTap could not be reached');
        return answer.value;
    };
    const event = () => ({ addListener() {}, removeListener() {} });

    /** A connection to a frame of the tab, by way of the background. It is made again when the worker had been stopped. */
    function connect(tabId, { name, frameId }) {
        const heard = [];
        const ended = [];
        let port = null;
        let over = false;
        const end = () => { if (over) return; over = true; for (const f of ended) f(self); };
        const self = {
            name,
            postMessage: (message) => { if (over) throw new Error('This connection is closed'); if (port) port.postMessage(message); },
            disconnect() { over = true; if (port) port.disconnect(); },
            onMessage: { addListener: (f) => heard.push(f) },
            onDisconnect: { addListener: (f) => ended.push(f) }
        };
        (function open() {
            const from = Date.now();
            port = chrome.runtime.connect({ name: `splicetap-through ${tabId} ${frameId || 0} ${name}` });
            port.onMessage.addListener((message) => {
                if (message && message.through === 'gone') { port.disconnect(); end(); return; }
                for (const f of heard) f(message, self);
            });
            port.onDisconnect.addListener(() => {
                void chrome.runtime.lastError;
                if (over) return;
                // The worker slept. One that ends at once is not asked for ever.
                if (Date.now() - from < 1000) end(); else setTimeout(open, 100);
            });
        })();
        return self;
    }

    chrome.tabs = {
        connect, get: call('tabs.get'), query: call('tabs.query'), create: call('tabs.create'), reload: call('tabs.reload'), update: call('tabs.update'),
        onUpdated: event(), onActivated: event(), onRemoved: event()
    };
    chrome.windows = { getCurrent: async () => ({ id: -1 }), create: call('windows.create') };
    chrome.scripting = { executeScript: ({ target }) => call('frames')(target.tabId) };
    chrome.permissions = {
        contains: call('permissions.contains'),
        /** Chrome's own question needs a click in a page it lets ask: the setup check has it. */
        request: async () => { await call('tabs.create')({ url: chrome.runtime.getURL('options/options.html#setup') }); return false; }
    };
    if (!chrome.storage) {
        const area = (name) => ({ get: call(`storage.${name}.get`), set: call(`storage.${name}.set`), remove: call(`storage.${name}.remove`) });
        chrome.storage = { local: area('local'), session: area('session'), onChanged: event() };
    }
})(window);
