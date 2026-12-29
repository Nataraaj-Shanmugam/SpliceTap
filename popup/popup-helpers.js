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

    // ---- B3-GROUPS: rule groups ------------------------------------------

    const GROUP_NAME_MAX = 60;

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
        isRegexPattern, shadowChipText,
        GROUP_NAME_MAX, groupOf, isEffective, isGroupOff, groupCounts, filterByGroup,
        plural, versionSummary, versionAge
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapPopupHelpers = api;
})(typeof window !== 'undefined' ? window : globalThis);
