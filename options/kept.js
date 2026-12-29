/**
 * SpliceTap manager: recordings (feature 4) and what changed between two of
 * them (26), saved checks (23), and storage with its backups (34).
 */
(function () {
    'use strict';

    const { h, put, ask, send, toast, plural, day, size, confirm, pathOf } = window.Kit;
    const M = window.Manager;
    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);

    // --- Recordings -----------------------------------------------------------------------------------

    function drawRecordings(main) {
        const box = h('div', { class: 'stack' });
        main.append(h('p', { class: 'hint' }, 'A recording keeps every answer of one visit, in order. Record from the side panel, on the page itself. Its scenario plays it back.'), box);
        const fill = async () => {
            const answer = await ask({ type: 'listRecordings' });
            if (!answer) return;
            const list = answer.recordings.filter((r) => !r.unsaved);
            const pick = (id, i) => h('select', { id, 'aria-label': i ? 'After' : 'Before' }, list.map((r, k) => h('option', { value: r.id, selected: k === (i ? 0 : 1) }, `${r.name}, ${day(r.at)}`)));
            put(box, list.length === 0 && h('p', {}, 'No recordings yet.'), h('ul', { class: 'plain stack', id: 'recordings' }, list.map((r) => {
                const s = M.state.work.scenarios.find((x) => x.recordingId === r.id);
                return h('li', { class: 'card bar' }, h('div', { style: 'flex:1;min-width:180px' }, h('strong', {}, r.name), h('div', { class: 'hint' }, `${day(r.at)}, ${plural(r.calls, 'call')}, ${size(r.size)}${r.url ? `, ${window.Kit.hostOf(r.url)}` : ''}${r.ignore.length ? `. Does not look at ${r.ignore.join(', ')}` : ''}`)),
                    s && btn('Open and play', async () => { await ask({ type: 'useScenario', id: s.id }); chrome.tabs.create({ url: s.start || r.url }); }), btn('See its calls', () => calls(r)), s && btn('As code or a file', () => { window.location.hash = '#export/scenarios=' + s.id; }),
                    btn('Delete', async () => { const a = await ask({ type: 'deleteRecording', id: r.id }); if (!a) return; toast(`"${r.name}" is deleted.`, { undo: () => ask({ type: 'restoreRecording', recording: a.recording, scenarios: a.scenarios }).then(async () => { await M.refresh(); fill(); }) }); await M.refresh(); fill(); }, { 'aria-label': `Delete ${r.name}` }));
            })),
            list.length > 1 && h('section', { class: 'card stack' }, h('h3', {}, 'What changed between two'), h('p', { class: 'hint' }, 'Before and after a release, or QA and staging. Compares the shape of the answers: fields that are new, gone, of another type or newly empty. Values only if you tick it: they differ whenever the data does.'),
                h('div', { class: 'bar' }, 'Before', pick('before', 0), 'After', pick('after', 1), h('label', {}, h('input', { type: 'checkbox', id: 'compareValues' }), ' Values too'), btn('Compare', compare, { class: 'btn primary', id: 'compare' })), h('div', { id: 'compared', role: 'status' })));
        };
        fill();
    }
    async function whole(id) {
        const got = await ask({ type: 'getRecording', id });
        if (!got) return null;
        const { store } = await M.store();
        const list = [];
        for (const c of got.recording.calls) {
            const r = c.response || {};
            const text = r.file ? await store.text(r.file.id) : typeof r.body === 'string' ? r.body : r.stream ? '' : r.body ? JSON.stringify(r.body) : '';
            const headers = Object.fromEntries(Object.entries(r.headers || c.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
            list.push({ method: c.method, url: c.url, requestBody: c.requestBody, status: c.status, ms: c.ms, headers, text: text || '' });
        }
        return { name: got.recording.name, calls: list };
    }
    async function compare() {
        const out = document.getElementById('compared');
        put(out, h('p', {}, 'Comparing…'));
        const [a, b] = [await whole(document.getElementById('before').value), await whole(document.getElementById('after').value)];
        if (!a || !b) return;
        const result = window.SpliceTapShape.compareRecordings(a, b, { matcher: window.SpliceTapMatcher, values: document.getElementById('compareValues').checked });
        window.SpliceTapDifferences.leaveOut(result.rows, (await window.Kit.send({ type: 'getWork' })).work.ignored);
        const words = { gone: 'No longer called', new: 'New call', changed: 'Changed', slower: 'Slower', count: 'Made more or fewer times' };
        put(out, h('p', {}, result.rows.length === 0 ? document.getElementById('compareValues').checked ? 'No difference at all.' : 'No difference in shape, status or number of calls.' : `${plural(result.rows.length, 'call')} with a difference, ${result.same} the same.`),
            h('ul', { class: 'plain stack' }, result.rows.map((r) => h('li', { class: 'card' }, h('div', { class: 'bar' }, h('strong', { class: 'mono' }, r.name), h('span', { class: 'chip' }, words[r.kind]), r.before !== r.after && h('span', { class: 'hint' }, `${r.before} times before, ${r.after} after`)),
                window.SpliceTapDifferences.list(r.differences, (d) => [btn('Always ignore', async () => { if (await ask({ type: 'ignoreDifference', key: r.name, path: d.path })) compare(); }, { class: 'btn quiet', 'aria-label': `Always ignore ${d.path} of ${r.name}` })],
                    r.slower && h('li', {}, `${Math.round(r.slower.from)} ms before, ${Math.round(r.slower.to)} ms after. One slow call proves nothing: record again to be sure.`))))));
    }
    async function calls(r) {
        const got = await ask({ type: 'getRecording', id: r.id });
        if (got) window.Kit.dialog({ title: r.name, wide: true, body: h('div', { class: 'scroll-x' }, h('table', {}, h('thead', {}, h('tr', {}, ['Call', 'Answer', 'Time'].map((t) => h('th', {}, t)))), h('tbody', {}, got.recording.calls.map((c) => h('tr', {}, h('td', { class: 'mono' }, `${c.method} ${pathOf(c.url)}`), h('td', {}, c.response ? (c.response.fault ? 'No connection' : String(c.status)) : `Not kept: ${c.note || 'too large'}`), h('td', {}, `${c.ms || 0} ms`)))))) });
    }

    // --- Checks --------------------------------------------------------------------------------------------

    function drawChecks(main) {
        const box = h('div', {});
        main.append(h('p', { class: 'hint' }, 'Each check loads one page with its calls failed, slow and empty, and keeps a picture of each. Start one from the side panel, on the page itself.'), box);
        const fill = async () => {
            const answer = await ask({ type: 'listChecks' });
            if (!answer) return;
            put(box, answer.checks.length === 0 ? h('p', {}, 'No checks yet.') : h('ul', { class: 'plain stack', id: 'checks' }, answer.checks.map((c) => h('li', { class: 'card bar' }, h('div', { style: 'flex:1;min-width:180px' }, h('strong', {}, c.name), h('div', { class: 'hint' }, `${c.host}, ${day(c.at)}, ${plural(c.runs, 'run')}${c.saved ? '' : ', not kept: it goes when room is needed'}${c.last ? `. ${Object.entries(c.last).map(([w, n]) => `${w}: ${n}`).join(', ')}` : ''}`)),
                btn('Open', () => chrome.tabs.create({ url: chrome.runtime.getURL(`options/check.html?id=${c.id}`) }), { 'aria-label': `Open ${c.name}` }), btn('Delete', async () => { if (await confirm(`Delete "${c.name}"?`, 'Its pictures and marks go too. This cannot be undone.', 'Delete', true) && await ask({ type: 'deleteCheck', id: c.id })) fill(); }, { 'aria-label': `Delete ${c.name}` })))));
        };
        fill();
    }

    // --- Storage -----------------------------------------------------------------------------------------------

    const KINDS = [
        ['rules', 'Rules, scenarios, environments, packs', 'In the extension\'s storage', 'Until you delete them', null],
        ['files', 'Files and big answers', 'In the file store', 'While a rule, a recording or a backup uses them', null],
        ['recordings', 'Named recordings', 'In the file store', 'Until you delete them', 'All named recordings and their scenarios are deleted.'],
        ['unsaved', 'Unsaved recordings', 'In the file store', 'Until Chrome closes', 'Recordings you did not name are deleted.'],
        ['checks', 'Checks with pictures', 'In the file store', 'The last 5 runs of each; the oldest go first', 'All checks, their pictures and your marks are deleted.'],
        ['backups', 'Backups', 'In the extension\'s storage', 'The last 10', 'All backups are deleted. Nothing can be brought back from them any more.']
    ];
    function drawStorage(main) {
        const box = h('div', { class: 'stack' });
        main.append(h('p', {}, 'Everything is on this computer, in Chrome\'s own storage for SpliceTap. Uninstalling SpliceTap deletes all of it: save a file first.'), box);
        const fill = async () => {
            const [got, backups] = [await ask({ type: 'getStorage' }), await ask({ type: 'listBackups' })];
            if (!got || !backups) return;
            put(box, got.damaged && h('p', { class: 'card bad' }, 'The file store cannot be read. Rules still work; the files in them are missing. Open the page again, or restart Chrome.'),
                h('div', { class: 'scroll-x' }, h('table', { id: 'kinds' }, h('thead', {}, h('tr', {}, ['Kind', 'How much', 'Where', 'How long it stays', ''].map((t) => h('th', { scope: 'col' }, t || h('span', { class: 'sr' }, 'Delete'))))), h('tbody', {}, KINDS.map(([id, name, where, stays, asks]) => h('tr', {}, h('th', { scope: 'row' }, name), h('td', {}, `${got.kinds[id].count}, ${size(got.kinds[id].size)}`), h('td', {}, where), h('td', {}, stays),
                    h('td', {}, asks && got.kinds[id].count > 0 && btn('Delete', async () => { if (await confirm(`Delete: ${name.toLowerCase()}?`, asks + ' This cannot be undone.', 'Delete', true) && await ask({ type: 'forget', kind: id })) { await M.refresh(); fill(); } }, { 'aria-label': `Delete ${name}` })))),
                    h('tr', {}, h('th', { scope: 'row' }, 'Call lists, the last 50 calls, paused calls'), h('td', {}, 'Not stored'), h('td', {}, 'In the memory of the tab'), h('td', {}, 'Until the page or the panel closes'), h('td', {}))))),
                h('div', { class: 'bar' }, btn('Save everything to a file', () => { window.location.hash = '#export'; }, { class: 'btn primary' }), btn('Make a backup now', async () => { if (await ask({ type: 'backupNow' })) { toast('A backup is made.'); fill(); } }, { id: 'backupNow' })),
                h('h3', {}, 'Backups'), h('p', { class: 'hint' }, 'Made before an import, a replace, a bulk delete, a pack update and an update of SpliceTap, and once a day when something changed. Backups on this computer include the values of secrets.'),
                backups.backups.length === 0 ? h('p', {}, 'None yet.') : h('ul', { class: 'plain stack', id: 'backups' }, backups.backups.map((b) => h('li', { class: 'card bar' }, h('div', { style: 'flex:1;min-width:180px' }, h('strong', {}, day(b.at)), h('div', { class: 'hint' }, `${b.why}. ${plural(b.rules, 'rule')}, ${plural(b.scenarios, 'scenario')}, ${size(b.size)}`)),
                    btn('Put it all back', async () => { if (await confirm('Put this backup back?', 'Everything becomes as it was then. How it is now is backed up first.', 'Put it back') && await ask({ type: 'restoreBackup', id: b.id })) { toast('Everything is as it was then.'); await M.refresh(); fill(); } }), btn('Only some rules', () => some(b, fill)), btn('Delete', async () => { if (await ask({ type: 'deleteBackup', id: b.id })) fill(); }, { 'aria-label': `Delete the backup of ${day(b.at)}` })))),
                h('h3', {}, 'Start again'), h('p', {}, btn('Delete all SpliceTap data', async () => { const n = M.state.rules.length; if (!await confirm('Delete all SpliceTap data?', `${plural(n, 'rule')} and everything on this page, backups too. This cannot be undone.`, 'Delete everything', true)) return; if (await ask({ type: 'resetAll' })) { toast('All SpliceTap data is deleted.'); await M.refresh(); fill(); } }, { class: 'btn danger' })));
        };
        fill();
    }
    async function some(b, after) {
        const got = await send({ type: 'getBackup', id: b.id });
        if (!got || !got.rules) { toast((got && got.error) || 'That backup cannot be read', { bad: true }); return; }
        const boxes = got.rules.map((r) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', value: r.id }), ` ${r.name}`, h('span', { class: 'hint' }, r.here ? ' (here too: it becomes as it was)' : ' (no longer here)')));
        const go = await window.Kit.dialog({ title: `Rules of ${day(b.at)}`, body: h('div', { style: 'max-height:50vh;overflow:auto' }, boxes), buttons: [{ text: 'Cancel', value: null }, { text: 'Put these back', value: true, primary: true }] });
        const ids = boxes.map((l) => l.firstChild).filter((i) => i.checked).map((i) => i.value);
        if (go && ids.length > 0 && await ask({ type: 'restoreBackup', id: b.id, rules: ids })) { toast(`${plural(ids.length, 'rule')} put back.`); await M.refresh(); after(); }
    }

    M.section('recordings', { title: 'Recordings', group: 'Kept', draw: drawRecordings });
    M.section('checks', { title: 'Page checks', group: 'Kept', draw: drawChecks });
    M.section('storage', { title: 'Storage and backups', group: 'Kept', draw: drawStorage });
})();
