/**
 * SpliceTap side panel: are my mocks still like the real server? (feature 26)
 *
 * Off until asked for, and over when the panel closes. The page gets its mock
 * as always; after that, the same call is made once more from the page, with
 * its own session, and only the two answers' shapes are compared. Reads only:
 * GET, HEAD and GraphQL queries, once per mock and page load.
 */
(function (global) {
    'use strict';

    const { h, put, ask, dialog, toast, plural, pathOf, hostOf } = global.Kit;
    const Shape = global.SpliceTapShape;
    const { say, list } = global.SpliceTapDifferences;
    const FIXED = /^(?:cookie|origin|host|referer|content-length|user-agent|sec-.*)$/i;
    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);

    /** Does this call only read? A GraphQL call must say that all it holds are queries. */
    function reads(c) {
        if (c.method === 'GET' || c.method === 'HEAD') {
            const inUrl = global.SpliceTapMatcher.graphqlOperations(null, c.url);
            return inUrl.every((o) => o.type !== 'mutation');
        }
        if (c.method !== 'POST' || typeof c.body !== 'string') return false;
        const operations = global.SpliceTapMatcher.graphqlOperations(c.body, c.url);
        return operations.length > 0 && operations.every((o) => o.type === 'query');
    }

    /** The answer of a rule a call got: the rule's own object, to read and to change. */
    function answerOf(rule, name) {
        const r = rule.response || {};
        return (name && (r.variants || []).find((v) => v.name === name)) || r;
    }
    const textOf = (answer) => (typeof answer.bodyText === 'string' ? answer.bodyText : typeof answer.body === 'string' ? answer.body : answer.body && typeof answer.body === 'object' ? JSON.stringify(answer.body) : null);

    /** A copy of the rule with one difference taken from the real answer, or null: then it is for a person. */
    function taken(rule, name, real, difference) {
        const next = JSON.parse(JSON.stringify(rule));
        const answer = answerOf(next, name);
        if (difference.kind === 'status') { answer.statusCode = real.status; delete answer.statusText; return next; }
        if (difference.kind === 'content') {
            const headers = Object.fromEntries(Object.entries(answer.headers || {}).filter(([k]) => k.toLowerCase() !== 'content-type'));
            answer.headers = Object.assign(headers, { 'Content-Type': real.type });
            return next;
        }
        if (answer.file || (next.response.mode && next.response.mode !== 'static')) return null;
        const text = textOf(answer);
        const now = text && Shape.take(text, real.text, difference);
        if (!now) return null;
        if (typeof answer.body === 'string') answer.body = now;
        else { answer.body = JSON.parse(now); answer.bodyText = now; }
        return next;
    }

    function create({ world, feed, changed, refresh, openEditor }) {
        let on = null;             // { rule } | { group } | {}
        let load = -1;
        let asked = new Set();
        const rows = new Map();    // rule id + answer -> what came of it
        let line = Promise.resolve();
        const box = h('div', { class: 'stack' });
        let showing = false;
        let values = false;

        const ruleOf = (id) => world.rules.find((r) => r.id === id);
        const wanted = (c) => c.done && !c.failed && c.left === false && c.rule && c.rule.type === 'mock' && !c.rule.by
            && (!on.rule || on.rule === c.rule.id) && (!on.group || (ruleOf(c.rule.id) || {}).groupId === on.group);

        function look() {
            if (!on) return;
            if (load !== feed.loads) { load = feed.loads; asked = new Set(); }
            for (const c of feed.list()) {
                if (!wanted(c)) continue;
                const key = `${c.rule.id} ${c.rule.answer || ''}`;
                if (asked.has(key)) continue;
                asked.add(key);
                // One at a time: a check is no load test.
                line = line.then(() => (on ? compare(c, key) : undefined)).catch(() => undefined);
            }
        }

        async function compare(brief, key) {
            const c = await feed.get(brief.id);
            if (!c || !on) return;
            const row = { key, rule: c.rule.id, now: c.rule.now === true, answer: c.rule.answer, name: c.rule.name, call: `${c.method} ${pathOf(c.url)}`, differences: [], note: '' };
            if (!reads(c)) {
                row.state = 'skipped';
                row.note = 'Not asked: this call may change something on the server.';
            } else if (c.text === undefined && c.method !== 'HEAD') {
                row.state = 'skipped';
                row.note = 'Not compared: this mock is not text.';
            } else {
                const real = await feed.sendAgain(c.id, { url: c.url, method: c.method, headers: Object.fromEntries(Object.entries(c.headers || {}).filter(([k]) => !FIXED.test(k))), body: c.body, credentials: c.credentials });
                const type = String((real.headers && real.headers['content-type']) || '');
                if (real.failed || (real.status && real.text === undefined && c.method !== 'HEAD')) Object.assign(row, { state: 'could-not', note: real.failed || 'The real answer is not text, or is too large.' });
                else {
                    row.real = { status: real.status, type, text: real.text || '' };
                    const result = Shape.compareAnswers({ status: c.status, type: (c.headers2 || {})['content-type'], text: c.text || '' }, row.real, { values, ignore: (world.work && world.work.ignored && world.work.ignored[c.rule.id]) || [] });
                    Object.assign(row, { state: !result.could ? 'could-not' : result.differences.length > 0 ? 'differs' : 'same', note: result.note, differences: result.differences, ms: real.ms });
                }
            }
            rows.set(key, row);
            draw();
            changed();
        }

        const count = (state) => Array.from(rows.values()).filter((r) => r.state === state).length;
        const summary = () => (rows.size === 0 ? 'Waiting for a call that a mock answers. Reload the page to check them all.' : [`${plural(count('differs'), 'mock')} of ${rows.size} differ${count('differs') === 1 ? 's' : ''} from the real server`, count('could-not') > 0 && `${count('could-not')} could not be compared`, count('skipped') > 0 && `${count('skipped')} not asked`].filter(Boolean).join(', ') + '.');

        function drop(row, d) {
            row.differences = row.differences.filter((x) => x !== d);
            if (row.differences.length === 0) row.state = 'same';
            draw();
            changed();
        }
        async function take(row, d) {
            const rule = ruleOf(row.rule);
            const next = rule && taken(rule, row.answer, row.real, d);
            if (!next) { toast(row.now ? 'Keep this rule first: it is only for now.' : 'This one is for you: the rule is open, with the real answer next to it.'); if (rule) edit(row); return; }
            if (!await ask({ type: 'saveRule', rule: next })) return;
            toast(`"${rule.name}" has it now.`, { undo: () => ask({ type: 'saveRule', rule }).then(refresh) });
            drop(row, d);
            refresh();
        }
        const edit = (row) => { const open = box.closest('dialog'); if (open) open.close(); openEditor({ ruleId: row.rule, referenceBody: row.real && row.real.text }); };

        function draw() {
            if (!showing) return;
            const order = ['differs', 'could-not', 'skipped', 'same'];
            const all = Array.from(rows.values()).sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
            put(box, h('p', { role: 'status', id: 'againstSaid' }, summary()), h('label', {}, h('input', { type: 'checkbox', id: 'againstValues', checked: values, onchange: (e) => { values = e.target.checked; asked = new Set(); rows.clear(); look(); draw(); changed(); } }), ' Compare the values too, not only the shape'), h('ul', { class: 'plain stack' }, all.map((r) => h('li', { class: `card stack${r.state === 'differs' ? ' caution' : ''}` },
                h('div', { class: 'bar' }, h('strong', {}, r.name, r.answer ? `, ${r.answer}` : ''), h('span', { class: 'chip' }, { same: 'Same shape', differs: plural(r.differences.length, 'difference'), 'could-not': 'Could not compare', skipped: 'Not asked' }[r.state])),
                h('p', { class: 'mono hint' }, r.call), r.note && h('p', {}, r.note),
                r.differences.length > 0 && list(r.differences, (d) => [
                    btn(d.kind === 'null' ? 'Make one null' : d.kind === 'maybe' ? 'Leave it out of one' : d.kind === 'gone' ? 'Take it out of mine' : 'Take the real one', () => take(r, d), { 'aria-label': `Take: ${say(d)}` }),
                    btn('Keep mine', () => drop(r, d), { 'aria-label': `Keep mine: ${d.path}` }),
                    btn('Always ignore', async () => { if (await ask({ type: 'ignoreDifference', key: r.rule, path: d.path })) { drop(r, d); refresh(); } }, { class: 'btn quiet', 'aria-label': `Always ignore ${d.path}` })
                ]),
                r.ms !== undefined && h('p', { class: 'hint' }, `The real server took ${r.ms} ms. One call proves nothing about speed.`)))));
        }

        async function show() {
            showing = true;
            draw();
            await dialog({ title: 'My mocks and the real server', wide: true, body: box, buttons: [{ text: 'Close', value: null, primary: true }] });
            showing = false;
        }
        function start(scope) {
            on = scope || {};
            load = feed.loads;
            asked = new Set();
            rows.clear();
            look();
            changed();
            toast(`Also asking ${hostOf(feed.url) || 'the real server'}, reads only. The page still gets your mocks.`, { undoText: 'Reload the page', undo: () => global.chrome.tabs.reload(feed.tabId) });
        }
        function stop() { on = null; rows.clear(); changed(); }

        async function choose() {
            const groups = world.groups.filter((g) => world.rules.some((r) => r.groupId === g.id && r.type === 'mock'));
            if (groups.length === 0) { start({}); return; }
            const scenario = world.tab && world.tab.scenario;
            const pick = h('select', { id: 'againstScope' }, h('option', { value: '' }, scenario ? `Every mock of "${scenario.name}"` : 'Every mock that is on here'), groups.map((g) => h('option', { value: g.id }, `The group "${g.name}"`)));
            if (await dialog({ title: 'Also ask the real server', body: [h('p', { class: 'hint' }, 'The page still gets your mocks. Each is compared once per page load, by its fields and their types.'), h('div', { class: 'field' }, h('label', { for: 'againstScope' }, 'For'), pick)], buttons: [{ text: 'Cancel', value: null }, { text: 'Start', value: true, primary: true }] })) start(pick.value ? { group: pick.value } : {});
        }

        return {
            look, start, stop, show,
            strip: () => (on ? summary() : ''),
            state: () => !!on,
            tool: () => h('section', { class: 'card stack' }, h('h2', {}, 'Are my mocks still right?'), h('p', { class: 'hint' }, 'Asks the real server for what your mocks answer, and shows where its fields changed. Only calls that read are sent.'),
                h('div', { class: 'bar' }, on ? [btn('Show', show), btn('Stop asking', stop, { id: 'againstStop' })] : btn('Also ask the real server', choose, { id: 'againstStart' })))
        };
    }

    global.SpliceTapAgainst = { create, reads, taken };
})(typeof window !== 'undefined' ? window : globalThis);
