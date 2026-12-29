/**
 * SpliceTap: Postman collections 2.0 and 2.1 with saved examples (feature 32;
 * UMD). The published schema: schema.getpostman.com/json/collection/v2.1.0.
 *
 * Each request with saved examples becomes one mock with an answer per
 * example. Postman's {{variables}} become environment values (feature 18) in
 * an environment named after the collection.
 */
(function (global) {
    'use strict';

    const FromCalls = global.SpliceTapFromCalls || (typeof require === 'function' ? require('../from-calls') : null);
    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const SCHEMA = /schema\.(?:getpostman|postman)\.com\/json\/collection\/v2\.[01]/;

    const collectionOf = (json) => (isObject(json) && isObject(json.collection) && json.collection.info ? json.collection : json);

    function requests(items, folder, out) {
        for (const item of Array.isArray(items) ? items : []) {
            if (!isObject(item)) continue;
            if (Array.isArray(item.item)) requests(item.item, folder.concat(String(item.name || '')), out);
            else if (item.request) out.push({ item, folder });
        }
        return out;
    }

    function detect(json) {
        const c = collectionOf(json);
        if (!isObject(c) || !isObject(c.info) || !Array.isArray(c.item)) return null;
        if (!SCHEMA.test(String(c.info.schema || '')) && !c.info._postman_id) return null;
        return { count: requests(c.item, [], []).length };
    }

    // SpliceTap's names: letters, digits, _ and -.
    const valueName = (name) => name.trim().replace(/^\$/, '').replace(/[^\w-]+/g, '_').replace(/^(?=[^A-Za-z_])/, 'v_').slice(0, 64);

    function convert(json) {
        const c = collectionOf(json);
        const title = String(c.info.name || 'Postman').slice(0, 60);
        const values = new Map();
        for (const v of Array.isArray(c.variable) ? c.variable : []) {
            if (isObject(v) && (v.key || v.id)) values.set(valueName(String(v.key || v.id)), { value: v.value === undefined || v.value === null ? '' : String(v.value), secret: v.type === 'secret' });
        }
        const used = new Set();
        const tokens = (text) => String(text).replace(/{{([^{}]+)}}/g, (whole, name) => {
            const own = valueName(name);
            used.add(own);
            return `{{env.${own}}}`;
        });
        const rules = [];
        const skipped = [];
        const warnings = [];
        for (const { item, folder } of requests(c.item, [], [])) {
            const request = typeof item.request === 'string' ? { url: item.request, method: 'GET' } : item.request;
            const name = folder.concat(String(item.name || 'Request')).join(' / ').slice(0, 120);
            const examples = (Array.isArray(item.response) ? item.response : []).filter((r) => isObject(r) && Number(r.code) >= 200 && Number(r.code) <= 599);
            if (examples.length === 0) {
                skipped.push({ name, reason: 'It has no saved example, so there is nothing to answer with' });
                continue;
            }
            const raw = typeof request.url === 'string' ? request.url : (isObject(request.url) && request.url.raw) || '';
            if (!raw) {
                skipped.push({ name, reason: 'It has no address' });
                continue;
            }
            const match = { url: addressPattern(tokens(raw)), method: String(request.method || 'GET').toUpperCase() };
            const variants = examples.slice(0, 20).map((r, i) => {
                const headers = {};
                for (const h of Array.isArray(r.header) ? r.header : []) if (isObject(h) && h.key && !h.disabled) headers[h.key] = String(h.value);
                const made = FromCalls.responseOf({ status: Number(r.code), statusText: r.status, headers, text: typeof r.body === 'string' ? r.body : '', url: raw }, []).response;
                return Object.assign({ id: 'a' + (i + 1), name: String(r.name || `Answer ${i + 1}`).slice(0, 100) }, made);
            });
            if (examples.length > 20) warnings.push({ name, message: 'It has more than 20 examples: the first 20 were taken' });
            const { id: active, name: _name, ...first } = variants[0];
            const response = variants.length === 1 ? first : Object.assign(first, { variants, active });
            rules.push({ id: 'postman_' + FromCalls.fingerprint(JSON.stringify([name, match])), name, enabled: true, type: 'mock', match, response });
        }
        const environments = { names: [], values: [], sites: [] };
        if (used.size > 0) {
            environments.names.push(title);
            for (const name of used) {
                const known = values.get(name);
                if (known && known.secret) environments.values.push({ name, secret: true });
                else environments.values.push({ name, values: { [title]: known ? known.value.replace(/\/+$/, '') : '' } });
            }
            const empty = Array.from(used).filter((n) => !values.has(n) || values.get(n).value === '');
            if (empty.length > 0) warnings.push({ name: title, message: `Give a value to: ${empty.join(', ')}. Rules that use one without a value do nothing.` });
        }
        return { rules, skipped, warnings, environments, name: title };
    }

    /** The address as a pattern that matches exactly it, `:id` parts and the query left open. */
    function addressPattern(raw) {
        const address = raw.split(/[?#]/)[0].replace(/\/+$/, '');
        const parts = address.split(/({{env\.[^{}]+}})/).map((part) => (part.startsWith('{{env.') ? part
            : FromCalls.escapeRegex(part).replace(/\\\/:[A-Za-z_][\w-]*/g, '\\/[^\\/?#]+')));
        const start = /^(?:[a-z][a-z0-9+.-]*:\/\/|{{env\.)/i.test(address) ? '' : '(?:https?:\\/\\/)?';
        return `/^${start}${parts.join('')}\\/?(?:[?#].*)?$/`;
    }

    const api = { detect, convert, addressPattern };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapImporters = global.SpliceTapImporters || {};
    global.SpliceTapImporters.postman = api;
})(typeof window !== 'undefined' ? window : globalThis);
