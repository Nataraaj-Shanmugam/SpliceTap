/**
 * SpliceTap side panel (feature 21): everything about one tab. What each part
 * does lives elsewhere: the list of calls (ui/calls.js), what can be done with
 * a call (ui/actions.js), the rest of the tools (panel/tools.js).
 */
(function () {
    'use strict';

    const { h, $, put, ask, send, theme, toast, menu, still, tabs, plural, hostOf, prompt } = window.Kit;
    const ASK_KEY = 'spliceTapPanelAsk';
    const params = new URLSearchParams(window.location.search);
    const pinned = params.has('tab') ? Number(params.get('tab')) : null; // one tab, in a page of its own
    const inDevtools = params.get('in') === 'devtools';
    const world = {
        tab: null, work: null, rules: [], groups: [], settings: {}, windowId: null, watching: [], open: null, until: 'tab'
    };

    const editor = window.SpliceTapRuleEditor.create({
        shadowMode: 'open', draftKey: 'panel',
        onClose({ saved, rule }) {
            if (saved) toast(`Saved "${rule && rule.name}"${rule && rule.enabled === false ? '. It is switched off: it does nothing until you turn it on' : ''}`);
            refresh();
        }
    });

    // --- The tab ---------------------------------------------------------------------------

    const feed = window.SpliceTapFeed.createFeed({
        calls: () => { list.draw(); against.look(); refreshSoon(400); },
        status: () => { list.draw(); drawTop(); refreshSoon(50); },
        held: () => window.SpliceTapTools.drawHeld(),
        watches: () => window.SpliceTapTools.drawWatches(),
        error: () => undefined,
        note: (text) => toast(text),
        item: (message) => { if (world.open && world.open.id === message.id && $('messages')) $('messages').append(window.SpliceTapCalls.messageView(message.item)); }
    });
    const actions = window.SpliceTapActions.createActions({
        tabId: () => feed.tabId,
        until: () => world.until,
        full: (c) => feed.get(c.id),
        pageUrl: () => feed.url,
        changed: () => refresh(),
        panel: {
            edit: (detail) => openEditor(detail),
            pause: (detail) => window.SpliceTapTools.pause(detail),
            again: (detail) => window.SpliceTapTools.again(detail.call),
            watch: (detail) => window.SpliceTapTools.watch(detail.call)
        }
    });
    const against = window.SpliceTapAgainst.create({ world, feed, changed: () => { still($('strips'), drawStrips); window.SpliceTapTools.draw(); }, refresh: () => refresh(), openEditor: (detail) => openEditor(detail) });
    const list = window.SpliceTapCalls.createList({ feed, actions, onOpen: (c) => openCall(c) });

    async function openEditor(detail) {
        // Something typed and not saved is asked about, not lost.
        if (editor.isOpen() && editor.isDirty() && !await window.Kit.confirm('Leave this rule without saving?', 'What you typed is kept as a draft, and offered when you open it again.', 'Leave it')) return;
        if (detail.ruleId) {
            const found = world.rules.find((r) => r.id === detail.ruleId);
            if (!found) { toast('That rule no longer exists', { bad: true }); return; }
            editor.open({ rule: found, enableOnSave: detail.enableOnSave, referenceBody: detail.referenceBody });
        } else if (detail.rule) editor.open({ rule: detail.rule.id ? detail.rule : Object.assign({ enabled: true, hitCount: 0 }, detail.rule), referenceBody: detail.referenceBody, enableOnSave: detail.enableOnSave });
        else editor.open({ site: feed.url ? hostOf(feed.url) : undefined, referenceBody: detail.referenceBody, prefillUrl: detail.prefillUrl || (feed.url ? `*${hostOf(feed.url)}*` : undefined) });
    }

    async function openCall(c) {
        const whole = await feed.get(c.id);
        if (!whole) { toast('This call is no longer kept', { bad: true }); return; }
        world.open = whole;
        const back = document.activeElement;
        const close = () => { world.open = null; $('one').hidden = true; $('calls').hidden = false; list.draw(); if (back && back.isConnected) back.focus(); };
        const plain = whole.kind === 'fetch' || whole.kind === 'xhr';
        put($('one'), h('div', { class: 'bar' }, h('button', { type: 'button', class: 'btn', id: 'back', onclick: close }, '← All calls'), h('span', { class: 'push' }),
            plain && h('button', { type: 'button', class: 'btn primary', onclick: () => actions.mock(c) }, 'Mock'), menu('More', () => actions.items(c), { name: 'More for this call' })),
        window.SpliceTapTools.socketBar(whole), window.SpliceTapCalls.callView(whole));
        $('one').hidden = false;
        $('calls').hidden = true;
        $('back').focus();
    }

    // --- What is on --------------------------------------------------------------------------

    let refreshing = null;
    let again = false;
    let timer = null;
    function refreshSoon(ms) { if (timer === null) timer = setTimeout(() => { timer = null; refresh(); }, ms); }
    async function refresh() {
        if (refreshing) { again = true; return refreshing; }
        refreshing = (async () => {
            const [state, work, tab] = await Promise.all([send({ type: 'getRules' }), send({ type: 'getWork' }), feed.tabId === null ? null : send({ type: 'getTab', tabId: feed.tabId })]);
            if (state && state.success !== false) Object.assign(world, { unread: state.storageError ? state : null, rules: state.rules || [], groups: state.groups || [], settings: state.settings || {} });
            if (work && work.success) world.work = work.work;
            world.tab = tab && tab.success ? tab.tab : null;
            theme(world.settings.theme);
        })().catch(() => undefined);
        await refreshing;
        refreshing = null;
        still($('situation'), drawTop);
        still($('strips'), drawStrips);
        still($('rules'), drawRules);
        window.SpliceTapTools.draw();
        if (again) { again = false; refreshSoon(50); }
    }

    function drawTop() {
        const t = world.tab;
        const host = hostOf(feed.url || (t && t.url) || '');
        $('site').textContent = host || 'No page';
        $('real').textContent = feed.tabId === null ? 'Go to a page to see its calls.' : window.SpliceTapDescribe.real(t);
        const blocked = $('blocked');
        blocked.hidden = true;
        if (world.unread) {
            blocked.hidden = false;
            put(blocked, window.Kit.unreadable(world.unread, refresh));
        } else if (t && t.active && t.left) {
            blocked.hidden = false;
            put(blocked, h('p', {}, `SpliceTap never acts on ${host}: it is on your Never list.`), h('div', {}, h('button', { type: 'button', class: 'btn', onclick: () => ask({ type: 'setNever', site: host, on: false }).then(() => chrome.tabs.reload(feed.tabId)) }, 'Take it off and reload')));
        } else if (t && !t.active) {
            blocked.hidden = false;
            put(blocked, h('p', {}, 'SpliceTap is off.'), h('div', {}, h('button', { type: 'button', class: 'btn primary', onclick: () => ask({ type: 'toggleExtension', active: true }).then(refresh) }, 'Turn it on')));
        } else if (t && !feed.connected && !t.bare) notReached(blocked, t.url);
        if (!t || !world.work) { put($('situation')); return; }
        const s = world.work.scenarios;
        const name = t.scenario ? t.scenario.name : 'None';
        put($('situation'),
            menu([`Scenario: ${name}`, h('span', { 'aria-hidden': 'true' }, ' ▾')], () => [
                { text: 'None', checked: !t.scenario, run: () => useScenario(null) },
                ...s.map((x) => ({ text: x.name, checked: !!t.scenario && t.scenario.id === x.id, run: () => useScenario(x.id) })),
                { group: 'Here', text: world.everywhere ? 'Choosing for every tab' : 'Choosing for this tab only', checked: !world.everywhere, run: () => { world.everywhere = !world.everywhere; toast(world.everywhere ? 'A scenario you choose now is for every tab.' : 'A scenario you choose now is for this tab only.'); } },
                t.scenario && t.scenario.here && { group: 'Here', text: 'Follow the other tabs again', run: () => ask({ type: 'followBrowser', tabId: feed.tabId }).then(refresh) },
                { group: 'Here', text: 'Save what is on now as a scenario', run: saveNow },
                { group: 'Here', text: 'Edit scenarios', run: () => openManager('scenarios') }
            ], { left: true, name: `Scenario: ${name}` }),
            world.work.environments.names.length > 0 && menu([`Environment: ${t.environment.name || 'none'}`, h('span', { 'aria-hidden': 'true' }, ' ▾')], () => [
                { text: 'Decided by the scenario, the site or your last choice', checked: t.environment.why !== 'hand' && t.environment.why !== 'tab', run: () => useEnvironment(null) },
                ...world.work.environments.names.map((n) => ({ text: n, checked: t.environment.name === n, run: () => useEnvironment(n) })),
                { group: 'More', text: 'Edit environments', run: () => openManager('environments') }
            ], { left: true, name: `Environment: ${t.environment.name || 'none'}` }));
    }
    const useEnvironment = (name) => ask({ type: 'useEnvironment', tabId: feed.tabId, name }).then(refresh);
    async function useScenario(id) {
        const answer = await ask({ type: 'useScenario', id, tabId: world.everywhere ? undefined : feed.tabId });
        if (!answer) return;
        toast(id ? `"${world.work.scenarios.find((x) => x.id === id).name}" is on. Reload the page to see it from the start.` : 'No scenario is on.', { undoText: 'Reload', undo: () => chrome.tabs.reload(feed.tabId) });
        refresh();
    }
    async function saveNow() {
        const name = await prompt('Save what is on now as a scenario', 'Name', '');
        if (name && await ask({ type: 'scenarioFromNow', tabId: feed.tabId, name })) { toast(`"${name}" is saved.`); refresh(); }
    }

    /** Why nothing can be done on this page, with what puts it right. */
    async function notReached(box, url) {
        const at = feed.tabId;
        if (!/^https?:/i.test(url || '')) {
            box.hidden = false;
            put(box, h('p', {}, 'Chrome does not let extensions work on this page. Open a website.'));
            return;
        }
        const origin = new URL(url).origin + '/*';
        const has = await chrome.permissions.contains({ origins: [origin] }).catch(() => true);
        if (at !== feed.tabId || feed.connected) return;
        box.hidden = false;
        if (has) put(box, h('p', {}, 'This page was opened before SpliceTap was. Reload it to work with it.'), h('div', {}, h('button', { type: 'button', class: 'btn primary', onclick: () => chrome.tabs.reload(at) }, 'Reload the page')));
        else put(box, h('p', {}, `SpliceTap cannot act on ${new URL(url).host}. Chrome's site access for it is limited.`), h('div', {}, h('button', { type: 'button', class: 'btn primary', onclick: async () => { if (await chrome.permissions.request({ origins: [origin] })) chrome.tabs.reload(at); } }, 'Allow this site')));
    }

    function openManager(section, more) {
        chrome.tabs.create({ url: chrome.runtime.getURL(`options/options.html#${section || 'rules'}`) + (more || '') });
    }

    // --- Just for now (feature 8), changes to a scenario (19), shaky (14), recordings (4) --------------

    const D = window.SpliceTapDescribe;
    function drawStrips() {
        const t = world.tab;
        const box = $('strips');
        if (!t) { put(box); return; }
        const out = [];
        const act = (message, said) => () => ask(Object.assign({ tabId: feed.tabId }, message)).then((a) => { if (a && said) toast(said); refresh(); });
        const strip = (id, text, ...buttons) => h('div', { class: 'card strip', id }, h('span', {}, text), buttons);
        const button = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);
        if (t.now.length > 0) {
            out.push(h('section', { class: 'card stack', id: 'now', 'aria-labelledby': 'nowTitle' }, h('h2', { id: 'nowTitle' }, 'Just for now, in this tab'),
                h('ul', { class: 'plain' }, t.now.map((r) => h('li', { class: 'line' }, h('span', { class: 'grow' }, h('b', {}, D.does(r)), h('br', {}), h('span', { class: 'hint' }, `${r.name}, ${D.until(r.until)}`)),
                    button('Undo', act({ type: 'undoNow', id: r.id }), { 'aria-label': `Undo: ${D.does(r)}, ${r.name}` }), button('Keep', act({ type: 'keepNow', id: r.id }, 'Kept as a rule, at the top of your list.'), { 'aria-label': `Keep as a rule: ${D.does(r)}, ${r.name}`, title: 'Keep as a rule' })))), t.worker && h('p', { class: 'hint', id: 'inPageOnly' }, 'This site has a service worker of its own. What is set for this tab changes the calls of the page, not the calls that worker makes.')));
        }
        if (t.scenario && t.changes > 0) out.push(strip('changes', `${t.scenario.name}, ${plural(t.changes, 'change')}`, button('Save to scenario', act({ type: 'saveTabChanges' }, 'Saved to the scenario.')), button('Undo', act({ type: 'undoTabChanges' }))));
        if (t.shaky) {
            const none = t.shaky.seen > 0 && t.shaky.could === 0;
            const n = !(t.shaky.seen > 0) ? '' : none ? ` 0 of ${plural(t.shaky.seen, 'call')} can be shaken, rules answered them all.` : ` ${t.shaky.could} of ${plural(t.shaky.seen, 'call')} could be shaken.`;
            const where = { tab: 'in this tab', site: 'on this site', all: 'on every site', pattern: `for ${t.shaky.pattern}` }[t.shaky.where] || 'in this scenario';
            const { percent, mix, skipSignIn, seed, pattern, ms, endsAt } = t.shaky;
            const minutes = endsAt ? Math.max(1, Math.ceil((endsAt - Date.now()) / 60000)) : null;
            out.push(strip('shaky', `Shaky network ${where}: ${percent}% of calls.${n}`,
                none && !t.shaky.mocks && t.shaky.where && button('Shake my mocks too', act({ type: 'setShaky', where: t.shaky.where, settings: { percent, mix, skipSignIn, seed, pattern, ms, minutes, mocks: true } })),
                t.shaky.where && button('Stop', act({ type: 'setShaky', where: t.shaky.where, settings: null }))));
        }
        if (t.record) out.push(strip('recording', `Recording: ${plural(t.record.calls || 0, 'call')}${t.record.full ? '. It is full; later calls are left out' : ''}`, button('Stop and save', () => window.SpliceTapTools.stopRecording(), { class: 'btn primary' })));
        if (t.coverage) out.push(strip('coverage', `${t.coverage.used} of ${t.coverage.total} answers used`, t.coverage.missed.length > 0 && button(`${plural(t.coverage.missed.length, 'call')} not recorded`, () => window.SpliceTapTools.missed(t.coverage, t.playback))));
        const asked = against.strip();
        if (asked) out.push(strip('against', asked, button('Show', () => against.show()), button('Stop', () => against.stop())));
        for (const id of t.paused) {
            const r = world.rules.concat(t.now).find((x) => x.id === id);
            out.push(strip('paused-' + id, `"${r ? r.name : 'A rule'}" went round in a circle and is paused.`, button('Keep going', act({ type: 'keepGoing' }))));
        }
        for (const p of t.problems) out.push(h('p', { class: 'card caution' }, p.kind === 'missing' ? `${plural(p.count, 'rule')} missing from this scenario.` : `"${(world.rules.find((r) => r.id === p.ruleId) || {}).name || 'A rule'}" is off: ${p.environment ? `"${p.environment}"` : 'no environment'} has no value for ${p.missing.join(', ')}.`));
        if (t.needsReload) out.push(strip('reload', 'Reload the page for the last change to take effect.', button('Reload', () => chrome.tabs.reload(feed.tabId), { class: 'btn primary' })));
        const focus = box.contains(document.activeElement);
        put(box, out);
        if (focus && box.querySelector('button')) box.querySelector('button').focus();
    }

    // --- The rules in this tab ---------------------------------------------------------------------------

    let rulesShown = 'acting';
    function drawRules() {
        const t = world.tab;
        const box = $('rules');
        if (box.hidden && box.children.length > 0) return;
        const on = new Map(((t && t.acting) || []).map((a) => [a.id, a]));
        const shown = world.rules.filter((r) => rulesShown === 'all' || on.has(r.id));
        const pick = (id, text) => h('button', { type: 'button', class: 'btn', 'aria-pressed': String(rulesShown === id), onclick: () => { rulesShown = id; drawRules(); } }, text);
        put(box, h('div', { class: 'bar' }, pick('acting', `On here (${on.size})`), pick('all', `All (${world.rules.length})`), h('button', { type: 'button', class: 'btn primary push', id: 'newRule', onclick: () => openEditor({}) }, 'New rule')),
            shown.length === 0 && h('p', { class: 'hint' }, world.rules.length === 0 ? 'No rules yet. Make one from a call, or press New rule.' : 'No rule is on in this tab.'),
            h('ul', { class: 'plain' }, shown.slice(0, 300).map((r) => {
                const a = on.get(r.id);
                const variants = (r.response && r.response.variants) || [];
                return h('li', { class: 'line' },
                    h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(!!a), 'aria-label': `${r.name}: on in this tab`, onclick: () => toggle(r, !a) }),
                    h('div', { class: 'grow' }, h('button', { type: 'button', class: 'link', onclick: () => openEditor({ ruleId: r.id }) }, r.name), h('div', { class: 'hint' }, D.does(r), a && a.answer ? `: ${a.answer}` : ''),
                        variants.length > 1 && h('select', { 'aria-label': `Answer of ${r.name}`, onchange: (e) => ask({ type: 'useAnswer', ruleId: r.id, answer: e.target.value, tabId: feed.tabId }).then(refresh) },
                            r.response.steps && h('option', { value: 'steps' }, 'In order'), variants.map((v) => h('option', { value: v.id, selected: v.id === ((t && t.answers[r.id]) || (!r.response.steps && r.response.active)) }, v.name)))),
                    menu('⋯', () => [
                        { text: 'Edit', run: () => openEditor({ ruleId: r.id }) },
                        { text: 'Calls that nearly matched', run: () => nearly(r) },
                        a && r.type === 'mock' && r.response && r.response.mode !== 'patch' && { text: 'Also ask the real server', run: () => against.start({ rule: r.id }) },
                        ...[['next', 'Next use only'], ['reload', 'Until the page reloads'], ['tab', 'Until the tab closes'], [{ kind: 'time', minutes: 30 }, 'For 30 minutes'], ['day', 'Until the end of today'], [null, 'Until I turn it off']].map(([until, text]) => ({ group: 'How long', text, run: () => limit(r, until) }))
                    ], { name: `More for ${r.name}`, class: 'btn quiet' }));
            })));
    }
    async function toggle(r, enabled) {
        const inScenario = world.tab && world.tab.scenario;
        if (await ask(inScenario ? { type: 'tabSwitch', tabId: feed.tabId, ruleId: r.id, enabled } : { type: 'toggleRule', ruleId: r.id, enabled })) refresh();
    }
    async function limit(r, until) {
        if (!(world.tab && world.tab.acting.some((a) => a.id === r.id))) await toggle(r, true);
        if (await ask({ type: 'limitRule', ruleId: r.id, until, tabId: until === 'reload' || until === 'tab' || until === 'next' ? feed.tabId : undefined })) { toast(until ? `On ${D.until(typeof until === 'string' ? until : until)}.` : 'On until you turn it off.'); refresh(); }
    }
    async function nearly(r) {
        const calls = (await Promise.all(feed.list().slice(-300).map((c) => feed.get(c.id)))).filter(Boolean).map((c) => ({ id: c.id, method: c.method, url: c.url, headers: c.headers, body: c.body }));
        const answer = await ask({ type: 'nearMisses', ruleId: r.id, tabId: feed.tabId, pageUrl: feed.url, calls });
        if (!answer) return;
        window.Kit.dialog({ title: `Calls that nearly matched "${r.name}"`, body: answer.calls.length === 0 ? h('p', {}, 'None of the calls seen here missed by one condition only.') : h('ul', { class: 'plain stack' }, answer.calls.map((c) => h('li', { class: 'card' }, h('p', { class: 'mono' }, `${c.method} ${window.Kit.pathOf(c.url)}`), h('p', {}, c.why)))) });
    }

    // --- Starting ---------------------------------------------------------------------------------------------

    const shownTabs = tabs([{ id: 'calls', text: 'Calls' }, { id: 'rules', text: 'Rules' }, { id: 'watches', text: 'Watches' }, { id: 'tools', text: 'Tools' }], 'What to show', (id) => {
        $('one').hidden = true;
        world.open = null;
        if (id === 'calls') list.draw();
        if (id === 'rules') drawRules();
        window.SpliceTapTools.draw();
    });
    $('tabs').append(shownTabs.el);
    $('calls').append(h('div', { class: 'bar', style: 'margin-bottom:8px' }, h('label', { for: 'until', class: 'hint' }, 'A change made here lasts'), h('select', { id: 'until', onchange: (e) => { world.until = e.target.value === 'time' ? { kind: 'time', minutes: 30 } : e.target.value; } },
        [['tab', 'until the tab closes'], ['next', 'for the next use only'], ['reload', 'until the page reloads'], ['time', '30 minutes']].map(([value, text]) => h('option', { value }, text)))), list.el);
    $('more').append(menu('⋯', () => [
        { text: 'New rule', run: () => openEditor({}) },
        { text: 'All rules and settings', run: () => openManager('rules') },
        pinned === null && { text: 'Open in its own window', run: () => chrome.windows.create({ url: `${window.location.pathname}?tab=${feed.tabId}`, type: 'popup', width: 420, height: 760 }) },
        { text: 'Reload without SpliceTap', run: () => window.SpliceTapTools.bare() },
        { text: 'Help', run: () => openManager('help') }
    ], { name: 'More', class: 'btn quiet' }));

    async function doAsk(a) {
        if (a.tabId !== undefined && pinned === null && a.tabId !== feed.tabId) await feed.watch(a.tabId);
        if (a.do === 'edit' || a.do === 'new') { await refresh(); openEditor(a); }
        else if (a.do === 'pause') window.SpliceTapTools.pause(a);
        else if (a.do === 'watch') window.SpliceTapTools.watch(a.call);
        else if (a.do === 'again') { await new Promise((resolve) => setTimeout(resolve, 300)); window.SpliceTapTools.again(a.call); }
        else if (a.do === 'show') shownTabs.show(a.what || 'calls');
        else if (a.do === 'report') window.SpliceTapTools.report();
    }
    async function takeAsks() {
        if (inDevtools) return; // asked of the panel itself, or of its page in a tab
        const all = (await chrome.storage.session.get(ASK_KEY))[ASK_KEY];
        if (!Array.isArray(all) || all.length === 0) return;
        const mine = all.filter((a) => (pinned !== null ? a.page === true && a.tabId === pinned : a.page !== true && a.windowId === world.windowId) && Date.now() - a.ts < 30000);
        if (mine.length === 0) return;
        await chrome.storage.session.set({ [ASK_KEY]: all.filter((a) => !mine.includes(a)) });
        for (const a of mine) await doAsk(a);
    }
    chrome.storage.onChanged.addListener((changes, area) => { if (area === 'session' && changes[ASK_KEY]) takeAsks(); });

    async function follow() {
        if (pinned !== null) return;
        const [tab] = await chrome.tabs.query({ active: true, windowId: world.windowId });
        // A page of ours is not what the person looks at.
        if (tab && !(tab.url || '').startsWith(chrome.runtime.getURL(''))) await feed.watch(tab.id);
        refresh();
    }
    if (pinned === null) {
        chrome.tabs.onActivated.addListener((info) => { if (info.windowId === world.windowId) follow(); });
    } else chrome.tabs.onRemoved.addListener((id) => { if (id === pinned) { feed.watch(null); world.tab = null; $('site').textContent = 'That tab is closed'; } });
    chrome.tabs.onUpdated.addListener((id, change) => { if (id === feed.tabId && (change.status || change.url)) refreshSoon(change.status === 'complete' ? 300 : 100); });
    chrome.runtime.onMessage.addListener((message) => { if (message && message.type === 'workChanged') refreshSoon(80); });

    window.SpliceTapPanel = { world, feed, actions, against, list, refresh, openEditor, openManager, show: (id) => shownTabs.show(id) };
    window.SpliceTapTools.start(window.SpliceTapPanel);
    (async () => {
        world.windowId = (await chrome.windows.getCurrent()).id;
        shownTabs.show(params.get('show') || 'calls');
        if (pinned !== null) await feed.watch(pinned);
        else await follow();
        const devtools = inDevtools && window.parent.chrome && window.parent.chrome.devtools;
        if (devtools && devtools.network) window.SpliceTapNetworkCalls.start(feed, devtools.network);
        await refresh();
        await takeAsks();
    })();
})();
