/**
 * SpliceTap Rule Editor: everything a rule can say since 0.2.0 (UMD).
 *
 * src/rule-editor.js is the form; this file adds its newer parts to it:
 *
 *   exactly which calls (6)       host, path, query, exceptions, headers, GraphQL
 *   working together (7), how long (8), always on and notes (19)
 *   named answers and their order (9), values that fill themselves in (10)
 *   changes to the real answer or request (11), GraphQL answers (12)
 *   ways to fail (13), streams and sockets (15), files (16), your server (30)
 *   the body box: line numbers, format, mistakes in plain words, tree (5)
 *
 * install(ed) puts them in place and returns { fill, apply, fillAnswer,
 * readAnswer, visibility, capture, restore, hold, ... }, which the form calls. A
 * rule that uses none of it is stored exactly as it was before.
 */
(function (global) {
    'use strict';

    const Faults = () => global.SpliceTapFaults;
    const Json = () => global.SpliceTapJsonText;
    const Patch = () => global.SpliceTapPatch;
    const Words = () => global.SpliceTapDescribe;
    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
    const PIECE = 3 * 1024 * 1024; // a file goes to the background in pieces; a multiple of 3 joins as base64
    const PLAIN_MODE = 1024 * 1024; // a longer body gets a plain box
    const ANSWERS_MAX = 20;

    // The fields of a response that belong to these parts.
    const EXTRAS = ['ops', 'replace', 'codeSees', 'fault', 'sent', 'file', 'stream', 'graphql', 'seed', 'ready'];

    const INSERTS = [
        ['From the call', [['{{request.query.page}}', 'a query value'], ['{{request.body.user.id}}', 'a value of what was sent'], ['{{request.header.X-Env}}', 'a header'], ['{{request.path}}', 'its path'], ['{{request.method}}', 'its method']]],
        ['Dates', [['{{date:+30d}}', 'in 30 days'], ['{{date:-1d DD MMM YYYY}}', 'yesterday, laid out'], ['{{timestamp}}', 'now, ISO'], ['{{timestamp_ms}}', 'now, milliseconds']]],
        ['Numbers and ids', [['{{guid}}', 'a new id'], ['{{randomInt:1000}}', 'up to 1000'], ['{{counter}}', '1, 2, 3 for each call'], ['{{amount}}', 'an amount']]],
        ['People', [['{{in.name}}', 'an Indian name'], ['{{in.phone}}', 'an Indian phone'], ['{{in.address}}', 'an Indian address'], ['{{us.name}}', 'a US name'], ['{{us.phone}}', 'a US phone']]],
        ['Rows', [['{{#repeat 20}}{"id": {{index}}}{{/repeat}}', '20 rows']]],
        ['Environment', [['{{env.host}}', 'a value you named']]]
    ];

    const STYLES = `
        .tm-rows { display: flex; flex-direction: column; gap: 6px; }
        .tm-rrow { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
        .tm-rrow > input, .tm-rrow > select { flex: 1 1 90px; min-width: 0; width: auto; }
        .tm-rrow > .tm-check { flex: 0 0 auto; }
        .tm-rrow > .tm-narrow { flex: 0 1 110px; }
        .tm-rrow > button { flex: 0 0 auto; }
        .tm-readback { font-size: 0.8125em; line-height: 1.45; padding: 8px 10px; border-radius: 6px; background: rgba(47, 125, 250, 0.1); overflow-wrap: anywhere; }
        .tm-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
        .tm-bar button, .tm-bar select { width: auto; }
        /* So that a simple answer fits a small window without scrolling (feature 5). */
        .tm-legend { text-align: right; margin-bottom: -18px; pointer-events: none; }
        .tm-enabled-field { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 0 10px; margin-bottom: 2px; }
        .tm-enabled-field .tm-hint { padding-left: 0; }
        .tm-answers { display: flex; flex-wrap: wrap; gap: 6px; }
        .tm-answers [role="tab"] { border: 1px solid rgba(148, 163, 184, 0.6); background: transparent; color: inherit; border-radius: 14px; padding: 4px 12px; font: inherit; font-size: 0.8125em; cursor: pointer; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .tm-answers [role="tab"][aria-selected="true"] { background: #1e63f5; border-color: #1e63f5; color: #fff; }
        .tm-answers [role="tab"]:focus-visible { outline: 2px solid #2f7dfa; outline-offset: 2px; }
        .tm-codebox { position: relative; display: flex; border: 1px solid rgba(148, 163, 184, 0.6); border-radius: 6px; overflow: hidden; }
        .tm-codebox textarea { flex: 1; border: 0 !important; border-radius: 0 !important; white-space: pre; overflow: auto; line-height: 1.45 !important; font-family: ui-monospace, Consolas, Menlo, monospace; }
        .tm-lines { flex: 0 0 auto; min-width: 2.6em; padding: 8px 6px; text-align: right; overflow: hidden; user-select: none; color: #8391a8; background: rgba(148, 163, 184, 0.09); font-family: ui-monospace, Consolas, Menlo, monospace; white-space: pre; line-height: 1.45; font-size: 0.8125em; }
        .tm-light .tm-lines { color: #5d6a80; }
        .tm-codebox.tm-plain .tm-lines { display: none; }
        .tm-tree { max-height: 260px; overflow: auto; border: 1px solid rgba(148, 163, 184, 0.3); border-radius: 6px; padding: 4px; }
        .tm-tree button { display: block; width: 100%; text-align: left; border: 0; background: transparent; color: inherit; font: 0.8125em/1.5 ui-monospace, Consolas, Menlo, monospace; padding: 1px 6px; cursor: pointer; border-radius: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .tm-tree button:hover, .tm-tree button:focus-visible { background: rgba(47, 125, 250, 0.16); outline: none; }
        .tm-tree button:focus-visible { outline: 2px solid #2f7dfa; outline-offset: -2px; }
        .tm-preview { max-height: 260px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 0.8125em/1.45 ui-monospace, Consolas, Menlo, monospace; border: 1px solid rgba(148, 163, 184, 0.3); border-radius: 6px; padding: 8px; }
        details.tm-more { margin-bottom: 14px; }
        details.tm-more > summary { cursor: pointer; padding: 6px 0; font-weight: 600; font-size: 0.875em; }
        details.tm-more > summary:focus-visible { outline: 2px solid #2f7dfa; outline-offset: 2px; }
        .tm-gone { display: none !important; }
        .tm-foot { flex-wrap: wrap; }
        .tm-foot-left { display: flex; flex-wrap: wrap; gap: 6px; margin-right: auto; }
        @media (max-width: 420px) { .tm-row { flex-wrap: wrap; } .tm-row > .tm-field { flex: 1 1 100% !important; } }
    `;

    // Which field a message of src/rule-schema.js is about; "_2" is its second line.
    const FIELDS = [
        [/cannot combine a URL pattern/, 'tmUrl'], [/^Match: query condition #(\d+)/, 'tmQuery'], [/^Match: .*(query)/i, 'tmQuery_1'], [/^Match: .*path/i, 'tmPath'], [/^Match( must|:)/, 'tmHost'],
        [/^HTTP methods/, 'tmM_GET'], [/^Exception #(\d+)/, 'tmNot'], [/^Exceptions/, 'tmNot_1'], [/^Header condition #(\d+)/, 'tmHeaderRule'], [/^Header conditions/, 'tmHeaderRule_1'],
        [/^GraphQL variable #(\d+)/, 'tmVariable'], [/^The GraphQL type/, 'tmGraphqlType'], [/^The GraphQL persisted/, 'tmGraphqlHash'],
        [/^"Also use the next rule"|^"then"/, 'tmThen'], [/^"until" a time/, 'tmUntilMinutes'], [/^"until"|^"Next use only"/, 'tmUntil'], [/^"notes"/, 'tmNotes'],
        [/^Change #(\d+)/, 'tmOps'], [/^Changes to the answer/, 'tmOps_1'], [/^(?:Replacement|Find and replace) #(\d+)/, 'tmReplace'], [/^Find and replace in the address/, 'tmSwap_1'], [/^Find and replace/, 'tmReplace_1'],
        [/^Trickling/, 'tmTrickle'], [/^The failure/, 'tmFault'], [/^"Did the server/, 'tmSent'], [/^The file/, 'tmFile'], [/^A GraphQL answer/, 'tmGqlData'],
        [/^The stream needs/, 'tmPieces_1'], [/^The stream can repeat/, 'tmPiecesRepeat'], [/^Message #(\d+)/, 'tmPieces'],
        [/^Answers in order|^A rule cannot count calls twice/, 'tmOrder'], [/^Step #(\d+)/, 'tmSteps'], [/^Answer #/, 'tmAnswerName'],
        [/^The connection's script|^The script/, 'tmSocketItems_1'], [/^Line #(\d+)/, 'tmSocketItems'], [/^Say what happens to the messages/, 'tmSocketDrop'],
        [/^Your server must|^Calls sent through/, 'tmRedirect'], [/^"stripPath"/, 'tmStripPath'], [/^"addPath"/, 'tmAddPath'], [/^Request body \(code\)/, 'tmReqCode']
    ];
    function fieldFor(message) {
        // `Answer "Then": ...` is about the answer on screen, when that is the one.
        const text = String(message || '').replace(/^Answer "[^"]*": /, '');
        for (const [pattern, id] of FIELDS) {
            const m = pattern.exec(text);
            if (m) return /^\d+$/.test(m[1] || '') ? `${id}_${m[1]}` : id;
        }
        return null;
    }

    function install(ed) {
        const { $, root } = ed;
        const el = (tag, attrs, ...children) => {
            const node = document.createElement(tag);
            for (const [key, value] of Object.entries(attrs || {})) {
                if (value === undefined || value === null || value === false) continue;
                if (key === 'text') node.textContent = value;
                else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
                else if (key === 'value') node.value = value;
                else node.setAttribute(key, value === true ? '' : value);
            }
            node.append(...children.filter((c) => c !== null && c !== undefined));
            return node;
        };
        const button = (text, onclick, attrs) => el('button', Object.assign({ type: 'button', class: 'tm-btn tm-btn-secondary', text, onclick }, attrs));
        const options = (list) => list.map(([value, text]) => el('option', { value, text }));
        const changed = () => { ed.markDirty(); refresh(); };
        const style = document.createElement('style');
        style.textContent = STYLES;
        root.appendChild(style);

        /** A labelled field like the form's own. */
        function field(id, label, control, hint, types) {
            const box = el('div', { class: 'tm-field', id: id + 'Box' });
            if (types) box.dataset.types = types;
            if (control.tagName === 'DIV') {
                box.setAttribute('role', 'group');
                box.setAttribute('aria-labelledby', id + 'Label');
                box.append(el('span', { class: 'tm-glabel', id: id + 'Label', text: label }), control);
            } else {
                control.id = id;
                box.append(el('label', { for: id, text: label }), control);
            }
            if (hint) {
                box.append(el('span', { class: 'tm-hint', id: id + 'Hint', text: hint }));
                if (control.tagName !== 'DIV') control.setAttribute('aria-describedby', id + 'Hint');
            }
            return box;
        }
        const tick = (id, label, hint, types) => {
            const input = el('input', { type: 'checkbox', id });
            const box = el('div', { class: 'tm-field', id: id + 'Box' }, el('label', { class: 'tm-check' }, input, ' ' + label));
            if (types) box.dataset.types = types;
            if (hint) {
                box.append(el('span', { class: 'tm-hint', id: id + 'Hint', text: hint }));
                input.setAttribute('aria-describedby', id + 'Hint');
            }
            return box;
        };

        /**
         * A list of small records, one line each.
         * columns: { key, label, type: 'text' | 'number' | 'select' | 'check' | 'json', options, placeholder, narrow, when(row) }
         */
        const lists = {};
        function rows(id, noun, columns, max, every) {
            const list = el('div', { class: 'tm-rows' });
            const box = el('div', {}, list);
            const extra = new WeakMap(); // fields of a record this form does not show
            const cell = (row, key) => row.querySelector(`[data-key="${key}"]`);
            function number() {
                Array.from(list.children).forEach((row, i) => {
                    for (const c of columns) cell(row, c.key).setAttribute('aria-label', `${noun} ${i + 1}: ${c.label}`);
                    row.querySelector('input, select').id = `${id}_${i + 1}`;
                    row.lastChild.setAttribute('aria-label', `Remove ${noun.toLowerCase()} ${i + 1}`);
                });
                adder.disabled = list.children.length >= max;
            }
            function show(row) {
                const now = {};
                for (const c of columns) now[c.key] = cell(row, c.key).value;
                for (const c of columns) if (c.when) (c.type === 'check' ? cell(row, c.key).parentNode : cell(row, c.key)).classList.toggle('tm-gone', !c.when(now));
            }
            function add(record, focus) {
                const row = el('div', { class: 'tm-rrow' });
                const rest = Object.assign({}, record);
                for (const c of columns) {
                    const value = record ? record[c.key] : undefined;
                    delete rest[c.key];
                    let input;
                    if (c.type === 'select') {
                        input = el('select', { 'data-key': c.key, class: c.narrow && 'tm-narrow' }, ...options(typeof c.options === 'function' ? c.options() : c.options));
                        if (value !== undefined) input.value = value;
                    } else if (c.type === 'check') {
                        input = el('input', { type: 'checkbox', 'data-key': c.key });
                        input.checked = value === true;
                        row.append(el('label', { class: 'tm-check' }, input, ' ' + c.label));
                        continue;
                    } else {
                        input = el('input', { type: c.type === 'number' ? 'number' : 'text', 'data-key': c.key, placeholder: c.placeholder || c.label, class: c.narrow && 'tm-narrow', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', dir: 'ltr' });
                        input.value = value === undefined || value === null ? (c.type === 'json' && value === null ? 'null' : '') : c.type === 'json' ? JSON.stringify(value) : value;
                    }
                    row.append(input);
                }
                row.append(button('Remove', () => {
                    const at = Array.from(list.children).indexOf(row);
                    row.remove();
                    number();
                    changed();
                    const next = list.children[Math.min(at, list.children.length - 1)];
                    (next ? next.querySelector('input, select') : adder).focus();
                }));
                row.addEventListener('change', () => show(row));
                extra.set(row, rest);
                list.append(row);
                show(row);
                number();
                if (focus) row.querySelector('input, select').focus();
                return row;
            }
            const adder = button(`Add ${noun.toLowerCase()}`, () => { add(null, true); changed(); });
            adder.id = id + 'Add';
            box.append(el('div', { class: 'tm-bar' }, adder));
            const api = {
                box, add,
                set(records) { list.replaceChildren(); (records || []).forEach((r) => add(r)); number(); },
                /** The records; a line with nothing typed in it is left out. */
                get() {
                    const out = [];
                    Array.from(list.children).forEach((row) => {
                        const record = {};
                        let typed = false;
                        for (const c of columns) {
                            const input = cell(row, c.key);
                            const gone = (c.type === 'check' ? input.parentNode : input).classList.contains('tm-gone');
                            if (gone) continue;
                            if (c.type === 'check') { if (input.checked) { record[c.key] = true; typed = true; } continue; }
                            const raw = input.value;
                            if (c.type !== 'select' && raw !== '') typed = true;
                            if (c.type === 'number') { if (raw !== '') record[c.key] = Number(raw); }
                            else if (c.type === 'json') { if (raw !== '') try { record[c.key] = JSON.parse(raw); } catch (e) { record[c.key] = raw; } }
                            else if (raw !== '' || c.keep) record[c.key] = raw;
                        }
                        if (typed || every) out.push(Object.assign({}, extra.get(row), record));
                    });
                    return out;
                }
            };
            lists[id] = api;
            return api;
        }

        // --- 5: "More conditions (2 set)" --------------------------------------------------

        const OPS = [['equals', 'is'], ['contains', 'contains'], ['starts', 'starts with'], ['wildcard', 'looks like (*)'], ['regex', 'matches regex']];
        const more = el('details', { class: 'tm-more', id: 'tmMore' }, el('summary', {}, 'More conditions ', el('span', { id: 'tmMoreCount' })));
        const wholeRow = (id) => { const c = $(id); return c && c.closest('.tm-field'); };
        const part = (id, label) => el('div', { class: 'tm-field', style: 'flex:1 1 200px' }, el('label', { for: id, text: label }),
            el('div', { class: 'tm-rrow' }, el('select', { id: id + 'Op', 'aria-label': `${label}: how`, class: 'tm-narrow' }, ...options(OPS)), el('input', { type: 'text', id, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', dir: 'ltr', placeholder: label === 'Host' ? 'api.shop.in' : '/orders' })));
        const exact = el('div', { class: 'tm-field', id: 'tmExactBox' }, el('div', { class: 'tm-row' }, part('tmHost', 'Host'), part('tmPath', 'Path')));
        const query = rows('tmQuery', 'Query condition', [
            { key: 'name', label: 'name', placeholder: 'page' }, { key: 'op', label: 'how', type: 'select', narrow: true, options: [['equals', 'is'], ['present', 'is there'], ['absent', 'is not there']] },
            { key: 'value', label: 'value', keep: true, when: (r) => r.op === 'equals' }
        ], 20);
        const METHOD_LIST = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
        const methods = el('div', { class: 'tm-checks' }, ...METHOD_LIST.map((m) => el('label', { class: 'tm-check' }, el('input', { type: 'checkbox', id: 'tmM_' + m, value: m, 'data-group': 'tmMethods' }), ' ' + m)));
        const nots = rows('tmNot', 'Exception', [{ key: 'url', label: 'address', placeholder: '*/orders/export*' }], 10);
        // Exceptions a file made of parts of the address: kept, and said.
        let fromFile = [];
        const otherNots = el('p', { class: 'tm-hint', id: 'tmOtherNots' });
        const sayNots = () => otherNots.replaceChildren(...(fromFile.length === 0 ? [] : [`And ${fromFile.length} from a file, by parts of the address: ${fromFile.map((n) => ['host', 'path'].map((k) => (n.parts && n.parts[k] ? n.parts[k].value : '')).join('') || 'by the query').join(', ').slice(0, 200)}. `, button('Take them out', () => { fromFile = []; sayNots(); changed(); })]));
        const headerRules = rows('tmHeaderRule', 'Header condition', [
            { key: 'name', label: 'header', placeholder: 'X-Env' }, { key: 'op', label: 'how', type: 'select', narrow: true, options: [['equals', 'is'], ['contains', 'contains'], ['present', 'is there'], ['absent', 'is not there']] },
            { key: 'value', label: 'value', keep: true, when: (r) => r.op === 'equals' || r.op === 'contains' }
        ], 20);
        const variables = rows('tmVariable', 'Variable', [
            { key: 'path', label: 'variable', placeholder: 'input.id' }, { key: 'operator', label: 'how', type: 'select', narrow: true, options: [['equals', 'is'], ['contains', 'contains']] }, { key: 'value', label: 'value', keep: true }
        ], 20);
        const graphqlMore = el('div', { class: 'tm-field', id: 'tmGraphqlMoreBox', 'data-types': 'mock block delay requestBody' },
            el('div', { class: 'tm-row' },
                field('tmGraphqlType', 'GraphQL type', el('select', {}, ...options([['', 'Any'], ['query', 'Query'], ['mutation', 'Mutation'], ['subscription', 'Subscription']]))),
                field('tmGraphqlHash', 'Persisted query (sha256)', el('input', { type: 'text', spellcheck: 'false', dir: 'ltr', autocomplete: 'off' }))),
            variables.box);

        const readback = el('p', { class: 'tm-readback', id: 'tmReadback' });
        const urlField = wholeRow('tmUrl');
        const urlRow = urlField.closest('.tm-row') || urlField;
        urlRow.after(readback);

        more.append(
            exact,
            field('tmQuery', 'Query', query.box, 'A name that appears more than once matches if any of its values does.'),
            field('tmMethods', 'Several methods', methods, 'Used instead of Method above when any is ticked.'),
            tick('tmExactCase', 'Upper and lower case count'),
            field('tmNot', 'But not these', el('div', {}, nots.box, otherNots), undefined),
            field('tmHeaderRule', 'Only when a request header', headerRules.box, undefined, 'mock block delay requestBody')
        );
        for (const id of ['tmGraphql']) more.append(wholeRow(id));
        more.append(graphqlMore);
        for (const id of ['tmMatchHeadersField', 'tmPayloadField', 'tmCallField', 'tmResourceTypes']) if ($(id)) more.append($(id));
        more.append(wholeRow('tmPageDomains'));

        // --- 7, 8, 19: together, how long, always, notes ------------------------------------------

        const works = el('details', { class: 'tm-more', id: 'tmWorks' }, el('summary', {}, 'How it works with the others ', el('span', { id: 'tmWorksCount' })));
        works.append(
            tick('tmThen', 'Also use the next rule that matches', 'So a call can be slowed or sent elsewhere here, and answered by a rule below.', 'delay redirect'),
            field('tmUntil', 'How long', el('select', {}, ...options([['', 'Until I turn it off'], ['next', 'Next use only'], ['reload', 'Until the page reloads'], ['tab', 'Until the tab closes'], ['time', 'For some minutes'], ['day', 'Until the end of today']])), 'Counted from when the rule is switched on.'),
            field('tmUntilMinutes', 'Minutes', el('input', { type: 'number', min: 1, max: 10080, value: 30 })),
            tick('tmAlways', 'Always on, whichever scenario is chosen'),
            wholeRow('tmGroup'),
            field('tmNotes', 'Notes', el('textarea', { rows: 2 }))
        );

        // --- 13: what should happen -------------------------------------------------------------------

        const faultSelect = el('select', { id: 'tmFault' });
        const faultHint = el('span', { class: 'tm-hint', id: 'tmFaultHint' });
        faultSelect.append(el('option', { value: '', text: 'Answer with what is below' }));
        const groups = new Map();
        for (const f of (Faults() && Faults().FAULTS) || []) {
            if (!groups.has(f.group)) { const g = el('optgroup', { label: f.group }); groups.set(f.group, g); faultSelect.append(g); }
            groups.get(f.group).append(el('option', { value: f.id, text: f.label }));
        }
        const faultBox = el('div', { class: 'tm-row', id: 'tmFaultRow', 'data-types': 'mock' },
            el('div', { class: 'tm-field' }, el('label', { for: 'tmFault', text: 'What should happen' }), faultSelect, faultHint),
            field('tmSent', 'Did the server get it?', el('select', {}, ...options([['', 'No, it is never sent'], ['lost', 'Yes, and its answer is lost']])), 'The second one tests whether pressing twice orders twice.'),
            field('tmTrickle', 'The body takes (ms)', el('input', { type: 'number', min: 1, max: 120000, value: 8000 })));
        const statusRow = $('tmStatusField').closest('.tm-row');
        statusRow.before(faultBox);

        // --- 9: named answers ---------------------------------------------------------------------------

        const state = { answers: [], current: 0, active: 0, fault: null, file: null };
        const tabs = el('div', { class: 'tm-answers', role: 'tablist', 'aria-label': 'Answers' });
        const answerName = el('input', { type: 'text', id: 'tmAnswerName', maxlength: 80 });
        const useThis = button('Use this answer', () => { state.active = state.current; drawAnswers(); changed(); }, { id: 'tmAnswerUse' });
        const removeAnswer = button('Delete this answer', () => {
            const gone = state.answers[state.current];
            state.answers.splice(state.current, 1);
            let said = `"${gone.name}" is deleted.`;
            if (state.active === state.current) { state.active = 0; said += ` "${state.answers[0].name}" is in use now.`; }
            else if (state.active > state.current) state.active--;
            state.current = Math.min(state.current, state.answers.length - 1);
            const left = lists.tmSteps.get().filter((s) => s.variant !== gone.id);
            drawAnswers();
            lists.tmSteps.set(left);
            ed.fillAnswer(state.answers[state.current]);
            say(said);
            changed();
        }, { id: 'tmAnswerRemove' });
        const answersSay = el('p', { class: 'tm-hint', role: 'status', id: 'tmAnswersSay' });
        const say = (text) => { answersSay.textContent = text; };
        const order = el('select', {}, ...options([['', 'The one I pick'], ['steps', 'In order']]));
        const steps = rows('tmSteps', 'Step', [
            { key: 'variant', label: 'answer', type: 'select', options: () => state.answers.map((a) => [a.id, a.name]) },
            { key: 'kind', label: 'until', type: 'select', narrow: true, options: [['', 'from then on'], ['calls', 'for calls'], ['time', 'for ms'], ['after', 'until a call to']] },
            { key: 'n', label: 'calls', type: 'number', narrow: true, when: (r) => r.kind === 'calls' }, { key: 'ms', label: 'milliseconds', type: 'number', narrow: true, when: (r) => r.kind === 'time' },
            { key: 'method', label: 'method', type: 'select', narrow: true, options: [['*', 'Any']].concat(METHOD_LIST.map((m) => [m, m])), when: (r) => r.kind === 'after' },
            { key: 'url', label: 'address', placeholder: '*/orders', when: (r) => r.kind === 'after' }
        ], 20, true);
        const stepsBox = el('div', { class: 'tm-field', id: 'tmStepsPart' },
            field('tmSteps', 'Steps', steps.box, 'Counted from when the page loads.'),
            field('tmStepsEnd', 'At the end', el('select', {}, ...options([['stay', 'Stay on the last one'], ['again', 'Start again'], ['real', 'The real server'], ['next', 'The next rule that matches']]))),
            tick('tmStepsKeep', 'Keep counting after a reload'));
        // Beside the answers when there are several; below the one there is, out of its way.
        const addButton = button('Add an answer', () => addAnswer(), { id: 'tmAnswerAdd' });
        const manyBar = el('div', { class: 'tm-bar', style: 'margin:8px 0 12px' }, tabs);
        const oneBar = el('div', { class: 'tm-bar', style: 'margin:0 0 12px', 'data-types': 'mock' }, addButton);
        const answersBox = el('div', { class: 'tm-field', id: 'tmAnswersBox', 'data-types': 'mock' },
            manyBar,
            el('div', { id: 'tmAnswersMore' },
                el('div', { class: 'tm-row' }, field('tmAnswerName', 'Name of this answer', answerName), el('div', { class: 'tm-field tm-bar' }, useThis, removeAnswer)),
                field('tmOrder', 'Which one?', order), stepsBox),
            answersSay);
        faultBox.before(answersBox);
        // Feature 5: the answer itself first, what is asked for less often after it.
        const headersField = $('tmResHeadersField');
        const sentField = faultBox.querySelector('#tmSentBox');
        sentField.dataset.types = 'mock';
        headersField.after(sentField, oneBar);

        // Feature 19: the content of an answer is shared by every scenario that uses the rule.
        const usedSay = el('span', { id: 'tmUsedSay' });
        const usedPick = el('select', { id: 'tmUsedPick', 'aria-label': 'Which scenario' });
        const usedBox = el('div', { class: 'tm-field tm-bar tm-gone', id: 'tmUsedBy' }, usedSay, usedPick, button('Save as a new answer for this scenario only', () => saveForScenario(), { id: 'tmForScenario' }));
        answersBox.prepend(usedBox);
        let lastWork = null;
        function usedBy(given) {
            if (given) lastWork = given;
            const work = lastWork;
            const id = ruleId;
            const all = ((work && work.scenarios) || []).filter((s) => id && ((s.rules || []).includes(id) || (s.answers && s.answers[id] !== undefined)));
            scenarios = all;
            usedBox.classList.toggle('tm-gone', all.length === 0);
            if (all.length === 0) return;
            usedSay.textContent = `Used by ${all.length} ${all.length === 1 ? 'scenario' : 'scenarios'}: ${all.slice(0, 3).map((s) => s.name).join(', ')}${all.length > 3 ? ' and more' : ''}. What you change here changes in ${all.length === 1 ? 'it' : 'all of them'}, and wherever else the rule is on.`;
            usedPick.replaceChildren(...options(all.map((s) => [s.id, s.name])));
            const now = work.browser && work.browser.scenario;
            if (all.some((s) => s.id === now)) usedPick.value = now;
            usedPick.classList.toggle('tm-gone', all.length === 1);
        }
        function saveForScenario() {
            const scenario = scenarios.find((s) => s.id === usedPick.value) || scenarios[0];
            if (!scenario || !leaveCurrent()) return;
            if (state.answers.length >= ANSWERS_MAX) { say(`At most ${ANSWERS_MAX} answers in one rule.`); return; }
            const edited = clone(state.answers[state.current]);
            const was = state.loaded.find((a) => a.id === edited.id);
            if (was) state.answers[state.current] = clone(was); // the shared one stays as it was
            edited.id = newId();
            let name = scenario.name.slice(0, 50);
            for (let n = 2; state.answers.some((a) => a.name === name); n++) name = `${scenario.name.slice(0, 45)} ${n}`;
            edited.name = name;
            state.answers.push(edited);
            state.current = state.answers.length - 1;
            state.forScenario = { id: scenario.id, answer: edited.id };
            drawAnswers();
            ed.fillAnswer(edited);
            changed();
            ed.save();
        }
        /** The rule is stored: the scenario gets its own answer. Said when that fails. */
        async function saved(rule) {
            const mine = state.forScenario;
            if (!mine || !rule || !((rule.response && rule.response.variants) || []).some((a) => a.id === mine.answer)) return null;
            const got = await ed.send({ type: 'getWork' });
            const scenario = got && got.work && got.work.scenarios.find((s) => s.id === mine.id);
            const answer = scenario ? await ed.send({ type: 'saveScenario', scenario: Object.assign({}, scenario, { answers: Object.assign({}, scenario.answers, { [rule.id]: mine.answer }) }) }) : { error: 'That scenario no longer exists' };
            if (!answer || answer.success === false || answer.error) return `The rule has the new answer, but the scenario does not use it yet: ${(answer && answer.error) || 'it could not be saved'}`;
            state.forScenario = null;
            return null;
        }
        let scenarios = [];
        let ruleId = null;

        function newId() {
            let n = state.answers.length + 1;
            while (state.answers.some((a) => a.id === 'a' + n)) n++;
            return 'a' + n;
        }
        /** The answer on screen, back into the list. */
        function keepCurrent(problems) {
            const now = state.answers[state.current];
            const read = ed.readAnswer(problems || [], now);
            const next = Object.assign({}, read, { id: now ? now.id : 'a1', name: answerName.value.trim() || (now && now.name) || 'Answer 1' });
            state.answers[state.current] = next;
            return next;
        }
        /** The answer on screen kept, or false with the reason said: text that cannot be read would be lost. */
        function leaveCurrent() {
            const problems = [];
            keepCurrent(problems);
            if (problems.length === 0) return true;
            const first = problems[0];
            say(`Put this answer right first: ${(first && first.message) || first}`);
            return false;
        }
        function addAnswer() {
            if (!leaveCurrent()) return;
            const copy = clone(state.answers[state.current]);
            if (state.answers.length >= ANSWERS_MAX) { say(`At most ${ANSWERS_MAX} answers in one rule.`); return; }
            copy.id = newId();
            copy.name = `Answer ${state.answers.length + 1}`;
            state.answers.push(copy);
            state.current = state.answers.length - 1;
            drawAnswers();
            ed.fillAnswer(copy);
            answerName.focus();
            answerName.select();
            changed();
        }
        function showAnswer(i, focus) {
            if (i === state.current) return;
            if (!leaveCurrent()) return;
            say('');
            state.current = i;
            drawAnswers();
            ed.fillAnswer(state.answers[i]);
            if (focus) tabs.children[i].focus();
        }
        function drawAnswers() {
            const many = state.answers.length > 1;
            $('tmAnswersMore').classList.toggle('tm-gone', !many);
            tabs.classList.toggle('tm-gone', !many);
            manyBar.classList.toggle('tm-gone', !many);
            const had = $('tmAnswerAdd') && addButton.getRootNode().activeElement === addButton;
            (many ? manyBar : oneBar).append(addButton);
            if (had) addButton.focus();
            tabs.replaceChildren(...(many ? state.answers.map((a, i) => el('button', {
                type: 'button', role: 'tab', 'aria-selected': String(i === state.current), tabindex: i === state.current ? '0' : '-1',
                text: a.name + (i === state.active && order.value !== 'steps' ? ' (in use)' : ''), onclick: () => showAnswer(i)
            })) : []));
            answerName.value = state.answers[state.current] ? state.answers[state.current].name : '';
            useThis.disabled = state.active === state.current;
            useThis.classList.toggle('tm-gone', order.value === 'steps');
            const kept = lists.tmSteps.get(); // the names in its lists follow
            lists.tmSteps.set(kept);
            stepsBox.classList.toggle('tm-gone', order.value !== 'steps');
        }
        tabs.addEventListener('keydown', (e) => {
            const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
            if (!move) return;
            e.preventDefault();
            showAnswer((state.current + move + state.answers.length) % state.answers.length, true);
        });
        answerName.addEventListener('input', () => { if (state.answers[state.current]) { state.answers[state.current].name = answerName.value; const t = tabs.children[state.current]; if (t) t.textContent = answerName.value; } });
        order.addEventListener('change', () => { if (order.value === 'steps' && steps.get().length === 0) steps.set(state.answers.map((a, i) => (i < state.answers.length - 1 ? { variant: a.id, kind: 'calls', n: 1 } : { variant: a.id, kind: '' }))); drawAnswers(); });

        // --- 5 and 10: the body box ------------------------------------------------------------------------

        const boxes = [];
        /** Line numbers, Format, Minify and the first mistake, for a text box that may hold JSON. */
        function codeBox(id, extras) {
            const area = $(id);
            if (!area) return null;
            const gutter = el('div', { class: 'tm-lines', 'aria-hidden': 'true' });
            const box = el('div', { class: 'tm-codebox' });
            const note = el('p', { class: 'tm-hint', id: id + 'Note', role: 'status' });
            area.replaceWith(box);
            box.append(gutter, area);
            area.setAttribute('wrap', 'off');
            area.setAttribute('spellcheck', 'false');
            const put = (text) => {
                // Through the browser's own editing, so Undo takes it back.
                area.focus();
                area.select();
                if (!(document.execCommand && document.execCommand('insertText', false, text))) area.value = text;
                area.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            };
            const lay = (how) => {
                const bad = Json().mistake(area.value);
                if (bad) {
                    note.textContent = `Line ${bad.line}, column ${bad.column}: ${bad.message}`;
                    area.focus();
                    area.setSelectionRange(bad.at, Math.min(bad.at + 1, area.value.length));
                    return;
                }
                put(Json()[how](area.value));
            };
            const wanted = el('input', { type: 'search', 'aria-label': 'Find in this text', placeholder: 'Find in this text', id: id + 'Find' });
            const finder = el('div', { class: 'tm-bar tm-gone', role: 'search' }, wanted, button('Next', () => next(false)), button('Previous', () => next(true)));
            /** The next place holding what is typed, whatever its case, from where the cursor is; round the end. */
            const next = (back) => {
                const what = wanted.value.toLowerCase();
                if (what === '') return;
                const text = area.value.toLowerCase();
                let at = back ? (area.selectionStart > 0 ? text.lastIndexOf(what, area.selectionStart - 1) : -1) : text.indexOf(what, area.selectionEnd > area.selectionStart ? area.selectionStart + 1 : area.selectionStart);
                if (at === -1) at = back ? text.lastIndexOf(what) : text.indexOf(what);
                if (at === -1) { note.textContent = `"${wanted.value}" is not in it.`; return; }
                let count = 0;
                let nth = 0;
                for (let i = text.indexOf(what); i !== -1; i = text.indexOf(what, i + what.length)) { count++; if (i <= at) nth = count; }
                area.setSelectionRange(at, at + what.length);
                const line = area.value.slice(0, at).split('\n').length;
                const lines = area.value.split('\n').length;
                area.scrollTop = Math.max(0, (area.scrollHeight / lines) * (line - 1) - area.clientHeight / 2);
                note.textContent = `${nth} of ${count}, line ${line}`;
            };
            wanted.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); next(e.shiftKey); }
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); find(false); }
            });
            const findButton = button('Find', () => find(finder.classList.contains('tm-gone')), { 'aria-expanded': 'false' });
            const find = (on) => {
                finder.classList.toggle('tm-gone', !on);
                findButton.setAttribute('aria-expanded', String(on));
                (on ? wanted : area).focus();
            };
            const bar = el('div', { class: 'tm-bar' }, button('Format', () => lay('format')), button('Minify', () => lay('minify')), findButton, ...(extras || []));
            area.addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'f' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) { e.preventDefault(); find(true); } });
            box.before(bar, finder);
            box.after(note);
            let shown = -1;
            const draw = () => {
                const big = area.value.length > PLAIN_MODE;
                box.classList.toggle('tm-plain', big);
                if (!big) {
                    let n = 1;
                    for (let i = area.value.indexOf('\n'); i !== -1; i = area.value.indexOf('\n', i + 1)) n++;
                    if (n !== shown) { shown = n; gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); }
                    gutter.scrollTop = area.scrollTop;
                }
                const text = area.value.trim();
                const looks = /^[[{]/.test(text);
                const bad = looks && !big ? Json().mistake(area.value) : null;
                const strange = global.SpliceTapPlaceholders && text.includes('{{') ? global.SpliceTapPlaceholders.unknownPlaceholders(area.value).filter((t) => !/^{{\s*env\./.test(t)) : [];
                // {{...}} outside quotes is filled in before the page reads it.
                const filled = bad && /{{/.test(text) ? Json().mistake(area.value.replace(/{{[^{}]*}}/g, '0')) : bad;
                note.textContent = [filled ? `Not valid JSON. Line ${bad.line}, column ${bad.column}: ${bad.message}` : '', strange.length ? `Not known, so sent as it is: ${strange.join(', ')}` : '', big ? 'Over 1 MB: line numbers and checks are off' : ''].filter(Boolean).join('. ');
                return filled;
            };
            area.addEventListener('input', draw);
            area.addEventListener('scroll', () => { gutter.scrollTop = area.scrollTop; });
            const api = { id, area, draw, put };
            boxes.push(api);
            return api;
        }

        const insert = el('select', { id: 'tmInsert', 'aria-label': 'Insert a value that fills itself in' }, el('option', { value: '', text: 'Insert value' }),
            ...INSERTS.map(([label, list]) => el('optgroup', { label }, ...list.map(([token, what]) => el('option', { value: token, text: `${what}: ${token.length > 40 ? token.slice(0, 38) + '…' : token}` })))));
        insert.addEventListener('change', () => {
            const area = $('tmBody');
            const token = insert.value;
            insert.value = '';
            if (!token) return;
            area.focus();
            const sample = sampleOf(token);
            if (!(document.execCommand && document.execCommand('insertText', false, token))) area.setRangeText(token, area.selectionStart, area.selectionEnd, 'end');
            area.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            $('tmPreviewSay').textContent = `For example: ${sample}`;
        });
        const SAMPLE_CALL = { url: 'https://api.example.com/orders?page=2', method: 'POST', headers: { 'X-Env': 'dev' }, body: '{"user":{"id":7}}' };
        function sampleOf(text, seed) {
            try {
                const P = global.SpliceTapPlaceholders;
                return P.processDynamicResponseToString(String(text), Object.assign({ seed }, SAMPLE_CALL), /^\s*[[{]/.test(text));
            } catch (e) { return text; }
        }
        const preview = el('pre', { class: 'tm-preview tm-gone', id: 'tmPreview', tabindex: '0', 'aria-label': 'What the page would get' });
        const treeBox = el('div', { class: 'tm-tree tm-gone', id: 'tmTree', role: 'group', 'aria-label': 'Values in the body' });
        const bodyBox = codeBox('tmBody', [
            insert,
            button('Preview', (e) => {
                const on = preview.classList.toggle('tm-gone') === false;
                e.currentTarget.setAttribute('aria-pressed', String(on));
                if (on) preview.textContent = (sampleOf($('tmBody').value, $('tmSeed').value || undefined) || '(empty)').slice(0, 200000);
            }, { 'aria-pressed': 'false', id: 'tmPreviewBtn' }),
            button('Values', (e) => {
                const on = treeBox.classList.toggle('tm-gone') === false;
                e.currentTarget.setAttribute('aria-pressed', String(on));
                if (on) drawTree();
            }, { 'aria-pressed': 'false', id: 'tmTreeBtn' })
        ]);
        $('tmBodyField').append(el('p', { class: 'tm-hint', id: 'tmPreviewSay', role: 'status' }), preview, treeBox);
        const reqBox = codeBox('tmReqBody');
        codeBox('tmPatch');
        codeBox('tmReqPatch');

        /** One value of the body, changed in place: the rest of the text is not touched. */
        function drawTree() {
            const area = $('tmBody');
            if (Json().mistake(area.value)) { treeBox.replaceChildren(el('p', { class: 'tm-hint', text: 'The values show once the JSON is valid.' })); return; }
            treeBox.replaceChildren(...valueRows(area.value, (path, text) => {
                const next = window.prompt(`New value for ${path} (JSON)`, text);
                if (next === null) return;
                if (Json().mistake(next)) { $('tmPreviewSay').textContent = `${next} is not valid JSON. Text needs double quotes.`; return; }
                bodyBox.put(Patch().applyAnswerOps(area.value, [{ op: 'set', path, value: JSON.parse(next) }]).text);
                drawTree();
            }));
        }
        function valueRows(text, pick) {
            return Json().leaves(text, 1000).filter((r) => r.depth > 0).map((r) => {
                const path = Patch().pathText(r.steps);
                return el('button', { type: 'button', style: `padding-left:${6 + (r.depth - 1) * 14}px`, 'aria-label': `${path}: ${r.kind === 'value' ? r.text : `${r.kind}, ${r.size}`}`, text: `${r.name}: ${r.kind === 'value' ? r.text : r.kind === 'list' ? `[ ${r.size} ]` : `{ ${r.size} }`}`, onclick: () => pick(path, r.text, r) });
            });
        }

        // --- 11: changes to the real answer --------------------------------------------------------------------

        const ops = rows('tmOps', 'Change', [
            { key: 'op', label: 'what', type: 'select', options: [['set', 'Set'], ['remove', 'Remove'], ['rename', 'Rename'], ['null', 'Make null'], ['type', 'Make another type'], ['negate', 'Make negative'], ['first', 'Keep the first'], ['repeat', 'Repeat up to'], ['shuffle', 'Shuffle'], ['emptyLists', 'Empty the list']] },
            { key: 'path', label: 'where', placeholder: 'orders[*].price' }, { key: 'value', label: 'value', type: 'json', placeholder: '"cancelled"', when: (r) => r.op === 'set' },
            { key: 'to', label: 'new name', when: (r) => r.op === 'rename' }, { key: 'n', label: 'how many', type: 'number', narrow: true, when: (r) => r.op === 'first' || r.op === 'repeat' }, { key: 'seed', label: 'seed', narrow: true, when: (r) => r.op === 'shuffle' }
        ], 50, true);
        const replace = rows('tmReplace', 'Replacement', [{ key: 'find', label: 'find' }, { key: 'with', label: 'replace with', keep: true }, { key: 'regex', label: 'regex', type: 'check' }], 10);
        const pickTree = el('div', { class: 'tm-tree tm-gone', id: 'tmPickTree', role: 'group', 'aria-label': 'Values in the real answer' });
        const changesBox = el('div', { class: 'tm-field', id: 'tmChangesBox', 'data-types': 'mock' },
            field('tmOps', 'Changes to the real answer', ops.box, 'orders[2].status is one place, orders[*].price is every row.'),
            button('Pick from the last real answer', () => {
                pickTree.classList.toggle('tm-gone');
                const text = $('tmRefBody').value;
                pickTree.replaceChildren(...(text && !Json().mistake(text) ? valueRows(text, (path, now) => { ops.add({ op: 'set', path, value: (() => { try { return JSON.parse(now); } catch (e) { return ''; } })() }, true); changed(); }) : [el('p', { class: 'tm-hint', text: 'Open the rule from a call in the panel to pick its values here.' })]));
            }, { id: 'tmPick' }),
            pickTree,
            field('tmReplace', 'Find and replace in the text', replace.box));
        $('tmPatchField').after(changesBox);
        $('tmCodeField').append(tick('tmCodeSees', 'Give it the real answer too: function (request, response)', 'The call goes to the server first. If the code fails, the page gets the real answer.'));
        $('tmReqMode').append(...options([['code', 'Code (JavaScript)']]));
        $('tmReqPatchField').after(field('tmReqCode', 'Code that rewrites the request', el('textarea', { rows: 8, class: 'tm-code', dir: 'ltr', wrap: 'off', spellcheck: 'false', placeholder: "return { headers: { 'X-Env': 'qa' } };" }), 'Return any of url, method, headers and body. Cookie and Origin cannot be changed.', 'requestBody'));

        // --- 12, 15, 16: other kinds of answer --------------------------------------------------------------------

        // The form fills in "application/json" for every new answer. A file or
        // a stream says its own type, unless the person wrote another.
        const ownType = () => { if (['file', 'text', 'sse'].includes(kind.value)) ed.dropDefaultType(); };
        const kind = el('select', { onchange: () => ownType() }, ...options([['', 'Text or JSON, as below'], ['graphql', 'GraphQL: data and errors'], ['file', 'A file'], ['text', 'In pieces, one after the other'], ['sse', 'Server-sent events']]));
        const pieces = rows('tmPieces', 'Piece', [{ key: 'wait', label: 'wait (ms)', type: 'number', narrow: true }, { key: 'event', label: 'event', narrow: true, when: () => $('tmKind').value === 'sse' }, { key: 'data', label: 'text', keep: true }], 2000);
        const fileInput = el('input', { type: 'file' });
        const fileSay = el('p', { class: 'tm-hint', id: 'tmFileSay', role: 'status' });
        const kindBox = el('div', { class: 'tm-field', id: 'tmKindPart', 'data-types': 'mock' },
            el('div', { id: 'tmGqlPart', class: 'tm-row' }, field('tmGqlData', 'data (JSON)', el('textarea', { rows: 6, class: 'tm-code', dir: 'ltr', spellcheck: 'false' })), field('tmGqlErrors', 'errors (JSON list)', el('textarea', { rows: 6, class: 'tm-code', dir: 'ltr', spellcheck: 'false', placeholder: '[{"message": "Not found"}]' }))),
            el('div', { id: 'tmFilePart' }, field('tmFile', 'File, up to 25 MB (or drop one here)', fileInput), fileSay, el('div', { class: 'tm-row' }, field('tmFileType', 'Content type', el('input', { type: 'text', dir: 'ltr' })), field('tmFileDownload', 'Download name (optional)', el('input', { type: 'text' })))),
            el('div', { id: 'tmPiecesPart' }, field('tmPieces', 'Pieces', pieces.box), el('div', { class: 'tm-row' }, field('tmPiecesEnd', 'Then', el('select', {}, ...options([['close', 'End'], ['break', 'Break off'], ['open', 'Stay open']]))), field('tmPiecesRepeat', 'Play it (times)', el('input', { type: 'number', min: 1, max: 1000, value: 1 })))));
        ($('tmRefField') || $('tmBodyField')).before(kindBox); // a captured answer stays right above the body
        faultBox.append(field('tmKind', 'The body is', kind));
        const seedBox = field('tmSeed', 'Same data every time (seed)', el('input', { type: 'text', maxlength: 100 }), 'With any text here, values such as {{guid}} come out the same on every load.');
        $('tmBodyField').append(seedBox);
        // Asked for only where it means something.
        seedBox.classList.add('tm-gone');

        // A file dropped anywhere on the answer is the answer.
        for (const part of [kindBox, wholeRow('tmBody')]) {
            part.addEventListener('dragover', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
            part.addEventListener('drop', (e) => {
                const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
                if (!file) return;
                e.preventDefault();
                kind.value = 'file';
                kind.dispatchEvent(new Event('change', { bubbles: true }));
                keepFile(file);
            });
        }
        fileInput.addEventListener('change', () => keepFile(fileInput.files && fileInput.files[0]));
        async function keepFile(file) {
            if (!file) return;
            if (file.size > 25 * 1024 * 1024) { fileSay.textContent = 'This file is larger than 25 MB.'; return; }
            fileSay.textContent = `Keeping ${file.name}…`;
            try {
                const upload = 'editor-' + Date.now();
                let kept = null;
                for (let at = 0; at < file.size || at === 0; at += PIECE) {
                    const bytes = new Uint8Array(await file.slice(at, at + PIECE).arrayBuffer());
                    let binary = '';
                    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
                    const more = at + PIECE < file.size;
                    const answer = await ed.send({ type: 'putBody', upload, base64: btoa(binary), more });
                    if (!answer || answer.success === false) throw new Error((answer && answer.error) || 'It could not be kept');
                    if (!more) { kept = answer.body; break; }
                }
                state.file = { id: kept.id, name: file.name, type: file.type || 'application/octet-stream', size: kept.size, date: new Date().toISOString() };
                $('tmFileType').value = state.file.type;
                drawFile();
                changed();
            } catch (error) {
                fileSay.textContent = `The file could not be kept: ${error.message}`;
            }
        }
        function drawFile() {
            const f = state.file;
            fileSay.textContent = f ? `${f.name || 'A file'}, ${f.size < 1024 ? f.size + ' bytes' : f.size < 1048576 ? Math.round(f.size / 1024) + ' KB' : (f.size / 1048576).toFixed(1) + ' MB'}. SpliceTap keeps its own copy${f.date ? `, from ${new Date(f.date).toLocaleDateString()}` : ''}.` : 'No file chosen yet.';
        }

        // --- 15: sockets --------------------------------------------------------------------------------------------

        const socketItems = rows('tmSocketItems', 'Line', [{ key: 'wait', label: 'wait (ms)', type: 'number', narrow: true }, { key: 'when', label: 'when the page sends (contains)' }, { key: 'send', label: 'send' }, { key: 'close', label: 'close with code', type: 'number', narrow: true }], 2000);
        const socketBox = el('div', { class: 'tm-field', id: 'tmSocketBox', 'data-types': 'socket' },
            field('tmSocketDo', 'What happens', el('select', {}, ...options([['script', 'Play a script, without the server'], ['change', 'Change messages on their way'], ['refuse', 'Refuse the connection']])), 'Works on sites where Live connections is on.'),
            el('div', { id: 'tmSocketScript' }, field('tmSocketItems', 'Script', socketItems.box), field('tmSocketRepeat', 'Play it (times)', el('input', { type: 'number', min: 1, max: 1000, value: 1 }))),
            el('div', { id: 'tmSocketChange' },
                field('tmSocketFrom', 'Messages from', el('select', {}, ...options([['server', 'the server'], ['page', 'the page']]))),
                el('div', { class: 'tm-row' }, field('tmSocketDrop', 'Drop those that contain', el('input', { type: 'text' })), field('tmSocketDelay', 'Delay (ms)', el('input', { type: 'number', min: 0, max: 120000 }))),
                el('div', { class: 'tm-row' }, field('tmSocketFind', 'Find', el('input', { type: 'text' })), field('tmSocketWith', 'Replace with', el('input', { type: 'text' })))));
        kindBox.before(socketBox);
        $('tmType').append(...options([['socket', 'Live connection (WebSocket)']]));

        // --- 30: your own server ----------------------------------------------------------------------------------------

        const swap = rows('tmSwap', 'Replacement', [{ key: 'find', label: 'find' }, { key: 'with', label: 'replace with', keep: true }, { key: 'regex', label: 'regex', type: 'check' }], 10);
        const linkSay = el('p', { class: 'tm-hint', role: 'status', id: 'tmLinkSay' });
        const where = el('select', {}, ...options([['to', 'To another address'], ['swap', 'To the same address with parts replaced'], ['link', 'To your own server, made by SpliceTap']]));
        const redirectBox = wholeRow('tmRedirect');
        redirectBox.before(field('tmWhere', 'Send it', where, undefined, 'redirect'));
        redirectBox.after(
            el('div', { class: 'tm-field', id: 'tmSwapPart', 'data-types': 'redirect' }, field('tmSwap', 'Find and replace in the address', swap.box)),
            el('div', { class: 'tm-field', id: 'tmLinkPart', 'data-types': 'redirect' },
                el('span', { class: 'tm-hint', text: 'SpliceTap itself calls your server, so the page\'s own rules about other sites do not get in the way. fetch and XHR only. The call goes with its body and headers, including any sign-in token; cookies are not sent. Only pages of the sites under "Only on these sites" can use it.' }),
                el('div', { class: 'tm-row' }, field('tmStripPath', 'Take off the start of the path', el('input', { type: 'text', placeholder: '/api', dir: 'ltr' })), field('tmAddPath', 'Put before the path', el('input', { type: 'text', placeholder: '/v2', dir: 'ltr' }))),
                el('div', { class: 'tm-bar' }, button('Test', async () => {
                    linkSay.textContent = 'Asking your server…';
                    const answer = await ed.send({ type: 'testLink', destination: $('tmRedirect').value.trim(), addPath: $('tmAddPath').value.trim() }).catch((e) => ({ error: e.message }));
                    linkSay.textContent = answer.message || answer.error || 'It could not be tested';
                }, { id: 'tmLinkTest' })), linkSay));

        // --- Order on screen ---------------------------------------------------------------------------------------------

        const tryBox = $('tmTry');
        tryBox.before(more, works);

        // --- Footer: save as new, save as my template --------------------------------------------------------------------------

        const foot = $('tmSave').closest('.tm-foot');
        foot.prepend(el('div', { class: 'tm-foot-left' }, button('Save as new', () => ed.saveAsNew(), { id: 'tmSaveNew' }), button('Save as my template', () => ed.saveTemplate(), { id: 'tmSaveTemplate' })));

        // --- What shows when --------------------------------------------------------------------------------------------------------

        faultSelect.addEventListener('change', () => {
            const id = faultSelect.value;
            if (id === '') { state.fault = null; refresh(); return; }
            const made = Faults().makeResponse(id, { path: undefined });
            // The menu sets the answer; it can then be changed like any other.
            state.fault = made.fault || null;
            ed.fillAnswer(made, true);
            faultSelect.value = id;
            changed();
        });
        where.addEventListener('change', () => {
            if (where.value !== 'link' || $('tmPageDomains').value.trim() !== '') return;
            const found = /(?:^|[/*.])((?:[\w-]+\.)+[\w-]+|localhost)(?=[:/*?#]|$)/.exec($('tmUrl').value);
            const site = (ed.site() || (found ? found[1] : '')).replace(/:\d+$/, '');
            if (site) $('tmPageDomains').value = site;
        });
        for (const id of ['tmKind', 'tmSocketDo', 'tmWhere', 'tmUntil', 'tmReqMode', 'tmOrder']) $(id).addEventListener('change', () => refresh());

        const set = (id, value) => { $(id).value = value === undefined || value === null ? '' : value; };
        const show = (id, on) => { const node = $(id); if (node) node.classList.toggle('tm-gone', !on); };

        function visibility() {
            const type = $('tmType').value;
            const mode = $('tmMode').value;
            const fault = state.fault && state.fault.kind;
            const fixed = type === 'mock' && mode === 'static';
            const silent = fault === 'offline' || fault === 'never';
            const as = $('tmKind').value;
            show('tmFaultRow', type === 'mock');
            show('tmSentBox', type === 'mock' && fixed);
            show('tmTrickleBox', fault === 'trickle');
            const f = Faults() && Faults().find(faultSelect.value);
            faultHint.textContent = f ? `A good screen: ${f.good}` : '';
            for (const id of ['tmStatusField', 'tmResHeadersField']) show(id, !silent);
            show('tmKindPart', fixed && !silent);
            show('tmKindBox', fixed && !silent);
            show('tmGqlPart', as === 'graphql');
            show('tmFilePart', as === 'file');
            show('tmPiecesPart', as === 'text' || as === 'sse');
            show('tmBodyField', !silent && as === '');
            show('tmChangesBox', type === 'mock' && mode === 'patch');
            show('tmReqCodeBox', type === 'requestBody' && $('tmReqMode').value === 'code');
            if ($('tmReqMode').value === 'code') { show('tmReqBodyField', false); show('tmReqPatchField', false); } else { show('tmReqBodyField', true); show('tmReqPatchField', true); }
            seedBox.classList.toggle('tm-gone', !($('tmSeed').value || $('tmBody').value.includes('{{')));
            const go = where.value;
            redirectBox.classList.toggle('tm-gone', type === 'redirect' && go === 'swap');
            show('tmSwapPart', go === 'swap');
            show('tmLinkPart', go === 'link');
            show('tmSocketScript', $('tmSocketDo').value === 'script');
            show('tmSocketChange', $('tmSocketDo').value === 'change');
            show('tmUntilMinutesBox', $('tmUntil').value === 'time');
            const allRequests = (type === 'redirect' || type === 'block') && $('tmAppliesAll').checked;
            $('tmThen').disabled = allRequests;
            $('tmThenHint').textContent = allRequests ? 'Not for a rule that applies to all requests: Chrome handles those by itself, one rule at a time.' : 'So a call can be slowed or sent elsewhere here, and answered by a rule below.';
        }

        const RULE_ONLY = ['parts', 'methods', 'not', 'headerRules', 'caseSensitive', 'pageDomains', 'headers', 'graphql', 'payload', 'callFilter', 'resourceTypes'];
        function refresh() {
            visibility();
            boxes.forEach((b) => b.draw());
            let rule = null;
            try { rule = ed.collect().rule; } catch (e) { return; }
            const m = rule.match || {};
            const n = RULE_ONLY.filter((k) => m[k] !== undefined).length;
            $('tmMoreCount').textContent = n > 0 ? `(${n} set)` : '';
            const w = ['then', 'until', 'always', 'notes', 'groupId'].filter((k) => rule[k] !== undefined && rule[k] !== '').length;
            $('tmWorksCount').textContent = w > 0 ? `(${w} set)` : '';
            readback.textContent = `${Words().calls(m)}. ${Words().does(rule)}.`;
        }
        let refreshTimer = null;
        root.addEventListener('input', () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { if ($('tmType')) refresh(); }, 120); });

        // --- Rule to form --------------------------------------------------------------------------------------------------------------

        function fill(rule) {
            const r = rule || {};
            const m = r.match || {};
            const p = m.parts || {};
            for (const [id, part] of [['tmHost', p.host], ['tmPath', p.path]]) { set(id + 'Op', (part && part.op) || 'equals'); set(id, part && part.value); }
            query.set(p.query);
            for (const method of METHOD_LIST) $('tmM_' + method).checked = Array.isArray(m.methods) && m.methods.includes(method);
            $('tmExactCase').checked = m.caseSensitive === true;
            nots.set((m.not || []).filter((n) => n && n.url !== undefined && !n.parts));
            fromFile = (m.not || []).filter((n) => n && (n.url === undefined || n.parts));
            sayNots();
            headerRules.set(m.headerRules);
            const g = m.graphql || {};
            set('tmGraphqlType', g.type || '');
            set('tmGraphqlHash', g.hash);
            variables.set(g.variables);
            $('tmThen').checked = r.then === 'continue';
            const until = isObject(r.until) ? r.until : r.until ? { kind: r.until } : {};
            set('tmUntil', until.kind || '');
            set('tmUntilMinutes', until.minutes || 30);
            $('tmAlways').checked = r.always === true;
            set('tmNotes', r.notes);
            more.open = false;
            works.open = false;

            const res = r.response || {};
            state.answers = Array.isArray(res.variants) && res.variants.length > 0 ? clone(res.variants) : [Object.assign({ id: 'a1', name: 'Answer 1' }, clone(res))];
            state.loaded = clone(state.answers);
            state.forScenario = null;
            ruleId = r.id || null;
            usedBy(null);
            state.active = Math.max(0, state.answers.findIndex((a) => a.id === res.active));
            state.current = state.active;
            order.value = res.steps ? 'steps' : '';
            const list = (res.steps && res.steps.list) || [];
            steps.set(list.map((s) => Object.assign({ variant: s.variant, kind: (s.until && s.until.kind) || '' }, s.until && { n: s.until.n, ms: s.until.ms, method: s.until.method || '*', url: s.until.url })));
            set('tmStepsEnd', (res.steps && res.steps.end) || 'stay');
            $('tmStepsKeep').checked = !!(res.steps && res.steps.keep);
            say('');
            drawAnswers();

            const s = r.socket || {};
            set('tmSocketDo', s.do || 'script');
            socketItems.set(s.items);
            set('tmSocketRepeat', s.repeat || 1);
            set('tmSocketFrom', s.from || 'server');
            for (const [id, key] of [['tmSocketDrop', 'drop'], ['tmSocketDelay', 'delay'], ['tmSocketFind', 'find'], ['tmSocketWith', 'with']]) set(id, s[key]);
            const d = r.redirect || {};
            where.value = d.via === 'splicetap' ? 'link' : Array.isArray(d.replace) ? 'swap' : 'to';
            swap.set(d.replace);
            set('tmStripPath', d.stripPath);
            set('tmAddPath', d.addPath);
            linkSay.textContent = '';
            set('tmReqCode', r.requestBody && r.requestBody.code);
            preview.classList.add('tm-gone');
            treeBox.classList.add('tm-gone');
            pickTree.classList.add('tm-gone');
            heldFor = null;
        }

        /** The parts of one answer this file shows. The form fills the rest. */
        function fillAnswer(r) {
            state.fault = r.fault ? clone(r.fault) : null;
            const byKind = { offline: 'offline', never: 'never', half: 'half', trickle: 'trickle' }[state.fault && state.fault.kind];
            faultSelect.value = byKind || '';
            set('tmTrickle', (state.fault && state.fault.ms) || 8000);
            set('tmSent', r.sent === 'lost' ? 'lost' : '');
            ops.set((r.ops || []).map((o) => (o.op === 'emptyLists' && o.path === undefined ? Object.assign({}, o, { path: '' }) : o)));
            replace.set(r.replace);
            $('tmCodeSees').checked = r.codeSees === 'answer';
            const g = r.graphql;
            state.file = r.file ? clone(r.file) : null;
            set('tmKind', g !== undefined ? 'graphql' : r.file ? 'file' : r.stream ? r.stream.kind : '');
            set('tmGqlData', g && g.data !== undefined ? JSON.stringify(g.data, null, 2) : '');
            set('tmGqlErrors', g && g.errors !== undefined ? JSON.stringify(g.errors, null, 2) : '');
            set('tmFileType', r.file && r.file.type);
            set('tmFileDownload', r.file && r.file.download);
            fileInput.value = '';
            drawFile();
            pieces.set(r.stream && r.stream.items);
            set('tmPiecesEnd', (r.stream && r.stream.end) || 'close');
            set('tmPiecesRepeat', (r.stream && r.stream.repeat) || 1);
            set('tmSeed', r.seed);
        }

        // --- Form to rule --------------------------------------------------------------------------------------------------------------------

        function readAnswer(r, problems) {
            const mode = r.mode;
            for (const key of EXTRAS) if (key !== 'ready') delete r[key];
            if (state.fault && (mode === 'patch' || mode === 'static')) {
                r.fault = Object.assign({}, state.fault);
                if (r.fault.kind === 'trickle') r.fault.ms = Number($('tmTrickle').value) || 8000;
                if (r.fault.kind === 'offline' || r.fault.kind === 'never') {
                    for (const key of ['body', 'bodyText']) delete r[key];
                    r.body = '';
                }
            }
            if (mode === 'static' && $('tmSent').value === 'lost') r.sent = 'lost';
            if (mode === 'patch') {
                const list = ops.get().map((o) => { if (o.op === 'emptyLists' && !o.path) { const c = Object.assign({}, o); delete c.path; return c; } return o; });
                if (list.length > 0) r.ops = list;
                const swaps = replace.get().map((x) => Object.assign({ with: '' }, x));
                if (swaps.length > 0) r.replace = swaps;
            }
            if (mode === 'code' && $('tmCodeSees').checked) r.codeSees = 'answer';
            if ($('tmSeed').value) r.seed = $('tmSeed').value;
            const as = $('tmKind').value;
            if (mode !== 'static' || r.fault || as === '') return r;
            delete r.bodyText;
            r.body = '';
            if (as === 'graphql') {
                r.graphql = {};
                for (const [id, key] of [['tmGqlData', 'data'], ['tmGqlErrors', 'errors']]) {
                    const text = $(id).value.trim();
                    if (text === '') continue;
                    const bad = Json().mistake(text);
                    if (bad) problems.push({ fieldId: id, message: `${key}: line ${bad.line}, column ${bad.column}: ${bad.message}` });
                    else r.graphql[key] = JSON.parse(text);
                }
            } else if (as === 'file') {
                if (!state.file) problems.push({ fieldId: 'tmFile', message: 'Choose the file to answer with' });
                else {
                    r.file = Object.assign({}, state.file, { type: $('tmFileType').value.trim() || state.file.type });
                    if ($('tmFileDownload').value.trim()) r.file.download = $('tmFileDownload').value.trim();
                    else delete r.file.download;
                }
            } else {
                r.stream = { kind: as, items: pieces.get().map((i) => Object.assign({ wait: 0 }, i, { data: i.data === undefined ? '' : i.data })), end: $('tmPiecesEnd').value };
                const times = Number($('tmPiecesRepeat').value);
                if (times > 1) r.stream.repeat = times;
            }
            return r;
        }

        function apply(rule, problems) {
            const type = rule.type;
            const m = rule.match;
            for (const key of ['parts', 'methods', 'not', 'headerRules', 'caseSensitive']) delete m[key];
            const parts = {};
            for (const [id, key] of [['tmHost', 'host'], ['tmPath', 'path']]) if ($(id).value.trim() !== '') parts[key] = { op: $(id + 'Op').value, value: $(id).value.trim() };
            const q = query.get();
            if (q.length > 0) parts.query = q;
            if (Object.keys(parts).length > 0) m.parts = parts;
            const picked = METHOD_LIST.filter((x) => $('tmM_' + x).checked);
            if (picked.length > 0) { m.methods = picked; m.method = '*'; }
            if ($('tmExactCase').checked) m.caseSensitive = true;
            const except = nots.get().concat(fromFile);
            if (except.length > 0) m.not = except;
            if ($('tmHeaderRuleBox').classList.contains('tm-visible')) {
                const h = headerRules.get();
                if (h.length > 0) m.headerRules = h;
                const extra = {};
                if ($('tmGraphqlType').value) extra.type = $('tmGraphqlType').value;
                if ($('tmGraphqlHash').value.trim()) extra.hash = $('tmGraphqlHash').value.trim();
                const v = variables.get();
                if (v.length > 0) extra.variables = v.map((x) => Object.assign({ value: '' }, x));
                if (Object.keys(extra).length > 0) m.graphql = Object.assign({}, m.graphql, extra);
            }
            // "Exactly these" says it all: the one pattern may stay empty.
            if (m.url === '' && m.parts) m.url = '*';

            delete rule.then;
            if ((type === 'delay' || type === 'redirect') && $('tmThen').checked && !$('tmThen').disabled) rule.then = 'continue';
            delete rule.until;
            const until = $('tmUntil').value;
            if (until) rule.until = until === 'time' ? { kind: 'time', minutes: Number($('tmUntilMinutes').value) } : { kind: until };
            delete rule.always;
            if ($('tmAlways').checked) rule.always = true;
            if ($('tmNotes').value.trim()) rule.notes = $('tmNotes').value.trim();
            else delete rule.notes;

            if (type === 'mock' && state.answers.length > 1) {
                const now = Object.assign({}, rule.response, { id: state.answers[state.current].id, name: answerName.value.trim() || state.answers[state.current].name });
                for (const key of ['variants', 'active', 'steps']) delete now[key];
                state.answers[state.current] = now;
                const active = state.answers[state.active];
                const response = Object.assign({}, active);
                delete response.id;
                delete response.name;
                response.variants = clone(state.answers);
                response.active = active.id;
                if (order.value === 'steps') {
                    const list = steps.get().map((s) => {
                        const u = { calls: { kind: 'calls', n: s.n }, time: { kind: 'time', ms: s.ms }, after: { kind: 'after', method: s.method, url: s.url || '' } }[s.kind];
                        return u ? { variant: s.variant, until: u } : { variant: s.variant };
                    });
                    response.steps = { list, end: $('tmStepsEnd').value };
                    if ($('tmStepsKeep').checked) response.steps.keep = true;
                }
                rule.response = response;
            } else if (type === 'mock') {
                for (const key of ['variants', 'active', 'steps']) delete rule.response[key];
            }
            if (type === 'socket') {
                const how = $('tmSocketDo').value;
                rule.socket = { do: how };
                if (how === 'script') {
                    rule.socket.items = socketItems.get();
                    if (Number($('tmSocketRepeat').value) > 1) rule.socket.repeat = Number($('tmSocketRepeat').value);
                } else if (how === 'change') {
                    rule.socket.from = $('tmSocketFrom').value;
                    if ($('tmSocketDrop').value) rule.socket.drop = $('tmSocketDrop').value;
                    if ($('tmSocketFind').value) { rule.socket.find = $('tmSocketFind').value; rule.socket.with = $('tmSocketWith').value; }
                    if (Number($('tmSocketDelay').value) > 0) rule.socket.delay = Number($('tmSocketDelay').value);
                }
            }
            if (type === 'redirect') {
                const go = where.value;
                if (go === 'swap') rule.redirect = { replace: swap.get().map((x) => Object.assign({ with: '' }, x)) };
                else if (go === 'link') {
                    rule.redirect.via = 'splicetap';
                    rule.appliesTo = 'page';
                    if ($('tmStripPath').value.trim()) rule.redirect.stripPath = $('tmStripPath').value.trim();
                    if ($('tmAddPath').value.trim()) rule.redirect.addPath = $('tmAddPath').value.trim();
                }
            }
            if (type === 'requestBody' && $('tmReqMode').value === 'code') rule.requestBody = { mode: 'code', code: $('tmReqCode').value.trim() ? $('tmReqCode').value : '' };
        }

        // --- Asked once before saving ------------------------------------------------------------------------------------------------------------

        let heldFor = null;
        /** Broken JSON is kept as plain text only when that is meant: { fieldId, message } or null. */
        function hold(rule) {
            const type = rule.type || 'mock';
            const box = type === 'mock' && rule.response.mode === 'static' && !rule.response.fault && $('tmKind').value === '' ? bodyBox : type === 'requestBody' && rule.requestBody.mode === 'static' ? reqBox : null;
            if (!box) return null;
            const text = box.area.value;
            const bad = box.draw();
            if (!bad || heldFor === text) return null;
            heldFor = text;
            return { fieldId: box.id, message: `Not valid JSON. Line ${bad.line}, column ${bad.column}: ${bad.message}. Save again to keep it as plain text on purpose.` };
        }

        const LISTS = Object.keys(lists);
        return {
            fill, apply, fillAnswer, readAnswer, visibility, refresh, hold, usedBy, saved,
            answers: () => state.answers.length,
            capture() {
                const out = { state: clone(state), lists: {} };
                for (const id of LISTS) out.lists[id] = lists[id].get();
                return out;
            },
            restore(kept) {
                if (!kept) return;
                Object.assign(state, clone(kept.state));
                drawAnswers();
                for (const id of LISTS) lists[id].set(kept.lists[id]);
                drawFile();
                answerName.value = state.answers[state.current] ? state.answers[state.current].name : '';
                refresh();
            }
        };
    }

    const api = { install, fieldFor, INSERTS };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapRuleEditorMore = api;
})(typeof window !== 'undefined' ? window : globalThis);
