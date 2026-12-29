/**
 * SpliceTap in DevTools: the calls that Chrome's own list has and the page's
 * does not (feature 2). A worker makes them, or the page made them before
 * SpliceTap was looking. Mocked calls are the other way round: they never
 * reach Chrome's list, so the page's list comes first and nothing shows twice.
 *
 * network: chrome.devtools.network
 */
(function (global) {
    'use strict';

    const NEAR_MS = 3000;
    const WAIT_MS = 1200; // the page's list hears of a call a moment after Chrome's does

    const headersOf = (list) => { const out = {}; for (const { name, value } of list || []) { const k = String(name).toLowerCase(); if (k[0] !== ':') out[k] = out[k] === undefined ? value : `${out[k]}, ${value}`; } return out; };
    const isText = (type) => /^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|javascript|x-www-form-urlencoded|graphql))/i.test(type || '');

    /** One HAR entry as a call of the list; null for what is not data. */
    function callOf(entry, id) {
        if (!/^(?:fetch|xhr)$/.test(entry._resourceType || '') || !entry.request || !/^https?:/.test(entry.request.url)) return null;
        const headers2 = headersOf(entry.response.headers);
        const failed = !entry.response.status ? entry.response._error || 'It got no answer' : undefined;
        return {
            id, kind: entry._resourceType, at: Date.parse(entry.startedDateTime), url: entry.request.url.split('#')[0], method: entry.request.method, status: entry.response.status, statusText: entry.response.statusText,
            ms: Math.round(entry.time), failed, done: true, changed: false, outside: true, type: headers2['content-type'] || '', size: entry.response.content ? entry.response.content.size : null,
            headers: headersOf(entry.request.headers), headers2, body: entry.request.postData && entry.request.postData.text, note: 'From Chrome\'s own list: a worker made it, or it was made before SpliceTap was looking'
        };
    }

    const sameCall = (a, b) => a.method === b.method && Math.abs(a.at - b.at) < NEAR_MS && [a.url, a.to, a.sent && a.sent.url].some((u) => u && u.split('#')[0] === b.url);

    function start(feed, network) {
        let n = 0;
        const whole = new Map(); // id -> () => Promise of the call with its answer
        function take(entry, wait) {
            const call = callOf(entry, `net.${++n}`);
            if (!call) return;
            setTimeout(() => {
                if (feed.list().some((c) => !c.outside && sameCall(c, call))) return;
                whole.set(call.id, () => new Promise((resolve) => entry.getContent((content, encoding) => {
                    const answer = { ...call };
                    if (content && encoding === 'base64') { if (isText(call.type)) answer.text = new TextDecoder().decode(Uint8Array.from(atob(content), (x) => x.charCodeAt(0))); else answer.bytes = content; } else answer.text = content || '';
                    resolve(answer);
                })));
                feed.outside(call);
            }, wait);
        }
        feed.more = (id) => (whole.has(id) ? whole.get(id)() : null);
        network.onRequestFinished.addListener((entry) => take(entry, WAIT_MS));
        network.onNavigated.addListener(() => whole.clear());
        // What Chrome has kept since DevTools was opened.
        network.getHAR((har) => { for (const entry of (har && har.entries) || []) take(Object.assign(entry, { getContent: entry.getContent || ((done) => done((entry.response.content || {}).text || '', (entry.response.content || {}).encoding)) }), WAIT_MS); });
    }

    const api = { start, callOf, sameCall };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapNetworkCalls = api;
})(typeof window !== 'undefined' ? window : globalThis);
