/**
 * SpliceTap: what a rule from someone else can do (features 29 and 32; UMD,
 * pure).
 *
 * Red is only for three things: it sends calls to another address, it runs
 * code, it acts on every site. Everything else worth knowing is a plain note,
 * or people stop reading.
 */
(function (global) {
    'use strict';

    const Matcher = global.SpliceTapMatcher || (typeof require === 'function' ? require('./matcher') : null);

    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const answersOf = (rule) => (isObject(rule.response) ? [rule.response].concat(Array.isArray(rule.response.variants) ? rule.response.variants : []) : []);

    /** Every piece of code in a rule, whichever answer is in use. */
    function codesOf(rule) {
        const out = [];
        for (const r of answersOf(rule)) if (isObject(r) && r.mode === 'code' && typeof r.code === 'string' && !out.includes(r.code)) out.push(r.code);
        const b = rule.requestBody;
        if (isObject(b) && b.mode === 'code' && typeof b.code === 'string' && !out.includes(b.code)) out.push(b.code);
        return out;
    }

    const codeKey = (code) => 'code:' + code;
    const linkKey = (destination) => 'link:' + String(destination).toLowerCase().replace(/\/+$/, '');

    // An address of its own: with a scheme, or one of the ways a browser reads
    // "the same scheme, another host". A path on the same site stays there.
    const leavesSite = (to) => typeof to === 'string' && to !== '' && !/^\/(?![/\\])/.test(to);

    /** The one host this rule can act on, or null when it cannot be told for certain. */
    function sureHost(rule) {
        const m = isObject(rule.match) ? rule.match : {};
        const url = String(m.url || '');
        const regex = url.length > 2 && url.startsWith('/') && /\/[a-z]*$/.test(url) && url.lastIndexOf('/') > 0;
        const found = regex
            ? (url.includes('|') ? null : /^\/\^https?\??:(?:\\?\/){2}((?:[\w-]|\\\.|:)+)\\?\//.exec(url))
            : /^\*?(?:\*|https?):\/\/((?:{{env\.[\w-]+}}|[\w.-]+|\[[\da-f:]+\])(?::\d+)?)(?:[/?#]|$)/i.exec(url) || /^({{env\.[\w-]+}})(?:[/?#]|$)/.exec(url);
        if (found) return found[1].replace(/\\/g, '').toLowerCase();
        const host = isObject(m.parts) && isObject(m.parts.host) ? m.parts.host : null;
        if (host && (host.op === undefined || host.op === 'equals') && typeof host.value === 'string') return host.value.toLowerCase();
        return Array.isArray(m.pageDomains) && m.pageDomains.length === 1 ? String(m.pageDomains[0]).toLowerCase() : null;
    }

    // Text put into an address that cannot name another host by itself.
    const plainPiece = (text) => !/[:.@%\\]|{{|[^\x20-\x7e]/.test(text) && !/^\W*(?:localhost|0x[\da-f]+|\d{6,})\W*$/i.test(text);

    /** Where a rule sends calls, as the keys approval is kept under. */
    function linksOf(rule) {
        const own = sureHost(rule);
        const elsewhere = (to) => leavesSite(to) && (own === null || hostOf(to).toLowerCase() !== own);
        const out = [];
        for (const r of answersOf(rule)) {
            if (!isObject(r) || !isObject(r.headers)) continue;
            // An answer that sends the page on.
            for (const [name, value] of Object.entries(r.headers)) {
                if (/^location$/i.test(name) && elsewhere(value)) out.push(value);
                if (/^refresh$/i.test(name)) out.push(String(value));
            }
        }
        const r = rule.redirect;
        if (rule.type === 'redirect' && isObject(r)) {
            if (elsewhere(r.destination)) out.push(r.destination);
            if (Array.isArray(r.replace)) for (const pair of r.replace) if (isObject(pair) && !plainPiece(String(pair.with || ''))) out.push(String(pair.with));
        }
        return Array.from(new Set(out));
    }

    /** What must be approved before this rule acts. */
    const waitKeys = (rule) => codesOf(rule).map(codeKey).concat(linksOf(rule).map(linkKey));

    function hostOf(address) {
        const text = /^[/\\]{2}/.test(address) ? 'https:' + address : String(address);
        try { return new URL(text).host; } catch (e) { return text.replace(/^[a-z]+:[/\\]*/i, '').split(/[/\\?#]/)[0]; }
    }

    /** The site a rule is for, as people say it, or null for any. */
    function placeOf(rule) {
        const m = rule.match || {};
        if (Array.isArray(m.pageDomains) && m.pageDomains.length > 0) return m.pageDomains.join(', ');
        const host = isObject(m.parts) && isObject(m.parts.host) ? m.parts.host.value : null;
        if (host) return host;
        const url = String(m.url || '');
        const plain = url.startsWith('/') && url.endsWith('/') && url.length > 2 ? url.slice(1, -1).replace(/\\([/.?])/g, '$1').replace(/^\^/, '') : url;
        const found = /(?:^|\/\/|\*|\.|\()((?:{{env\.[\w-]+}}|[\w-]+(?:\.[\w-]+)+|localhost)(?::\d+)?)/.exec(plain);
        return found ? found[1] : null;
    }

    /** Would it act on a site it could not know of? */
    function everySite(rule) {
        const m = rule.match;
        if (!isObject(m) || (Array.isArray(m.pageDomains) && m.pageDomains.length > 0)) return false;
        const open = { url: m.url, method: '*' };
        if (m.parts) open.parts = m.parts;
        if (m.caseSensitive) open.caseSensitive = true;
        try {
            return ['https://q7x-one.example/zz91/kk?p=5', 'http://other-two.test/'].every((url) => Matcher.findMatchingRule([{ enabled: true, type: 'mock', match: open }], { url, method: 'GET', headers: {} }) !== null);
        } catch (e) {
            return false;
        }
    }

    const WHO = /^(?:authorization|cookie|origin|referer|x-forwarded-.*|host)$/i;

    /**
     * { red: [{ kind: 'sends' | 'code' | 'everywhere', text, code?, key? }], notes: [text] }
     * `values`: { name: { environment: value } } from the file, to say where {{env.x}} goes.
     */
    function review(rule, options) {
        const values = (options && options.values) || {};
        const red = [];
        const notes = [];
        const place = placeOf(rule);
        const spelled = (text) => String(text).replace(/{{env\.([\w-]+)}}/g, (whole, name) => {
            const known = isObject(values[name]) ? Array.from(new Set(Object.values(values[name]).filter((v) => v !== ''))) : [];
            return known.length > 0 ? known.map((v) => (known.length > 1 ? hostOf(v) : v)).join(' or ') : whole;
        });
        for (const to of linksOf(rule)) {
            const host = hostOf(spelled(to));
            const whole = /^(?:[a-z][\w+.-]*:|[/\\]{2}|{{|[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?:[:/]|$))/i.test(to);
            red.push({ kind: 'sends', key: linkKey(to), text: whole ? `Sends calls from ${place || 'any site'} to ${host}` : `Can send calls from ${place || 'any site'} to another address: puts "${to.slice(0, 100)}" into it` });
        }
        for (const code of codesOf(rule)) red.push({ kind: 'code', key: codeKey(code), code, text: 'Runs code' });
        if (everySite(rule)) red.push({ kind: 'everywhere', text: 'Acts on every site' });

        const mod = isObject(rule.headersMod) ? rule.headersMod : {};
        const list = (ops) => (Array.isArray(ops) ? ops.filter((op) => isObject(op) && typeof op.name === 'string') : []);
        const say = (ops, what) => {
            const names = (test) => ops.filter(test).map((op) => op.name).join(', ');
            const set = names((op) => op.op !== 'remove');
            const gone = names((op) => op.op === 'remove');
            if (set) notes.push(`Sets ${what}: ${set}`);
            if (gone) notes.push(`Removes ${what}: ${gone}`);
        };
        say(list(mod.request), 'request headers');
        say(list(mod.response), 'response headers');
        if (list(mod.request).some((op) => WHO.test(op.name))) notes.push('One of them says who you are, or where the call comes from');
        if (rule.type === 'queryparams') notes.push('Changes the query of calls');
        if (rule.type === 'requestBody') notes.push('Changes what the page sends');
        if (rule.type === 'block') notes.push('Stops calls');
        if (rule.type === 'socket') notes.push('Acts on live connections');
        if (Array.isArray(rule.match && rule.match.resourceTypes) && rule.match.resourceTypes.some((t) => /document|script/.test(t))) notes.push('Acts on pages or scripts too, not only on calls');
        if (rule.always === true) notes.push('Acts with every scenario');
        return { red, notes };
    }

    const api = { review, waitKeys, codesOf, linksOf, codeKey, linkKey, sureHost, placeOf, everySite };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapRuleReview = api;
})(typeof window !== 'undefined' ? window : globalThis);
