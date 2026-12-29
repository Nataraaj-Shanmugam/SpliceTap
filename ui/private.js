/**
 * SpliceTap: the one screen that everything passes on its way out (feature 28).
 *
 *   Private.pass({ title, mask(options) -> { found, warnings, ... } })
 *     resolves what mask() gave with the ticks as they are, or null
 *
 * `mask` is called again whenever a tick or a name of one's own changes.
 */
(function (global) {
    'use strict';

    const { h, put, dialog, ask, send, plural } = global.Kit;

    async function pass({ title, mask, pictures, yes }) {
        const { settings } = (await send({ type: 'getRules' })) || {};
        const names = h('input', { type: 'text', id: 'ownNames', value: ((settings && settings.privateNames) || []).join(', '), placeholder: 'customerRef, branchCode', dir: 'ltr' });
        const off = h('input', { type: 'checkbox', id: 'asItIs' });
        const skip = new Set();
        const list = h('div', { class: 'stack' });
        const own = () => names.value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 100);
        let made = null;
        const seen = new Map(); // kinds found with nothing skipped, so an unticked one stays listed
        function draw() {
            const all = mask({ own: own(), skip: [] });
            seen.clear();
            for (const f of all.found) seen.set(f.kind, f);
            made = off.checked ? mask(null) : skip.size > 0 ? mask({ own: own(), skip: Array.from(skip) }) : all;
            put(list, off.checked ? h('p', { class: 'card bad' }, 'Everything goes out as it is, private values too.')
                : seen.size === 0 ? h('p', {}, 'Nothing private was found by name or by pattern.')
                    : h('fieldset', { class: 'card' }, h('legend', {}, 'Found, and replaced by a stand-in of the same shape'), Array.from(seen.values(), (f) => h('label', { style: 'display:block;padding:2px 0' },
                        h('input', { type: 'checkbox', checked: !skip.has(f.kind), onchange: (e) => { if (e.target.checked) skip.delete(f.kind); else skip.add(f.kind); made = mask({ own: own(), skip: Array.from(skip) }); } }), ` ${f.kind} `, h('span', { class: 'hint' }, `${plural(f.count, 'time')}, ${plural(f.different, 'value')}: ${f.samples.join(', ')}`)))),
            !off.checked && all.warnings && all.warnings.length > 0 && h('p', { class: 'card caution' }, `Left as it is, because a rule matches on it: ${all.warnings.slice(0, 5).map((w) => `${w.value} in "${w.name}"`).join(', ')}${all.warnings.length > 5 ? ` and ${all.warnings.length - 5} more` : ''}.`));
        }
        let timer = null;
        names.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(draw, 300); });
        off.addEventListener('change', draw);
        draw();
        const go = await dialog({
            title: title || 'Before it leaves this computer', body: [list, h('div', { class: 'field' }, h('label', { for: 'ownNames' }, 'Fields of your own to hide'), names, h('span', { class: 'hint' }, 'Names, with commas between them.')),
                h('p', { class: 'hint' }, `Private words inside free text${pictures ? ' or pictures' : ''} are not found: check ${pictures ? 'the pictures and the text' : 'it'} yourself. This lowers the risk; it does not promise that nobody can be recognised.`),
                h('label', {}, off, ' Leave this file as it is')],
            buttons: [{ text: 'Cancel', value: null }, { text: yes || 'Go on', value: true, primary: true }]
        });
        if (!go) return null;
        clearTimeout(timer);
        if (!off.checked) made = mask({ own: own(), skip: Array.from(skip) });
        if (settings && JSON.stringify(own()) !== JSON.stringify(settings.privateNames || [])) ask({ type: 'settingsUpdated', settings: Object.assign({}, settings, { privateNames: own() }) });
        return Object.assign(made, { asItIs: off.checked });
    }

    global.SpliceTapPrivate = { pass };
})(window);
