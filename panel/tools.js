/**
 * SpliceTap side panel, the rest of its tools: paused calls and send again
 * (feature 20), watches (24), recording (4), shaky network (14), live
 * connections (15), the page check and the bug report's start (23, 27), and
 * "is it SpliceTap that broke this page?" (35).
 */
(function () {
    'use strict';

    const { h, still, $, put, ask, toast, dialog, prompt, confirm, plural, pathOf, hostOf } = window.Kit;
    const Faults = window.SpliceTapFaults;
    let P = null; // the panel: { world, feed, actions, refresh, ... }

    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);
    const field = (label, control, hint) => { const id = control.id || (control.id = window.Kit.uid('f')); return h('div', { class: 'field' }, h('label', { for: id }, label), control, hint && h('span', { class: 'hint' }, hint)); };
    const headersText = (headers) => Object.entries(headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
    function readHeaders(text) {
        const out = {};
        for (const line of text.split('\n')) { const at = line.indexOf(':'); if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim(); }
        return out;
    }
    const FIXED = /^(?:cookie|origin|host|referer|content-length|user-agent|sec-.*)$/i;

    // --- 20: pause -----------------------------------------------------------------------------------

    function pause(detail) {
        const { feed } = P;
        const hold = { id: window.Kit.uid('hold'), phase: detail.phase || 'request', match: detail.match || { url: '*', method: '*' }, name: detail.name || window.SpliceTapDescribe.calls(detail.match || {}) };
        feed.setHolds(feed.holds.concat(hold));
        drawHeld();
        window.scrollTo(0, 0); // where held calls show
        toast(`Pausing ${hold.phase === 'answer' ? 'the answer of' : ''} ${hold.name}. Use the page now.`);
    }

    const opened = new Map(); // held id -> its form, so typing survives a redraw
    function drawHeld() {
        const { feed } = P;
        const list = feed.held();
        const box = $('held');
        box.hidden = feed.holds.length === 0 && list.length === 0;
        put($('heldBar'), feed.holds.map((x) => h('span', { class: 'chip' }, `${x.phase === 'answer' ? 'Answers' : x.phase === 'both' ? 'Both ways' : 'Requests'}: ${x.name} `, h('button', { type: 'button', class: 'link', 'aria-label': `Stop pausing ${x.name}`, onclick: () => { feed.setHolds(feed.holds.filter((y) => y !== x)); drawHeld(); } }, '×'))),
            btn(list.length > 0 ? `Let everything go (${list.length})` : 'Stop pausing', () => { feed.letGo(); drawHeld(); }, { class: 'btn push', id: 'letGo' }));
        for (const id of opened.keys()) if (!list.some((c) => c.id === id)) opened.delete(id);
        for (const c of list) if (!opened.has(c.id)) opened.set(c.id, heldForm(c));
        const now = Array.from(opened.values());
        const ul = $('heldList');
        if (now.length !== ul.children.length || now.some((el, i) => ul.children[i] !== el)) put(ul, now);
        if (list.length === 0 && feed.holds.length > 0) put(ul, h('li', { class: 'hint' }, 'Nothing is paused yet.'));
    }

    function heldForm(c) {
        const { feed } = P;
        const answer = c.phase === 'answer';
        const r = c.response || {};
        const url = h('input', { type: 'text', value: c.url, dir: 'ltr' });
        const method = h('input', { type: 'text', value: c.method, style: 'width:90px' });
        const status = h('input', { type: 'number', min: 200, max: 599, value: r.status || 200, style: 'width:90px' });
        const headers = h('textarea', { rows: 3, value: headersText(Object.fromEntries(Object.entries((answer ? r.headers : c.headers) || {}).filter(([k]) => !FIXED.test(k)))), dir: 'ltr', spellcheck: 'false' });
        const text = answer ? r.body : c.body;
        const body = h('textarea', { rows: 6, value: window.SpliceTapCalls.pretty(text || ''), dir: 'ltr', spellcheck: 'false' });
        const wasBody = body.value;
        const wasHeaders = headers.value;
        const left = h('span', { class: 'hint' });
        const tick = setInterval(() => { if (!li.isConnected && !opened.has(c.id)) { clearInterval(tick); return; } const s = Math.max(0, Math.round((c.until - Date.now()) / 1000)); left.textContent = `Goes on by itself in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }, 1000);
        function changes() {
            const out = {};
            if (url.value.trim() !== c.url) out.url = url.value.trim();
            if (method.value.trim().toUpperCase() !== c.method) out.method = method.value.trim().toUpperCase();
            if (headers.value !== wasHeaders) out.headers = Object.assign(Object.fromEntries(Object.entries(c.headers || {}).filter(([k]) => FIXED.test(k))), readHeaders(headers.value));
            if (body.value !== wasBody) out.body = body.value;
            return Object.keys(out).length > 0 ? out : undefined;
        }
        // What a changed call meets next is said before it is sent.
        const meets = h('p', { class: 'hint', role: 'status' });
        let asked = 0;
        const foretell = async () => {
            const mine = ++asked;
            const now = Object.assign({ url: c.url, method: c.method, headers: c.headers, body: c.body }, changes());
            const a = await window.Kit.send({ type: 'whoAnswers', tabId: feed.tabId, call: now });
            const r = a && a.rule;
            if (mine === asked) meets.textContent = !r ? '' : r.type === 'block' ? `"${r.name}" will block it.` : r.type === 'redirect' ? `"${r.name}" will send it somewhere else.` : r.real ? `"${r.name}" will change the real answer.` : `"${r.name}" will answer it. It does not reach the server.`;
        };
        let soon = null;
        if (!answer) { for (const i of [url, method, headers, body]) i.addEventListener('input', () => { clearTimeout(soon); soon = setTimeout(foretell, 200); }); foretell(); }
        const release = (reply) => { feed.release(c.id, reply); opened.delete(c.id); drawHeld(); };
        const send = (action) => release(answer
            ? { action: 'go', response: body.value !== wasBody || Number(status.value) !== r.status || headers.value !== wasHeaders ? { status: Number(status.value), headers: readHeaders(headers.value), body: body.value !== wasBody ? body.value : text } : undefined }
            : { action, changes: changes() });
        async function here() {
            const s = h('input', { type: 'number', min: 200, max: 599, value: 200 });
            const b = h('textarea', { rows: 8, value: '{}', dir: 'ltr', spellcheck: 'false' });
            if (await dialog({ title: 'Answer from here', body: [h('p', { class: 'hint' }, 'The call is not sent. The page gets this.'), field('Status', s), field('Body', b)], buttons: [{ text: 'Cancel', value: null }, { text: 'Answer', value: true, primary: true }] })) release({ action: 'answer', status: Number(s.value), headers: { 'Content-Type': 'application/json' }, body: b.value });
        }
        async function twice() {
            if (await confirm('Send it twice at once?', `${plural(2, 'call')} of ${c.method} really reach ${hostOf(c.url)}, at the same moment.`, 'Send twice')) send('twice');
        }
        async function asRule() {
            const match = P.actions.matchOf(c);
            const rule = answer
                ? { name: P.actions.nameOf(c), type: 'mock', match, response: { mode: 'static', statusCode: Number(status.value), headers: readHeaders(headers.value), body: body.value, delay: 0 } }
                : { name: P.actions.nameOf(c), type: 'requestBody', match, requestBody: { mode: 'static', body: body.value } };
            P.openEditor({ rule });
        }
        const li = h('li', { class: 'card stack', id: 'held-' + c.id }, h('div', { class: 'bar' }, h('strong', { class: 'mono' }, `${answer ? 'Answer' : 'Request'} held: ${c.method} ${pathOf(c.url)}`), left),
            answer ? field('Status', status) : [field('Address', url), field('Method', method)],
            field('Headers', headers, answer ? undefined : 'Cookie and Origin are the browser\'s and cannot be changed.'),
            text === null && answer ? h('p', { class: 'hint' }, 'This answer is not text, so it cannot be edited.') : field('Body', body), !answer && meets,
            h('div', { class: 'bar' }, btn(answer ? 'Give it to the page' : 'Send', () => send('go'), { class: 'btn primary' }), !answer && btn('Send twice at once', twice), !answer && btn('Answer from here', here), btn('Fail it', () => release({ action: 'fail' })), btn('Make this a rule', asRule)));
        return li;
    }

    // --- 20: send again ---------------------------------------------------------------------------------

    async function again(brief) {
        const c = (await P.feed.get(brief.id)) || brief;
        const url = h('input', { type: 'text', value: c.url, dir: 'ltr' });
        const method = h('input', { type: 'text', value: c.method });
        const headers = h('textarea', { rows: 4, value: headersText(Object.fromEntries(Object.entries(c.headers || {}).filter(([k]) => !FIXED.test(k)))), dir: 'ltr', spellcheck: 'false' });
        const body = h('textarea', { rows: 7, value: window.SpliceTapCalls.pretty(c.body || ''), dir: 'ltr', spellcheck: 'false' });
        const was = body.value;
        const out = h('div', { class: 'stack', role: 'status' });
        const go = async () => {
            const m = method.value.trim().toUpperCase();
            if (!/^(?:GET|HEAD|OPTIONS)$/.test(m) && !await confirm('Send this write?', `This ${m} really reaches ${hostOf(url.value)}, with your own session.`, `Send the ${m}`)) return false;
            put(out, h('p', { class: 'hint' }, 'Sending…'));
            const got = await P.feed.sendAgain(c.id, { url: url.value.trim(), method: m, headers: readHeaders(headers.value), body: body.value === was ? c.body : body.value, credentials: c.credentials });
            if (!got || got.failed) { put(out, h('p', { class: 'bad-text' }, (got && got.failed) || 'No answer.')); return false; }
            const before = (c.real && c.real.text) || c.text || '';
            put(out, h('p', {}, `${got.status} ${got.statusText || ''}, ${got.ms} ms. Before: ${c.real ? c.real.status : c.status || 'none'}.`),
                got.text === undefined ? h('p', { class: 'hint' }, 'The new answer is not text.') : got.text === before ? h('p', {}, 'The same answer as before.') : h('div', {}, h('p', { class: 'hint' }, '− before   + now'), diffOf(before, got.text)));
            return false;
        };
        dialog({ title: 'Send again', wide: true, body: [h('p', { class: 'hint' }, 'Sent from the page, with its own session. The page does not see the answer.'), h('div', { class: 'bar' }, field('Method', method)), field('Address', url), field('Headers', headers, 'Cookie and Origin are the browser\'s and cannot be changed.'), field('Body', body), out], buttons: [{ text: 'Close', value: null }, { text: 'Send', primary: true, check: go }] });
    }
    function diffOf(a, b) {
        const pre = h('pre', { class: 'code', tabindex: '0' });
        for (const [kind, line] of window.SpliceTapCalls.diff(window.SpliceTapCalls.pretty(a), window.SpliceTapCalls.pretty(b)).slice(0, 3000)) pre.append(kind === ' ' ? `  ${line}\n` : h('mark', { class: kind === '-' ? 'gone' : '' }, `${kind} ${line}`), kind === ' ' ? '' : '\n');
        return pre;
    }

    // --- 15: a socket, by hand ----------------------------------------------------------------------------

    function socketBar(c) {
        if (c.kind !== 'socket' || !c.socket) return null;
        const data = h('input', { type: 'text', 'aria-label': 'Message', placeholder: '{"type":"ping"}', style: 'flex:1;min-width:120px', dir: 'ltr' });
        return h('div', { class: 'card stack' }, h('div', { class: 'bar' }, data, btn('Send to the server', () => { P.feed.socket(c.id, { to: 'server', data: data.value }); }), btn('Give to the page', () => { P.feed.socket(c.id, { to: 'page', data: data.value }); }),
            btn('Close it', async () => { const code = await prompt('Close the connection', 'Code (1000 to 4999)', '1011', { yes: 'Close it' }); if (code) P.feed.socket(c.id, { close: Number(code), reason: '' }); })),
        c.items && c.items.length > 0 && btn('Make a script of it', () => P.openEditor({ rule: { name: `Script of ${pathOf(c.url)}`, type: 'socket', match: P.actions.matchOf(c), socket: scriptOf(c.items) } })));
    }
    /** What came, with its waits; what the page sent just before becomes "when". */
    function scriptOf(items) {
        const out = [];
        let last = null;
        let when = null;
        for (const m of items) {
            if (m.dir === 'out') { when = typeof m.data === 'string' ? m.data : null; last = m.at; continue; }
            if (typeof m.data !== 'string') continue;
            const line = { wait: last === null ? 0 : Math.min(120000, Math.max(0, m.at - last)), send: m.data };
            if (when) { line.when = when.slice(0, 200); when = null; }
            last = m.at;
            out.push(line);
        }
        return { do: 'script', items: out.slice(0, 2000), repeat: 1 };
    }

    // --- 24: watches ------------------------------------------------------------------------------------------

    function useWatches() {
        const list = P.world.watching;
        P.feed.setWatches(list);
        drawWatches();
    }

    async function watch(call, had) {
        const w = had || { name: `${call.method} ${pathOf(call.url).split('?')[0]}`.slice(0, 80), match: P.actions.matchOf(call), checks: [{ kind: 'count', op: 'exactly', n: 1 }] };
        const name = h('input', { type: 'text', value: w.name, maxlength: 100 });
        const get = (kind) => w.checks.find((c) => c.kind === kind) || {};
        const count = h('select', {}, [['', 'Do not count'], ['exactly', 'Exactly'], ['atLeast', 'At least'], ['atMost', 'At most'], ['never', 'Never']].map(([v, t]) => h('option', { value: v }, t)));
        const c0 = get('count');
        count.value = c0.op === 'atMost' && c0.n === 0 ? 'never' : c0.op || '';
        const n = h('input', { type: 'number', min: 0, max: 1000, value: c0.n === undefined ? 1 : c0.n, 'aria-label': 'How many', style: 'width:80px' });
        const row = (kind, label) => {
            const c = get(kind);
            const path = h('input', { type: 'text', value: c.path || '', placeholder: 'payment.amount', 'aria-label': `${label}: which value`, dir: 'ltr', style: 'flex:1;min-width:100px' });
            const op = h('select', { 'aria-label': `${label}: how` }, [['equals', 'is'], ['contains', 'contains'], ['present', 'is there']].map(([v, t]) => h('option', { value: v }, t)));
            op.value = c.op || 'equals';
            const value = h('input', { type: 'text', value: c.value === undefined ? '' : c.value, 'aria-label': `${label}: value`, dir: 'ltr', style: 'flex:1;min-width:80px' });
            const el = h('div', { class: 'field' }, h('span', { class: 'label' }, label), h('div', { class: 'bar' }, path, op, value));
            return { el, read: () => (path.value.trim() ? Object.assign({ kind, path: path.value.trim(), op: op.value }, op.value === 'present' ? {} : { value: value.value }) : null) };
        };
        const body = row('body', 'What it sends');
        const back = row('answer', 'What comes back');
        const status = h('input', { type: 'number', min: 100, max: 599, value: get('status').value || '' });
        const ms = h('input', { type: 'number', min: 1, value: get('time').ms || '' });
        const beacons = h('input', { type: 'checkbox', checked: w.beacons === true });
        const across = h('input', { type: 'checkbox', checked: w.acrossReloads === true });
        const made = await dialog({
            title: had ? 'Change the watch' : 'Watch this call', body: [h('p', { class: 'hint' }, window.SpliceTapDescribe.calls(w.match)), field('Name', name), h('div', { class: 'field' }, h('span', { class: 'label' }, 'Sent'), h('div', { class: 'bar' }, count, n, 'times')),
                body.el, back.el, h('div', { class: 'bar' }, field('Status is', status), field('Faster than (ms)', ms)), h('label', {}, beacons, ' Include beacons'), h('label', {}, across, ' Go on counting after a reload')],
            buttons: [{ text: 'Cancel', value: null }, { text: had ? 'Save' : 'Watch', primary: true, check: () => {
                const checks = [];
                if (count.value) checks.push({ kind: 'count', op: count.value === 'never' ? 'atMost' : count.value, n: count.value === 'never' ? 0 : Number(n.value) });
                for (const r of [body.read(), back.read()]) if (r) checks.push(r);
                if (status.value) checks.push({ kind: 'status', value: Number(status.value) });
                if (ms.value) checks.push({ kind: 'time', ms: Number(ms.value) });
                if (checks.length === 0) { toast('Say what to look for', { bad: true }); return false; }
                return Object.assign({}, w, { id: w.id || window.Kit.uid('w') + Date.now(), name: name.value.trim() || w.name, checks, beacons: beacons.checked, acrossReloads: across.checked });
            } }]
        });
        if (!made) return;
        const at = P.world.watching.findIndex((x) => x.id === made.id);
        if (at === -1) {
            if (P.world.watching.length >= 20) { toast('At most 20 watches', { bad: true }); return; }
            P.world.watching.push(made);
        } else P.world.watching[at] = made;
        useWatches();
        P.show('watches');
    }

    const MARKS = { ok: ['✓', 'Holds', 'ok'], bad: ['✗', 'Does not hold', 'bad-text'], waiting: ['…', 'Waiting', 'hint'] };
    const mark = (state) => h('span', { class: MARKS[state][2] }, h('span', { 'aria-hidden': 'true' }, MARKS[state][0] + ' '), h('span', { class: 'sr' }, MARKS[state][1] + ': '));
    function drawWatches() {
        const box = $('watches');
        if (box.hidden) return;
        const { feed, world } = P;
        const results = new Map(feed.results().map((r) => [r.id, r]));
        const saved = (world.work && world.work.watches) || [];
        put(box, h('div', { class: 'bar' }, h('h2', {}, 'Watches'), world.watching.length > 0 && btn('Done: nothing more will come', () => feed.watchesDone(), { class: 'btn push' }), world.watching.length > 0 && btn('Count again', () => feed.watchesAgain())),
            world.watching.length === 0 && h('p', { class: 'hint' }, 'Watch a call from its menu in the list, to see that it is sent exactly once, or with the right values. Nothing on the page changes.'),
            h('ul', { class: 'plain stack' }, world.watching.map((w) => {
                const r = results.get(w.id) || { state: 'waiting', lines: [], note: '' };
                return h('li', { class: 'card stack' }, h('div', { class: 'bar' }, mark(r.state), h('strong', { style: 'flex:1' }, w.name), btn('Change', () => watch(null, w)), !saved.some((s) => s.id === w.id) && btn('Keep', () => ask({ type: 'saveWatch', watch: w }).then((a) => { if (a) { toast('Kept. Add it again on any page from here.'); P.refresh(); } })), btn('Remove', () => { world.watching = world.watching.filter((x) => x !== w); useWatches(); })),
                    h('ul', { class: 'plain' }, r.lines.map((l) => h('li', {}, mark(l.state), l.text, l.detail && h('span', { class: 'hint' }, ` · ${l.detail}`)))), r.note && h('p', { class: 'hint' }, r.note));
            })),
            !feed.early && world.watching.length > 0 && h('p', { class: 'hint' }, 'Calls made before the watch are not counted. ', h('button', { type: 'button', class: 'link', onclick: () => chrome.tabs.reload(feed.tabId) }, 'Reload to count from the start')),
            saved.filter((s) => !world.watching.some((w) => w.id === s.id)).length > 0 && h('section', { class: 'stack' }, h('h3', {}, 'Kept watches'), h('ul', { class: 'plain' }, saved.filter((s) => !world.watching.some((w) => w.id === s.id)).map((s) => h('li', { class: 'line' }, h('span', { class: 'grow' }, s.name), btn('Use here', () => { world.watching.push(s); useWatches(); }), btn('Delete', () => ask({ type: 'deleteWatch', id: s.id }).then(P.refresh)))))));
    }

    // --- 4: record ---------------------------------------------------------------------------------------------------

    async function startRecording() {
        const mask = h('input', { type: 'checkbox', checked: P.world.settings.maskRecordings === true });
        const reload = h('input', { type: 'checkbox', checked: true });
        const go = await dialog({
            title: 'Record this tab', body: [h('p', {}, 'SpliceTap keeps every answer the page gets, in order, until you stop. Played back later, the page shows the same data.'),
                h('p', { class: 'hint' }, 'The page itself, its scripts and its pictures still come from the site, so the site has to be reachable then; only its API may be down.'),
                h('label', {}, reload, ' Reload first, to record from the first call'), h('label', {}, mask, ' Never keep private values: put stand-ins while recording')],
            buttons: [{ text: 'Cancel', value: null }, { text: 'Record', value: true, primary: true }]
        });
        if (go && await ask({ type: 'startRecording', tabId: P.feed.tabId, mask: mask.checked, reload: reload.checked })) P.refresh();
    }
    async function stopRecording() {
        const answer = await ask({ type: 'stopRecording', tabId: P.feed.tabId });
        if (!answer) return;
        P.refresh();
        const r = answer.recording;
        const name = h('input', { type: 'text', value: hostOf(P.feed.url) ? `${hostOf(P.feed.url)}, ${new Date().toLocaleDateString()}` : '', maxlength: 100 });
        const unrecorded = h('select', {}, h('option', { value: 'real' }, 'Go to the real server'), h('option', { value: 'fail' }, 'Fail, and be listed'));
        const live = h('input', { type: 'text', placeholder: '*/login*, */token*', dir: 'ltr' });
        const few = r.calls <= 2 ? h('p', { class: 'card caution' }, `${plural(r.calls, 'call')} recorded. Most of this page arrives ready-made, so there is little to play back.`) : h('p', {}, `${plural(r.calls, 'call')} recorded${r.sockets ? `, and ${plural(r.sockets, 'live connection')}` : ''}.`);
        const saved = await dialog({
            title: 'Keep the recording', body: [few, r.full && h('p', { class: 'card caution' }, 'It became full: later calls are not in it.'), field('Name', name), field('Calls that were not recorded', unrecorded), field('Always real, whatever was recorded', live, 'Addresses, with commas between them. For sign-in calls whose tokens end.')],
            buttons: [{ text: 'Do not keep it', value: 'drop' }, { text: 'Save', primary: true, check: async () => {
                if (!name.value.trim()) { name.focus(); return false; }
                return (await ask({ type: 'saveRecording', id: r.id, name: name.value, unrecorded: unrecorded.value, keepLive: live.value.split(',').map((x) => x.trim()).filter(Boolean) })) || false;
            } }]
        });
        if (saved && saved.scenario) toast(`"${saved.scenario.name}" is a scenario now. Turn it on to play it back.`, { undoText: 'Play it here', undo: () => ask({ type: 'useScenario', id: saved.scenario.id, tabId: P.feed.tabId }).then(() => { chrome.tabs.reload(P.feed.tabId); P.refresh(); }) });
        else if (saved === 'drop') ask({ type: 'deleteRecording', id: r.id });
        P.refresh();
    }
    function missed(coverage, playback) {
        dialog({ title: 'Not in the recording', wide: true, body: h('ul', { class: 'plain stack' }, coverage.missed.map((m) => {
            const fields = m.near ? Array.from(new Set(changedFields(m.url, m.near).concat(m.fields || []))).slice(0, 5) : [];
            return h('li', { class: 'card stack' }, h('p', { class: 'mono' }, `${m.method} ${pathOf(m.url)}`), m.near && h('p', { class: 'hint' }, `Recorded was ${pathOf(m.near)}`),
                playback && fields.map((f) => btn(`Ignore "${f}", it changes by itself`, async (e) => { const b = e.currentTarget; if (await ask({ type: 'ignoreField', id: playback.id, field: f })) { b.disabled = true; b.textContent = `"${f}" no longer counts. Reload the page.`; } })));
        })) });
    }
    function changedFields(a, b) {
        try {
            const x = new URL(a).searchParams;
            const y = new URL(b).searchParams;
            return Array.from(new Set([...x.keys(), ...y.keys()])).filter((k) => x.get(k) !== y.get(k)).slice(0, 5);
        } catch (e) { return []; }
    }

    // --- 14: shaky network --------------------------------------------------------------------------------------------------

    async function shaky() {
        const t = P.world.tab;
        const s = (t && t.shaky) || {};
        const where = h('select', {}, [['tab', 'This tab'], ['site', `This site (${hostOf(P.feed.url)})`], ['pattern', 'Calls whose address looks like'], ['all', 'Every site']].map(([v, x]) => h('option', { value: v }, x)));
        where.value = s.where || 'tab';
        const pattern = h('input', { type: 'text', value: s.pattern || '', placeholder: '*/api/*', dir: 'ltr' });
        const percent = h('input', { type: 'number', min: 1, max: 100, value: s.percent || 20 });
        const boxes = Faults.FAULTS.filter((f) => !f.graphql && f.group !== 'Wrong' && f.group !== 'Empty').map((f) => { const i = h('input', { type: 'checkbox', value: f.id, checked: (s.mix || Faults.SHAKY_PRESETS[0].mix).includes(f.id) }); return h('label', { style: 'display:block' }, i, ' ' + f.label); });
        const preset = (p) => btn(p.label, () => { percent.value = p.percent; for (const b of boxes) b.firstChild.checked = p.mix.includes(b.firstChild.value); });
        const mocks = h('input', { type: 'checkbox', checked: s.mocks === true });
        const skip = h('input', { type: 'checkbox', checked: s.skipSignIn !== false });
        const minutes = h('select', {}, [['30', '30 minutes'], ['120', '2 hours'], ['', 'Until I stop it']].map(([v, x]) => h('option', { value: v }, x)));
        const seed = h('input', { type: 'text', value: s.seed || '', maxlength: 40 });
        const patternField = field('Address', pattern);
        const show = () => { patternField.hidden = where.value !== 'pattern'; };
        where.addEventListener('change', show);
        show();
        const { shaken } = (await window.Kit.send({ type: 'getShaken', tabId: P.feed.tabId })) || {};
        const replay = h('input', { type: 'checkbox' });
        const settings = await dialog({
            title: 'Shaky network', body: [h('p', { class: 'hint' }, 'Some calls fail or slow down, by chance. The page itself, its scripts and pictures, live connections and calls made by workers are left alone.'), h('div', { class: 'bar' }, Faults.SHAKY_PRESETS.map(preset)),
                field('Where', where), patternField, field('How many calls in 100', percent), h('fieldset', {}, h('legend', {}, 'What goes wrong'), boxes), h('label', {}, mocks, ' Shake my mocks too'), h('label', {}, skip, ' Leave sign-in and token calls alone'), field('For', minutes),
                h('details', {}, h('summary', {}, 'The same again'), h('div', { class: 'stack' }, field('Seed', seed, 'The same text gives the same decisions, for the same calls in the same order.'), shaken && shaken.length > 0 && h('label', {}, replay, ` Exactly what happened on this page (${plural(shaken.length, 'call')})`)))],
            buttons: [{ text: 'Cancel', value: null }, t && t.shaky && t.shaky.where && { text: 'Stop it', value: 'stop' }, { text: 'Start', primary: true, check: () => {
                const mix = boxes.map((b) => b.firstChild).filter((i) => i.checked).map((i) => i.value);
                if (mix.length === 0) { toast('Tick at least one way to go wrong', { bad: true }); return false; }
                return { percent: Number(percent.value), mix, mocks: mocks.checked, skipSignIn: skip.checked, minutes: minutes.value ? Number(minutes.value) : null, seed: seed.value.trim() || undefined, pattern: where.value === 'pattern' ? pattern.value.trim() : undefined };
            } }].filter(Boolean)
        });
        if (!settings) return;
        await ask(settings === 'stop' ? { type: 'setShaky', where: t.shaky.where, tabId: P.feed.tabId, settings: null } : { type: 'setShaky', where: where.value, tabId: P.feed.tabId, settings, replay: replay.checked ? shaken : undefined });
        P.refresh();
    }

    // --- 35 -------------------------------------------------------------------------------------------------------------------

    async function bare() {
        const { feed } = P;
        const tabId = feed.tabId;
        const host = hostOf(feed.url || (P.world.tab && P.world.tab.url));
        if (!await ask({ type: 'reloadWithout', tabId })) return;
        const picked = await dialog({
            title: 'Does the page work now?', body: [h('p', {}, 'The page was loaded once without SpliceTap: no rules, and none of its code in the page. The next reload brings it back.'), h('p', { class: 'hint' }, 'A page can also fail by chance: try twice before you decide.')],
            buttons: [{ text: 'It is still broken', value: 'no' }, { text: `It works. Never act on ${host}`, value: 'never' }, { text: 'It works. Copy what to report', value: 'copy', primary: true }]
        });
        if (picked === 'never') { if (await ask({ type: 'setNever', site: host, on: true })) toast(`SpliceTap leaves ${host} alone. The site can see a small mark that says so.`, { undo: () => ask({ type: 'setNever', site: host, on: false }).then(P.refresh) }); }
        else if (picked === 'copy') {
            const t = P.world.tab || {};
            window.Kit.copy([`SpliceTap ${chrome.runtime.getManifest().version}, ${window.navigator.userAgent}`, `The page works without SpliceTap: ${host}`, `Rules on here: ${(t.acting || []).map((a) => (P.world.rules.find((r) => r.id === a.id) || {}).type || 'just for now').join(', ') || 'none'}`, `Scenario: ${t.scenario ? 'yes' : 'no'}, recording: ${t.playback ? 'yes' : 'no'}, live connections: ${t.live ? 'on' : 'off'}`].join('\n'), 'Copied, with no addresses but the site and no answers');
        } else if (picked === 'no') toast('Then it was not SpliceTap. Reload to have it back.', { undoText: 'Reload', undo: () => chrome.tabs.reload(tabId) });
        P.refresh();
    }

    const report = () => ask({ type: 'startReport', tabId: P.feed.tabId });
    const check = () => chrome.tabs.create({ url: chrome.runtime.getURL(`options/check.html?tab=${P.feed.tabId}`) });

    // --- The tab of tools ---------------------------------------------------------------------------------------------------------

    function drawTools() {
        const box = $('tools');
        const t = P.world.tab;
        if (box.hidden || (box.contains(document.activeElement) && box.children.length > 0 && box.dataset.for === JSON.stringify([t && t.live, t && t.ready, t && !!t.record, t && !!t.shaky, t && t.inherit, P.against.state()]))) return;
        box.dataset.for = JSON.stringify([t && t.live, t && t.ready, t && !!t.record, t && !!t.shaky, t && t.inherit, P.against.state()]);
        const host = hostOf(P.feed.url || (t && t.url) || '');
        const tool = (title, text, ...buttons) => h('section', { class: 'card stack' }, h('h2', {}, title), h('p', { class: 'hint' }, text), h('div', { class: 'bar' }, buttons));
        const site = (listName, on, name, after) => h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(on), 'aria-label': `${name} on ${host}`, disabled: !host, onclick: async () => { if (await ask({ type: 'setSite', list: listName, site: host, on: !on })) { if (after) toast(after, { undoText: 'Reload', undo: () => chrome.tabs.reload(P.feed.tabId) }); P.refresh(); } } }, on ? 'On' : 'Off');
        put(box,
            tool('Record and play back', 'Keep every answer of a visit, and have the page show the same data later.', t && t.record ? btn('Stop and save', stopRecording, { class: 'btn primary' }) : btn('Record this tab', startRecording, { id: 'record' })),
            tool('Check this page', 'Loads the page again and again with each of its calls failed, slow and empty, and takes a picture of each.', btn('Check this page', check, { id: 'checkPage' })),
            tool('Report a bug', 'A picture, the calls, the errors and what SpliceTap changed, in one file.', btn('Report a bug', report, { id: 'reportBug' })),
            tool('Pause calls', 'Hold calls as they are made, change them, and let them go. For one call only, use its menu in the list.', btn('Pause requests', () => pause({ phase: 'request', name: 'every request' })), btn('Pause answers', () => pause({ phase: 'answer', name: 'every answer' }))),
            P.against.tool(),
            tool('Shaky network', 'Some calls fail or slow down by chance, to see how the page copes.', btn(t && t.shaky ? 'Change or stop' : 'Set up', shaky, { id: 'shakySet' })),
            tool('Live connections', `See and change WebSocket messages on ${host || 'this site'}. While this is off, the site's WebSocket is Chrome's own.`, site('live', !!(t && t.live), 'Live connections', 'Reload the page for this to take effect.')),
            tool('Keep the last 50 calls ready', `For a bug report made after something broke on ${host || 'this site'}. Kept in the tab's memory only, and gone on the next load.`, site('ready', !!(t && t.ready), 'Keep the last 50 calls ready')),
            tool('Windows this tab opens', 'They start clean, unless this is on: then they get what this tab has just for now, its scenario and its environment.', h('button', { type: 'button', class: 'switch', id: 'inherit', role: 'switch', 'aria-checked': String(!!(t && t.inherit)), 'aria-label': 'Windows this tab opens get the same', onclick: async () => { if (await ask({ type: 'setInherit', tabId: P.feed.tabId, on: !(t && t.inherit) })) P.refresh(); } }, t && t.inherit ? 'On' : 'Off')),
            tool('Is it SpliceTap that broke this page?', 'Load the page once without any of it, and see.', btn('Reload without SpliceTap', bare, { id: 'bare' })));
    }

    window.SpliceTapTools = {
        start(panel) { P = panel; }, drawHeld, drawWatches, draw() { still($('tools'), drawTools); still($('watches'), drawWatches); }, pause, again, watch, socketBar, stopRecording, startRecording, missed, bare, report, scriptOf
    };
})();
