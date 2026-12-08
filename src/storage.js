/**
 * SpliceTap Storage Manager
 * Handles all data persistence with Chrome storage APIs
 * Quota-aware, with all persistence serialized through one mutation chain.
 */

// PER-65: fields that change without the rule being edited.
const HISTORY_IGNORED_FIELDS = ['hitCount', 'testStatus', 'lastModified', 'contentModified', 'created', 'enabled', 'dnrRuleId'];

/**
 * Structural equality for JSON-shaped values: key order ignored, a key
 * holding undefined counts as absent (as after a storage round trip).
 */
function sameJson(a, b) {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((value, i) => sameJson(value, b[i]));
    const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
    const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
    return keysA.length === keysB.length && keysA.every((k) => sameJson(a[k], b[k]));
}

function byteSize(text) {
    return typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : text.length;
}

/**
 * REL-9: the shape of what is stored. Bump it when a stored key changes
 * meaning, and add the step that brings older data forward to MIGRATIONS.
 * 3: groups (B3-GROUPS) and edit history (PER-65) — the first stamped value.
 */
export const SCHEMA_VERSION = 3;

/**
 * P6-10: with the `unlimitedStorage` permission chrome.storage.local has no
 * 10 MB ceiling (chrome.storage.local.QUOTA_BYTES still reports the 10 MB that
 * would apply without it). This is a sanity check, not a limit: a store past
 * it is far beyond what rules and their history normally take — a runaway
 * import, say — so checkQuota logs it. Nothing is refused.
 */
export const LARGE_STORE_WARNING_BYTES = 100 * 1024 * 1024;

/**
 * REL-9: from-version -> async (storage) => void, run in order on load for
 * stored data older than SCHEMA_VERSION. Data from before the stamp has no
 * version; nothing it holds needs rewriting, so it is only stamped.
 */
const MIGRATIONS = {};

export class SpliceTapStorage {
    constructor() {
        this.storageKeys = {
            rules: 'spliceTapRules',
            active: 'spliceTapActive',
            stats: 'spliceTapStats',
            settings: 'spliceTapSettings',
            metrics: 'spliceTapMetrics',
            chaos: 'spliceTapChaos',
            dnrCounter: 'spliceTapDnrCounter', // integer counter, allocates chrome.declarativeNetRequest rule ids
            groups: 'spliceTapGroups', // B3-GROUPS: [{ id, name, enabled }]
            schemaVersion: 'spliceTapSchemaVersion' // REL-9: an integer, SCHEMA_VERSION when written
        };

        // PER-65: edit history. Kept out of storageKeys so loadAll — run on
        // every worker wake — never reads up to HISTORY_MAX_BYTES it does not
        // need. Both are cleared by clearAll (resetAll).
        this.historyKeys = {
            history: 'spliceTapRuleHistory', // { [ruleId]: [{ savedAt, rule }] }, newest first
            deleted: 'spliceTapRuleHistoryDeleted' // { [ruleId]: ms the rule was deleted }
        };

        // P6-9: scenarios (src/scenarios.js). Also outside storageKeys, so
        // loadAll's shape is unchanged; the background reads them once at
        // start-up. Both are cleared by clearAll (resetAll).
        this.scenarioKeys = {
            scenarios: 'spliceTapScenarios', // [{ id, name, ruleStates, groupStates, created }]
            active: 'spliceTapActiveScenario' // id | null: the scenario last applied, until a manual switch
        };

        // CQ-5: `notifications` and `autoBackup` were removed — no runtime code
        // ever read either, and options.js already documents them as dead.
        this.defaultSettings = {
            theme: 'auto',
            debugMode: false,
            shortcuts: {
                toggle: 'Ctrl+Shift+M',
                newRule: 'Ctrl+Shift+N'
            },
            chaosMode: {
                enabled: false,
                failureRate: 0.1
            },
            // F2: log header, query-param and all-request rules seen on the
            // network. Needs the optional webRequest permission as well.
            observeNetworkRules: false,
            // F4: run mock rules' code responses in the page. Off until the
            // user turns it on in Settings.
            allowCodeResponses: false
        };

        this.defaultStats = {
            intercepted: 0,
            rulesCount: 0,
            lastReset: new Date().toISOString(),
            lastUpdated: new Date().toISOString()
        };

        // P6-10: was QUOTA_BYTES (10 MB) with a warning at 80% of it, which
        // the unlimitedStorage permission made wrong: it warned on every save
        // of a store that could keep growing. See LARGE_STORE_WARNING_BYTES.
        this.LARGE_STORE_WARNING_BYTES = LARGE_STORE_WARNING_BYTES;

        // QA-2: saveRule/deleteRule/toggleRule are read-modify-write
        // (getRules -> mutate -> saveRules). Run concurrently — popup and
        // options open at once, or an import racing a toggle — the second read
        // sees the pre-first-write array and its write clobbers the first,
        // silently dropping a rule while both callers are told they succeeded.
        // Reproduced: two concurrent saveRule calls left only one rule stored.
        //
        // Every such operation is funnelled through this promise chain so they
        // execute one at a time. This mirrors allocateDnrIdSerialized() in
        // background.js, which already solved exactly this race for the DNR id
        // counter but was never applied to the rules array itself.
        this._mutationChain = Promise.resolve();
    }

    /**
     * Queue a read-modify-write behind any mutation already in flight.
     * The chain deliberately swallows rejections for the *chain's* purposes
     * (so one failure doesn't wedge every later write) while still returning
     * the real result — success or failure — to this particular caller.
     */
    _serializeMutation(operation) {
        const result = this._mutationChain.then(operation, operation);
        this._mutationChain = result.then(() => undefined, () => undefined);
        return result;
    }

    async loadAll() {
        try {
            const result = await chrome.storage.local.get(Object.values(this.storageKeys));

            return {
                rules: (result[this.storageKeys.rules] || []).map(rule => this.normalizeRule(rule)),
                groups: this.normalizeGroups(result[this.storageKeys.groups]),
                active: result[this.storageKeys.active] !== false,
                stats: { ...this.defaultStats, ...result[this.storageKeys.stats] },
                settings: { ...this.defaultSettings, ...result[this.storageKeys.settings] },
                metrics: result[this.storageKeys.metrics] || {},
                // REL-9: undefined for data written before the version was stamped.
                schemaVersion: Number.isInteger(result[this.storageKeys.schemaVersion]) ? result[this.storageKeys.schemaVersion] : undefined
            };
        } catch (error) {
            // REL-6: booting from defaults here meant zero rules, and the
            // next sync withdrew every network rule Chrome held. The caller
            // keeps what is applied and tries again.
            console.error('Failed to load data from storage:', error);
            throw error;
        }
    }

    /**
     * REL-9: bring stored data written by an older version forward, then
     * stamp it. Resolves { from, to, newer }: `newer` when a later SpliceTap
     * wrote it — this build must not apply or rewrite what it does not
     * understand (for instance a later version's group states).
     */
    async migrate(stored) {
        if (Number.isInteger(stored) && stored > SCHEMA_VERSION) {
            return { from: stored, to: stored, newer: true };
        }
        if (stored === SCHEMA_VERSION) return { from: stored, to: stored, newer: false };
        return this._serializeMutation(async () => {
            for (let v = Number.isInteger(stored) ? stored : 0; v < SCHEMA_VERSION; v++) {
                if (typeof MIGRATIONS[v] === 'function') await MIGRATIONS[v](this);
            }
            await chrome.storage.local.set({ [this.storageKeys.schemaVersion]: SCHEMA_VERSION });
            return { from: Number.isInteger(stored) ? stored : null, to: SCHEMA_VERSION, newer: false };
        });
    }

    getDefaults() {
        return {
            rules: [],
            groups: [],
            active: true,
            stats: { ...this.defaultStats },
            settings: { ...this.defaultSettings },
            metrics: {}
        };
    }

    /**
     * `extra` (B3-GROUPS, PER-65): further keys written in the same set as the
     * rules — the groups, or the edit history — so a change to both lands
     * together or not at all.
     */
    async saveRules(rules, extra) {
        try {
            // PERF-9: this ran getBytesInUse() before every single save — a
            // scan of all extension storage to answer a question that only
            // changes slowly. Throttled to once a minute; the write itself
            // still surfaces a genuine quota failure through the catch below
            // (P6-10: with unlimitedStorage, the disk being full), so nothing
            // depends on the pre-check to stay correct.
            const now = Date.now();
            if (now - (this._lastQuotaCheck || 0) > 60000) {
                this._lastQuotaCheck = now;
                await this.checkQuota();
            }

            await chrome.storage.local.set({
                ...(extra || {}),
                [this.storageKeys.rules]: rules
            });

            await this.updateStats({
                rulesCount: rules.length,
                lastUpdated: new Date().toISOString()
            });

            return { success: true };
        } catch (error) {
            console.error('Failed to save rules:', error);
            
            // Handle quota exceeded error
            // REL-14: Chrome has worded this "QUOTA_BYTES quota exceeded" and,
            // since, "Resource::kQuotaBytes quota exceeded".
            if (error && /quota/i.test(String(error.message || ''))) {
                return { success: false, error: 'Storage quota exceeded. Please delete some rules or clear old data.' };
            }
            
            return { success: false, error: error.message };
        }
    }

    /**
     * REL-6: the stored rules, or a throw when they cannot be read. Every
     * read-modify-write uses this: one failed read used to come back as [],
     * and the change was then written over it — stored [a, b] became [c]
     * while the caller was told it succeeded.
     */
    async readRules() {
        const result = await chrome.storage.local.get(this.storageKeys.rules);
        return (result[this.storageKeys.rules] || []).map(rule => this.normalizeRule(rule));
    }

    /** For display only: [] when the rules cannot be read. Never write what this returns. */
    async getRules() {
        try {
            return await this.readRules();
        } catch (error) {
            console.error('Failed to get rules:', error);
            return [];
        }
    }

    /**
     * B3-GROUPS: the stored groups. Anything not shaped like a group is
     * dropped on the way out, so a hand-edited key cannot make a rule's
     * effectiveness depend on a malformed entry.
     */
    async getGroups() {
        try {
            return await this.readGroups();
        } catch (error) {
            console.error('Failed to get groups:', error);
            return [];
        }
    }

    /** REL-6: as readRules, for the groups. */
    async readGroups() {
        const result = await chrome.storage.local.get(this.storageKeys.groups);
        return this.normalizeGroups(result[this.storageKeys.groups]);
    }

    normalizeGroups(groups) {
        if (!Array.isArray(groups)) return [];
        const seen = new Set();
        const out = [];
        for (const group of groups) {
            if (!group || typeof group !== 'object' || typeof group.id !== 'string' || seen.has(group.id)) continue;
            seen.add(group.id);
            out.push({ ...group, enabled: group.enabled === true });
        }
        return out;
    }

    /**
     * B3-GROUPS: upsert a group (already validated, id already minted).
     * A group arriving without `enabled` keeps the stored value, or starts on.
     */
    async saveGroup(group) {
        return this._serializeMutation(async () => {
            try {
                const groups = await this.readGroups();
                const index = groups.findIndex((g) => g.id === group.id);
                const enabled = typeof group.enabled === 'boolean'
                    ? group.enabled
                    : (index >= 0 ? groups[index].enabled : true);
                const saved = { id: group.id, name: group.name, enabled };
                if (index >= 0) groups[index] = saved;
                else groups.push(saved);
                await chrome.storage.local.set({ [this.storageKeys.groups]: groups });
                return { success: true, group: saved, groups };
            } catch (error) {
                console.error('Failed to save group:', error);
                return { success: false, error: error.message };
            }
        });
    }

    async toggleGroup(groupId, enabled) {
        return this._serializeMutation(async () => {
            try {
                const groups = await this.readGroups();
                const group = groups.find((g) => g.id === groupId);
                if (!group) return { success: false, error: 'Group not found' };
                group.enabled = enabled;
                await chrome.storage.local.set({ [this.storageKeys.groups]: groups });
                return { success: true, group, groups };
            } catch (error) {
                console.error('Failed to toggle group:', error);
                return { success: false, error: error.message };
            }
        });
    }

    /**
     * B3-GROUPS: remove a group. Its rules are ungrouped, or with
     * `deleteRules` deleted — in the same write as the group, so no reader
     * sees the rules of a group that is gone (or the reverse).
     */
    async deleteGroup(groupId, deleteRules) {
        return this._serializeMutation(async () => {
            try {
                const groups = await this.readGroups();
                if (!groups.some((g) => g.id === groupId)) return { success: false, error: 'Group not found' };
                const remainingGroups = groups.filter((g) => g.id !== groupId);
                const stored = await this.readRules();
                const deletedRuleIds = [];
                const rules = [];
                for (const rule of stored) {
                    if (!rule || rule.groupId !== groupId) {
                        rules.push(rule);
                    } else if (deleteRules) {
                        deletedRuleIds.push(rule.id);
                    } else {
                        const ungrouped = { ...rule, contentModified: this._contentTime(rule), lastModified: new Date().toISOString() };
                        delete ungrouped.groupId;
                        rules.push(ungrouped);
                    }
                }
                // Ungrouping is not an edit (PER-65); deleted rules keep
                // their history for the usual 24 hours.
                const result = await this._writeRules(stored, rules, { [this.storageKeys.groups]: remainingGroups }, { recordChanges: false });
                return result.success
                    ? { success: true, deletedRuleIds, groups: remainingGroups }
                    : result;
            } catch (error) {
                console.error('Failed to delete group:', error);
                return { success: false, error: error.message };
            }
        });
    }

    /** B3-GROUPS: move a rule into a group, or out of every group (null). */
    async setRuleGroup(ruleId, groupId) {
        return this._serializeMutation(async () => {
            try {
                if (groupId !== null) {
                    const groups = await this.readGroups();
                    if (!groups.some((g) => g.id === groupId)) return { success: false, error: 'Group not found' };
                }
                const rules = await this.readRules();
                const rule = rules.find((r) => r && r.id === ruleId);
                if (!rule) return { success: false, error: 'Rule not found' };
                if (groupId === null) delete rule.groupId;
                else rule.groupId = groupId;
                rule.contentModified = this._contentTime(rule); // BUG-11: a move is not a content edit
                rule.lastModified = new Date().toISOString();
                const result = await this.saveRules(rules);
                return result.success ? { success: true, rule } : result;
            } catch (error) {
                console.error('Failed to move rule to group:', error);
                return { success: false, error: error.message };
            }
        });
    }

    // ---- P6-9: scenarios ---------------------------------------------------

    /**
     * The stored scenarios and the active one, as stored. Throws when they
     * cannot be read (REL-6), so a write is never made against [] instead of
     * what is there. The caller (the background) checks their shape.
     */
    async readScenarios() {
        const keys = this.scenarioKeys;
        const result = await chrome.storage.local.get([keys.scenarios, keys.active]);
        return {
            scenarios: Array.isArray(result[keys.scenarios]) ? result[keys.scenarios] : [],
            active: typeof result[keys.active] === 'string' ? result[keys.active] : null
        };
    }

    /** As readScenarios, once every write queued before this call is done. */
    async readScenariosAfterWrites() {
        return this._serializeMutation(() => this.readScenarios());
    }

    /**
     * Change the scenarios and the active id together: `change({ scenarios,
     * active })` runs inside the mutation chain, against what is stored, and
     * returns the next `{ scenarios, active }` (written in one set) or
     * `{ error }` (nothing written).
     */
    async updateScenarios(change) {
        return this._serializeMutation(async () => {
            try {
                const next = await change(await this.readScenarios());
                if (!next || next.error) return { success: false, error: (next && next.error) || 'Failed to save scenarios' };
                await chrome.storage.local.set({
                    [this.scenarioKeys.scenarios]: next.scenarios,
                    [this.scenarioKeys.active]: next.active === undefined ? null : next.active
                });
                return { success: true, scenarios: next.scenarios, active: next.active === undefined ? null : next.active, ...(next.result || {}) };
            } catch (error) {
                console.error('Failed to save scenarios:', error);
                return { success: false, error: error.message };
            }
        });
    }

    /**
     * P6-9: switch rules and groups as scenario `id` says and make it the
     * active one — the rules, the groups and the active id in ONE set, so a
     * reader (and the network sync after it) sees all of the scenario or
     * none of it. `plan(scenario, storedRules, storedGroups)` returns
     * `{ rules, groups, ...counts }`; `find(scenarios, id)` picks the
     * scenario from the stored list (checked by the caller's rules). The
     * switch is not an edit (PER-65), so no history is recorded.
     */
    async applyScenario(id, { find, plan }) {
        return this._serializeMutation(async () => {
            try {
                const { scenarios } = await this.readScenarios();
                const scenario = find(scenarios, id);
                if (!scenario) return { success: false, error: 'Scenario not found' };
                const stored = await this.readRules();
                const groups = await this.readGroups();
                const next = plan(scenario, stored, groups);
                const result = await this._writeRules(stored, next.rules, {
                    [this.storageKeys.groups]: next.groups,
                    [this.scenarioKeys.active]: scenario.id
                }, { recordChanges: false });
                if (!result.success) return result;
                const { rules: _rules, groups: _groups, ...counts } = next;
                return { success: true, scenario, ...counts };
            } catch (error) {
                console.error('Failed to apply scenario:', error);
                return { success: false, error: error.message };
            }
        });
    }

    /** P6-9: no scenario is active any more ("Custom"): a rule or group was switched by hand. */
    async clearActiveScenario() {
        return this._serializeMutation(async () => {
            try {
                await chrome.storage.local.set({ [this.scenarioKeys.active]: null });
                return { success: true };
            } catch (error) {
                console.error('Failed to clear the active scenario:', error);
                return { success: false, error: error.message };
            }
        });
    }

    /**
     * Migrate a stored rule to schema v2 shape:
     * defaults `type` to 'mock' and, for mock rules, `response.mode` to
     * 'static' when absent. Non-destructive: returns a new object.
     */
    normalizeRule(rule) {
        if (!rule || typeof rule !== 'object') return rule;

        const normalized = { ...rule, type: rule.type || 'mock' };

        if (normalized.type === 'mock' && normalized.response) {
            normalized.response = {
                ...normalized.response,
                mode: normalized.response.mode || 'static'
            };
            // A rule that arrived without a reason phrase — by import, by the
            // API, or saved before the editors derived one — would otherwise
            // be served with whatever the interceptor defaults to. Derive it
            // from the status code. Only when ABSENT: an explicit '' is a
            // faithful capture of an HTTP/2 response, which has none.
            const templates = typeof globalThis !== 'undefined' && globalThis.SpliceTapTemplates;
            if (normalized.response.statusText === undefined && templates && typeof templates.getStatusText === 'function') {
                normalized.response.statusText = templates.getStatusText(normalized.response.statusCode || 200);
            }
        }

        return normalized;
    }

    /**
     * Allocate the next integer DNR (declarativeNetRequest) rule id.
     * Starts at 1 and persists under a dedicated counter key so ids are
     * never reused across rule lifetimes.
     */
    async allocateDnrId() {
        try {
            const key = this.storageKeys.dnrCounter;
            const result = await chrome.storage.local.get(key);
            const next = (result[key] || 0) + 1;
            await chrome.storage.local.set({ [key]: next });
            return next;
        } catch (error) {
            console.error('Failed to allocate DNR id:', error);
            throw error;
        }
    }

    /**
     * Whole-array replacement (bulk import, clear-all), queued behind any
     * in-flight single-rule mutation.
     *
     * This is a separate entry point rather than serialization inside
     * saveRules() because saveRule/deleteRule/toggleRule call saveRules() from
     * *within* the chain — serializing it there would make them await a lock
     * they already hold, and deadlock.
     *
     * Note this closes the storage-level race only. Import still merges in the
     * popup (getRules -> combine -> setRules), so a rule created between those
     * two steps can still be missed; fixing that needs the merge to move into
     * the background, which is a larger change than a launch fix.
     *
     * PER-27: `rules` may instead be a function, called with the stored rules
     * from inside the chain and returning the array to write. setRules decides
     * per rule against the stored copy, so that copy must be the one this
     * write replaces, not one a concurrent mutation has since changed.
     *
     * B3-GROUPS: `groups`, when an array, replaces the stored groups in the
     * same write (import in replace mode; a merge import sends the union).
     * It may instead be a function, called with the stored groups from inside
     * the chain (after `rules`), so a write can add a group to the groups as
     * they are, not as a caller last read them (P6-2's addRules).
     */
    async replaceRules(rules, groups) {
        return this._serializeMutation(async () => {
            try {
                const stored = await this.readRules();
                const next = typeof rules === 'function' ? await rules(stored) : rules;
                if (!Array.isArray(next)) return { success: false, error: 'rules array is required' };
                const nextGroups = typeof groups === 'function' ? await groups(await this.readGroups()) : groups;
                const extra = Array.isArray(nextGroups) ? { [this.storageKeys.groups]: this.normalizeGroups(nextGroups) } : {};
                return await this._writeRules(stored, next, extra);
            } catch (error) {
                console.error('Failed to replace rules:', error);
                return { success: false, error: error.message };
            }
        });
    }

    /**
     * Write `next` over `stored` (both inside the mutation chain), with any
     * `extra` keys in the same set.
     *
     * PER-65: the edit history rides the same write. A stored rule that
     * `next` really changes (see _isHistoryChange) has its previous copy
     * pushed; a rule `next` leaves out starts its 24-hour grace, and one
     * that comes back (Undo) ends it. `recordChanges: false` is for writes
     * that are not edits of a rule's content (a group being deleted).
     */
    async _writeRules(stored, next, extra, { recordChanges = true } = {}) {
        const storedById = new Map();
        for (const rule of stored || []) {
            if (rule && typeof rule.id === 'string' && !storedById.has(rule.id)) storedById.set(rule.id, rule);
        }
        const nextIds = new Set();
        const pushes = [];
        const inserted = [];
        for (const rule of next) {
            if (!rule || typeof rule.id !== 'string') continue;
            nextIds.add(rule.id);
            const previous = storedById.get(rule.id);
            if (!previous) inserted.push(rule.id);
            else if (recordChanges && previous !== rule && this._isHistoryChange(previous, rule)) pushes.push(previous);
        }
        const removed = [...storedById.keys()].filter((id) => !nextIds.has(id));
        if (pushes.length === 0 && removed.length === 0 && inserted.length === 0) return this.saveRules(next, extra);

        const { history, deleted } = await this._readHistory();
        const now = Date.now();
        let changed = this._pruneHistory(history, deleted, now, nextIds);
        for (const id of inserted) {
            if (Object.prototype.hasOwnProperty.call(deleted, id)) {
                delete deleted[id];
                changed = true;
            }
        }
        for (const id of removed) {
            if (history[id] && !Object.prototype.hasOwnProperty.call(deleted, id)) {
                deleted[id] = now;
                changed = true;
            }
        }
        for (const previous of pushes) {
            this._pushVersion(history, previous, now);
            changed = true;
        }
        if (!changed) return this.saveRules(next, extra);
        this._trimHistory(history);
        return this.saveRules(next, {
            ...(extra || {}),
            [this.historyKeys.history]: history,
            [this.historyKeys.deleted]: deleted
        });
    }

    // ---- PER-65: edit history ---------------------------------------------

    _historyLimits() {
        const limits = (globalThis.SpliceTapCommon && globalThis.SpliceTapCommon.LIMITS) || {};
        return {
            perRule: limits.HISTORY_PER_RULE || 5,
            maxBytes: limits.HISTORY_BYTES_MAX || 512000,
            deletedTtlMs: 24 * 60 * 60 * 1000
        };
    }

    /**
     * BUG-11: when a rule's content was last saved. `lastModified` also moves
     * on an on/off switch or group move, so a version's "saved at" took that
     * time instead. A rule stored before contentModified existed falls back to
     * lastModified, then created; callers that do not edit content write the
     * result back so the time stops following lastModified from then on.
     */
    _contentTime(rule) {
        return (rule && (rule.contentModified || rule.lastModified || rule.created)) || new Date().toISOString();
    }

    /** BUG-11: the contentModified for `next` replacing `previous`: now if its content changed, else the old time. */
    _contentTimeFor(previous, next) {
        return this._isHistoryChange(previous, next) ? new Date().toISOString() : this._contentTime(previous);
    }

    /**
     * PER-65: does `next` change what `previous` does? Runtime-only fields
     * (hit count, test status, timestamps, the DNR id) never count, and
     * neither does `enabled` — an on/off switch alone is not an edit.
     */
    _isHistoryChange(previous, next) {
        return !sameJson(this._historyComparable(previous), this._historyComparable(next));
    }

    _historyComparable(rule) {
        const copy = { ...this.normalizeRule(rule) };
        for (const field of HISTORY_IGNORED_FIELDS) delete copy[field];
        return copy;
    }

    async _readHistory() {
        const keys = [this.historyKeys.history, this.historyKeys.deleted];
        const result = await chrome.storage.local.get(keys);
        const rawHistory = result[this.historyKeys.history];
        const rawDeleted = result[this.historyKeys.deleted];
        const history = {};
        if (rawHistory && typeof rawHistory === 'object' && !Array.isArray(rawHistory)) {
            for (const [id, list] of Object.entries(rawHistory)) {
                if (!Array.isArray(list)) continue;
                const versions = list.filter((v) => v && typeof v.savedAt === 'string' && v.rule && typeof v.rule === 'object');
                if (versions.length) history[id] = versions;
            }
        }
        const deleted = {};
        if (rawDeleted && typeof rawDeleted === 'object' && !Array.isArray(rawDeleted)) {
            for (const [id, at] of Object.entries(rawDeleted)) {
                if (typeof at === 'number' && Number.isFinite(at)) deleted[id] = at;
            }
        }
        return { history, deleted };
    }

    /**
     * Drop the history of rules deleted more than 24 hours ago. When the
     * full rule list is known (`liveIds`), history for a rule that is not
     * in it and was never marked deleted starts its grace now. Returns
     * whether anything changed.
     */
    _pruneHistory(history, deleted, now, liveIds) {
        const { deletedTtlMs } = this._historyLimits();
        let changed = false;
        for (const [id, at] of Object.entries(deleted)) {
            if (now - at >= deletedTtlMs || !history[id] || (liveIds && liveIds.has(id))) {
                if (now - at >= deletedTtlMs) delete history[id];
                delete deleted[id];
                changed = true;
            }
        }
        if (liveIds) {
            for (const id of Object.keys(history)) {
                if (!liveIds.has(id) && !Object.prototype.hasOwnProperty.call(deleted, id)) {
                    deleted[id] = now;
                    changed = true;
                }
            }
        }
        return changed;
    }

    /**
     * Push the copy a write is replacing, newest first. savedAt is when that
     * copy's content was saved (BUG-11: contentModified, which an on/off
     * switch or group move does not touch; lastModified, then created, for a
     * rule stored before it existed), kept unique within the rule's list
     * since it is how restoreRuleVersion names a version.
     */
    _pushVersion(history, previous, now) {
        const list = history[previous.id] || [];
        let at = Date.parse(previous.contentModified || previous.lastModified || previous.created || '');
        if (!Number.isFinite(at)) at = now;
        while (list.some((v) => v.savedAt === new Date(at).toISOString())) at += 1;
        const rule = { ...previous };
        delete rule.hitCount;
        delete rule.testStatus;
        history[previous.id] = [{ savedAt: new Date(at).toISOString(), rule }, ...list].slice(0, this._historyLimits().perRule);
    }

    /** About HISTORY_BYTES_MAX in all: the oldest versions go first. */
    _trimHistory(history) {
        const { maxBytes } = this._historyLimits();
        let total = byteSize(JSON.stringify(history));
        if (total <= maxBytes) return;
        const all = [];
        for (const [id, list] of Object.entries(history)) {
            for (const version of list) all.push({ id, version, size: byteSize(JSON.stringify(version)) + 1 });
        }
        all.sort((a, b) => Date.parse(a.version.savedAt) - Date.parse(b.version.savedAt));
        for (const item of all) {
            if (total <= maxBytes) break;
            const list = history[item.id];
            list.splice(list.indexOf(item.version), 1);
            total -= item.size;
            if (list.length === 0) {
                delete history[item.id];
                total -= byteSize(JSON.stringify(item.id)) + 3;
            }
        }
    }

    /**
     * PER-65: a rule's kept versions, newest first: [{ savedAt, rule }].
     * Queued on the mutation chain so it sees every write already asked for.
     */
    async getRuleHistory(ruleId) {
        return this._serializeMutation(async () => {
            try {
                const { history, deleted } = await this._readHistory();
                this._pruneHistory(history, deleted, Date.now());
                return (history[ruleId] || []).map((v) => ({ savedAt: v.savedAt, rule: { ...v.rule } }));
            } catch (error) {
                console.error('Failed to read rule history:', error);
                return [];
            }
        });
    }

    /**
     * Upsert a rule by id. Returns a uniform { success, rule?, error? } — the
     * old contract returned the bare rule on success and a result object on
     * failure, which is exactly why background.js's `savedRule` could hold an
     * error object while the handler still answered success:true (QA-1).
     */
    /**
     * Write rules' hit counts — and nothing else about them — onto whatever is
     * stored, inside the mutation chain.
     *
     * `countsFor` is called when the write actually runs, so it reports the
     * in-memory counts at that moment rather than when the flush was queued.
     * Only rules already stored are touched: a count can never add, drop or
     * revert a rule, unlike writing the caller's whole rules array (see the
     * background's _persistVolatile).
     */
    async mergeHitCounts(countsFor) {
        return this._serializeMutation(async () => {
            try {
                const counts = (typeof countsFor === 'function' ? countsFor() : countsFor) || {};
                const rules = await this.readRules();
                let changed = false;
                for (const rule of rules) {
                    if (!rule || !Object.prototype.hasOwnProperty.call(counts, rule.id)) continue;
                    const held = counts[rule.id];
                    if (typeof held === 'number' && held !== rule.hitCount) {
                        rule.hitCount = held;
                        changed = true;
                    }
                }
                return changed ? await this.saveRules(rules) : { success: true };
            } catch (error) {
                console.error('Failed to save hit counts:', error);
                return { success: false, error: error.message };
            }
        });
    }

    async saveRule(rule) {
        return this._serializeMutation(async () => {
            try {
                const rules = await this.readRules();
                const stored = rules.slice(); // PER-65: what this write replaces
                const existingIndex = rules.findIndex(r => r.id === rule.id);

                if (existingIndex >= 0) {
                    rules[existingIndex] = {
                        ...rule,
                        // Carry the original creation timestamp forward. An
                        // update arrives as whatever fields the caller built,
                        // and a caller rebuilding a rule from form inputs has
                        // no reason to know about `created` — spreading the
                        // incoming rule alone silently dropped it. Callers had
                        // each been compensating separately (see overlay.js's
                        // `editingRule.created ||` fallback); the invariant
                        // belongs here, once, where the previous value is known.
                        created: rules[existingIndex].created || rule.created,
                        lastModified: new Date().toISOString(),
                        // BUG-11: when the content was last saved
                        contentModified: this._contentTimeFor(rules[existingIndex], rule)
                    };
                } else {
                    rules.push({
                        ...rule,
                        // Keep a creation time the caller already has. Undo
                        // re-saves a just-deleted rule "identically" (U-11),
                        // which is an insert here — stamping "now" over it
                        // silently reset the rule's history on every undo.
                        created: rule.created || new Date().toISOString(),
                        lastModified: new Date().toISOString(),
                        contentModified: new Date().toISOString() // BUG-11
                    });
                }

                const result = await this._writeRules(stored, rules);
                return result.success
                    ? { success: true, rule }
                    : { success: false, error: result.error };
            } catch (error) {
                console.error('Failed to save rule:', error);
                return { success: false, error: error.message };
            }
        });
    }

    async deleteRule(ruleId) {
        return this._serializeMutation(async () => {
            try {
                const rules = await this.readRules();
                const filteredRules = rules.filter(r => r.id !== ruleId);
                // PER-65: its history is kept 24 hours, so Undo still has it.
                return await this._writeRules(rules, filteredRules);
            } catch (error) {
                console.error('Failed to delete rule:', error);
                return { success: false, error: error.message };
            }
        });
    }

    async toggleRule(ruleId, enabled) {
        return this._serializeMutation(async () => {
            try {
                const rules = await this.readRules();
                const rule = rules.find(r => r.id === ruleId);

                if (!rule) {
                    return { success: false, error: 'Rule not found' };
                }

                rule.enabled = enabled;
                rule.contentModified = this._contentTime(rule); // BUG-11: a switch is not a content edit
                rule.lastModified = new Date().toISOString();

                return await this.saveRules(rules);
            } catch (error) {
                console.error('Failed to toggle rule:', error);
                return { success: false, error: error.message };
            }
        });
    }

    async saveActiveState(active) {
        try {
            await chrome.storage.local.set({
                [this.storageKeys.active]: active
            });
            return { success: true };
        } catch (error) {
            console.error('Failed to save active state:', error);
            return { success: false, error: error.message };
        }
    }

    async getActiveState() {
        try {
            const result = await chrome.storage.local.get(this.storageKeys.active);
            return result[this.storageKeys.active] !== false;
        } catch (error) {
            console.error('Failed to get active state:', error);
            return true;
        }
    }

    async updateStats(updates) {
        try {
            const currentStats = await this.getStats();
            const newStats = {
                ...currentStats,
                ...updates,
                lastUpdated: new Date().toISOString()
            };

            await chrome.storage.local.set({
                [this.storageKeys.stats]: newStats
            });

            return { success: true, stats: newStats };
        } catch (error) {
            console.error('Failed to update stats:', error);
            return { success: false, error: error.message };
        }
    }

    /**
     * P-14: write a full, already-authoritative stats object directly,
     * skipping the get-then-merge that updateStats() does. Used by
     * background.js's throttled persistence, which already holds the
     * complete current stats in memory — re-reading storage first is pure
     * waste there (an extra storage.get on the hot throttled-flush path).
     */
    async setStatsDirect(stats) {
        try {
            const newStats = { ...stats, lastUpdated: new Date().toISOString() };
            await chrome.storage.local.set({ [this.storageKeys.stats]: newStats });
            return { success: true, stats: newStats };
        } catch (error) {
            console.error('Failed to set stats:', error);
            return { success: false, error: error.message };
        }
    }

    async getStats() {
        try {
            const result = await chrome.storage.local.get(this.storageKeys.stats);
            return { ...this.defaultStats, ...result[this.storageKeys.stats] };
        } catch (error) {
            console.error('Failed to get stats:', error);
            return { ...this.defaultStats };
        }
    }

    async saveSettings(settings) {
        try {
            const newSettings = { ...this.defaultSettings, ...settings };
            await chrome.storage.local.set({
                [this.storageKeys.settings]: newSettings
            });
            return { success: true, settings: newSettings };
        } catch (error) {
            console.error('Failed to save settings:', error);
            return { success: false, error: error.message };
        }
    }

    async getSettings() {
        try {
            const result = await chrome.storage.local.get(this.storageKeys.settings);
            return { ...this.defaultSettings, ...result[this.storageKeys.settings] };
        } catch (error) {
            console.error('Failed to get settings:', error);
            return { ...this.defaultSettings };
        }
    }

    /**
     * P6-10: log when the store is past LARGE_STORE_WARNING_BYTES (100 MB).
     * There is no quota to approach any more (unlimitedStorage); `percentUsed`
     * is of that sanity line, not of a limit.
     */
    async checkQuota() {
        try {
            const bytesInUse = await chrome.storage.local.getBytesInUse();
            const limit = this.LARGE_STORE_WARNING_BYTES;
            const warning = bytesInUse > limit;

            if (warning) {
                console.warn(`SpliceTap stores ${this.formatBytes(bytesInUse)}, more than the ${this.formatBytes(limit)} it expects; delete rules or their history you no longer need.`);
                // CQ-5: this used to prune old backups here. Nothing in the
                // product ever created one — createBackup() had no callers —
                // so it was scanning storage to delete keys that never exist,
                // on a path that runs before every rule save.
            }

            return {
                bytesInUse,
                limit,
                percentUsed: (bytesInUse / limit) * 100,
                warning
            };
        } catch (error) {
            console.error('Failed to check quota:', error);
            return null;
        }
    }

    /**
     * P6-10: what the usage meter shows — bytes in chrome.storage.local, in
     * all and for the rules and their edit history; `other` is the rest
     * (settings, groups, scenarios, stats, the DNR counter...).
     */
    async getUsage() {
        const local = chrome.storage.local;
        const [total, rules, history] = await Promise.all([
            local.getBytesInUse(null),
            local.getBytesInUse([this.storageKeys.rules]),
            local.getBytesInUse(Object.values(this.historyKeys))
        ]);
        return { total, rules, history, other: Math.max(0, total - rules - history) };
    }

    async clearAll() {
        try {
            await chrome.storage.local.clear();
            return { success: true };
        } catch (error) {
            console.error('Failed to clear all data:', error);
            return { success: false, error: error.message };
        }
    }


    /**
     * Format bytes to human readable size
     */
    formatBytes(bytes) {
        if (bytes === 0) return '0 Bytes';
        const k = 1024;
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }
}

// Also expose as global for non-module contexts (popup, options page)
if (typeof window !== 'undefined') {
    window.SpliceTapStorage = SpliceTapStorage;
}