/**
 * SpliceTap: JSON as text (feature 5; UMD, pure).
 *
 *   mistake(text)       null, or { line, column, at, message } in plain words
 *   format(text, step)  laid out again, values untouched: a long number, 1.0
 *   minify(text)        and a repeated key stay exactly as they were typed
 *   leaves(text, max)   every single value with its path, for the tree
 */
(function (global) {
    'use strict';

    const SPACE = /[ \t\r\n]/;

    function place(text, at) {
        const before = text.slice(0, at);
        return { at, line: before.split('\n').length, column: at - before.lastIndexOf('\n') };
    }

    /** A pass over the text; `on(kind, from, to)` hears each token. Throws { at, message }. */
    function walk(text, on) {
        let i = 0;
        const stop = (message, at) => { throw { at: at === undefined ? i : at, message }; };
        const skip = () => { while (i < text.length && SPACE.test(text[i])) i++; };
        const shown = () => (i >= text.length ? 'the end' : text[i] === '\n' ? 'the end of the line' : `"${text[i]}"`);
        function string(what) {
            const from = i;
            i++;
            for (;;) {
                if (i >= text.length || text[i] === '\n') stop(`This ${what} has no closing quote`, from);
                const ch = text[i];
                if (ch === '"') { i++; return from; }
                if (ch < ' ') stop(`A tab or control character in a ${what} must be written as \\t`);
                if (ch === '\\') {
                    if (!/["\\/bfnrtu]/.test(text[i + 1] || '')) stop('A backslash here must be written twice');
                    if (text[i + 1] === 'u' && !/^[0-9a-f]{4}$/i.test(text.slice(i + 2, i + 6))) stop('\\u needs four digits after it');
                    i++;
                }
                i++;
            }
        }
        function value(depth) {
            if (depth > 2000) stop('Nested too deeply');
            skip();
            const from = i;
            const ch = text[i];
            if (ch === '"') { string('text'); on('value', from, i); return; }
            if (ch === '{' || ch === '[') {
                const close = ch === '{' ? '}' : ']';
                on('open', i, i + 1);
                i++;
                skip();
                if (text[i] === close) { on('close', i, i + 1); i++; return; }
                for (;;) {
                    if (ch === '{') {
                        skip();
                        if (text[i] === '}') stop('A comma too many before this }');
                        if (text[i] !== '"') stop(text[i] === "'" ? 'Names need double quotes, not single ones' : `A name in double quotes should come here, not ${shown()}`);
                        const name = string('name');
                        on('name', name, i);
                        skip();
                        if (text[i] !== ':') stop(`A colon should come after the name, not ${shown()}`);
                        on('colon', i, i + 1);
                        i++;
                    } else {
                        skip();
                        if (text[i] === ']') stop('A comma too many before this ]');
                    }
                    value(depth + 1);
                    skip();
                    if (text[i] === ',') { on('comma', i, i + 1); i++; continue; }
                    if (text[i] === close) { on('close', i, i + 1); i++; return; }
                    if (i >= text.length) stop(`The ${ch === '{' ? '{' : '['} opened on line ${place(text, from).line} is never closed`);
                    stop(`A comma or ${close} should come here, not ${shown()}`);
                }
            }
            const word = /^[^\s,\]}:]+/.exec(text.slice(i, i + 400));
            if (!word) stop(`A value should come here, not ${shown()}`);
            const w = word[0];
            if (!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(w)) {
                if (w[0] === "'") stop('Text needs double quotes, not single ones');
                if (/^(?:True|False|None|undefined|NaN)$/.test(w)) stop(`"${w}" is not JSON: write ${{ True: 'true', False: 'false' }[w] || 'null'}`);
                if (/^-?0\d/.test(w)) stop('A number cannot start with 0');
                stop(/^[-+.\d]/.test(w) ? `"${w.slice(0, 30)}" is not a number` : `Text needs double quotes around it: "${w.slice(0, 30)}"`);
            }
            i += w.length;
            on('value', from, i);
        }
        skip();
        if (i >= text.length) stop('There is nothing here');
        value(0);
        skip();
        if (i < text.length) stop(`Nothing should come after the end, but there is ${shown()}`);
    }

    const nothing = () => {};
    function mistake(text) {
        try {
            walk(text, nothing);
            return null;
        } catch (e) {
            if (!e || typeof e.at !== 'number') throw e;
            return Object.assign(place(text, e.at), { message: e.message });
        }
    }

    function lay(text, step) {
        let out = '';
        let depth = 0;
        let last = '';
        const line = () => (step === '' ? '' : '\n' + step.repeat(depth));
        walk(text, (kind, from, to) => {
            const piece = text.slice(from, to);
            if (kind === 'close') {
                depth--;
                if (last !== 'open') out += line();
                out += piece;
            } else {
                if (last === 'open' || last === 'comma') out += line();
                out += piece + (kind === 'colon' && step !== '' ? ' ' : '');
                if (kind === 'open') depth++;
            }
            last = kind;
        });
        return out;
    }
    const format = (text, step) => lay(text, step === undefined ? '  ' : step);
    const minify = (text) => lay(text, '');

    /** [{ path, text, name, depth, kind: 'value' | 'object' | 'list', size }] in order, at most `max`. */
    function leaves(text, max) {
        const out = [];
        const at = [];
        let name = null;
        const join = () => at.reduce((path, s) => (typeof s.key === 'number' ? `${path}[${s.key}]` : path === '' ? s.key : `${path}.${s.key}`), '');
        const next = () => {
            const top = at[at.length - 1];
            if (!top) return;
            if (top.list) top.key = top.count++;
            else { top.key = name; top.count++; }
        };
        walk(text, (kind, from, to) => {
            if (kind === 'name') name = JSON.parse(text.slice(from, to));
            else if (kind === 'value' || kind === 'open') {
                next();
                const row = { path: join(), steps: at.map((s) => s.key), name: at.length ? at[at.length - 1].key : '', depth: at.length, text: text.slice(from, Math.min(to, from + 500)), kind: kind === 'value' ? 'value' : text[from] === '[' ? 'list' : 'object' };
                if (out.length < (max || 2000)) out.push(row);
                if (kind === 'open') at.push({ list: text[from] === '[', count: 0, key: null, row });
            } else if (kind === 'close') {
                const done = at.pop();
                done.row.size = done.count;
            }
        });
        return out;
    }

    const api = { mistake, format, minify, leaves };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapJsonText = api;
})(typeof window !== 'undefined' ? window : globalThis);
