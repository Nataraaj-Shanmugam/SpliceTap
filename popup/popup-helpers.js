/**
 * SpliceTap popup helpers (batch 2) - pure, no DOM and no chrome.* (UMD).
 *
 * Loads as (a) a plain script in popup.html, ahead of popup.js, and (b) a
 * CommonJS module under Jest, so the wording and the decisions that do not
 * need a browser are unit-tested without one.
 */
(function (global) {
    'use strict';

    // ---- PER-58: the per-tab status line ---------------------------------

    /** "5 s ago", "3 min ago", "2 h ago", "4 d ago". Seconds stay seconds under a minute. */
    function formatAgo(ms) {
        const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
        if (sec < 60) return sec + ' s ago';
        const min = Math.floor(sec / 60);
        if (min < 60) return min + ' min ago';
        const hr = Math.floor(min / 60);
        if (hr < 24) return hr + ' h ago';
        return Math.floor(hr / 24) + ' d ago';
    }

    /**
     * The line under the header. `entries` is the answer to
     * getInterceptionLog {tabId} (already filtered to the tab by the
     * background), `now` is Date.now().
     */
    function tabStatusText(entries, now) {
        const list = Array.isArray(entries) ? entries : [];
        if (list.length === 0) return 'Nothing intercepted on this tab yet';
        let last = 0;
        for (const entry of list) {
            const ts = entry && Number(entry.ts);
            if (ts > last) last = ts;
        }
        const count = list.length + ' intercepted';
        // An entry with no usable timestamp still counts; it just has no age.
        if (!last) return 'This tab: ' + count;
        return 'This tab: ' + count + ' · last ' + formatAgo(Number(now) - last);
    }

    // ---- P6-4: the rules that fired on this tab ---------------------------

    /** "1 hit", "12 hits". */
    function hitsLabel(n) {
        const count = Math.max(0, Math.floor(Number(n) || 0));
        return count + ' hit' + (count === 1 ? '' : 's');
    }

    /**
     * The line above the list. `hits` is getTabHits' answer: { rules, requests }.
     * "3 rules fired since this tab last loaded (12 requests)."
     */
    function tabFiredSummary(hits) {
        const rules = hits && Array.isArray(hits.rules) ? hits.rules.length : 0;
        if (rules === 0) return 'No rule has fired on this tab since it last loaded.';
        const requests = Math.max(0, Math.floor(Number(hits.requests) || 0));
        return rules + ' rule' + (rules === 1 ? '' : 's') + ' fired since this tab last loaded ('
            + requests + ' request' + (requests === 1 ? '' : 's') + ').';
    }

    /** What is announced when the list opens: the summary, then the first few rules by name. */
    function tabFiredAnnouncement(hits) {
        const list = hits && Array.isArray(hits.rules) ? hits.rules : [];
        const summary = tabFiredSummary(hits);
        if (list.length === 0) return summary;
        const named = list.slice(0, 3).map((r) => String((r && r.name) || '(unnamed rule)') + ', ' + hitsLabel(r && r.hits));
        const more = list.length > 3 ? '; and ' + (list.length - 3) + ' more' : '';
        return summary + ' ' + named.join('; ') + more + '.';
    }

    // ---- PER-59: the shadowing chip --------------------------------------

    /**
     * A pattern wrapped in /.../ is a regex, which cannot be turned into a
     * sample URL, so the background answers needsUrl for it. Mirrors the
     * matcher's own test (a lone "/" or "//" is not one).
     */
    function isRegexPattern(pattern) {
        const text = String(pattern || '');
        return text.length > 2 && text.charAt(0) === '/' && text.charAt(text.length - 1) === '/';
    }

    /** "Shadowed by Mock users", or "Shadowed by Mock users +2" for several. '' for none. */
    function shadowChipText(shadowedBy) {
        const list = (Array.isArray(shadowedBy) ? shadowedBy : []).filter((item) => item && typeof item === 'object');
        if (list.length === 0) return '';
        const first = String(list[0].ruleName || '(unnamed rule)');
        return 'Shadowed by ' + first + (list.length > 1 ? ' +' + (list.length - 1) : '');
    }

    // ---- F6: importing a Requestly export --------------------------------

    /** The rule-like items of a pasted Requestly export (groups excluded). */
    function requestlyRuleItems(parsed) {
        const list = Array.isArray(parsed)
            ? parsed
            : (parsed && typeof parsed === 'object' && Array.isArray(parsed.rules) ? parsed.rules : []);
        return list.filter((item) => item && typeof item === 'object' && !Array.isArray(item)
            && item.objectType !== 'group'
            && (Array.isArray(item.pairs) || typeof item.ruleType === 'string'));
    }

    function countRequestlyRules(parsed) {
        return requestlyRuleItems(parsed).length;
    }

    /** "Convert 1 Requestly rule" / "Convert 3 ModHeader rules". B3-IMPORTERS: any tool's name. */
    function convertLabel(count, tool) {
        return 'Convert ' + count + ' ' + (tool || 'Requestly') + ' rule' + (count === 1 ? '' : 's');
    }

    /**
     * The importer module (src/importers/requestly.js) if it loaded and has
     * the two functions the popup needs; otherwise null.
     */
    function requestlyImporter(scope) {
        const root = scope || global;
        const found = root && root.SpliceTapImporters && root.SpliceTapImporters.requestly;
        return found && typeof found.detect === 'function' && typeof found.convert === 'function' ? found : null;
    }

    /** detect() on untrusted input must never take the popup down. */
    function detectRequestly(importer, parsed) {
        if (!importer) return false;
        try {
            return !!importer.detect(parsed);
        } catch (error) {
            return false;
        }
    }

    /**
     * Normalise a converter result into what the import report shows.
     * Tolerates a missing or malformed field: the importer is another file.
     */
    function normalizeConversion(result) {
        const out = (result && typeof result === 'object') ? result : {};
        const rules = (Array.isArray(out.rules) ? out.rules : []).filter((r) => r && typeof r === 'object');
        const skipped = (Array.isArray(out.skipped) ? out.skipped : []).map((item) => ({
            name: item && item.name ? String(item.name) : '',
            reason: item && item.reason ? String(item.reason) : 'not converted'
        }));
        const warnings = (Array.isArray(out.warnings) ? out.warnings : []).map((item) => ({
            name: item && item.name ? String(item.name) : '',
            message: item && item.message ? String(item.message) : ''
        })).filter((item) => item.message);
        // B3-GROUPS: Requestly groups come back as SpliceTap groups.
        const groups = (Array.isArray(out.groups) ? out.groups : []).filter((g) => g && typeof g === 'object' && !Array.isArray(g));
        const normalized = { rules, skipped, warnings, groups };
        // P6-6 (the HAR importer): every rule belongs to the one group it made,
        // which is to be created new; and the report counts what the input
        // held (requests) rather than rules.
        if (out.newGroup === true && groups.length === 1) normalized.newGroup = true;
        const count = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
        if (count(out.total)) normalized.total = out.total;
        if (count(out.converted)) normalized.converted = out.converted;
        if (typeof out.unit === 'string' && /^[a-z]{1,20}$/.test(out.unit)) normalized.unit = out.unit;
        return normalized;
    }

    /**
     * One sentence for a finished import. `parts` counts what was left out.
     *   { added, replaced, notConverted, duplicates, invalid, total?, converted? }
     * With `total` it speaks of a conversion ("Converted 6 of 8 Requestly
     * rules, ..."; `converted` defaults to total - notConverted); without, it
     * is the plain import wording the popup always had. P6-6: `unit` names
     * what was counted when it is not rules ("of 120 HAR requests").
     */
    function importSummary(parts) {
        const added = Number(parts.added) || 0;
        const replaced = Number(parts.replaced) || 0;
        const notConverted = Number(parts.notConverted) || 0;
        const duplicates = Number(parts.duplicates) || 0;
        const invalid = Number(parts.invalid) || 0;
        const left = notConverted + duplicates + invalid;

        let summary;
        if (parts.total !== undefined) {
            const total = Number(parts.total) || 0;
            const converted = parts.converted !== undefined
                ? Number(parts.converted) || 0
                : Math.max(total - notConverted, 0);
            const unit = typeof parts.unit === 'string' && parts.unit ? parts.unit : 'rule';
            summary = 'Converted ' + converted + ' of ' + total + ' ' + (parts.tool || 'Requestly') + ' ' + unit + (total === 1 ? '' : 's')
                + ', imported ' + added;
        } else {
            summary = 'Imported ' + added + ' rule' + (added === 1 ? '' : 's');
        }
        if (replaced) summary += ', replacing ' + replaced;
        // B3-GROUPS: groups that came with the file.
        const groupsAdded = Number(parts.groupsAdded) || 0;
        if (groupsAdded) summary += ', added ' + groupsAdded + ' group' + (groupsAdded === 1 ? '' : 's');
        // P6-9: scenarios that came with the export.
        const scenariosAdded = Number(parts.scenariosAdded) || 0;
        if (scenariosAdded) summary += ', added ' + scenariosAdded + ' scenario' + (scenariosAdded === 1 ? '' : 's');
        if (left) {
            const bits = [];
            if (notConverted) bits.push(notConverted + ' not converted');
            if (duplicates) bits.push(duplicates + ' duplicate' + (duplicates === 1 ? '' : 's'));
            if (invalid) bits.push(invalid + ' invalid');
            summary += ', skipped ' + left + ' (' + bits.join(', ') + ')';
        }
        return summary;
    }

    // ---- B3-GROUPS: rule groups ------------------------------------------

    const GROUP_NAME_MAX = 60;
    const GROUP_ID_MAX = 64;
    // P6-9: as src/scenarios.js's LIMITS.NAME_MAX (the background checks it too).
    const SCENARIO_NAME_MAX = 60;

    function mintGroupId() {
        return 'group_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11);
    }

    /** The group a rule belongs to, or null. An unknown groupId counts as ungrouped. */
    function groupOf(rule, groups) {
        const id = rule && rule.groupId;
        if (typeof id !== 'string' || !id) return null;
        return (Array.isArray(groups) ? groups : []).find((g) => g && g.id === id) || null;
    }

    /** A rule acts when it is on and is either ungrouped or in a group that is on. */
    function isEffective(rule, groups) {
        if (!rule || rule.enabled !== true) return false;
        const group = groupOf(rule, groups);
        return !group || group.enabled === true;
    }

    /** "On, but its group is off": the case the row shows as inactive. */
    function isGroupOff(rule, groups) {
        if (!rule || rule.enabled !== true) return false;
        const group = groupOf(rule, groups);
        return !!group && group.enabled !== true;
    }

    /** Rule counts per group id, plus how many rules are ungrouped. */
    function groupCounts(rules, groups) {
        const counts = new Map((Array.isArray(groups) ? groups : []).map((g) => [g.id, 0]));
        let ungrouped = 0;
        for (const rule of Array.isArray(rules) ? rules : []) {
            const group = groupOf(rule, groups);
            if (group) counts.set(group.id, (counts.get(group.id) || 0) + 1);
            else ungrouped++;
        }
        return { counts, ungrouped };
    }

    /** filter: '' / 'all' = everything, 'none' = ungrouped, otherwise a group id. */
    function filterByGroup(rules, groups, filter) {
        const list = Array.isArray(rules) ? rules : [];
        if (!filter || filter === 'all') return list.slice();
        if (filter === 'none') return list.filter((r) => !groupOf(r, groups));
        return list.filter((r) => groupOf(r, groups) && r.groupId === filter);
    }

    /**
     * One group from untrusted input: { group } or { error }. Messages open
     * with "Group", like the schema's.
     */
    function sanitizeGroup(raw, mint) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Group must be an object' };
        const name = typeof raw.name === 'string' ? raw.name.trim() : '';
        if (!name) return { error: 'Group name is required', name: '' };
        if (name.length > GROUP_NAME_MAX) return { error: 'Group name must be at most ' + GROUP_NAME_MAX + ' characters', name };
        let id = raw.id;
        if (typeof id !== 'string' || !id || id.length > GROUP_ID_MAX || /[\u0000-\u001f\u007f]/.test(id)) {
            if (id !== undefined && id !== null && id !== '') return { error: 'Group id must be 1-' + GROUP_ID_MAX + ' characters without control characters', name };
            id = (mint || mintGroupId)();
        }
        return { group: { id, name, enabled: raw.enabled !== false } };
    }

    /** { groups, skipped:[{name, errors}] } from a list of untrusted groups. */
    function sanitizeGroups(list, mint) {
        const groups = [];
        const skipped = [];
        const seen = new Set();
        for (const raw of Array.isArray(list) ? list : []) {
            const out = sanitizeGroup(raw, mint);
            if (out.error) {
                skipped.push({ name: out.name || '', errors: [out.error] });
            } else if (!seen.has(out.group.id)) {
                seen.add(out.group.id);
                groups.push(out.group);
            }
        }
        return { groups, skipped };
    }

    /**
     * Work out the groups an import leaves behind.
     *   merge   - keep `existing`, append the incoming groups that are new by
     *             id or by (case-insensitive) name. An incoming group that
     *             matches an existing one is not added; its rules join the
     *             existing group (`remap` records the id change).
     *   replace - the incoming groups are the whole set.
     *   An incoming group whose on/off state differs from the match is added
     *   as a separate group (listed in `separated`) rather than joined.
     * Returns { groups, remap, added, separated, skipped }.
     */
    function planGroupImport(existing, incoming, { merge = true, mint } = {}) {
        const clean = sanitizeGroups(incoming, mint);
        if (!merge) return { groups: clean.groups, remap: {}, added: clean.groups.length, skipped: clean.skipped };

        const groups = (Array.isArray(existing) ? existing : []).filter((g) => g && typeof g === 'object').map((g) => ({ ...g }));
        const byId = new Map(groups.map((g) => [g.id, g]));
        const byName = new Map(groups.map((g) => [String(g.name).trim().toLowerCase(), g]));
        const remap = {};
        const separated = [];
        let added = 0;
        for (const g of clean.groups) {
            let match = byId.get(g.id) || byName.get(g.name.toLowerCase());
            // BUG-4: an incoming group joins an existing one only when both
            // are on or both are off. A mismatch would switch imported rules
            // on silently, so it gets a group of its own that keeps its state.
            if (match && (match.enabled !== false) !== (g.enabled !== false)) {
                const suffix = g.enabled === false ? ' (imported, off)' : ' (imported, on)';
                const base = g.name.slice(0, GROUP_NAME_MAX - suffix.length - 4).trim() + suffix;
                let name = base;
                for (let n = 2; byName.has(name.toLowerCase()); n++) name = `${base} ${n}`;
                let id = g.id;
                while (byId.has(id)) id = (mint || mintGroupId)();
                separated.push({ name: g.name, into: name, enabled: g.enabled !== false });
                if (id !== g.id) remap[g.id] = id;
                match = null;
                g.id = id;
                g.name = name;
            }
            if (match) {
                if (match.id !== g.id) remap[g.id] = match.id;
                continue;
            }
            groups.push(g);
            byId.set(g.id, g);
            byName.set(g.name.toLowerCase(), g);
            added++;
        }
        return { groups, remap, added, separated, skipped: clean.skipped };
    }

    /** The rule with its group id carried over `remap`, or dropped if no such group is left. */
    function carryRuleGroup(rule, remap, groups) {
        if (!rule || typeof rule !== 'object' || !('groupId' in rule)) return rule;
        const next = { ...rule };
        const mapped = Object.prototype.hasOwnProperty.call(remap || {}, next.groupId) ? remap[next.groupId] : next.groupId;
        if ((Array.isArray(groups) ? groups : []).some((g) => g.id === mapped)) next.groupId = mapped;
        else delete next.groupId;
        return next;
    }

    /**
     * What Export writes: today's format, or version 2 once any group exists.
     * P6-9: saved scenarios ride along as an additive `scenarios` key, only
     * when there are some; an older SpliceTap reads `rules` (and `groups`)
     * and never looks at it. Their states name the exported rules' ids.
     */
    function exportPayload(rules, groups, exportedAt, scenarios) {
        const list = Array.isArray(groups) ? groups.map((g) => ({ id: g.id, name: g.name, enabled: g.enabled === true })) : [];
        const payload = list.length ? { version: 2, exportedAt, rules, groups: list } : { exportedAt, rules };
        const saved = (Array.isArray(scenarios) ? scenarios : [])
            .filter((s) => s && typeof s.name === 'string' && s.ruleStates && typeof s.ruleStates === 'object')
            .map((s) => ({
                id: s.id,
                name: s.name,
                ruleStates: { ...s.ruleStates },
                groupStates: { ...(s.groupStates && typeof s.groupStates === 'object' ? s.groupStates : {}) },
                created: s.created
            }));
        if (saved.length) payload.scenarios = saved;
        return payload;
    }

    // ---- P6-10: the storage usage meter -----------------------------------

    /** 512 B, 3.4 KB, 1.2 MB. */
    function formatSize(bytes) {
        const n = Math.max(0, Number(bytes) || 0);
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
        return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
    }

    /** The meter's line: "Storage: 1.2 MB used". */
    function usageText(usage) {
        return 'Storage: ' + formatSize(usage && usage.total) + ' used';
    }

    /** What it is made of, as [label, size] pairs: rules, rule history, other keys. */
    function usageParts(usage) {
        const u = usage || {};
        return [
            ['Rules', formatSize(u.rules)],
            ['Rule history', formatSize(u.history)],
            ['Other (settings, groups, scenarios, stats)', formatSize(u.other)]
        ];
    }

    /** "Auth (3 rules)" style option text for the filter. */
    function plural(n, word) {
        return n + ' ' + word + (n === 1 ? '' : 's');
    }

    // ---- PER-65: a rule's version history --------------------------------

    /** One line describing a stored version of a rule. */
    function versionSummary(rule) {
        const r = (rule && typeof rule === 'object') ? rule : {};
        const url = r.match && r.match.url ? ' · ' + r.match.url : '';
        return String(r.name || 'Unnamed Rule') + ' — ' + String(r.type || 'mock') + url;
    }

    /** "3 min ago" for a version's savedAt, or "an unknown time" when it is not a date. */
    function versionAge(savedAt, now) {
        const t = Date.parse(savedAt);
        if (!Number.isFinite(t)) return 'an unknown time';
        return formatAgo(Math.max(0, Number(now) - t));
    }

    // ---- B3-IMPORTERS: every converter that loaded -----------------------

    const TOOLS = [
        { id: 'requestly', label: 'Requestly' },
        { id: 'modheader', label: 'ModHeader' },
        { id: 'resourceoverride', label: 'Resource Override' },
        { id: 'charles', label: 'Charles' },
        { id: 'har', label: 'HAR' } // P6-6
    ];

    const normaliseKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

    /**
     * Every importer on window.SpliceTapImporters that has detect() and
     * convert(), known tools first in the order above. Keys are matched
     * loosely (resourceOverride, resource-override, ...) because each module
     * is its own file.
     */
    function availableImporters(scope) {
        const root = scope || global;
        const registry = root && root.SpliceTapImporters;
        if (!registry || typeof registry !== 'object') return [];
        const found = new Map();
        for (const key of Object.keys(registry)) {
            const importer = registry[key];
            if (!importer || typeof importer.detect !== 'function' || typeof importer.convert !== 'function') continue;
            const id = normaliseKey(key);
            if (!found.has(id)) found.set(id, { id, label: (TOOLS.find((t) => t.id === id) || { label: key }).label, importer });
        }
        const known = TOOLS.map((t) => found.get(t.id)).filter(Boolean);
        const others = Array.from(found.values()).filter((f) => !TOOLS.some((t) => t.id === f.id));
        return known.concat(others);
    }

    /** A SpliceTap file (v2, or rules with a `match` and a `type`) is never offered for conversion. */
    function looksNative(parsed) {
        if (!parsed || typeof parsed !== 'object') return false;
        if (!Array.isArray(parsed) && parsed.version === 2 && Array.isArray(parsed.rules)) return true;
        const list = Array.isArray(parsed) ? parsed : parsed.rules;
        return Array.isArray(list) && list.some((r) => r && typeof r === 'object' && !Array.isArray(r)
            && r.match && typeof r.match === 'object' && typeof r.type === 'string');
    }

    /** Pasted text that is markup rather than JSON (Charles exports are XML). */
    function looksLikeXml(text) {
        return /^\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<[A-Za-z]/.test(String(text || ''));
    }

    /**
     * Which importer (if any) takes this input. `candidates` are the forms of
     * the input to try - the parsed JSON, or for XML the text and the parsed
     * document. Returns { importer entry, candidate } or null. detect() on
     * untrusted input never throws out of here.
     */
    function findImporter(importers, candidates) {
        for (const entry of importers) {
            for (const candidate of candidates) {
                if (candidate === undefined || candidate === null) continue;
                try {
                    if (entry.importer.detect(candidate)) return { entry, candidate };
                } catch (error) {
                    // not this tool
                }
            }
        }
        return null;
    }

    /**
     * How many rules a file holds, for "Convert N <Tool> rules". P6-6:
     * `options` are the converter's (the HAR importer counts the mocks it
     * would make, which depends on them).
     */
    function countImportable(entry, candidate, options) {
        if (entry.id === 'requestly') return countRequestlyRules(candidate);
        try {
            if (typeof entry.importer.count === 'function') return Number(entry.importer.count(candidate, options)) || 0;
            const out = normalizeConversion(entry.importer.convert(candidate, options));
            return out.rules.length + out.skipped.length;
        } catch (error) {
            return 0;
        }
    }

    // ---- REL-8: version, diagnostics and the bug-report link ---------------

    const ISSUES_URL = 'https://github.com/Nataraaj-Shanmugam/SpliceTap/issues/new';
    const DIAG_RULE_TYPES = ['mock', 'block', 'delay', 'redirect', 'headers', 'queryparams', 'requestBody'];

    /** "Chrome/158.0.7000.1" -> "158". '' when the agent names no Chrome-family major. */
    function browserMajor(userAgent) {
        const m = /(?:Chrome|Chromium|Edg|CriOS)\/(\d+)/.exec(String(userAgent || ''));
        return m ? m[1] : '';
    }

    /**
     * A build label that is only ever read, never invented: a hex commit id
     * from build.json ({ "sha": "..." }) shortened to 7 characters, else the
     * manifest's version_name when it says something the version does not.
     * '' when neither exists.
     */
    function buildLabel(manifest, buildJson) {
        const sha = buildJson && typeof buildJson === 'object' ? buildJson.sha : null;
        if (typeof sha === 'string' && /^[0-9a-f]{7,40}$/i.test(sha.trim())) return sha.trim().slice(0, 7).toLowerCase();
        const name = manifest && typeof manifest.version_name === 'string' ? manifest.version_name.trim() : '';
        if (name && name !== manifest.version && /^[\w.+-]{1,40}$/.test(name)) {
            return /^[0-9a-f]{7,40}$/i.test(name) ? name.slice(0, 7).toLowerCase() : name;
        }
        return '';
    }

    /** "0.0.1" or "0.0.1 (abc1234)". */
    function versionText(version, build) {
        const v = String(version || 'unknown');
        return build ? `${v} (${build})` : v;
    }

    /**
     * REL-8: what "Copy diagnostics" copies. Counts, versions and on/off
     * switches only: no URL, rule name, body, header, capture, group name or
     * id ever enters it, whatever the rules hold. Rule types outside the
     * known set are counted as "other".
     */
    function buildDiagnostics({ version, build, userAgent, rules, groups, settings, active } = {}) {
        const list = Array.isArray(rules) ? rules : [];
        const byType = {};
        let enabled = 0;
        for (const rule of list) {
            if (!rule || typeof rule !== 'object') continue;
            const type = DIAG_RULE_TYPES.includes(rule.type) ? rule.type : (rule.type === undefined ? 'mock' : 'other');
            byType[type] = (byType[type] || 0) + 1;
            if (rule.enabled !== false) enabled++;
        }
        const st = settings && typeof settings === 'object' ? settings : {};
        const chaos = st.chaosMode && typeof st.chaosMode === 'object' ? st.chaosMode : {};
        return {
            splicetap: String(version || ''),
            build: build ? String(build) : null,
            browserMajor: browserMajor(userAgent) || null,
            extensionEnabled: active !== false,
            rules: { total: list.length, enabled, byType },
            groups: Array.isArray(groups) ? groups.length : 0,
            settings: {
                debugMode: st.debugMode === true,
                chaosMode: chaos.enabled === true,
                allowCodeResponses: st.allowCodeResponses === true,
                observeNetworkRules: st.observeNetworkRules === true
            }
        };
    }

    /** The prefilled "new issue" link: a template, with nothing from the user's rules in it. */
    function bugReportUrl({ version, build, userAgent } = {}) {
        const body = [
            '**What happened**',
            '',
            '**What you expected**',
            '',
            '**Steps to reproduce**',
            '1. ',
            '',
            '**Environment**',
            `- SpliceTap: ${versionText(version, build)}`,
            `- Chrome: ${browserMajor(userAgent) || 'unknown'}`,
            '',
            '<!-- Optional: paste the output of "Copy diagnostics" (Settings). It has no URLs, rule names, bodies, headers or captures. Do not paste anything private. -->'
        ].join('\n');
        return `${ISSUES_URL}?title=${encodeURIComponent('[Bug] ')}&body=${encodeURIComponent(body)}`;
    }

    const api = {
        browserMajor, buildLabel, versionText, buildDiagnostics, bugReportUrl, ISSUES_URL,
        formatAgo, tabStatusText,
        hitsLabel, tabFiredSummary, tabFiredAnnouncement, // P6-4
        isRegexPattern, shadowChipText,
        requestlyRuleItems, countRequestlyRules, convertLabel, requestlyImporter, detectRequestly,
        normalizeConversion, importSummary,
        formatSize, usageText, usageParts,
        GROUP_NAME_MAX, SCENARIO_NAME_MAX, groupOf, isEffective, isGroupOff, groupCounts, filterByGroup,
        sanitizeGroup, sanitizeGroups, planGroupImport, carryRuleGroup, exportPayload, plural,
        versionSummary, versionAge,
        availableImporters, looksNative, looksLikeXml, findImporter, countImportable
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapPopupHelpers = api;
})(typeof window !== 'undefined' ? window : globalThis);
