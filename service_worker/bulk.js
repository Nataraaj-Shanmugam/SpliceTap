/**
 * SpliceTap background: many rules in one step (features 2 and 22). One write
 * and one sync however many there are, and one Undo that puts back the rules,
 * their order and their folders exactly.
 */
const { generateId } = globalThis.SpliceTapCommon;
const UNDO_KEPT = 10;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const bulkMethods = {
    /** How it was, for Undo while the message is on screen. */
    _keepUndo() {
        this._undos = this._undos || new Map();
        const id = generateId('undo');
        this._undos.set(id, { rules: this.rules.map((r) => Object.assign({}, r)), groups: this.groups.map((g) => Object.assign({}, g)) });
        while (this._undos.size > UNDO_KEPT) this._undos.delete(this._undos.keys().next().value);
        return id;
    }
};

export const BULK_MESSAGES = {
    /** Several rules at once, at the top of the list: one write (feature 2). */
    async addRules(request) {
        const rules = (Array.isArray(request.rules) ? request.rules : []).map((r) => Object.assign({ enabled: true }, r, { id: r.id || generateId('rule') }));
        for (const rule of rules) {
            const checked = await this.validateRule(rule);
            if (!checked.passed) return { error: `${rule.name || 'A rule'}: ${checked.results.map((r) => r.message).join('; ')}` };
        }
        const ready = [];
        for (const rule of rules) ready.push(await this._moveBigAnswers(rule));
        const result = await this._changeRules((stored) => ready.concat(stored));
        if (!result.success) return { error: result.error };
        if (result.rejected && result.rejected.length > 0) return { error: result.rejected[0].errors.join('; ') };
        return { rules: rules.map((r) => this._ruleById(r.id)).filter(Boolean), dnrWarning: result.dnrWarning };
    },
    async removeRules(request) { return BULK_MESSAGES.editRules.call(this, { ids: request.ids, change: { remove: true } }); },

    /**
     * { ids, change }: enabled, groupId (null: none), remove, copy, or
     * before (a rule's id, or null for the end) to move them there, in order.
     */
    async editRules(request) {
        const ids = new Set(Array.isArray(request.ids) ? request.ids : []);
        const change = isObject(request.change) ? request.change : {};
        if (ids.size === 0) return { error: 'No rule is picked' };
        if (change.remove === true && ids.size > 1) {
            try { await this._backup(`Before ${ids.size} rules were deleted`); } catch (e) { return { error: 'There is no room for the backup that is made first. See Storage.' }; }
        }
        const undo = this._keepUndo();
        const result = await this._changeRules((stored) => {
            const mine = stored.filter((r) => ids.has(r.id));
            if (change.remove === true) return stored.filter((r) => !ids.has(r.id));
            if (change.copy === true) return stored.flatMap((r) => (ids.has(r.id) ? [r, Object.assign(JSON.parse(JSON.stringify(r)), { id: generateId('rule'), name: `${r.name} copy`.slice(0, 200), enabled: false, hitCount: 0, dnrRuleId: undefined, packId: undefined, created: new Date().toISOString() })] : [r]));
            if (change.before !== undefined) {
                const rest = stored.filter((r) => !ids.has(r.id));
                const at = change.before === null ? rest.length : rest.findIndex((r) => r.id === change.before);
                rest.splice(at === -1 ? rest.length : at, 0, ...mine);
                return rest;
            }
            return stored.map((r) => {
                if (!ids.has(r.id)) return r;
                const next = Object.assign({}, r);
                if (typeof change.enabled === 'boolean') next.enabled = change.enabled;
                if (change.groupId === null) delete next.groupId;
                else if (typeof change.groupId === 'string') next.groupId = change.groupId;
                return next;
            });
        });
        if (!result.success) return { error: result.error };
        if (typeof change.enabled === 'boolean') for (const id of ids) await this._startLife(id, change.enabled);
        return { undo, dnrWarning: result.dnrWarning };
    },
    async undoEdit(request) {
        const was = this._undos && this._undos.get(request.undo);
        if (!was) return { error: 'It can no longer be undone here. A backup from before a delete is under Storage.' };
        this._undos.delete(request.undo);
        const result = await this._changeRules(() => was.rules, was.groups);
        return result.success ? { dnrWarning: result.dnrWarning } : { error: result.error };
    }
};
