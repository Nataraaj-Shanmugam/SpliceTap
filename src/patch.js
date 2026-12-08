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

    // P6-1: the application/* types whose bodies are text. Anything under
    // text/, and JSON or XML by their +json / +xml suffix, are text too.
    const TEXTUAL_APPLICATION_TYPES = [
        'application/json', 'application/xml',
        'application/javascript', 'application/x-javascript', 'application/ecmascript', 'application/x-ecmascript',
        'application/x-www-form-urlencoded',
        'application/graphql'
    ];

    /**
     * P6-1: is a body of this MIME type essence text that code can be handed
     * as a string — JSON, text/*, XML, JavaScript, form-urlencoded or
     * GraphQL? Images, audio, video, fonts, octet streams, PDFs and
     * multipart bodies are not; neither is an absent or malformed type.
     */
    function isTextualMimeEssence(essence) {
        if (typeof essence !== 'string') return false;
        const slash = stringIndexOf(essence, '/');
        if (slash <= 0) return false;
        const type = stringSlice(essence, 0, slash);
        const subtype = stringSlice(essence, slash + 1);
        if (regexpExec(MIME_TOKEN, type) === null || regexpExec(MIME_TOKEN, subtype) === null) return false;
        if (type === 'text' || isJsonMimeEssence(essence)) return true;
        if (subtype.length > 4 && stringSlice(subtype, -4) === '+xml') return true;
        for (let i = 0; i < TEXTUAL_APPLICATION_TYPES.length; i++) {
            if (TEXTUAL_APPLICATION_TYPES[i] === essence) return true;
        }
        return false;
    }

    const api = { jsonMergePatch, jsonMergePatchText, isPatchApplicable, isJsonMimeEssence, isTextualMimeEssence, reasonPhrase };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapPatch = api;
})(typeof window !== 'undefined' ? window : globalThis);
