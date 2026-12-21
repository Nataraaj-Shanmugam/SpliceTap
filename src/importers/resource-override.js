/**
 * SpliceTap Resource Override Importer
 * B3-IMPORT-RO: converts a Resource Override export into SpliceTap rules (UMD).
 * Loads as: (a) a plain script in the popup, (b) a CommonJS module under Jest.
 *
 * The format was read from github.com/kylepaulsen/ResourceOverride:
 * src/ui/importExport.js (the export is {v: 1, data: [domain, ...]} and the
 * importer accepts the bare array too), src/background/match.js (the `*`
 * wildcard and how a replacement reuses what the stars matched),
 * src/background/requestHandling.js + headerHandling.js (what each rule does),
 * src/background/extractMime.js (how the Content-Type of a file is chosen) and
 * src/ui/headerEditor.js (the "set name: value;remove name" header strings).
 *
 *   domain  { id: "d1", matchUrl, on, rules: [...] }   matchUrl is the PAGE (tab) URL
 *   rule    { type: "normalOverride", match, replace, on }
 *           { type: "fileOverride",   match, file, fileId, on }
 *           { type: "fileInject",     fileName, file, fileId, fileType, injectLocation, on }
 *           { type: "headerRule",     match, requestRules, responseRules, on }
 *
 * Principle (as in requestly.js): never silently change what a rule does. What
 * cannot be represented is SKIPPED with a reason; what can be represented with
 * a difference is converted with a WARNING.
 *
 *   convert(json[, options]) -> { rules, skipped: [{name, reason}], warnings: [{name, message}] }
 *   options.validate  run the shared schema over every result (default true)
 *                     and skip what it refuses, with its reason.
 */
(function (global) {
    'use strict';

    const DEFAULTS = { validate: true };
    const FILE_LABEL = 'Resource Override file';
    const NAME_PREFIX = 'Resource Override: ';
    const GROUP_REF_MAX = 9; // $1..$9 is all a SpliceTap destination can address

    const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
    // C0/C1 controls and the Unicode line/paragraph separators (U+2028, U+2029).
    const CONTROL_RE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+', 'g');

    // Resource Override's own extension map, plus the types a mock is most
    // often written for (B3-IMPORT-RO: .json and friends are not in the original).
    const EXT_TO_MIME = {
        js: 'text/javascript', mjs: 'text/javascript', html: 'text/html', htm: 'text/html',
        css: 'text/css', xml: 'text/xml', json: 'application/json', svg: 'image/svg+xml',
        txt: 'text/plain'
    };

    const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const text = (v) => (typeof v === 'string' ? v : (v === undefined || v === null ? '' : String(v)));
    const unique = (list) => list.filter((v, i) => list.indexOf(v) === i);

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
    const cleanName = (raw) => text(raw).replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
    const ruleName = (detail) => truncate(NAME_PREFIX + (cleanName(detail) || '(no URL)'), nameMax());
    const shorten = (s, n) => truncate(s, n || 60);

    // ------------------------------------------------------------- records

    function domainsOf(json) {
        let data = json;
        if (typeof data === 'string') {
            try {
                data = JSON.parse(data);
            } catch (e) {
                return null;
            }
        }
        if (isObj(data) && Array.isArray(data.data)) data = data.data;
        return Array.isArray(data) ? data : null;
    }

    const isDomain = (d) => isObj(d) && typeof d.matchUrl === 'string' && Array.isArray(d.rules);

    function detect(json) {
        const domains = domainsOf(json);
        if (!domains || domains.length === 0) return false;
        return domains.every(isDomain) && domains.some((d) => d.rules.every((r) => isObj(r) && typeof r.type === 'string'));
    }

    // ------------------------------------------------------------- the `*` wildcard

    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const isSlashWrapped = (p) => p.length >= 2 && p.startsWith('/') && p.endsWith('/');

    /**
     * Resource Override's pattern: `*` (any run of stars) matches anything, the
     * rest is literal, and the whole URL has to match. SpliceTap's own wildcard
     * is the same for a pattern with a `*` in it, so that is used as it is,
     * and a pattern without one (which Resource Override reads as the exact
     * URL, where SpliceTap would read a substring) becomes an anchored regex.
     * `captures` lists the length of each star run, in order: a replacement's
     * stars take what the pattern's stars of the same length matched.
     * forceRegex is for destinations that need capture groups.
     */
    function translatePattern(pattern, forceRegex) {
        const tokens = pattern.split(/(\*+)/).filter((t) => t !== '');
        const captures = tokens.filter((t) => t.charAt(0) === '*').map((t) => t.length);
        // A pattern starting with "/" would be read by SpliceTap as a path on
        // the page's origin, not as part of the full URL Resource Override matches.
        if (captures.length > 0 && !forceRegex && !isSlashWrapped(pattern) && !pattern.startsWith('/')) {
            return { pattern, captures, regex: false };
        }
        const last = tokens.length - 1;
        const body = tokens.map((t, i) => {
            if (t.charAt(0) !== '*') return escapeRegex(t);
            return i === last ? '(.*)' : '(.*?)';
        }).join('');
        return { pattern: '/^' + body + '$/', captures, regex: true };
    }

    /**
     * The destination of a normalOverride: each star run in `replace` takes the
     * next not-yet-used capture of the same length (what match.js does), or
     * stays as literal stars when there is none left.
     */
    function mapReplacement(replace, captures) {
        const pools = {};
        captures.forEach((len, i) => {
            (pools[len] = pools[len] || []).push(i + 1);
        });
        let used = 0;
        let tooMany = false;
        const out = replace.replace(/\*+/g, (run) => {
            const queue = pools[run.length];
            if (!queue || queue.length === 0) return run;
            const n = queue.shift();
            if (n > GROUP_REF_MAX) { tooMany = true; return run; }
            used++;
            return '$' + n;
        });
        return { destination: out, used, tooMany };
    }

    // ------------------------------------------------------------- the page (tab) condition

    /**
     * A domain's matchUrl is matched against the PAGE URL. SpliceTap's
     * counterpart is match.pageDomains: the site (and its subdomains) the
     * request comes from. Anything finer than a host (scheme, port, path) is
     * dropped with a note; a pattern with no host to take is refused.
     */
    function pageCondition(matchUrl) {
        const raw = text(matchUrl).trim();
        if (raw === '') {
            return { skip: 'The page condition (the domain\'s URL) is empty, which Resource Override never matches.' };
        }
        if (/^\*+$/.test(raw)) return { domains: null, notes: [] };

        const dropped = [];
        let rest = raw;
        const scheme = /^([a-z*][a-z0-9+.*-]*):\/\//i.exec(rest);
        if (scheme) {
            rest = rest.slice(scheme[0].length);
            if (scheme[1] !== '*') dropped.push(`the scheme "${scheme[1]}"`);
        }
        const hostEnd = rest.search(/[/?#]/);
        let host = hostEnd === -1 ? rest : rest.slice(0, hostEnd);
        const tail = hostEnd === -1 ? '' : rest.slice(hostEnd);
        host = host.replace(/^[^@]*@/, '');
        const port = /:(\d+|\*)$/.exec(host);
        if (port) {
            host = host.slice(0, port.index);
            dropped.push(`the port ${port[1]}`);
        }
        const leading = /^\*+(\.?)/.exec(host);
        if (leading) {
            host = host.slice(leading[0].length);
            if (leading[1] === '') dropped.push('the wildcard before the name (SpliceTap matches the site and its subdomains, not other names ending the same way)');
        }
        host = host.replace(/\*+$/, '').toLowerCase();
        if (host === '' || host.includes('*') || !HOST_RE.test(host) || host.length > 253) {
            return { skip: `The page condition "${shorten(raw)}" has no plain host name SpliceTap can use (it takes a name such as example.com, with or without a leading *.).` };
        }
        if (tail !== '' && tail !== '/' && tail !== '/*' && tail !== '*') dropped.push(`the path "${shorten(tail, 40)}"`);
        const notes = [];
        if (dropped.length) {
            notes.push(`The page condition "${shorten(raw)}" became the page domain "${host}": ${dropped.join(', ')} ${dropped.length > 1 ? 'were' : 'was'} dropped, so this applies on the whole site.`);
        }
        return { domains: [host], notes };
    }

    // ------------------------------------------------------------- Content-Type

    /**
     * Resource Override's order: a `/* mime: type *\/` comment on the first
     * line, the URL's extension (here: the pattern's), what the file looks
     * like, then text/plain. JSON is recognised first (B3-IMPORT-RO) because a
     * JSON document can contain the words "function" or "var".
     */
    function inferMime(pattern, file) {
        const directive = /\/\* *mime: *([-\w/]+) *\*\//i;
        const firstLine = (/.*/.exec(file) || [''])[0];
        const userMime = directive.exec(firstLine);
        let body = file;
        let mime = null;
        const ext = /\.([A-Za-z]{2,4})$/.exec(pattern);
        if (ext && Object.prototype.hasOwnProperty.call(EXT_TO_MIME, ext[1].toLowerCase())) {
            mime = EXT_TO_MIME[ext[1].toLowerCase()];
        }
        if (!mime) {
            let json = false;
            if (/^\s*[[{]/.test(file)) {
                try { JSON.parse(file); json = true; } catch (e) { json = false; }
            }
            if (json) mime = 'application/json';
            else if (/<html(\s+.+\s*)?>/i.test(file)) mime = 'text/html';
            else if (/<\?xml(\s+.+\s*)?\?>/i.test(file)) mime = 'text/xml';
            else if (/(var|const|let|function)\s+.+/.test(file)) mime = 'text/javascript';
            else if (/[#.@][^\s{]+\s*\{/.test(file)) mime = 'text/css';
            else mime = 'text/plain';
        }
        if (userMime) {
            mime = userMime[1];
            body = file.replace(directive, '');
        }
        return { mime, body };
    }

    // ------------------------------------------------------------- header strings

    // headerEditor.js: "set <enc name>: <enc value>" / "remove <enc name>", joined by ";".
    function parseHeaderString(str) {
        const ops = [];
        const dropped = [];
        text(str).split(';').forEach((piece) => {
            if (piece === '') return;
            const parts = piece.split(': ');
            try {
                if (parts[0].indexOf('set') === 0) {
                    if (parts.length === 2) {
                        ops.push({ op: 'set', name: decodeURIComponent(parts[0].substring(4)), value: decodeURIComponent(parts[1]) });
                    } else {
                        dropped.push(`"${shorten(piece, 40)}" (Resource Override ignores it too)`);
                    }
                } else if (parts[0].indexOf('remove') === 0) {
                    ops.push({ op: 'remove', name: decodeURIComponent(parts[0].substring(7)) });
                } else {
                    dropped.push(`"${shorten(piece, 40)}" (not a set or remove operation)`);
                }
            } catch (e) {
                dropped.push(`"${shorten(piece, 40)}" (not valid URL encoding)`);
            }
        });
        return { ops, dropped };
    }

    // ------------------------------------------------------------- builders

    function buildRedirect(rule, env) {
        const match = text(rule.match);
        const replace = text(rule.replace);
        if (match === '') return { skip: 'It has no URL to match.' };
        if (replace === '') return { skip: 'It has no URL to redirect to.' };
        if (match === replace) {
            return { skip: 'It maps the URL to itself, which in Resource Override means "leave these requests alone, and stop looking at the rules below". SpliceTap has no such rule; remove it, or reorder the rules so the more specific one comes first.' };
        }
        const probe = translatePattern(match, false);
        const mapped = mapReplacement(replace, probe.captures);
        if (mapped.tooMany) {
            return { skip: 'The replacement reuses more than 9 parts matched by "*", and SpliceTap can only refer to $1-$9.' };
        }
        const literalRefs = (replace.match(/\$[1-9]/g) || []).map((r) => Number(r.slice(1)));
        const needsRegex = mapped.used > 0 || literalRefs.length > 0;
        const translated = needsRegex ? translatePattern(match, true) : probe;
        if (literalRefs.length && Math.max.apply(null, literalRefs) <= translated.captures.length) {
            return { skip: 'The replacement contains the text $1-$9, which SpliceTap would read as the part matched by a "*".' };
        }
        const destination = mapped.destination;
        let appliesTo;
        if (/^https?:\/\//i.test(destination)) {
            appliesTo = 'all';
        } else if (destination.startsWith('/')) {
            appliesTo = 'page';
            env.notes.push('The destination is relative, so the redirect stays on the page\'s own origin and applies to fetch and XHR requests only.');
        } else {
            return { skip: 'The destination does not start with http:// or https:// (or "/"), which SpliceTap needs to redirect.' };
        }
        return {
            rule: {
                type: 'redirect',
                appliesTo,
                match: { url: translated.pattern, method: '*' },
                redirect: { destination }
            },
            label: match
        };
    }

    function buildFile(rule, env) {
        const match = text(rule.match);
        if (match === '') return { skip: 'It has no URL to match.' };
        if (typeof rule.file !== 'string') return { skip: 'It has no file content.' };
        const translated = translatePattern(match, false);
        const { mime, body } = inferMime(match, rule.file);
        env.notes.push('Resource Override replaces the file for every kind of request (pages, scripts, stylesheets, images); SpliceTap serves it for fetch and XHR requests only.');
        env.notes.push(`The Content-Type is ${mime}, guessed the way Resource Override does it; check it in the editor.`);
        return {
            rule: {
                type: 'mock',
                match: { url: translated.pattern, method: '*' },
                response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': mime }, delay: 0, body }
            },
            label: match
        };
    }

    function buildHeaders(rule, env) {
        const match = text(rule.match);
        if (match === '') return { skip: 'It has no URL to match.' };
        const schema = getSchema();
        const headersMod = {};
        const dropped = [];
        [['request', 'requestRules'], ['response', 'responseRules']].forEach(([side, field]) => {
            const parsed = parseHeaderString(rule[field]);
            parsed.dropped.forEach((d) => dropped.push(`${side} ${d}`));
            const seen = new Set();
            const ops = [];
            parsed.ops.forEach((op) => {
                const name = op.name.trim();
                if (name === '' || name === '__proto__') { dropped.push(`${side} header without a usable name`); return; }
                const clean = op.op === 'set' ? { op: 'set', name, value: op.value } : { op: 'remove', name };
                if (schema && schema.validateHeadersMod) {
                    const res = schema.validateHeadersMod({ [side]: [clean] });
                    if (!res.valid) {
                        dropped.push(`${name} (${res.errors[0].replace(/^(?:Request|Response) header #\d+: /, '')})`);
                        return;
                    }
                }
                const lower = name.toLowerCase();
                if (seen.has(lower)) { dropped.push(`${name} (listed twice on the ${side} side; only the first applies)`); return; }
                seen.add(lower);
                ops.push(clean);
            });
            if (ops.length) headersMod[side] = ops;
        });
        if (!headersMod.request && !headersMod.response) {
            return { skip: 'No header operation could be imported' + (dropped.length ? `: ${dropped.join('; ')}.` : '.') };
        }
        if (dropped.length) env.notes.push(`Dropped header operation(s): ${dropped.join('; ')}.`);
        env.notes.push('Resource Override applies this to every kind of request; this rule affects fetch and XHR requests only unless you add resource types in the editor.');
        const translated = translatePattern(match, false);
        return {
            rule: { type: 'headers', match: { url: translated.pattern, method: '*' }, headersMod },
            label: match
        };
    }

    // ------------------------------------------------------------- convert

    function convert(json, options) {
        const opts = Object.assign({}, DEFAULTS, isObj(options) ? options : {});
        const out = { rules: [], skipped: [], warnings: [] };
        const domains = domainsOf(json);
        if (!domains) {
            out.skipped.push({ name: FILE_LABEL, reason: 'This is not a Resource Override export (expected {"v": 1, "data": [...]}, a list of domains with rules).' });
            return out;
        }
        const schema = getSchema();

        domains.forEach((domain, di) => {
            const domainLabel = isObj(domain) && typeof domain.matchUrl === 'string'
                ? `domain "${shorten(domain.matchUrl, 40)}"` : `domain ${di + 1}`;
            if (!isDomain(domain)) {
                out.skipped.push({ name: `Entry ${di + 1}`, reason: 'It is not a Resource Override domain (no matchUrl and list of rules).' });
                return;
            }
            const page = pageCondition(domain.matchUrl);
            const domainOn = domain.on !== false;

            domain.rules.forEach((rule, ri) => {
                if (!isObj(rule)) {
                    out.skipped.push({ name: `${domainLabel}, rule ${ri + 1}`, reason: 'It is not a rule object.' });
                    return;
                }
                const type = text(rule.type);
                const baseLabel = type === 'fileInject' ? text(rule.fileName) : text(rule.match);
                const skipName = ruleName(baseLabel);
                if (type === 'fileInject') {
                    out.skipped.push({ name: skipName, reason: 'Injecting a file into pages (JavaScript, CSS or HTML) is not supported by SpliceTap.' });
                    return;
                }
                const builder = type === 'normalOverride' ? buildRedirect
                    : type === 'fileOverride' ? buildFile
                        : type === 'headerRule' ? buildHeaders : null;
                if (!builder) {
                    out.skipped.push({ name: skipName, reason: type ? `Unknown Resource Override rule type "${shorten(type, 30)}".` : 'It has no rule type.' });
                    return;
                }
                if (page.skip) {
                    out.skipped.push({ name: skipName, reason: page.skip });
                    return;
                }
                const env = { notes: page.notes.slice() };
                let result;
                try {
                    result = builder(rule, env);
                } catch (e) {
                    result = { skip: `It could not be read (${e && e.message ? e.message : 'unexpected shape'}).` };
                }
                if (result.skip) {
                    out.skipped.push({ name: skipName, reason: result.skip });
                    return;
                }
                const built = Object.assign({ id: freshId(), name: ruleName(result.label), enabled: domainOn && rule.on !== false, created: new Date().toISOString() }, result.rule);
                if (page.domains) built.match.pageDomains = page.domains.slice();
                if (!domainOn) env.notes.push('Turned off because its domain is switched off in Resource Override.');
                if (opts.validate && schema && schema.validateRule) {
                    const res = schema.validateRule(built);
                    if (!res.valid) {
                        out.skipped.push({ name: built.name, reason: res.errors.join(' ') });
                        return;
                    }
                }
                out.rules.push(built);
                unique(env.notes).forEach((message) => out.warnings.push({ name: built.name, message }));
            });
        });
        return out;
    }

    const api = { detect, convert };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapImporters = global.SpliceTapImporters || {};
    global.SpliceTapImporters.resourceOverride = api;
})(typeof window !== 'undefined' ? window : globalThis);
