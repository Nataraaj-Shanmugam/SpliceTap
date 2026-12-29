/**
 * SpliceTap Rule Schema
 * The one definition of what a valid rule is (UMD).
 * Loads as: (a) a plain script in an extension page, (b) a content script,
 * (c) a CommonJS module under Jest, (d) via ESM side-effect import.
 *
 * Why this exists. Three places decided whether a rule was valid — the
 * background's save boundary, the manager and the side panel —
 * and each had its own copy of the checks, which had drifted (CQ-1):
 *
 *   - Only the options editor enforced the name and URL length limits.
 *   - Only the options editor checked a header operation's shape, and the
 *     boundary checked it nowhere. A headers rule with `{op:'set', name}` and
 *     no value, arriving by import, was stored as valid; Chrome then rejected
 *     the whole updateDynamicRules batch it was part of, which froze every
 *     headers and queryparams rule at its previous state. Verified headless:
 *     disabling a rule afterwards reported success, the UI showed it off, and
 *     it kept rewriting real traffic.
 *   - validateUrlPattern classified a pattern as a wildcard before checking
 *     for the /regex/ form, so a regex containing '*' — /(a*)*$/ — skipped
 *     both the syntax check and the ReDoS probe and was saved as valid,
 *     though the matcher would never run it.
 *
 * Every surface now asks this module. The editors use it for immediate
 * feedback; the background calls it as the trust boundary, adding only the
 * checks that need Chrome itself (see background.js validateRule).
 */
(function (global) {
    'use strict';

    const common = global.SpliceTapCommon
        || (typeof require === 'function' ? require('./common.js') : null);
    // B2-F7 / B2-PER-66: the filter bounds are defaulted here as well, so a
    // page that loaded an older common.js still validates the new fields.
    const LIMITS = Object.assign({
        NAME_MAX: 100, URL_MAX: 500, STATUS_MIN: 200, STATUS_MAX: 599,
        DELAY_MIN: 0, DELAY_MAX: 120000, DELAY_MS_MIN: 1, DELAY_MS_MAX: 120000,
        CODE_MAX: 20000, FILE_MAX: 25 * 1048576,
        PAGE_DOMAINS_MAX: 20, PAYLOAD_PATH_MAX: 200, PAYLOAD_VALUE_MAX: 1000,
        CALL_FILTER_N_MIN: 1, CALL_FILTER_N_MAX: 1000,
        // B3-GROUPS / B3-PER-65
        GROUP_NAME_MAX: 60, GROUP_ID_MAX: 64,
        HISTORY_PER_RULE: 5, HISTORY_BYTES_MAX: 512000
    }, (common && common.LIMITS) || {});

    // PER-52: 1xx statuses are interim ("100 Continue", "103 Early Hints"):
    // they precede the real response and can never BE it, and fetch and XHR
    // disagree on what a mocked one is. The shared LIMITS still say 100, which
    // the editors use for their number inputs; the floor is enforced here.
    const STATUS_MIN = Math.max(LIMITS.STATUS_MIN, 200);

    // PER-30: chrome.storage silently truncates a value nested deeper than
    // about 96 levels to `{}` (verified), so a deep mock body or patch came
    // back empty after a reload. Refuse well short of that.
    const JSON_DEPTH_MAX = 64;

    // F3: 'requestBody' rewrites the outgoing body of fetch/XHR in the page.
    // 'socket' (feature 15) acts on WebSockets, on sites where Live connections is on.
    const RULE_TYPES = ['mock', 'block', 'delay', 'redirect', 'headers', 'queryparams', 'requestBody', 'socket'];

    // What the editors offer. Also the set declarativeNetRequest accepts as a
    // requestMethods value (lowercased), so a headers/queryparams rule with
    // any other method would be rejected by Chrome — and take its batch down.
    const METHODS = ['*', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

    // F4: 'code' answers with the result of the rule's own async function.
    const RESPONSE_MODES = ['static', 'patch', 'code'];

    // F3: how a requestBody rule changes the body. Unlike a mock response,
    // there is no default mode — the rule has to say what it does.
    const REQUEST_BODY_MODES = ['static', 'patch'];
    // Feature 11: 'code' rewrites the whole request. Kept apart from the two
    // above, which are what the error for an unknown mode names first.
    const REQUEST_CODE_MODE = 'code';

    // F1: where a redirect or block rule applies. 'page' (the default when the
    // field is absent) is fetch/XHR only, handled in the page; 'all' adds every
    // other resource type through declarativeNetRequest.
    const APPLIES_TO = ['page', 'all'];

    // B2-F7: the resource types a block/redirect ('all') or headers/queryparams
    // rule can be limited to. Friendlier than declarativeNetRequest's names:
    // 'document' is main_frame, 'subdocument' is sub_frame and 'fetch-xhr' is
    // xmlhttprequest; the DNR layer owns the mapping.
    const RESOURCE_TYPES = ['fetch-xhr', 'document', 'subdocument', 'script', 'stylesheet',
        'image', 'font', 'media', 'websocket', 'ping', 'other'];

    // B2-F7: match.payload compares a value in the JSON request body.
    const PAYLOAD_OPERATORS = ['equals', 'contains'];

    // B2-PER-66: match.callFilter limits a rule to some of its matching calls.
    const CALL_FILTER_MODES = ['first', 'after', 'every'];

    // RFC 9110 field-name: a token. Anything else is rejected by `new
    // Headers()` in the page and by declarativeNetRequest in the browser.
    const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

    const MAX_REDIRECT_LENGTH = 2000;

    // Header names a 'headers' rule must never be allowed to touch. All are
    // browser/network security controls: letting an imported rule set or
    // remove them would let one JSON file strip CSP/HSTS/frame protections or
    // force a permissive, credentialed CORS policy on every matching site.
    // Checked case-insensitively. (S-3; moved here from service_worker/dnr.js,
    // which still applies it as its own last line of defence.)
    const FORBIDDEN_HEADER_NAMES = new Set([
        'content-security-policy',
        'content-security-policy-report-only',
        'strict-transport-security',
        'x-frame-options',
        'x-content-type-options',
        'cross-origin-opener-policy',
        'cross-origin-embedder-policy',
        'cross-origin-resource-policy',
        'set-cookie',
        'cookie',
        'permissions-policy'
    ]);

    const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const isRegexPattern = (p) => typeof p === 'string' && p.length >= 2 && p.startsWith('/') && p.endsWith('/');

    // PER-12: header names and values reach `new Headers()` in the page, which
    // throws on anything that is not a ByteString — a character above U+00FF.
    // An en dash (as macOS and Word autocorrect type it), an emoji or CJK text
    // is enough. Reject at save time rather than lose every header at runtime.
    const ABOVE_LATIN1_RE = /[^\x00-\xFF]/;
    const ABOVE_LATIN1_VALUE = 'contains characters above U+00FF (an en dash, emoji or CJK text, for example), '
        + 'which a browser cannot send in a header. Use plain ASCII or Latin-1 text, or percent-encode it.';

    // PER-49: /pattern/flags. Only the slash-delimited form is a regex, so a
    // trailing flag silently turned the whole pattern into a literal substring
    // that no URL contains. A trailing run of flag letters is only read as
    // flags when the body also looks like a regex (an escape, anchor, group,
    // class, alternation or `.*`), so a plain path like /api/v1/i or /api/v is
    // still a substring pattern.
    const REGEX_FLAGGED_RE = /^\/(.+)\/([dgimsuvy]{1,8})$/;
    const REGEX_SYNTAX_RE = /[\\^$()[\]{}|+?]|\.[*+]/;

    // PER-5: does a URL pattern name a host? Yes when, after a "//" (the one
    // in "https://" or "*://"), it spells out a specific host: localhost, an
    // IPv4 address, or a dotted name such as api.example.com, optionally behind
    // a "*." wildcard subdomain. "*/api/*", "*://*/*" and a bare path do not.
    // In a /regex/ the punctuation escapes are undone first, so
    // ^https?:\/\/api\.example\.com\/ reads as https://api.example.com/.
    const HOST_AFTER_SLASHES_RE = /^\(?(?:\?:)?(?:\*\.)?(?:localhost\b|\d{1,3}(?:\.\d{1,3}){3}\b|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b)/i;

    function patternNamesHost(pattern) {
        if (typeof pattern !== 'string') return false;
        // RB-2: an internationalised host name counts, in the punycode form
        // the matcher compares it in (bücher.de is xn--bcher-kva.de).
        const matcher = getMatcher();
        const text = isRegexPattern(pattern)
            ? pattern.slice(1, -1).replace(/\\([^A-Za-z0-9])/g, '$1')
            : (matcher && typeof matcher.canonicalPattern === 'function' ? matcher.canonicalPattern(pattern) : pattern);
        return text.split('//').slice(1).some((rest) => HOST_AFTER_SLASHES_RE.test(rest));
    }

    // True when a JSON value nests containers deeper than `max` levels.
    // Iterative, and it returns as soon as one path is too deep, so neither a
    // hostile document nor a cyclic object can exhaust the stack or the clock.
    function exceedsDepth(value, max) {
        const stack = [[value, 1]];
        while (stack.length > 0) {
            const [node, depth] = stack.pop();
            if (node === null || typeof node !== 'object') continue;
            if (depth > max) return true;
            for (const child of Array.isArray(node) ? node : Object.values(node)) {
                stack.push([child, depth + 1]);
            }
        }
        return false;
    }

    /**
     * RD-2: a JSON value as text with every object's keys in one order, so
     * two values compare equal whatever order their keys were written in.
     * Only called on values within JSON_DEPTH_MAX.
     */
    function sortedJson(value) {
        if (Array.isArray(value)) return '[' + value.map(sortedJson).join(',') + ']';
        if (value !== null && typeof value === 'object') {
            return '{' + Object.keys(value).filter((k) => value[k] !== undefined).sort()
                .map((k) => JSON.stringify(k) + ':' + sortedJson(value[k])).join(',') + '}';
        }
        const text = JSON.stringify(value);
        return text === undefined ? 'null' : text;
    }

    /**
     * RD-2: `response.bodyText` is the body's JSON text exactly as it was
     * typed, imported or captured, and it is what the page is served:
     * chrome.storage sorts an object's keys, so the parsed `body` comes back
     * alphabetised. It must be the text OF the body (the same JSON, keys in
     * any order), so the two never disagree about what a rule serves. Its
     * depth is the body's, which is checked on its own. '' when it is fine.
     */
    function bodyTextError(text, body) {
        const lead = 'The response body\'s text (bodyText) ';
        const fix = ' Remove bodyText, or set it to the body\'s JSON text.';
        if (typeof text !== 'string') return lead + 'must be a string.' + fix;
        if (body === null || typeof body !== 'object') {
            return lead + 'only goes with a JSON object or array body.' + fix;
        }
        if (exceedsDepth(body, JSON_DEPTH_MAX)) return ''; // reported for the body
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (e) {
            return lead + 'is not valid JSON.' + fix;
        }
        if (exceedsDepth(parsed, JSON_DEPTH_MAX) || sortedJson(parsed) !== sortedJson(body)) {
            return lead + 'is not the same JSON as the body.' + fix;
        }
        return '';
    }

    function getMatcher() {
        return global.SpliceTapMatcher
            || (typeof require === 'function' ? require('./matcher.js') : null);
    }

    /**
     * Validate a URL pattern. The /regex/ form is recognised FIRST — before
     * looking for '*' — because a regex may itself contain '*'. The matcher
     * has made that distinction since Q-3; this validator did not, and waved
     * regexes containing '*' through as wildcards.
     */
    function validateUrlPattern(pattern) {
        if (pattern === undefined || pattern === null || pattern === '') {
            return { isValid: false, error: 'Pattern is required' };
        }
        if (typeof pattern !== 'string') {
            return { isValid: false, error: 'Pattern must be a string' };
        }
        if (pattern.trim().length === 0) {
            return { isValid: false, error: 'Pattern cannot be empty' };
        }
        if (pattern.length > LIMITS.URL_MAX) {
            return { isValid: false, error: `Pattern is too long (max ${LIMITS.URL_MAX} characters)` };
        }

        const flagged = REGEX_FLAGGED_RE.exec(pattern);
        if (flagged && REGEX_SYNTAX_RE.test(flagged[1])) {
            return {
                isValid: false,
                error: `Regex flags aren't supported — matching is already case-insensitive. Remove "${flagged[2]}" after the closing slash (/${flagged[1]}/).`
            };
        }

        if (isRegexPattern(pattern)) {
            const body = pattern.slice(1, -1);
            if (body.length === 0) {
                return { isValid: false, error: 'Regex pattern cannot be empty' };
            }
            try {
                new RegExp(body, 'i');
            } catch (error) {
                // RD-10: the engine's message repeats its own prefix and prints
                // the compiled source with the /i flag we added. Say it once,
                // with the pattern as the user typed it.
                const engine = String(error.message);
                const echoed = `Invalid regular expression: /${body}/i: `;
                const reason = engine.startsWith(echoed)
                    ? engine.slice(echoed.length)
                    : engine.replace(/^Invalid regular expression:\s*/, '').replace(/^\/.*\/[a-z]*:\s*/s, '');
                return { isValid: false, error: `Invalid regex ${pattern}: ${reason}` };
            }
            // SEC-1: compiling only proves the syntax is legal, not that the
            // pattern terminates. /(a|a)+$/ compiles and then hangs the tab.
            const matcher = getMatcher();
            if (matcher && matcher.isCatastrophicRegex && matcher.isCatastrophicRegex(body)) {
                return {
                    isValid: false,
                    error: 'This regex can backtrack catastrophically and would freeze the page. Simplify it — nested or ambiguous repetition like (a|a)+ is the usual cause.'
                };
            }
            return { isValid: true, kind: 'regex' };
        }

        if (pattern === '/') {
            // Q-10: '/' alone would be read as an empty regex matching everything.
            return { isValid: false, error: 'Pattern cannot be a lone "/"' };
        }

        return { isValid: true, kind: pattern.includes('*') ? 'wildcard' : 'substring' };
    }

    function validateStatusCode(code) {
        // PER-25: a number, and a whole one. This used to parseInt strings, so
        // "404" and even "201abc" passed here while the interceptor then
        // served the stored string differently in fetch and XHR.
        if (typeof code !== 'number' || !Number.isInteger(code)) {
            return { isValid: false, error: 'Status code must be a whole number like 200, not text or a fraction' };
        }
        if (code < STATUS_MIN || code > LIMITS.STATUS_MAX) {
            const interim = code >= 100 && code < STATUS_MIN
                ? ' — 1xx statuses are interim responses and can never be a final response'
                : '';
            return { isValid: false, error: `Status code must be between ${STATUS_MIN} and ${LIMITS.STATUS_MAX}${interim}` };
        }
        return { isValid: true, code };
    }

    function validateHeaderName(name, where) {
        if (typeof name !== 'string' || name.trim() === '') return `${where}: header name is required`;
        if (ABOVE_LATIN1_RE.test(name)) {
            return `${where}: the header name "${name}" contains characters above U+00FF — header names must be plain ASCII`;
        }
        if (!HEADER_NAME_RE.test(name)) return `${where}: "${name}" is not a valid header name`;
        return null;
    }

    const hasLineBreak = (v) => /[\r\n]/.test(v);

    // B2-F9: "set" and "append" both put `value` on the wire; "remove" doesn't.
    const addsValue = (op) => !!op && (op.op === 'set' || op.op === 'append');

    /**
     * Header operations for a 'headers' rule. Every op must be complete,
     * because Chrome validates a whole updateDynamicRules batch at once: one
     * incomplete op does not just fail its own rule, it blocks every other
     * headers/queryparams rule from being applied or withdrawn.
     */
    function validateHeadersMod(headersMod, urlPattern) {
        const errors = [];
        if (!isPlainObject(headersMod)) {
            return { valid: false, errors: ['Header operations must be an object with "request" and "response" lists'] };
        }

        const lists = [['request', headersMod.request], ['response', headersMod.response]];
        const allOps = [];
        const responseOps = [];
        for (const [side, list] of lists) {
            if (list === undefined || list === null) continue;
            if (!Array.isArray(list)) {
                errors.push(`${side} header operations must be a list`);
                continue;
            }
            // PER-51: only the first operation on a header name applies, so a
            // second one on the same side is a rule that does less than it says.
            const seen = new Set();
            list.forEach((op, i) => {
                const where = `${side === 'request' ? 'Request' : 'Response'} header #${i + 1}`;
                if (!isPlainObject(op)) {
                    errors.push(`${where}: must be an object like {"op": "set", "name": "X-Example", "value": "1"}`);
                    return;
                }
                // B2-F9: "append" adds a value beside the existing one and is
                // response-side only — Chrome 120's declarativeNetRequest
                // cannot append to a request header. The refusal keeps the
                // `"op" must be "set" or "remove"` wording request-side
                // callers already match on.
                if (op.op === 'append' && side === 'request') {
                    errors.push(`${where}: "op" must be "set" or "remove" — "append" works on response headers only, because Chrome cannot append to a request header. Use "set" to replace the value.`);
                } else if (op.op !== 'set' && op.op !== 'remove' && op.op !== 'append') {
                    errors.push(side === 'request'
                        ? `${where}: "op" must be "set" or "remove"`
                        : `${where}: "op" must be "set", "append" or "remove"`);
                }
                const nameError = validateHeaderName(op.name, where);
                if (nameError) errors.push(nameError);
                if (typeof op.name === 'string' && op.name.trim() !== '') {
                    const key = op.name.toLowerCase();
                    if (seen.has(key)) {
                        errors.push(`${where}: "${op.name}" appears twice in the ${side} headers — use one operation per header name (names are not case-sensitive)`);
                    }
                    seen.add(key);
                }
                if (op.op === 'set' || op.op === 'append') {
                    if (typeof op.value !== 'string') {
                        errors.push(`${where}: ${op.op === 'append' ? 'an "append"' : 'a "set"'} operation needs a string "value"`);
                    } else if (hasLineBreak(op.value)) {
                        errors.push(`${where}: header values cannot contain line breaks`);
                    } else if (ABOVE_LATIN1_RE.test(op.value)) {
                        errors.push(`${where}: the header value ${ABOVE_LATIN1_VALUE}`);
                    }
                }
                allOps.push(op);
                if (side === 'response') responseOps.push(op);
            });
        }

        for (const op of allOps) {
            const name = op && typeof op.name === 'string' ? op.name.toLowerCase() : '';
            if (FORBIDDEN_HEADER_NAMES.has(name)) {
                errors.push(`Header "${op.name}" cannot be modified — it is a security-sensitive header.`);
            }
            // Browsers reject a wildcard origin combined with credentials at
            // fetch time anyway; say so at save time instead of shipping a
            // rule that can never work.
            if (name === 'access-control-allow-origin' && addsValue(op) && String(op.value).trim() === '*') {
                const credentials = allOps.some((o) => o !== op && o && typeof o.name === 'string'
                    && o.name.toLowerCase() === 'access-control-allow-credentials'
                    && addsValue(o) && String(o.value).trim().toLowerCase() === 'true');
                if (credentials) {
                    errors.push('Access-Control-Allow-Origin: * cannot be combined with Access-Control-Allow-Credentials: true.');
                }
            }
        }

        // PER-5: credentialed CORS tells the browser to hand cookies and auth
        // headers to the page. Applied to every site a pattern like */api/*
        // matches, that is a shared pack's way of opening the user's sessions
        // to whatever origin it names, so the rule must say which host it is
        // for. `urlPattern` is only passed by validateRule: a caller with no
        // URL in hand (the DNR layer) cannot be judged on it.
        if (urlPattern !== undefined) {
            const credentials = responseOps.some((o) => o && typeof o.name === 'string'
                && o.name.toLowerCase() === 'access-control-allow-credentials'
                && addsValue(o) && String(o.value).trim().toLowerCase() === 'true');
            if (credentials && !patternNamesHost(urlPattern)) {
                errors.push('Access-Control-Allow-Credentials: true needs a URL pattern that names a host, such as "https://api.example.com/*" or "http://localhost:3000/*". A pattern like "*/api/*" would send credentialed CORS headers to every site it matches.');
            }
        }

        const count = (Array.isArray(headersMod.request) ? headersMod.request.length : 0)
            + (Array.isArray(headersMod.response) ? headersMod.response.length : 0);
        if (count === 0 && errors.length === 0) {
            errors.push('At least one request or response header operation is required');
        }

        return { valid: errors.length === 0, errors };
    }

    function validateQueryParams(queryParams) {
        const errors = [];
        if (!isPlainObject(queryParams)) {
            return { valid: false, errors: ['Query parameter changes must be an object with "add" and "remove" lists'] };
        }
        const add = queryParams.add === undefined ? [] : queryParams.add;
        const remove = queryParams.remove === undefined ? [] : queryParams.remove;

        if (!Array.isArray(add)) {
            errors.push('"add" must be a list of {"key": ..., "value": ...}');
        } else {
            add.forEach((p, i) => {
                const where = `Added parameter #${i + 1}`;
                if (!isPlainObject(p)) {
                    errors.push(`${where}: must be an object like {"key": "debug", "value": "1"}`);
                    return;
                }
                if (typeof p.key !== 'string' || p.key.trim() === '') errors.push(`${where}: "key" is required`);
                if (typeof p.value !== 'string') errors.push(`${where}: "value" must be a string`);
            });
        }

        if (!Array.isArray(remove)) {
            errors.push('"remove" must be a list of parameter names');
        } else if (remove.some((k) => typeof k !== 'string' || k.trim() === '')) {
            errors.push('Every parameter to remove must be a non-empty name');
        }

        // B2-F9: "remove all" strips every parameter, so it is a change on its
        // own. The message opens "Query parameters", the words the editor maps.
        if (queryParams.removeAll !== undefined && typeof queryParams.removeAll !== 'boolean') {
            errors.push('Query parameters: "removeAll" must be true or false');
        }

        if (errors.length === 0 && add.length === 0 && remove.length === 0 && queryParams.removeAll !== true) {
            errors.push('At least one query parameter to add or remove, or "remove all", is required');
        }
        return { valid: errors.length === 0, errors };
    }

    // B2-F7: one DNS label, as declarativeNetRequest's initiatorDomains wants.
    const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    const shownText = (v, max = 40) => {
        const text = String(v);
        return text.length > max ? `${text.slice(0, max)}…` : text;
    };

    // Why `name` is not an acceptable page domain, or null when it is. The
    // causes people actually hit — pasting a URL, adding a port, typing a
    // capital — each get their own sentence.
    function hostnameProblem(name) {
        if (name.includes('://')) return 'includes a scheme — use just the hostname, like "example.com"';
        if (/[/?#\\@]/.test(name)) return 'includes a path or other URL parts — use just the hostname, like "example.com"';
        if (name.includes(':')) return 'includes a port — leave it off, a name matches every port';
        if (name.includes('*')) return 'contains a wildcard, which is not needed — "example.com" already covers its subdomains';
        if (/[^\x20-\x7e]/.test(name)) return 'contains characters other than plain ASCII — use the punycode form (xn--…)';
        if (/[A-Z]/.test(name)) return 'must be lowercase';
        if (name.length > 253 || !name.split('.').every((label) => HOST_LABEL_RE.test(label))) {
            return 'is not a valid hostname';
        }
        return null;
    }

    /**
     * B2-F7: `match.pageDomains` — the domain of the page or frame that makes
     * the request. A name matches itself and its subdomains (DNR's
     * initiatorDomains semantics). Every message opens "Page domains".
     */
    function validatePageDomains(list) {
        const errors = [];
        const max = LIMITS.PAGE_DOMAINS_MAX;
        if (!Array.isArray(list)) {
            return { valid: false, errors: [`Page domains must be a list of 1 to ${max} hostnames, like ["example.com", "localhost"]`] };
        }
        if (list.length === 0) {
            return { valid: false, errors: [`Page domains cannot be an empty list — list 1 to ${max} hostnames, or remove the field to apply on every page`] };
        }
        if (list.length > max) {
            errors.push(`Page domains can list at most ${max} hostnames (found ${list.length})`);
        }
        const seen = new Set();
        list.slice(0, max).forEach((name, i) => {
            if (typeof name !== 'string' || name === '') {
                errors.push(`Page domains: entry #${i + 1} must be a hostname like "example.com"`);
                return;
            }
            const problem = hostnameProblem(name);
            if (problem) {
                errors.push(`Page domains: "${shownText(name)}" ${problem}`);
            } else if (seen.has(name)) {
                errors.push(`Page domains: "${name}" is listed twice`);
            }
            seen.add(name);
        });
        return { valid: errors.length === 0, errors };
    }

    /**
     * B2-F7: `match.resourceTypes` — shape only. Which rules may carry the
     * field is validateRule's decision. Every message opens "Resource types".
     */
    function validateResourceTypes(list) {
        const errors = [];
        if (!Array.isArray(list) || list.length === 0) {
            return { valid: false, errors: [`Resource types must be a non-empty list of: ${RESOURCE_TYPES.join(', ')}`] };
        }
        const seen = new Set();
        for (const type of list) {
            if (typeof type !== 'string' || !RESOURCE_TYPES.includes(type)) {
                errors.push(`Resource types: "${shownText(type)}" is not a known type — use ${RESOURCE_TYPES.join(', ')}`);
            } else if (seen.has(type)) {
                errors.push(`Resource types: "${type}" is listed twice`);
            }
            seen.add(type);
        }
        return { valid: errors.length === 0, errors };
    }

    /**
     * B2-F7: `match.payload` — compares the value at a dot path in the JSON
     * request body. Shape only; validateRule decides which rules may carry
     * it. Every message opens "Payload filter".
     */
    function validatePayload(payload) {
        const errors = [];
        if (!isPlainObject(payload)) {
            return { valid: false, errors: ['Payload filter must be an object like {"path": "user.id", "operator": "equals", "value": "42"}'] };
        }
        const pathMax = LIMITS.PAYLOAD_PATH_MAX;
        const valueMax = LIMITS.PAYLOAD_VALUE_MAX;
        if (typeof payload.path !== 'string' || payload.path === '') {
            errors.push(`Payload filter path is required: a dot path of 1 to ${pathMax} characters, like "user.id" or "items.0.sku"`);
        } else if (payload.path.length > pathMax) {
            errors.push(`Payload filter path is too long (max ${pathMax} characters)`);
        } else if (payload.path.split('.').some((part) => part === '')) {
            errors.push('Payload filter path cannot have empty parts — no leading, trailing or doubled dots (use "user.id", not "user..id")');
        }
        if (!PAYLOAD_OPERATORS.includes(payload.operator)) {
            errors.push('Payload filter operator must be "equals" or "contains"');
        }
        if (typeof payload.value !== 'string') {
            errors.push(`Payload filter value must be text of up to ${valueMax} characters — numbers and booleans are compared as text, so use "42" or "true"`);
        } else if (payload.value.length > valueMax) {
            errors.push(`Payload filter value is too long (max ${valueMax} characters)`);
        }
        return { valid: errors.length === 0, errors };
    }

    /**
     * B2-PER-66: `match.callFilter` — apply a rule to only some of its
     * matching calls: the first n, all but the first n, or every nth. Shape
     * only; validateRule decides which rules may carry it. Every message
     * opens "Call filter".
     */
    function validateCallFilter(filter) {
        const errors = [];
        if (!isPlainObject(filter)) {
            return { valid: false, errors: ['Call filter must be an object like {"mode": "first", "n": 3}'] };
        }
        if (!CALL_FILTER_MODES.includes(filter.mode)) {
            errors.push('Call filter mode must be "first", "after" or "every"');
        }
        const min = LIMITS.CALL_FILTER_N_MIN;
        const max = LIMITS.CALL_FILTER_N_MAX;
        if (typeof filter.n !== 'number' || !Number.isInteger(filter.n) || filter.n < min || filter.n > max) {
            errors.push(`Call filter count (n) must be a whole number from ${min} to ${max}`);
        }
        return { valid: errors.length === 0, errors };
    }

    function validateRedirectDestination(destination) {
        if (typeof destination !== 'string' || destination.trim() === '') {
            return 'Redirect destination is required';
        }
        if (destination.length > MAX_REDIRECT_LENGTH) {
            return `Redirect destination is too long (max ${MAX_REDIRECT_LENGTH} characters)`;
        }
        // A root-relative path is a same-origin redirect ("/api/v2/users").
        if (destination.startsWith('/')) return null;
        let parsed;
        try {
            parsed = new URL(destination);
        } catch (error) {
            return 'Redirect destination must be an http(s) URL or a path starting with "/"';
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return `Redirect destination must use http or https, not ${parsed.protocol}`;
        }
        return null;
    }

    function validateHeaderMap(map, label, errors) {
        if (map === undefined || map === null) return;
        if (!isPlainObject(map)) {
            errors.push(`${label} must be an object of header names to values`);
            return;
        }
        for (const [name, value] of Object.entries(map)) {
            const nameError = validateHeaderName(name, label);
            if (nameError) errors.push(nameError);
            if (value !== null && typeof value === 'object') {
                errors.push(`${label}: the value for "${name}" must be text, not an object`);
            } else if (typeof value === 'string' && hasLineBreak(value)) {
                errors.push(`${label}: the value for "${name}" cannot contain line breaks`);
            } else if (typeof value === 'string' && ABOVE_LATIN1_RE.test(value)) {
                errors.push(`${label}: the value for "${name}" ${ABOVE_LATIN1_VALUE}`);
            }
        }
    }

    /**
     * F3: the `requestBody` object of a requestBody rule. Every message opens
     * with "Request body" so the editors can tell them from the rest; the
     * second word group says which field ("mode", "(static)", "(patch)").
     */
    function validateRequestBody(config, errors) {
        if (!isPlainObject(config)) {
            errors.push('Request body settings are required');
            return;
        }
        const mode = config.mode;
        if (mode === REQUEST_CODE_MODE) { // Feature 11
            if (typeof config.code !== 'string' || config.code.length === 0) {
                errors.push(`Request body (code) needs code: 1 to ${LIMITS.CODE_MAX} characters of JavaScript, written as the body of an async function.`);
            } else if (config.code.length > LIMITS.CODE_MAX) {
                errors.push(`Request body (code) is too long (max ${LIMITS.CODE_MAX} characters).`);
            }
        } else if (mode === undefined) {
            errors.push('Request body mode is required: "static" or "patch"');
        } else if (!REQUEST_BODY_MODES.includes(mode)) {
            const shown = typeof mode === 'string' ? `, not "${mode.slice(0, 30)}"` : '';
            errors.push(`Request body mode must be "static" or "patch"${shown}`);
        }

        if (mode === 'static') {
            const body = config.body;
            // An empty string is a real body (it empties the request), so only
            // an absent body is "missing".
            if (body === undefined) {
                errors.push('Request body (static) needs a "body" — an empty string is allowed');
            } else if (typeof body !== 'string' && !Array.isArray(body) && !isPlainObject(body)) {
                errors.push('Request body (static) must be text, a JSON object or a JSON array');
            }
        } else if (mode === 'patch' && !isPlainObject(config.patch)) {
            errors.push('Request body (patch) must be a JSON object, like {"debug": true}');
        }

        // PER-30 applies to whatever is stored, whichever mode is chosen.
        if (config.body !== undefined && exceedsDepth(config.body, JSON_DEPTH_MAX)) {
            errors.push(`Request body (static) is nested more than ${JSON_DEPTH_MAX} levels deep, which cannot be stored reliably. Flatten it.`);
        }
        if (config.patch !== undefined && exceedsDepth(config.patch, JSON_DEPTH_MAX)) {
            errors.push(`Request body (patch) is nested more than ${JSON_DEPTH_MAX} levels deep, which cannot be stored reliably. Flatten it.`);
        }
    }

    function validateDelay(value, min, max, errors) {
        // PER-25: a number, and a whole one. parseInt used to accept "300ms"
        // (and read "2e3" as 2), which then waited about 0 ms at runtime.
        if (typeof value !== 'number' || !Number.isInteger(value)) {
            errors.push(`Delay must be a whole number of milliseconds between ${min} and ${max}`);
        } else if (value < min || value > max) {
            errors.push(`Delay must be between ${min} and ${max} ms`);
        }
    }

    // B3-GROUPS: a group id (and a rule's groupId) is 1 to GROUP_ID_MAX
    // characters of text without control characters. Every message opens
    // "Group id" so an editor can map it to the group field.
    const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

    function groupIdProblem(id) {
        const max = LIMITS.GROUP_ID_MAX;
        if (typeof id !== 'string') {
            return `Group id must be text of 1 to ${max} characters`;
        }
        if (id.length === 0) return 'Group id cannot be empty';
        if (id.length > max) return `Group id is too long (max ${max} characters)`;
        if (CONTROL_CHARS_RE.test(id)) return 'Group id cannot contain control characters';
        return null;
    }

    /**
     * B3-GROUPS: validate a rule group, `{ id, name, enabled }`. Same
     * `{ valid, errors }` shape as validateRule; unknown fields are ignored.
     * Every message opens "Group" ("Group id…" for the id).
     */
    function validateGroup(group) {
        if (!isPlainObject(group)) {
            return { valid: false, errors: ['Group data is required'] };
        }
        const errors = [];

        const idProblem = groupIdProblem(group.id);
        if (idProblem) errors.push(idProblem);

        const nameMax = LIMITS.GROUP_NAME_MAX;
        if (typeof group.name !== 'string' || group.name.trim().length === 0) {
            errors.push('Group name is required');
        } else if (group.name.trim().length > nameMax) {
            errors.push(`Group name must be ${nameMax} characters or less`);
        } else if (CONTROL_CHARS_RE.test(group.name)) {
            errors.push('Group name cannot contain control characters');
        }

        if (typeof group.enabled !== 'boolean') {
            errors.push('Group "enabled" must be true or false');
        }

        return { valid: errors.length === 0, errors };
    }

    // ---- What version 3 of the file adds (docs/format/splicetap-3.md) --------

    const TEXT_OPS = ['equals', 'contains', 'starts', 'wildcard', 'regex'];
    const QUERY_OPS = ['equals', 'present', 'absent'];
    const HEADER_OPS = ['equals', 'contains', 'present', 'absent'];
    const GRAPHQL_TYPES = ['query', 'mutation', 'subscription'];
    const UNTIL_KINDS = ['next', 'reload', 'tab', 'day', 'time'];
    const FAULT_KINDS = ['offline', 'never', 'half', 'trickle'];
    const ANSWER_OPS = ['set', 'remove', 'rename', 'first', 'repeat', 'shuffle', 'emptyLists', 'null', 'type', 'negate'];
    const STEP_ENDS = ['stay', 'again', 'real', 'next'];
    const STEP_KINDS = ['calls', 'time', 'after'];
    const EXCEPTIONS_MAX = 10;
    const VARIANTS_MAX = 20;
    const OPS_MAX = 50;
    const REPEAT_MAX = 10000;
    const STREAM_ITEMS_MAX = 2000;
    const wholeNumber = (v, min, max) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

    function validateTextTest(test, label, errors) {
        if (!isPlainObject(test) || !TEXT_OPS.includes(test.op)) {
            errors.push(`${label} needs a way to compare: ${TEXT_OPS.join(', ')}`);
            return;
        }
        if (typeof test.value !== 'string' || test.value === '') errors.push(`${label} needs a value to compare with`);
        else if (test.value.length > LIMITS.URL_MAX) errors.push(`${label} is too long (max ${LIMITS.URL_MAX} characters)`);
        else if (test.op === 'regex') {
            const verdict = validateUrlPattern('/' + test.value + '/');
            if (!verdict.isValid) errors.push(`${label}: ${verdict.error}`);
        }
    }

    function validateParts(parts, label, errors) {
        if (!isPlainObject(parts) || (parts.host === undefined && parts.path === undefined && parts.query === undefined)) {
            errors.push(`${label} must name a host, a path or a query condition`);
            return;
        }
        if (parts.host !== undefined) validateTextTest(parts.host, `${label}: the host`, errors);
        if (parts.path !== undefined) {
            validateTextTest(parts.path, `${label}: the path`, errors);
            if (isPlainObject(parts.path) && (parts.path.op === 'equals' || parts.path.op === 'starts')
                && typeof parts.path.value === 'string' && parts.path.value !== '' && parts.path.value[0] !== '/') {
                errors.push(`${label}: the path starts with "/", like "/orders"`);
            }
        }
        if (parts.query !== undefined) {
            if (!Array.isArray(parts.query) || parts.query.length > 20) {
                errors.push(`${label}: the query must be a list of at most 20 conditions`);
            } else {
                parts.query.forEach((q, i) => {
                    const where = `${label}: query condition #${i + 1}`;
                    if (!isPlainObject(q) || typeof q.name !== 'string' || q.name === '') errors.push(`${where} needs a name`);
                    else if (!QUERY_OPS.includes(q.op)) errors.push(`${where} must be equals, present or absent`);
                    else if (q.op === 'equals' && typeof q.value !== 'string') errors.push(`${where} needs a value`);
                });
            }
        }
    }

    function validateMethodList(methods, label, errors) {
        if (!Array.isArray(methods) || methods.length === 0 || methods.length > METHODS.length
            || methods.some((m) => typeof m !== 'string' || !METHODS.includes(m.toUpperCase()))) {
            errors.push(`${label} must be a list of ${METHODS.filter((m) => m !== '*').join(', ')}`);
        }
    }

    /**
     * Feature 6. A rule Chrome itself applies (headers, query parameters, all
     * requests) can only carry what a network rule can say; the rest is
     * refused with the reason rather than applied more widely than written.
     */
    function validateExactMatch(match, type, allRequests, errors) {
        const network = type === 'headers' || type === 'queryparams' || allRequests;
        const layer = 'Chrome applies this kind of rule itself and';
        if (match.methods !== undefined) {
            validateMethodList(match.methods, 'HTTP methods', errors);
            if (type === 'requestBody' && Array.isArray(match.methods) && match.methods.some((m) => ['GET', 'HEAD'].includes(String(m).toUpperCase()))) {
                errors.push('HTTP methods for a request body rule cannot include GET or HEAD, because those requests carry no body');
            }
        }
        if (match.caseSensitive !== undefined && typeof match.caseSensitive !== 'boolean') errors.push('"caseSensitive" must be true or false');
        if (match.parts !== undefined) {
            validateParts(match.parts, 'Match', errors);
            if (network && isPlainObject(match.parts)) {
                const query = Array.isArray(match.parts.query) ? match.parts.query : [];
                if (query.some((q) => q && q.op === 'absent')) errors.push(`Match: ${layer} cannot check that a query name is absent. Remove that condition.`);
                for (const part of ['host', 'path']) {
                    if (match.parts[part] && match.parts[part].op === 'regex') errors.push(`Match: ${layer} cannot use a regex for the ${part} alone. Write the whole address as one /regex/ pattern, or use a wildcard.`);
                }
                if (query.length > 1) errors.push(`Match: ${layer} can check one query condition, not ${query.length}. Keep one.`);
                if (match.url !== undefined && match.url !== '*') errors.push(`Match: ${layer} cannot combine a URL pattern with host, path and query conditions. Set the pattern to "*", or remove the conditions.`);
            }
        }
        if (match.not !== undefined) {
            if (!Array.isArray(match.not) || match.not.length > EXCEPTIONS_MAX) {
                errors.push(`Exceptions must be a list of at most ${EXCEPTIONS_MAX}`);
            } else {
                if (network && match.not.length > 0) errors.push(`Exceptions: ${layer} cannot leave calls out. Remove the exceptions, or make the match itself narrower.`);
                match.not.forEach((not, i) => {
                    const label = `Exception #${i + 1}`;
                    if (!isPlainObject(not) || (not.url === undefined && not.parts === undefined)) {
                        errors.push(`${label} needs a URL pattern, or a host, path or query condition`);
                        return;
                    }
                    if (not.url !== undefined) {
                        const verdict = validateUrlPattern(not.url);
                        if (!verdict.isValid) errors.push(`${label}: ${verdict.error}`);
                    }
                    if (not.parts !== undefined) validateParts(not.parts, label, errors);
                    if (not.methods !== undefined) validateMethodList(not.methods, `${label}: the methods`, errors);
                });
            }
        }
        if (match.headerRules !== undefined) {
            if (!Array.isArray(match.headerRules) || match.headerRules.length > 20) {
                errors.push('Header conditions must be a list of at most 20');
            } else {
                match.headerRules.forEach((h, i) => {
                    const label = `Header condition #${i + 1}`;
                    const nameError = validateHeaderName(h && h.name, label);
                    if (nameError) errors.push(nameError);
                    else if (!HEADER_OPS.includes(h.op)) errors.push(`${label} must be ${HEADER_OPS.join(', ')}`);
                    else if ((h.op === 'equals' || h.op === 'contains') && typeof h.value !== 'string') errors.push(`${label} needs a value`);
                });
            }
        }
    }

    function validateGraphqlDetail(graphql, errors) {
        if (graphql.operationName !== undefined && (typeof graphql.operationName !== 'string' || graphql.operationName.trim() === '')) {
            errors.push('The GraphQL operation name must be text');
        }
        if (graphql.type !== undefined && !GRAPHQL_TYPES.includes(graphql.type)) errors.push(`The GraphQL type must be ${GRAPHQL_TYPES.join(', ')}`);
        if (graphql.hash !== undefined && (typeof graphql.hash !== 'string' || graphql.hash === '')) errors.push('The GraphQL persisted query hash must be text');
        if (graphql.variables !== undefined) {
            if (!Array.isArray(graphql.variables) || graphql.variables.length > 20) {
                errors.push('GraphQL variables must be a list of at most 20 conditions');
            } else {
                graphql.variables.forEach((v, i) => {
                    if (!isPlainObject(v) || typeof v.path !== 'string' || v.path === '' || typeof v.value !== 'string'
                        || !PAYLOAD_OPERATORS.includes(v.operator)) {
                        errors.push(`GraphQL variable #${i + 1} needs a path, "equals" or "contains", and a value`);
                    }
                });
            }
        }
    }

    /** Features 7, 8 and 19: `then`, `until`, `always`. */
    function validateLife(rule, type, allRequests, errors) {
        if (rule.then !== undefined) {
            if (rule.then !== 'continue') errors.push('"then" can only be "continue"');
            else if (type !== 'delay' && type !== 'redirect') {
                errors.push(`"Also use the next rule" is for delay and redirect rules. A ${type === 'mock' ? 'mock' : type} rule ends the search.`);
            } else if (allRequests) {
                errors.push('"Also use the next rule" is not available on rules that apply to all requests, because Chrome applies one of those per request');
            }
        }
        if (rule.always !== undefined && typeof rule.always !== 'boolean') errors.push('"always" must be true or false');
        if (rule.notes !== undefined && typeof rule.notes !== 'string') errors.push('"notes" must be text');
        if (rule.packId !== undefined && typeof rule.packId !== 'string') errors.push('"packId" must be text');
        if (rule.until !== undefined) {
            const until = isPlainObject(rule.until) ? rule.until : { kind: rule.until };
            if (!UNTIL_KINDS.includes(until.kind)) errors.push(`"until" must be one of ${UNTIL_KINDS.join(', ')}`);
            else if (until.kind === 'time' && !wholeNumber(until.minutes, 1, 10080)) errors.push('"until" a time needs minutes, 1 to 10080');
            else if (until.kind === 'next' && (type === 'headers' || type === 'queryparams' || allRequests)) {
                errors.push('"Next use only" needs a rule handled in the page, because Chrome does not say when it has applied one of its own');
            }
        }
    }

    // "orders[2].status", "[*].id", 'a["b.c"]', or "$first" (the first plain value).
    const PATH_RE = /^(?:\$first|(?:[^.[\]]+|\[(?:\d+|\*|"(?:[^"\\]|\\.)+")\])(?:\.[^.[\]]+|\[(?:\d+|\*|"(?:[^"\\]|\\.)+")\])*)$/;

    /** Features 9 to 16: what an answer can carry beside version 2's fields. */
    function validateAnswerExtras(r, prefix, errors) {
        const mode = r.mode || 'static';
        if (r.ops !== undefined) {
            if (!Array.isArray(r.ops) || r.ops.length > OPS_MAX) errors.push(`${prefix}Changes to the answer must be a list of at most ${OPS_MAX}`);
            else {
                if (mode !== 'patch') errors.push(`${prefix}Changes to the answer need a response in patch mode`);
                r.ops.forEach((op, i) => {
                    const label = `${prefix}Change #${i + 1}`;
                    if (!isPlainObject(op) || !ANSWER_OPS.includes(op.op)) { errors.push(`${label} must be one of ${ANSWER_OPS.join(', ')}`); return; }
                    if (op.op === 'emptyLists' && op.path === undefined) return;
                    if (typeof op.path !== 'string' || !PATH_RE.test(op.path)) errors.push(`${label} needs a path like "orders[2].status" or "orders[*].price"`);
                    if (op.op === 'set' && op.value === undefined) errors.push(`${label} needs a value`);
                    if (op.op === 'rename' && (typeof op.to !== 'string' || op.to === '')) errors.push(`${label} needs the new name`);
                    if ((op.op === 'first' || op.op === 'repeat') && !wholeNumber(op.n, 0, REPEAT_MAX)) errors.push(`${label} needs a number from 0 to ${REPEAT_MAX}`);
                });
            }
        }
        if (r.replace !== undefined) {
            if (mode !== 'patch') errors.push(`${prefix}Find and replace needs a response in patch mode`);
            if (!Array.isArray(r.replace) || r.replace.length > OPS_MAX) errors.push(`${prefix}Find and replace must be a list of at most ${OPS_MAX}`);
            else r.replace.forEach((x, i) => validateReplace(x, `${prefix}Find and replace #${i + 1}`, errors));
        }
        if (r.codeSees !== undefined && (r.codeSees !== 'answer' || mode !== 'code')) errors.push(`${prefix}"codeSees" can only be "answer", on a code response`);
        if (r.seed !== undefined && typeof r.seed !== 'string') errors.push(`${prefix}The seed must be text`);
        if (r.sent !== undefined && r.sent !== 'never' && r.sent !== 'lost') errors.push(`${prefix}"Did the server get it?" must be "never" or "lost"`);
        if (r.fault !== undefined) {
            const f = r.fault;
            if (!isPlainObject(f) || !FAULT_KINDS.includes(f.kind)) errors.push(`${prefix}The failure must be one of ${FAULT_KINDS.join(', ')}`);
            else {
                if (f.kind === 'trickle' && !wholeNumber(f.ms, 100, LIMITS.DELAY_MAX)) errors.push(`${prefix}Trickling needs a time from 100 to ${LIMITS.DELAY_MAX} ms`);
            }
        }
        if (r.file !== undefined) {
            const f = r.file;
            if (!isPlainObject(f) || typeof f.id !== 'string' || !/^[0-9a-f]{64}$/.test(f.id) || typeof f.name !== 'string' || f.name === '') {
                errors.push(`${prefix}The file is missing. Choose it again.`);
            } else if (typeof f.size === 'number' && f.size > LIMITS.FILE_MAX) {
                errors.push(`${prefix}The file is larger than ${Math.round(LIMITS.FILE_MAX / 1048576)} MB`);
            }
        }
        if (r.graphql !== undefined && (!isPlainObject(r.graphql) || (r.graphql.data === undefined && r.graphql.errors === undefined)
            || (r.graphql.errors !== undefined && !Array.isArray(r.graphql.errors)))) {
            errors.push(`${prefix}A GraphQL answer needs "data", or "errors" as a list, or both`);
        }
        if (r.stream !== undefined) {
            const st = r.stream;
            if (!isPlainObject(st) || !Array.isArray(st.items) || st.items.length === 0 || st.items.length > STREAM_ITEMS_MAX) {
                errors.push(`${prefix}The stream needs 1 to ${STREAM_ITEMS_MAX} messages`);
            } else {
                if (st.kind !== 'sse' && st.kind !== 'text') errors.push(`${prefix}The stream must be "sse" or "text"`);
                if (st.end !== undefined && !['close', 'break', 'open'].includes(st.end)) errors.push(`${prefix}The stream must end with close, break or open`);
                if (st.repeat !== undefined && !wholeNumber(st.repeat, 1, 1000)) errors.push(`${prefix}The stream can repeat 1 to 1000 times`);
                st.items.forEach((item, i) => {
                    if (!isPlainObject(item) || typeof item.data !== 'string') errors.push(`${prefix}Message #${i + 1} needs its text`);
                    else if (item.wait !== undefined && !wholeNumber(item.wait, 0, LIMITS.DELAY_MAX)) errors.push(`${prefix}Message #${i + 1}: the wait is 0 to ${LIMITS.DELAY_MAX} ms`);
                });
            }
        }
    }

    function validateReplace(x, label, errors) {
        if (!isPlainObject(x) || typeof x.find !== 'string' || x.find === '' || typeof x.with !== 'string') {
            errors.push(`${label} needs the text to find and the text to put there`);
        } else if (x.regex === true) {
            const verdict = validateUrlPattern('/' + x.find + '/');
            if (!verdict.isValid) errors.push(`${label}: ${verdict.error}`);
        }
    }

    /** Feature 9: several answers for one call, and which one comes. */
    function validateVariants(r, match, errors) {
        if (r.variants === undefined) {
            if (r.steps !== undefined) errors.push('Answers in order need more than one named answer');
            return;
        }
        if (!Array.isArray(r.variants) || r.variants.length === 0 || r.variants.length > VARIANTS_MAX) {
            errors.push(`A mock holds 1 to ${VARIANTS_MAX} named answers`);
            return;
        }
        const ids = new Set();
        r.variants.forEach((v, i) => {
            const label = `Answer #${i + 1}`;
            if (!isPlainObject(v) || typeof v.id !== 'string' || v.id === '' || typeof v.name !== 'string' || v.name.trim() === '') {
                errors.push(`${label} needs an id and a name`);
                return;
            }
            if (ids.has(v.id)) errors.push(`${label}: its id "${shownText(v.id)}" is used twice`);
            ids.add(v.id);
            const own = Object.assign({}, v);
            delete own.variants; delete own.steps; delete own.active;
            if (v.variants !== undefined || v.steps !== undefined) errors.push(`${label} cannot hold answers of its own`);
            const inner = validateRule({ name: 'answer', enabled: true, type: 'mock', match: { url: '*', method: '*' }, response: own });
            inner.errors.forEach((e) => errors.push(`Answer "${shownText(v.name)}": ${e}`));
        });
        if (r.active !== undefined && !ids.has(r.active)) errors.push('The answer in use is not one of the named answers');
        if (r.steps === undefined) return;
        const steps = r.steps;
        if (!isPlainObject(steps) || !Array.isArray(steps.list) || steps.list.length === 0 || steps.list.length > 100) {
            errors.push('Answers in order need a list of 1 to 100 steps');
            return;
        }
        if (isPlainObject(match) && match.callFilter !== undefined) {
            errors.push('A rule cannot count calls twice: it has answers in order and a call filter. Remove one of them.');
        }
        if (steps.end !== undefined && !STEP_ENDS.includes(steps.end)) errors.push(`At the end of the steps: ${STEP_ENDS.join(', ')}`);
        if (steps.keep !== undefined && typeof steps.keep !== 'boolean') errors.push('"Keep counting after reload" must be true or false');
        steps.list.forEach((step, i) => {
            const label = `Step #${i + 1}`;
            if (!isPlainObject(step) || !ids.has(step.variant)) { errors.push(`${label} names an answer that does not exist`); return; }
            const until = step.until;
            if (until === undefined) return;
            if (!isPlainObject(until) || !STEP_KINDS.includes(until.kind)) errors.push(`${label} moves on after calls, a time, or another call`);
            else if (until.kind === 'calls' && !wholeNumber(until.n, 1, LIMITS.CALL_FILTER_N_MAX)) errors.push(`${label}: 1 to ${LIMITS.CALL_FILTER_N_MAX} calls`);
            else if (until.kind === 'time' && !wholeNumber(until.ms, 1, 86400000)) errors.push(`${label}: the time is 1 ms to a day`);
            else if (until.kind === 'after') {
                const verdict = validateUrlPattern(until.url);
                if (!verdict.isValid) errors.push(`${label}: ${verdict.error}`);
                if (until.method !== undefined && !METHODS.includes(String(until.method).toUpperCase())) errors.push(`${label}: unknown method`);
            }
        });
    }

    /** Feature 30: sending a call elsewhere through SpliceTap, and find and replace in the address. */
    function validateRedirectExtras(redirect, allRequests, match, errors) {
        const pattern = isPlainObject(match) ? match.url : undefined;
        if (redirect.replace !== undefined) {
            if (!Array.isArray(redirect.replace) || redirect.replace.length === 0 || redirect.replace.length > 10) {
                errors.push('Find and replace in the address needs 1 to 10 pairs');
            } else {
                redirect.replace.forEach((x, i) => validateReplace(x, `Find and replace in the address #${i + 1}`, errors));
                if (allRequests && redirect.replace.length > 1) errors.push('A rule that applies to all requests can find and replace one text in the address, because Chrome rewrites it in one step');
                else if (allRequests && isPlainObject(redirect.replace[0]) && typeof pattern === 'string') {
                    const find = String(redirect.replace[0].find || '');
                    if (redirect.replace[0].regex === true || isRegexPattern(pattern) || find.includes('*')
                        || (pattern !== '*' && !pattern.toLowerCase().includes(find.toLowerCase()))
                        || (pattern[0] === '/' && pattern.includes('*'))) {
                        errors.push('For a rule that applies to all requests, the text to find must be plain text that is part of the URL pattern, like the pattern "https://cdn.shop.in/*" with "cdn.shop.in"');
                    }
                }
            }
        }
        if (redirect.via === undefined) return;
        if (redirect.via !== 'splicetap') errors.push('"via" can only be "splicetap"');
        // The page gets answers no other site could read, so it must be named.
        if (!isPlainObject(match) || !Array.isArray(match.pageDomains) || match.pageDomains.length === 0) errors.push('Page domains: name the sites that may use your own server, or any page you open could read what it answers');
        if (allRequests) errors.push('Calls sent through SpliceTap are fetch and XHR calls only. Untick "all requests".');
        if (typeof redirect.destination !== 'string' || !/^https?:\/\/[^/?#\\]+\/?$/i.test(redirect.destination)) {
            errors.push('Your server must be an address without a path, like http://localhost:3000');
        }
        for (const field of ['stripPath', 'addPath']) {
            if (redirect[field] !== undefined && (typeof redirect[field] !== 'string' || (redirect[field] !== '' && redirect[field][0] !== '/'))) {
                errors.push(`"${field}" must be a path starting with "/"`);
            }
        }
    }

    /** Feature 15: what a socket rule does. */
    function validateSocket(socket, errors) {
        if (!isPlainObject(socket) || !['refuse', 'script', 'change'].includes(socket.do)) {
            errors.push('A live connection rule must refuse, play a script or change messages');
            return;
        }
        if (socket.do === 'script') {
            if (!Array.isArray(socket.items) || socket.items.length === 0 || socket.items.length > STREAM_ITEMS_MAX) {
                errors.push(`The connection's script needs 1 to ${STREAM_ITEMS_MAX} lines`);
                return;
            }
            socket.items.forEach((item, i) => {
                const label = `Line #${i + 1}`;
                if (!isPlainObject(item) || (typeof item.send !== 'string' && item.close === undefined)) errors.push(`${label} sends a message or closes the connection`);
                else if (item.close !== undefined && item.close !== 1000 && !wholeNumber(item.close, 1001, 4999)) errors.push(`${label}: close with 1000 to 4999`);
                if (item && item.wait !== undefined && !wholeNumber(item.wait, 0, LIMITS.DELAY_MAX)) errors.push(`${label}: the wait is 0 to ${LIMITS.DELAY_MAX} ms`);
                if (item && item.when !== undefined && typeof item.when !== 'string') errors.push(`${label}: "when" must be text`);
            });
            if (socket.repeat !== undefined && !wholeNumber(socket.repeat, 1, 1000)) errors.push('The script can repeat 1 to 1000 times');
        } else if (socket.do === 'change') {
            if (socket.from !== 'page' && socket.from !== 'server') errors.push('Say whose messages change: the page\'s or the server\'s');
            if (socket.drop === undefined && socket.find === undefined && !socket.delay) errors.push('Say what happens to the messages: drop, change or delay');
            if (socket.delay !== undefined && !wholeNumber(socket.delay, 0, LIMITS.DELAY_MAX)) errors.push(`The delay is 0 to ${LIMITS.DELAY_MAX} ms`);
            for (const field of ['drop', 'find', 'with']) {
                if (socket[field] !== undefined && typeof socket[field] !== 'string') errors.push(`"${field}" must be text`);
            }
        }
    }

    /**
     * Validate a complete rule. Returns { valid, errors }, where errors are
     * human-readable sentences suitable for showing to the person saving it.
     *
     * Synchronous and dependency-free on purpose, so the editors can run it
     * on every save for immediate feedback. Checks that need Chrome itself —
     * whether declarativeNetRequest accepts a regex — live in the background.
     */
    function validateRule(rule) {
        if (!isPlainObject(rule)) {
            return { valid: false, errors: ['Rule data is required'] };
        }
        // Identity (`id`) is deliberately not checked: it is not content, the
        // editors validate before one exists, and the background assigns one
        // to any rule that arrives without it.
        const errors = [];

        if (typeof rule.name !== 'string' || rule.name.trim().length === 0) {
            errors.push('Rule name is required');
        } else if (rule.name.length > LIMITS.NAME_MAX) {
            errors.push(`Rule name must be ${LIMITS.NAME_MAX} characters or less`);
        }

        // PER-25: `enabled: "false"` is truthy, so the interceptor ran the rule
        // while the UI, which compares strictly, showed it as off.
        if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
            errors.push('"enabled" must be true or false');
        }

        // B3-GROUPS: optional on every type. Absent means ungrouped; null is
        // refused (the editor omits the field to ungroup), and whether the id
        // names a group that exists is not decided here — an unknown id is
        // simply treated as ungrouped.
        if (rule.groupId !== undefined) {
            const problem = groupIdProblem(rule.groupId);
            if (problem) errors.push(problem);
        }

        const type = rule.type || 'mock';
        if (!RULE_TYPES.includes(type)) {
            errors.push(`Unknown rule type: ${type}`);
        }

        // F1: `appliesTo` belongs to redirect and block rules only. Any other
        // type with the field is refused rather than ignored, so a rule that
        // claims to reach every resource type never silently reaches none.
        if (rule.appliesTo !== undefined) {
            if (type !== 'redirect' && type !== 'block') {
                errors.push(`"appliesTo" is only for redirect and block rules, not ${type} rules`);
            } else if (!APPLIES_TO.includes(rule.appliesTo)) {
                errors.push('"appliesTo" must be "page" or "all"');
            }
        }
        const allRequests = (type === 'redirect' || type === 'block') && rule.appliesTo === 'all';

        const match = rule.match;
        if (!isPlainObject(match) || !match.url) {
            errors.push('URL pattern is required');
        } else {
            const url = validateUrlPattern(match.url);
            if (!url.isValid) errors.push(`Invalid URL pattern: ${url.error}`);
        }

        if (!isPlainObject(match) || !match.method) {
            errors.push('HTTP method is required');
        } else if (!METHODS.includes(String(match.method).toUpperCase())) {
            errors.push(`HTTP method must be one of ${METHODS.join(', ')}`);
        } else if (type === 'requestBody' && ['GET', 'HEAD'].includes(String(match.method).toUpperCase())) {
            // F3: a GET or HEAD request has no body to change. Opens with
            // "HTTP method" so it lands on the method field, not the body.
            errors.push('HTTP method for a request body rule cannot be GET or HEAD, because those requests carry no body. Use POST, PUT, PATCH, DELETE or Any (*).');
        }

        if (isPlainObject(match)) {
            validateHeaderMap(match.headers, 'Match request headers', errors);
            validateExactMatch(match, type, allRequests, errors); // Feature 6
            if (isPlainObject(match.graphql) && (match.graphql.type || match.graphql.hash || match.graphql.variables)) {
                validateGraphqlDetail(match.graphql, errors); // Feature 12
            } else if (match.graphql !== undefined && match.graphql !== null) {
                if (!isPlainObject(match.graphql) || typeof match.graphql.operationName !== 'string'
                    || match.graphql.operationName.trim() === '') {
                    errors.push('A GraphQL condition needs an operationName');
                } else {
                    // PER-23: GET too — persisted-query clients send
                    // ?operationName= in the URL and no body at all.
                    const method = String(match.method || '').toUpperCase();
                    if (method !== 'POST' && method !== 'GET' && method !== '*') {
                        errors.push('GraphQL operation matching requires method POST, GET or Any (*)');
                    }
                }
            }

            // B2-F7: targeting filters. An unknown type already has its own
            // error, so the per-type refusals below wait for a known one.
            if (match.pageDomains !== undefined) {
                errors.push(...validatePageDomains(match.pageDomains).errors);
            }
            if (match.resourceTypes !== undefined && RULE_TYPES.includes(type)) {
                if (type === 'headers' || type === 'queryparams' || allRequests) {
                    errors.push(...validateResourceTypes(match.resourceTypes).errors);
                } else if (type === 'block' || type === 'redirect') {
                    errors.push(`Resource types need "all requests" on a ${type} rule — without it the rule only acts on fetch and XHR calls in the page. Tick "all requests", or remove the list.`);
                } else {
                    errors.push(`Resource types only apply to block and redirect rules that apply to all requests, and to headers and query-parameter rules, not to ${type} rules`);
                }
            }
            if (match.payload !== undefined && RULE_TYPES.includes(type)) {
                if (allRequests) {
                    errors.push('Payload filter is not available on rules that apply to all requests, because only fetch and XHR bodies can be read. Untick "all requests", or remove the filter.');
                } else if (type === 'headers' || type === 'queryparams') {
                    errors.push(`Payload filter only works on rules handled in the page (mock, block, delay, redirect and request body rules), not on ${type} rules, because the browser applies those before the body can be read`);
                } else {
                    errors.push(...validatePayload(match.payload).errors);
                }
            }
            // B2-PER-66: calls are counted by the page's interceptor, so the
            // filter has the same reach as the payload filter.
            if (match.callFilter !== undefined && RULE_TYPES.includes(type)) {
                if (allRequests) {
                    errors.push('Call filter is not available on rules that apply to all requests, because calls are only counted in the page. Untick "all requests", or remove the filter.');
                } else if (type === 'headers' || type === 'queryparams') {
                    errors.push(`Call filter only works on rules handled in the page (mock, block, delay, redirect and request body rules), not on ${type} rules, because the browser applies those without counting calls`);
                } else {
                    errors.push(...validateCallFilter(match.callFilter).errors);
                }
            }
        }

        validateLife(rule, type, allRequests, errors); // Features 7 and 8

        if (type === 'mock') {
            const r = rule.response;
            if (!isPlainObject(r)) {
                errors.push('Response configuration is required');
            } else {
                validateAnswerExtras(r, '', errors); // Features 9 to 16
                validateVariants(r, match, errors);
                const mode = r.mode || 'static';
                if (!RESPONSE_MODES.includes(mode)) {
                    errors.push(`Response mode must be "static", "patch" or "code", not "${mode}"`);
                }
                // Patch mode keeps the real response's status, and a code
                // response defaults to 200 unless the code returns one (F4), so
                // the field is optional in both; static mode is what it is
                // used for.
                if ((mode !== 'patch' && mode !== 'code') || r.statusCode !== undefined) {
                    const status = validateStatusCode(r.statusCode);
                    if (!status.isValid) errors.push(`Invalid status code: ${status.error}`);
                }
                validateHeaderMap(r.headers, 'Response headers', errors);
                if (r.delay !== undefined) validateDelay(r.delay, LIMITS.DELAY_MIN, LIMITS.DELAY_MAX, errors);
                if (mode === 'patch' && r.patch !== undefined && !isPlainObject(r.patch)) {
                    errors.push('A response patch must be a JSON object');
                }
                // B2-F8: patch mode keeps the real response's status unless
                // the rule overrides it. Opens "Patch status" (and avoids the
                // words "status code") so it lands on its own field.
                if (r.patchStatus !== undefined && RESPONSE_MODES.includes(mode)) {
                    if (mode !== 'patch') {
                        errors.push(`Patch status only applies to a response in patch mode, not ${mode} mode. Remove it, or switch the response to "patch".`);
                    } else if (typeof r.patchStatus !== 'number' || !Number.isInteger(r.patchStatus)
                        || r.patchStatus < STATUS_MIN || r.patchStatus > LIMITS.STATUS_MAX) {
                        errors.push(`Patch status must be a whole number between ${STATUS_MIN} and ${LIMITS.STATUS_MAX}, like 503 — or leave it empty to keep the real response's status`);
                    }
                }
                // F4: the code is the response, so it is the one thing code
                // mode needs. The schema cannot compile it — extension pages
                // forbid eval — so only its presence and size are checked here.
                if (mode === 'code') {
                    if (typeof r.code !== 'string' || r.code.length === 0) {
                        errors.push(`Code response needs code: 1 to ${LIMITS.CODE_MAX} characters of JavaScript, written as the body of an async function.`);
                    } else if (r.code.length > LIMITS.CODE_MAX) {
                        errors.push(`Code response is too long (max ${LIMITS.CODE_MAX} characters).`);
                    }
                }
                if (r.body !== undefined && exceedsDepth(r.body, JSON_DEPTH_MAX)) {
                    errors.push(`The response body is nested more than ${JSON_DEPTH_MAX} levels deep, which cannot be stored reliably. Flatten it.`);
                }
                if (r.bodyText !== undefined) { // RD-2
                    const textError = bodyTextError(r.bodyText, r.body);
                    if (textError) errors.push(textError);
                }
                if (r.patch !== undefined && exceedsDepth(r.patch, JSON_DEPTH_MAX)) {
                    errors.push(`The response patch is nested more than ${JSON_DEPTH_MAX} levels deep, which cannot be stored reliably. Flatten it.`);
                }
            }
        } else if (type === 'delay') {
            validateDelay(rule.delayMs, LIMITS.DELAY_MS_MIN, LIMITS.DELAY_MS_MAX, errors);
        } else if (type === 'redirect') {
            const destination = rule.redirect && rule.redirect.destination;
            const replaces = isPlainObject(rule.redirect) && rule.redirect.replace !== undefined;
            const destinationError = replaces && destination === undefined ? null : validateRedirectDestination(destination);
            if (destinationError) errors.push(destinationError);
            if (isPlainObject(rule.redirect)) validateRedirectExtras(rule.redirect, allRequests, match, errors); // Feature 30
            // F1: a root-relative destination means "this page's origin",
            // which declarativeNetRequest cannot express for a script, image
            // or navigation. (An invalid destination already has its error.)
            if (allRequests && !destinationError && !replaces && !/^https?:\/\//i.test(destination)) {
                errors.push('Use a full URL (https://…) to redirect scripts, images and pages, or untick "all requests".');
            }
            // PER-22: $1-$9 only mean something when the URL pattern is a
            // /regex/ with capture groups. A wildcard has none, so the page
            // was sent to the literal text "$1" (or every path collapsed to
            // one URL), with no warning. Stated at save time instead.
            if (typeof destination === 'string' && /\$[1-9]/.test(destination)
                && isPlainObject(match) && typeof match.url === 'string' && match.url !== ''
                && !isRegexPattern(match.url)) {
                errors.push('The redirect destination uses $1-$9, which only work with a /regex/ URL pattern. Wildcards (*) don\'t capture, so the page would be sent to the literal text "$1". Use a pattern like /\\/api\\/(.*)/, or remove the $ placeholders.');
            }
        } else if (type === 'headers') {
            if (rule.headersMod === undefined || rule.headersMod === null) {
                errors.push('At least one request or response header operation is required');
            } else {
                errors.push(...validateHeadersMod(rule.headersMod, isPlainObject(match) ? match.url : undefined).errors);
            }
        } else if (type === 'queryparams') {
            errors.push(...validateQueryParams(rule.queryParams || {}).errors);
        } else if (type === 'requestBody') {
            validateRequestBody(rule.requestBody, errors);
        } else if (type === 'socket') {
            validateSocket(rule.socket, errors); // Feature 15
        }

        // F4: only a mock rule can run code. Any other type that names the
        // mode is refused rather than ignored, so a rule that looks like it
        // runs code never quietly runs nothing.
        if (type !== 'mock' && isPlainObject(rule.response) && rule.response.mode === 'code') {
            errors.push(`Code response is only available on mock rules, not ${type} rules`);
        }
        // B2-F8: likewise a status override, which belongs to a mock rule's
        // patch-mode response.
        if (type !== 'mock' && isPlainObject(rule.response) && rule.response.patchStatus !== undefined) {
            errors.push(`Patch status is only available on mock rules in patch mode, not ${type} rules`);
        }

        // headers/queryparams are applied by declarativeNetRequest, which
        // cannot express header or GraphQL conditions. Redirect is
        // interceptor-handled, but XHR must choose the target in open(),
        // before request headers exist — so the same rule would redirect a
        // fetch and skip the identical XHR (CQ-4). Enforced here, where every
        // write passes, rather than only in the options form.
        // F1: a redirect/block that applies to all requests is DNR-backed too
        // (for the non-fetch/XHR types), so it has the same two limits.
        const dnrBacked = type === 'headers' || type === 'queryparams';
        if ((dnrBacked || type === 'redirect' || allRequests) && isPlainObject(match)) {
            const hasHeaders = isPlainObject(match.headers) && Object.keys(match.headers).length > 0;
            const hasGraphql = isPlainObject(match.graphql)
                && (match.graphql.operationName || match.graphql.type || match.graphql.hash || match.graphql.variables);
            const hasHeaderRules = Array.isArray(match.headerRules) && match.headerRules.length > 0;
            if (hasHeaders || hasGraphql || hasHeaderRules) {
                if (dnrBacked) {
                    errors.push('Header/GraphQL match conditions are not supported for this rule type');
                } else if (type === 'redirect') {
                    errors.push('Redirect rules cannot use header or GraphQL match conditions, because the redirect target must be chosen before request headers exist');
                } else {
                    // Compiled without the condition, the rule would block every
                    // request to the URL, not only the ones the condition names.
                    errors.push('Rules that apply to all requests cannot use header or GraphQL match conditions, because only fetch and XHR requests can be checked against them. Untick "all requests", or remove the condition.');
                }
            }
        }

        // RB-2: declarativeNetRequest refuses a non-ASCII urlFilter or
        // regexFilter (with the same whole-batch consequence as above). A
        // wildcard or substring pattern is compiled in the URL parser's form
        // (src/matcher.js canonicalPattern: São is S%C3%A3o), so it is ASCII
        // whatever it was typed as. A /regex/ is passed on as written, so one
        // that spells non-ASCII text is refused here, and an in-page rule's is
        // warned about: it is run against that encoded form, where such text
        // never occurs.
        const warnings = [];
        const pattern = isPlainObject(match) && typeof match.url === 'string' ? match.url : null;
        const literalNonAscii = pattern !== null && isRegexPattern(pattern) && /[^\x00-\x7f]/.test(pattern.slice(1, -1));
        if (literalNonAscii) {
            const advice = nonAsciiRegexAdvice(pattern);
            if (dnrBacked || allRequests) {
                errors.push((dnrBacked
                    ? 'URL patterns for header and query-parameter rules can only contain plain ASCII characters as a /regex/: '
                    : 'URL patterns for rules that apply to all requests can only contain plain ASCII characters as a /regex/: ') + advice);
            } else {
                warnings.push('URL pattern: this /regex/ spells non-ASCII text, which a URL never contains as typed: ' + advice);
            }
        }

        // RB-1: Chrome matches a network rule against the absolute URL, so a
        // regex anchored at the path (^\/api) never matches there, though the
        // page, which also tries a same-site call's relative URL, would. A
        // header or query-parameter rule would then do nothing at all, so it
        // is refused with the fix; a rule for all requests still works on the
        // page's own relative fetch/XHR calls, so it is warned about.
        if ((dnrBacked || allRequests) && pattern !== null) {
            const matcher = getMatcher();
            if (matcher && typeof matcher.regexAnchoredAtPath === 'function' && matcher.regexAnchoredAtPath(pattern)) {
                const fix = 'Remove the ^, or start the pattern with ^https?:\\/\\/[^\\/]+\\/ to allow any host.';
                if (dnrBacked) {
                    errors.push('URL pattern: Chrome matches header and query-parameter rules against the full URL (https://…), '
                        + 'so a regular expression starting with ^/ never matches. ' + fix);
                } else {
                    warnings.push('URL pattern: Chrome matches pages, scripts and images against the full URL (https://…), '
                        + 'so a regular expression starting with ^/ only ever matches fetch and XHR calls the page writes as a relative URL. ' + fix);
                }
            }
        }

        // RB-2: `warnings` only when there are some: they do not make a rule
        // invalid, and the editor holds the Save once to show them.
        const verdict = { valid: errors.length === 0, errors };
        if (warnings.length > 0) verdict.warnings = warnings;
        return verdict;
    }

    // RB-2: what to do about a /regex/ that spells non-ASCII text, with its
    // first such character as the example.
    function nonAsciiRegexAdvice(pattern) {
        const found = /[^\x00-\x7f]/u.exec(pattern.slice(1, -1));
        const ch = found ? found[0] : 'é';
        const matcher = getMatcher();
        const encoded = matcher && typeof matcher.canonicalUrlText === 'function' ? matcher.canonicalUrlText(ch) : encodeURIComponent(ch);
        return `requests are matched as the browser sends them, where "${ch}" is ${encoded}. `
            + 'Write that encoded form in the regex, or use a wildcard pattern (*' + ch + '*), which SpliceTap encodes for you.';
    }

    const api = {
        validateRule,
        validateGroup,
        validateUrlPattern,
        validateStatusCode,
        validateHeadersMod,
        validateQueryParams,
        validateRedirectDestination,
        validatePageDomains,
        validateResourceTypes,
        validatePayload,
        validateCallFilter,
        isRegexPattern,
        patternNamesHost,
        RULE_TYPES,
        APPLIES_TO,
        RESOURCE_TYPES,
        PAYLOAD_OPERATORS,
        CALL_FILTER_MODES,
        METHODS,
        FORBIDDEN_HEADER_NAMES,
        // The limits this validator enforces: the shared ones, with the
        // status floor (PER-52) and the nesting cap (PER-30) applied.
        LIMITS: Object.assign({}, LIMITS, { STATUS_MIN, JSON_DEPTH_MAX })
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapRuleSchema = api;
})(typeof window !== 'undefined' ? window : globalThis);
