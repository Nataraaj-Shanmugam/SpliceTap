/**
 * SpliceTap: the bug report (feature 27). Everything comes from the memory of
 * the tab it is about and stays in this page's memory until it is saved.
 */
(function () {
    'use strict';

    const { h, $, put, ask, send, theme, toast, plural, pathOf, hostOf, copy, save, confirm } = window.Kit;
    const R = window.SpliceTapReport;
    const tabId = Number(new URLSearchParams(window.location.search).get('tab'));
    const KEY = 'spliceTapReport';
    const TOTAL = 25 * 1024 * 1024;
    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);
    const field = (id, label, control) => h('div', { class: 'field' }, h('label', { for: id }, label), Object.assign(control, { id }));

    const state = { taken: null, calls: [], errors: [], watches: [], suspect: null, picked: new Set(), tab: null, ready: false, readyByMe: false, world: {} };
    const words = { title: h('input', { type: 'text', maxlength: 200 }), steps: h('textarea', { rows: 5, placeholder: '1. ' }), expected: h('textarea', { rows: 3 }), actual: h('textarea', { rows: 3 }) };

    // --- What was seen --------------------------------------------------------------------------

    const feed = window.SpliceTapFeed.createFeed({ calls: () => {} });
    async function collect() {
        await feed.watch(null);
        await feed.watch(tabId);
        for (let i = 0; i < 20 && !feed.connected; i++) await new Promise((r) => setTimeout(r, 50));
        await new Promise((r) => setTimeout(r, 150)); // the other frames
        const all = [];
        let kept = 0;
        for (const c of feed.list().sort((a, b) => a.at - b.at)) {
            const full = await feed.get(c.id);
            if (!full) continue;
            kept += (full.text || '').length + (full.body || '').length;
            const out = Object.assign(full, { changed: c.changed, by: c.rule && c.rule.name });
            if (kept > TOTAL) { delete out.text; out.note = 'Left out: the report would be larger than 25 MB.'; }
            all.push(out);
        }
        state.errors = feed.errors.slice();
        state.watches = feed.results();
        state.early = feed.early;
        state.tab = ((await send({ type: 'getTab', tabId })) || {}).tab || null;
        // Nothing was kept here before: what SpliceTap itself changed is known all the same.
        if (!feed.early && state.tab && state.tab.changed > 0) {
            const { entries } = (await send({ type: 'getInterceptionLog', tabId })) || {};
            (entries || []).slice(-state.tab.changed).forEach((e, i) => {
                if (all.some((c) => c.changed && c.method === e.method && c.url === e.url && Math.abs(c.at - e.ts) < 2000)) return;
                const status = e.finalStatus !== undefined ? e.finalStatus : e.status;
                all.push({
                    id: `log.${i}`, kind: 'fetch', done: true, changed: true, by: e.ruleName, method: e.method, url: e.url, at: e.ts, ms: e.elapsedMs,
                    status: Number.isInteger(status) ? status : 0, failed: status === 'failed' ? 'failed' : undefined, note: 'Its headers and answer were not kept.'
                });
            });
            all.sort((a, b) => a.at - b.at);
        }
        state.calls = all;
        const rules = (await send({ type: 'getRules' })) || {};
        const work = ((await send({ type: 'getWork' })) || {}).work || {};
        state.world = { rules: rules.rules || [], work, settings: rules.settings || {} };
        // Looked at only for this moment: the tab goes back to how it was.
        await feed.watch(null);
        const suspects = all.filter((c) => c.failed || c.status >= 400);
        const had = state.suspect && all.find((c) => c.id === state.suspect);
        state.suspect = had ? had.id : (suspects.filter((c) => c.done !== false).pop() || {}).id || null;
        state.picked = new Set(all.map((c) => c.id));
    }
    const missing = () => {
        const out = [];
        if (!state.taken.picture) out.push('A picture: Chrome does not allow one of this page, or it was not in front.');
        if (!state.early) out.push('Calls that nothing had changed, their headers and answers, and errors: they were not being kept when it happened.');
        else if (state.calls.length === 0) out.push('Calls: none were made since the page loaded.');
        return out;
    };

    // --- The picture and what is drawn on it --------------------------------------------------------

    const marks = []; // { kind: 'arrow' | 'box' | 'blur', x, y, w, h } in parts of the picture, 0 to 1
    let tool = 'arrow';
    let natural = { width: 1600, height: 900 };
    const NS = 'http://www.w3.org/2000/svg';
    const draws = () => {
        const layer = $('marks');
        if (!layer) return;
        const at = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.mark : undefined;
        for (const el of $('pictureBox').querySelectorAll('.blur')) el.remove();
        layer.textContent = '';
        layer.setAttribute('viewBox', `0 0 ${natural.width} ${natural.height}`);
        marks.forEach((m, i) => {
            const [x, y, w, hh] = [m.x * natural.width, m.y * natural.height, m.w * natural.width, m.h * natural.height];
            let el;
            if (m.kind === 'blur') {
                el = h('div', { class: 'blur mark', style: `left:${Math.min(m.x, m.x + m.w) * 100}%;top:${Math.min(m.y, m.y + m.h) * 100}%;width:${Math.abs(m.w) * 100}%;height:${Math.abs(m.h) * 100}%` });
                $('pictureBox').append(el);
            } else {
                el = document.createElementNS(NS, m.kind === 'box' ? 'rect' : 'path');
                el.setAttribute('class', 'mark');
                const a = m.kind === 'box' ? { x: Math.min(x, x + w), y: Math.min(y, y + hh), width: Math.abs(w), height: Math.abs(hh) } : { d: arrow(x, y, x + w, y + hh) };
                for (const [k, v] of Object.entries(Object.assign(a, { fill: 'none', stroke: '#d92d20', 'stroke-width': Math.max(3, natural.width / 300), 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }))) el.setAttribute(k, v);
                layer.append(el);
            }
            el.setAttribute('tabindex', '0');
            el.setAttribute('role', 'img');
            el.setAttribute('aria-label', `${{ arrow: 'Arrow', box: 'Box', blur: 'Covered part' }[m.kind]} ${i + 1}. Arrow keys move it, Shift and arrow keys change its size, Delete removes it`);
            el.dataset.mark = String(i);
            el.addEventListener('keydown', (e) => keys(e, i));
            if (String(i) === at) el.focus();
        });
    };
    const arrow = (x1, y1, x2, y2) => { const a = Math.atan2(y2 - y1, x2 - x1); const l = Math.max(14, natural.width / 60); const p = (d) => `${x2 - l * Math.cos(a + d)} ${y2 - l * Math.sin(a + d)}`; return `M${x1} ${y1}L${x2} ${y2}M${p(0.5)}L${x2} ${y2}L${p(-0.5)}`; };
    function keys(e, i) {
        const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        if (e.key === 'Delete' || e.key === 'Backspace') { marks.splice(i, 1); draws(); $('undoMark').focus(); } else if (step) {
            const m = marks[i];
            if (e.shiftKey) { m.w += step[0] * 0.01; m.h += step[1] * 0.01; } else { m.x += step[0] * 0.01; m.y += step[1] * 0.01; }
            draws();
        } else return;
        e.preventDefault();
    }
    function pictureBox() {
        const { picture } = state.taken;
        if (!picture) return h('p', { class: 'card caution', id: 'noPicture' }, 'There is no picture: Chrome does not allow one of this page, or it was not in front.');
        const img = h('img', { alt: 'The page when you pressed Report', src: picture, draggable: 'false' });
        img.addEventListener('load', () => { natural = { width: img.naturalWidth, height: img.naturalHeight }; draws(); });
        const layer = document.createElementNS(NS, 'svg');
        layer.id = 'marks';
        const box = h('div', { class: 'picture', id: 'pictureBox' }, img, layer);
        let now = null;
        const at = (e) => { const r = box.getBoundingClientRect(); return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))]; };
        box.addEventListener('pointerdown', (e) => { const [x, y] = at(e); now = { kind: tool, x, y, w: 0, h: 0 }; marks.push(now); box.setPointerCapture(e.pointerId); e.preventDefault(); });
        box.addEventListener('pointermove', (e) => { if (!now) return; const [x, y] = at(e); now.w = x - now.x; now.h = y - now.y; draws(); });
        box.addEventListener('pointerup', () => { if (now && Math.abs(now.w) + Math.abs(now.h) < 0.01) marks.pop(); now = null; draws(); });
        const tools = [['arrow', 'Arrow'], ['box', 'Box'], ['blur', 'Cover a part']].map(([id, text]) => btn(text, (e) => {
            tool = id;
            for (const b of e.target.parentNode.querySelectorAll('[aria-pressed]')) b.setAttribute('aria-pressed', String(b === e.target));
            // By keyboard: one is put in the middle and moved from there.
            if (e.detail === 0) { marks.push({ kind: id, x: 0.4, y: 0.4, w: 0.15, h: 0.12 }); draws(); const all = box.querySelectorAll('.mark'); Array.from(all).find((m) => m.dataset.mark === String(marks.length - 1)).focus(); }
        }, { 'aria-pressed': String(tool === id) }));
        return h('div', { class: 'stack' }, h('div', { class: 'bar', role: 'group', 'aria-label': 'Draw on the picture' }, tools, btn('Undo', () => { marks.pop(); draws(); }, { id: 'undoMark' }), btn('Leave the picture out', () => { state.taken.picture = null; draw(); })), h('p', { class: 'hint' }, 'Drag on the picture. Password fields are covered already; other private parts are yours to cover.'), box);
    }
    /** The picture with its marks burnt in: what is covered is gone, not hidden. */
    async function finished() {
        const { picture } = state.taken;
        if (!picture || marks.length === 0) return picture;
        const img = new window.Image();
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = picture; });
        const c = h('canvas', { width: img.naturalWidth, height: img.naturalHeight });
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        const [W, H] = [c.width, c.height];
        g.lineWidth = Math.max(3, W / 300);
        g.lineCap = g.lineJoin = 'round';
        g.strokeStyle = '#d92d20';
        for (const m of marks) if (m.kind === 'blur') { g.fillStyle = '#d5dbe5'; g.fillRect(Math.min(m.x, m.x + m.w) * W, Math.min(m.y, m.y + m.h) * H, Math.abs(m.w) * W, Math.abs(m.h) * H); }
        for (const m of marks) if (m.kind === 'box') g.strokeRect(m.x * W, m.y * H, m.w * W, m.h * H); else if (m.kind === 'arrow') g.stroke(new window.Path2D(arrow(m.x * W, m.y * H, (m.x + m.w) * W, (m.y + m.h) * H)));
        return c.toDataURL('image/jpeg', 0.85);
    }

    // --- What goes in ------------------------------------------------------------------------------------

    function about() {
        const t = state.tab;
        const names = t ? t.acting.map((a) => (state.world.rules.find((r) => r.id === a.id) || t.now.find((n) => n.id === a.id) || {}).name).filter(Boolean) : [];
        return [['Browser', window.navigator.userAgent], ['Window', state.taken.size || 'unknown'], ['Scenario', t && t.scenario ? t.scenario.name : 'none'], ['Environment', t && t.environment && t.environment.name ? t.environment.name : 'none'], ['SpliceTap', t && t.active ? 'on' : 'off'], ['Rules on', names.join(', ') || 'none'], ['Shaky network', t && t.shaky ? `${t.shaky.percent}% of calls` : 'no']];
    }
    /** The calls as a recording: a second person gets the same answers. */
    function recording(calls, title) {
        const made = calls.filter((c) => (c.kind === 'fetch' || c.kind === 'xhr') && c.done && !c.failed && c.status > 0 && typeof c.text === 'string').map((c) => ({
            method: c.method, url: c.url, requestBody: c.body, status: c.status, ms: c.ms, headers: c.headers2 || {},
            response: { mode: 'static', raw: true, statusCode: c.status, statusText: c.statusText, headers: c.headers2 || {}, body: c.text, delay: 0 }
        }));
        if (made.length === 0) return null;
        const id = 'rec_report_' + state.taken.at.toString(36);
        const name = (title || 'Bug report').slice(0, 80);
        return {
            rules: [], groups: [], files: [], watches: [], environments: { names: [], values: [], sites: [] }, pack: null,
            recordings: [{ id, name, at: state.taken.at, url: state.taken.url, calls: made }],
            scenarios: [{ id: 'sc_report_' + state.taken.at.toString(36), name, rules: [], answers: {}, environment: '', recordingId: id, unrecorded: 'real', start: /^https?:/.test(state.taken.url) ? state.taken.url : '', notes: words.steps.value.slice(0, 2000) }]
        };
    }
    async function pass(yes) {
        const picture = await finished();
        const calls = state.calls.filter((c) => state.picked.has(c.id));
        const make = (options) => {
            const masker = options ? window.SpliceTapMask.createMasker(options) : null;
            const t = (text) => (masker ? masker.text(String(text || '')) : text);
            const mine = masker ? calls.map((c) => window.SpliceTapMask.maskCall(masker, c)) : calls;
            const title = t(words.title.value.trim());
            const world = recording(mine, title);
            if (world && masker) { for (const x of world.recordings.concat(world.scenarios)) { if (x.url) x.url = masker.url(x.url); if (x.start) x.start = masker.url(x.start); if (x.notes) x.notes = t(x.notes); } }
            const report = {
                title, steps: t(words.steps.value), expected: t(words.expected.value), actual: t(words.actual.value), picture, at: state.taken.at,
                page: { url: masker ? masker.url(state.taken.url) : state.taken.url, title: t(state.taken.title) }, about: about().map(([k, v]) => [k, t(v)]), calls: mine, suspect: state.suspect,
                errors: state.errors.map((e) => ({ message: t(e.message), source: masker ? masker.url(e.source || '') : e.source, stack: t(e.stack) })), watches: masker ? masker.value(state.watches) : state.watches, missing: missing(), app: chrome.runtime.getManifest().version,
                file: world && { name: 'same-answers.splice.json', scenario: world.scenarios[0].name, text: window.SpliceTapFormat.write(Object.assign({}, world, { recordings: world.recordings.map(window.SpliceTapTransfer.recordingToFile) }), { app: chrome.runtime.getManifest().version, secrets: false }) }
            };
            return { report, found: masker ? masker.found() : [], warnings: [] };
        };
        return window.SpliceTapPrivate.pass({ mask: make, pictures: !!picture, yes });
    }
    async function toFile() {
        const passed = await pass('Save the report');
        if (!passed) return;
        const html = R.bug(passed.report);
        if (html.length > TOTAL * 1.4) { toast('The report would be larger than 25 MB. Untick some calls.', { bad: true }); return; }
        save(`${(words.title.value.trim() || 'bug-report').replace(/[^\w.-]+/g, '-').toLowerCase().slice(0, 60)}.html`, html, 'text/html');
        toast('Saved. It opens in any browser, without SpliceTap.');
        calm();
    }
    async function toText() {
        const passed = await pass('Copy it');
        if (passed) { await copy(R.bugText(passed.report), 'Copied as Markdown. Pictures do not go with it: attach the file for them.'); calm(); }
    }
    /** Keeping the last calls was switched on here for one report only. */
    async function calm() {
        if (!state.readyByMe) return;
        state.readyByMe = false;
        await send({ type: 'setSite', list: 'ready', site: hostOf(state.taken.url), on: false });
    }

    // --- The page ------------------------------------------------------------------------------------------------

    async function again() {
        const host = hostOf(state.taken.url);
        if (!await confirm('Do it again with recording on?', `The page reloads and SpliceTap keeps its calls and answers in the tab's memory. Do the steps again, then press Report a bug once more: this report is filled in, and what you typed stays.`, 'Reload the page')) return;
        const on = ((state.world.work || {}).ready || []).includes(host);
        if (!on && !await ask({ type: 'setSite', list: 'ready', site: host, on: true, whileOpen: true })) return;
        state.readyByMe = state.readyByMe || !on;
        await chrome.tabs.update(tabId, { active: true }).catch(() => toast('That tab is closed', { bad: true }));
        await chrome.tabs.reload(tabId).catch(() => undefined);
    }
    function draw() {
        $('real').textContent = R.realLine(state.calls);
        const list = state.calls.slice().reverse();
        put($('shown'), pictureBox(),
            missing().length > 0 && h('div', { class: 'card caution stack', id: 'missing' }, h('strong', {}, 'Not in this report'), h('ul', {}, missing().map((m) => h('li', {}, m))), !state.early && h('div', {}, btn('Do it again with recording on', again, { id: 'again', class: 'btn primary' }))),
            h('h2', {}, `Calls (${state.calls.length})`), list.length > 0 && h('div', { class: 'scroll-x', style: 'max-height:50vh;overflow:auto' }, h('table', { id: 'calls' }, h('thead', {}, h('tr', {}, ['In', 'On top', 'Call', 'Answer'].map((t) => h('th', {}, t)))), h('tbody', {}, list.map((c) => h('tr', {},
                h('td', {}, h('input', { type: 'checkbox', checked: state.picked.has(c.id), 'aria-label': `Include ${c.method} ${pathOf(c.url)}`, onchange: (e) => { if (e.target.checked) state.picked.add(c.id); else state.picked.delete(c.id); } })),
                h('td', {}, h('input', { type: 'radio', name: 'suspect', checked: state.suspect === c.id, 'aria-label': `Put ${c.method} ${pathOf(c.url)} on top`, onchange: () => { state.suspect = c.id; } })),
                h('td', { class: 'mono' }, `${c.method} ${pathOf(c.url)}`), h('td', {}, h('span', { class: c.failed || c.status >= 400 ? 'bad-text' : '' }, c.failed || String(c.status || '')), c.changed ? h('span', { class: 'hint' }, `, not real${c.by ? `: ${c.by}` : ''}`) : '')))))),
            h('h2', {}, `Errors (${state.errors.length})`), state.errors.length > 0 && h('ul', { class: 'plain', id: 'errors' }, state.errors.map((e) => h('li', { class: 'bad-text' }, e.message))));
        draws();
    }
    async function take() {
        const got = (await chrome.storage.session.get(KEY))[KEY];
        if (!got || got.tabId !== tabId) {
            if (!state.taken) $('real').textContent = 'This report is over. Start another from the side panel, on the page itself.';
            return;
        }
        // The picture is in session storage only until it is read.
        await chrome.storage.session.remove(KEY);
        state.taken = got;
        marks.length = 0;
        if (!words.title.value) words.title.value = got.title ? `Problem on "${got.title}"`.slice(0, 200) : '';
        await collect();
        put($('words'), field('repTitle', 'Title', words.title), field('repSteps', 'Steps', words.steps), field('repExpected', 'Expected', words.expected), field('repActual', 'What happened', words.actual),
            h('div', { class: 'bar' }, btn('Save as a file', toFile, { class: 'btn primary', id: 'saveReport' }), btn('Copy as text', toText, { id: 'copyReport' })), h('p', { class: 'hint' }, `Nothing is sent anywhere. The file holds ${plural(state.calls.length, 'call')} with ${state.calls.some((c) => c.text !== undefined) ? 'their answers' : 'no answers'}.`));
        draw();
        theme(state.world.settings.theme);
    }
    chrome.storage.onChanged.addListener((changes, area) => { if (area === 'session' && changes[KEY] && changes[KEY].newValue) take(); });
    send({ type: 'getRules' }).then((r) => theme(r && r.settings && r.settings.theme));
    take();
    window.SpliceTapReportPage = { state, marks, collect };
})();
