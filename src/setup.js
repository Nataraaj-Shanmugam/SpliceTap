/**
 * SpliceTap: which setup a tab uses (UMD, pure).
 *
 * Step 1 and step 3 of the plan's "Which rule wins": from the rules, groups,
 * scenarios and environments, and what this tab was told, to the ordered list
 * of rules that act in it (features 8, 9, 18 and 19). src/tab-plan.js and
 * src/matcher.js then do step 2, one call at a time.
 *
 * Used by the background, the manager, the side panel and the test helper.
 */
(function (global) {
    'use strict';

    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

    // --- Feature 18: values per environment ------------------------------------

    const TOKEN = /{{env\.([A-Za-z_][\w-]*)}}/g;
    const hasToken = (value) => typeof value === 'string' && value.indexOf('{{env.') !== -1;
    const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const escapeJson = (text) => JSON.stringify(String(text)).slice(1, -1);

    /** { name: value } for one environment, from { names, values, sites }. */
    function valuesOf(environments, name) {
        const out = Object.create(null);
        const list = environments && Array.isArray(environments.values) ? environments.values : [];
        for (const value of list) {
            const own = value && isObject(value.values) ? value.values[name] : undefined;
            if (typeof own === 'string') out[value.name] = own;
        }
        return out;
    }

    function hostMatches(host, site) {
        const wanted = String(site || '').trim().toLowerCase();
        if (wanted === '' || !host) return false;
        const bare = wanted.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '');
        const own = String(host).toLowerCase();
        const name = own.replace(/:\d+$/, '');
        if (bare.startsWith('*.')) return name === bare.slice(2) || name.endsWith(bare.slice(1));
        return own === bare || name === bare || name.endsWith('.' + bare);
    }

    /**
     * Which environment: picked by hand in this tab, then the scenario's, then
     * the one that follows the site, then the browser's last choice.
     */
    function environmentFor({ environments, tab, scenario, browser, host }) {
        const names = environments && Array.isArray(environments.names) ? environments.names : [];
        const known = (name) => typeof name === 'string' && names.includes(name);
        if (tab && known(tab.environment)) return { name: tab.environment, why: 'hand' };
        if (scenario && known(scenario.environment)) return { name: scenario.environment, why: 'scenario' };
        const site = (environments && environments.sites || []).find((s) => s && known(s.environment) && hostMatches(host, s.site));
        if (site) return { name: site.environment, why: 'site' };
        if (browser && known(browser.environment)) return { name: browser.environment, why: 'browser' };
        return { name: null, why: 'none' };
    }

    /**
     * `rule` with every {{env.name}} filled in. `missing` names the values that
     * have none here: such a rule must not act, so the token is never sent.
     */
    function fillRule(rule, values) {
        const missing = [];
        const fill = (text, escape) => text.replace(TOKEN, (whole, name) => {
            if (values[name] === undefined) {
                if (!missing.includes(name)) missing.push(name);
                return whole;
            }
            return escape ? escape(values[name]) : values[name];
        });
        const isRegex = (text) => text.length > 2 && text[0] === '/' && text[text.length - 1] === '/';
        const walk = (value, key, parent) => {
            if (typeof value === 'string') {
                if (!hasToken(value)) return value;
                // Inside a regex a value is text, not pattern.
                if (key === 'url' && isRegex(value)) return fill(value, escapeRegex);
                if (key === 'value' && parent && parent.op === 'regex') return fill(value, escapeRegex);
                if (key === 'find' && parent && parent.regex === true) return fill(value, escapeRegex);
                if (key === 'bodyText') return fill(value, escapeJson);
                return fill(value);
            }
            if (Array.isArray(value)) return value.map((v) => walk(v, key, parent));
            if (isObject(value)) {
                const out = {};
                for (const [k, v] of Object.entries(value)) out[hasToken(k) ? fill(k) : k] = walk(v, k, value);
                return out;
            }
            return value;
        };
        const filled = Object.assign({}, rule);
        for (const part of ['match', 'response', 'redirect', 'headersMod', 'queryParams', 'requestBody', 'socket']) {
            if (rule[part] !== undefined && JSON.stringify(rule[part]).indexOf('{{env.') !== -1) filled[part] = walk(rule[part], part, rule);
        }
        return { rule: filled, missing };
    }

    // --- Feature 9: the answer a mock gives ------------------------------------

    /**
     * `choice`: a named answer's id, 'steps' (leave it in order) or undefined
     * (the rule's own chooser). Steps are left for the page to count.
     */
    function withChoice(rule, choice) {
        const r = rule.response;
        if ((rule.type || 'mock') !== 'mock' || !isObject(r) || !Array.isArray(r.variants) || r.variants.length === 0) return rule;
        if (choice === undefined || choice === 'steps') {
            if (r.steps) return rule;
            choice = r.active;
        }
        const variant = r.variants.find((v) => v && v.id === choice) || r.variants.find((v) => v && v.id === r.active) || r.variants[0];
        const response = Object.assign({}, variant);
        delete response.id;
        delete response.name;
        return Object.assign({}, rule, { response, answerName: variant.name });
    }

    // --- Features 8 and 19: which rules act ---------------------------------------

    const ended = (thing, now) => !!thing && typeof thing.endsAt === 'number' && now >= thing.endsAt;
    const earliest = (...times) => {
        const known = times.filter((t) => typeof t === 'number');
        return known.length > 0 ? Math.min(...known) : undefined;
    };

    /**
     * When something that lasts `until` ends, from `now`: { endsAt } for a
     * time, { once: true } for next use only, {} for what an event ends
     * (reload, tab, being switched off).
     */
    function endOf(until, now) {
        const kind = isObject(until) ? until.kind : until;
        if (kind === 'time') return { endsAt: now + until.minutes * 60000 };
        if (kind === 'day') {
            const end = new Date(now);
            end.setHours(24, 0, 0, 0);
            return { endsAt: end.getTime() };
        }
        if (kind === 'next') return { once: true };
        return {};
    }

    /**
     * The setup of one tab.
     *
     * @param {object} s
     *   rules, groups (each {id, enabled}), scenarios, environments
     *   browser  { active, scenario, environment, shaky: [settings] }
     *   tab      { scenario, scenarioEndsAt, environment, enabled: {id: bool}, answers: {id: choice},
     *              now: [rules, newest first], shaky, off }   (all optional)
     *   runs     { ruleId: { endsAt, once, tabId } }: how long a saved rule lasts and where
     *   tabId, host, now
     * @returns {{ rules, scenario, environment, shaky, problems, changes, acts }}
     */
    function tabSetup(s) {
        const now = typeof s.now === 'number' ? s.now : Date.now();
        const tab = s.tab || {};
        const browser = s.browser || {};
        const problems = [];
        if (browser.active === false || tab.off) {
            return { rules: [], scenario: null, environment: { name: null, why: 'none' }, shaky: null, problems, changes: 0, acts: false };
        }
        const scenarios = s.scenarios || [];
        const byId = (id) => scenarios.find((sc) => sc && sc.id === id) || null;
        const ownLives = tab.scenario !== undefined && !(typeof tab.scenarioEndsAt === 'number' && now >= tab.scenarioEndsAt);
        const scenario = ownLives ? byId(tab.scenario) : byId(browser.scenario);
        const environment = environmentFor({ environments: s.environments, tab, scenario, browser, host: s.host });
        const values = valuesOf(s.environments, environment.name);

        const groupOn = new Map((s.groups || []).map((g) => [g.id, g.enabled !== false]));
        const switches = tab.enabled || {};
        const answers = tab.answers || {};
        const runs = s.runs || {};
        const rules = [];

        const add = (rule, extra) => {
            const run = runs[rule.id];
            if (ended(run, now) || ended(rule, now)) return;
            if (run && run.tabId !== undefined && run.tabId !== s.tabId) return;
            const { rule: filled, missing } = fillRule(withChoice(rule, extra.choice), values);
            if (missing.length > 0) {
                problems.push({ ruleId: rule.id, kind: 'value', missing, environment: environment.name });
                return;
            }
            const out = Object.assign({}, filled, { enabled: true });
            if (extra.now) out.now = true;
            const endsAt = earliest(run && run.endsAt, rule.endsAt, scenario && ownLives ? tab.scenarioEndsAt : undefined);
            if (endsAt !== undefined && (extra.now || extra.named || (run && run.endsAt !== undefined))) out.endsAt = endsAt;
            if (rule.once === true || (run && run.once === true)) out.once = true;
            rules.push(out);
        };

        for (const rule of tab.now || []) add(rule, { now: true });

        const named = scenario ? new Set(scenario.rules || []) : null;
        const chosen = scenario && isObject(scenario.answers) ? scenario.answers : {};
        for (const rule of s.rules || []) {
            if (!rule) continue;
            const own = rule.enabled === true && (rule.groupId === undefined || rule.groupId === null || groupOn.get(rule.groupId) !== false);
            const run = runs[rule.id];
            let on = named ? named.has(rule.id) || (rule.always === true && own) || (!!run && run.tabId === s.tabId && own) : own;
            if (named && typeof switches[rule.id] === 'boolean') on = switches[rule.id];
            if (!on) continue;
            add(rule, { named: !!named && named.has(rule.id), choice: answers[rule.id] !== undefined ? answers[rule.id] : chosen[rule.id] });
        }
        if (scenario) {
            const have = new Set((s.rules || []).map((r) => r && r.id));
            const gone = (scenario.rules || []).filter((id) => !have.has(id));
            if (gone.length > 0) problems.push({ kind: 'missing', count: gone.length, scenario: scenario.id });
        }

        // Which shaky settings: the tab's, the scenario's, this site's, every site's. Never added together.
        const listed = (browser.shaky || []).filter((x) => x && !ended(x, now));
        const shaky = [tab.shaky, scenario && scenario.shaky,
            listed.find((x) => x.where === 'site' && hostMatches(s.host, x.site)),
            listed.find((x) => x.where === 'all' || x.where === 'pattern')].find((x) => x && !ended(x, now)) || null;

        return {
            rules, scenario, environment, shaky, problems,
            changes: Object.keys(switches).length + Object.keys(answers).length,
            acts: rules.length > 0 || !!shaky
        };
    }

    // --- Changes a person makes while a scenario is on -----------------------------

    /** Turn a scenario on (or off, null) in this tab or the browser: every change made just now is forgotten. */
    function switchScenario(tab, id, options) {
        const next = Object.assign({}, tab, { epoch: ((tab && tab.epoch) || 0) + 1 });
        delete next.enabled;
        delete next.answers;
        delete next.environment;
        if (options && options.thisTab) {
            next.scenario = id;
            if (options.endsAt !== undefined) next.scenarioEndsAt = options.endsAt;
            else delete next.scenarioEndsAt;
        } else {
            delete next.scenario;
            delete next.scenarioEndsAt;
        }
        return next;
    }

    /** The scenario with this tab's changes written into it ("Save to scenario"). */
    function saveChanges(scenario, tab, rules) {
        const on = new Set(scenario.rules || []);
        const answers = Object.assign({}, scenario.answers, tab.answers);
        for (const [id, value] of Object.entries(tab.enabled || {})) {
            if (value) on.add(id);
            else on.delete(id);
        }
        const order = new Map((rules || []).map((r, i) => [r.id, i]));
        const list = Array.from(on).sort((a, b) => (order.has(a) ? order.get(a) : 1e9) - (order.has(b) ? order.get(b) : 1e9));
        for (const id of Object.keys(answers)) if (!on.has(id)) delete answers[id];
        const next = Object.assign({}, scenario, { rules: list, answers });
        if (tab.environment) next.environment = tab.environment;
        return next;
    }

    /** "Save what is on now as a scenario." */
    function scenarioFromNow(setup, tab, rules, name, id) {
        const acting = new Set(setup.rules.filter((r) => !r.now).map((r) => r.id));
        const answers = {};
        for (const rule of rules) {
            if (!acting.has(rule.id) || !rule.response || !Array.isArray(rule.response.variants)) continue;
            const given = (tab.answers && tab.answers[rule.id]) || (setup.scenario && setup.scenario.answers && setup.scenario.answers[rule.id]);
            answers[rule.id] = given || (rule.response.steps ? 'steps' : rule.response.active);
        }
        return {
            id, name,
            rules: rules.filter((r) => acting.has(r.id) && r.always !== true).map((r) => r.id),
            answers,
            environment: setup.environment.name || '',
            shaky: setup.shaky ? Object.assign({}, setup.shaky, { endsAt: undefined }) : null,
            notes: '', start: '', watches: []
        };
    }

    const api = {
        tabSetup, environmentFor, valuesOf, fillRule, withChoice, endOf, hostMatches, switchScenario, saveChanges,
        scenarioFromNow, hasToken
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapSetup = api;
})(typeof window !== 'undefined' ? window : globalThis);
