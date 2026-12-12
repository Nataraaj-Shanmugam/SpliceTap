/**
 * SpliceTap Matcher
 * Shared URL / header / GraphQL / rule matching logic (UMD).
 * Loads as: (a) a plain MAIN-world script, (b) a CommonJS module under Jest,
 * (c) via ESM side-effect import.
 */
(function (global) {
    'use strict';

    // PER-2 (Contract B): this runs in the page's realm and is handed every
    // rule, so anything it calls through a prototype or a global is a hook the
    // page can install before its first request: a getter on Object.prototype
    // fires when a rule lacks a property, a String.prototype method receives
    // each URL pattern, Array.prototype[Symbol.iterator] sees the rule list,
    // Map.prototype.get sees the cache keys. This file loads at document_start,
    // before any page script, so what it captures here is the genuine built-in.
    // Every built-in applied to rule data below is one of these, called with
    // the object as its first argument (uncurryThis) rather than looked up on
    // it, over index loops, and over rules that may be null-prototype objects
    // and arrays (state sync copies them so: there is no prototype to hook).
    const uncurryThis = Function.prototype.bind.bind(Function.prototype.call);

    const NativeRegExp = RegExp;
    const NativeString = String;
    const isArray = Array.isArray;
    const objectKeys = Object.keys;
    const objectCreate = Object.create;
    const objectSetPrototypeOf = Object.setPrototypeOf;
    const objectDefineProperty = Object.defineProperty;
    const hasOwnProperty = uncurryThis(Object.prototype.hasOwnProperty);
    const jsonParse = JSON.parse;
    const mathMax = Math.max;
    const mathMin = Math.min;
    const mathFloor = Math.floor;
    const dateNow = Date.now;
    const stringStartsWith = uncurryThis(String.prototype.startsWith);
    const stringEndsWith = uncurryThis(String.prototype.endsWith);
    const stringIncludes = uncurryThis(String.prototype.includes);
    const stringIndexOf = uncurryThis(String.prototype.indexOf);
    const stringSlice = uncurryThis(String.prototype.slice);
    const stringRepeat = uncurryThis(String.prototype.repeat);
    const stringReplace = uncurryThis(String.prototype.replace);
    const stringToLowerCase = uncurryThis(String.prototype.toLowerCase);
    const stringToUpperCase = uncurryThis(String.prototype.toUpperCase);
    const stringCharCodeAt = uncurryThis(String.prototype.charCodeAt);
    // RB-2: the URL parser, for a pattern's host names (IDNA). Captured with
    // its hostname getter, so a replaced URL or URL.prototype is never asked.
    const NativeURL = typeof URL === 'function' ? URL : null;
    const hostnameDescriptor = NativeURL ? Object.getOwnPropertyDescriptor(NativeURL.prototype, 'hostname') : null;
    const urlHostname = hostnameDescriptor && typeof hostnameDescriptor.get === 'function'
        ? uncurryThis(hostnameDescriptor.get)
        : null;
    // P6-7: and its href and protocol getters, to judge a Replace rule's
    // result (a valid http(s) URL, as the parser writes it).
    const urlGetter = (name) => {
        const descriptor = NativeURL ? Object.getOwnPropertyDescriptor(NativeURL.prototype, name) : null;
        return descriptor && typeof descriptor.get === 'function' ? uncurryThis(descriptor.get) : null;
    };
    const urlHref = urlGetter('href');
    const urlProtocol = urlGetter('protocol');
    // RegExp.prototype.test and String.prototype.replace/split look exec (and
    // @@replace, @@split) up on the object at call time, so a page that
    // replaced those would still see the text. The builtin exec reads nothing
    // from the regex but lastIndex, so matching goes through it directly.
    const regexExec = uncurryThis(RegExp.prototype.exec);
    const mapGet = uncurryThis(Map.prototype.get);
    const mapSet = uncurryThis(Map.prototype.set);
    const mapDelete = uncurryThis(Map.prototype.delete);
    const mapKeys = uncurryThis(Map.prototype.keys);
    const mapSize = uncurryThis(Object.getOwnPropertyDescriptor(Map.prototype, 'size').get);
    const mapIteratorNext = uncurryThis(Object.getPrototypeOf(new Map().keys()).next);
    const setHas = uncurryThis(Set.prototype.has);
    const setAdd = uncurryThis(Set.prototype.add);
    // console.error is handed patterns (and the engine's error for one, which
    // quotes it), so a page that replaced it would read them.
    const consoleObject = typeof console !== 'undefined' ? console : null;
    const consoleError = consoleObject && typeof consoleObject.error === 'function'
        ? uncurryThis(consoleObject.error)
        : null;
    function reportError(message, detail) {
        if (consoleError) consoleError(consoleObject, message, detail);
    }

    // A read that never reaches the prototype chain. Rules from the state sync
    // are null-prototype already; this keeps an ordinary object (a unit test, a
    // caller that did not copy) from hitting an Object.prototype getter named
    // `headers` or `graphql` when the rule simply lacks one.
    function own(object, key) {
        return hasOwnProperty(object, key) ? object[key] : undefined;
    }

    // Lists built here hold pattern-derived text, so they have no prototype to
    // hook: no setter at an index, no iterator, and only the helpers below.
    function newList() {
        const list = [];
        objectSetPrototypeOf(list, null);
        return list;
    }
    function listPush(list, value) {
        list[list.length] = value;
    }
    function listIncludes(list, value) {
        for (let i = 0; i < list.length; i++) if (list[i] === value) return true;
        return false;
    }
    function listAddUnique(list, value) {
        if (!listIncludes(list, value)) listPush(list, value);
    }
    function listOf(values) {
        const list = newList();
        for (let i = 0; i < values.length; i++) listPush(list, values[i]);
        return list;
    }
    // B2-F7: a rule without a `match` block reads its conditions from here.
    const EMPTY_MATCH = objectCreate(null);
    function nullProtoTable(entries) {
        const table = objectCreate(null);
        const keys = objectKeys(entries);
        for (let i = 0; i < keys.length; i++) table[keys[i]] = entries[keys[i]];
        return table;
    }

    // Rule types handled by the interceptor (fetch/XHR patch). 'headers' and
    // 'queryparams' are DNR-backed and are never matched here.
    const INTERCEPTOR_TYPES = new Set(['mock', 'block', 'delay', 'redirect']);
    // F3: request-body rules run as their own pass before the main one, so
    // they are deliberately not in INTERCEPTOR_TYPES.
    const REQUEST_BODY_TYPE = 'requestBody';

    // Compiled-pattern cache (P-4): matchUrl is called once per enabled rule on
    // every intercepted request, so recompiling a RegExp per call is pure waste.
    // Keyed by the raw pattern string; capped so a stream of unique/generated
    // patterns can't grow this unboundedly.
    //
    // PER-36: the cap used to be a flat 500 with FIFO eviction. A rule set of
    // 501+ patterns scanned in order then evicted, each lookup, exactly the
    // pattern the next lookup needed, so EVERY lookup missed and recompiled
    // (30 us -> 2.7 ms per request for regexes). The floor is still 500 for
    // callers that feed matchUrl a stream of unique patterns, but
    // findMatchingRule raises the cap to the size of the rule set it is
    // scanning: the number of patterns that can be live is bounded by the
    // rules, so the memory stays bounded too.
    const MAX_REGEX_URL_LENGTH = 8192;
    const PATTERN_CACHE_MIN = 500;
    let patternCacheMax = PATTERN_CACHE_MIN;
    const patternCache = new Map();
    // P6-5: conditions with a URL key, an operator or case-sensitive
    // matching, compiled once each. A Map of their own, so a composite key
    // can never be mistaken for a plain pattern; capped like patternCache.
    const conditionCache = new Map();

    // ReDoS guard. This used to be a shape test for nested quantifiers
    // (/\([^()]*[+*][^()]*\)[+*]/), which caught (a+)+ but sailed straight past
    // (a|a)+ — a textbook catastrophic shape that measured 42 SECONDS against a
    // 28-character URL, hanging the tab. Any shape blocklist is a guess about
    // which forms are slow; this measures whether THIS pattern is actually slow.
    //
    // The regex is run against escalating repetitions of a "unit" it can
    // consume, each followed by a terminator that forces a failed match — the
    // shape that makes a backtracking engine explore exponentially many paths.
    // Cost grows ~4x per +2 repetitions, so a catastrophic pattern crosses the
    // slow threshold while the probes are still cheap, and we stop before ever
    // reaching the slow ones.
    //
    // PER-3: the units used to be single alphanumeric runs plus one
    // two-character alternation, so any unit the probe never produced sailed
    // through: (api|api)+$ (three characters) and (-|-)+$, (\.|\.)+$, (_|_)+$,
    // (\/|\/)+$ (punctuation) cost ~11 s at 30 characters and were saved as
    // safe. Units now come from the pattern itself — its literal runs, its
    // alternation branches and the members of its character classes — plus a
    // fixed set: 'a' and '0' for \w, \d and ranges, ' ' for \s, '#' for \W and
    // \D, and the punctuation URLs are made of. Each is also tried after the
    // pattern's leading literal ('/api/' in /\/api\/(x|x)+$/), because the
    // repeated part is otherwise never reached. Terminators include a
    // character each negated class refuses, since [^/]+ happily eats the
    // default one. This is still a heuristic: a repeated part buried behind
    // non-literal text (\/users\/\d+\/(x|x)+$) is not reached.
    //
    // Measured: legitimate patterns finish in a few ms; catastrophic ones are
    // rejected in ~20 ms. Only ever paid once per unique pattern (cached).
    const PROBE_FIXED_UNITS = ['a', '0', ' ', '#', ...'-./_~%:?=&'];
    const PROBE_MIN_REPS = 14;
    const PROBE_MAX_REPS = 34;
    const PROBE_MAX_LENGTH = 160; // per probe string, so long units can't make the probe itself slow
    const PROBE_MAX_UNIT = 10;
    const PROBE_SLOW_MS = 5;      // one probe slower than this, twice running, is catastrophic
    const PROBE_ADAPT_MS = 0.4;   // slower than this: step the repetitions by 2, not 4
    const PROBE_TOTAL_MS = 150;   // hard bound on the whole check
    const performanceNow = (typeof performance !== 'undefined' && typeof performance.now === 'function')
        ? uncurryThis(performance.now)
        : null;
    const probeNow = performanceNow ? () => performanceNow(performance) : () => dateNow();

    // The default terminator. Built rather than written as an escape or a
    // literal: U+FFFF is a noncharacter, and a literal one in a shipped file
    // makes Chrome refuse to load the extension (scripts/chromium-text.js).
    const PROBE_DEFAULT_TERMINATOR = String.fromCharCode(0xFFFF);

    // Lookup tables keyed by a character of the pattern: no prototype, so a
    // getter on Object.prototype never learns which character was asked for.
    const CONTROL_ESCAPES = nullProtoTable({ n: '\n', r: '\r', t: '\t', f: '\f', v: '\v' });
    const CLASS_ESCAPE_SAMPLES = nullProtoTable({ d: '0', w: 'a', s: ' ' });
    // A character each negated class escape REFUSES. A terminator the pattern
    // can consume ends nothing: \W and \D happily eat U+FFFF, so a probe that
    // ends in it matches and never backtracks.
    const REFUSED_BY_ESCAPE = nullProtoTable({ D: '0', W: 'a', S: ' ' });

    const REGEX_SPECIALS = '.*+?^${}()|[]\\';

    function isDigit(ch) {
        return ch >= '0' && ch <= '9';
    }
    function isAlphanumeric(ch) {
        return isDigit(ch) || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
    }

    // Does the `{` at body[from] open a counted quantifier ({3}, {3,}, {3,5})?
    // This read the next 16 characters with /^\{\d+(,\d*)?\}/.
    function isBraceQuantifier(body, from) {
        const window = stringSlice(body, from, from + 16);
        let j = 1;
        let digits = 0;
        while (j < window.length && isDigit(window[j])) { j++; digits++; }
        if (digits === 0) return false;
        if (j < window.length && window[j] === ',') {
            j++;
            while (j < window.length && isDigit(window[j])) j++;
        }
        return j < window.length && window[j] === '}';
    }

    // The text with every regex metacharacter escaped.
    function escapeRegExp(text) {
        const source = NativeString(text);
        let out = '';
        for (let i = 0; i < source.length; i++) {
            const c = source[i];
            out += stringIndexOf(REGEX_SPECIALS, c) !== -1 ? '\\' + c : c;
        }
        return out;
    }

    // A wildcard pattern as regex source: every character literal, '*' as '.*'.
    function wildcardToRegexSource(pattern) {
        let out = '';
        for (let i = 0; i < pattern.length; i++) {
            const c = pattern[i];
            if (c === '*') out += '.*';
            else out += stringIndexOf(REGEX_SPECIALS, c) !== -1 ? '\\' + c : c;
        }
        return out;
    }

    // String.prototype.split for a one-character separator, without the @@split
    // lookup split performs on its separator (a hook there receives the text).
    function splitOn(text, separator) {
        const parts = newList();
        let from = 0;
        for (;;) {
            const at = stringIndexOf(text, separator, from);
            if (at === -1) break;
            listPush(parts, stringSlice(text, from, at));
            from = at + separator.length;
        }
        listPush(parts, stringSlice(text, from));
        return parts;
    }

    /**
     * Read the literal material out of a regex body: the runs of literal text
     * (split at groups, alternation and quantifiers — a quantifier detaches
     * the character it applies to), the single characters and class members
     * mentioned, a character each negated class (and '.') refuses, and the
     * leading literal. A scanner, not a parser; it only needs to find good
     * probes.
     */
    function analyzePattern(body) {
        const runs = newList();
        const chars = newList();
        const refused = newList();
        let prefix = '';
        let leading = true;
        let run = '';

        // body[k] past the end falls through to String.prototype[k], so every
        // read that can overshoot goes through here.
        const at = (k) => (k >= 0 && k < body.length ? body[k] : undefined);
        const addChar = (c) => listAddUnique(chars, c);
        const flush = () => {
            if (run.length > 0) listPush(runs, run);
            if (leading) { prefix = run; leading = false; }
            run = '';
        };
        const skipTo = (from, ch) => {
            const close = stringIndexOf(body, ch, from);
            return close === -1 ? body.length : close;
        };

        for (let i = 0; i < body.length; i++) {
            const c = body[i];
            if (c === '\\') {
                const next = at(++i);
                if (next === undefined) break;
                if (CONTROL_ESCAPES[next]) {
                    run += CONTROL_ESCAPES[next];
                } else if (isAlphanumeric(next)) {
                    // \d \w \s \b, a backreference, \xHH, \p{..}: no literal.
                    flush();
                    if (REFUSED_BY_ESCAPE[next]) listPush(refused, REFUSED_BY_ESCAPE[next]);
                    if ((next === 'p' || next === 'P') && at(i + 1) === '{') i = skipTo(i, '}');
                    if (next === 'k' && at(i + 1) === '<') i = skipTo(i, '>');
                } else {
                    run += next;
                    addChar(next);
                }
            } else if (c === '*' || c === '+' || c === '?'
                || (c === '{' && isBraceQuantifier(body, i))) {
                if (c === '{') i = skipTo(i, '}');
                if (run.length > 0) {
                    // The quantifier binds to the last character only.
                    const last = stringSlice(run, -1);
                    run = stringSlice(run, 0, -1);
                    flush();
                    listPush(runs, last);
                }
            } else if (c === '(') {
                flush();
                if (at(i + 1) === '?') {
                    i++;
                    const kind = at(i + 1);
                    if (kind === ':' || kind === '=' || kind === '!') {
                        i++;
                    } else if (kind === '<') {
                        i++;
                        if (at(i + 1) === '=' || at(i + 1) === '!') i++;
                        else i = skipTo(i, '>');
                    }
                }
            } else if (c === '.') {
                flush();
                listPush(refused, '\n'); // the one character '.' will not consume
            } else if (c === ')' || c === '|' || c === '$') {
                flush();
            } else if (c === '^') {
                if (!leading || run.length > 0) flush();
            } else if (c === '[') {
                flush();
                let j = i + 1;
                const negated = at(j) === '^';
                if (negated) j++;
                const members = newList();
                for (; j < body.length && body[j] !== ']'; j++) {
                    let m = body[j];
                    if (m === '\\') {
                        m = at(++j);
                        if (m === undefined) break;
                        if (isAlphanumeric(m)) {
                            if (CLASS_ESCAPE_SAMPLES[m]) listPush(members, CLASS_ESCAPE_SAMPLES[m]);
                            continue;
                        }
                    }
                    listPush(members, m);
                }
                i = j;
                if (negated) {
                    if (members.length > 0) listPush(refused, members[0]);
                } else {
                    for (let k = 0; k < members.length && k < 4; k++) addChar(members[k]);
                }
            } else {
                run += c;
                addChar(c);
            }
        }
        flush();

        return { runs, chars, refused, prefix: stringSlice(prefix, 0, 60) };
    }

    function probeUnits(info) {
        const units = newList();
        // The pattern's own literal runs.
        let derived = 0;
        for (let i = 0; i < info.runs.length && derived < 12; i++) {
            if (info.runs[i].length <= PROBE_MAX_UNIT) { listAddUnique(units, info.runs[i]); derived++; }
        }
        // Its single characters, and two of them alternating: (a|b)+ style ambiguity.
        const singles = mathMin(8, info.chars.length);
        for (let i = 0; i < singles; i++) listAddUnique(units, info.chars[i]);
        const pairable = mathMin(3, singles);
        for (let a = 0; a < pairable; a++) {
            for (let b = a + 1; b < pairable; b++) listAddUnique(units, info.chars[a] + info.chars[b]);
        }
        for (let i = 0; i < PROBE_FIXED_UNITS.length; i++) listAddUnique(units, PROBE_FIXED_UNITS[i]);
        return units;
    }

    // SWS-7: the probe measures; this reads. A repeated part behind
    // non-literal text (\/users\/\d+\/(x|x)+$) is never reached by the probe,
    // and (x|x)+ then costs ~125 ms at 24 characters, x4 per two more. Any
    // quantified group (+, *, {n,} or {n,m>1}) whose alternatives can match
    // the same text is refused: two branches that are the same, that overlap
    // atom by atom up to the shorter one's end ((a|ab)*) or up to a repeated
    // atom ((a+|a)+), or an optional branch beside another ((a|a?)+). An
    // atom is a literal, an escape, '.', or a [class]; two atoms overlap when
    // some sample character matches both. A nested group is opaque (left to
    // the probe), so a legitimate (png|jpg|gif)+ or (foo|bar)*baz passes.
    const OVERLAP_SAMPLE = 'aAbBzZ09_-./ :?=&%~#\t\n';

    function matchingParen(body, open) {
        let depth = 0;
        for (let i = open; i < body.length; i++) {
            const c = body[i];
            if (c === '\\') { i++; continue; }
            if (c === '[') {
                for (i++; i < body.length && body[i] !== ']'; i++) if (body[i] === '\\') i++;
                continue;
            }
            if (c === '(') depth++;
            else if (c === ')' && --depth === 0) return i;
        }
        return -1;
    }

    // The quantifier at body[i], if any: { min0, repeats, end }.
    function readQuantifier(body, i) {
        const c = body[i];
        let result = null;
        if (c === '*') result = { min0: true, repeats: true, end: i + 1 };
        else if (c === '+') result = { min0: false, repeats: true, end: i + 1 };
        else if (c === '?') result = { min0: true, repeats: false, end: i + 1 };
        else if (c === '{' && isBraceQuantifier(body, i)) {
            const close = stringIndexOf(body, '}', i);
            const inner = stringSlice(body, i + 1, close);
            const comma = stringIndexOf(inner, ',');
            const min = comma === -1 ? inner : stringSlice(inner, 0, comma);
            const max = comma === -1 ? inner : stringSlice(inner, comma + 1);
            result = { min0: +min === 0, repeats: max === '' || +max > 1, end: close + 1 };
        }
        if (result && body[result.end] === '?') result.end++; // lazy
        return result;
    }

    // A branch as atoms; null when it holds something this does not read.
    function tokenizeBranch(branch) {
        const tokens = newList();
        let i = 0;
        while (i < branch.length) {
            const c = branch[i];
            let text;
            let opaque = false;
            if (c === '\\') {
                const next = branch[i + 1];
                if (next === undefined) return null;
                if (next === 'u' || next === 'x' || next === 'p' || next === 'P' || next === 'k' || next === 'c' ||
                    isDigit(next) || next === 'b' || next === 'B') {
                    return null;
                }
                text = c + next;
                i += 2;
            } else if (c === '[') {
                let j = i + 1;
                for (; j < branch.length && branch[j] !== ']'; j++) if (branch[j] === '\\') j++;
                if (j >= branch.length) return null;
                text = stringSlice(branch, i, j + 1);
                i = j + 1;
            } else if (c === '(') {
                const close = matchingParen(branch, i);
                if (close === -1) return null;
                text = '';
                opaque = true;
                i = close + 1;
            } else if (c === '^' || c === '$' || c === '|' || c === '*' || c === '+' || c === '?') {
                return null;
            } else {
                text = c;
                i++;
            }
            const q = readQuantifier(branch, i);
            if (q) i = q.end;
            listPush(tokens, { text, opaque, min0: !!q && q.min0, repeats: !!q && q.repeats });
        }
        return tokens;
    }

    function atomsOverlap(a, b) {
        if (a.opaque || b.opaque) return false;
        if (a.text === b.text) return true;
        let ra;
        let rb;
        try {
            ra = new NativeRegExp('^(?:' + a.text + ')$', 'is');
            rb = new NativeRegExp('^(?:' + b.text + ')$', 'is');
        } catch (error) {
            return false;
        }
        for (let i = 0; i < OVERLAP_SAMPLE.length; i++) {
            const ch = OVERLAP_SAMPLE[i];
            if (regexExec(ra, ch) !== null && regexExec(rb, ch) !== null) return true;
        }
        return false;
    }

    function branchesAmbiguous(x, y) {
        const shorter = mathMin(x.length, y.length);
        for (let i = 0; i < shorter; i++) {
            if (!atomsOverlap(x[i], y[i])) return false;
            if (x[i].repeats || y[i].repeats) return true;
        }
        return true;
    }

    function splitAlternatives(inner) {
        const branches = newList();
        let depth = 0;
        let from = 0;
        for (let i = 0; i < inner.length; i++) {
            const c = inner[i];
            if (c === '\\') { i++; continue; }
            if (c === '[') {
                for (i++; i < inner.length && inner[i] !== ']'; i++) if (inner[i] === '\\') i++;
                continue;
            }
            if (c === '(') depth++;
            else if (c === ')') depth--;
            else if (c === '|' && depth === 0) {
                listPush(branches, stringSlice(inner, from, i));
                from = i + 1;
            }
        }
        listPush(branches, stringSlice(inner, from));
        return branches;
    }

    function hasOverlappingAlternation(body) {
        for (let i = 0; i < body.length; i++) {
            const c = body[i];
            if (c === '\\') { i++; continue; }
            if (c === '[') {
                for (i++; i < body.length && body[i] !== ']'; i++) if (body[i] === '\\') i++;
                continue;
            }
            if (c !== '(') continue;
            const close = matchingParen(body, i);
            if (close === -1) return false;
            const q = readQuantifier(body, close + 1);
            let innerStart = i + 1;
            let lookaround = false;
            if (body[innerStart] === '?') {
                const kind = body[innerStart + 1];
                if (kind === ':') {
                    innerStart += 2;
                } else if (kind === '<' && body[innerStart + 2] !== '=' && body[innerStart + 2] !== '!') {
                    const gt = stringIndexOf(body, '>', innerStart);
                    innerStart = gt === -1 ? close : gt + 1;
                } else {
                    lookaround = true;
                }
            }
            if (q && q.repeats && !lookaround) {
                const branches = splitAlternatives(stringSlice(body, innerStart, close));
                if (branches.length > 1) {
                    const parsed = newList();
                    for (let b = 0; b < branches.length; b++) listPush(parsed, tokenizeBranch(branches[b]));
                    for (let a = 0; a < parsed.length; a++) {
                        if (!parsed[a]) continue;
                        let nullable = true;
                        for (let t = 0; t < parsed[a].length; t++) if (!parsed[a][t].min0) nullable = false;
                        if (nullable) return true;
                        for (let b = a + 1; b < parsed.length; b++) {
                            if (parsed[b] && branchesAmbiguous(parsed[a], parsed[b])) return true;
                        }
                    }
                }
            }
            // Groups nested inside are visited as the walk continues from i + 1.
        }
        return false;
    }

    function isCatastrophicRegex(regexBody) {
        let re;
        try {
            re = new NativeRegExp(regexBody, 'i');
        } catch (error) {
            return true;
        }

        // SWS-7: the structural check first; a failure of it fails closed.
        try {
            if (hasOverlappingAlternation(regexBody)) return true;
        } catch (error) {
            return true;
        }

        const info = analyzePattern(regexBody);
        const prefixes = info.prefix ? ['', info.prefix] : [''];
        const terminators = newList();
        listPush(terminators, PROBE_DEFAULT_TERMINATOR);
        for (let i = 0; i < info.refused.length && terminators.length < 4; i++) listAddUnique(terminators, info.refused[i]);
        const start = probeNow();

        const time = (text) => {
            const began = probeNow();
            regexExec(re, text);
            return probeNow() - began;
        };

        try {
            const units = probeUnits(info);
            for (let u = 0; u < units.length; u++) {
                const unit = units[u];
                const maxReps = mathMin(PROBE_MAX_REPS, mathFloor(PROBE_MAX_LENGTH / unit.length));
                for (let p = 0; p < prefixes.length; p++) {
                    for (let t = 0; t < terminators.length; t++) {
                        for (let reps = PROBE_MIN_REPS; reps <= maxReps;) {
                            const text = prefixes[p] + stringRepeat(unit, reps) + terminators[t];
                            const took = time(text);
                            // A lone slow probe can be a GC pause or a busy
                            // machine; an exponential one is slow every time.
                            if (took > PROBE_SLOW_MS && time(text) > PROBE_SLOW_MS) return true;
                            if (probeNow() - start > PROBE_TOTAL_MS) return true;
                            reps += took > PROBE_ADAPT_MS ? 2 : 4;
                        }
                    }
                }
            }
        } catch (error) {
            return true;
        }
        return false;
    }

    // --- RB-2: one spelling of a URL for patterns and requests ---------------
    //
    // A pattern written as the address bar shows a URL (*/wiki/São_Paulo)
    // never matched the request a page sends: the browser percent-encodes
    // non-ASCII text (S%C3%A3o_Paulo) and turns an internationalised host
    // name into punycode (bücher.de is xn--bcher-kva.de). Both sides are now
    // put in that form, the one the URL parser writes and the network layer
    // matches against (Chrome's declarativeNetRequest documents exactly this
    // form):
    //   - in the host (after "scheme://", "*://" or a leading "//", up to the
    //     next / ? or #), each whole label with non-ASCII text goes through
    //     the URL parser's IDNA (lowercased, punycode). A label with a * in
    //     it cannot be converted and stays encoded as below, matching nothing;
    //   - everywhere else, every character the URL parser percent-encodes in
    //     a path, query or fragment is encoded the same way: non-ASCII text
    //     as its UTF-8 bytes (%C3%A3), and controls, space, ", < and >.
    // So a pattern matches whether the page wrote the URL raw or encoded, and
    // whether the pattern was written raw or encoded. Percent escapes are
    // compared case-insensitively (%c3 is %C3), as all URL matching is.
    // Non-ASCII letters themselves are compared exactly as written: their
    // encoded bytes differ by case (Ã is %C3%83, ã is %C3%A3), as they do in
    // the network layer. A /regex/ pattern is not rewritten: it is run
    // against this form of the URL, so it must spell non-ASCII text encoded.
    const HEX_DIGITS = '0123456789ABCDEF';

    function percentByte(byte) {
        return '%' + HEX_DIGITS[byte >> 4] + HEX_DIGITS[byte & 15];
    }

    // What the URL parser encodes in every part a pattern can name besides
    // the host: the C0 controls (tab, LF and CR it removes instead, so they
    // are left alone), space, ", <, > and everything above '~'.
    function encodedByParser(code) {
        if (code > 0x7e) return true;
        if (code < 0x20) return code !== 0x09 && code !== 0x0a && code !== 0x0d;
        return code === 0x20 || code === 0x22 || code === 0x3c || code === 0x3e;
    }

    function hasEncodable(text, from, to) {
        for (let i = from; i < to; i++) if (encodedByParser(stringCharCodeAt(text, i))) return true;
        return false;
    }

    // text[from, to) percent-encoded as the URL parser encodes a path: UTF-8,
    // upper-case hex; a lone surrogate becomes U+FFFD, as it does there.
    function percentEncode(text, from, to) {
        let out = '';
        for (let i = from; i < to; i++) {
            let code = stringCharCodeAt(text, i);
            if (!encodedByParser(code)) {
                out += text[i];
                continue;
            }
            if (code >= 0xd800 && code <= 0xdfff) {
                const next = i + 1 < to ? stringCharCodeAt(text, i + 1) : 0;
                if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
                    code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
                    i++;
                } else {
                    code = 0xfffd;
                }
            }
            if (code < 0x80) {
                out += percentByte(code);
            } else if (code < 0x800) {
                out += percentByte(0xc0 | (code >> 6)) + percentByte(0x80 | (code & 63));
            } else if (code < 0x10000) {
                out += percentByte(0xe0 | (code >> 12)) + percentByte(0x80 | ((code >> 6) & 63)) +
                    percentByte(0x80 | (code & 63));
            } else {
                out += percentByte(0xf0 | (code >> 18)) + percentByte(0x80 | ((code >> 12) & 63)) +
                    percentByte(0x80 | ((code >> 6) & 63)) + percentByte(0x80 | (code & 63));
            }
        }
        return out;
    }

    // One host label as the URL parser writes it (IDNA: mapped, lowercased,
    // punycode). A label with a * in it, or one the parser refuses, is only
    // percent-encoded: it then matches no host, rather than a wrong one.
    function canonicalLabel(label) {
        if (!hasEncodable(label, 0, label.length)) return label;
        if (NativeURL !== null && urlHostname !== null && stringIndexOf(label, '*') === -1) {
            try {
                const host = urlHostname(new NativeURL('http://' + label + '/'));
                if (typeof host === 'string' && host !== '') return host;
            } catch (error) {
                // not a host label: encoded below
            }
        }
        return percentEncode(label, 0, label.length);
    }

    // Where the host part of a URL or pattern is: after "scheme://" (or
    // "*://"; only when no / ? or # comes before it) or a leading "//", up to
    // the next / ? or #. null when it names no host.
    function hostSpan(text) {
        let start = -1;
        const separator = stringIndexOf(text, '://');
        if (separator !== -1) {
            start = separator + 3;
            for (let i = 0; i < separator; i++) {
                const c = text[i];
                if (c === '/' || c === '?' || c === '#') { start = -1; break; }
            }
        }
        if (start === -1 && stringStartsWith(text, '//')) start = 2;
        if (start === -1) return null;
        let end = start;
        while (end < text.length && text[end] !== '/' && text[end] !== '?' && text[end] !== '#') end++;
        const span = objectCreate(null);
        span.start = start;
        span.end = end;
        return span;
    }

    function canonicalHost(text, from, to) {
        // User info ("user@") is encoded like a path; the host after it by label.
        let hostFrom = from;
        for (let i = to - 1; i >= from; i--) {
            if (text[i] === '@') { hostFrom = i + 1; break; }
        }
        let out = percentEncode(text, from, hostFrom);
        let labelFrom = hostFrom;
        for (let i = hostFrom; i <= to; i++) {
            if (i === to || text[i] === '.' || text[i] === ':') {
                out += canonicalLabel(stringSlice(text, labelFrom, i));
                if (i < to) out += text[i];
                labelFrom = i + 1;
            }
        }
        return out;
    }

    /**
     * RB-2: a URL, or a wildcard or substring pattern, in the form the URL
     * parser writes (see above). Text that is already in it is returned as
     * it is; anything that is not a string too.
     */
    function canonicalUrlText(text) {
        if (typeof text !== 'string' || !hasEncodable(text, 0, text.length)) return text;
        const span = hostSpan(text);
        if (span === null) return percentEncode(text, 0, text.length);
        return percentEncode(text, 0, span.start) + canonicalHost(text, span.start, span.end) +
            percentEncode(text, span.end, text.length);
    }

    function isRegexForm(pattern) {
        return typeof pattern === 'string' && pattern.length >= 2 &&
            stringStartsWith(pattern, '/') && stringEndsWith(pattern, '/');
    }

    /**
     * RB-2: a URL pattern as it is matched: a wildcard or substring pattern
     * in the URL parser's form, a /regex/ unchanged. The network layer
     * (service_worker/dnr.js) compiles this form, so a pattern means the same
     * there as in the page.
     */
    function canonicalPattern(pattern) {
        return isRegexForm(pattern) ? pattern : canonicalUrlText(pattern);
    }

    /** RB-2: does a /regex/ pattern spell non-ASCII text literally (it can never be in a URL)? */
    function regexHasLiteralNonAscii(pattern) {
        if (!isRegexForm(pattern)) return false;
        for (let i = 1; i < pattern.length - 1; i++) if (stringCharCodeAt(pattern, i) > 0x7f) return true;
        return false;
    }

    // A request URL as patterns are matched against it. A two-slot memo: one
    // scan asks about the absolute URL and the page's own spelling of it in
    // turn (PER-8), the same two strings for every rule.
    let subjectInA = null;
    let subjectOutA = null;
    let subjectInB = null;
    let subjectOutB = null;
    function canonicalSubject(url) {
        if (url === subjectInA) return subjectOutA;
        if (url === subjectInB) return subjectOutB;
        subjectInB = subjectInA;
        subjectOutB = subjectOutA;
        subjectInA = url;
        subjectOutA = canonicalUrlText(url);
        return subjectOutA;
    }

    // --- RA-7: ReDoS verdicts computed once, by the background --------------
    //
    // The timing probe (isCatastrophicRegex) costs about half a millisecond
    // per pattern, and it ran in every frame, at the frame's first request:
    // 20-43 ms of main-thread time with 50 regex rules, for patterns the
    // background had already checked at save. The background now judges
    // each pattern once and sends the verdicts with the rules
    // (setRegexVerdicts); a pattern without one is still probed here.
    // Verdicts reach this file only from the extension (the background's
    // state, or the frame's creator's relay), never from the page.
    let knownVerdicts = new Map();

    /**
     * RA-7: take the background's verdicts, { '/regex/': true (safe to run) |
     * false (refused) }. Anything else in the table is ignored. Replaces the
     * previous table; compiled patterns stay cached.
     */
    function setRegexVerdicts(table) {
        const next = new Map();
        if (table && typeof table === 'object') {
            const keys = objectKeys(table);
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                const value = table[key];
                if (isRegexForm(key) && (value === true || value === false)) mapSet(next, key, value);
            }
        }
        knownVerdicts = next;
    }

    /**
     * RA-7: may this /regex/ pattern run? The background's verdict when there
     * is one; otherwise the probe (it compiles, and is not catastrophic).
     */
    function regexSafe(pattern) {
        const known = mapGet(knownVerdicts, pattern);
        if (known === true || known === false) return known;
        const body = stringSlice(pattern, 1, -1);
        return body.length > 0 && !isCatastrophicRegex(body);
    }

    // Single-slot memo for the last URL's lowercase form (P-4): within one
    // findMatchingRule scan, matchUrl is called repeatedly with the SAME url
    // across many rules, so this turns an O(rules) toLowerCase() cost into
    // O(1) for everything after the first substring-match rule.
    // RB-2: two slots, for the same reason as canonicalSubject's.
    let lastUrl = null;
    let lastUrlLower = null;
    let prevUrl = null;
    let prevUrlLower = null;

    /**
     * Compile (and cache) a URL pattern into a matchable descriptor.
     * - pattern wrapped in /.../ -> regex (checked FIRST, see Q-3)
     * - pattern contains '*' -> wildcard, full-match regex (also covers pattern === '*')
     * - otherwise -> substring match
     * Malformed, empty, or potentially-catastrophic regex bodies compile to
     * a 'never' descriptor (fail closed) rather than throwing or hanging.
     */
    function compilePattern(pattern) {
        const cached = mapGet(patternCache, pattern);
        if (cached) return cached;

        let compiled;
        try {
            if (typeof pattern !== 'string') {
                compiled = { kind: 'never' };
            } else if (stringStartsWith(pattern, '/') && stringEndsWith(pattern, '/')) {
                const regexBody = stringSlice(pattern, 1, -1);
                if (regexBody.length === 0) {
                    // Q-10: '/' or '//' must not become an empty regex that matches everything.
                    compiled = { kind: 'never' };
                } else if (!regexSafe(pattern)) {
                    reportError('SpliceTap: refusing potentially catastrophic regex pattern:', pattern);
                    compiled = { kind: 'never' };
                } else {
                    compiled = { kind: 'regex', regex: new NativeRegExp(regexBody, 'i') };
                }
            } else if (stringIncludes(pattern, '*')) {
                // RB-2: the literal parts as the URL parser writes them. The
                // rewrite leaves '*' (and every other ASCII character it does
                // not encode) where it was.
                const text = canonicalUrlText(pattern);
                // PERF-7: the overwhelmingly common shapes here are '*/api/x*',
                // '/api/x*' and '*/api/x' — a single literal with stars around
                // it. Those are exactly includes/startsWith/endsWith, so
                // compiling them to a regex meant paying the regex engine on
                // every rule for every request to answer a substring question.
                // Multi-literal patterns ('a*b') still compile to a regex.
                //
                // The anchored '^...$' form the regex branch uses makes these
                // equivalences exact: '*X*' is "contains X", 'X*' is "starts
                // with X", '*X' is "ends with X".
                const segments = splitOn(text, '*');
                let literalCount = 0;
                let firstLiteral = '';
                for (let i = 0; i < segments.length; i++) {
                    if (segments[i].length > 0) {
                        if (literalCount === 0) firstLiteral = segments[i];
                        literalCount++;
                    }
                }

                if (literalCount === 0) {
                    compiled = { kind: 'any' }; // '*', '**', ...
                } else if (literalCount === 1) {
                    const literal = stringToLowerCase(firstLiteral);
                    const openLeft = segments[0] === '';
                    const openRight = segments[segments.length - 1] === '';

                    if (openLeft && openRight) {
                        compiled = { kind: 'substring', lower: literal };
                    } else if (openRight) {
                        compiled = { kind: 'prefix', lower: literal };
                    } else {
                        compiled = { kind: 'suffix', lower: literal };
                    }
                } else {
                    compiled = { kind: 'regex', regex: new NativeRegExp('^' + wildcardToRegexSource(text) + '$', 'i') };
                }
            } else {
                compiled = { kind: 'substring', lower: stringToLowerCase(canonicalUrlText(pattern)) };
            }
        } catch (error) {
            reportError('Error compiling URL pattern:', error);
            compiled = { kind: 'never' };
        }

        // A loop, not an if: the cap follows the rule set (PER-36), so it can
        // also shrink between scans.
        while (mapSize(patternCache) >= patternCacheMax) {
            mapDelete(patternCache, mapIteratorNext(mapKeys(patternCache)).value);
        }
        mapSet(patternCache, pattern, compiled);
        return compiled;
    }

    /**
     * Match a URL against a pattern.
     * - pattern wrapped in /.../ -> regex test (checked FIRST — see Q-3: a
     *   regex containing '*' must not be misread as a wildcard)
     * - pattern contains '*' -> wildcard, full-match regex (also covers pattern === '*')
     * - otherwise -> substring match
     * All comparisons are case-insensitive.
     * RB-2: both the URL and a wildcard or substring pattern are compared in
     * the form the URL parser writes (see canonicalUrlText), so it does not
     * matter whether either spells non-ASCII text raw or percent-encoded.
     */
    function matchUrl(url, pattern) {
        if (!url || !pattern) return false;

        const compiled = compilePattern(pattern);
        if (compiled.kind === 'never') return false;
        if (compiled.kind === 'any') return true;

        // RB-2: the URL in the parser's form, as the pattern is.
        const subject = canonicalSubject(url);

        if (compiled.kind === 'regex') {
            // SWS-7: a regex is never run on an absurdly long URL (a page or
            // the network observer can hand the matcher any length).
            if (subject.length > MAX_REGEX_URL_LENGTH) return false;
            return regexExec(compiled.regex, subject) !== null;
        }

        if (subject !== lastUrl) {
            if (subject === prevUrl) {
                const lower = prevUrlLower;
                prevUrl = lastUrl;
                prevUrlLower = lastUrlLower;
                lastUrl = subject;
                lastUrlLower = lower;
            } else {
                prevUrl = lastUrl;
                prevUrlLower = lastUrlLower;
                lastUrl = subject;
                lastUrlLower = stringToLowerCase(subject);
            }
        }

        if (compiled.kind === 'prefix') return stringStartsWith(lastUrlLower, compiled.lower);
        if (compiled.kind === 'suffix') return stringEndsWith(lastUrlLower, compiled.lower);
        return stringIncludes(lastUrlLower, compiled.lower);
    }

    // --- P6-5: URL key, operator and case ------------------------------------
    //
    // A rule's `match.url` used to be one pattern whose kind came from its
    // syntax (see compilePattern), always compared case-insensitively. Three
    // optional fields now say how it is compared:
    //   urlKey        'url' (default) the whole URL; 'host' the host name
    //                 alone (no port, no user info); 'path' the path alone
    //                 (no query string, no fragment);
    //   urlOperator   'auto' (default) today's inference from the syntax;
    //                 'equals', 'contains', 'wildcard' (* is any text, the
    //                 whole text must match) or 'regex' (the pattern IS the
    //                 regular expression: no /.../ around it). With an
    //                 explicit operator the pattern is taken literally for
    //                 it: '*' is text for equals and contains;
    //   caseSensitive true compares letters exactly, for every operator.
    // A rule with none of them (or their defaults) goes through matchUrl,
    // unchanged. Both sides are compared in RB-2's form: the host in
    // punycode and lowercased (the URL parser's own form), the rest
    // percent-encoded. A host or path pattern is put in that form as a host
    // or a path; a regex is never rewritten.
    const URL_KEYS = listOf(['url', 'host', 'path']);
    const URL_OPERATORS = listOf(['auto', 'equals', 'contains', 'wildcard', 'regex']);

    function isHexDigit(ch) {
        return isDigit(ch) || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
    }

    // P6-5: with case-sensitive matching a percent escape is still one byte
    // whatever the case of its hex digits (%c3 is %C3), so both sides spell
    // escapes in upper case, the form the URL parser writes.
    function upperEscapes(text) {
        if (stringIndexOf(text, '%') === -1) return text;
        let out = '';
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (c === '%' && i + 2 < text.length && isHexDigit(text[i + 1]) && isHexDigit(text[i + 2])) {
                out += '%' + stringToUpperCase(text[i + 1]) + stringToUpperCase(text[i + 2]);
                i += 2;
            } else {
                out += c;
            }
        }
        return out;
    }

    // The host of a URL in RB-2's form: no user info, no port, lowercased
    // (host names are not case-sensitive, and the parser lowercases them).
    // null when the text names no host (a relative URL).
    function hostOfText(text) {
        const span = hostSpan(text);
        if (span === null) return null;
        let from = span.start;
        let to = span.end;
        for (let i = to - 1; i >= from; i--) {
            if (text[i] === '@') { from = i + 1; break; }
        }
        if (text[from] === '[') {
            const close = stringIndexOf(text, ']', from);
            if (close !== -1 && close < to) to = close + 1;
        } else {
            const colon = stringIndexOf(text, ':', from);
            if (colon !== -1 && colon < to) to = colon;
        }
        return stringToLowerCase(stringSlice(text, from, to));
    }

    // The path of a URL: after the host (or from the start of a relative
    // URL) up to the query or fragment. '/' for an absolute URL with none.
    function pathOfText(text) {
        const span = hostSpan(text);
        const from = span === null ? 0 : span.end;
        let to = from;
        while (to < text.length && text[to] !== '?' && text[to] !== '#') to++;
        const path = stringSlice(text, from, to);
        return span !== null && path === '' ? '/' : path;
    }

    // A URL's parts as conditions compare them, for the last two URLs asked
    // about (one scan asks about the absolute URL and the page's spelling).
    let partsInA = null;
    let partsOutA = null;
    let partsInB = null;
    let partsOutB = null;
    function urlParts(url) {
        if (url === partsInA) return partsOutA;
        if (url === partsInB) return partsOutB;
        const canonical = canonicalSubject(url);
        const parts = objectCreate(null);
        parts.url = canonical;
        parts.host = hostOfText(canonical);
        parts.path = pathOfText(canonical);
        parts.folded = objectCreate(null); // key + case -> compared text
        partsInB = partsInA;
        partsOutB = partsOutA;
        partsInA = url;
        partsOutA = parts;
        return parts;
    }

    // The text a condition is compared against: the URL, host or path,
    // lowercased unless the condition is case-sensitive.
    function subjectOf(parts, key, caseSensitive) {
        const raw = parts[key];
        if (typeof raw !== 'string') return null;
        const slot = key + (caseSensitive ? ':cs' : ':ci');
        const cached = parts.folded[slot];
        if (cached !== undefined) return cached;
        const text = caseSensitive ? upperEscapes(raw) : stringToLowerCase(raw);
        parts.folded[slot] = text;
        return text;
    }

    // A literal (non-regex) pattern in RB-2's form for its key.
    function canonicalLiteral(pattern, key) {
        if (!hasEncodable(pattern, 0, pattern.length)) return pattern;
        if (key === 'host') return canonicalHost(pattern, 0, pattern.length);
        if (key === 'path') return percentEncode(pattern, 0, pattern.length);
        return canonicalUrlText(pattern);
    }

    /**
     * P6-5: the operator a condition is compared with: an explicit one, or
     * for 'auto' the one the pattern's syntax implies (compilePattern's
     * order: /.../ is a regex, then * a wildcard, else contains). `text` is
     * what that operator compares (a regex body without its slashes).
     */
    function resolveOperator(pattern, operator) {
        const out = objectCreate(null);
        out.operator = operator;
        out.text = pattern;
        if (operator === 'auto') {
            if (isRegexForm(pattern)) {
                out.operator = 'regex';
                out.text = stringSlice(pattern, 1, -1);
            } else {
                out.operator = stringIncludes(pattern, '*') ? 'wildcard' : 'contains';
            }
        }
        return out;
    }

    function isDefaultCondition(key, operator, caseSensitive) {
        return (key === undefined || key === 'url') && (operator === undefined || operator === 'auto') && caseSensitive !== true;
    }

    /**
     * P6-5: compile (and cache) a condition into a descriptor like
     * compilePattern's, plus `key` and `cs`. Kinds: never, any, exact,
     * prefix, suffix, substring, regex. Unknown keys or operators (a stored
     * rule the schema would refuse) compile to never: fail closed.
     */
    function compileCondition(pattern, key, operator, caseSensitive) {
        const cacheKey = key + '\u0000' + operator + '\u0000' + (caseSensitive ? '1' : '0') + '\u0000' + pattern;
        const cached = mapGet(conditionCache, cacheKey);
        if (cached) return cached;

        const compiled = objectCreate(null);
        compiled.key = key;
        compiled.cs = caseSensitive;
        compiled.kind = 'never';
        try {
            if (typeof pattern === 'string' && pattern !== '' && listIncludes(URL_KEYS, key) && listIncludes(URL_OPERATORS, operator)) {
                const resolved = resolveOperator(pattern, operator);
                const op = resolved.operator;
                if (op === 'regex') {
                    const body = resolved.text;
                    // RA-7: the verdict is keyed by the /body/ form, whichever
                    // way the regex was given.
                    if (body.length === 0) {
                        compiled.kind = 'never';
                    } else if (!regexSafe('/' + body + '/')) {
                        reportError('SpliceTap: refusing potentially catastrophic regex pattern:', body);
                    } else {
                        compiled.kind = 'regex';
                        compiled.regex = new NativeRegExp(body, caseSensitive ? '' : 'i');
                    }
                } else {
                    let text = canonicalLiteral(resolved.text, key);
                    text = caseSensitive ? upperEscapes(text) : stringToLowerCase(text);
                    if (op === 'equals') {
                        compiled.kind = 'exact';
                        compiled.text = text;
                    } else if (op === 'contains') {
                        compiled.kind = 'substring';
                        compiled.text = text;
                    } else if (!stringIncludes(text, '*')) {
                        compiled.kind = 'exact'; // a wildcard without * is the whole text
                        compiled.text = text;
                    } else {
                        // As compilePattern does: one literal between stars is
                        // a string test, more need the regex engine.
                        const segments = splitOn(text, '*');
                        let literals = 0;
                        let first = '';
                        for (let i = 0; i < segments.length; i++) {
                            if (segments[i].length > 0) {
                                if (literals === 0) first = segments[i];
                                literals++;
                            }
                        }
                        const openLeft = segments[0] === '';
                        const openRight = segments[segments.length - 1] === '';
                        if (literals === 0) {
                            compiled.kind = 'any';
                        } else if (literals === 1) {
                            compiled.text = first;
                            compiled.kind = openLeft && openRight ? 'substring' : (openRight ? 'prefix' : 'suffix');
                        } else {
                            compiled.kind = 'regex';
                            compiled.regex = new NativeRegExp('^' + wildcardToRegexSource(text) + '$', caseSensitive ? '' : 'i');
                        }
                    }
                }
            }
        } catch (error) {
            reportError('Error compiling URL pattern:', error);
            compiled.kind = 'never';
        }

        while (mapSize(conditionCache) >= patternCacheMax) {
            mapDelete(conditionCache, mapIteratorNext(mapKeys(conditionCache)).value);
        }
        mapSet(conditionCache, cacheKey, compiled);
        return compiled;
    }

    function matchCompiled(compiled, subject) {
        if (compiled.kind === 'never' || subject === null) return false;
        if (compiled.kind === 'any') return true;
        if (compiled.kind === 'regex') {
            if (subject.length > MAX_REGEX_URL_LENGTH) return false; // SWS-7
            return regexExec(compiled.regex, subject) !== null;
        }
        if (compiled.kind === 'exact') return subject === compiled.text;
        if (compiled.kind === 'prefix') return stringStartsWith(subject, compiled.text);
        if (compiled.kind === 'suffix') return stringEndsWith(subject, compiled.text);
        return stringIncludes(subject, compiled.text);
    }

    // The condition fields of a match block, read once: { pattern, key,
    // operator, cs, plain } (plain: none set, so matchUrl decides).
    function conditionOf(match) {
        const m = match && typeof match === 'object' ? match : EMPTY_MATCH;
        const key = own(m, 'urlKey');
        const operator = own(m, 'urlOperator');
        const cs = own(m, 'caseSensitive');
        const out = objectCreate(null);
        out.pattern = own(m, 'url');
        out.plain = isDefaultCondition(key, operator, cs);
        out.key = key === undefined ? 'url' : key;
        out.operator = operator === undefined ? 'auto' : operator;
        out.cs = cs === true;
        return out;
    }

    /**
     * P6-5: does `url` meet a match block's URL condition (`url`, with its
     * `urlKey`, `urlOperator` and `caseSensitive`)? A block with none of the
     * three is judged by matchUrl, exactly as before. Also takes a bare
     * pattern string, which is matchUrl.
     */
    function matchUrlCondition(url, match) {
        if (typeof match === 'string') return matchUrl(url, match);
        if (!url || typeof url !== 'string') return false;
        const m = match && typeof match === 'object' ? match : EMPTY_MATCH;
        const key = own(m, 'urlKey');
        const operator = own(m, 'urlOperator');
        const cs = own(m, 'caseSensitive');
        const pattern = own(m, 'url');
        if (isDefaultCondition(key, operator, cs)) return matchUrl(url, pattern);
        if (typeof pattern !== 'string' || pattern === '') return false;
        const compiled = compileCondition(pattern, key === undefined ? 'url' : key,
            operator === undefined ? 'auto' : operator, cs === true);
        if (compiled.kind === 'never') return false;
        return matchCompiled(compiled, subjectOf(urlParts(url), compiled.key, compiled.cs));
    }

    /**
     * P6-5: the regex a condition runs, as { body, flags, key }, or null when
     * it is not a regex: a /regex/ pattern under 'auto', or any pattern under
     * 'regex'. The ReDoS verdict is not consulted here.
     */
    function conditionRegex(match) {
        const condition = conditionOf(match);
        if (typeof condition.pattern !== 'string' || condition.pattern === '') return null;
        if (!listIncludes(URL_OPERATORS, condition.operator) || !listIncludes(URL_KEYS, condition.key)) return null;
        const resolved = resolveOperator(condition.pattern, condition.operator);
        if (resolved.operator !== 'regex' || resolved.text === '') return null;
        const out = objectCreate(null);
        out.body = resolved.text;
        out.flags = condition.cs ? '' : 'i';
        out.key = condition.key;
        return out;
    }

    /**
     * RA-7 / P6-5 / P6-7: every regex a rule runs, in the /body/ form its
     * ReDoS verdict is keyed by: its URL condition's (however it was given)
     * and a Replace rule's regex `from`. The background judges each once.
     */
    function ruleRegexKeys(rule) {
        // An ordinary array: the background iterates it.
        const keys = [];
        if (!rule || typeof rule !== 'object') return keys;
        const regex = conditionRegex(own(rule, 'match'));
        if (regex !== null) keys[keys.length] = '/' + regex.body + '/';
        const replace = replaceSettings(rule);
        const fromKey = replace !== null && replace.regex && replace.from !== '' ? '/' + replace.from + '/' : null;
        if (fromKey !== null && !listIncludes(keys, fromKey)) keys[keys.length] = fromKey;
        return keys;
    }

    // --- P6-7: Replace String ------------------------------------------------
    //
    // A redirect rule with `redirect.mode: 'replace'` sends the request to
    // its own URL with the FIRST occurrence of `replace.from` replaced by
    // `replace.to`. With `replace.regex`, `from` is a regular expression and
    // `to` may use $1-$9 and $& (the whole match); either way it is compared
    // case-insensitively unless the rule's match.caseSensitive is set. The
    // URL is the absolute one, in RB-2's form, so a plain `from` written
    // with non-ASCII text is found in the percent-encoded URL.

    // { from, to, regex, cs } for a Replace rule, or null.
    function replaceSettings(rule) {
        const redirect = own(rule, 'redirect');
        if (!redirect || typeof redirect !== 'object' || own(redirect, 'mode') !== 'replace') return null;
        const replace = own(redirect, 'replace');
        if (!replace || typeof replace !== 'object') return null;
        const from = own(replace, 'from');
        const to = own(replace, 'to');
        const match = own(rule, 'match');
        const out = objectCreate(null);
        out.from = typeof from === 'string' ? from : '';
        out.to = typeof to === 'string' ? to : '';
        out.regex = own(replace, 'regex') === true;
        out.cs = !!match && typeof match === 'object' && own(match, 'caseSensitive') === true;
        return out;
    }

    // `to` with $1-$9 and $& filled in from a regex match. A reference past
    // the last group, $0 and any other $ stay literal, as in String.replace.
    function expandReplacement(to, found) {
        let out = '';
        for (let i = 0; i < to.length; i++) {
            const next = i + 1 < to.length ? to[i + 1] : undefined;
            if (to[i] === '$' && next === '&') {
                out += found[0];
                i++;
            } else if (to[i] === '$' && next !== undefined && next >= '1' && next <= '9' && Number(next) < found.length) {
                const group = found[Number(next)];
                out += group === undefined ? '' : group;
                i++;
            } else {
                out += to[i];
            }
        }
        return out;
    }

    /**
     * P6-7: what a Replace rule does to a URL, as { state } with state
     * 'none' (not a Replace rule, or nothing to replace), 'absent' (`from`
     * is not in the URL), 'same' (replacing changes nothing), 'error' (with
     * `error`: why the result cannot be used) or 'ok' (with `url`, the new
     * URL as the URL parser writes it).
     */
    function replaceOutcome(url, rule) {
        const settings = replaceSettings(rule);
        if (settings === null || typeof url !== 'string' || url === '' || settings.from === '') {
            return nullProtoTable({ state: 'none' });
        }
        const subject = canonicalSubject(url);
        let start = -1;
        let length = 0;
        let insert = settings.to;
        if (settings.regex) {
            if (!regexSafe('/' + settings.from + '/')) {
                return nullProtoTable({ state: 'error', error: 'its From regular expression is invalid or too slow to run safely' });
            }
            if (subject.length > MAX_REGEX_URL_LENGTH) return nullProtoTable({ state: 'absent' }); // SWS-7
            let found;
            try {
                found = regexExec(new NativeRegExp(settings.from, settings.cs ? '' : 'i'), subject);
            } catch (error) {
                return nullProtoTable({ state: 'error', error: 'its From regular expression is invalid' });
            }
            if (found === null) return nullProtoTable({ state: 'absent' });
            start = found.index;
            length = found[0].length;
            insert = expandReplacement(settings.to, found);
        } else {
            const needle = canonicalUrlText(settings.from);
            start = settings.cs
                ? stringIndexOf(subject, needle)
                : stringIndexOf(stringToLowerCase(subject), stringToLowerCase(needle));
            if (start === -1) return nullProtoTable({ state: 'absent' });
            length = needle.length;
        }
        const replaced = stringSlice(subject, 0, start) + insert + stringSlice(subject, start + length);
        if (replaced === subject) return nullProtoTable({ state: 'same' });
        let href = null;
        try {
            const parsed = new NativeURL(replaced);
            const protocol = urlProtocol ? urlProtocol(parsed) : '';
            if (protocol === 'http:' || protocol === 'https:') href = urlHref ? urlHref(parsed) : replaced;
        } catch (error) {
            href = null;
        }
        if (href === null) {
            const shownResult = replaced.length > 80 ? stringSlice(replaced, 0, 79) + '…' : replaced;
            return nullProtoTable({ state: 'error', error: 'the result "' + shownResult + '" is not a valid http(s) URL' });
        }
        // The parser's spelling can undo the change (a host's case): still the same request.
        if (href === subject || href === url) return nullProtoTable({ state: 'same' });
        return nullProtoTable({ state: 'ok', url: href });
    }

    /**
     * P6-7: a Replace rule applied to a request URL. Returns null when the
     * URL stays as it is (`from` is not in it, or replacing changes
     * nothing): the rule does not apply. Otherwise { url } with the new URL
     * as the URL parser writes it, or { error } saying why it cannot be
     * used (the result is not a valid http(s) URL, or the regex cannot run).
     */
    function applyReplace(url, rule) {
        const outcome = replaceOutcome(url, rule);
        if (outcome.state === 'ok') return nullProtoTable({ url: outcome.url });
        if (outcome.state === 'error') return nullProtoTable({ error: outcome.error });
        return null;
    }

    // The destination with $1..$9 from a match (computeRedirectUrl's rule in
    // content/injected.js: $0 and references past the last group literal).
    function fillDestination(destination, found) {
        let out = '';
        for (let i = 0; i < destination.length; i++) {
            const digit = i + 1 < destination.length ? destination[i + 1] : undefined;
            if (destination[i] === '$' && digit !== undefined && digit >= '0' && digit <= '9') {
                const n = Number(digit);
                out += (n === 0 || n >= found.length) ? '$' + digit : (found[n] === undefined ? '' : found[n]);
                i++;
            } else {
                out += destination[i];
            }
        }
        return out;
    }

    /**
     * P6-5 / P6-7: where a redirect rule sends a request: { url } — the
     * destination, with $1-$9 from the URL condition's regex (run on the
     * URL, host or path the condition compares; the absolute URL first,
     * then `altUrl`, as matching tries them), or a Replace rule's rewritten
     * URL — { error } when a Replace result cannot be used, or null when a
     * Replace leaves the URL as it is. Used where the matcher is loaded
     * (the relay answers the page with it, and Try a URL shows it).
     */
    function resolveRedirect(rule, url, altUrl) {
        const redirect = rule && typeof rule === 'object' ? own(rule, 'redirect') : undefined;
        if (redirect && typeof redirect === 'object' && own(redirect, 'mode') === 'replace') return applyReplace(url, rule);
        const rawDestination = redirect && typeof redirect === 'object' ? own(redirect, 'destination') : undefined;
        const destination = typeof rawDestination === 'string' && rawDestination !== '' ? rawDestination : url;
        const regex = conditionRegex(own(rule, 'match'));
        if (regex === null || typeof destination !== 'string' || !regexSafe('/' + regex.body + '/')) {
            return nullProtoTable({ url: destination });
        }
        let compiled;
        try {
            compiled = new NativeRegExp(regex.body, regex.flags);
        } catch (error) {
            return nullProtoTable({ url: destination });
        }
        const tryOne = (candidate) => {
            if (typeof candidate !== 'string' || candidate === '') return null;
            const subject = urlParts(candidate)[regex.key];
            if (typeof subject !== 'string' || subject.length > MAX_REGEX_URL_LENGTH) return null;
            return regexExec(compiled, subject);
        };
        const found = tryOne(url) || (altUrl !== url ? tryOne(altUrl) : null);
        return nullProtoTable({ url: found ? fillDestination(destination, found) : destination });
    }

    /** P6-7: does a redirect rule apply to `url` (anything but a Replace that changes nothing)? */
    function replaceApplies(rule, url) {
        return replaceSettings(rule) === null || applyReplace(url, rule) !== null;
    }

    /**
     * Match request headers against a rule's header conditions.
     * ALL rule entries must match; header name compare is case-insensitive;
     * value compare is substring. Empty/absent ruleHeaders -> true.
     */
    function matchHeaders(requestHeaders, ruleHeaders) {
        if (!ruleHeaders) return true;
        const names = objectKeys(ruleHeaders);
        if (names.length === 0) return true;

        // No prototype: a rule's header name is looked up here, and a request
        // header called "__proto__" is data, not a prototype swap.
        const normalizedRequestHeaders = objectCreate(null);
        if (requestHeaders) {
            const keys = objectKeys(requestHeaders);
            for (let i = 0; i < keys.length; i++) {
                normalizedRequestHeaders[stringToLowerCase(keys[i])] = requestHeaders[keys[i]];
            }
        }

        for (let i = 0; i < names.length; i++) {
            const expected = ruleHeaders[names[i]];
            const actual = normalizedRequestHeaders[stringToLowerCase(names[i])];
            if (actual === undefined || actual === null) return false;
            if (!stringIncludes(stringToLowerCase(NativeString(actual)), stringToLowerCase(NativeString(expected)))) return false;
        }
        return true;
    }

    /**
     * PER-23: operation names declared by a GraphQL document, in order —
     * `query Foo`, `mutation Bar`, `subscription Baz` at the top level. Only
     * top-level definitions count (a field called `query` inside a selection
     * set is not one), so strings and comments are stripped and brace /
     * parenthesis depth is tracked. Anonymous operations yield nothing.
     */
    function queryOperationNames(query) {
        if (typeof query !== 'string' || query === '') return [];
        let text = stringReplace(query, /"""[\s\S]*?"""/g, '""');
        text = stringReplace(text, /"(?:[^"\\\r\n]|\\.)*"/g, '""');
        text = stringReplace(text, /#[^\r\n]*/g, '');
        const token = /[{}()]|\b(?:query|mutation|subscription)\b[\s,]+([_A-Za-z][_0-9A-Za-z]*)/g;
        const names = newList();
        let depth = 0;
        let found;
        while ((found = regexExec(token, text)) !== null) {
            if (found[0] === '{' || found[0] === '(') depth++;
            else if (found[0] === '}' || found[0] === ')') depth = mathMax(0, depth - 1);
            else if (depth === 0) listPush(names, found[1]);
        }
        return names;
    }

    // One GraphQL operation as a client sends it: the operationName field if
    // it has one (it picks the operation out of a multi-operation document),
    // otherwise whatever names the query text declares (Relay-style bodies
    // send only the document).
    function addOperationNames(names, operation) {
        if (!operation || typeof operation !== 'object') return;
        if (typeof operation.operationName === 'string' && operation.operationName !== '') {
            setAdd(names, operation.operationName);
        } else {
            const declared = queryOperationNames(operation.query);
            for (let i = 0; i < declared.length; i++) setAdd(names, declared[i]);
        }
    }

    /**
     * PER-23 / PER-38: everything a request says about which GraphQL
     * operation(s) it is, read once. Sources: the JSON body (an array body is
     * a batch — every element counts) and the URL's query string (persisted-
     * query and plain GET requests send ?operationName=...). `unparsed` is the
     * body text when it is not JSON, for the pattern fallback in matchGraphQL.
     */
    function readGraphQLRequest(bodyText, url) {
        const names = new Set();
        let unparsed = null;

        if (typeof bodyText === 'string' && bodyText !== '') {
            try {
                const parsed = jsonParse(bodyText);
                if (isArray(parsed)) {
                    for (let i = 0; i < parsed.length; i++) addOperationNames(names, parsed[i]);
                } else {
                    addOperationNames(names, parsed);
                }
            } catch (error) {
                unparsed = bodyText;
            }
        }

        if (typeof url === 'string') {
            const hash = stringIndexOf(url, '#');
            const noFragment = hash === -1 ? url : stringSlice(url, 0, hash);
            const queryStart = stringIndexOf(noFragment, '?');
            if (queryStart !== -1) {
                try {
                    const params = new URLSearchParams(stringSlice(noFragment, queryStart + 1));
                    addOperationNames(names, { operationName: params.get('operationName'), query: params.get('query') });
                } catch (error) {
                    // A query string that will not parse names no operation.
                }
            }
        }

        return { names, unparsed };
    }

    /**
     * Match a GraphQL operationName condition against a request.
     * The name can come from the JSON body (any element of a batched array),
     * from the name declared in the body's `query`, or from the URL's
     * ?operationName= (GET). When the body is not JSON, falls back to a regex
     * looking for "operationName":"<name>". Absent graphqlMatch -> true.
     *
     * `url` is optional (body-only callers keep working). `memo` is an
     * optional scratch object a caller scanning many rules passes to every
     * call, so the body is parsed once per request instead of once per
     * GraphQL rule (PER-38: 36 ms per request with 50 rules and a 565 KB body).
     */
    function matchGraphQL(bodyText, graphqlMatch, url, memo) {
        const wanted = graphqlMatch ? own(graphqlMatch, 'operationName') : undefined;
        if (!wanted) return true;

        let request = memo ? own(memo, 'graphql') : undefined;
        if (!request) {
            request = readGraphQLRequest(bodyText, url);
            if (memo) {
                // A prototype-less descriptor: see setOwn in src/patch.js.
                objectDefineProperty(memo, 'graphql', { __proto__: null, value: request, writable: true, enumerable: true, configurable: true });
            }
        }

        if (setHas(request.names, wanted)) return true;
        if (request.unparsed === null) return false;

        const regex = new NativeRegExp('"operationName"\\s*:\\s*"' + escapeRegExp(wanted) + '"');
        return regexExec(regex, request.unparsed) !== null;
    }

    // B2-F7: a host as compared: lowercase, without the trailing dot of a
    // fully qualified name ('example.com.').
    function normalizeHost(host) {
        const lowered = stringToLowerCase(NativeString(host));
        return stringEndsWith(lowered, '.') ? stringSlice(lowered, 0, -1) : lowered;
    }

    // B2-F7: does `host` fall under `domain` — the name itself or a
    // subdomain of it, as DNR's initiatorDomains reads it.
    function hostWithin(host, domain) {
        const name = normalizeHost(domain);
        if (name === '' || host === '') return false;
        return host === name || stringEndsWith(host, '.' + name);
    }

    /**
     * B2-F7: `match.pageDomains` against the host of the page (or frame) that
     * makes the request. No list (or an empty one) is no condition. An
     * unknown host — a caller that names no page — matches no list: the rule
     * only runs on those pages, and nothing says this is one.
     */
    function matchPageDomains(pageHost, domains) {
        if (!isArray(domains) || domains.length === 0) return true;
        if (typeof pageHost !== 'string') return false;
        const host = normalizeHost(pageHost);
        for (let i = 0; i < domains.length; i++) {
            if (typeof domains[i] === 'string' && hostWithin(host, domains[i])) return true;
        }
        return false;
    }

    // B2-F7: what a rule reaches when it has no `match.resourceTypes`.
    const FETCH_XHR = 'fetch-xhr';
    const RESOURCE_TYPES = listOf([FETCH_XHR, 'document', 'subdocument', 'script', 'stylesheet', 'image', 'font',
        'media', 'websocket', 'ping', 'other']);
    const API_RESOURCE_TYPES = listOf([FETCH_XHR, 'other']);
    const PAGE_RESOURCE_TYPES = listOf([FETCH_XHR]);
    const NETWORK_RULE_TYPES = new Set(['headers', 'queryparams']);

    function isAllRequestsRule(rule) {
        const type = own(rule, 'type') || 'mock';
        return (type === 'block' || type === 'redirect') && own(rule, 'appliesTo') === 'all';
    }

    /**
     * B2-F7: the resource types a rule applies to. Its own list when it has
     * one; otherwise every type for an appliesTo:'all' block or redirect,
     * fetch/XHR plus 'other' for headers and query-parameter rules, and
     * fetch/XHR alone for everything the in-page interceptor runs.
     */
    function ruleResourceTypes(rule) {
        const match = own(rule, 'match');
        const listed = match && typeof match === 'object' ? own(match, 'resourceTypes') : undefined;
        if (isArray(listed) && listed.length > 0) return listed;
        if (isAllRequestsRule(rule)) return RESOURCE_TYPES;
        return setHas(NETWORK_RULE_TYPES, own(rule, 'type')) ? API_RESOURCE_TYPES : PAGE_RESOURCE_TYPES;
    }

    function matchResourceType(rule, resourceType) {
        return listIncludes(ruleResourceTypes(rule), resourceType || FETCH_XHR);
    }

    // B2-F7: the JSON request body, parsed once per request (see the
    // GraphQL memo). `ok` is false for a body that is absent or not JSON.
    function parsedBody(bodyText, memo) {
        let parsed = memo ? own(memo, 'json') : undefined;
        if (parsed) return parsed;
        parsed = objectCreate(null);
        parsed.ok = false;
        if (typeof bodyText === 'string' && bodyText !== '') {
            try {
                parsed.value = jsonParse(bodyText);
                parsed.ok = true;
            } catch (error) {
                // Not JSON: a payload condition never matches it.
            }
        }
        if (memo) {
            objectDefineProperty(memo, 'json', { __proto__: null, value: parsed, writable: true, enumerable: true, configurable: true });
        }
        return parsed;
    }

    /**
     * B2-F7: the value at a dot path ('user.id', 'items.0.sku') in parsed
     * JSON. Own properties only, so a key the body lacks never reaches a
     * getter the page put on Object.prototype (the key is rule data).
     * `found` is false when the path leaves the body.
     */
    function valueAtPath(value, path) {
        const result = objectCreate(null);
        result.found = false;
        if (typeof path !== 'string' || path === '') return result;
        const segments = splitOn(path, '.');
        let current = value;
        for (let i = 0; i < segments.length; i++) {
            if (current === null || typeof current !== 'object' || !hasOwnProperty(current, segments[i])) return result;
            current = current[segments[i]];
        }
        result.found = true;
        result.value = current;
        return result;
    }

    // B2-F7: String(value) for parsed JSON, without the toString and join
    // lookups String() makes on an object or array (page-hookable).
    function jsonValueText(value) {
        if (value === null) return 'null';
        if (typeof value !== 'object') return NativeString(value);
        if (!isArray(value)) return '[object Object]';
        let out = '';
        for (let i = 0; i < value.length; i++) {
            if (i > 0) out += ',';
            const item = value[i];
            if (item !== null && item !== undefined) out += jsonValueText(item);
        }
        return out;
    }

    function payloadCompare(actual, operator, expected) {
        if (operator === 'equals') return actual === expected;
        if (operator === 'contains') return stringIncludes(actual, expected);
        return false;
    }

    /**
     * B2-F7: `match.payload` ({ path, operator, value }) against the JSON
     * request body: String(value at path) equals, or contains, `value`. A
     * body that is absent or not JSON, or lacks the path, never matches.
     * Absent payload -> true. `memo` as for matchGraphQL.
     */
    function matchPayload(bodyText, payload, memo) {
        if (!payload || typeof payload !== 'object') return true;
        const body = parsedBody(bodyText, memo);
        if (!body.ok) return false;
        const at = valueAtPath(body.value, own(payload, 'path'));
        if (!at.found) return false;
        const expected = own(payload, 'value');
        return payloadCompare(jsonValueText(at.value), own(payload, 'operator'),
            expected === undefined || expected === null ? '' : NativeString(expected));
    }

    /**
     * Find the first enabled, interceptor-handled rule (array order) whose
     * url + method + headers + graphql conditions all match. Method '*'
     * matches any method.
     *
     * B2-F7: and whose page domains, resource types and payload condition
     * match too. The request may carry `pageHost` (the requesting frame's
     * host), `resourceType` (default 'fetch-xhr') and `altUrl`, the URL as
     * the page wrote it: a rule matches if either URL form does (PER-8), in
     * one scan.
     */
    function findMatchingRule(rules, request) {
        return findFirstMatch(rules, request, false);
    }

    /**
     * F3: the first enabled `requestBody` rule (array order) matching the
     * request, judged exactly as findMatchingRule judges the main pass. A
     * separate pass, as in Requestly: the interceptor applies this rule to
     * the body first, then runs findMatchingRule on the modified request.
     */
    function findMatchingRequestBodyRule(rules, request) {
        return findFirstMatch(rules, request, true);
    }

    /**
     * PER-66: `match.callFilter` ({ mode: 'first'|'after'|'every', n }) —
     * does this call, the rule's n-th matching one, qualify? `first` applies
     * to calls 1..n, `after` skips them, `every` applies to n, 2n, 3n… A
     * missing or malformed filter always qualifies.
     */
    function callQualifies(filter, nth) {
        if (!filter || typeof filter !== 'object') return true;
        const n = own(filter, 'n');
        if (typeof n !== 'number' || !(n >= 1)) return true;
        const mode = own(filter, 'mode');
        if (mode === 'first') return nth <= n;
        if (mode === 'after') return nth > n;
        if (mode === 'every') return nth % n === 0;
        return true;
    }

    /**
     * PER-66: record one more matching call for a rule with a call filter, in
     * the caller's counter store (a null-prototype object, keyed by rule id),
     * and say whether it qualifies. Only a caller that passes `callCounts`
     * counts; one that does not (the service worker, a pre-scan) judges a
     * filtered rule by its conditions alone. A call that does not qualify
     * falls through to later rules.
     */
    function countCall(callCounts, rule, index, filter) {
        if (!filter || typeof filter !== 'object') return true;
        const id = own(rule, 'id');
        const key = typeof id === 'string' ? 'id:' + id : 'index:' + index;
        const nth = (callCounts[key] || 0) + 1;
        callCounts[key] = nth;
        return callQualifies(filter, nth);
    }

    // `requestBodyPass`: requestBody rules only (F3), else the main-pass types.
    function findFirstMatch(rules, request, requestBodyPass) {
        if (!isArray(rules)) return null;
        const record = request && typeof request === 'object' ? request : objectCreate(null);
        const url = own(record, 'url');
        const method = own(record, 'method');
        const headers = own(record, 'headers');
        const bodyText = own(record, 'bodyText');
        // B2-F7: see findMatchingRule.
        const pageHost = own(record, 'pageHost');
        const resourceType = own(record, 'resourceType') || FETCH_XHR;
        const rawAltUrl = own(record, 'altUrl');
        const altUrl = typeof rawAltUrl === 'string' && rawAltUrl !== url ? rawAltUrl : null;
        // PER-66: see countCall.
        const rawCounts = own(record, 'callCounts');
        const callCounts = rawCounts && typeof rawCounts === 'object' ? rawCounts : null;

        // PER-36: keep every pattern of this rule set cached (see the cache).
        patternCacheMax = mathMax(PATTERN_CACHE_MIN, rules.length);

        // PERF-7: this uppercased the *request's* method once per rule, so a
        // page with N rules allocated N throwaway strings for every request to
        // compare against a value that cannot change mid-scan.
        const requestMethod = stringToUpperCase(NativeString(method || ''));

        // PER-38: filled by the first GraphQL rule that gets this far.
        // B2-F7: and the parsed body, by the first payload rule.
        const graphqlMemo = objectCreate(null);

        // PER-2: an index loop (for...of asks the rule list for its iterator)
        // and own-property reads (a rule lacking `headers` must not fall
        // through to a getter on Object.prototype).
        for (let i = 0; i < rules.length; i++) {
            const rule = rules[i];
            if (!rule || !own(rule, 'enabled')) continue;

            const type = own(rule, 'type') || 'mock';
            if (requestBodyPass ? type !== REQUEST_BODY_TYPE : !setHas(INTERCEPTOR_TYPES, type)) continue;

            const match = own(rule, 'match') || EMPTY_MATCH;
            const ruleMethod = stringToUpperCase(own(match, 'method') || '*');
            if (ruleMethod !== '*' && requestMethod !== ruleMethod) continue;

            // P6-5: the URL, host or path, by the rule's operator and case.
            if (!matchUrlCondition(url, match) && !(altUrl !== null && matchUrlCondition(altUrl, match))) continue;
            if (!matchPageDomains(pageHost, own(match, 'pageDomains'))) continue;
            if (!matchResourceType(rule, resourceType)) continue;
            if (!matchHeaders(headers, own(match, 'headers'))) continue;
            if (!matchGraphQL(bodyText, own(match, 'graphql'), url, graphqlMemo)) continue;
            if (!matchPayload(bodyText, own(match, 'payload'), graphqlMemo)) continue;
            // P6-7: a Replace rule whose From is not in the URL, or whose
            // replacement changes nothing, does not apply, so a later rule
            // still can (as in the network layer, where its regexFilter
            // does not match). One whose result is unusable does apply: the
            // request passes through and the log says why.
            if (type === 'redirect' && !replaceApplies(rule, url)) continue;
            // PER-66: counted only here, once every condition holds.
            if (callCounts !== null && !countCall(callCounts, rule, i, own(match, 'callFilter'))) continue;

            return rule;
        }

        return null;
    }

    // --- B2-F10: why a rule does or does not match a request -----------------
    //
    // For the "Try a URL" box and shadowing warnings (the service worker's
    // explainMatch and the editors). Never called on the page's request path.

    const DETAIL_TEXT_MAX = 60;

    // Text from a rule or request, quoted into a detail and kept short.
    function shown(text) {
        const value = NativeString(text);
        return value.length > DETAIL_TEXT_MAX ? stringSlice(value, 0, DETAIL_TEXT_MAX - 1) + '…' : value;
    }
    function quoted(text) {
        return '"' + shown(text) + '"';
    }

    // 'a', 'a or b', 'a, b or c'.
    function orList(items) {
        let out = '';
        for (let i = 0; i < items.length; i++) {
            if (i > 0) out += i === items.length - 1 ? ' or ' : ', ';
            out += items[i];
        }
        return out;
    }

    const RESOURCE_TYPE_LABELS = nullProtoTable({
        'fetch-xhr': 'fetch/XHR calls', document: 'pages', subdocument: 'frames', script: 'scripts',
        stylesheet: 'stylesheets', image: 'images', font: 'fonts', media: 'media', websocket: 'WebSockets',
        ping: 'pings and beacons', other: 'other requests'
    });
    function resourceTypeLabel(type) {
        return RESOURCE_TYPE_LABELS[type] || quoted(type);
    }

    function check(condition, ok, detail) {
        return { condition, ok, detail };
    }

    // How a URL pattern is read (see compilePattern).
    function patternKind(pattern) {
        if (stringStartsWith(pattern, '/') && stringEndsWith(pattern, '/')) return 'regex';
        return stringIncludes(pattern, '*') ? 'wildcard' : 'substring';
    }

    // The URL as a same-site page usually writes it: its path, query and
    // fragment. In the page a rule also matches that form (PER-8).
    function relativeForm(url) {
        const scheme = regexExec(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, url);
        if (!scheme) return null;
        const rest = stringSlice(url, scheme[0].length);
        return rest === '' ? '/' : rest;
    }

    /**
     * RB-1: a /regex/ that can only match a URL starting with '/' (^/api,
     * ^\/api, ^(?:\/api…), so never an absolute one: the network layer only
     * ever sees absolute URLs. A top-level | may offer another way to match,
     * so such a regex is not judged.
     */
    function regexAnchoredAtPath(pattern) {
        if (!isRegexForm(pattern)) return false;
        const body = stringSlice(pattern, 1, -1);
        if (body[0] !== '^' || splitAlternatives(body).length > 1) return false;
        let i = 1;
        for (;;) {
            if (stringStartsWith(body, '(?:', i)) i += 3;
            else if (body[i] === '(' && body[i + 1] !== '?') i += 1;
            else break;
        }
        return body[i] === '/' || (body[i] === '\\' && body[i + 1] === '/');
    }

    // RB-1: why a network rule's path-anchored regex never matches.
    const PATH_ANCHORED_NOTE = ' Chrome applies this rule to the full URL (https://…), never to the path alone, ' +
        'so a regular expression starting with ^/ cannot match. Remove the ^, or start the pattern with ^https?:\\/\\/[^\\/]+\\/.';

    const NON_ASCII_REGEX_NOTE = ' The regular expression spells non-ASCII text, but URLs are matched as the browser ' +
        'sends them, percent-encoded (é is %C3%A9): write that form, or use a wildcard pattern.';

    // RB-1: `absoluteOnly` — the rule is judged by the network layer, which
    // matches the absolute URL only; the page's relative spelling is not tried.
    function explainUrl(pattern, url, rawUrl, absoluteOnly) {
        if (typeof pattern !== 'string' || pattern === '') {
            return check('url', false, 'This rule has no URL pattern, so it matches nothing.');
        }
        if (typeof url !== 'string' || url === '') return check('url', false, 'No URL was given to test.');
        const kind = patternKind(pattern);
        if (compilePattern(pattern).kind === 'never') {
            return check('url', false, `The pattern ${shown(pattern)} is not a usable regular expression (invalid, empty or too slow to run safely), so it matches nothing.`);
        }
        const what = kind === 'regex' ? `the regular expression ${shown(pattern)}`
            : kind === 'wildcard' ? `the wildcard pattern ${quoted(pattern)}` : null;
        if (matchUrl(url, pattern)) {
            return check('url', true, what ? `The URL matches ${what}.` : `The URL contains ${quoted(pattern)}.`);
        }
        // RB-2: a regex is run against the encoded URL, where text it spells
        // in non-ASCII characters never occurs.
        const encodedNote = regexHasLiteralNonAscii(pattern) ? NON_ASCII_REGEX_NOTE : '';
        if (absoluteOnly) {
            return check('url', false, `The URL does not match ${what || quoted(pattern)}.` +
                (regexAnchoredAtPath(pattern) ? PATH_ANCHORED_NOTE : '') + encodedNote);
        }
        const alternative = typeof rawUrl === 'string' && rawUrl !== '' ? rawUrl : relativeForm(url);
        if (alternative !== null && alternative !== url && matchUrl(alternative, pattern)) {
            return check('url', true, `The URL as a relative path (${quoted(alternative)}) matches ${what || quoted(pattern)}, as when the page calls it that way.`);
        }
        return check('url', false, (what ? `The URL does not match ${what}.` : `The URL does not contain ${quoted(pattern)}.`) + encodedNote);
    }

    // P6-5: a condition with a URL key, an operator or case-sensitive
    // matching, in words: what is compared ("The host "api.example.com"")
    // and how ("equals", "contains"…), so Try a URL and "Why not matched?"
    // say which key and operator decided.
    const OPERATOR_WORDS = nullProtoTable({
        equals: ['equals', 'does not equal'],
        contains: ['contains', 'does not contain'],
        wildcard: ['matches the wildcard pattern', 'does not match the wildcard pattern'],
        regex: ['matches the regular expression', 'does not match the regular expression']
    });
    const KEY_WORDS = nullProtoTable({ url: 'URL', host: 'host', path: 'path' });

    // "The host "a.example"" (the part compared), or "The URL".
    function subjectWords(parts, key, lead) {
        if (key === 'url') return lead + ' URL';
        const value = parts === null ? null : parts[key];
        if (typeof value !== 'string') return lead + ' URL has no ' + KEY_WORDS[key] + ', so it never';
        return lead + ' ' + KEY_WORDS[key] + ' ' + quoted(value);
    }

    function conditionSentence(subject, operator, text, ok, caseSensitive) {
        const words = OPERATOR_WORDS[operator];
        const shownPattern = operator === 'regex' ? shown(text) : quoted(text);
        return subject + ' ' + words[ok ? 0 : 1] + ' ' + shownPattern + (caseSensitive ? ' (case-sensitive)' : '') + '.';
    }

    function explainCondition(match, url, rawUrl, absoluteOnly) {
        const condition = conditionOf(match);
        if (condition.plain) return explainUrl(condition.pattern, url, rawUrl, absoluteOnly);
        const pattern = condition.pattern;
        if (typeof pattern !== 'string' || pattern === '') {
            return check('url', false, 'This rule has no URL pattern, so it matches nothing.');
        }
        if (typeof url !== 'string' || url === '') return check('url', false, 'No URL was given to test.');
        if (!listIncludes(URL_KEYS, condition.key)) {
            return check('url', false, `The URL key ${quoted(condition.key)} is not one SpliceTap knows (url, host or path), so the rule matches nothing.`);
        }
        if (!listIncludes(URL_OPERATORS, condition.operator)) {
            return check('url', false, `The URL operator ${quoted(condition.operator)} is not one SpliceTap knows, so the rule matches nothing.`);
        }
        const key = condition.key;
        const resolved = resolveOperator(pattern, condition.operator);
        const compiled = compileCondition(pattern, key, condition.operator, condition.cs);
        if (compiled.kind === 'never') {
            return check('url', false, `The pattern ${shown(pattern)} is not a usable regular expression (invalid, empty or too slow to run safely), so it matches nothing.`);
        }
        const regexKey = resolved.operator === 'regex' ? '/' + resolved.text + '/' : null;
        // A network rule's regex on the host or path alone: the schema
        // refuses it, as Chrome only runs a regex on the whole URL.
        const networkNote = absoluteOnly && regexKey !== null && key !== 'url'
            ? ' Chrome\'s network rules run a regular expression on the whole URL only, so this rule cannot be applied there.'
            : '';
        const encodedNote = regexKey !== null && regexHasLiteralNonAscii(regexKey) ? NON_ASCII_REGEX_NOTE : '';
        const sentence = (candidate, lead, ok) => conditionSentence(subjectWords(urlParts(candidate), key, lead),
            resolved.operator, resolved.text, ok, condition.cs);

        if (matchUrlCondition(url, match)) return check('url', true, sentence(url, 'The', true) + networkNote);
        if (absoluteOnly) {
            const anchored = key === 'url' && regexKey !== null && regexAnchoredAtPath(regexKey) ? PATH_ANCHORED_NOTE : '';
            return check('url', false, sentence(url, 'The', false) + anchored + networkNote + encodedNote);
        }
        // PER-8: in the page a rule also matches the URL as the page wrote
        // it; a relative URL has a path but no host.
        if (key !== 'host') {
            const alternative = typeof rawUrl === 'string' && rawUrl !== '' ? rawUrl : relativeForm(url);
            if (alternative !== null && alternative !== url && matchUrlCondition(alternative, match)) {
                return check('url', true, sentence(alternative, 'As the page writes it (' + quoted(alternative) + '), the', true) +
                    ' That is how a page calling it by a relative URL is matched.');
            }
        }
        return check('url', false, sentence(url, 'The', false) + encodedNote);
    }

    /**
     * P6-7: a Replace rule's own condition: is there something to replace,
     * and what the URL becomes. A result that is not a usable URL still
     * counts as the rule applying (the request passes through, logged with
     * the reason), as the interceptor treats it.
     */
    function explainReplace(rule, url) {
        const settings = replaceSettings(rule);
        const outcome = replaceOutcome(url, rule);
        const what = settings.regex ? 'the regular expression ' + shown(settings.from) : quoted(settings.from);
        const caseNote = settings.cs ? ' (case-sensitive)' : '';
        if (settings.from === '') return check('replace', false, 'The Replace rule has nothing to replace: From is empty.');
        if (outcome.state === 'absent') {
            return check('replace', false, (settings.regex
                ? `No part of the URL matches ${what}${caseNote}`
                : `The URL does not contain ${what}${caseNote}`) + ', so there is nothing to replace and the rule does not apply.');
        }
        if (outcome.state === 'same') {
            return check('replace', false, `Replacing ${what} with ${quoted(settings.to)} leaves the URL as it is, so the rule does not apply.`);
        }
        if (outcome.state === 'error') {
            return check('replace', true, `Replacing ${what} gives a URL that cannot be used: ${outcome.error}. The request passes through unchanged, and the log says why.`);
        }
        return check('replace', true, `Replacing ${what} with ${quoted(settings.to)} gives ${quoted(outcome.url)}.`);
    }

    function explainMethod(ruleMethod, method) {
        const wanted = stringToUpperCase(NativeString(ruleMethod || '*'));
        const actual = stringToUpperCase(NativeString(method || 'GET'));
        if (wanted === '*') return check('method', true, 'Any method matches.');
        if (wanted === actual) return check('method', true, `The method is ${shown(actual)}.`);
        return check('method', false, `The rule needs ${shown(wanted)}, but this request is ${shown(actual)}.`);
    }

    function explainHeaders(requestHeaders, ruleHeaders) {
        const names = objectKeys(ruleHeaders);
        const request = objectCreate(null);
        if (requestHeaders && typeof requestHeaders === 'object') {
            const keys = objectKeys(requestHeaders);
            for (let i = 0; i < keys.length; i++) request[stringToLowerCase(keys[i])] = requestHeaders[keys[i]];
        }
        for (let i = 0; i < names.length; i++) {
            const expected = NativeString(ruleHeaders[names[i]]);
            const actual = request[stringToLowerCase(names[i])];
            if (actual === undefined || actual === null) {
                return check('headers', false, `The request has no ${quoted(names[i])} header.`);
            }
            if (!stringIncludes(stringToLowerCase(NativeString(actual)), stringToLowerCase(expected))) {
                return check('headers', false, `The ${quoted(names[i])} header does not contain ${quoted(expected)}.`);
            }
        }
        return check('headers', true, names.length === 1
            ? `The ${quoted(names[0])} header contains ${quoted(ruleHeaders[names[0]])}.`
            : `All ${names.length} header conditions match.`);
    }

    function explainGraphQL(bodyText, url, wanted) {
        if (matchGraphQL(bodyText, { operationName: wanted }, url)) {
            return check('graphql', true, `The GraphQL operation is ${quoted(wanted)}.`);
        }
        const found = newList();
        const names = readGraphQLRequest(bodyText, url).names;
        names.forEach((name) => { if (found.length < 3) listPush(found, quoted(name)); });
        if (found.length > 0) {
            return check('graphql', false, `The GraphQL operation is ${orList(found)}, not ${quoted(wanted)}.`);
        }
        return check('graphql', false, typeof bodyText === 'string' && bodyText !== ''
            ? `The request names no GraphQL operation; the rule needs ${quoted(wanted)}.`
            : `No request body was given, so the GraphQL operation ${quoted(wanted)} cannot be found.`);
    }

    function explainPageDomains(pageHost, domains) {
        const listed = newList();
        for (let i = 0; i < domains.length && listed.length < 5; i++) listPush(listed, shown(domains[i]));
        if (domains.length > 5) listPush(listed, `${domains.length - 5} more`);
        const where = orList(listed);
        if (typeof pageHost !== 'string') {
            return check('pageDomains', false, `No page was given; this rule only runs on pages on ${where}.`);
        }
        const host = normalizeHost(pageHost);
        if (host === '') return check('pageDomains', false, `The page has no host name; this rule only runs on pages on ${where}.`);
        for (let i = 0; i < domains.length; i++) {
            if (typeof domains[i] !== 'string' || !hostWithin(host, domains[i])) continue;
            const domain = normalizeHost(domains[i]);
            return check('pageDomains', true, host === domain
                ? `The page is on ${shown(host)}.`
                : `The page is on ${shown(host)}, within ${shown(domain)}.`);
        }
        return check('pageDomains', false, `The page is on ${shown(host)}, not on ${where}.`);
    }

    function explainResourceType(rule, resourceType) {
        const type = resourceType || FETCH_XHR;
        const types = ruleResourceTypes(rule);
        if (types === RESOURCE_TYPES) return check('resourceTypes', true, 'This rule applies to every kind of request.');
        const labels = newList();
        for (let i = 0; i < types.length; i++) listPush(labels, resourceTypeLabel(types[i]));
        const covered = labels.length === 1 ? labels[0] : orList(labels);
        return listIncludes(types, type)
            ? check('resourceTypes', true, `The rule covers ${resourceTypeLabel(type)}.`)
            : check('resourceTypes', false, `The rule covers ${covered}, not ${resourceTypeLabel(type)}.`);
    }

    function explainPayload(bodyText, payload) {
        const path = own(payload, 'path');
        const operator = own(payload, 'operator');
        const rawExpected = own(payload, 'value');
        const expected = rawExpected === undefined || rawExpected === null ? '' : NativeString(rawExpected);
        if (operator !== 'equals' && operator !== 'contains') {
            return check('payload', false, `The payload operator ${quoted(operator)} is not one SpliceTap knows.`);
        }
        const needs = `${shown(path)} ${operator === 'equals' ? 'to equal' : 'to contain'} ${quoted(expected)}`;
        if (typeof bodyText !== 'string' || bodyText === '') {
            return check('payload', false, `No request body was given; the rule needs ${needs}.`);
        }
        const body = parsedBody(bodyText, null);
        if (!body.ok) return check('payload', false, 'The request body is not JSON, so the payload condition cannot match.');
        const at = valueAtPath(body.value, path);
        if (!at.found) return check('payload', false, `The body has no ${quoted(path)}.`);
        const actual = jsonValueText(at.value);
        const ok = payloadCompare(actual, operator, expected);
        if (operator === 'equals') {
            return check('payload', ok, ok
                ? `The body's ${shown(path)} is ${quoted(actual)}.`
                : `The body's ${shown(path)} is ${quoted(actual)}, not ${quoted(expected)}.`);
        }
        return check('payload', ok, ok
            ? `The body's ${shown(path)} (${quoted(actual)}) contains ${quoted(expected)}.`
            : `The body's ${shown(path)} (${quoted(actual)}) does not contain ${quoted(expected)}.`);
    }

    /**
     * B2-F10: does `rule` match `req`, condition by condition?
     * `req` = { url, method, headers, bodyText, pageHost, resourceType }
     * (and optionally `rawUrl`, the URL as the page wrote it, or RB-1's
     * `absoluteOnly: true` for a rule the network layer applies, which never
     * sees a relative URL, so no relative form is tried). Returns
     * { matches, checks: [{ condition, ok, detail }] }, `detail` a short
     * plain-English sentence. url and method are always checked; headers,
     * graphql, pageDomains and payload when the rule has them; resourceTypes
     * when the rule lists some or `req` names one. Whether the rule is
     * enabled, its type's pass and a call filter (PER-66) are not judged.
     * P6-5: the url check names the rule's URL key and operator when it
     * sets them. P6-7: a Replace redirect also gets a 'replace' check, on
     * `absoluteUrl` when the request gives one (else `url`).
     */
    function explainRuleMatch(rule, req) {
        const request = req && typeof req === 'object' ? req : objectCreate(null);
        const ruleObject = rule && typeof rule === 'object' ? rule : objectCreate(null);
        const matchBlock = own(ruleObject, 'match');
        const match = matchBlock && typeof matchBlock === 'object' ? matchBlock : EMPTY_MATCH;
        const url = own(request, 'url');
        const bodyText = own(request, 'bodyText');
        const checks = [];

        // P6-5: with its key, operator and case when the rule sets them.
        checks[checks.length] = explainCondition(match, url, own(request, 'rawUrl'), own(request, 'absoluteOnly') === true);
        checks[checks.length] = explainMethod(own(match, 'method'), own(request, 'method'));
        // P6-7: a Replace rule applies only where it changes the URL, which
        // is judged on the absolute URL (`absoluteUrl` when `url` is the
        // page's relative spelling).
        if ((own(ruleObject, 'type') || 'mock') === 'redirect' && replaceSettings(ruleObject) !== null) {
            const absoluteUrl = own(request, 'absoluteUrl');
            checks[checks.length] = explainReplace(ruleObject, typeof absoluteUrl === 'string' && absoluteUrl !== '' ? absoluteUrl : url);
        }

        const headers = own(match, 'headers');
        if (headers && typeof headers === 'object' && objectKeys(headers).length > 0) {
            checks[checks.length] = explainHeaders(own(request, 'headers'), headers);
        }
        const graphql = own(match, 'graphql');
        const operationName = graphql && typeof graphql === 'object' ? own(graphql, 'operationName') : undefined;
        if (operationName) checks[checks.length] = explainGraphQL(bodyText, url, operationName);

        const domains = own(match, 'pageDomains');
        if (isArray(domains) && domains.length > 0) checks[checks.length] = explainPageDomains(own(request, 'pageHost'), domains);

        const listed = own(match, 'resourceTypes');
        const resourceType = own(request, 'resourceType');
        if ((isArray(listed) && listed.length > 0) || resourceType) {
            checks[checks.length] = explainResourceType(ruleObject, resourceType);
        }

        const payload = own(match, 'payload');
        if (payload && typeof payload === 'object') checks[checks.length] = explainPayload(bodyText, payload);

        let matches = true;
        for (let i = 0; i < checks.length; i++) if (!checks[i].ok) matches = false;
        return { matches, checks };
    }

    // isCatastrophicRegex is exported so the save-time validator and the
    // redirect path guard against the same thing this matcher does, rather
    // than each re-deriving (or, as before, omitting) the check.
    const api = {
        matchUrl, matchHeaders, matchGraphQL, findMatchingRule, findMatchingRequestBodyRule, isCatastrophicRegex,
        matchPageDomains, matchPayload, // B2-F7
        explainRuleMatch, // B2-F10
        canonicalPattern, canonicalUrlText, regexHasLiteralNonAscii, // RB-2
        regexAnchoredAtPath, // RB-1
        setRegexVerdicts, regexSafe, // RA-7
        matchUrlCondition, conditionRegex, ruleRegexKeys, canonicalLiteral, // P6-5
        URL_KEYS: ['url', 'host', 'path'], URL_OPERATORS: ['auto', 'equals', 'contains', 'wildcard', 'regex'],
        applyReplace, resolveRedirect // P6-7
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapMatcher = api;
})(typeof window !== 'undefined' ? window : globalThis);
