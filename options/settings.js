/**
 * SpliceTap manager: settings, the setup check and help (feature 1). Every
 * setting takes its sentence from ui/help-text.js.
 */
(function () {
    'use strict';

    const { h, put, ask, send, toast, copy, theme } = window.Kit;
    const M = window.Manager;
    const Help = window.SpliceTapHelp;
    const btn = (text, onclick, extra) => h('button', Object.assign({ type: 'button', class: 'btn', onclick }, extra), text);
    const save = async (change) => { const ok = await ask({ type: 'settingsUpdated', settings: Object.assign({}, M.state.settings, change) }); if (ok) Object.assign(M.state.settings, change); return !!ok; };

    /** One setting: what it is, its sentence, and what changes it. */
    const setting = (id, name, control, ...more) => {
        const label = h('div', { class: 'grow' }, h('span', { id: `set-${id}`, class: 'label' }, h('b', {}, name)), h('p', { class: 'hint', id: `help-${id}` }, Help.SETTINGS[id]), more);
        if (control) { const c = control; c.id = c.id || id; c.setAttribute('aria-labelledby', `set-${id}${/^(?:BUTTON|A)$/.test(c.tagName) && c.textContent ? ` ${c.id}` : ''}`); c.setAttribute('aria-describedby', `help-${id}`); }
        return h('div', { class: 'line setting', 'data-setting': id }, label, control);
    };
    const sw = (on, change) => {
        const el = h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(!!on) });
        el.addEventListener('click', async () => { const next = el.getAttribute('aria-checked') !== 'true'; el.setAttribute('aria-checked', String(next)); if (await change(next) === false) el.setAttribute('aria-checked', String(!next)); });
        return el;
    };
    const group = (title, ...body) => h('section', { class: 'card stack' }, h('h3', {}, title), body);

    /** A list of sites with add and remove. */
    function sites(list, add, remove, name) {
        const input = h('input', { type: 'text', placeholder: 'shop.com', 'aria-label': `Add a site: ${name}`, dir: 'ltr' });
        const go = async () => { const site = input.value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, ''); if (site && await add(site)) { await M.refresh(); redraw(); } };
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
        return [h('ul', { class: 'plain bar' }, list.map((s) => h('li', { class: 'chip' }, s, ' ', h('button', { type: 'button', class: 'link', 'aria-label': `Remove ${s}`, onclick: async () => { if (await remove(s)) { await M.refresh(); redraw(); } } }, '×')))), h('div', { class: 'bar' }, input, btn('Add', go))];
    }

    let where = null;
    const redraw = () => { if (where && where.isConnected) drawInto(where); };
    async function drawInto(box) {
        const { settings, active, work } = M.state;
        const [commands, access, held] = [await chrome.commands.getAll(), await chrome.permissions.contains({ origins: ['<all_urls>'] }), await chrome.permissions.contains({ permissions: ['webRequest'] })];
        const themes = h('select', { onchange: async (e) => { theme(e.target.value); await save({ theme: e.target.value }); } }, [['auto', 'As the computer is set'], ['light', 'Light'], ['dark', 'Dark']].map(([v, t]) => h('option', { value: v, selected: (settings.theme || 'auto') === v }, t)));
        const chaos = settings.chaosMode || {};
        const names = h('input', { type: 'text', value: (settings.privateNames || []).join(', '), placeholder: 'customerRef, branchCode', dir: 'ltr', onchange: () => save({ privateNames: names.value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 100) }) });
        const details = () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
        const site = (list) => [(s) => ask({ type: 'setSite', list, site: s, on: true }), (s) => ask({ type: 'setSite', list, site: s, on: false })];
        const focus = document.activeElement && box.contains(document.activeElement) ? document.activeElement.id : '';
        put(box,
            group('General', setting('active', 'SpliceTap is on', sw(active, (on) => ask({ type: 'toggleExtension', active: on }).then((a) => !!a))), setting('theme', 'Colours', themes),
                setting('chaos', 'Shaky network on every site', sw(chaos.enabled, (on) => save({ chaosMode: Object.assign({ failureRate: 0.1 }, chaos, { enabled: on }) })))),
            group('Where it runs', setting('access', 'Chrome\'s own setting', btn('Open its details', details), h('p', { class: 'hint' }, access ? 'Now: every site.' : 'Now: only some sites.')),
                setting('never', 'Never here', null, sites(work.never, (s) => ask({ type: 'setNever', site: s, on: true }), (s) => ask({ type: 'setNever', site: s, on: false }), 'never here')),
                setting('live', 'Live connections', null, sites(work.live, ...site('live'), 'live connections')), setting('ready', 'Keep the last 50 calls ready', null, sites(work.ready, ...site('ready'), 'keep the last calls'))),
            group('Recording', setting('maskRecordings', 'Never record private values', sw(settings.maskRecordings === true, (on) => save({ maskRecordings: on })))),
            group('Shortcuts', setting('shortcuts', 'Keys', btn('Change them', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })), h('ul', { class: 'plain' }, commands.filter((c) => c.description).map((c) => h('li', {}, h('kbd', {}, c.shortcut || 'Not set'), ` ${c.description}`))))),
            group('Storage and privacy', setting('privateNames', 'Fields of your own to hide', names), setting('storage', 'What is kept', h('a', { href: '#storage', class: 'btn' }, 'Storage and backups'))),
            group('Advanced', setting('allowCodeResponses', 'Rules may run code', sw(settings.allowCodeResponses === true, (on) => save({ allowCodeResponses: on }))),
                setting('observeNetworkRules', 'Count what Chrome carries out', sw(settings.observeNetworkRules === true && held, async (on) => {
                    if (on && !await chrome.permissions.request({ permissions: ['webRequest'] })) { toast('Chrome did not get your permission, so this stays off.'); return false; }
                    const ok = await save({ observeNetworkRules: on });
                    if (ok && !on) await chrome.permissions.remove({ permissions: ['webRequest'] }).catch(() => undefined);
                    return ok;
                })), setting('debugMode', 'Debug messages', sw(settings.debugMode === true, (on) => save({ debugMode: on }))),
                setting('pageTag', 'Tag in changed pages', sw(settings.pageTag === true, (on) => save({ pageTag: on }))),
                setting('diagnostics', 'Copy diagnostics', btn('Copy', diagnostics))));
        if (focus && document.getElementById(focus)) document.getElementById(focus).focus();
    }
    function diagnostics() {
        const { rules, groups, settings, active } = M.state;
        return copy(JSON.stringify(window.SpliceTapPopupHelpers.buildDiagnostics({ version: chrome.runtime.getManifest().version, userAgent: window.navigator.userAgent, rules, groups, settings, active }), null, 2), 'Diagnostics are copied.');
    }

    M.section('settings', { title: 'Settings', group: 'SpliceTap', draw(main) { where = h('div', { class: 'stack', id: 'settings' }); main.append(where); drawInto(where); } });

    // --- Setup check ----------------------------------------------------------------------------------------

    M.section('setup', {
        title: 'Setup check', group: 'SpliceTap',
        async draw(main) {
            const box = h('div', { class: 'stack', id: 'setup' });
            main.append(h('p', { class: 'hint' }, 'What SpliceTap needs from Chrome, and whether it has it.'), box, h('div', {}, btn('Check again', () => go())));
            const go = async () => {
                // The page looked at last: this one is ours.
                const tabs = await chrome.tabs.query({});
                const last = tabs.filter((t) => !(t.url || '').startsWith(chrome.runtime.getURL(''))).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
                await window.SpliceTapSetupCheck.draw(box, { tab: last, settings: M.state.settings, rules: M.state.rules });
            };
            go();
        }
    });

    // --- Help ------------------------------------------------------------------------------------------------------

    M.section('help', {
        title: 'Help', group: 'SpliceTap',
        draw(main) {
            const search = h('input', { type: 'search', id: 'helpSearch', placeholder: 'expired session, retry, localhost…', 'aria-label': 'Search the help' });
            const list = h('ul', { class: 'plain stack', id: 'helpList' });
            const said = h('p', { class: 'hint', role: 'status' });
            const fill = () => {
                const found = Help.search(search.value);
                said.textContent = search.value.trim() ? `${found.length} found` : '';
                put(list, found.map((t) => h('li', { class: 'card line' }, h('div', { class: 'grow' }, h('strong', {}, t.title), h('p', { class: 'hint' }, t.text)), t.rule && btn('Set this up for me', async () => { await M.edit({ rule: t.rule() }); }, { 'aria-label': `Set this up for me: ${t.title}` }))));
            };
            search.addEventListener('input', fill);
            const version = chrome.runtime.getManifest().version;
            main.append(search, said, list, h('section', { class: 'card stack' }, h('h3', {}, `What is new in ${version}`), h('ul', {}, (Help.NEWS[version] || []).map((x) => h('li', {}, x)))),
                h('div', { class: 'bar' }, h('a', { class: 'btn', href: '#setup' }, 'Setup check'), btn('Copy diagnostics', diagnostics), h('a', { class: 'btn', href: window.SpliceTapPopupHelpers.bugReportUrl({ version, userAgent: window.navigator.userAgent }), target: '_blank', rel: 'noopener noreferrer' }, 'Report a problem with SpliceTap')));
            fill();
        }
    });
    window.SpliceTapManagerSettings = { send, diagnostics };
})();
