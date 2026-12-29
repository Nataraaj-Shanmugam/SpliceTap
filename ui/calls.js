/**
 * SpliceTap: the list of calls (feature 2) and one call opened, before and
 * after. Used by the side panel; DevTools has its own table and opens calls
 * with the same view.
 */
(function (global) {
    'use strict';

    const { h, put, menu, windowed, size, time, hostOf, pathOf, copy } = global.Kit;
    const ROW = 46;
    const DIFF_LINES = 1200;

    const looksJson = (text) => /^\s*[[{]/.test(text || '');
    /** For reading: JSON laid out, by its text so that long numbers stay. */
    const pretty = (text) => (looksJson(text) && text.length < 500000 && global.SpliceTapJsonText && !global.SpliceTapJsonText.mistake(text) ? global.SpliceTapJsonText.format(text) : text);

    /** Two texts, line by line: [[' ' | '-' | '+', line]]. */
    function diff(a, b) {
        const x = a.split('\n');
        const y = b.split('\n');
        let from = 0;
        while (from < x.length && from < y.length && x[from] === y[from]) from++;
        let endX = x.length;
        let endY = y.length;
        while (endX > from && endY > from && x[endX - 1] === y[endY - 1]) { endX--; endY--; }
        const out = x.slice(0, from).map((l) => [' ', l]);
        const mx = x.slice(from, endX);
        const my = y.slice(from, endY);
        if (mx.length > DIFF_LINES || my.length > DIFF_LINES) out.push(...mx.map((l) => ['-', l]), ...my.map((l) => ['+', l]));
        else {
            const w = my.length + 1;
            const table = new Uint16Array((mx.length + 1) * w);
            for (let i = mx.length - 1; i >= 0; i--) for (let j = my.length - 1; j >= 0; j--) table[i * w + j] = mx[i] === my[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
            let i = 0;
            let j = 0;
            while (i < mx.length || j < my.length) {
                if (i < mx.length && j < my.length && mx[i] === my[j]) { out.push([' ', mx[i]]); i++; j++; }
                else if (i < mx.length && (j >= my.length || table[(i + 1) * w + j] >= table[i * w + j + 1])) out.push(['-', mx[i++]]);
                else out.push(['+', my[j++]]);
            }
        }
        out.push(...x.slice(endX).map((l) => [' ', l]));
        return out;
    }

    /** A diff as a block; far from a difference, lines are folded away. */
    function diffView(a, b) {
        const lines = diff(a, b);
        const near = new Uint8Array(lines.length);
        lines.forEach(([kind], i) => { if (kind !== ' ') for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 3); k++) near[k] = 1; });
        const pre = h('pre', { class: 'code', tabindex: '0' });
        let hidden = 0;
        const fold = () => { if (hidden > 0) pre.append(h('span', { class: 'hint' }, `  … ${hidden} the same\n`)); hidden = 0; };
        lines.forEach(([kind, line], i) => {
            if (!near[i]) { hidden++; return; }
            fold();
            pre.append(kind === ' ' ? `  ${line}\n` : h('mark', { class: kind === '-' ? 'gone' : '' }, `${kind} ${line}`), kind === ' ' ? '' : '\n');
        });
        fold();
        return pre;
    }

    const headerText = (headers) => Object.entries(headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    /** One text, or two with what differs between them. */
    function part(title, now, before, what) {
        const body = [];
        if (before !== undefined && before !== null && before !== now) body.push(h('p', { class: 'hint' }, `− ${what[0]}   + ${what[1]}`), diffView(pretty(before), pretty(now === undefined || now === null ? '' : now)));
        else body.push(now ? h('pre', { class: 'code', tabindex: '0' }, pretty(now).slice(0, 300000)) : h('p', { class: 'hint' }, 'Empty'));
        return h('section', { class: 'stack' }, h('div', { class: 'bar' }, h('h3', {}, title), now && h('button', { type: 'button', class: 'btn quiet push', onclick: () => copy(now, 'Copied') }, 'Copy')), body);
    }

    /** One whole call. */
    function callView(c) {
        const out = h('div', { class: 'stack' });
        const by = c.rule ? (c.rule.by === 'recording' ? 'a recording' : c.rule.by === 'shaky' ? 'shaky network' : `"${c.rule.name}"${c.rule.answer ? `, answer "${c.rule.answer}"` : ''}`) : null;
        out.append(h('p', { class: 'mono' }, `${c.method} ${c.url}`));
        const line = [c.failed ? c.failed : c.status ? `${c.status} ${c.statusText || ''}`.trim() : 'No answer yet', c.ms !== undefined && c.done ? `${c.ms} ms` : null, c.note].filter(Boolean).join(' · ');
        out.append(h('p', {}, line));
        if (by) out.append(h('p', { class: 'card' }, `Changed by ${by}${(c.with || []).length ? `, with ${c.with.map((w) => `"${w.name}"`).join(', ')}` : ''}. ${c.left === false ? 'It was not sent to the server.' : c.to ? `It went to ${c.to}.` : 'It was sent to the server.'}`));
        if (c.items || c.kind === 'socket' || c.kind === 'eventsource') {
            out.append(h('h3', {}, 'Messages'), h('ul', { class: 'plain', id: 'messages' }, (c.items || []).slice(-500).map(messageView)));
            return out;
        }
        const words = ['The real answer', 'What the page got'];
        const got = c.text !== undefined ? c.text : c.pieces ? c.pieces.map((p) => p.text).join('') : c.bytes ? null : undefined;
        if (c.done && !c.failed) {
            if (c.bytes) {
                const type = String((c.headers2 || {})['content-type'] || '').split(';')[0];
                out.append(h('section', { class: 'stack' }, h('h3', {}, 'Answer'), h('p', {}, `${type || 'Bytes'}, ${size(Math.floor(c.bytes.length * 3 / 4))}`),
                    /^image\/(?:png|jpe?g|gif|webp)$/.test(type) && c.bytes.length < 4000000 && h('img', { src: `data:${type};base64,${c.bytes}`, alt: 'The picture this call answered with', style: 'max-width:100%;max-height:240px;object-fit:contain' }),
                    h('div', {}, h('button', { type: 'button', class: 'btn', onclick: () => global.Kit.save((pathOf(c.url).split('?')[0].split('/').pop() || 'answer'), new Blob([Uint8Array.from(atob(c.bytes), (x) => x.charCodeAt(0))], { type })) }, 'Save as a file'))));
            } else if (c.more) out.append(h('h3', {}, 'Answer'), h('p', { class: 'hint' }, 'It is larger than what is kept here.'));
            else out.append(part('Answer', got, c.real && c.real.text, words));
            if (c.real && c.real.status !== undefined && c.real.status !== c.status) out.append(h('p', {}, `The server answered ${c.real.status}; the page got ${c.status}.`));
        } else if (c.real && c.real.text) out.append(part('The real answer', c.real.text));
        const sent = c.sent || {};
        if (sent.url && sent.url !== c.url) out.append(h('p', {}, 'Sent to '), h('p', { class: 'mono' }, sent.url));
        if (sent.method && sent.method !== c.method) out.append(h('p', {}, `Sent as ${sent.method}, not ${c.method}.`));
        if (c.body || sent.body || c.bodyNote) out.append(c.body || sent.body ? part('What was sent', sent.body !== undefined && sent.body !== null ? sent.body : c.body, sent.body !== undefined && sent.body !== null ? c.body : undefined, ['What the page asked', 'What was sent']) : h('p', { class: 'hint' }, `What was sent: ${c.bodyNote}`));
        out.append(h('details', {}, h('summary', {}, 'Headers'), h('div', { class: 'stack' },
            part('Asked', headerText(sent.headers || c.headers), sent.headers && !same(sent.headers, c.headers) ? headerText(c.headers) : undefined, ['What the page asked', 'What was sent']),
            c.headers2 && part('Answered', headerText(c.headers2), c.real && c.real.headers && !same(c.real.headers, c.headers2) ? headerText(c.real.headers) : undefined, words))));
        return out;
    }
    function messageView(m) {
        const way = m.open ? 'Opened' : m.close !== undefined || m.closed ? `Closed ${m.close || m.closed || ''}` : m.dir === 'out' ? 'Sent' : 'Came';
        return h('li', { style: 'border-bottom:1px solid var(--border);padding:4px 0' }, h('span', { class: 'hint' }, `${time(m.at)} ${way}${m.event && m.event !== 'message' ? ` ${m.event}` : ''}${m.note ? `, ${m.note}` : ''} `), m.data !== undefined && h('span', { class: 'mono' }, typeof m.data === 'string' ? m.data.slice(0, 5000) : 'Bytes'));
    }

    /**
     * The list. options: { feed, actions, onOpen(call) }.
     * Returns { el, draw(), ticked() }.
     */
    function createList(options) {
        const { feed, actions } = options;
        let only = 'all';
        let text = '';
        let bodies = null; // ids whose bodies hold the text
        let open = new Set(); // groups shown whole
        let rows = [];
        const ticked = new Set();
        const search = h('input', { type: 'search', placeholder: 'Address, method, status or text in it', 'aria-label': 'Search the calls', style: 'flex:1;min-width:120px' });
        const pick = (id, label) => h('button', { type: 'button', class: 'btn', 'aria-pressed': String(only === id), id: 'show-' + id, onclick: () => { only = id; draw(); } }, label);
        const bar = h('div', { class: 'bar' });
        const many = h('div', { class: 'bar card', hidden: true });
        const said = h('p', { class: 'hint', role: 'status' });
        const scroller = h('div', { class: 'call-list', role: 'list', 'aria-label': 'Calls', tabindex: '-1' });
        const el = h('div', { class: 'stack calls' }, search, bar, many, said, scroller);
        const view = windowed(scroller, { height: ROW, render, key: (i) => (rows[i].inside ? rows[i].c.id : rows[i].group) });

        const key = (c) => `${c.method} ${c.url} ${c.graphql && c.graphql[0] ? c.graphql[0].name : ''}`;
        const passes = (c) => {
            if (only === 'changed' && !c.changed) return false;
            if (!text) return true;
            const t = text.toLowerCase();
            const n = c.graphql && c.graphql[0] && c.graphql[0].name;
            return c.url.toLowerCase().includes(t) || c.method.toLowerCase() === t || String(c.status || '') === t || (n && n.toLowerCase().includes(t)) || (c.rule && c.rule.name && c.rule.name.toLowerCase().includes(t)) || (bodies !== null && bodies.has(c.id));
        };

        function render(i) {
            const { c, n, group, inside } = rows[i];
            const op = c.graphql && c.graphql[0] && c.graphql[0].name;
            const url = pathOf(c.url);
            const state = c.held ? 'Held' : !c.done && c.kind !== 'socket' && c.kind !== 'eventsource' ? 'Waiting' : c.failed ? 'Failed' : c.kind === 'socket' || c.kind === 'eventsource' ? `${c.messages || 0} messages` : String(c.status);
            const bad = c.failed || c.status >= 400;
            const by = c.rule ? (c.rule.by === 'recording' ? 'Recording' : c.rule.by === 'shaky' ? 'Shaky network' : c.rule.name) : '';
            const plain = c.kind === 'fetch' || c.kind === 'xhr';
            const label = `${c.method} ${op || url}, ${state}${by ? `, changed by ${by}` : ''}${n > 1 ? `, ${n} times` : ''}`;
            return h('div', { role: 'listitem', class: `call${inside ? ' inside' : ''}${c.changed ? ' changed' : ''}` },
                plain ? h('input', { type: 'checkbox', 'data-part': 'tick', 'aria-label': `Pick ${label}`, checked: ticked.has(c.id), onchange: (e) => { if (e.target.checked) ticked.add(c.id); else ticked.delete(c.id); drawMany(); } }) : h('span', { style: 'width:16px' }),
                h('button', { type: 'button', class: 'call-main', 'data-part': 'main', title: c.url, onclick: () => options.onOpen(c) },
                    h('span', { class: 'call-line' }, h('b', { class: 'mono' }, c.kind === 'socket' ? 'WS' : c.kind === 'eventsource' ? 'SSE' : c.method), ' ', h('span', { class: 'call-path' }, op || url), h('span', { class: 'sr' }, ', ')),
                    h('span', { class: 'call-line hint' }, h('span', { class: bad ? 'bad-text' : '' }, state), c.done && c.ms !== undefined ? ` · ${c.ms} ms` : '', ` · ${hostOf(c.url)}`, by && h('span', { class: 'by' }, ' · ', h('span', { class: 'sr' }, 'changed by '), by))),
                n > 1 && h('button', { type: 'button', class: 'btn quiet', 'data-part': 'group', 'aria-expanded': String(open.has(group)), 'aria-label': `×${n} calls like this: ${open.has(group) ? 'fold' : 'show each'}`, onclick: () => { if (open.has(group)) open.delete(group); else open.add(group); draw(); } }, `×${n}`),
                plain && h('button', { type: 'button', class: 'btn', 'data-part': 'mock', 'aria-label': `Mock ${op || url}: the same answer from now on`, title: 'The same answer from now on', onclick: () => actions.mock(c) }, 'Mock'),
                Object.assign(menu('⋯', () => actions.items(c), { name: `More for ${op || url}`, class: 'btn quiet more' })));
        }

        function drawMany() {
            const list = pickedCalls();
            many.hidden = list.length === 0;
            if (list.length > 0) put(many, h('span', {}, `${list.length} picked`), h('button', { type: 'button', class: 'btn', onclick: async () => { await actions.mockAll(list); clearTicks(); } }, 'Mock all'), h('button', { type: 'button', class: 'btn', onclick: async () => { await actions.toScenario(list); clearTicks(); } }, 'Save as a scenario'), h('button', { type: 'button', class: 'btn quiet', onclick: clearTicks }, 'Clear'));
        }
        const pickedCalls = () => feed.list().filter((c) => ticked.has(c.id));
        function clearTicks() { ticked.clear(); drawMany(); view.draw(); }

        function draw() {
            const all = feed.list();
            for (const id of ticked) if (!feed.calls.has(id)) ticked.delete(id);
            const shown = all.filter(passes).reverse(); // newest first
            const groups = new Map();
            for (const c of shown) { const k = key(c) + (c.changed ? '*' : ''); const g = groups.get(k); if (g) g.push(c); else groups.set(k, [c]); }
            rows = [];
            for (const [group, list] of groups) {
                rows.push({ c: list[0], n: list.length, group });
                if (open.has(group)) for (const c of list.slice(1)) rows.push({ c, n: 1, group, inside: true });
            }
            const changed = all.filter((c) => c.changed).length;
            const had = document.activeElement && document.activeElement.id;
            put(bar, pick('all', `All calls (${all.length})`), pick('changed', `Changed by SpliceTap (${changed})`), h('button', { type: 'button', class: 'btn quiet push', onclick: () => { feed.clear(); clearTicks(); } }, 'Clear'));
            if (had === 'show-all' || had === 'show-changed') document.getElementById(had).focus();
            said.textContent = !feed.connected ? '' : all.length === 0 ? 'No calls yet. Use the page, or reload it to see the calls it makes at the start.' : rows.length === 0 ? 'No call matches.' : !feed.early && all.length < 1000 ? 'Calls made before this was open are missing. Reload the page to see them.' : all.length >= 1000 ? 'The newest 1,000 calls.' : '';
            view.set(rows.length);
            drawMany();
        }
        let searchTimer = null;
        search.addEventListener('input', () => {
            text = search.value.trim();
            bodies = null;
            draw();
            clearTimeout(searchTimer);
            if (text.length > 1) searchTimer = setTimeout(async () => { const t = text; const ids = await feed.search(t); if (t === text) { bodies = ids; draw(); } }, 250);
        });
        return { el, draw, view };
    }

    global.SpliceTapCalls = { createList, callView, messageView, diff, pretty };
})(window);
