/**
 * SpliceTap background: "Why wasn't this changed?" (feature 3).
 *
 * `explainCall` looks at every saved rule, and at what is on just for now, and
 * says for the three closest the one thing that stood in the way, first what
 * would have to change first. Where a change is safe to make, it is offered as
 * { fix: { kind, ... } } and made by the message fixRule.
 */
import '../src/matcher.js';
import '../src/describe.js';
import '../src/setup.js';
import './dnr.js';

const Matcher = globalThis.SpliceTapMatcher;
const Setup = globalThis.SpliceTapSetup;
const Dnr = globalThis.SpliceTapDnr;

const label = (rule) => rule.name || 'Untitled rule';
const PAGE_TYPES = ['mock', 'block', 'delay', 'redirect', 'requestBody'];
// In the order a person would put them right.
const ORDER = { url: 0, host: 1, path: 2, query: 3, method: 4, graphql: 5, pageDomains: 6, headers: 7, headerRules: 7, payload: 8, not: 9, resourceType: 10 };

/** The rules in the setup that answer this call, by the same walk the page makes. */
function answeredBy(rules, request) {
    const plan = Matcher.findMatchingPlan(rules.filter((r) => PAGE_TYPES.includes(r.type || 'mock')), request);
    return plan ? [plan].concat(plan.also ? [plan.also.where, plan.also.wait] : []).filter(Boolean) : [];
}

/**
 * world: { rules, groups, now, setup, settings, approved(rule), networkLog, refused(ruleId), pageHost, used }
 * call: { method, url, headers, body, kind, rule }
 */
export function explain(world, call) {
    const { rules, groups, setup, pageHost } = world;
    const method = String(call.method || 'GET').toUpperCase();
    const request = { url: call.url, method, headers: call.headers || {}, bodyText: call.body, pageHost };
    const inSetup = new Map(setup.rules.map((r) => [r.id, r]));
    const groupOf = new Map((groups || []).map((g) => [g.id, g]));
    const problems = new Map((setup.problems || []).filter((p) => p.ruleId).map((p) => [p.ruleId, p]));
    const winners = answeredBy(setup.rules, Object.assign({ resourceType: 'fetch-xhr' }, request));
    const out = [];

    for (const rule of (world.now || []).concat(rules)) {
        if (!rule || rule.type === 'socket') continue;
        const network = Dnr.isDnrRule(rule);
        const acting = inSetup.get(rule.id);
        // With its values filled in, as it would act.
        // A value nobody gave stands for anything: that it is missing is what counts.
        const shown = acting || (problems.has(rule.id) ? JSON.parse(JSON.stringify(rule).replace(/{{\s*env\.[^{}]*}}/g, '*')) : rule);
        const { checks } = Matcher.explainRuleMatch(Object.assign({}, shown, { match: Object.assign({}, shown.match, { callFilter: undefined }) }), request);
        const failed = checks.filter((c) => !c.ok).sort((a, b) => (ORDER[a.condition] === undefined ? 20 : ORDER[a.condition]) - (ORDER[b.condition] === undefined ? 20 : ORDER[b.condition]));
        const met = checks.length - failed.length;
        const row = { ruleId: rule.id, name: label(rule), type: rule.type || 'mock', met, of: checks.length, failed: failed.length };
        if (failed.length > 0) {
            if (failed[0].condition === 'url' && failed.length > 1) continue; // not close
            row.why = failed[0].detail;
            row.condition = failed[0].condition;
            if (failed.length === 1 && failed[0].condition === 'method') row.fix = { kind: 'method', method, text: `Let it take ${method} calls too` };
            row.score = 10 * failed.length + (failed[0].condition === 'url' ? 8 : 0) + (acting ? 0 : 1);
        } else {
            row.score = 0;
            Object.assign(row, reason(rule, acting, network) || {});
        }
        out.push(row);
    }

    function reason(rule, acting, network) {
        const problem = problems.get(rule.id);
        if (problem && problem.kind === 'value') return { why: `It needs a value that ${problem.environment ? `"${problem.environment}"` : 'no environment'} does not have: ${problem.missing.join(', ')}. So it is off.`, condition: 'value' };
        const run = world.runs && world.runs[rule.id];
        if (!acting) {
            const group = rule.groupId ? groupOf.get(rule.groupId) : null;
            if (rule.enabled === true && run && (run.used || run.ended || (typeof run.endsAt === 'number' && run.endsAt <= Date.now()))) return { why: run.used ? 'It was used up: next use only.' : 'Its time is over.', condition: 'ended', fix: { kind: 'on', text: 'Switch it on again' } };
            if (setup.scenario && !(setup.scenario.rules || []).includes(rule.id)) return { why: `The scenario "${setup.scenario.name}" is on and does not use this rule.`, condition: 'scenario', fix: { kind: 'here', text: 'Switch it on here' } };
            if (rule.enabled !== true) return { why: 'This rule is off.', condition: 'off', fix: { kind: 'on', text: 'Switch it on' } };
            if (group && group.enabled === false) return { why: `Its group "${group.name}" is off.`, condition: 'group', fix: { kind: 'group', groupId: group.id, text: 'Switch the group on' } };
            return { why: run && run.tabId !== undefined ? 'It is on in another tab only.' : 'It is not on in this tab.', condition: 'off', fix: { kind: 'here', text: 'Switch it on here' } };
        }
        if (network) {
            const refused = world.refused ? world.refused(rule.id) : null;
            if (refused) return { why: `Chrome refused this rule: ${refused}`, condition: 'refused' };
            if (call.rule && call.rule.by !== 'network') return { why: 'It works on calls that leave the browser, and this one was answered before it left.', condition: 'answered' };
            return { why: `This ${rule.type === 'queryparams' ? 'query' : rule.type === 'headers' ? 'header' : 'network'} rule matches this call. ${world.networkLog ? 'It was applied by Chrome.' : 'Turn on the network log to confirm it was applied.'}`, condition: 'network', applied: true };
        }
        const code = [rule.response, rule.requestBody].concat((rule.response && rule.response.variants) || []).find((r) => r && r.mode === 'code');
        if (code && !(world.settings && world.settings.allowCodeResponses)) return { why: 'It runs code, and code is not allowed in Settings.', condition: 'code' };
        if (world.approved && !world.approved(rule)) return { why: 'It came from a file and waits for your approval.', condition: 'approval' };
        if (rule.type !== 'requestBody') {
            const first = winners.find((w) => w.id !== rule.id);
            const mine = winners.some((w) => w.id === rule.id);
            if (first && !mine) {
                const above = setup.rules.findIndex((r) => r.id === first.id) < setup.rules.findIndex((r) => r.id === rule.id);
                return { why: `The rule "${label(first)}", ${above ? 'higher up' : 'also here'}, answered first.`, condition: 'order', fix: first.now ? undefined : { kind: 'above', other: first.id, text: 'Move this rule above it' } };
            }
        }
        const filter = rule.match && rule.match.callFilter;
        if (filter) return { why: { first: `It is used up: only the first ${filter.n} ${filter.n === 1 ? 'call' : 'calls'}.`, after: `It starts after the first ${filter.n} calls.`, every: `It takes every ${filter.n}th call only.` }[filter.mode], condition: 'count', fix: { kind: 'again', text: 'Count from the start again' } };
        const steps = rule.response && rule.response.steps;
        if (steps && (steps.end === 'real' || steps.end === 'next')) return { why: 'Its answers in order have all been given.', condition: 'count', fix: { kind: 'again', text: 'Count from the start again' } };
        if (call.left === true || !call.rule) return { why: 'It matches now. It was switched on, or changed, after this call was made.', condition: 'later', fix: { kind: 'reload', text: 'Reload the page' } };
        return { why: 'It changed this call.', condition: 'applied', applied: true };
    }

    out.sort((a, b) => a.score - b.score || b.met - a.met);
    return { closest: out.slice(0, 3), winners: winners.map((r) => ({ ruleId: r.id, name: label(r) })) };
}

/** Calls of a list that a rule nearly matched, with the one condition that failed. */
export function nearMisses(rule, calls, pageHost) {
    const out = [];
    for (const call of calls) {
        const { checks } = Matcher.explainRuleMatch(rule, { url: call.url, method: String(call.method || 'GET').toUpperCase(), headers: call.headers || {}, bodyText: call.body, pageHost });
        const failed = checks.filter((c) => !c.ok);
        if (failed.length === 1) out.push({ id: call.id, method: call.method, url: call.url, why: failed[0].detail, condition: failed[0].condition, score: failed[0].condition === 'url' ? 2 : 1 });
    }
    return out.sort((a, b) => a.score - b.score).slice(0, 20);
}

export const EXPLAIN_MESSAGES = {
    async explainCall(request) {
        const call = request.call;
        if (!call || typeof call.url !== 'string') return { error: 'Which call?' };
        const tabId = request.tabId;
        const url = this._tabUrls.get(tabId) || request.pageUrl || '';
        let pageHost = '';
        try { pageHost = new URL(url).hostname; } catch (e) { /* no page */ }
        const tab = this.work.tab(tabId) || {};
        const site = Setup.hostMatches;
        const general = 'Rules act on calls the page itself makes. Calls made by a worker get header and query rules only, and files a site\'s service worker answers get none: in Chrome\'s DevTools, Application, Service workers, tick "Bypass for network".';
        if (!this.isActive) return { layer: 'off', message: 'SpliceTap is off.', closest: [], general };
        if (tab.off) return { layer: 'bare', message: 'This page was reloaded without SpliceTap.', closest: [], general };
        if (this.work.never.some((h) => site(pageHost, h))) return { layer: 'never', message: `SpliceTap never acts on ${pageHost}: it is on your Never list.`, closest: [], general };
        const setup = this._tabSetup(tabId, url);
        const result = explain({
            rules: this.rules, groups: this.groups, now: tab.now || [], setup, settings: this.settings, runs: this.work.runs,
            approved: (rule) => this.work.approved(rule), networkLog: !!(chrome.webRequest && this.settings.observeNetworkRules === true),
            refused: (id) => (this.dnrRejected && this.dnrRejected.get(id)) || null, pageHost
        }, call);
        let layer = 'none';
        let message = result.closest.length === 0 ? (this.rules.length === 0 ? 'There are no rules yet.' : 'No rule comes close to this call.') : 'No rule changed this call.';
        const by = call.rule && call.rule.by;
        if (by === 'recording') { layer = 'recording'; message = 'It was answered from a recording.'; }
        else if (by === 'shaky') { layer = 'shaky'; message = 'Shaky network made it fail. No rule answered it.'; }
        else if (call.rule) { layer = 'rule'; message = `"${call.rule.name}" changed it.`; }
        return { layer, message, closest: result.closest, general, scenario: setup.scenario ? setup.scenario.name : null };
    },

    /** Feature 20: what a held call, as it is edited now, will meet when it is let go. */
    whoAnswers(request) {
        const call = request.call || {};
        let pageHost = '';
        try { pageHost = new URL(this._tabUrls.get(request.tabId) || '').hostname; } catch (e) { /* no page */ }
        const rules = this.isActive ? this._tabSetup(request.tabId).rules.filter((r) => ['mock', 'block', 'redirect'].includes(r.type || 'mock')) : [];
        const rule = Matcher.findMatchingRule(rules, { url: String(call.url), method: String(call.method || 'GET').toUpperCase(), headers: call.headers || {}, bodyText: typeof call.body === 'string' ? call.body : undefined, pageHost, resourceType: 'fetch-xhr' });
        return { rule: rule ? { id: rule.id, name: rule.name, type: rule.type || 'mock', real: !!rule.response && rule.response.mode === 'patch' } : null };
    },

    /** "Calls that nearly matched": the panel sends the calls it holds. */
    nearMisses(request) {
        const rule = this._ruleById(request.ruleId);
        if (!rule) return { error: 'Rule not found' };
        let pageHost = '';
        try { pageHost = new URL(request.pageUrl).hostname; } catch (e) { /* none */ }
        const filled = this._tabSetup(request.tabId).rules.find((r) => r.id === rule.id) || rule;
        return { calls: nearMisses(filled, (request.calls || []).slice(0, 1000), pageHost) };
    },

    /** One of the offered changes. */
    async fixRule(request, sender) {
        const fix = request.fix || {};
        const rule = this._ruleById(request.ruleId);
        if (fix.kind === 'again') return this._workMessage({ type: 'startAgain', tabId: request.tabId });
        if (fix.kind === 'reload') { await chrome.tabs.reload(request.tabId); return {}; }
        if (!rule) return { error: 'Rule not found' };
        if (fix.kind === 'here') return this._workMessage({ type: 'tabSwitch', tabId: request.tabId, ruleId: rule.id, enabled: true });
        if (fix.kind === 'on') {
            delete this.work.runs[rule.id];
            return this.handleMessage({ type: 'toggleRule', ruleId: rule.id, enabled: true }, sender);
        }
        if (fix.kind === 'group') return this.handleMessage({ type: 'toggleGroup', groupId: fix.groupId, enabled: true }, sender);
        if (fix.kind === 'method') {
            const match = Object.assign({}, rule.match);
            const had = Array.isArray(match.methods) && match.methods.length > 0 ? match.methods : [match.method];
            match.methods = Array.from(new Set(had.concat(fix.method)));
            match.method = '*';
            const saved = await this._saveRule(Object.assign({}, rule, { match }));
            return saved.success ? { rule: saved.rule } : { error: saved.error };
        }
        if (fix.kind === 'above') {
            const result = await this._changeRules((stored) => {
                const mine = stored.find((r) => r.id === rule.id);
                const rest = stored.filter((r) => r.id !== rule.id);
                rest.splice(Math.max(0, rest.findIndex((r) => r.id === fix.other)), 0, mine);
                return rest;
            });
            return result.success ? {} : { error: result.error };
        }
        return { error: 'Unknown change' };
    }
};
