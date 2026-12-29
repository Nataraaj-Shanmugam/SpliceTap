/**
 * SpliceTap background: what comes in, packs, backups and what is stored
 * (features 29, 32 and 34).
 *
 * The pages read and write files themselves (manager/files.js); big bodies go
 * from there straight into the body store. What arrives here is small, checked
 * again rule by rule, and stored switched off in one write, after a backup.
 */
import '../src/common.js';
import '../src/matcher.js';
import '../src/rule-schema.js';
import '../src/format.js';
import '../src/from-calls.js';
import '../src/templates.js';
import '../src/rule-review.js';
import '../src/transfer.js';
import { environmentErrors } from './workspace.js';

const { generateId } = globalThis.SpliceTapCommon;
const Transfer = globalThis.SpliceTapTransfer;
const Review = globalThis.SpliceTapRuleReview;

const INDEX = 'spliceTapBackups';        // [{ id, at, why, app, rules, scenarios, size, bodies }], newest first
const ONE = (id) => 'spliceTapBackup_' + id;
const APP = 'spliceTapAppVersion';
const DAILY_ALARM = 'splicetap-daily';
export const BACKUPS_KEPT = 10;
const SHARED = 4096;                     // an answer longer than this is kept once for all backups
const DAY = 24 * 60 * 60 * 1000;
const PARTS = ['scenarios', 'environments', 'packs', 'watches', 'templates', 'runs', 'waiting', 'never', 'live', 'ready'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const OURS = ['$text', '$json', '$own'];

/** `value` with every long text, and every large JSON answer, moved to `put` and named instead. */
export async function deflate(value, put, key) {
    if (typeof value === 'string') return value.length > SHARED ? { $text: await put(value) } : value;
    if (value === null || typeof value !== 'object') return value;
    if (key === 'body' || key === 'patch' || key === 'data') {
        const text = JSON.stringify(value);
        return text.length > SHARED ? { $json: await put(text) } : /^\{"\$(?:text|json|own)"|[[:,]\{"\$(?:text|json|own)"/.test(text) ? { $json: await put(text) } : value;
    }
    if (Array.isArray(value)) {
        const out = [];
        for (const v of value) out.push(await deflate(v, put));
        return out;
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = await deflate(v, put, k);
    // Someone's own { "$text": … } is not one of ours.
    const keys = Object.keys(out);
    return keys.length === 1 && OURS.includes(keys[0]) ? { $own: out } : out;
}

export async function inflate(value, get) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        const out = [];
        for (const v of value) out.push(await inflate(v, get));
        return out;
    }
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$own') {
        const own = {};
        for (const [k, v] of Object.entries(value.$own)) own[k] = await inflate(v, get);
        return own;
    }
    if (keys.length === 1 && (keys[0] === '$text' || keys[0] === '$json')) {
        const text = await get(value[keys[0]]);
        if (text === null) throw new Error('An answer in this backup is missing');
        return keys[0] === '$text' ? text : JSON.parse(text);
    }
    const out = {};
    for (const k of keys) out[k] = await inflate(value[k], get);
    return out;
}

export const libraryMethods = {
    _initLibrary() {
        if (!chrome.alarms || !chrome.alarms.onAlarm) return;
        chrome.alarms.onAlarm.addListener((alarm) => {
            if (alarm.name === DAILY_ALARM) this.ready.then(() => this._dailyBackup());
        });
    },

    /** At every start: a backup when the app is newer than the one that wrote this, and the daily one. */
    async _startLibrary() {
        if (this._loadError) return;
        const version = chrome.runtime.getManifest ? chrome.runtime.getManifest().version : '';
        const { [APP]: before } = await chrome.storage.local.get(APP);
        if (version && before !== version) {
            if (this.rules.length > 0) await this._backup(before ? `Before the update to ${version}` : `At the first start of ${version}`).catch(() => undefined);
            await chrome.storage.local.set({ [APP]: version });
        }
        if (chrome.alarms) chrome.alarms.create(DAILY_ALARM, { delayInMinutes: 60, periodInMinutes: 12 * 60 });
        await this._dailyBackup();
    },

    async _backupIndex() {
        const { [INDEX]: list } = await chrome.storage.local.get(INDEX);
        return Array.isArray(list) ? list : [];
    },

    /** Everything a backup holds. */
    _whole() {
        const out = { rules: this.rules.map((r) => { const c = Object.assign({}, r); delete c.hitCount; return c; }), groups: this.groups };
        for (const part of PARTS) out[part] = this.work[part];
        return out;
    },

    /** One backup now. The last ten are kept. Returns its entry. */
    async _backup(why) {
        const turn = (this._backupTurn || Promise.resolve()).then(() => this._makeBackup(why));
        this._backupTurn = turn.catch(() => undefined);
        return turn;
    },
    async _makeBackup(why) {
        const whole = this._whole();
        const mark = Transfer.contentOf({ all: whole });
        const list = await this._backupIndex();
        // Nothing changed since the last one: that one is this one.
        if (list.length > 0 && list[0].mark === mark) return list[0];
        const bodies = new Set();
        const put = async (text) => {
            const { id } = await this.bodies.put(text);
            bodies.add(id);
            return id;
        };
        const small = await deflate(whole, put);
        for (const id of this._bodiesOf(whole.rules.concat(whole.templates))) bodies.add(id);
        const id = generateId('backup');
        const entry = {
            id, at: Date.now(), why, mark, rules: whole.rules.length, scenarios: whole.scenarios.length, size: JSON.stringify(small).length, bodies: Array.from(bodies),
            recordings: whole.scenarios.map((s) => s.recordingId).filter(Boolean)
        };
        const next = [entry].concat(list).slice(0, BACKUPS_KEPT);
        const gone = list.filter((b) => !next.some((x) => x.id === b.id));
        await chrome.storage.local.set({ [ONE(id)]: small, [INDEX]: next });
        if (gone.length > 0) await chrome.storage.local.remove(gone.map((b) => ONE(b.id)));
        this._sweepSoon();
        return entry;
    },
    async _dailyBackup() {
        if (this._loadError || (this.rules.length === 0 && this.work.scenarios.length === 0)) return;
        const list = await this._backupIndex();
        if (list.length > 0 && Date.now() - list[0].at < DAY) return;
        await this._backup('Daily').catch((error) => console.error('SpliceTap: the daily backup failed:', error));
    },

    // --- The rules cannot be read (feature 35) ------------------------------------------

    /** What can be offered instead of an empty list: { at, rules }, or null. */
    async _lastBackup() {
        const [last] = await this._backupIndex().catch(() => []);
        return last ? { at: last.at, rules: last.rules } : null;
    },
    /** The rules and folders of the last backup, in place of ones that cannot be read. Those are kept aside, as they are. */
    async _rescue() {
        const [last] = await this._backupIndex();
        const { [ONE(last ? last.id : '')]: small } = last ? await chrome.storage.local.get(ONE(last.id)) : {};
        if (!small) return { success: false, error: 'There is no backup' };
        let whole;
        try {
            whole = await inflate({ rules: small.rules, groups: small.groups }, (body) => this.bodies.text(body));
        } catch (error) {
            return { success: false, error: error.message };
        }
        const { rules, groups } = this.storage.storageKeys;
        const damaged = await chrome.storage.local.get([rules, groups]);
        await chrome.storage.local.set({ spliceTapUnreadable: { at: Date.now(), rules: damaged[rules], groups: damaged[groups] }, [rules]: whole.rules || [], [groups]: whole.groups || [] });
        this._loadRetries = 0;
        await this.loadStoredData();
        return this._loadError ? { success: false, error: this._loadError } : { success: true, restored: this.rules.length };
    },

    // --- Bodies in use ---------------------------------------------------------------

    /** Every body anything here names: rules, changes just for now, templates, recordings, checks, backups. */
    async _usedBodies() {
        let forms = {}; // unsaved forms
        await this._updateDrafts((drafts) => { forms = drafts; });
        const used = this._bodiesOf([this.rules, this.work.templates, Object.values(this.work.tabs), Object.values(forms)]);
        for (const backup of await this._backupIndex()) for (const id of backup.bodies || []) used.add(id);
        for (const kind of ['recordings', 'checks']) {
            const rows = await this.bodies.list(kind, (value) => ({ bodies: Array.from(this._bodiesOf(value)) }));
            for (const row of rows) for (const id of row.bodies) used.add(id);
        }
        return used;
    },
    _sweepSoon() {
        if (this._sweepTimer) return;
        this._sweepTimer = setTimeout(async () => {
            this._sweepTimer = null;
            try {
                await this.bodies.sweep(await this._usedBodies());
            } catch (e) { /* tried again after the next change */ }
        }, 90000);
        if (this._sweepTimer && this._sweepTimer.unref) this._sweepTimer.unref();
    },

    /** Take back a whole backup, or some of its rules. */
    async _restore(id, ruleIds) {
        const entry = (await this._backupIndex()).find((b) => b.id === id);
        const { [ONE(id)]: small } = await chrome.storage.local.get(ONE(id));
        if (!entry || !small) return { error: 'That backup no longer exists' };
        let whole;
        try {
            whole = await inflate(small, (body) => this.bodies.text(body));
        } catch (error) {
            return { error: error.message };
        }
        await this._backup('Before a backup was restored');
        if (Array.isArray(ruleIds)) {
            const wanted = new Set(ruleIds);
            const chosen = whole.rules.filter((r) => wanted.has(r.id));
            // What was waiting for approval then waits again.
            const then = isObject(whole.waiting) ? whole.waiting : {};
            for (const key of new Set([].concat(...chosen.map((r) => Review.waitKeys(r))))) if (then[key] !== undefined && this.work.waiting[key] === undefined) this.work.waiting[key] = Date.now();
            await this.work.save(['waiting']);
            const result = await this._changeRules((stored) => {
                const left = stored.map((r) => chosen.find((c) => c.id === r.id) || r);
                return chosen.filter((c) => !stored.some((r) => r.id === c.id)).concat(left);
            });
            return Object.assign(result, { restored: chosen.length });
        }
        for (const part of PARTS) if (whole[part] !== undefined) this.work[part] = whole[part];
        if (!this.work.scenarios.some((s) => s.id === this.work.browser.scenario)) this.work.browser.scenario = null;
        if (!this.work.environments.names.includes(this.work.browser.environment)) this.work.browser.environment = null;
        await this.work.save(PARTS.concat('browser'));
        await this._syncSocketScript();
        // As they were, in the order they were: nothing here is anyone's new input.
        const result = await this.storage.replaceRules(whole.rules, whole.groups);
        if (!result || !result.success) return { error: (result && result.error) || 'The rules could not be written' };
        await this.loadStoredData();
        this._workRev++;
        return { restored: whole.rules.length, dnrWarning: await this._syncThenBroadcast() };
    },

    // --- Coming in -----------------------------------------------------------------------

    /** Code and addresses of these rules that nobody here has approved: they wait. */
    _makeWait(rules, changedValues) {
        const known = new Set([].concat(...this.rules.map((r) => Review.waitKeys(r))).filter((k) => this.work.waiting[k] === undefined));
        let n = 0;
        // An address made of a value that came in is a new address too, also in
        // a rule that was here already.
        const moved = (key) => (changedValues || []).some((name) => key.startsWith('link:') && key.includes(`{{env.${name}}}`.toLowerCase()));
        const mine = changedValues && changedValues.length > 0 ? this.rules : [];
        for (const rule of rules.concat(mine)) {
            for (const key of Review.waitKeys(rule)) {
                if ((known.has(key) && !moved(key)) || this.work.waiting[key] !== undefined) continue;
                this.work.waiting[key] = Date.now();
                n++;
            }
        }
        return n;
    },

    async _forgetRecording(id) {
        await this.bodies.remove('recordings', id);
        for (const s of this.work.scenarios.filter((x) => x.recordingId === id)) this.work.deleteScenario(s.id);
        this._recordings.delete(id);
    }
};

export const LIBRARY_MESSAGES = {
    /** For the export screen: everything but the bodies. */
    async getEverything() {
        return {
            rules: this.rules, groups: this.groups, scenarios: this.work.scenarios, environments: this.work.environments,
            watches: this.work.watches, packs: this.work.packs, waiting: Object.keys(this.work.waiting)
        };
    },

    /**
     * What the person ticked in the review (src/transfer.js, choose()), with
     * environments already merged. A backup first; then one write.
     */
    async takeIn(request) {
        const chosen = isObject(request.chosen) ? request.chosen : null;
        if (!chosen || !Array.isArray(chosen.rules)) return { error: 'There is nothing to take in' };
        const environments = request.environments;
        if (environments) {
            const errors = environmentErrors(environments);
            if (errors.length > 0) return { error: errors.join('. ') };
        }
        // A recording of the same id is here: the same one stays, another gets an id of its own.
        const recordings = [];
        const renamed = new Map();
        for (const recording of request.recordings || []) {
            const here = await this.bodies.load('recordings', recording.id);
            if (!here) { recordings.push(recording); continue; }
            const heart = (r) => JSON.stringify([r.calls, r.sockets || []]);
            if (heart(here) === heart(recording)) continue;
            renamed.set(recording.id, generateId('rec'));
            recordings.push(Object.assign({}, recording, { id: renamed.get(recording.id) }));
        }
        const own = (s) => (s && renamed.has(s.recordingId) ? Object.assign({}, s, { recordingId: renamed.get(s.recordingId) }) : s);
        chosen.scenarios = (chosen.scenarios || []).map(own);
        chosen.replaceScenarios = (chosen.replaceScenarios || []).map(own);
        const backup = await this._backup(`Before "${String(request.label || 'a file').slice(0, 80)}" came in`);
        const before = this.work.environments;
        const changedValues = environments ? environments.values.filter((v) => JSON.stringify(v) !== JSON.stringify(before.values.find((x) => x.name === v.name))).map((v) => v.name) : [];
        const replaced = isObject(chosen.replace) ? chosen.replace : {};
        // Waiting is written before the rules, so no code of theirs has a
        // moment in which it could run. Off, too: but a replaced rule may be on.
        const waits = this._makeWait(chosen.rules.concat(Object.values(replaced)), changedValues);
        await this.work.save(['waiting']);
        const remove = new Set(chosen.remove || []);
        const keep = chosen.keep === true; // its own folders, and on what was on (src/transfer.js, choose())
        const incoming = chosen.rules.map((r) => Object.assign({}, r, { enabled: keep && r.enabled === true }));
        const folder = !keep && isObject(chosen.folder) && incoming.length > 0 ? { id: String(chosen.folder.id), name: String(chosen.folder.name || 'Imported').slice(0, 80), enabled: true } : null;
        const groups = this.groups.slice();
        if (folder && !groups.some((g) => g.id === folder.id)) groups.push(chosen.pack ? Object.assign(folder, { packId: chosen.pack.id }) : folder);
        if (keep) for (const g of chosen.folders || []) if (isObject(g) && !groups.some((x) => x.id === g.id)) groups.push({ id: String(g.id), name: String(g.name).slice(0, 80), enabled: g.enabled !== false });
        const result = await this._changeRules((stored) => {
            const kept = stored.filter((r) => !remove.has(r.id)).map((r) => (replaced[r.id] ? Object.assign({}, replaced[r.id], { id: r.id, enabled: r.enabled, dnrRuleId: r.dnrRuleId }) : r));
            // What comes in switched on must not get ahead of what is on here.
            return keep ? kept.concat(incoming) : incoming.concat(kept);
        }, groups);
        if (!result.success) return result;

        const work = this.work;
        if (environments) work.environments = environments;
        const byId = new Map((chosen.replaceScenarios || []).map((s) => [s.id, s]));
        const gone = new Set(chosen.removeScenarios || []);
        for (const id of gone) work.deleteScenario(id);
        const problems = [];
        for (const scenario of (chosen.scenarios || []).concat(Array.from(byId.values()))) {
            const { error } = work.saveScenario(scenario);
            if (error) problems.push(`${scenario.name}: ${error}`);
        }
        for (const recording of recordings) await this.bodies.save('recordings', recording);
        for (const watch of request.watches || []) if (isObject(watch) && !work.watches.some((w) => w.id === watch.id)) work.watches.push(watch);
        if (isObject(chosen.pack)) {
            const pack = Object.assign({}, chosen.pack, { at: Date.now() });
            const at = work.packs.findIndex((p) => p.id === pack.id);
            if (at === -1) work.packs.push(pack);
            else work.packs[at] = pack;
        }
        await work.save(['environments', 'scenarios', 'watches', 'packs', 'browser']);
        const dnrWarning = await this._workChanged();
        this._sweepSoon();
        return { undo: backup.id, recordings: recordings.map((r) => r.id), added: incoming.length, rejected: result.rejected, problems, waiting: waits, dnrWarning };
    },
    /** Undo what came in: everything as it was just before. */
    async undoTakeIn(request) {
        const result = await this._restore(String(request.undo));
        if (!result.error) for (const id of request.recordings || []) if (!this.work.scenarios.some((s) => s.recordingId === id)) await this._forgetRecording(String(id));
        return result;
    },

    /** This exact code, or this exact address, may be used. */
    async approve(request) {
        for (const key of [].concat(request.keys || request.key || [])) delete this.work.waiting[key];
        await this.work.save(['waiting']);
        return { waiting: Object.keys(this.work.waiting), dnrWarning: await this._workChanged() };
    },

    // --- Packs (feature 29) ---------------------------------------------------------------

    /** Make a pack of things here, or change its name, version or notes. */
    async savePack(request) {
        const p = request.pack;
        if (!isObject(p) || typeof p.name !== 'string' || !p.name.trim()) return { error: 'A pack needs a name' };
        const old = this.work.packs.find((x) => x.id === p.id);
        const pack = Object.assign({ rules: {}, scenarios: {} }, old, {
            id: (old && old.id) || generateId('pack'), name: p.name.trim().slice(0, 100), version: String(p.version || '1').slice(0, 40), notes: String(p.notes || '').slice(0, 5000), at: Date.now()
        });
        if (typeof p.file === 'string') pack.file = p.file.slice(0, 200);
        const ids = Array.isArray(request.rules) ? new Set(request.rules) : null;
        const scenarioIds = new Set(request.scenarios || []);
        if (ids) {
            const result = await this._changeRules((stored) => stored.map((r) => {
                if (ids.has(r.id)) return r.packId === pack.id ? r : Object.assign({}, r, { packId: pack.id });
                if (r.packId !== pack.id) return r;
                const { packId: _packId, ...out } = r;
                return out;
            }));
            if (!result.success) return result;
            for (const s of this.work.scenarios) if (scenarioIds.has(s.id)) s.packId = pack.id; else if (s.packId === pack.id) delete s.packId;
        }
        // What a newer version is compared with is what the file holds: it
        // changes only when a file was written, or edits here would look like the file's.
        if (request.written === true || !old) {
            pack.rules = Object.fromEntries(this.rules.filter((r) => r.packId === pack.id).map((r) => [r.id, Transfer.contentOf(r)]));
            pack.scenarios = Object.fromEntries(this.work.scenarios.filter((s) => s.packId === pack.id).map((s) => [s.id, Transfer.scenarioContent(s)]));
        }
        if (old) this.work.packs[this.work.packs.indexOf(old)] = pack;
        else this.work.packs.push(pack);
        await this.work.save(['packs', 'scenarios']);
        return { pack };
    },
    async deletePack(request) {
        const pack = this.work.packs.find((p) => p.id === request.id);
        if (!pack) return { error: 'That pack no longer exists' };
        const backup = await this._backup(`Before the pack "${pack.name}" was removed`);
        this.work.packs = this.work.packs.filter((p) => p !== pack);
        if (request.rules !== false) {
            const result = await this._changeRules((stored) => stored.filter((r) => r.packId !== pack.id), this.groups.filter((g) => g.packId !== pack.id));
            if (!result.success) return result;
            for (const s of this.work.scenarios.filter((x) => x.packId === pack.id)) this.work.deleteScenario(s.id);
        }
        await this.work.save(['packs', 'scenarios', 'browser']);
        return { undo: backup.id, dnrWarning: await this._workChanged() };
    },

    // --- Backups and room (feature 34) ---------------------------------------------------------

    async listBackups() {
        return { backups: (await this._backupIndex()).map(({ id, at, why, rules, scenarios, size }) => ({ id, at, why, rules, scenarios, size })) };
    },
    async backupNow(request) {
        try {
            const { id, at } = await this._backup(String(request.why || 'By hand').slice(0, 100));
            return { backup: { id, at } };
        } catch (error) {
            return { error: 'There is no room for a backup: ' + (error && error.message) };
        }
    },
    async getBackup(request) {
        const { [ONE(String(request.id))]: small } = await chrome.storage.local.get(ONE(String(request.id)));
        if (!small) return { error: 'That backup no longer exists' };
        return { rules: (small.rules || []).map((r) => ({ id: r.id, name: r.name, type: r.type || 'mock', enabled: r.enabled, here: this.rules.some((x) => x.id === r.id) })) };
    },
    async restoreBackup(request) { return this._restore(String(request.id), request.rules); },
    async deleteBackup(request) {
        const list = await this._backupIndex();
        await chrome.storage.local.set({ [INDEX]: list.filter((b) => b.id !== request.id) });
        await chrome.storage.local.remove(ONE(String(request.id)));
        this._sweepSoon();
        return {};
    },

    /** Each kind of thing stored: how many, how large, how long it stays. */
    async getStorage() {
        const bytes = async (keys) => { try { return await chrome.storage.local.getBytesInUse(keys); } catch (e) { return 0; } };
        const all = Object.keys(await chrome.storage.local.get(null).catch(() => ({})));
        const backups = all.filter((k) => k.startsWith('spliceTapBackup'));
        const rest = all.filter((k) => !backups.includes(k));
        const list = async (kind, shown) => { try { return await this.bodies.list(kind, shown); } catch (e) { return null; } };
        const bodies = await list('bodies');
        const recordings = await list('recordings', (r) => ({ unsaved: r.unsaved === true, name: r.name, answers: r.size || 0 }));
        const checks = await list('checks');
        const pictures = await list('pictures');
        const sum = (rows, field) => (rows || []).reduce((total, r) => total + (r[field || 'size'] || 0), 0);
        const saved = (recordings || []).filter((r) => !r.unsaved);
        const loose = (recordings || []).filter((r) => r.unsaved);
        return {
            damaged: bodies === null,
            kinds: {
                rules: { count: this.rules.length, size: await bytes(rest) },
                files: { count: (bodies || []).length, size: sum(bodies) },
                recordings: { count: saved.length, size: sum(saved) },
                unsaved: { count: loose.length, size: sum(loose) },
                checks: { count: (checks || []).length, size: sum(checks) + sum(pictures) },
                backups: { count: (await this._backupIndex()).length, size: await bytes(backups) }
            }
        };
    },
    /** Delete one kind. Rules and scenarios go with "Delete all SpliceTap data" only. */
    async forget(request) {
        const kind = request.kind;
        if (kind === 'backups') {
            for (const b of await this._backupIndex()) await chrome.storage.local.remove(ONE(b.id));
            await chrome.storage.local.remove(INDEX);
        } else if (kind === 'recordings' || kind === 'unsaved') {
            const rows = await this.bodies.list('recordings', (r) => ({ unsaved: r.unsaved === true }));
            const ids = rows.filter((r) => r.unsaved === (kind === 'unsaved')).map((r) => r.id);
            for (const id of ids) await this._forgetRecording(id);
            await this.work.save(['scenarios', 'browser']);
        } else if (kind === 'checks') {
            for (const store of ['checks', 'pictures']) await this.bodies.remove(store, (await this.bodies.list(store)).map((r) => r.id));
        } else return { error: 'Unknown kind' };
        await this.bodies.sweep(await this._usedBodies());
        return { dnrWarning: await this._workChanged() };
    }
};
