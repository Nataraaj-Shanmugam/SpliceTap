/**
 * SpliceTap Rule Schema
 * The one definition of what a valid rule is (UMD).
 * Loads as: (a) a plain script in an extension page, (b) a content script,
 * (c) a CommonJS module under Jest, (d) via ESM side-effect import.
 *
 * Why this exists. Three places decided whether a rule was valid — the
 * background's save boundary, the options editor and the in-page overlay —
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
        DELAY_MIN: 0, DELAY_MAX: 30000, DELAY_MS_MIN: 1, DELAY_MS_MAX: 30000,
        CODE_MAX: 20000,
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
    const RULE_TYPES = ['mock', 'block', 'delay', 'redirect', 'headers', 'queryparams', 'requestBody'];

    // What the editors offer. Also the set declarativeNetRequest accepts as a
    // requestMethods value (lowercased), so a headers/queryparams rule with
    // any other method would be rejected by Chrome — and take its batch down.
    const METHODS = ['*', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

    // F4: 'code' answers with the result of the rule's own async function.
    const RESPONSE_MODES = ['static', 'patch', 'code'];

    // P6-1: what a code response's function receives — the request (the
    // default, also when the field is absent), or the request and the real
    // response, which the interceptor fetches first.
    const CODE_INPUTS = ['request', 'response'];

    /** A stored value as a message names it: a string quoted (and shortened), anything else by its kind. */
    function describeValue(value) {
        if (typeof value === 'string') return `"${value.length > 40 ? value.slice(0, 40) + '…' : value}"`;
        if (value === null) return 'null';
        if (Array.isArray(value)) return 'a list';
        if (typeof value === 'object') return 'an object';
        return String(value);
    }

    // F3: how a requestBody rule changes the body. Unlike a mock response,
    // there is no default mode — the rule has to say what it does.
    const REQUEST_BODY_MODES = ['static', 'patch'];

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

    // P6-5: what match.url is compared with (urlKey) and how (urlOperator).
    // Absent means 'url' and 'auto': the pattern's kind read from its syntax,
    // as before. With an explicit operator the pattern is taken literally.
    const URL_KEYS = ['url', 'host', 'path'];
    const URL_OPERATORS = ['auto', 'equals', 'contains', 'wildcard', 'regex'];

    // P6-7: what a redirect does. 'url' (also when absent) sends the request
    // to `redirect.destination`; 'replace' rewrites part of its own URL.
    const REDIRECT_MODES = ['url', 'replace'];
    // P6-7: a regex `from` of a Replace rule for all requests: Chrome's
    // regexSubstitution has \1-\9, and three go around `from`
    // (service_worker/dnr.js buildReplaceRule).
    const REPLACE_GROUPS_MAX = 6;
    // Lookarounds and backreferences: JavaScript has them, Chrome's RE2 does not.
    const NOT_RE2_RE = /\(\?(?:=|!|<=|<!)|\\[1-9]|\\k</;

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
     * P6-5: the regex body a URL condition runs, or null when it is not a
     * regex: a /regex/ under 'auto' (the default), or the pattern itself
     * under 'regex'.
     */
    function conditionRegexBody(match) {
        if (!isPlainObject(match) || typeof match.url !== 'string' || match.url === '') return null;
        const operator = match.urlOperator === undefined ? 'auto' : match.urlOperator;
        if (operator === 'regex') return match.url;
        if (operator === 'auto' && isRegexPattern(match.url)) return match.url.slice(1, -1);
        return null;
    }

    // RD-10: the engine's message for a regex, without its repeated prefix
    // and the compiled source it quotes (with flags the user never typed).
    function regexSyntaxReason(error, body, flags) {
        const engine = String(error.message);
        const echoed = `Invalid regular expression: /${body}/${flags}: `;
        return engine.startsWith(echoed)
            ? engine.slice(echoed.length)
            : engine.replace(/^Invalid regular expression:\s*/, '').replace(/^\/.*\/[a-z]*:\s*/s, '');
    }

    /**
     * P6-5: a pattern under an explicit URL key or operator, or with
     * case-sensitive matching. Taken literally for its operator: a regex
     * has no slashes around it, and '*' is text for equals and contains.
     */
    function validateKeyedPattern(pattern, key, operator, caseSensitive) {
        const regex = operator === 'regex' || (operator === 'auto' && isRegexPattern(pattern));
        if (regex) {
            const body = operator === 'regex' ? pattern : pattern.slice(1, -1);
            const shown = operator === 'regex' ? `"${body}"` : pattern;
            if (body.length === 0) return { isValid: false, error: 'Regex pattern cannot be empty' };
            const flags = caseSensitive ? '' : 'i';
            try {
                new RegExp(body, flags);
            } catch (error) {
                return { isValid: false, error: `Invalid regex ${shown}: ${regexSyntaxReason(error, body, flags)}` };
            }
            const matcher = getMatcher();
            if (matcher && matcher.isCatastrophicRegex && matcher.isCatastrophicRegex(body)) {
                return {
                    isValid: false,
                    error: 'This regex can backtrack catastrophically and would freeze the page. Simplify it — nested or ambiguous repetition like (a|a)+ is the usual cause.'
                };
            }
            return { isValid: true, kind: 'regex' };
        }
        if (operator === 'auto' && pattern === '/') {
            return { isValid: false, error: 'Pattern cannot be a lone "/"' }; // Q-10
        }
        if (key === 'host') {
            if (/[/?#@\\]/.test(pattern)) {
                return { isValid: false, error: `A host never contains "/", "?", "#" or "@", so "${shownText(pattern)}" can never match. Enter just the host name, like api.example.com, or choose Match URL.` };
            }
            if (!pattern.startsWith('[') && pattern.includes(':')) {
                return { isValid: false, error: `The host is compared without its port, so "${shownText(pattern)}" can never match. Remove the ":" and what follows, or choose Match URL to include the port.` };
            }
        }
        if (key === 'path' && /[?#]/.test(pattern)) {
            return { isValid: false, error: `A path never contains "?" or "#" (the query string and fragment are not part of it), so "${shownText(pattern)}" can never match. Remove them, or choose Match URL to include the query.` };
        }
        const resolved = operator === 'auto' ? (pattern.includes('*') ? 'wildcard' : 'substring') : operator;
        return { isValid: true, kind: resolved };
    }

    /**
     * Validate a URL pattern. The /regex/ form is recognised FIRST — before
     * looking for '*' — because a regex may itself contain '*'. The matcher
     * has made that distinction since Q-3; this validator did not, and waved
     * regexes containing '*' through as wildcards.
     *
     * P6-5: `condition` ({ key, operator, caseSensitive }, each optional)
     * judges the pattern as the rule's urlKey, urlOperator and
     * caseSensitive say. Without it, or with the defaults, as before.
     */
    function validateUrlPattern(pattern, condition) {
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

        const key = condition && condition.key !== undefined ? condition.key : 'url';
        const operator = condition && condition.operator !== undefined ? condition.operator : 'auto';
        const caseSensitive = !!(condition && condition.caseSensitive === true);
        if (key !== 'url' || operator !== 'auto' || caseSensitive) {
            // PER-49's flag hint is for the /regex/ form, which only 'auto' reads.
            if (operator === 'auto') {
                const flaggedAuto = REGEX_FLAGGED_RE.exec(pattern);
                if (flaggedAuto && REGEX_SYNTAX_RE.test(flaggedAuto[1])) {
                    return {
                        isValid: false,
                        error: `Regex flags aren't supported — use the Case sensitive option instead. Remove "${flaggedAuto[2]}" after the closing slash (/${flaggedAuto[1]}/).`
                    };
                }
            }
            return validateKeyedPattern(pattern, key, operator, caseSensitive);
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
        if (mode === undefined) {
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
        // P6-5: how match.url is compared. A field with a bad value is
        // refused, and the pattern is then judged as the defaults read it.
        let condition;
        if (isPlainObject(match)) {
            const keyOk = match.urlKey === undefined || URL_KEYS.includes(match.urlKey);
            const operatorOk = match.urlOperator === undefined || URL_OPERATORS.includes(match.urlOperator);
            const caseOk = match.caseSensitive === undefined || typeof match.caseSensitive === 'boolean';
            if (!keyOk) errors.push(`URL key must be "url", "host" or "path", not ${describeValue(match.urlKey)}`);
            if (!operatorOk) {
                errors.push(`URL operator must be "auto", "equals", "contains", "wildcard" or "regex", not ${describeValue(match.urlOperator)}`);
            }
            if (!caseOk) errors.push('Case sensitive ("caseSensitive") must be true or false');
            if (keyOk && operatorOk && caseOk) {
                condition = { key: match.urlKey, operator: match.urlOperator, caseSensitive: match.caseSensitive };
            }
        }
        if (!isPlainObject(match) || !match.url) {
            errors.push('URL pattern is required');
        } else {
            const url = validateUrlPattern(match.url, condition);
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
            if (match.graphql !== undefined && match.graphql !== null) {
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

        if (type === 'mock') {
            const r = rule.response;
            if (!isPlainObject(r)) {
                errors.push('Response configuration is required');
            } else {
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
                // P6-1: opens "Code input" so the editor puts it on its own
                // control. Refused rather than ignored, so a rule that looks
                // like it reads the real response never quietly does not.
                if (r.codeInput !== undefined && RESPONSE_MODES.includes(mode)) {
                    if (!CODE_INPUTS.includes(r.codeInput)) {
                        errors.push(`Code input must be "request" (the code receives the request) or "response" (the request and the real response), not ${describeValue(r.codeInput)}`);
                    } else if (mode !== 'code') {
                        errors.push(`Code input only applies to a response in code mode, not ${mode} mode. Remove it, or switch the response to "code".`);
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
        } else if (type === 'redirect' && isPlainObject(rule.redirect) && rule.redirect.mode !== undefined
            && rule.redirect.mode !== 'url') {
            // P6-7: Replace String, or an unknown mode.
            if (rule.redirect.mode === 'replace') {
                validateReplace(rule, match, allRequests, errors);
            } else {
                errors.push(`Redirect mode must be "url" (send the request to a destination) or "replace" (replace part of its URL), not ${describeValue(rule.redirect.mode)}`);
            }
        } else if (type === 'redirect') {
            // P6-7: replace settings belong to a Replace redirect.
            if (isPlainObject(rule.redirect) && rule.redirect.replace !== undefined) {
                errors.push('Replace settings (redirect.replace) only apply to a redirect in "replace" mode. Remove them, or set redirect.mode to "replace".');
            }
            const destination = rule.redirect && rule.redirect.destination;
            const destinationError = validateRedirectDestination(destination);
            if (destinationError) errors.push(destinationError);
            // F1: a root-relative destination means "this page's origin",
            // which declarativeNetRequest cannot express for a script, image
            // or navigation. (An invalid destination already has its error.)
            if (allRequests && !destinationError && !/^https?:\/\//i.test(destination)) {
                errors.push('Use a full URL (https://…) to redirect scripts, images and pages, or untick "all requests".');
            }
            // PER-22: $1-$9 only mean something when the URL pattern is a
            // /regex/ with capture groups. A wildcard has none, so the page
            // was sent to the literal text "$1" (or every path collapsed to
            // one URL), with no warning. Stated at save time instead.
            // P6-5: or under the Regex operator, on the URL, host or path.
            if (typeof destination === 'string' && /\$[1-9]/.test(destination)
                && isPlainObject(match) && typeof match.url === 'string' && match.url !== ''
                && conditionRegexBody(match) === null) {
                errors.push('The redirect destination uses $1-$9, which only work with a /regex/ URL pattern (or the Regex operator). Wildcards (*) don\'t capture, so the page would be sent to the literal text "$1". Use a pattern like /\\/api\\/(.*)/, or remove the $ placeholders.');
            }
        } else if (type === 'headers') {
            if (rule.headersMod === undefined || rule.headersMod === null) {
                errors.push('At least one request or response header operation is required');
            } else {
                errors.push(...validateHeadersMod(rule.headersMod, isPlainObject(match) ? hostNamingPattern(match) : undefined).errors);
            }
        } else if (type === 'queryparams') {
            errors.push(...validateQueryParams(rule.queryParams || {}).errors);
        } else if (type === 'requestBody') {
            validateRequestBody(rule.requestBody, errors);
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
        // P6-1: and what code receives, which belongs to a code response.
        if (type !== 'mock' && isPlainObject(rule.response) && rule.response.codeInput !== undefined) {
            errors.push(`Code input is only available on mock rules with a code response, not ${type} rules`);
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
            const hasGraphql = isPlainObject(match.graphql) && match.graphql.operationName;
            if (hasHeaders || hasGraphql) {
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
        // P6-5: the regex the condition runs, however it was given (a
        // /regex/, or the Regex operator), in the /regex/ form.
        const regexBody = conditionRegexBody(match);
        const urlKey = isPlainObject(match) && match.urlKey !== undefined ? match.urlKey : 'url';
        const pattern = regexBody !== null ? '/' + regexBody + '/'
            : (isPlainObject(match) && typeof match.url === 'string' ? match.url : null);
        const literalNonAscii = regexBody !== null && /[^\x00-\x7f]/.test(regexBody);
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
        if ((dnrBacked || allRequests) && pattern !== null && regexBody !== null && urlKey === 'url') {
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

        // P6-5: Chrome runs a regexFilter on the whole URL, and a network
        // rule's URL is always absolute, so two conditions cannot be
        // expressed there. Refused, with the reason, as RB-1 refuses ^/.
        if ((dnrBacked || allRequests) && isPlainObject(match) && typeof match.url === 'string' && match.url !== '') {
            const what = dnrBacked ? 'header and query-parameter rules'
                : 'rules that apply to all requests (untick "all requests" to keep it for fetch and XHR)';
            if (regexBody !== null && (urlKey === 'host' || urlKey === 'path')) {
                errors.push(`URL pattern: Chrome's network rules run a regular expression on the whole URL, so a regular expression on the ${urlKey} alone cannot be used for ${what}. `
                    + `Choose Equals, Contains or Wildcard for the ${urlKey}, or match the URL with a regular expression such as `
                    + (urlKey === 'host' ? '^https?://api\\.example\\.com/' : '^https?://[^/]+/api/') + '.');
            }
            const pathOperator = match.urlOperator === undefined ? 'auto' : match.urlOperator;
            const anchoredPath = pathOperator === 'equals' || pathOperator === 'wildcard'
                || (pathOperator === 'auto' && regexBody === null && match.url.includes('*'));
            if (urlKey === 'path' && anchoredPath && !match.url.startsWith('/') && !match.url.startsWith('*')) {
                errors.push(`URL pattern: Chrome matches ${what} against full URLs, whose path always starts with "/", so the path "${shownText(match.url)}" never matches. Start it with / (or *).`);
            }
        }

        // P6-5: under the Regex operator the pattern IS the expression, so
        // slashes around it are text to match, not delimiters.
        if (isPlainObject(match) && match.urlOperator === 'regex' && isRegexPattern(match.url) && match.url.length > 2) {
            warnings.push(`URL pattern: with the Regex operator the pattern is the regular expression itself, so the slashes around ${shownText(match.url)} must appear in the ${urlKey === 'url' ? 'URL' : urlKey}. Remove them, or choose Auto to read /.../ as a regex.`);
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

    /**
     * PER-5 / P6-5: the pattern the credentialed-CORS check judges: a Host
     * condition that equals a name or is a wildcard over one names that
     * host, as "https://<host>/" would.
     */
    function hostNamingPattern(match) {
        const operator = match.urlOperator === undefined ? 'auto' : match.urlOperator;
        if (match.urlKey === 'host' && typeof match.url === 'string'
            && (operator === 'equals' || operator === 'wildcard' || (operator === 'auto' && !isRegexPattern(match.url) && match.url.includes('*')))) {
            return 'https://' + match.url + '/';
        }
        return match.url;
    }

    // P6-7: a URL condition every URL meets — the only one a Replace rule
    // for all requests can have.
    function matchesEveryUrl(match) {
        const key = match.urlKey === undefined ? 'url' : match.urlKey;
        const operator = match.urlOperator === undefined ? 'auto' : match.urlOperator;
        return key === 'url' && (operator === 'auto' || operator === 'wildcard')
            && typeof match.url === 'string' && /^\*+$/.test(match.url);
    }

    function captureGroups(body) {
        try {
            return new RegExp(body + '|').exec('').length - 1;
        } catch (error) {
            return 0;
        }
    }

    /**
     * P6-7: a Replace redirect, `redirect: { mode: 'replace', replace: {
     * from, to, regex } }`. Every message opens "Replace from", "Replace to"
     * or "Replace" so the editor puts it on its field; one about the URL
     * pattern opens "URL pattern".
     */
    function validateReplace(rule, match, allRequests, errors) {
        const redirect = rule.redirect;
        if (redirect.destination !== undefined) {
            errors.push('Replace: a redirect that replaces part of the URL has no destination. Remove "destination", or set the mode to "url".');
        }
        const replace = redirect.replace;
        if (!isPlainObject(replace)) {
            errors.push('Replace settings are required: {"from": "text to find", "to": "its replacement", "regex": false}');
            return;
        }
        const regex = replace.regex === true;
        if (replace.regex !== undefined && typeof replace.regex !== 'boolean') {
            errors.push('Replace regex must be true or false');
        }
        const from = replace.from;
        const caseSensitive = isPlainObject(match) && match.caseSensitive === true;
        let fromOk = false;
        if (typeof from !== 'string' || from === '') {
            errors.push(`Replace from is required: the text (or regular expression) to replace, 1 to ${LIMITS.URL_MAX} characters`);
        } else if (from.length > LIMITS.URL_MAX) {
            errors.push(`Replace from is too long (max ${LIMITS.URL_MAX} characters)`);
        } else if (regex) {
            const flags = caseSensitive ? '' : 'i';
            try {
                new RegExp(from, flags);
                fromOk = true;
            } catch (error) {
                errors.push(`Replace from is not a valid regular expression: ${regexSyntaxReason(error, from, flags)}`);
            }
            const matcher = getMatcher();
            if (fromOk && matcher && matcher.isCatastrophicRegex && matcher.isCatastrophicRegex(from)) {
                fromOk = false;
                errors.push('Replace from: this regex can backtrack catastrophically and would freeze the page. Simplify it — nested or ambiguous repetition like (a|a)+ is the usual cause.');
            }
        } else {
            fromOk = true;
        }
        if (typeof replace.to !== 'string') {
            errors.push('Replace to must be text (it may be empty, to remove what From finds)');
        } else if (replace.to.length > MAX_REDIRECT_LENGTH) {
            errors.push(`Replace to is too long (max ${MAX_REDIRECT_LENGTH} characters)`);
        } else if (/[\r\n]/.test(replace.to)) {
            errors.push('Replace to cannot contain line breaks');
        }

        if (!allRequests || !fromOk) {
            // In the page a regex From that spells non-ASCII text is run
            // against the percent-encoded URL, where it never occurs (RB-2).
            if (fromOk && regex && /[^\x00-\x7f]/.test(from)) {
                errors.push(`Replace from: the regular expression spells non-ASCII text, but URLs are matched as the browser sends them, percent-encoded (é is %C3%A9). Write that form, or untick Regex: plain text is encoded for you.`);
            }
            return;
        }
        // For all requests the replacement is compiled for Chrome's network
        // layer (service_worker/dnr.js buildReplaceRule).
        if (isPlainObject(match) && typeof match.url === 'string' && match.url !== '' && !matchesEveryUrl(match)) {
            errors.push('URL pattern: a Replace rule that applies to all requests must use * as its URL pattern. Chrome\'s network rules take one regular expression, and it is the one that finds the text to replace, so there is no room for a second URL condition. Put what identifies the URL into From (a regex From can name the host, like ^(https://cdn\\.example\\.com/.*?)v1), or untick "all requests" to keep this condition for fetch and XHR.');
        }
        if (regex) {
            if (NOT_RE2_RE.test(from)) {
                errors.push('Replace from: this regular expression uses a lookahead, lookbehind or backreference, which Chrome\'s network rules cannot run. Simplify it, or untick "all requests".');
            }
            const groups = captureGroups(from);
            if (groups > REPLACE_GROUPS_MAX) {
                errors.push(`Replace from has ${groups} capture groups; a rule that applies to all requests can have at most ${REPLACE_GROUPS_MAX}, because Chrome's network rules number groups up to 9 and three are used around From. Make the groups you do not refer to non-capturing, (?:…), or untick "all requests".`);
            }
            if (/[^\x00-\x7f]/.test(from)) {
                errors.push('Replace from: the regular expression spells non-ASCII text, which Chrome\'s network rules refuse. URLs are matched percent-encoded (é is %C3%A9): write that form, or untick Regex: plain text is encoded for you.');
            }
        }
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
        CODE_INPUTS,
        URL_KEYS, // P6-5
        URL_OPERATORS,
        REDIRECT_MODES, // P6-7
        REPLACE_GROUPS_MAX,
        conditionRegexBody,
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
