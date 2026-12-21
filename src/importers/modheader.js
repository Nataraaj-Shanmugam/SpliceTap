/**
 * SpliceTap ModHeader Importer
 * B3-IMPORT-MH: converts a ModHeader profile export into SpliceTap headers
 * rules (UMD). Loads as: (a) a plain script in the popup, (b) a CommonJS
 * module under Jest.
 *
 * ModHeader's own export (Export > Export JSON) is a bare JSON array of
 * profiles, one per profile. The format was read from public sources: the
 * port of ModHeader 7's export logic in github.com/requestly/modheader-export-backup
 * (src/modheader-format.mjs and its golden profiles), and the open-source
 * ModHeader-derived github.com/vladdenisov/openreqheader (src/js/filter.js and
 * dnr-rules.js, which show what each filter means). ModHeader's own docs do not
 * publish the schema. Fields used here:
 *
 *   profile  { title, shortTitle, version: 2,
 *              headers:     [{ enabled, name, value, comment, appendMode?, sendEmptyHeader? }],  request
 *              respHeaders: [same],                                                              response
 *              urlFilters:        [{ enabled, urlRegex }],        only these URLs (any of them)
 *              excludeUrlFilters: [{ enabled, urlRegex }],        not these
 *              resourceFilters:   [{ enabled, resourceType: [...] }],
 *              initiatorDomainFilters, excludeRequestDomainFilters, requestMethodFilters,
 *              tabFilters, tabGroupFilters, windowFilters, timeFilters,
 *              cookieHeaders, setCookieHeaders, cspHeaders, reqCookieAppend, urlReplacements }
 *   v1       no `version`: a profile-wide `appendMode`/`sendEmptyHeader` and one
 *            tagged `filters` list ({type: "urls" | "excludeUrls" | "types", ...}).
 *
 * Meaning (from ModHeader's behaviour): every enabled entry of an active
 * profile applies together; a header with an empty value is REMOVED unless
 * `sendEmptyHeader`; a request must match one of the urlFilters (when there
 * are any), none of the excludeUrlFilters, and one of the resource types (when
 * listed); urlRegex is a regular expression searched anywhere in the URL.
 *
 * Principle (as in requestly.js): never silently change what a rule does. A
 * profile with a filter SpliceTap cannot express (an exclude filter, a tab or
 * time filter, ...) is imported TURNED OFF with a warning that names the
 * filter, never switched on without it; what cannot be represented at all is
 * SKIPPED with a reason.
 *
 *   convert(json[, options]) -> { rules, skipped: [{name, reason}], warnings: [{name, message}] }
 *   options.validate  run the shared schema over every result (default true)
 *                     and skip what it refuses, with its reason.
 */
(function (global) {
    'use strict';

    const DEFAULTS = { validate: true };
    const FILE_LABEL = 'ModHeader file';

    // ModHeader's resource-type names (Chrome's) -> SpliceTap's.
    const RESOURCE_TYPES = new Map([
        ['xmlhttprequest', 'fetch-xhr'], ['main_frame', 'document'], ['sub_frame', 'subdocument'],
        ['script', 'script'], ['stylesheet', 'stylesheet'], ['image', 'image'],
        ['font', 'font'], ['media', 'media'], ['websocket', 'websocket'],
        ['ping', 'ping'], ['other', 'other'], ['object', 'other'], ['csp_report', 'other']
    ]);

    // List fields that mean a profile is a ModHeader profile.
    const LIST_FIELDS = ['headers', 'respHeaders', 'urlReplacements', 'cookieHeaders', 'setCookieHeaders',
        'cspHeaders', 'reqCookieAppend', 'urlFilters', 'initiatorDomainFilters', 'excludeUrlFilters',
        'resourceFilters', 'tabFilters', 'tabGroupFilters', 'windowFilters', 'timeFilters',
        'excludeRequestDomainFilters', 'requestMethodFilters', 'filters'];

    // Filters that narrow or exclude in a way SpliceTap has no counterpart for.
    const UNSUPPORTED_FILTERS = [
        ['excludeUrlFilters', 'an exclude-URL filter'],
        ['excludeRequestDomainFilters', 'an exclude-request-domain filter'],
        ['requestMethodFilters', 'a request-method filter'],
        ['tabFilters', 'a tab filter'],
        ['tabGroupFilters', 'a tab-group filter'],
        ['windowFilters', 'a window filter'],
        ['timeFilters', 'a time filter']
    ];

    // Lists SpliceTap's headers rules cannot carry at all.
    const SKIPPED_LISTS = [
        ['cookieHeaders', 'Cookie request header changes', 'SpliceTap never edits the Cookie header (it is a protected header).'],
        ['reqCookieAppend', 'Cookie request header changes', 'SpliceTap never edits the Cookie header (it is a protected header).'],
        ['setCookieHeaders', 'Set-Cookie response header changes', 'SpliceTap never edits the Set-Cookie header (it is a protected header).'],
        ['cspHeaders', 'Content-Security-Policy changes', 'SpliceTap never edits Content-Security-Policy (it is a protected header).'],
        ['urlReplacements', 'URL replacements', 'URL replacements rewrite only the matched part of a URL with a regular expression substitution; SpliceTap\'s redirects replace the whole URL, so they are not imported. Recreate them as redirect rules.']
    ];

    const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
    // Lookarounds and backreferences: fine in the page, refused by Chrome's RE2.
    const NOT_RE2_RE = /\(\?(?:=|!|<=|<!)|\\[1-9]|\\k</;
    // C0/C1 controls and the Unicode line/paragraph separators (U+2028, U+2029).
    const CONTROL_RE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+', 'g');

    const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const text = (v) => (typeof v === 'string' ? v : (v === undefined || v === null ? '' : String(v)));
    const unique = (list) => list.filter((v, i) => list.indexOf(v) === i);
    const listOf = (v) => (Array.isArray(v) ? v.filter(isObj) : []);
    const isOn = (entry) => entry.enabled !== false;

    function dep(globalName, modulePath) {
        if (global[globalName]) return global[globalName];
        try {
            return typeof require === 'function' ? require(modulePath) : null;
        } catch (e) {
            return null;
        }
    }
    const getSchema = () => dep('SpliceTapRuleSchema', '../rule-schema.js');
    function nameMax() {
        const common = dep('SpliceTapCommon', '../common.js');
        return (common && common.LIMITS && common.LIMITS.NAME_MAX) || 100;
    }

    const usedIds = new Set();
    function freshId() {
        const common = dep('SpliceTapCommon', '../common.js');
        for (;;) {
            const id = common && common.generateId
                ? common.generateId('rule')
                : `rule_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
            if (!usedIds.has(id)) {
                usedIds.add(id);
                return id;
            }
        }
    }

    function truncate(s, max) {
        if (s.length <= max) return s;
        let cut = max - 1;
        const code = s.charCodeAt(cut - 1);
        if (code >= 0xD800 && code <= 0xDBFF) cut -= 1; // never split a surrogate pair
        return s.slice(0, cut) + '…';
    }
    const cleanName = (raw, fallback) => text(raw).replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim() || fallback;
    const fitName = (base, suffix) => truncate(base, nameMax() - suffix.length) + suffix;
    const shorten = (s, n) => truncate(s, n || 60);

    // ------------------------------------------------------------- records

    function profilesOf(json) {
        let data = json;
        if (typeof data === 'string') {
            try {
                data = JSON.parse(data);
            } catch (e) {
                return null;
            }
        }
        if (Array.isArray(data)) return data;
        if (isObj(data)) {
            if (Array.isArray(data.profiles)) return data.profiles;
            if (typeof data.title === 'string' && LIST_FIELDS.some((f) => Array.isArray(data[f]))) return [data];
        }
        return null;
    }

    const isProfile = (p) => isObj(p) && typeof p.title === 'string' && LIST_FIELDS.some((f) => Array.isArray(p[f]));

    function detect(json) {
        const profiles = profilesOf(json);
        return !!profiles && profiles.length > 0 && profiles.every(isProfile);
    }

    // ------------------------------------------------------------- filters

    // The v1 `filters` list (tagged by type) as the three v2 lists it became.
    function legacyFilters(profile) {
        const out = { urlFilters: [], excludeUrlFilters: [], resourceFilters: [] };
        listOf(profile.filters).forEach((f) => {
            if (f.type === 'urls') out.urlFilters.push(f);
            else if (f.type === 'excludeUrls') out.excludeUrlFilters.push(f);
            else if (f.type === 'types') out.resourceFilters.push(f);
        });
        return out;
    }

    function domainFromEntry(entry) {
        const raw = ['initiatorDomain', 'domain', 'value', 'urlRegex'].map((k) => entry[k]).find((v) => typeof v === 'string' && v.trim() !== '');
        if (!raw) return null;
        let s = raw.trim().toLowerCase().replace(/^[a-z*][a-z0-9+.*-]*:\/\//, '');
        s = s.split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/^\*+\.?/, '');
        return HOST_RE.test(s) && s.length <= 253 ? s : null;
    }

    function regexProblem(source) {
        if (source === '') return null;
        try {
            new RegExp(source);
        } catch (e) {
            return 'it is not a regular expression SpliceTap can read (' + shorten(e.message, 60) + ')';
        }
        if (NOT_RE2_RE.test(source)) {
            return 'it uses a lookahead, lookbehind or backreference, which Chrome\'s network layer cannot evaluate, and a headers rule is applied there';
        }
        return null;
    }

    /**
     * What a profile's filters say, in SpliceTap's terms:
     *   urls      the include regexes (an empty list means every URL)
     *   badUrls   include regexes that cannot be imported (skipped, with a reason)
     *   resourceTypes / pageDomains   when the profile narrows them
     *   blockers  filters with no SpliceTap counterpart; the profile imports turned off
     */
    function readFilters(profile) {
        const legacy = legacyFilters(profile);
        const notes = [];
        const blockers = [];
        const urls = [];
        const badUrls = [];

        const include = listOf(profile.urlFilters).concat(legacy.urlFilters).filter(isOn);
        include.forEach((f) => {
            const source = text(f.urlRegex);
            const problem = regexProblem(source);
            if (problem) badUrls.push(`The URL filter "${shorten(source)}" was not imported: ${problem}.`);
            else urls.push(source);
        });

        const types = [];
        const unknownTypes = [];
        let typeListEmpty = false;
        listOf(profile.resourceFilters).concat(legacy.resourceFilters).filter(isOn).forEach((f) => {
            const list = Array.isArray(f.resourceType) ? f.resourceType : [];
            if (list.length === 0) typeListEmpty = true;
            list.forEach((t) => {
                const mine = RESOURCE_TYPES.get(text(t).toLowerCase());
                if (!mine) unknownTypes.push(text(t));
                else if (!types.includes(mine)) types.push(mine);
            });
        });
        if (typeListEmpty) notes.push('An empty resource-type filter was ignored.');
        if (unknownTypes.length) notes.push(`Ignored resource type(s) SpliceTap does not know: ${unique(unknownTypes).map((t) => shorten(t, 30)).join(', ')}.`);
        if (types.length === 0 && unknownTypes.length > 0) blockers.push('a resource-type filter naming only types SpliceTap does not know');

        const domains = [];
        listOf(profile.initiatorDomainFilters).filter(isOn).forEach((f) => {
            const host = domainFromEntry(f);
            if (host) { if (!domains.includes(host)) domains.push(host); } else blockers.push('an initiator-domain filter SpliceTap could not read as a plain host name');
        });

        UNSUPPORTED_FILTERS.forEach(([field, label]) => {
            const count = listOf(profile[field]).concat(field === 'excludeUrlFilters' ? legacy.excludeUrlFilters : []).filter(isOn).length;
            if (count > 0) blockers.push(label + (count > 1 ? ` (${count})` : ''));
        });

        return { urls, badUrls, resourceTypes: types, pageDomains: domains.slice(0, 20), blockers, notes };
    }

    // ------------------------------------------------------------- headers

    function modeOf(entry, profile) {
        const own = entry.appendMode !== undefined ? entry.appendMode : profile.appendMode;
        if (own === 'comma') return 'comma';
        if (own === 'append' || own === 'true' || own === true) return 'append';
        return null;
    }

    /**
     * The operations of one side, split by whether the entry is switched on.
     * dropped: entries SpliceTap cannot carry, with a reason; notes: changes.
     */
    function buildOps(entries, side, profile) {
        const schema = getSchema();
        const on = [];
        const off = [];
        const dropped = [];
        const notes = { on: [], off: [] };
        const seen = { on: new Set(), off: new Set() };
        entries.forEach((entry) => {
            const name = text(entry.name).trim();
            if (name === '') return; // ModHeader keeps a blank row for the next header
            if (name.toLowerCase() === '__proto__') { dropped.push(`${name} (not a usable header name)`); return; }
            const value = text(entry.value);
            const mode = modeOf(entry, profile);
            const sendEmpty = (entry.sendEmptyHeader !== undefined ? entry.sendEmptyHeader : profile.sendEmptyHeader) === true;
            const bucket = isOn(entry) ? 'on' : 'off';
            const note = [];
            let op;
            if (value === '' && !sendEmpty) {
                op = { op: 'remove', name };
                note.push(`${name} has an empty value, which in ModHeader removes the header; it became a remove operation.`);
            } else if (mode && side === 'response') {
                op = { op: 'append', name, value };
                if (mode === 'append') note.push(`${name} is appended without a separator in ModHeader; SpliceTap adds it as a separate value.`);
            } else {
                op = { op: 'set', name, value };
                if (mode) note.push(`${name} is appended to the existing value in ModHeader; Chrome cannot append to a request header, so SpliceTap sets it, replacing any existing value.`);
            }
            if (schema && schema.validateHeadersMod) {
                const res = schema.validateHeadersMod({ [side]: [op] });
                if (!res.valid) {
                    dropped.push(`${name} (${res.errors[0].replace(/^(?:Request|Response) header #d+: /, '')})`);
                    return;
                }
            }
            const lower = name.toLowerCase();
            if (seen[bucket].has(lower)) { dropped.push(`${name} (listed twice on the ${side} side; only the first applies)`); return; }
            seen[bucket].add(lower);
            notes[bucket].push(...note);
            (bucket === 'on' ? on : off).push(op);
        });
        return { on, off, dropped, notes };
    }

    // ------------------------------------------------------------- convert

    function convert(json, options) {
        const opts = Object.assign({}, DEFAULTS, isObj(options) ? options : {});
        const out = { rules: [], skipped: [], warnings: [] };
        const profiles = profilesOf(json);
        if (!profiles) {
            out.skipped.push({ name: FILE_LABEL, reason: 'This is not a ModHeader export (expected the JSON list of profiles that Export > Export JSON saves).' });
            return out;
        }
        const schema = getSchema();
        const activeProfiles = [];

        profiles.forEach((profile, pi) => {
            if (!isProfile(profile)) {
                out.skipped.push({ name: `Entry ${pi + 1}`, reason: 'It is not a ModHeader profile (no title and lists of headers or filters).' });
                return;
            }
            const title = cleanName(profile.title, `Profile ${pi + 1}`);
            const profileOff = profile.enabled === false || profile.isSelected === false;

            SKIPPED_LISTS.forEach(([field, label, why]) => {
                const count = listOf(profile[field]).filter((e) => text(e.name).trim() !== '').length;
                if (count > 0) out.skipped.push({ name: fitName(title, ` (${label})`), reason: `${count} entr${count === 1 ? 'y' : 'ies'} not imported. ${why}` });
            });

            const request = buildOps(listOf(profile.headers), 'request', profile);
            const response = buildOps(listOf(profile.respHeaders), 'response', profile);
            const filters = readFilters(profile);
            const dropped = request.dropped.concat(response.dropped);
            const notes = { on: request.notes.on.concat(response.notes.on, filters.notes), off: request.notes.off.concat(response.notes.off, filters.notes) };

            filters.badUrls.forEach((reason) => out.skipped.push({ name: title, reason }));
            const usable = filters.urls.length > 0 || filters.badUrls.length === 0;
            const patterns = filters.urls.length > 0 ? filters.urls.map((u) => (u === '' ? '*' : `/${u}/`)) : (usable ? ['*'] : []);

            const buckets = [
                { state: 'on', ops: { request: request.on, response: response.on }, suffix: '' },
                { state: 'off', ops: { request: request.off, response: response.off }, suffix: ' (disabled entries)' }
            ];
            let made = 0;
            let enabledMade = false;
            buckets.forEach((bucket) => {
                const headersMod = {};
                if (bucket.ops.request.length) headersMod.request = bucket.ops.request;
                if (bucket.ops.response.length) headersMod.response = bucket.ops.response;
                if (!headersMod.request && !headersMod.response) return;
                patterns.forEach((pattern, n) => {
                    const extra = patterns.length > 1 ? ` #${n + 1}` : '';
                    const name = fitName(title, bucket.suffix + extra);
                    const enabled = bucket.state === 'on' && !profileOff && filters.blockers.length === 0;
                    const match = { url: pattern, method: '*' };
                    if (filters.resourceTypes.length) match.resourceTypes = filters.resourceTypes.slice();
                    if (filters.pageDomains.length) match.pageDomains = filters.pageDomains.slice();
                    const rule = { id: freshId(), name, type: 'headers', enabled, created: new Date().toISOString(), match, headersMod };
                    if (opts.validate && schema && schema.validateRule) {
                        const res = schema.validateRule(rule);
                        if (!res.valid) {
                            out.skipped.push({ name, reason: res.errors.join(' ') });
                            return;
                        }
                    }
                    out.rules.push(rule);
                    made++;
                    if (enabled) enabledMade = true;
                    const messages = [];
                    if (bucket.state === 'off') messages.push('These header entries are switched off in ModHeader, so the rule is imported turned off.');
                    if (profileOff) messages.push('The profile is switched off in ModHeader, so the rule is imported turned off.');
                    if (filters.blockers.length) {
                        messages.push(`Imported turned off: the ModHeader profile has ${filters.blockers.join(', ')}, which SpliceTap cannot express. Turned on as it is, this rule would apply to more requests than ModHeader's did.`);
                    }
                    if (dropped.length) messages.push(`Dropped header(s): ${dropped.join('; ')}.`);
                    if (filters.urls.length > 1 && n === 0) messages.push(`The profile has ${filters.urls.length} URL filters; SpliceTap matches one URL per rule, so there is one rule per filter.`);
                    if (!match.resourceTypes) messages.push('ModHeader applies this to every resource type; this rule affects fetch and XHR requests only unless you add resource types in the editor.');
                    if (filters.pageDomains.length) messages.push('The initiator-domain filter became page domains: SpliceTap matches the site and its subdomains.');
                    unique(messages.concat(notes[bucket.state])).forEach((message) => out.warnings.push({ name, message }));
                });
            });
            if (made === 0 && dropped.length > 0 && request.on.length + response.on.length + request.off.length + response.off.length === 0) {
                out.skipped.push({ name: title, reason: `No header could be imported: ${dropped.join('; ')}.` });
            }
            if (enabledMade) {
                const settings = new Map(); // "side:name" -> the ops this profile applies to that header
                [['request', request.on], ['response', response.on]].forEach(([side, ops]) => {
                    ops.forEach((op) => {
                        const key = `${side}:${String(op.name).toLowerCase()}`;
                        if (!settings.has(key)) settings.set(key, new Set());
                        settings.get(key).add(`${op.op}=${op.value === undefined ? '' : op.value}`);
                    });
                });
                activeProfiles.push({ title, settings });
            }
        });

        // ModHeader stacks every active profile on a request, and so does Chrome
        // (both rules' headers apply). They only disagree when two profiles
        // set the same header to different values: Chrome keeps one of them.
        const conflicts = new Map(); // "side:name" -> Set of profile titles, only where the values differ
        const seenSettings = new Map();
        activeProfiles.forEach(({ title, settings }) => {
            settings.forEach((values, key) => {
                const sig = Array.from(values).sort().join('|');
                const prior = seenSettings.get(key);
                if (!prior) { seenSettings.set(key, { sig, titles: [title] }); return; }
                prior.titles.push(title);
                if (prior.sig !== sig) conflicts.set(key, prior.titles);
            });
        });
        conflicts.forEach((titles, key) => {
            const [side, name] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
            out.warnings.push({
                name: FILE_LABEL,
                message: `Profiles ${Array.from(new Set(titles)).slice(0, 5).map((t) => shorten(t, 30)).join(', ')} set the ${side} header "${name}" to different values. ModHeader lets the later profile win; where their URL filters overlap, Chrome applies only one of the values, so check which one you want.`
            });
        });
        return out;
    }

    const api = { detect, convert };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapImporters = global.SpliceTapImporters || {};
    global.SpliceTapImporters.modheader = api;
})(typeof window !== 'undefined' ? window : globalThis);
