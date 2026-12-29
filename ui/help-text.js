/**
 * SpliceTap: every word of help, in one place and offline (feature 1).
 *
 *   SETTINGS   one sentence for each setting, by its id (a test checks that each has one)
 *   topics()   the one list that is searched: choices, how-tos and ready-made rules
 *   NEWS       what is new
 */
(function (global) {
    'use strict';

    const SETTINGS = {
        active: 'While this is off, every page is as if SpliceTap were not there.',
        theme: 'Light, dark, or as your computer is set.',
        chaos: 'Some calls on every site fail by chance, those your rules answer included. To shake one tab or one site, use "Shaky network" in the side panel.',
        access: 'Chrome decides where an extension may act. SpliceTap cannot act where Chrome does not let it.',
        never: 'On these sites SpliceTap does nothing at all: no rules, and none of its code in the page. The site can see a small mark that says so.',
        live: 'On these sites you can see and change WebSocket messages. Everywhere else the page\'s WebSocket is Chrome\'s own.',
        ready: 'On these sites the last 50 calls are kept in the tab\'s memory, so that a bug report can hold them.',
        maskRecordings: 'Tokens, e-mail addresses, card numbers and the like are replaced while recording, before anything is kept.',
        privateNames: 'Fields with these names are hidden in everything you save or send, beside what SpliceTap finds by itself.',
        shortcuts: 'Chrome keeps the shortcuts of all extensions on one page.',
        storage: 'What SpliceTap keeps on this computer, how large it is, and how to delete it.',
        allowCodeResponses: 'Rules may run JavaScript that you wrote, inside the pages they match. Code that came in a file waits until you have read it.',
        observeNetworkRules: 'Header, query and block rules are carried out by Chrome. To count them, SpliceTap needs Chrome\'s "webRequest" permission; it only reads.',
        debugMode: 'Writes what SpliceTap does into the page\'s console.',
        pageTag: 'A small "SpliceTap" tag in the corner of a page while it is being changed, with the scenario\'s name, so that nobody mistakes a picture of it for the real thing. The page can see it.',
        diagnostics: 'Versions, how many rules of each kind, and which settings are on. No address, name, header or answer is in it.'
    };

    const HOW = [
        ['See the calls of a page', 'Open the side panel from the SpliceTap button. Every call shows there, changed or not. Reload the page to see the first ones too.', 'network list panel requests'],
        ['Make a call answer the same from now on', 'Press Mock beside it in the side panel. It lasts until the tab closes; press Keep to make it a rule.', 'mock stub fake'],
        ['Find out why a rule did nothing', 'In the call\'s menu, choose "Why was this not changed?". It names the rule that came closest and what did not fit, with a button that puts it right.', 'not working broken match'],
        ['Record a visit and play it back', 'In the side panel, Tools, Record this tab. Stop and name it. Turn its scenario on, and the page shows the same data with its API gone.', 'replay har offline demo'],
        ['Give one call several answers', 'In the rule form, open "More answers". Name each, choose one by hand, or have them come one after the other.', 'sequence retry variants steps'],
        ['Fill an answer in by itself', 'Write {{uuid}}, {{now}}, {{request.body.name}} or {{env.name}} in an answer. The list under the answer has them all.', 'placeholder dynamic template faker'],
        ['Change one field of the real answer', 'In the rule form, choose "Change the real answer" and add steps: set, remove, empty the lists, add 100 more.', 'patch modify response'],
        ['Use values that differ per environment', 'Environments, add a value and write {{env.name}} where it belongs. Switch the environment in the side panel.', 'variables staging qa'],
        ['Switch a whole situation in one press', 'Save what is on as a scenario in the side panel, and choose it there next time. It can hold answers, an environment and a shaky network.', 'scenario state set'],
        ['Stop a call, change it, let it go', 'In the call\'s menu, choose "Pause calls like this". The call waits in the side panel while you edit it.', 'breakpoint intercept hold'],
        ['Check a page for errors nobody looks at', 'In the side panel, Tools, Check this page. It loads the page with each call failed, slow and empty and shows you the pictures.', 'resilience error states'],
        ['Report a bug', 'In the side panel, Tools, Report a bug. One file with the picture, the calls, the errors and what SpliceTap changed.', 'jira ticket issue'],
        ['See whether a call is made exactly once', 'In the call\'s menu, choose "Watch it".', 'double submit assert analytics'],
        ['Send a live page to your own server', 'New rule, Redirect, "Your own server". Choose the site, the API and localhost. Press Test.', 'localhost map local dev'],
        ['Share rules with the team', 'Packs, Make a pack, Save it as a file. Everyone opens the newer version, and only what changed is asked about.', 'export import file git'],
        ['Use a scenario in automated tests', 'Send out, SpliceTap file, and run it with the Playwright helper; or take Playwright, MSW or Cypress code.', 'ci sdet cypress'],
        ['See if SpliceTap broke the page', 'In the side panel, "Reload without SpliceTap". The page loads once with none of it.', 'disable broken debug'],
        ['Go back to how it was', 'Storage and backups holds the last ten, made before every import and bulk change. Put all or some rules back.', 'undo restore lost']
    ];

    const J = { 'Content-Type': 'application/json' };
    const rule = (name, type, url, more) => Object.assign({ name, type, match: { method: '*', url } }, more);
    const answer = (statusCode, body, more) => ({ response: Object.assign({ mode: 'static', statusCode, headers: J, body, delay: 0 }, more) });
    const READY = [
        ['Test an expired session', 'Every API call answers 401, as when a session has ended.', '401 login token', () => rule('Expired session', 'mock', '*/api/*', answer(401, { message: 'Your session has ended' }))],
        ['Test a server error', 'Every API call answers 500.', '500 crash', () => rule('Server error', 'mock', '*/api/*', answer(500, { message: 'Internal server error' }))],
        ['Test a slow API', 'Every API call takes 8 seconds longer.', 'latency loading spinner', () => rule('Slow API', 'delay', '*/api/*', { delayMs: 8000 })],
        ['Test an empty list', 'The real answer comes through with every list in it emptied.', 'no data empty state', () => rule('Empty lists', 'mock', '*/api/*', { response: { mode: 'patch', patch: {}, ops: [{ op: 'emptyLists' }] } })],
        ['Test without a connection', 'Every API call fails as if the network were gone.', 'offline airplane', () => rule('No connection', 'mock', '*/api/*', { response: { mode: 'static', statusCode: 200, headers: {}, body: '', fault: { kind: 'offline' } } })],
        ['Fail once, then work', 'The first call answers 503 and the next ones reach the server, to test "Try again".', 'retry sequence', () => rule('Fails once', 'mock', '*/api/*', answer(503, { message: 'Service unavailable' }, { variants: [{ id: 'down', name: 'Down', mode: 'static', statusCode: 503, headers: J, body: { message: 'Service unavailable' }, delay: 0 }], active: 'down', steps: { list: [{ variant: 'down', until: { kind: 'calls', n: 1 } }], end: 'real' } }))],
        ['Mock one GraphQL operation', 'Only the operation you name gets the answer.', 'graphql query', () => rule('GraphQL', 'mock', '*/graphql*', { match: { method: 'POST', url: '*/graphql*', graphql: { operationName: 'GetCart' } }, response: { mode: 'static', statusCode: 200, headers: J, body: '', graphql: { data: { cart: null } }, delay: 0 } })],
        ['Use your own server on a live site', 'The calls of a site go to localhost.', 'localhost proxy', () => rule('My own server', 'redirect', '*://api.example.com/*', { match: { url: '*://api.example.com/*', method: '*', pageDomains: ['example.com'] }, redirect: { destination: 'http://localhost:3000', via: 'splicetap' } })],
        ['Add a header to every request', 'For a feature flag, a tenant or a test user.', 'header flag', () => rule('Add a header', 'headers', '*', { headersMod: { request: [{ op: 'set', name: 'X-Test', value: 'on' }], response: [] } })],
        ['Block analytics', 'Keeps test visits out of the numbers.', 'tracking google', () => rule('No analytics', 'block', '*google-analytics.com/*', {})]
    ];

    const NEWS = {
        '0.2.0': ['A side panel with every call of the page, changed or not', 'Mock any call in one press, for this tab only', 'Record a visit and play it back', 'Several answers for one call, chosen or in order', 'Scenarios and environments', 'Check this page: every call failed, slow and empty', 'Bug reports, packs, watches, paused calls, live connections',
            'Files as answers, answers that fill themselves in, GraphQL done properly', 'Imports from OpenAPI, Postman, HAR and cURL; exports to Playwright, MSW and Cypress', 'Backups, and a way back from every import']
    };

    /** [{ title, text, words, kind, rule? }]: one list for everything. */
    function topics() {
        const faults = global.SpliceTapFaults ? global.SpliceTapFaults.FAULTS : [];
        return READY.map(([title, text, words, make]) => ({ kind: 'ready', title, text, words, rule: make }))
            .concat(HOW.map(([title, text, words]) => ({ kind: 'how', title, text, words })))
            .concat(faults.map((f) => ({ kind: 'choice', title: `Break a call: ${f.label}`, text: `A page that copes: ${f.good}`, words: f.group })));
    }
    function search(text) {
        const parts = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
        return topics().map((t) => {
            const title = t.title.toLowerCase();
            const all = `${title} ${t.text} ${t.words}`.toLowerCase();
            return { t, score: parts.every((p) => all.includes(p)) ? 1 + parts.filter((p) => title.includes(p)).length : 0 };
        }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).map((x) => x.t);
    }

    const api = { SETTINGS, NEWS, topics, search };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapHelp = api;
})(typeof window !== 'undefined' ? window : globalThis);
