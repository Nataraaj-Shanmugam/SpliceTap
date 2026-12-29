/**
 * SpliceTap: HAR files (feature 32; UMD). HAR 1.2, as DevTools, Charles,
 * Fiddler and SpliceTap itself write it.
 *
 *   detect(json) -> { count } | null
 *   calls(json)  -> every web call, in order, as src/from-calls.js takes them
 *   hosts(json)  -> [{ host, calls, api }], most calls first
 *   convert(json, { hosts }) -> { rules, files, skipped, warnings }
 */
(function (global) {
    'use strict';

    const FromCalls = global.SpliceTapFromCalls || (typeof require === 'function' ? require('../from-calls') : null);
    const API_TYPE = /json|xml(?!.*html)|graphql|event-stream|protobuf|grpc|octet-stream|x-www-form|csv/i;
    const PAGE_TYPE = /^(?:text\/html|text\/css|image\/|font\/|video\/|audio\/|application\/(?:x-)?javascript|text\/javascript|application\/font)/i;

    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

    function detect(json) {
        return isObject(json) && isObject(json.log) && Array.isArray(json.log.entries) ? { count: json.log.entries.length } : null;
    }

    /** Is this a call a page's code made, rather than part of the page itself? */
    function isApi(entry) {
        const kind = entry._resourceType;
        if (kind !== undefined) return kind === 'xhr' || kind === 'fetch' || kind === 'eventsource';
        const type = String((entry.response && entry.response.content && entry.response.content.mimeType) || '');
        return API_TYPE.test(type) || !PAGE_TYPE.test(type) || !/^(?:GET|HEAD)$/i.test(entry.request.method || 'GET');
    }

    function callOf(entry) {
        const { request, response } = entry;
        const list = (headers) => {
            const out = {};
            for (const h of Array.isArray(headers) ? headers : []) if (h && typeof h.name === 'string') out[h.name] = out[h.name] === undefined ? String(h.value) : out[h.name] + ', ' + h.value;
            return out;
        };
        const content = isObject(response.content) ? response.content : {};
        const headers = list(response.headers);
        if (content.mimeType && !Object.keys(headers).some((n) => n.toLowerCase() === 'content-type')) headers['Content-Type'] = String(content.mimeType);
        const call = {
            method: String(request.method || 'GET').toUpperCase(), url: String(request.url || ''), status: Number(response.status) || 0,
            statusText: typeof response.statusText === 'string' ? response.statusText : '', headers, ms: Number(entry.time) || 0,
            at: Date.parse(entry.startedDateTime) || 0, api: isApi(entry)
        };
        if (isObject(request.postData) && typeof request.postData.text === 'string') call.requestBody = request.postData.text;
        if (typeof content.text === 'string') {
            if (content.encoding === 'base64') {
                const text = FromCalls.TEXTUAL.test(content.mimeType || '') ? decode(content.text) : null;
                if (text === null) call.base64 = content.text;
                else call.text = text;
            } else call.text = content.text;
        } else {
            call.text = '';
            if (Number(content.size) > 0) call.noBody = true;
        }
        if (call.status === 0 && (response._error || entry._error)) call.failed = 'No answer';
        return call;
    }

    function decode(base64) {
        try {
            const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (e) {
            return null;
        }
    }

    const calls = (json) => json.log.entries.filter((e) => isObject(e) && isObject(e.request) && isObject(e.response)).map(callOf);

    function hosts(json) {
        const found = new Map();
        for (const e of json.log.entries) {
            if (!isObject(e) || !isObject(e.request) || !isObject(e.response)) continue;
            const host = FromCalls.hostOf(e.request.url);
            if (!host) continue;
            const row = found.get(host) || { host, calls: 0, api: 0 };
            row.calls++;
            if (isApi(e)) row.api++;
            found.set(host, row);
        }
        return Array.from(found.values()).sort((a, b) => b.api - a.api || b.calls - a.calls);
    }

    function convert(json, options) {
        const opts = options || {};
        const wanted = Array.isArray(opts.hosts) ? new Set(opts.hosts) : null;
        const all = calls(json);
        const picked = all.filter((c) => (opts.everything === true || c.api) && (!wanted || wanted.has(FromCalls.hostOf(c.url))));
        const made = FromCalls.rulesFromCalls(picked, { matcher: opts.matcher || global.SpliceTapMatcher, prefix: 'har_' });
        const warnings = [];
        const left = all.length - picked.length;
        if (left > 0) warnings.push({ name: 'HAR file', message: `${left} of ${all.length} calls were left out: the page's own files, or a site you did not choose` });
        if (made.noBody > 0) warnings.push({ name: 'HAR file', message: `${made.noBody} answers have no body in this file. In DevTools, use "Save all as HAR with content".` });
        if (made.signIn > 0) warnings.push({ name: 'HAR file', message: 'Sign-in headers and cookies were left out' });
        return { rules: made.rules, files: made.files, skipped: made.skipped, warnings };
    }

    const api = { detect, calls, hosts, convert };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapImporters = global.SpliceTapImporters || {};
    global.SpliceTapImporters.har = api;
})(typeof window !== 'undefined' ? window : globalThis);
