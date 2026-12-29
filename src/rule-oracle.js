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
     * SWS-4: a code response's code runs in the user-script bridge, never in
     * the page, so the page side gets a key that names it instead of the code.
     */
    function forPage(rule) {
        if (!rule) return rule;
        if (rule.requestBody && rule.requestBody.mode === 'code') {
            return Object.assign({}, rule, {
                requestBody: Object.assign({}, rule.requestBody, { code: '', codeKey: codeKey(rule.requestBody.code || '') })
            });
        }
        if (!rule.response) return rule;
        // Feature 9: the page gets the answer in use, never the others.
        if (rule.response.variants || rule.response.steps) {
            const response = Object.assign({}, rule.response);
            delete response.variants;
            delete response.steps;
            rule = Object.assign({}, rule, { response });
        }
        if (rule.response.mode !== 'code') return rule;
        const response = Object.assign({}, rule.response, { code: '', codeKey: codeKey(rule.response.code || '') });
        return Object.assign({}, rule, { response });
    }

    const RESPONSE_EXTRAS = ['ops', 'replace', 'codeSees', 'fault', 'sent', 'file', 'stream', 'graphql', 'seed'];
    // Placeholders that need more of the request than its address and method.
    const REQUEST_TOKEN = /{{(?:request\.(?:body|header)|counter)/;
    function bodyNeedsRequest(response) {
        for (const field of ['bodyText', 'body', 'patch']) {
            const value = response[field];
            if (value === undefined || value === null) continue;
            if (REQUEST_TOKEN.test(typeof value === 'string' ? value : JSON.stringify(value))) return true;
        }
        return false;
    }

    /** Does answering with this rule take the request's body? */
    function readsBody(rule) {
        const sources = [rule.response, rule.requestBody].concat(rule.response && Array.isArray(rule.response.variants) ? rule.response.variants : []);
        return sources.some((r) => !!r && (r.mode === 'code' && (r.codeSees !== undefined || r === rule.requestBody) || bodyNeedsRequest(r)));
    }

    const emptyPatch = (r) => r.mode === 'patch' && r.patch !== null && typeof r.patch === 'object' && Object.keys(r.patch).length === 0;

    /**
     * Does deciding this call take the page side's newer pipeline
     * (content/injected.js, runPlan)? Rules that use only what 0.1.0 had keep
     * the path they always had.
     */
    function needsPipeline(rule) {
        if (!rule) return false;
        if (rule.adv === true || rule.also || rule.real) return true;
        const r = rule.response;
        if ((rule.type || 'mock') === 'mock' && r) {
            for (const field of RESPONSE_EXTRAS) if (r[field] !== undefined && r[field] !== null) return true;
            // Slow and nothing else: the real answer, later.
            return (r.delay > 0 && emptyPatch(r)) || bodyNeedsRequest(r);
        }
        return !!(rule.redirect && (rule.redirect.via || rule.redirect.replace));
    }

    const usesGraphql = (match) => !!(match.graphql && typeof match.graphql === 'object'
        && (match.graphql.operationName || match.graphql.type || match.graphql.hash || match.graphql.variables));
    const isBatch = (text) => typeof text === 'string' && /^\s*\[/.test(text);
    const hasSteps = (rule) => !!(rule && rule.response && rule.response.steps);

    function hasConditions(match) {
        return !!match && typeof match === 'object' && (
            (match.headers && typeof match.headers === 'object' && Object.keys(match.headers).length > 0) ||
            (Array.isArray(match.headerRules) && match.headerRules.length > 0) ||
            usesGraphql(match) ||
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
        // What the tab adds to its rules: steps, recordings, shaky network
        // (src/tab-plan.js). Absent only in a test that has no use for it.
        const planApi = global.SpliceTapTabPlan;
        const plan = planApi && global.SpliceTapFaults && typeof matcher.findMatchingPlan === 'function'
            ? planApi.createTabPlan({ matcher, faults: global.SpliceTapFaults, on: options && options.on, now: options && options.now })
            : null;
        let rules = [];
        let sockets = [];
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
            sockets = Array.isArray(list) ? list.filter((r) => r && r.type === 'socket' && r.enabled && r.socket) : [];
            if (plan) plan.setRules(rules);
            return summary();
        }

        /** Feature 15: every live connection rule for one address, in order. */
        function socketRules(query) {
            const request = Object.assign(record(query, false), { resourceType: undefined });
            return sockets.filter((r) => {
                const match = Object.assign({}, r.match, { method: '*' });
                delete match.resourceTypes;
                return matcher.findMatchingRule([Object.assign({}, r, { type: 'mock', match })], request) !== null;
            }).map((r) => ({ id: r.id, name: r.name, type: 'socket', socket: r.socket, now: r.now }))
                .concat(plan ? plan.socketScript(String(query.url)) || [] : []);
        }

        /** The tab's part of the state (see src/setup.js tabState). Returns the summary. */
        let oldShaky = null;
        // Someone is looking at this page's calls: every one is told, with
        // bodies up to this many bytes, and every rule is carried out by the
        // newer pipeline, which can say what it did.
        let observe = 0;
        function setTab(tab, settings) {
            observe = tab && Number(tab.observe) > 0 ? Number(tab.observe) : 0;
            if (plan) {
                const old = planApi.shakyFromSettings(settings);
                // One seed for as long as the old setting stays as it is.
                oldShaky = old && oldShaky && oldShaky.percent === old.percent ? oldShaky : old;
                plan.setTab(Object.assign({}, oldShaky ? { shaky: oldShaky } : null, tab));
            }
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
            // Held calls (feature 20) and code that rewrites requests (feature
            // 11) take a call over before anything else happens to it.
            if (plan && plan.hasHolds()) out.whole = true;
            if (observe > 0) {
                out.observe = observe;
                out.hasRules = true;
                out.usesPayload = true;
                out.usesHeaders = true;
            }
            if (plan && (plan.actsAlone() || plan.hasHolds())) {
                out.hasRules = true;
                out.usesPayload = true;
            }
            for (let i = 0; i < rules.length; i++) {
                const rule = rules[i];
                if (!rule || !rule.enabled) continue;
                out.hasRules = true;
                const match = rule.match || {};
                if (match.headers && typeof match.headers === 'object' && Object.keys(match.headers).length > 0) out.usesHeaders = true;
                if (Array.isArray(match.headerRules) && match.headerRules.length > 0) out.usesHeaders = true;
                if (usesGraphql(match)) out.usesGraphQL = true;
                if (match.payload || readsBody(rule)) out.usesPayload = true;
                if ((rule.type || 'mock') === 'redirect') out.hasRedirect = true;
                if (rule.type === 'requestBody') {
                    out.hasRequestBody = true;
                    if (rule.requestBody && (rule.requestBody.mode === 'code' || bodyNeedsRequest(rule.requestBody))) out.whole = true;
                }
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
                if (!hasConditions(match) && !hasSteps(rule)) continue;
                const ruleMethod = String(match.method || '*').toUpperCase();
                if (ruleMethod !== '*' && ruleMethod !== method) continue;
                if (matcher.matchUrl(query.url, match.url) || matcher.matchUrl(query.altUrl, match.url)) return true;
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
            // A recording and a held call go by the body too.
            if (observe > 0 || (plan && (plan.actsAlone() || plan.hasHolds()))) return true;
            for (let i = 0; i < rules.length; i++) {
                const rule = rules[i];
                if (!rule || !rule.enabled) continue;
                const match = rule.match || {};
                if (!(usesGraphql(match) || match.payload || readsBody(rule))) continue;
                const ruleMethod = String(match.method || '*').toUpperCase();
                if (ruleMethod !== '*' && ruleMethod !== method) continue;
                if (matcher.matchUrl(query.url, match.url) || matcher.matchUrl(query.altUrl, match.url)) return true;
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
            if (query.kind === 'sockets') return socketRules(query);
            if (query.kind === 'ahead') return conditionalAhead(query);
            if (query.kind === 'needsBody') return bodyNeeded(query);
            if (query.kind === 'hold') return plan ? plan.hold(query.phase, record(query, false)) : null;
            if (query.kind === 'match' && plan) {
                const counted = query.counted === true;
                if (counted && query.whole !== true && isBatch(query.bodyText)) {
                    // Feature 12: each operation of a batch is asked for, and
                    // counted, by itself.
                    const first = pageAnswer(plan.decide(record(query, false), false), query);
                    if (first && first.batch) return first;
                }
                return pageAnswer(plan.decide(record(query, counted), counted), query);
            }
            const find = query.kind === 'requestBody' ? matcher.findMatchingRequestBodyRule : matcher.findMatchingRule;
            if (typeof find !== 'function') return null;
            return forPage(withRegexVerdict(find(rules, record(query, query.counted === true)) || null));
        }

        /** The deciding rule as the page side takes it. */
        function pageAnswer(rule, query) {
            if (!rule) return null;
            let out = forPage(withRegexVerdict(rule));
            const batch = !!(rule.match && usesGraphql(rule.match) && query.whole !== true && isBatch(query.bodyText));
            if (batch || observe > 0 || needsPipeline(rule)) {
                out = Object.assign({}, out, { adv: true, count: plan.count(rule.id) });
                if (batch) out.batch = true;
                if (out.also) out.also = { where: withRegexVerdict(out.also.where), wait: out.also.wait };
            }
            return out;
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

        return { setRules, setTab, summary, answer, rules: () => rules, status: () => (plan ? plan.status() : null) };
    }

    const api = { createRuleOracle, frameHost, codeKey, INTERCEPTOR_RULE_TYPES, isInterceptorRule, needsPipeline };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapRuleOracle = api;
})(typeof window !== 'undefined' ? window : globalThis);
