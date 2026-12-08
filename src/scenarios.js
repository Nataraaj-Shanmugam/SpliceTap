/**
 * SpliceTap scenarios (P6-9): a named snapshot of which rules and groups are
 * switched on, applied in one step ("Staging", "Offline", "Happy path").
 *
 * Stored in chrome.storage.local:
 *   spliceTapScenarios:      [{ id, name, ruleStates: { [ruleId]: boolean },
 *                               groupStates: { [groupId]: boolean }, created }]
 *   spliceTapActiveScenario: id | null — the scenario last applied, until a
 *                            rule or group is switched by hand ("Custom")
 *
 * A scenario only names the rules and groups that existed when it was saved:
 * applying it leaves anything newer as it is, and ignores ids that have since
 * been deleted. Nothing here touches storage — the background does, through
 * these functions, so the rules it accepts are the rules this file checks.
 * Loads as a side-effect import in the service worker and as a CommonJS
 * module in Jest.
 */
(function (global) {
    'use strict';

    const LIMITS = {
        NAME_MAX: 60,        // characters of a scenario's name, as a group's
        SCENARIOS_MAX: 50,   // scenarios kept; a 51st is refused
        ID_MAX: 64,          // characters of a scenario id
        STATE_ID_MAX: 200,   // characters of a rule or group id inside a scenario
        STATES_MAX: 5000     // entries in one scenario's ruleStates (and in its groupStates)
    };

    const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
    const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

    function isPlainObject(value) {
        return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    function generateId() {
        return `scenario_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    }

    /** The name as stored (trimmed), or the reason it cannot be one. */
    function checkName(name) {
        if (typeof name !== 'string' || !name.trim()) return { error: 'Scenario name is required' };
        const trimmed = name.trim();
        if (trimmed.length > LIMITS.NAME_MAX) return { error: `Scenario name must be ${LIMITS.NAME_MAX} characters or less` };
        if (CONTROL_CHARS.test(trimmed)) return { error: 'Scenario name cannot contain control characters' };
        return { name: trimmed };
    }

    /** Errors for one `{ [id]: boolean }` map; `label` is "rule" or "group". */
    function checkStates(states, label) {
        if (!isPlainObject(states)) return [`Scenario ${label} states must be an object of ${label} ids to true or false`];
        const keys = Object.keys(states);
        if (keys.length > LIMITS.STATES_MAX) return [`A scenario can name at most ${LIMITS.STATES_MAX} ${label}s`];
        for (const key of keys) {
            if (!isStateId(key)) {
                return [`Scenario ${label} ids must be text of 1 to ${LIMITS.STATE_ID_MAX} characters`];
            }
            if (typeof states[key] !== 'boolean') return [`Scenario ${label} states must be true or false`];
        }
        return [];
    }

    /** Every reason `scenario` is not a scenario that can be stored; [] when it is. */
    function validateScenario(scenario) {
        if (!isPlainObject(scenario)) return ['Scenario data is required'];
        const errors = [];
        if (typeof scenario.id !== 'string' || !scenario.id || scenario.id.length > LIMITS.ID_MAX || CONTROL_CHARS.test(scenario.id)) {
            errors.push(`Scenario id must be text of 1 to ${LIMITS.ID_MAX} characters`);
        }
        const name = checkName(scenario.name);
        if (name.error) errors.push(name.error);
        else if (name.name !== scenario.name) errors.push('Scenario name has spaces at either end');
        errors.push(...checkStates(scenario.ruleStates, 'rule'));
        errors.push(...checkStates(scenario.groupStates, 'group'));
        if (scenario.created !== undefined && typeof scenario.created !== 'string') errors.push('Scenario "created" must be a date string');
        return errors;
    }

    /** Only the stored fields, so nothing else rides along into storage. */
    function storedShape(scenario) {
        return {
            id: scenario.id,
            name: scenario.name,
            ruleStates: { ...scenario.ruleStates },
            groupStates: { ...scenario.groupStates },
            created: typeof scenario.created === 'string' ? scenario.created : new Date().toISOString()
        };
    }

    /**
     * The stored list as it can be used: anything malformed, repeated or past
     * the limit is dropped on the way out, as groups are, so a hand-edited
     * key cannot make applying one depend on a broken entry.
     */
    function normalizeScenarios(list) {
        if (!Array.isArray(list)) return [];
        const seen = new Set();
        const out = [];
        for (const item of list) {
            if (out.length >= LIMITS.SCENARIOS_MAX) break;
            if (validateScenario(item).length || seen.has(item.id)) continue;
            seen.add(item.id);
            out.push(storedShape(item));
        }
        return out;
    }

    /** The active id when it names a stored scenario, else null. */
    function normalizeActive(active, scenarios) {
        return typeof active === 'string' && (scenarios || []).some((s) => s.id === active) ? active : null;
    }

    /** Can `id` be a key of a scenario's states? */
    function isStateId(id) {
        return typeof id === 'string' && !!id && id.length <= LIMITS.STATE_ID_MAX && !CONTROL_CHARS.test(id);
    }

    /**
     * Which rules and groups are switched on now, as a scenario stores it.
     * An id no scenario can hold (an older build's oddity) is left out, so
     * saving never fails on one rule; past STATES_MAX the rest are too.
     */
    function capture(rules, groups) {
        const states = (list) => {
            const out = {};
            let n = 0;
            for (const item of Array.isArray(list) ? list : []) {
                if (n >= LIMITS.STATES_MAX) break;
                if (item && isStateId(item.id) && !hasOwn(out, item.id)) {
                    out[item.id] = item.enabled === true;
                    n++;
                }
            }
            return out;
        };
        return { ruleStates: states(rules), groupStates: states(groups) };
    }

    /**
     * The rules and groups with `scenario`'s states applied. Only those it
     * names change; rules and groups made after it keep their state, and ids
     * it names that no longer exist are ignored. A rule that changes gets
     * `stamp(rule)` merged in (its timestamps — a switch is not an edit).
     * Unchanged entries are returned as they were.
     */
    function applyStates(scenario, rules, groups, stamp) {
        const ruleStates = (scenario && scenario.ruleStates) || {};
        const groupStates = (scenario && scenario.groupStates) || {};
        let changedRules = 0;
        let changedGroups = 0;
        const nextRules = (Array.isArray(rules) ? rules : []).map((rule) => {
            if (!rule || typeof rule.id !== 'string' || !hasOwn(ruleStates, rule.id)) return rule;
            const enabled = ruleStates[rule.id] === true;
            if ((rule.enabled === true) === enabled) return rule;
            changedRules++;
            return { ...rule, enabled, ...(typeof stamp === 'function' ? stamp(rule) : {}) };
        });
        const nextGroups = (Array.isArray(groups) ? groups : []).map((group) => {
            if (!group || typeof group.id !== 'string' || !hasOwn(groupStates, group.id)) return group;
            const enabled = groupStates[group.id] === true;
            if ((group.enabled === true) === enabled) return group;
            changedGroups++;
            return { ...group, enabled };
        });
        return { rules: nextRules, groups: nextGroups, changedRules, changedGroups };
    }

    /**
     * Did any rule or group present both before and after switch on or off?
     * Rules added or deleted do not count: they are not a toggle. Used to
     * clear the active scenario when the user switches something by hand.
     */
    function statesChanged(beforeRules, afterRules, beforeGroups, afterGroups) {
        const flipped = (before, after) => {
            const was = new Map();
            for (const item of Array.isArray(before) ? before : []) {
                if (item && typeof item.id === 'string') was.set(item.id, item.enabled === true);
            }
            return (Array.isArray(after) ? after : []).some((item) => item && typeof item.id === 'string'
                && was.has(item.id) && was.get(item.id) !== (item.enabled === true));
        };
        return flipped(beforeRules, afterRules) || flipped(beforeGroups, afterGroups);
    }

    /** The scenario after `activeId` in list order, wrapping; the first when none is active. */
    function nextScenarioId(scenarios, activeId) {
        const list = Array.isArray(scenarios) ? scenarios : [];
        if (!list.length) return null;
        const at = list.findIndex((s) => s.id === activeId);
        return list[(at + 1) % list.length].id;
    }

    /** `name`, or "name (2)", "name (3)"... — whichever no scenario in `taken` has (case ignored). */
    function uniqueName(name, taken) {
        const names = new Set((taken || []).map((n) => String(n).toLowerCase()));
        if (!names.has(name.toLowerCase())) return name;
        for (let n = 2; ; n++) {
            const suffix = ` (${n})`;
            const candidate = name.slice(0, LIMITS.NAME_MAX - suffix.length).trim() + suffix;
            if (!names.has(candidate.toLowerCase())) return candidate;
        }
    }

    /**
     * An imported scenario's states with its ids carried over to the ids the
     * import stored: `ruleIds` and `groupIds` map an id in the file to the id
     * here. An id with no entry did not arrive (skipped, refused) and is left
     * out; `known` (optional sets of the ids that exist now) leaves out any
     * the maps point at that do not.
     */
    function remapStates(scenario, ruleIds, groupIds, known) {
        const carry = (states, ids, exists) => {
            const out = {};
            if (!isPlainObject(states) || !isPlainObject(ids)) return out;
            for (const [from, enabled] of Object.entries(states)) {
                if (typeof enabled !== 'boolean' || !hasOwn(ids, from)) continue;
                const to = ids[from];
                if (typeof to !== 'string' || !to || (exists && !exists.has(to))) continue;
                out[to] = enabled;
            }
            return out;
        };
        return {
            ruleStates: carry(scenario && scenario.ruleStates, ruleIds, known && known.rules),
            groupStates: carry(scenario && scenario.groupStates, groupIds, known && known.groups)
        };
    }

    const api = {
        LIMITS,
        generateId,
        checkName,
        validateScenario,
        normalizeScenarios,
        normalizeActive,
        capture,
        applyStates,
        statesChanged,
        nextScenarioId,
        uniqueName,
        remapStates
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.SpliceTapScenarios = api;
})(typeof window !== 'undefined' ? window : globalThis);
