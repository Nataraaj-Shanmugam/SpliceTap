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

    /** Where a rule sends calls, as the keys approval is kept under. */
    function linksOf(rule) {
        const r = rule.redirect;
        if (rule.type !== 'redirect' || !isObject(r)) return [];
        const out = [];
        // A path on the same site stays there.
        if (typeof r.destination === 'string' && r.destination !== '' && !r.destination.startsWith('/')) out.push(r.destination);
        if (Array.isArray(r.replace)) for (const pair of r.replace) if (isObject(pair) && /[:.]|{{/.test(String(pair.with || ''))) out.push(String(pair.with));
        return out;
    }

    /** What must be approved before this rule acts. */
    const waitKeys = (rule) => codesOf(rule).map(codeKey).concat(linksOf(rule).map(linkKey));

    function hostOf(address) {
        try { return new URL(address).host; } catch (e) { return String(address).replace(/^[a-z]+:\/\//i, '').split('/')[0]; }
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
            if (place !== null && host.toLowerCase() === String(place).toLowerCase()) continue;
            red.push({ kind: 'sends', key: linkKey(to), text: `Sends calls from ${place || 'any site'} to ${host}` });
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

    const api = { review, waitKeys, codesOf, linksOf, codeKey, linkKey, placeOf, everySite };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapRuleReview = api;
})(typeof window !== 'undefined' ? window : globalThis);
