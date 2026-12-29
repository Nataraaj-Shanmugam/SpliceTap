/**
 * SpliceTap: a page of ours listening to one tab (features 2, 4, 15, 20, 24).
 *
 * Talks straight to the relay in every frame of the tab (content/relay-tools.js),
 * so what the background worker does or does not do is no matter. A frame that
 * arrives later is named by the background; a page that is left takes its
 * calls with it.
 */
(function (global) {
    'use strict';

    const PORT = 'splicetap-calls';
    const MAX = 1000;

    /**
     * on: { calls(), held(), watches(), error(), status(), second() }. Every
     * handler is told after the state changed; what changed is in the feed.
     */
    function createFeed(on) {
        const page = `${/devtools/.test(global.location.pathname) ? 'devtools' : 'page'}-${Math.random().toString(36).slice(2)}`;
        const frames = new Map();    // frame id of Chrome -> port
        const names = new Map();     // relay's own name -> { port, top, url }
        const calls = new Map();
        const held = new Map();      // relay name -> list
        const results = new Map();   // relay name -> watch results
        const asks = new Map();
        const feed = { tabId: null, calls, errors: [], url: '', early: false, connected: false, holds: [], loads: 0 };
        let seq = 0;
        let look = null;
        let beat = null;
        let told = false;

        const tell = (what) => { if (on[what]) on[what](feed); };
        // Many calls at once draw the list once.
        function callsSoon() {
            if (told) return;
            told = true;
            (global.requestAnimationFrame && !global.document.hidden ? global.requestAnimationFrame : (f) => setTimeout(f, 50))(() => { told = false; tell('calls'); });
        }

        function add(call) {
            const had = calls.get(call.id);
            calls.set(call.id, had ? Object.assign(had, call) : call);
            if (!had && calls.size > MAX) calls.delete(calls.keys().next().value);
        }

        function onMessage(frameId, port, message) {
            if (!message || typeof message !== 'object') return;
            switch (message.type) {
                case 'hello':
                    if (message.top) {
                        // A new page: what the old one did is over.
                        for (const [name, n] of names) if (n.port !== port) forget(name);
                        calls.clear();
                        feed.loads++;
                        feed.errors = [];
                        feed.url = message.url;
                        feed.early = message.early;
                        feed.connected = true;
                    }
                    names.set(message.frame, { port, top: message.top, url: message.url });
                    port._name = message.frame;
                    message.calls.forEach(add);
                    feed.errors.push(...message.errors);
                    if (feed.holds.length > 0) port.postMessage({ type: 'holds', holds: feed.holds });
                    if (feed.watches) port.postMessage({ type: 'watches', watches: feed.watches });
                    tell('status');
                    callsSoon();
                    break;
                case 'call': add(message.call); callsSoon(); break;
                case 'item': {
                    const call = calls.get(message.id);
                    if (call) { call.messages = message.count + (call.dropped || 0); callsSoon(); }
                    if (on.item) on.item(message);
                    break;
                }
                case 'held': held.set(message.frame, message.calls); tell('held'); break;
                case 'watches': results.set(message.frame, message.results); tell('watches'); break;
                case 'error': feed.errors.push(message.error); if (feed.errors.length > 100) feed.errors.shift(); tell('error'); break;
                case 'note': if (on.note) on.note(message.text); break;
                case 'second': if (on.second) on.second(message); break;
                case 'full': case 'found': case 'again': {
                    const ask = asks.get(message.ask);
                    if (ask) ask(message);
                    break;
                }
                default: break;
            }
        }

        function forget(name) {
            names.delete(name);
            held.delete(name);
            results.delete(name);
            for (const [id] of calls) if (id.startsWith(name + '.')) calls.delete(id);
        }

        function join(frameId) {
            const old = frames.get(frameId);
            if (old) { frames.delete(frameId); try { old.disconnect(); } catch (e) { /* gone */ } }
            let port;
            try {
                port = global.chrome.tabs.connect(feed.tabId, { name: PORT, frameId });
            } catch (e) {
                return;
            }
            const tabId = feed.tabId;
            frames.set(frameId, port);
            port.onMessage.addListener((message) => { if (frames.get(frameId) === port) onMessage(frameId, port, message); });
            port.onDisconnect.addListener(() => {
                void global.chrome.runtime.lastError; // no relay in that frame
                if (frames.get(frameId) !== port) return;
                frames.delete(frameId);
                if (port._name) { held.delete(port._name); results.delete(port._name); tell('held'); }
                if (frameId === 0 && feed.tabId === tabId) {
                    feed.connected = false;
                    tell('status');
                }
            });
        }

        /** Every frame that is there already; later ones are named. */
        async function joinAll(tabId) {
            let ids = [0];
            try { ids = (await global.chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => true })).map((r) => r.frameId); } catch (e) { /* a page Chrome keeps us from */ }
            if (feed.tabId === tabId) for (const id of new Set([0].concat(ids))) if (!frames.has(id)) join(id);
        }

        function onHere(message) {
            if (message && message.type === 'frameHere' && message.tabId === feed.tabId) join(message.frameId);
        }
        global.chrome.runtime.onMessage.addListener(onHere);

        function lookPort() {
            if (look || feed.tabId === null) return;
            try {
                look = global.chrome.runtime.connect({ name: 'splicetap-look' });
                look.onDisconnect.addListener(() => { void global.chrome.runtime.lastError; look = null; });
                look.postMessage({ tabId: feed.tabId, page });
            } catch (e) { look = null; }
        }

        function off() {
            for (const port of frames.values()) try { port.disconnect(); } catch (e) { /* gone */ }
            frames.clear();
            names.clear();
            held.clear();
            results.clear();
            calls.clear();
            feed.errors = [];
            feed.connected = false;
            feed.holds = [];
        }

        const post = (message) => { for (const port of frames.values()) try { port.postMessage(message); } catch (e) { /* gone */ } };
        const portOf = (id) => { const n = names.get(String(id).split('.')[0]); return n && n.port; };
        function answer(message, port, ms) {
            const ask = `${page}-${++seq}`;
            return new Promise((resolve) => {
                const timer = setTimeout(() => { asks.delete(ask); resolve(null); }, ms || 5000);
                asks.set(ask, (got) => { clearTimeout(timer); asks.delete(ask); resolve(got); });
                port.postMessage(Object.assign({ ask }, message));
            });
        }

        Object.assign(feed, {
            page,
            /** Look at this tab from now on; null: at none. */
            async watch(tabId) {
                if (tabId === feed.tabId) { lookPort(); return; }
                const before = feed.tabId;
                off();
                feed.tabId = tabId;
                feed.url = '';
                if (look) { try { look.postMessage({ tabId: tabId === null ? -1 : tabId, page }); } catch (e) { look = null; } }
                if (!look && before !== null) global.chrome.runtime.sendMessage({ type: 'lookAt', tabId: before, page, on: false }).catch(() => undefined);
                lookPort();
                if (tabId !== null) await joinAll(tabId);
                tell('status');
                tell('calls');
                tell('held');
                tell('watches');
            },
            list: () => Array.from(calls.values()),
            held: () => [].concat(...held.values()),
            /** A watch counts in every frame; the worst of them is shown. */
            results() {
                const out = new Map();
                for (const list of results.values()) for (const r of list) {
                    const had = out.get(r.id);
                    if (!had || (r.calls.length > 0 && (had.calls.length === 0 || r.state === 'bad'))) out.set(r.id, r);
                }
                return Array.from(out.values());
            },
            /** A call that only Chrome's own list has (panel/network-calls.js). */
            outside(call) { add(call); callsSoon(); },
            get: async (id) => { if (feed.more && calls.has(id) && calls.get(id).outside) return feed.more(id); const port = portOf(id); const got = port && await answer({ type: 'get', id }, port); return got ? got.call : null; },
            async search(text) {
                const found = await Promise.all(Array.from(frames.values(), (port) => answer({ type: 'search', text }, port, 2000)));
                return new Set([].concat(...found.map((f) => (f ? f.ids : []))));
            },
            /** Send a finished call again, from the page. */
            async sendAgain(id, request) {
                const port = portOf(id);
                const got = port && await answer({ type: 'again', frame: String(id).split('.')[0], request }, port, 130000);
                return got ? got.result : { status: 0, failed: 'The page that made this call is gone. Reload it and try again.' };
            },
            setHolds(list) {
                feed.holds = list;
                post({ type: 'holds', holds: list });
                clearInterval(beat);
                beat = list.length > 0 || feed.held().length > 0 ? setInterval(() => {
                    if (feed.holds.length === 0 && feed.held().length === 0) { clearInterval(beat); beat = null; } else post({ type: 'beat' });
                }, 1000) : null;
            },
            release(id, reply) { const port = portOf(id); if (port) port.postMessage({ type: 'release', id, reply }); },
            letGo() { feed.setHolds([]); post({ type: 'letGo' }); },
            socket(id, message) { const port = portOf(id); if (port) port.postMessage(Object.assign({ type: 'socket', id }, message)); },
            setWatches(list) { feed.watches = list; post({ type: 'watches', watches: list }); },
            watchesDone: () => post({ type: 'watchesDone' }),
            watchesAgain: () => post({ type: 'watchesAgain' }),
            clear() { calls.clear(); feed.errors = []; post({ type: 'clear' }); tell('calls'); }
        });
        global.addEventListener('pagehide', () => {
            // The connection says so too, unless the worker had gone to sleep.
            if (!look && feed.tabId !== null) global.chrome.runtime.sendMessage({ type: 'lookAt', tabId: feed.tabId, page, on: false }).catch(() => undefined);
        });
        // The worker sleeps and forgets the connection, not who looks; a new page asks again.
        if (global.chrome.tabs && global.chrome.tabs.onUpdated) global.chrome.tabs.onUpdated.addListener((tabId, change) => {
            if (tabId !== feed.tabId) return;
            if (change.status === 'loading') lookPort();
            // A page that came up in the moment this tab was turned to: neither was told of the other.
            else if (change.status === 'complete' && !feed.connected) joinAll(tabId);
        });
        return feed;
    }

    global.SpliceTapFeed = { createFeed };
})(window);
