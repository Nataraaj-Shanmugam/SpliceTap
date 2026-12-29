/**
 * SpliceTap: the shared file, version 3 (feature 33; UMD, pure).
 *
 * write() and read() are the only code that makes or reads the format that
 * docs/format/splicetap-3.md describes. Files from 0.0.1 (no version) and
 * 0.1.0 (version 2) are read here too and mean what they meant.
 *
 * Not to be mixed up with SCHEMA_VERSION in src/storage.js, which numbers what
 * is stored on this computer.
 */
(function (global) {
    'use strict';

    const VERSION = 3;
    // The lowest SpliceTap that can use anything 0.1.0 could not.
    const NEEDS_APP = '0.2.0';

    // What a file may say it depends on. Reading one with a name that is not
    // here loads nothing and says a newer SpliceTap is needed.
    const FEATURES = ['exact-match', 'graphql', 'together', 'how-long', 'always', 'answers', 'steps', 'values', 'changes',
        'failures', 'streams', 'files', 'code', 'links', 'sockets', 'scenarios', 'environments', 'recordings', 'watches', 'long-waits'];

    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const VOLATILE = ['hitCount', 'testStatus', 'testError', 'dnrRuleId', 'created', 'lastModified', 'contentModified', 'endsAt', 'once', 'now', 'answerName', 'review'];

    // Fixed key order, so the same content always gives the same bytes. Keys
    // not listed (from a newer version) follow, in alphabetical order.
    const ORDER = {
        file: ['format', 'version', 'writtenBy', 'needs', 'pack', 'groups', 'rules', 'scenarios', 'environments', 'recordings', 'files', 'watches'],
        rule: ['id', 'name', 'enabled', 'type', 'groupId', 'packId', 'always', 'until', 'then', 'notes', 'appliesTo', 'match', 'response', 'delayMs', 'redirect', 'headersMod', 'queryParams', 'requestBody', 'socket'],
        match: ['url', 'method', 'methods', 'parts', 'caseSensitive', 'not', 'headers', 'headerRules', 'graphql', 'payload', 'callFilter', 'pageDomains', 'resourceTypes'],
        response: ['id', 'name', 'mode', 'statusCode', 'statusText', 'patchStatus', 'headers', 'body', 'bodyText', 'delay', 'patch', 'ops', 'replace', 'code', 'codeSees', 'fault', 'sent', 'file', 'stream', 'graphql', 'seed', 'variants', 'active', 'steps'],
        scenario: ['id', 'name', 'rules', 'answers', 'environment', 'shaky', 'notes', 'start', 'watches', 'recordingId', 'unrecorded'],
        pack: ['id', 'name', 'version', 'notes'],
        group: ['id', 'name', 'enabled', 'packId'],
        value: ['name', 'secret', 'values'],
        environments: ['names', 'values', 'sites'],
        recording: ['id', 'name', 'at', 'page', 'ignore', 'live', 'calls', 'sockets'],
        call: ['method', 'url', 'requestBody', 'status', 'statusText', 'headers', 'body', 'fileId', 'stream', 'unread', 'ms'],
        file_: ['id', 'name', 'type', 'size', 'base64'],
        watch: ['id', 'name', 'match', 'checks', 'beacons', 'acrossReloads']
    };

    function ordered(value, order) {
        if (!isObject(value)) return value;
        const out = {};
        for (const key of order) if (value[key] !== undefined) out[key] = value[key];
        for (const key of Object.keys(value).sort()) if (!order.includes(key) && value[key] !== undefined) out[key] = value[key];
        return out;
    }
    const orderedMap = (value) => ordered(value, []);

    function orderedResponse(r) {
        const out = ordered(r, ORDER.response);
        if (isObject(out) && Array.isArray(out.variants)) out.variants = out.variants.map((v) => ordered(v, ORDER.response));
        return out;
    }

    // --- What a rule needs ---------------------------------------------------

    const TOKEN = /{{env\./;
    const NEW_VALUE = /{{(?:#repeat|index}}|number}}|counter|amount}}|in\.|us\.|request\.(?:query|body|header|path)|(?:date|timestamp):)/;
    /** The features of version 3 a rule uses: empty for one 0.1.0 can carry out as it is. */
    function featuresOf(rule) {
        const out = new Set();
        const m = rule.match || {};
        if (m.parts || m.not || m.headerRules || m.caseSensitive || (Array.isArray(m.methods) && m.methods.length > 0)) out.add('exact-match');
        if (m.graphql && (m.graphql.type || m.graphql.hash || m.graphql.variables)) out.add('graphql');
        if (rule.then) out.add('together');
        if (rule.until) out.add('how-long');
        if (rule.always) out.add('always');
        const answers = rule.response ? [rule.response].concat(rule.response.variants || []) : [];
        for (const r of answers) {
            if (!isObject(r)) continue;
            if (r.variants) out.add('answers');
            if (r.steps) out.add('steps');
            if (r.ops || r.replace) out.add('changes');
            if (r.codeSees) out.add('code');
            if (r.fault || r.sent) out.add('failures');
            if (r.stream) out.add('streams');
            if (r.file) out.add('files');
            if (r.graphql) out.add('graphql');
            if (r.seed) out.add('values');
            if (r.delay > 30000) out.add('long-waits');
        }
        if (rule.delayMs > 30000) out.add('long-waits');
        if (rule.redirect && (rule.redirect.via || rule.redirect.replace)) out.add('links');
        if (rule.requestBody && rule.requestBody.mode === 'code') out.add('code');
        if (rule.type === 'socket') out.add('sockets');
        const text = JSON.stringify(rule);
        if (TOKEN.test(text)) out.add('environments');
        if (NEW_VALUE.test(text)) out.add('values');
        return Array.from(out);
    }

    // --- Writing --------------------------------------------------------------

    /**
     * The file as text. `world`: { groups, rules, scenarios, environments,
     * recordings, files, watches, pack }. `options`: { app, secrets }.
     */
    function write(world, options) {
        const { app = NEEDS_APP, secrets = false } = options || {};
        const pack = world.pack || null;
        const needed = new Set();
        const rules = (world.rules || []).map((rule) => {
            const clean = Object.assign({}, rule);
            for (const key of VOLATILE) delete clean[key];
            const uses = featuresOf(clean);
            uses.forEach((f) => needed.add(f));
            const type = clean.type || 'mock';
            clean.type = uses.length > 0 ? type + '@3' : type;
            // In a pack, on and off is each person's own.
            if (pack) clean.enabled = true;
            if (clean.match) clean.match = ordered(clean.match, ORDER.match);
            if (clean.response) clean.response = orderedResponse(clean.response);
            return ordered(clean, ORDER.rule);
        });
        const scenarios = (world.scenarios || []).map((s) => {
            const clean = Object.assign({}, s);
            if (isObject(clean.shaky)) {
                clean.shaky = Object.assign({}, clean.shaky);
                delete clean.shaky.endsAt;
            }
            if (clean.answers) clean.answers = orderedMap(clean.answers);
            return ordered(clean, ORDER.scenario);
        });
        if (scenarios.length > 0) needed.add('scenarios');
        const out = { format: 'splicetap', version: VERSION, writtenBy: app };
        const env = world.environments;
        let environments;
        if (env && ((env.names || []).length > 0 || (env.values || []).length > 0)) {
            needed.add('environments');
            environments = ordered({
                names: env.names || [],
                values: (env.values || []).map((v) => {
                    const clean = Object.assign({}, v);
                    if (v.secret === true && !secrets) delete clean.values;
                    else clean.values = orderedMap(clean.values || {});
                    return ordered(clean, ORDER.value);
                }),
                sites: env.sites || []
            }, ORDER.environments);
        }
        if ((world.recordings || []).length > 0) needed.add('recordings');
        if ((world.watches || []).length > 0) needed.add('watches');
        out.needs = { app: needed.size > 0 ? NEEDS_APP : '0.1.0', features: FEATURES.filter((f) => needed.has(f)) };
        if (pack) out.pack = ordered(pack, ORDER.pack);
        if ((world.groups || []).length > 0) out.groups = world.groups.map((g) => ordered(pack ? Object.assign({}, g, { enabled: true }) : g, ORDER.group));
        out.rules = rules;
        if (scenarios.length > 0) out.scenarios = scenarios;
        if (environments) out.environments = environments;
        if ((world.recordings || []).length > 0) {
            out.recordings = world.recordings.map((r) => ordered(Object.assign({}, r, { calls: (r.calls || []).map((c) => ordered(c, ORDER.call)) }), ORDER.recording));
        }
        if ((world.files || []).length > 0) out.files = world.files.map((f) => ordered(f, ORDER.file_));
        if ((world.watches || []).length > 0) out.watches = world.watches.map((w) => ordered(w, ORDER.watch));
        for (const [key, value] of Object.entries(world.unknown || {})) if (out[key] === undefined) out[key] = value;
        return JSON.stringify(ordered(out, ORDER.file), null, 2) + '\n';
    }

    // --- Reading --------------------------------------------------------------

    /** Is version `have` at least `want`? "0.10.0" is newer than "0.9.9". */
    function atLeast(have, want) {
        const a = String(have).split('.').map(Number);
        const b = String(want).split('.').map(Number);
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
        }
        return true;
    }

    /** The line a path (["rules", 2, "match", "url"]) is on in a JSON text, or null. */
    function lineOf(text, path) {
        let i = 0;
        const space = () => { while (i < text.length && ' \t\r\n'.includes(text[i])) i++; };
        const string = () => {
            const from = i++;
            while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
            i++;
            return text.slice(from, i);
        };
        const skip = () => {
            space();
            if (text[i] === '"') { string(); return; }
            if (text[i] === '{' || text[i] === '[') {
                let depth = 0;
                do {
                    if (text[i] === '"') { string(); continue; }
                    if (text[i] === '{' || text[i] === '[') depth++;
                    else if (text[i] === '}' || text[i] === ']') depth--;
                    i++;
                } while (depth > 0 && i < text.length);
                return;
            }
            while (i < text.length && !',]}\n\r\t '.includes(text[i])) i++;
        };
        let at = 0;
        const into = (steps) => {
            space();
            at = i;
            if (steps.length === 0) return true;
            const [step, ...rest] = steps;
            const close = text[i] === '{' ? '}' : text[i] === '[' ? ']' : '';
            if (close === '') return true;
            i++;
            for (let n = 0; i < text.length; n++) {
                space();
                if (text[i] === close) return true;
                if (text[i] === ',') { i++; n--; continue; }
                let key = n;
                const start = i;
                if (close === '}') {
                    try { key = JSON.parse(string()); } catch (e) { return true; }
                    space();
                    i++; // the colon
                }
                if (key === step) {
                    if (rest.length === 0) { at = start; return true; }
                    return into(rest);
                }
                skip();
            }
            return true;
        };
        try { into(path); } catch (e) { return null; }
        return text.slice(0, at).split('\n').length;
    }

    function jsonMistake(text, error) {
        const m = /position (\d+)/.exec(error && error.message || '');
        const lc = /line (\d+) column (\d+)/.exec(error && error.message || '');
        if (lc) return `Line ${lc[1]}, column ${lc[2]}: this is not valid JSON`;
        if (/end of (?:JSON|data)/i.test(error && error.message || '')) return `Line ${text.split('\n').length}: this is not valid JSON, it ends too early`;
        if (!m) return 'This is not valid JSON';
        const before = text.slice(0, Number(m[1]));
        const line = before.split('\n').length;
        return `Line ${line}, column ${before.length - before.lastIndexOf('\n')}: this is not valid JSON`;
    }

    const LISTS = ['groups', 'rules', 'scenarios', 'recordings', 'files', 'watches'];

    /**
     * Read a file. `options`: { app, validateRule }.
     * Resolves to { ok: false, error, mistakes } and nothing else, or
     * { ok: true, version, world, unknown, mistakes }: `mistakes` lists each
     * rule left out ({ line, where, message }), `unknown` the fields kept
     * although this version does not know them.
     */
    function read(text, options) {
        const { app = NEEDS_APP, validateRule } = options || {};
        let data;
        try {
            data = JSON.parse(text);
        } catch (error) {
            return { ok: false, error: jsonMistake(text, error), mistakes: [] };
        }
        const refuse = (error, path) => ({ ok: false, error: path ? `Line ${lineOf(text, path)}: ${error}` : error, mistakes: [] });
        if (Array.isArray(data)) data = { rules: data }; // a bare list of rules, as 0.0.1 read it
        if (!isObject(data) || !Array.isArray(data.rules)) return refuse('This is not a SpliceTap file: it has no list of rules');
        if (data.format !== undefined && data.format !== 'splicetap') return refuse(`"format" must be "splicetap", not "${String(data.format).slice(0, 40)}"`, ['format']);
        const version = data.version === undefined ? 1 : data.version;
        if (!Number.isInteger(version) || version < 1) return refuse('"version" must be a whole number', ['version']);

        const needs = isObject(data.needs) ? data.needs : {};
        const lacking = Array.isArray(needs.features) ? needs.features.filter((f) => !FEATURES.includes(f)) : [];
        if (version >= 3 && ((typeof needs.app === 'string' && !atLeast(app, needs.app)) || lacking.length > 0)) {
            const want = typeof needs.app === 'string' && !atLeast(app, needs.app) ? needs.app : null;
            return refuse(`This file needs ${want ? 'SpliceTap ' + want + ' or later' : 'a newer SpliceTap'}` + (lacking.length ? ` (it uses: ${lacking.join(', ')})` : '') + `. You have ${app}. Nothing was loaded.`);
        }
        if (version > VERSION && needs.app === undefined) return refuse(`This file is version ${version}, and this SpliceTap reads up to ${VERSION}. Nothing was loaded.`, ['version']);

        const mistakes = [];
        const unknown = [];
        const note = (path, message) => mistakes.push({ line: lineOf(text, path), where: path, message });
        if (version >= 3) {
            for (const key of LISTS) if (data[key] !== undefined && !Array.isArray(data[key])) return refuse(`"${key}" must be a list`, [key]);
            for (const key of LISTS) {
                const seen = new Map();
                for (let i = 0; i < (data[key] || []).length; i++) {
                    const item = data[key][i];
                    if (!isObject(item) || typeof item.id !== 'string' || item.id === '') return refuse(`${key} #${i + 1} needs an "id"`, [key, i]);
                    if (seen.has(item.id)) return refuse(`The id "${item.id}" is used twice in "${key}" (also on line ${lineOf(text, [key, seen.get(item.id)])})`, [key, i, 'id']);
                    seen.set(item.id, i);
                }
            }
        }
        const known = { rule: ORDER.rule.concat(VOLATILE, ['priority', 'tags', 'dateAdded']), match: ORDER.match, response: ORDER.response, scenario: ORDER.scenario, file: ORDER.file.concat(['exportedAt', 'app', 'schemaVersion']) };
        const strange = (value, list, label) => {
            if (version < 3 || !isObject(value)) return;
            for (const key of Object.keys(value)) if (!list.includes(key) && !unknown.includes(label + key)) unknown.push(label + key);
        };
        strange(data, known.file, '');

        const rules = [];
        data.rules.forEach((original, i) => {
            if (!isObject(original)) {
                note(['rules', i], 'Not a rule');
                return;
            }
            const rule = Object.assign({}, original);
            if (typeof rule.type === 'string' && /@\d+$/.test(rule.type)) {
                const later = Number(rule.type.split('@')[1]);
                if (later > VERSION) {
                    note(['rules', i, 'type'], `"${rule.name || rule.id}" needs a newer SpliceTap (${rule.type})`);
                    return;
                }
                rule.type = rule.type.split('@')[0];
            }
            strange(rule, known.rule, 'rules: ');
            strange(rule.match, known.match, 'match: ');
            strange(rule.response, known.response, 'response: ');
            if (typeof validateRule === 'function') {
                const verdict = validateRule(rule);
                if (verdict && verdict.valid === false) {
                    note(['rules', i], `"${rule.name || rule.id || 'unnamed'}": ${verdict.errors.join('; ')}`);
                    return;
                }
            }
            rules.push(rule);
        });
        const scenarios = [];
        (data.scenarios || []).forEach((s, i) => {
            strange(s, known.scenario, 'scenarios: ');
            if (typeof s.name !== 'string' || s.name.trim() === '' || !Array.isArray(s.rules)) {
                note(['scenarios', i], `"${s.name || s.id}": a scenario needs a name and a list of rules`);
                return;
            }
            scenarios.push(s);
        });
        const env = isObject(data.environments) ? data.environments : {};
        const extra = {};
        for (const key of unknown) if (Object.prototype.hasOwnProperty.call(data, key)) extra[key] = data[key];
        return {
            ok: true, version, unknown, mistakes,
            writtenBy: typeof data.writtenBy === 'string' ? data.writtenBy : null,
            world: {
                pack: isObject(data.pack) ? data.pack : null,
                groups: Array.isArray(data.groups) ? data.groups : [],
                rules, scenarios,
                environments: { names: (env.names || []).filter((n) => typeof n === 'string'), values: (env.values || []).filter((v) => isObject(v) && typeof v.name === 'string'), sites: (env.sites || []).filter(isObject) },
                recordings: data.recordings || [], files: data.files || [], watches: data.watches || [],
                unknown: extra
            }
        };
    }

    const api = { VERSION, NEEDS_APP, FEATURES, VOLATILE, write, read, featuresOf, atLeast, lineOf, ordered };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapFormat = api;
})(typeof window !== 'undefined' ? window : globalThis);
