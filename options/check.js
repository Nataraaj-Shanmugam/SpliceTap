/**
 * SpliceTap: "Check this page" (feature 23), the screen beside the page being
 * checked. The run itself is service_worker/sweep.js; this asks how it goes
 * once a second, which also keeps the worker awake.
 */
(function () {
    'use strict';

    const { h, $, put, ask, send, theme, toast, plural, pathOf, hostOf, day, confirm, save } = window.Kit;
    const Faults = window.SpliceTapFaults;
    const params = new URLSearchParams(window.location.search);
    const tabId = params.has('tab') ? Number(params.get('tab')) : null;
    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);
    const box = $('box');
    const say = (text) => { if ($('said').textContent !== text) $('said').textContent = text; };
    const STATES = ['500', 'slow', 'empty'];
    const SECONDS = { Slow: 15, Empty: 6 };
    const label = (id) => (Faults.find(id) || { label: id }).label;
    const nameOf = (row) => `${row.method} ${row.name || pathOf(row.url)}`;
    const wordClass = (word) => (word === 'Look here' ? 'look' : word === 'Could not run' ? 'hint' : '');
    let check = null;
    let phase = '';

    // --- Pictures, from the file store ------------------------------------------------------------

    const urls = new Map();
    let storing = null;
    const store = () => storing || (storing = window.SpliceTapStore ? Promise.resolve(window.SpliceTapStore) : import(chrome.runtime.getURL('src/body-store.js')).then((m) => ({ store: new m.BodyStore(), toBase64: m.toBase64 })));
    async function blobOf(id) { const found = id && await (await store()).store.load('pictures', id); return found ? new Blob([found.bytes], { type: found.type }) : null; }
    async function urlOf(id) {
        if (!id) return null;
        if (!urls.has(id)) urls.set(id, blobOf(id).then((b) => (b ? URL.createObjectURL(b) : null)));
        return urls.get(id);
    }
    const picture = (id, alt, cls) => { const img = h('img', { alt, class: cls, loading: 'lazy' }); urlOf(id).then((u) => { if (u) img.src = u; else img.replaceWith(h('span', { class: 'empty' })); }); return img; };

    // --- Before it starts ---------------------------------------------------------------------------

    async function start() {
        const got = await ask({ type: 'prepareCheck', tabId });
        if (!got) { say('This page cannot be checked. Open the page of a site, and start again from there.'); return; }
        if (got.running) { poll(); return; }
        const saved = ((await send({ type: 'listChecks' })) || {}).checks || [];
        const same = saved.filter((c) => c.saved && c.host === got.page.host);
        const again = h('select', { id: 'again' }, h('option', { value: '' }, 'A new check'), same.map((c) => h('option', { value: c.id }, `Again: ${c.name}, against what was recorded then`)));
        put(box, h('p', {}, h('strong', {}, got.page.title || got.page.host), ' ', h('span', { class: 'hint mono' }, got.page.url)),
            h('div', { class: 'facts' },
                h('div', { class: 'card' }, h('h2', {}, 'How often it is loaded'), h('p', {}, 'Twice to learn its calls. Then once for each case you pick: a call that fails, is slow, or comes back empty. A few more when a case has to be done again.')),
                h('div', { class: 'card' }, h('h2', {}, 'How long'), h('p', {}, 'About ten seconds a case. You see the minutes before the cases start. The window has to stay in view all that time.')),
                h('div', { class: 'card' }, h('h2', {}, 'What is real'), h('p', {}, 'The page, its scripts and its pictures are real each time, and the first load has all the effects of a normal reload. After it, data calls are answered from what was recorded, and nothing the page writes reaches a server. A call that changes data although it only reads cannot be recognised.')),
                h('div', { class: 'card' }, h('h2', {}, 'What is closed or stopped'), h('p', {}, `The page moves to a window of its own and back at the end. A form that is filled in and not saved is lost. Live connections are off. While it runs, background work of ${got.page.host} cannot send.`))),
            got.others.length > 0 && h('div', { class: 'card caution stack', id: 'others' }, h('p', {}, `${plural(got.others.length, 'other tab')} of this site ${got.others.length === 1 ? 'is' : 'are'} open. They share stored data with the check and could be signed out by it, so they are closed first and opened again after.`), h('ul', {}, got.others.map((t) => h('li', {}, `${t.title || ''} ${pathOf(t.url)}`)))),
            same.length > 0 && h('div', { class: 'field' }, h('label', { for: 'again' }, 'Which check'), again),
            h('div', { class: 'bar' }, btn(got.others.length > 0 ? `Close ${got.others.length === 1 ? 'it' : `these ${got.others.length}`} and start` : 'Start', async (e) => {
                e.target.disabled = true;
                const s = window.screen;
                const wide = s.availWidth >= 1500;
                // Side by side where there is room, so that neither covers the other.
                if (wide) { const w = await chrome.windows.getCurrent(); await chrome.windows.update(w.id, { state: 'normal', left: s.availLeft || 0, top: s.availTop || 0, width: Math.round(s.availWidth * 0.4), height: s.availHeight }).catch(() => undefined); }
                const place = wide ? { left: (s.availLeft || 0) + Math.round(s.availWidth * 0.4), top: s.availTop || 0, width: Math.round(s.availWidth * 0.6), height: s.availHeight } : undefined;
                if (await ask({ type: 'startCheck', tabId, close: got.others.map((t) => t.id), check: again.value || undefined, place })) poll(); else e.target.disabled = false;
            }, { class: 'btn primary', id: 'start' })), guided(got.page));
        say('');
    }

    /** States behind clicks: armed here, reached by the person. */
    function guided(page) {
        const state = h('select', { id: 'guideState' }, Faults.FAULTS.filter((f) => !f.graphql).map((f) => h('option', { value: f.id }, f.label)));
        const url = h('input', { type: 'text', id: 'guideUrl', value: `*://${page.host}/*`, dir: 'ltr', style: 'flex:1;min-width:200px' });
        const method = h('select', { id: 'guideMethod' }, ['*', 'POST', 'PUT', 'PATCH', 'DELETE', 'GET'].map((m) => h('option', { value: m }, m === '*' ? 'Any method' : m)));
        const out = h('p', { role: 'status', id: 'guided' });
        const shots = h('div', { class: 'two' });
        const arm = async () => {
            const got = await ask({ type: 'guide', tabId, state: state.value, match: { url: url.value.trim(), method: method.value } });
            if (!got) return;
            await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
            put(out, `Armed: the next call to ${url.value} gets "${label(state.value)}". ${got.reaches ? 'It does reach the server. ' : 'It is caught before it leaves. '}Now press Save, or whatever makes that call, on the page. The pictures come here by themselves.`);
            const mine = state.value;
            const options = Array.from(state.options);
            state.value = options[(state.selectedIndex + 1) % options.length].value;
            // Asked until its pictures are there, or another one is got ready.
            for (;;) {
                await new Promise((r) => setTimeout(r, 1000));
                const { guided: now } = (await send({ type: 'getGuided' })) || {};
                if (!shots.isConnected || !now || now.id !== got.id) return;
                if (!now.done) continue;
                const fault = Faults.find(mine);
                put(out, now.picture || now.other ? `Done: ${label(mine)}. A page that copes: ${fault.good} Next: ${label(state.value)}.` : `Done: ${label(mine)}. Chrome allowed no picture of this page. Next: ${label(state.value)}.`);
                shots.prepend(...[[now.other, fault.group === 'Slow' ? 'while it waits' : 'one second after'], [now.picture, 'when it had settled']].filter(([id]) => id).map(([id, when]) => h('figure', {}, picture(id, `The page with "${label(mine)}", ${when}`), h('figcaption', { class: 'hint' }, `${label(mine)}, ${when}`))));
                return;
            }
        };
        return h('details', { class: 'card' }, h('summary', {}, 'A state behind a click: a dialog, the third step of a form'), h('div', { class: 'stack' }, h('p', { class: 'hint' }, 'These are not checked by themselves. Choose what goes wrong and press the button on the page: the call goes wrong before it leaves, each time the page tries it, until the pictures are taken. Then go on with the next.'),
            h('div', { class: 'bar' }, h('label', { for: 'guideMethod', class: 'sr' }, 'Method'), method, h('label', { for: 'guideUrl', class: 'sr' }, 'Which call'), url, h('label', { for: 'guideState', class: 'sr' }, 'What goes wrong'), state, btn('Get it ready', arm, { id: 'arm' })), out, shots));
    }

    // --- While it runs ----------------------------------------------------------------------------------

    let timer = null;
    let drawn = '';
    async function poll(id) {
        clearTimeout(timer);
        const got = await send({ type: 'getCheck', id: id || (check && check.id) || undefined });
        if (got && got.check) {
            check = got.check;
            const step = got.step;
            const now = step ? step.phase : 'over';
            const key = JSON.stringify([now, step && step.state, step && step.covered, check.runs && check.runs[0] && check.runs[0].cells.filter((c) => c.word).length, now === 'over' && check.marks]);
            if (key !== drawn) {
                const before = phase;
                drawn = key;
                phase = now;
                if (now === 'choose') { if (before !== 'choose') choose(); } else if (now === 'cases') running(step); else if (now === 'over') { over(); return; } else first(step);
            }
        }
        timer = setTimeout(poll, 1000);
    }
    const covered = (step) => step.covered && h('p', { class: 'card bad', role: 'alert', id: 'covered' }, 'Uncover the check window. Chrome does not show a page that is hidden, so the check waits and does that case again.');
    const stopBar = (step, ...more) => h('div', { class: 'bar' }, more, btn(step.state === 'paused' ? 'Go on' : 'Pause', () => ask({ type: 'pauseCheck', on: step.state !== 'paused' }).then(() => { drawn = ''; poll(); }), { id: 'pause' }), btn('Stop', () => ask({ type: 'stopCheck' }).then(() => poll()), { id: 'stop' }));
    function first(step) {
        say('Loading the page twice, to learn its calls.');
        put(box, covered(step), h('progress', { 'aria-label': 'Learning the calls of the page' }), stopBar(step));
    }

    // --- Choosing the cases --------------------------------------------------------------------------------

    function choose() {
        const rows = check.rows || [];
        const states = new Set(check.states && check.states.length > 0 ? check.states : STATES);
        const ticked = new Set(rows.filter((r) => r.tick).map((r) => r.key));
        const ignore = new Set(check.ignore || []);
        const covers = h('input', { type: 'text', id: 'covers', value: (check.covers || []).join(', '), dir: 'ltr', placeholder: '.account-number, #address' });
        const long = h('input', { type: 'checkbox', id: 'long', checked: check.long === true, onchange: () => count() });
        const said = h('p', { role: 'status', id: 'count' });
        const go = btn('Check them', async () => {
            const answer = await ask({ type: 'runCases', rows: rows.filter((r) => ticked.has(r.key)).map((r) => r.key), states: Array.from(states), ignore: Array.from(ignore), long: long.checked, covers: covers.value.split(',').map((x) => x.trim()).filter(Boolean) });
            if (answer) poll();
        }, { class: 'btn primary', id: 'go' });
        const count = () => {
            const n = ticked.size * states.size;
            const secs = ticked.size * Array.from(states).reduce((sum, s) => sum + (SECONDS[(Faults.find(s) || {}).group] || 10) + (long.checked ? 4 : 0), 0);
            said.textContent = `${plural(ticked.size, 'call')} in ${plural(states.size, 'state')}: ${plural(n, 'case')}, your page is loaded about ${n + Math.ceil(n / 10)} more times. Keep the window in view for about ${plural(Math.max(1, Math.round(secs / 60)), 'minute')}.${n > 60 ? ' At most 60 at a time: untick some.' : ''}`;
            go.disabled = n === 0 || n > 60;
        };
        const more = Faults.FAULTS.filter((f) => !STATES.includes(f.id) && !states.has(f.id));
        const stateBox = (id) => h('label', {}, h('input', { type: 'checkbox', value: id, checked: states.has(id), onchange: (e) => { if (e.target.checked) states.add(id); else states.delete(id); count(); } }), ` ${label(id)}`);
        const stateBoxes = h('div', { class: 'bar', id: 'states' }, Array.from(new Set(STATES.concat(Array.from(states))), stateBox));
        say('');
        put(box, h('p', {}, `The page made ${plural(rows.length, 'call')}. Calls that only read, from the site itself, are ticked.`),
            check.changedItself && (check.changes || []).length > 0 && h('fieldset', { class: 'card caution', id: 'changes' }, h('legend', {}, 'This page changes by itself'), h('p', {}, 'These parts were different on the second load, with nothing broken. Tick the ones to leave out of the comparison, such as a clock or an advert. If the page looks wrong altogether, stop here.'),
                check.changes.map((a) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', checked: ignore.has(a.at), onchange: (e) => { if (e.target.checked) ignore.add(a.at); else ignore.delete(a.at); } }), ` "${a.was || 'nothing'}" became "${a.now || 'nothing'}"`))),
            compared(), h('fieldset', { class: 'card' }, h('legend', {}, 'States'), stateBoxes, h('div', { class: 'bar' }, h('label', { for: 'addState' }, 'Add another'), h('select', { id: 'addState', onchange: (e) => { if (!e.target.value) return; states.add(e.target.value); stateBoxes.append(stateBox(e.target.value)); e.target.selectedOptions[0].remove(); e.target.value = ''; count(); } }, h('option', { value: '' }, 'Choose'), more.map((f) => h('option', { value: f.id }, f.label))))),
            h('div', { class: 'scroll-x' }, h('table', { id: 'rows' }, h('thead', {}, h('tr', {}, h('th', {}, h('span', { class: 'sr' }, 'Check it')), h('th', {}, 'Call'), h('th', {}, 'From'), h('th', {}, 'Note'))), h('tbody', {}, rows.filter((r) => !r.gone).map((r) => h('tr', {},
                h('td', {}, h('input', { type: 'checkbox', checked: ticked.has(r.key), disabled: !!r.fresh || !!r.kept || r.why === 'Its answer could not be recorded', 'aria-label': `Check ${nameOf(r)}`, onchange: (e) => { if (e.target.checked) ticked.add(r.key); else ticked.delete(r.key); count(); } })),
                h('td', { class: 'mono' }, nameOf(r), r.made > 1 ? ` ×${r.made}` : ''), h('td', {}, r.host), h('td', { class: 'hint' }, r.why || '')))))),
            h('div', { class: 'field' }, h('label', { for: 'covers' }, 'Cover these parts in every picture'), covers, h('span', { class: 'hint' }, 'CSS selectors, with commas between. Password fields are always covered.')),
            h('label', {}, long, ' The whole page: up to six pictures a case, a screen at a time'),
            said, h('div', { class: 'bar' }, go, btn('Stop', () => ask({ type: 'stopCheck' }).then(() => poll()))));
        count();
    }
    /** What a run against an old recording found new or gone. */
    function compared() {
        const c = check.compared;
        if (!c || (c.fresh.length === 0 && c.gone.length === 0)) return null;
        return h('div', { class: 'card stack', id: 'compared' }, c.fresh.length > 0 && h('p', {}, `New, not covered: ${c.fresh.map(nameOf).join(', ')}`), c.gone.map((g) => {
            const like = c.fresh.find((f) => f.key === g.like);
            return h('div', { class: 'bar' }, h('span', {}, `No longer made: ${nameOf(g.row)}.`), like && h('span', {}, `Is ${nameOf(like)} the same call?`), like && btn('Same call', async (e) => { if (await ask({ type: 'saveCheck', id: check.id, join: { [g.row.key]: like.key } })) { e.target.closest('.bar').textContent = `${nameOf(like)} takes over what you marked for it.`; } }));
        }));
    }

    // --- The grid -------------------------------------------------------------------------------------------------

    const cellAt = (run, key, state) => run && run.cells.find((c) => c.key === key && c.state === state);
    function grid(run) {
        const rows = check.rows.filter((r) => run.cells.some((c) => c.key === r.key));
        const states = Array.from(new Set(run.cells.map((c) => c.state)));
        return h('div', { class: 'scroll-x' }, h('table', { class: 'grid', id: 'grid' }, h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Call'), states.map((s) => h('th', { scope: 'col' }, label(s))))), h('tbody', {}, rows.map((r) => h('tr', {}, h('th', { scope: 'row', class: 'mono' }, nameOf(r)), states.map((s) => {
            const c = cellAt(run, r.key, s);
            const mark = check.marks && check.marks[`${r.key}|${s}`];
            return h('td', {}, c && (c.word ? h('button', { type: 'button', class: 'case', 'data-case': `${r.key}|${s}`, onclick: () => one(run, r, s) }, c.picture ? picture(c.picture, '') : h('span', { class: 'empty' }), h('span', { class: wordClass(c.word) }, c.word), h('span', { class: 'sr' }, `, ${nameOf(r)}, ${label(s)}`), mark && mark.mark && h('span', { class: 'hint' }, mark.mark === 'bug' ? '. Bug' : '. OK')) : h('span', { class: 'hint' }, 'Waiting')));
        }))))));
    }
    function running(step) {
        const run = check.runs[0];
        const done = run.cells.filter((c) => c.word).length;
        const timed = run.cells.filter((c) => c.ms);
        const left = run.cells.length - done;
        const each = timed.length >= 3 ? timed.reduce((a, c) => a + c.ms, 0) / timed.length / 1000 : 10;
        say(step.state === 'paused' ? `Paused at ${done} of ${run.cells.length}.` : `${done} of ${plural(run.cells.length, 'case')}. About ${plural(Math.max(1, Math.round(left * each / 60)), 'minute')} left. Keep the check window in view.`);
        put(box, covered(step), h('progress', { value: done, max: run.cells.length, 'aria-label': 'Cases done' }), stopBar(step), grid(run));
    }

    // --- The result --------------------------------------------------------------------------------------------------

    function over() {
        const run = check.runs && check.runs[0];
        $('title').textContent = check.name || 'Check this page';
        if (check.nothing || check.problem || !run) {
            say('');
            put(box, h('p', { class: `card${check.nothing ? '' : ' bad'}`, id: 'problem' }, check.nothing || check.problem || 'This check has no cases yet.'), h('div', { class: 'bar' }, btn('Start again', rerun)));
            return;
        }
        const n = (word) => run.cells.filter((c) => c.word === word).length;
        const name = h('input', { type: 'text', id: 'name', value: check.name || '', maxlength: 100, 'aria-label': 'Name of this check' });
        const uncovered = notCovered();
        say(`Look here: ${n('Look here')}. Nothing noticed: ${n('Nothing noticed')}. Could not run: ${n('Could not run')}.${run.ended && run.ended !== 'done' ? ` ${run.ended}.` : ''}`);
        put(box, h('p', { class: 'hint' }, `${day(run.at)}. "Look here" is a clue, and "Nothing noticed" does not say that a screen is good. Look at the pictures.`),
            h('div', { class: 'bar' }, name, btn(check.saved ? 'Rename' : 'Keep it', async () => { const a = await ask({ type: 'saveCheck', id: check.id, name: name.value, keep: true }); if (a) { check = a.check; toast('Kept. It is under Page checks in the manager.'); over(); } }, { class: 'btn primary', id: 'keep' }), btn('Run it again', rerun, { id: 'rerun' }), btn('Save as a file', exportIt, { id: 'export' })),
            grid(run), uncovered.length > 0 && h('details', { class: 'card' }, h('summary', {}, `Not covered: ${uncovered.length}`), h('ul', {}, uncovered.map((t) => h('li', {}, t)))),
            check.first && h('details', { class: 'card' }, h('summary', {}, 'The page as it is'), picture(check.first.picture, 'The page with nothing broken', 'whole')));
    }
    function notCovered() {
        const run = check.runs[0];
        const out = check.rows.filter((r) => !run.cells.some((c) => c.key === r.key)).map((r) => `${nameOf(r)}${r.why ? `: ${r.why.charAt(0).toLowerCase()}${r.why.slice(1)}` : ''}`);
        if ((check.refused || []).length > 0) out.push(`${plural(check.refused.length, 'call')} that had not been recorded ${check.refused.length === 1 ? 'was' : 'were'} refused`);
        out.push('Live connections were off');
        return out;
    }

    /** One case, large, with what the person says of it. */
    async function one(run, row, state) {
        const list = run.cells.filter((c) => c.word);
        const c = cellAt(run, row.key, state);
        const key = `${row.key}|${state}`;
        const had = (check.marks && check.marks[key]) || {};
        const old = check.runs[1] && cellAt(check.runs[1], row.key, state);
        const note = h('textarea', { rows: 2, value: had.note || '', id: 'note' });
        const keep = (mark) => async () => { const a = await ask({ type: 'saveCheck', id: check.id, marks: { [key]: { mark, note: note.value } } }); if (!a) return false; check = a.check; return 'next'; };
        const fault = Faults.find(state);
        const answer = await window.Kit.dialog({
            title: `${nameOf(row)}, ${label(state)}`, wide: true,
            body: [h('p', { class: wordClass(c.word) }, h('strong', {}, c.word)), h('ul', {}, c.clues.concat(c.notes || []).map((t) => h('li', {}, t))), fault && h('p', { class: 'hint' }, `A page that copes: ${fault.good}`),
                h('div', { class: 'two' }, c.other && h('figure', {}, picture(c.other, ''), h('figcaption', { class: 'hint' }, fault && fault.group === 'Slow' ? 'While it waited' : 'One second after it failed')), c.picture && h('figure', {}, picture(c.picture, ''), h('figcaption', { class: 'hint' }, 'When it had settled')), (c.more || []).map((id, i) => h('figure', {}, picture(id, ''), h('figcaption', { class: 'hint' }, `Further down, ${i + 2}`))), old && old.picture && h('figure', {}, picture(old.picture, ''), h('figcaption', { class: 'hint' }, `The time before, ${day(check.runs[1].at)}`))),
                h('div', { class: 'field' }, h('label', { for: 'note' }, 'Note'), note)],
            buttons: [{ text: 'Close', value: null }, { text: 'Bug', danger: true, check: keep('bug') }, { text: 'OK', primary: true, check: keep('ok') }]
        });
        if (answer !== 'next') return;
        drawn = '';
        if (phase === 'over') over();
        const next = list[(list.indexOf(c) + 1) % list.length];
        if (next && next !== c && !(check.marks[`${next.key}|${next.state}`] || {}).mark) one(run, check.rows.find((r) => r.key === next.key), next.state);
        else { const b = document.querySelector(`[data-case="${window.CSS.escape(key)}"]`); if (b) b.focus(); }
    }

    /** The saved recording answers, so only the page itself can have changed. */
    async function rerun() {
        if (!check.recorded) { window.location.search = `?tab=${tabId}`; return; }
        if (!await confirm('Run it again?', `Opens ${hostOf(check.url)} in a tab and checks it against what was recorded on ${day(check.at)}. A difference then comes from the page, not from its data.`, 'Run it again')) return;
        const tab = await chrome.tabs.create({ url: check.url, active: true });
        for (let i = 0; i < 100; i++) { const t = await chrome.tabs.get(tab.id).catch(() => null); if (!t || t.status === 'complete') break; await new Promise((r) => setTimeout(r, 200)); }
        await new Promise((r) => setTimeout(r, 500));
        phase = '';
        if (await ask({ type: 'startCheck', tabId: tab.id, check: check.id })) poll();
    }

    async function exportIt() {
        const run = check.runs[0];
        const { toBase64 } = await store();
        const data = async (id) => { const b = await blobOf(id); return b ? `data:${b.type};base64,${toBase64(new Uint8Array(await b.arrayBuffer()))}` : undefined; };
        const states = Array.from(new Set(run.cells.map((c) => c.state)), (id) => ({ id, label: label(id) }));
        const rows = check.rows.filter((r) => run.cells.some((c) => c.key === r.key));
        const pictures = new Map();
        for (const c of run.cells) for (const id of [c.picture, c.other].concat(c.more || [])) if (id) pictures.set(id, await data(id));
        const firstPicture = check.first && await data(check.first.picture);
        const make = (options) => {
            const masker = options ? window.SpliceTapMask.createMasker(options) : null;
            const t = (text) => (masker ? masker.text(String(text || '')) : text);
            const u = (url) => (masker ? masker.url(url) : url);
            const rowName = (r) => `${r.method} ${r.name || pathOf(u(r.url))}`;
            const cells = new Map(run.cells.map((c) => { const mark = (check.marks || {})[`${c.key}|${c.state}`]; return [`${c.key}|${c.state}`, { call: rowName(rows.find((r) => r.key === c.key)), label: label(c.state), word: c.word, clues: (c.clues || []).map(t), notes: c.notes, picture: pictures.get(c.picture), other: pictures.get(c.other), more: (c.more || []).map((id) => pictures.get(id)).filter(Boolean), mark: mark && { mark: mark.mark, note: t(mark.note) } }]; }));
            const html = window.SpliceTapReport.check({ name: t(check.name), url: u(check.url), at: run.at, first: firstPicture, rows: rows.map((r) => ({ key: r.key, name: rowName(r) })), states, cells, notCovered: notCovered().map(t), app: chrome.runtime.getManifest().version });
            return { html, found: masker ? masker.found() : [], warnings: [] };
        };
        const passed = await window.SpliceTapPrivate.pass({ mask: make, pictures: true, yes: 'Save the file' });
        if (passed) save(`page-check-${(check.name || 'page').replace(/[^\w.-]+/g, '-').toLowerCase()}.html`, passed.html, 'text/html');
    }

    (async () => {
        const { settings } = (await send({ type: 'getRules' })) || {};
        theme(settings && settings.theme);
        if (params.has('id')) poll(params.get('id'));
        else if (tabId !== null) start();
        else { const got = await send({ type: 'getCheck' }); if (got && got.check) poll(); else say('Start a check from the side panel, on the page itself.'); }
    })();
    window.SpliceTapCheckScreen = { poll, get check() { return check; } };
})();
