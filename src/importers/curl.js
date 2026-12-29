/**
 * SpliceTap: a cURL command (feature 32; UMD). As "Copy as cURL" writes it in
 * Chrome (bash and cmd), Firefox, Safari and Postman.
 *
 * A command says what is asked, never what was answered: the rule it becomes
 * has an empty answer to fill in.
 */
(function (global) {
    'use strict';

    const FromCalls = global.SpliceTapFromCalls || (typeof require === 'function' ? require('../from-calls') : null);

    /** The words of a command line: quotes, $'...', and lines continued with \ or ^. */
    function words(source) {
        const cmd = /\^\r?\n|\^"/.test(source);
        const text = cmd ? source.replace(/\^\r?\n/g, ' ').replace(/\^(.)/g, '$1') : source.replace(/\\\r?\n/g, ' ');
        const out = [];
        let word = null;
        const ANSI = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', a: '\x07', e: '\x1b', 0: '\0' };
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (c === "'" || (c === '$' && text[i + 1] === "'" && word === null)) {
                const ansi = c === '$';
                if (ansi) i++;
                word = word || '';
                for (i++; i < text.length && text[i] !== "'"; i++) {
                    if (!ansi || text[i] !== '\\') { word += text[i]; continue; }
                    i++;
                    const hex = /^(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/.exec(text.slice(i, i + 5));
                    if (hex) {
                        word += String.fromCharCode(parseInt(hex[1] || hex[2], 16));
                        i += hex[0].length - 1;
                    } else word += ANSI[text[i]] !== undefined ? ANSI[text[i]] : text[i];
                }
            } else if (c === '"') {
                word = word || '';
                for (i++; i < text.length && text[i] !== '"'; i++) {
                    if (text[i] === '\\' && /["\\$`\n]/.test(text[i + 1] || '')) i++;
                    word += text[i];
                }
            } else if (/\s/.test(c)) {
                if (word !== null) out.push(word);
                word = null;
            } else if (c === '\\' && i + 1 < text.length) {
                word = (word || '') + text[++i];
            } else if ((c === ';' || c === '|' || c === '&') && word === null) {
                break; // the next command
            } else word = (word || '') + c;
        }
        if (word !== null) out.push(word);
        return out;
    }

    // Options that take a value and say nothing about which call it is.
    const TAKES = new Set(['-o', '--output', '-A', '--user-agent', '-e', '--referer', '-u', '--user', '-x', '--proxy', '-m', '--max-time', '--connect-timeout', '-w', '--write-out', '-c', '--cookie-jar', '-E', '--cert', '--key', '--cacert', '--resolve', '-T', '--upload-file', '--retry', '-r', '--range', '-K', '--config']);

    function parse(text) {
        const list = words(String(text).trim());
        if (list.length < 2 || !/^(?:.*[\\/])?curl(?:\.exe)?$/i.test(list[0])) return null;
        const call = { method: '', url: '', headers: {}, requestBody: undefined };
        const data = [];
        let get = false;
        let form = false;
        for (let i = 1; i < list.length; i++) {
            let w = list[i];
            let value;
            const long = /^(--[a-z-]+)=(.*)$/s.exec(w);
            if (long) { w = long[1]; value = long[2]; }
            const short = /^(-[XHdbFuAemoxr])(.+)$/s.exec(w);
            if (short && !w.startsWith('--')) { w = short[1]; value = short[2]; }
            const take = () => (value !== undefined ? value : list[++i] || '');
            if (w === '-X' || w === '--request') call.method = take().toUpperCase();
            else if (w === '-H' || w === '--header') {
                const h = take();
                const at = h.indexOf(':');
                if (at > 0) call.headers[h.slice(0, at).trim()] = h.slice(at + 1).trim();
            } else if (/^(?:-d|--data(?:-raw|-ascii|-binary|-urlencode)?|--json)$/.test(w)) {
                data.push(take());
                if (w === '--json') call.headers['Content-Type'] = 'application/json';
            } else if (w === '-F' || w === '--form' || w === '--form-string') { take(); form = true; } else if (w === '-b' || w === '--cookie') { take(); call.headers.Cookie = ''; } else if (w === '-I' || w === '--head') call.method = call.method || 'HEAD';
            else if (w === '-G' || w === '--get') get = true;
            else if (w === '--url') call.url = take();
            else if (TAKES.has(w)) { if (w === '-u' || w === '--user') call.headers.Authorization = ''; take(); } else if (!w.startsWith('-') && !call.url) call.url = w;
        }
        if (!call.url) return null;
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(call.url)) call.url = 'http://' + call.url;
        if (data.length > 0 && get) call.url += (call.url.includes('?') ? '&' : '?') + data.join('&');
        else if (data.length > 0) call.requestBody = data.join('&');
        call.method = call.method || (call.requestBody !== undefined || form ? 'POST' : 'GET');
        try { call.url = new URL(call.url).href; } catch (e) { return null; }
        return call;
    }

    const detect = (text) => (typeof text === 'string' && /^\s*(?:\$\s+)?(?:\S*[\\/])?curl(?:\.exe)?\s/i.test(text) && parse(text.replace(/^\s*\$\s+/, '')) ? { count: 1 } : null);

    function convert(text, options) {
        const matcher = (options && options.matcher) || global.SpliceTapMatcher;
        const call = parse(String(text).replace(/^\s*\$\s+/, ''));
        if (!call) return { rules: [], skipped: [{ name: 'cURL command', reason: 'No address was found in it' }], warnings: [] };
        const operations = matcher && call.requestBody ? matcher.graphqlOperations(call.requestBody, call.url) : [];
        const operation = operations.length === 1 ? operations[0].name || '' : '';
        const match = FromCalls.matchOf(call, operation);
        const rule = {
            id: 'curl_' + FromCalls.fingerprint(JSON.stringify(match)), name: FromCalls.nameOf(call, operation), enabled: true, type: 'mock', match,
            response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: {}, bodyText: '{}', delay: 0 }
        };
        const warnings = [{ name: rule.name, message: 'A cURL command holds no answer: fill it in' }];
        if (Object.keys(call.headers).some((n) => FromCalls.SIGN_IN.test(n))) warnings.push({ name: rule.name, message: 'Its sign-in headers were left out' });
        return { rules: [rule], skipped: [], warnings, call };
    }

    const api = { detect, convert, parse, words };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapImporters = global.SpliceTapImporters || {};
    global.SpliceTapImporters.curl = api;
})(typeof window !== 'undefined' ? window : globalThis);
