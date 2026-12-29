/**
 * SpliceTap: what this tab's setup does to one call (UMD).
 *
 * The rule list answers "which rule"; this file adds everything that also
 * depends on the tab and on what the page has done so far, in the order the
 * plan's "Which rule wins" tables give:
 *
 *   just for now and the setup's rules, in list order   (features 7, 8, 19)
 *   which of a rule's answers comes                     (feature 9)
 *   a recording played back                             (feature 4)
 *   shaky network                                       (feature 14)
 *
 * or, in a check window, the case under test, then the recording, then refuse
 * (feature 23).
 *
 * It runs in the relay (ISOLATED world) inside src/rule-oracle.js, and in the
 * test helper (tools/runner). It never sees the DOM or chrome.*.
 */
(function (global) {
    'use strict';

    const fnv = (text) => {
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
        return hash >>> 0;
    };

    /** A number from 0 to 1 for the n-th decision under a seed: the same everywhere. */
    function chance(seed, n) {
        let t = (fnv(String(seed)) + Math.imul(n + 1, 0x6d2b79f5)) | 0;
        t = Math.imul(t ^ (t >>> 15), 1 | t);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    // --- Feature 9: answers in order -----------------------------------------

    function freshSteps(now) {
        return { i: 0, n: 0, since: now, seen: false, end: '' };
    }

    /** Move `state` past every step that is over. Mutates it. */
    function advance(state, steps, now) {
        const list = steps.list;
        for (let guard = 0; guard < 1000 && state.end === ''; guard++) {
            const until = list[state.i] && list[state.i].until;
            if (!until) return;
            let over = false;
            let at = now;
            if (until.kind === 'time') {
                over = now - state.since >= until.ms;
                at = state.since + until.ms;
            } else if (until.kind === 'after') {
                over = state.seen;
            } else {
                over = state.n >= until.n;
            }
            if (!over) return;
            state.i++;
            state.n = 0;
            state.seen = false;
            state.since = at;
            if (state.i < list.length) continue;
            const end = steps.end || 'stay';
            if (end === 'again') state.i = 0;
            else {
                state.i = list.length - 1;
                state.end = end;
            }
        }
        if (state.end === '') state.since = now;
    }

    // --- Feature 4: playing a recording back -----------------------------------

    function withoutFields(value, ignore) {
        if (Array.isArray(value)) return value.map((v) => withoutFields(v, ignore));
        if (value === null || typeof value !== 'object') return value;
        const out = {};
        Object.keys(value).sort().forEach((key) => { if (!ignore.includes(key)) out[key] = withoutFields(value[key], ignore); });
        return out;
    }

    /**
     * The fields of a JSON body by name, each with a mark of its value: enough
     * to say which of them differ, without the values themselves.
     */
    function bodyFields(bodyText) {
        const out = {};
        let left = 200;
        const visit = (value) => {
            if (value === null || typeof value !== 'object') return;
            if (Array.isArray(value)) { value.forEach(visit); return; }
            for (const key of Object.keys(value)) {
                const v = value[key];
                const plain = v === null || typeof v !== 'object' || (Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object'));
                if (!plain) visit(v);
                else if (key.length <= 100 && (Object.prototype.hasOwnProperty.call(out, key) || left-- > 0)) out[key] = fnv((out[key] || '') + JSON.stringify(v)).toString(16);
            }
        };
        try { visit(JSON.parse(bodyText)); } catch (e) { /* not JSON: no fields */ }
        return out;
    }

    /**
     * What makes two calls the same call: method, address and body. `ignore`
     * names query parameters and JSON fields that change by themselves.
     */
    function callKey(method, url, bodyText, ignore) {
        const skip = Array.isArray(ignore) ? ignore : [];
        let address = String(url).split('#')[0];
        if (skip.length > 0) {
            try {
                const u = new URL(address);
                skip.forEach((name) => u.searchParams.delete(name));
                address = u.href;
            } catch (e) { /* as it is */ }
        }
        let body = typeof bodyText === 'string' ? bodyText : '';
        if (body !== '') {
            try {
                body = JSON.stringify(withoutFields(JSON.parse(body), skip));
            } catch (e) { /* not JSON: as it is */ }
        }
        const upper = String(method || 'GET').toUpperCase();
        return upper + ' ' + address + (body === '' ? '' : ' ' + fnv(body).toString(16) + '.' + body.length);
    }
    const pathKey = (method, url) => {
        try {
            const u = new URL(url);
            return String(method || 'GET').toUpperCase() + ' ' + u.origin + u.pathname;
        } catch (e) {
            return String(method || 'GET').toUpperCase() + ' ' + String(url).split(/[?#]/)[0];
        }
    };

    /**
     * calls: [{ key, path, method, url, response }] in the order they were
     * made. The k-th call with a key gets its k-th answer; after the last, the
     * last again.
     */
    function createPlayback(recording) {
        const byKey = new Map();
        const byPath = new Map();
        (recording.calls || []).forEach((call, index) => {
            const add = (map, key) => { if (!map.has(key)) map.set(key, []); map.get(key).push(index); };
            add(byKey, call.key);
            add(byPath, call.path);
        });
        const taken = new Map();
        const used = new Set();
        const missed = [];
        return {
            answer(method, url, bodyText, counted) {
                const key = callKey(method, url, bodyText, recording.ignore);
                const list = byKey.get(key);
                if (!list) {
                    const near = byPath.get(pathKey(method, url));
                    if (counted && missed.length < 200) missed.push({ key, method, url, near: near ? recording.calls[near[0]].url : null, fields: near ? bodyFields(bodyText) : {} });
                    return null;
                }
                const at = taken.get(key) || 0;
                const index = list[Math.min(at, list.length - 1)];
                if (counted) {
                    taken.set(key, at + 1);
                    used.add(index);
                }
                return { index, key, call: recording.calls[index] };
            },
            coverage: () => ({ used: used.size, total: (recording.calls || []).length, missed: missed.slice() })
        };
    }

    // --- The tab ---------------------------------------------------------------

    const LOOP_CALLS = 200;
    const LOOP_MS = 10000;

    /**
     * @param {object} deps { matcher, faults, now(), on: { used(id), counters(id, state), paused(id), coverage(c), shaken(entry), shakable({ could, all }) } }
     */
    function createTabPlan(deps) {
        const matcher = deps.matcher;
        const faults = deps.faults;
        const now = deps.now || Date.now;
        const on = deps.on || {};
        const tell = (name, ...args) => { if (typeof on[name] === 'function') on[name](...args); };

        let tab = {};
        let rules = [];
        let steps = new Map();       // rule id -> { key, state }
        const uses = new Map();      // rule id -> how often it was used in this page
        const usedUp = new Set();    // "next use only" rules that had it
        const paused = new Set();    // rules stopped by the loop guard
        const letRun = new Set();    // rules the person told to keep going
        const recent = new Map();    // rule id -> times of its last uses
        let playback = null;
        let playbackId = null;
        let shakyCount = 0;
        let shakyKey = '';
        let shakyReplay = null;
        let eligible = { could: 0, all: 0 };
        let told = false; // was any tab part heard yet? The first one resets nothing
        let started = now();

        const isSteps = (rule) => !!(rule && (rule.type || 'mock') === 'mock' && rule.response && rule.response.steps
            && Array.isArray(rule.response.steps.list) && Array.isArray(rule.response.variants));

        function setRules(list) {
            const kept = new Map();
            list.forEach((rule) => {
                if (!isSteps(rule)) return;
                const key = JSON.stringify([rule.match, rule.response]);
                const had = steps.get(rule.id);
                if (had && had.key === key) kept.set(rule.id, had);
                else {
                    const saved = rule.response.steps.keep === true && tab.kept && tab.kept[rule.id];
                    kept.set(rule.id, { key, state: saved && saved.key === fnv(key) ? Object.assign(freshSteps(started), saved.state) : freshSteps(now()) });
                }
            });
            steps = kept;
            // A rule that went and comes back (or is made again) has its one use again.
            usedUp.forEach((id) => { if (!list.some((rule) => rule.id === id)) usedUp.delete(id); });
            rules = list;
        }

        /** `next.epoch` changes on a scenario switch and on "Start again": every counter goes to zero. */
        function setTab(next) {
            const before = tab;
            tab = next && typeof next === 'object' ? next : {};
            if (told && (before.epoch || 0) !== (tab.epoch || 0)) {
                started = now();
                steps.forEach((entry) => { entry.state = freshSteps(started); });
                uses.clear();
                recent.clear();
                usedUp.clear();
                shakyCount = 0;
                eligible = { could: 0, all: 0 };
                playbackId = null;
            }
            told = true;
            const recording = tab.check ? tab.check.recording : tab.playback;
            const id = recording ? String(recording.id) + (tab.check ? ':' + tab.check.n : '') : null;
            if (id !== playbackId) {
                playbackId = id;
                playback = recording ? createPlayback(recording) : null;
            }
            const key = tab.shaky ? JSON.stringify([tab.shaky.seed, tab.shaky.percent, tab.shaky.mix]) : '';
            if (key !== shakyKey) {
                shakyKey = key;
                shakyCount = 0;
                eligible = { could: 0, all: 0 };
                shakyReplay = tab.shaky && Array.isArray(tab.shaky.replay) ? tab.shaky.replay.slice() : null;
            }
            (tab.keepGoing || []).forEach((ruleId) => { letRun.add(ruleId); paused.delete(ruleId); });
        }

        /** Does any part of the tab's setup act beyond its rules? */
        const actsAlone = () => !!(playback || tab.check || (tab.shaky && !over(tab.shaky)));
        const over = (thing) => typeof thing.endsAt === 'number' && now() >= thing.endsAt;

        function live() {
            for (let i = 0; i < rules.length; i++) {
                const r = rules[i];
                if (typeof r.endsAt === 'number' || r.once === true || paused.size > 0) {
                    return rules.filter((rule) => !over(rule) && !usedUp.has(rule.id) && !paused.has(rule.id));
                }
            }
            return rules;
        }

        /** The answer a steps rule gives now: the rule with that answer in place, or false for "the next rule". */
        function takeStep(rule, counted) {
            const entry = steps.get(rule.id);
            if (!entry) return rule;
            const plan = rule.response.steps;
            const state = counted ? entry.state : Object.assign({}, entry.state);
            advance(state, plan, now());
            if (state.end === 'next') return false;
            if (state.end === 'real') return Object.assign({}, rule, { real: true, response: null });
            const step = plan.list[state.i];
            const variant = rule.response.variants.find((v) => v && v.id === step.variant) || rule.response.variants[0];
            state.n++;
            if (counted) {
                if (plan.end === 'stay' && state.n > 1e9) state.n = 1e9;
                if (step.until && step.until.kind === 'calls') advance(state, plan, now());
                if (plan.keep === true) tell('counters', rule.id, { key: fnv(entry.key), state: Object.assign({}, state) });
            }
            return withAnswer(rule, variant);
        }

        // Steps that wait for "another call" are told of every call made.
        function noteCall(request) {
            for (let i = 0; i < rules.length; i++) {
                const entry = steps.get(rules[i].id);
                if (!entry) continue;
                const plan = rules[i].response.steps;
                advance(entry.state, plan, now());
                const until = plan.list[entry.state.i] && plan.list[entry.state.i].until;
                if (!until || until.kind !== 'after' || entry.state.seen) continue;
                const method = String(until.method || '*').toUpperCase();
                if (method !== '*' && method !== String(request.method || '').toUpperCase()) continue;
                if (!matcher.matchUrl(request.url, until.url) && !(request.altUrl && matcher.matchUrl(request.altUrl, until.url))) continue;
                entry.state.seen = true;
                if (plan.keep === true) tell('counters', rules[i].id, { key: fnv(entry.key), state: Object.assign({}, entry.state) });
            }
        }

        function noteUse(rule) {
            const id = rule.id;
            uses.set(id, (uses.get(id) || 0) + 1);
            if (rule.once === true && !usedUp.has(id)) {
                usedUp.add(id);
                tell('used', id);
            }
            if (letRun.has(id)) return;
            const times = recent.get(id) || [];
            times.push(now());
            if (times.length > LOOP_CALLS) {
                times.shift();
                if (now() - times[0] <= LOOP_MS) {
                    paused.add(id);
                    tell('paused', id);
                }
            }
            recent.set(id, times);
        }

        const pseudo = (id, name, extra) => Object.assign({ id, name, enabled: true, match: { url: '*', method: '*' }, adv: true }, extra);

        function played(hit, wait) {
            const rule = pseudo('recording', 'Recording ' + (tab.playback && tab.playback.name ? '"' + tab.playback.name + '"' : ''), {
                type: 'mock', played: hit.index, response: hit.call.response
            });
            if (wait) rule.also = { where: null, wait };
            return rule;
        }

        // Feature 23, from load 2 on: the case, the recording, or a refusal.
        function checked(request, counted) {
            const check = tab.check;
            const hit = playback ? playback.answer(request.method, request.url, request.bodyText, counted) : null;
            if (hit && check.caseKey && hit.key === check.caseKey) {
                return pseudo('check-case', 'The case being checked', { type: 'mock', response: check.response, played: hit.index, base: hit.call.response });
            }
            if (hit) return played(hit, null);
            return pseudo('check-refused', 'Not in the recording', { type: 'block', refused: true });
        }

        // Feature 14.
        function shaken(plan, request, counted) {
            const shaky = tab.shaky;
            if (!shaky || over(shaky) || !/^https?:/i.test(String(request.url))) return plan;
            if (shaky.skipSignIn !== false && faults.looksLikeSignIn(request.url)) return plan;
            if (shaky.where === 'pattern' && shaky.pattern && !matcher.matchUrl(request.url, shaky.pattern)) return plan;
            const answered = !!plan && ((plan.type || 'mock') === 'mock' || plan.type === 'block');
            const touchedNow = !!plan && (plan.now === true || (plan.also && ((plan.also.where && plan.also.where.now) || (plan.also.wait && plan.also.wait.now))));
            const could = !touchedNow && !faults.failsOrWaits(plan) && (!answered || shaky.mocks === true);
            if (counted) {
                eligible.all++;
                if (could) eligible.could++;
                tell('shakable', Object.assign({}, eligible));
            }
            if (!could) return plan;
            const n = shakyCount;
            if (counted) shakyCount++;
            const mix = Array.isArray(shaky.mix) && shaky.mix.length > 0 ? shaky.mix : ['offline'];
            let pick = null;
            if (shakyReplay) pick = n < shakyReplay.length ? shakyReplay[n] : null;
            else if (chance(shaky.seed, 2 * n) * 100 < shaky.percent) pick = mix[Math.floor(chance(shaky.seed, 2 * n + 1) * mix.length)];
            if (counted) tell('shaken', { n, fault: pick, method: request.method, url: request.url });
            const fault = pick ? faults.find(pick) : null;
            if (!fault) return plan;
            const response = faults.makeResponse(pick, { ms: shaky.ms });
            const rule = pseudo('shaky', 'Shaky network', { type: 'mock', shaky: pick, note: fault.label, response });
            // A mock that is shaken by a change to "the real answer" has its own answer changed.
            if (answered && plan.response && response.mode === 'patch') rule.base = plan.response;
            if (plan && plan.type === 'redirect') rule.also = { where: plan, wait: null };
            return rule;
        }

        /** The rule that decides `request`, or null. `counted`: the call is really being made. */
        function decide(request, counted) {
            // Load 1 is the page as it is, recorded; from load 2 only the recording answers.
            if (tab.check && tab.check.load !== 1) return checked(request, counted);
            const asked = Object.assign({}, request);
            asked.accept = (rule) => (isSteps(rule) ? takeStep(rule, counted) : true);
            let plan = matcher.findMatchingPlan(live(), asked);
            if (counted) noteCall(request);
            const type = plan ? plan.type || 'mock' : null;
            if (playback && (plan === null || type === 'delay')) {
                const live2 = (tab.playback.live || []).some((pattern) => matcher.matchUrl(request.url, pattern));
                const hit = live2 ? null : playback.answer(request.method, request.url, request.bodyText, counted);
                if (hit) plan = played(hit, plan);
                else if (!live2 && tab.playback.unrecorded === 'fail') plan = pseudo('recording', 'Not in the recording', { type: 'block', refused: true });
                if (counted) tell('coverage', playback.coverage());
            }
            const result = shaken(plan, request, counted);
            if (counted) {
                // What acted, not what was looked at.
                if (result && !result.shaky && !result.played && !result.refused) noteUse(result);
                if (result && result.also) {
                    if (result.also.where) noteUse(result.also.where);
                    if (result.also.wait) noteUse(result.also.wait);
                }
            }
            return result;
        }

        return {
            setRules,
            setTab,
            decide,
            actsAlone,
            /** Earlier uses of a rule in this page: what {{counter}} counts from. */
            count: (id) => Math.max(0, (uses.get(id) || 0) - 1),
            /** Feature 15: the recorded script of a live connection, when a recording plays. */
            socketScript(url) {
                const strict = tab.check && tab.check.load !== 1;
                const list = (strict ? tab.check.recording && tab.check.recording.sockets : tab.playback && tab.playback.sockets) || [];
                if (!strict && tab.playback && (tab.playback.live || []).some((pattern) => matcher.matchUrl(url, pattern))) return null;
                const plain = (u) => String(u).split('?')[0];
                const found = list.find((s) => s.url === url) || list.find((s) => plain(s.url) === plain(url));
                if (strict && !found) return pseudo('check-refused', 'Not in the recording', { type: 'socket', refused: true, socket: { do: 'refuse' } });
                return found ? pseudo('recording', 'Recording', { type: 'socket', played: 0, socket: { do: 'script', items: found.items, raw: true } }) : null;
            },
            hold(phase, request) {
                const holds = tab.holds || [];
                for (let i = 0; i < holds.length; i++) {
                    const hold = holds[i];
                    if (hold.phase !== 'both' && hold.phase !== phase) continue;
                    if (matcher.findMatchingRule([{ enabled: true, type: 'mock', match: hold.match || { url: '*', method: '*' } }], request)) return { id: hold.id, phase };
                }
                return null;
            },
            hasHolds: () => (tab.holds || []).length > 0,
            status: () => ({
                paused: Array.from(paused), usedUp: Array.from(usedUp), shaky: Object.assign({}, eligible),
                playback: playback ? playback.coverage() : null,
                steps: Object.fromEntries(Array.from(steps, ([id, entry]) => [id, { i: entry.state.i, n: entry.state.n, end: entry.state.end }]))
            })
        };
    }

    /**
     * Chaos mode's old setting is shaky network on every open site, failing
     * calls with "no connection", mocks and sign-in included: what it did.
     */
    function shakyFromSettings(settings) {
        const chaos = settings && settings.chaosMode;
        if (!chaos || chaos.enabled !== true) return null;
        const rate = typeof chaos.failureRate === 'number' ? chaos.failureRate : 0.1;
        return { where: 'all', percent: rate * 100, mix: ['offline'], mocks: true, skipSignIn: false, seed: String(Math.random()), old: true };
    }

    /** A rule with one of its named answers in place, and none of the others. */
    function withAnswer(rule, variant) {
        const response = Object.assign({}, variant);
        delete response.id;
        delete response.name;
        const out = Object.assign({}, rule, { response, answerName: variant.name });
        return out;
    }

    const api = { createTabPlan, createPlayback, callKey, bodyFields, pathKey, chance, advance, freshSteps, withAnswer, shakyFromSettings };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapTabPlan = api;
})(typeof window !== 'undefined' ? window : globalThis);
