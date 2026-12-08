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

/** P6-1: what the rule's code receives: 'response' (the request and the real response) or 'request' (the default). */
export function codeInputOf(rule) {
    return rule && rule.response && rule.response.codeInput === 'response' ? 'response' : 'request';
}

const RESPONSE_KEY_SUFFIX = '+response';

/**
 * P6-1: the key a page asks for a rule's code by: codeKey(code), plus a
 * suffix for code that receives the real response (its function takes a
 * second argument, so switching the input must re-register). Must match
 * src/code-bridge.js and src/rule-oracle.js.
 */
export function runKey(code, input) {
    return codeKey(code) + (input === 'response' ? RESPONSE_KEY_SUFFIX : '');
}

/** The list of rules the registration carries, so a parse failure is told apart from stale code. */
export function expectEntry(rules) {
    const pairs = rules.map((rule) => [rule.id, runKey(rule.response.code, codeInputOf(rule))]);
    return `globalThis.__spliceTapCodeBridge && globalThis.__spliceTapCodeBridge.expect(${JSON.stringify(pairs)});`;
}

/**
 * The rule's code as a function in the bridge, keyed by rule id and code.
 * The code is the body of an async function of `request`, as the editor
 * describes it — P6-1: of `request` and `response` when the rule's code
 * receives the real response. (Only then: a parameter named `response`
 * would refuse request code that declares its own `const response`.)
 * Each entry is its own script, so one that does not parse leaves the
 * others defined.
 */
export function codeEntry(rule) {
    const code = rule.response.code;
    const real = codeInputOf(rule) === 'response';
    const params = real ? 'request, response' : 'request';
    const input = real ? ', "response"' : '';
    return `globalThis.__spliceTapCodeBridge && globalThis.__spliceTapCodeBridge.define(${JSON.stringify(rule.id)}, ${JSON.stringify(code)}, async function (${params}) {"use strict";\n${code}\n}${input});`;
}

export function codeRules(rules, isEffective) {
    return (Array.isArray(rules) ? rules : []).filter((rule) => rule && rule.enabled
        && (rule.type || 'mock') === 'mock'
        && rule.response && rule.response.mode === 'code'
        && typeof rule.response.code === 'string' && rule.response.code.trim() !== ''
        && (typeof isEffective !== 'function' || isEffective(rule)));
}

/** The code rules the registration should carry for this state. */
export function wantedCodeRules({ rules, active, settings, isEffective }) {
    return active !== false && settings && settings.allowCodeResponses === true
        ? codeRules(rules, isEffective)
        : [];
}

/** What a registration carries, as one string: unchanged means nothing to do. */
export function codeSignature(wanted) {
    return wanted.map((rule) => `${rule.id}:${runKey(rule.response.code, codeInputOf(rule))}`).join('|');
}

/**
 * Bring the registration in line with the state. Resolves
 * { available, registered, signature } — registered: how many rules' code it
 * carries. With `lastSignature` equal to what the state calls for, nothing is
 * re-registered (unchanged: true).
 */
export async function syncCodeResponses({ rules, active, settings, isEffective, lastSignature }) {
    const wanted = wantedCodeRules({ rules, active, settings, isEffective });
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
        await Promise.all((tabs || []).map((tab) => api.execute({
            target: { tabId: tab.id, allFrames: true },
            world: 'USER_SCRIPT',
            injectImmediately: true,
            js
        }).catch(() => {})));
    }
    return { available: true, registered: wanted.length, signature };
}
