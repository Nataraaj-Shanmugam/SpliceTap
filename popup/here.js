/**
 * SpliceTap popup: what is going on in this tab (features 1, 8, 19, 21, 25).
 * One line that says whether what is shown is real, the scenario and the
 * environment, what ends by itself, and what stops SpliceTap from working.
 * Everything else about the tab is in the side panel.
 */
(function () {
    'use strict';

    const { h, put, plural } = window.Kit;
    const D = window.SpliceTapDescribe;
    const box = document.getElementById('here');
    const popup = () => window.spliceTapPopup;
    const send = (message) => chrome.runtime.sendMessage(message).catch(() => null);
    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'mini-btn', onclick }, extra), text);
    let tab = null;
    let checking = false;

    /** Nothing can be said about this tab: then the line that waits goes too. */
    const nothing = () => { if (document.getElementById('hereWait')) box.hidden = true; };

    async function draw() {
        if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
        if (!tab || typeof tab.id !== 'number') { nothing(); return; }
        const [got, work, state] = await Promise.all([send({ type: 'getTab', tabId: tab.id }), send({ type: 'getWork' }), send({ type: 'getRules' })]);
        if (!got || !got.success || !work || !work.success || checking) { nothing(); return; }
        const t = got.tab;
        const w = work.work;
        const settings = (state && state.settings) || {};
        const rules = (state && state.rules) || [];
        const act = (message) => async () => { const a = await send(message); if (!a || !a.success) popup().showError((a && a.error) || 'That did not work'); draw(); };
        const line = (id, text, ...buttons) => h('div', { class: 'here-line', id }, h('span', {}, text), buttons);
        const choose = (id, label, options, onchange) => h('label', { class: 'here-pick' }, h('span', {}, label), h('select', { id, onchange }, options.map(([value, text, selected]) => h('option', { value, selected }, text))));
        const bad = (await window.SpliceTapSetupCheck.run({ tab, settings, rules })).filter((l) => l.state === 'bad' && l.id !== 'access'); // site access has its own notice
        put(box, window.Kit.unreadable(state, () => { popup().loadData().then(() => popup().updateStatus()); draw(); }), h('div', { class: 'here-line' }, h('p', { class: 'here-real', id: 'hereReal', role: 'status' }, t && t.left ? `SpliceTap never acts on this site.` : D.real(t)), btn('Side panel', () => popup().openInPanel({ do: 'show', what: 'calls' }), { id: 'openPanel', title: 'Every call of this page, beside it' })),
            w.scenarios.length > 0 && choose('hereScenario', 'Scenario', [['', 'None', !t || !t.scenario]].concat(w.scenarios.map((s) => [s.id, s.name, !!t && !!t.scenario && t.scenario.id === s.id])), (e) => act({ type: 'useScenario', id: e.target.value || null })()),
            w.environments.names.length > 0 && choose('hereEnvironment', 'Environment', w.environments.names.map((n) => [n, n, !!t && t.environment.name === n]), (e) => act({ type: 'useEnvironment', tabId: tab.id, name: e.target.value })()),
            t && t.now.slice(0, 3).map((r) => line('', `${D.does(r)}: ${r.name}, ${D.until(r.until)}`, btn('Undo', act({ type: 'undoNow', tabId: tab.id, id: r.id }), { 'aria-label': `Undo: ${r.name}` }), btn('Keep', act({ type: 'keepNow', tabId: tab.id, id: r.id }), { 'aria-label': `Keep as a rule: ${r.name}` }))),
            t && t.now.length > 3 && line('', `and ${plural(t.now.length - 3, 'more change')} just for now, in the side panel`),
            t && t.shaky && line('hereShaky', `Shaky network${t.shaky.where === 'all' ? ' on every site' : ''}: ${t.shaky.percent}% of calls`, t.shaky.where && btn('Stop', act({ type: 'setShaky', tabId: tab.id, where: t.shaky.where, settings: null }))),
            t && t.shaky && t.shaky.old && !settings.shakyAsked && t.site && line('askNarrow', `This was Chaos mode: calls fail on every open site. Only on ${t.site} from now on?`,
                btn('Only here', act({ type: 'setShaky', tabId: tab.id, where: 'site', settings: { percent: t.shaky.percent, mix: t.shaky.mix, mocks: true, skipSignIn: false, minutes: null } })),
                btn('Every site', act({ type: 'settingsUpdated', settings: Object.assign({}, settings, { shakyAsked: true }) }))),
            t && t.record && line('hereRecord', 'Recording this tab', btn('Go to it', () => popup().openInPanel({ do: 'show', what: 'tools' }))),
            work.askKeep && line('askKeep', 'Rules are on, and nothing was changed for three days.', btn('Keep them on', act({ type: 'answerKeep', keep: true })), btn('Pause', async () => { await act({ type: 'answerKeep', keep: false })(); popup().loadData().then(() => popup().updateStatus()); })),
            rules.length >= 20 && !settings.savedReminder && line('saveReminder', `You have ${rules.length} rules, on this computer only.`, btn('Save them to a file', async () => { await act({ type: 'settingsUpdated', settings: Object.assign({}, settings, { savedReminder: true }) })(); popup().openManager('export'); }), btn('Not now', act({ type: 'settingsUpdated', settings: Object.assign({}, settings, { savedReminder: true }) }))),
            bad.length > 0 && line('toFix', bad.length === 1 ? bad[0].text : `${bad.length} things to fix.`, btn('Setup check', check, { id: 'openCheck' })));
        box.hidden = false;
    }
    async function check() {
        checking = true;
        const list = h('div', {});
        put(box, h('div', { class: 'here-line' }, h('strong', {}, 'Setup check'), btn('Close', () => { checking = false; draw(); }, { id: 'closeCheck' })), list);
        box.hidden = false;
        const state = (await send({ type: 'getRules' })) || {};
        await window.SpliceTapSetupCheck.draw(list, { tab, settings: state.settings, rules: state.rules });
        document.getElementById('closeCheck').focus();
    }
    chrome.runtime.onMessage.addListener((message) => { if (message && message.type === 'workChanged') draw(); });
    const about = document.getElementById('setupCheckBtn');
    if (about) about.addEventListener('click', () => { popup().switchTab('rules'); check(); });
    window.SpliceTapPopupHere = { draw, check, first: draw().catch(nothing) };
})();
