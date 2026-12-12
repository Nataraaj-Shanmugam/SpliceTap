/**
 * SpliceTap DNR (declarativeNetRequest) sync.
 * Maps v2 'headers' / 'queryparams' rules, and redirect / block rules with
 * appliesTo:'all' (F1), to chrome.declarativeNetRequest dynamic rules and
 * keeps the DNR ruleset in sync with stored rules.
 *
 * Module-loading note: written UMD-only (no top-level ESM `export`) because
 * this repo's Jest has no ESM transform (see src/index.js's require-based
 * workaround for the same constraint on storage.js) -- a
 * top-level `export function` here would make `require()` throw under Jest.
 * service_worker/background.js (an ES module) consumes this file via a
 * side-effect `import './dnr.js'` and then reads `globalThis.SpliceTapDnr`,
 * exactly like the G1 shared modules are consumed from the MAIN-world
 * content script via `window.SpliceTapMatcher` etc.
 */
(function (global) {
    'use strict';

    const DNR_TYPES = ['headers', 'queryparams'];

    // F1: redirect and block rules marked appliesTo:'all' also reach page
    // resources (scripts, images, documents…) through DNR. fetch/XHR stay
    // with the interceptor, so `xmlhttprequest` is left out and no request
    // is handled twice.
    const NETWORK_TYPES = ['redirect', 'block'];
    const ALL_RESOURCE_TYPES = [
        'main_frame', 'sub_frame', 'script', 'stylesheet', 'image', 'font', 'media', 'object',
        'ping', 'csp_report', 'websocket', 'webtransport', 'webbundle', 'other'
    ];
    // C-11: what headers/queryparams rules reach ('other' covers some fetches).
    const API_RESOURCE_TYPES = ['xmlhttprequest', 'other'];
    // F1: earlier rules win, as in the interceptor's first-match.
    const NETWORK_PRIORITY_BASE = 100000;

    // B2-F7: match.resourceTypes names -> Chrome's resource types.
    const RESOURCE_TYPE_MAP = {
        'fetch-xhr': ['xmlhttprequest'],
        document: ['main_frame'],
        subdocument: ['sub_frame'],
        script: ['script'],
        stylesheet: ['stylesheet'],
        image: ['image'],
        font: ['font'],
        media: ['media'],
        websocket: ['websocket'],
        ping: ['ping'],
        other: ['other', 'object', 'csp_report', 'webtransport', 'webbundle']
    };
    // B2-F7: emitted in one fixed order, whatever order the rule lists them
    // in, so a rule compiles to the same DNR rule every time (PER-37).
    const CANONICAL_RESOURCE_TYPES = ['xmlhttprequest'].concat(ALL_RESOURCE_TYPES);

    /**
     * B2-F7: the DNR resource types for a rule. Absent match.resourceTypes
     * keeps today's defaults: every type for an appliesTo:'all' rule, API
     * traffic for headers/queryparams. An appliesTo:'all' rule never gets
     * xmlhttprequest: 'fetch-xhr' in its list means the interceptor handles
     * fetch/XHR, never DNR (no request is handled twice). May be empty — the
     * rule then has nothing for DNR to do.
     */
    function dnrResourceTypes(match, networkRule) {
        const wanted = match ? match.resourceTypes : undefined;
        if (wanted === undefined) return (networkRule ? ALL_RESOURCE_TYPES : API_RESOURCE_TYPES).slice();
        // Absent is undefined only, as the schema has it: null or any other
        // non-list names no type, so the rule compiles to nothing.
        if (!Array.isArray(wanted)) return [];
        // A Set: 'other' expands to several, and Chrome refuses a repeated
        // type (taking the whole batch with it).
        const chosen = new Set();
        for (const type of wanted) {
            if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(RESOURCE_TYPE_MAP, type)) continue;
            for (const dnrType of RESOURCE_TYPE_MAP[type]) chosen.add(dnrType);
        }
        if (networkRule) chosen.delete('xmlhttprequest');
        return CANONICAL_RESOURCE_TYPES.filter((type) => chosen.has(type));
    }

    /**
     * B2-F7: match.pageDomains -> initiatorDomains (the page or frame making
     * the request; a name covers its subdomains, as in DNR). Returns
     * undefined when absent (undefined only, as the schema has it), and null
     * when present but holding no usable name — null included — since
     * compiling that without the condition would widen the rule.
     */
    function initiatorDomains(match) {
        const domains = match ? match.pageDomains : undefined;
        if (domains === undefined) return undefined;
        if (!Array.isArray(domains)) return null;
        const names = [];
        for (const name of domains) {
            if (typeof name !== 'string' || !name.trim()) continue;
            const lower = name.trim().toLowerCase();
            if (!names.includes(lower)) names.push(lower);
        }
        return names.length ? names : null;
    }

    const isNetworkRule = (rule) => !!rule && NETWORK_TYPES.indexOf(rule.type) !== -1 && rule.appliesTo === 'all';

    /** Does this rule compile to a DNR rule (and so need a dnrRuleId)? */
    const isDnrRule = (rule) => !!rule && (DNR_TYPES.indexOf(rule.type) !== -1 || isNetworkRule(rule));

    /**
     * B3-GROUPS: group id -> enabled, for isRuleEffective. Accepts the stored
     * groups array (or an already-built Map, returned as is).
     */
    function groupStates(groups) {
        if (groups instanceof Map) return groups;
        const states = new Map();
        if (Array.isArray(groups)) {
            for (const group of groups) {
                if (group && typeof group.id === 'string' && !states.has(group.id)) {
                    states.set(group.id, group.enabled === true);
                }
            }
        }
        return states;
    }

    /**
     * B3-GROUPS: is this rule in force? It is enabled, and either ungrouped
     * or in a group that is on. A groupId naming no group counts as
     * ungrouped. `groups`: the stored groups array, or groupStates() of it.
     */
    function isRuleEffective(rule, groups) {
        if (!rule || rule.enabled !== true) return false;
        if (typeof rule.groupId !== 'string') return true;
        const states = groupStates(groups);
        return states.has(rule.groupId) ? states.get(rule.groupId) : true;
    }

    // S-3's forbidden-header list and the header-op validator now live in
    // src/rule-schema.js, shared with the editors and the save boundary. They
    // are re-exported below so existing callers keep working, and this file
    // still applies the list itself as the last line of defence before the
    // browser (see buildHeadersAction).
    const schema = global.SpliceTapRuleSchema
        || (typeof require === 'function' ? require('../src/rule-schema.js') : null);
    const FORBIDDEN_HEADER_NAMES = schema.FORBIDDEN_HEADER_NAMES;
    const validateHeadersMod = schema.validateHeadersMod;

    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // RB-2: the matcher's spelling of a pattern — non-ASCII text percent-
    // encoded as UTF-8 and host names in punycode, the form Chrome matches
    // urlFilter and regexFilter against (it refuses a non-ASCII filter
    // outright). One function for both layers, so a pattern means the same in
    // the page and in the network layer.
    const matcher = global.SpliceTapMatcher
        || (typeof require === 'function' ? require('../src/matcher.js') : null);
    const canonicalPattern = (pattern) => (matcher && typeof matcher.canonicalPattern === 'function'
        ? matcher.canonicalPattern(pattern)
        : pattern);

    /**
     * PER-21: the URL part of a condition, matching the URLs the interceptor
     * (src/matcher.js) matches for the same pattern.
     *
     * The pattern used to be passed as an unanchored urlFilter, so a pattern
     * ending in `/echo` also matched `/echo/sub` and `/echo?x=1` for header
     * and query-param rules but not for any other rule type. The
     * interceptor's rules:
     *   - `/.../` is a regex;
     *   - a pattern with `*` is a full, case-insensitive match (so it is
     *     anchored at whichever end has no `*`);
     *   - anything else is a substring.
     * urlFilter treats `|` and `^` as syntax, so a pattern containing either
     * becomes an equivalent regexFilter. So does a `*` pattern starting with
     * `/`: the interceptor matches it against the page's relative URL, and
     * the closest the network layer can come is anchoring it at the path.
     */
    function urlCondition(pattern) {
        if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
            return { regexFilter: pattern.slice(1, -1) };
        }
        if (!pattern.includes('*')) return containsCondition(pattern);
        return wildcardCondition(pattern);
    }

    // A substring of the URL. urlFilter's own syntax characters (|, ^ and,
    // P6-5, a literal * under the Contains operator) need a regexFilter.
    function containsCondition(text) {
        return /[|^*]/.test(text) ? { regexFilter: escapeRegex(text) } : { urlFilter: text };
    }

    // A wildcard pattern: `*` is any text, the rest must match the whole URL.
    function wildcardCondition(pattern) {
        const special = /[|^]/.test(pattern);
        const openLeft = pattern.startsWith('*');
        const openRight = pattern.endsWith('*');
        const fromPath = !openLeft && pattern.startsWith('/');
        if (!special && !fromPath) {
            return { urlFilter: (openLeft ? '' : '|') + pattern + (openRight ? '' : '|') };
        }

        const body = pattern.split('*').map(escapeRegex).join('.*')
            .replace(/^(\.\*)+/, '')
            .replace(/(\.\*)+$/, '');
        let start = openLeft ? '' : '^';
        if (pattern.startsWith('//')) start = '^[^:/?#]+:'; // scheme-relative
        else if (fromPath) start = '^[^:/?#]+://[^/?#]*'; // after scheme and host
        return { regexFilter: start + body + (openRight ? '' : '$') };
    }

    // --- P6-5: URL key, operator and case ------------------------------------
    //
    // Chrome matches urlFilter and regexFilter against the whole URL, so a
    // condition on the host or the path alone is a regexFilter anchored
    // around that part. The pieces below are the URL's grammar as Chrome
    // writes it (scheme://[user@]host[:port]/path?query#fragment); the host
    // and path patterns themselves are in the matcher's spelling
    // (canonicalLiteral: punycode, percent-encoded), as in the page.
    const URL_KEYS = ['url', 'host', 'path'];
    const URL_OPERATORS = ['auto', 'equals', 'contains', 'wildcard', 'regex'];
    const HOST_START = '^[^:/?#]+://(?:[^/?#@]*@)?';
    const HOST_END = '(?::[0-9]*)?(?:[/?#]|$)';
    const HOST_CHARS = '[^/?#:@]*';
    const PATH_START = '^[^:/?#]+://[^/?#]*';
    const PATH_END = '(?:[?#]|$)';
    const PATH_CHARS = '[^?#]*';
    // A host requestDomains can hold: a lowercase DNS name (not an IP).
    const DOMAIN_NAME_RE = /^(?=.*[a-z])[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

    const upperEscapes = (text) => text.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());

    function canonicalLiteral(text, key) {
        return matcher && typeof matcher.canonicalLiteral === 'function' ? matcher.canonicalLiteral(text, key) : text;
    }

    // The operator a pattern is compared with ('auto' read from its syntax,
    // as the matcher reads it) and the text that operator compares.
    function resolveOperator(pattern, operator) {
        if (operator !== 'auto') return { operator, text: pattern };
        if (isRegexPattern(pattern)) return { operator: 'regex', text: pattern.slice(1, -1) };
        return { operator: pattern.includes('*') ? 'wildcard' : 'contains', text: pattern };
    }

    function urlLiteralCondition(text, operator) {
        if (operator === 'contains') return containsCondition(text);
        if (operator === 'wildcard' && text.includes('*')) return wildcardCondition(text);
        // Equals (a wildcard without * is the same). In the page a pattern
        // starting with / also equals the URL as a page writes it, relative:
        // here that is anchored at the path, as wildcardCondition does.
        if (text.startsWith('//')) return { regexFilter: '^[^:/?#]+:' + escapeRegex(text) + '$' };
        if (text.startsWith('/')) return { regexFilter: PATH_START + escapeRegex(text) + '$' };
        return /[|^*]/.test(text) ? { regexFilter: '^' + escapeRegex(text) + '$' } : { urlFilter: '|' + text + '|' };
    }

    function hostLiteralCondition(text, operator) {
        if (operator === 'contains') {
            return { regexFilter: HOST_START + HOST_CHARS + escapeRegex(text) + HOST_CHARS + HOST_END };
        }
        if (operator === 'wildcard' && text.includes('*')) {
            return { regexFilter: HOST_START + text.split('*').map(escapeRegex).join(HOST_CHARS) + HOST_END };
        }
        // Equals is that host exactly, never a subdomain: the anchored
        // regexFilter decides. requestDomains (which takes subdomains too)
        // only narrows which requests Chrome tries the regex on.
        const fields = { regexFilter: HOST_START + escapeRegex(text) + HOST_END };
        if (DOMAIN_NAME_RE.test(text)) fields.requestDomains = [text];
        return fields;
    }

    function pathLiteralCondition(text, operator) {
        if (operator === 'contains') return { regexFilter: PATH_START + PATH_CHARS + escapeRegex(text) };
        if (operator === 'wildcard' && text.includes('*')) {
            return { regexFilter: PATH_START + text.split('*').map(escapeRegex).join(PATH_CHARS) + PATH_END };
        }
        return { regexFilter: PATH_START + escapeRegex(text) + PATH_END };
    }

    /**
     * P6-5: the URL fields of a DNR condition for a match block: its
     * pattern under its `urlKey`, `urlOperator` and `caseSensitive`
     * (absent: the URL, 'auto', case-insensitive, compiled exactly as
     * before). null when Chrome cannot express it — a regular expression on
     * the host or the path alone, since Chrome runs a regexFilter on the
     * whole URL; the schema refuses those rules with the reason.
     */
    function urlConditionFields(match) {
        const pattern = match.url;
        const key = match.urlKey === undefined ? 'url' : match.urlKey;
        const operator = match.urlOperator === undefined ? 'auto' : match.urlOperator;
        const caseSensitive = match.caseSensitive === true;
        if (key === 'url' && operator === 'auto' && !caseSensitive) {
            // Match the interceptor's case-insensitive URL matching so the same
            // pattern behaves the same whether it lands on the DNR layer or the
            // fetch/XHR layer.
            return Object.assign(urlCondition(canonicalPattern(pattern)), { isUrlFilterCaseSensitive: false });
        }
        if (!URL_KEYS.includes(key) || !URL_OPERATORS.includes(operator)) return null;
        const resolved = resolveOperator(pattern, operator);
        let fields;
        if (resolved.operator === 'regex') {
            if (key !== 'url' || resolved.text === '') return null;
            fields = { regexFilter: resolved.text };
        } else {
            let text = canonicalLiteral(resolved.text, key);
            if (caseSensitive) text = upperEscapes(text);
            fields = key === 'host' ? hostLiteralCondition(text, resolved.operator)
                : key === 'path' ? pathLiteralCondition(text, resolved.operator)
                    : urlLiteralCondition(text, resolved.operator);
        }
        fields.isUrlFilterCaseSensitive = caseSensitive;
        return fields;
    }

    /**
     * P6-5: the regex body a redirect destination's $1-$9 take their groups
     * from: a /regex/ URL pattern, or a pattern under the Regex operator, on
     * the whole URL. null otherwise.
     */
    function urlRegexBody(match) {
        const key = match.urlKey === undefined ? 'url' : match.urlKey;
        const operator = match.urlOperator === undefined ? 'auto' : match.urlOperator;
        if (key !== 'url' || typeof match.url !== 'string') return null;
        const resolved = resolveOperator(match.url, operator);
        return resolved.operator === 'regex' && resolved.text !== '' ? resolved.text : null;
    }

    /**
     * Build a DNR `condition` object from a rule's match block.
     * - url -> urlFilter or regexFilter, see urlCondition (PER-21); P6-5:
     *   with urlKey/urlOperator/caseSensitive, see urlConditionFields. null
     *   when the URL condition cannot be expressed
     * - method other than '*' -> requestMethods: [lowercase method]
     * - resourceTypes scoped to xmlhttprequest/fetch traffic ('other' covers
     *   fetch() in Chrome's classification) so a headers/queryparams rule
     *   only ever touches API-style requests, never the page's own document,
     *   script, or image loads (C-11) — narrower blast radius, and it also
     *   matches what this product is actually for (mocking/modifying API
     *   calls, not general page resources). F1: appliesTo:'all' rules pass
     *   ALL_RESOURCE_TYPES instead. B2-F7: match.resourceTypes narrows either
     *   (see dnrResourceTypes).
     * - B2-F7: match.pageDomains -> initiatorDomains
     */
    function buildCondition(match, resourceTypes = API_RESOURCE_TYPES) {
        const condition = {};
        const pattern = match && match.url;
        const domains = initiatorDomains(match);
        if (domains) condition.initiatorDomains = domains;

        if (pattern) {
            // P6-5: by the rule's URL key, operator and case; null when
            // Chrome cannot express them (no DNR rule rather than a wider one).
            const fields = urlConditionFields(match);
            if (!fields) return null;
            Object.assign(condition, fields);
        }

        const method = ((match && match.method) || '*').toUpperCase();
        if (method !== '*') {
            condition.requestMethods = [method.toLowerCase()];
        }

        condition.resourceTypes = resourceTypes.slice();

        return condition;
    }

    const isRegexPattern = (pattern) => typeof pattern === 'string' && pattern.length >= 2
        && pattern.startsWith('/') && pattern.endsWith('/');

    // Capture groups in a regex body, or Infinity when JS cannot compile it
    // (RE2 syntax JS lacks): Chrome then judges the substitution itself.
    function captureGroupCount(body) {
        try {
            return new RegExp(body + '|').exec('').length - 1;
        } catch (error) {
            return Infinity;
        }
    }

    /**
     * F1: a destination with $1-$9 as an RE2 rewrite string. As in the
     * interceptor (computeRedirectUrl), $0 and references past the last group
     * stay literal; a literal backslash must be doubled for RE2.
     */
    function toRegexSubstitution(destination, groups) {
        let out = '';
        for (let i = 0; i < destination.length; i++) {
            const c = destination[i];
            const digit = destination[i + 1];
            if (c === '\\') {
                out += '\\\\';
            } else if (c === '$' && digit >= '1' && digit <= '9' && Number(digit) <= groups) {
                out += '\\' + digit;
                i++;
            } else {
                out += c;
            }
        }
        return out;
    }

    /**
     * F1: an appliesTo:'all' redirect or block rule -> its DNR action and
     * condition, or null when DNR cannot express it faithfully.
     */
    function buildNetworkRule(rule, resourceTypes) {
        const match = rule.match || {};
        // DNR has no header or GraphQL conditions. Compiling without them
        // would redirect or block more than the rule says, so such a rule
        // stays with the interceptor.
        const hasHeaders = match.headers && typeof match.headers === 'object' && Object.keys(match.headers).length > 0;
        if (hasHeaders || (match.graphql && match.graphql.operationName)) return null;

        const condition = buildCondition(match, resourceTypes);
        if (!condition) return null;
        if (rule.type === 'block') return { condition, action: { type: 'block' } };

        // P6-7: Replace String.
        if (rule.redirect && rule.redirect.mode === 'replace') return buildReplaceRule(rule, condition);

        const destination = rule.redirect && rule.redirect.destination;
        // A root-relative destination has no meaning for an arbitrary
        // resource; the schema requires a full URL for these rules.
        if (typeof destination !== 'string' || !/^https?:\/\/[^/?#\\]/i.test(destination)) return null;

        // P6-5: a /regex/ pattern, or one under the Regex operator.
        const regexBody = urlRegexBody(match);
        if (regexBody !== null && /\$[1-9]/.test(destination)) {
            const body = regexBody;
            // regexSubstitution replaces only the matched part of the URL;
            // the interceptor replaces the whole URL (PER-9). Matching the
            // whole URL around the pattern gives the same result. A
            // non-capturing group keeps the rule's group numbers.
            condition.regexFilter = '^.*?(?:' + body + ').*$';
            return {
                condition,
                action: { type: 'redirect', redirect: { regexSubstitution: toRegexSubstitution(destination, captureGroupCount(body)) } }
            };
        }
        return { condition, action: { type: 'redirect', redirect: { url: destination } } };
    }

    // P6-7: a URL condition that every URL meets ('*', '**'…), the one a
    // Replace rule for all requests can have (see buildReplaceRule).
    function matchesEveryUrl(match) {
        const key = match.urlKey === undefined ? 'url' : match.urlKey;
        const operator = match.urlOperator === undefined ? 'auto' : match.urlOperator;
        return key === 'url' && (operator === 'auto' || operator === 'wildcard')
            && typeof match.url === 'string' && /^\*+$/.test(match.url);
    }

    // The most capture groups a regex `from` may have: regexSubstitution
    // has \1-\9, and the rule uses three of them around `from`.
    const REPLACE_GROUPS_MAX = 6;

    /**
     * P6-7: a Replace rule `to` as an RE2 rewrite string, between the
     * captures the rule puts around `from` (see buildReplaceRule): $& is
     * the whole of `from` (\2), $n is the regex's group n (\n+2), a
     * reference past its last group and any other $ stay literal, as in the
     * page; a literal backslash is doubled for RE2.
     */
    function replaceSubstitution(to, groups) {
        let out = '';
        for (let i = 0; i < to.length; i++) {
            const c = to[i];
            const next = to[i + 1];
            if (c === '\\') {
                out += '\\\\';
            } else if (c === '$' && next === '&' && groups >= 0) {
                out += '\\2';
                i++;
            } else if (c === '$' && next >= '1' && next <= '9' && Number(next) <= groups) {
                out += '\\' + (Number(next) + 2);
                i++;
            } else {
                out += c;
            }
        }
        return out;
    }

    /**
     * P6-7: a Replace rule for all requests as a DNR redirect. The
     * regexFilter matches the whole URL as `^(.*?)(FROM)(.*)$`: the lazy
     * prefix makes FROM its first occurrence, and the substitution
     * `\1` + TO + `\N` rebuilds the URL around it. A plain `from` is
     * escaped (and spelled as the matcher spells URLs); a regex `from` keeps
     * its own groups, renumbered past the two captures in front of it, so it
     * may have at most REPLACE_GROUPS_MAX. The rule's URL condition must
     * meet every URL — one regexFilter cannot also hold another URL
     * condition — and the schema refuses the rest with the reason. A URL
     * without FROM does not match, so the rule does not apply (in the page,
     * likewise). Case follows the rule's caseSensitive.
     */
    function buildReplaceRule(rule, condition) {
        const match = rule.match || {};
        const replace = rule.redirect.replace;
        if (!matchesEveryUrl(match) || !replace || typeof replace.from !== 'string' || replace.from === ''
            || typeof replace.to !== 'string') {
            return null;
        }
        let from;
        let groups;
        if (replace.regex === true) {
            groups = captureGroupCount(replace.from);
            if (!Number.isFinite(groups) || groups > REPLACE_GROUPS_MAX) return null;
            from = replace.from;
        } else {
            groups = 0;
            const text = matcher && typeof matcher.canonicalUrlText === 'function' ? matcher.canonicalUrlText(replace.from) : replace.from;
            from = escapeRegex(text);
        }
        delete condition.urlFilter;
        condition.regexFilter = '^(.*?)(' + from + ')(.*)$';
        condition.isUrlFilterCaseSensitive = match.caseSensitive === true;
        const substitution = '\\1' + replaceSubstitution(replace.to, replace.regex === true ? groups : -1) + '\\' + (groups + 3);
        return { condition, action: { type: 'redirect', redirect: { regexSubstitution: substitution } } };
    }

    function mapHeaderOp(op) {
        if (op.op === 'remove') {
            return { header: op.name, operation: 'remove' };
        }
        // B2-F9: 'append' adds a value alongside any the server sent.
        return { header: op.name, operation: op.op === 'append' ? 'append' : 'set', value: op.value };
    }

    // Anything but a well-formed set/remove is dropped rather than coerced:
    // an unknown op used to be mapped to 'set', and a 'set' without a value is
    // a rule Chrome rejects. The save boundary rejects both now; this keeps a
    // rule stored before that from reaching the browser malformed.
    // B2-F9: 'append' too, on the response side only — Chrome 120 cannot
    // append request headers.
    const isApplicableOp = (op, side) => op && typeof op.name === 'string' && op.name
        && !FORBIDDEN_HEADER_NAMES.has(op.name.toLowerCase())
        && (op.op === 'remove'
            || ((op.op === 'set' || (op.op === 'append' && side === 'response')) && typeof op.value === 'string'));

    /**
     * Build the `action` object for a 'headers' rule: modifyHeaders with
     * requestHeaders/responseHeaders arrays. Empty arrays are omitted.
     * Forbidden header ops are dropped even if validation was somehow
     * bypassed upstream (S-3 defense in depth) — this function only ever
     * emits a DNR action, so it's the last line of defense before the browser
     * actually applies the change.
     */
    function buildHeadersAction(rule) {
        const mod = rule.headersMod || {};
        const action = { type: 'modifyHeaders' };

        const requestHeaders = (Array.isArray(mod.request) ? mod.request : [])
            .filter((op) => isApplicableOp(op, 'request')).map(mapHeaderOp);
        const responseHeaders = (Array.isArray(mod.response) ? mod.response : [])
            .filter((op) => isApplicableOp(op, 'response')).map(mapHeaderOp);

        if (requestHeaders.length > 0) action.requestHeaders = requestHeaders;
        if (responseHeaders.length > 0) action.responseHeaders = responseHeaders;

        return action;
    }

    /**
     * Build the `action` object for a 'queryparams' rule: a redirect action
     * with a queryTransform.
     *
     * B2-F9: removeAll replaces the whole query instead — '' drops it, and
     * with params to add it becomes exactly those ('?k=v&…', encoded). The
     * remove list has nothing left to remove then.
     */
    function buildQueryParamsAction(rule) {
        const qp = rule.queryParams || {};
        if (qp.removeAll === true) {
            const add = (Array.isArray(qp.add) ? qp.add : [])
                .filter((p) => p && typeof p.key === 'string' && p.key && typeof p.value === 'string');
            const query = add.length
                ? '?' + add.map((p) => encodeURIComponent(p.key) + '=' + encodeURIComponent(p.value)).join('&')
                : '';
            return { type: 'redirect', redirect: { transform: { query } } };
        }
        return {
            type: 'redirect',
            redirect: {
                transform: {
                    queryTransform: {
                        addOrReplaceParams: (qp.add || []).map((p) => ({ key: p.key, value: p.value })),
                        removeParams: qp.remove || []
                    }
                }
            }
        };
    }

    /**
     * Pure mapping: one v2 rule of type 'headers'/'queryparams' -> one DNR
     * dynamic rule object. Returns null for non-DNR-backed types or rules
     * without an allocated dnrRuleId (DNR ids must be positive integers).
     *
     * F1: also appliesTo:'all' redirect/block rules, with priority
     * 100000 - `index` (the rule's position in the rule list), so an earlier
     * rule wins — over a later one, and over any query-param redirect.
     */
    function ruleToDnr(rule, index = 0) {
        if (!rule || !isDnrRule(rule) || !rule.dnrRuleId) {
            return null;
        }

        // B2-F7: no resource type left for DNR (an all-request rule limited
        // to fetch-xhr is the interceptor's alone), or page domains that name
        // nothing usable: no DNR rule, rather than a wider one.
        const match = rule.match || {};
        const networkRule = isNetworkRule(rule);
        const resourceTypes = dnrResourceTypes(match, networkRule);
        if (resourceTypes.length === 0 || initiatorDomains(match) === null) return null;

        if (networkRule) {
            const built = buildNetworkRule(rule, resourceTypes);
            if (!built) return null;
            return {
                id: rule.dnrRuleId,
                priority: Math.max(1, NETWORK_PRIORITY_BASE - (Number(index) || 0)),
                condition: built.condition,
                action: built.action
            };
        }

        const condition = buildCondition(match, resourceTypes);
        if (!condition) return null; // P6-5: a URL condition Chrome cannot express
        const action = rule.type === 'headers' ? buildHeadersAction(rule) : buildQueryParamsAction(rule);

        return {
            id: rule.dnrRuleId,
            priority: 1,
            condition,
            action
        };
    }

    // PER-33: DNR rules Chrome has already refused, keyed by their exact JSON,
    // persisted in chrome.storage.session. A refused rule is excluded up front
    // on later syncs instead of being retried — which would otherwise re-run
    // the isolation pass below on every save. This used to be a module-level
    // Map, lost each time the worker idled out, so every wake redid the
    // isolation. Session storage lasts the browser session, is not readable
    // from content scripts, and editing the rule changes its JSON, so the
    // fixed version is tried. The Map is only a fallback for when session
    // storage is unavailable.
    const REJECTED_KEY = 'spliceTapDnrRejected';
    let rejectedFallback = new Map();

    async function loadKnownRejected() {
        try {
            const stored = (await chrome.storage.session.get(REJECTED_KEY))[REJECTED_KEY];
            return new Map(stored && typeof stored === 'object' ? Object.entries(stored) : []);
        } catch (error) {
            return new Map(rejectedFallback);
        }
    }

    async function saveKnownRejected(known) {
        rejectedFallback = new Map(known);
        try {
            await chrome.storage.session.set({ [REJECTED_KEY]: Object.fromEntries(known) });
        } catch (error) {
            // Kept in memory for this worker's lifetime instead.
        }
    }

    const messageOf = (error) => String((error && error.message) || error);

    // Syncs run one at a time. Two that diff against the same registered set
    // would both add the same ids, and the loser's "does not have a unique ID"
    // would be misread as Chrome refusing a rule.
    let syncChain = Promise.resolve();

    /**
     * Diff the desired DNR ruleset (enabled headers/queryparams rules, only
     * when the extension isActive) against chrome.declarativeNetRequest's
     * current dynamic rules and apply the difference. Idempotent; safe to
     * call after every rules/active mutation.
     *
     * Returns { success, skipped, rejected, error? }. `rejected` lists the
     * rules Chrome refused — [{ id, name, error }] — so callers can tell the
     * user which rule is not being applied (C-10, CQ-3).
     *
     * One bad rule must not freeze the rest. updateDynamicRules is atomic: if
     * Chrome rejects any rule in the batch it applies none of the change, and
     * the previous ruleset stays registered. Before this, a single malformed
     * rule (imported, or stored before the save boundary checked op shape)
     * froze the network layer at its old state — verified headless: disabling
     * a rule then reported success, the popup showed it off, and it kept
     * rewriting real traffic, while newly added rules never applied. Now a
     * rejected batch is isolated (see applyIsolating), every acceptable rule
     * is applied, and the refused ones are reported by name.
     */
    function syncDnrRules(rules, isActive, groups) {
        const run = syncChain.then(() => syncOnce(rules, isActive, groups));
        syncChain = run.catch(() => undefined);
        return run;
    }

    async function syncOnce(rules, isActive, groups) {
        try {
            const dnrApi = chrome.declarativeNetRequest;
            // B3-GROUPS: a rule in a group that is off is withdrawn.
            const states = groupStates(groups);
            // F1: each rule keeps its list position, which sets the
            // priority of a redirect/block network rule.
            const candidates = isActive
                ? (rules || []).map((rule, index) => ({ rule, index }))
                    .filter(({ rule }) => isRuleEffective(rule, states) && isDnrRule(rule))
                : [];

            const known = await loadKnownRejected();
            const stillKnown = new Map(); // pruned to rules that still exist
            const rejected = [];
            const reject = (rule, error) => rejected.push({ id: rule.id, name: rule.name, error });
            const ids = new Set();
            let entries = [];
            for (const { rule, index } of candidates) {
                const dnr = ruleToDnr(rule, index);
                if (!dnr) continue;
                const signature = JSON.stringify(dnr);
                if (known.has(signature)) {
                    stillKnown.set(signature, known.get(signature));
                    reject(rule, known.get(signature));
                    continue;
                }
                // Chrome refuses the whole call over a repeated id; name the
                // rule instead of paying for an isolation pass to find it.
                if (ids.has(dnr.id)) {
                    reject(rule, 'it shares its network rule id with another rule — edit and save it again');
                    continue;
                }
                ids.add(dnr.id);
                entries.push({ rule, dnr, signature });
            }

            // C-10: Chrome caps the number of dynamic (+ session) rules an
            // extension may register; exceeding it rejects the whole call.
            // Truncate to the documented cap and report how many were dropped.
            const maxRules = (typeof dnrApi.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES === 'number')
                ? dnrApi.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES
                : 5000; // conservative fallback for older Chrome versions without this constant
            let skipped = 0;
            if (entries.length > maxRules) {
                skipped = entries.length - maxRules;
                entries = entries.slice(0, maxRules);
            }

            // PER-33: regex rules have their own, lower cap. Past it every
            // further regex rule fails, which isolation would discover one call
            // at a time (1005 regex rules took 1007 calls, 15 s).
            const maxRegex = (typeof dnrApi.MAX_NUMBER_OF_REGEX_RULES === 'number')
                ? dnrApi.MAX_NUMBER_OF_REGEX_RULES
                : 1000;
            let regexCount = 0;
            entries = entries.filter((entry) => {
                if (entry.dnr.condition.regexFilter === undefined || ++regexCount <= maxRegex) return true;
                reject(entry.rule, `Chrome allows at most ${maxRegex} regex-based network rules`);
                return false;
            });

            // C-16 / PER-37: only what differs is touched. A rule already
            // registered exactly as desired is left alone — so a sync after
            // every save or wake costs one getDynamicRules, and no acceptable
            // rule is ever unregistered while a refused one is isolated.
            const current = await dnrApi.getDynamicRules();
            const currentById = new Map(current.map((r) => [r.id, r]));
            const desiredIds = new Set(entries.map((e) => e.dnr.id));
            const gone = current.filter((r) => !desiredIds.has(r.id)).map((r) => r.id);
            const units = [];
            for (const entry of entries) {
                const existing = currentById.get(entry.dnr.id);
                if (existing && dnrRuleEqual(existing, entry.dnr)) continue;
                units.push({ entry, replaces: !!existing });
            }

            if (gone.length || units.length) {
                const refused = await applyIsolating(dnrApi, gone, units);
                for (const { unit, message } of refused.list) {
                    reject(unit.entry.rule, message);
                    if (refused.persist) stillKnown.set(unit.entry.signature, message);
                }
            }

            if (stillKnown.size !== known.size || [...stillKnown.keys()].some((k) => !known.has(k))) {
                await saveKnownRejected(stillKnown);
            }
            return result(skipped, rejected);
        } catch (error) {
            console.error('Failed to sync DNR rules:', error);
            return { success: false, skipped: 0, rejected: [], error: error.message };
        }
    }

    /**
     * Apply removals and additions, isolating any rule Chrome refuses.
     * Returns { list: [{ unit, message }], persist }.
     *
     * PER-33: on a refusal this used to clear every registered rule, then add
     * the rules back one call each — so the network rules vanished for the
     * duration (14 of 300 still registered mid-way) and N rules cost N calls.
     * Now, after a failed batch:
     *   1. regex rules are checked with isRegexSupported, which is cheap and
     *      names the usual culprit without an update call;
     *   2. rules that are gone are removed (removal cannot be refused);
     *   3. the rest is bisected: a half that Chrome accepts is registered,
     *      and a half that fails is split again — about 2·log2(N) calls per
     *      refused rule. Unchanged rules are never in play, so they stay
     *      registered throughout;
     *   4. a changed rule whose new version is refused has its old version
     *      withdrawn last, as a single removal.
     */
    async function applyIsolating(dnrApi, gone, units) {
        const replacedIds = (list) => list.filter((u) => u.replaces).map((u) => u.entry.dnr.id);
        const apply = (list, removeRuleIds = []) => dnrApi.updateDynamicRules({
            removeRuleIds: removeRuleIds.concat(replacedIds(list)),
            addRules: list.map((u) => u.entry.dnr)
        });

        try {
            await apply(units, gone);
            return { list: [], persist: false };
        } catch (batchError) {
            const refused = [];
            let remaining = units;

            if (typeof dnrApi.isRegexSupported === 'function') {
                const supported = await Promise.all(remaining.map(async (unit) => {
                    const condition = unit.entry.dnr.condition;
                    if (condition.regexFilter === undefined) return true;
                    try {
                        const answer = await dnrApi.isRegexSupported({
                            regex: condition.regexFilter,
                            isCaseSensitive: !!condition.isUrlFilterCaseSensitive
                        });
                        if (answer && answer.isSupported === false) {
                            refused.push({ unit, message: `Chrome's network rules cannot run its regex (${answer.reason || 'unsupported'})` });
                            return false;
                        }
                    } catch (error) {
                        // Unknown: leave it to the bisection.
                    }
                    return true;
                }));
                remaining = remaining.filter((unit, i) => supported[i]);
            }

            if (gone.length) await dnrApi.updateDynamicRules({ removeRuleIds: gone });

            const bisect = async (list, knownToFail) => {
                if (list.length === 0) return true;
                if (!knownToFail || list.length === 1) {
                    try {
                        await apply(list);
                        return true;
                    } catch (error) {
                        if (list.length === 1) {
                            refused.push({ unit: list[0], message: messageOf(error) });
                            return false;
                        }
                    }
                }
                const mid = Math.ceil(list.length / 2);
                const leftApplied = await bisect(list.slice(0, mid), false);
                // The whole list fails and its left half went in, so the
                // right half is known to fail: split it without trying it.
                await bisect(list.slice(mid), leftApplied);
                return false;
            };
            // Unchanged from the failed batch unless the regex check removed
            // something, in which case it may now go in whole.
            await bisect(remaining, remaining.length === units.length);

            const stale = replacedIds(refused.map((r) => r.unit));
            if (stale.length) await dnrApi.updateDynamicRules({ removeRuleIds: stale });

            // Remember refusals for later syncs — unless every rule was
            // refused, which says more about the call than about the rules
            // (and would otherwise switch them all off for the session).
            const persist = refused.length > 0 && (refused.length < units.length || units.length === 1);
            return { list: refused, persist };
        }
    }

    function result(skipped, rejected) {
        if (rejected.length === 0) return { success: true, skipped, rejected };
        const names = rejected.map((r) => `"${r.name || r.id}"`).join(', ');
        const noun = rejected.length === 1 ? 'rule was' : 'rules were';
        // Everything else was applied; this names what was not, and why.
        return {
            success: false,
            skipped,
            rejected,
            error: `${rejected.length} ${noun} refused by Chrome and is not being applied: ${names} — ${rejected[0].error}`
        };
    }

    /**
     * Is a registered DNR rule (as getDynamicRules returns it) the rule we
     * would register now?
     *
     * PER-37: this compared JSON.stringify output, which is key-order
     * sensitive. Chrome returns every object with its keys sorted, so the
     * comparison never matched, and every save and every worker wake
     * re-registered all network rules (PERF-10 reopened). It also ignored
     * condition.regexFilter, so a regex edit could have been skipped as
     * "unchanged" once the order was fixed. The whole rule is compared now,
     * structurally.
     */
    function dnrRuleEqual(a, b) {
        return !!a && !!b && a.id === b.id && a.priority === b.priority
            && deepEqual(a.condition || {}, b.condition || {})
            && deepEqual(a.action || {}, b.action || {});
    }

    /**
     * Structural equality for JSON-shaped values. Object key order is ignored
     * and a key holding `undefined` counts as absent (it would not survive a
     * message or storage round trip); array order is significant.
     */
    function deepEqual(a, b) {
        if (a === b) return true;
        if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
        if (Array.isArray(a) !== Array.isArray(b)) return false;
        if (Array.isArray(a)) {
            if (a.length !== b.length) return false;
            for (let i = 0; i < a.length; i++) {
                if (!deepEqual(a[i], b[i])) return false;
            }
            return true;
        }
        const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
        const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
        if (keysA.length !== keysB.length) return false;
        for (const key of keysA) {
            if (!deepEqual(a[key], b[key])) return false;
        }
        return true;
    }

    const api = {
        ruleToDnr, syncDnrRules, dnrRuleEqual, validateHeadersMod, FORBIDDEN_HEADER_NAMES, deepEqual,
        isDnrRule, isNetworkRule, isRuleEffective, groupStates, ALL_RESOURCE_TYPES, API_RESOURCE_TYPES,
        RESOURCE_TYPE_MAP, dnrResourceTypes, initiatorDomains,
        urlConditionFields, matchesEveryUrl, REPLACE_GROUPS_MAX // P6-5 / P6-7
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapDnr = api;
})(typeof window !== 'undefined' ? window : globalThis);
