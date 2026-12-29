/**
 * SpliceTap background: "Check this page" (feature 23).
 *
 * One run at a time. The page being checked sits in a window of its own; the
 * check screen (manager/check.html) asks how it goes once a second, which also
 * keeps this worker awake, and starts it again at the next case when Chrome
 * stopped it. Everything a run needs is in the body store ("checks"); which
 * step it is at is in session storage.
 *
 * From the second load on nothing the page does reaches a server: its calls are
 * answered from the recording of the first load, and Chrome itself refuses
 * writes, sockets and calls to other companies from this tab, and writes from
 * the site's service worker. Those rules sit above every other SpliceTap rule.
 */
import '../src/common.js';
import '../src/faults.js';
import '../src/matcher.js';
import '../src/tab-plan.js';
import '../src/check-clues.js';
import '../src/patch.js';
import { fromBase64 } from '../src/body-store.js';

const { generateId } = globalThis.SpliceTapCommon;
const Faults = globalThis.SpliceTapFaults;
const Matcher = globalThis.SpliceTapMatcher;
const TabPlan = globalThis.SpliceTapTabPlan;
const Clues = globalThis.SpliceTapCheckClues;

const STEP = 'spliceTapCheckRun';
export const CHECK_LIMITS = { CASES: 60, RUNS: 5, CHECKS: 50, SETTLE_MS: 30000, LOAD_MS: 20000, PICTURES: 6, QUIET_MS: 1000 };
const SLOW_MS = 8000;
const PRIORITY = 3000000;
const EVERY_TYPE = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'];
const CALLS = ['sub_frame', 'xmlhttprequest', 'ping', 'csp_report', 'object', 'other'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTab = (id) => Number.isInteger(id) && id >= 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hostOf = (url) => { try { return new URL(url).host; } catch (e) { return ''; } };
const nameOf = (host) => host.replace(/:\d+$/, '');
const pathOf = (url) => { try { const u = new URL(url); return u.origin + u.pathname; } catch (e) { return url; } };

/** Chrome's own rules for a load: { load: 1 | 2, tabId, host, imageHosts }. */
export function checkRules({ load, tabId, host, imageHosts, leaving }) {
    const rule = (condition) => ({ rule: null, dnr: { priority: PRIORITY, action: { type: 'block' }, condition } });
    const out = [];
    if (!leaving) out.push(rule({ tabIds: [tabId], resourceTypes: ['websocket', 'webtransport'] }));
    if (load === 1) return out;
    const safe = ['get', 'head', 'options'];
    const own = nameOf(host);
    const company = Clues.ownedPart(host);
    out.push(rule({ tabIds: [tabId], resourceTypes: EVERY_TYPE, excludedRequestMethods: safe }));
    // Belongs to no tab and comes from the site itself: its service worker.
    out.push(rule({ tabIds: [-1], initiatorDomains: [own], resourceTypes: EVERY_TYPE, excludedRequestMethods: safe }));
    if (leaving) return out; // the last page of a check may write as it goes: only that is still stopped
    out.push(rule({ tabIds: [tabId], resourceTypes: CALLS, excludedRequestDomains: [company] }));
    out.push(rule({ tabIds: [tabId], resourceTypes: ['image'], excludedRequestDomains: Array.from(new Set([company].concat(imageHosts || []))) }));
    return out;
}

/** The answer of a state on top of the recorded one, or { empty } when there is nothing to do to it. */
export function responseFor(state, recorded) {
    if (state === 'empty') {
        const text = recorded && typeof recorded.body === 'string' ? recorded.body : null;
        if (text !== null) {
            try {
                if (!hasList(JSON.parse(text), 0)) return { nothing: true };
            } catch (e) {
                return { nothing: true };
            }
        }
    }
    return { response: Faults.makeResponse(state, { ms: SLOW_MS }) };
}
function hasList(value, depth) {
    if (Array.isArray(value)) return value.length > 0;
    if (!isObject(value) || depth >= 2) return false;
    return Object.values(value).some((v) => hasList(v, depth + 1));
}

export const sweepMethods = {
    _initSweep() {
        this._check = null;        // the run under way: { step, check, events, looping }
        if (chrome.tabs && chrome.tabs.onRemoved) {
            chrome.tabs.onRemoved.addListener((tabId) => this.ready.then(async () => {
                await this._leftCheck(tabId);
                const run = await this._checkRun();
                if (run && run.step.tabId === tabId) await this._endCheck(run, 'The window being checked was closed');
            }));
        }
    },

    /** The run under way, read again after the worker slept. */
    async _checkRun() {
        if (this._check) return this._check;
        let step = null;
        try { step = (await chrome.storage.session.get(STEP))[STEP] || null; } catch (e) { /* none */ }
        if (!step) return null;
        const check = await this.bodies.load('checks', step.id);
        if (!check || this._check) return this._check;
        this._check = { step, check, events: [], looping: false };
        if (step.load) this._sessionRuleSources.set('check', checkRules({ load: step.load, tabId: step.tabId, host: step.host, imageHosts: step.imageHosts }));
        return this._check;
    },
    async _saveStep(run) {
        try { await chrome.storage.session.set({ [STEP]: run.step }); } catch (e) { /* the run goes on */ }
    },
    _saveCheck(run) { return this.bodies.save('checks', run.check); },

    /** From the tab being checked: what its page did. */
    async _checkEvents(tabId, sender, request) {
        const run = await this._checkRun();
        if (!run || run.step.tabId !== tabId || request.id !== run.step.id || request.n !== run.step.n || !Array.isArray(request.events)) return { success: false };
        for (const e of request.events.slice(0, 500)) {
            if (!isObject(e) || typeof e.kind !== 'string') continue;
            run.events.push({
                kind: e.kind.slice(0, 20), at: Number(e.at) || Date.now(), top: e.top === true && !sender.frameId, call: String(e.call || ''), key: String(e.key || '').slice(0, 70000), what: e.what,
                method: String(e.method || '').slice(0, 16), url: String(e.url || '').slice(0, 65536), status: Number(e.status) || 0, failed: e.failed ? String(e.failed).slice(0, 200) : undefined,
                by: e.by || null, refused: e.refused === true, message: String(e.message || '').slice(0, 1000), hash: e.hash
            });
        }
        return { success: true };
    },

    /** What the tab's page is told, by workspace-messages.js. */
    _checkPart(tabId) {
        const run = this._check;
        if (!run || run.step.tabId !== tabId || !run.step.n) return null;
        const { step, check } = run;
        const out = { check: { id: step.id, n: step.n, load: step.load } };
        if (step.load === 1) return out;
        out.check.recording = { id: check.id, calls: check.calls.filter((c) => c.response).map((c) => ({ key: c.key, path: TabPlan.pathKey(c.method, c.url), method: c.method, url: c.url, response: c.response })), sockets: check.sockets || [] };
        if (step.caseKey) {
            out.check.caseKey = step.caseKey;
            out.check.response = step.response;
        }
        return out;
    },
    _isChecked(tabId) { return !!(this._check && this._check.step.tabId === tabId); },

    // --- One load -------------------------------------------------------------------------

    async _probe(run, what, arg) {
        const target = { tabId: run.step.tabId };
        await chrome.scripting.executeScript({ target, files: ['content/check-probe.js'], injectImmediately: true });
        const [got] = await chrome.scripting.executeScript({ target, injectImmediately: true, args: [what, arg === undefined ? null : arg], func: (name, value) => window.__spliceTapProbe[name](value) });
        return got ? got.result : null;
    },

    /**
     * Reload the tab with this setup and wait until its page has begun.
     * `setup`: { load, caseKey, response, imageHosts }.
     */
    async _load(run, setup) {
        const { step } = run;
        if (step.stored) await this._probe(run, 'restoreOnLeave', step.stored).catch(() => undefined);
        step.n = (step.n || 0) + 1;
        step.load = setup.load;
        step.caseKey = setup.caseKey || null;
        step.response = setup.response || null;
        run.events = [];
        this._workRev++;
        this._sessionRuleSources.set('check', checkRules({ load: setup.load, tabId: step.tabId, host: step.host, imageHosts: step.imageHosts }));
        const refused = await this._syncTabNetwork();
        if (refused.length > 0) throw new Error(`Chrome refused the rules that keep your site safe: ${refused[0].error}`);
        await this._saveStep(run);
        await chrome.tabs.reload(step.tabId, { bypassCache: true });
        const started = Date.now();
        while (!run.events.some((e) => e.kind === 'start')) {
            if (run.stopped) throw new Error('Stopped');
            if (Date.now() - started > CHECK_LIMITS.LOAD_MS) throw new Error('The page did not load within 20 seconds');
            await sleep(50);
        }
        return run.events.find((e) => e.kind === 'start');
    },

    /**
     * Wait until the page has settled. `caseKey`: also wait for its retries.
     * `early`: a picture that long after the case's call began. `wanted`: calls to expect.
     */
    async _settle(run, options) {
        const { caseKey, early, afterFirstFailure } = options || {};
        // Calls of the first load come again, about as late as they came then.
        const wanted = caseKey ? [caseKey] : (options && options.wanted) || [];
        const patience = (run.step.span || 0) + 3000;
        const started = Date.now();
        const did = { early: null, first: null, repeating: false };
        let before = null;
        for (;;) {
            if (run.stopped) throw new Error('Stopped');
            const now = Date.now();
            const events = run.events;
            const open = new Set();
            let last = started;
            for (const e of events) {
                if (e.kind === 'call' && e.what !== 'eventsource' && e.what !== 'socket') open.add(e.call);
                if (e.kind === 'done') open.delete(e.call);
                if (e.kind === 'call' || e.kind === 'done' || e.kind === 'load') last = Math.max(last, e.at);
            }
            const loaded = events.some((e) => e.kind === 'load' && e.top);
            const mine = caseKey ? events.filter((e) => e.key === caseKey && e.kind === 'call') : [];
            const failed = caseKey ? events.filter((e) => e.key === caseKey && e.kind === 'done').map((e) => e.at) : [];
            if (early && mine.length > 0 && did.early === null) {
                if (before === null) before = await this._probe(run, 'read').catch(() => null);
                if (now - mine[0].at >= early) did.early = await this._picture(run, { before });
            }
            if (afterFirstFailure && failed.length > 0 && did.first === null && now - failed[0] >= 1000) did.first = await this._picture(run, {});
            const quiet = now - last >= CHECK_LIMITS.QUIET_MS;
            let done = loaded && open.size === 0 && quiet && (now - started > patience || wanted.every((key) => events.some((e) => e.kind === 'call' && e.key === key)));
            if (done && afterFirstFailure && failed.length > 0) done = now - failed[failed.length - 1] >= Clues.waitForRepeat(failed);
            if (done) return did;
            if (now - started >= CHECK_LIMITS.SETTLE_MS + (early ? SLOW_MS : 0)) {
                did.repeating = failed.length > 1 || open.size > 0;
                return did;
            }
            await sleep(100);
        }
    },

    /** Read the page and take its picture, only when the window can be seen. */
    async _picture(run, extra) {
        for (let tries = 0; ; tries++) {
            if (run.stopped) throw new Error('Stopped');
            const probe = await this._probe(run, 'read').catch(() => null);
            if (!probe) return null;
            if (!probe.visible) {
                await this._waitUncovered(run);
                throw Object.assign(new Error('covered'), { covered: true });
            }
            const picture = await this._shoot(run);
            const after = await this._probe(run, 'read').catch(() => null);
            if (after && !after.visible) {
                if (picture) await this.bodies.remove('pictures', picture);
                await this._waitUncovered(run);
                throw Object.assign(new Error('covered'), { covered: true });
            }
            const out = Object.assign({ probe }, extra);
            if (picture) out.picture = picture;
            return out;
        }
    },
    /** What is in view now, private parts covered, kept as a picture. Its id, or null where Chrome allows none. */
    async _shoot(run) {
        await this._probe(run, 'cover', run.check.covers || []);
        let shot = null;
        try {
            // Chrome allows two pictures a second.
            const wait = 550 - (Date.now() - (run.lastShot || 0));
            if (wait > 0) await sleep(wait);
            run.lastShot = Date.now();
            const tab = await chrome.tabs.get(run.step.tabId);
            if (!tab.active) await chrome.tabs.update(run.step.tabId, { active: true });
            shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
        } catch (error) {
            run.pictureError = String(error && error.message || error);
        }
        await this._probe(run, 'uncover').catch(() => undefined);
        if (!shot) return null;
        const bytes = fromBase64(shot.slice(shot.indexOf(',') + 1));
        const id = generateId('pic');
        await this.bodies.save('pictures', { id, at: Date.now(), size: bytes.length, type: 'image/jpeg', check: run.check.id, bytes: bytes.slice().buffer });
        return id;
    },
    /** The rest of a long page, a screen at a time: up to five more pictures. */
    async _further(run) {
        const out = [];
        const { page, screen } = await this._probe(run, 'sizes');
        for (let y = Math.round(screen * 0.9); y < page - screen * 0.1 && out.length < CHECK_LIMITS.PICTURES - 1; y += Math.round(screen * 0.9)) {
            await this._probe(run, 'scroll', y);
            await sleep(150); // what comes into view is drawn
            const id = await this._shoot(run);
            if (id) out.push(id);
        }
        await this._probe(run, 'scroll', 0);
        return out;
    },
    async _waitUncovered(run) {
        run.step.covered = true;
        await this._saveStep(run);
        while (!run.stopped) {
            const probe = await this._probe(run, 'read').catch(() => null);
            if (!probe || probe.visible) break;
            await sleep(500);
        }
        run.step.covered = false;
        await this._saveStep(run);
    },

    // --- The first two loads -----------------------------------------------------------------

    async _firstLoads(run) {
        const { step, check } = run;
        step.phase = 'first';
        await this._saveStep(run);
        const now = await this._probe(run, 'read');
        await chrome.tabs.sendMessage(step.tabId, { type: 'markWait', on: true }, { frameId: 0 });
        let errors1 = [];
        if (step.replay) {
            // Against the saved recording: only the page itself may have changed.
            step.stored = await this._probe(run, 'stored');
            step.imageHosts = now.imageHosts;
        } else {
            errors1 = await this._recordedLoad(run);
            if (check.calls.length === 0) {
                check.nothing = 'Nothing to check here. This page arrives with its data already in it.';
                return;
            }
        }
        // Load 2: the recording answers.
        await this._load(run, { load: 2 });
        await this._settle(run, { wanted: check.calls.filter((c) => c.response).map((c) => c.key) });
        const second = await this._picture(run, {});
        const made = new Set(run.events.filter((e) => e.kind === 'call').map((e) => e.key));
        const refused = run.events.filter((e) => e.kind === 'done' && e.refused).map((e) => e.key);
        check.second = { probe: second.probe, picture: second.picture };
        check.baseErrors = Array.from(new Set(errors1.concat(run.events.filter((e) => e.kind === 'error').map((e) => e.message))));
        step.hash = await this._storedHash(run);
        const before = step.replay ? second.probe : check.first.probe;
        const changes = Clues.changesItself(before, second.probe, check.ignore);
        check.changes = changes.same ? [] : changes.areas;
        check.changedItself = !changes.same;
        const operations = (call) => (Matcher.graphqlOperations && call.requestBody ? Matcher.graphqlOperations(call.requestBody, call.url) : []);
        const rows = Clues.rowsOf(check.calls, step.host, { looksLikeSignIn: Faults.looksLikeSignIn, operations });
        const old = check.rows || [];
        for (const row of rows.filter((r) => !made.has(r.key) && !r.why)) {
            Object.assign(row, step.replay ? { why: 'The page no longer makes this call', gone: true } : { why: 'It was not made again: the app keeps this data on this device', kept: true }, { tick: false });
        }
        if (step.replay) {
            const known = new Set(rows.map((r) => r.key));
            for (const e of run.events) {
                if (e.kind !== 'call' || known.has(e.key) || !/^https?:/.test(e.url)) continue;
                known.add(e.key);
                rows.push({ key: e.key, method: e.method, url: e.url, host: hostOf(e.url), status: 0, name: '', why: 'New, not covered', fresh: true, made: 1, tick: false });
            }
            check.compared = Clues.compareCalls(rows.filter((r) => !r.fresh), rows.filter((r) => !r.gone));
        }
        for (const row of rows) {
            const had = old.find((o) => o.key === row.key);
            if (had) row.tick = had.tick && !row.kept && !row.gone;
        }
        check.rows = rows;
        check.refused = Array.from(new Set(refused)).slice(0, 200);
        await this._saveCheck(run);
    },
    /** Load 1: the page as it is, recorded by the ordinary recorder. */
    async _recordedLoad(run) {
        const { step, check } = run;
        const tab = this.work.tab(step.tabId, true);
        if (this._drafts) this._drafts.delete(check.id + '_rec'); // of a run the worker's sleep cut short
        await this.bodies.remove('recordings', check.id + '_rec').catch(() => undefined);
        tab.record = { id: check.id + '_rec', at: Date.now(), url: step.url, calls: 0, size: 0 };
        const begun = await this._load(run, { load: 1 });
        await this._settle(run);
        step.span = Math.min(10000, run.events.reduce((most, e) => (e.kind === 'call' ? Math.max(most, e.at - begun.at) : most), 0));
        const first = await this._picture(run, {});
        if (!first) throw new Error('The page could not be read');
        if (first.probe.worker) throw new Error('A service worker of this site still answers for the page, so the check cannot keep its calls away from your server');
        const draft = await this._draftOf(step.tabId);
        if (!draft) throw new Error('The recording of this page ended early: it is larger than a check can hold');
        await (this._recordTurn || Promise.resolve());
        delete tab.record;
        if (this._drafts) this._drafts.delete(draft.id);
        await this.bodies.remove('recordings', draft.id).catch(() => undefined);
        // A recorded key is the relay's; the one that counts is what the call is.
        check.calls = draft.calls.map((c) => ({ key: TabPlan.callKey(c.method, c.url, c.requestBody), method: c.method, url: c.url, at: c.at, status: c.status, requestBody: c.requestBody, response: c.response, kind: c.kind }));
        check.sockets = [];
        check.url = first.probe.url;
        check.title = first.probe.title;
        step.stored = await this._probe(run, 'stored');
        step.imageHosts = first.probe.imageHosts;
        check.first = { probe: first.probe, picture: first.picture };
        const errors = run.events.filter((e) => e.kind === 'error').map((e) => e.message);
        await this._saveCheck(run);
        await this._saveStep(run);
        return errors;
    },
    async _storedHash(run) {
        const start = run.events.find((e) => e.kind === 'start');
        return start ? start.hash : null;
    },

    // --- One case ---------------------------------------------------------------------------------

    async _runCase(run, cell) {
        const { step, check } = run;
        const state = Faults.find(cell.state);
        const recorded = check.calls.find((c) => c.key === cell.key && c.response);
        const made = responseFor(cell.state, recorded && recorded.response);
        const base = { group: state.group, state: cell.state, base: (check.second || check.first).probe, baseErrors: check.baseErrors, ignore: check.ignore };
        if (!recorded) return Clues.judge(Object.assign(base, { problem: 'Its answer was not recorded' }));
        if (made.nothing) return Clues.judge(Object.assign(base, { nothingToEmpty: true }));
        for (let tries = 0; ; tries++) {
            try {
                const start = await this._load(run, { load: 2, caseKey: cell.key, response: made.response });
                const differs = step.hash !== null && step.hash !== undefined && start.hash !== step.hash;
                if (differs && tries === 0) continue;
                const slow = state.group === 'Slow';
                const did = await this._settle(run, { caseKey: cell.key, early: slow ? 1200 : 0, afterFirstFailure: !slow && state.group !== 'Empty' });
                // Still loading? It gets five seconds more to stop saying so.
                let shot = await this._picture(run, {});
                if (shot && !did.repeating && shot.probe.loading.some((l) => !base.base.loading.includes(l))) {
                    if (shot.picture) await this.bodies.remove('pictures', shot.picture);
                    await sleep(5000 - 1000);
                    shot = await this._picture(run, {});
                }
                const probe = shot && shot.probe;
                const moved = probe && pathOf(probe.url) !== pathOf(check.url) ? pathOf(probe.url) : null;
                const verdict = Clues.judge(Object.assign(base, {
                    reached: run.events.some((e) => e.kind === 'call' && e.key === cell.key), probe, early: did.early && did.early.probe, before: did.early && did.early.before,
                    errors: run.events.filter((e) => e.kind === 'error').map((e) => e.message), repeating: did.repeating, storageDiffers: differs, elsewhere: moved
                }));
                verdict.picture = shot && shot.picture;
                if (check.long === true && shot && shot.picture) {
                    const more = await this._further(run).catch(() => []);
                    if (more.length > 0) verdict.more = more;
                }
                verdict.other = (did.early && did.early.picture) || (did.first && did.first.picture) || undefined;
                if (moved) {
                    await this._load(run, { load: 2 });
                    await this._settle(run);
                    const again = await this._probe(run, 'read');
                    if (pathOf(again.url) !== pathOf(check.url) || !Clues.changesItself(check.second.probe, again, (check.ignore || []).concat((check.changes || []).map((a) => a.at))).same) {
                        verdict.stop = 'The page is no longer the one that was recorded. You may be signed out. Check that, and start again.';
                    }
                }
                return verdict;
            } catch (error) {
                if (error.covered) { tries = -1; continue; } // that case again, from the start
                if (run.stopped) throw error;
                return Clues.judge(Object.assign(base, { problem: error.message }));
            }
        }
    },

    /** Go on with the run from where it is. Called again after the worker was stopped. */
    async _checkLoop(run) {
        if (run.looping) return;
        run.looping = true;
        const { step, check } = run;
        try {
            if (step.phase === 'start' || step.phase === 'first') {
                await this._firstLoads(run);
                step.phase = check.nothing ? 'over' : 'choose';
                await this._saveStep(run);
                if (check.nothing) await this._endCheck(run, check.nothing);
                return;
            }
            if (step.phase !== 'cases') return;
            const now = check.runs[0];
            while (!run.stopped && step.state === 'running') {
                const cell = now.cells.find((c) => !c.word);
                if (!cell) break;
                step.at = now.cells.indexOf(cell);
                const began = Date.now();
                await this._saveStep(run);
                const verdict = await this._runCase(run, cell);
                Object.assign(cell, verdict, { ms: Date.now() - began });
                await this._saveCheck(run);
                if (verdict.stop) {
                    await this._endCheck(run, verdict.stop);
                    return;
                }
            }
            if (!run.stopped && !now.cells.some((c) => !c.word)) await this._endCheck(run, null);
        } catch (error) {
            if (!run.stopped) await this._endCheck(run, error.covered ? 'The check window was covered. Start again and leave it in view.' : String(error && error.message || error));
        } finally {
            run.looping = false;
        }
    },

    /** The call that was waited for by hand has come: a picture while it goes wrong, and one when that is over. */
    async _guideUsed(tabId, ruleId) {
        const g = this._guided;
        if (!g || g.used || g.id !== ruleId || g.tabId !== tabId) return;
        g.used = true;
        const run = { step: { tabId }, check: { id: 'guided', covers: [] } };
        await sleep(1200);
        g.other = await this._shoot(run).catch(() => null);
        await sleep(g.slow ? SLOW_MS : 3000);
        g.picture = await this._shoot(run).catch(() => null);
        if (g.again) { this.work.removeNow(tabId, g.again); await this._tabChanged(tabId); }
        g.done = true;
    },
    /** Which call it was: when the page tries it again before the pictures are taken, it goes wrong again and does not leave. */
    _guideSeen(tabId, entry) {
        const g = this._guided;
        if (!g || g.done || g.again || g.id !== entry.ruleId || g.tabId !== tabId || !entry.url) return;
        g.again = generateId('now');
        this.work.addNow(tabId, { id: g.again, name: 'The same call again (guided)', enabled: true, type: 'mock', match: { url: entry.url.split('?')[0] + '*', method: entry.method }, response: g.response }, 'tab');
        this._tabChanged(tabId);
    },

    /** The page after a check is here (or its tab is gone): nothing is stopped any more. */
    async _leftCheck(tabId) {
        const leaving = this._leaving;
        if (!leaving || leaving.tabId !== tabId) return;
        clearTimeout(leaving.timer);
        this._leaving = null;
        if (this._check) return; // the next check has begun, with rules of its own
        this._sessionRuleSources.delete('check');
        await this._syncTabNetwork();
    },

    /** Everything back as it was: rules gone, the tab in its old window, closed tabs open again. */
    async _endCheck(run, why) {
        if (run.stopped) return;
        run.stopped = true;
        const { step, check } = run;
        const cases = step.phase === 'cases' && check.runs && check.runs[0]; // else runs[0] is an earlier run, and stays
        if (cases) {
            check.runs[0].ended = why || 'done';
            for (const cell of check.runs[0].cells) if (!cell.word) Object.assign(cell, { word: Clues.WORDS.NOT, clues: [why || 'The run was stopped'], notes: [] });
        }
        if (why && !cases) check.problem = why;
        this._check = null;
        this._lastCheck = { id: check.id, why: why || null };
        const tab = this.work.tab(step.tabId);
        if (tab) delete tab.record;
        const still = step.load > 1 && await chrome.tabs.get(step.tabId).catch(() => null);
        if (still) {
            this._sessionRuleSources.set('check', checkRules({ load: step.load, tabId: step.tabId, host: step.host, leaving: true }));
            this._leaving = { tabId: step.tabId, timer: setTimeout(() => this._leftCheck(step.tabId), 10000) };
        } else this._sessionRuleSources.delete('check');
        this._workRev++;
        await this._syncTabNetwork();
        await this._saveCheck({ check });
        try { await chrome.storage.session.remove(STEP); } catch (e) { /* gone with the browser */ }
        try {
            if (step.stored) await this._probe({ step }, 'restoreOnLeave', step.stored);
            await chrome.tabs.sendMessage(step.tabId, { type: 'markWait', on: false }, { frameId: 0 });
        } catch (e) { /* the tab is gone */ }
        try {
            if (step.windowId !== undefined) await chrome.tabs.move(step.tabId, { windowId: step.windowId, index: step.index });
            await chrome.tabs.update(step.tabId, { active: false });
        } catch (e) { /* its old window is closed: it stays where it is */ }
        await chrome.tabs.reload(step.tabId, { bypassCache: true }).catch(() => this._leftCheck(step.tabId));
        for (const url of step.reopen || []) await chrome.tabs.create({ url, active: false }).catch(() => undefined);
    }
};

/** What the check screen shows: no recorded answers, no stored data. */
function shown(check) {
    const { calls, first, second, ...out } = check;
    const light = (x) => (x ? { picture: x.picture, title: x.probe.title, url: x.probe.url } : null);
    return Object.assign(out, { recorded: calls ? calls.length : 0, first: light(first), second: light(second) });
}

export const SWEEP_MESSAGES = {
    /** Before Start: other tabs of the site, and whether this page can be checked at all. */
    async prepareCheck(request) {
        if (!isTab(request.tabId)) return { error: 'Which tab?' };
        const tab = await chrome.tabs.get(request.tabId).catch(() => null);
        if (!tab || !/^https?:/i.test(tab.url || '')) return { error: 'This page cannot be checked: open the page of a site first' };
        const host = hostOf(tab.url);
        const others = (await chrome.tabs.query({})).filter((t) => t.id !== tab.id && Clues.sameCompany(hostOf(t.url || ''), host));
        return { page: { title: tab.title, url: tab.url, host }, others: others.map((t) => ({ id: t.id, title: t.title, url: t.url })), running: !!(await this._checkRun()) };
    },

    /** Start: the tab into its own window, and the first two loads. `check`: run a saved one again. */
    async startCheck(request) {
        if (!isTab(request.tabId)) return { error: 'Which tab?' };
        if (await this._checkRun()) return { error: 'A check is running already' };
        const tab = await chrome.tabs.get(request.tabId).catch(() => null);
        if (!tab || !/^https?:/i.test(tab.url || '')) return { error: 'This page cannot be checked' };
        if ((this.work.tab(request.tabId) || {}).record) return { error: 'This tab is being recorded. Stop the recording first.' };
        let check = null;
        if (request.check) {
            check = await this.bodies.load('checks', String(request.check));
            if (!check) return { error: 'That check no longer exists' };
        }
        const host = hostOf(tab.url);
        const reopen = [];
        for (const id of request.close || []) {
            const other = await chrome.tabs.get(id).catch(() => null);
            if (other && Clues.sameCompany(hostOf(other.url || ''), host)) {
                reopen.push(other.url);
                await chrome.tabs.remove(id).catch(() => undefined);
            }
        }
        if (!check) check = { id: generateId('check'), name: (tab.title || host).slice(0, 100), url: tab.url, host, at: Date.now(), runs: [], marks: {}, ignore: [], covers: [] };
        delete check.problem;
        delete check.nothing;
        const step = { id: check.id, tabId: tab.id, host, url: tab.url, windowId: tab.windowId, index: tab.index, phase: 'start', state: 'running', n: 0, reopen, at: 0, began: Date.now() };
        const replay = !!request.check && Array.isArray(check.calls) && check.calls.length > 0;
        await this.bodies.save('checks', check);
        const run = { step, check, events: [], looping: false };
        this._check = run;
        await this._saveStep(run);
        // Beside the check screen where there is room, and always in view.
        const place = request.place && ['left', 'top', 'width', 'height'].every((k) => Number.isFinite(request.place[k])) ? { left: Math.round(request.place.left), top: Math.round(request.place.top), width: Math.round(request.place.width), height: Math.round(request.place.height) } : {};
        try {
            const win = await chrome.windows.create(Object.assign({ tabId: tab.id, focused: true }, place));
            step.checkWindow = win.id;
        } catch (error) {
            await this._endCheck(run, 'Chrome could not give the page a window of its own: ' + error.message);
            return { error: 'Chrome could not give the page a window of its own' };
        }
        step.replay = replay;
        await this._saveStep(run);
        this._checkLoop(run);
        return { id: check.id };
    },

    /** Asked once a second by the check screen. */
    async getCheck(request) {
        const run = await this._checkRun();
        if (run && (!request.id || run.check.id === request.id)) {
            if (!run.looping && run.step.state === 'running' && run.step.phase !== 'choose') this._checkLoop(run);
            const { phase, state, at, covered, began } = run.step;
            return { step: { phase, state, at, covered: covered === true, began }, check: shown(run.check) };
        }
        const id = request.id || (this._lastCheck && this._lastCheck.id);
        const check = id ? await this.bodies.load('checks', String(id)) : null;
        return check ? { step: null, check: shown(check) } : { step: null, check: null };
    },

    /** The cases to run: { rows: [keys], states: [ids], ignore: [areas] }. */
    async runCases(request) {
        const run = await this._checkRun();
        if (!run || run.step.phase !== 'choose') return { error: 'There is no check waiting for its cases' };
        const { check, step } = run;
        const states = (request.states || []).filter((s) => Faults.find(s));
        const keys = (request.rows || []).filter((k) => check.rows.some((r) => r.key === k));
        const cells = [];
        for (const key of keys) for (const state of states) cells.push({ key, state });
        if (cells.length === 0) return { error: 'Tick at least one call and one state' };
        if (cells.length > CHECK_LIMITS.CASES) return { error: `At most ${CHECK_LIMITS.CASES} cases a run: this is ${cells.length}` };
        check.ignore = Array.from(new Set((request.ignore || []).map(String))).slice(0, 200);
        check.covers = (request.covers || check.covers || []).map(String).slice(0, 20);
        for (const row of check.rows) row.tick = keys.includes(row.key);
        check.states = states;
        check.long = request.long === true;
        const gone = [];
        check.runs = [{ id: generateId('run'), at: Date.now(), cells }].concat(check.runs || []);
        while (check.runs.length > CHECK_LIMITS.RUNS) gone.push(check.runs.pop());
        const pictures = [].concat(...gone.map((r) => [].concat(...r.cells.map((c) => [c.picture, c.other].concat(c.more || []))))).filter(Boolean);
        if (pictures.length > 0) await this.bodies.remove('pictures', pictures);
        step.phase = 'cases';
        step.state = 'running';
        await this._saveCheck(run);
        await this._saveStep(run);
        this._checkLoop(run);
        return { cases: cells.length };
    },
    async pauseCheck(request) {
        const run = await this._checkRun();
        if (!run) return { error: 'No check is running' };
        run.step.state = request.on === false ? 'running' : 'paused';
        await this._saveStep(run);
        if (run.step.state === 'running') this._checkLoop(run);
        return {};
    },
    async stopCheck() {
        const run = await this._checkRun();
        if (!run) return { error: 'No check is running' };
        await this._endCheck(run, 'You stopped it');
        return {};
    },

    // --- Saved checks -------------------------------------------------------------------------

    async listChecks() {
        const list = await this.bodies.list('checks', (c) => ({ name: c.name, url: c.url, host: c.host, runs: (c.runs || []).length, saved: c.saved === true, last: c.runs && c.runs[0] ? c.runs[0].cells.reduce((n, x) => Object.assign(n, { [x.word]: (n[x.word] || 0) + 1 }), {}) : null }));
        return { checks: list.sort((a, b) => b.at - a.at) };
    },
    /** Name it, keep it, and what the person says of each case: { "key|state": { mark: 'ok' | 'bug', note } }. */
    async saveCheck(request) {
        const check = this._check && this._check.check.id === request.id ? this._check.check : await this.bodies.load('checks', String(request.id));
        if (!check) return { error: 'That check no longer exists' };
        if (typeof request.name === 'string' && request.name.trim()) check.name = request.name.trim().slice(0, 100);
        if (isObject(request.marks)) {
            check.marks = check.marks || {};
            for (const [key, mark] of Object.entries(request.marks)) {
                if (mark === null) delete check.marks[key];
                else check.marks[key] = { mark: mark.mark === 'bug' ? 'bug' : mark.mark === 'ok' ? 'ok' : '', note: String(mark.note || '').slice(0, 2000), run: check.runs && check.runs[0] ? check.runs[0].id : null };
            }
        }
        if (isObject(request.join) && check.compared) {
            // "Same call?": a renamed call takes over what was said of the old one.
            for (const [old, now] of Object.entries(request.join)) {
                for (const key of Object.keys(check.marks || {})) if (key.startsWith(old + '|')) check.marks[now + key.slice(old.length)] = check.marks[key];
            }
        }
        if (request.keep === true) {
            check.saved = true;
            const all = (await this.bodies.list('checks', (c) => ({ saved: c.saved === true }))).filter((c) => c.saved).sort((a, b) => b.at - a.at);
            if (all.length >= CHECK_LIMITS.CHECKS && !all.some((c) => c.id === check.id)) return { error: `At most ${CHECK_LIMITS.CHECKS} saved checks. Delete one first.` };
        }
        await this.bodies.save('checks', check);
        return { check: shown(check) };
    },
    async deleteCheck(request) {
        const check = await this.bodies.load('checks', String(request.id));
        if (!check) return { error: 'That check no longer exists' };
        if (this._check && this._check.check.id === check.id) return { error: 'Stop it first' };
        const pictures = (await this.bodies.list('pictures', (p) => ({ check: p.check }))).filter((p) => p.check === check.id).map((p) => p.id);
        if (pictures.length > 0) await this.bodies.remove('pictures', pictures);
        await this.bodies.remove('checks', check.id);
        this._sweepSoon();
        return {};
    },

    /** Try one state by hand: "Now press Save". A change just for now, for the next such call. */
    async guide(request) {
        if (!isTab(request.tabId)) return { error: 'Which tab?' };
        const state = Faults.find(request.state);
        if (!state || !isObject(request.match)) return { error: 'Choose a state and a call' };
        const rule = { id: generateId('now'), name: `${state.label} (guided)`, enabled: true, type: 'mock', match: request.match, response: Faults.makeResponse(state.id, { ms: SLOW_MS }) };
        const { error } = this.work.addNow(request.tabId, rule, 'next');
        if (error) return { error };
        const pictures = (await this.bodies.list('pictures', (p) => ({ check: p.check }))).filter((p) => p.check === 'guided').sort((a, b) => b.at - a.at).slice(10).map((p) => p.id);
        if (pictures.length > 0) await this.bodies.remove('pictures', pictures);
        this._guided = { id: rule.id, tabId: request.tabId, state: state.id, response: rule.response, slow: state.group === 'Slow', used: false, done: false };
        return { id: rule.id, reaches: state.group === 'Slow' || rule.response.mode === 'patch', dnrWarning: await this._tabChanged(request.tabId) };
    },

    /** How the state got ready by hand goes: { state, used, done, picture, other }. */
    async getGuided() {
        const g = this._guided;
        return { guided: g ? { id: g.id, state: g.state, used: g.used, done: g.done, picture: g.picture, other: g.other } : null };
    }
};
