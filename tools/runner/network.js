/**
 * Chrome's network rules (declarativeNetRequest) carried out with Playwright's
 * routing: headers, query parameters, block and redirect of any request. The
 * rules themselves come from the extension's own translation
 * (service_worker/dnr.js); only what Chrome does with them is here.
 */
'use strict';

const RANK = { allow: 5, allowAllRequests: 4, block: 3, upgradeScheme: 2, redirect: 1 };
const TYPES = {
    stylesheet: 'stylesheet', image: 'image', media: 'media', texttrack: 'media', font: 'font', script: 'script', xhr: 'xmlhttprequest', fetch: 'xmlhttprequest', eventsource: 'xmlhttprequest',
    ping: 'ping', beacon: 'ping', cspviolationreport: 'csp_report', websocket: 'websocket'
};

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch (e) { return ''; } };
const under = (host, domains) => domains.some((d) => host === d || host.endsWith('.' + d));

/** Chrome's urlFilter: *, ^ (a separator or the end), | at an end, || at a host. */
function filterRegex(filter, exact) {
    let text = filter;
    let start = '';
    let end = '';
    if (text.startsWith('||')) {
        start = '^[a-z][a-z0-9+.-]*:/+(?:[^/?#]*[.@])?';
        text = text.slice(2);
    } else if (text.startsWith('|')) {
        start = '^';
        text = text.slice(1);
    }
    if (text.endsWith('|')) {
        end = '$';
        text = text.slice(0, -1);
    }
    const body = text.replace(/[.*+?^${}()|[\]\\/]/g, (c) => (c === '*' ? '.*' : c === '^' ? '(?:[^\\w.%-]|$)' : '\\' + c));
    return new RegExp(start + body + end, exact ? '' : 'i');
}

const compiled = new WeakMap();
function patternOf(condition) {
    if (!compiled.has(condition)) {
        const exact = condition.isUrlFilterCaseSensitive === true;
        compiled.set(condition, condition.regexFilter ? new RegExp(condition.regexFilter, exact ? '' : 'i') : condition.urlFilter ? filterRegex(condition.urlFilter, exact) : null);
    }
    return compiled.get(condition);
}

/** request: { url, method, type, tabId, initiator } */
function applies(rule, request) {
    const c = rule.condition;
    if (c.tabIds && !c.tabIds.includes(request.tabId)) return false;
    if (c.excludedTabIds && c.excludedTabIds.includes(request.tabId)) return false;
    if (c.resourceTypes ? !c.resourceTypes.includes(request.type) : c.excludedResourceTypes ? c.excludedResourceTypes.includes(request.type) : request.type === 'main_frame') return false;
    const method = request.method.toLowerCase();
    if (c.requestMethods && !c.requestMethods.includes(method)) return false;
    if (c.excludedRequestMethods && c.excludedRequestMethods.includes(method)) return false;
    const host = hostOf(request.url);
    if (c.requestDomains && !under(host, c.requestDomains)) return false;
    if (c.excludedRequestDomains && under(host, c.excludedRequestDomains)) return false;
    const from = hostOf(request.initiator || '');
    if (c.initiatorDomains && !(from && under(from, c.initiatorDomains))) return false;
    if (c.excludedInitiatorDomains && from && under(from, c.excludedInitiatorDomains)) return false;
    const pattern = patternOf(c);
    return !pattern || pattern.test(request.url.split('#')[0]);
}

function redirectTo(action, condition, url) {
    const r = action.redirect;
    if (r.url) return r.url;
    if (r.regexSubstitution !== undefined) {
        const m = patternOf(condition).exec(url);
        return m ? url.replace(m[0], () => r.regexSubstitution.replace(/\\(\\|\d)/g, (all, d) => (d === '\\' ? '\\' : m[Number(d)] || ''))) : url;
    }
    if (!r.transform) return url;
    const u = new URL(url);
    const t = r.transform;
    if (t.scheme) u.protocol = t.scheme + ':';
    if (t.host) u.hostname = t.host;
    if (t.port !== undefined) u.port = t.port;
    if (t.path !== undefined) u.pathname = t.path;
    if (t.query !== undefined) u.search = t.query;
    if (t.queryTransform) {
        for (const name of t.queryTransform.removeParams || []) u.searchParams.delete(name);
        for (const p of t.queryTransform.addOrReplaceParams || []) {
            if (u.searchParams.has(p.key)) u.searchParams.set(p.key, p.value);
            else if (!p.replaceOnly) u.searchParams.append(p.key, p.value);
        }
    }
    return u.href;
}

/** `list` of [name, value]; a stronger rule's word on a header stands. */
function changeHeaders(headers, rules, side) {
    const said = new Map();
    let out = headers;
    for (const rule of rules) {
        for (const op of rule.action[side] || []) {
            const name = op.header.toLowerCase();
            const before = said.get(name);
            if (before === 'remove' || (before && op.operation !== 'append')) continue;
            if (op.operation === 'remove') out = out.filter(([n]) => n.toLowerCase() !== name);
            else if (op.operation === 'set') out = out.filter(([n]) => n.toLowerCase() !== name).concat([[name, op.value]]);
            else out = out.concat([[name, op.value]]);
            said.set(name, before || op.operation);
        }
    }
    return out;
}

/** What the rules do to one request: { block } or { url, request: [rules], response: [rules], used }. */
function decide(rules, request) {
    let url = request.url;
    const used = [];
    for (let round = 0; ; round++) {
        const now = Object.assign({}, request, { url });
        const found = rules.filter((r) => applies(r, now)).sort((a, b) => (b.priority || 1) - (a.priority || 1) || (RANK[b.action.type] || 0) - (RANK[a.action.type] || 0));
        const first = found.find((r) => RANK[r.action.type]);
        if (first && first.action.type === 'block') return { block: true, used: used.concat(first.id) };
        if (first && first.action.type === 'redirect' && round < 10) {
            const next = redirectTo(first.action, first.condition, url);
            if (next !== url) {
                url = next;
                used.push(first.id);
                continue;
            }
        }
        const floor = first && first.action.type.startsWith('allow') ? first.priority || 1 : 0;
        const headers = found.filter((r) => r.action.type === 'modifyHeaders' && (r.priority || 1) > floor);
        return { url, used: used.concat(headers.map((r) => r.id)), request: headers.filter((r) => r.action.requestHeaders), response: headers.filter((r) => r.action.responseHeaders) };
    }
}

/** One of Playwright's routes, through the rules. */
async function carryOut(route, rules, tabId, onUsed) {
    const request = route.request();
    let frame = null;
    try { frame = request.frame(); } catch (e) { /* a worker's */ }
    const top = !!frame && !frame.parentFrame();
    const navigation = request.isNavigationRequest();
    const type = navigation ? (top ? 'main_frame' : 'sub_frame') : TYPES[request.resourceType()] || 'other';
    const url = request.url();
    const got = decide(rules, { url, method: request.method(), type, tabId, initiator: navigation && top ? '' : frame ? (navigation ? frame.parentFrame().url() : frame.url()) : '' });
    if (got.used.length > 0) onUsed(got.used);
    if (got.block) return route.abort('blockedbyclient');
    const other = got.url !== url;
    // An address the page is to see, or one of another kind (http to https), takes a real redirect.
    if (other && (navigation || new URL(got.url).protocol !== new URL(url).protocol)) {
        const origin = await request.headerValue('origin');
        return route.fulfill({ status: 307, headers: Object.assign({ location: got.url }, origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : null) });
    }
    if (!other && got.request.length === 0 && got.response.length === 0) return route.fallback();
    const change = {};
    if (other) change.url = got.url;
    if (got.request.length > 0) {
        const headers = {};
        for (const [name, value] of changeHeaders(Object.entries(await request.allHeaders()), got.request, 'requestHeaders')) headers[name.toLowerCase()] = headers[name.toLowerCase()] === undefined ? value : `${headers[name.toLowerCase()]}, ${value}`;
        change.headers = headers;
    }
    if (got.response.length === 0) return route.continue(change);
    const response = await route.fetch(Object.assign({ maxRedirects: 0 }, change));
    const headers = {};
    for (const [name, value] of changeHeaders(response.headersArray().map((h) => [h.name, h.value]), got.response, 'responseHeaders')) {
        const key = name.toLowerCase();
        headers[key] = headers[key] === undefined ? value : `${headers[key]}${key === 'set-cookie' ? '\n' : ', '}${value}`;
    }
    return route.fulfill({ response, headers });
}

module.exports = { decide, carryOut, filterRegex, changeHeaders, redirectTo };
