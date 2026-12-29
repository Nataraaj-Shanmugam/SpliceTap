/**
 * SpliceTap in automated tests: the same file, the same code.
 *
 *     const { splice, checkPage } = require('splicetap-playwright');
 *     const s = await splice(page, 'checkout.splice.json', { scenario: 'Expired card' });
 *     ...
 *     s.expectWatches();
 *
 * See README.md. Chromium only: Firefox and WebKit are not tried yet.
 */
'use strict';

const fs = require('fs');
const nodeCrypto = require('crypto');
const engine = require('./engine');
const { createChrome } = require('./chrome');
const { carryOut } = require('./network');

const SELF = { id: 'splicetap-test-helper', url: 'chrome-extension://splicetap-test-helper/test.html' };
const pathKey = (url) => { try { return new URL(url).href; } catch (e) { return String(url); } };

/** fetch, answering a redirect as a browser does. Only links to your own server use it. */
async function browserFetch(url, init) {
    const response = await fetch(url, init);
    if (init && init.redirect === 'manual' && response.status >= 300 && response.status < 400 && response.headers.has('location')) return { type: 'opaqueredirect', status: 0 };
    return response;
}

/** A path, the text of a file, or the file as an object. */
function textOf(file) {
    if (file && typeof file === 'object' && !Buffer.isBuffer(file)) return JSON.stringify(file);
    const text = String(file);
    return /^\s*[[{]/.test(text) ? text : fs.readFileSync(text, 'utf8');
}

function named(list, name, what) {
    const found = list.find((x) => x.name === name) || list.find((x) => x.id === name);
    if (!found) throw new Error(`The file has no ${what} "${name}". It has: ${list.map((x) => `"${x.name}"`).join(', ') || 'none'}`);
    return found;
}

class Splice {
    constructor(target, options) {
        this.options = options;
        this.target = target;
        this.pages = new Map();      // tab id -> Page
        this.key = '__' + nodeCrypto.randomBytes(12).toString('hex');
        this.binding = '__' + nodeCrypto.randomBytes(12).toString('hex');
        this.records = new Map();
        this.hits = new Map();       // rule id -> times
        this.network = new Map();    // network rule id -> times
        this.serviceWorkers = [];
        this.pageErrors = [];
        this.stopped = false;
        const { chrome, rules } = createChrome({
            version: engine.version(), allowCode: options.allowCode === true,
            pages: { byId: (id) => this.pages.get(id) || null, list: () => Array.from(this.pages), tell: (id, message, frameId) => this._tell(id, message, frameId), networkChanged: () => { this.routing = this._route(); } }
        });
        this.chrome = chrome;
        this.rules = rules;
        const started = engine.startBackground({ chrome, fetch: options.fetch || browserFetch });
        this.background = started.background;
        this.api = started.api;
        this.codeKey = started.from['service_worker/code-responses.js'].codeKey;
        this.watching = this.api.SpliceTapWatches.createWatches();
        if (typeof target.mainFrame === 'function') this._tabOf(target);
    }

    // --- Between the page and the background ------------------------------------------------

    _tabOf(page) {
        for (const [id, known] of this.pages) if (known === page) return id;
        const id = this.pages.size + 1;
        this.pages.set(id, page);
        page.on('close', () => {
            this.pages.delete(id);
            this.chrome.tabs.onRemoved.emit(id, {});
        });
        return id;
    }

    async _tell(id, message, frameId) {
        const page = this.pages.get(id);
        const frames = frameId === undefined ? page.frames() : [page.mainFrame()];
        let answer;
        for (const frame of frames) {
            const told = await frame.evaluate(([key, m]) => (Object.prototype.hasOwnProperty.call(document, key) ? document[key](m).then((r) => ({ r })) : null), [this.key, message]).catch(() => null);
            if (told && answer === undefined) answer = told.r;
        }
        if (answer === undefined && message.type === 'markWait') {
            // A page loaded before the helper: the mark is all it needs for its next load.
            await page.evaluate((on) => { if (on) window.sessionStorage.setItem('__splicetap_off__', 'wait'); else window.sessionStorage.removeItem('__splicetap_off__'); }, message.on);
            return { success: true };
        }
        return answer;
    }

    async _fromPage(source, text) {
        if (this.stopped) return JSON.stringify({ success: false, error: 'SpliceTap was stopped' });
        const { kind, doc, url, message } = JSON.parse(text);
        const tabId = this._tabOf(source.page);
        const frameId = source.frame === source.page.mainFrame() ? 0 : source.page.frames().indexOf(source.frame);
        if (kind === 'serviceWorker') {
            this.serviceWorkers.push(message);
            return undefined;
        }
        if (kind === 'panel') {
            if (message.type === 'error') this.pageErrors.push(message.error.message);
            else this._call(tabId, message.call);
            return undefined;
        }
        const sender = { id: SELF.id, tab: { id: tabId, url: frameId === 0 ? url : source.page.url(), windowId: 1, index: 0, active: true }, frameId, url, documentId: doc };
        return JSON.stringify(await this.background.handleMessage(message, sender));
    }

    _call(tabId, call) {
        const key = `${tabId}:${call.id}`;
        const isNew = !this.records.has(key);
        this.records.set(key, call);
        if (isNew && call.rule && call.rule.id) this.hits.set(call.rule.id, (this.hits.get(call.rule.id) || 0) + 1);
        this.watching.add(call);
    }

    /** Playwright's routing, only once there is a rule that needs it. */
    async _route() {
        const all = this.rules.dynamic.concat(this.rules.session);
        if (all.length === 0 || this.routed || this.stopped) return;
        this.routed = true;
        this.handler = async (route) => {
            const rules = this.rules.dynamic.concat(this.rules.session);
            let page = null;
            try { page = route.request().frame().page(); } catch (e) { /* a worker's */ }
            try {
                await carryOut(route, rules, page ? this._tabOf(page) : -1, (ids) => { for (const id of ids) this.network.set(id, (this.network.get(id) || 0) + 1); });
            } catch (error) {
                if (!this.stopped && !/closed|already handled/i.test(error.message)) throw error;
            }
        };
        await this.target.route('**/*', this.handler);
    }

    /**
     * A rule that blocks sockets. Playwright puts a WebSocket of its own in the
     * page for this, so it has to be there before SpliceTap's script, which
     * then works on top of it.
     */
    async _routeSockets(rules) {
        const blocks = rules.some((r) => r.type === 'block' && (r.appliesTo === 'all' || ((r.match && r.match.resourceTypes) || []).includes('websocket')));
        if (!blocks || !this.target.routeWebSocket) return;
        const { decide } = require('./network');
        // It needs URL.parse, which Chrome has from 126.
        await this.target.addInitScript(() => { if (!URL.parse) Object.defineProperty(URL, 'parse', { value: (url, base) => { try { return new URL(url, base); } catch (e) { return null; } }, configurable: true, writable: true }); });
        await this.target.routeWebSocket((url) => !this.stopped && decide(this.rules.dynamic.concat(this.rules.session), { url: String(url), method: 'GET', type: 'websocket', tabId: 1, initiator: '' }).block === true, (ws) => ws.close({ code: 1001 }));
    }

    // --- Loading ---------------------------------------------------------------------------------

    async _ask(message) {
        const answer = await this.background.handleMessage(message, SELF);
        if (!answer || answer.success === false) throw new Error(`SpliceTap: ${(answer && answer.error) || message.type + ' failed'}`);
        return answer;
    }

    async _start(file) {
        const { options, api } = this;
        await this.background.ready;
        let world = { rules: [], scenarios: [], groups: [], recordings: [], files: [], watches: [], environments: { names: [], values: [], sites: [] } };
        if (file !== undefined) {
            const text = textOf(file);
            const found = { id: 'splicetap', label: 'SpliceTap', source: text };
            const got = api.SpliceTapTransfer.prepare(found, { app: engine.version() });
            if (!got.ok) throw new Error(`SpliceTap: ${got.error}`);
            // A test that quietly ran with half its file would prove nothing.
            if (got.skipped.length > 0) throw new Error('SpliceTap: this file has mistakes:\n' + got.skipped.map((s) => `  ${s.name ? s.name + ': ' : ''}${s.reason}`).join('\n'));
            world = got.world;
        }
        this.world = world;
        const code = [];
        for (const rule of world.rules) {
            for (const r of [rule.response, rule.requestBody].concat((rule.response && rule.response.variants) || [])) if (r && r.mode === 'code' && typeof r.code === 'string') code.push([rule, r.code]);
        }
        if (code.length > 0 && options.allowCode !== true) throw new Error(`SpliceTap: ${code.map(([r]) => `"${r.name}"`).join(', ')} ${code.length === 1 ? 'runs' : 'run'} code from the file. Pass { allowCode: true } if you trust it.`);

        for (const f of world.files) {
            const bytes = Buffer.from(f.base64, 'base64');
            const kept = await this.background.bodies.put(new Uint8Array(bytes));
            if (kept.id !== f.id) throw new Error(`SpliceTap: the file "${f.name || f.id}" is damaged`);
        }
        for (const recording of world.recordings) await this.background.bodies.save('recordings', recording);
        if (options.allowCode === true) {
            this.background.settings = Object.assign({}, this.background.settings, { allowCodeResponses: true });
        }
        const env = world.environments;
        const values = env.values.map((v) => Object.assign({}, v));
        const at = options.environment || env.names[0];
        for (const [name, value] of Object.entries(options.values || {})) {
            let v = values.find((x) => x.name === name);
            if (!v) values.push(v = { id: 'given_' + name, name, values: {} });
            v.value = undefined;
            v.values = Object.fromEntries((env.names.length > 0 ? env.names : ['Test']).map((n) => [n, String(value)]));
        }
        const names = env.names.length > 0 || values.length === 0 ? env.names : ['Test'];
        if (options.environment && !names.includes(options.environment)) throw new Error(`The file has no environment "${options.environment}". It has: ${names.map((n) => `"${n}"`).join(', ') || 'none'}`);
        await this._ask({ type: 'setRules', rules: world.rules, groups: world.groups.map((g) => Object.assign({ enabled: true }, g)) });
        if (names.length > 0 || values.length > 0) await this._ask({ type: 'saveEnvironments', environments: { names, values, sites: env.sites } });
        if (names.length > 0) await this._ask({ type: 'useEnvironment', name: at || names[0] });
        for (const scenario of world.scenarios) await this._ask({ type: 'saveScenario', scenario });
        if (options.scenario) await this.use(options.scenario);
        this.watching.set(world.watches);

        const live = world.rules.some((r) => r.type === 'socket') || world.recordings.some((r) => (r.sockets || []).length > 0);
        this.background.work.liveEverywhere = live;
        await this.target.exposeBinding(this.binding, (source, text) => this._fromPage(source, text));
        await this._routeSockets(world.rules);
        await this.target.addInitScript({ content: engine.pageScript({ key: this.key, binding: this.binding, live, code: this._code(code) }) });
        await this._route();
        return this;
    }

    /** Every piece of code in the file, given to the page's bridge as the extension gives it. */
    _code(pieces) {
        if (pieces.length === 0) return '';
        const { codeKey } = this;
        const lines = [engine.file('src/code-bridge.js'), `globalThis.__spliceTapCodeBridge.expect(${JSON.stringify(pieces.map(([rule, code]) => [rule.id, codeKey(code)]))});`];
        for (const [rule, code] of pieces) {
            // One that does not parse is reported by its call, and leaves the others alone.
            try { new Function(`return async function (request, response) {"use strict";\n${code}\n}`); } catch (e) { continue; }
            lines.push(`globalThis.__spliceTapCodeBridge.define(${JSON.stringify(rule.id)}, ${JSON.stringify(code)}, async function (request, response) {"use strict";\n${code}\n});`);
        }
        return lines.join('\n');
    }

    // --- For the test ---------------------------------------------------------------------------------

    /** Another scenario from here on (its name), or none (null). Open pages follow. */
    async use(scenario) {
        await this._ask({ type: 'useScenario', id: scenario === null ? null : named(this.world.scenarios, scenario, 'scenario').id });
        await this._told();
    }
    /** Another environment from here on. */
    async useEnvironment(name) {
        await this._ask({ type: 'useEnvironment', name });
        await this._told();
    }
    /** The background tells pages without waiting: a test needs it to have arrived. */
    async _told() {
        await Promise.all(Array.from(this.pages.keys(), (id) => this._tell(id, this.background._stateMessage(id, this.pages.get(id).url()))));
        await this.routing;
    }

    /** Every call the pages made since splice(): what was sent, what came back, and which rule answered. */
    calls(filter) {
        const list = Array.from(this.records.values()).sort((a, b) => a.at - b.at).map((c) => ({
            method: c.method, url: c.url, status: c.status || 0, ms: c.ms, failed: c.failed, requestHeaders: c.headers || {}, requestBody: c.body, headers: c.headers2 || {}, body: c.text,
            rule: c.rule ? c.rule.name : null
        }));
        if (filter === undefined) return list;
        const test = filter instanceof RegExp ? (c) => filter.test(c.url) : typeof filter === 'function' ? filter : (c) => pathKey(c.url).includes(filter);
        return list.filter(test);
    }

    /** The rules of this file that acted, with how often, and those that did not. */
    rulesUsed() {
        const acting = this.background._base().rules;
        const byNetwork = new Map(acting.filter((r) => r.dnrRuleId !== undefined).map((r) => [r.dnrRuleId, r.id]));
        const hits = new Map(this.hits);
        for (const [id, n] of this.network) if (byNetwork.has(id)) hits.set(byNetwork.get(id), (hits.get(byNetwork.get(id)) || 0) + n);
        return {
            used: acting.filter((r) => hits.has(r.id)).map((r) => ({ name: r.name, times: hits.get(r.id) })),
            unused: acting.filter((r) => !hits.has(r.id)).map((r) => r.name)
        };
    }

    /** The file's checks on calls: [{ name, state: 'ok' | 'bad' | 'waiting', lines }]. */
    watches() { return this.watching.results(); }

    /** Fails, naming each check that does not hold. Without checks in the file it fails too. */
    expectWatches() {
        if (this.watching.list().length === 0) throw new Error('SpliceTap: this file has no checks on calls');
        this.watching.done();
        const wrong = this.watching.results().filter((r) => r.state !== 'ok');
        if (wrong.length > 0) throw new Error('SpliceTap: ' + wrong.map((r) => `"${r.name}"\n` + r.lines.filter((l) => l.state !== 'ok').map((l) => `  ${l.text}: ${l.detail || 'not seen'}`).join('\n')).join('\n'));
    }

    /** What the page asked for that a test should know: a site's service worker, blocked. */
    notes() { return this.serviceWorkers.length > 0 ? [`The site's service worker (${Array.from(new Set(this.serviceWorkers)).join(', ')}) was blocked`] : []; }

    /** Everything off, for the rest of the test. */
    async stop() {
        await this.background.handleMessage({ type: 'toggleExtension', active: false }, SELF);
        await this._told();
        if (this.routed) await this.target.unroute('**/*', this.handler);
        this.routed = false;
        this.stopped = true;
    }
}

/**
 * Put a SpliceTap file to work in `target`, a Playwright Page or BrowserContext.
 * Call it before the page is opened.
 *
 * options: { scenario, environment, values: { name: value }, allowCode, fetch }
 */
async function splice(target, file, options) {
    if (!target || typeof target.addInitScript !== 'function' || typeof target.exposeBinding !== 'function') throw new Error('splice() needs a Playwright page or context');
    return new Splice(target, options || {})._start(file);
}

/**
 * "Check this page" with nobody there: `reach(page)` walks to the page to
 * check, then each ticked call fails, is slow and comes back empty while
 * nothing reaches your server.
 *
 * options: { reach, states, calls(row) -> boolean, ignore, covers,
 *            failOn: true | ['text of a clue', /or a pattern/], onProgress }
 * -> { cases: [{ call, state, word, clues, notes, picture }], changes, page }
 */
async function checkPage(page, options) {
    const opts = options || {};
    if (typeof opts.reach === 'function') await opts.reach(page);
    const s = await splice(page, opts.file, opts);
    const tabId = s._tabOf(page);
    const { id } = await s._ask({ type: 'startCheck', tabId });
    let chosen = false;
    for (;;) {
        const { step, check } = await s._ask({ type: 'getCheck', id });
        if (!step) break;
        if (step.phase === 'choose' && !chosen) {
            const rows = check.rows.filter((r) => !r.kept && (opts.calls ? opts.calls(r) : r.tick)).map((r) => r.key);
            if (rows.length === 0) {
                await s._ask({ type: 'stopCheck' });
                throw new Error('SpliceTap: no call of this page is chosen. It made: ' + check.rows.map((r) => `${r.method} ${r.url}${r.why ? ` (${r.why})` : ''}`).join(', '));
            }
            const ignore = opts.ignore === undefined ? check.changes.map((c) => c.at) : opts.ignore;
            await s._ask({ type: 'runCases', rows, states: opts.states || ['500', 'slow', 'empty'], ignore, covers: opts.covers });
            chosen = true;
        }
        if (opts.onProgress && check.runs.length > 0) opts.onProgress({ done: check.runs[0].cells.filter((c) => c.word).length, of: check.runs[0].cells.length });
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const check = await s.background.bodies.load('checks', id);
    if (check.nothing || !check.runs || check.runs.length === 0) throw new Error('SpliceTap: ' + (check.nothing || check.problem || 'the check did not run'));
    const pictures = async (pid) => {
        const kept = pid && await s.background.bodies.load('pictures', pid);
        return kept ? Buffer.from(kept.bytes) : null;
    };
    const cases = [];
    for (const cell of check.runs[0].cells) {
        const row = check.rows.find((r) => r.key === cell.key);
        cases.push({ call: `${row.method} ${row.name || row.url}`, state: cell.state, word: cell.word, clues: cell.clues, notes: cell.notes, picture: await pictures(cell.picture) });
    }
    if (opts.failOn) {
        const wanted = (clue) => opts.failOn === true || opts.failOn.some((w) => (w instanceof RegExp ? w.test(clue) : clue.includes(w)));
        const bad = cases.filter((c) => (c.word === 'Look here' && c.clues.some(wanted)) || c.word === 'Could not run');
        if (bad.length > 0) throw Object.assign(new Error('SpliceTap: look at\n' + bad.map((c) => `  ${c.call}, ${c.state}: ${c.clues.join('; ')}`).join('\n')), { cases });
    }
    return { cases, changes: check.changes, page: { title: check.title, url: check.url } };
}

module.exports = { splice, checkPage };
