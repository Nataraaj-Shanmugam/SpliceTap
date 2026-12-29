/**
 * SpliceTap: the setup check (feature 1), the only one there is. The popup and
 * the manager show it.
 *
 *   run({ tab, settings, rules }) -> [{ id, state: 'ok'|'bad'|'off', text, fix?: { text, run() } }]
 *   oldTabs(tabs) -> tabs opened before SpliceTap was installed or updated
 */
(function (global) {
    'use strict';

    const MIN_CHROME = 120;
    const ALL = { origins: ['<all_urls>'] };
    const FORBIDDEN = /^(?:chrome|edge|brave|about|devtools|view-source|chrome-extension|chrome-search):|^https:\/\/(?:chrome\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons)/i;

    const browserVersion = () => Number((/Chrome\/(\d+)/.exec(global.navigator.userAgent) || [])[1]) || 0;
    const details = () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
    const quietly = async (fn, otherwise) => { try { return await fn(); } catch (e) { return otherwise; } };

    async function run({ tab, settings, rules } = {}) {
        const out = [];
        const say = (id, state, text, fix) => out.push(Object.assign({ id, state, text }, fix ? { fix } : null));
        const version = browserVersion();
        if (version && version < MIN_CHROME) say('chrome', 'bad', `This browser is version ${version}. SpliceTap needs ${MIN_CHROME} or later: update the browser.`);
        else if ((version === 142 || version === 143) && (rules || []).some((r) => r.redirect && r.redirect.via === 'splicetap')) say('chrome', 'bad', `Calls to your own server can fail in Chrome ${version}. Update Chrome to 144 or later.`);
        else say('chrome', 'ok', `Browser version ${version || 'unknown'}.`);

        const everywhere = await quietly(() => chrome.permissions.contains(ALL), true);
        const url = tab && tab.url ? tab.url : '';
        let host = '';
        try { host = /^https?:/.test(url) ? new URL(url).host : ''; } catch (e) { /* none */ }
        if (everywhere) say('access', 'ok', 'It may act on every site you open.');
        else {
            const here = host ? await quietly(() => chrome.permissions.contains({ origins: [new URL(url).origin + '/*'] }), false) : false;
            // The page may be allowed and the server it talks to not.
            const page = here && tab && Number.isInteger(tab.id) ? await quietly(() => chrome.tabs.sendMessage(tab.id, { type: 'collect' }, { frameId: 0 }), null) : null;
            const servers = Array.from(new Set(((page && page.page && page.page.calls) || []).map((c) => { try { const u = new URL(c.url); return /^https?:$/.test(u.protocol) && u.host !== host ? u.origin : ''; } catch (e) { return ''; } }).filter(Boolean)));
            const kept = [];
            for (const origin of servers.slice(0, 20)) if (!await quietly(() => chrome.permissions.contains({ origins: [origin + '/*'] }), true)) kept.push(origin);
            if (here && kept.length > 0) say('access', 'bad', `It may act on ${host}, but not on ${kept.map((o) => new URL(o).host).join(', ')}, where this page sends its calls: header, query and network rules do not reach them.`, { text: kept.length === 1 ? 'Allow it' : 'Allow them', run: () => chrome.permissions.request({ origins: kept.map((o) => o + '/*') }) });
            else if (here) say('access', 'ok', `It may act on ${host}. Other sites are limited in Chrome's own settings.`);
            else say('access', 'bad', host ? `It may not act on ${host}: Chrome's site access for it is limited.` : 'Chrome lets it act on some sites only.', { text: host ? 'Allow this site' : 'Allow all sites', run: () => chrome.permissions.request(host ? { origins: [new URL(url).origin + '/*'] } : ALL) });
        }

        const never = host ? (((await quietly(() => chrome.runtime.sendMessage({ type: 'getWork' }), null)) || {}).work || {}).never || [] : [];
        const listed = never.find((site) => global.SpliceTapSetup ? global.SpliceTapSetup.hostMatches(host, site) : site === host || site === host.replace(/:\d+$/, ''));
        if (listed) say('never', 'bad', `SpliceTap never acts on ${host}: ${listed} is on your Never list.`, { text: 'Take it off', run: () => chrome.runtime.sendMessage({ type: 'setNever', site: listed, on: false }) });

        if (tab) {
            if (FORBIDDEN.test(url)) say('page', 'bad', 'The page in front is one that Chrome keeps every extension out of. Open a website.');
            else if (/^file:/.test(url) && !await quietly(() => chrome.extension.isAllowedFileSchemeAccess(), false)) say('page', 'bad', 'The page in front is a file on this computer. Turn on "Allow access to file URLs" for SpliceTap.', { text: 'Open its details', run: details });
            else say('page', 'ok', 'The page in front can be worked with.');
        }

        const scripts = await quietly(() => chrome.runtime.sendMessage({ type: 'getCodeResponsesStatus' }), null);
        const codes = (rules || []).some((r) => (r.response && (r.response.mode === 'code' || (r.response.variants || []).some((v) => v.mode === 'code'))) || (r.requestBody && r.requestBody.mode === 'code'));
        const closed = !!(scripts && scripts.success && scripts.available === false);
        const name = version >= 138 ? '"Allow User Scripts"' : '"Developer mode", on Chrome\'s extensions page,';
        if (codes && !(settings && settings.allowCodeResponses)) say('scripts', 'bad', 'You have rules that run code, and code answers are off in Settings, Advanced.');
        else if (closed) say('scripts', codes ? 'bad' : 'off', `${name} is off. ${codes ? 'Your rules that run code need it.' : 'Only rules that run code need it.'}`, { text: 'Open its details', run: details });
        else say('scripts', 'ok', 'Rules that run code can run.');

        const incognito = await quietly(() => chrome.extension.isAllowedIncognitoAccess(), false);
        say('incognito', incognito ? 'ok' : tab && tab.incognito ? 'bad' : 'off', incognito ? 'It works in Incognito windows too.' : 'It does not work in Incognito windows. That is Chrome\'s default.', incognito ? null : { text: 'Open its details', run: details });

        const commands = await quietly(() => chrome.commands.getAll(), []);
        const wanted = commands.filter((c) => c.name === 'toggle-extension' || c.name === 'new-rule');
        const unset = wanted.filter((c) => !c.shortcut);
        say('shortcut', unset.length > 0 ? 'bad' : 'ok', unset.length > 0 ? `No shortcut is set for: ${unset.map((c) => c.description).join(', ')}. Another extension may use it.` : `Shortcuts are set: ${wanted.map((c) => `${c.shortcut} for "${c.description}"`).join(', ')}.`, unset.length > 0 ? { text: 'Set shortcuts', run: () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }) } : null);
        return out;
    }

    /** Pages that a script of this version does not answer from. Nothing is reloaded unasked. */
    async function oldTabs() {
        const tabs = (await quietly(() => chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }), [])).filter((t) => !t.discarded && t.status !== 'unloaded' && !FORBIDDEN.test(t.url || ''));
        const answers = await Promise.all(tabs.map((t) => Promise.race([quietly(() => chrome.tabs.sendMessage(t.id, { type: 'collect' }, { frameId: 0 }), null), new Promise((resolve) => setTimeout(() => resolve(null), 1500))])));
        const old = [];
        for (let i = 0; i < tabs.length; i++) if (!answers[i] && await quietly(() => chrome.permissions.contains({ origins: [new URL(tabs[i].url).origin + '/*'] }), true)) old.push(tabs[i]);
        return old;
    }

    /** The check as a list, drawn into `box`. */
    async function draw(box, given) {
        const { h, put, plural, hostOf } = global.Kit;
        const words = { ok: ['✓', 'Fine', 'ok'], bad: ['✗', 'To fix', 'bad-text'], off: ['–', 'Off', 'hint'] };
        const again = () => draw(box, given);
        put(box, h('p', { class: 'hint', role: 'status' }, 'Checking…'));
        const [lines, old] = [await run(given), await oldTabs()];
        put(box, h('p', { role: 'status', class: 'sr' }, `${plural(lines.filter((l) => l.state === 'bad').length, 'thing')} to fix`),
            h('ul', { class: 'plain stack setup-check' }, lines.map((l) => h('li', { class: 'line', id: 'check-' + l.id, 'data-state': l.state }, h('span', { class: words[l.state][2] }, h('span', { 'aria-hidden': 'true' }, words[l.state][0] + ' '), h('span', { class: 'sr' }, words[l.state][1] + ': ')), h('span', { class: 'grow' }, l.text), l.state !== 'ok' && l.fix && h('button', { type: 'button', class: 'btn', onclick: async () => { await l.fix.run(); again(); } }, l.fix.text)))),
            old.length > 0 && h('div', { class: 'card stack', id: 'oldTabs' }, h('p', {}, `${plural(old.length, 'tab')} opened before SpliceTap was installed or updated: ${old.slice(0, 6).map((t) => hostOf(t.url)).join(', ')}${old.length > 6 ? ' and more' : ''}. Reload to work with ${old.length === 1 ? 'it' : 'them'}. What you typed there and did not save would be lost.`), h('div', {}, h('button', { type: 'button', class: 'btn primary', onclick: () => { for (const t of old) chrome.tabs.reload(t.id); setTimeout(again, 2500); } }, 'Reload these'))),
            !await quietly(() => chrome.permissions.contains(ALL), true) && h('p', { class: 'hint' }, 'To use SpliceTap on a few sites only, keep it so: in Chrome\'s details page for SpliceTap, choose "On specific sites" and add the sites and the addresses of their APIs.'));
    }

    const api = { run, oldTabs, draw, FORBIDDEN };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapSetupCheck = api;
})(typeof window !== 'undefined' ? window : globalThis);
