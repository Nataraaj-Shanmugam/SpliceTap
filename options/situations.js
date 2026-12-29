/**
 * SpliceTap manager: scenarios (feature 19) and environments (feature 18).
 * This page belongs to no tab, so what is changed here changes the thing itself.
 */
(function () {
    'use strict';

    const { h, put, ask, toast, confirm, prompt, plural, copy } = window.Kit;
    const M = window.Manager;
    const D = window.SpliceTapDescribe;
    const field = (label, control, hint) => { const id = control.id || (control.id = window.Kit.uid('f')); return h('div', { class: 'field' }, h('label', { for: id }, label), control, hint && h('span', { class: 'hint' }, hint)); };
    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);

    // --- Scenarios --------------------------------------------------------------------------------

    let place = null;
    function drawScenarios(main, id) {
        place = h('div', { class: 'stack', style: 'flex:1' });
        main.append(place);
        const one = id && M.state.work && M.state.work.scenarios.find((s) => s.id === id);
        if (one) editScenario(one);
        else listScenarios();
    }
    function listScenarios() {
        const { scenarios, browser } = M.state.work;
        put(place, h('p', { class: 'hint' }, 'A scenario is a named situation: which rules are on, which answer each gives, and the environment. Turning one on turns the last one off.'),
            h('div', { class: 'bar' }, btn('New scenario', async () => { const name = await prompt('New scenario', 'Name', ''); if (!name) return; const a = await ask({ type: 'saveScenario', scenario: { name, rules: [], answers: {}, environment: '' } }); if (a) { await M.refresh(); editScenario(a.scenario); } }, { class: 'btn primary' }),
                btn('Save what is on now as a scenario', async () => { const name = await prompt('Save what is on now', 'Name', ''); if (name && await ask({ type: 'scenarioFromNow', name })) { toast(`"${name}" is saved.`); await M.refresh(); listScenarios(); } })),
            scenarios.length === 0 ? h('p', {}, 'No scenarios yet.') : h('ul', { class: 'plain stack', id: 'scenarios' }, scenarios.map((s) => h('li', { class: 'card bar' },
                h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(browser.scenario === s.id), 'aria-label': `${s.name}: on in every tab`, onclick: () => ask({ type: 'useScenario', id: browser.scenario === s.id ? null : s.id }).then(async () => { await M.refresh(); listScenarios(); }) }, browser.scenario === s.id ? 'On' : 'Off'),
                h('div', { style: 'flex:1;min-width:160px' }, h('button', { type: 'button', class: 'link', onclick: () => editScenario(s) }, s.name), h('div', { class: 'hint' }, [plural((s.rules || []).length, 'rule'), s.recordingId && 'plays a recording', s.environment && `environment ${s.environment}`, s.shaky && 'shaky network'].filter(Boolean).join(', '))),
                s.start && btn('Open its page', () => ask({ type: 'useScenario', id: s.id }).then(() => chrome.tabs.create({ url: s.start }))),
                btn('Edit', () => editScenario(s), { 'aria-label': `Edit ${s.name}` }), btn('As code or a file', () => { window.location.hash = '#export/scenarios=' + s.id; }, { 'aria-label': `${s.name} as code or a file` }),
                btn('Delete', async () => { const a = await ask({ type: 'deleteScenario', id: s.id }); if (!a) return; toast(`"${s.name}" is deleted. Its rules stay.`, { undo: () => ask({ type: 'saveScenario', scenario: a.scenario }).then(async () => { await M.refresh(); listScenarios(); }) }); await M.refresh(); listScenarios(); }, { 'aria-label': `Delete ${s.name}` })))));
    }

    function editScenario(s) {
        const w = M.state.work;
        const name = h('input', { type: 'text', value: s.name, maxlength: 100 });
        const start = h('input', { type: 'text', value: s.start || '', placeholder: 'https://www.shop.in/cart', dir: 'ltr' });
        const notes = h('textarea', { rows: 3, value: s.notes || '' });
        const environment = h('select', {}, [['', 'Leave it as it is']].concat(w.environments.names.map((n) => [n, n])).map(([v, t]) => h('option', { value: v, selected: (s.environment || '') === v }, t)));
        const unrecorded = h('select', {}, [['real', 'Go to the real server'], ['fail', 'Fail, and be listed']].map(([v, t]) => h('option', { value: v, selected: s.unrecorded === v }, t)));
        const live = h('input', { type: 'text', value: (s.keepLive || []).join(', '), dir: 'ltr' });
        const search = h('input', { type: 'search', placeholder: 'Find a rule', 'aria-label': 'Find a rule' });
        const chosen = new Set(s.rules);
        const answers = Object.assign({}, s.answers);
        const box = h('div', { class: 'rule-list', style: 'max-height:46vh' });
        const count = h('span', { class: 'hint', role: 'status' });
        const watches = new Set(s.watches || []);
        const said = () => { const gone = Array.from(chosen).filter((id) => !M.state.rules.some((r) => r.id === id)).length; count.textContent = `${plural(chosen.size - gone, 'rule')} in it${gone ? `, ${plural(gone, 'rule')} missing` : ''}`; };
        const row = (r) => {
            const variants = (r.response && r.response.variants) || [];
            return h('div', { class: 'rule', style: 'min-height:40px' }, h('input', { type: 'checkbox', id: 'in-' + r.id, checked: chosen.has(r.id), disabled: r.always === true, onchange: (e) => { if (e.target.checked) chosen.add(r.id); else chosen.delete(r.id); said(); } }),
                h('label', { for: 'in-' + r.id, class: 'grow' }, h('span', {}, r.name + (r.always ? ' (always on)' : '')), h('span', { class: 'hint' }, D.does(r))),
                variants.length > 1 && h('select', { 'aria-label': `Answer of ${r.name}`, onchange: (e) => { if (e.target.value) answers[r.id] = e.target.value; else delete answers[r.id]; } }, h('option', { value: '' }, r.response.steps ? 'In order' : 'The one it uses'), variants.map((v) => h('option', { value: v.id, selected: answers[r.id] === v.id }, v.name))));
        };
        const fill = () => { const t = search.value.trim().toLowerCase(); put(box, M.state.rules.filter((r) => !t || `${r.name} ${r.match && r.match.url}`.toLowerCase().includes(t)).sort((a, b) => chosen.has(b.id) - chosen.has(a.id)).slice(0, 500).map(row)); };
        search.addEventListener('input', fill);
        fill();
        said();
        const back = () => { window.history.replaceState(null, '', '#scenarios'); listScenarios(); };
        put(place, h('div', { class: 'bar' }, btn('← All scenarios', back), h('strong', {}, s.name)), h('div', { class: 'columns' }, field('Name', name), field('Environment', environment), field('Start address', start)),
            h('section', { class: 'stack' }, h('div', { class: 'bar' }, h('h3', {}, 'Rules that are on'), count, search), box),
            s.recordingId && h('div', { class: 'columns' }, field('Calls that were not recorded', unrecorded), field('Always real', live, 'Addresses, with commas between them.')),
            w.watches.length > 0 && h('fieldset', { class: 'card' }, h('legend', {}, 'Watches that belong to it'), w.watches.map((x) => h('label', { style: 'display:block' }, h('input', { type: 'checkbox', checked: watches.has(x.id), onchange: (e) => (e.target.checked ? watches.add(x.id) : watches.delete(x.id)) }), ' ' + x.name))),
            s.shaky && h('p', {}, `Shaky network: ${s.shaky.percent}% of calls. `, btn('Take it out', (e) => { delete s.shaky; e.target.closest('p').remove(); })),
            field('Notes: what to look at', notes),
            h('div', { class: 'bar' }, btn('Save', async () => {
                const next = Object.assign({}, s, { name: name.value.trim() || s.name, start: start.value.trim(), notes: notes.value, environment: environment.value, rules: M.state.rules.filter((r) => chosen.has(r.id)).map((r) => r.id), answers, watches: Array.from(watches) });
                if (s.recordingId) Object.assign(next, { unrecorded: unrecorded.value, keepLive: live.value.split(',').map((x) => x.trim()).filter(Boolean) });
                const before = JSON.parse(JSON.stringify(w.scenarios.find((x) => x.id === s.id) || s));
                if (!await ask({ type: 'saveScenario', scenario: next })) return;
                toast(`"${next.name}" is saved.`, { undo: () => ask({ type: 'saveScenario', scenario: before }).then(async () => { await M.refresh(); if (place.isConnected) listScenarios(); }) });
                await M.refresh();
                back();
            }, { class: 'btn primary' }), btn('Cancel', back)));
        name.focus();
    }

    // --- Environments ---------------------------------------------------------------------------------

    const SECRET = 'Hidden here and left out of files. Not encrypted, and the page can see it once a rule uses it.';
    function drawEnvironments(main) {
        const env = JSON.parse(JSON.stringify(M.state.work.environments));
        const box = h('div', { class: 'stack' });
        main.append(h('p', { class: 'hint' }, 'The same rules on local, QA and staging: write {{env.host}} in a rule, and give host a value for each environment here. If only the host of the calls differs, a wildcard such as *shop.in/api/* is enough.'), box);
        async function save(next, said) {
            const before = M.state.work.environments;
            if (!await ask({ type: 'saveEnvironments', environments: next })) return false;
            if (said) toast(said, { undo: () => ask({ type: 'saveEnvironments', environments: before }).then(async () => { await M.refresh(); M.show('environments'); }) });
            await M.refresh();
            return true;
        }
        function fill() {
            const { names, values, sites } = env;
            const uses = (v) => M.state.rules.filter((r) => JSON.stringify(r).includes(`env.${v.name}}}`)).length;
            put(box,
                h('div', { class: 'bar' }, btn('Add an environment', async () => { const n = await prompt('New environment', 'Name', names.length === 0 ? 'QA' : '', { max: 60 }); if (n && !names.includes(n.trim())) { names.push(n.trim()); fill(); } }), names.length > 0 && btn('Add a value', async () => { const n = await prompt('New value', 'Name, as in {{env.name}}', '', { hint: 'Letters, digits, - and _.', max: 60 }); if (!n) return; if (!/^[\w-]+$/.test(n.trim())) { toast('Letters, digits, - and _ only', { bad: true }); return; } if (!values.some((v) => v.name === n.trim())) values.push({ name: n.trim(), values: {} }); fill(); })),
                names.length === 0 ? h('p', {}, 'No environments yet.') : h('div', { class: 'scroll-x' }, h('table', { class: 'values' }, h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Value'), names.map((n, i) => h('th', { scope: 'col' }, n, ' ', h('button', { type: 'button', class: 'link', 'aria-label': `Rename ${n}`, onclick: async () => { const to = await prompt('Rename', 'Name', n); if (!to || names.includes(to.trim())) return; names[i] = to.trim(); for (const v of values) if (v.values && v.values[n] !== undefined) { v.values[to.trim()] = v.values[n]; delete v.values[n]; } for (const s of sites) if (s.environment === n) s.environment = to.trim(); fill(); } }, 'Rename'), ' ', h('button', { type: 'button', class: 'link', 'aria-label': `Remove ${n}`, onclick: async () => { if (!await confirm(`Remove ${n}?`, 'Its values go too, once you save.', 'Remove', true)) return; names.splice(i, 1); for (const v of values) if (v.values) delete v.values[n]; env.sites = sites.filter((s) => s.environment !== n); fill(); } }, 'Remove'))), h('th', { scope: 'col' }, 'Secret'), h('th', {}, h('span', { class: 'sr' }, 'Remove')))),
                    h('tbody', {}, values.map((v, k) => h('tr', {}, h('th', { scope: 'row' }, h('button', { type: 'button', class: 'link mono', title: 'Copy', onclick: () => copy(`{{env.${v.name}}}`, 'Copied') }, `{{env.${v.name}}}`), h('div', { class: 'hint' }, plural(uses(v), 'rule'))),
                        names.map((n) => h('td', {}, h('input', { type: v.secret ? 'password' : 'text', autocomplete: 'off', dir: 'ltr', maxlength: 5000, 'aria-label': `${v.name} in ${n}`, value: (v.values && v.values[n]) || '', oninput: (e) => { v.values = v.values || {}; if (e.target.value === '') delete v.values[n]; else v.values[n] = e.target.value; } }))),
                        h('td', {}, h('input', { type: 'checkbox', checked: v.secret === true, 'aria-label': `${v.name} is a secret`, title: SECRET, onchange: (e) => { if (e.target.checked) v.secret = true; else delete v.secret; fill(); } })),
                        h('td', {}, btn('Remove', () => { values.splice(k, 1); fill(); }, { 'aria-label': `Remove ${v.name}` }))))))),
                values.some((v) => v.secret) && h('p', { class: 'card' }, SECRET),
                names.length > 0 && h('fieldset', { class: 'card stack' }, h('legend', {}, 'Follow the site'), sites.map((s, i) => h('div', { class: 'bar' }, 'On ', h('input', { type: 'text', value: s.site, 'aria-label': `Site ${i + 1}`, placeholder: 'qa.shop.in', dir: 'ltr', oninput: (e) => { s.site = e.target.value.trim().toLowerCase(); } }), ' use ', h('select', { 'aria-label': `Environment of site ${i + 1}`, onchange: (e) => { s.environment = e.target.value; } }, names.map((n) => h('option', { value: n, selected: s.environment === n }, n))), btn('Remove', () => { sites.splice(i, 1); fill(); }))), h('div', {}, btn('Add a site', () => { sites.push({ site: '', environment: names[0] }); fill(); }))),
                h('div', { class: 'bar' }, btn('Save', async () => { env.sites = env.sites.filter((s) => s.site); await save(JSON.parse(JSON.stringify(env)), 'Saved.'); }, { class: 'btn primary', id: 'saveEnvironments' }), h('span', { class: 'hint' }, 'Which one is used: the one picked in a tab, then the scenario\'s, then the site\'s, then your last choice.')));
        }
        fill();
    }

    M.section('scenarios', { title: 'Scenarios', draw: drawScenarios });
    M.section('environments', { title: 'Environments', draw: drawEnvironments });
})();
