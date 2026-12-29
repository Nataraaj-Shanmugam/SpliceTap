/**
 * SpliceTap: a scenario as code for other tools (feature 31; UMD, pure).
 *
 *   exportCode({ tool, title, rules, start, watches, recording, fill })
 *     tool   'playwright' | 'msw' | 'cypress'
 *     rules  as they act: the scenario's, in order, values filled in (src/setup.js)
 *     fill   text -> text with {{uuid}} and the like filled in, once
 *   -> { name, text, cannot: [{ rule, reason }] }
 *
 * The three files have the same middle, one block for each rule; only the
 * part above it, which says how this tool answers a call, differs. What a tool
 * cannot say is listed in `cannot` and at the top of the file, never faked.
 */
(function (global) {
    'use strict';

    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const esc = (text) => String(text).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const quote = (text) => "'" + JSON.stringify(String(text)).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'").replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + "'";
    const js = (value) => (typeof value === 'string' ? quote(value) : JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'));
    const REQUEST_TOKEN = /{{\s*(?:request\.|counter)/;
    const FILE_MAX = 256 * 1024;

    /** A web address as the browser writes it: what is not ASCII is %-escaped. */
    const written = (text) => String(text).replace(/[^\x20-\x7e]+/g, (s) => encodeURIComponent(s));

    function regexOf(pattern, exact) {
        const flags = exact ? '' : 'i';
        if (pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/')) return new RegExp(pattern.slice(1, -1), flags).toString();
        const text = written(pattern);
        if (/^\**$/.test(text)) return null;
        if (!text.includes('*')) return `/${esc(text)}/${flags}`;
        const start = text.startsWith('*') ? '' : '^';
        const end = text.endsWith('*') ? '' : '$';
        return `/${start}${text.replace(/^\*+|\*+$/g, '').split(/\*+/).map(esc).join('.*')}${end}/${flags}`;
    }

    function textCheck(subject, test, exact) {
        const op = test.op || 'equals';
        const value = op === 'regex' ? String(test.value) : written(test.value === undefined ? '' : test.value);
        const flags = exact ? '' : 'i';
        const source = { equals: `^${esc(value)}$`, contains: esc(value), starts: '^' + esc(value), wildcard: `^${value.split('*').map(esc).join('.*')}$`, regex: null }[op];
        return `${source === null ? new RegExp(value, flags).toString() : `/${source}/${flags}`}.test(${subject})`;
    }

    /** The rule's conditions as one expression over `c`. `uses` collects the helpers it takes. */
    function conditionOf(match, uses, cannot) {
        const out = [];
        const exact = match.caseSensitive === true;
        const methods = Array.isArray(match.methods) && match.methods.length > 0 ? match.methods : match.method && match.method !== '*' ? [match.method] : [];
        const methodCheck = (list) => (list.length === 1 ? `c.method === ${js(list[0].toUpperCase())}` : `${JSON.stringify(list.map((m) => m.toUpperCase())).replace(/"/g, "'").replace(/,/g, ', ')}.includes(c.method)`);
        if (methods.length > 0 && !methods.includes('*')) out.push(methodCheck(methods));
        const url = regexOf(String(match.url || '*'), exact);
        if (url) out.push(`${url}.test(c.url)`);
        const partChecks = (parts) => {
            const list = [];
            if (parts.host) list.push(textCheck(/:/.test(String(parts.host.value)) ? 'new URL(c.url).host' : 'new URL(c.url).hostname', parts.host, exact));
            if (parts.path) list.push(textCheck('new URL(c.url).pathname', parts.path, exact));
            for (const q of parts.query || []) {
                const all = `new URL(c.url).searchParams.getAll(${js(q.name)})`;
                if (q.op === 'present') list.push(`${all}.length > 0`);
                else if (q.op === 'absent') list.push(`${all}.length === 0`);
                else list.push(exact ? `${all}.includes(${js(String(q.value))})` : `${all}.some((v) => v.toLowerCase() === ${js(String(q.value).toLowerCase())})`);
            }
            return list;
        };
        if (match.parts) out.push(...partChecks(match.parts));
        for (const not of match.not || []) {
            const inner = [];
            if (not.methods && not.methods.length > 0) inner.push(methodCheck(not.methods));
            const skip = not.url ? regexOf(not.url, exact) : null;
            if (skip) inner.push(`${skip}.test(c.url)`);
            if (not.parts) inner.push(...partChecks(not.parts));
            out.push(inner.length === 0 ? 'false' : `!(${inner.join(' && ')})`);
        }
        for (const [name, value] of Object.entries(match.headers || {})) out.push(`String(c.headers[${js(name.toLowerCase())}] || '').toLowerCase().includes(${js(String(value).toLowerCase())})`);
        for (const h of match.headerRules || []) {
            const it = `c.headers[${js(h.name.toLowerCase())}]`;
            if (h.op === 'absent') out.push(`${it} === undefined`);
            else if (h.op === 'present') out.push(`${it} !== undefined`);
            else if (h.op === 'contains') out.push(`String(${it} || '').toLowerCase().includes(${js(String(h.value).toLowerCase())})`);
            else out.push(`${it} === ${js(String(h.value))}`);
        }
        const g = match.graphql;
        if (isObject(g) && (g.operationName || g.type || g.hash || (g.variables || []).length > 0)) {
            uses.add('operation');
            if (g.operationName) out.push(`operation(c).name === ${js(g.operationName)}`);
            if (g.type) out.push(`operation(c).type === ${js(g.type)}`);
            if (g.hash) out.push(`operation(c).hash === ${js(g.hash)}`);
            for (const v of g.variables || []) {
                uses.add('valueAt');
                const it = `String(valueAt(operation(c).variables, ${js(v.path)}))`;
                out.push(v.operator === 'contains' ? `${it}.includes(${js(String(v.value))})` : `${it} === ${js(String(v.value))}`);
            }
        }
        if (isObject(match.payload)) {
            uses.add('valueAt');
            const it = `valueAt(json(c.body), ${js(match.payload.path)})`;
            const op = match.payload.operator || 'equals';
            if (op === 'exists') out.push(`${it} !== undefined`);
            else if (op === 'contains') out.push(`String(${it}).includes(${js(String(match.payload.value))})`);
            else out.push(`String(${it}) === ${js(String(match.payload.value))}`);
        }
        if (Array.isArray(match.pageDomains) && match.pageDomains.length > 0) cannot(`it acts only on pages of ${match.pageDomains.join(', ')}; here it acts wherever the test is`);
        return out;
    }

    const HELPERS = {
        json: `const json = (text) => { try { return JSON.parse(text); } catch (e) { return undefined; } };`,
        valueAt: `const valueAt = (value, path) => String(path).split(/[.[\\]]+/).filter(Boolean).reduce((v, key) => (v === null || v === undefined ? undefined : v[key]), value);`,
        operation: `/** The GraphQL operation a call makes: its name, type, variables and persisted query. */
const operation = (c) => {
    const sent = json(c.body) || Object.fromEntries(new URL(c.url).searchParams);
    const [, type, name] = /^\\s*(query|mutation|subscription)\\b\\s*(\\w+)?/.exec(sent.query || '') || [];
    const extra = (typeof sent.extensions === 'string' ? json(sent.extensions) : sent.extensions) || {};
    return {
        name: sent.operationName || name, type: type || (sent.query ? 'query' : undefined), hash: (extra.persistedQuery || {}).sha256Hash,
        variables: (typeof sent.variables === 'string' ? json(sent.variables) : sent.variables) || {}
    };
};`,
        merge: `/** JSON merge patch: null takes a member out. */
const merge = (value, patch) => {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
    const out = value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
    for (const [key, v] of Object.entries(patch)) {
        if (v === null) delete out[key];
        else out[key] = merge(out[key], v);
    }
    return out;
};`,
        places: `/** Every place a path like orders[*].price names: [the holder, the key]. */
const places = (value, path) => {
    let at = [[{ value }, 'value']];
    for (const key of path.split(/[.[\\]]+/).filter(Boolean)) {
        at = at.flatMap(([holder, own]) => {
            const v = holder[own];
            if (v === null || typeof v !== 'object') return [];
            return key === '*' ? Object.keys(v).map((k) => [v, k]) : key in v ? [[v, key]] : [];
        });
    }
    return at;
};`,
        emptyLists: `/** Every list in the top two levels, emptied. */
const emptyLists = (value, depth = 0) => (depth > 2 || value === null || typeof value !== 'object' ? value : Array.isArray(value) ? []
    : Object.fromEntries(Object.entries(value).map(([key, v]) => [key, emptyLists(v, depth + 1)])));`,
        query: `const query = (url, add, remove) => {
    const u = new URL(url);
    for (const name of remove) u.searchParams.delete(name);
    for (const [name, value] of add) u.searchParams.set(name, value);
    return u.href;
};`,
        bytes: `const bytes = (base64) => Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));`,
        nth: `const made = {};
/** How many calls this rule has seen, this one included. */
const nth = (rule) => (made[rule] = (made[rule] || 0) + 1);`
    };
    const NEEDS = { operation: ['json'], valueAt: ['json'] };

    /** ops of a patch as lines that change \`v\`; null when one of them cannot be said. */
    function opLines(ops, uses) {
        const lines = [];
        for (const op of ops) {
            if (op.op === 'emptyLists' && op.path === undefined) {
                uses.add('emptyLists');
                lines.push('v = emptyLists(v);');
                continue;
            }
            if (/\$first/.test(op.path)) return null;
            uses.add('places');
            const each = (what) => `for (const [o, k] of places(v, ${js(op.path)})) ${what}`;
            if (op.op === 'set') lines.push(each(`o[k] = ${js(op.value)};`));
            else if (op.op === 'null') lines.push(each('o[k] = null;'));
            else if (op.op === 'remove') lines.push(`for (const [o, k] of places(v, ${js(op.path)}).reverse()) Array.isArray(o) ? o.splice(k, 1) : delete o[k];`);
            else if (op.op === 'rename') lines.push(each(`{ o[${js(op.to)}] = o[k]; delete o[k]; }`));
            else if (op.op === 'first') lines.push(each(`if (Array.isArray(o[k])) o[k] = o[k].slice(0, ${Number(op.n)});`));
            else if (op.op === 'repeat') lines.push(each(`if (Array.isArray(o[k]) && o[k].length > 0) o[k] = Array.from({ length: ${Number(op.n)} }, (_, i) => o[k][i % o[k].length]);`));
            else if (op.op === 'emptyLists') lines.push(each('if (Array.isArray(o[k])) o[k] = [];'));
            else if (op.op === 'negate') lines.push(each("if (typeof o[k] === 'number') o[k] = -o[k];"));
            else if (op.op === 'type') lines.push(each("o[k] = typeof o[k] === 'number' ? String(o[k]) : 0;"));
            else return null;
        }
        return lines;
    }

    /** One answer as an expression that ends the handler, or null with the reason said. */
    function answerOf(r, ctx) {
        const { uses, cannot, tool, fill, files } = ctx;
        const kind = r.fault && r.fault.kind;
        if (kind === 'half' || kind === 'trickle') return cannot(`an answer that ${kind === 'half' ? 'breaks off half way' : 'trickles in'}: ${tool.label} takes whole answers`);
        if (r.stream) return cannot(`an answer that arrives in pieces: ${tool.label} takes whole answers`);
        if (r.sent === 'lost') return cannot('sending the call and then losing its answer');
        if (kind === 'offline') return 'fail()';
        if (kind === 'never') return tool.id === 'cypress' ? cannot('a call that never gets an answer') : 'never()';
        const wait = r.delay > 0 ? `, wait: ${r.delay}` : '';
        if (r.mode === 'code') {
            if (r.codeSees === 'answer') return cannot('code that is given the real answer');
            ctx.note(`its code runs in ${tool.runs}, not in the page`);
            return `coded(async (request) => {\n${String(r.code).split('\n').map((l) => '        ' + l).join('\n')}\n    }${r.delay > 0 ? ', ' + r.delay : ''})`;
        }
        if (r.mode === 'patch') {
            const lines = [];
            if (isObject(r.patch) && Object.keys(r.patch).length > 0) {
                uses.add('merge');
                lines.push(`v = merge(v, ${js(r.patch)});`);
            }
            const ops = opLines(r.ops || [], uses);
            if (ops === null) return cannot('one of its changes to the real answer');
            lines.push(...ops);
            const swaps = (r.replace || []).map((p) => (p.regex ? `.replace(${new RegExp(p.find, 'g')}, ${js(p.with)})` : `.split(${js(p.find)}).join(${js(p.with)})`)).join('');
            const change = [];
            if (r.patchStatus) change.push(`status: ${r.patchStatus}`);
            if (lines.length > 0) change.push(`value: (v) => {\n            ${lines.join('\n            ')}\n            return v;\n        }`);
            if (swaps) change.push(`text: (t) => t${swaps}`);
            return `real({ ${change.concat(r.delay > 0 ? `wait: ${r.delay}` : []).join(', ')} })`.replace('{  }', '{}');
        }
        const headers = Object.assign({}, r.headers);
        let body = null;
        if (r.file) {
            const file = (files || []).find((f) => f.id === r.file.id);
            if (!file || !file.base64 || file.base64.length > FILE_MAX * 1.4) return cannot('a file larger than 256 KB, or one that is missing');
            uses.add('bytes');
            if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = r.file.type || 'application/octet-stream';
            if (r.file.download) headers['Content-Disposition'] = `attachment; filename="${r.file.download.replace(/["\\\r\n]/g, '_')}"`;
            body = `bytes(${js(file.base64)})`;
        } else {
            let value = r.graphql !== undefined ? r.graphql : r.bodyText !== undefined && typeof r.body !== 'string' ? r.bodyText : r.body;
            const text = typeof value === 'string' ? value : JSON.stringify(value);
            if (text && text.includes('{{') && r.raw !== true) {
                if (REQUEST_TOKEN.test(text)) return cannot('values taken from the call ({{request...}} or {{counter}}) in its answer');
                ctx.note('its {{...}} values were filled in once, when this file was made');
                const filled = fill ? fill(text) : text;
                value = typeof value === 'string' ? filled : JSON.parse(filled);
            }
            body = value === undefined || value === null ? "''" : typeof value === 'string' ? js(value) : `JSON.stringify(${js(value)})`;
            if (typeof value !== 'string' && value !== undefined && value !== null && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
        }
        const own = r.statusText && !ctx.usualReason(r.statusCode, r.statusText);
        if (own && tool.id !== 'msw') ctx.note(`its status text "${r.statusText}" is left out: ${tool.label} has no place for one`);
        return `answer({ status: ${r.statusCode || 200}${own && tool.id === 'msw' ? `, statusText: ${js(r.statusText)}` : ''}, headers: ${js(headers)}, body: ${body}${wait} })`;
    }

    const TOOLS = {
        playwright: {
            id: 'playwright', label: 'Playwright', runs: 'the test process', file: '.spec.js',
            head: (title) => `const { test, expect } = require('@playwright/test');`,
            open: `/** Every call of the page, through the rules below. */
async function setUp(page) {
    await page.route('**/*', async (route) => {
        const request = route.request();
        const c = { url: request.url(), method: request.method(), headers: request.headers(), body: request.postData() || '' };
        const api = ['xhr', 'fetch', 'eventsource'].includes(request.resourceType());
        let to; let sent; let wait = 0; const put = {}; const back = {}; const drop = [];
        const later = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : undefined);
        const answer = async (r) => {
            await later(wait + (r.wait || 0));
            return route.fulfill({ status: r.status, headers: { 'access-control-allow-origin': '*', ...r.headers }, body: typeof r.body === 'string' ? r.body : Buffer.from(r.body) });
        };
        const fail = async () => { await later(wait); return route.abort('failed'); };
        const never = () => new Promise(() => {});
        const real = async (change) => {
            await later(wait + ((change && change.wait) || 0));
            const headers = { ...c.headers, ...put };
            for (const name of drop) delete headers[name];
            const asked = { url: to, postData: sent, headers };
            if (!to) delete asked.url;
            if (sent === undefined) delete asked.postData;
            if (!change && Object.keys(back).length === 0) return to || sent !== undefined || Object.keys(put).length + drop.length > 0 ? route.fulfill({ response: await route.fetch(asked) }) : route.fallback();
            const response = await route.fetch(asked);
            const came = { ...response.headers() };
            for (const [name, value] of Object.entries(back)) { if (value === null) delete came[name]; else came[name] = value; }
            return route.fulfill({ status: (change && change.status) || response.status(), headers: came, body: change && (change.value || change.text) ? changed(await response.text(), change) : await response.body() });
        };
`,
            indent: '        ', close: `        return real();
    });
}`
        },
        msw: {
            id: 'msw', label: 'MSW', runs: 'the process MSW runs in', file: '.handlers.js',
            head: () => `// MSW 2. In Node: setupServer(...handlers).listen({ onUnhandledRequest: 'bypass' }); in a page: setupWorker(...handlers).start().
const { http, HttpResponse, bypass } = require('msw');`,
            open: `/** Every call, through the rules below. One that no rule takes goes on to the network. */
const handlers = [
    http.all('*', async ({ request }) => {
        const c = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: await request.clone().text() };
        const api = true;
        let to; let sent; let wait = 0; const put = {}; const back = {}; const drop = [];
        const later = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : undefined);
        const answer = async (r) => {
            await later(wait + (r.wait || 0));
            return new HttpResponse([204, 205, 304].includes(r.status) ? null : r.body, { status: r.status, statusText: r.statusText, headers: r.headers });
        };
        const fail = async () => { await later(wait); return HttpResponse.error(); };
        const never = () => new Promise(() => {});
        const real = async (change) => {
            await later(wait + ((change && change.wait) || 0));
            const touched = change || to || sent !== undefined || Object.keys(put).length + Object.keys(back).length + drop.length > 0;
            if (!touched) return undefined;
            const headers = new Headers(c.headers);
            headers.delete('content-length');
            for (const [name, value] of Object.entries(put)) headers.set(name, value);
            for (const name of drop) headers.delete(name);
            const body = sent !== undefined ? sent : c.body;
            const response = await fetch(bypass(new Request(to || c.url, { method: c.method, headers, body: ['GET', 'HEAD'].includes(c.method) ? undefined : body })));
            const came = new Headers(response.headers);
            came.delete('content-encoding');
            came.delete('content-length');
            for (const [name, value] of Object.entries(back)) { if (value === null) came.delete(name); else came.set(name, value); }
            const text = await response.text();
            return new HttpResponse([204, 205, 304].includes(response.status) ? null : change && (change.value || change.text) ? changed(text, change) : text, { status: (change && change.status) || response.status, headers: came });
        };
`,
            indent: '        ', close: `        return real();
    })
];

module.exports = { handlers };`
        },
        cypress: {
            id: 'cypress', label: 'Cypress', runs: "Cypress's part of the browser", file: '.cy.js',
            head: () => '/* global cy, describe, it, Cypress */',
            open: `/** Every call of the page, through the rules below. */
function setUp() {
    cy.intercept('**', async (req) => {
        const c = { url: req.url, method: req.method, headers: req.headers, body: typeof req.body === 'string' ? req.body : JSON.stringify(req.body) || '' };
        const api = ['xhr', 'fetch'].includes(req.resourceType);
        let to; let sent; let wait = 0; const put = {}; const back = {}; const drop = [];
        const answer = (r) => req.reply({ statusCode: r.status, headers: { 'access-control-allow-origin': '*', ...r.headers }, body: typeof r.body === 'string' ? r.body : r.body.buffer, delay: wait + (r.wait || 0) });
        const fail = () => req.reply({ forceNetworkError: true });
        const real = (change) => {
            if (to) req.url = to;
            if (sent !== undefined) req.body = sent;
            Object.assign(req.headers, put);
            for (const name of drop) delete req.headers[name];
            const ms = wait + ((change && change.wait) || 0);
            if (!change && ms === 0 && Object.keys(back).length === 0) return undefined;
            return req.continue((res) => {
                for (const [name, value] of Object.entries(back)) { if (value === null) delete res.headers[name]; else res.headers[name] = value; }
                if (change && change.status) res.statusCode = change.status;
                if (change && (change.value || change.text)) {
                    // Cypress joins a changed JSON body with the one that came, so
                    // an emptied list would be full again: it is sent whole instead.
                    const text = changed(typeof res.body === 'string' ? res.body : JSON.stringify(res.body), change);
                    const headers = { ...res.headers };
                    for (const name of ['content-length', 'content-encoding', 'transfer-encoding']) delete headers[name];
                    return res.send({ statusCode: res.statusCode, headers, body: text, delay: ms });
                }
                if (ms > 0) res.setDelay(ms);
                return undefined;
            });
        };
`,
            indent: '        ', close: `        return real();
    });
}`
        }
    };
    const CHANGED = `const changed = (text, change) => {
    let out = text;
    if (change.value && json(out) !== undefined) out = JSON.stringify(change.value(json(out)));
    return change.text ? change.text(out) : out;
};`;
    const CODED = `        const coded = async (run, ms) => {
            const r = await run({ url: c.url, method: c.method, headers: c.headers, body: c.body });
            const whole = r !== null && typeof r === 'object' && (r.status !== undefined || r.statusCode !== undefined);
            const body = whole ? r.body : r;
            return answer({ status: whole ? r.status || r.statusCode : 200, headers: (whole && r.headers) || { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body === undefined ? null : body), wait: ms });
        };
`;

    /** The lines of one rule inside the handler, or null when the tool cannot say it. */
    function ruleLines(rule, ctx) {
        const { uses, cannot } = ctx;
        const type = rule.type || 'mock';
        const everything = rule.appliesTo === 'all' || type === 'headers' || type === 'queryparams';
        const match = rule.match || {};
        let when;
        try {
            when = conditionOf(match, uses, ctx.note);
        } catch (e) {
            return cannot('its address: the pattern cannot be read');
        }
        if (!everything) when.unshift('api'); // a rule for fetch and XHR calls leaves pages, scripts and pictures alone
        const lines = [];
        const act = (what) => {
            const f = match.callFilter;
            const id = js(rule.id);
            if (isObject(f)) {
                uses.add('nth');
                when.push({ first: `nth(${id}) <= ${f.n}`, after: `nth(${id}) > ${f.n}`, every: `nth(${id}) % ${f.n} === 0` }[f.mode]);
            }
            lines.push(`if (${when.join(' && ') || 'true'}) ${what}`);
            return lines;
        };
        if (type === 'socket') return cannot('a live connection');
        if (type === 'block') return act('return fail();');
        if (type === 'delay') return act(rule.then === 'continue' ? `wait = wait || ${rule.delayMs};` : `{ wait = wait || ${rule.delayMs}; return real(); }`) // the first of a kind acts;
        if (type === 'redirect') {
            const d = rule.redirect;
            let to;
            if (d.via === 'splicetap') {
                const strip = d.stripPath ? `.replace(${new RegExp('^' + esc(d.stripPath))}, '')` : '';
                to = `${js(String(d.destination).replace(/\/$/, '') + (d.addPath || ''))} + new URL(c.url).pathname${strip} + new URL(c.url).search`;
                ctx.note('the call to your own server is made by ' + ctx.tool.runs);
            } else if (Array.isArray(d.replace)) to = 'c.url' + d.replace.map((p) => (p.regex ? `.replace(${new RegExp(p.find, 'g')}, ${js(p.with)})` : `.split(${js(p.find)}).join(${js(p.with)})`)).join('');
            else if (/\$\d/.test(d.destination) && /^\/.+\/$/.test(match.url)) to = `c.url.match(${regexOf(match.url, match.caseSensitive === true)}).reduce((text, part, i) => (i === 0 ? text : text.split('$' + i).join(part || '')), ${js(d.destination)})`;
            else to = js(d.destination);
            return act(rule.then === 'continue' ? `to = to || ${to};` : `{ to = to || ${to}; return real(); }`);
        }
        if (type === 'headers') {
            const parts = [];
            for (const h of (rule.headersMod && rule.headersMod.request) || []) parts.push(h.op === 'remove' ? `drop.push(${js(h.name.toLowerCase())});` : `put[${js(h.name.toLowerCase())}] = ${js(h.value)};`);
            for (const h of (rule.headersMod && rule.headersMod.response) || []) parts.push(`back[${js(h.name.toLowerCase())}] = ${h.op === 'remove' ? 'null' : js(h.value)};`);
            return act(`{ ${parts.join(' ')} }`);
        }
        if (type === 'queryparams') {
            uses.add('query');
            const q = rule.queryParams || {};
            if (q.removeAll) return act("to = (to || c.url).split('?')[0];");
            return act(`to = query(to || c.url, ${js((q.add || []).map((p) => [p.key, p.value]))}, ${js(q.remove || [])});`);
        }
        if (type === 'requestBody') {
            const b = rule.requestBody;
            if (b.mode === 'code') return cannot('code that rewrites what is sent');
            if (b.mode === 'patch') {
                uses.add('merge');
                uses.add('json');
                return act(`if (json(c.body) !== undefined) c.body = sent = JSON.stringify(merge(json(c.body), ${js(b.patch)}));`);
            }
            return act(`c.body = sent = ${js(b.bodyText !== undefined && typeof b.body !== 'string' ? b.bodyText : typeof b.body === 'string' ? b.body : JSON.stringify(b.body))};`);
        }
        const r = rule.response;
        if (r.steps && Array.isArray(r.variants)) {
            const list = r.steps.list;
            if (list.some((s, i) => (s.until ? s.until.kind !== 'calls' : i < list.length - 1))) return cannot('answers that change after a time or after another call');
            if (r.steps.end === 'next') return cannot('answers in order that then leave the call to the next rule');
            uses.add('nth');
            const answers = [];
            for (const s of list) {
                const variant = r.variants.find((v) => v.id === s.variant);
                const text = variant && answerOf(variant, ctx);
                if (!text) return null;
                answers.push([s.until ? s.until.n : null, text]);
            }
            const all = answers.reduce((sum, [n]) => sum + (n || 0), 0);
            const body = [`const n = ${r.steps.end === 'again' ? `(nth(${js(rule.id)}) - 1) % ${all} + 1` : `nth(${js(rule.id)})`};`];
            let upTo = 0;
            answers.forEach(([n, text], i) => {
                if (n === null || (i === answers.length - 1 && r.steps.end === 'stay')) body.push(`return ${text};`);
                else body.push(`if (n <= ${upTo += n}) return ${text};`);
            });
            if (r.steps.end === 'real') body.push('return real();');
            return act(`{\n    ${body.join('\n    ')}\n}`);
        }
        const text = answerOf(r, ctx);
        return text ? act(`return ${text};`) : null;
    }

    function watchLines(watches, cannot) {
        const out = [];
        for (const watch of watches || []) {
            const uses = new Set();
            const when = conditionOf(watch.match || {}, uses, () => {}).join(' && ') || 'true';
            if (uses.size > 0) { cannot(watch.name, 'a check that looks inside the call'); continue; }
            const name = js(watch.name);
            out.push(`const of${out.length} = calls.filter((c) => ${when});`);
            const it = `of${out.length - 1}`;
            const lines = [];
            for (const check of watch.checks || []) {
                if (check.kind === 'count') lines.push(`expect(${it}.length, ${name}).${{ atLeast: 'toBeGreaterThanOrEqual', atMost: 'toBeLessThanOrEqual' }[check.op] || 'toBe'}(${Number(check.n)});`);
                else if (check.kind === 'status') lines.push(`for (const c of ${it}) expect(c.status, ${name}).toBe(${Number(check.value)});`);
                else if (check.kind === 'body') lines.push(`for (const c of ${it}) expect(JSON.parse(c.body), ${name}).toHaveProperty(${js(check.path)}${check.op === 'equals' ? ', ' + js(check.value) : ''});`);
                else cannot(watch.name, check.kind === 'time' ? 'a check on how long the call took' : 'a check on the answer');
            }
            out[out.length - 1] += '\n    ' + lines.join('\n    ');
        }
        return out;
    }

    function exportCode(options) {
        const tool = TOOLS[options.tool];
        if (!tool) throw new Error('Which tool?');
        const title = String(options.title || 'SpliceTap').replace(/[\r\n\u2028\u2029]+/g, ' ');
        const cannot = [];
        const notes = [];
        const uses = new Set();
        const templates = global.SpliceTapPatch || (typeof require === 'function' ? require('../patch.js') : null);
        const rules = (options.rules || []).filter((r) => r && r.enabled !== false);
        // What is sent, headers and query come first: they do not decide who answers.
        const first = rules.filter((r) => ['requestBody', 'headers', 'queryparams'].includes(r.type));
        const blocks = [];
        for (const rule of first.concat(rules.filter((r) => !first.includes(r)))) {
            const name = String(rule.name || rule.id).replace(/[\r\n\u2028\u2029]+/g, ' ');
            const ctx = {
                uses, tool, fill: options.fill, files: options.files,
                cannot: (reason) => { cannot.push({ rule: name, reason }); return null; },
                note: (reason) => { notes.push({ rule: name, reason }); },
                usualReason: (code, text) => !templates || templates.reasonPhrase(code) === text
            };
            const lines = ruleLines(rule, ctx);
            blocks.push(`// ${name}` + (lines ? '\n' + lines.join('\n') : `: left out, see the top of this file`));
        }
        if (options.shaky) cannot.push({ rule: 'Shaky network', reason: 'failures that come at random' });
        if (options.recording) cannot.push({ rule: options.recording, reason: `a recording played back: export it as a HAR file${tool.id === 'playwright' ? ' and use page.routeFromHAR()' : ''}` });
        const body = blocks.join('\n');
        const indented = body.split('\n').map((line) => (line ? tool.indent + line : line)).join('\n');

        const checks = tool.id === 'playwright' ? watchLines(options.watches, (rule, reason) => cannot.push({ rule, reason })) : [];
        if (tool.id !== 'playwright' && (options.watches || []).length > 0) cannot.push({ rule: 'Checks on calls', reason: 'they are written for Playwright only' });

        if (/changed\(/.test(tool.open) && /real\(\{[^}]*(?:value|text):/.test(body)) uses.add('json');
        for (const helper of Array.from(uses)) for (const need of NEEDS[helper] || []) uses.add(need);
        const parts = [];
        const about = [`${title}, made by SpliceTap`];
        if (cannot.length > 0) about.push('', `Left out, because ${tool.label} cannot say it:`, ...cannot.map((c) => `  ${c.rule}: ${c.reason}`));
        if (notes.length > 0) about.push('', 'Good to know:', ...notes.map((n) => `  ${n.rule}: ${n.reason}`));
        parts.push('/*\n' + about.map((l) => (' * ' + l.replace(/\*\//g, '* /')).trimEnd()).join('\n') + '\n */', tool.head(title));
        uses.add('json');
        for (const name of Object.keys(HELPERS)) if (uses.has(name)) parts.push(HELPERS[name]);
        parts.push(CHANGED);
        const open = tool.open + (/\bcoded\(/.test(body) ? CODED : '');
        parts.push(`${open}\n${indented}\n${tool.close}`);
        if (tool.id === 'playwright') {
            const start = options.start ? `await page.goto(${js(options.start)});` : "await page.goto('/'); // the page to open: put its address here";
            const watching = checks.length > 0 ? `    const calls = [];
    page.on('request', async (r) => {
        if (r.redirectedFrom()) return;
        const call = { url: r.url(), method: r.method(), headers: r.headers(), body: r.postData() || '', status: 0 };
        calls.push(call);
        const answer = await r.response().catch(() => null);
        if (answer) call.status = answer.status();
    });
` : '';
            parts.push(`module.exports = { setUp };

test(${js(title)}, async ({ page }) => {
${watching}    await setUp(page);
    ${start}
    // What the page should show, for example:
    // await expect(page.getByRole('alert')).toBeVisible();
${checks.length > 0 ? "\n    await page.waitForTimeout(1000); // so that a late second call counts too\n" : ''}${checks.map((l) => '\n    ' + l).join('\n')}${checks.length > 0 ? '\n' : ''}});`);
            if (checks.length === 0) parts[1] = parts[1].replace('test, expect', 'test');
        } else if (tool.id === 'cypress') {
            parts.push(`describe(${js(title)}, () => {
    it('works', () => {
        setUp();
        cy.visit(${options.start ? js(options.start) : "'/'"});
        // What the page should show, for example:
        // cy.get('[role=alert]').should('be.visible');
    });
});`);
        }
        const name = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'splicetap';
        return { name: name + tool.file, text: parts.join('\n\n') + '\n', cannot, notes };
    }

    const api = { exportCode, TOOLS: Object.values(TOOLS).map((t) => ({ id: t.id, label: t.label })), HELPERS, regexOf };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapExporters = Object.assign(global.SpliceTapExporters || {}, { code: api });
})(typeof window !== 'undefined' ? window : globalThis);
