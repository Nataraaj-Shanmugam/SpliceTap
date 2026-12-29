/**
 * SpliceTap: everything that comes in and goes out (features 29, 32 and 33;
 * UMD, pure).
 *
 *   recognise(text, options)  what a dropped or pasted text is
 *   prepare(source, options)  the same as SpliceTap things, with what was
 *                             changed on the way and what was left out and why
 *   compare(incoming, here)   each thing: new, changed, the same, taken out
 *   choose(...)               what to store, from the ticks
 *   select(all, what)         the part of everything a file is to hold
 *
 * Nothing here stores or runs anything.
 */
(function (global) {
    'use strict';

    const need = (name, path) => global[name] || (typeof require === 'function' ? require(path) : null);
    const Format = need('SpliceTapFormat', './format');
    const FromCalls = need('SpliceTapFromCalls', './from-calls');
    const Schema = need('SpliceTapRuleSchema', './rule-schema');
    const Templates = need('SpliceTapTemplates', './templates');
    const Review = need('SpliceTapRuleReview', './rule-review');

    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const LIMITS = { BYTES: 100 * 1024 * 1024, RULES: 2000 };

    // In the order they are tried. SpliceTap's own file comes first.
    const TOOLS = [
        { id: 'har', label: 'HAR file', unit: 'call' }, { id: 'openapi', label: 'API description (OpenAPI)', unit: 'operation' },
        { id: 'postman', label: 'Postman collection', unit: 'request' }, { id: 'requestly', label: 'Requestly', unit: 'rule' },
        { id: 'modheader', label: 'ModHeader', unit: 'profile' }, { id: 'resourceOverride', label: 'Resource Override', unit: 'rule' },
        { id: 'charles', label: 'Charles', unit: 'rule' }
    ];

    function importer(id) {
        const all = global.SpliceTapImporters || {};
        const wanted = id.toLowerCase();
        const key = Object.keys(all).find((k) => k.toLowerCase().replace(/[^a-z]/g, '') === wanted);
        return key ? all[key] : null;
    }

    const isOwn = (json) => (isObject(json) && (json.format === 'splicetap' || (Array.isArray(json.rules) && json.rules.every((r) => isObject(r) && (r.match || r.type) && !r.pairs && !r.ruleType) && (json.version === 2 || json.exportedAt !== undefined || json.rules.length > 0))))
        || (Array.isArray(json) && json.length > 0 && json.every((r) => isObject(r) && isObject(r.match) && (r.type !== undefined || isObject(r.response))));

    /**
     * options: { parseYaml(text), parseXml(text), name }
     * -> { id, label, count, unit, source, choices } or { error }.
     * `choices`: { hosts } for a HAR, { operations, none } for an API description.
     */
    function recognise(text, options) {
        const opts = options || {};
        const raw = String(text).replace(/^\uFEFF/, '');
        if (raw.trim() === '') return { error: 'There is nothing in it' };
        if (raw.length > LIMITS.BYTES) return { error: 'It is larger than 100 MB' };
        const curl = importer('curl');
        if (curl && curl.detect(raw)) return { id: 'curl', label: 'cURL command', count: 1, unit: 'call', source: raw };
        let json;
        let jsonError = null;
        const start = raw.trimStart()[0];
        if (start === '<') {
            const doc = opts.parseXml ? opts.parseXml(raw) : null;
            for (const candidate of [raw, doc]) {
                const charles = importer('charles');
                let hit = null;
                try { hit = candidate && charles && charles.detect(candidate); } catch (e) { /* not it */ }
                if (hit) return { id: 'charles', label: 'Charles', count: countOf(charles, candidate), unit: 'rule', source: candidate };
            }
            return { error: 'This XML is not an export SpliceTap can read. It reads Charles rewrite, map remote and block list exports.' };
        }
        try {
            json = JSON.parse(raw);
        } catch (error) {
            jsonError = error;
        }
        if (jsonError) {
            const yaml = /^\s*(?:#.*\s*|---\s*)*["']?(?:openapi|swagger|info|paths)["']?\s*:/m.test(raw.slice(0, 20000));
            if (!yaml || !opts.parseYaml) {
                const own = Format.read(raw, { validateRule: Schema.validateRule });
                return { error: start === '{' || start === '[' ? own.error : 'SpliceTap does not know this. It reads its own files, HAR, cURL, OpenAPI, Postman, Requestly, ModHeader, Resource Override and Charles.' };
            }
            try {
                json = opts.parseYaml(raw);
            } catch (error) {
                return { error: `This YAML cannot be read: ${String((error && error.message) || error).split('\n')[0]}` };
            }
        }
        if (isOwn(json)) return { id: 'splicetap', label: json.pack ? 'SpliceTap pack' : 'SpliceTap file', count: (Array.isArray(json) ? json : json.rules || []).length, unit: 'rule', source: raw };
        for (const tool of TOOLS) {
            const own = importer(tool.id);
            if (!own) continue;
            let hit = null;
            try { hit = own.detect(json); } catch (e) { /* not it */ }
            if (!hit) continue;
            const out = { id: tool.id, label: tool.label, unit: tool.unit, count: typeof hit.count === 'number' ? hit.count : countOf(own, json), source: json };
            if (tool.id === 'har') out.choices = { hosts: own.hosts(json) };
            if (tool.id === 'openapi') {
                if (raw.length > own.LIMITS.BYTES) return { error: 'An API description can be at most 10 MB' };
                const operations = own.list(json);
                out.choices = { operations, none: operations.length > own.LIMITS.PICK_ALL };
            }
            return out;
        }
        if (Array.isArray(json) || isObject(json)) {
            const hint = isObject(json) && (json.openapi || json.swagger) ? ` It says OpenAPI ${String(json.openapi || json.swagger).slice(0, 10)}, and SpliceTap reads 2.0, 3.0 and 3.1.` : '';
            return { error: `SpliceTap does not know this file.${hint || ' It reads its own files, HAR, cURL, OpenAPI, Postman, Requestly, ModHeader, Resource Override and Charles.'}` };
        }
        return { error: 'SpliceTap does not know this file' };
    }

    function countOf(tool, source) {
        try {
            const out = tool.convert(source);
            return (out.rules || []).length + (out.skipped || []).length;
        } catch (e) {
            return 0;
        }
    }

    /** A rule's content alone, as a fingerprint: not its switches, counters or folder. */
    function contentOf(rule) {
        const clean = Object.assign({}, rule);
        for (const key of Format.VOLATILE.concat(['id', 'enabled', 'groupId', 'packId', 'priority', 'dateAdded'])) delete clean[key];
        clean.type = clean.type || 'mock';
        const canon = (v, answer) => {
            if (Array.isArray(v)) return v.map((x) => canon(x, answer));
            if (!isObject(v)) return v;
            const out = {};
            // Which answer is chosen is each person's own.
            for (const key of Object.keys(v).sort()) if (v[key] !== undefined && !(answer && key === 'ready')) out[key] = canon(v[key], !answer ? key === 'response' && v === clean : key === 'variants');
            return out;
        };
        const out = canon(clean);
        // What saving fills in by itself is no difference.
        const plain = (r) => {
            if (!isObject(r)) return;
            if (r.mode === undefined) r.mode = 'static';
            if (r.statusText !== undefined && r.statusText === Templates.getStatusText(r.statusCode || 200)) delete r.statusText;
        };
        if (out.type === 'mock' && isObject(out.response)) [out.response].concat(Array.isArray(out.response.variants) ? out.response.variants : []).forEach(plain);
        if (isObject(out.response) && Array.isArray(out.response.variants)) out.response = { variants: out.response.variants, steps: out.response.steps };
        return FromCalls.fingerprint(JSON.stringify(out));
    }
    const scenarioContent = (s) => FromCalls.fingerprint(JSON.stringify([s.name, s.rules, Format.ordered(s.answers || {}, []), s.environment || '', s.shaky || null, s.notes || '', s.start || '']));

    /**
     * Turn a recognised source into SpliceTap things. options: { app, hosts,
     * operations, everything, matcher }.
     * -> { ok, label, world, changed: [{ name, message }], skipped: [{ name, reason }], unknown }
     */
    function prepare(found, options) {
        const opts = options || {};
        const out = { ok: true, id: found.id, label: found.label, changed: [], skipped: [], unknown: [], world: { pack: null, groups: [], rules: [], scenarios: [], environments: { names: [], values: [], sites: [] }, recordings: [], files: [], watches: [] } };
        const validate = (rule) => Schema.validateRule(rule);
        if (found.id === 'splicetap') {
            const got = Format.read(found.source, { app: opts.app, validateRule: validate });
            if (!got.ok) return { ok: false, error: got.error };
            Object.assign(out.world, got.world);
            out.world.recordings = got.world.recordings.map(recordingFromFile);
            out.unknown = got.unknown;
            out.skipped = got.mistakes.map((m) => ({ name: m.line ? `Line ${m.line}` : '', reason: m.message }));
            if (got.unknown.length > 0) out.changed.push({ name: 'File', message: `Kept, although this version does not know them: ${got.unknown.slice(0, 10).join(', ')}` });
        } else {
            const tool = importer(found.id);
            const made = tool.convert(found.source, { hosts: opts.hosts, pick: opts.operations, everything: opts.everything, matcher: opts.matcher || global.SpliceTapMatcher });
            const w = out.world;
            w.rules = (made.rules || []).filter(isObject);
            w.groups = (made.groups || []).filter(isObject);
            w.files = made.files || [];
            if (made.environments) w.environments = made.environments;
            if (made.pack) w.pack = made.pack;
            if (made.left) w.left = made.left;
            out.changed = (made.warnings || []).map((x) => ({ name: x.name || '', message: x.message }));
            out.skipped = (made.skipped || []).map((x) => ({ name: x.name || '', reason: x.reason }));
            if (found.id === 'requestly') alsoNext(w.rules, out.changed);
        }
        const rules = [];
        const seen = new Set();
        for (const rule of out.world.rules) {
            if (rules.length >= LIMITS.RULES) {
                out.skipped.push({ name: rule.name || '', reason: `At most ${LIMITS.RULES} rules at a time` });
                continue;
            }
            const verdict = validate(rule);
            if (!verdict.valid) {
                out.skipped.push({ name: rule.name || '', reason: verdict.errors.join('. ') });
                continue;
            }
            const next = Object.assign({}, rule);
            if (next.type === undefined && isObject(next.response)) next.type = 'mock'; // the first version's files
            // Files from other tools have no lasting ids: the content names them,
            // so the same file again is known.
            if (typeof next.id !== 'string' || !next.id || (found.id !== 'splicetap' && !/^(?:har|curl|postman|openapi)_/.test(next.id))) next.id = `${found.id}_${contentOf(next)}`;
            if (seen.has(next.id)) {
                out.skipped.push({ name: rule.name || '', reason: 'The same rule is in the file twice' });
                continue;
            }
            seen.add(next.id);
            rules.push(next);
        }
        out.world.rules = rules;
        return out;
    }

    /** Requestly applies every rule that matches; SpliceTap says so per rule (feature 7). */
    function alsoNext(rules, changed) {
        let n = 0;
        const alone = rules.filter((rule) => rule.type === 'redirect' && rule.appliesTo === 'all').length;
        for (const rule of rules) {
            if ((rule.type === 'redirect' || rule.type === 'delay') && rule.appliesTo !== 'all' && rule.then === undefined) {
                rule.then = 'continue';
                n++;
            }
        }
        if (n > 0) changed.push({ name: 'Requestly', message: `Requestly applies every matching rule: ${n} ${n === 1 ? 'rule' : 'rules'} got "Also use the next rule that matches"` });
        if (alone > 0) changed.push({ name: 'Requestly', message: `${alone} ${alone === 1 ? 'redirect applies' : 'redirects apply'} to every kind of request, and Chrome uses one of those per request: the first that matches` });
    }

    // --- Recordings as the file holds them -------------------------------------------------

    function recordingToFile(rec) {
        const out = { id: rec.id, name: rec.name };
        if (rec.at) out.at = typeof rec.at === 'number' ? new Date(rec.at).toISOString() : rec.at;
        if (rec.url || rec.page) out.page = rec.url || rec.page;
        if (Array.isArray(rec.ignore) && rec.ignore.length > 0) out.ignore = rec.ignore;
        out.calls = rec.calls.map((c) => {
            const call = { method: c.method, url: c.url, status: c.status || 0 };
            if (typeof c.requestBody === 'string') call.requestBody = c.requestBody;
            const r = c.response;
            if (r === null || r === undefined) call.unread = c.note || true;
            else {
                if (r.statusText) call.statusText = r.statusText;
                call.headers = r.headers || c.headers || {};
                if (r.file) call.fileId = r.file.id;
                else if (r.stream) call.stream = r.stream;
                else if (!r.fault) call.body = typeof r.body === 'string' ? r.body : '';
            }
            if (Number.isFinite(c.ms) && c.ms > 0) call.ms = Math.round(c.ms);
            return call;
        });
        if (Array.isArray(rec.sockets) && rec.sockets.length > 0) out.sockets = rec.sockets.map((s) => ({ url: s.url, items: s.items }));
        return out;
    }

    function recordingFromFile(rec) {
        const typeIn = (headers) => { const k = Object.keys(headers || {}).find((n) => n.toLowerCase() === 'content-type'); return k ? headers[k] : ''; };
        let size = 0;
        const calls = (Array.isArray(rec.calls) ? rec.calls : []).filter(isObject).slice(0, 500).map((c, i) => {
            const headers = isObject(c.headers) ? c.headers : {};
            const status = Number.isInteger(c.status) ? c.status : 0;
            const base = { mode: 'static', raw: true, statusCode: status, headers, delay: 0 };
            if (typeof c.statusText === 'string') base.statusText = c.statusText;
            let response = null;
            if (c.unread) response = null;
            else if (status === 0) response = { mode: 'static', raw: true, fault: { kind: 'offline' } };
            else if (typeof c.fileId === 'string') response = Object.assign(base, { file: { id: c.fileId, name: 'answer', type: typeIn(headers) || 'application/octet-stream' } });
            else if (isObject(c.stream)) response = Object.assign(base, { stream: c.stream });
            else response = Object.assign(base, { body: typeof c.body === 'string' ? c.body : '' });
            const own = { key: 'c' + i, at: i, ms: Number(c.ms) || 0, kind: 'fetch', method: String(c.method || 'GET').toUpperCase(), url: String(c.url || ''), status, headers, response, size: typeof c.body === 'string' ? c.body.length : 0 };
            size += own.size;
            if (typeof c.requestBody === 'string') own.requestBody = c.requestBody;
            if (typeof c.unread === 'string') own.note = c.unread;
            return own;
        });
        return {
            id: String(rec.id), name: String(rec.name || 'Recording').slice(0, 100), at: Date.parse(rec.at) || 0, url: typeof rec.page === 'string' ? rec.page : '',
            ignore: (Array.isArray(rec.ignore) ? rec.ignore : []).map(String), calls, size,
            sockets: (Array.isArray(rec.sockets) ? rec.sockets : []).filter((s) => isObject(s) && Array.isArray(s.items)).map((s, i) => ({ key: 's' + i, at: i, url: String(s.url), items: s.items }))
        };
    }

    // --- Against what is here -----------------------------------------------------------------

    /**
     * `here`: { rules, scenarios, environments, packs }.
     * -> { rows: [{ what: 'rule' | 'scenario', state, item, mine, red, notes, tick, choice }], removed, update, environments }
     * state: 'new', 'same', 'changed', 'both' (changed here and there), 'mine'
     * (changed only here), 'copy' (its id is taken by something else).
     * For an update of a pack that is here, `removed` lists what it no longer has.
     */
    function compare(world, here) {
        const values = {};
        for (const v of world.environments.values) if (isObject(v.values)) values[v.name] = v.values;
        const known = world.pack ? (here.packs || []).find((p) => p.id === world.pack.id) || null : null;
        const byId = new Map(here.rules.map((r) => [r.id, r]));
        // Under another name it is still the same rule.
        const nameless = (r) => contentOf(Object.assign({}, r, { name: undefined }));
        const byContent = new Map(here.rules.map((r) => [nameless(r), r]));
        const rows = [];
        for (const rule of world.rules) {
            const content = contentOf(rule);
            const mine = byId.get(rule.id) || null;
            const { red, notes } = Review.review(rule, { values });
            const row = { what: 'rule', item: rule, mine, content, red, notes, state: 'new' };
            if (known && mine && mine.packId === known.id) {
                const was = known.rules[rule.id];
                const own = contentOf(mine);
                const edited = own !== was; // one the file never held is this person's own too
                if (own === content) row.state = 'same';
                else if (was === content) row.state = 'mine';
                else row.state = edited ? 'both' : 'changed';
            } else if (known && known.rules[rule.id] === content && !mine) {
                row.state = 'gone'; // taken out here, by hand
            } else if (mine && contentOf(mine) === content) row.state = 'same';
            else if (mine) row.state = 'copy';
            else if (byContent.has(nameless(rule))) {
                row.state = 'same';
                row.mine = byContent.get(nameless(rule));
            }
            row.tick = row.state === 'new' || row.state === 'changed';
            row.choice = row.state === 'both' ? 'mine' : 'theirs';
            rows.push(row);
        }
        const scenarios = new Map((here.scenarios || []).map((s) => [s.id, s]));
        for (const s of world.scenarios) {
            const mine = scenarios.get(s.id) || null;
            const content = scenarioContent(s);
            const row = { what: 'scenario', item: s, mine, content, red: [], notes: [], state: 'new' };
            if (mine) {
                const was = known && known.scenarios ? known.scenarios[s.id] : undefined;
                const own = scenarioContent(mine);
                row.state = own === content ? 'same' : was === undefined ? 'copy' : was === content ? 'mine' : own !== was ? 'both' : 'changed';
            }
            row.tick = row.state === 'new' || row.state === 'changed';
            row.choice = row.state === 'both' ? 'mine' : 'theirs';
            rows.push(row);
        }
        const removed = [];
        if (known) {
            const inFile = new Set(world.rules.map((r) => r.id).concat(world.left || [])); // `left`: in the file, not picked
            for (const id of Object.keys(known.rules)) {
                const mine = byId.get(id);
                if (!inFile.has(id) && mine && mine.packId === known.id) removed.push({ what: 'rule', item: mine, edited: contentOf(mine) !== known.rules[id], tick: contentOf(mine) === known.rules[id] });
            }
            const names = new Set(world.scenarios.map((s) => s.id));
            for (const id of Object.keys(known.scenarios || {})) {
                const mine = scenarios.get(id);
                if (!names.has(id) && mine) removed.push({ what: 'scenario', item: mine, edited: scenarioContent(mine) !== known.scenarios[id], tick: scenarioContent(mine) === known.scenarios[id] });
            }
        }
        return { rows, removed, update: known, environments: compareEnvironments(world.environments, here.environments || { names: [], values: [], sites: [] }) };
    }

    /** What the file adds to the environments here, and values that differ. */
    function compareEnvironments(theirs, mine) {
        const names = theirs.names.filter((n) => !mine.names.includes(n));
        const added = [];
        const differs = [];
        for (const v of theirs.values) {
            const own = mine.values.find((x) => x.name === v.name);
            if (!own) {
                added.push({ name: v.name, secret: v.secret === true });
                continue;
            }
            for (const [environment, value] of Object.entries(isObject(v.values) ? v.values : {})) {
                const here = (own.values || {})[environment];
                if (here === undefined) added.push({ name: v.name, environment });
                else if (here !== value && !own.secret) differs.push({ name: v.name, environment, mine: here, theirs: value });
            }
        }
        const sites = (theirs.sites || []).filter((s) => !(mine.sites || []).some((x) => x.site === s.site)).map((s) => ({ site: s.site, environment: s.environment }));
        return { names, added, differs, sites };
    }

    /** Both together; a value that differs stays as it is here unless its name is in `take`; `sites` names the site choices to take (all without it). */
    function mergeEnvironments(theirs, mine, take, sites) {
        const wanted = new Set(take || []);
        const out = { names: mine.names.concat(theirs.names.filter((n) => !mine.names.includes(n))), values: mine.values.map((v) => Object.assign({}, v, { values: Object.assign({}, v.values) })), sites: mine.sites.slice() };
        for (const v of theirs.values) {
            const own = out.values.find((x) => x.name === v.name);
            if (!own) {
                out.values.push(Object.assign({}, v, { values: Object.assign({}, v.values) }));
                continue;
            }
            for (const [environment, value] of Object.entries(isObject(v.values) ? v.values : {})) {
                if (own.values[environment] === undefined || wanted.has(v.name)) own.values[environment] = value;
            }
        }
        for (const s of theirs.sites) if (!out.sites.some((x) => x.site === s.site) && (!sites || sites.includes(s.site))) out.sites.push(s);
        return out;
    }

    /**
     * What to store, from the ticks: { rules, scenarios, replace: { id: rule },
     * remove: [ids], removeScenarios, pack }. New rules are off, in one folder.
     * options: { folder: { id, name }, mint(prefix), keep: groups here }
     * With `keep` (the person asked: moving to another computer) the file's own
     * folders come along and what was on is on, but nothing marked red is.
     */
    function choose(world, compared, options) {
        const { folder, mint } = options;
        const update = compared.update;
        const out = { rules: [], scenarios: [], replaceScenarios: [], replace: {}, remove: [], removeScenarios: [], folder, pack: null };
        const ids = new Map(); // the file's id -> the id here
        const packId = world.pack ? world.pack.id : undefined;
        const folders = new Map(); // the file's folder id -> the id here
        if (options.keep && !packId) {
            out.keep = true;
            out.folders = [];
            for (const g of world.groups || []) {
                if (typeof g.name !== 'string' || !g.name.trim()) continue;
                const all = () => options.keep.concat(out.folders);
                const named = (text) => all().find((x) => x.name.trim().toLowerCase() === text.toLowerCase());
                const on = g.enabled !== false;
                let name = g.name.trim().slice(0, 60);
                // One of the same name is joined only when both are on or both
                // off: rules must not come on because of a name.
                const here = named(name);
                if (here && (here.enabled !== false) === on) { folders.set(g.id, here.id); continue; }
                for (let n = 1; named(name); n++) name = `${g.name.trim().slice(0, 36)} (from the file, ${on ? 'on' : 'off'}${n > 1 ? `, ${n}` : ''})`;
                folders.set(g.id, mint('group'));
                out.folders.push({ id: folders.get(g.id), name, enabled: on });
            }
        }
        const mark = (rule, red) => {
            const next = Object.assign({}, rule, { enabled: false });
            if (out.keep) {
                next.enabled = rule.enabled !== false && !red;
                if (folders.has(rule.groupId)) next.groupId = folders.get(rule.groupId);
                else delete next.groupId;
                return next;
            }
            if (packId) next.packId = packId;
            else delete next.packId;
            next.groupId = folder.id;
            return next;
        };
        for (const row of compared.rows.filter((r) => r.what === 'rule')) {
            const { item, mine } = row;
            if (mine) ids.set(item.id, mine.id);
            if (!row.tick) continue;
            if (row.state === 'changed' || row.state === 'both' || (row.state === 'mine' && row.choice === 'theirs')) {
                if (row.choice === 'theirs') {
                    const next = Object.assign({}, item, { id: mine.id, enabled: mine.enabled, packId, groupId: mine.groupId });
                    if (next.groupId === undefined) delete next.groupId;
                    // The answer this person chose stays chosen, when it is still there.
                    if (isObject(next.response) && isObject(mine.response) && Array.isArray(next.response.variants) && next.response.variants.some((v) => v.id === mine.response.active)) {
                        const active = next.response.variants.find((v) => v.id === mine.response.active);
                        const { id: _id, name: _name, ...use } = active;
                        next.response = Object.assign({}, use, { variants: next.response.variants, active: active.id }, next.response.steps ? { steps: next.response.steps } : null);
                    }
                    out.replace[mine.id] = next;
                } else if (row.choice === 'both') {
                    const copy = mark(Object.assign({}, item, { id: mint('rule'), name: `${item.name} (from the pack)`.slice(0, 200) }));
                    delete copy.packId;
                    out.rules.push(copy);
                }
                continue;
            }
            const taken = row.state === 'copy' || (mine && row.state !== 'gone');
            const next = mark(item, row.red.length > 0);
            if (taken) next.id = mint('rule');
            ids.set(item.id, next.id);
            out.rules.push(next);
        }
        for (const row of compared.rows.filter((r) => r.what === 'scenario' && r.tick)) {
            const next = Object.assign({}, row.item);
            if (packId) next.packId = packId;
            next.rules = next.rules.map((id) => ids.get(id) || id);
            if (isObject(next.answers)) next.answers = Object.fromEntries(Object.entries(next.answers).map(([id, a]) => [ids.get(id) || id, a]));
            if (row.state === 'changed' || row.state === 'both' || row.state === 'mine') {
                if (row.choice === 'theirs') out.replaceScenarios.push(next);
                else if (row.choice === 'both') out.scenarios.push(Object.assign(next, { id: mint('sc'), name: `${next.name} (from the pack)`.slice(0, 100), packId: undefined }));
                continue;
            }
            if (row.state === 'copy') next.id = mint('sc');
            out.scenarios.push(next);
        }
        for (const row of compared.removed.filter((r) => r.tick)) (row.what === 'rule' ? out.remove : out.removeScenarios).push(row.item.id);
        if (world.pack) {
            out.pack = Object.assign({}, update, world.pack, {
                // What each looked like as the file had it: a later edit here shows.
                rules: Object.fromEntries((world.left || []).filter((id) => update && update.rules[id] !== undefined).map((id) => [id, update.rules[id]])
                    .concat(compared.rows.filter((r) => r.what === 'rule').map((r) => [r.item.id, r.content]))),
                scenarios: Object.fromEntries(compared.rows.filter((r) => r.what === 'scenario').map((r) => [r.item.id, r.content]))
            });
        }
        return out;
    }

    // --- Going out -------------------------------------------------------------------------------

    /**
     * The part of everything a file is to hold. `what`: { all: true } or
     * { rules: [ids], scenarios: [ids], packId }. Rules of a chosen scenario,
     * their folders, the values they use, recordings and watches come along.
     */
    function select(all, what) {
        let rules;
        let scenarios;
        if (what.all) {
            rules = all.rules;
            scenarios = all.scenarios;
        } else {
            const pickedScenarios = new Set(what.scenarios || []);
            scenarios = all.scenarios.filter((s) => pickedScenarios.has(s.id) || (what.packId && s.packId === what.packId));
            const ids = new Set((what.rules || []).concat(...scenarios.map((s) => s.rules)));
            rules = all.rules.filter((r) => ids.has(r.id) || (what.packId && r.packId === what.packId));
        }
        const groupIds = new Set(rules.map((r) => r.groupId).filter(Boolean));
        const text = JSON.stringify(rules) + JSON.stringify(scenarios);
        const env = all.environments || { names: [], values: [], sites: [] };
        const values = what.all ? env.values : env.values.filter((v) => text.includes(`{{env.${v.name}}}`));
        const watchIds = new Set([].concat(...scenarios.map((s) => s.watches || [])));
        const recordingIds = new Set(scenarios.map((s) => s.recordingId).filter(Boolean).concat(what.recordings || []));
        const namesUsed = new Set([].concat(...values.map((v) => Object.keys(v.values || {}))).concat(scenarios.map((s) => s.environment).filter(Boolean)));
        return {
            pack: what.pack || null,
            groups: (all.groups || []).filter((g) => (what.all ? true : groupIds.has(g.id))),
            rules, scenarios,
            environments: what.all ? env : { names: env.names.filter((n) => values.length > 0 || namesUsed.has(n)), values, sites: values.length > 0 ? env.sites : [] },
            watches: (all.watches || []).filter((w) => (what.all ? true : watchIds.has(w.id))),
            recordingIds: what.all ? null : Array.from(recordingIds)
        };
    }

    const api = {
        recognise, prepare, compare, choose, select, contentOf, scenarioContent, compareEnvironments, mergeEnvironments,
        recordingToFile, recordingFromFile, LIMITS, TOOLS
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapTransfer = api;
})(typeof window !== 'undefined' ? window : globalThis);
