/**
 * SpliceTap rule oracle (UMD).
 *
 * SWS-1 (fifth pass; PER-1 / SEC-2 before it): the interceptor in the page's
 * MAIN world used to be sent every enabled interceptor rule — for every site —
 * over a nonce-keyed DOM event. A page that obtained the nonce (for instance
 * by pre-subscribing to a same-origin child frame's document before its
 * content scripts ran) read the whole rule set: mock bodies, tokens in them,
 * redirect targets, patterns of internal endpoints. Hardening the handshake
 * had been tried three times.
 *
 * The rules now never enter the page's realm. The relay (content/content.js,
 * ISOLATED world) holds them here and answers one question per request — "the
 * first rule that matches this request" — synchronously, over the same
 * nonce-keyed channel. What the interceptor receives is a summary (are there
 * rules at all, which request parts must be read) plus, per request the page
 * itself makes, the one rule that decides it. A page that learns the nonce
 * learns only what it could already learn by making that request and reading
 * the mocked response.
 *
 * Also loaded by tests/helpers/injected-harness.js, so the interceptor's unit
 * tests run against the same answering code the browser does.
 */
(function (global) {
    'use strict';

    // Rule types the interceptor consults. Must mirror src/matcher.js's
    // INTERCEPTOR_TYPES, plus F3's 'requestBody', which the interceptor
    // applies in a pass of its own. 'headers'/'queryparams' are applied by
    // declarativeNetRequest and never reach the page (P-8).
    const INTERCEPTOR_RULE_TYPES = ['mock', 'block', 'delay', 'redirect', 'requestBody'];

    function isInterceptorRule(rule) {
        return !!rule && typeof rule === 'object' && INTERCEPTOR_RULE_TYPES.indexOf(rule.type || 'mock') !== -1;
    }

    /** The rule set's identity, hit counts aside (PER-66: they change on every hit). */
    function ruleSetKey(rules) {
        try {
            return JSON.stringify(rules, (key, value) => (key === 'hitCount' ? undefined : value));
        } catch (e) {
            return String(Math.random()); // unserialisable: treat as changed
        }
    }

    /** FNV-1a, 32-bit, as 8 hex digits. Must match src/code-bridge.js and service_worker/code-responses.js. */
    function codeKey(text) {
        let hash = 0x811c9dc5;
        const str = String(text);
        for (let i = 0; i < str.length; i++) {
            hash ^= str.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return ('0000000' + hash.toString(16)).slice(-8);
    }

    /**
     * P6-1: the key a page asks for a rule's code by — codeKey(code), with a
     * suffix for code that also receives the real response. Must match
     * src/code-bridge.js and service_worker/code-responses.js.
     */
    const RESPONSE_KEY_SUFFIX = '+response';
    function runKey(code, input) {
        return codeKey(code) + (input === 'response' ? RESPONSE_KEY_SUFFIX : '');
    }

    /**
     * SWS-4: a code response's code runs in the user-script bridge, never in
     * the page, so the page side gets a key that names it instead of the code.
     */
    function forPage(rule) {
        if (!rule || !rule.response || rule.response.mode !== 'code') return rule;
        const key = runKey(rule.response.code || '', rule.response.codeInput);
        const response = Object.assign({}, rule.response, { code: '', codeKey: key });
        return Object.assign({}, rule, { response });
    }

    // P6-5: does the request's URL (or, for a same-site call, the URL as the
    // page wrote it) meet the rule's URL condition, under its key and operator?
    function urlMatches(matcher, query, match) {
        if (typeof matcher.matchUrlCondition !== 'function') {
            return matcher.matchUrl(query.url, match.url) || matcher.matchUrl(query.altUrl, match.url);
        }
        return matcher.matchUrlCondition(query.url, match) || matcher.matchUrlCondition(query.altUrl, match);
    }

    // P6-5 / P6-7: a redirect whose target the page world cannot work out
    // on its own (REL-7: it has no matcher): one that replaces part of the
    // URL, or one whose URL condition has a key, an operator or case
    // sensitivity the page's /regex/ reading does not know.
    function needsRedirectTarget(rule) {
        if (!rule || (rule.type || 'mock') !== 'redirect') return false;
        const redirect = rule.redirect;
        if (redirect && typeof redirect === 'object' && redirect.mode === 'replace') return true;
        const match = rule.match;
        if (!match || typeof match !== 'object') return false;
        return (match.urlKey !== undefined && match.urlKey !== 'url')
            || (match.urlOperator !== undefined && match.urlOperator !== 'auto')
            || match.caseSensitive === true;
    }

    function hasConditions(match) {
        return !!match && typeof match === 'object' && (
            (match.headers && typeof match.headers === 'object' && Object.keys(match.headers).length > 0) ||
            (match.graphql && match.graphql.operationName) ||
            !!match.payload ||
            (match.callFilter && typeof match.callFilter === 'object')
        );
    }

    /** The host of the frame the relay serves (see injected.js's PAGE_HOST). */
    function frameHost(win) {
        try {
            const loc = win.location;
            const host = loc && typeof loc.hostname === 'string' ? loc.hostname : '';
            if (host) return host;
            const origin = win.origin;
            if (typeof origin === 'string' && origin !== '' && origin !== 'null') return new URL(origin).hostname;
            return loc && typeof loc.href === 'string' ? new URL(loc.href).hostname : '';
        } catch (e) {
            return '';
        }
    }

    /**
     * @param {object} matcher src/matcher.js's API (findMatchingRule,
     *   findMatchingRequestBodyRule, matchUrl).
     * @param {object} [options]
     * @param {string} [options.pageHost] the served frame's host. The answer
     *   uses this, never the query's: a page that forged a query naming
     *   another site must not reach that site's page-scoped rules.
     */
    function createRuleOracle(matcher, options) {
        const fixedHost = options && typeof options.pageHost === 'string' ? options.pageHost : null;
        let rules = [];
        let key = '[]';
        // PER-66: how many matching calls each call-filtered rule has seen in
        // this frame, keyed by rule id. Reset when the rule set changes.
        let callCounts = Object.create(null);

        /**
         * Take a new rule list (anything; non-interceptor rules are dropped)
         * and return the summary the interceptor gets instead of the rules.
         *
         * RA-7: `verdicts` is the background's ReDoS verdict for each /regex/
         * pattern ({ pattern: true | false }, see background.js
         * _regexVerdicts), handed to the matcher so this frame never runs the
         * timing probe for them. A pattern without one is probed as before.
         */
        function setRules(list, verdicts) {
            const next = Array.isArray(list) ? list.filter(isInterceptorRule) : [];
            const nextKey = ruleSetKey(next);
            if (nextKey !== key) {
                callCounts = Object.create(null);
                regexVerdicts = new Map();
            }
            if (typeof matcher.setRegexVerdicts === 'function') matcher.setRegexVerdicts(verdicts);
            knownVerdicts = new Map();
            if (verdicts && typeof verdicts === 'object') {
                for (const pattern of Object.keys(verdicts)) {
                    if (verdicts[pattern] === true || verdicts[pattern] === false) knownVerdicts.set(pattern, verdicts[pattern]);
                }
            }
            rules = next;
            key = nextKey;
            return summary();
        }

        function summary() {
            const out = {
                hasRules: false,
                usesHeaders: false,
                usesGraphQL: false,
                usesPayload: false,
                hasRedirect: false,
                hasRequestBody: false
            };
            for (let i = 0; i < rules.length; i++) {
                const rule = rules[i];
                if (!rule || !rule.enabled) continue;
                out.hasRules = true;
                const match = rule.match || {};
                if (match.headers && typeof match.headers === 'object' && Object.keys(match.headers).length > 0) out.usesHeaders = true;
                if (match.graphql && match.graphql.operationName) out.usesGraphQL = true;
                if (match.payload) out.usesPayload = true;
                if ((rule.type || 'mock') === 'redirect') out.hasRedirect = true;
                if (rule.type === 'requestBody') out.hasRequestBody = true;
            }
            return out;
        }

        function record(query, counted) {
            const out = {
                url: query.url,
                altUrl: query.altUrl,
                method: query.method,
                headers: query.headers,
                bodyText: query.bodyText,
                pageHost: fixedHost !== null ? fixedHost : query.pageHost,
                // The interceptor only ever asks about fetch, XHR and
                // EventSource requests (B2-F7).
                resourceType: 'fetch-xhr'
            };
            if (counted) out.callCounts = callCounts;
            return out;
        }

        /**
         * PER-10: is there an enabled rule above `targetId` (or anywhere, when
         * there is no target) whose URL and method match but whose header,
         * GraphQL, payload or call-filter condition can only be judged once
         * the request's headers and body exist?
         */
        function conditionalAhead(query) {
            const method = String(query.method || '').toUpperCase();
            for (let i = 0; i < rules.length; i++) {
                const rule = rules[i];
                if (query.targetId && rule && rule.id === query.targetId) break;
                if (!rule || !rule.enabled || rule.type === 'requestBody') continue;
                const match = rule.match || {};
                if (!hasConditions(match)) continue;
                const ruleMethod = String(match.method || '*').toUpperCase();
                if (ruleMethod !== '*' && ruleMethod !== method) continue;
                if (urlMatches(matcher, query, match)) return true;
            }
            return false;
        }

        /**
         * RA-2: is there an enabled rule (of any interceptor type) whose URL
         * and method match and whose GraphQL or payload condition needs the
         * request body? Only then does the interceptor read a fetch body.
         */
        function bodyNeeded(query) {
            const method = String(query.method || '').toUpperCase();
            for (let i = 0; i < rules.length; i++) {
                const rule = rules[i];
                if (!rule || !rule.enabled) continue;
                const match = rule.match || {};
                if (!((match.graphql && match.graphql.operationName) || match.payload)) continue;
                const ruleMethod = String(match.method || '*').toUpperCase();
                if (ruleMethod !== '*' && ruleMethod !== method) continue;
                if (urlMatches(matcher, query, match)) return true;
            }
            return false;
        }

        /**
         * Answer one query from the interceptor:
         *   { kind: 'match' | 'requestBody', url, altUrl, method, headers,
         *     bodyText, pageHost, resourceType, counted }  -> rule | null
         *   { kind: 'ahead', targetId, url, altUrl, method } -> boolean
         *   { kind: 'needsBody', url, altUrl, method } -> boolean
         */
        function answer(query) {
            if (!query || typeof query !== 'object') return null;
            if (query.kind === 'ahead') return conditionalAhead(query);
            if (query.kind === 'needsBody') return bodyNeeded(query);
            const find = query.kind === 'requestBody' ? matcher.findMatchingRequestBodyRule : matcher.findMatchingRule;
            if (typeof find !== 'function') return null;
            return forPage(withRedirectTarget(withRegexVerdict(find(rules, record(query, query.counted === true)) || null), query));
        }

        // P6-5 / P6-7: the target is worked out here, by the matcher, and
        // the page sends the request to `redirectTo`. A Replace whose result
        // is not an http(s) URL carries `redirectError` instead: the page
        // lets the request through unchanged and logs why.
        function withRedirectTarget(rule, query) {
            if (!needsRedirectTarget(rule) || typeof matcher.resolveRedirect !== 'function') return rule;
            const outcome = matcher.resolveRedirect(rule, query.url, query.altUrl);
            if (outcome && typeof outcome.url === 'string') return Object.assign({}, rule, { redirectTo: outcome.url });
            const reason = outcome && typeof outcome.error === 'string' ? outcome.error : 'the URL could not be rewritten';
            return Object.assign({}, rule, { redirectError: 'Replace skipped — ' + reason });
        }

        // REL-7: the page world does not load the matcher. A redirect whose
        // pattern is a /regex/ reuses that regex for $1..$9 there, so the
        // answer says whether the matcher's ReDoS check passed it
        // (`regexSafe`); the page side substitutes only when it did. One
        // verdict per pattern, until the rule set changes.
        let regexVerdicts = new Map();
        // RA-7: the background's verdicts, from the last setRules.
        let knownVerdicts = new Map();
        function withRegexVerdict(rule) {
            const pattern = rule && rule.match && rule.match.url;
            if (typeof pattern !== 'string' || pattern.length < 2 || pattern[0] !== '/' || pattern[pattern.length - 1] !== '/') {
                return rule;
            }
            let safe = regexVerdicts.get(pattern);
            if (safe === undefined) safe = knownVerdicts.get(pattern); // RA-7: the background's
            if (safe === undefined) {
                try {
                    safe = typeof matcher.isCatastrophicRegex === 'function' && !matcher.isCatastrophicRegex(pattern.slice(1, -1));
                } catch (e) {
                    safe = false;
                }
            }
            regexVerdicts.set(pattern, safe);
            return Object.assign({}, rule, { regexSafe: safe });
        }

        return { setRules, summary, answer, rules: () => rules };
    }

    const api = { createRuleOracle, frameHost, codeKey, runKey, INTERCEPTOR_RULE_TYPES, isInterceptorRule };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapRuleOracle = api;
})(typeof window !== 'undefined' ? window : globalThis);
