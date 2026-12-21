/**
 * SpliceTap Charles Importer
 * B3-IMPORT-CHARLES: converts Charles Proxy tool exports (XML) into SpliceTap
 * rules (UMD). Loads as: (a) a plain script in the popup, (b) a CommonJS
 * module under Jest (jsdom: the XML is read with DOMParser).
 *
 * Formats (Tools > Rewrite / Map Remote / Black List > Export, or Tools >
 * Import/Export Settings, which wraps every tool in <charles-export>):
 *
 *   <rewriteSet-array>
 *     <rewriteSet>  <active/> <name/>
 *       <hosts><locationPatterns><locationMatch>
 *         <location><protocol/><host/><port/><path/><query/></location><enabled/>
 *       </locationMatch></locationPatterns></hosts>
 *       <rules><rewriteRule>
 *         <active/> <ruleType/> <matchHeader/> <matchValue/> <matchHeaderRegex/> <matchValueRegex/>
 *         <matchRequest/> <matchResponse/> <newHeader/> <newValue/> <newHeaderRegex/> <newValueRegex/>
 *         <matchWholeValue/> <caseSensitive/> <replaceType/>
 *       </rewriteRule></rules>
 *     </rewriteSet>
 *   </rewriteSet-array>
 *   <map> <toolEnabled/> <mappings><mapMapping>
 *       <sourceLocation>..</sourceLocation> <destLocation>..</destLocation> <preserveHostHeader/> <enabled/>
 *   </mapMapping></mappings> </map>
 *   <blacklist> <locations><locationPatterns>..</locationPatterns></locations> <toolEnabled/> <action/> </blacklist>
 *
 * Read from charlesproxy.com's Rewrite documentation and public exports
 * (gists by ebruchez, shantur and F1LT3R for <rewriteSet-array>; the settings
 * file in thyrlian/MacManual for the tool wrappers, <map> and <blacklist>).
 * ruleType values: 1 (Add Header) and 7 (Body) are confirmed by public
 * exports; the rest follow Charles's own order (2 Modify Header, 3 Remove
 * Header, 4 Host, 5 Path, 6 URL, 8 Add / 9 Modify / 10 Remove Query Param,
 * 11 Response Status) and the <mapMapping> element names are from Charles's
 * serialiser; neither is published, so test an import before relying on it.
 *
 * Principle (as in requestly.js): never silently change what a rule does. What
 * cannot be represented is SKIPPED with a reason; what can be represented
 * with a difference is converted with a WARNING.
 *
 *   convert(xmlText[, options]) -> { rules, skipped: [{name, reason}], warnings: [{name, message}] }
 *   options.validate  run the shared schema over every result (default true)
 *                     and skip what it refuses, with its reason.
 */
(function (global) {
    'use strict';

    const DEFAULTS = { validate: true };
    const FILE_LABEL = 'Charles file';
    const REACH = 'Charles applies this to every kind of request; this rule affects fetch and XHR requests only unless you add resource types in the editor.';
    const NAME_PREFIX = 'Charles: ';

    const RULE_TYPES = {
        1: 'add-header', 2: 'modify-header', 3: 'remove-header', 4: 'host', 5: 'path', 6: 'url',
        7: 'body', 8: 'add-query', 9: 'modify-query', 10: 'remove-query', 11: 'status'
    };
    const SKIP_REASONS = {
        host: 'A Host rewrite changes one part of the URL by search and replace; SpliceTap redirects whole URLs. Recreate it as a redirect rule, or use Map Remote.',
        path: 'A Path rewrite changes one part of the URL by search and replace; SpliceTap redirects whole URLs. Recreate it as a redirect rule, or use Map Remote.',
        body: 'A Body rewrite searches and replaces text inside the request or response body; SpliceTap can replace a body or patch JSON fields, not search and replace text.',
        status: 'A Response Status rewrite changes a status only when it matches another status; SpliceTap\'s mocks answer or patch every response of the rule.'
    };

    const C0_C1 = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+', 'g');
    const isObj = (v) => v !== null && typeof v === 'object';
    const unique = (list) => list.filter((v, i) => list.indexOf(v) === i);
    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const escapeWithStar = (s, star) => s.split('*').map(escapeRegex).join(star);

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
    const cleanName = (raw, fallback) => String(raw === undefined || raw === null ? '' : raw).replace(C0_C1, ' ').replace(/\s+/g, ' ').trim() || fallback;
    const fitName = (base, suffix) => truncate(NAME_PREFIX + base, nameMax() - suffix.length) + suffix;
    const shorten = (s, n) => truncate(s, n || 60);

    // ------------------------------------------------------------- XML helpers

    function childEl(el, tag) {
        if (!el) return null;
        const kids = el.children || [];
        for (let i = 0; i < kids.length; i++) if (kids[i].tagName === tag) return kids[i];
        return null;
    }
    function textOf(el, tag) {
        const c = childEl(el, tag);
        return c ? c.textContent : '';
    }
    // Charles writes true/false; a missing element takes the default.
    function flag(el, tag, dflt) {
        const c = childEl(el, tag);
        if (!c) return dflt;
        return c.textContent.trim().toLowerCase() === 'true';
    }
    const descendants = (root, tag) => Array.from(root.getElementsByTagName(tag));

    function parseXml(xml) {
        if (typeof xml !== 'string' || xml.trim() === '') return null;
        const Parser = global.DOMParser || (typeof DOMParser !== 'undefined' ? DOMParser : null);
        if (!Parser) return null;
        try {
            const doc = new Parser().parseFromString(xml, 'application/xml');
            if (!doc || !doc.documentElement || doc.getElementsByTagName('parsererror').length > 0) return null;
            return doc;
        } catch (e) {
            return null;
        }
    }

    const MARKERS = /<rewriteSet-array|<rewriteSet[\s>]|<mapMapping[\s>]|<blacklist[\s>]|<charles-export|<\?charles\s/;
    function detect(input) {
        if (typeof input !== 'string') return false;
        const head = input.trim();
        if (head.charAt(0) !== '<') return false;
        return MARKERS.test(head);
    }

    // ------------------------------------------------------------- locations

    function readLocation(el) {
        return {
            protocol: textOf(el, 'protocol').trim(),
            host: textOf(el, 'host').trim(),
            port: textOf(el, 'port').trim(),
            path: textOf(el, 'path').trim(),
            query: textOf(el, 'query').trim()
        };
    }
    const isEmptyLocation = (l) => !l.protocol && !l.host && !l.port && !l.path && !l.query;

    /**
     * A Charles location (protocol, host, port, path, query, each optional, `*`
     * a wildcard) as a regex over the whole URL. An empty location is every URL.
     */
    function authorityParts(loc) {
        if (loc.protocol && !/^[A-Za-z*]+$/.test(loc.protocol)) {
            return { skip: `The protocol "${shorten(loc.protocol, 20)}" is not http, https or *.` };
        }
        if (loc.host && !/^[A-Za-z0-9._*-]+$/.test(loc.host)) {
            return { skip: `The host "${shorten(loc.host, 40)}" uses characters SpliceTap cannot match (only letters, digits, ".", "-", "_" and "*" are read).` };
        }
        if (loc.port && !/^\d{1,5}$/.test(loc.port)) return { skip: `The port "${shorten(loc.port, 10)}" is not a number.` };
        let proto = loc.protocol && loc.protocol !== '*' ? loc.protocol.toLowerCase() : 'https?';
        // BUG-8: with no protocol named, the default ports say which one is
        // meant (443 is https, 80 is http), and the port is optional in the
        // URL because browsers drop it.
        if (proto === 'https?' && loc.port === '443') proto = 'https';
        else if (proto === 'https?' && loc.port === '80') proto = 'http';
        const host = loc.host ? escapeWithStar(loc.host, '[^\\/?#]*') : '[^\\/?#]*';
        const defaultPort = proto === 'https' ? '443' : (proto === 'http' ? '80' : null);
        let port = '(?::\\d+)?';
        if (loc.port) port = loc.port === defaultPort ? `(?::${loc.port})?` : `:${loc.port}`;
        return { proto, host, port };
    }

    function locationRegex(loc) {
        if (isEmptyLocation(loc)) return { any: true };
        const a = authorityParts(loc);
        if (a.skip) return a;
        let path = '(?:\\/[^?#]*)?';
        if (loc.path) path = escapeWithStar(loc.path.charAt(0) === '/' ? loc.path : '/' + loc.path, '[^?#]*');
        let query = '(?:\\?[^#]*)?';
        if (loc.query && !/^\*+$/.test(loc.query)) query = '\\?' + escapeWithStar(loc.query, '[^#]*');
        return { pattern: `/^${a.proto}:\\/\\/${a.host}${a.port}${path}${query}(?:#.*)?$/` };
    }

    // The enabled <locationMatch> entries under `parent` (any depth).
    function enabledLocations(parent) {
        return descendants(parent, 'locationMatch')
            .filter((m) => flag(m, 'enabled', true))
            .map((m) => readLocation(childEl(m, 'location')));
    }

    // ------------------------------------------------------------- rewrite tool

    function headerOp(side, kind, name, value) {
        if (kind === 'remove') return { op: 'remove', name };
        if (kind === 'add' && side === 'response') return { op: 'append', name, value };
        return { op: 'set', name, value };
    }

    /**
     * One <rewriteRule>. Returns { skip } or { header: {request, response} ops,
     * query: {add, remove}, redirect } plus notes. `anyLocation` says whether
     * the rule set is limited to some locations (a URL rewrite cannot be).
     */
    function readRewriteRule(rule, anyLocation) {
        const type = RULE_TYPES[Number(textOf(rule, 'ruleType').trim())];
        const matchName = textOf(rule, 'matchHeader').trim();
        const matchValue = textOf(rule, 'matchValue');
        const newName = textOf(rule, 'newHeader').trim();
        const newValue = textOf(rule, 'newValue');
        const regex = flag(rule, 'matchHeaderRegex', false) || flag(rule, 'matchValueRegex', false)
            || flag(rule, 'newHeaderRegex', false) || flag(rule, 'newValueRegex', false);
        const request = flag(rule, 'matchRequest', false);
        const response = flag(rule, 'matchResponse', false);
        const notes = [];
        if (!type) return { skip: `Unknown Charles rewrite rule type ${shorten(textOf(rule, 'ruleType').trim() || '(none)', 10)}.` };
        if (SKIP_REASONS[type]) return { skip: SKIP_REASONS[type] };

        if (type === 'url') {
            if (!anyLocation) return { skip: 'A URL rewrite inside a rule set limited to some locations needs both the location and the rewrite\'s own match, and a SpliceTap rule has one URL pattern. Use Map Remote, or a rule set with no locations.' };
            if (regex) return { skip: 'A URL rewrite that uses a regular expression is not imported.' };
            if (!/^https?:\/\//i.test(matchValue) || !/^https?:\/\//i.test(newValue)) {
                return { skip: 'Only a URL rewrite from one http(s) URL to another can be imported (anything else changes part of a URL).' };
            }
            if (/\$[1-9]/.test(newValue)) return { skip: 'The new URL contains $1-$9, which SpliceTap would read as a capture reference.' };
            const whole = flag(rule, 'matchWholeValue', false);
            return {
                redirect: {
                    pattern: `/^${escapeRegex(matchValue)}${whole ? '' : '(.*)'}$/`,
                    destination: whole ? newValue : newValue + '$1'
                },
                notes: whole ? [] : ['Charles replaces the matched text; SpliceTap sends the URL to the new address followed by whatever came after the matched text.']
            };
        }

        if (regex) return { skip: 'The rule uses a regular expression, which has no equivalent in a SpliceTap header or query-parameter rule.' };

        if (type === 'add-query' || type === 'modify-query' || type === 'remove-query') {
            if (type === 'remove-query') {
                if (!matchName) return { skip: 'The query-parameter name to remove is empty.' };
                if (matchValue) return { skip: 'Removing a query parameter only when it has a given value is not supported; SpliceTap removes it whatever its value.' };
                return { query: { remove: [matchName] }, notes };
            }
            if (!newName) return { skip: 'The query-parameter name is empty.' };
            if (type === 'modify-query') {
                if (!matchName || matchName.toLowerCase() !== newName.toLowerCase() || matchValue) {
                    return { skip: 'A Modify Query Param rule that matches a value or renames the parameter is not supported; only "set this parameter to this value" is.' };
                }
                notes.push('Charles changes the parameter only when the request has it; SpliceTap sets it on every matching request.');
            }
            return { query: { add: [{ key: newName, value: newValue }] }, notes };
        }

        // header rules
        if (!request && !response) return { skip: 'The rule is applied to neither requests nor responses.' };
        const sides = [].concat(request ? ['request'] : [], response ? ['response'] : []);
        if (type === 'remove-header') {
            if (!matchName) return { skip: 'The header name to remove is empty.' };
            if (matchValue) return { skip: 'Removing a header only when it has a given value is not supported; SpliceTap removes it whatever its value.' };
            return { header: sides.map((s) => [s, headerOp(s, 'remove', matchName)]), notes };
        }
        if (!newName) return { skip: 'The header name is empty.' };
        if (type === 'modify-header') {
            if (!matchName || matchName.toLowerCase() !== newName.toLowerCase() || matchValue) {
                return { skip: 'A Modify Header rule that matches a value or renames the header is not supported; only "set this header to this value" is.' };
            }
            notes.push('Charles changes the header only when the message has it; SpliceTap sets it on every matching request or response.');
        } else if (request) {
            notes.push('Add Header adds another header line in Charles; SpliceTap sets the request header, replacing any existing value.');
        }
        return { header: sides.map((s) => [s, headerOp(s, type === 'add-header' ? 'add' : 'set', newName, newValue)]), notes };
    }

    // ------------------------------------------------------------- convert

    function convert(xml, options) {
        const opts = Object.assign({}, DEFAULTS, isObj(options) ? options : {});
        const out = { rules: [], skipped: [], warnings: [] };
        const doc = parseXml(xml);
        if (!doc) {
            out.skipped.push({ name: FILE_LABEL, reason: 'This is not a Charles export (expected the XML file from a Charles tool\'s Export button, or from Import/Export Settings).' });
            return out;
        }
        const schema = getSchema();

        // Builds, validates and records one rule. `notes` are warnings about it.
        function emit(rule, notes) {
            const full = Object.assign({ id: freshId(), created: new Date().toISOString() }, rule);
            if (opts.validate && schema && schema.validateRule) {
                const res = schema.validateRule(full);
                if (!res.valid) {
                    out.skipped.push({ name: full.name, reason: res.errors.join(' ') });
                    return false;
                }
            }
            out.rules.push(full);
            unique(notes).forEach((message) => out.warnings.push({ name: full.name, message }));
            return true;
        }

        const toolOff = (el) => {
            let node = el.parentNode;
            while (node && node.nodeType === 1) {
                if (flag(node, 'toolEnabled', true) === false) return true;
                node = node.parentNode;
            }
            return false;
        };
        const toolNote = 'The Charles tool is switched off in this export, so the rule is imported turned off.';

        // ---- Rewrite sets
        descendants(doc, 'rewriteSet').forEach((set, si) => {
            const setName = cleanName(textOf(set, 'name'), `Rewrite set ${si + 1}`);
            const setOn = flag(set, 'active', true) && !toolOff(set);
            const hostsEl = childEl(set, 'hosts');
            const locs = hostsEl ? enabledLocations(hostsEl) : [];
            const patterns = [];
            const baseNotes = [];
            if (!setOn) baseNotes.push(flag(set, 'active', true) ? toolNote : 'The rule set is switched off in Charles, so its rules are imported turned off.');
            if (locs.length === 0) {
                patterns.push('*');
                baseNotes.push('The rule set has no locations, so it applies to every URL.');
            }
            locs.forEach((loc, n) => {
                const r = locationRegex(loc);
                if (r.skip) out.skipped.push({ name: fitName(setName, ` (location ${n + 1})`), reason: r.reason || r.skip });
                else patterns.push(r.any ? '*' : r.pattern);
            });
            if (locs.length > 0 && locs.every(isEmptyLocation)) baseNotes.push('A location with no fields applies to every URL.');
            const anyLocation = locs.length === 0 || locs.every(isEmptyLocation);

            const buckets = {
                on: { request: [], response: [], add: [], remove: [], redirects: [], hnotes: [], qnotes: [] },
                off: { request: [], response: [], add: [], remove: [], redirects: [], hnotes: [], qnotes: [] }
            };
            const seen = {};
            const rules = descendants(set, 'rewriteRule');
            rules.forEach((rule, ri) => {
                const label = fitName(setName, ` (rule ${ri + 1})`);
                const read = readRewriteRule(rule, anyLocation);
                if (read.skip) { out.skipped.push({ name: label, reason: read.skip }); return; }
                const b = buckets[flag(rule, 'active', true) ? 'on' : 'off'];
                const key = flag(rule, 'active', true) ? 'on' : 'off';
                if (read.header) b.hnotes.push(...read.notes);
                if (read.query) b.qnotes.push(...read.notes);
                if (read.header) {
                    read.header.forEach(([side, op]) => {
                        const k = `${key}:${side}:${op.name.toLowerCase()}`;
                        if (seen[k]) { out.skipped.push({ name: label, reason: `${op.name} is already changed by an earlier rule of this set on the ${side} side; only the first applies in SpliceTap.` }); return; }
                        seen[k] = true;
                        b[side].push(op);
                    });
                }
                if (read.query) {
                    (read.query.add || []).forEach((p) => b.add.push(p));
                    (read.query.remove || []).forEach((k) => b.remove.push(k));
                }
                if (read.redirect) b.redirects.push(Object.assign({ notes: read.notes }, read.redirect));
            });

            ['on', 'off'].forEach((state) => {
                const b = buckets[state];
                const suffix = state === 'off' ? ' (turned-off rules)' : '';
                const enabled = setOn && state === 'on';
                const notes = (own, n) => baseNotes.concat(own, state === 'off' ? ['These rules are switched off in Charles, so they are imported turned off.'] : [], n || []);
                patterns.forEach((pattern, pi) => {
                    const loc = patterns.length > 1 ? ` #${pi + 1}` : '';
                    if (b.request.length || b.response.length) {
                        const headersMod = {};
                        if (b.request.length) headersMod.request = b.request;
                        if (b.response.length) headersMod.response = b.response;
                        emit({
                            name: fitName(setName, `${suffix}${loc}`), type: 'headers', enabled,
                            match: { url: pattern, method: '*' }, headersMod
                        }, notes(b.hnotes, [REACH]));
                    }
                    if (b.add.length || b.remove.length) {
                        emit({
                            name: fitName(setName, ` (query)${suffix}${loc}`), type: 'queryparams', enabled,
                            match: { url: pattern, method: '*' }, queryParams: { add: b.add, remove: b.remove }
                        }, notes(b.qnotes, [REACH]));
                    }
                });
                b.redirects.forEach((r, ri) => {
                    emit({
                        name: fitName(setName, ` (URL ${ri + 1})${suffix}`), type: 'redirect', enabled, appliesTo: 'all',
                        match: { url: r.pattern, method: '*' }, redirect: { destination: r.destination }
                    }, notes(r.notes));
                });
            });
            if (rules.length === 0 && patterns.length > 0) {
                out.skipped.push({ name: fitName(setName, ''), reason: 'The rule set has no rules.' });
            }
        });

        // ---- Map Remote
        descendants(doc, 'mapMapping').forEach((m, mi) => {
            const src = readLocation(childEl(m, 'sourceLocation'));
            const dst = readLocation(childEl(m, 'destLocation'));
            const label = fitName(`Map Remote ${mi + 1}${src.host ? ' ' + shorten(src.host, 40) : ''}`, '');
            const on = flag(m, 'enabled', true) && !toolOff(m);
            const notes = [];
            if (!flag(m, 'enabled', true)) notes.push('The mapping is switched off in Charles, so it is imported turned off.');
            else if (!on) notes.push(toolNote);
            if (isEmptyLocation(src)) { out.skipped.push({ name: label, reason: 'The mapping has no source location.' }); return; }
            if (!dst.host) { out.skipped.push({ name: label, reason: 'The mapping has no destination host (Charles would keep the request\'s own host, which SpliceTap cannot express).' }); return; }
            if (!/^[A-Za-z0-9._-]+$/.test(dst.host)) { out.skipped.push({ name: label, reason: `The destination host "${shorten(dst.host, 40)}" is not a plain host name.` }); return; }
            const proto = (dst.protocol || (src.protocol && src.protocol !== '*' ? src.protocol : '')).toLowerCase();
            if (proto !== 'http' && proto !== 'https') { out.skipped.push({ name: label, reason: 'The destination protocol is not http or https (and the source names no single protocol to keep).' }); return; }
            if (dst.port && !/^\d{1,5}$/.test(dst.port)) { out.skipped.push({ name: label, reason: `The destination port "${shorten(dst.port, 10)}" is not a number.` }); return; }
            const from = locationRegex(Object.assign({}, src, { path: src.path, query: src.query }));
            if (from.skip) { out.skipped.push({ name: label, reason: from.skip }); return; }
            if (src.path.includes('*') || src.query.includes('*') || dst.path.includes('*')) {
                out.skipped.push({ name: label, reason: 'A wildcard in a Map Remote path or query is not imported: how Charles carries it into the destination is not something SpliceTap can reproduce faithfully.' });
                return;
            }
            // Fields left blank in "Map To" keep the request's own value.
            const authority = `${proto}://${dst.host}${dst.port ? ':' + dst.port : ''}`;
            const keepRest = !dst.path;
            let pattern;
            let destination;
            if (keepRest) {
                if (src.path || src.query) {
                    out.skipped.push({ name: label, reason: 'A Map Remote that narrows the source by path or query but keeps the path in the destination is not imported: the part to carry over cannot be told apart from the part matched.' });
                    return;
                }
                // Everything after the authority is carried over.
                const auth = authorityParts(src);
                const keepPort = !dst.port && src.port && src.port !== (auth.proto === 'https' ? '443' : (auth.proto === 'http' ? '80' : null));
                pattern = `/^${auth.proto}:\\/\\/${auth.host}${keepPort ? `(:${src.port})` : auth.port}\\/(.*)$/`;
                destination = keepPort ? `${authority}$1/$2` : authority + '/$1';
            } else {
                // BUG-5: a blank destination port or query keeps the request's
                // own, so capture each and put it back after the new path.
                const a = authorityParts(src);
                const srcDefaultPort = a.proto === 'https' ? '443' : (a.proto === 'http' ? '80' : null);
                const keepPort = !dst.port && src.port !== srcDefaultPort;
                const keepQuery = !dst.query;
                const portPattern = keepPort ? (src.port ? `(:${src.port})` : '((?::\\d+)?)') : a.port;
                const pathPattern = src.path ? escapeWithStar(src.path.charAt(0) === '/' ? src.path : '/' + src.path, '[^?#]*') : '(?:\\/[^?#]*)?';
                const queryBody = src.query ? '\\?' + escapeWithStar(src.query, '[^#]*') : '(?:\\?[^#]*)?';
                pattern = `/^${a.proto}:\\/\\/${a.host}${portPattern}${pathPattern}${keepQuery ? `(${queryBody})` : queryBody}(?:#.*)?$/`;
                const userPart = (dst.path.charAt(0) === '/' ? dst.path : '/' + dst.path) + (dst.query ? '?' + dst.query : '');
                if (/\$[1-9]/.test(userPart)) { out.skipped.push({ name: label, reason: 'The destination contains $1-$9, which SpliceTap would read as a capture reference.' }); return; }
                let n = 0;
                const portRef = keepPort ? `$${++n}` : '';
                const queryRef = keepQuery ? `$${++n}` : '';
                destination = `${proto}://${dst.host}${dst.port ? ':' + dst.port : portRef}${userPart}${queryRef}`;
                notes.push('Charles replaces the path with the destination path; check that the destination is the address you expect.');
            }
            if (keepRest && /\$[1-9]/.test(destination.replace(/\$1$/, '').replace(/\$1\/\$2$/, ''))) { out.skipped.push({ name: label, reason: 'The destination contains $1-$9, which SpliceTap would read as a capture reference.' }); return; }
            if (flag(m, 'preserveHostHeader', false)) notes.push('"Preserve host header" is on in Charles; SpliceTap sends the destination\'s own Host header.');
            emit({
                name: label, type: 'redirect', enabled: on, appliesTo: 'all',
                match: { url: pattern, method: '*' }, redirect: { destination }
            }, notes);
        });

        // ---- Block List
        descendants(doc, 'blacklist').forEach((bl, bi) => {
            const locs = enabledLocations(bl);
            const on = !toolOff(bl) && flag(bl, 'toolEnabled', true);
            const base = `Block List${descendants(doc, 'blacklist').length > 1 ? ' ' + (bi + 1) : ''}`;
            if (locs.length === 0) { out.skipped.push({ name: fitName(base, ''), reason: 'The Block List has no locations.' }); return; }
            locs.forEach((loc, n) => {
                const label = fitName(base + (loc.host ? ' ' + shorten(loc.host, 40) : ''), locs.length > 1 && !loc.host ? ` #${n + 1}` : '');
                if (isEmptyLocation(loc)) { out.skipped.push({ name: label, reason: 'A Block List location with no fields would block every request; it was not imported.' }); return; }
                const r = locationRegex(loc);
                if (r.skip) { out.skipped.push({ name: label, reason: r.skip }); return; }
                const notes = on ? [] : [toolNote];
                const action = textOf(bl, 'action').trim();
                if (action === '1') notes.push('Charles answers a blocked request with an error response; SpliceTap drops the request.');
                emit({
                    name: label, type: 'block', enabled: on, appliesTo: 'all',
                    match: { url: r.pattern, method: '*' }
                }, notes);
            });
        });

        // ---- Allow List and the rest
        descendants(doc, 'whitelist').forEach((wl) => {
            if (enabledLocations(wl).length > 0) {
                out.skipped.push({ name: 'Charles Allow List', reason: 'An Allow List blocks everything except its locations; SpliceTap has no "all except" block rule.' });
            }
        });

        if (out.rules.length === 0 && out.skipped.length === 0) {
            out.skipped.push({ name: FILE_LABEL, reason: 'The file has no Rewrite sets, Map Remote mappings or Block List entries.' });
        }
        return out;
    }

    const api = { detect, convert };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapImporters = global.SpliceTapImporters || {};
    global.SpliceTapImporters.charles = api;
})(typeof window !== 'undefined' ? window : globalThis);
