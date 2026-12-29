/**
 * SpliceTap: a rule read back in words (features 6 and 8; UMD, pure).
 *
 *   calls(match)  "GET or HEAD calls to api.shop.in whose path is /orders and page is 2, except /export"
 *   does(rule)    "Answers 500"
 */
(function (global) {
    'use strict';

    const or = (list) => (list.length < 2 ? list.join('') : list.slice(0, -1).join(', ') + ' or ' + list[list.length - 1]);
    const and = (list) => (list.length < 2 ? list.join('') : list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1]);
    const WORDS = { equals: 'is', contains: 'contains', starts: 'starts with', wildcard: 'looks like', regex: 'matches', present: 'is there', absent: 'is not there' };
    const test = (name, t) => `${name} ${WORDS[t.op || 'equals']}${t.op === 'present' || t.op === 'absent' ? '' : ' ' + (t.op === 'regex' ? `/${t.value}/` : t.value === '' ? 'empty' : t.value)}`;

    function calls(match) {
        const m = match || {};
        const methods = Array.isArray(m.methods) && m.methods.length > 0 ? m.methods : m.method && m.method !== '*' ? [m.method] : [];
        const parts = m.parts || {};
        let out = methods.length > 0 ? `${or(methods)} calls` : 'All calls';
        if (parts.host) out += parts.host.op === 'equals' || !parts.host.op ? ` to ${parts.host.value}` : ` whose ${test('host', parts.host)}`;
        const url = m.url && !/^\*+$/.test(m.url) ? m.url : null;
        if (url) out += ` ${parts.host ? 'and ' : ''}whose address ${url.startsWith('/') && url.endsWith('/') && url.length > 2 ? 'matches' : url.includes('*') ? 'looks like' : 'contains'} ${url}`;
        const more = [];
        if (parts.path) more.push(test('path', parts.path));
        for (const q of parts.query || []) more.push(test(q.name, q));
        for (const h of m.headerRules || []) more.push(test(`the header ${h.name}`, h));
        for (const [name, value] of Object.entries(m.headers || {})) more.push(`the header ${name} contains ${value}`);
        const g = m.graphql;
        if (g && (g.operationName || g.type)) more.push(`the GraphQL ${g.type || 'operation'} is ${g.operationName || 'any'}`);
        for (const v of (g && g.variables) || []) more.push(test(`variable ${v.path}`, { op: v.operator, value: v.value }));
        if (g && g.hash) more.push(`the persisted query is ${g.hash.slice(0, 12)}`);
        if (m.payload) more.push(test(`${m.payload.path} in what is sent`, { op: m.payload.operator, value: m.payload.value }));
        if (more.length > 0) out += (url || (parts.host && parts.host.op && parts.host.op !== 'equals') ? ' and ' : ' whose ') + and(more);
        const not = (m.not || []).map((n) => `${n.methods && n.methods.length ? or(n.methods) + ' ' : ''}${n.url || (n.parts ? calls({ parts: n.parts }).replace(/^All calls /, '') : '')}`.trim());
        if (not.length > 0) out += `, except ${or(not)}`;
        if (Array.isArray(m.pageDomains) && m.pageDomains.length > 0) out += `, on ${or(m.pageDomains)}`;
        const f = m.callFilter;
        if (f) out += { first: `, only the first ${f.n}`, after: `, from number ${f.n + 1} on`, every: `, every ${f.n}th` }[f.mode] || '';
        return out;
    }

    const seconds = (ms) => (ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`);
    function answer(r) {
        if (!r) return '';
        const kind = r.fault && r.fault.kind;
        const wait = r.delay > 0 ? ` after ${seconds(r.delay)}` : '';
        if (kind) return { offline: 'No connection', never: 'Never answers', half: 'Drops after half the answer', trickle: 'Trickles in' }[kind] + wait;
        if (r.stream) return `Arrives in ${r.stream.items.length} pieces`;
        if (r.file) return `Answers with ${r.file.name || 'a file'}${wait}`;
        if (r.mode === 'code') return 'Answers with code' + wait;
        if (r.mode === 'patch') {
            const n = Object.keys(r.patch || {}).length + (r.ops || []).length + (r.replace || []).length;
            return n === 0 && !r.patchStatus ? (wait ? `Slower: ${seconds(r.delay)}` : 'The real answer') : `Changes the real answer${r.patchStatus ? `, status ${r.patchStatus}` : ''}${wait}`;
        }
        return `Answers ${r.statusCode || 200}${wait}`;
    }
    function does(rule) {
        const type = rule.type || 'mock';
        if (type === 'mock') {
            const r = rule.response || {};
            const many = Array.isArray(r.variants) && r.variants.length > 1;
            return answer(r) + (r.steps ? `, then ${r.steps.list.length - 1} more in order` : many ? `, one of ${r.variants.length} answers` : '');
        }
        if (type === 'block') return 'Blocks';
        if (type === 'delay') return `Waits ${seconds(rule.delayMs)}`;
        if (type === 'redirect') return rule.redirect && rule.redirect.replace ? 'Changes the address' : `Sends to ${rule.redirect && rule.redirect.destination}`;
        if (type === 'headers') return 'Changes headers';
        if (type === 'queryparams') return 'Changes the query';
        if (type === 'requestBody') return 'Changes what is sent';
        if (type === 'socket') return { refuse: 'Refuses the connection', script: 'Plays a script', change: 'Changes messages' }[rule.socket && rule.socket.do] || 'Live connection';
        return type;
    }

    const UNTIL = { next: 'next use only', reload: 'until reload', tab: 'until the tab closes', day: 'until the end of today' };
    const until = (u) => (!u ? '' : UNTIL[u.kind || u] || `for ${u.minutes} minutes`);

    /** "3 of 24 calls here were not real" (feature 25). `t`: what getTab answers. */
    function real(t) {
        if (!t) return '';
        const network = t.network && !t.networkLog ? ' Header and query rules are on; turn on the network log to count them.' : '';
        if (t.bare) return 'This page was loaded without SpliceTap. Everything here is real.';
        if (!t.active) return 'SpliceTap is off. Everything here is real.';
        const total = Math.max(t.total, t.changed);
        if (t.changed > 0) return `${t.changed} of ${total} call${total === 1 ? '' : 's'} here ${t.changed === 1 ? 'was' : 'were'} not real.${network}`;
        return `Everything here is real.${network}`;
    }

    const api = { calls, does, answer, until, seconds, real };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapDescribe = api;
})(typeof window !== 'undefined' ? window : globalThis);
