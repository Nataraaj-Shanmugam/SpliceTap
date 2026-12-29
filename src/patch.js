/**
 * SpliceTap Patch
 * RFC 7386 JSON Merge Patch implementation (UMD).
 * Loads as: (a) a plain MAIN-world script, (b) a CommonJS module under Jest,
 * (c) via ESM side-effect import.
 */
(function (global) {
    'use strict';

    // PER-2 (Contract B): the patch is rule data and this runs in the page's
    // realm, so nothing here is looked up on a prototype at call time. This
    // file loads at document_start, before any page script, so what it
    // captures is the genuine built-in. The patch may be a null-prototype
    // object or array (the state sync copies rules that way), and the objects
    // a merge builds have no prototype either: the interceptor stringifies the
    // result, and JSON.stringify asks every object it visits for `toJSON`,
    // which on an ordinary object is a lookup a page getter on
    // Object.prototype would answer with the merged patch values.
    const uncurryThis = Function.prototype.bind.bind(Function.prototype.call);
    const isArray = Array.isArray;
    const objectKeys = Object.keys;
    const objectCreate = Object.create;
    const objectDefineProperty = Object.defineProperty;
    const setPrototypeOf = Object.setPrototypeOf;
    const hasOwnProperty = uncurryThis(Object.prototype.hasOwnProperty);

    const isPlainObject = (v) => v !== null && typeof v === 'object' && !isArray(v);
    const hasOwn = (object, key) => hasOwnProperty(object, key);

    // PER-41: `target[key] = value` with key "__proto__" does not create a key,
    // it swaps the object's prototype — so a JSON document with a "__proto__"
    // property lost it in the merge (Object.assign did the same when copying
    // the original). Define the property instead. This also keeps the merge
    // from ever writing through to Object.prototype.
    // The descriptor has no prototype: defineProperty reads `get`, `set` and the
    // rest from it through the prototype chain, so an ordinary object literal
    // would ask Object.prototype for `get` (a page getter there receives the
    // descriptor, patch value included, or makes the call throw).
    function setOwn(target, key, value) {
        objectDefineProperty(target, key, { __proto__: null, value, writable: true, enumerable: true, configurable: true });
    }

    function copyOwn(source) {
        const copy = objectCreate(null);
        const keys = objectKeys(source);
        for (let i = 0; i < keys.length; i++) setOwn(copy, keys[i], source[keys[i]]);
        return copy;
    }

    // The RFC 7386 algorithm, applied recursively.
    function merge(original, patch) {
        if (!isPlainObject(patch)) return patch;

        const target = isPlainObject(original) ? copyOwn(original) : objectCreate(null);
        const keys = objectKeys(patch);
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const value = patch[key];
            if (value === null) {
                delete target[key];
            } else if (isPlainObject(value)) {
                // hasOwn: target["__proto__"] would otherwise read the prototype.
                setOwn(target, key, merge(hasOwn(target, key) ? target[key] : undefined, value));
            } else {
                setOwn(target, key, value);
            }
        }
        return target;
    }

    /**
     * PER-19 / PER-41: will jsonMergePatch actually change `target` with this
     * patch? False for an empty object patch (nothing to apply) and for an
     * object patch aimed at an array or a scalar (a merge needs an object to
     * merge into). True for anything else, including a non-object patch, which
     * replaces the target outright. The interceptor asks this to log a skip.
     */
    function isPatchApplicable(target, patch) {
        if (!isPlainObject(patch)) return true;
        if (objectKeys(patch).length === 0) return false;
        return target === undefined || target === null || isPlainObject(target);
    }

    /**
     * Apply an RFC 7386 JSON Merge Patch to `original`.
     * - If patch is not an object, or is an array -> return patch (replaces).
     * - PER-19: an empty object patch, or an object patch on an array or
     *   scalar `original`, returns `original` unchanged. RFC 7386 would
     *   replace the array with the merged `{}`, so patching an array-root
     *   response with `{}` served `{}` instead of the real data.
     * - Otherwise copy original (or {} if original is null/undefined), then
     *   for each key in patch: null deletes the key, an object recurses,
     *   anything else replaces the value. Nested levels follow the RFC:
     *   a non-object value is replaced by the merged object.
     * The objects it builds have no prototype (see the top of the file); a
     * caller that stringifies the result sees no difference.
     */
    function jsonMergePatch(original, patch) {
        if (original !== undefined && original !== null && !isPatchApplicable(original, patch)) {
            return original;
        }
        return merge(original, patch);
    }

    // --- RC-11: a lossless merge patch on JSON text ---
    //
    // jsonMergePatch works on parsed values, so a body that went through it
    // came back through JSON.parse and JSON.stringify: members the patch never
    // touched changed (12345678901234567890 became 12345678901234567000, 1e400
    // became null, -0 became 0, and the formatting was lost). This applies the
    // same RFC 7386 merge to the text itself. Each object the patch reaches is
    // scanned for its members' source spans; a member the patch sets, deletes
    // or merges into is rewritten, and every other byte of the text is kept.
    // Only the objects on the patch's own paths are scanned member by member;
    // everything else is skipped over (strings by indexOf), so a 1 MB body
    // costs one native JSON.parse (validation) and one pass over the parts
    // the patch reaches. Captured built-ins only: the text is response or
    // request data, and the patch is rule data (Contract B).
    const jsonParse = JSON.parse;
    const jsonStringify = JSON.stringify;
    const stringCharCodeAt = uncurryThis(String.prototype.charCodeAt);
    const stringIndexOf = uncurryThis(String.prototype.indexOf);
    const stringSlice = uncurryThis(String.prototype.slice);

    const QUOTE = 0x22;
    const BACKSLASH = 0x5c;
    const OPEN_BRACE = 0x7b;
    const CLOSE_BRACE = 0x7d;
    const OPEN_BRACKET = 0x5b;
    const CLOSE_BRACKET = 0x5d;
    const COMMA = 0x2c;
    const COLON = 0x3a;

    // An array without a prototype: an index assignment cannot reach a
    // setter a page put on Object.prototype (Contract B).
    function bareArray() {
        const list = [];
        setPrototypeOf(list, null);
        return list;
    }

    function isJsonSpace(c) {
        return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
    }

    function skipSpace(text, i) {
        while (i < text.length && isJsonSpace(stringCharCodeAt(text, i))) i++;
        return i;
    }

    // `i` is at an opening quote; the index after the closing one.
    function skipString(text, i) {
        let from = i + 1;
        for (;;) {
            const quote = stringIndexOf(text, '"', from);
            if (quote === -1) throw new SyntaxError('Unterminated string in JSON');
            let slashes = 0;
            for (let k = quote - 1; stringCharCodeAt(text, k) === BACKSLASH; k--) slashes++;
            if (slashes % 2 === 0) return quote + 1;
            from = quote + 1;
        }
    }

    // `i` is at the first character of a value; the index after it.
    function skipValue(text, i) {
        const first = stringCharCodeAt(text, i);
        if (first === QUOTE) return skipString(text, i);
        if (first === OPEN_BRACE || first === OPEN_BRACKET) {
            let depth = 0;
            for (let k = i; k < text.length; k++) {
                const c = stringCharCodeAt(text, k);
                if (c === QUOTE) {
                    k = skipString(text, k) - 1;
                } else if (c === OPEN_BRACE || c === OPEN_BRACKET) {
                    depth++;
                } else if (c === CLOSE_BRACE || c === CLOSE_BRACKET) {
                    depth--;
                    if (depth === 0) return k + 1;
                }
            }
            throw new SyntaxError('Unterminated value in JSON');
        }
        let k = i;
        while (k < text.length) {
            const c = stringCharCodeAt(text, k);
            if (c === COMMA || c === CLOSE_BRACE || c === CLOSE_BRACKET || isJsonSpace(c)) break;
            k++;
        }
        return k;
    }

    /**
     * The members of the object whose `{` is at `open`, in source order:
     * each with its decoded key and the spans of its key and value. `close`
     * is the index of the matching `}`.
     */
    function scanObject(text, open) {
        const members = bareArray();
        let i = skipSpace(text, open + 1);
        if (stringCharCodeAt(text, i) === CLOSE_BRACE) return { __proto__: null, open, close: i, members };
        for (;;) {
            const keyStart = i;
            const keyEnd = skipString(text, i);
            const raw = stringSlice(text, keyStart + 1, keyEnd - 1);
            const key = stringIndexOf(raw, '\\') === -1 ? raw : jsonParse(stringSlice(text, keyStart, keyEnd));
            i = skipSpace(text, keyEnd);
            if (stringCharCodeAt(text, i) !== COLON) throw new SyntaxError('Expected a colon in JSON');
            const valueStart = skipSpace(text, i + 1);
            const valueEnd = skipValue(text, valueStart);
            members[members.length] = { __proto__: null, key, keyStart, valueStart, valueEnd };
            i = skipSpace(text, valueEnd);
            const c = stringCharCodeAt(text, i);
            if (c === COMMA) {
                i = skipSpace(text, i + 1);
            } else if (c === CLOSE_BRACE) {
                return { __proto__: null, open, close: i, members };
            } else {
                throw new SyntaxError('Expected a comma or a closing brace in JSON');
            }
        }
    }

    // A patch value as JSON text: a nested object patch merged into nothing
    // (RFC 7386 drops its nulls), anything else as it is.
    function patchValueText(value) {
        return jsonStringify(isPlainObject(value) ? merge(undefined, value) : value);
    }

    /**
     * The object at `open` with `patch` merged into it, as text. Members the
     * patch does not name keep their source text, separators and order. A
     * key that appears more than once is read, as JSON.parse reads it, from
     * its last occurrence: that one is replaced or merged into, and a null
     * deletes every occurrence. New members are appended, compactly.
     */
    function patchObjectText(text, open, patch) {
        const scanned = scanObject(text, open);
        const members = scanned.members;
        const replaced = objectCreate(null); // member index -> new value text
        const deleted = objectCreate(null);  // member index -> true
        const added = bareArray();
        let changed = false;
        const keys = objectKeys(patch);
        for (let p = 0; p < keys.length; p++) {
            const key = keys[p];
            const value = patch[key];
            let last = -1;
            for (let m = 0; m < members.length; m++) {
                if (members[m].key === key) {
                    last = m;
                    if (value === null || value === undefined) {
                        deleted[m] = true;
                        changed = true;
                    }
                }
            }
            if (value === null || value === undefined) continue;
            let valueText;
            if (isPlainObject(value) && last !== -1 && stringCharCodeAt(text, members[last].valueStart) === OPEN_BRACE) {
                const member = members[last];
                valueText = patchObjectText(text, member.valueStart, value);
                if (valueText === stringSlice(text, member.valueStart, member.valueEnd)) continue;
            } else {
                valueText = patchValueText(value);
            }
            if (valueText === undefined) continue; // not representable in JSON (as JSON.stringify drops it)
            changed = true;
            if (last === -1) added[added.length] = jsonStringify(key) + ':' + valueText;
            else replaced[last] = valueText;
        }
        if (!changed) return stringSlice(text, open, scanned.close + 1);

        let out = '{';
        let kept = 0;
        for (let m = 0; m < members.length; m++) {
            if (deleted[m] === true) continue;
            const member = members[m];
            // In front of the member: the opening spacing for the first one
            // kept, else the original separator (spacing, comma, spacing)
            // that preceded it.
            out += kept === 0
                ? stringSlice(text, open + 1, members[0].keyStart)
                : stringSlice(text, members[m - 1].valueEnd, member.keyStart);
            out += stringSlice(text, member.keyStart, member.valueStart);
            out += replaced[m] !== undefined ? replaced[m] : stringSlice(text, member.valueStart, member.valueEnd);
            kept++;
        }
        for (let a = 0; a < added.length; a++) {
            out += (kept === 0 && a === 0 ? '' : ',') + added[a];
        }
        // The spacing before the closing brace, as it was.
        if (kept > 0) out += stringSlice(text, members[members.length - 1].valueEnd, scanned.close);
        return out + '}';
    }

    /**
     * RC-11: `text` (a JSON document) with the RFC 7386 merge patch `patch`
     * applied, as text, with everything the patch does not touch kept
     * byte for byte. The result parses to what jsonMergePatch(JSON.parse(text),
     * patch) would give (bar duplicate keys, which JSON.parse resolves the
     * same way on both). Throws a SyntaxError where JSON.parse does; pass
     * `validated` when the caller has already parsed the text successfully.
     * A patch jsonMergePatch would not apply (isPatchApplicable) returns the
     * text unchanged; a non-object patch replaces it.
     */
    function jsonMergePatchText(text, patch, validated) {
        if (typeof text !== 'string') throw new TypeError('JSON text expected');
        if (validated !== true) jsonParse(text);
        if (!isPlainObject(patch)) return jsonStringify(patch);
        const start = skipSpace(text, 0);
        const first = stringCharCodeAt(text, start);
        if (first !== OPEN_BRACE) {
            // null merges into an empty object, as jsonMergePatch does;
            // an array or a scalar is left alone (PER-19).
            return first === 0x6e /* n: the text is null */ ? jsonStringify(merge(undefined, patch)) : text;
        }
        if (objectKeys(patch).length === 0) return text;
        const end = skipValue(text, start);
        return stringSlice(text, 0, start) + patchObjectText(text, start, patch) + stringSlice(text, end);
    }

    // B2-F8: the reason phrase a patch-mode status override is served with,
    // from SpliceTap's table (src/templates.js getStatusText). That file is
    // not loaded in the page, so the table is repeated here; a unit test
    // (tests/b2-interceptor.test.js) keeps the two identical.
    const REASON_PHRASES = objectCreate(null);
    (function fill(entries) {
        const codes = objectKeys(entries);
        for (let i = 0; i < codes.length; i++) REASON_PHRASES[codes[i]] = entries[codes[i]];
    })({
        200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content',
        301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified',
        400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden',
        404: 'Not Found', 409: 'Conflict', 418: "I'm a Teapot",
        422: 'Unprocessable Entity', 429: 'Too Many Requests',
        500: 'Internal Server Error', 502: 'Bad Gateway',
        503: 'Service Unavailable', 504: 'Gateway Timeout'
    });

    /** B2-F8: the reason phrase for a status code, or '' for one the table lacks. */
    function reasonPhrase(code) {
        const key = typeof code === 'number' ? code : Number(code);
        return hasOwn(REASON_PHRASES, key) ? REASON_PHRASES[key] : '';
    }

    /**
     * RC-10: is this MIME type essence (lowercase type/subtype, without
     * parameters) a JSON MIME type in the WHATWG MIME Sniffing sense:
     * application/json, text/json, or any subtype ending in "+json"?
     */
    const MIME_TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
    const regexpExec = uncurryThis(RegExp.prototype.exec);
    function isJsonMimeEssence(essence) {
        if (typeof essence !== 'string') return false;
        const slash = stringIndexOf(essence, '/');
        if (slash <= 0) return false;
        const type = stringSlice(essence, 0, slash);
        const subtype = stringSlice(essence, slash + 1);
        if (regexpExec(MIME_TOKEN, type) === null || regexpExec(MIME_TOKEN, subtype) === null) return false;
        if (essence === 'application/json' || essence === 'text/json') return true;
        return subtype.length > 5 && stringSlice(subtype, -5) === '+json';
    }

    // --- Feature 11: point at a part of the answer and change it ---------------
    //
    // A list of operations on JSON text. The text is read into a tree whose
    // scalars keep their source text, so 12345678901234567890 and 1e400 come
    // out as they went in; only the parts an operation names are made anew.

    const NativeString = String;
    const mathImul = Math.imul;

    function rawNode(raw) {
        return { __proto__: null, kind: 'raw', raw };
    }

    /** A copy that can be changed without changing `node`. */
    function copyNode(node) {
        if (node.kind === 'raw') return node; // never changed, only replaced
        const copy = objectCreate(null);
        copy.kind = node.kind;
        const list = node.kind === 'object' ? node.members : node.items;
        const next = bareArray();
        for (let i = 0; i < list.length; i++) next[i] = node.kind === 'object' ? { __proto__: null, key: list[i].key, node: copyNode(list[i].node) } : copyNode(list[i]);
        if (node.kind === 'object') copy.members = next;
        else copy.items = next;
        return copy;
    }

    function readNode(text, i) {
        const first = stringCharCodeAt(text, i);
        const node = objectCreate(null);
        if (first === OPEN_BRACE) {
            const scanned = scanObject(text, i);
            node.kind = 'object';
            node.members = bareArray();
            for (let m = 0; m < scanned.members.length; m++) {
                const member = scanned.members[m];
                node.members[m] = { __proto__: null, key: member.key, node: readNode(text, member.valueStart) };
            }
            return node;
        }
        if (first === OPEN_BRACKET) {
            node.kind = 'array';
            node.items = bareArray();
            let k = skipSpace(text, i + 1);
            while (stringCharCodeAt(text, k) !== CLOSE_BRACKET) {
                node.items[node.items.length] = readNode(text, k);
                k = skipSpace(text, skipValue(text, k));
                if (stringCharCodeAt(text, k) === COMMA) k = skipSpace(text, k + 1);
            }
            return node;
        }
        return rawNode(stringSlice(text, i, skipValue(text, i)));
    }

    function nodeText(node) {
        if (node.kind === 'raw') return node.raw;
        let out = node.kind === 'object' ? '{' : '[';
        const list = node.kind === 'object' ? node.members : node.items;
        for (let i = 0; i < list.length; i++) {
            if (i > 0) out += ',';
            out += node.kind === 'object' ? jsonStringify(list[i].key) + ':' + nodeText(list[i].node) : nodeText(list[i]);
        }
        return out + (node.kind === 'object' ? '}' : ']');
    }

    /**
     * "orders[2].status", "orders[*].price", "[0].id", 'a["b.c"]' as steps:
     * a string (a member), a number (an item) or true (every item). Null when
     * it cannot be read.
     */
    function parsePath(path) {
        if (typeof path !== 'string' || path === '') return null;
        const steps = bareArray();
        let i = 0;
        while (i < path.length) {
            const c = path[i];
            if (c === '[') {
                if (path[i + 1] === '"') {
                    const end = skipString(path, i + 1);
                    if (path[end] !== ']') return null;
                    try { steps[steps.length] = jsonParse(stringSlice(path, i + 1, end)); } catch (e) { return null; }
                    i = end + 1;
                    continue;
                }
                const close = stringIndexOf(path, ']', i);
                const inner = close === -1 ? '' : stringSlice(path, i + 1, close);
                if (inner === '*') steps[steps.length] = true;
                else if (inner !== '' && regexpExec(/^[0-9]+$/, inner) !== null) steps[steps.length] = Number(inner);
                else return null;
                i = close + 1;
                continue;
            }
            if (c === '.') {
                if (i === 0) return null;
                i++;
            }
            let end = i;
            while (end < path.length && path[end] !== '.' && path[end] !== '[') end++;
            if (end === i) return null;
            steps[steps.length] = stringSlice(path, i, end);
            i = end;
        }
        return steps;
    }

    function pathText(steps) {
        let out = '';
        for (let i = 0; i < steps.length; i++) {
            const step = steps[i];
            if (step === true) out += '[*]';
            else if (typeof step === 'number') out += '[' + step + ']';
            else if (regexpExec(/[.[\]"]/, step) !== null || step === '') out += '[' + jsonStringify(step) + ']';
            else out += (out === '' ? '' : '.') + step;
        }
        return out;
    }

    // Every place `steps` leads to: { list, index } where list is a node's
    // members or items (the root is the only item of a list of its own).
    function places(rootList, steps) {
        let at = bareArray();
        at[0] = { __proto__: null, list: rootList, index: 0, owner: null };
        for (let s = 0; s < steps.length; s++) {
            const step = steps[s];
            const next = bareArray();
            for (let p = 0; p < at.length; p++) {
                const node = nodeAt(at[p]);
                if (typeof step === 'string') {
                    if (node.kind !== 'object') continue;
                    let last = step === '$first' && node.members.length > 0 ? 0 : -1;
                    for (let m = 0; m < node.members.length; m++) if (node.members[m].key === step) last = m;
                    if (last !== -1) next[next.length] = { __proto__: null, list: node.members, index: last, owner: node };
                    else if (s === steps.length - 1) next[next.length] = { __proto__: null, list: node.members, index: -1, owner: node, key: step };
                } else {
                    if (node.kind !== 'array') continue;
                    for (let i = step === true ? 0 : step; i < node.items.length; i++) {
                        next[next.length] = { __proto__: null, list: node.items, index: i, owner: node };
                        if (step !== true) break;
                    }
                }
            }
            at = next;
        }
        return at;
    }
    function nodeAt(place) {
        const held = place.list[place.index];
        return place.owner !== null && place.owner.kind === 'object' ? held.node : held;
    }
    function putNode(place, node) {
        if (place.owner !== null && place.owner.kind === 'object') place.list[place.index].node = node;
        else place.list[place.index] = node;
    }
    function dropAt(place) {
        const list = place.list;
        for (let i = place.index; i < list.length - 1; i++) list[i] = list[i + 1];
        list.length = list.length - 1;
    }

    /** The first plain value of the answer, in reading order: what "a field" means with nobody to ask. */
    function firstLeaf(node, steps) {
        if (node.kind === 'object') {
            for (let m = 0; m < node.members.length; m++) {
                steps[steps.length] = node.members[m].key;
                if (node.members[m].node.kind === 'raw' || firstLeaf(node.members[m].node, steps)) return true;
                steps.length = steps.length - 1;
            }
            return false;
        }
        if (node.kind === 'array' && node.items.length > 0) {
            steps[steps.length] = true;
            if (node.items[0].kind !== 'raw' && firstLeaf(node.items[0], steps)) return true;
            steps.length = steps.length - 1;
        }
        return false;
    }

    /** The items of a JSON array as they are written, or null when `text` is not one (feature 12). */
    function splitArray(text) {
        try {
            if (!isArray(jsonParse(text))) return null;
        } catch (e) {
            return null;
        }
        const out = bareArray();
        const open = skipSpace(text, 0);
        let i = skipSpace(text, open + 1);
        while (stringCharCodeAt(text, i) !== CLOSE_BRACKET) {
            const end = skipValue(text, i);
            out[out.length] = stringSlice(text, i, end);
            i = skipSpace(text, end);
            if (stringCharCodeAt(text, i) === COMMA) i = skipSpace(text, i + 1);
        }
        return out;
    }

    /** A small seeded generator (mulberry32 over an FNV-1a hash): the same seed gives the same numbers everywhere. */
    function seeded(seed) {
        let state = 0x811c9dc5;
        const text = NativeString(seed);
        for (let i = 0; i < text.length; i++) state = mathImul(state ^ stringCharCodeAt(text, i), 0x01000193);
        return function next() {
            state = (state + 0x6d2b79f5) | 0;
            let t = mathImul(state ^ (state >>> 15), 1 | state);
            t = (t + mathImul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function otherType(node) {
        if (node.kind === 'array') return { __proto__: null, kind: 'object', members: bareArray() };
        if (node.kind === 'object') return { __proto__: null, kind: 'array', items: bareArray() };
        const c = stringCharCodeAt(node.raw, 0);
        if (c === QUOTE) return rawNode('0');
        if (node.raw === 'null') return rawNode('0');
        return rawNode(jsonStringify(node.raw)); // a number, true or false, as text
    }

    function emptyTopLists(root, emptied) {
        if (root.kind === 'array') {
            root.items = bareArray();
            emptied[emptied.length] = 'the whole list';
            return;
        }
        if (root.kind !== 'object') return;
        for (let m = 0; m < root.members.length; m++) {
            const member = root.members[m];
            if (member.node.kind === 'array') {
                member.node.items = bareArray();
                emptied[emptied.length] = member.key;
            } else if (member.node.kind === 'object') {
                for (let n = 0; n < member.node.members.length; n++) {
                    const inner = member.node.members[n];
                    if (inner.node.kind !== 'array') continue;
                    inner.node.items = bareArray();
                    emptied[emptied.length] = member.key + '.' + inner.key;
                }
            }
        }
    }

    // One operation at one place. False when there is nothing there for it.
    function applyAt(op, place, seedText) {
        const name = op.op;
        if (place.index === -1) {
            if (name !== 'set') return false;
            place.list[place.list.length] = { __proto__: null, key: place.key, node: rawNode(jsonStringify(op.value)) };
            return true;
        }
        const node = nodeAt(place);
        if (name === 'set') {
            putNode(place, rawNode(jsonStringify(op.value)));
        } else if (name === 'remove') {
            if (place.owner === null) return false;
            dropAt(place);
        } else if (name === 'rename') {
            if (place.owner === null || place.owner.kind !== 'object') return false;
            place.list[place.index].key = NativeString(op.to);
        } else if (name === 'null') {
            putNode(place, rawNode('null'));
        } else if (name === 'type') {
            putNode(place, otherType(node));
        } else if (name === 'negate') {
            if (node.kind !== 'raw' || regexpExec(/^-?[0-9]/, node.raw) === null) return false;
            const raw = node.raw;
            if (regexpExec(/^-?0(\.0+)?$/, raw) !== null) return true;
            putNode(place, rawNode(raw[0] === '-' ? stringSlice(raw, 1) : '-' + raw));
        } else if (node.kind !== 'array') {
            return false;
        } else if (name === 'first') {
            if (node.items.length > op.n) node.items.length = op.n;
        } else if (name === 'repeat') {
            const had = node.items.length;
            if (had === 0) return false;
            for (let i = had; i < op.n; i++) node.items[i] = copyNode(node.items[i % had]); // a later step may change one of them
        } else if (name === 'shuffle') {
            const random = seeded(op.seed === undefined || op.seed === '' ? seedText : op.seed);
            for (let i = node.items.length - 1; i > 0; i--) {
                const j = Math.floor(random() * (i + 1));
                const held = node.items[i];
                node.items[i] = node.items[j];
                node.items[j] = held;
            }
        } else if (name === 'emptyLists') {
            node.items = bareArray();
        } else {
            return false;
        }
        return true;
    }

    /**
     * Apply `ops` (see docs/format/splicetap-3.md) to a JSON text. Returns
     * { text, changed, missing, emptied }: `missing` lists the paths that led
     * nowhere, `emptied` the lists that emptyLists emptied. Throws a
     * SyntaxError when the text is not JSON.
     */
    function applyAnswerOps(text, ops) {
        jsonParse(text);
        const start = skipSpace(text, 0);
        const roots = bareArray();
        roots[0] = readNode(text, start);
        const missing = bareArray();
        const emptied = bareArray();
        let changed = false;
        for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            if (op.op === 'emptyLists' && op.path === undefined) {
                const before = emptied.length;
                emptyTopLists(roots[0], emptied);
                if (emptied.length > before) changed = true;
                else missing[missing.length] = 'a list';
                continue;
            }
            let steps;
            if (op.path === '$first') {
                steps = bareArray();
                if (!firstLeaf(roots[0], steps)) steps = null;
            } else {
                steps = parsePath(op.path);
            }
            const at = steps === null ? bareArray() : places(roots, steps);
            let hit = false;
            // From the last to the first, so a removal moves nothing still to visit.
            for (let p = at.length - 1; p >= 0; p--) if (applyAt(op, at[p], text)) hit = true;
            if (hit) {
                changed = true;
                if (op.op === 'emptyLists') emptied[emptied.length] = op.path;
            } else {
                missing[missing.length] = NativeString(op.path);
            }
        }
        return { __proto__: null, text: changed ? nodeText(roots[0]) : text, changed, missing, emptied };
    }

    /**
     * Feature 11: find and replace in any text. `pairs`: { find, with, regex }.
     * A regex is compiled only when `regexSafe` allows it (its form was
     * checked when the rule was saved). Returns { text, count }.
     */
    const NativeRegExp = RegExp;
    function replaceText(text, pairs) {
        let out = NativeString(text);
        let count = 0;
        for (let i = 0; i < pairs.length; i++) {
            const pair = pairs[i];
            const put = NativeString(pair.with);
            let built = '';
            let from = 0;
            if (pair.regex === true) {
                let regex;
                try { regex = new NativeRegExp(pair.find, 'g'); } catch (e) { continue; }
                for (let found = regexpExec(regex, out); found !== null; found = regexpExec(regex, out)) {
                    built += stringSlice(out, from, found.index) + substitute(put, found);
                    from = found.index + found[0].length;
                    count++;
                    if (found[0].length === 0) regex.lastIndex = found.index + 1;
                }
            } else {
                if (pair.find === '') continue;
                for (let at = stringIndexOf(out, pair.find); at !== -1; at = stringIndexOf(out, pair.find, from)) {
                    built += stringSlice(out, from, at) + put;
                    from = at + pair.find.length;
                    count++;
                }
            }
            out = built + stringSlice(out, from);
        }
        return { __proto__: null, text: out, count };
    }
    /** $1 to $9 in a replacement, from a match. */
    function substitute(text, found) {
        if (stringIndexOf(text, '$') === -1) return text;
        let out = '';
        for (let i = 0; i < text.length; i++) {
            const digit = text[i] === '$' ? text[i + 1] : undefined;
            if (digit !== undefined && digit >= '1' && digit <= '9' && Number(digit) < found.length) {
                out += found[Number(digit)] === undefined ? '' : found[Number(digit)];
                i++;
            } else {
                out += text[i];
            }
        }
        return out;
    }

    const api = {
        jsonMergePatch, jsonMergePatchText, isPatchApplicable, isJsonMimeEssence, reasonPhrase,
        applyAnswerOps, parsePath, pathText, replaceText, seeded, splitArray
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapPatch = api;
})(typeof window !== 'undefined' ? window : globalThis);
