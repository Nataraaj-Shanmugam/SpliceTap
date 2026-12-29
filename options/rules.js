/**
 * SpliceTap manager: the rules (feature 22). Search, filters, many at once,
 * dragging (and the same by keyboard), and "Tidy up".
 */
(function () {
    'use strict';

    const { h, put, ask, menu, windowed, plural, prompt } = window.Kit;
    const M = window.Manager;
    const D = window.SpliceTapDescribe;
    const DAY = 86400000;
    const ROW = 48;
    const NETWORK = new Set(['headers', 'queryparams']);
    const TYPES = [['mock', 'Mock'], ['block', 'Block'], ['delay', 'Delay'], ['redirect', 'Send elsewhere'], ['headers', 'Headers'], ['queryparams', 'Query'], ['requestBody', 'What is sent'], ['socket', 'Live connection']];

    const view = { text: '', type: '', on: '', group: '', site: '', more: '', sort: '' };
    const ticked = new Set();
    let shown = [];
    let list = null;
    let parts = null;

    // The words of a rule, once per version of it.
    const words = new WeakMap();
    function textOf(rule) {
        let t = words.get(rule);
        if (t === undefined) {
            const r = rule.response || {};
            t = [rule.name, rule.notes, rule.match && JSON.stringify(rule.match), rule.redirect && rule.redirect.destination, typeof r.body === 'string' ? r.body : r.body && JSON.stringify(r.body), r.code, rule.headersMod && JSON.stringify(rule.headersMod), (r.variants || []).map((v) => v.name).join(' ')].filter(Boolean).join('\n').toLowerCase();
            words.set(rule, t);
        }
        return t;
    }
    const today = () => Math.floor(Date.now() / DAY);
    const lastUsed = (rule) => (M.state.work && M.state.work.used && M.state.work.used[rule.id]) || null;
    const isNetwork = (rule) => NETWORK.has(rule.type) || rule.appliesTo === 'all';

    /** What is wrong with a rule, or ''. */
    function problemOf(rule) {
        const verdict = window.SpliceTapRuleSchema.validateRule(rule);
        if (!verdict.valid) return verdict.errors[0];
        if (M.state.refused && M.state.refused[rule.id]) return `Chrome refused it: ${M.state.refused[rule.id]}`;
        const w = M.state.work;
        if (w && window.SpliceTapSetup.hasToken) {
            const names = Array.from(JSON.stringify(rule).matchAll(/{{\s*env\.([\w-]+)\s*}}/g), (m) => m[1]);
            const missing = names.filter((n) => !w.environments.values.some((v) => v.name === n));
            if (missing.length > 0) return `No environment has the value ${missing[0]}`;
        }
        if (w && w.waiting.length > 0 && window.SpliceTapRuleReview.waitKeys(rule).some((k) => w.waiting.includes(k))) return 'It waits for your approval';
        return '';
    }

    function passes(rule) {
        if (view.type && (rule.type || 'mock') !== view.type) return false;
        if (view.on === 'on' && rule.enabled !== true) return false;
        if (view.on === 'off' && rule.enabled === true) return false;
        if (view.group === '-' && rule.groupId) return false;
        if (view.group && view.group !== '-' && rule.groupId !== view.group) return false;
        if (view.site && !textOf(rule).includes(view.site)) return false;
        if (view.more === 'today' && !(rule.lastModified && Date.now() - Date.parse(rule.lastModified) < DAY)) return false;
        if (view.more === 'never' && (rule.hitCount > 0 || isNetwork(rule))) return false;
        if (view.more === 'problem' && !problemOf(rule)) return false;
        return !view.text || view.text.split(/\s+/).every((w) => textOf(rule).includes(w));
    }

    function draw(main) {
        const search = h('input', { type: 'search', id: 'search', placeholder: 'Name, address or text in an answer', 'aria-label': 'Search the rules', value: view.text, style: 'flex:1;min-width:180px', oninput: (e) => { view.text = e.target.value.trim().toLowerCase(); apply(); } });
        const pick = (key, label, options) => h('select', { 'aria-label': label, id: 'by-' + key, onchange: (e) => { view[key] = e.target.value; apply(); } }, options.map(([value, text]) => h('option', { value, selected: view[key] === value }, text)));
        parts = {
            groups: h('span', {}), said: h('p', { class: 'hint', role: 'status', id: 'said' }), many: h('div', { class: 'bar card', hidden: true, id: 'many' }),
            all: h('input', { type: 'checkbox', 'aria-label': 'Pick every rule shown', onchange: (e) => { if (e.target.checked) shown.forEach((r) => ticked.add(r.id)); else ticked.clear(); drawMany(); list.draw(); } }),
            scroller: h('div', { class: 'rule-list', id: 'ruleList', role: 'list', 'aria-label': 'Rules' })
        };
        main.append(
            h('div', { class: 'bar' }, search, pick('type', 'Kind', [['', 'Every kind']].concat(TYPES)), pick('on', 'On or off', [['', 'On and off'], ['on', 'On'], ['off', 'Off']]), parts.groups,
                h('input', { type: 'text', 'aria-label': 'Site', placeholder: 'Site', style: 'width:120px', value: view.site, oninput: (e) => { view.site = e.target.value.trim().toLowerCase(); apply(); } }),
                pick('more', 'Also', [['', 'All'], ['today', 'Changed today'], ['never', 'Never used'], ['problem', 'Has a problem']]),
                pick('sort', 'Order shown', [['', 'In their order'], ['name', 'By name'], ['used', 'By last use'], ['changed', 'By last change']])),
            h('div', { class: 'bar' }, h('label', {}, parts.all, ' Pick all'), parts.said, h('span', { class: 'push' }), h('button', { type: 'button', class: 'btn', onclick: groups }, 'Folders'), h('button', { type: 'button', class: 'btn', id: 'tidy', onclick: tidy }, 'Tidy up')),
            parts.many, parts.scroller);
        list = windowed(parts.scroller, { height: ROW, render, key: (i) => shown[i].id });
        changed();
    }

    function changed() {
        if (!parts || !parts.scroller.isConnected) return;
        const ids = new Set(M.state.rules.map((r) => r.id));
        for (const id of ticked) if (!ids.has(id)) ticked.delete(id);
        const select = h('select', { 'aria-label': 'Folder', id: 'by-group', onchange: (e) => { view.group = e.target.value; apply(); } }, [['', 'Every folder'], ['-', 'In no folder']].concat(M.state.groups.map((g) => [g.id, g.name])).map(([value, text]) => h('option', { value, selected: view.group === value }, text)));
        put(parts.groups, select);
        apply();
    }

    function apply() {
        shown = M.state.rules.filter(passes);
        if (view.sort === 'name') shown.sort((a, b) => a.name.localeCompare(b.name));
        else if (view.sort === 'used') shown.sort((a, b) => (lastUsed(b) || 0) - (lastUsed(a) || 0));
        else if (view.sort === 'changed') shown.sort((a, b) => String(b.lastModified || '').localeCompare(String(a.lastModified || '')));
        const all = M.state.rules.length;
        parts.said.textContent = (all === 0 ? 'No rules yet. Press New rule, or bring in a file.' : shown.length === all ? plural(all, 'rule') : `${shown.length.toLocaleString()} of ${plural(all, 'rule')}`) + (view.sort ? '. Only the view is sorted: rules still act in their own order.' : '');
        list.set(shown.length);
        drawMany();
    }

    const free = () => !view.sort; // only in their own order can a place be chosen
    function render(i) {
        const rule = shown[i];
        const group = rule.groupId && M.state.groups.find((g) => g.id === rule.groupId);
        const used = lastUsed(rule);
        const problem = problemOf(rule);
        const when = isNetwork(rule) ? '' : used ? (today() - used === 0 ? 'used today' : `last used ${plural(today() - used, 'day')} ago`) : rule.hitCount > 0 ? `used ${plural(rule.hitCount, 'time')}` : 'never used';
        const row = h('div', { class: 'rule', role: 'listitem', draggable: free() ? 'true' : null, 'aria-current': String(M.editor.isOpen() && M.editor.ruleId() === rule.id) },
            free() && h('button', { type: 'button', class: 'handle', 'data-part': 'handle', 'aria-label': `Move ${rule.name}. Arrow up and down move it one place`, title: 'Drag, or press arrow up or down', onkeydown: (e) => moveKey(e, rule, i) }, '⠿'),
            h('input', { type: 'checkbox', 'data-part': 'tick', 'aria-label': `Pick ${rule.name}`, checked: ticked.has(rule.id), onclick: (e) => tick(i, e) }),
            h('button', { type: 'button', class: 'switch', 'data-part': 'switch', role: 'switch', 'aria-checked': String(rule.enabled === true), 'aria-label': `${rule.name}: on`, onclick: () => ask({ type: 'toggleRule', ruleId: rule.id, enabled: rule.enabled !== true }).then(M.refresh) }),
            h('div', { class: 'grow' }, h('button', { type: 'button', class: 'link', 'data-part': 'name', onclick: () => M.edit({ rule }) }, rule.name), h('span', { class: 'hint' }, `${D.does(rule)}. ${D.calls(rule.match)}`)),
            problem && h('span', { class: 'chip bad-text', title: problem }, `Problem: ${problem.slice(0, 40)}`),
            group && h('span', { class: 'chip' }, group.name + (group.enabled === false ? ' (off)' : '')), h('span', { class: 'hint' }, when),
            Object.assign(menu('⋯', () => [
                { text: 'Edit', run: () => M.edit({ rule }) }, { text: 'Duplicate', run: () => bulk([rule.id], { copy: true }, `"${rule.name}" is copied, switched off.`) },
                free() && { text: 'Move to the top', run: () => bulk([rule.id], { before: M.state.rules[0].id === rule.id ? undefined : M.state.rules[0].id }, 'Moved to the top.') },
                free() && { text: 'Move to the end', run: () => bulk([rule.id], { before: null }, 'Moved to the end.') },
                { text: 'As code or a file', run: () => { window.location.hash = '#export/rules=' + rule.id; } },
                { text: 'Delete', run: () => bulk([rule.id], { remove: true }, `"${rule.name}" is deleted.`) }
            ], { name: `More for ${rule.name}`, class: 'btn quiet' })));
        if (free()) {
            row.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/x-splicetap-rule', ticked.has(rule.id) ? Array.from(ticked).join(',') : rule.id); e.dataTransfer.effectAllowed = 'move'; });
            row.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/x-splicetap-rule')) { e.preventDefault(); row.classList.add('over'); } });
            row.addEventListener('dragleave', () => row.classList.remove('over'));
            row.addEventListener('drop', (e) => { e.preventDefault(); row.classList.remove('over'); const ids = e.dataTransfer.getData('text/x-splicetap-rule').split(',').filter(Boolean); if (ids.length && !ids.includes(rule.id)) bulk(ids, { before: rule.id }, `${plural(ids.length, 'rule')} moved.`); });
        }
        return row;
    }

    let lastTick = null;
    function tick(i, e) {
        const on = e.target.checked;
        const [from, to] = e.shiftKey && lastTick !== null ? [Math.min(i, lastTick), Math.max(i, lastTick)] : [i, i];
        for (let k = from; k <= to; k++) if (on) ticked.add(shown[k].id); else ticked.delete(shown[k].id);
        lastTick = i;
        drawMany();
        if (from !== to) list.draw();
    }

    async function moveKey(e, rule, i) {
        const by = { ArrowUp: -1, ArrowDown: 1 }[e.key];
        if (!by) return;
        e.preventDefault();
        const to = i + by;
        if (to < 0 || to >= shown.length) return;
        const before = by < 0 ? shown[to].id : (shown[to + 1] ? shown[to + 1].id : (() => { const at = M.state.rules.findIndex((r) => r.id === shown[to].id); return M.state.rules[at + 1] ? M.state.rules[at + 1].id : null; })());
        const answer = await ask({ type: 'editRules', ids: [rule.id], change: { before } });
        if (!answer) return;
        await M.refresh();
        const at = shown.findIndex((r) => r.id === rule.id);
        list.reveal(at);
        const row = list.row(at);
        if (row) row.querySelector('[data-part="handle"]').focus();
        parts.said.textContent = `${rule.name}: place ${at + 1} of ${shown.length}`;
    }

    async function bulk(ids, change, said) {
        if (change.before === undefined && Object.keys(change).length === 1 && 'before' in change) return;
        const answer = await ask({ type: 'editRules', ids, change });
        if (!answer) return;
        M.undo(answer, said);
        if (change.remove) ids.forEach((id) => ticked.delete(id));
        await M.refresh();
    }

    function drawMany() {
        const ids = M.state.rules.filter((r) => ticked.has(r.id)).map((r) => r.id);
        const n = ids.length;
        parts.many.hidden = n === 0;
        parts.all.checked = n > 0 && shown.every((r) => ticked.has(r.id));
        if (n === 0) return;
        const button = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);
        put(parts.many, h('strong', {}, `${plural(n, 'rule')} picked`), button('Switch on', () => bulk(ids, { enabled: true }, `${plural(n, 'rule')} switched on.`)), button('Switch off', () => bulk(ids, { enabled: false }, `${plural(n, 'rule')} switched off.`)),
            menu('Move to a folder', () => [{ text: 'In no folder', run: () => bulk(ids, { groupId: null }, 'Moved out of their folders.') }, ...M.state.groups.map((g) => ({ text: g.name, run: () => bulk(ids, { groupId: g.id }, `Moved to "${g.name}".`) })), { group: 'New', text: 'A new folder', run: async () => { const g = await newGroup(); if (g) bulk(ids, { groupId: g.id }, `Moved to "${g.name}".`); } }], { left: true }),
            button('Duplicate', () => bulk(ids, { copy: true }, `${plural(n, 'copy', 'copies')} made, switched off.`)), button('Export', () => { window.location.hash = '#export/rules=' + ids.join(','); }),
            button('Delete', () => bulk(ids, { remove: true }, `${plural(n, 'rule')} deleted.`), { class: 'btn danger' }), button('Pick none', () => { ticked.clear(); drawMany(); list.draw(); }, { class: 'btn quiet' }));
    }

    async function newGroup() {
        const name = await prompt('New folder', 'Name', '');
        if (!name) return null;
        const answer = await ask({ type: 'saveGroup', group: { name: name.trim(), enabled: true } });
        await M.refresh();
        return answer && (answer.group || M.state.groups.find((g) => g.name === name.trim()));
    }
    async function groups() {
        const body = h('ul', { class: 'plain' });
        const fill = () => put(body, M.state.groups.length === 0 && h('li', { class: 'hint' }, 'No folders yet.'), M.state.groups.map((g) => h('li', { class: 'bar', style: 'padding:6px 0' },
            h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(g.enabled !== false), 'aria-label': `${g.name}: on`, onclick: async () => { await ask({ type: 'toggleGroup', groupId: g.id, enabled: g.enabled === false }); await M.refresh(); fill(); } }),
            h('span', { style: 'flex:1' }, `${g.name} (${M.state.rules.filter((r) => r.groupId === g.id).length})`),
            h('button', { type: 'button', class: 'btn', onclick: async () => { const name = await prompt('Rename the folder', 'Name', g.name); if (name && await ask({ type: 'saveGroup', group: Object.assign({}, g, { name: name.trim() }) })) { await M.refresh(); fill(); } } }, 'Rename'),
            h('button', { type: 'button', class: 'btn', onclick: async () => { const answer = await ask({ type: 'deleteGroup', groupId: g.id }); if (answer) { M.undo(answer, `The folder "${g.name}" is gone. Its rules stay.`, fill); await M.refresh(); fill(); } } }, 'Remove'))));
        fill();
        await window.Kit.dialog({ title: 'Folders', body: [h('p', { class: 'hint' }, 'A folder that is off switches off every rule in it.'), body, h('button', { type: 'button', class: 'btn', onclick: async () => { await newGroup(); fill(); } }, 'New folder')] });
    }

    // --- Tidy up -----------------------------------------------------------------------------------------

    /** Does every call `b` takes go to `a` first? Said only when it is sure. */
    function covers(a, b) {
        const family = (r) => (r.type === 'requestBody' ? 'body' : isNetwork(r) ? 'net' : r.type === 'socket' ? 'socket' : 'page');
        if (family(a) !== family(b) || family(a) === 'net' || a.then === 'continue') return false;
        const m = a.match || {};
        const n = b.match || {};
        if (Object.keys(m).some((k) => !['url', 'method'].includes(k) && m[k] !== undefined)) return false;
        const methods = Array.isArray(n.methods) && n.methods.length ? n.methods : [n.method || '*'];
        if (m.method && m.method !== '*' && !(methods.length === 1 && methods[0] === m.method)) return false;
        if (m.url === '*' || m.url === n.url) return true;
        const [x, y] = [String(m.url), String(n.url)];
        if (/^\/.+\/$/.test(x) || /^\/.+\/$/.test(y) || !y.includes('*') || n.parts) return false;
        // What stands for anything in b stands for a word that is not in a: if a takes that, it takes them all.
        return window.SpliceTapMatcher.matchUrl(y.replace(/\*+/g, 'q7zq'), x);
    }
    function findings() {
        const rules = M.state.rules;
        const key = (r) => window.SpliceTapTransfer.contentOf(Object.assign({}, r, { name: '' }));
        const seen = new Map();
        const same = [];
        for (const r of rules) { const k = key(r); if (seen.has(k)) same.push({ rule: r, why: `The same as "${seen.get(k).name}"` }); else seen.set(k, r); }
        const never = [];
        const on = rules.filter((r) => r.enabled === true);
        for (let i = 0; i < on.length; i++) for (let j = 0; j < i; j++) if (covers(on[j], on[i])) { never.push({ rule: on[i], why: `"${on[j].name}", higher up, takes every call it is for` }); break; }
        const old = rules.filter((r) => !isNetwork(r) && Date.now() - Date.parse(r.created || 0) > 90 * DAY && (lastUsed(r) ? today() - lastUsed(r) > 90 : !(r.hitCount > 0))).map((r) => ({ rule: r, why: lastUsed(r) ? `Last used ${today() - lastUsed(r)} days ago` : 'Never used' }));
        return [['same', 'The same rule twice', same], ['never', 'Never reached', never], ['old', 'Not used for 90 days', old]];
    }
    async function tidy() {
        const all = findings();
        const boxes = [];
        const body = all.map(([, title, rows]) => h('fieldset', { class: 'card' }, h('legend', {}, `${title} (${rows.length})`), rows.length === 0 ? h('p', { class: 'hint' }, 'None.') : h('ul', { class: 'plain' }, rows.map(({ rule, why }) => { const box = h('input', { type: 'checkbox', value: rule.id }); boxes.push(box); return h('li', {}, h('label', {}, box, ` ${rule.name} `, h('span', { class: 'hint' }, why))); }))));
        const done = await window.Kit.dialog({ title: 'Tidy up', wide: true, body: all.some(([, , rows]) => rows.length > 0) ? body : h('p', {}, 'Nothing to tidy: no rule is there twice, all of them can be reached, and all were used in the last 90 days.'), buttons: [{ text: 'Close', value: null }, { text: 'Switch the picked ones off', value: 'off' }, { text: 'Delete the picked ones', value: 'delete', danger: true }] });
        const ids = Array.from(new Set(boxes.filter((b) => b.checked).map((b) => b.value)));
        if (!done || ids.length === 0) return;
        bulk(ids, done === 'off' ? { enabled: false } : { remove: true }, `${plural(ids.length, 'rule')} ${done === 'off' ? 'switched off' : 'deleted'}.`);
    }

    M.section('rules', { title: 'Rules', draw, changed });
    window.SpliceTapManagerRules = { covers, findings, passes, view };
})();
