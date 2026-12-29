/**
 * SpliceTap: differences between two answers, as they are shown for a mock
 * against the real server and for one recording against another (feature 26).
 */
(function (global) {
    'use strict';

    const { h } = global.Kit;
    const KIND = { added: 'New field', gone: 'Gone', type: 'Another type', null: 'Can be null now', maybe: 'Can be missing now', status: 'Status', content: 'Content type', value: 'Value' };

    /** "price: Another type (number, now text)" */
    const say = (d) => `${d.path}: ${KIND[d.kind] || d.kind}${d.from || d.to ? ` (${d.from === '' ? 'nothing' : d.from}, now ${d.to === '' ? 'nothing' : d.to})` : ''}`;

    function list(differences, buttons, more) {
        return h('ul', { class: 'plain stack' }, differences.map((d) => {
            const [path, ...rest] = [d.path, say(d).slice(d.path.length)];
            return h('li', {}, h('div', {}, h('span', { class: 'mono' }, path), rest), h('div', { class: 'bar' }, buttons(d)));
        }), more);
    }

    /** Without what is "always ignored"; a row with nothing left to say goes. */
    function leaveOut(rows, ignored) {
        for (let i = rows.length - 1; i >= 0; i--) {
            const r = rows[i];
            const paths = (ignored && Object.prototype.hasOwnProperty.call(ignored, r.name) && ignored[r.name]) || [];
            const left = r.differences.filter((d) => !paths.includes(d.path));
            if (r.kind === 'changed' && left.length === 0) {
                if (r.slower) r.kind = 'slower';
                else if (r.before !== r.after) r.kind = 'count';
                else { rows.splice(i, 1); continue; }
            }
            r.differences = left;
        }
        return rows;
    }

    global.SpliceTapDifferences = { say, list, leaveOut };
})(typeof window !== 'undefined' ? window : globalThis);
