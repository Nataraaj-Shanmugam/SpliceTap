/**
 * SpliceTap manager, the frame: sections, the state they draw from, and the
 * rule form (src/rule-editor.js) beside them. A section registers itself:
 *   Manager.section('rules', { title, group, draw(main), changed() })
 *
 * Entry points kept from 0.1.0, handed over by the popup and the background:
 *   ?action=new, ?editRule=<id>[&fromCapture=1], and a { url, ts } in storage
 */
(function () {
    'use strict';

    const { h, $, put, send, theme, toast } = window.Kit;

    // Matches the background's handover: a prefill older than this is stale.
    const PREFILL_MAX_AGE_MS = 30000;
    const sections = new Map();
    const state = { rules: [], groups: [], settings: {}, work: null, active: true };
    let shown = null;

    const statusEl = $('status');
    function setStatus(message, kind = 'info') {
        statusEl.textContent = message;
        statusEl.dataset.kind = kind;
    }

    const editor = window.SpliceTapRuleEditor.create({
        // An extension page: no page script to defend the form against, so the
        // shadow root can be open (which also lets accessibility tooling in).
        shadowMode: 'open',
        // PER-63: drafts of an unsaved rule are kept under this key.
        draftKey: 'options',
        side: true,
        onClose({ saved, rule }) {
            document.body.classList.remove('beside');
            if (saved) {
                setStatus(`Saved "${rule && rule.name}"${rule && rule.enabled === false ? ' (switched off: it does nothing until you enable it)' : ''}. You can close this tab, or create another rule.`, 'success');
            } else setStatus('Closed without saving.');
            if (!document.activeElement || document.activeElement === document.body) $('newRuleBtn').focus();
            refresh();
        }
    });

    async function edit(request) {
        // Something typed and not saved is asked about, not lost.
        if (editor.isOpen() && editor.isDirty() && !await window.Kit.confirm('Leave this rule without saving?', 'What you typed is kept as a draft, and offered when you open it again.', 'Leave it')) return false;
        setStatus('');
        editor.open(request || {});
        document.body.classList.toggle('beside', window.matchMedia('(min-width: 1180px)').matches);
        if (shown && sections.get(shown).changed) sections.get(shown).changed();
        return true;
    }

    async function refresh() {
        const [rules, work] = await Promise.all([send({ type: 'getRules' }), send({ type: 'getWork' })]);
        if (!rules || rules.success === false && !rules.rules) {
            setStatus('SpliceTap could not be reached. Reload this tab to try again.', 'error');
            return false;
        }
        Object.assign(state, { rules: rules.rules || [], groups: rules.groups || [], settings: rules.settings || {}, active: rules.active !== false, refused: rules.dnrErrors || {}, storageError: rules.storageError });
        const old = document.getElementById('unreadable');
        if (old) old.remove();
        const cannot = window.Kit.unreadable(rules, refresh);
        if (cannot) $('main').before(cannot);
        if (work && work.success) state.work = work.work;
        theme(state.settings.theme);
        const now = shown && sections.get(shown);
        if (now && now.changed) now.changed();
        return true;
    }

    function show(id, focus) {
        const [name, ...rest] = String(id || 'rules').split('/');
        const section = sections.get(name) || sections.get('rules');
        shown = section.id;
        for (const a of $('nav').querySelectorAll('a')) if (a.hash === '#' + section.id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
        document.title = `${section.title} - SpliceTap`;
        const main = $('main');
        put(main, h('h2', {}, section.title));
        section.draw(main, rest.join('/'));
        if (focus) main.focus();
    }

    /** A context-menu prefill, if one was handed over recently. Consumed once. */
    async function takePrefill() {
        try {
            const { spliceTapPrefill: prefill } = await chrome.storage.local.get('spliceTapPrefill');
            if (!prefill) return null;
            await chrome.storage.local.remove('spliceTapPrefill');
            if (typeof prefill.ts !== 'number' || !prefill.url) return null;
            return Date.now() - prefill.ts > PREFILL_MAX_AGE_MS ? null : prefill.url;
        } catch (error) {
            return null;
        }
    }

    async function start() {
        $('version').textContent = `v${chrome.runtime.getManifest().version}`;
        $('newRuleBtn').addEventListener('click', () => edit({}));
        $('closeTabBtn').addEventListener('click', () => window.close());
        let group = null;
        for (const s of sections.values()) {
            if (s.hidden) continue;
            if (s.group !== group) { group = s.group; if (group) $('nav').append(h('li', { class: 'group' }, group)); }
            $('nav').append(h('li', {}, h('a', { href: '#' + s.id }, s.title)));
        }
        if (!await refresh()) { show('rules'); return; }
        show(window.location.hash.slice(1));
        window.addEventListener('hashchange', () => show(window.location.hash.slice(1), true));
        chrome.runtime.onMessage.addListener((message) => { if (message && message.type === 'workChanged') refresh(); });

        const params = new URLSearchParams(window.location.search);
        const editRuleId = params.get('editRule');
        const prefillUrl = await takePrefill();
        if (prefillUrl) edit({ prefillUrl });
        else if (editRuleId) {
            const rule = state.rules.find((r) => r.id === editRuleId);
            if (rule) edit({ rule, enableOnSave: params.get('fromCapture') === '1' });
            else setStatus('That rule no longer exists — it may have been deleted. You can create a new one instead.', 'error');
        } else if (params.get('action') === 'new') edit({});
    }

    window.Manager = {
        state, editor, edit, refresh, show, setStatus, start,
        section(id, section) { sections.set(id, Object.assign(section, { id })); },
        store: () => import(chrome.runtime.getURL('src/body-store.js')).then((m) => Object.assign({ put: undefined }, { store: new m.BodyStore(), fromBase64: m.fromBase64, toBase64: m.toBase64, sha256: m.sha256 })),
        undo: (answer, text, done) => toast(text, { undo: () => window.Kit.ask({ type: 'undoEdit', undo: answer.undo }).then(refresh).then(done) })
    };
})();
