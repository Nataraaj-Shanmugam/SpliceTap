/**
 * SpliceTap: the shape of answers, and what changed between two (feature 26).
 * UMD, pure.
 *
 * Shape is names and types, never values: a list has the shape of all its
 * items put together, a field seen both as text and as null is "text or null",
 * and an empty list proves nothing.
 */
(function (global) {
    'use strict';

    const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'list' : typeof v === 'boolean' ? 'true or false' : typeof v === 'object' ? 'object' : typeof v === 'string' ? 'text' : 'number');

    /** { types: Set, fields: Map(name -> { shape, always }), items: shape|null } */
    function shapeOf(value) {
        const type = typeOf(value);
        const shape = { types: new Set([type]), fields: null, items: null };
        if (type === 'object') {
            shape.fields = new Map(Object.entries(value).map(([name, v]) => [name, { shape: shapeOf(v), always: true }]));
        } else if (type === 'list') {
            for (const item of value.slice(0, 2000)) shape.items = shape.items ? join(shape.items, shapeOf(item)) : shapeOf(item);
        }
        return shape;
    }

    function join(a, b) {
        const out = { types: new Set([...a.types, ...b.types]), fields: null, items: null };
        if (a.fields || b.fields) {
            out.fields = new Map();
            const both = a.fields && b.fields;
            for (const [name, f] of a.fields || []) {
                const other = b.fields && b.fields.get(name);
                out.fields.set(name, other ? { shape: join(f.shape, other.shape), always: f.always && other.always } : { shape: f.shape, always: both ? false : f.always });
            }
            for (const [name, f] of b.fields || []) if (!out.fields.has(name)) out.fields.set(name, { shape: f.shape, always: both ? false : f.always });
        }
        if (a.items || b.items) out.items = a.items && b.items ? join(a.items, b.items) : a.items || b.items;
        return out;
    }

    const words = (types) => Array.from(types).sort().join(' or ');
    const step = (path, name) => (/^[A-Za-z_$][\w$-]*$/.test(name) ? (path ? path + '.' + name : name) : `${path}["${name}"]`);

    /**
     * What is different in `to`, as [{ path, kind, from, to }]; kind is
     * 'added', 'gone', 'type', 'null' (now sometimes null) or 'maybe' (now
     * sometimes missing).
     */
    function compareShapes(from, to, path) {
        const at = path || '';
        const out = [];
        const say = (kind, more) => out.push(Object.assign({ path: at || '(the whole answer)', kind }, more));
        const solid = (types) => new Set(Array.from(types).filter((t) => t !== 'null'));
        const a = solid(from.types);
        const b = solid(to.types);
        const nullNow = to.types.has('null') && !from.types.has('null');
        if (b.size === 0 && nullNow) say('null', { from: words(a), to: 'null' });
        else {
            const differs = a.size > 0 && b.size > 0 && Array.from(b).some((t) => !a.has(t));
            if (differs) say('type', { from: words(from.types), to: words(to.types) });
            else if (nullNow) say('null', { from: words(from.types), to: words(to.types) });
        }
        if (from.fields && to.fields) {
            for (const [name, f] of from.fields) {
                const now = to.fields.get(name);
                if (!now) out.push({ path: step(at, name), kind: 'gone', from: words(f.shape.types), to: '' });
                else {
                    out.push(...compareShapes(f.shape, now.shape, step(at, name)));
                    if (f.always && !now.always) out.push({ path: step(at, name), kind: 'maybe', from: 'always there', to: 'sometimes missing' });
                }
            }
            for (const [name, f] of to.fields) if (!from.fields.has(name)) out.push({ path: step(at, name), kind: 'added', from: '', to: words(f.shape.types) });
        }
        // An empty list on either side says nothing about its items.
        if (from.items && to.items) out.push(...compareShapes(from.items, to.items, at + '[*]'));
        return out;
    }

    const parse = (text) => { try { return { value: JSON.parse(text) }; } catch (e) { return null; } };
    const plainType = (type) => String(type || '').split(';')[0].trim().toLowerCase();

    /** Values that differ, for those who ask: [{ path, kind: 'value', from, to }]. */
    function compareValues(a, b, path) {
        const at = path || '';
        if (typeOf(a) !== typeOf(b)) return [];
        if (Array.isArray(a)) return a.slice(0, 200).flatMap((v, i) => (i < b.length ? compareValues(v, b[i], `${at}[${i}]`) : [])).concat(a.length !== b.length ? [{ path: at || '(the whole answer)', kind: 'value', from: `${a.length} items`, to: `${b.length} items` }] : []);
        if (a !== null && typeof a === 'object') return Object.keys(a).filter((k) => k in b).flatMap((k) => compareValues(a[k], b[k], step(at, k)));
        return a === b ? [] : [{ path: at || '(the whole answer)', kind: 'value', from: a, to: b }];
    }

    /**
     * Two answers { status, type, text }: { same, could, note, differences }.
     * `could` false: they cannot be compared, and `note` says why.
     */
    function compareAnswers(mine, real, options) {
        const opts = options || {};
        const out = { could: true, note: '', differences: [] };
        if (!real || !(real.status > 0)) return { could: false, note: 'The server did not answer', differences: [] };
        if (real.status === 401 || real.status === 403) return { could: false, note: `The server refused (${real.status}): sign in, or the comparison means nothing`, differences: [] };
        if (real.status >= 500 && mine.status < 500) return { could: false, note: `The server failed (${real.status})`, differences: [] };
        if (mine.status !== real.status) out.differences.push({ path: '(status)', kind: 'status', from: String(mine.status), to: String(real.status) });
        const [ta, tb] = [plainType(mine.type), plainType(real.type)];
        if (ta && tb && ta !== tb) out.differences.push({ path: '(content type)', kind: 'content', from: ta, to: tb });
        const [a, b] = [parse(mine.text || ''), parse(real.text || '')];
        if (a && b) {
            if (Array.isArray(b.value) && b.value.length === 0 && Array.isArray(a.value) && a.value.length > 0) out.note = 'The real list is empty, which proves nothing about its items';
            out.differences.push(...compareShapes(shapeOf(a.value), shapeOf(b.value)));
            if (opts.values) out.differences.push(...compareValues(a.value, b.value));
        } else if (!!a !== !!b) {
            out.differences.push({ path: '(the whole answer)', kind: 'type', from: a ? 'JSON' : 'not JSON', to: b ? 'JSON' : 'not JSON' });
        }
        const ignore = opts.ignore || [];
        out.differences = out.differences.filter((d) => !ignore.includes(d.path));
        return out;
    }

    // --- Taking the new field into a mock ------------------------------------------------

    const BIG = /(?:^|[[:,\s])-?\d{16,}/; // a number JavaScript would round
    /** 'a.b[*].c["x y"]' -> ['a', 'b', '*', 'c', 'x y'], or null when it is not one of ours. */
    function pathKeys(path) {
        if (path === '(the whole answer)') return [];
        const keys = [];
        const piece = /\[(\*)\]|\["((?:(?!"\]).)*)"\]|\.?([A-Za-z_$][\w$-]*)/gy;
        while (piece.lastIndex < path.length) {
            const at = piece.lastIndex;
            const m = piece.exec(path);
            if (!m || m.index !== at) return null;
            keys.push(m[1] ? { every: true } : m[2] !== undefined ? m[2] : m[3]);
        }
        return keys;
    }
    /** Every value at `keys`, in order; what is missing is left out. */
    function valuesAt(value, keys) {
        if (keys.length === 0) return [value];
        const [key, ...rest] = keys;
        if (key.every) return Array.isArray(value) ? value.flatMap((v) => valuesAt(v, rest)) : [];
        return value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key) ? valuesAt(value[key], rest) : [];
    }
    /**
     * The mock's JSON with one difference taken from the real answer, as text;
     * null when it cannot be done safely (then the rule is opened instead).
     * "Sometimes null" and "sometimes missing" are put in the last item only.
     */
    function take(mineText, realText, difference) {
        const [mine, real] = [parse(mineText), parse(realText)];
        const keys = pathKeys(difference.path);
        if (!mine || !real || !keys || BIG.test(mineText) || BIG.test(realText)) return null;
        if (keys.length === 0) return difference.kind === 'type' || difference.kind === 'null' ? JSON.stringify(real.value, null, 2) : null;
        const last = keys[keys.length - 1];
        // Where the change goes: [the object or list, its counterpart in the real answer].
        const holders = [];
        (function walk(at, there, left) {
            if (left.length === 1) { holders.push([at, there]); return; }
            const [key, ...rest] = left;
            if (key.every) { if (Array.isArray(at)) at.forEach((v, i) => walk(v, Array.isArray(there) ? there[i] : undefined, rest)); } else if (at !== null && typeof at === 'object' && Object.prototype.hasOwnProperty.call(at, key)) walk(at[key], there === null || typeof there !== 'object' ? undefined : there[key], rest);
        })(mine.value, real.value, keys);
        const kindOf = new Set(String(difference.to || '').split(' or '));
        const examples = valuesAt(real.value, keys).filter((v) => difference.kind !== 'type' || kindOf.has(typeOf(v)));
        const example = examples.find((v) => v !== null && v !== undefined);
        const some = difference.kind === 'null' || difference.kind === 'maybe';
        const inList = keys.slice(0, -1).some((k) => k.every);
        let done = 0;
        const places = some && inList ? holders.slice(-1) : holders;
        for (const [at, there] of places) {
            if (at === null || typeof at !== 'object') continue;
            for (const key of last.every ? (Array.isArray(at) ? Array.from(at.keys()).slice(some ? -1 : 0) : []) : [last]) {
                if (difference.kind === 'gone' || difference.kind === 'maybe') { if (last.every) continue; delete at[key]; } else if (difference.kind === 'null') at[key] = null;
                else if (difference.kind === 'added' || difference.kind === 'type') {
                    const own = there !== null && typeof there === 'object' && Object.prototype.hasOwnProperty.call(there, key) ? there[key] : undefined;
                    const value = own !== undefined && (difference.kind === 'added' || kindOf.has(typeOf(own))) ? own : example;
                    if (value === undefined) continue;
                    if (difference.kind === 'type' && typeOf(at[key]) === typeOf(value)) continue;
                    Object.defineProperty(at, key, { value: JSON.parse(JSON.stringify(value)), writable: true, enumerable: true, configurable: true });
                } else return null;
                done++;
            }
        }
        return done > 0 ? JSON.stringify(mine.value, null, 2) : null;
    }

    // --- Two recordings ----------------------------------------------------------------

    const ID = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{12,})$/i;
    /** /orders/71/items -> /orders/{id}/items */
    function generalPath(url) {
        try {
            const u = new URL(url);
            return u.pathname.split('/').map((s) => (ID.test(s) ? '{id}' : s)).join('/') + (u.searchParams.size === 0 && !u.search ? '' : '?' + Array.from(new Set(u.searchParams.keys())).sort().join('&'));
        } catch (e) {
            return String(url);
        }
    }

    function callName(call, matcher) {
        const operations = matcher && matcher.graphqlOperations && call.requestBody ? matcher.graphqlOperations(call.requestBody, call.url) : [];
        return `${call.method} ${generalPath(call.url)}` + (operations.length > 0 ? ` (${operations.map((o) => o.name || o.type).join(', ')})` : '');
    }

    const middle = (numbers) => { const s = numbers.slice().sort((a, b) => a - b); return s.length === 0 ? 0 : s[Math.floor(s.length / 2)]; };

    /**
     * Calls new, gone, sent more or fewer times, different in shape or status,
     * and slower (over twice and over 300 ms). Hosts are left out, since
     * environments have their own.
     */
    function compareRecordings(before, after, options) {
        const matcher = options && options.matcher;
        const group = (recording) => {
            const map = new Map();
            for (const call of recording.calls) {
                const name = callName(call, matcher);
                if (!map.has(name)) map.set(name, []);
                map.get(name).push(call);
            }
            return map;
        };
        const [a, b] = [group(before), group(after)];
        const rows = [];
        for (const [name, calls] of a) {
            const now = b.get(name);
            if (!now) {
                rows.push({ name, kind: 'gone', before: calls.length, after: 0, differences: [] });
                continue;
            }
            const whole = (list) => list.reduce((shape, c) => {
                const p = parse(c.text || '');
                if (!p) return shape;
                return shape ? join(shape, shapeOf(p.value)) : shapeOf(p.value);
            }, null);
            const differences = [];
            const statuses = (list) => Array.from(new Set(list.map((c) => c.status || 0))).sort().join(', ');
            if (statuses(calls) !== statuses(now)) differences.push({ path: '(status)', kind: 'status', from: statuses(calls), to: statuses(now) });
            const types = (list) => Array.from(new Set(list.map((c) => plainType(c.headers && c.headers['content-type'])).filter(Boolean))).sort().join(', ');
            if (types(calls) && types(now) && types(calls) !== types(now)) differences.push({ path: '(content type)', kind: 'content', from: types(calls), to: types(now) });
            const [sa, sb] = [whole(calls), whole(now)];
            if (sa && sb) differences.push(...compareShapes(sa, sb));
            if (options && options.values) {
                // The first call before against the first after, and so on: each place once.
                const told = new Set(differences.map((d) => d.path));
                calls.slice(0, now.length).forEach((c, i) => {
                    const [x, y] = [parse(c.text || ''), parse(now[i].text || '')];
                    if (!x || !y) return;
                    for (const d of compareValues(x.value, y.value)) if (differences.length < 200 && !told.has(d.path)) { told.add(d.path); differences.push(d); }
                });
            }
            const [ma, mb] = [middle(calls.map((c) => c.ms || 0)), middle(now.map((c) => c.ms || 0))];
            const slower = mb > ma * 2 && mb - ma > 300 ? { from: ma, to: mb } : null;
            if (differences.length > 0 || slower || calls.length !== now.length) {
                rows.push({ name, kind: differences.length > 0 ? 'changed' : slower ? 'slower' : 'count', before: calls.length, after: now.length, differences, slower });
            }
        }
        for (const [name, calls] of b) if (!a.has(name)) rows.push({ name, kind: 'new', before: 0, after: calls.length, differences: [] });
        return { rows, same: a.size - rows.filter((r) => r.kind !== 'new').length };
    }

    const api = { shapeOf, compareShapes, compareAnswers, compareRecordings, compareValues, take, generalPath, callName, join };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapShape = api;
})(typeof window !== 'undefined' ? window : globalThis);
