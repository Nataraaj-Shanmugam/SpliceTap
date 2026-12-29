/**
 * SpliceTap: what the side panel, the manager and the check screen are built
 * from. Plain DOM; every text goes in as text, never as HTML.
 */
(function (global) {
    'use strict';

    /** h('button', { class: 'btn', onclick }, 'Save') */
    function h(tag, attrs, ...children) {
        const el = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs || {})) {
            if (value === undefined || value === null || value === false) continue;
            if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
            else if (key === 'value') el.value = value;
            else if (key === 'checked' || key === 'disabled' || key === 'indeterminate') el[key] = value === true;
            else if (key === 'data') Object.assign(el.dataset, value);
            else el.setAttribute(key, value === true ? '' : value);
        }
        for (const child of children.flat(3)) if (child !== undefined && child !== null && child !== false) el.append(child);
        return el;
    }
    const $ = (id) => document.getElementById(id);
    const put = (el, ...children) => { el.replaceChildren(...children.flat(3).filter((c) => c !== undefined && c !== null && c !== false)); return el; };

    let ids = 0;
    const uid = (prefix) => `${prefix || 'k'}-${++ids}`;

    // --- The background --------------------------------------------------------------------

    /** Ask the background. Its refusals come back as { success: false, error }. */
    async function send(message) {
        let last = null;
        // The worker may be just starting.
        for (let i = 0; i < 3; i++) {
            try {
                const answer = await chrome.runtime.sendMessage(message);
                if (answer !== undefined) return answer;
            } catch (error) {
                last = error;
                if (!/Receiving end|Could not establish|message port closed/i.test(String(error && error.message))) break;
            }
            await new Promise((resolve) => setTimeout(resolve, 150 * (i + 1)));
        }
        return { success: false, error: `SpliceTap could not be reached${last ? `: ${last.message}` : ''}` };
    }
    /** The same, saying what went wrong. Resolves the answer, or null. */
    async function ask(message) {
        const answer = await send(message);
        if (!answer || answer.success === false) {
            toast((answer && answer.error) || 'That did not work', { bad: true });
            return null;
        }
        if (answer.dnrWarning) toast(answer.dnrWarning, { bad: true });
        return answer;
    }

    // --- Theme --------------------------------------------------------------------------------

    function theme(setting) {
        const wanted = setting === 'dark' || setting === 'light' ? setting : global.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        document.body.classList.toggle('theme-light', wanted === 'light');
        document.body.classList.toggle('theme-dark', wanted === 'dark');
        try { global.localStorage.setItem('tm-theme', wanted); } catch (e) { /* cosmetic */ }
    }
    (function early() {
        try {
            const kept = global.localStorage.getItem('tm-theme');
            if (kept && document.body) theme(kept);
        } catch (e) { /* cosmetic */ }
    })();

    // --- Said to the person -----------------------------------------------------------------------

    let box = null;
    /** A line at the foot of the page. options: { bad, undo: () => {}, undoText, stay } */
    function toast(text, options) {
        const o = options || {};
        if (!box) document.body.append(box = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }));
        const line = h('div', { class: 'toast' + (o.bad ? ' bad' : '') }, h('span', {}, text),
            o.undo && h('button', { type: 'button', class: 'btn', onclick: () => { line.remove(); o.undo(); } }, o.undoText || 'Undo'),
            h('button', { type: 'button', class: 'btn quiet', 'aria-label': 'Close this message', onclick: () => line.remove() }, '×'));
        box.append(line);
        // Beside an open dialog nothing can be pressed: then it is said in it.
        const over = Array.from(document.querySelectorAll('dialog[open]')).pop();
        if (over && !over.contains(box)) over.append(box);
        while (box.children.length > 3) box.firstChild.remove();
        if (!o.stay) setTimeout(() => { if (!line.contains(document.activeElement) && !line.matches(':hover')) line.remove(); else setTimeout(() => line.remove(), 10000); }, o.undo ? 12000 : o.bad ? 9000 : 5000);
        return line;
    }

    /**
     * A dialog. buttons: [{ text, value, primary, danger, check: () => bool }].
     * Resolves the pressed button's value; null for Escape and Cancel.
     */
    function dialog({ title, body, buttons, wide }) {
        return new Promise((resolve) => {
            const id = uid('dialog');
            const back = document.activeElement;
            let result = null;
            const d = h('dialog', { 'aria-labelledby': id, style: wide ? 'width:min(900px, calc(100vw - 24px))' : null }, h('h2', { id }, title), h('div', { class: 'stack' }, body),
                h('div', { class: 'foot' }, (buttons || [{ text: 'Close', value: null }]).map((b) => h('button', {
                    type: 'button', class: `btn${b.primary ? ' primary' : ''}${b.danger ? ' danger' : ''}`,
                    onclick: async () => {
                        const value = b.check ? await b.check() : b.value;
                        if (b.check && value === false) return;
                        result = value === undefined ? b.value : value;
                        d.close();
                    }
                }, b.text))));
            d.addEventListener('close', () => {
                if (box && d.contains(box)) (Array.from(document.querySelectorAll('dialog[open]')).pop() || document.body).append(box);
                d.remove();
                if (back && back.isConnected) back.focus();
                resolve(result);
            });
            document.body.append(d);
            d.showModal();
            if (box && box.children.length > 0) d.append(box);
        });
    }
    const confirm = (title, text, yes, danger) => dialog({ title, body: h('p', {}, text), buttons: [{ text: 'Cancel', value: null }, { text: yes || 'Yes', value: true, primary: !danger, danger }] });
    /** One line of text, or null. */
    async function prompt(title, label, value, options) {
        const o = options || {};
        const id = uid('prompt');
        const input = h(o.long ? 'textarea' : 'input', Object.assign({ id, value: value || '', maxlength: o.max }, o.long ? { rows: 6 } : { type: 'text' }));
        const promise = dialog({ title, body: h('div', { class: 'field' }, h('label', { for: id }, label), input, o.hint && h('span', { class: 'hint' }, o.hint)), buttons: [{ text: 'Cancel', value: null }, { text: o.yes || 'Save', primary: true, check: () => (input.value.trim() === '' && !o.empty ? (input.focus(), false) : input.value) }] });
        input.focus();
        input.select();
        if (!o.long) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.closest('dialog').querySelector('.primary').click(); } });
        return promise;
    }

    /**
     * Draws `el` anew with fn, unless someone is in the middle of using it (a
     * button is down, or a menu in it is open): then right after that. Lists
     * here change with every call a page makes, and a menu must not vanish
     * under the pointer.
     */
    const waiting = new Map();
    let down = false;
    const inUse = (el) => (down || !!el.querySelector('[role="menu"]:not([hidden])')) && el.isConnected;
    function still(el, fn) {
        if (inUse(el)) { waiting.set(el, fn); return; }
        waiting.delete(el);
        fn();
    }
    const settle = () => setTimeout(() => { for (const [el, fn] of Array.from(waiting)) still(el, fn); }, 0);
    document.addEventListener('pointerdown', () => { down = true; }, true);
    for (const type of ['pointerup', 'pointercancel', 'dragend']) document.addEventListener(type, () => { down = false; settle(); }, true);
    global.addEventListener('blur', () => { down = false; settle(); });

    /**
     * A button with a menu. items: () => [{ text, run, group, checked, disabled } | null], asked for on opening.
     */
    function menu(label, items, options) {
        const o = options || {};
        const button = h('button', { type: 'button', class: o.class || 'btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': o.name }, label);
        // In the top layer, so that no list or dialog it is in cuts it off.
        const list = h('div', { role: 'menu', popover: 'manual', hidden: true });
        list.setAttribute('aria-label', o.name || (typeof label === 'string' ? label : 'Menu'));
        const wrap = h('span', { class: 'menu' }, button, list);
        const all = () => Array.from(list.querySelectorAll('[role^="menuitem"]:not(:disabled)'));
        function close(focus) {
            if (list.hidden) return;
            if (list.hidePopover && list.isConnected) list.hidePopover();
            list.hidden = true;
            button.setAttribute('aria-expanded', 'false');
            document.removeEventListener('pointerdown', outside, true);
            document.removeEventListener('scroll', moved, true);
            global.removeEventListener('resize', moved);
            if (focus) button.focus();
            settle();
        }
        const outside = (e) => { if (!wrap.contains(e.target)) close(false); };
        // What it hangs on has moved away from under it.
        // A scroll that ended before it opened is told of a moment later, and moves nothing.
        let stood = 0;
        const moved = (e) => { if (!list.contains(e.target) && (e.type !== 'scroll' || Math.abs(button.getBoundingClientRect().top - stood) >= 1)) close(list.contains(document.activeElement)); };
        /** Under its button, or over it where there is more room; always whole on the screen. */
        function place() {
            const b = button.getBoundingClientRect();
            const under = global.innerHeight - b.bottom - 8;
            const over = b.top - 8;
            const up = list.scrollHeight > under && over > under;
            list.style.maxHeight = `${Math.max(120, Math.min(up ? over : under, 520))}px`;
            const { width, height } = list.getBoundingClientRect();
            list.style.top = `${Math.max(4, up ? b.top - height - 2 : b.bottom + 2)}px`;
            list.style.left = `${Math.max(4, Math.min(o.left ? b.left : b.right - width, global.innerWidth - width - 4))}px`;
        }
        function open() {
            const rows = [];
            let group = null;
            for (const item of items().filter(Boolean)) {
                if (item.group && item.group !== group) rows.push(h('div', { class: 'group', role: 'presentation' }, item.group));
                group = item.group || null;
                rows.push(h('button', {
                    type: 'button', role: item.checked === undefined ? 'menuitem' : 'menuitemcheckbox', 'aria-checked': item.checked === undefined ? null : String(!!item.checked), tabindex: '-1', disabled: item.disabled === true, title: item.title,
                    onclick: () => { close(true); item.run(); }
                }, (item.checked ? '✓ ' : '') + item.text));
            }
            put(list, rows);
            list.hidden = false;
            button.setAttribute('aria-expanded', 'true');
            document.addEventListener('pointerdown', outside, true);
            if (list.showPopover) list.showPopover();
            place();
            stood = button.getBoundingClientRect().top;
            document.addEventListener('scroll', moved, true);
            global.addEventListener('resize', moved);
            if (all()[0]) all()[0].focus({ preventScroll: true });
        }
        button.addEventListener('click', () => (list.hidden ? open() : close(true)));
        wrap.addEventListener('keydown', (e) => {
            if (list.hidden) { if (e.key === 'ArrowDown') { e.preventDefault(); open(); } return; }
            const now = all();
            const at = now.indexOf(document.activeElement);
            const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: now.length - 1 }[e.key];
            if (to !== undefined) { e.preventDefault(); if (now.length) now[(to + now.length) % now.length].focus(); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
            else if (e.key === 'Tab') close(false);
            else if (e.key.length === 1) { const hit = now.find((b, i) => i > at && b.textContent.toLowerCase().startsWith(e.key.toLowerCase())) || now.find((b) => b.textContent.toLowerCase().startsWith(e.key.toLowerCase())); if (hit) hit.focus(); }
        });
        wrap.button = button;
        return wrap;
    }

    /** tabs([{ id, text, panel }]): ids are of the panels. Returns { el, show(id), current } */
    function tabs(list, label, onShow) {
        const buttons = list.map((t) => h('button', { type: 'button', role: 'tab', id: 'tab-' + t.id, 'aria-controls': t.id, class: 'btn quiet tab' }, t.text));
        const el = h('div', { role: 'tablist', 'aria-label': label, class: 'bar tabs' }, buttons);
        const api = { el, current: null, button: (id) => buttons[list.findIndex((t) => t.id === id)], show };
        function show(id, focus) {
            api.current = id;
            list.forEach((t, i) => {
                const on = t.id === id;
                buttons[i].setAttribute('aria-selected', String(on));
                buttons[i].setAttribute('aria-pressed', String(on));
                buttons[i].removeAttribute('aria-pressed');
                buttons[i].tabIndex = on ? 0 : -1;
                $(t.id).hidden = !on;
                $(t.id).setAttribute('role', 'tabpanel');
                $(t.id).setAttribute('aria-labelledby', 'tab-' + t.id);
                if (on && focus) buttons[i].focus();
            });
            if (onShow) onShow(id);
        }
        buttons.forEach((b, i) => {
            b.addEventListener('click', () => show(list[i].id));
            b.addEventListener('keydown', (e) => {
                const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: list.length - 1 }[e.key];
                if (to === undefined) return;
                e.preventDefault();
                show(list[(to + list.length) % list.length].id, true);
            });
        });
        return api;
    }

    /**
     * A long list, only the rows in view drawn. Rows have one height.
     * options: { height, render(i) -> element, count }
     */
    function windowed(scroller, options) {
        const space = h('div', { style: 'position:relative' });
        put(scroller, space);
        let count = 0;
        let drawn = '';
        function draw(force) {
            const height = options.height;
            const from = Math.max(0, Math.floor(scroller.scrollTop / height) - 6);
            const to = Math.min(count, Math.ceil((scroller.scrollTop + (scroller.clientHeight || 600)) / height) + 6);
            const key = `${from}-${to}`;
            if (!force && key === drawn) return;
            drawn = key;
            const focused = space.contains(document.activeElement) ? document.activeElement.closest('[data-i]') : null;
            const at = focused ? focused.dataset.k : null;
            const inner = focused && document.activeElement !== focused ? document.activeElement.dataset.part : null;
            const rows = [];
            for (let i = from; i < to; i++) {
                const row = options.render(i);
                row.dataset.i = i;
                row.dataset.k = options.key ? options.key(i) : i; // what focus stays with
                row.style.position = 'absolute';
                row.style.top = i * height + 'px';
                row.style.height = height + 'px';
                row.style.left = '0';
                row.style.right = '0';
                rows.push(row);
            }
            put(space, rows);
            if (at !== null) {
                const row = rows.find((r) => r.dataset.k === at);
                const again = row && (inner ? row.querySelector(`[data-part="${inner}"]`) : row);
                if (again) again.focus({ preventScroll: true });
            }
        }
        scroller.addEventListener('scroll', () => draw(false), { passive: true });
        global.addEventListener('resize', () => draw(true));
        return {
            set(n) { count = n; still(space, () => { space.style.height = count * options.height + 'px'; draw(true); }); },
            draw: () => still(space, () => draw(true)),
            reveal(i) {
                const top = i * options.height;
                if (top < scroller.scrollTop) scroller.scrollTop = top;
                else if (top + options.height > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = top + options.height - scroller.clientHeight;
                draw(true);
            },
            row: (i) => space.querySelector(`[data-i="${i}"]`)
        };
    }

    // --- Files and text -----------------------------------------------------------------------------

    /** Hand the person a file. */
    function save(name, content, type) {
        const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type: type || 'application/json' }));
        const a = h('a', { href: url, download: name });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
    async function copy(text, what) {
        try {
            await global.navigator.clipboard.writeText(text);
        } catch (e) {
            const area = h('textarea', { value: text, style: 'position:fixed;top:0;opacity:0' });
            document.body.append(area);
            area.select();
            document.execCommand('copy');
            area.remove();
        }
        toast(`${what || 'Copied'}`);
    }

    const size = (n) => (n < 1024 ? `${n} bytes` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
    const time = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const day = (at) => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many || one + 's'}`;
    const hostOf = (url) => { try { return new URL(url).host; } catch (e) { return ''; } };
    const pathOf = (url) => { try { const u = new URL(url); return u.pathname + u.search; } catch (e) { return String(url); } };

    /** The stored rules cannot be read: said, with the last backup in place of an empty list (feature 35). Null when all is well. */
    function unreadable(state, done) {
        if (!state || !state.storageError) return null;
        const last = state.storageBackup;
        return h('section', { class: 'card bad stack', role: 'alert', id: 'unreadable' }, h('strong', {}, 'Your rules cannot be read'), h('p', {}, state.storageError),
            last ? h('p', {}, `There is a backup from ${day(last.at)}, with ${plural(last.rules, 'rule')}. What is stored now is kept aside.`) : h('p', {}, 'There is no backup to go back to. Nothing was deleted.'),
            last && h('div', {}, h('button', { type: 'button', class: 'btn primary', onclick: async () => { if (await ask({ type: 'restoreLastBackup' })) { toast('The backup is in use.'); done(); } } }, 'Use the backup')));
    }

    global.Kit = { unreadable, h, $, put, uid, send, ask, theme, toast, dialog, confirm, prompt, menu, still, tabs, windowed, save, copy, size, time, day, plural, hostOf, pathOf };
})(window);
