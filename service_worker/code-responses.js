/**
 * SWS-4: code responses through Chrome's User Scripts API.
 *
 * Registers src/code-bridge.js plus one entry per enabled code-response rule
 * as a single user script in the USER_SCRIPT world, on every page and frame
 * at document_start, and — where Chrome has userScripts.execute — runs the
 * same into tabs already open, so an edit applies without a reload. Nothing
 * is registered while code responses are off in Settings, SpliceTap is off,
 * or no rule uses one.
 *
 * Chrome exposes chrome.userScripts only once the user has turned on "Allow
 * User Scripts" for SpliceTap (chrome://extensions, the extension's details;
 * Developer mode before Chrome 138). Until then code responses are not
 * served, and the interceptor says why in the log.
 */

export const CODE_SCRIPT_ID = 'splicetap-code-responses';
export const BRIDGE_FILE = 'src/code-bridge.js';

/** Whether this browser lets SpliceTap register user scripts right now. */
export async function userScriptsAvailable() {
    try {
        if (!chrome.userScripts || typeof chrome.userScripts.getScripts !== 'function') return false;
        await chrome.userScripts.getScripts();
        return true;
    } catch (e) {
        return false;
    }
}

/** FNV-1a, 32-bit, as 8 hex digits. Must match src/code-bridge.js and content/injected.js. */
export function codeKey(text) {
    let hash = 0x811c9dc5;
    const str = String(text);
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return ('0000000' + hash.toString(16)).slice(-8);
}

/** The list of rules the registration carries, so a parse failure is told apart from stale code. */
export function expectEntry(rules) {
    const pairs = rules.map((rule) => [rule.id, codeKey(rule.response.code)]);
    return `globalThis.__spliceTapCodeBridge && globalThis.__spliceTapCodeBridge.expect(${JSON.stringify(pairs)});`;
}

/**
 * The rule's code as a function in the bridge, keyed by rule id and code.
 * The code is the body of an async function of `request`, as the editor
 * describes it. Each entry is its own script, so one that does not parse
 * leaves the others defined.
 */
export function codeEntry(rule) {
    const code = rule.response.code;
    return `globalThis.__spliceTapCodeBridge && globalThis.__spliceTapCodeBridge.define(${JSON.stringify(rule.id)}, ${JSON.stringify(code)}, async function (request, response) {"use strict";\n${code}\n});`;
}

/**
 * Every piece of code the effective rules carry, as { id, response: { code } }:
 * a code response, the code of each named answer (feature 9) and code that
 * rewrites a request (feature 11). `allowed(rule, code)` may refuse a piece
 * (code that came in a file waits for approval, feature 32).
 */
export function codeRules(rules, isEffective, allowed) {
    const out = [];
    const add = (rule, code) => {
        if (typeof code !== 'string' || code.trim() === '') return;
        if (out.some((piece) => piece.id === rule.id && piece.response.code === code)) return; // one piece, however many tabs use it
        if (typeof allowed === 'function' && !allowed(rule, code)) return;
        out.push({ id: rule.id, response: { code } });
    };
    for (const rule of Array.isArray(rules) ? rules : []) {
        if (!rule || !rule.enabled || (typeof isEffective === 'function' && !isEffective(rule))) continue;
        const type = rule.type || 'mock';
        if (type === 'requestBody' && rule.requestBody && rule.requestBody.mode === 'code') add(rule, rule.requestBody.code);
        if (type !== 'mock' || !rule.response) continue;
        if (rule.response.mode === 'code') add(rule, rule.response.code);
        for (const variant of Array.isArray(rule.response.variants) ? rule.response.variants : []) {
            if (variant && variant.mode === 'code') add(rule, variant.code);
        }
    }
    return out;
}

/** The code rules the registration should carry for this state. */
export function wantedCodeRules({ rules, active, settings, isEffective, allowed }) {
    return active !== false && settings && settings.allowCodeResponses === true
        ? codeRules(rules, isEffective, allowed)
        : [];
}

/** What a registration carries, as one string: unchanged means nothing to do. */
export function codeSignature(wanted) {
    return wanted.map((rule) => `${rule.id}:${codeKey(rule.response.code)}`).join('|');
}

/**
 * Bring the registration in line with the state. Resolves
 * { available, registered, signature } — registered: how many rules' code it
 * carries. With `lastSignature` equal to what the state calls for, nothing is
 * re-registered (unchanged: true).
 */
export async function syncCodeResponses({ rules, active, settings, isEffective, allowed, lastSignature }) {
    const wanted = wantedCodeRules({ rules, active, settings, isEffective, allowed });
    const signature = codeSignature(wanted);
    // Every state change asks; an unchanged one costs no call into Chrome.
    if (lastSignature !== undefined && lastSignature !== null && lastSignature === signature && chrome.userScripts) {
        return { available: true, registered: wanted.length, signature, unchanged: true };
    }
    if (!(await userScriptsAvailable())) return { available: false, registered: 0, signature: null };
    const api = chrome.userScripts;
    try {
        const existing = await api.getScripts({ ids: [CODE_SCRIPT_ID] });
        if (existing && existing.length) await api.unregister({ ids: [CODE_SCRIPT_ID] });
    } catch (e) {
        // nothing registered
    }
    if (wanted.length === 0) return { available: true, registered: 0, signature };

    const js = [{ file: BRIDGE_FILE }, { code: expectEntry(wanted) }]
        .concat(wanted.map((rule) => ({ code: codeEntry(rule) })));
    try {
        await api.register([{
            id: CODE_SCRIPT_ID,
            matches: ['<all_urls>'],
            allFrames: true,
            runAt: 'document_start',
            world: 'USER_SCRIPT',
            js
        }]);
    } catch (error) {
        return { available: true, registered: 0, signature: null, error: String(error && error.message || error) };
    }

    // Tabs already open get the same now (Chrome 135+), so an edit applies
    // without a reload. Best effort: a tab that cannot take it (a chrome://
    // page, one closing) is skipped; its next load has the registration.
    if (typeof api.execute === 'function' && chrome.tabs && chrome.tabs.query) {
        let tabs = [];
        try {
            tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
        } catch (e) {
            tabs = [];
        }
        const give = (tab) => api.execute({ target: { tabId: tab.id, allFrames: true }, world: 'USER_SCRIPT', injectImmediately: true, js });
        // A tab in the middle of a load can refuse it: once more, a moment later. Given twice is the same as once.
        await Promise.all((tabs || []).map((tab) => give(tab).catch(() => new Promise((resolve) => setTimeout(resolve, 300)).then(() => give(tab)).catch(() => {}))));
    }
    return { available: true, registered: wanted.length, signature };
}
