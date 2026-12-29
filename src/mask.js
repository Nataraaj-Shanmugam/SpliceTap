/**
 * SpliceTap: hide private data before anything leaves (feature 28). UMD, pure.
 *
 * Finds secrets and personal data in calls, rules and reports, by name
 * (password, token, pan...) and by pattern (JWT, card, Aadhaar, email, phone,
 * PAN, IFSC), and puts stand-ins of the same shape in their place. One value
 * gets one stand-in in a file, so ids still link. Numbers stay numbers.
 *
 * What it cannot find is said wherever it is used: private words inside free
 * text and pictures.
 */
(function (global) {
    'use strict';

    // --- By name -----------------------------------------------------------------

    const NAMES = [
        ['Password', /^(?:.*pass(?:word|wd|code|phrase)?|pwd|.*secret.*|pin|mpin|upi.?pin|cvv2?|cvc|csc)$/i],
        ['Sign-in token', /^(?:.*token.*|authorization|.*api.?key.*|.*access.?key.*|jwt|bearer|sid|.*session.?id.*|.*signature|nonce|csrf.*|xsrf.*|x-csrf.*|cookie|set-cookie|client.?secret|private.?key|refresh)$/i],
        ['One-time code', /^(?:otp|.*one.?time.*|verification.?code|auth.?code)$/i],
        ['PAN', /^(?:pan|pan.?(?:no|number|card))$/i],
        ['Aadhaar', /^(?:aadhaa?r.*|uid(?:ai)?.?(?:no|number))$/i],
        ['Account number', /^(?:(?:bank.?)?(?:account|acct|a\/c|acc)(?:.?(?:no|num|number|id))?|iban|routing.?(?:no|number)|sort.?code)$/i],
        ['Card number', /^(?:.*card.?(?:no|num|number)|ccn|cc.?(?:no|num|number))$/i],
        ['Phone', /^(?:.*phone.*|mobile.*|msisdn|contact.?(?:no|number)|whatsapp.*)$/i],
        ['Email', /^(?:.*e.?mail.*)$/i],
        ['Date of birth', /^(?:dob|.*birth.?(?:date|day)|date.?of.?birth)$/i],
        ['Identity number', /^(?:ssn|social.?security.*|passport.*|licen[cs]e.?(?:no|number)|voter.?id|national.?id|gstin?|tax.?id|ein)$/i],
        ['UPI id', /^(?:vpa|upi.?(?:id|address|handle))$/i]
    ];
    // Names that look like the above and are not: a flag, a count, a type.
    const NOT_NAMES = /^(?:(?:is|has|show|can|needs|enable|remember|forgot)(?:[A-Z_].*)?|token.?type|token.?count|max.?tokens|.*tokens|.*expir.*|(?:.*[^c])?count|.*(?:type|length|enabled|required|visible|valid|verified|status|label|title|hint|policy|strength))$/i;

    function kindOfName(name, own) {
        const text = String(name || '').trim();
        if (text === '') return null;
        if (own && own.some((o) => o.toLowerCase() === text.toLowerCase())) return 'Your own names';
        if (NOT_NAMES.test(text)) return null;
        // password2, otp_1: the second box of the same kind.
        const plain = text.replace(/[-_ ]?\d+$/, '') || text;
        for (const [kind, pattern] of NAMES) if (pattern.test(text) || pattern.test(plain)) return kind;
        return null;
    }

    // --- By pattern ------------------------------------------------------------------

    const digits = (text) => text.replace(/\D/g, '');

    function luhn(number) {
        let sum = 0;
        for (let i = 0; i < number.length; i++) {
            let d = number.charCodeAt(number.length - 1 - i) - 48;
            if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
            sum += d;
        }
        return sum % 10 === 0;
    }

    // Verhoeff, the checksum of an Aadhaar number.
    const D = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1], [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]];
    const P = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1], [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8]];
    function verhoeff(number) {
        let c = 0;
        for (let i = 0; i < number.length; i++) c = D[c][P[i % 8][number.charCodeAt(number.length - 1 - i) - 48]];
        return c === 0;
    }

    const PATTERNS = [
        ['Sign-in token', /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, null],
        ['Sign-in token', /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, null],
        ['Email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, null],
        ['Card number', /(?<![\d.])\d(?:[ -]?\d){12,18}(?![\d.]|[ -]?\d)/g, (t) => { const n = digits(t); return n.length >= 13 && n.length <= 19 && !/^0+$/.test(n) && luhn(n); }],
        ['Aadhaar', /(?<![\d.])[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?![\d.]|[ -]?\d)/g, (t) => verhoeff(digits(t))],
        ['PAN', /\b[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z]\b/g, null],
        ['IFSC', /\b[A-Z]{4}0[A-Z0-9]{6}\b/g, (t) => /\d/.test(t.slice(5))],
        ['Phone', /(?<![\d.\w])(?:\+91[ -]?|0)?[6-9]\d{4}[ -]?\d{5}(?![\d.]|[ -]?\d)/g, null],
        ['Phone', /(?<![\d.\w])\+\d{1,3}[ -]?\(?\d{2,4}\)?(?:[ -]?\d{2,4}){2,3}(?![\d.])/g, (t) => { const n = digits(t); return n.length >= 10 && n.length <= 15; }]
    ];

    // --- Stand-ins ---------------------------------------------------------------------

    function fnv(text) {
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
        return hash >>> 0;
    }

    /** A run of numbers from a value: the same value, the same run. */
    function runOf(seed) {
        let state = fnv(seed) || 1;
        return () => {
            state ^= state << 13; state >>>= 0;
            state ^= state >>> 17;
            state ^= state << 5; state >>>= 0;
            return state;
        };
    }

    /** Same length, letters for letters, digits for digits; the first digit is never 0. */
    function sameShape(text, next) {
        let out = '';
        let first = true;
        for (const c of text) {
            if (c >= '0' && c <= '9') {
                out += first && c !== '0' ? String(1 + (next() % 9)) : String(next() % 10);
                first = false;
            } else if (c >= 'a' && c <= 'z') out += String.fromCharCode(97 + (next() % 26));
            else if (c >= 'A' && c <= 'Z') out += String.fromCharCode(65 + (next() % 26));
            else out += c;
        }
        return out;
    }

    /**
     * One masker per file: the same value always gets the same stand-in, and
     * two values never share one.
     *
     * @param {object} [options] { own: [names], skip: [kinds], salt, keep: [values] }
     */
    function createMasker(options) {
        const own = (options && options.own) || [];
        const skip = new Set((options && options.skip) || []);
        const salt = (options && options.salt) || '';
        const standIns = new Map(); // value -> stand-in
        const taken = new Set();
        const found = new Map();    // kind -> Map(value -> times)

        function note(kind, value) {
            if (!found.has(kind)) found.set(kind, new Map());
            const values = found.get(kind);
            values.set(value, (values.get(value) || 0) + 1);
        }

        function standIn(kind, value) {
            const had = standIns.get(value);
            if (had !== undefined) return had;
            const next = runOf(salt + value);
            let made;
            for (let i = 0; i < 50; i++) {
                if (kind === 'Email') made = `person${next() % 100000}@example.com`;
                else if (kind === 'Phone') made = value.replace(/\d/g, () => '0').replace(/0(?=[^0]*$)/, String(next() % 10)).replace(/0(?=[^0]*\d[^0]*$)/, String(next() % 10));
                else made = sameShape(value, next);
                if (made !== value && !taken.has(made)) break;
            }
            taken.add(made);
            standIns.set(value, made);
            return made;
        }

        const put = (kind, value) => {
            note(kind, value);
            return skip.has(kind) ? value : standIn(kind, value);
        };

        /** Text of any kind: patterns only. */
        function text(value) {
            let out = value;
            for (const [kind, pattern, check] of PATTERNS) {
                out = out.replace(pattern, (whole) => {
                    if (taken.has(whole) || (check && !check(whole))) return whole;
                    return put(kind, whole);
                });
            }
            return out;
        }

        /** A value that belongs to `kind` because of its name. */
        function named(kind, value) {
            if (typeof value === 'string') return value === '' || taken.has(value) || /^\{\{.*\}\}$/.test(value) ? value : put(kind, value);
            if (typeof value === 'number' && Number.isFinite(value)) {
                const made = put(kind, String(value));
                return Number.isFinite(Number(made)) ? Number(made) : value;
            }
            if (Array.isArray(value)) return value.map((v) => named(kind, v));
            return value; // true, false, null say nothing private
        }

        function value(v, name) {
            const kind = name === undefined ? null : kindOfName(name, own);
            if (kind && (typeof v !== 'object' || v === null || Array.isArray(v))) {
                if (Array.isArray(v) && v.some((x) => x !== null && typeof x === 'object')) return v.map((x) => value(x));
                return named(kind, v);
            }
            if (typeof v === 'string') return text(v);
            if (typeof v === 'number') {
                const t = String(v);
                const made = text(t);
                return made === t ? v : Number(made);
            }
            if (Array.isArray(v)) return v.map((x) => value(x));
            if (v !== null && typeof v === 'object') {
                const out = {};
                for (const [k, x] of Object.entries(v)) out[k] = value(x, k);
                return out;
            }
            return v;
        }

        // JSON is changed in its text, so what is not private keeps its exact
        // spelling (long numbers, spacing).
        function jsonText(source) {
            // One per call: a string may hold JSON of its own.
            const TOKEN = /"((?:[^"\\]|\\.)*)"(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
            let name;            // the name the next value belongs to
            const names = [];    // names of the lists we are in
            let out = '';
            let at = 0;
            const passed = (upTo) => {
                for (; at < upTo; at++) {
                    const c = source[at];
                    if (c === '[') { names.push(name); } else if (c === '{') { names.push(undefined); name = undefined; } else if (c === ']' || c === '}') { names.pop(); name = undefined; } else if (c === ',') name = names[names.length - 1];
                    out += c;
                }
            };
            for (let m = TOKEN.exec(source); m; m = TOKEN.exec(source)) {
                passed(m.index);
                at = TOKEN.lastIndex;
                if (m[2] !== undefined) {
                    try { name = JSON.parse(`"${m[1]}"`); } catch (e) { name = undefined; }
                    out += m[0];
                    continue;
                }
                if (m[1] !== undefined) {
                    let own1;
                    try { own1 = JSON.parse(`"${m[1]}"`); } catch (e) { own1 = null; }
                    const made = own1 === null ? null : inner(own1, name);
                    out += made === null || made === own1 ? m[0] : JSON.stringify(made);
                } else {
                    const kind = kindOfName(name, own);
                    const made = kind ? (taken.has(m[0]) ? m[0] : put(kind, m[0])) : text(m[0]);
                    out += made;
                }
            }
            passed(source.length);
            return out;
        }

        /** A string value: JSON inside it is looked into too. */
        function inner(v, name) {
            const kind = name === undefined ? null : kindOfName(name, own);
            if (kind) return named(kind, v);
            const t = v.trim();
            if ((t[0] === '{' || t[0] === '[') && isJson(t)) return jsonText(v);
            return text(v);
        }

        const isJson = (t) => { try { JSON.parse(t); return true; } catch (e) { return false; } };

        /** A body: JSON, a form, or plain text. */
        function body(source) {
            if (typeof source !== 'string' || source === '') return source;
            const t = source.trim();
            if ((t[0] === '{' || t[0] === '[' || t[0] === '"') && isJson(t)) return jsonText(source);
            if (/^[^\s=&{}<>]+=[^\s<>]*(?:&[^\s=&]+=[^\s<>]*)*$/.test(t)) return form(source);
            return text(source.replace(/([A-Za-z_][\w-]*)(\s*[:=]\s*)("?)([^\s"&,;<>]+)\3/g, (whole, name, eq, quote, v) => {
                const kind = kindOfName(name, own);
                return kind ? name + eq + quote + named(kind, v) + quote : whole;
            }));
        }

        function form(source) {
            return source.split('&').map((pair) => {
                const eq = pair.indexOf('=');
                if (eq === -1) return pair;
                let name;
                let v;
                try {
                    name = decodeURIComponent(pair.slice(0, eq).replace(/\+/g, ' '));
                    v = decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, ' '));
                } catch (e) { return pair; }
                const made = inner(v, name);
                return made === v ? pair : pair.slice(0, eq + 1) + encodeURIComponent(made);
            }).join('&');
        }

        function url(address) {
            const text1 = String(address);
            const hash = text1.indexOf('#');
            const main = hash === -1 ? text1 : text1.slice(0, hash);
            const tail = hash === -1 ? '' : text1.slice(hash);
            const q = main.indexOf('?');
            const path = (q === -1 ? main : main.slice(0, q)).replace(/^([a-z][a-z0-9+.-]*:\/\/[^/]*)?(.*)$/i, (w, origin, rest) => (origin || '') + rest.split('/').map((s) => {
                let plain = s;
                try { plain = decodeURIComponent(s); } catch (e) { /* as written */ }
                const made = text(plain);
                return made === plain ? s : encodeURIComponent(made).replace(/%40/g, '@');
            }).join('/'));
            return path + (q === -1 ? '' : '?' + form(main.slice(q + 1))) + (tail.includes('=') ? '#' + form(tail.slice(1)) : tail);
        }

        const headers = (h) => {
            const out = {};
            for (const [name, v] of Object.entries(h || {})) out[name] = typeof v === 'string' ? inner(v, name) : v;
            return out;
        };

        return {
            text, value, body, url, headers,
            standInOf: (v) => standIns.get(v),
            /** What was found: [{ kind, count, samples }], samples shortened. */
            found: () => Array.from(found, ([kind, values]) => ({
                kind, count: Array.from(values.values()).reduce((a, b) => a + b, 0), different: values.size,
                samples: Array.from(values.keys()).slice(0, 3).map(shorten)
            }))
        };
    }

    /** Enough of a value to know it by, not enough to use. */
    function shorten(value) {
        const v = String(value);
        return v.length <= 4 ? '****' : v.slice(0, 2) + '*'.repeat(Math.min(8, v.length - 4)) + v.slice(-2);
    }

    // --- Whole things ----------------------------------------------------------------------

    /** One call: { method, url, headers, body, headers2, text, ... } as the relay keeps it. */
    function maskCall(masker, call) {
        const out = Object.assign({}, call, { url: masker.url(call.url) });
        for (const field of ['headers', 'headers2']) if (out[field]) out[field] = masker.headers(out[field]);
        for (const field of ['body', 'text', 'requestBody']) if (typeof out[field] === 'string') out[field] = masker.body(out[field]);
        if (out.to) out.to = masker.url(out.to);
        if (typeof out.by === 'string') out.by = masker.text(out.by); // the name of the rule that changed it
        if (out.real) out.real = maskCall(masker, Object.assign({ url: '' }, out.real));
        if (out.sent) out.sent = Object.assign({}, out.sent, typeof out.sent.body === 'string' ? { body: masker.body(out.sent.body) } : null, out.sent.headers ? { headers: masker.headers(out.sent.headers) } : null);
        if (Array.isArray(out.pieces)) out.pieces = out.pieces.map((p) => Object.assign({}, p, { text: masker.body(p.text) }));
        if (Array.isArray(out.items)) out.items = out.items.map((i) => maskLine(masker, i));
        if (out.response) out.response = maskResponse(masker, out.response);
        return out;
    }

    /** One message of a stream or a live connection. */
    function maskLine(masker, item) {
        const out = Object.assign({}, item);
        for (const field of ['data', 'send', 'when']) if (typeof out[field] === 'string') out[field] = masker.body(out[field]);
        return out;
    }

    function maskResponse(masker, response) {
        const out = Object.assign({}, response);
        if (out.headers) out.headers = masker.headers(out.headers);
        if (typeof out.bodyText === 'string') {
            out.bodyText = masker.body(out.bodyText);
            if (out.body !== undefined && typeof out.body === 'object') { try { out.body = JSON.parse(out.bodyText); } catch (e) { out.body = masker.value(out.body); } }
        } else if (typeof out.body === 'string') out.body = masker.body(out.body);
        else if (out.body !== undefined) out.body = masker.value(out.body);
        for (const field of ['patch', 'graphql']) if (out[field] !== undefined) out[field] = masker.value(out[field]);
        if (typeof out.code === 'string') out.code = maskCode(masker, out.code);
        if (Array.isArray(out.replace)) out.replace = out.replace.map((x) => maskPair(masker, x));
        if (typeof out.name === 'string') out.name = masker.text(out.name);
        if (Array.isArray(out.ops)) out.ops = out.ops.map((op) => (op.value === undefined ? op : Object.assign({}, op, { value: masker.value(op.value, String(op.path || '').split('.').pop()) })));
        if (Array.isArray(out.variants)) out.variants = out.variants.map((v) => maskResponse(masker, v));
        if (out.stream && Array.isArray(out.stream.items)) out.stream = Object.assign({}, out.stream, { items: out.stream.items.map((i) => (typeof i.data === 'string' ? Object.assign({}, i, { data: masker.body(i.data) }) : i)) });
        return out;
    }

    /**
     * One rule. A value the rule matches on is left as it is, since masking it
     * would break the rule: `warnings` names those.
     */
    function maskRule(masker, rule, warnings) {
        const out = Object.assign({}, rule);
        if (warnings) {
            for (const [value, name] of matchedOn(rule)) {
                if (typeof value === 'string' && value !== '' && byName(masker, name, value) !== value) warnings.push({ ruleId: rule.id, name: rule.name, value: shorten(value) });
            }
        }
        for (const field of ['name', 'notes']) if (typeof out[field] === 'string') out[field] = masker.text(out[field]);
        if (rule.response) out.response = maskResponse(masker, rule.response);
        if (rule.socket) {
            out.socket = Object.assign({}, rule.socket);
            if (typeof out.socket.with === 'string') out.socket.with = masker.text(out.socket.with);
            if (Array.isArray(out.socket.items)) out.socket.items = out.socket.items.map((i) => maskLine(masker, i));
        }
        if (rule.requestBody) out.requestBody = Object.assign({}, rule.requestBody, typeof rule.requestBody.bodyText === 'string' ? { bodyText: masker.body(rule.requestBody.bodyText) } : null, rule.requestBody.patch !== undefined ? { patch: masker.value(rule.requestBody.patch) } : null, rule.requestBody.body !== undefined ? { body: typeof rule.requestBody.body === 'string' ? masker.body(rule.requestBody.body) : masker.value(rule.requestBody.body) } : null, typeof rule.requestBody.code === 'string' ? { code: maskCode(masker, rule.requestBody.code) } : null);
        if (rule.headersMod) {
            const ops = (list) => (Array.isArray(list) ? list.map((op) => (typeof op.value === 'string' ? Object.assign({}, op, { value: byName(masker, op.name, op.value) }) : op)) : list);
            out.headersMod = Object.assign({}, rule.headersMod, { request: ops(rule.headersMod.request), response: ops(rule.headersMod.response) });
        }
        if (rule.queryParams && Array.isArray(rule.queryParams.add)) out.queryParams = Object.assign({}, rule.queryParams, { add: rule.queryParams.add.map((x) => (typeof x.value === 'string' ? Object.assign({}, x, { value: byName(masker, x.key || x.name, x.value) }) : x)) });
        if (rule.redirect) {
            out.redirect = Object.assign({}, rule.redirect);
            if (typeof out.redirect.destination === 'string') out.redirect.destination = masker.url(out.redirect.destination);
            if (Array.isArray(out.redirect.replace)) out.redirect.replace = out.redirect.replace.map((x) => maskPair(masker, x));
        }
        return out;
    }

    /** One value with the name it goes by, when it has one. */
    const byName = (masker, name, value) => masker.headers({ [name || '-']: value })[name || '-'];
    const maskPair = (masker, pair) => (typeof pair.with === 'string' ? Object.assign({}, pair, { with: masker.body(pair.with) }) : pair);

    /** Everything a rule compares a call with: [value, its name]. */
    function matchedOn(rule) {
        const out = [];
        const from = (m) => {
            if (m === null || typeof m !== 'object') return;
            out.push([m.url]);
            const parts = m.parts || {};
            for (const part of ['host', 'path']) if (parts[part]) out.push([parts[part].value]);
            for (const q of parts.query || []) out.push([q.value, q.name]);
            for (const h of m.headerRules || []) out.push([h.value, h.name]);
            if (Array.isArray(m.headers)) for (const h of m.headers) out.push([h.value, h.name]);
            else for (const [name, value] of Object.entries(m.headers || {})) out.push([value, name]);
            if (m.payload) out.push([m.payload.value, String(m.payload.path || '').split('.').pop()]);
            for (const v of (m.graphql && m.graphql.variables) || []) out.push([typeof v.value === 'string' ? v.value : undefined, String(v.path || v.name || '').split('.').pop()]);
            for (const not of Array.isArray(m.not) ? m.not : []) from(not);
        };
        from(rule.match);
        for (const x of [rule.redirect, rule.response].concat((rule.response && rule.response.variants) || [])) for (const pair of (x && x.replace) || []) out.push([pair.find]);
        if (rule.socket) out.push([rule.socket.find], [rule.socket.drop]);
        return out;
    }

    /** Code: only what stands in quotes, by the name in front of it and by pattern. */
    function maskCode(masker, code) {
        return masker.text(code.replace(/([\w$-]+)(["']?\]?\s*[:=]\s*)(["'`])((?:(?!\3)[^\\\n]|\\.)*)\3/g, (whole, name, between, quote, text) => {
            const made = byName(masker, name, text);
            return made === text ? whole : name + between + quote + made + quote;
        }));
    }

    function maskWatch(masker, watch, warnings) {
        if (warnings) maskRule(masker, { id: watch.id, name: watch.name || 'A check', match: watch.match }, warnings);
        return Object.assign({}, watch, typeof watch.name === 'string' ? { name: masker.text(watch.name) } : null, Array.isArray(watch.checks) ? {
            checks: watch.checks.map((c) => (typeof c.value === 'string' ? Object.assign({}, c, { value: byName(masker, String(c.path || '').split('.').pop(), c.value) }) : c))
        } : null);
    }

    /** A whole world (src/format.js): rules, recordings, scenarios, values, checks. */
    function maskWorld(world, options) {
        const masker = createMasker(options);
        const warnings = [];
        const out = Object.assign({}, world);
        const words = (thing) => {
            const made = Object.assign({}, thing);
            for (const field of ['name', 'notes']) if (typeof made[field] === 'string') made[field] = masker.text(made[field]);
            for (const field of ['start', 'page', 'url']) if (typeof made[field] === 'string') made[field] = masker.url(made[field]);
            return made;
        };
        if (world.rules) out.rules = world.rules.map((r) => maskRule(masker, r, warnings));
        if (world.pack) out.pack = words(world.pack);
        if (world.groups) out.groups = world.groups.map(words);
        if (world.scenarios) out.scenarios = world.scenarios.map(words);
        if (world.watches) out.watches = world.watches.map((w) => maskWatch(masker, w, warnings));
        // The value of a secret is left out by the file itself, or goes in on a tick of its own.
        if (world.environments && Array.isArray(world.environments.values)) {
            out.environments = Object.assign({}, world.environments, {
                values: world.environments.values.map((v) => (v.secret === true ? v : Object.assign({}, v, {
                    values: Object.fromEntries(Object.entries(v.values || {}).map(([name, x]) => [name, typeof x !== 'string' ? x : /^https?:\/\//i.test(x) ? masker.url(x) : byName(masker, v.name, x)]))
                })))
            });
        }
        if (world.recordings) out.recordings = world.recordings.map((rec) => Object.assign(words(rec), {
            calls: rec.calls.map((c) => maskCall(masker, c)),
            sockets: rec.sockets ? rec.sockets.map((s) => Object.assign({}, s, { url: masker.url(s.url), items: s.items.map((i) => maskLine(masker, i)) })) : rec.sockets
        }));
        return { world: out, found: masker.found(), warnings, masker };
    }

    /** A HAR file's object, as devtools/har.js makes it. */
    function maskHar(har, options) {
        const masker = createMasker(options);
        const pairs = (list) => (list || []).map((x) => ({ name: x.name, value: masker.headers({ [x.name]: x.value })[x.name] }));
        const entries = har.log.entries.map((e) => Object.assign({}, e, {
            request: Object.assign({}, e.request, { url: masker.url(e.request.url), headers: pairs(e.request.headers), queryString: pairs(e.request.queryString) }, e.request.postData && typeof e.request.postData.text === 'string' ? { postData: Object.assign({}, e.request.postData, { text: masker.body(e.request.postData.text) }, Array.isArray(e.request.postData.params) ? { params: pairs(e.request.postData.params) } : null) } : null),
            response: Object.assign({}, e.response, {
                headers: pairs(e.response.headers), redirectURL: e.response.redirectURL ? masker.url(e.response.redirectURL) : e.response.redirectURL,
                content: Object.assign({}, e.response.content, typeof e.response.content.text === 'string' ? { text: masker.body(e.response.content.text) } : null)
            })
        }));
        return { har: { log: Object.assign({}, har.log, { entries }) }, found: masker.found(), warnings: [] };
    }

    const api = { createMasker, maskHar, maskCall, maskRule, maskResponse, maskWatch, maskWorld, kindOfName, luhn, verhoeff, shorten };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapMask = api;
})(typeof window !== 'undefined' ? window : globalThis);
