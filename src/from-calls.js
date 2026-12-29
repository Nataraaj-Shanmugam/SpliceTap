/**
 * SpliceTap: rules from calls that were made (features 2, 4, 27 and 32; UMD,
 * pure).
 *
 * A call is { method, url, requestBody?, status, statusText?, headers?, text?
 * or base64?, ms? }. One rule per address and method; an address that was
 * answered more than once gets its answers in the same order (feature 9).
 * Sign-in headers never go into a rule.
 */
(function (global) {
    'use strict';

    const SIGN_IN = /^(?:authorization|proxy-authorization|cookie2?|set-cookie2?|x-(?:api|auth|csrf|xsrf|access|session)[\w-]*|.*(?:token|secret|password|api-?key))$/i;
    // Said by the connection, not by the answer.
    const DROPPED = /^(?::.*|content-encoding|content-length|transfer-encoding|connection|keep-alive|date|age|expires|etag|last-modified|cache-control|server|vary|via|alt-svc|strict-transport-security|report-to|nel|cf-.*|x-cache.*|x-amz.*|x-served-by|x-timer|x-splicetap.*|content-security-policy.*|access-control-.*|cross-origin-.*|permissions-policy|x-frame-options|x-xss-protection|x-content-type-options|p3p|server-timing|timing-allow-origin|accept-ranges)$/i;
    const TEXTUAL = /json|xml|text|javascript|graphql|x-www-form-urlencoded|csv|yaml/i;
    const MAX_ANSWERS = 20;

    /** 128 bits of a text as hex: the same content always gets the same id. */
    const imul = Math.imul;
    function fingerprint(text) {
        const s = typeof text === 'string' ? text : JSON.stringify(text);
        let out = '';
        for (const seed of [0x811c9dc5, 0x01234567, 0x89abcdef, 0x5bd1e995]) {
            let h = seed;
            for (let i = 0; i < s.length; i++) h = imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
            h ^= h >>> 15;
            out += (imul(h, 0x2c1b3c6d) >>> 0).toString(16).padStart(8, '0');
        }
        return out;
    }

    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

    function hostOf(url) {
        try { return new URL(url).host; } catch (e) { return ''; }
    }

    /** Which calls: exactly this address, query in any order. */
    function matchOf(call, operation) {
        const match = { url: '*', method: call.method };
        try {
            const u = new URL(call.url);
            const query = Array.from(u.searchParams, ([name, value]) => ({ name, op: 'equals', value })).slice(0, 20);
            match.parts = { host: { op: 'equals', value: u.host }, path: { op: 'equals', value: u.pathname } };
            if (query.length > 0) match.parts.query = query;
        } catch (e) {
            match.url = String(call.url).split('#')[0] || '*';
        }
        if (operation) match.graphql = { operationName: operation };
        return match;
    }

    function nameOf(call, operation) {
        if (operation) return `${operation} (${hostOf(call.url)})`;
        try {
            const u = new URL(call.url);
            return `${call.method} ${u.pathname}${u.search}`.slice(0, 120);
        } catch (e) {
            return `${call.method} ${call.url}`.slice(0, 120);
        }
    }

    const headerValue = (headers, name) => {
        const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name);
        return key === undefined ? undefined : headers[key];
    };

    function answerHeaders(headers) {
        const out = {};
        let signIn = 0;
        for (const [name, value] of Object.entries(headers || {})) {
            if (SIGN_IN.test(name)) signIn++;
            else if (!DROPPED.test(name)) out[name] = String(value);
        }
        return { headers: out, signIn };
    }

    /** One call as an answer; `files` collects bytes that are not text. */
    function responseOf(call, files) {
        const { headers, signIn } = answerHeaders(call.headers);
        const out = { mode: 'static', statusCode: call.status, headers, delay: 0 };
        if (call.statusText) out.statusText = String(call.statusText).slice(0, 256);
        if (call.failed) return { response: { mode: 'static', statusCode: 200, headers: {}, body: '', delay: 0, fault: { kind: 'offline' } }, signIn };
        if (Array.isArray(call.pieces) && call.pieces.length > 0) {
            out.stream = { kind: 'text', items: call.pieces.slice(0, 2000).map((p) => ({ wait: Math.max(0, Math.round(p.wait || 0)), data: String(p.text) })), end: call.broke ? 'break' : 'close' };
            return { response: out, signIn };
        }
        const type = String(headerValue(headers, 'content-type') || '');
        if (typeof call.base64 === 'string') {
            const id = 'file_' + fingerprint(call.base64);
            const size = Math.floor(call.base64.replace(/=+$/, '').length * 3 / 4);
            if (!files.some((f) => f.id === id)) files.push({ id, name: (String(call.url).split(/[?#]/)[0].split('/').pop() || 'answer').slice(0, 100), type: type || 'application/octet-stream', size, base64: call.base64 });
            const file = files.find((f) => f.id === id);
            out.file = { id, name: file.name, type: file.type, size };
            return { response: out, signIn };
        }
        const text = typeof call.text === 'string' ? call.text : '';
        // Written as it came: ids over 2^53 and the spacing survive.
        out.body = text;
        if (/json/i.test(type)) {
            try {
                const value = JSON.parse(text);
                if (value !== null && typeof value === 'object') {
                    out.body = value;
                    out.bodyText = text;
                }
            } catch (e) { /* JSON by name only */ }
        }
        return { response: out, signIn };
    }

    const sameAnswer = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    /**
     * options: { matcher, prefix } -> { rules, files, skipped: [{ name, reason }], signIn, noBody }
     */
    function rulesFromCalls(calls, options) {
        const opts = options || {};
        const groups = new Map();
        const files = [];
        const skipped = [];
        let signIn = 0;
        let noBody = 0;
        for (const raw of calls) {
            const call = Object.assign({}, raw, { method: String(raw.method || 'GET').toUpperCase() });
            if (!/^https?:/i.test(call.url || '')) {
                skipped.push({ name: nameOf(call), reason: 'Not a web address' });
                continue;
            }
            if (!call.failed && !(call.status >= 200 && call.status <= 599)) {
                skipped.push({ name: nameOf(call), reason: 'It has no answer' });
                continue;
            }
            const operations = opts.matcher && typeof call.requestBody === 'string' ? opts.matcher.graphqlOperations(call.requestBody, call.url) : [];
            const operation = operations.length === 1 ? operations[0].name || '' : '';
            const key = [call.method, String(call.url).split('#')[0], operation].join(' ');
            if (!groups.has(key)) groups.set(key, { call, operation, answers: [] });
            const made = responseOf(call, files);
            signIn += made.signIn;
            if (call.noBody) noBody++;
            groups.get(key).answers.push(made.response);
        }
        const rules = [];
        for (const { call, operation, answers } of groups.values()) {
            const match = matchOf(call, operation);
            const rule = { id: '', name: nameOf(call, operation), enabled: true, type: 'mock', match };
            // Runs of the same answer become one step.
            const steps = [];
            const variants = [];
            for (const answer of answers) {
                let variant = variants.find((v) => sameAnswer(v.answer, answer));
                if (!variant) {
                    if (variants.length >= MAX_ANSWERS) {
                        skipped.push({ name: rule.name, reason: `More than ${MAX_ANSWERS} different answers: the later ones were left out` });
                        break;
                    }
                    variant = { id: 'a' + (variants.length + 1), answer };
                    variants.push(variant);
                }
                const last = steps[steps.length - 1];
                if (last && last.variant === variant.id) last.until.n++;
                else steps.push({ variant: variant.id, until: { kind: 'calls', n: 1 } });
            }
            if (variants.length === 1) rule.response = variants[0].answer;
            else {
                rule.response = Object.assign({}, variants[0].answer, {
                    variants: variants.map((v, i) => Object.assign({ id: v.id, name: `Answer ${i + 1}${v.answer.fault ? ', no connection' : ', ' + v.answer.statusCode}` }, v.answer)),
                    active: 'a1',
                    steps: { list: steps, end: 'stay' }
                });
            }
            rule.id = (opts.prefix || 'call_') + fingerprint(JSON.stringify([match, rule.response]));
            rules.push(rule);
        }
        return { rules, files, skipped, signIn, noBody };
    }

    const api = { rulesFromCalls, responseOf, matchOf, nameOf, fingerprint, hostOf, escapeRegex, TEXTUAL, SIGN_IN };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapFromCalls = api;
})(typeof window !== 'undefined' ? window : globalThis);
