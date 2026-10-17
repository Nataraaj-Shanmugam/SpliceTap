/**
 * SpliceTap Storage Manager
 * Handles all data persistence with Chrome storage APIs
 * Quota-aware, with all persistence serialized through one mutation chain.
 */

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
            groups: 'spliceTapGroups' // B3-GROUPS: [{ id, name, enabled }]
        };

        // PER-65: edit history. Kept out of storageKeys so loadAll — run on
        // every worker wake — never reads up to HISTORY_MAX_BYTES it does not
        // need. Both are cleared by clearAll (resetAll).
        this.historyKeys = {
            history: 'spliceTapRuleHistory', // { [ruleId]: [{ savedAt, rule }] }, newest first
            deleted: 'spliceTapRuleHistoryDeleted' // { [ruleId]: ms the rule was deleted }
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

        // Storage quota constants
        this.QUOTA_BYTES = chrome.storage.local.QUOTA_BYTES || 10485760; // 10MB default
        this.QUOTA_WARNING_THRESHOLD = 0.8; // Warn at 80%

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
                metrics: result[this.storageKeys.metrics] || {}
            };
        } catch (error) {
            console.error('Failed to load data from storage:', error);
            return this.getDefaults();
        }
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
            // still surfaces a genuine QUOTA_BYTES failure through the catch
            // below, so nothing depends on the pre-check to stay correct.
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
            if (error.message && error.message.includes('QUOTA_BYTES')) {
                return { success: false, error: 'Storage quota exceeded. Please delete some rules or clear old data.' };
            }
            
            return { success: false, error: error.message };
        }
    }

    async getRules() {
        try {
            const result = await chrome.storage.local.get(this.storageKeys.rules);
            return (result[this.storageKeys.rules] || []).map(rule => this.normalizeRule(rule));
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
            const result = await chrome.storage.local.get(this.storageKeys.groups);
            return this.normalizeGroups(result[this.storageKeys.groups]);
        } catch (error) {
            console.error('Failed to get groups:', error);
            return [];
        }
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
                const groups = await this.getGroups();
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
                const groups = await this.getGroups();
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
                const groups = await this.getGroups();
                if (!groups.some((g) => g.id === groupId)) return { success: false, error: 'Group not found' };
                const remainingGroups = groups.filter((g) => g.id !== groupId);
                const stored = await this.getRules();
                const deletedRuleIds = [];
                const rules = [];
                for (const rule of stored) {
                    if (!rule || rule.groupId !== groupId) {
                        rules.push(rule);
                    } else if (deleteRules) {
                        deletedRuleIds.push(rule.id);
                    } else {
                        const ungrouped = { ...rule, lastModified: new Date().toISOString() };
                        delete ungrouped.groupId;
                        rules.push(ungrouped);
                    }
                }
                const result = await this._writeRules(stored, rules, { [this.storageKeys.groups]: remainingGroups });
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
                    const groups = await this.getGroups();
                    if (!groups.some((g) => g.id === groupId)) return { success: false, error: 'Group not found' };
                }
                const rules = await this.getRules();
                const rule = rules.find((r) => r && r.id === ruleId);
                if (!rule) return { success: false, error: 'Rule not found' };
                if (groupId === null) delete rule.groupId;
                else rule.groupId = groupId;
                rule.lastModified = new Date().toISOString();
                const result = await this.saveRules(rules);
                return result.success ? { success: true, rule } : result;
            } catch (error) {
                console.error('Failed to move rule to group:', error);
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
     */
    async replaceRules(rules, groups) {
        return this._serializeMutation(async () => {
            try {
                const extra = Array.isArray(groups) ? { [this.storageKeys.groups]: this.normalizeGroups(groups) } : {};
                const stored = await this.getRules();
                const next = typeof rules === 'function' ? await rules(stored) : rules;
                if (!Array.isArray(next)) return { success: false, error: 'rules array is required' };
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
     */
    async _writeRules(stored, next, extra) {
        return this.saveRules(next, extra);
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
                const rules = await this.getRules();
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
                const rules = await this.getRules();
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
                        lastModified: new Date().toISOString()
                    };
                } else {
                    rules.push({
                        ...rule,
                        // Keep a creation time the caller already has. Undo
                        // re-saves a just-deleted rule "identically" (U-11),
                        // which is an insert here — stamping "now" over it
                        // silently reset the rule's history on every undo.
                        created: rule.created || new Date().toISOString(),
                        lastModified: new Date().toISOString()
                    });
                }

                const result = await this.saveRules(rules);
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
                const rules = await this.getRules();
                const filteredRules = rules.filter(r => r.id !== ruleId);
                return await this.saveRules(filteredRules);
            } catch (error) {
                console.error('Failed to delete rule:', error);
                return { success: false, error: error.message };
            }
        });
    }

    async toggleRule(ruleId, enabled) {
        return this._serializeMutation(async () => {
            try {
                const rules = await this.getRules();
                const rule = rules.find(r => r.id === ruleId);

                if (!rule) {
                    return { success: false, error: 'Rule not found' };
                }

                rule.enabled = enabled;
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
     * Check storage quota and warn if approaching limit
     */
    async checkQuota() {
        try {
            const bytesInUse = await chrome.storage.local.getBytesInUse();
            const percentUsed = bytesInUse / this.QUOTA_BYTES;

            if (percentUsed > this.QUOTA_WARNING_THRESHOLD) {
                console.warn(`Storage quota warning: ${Math.round(percentUsed * 100)}% used (${this.formatBytes(bytesInUse)} / ${this.formatBytes(this.QUOTA_BYTES)})`);
                // CQ-5: this used to prune old backups here. Nothing in the
                // product ever created one — createBackup() had no callers —
                // so it was scanning storage to delete keys that never exist,
                // on a path that runs before every rule save.
            }

            return {
                bytesInUse,
                quota: this.QUOTA_BYTES,
                percentUsed: percentUsed * 100,
                warning: percentUsed > this.QUOTA_WARNING_THRESHOLD
            };
        } catch (error) {
            console.error('Failed to check quota:', error);
            return null;
        }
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