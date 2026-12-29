/**
 * SpliceTap background: recordings (feature 4).
 *
 * A tab's relay sends each finished call (`recordCall`). They are kept in the
 * body store as a draft, marked `unsaved`, so a sleeping worker loses at most
 * the last half second. Naming it keeps it; an unsaved one goes when Chrome
 * closes. What is stored for a call is an answer in the rules' own form
 * (`response`, `raw: true`), so playback is the ordinary answering code.
 */
import '../src/common.js';
import '../src/mask.js';
import { fromBase64 } from '../src/body-store.js';

const { generateId } = globalThis.SpliceTapCommon;
const Mask = globalThis.SpliceTapMask;

export const RECORD_LIMITS = { CALLS: 500, BYTES: 50 * 1024 * 1024, ANSWER: 5 * 1024 * 1024 };
const INLINE = 4096;
const PIECES = 2000;
const ANSWER_DROPPED = /^(?:content-encoding|content-length|transfer-encoding|connection|set-cookie2?|x-splicetap(?:-rule)?)$/i;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTab = (id) => Number.isInteger(id) && id >= 0;
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const number = (v) => (Number.isFinite(v) ? v : 0);

/** The lines of a script from what was seen, each with its wait. */
export function scriptOf(kind, items) {
    const list = (Array.isArray(items) ? items : []).filter(isObject).slice(0, PIECES);
    const out = [];
    const answered = new Set();
    let last = null;
    let asked = null; // what the page sent since the server last spoke
    for (const item of list) {
        const at = number(item.at);
        if (item.open === true) {
            last = at;
            continue;
        }
        if (typeof item.data !== 'string') continue;
        if (item.dir === 'out') {
            asked = { text: item.data, at };
            continue;
        }
        if (kind === 'eventsource') {
            const line = { wait: last === null ? 0 : Math.max(0, at - last), data: item.data };
            if (typeof item.event === 'string') line.event = item.event;
            if (typeof item.eventId === 'string') line.id = item.eventId;
            out.push(line);
        } else if (asked && !answered.has(asked.text)) {
            // "When the page sends X, answer Y": the same words get it again.
            answered.add(asked.text);
            out.push({ when: asked.text, wait: Math.max(0, at - asked.at), send: item.data });
            asked = null;
        } else if (!asked) out.push({ wait: last === null ? 0 : Math.max(0, at - last), send: item.data });
        last = at;
    }
    return out;
}

export const recorderMethods = {
    /** The recording under way in a tab, loaded again after the worker slept. */
    async _draftOf(tabId) {
        const tab = this.work.tab(tabId);
        if (!tab || !tab.record) return null;
        const drafts = this._drafts || (this._drafts = new Map());
        const id = tab.record.id;
        if (!drafts.has(id)) {
            const load = this.bodies.load('recordings', id).catch(() => null)
                .then((found) => found || { id, name: '', unsaved: true, at: tab.record.at, url: tab.record.url || '', calls: [], sockets: [], size: 0 });
            drafts.set(id, load);
        }
        return drafts.get(id);
    },

    _saveDraftSoon(draft) {
        const timers = this._draftTimers || (this._draftTimers = new Map());
        if (timers.has(draft.id)) return;
        const timer = setTimeout(() => { timers.delete(draft.id); this._saveDraft(draft); }, 500);
        if (timer && timer.unref) timer.unref();
        timers.set(draft.id, timer);
    },
    async _saveDraft(draft) {
        const timers = this._draftTimers;
        if (timers && timers.has(draft.id)) {
            clearTimeout(timers.get(draft.id));
            timers.delete(draft.id);
        }
        try {
            await this.bodies.save('recordings', draft);
            return true;
        } catch (error) {
            console.error('SpliceTap: a recording could not be stored:', error);
            return false;
        }
    },

    /** From a tab's relay: one finished call. Every field is checked here. */
    async _recordCall(tabId, request) {
        const tab = this.work.tab(tabId);
        if (!tab || !tab.record || request.id !== tab.record.id || !isObject(request.call)) return { success: false };
        const draft = await this._draftOf(tabId);
        // One after another: two calls that finish together must not lose one.
        const turn = (draft && this._recordTurn || Promise.resolve()).then(() => this._keepCall(tab, tabId, draft, request.call));
        this._recordTurn = turn.catch(() => undefined);
        return turn;
    },

    async _keepCall(tab, tabId, draft, raw) {
        if (!tab.record) return { success: false };
        let call = raw;
        if (tab.record.mask) {
            const masker = (this._maskers || (this._maskers = new Map())).get(draft.id) || Mask.createMasker(this._maskOptions ? this._maskOptions() : {});
            this._maskers.set(draft.id, masker);
            call = Mask.maskCall(masker, raw);
        }
        const url = text(call.url, 65536);
        if (!url) return { success: false };
        const at = number(call.at);
        if (call.kind === 'socket') {
            // Sent again as it grows: the longest one counts.
            const socket = { key: text(call.key, 100), at, url, items: scriptOf('socket', call.items) };
            draft.sockets = (draft.sockets || []).filter((s) => s.key !== socket.key).concat(socket).slice(-50);
            draft.sockets.sort((a, b) => a.at - b.at);
            this._saveDraftSoon(draft);
            return { success: true };
        }
        const body = typeof call.requestBody === 'string' ? call.requestBody.slice(0, RECORD_LIMITS.ANSWER) : undefined;
        const headers = {};
        for (const [name, value] of Object.entries(isObject(call.headers) ? call.headers : {}).slice(0, 200)) {
            if (typeof value === 'string' && !ANSWER_DROPPED.test(name)) headers[name.slice(0, 256)] = value.slice(0, 16384);
        }
        const kept = {
            key: text(call.key, 100), at, ms: number(call.ms), kind: call.kind === 'xhr' ? 'xhr' : call.kind === 'eventsource' ? 'eventsource' : 'fetch',
            method: text(call.method, 32).toUpperCase() || 'GET', url, status: Number.isInteger(call.status) ? call.status : 0, headers
        };
        if (body !== undefined) kept.requestBody = body;
        const made = await this._answerOf(kept, call);
        kept.response = made.response;
        if (made.note) kept.note = made.note;
        kept.size = made.size;
        const before = draft.calls.findIndex((c) => c.key !== '' && c.key === kept.key);
        if (before !== -1) {
            draft.size -= draft.calls[before].size;
            draft.calls.splice(before, 1);
        }
        draft.calls.push(kept);
        // As the page made them: the k-th call gets the k-th answer.
        draft.calls.sort((a, b) => a.at - b.at);
        draft.size += made.size + (body ? body.length : 0);
        tab.record.calls = draft.calls.length;
        tab.record.size = draft.size;
        this._saveDraftSoon(draft);
        this._saveTabsSoon();
        if (draft.calls.length >= RECORD_LIMITS.CALLS || draft.size >= RECORD_LIMITS.BYTES) {
            draft.full = draft.calls.length >= RECORD_LIMITS.CALLS ? `Stopped at ${RECORD_LIMITS.CALLS} calls` : 'Stopped at 50 MB';
            await this._stopRecording(tabId);
        }
        return { success: true };
    },

    /** What to answer with next time: { response, size, note }. */
    async _answerOf(call, raw) {
        const base = { mode: 'static', raw: true, statusCode: call.status, statusText: text(raw.statusText, 256), headers: call.headers, delay: 0 };
        if (raw.failed) {
            if (raw.failed === 'The page gave up') return { response: null, size: 0, note: 'The page gave up on this call' };
            return { response: { mode: 'static', raw: true, fault: { kind: 'offline' } }, size: 0 };
        }
        if (call.kind === 'eventsource') {
            const items = scriptOf('eventsource', raw.items);
            const size = items.reduce((sum, i) => sum + i.data.length, 0);
            return { response: Object.assign(base, { statusCode: 200, stream: { kind: 'sse', items: items.length > 0 ? items : [{ wait: 0, data: '' }], end: 'open' } }), size };
        }
        if (call.status < 200 || call.status > 599) return { response: null, size: 0, note: 'Its answer cannot be read by a page' };
        if (Array.isArray(raw.pieces)) {
            const items = raw.pieces.filter(isObject).slice(0, PIECES).map((p) => ({ wait: Math.max(0, Math.round(number(p.wait))), data: text(p.text, RECORD_LIMITS.ANSWER) }));
            const size = items.reduce((sum, i) => sum + i.data.length, 0);
            if (items.length > 0) return { response: Object.assign(base, { stream: { kind: 'text', items, end: raw.broke ? 'break' : 'close' } }), size };
        }
        if (raw.more) return { response: null, size: 0, note: 'Its answer is larger than 5 MB' };
        if (typeof raw.text === 'string') {
            if (raw.text.length > RECORD_LIMITS.ANSWER) return { response: null, size: 0, note: 'Its answer is larger than 5 MB' };
            if (raw.text.length <= INLINE) return { response: Object.assign(base, { body: raw.text }), size: raw.text.length };
            const { id, size } = await this.bodies.put(raw.text);
            return { response: Object.assign(base, { file: { id, size, name: 'answer', text: true } }), size };
        }
        if (typeof raw.bytes === 'string') {
            const bytes = fromBase64(raw.bytes);
            if (bytes.length > RECORD_LIMITS.ANSWER) return { response: null, size: 0, note: 'Its answer is larger than 5 MB' };
            const { id, size } = await this.bodies.put(bytes);
            const type = Object.entries(call.headers).find(([name]) => name.toLowerCase() === 'content-type');
            return { response: Object.assign(base, { file: { id, size, name: 'answer', type: type ? type[1] : 'application/octet-stream' } }), size };
        }
        return { response: null, size: 0, note: 'Its answer could not be read' };
    },

    async _stopRecording(tabId) {
        const tab = this.work.tab(tabId);
        if (!tab || !tab.record) return null;
        const draft = await this._draftOf(tabId);
        delete tab.record;
        await this._saveDraft(draft);
        await this._tabChanged(tabId);
        return draft;
    },

    /** Recordings nobody named, from before Chrome was closed. */
    async _dropUnsaved() {
        try {
            const rows = await this.bodies.list('recordings', (r) => ({ unsaved: r.unsaved === true }));
            const gone = rows.filter((r) => r.unsaved).map((r) => r.id);
            if (gone.length > 0) await this.bodies.remove('recordings', gone);
        } catch (e) { /* the store says so when it is used */ }
    },

    /** Prepared copies are read again after a change. */
    async _recordingChanged(id) {
        this._recordings.delete(id);
        return this._workChanged();
    }
};

const brief = (r) => ({
    name: r.name, unsaved: r.unsaved === true, url: r.url, calls: r.calls.length, answers: r.calls.filter((c) => c.response).length,
    sockets: (r.sockets || []).length, size: r.size || 0, full: r.full, ignore: r.ignore || []
});

export const RECORDER_MESSAGES = {
    async startRecording(request) {
        if (!isTab(request.tabId)) return { error: 'Which tab?' };
        const tab = this.work.tab(request.tabId, true);
        if (tab.record) return { error: 'This tab is being recorded already' };
        const other = Object.values(this.work.tabs).find((t) => t.record);
        if (other) return { error: 'Another tab is being recorded. Stop that one first.' };
        let url = '';
        try { url = (await chrome.tabs.get(request.tabId)).url || ''; } catch (e) { /* unknown */ }
        tab.record = { id: generateId('rec'), at: Date.now(), url, calls: 0, size: 0 };
        if (request.mask === true) tab.record.mask = true;
        const draft = await this._draftOf(request.tabId);
        if (!(await this._saveDraft(draft))) {
            delete tab.record;
            return { error: 'There is no room to keep a recording. See Storage.' };
        }
        const dnrWarning = await this._tabChanged(request.tabId);
        // From its first call on: a reload, unless only the rest is wanted.
        if (request.reload === true) await chrome.tabs.reload(request.tabId);
        return { recording: { id: tab.record.id }, dnrWarning };
    },
    async stopRecording(request) {
        if (!isTab(request.tabId)) return { error: 'Which tab?' };
        const tab = this.work.tab(request.tabId);
        if (!tab || !tab.record) return { error: 'This tab is not being recorded' };
        // Open streams and sockets are still in the page: ask for them.
        try {
            await Promise.race([
                // The first frame answers for itself; the others get a moment.
                chrome.tabs.sendMessage(request.tabId, { type: 'recordRest' }).then(() => new Promise((resolve) => setTimeout(resolve, 50))),
                new Promise((resolve) => setTimeout(resolve, 1000))
            ]);
        } catch (e) { /* no relay there any more */ }
        await (this._recordTurn || Promise.resolve());
        const draft = await this._stopRecording(request.tabId);
        return { recording: Object.assign({ id: draft.id, at: draft.at }, brief(draft)) };
    },
    /** Naming a recording keeps it, and makes the scenario that plays it. */
    async saveRecording(request) {
        const name = text(request.name, 100).trim();
        if (!name) return { error: 'Give the recording a name' };
        const found = await this.bodies.load('recordings', String(request.id));
        if (!found) return { error: 'That recording no longer exists' };
        delete found.unsaved;
        found.name = name;
        if (Array.isArray(request.ignore)) found.ignore = request.ignore.slice(0, 50).map(String);
        if (!(await this._saveDraft(found))) return { error: 'There is no room to keep this recording. See Storage.' };
        if (this._drafts) this._drafts.delete(found.id);
        if (this._maskers) this._maskers.delete(found.id);
        let scenario = this.work.scenarios.find((s) => s.recordingId === found.id);
        if (request.scenario !== false) {
            const made = this.work.saveScenario(Object.assign({ rules: this.rules.filter((r) => r.always === true).map((r) => r.id) }, scenario, {
                name, recordingId: found.id, unrecorded: request.unrecorded === 'fail' ? 'fail' : (scenario && request.unrecorded === undefined ? scenario.unrecorded : 'real'),
                keepLive: request.keepLive || (scenario && scenario.keepLive) || [], start: (scenario && scenario.start) || (/^https?:/i.test(found.url) ? found.url : '')
            }));
            if (made.error) return made;
            scenario = made.scenario;
            await this.work.save(['scenarios']);
        }
        return { recording: Object.assign({ id: found.id, at: found.at }, brief(found)), scenario, dnrWarning: await this._recordingChanged(found.id) };
    },
    async listRecordings() {
        const list = await this.bodies.list('recordings', brief);
        return { recordings: list.sort((a, b) => b.at - a.at) };
    },
    /** One, with every call but not the big answers. */
    async getRecording(request) {
        const found = await this.bodies.load('recordings', String(request.id));
        return found ? { recording: found } : { error: 'That recording no longer exists' };
    },
    async deleteRecording(request) {
        const id = String(request.id);
        const found = await this.bodies.load('recordings', id);
        if (!found) return { error: 'That recording no longer exists' };
        await this.bodies.remove('recordings', id);
        const used = this.work.scenarios.filter((s) => s.recordingId === id);
        for (const scenario of used) this.work.deleteScenario(scenario.id);
        for (const tab of Object.values(this.work.tabs)) if (tab.playback && tab.playback.id === id) delete tab.playback;
        await this.work.save(['scenarios', 'browser']);
        await this.work.saveTabs();
        if (this._drafts) this._drafts.delete(id);
        // Its answers stay for a while, so Undo can put it back.
        return { recording: found, scenarios: used, dnrWarning: await this._recordingChanged(id) };
    },
    async restoreRecording(request) {
        if (!isObject(request.recording) || !Array.isArray(request.recording.calls)) return { error: 'There is nothing to put back' };
        await this.bodies.save('recordings', request.recording);
        for (const scenario of request.scenarios || []) this.work.saveScenario(scenario);
        await this.work.save(['scenarios']);
        return { dnrWarning: await this._recordingChanged(request.recording.id) };
    },
    /** "Ignore this field" on a near miss: it changes by itself, so it no longer decides. */
    async ignoreField(request) {
        const found = await this.bodies.load('recordings', String(request.id));
        const field = text(request.field, 200).trim();
        if (!found || !field) return { error: 'That recording no longer exists' };
        found.ignore = Array.from(new Set((found.ignore || []).concat(field)));
        await this.bodies.save('recordings', found);
        return { ignore: found.ignore, dnrWarning: await this._recordingChanged(found.id) };
    }
};
