/**
 * SpliceTap manager: everything that comes in (feature 32) and goes out (31,
 * 33), and packs (29). Reading is done in options/import-worker.js; what is
 * new, changed or dangerous is decided by src/transfer.js and src/rule-review.js.
 */
(function () {
    'use strict';

    const { h, put, ask, send, toast, plural, save, copy, day, size, hostOf } = window.Kit;
    const M = window.Manager;
    const T = window.SpliceTapTransfer;
    const INLINE_MAX = 256 * 1024;
    const app = () => chrome.runtime.getManifest().version;
    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);
    const field = (label, control, hint) => { const id = control.id || (control.id = window.Kit.uid('f')); return h('div', { class: 'field' }, h('label', { for: id }, label), control, hint && h('span', { class: 'hint' }, hint)); };

    // --- Reading ----------------------------------------------------------------------------------

    let worker = null;
    let asks = 0;
    function inWorker(message) {
        if (!worker) worker = new window.Worker('import-worker.js');
        return new Promise((resolve) => {
            const id = ++asks;
            const on = ({ data }) => { if (data.ask === id) { worker.removeEventListener('message', on); resolve(data); } };
            worker.addEventListener('message', on);
            worker.onerror = (e) => resolve({ error: e.message || 'The file could not be read' });
            worker.postMessage(Object.assign({ ask: id }, message));
        });
    }
    /** XML needs the page's own parser; everything else goes to the worker. */
    let here = null;
    async function recognise(text) {
        here = null;
        if (text.trimStart()[0] === '<') {
            const found = T.recognise(text, {});
            if (!found.error) here = found;
            return found;
        }
        const got = await inWorker({ do: 'recognise', text });
        return got.error ? { error: got.error } : got.found;
    }
    async function prepare(options) {
        const opts = Object.assign({ app: app() }, options);
        if (here) return T.prepare(here, opts);
        const got = await inWorker({ do: 'prepare', options: opts });
        return got.error ? { ok: false, error: got.error } : got.made;
    }

    /**
     * Files get the names their bytes give them here, and answers too big for a
     * rule become files. -> Map of id -> bytes, to be kept once the person says yes.
     */
    async function settleFiles(world) {
        const { fromBase64, sha256 } = await M.store();
        const pending = new Map();
        const damaged = [];
        const ids = new Map();
        for (const f of world.files || []) {
            let bytes;
            try { bytes = fromBase64(f.base64 || ''); } catch (e) { damaged.push(f.name || 'a file'); continue; }
            const id = await sha256(bytes);
            pending.set(id, bytes);
            ids.set(f.id, { id, size: bytes.length });
        }
        async function fix(r) {
            if (!r || typeof r !== 'object') return;
            if (r.file && ids.has(r.file.id)) r.file = Object.assign({}, r.file, ids.get(r.file.id));
            const text = typeof r.bodyText === 'string' ? r.bodyText : typeof r.body === 'string' ? r.body : r.body && typeof r.body === 'object' ? JSON.stringify(r.body) : '';
            if (text.length > INLINE_MAX && r.ready !== true) {
                const bytes = new TextEncoder().encode(text);
                const id = await sha256(bytes);
                pending.set(id, bytes);
                r.file = { id, size: bytes.length, name: 'answer', text: true };
                delete r.body;
                delete r.bodyText;
            }
            for (const v of r.variants || []) await fix(v);
        }
        for (const rule of world.rules) await fix(rule.response);
        for (const rec of world.recordings) for (const call of rec.calls) await fix(call.response);
        return { pending, damaged };
    }

    // --- Coming in: one screen, four parts --------------------------------------------------------------

    const STATES = { new: 'New', same: 'Already here', changed: 'Changed', both: 'Changed here and in the file', mine: 'Changed only here', copy: 'Its id is taken: comes in as another', gone: 'You took it out' };
    let area = null;
    function drawImport(main) {
        area = h('div', { class: 'stack' });
        const paste = h('textarea', { rows: 5, id: 'paste', 'aria-label': 'Or paste it here', placeholder: 'Or paste it here: a file\'s text, or a cURL command', dir: 'ltr', spellcheck: 'false' });
        const file = h('input', { type: 'file', id: 'importFile', class: 'sr', tabindex: '-1', 'aria-label': 'The file to bring in', accept: '.json,.har,.yaml,.yml,.xml,.txt', onchange: () => { if (file.files[0]) readFile(file.files[0]); } });
        const drop = h('div', { class: 'drop stack' }, h('p', {}, 'Drop a file here'), h('div', {}, h('button', { type: 'button', class: 'btn primary', id: 'choose', onclick: () => file.click() }, 'Choose a file')), file,
            h('p', { class: 'hint' }, 'SpliceTap reads its own files and packs, HAR, cURL, OpenAPI and Swagger (JSON or YAML), Postman 2.1, Requestly, ModHeader, Resource Override and Charles. From Mockoon, export OpenAPI there first. From tweak, bring in a HAR file.'));
        for (const type of ['dragover', 'dragenter']) drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.add('over'); });
        drop.addEventListener('dragleave', () => drop.classList.remove('over'));
        drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) readFile(f); else if (e.dataTransfer.getData('text')) take(e.dataTransfer.getData('text'), 'What you dropped'); });
        main.append(waitingBox(), drop, paste, h('div', {}, btn('Read what I pasted', () => { if (paste.value.trim()) take(paste.value, 'What you pasted'); else paste.focus(); }, { id: 'readPaste' })), area);
    }
    async function readFile(f, handle) {
        if (f.size > T.LIMITS.BYTES) { toast('It is larger than 100 MB', { bad: true }); return null; }
        return take(await f.text(), f.name, handle);
    }

    async function take(text, name, handle) {
        if (!area || !area.isConnected) { window.location.hash = '#import'; await new Promise((r) => setTimeout(r, 30)); }
        put(area, h('p', { role: 'status' }, `Reading ${name}…`));
        const found = await recognise(text);
        if (found.error) { put(area, h('p', { class: 'card bad', role: 'alert', id: 'importError' }, found.error)); return; }
        const title = h('h3', { id: 'recognised' }, `${found.label}: ${plural(found.count, found.unit)}`);
        const go = async (options) => { put(area, h('p', { role: 'status' }, 'Looking at it…')); await review(await prepare(options || {}), { name, title, handle }); };
        if (found.choices && found.choices.hosts && found.choices.hosts.length > 1) {
            const boxes = found.choices.hosts.map((x) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', value: x.host, checked: x.api }), ` ${x.host} `, h('span', { class: 'hint' }, `${plural(x.calls, 'call')}${x.api ? '' : ', files of the page rather than data'}`)));
            put(area, title, h('fieldset', { class: 'card' }, h('legend', {}, 'Which hosts?'), boxes), h('p', { class: 'hint' }, 'A call that was made more than once becomes one rule with its answers in order. Sign-in headers are dropped.'), h('div', {}, btn('Go on', () => go({ hosts: boxes.map((b) => b.firstChild).filter((i) => i.checked).map((i) => i.value) }), { class: 'btn primary', id: 'goOn' })));
        } else if (found.choices && found.choices.operations) {
            const { operations, none } = found.choices;
            const boxes = operations.map((o) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', value: o.key, checked: !none }), ' ', h('span', { class: 'mono' }, o.key), o.name || o.summary ? h('span', { class: 'hint' }, ` ${o.name || o.summary}`) : ''));
            const set = (test) => boxes.forEach((b) => { b.firstChild.checked = test(b.firstChild.value); });
            put(area, title, none && h('p', { class: 'hint' }, 'There are many, so nothing is ticked yet.'), h('div', { class: 'bar' }, btn('All', () => set(() => true)), btn('None', () => set(() => false)), btn('The ones a page called', () => calledOnes(operations, set))),
                h('fieldset', { class: 'card', style: 'max-height:50vh;overflow:auto' }, h('legend', {}, 'Which operations?'), boxes), h('div', {}, btn('Go on', () => go({ operations: boxes.map((b) => b.firstChild).filter((i) => i.checked).map((i) => i.value) }), { class: 'btn primary', id: 'goOn' })));
        } else await go();
    }
    /** From the open pages' own lists of calls. */
    async function calledOnes(operations, set) {
        const calls = [];
        for (const tab of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })) {
            const got = await chrome.tabs.sendMessage(tab.id, { type: 'collect' }, { frameId: 0 }).catch(() => null);
            if (got && got.page) calls.push(...got.page.calls);
        }
        const hit = new Set();
        for (const c of calls) {
            let path;
            try { path = new URL(c.url).pathname; } catch (e) { continue; }
            for (const o of operations) {
                const [method, ...rest] = o.key.split(' ');
                const re = new RegExp(rest.join(' ').split(/\{[^}]+\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+') + '$');
                if (method.toUpperCase() === c.method && re.test(path)) hit.add(o.key);
            }
        }
        if (hit.size === 0) { toast('No open page has made one of these calls while SpliceTap was looking. Open the side panel, reload the page and try again.'); return; }
        set((key) => hit.has(key));
        toast(`${plural(hit.size, 'operation')} ticked.`);
    }

    async function review(made, { name, title, handle }) {
        if (!made.ok) { put(area, h('p', { class: 'card bad', role: 'alert', id: 'importError' }, made.error)); return; }
        const world = made.world;
        const { pending: files, damaged } = await settleFiles(world);
        for (const file of damaged) made.skipped.push({ name: file, reason: 'This file in it is damaged, so answers that use it have no body' });
        const all = await ask({ type: 'getEverything' });
        if (!all) return;
        const compared = T.compare(world, all);
        const { rows, removed, update, environments } = compared;
        const order = { both: 0, changed: 1, new: 2, copy: 2, gone: 3, mine: 4, same: 5 };
        const sorted = rows.slice().sort((a, b) => b.red.length - a.red.length || order[a.state] - order[b.state]);
        const count = h('span', { class: 'hint', role: 'status' });
        const said = () => { const n = rows.filter((r) => r.tick).length; count.textContent = `${n} of ${plural(rows.length, 'thing')} ticked`; bring.disabled = n === 0 && removed.every((r) => !r.tick) && environments.names.length + environments.added.length === 0 && world.recordings.length === 0; };
        const row = (r) => h('tr', {}, h('td', {}, h('input', { type: 'checkbox', checked: r.tick, 'aria-label': `Bring in ${r.item.name}`, onchange: (e) => { r.tick = e.target.checked; said(); } })),
            h('td', {}, h('strong', {}, r.item.name), h('div', { class: 'hint' }, r.what === 'scenario' ? `Scenario, ${plural((r.item.rules || []).length, 'rule')}` : `${window.SpliceTapDescribe.does(r.item)}. ${window.SpliceTapDescribe.calls(r.item.match)}`)),
            h('td', {}, STATES[r.state], ['both', 'changed', 'mine'].includes(r.state) && h('div', {}, h('select', { 'aria-label': `Which ${r.item.name}`, onchange: (e) => { r.choice = e.target.value; r.tick = r.choice !== 'mine' || r.state === 'changed'; said(); } }, [['theirs', 'The file\'s'], ['mine', 'Mine'], ['both', 'Both']].map(([v, t]) => h('option', { value: v, selected: r.choice === v }, t))))),
            h('td', {}, r.red.map((x) => h('div', {}, h('span', { class: 'red' }, x.text), x.code && h('details', {}, h('summary', {}, 'Show the code'), h('pre', { class: 'code', tabindex: '0' }, x.code)))), r.notes.map((n) => h('div', { class: 'hint' }, n))));
        const table = h('tbody', {}, sorted.slice(0, 200).map(row));
        const bring = btn(update ? 'Update the pack' : 'Bring in what is ticked', commit, { class: 'btn primary', id: 'bringIn' });
        const reds = rows.filter((r) => r.red.length > 0).length;
        const keep = h('input', { type: 'checkbox', id: 'keepAsItWas' });
        const canKeep = !world.pack && rows.some((r) => r.what === 'rule' && (r.state === 'new' || r.state === 'copy') && (r.item.enabled || (world.groups || []).some((g) => g.id === r.item.groupId)));
        const section = (heading, ...body) => h('section', { class: 'stack' }, h('h3', {}, heading), body);
        put(area, title,
            update && h('p', {}, `You have version ${update.version} of "${update.name}". This is version ${world.pack.version}.`), world.pack && world.pack.notes && h('p', { class: 'card' }, world.pack.notes),
            section('What it can do', h('p', {}, reds > 0 ? `${plural(reds, 'thing')} to look at first, in red: calls sent to another place, code, or rules on every site.` : 'Nothing in it sends calls elsewhere, runs code or acts on every site.'),
                h('div', { class: 'bar' }, btn('Tick all', () => { rows.forEach((r) => { r.tick = r.state !== 'same'; }); put(table, sorted.slice(0, 200).map(row)); said(); }), btn('Tick none', () => { rows.forEach((r) => { r.tick = false; }); put(table, sorted.slice(0, 200).map(row)); said(); }), count),
                h('div', { class: 'scroll-x', style: 'max-height:55vh;overflow:auto' }, h('table', { class: 'review', id: 'review' }, h('thead', {}, h('tr', {}, h('th', {}, h('span', { class: 'sr' }, 'Bring in')), h('th', {}, 'Name'), h('th', {}, 'Here'), h('th', {}, 'What it can do'))), table)),
                sorted.length > 200 && btn(`Show the other ${sorted.length - 200}`, (e) => { table.append(...sorted.slice(200).map(row)); e.target.remove(); }),
                removed.length > 0 && h('fieldset', { class: 'card' }, h('legend', {}, 'No longer in the file'), removed.map((r) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', checked: r.tick, onchange: (e) => { r.tick = e.target.checked; said(); } }), ` Take out "${r.item.name}"${r.edited ? ' (you changed it)' : ''}`)))),
            environments.names.length + environments.added.length + environments.differs.length + environments.sites.length > 0 && section('Environments', environments.names.length > 0 && h('p', {}, `New: ${environments.names.join(', ')}`), environments.added.length > 0 && h('p', {}, `Values added: ${Array.from(new Set(environments.added.map((a) => a.name))).join(', ')}${environments.added.some((a) => a.secret) ? '. Secret ones come without their value' : ''}`),
                environments.differs.map((d) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', 'data-take': d.name }), ` Take ${d.name} in ${d.environment}: ${d.theirs} (yours: ${d.mine})`)),
                environments.sites.map((s) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', 'data-site': s.site, checked: true }), ` Use ${s.environment} on ${s.site}`)),
                h('p', { class: 'hint' }, 'A rule here that sends calls to an address made of one of these waits for your approval again.')),
            world.recordings.length > 0 && section('Recordings', h('p', {}, world.recordings.map((r) => `${r.name}, ${plural(r.calls.length, 'call')}`).join('; '))),
            made.changed.length > 0 && section('Changed on the way', h('ul', { class: 'plain', id: 'changedOnTheWay' }, made.changed.slice(0, 200).map((c) => h('li', {}, c.name ? `${c.name}: ` : '', c.message)))),
            made.skipped.length > 0 && section('Skipped', h('ul', { class: 'plain', id: 'skipped' }, made.skipped.slice(0, 200).map((c) => h('li', {}, c.name ? `${c.name}: ` : '', c.reason)), made.skipped.length > 200 && h('li', {}, `and ${made.skipped.length - 200} more`))),
            canKeep && h('label', {}, keep, ' Keep its folders, and leave on what is on in the file. For moving to another computer.'),
            h('p', { class: 'hint' }, update ? 'What is new comes in switched off. A backup is made first.' : `${canKeep ? 'Without that tick, everything' : 'Everything'} comes in switched off, in a folder of its own. ${canKeep && reds > 0 ? 'What is marked red comes in switched off either way. ' : ''}A backup is made first, and one Undo takes it all out again.`), h('div', { class: 'bar' }, bring));
        said();

        async function commit() {
            bring.disabled = true;
            const { store } = await M.store();
            try {
                for (const [, bytes] of files) await store.put(bytes);
            } catch (error) {
                toast('There is no room for the files in it. See Storage.', { bad: true });
                bring.disabled = false;
                return;
            }
            const label = String(name).replace(/\.(?:json|har|ya?ml|xml|txt)$/i, '').slice(0, 60);
            const mint = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
            const chosen = T.choose(world, compared, { folder: { id: update && all.groups.find((g) => g.packId === update.id) ? all.groups.find((g) => g.packId === update.id).id : mint('group'), name: world.pack ? world.pack.name : label }, mint, keep: canKeep && keep.checked ? all.groups : null });
            const taken = Array.from(area.querySelectorAll('input[data-take]')).filter((i) => i.checked).map((i) => i.dataset.take);
            const answer = await ask({ type: 'takeIn', chosen, environments: T.mergeEnvironments(world.environments, all.environments, taken, Array.from(area.querySelectorAll('input[data-site]')).filter((i) => i.checked).map((i) => i.dataset.site)), recordings: world.recordings, watches: world.watches, label });
            if (!answer) { bring.disabled = false; return; }
            if (handle && world.pack) await link(world.pack.id, handle);
            await M.refresh();
            const undo = async () => { if (await ask({ type: 'undoTakeIn', undo: answer.undo, recordings: answer.recordings })) { await M.refresh(); put(area, h('p', { role: 'status' }, 'Taken out again. Everything is as it was.')); } };
            put(area, h('div', { class: 'card stack', role: 'status', id: 'broughtIn' }, h('p', { class: 'ok' }, `${plural(answer.added, 'rule')} brought in${Object.keys(chosen.replace).length ? `, ${plural(Object.keys(chosen.replace).length, 'rule')} updated` : ''}${chosen.remove.length ? `, ${plural(chosen.remove.length, 'rule')} taken out` : ''}.${chosen.keep ? '' : ' New ones are switched off.'}`),
                (answer.problems || []).map((p) => h('p', { class: 'bad-text' }, p)), h('div', { class: 'bar' }, btn('Undo', undo, { id: 'undoImport' }), btn('See them', () => { window.SpliceTapManagerRules.view.group = chosen.keep ? '' : chosen.folder.id; window.location.hash = '#rules'; }))));
            const main = area.parentNode;
            main.querySelector('#waiting').replaceWith(waitingBox());
        }
    }

    /** Code and addresses that came in a file, one by one (feature 32). */
    function waitingBox() {
        const box = h('div', { id: 'waiting' });
        const Review = window.SpliceTapRuleReview;
        const w = M.state.work;
        const waiting = new Set((w && w.waiting) || []);
        if (waiting.size === 0) return box;
        const rows = [];
        for (const rule of M.state.rules) for (const red of Review.review(rule, {}).red) if (red.key && waiting.has(red.key) && !rows.some((r) => r.red.key === red.key)) rows.push({ rule, red });
        if (rows.length === 0) return box;
        put(box, h('section', { class: 'card caution stack' }, h('h3', {}, 'Waiting for your approval'), h('p', {}, 'This came in a file. It does nothing until you have read it and said yes. If it changes by one character, you are asked again.'),
            h('ul', { class: 'plain stack' }, rows.map(({ rule, red }) => h('li', { class: 'stack' }, h('strong', {}, `${rule.name}: ${red.text}`), red.code && h('pre', { class: 'code', tabindex: '0' }, red.code), h('div', {}, btn(red.kind === 'code' ? 'Allow this code' : 'Allow this address', async () => { if (await ask({ type: 'approve', key: red.key })) { await M.refresh(); box.replaceWith(waitingBox()); } })))))));
        return box;
    }

    // --- Going out --------------------------------------------------------------------------------------------

    function drawExport(main, what) {
        const picked = Object.fromEntries(String(what || '').split('/').filter(Boolean).map((p) => { const [k, v] = p.split('='); return [k, (v || '').split(',').filter(Boolean)]; }));
        const { rules, work } = M.state;
        const form = h('select', { id: 'exportAs' }, [['splicetap', 'SpliceTap file'], ['playwright', 'Playwright test'], ['msw', 'MSW handlers'], ['cypress', 'Cypress test'], ['har', 'HAR file']].map(([v, t]) => h('option', { value: v }, t)));
        const which = h('select', { id: 'exportWhat' }, h('option', { value: 'all' }, `Everything (${plural(rules.length, 'rule')})`), picked.rules && h('option', { value: 'rules', selected: true }, plural(picked.rules.length, 'picked rule')), h('option', { value: 'on' }, 'The rules that are on'), work.scenarios.map((s) => h('option', { value: 'scenario:' + s.id, selected: !!picked.scenarios && picked.scenarios[0] === s.id }, `Scenario: ${s.name}`)), work.packs.map((p) => h('option', { value: 'pack:' + p.id, selected: !!picked.pack && picked.pack[0] === p.id }, `Pack: ${p.name}`)));
        const files = h('input', { type: 'checkbox', checked: true });
        const secrets = h('input', { type: 'checkbox' });
        const own = h('div', { class: 'stack' }, h('label', {}, files, ' With files and big answers'), h('label', { id: 'secretsRow' }, secrets, ' With the values of secrets. Anyone with the file can read them.'));
        const out = h('div', { class: 'stack', id: 'exported' });
        const show = () => { own.hidden = form.value !== 'splicetap'; own.querySelector('#secretsRow').hidden = which.value !== 'all'; put(out); };
        form.addEventListener('change', show);
        which.addEventListener('change', show);
        main.append(h('div', { class: 'columns' }, field('What', which), field('As', form)), own, h('div', { class: 'bar' }, btn('Go on', () => (form.value === 'splicetap' ? asFile(which.value, picked, files.checked, secrets.checked && which.value === 'all') : asCode(form.value, which.value, picked, out)), { class: 'btn primary', id: 'exportGo' })),
            h('p', { class: 'hint' }, 'To run a SpliceTap file inside Playwright as it is, with half answers, streams and sockets, use the Playwright helper: see "Use a scenario in automated tests" in Help.'), out);
        show();
    }
    const whatOf = (value, picked) => (value === 'all' ? { all: true } : value === 'rules' ? { rules: picked.rules } : value === 'on' ? { rules: M.state.rules.filter((r) => r.enabled === true).map((r) => r.id) } : value.startsWith('scenario:') ? { scenarios: [value.slice(9)] } : { packId: value.slice(5) });

    async function worldOf(what, withFiles) {
        const all = await ask({ type: 'getEverything' });
        if (!all) return null;
        const pack = what.packId ? all.packs.find((p) => p.id === what.packId) : null;
        const chosen = T.select(all, Object.assign({}, what, { pack: pack && { id: pack.id, name: pack.name, version: pack.version, notes: pack.notes } }));
        const { store, toBase64 } = await M.store();
        const recordings = [];
        const list = chosen.recordingIds === null ? (await ask({ type: 'listRecordings' })).recordings.filter((r) => !r.unsaved).map((r) => r.id) : chosen.recordingIds;
        for (const id of list) { const got = await send({ type: 'getRecording', id }); if (got && got.recording) recordings.push(got.recording); }
        const used = new Map();
        const find = (r) => { if (r && r.file) used.set(r.file.id, r.file); for (const v of (r && r.variants) || []) find(v); };
        chosen.rules.forEach((r) => find(r.response));
        recordings.forEach((rec) => rec.calls.forEach((c) => find(c.response)));
        const files = [];
        const missing = [];
        if (withFiles) for (const [id, f] of used) { const bytes = await store.get(id); if (bytes) files.push({ id, name: f.name || 'answer', type: f.type || (f.text ? 'text/plain' : 'application/octet-stream'), size: bytes.length, base64: toBase64(bytes) }); else missing.push(f.name || id); }
        return Object.assign({}, chosen, { recordings, files, missing });
    }

    async function asFile(value, picked, withFiles, secrets) {
        const world = await worldOf(whatOf(value, picked), withFiles);
        if (!world) return;
        if (world.rules.length + world.scenarios.length + world.recordings.length + world.environments.names.length === 0) { toast('There is nothing to export yet.'); return; }
        const name = world.pack ? `${world.pack.name} ${world.pack.version}` : value.startsWith('scenario:') ? world.scenarios[0].name : 'splicetap';
        const made = await maskAndWrite(world, secrets);
        if (!made) return;
        save(`${name.replace(/[^\w.-]+/g, '-').toLowerCase()}.splice.json`, made.text);
        toast(world.missing.length > 0 ? `Saved, without ${plural(world.missing.length, 'file')} that is missing here.` : 'Saved.');
    }
    /** Through the one screen: the world as it may leave, its text files looked through too. Null: not sent. */
    async function passWorld(world, yes) {
        const { fromBase64, toBase64, sha256 } = await M.store();
        const texts = new Map(world.files.filter((f) => /^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|javascript|x-www-form-urlencoded))/.test(f.type)).map((f) => [f.id, new TextDecoder().decode(fromBase64(f.base64))]));
        const passed = await window.SpliceTapPrivate.pass({
            mask: (options) => {
                if (!options) return { world, found: [], warnings: [], texts: null };
                const made = window.SpliceTapMask.maskWorld(world, options);
                made.texts = new Map(Array.from(texts, ([id, text]) => [id, made.masker.body(text)]));
                made.found = made.masker.found();
                return made;
            }, yes
        });
        if (!passed) return null;
        const files = [];
        const names = new Map();
        for (const f of world.files) {
            const text = passed.texts && passed.texts.get(f.id);
            if (text === undefined || text === null || text === texts.get(f.id)) { files.push(f); continue; }
            const bytes = new TextEncoder().encode(text);
            const id = await sha256(bytes);
            names.set(f.id, id);
            files.push(Object.assign({}, f, { id, size: bytes.length, base64: toBase64(bytes) }));
        }
        const point = (r) => (r && typeof r === 'object' ? Object.assign({}, r, r.file && names.has(r.file.id) ? { file: Object.assign({}, r.file, { id: names.get(r.file.id) }) } : null, Array.isArray(r.variants) ? { variants: r.variants.map(point) } : null) : r);
        return Object.assign({}, passed.world, {
            files, rules: passed.world.rules.map((r) => (r.response ? Object.assign({}, r, { response: point(r.response) }) : r)),
            recordings: passed.world.recordings.map((rec) => Object.assign({}, rec, { calls: rec.calls.map((c) => Object.assign({}, c, { response: point(c.response) })) }))
        });
    }
    async function maskAndWrite(world, secrets) {
        const passed = await passWorld(world, 'Save the file');
        if (!passed) return null;
        return { text: window.SpliceTapFormat.write(Object.assign({}, passed, { recordings: passed.recordings.map(T.recordingToFile) }), { app: app(), secrets }) };
    }

    async function asCode(tool, value, picked, out) {
        const all = await ask({ type: 'getEverything' });
        if (!all) return;
        const what = whatOf(value, picked);
        const scenario = what.scenarios ? all.scenarios.find((s) => s.id === what.scenarios[0]) : null;
        const ids = what.rules && new Set(what.rules);
        // As they act: answers chosen, values filled in. The value of a secret is
        // never written into code: a name stands in its place.
        const secretNames = [];
        const environments = Object.assign({}, all.environments, {
            values: all.environments.values.map((v) => {
                if (v.secret !== true) return v;
                secretNames.push(v.name);
                return Object.assign({}, v, { values: Object.fromEntries(all.environments.names.map((n) => [n, 'SECRET_' + v.name])) });
            })
        });
        const setup = window.SpliceTapSetup.tabSetup({
            rules: all.rules.filter((r) => (scenario ? true : what.packId ? r.packId === what.packId : !ids || ids.has(r.id))).map((r) => (scenario ? r : Object.assign({}, r, { enabled: true }))), groups: scenario ? all.groups : [], scenarios: all.scenarios, environments,
            browser: { active: true, scenario: scenario ? scenario.id : null, environment: M.state.work.browser.environment, shaky: [] }, tab: {}, runs: {}
        });
        const { store, toBase64 } = await M.store();
        const files = [];
        for (const r of setup.rules) for (const x of [r.response].concat((r.response && r.response.variants) || [])) if (x && x.file && !files.some((f) => f.id === x.file.id)) { const bytes = await store.get(x.file.id); if (bytes) files.push({ id: x.file.id, name: x.file.name, type: x.file.type, size: bytes.length, base64: toBase64(bytes) }); }
        const recording = scenario && scenario.recordingId ? ((await send({ type: 'getRecording', id: scenario.recordingId })) || {}).recording : null;
        const passed = await passWorld({
            rules: setup.rules, recordings: recording ? [recording] : [], files, scenarios: scenario ? [scenario] : [],
            watches: scenario ? all.watches.filter((w) => (scenario.watches || []).includes(w.id)) : []
        }, 'Make it');
        if (!passed) return;
        const [mine] = passed.scenarios;
        const title = mine ? mine.name : 'SpliceTap rules';
        let made;
        if (tool === 'har') {
            made = window.SpliceTapExporters.har.exportHar({ recording: passed.recordings[0], rules: passed.rules, app: app(), bodyOf: (id) => passed.files.find((f) => f.id === id) });
            made.name = `${title.replace(/[^\w.-]+/g, '-').toLowerCase()}.har`;
        } else made = window.SpliceTapExporters.code.exportCode({
            tool, title, rules: passed.rules, files: passed.files, start: mine && mine.start, watches: passed.watches, recording: recording ? passed.recordings[0].name : undefined, shaky: scenario && scenario.shaky,
            fill: (text) => window.SpliceTapPlaceholders.processDynamicResponseToString(text, { url: 'https://example.com/', method: 'GET', headers: {}, body: null }, /^\s*[[{]/.test(text))
        });
        // What never got as far as the code is said too.
        const nameOf = (id) => (all.rules.find((r) => r.id === id) || {}).name || 'A rule';
        for (const p of setup.problems) made.cannot.push(p.kind === 'missing' ? { rule: title, reason: `${plural(p.count, 'rule')} of it no longer ${p.count === 1 ? 'exists' : 'exist'}` } : { rule: nameOf(p.ruleId), reason: `there is no value for ${p.missing.join(', ')}${p.environment ? ` in ${p.environment}` : ': no environment is chosen'}, so the rule is left out` });
        const text = JSON.stringify(passed.rules);
        for (const name of secretNames) if (text.includes('SECRET_' + name)) made.cannot.push({ rule: name, reason: `a secret is not written into code: put its value where it says SECRET_${name}` });
        put(out, made.cannot.length > 0 && h('section', { class: 'card caution' }, h('h3', {}, 'What it cannot say'), h('ul', {}, made.cannot.map((c) => h('li', {}, `${c.rule}: ${c.reason}`)))), (made.notes || []).length > 0 && h('ul', { class: 'hint' }, made.notes.map((c) => h('li', {}, `${c.rule}: ${c.reason}`))),
            h('div', { class: 'bar' }, btn('Save the file', () => save(made.name, made.text, 'text/plain'), { class: 'btn primary' }), btn('Copy', () => copy(made.text, 'Copied'))), h('pre', { class: 'code', tabindex: '0', id: 'code' }, made.text.slice(0, 200000)));
    }

    // --- Packs -----------------------------------------------------------------------------------------------------

    const linked = new Map(); // pack id -> { state, at }
    async function link(packId, handle) { const { store } = await M.store(); await store.save('handles', { id: packId, handle, at: Date.now(), size: 0 }); }

    function drawPacks(main) {
        const box = h('div', { class: 'stack' });
        main.append(h('p', { class: 'hint' }, 'A pack is a named set of rules and scenarios that a team shares as a file. Opening a newer version updates it in place. What is on, and which scenario, stays yours.'),
            h('div', { class: 'bar' }, btn('Make a pack', () => editPack(null), { class: 'btn primary', id: 'newPack' }), btn('Open a pack', openPack)), box);
        const fill = async () => {
            const { packs } = M.state.work;
            put(box, packs.length === 0 ? h('p', {}, 'No packs yet.') : h('ul', { class: 'plain stack', id: 'packs' }, packs.map((p) => {
                const mine = M.state.rules.filter((r) => r.packId === p.id);
                const edited = mine.filter((r) => Object.keys(p.rules).length > 0 && p.rules[r.id] !== T.contentOf(r)).length;
                const l = linked.get(p.id);
                return h('li', { class: 'card stack' }, h('div', { class: 'bar' }, h('strong', {}, p.name), h('span', { class: 'chip' }, `version ${p.version}`), h('span', { class: 'hint' }, `${plural(mine.length, 'rule')}${edited ? `, ${edited} changed here` : ''}`)), p.notes && h('p', { class: 'hint' }, p.notes),
                    l && h('p', { class: 'hint' }, l.state === 'changed' ? 'The linked file has changed.' : l.state === 'ask' ? `Linked to a file, last checked ${day(l.at)}. Chrome asks again after a restart.` : l.state === 'gone' ? 'The linked file is no longer there.' : `Linked to ${l.name}. The same as here, checked ${day(l.at)}.`),
                    h('div', { class: 'bar' }, btn('Change', () => editPack(p)), btn('Save it as a file', () => savePack(p, false)), window.showSaveFilePicker && btn(l ? 'Save to the linked file' : 'Link a file', () => savePack(p, true)), l && l.state === 'ask' && btn('Reconnect', async () => { await l.handle.requestPermission({ mode: 'read' }); await checkLinks(); fill(); }), l && l.state === 'changed' && btn('Open what changed', async () => { const f = await l.handle.getFile(); window.location.hash = '#import'; setTimeout(() => readFile(f, l.handle), 50); }, { class: 'btn primary' }),
                        btn('Open a newer version', openPack), btn('Remove', async () => { if (!await window.Kit.confirm(`Remove "${p.name}"?`, `Its ${plural(mine.length, 'rule')} and scenarios go too. A backup is made first.`, 'Remove', true)) return; const a = await ask({ type: 'deletePack', id: p.id }); if (a) { toast('Removed.', { undo: () => ask({ type: 'undoTakeIn', undo: a.undo }).then(async () => { await M.refresh(); fill(); }) }); await M.refresh(); fill(); } })));
            })));
        };
        fill();
        checkLinks().then(() => { if (box.isConnected) fill(); });
        const again = () => { if (!box.isConnected) { window.removeEventListener('focus', again); return; } checkLinks().then((changed) => { if (changed) window.Kit.still(box, fill); }); };
        window.addEventListener('focus', again);
        drawPacks.fill = () => window.Kit.still(box, fill);
    }
    /** Reads the linked files again; true when what is said about one has changed. A press that brings the window to the front must still find its button. */
    async function checkLinks() {
        const { store, sha256 } = await M.store();
        const said = () => JSON.stringify(Array.from(linked, ([id, l]) => [id, l.name, l.state]));
        const before = said();
        for (const p of M.state.work.packs) {
            const kept = await store.load('handles', p.id).catch(() => null);
            if (!kept || !kept.handle) continue;
            const l = { handle: kept.handle, name: kept.handle.name, at: kept.at, state: 'ask' };
            linked.set(p.id, l);
            try {
                if (await kept.handle.queryPermission({ mode: 'read' }) !== 'granted') continue;
                const hash = await sha256(await (await kept.handle.getFile()).text());
                l.state = kept.hash && kept.hash !== hash ? 'changed' : 'same';
                l.at = Date.now();
                await store.save('handles', Object.assign(kept, { at: l.at, hash: kept.hash || hash }));
            } catch (e) { l.state = e && e.name === 'NotFoundError' ? 'gone' : 'ask'; }
        }
        return said() !== before;
    }
    async function openPack() {
        if (window.showOpenFilePicker) {
            let handle;
            try { [handle] = await window.showOpenFilePicker(); } catch (e) { return; }
            window.location.hash = '#import';
            setTimeout(async () => readFile(await handle.getFile(), handle), 50);
        } else window.location.hash = '#import';
    }
    async function savePack(p, toLinked) {
        // Once the file is written, what it holds is what a newer version is compared with.
        const written = () => ask({ type: 'savePack', written: true, pack: { id: p.id, name: p.name, version: p.version, notes: p.notes } });
        const world = await worldOf({ packId: p.id }, true);
        if (!world) return;
        let handle = null;
        if (toLinked) {
            const l = linked.get(p.id);
            handle = l && l.handle;
            try {
                if (handle && await handle.requestPermission({ mode: 'readwrite' }) !== 'granted') handle = null;
                if (!handle) handle = await window.showSaveFilePicker({ suggestedName: `${p.name.replace(/[^\w.-]+/g, '-').toLowerCase()}.splice.json` });
            } catch (e) { return; }
        }
        const made = await maskAndWrite(world, false);
        if (!made) return;
        if (!handle) { save(`${p.name} ${p.version}`.replace(/[^\w.-]+/g, '-').toLowerCase() + '.splice.json', made.text); await written(); await M.refresh(); drawPacks.fill(); return; }
        const stream = await handle.createWritable();
        await stream.write(made.text);
        await stream.close();
        const { store, sha256 } = await M.store();
        await store.save('handles', { id: p.id, handle, at: Date.now(), size: 0, hash: await sha256(made.text) });
        await written();
        await checkLinks();
        toast(`Saved to ${handle.name}.`);
        await M.refresh();
        drawPacks.fill();
    }
    async function editPack(p) {
        const name = h('input', { type: 'text', value: p ? p.name : '', maxlength: 100 });
        const version = h('input', { type: 'text', value: p ? p.version : '1', maxlength: 40 });
        const notes = h('textarea', { rows: 3, value: p ? p.notes : '', maxlength: 5000 });
        const pickRules = M.state.rules.map((r) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', value: r.id, checked: p ? r.packId === p.id : false, disabled: !!r.packId && (!p || r.packId !== p.id) }), ' ' + r.name));
        const pickScenarios = M.state.work.scenarios.map((s) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', value: s.id, checked: p ? s.packId === p.id : false }), ' ' + s.name));
        const ticked = (list) => list.map((l) => l.firstChild).filter((i) => i.checked).map((i) => i.value);
        const done = await window.Kit.dialog({ title: p ? 'Change the pack' : 'Make a pack', wide: true, body: [h('div', { class: 'columns' }, field('Name', name), field('Version', version)), field('Notes for the team', notes), h('div', { class: 'columns' }, h('fieldset', { style: 'max-height:40vh;overflow:auto' }, h('legend', {}, 'Rules'), pickRules), h('fieldset', { style: 'max-height:40vh;overflow:auto' }, h('legend', {}, 'Scenarios'), pickScenarios))],
            buttons: [{ text: 'Cancel', value: null }, { text: 'Save', primary: true, check: async () => (await ask({ type: 'savePack', pack: { id: p ? p.id : undefined, name: name.value, version: version.value, notes: notes.value }, rules: ticked(pickRules), scenarios: ticked(pickScenarios) })) || false }] });
        if (done) { await M.refresh(); drawPacks.fill(); }
    }

    M.section('import', { title: 'Bring in', group: 'In and out', draw: drawImport });
    M.section('export', { title: 'Send out', group: 'In and out', draw: drawExport });
    M.section('packs', { title: 'Packs', group: 'In and out', draw: drawPacks });
    window.SpliceTapManagerMoving = { take, readFile, worldOf, hostOf, size };
})();
