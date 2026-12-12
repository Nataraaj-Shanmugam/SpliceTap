/**
 * SpliceTap Rule Editor
 * The one rule editor, mounted wherever a rule is created or edited (UMD).
 *
 * R1 / CQ-1: there used to be two complete editors — the in-page overlay
 * (content/overlay.js) and the options page's own form (options/options.js,
 * with a 400-line save function) — and they had drifted. Verified headless:
 *
 *   - Saving an edit dropped every field the form did not display, so an
 *     imported rule lost its `imported` provenance and any notes it carried.
 *   - Header and GraphQL match conditions were only shown for mock rules, so
 *     editing a block or delay rule that had them (valid, and importable)
 *     silently removed them — widening a "block requests with X-Env: dev"
 *     rule into "block every request to this URL".
 *   - Each editor validated differently, and neither the way the background
 *     did. Validation now comes from src/rule-schema.js, the same module the
 *     background uses as its trust boundary.
 *
 * This module is that editor; content/overlay.js and options/options.js are
 * now thin hosts that mount it. Both hosts get identical behaviour because
 * there is only one implementation to behave.
 *
 * Loads as a content script (ISOLATED world) and as a plain script on an
 * extension page; needs chrome.runtime and chrome.storage, which both have.
 *
 * Usage:
 *   const editor = SpliceTapRuleEditor.create({ shadowMode, onClose });
 *   editor.open({ rule, prefillUrl });   // rule omitted => new rule
 */
(function (global) {
    'use strict';

    const HOST_ID = 'splicetap-rule-overlay-host';
    const HINT_SEEN_KEY = 'tmOverlayHintSeen'; // U-13: one-time first-run tip

    // PER-60: the most of a captured response the panel shows (the capture
    // itself is already capped well below this; a stray huge string is not
    // worth a huge textarea).
    const REFERENCE_MAX = 100000;

    const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD', '*'];

    const RULE_TYPES = [
        ['mock', 'Mock Response'],
        ['block', 'Block'],
        ['delay', 'Delay'],
        ['redirect', 'Redirect'],
        ['headers', 'Modify Headers'],
        ['queryparams', 'Query Params'],
        ['requestBody', 'Modify Request Body']
    ];

    // Rule types the in-page interceptor handles, and so the ones that can
    // carry header/GraphQL match conditions. headers/queryparams are applied
    // by declarativeNetRequest, which cannot express them; redirect must pick
    // its target before request headers exist (CQ-4). F3: requestBody is the
    // interceptor's too, and its shape names headers and graphql.
    const CONDITION_TYPES = ['mock', 'block', 'delay', 'requestBody'];

    // F1: redirect and block can also be applied by declarativeNetRequest to
    // every resource type (appliesTo: 'all'), not only to fetch/XHR.
    const APPLIES_TO_TYPES = ['block', 'redirect'];

    // Fields that belong to exactly one rule type. When an edit changes the
    // type, the old type's field is removed rather than carried as dead data.
    const TYPE_FIELDS = {
        mock: 'response',
        delay: 'delayMs',
        redirect: 'redirect',
        headers: 'headersMod',
        queryparams: 'queryParams',
        requestBody: 'requestBody'
    };

    // B2-F7: the resource types a rule can be limited to, in the order shown.
    // The values are the schema's (src/rule-schema.js); the labels are the
    // words a person would use for each.
    const RESOURCE_TYPES = [
        ['fetch-xhr', 'Fetch / XHR'],
        ['document', 'Pages'],
        ['subdocument', 'Frames'],
        ['script', 'Scripts'],
        ['stylesheet', 'Stylesheets'],
        ['image', 'Images'],
        ['font', 'Fonts'],
        ['media', 'Audio and video'],
        ['websocket', 'WebSockets'],
        ['ping', 'Pings'],
        ['other', 'Other']
    ];

    // B2-F7 / PER-66: the match fields that exist only for some rule shapes.
    // Resource types: headers and queryparams, and block/redirect that apply
    // to all requests. Payload and call filters need the in-page interceptor,
    // so they are the mock/delay/requestBody types and page-scoped
    // block/redirect. A field that does not apply is removed on save rather
    // than left as a value the schema refuses and the person cannot see.
    const IN_PAGE_ONLY_TYPES = ['mock', 'delay', 'requestBody'];

    function resourceTypesApply(type, appliesAll) {
        return type === 'headers' || type === 'queryparams'
            || (APPLIES_TO_TYPES.includes(type) && !!appliesAll);
    }

    function inPageFiltersApply(type, appliesAll) {
        return IN_PAGE_ONLY_TYPES.includes(type)
            || (APPLIES_TO_TYPES.includes(type) && !appliesAll);
    }

    /**
     * B2-F7: the page domains typed into the field. Comma-, space- or
     * line-separated; hostnames are case-insensitive, and the schema wants
     * them lowercase, so that much is done here. Anything else wrong with one
     * (a scheme, a path, a port) is left for the schema to name.
     * @returns {string[]} unique, in the order typed
     */
    function parseDomains(text) {
        const seen = new Set();
        const out = [];
        for (const part of String(text === undefined || text === null ? '' : text).split(/[\s,;]+/)) {
            const host = part.trim().toLowerCase();
            if (host && !seen.has(host)) {
                seen.add(host);
                out.push(host);
            }
        }
        return out;
    }

    // PER-64: the five header/query lists that are edited as rows (name, value)
    // with a JSON view behind a toggle. `kind` is the shape the rule stores:
    //   map   { name: value }                 mock response headers, match.headers
    //   ops   [{op, name, value?}]            headers-rule request / response ops
    //   pairs [{key, value}]                  query params to add
    //   keys  [name]                          query params to remove
    // The JSON textarea keeps the id the field always had (tmHdrRes ...); the
    // rows, the toggle ("<id>Json") and the add button ("<id>Add") hang off it.
    const KV_FIELDS = {
        tmResHeaders: {
            kind: 'map', types: 'mock', title: 'Response Headers', noun: 'Header', add: 'Add header',
            where: 'Response headers', placeholder: '{"Content-Type": "application/json"}'
        },
        tmMatchHeaders: {
            kind: 'map', types: 'mock block delay requestBody', title: 'Match Request Headers (optional)',
            noun: 'Match header', add: 'Add header', where: 'Match request headers',
            placeholder: '{"x-api-key": "abc"}',
            hint: 'The request must carry each header, with a value that contains the text given.'
        },
        tmHdrReq: {
            kind: 'ops', types: 'headers', title: 'Request Headers', noun: 'Request header', add: 'Add header',
            ops: ['set', 'remove'],
            placeholder: '[{"op":"set","name":"User-Agent","value":"MyAgent/1.0"}]',
            hint: 'Choose set or remove. (Append is for response headers only.)'
        },
        tmHdrRes: {
            kind: 'ops', types: 'headers', title: 'Response Headers', noun: 'Response header', add: 'Add header',
            ops: ['set', 'remove', 'append'],
            placeholder: '[{"op":"set","name":"Access-Control-Allow-Origin","value":"*"}]',
            hint: 'Set replaces any value the server sent, append adds yours next to it (for Set-Cookie, say), and remove drops the header.'
        },
        tmQpAdd: {
            kind: 'pairs', types: 'queryparams', title: 'Add Query Params', noun: 'Parameter', add: 'Add parameter',
            placeholder: '[{"key":"debug","value":"1"}]'
        },
        tmQpRemove: {
            kind: 'keys', types: 'queryparams', title: 'Remove Query Params', noun: 'Removed parameter',
            add: 'Add parameter', placeholder: '["token", "session_id"]'
        }
    };

    const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

    /**
     * PER-64: can the rows show this value? A list of ops with an op the
     * select does not offer, or an entry that is not an object, is something
     * only the JSON view can hold without changing it.
     * @returns {string|null} why not, or null when it can be shown
     */
    function kvUnrepresentable(key, value) {
        const cfg = KV_FIELDS[key];
        if (cfg.kind === 'map') return isPlainObj(value) ? null : 'it must be an object like {"Name": "value"}';
        if (!Array.isArray(value)) return 'it must be a list';
        if (cfg.kind === 'keys') {
            return value.every((v) => typeof v === 'string') ? null : 'every item must be a name in quotes';
        }
        if (!value.every(isPlainObj)) return 'every item must be an object';
        if (cfg.kind === 'ops' && !value.every((o) => cfg.ops.includes(o.op))) {
            return `every "op" must be ${cfg.ops.slice(0, -1).map((o) => `"${o}"`).join(', ')} or "${cfg.ops[cfg.ops.length - 1]}"`;
        }
        return null;
    }

    /**
     * PER-61: does a URL pattern answer every request on a site? True for `*`,
     * `*<host>*`, `*<host>/*` and `<scheme>://<host>/*`: a mock or block rule
     * with one of these takes over the whole site, which is almost never meant.
     * A bare word between asterisks (`*login*`) is a path fragment, not a host,
     * so a host here has a dot, a port or is localhost.
     *
     * P6-5: `match` (optional) says how the pattern is compared. A Host
     * condition naming a host takes that site over; a Path of only * takes
     * every site; Equals, Contains and Regex on the URL read * as text.
     * @returns {{host: string|null}|null} null when the pattern is narrower;
     *          host null means every site.
     */
    function wholeSiteScope(pattern, match) {
        const p = String(pattern === undefined || pattern === null ? '' : pattern).trim();
        const key = (match && match.urlKey) || 'url';
        const operator = (match && match.urlOperator) || 'auto';
        const hostLike = (h) => /^[a-z0-9.-]+(:\d+)?$/i.test(h) && (/\./.test(h) || /^localhost(:\d+)?$/i.test(h) || /:\d+$/.test(h));
        if (key !== 'url') {
            if (operator === 'regex' || (operator === 'auto' && /^\/.+\/$/.test(p))) return null;
            const starOnly = /^\*+$/.test(p) && (operator === 'auto' || operator === 'wildcard');
            if (key === 'path') return starOnly || (p === '/*' && operator !== 'equals' && operator !== 'contains') ? { host: null } : null;
            if (starOnly) return { host: null };
            const named = p.replace(/^\*\./, '');
            return hostLike(named) && (named === p || operator !== 'equals') ? { host: p } : null;
        }
        if (operator === 'equals' || operator === 'contains' || operator === 'regex') return null;
        if (p === '*') return { host: null };
        let m = /^\*([^*/\s?#]+)\*$/.exec(p) || /^\*([^*/\s?#]+)\/\*$/.exec(p);
        if (m && hostLike(m[1])) return { host: m[1] };
        m = /^(?:[a-z][a-z0-9+.-]*|\*):\/\/((?:\*\.)?[a-z0-9.-]+(?::\d+)?)\/\*$/i.exec(p);
        if (m) return { host: m[1] };
        return null;
    }

    // PER-65: what differs between a stored version and the rule now, as the
    // names of the parts of a rule a person would recognise. Runtime-only
    // fields (hit counts, test status, timestamps) are not parts of the rule.
    // BUG-10: nor are on/off state and group: they are live state, not content,
    // and Restore keeps both as they are now (background.js _restoreRuleVersion),
    // so listing them promised a change Restore never makes.
    // P6-5: the URL field's placeholder and hint for each Match / Operator
    // pair. url+auto is the field as it always was.
    const CASE_NOTE = ' Case-insensitive unless Case sensitive is ticked.';
    const URL_CONDITION_TEXT = {
        url: {
            auto: ['*/api/users*', 'Use * for wildcards, or wrap in /.../ for regex.'],
            equals: ['https://api.example.com/v1/users', 'The whole URL, exactly, query string included.' + CASE_NOTE],
            contains: ['/api/users', 'Text anywhere in the URL; * is an ordinary character.' + CASE_NOTE],
            wildcard: ['https://*.example.com/api/*', 'The whole URL, where * stands for any run of characters.' + CASE_NOTE],
            regex: ['^https://api\\.example\\.com/v\\d+/', 'A regular expression, without slashes around it. A redirect can use its groups as $1-$9.' + CASE_NOTE]
        },
        host: {
            auto: ['api.example.com', 'The host name, without the port: text in it, * for wildcards, or /.../ for regex.' + CASE_NOTE],
            equals: ['api.example.com', 'This host exactly (not its subdomains), without the port.' + CASE_NOTE],
            contains: ['example', 'Text anywhere in the host name (the port is not part of it).' + CASE_NOTE],
            wildcard: ['*.example.com', 'The whole host name, where * stands for any run of characters.' + CASE_NOTE],
            regex: ['^api\\d*\\.example\\.com$', 'A regular expression on the host name, without slashes around it. Only for rules handled in the page.' + CASE_NOTE]
        },
        path: {
            auto: ['/api/users', 'The path, from the first / up to the query string: text in it, * for wildcards, or /.../ for regex.' + CASE_NOTE],
            equals: ['/api/users', 'This path exactly, without the query string.' + CASE_NOTE],
            contains: ['/users/', 'Text anywhere in the path (the query string is not part of it).' + CASE_NOTE],
            wildcard: ['/api/*/users', 'The whole path, where * stands for any run of characters.' + CASE_NOTE],
            regex: ['^/v\\d+/users$', 'A regular expression on the path, without slashes around it. Only for rules handled in the page.' + CASE_NOTE]
        }
    };

    const at = (r, ...path) => path.reduce((v, k) => (v !== undefined && v !== null ? v[k] : undefined), r);
    const DIFF_AREAS = [
        ['name', (r) => r.name], ['type', (r) => r.type],
        ['method', (r) => at(r, 'match', 'method')], ['URL pattern', (r) => at(r, 'match', 'url')],
        // P6-5: absent is the default ('url', 'auto', case-insensitive).
        ['URL key', (r) => (at(r, 'match', 'urlKey') === 'url' ? undefined : at(r, 'match', 'urlKey'))],
        ['URL operator', (r) => (at(r, 'match', 'urlOperator') === 'auto' ? undefined : at(r, 'match', 'urlOperator'))],
        ['case sensitivity', (r) => (at(r, 'match', 'caseSensitive') === true ? true : undefined)],
        ['sites', (r) => at(r, 'match', 'pageDomains')], ['header conditions', (r) => at(r, 'match', 'headers')],
        ['GraphQL condition', (r) => at(r, 'match', 'graphql')], ['resource types', (r) => at(r, 'match', 'resourceTypes')],
        ['payload filter', (r) => at(r, 'match', 'payload')], ['call filter', (r) => at(r, 'match', 'callFilter')],
        ['applies to', (r) => r.appliesTo],
        ['status code', (r) => at(r, 'response', 'statusCode')], ['response mode', (r) => at(r, 'response', 'mode')],
        ['response headers', (r) => at(r, 'response', 'headers')], ['response body', (r) => at(r, 'response', 'body')],
        ['response patch', (r) => at(r, 'response', 'patch')], ['status override', (r) => at(r, 'response', 'patchStatus')],
        ['response code', (r) => at(r, 'response', 'code')],
        // P6-1: absent and 'request' are the same input.
        ['code input', (r) => (at(r, 'response', 'codeInput') === 'response' ? 'response' : undefined)],
        ['response delay', (r) => at(r, 'response', 'delay')],
        ['delay', (r) => r.delayMs], ['redirect destination', (r) => at(r, 'redirect', 'destination')],
        // P6-7: absent and 'url' are the same mode.
        ['redirect mode', (r) => (at(r, 'redirect', 'mode') === 'replace' ? 'replace' : undefined)],
        ['URL replacement', (r) => at(r, 'redirect', 'replace')],
        ['header changes', (r) => r.headersMod], ['query parameters', (r) => r.queryParams],
        ['request body', (r) => r.requestBody]
    ];

    function stable(v) {
        if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
        if (isPlainObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
        return v === undefined ? 'undefined' : JSON.stringify(v);
    }

    /**
     * @param {object} version a stored earlier copy of the rule
     * @param {object} current the rule as it is saved now
     * @returns {string[]} the names of the parts that differ, in form order
     */
    function diffAreas(version, current) {
        const a = version || {};
        const b = current || {};
        return DIFF_AREAS.filter(([, get]) => stable(get(a)) !== stable(get(b))).map(([label]) => label);
    }

    /** One line for the Versions list. */
    function describeVersionDiff(version, current) {
        const areas = diffAreas(version, current);
        if (!areas.length) return 'Same as the current version';
        const shown = areas.slice(0, 3).join(', ');
        return `Differs: ${shown}${areas.length > 3 ? ` and ${areas.length - 3} more` : ''}`;
    }

    // CQ-10: limits come from the one shared definition (src/common.js).
    const FALLBACK_LIMITS = {
        STATUS_MIN: 200, STATUS_MAX: 599,
        DELAY_MIN: 0, DELAY_MAX: 30000,
        DELAY_MS_MIN: 1, DELAY_MS_MAX: 30000,
        CODE_MAX: 20000, // F4
        // B2-F7 / PER-66: the same numbers src/common.js carries
        PAGE_DOMAINS_MAX: 20,
        PAYLOAD_PATH_MAX: 200,
        PAYLOAD_VALUE_MAX: 1000,
        CALL_FILTER_N_MIN: 1,
        CALL_FILTER_N_MAX: 1000,
        // B3-GROUPS / PER-65: the same numbers src/common.js carries
        GROUP_NAME_MAX: 60,
        GROUP_ID_MAX: 64,
        HISTORY_PER_RULE: 5,
        HISTORY_BYTES_MAX: 512000
    };

    function L() {
        // The shared definition wins; the fallback fills in whatever it does not
        // (yet) carry, so a limit missing from an older common.js is not undefined.
        return Object.assign({}, FALLBACK_LIMITS, (global.SpliceTapCommon && global.SpliceTapCommon.LIMITS) || {});
    }

    function newRuleId() {
        // CQ-6 consolidated id generation, but this editor kept its own
        // inline copy; use the shared one so every surface mints the same shape.
        if (global.SpliceTapCommon && typeof global.SpliceTapCommon.generateId === 'function') {
            return global.SpliceTapCommon.generateId();
        }
        return `rule_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    }

    /**
     * PER-77: which form field a validation message is about, so the editor
     * can mark that field invalid and describe it. The messages come from
     * src/rule-schema.js (and the background, which uses the same module),
     * which owns their wording; this only reads them. A message that matches
     * nothing returns null and is shown in the summary alone.
     *
     * @param {string} message
     * @param {object} [rule] The rule being saved; disambiguates messages that
     *        do not say which header list or delay field they are about.
     * @returns {string|null} an element id inside the editor
     */
    function fieldForError(message, rule) {
        const m = String(message || '');
        const type = (rule && rule.type) || 'mock';

        // PER-64: a message about one entry of a list is tied to that entry's
        // row ("tmHdrRes_2" is row 2 of the response headers), numbered the way
        // the schema counts them. The editor maps it onto the screen row.
        const rowOf = (key, list, test) => {
            const i = Array.isArray(list) ? list.findIndex(test) : -1;
            return i >= 0 ? `${key}_${i + 1}` : key;
        };

        const forbidden = /^Header "(.+)" cannot be modified/.exec(m);
        if (forbidden) {
            const name = forbidden[1].toLowerCase();
            const named = (op) => op && typeof op.name === 'string' && op.name.toLowerCase() === name;
            const inList = (list) => Array.isArray(list) && list.some(named);
            const hm = (rule && rule.headersMod) || {};
            return !inList(hm.request) && inList(hm.response)
                ? rowOf('tmHdrRes', hm.response, named)
                : rowOf('tmHdrReq', hm.request, named);
        }
        // A header map names the header it is about in quotes (or says the name is missing).
        const mapRow = (key, map) => {
            if (!isPlainObj(map)) return key;
            const names = Object.keys(map);
            const i = names.findIndex((k) => (k === '' ? /header name is required/.test(m) : m.includes(`"${k}"`)));
            return i >= 0 ? `${key}_${i + 1}` : key;
        };
        const numbered = /^(Request|Response) header #(\d+)/.exec(m);
        if (numbered) return `${numbered[1] === 'Request' ? 'tmHdrReq' : 'tmHdrRes'}_${numbered[2]}`;
        const addedParam = /^Added parameter #(\d+)/.exec(m);
        if (addedParam) return `tmQpAdd_${addedParam[1]}`;
        if (/^Response headers/i.test(m)) return mapRow('tmResHeaders', rule && rule.response && rule.response.headers);
        if (/^Match request headers/i.test(m)) return mapRow('tmMatchHeaders', rule && rule.match && rule.match.headers);

        if (/^Rule name/i.test(m)) return 'tmName';
        if (/^Unknown rule type/i.test(m)) return 'tmType';
        // B3-GROUPS: every message about a rule's groupId opens "Group id".
        if (/^Group id/i.test(m)) return 'tmGroup';
        // B2-F7 / F8 / F9 / PER-66: the schema opens each of these messages with
        // the name of the field it is about ("Page domains…", "Resource types…").
        if (/^Page domains/i.test(m)) return 'tmPageDomains';
        if (/^Resource types/i.test(m)) return 'tmResourceTypes';
        // A payload filter is three inputs: name the one a message points at,
        // and the first when it is about the filter as a whole.
        if (/^Payload filter operator/i.test(m)) return 'tmPayloadOp';
        if (/^Payload filter value/i.test(m)) return 'tmPayloadValue';
        if (/^Payload filter/i.test(m)) return 'tmPayloadPath';
        // Before the general "status code" rule below: "Patch status code …"
        // is about the override, not the mock's own Status Code field.
        if (/^Patch status/i.test(m)) return 'tmPatchStatus';
        // A call filter is a mode and a number. A message about the number says
        // so up front ("Call filter n …") or by asking for a whole number; one
        // about the filter as a whole goes to its first control, the mode.
        if (/^Call filter/i.test(m)) return /^Call filter (n|number|count)\b|whole number|between 1/i.test(m) ? 'tmCallN' : 'tmCallMode';
        if (/^Query parameters/i.test(m)) return /remove\s?all/i.test(m) ? 'tmQpRemoveAll' : 'tmQpAdd';
        // F1: the all-requests checkbox is what these two are about — a stray
        // appliesTo, and "all requests" combined with a header/GraphQL
        // condition (which only fetch/XHR can be checked against).
        if (/^"appliesTo"|^Rules that apply to all requests/i.test(m)) return 'tmAppliesAll';
        // P6-5: the two selects and the checkbox beside the URL pattern.
        if (/^URL key/i.test(m)) return 'tmUrlKey';
        if (/^URL operator/i.test(m)) return 'tmUrlOp';
        if (/^Case sensitive/i.test(m)) return 'tmUrlCase';
        // P6-7: Replace part of the URL. Each message opens with the part it
        // is about; one about the mode itself goes to the mode select.
        if (/^Redirect mode|^Replace:|^Replace settings \(redirect\.replace\)/i.test(m)) return 'tmRedirectMode';
        if (/^Replace to/i.test(m)) return 'tmReplaceTo';
        if (/^Replace regex/i.test(m)) return 'tmReplaceRegex';
        if (/^Replace from|^Replace settings/i.test(m)) return 'tmReplaceFrom';
        if (/URL pattern/i.test(m)) return 'tmUrl';
        if (/GraphQL operation matching requires method|^HTTP method/i.test(m)) return 'tmMethod';
        if (/GraphQL condition/i.test(m)) return 'tmGraphql';
        // F3: every request-body message opens "Request body", then names the
        // part: "mode", "(static)" or "(patch)". A GET/HEAD refusal opens
        // "HTTP method" and is caught above.
        // "Request body settings are required" names no part, and the mode
        // select is the part that is always there.
        if (/^Request body mode/i.test(m)) return 'tmReqMode';
        if (/^Request body \(patch\)/i.test(m)) return 'tmReqPatch';
        if (/^Request body \(static\)/i.test(m)) return 'tmReqBody';
        if (/^Request body/i.test(m)) return 'tmReqMode';
        // P6-1: what the code receives (before "Code response", which it is not).
        if (/^Code input/i.test(m)) return 'tmCodeInput';
        // F4: the code of a code response (missing, or over the limit).
        if (/^Code response/i.test(m)) return 'tmCode';
        if (/^Response mode/i.test(m)) return 'tmMode';
        if (/status code/i.test(m)) return 'tmStatus';
        if (/^Delay must/i.test(m)) return type === 'delay' ? 'tmDelayMs' : 'tmDelay';
        if (/response patch/i.test(m)) return 'tmPatch';
        if (/^The response body/i.test(m)) return 'tmBody';
        if (/^Redirect destination|^Use a full URL/i.test(m)) return 'tmRedirect';
        if (/^Request header #|^request header operations|^At least one request or response header/i.test(m)) return 'tmHdrReq';
        if (/^Response header #|^response header operations|^Access-Control-Allow-Origin/i.test(m)) return 'tmHdrRes';
        if (/^"add"|^Added parameter|^At least one query parameter/i.test(m)) return 'tmQpAdd';
        if (/^"remove"|^Every parameter to remove/i.test(m)) return 'tmQpRemove';
        return null;
    }

    /**
     * PER-50: a whole number from a number field's text. This was parseInt,
     * which stops at the first non-digit: "2e3" saved as 2 ms and "1.9" as 1,
     * silently. A number field accepts both spellings, so the full string is
     * read as a number and anything that is not an integer is refused.
     *
     * @returns {{value:number, empty?:boolean, invalid?:boolean}} value is NaN
     *          when the field is empty or not a whole number.
     */
    function parseWholeNumber(text) {
        const t = String(text === undefined || text === null ? '' : text).trim();
        if (t === '') return { value: NaN, empty: true };
        const n = Number(t);
        if (!Number.isFinite(n) || !Number.isInteger(n)) return { value: NaN, invalid: true };
        return { value: n };
    }

    /**
     * A response body: a JSON object or array is stored parsed; anything
     * else is stored as the exact text typed. (Parsing every value meant a
     * body of "hello" — with quotes — was stored as the string hello and
     * served without them; what you type is now what is served.)
     *
     * PER-26: an empty (or whitespace-only) body stays '' — an empty 200 is a
     * real thing to mock. It used to become {}, so merely renaming a rule that
     * served "" quietly changed what it served.
     */
    function readBody(raw) {
        const text = String(raw === undefined || raw === null ? '' : raw).trim();
        if (!text) return '';
        try {
            const parsed = JSON.parse(text);
            if (parsed !== null && typeof parsed === 'object') return parsed;
        } catch (e) {
            // plain text
        }
        return raw;
    }

    // The ~4 KB style string and the markup builder are the bulk of this
    // module's cost. Neither runs until an editor is actually opened, so the
    // great majority of page loads — which never open it — pay only for
    // defining these functions (P-9).
    let _stylesCache = null;

    function getStyles() {
        if (_stylesCache !== null) return _stylesCache;

        _stylesCache = `
        :host {
            all: initial;
            /* all: initial resets inherited direction/color-scheme too;
               re-establish sane values so RTL pages and native form-control
               chrome aren't broken by our isolation (A-13). */
            /* PER-78: the UI is English and its URL/JSON fields are code, so an
               RTL host page must not mirror them (A-13 used "inherit"). */
            direction: ltr;
            color-scheme: dark light;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }

        /* Design tokens are inlined as literal
           hex/rgba values rather than declared as custom properties. This
           sheet lives in a shadow root grafted onto arbitrary third-party
           pages, and for normal declarations the *outer* tree wins on the
           host element — so a page rule touching custom properties on our
           host could repaint the dialog. Literals cannot be reached at all.
             bg-app #0b1018 · bg-card #111a27
             text-main #e7eefb · text-muted #8b9ab3 · text-dim #8391a8
             accent #1e63f5 (only fill allowed under white text, 5.05:1)
             accent-hover #1d4fd7
             accent-bright #2f7dfa (focus rings / borders / tints ONLY —
                                    as a fill under white text it is 3.86:1)
             border rgba(148,163,184,0.12) · hairline rgba(148,163,184,0.09)
           Light-theme values are in the .tm-light block at the bottom. */

        .tm-backdrop {
            position: fixed;
            inset: 0;
            background: rgba(8, 12, 20, 0.6);
            z-index: 2147483647;
            display: flex;
            align-items: flex-start;
            justify-content: center;
            padding: 24px 16px;
            overflow: hidden;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
            /* PER-73: the one fixed base. Every size below is in em against
               this, never rem: rem resolves against the HOST page's <html>,
               so a site with html{font-size:62.5%} (a common reset) rendered
               the labels at 6.25px, and :host{all:initial} cannot isolate it. */
            font-size: 16px;
        }

        .tm-panel {
            position: relative;
            width: 100%;
            max-width: 620px;
            /* RD-8: the dialog fits the viewport (100dvh less the backdrop's
               padding) and only its body scrolls, so Save and Cancel stay in
               view at 200% zoom and there is one scrollbar, not two. */
            max-height: 100%;
            display: flex;
            flex-direction: column;
            background: #111a27;
            color: #e7eefb;
            border: 1px solid rgba(148, 163, 184, 0.12);
            border-radius: 12px;
            box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
        }

        /* Brand gradient hairline along the dialog's top edge. Decorative
           only — no text sits on it, so the ramp's low-contrast cyan end is
           not a legibility concern. Inset by the 1px border and clipped to
           the panel's corner radius. */
        .tm-panel::before {
            content: '';
            position: absolute;
            top: 0; left: 0; right: 0;
            height: 3px;
            border-radius: 11px 11px 0 0;
            background: linear-gradient(135deg, #1e63f5, #0bbcd4);
        }

        .tm-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 14px 16px;
            border-bottom: 1px solid rgba(148, 163, 184, 0.09);
        }

        .tm-brand { display: flex; align-items: center; gap: 10px; min-width: 0; }

        .tm-logo {
            width: 26px; height: 26px;
            flex-shrink: 0;
            border-radius: 7px;
            overflow: hidden;
            background: #1e63f5;
            color: #fff;
            display: flex; align-items: center; justify-content: center;
            font-size: 0.6875em; font-weight: 700; letter-spacing: -0.01em;
        }
        .tm-logo svg { width: 100%; height: 100%; display: block; }

        .tm-title {
            font-size: 0.875em;
            font-weight: 600;
            letter-spacing: -0.01em;
            line-height: 1.15;
            min-width: 0;
        }

        .tm-x {
            width: 26px; height: 26px;
            flex-shrink: 0;
            display: inline-flex; align-items: center; justify-content: center;
            background: transparent; border: none; cursor: pointer;
            color: #8b9ab3; font-size: 1.125em; line-height: 1;
            font-family: inherit;
            border-radius: 7px;
            transition: background-color 0.15s, color 0.15s;
        }
        .tm-x:hover { background: rgba(148, 163, 184, 0.12); color: #e7eefb; }
        .tm-x:focus-visible { outline: 2px solid #2f7dfa; outline-offset: 1px; }

        .tm-hintbar {
            display: flex;
            align-items: flex-start;
            gap: 10px;
            margin: 12px 16px 0;
            padding: 9px 11px;
            border-radius: 9px;
            font-size: 0.75em;
            line-height: 1.45;
            background: rgba(47, 125, 250, 0.12);
            color: #e7eefb;
            border: 1px solid rgba(47, 125, 250, 0.3);
        }
        .tm-hintbar[hidden] { display: none; }

        /* PER-63: the restore offer. Like the hint bar, but with buttons, whose
           own em sizes must not compound inside a smaller parent (PER-73): the
           bar sets no font size, its text does. */
        .tm-draftbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 8px 12px;
            margin: 12px 16px 0;
            padding: 9px 11px;
            border-radius: 9px;
            background: rgba(47, 125, 250, 0.12);
            color: #e7eefb;
            border: 1px solid rgba(47, 125, 250, 0.3);
        }
        .tm-draftbar[hidden] { display: none; }
        .tm-draftbar-text { flex: 1; min-width: 12em; font-size: 0.75em; line-height: 1.45; }
        .tm-draftbar-actions { display: inline-flex; gap: 8px; }
        .tm-hintbar-text { flex: 1; min-width: 0; }
        .tm-hintbar-x {
            width: 24px; height: 24px;
            flex-shrink: 0;
            margin: -3px -3px -3px 0;
            display: inline-flex; align-items: center; justify-content: center;
            background: transparent; border: none; cursor: pointer;
            /* 1.25em of the hint bar's 12px = the original 15px (em compounds, PER-73) */
            color: inherit; font-size: 1.25em; line-height: 1;
            font-family: inherit;
            border-radius: 6px;
            transition: background-color 0.15s;
        }
        .tm-hintbar-x:hover { background: rgba(148, 163, 184, 0.18); }
        .tm-hintbar-x:focus-visible { outline: 2px solid #2f7dfa; outline-offset: 1px; }

        .tm-head, .tm-hintbar, .tm-draftbar, .tm-foot { flex-shrink: 0; }

        .tm-body {
            padding: 16px;
            flex: 1 1 auto;
            min-height: 0;
            /* Positioned, so absolutely placed descendants (visually hidden
               text) are clipped with the scrolled form instead of making the
               backdrop scrollable (RD-6). */
            position: relative;
            overflow-y: auto;
            overscroll-behavior: contain;
            scrollbar-width: thin;
            scrollbar-color: rgba(148, 163, 184, 0.3) transparent;
        }
        .tm-body::-webkit-scrollbar { width: 4px; }
        .tm-body::-webkit-scrollbar-thumb {
            background: rgba(148, 163, 184, 0.3);
            border-radius: 4px;
        }

        .tm-row { display: flex; gap: 10px; }
        .tm-field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 12px; flex: 1; min-width: 0; }

        /* Micro-label. :not(.tm-check) keeps the checkbox row's own <label>
           — a direct child of .tm-field too — out of the uppercase scale.
           --text-muted rather than --text-dim: #8391a8 on the #111a27 panel
           is 4.13:1, under the 4.5:1 bar for 10px text. #8b9ab3 is 6.07:1. */
        .tm-field > label:not(.tm-check) {
            font-size: 0.625em;
            font-weight: 600;
            letter-spacing: 0.08em;
            text-transform: uppercase;
            line-height: 1.35;
            color: #8b9ab3;
        }

        .tm-field input[type="text"],
        .tm-field input[type="number"],
        .tm-field select,
        .tm-field textarea {
            width: 100%;
            background: #0b1018;
            border: 1px solid rgba(148, 163, 184, 0.12);
            color: #e7eefb;
            border-radius: 8px;
            font-size: 0.78125em;
            font-family: inherit;
            outline: none;
            transition: border-color 0.2s, box-shadow 0.2s;
        }

        .tm-field input[type="text"],
        .tm-field input[type="number"],
        .tm-field select {
            height: 32px;
            padding: 0 10px;
        }

        .tm-field textarea {
            padding: 8px 10px;
            font-family: ui-monospace, 'SF Mono', 'Cascadia Code', Consolas, 'Liberation Mono', Menlo, monospace;
            font-size: 0.75em;
            line-height: 1.5;
            resize: vertical;
        }

        .tm-field input::placeholder,
        .tm-field textarea::placeholder { color: #8391a8; opacity: 1; }

        .tm-field input[type="text"]:focus,
        .tm-field input[type="number"]:focus,
        .tm-field select:focus,
        .tm-field textarea:focus {
            border-color: #2f7dfa;
            box-shadow: 0 0 0 3px rgba(47, 125, 250, 0.18);
        }

        .tm-hint { font-size: 0.6875em; color: #8b9ab3; line-height: 1.45; }
        .tm-note-line { margin: -4px 0 12px; }
        .tm-enabled-field { gap: 2px; }
        .tm-enabled-field .tm-hint { padding-left: 24px; }
        .tm-hint code {
            font-family: ui-monospace, 'SF Mono', 'Cascadia Code', Consolas, 'Liberation Mono', Menlo, monospace;
            font-size: 1em;
        }

        /* F4: a code listing, not prose — kept left-to-right, unwrapped. */
        .tm-field textarea.tm-code {
            direction: ltr;
            text-align: left;
            white-space: pre;
            overflow-x: auto;
            tab-size: 2;
        }

        /* F4: a heads-up, not an error: amber-tinted, main text colour so the
           contrast does not depend on the tint. */
        .tm-note {
            padding: 7px 10px;
            border-radius: 8px;
            font-size: 0.75em;
            line-height: 1.45;
            color: #e7eefb;
            background: rgba(245, 158, 11, 0.14);
            border: 1px solid rgba(245, 158, 11, 0.4);
        }
        .tm-note[hidden] { display: none; }

        /* PER-77: required-field marker (the glyph, not the colour, carries
           the meaning; aria-required carries it for assistive tech) and the
           per-field error that aria-describedby points at. */
        .tm-req { color: #f87171; font-weight: 700; margin-left: 0.25em; }
        .tm-legend { font-size: 0.6875em; color: #8b9ab3; line-height: 1.45; margin-bottom: 12px; }
        .tm-field-err { font-size: 0.6875em; color: #f87171; line-height: 1.45; }
        .tm-field [aria-invalid="true"] { border-color: #f87171 !important; }

        /* B2-F7: the title of a group of controls (a row of inputs, a set of
           checkboxes). A <span>, because a <label> must point at one control;
           the group's role and aria-labelledby carry it to assistive tech.
           Same micro-label scale as .tm-field > label. */
        .tm-glabel {
            font-size: 0.625em;
            font-weight: 600;
            letter-spacing: 0.08em;
            text-transform: uppercase;
            line-height: 1.35;
            color: #8b9ab3;
        }
        .tm-checks { display: flex; flex-wrap: wrap; gap: 4px 16px; }
        /* Inputs inside a group sit in a row of their own; the group's hint
           follows, so they need less room below than a field of their own. */
        .tm-subrow .tm-field { margin-bottom: 4px; }
        /* P6-5: Match / Operator / Case sensitive, under the URL pattern. The
           checkbox sits level with the selects, not with their labels. */
        .tm-url-cond { flex-wrap: wrap; align-items: flex-end; }
        .tm-url-cond .tm-field { flex: 1 1 7em; }
        .tm-url-cond .tm-url-case { justify-content: flex-end; min-height: 30px; }

        /* B2-F10: "Try a URL". The result region has no font size of its own
           (its children carry theirs), so the amber .tm-note inside it is not
           shrunk twice — em compounds (PER-73). */
        .tm-try-actions { display: flex; align-items: center; gap: 10px; }
        .tm-try-result { display: flex; flex-direction: column; gap: 6px; }
        .tm-try-result:empty { display: none; }
        .tm-try-sum, .tm-try-net { font-size: 0.75em; line-height: 1.45; }
        .tm-try-sum { font-weight: 600; }
        .tm-try-list {
            list-style: none;
            display: flex; flex-direction: column; gap: 3px;
            font-size: 0.75em; line-height: 1.45;
        }
        .tm-try-list li { display: flex; gap: 8px; align-items: baseline; }
        .tm-try-mark { flex-shrink: 0; width: 1em; font-weight: 700; text-align: center; }
        .tm-try-ok { color: #6ee7a0; }
        .tm-try-no { color: #f87171; }
        /* Visually hidden, still read: the glyph alone must not carry pass/fail. */
        .tm-sr {
            position: absolute;
            width: 1px; height: 1px;
            margin: -1px; padding: 0;
            overflow: hidden;
            clip: rect(0 0 0 0);
            white-space: nowrap;
            border: 0;
        }
        .tm-more summary {
            font-size: 0.6875em;
            color: #8b9ab3;
            cursor: pointer;
            padding: 2px 0;
            border-radius: 4px;
        }
        .tm-more summary:focus-visible { outline: 2px solid #2f7dfa; outline-offset: 2px; }
        .tm-more[open] summary { margin-bottom: 8px; }

        /* PER-64: header / query rows. A title line with the JSON toggle, then
           one line per row that wraps on a narrow screen rather than scrolling
           sideways. The inputs inherit the .tm-field control styles. */
        .tm-kv-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        .tm-kv-head .tm-check { min-height: 20px; font-size: 0.6875em; }
        .tm-kv-rows { display: flex; flex-direction: column; gap: 6px; }
        .tm-kv-rows[hidden], .tm-kv-add[hidden], .tm-field textarea[hidden] { display: none; }
        .tm-kv-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
        .tm-kv-row .tm-kv-name,
        .tm-kv-row .tm-kv-value { flex: 1 1 8em; min-width: 0; width: auto; }
        .tm-kv-row .tm-kv-op { flex: 0 0 6.5em; width: 6.5em; }
        .tm-kv-row .tm-btn { flex: 0 0 auto; }
        .tm-kv-row input:disabled { opacity: 0.55; }
        .tm-kv-add { align-self: flex-start; margin-top: 2px; }

        /* B3-GROUPS / PER-65 / PER-61: the group hint, the whole-site warning
           (a .tm-note under the URL) and the Versions list. */
        .tm-versions-list { list-style: none; display: flex; flex-direction: column; gap: 6px; margin-bottom: 6px; }
        .tm-versions-list li {
            display: flex; align-items: center; justify-content: space-between; gap: 10px;
            padding: 6px 8px; border-radius: 8px;
            border: 1px solid rgba(148, 163, 184, 0.12);
        }
        .tm-version-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 0.75em; line-height: 1.4; }
        .tm-version-diff { color: #8b9ab3; overflow-wrap: anywhere; }
        .tm-versions { margin-bottom: 12px; }
        .tm-versions[hidden] { display: none; }
        .tm-versions .tm-hint { display: block; margin-bottom: 8px; }

        /* PER-60: the captured-response panel's toggle is a text button, not a
           boxed one; the caret is CSS (decoration), the state is aria-expanded. */
        .tm-ref-toggle {
            align-self: flex-start;
            display: inline-flex; align-items: center; gap: 6px;
            background: transparent; border: none; cursor: pointer;
            padding: 2px 4px; margin-left: -4px;
            border-radius: 4px;
            font-family: inherit;
            font-size: 0.625em; font-weight: 600;
            letter-spacing: 0.08em; text-transform: uppercase; line-height: 1.35;
            color: #8b9ab3;
        }
        .tm-ref-toggle:hover { color: #e7eefb; }
        .tm-ref-toggle:focus-visible { outline: 2px solid #2f7dfa; outline-offset: 2px; }
        .tm-ref-caret::before { content: '\\25BE'; }
        .tm-ref-toggle[aria-expanded="false"] .tm-ref-caret::before { content: '\\25B8'; }
        .tm-ref-region { display: flex; flex-direction: column; gap: 5px; }
        .tm-ref-region[hidden] { display: none; }
        .tm-field textarea.tm-code[readonly] { cursor: text; }

        .tm-check {
            display: flex; align-items: center; gap: 8px;
            min-height: 24px;
            font-size: 0.78125em;
            font-weight: 500;
            color: #e7eefb;
            cursor: pointer;
        }
        .tm-check input {
            width: 16px; height: 16px;
            flex-shrink: 0;
            accent-color: #1e63f5;
            cursor: pointer;
        }
        .tm-check input:focus-visible { outline: 2px solid #2f7dfa; outline-offset: 2px; }

        .tm-foot {
            display: flex; justify-content: flex-end; gap: 8px;
            padding: 12px 16px;
            border-top: 1px solid rgba(148, 163, 184, 0.09);
        }

        .tm-btn {
            display: inline-flex; align-items: center; justify-content: center;
            height: 32px;
            padding: 0 14px;
            border-radius: 8px;
            font-size: 0.78125em;
            font-weight: 600;
            font-family: inherit;
            cursor: pointer;
            border: 1px solid transparent;
            transition: background-color 0.15s, border-color 0.15s, color 0.15s;
        }
        .tm-btn:focus-visible { outline: 2px solid #2f7dfa; outline-offset: 2px; }
        .tm-btn:disabled { opacity: 0.6; cursor: default; }

        /* White label => the AA-safe accent, never #2f7dfa (3.86:1 as a fill). */
        .tm-btn-primary { background: linear-gradient(135deg, #1e63f5, #0e7490); color: #fff; }
        .tm-btn-primary:hover:not(:disabled) { background: linear-gradient(135deg, #1d4fd7, #0c6179); }

        .tm-btn-secondary {
            background: rgba(148, 163, 184, 0.08);
            color: #e7eefb;
            border-color: rgba(148, 163, 184, 0.12);
        }
        .tm-btn-secondary:hover:not(:disabled) { background: rgba(148, 163, 184, 0.16); }

        .tm-error {
            display: none;
            margin-bottom: 12px;
            padding: 9px 11px;
            border-radius: 8px;
            font-size: 0.75em;
            line-height: 1.45;
            background: rgba(239, 68, 68, 0.12);
            color: #f87171;
            border: 1px solid rgba(239, 68, 68, 0.3);
            white-space: pre-line;
        }
        .tm-error.tm-show { display: block; }

        [data-types] { display: none; }
        [data-types].tm-visible { display: block; }
        .tm-row[data-types].tm-visible { display: flex; }
        /* .tm-field is a flex column; restore that when it is a [data-types]
           block being revealed, so its label/control gap still applies. */
        .tm-field[data-types].tm-visible { display: flex; }

        /* ── Light theme (class set on .tm-backdrop by applySettings) ──────── */
        .tm-light { color-scheme: light; background: rgba(15, 23, 42, 0.32); }
        .tm-light .tm-panel {
            background: #ffffff;
            color: #101828;
            border-color: #e6ebf2;
            box-shadow: 0 6px 20px rgba(15, 23, 42, 0.14);
        }
        .tm-light .tm-head { border-bottom-color: #eef1f6; }
        .tm-light .tm-foot { border-top-color: #eef1f6; }
        .tm-light .tm-title { color: #101828; }
        .tm-light .tm-field > label:not(.tm-check),
        .tm-light .tm-glabel { color: #5d6a80; }
        .tm-light .tm-hint,
        .tm-light .tm-legend { color: #5d6a80; }
        .tm-light .tm-note {
            color: #101828;
            background: rgba(217, 119, 6, 0.1);
            border-color: rgba(217, 119, 6, 0.4);
        }
        .tm-light .tm-req,
        .tm-light .tm-field-err { color: #b91c1c; }
        .tm-light .tm-try-ok { color: #15803d; }
        .tm-light .tm-try-no { color: #b91c1c; }
        .tm-light .tm-more summary { color: #5d6a80; }
        .tm-light .tm-version-diff { color: #5d6a80; }
        .tm-light .tm-versions-list li { border-color: #e6ebf2; }
        .tm-light .tm-ref-toggle { color: #5d6a80; }
        .tm-light .tm-ref-toggle:hover { color: #101828; }
        .tm-light .tm-field [aria-invalid="true"] { border-color: #b91c1c !important; }
        .tm-light .tm-check { color: #101828; }
        .tm-light .tm-x { color: #5d6a80; }
        .tm-light .tm-x:hover { background: rgba(15, 23, 42, 0.07); color: #101828; }
        .tm-light .tm-field input[type="text"],
        .tm-light .tm-field input[type="number"],
        .tm-light .tm-field select,
        .tm-light .tm-field textarea {
            background: #f4f6fa; color: #101828; border-color: #e6ebf2;
        }
        .tm-light .tm-field input::placeholder,
        .tm-light .tm-field textarea::placeholder { color: #667383; }
        .tm-light .tm-hintbar {
            background: rgba(30, 99, 245, 0.07);
            color: #101828;
            border-color: rgba(30, 99, 245, 0.22);
        }
        .tm-light .tm-draftbar {
            background: rgba(30, 99, 245, 0.07);
            color: #101828;
            border-color: rgba(30, 99, 245, 0.22);
        }
        .tm-light .tm-hintbar-x:hover { background: rgba(15, 23, 42, 0.07); }
        .tm-light .tm-error {
            background: rgba(220, 38, 38, 0.08);
            color: #b91c1c;
            border-color: rgba(220, 38, 38, 0.22);
        }
        .tm-light .tm-btn-secondary {
            background: rgba(15, 23, 42, 0.05);
            color: #101828;
            border-color: #e6ebf2;
        }
        .tm-light .tm-btn-secondary:hover:not(:disabled) { background: rgba(15, 23, 42, 0.09); }
        .tm-light .tm-body { scrollbar-color: rgba(15, 23, 42, 0.22) transparent; }
        .tm-light .tm-body::-webkit-scrollbar-thumb { background: rgba(15, 23, 42, 0.22); }

        /* ── Motion / forced colours ───────────────────────────────────── */
        @media (prefers-reduced-motion: reduce) {
            .tm-backdrop,
            .tm-backdrop *,
            .tm-backdrop *::before,
            .tm-backdrop *::after {
                transition-duration: 0.01ms !important;
                animation-duration: 0.01ms !important;
                animation-iteration-count: 1 !important;
            }
        }

        @media (forced-colors: active) {
            .tm-panel,
            .tm-error,
            .tm-note,
            .tm-hintbar,
            .tm-draftbar,
            .tm-btn,
            .tm-field input[type="text"],
            .tm-field input[type="number"],
            .tm-field select,
            .tm-field textarea {
                border-color: CanvasText;
            }
        }
    `;

        return _stylesCache;
    }

    // P6-1: the code field's hint and placeholder for each "Code receives"
    // choice. A hint is text with its argument names as <code>: markup here,
    // DOM nodes when the controller swaps it (fillCodeHint).
    const CODE_HINT = {
        request: ['Body of an async function. ', ['request'], ' has url, method, headers, body, json. Return a body or {status, headers, body}.'],
        response: ['Body of an async function. ', ['request'], ' has url, method, headers, body, json; ', ['response'],
            ', the real response, has url, status, statusText, headers, body, json. Return a new body, or {status, headers, body} to change only those; undefined leaves the real response as it is.']
    };
    const CODE_PLACEHOLDER = {
        request: 'return { status: 200, body: { id: 1 } };',
        response: 'return { ...response.json, patched: true };'
    };

    function codeHintMarkup(parts) {
        return parts.map((part) => (Array.isArray(part) ? `<code>${part[0]}</code>` : part)).join('');
    }

    /**
     * PER-64: one row-editor field. The rows are built by the controller; the
     * JSON view is the textarea the field always had (same id), hidden until
     * the toggle ("JSON") is ticked. `tm-field` + data-types so it shows with
     * its rule type; the wrapper id is "<id>Field".
     */
    function kvMarkup(key) {
        const cfg = KV_FIELDS[key];
        const described = cfg.hint ? ` aria-describedby="${key}Hint"` : '';
        const hint = cfg.hint ? `<span class="tm-hint" id="${key}Hint">${cfg.hint}</span>` : '';
        return `
              <div class="tm-field" id="${key}Field" data-types="${cfg.types}" data-kv="${key}" role="group" aria-labelledby="${key}Label"${described}>
                <div class="tm-kv-head">
                  <span class="tm-glabel" id="${key}Label">${cfg.title}</span>
                  <label class="tm-check"><input type="checkbox" id="${key}Json" data-kv-toggle="${key}"> JSON</label>
                </div>
                <div class="tm-kv-rows" id="${key}Rows"></div>
                <button type="button" class="tm-btn tm-btn-secondary tm-kv-add" id="${key}Add" aria-labelledby="${key}Add ${key}Label">${cfg.add}</button>
                <textarea id="${key}" data-kv-json hidden rows="3" spellcheck="false" autocapitalize="off" autocomplete="off" dir="ltr" aria-label="${cfg.title.replace(' (optional)', '')} as JSON" placeholder='${cfg.placeholder}'${described}></textarea>
                ${hint}
                <span class="tm-field-err" id="${key}Msg" role="alert" hidden></span>
              </div>`;
    }

    function markup() {
        const typeOptions = RULE_TYPES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
        const methodOptions = METHODS.map(m => `<option value="${m}">${m === '*' ? 'Any (*)' : m}</option>`).join('');

        // Read from the shared definition (src/templates.js) rather than a
        // second copy, so options and overlay can never drift apart on these.
        const templates = (global.SpliceTapTemplates && global.SpliceTapTemplates.listTemplates())
            || [];
        const templateOptions = ['<option value="">Blank rule</option>']
            .concat(templates.map((t) => `<option value="${t.id}" title="${t.description}">${t.label}</option>`))
            .join('');

        // B2-F10: the "Try a URL" selects. An empty method means the rule's own;
        // an empty type leaves the resource type unsaid.
        const tryMethodOptions = ['<option value="">Rule\'s method</option>']
            .concat(METHODS.filter((m) => m !== '*').map((m) => `<option value="${m}">${m}</option>`))
            .join('');
        const tryTypeOptions = ['<option value="">Not specified</option>']
            .concat(RESOURCE_TYPES.map(([v, l]) => `<option value="${v}">${l}</option>`))
            .join('');

        // B2-F7: one labelled checkbox per resource type.
        const resourceTypeBoxes = RESOURCE_TYPES
            .map(([v, l]) => `<label class="tm-check"><input type="checkbox" id="tmRt_${v}" data-group="tmResourceTypes" value="${v}"> ${l}</label>`)
            .join('');

        // PER-77: the marker is decoration for sighted users; aria-required
        // on the control is what assistive tech reads.
        const REQ = '<span class="tm-req" aria-hidden="true">*</span>';

        // PER-78: dir="ltr" on the root, not just direction in the host CSS,
        // so native controls and bidi text resolve left-to-right on an RTL page.
        return `
        <div class="tm-backdrop" part="backdrop" dir="ltr">
          <div class="tm-panel" role="dialog" aria-modal="true" aria-labelledby="tmTitle">
            <div class="tm-head">
              <div class="tm-brand">
                <div class="tm-logo">
                  <svg viewBox="0 0 128 128" aria-hidden="true" focusable="false">
                    <defs>
                      <linearGradient id="tmLogo" x1="0" y1="0" x2="1" y2="1">
                        <stop offset="0%" stop-color="#1e63f5" />
                        <stop offset="100%" stop-color="#0bbcd4" />
                      </linearGradient>
                    </defs>
                    <rect x="0" y="0" width="128" height="128" rx="30" fill="url(#tmLogo)" />
                    <circle cx="28" cy="44" r="6.5" fill="#fff" opacity="0.5" />
                    <circle cx="52" cy="44" r="6.5" fill="#fff" opacity="0.5" />
                    <circle cx="76" cy="44" r="6.5" fill="#fff" opacity="0.5" />
                    <path d="M88 32 L100 44 L88 56" fill="none" stroke="#fff" stroke-width="11" stroke-linecap="round" stroke-linejoin="round" opacity="0.5" />
                    <path d="M100 86 L44 86" fill="none" stroke="#fff" stroke-width="14" stroke-linecap="round" />
                    <path d="M42 72 L28 86 L42 100" fill="none" stroke="#fff" stroke-width="14" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </div>
                <h2 class="tm-title" id="tmTitle">New Rule</h2>
              </div>
              <button type="button" class="tm-x" id="tmClose" title="Close" aria-label="Close editor">&times;</button>
            </div>

            <div class="tm-hintbar" id="tmHintBar" hidden>
              <span class="tm-hintbar-text">SpliceTap opens this editor over your current page. Press Esc or click outside to close it.</span>
              <button type="button" class="tm-hintbar-x" id="tmHintClose" aria-label="Dismiss tip">&times;</button>
            </div>

            <!-- PER-63: offered when the editor opens and a draft of an unsaved
                 rule was kept (the page was reloaded, say). The text goes into
                 the live region a moment after the bar is shown, as the toast
                 does, so a screen reader says it. -->
            <div class="tm-draftbar" id="tmDraftBar" role="group" aria-labelledby="tmDraftText" hidden>
              <span class="tm-draftbar-text" id="tmDraftText" role="status" aria-live="polite"></span>
              <span class="tm-draftbar-actions">
                <button type="button" class="tm-btn tm-btn-primary" id="tmDraftRestore">Restore</button>
                <button type="button" class="tm-btn tm-btn-secondary" id="tmDraftDiscard">Discard</button>
              </span>
            </div>

            <div class="tm-body">
              <!-- A11Y-6: role="alert" so validation failures are announced.
                 This is the primary editor — every documented way to create a
                 rule opens it — yet it was the one surface where a screen
                 reader user got no feedback at all on a failed save, while the
                 options-page fallback announced correctly. -->
            <div class="tm-error" id="tmError" role="alert" aria-live="assertive"></div>

              <div class="tm-legend">${REQ} Required field</div>

              <!-- PROD-3: the README advertises these presets as the fast path
                   to a first rule, but they existed only on the options page,
                   which none of the documented entry points open. -->
              <div class="tm-row">
                <div class="tm-field tm-field-wide">
                  <label for="tmTemplate">Start from a template</label>
                  <select id="tmTemplate">${templateOptions}</select>
                </div>
              </div>

              <div class="tm-row">
                <div class="tm-field">
                  <label for="tmType">Rule Type</label>
                  <select id="tmType">${typeOptions}</select>
                </div>
                <div class="tm-field">
                  <label for="tmName">Rule Name${REQ}</label>
                  <input type="text" id="tmName" placeholder="e.g. User Profile API" aria-required="true">
                </div>
              </div>

              <!-- RD-1: the on/off switch sits with the name, not at the foot of
                   a long form where a saved-off rule goes unnoticed. -->
              <div class="tm-field tm-enabled-field">
                <label class="tm-check"><input type="checkbox" id="tmEnabled" checked aria-describedby="tmEnabledHint"> Rule enabled</label>
                <span class="tm-hint" id="tmEnabledHint">A rule that is off is saved but does nothing.</span>
              </div>

              <div class="tm-row">
                <div class="tm-field" style="flex:1">
                  <label for="tmMethod">Method</label>
                  <select id="tmMethod">${methodOptions}</select>
                </div>
                <div class="tm-field" style="flex:3">
                  <label for="tmUrl">URL Pattern${REQ}</label>
                  <input type="text" id="tmUrl" placeholder="*/api/users*" aria-required="true" aria-describedby="tmUrlHint">
                  <!-- P6-5: what the pattern is compared with, and how. The
                       defaults read it as before: the whole URL, its kind
                       taken from its syntax, case-insensitive. -->
                  <div class="tm-row tm-subrow tm-url-cond">
                    <div class="tm-field">
                      <label for="tmUrlKey">Match</label>
                      <select id="tmUrlKey" aria-describedby="tmUrlHint">
                        <option value="url">URL</option>
                        <option value="host">Host</option>
                        <option value="path">Path</option>
                      </select>
                    </div>
                    <div class="tm-field">
                      <label for="tmUrlOp">Operator</label>
                      <select id="tmUrlOp" aria-describedby="tmUrlHint">
                        <option value="auto">Auto</option>
                        <option value="equals">Equals</option>
                        <option value="contains">Contains</option>
                        <option value="wildcard">Wildcard</option>
                        <option value="regex">Regex</option>
                      </select>
                    </div>
                    <div class="tm-field tm-url-case">
                      <label class="tm-check"><input type="checkbox" id="tmUrlCase" aria-describedby="tmUrlHint"> Case sensitive</label>
                    </div>
                  </div>
                  <span class="tm-hint" id="tmUrlHint">Use * for wildcards, or wrap in /.../ for regex.</span>
                  <!-- PER-61: shown instead of saving a mock or block rule that answers a whole site. -->
                  <div class="tm-note" id="tmWholeSite" role="alert" hidden></div>
                </div>
              </div>

              <!-- RD-9: header and query rules reach fetch/XHR by default; the
                   page load itself is a "document" request. -->
              <div class="tm-note-line tm-hint" id="tmPagesHint" data-types="headers queryparams">Applies to fetch/XHR. Tick Pages under resource types to change page loads too.</div>

              <!-- B3-GROUPS: which group the rule belongs to. The options come
                   from the background's list of groups (applySettings). -->
              <div class="tm-field">
                <label for="tmGroup">Group</label>
                <select id="tmGroup" aria-describedby="tmGroupHint"><option value="">No group</option></select>
                <span class="tm-hint" id="tmGroupHint">A group can be switched off to turn all its rules off at once. Groups are managed in the SpliceTap popup.</span>
              </div>

              <!-- B2-F7: limit the rule to requests made by certain sites. Any
                   rule type; one or several hostnames, subdomains included. -->
              <div class="tm-field">
                <label for="tmPageDomains">Only on these sites (optional)</label>
                <textarea id="tmPageDomains" rows="2" spellcheck="false" autocapitalize="off" autocomplete="off" dir="ltr" placeholder="example.com, app.example.com" aria-describedby="tmPageDomainsHint"></textarea>
                <span class="tm-hint" id="tmPageDomainsHint">Separate with commas or new lines (up to ${L().PAGE_DOMAINS_MAX}). A site includes its subdomains. Leave empty to apply on every site. Judged by the page that makes the request, not the URL it asks for.</span>
              </div>

              <!-- mock -->
              <div class="tm-row" data-types="mock">
                <div class="tm-field" id="tmStatusField">
                  <label for="tmStatus">Status Code</label>
                  <input type="number" id="tmStatus" value="200" min="${L().STATUS_MIN}" max="${L().STATUS_MAX}">
                </div>
                <div class="tm-field">
                  <label for="tmDelay">Delay (ms)</label>
                  <input type="number" id="tmDelay" value="0" min="${L().DELAY_MIN}" max="${L().DELAY_MAX}">
                </div>
                <div class="tm-field">
                  <label for="tmMode">Response Mode</label>
                  <select id="tmMode">
                    <option value="static">Static</option>
                    <option value="patch">Patch (merge into real)</option>
                    <option value="code">Code (JavaScript)</option>
                  </select>
                </div>
              </div>

              <!-- Match conditions apply to every rule the in-page interceptor
                   handles (mock, block, delay). They were shown for mocks
                   only, so editing a block or delay rule that carried them
                   (valid, and importable) silently dropped them on save. -->
              <div class="tm-field" data-types="mock block delay requestBody">
                <label for="tmGraphql">GraphQL Operation Name (optional)</label>
                <input type="text" id="tmGraphql" placeholder="e.g. getUsers">
              </div>

              ${kvMarkup('tmMatchHeaders')}

              <!-- B2-F7: match on a value in the request's JSON body. In the
                   page only, so it is shown where a rule can be handled there
                   (applyTypeVisibility decides: not for "all requests"). -->
              <div class="tm-field" data-types="mock block delay redirect requestBody" id="tmPayloadField" role="group" aria-labelledby="tmPayloadLegend">
                <span class="tm-glabel" id="tmPayloadLegend">Only when the request body has (optional)</span>
                <div class="tm-row tm-subrow">
                  <div class="tm-field" style="flex:2">
                    <label for="tmPayloadPath">JSON path</label>
                    <input type="text" id="tmPayloadPath" maxlength="${L().PAYLOAD_PATH_MAX}" placeholder="user.id or items.0.sku" spellcheck="false" autocapitalize="off" autocomplete="off" dir="ltr" aria-describedby="tmPayloadHint">
                  </div>
                  <div class="tm-field" style="flex:1">
                    <label for="tmPayloadOp">Comparison</label>
                    <select id="tmPayloadOp" aria-describedby="tmPayloadHint">
                      <option value="equals">equals</option>
                      <option value="contains">contains</option>
                    </select>
                  </div>
                  <div class="tm-field" style="flex:2">
                    <label for="tmPayloadValue">Value</label>
                    <input type="text" id="tmPayloadValue" maxlength="${L().PAYLOAD_VALUE_MAX}" placeholder="42" spellcheck="false" autocapitalize="off" autocomplete="off" dir="ltr" aria-describedby="tmPayloadHint">
                  </div>
                </div>
                <span class="tm-hint" id="tmPayloadHint">Compared as text against the value at that dot path in a JSON request body. A request whose body is not JSON never matches.</span>
              </div>

              <!-- PER-66: apply the rule to some of the matching calls only.
                   Same availability as the payload filter. -->
              <div class="tm-field" data-types="mock block delay redirect requestBody" id="tmCallField" role="group" aria-labelledby="tmCallLegend">
                <span class="tm-glabel" id="tmCallLegend">Which calls (optional)</span>
                <div class="tm-row tm-subrow">
                  <div class="tm-field" style="flex:2">
                    <label for="tmCallMode">Apply to</label>
                    <select id="tmCallMode" aria-describedby="tmCallHint">
                      <option value="">Every matching call</option>
                      <option value="first">Only the first N calls</option>
                      <option value="after">Every call after the first N</option>
                      <option value="every">Every Nth call</option>
                    </select>
                  </div>
                  <div class="tm-field" style="flex:1" id="tmCallNField">
                    <label for="tmCallN">N (${L().CALL_FILTER_N_MIN}&ndash;${L().CALL_FILTER_N_MAX})</label>
                    <input type="number" id="tmCallN" value="3" min="${L().CALL_FILTER_N_MIN}" max="${L().CALL_FILTER_N_MAX}" aria-describedby="tmCallHint">
                  </div>
                </div>
                <span class="tm-hint" id="tmCallHint">Counted per page, from when it loads; the count starts again when the page reloads or your rules change. Calls the rule skips go on to later rules.</span>
              </div>

              ${kvMarkup('tmResHeaders')}

              <!-- PER-60: the response a capture recorded, to copy from while
                   writing the body or patch. Read-only and collapsible; shown
                   only when the editor was opened with a referenceBody
                   (inline display:none until then: the field's own display
                   rule outranks [hidden]). -->
              <div class="tm-field" data-types="mock" id="tmRefField" style="display:none">
                <button type="button" class="tm-ref-toggle" id="tmRefToggle" aria-expanded="true" aria-controls="tmRefRegion"><span class="tm-ref-caret" aria-hidden="true"></span>Captured response</button>
                <div id="tmRefRegion" class="tm-ref-region">
                  <textarea id="tmRefBody" class="tm-code" rows="8" readonly dir="ltr" wrap="off" spellcheck="false" aria-labelledby="tmRefToggle" aria-describedby="tmRefHint"></textarea>
                  <span class="tm-hint" id="tmRefHint">Read-only: what the page received when it was captured. Select and copy from it.</span>
                </div>
              </div>

              <div class="tm-field" data-types="mock" id="tmBodyField">
                <label for="tmBody">Response Body</label>
                <textarea id="tmBody" rows="7" placeholder='{"id": 1, "name": "Test User"}'></textarea>
              </div>

              <div class="tm-field" data-types="mock" id="tmPatchField">
                <label for="tmPatch">Response Patch (JSON Merge Patch)</label>
                <textarea id="tmPatch" rows="7" placeholder='{"data": null}' aria-describedby="tmPatchHint"></textarea>
                <span class="tm-hint" id="tmPatchHint">Merged into the real response (RFC 7386). null deletes a key.</span>
              </div>

              <!-- B2-F8: patch mode keeps the real response's status; this
                   replaces it, and the real body is still patched. -->
              <div class="tm-field" data-types="mock" id="tmPatchStatusField">
                <label for="tmPatchStatus">Status override (optional)</label>
                <input type="number" id="tmPatchStatus" min="${L().STATUS_MIN}" max="${L().STATUS_MAX}" placeholder="keep the real status" aria-describedby="tmPatchStatusHint">
                <span class="tm-hint" id="tmPatchStatusHint">The page gets this status (${L().STATUS_MIN}&ndash;${L().STATUS_MAX}) with the patched real body. Leave empty to keep the real one.</span>
              </div>

              <!-- F4: a code response. The gate note is shown only once the
                   settings have been read and say code responses are off; the
                   rule can be saved either way. dir="ltr" and wrap="off" keep
                   the code a code listing on an RTL page too. -->
              <!-- P6-1: what the code receives. With the real response, the
                   request goes to the network first and the code works on
                   what came back; the hint under the code says which
                   arguments it has. -->
              <div class="tm-field" data-types="mock" id="tmCodeInputField">
                <label for="tmCodeInput">Code receives</label>
                <select id="tmCodeInput" aria-describedby="tmCodeInputHint">
                  <option value="request">the request</option>
                  <option value="response">the request and the real response</option>
                </select>
                <span class="tm-hint" id="tmCodeInputHint">With the real response, the request is sent first and your code runs on the response, read to its end. A response that is not text, is larger than 1 MiB, or has not ended within 30 s (an event stream never ends) is passed through unchanged. Try a URL checks matching only; it sends nothing, so it has no real response.</span>
              </div>

              <div class="tm-field" data-types="mock" id="tmCodeField">
                <label for="tmCode">Response Code (JavaScript)${REQ}</label>
                <div class="tm-note" id="tmCodeOffNote" hidden>Code responses are off &mdash; turn them on in SpliceTap Settings.</div>
                <textarea id="tmCode" class="tm-code" rows="9" aria-required="true" dir="ltr" wrap="off" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="${CODE_PLACEHOLDER.request}" aria-describedby="tmCodeHint tmCodeSecurity"></textarea>
                <span class="tm-hint" id="tmCodeHint">${codeHintMarkup(CODE_HINT.request)}</span>
                <span class="tm-hint" id="tmCodeSecurity">Runs inside the page you are testing.</span>
              </div>

              <!-- F3: modify request body -->
              <div class="tm-field" data-types="requestBody">
                <label for="tmReqMode">Body Change</label>
                <select id="tmReqMode" aria-describedby="tmReqModeHint">
                  <option value="static">Replace body</option>
                  <option value="patch">JSON patch</option>
                </select>
                <span class="tm-hint" id="tmReqModeHint">Changes the body of fetch/XHR requests that carry one, before any other rule is matched. GET and HEAD have no body, so they are not offered as methods.</span>
              </div>

              <div class="tm-field" data-types="requestBody" id="tmReqBodyField">
                <label for="tmReqBody">Request Body</label>
                <textarea id="tmReqBody" rows="7" placeholder='{"id": 1, "name": "Test User"}' aria-describedby="tmReqBodyHint"></textarea>
                <span class="tm-hint" id="tmReqBodyHint">Replaces the request's body. Placeholders like {{guid}}, {{timestamp}} and {{randomInt}} are filled in for a plain-text body.</span>
              </div>

              <div class="tm-field" data-types="requestBody" id="tmReqPatchField">
                <label for="tmReqPatch">Request Body Patch (JSON Merge Patch)</label>
                <textarea id="tmReqPatch" rows="7" placeholder='{"user": {"role": "admin"}}' aria-describedby="tmReqPatchHint"></textarea>
                <span class="tm-hint" id="tmReqPatchHint">Merged into the request's JSON body (RFC 7386). null deletes a key. A body that isn't a JSON object is left unchanged.</span>
              </div>

              <!-- delay -->
              <div class="tm-field" data-types="delay">
                <label for="tmDelayMs">Delay (ms)</label>
                <input type="number" id="tmDelayMs" value="1000" min="${L().DELAY_MS_MIN}" max="${L().DELAY_MS_MAX}" aria-describedby="tmDelayMsHint">
                <span class="tm-hint" id="tmDelayMsHint">Request passes through to the network after this delay.</span>
              </div>

              <!-- redirect -->
              <!-- P6-7: send the request somewhere else, or replace part of
                   its own URL (Replace String). -->
              <div class="tm-field" data-types="redirect">
                <label for="tmRedirectMode">Redirect</label>
                <select id="tmRedirectMode" aria-describedby="tmRedirectModeHint">
                  <option value="url">To a destination URL</option>
                  <option value="replace">Replace part of the URL</option>
                </select>
                <span class="tm-hint" id="tmRedirectModeHint">Replace changes the first place From is found in the request's URL. A request whose URL it would not change goes on as it is.</span>
              </div>
              <div class="tm-field" data-types="redirect" id="tmRedirectField">
                <label for="tmRedirect">Redirect Destination${REQ}</label>
                <input type="text" id="tmRedirect" placeholder="https://localhost:3000/api" aria-required="true" aria-describedby="tmRedirectHint">
                <span class="tm-hint" id="tmRedirectHint">If URL Pattern is a /regex/, use $1-$9 for capture groups.</span>
              </div>
              <div class="tm-field" data-types="redirect" id="tmReplaceField" role="group" aria-labelledby="tmReplaceLegend">
                <span class="tm-glabel" id="tmReplaceLegend">Replace part of the URL</span>
                <div class="tm-row tm-subrow">
                  <div class="tm-field">
                    <label for="tmReplaceFrom">From${REQ}</label>
                    <input type="text" id="tmReplaceFrom" placeholder="staging.example.com" aria-required="true" spellcheck="false" autocapitalize="off" autocomplete="off" dir="ltr" aria-describedby="tmReplaceHint">
                  </div>
                  <div class="tm-field">
                    <label for="tmReplaceTo">To</label>
                    <input type="text" id="tmReplaceTo" placeholder="localhost:3000" spellcheck="false" autocapitalize="off" autocomplete="off" dir="ltr" aria-describedby="tmReplaceHint">
                  </div>
                </div>
                <label class="tm-check"><input type="checkbox" id="tmReplaceRegex" aria-describedby="tmReplaceHint"> Regex (From is a regular expression; use $1-$9 and $&amp; in To)</label>
                <span class="tm-hint" id="tmReplaceHint">Case-insensitive unless Case sensitive is ticked. To may be empty, to remove what From finds. The result must be an http(s) URL; otherwise the request goes on unchanged and the log says why.</span>
              </div>

              <!-- F1: redirect and block reach fetch/XHR in the page; ticking
                   this also sends every other resource type through Chrome's
                   network layer (appliesTo: 'all'). -->
              <div class="tm-field" id="tmAppliesAllField" data-types="block redirect">
                <label class="tm-check"><input type="checkbox" id="tmAppliesAll" aria-describedby="tmAppliesAllHint"> Also apply to scripts, images, styles and pages</label>
                <span class="tm-hint" id="tmAppliesAllHint">fetch/XHR are handled in the page; everything else by Chrome's network layer.</span>
              </div>

              <!-- B2-F7: which resource types the network layer applies the
                   rule to. Shown where that is valid: headers and query
                   rules, and block/redirect once "all requests" is ticked
                   (applyTypeVisibility). None ticked means the default. -->
              <div class="tm-field" data-types="block redirect headers queryparams" id="tmResourceTypes" role="group" aria-labelledby="tmResourceTypesLabel">
                <span class="tm-glabel" id="tmResourceTypesLabel">Only these resource types (optional)</span>
                <div class="tm-checks">${resourceTypeBoxes}</div>
                <span class="tm-hint" id="tmResourceTypesHint">Leave all unticked for the default: every type for block and redirect, fetch/XHR and other for header and query rules. Fetch / XHR is also handled in the page for block and redirect.</span>
              </div>

              <!-- headers -->
              ${kvMarkup('tmHdrReq')}
              ${kvMarkup('tmHdrRes')}

              <!-- queryparams -->
              <div class="tm-field" data-types="queryparams">
                <label class="tm-check"><input type="checkbox" id="tmQpRemoveAll" aria-describedby="tmQpRemoveAllHint"> Remove all query parameters</label>
                <span class="tm-hint" id="tmQpRemoveAllHint">Strips the whole query string from matching requests. Parameters added below are then the only ones sent.</span>
              </div>
              ${kvMarkup('tmQpAdd')}
              ${kvMarkup('tmQpRemove')}

              <!-- B2-F10 / PER-59: ask the background whether this rule, as the
                   form describes it now (saved or not), would handle a given
                   request, and whether an earlier rule would get there first. -->
              <div class="tm-field" id="tmTry" role="group" aria-labelledby="tmTryLegend">
                <span class="tm-glabel" id="tmTryLegend">Try a URL</span>
                <div class="tm-row tm-subrow">
                  <div class="tm-field" style="flex:3">
                    <label for="tmTryUrl">URL to test (optional)</label>
                    <input type="text" id="tmTryUrl" placeholder="https://example.com/api/users/1" spellcheck="false" autocapitalize="off" autocomplete="off" dir="ltr" aria-describedby="tmTryHint">
                  </div>
                  <div class="tm-field" style="flex:1">
                    <label for="tmTryMethod">Method</label>
                    <select id="tmTryMethod" aria-describedby="tmTryHint">${tryMethodOptions}</select>
                  </div>
                </div>
                <details class="tm-more">
                  <summary>More about the request</summary>
                  <div class="tm-field">
                    <label for="tmTryPage">Made by the page (URL)</label>
                    <input type="text" id="tmTryPage" placeholder="https://app.example.com/dashboard" spellcheck="false" autocapitalize="off" autocomplete="off" dir="ltr">
                  </div>
                  <div class="tm-field">
                    <label for="tmTryType">Resource type</label>
                    <select id="tmTryType">${tryTypeOptions}</select>
                  </div>
                  <div class="tm-field">
                    <label for="tmTryBody">Request body</label>
                    <textarea id="tmTryBody" rows="2" spellcheck="false" dir="ltr" placeholder='{"user": {"id": 42}}'></textarea>
                  </div>
                </details>
                <div class="tm-try-actions">
                  <button type="button" class="tm-btn tm-btn-secondary" id="tmTryCheck">Check</button>
                </div>
                <span class="tm-hint" id="tmTryHint">Leave the URL empty to try one made up from the pattern. Nothing is sent to the network.</span>
                <!-- Polite live region: it exists (empty) before its text does, so a screen reader says the result. -->
                <div class="tm-try-result" id="tmTryResult" role="status" aria-live="polite"></div>
              </div>

              <!-- PER-65: earlier saved versions of this rule, in edit mode only.
                   Read when the disclosure opens (the background keeps the last
                   few); Restore saves one as the rule's current state. -->
              <details class="tm-more tm-versions" id="tmVersions" hidden>
                <summary id="tmVersionsSummary">Versions</summary>
                <span class="tm-hint" id="tmVersionsHint">Earlier saved versions of this rule, newest first. Restore replaces what is in the form with that version and saves it; the current version is kept in this list.</span>
                <ul class="tm-versions-list" id="tmVersionsList" aria-describedby="tmVersionsHint"></ul>
                <p class="tm-hint" id="tmVersionsStatus" role="status" aria-live="polite"></p>
              </details>
            </div>

            <div class="tm-foot">
              <button type="button" class="tm-btn tm-btn-secondary" id="tmCancel">Cancel</button>
              <button type="button" class="tm-btn tm-btn-primary" id="tmSave">Save Rule</button>
            </div>
          </div>
        </div>`;
    }

    /**
     * Create an editor controller. One per document is the expected use.
     *
     * @param {object} [options]
     * @param {'open'|'closed'} [options.shadowMode='closed'] Closed on web
     *        pages, so the page's own scripts cannot read field values or
     *        script a click on Save (S-1). An extension page has no hostile
     *        script to defend against, so it may use 'open'.
     * @param {Element} [options.mountPoint=document.documentElement]
     * @param {string|number} [options.draftKey] PER-63: how the background keys this
     *        editor's draft: "options" on the options page, the tab id in the
     *        framed in-page editor (SWS-2).
     * @param {function({saved: boolean, rule?: object})} [options.onClose]
     */
    function create(options = {}) {
        const shadowMode = options.shadowMode === 'open' ? 'open' : 'closed';
        const onClose = typeof options.onClose === 'function' ? options.onClose : () => {};

        let hostEl = null;
        let shadow = null;
        let editingRule = null;
        let previousActiveElement = null; // A-5: focus to restore on close
        let bodyWasInert = false;         // A-5: the page's own inert state, to restore
        let formDirty = false;            // A11Y-7: has the user typed anything?
        // A11Y-7: a second Escape discards. PER-84: it stays armed until the
        // next non-Escape input rather than for a fixed 4 s that nobody was told about.
        let closeArmed = false;
        let closeWarningShown = false;    // PER-84: the unsaved-changes message is what's in the error box
        let settings = null;              // F4: the extension settings, once read; null until then

        const $ = (id) => shadow && shadow.getElementById(id);
        const send = (message) => chrome.runtime.sendMessage(message);

        // PER-86: the hint under each of these fields, so aria-describedby can
        // point at it (and keep pointing at it when an error is added, PER-77).
        const FIELD_HINTS = {
            tmUrl: 'tmUrlHint',
            tmPatch: 'tmPatchHint',
            tmDelayMs: 'tmDelayMsHint',
            tmRedirect: 'tmRedirectHint',
            tmRedirectMode: 'tmRedirectModeHint', // P6-7
            tmReplaceFrom: 'tmReplaceHint',
            tmReplaceTo: 'tmReplaceHint',
            tmReplaceRegex: 'tmReplaceHint',
            tmUrlKey: 'tmUrlHint', // P6-5
            tmUrlOp: 'tmUrlHint',
            tmUrlCase: 'tmUrlHint',
            tmAppliesAll: 'tmAppliesAllHint',
            tmReqMode: 'tmReqModeHint',
            tmReqBody: 'tmReqBodyHint',
            tmReqPatch: 'tmReqPatchHint',
            tmCode: 'tmCodeHint tmCodeSecurity',
            tmCodeInput: 'tmCodeInputHint', // P6-1
            // B2-F7 / F8 / F9 / PER-66
            tmPageDomains: 'tmPageDomainsHint',
            tmResourceTypes: 'tmResourceTypesHint',
            tmPayloadPath: 'tmPayloadHint',
            tmPayloadOp: 'tmPayloadHint',
            tmPayloadValue: 'tmPayloadHint',
            tmPatchStatus: 'tmPatchStatusHint',
            tmCallMode: 'tmCallHint',
            tmCallN: 'tmCallHint',
            tmQpRemoveAll: 'tmQpRemoveAllHint',
            tmHdrReq: 'tmHdrReqHint',
            tmHdrRes: 'tmHdrResHint'
        };

        // ---- restorable drafts (PER-63) ------------------------------------
        // A dev-server reload used to throw away a half-written rule, and a
        // beforeunload prompt was the only safeguard. Now the form is mirrored
        // to the background while it is dirty (debounced), kept per tab in
        // chrome.storage.session — somewhere the page cannot read — and offered
        // back the next time the editor opens. The prompt is gone: a reload
        // loses nothing. The draft ends with the editor: saved, discarded or
        // closed.

        const DRAFT_DEBOUNCE_MS = 800;
        // Controls that are not part of the rule: a template pick is a one-off,
        // "Try a URL" is scratch input, the captured response is a reference.
        const DRAFT_SKIP = /^(tmTemplate|tmTry|tmRefBody)/;

        let draftTimer = null;
        let draftChain = Promise.resolve(); // draft messages go out in the order they were made
        let draftMayExist = false;          // one was saved, or one was offered: a clear is worth sending
        let pendingDraft = null;            // an offered draft that has been neither restored nor discarded
        let openSeq = 0;                    // which open() an answer from the background belongs to
        let saving = false;

        // An extension page may be asked for under an explicit key; a content
        // script is keyed by its tab, which the background knows from the sender.
        const draftMessage = (message) => (options.draftKey !== undefined
            ? Object.assign(message, { tabId: options.draftKey })
            : message);

        function queueDraftMessage(message) {
            draftChain = draftChain
                .then(() => send(draftMessage(message)))
                .catch(() => {}); // a draft is a convenience; never let one break the editor
            return draftChain;
        }

        /** The form as plain data: each control's value by id, and the rule being edited. */
        function captureDraft() {
            kvSyncJson(); // PER-64: lists shown as rows are kept as their JSON
            const values = {};
            shadow.querySelectorAll('input, select, textarea').forEach((el) => {
                if (!el.id || DRAFT_SKIP.test(el.id)) return;
                values[el.id] = el.type === 'checkbox' ? el.checked : el.value;
            });
            return { v: 1, name: values.tmName || '', editingRule, values };
        }

        function flushDraft() {
            clearTimeout(draftTimer);
            draftTimer = null;
            if (!shadow || !formDirty || saving) return;
            draftMayExist = true;
            queueDraftMessage({ type: 'saveEditorDraft', draft: captureDraft() });
        }

        function scheduleDraft() {
            clearTimeout(draftTimer);
            draftTimer = setTimeout(flushDraft, DRAFT_DEBOUNCE_MS);
        }

        /** The draft's work is over: stop the timer, and remove it if one may be stored. */
        function endDraft() {
            clearTimeout(draftTimer);
            draftTimer = null;
            pendingDraft = null;
            openSeq++; // an answer to a getEditorDraft still in flight is stale
            if (draftMayExist) {
                draftMayExist = false;
                queueDraftMessage({ type: 'clearEditorDraft' });
            }
        }

        // A reload can come within the debounce window; hand over what there is.
        function onPageHide() {
            if (draftTimer !== null) flushDraft();
        }

        function markDirty() {
            formDirty = true;
            scheduleDraft();
        }

        function mountPoint() {
            return options.mountPoint || document.documentElement;
        }

        function ensureHost() {
            if (hostEl && hostEl.isConnected) return;

            hostEl = document.createElement('div');
            hostEl.id = HOST_ID;
            // S-1: in 'closed' mode `hostEl.shadowRoot` is null to the page's
            // scripts; the real reference lives only in this closure. Not
            // airtight — a page that patched attachShadow before this ran
            // could still intercept it — but that residual risk is accepted.
            shadow = hostEl.attachShadow({ mode: shadowMode });

            const style = document.createElement('style');
            style.textContent = getStyles();
            shadow.appendChild(style);

            const wrap = document.createElement('div');
            wrap.innerHTML = markup();
            shadow.appendChild(wrap);

            mountPoint().appendChild(hostEl);

            $('tmClose').addEventListener('click', () => close(false));
            $('tmCancel').addEventListener('click', () => close(false));
            // S-1 (defence in depth): also refuse any non-user-generated click.
            $('tmSave').addEventListener('click', (e) => {
                if (!e.isTrusted) return;
                save();
            });
            $('tmTemplate').addEventListener('change', (e) => {
                const id = e.target.value;
                if (id) applyTemplate(id);
                e.target.value = ''; // a template is a starting point, not a mode
            });
            $('tmType').addEventListener('change', () => applyTypeVisibility());
            $('tmMode').addEventListener('change', () => applyTypeVisibility());
            $('tmCodeInput').addEventListener('change', refreshCodeInput); // P6-1
            $('tmReqMode').addEventListener('change', () => applyTypeVisibility());
            // B2-F7 / PER-66: ticking "all requests" decides which of the
            // resource-type, payload and call-filter fields can apply; the
            // call filter's number only matters once a mode is chosen.
            $('tmAppliesAll').addEventListener('change', () => applyTypeVisibility());
            $('tmRedirectMode').addEventListener('change', () => applyTypeVisibility()); // P6-7
            $('tmUrlKey').addEventListener('change', () => refreshUrlCondition()); // P6-5
            $('tmUrlOp').addEventListener('change', () => refreshUrlCondition());
            $('tmCallMode').addEventListener('change', () => applyTypeVisibility());
            wireKv(); // PER-64
            // PER-65: the history is read when the disclosure is opened.
            $('tmVersions').addEventListener('toggle', () => { if ($('tmVersions') && $('tmVersions').open) loadVersions(); });
            $('tmHintClose').addEventListener('click', dismissHint);
            // PER-63: answer the offer of a kept draft.
            $('tmDraftRestore').addEventListener('click', () => { if (pendingDraft) restoreDraft(pendingDraft); });
            $('tmDraftDiscard').addEventListener('click', discardDraft);
            window.addEventListener('pagehide', onPageHide);
            // PER-60: collapse / expand the captured response.
            $('tmRefToggle').addEventListener('click', () => {
                setReferenceOpen($('tmRefToggle').getAttribute('aria-expanded') !== 'true');
            });
            // B2-F10: not a trusted-click matter like Save: it changes nothing.
            $('tmTryCheck').addEventListener('click', tryUrl);
            $('tmTryUrl').addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    tryUrl();
                }
            });

            // Close on backdrop click (but not when clicking inside the panel).
            shadow.querySelector('.tm-backdrop').addEventListener('click', (e) => {
                if (e.target.classList.contains('tm-backdrop')) requestClose();
            });

            // A11Y-7: track whether the form has been touched, so an accidental
            // dismissal can be told apart from a deliberate one.
            const panel = shadow.querySelector('.tm-panel');
            const onEdit = (e) => {
                // B2-F10: what is typed into "Try a URL" is not part of the rule.
                if (e.target && e.target.closest && e.target.closest('#tmTry')) return;
                // PER-64: switching a list between rows and JSON changes the view, not the rule.
                if (e.target && e.target.dataset && e.target.dataset.kvToggle !== undefined) return;
                // PER-61: editing the pattern withdraws the whole-site warning.
                if (e.target && e.target.id === 'tmUrl') clearWholeSite();
                // PER-63: starting on something else answers the offer — "no" —
                // and the first draft saved after this replaces the old one.
                if (pendingDraft && !(e.target.closest && e.target.closest('#tmDraftBar'))) hideDraftOffer();
                markDirty();
                disarmClose();
                // PER-77: editing a field answers its error.
                // (A checkbox in a group answers its group's error.)
                if (e.target) {
                    const answered = (e.target.dataset && e.target.dataset.group) || e.target.id;
                    if (answered) clearFieldError(answered);
                }
            };
            panel.addEventListener('input', onEdit, true);
            panel.addEventListener('change', onEdit, true);
            // PER-84: a click inside the dialog is also "the next input". (Not
            // on the backdrop: clicking outside twice is how that discards.)
            panel.addEventListener('pointerdown', disarmClose, true);

            document.addEventListener('keydown', onKeydown, true);
        }

        /**
         * PROD-3: fill the form from a shared template definition. Only fields
         * the template specifies are written, so picking one after typing a
         * name keeps the name.
         */
        function applyTemplate(id) {
            const t = global.SpliceTapTemplates && global.SpliceTapTemplates.getTemplate(id);
            if (!t) return;

            const set = (elId, value) => {
                if (value === undefined || value === null) return;
                const el = $(elId);
                if (el) el.value = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
            };

            set('tmType', t.type);
            set('tmMethod', t.method);
            set('tmUrl', t.url);
            set('tmStatus', t.status);
            set('tmMode', t.mode);
            set('tmBody', t.body);
            set('tmPatch', t.patch);
            set('tmDelayMs', t.delayMs);
            set('tmRedirect', t.redirectDestination);
            // F3: the flat form of a template's requestBody object.
            set('tmReqMode', t.requestBodyMode);
            set('tmReqBody', t.requestBodyBody);
            set('tmReqPatch', t.requestBodyPatch);
            set('tmGraphql', t.graphqlOperation);
            set('tmHdrReq', t.headersModRequest);
            set('tmHdrRes', t.headersModResponse);
            // PER-64: the templates carry these as JSON text; show them as rows.
            for (const key of ['tmHdrReq', 'tmHdrRes']) {
                if ((key === 'tmHdrReq' ? t.headersModRequest : t.headersModResponse) !== undefined) {
                    $(key + 'Json').checked = false;
                    kvRestore(key);
                }
            }

            applyTypeVisibility();
            markDirty();
            clearError();
        }

        /**
         * A11Y-7: accidental dismissals (Escape, backdrop click) are ignored
         * while the form has unsaved input; Cancel still closes outright, and
         * a second Escape confirms — so nobody gets stuck.
         */
        function requestClose() {
            if (!formDirty || closeArmed) {
                close(false);
                return;
            }
            closeArmed = true;
            showError('You have unsaved changes. Press Escape again, or use Cancel, to discard them.');
            closeWarningShown = true;
        }

        /**
         * PER-84: the arming used to lapse after a hidden 4 s, so a slower
         * second Escape (a screen-reader user reading the message first)
         * silently went back to the warning. It now lasts until the next
         * input that is not Escape; the message is withdrawn with it, because
         * it would no longer be true.
         */
        function disarmClose() {
            if (!closeArmed) return;
            closeArmed = false;
            if (closeWarningShown) clearError();
        }

        function getFocusableElements() {
            if (!shadow) return [];
            const selector = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
            return Array.from(shadow.querySelectorAll(selector)).filter((el) => !el.disabled && el.offsetParent !== null);
        }

        function onKeydown(e) {
            if (!hostEl || !hostEl.isConnected) return;

            if (e.key === 'Escape') {
                e.stopPropagation();
                // PER-84: a held key must not stand in for the second press.
                if (!e.repeat) requestClose();
                return;
            }

            // PER-84: any other key (bare modifiers aside) is "the next input".
            if (!['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) disarmClose();

            // A-5: trap Tab/Shift+Tab within the dialog.
            if (e.key === 'Tab') {
                const focusable = getFocusableElements();
                if (!focusable.length) return;
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                const active = shadow.activeElement;

                if (e.shiftKey) {
                    if (active === first || !shadow.contains(active)) {
                        e.preventDefault();
                        last.focus();
                    }
                } else if (active === last || !shadow.contains(active)) {
                    e.preventDefault();
                    first.focus();
                }
            }
        }

        function applyTypeVisibility() {
            const type = $('tmType').value;
            shadow.querySelectorAll('[data-types]').forEach((el) => {
                el.classList.toggle('tm-visible', el.dataset.types.split(' ').includes(type));
            });
            if (type === 'mock') {
                const mode = $('tmMode').value;
                const patch = mode === 'patch';
                const code = mode === 'code';
                $('tmBodyField').classList.toggle('tm-visible', !patch && !code);
                $('tmPatchField').classList.toggle('tm-visible', patch);
                $('tmCodeField').classList.toggle('tm-visible', code);
                $('tmCodeInputField').classList.toggle('tm-visible', code); // P6-1
                refreshCodeInput();
                // Patch mode keeps the real response's status, so a Status Code
                // field there was a control with no effect: set 503 and the
                // page still got the real 200. Hidden while it cannot apply.
                // F4: a code response returns its own status and headers (200
                // and a guessed Content-Type unless it says otherwise), so the
                // same goes for both fields in code mode.
                // (Inline style: the field's own display rule outranks [hidden].)
                $('tmStatusField').style.display = patch || code ? 'none' : '';
                $('tmResHeadersField').style.display = code ? 'none' : '';
                // B2-F8: the one place patch mode can change the status.
                $('tmPatchStatusField').classList.toggle('tm-visible', patch);
            }
            if (type === 'requestBody') {
                const patch = $('tmReqMode').value === 'patch';
                $('tmReqBodyField').classList.toggle('tm-visible', !patch);
                $('tmReqPatchField').classList.toggle('tm-visible', patch);
            }
            if (type === 'redirect') { // P6-7
                const replace = $('tmRedirectMode').value === 'replace';
                $('tmRedirectField').classList.toggle('tm-visible', !replace);
                $('tmReplaceField').classList.toggle('tm-visible', replace);
            }
            refreshUrlCondition();

            // F3: a request with no body (GET, HEAD) has nothing to change, so
            // those methods are not offered. A rule switched over from one of
            // them falls back to Any (*), which the schema allows.
            const method = $('tmMethod');
            const bodyless = type === 'requestBody';
            for (const opt of method.options) {
                if (opt.value === 'GET' || opt.value === 'HEAD') {
                    opt.disabled = bodyless;
                    opt.hidden = bodyless;
                }
            }
            if (bodyless && (method.value === 'GET' || method.value === 'HEAD')) method.value = '*';

            // B2-F7 / PER-66: what "all requests" switches on and off. Resource
            // types are for the network layer; the payload and call filters
            // need the page's interceptor, so they go the other way.
            const appliesAll = APPLIES_TO_TYPES.includes(type) && $('tmAppliesAll').checked;
            $('tmResourceTypes').classList.toggle('tm-visible', resourceTypesApply(type, appliesAll));
            const inPage = inPageFiltersApply(type, appliesAll);
            $('tmPayloadField').classList.toggle('tm-visible', inPage);
            $('tmCallField').classList.toggle('tm-visible', inPage);
            $('tmCallNField').style.display = $('tmCallMode').value ? '' : 'none';

            // Hints that exist only in some states are linked only then.
            linkDescriptions(method);
            refreshCodeNote();
        }

        /**
         * P6-5: the URL field's placeholder and hint follow the Match and
         * Operator selects, so the example shows what that pair compares.
         */
        function refreshUrlCondition() {
            const key = URL_CONDITION_TEXT[$('tmUrlKey').value] ? $('tmUrlKey').value : 'url';
            const text = URL_CONDITION_TEXT[key][$('tmUrlOp').value] || URL_CONDITION_TEXT[key].auto;
            $('tmUrl').placeholder = text[0];
            const hint = $('tmUrlHint');
            if (hint.textContent !== text[1]) hint.textContent = text[1];
        }

        /**
         * P6-1: the code field describes the arguments the chosen input
         * gives the code — its hint, and its placeholder.
         */
        function refreshCodeInput() {
            const input = $('tmCodeInput').value === 'response' ? 'response' : 'request';
            const hint = $('tmCodeHint');
            if (hint.dataset.input === input) return;
            hint.dataset.input = input;
            hint.textContent = '';
            for (const part of CODE_HINT[input]) {
                if (Array.isArray(part)) {
                    const name = document.createElement('code');
                    name.textContent = part[0];
                    hint.appendChild(name);
                } else {
                    hint.appendChild(document.createTextNode(part));
                }
            }
            $('tmCode').placeholder = CODE_PLACEHOLDER[input];
        }

        /**
         * F4: whether the gate note shows. Only once the settings have been
         * read and say code responses are off — an unreadable setting must not
         * claim a state it could not confirm. Saving is allowed either way.
         */
        function refreshCodeNote() {
            const note = $('tmCodeOffNote');
            if (!note) return;
            note.hidden = !(settings && settings.allowCodeResponses !== true);
            linkDescriptions($('tmCode'));
        }

        function showError(msg) {
            const box = $('tmError');
            box.textContent = msg;
            box.classList.add('tm-show');
            closeWarningShown = false;
            // RD-6: scroll the form's own container only. scrollIntoView also
            // scrolls every ancestor, which moved the whole dialog up and hid
            // its title and close button.
            const body = shadow && shadow.querySelector('.tm-body');
            if (body) {
                const b = box.getBoundingClientRect();
                const c = body.getBoundingClientRect();
                if (b.top < c.top) body.scrollTop -= c.top - b.top;
                else if (b.bottom > c.bottom) body.scrollTop += b.bottom - c.bottom;
            }
        }

        function clearError() {
            $('tmError').classList.remove('tm-show');
            closeWarningShown = false;
            clearFieldErrors();
        }

        // ---- per-field errors (PER-77) ------------------------------------
        // The summary box stays (it is the announced alert); each invalid field
        // also gets aria-invalid and an aria-describedby error of its own, and
        // the first one takes focus — focus used to stay on Save, so a
        // keyboard user had to hunt for what the alert was about.

        /**
         * PER-86: point a field's aria-describedby at everything that
         * describes it right now — its hint(s), any hint that exists only in
         * some states (F3: why the method list is short for a request-body
         * rule; F4: the code-responses-are-off note), and its error if it has
         * one.
         */
        /**
         * B2-F7: the control that carries aria-invalid, the description and
         * focus for a field id. Almost always the element itself; a group of
         * checkboxes is not one widget that can be invalid, so its first box
         * stands for it (and takes the focus).
         */
        function controlFor(id) {
            // PER-64: a list, or one row of it ("tmHdrRes_2"): the JSON view when
            // that is the live one, else the row's first control (the list's
            // first, or its Add button, when no row is named).
            const base = kvBaseOf(id);
            if (base) {
                if (kvMode(base) === 'json') return $(base);
                const row = $(id);
                if (row && row.classList.contains('tm-kv-row')) return row.querySelector('select, input');
                return $(base + 'Rows').querySelector('select, input') || $(base + 'Add');
            }
            const el = $(id);
            if (el && el.getAttribute('role') === 'group') return el.querySelector('input, select, textarea');
            return el;
        }

        function linkDescriptions(el, id = el && el.id) {
            if (!el) return;
            const ids = [];
            if (id === 'tmCode') {
                const note = $('tmCodeOffNote');
                if (note && !note.hidden) ids.push('tmCodeOffNote');
            }
            if (id === 'tmUrl') {
                const warn = $('tmWholeSite'); // PER-61
                if (FIELD_HINTS.tmUrl) ids.push(FIELD_HINTS.tmUrl);
                if (warn && !warn.hidden) ids.push('tmWholeSite');
            } else if (FIELD_HINTS[id] || FIELD_HINTS[kvBaseOf(id)]) {
                ids.push(FIELD_HINTS[id] || FIELD_HINTS[kvBaseOf(id)]);
            }
            if (id === 'tmMethod' && $('tmType').value === 'requestBody') ids.push('tmReqModeHint');
            const err = $(id + 'Err');
            if (err) ids.push(err.id);
            if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
            else el.removeAttribute('aria-describedby');
        }

        function clearFieldError(id) {
            if (KV_FIELDS[id]) { // PER-64: one answer clears the whole list's errors
                clearKvErrors(id);
                return;
            }
            const el = controlFor(id);
            if (!el) return;
            el.removeAttribute('aria-invalid');
            const err = $(id + 'Err');
            if (err) err.remove();
            linkDescriptions(el, id);
        }

        function clearFieldErrors() {
            if (!shadow) return;
            shadow.querySelectorAll('[aria-invalid]').forEach((el) => clearFieldError((el.dataset && el.dataset.group) || el.id));
        }

        function setFieldError(id, message) {
            const el = controlFor(id);
            if (!el || el.offsetParent === null) return false; // hidden: the user could never reach it
            let err = $(id + 'Err');
            if (!err) {
                err = document.createElement('span');
                err.id = id + 'Err';
                err.className = 'tm-field-err';
                const base = kvBaseOf(id);
                if (base) {
                    // PER-64: beside the row it is about; at the end of the list otherwise.
                    const row = kvMode(base) === 'rows' ? $(id) : null;
                    if (row && row.classList.contains('tm-kv-row')) row.after(err);
                    else $(base + 'Field').appendChild(err);
                } else {
                    // A group is its own .tm-field; a lone control sits in one.
                    ($(id).closest('.tm-field') || $(id)).appendChild(err);
                }
                err.textContent = message;
            } else {
                err.textContent += ' · ' + message;
            }
            el.setAttribute('aria-invalid', 'true');
            linkDescriptions(el, id);
            return true;
        }

        /**
         * Show a failed save: the summary, every field it can be tied to, and
         * focus on the first of those in form order.
         * @param {{message:string, fieldId:(string|null)}[]} problems
         * @param {string} [summary]
         */
        function reportProblems(problems, summary) {
            showError(summary || problems.map((p) => p.message).join(' · '));
            for (const p of problems) {
                if (p.fieldId) setFieldError(p.fieldId, p.message);
            }
            const first = shadow.querySelector('[aria-invalid="true"]');
            if (first) first.focus();
        }

        function parseJson(id, label, fallback, problems) {
            const raw = ($(id).value || '').trim();
            if (!raw) return fallback;
            try {
                return JSON.parse(raw);
            } catch (e) {
                problems.push({ fieldId: id, message: `${label}: invalid JSON — ${e.message}` });
                return fallback;
            }
        }

        /** PER-50: a whole number from a number field; see parseWholeNumber. */
        function readInteger(id, label, problems) {
            const el = $(id);
            // A number input reports unparseable text (a lone "e", "1e") as an
            // empty value; badInput tells that apart from a field left blank.
            const parsed = el.validity && el.validity.badInput
                ? { value: NaN, invalid: true }
                : parseWholeNumber(el.value);
            if (parsed.invalid) problems.push({ fieldId: id, message: `${label} must be a whole number` });
            return parsed.value;
        }

        // ---- key/value row editors (PER-64) ---------------------------------
        // Each list in KV_FIELDS is shown as rows (name, value, Remove) with
        // a "JSON" toggle for the same data as text. The checkbox is the one
        // record of which view is live; the other is rebuilt from it when it
        // is switched to. A blank row (nothing typed) is not part of the list.

        const kvKeys = Object.keys(KV_FIELDS);
        // The screen row of each entry the last collect() produced, so a message
        // that counts entries ("Response header #2") lands on the right row even
        // when blank rows were skipped.
        const kvRowMap = {};

        /** "tmHdrRes" and "tmHdrRes_2" both belong to the tmHdrRes list. */
        function kvBaseOf(id) {
            const base = String(id === undefined || id === null ? '' : id).replace(/_\d+$/, '');
            return KV_FIELDS[base] ? base : null;
        }

        const kvMode = (key) => ($(key + 'Json') && $(key + 'Json').checked ? 'json' : 'rows');
        const kvRowEls = (key) => Array.from($(key + 'Rows').children);
        const kvEmptyValue = (key) => (KV_FIELDS[key].kind === 'map' ? {} : []);
        const kvIsEmpty = (value) => (Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0);
        const kvPretty = (value) => (kvIsEmpty(value) ? '' : JSON.stringify(value, null, 2));

        function kvEntries(key, value) {
            const cfg = KV_FIELDS[key];
            if (cfg.kind === 'map') return Object.keys(value).map((name) => ({ name, value: value[name] }));
            if (cfg.kind === 'keys') return value.map((name) => ({ name }));
            if (cfg.kind === 'pairs') return value.map((p) => ({ name: p.key, value: p.value, extra: p }));
            return value.map((o) => ({ op: o.op, name: o.name, value: o.value, extra: o }));
        }

        function kvMakeRow(key, entry) {
            const cfg = KV_FIELDS[key];
            const row = document.createElement('div');
            row.className = 'tm-kv-row';
            row.setAttribute('role', 'group');
            row._raw = {};
            // What an entry carries beyond what the row shows survives an edit.
            const shown = cfg.kind === 'ops' ? ['op', 'name', 'value'] : ['key', 'value'];
            row._extra = {};
            if (entry.extra) for (const k of Object.keys(entry.extra)) if (!shown.includes(k)) row._extra[k] = entry.extra[k];

            const control = (tag, field, className) => {
                const el = document.createElement(tag);
                el.className = className;
                el.dataset.field = field;
                el.dataset.group = key; // an edit answers the whole list's error (PER-77)
                if (tag === 'input') {
                    el.type = 'text';
                    el.spellcheck = false;
                    el.setAttribute('autocapitalize', 'off');
                    el.autocomplete = 'off';
                    el.dir = 'ltr';
                    el.placeholder = field === 'name' ? 'Name' : 'Value';
                }
                return el;
            };
            // A value that is not text (a number a rule carried in) is shown as
            // text and saved as it was until it is edited.
            const fill = (el, field, v) => {
                if (typeof v === 'string') el.value = v;
                else if (v === undefined) el.value = '';
                else {
                    el.value = v === null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
                    row._raw[field] = { value: v, shown: el.value };
                }
            };

            if (cfg.kind === 'ops') {
                const op = control('select', 'op', 'tm-kv-op');
                for (const o of cfg.ops) {
                    const option = document.createElement('option');
                    option.value = o;
                    option.textContent = o;
                    op.appendChild(option);
                }
                op.value = cfg.ops.includes(entry.op) ? entry.op : cfg.ops[0];
                row.appendChild(op);
            }
            const name = control('input', 'name', 'tm-kv-name');
            fill(name, 'name', entry.name);
            row.appendChild(name);
            if (cfg.kind !== 'keys') {
                const value = control('input', 'value', 'tm-kv-value');
                fill(value, 'value', entry.value);
                row.appendChild(value);
            }
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'tm-btn tm-btn-secondary tm-kv-remove';
            remove.textContent = 'Remove';
            row.appendChild(remove);
            kvSyncOp(row);
            return row;
        }

        /** A remove op has no value: its field is switched off, not hidden. */
        function kvSyncOp(row) {
            const op = row.querySelector('[data-field="op"]');
            const value = row.querySelector('[data-field="value"]');
            if (op && value) value.disabled = op.value === 'remove';
        }

        /** Row numbers, ids and labels: "Header 2 name", "Remove header 2". */
        function kvRenumber(key) {
            const cfg = KV_FIELDS[key];
            kvRowEls(key).forEach((row, i) => {
                const n = i + 1;
                row.id = `${key}_${n}`;
                row.setAttribute('aria-label', `${cfg.noun} ${n}`);
                const label = (field, text) => {
                    const el = row.querySelector(`[data-field="${field}"]`);
                    if (el) el.setAttribute('aria-label', `${cfg.noun} ${n} ${text}`);
                };
                label('op', 'operation');
                label('name', cfg.kind === 'pairs' || cfg.kind === 'keys' ? 'name' : 'name');
                label('value', 'value');
                row.querySelector('.tm-kv-remove').setAttribute('aria-label', `Remove ${cfg.noun.toLowerCase()} ${n}`);
            });
        }

        function kvCell(row, field) {
            const el = row.querySelector(`[data-field="${field}"]`);
            if (!el) return undefined;
            const raw = row._raw[field];
            return raw && raw.shown === el.value ? raw.value : el.value;
        }

        /**
         * The list as the rows describe it, in the shape the rule stores.
         * @returns {{value: (object|Array), rowOf: number[]}} rowOf[i] is the
         *          1-based screen row of the i-th entry
         */
        function kvRead(key, problems = []) {
            const cfg = KV_FIELDS[key];
            const out = cfg.kind === 'map' ? {} : [];
            const rowOf = [];
            const seen = new Map();
            kvRowEls(key).forEach((row, i) => {
                const shownName = row.querySelector('[data-field="name"]').value;
                const valueEl = row.querySelector('[data-field="value"]');
                if (shownName.trim() === '' && (!valueEl || valueEl.value === '')) return; // blank row
                let name = kvCell(row, 'name');
                if (typeof name === 'string') name = name.trim();
                const value = kvCell(row, 'value');
                if (cfg.kind === 'map') {
                    const lower = String(name).toLowerCase();
                    if (seen.has(lower)) {
                        problems.push({
                            fieldId: `${key}_${i + 1}`,
                            message: `${cfg.where}: "${name}" is listed twice (row ${seen.get(lower)} and row ${i + 1}); header names are not case-sensitive`
                        });
                    } else {
                        seen.set(lower, i + 1);
                    }
                    // defineProperty: a header called __proto__ is still just a key
                    Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
                } else if (cfg.kind === 'keys') {
                    out.push(name);
                } else if (cfg.kind === 'pairs') {
                    out.push(Object.assign({ key: name, value }, row._extra));
                } else {
                    const op = row.querySelector('[data-field="op"]').value;
                    const entry = { op, name };
                    if (op !== 'remove') entry.value = value;
                    out.push(Object.assign(entry, row._extra));
                }
                rowOf.push(i + 1);
            });
            return { value: out, rowOf };
        }

        /** The list for collect(): from the live view, JSON problems named on the field. */
        function kvValue(key, fallback, problems, label) {
            if (kvMode(key) === 'json') {
                kvRowMap[key] = null;
                return parseJson(key, label, fallback, problems);
            }
            const { value, rowOf } = kvRead(key, problems);
            kvRowMap[key] = rowOf;
            return value;
        }

        /** A schema message's entry number -> the row it is on, whatever blank rows came before. */
        function screenField(id) {
            const m = /^(.+)_(\d+)$/.exec(String(id || ''));
            if (!m || !KV_FIELDS[m[1]] || !kvRowMap[m[1]]) return id;
            const screen = kvRowMap[m[1]][Number(m[2]) - 1];
            return screen ? `${m[1]}_${screen}` : m[1];
        }

        function kvApplyMode(key, mode) {
            $(key + 'Json').checked = mode === 'json';
            $(key + 'Rows').hidden = mode === 'json';
            $(key + 'Add').hidden = mode === 'json';
            $(key).hidden = mode !== 'json';
        }

        /** Show a stored value as rows; one the rows cannot hold stays as JSON. */
        function kvLoad(key, value) {
            const rows = $(key + 'Rows');
            while (rows.firstChild) rows.removeChild(rows.firstChild);
            clearKvErrors(key);
            const v = value === undefined ? kvEmptyValue(key) : value;
            if (kvUnrepresentable(key, v)) {
                $(key).value = JSON.stringify(v, null, 2);
                kvApplyMode(key, 'json');
                return;
            }
            kvEntries(key, v).forEach((entry) => rows.appendChild(kvMakeRow(key, entry)));
            if (!rows.firstChild) rows.appendChild(kvMakeRow(key, { name: '', value: '', op: KV_FIELDS[key].ops && KV_FIELDS[key].ops[0] }));
            kvRenumber(key);
            $(key).value = kvPretty(v);
            kvApplyMode(key, 'rows');
        }

        /** The JSON view's text, made current from the rows (the rows stay the live view). */
        function kvSyncJson() {
            for (const key of kvKeys) {
                if (kvMode(key) === 'rows') $(key).value = kvPretty(kvRead(key).value);
            }
        }

        /** After a draft or template wrote text into the JSON views: show it as rows where it can be. */
        function kvRestore(key) {
            if (kvMode(key) === 'json') {
                kvApplyMode(key, 'json');
                return;
            }
            const text = $(key).value.trim();
            let parsed = kvEmptyValue(key);
            if (text) {
                try {
                    parsed = JSON.parse(text);
                } catch (e) {
                    kvApplyMode(key, 'json'); // not JSON: leave the text where it can be fixed
                    return;
                }
            }
            kvLoad(key, parsed);
        }

        function kvShowMessage(key, message) {
            const msg = $(key + 'Msg');
            msg.textContent = message;
            msg.hidden = false;
            const ta = $(key);
            ta.setAttribute('aria-invalid', 'true');
            ta.setAttribute('aria-describedby', [KV_FIELDS[key].hint ? key + 'Hint' : '', key + 'Msg'].filter(Boolean).join(' '));
        }

        /** Every error on a list (its rows, its JSON view, the switch message) is answered by touching it. */
        function clearKvErrors(key) {
            const field = $(key + 'Field');
            if (!field) return;
            field.querySelectorAll('.tm-field-err').forEach((el) => {
                if (el.id === key + 'Msg') {
                    el.hidden = true;
                    el.textContent = '';
                } else {
                    el.remove();
                }
            });
            field.querySelectorAll('[aria-invalid]').forEach((el) => {
                el.removeAttribute('aria-invalid');
                const kept = (el.getAttribute('aria-describedby') || '').split(' ').filter((t) => t && !/(Err|Msg)$/.test(t));
                if (kept.length) el.setAttribute('aria-describedby', kept.join(' '));
                else el.removeAttribute('aria-describedby');
            });
        }

        function kvFocusRow(key, index) {
            const rows = kvRowEls(key);
            const row = rows[Math.min(index, rows.length - 1)];
            const target = row ? row.querySelector('select, input') : $(key + 'Add');
            if (target) target.focus();
        }

        function kvAdd(key) {
            const cfg = KV_FIELDS[key];
            $(key + 'Rows').appendChild(kvMakeRow(key, { name: '', value: '', op: cfg.ops && cfg.ops[0] }));
            kvRenumber(key);
            clearKvErrors(key);
            markDirty();
            disarmClose();
            kvFocusRow(key, kvRowEls(key).length - 1);
        }

        function kvRemove(key, row) {
            const index = kvRowEls(key).indexOf(row);
            row.remove();
            kvRenumber(key);
            clearKvErrors(key);
            markDirty();
            disarmClose();
            if (kvRowEls(key).length) kvFocusRow(key, index);
            else $(key + 'Add').focus();
        }

        /** The JSON toggle. Switching back to rows is refused while the JSON cannot be read. */
        function kvToggle(key) {
            const box = $(key + 'Json');
            clearKvErrors(key);
            if (box.checked) {
                $(key).value = kvPretty(kvRead(key).value);
                kvApplyMode(key, 'json');
                $(key).focus();
                return;
            }
            const text = $(key).value.trim();
            let parsed = kvEmptyValue(key);
            if (text) {
                try {
                    parsed = JSON.parse(text);
                } catch (e) {
                    kvApplyMode(key, 'json');
                    kvShowMessage(key, `Fix the JSON before switching back to rows: invalid JSON — ${e.message}`);
                    $(key).focus();
                    return;
                }
            }
            const why = kvUnrepresentable(key, parsed);
            if (why) {
                kvApplyMode(key, 'json');
                kvShowMessage(key, `The rows cannot show this JSON: ${why}.`);
                $(key).focus();
                return;
            }
            kvLoad(key, parsed);
            kvFocusRow(key, 0);
        }

        function wireKv() {
            for (const key of kvKeys) {
                $(key + 'Add').addEventListener('click', () => kvAdd(key));
                $(key + 'Json').addEventListener('change', () => kvToggle(key));
                const rows = $(key + 'Rows');
                rows.addEventListener('click', (e) => {
                    const button = e.target.closest && e.target.closest('.tm-kv-remove');
                    if (button) kvRemove(key, button.closest('.tm-kv-row'));
                });
                rows.addEventListener('change', (e) => {
                    if (e.target.dataset && e.target.dataset.field === 'op') kvSyncOp(e.target.closest('.tm-kv-row'));
                });
            }
        }

        // ---- the group select (B3-GROUPS) -------------------------------------
        // null until the background has answered; then the list it holds.
        let knownGroups = null;

        /**
         * Fill the select. Until the list is known, a rule's own group stays
         * selectable (as "Current group") so saving before the answer arrives
         * does not drop it; once known, an id that is not in it is no group.
         */
        function renderGroups(selected) {
            const select = $('tmGroup');
            const wanted = selected === undefined ? select.value : selected;
            while (select.firstChild) select.removeChild(select.firstChild);
            const none = document.createElement('option');
            none.value = '';
            none.textContent = 'No group';
            select.appendChild(none);
            let found = false;
            for (const g of knownGroups || []) {
                const option = document.createElement('option');
                option.value = g.id;
                option.textContent = g.enabled === false ? `${g.name} (off)` : g.name;
                select.appendChild(option);
                if (g.id === wanted) found = true;
            }
            if (wanted && !found && knownGroups === null) {
                const option = document.createElement('option');
                option.value = wanted;
                option.textContent = 'Current group';
                select.appendChild(option);
                found = true;
            }
            select.value = found ? wanted : '';
        }

        // ---- whole-site guard (PER-61) ----------------------------------------
        let wholeSiteAsked = null; // the pattern the warning was shown for

        function clearWholeSite() {
            wholeSiteAsked = null;
            const note = $('tmWholeSite');
            if (!note) return;
            note.hidden = true;
            note.textContent = '';
            linkDescriptions($('tmUrl'));
        }

        function warnWholeSite(scope, pattern) {
            holdForPattern(`This rule answers every request on ${scope.host || 'every site'}. Narrow the URL pattern, or press Save again to keep it.`, pattern);
        }

        // RB-2: the note under the URL field, holding this pattern's Save once
        // (PER-61's whole-site warning, and the schema's pattern warnings).
        function holdForPattern(text, pattern) {
            wholeSiteAsked = pattern;
            const note = $('tmWholeSite');
            note.textContent = text;
            note.hidden = false;
            linkDescriptions($('tmUrl'));
            $('tmUrl').focus();
        }

        // ---- Versions (PER-65) --------------------------------------------------
        let versionsSeq = 0;
        let restoring = false;

        const versionTime = (savedAt) => {
            const d = new Date(savedAt);
            return Number.isNaN(d.getTime()) ? String(savedAt) : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        };

        function resetVersions(rule) {
            versionsSeq++;
            const box = $('tmVersions');
            box.hidden = !(rule && rule.id);
            box.open = false;
            const list = $('tmVersionsList');
            while (list.firstChild) list.removeChild(list.firstChild);
            $('tmVersionsStatus').textContent = '';
        }

        function renderVersions(versions, current) {
            const list = $('tmVersionsList');
            while (list.firstChild) list.removeChild(list.firstChild);
            for (const v of versions) {
                if (!v || !isPlainObj(v.rule)) continue;
                const when = versionTime(v.savedAt);
                const item = tryNode('li');
                const text = tryNode('span', 'tm-version-text');
                const time = tryNode('time', '', when);
                time.setAttribute('datetime', String(v.savedAt));
                text.appendChild(time);
                text.appendChild(tryNode('span', 'tm-version-diff', describeVersionDiff(v.rule, current)));
                item.appendChild(text);
                const button = tryNode('button', 'tm-btn tm-btn-secondary', 'Restore');
                button.type = 'button';
                button.setAttribute('aria-label', `Restore the version from ${when}`);
                button.addEventListener('click', () => restoreVersion(v.savedAt, button, when));
                item.appendChild(button);
                list.appendChild(item);
            }
            return list.children.length;
        }

        async function loadVersions(note) {
            const rule = editingRule;
            if (!rule || !rule.id) return;
            const seq = ++versionsSeq;
            const status = $('tmVersionsStatus');
            status.textContent = 'Loading versions…';
            let response;
            try {
                response = await send({ type: 'getRuleHistory', ruleId: rule.id });
            } catch (e) {
                response = { success: false, error: e.message };
            }
            if (!shadow || seq !== versionsSeq || editingRule !== rule) return; // closed, or a newer read supersedes this
            if (!response || response.success === false || !Array.isArray(response.versions)) {
                renderVersions([], rule);
                status.textContent = 'Versions could not be loaded' + (response && response.error ? `: ${response.error}` : '.');
                return;
            }
            const count = renderVersions(response.versions, rule);
            status.textContent = note || (count
                ? `${count} earlier ${count === 1 ? 'version' : 'versions'}.`
                : 'No earlier versions yet. One is kept each time you change and save this rule.');
        }

        async function restoreVersion(savedAt, button, when) {
            if (restoring || !editingRule) return;
            const status = $('tmVersionsStatus');
            if (formDirty && button.dataset.armed !== 'true') {
                // The form has unsaved edits and a restore replaces them: ask once.
                button.dataset.armed = 'true';
                button.textContent = 'Discard my edits and restore';
                status.textContent = 'Restoring replaces the changes you have made in the form. Press the button again to go ahead.';
                return;
            }
            restoring = true;
            button.disabled = true;
            const rule = editingRule;
            try {
                const response = await send({ type: 'restoreRuleVersion', ruleId: rule.id, savedAt });
                if (!response || !response.success || !isPlainObj(response.rule)) {
                    throw new Error((response && response.error) || 'The background did not restore it.');
                }
                if (!shadow || editingRule !== rule) return;
                // The returned rule is the rule now: the form is made from it and is clean.
                editingRule = response.rule;
                hideDraftOffer();
                endDraft();
                populate(response.rule);
                formDirty = false;
                closeArmed = false;
                clearError();
                clearWholeSite();
                await loadVersions(`Restored the version from ${when}. The one it replaced is in the list.`);
                const summary = $('tmVersionsSummary');
                if (summary) summary.focus();
            } catch (e) {
                if (shadow) {
                    status.textContent = `Could not restore that version: ${e.message}`;
                    button.disabled = false;
                }
            } finally {
                restoring = false;
            }
        }

        function populate(rule, prefillUrl) {
            const r = rule || {};
            const type = r.type || 'mock';
            const match = r.match || {};

            $('tmTitle').textContent = rule ? 'Edit Rule' : 'New Rule';
            $('tmType').value = type;
            $('tmName').value = r.name || '';
            $('tmEnabled').checked = r.enabled !== false;
            // PER-55: a new rule matches any method. GET was a trap: a rule
            // for a POST (or a GraphQL operation, which needs POST or Any)
            // saved cleanly and then never fired.
            $('tmMethod').value = match.method || '*';
            $('tmUrl').value = match.url || prefillUrl || '';
            // P6-5: absent fields are the defaults.
            $('tmUrlKey').value = URL_CONDITION_TEXT[match.urlKey] ? match.urlKey : 'url';
            $('tmUrlOp').value = URL_CONDITION_TEXT.url[match.urlOperator] ? match.urlOperator : 'auto';
            $('tmUrlCase').checked = match.caseSensitive === true;

            // B2-F7 / PER-66: the match fields added in batch 2.
            $('tmPageDomains').value = Array.isArray(match.pageDomains) ? match.pageDomains.join('\n') : '';
            const storedTypes = Array.isArray(match.resourceTypes) ? match.resourceTypes : [];
            for (const [value] of RESOURCE_TYPES) $('tmRt_' + value).checked = storedTypes.includes(value);
            const payload = match.payload || {};
            $('tmPayloadPath').value = typeof payload.path === 'string' ? payload.path : '';
            $('tmPayloadOp').value = payload.operator === 'contains' ? 'contains' : 'equals';
            $('tmPayloadValue').value = typeof payload.value === 'string' ? payload.value : '';
            const callFilter = match.callFilter || {};
            $('tmCallMode').value = ['first', 'after', 'every'].includes(callFilter.mode) ? callFilter.mode : '';
            $('tmCallN').value = Number.isInteger(callFilter.n) ? callFilter.n : 3;

            const res = r.response || {};
            $('tmStatus').value = res.statusCode || 200;
            $('tmDelay').value = res.delay || 0;
            $('tmMode').value = res.mode || 'static';
            $('tmGraphql').value = (match.graphql && match.graphql.operationName) || '';
            // PER-64: the header lists are rows (or JSON, when the rows cannot hold them).
            kvLoad('tmMatchHeaders', match.headers);
            kvLoad('tmResHeaders', res.headers || { 'Content-Type': 'application/json' });
            renderGroups(typeof r.groupId === 'string' ? r.groupId : ''); // B3-GROUPS
            // RD-2: a JSON body as it was written, keys in its order (the
            // stored object's keys come back sorted); older rules have none.
            $('tmBody').value = res.body === undefined
                ? ''
                : (typeof res.body === 'string' ? res.body
                    : (typeof res.bodyText === 'string' ? res.bodyText : JSON.stringify(res.body, null, 2)));
            $('tmPatch').value = res.patch ? JSON.stringify(res.patch, null, 2) : '';
            $('tmPatchStatus').value = Number.isInteger(res.patchStatus) ? res.patchStatus : ''; // B2-F8
            $('tmCode').value = typeof res.code === 'string' ? res.code : '';
            $('tmCodeInput').value = res.codeInput === 'response' ? 'response' : 'request'; // P6-1

            // F3
            const rb = r.requestBody || {};
            $('tmReqMode').value = rb.mode || 'static';
            $('tmReqBody').value = rb.body === undefined
                ? ''
                : (typeof rb.body === 'string' ? rb.body : JSON.stringify(rb.body, null, 2));
            $('tmReqPatch').value = rb.patch ? JSON.stringify(rb.patch, null, 2) : '';

            $('tmDelayMs').value = r.delayMs || 1000;
            $('tmRedirect').value = (r.redirect && r.redirect.destination) || '';
            // P6-7: Replace part of the URL.
            const replacing = !!r.redirect && r.redirect.mode === 'replace';
            const replace = replacing && isPlainObj(r.redirect.replace) ? r.redirect.replace : {};
            $('tmRedirectMode').value = replacing ? 'replace' : 'url';
            $('tmReplaceFrom').value = typeof replace.from === 'string' ? replace.from : '';
            $('tmReplaceTo').value = typeof replace.to === 'string' ? replace.to : '';
            $('tmReplaceRegex').checked = replace.regex === true;
            // F1: a new rule defaults to "all requests" (Requestly's behaviour);
            // an existing one shows what it stores, absent meaning page-only.
            $('tmAppliesAll').checked = rule ? r.appliesTo === 'all' : true;

            const hm = r.headersMod || {};
            kvLoad('tmHdrReq', hm.request);
            kvLoad('tmHdrRes', hm.response);

            const qp = r.queryParams || {};
            kvLoad('tmQpAdd', qp.add);
            kvLoad('tmQpRemove', qp.remove);
            $('tmQpRemoveAll').checked = qp.removeAll === true; // B2-F9

            // B2-F10: a fresh "Try a URL" for every rule opened.
            for (const id of ['tmTryUrl', 'tmTryPage', 'tmTryBody', 'tmTryMethod', 'tmTryType']) $(id).value = '';
            showTryResult([]);

            applyTypeVisibility();
        }

        /**
         * Build the rule from the form. Anything that cannot be read at all
         * (malformed JSON, a number field that is not a whole number) is
         * collected into `problems` for the caller, with the field it
         * belongs to; everything else is judged by the shared schema in save().
         *
         * Starts from the rule being edited, so every field this form does not
         * show — provenance flags, notes, anything a future version adds — is
         * carried through untouched instead of silently dropped.
         *
         * @returns {{rule: object, problems: {message:string, fieldId:string}[]}}
         */
        function collect() {
            const problems = [];
            const type = $('tmType').value;
            const method = $('tmMethod').value;

            const rule = Object.assign({}, editingRule || {});
            for (const [ruleType, field] of Object.entries(TYPE_FIELDS)) {
                if (ruleType !== type) delete rule[field];
            }

            rule.id = (editingRule && editingRule.id) || newRuleId();
            rule.name = $('tmName').value.trim();
            rule.type = type;
            rule.enabled = $('tmEnabled').checked;
            // B3-GROUPS: a group id, or none at all.
            if ($('tmGroup').value) rule.groupId = $('tmGroup').value;
            else delete rule.groupId;
            if (!rule.created) rule.created = new Date().toISOString();
            if (rule.hitCount === undefined) rule.hitCount = 0;

            // Start from the stored match so unknown keys survive, then set
            // what this form owns.
            const match = Object.assign({}, (editingRule && editingRule.match) || {});
            match.method = method;
            match.url = $('tmUrl').value.trim();
            // P6-5: written only when they differ from the defaults, so a rule
            // that does not use them is saved as it was.
            if ($('tmUrlKey').value !== 'url') match.urlKey = $('tmUrlKey').value;
            else delete match.urlKey;
            if ($('tmUrlOp').value !== 'auto') match.urlOperator = $('tmUrlOp').value;
            else delete match.urlOperator;
            if ($('tmUrlCase').checked) match.caseSensitive = true;
            else delete match.caseSensitive;
            delete match.headers;
            delete match.graphql;
            delete match.pageDomains;
            delete match.resourceTypes;
            delete match.payload;
            delete match.callFilter;

            if (CONDITION_TYPES.includes(type)) {
                const matchHeaders = kvValue('tmMatchHeaders', null, problems, 'Match Request Headers');
                if (matchHeaders && typeof matchHeaders === 'object' && Object.keys(matchHeaders).length) {
                    match.headers = matchHeaders;
                }
                const op = $('tmGraphql').value.trim();
                if (op) match.graphql = { operationName: op };
            }

            // B2-F7: which sites the rule applies on; any rule type.
            const domains = parseDomains($('tmPageDomains').value);
            if (domains.length) match.pageDomains = domains;

            // B2-F7: only what the network layer applies; none ticked is the default.
            const appliesAll = APPLIES_TO_TYPES.includes(type) && $('tmAppliesAll').checked;
            if (resourceTypesApply(type, appliesAll)) {
                const picked = RESOURCE_TYPES.map(([value]) => value).filter((value) => $('tmRt_' + value).checked);
                if (picked.length) match.resourceTypes = picked;
            }

            // B2-F7 / PER-66: both need the in-page interceptor; where the rule
            // cannot be handled there they are dropped, because the schema
            // refuses them and the fields are not on screen to be fixed.
            if (inPageFiltersApply(type, appliesAll)) {
                const path = $('tmPayloadPath').value.trim();
                const value = $('tmPayloadValue').value;
                if (path || value) {
                    match.payload = { path, operator: $('tmPayloadOp').value, value };
                }
                const mode = $('tmCallMode').value;
                if (mode) {
                    // A blank number would reach the schema as null, which it
                    // refuses; say so here, on the field, instead.
                    const n = readInteger('tmCallN', 'Call filter N', problems);
                    if (Number.isNaN(n) && !problems.some((p) => p.fieldId === 'tmCallN')) {
                        problems.push({ fieldId: 'tmCallN', message: 'Call filter N is required once a mode is chosen' });
                    }
                    match.callFilter = { mode, n };
                }
            }
            rule.match = match;

            // F1: appliesTo is valid on redirect and block only; any other type
            // must not carry a stale one over from a type change.
            if (APPLIES_TO_TYPES.includes(type)) {
                rule.appliesTo = $('tmAppliesAll').checked ? 'all' : 'page';
            } else {
                delete rule.appliesTo;
            }

            if (type === 'mock') {
                const mode = $('tmMode').value;
                // Patch mode hides the Status Code field, so a bad value there
                // could not be fixed; it falls back to the field's default.
                // F4: code mode hides the Status Code and Response Headers
                // fields too (the code returns both), so neither can be fixed
                // from the form: the status falls back to 200, and headers the
                // form cannot show are not parsed.
                const statusCode = mode === 'patch' || mode === 'code'
                    ? (parseWholeNumber($('tmStatus').value).value || 200)
                    : readInteger('tmStatus', 'Status Code', problems);
                const delay = readInteger('tmDelay', 'Delay (ms)', problems);
                const response = Object.assign({}, (editingRule && editingRule.response) || {}, {
                    statusCode,
                    // CQ-2: derived from the code, not hardcoded 'OK'.
                    statusText: (global.SpliceTapTemplates && global.SpliceTapTemplates.getStatusText(statusCode)) || '',
                    headers: mode === 'code'
                        ? kvValue('tmResHeaders', {}, [], 'Response Headers')
                        : kvValue('tmResHeaders', {}, problems, 'Response Headers'),
                    delay: delay || 0, // blank means no delay
                    mode
                });
                // B2-F8: only patch mode has a status override, and only a
                // filled field sets one (empty keeps the real response's).
                delete response.patchStatus;
                // P6-1: only code mode has an input, and only the real
                // response is stored (absent means the request, as before).
                delete response.codeInput;
                if (mode === 'patch') {
                    response.patch = parseJson('tmPatch', 'Response Patch', {}, problems);
                    delete response.body;
                    delete response.code;
                    const override = readInteger('tmPatchStatus', 'Patch status', problems);
                    if (Number.isFinite(override)) response.patchStatus = override;
                } else if (mode === 'code') {
                    // Kept exactly as typed (indentation matters to nobody but
                    // the author); a blank one is left '' for the schema to refuse.
                    const code = $('tmCode').value;
                    response.code = code.trim() ? code : '';
                    if ($('tmCodeInput').value === 'response') response.codeInput = 'response';
                    delete response.body;
                    delete response.patch;
                } else {
                    response.body = readBody($('tmBody').value);
                    delete response.patch;
                    delete response.code;
                }
                // RD-2: a JSON body is also kept as the text typed, which is
                // what is served: chrome.storage sorts the object's keys.
                delete response.bodyText;
                if (response.body !== null && typeof response.body === 'object') {
                    response.bodyText = $('tmBody').value.trim();
                }
                rule.response = response;
            } else if (type === 'requestBody') {
                // F3: only the part the chosen mode uses is stored.
                const mode = $('tmReqMode').value;
                const requestBody = Object.assign({}, (editingRule && editingRule.requestBody) || {}, { mode });
                if (mode === 'patch') {
                    requestBody.patch = parseJson('tmReqPatch', 'Request Body Patch', {}, problems);
                    delete requestBody.body;
                } else {
                    requestBody.body = readBody($('tmReqBody').value);
                    delete requestBody.patch;
                }
                rule.requestBody = requestBody;
            } else if (type === 'delay') {
                rule.delayMs = readInteger('tmDelayMs', 'Delay (ms)', problems);
            } else if (type === 'redirect') {
                if ($('tmRedirectMode').value === 'replace') { // P6-7
                    const replace = { from: $('tmReplaceFrom').value.trim(), to: $('tmReplaceTo').value.trim() };
                    if ($('tmReplaceRegex').checked) replace.regex = true;
                    rule.redirect = { mode: 'replace', replace };
                } else {
                    rule.redirect = { destination: $('tmRedirect').value.trim() };
                }
            } else if (type === 'headers') {
                rule.headersMod = {
                    request: kvValue('tmHdrReq', [], problems, 'Request Headers'),
                    response: kvValue('tmHdrRes', [], problems, 'Response Headers')
                };
            } else if (type === 'queryparams') {
                rule.queryParams = {
                    add: kvValue('tmQpAdd', [], problems, 'Add Query Params'),
                    remove: kvValue('tmQpRemove', [], problems, 'Remove Query Params')
                };
                // B2-F9: written only when ticked, so a rule that does not use
                // it stays what it was.
                if ($('tmQpRemoveAll').checked) rule.queryParams.removeAll = true;
            }

            return { rule, problems };
        }

        /**
         * Q-19: an edit whose rule was deleted elsewhere (another tab, the
         * popup) must not silently resurrect it — saveRule upserts. Fails open
         * if the check itself cannot run, rather than blocking the user on an
         * unrelated transient error.
         */
        async function ruleStillExistsUpstream(ruleId) {
            try {
                const state = await send({ type: 'getRules' });
                if (!state || !Array.isArray(state.rules)) return true;
                return state.rules.some((r) => r.id === ruleId);
            } catch (e) {
                return true;
            }
        }

        function setSaving(isSaving) {
            saving = isSaving;
            const btn = $('tmSave');
            if (!btn) return;
            btn.disabled = isSaving;
            btn.textContent = isSaving ? 'Saving…' : 'Save Rule';
        }

        async function save() {
            clearError();

            let rule;
            try {
                const collected = collect();
                rule = collected.rule;
                if (collected.problems.length) {
                    reportProblems(collected.problems);
                    return;
                }
            } catch (e) {
                showError(e.message);
                return;
            }

            // The same check the background applies at its trust boundary, run
            // here first so the person sees every problem immediately.
            const schema = global.SpliceTapRuleSchema;
            if (schema) {
                const verdict = schema.validateRule(rule);
                if (!verdict.valid) {
                    reportProblems(verdict.errors.map((message) => ({ message, fieldId: screenField(fieldForError(message, rule)) })));
                    return;
                }
                // RB-2: a pattern the schema warns about (a regex that spells
                // non-ASCII text) is held back once; Save again keeps it.
                const warnings = Array.isArray(verdict.warnings) ? verdict.warnings : [];
                const pattern = rule.match && rule.match.url;
                if (warnings.length > 0 && wholeSiteAsked !== pattern) {
                    holdForPattern(warnings.join(' ') + ' Press Save again to keep it.', pattern);
                    return;
                }
            }

            // PER-61: a mock or block rule on a pattern that answers a whole site
            // is held back once, with a warning; the same pattern again is kept.
            if (rule.type === 'mock' || rule.type === 'block') {
                const scope = wholeSiteScope(rule.match && rule.match.url, rule.match);
                if (scope && wholeSiteAsked !== rule.match.url) {
                    warnWholeSite(scope, rule.match.url);
                    return;
                }
            }

            setSaving(true);
            try {
                if (editingRule && editingRule.id) {
                    const stillExists = await ruleStillExistsUpstream(editingRule.id);
                    if (!stillExists) {
                        showError('This rule was deleted elsewhere and no longer exists. Close this editor and create a new rule instead of saving this edit.');
                        setSaving(false);
                        return;
                    }
                }

                const response = await send({ type: 'saveRule', rule });
                if (!response || !response.success) {
                    throw new Error((response && response.error) || 'Background rejected the rule.');
                }
                // CQ-3: saved, but Chrome's network layer refused part of the
                // ruleset. Keep the editor open and say so rather than closing
                // on a false success.
                if (response.dnrWarning) {
                    showError('Rule saved, but it could not be applied to the network layer: ' + response.dnrWarning);
                    setSaving(false);
                    return;
                }
                close(true, response.rule || rule);
            } catch (e) {
                // The background judges with the same schema, so a rejection
                // names the same things; tie each to its field where it can
                // (it joins several with "; ").
                const rejected = String(e.message).split('; ')
                    .map((message) => ({ message, fieldId: screenField(fieldForError(message, rule)) }));
                reportProblems(rejected, 'Failed to save: ' + e.message);
                setSaving(false);
            }
        }

        // ---- Try a URL (B2-F10 / PER-59) ------------------------------------

        function tryNode(tag, className, text) {
            const node = document.createElement(tag);
            if (className) node.className = className;
            if (text !== undefined) node.textContent = text;
            return node;
        }

        /** A name or URL that may be right-to-left must not reorder the sentence around it. */
        function tryQuoted(text) {
            return tryNode('bdi', '', String(text));
        }

        function showTryResult(nodes) {
            const out = $('tmTryResult');
            if (!out) return;
            // Replace in one go so the live region announces the result once.
            const fragment = document.createDocumentFragment();
            nodes.forEach((n) => fragment.appendChild(n));
            while (out.firstChild) out.removeChild(out.firstChild);
            out.appendChild(fragment);
        }

        function tryMessage(text, className) {
            return tryNode('p', className || 'tm-try-sum', text);
        }

        /**
         * What the background said about one request, as plain sentences: the
         * verdict, a pass/fail line per condition (the glyph is decoration; a
         * hidden word carries the meaning), a note when Chrome's network layer
         * would be the one acting, and a warning for each earlier rule that
         * would take the request first.
         */
        function renderTryResult(response, typedUrl) {
            if (response && response.needsUrl) {
                showTryResult([tryMessage('This URL pattern is a regular expression, so there is nothing to make a URL from. Enter a URL to try.')]);
                return;
            }
            if (!response || response.success === false) {
                showTryResult([tryMessage((response && response.error) || 'SpliceTap could not check that URL.', 'tm-try-sum tm-field-err')]);
                return;
            }

            const result = response.result || {};
            const nodes = [];

            const sum = tryNode('p', 'tm-try-sum');
            sum.append(result.matches ? 'This rule would handle ' : 'This rule would not handle ');
            if (response.url) sum.appendChild(tryQuoted(response.url));
            else sum.append('that request');
            if (!typedUrl && response.url) sum.append(' (made up from the pattern)');
            nodes.push(sum);

            if (response.network) nodes.push(tryMessage("Would be handled by Chrome's network layer", 'tm-try-net'));

            // P6-7: what a Replace makes of the URL.
            const rewritten = response.rewritten;
            if (rewritten && typeof rewritten.url === 'string') {
                const line = tryNode('p', 'tm-try-sum tm-try-rewritten');
                line.append('Rewritten URL: ');
                line.appendChild(tryQuoted(rewritten.url));
                nodes.push(line);
            } else if (rewritten && typeof rewritten.error === 'string') {
                nodes.push(tryMessage('Not rewritten: ' + rewritten.error + ', so the request would go on unchanged.', 'tm-try-sum tm-try-rewritten'));
            }

            const checks = Array.isArray(result.checks) ? result.checks : [];
            if (checks.length) {
                const list = tryNode('ul', 'tm-try-list');
                for (const check of checks) {
                    const ok = !!(check && check.ok);
                    const item = tryNode('li');
                    const mark = tryNode('span', 'tm-try-mark ' + (ok ? 'tm-try-ok' : 'tm-try-no'), ok ? '✓' : '✗');
                    mark.setAttribute('aria-hidden', 'true');
                    item.appendChild(mark);
                    item.appendChild(tryNode('span', 'tm-sr', ok ? 'Passed: ' : 'Failed: '));
                    item.appendChild(tryNode('span', '', String((check && check.detail) || (check && check.condition) || '')));
                    list.appendChild(item);
                }
                nodes.push(list);
            }

            for (const shadow of Array.isArray(response.shadowedBy) ? response.shadowedBy : []) {
                const warning = tryNode('p', 'tm-note');
                warning.append('An earlier rule, ', tryQuoted((shadow && (shadow.ruleName || shadow.ruleId)) || 'another rule'),
                    ', also matches this request and takes precedence');
                nodes.push(warning);
            }

            showTryResult(nodes);
        }

        async function tryUrl() {
            const button = $('tmTryCheck');
            if (!button || button.disabled) return;

            // The rule as the form describes it now: saved or not, valid or not.
            // Only JSON the form cannot read at all is a reason not to ask.
            let rule;
            try {
                const collected = collect();
                if (collected.problems.length) {
                    showTryResult([tryMessage('Fix this first: ' + collected.problems.map((p) => p.message).join(' · '), 'tm-try-sum tm-field-err')]);
                    return;
                }
                rule = collected.rule;
            } catch (e) {
                showTryResult([tryMessage(e.message, 'tm-try-sum tm-field-err')]);
                return;
            }
            if (!rule.name) rule.name = 'Untitled rule'; // a rule still being named can be tried

            const message = { type: 'explainMatch', rule };
            const typedUrl = $('tmTryUrl').value.trim();
            if (typedUrl) message.url = typedUrl;
            const method = $('tmTryMethod').value;
            if (method) message.method = method;
            const pageUrl = $('tmTryPage').value.trim();
            if (pageUrl) message.pageUrl = pageUrl;
            const resourceType = $('tmTryType').value;
            if (resourceType) message.resourceType = resourceType;
            const body = $('tmTryBody').value;
            if (body) message.body = body;

            button.disabled = true;
            button.textContent = 'Checking…';
            try {
                const response = await send(message);
                if (!shadow) return; // closed while waiting
                renderTryResult(response, typedUrl);
            } catch (e) {
                if (!shadow) return;
                showTryResult([tryMessage('SpliceTap could not check that URL: ' + e.message, 'tm-try-sum tm-field-err')]);
            } finally {
                const again = $('tmTryCheck');
                if (again) {
                    again.disabled = false;
                    again.textContent = 'Check';
                }
            }
        }

        function close(saved, savedRule) {
            document.removeEventListener('keydown', onKeydown, true);
            window.removeEventListener('pagehide', onPageHide);
            // PER-63: saved, cancelled or closed clean — the draft has done its job.
            endDraft();
            formDirty = false;
            if (hostEl && hostEl.parentNode) hostEl.parentNode.removeChild(hostEl);
            hostEl = null;
            shadow = null;
            editingRule = null;

            // A-5: give the page back control of its own document, and
            // restore focus to wherever it was before the editor opened.
            if (document.body && 'inert' in document.body && !bodyWasInert) {
                document.body.inert = false;
            }
            bodyWasInert = false;

            if (previousActiveElement && typeof previousActiveElement.focus === 'function') {
                try {
                    previousActiveElement.focus({ preventScroll: true });
                } catch (e) {
                    // no longer focusable/attached; nothing to do
                }
            }
            previousActiveElement = null;

            onClose({ saved: !!saved, rule: savedRule });
        }

        function dismissHint() {
            const bar = $('tmHintBar');
            if (bar) bar.hidden = true;
            try {
                chrome.storage.local.set({ [HINT_SEEN_KEY]: true });
            } catch (e) {
                // storage unavailable; the hint will just show again next time
            }
        }

        /** U-13: a one-time tip the first time the editor ever appears. */
        function maybeShowHint() {
            const bar = $('tmHintBar');
            if (!bar) return;
            try {
                chrome.storage.local.get([HINT_SEEN_KEY], (result) => {
                    if (chrome.runtime.lastError) return;
                    if (!result || !result[HINT_SEEN_KEY]) bar.hidden = false;
                });
            } catch (e) {
                // storage unavailable; skip the hint rather than fail the editor
            }
        }

        // F4: the one read of the settings serves the theme and the
        // code-responses note. Both hosts get them the same way: the
        // overlay never loads data itself, and the options page's own copy
        // may be stale by the time a rule is opened.
        async function applySettings() {
            try {
                const state = await send({ type: 'getRules' });
                settings = (state && state.settings) || null;
                refreshCodeNote();
                // B3-GROUPS: the groups the background holds (absent from an older one).
                if (state && Array.isArray(state.groups)) {
                    knownGroups = state.groups.filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string');
                    if (shadow) renderGroups();
                }
                const theme = (state && state.settings && state.settings.theme) || 'auto';
                const resolved = theme === 'auto'
                    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
                    : theme;
                const backdrop = shadow && shadow.querySelector('.tm-backdrop');
                if (backdrop) backdrop.classList.toggle('tm-light', resolved === 'light');
            } catch (e) {
                // keep the default dark styling if settings can't be read
            }
        }

        // ---- offering a kept draft back (PER-63) -----------------------------

        function hideDraftOffer() {
            pendingDraft = null;
            const bar = $('tmDraftBar');
            if (bar) bar.hidden = true;
            const text = $('tmDraftText');
            if (text) text.textContent = '';
        }

        /** Ask the background for this tab's draft and, if there is one, offer it. */
        async function offerDraft() {
            hideDraftOffer();
            const seq = ++openSeq;
            let response;
            try {
                response = await send(draftMessage({ type: 'getEditorDraft' }));
            } catch (e) {
                return; // no draft service (or it failed): the editor opens as usual
            }
            const draft = response && response.success !== false && response.draft;
            // Gone, replaced by a newer open, or already being edited: do not offer.
            if (!shadow || seq !== openSeq || formDirty) return;
            if (!draft || typeof draft !== 'object' || !draft.values || typeof draft.values !== 'object') return;

            pendingDraft = draft;
            draftMayExist = true;
            const name = String(draft.values.tmName || draft.name || '').trim();
            const bar = $('tmDraftBar');
            const text = $('tmDraftText');
            bar.hidden = false;
            // The text follows the reveal, so the live region has something to announce.
            setTimeout(() => {
                if (!shadow || pendingDraft !== draft) return;
                text.textContent = '';
                if (name) {
                    text.append("Restore your unsaved rule '", tryQuoted(name), "'?");
                } else {
                    text.append('Restore your unsaved rule?');
                }
            }, 60);
        }

        /** Put a draft back in the form: the rule being edited, and every control as it was. */
        function restoreDraft(draft) {
            editingRule = draft.editingRule && typeof draft.editingRule === 'object' ? draft.editingRule : null;
            $('tmTitle').textContent = editingRule ? 'Edit Rule' : 'New Rule';
            for (const [id, value] of Object.entries(draft.values)) {
                const el = $(id);
                if (!el || DRAFT_SKIP.test(id)) continue;
                if (el.type === 'checkbox') el.checked = value === true;
                else if (el.tagName === 'SELECT') {
                    if (Array.from(el.options).some((o) => o.value === String(value))) el.value = String(value);
                } else el.value = String(value);
            }
            for (const key of kvKeys) kvRestore(key); // PER-64
            hideDraftOffer();
            applyTypeVisibility();
            clearError();
            markDirty(); // it is unsaved work again, and the draft keeps being kept
            const nameInput = $('tmName');
            if (nameInput) nameInput.focus();
        }

        function discardDraft() {
            hideDraftOffer();
            queueDraftMessage({ type: 'clearEditorDraft' }); // the offered draft is stored: remove it
            draftMayExist = false;
            const nameInput = $('tmName');
            if (nameInput) nameInput.focus();
        }

        // ---- Captured response (PER-60) --------------------------------------

        /**
         * Show (or hide) the read-only panel with a captured response. A JSON
         * object or array is laid out for reading; anything else is shown as
         * received. A very large body is cut, and the panel says so.
         */
        function setReference(referenceBody) {
            const field = $('tmRefField');
            if (!field) return;
            let text = typeof referenceBody === 'string' ? referenceBody
                : (referenceBody !== undefined && referenceBody !== null ? JSON.stringify(referenceBody) : '');
            if (!text) {
                field.style.display = 'none';
                $('tmRefBody').value = '';
                return;
            }
            try {
                const parsed = JSON.parse(text);
                if (parsed !== null && typeof parsed === 'object') text = JSON.stringify(parsed, null, 2);
            } catch (e) {
                // not JSON: shown as received
            }
            let hint = 'Read-only: what the page received when it was captured. Select and copy from it.';
            if (text.length > REFERENCE_MAX) {
                hint += ` Showing the first ${REFERENCE_MAX.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters.`;
                text = text.slice(0, REFERENCE_MAX);
            }
            $('tmRefBody').value = text;
            $('tmRefHint').textContent = hint;
            setReferenceOpen(true);
            field.style.display = '';
        }

        function setReferenceOpen(open) {
            $('tmRefToggle').setAttribute('aria-expanded', String(open));
            $('tmRefRegion').hidden = !open;
        }

        function open(request = {}) {
            const isFreshOpen = !(hostEl && hostEl.isConnected);

            if (isFreshOpen) {
                // A-5: remember what had focus, and make the underlying page
                // non-interactive and hidden from assistive tech while the
                // dialog is up (the host is a sibling of <body>, so unaffected).
                previousActiveElement = document.activeElement;
                if (document.body && 'inert' in document.body) {
                    bodyWasInert = document.body.inert === true;
                    document.body.inert = true;
                }
            }

            ensureHost();
            editingRule = request.rule || null;
            settings = null; // re-read below; never show last open's answer
            knownGroups = null;
            clearWholeSite();
            resetVersions(editingRule); // PER-65
            populate(editingRule, request.prefillUrl);
            // RD-1: a rule made from a capture is saved off so nothing
            // intercepts before the user has seen it; they are looking at it
            // now, so Save switches it on (the box stays visible to untick).
            if (request.enableOnSave === true) $('tmEnabled').checked = true;
            setReference(request.referenceBody); // PER-60
            // A11Y-7: populate() fires input/change events as it fills the
            // form; reset the dirty flags afterwards, or every editor would
            // open already considering itself modified.
            formDirty = false;
            clearTimeout(draftTimer); // populate() is not an edit; nothing to save yet
            draftTimer = null;
            closeArmed = false;
            setSaving(false);
            clearError();
            applySettings();
            maybeShowHint();
            offerDraft(); // PER-63

            const nameInput = $('tmName');
            if (nameInput) nameInput.focus();
        }

        return {
            open,
            close: () => close(false),
            isOpen: () => !!(hostEl && hostEl.isConnected),
            // The rule the form currently describes, before the schema judges
            // it. Save uses this; it is exposed so a unit test can assert what
            // a form state produces without a trusted click on Save (which
            // the editor, by design, refuses from script).
            collect: () => collect(),
            // Mark problems on their fields exactly as a failed save does
            // (aria-invalid, aria-describedby, focus on the first): a unit test
            // cannot make the trusted click that Save needs.
            showProblems: (problems, summary) => reportProblems(problems, summary),
            // Save without the trusted click the button needs, for the same reason
            // (a unit test cannot make one). The controller lives in the host's
            // closure; page script never holds it.
            save: () => save()
        };
    }

    // fieldForError, parseWholeNumber, readBody and the field-availability
    // helpers are pure; exported so they can be unit-tested without a browser.
    const api = {
        create, HOST_ID, fieldForError, parseWholeNumber, readBody,
        parseDomains, resourceTypesApply, inPageFiltersApply, RESOURCE_TYPES,
        wholeSiteScope, describeVersionDiff, diffAreas, KV_FIELDS
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapRuleEditor = api;
})(typeof window !== 'undefined' ? window : globalThis);
