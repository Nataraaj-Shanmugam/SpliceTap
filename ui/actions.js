/**
 * SpliceTap: what can be done with one call (feature 2), the same in the side
 * panel and in DevTools. A quick action is for this tab, just for now; the
 * strip above the list keeps or undoes it (feature 8).
 */
(function (global) {
    'use strict';

    const { h, ask, send, toast, dialog, confirm, copy } = global.Kit;
    const FromCalls = global.SpliceTapFromCalls;
    const Faults = global.SpliceTapFaults;
    // A number that only keeps a cache from answering is another one each time.
    const BUSTER = /^(?:_|_t|ts|t|cb|rnd|rand|random|nocache|cachebuster|timestamp)$/i;
    const PIECE = 3 * 1024 * 1024;

    /** A call as from-calls.js reads it, from the shape a feed gives. */
    const asCall = (c) => ({
        method: c.method, url: c.url, requestBody: typeof c.body === 'string' ? c.body : undefined, status: c.status, statusText: c.statusText,
        headers: c.headers2 || {}, text: c.text, base64: c.bytes, failed: c.failed, pieces: c.pieces, broke: c.broke, noBody: c.more === true || (c.text === undefined && c.bytes === undefined && !c.pieces && !c.failed)
    });

    function operationOf(c) {
        const list = c.graphql || (typeof c.body === 'string' ? global.SpliceTapMatcher.graphqlOperations(c.body, c.url) : []);
        return list && list.length === 1 ? list[0].name || '' : '';
    }
    /** exact: with its query too, as a mock is; else host and path only. */
    function matchOf(c, exact) {
        const match = FromCalls.matchOf({ url: c.url, method: c.method }, operationOf(c));
        if (match.parts && match.parts.query) {
            match.parts.query = exact ? match.parts.query.filter((q) => !BUSTER.test(q.name)) : [];
            if (match.parts.query.length === 0) delete match.parts.query;
        }
        return match;
    }
    const nameOf = (c) => FromCalls.nameOf({ url: c.url, method: c.method }, operationOf(c));

    /** Files among the answers go to the background first; the rules point at them. */
    async function keepFiles(rules, files) {
        const ids = new Map();
        for (const file of files) {
            const upload = 'call-' + Math.random().toString(36).slice(2);
            for (let at = 0; ; at += PIECE / 3 * 4) {
                const more = at + PIECE / 3 * 4 < file.base64.length;
                const answer = await ask({ type: 'putBody', upload, base64: file.base64.slice(at, at + PIECE / 3 * 4), more });
                if (!answer) return false;
                if (!more) { ids.set(file.id, answer.body); break; }
            }
        }
        const fix = (r) => { if (r && r.file && ids.has(r.file.id)) r.file = Object.assign({}, r.file, ids.get(r.file.id)); };
        for (const rule of rules) { fix(rule.response); ((rule.response && rule.response.variants) || []).forEach(fix); }
        return true;
    }

    /** Whole calls into mocks: { rules, skipped, signIn }, or null when one could not be kept. */
    async function mocksOf(list) {
        const made = FromCalls.rulesFromCalls(list.map(asCall), { matcher: global.SpliceTapMatcher });
        for (const rule of made.rules) {
            const q = rule.match.parts && rule.match.parts.query;
            if (!q) continue;
            rule.match.parts.query = q.filter((x) => !BUSTER.test(x.name));
            if (rule.match.parts.query.length === 0) delete rule.match.parts.query;
        }
        return (await keepFiles(made.rules, made.files)) ? made : null;
    }

    /**
     * world: { tabId(), until(), full(call) -> whole call, changed(), panel: { edit(rule, referenceBody), pause(match, phase), again(call), watch(call) } }
     * Without a `panel` (DevTools) those steps are asked of the side panel.
     */
    function createActions(world) {
        const inPanel = (what, detail) => (world.panel ? world.panel[what](detail) : ask({ type: 'askPanel', tabId: world.tabId(), ask: Object.assign({ do: what }, detail) }));

        async function now(rule, said) {
            const answer = await ask({ type: 'addNow', tabId: world.tabId(), rule, until: world.until() });
            if (!answer) return null;
            toast(said, { undo: () => ask({ type: 'undoNow', tabId: world.tabId(), id: answer.rule.id }).then(world.changed) });
            world.changed();
            return answer.rule;
        }
        const rule = (c, type, extra, exact) => Object.assign({ name: nameOf(c), type, match: matchOf(c, exact) }, extra);

        async function mock(brief) {
            const c = await world.full(brief);
            if (!c) { toast('This call is no longer kept. Reload the page to see it again.', { bad: true }); return null; }
            if (!c.done) { toast('This call has not finished yet.', { bad: true }); return null; }
            const made = await mocksOf([c]);
            if (!made) return null;
            if (made.rules.length === 0) { toast(made.skipped[0] ? made.skipped[0].reason : 'There is no answer to keep', { bad: true }); return null; }
            const [one] = made.rules;
            const said = asCall(c).noBody ? `Answers ${c.status} from now on. Its body was not kept, so it is empty.` : 'The page gets this same answer from now on.';
            return now(Object.assign({}, one, { id: undefined }), said);
        }

        async function mockAll(list) {
            const whole = (await Promise.all(list.map(world.full))).filter((c) => c && c.done);
            const made = await mocksOf(whole);
            if (!made || made.rules.length === 0) return;
            const answer = await ask({ type: 'addRules', rules: made.rules.map((r) => Object.assign(r, { id: undefined })) });
            if (!answer) return;
            const ids = answer.rules.map((r) => r.id);
            toast(`${global.Kit.plural(ids.length, 'rule')} made and on.${made.skipped.length ? ` ${made.skipped.length} left out.` : ''}`, { undo: () => ask({ type: 'removeRules', ids }).then(world.changed) });
            world.changed();
        }

        async function change(brief) {
            const c = await world.full(brief);
            inPanel('edit', { rule: rule(c || brief, 'mock', { enabled: true, response: { mode: 'patch', patch: {}, delay: 0 } }), referenceBody: c && typeof c.text === 'string' ? (c.real && c.real.text) || c.text : undefined });
        }
        async function editMock(brief) {
            const c = await world.full(brief);
            const made = c && c.done && await mocksOf([c]);
            if (made && made.rules[0]) inPanel('edit', { rule: Object.assign(made.rules[0], { id: undefined }), referenceBody: c.text });
        }

        async function fail(c, id, sent) {
            const f = Faults.find(id);
            const isWrite = !/^(?:GET|HEAD)$/i.test(c.method);
            if (sent === 'lost' && isWrite && !await confirm('Send it and lose the answer?', `The ${c.method} really reaches ${global.Kit.hostOf(c.url)}. Only its answer is thrown away.`, 'Send and lose it')) return;
            await now(rule(c, 'mock', { response: Object.assign({ delay: 0 }, Faults.makeResponse(id, { sent })) }), `${f.label}, for ${global.Kit.pathOf(c.url).split('?')[0]}. A good screen: ${f.good}`);
        }
        const slow = (c, ms) => now(rule(c, 'delay', { delayMs: ms, then: 'continue' }), `Waits ${ms / 1000} s from now on.`);

        async function elsewhere(c) {
            const to = await global.Kit.prompt('Send it elsewhere', 'Address of your server', 'http://localhost:3000', { yes: 'Send there', hint: 'SpliceTap calls this server itself; the page gets its answer.' });
            if (to) await now(((r) => Object.assign(r, { match: Object.assign(r.match, { pageDomains: [new URL(world.pageUrl()).hostname] }) }))(rule(c, 'redirect', { redirect: { destination: to.trim().replace(/\/+$/, ''), via: 'splicetap' } })), `Goes to ${to.trim()} from now on.`);
        }

        const curl = async (brief) => {
            const c = (await world.full(brief)) || brief;
            const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
            const secret = Object.keys(c.headers || {}).some((n) => FromCalls.SIGN_IN.test(n));
            let withThem = false;
            if (secret) {
                const picked = await dialog({ title: 'Copy as cURL', body: h('p', {}, 'This call carries sign-in headers. Anyone with them can act as you until they end.'), buttons: [{ text: 'Cancel', value: null }, { text: 'Copy with them', value: 'with' }, { text: 'Copy without them', value: 'without', primary: true }] });
                if (!picked) return;
                withThem = picked === 'with';
            }
            const lines = [`curl ${q(c.url)}`, `-X ${c.method}`];
            for (const [name, value] of Object.entries(c.headers || {})) if (!FromCalls.SIGN_IN.test(name) || withThem) lines.push(`-H ${q(`${name}: ${value}`)}`);
            if (typeof c.body === 'string' && c.body !== '') lines.push(`--data-raw ${q(c.body)}`);
            copy(lines.join(' \\\n  '), 'Copied as cURL');
        };

        /** What the menu on a row offers. */
        function items(c) {
            const plain = c.kind === 'fetch' || c.kind === 'xhr';
            if (!plain) return [{ text: 'Copy address', run: () => copy(c.url, 'Address copied') }, c.kind !== 'beacon' && { text: 'Why was this not changed?', run: () => why(c) }];
            const graphql = !!(c.graphql && c.graphql.length);
            const broke = Faults.FAULTS.filter((f) => f.group !== 'Slow' && (!f.graphql || graphql));
            return [
                { text: 'Same answer from now on', run: () => mock(c) },
                { text: 'Edit that answer', run: () => editMock(c) },
                { text: 'Change the real answer', run: () => change(c) },
                { text: 'Block it', run: () => now(rule(c, 'block'), 'Blocked from now on.') },
                { text: 'Send it elsewhere', run: () => elsewhere(c) },
                { group: 'Slow', text: 'Slower by 2 seconds', run: () => slow(c, 2000) },
                { group: 'Slow', text: 'Slower by 8 seconds', run: () => slow(c, 8000) },
                { group: 'Slow', text: 'Trickles in', run: () => fail(c, 'trickle') },
                { group: 'Pause', text: 'Pause the request', run: () => inPanel('pause', { match: matchOf(c), phase: 'request' }) },
                { group: 'Pause', text: 'Pause its answer', run: () => inPanel('pause', { match: matchOf(c), phase: 'answer' }) },
                { group: 'This call', text: 'Send again', run: () => inPanel('again', { call: c }) },
                { group: 'This call', text: 'Watch it', run: () => inPanel('watch', { call: { url: c.url, method: c.method, graphql: c.graphql, body: c.body } }) },
                { group: 'This call', text: 'Copy as cURL', run: () => curl(c) },
                { group: 'This call', text: 'Copy address', run: () => copy(c.url, 'Address copied') },
                { group: 'This call', text: c.rule ? 'What changed this?' : 'Why was this not changed?', run: () => why(c) },
                ...broke.map((f) => ({ group: `Break it: ${f.group.toLowerCase()}`, text: f.label, title: `A good screen: ${f.good}`, run: () => fail(c, f.id) })),
                { group: 'Break it: lost', text: 'The server gets it, the answer is lost', run: () => fail(c, 'offline', 'lost') }
            ];
        }

        /** Feature 3. */
        async function why(brief) {
            const c = (await world.full(brief)) || brief;
            const answer = await ask({ type: 'explainCall', tabId: world.tabId(), pageUrl: world.pageUrl && world.pageUrl(), call: { method: c.method, url: c.url, headers: c.headers, body: c.body, kind: c.kind, rule: c.rule, left: c.left } });
            if (!answer) return;
            const rows = answer.closest.map((r) => h('li', { class: 'card stack' },
                h('div', { class: 'bar' }, h('strong', {}, r.name), h('span', { class: 'hint' }, `${r.met} of ${r.of} conditions met`)),
                h('p', { class: r.applied ? 'ok' : '' }, r.why),
                h('div', { class: 'bar' },
                    r.fix && h('button', { type: 'button', class: 'btn primary', onclick: async (e) => {
                        const d = e.currentTarget.closest('dialog');
                        const done = await ask({ type: 'fixRule', tabId: world.tabId(), ruleId: r.ruleId, fix: r.fix });
                        if (!done) return;
                        d.close();
                        toast(r.fix.kind === 'reload' ? 'Reloading the page' : 'Changed. The next call like this will match.');
                        world.changed();
                    } }, r.fix.text),
                    h('button', { type: 'button', class: 'btn', onclick: (e) => { e.currentTarget.closest('dialog').close(); inPanel('edit', { ruleId: r.ruleId }); } }, 'Open the rule'))));
            await dialog({
                title: brief.rule ? 'What changed this call' : 'Why wasn\'t this changed?',
                body: h('div', { class: 'stack' }, h('p', { class: 'mono' }, `${c.method} ${global.Kit.pathOf(c.url)}`), h('p', {}, answer.message),
                    rows.length > 0 && h('h3', {}, 'The closest rules'), h('ul', { class: 'plain stack' }, rows), h('p', { class: 'hint' }, answer.general))
            });
        }

        async function toScenario(list) {
            const name = await global.Kit.prompt('Save as a scenario', 'Name', '', { hint: 'These calls become rules that are on only while this scenario is.' });
            if (!name) return;
            const made = await mocksOf((await Promise.all(list.map(world.full))).filter((c) => c && c.done));
            if (!made || made.rules.length === 0) return;
            const added = await ask({ type: 'addRules', rules: made.rules.map((r) => Object.assign(r, { id: undefined, enabled: false })) });
            const answer = added && await ask({ type: 'saveScenario', scenario: { name, rules: added.rules.map((r) => r.id), answers: {}, environment: '' } });
            if (!answer) return;
            await send({ type: 'useScenario', id: answer.scenario.id, tabId: world.tabId() });
            toast(`"${name}" is on in this tab.`);
            world.changed();
        }

        return { items, mock, mockAll, toScenario, why, curl, now, matchOf, nameOf, mocksOf };
    }

    global.SpliceTapActions = { createActions, matchOf, nameOf, mocksOf, keepFiles, asCall };
})(window);
