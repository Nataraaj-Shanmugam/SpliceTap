/**
 * SpliceTap: checks on calls (feature 24). UMD, pure.
 *
 *   "Pay sends exactly one POST, with amount 499"
 *
 * `add` is given each call as the relay records it; `results` says, for every
 * watch, whether it holds, does not, or cannot be said yet. Also the source
 * of the assertions of generated tests (feature 31).
 */
(function (global) {
    'use strict';

    const matcher = global.SpliceTapMatcher || (typeof require === 'function' ? require('./matcher.js') : null);
    const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
    const show = (value) => {
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        return text === undefined ? 'nothing' : text.length > 80 ? text.slice(0, 77) + '...' : text;
    };

    const parse = (text) => {
        try { return JSON.parse(text); } catch (e) { return undefined; }
    };

    /** One value check on one call: null when it holds, else a sentence. */
    function wrong(check, call) {
        if (check.kind === 'status') {
            return call.status === Number(check.value) ? null : `Status was ${call.status || 'none'}, not ${check.value}`;
        }
        if (check.kind === 'time') {
            return call.ms <= Number(check.ms) ? null : `It took ${call.ms} ms, over ${check.ms}`;
        }
        const text = check.kind === 'body' ? call.body : call.text;
        const what = check.kind === 'body' ? 'sent' : 'came back';
        const json = typeof text === 'string' ? parse(text) : undefined;
        let found = { found: false };
        if (json !== undefined) found = matcher.valueAtPath(json, String(check.path || ''));
        else if (typeof text === 'string' && check.kind === 'body') {
            // A form: name=value.
            const values = new URLSearchParams(text).getAll(String(check.path || ''));
            if (values.length > 0) found = { found: true, value: values[0] };
        }
        if (!found || found.found !== true) return `${check.path} was not ${what === 'sent' ? 'sent' : 'in the answer'}`;
        if (check.op === 'present' || check.op === undefined) return null;
        const actual = matcher.jsonValueText ? matcher.jsonValueText(found.value) : String(found.value);
        const wanted = String(check.value === undefined ? '' : check.value);
        const ok = check.op === 'contains' ? actual.includes(wanted) : actual === wanted;
        return ok ? null : `${check.path} was ${show(found.value)}, ${check.op === 'contains' ? 'without' : 'not'} ${show(check.value)}`;
    }

    function describe(check) {
        if (check.kind === 'count') {
            const n = Number(check.n);
            if (check.op === 'atMost' && n === 0) return 'Never sent';
            return `Sent ${check.op === 'atLeast' ? 'at least ' : check.op === 'atMost' ? 'at most ' : 'exactly '}${plural(n, 'time')}`;
        }
        if (check.kind === 'status') return `Status ${check.value}`;
        if (check.kind === 'time') return `Under ${check.ms} ms`;
        const where = check.kind === 'body' ? 'Sends' : 'Answer has';
        return `${where} ${check.path}${check.op === 'equals' ? ' = ' + show(check.value) : check.op === 'contains' ? ' containing ' + show(check.value) : ''}`;
    }

    function matches(match, call) {
        return matcher.findMatchingRule([{ id: 'w', enabled: true, type: 'mock', match: Object.assign({ url: '*', method: '*' }, match, { callFilter: undefined }) }], {
            url: call.url, method: call.method, headers: call.headers || {}, bodyText: call.body, resourceType: 'fetch-xhr'
        }) !== null;
    }

    const failedCall = (c) => c.done === true && (!!c.failed || !(c.status > 0) || c.status === 429 || c.status >= 500);
    /** How many of these are the same call made again after it failed. */
    function retries(calls) {
        return calls.filter((c, i) => calls.slice(0, i).some((p) => failedCall(p) && p.method === c.method && p.url === c.url && (p.body || '') === (c.body || '') && c.at >= p.at + (p.ms || 0))).length;
    }

    function createWatches() {
        let list = [];
        let over = false;
        const seen = new Map(); // watch id -> calls

        return {
            set(watches) {
                list = (watches || []).slice(0, 20);
                for (const id of Array.from(seen.keys())) if (!list.some((w) => w.id === id)) seen.delete(id);
                for (const watch of list) if (!seen.has(watch.id)) seen.set(watch.id, []);
                over = false;
            },
            list: () => list,
            wantsBeacons: () => list.some((w) => w.beacons === true),
            /** A call, when it is made and again when it is finished. */
            add(call) {
                let changed = false;
                for (const watch of list) {
                    if (call.kind === 'beacon' && watch.beacons !== true) continue;
                    const calls = seen.get(watch.id);
                    const at = calls.findIndex((c) => c.id === call.id);
                    if (at !== -1) {
                        calls[at] = call;
                        changed = true;
                    } else if (matches(watch.match, call)) {
                        calls.push(call);
                        changed = true;
                    }
                }
                return changed;
            },
            /** Nothing more will come: "exactly 1" can now be a yes. */
            done() { over = true; },
            clear() { seen.forEach((calls) => { calls.length = 0; }); over = false; },
            keep: () => list.filter((w) => w.acrossReloads === true).map((w) => ({ id: w.id, calls: seen.get(w.id) })),
            restore(kept) { for (const k of kept || []) if (seen.has(k.id)) seen.get(k.id).unshift(...k.calls); },
            results() {
                return list.map((watch) => {
                    const calls = seen.get(watch.id);
                    const left = calls.filter((c) => c.left !== false).length;
                    const lines = watch.checks.map((check) => {
                        const line = { text: describe(check), state: 'waiting', detail: '' };
                        const n = calls.length;
                        if (check.kind === 'count') {
                            const again = retries(calls);
                            const sent = `${n} sent${again > 0 ? `, ${again === 1 ? '1 of them a retry after a failure' : again + ' of them retries after a failure'}` : ''}`;
                            const want = Number(check.n);
                            const apart = n > 1 ? `, ${Math.max(0, calls[n - 1].at - calls[n - 2].at)} ms apart` : '';
                            if (check.op !== 'atLeast' && n > want) {
                                line.state = 'bad';
                                line.detail = `${sent}${apart}`;
                            } else if (check.op === 'atLeast' && n >= want) {
                                line.state = 'ok';
                                line.detail = sent;
                            } else {
                                const holds = check.op === 'exactly' || check.op === undefined ? n === want : check.op === 'atMost';
                                line.state = !over ? 'waiting' : holds ? 'ok' : 'bad';
                                line.detail = over ? sent : `${sent.replace(' sent', ' so far')}`;
                            }
                            return line;
                        }
                        const ready = calls.filter((c) => check.kind === 'body' || c.done === true);
                        const faults = ready.map((c) => wrong(check, c)).filter((t) => t !== null);
                        if (faults.length > 0) {
                            line.state = 'bad';
                            line.detail = faults[0] + (faults.length > 1 ? ` (${faults.length} calls)` : '');
                        } else if (ready.length > 0) {
                            line.state = 'ok';
                        } else {
                            line.state = over ? 'bad' : 'waiting';
                            line.detail = over ? 'No such call was made' : 'No call yet';
                        }
                        return line;
                    });
                    const state = lines.some((l) => l.state === 'bad') ? 'bad' : lines.every((l) => l.state === 'ok') ? 'ok' : 'waiting';
                    const note = calls.length > left ? `${left} of ${calls.length} left the browser; SpliceTap answered the rest` : '';
                    return { id: watch.id, name: watch.name, state, lines, note, calls: calls.map((c) => c.id) };
                });
            }
        };
    }

    const api = { createWatches, describe, matches, wrong };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapWatches = api;
})(typeof window !== 'undefined' ? window : globalThis);
