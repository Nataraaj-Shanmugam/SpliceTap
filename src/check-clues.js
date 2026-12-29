/**
 * SpliceTap: what the page check says about a case (feature 23; UMD, pure).
 *
 * Three words only, each with the sentence that is its evidence: "Look here",
 * "Nothing noticed", "Could not run". A clue says where to look; it never says
 * a screen is good.
 *
 * A probe (content/check-probe.js) is { url, title, text, headings, alerts,
 * loading, odd, blocks, height }.
 */
(function (global) {
    'use strict';

    const WORDS = { LOOK: 'Look here', FINE: 'Nothing noticed', NOT: 'Could not run' };
    const squeeze = (text) => String(text || '').replace(/\s+/g, ' ').trim();
    const quote = (text) => `"${squeeze(text).slice(0, 80)}"`;

    /** Shown text without the areas the person said change by themselves. */
    function textOf(probe, ignore) {
        const skip = new Set(ignore || []);
        if (skip.size === 0 || !Array.isArray(probe.blocks)) return squeeze(probe.text);
        return squeeze(probe.blocks.filter((b) => !skip.has(b.at)).map((b) => b.text).join(' '));
    }

    /** What the second load shows differently from the first: "this page changes by itself". */
    function changesItself(first, second, ignore) {
        const skip = new Set(ignore || []);
        const by = (probe) => { const m = new Map(); for (const b of probe.blocks || []) if (!skip.has(b.at)) m.set(b.at, squeeze(b.text)); return m; };
        const [a, b] = [by(first), by(second)];
        const areas = [];
        for (const [at, was] of a) if (b.get(at) !== was) areas.push({ at, was: was.slice(0, 120), now: (b.get(at) || '').slice(0, 120) });
        for (const [at, now] of b) if (!a.has(at)) areas.push({ at, was: '', now: now.slice(0, 120) });
        const lines = (list) => (list || []).map(squeeze).filter(Boolean).join('|');
        const headings = lines(first.headings) !== lines(second.headings) || lines(first.alerts) !== lines(second.alerts);
        return { same: areas.length === 0 && !(headings && skip.size === 0), areas: areas.slice(0, 50) };
    }

    const newOnes = (list, before) => (list || []).filter((x) => !(before || []).includes(x));

    /**
     * `c`: { group: the state's group ('Refused', 'Lost', 'Slow', 'Wrong',
     * 'Empty', 'GraphQL'), state, reached, base, probe, early (Slow: the page
     * 1 s into the wait), errors, baseErrors, repeating, nothingToEmpty,
     * storageDiffers, elsewhere, ignore }
     * -> { word, clues: [sentence], notes: [sentence] }
     */
    function judge(c) {
        const notes = [];
        if (c.storageDiffers) notes.push('It started from a different state: the page had changed its stored data');
        const not = (why) => ({ word: WORDS.NOT, clues: [why], notes });
        if (c.problem) return not(c.problem);
        if (c.nothingToEmpty) return not('There is nothing to empty: this answer has no list');
        if (!c.reached) return not('The page did not make this call this time');
        if (!c.probe) return not('The page could not be read');
        const base = textOf(c.base, c.ignore);
        const now = textOf(c.probe, c.ignore);
        const clues = [];
        const loadingNow = newOnes(c.probe.loading, c.base.loading);
        if (c.elsewhere) clues.push(`The page moved to another address: ${c.elsewhere}`);
        if (base.length > 0 && now.length < base.length * 0.1) clues.push(now.length === 0 ? 'The page shows no text at all' : `Almost all text is gone: ${now.length} characters instead of ${base.length}`);
        const errors = newOnes(c.errors, c.baseErrors);
        if (errors.length > 0) clues.push(`An error nobody caught: ${quote(errors[0])}`);
        const odd = newOnes(c.probe.odd, c.base.odd);
        if (odd.length > 0) clues.push(`The page shows ${quote(odd[0])}`);
        if (c.repeating) clues.push('The page keeps trying for 30 seconds');
        else if (loadingNow.length > 0 && c.group !== 'Slow') clues.push(`It still says it is loading, 5 seconds after everything stopped: ${quote(loadingNow[0])}`);
        const same = now === base && squeeze((c.probe.alerts || []).join(' ')) === squeeze((c.base.alerts || []).join(' '));
        if (c.group === 'Slow') {
            if (c.early && textOf(c.early, c.ignore) === textOf(c.before || { text: '' }, c.ignore) && newOnes(c.early.loading, (c.before && c.before.loading) || []).length === 0 && (c.early.loading || []).length === 0) {
                clues.push('Nothing on the page changed in the first second of the wait');
            }
            if (loadingNow.length > 0 && !c.repeating) clues.push(`It still says it is loading after the answer came: ${quote(loadingNow[0])}`);
        } else if (c.group === 'Empty') {
            if (now.length < base.length && !clues.length) {
                const before = new Set(base.split(/(?<=[.!?])\s|\s{2,}/));
                const fresh = (c.probe.blocks || []).some((b) => !(c.ignore || []).includes(b.at) && squeeze(b.text) !== '' && !(c.base.blocks || []).some((x) => squeeze(x.text) === squeeze(b.text)));
                if (!fresh && before.size > 0) clues.push('The list is gone and nothing says that it is empty');
            }
        } else if (same && !c.repeating) clues.push('The call failed and the page looks the same: nothing says so');
        return { word: clues.length > 0 ? WORDS.LOOK : WORDS.FINE, clues, notes };
    }

    // --- When a page has settled ----------------------------------------------------------

    /**
     * How long to wait for the page to try again, after `times` (when each try
     * of the call failed): 4 s after the first, then twice the last gap and a
     * second. Common retry code waits 1, 2, then 4 s.
     */
    function waitForRepeat(times) {
        if (times.length < 2) return 4000;
        return 2 * (times[times.length - 1] - times[times.length - 2]) + 1000;
    }

    // --- Which hosts belong to the site ------------------------------------------------------

    const SECOND = new Set(['co', 'com', 'net', 'org', 'gov', 'ac', 'edu', 'gob', 'or', 'ne', 'bank', 'fin', 'nic', 'res', 'firm', 'gen', 'ind']);
    const SHARED = /(?:^|\.)(?:github\.io|gitlab\.io|vercel\.app|netlify\.app|pages\.dev|workers\.dev|web\.app|firebaseapp\.com|herokuapp\.com|azurewebsites\.net|cloudfront\.net|amazonaws\.com|onrender\.com|surge\.sh)$/;
    /** The part of a host a company owns: api.shop.co.in -> shop.co.in. */
    function ownedPart(host) {
        const name = String(host || '').toLowerCase().replace(/:\d+$/, '');
        if (/^[\d.]+$/.test(name) || name.startsWith('[') || !name.includes('.')) return name;
        const parts = name.split('.');
        if (SHARED.test(name) && name !== 'github.io') return parts.slice(-3).join('.');
        const keep = parts.length > 2 && parts[parts.length - 1].length === 2 && SECOND.has(parts[parts.length - 2]) ? 3 : 2;
        return parts.slice(-keep).join('.');
    }
    const sameCompany = (a, b) => ownedPart(a) !== '' && ownedPart(a) === ownedPart(b);

    /**
     * The calls of the first load as rows, with what is ticked at first.
     * calls: [{ key, method, url, at, status, response }] in order.
     */
    function rowsOf(calls, siteHost, deps) {
        const { looksLikeSignIn, operations } = deps;
        const rows = new Map();
        for (const call of calls) {
            const had = rows.get(call.key);
            if (had) {
                had.times.push(call.at);
                continue;
            }
            let host = '';
            try { host = new URL(call.url).host; } catch (e) { /* unknown */ }
            const names = operations ? operations(call) : [];
            const reads = /^(?:GET|HEAD|OPTIONS)$/.test(call.method) || (names.length > 0 && names.every((o) => o.type === 'query'));
            rows.set(call.key, {
                key: call.key, method: call.method, url: call.url, host, times: [call.at], status: call.status, name: names.map((o) => o.name).filter(Boolean).join(', '),
                why: !call.response ? 'Its answer could not be recorded' : !sameCompany(host, siteHost) ? 'Another company' : looksLikeSignIn(call.url) ? 'Sign-in' : !reads ? 'It writes' : ''
            });
        }
        return Array.from(rows.values(), (row) => {
            // Three or more, evenly spaced: the page asks again and again.
            const gaps = row.times.slice(1).map((t, i) => t - row.times[i]);
            if (!row.why && gaps.length >= 2 && Math.min(...gaps) > 500 && Math.max(...gaps) < Math.min(...gaps) * 1.5) row.why = 'It repeats by itself';
            const { times, ...out } = row;
            return Object.assign(out, { made: times.length, tick: row.why === '' });
        });
    }

    /**
     * Two runs' calls: [{ now, was }], with `new` and `gone` ones, and for a gone
     * one the new one most like it, to ask "same call?".
     */
    function compareCalls(was, now) {
        const keys = new Set(now.map((r) => r.key));
        const before = new Set(was.map((r) => r.key));
        const gone = was.filter((r) => !keys.has(r.key));
        const fresh = now.filter((r) => !before.has(r.key));
        const words = (url) => { try { return new URL(url).pathname.split(/[/._-]+/).filter(Boolean); } catch (e) { return []; } };
        return {
            fresh, gone: gone.map((g) => {
                const own = words(g.url);
                const like = fresh.filter((f) => f.method === g.method).map((f) => { const other = words(f.url); return { f, score: own.filter((w) => other.includes(w)).length / Math.max(1, own.length, other.length) }; }).sort((x, y) => y.score - x.score)[0];
                return { row: g, like: like && like.score >= 0.5 ? like.f.key : null };
            })
        };
    }

    const api = { WORDS, judge, changesItself, textOf, waitForRepeat, ownedPart, sameCompany, rowsOf, compareCalls };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapCheckClues = api;
})(typeof window !== 'undefined' ? window : globalThis);
