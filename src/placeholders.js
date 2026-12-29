/**
 * SpliceTap Placeholders
 * Canonical dynamic-response placeholder engine (UMD).
 * Loads as: (a) a plain MAIN-world script, (b) a CommonJS module under Jest,
 * (c) via ESM side-effect import.
 */
(function (global) {
    'use strict';

    // PER-2 (Contract B): this runs in the page's realm and is handed every
    // mock body, so anything it calls through a prototype or a global is a hook
    // the page can install before its first request. This file loads at
    // document_start, before any page script, so what it captures here is the
    // genuine built-in. Everything applied to rule data goes through these,
    // called with the text as the first argument (uncurryThis) rather than
    // looked up on it. Math.random, Date and the Number methods are left to
    // the realm: they only ever see generated values, and a page that seeds
    // Math.random or fakes the clock expects {{randomInt}} and {{timestamp}} to
    // follow.
    const uncurryThis = Function.prototype.bind.bind(Function.prototype.call);
    const NativeString = String;
    const nativeParseInt = parseInt;
    const jsonStringify = JSON.stringify;
    const jsonParse = JSON.parse;
    const mathMin = Math.min;
    const mathMax = Math.max;
    const stringIndexOf = uncurryThis(String.prototype.indexOf);
    const stringSlice = uncurryThis(String.prototype.slice);
    // String.prototype.replace with a regex dispatches to
    // RegExp.prototype[Symbol.replace], which looks exec up on the regex at
    // call time: a page that replaced either would be handed the whole body.
    // The builtin exec reads nothing from the regex but lastIndex, so
    // substitution is a loop over it.
    const regexExec = uncurryThis(RegExp.prototype.exec);
    const consoleObject = typeof console !== 'undefined' ? console : null;
    const consoleError = consoleObject && typeof consoleObject.error === 'function'
        ? uncurryThis(consoleObject.error)
        : null;
    function reportError(message, detail) {
        if (consoleError) consoleError(consoleObject, message, detail);
    }

    // Any body without this substring cannot contain a placeholder token, so
    // the entire replace/parse pipeline below can be skipped (P-7).
    const PLACEHOLDER_MARKER = '{{';

    // One regex per token, built once. Every one is global, so exec walks the
    // text from lastIndex (reset before each use).
    const RE_TIMESTAMP = /{{timestamp}}/g;
    const RE_TIMESTAMP_MS = /{{timestamp_ms}}/g;
    const RE_DATE = /{{date}}/g;
    const RE_TIME = /{{time}}/g;
    const RE_GUID = /{{guid}}/g;
    const RE_RANDOM_INT = /{{randomInt}}/g;
    const RE_RANDOM_INT_MAX = /{{randomInt:(\d+)}}/g;
    const RE_RANDOM_FLOAT = /{{randomFloat}}/g;
    const RE_RANDOM_STRING = /{{randomString}}/g;
    const RE_RANDOM_STRING_LEN = /{{randomString:(\d+)}}/g;
    const RE_RANDOM_EMAIL = /{{randomEmail}}/g;
    const RE_RANDOM_BOOL = /{{randomBool}}/g;
    const RE_REQUEST_URL = /{{request\.url}}/g;
    const RE_REQUEST_METHOD = /{{request\.method}}/g;

    /**
     * Replace every match of the global regex `re` in `text` with
     * replacer(matchedText, firstGroup). The result is the same as
     * text.replace(re, replacer) for a replacer that returns a string.
     */
    function replaceAll(text, re, replacer) {
        let out = '';
        let last = 0;
        let matched = false;
        re.lastIndex = 0;
        for (;;) {
            const m = regexExec(re, text);
            if (m === null) break;
            matched = true;
            const whole = m[0];
            // m[1] past the end of the match array falls through to
            // Array.prototype[1]: read it only when the regex had a group.
            const group = m.length > 1 ? m[1] : undefined;
            out += stringSlice(text, last, m.index) + replacer(whole, group);
            last = m.index + whole.length;
            if (whole.length === 0) re.lastIndex = last + 1;
        }
        re.lastIndex = 0;
        return matched ? out + stringSlice(text, last) : text;
    }

    // Everything before the first `separator` (all of `text` without one).
    function beforeFirst(text, separator) {
        const at = stringIndexOf(text, separator);
        return at === -1 ? text : stringSlice(text, 0, at);
    }

    /**
     * Process dynamic response placeholders, always returning a string.
     * This is the actual work function; processDynamicResponse() wraps it to
     * preserve the legacy object-in/object-out shape. Callers that are about
     * to JSON.stringify the result anyway (e.g. content/injected.js) can call
     * this directly to avoid the redundant parse + re-stringify (P-7 #3).
     */
    const ALPHANUMERIC = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const MAX_RANDOM_STRING = 4096;

    /**
     * Exactly `length` random [a-z0-9] characters. This used to slice
     * Math.random().toString(36), which has only about 11 digits — so
     * {{randomString:20}} returned 11 characters, and {{randomString}} was
     * occasionally shorter than 10 when the float had trailing zeros.
     */
    function randomString(length, random) {
        const n = mathMin(mathMax(0, length || 0), MAX_RANDOM_STRING);
        let out = '';
        for (let i = 0; i < n; i++) out += ALPHANUMERIC[Math.floor(random() * ALPHANUMERIC.length)];
        return out;
    }

    // 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx' with each x and y a random hex digit.
    function randomGuid(random) {
        const template = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx';
        let out = '';
        for (let i = 0; i < template.length; i++) {
            const c = template[i];
            if (c === 'x' || c === 'y') {
                const r = random() * 16 | 0;
                const v = c === 'x' ? r : (r & 0x3 | 0x8);
                out += v.toString(16);
            } else {
                out += c;
            }
        }
        return out;
    }

    // --- Feature 10: answers that fill themselves in ---------------------------
    //
    // {{request.query.page}}  {{request.body.user.id}}  {{request.header.x-id}}
    // {{request.path}}  {{date:+30d}}  {{date:+30d|DD MMM YYYY}}  {{timestamp:-2h}}
    // {{counter}}  {{counter:100}}  {{in.name}}  {{us.phone}}  {{amount}}
    // {{#repeat 200}} ... {{index}} ... {{/repeat}}
    //
    // A quoted value that is one token and nothing else keeps the type of what
    // it stands for: "id": "{{request.body.user.id}}" becomes "id": 7. There
    // are no conditions and no arithmetic, on purpose; code answers do those.

    const REPEAT_MAX = 10000;
    const REPEAT_BYTES_MAX = 10 * 1024 * 1024;
    const HAS_NEW_TOKEN = /{{(?:#repeat|index}}|number}}|counter|amount}}|in\.|us\.|request\.(?:query|body|header|path)|(?:date|timestamp):)/;
    const RE_REPEAT_OPEN = /("?){{#repeat (\d+)}}\1/g;
    const RE_NEW_TOKEN = /("?){{(index|number|counter(?::\d+)?|amount|(?:in|us)\.[A-Za-z]+|request\.path|request\.(?:query|header|body)(?:\.[^{}"\\]+|\[[^{}"\\]+)?|(?:date|timestamp):[^{}"\\]+)}}("?)/g;

    // Every list is made up. US phones use the 555-0100 to 555-0199 block kept
    // for fiction; Indian ones start with 5, which no Indian mobile does; mail
    // goes to example.com, which nobody can own.
    const PEOPLE = {
        __proto__: null,
        in: {
            __proto__: null,
            first: ['Aarav', 'Ananya', 'Arjun', 'Diya', 'Farhan', 'Gurpreet', 'Ishita', 'Karthik', 'Kavya', 'Lakshmi', 'Meera', 'Nikhil', 'Priya', 'Rahul', 'Rohan', 'Sana', 'Sneha', 'Suresh', 'Vikram', 'Zoya'],
            last: ['Banerjee', 'Das', 'Desai', 'Fernandes', 'Gupta', 'Iyer', 'Joshi', 'Khan', 'Kumar', 'Menon', 'Mishra', 'Nair', 'Patel', 'Pillai', 'Rao', 'Reddy', 'Shah', 'Sharma', 'Singh', 'Verma'],
            street: ['MG Road', 'Station Road', 'Lake View Road', 'Temple Street', 'Market Road', 'Park Street', 'Ring Road', 'Gandhi Nagar', 'Nehru Marg', 'Hill Road'],
            city: [['Bengaluru', 'Karnataka', '560'], ['Chennai', 'Tamil Nadu', '600'], ['Mumbai', 'Maharashtra', '400'], ['Pune', 'Maharashtra', '411'], ['Hyderabad', 'Telangana', '500'], ['Kolkata', 'West Bengal', '700'], ['Delhi', 'Delhi', '110'], ['Jaipur', 'Rajasthan', '302'], ['Kochi', 'Kerala', '682'], ['Ahmedabad', 'Gujarat', '380']],
            company: ['Sunrise Traders', 'Blue Lotus Foods', 'Deccan Textiles', 'Coastal Spices', 'Monsoon Labs', 'Banyan Stores']
        },
        us: {
            __proto__: null,
            first: ['Aiden', 'Alice', 'Ben', 'Carla', 'David', 'Ella', 'Ethan', 'Grace', 'Henry', 'Isabel', 'Jack', 'Kate', 'Liam', 'Maria', 'Noah', 'Olivia', 'Paul', 'Rosa', 'Sam', 'Tessa'],
            last: ['Adams', 'Baker', 'Brooks', 'Carter', 'Cruz', 'Davis', 'Evans', 'Garcia', 'Hill', 'Johnson', 'Kelly', 'Lee', 'Lopez', 'Miller', 'Nguyen', 'Parker', 'Reed', 'Smith', 'Turner', 'Young'],
            street: ['Maple Street', 'Oak Avenue', 'Main Street', 'Cedar Lane', 'Lake Drive', 'Hill Road', 'Park Avenue', 'River Road', 'Elm Street', 'Sunset Boulevard'],
            city: [['Austin', 'TX', '787'], ['Boston', 'MA', '021'], ['Chicago', 'IL', '606'], ['Denver', 'CO', '802'], ['Portland', 'OR', '972'], ['Seattle', 'WA', '981'], ['Atlanta', 'GA', '303'], ['Phoenix', 'AZ', '850'], ['Miami', 'FL', '331'], ['Columbus', 'OH', '432']],
            company: ['Northwind Goods', 'Harbor Foods', 'Summit Supply', 'Blue Door Books', 'Prairie Tools', 'Maple Works']
        }
    };
    const PERSON_FIELDS = ['name', 'firstName', 'lastName', 'phone', 'email', 'amount', 'address', 'city', 'state', 'postcode', 'company'];
    const stringLower = uncurryThis(String.prototype.toLowerCase);
    const NativeDate = Date;
    const NativeURLClass = typeof URL === 'function' ? URL : null;

    function digits(count, random) {
        let out = '';
        for (let i = 0; i < count; i++) out += Math.floor(random() * 10);
        return out;
    }
    function pick(list, random) {
        return list[Math.floor(random() * list.length)];
    }
    function money(random) {
        return Math.floor(random() * 9999900 + 100) / 100;
    }
    // 1234567.5 as 12,34,567.50 (India) or 1,234,567.50 (US).
    function grouped(value, set) {
        const text = value.toFixed(2);
        const whole = stringSlice(text, 0, -3);
        let out = stringSlice(whole, -3);
        const step = set === 'in' ? 2 : 3;
        for (let rest = stringSlice(whole, 0, -3); rest !== ''; rest = stringSlice(rest, 0, -step)) {
            out = stringSlice(rest, -step) + ',' + out;
        }
        return out + stringSlice(text, -3);
    }
    function person(set, field, random) {
        const from = PEOPLE[set];
        if (field === 'name') return pick(from.first, random) + ' ' + pick(from.last, random);
        if (field === 'firstName') return pick(from.first, random);
        if (field === 'lastName') return pick(from.last, random);
        if (field === 'email') return stringLower(pick(from.first, random)) + '.' + stringLower(pick(from.last, random)) + digits(2, random) + '@example.com';
        if (field === 'phone') return set === 'in' ? '+91 5' + digits(4, random) + ' ' + digits(5, random) : '+1 ' + (200 + Math.floor(random() * 700)) + '-555-01' + digits(2, random);
        if (field === 'amount') return (set === 'in' ? '\u20b9' : '$') + grouped(money(random), set);
        if (field === 'company') return pick(from.company, random);
        const city = pick(from.city, random);
        if (field === 'city') return city[0];
        if (field === 'state') return city[1];
        const postcode = city[2] + digits(set === 'in' ? 3 : 2, random);
        if (field === 'postcode') return postcode;
        return (1 + Math.floor(random() * 400)) + ' ' + pick(from.street, random) + ', ' + city[0] + ', ' + city[1] + ' ' + postcode;
    }

    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const RE_OFFSET = /^([+-]\d+)(min|h|d|w|mo|y)$/;
    const RE_DATE_PART = /YYYY|YY|MMMM|MMM|MM|DD|HH|mm|ss/g;
    const two = (n) => (n < 10 ? '0' : '') + n;

    /** "+30d" or "+30d|DD MMM YYYY" as text, or null when it cannot be read. Days are the person's own (local time). */
    function shiftedDate(kind, spec) {
        const bar = stringIndexOf(spec, '|');
        const offset = regexExec(RE_OFFSET, bar === -1 ? spec : stringSlice(spec, 0, bar));
        if (offset === null) return null;
        const n = nativeParseInt(offset[1], 10);
        const unit = offset[2];
        const at = new NativeDate(Date.now());
        if (unit === 'min') at.setMinutes(at.getMinutes() + n);
        else if (unit === 'h') at.setHours(at.getHours() + n);
        else if (unit === 'd') at.setDate(at.getDate() + n);
        else if (unit === 'w') at.setDate(at.getDate() + 7 * n);
        else {
            // 31 January plus one month is the last day of February.
            const day = at.getDate();
            at.setDate(1);
            at.setMonth(at.getMonth() + (unit === 'y' ? 12 * n : n));
            at.setDate(mathMin(day, new NativeDate(at.getFullYear(), at.getMonth() + 1, 0).getDate()));
        }
        if (NativeString(at.getTime()) === 'NaN') return null;
        if (bar === -1) return kind === 'timestamp' ? at.toISOString() : at.getFullYear() + '-' + two(at.getMonth() + 1) + '-' + two(at.getDate());
        return replaceAll(stringSlice(spec, bar + 1), RE_DATE_PART, (part) => {
            if (part === 'YYYY') return NativeString(at.getFullYear());
            if (part === 'YY') return stringSlice(NativeString(at.getFullYear()), -2);
            if (part === 'MMMM') return MONTHS[at.getMonth()];
            if (part === 'MMM') return stringSlice(MONTHS[at.getMonth()], 0, 3);
            if (part === 'MM') return two(at.getMonth() + 1);
            if (part === 'DD') return two(at.getDate());
            if (part === 'HH') return two(at.getHours());
            return two(part === 'mm' ? at.getMinutes() : at.getSeconds());
        });
    }

    const hasOwnKey = uncurryThis(Object.prototype.hasOwnProperty);
    /** A part of a value: ".user.id", ".items[0].sku". Undefined when it is not there. */
    function readPart(value, path) {
        const re = /\.([^.[\]]+)|\[(\d+)\]/g;
        let at = value;
        let end = 0;
        for (let m = regexExec(re, path); m !== null; m = regexExec(re, path)) {
            if (m.index !== end || at === null || typeof at !== 'object') return undefined;
            const key = m[1] !== undefined ? m[1] : m[2];
            if (!hasOwnKey(at, key)) return undefined;
            at = at[key];
            end = m.index + m[0].length;
        }
        return end === path.length ? at : undefined;
    }

    function requestPart(token, own) {
        if (token === 'request.path') {
            try { return new NativeURLClass(own.url).pathname; } catch (e) { return undefined; }
        }
        if (stringIndexOf(token, 'request.query') === 0) {
            try {
                const found = new NativeURLClass(own.url).searchParams.get(stringSlice(token, 14));
                return found === null ? undefined : found;
            } catch (e) { return undefined; }
        }
        if (stringIndexOf(token, 'request.header') === 0) {
            const wanted = stringLower(stringSlice(token, 15));
            const headers = own.headers;
            const names = headers && typeof headers === 'object' ? Object.keys(headers) : [];
            for (let i = 0; i < names.length; i++) if (stringLower(names[i]) === wanted) return NativeString(headers[names[i]]);
            return undefined;
        }
        if (typeof own.bodyText !== 'string') return undefined;
        const path = stringSlice(token, 12);
        try {
            const json = jsonParse(own.bodyText);
            return path === '' ? json : readPart(json, path);
        } catch (e) {
            if (path === '') return own.bodyText;
            try { // a form: name=value&...
                const found = new URLSearchParams(own.bodyText).get(stringSlice(path, 1));
                return found === null ? undefined : found;
            } catch (e2) { return undefined; }
        }
    }

    function fillRow(text, own, json, random, index) {
        return replaceTokens(text, (token) => {
            if (token === 'index') return index === null ? undefined : index;
            if (token === 'number') return index === null ? undefined : index + 1;
            if (token === 'amount') return money(random);
            if (stringIndexOf(token, 'counter') === 0) {
                const from = token.length > 8 ? nativeParseInt(stringSlice(token, 8), 10) : 1;
                return typeof own.counter === 'function' ? from + own.counter() : from;
            }
            if (stringIndexOf(token, 'request.') === 0) {
                const value = requestPart(token, own);
                if (value === undefined && typeof own.onMissing === 'function') own.onMissing(token);
                return value === undefined ? '' : value;
            }
            const colon = stringIndexOf(token, ':');
            if (colon !== -1) {
                const shifted = shiftedDate(stringSlice(token, 0, colon), stringSlice(token, colon + 1));
                return shifted === null ? undefined : shifted;
            }
            const set = stringSlice(token, 0, 2);
            const field = stringSlice(token, 3);
            for (let i = 0; i < PERSON_FIELDS.length; i++) if (PERSON_FIELDS[i] === field) return person(set, field, random);
            return undefined;
        }, json);
    }

    // Each new token replaced by what valueOf(token) gives; undefined leaves it as written.
    function replaceTokens(text, valueOf, json) {
        let out = '';
        let last = 0;
        RE_NEW_TOKEN.lastIndex = 0;
        for (let m = regexExec(RE_NEW_TOKEN, text); m !== null; m = regexExec(RE_NEW_TOKEN, text)) {
            const at = m.index;
            const resume = RE_NEW_TOKEN.lastIndex;
            const value = valueOf(m[2]);
            RE_NEW_TOKEN.lastIndex = resume;
            if (value === undefined) continue;
            const whole = json && m[1] === '"' && m[3] === '"';
            let put;
            if (whole && typeof value !== 'string') put = jsonStringify(value);
            else {
                const plain = value !== null && typeof value === 'object' ? jsonStringify(value) : NativeString(value);
                put = m[1] + (json ? stringSlice(jsonStringify(plain), 1, -1) : plain) + m[3];
            }
            out += stringSlice(text, last, at) + put;
            last = resume;
            // A closing quote of one token may open nothing else: look again from it.
            if (m[3] === '"' && !whole) { last--; out = stringSlice(out, 0, -1); RE_NEW_TOKEN.lastIndex = last; }
        }
        RE_NEW_TOKEN.lastIndex = 0;
        return out + stringSlice(text, last);
    }

    const RE_CLOSE = /("?){{\/repeat}}\1/g;
    function fillNewTokens(text, own, jsonContext, random) {
        const first = regexExec(/^\s*[[{]/, text) !== null;
        const json = jsonContext || first;
        let out = '';
        let from = 0;
        for (;;) {
            RE_REPEAT_OPEN.lastIndex = from;
            const open = regexExec(RE_REPEAT_OPEN, text);
            RE_REPEAT_OPEN.lastIndex = 0;
            if (open === null) break;
            const start = open.index + open[0].length;
            RE_CLOSE.lastIndex = start;
            const close = regexExec(RE_CLOSE, text);
            RE_CLOSE.lastIndex = 0;
            if (close === null) break;
            let row = stringSlice(text, start, close.index);
            // The quoted form, ["{{#repeat 3}}", {...}, "{{/repeat}}"], has a
            // comma on each side of the row that belongs to the markers.
            if (open[1] === '"') row = replaceAll(replaceAll(row, /^\s*,/g, () => ''), /,\s*$/g, () => '');
            const commas = json && regexExec(/,\s*$/, row) === null && regexExec(/^\s*[[{"\d]/, row) !== null;
            const count = nativeParseInt(open[2], 10);
            if (count > REPEAT_MAX) throw new RangeError(`"repeat ${count}" is more than ${REPEAT_MAX} rows`);
            out += fillRow(stringSlice(text, from, open.index), own, json, random, null);
            let size = 0;
            for (let i = 0; i < count; i++) {
                const filled = fillRow(row, own, json, random, i);
                size += filled.length;
                if (size > REPEAT_BYTES_MAX) throw new RangeError('The repeated rows come to more than 10 MB');
                out += (i > 0 && commas ? ',' : '') + filled;
            }
            from = close.index + close[0].length;
        }
        return out + fillRow(stringSlice(text, from), own, json, random, null);
    }

    const KNOWN = /^(?:timestamp|timestamp_ms|date|time|guid|randomInt(?::\d+)?|randomFloat|randomString(?::\d+)?|randomEmail|randomBool|request\.url|request\.method|index|number|counter(?::\d+)?|amount|request\.path|request\.(?:query|header)\.[^{}]+|request\.body(?:[.[][^{}]*)?|#repeat \d+|\/repeat|env\.[A-Za-z_][\w-]*)$/;
    /** What is written like a placeholder but is none ("{{randmInt}}"): told before saving. */
    function unknownPlaceholders(text) {
        const out = [];
        replaceAll(NativeString(text), /{{([^{}]*)}}/g, (whole, token) => {
            const set = regexExec(/^(?:in|us)\.(\w+)$/, token);
            const dated = regexExec(/^(date|timestamp):(.+)$/, token);
            const known = regexExec(KNOWN, token) !== null
                || (set !== null && PERSON_FIELDS.indexOf(set[1]) !== -1)
                || (dated !== null && shiftedDate(dated[1], dated[2]) !== null);
            if (!known && out.indexOf(whole) === -1) out[out.length] = whole;
            return whole;
        });
        return out;
    }

    function processDynamicResponseToString(bodyStr, requestDetails = {}, jsonContext = false) {
        // QA-4: for an object body the pipeline is stringify -> substitute into
        // the raw JSON text -> parse. Every generated placeholder above uses a
        // safe charset (hex, base36, digits, ISO dates, fixed word lists), but
        // request.url and request.method carry whatever the page actually sent.
        // A URL containing a double quote or backslash then produced invalid
        // JSON, the parse threw, and the caller silently fell back to the
        // UNPROCESSED body — shipping the literal "{{request.url}}" token to the
        // page with only a console error. Escape those two for JSON string
        // context; leave them raw when the body is plain text.
        const forContext = (value) => {
            const s = NativeString(value);
            return jsonContext ? stringSlice(jsonStringify(s), 1, -1) : s;
        };
        // Feature 10: "Same data every time" brings its own seeded numbers.
        const own = requestDetails && typeof requestDetails === 'object' ? requestDetails : {};
        const random = typeof own.random === 'function' ? own.random : Math.random;
        if (regexExec(HAS_NEW_TOKEN, bodyStr) !== null) bodyStr = fillNewTokens(bodyStr, own, jsonContext, random);

        // Date/time placeholders — the replacer callbacks only run (and Date()
        // is only constructed) when the token is actually present (P-7 #2).
        bodyStr = replaceAll(bodyStr, RE_TIMESTAMP, () => new Date().toISOString());
        bodyStr = replaceAll(bodyStr, RE_TIMESTAMP_MS, () => Date.now().toString());
        bodyStr = replaceAll(bodyStr, RE_DATE, () => beforeFirst(new Date().toISOString(), 'T'));
        bodyStr = replaceAll(bodyStr, RE_TIME, () => beforeFirst(new Date().toTimeString(), ' '));

        // GUID/UUID
        bodyStr = replaceAll(bodyStr, RE_GUID, () => randomGuid(random));

        // Random values
        bodyStr = replaceAll(bodyStr, RE_RANDOM_INT, () =>
            Math.floor(random() * 1000).toString()
        );
        // Inclusive of max, as documented — and consistent with {{randomInt}},
        // which is 0–999 inclusive. This returned 0..max-1.
        bodyStr = replaceAll(bodyStr, RE_RANDOM_INT_MAX, (match, max) =>
            Math.floor(random() * (nativeParseInt(max, 10) + 1)).toString()
        );
        bodyStr = replaceAll(bodyStr, RE_RANDOM_FLOAT, () =>
            (random() * 100).toFixed(2)
        );
        bodyStr = replaceAll(bodyStr, RE_RANDOM_STRING, () => randomString(10, random));
        bodyStr = replaceAll(bodyStr, RE_RANDOM_STRING_LEN, (match, length) =>
            randomString(nativeParseInt(length, 10), random)
        );

        // Random email
        bodyStr = replaceAll(bodyStr, RE_RANDOM_EMAIL, () => {
            const names = ['john', 'jane', 'bob', 'alice', 'charlie', 'david', 'emma'];
            const domains = ['example.com', 'test.com', 'demo.com', 'mail.com'];
            const name = names[Math.floor(random() * names.length)];
            const domain = domains[Math.floor(random() * domains.length)];
            return `${name}${Math.floor(random() * 1000)}@${domain}`;
        });

        // Random boolean
        bodyStr = replaceAll(bodyStr, RE_RANDOM_BOOL, () =>
            random() > 0.5 ? 'true' : 'false'
        );

        // Request details (if provided). The replacer form avoids treating '$'
        // sequences inside the request URL/method as replacement patterns.
        if (requestDetails && requestDetails.url) {
            bodyStr = replaceAll(bodyStr, RE_REQUEST_URL, () => forContext(requestDetails.url));
        }
        if (requestDetails && requestDetails.method) {
            bodyStr = replaceAll(bodyStr, RE_REQUEST_METHOD, () => forContext(requestDetails.method));
        }

        return bodyStr;
    }

    /**
     * Process dynamic response placeholders.
     * Accepts an object or a string body; returns the same shape:
     * object in -> object out (via JSON round-trip), string in -> string out.
     * Bodies with no '{{' token are returned untouched, skipping the entire
     * replace pipeline and (for object input) both JSON operations (P-7 #1).
     * An object body may be a null-prototype one (the state sync copies rules
     * that way, PER-2).
     */
    function processDynamicResponse(body, requestDetails = {}) {
        if (!body) return body;

        const isObject = typeof body !== 'string';
        const bodyStr = isObject ? jsonStringify(body) : body;

        if (stringIndexOf(bodyStr, PLACEHOLDER_MARKER) === -1) {
            return body;
        }

        // isObject means bodyStr is JSON text we are about to re-parse, so
        // substituted values must be escaped for a JSON string literal.
        const processedStr = processDynamicResponseToString(bodyStr, requestDetails, isObject);

        if (isObject) {
            try {
                return jsonParse(processedStr);
            } catch (e) {
                reportError('Failed to parse dynamic body:', e);
                return body;
            }
        }

        return processedStr;
    }

    const api = { processDynamicResponse, processDynamicResponseToString, unknownPlaceholders, REPEAT_MAX };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapPlaceholders = api;
})(typeof window !== 'undefined' ? window : globalThis);
