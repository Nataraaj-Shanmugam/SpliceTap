/**
 * SpliceTap: mocks from an API description (feature 17; UMD). OpenAPI 3.0 and
 * 3.1, and Swagger 2.
 *
 * One mock per operation, one named answer per documented status. A body is
 * the file's own example, else one made from the schema: the same file always
 * makes the same bodies. The base address becomes an environment value, and
 * the whole file is a pack, so a newer version of it updates in place
 * (feature 29). Nothing is ever fetched: a $ref into another file is named and
 * left out.
 *
 * The YAML reader is vendor/yaml, loaded by the import screen only; this file
 * takes the parsed object.
 */
(function (global) {
    'use strict';

    const FromCalls = global.SpliceTapFromCalls || (typeof require === 'function' ? require('../from-calls') : null);
    const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
    const LIMITS = { OPERATIONS: 300, DEPTH: 5, ANSWERS: 20, PICK_ALL: 30, VALUES: 5000, BYTES: 10 * 1024 * 1024 };

    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

    function versionOf(doc) {
        if (!isObject(doc) || !isObject(doc.paths || doc.webhooks || doc.components)) return null;
        if (typeof doc.openapi === 'string' && /^3\.[01]/.test(doc.openapi)) return doc.openapi;
        if (String(doc.swagger) === '2.0' || doc.swagger === 2) return '2.0';
        return null;
    }
    const detect = (doc) => (versionOf(doc) ? { count: list(doc).length } : null);

    // --- Reading references ------------------------------------------------------

    function resolver(doc, notes) {
        const outside = new Set();
        const follow = (thing, seen) => {
            if (!isObject(thing) || typeof thing.$ref !== 'string') return thing;
            const path = seen || [];
            if (path.includes(thing.$ref) || path.length > 50) return {};
            if (!thing.$ref.startsWith('#/')) {
                if (!outside.has(thing.$ref)) {
                    outside.add(thing.$ref);
                    notes.push(`It refers to another file, ${thing.$ref.slice(0, 200)}, which was not read`);
                }
                return {};
            }
            let at = doc;
            for (const part of thing.$ref.slice(2).split('/')) {
                let key = part;
                try { key = decodeURIComponent(part); } catch (e) { /* as written */ }
                key = key.replace(/~1/g, '/').replace(/~0/g, '~');
                at = (isObject(at) || Array.isArray(at)) && has(at, key) ? at[key] : undefined;
            }
            if (at === undefined) {
                notes.push(`${thing.$ref.slice(0, 200)} is not in the file`);
                return {};
            }
            const found = follow(at, path.concat(thing.$ref));
            // 3.1 lets a $ref have neighbours.
            const { $ref: _ref, ...beside } = thing;
            return Object.keys(beside).length > 0 && isObject(found) ? Object.assign({}, found, beside) : found;
        };
        return follow;
    }

    // --- Making a value ------------------------------------------------------------

    /** Numbers that depend on the text alone. */
    function seeded(text) {
        let state = parseInt(FromCalls.fingerprint(text).slice(0, 8), 16) || 1;
        return () => {
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            return ((state >>> 0) % 1000003) / 1000003;
        };
    }

    const FIRST = ['Asha', 'Ravi', 'Maria', 'James', 'Mei', 'Omar', 'Nina', 'Tom'];
    const LAST = ['Rao', 'Iyer', 'Garcia', 'Smith', 'Chen', 'Khan', 'Novak', 'Brown'];
    const CITY = ['Pune', 'Chennai', 'Madrid', 'Austin', 'Osaka', 'Leeds'];
    const WORDS = ['sample', 'first', 'blue', 'daily', 'north', 'quick', 'open', 'silver'];

    function textFor(schema, name, random) {
        const pick = (l) => l[Math.floor(random() * l.length)];
        const digits = (n) => { let s = String(1 + Math.floor(random() * 9)); while (s.length < n) s += Math.floor(random() * 10); return s; };
        const hex = (n) => { let s = ''; while (s.length < n) s += Math.floor(random() * 16).toString(16); return s; };
        const day = () => `2026-${String(1 + Math.floor(random() * 12)).padStart(2, '0')}-${String(1 + Math.floor(random() * 28)).padStart(2, '0')}`;
        const known = {
            'date-time': () => `${day()}T10:${digits(2) > 59 ? '30' : digits(2)}:00Z`.replace(/T10:(\d\d)/, (w, m) => 'T10:' + String(Number(m) % 60).padStart(2, '0')),
            date: day, time: () => '10:30:00Z', email: () => `${pick(FIRST).toLowerCase()}.${pick(LAST).toLowerCase()}@example.com`,
            uuid: () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`, uri: () => `https://example.com/${pick(WORDS)}`, url: () => `https://example.com/${pick(WORDS)}`,
            hostname: () => 'example.com', ipv4: () => '192.0.2.' + (1 + Math.floor(random() * 250)), ipv6: () => '2001:db8::1', byte: () => btoa(pick(WORDS)), binary: () => pick(WORDS), password: () => 'example', duration: () => 'P1D'
        };
        known.idn = known.hostname;
        known['uri-reference'] = known.uri;
        known.iri = known.uri;
        if (known[schema.format]) return known[schema.format]();
        const n = String(name || '').toLowerCase();
        let text;
        if (/(?:^|_)(?:first|given).?name/.test(n) || n === 'firstname') text = pick(FIRST);
        else if (/last.?name|surname/.test(n)) text = pick(LAST);
        else if (/email/.test(n)) text = known.email();
        else if (/phone|mobile/.test(n)) text = '98' + digits(8);
        else if (/city|town/.test(n)) text = pick(CITY);
        else if (/country/.test(n)) text = 'India';
        else if (/currency/.test(n)) text = 'INR';
        else if (/url|link|href|image|photo|avatar/.test(n)) text = known.uri();
        else if (/date|_at$/.test(n)) text = known['date-time']();
        else if (/user.?name/.test(n)) text = pick(FIRST).toLowerCase() + digits(2);
        else if (/name/.test(n)) text = `${pick(FIRST)} ${pick(LAST)}`;
        else if (/(?:^|_|-)id$/.test(n)) text = digits(6);
        else text = pick(WORDS);
        if (typeof schema.pattern === 'string') return patterned(schema.pattern, random) || text;
        const min = Number.isInteger(schema.minLength) ? schema.minLength : 0;
        const max = Number.isInteger(schema.maxLength) ? schema.maxLength : Infinity;
        while (text.length < min) text += ' ' + pick(WORDS);
        if (min > 0 && text.length > max) text = text.slice(0, max);
        return text.length > max ? text.slice(0, max) : text;
    }

    /** Text for the plain patterns descriptions use: classes, literals, {n,m}, ?, +, *, (a|b). */
    function patterned(pattern, random) {
        let i = 0;
        const p = pattern;
        const between = (a, b) => a + Math.floor(random() * (b - a + 1));
        const CLASS = { d: '0123456789', w: 'abcdefghijklmnopqrstuvwxyz', s: ' ' };
        const klass = () => {
            let set = '';
            if (p[i] === '^') return null;
            while (i < p.length && p[i] !== ']') {
                let c = p[i++];
                if (c === '\\') { c = p[i++]; if (CLASS[c]) { set += CLASS[c]; continue; } }
                if (p[i] === '-' && p[i + 1] !== ']') {
                    const to = p[i + 1];
                    i += 2;
                    for (let code = c.charCodeAt(0); code <= to.charCodeAt(0); code++) set += String.fromCharCode(code);
                } else set += c;
            }
            i++;
            return set;
        };
        const sequence = () => {
            const ways = [''];
            let broken = false;
            while (i < p.length && p[i] !== ')') {
                const c = p[i++];
                let make;
                if (c === '|') { ways.push(''); continue; }
                if (c === '^' || c === '$') continue;
                if (c === '[') { const set = klass(); if (!set) { broken = true; break; } make = () => set[Math.floor(random() * set.length)]; } else if (c === '(') {
                    if (p[i] === '?') { if (p[i + 1] !== ':') { broken = true; break; } i += 2; }
                    const from = i;
                    const once = sequence();
                    if (once === null) return null;
                    i++;
                    const end = i;
                    make = () => { i = from; const s = sequence(); i = end; return s; };
                } else if (c === '\\') {
                    const e = p[i++];
                    if (CLASS[e]) make = () => CLASS[e][Math.floor(random() * CLASS[e].length)];
                    else if (/[A-Za-z0-9]/.test(e)) { broken = true; break; } else make = () => e;
                } else if (c === '.') make = () => 'a';
                else make = () => c;
                let times = 1;
                const count = /^(?:\{(\d+)(,(\d*))?\}|[?*+])/.exec(p.slice(i));
                if (count) {
                    i += count[0].length;
                    if (count[1] !== undefined) times = between(Number(count[1]), count[2] === undefined ? Number(count[1]) : count[3] ? Number(count[3]) : Number(count[1]) + 2);
                    else times = count[0] === '?' ? between(0, 1) : between(count[0] === '+' ? 1 : 0, 3);
                }
                const next = i; // a group moves it
                for (let n = 0; n < Math.min(times, 200); n++) ways[ways.length - 1] += make();
                i = next;
            }
            return broken ? null : ways[Math.floor(random() * ways.length)];
        };
        const made = sequence();
        try {
            return made !== null && new RegExp(p, 'u').test(made) ? made : null;
        } catch (e) {
            return null;
        }
    }

    function numberFor(schema, name, random) {
        const whole = schema.type === 'integer' || (Array.isArray(schema.type) && schema.type.includes('integer') && !schema.type.includes('number'));
        let min = Number.isFinite(schema.minimum) ? schema.minimum : null;
        let max = Number.isFinite(schema.maximum) ? schema.maximum : null;
        const step = Number.isFinite(schema.multipleOf) && schema.multipleOf > 0 ? schema.multipleOf : whole ? 1 : 0.01;
        if (Number.isFinite(schema.exclusiveMinimum)) min = schema.exclusiveMinimum + step;
        else if (schema.exclusiveMinimum === true && min !== null) min += step;
        if (Number.isFinite(schema.exclusiveMaximum)) max = schema.exclusiveMaximum - step;
        else if (schema.exclusiveMaximum === true && max !== null) max -= step;
        const low = min !== null ? min : max !== null ? Math.min(0, max) : /price|amount|total|balance/i.test(name || '') ? 10 : 1;
        const high = max !== null ? max : low + 1000;
        const first = Math.ceil(low / step);
        const last = Math.floor(high / step);
        const value = (first + Math.floor(random() * (Math.max(first, last) - first + 1))) * step;
        return Number(value.toFixed(10));
    }

    function maker(doc, notes) {
        const follow = resolver(doc, notes);
        let saidOneOf = false;
        let budget = 0; // values left in this body: a wide circle must end
        let saidCut = false;

        /** A value that satisfies `raw`. `inside`: the $refs we are in, so a circle ends. */
        function make(raw, name, depth, random, inside) {
            const seen = inside || [];
            if (seen.length === 0 && depth === 0) budget = LIMITS.VALUES;
            const ref = isObject(raw) && typeof raw.$ref === 'string' ? raw.$ref : null;
            const circle = ref !== null && seen.filter((r) => r === ref).length > 0;
            const path = ref !== null ? seen.concat(ref) : seen;
            let schema = follow(raw);
            if (schema === true || !isObject(schema)) return schema === false ? null : 'sample';
            if (Array.isArray(schema.allOf)) schema = all(schema, path);
            for (const key of ['oneOf', 'anyOf']) {
                if (!Array.isArray(schema[key]) || schema[key].length === 0) continue;
                if (key === 'oneOf' && !saidOneOf) {
                    saidOneOf = true;
                    notes.push('Where the file allows one of several shapes, the first one is used');
                }
                const { [key]: ways, discriminator, ...rest } = schema;
                const first = ways.find((w) => !(isObject(w) && w.type === 'null')) || ways[0];
                const way = follow(first);
                schema = all({ allOf: [rest, way] }, path);
                // The name the discriminator gives this shape.
                if (isObject(discriminator) && isObject(first) && typeof first.$ref === 'string' && isObject(schema.properties)) {
                    const mapped = Object.entries(isObject(discriminator.mapping) ? discriminator.mapping : {}).find(([, to]) => to === first.$ref);
                    const field = discriminator.propertyName;
                    const own = follow(schema.properties[field] || {});
                    if (field && !own.enum && own.const === undefined) schema.properties = Object.assign({}, schema.properties, { [field]: { const: mapped ? mapped[0] : first.$ref.split('/').pop() } });
                }
            }
            if (has(schema, 'const')) return schema.const;
            if (has(schema, 'example')) return schema.example;
            if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];
            if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[Math.floor(random() * schema.enum.length)];
            if (has(schema, 'default') && schema.default !== null) return schema.default;
            const types = Array.isArray(schema.type) ? schema.type.filter((t) => t !== 'null') : [schema.type];
            const nullable = schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes('null'));
            const type = types[0] || (schema.properties || schema.additionalProperties || schema.required ? 'object' : schema.items ? 'array' : schema.format || schema.pattern ? 'string' : Number.isFinite(schema.minimum) ? 'number' : schema.type === undefined && Object.keys(schema).length === 0 ? 'string' : Array.isArray(schema.type) ? 'null' : 'string');
            if (type === 'null') return null;
            const tooDeep = depth >= LIMITS.DEPTH || circle;
            if (--budget < 0 && (type === 'object' || type === 'array')) {
                if (!saidCut) notes.push('Some answers are too large to make whole: they were cut short');
                saidCut = true;
                return nullable ? null : type === 'object' ? {} : [];
            }
            if (type === 'object') {
                if (tooDeep && nullable) return null;
                const out = {};
                const required = Array.isArray(schema.required) ? schema.required : [];
                for (const [key, inner] of Object.entries(isObject(schema.properties) ? schema.properties : {})) {
                    const own = follow(inner);
                    if (isObject(own) && own.writeOnly === true) continue;
                    // In a circle only what the shape insists on, and not for ever.
                    if (tooDeep && (!required.includes(key) || depth > LIMITS.DEPTH + 3)) continue;
                    out[key] = make(inner, key, depth + 1, random, path);
                }
                for (const key of required) if (!has(out, key) && !(isObject(schema.properties) && has(schema.properties, key))) out[key] = 'sample';
                if (isObject(schema.additionalProperties) && Object.keys(out).length === 0 && !tooDeep) out.key1 = make(schema.additionalProperties, 'key1', depth + 1, random, path);
                return out;
            }
            if (type === 'array') {
                const min = Number.isInteger(schema.minItems) ? schema.minItems : 0;
                if (Array.isArray(schema.prefixItems)) return schema.prefixItems.map((s) => make(s, name, depth + 1, random, path));
                const max = Number.isInteger(schema.maxItems) ? schema.maxItems : Infinity;
                const count = tooDeep ? min : Math.min(max, Math.max(min, 2));
                const out = [];
                for (let i = 0; i < count; i++) {
                    let item = make(schema.items || {}, name, depth + 1, random, path);
                    for (let n = 0; schema.uniqueItems === true && n < 20 && out.some((o) => JSON.stringify(o) === JSON.stringify(item)); n++) item = make(schema.items || {}, name, depth + 1, random, path);
                    if (schema.uniqueItems === true && out.length >= min && out.some((o) => JSON.stringify(o) === JSON.stringify(item))) break;
                    out.push(item);
                }
                return out;
            }
            if (type === 'integer' || type === 'number') return numberFor(schema, name, random);
            if (type === 'boolean') return random() < 0.5;
            return textFor(schema, name, random);
        }

        /** allOf put together. */
        function all(schema, path) {
            const { allOf, ...own } = schema;
            const parts = allOf.map((part) => {
                const found = follow(part);
                return isObject(found) && Array.isArray(found.allOf) ? all(found, path) : found;
            }).filter(isObject).concat(own);
            const out = {};
            for (const part of parts) {
                for (const [key, value] of Object.entries(part)) {
                    if (key === 'properties') out.properties = Object.assign({}, out.properties, value);
                    else if (key === 'required' && Array.isArray(value)) out.required = Array.from(new Set((out.required || []).concat(value)));
                    else if (key === 'example' && isObject(value) && isObject(out.example)) out.example = Object.assign({}, out.example, value);
                    else out[key] = value;
                }
            }
            // One part's example is not an example of the whole.
            if (isObject(out.example) && isObject(out.properties) && (out.required || []).some((k) => !has(out.example, k))) delete out.example;
            return out;
        }
        return { make, follow };
    }

    // --- Operations ---------------------------------------------------------------------

    /** [{ key, method, path, name, tag }] in the file's order. */
    function list(doc) {
        const out = [];
        for (const [path, item] of Object.entries(isObject(doc.paths) ? doc.paths : {})) {
            if (!isObject(item) || !path.startsWith('/')) continue;
            for (const method of METHODS) {
                const op = item[method];
                if (!isObject(op)) continue;
                out.push({
                    key: `${method.toUpperCase()} ${path}`, method: method.toUpperCase(), path,
                    name: String(op.summary || op.operationId || '').slice(0, 100), tag: Array.isArray(op.tags) && typeof op.tags[0] === 'string' ? op.tags[0].slice(0, 60) : ''
                });
            }
        }
        return out;
    }

    function baseOf(doc, notes) {
        if (versionOf(doc) === '2.0') {
            const scheme = Array.isArray(doc.schemes) ? (doc.schemes.includes('https') ? 'https' : doc.schemes[0]) : 'https';
            return (doc.host ? `${scheme}://${doc.host}` : '') + String(doc.basePath || '').replace(/\/+$/, '');
        }
        const server = Array.isArray(doc.servers) && isObject(doc.servers[0]) ? doc.servers[0] : {};
        const url = String(server.url || '').replace(/{([^{}]+)}/g, (whole, name) => {
            const v = isObject(server.variables) && isObject(server.variables[name]) ? server.variables[name].default : undefined;
            return v === undefined ? '' : String(v);
        });
        if (Array.isArray(doc.servers) && doc.servers.length > 1) notes.push(`The file names ${doc.servers.length} servers: the first one is used. Change the value apiBase for another.`);
        return url.replace(/\/+$/, '');
    }

    const jsonLike = (type) => /[/+]json\b/i.test(type);

    /** { type, text, value } of a documented answer, or null when it has no body. */
    function bodyOf(answer, produces, two, tools, random) {
        const { make, follow } = tools;
        const fromExamples = (media) => {
            if (has(media, 'example')) return { value: media.example };
            const first = isObject(media.examples) ? follow(Object.values(media.examples)[0]) : null;
            return isObject(first) && has(first, 'value') ? { value: first.value } : null;
        };
        let type;
        let value;
        if (two) {
            type = produces.find(jsonLike) || produces[0] || 'application/json';
            const examples = isObject(answer.examples) ? answer.examples : {};
            if (has(examples, type)) value = { value: examples[type] };
            else if (answer.schema) value = { value: make(answer.schema, '', 0, random) };
            else return null;
            if (follow(answer.schema || {}).type === 'file') return { type, text: '' };
        } else {
            const content = isObject(answer.content) ? answer.content : {};
            const types = Object.keys(content);
            if (types.length === 0) return null;
            type = types.find(jsonLike) || types.find((t) => t === '*/*') || types[0];
            const media = isObject(content[type]) ? content[type] : {};
            value = fromExamples(media) || (media.schema !== undefined ? { value: make(media.schema, '', 0, random) } : { value: jsonLike(type) ? {} : '' });
            if (type === '*/*') type = 'application/json';
        }
        if (jsonLike(type)) return { type, json: value.value, text: JSON.stringify(value.value, null, 2) };
        return { type, text: typeof value.value === 'string' ? value.value : JSON.stringify(value.value, null, 2) };
    }

    const statusName = (code, answer) => `${code} ${String((answer && answer.description) || '').split(/[.\n]/)[0].trim()}`.trim().slice(0, 100);

    /**
     * options: { pick: [operation keys] } (all when absent)
     *   -> { rules, skipped, warnings, environments, pack }
     */
    function convert(doc, options) {
        const opts = options || {};
        const notes = [];
        const tools = maker(doc, notes);
        const two = versionOf(doc) === '2.0';
        const title = String((isObject(doc.info) && doc.info.title) || 'API').slice(0, 60);
        const base = baseOf(doc, notes);
        // Two APIs can have the same title; the address tells them apart.
        const packId = 'openapi_' + FromCalls.fingerprint(title + '\n' + base).slice(0, 16);
        const idOf = (o) => 'openapi_' + FromCalls.fingerprint(packId + ' ' + o.key);
        const everything = list(doc);
        const wanted = Array.isArray(opts.pick) ? new Set(opts.pick) : null;
        const picked = everything.filter((o) => !wanted || wanted.has(o.key));
        const rules = [];
        const skipped = [];
        for (const o of picked.slice(LIMITS.OPERATIONS)) skipped.push({ name: o.key, reason: `At most ${LIMITS.OPERATIONS} operations at a time` });
        for (const o of picked.slice(0, LIMITS.OPERATIONS)) {
            const item = doc.paths[o.path];
            const op = item[o.method.toLowerCase()];
            const random = seeded(title + ' ' + o.key);
            const answers = [];
            const documented = Object.entries(isObject(op.responses) ? op.responses : {});
            for (const [code, raw] of documented) {
                const status = /^\d{3}$/.test(code) ? Number(code) : /^\dXX$/i.test(code) ? Number(code[0]) * 100 : code === 'default' ? (documented.length === 1 ? 200 : 500) : 0;
                if (status < 200 || status > 599 || answers.some((a) => a.statusCode === status)) continue;
                if (answers.length >= LIMITS.ANSWERS) break;
                const answer = tools.follow(raw);
                const headers = {};
                for (const [name, header] of Object.entries(isObject(answer.headers) ? answer.headers : {})) {
                    const h = tools.follow(header);
                    if (/^content-type$/i.test(name) || FromCalls.SIGN_IN.test(name)) continue;
                    const value = h.example !== undefined ? h.example : tools.make(h.schema || h, name, 1, random);
                    if (value !== null && typeof value !== 'object') headers[name] = String(value).replace(/[\r\n]+/g, ' ');
                }
                const made = o.method === 'HEAD' || [204, 205, 304].includes(status) ? null : bodyOf(answer, Array.isArray(op.produces) ? op.produces : Array.isArray(doc.produces) ? doc.produces : [], two, tools, random);
                const out = { id: 'a' + status, name: statusName(code, answer), mode: 'static', statusCode: status, headers, body: '', delay: 0 };
                if (made) {
                    headers['Content-Type'] = made.type;
                    if (made.json !== null && typeof made.json === 'object') {
                        out.body = made.json;
                        out.bodyText = made.text;
                    } else out.body = made.text;
                }
                answers.push(out);
            }
            if (answers.length === 0) {
                skipped.push({ name: o.key, reason: 'It documents no answer' });
                continue;
            }
            const first = answers.find((a) => a.statusCode < 300) || answers[0];
            const { id: active, name: _name, ...use } = first;
            const path = FromCalls.escapeRegex(o.path).replace(/\\{[^{}]*?\\}/g, '[^\\/?#]+');
            rules.push({
                id: idOf(o), name: (o.name ? `${o.name} (${o.key})` : o.key).slice(0, 120), enabled: true, type: 'mock', packId,
                match: { url: `/^{{env.apiBase}}${path}\\/?(?:[?#].*)?$/`, method: o.method },
                response: answers.length === 1 ? use : Object.assign({}, use, { variants: answers, active })
            });
        }
        const environments = { names: [title], values: [{ name: 'apiBase', values: { [title]: base } }], sites: [] };
        if (!/^https?:\/\//i.test(base)) notes.push(`The file does not say where the API is${base ? ' (only "' + base + '")' : ''}: give the value apiBase its address, like https://api.example.com${base || '/v1'}`);
        return {
            rules, skipped, environments, left: everything.filter((o) => !picked.includes(o)).map(idOf),
            warnings: Array.from(new Set(notes)).slice(0, 50).map((message) => ({ name: title, message })),
            pack: { id: packId, name: title, version: String((isObject(doc.info) && doc.info.version) || '1').slice(0, 40) }
        };
    }

    const api = { detect, convert, list, versionOf, makeValue: (doc, schema, seed) => maker(doc, []).make(schema, '', 0, seeded(seed || 'x')), LIMITS };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapImporters = global.SpliceTapImporters || {};
    global.SpliceTapImporters.openapi = api;
})(typeof window !== 'undefined' ? window : globalThis);
