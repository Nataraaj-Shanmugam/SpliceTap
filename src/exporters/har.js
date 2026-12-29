/**
 * SpliceTap: a recording, or a scenario's plain answers, as a HAR 1.2 file
 * (feature 31; UMD, pure). Playwright's routeFromHAR, Chrome's network panel
 * and other tools read it.
 *
 *   exportHar({ recording, rules, base, app, bodyOf }) -> { text, cannot }
 *     recording  { name, at, calls } as service_worker/recorder.js keeps it
 *     rules      or: rules as they act; only those with one plain address fit
 *     bodyOf     (id) -> { base64 } of a file kept apart
 */
(function (global) {
    'use strict';

    const pairs = (headers) => Object.entries(headers || {}).map(([name, value]) => ({ name, value: String(value) }));
    const typeOf = (headers) => { const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === 'content-type'); return key ? String(headers[key]) : ''; };
    const iso = (at) => new Date(typeof at === 'number' ? at : Date.parse(at) || 0).toISOString();

    /** Server-sent events as they were on the wire. */
    const wire = (items) => items.map((i) => (i.event ? `event: ${i.event}\n` : '') + (i.id !== undefined ? `id: ${i.id}\n` : '') + String(i.data).split('\n').map((l) => `data: ${l}\n`).join('') + '\n').join('');

    function entry(call, cannot, bodyOf) {
        const r = call.response;
        if (!r) return cannot(call.note || 'its answer could not be kept');
        if (r.fault) return cannot('it got no answer, and a HAR file has no place for that');
        const query = [];
        try { new URL(call.url).searchParams.forEach((value, name) => query.push({ name, value })); } catch (e) { return cannot('its address is not a whole one'); }
        const content = { size: 0, mimeType: typeOf(r.headers) || 'application/octet-stream' };
        if (r.file) {
            const file = bodyOf ? bodyOf(r.file.id) : null;
            if (!file) return cannot('its file is missing');
            Object.assign(content, { size: r.file.size, text: file.base64, encoding: 'base64', mimeType: typeOf(r.headers) || r.file.type || 'application/octet-stream' });
        } else {
            const value = r.stream ? (r.stream.kind === 'sse' ? wire(r.stream.items) : r.stream.items.map((i) => i.data).join('')) : r.bodyText !== undefined && typeof r.body !== 'string' ? r.bodyText : r.body;
            content.text = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
            content.size = new TextEncoder().encode(content.text).length;
        }
        const request = { method: call.method, url: call.url, httpVersion: 'HTTP/1.1', cookies: [], headers: pairs(call.requestHeaders), queryString: query, headersSize: -1, bodySize: -1 };
        if (typeof call.requestBody === 'string') {
            const type = /^\s*[[{]/.test(call.requestBody) ? 'application/json' : 'text/plain';
            request.postData = { mimeType: type, text: call.requestBody };
            if (!request.headers.some((h) => h.name.toLowerCase() === 'content-type')) request.headers.push({ name: 'content-type', value: type });
        }
        const ms = Math.max(0, Number(call.ms) || Number(r.delay) || 0);
        return {
            startedDateTime: iso(call.at), time: ms, request,
            response: { status: r.statusCode || 200, statusText: r.statusText || '', httpVersion: 'HTTP/1.1', cookies: [], headers: pairs(r.headers), content, redirectURL: '', headersSize: -1, bodySize: -1 },
            cache: {}, timings: { send: 0, wait: ms, receive: 0 }
        };
    }

    /** The one address a rule's pattern names, or null. */
    function plainAddress(rule) {
        const m = rule.match || {};
        if (m.parts || m.not || m.headers || m.headerRules || m.graphql || m.payload || m.callFilter || /[*]|^\/.*\/$/.test(m.url || '*')) return null;
        try { return new URL(m.url).href; } catch (e) { return null; }
    }

    function exportHar(options) {
        const cannot = [];
        const entries = [];
        const calls = options.recording ? options.recording.calls : [];
        for (const rule of options.recording ? [] : options.rules || []) {
            const url = (rule.type || 'mock') === 'mock' && rule.response && rule.response.mode === 'static' && !rule.response.steps && !rule.response.stream ? plainAddress(rule) : null;
            if (!url) cannot.push({ rule: rule.name, reason: 'a HAR file holds answers to whole addresses, and this rule is more than that' });
            else calls.push({ method: rule.match.method && rule.match.method !== '*' ? rule.match.method : 'GET', url, response: rule.response, at: 0, name: rule.name });
        }
        for (const call of calls) {
            const made = entry(call, (reason) => { cannot.push({ rule: call.name || `${call.method} ${call.url}`, reason }); return null; }, options.bodyOf);
            if (made) entries.push(made);
        }
        const har = { log: { version: '1.2', creator: { name: 'SpliceTap', version: options.app || '' }, pages: [], entries } };
        return { text: JSON.stringify(har, null, 2) + '\n', cannot, entries: entries.length };
    }

    const api = { exportHar };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapExporters = Object.assign(global.SpliceTapExporters || {}, { har: api });
})(typeof window !== 'undefined' ? window : globalThis);
