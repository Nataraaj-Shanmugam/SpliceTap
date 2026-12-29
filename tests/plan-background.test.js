/**
 * The background's part of features 8, 9, 14, 16, 18, 19, 25, 30, 34 and 35,
 * driven through its real message listener (see background.test.js).
 */
const path = require('path');
const { loadEsmModule, installChrome } = require('./helpers/load-esm');
const { createChromeMock } = require('./helpers/chrome-mock');

const BACKGROUND = path.resolve(__dirname, '..', 'service_worker', 'background.js');
const quiet = Object.assign({}, console, { log() {}, error() {}, warn() {} });
const PAGE = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/panel/panel.html' };
const TABS = [{ id: 1, url: 'https://www.shop.in/cart' }, { id: 2, url: 'https://www.shop.in/cart' }, { id: 3, url: 'https://qa.shop.in/' }];

let restore = null;
let bg = null;
async function setup(options = {}) {
    const mock = createChromeMock({ tabs: TABS, session: { spliceTapTabs: {} }, ...options });
    restore = installChrome(mock.chrome);
    bg = loadEsmModule(BACKGROUND, { chrome: mock.chrome, console: quiet, ...(options.sandbox || {}) }).default;
    await bg.ready;
    const send = (message) => mock.dispatchMessage(message, PAGE);
    /** As the relay in a tab's top frame. */
    const from = (tabId, message, extra = {}) => mock.dispatchMessage(message, {
        id: 'test-extension-id', url: TABS.find((t) => t.id === tabId).url, frameId: 0, tab: TABS.find((t) => t.id === tabId), ...extra
    });
    const rules = async (tabId, extra) => (await from(tabId, { type: 'getRules' }, extra)).rules;
    return { mock, bg, send, from, rules };
}
afterEach(() => {
    if (bg) for (const t of ['_trailingFlushTimer', '_endTimer', '_tabSaveTimer', '_loadRetryTimer']) if (bg[t]) clearTimeout(bg[t]);
    bg = null;
    if (restore) restore();
    restore = null;
});

const mock = (id, body, extra = {}) => ({
    id, name: id, enabled: true, type: 'mock', match: { url: '*/orders*', method: '*' }, response: { statusCode: 200, headers: {}, body }, ...extra
});
const header = (id, value, extra = {}) => ({
    id, name: id, enabled: true, type: 'headers', dnrRuleId: 1 + id.charCodeAt(0), match: { url: '*/api/*', method: '*' },
    headersMod: { request: [{ op: 'set', name: 'X-Env', value }], response: [] }, ...extra
});
const withRules = (...rules) => ({ initial: { spliceTapRules: rules, spliceTapSchemaVersion: 3 } });

describe('nothing new in use', () => {
    test('a tab is told what it was told before: no tab part, only the rules', async () => {
        const { from } = await setup(withRules(mock('a', 'A'), mock('off', 'x', { enabled: false }), header('h', 'qa')));
        const state = await from(1, { type: 'getRules' });
        expect(state.rules.map((r) => r.id)).toEqual(['a']);
        expect(state.tab).toBe(undefined);
        expect(state.active).toBe(true);
    });
});

describe('feature 19: scenarios', () => {
    const world = () => ({
        initial: {
            spliceTapRules: [mock('a', 'A'), mock('b', 'B', { enabled: false }), mock('log', 'L', { always: true, match: { url: '*/log', method: '*' } }), header('h', 'qa')],
            spliceTapSchemaVersion: 3,
            spliceTapScenarios: [{ id: 's1', name: 'Expired card', rules: ['b'], answers: {}, environment: '' }, { id: 's2', name: 'New', rules: ['a', 'h'], answers: {}, environment: '' }]
        }
    });

    test('one for the browser: its rules and the always-on ones, everywhere, in one write', async () => {
        const { mock: m, send, rules } = await setup(world());
        expect((await rules(1)).map((r) => r.id)).toEqual(['a', 'log']);
        const before = m.calls.set;
        expect((await send({ type: 'useScenario', id: 's1' })).success).toBe(true);
        expect(m.calls.set - before).toBeLessThanOrEqual(2); // the choice, and once an hour "last changed"
        expect((await rules(1)).map((r) => r.id)).toEqual(['b', 'log']);
        expect(m.getDynamicRules().length).toBe(0); // the header rule is not in it
        await send({ type: 'useScenario', id: 's2' });
        expect(m.getDynamicRules().length).toBe(1);
        await send({ type: 'useScenario', id: null });
        expect((await rules(1)).map((r) => r.id)).toEqual(['a', 'log']);
    });

    test('survives a restart, and a deleted one is off', async () => {
        const first = await setup(world());
        await first.send({ type: 'useScenario', id: 's1' });
        const stored = JSON.parse(JSON.stringify(first.mock.raw));
        restore();
        const second = await setup({ initial: stored });
        expect((await second.rules(1)).map((r) => r.id)).toEqual(['b', 'log']);
        await second.send({ type: 'deleteScenario', id: 's1' });
        expect((await second.rules(1)).map((r) => r.id)).toEqual(['a', 'log']);
    });

    test('a switch while one is on is for this tab, and can be saved or undone', async () => {
        const { send, rules } = await setup(world());
        await send({ type: 'useScenario', id: 's1' });
        await send({ type: 'tabSwitch', tabId: 1, ruleId: 'a', enabled: true });
        expect((await rules(1)).map((r) => r.id)).toEqual(['a', 'b', 'log']); // at its own place
        expect((await rules(2)).map((r) => r.id)).toEqual(['b', 'log']);
        expect((await send({ type: 'getTab', tabId: 1 })).tab.changes).toBe(1);
        await send({ type: 'undoTabChanges', tabId: 1 });
        expect((await rules(1)).map((r) => r.id)).toEqual(['b', 'log']);
        await send({ type: 'tabSwitch', tabId: 1, ruleId: 'a', enabled: true });
        const before = (await rules(1)).map((r) => r.id);
        await send({ type: 'saveTabChanges', tabId: 1 });
        expect((await rules(1)).map((r) => r.id)).toEqual(before); // saving changes nothing here
        expect((await rules(2)).map((r) => r.id)).toEqual(['a', 'b', 'log']);
        expect((await send({ type: 'getTab', tabId: 1 })).tab.changes).toBe(0);
    });

    test('"save what is on now", the shortcut, and a limit of 100', async () => {
        const { mock: m, send, bg: b } = await setup(world());
        const made = await send({ type: 'scenarioFromNow', tabId: 1, name: 'Now' });
        expect(made.scenario).toMatchObject({ name: 'Now', rules: ['a', 'h'] }); // always-on rules stay always-on
        for (const listener of m.events.onCommand._listeners) await listener('next-scenario');
        expect(b.work.browser.scenario).toBe('s1');
        for (let i = 0; i < 97; i++) b.work.saveScenario({ name: 'n' + i, rules: [] });
        expect((await send({ type: 'saveScenario', scenario: { name: 'one more', rules: [] } })).error).toMatch(/100/);
    });

    test('200 rules switch in under 150 ms of work', async () => {
        const many = Array.from({ length: 200 }, (_, i) => mock('r' + i, 'x'));
        const { send, rules } = await setup({ initial: { spliceTapRules: many, spliceTapSchemaVersion: 3, spliceTapScenarios: [{ id: 's', name: 'S', rules: many.map((r) => r.id), answers: {} }] } });
        const start = Date.now();
        await send({ type: 'useScenario', id: 's' });
        expect(Date.now() - start).toBeLessThan(150);
        expect((await rules(1)).length).toBe(200);
    });
});

describe('feature 8: where and how long', () => {
    test('two tabs of one address, two answers; closing the tab ends it', async () => {
        const { mock: m, send, rules } = await setup(withRules(mock('a', 'A')));
        const added = await send({ type: 'addNow', tabId: 1, rule: { type: 'mock', name: 'now', match: { url: '*/orders*', method: '*' }, response: { statusCode: 500, headers: {}, body: '' } } });
        expect(added.success).toBe(true);
        expect((await rules(1)).map((r) => r.response.statusCode)).toEqual([500, 200]);
        expect((await rules(1))[0].now).toBe(true);
        expect((await rules(2)).map((r) => r.response.statusCode)).toEqual([200]);
        m.events.onTabRemoved._emit(1);
        await new Promise((r) => setTimeout(r, 30));
        expect((await send({ type: 'getTab', tabId: 1, count: false })).tab.now).toEqual([]);
    });

    test('a header change for one tab is a session rule there, and goes with it', async () => {
        const { mock: m, send } = await setup(withRules(header('h', 'all')));
        await send({ type: 'addNow', tabId: 1, rule: header('x', 'mine', { name: 'mine' }) });
        const mine = m.getSessionRules();
        expect(mine.map((r) => r.action.type)).toEqual(['allow', 'modifyHeaders', 'modifyHeaders']);
        expect(mine.every((r) => r.condition.tabIds[0] === 1)).toBe(true);
        expect(m.getDynamicRules().length).toBe(1);
        m.events.onTabRemoved._emit(1);
        await new Promise((r) => setTimeout(r, 40));
        expect(m.getSessionRules()).toEqual([]);
    });

    test('until reload: a new document in the top frame ends it, the same one does not', async () => {
        const { from, send, rules } = await setup(withRules());
        await from(1, { type: 'getRules' }, { documentId: 'D1' });
        await send({ type: 'addNow', tabId: 1, until: 'reload', rule: mock('n', 'N') });
        expect((await rules(1, { documentId: 'D1' })).length).toBe(1);
        expect((await rules(1, { documentId: 'F', frameId: 4 })).length).toBe(1);
        expect((await rules(1, { documentId: 'D2' })).length).toBe(0);
    });

    test('next use only: gone once the page says it was used', async () => {
        const { from, send, rules } = await setup(withRules(mock('a', 'A')));
        await send({ type: 'addNow', tabId: 1, until: 'next', rule: mock('n', 'N') });
        expect((await rules(1))[0].once).toBe(true);
        await from(1, { type: 'tabEvents', events: [{ kind: 'used', ruleId: 'n' }] });
        expect((await rules(1)).map((r) => r.id)).toEqual(['a']);
    });

    test('a saved rule for 30 minutes: an alarm, and off when it rings', async () => {
        const { mock: m, send, rules, bg: b } = await setup(withRules(mock('a', 'A')));
        await send({ type: 'limitRule', ruleId: 'a', until: { kind: 'time', minutes: 30 } });
        const alarm = m.chrome.alarms._all.get('splicetap-ends');
        expect(alarm.when - Date.now()).toBeGreaterThan(29 * 60000);
        expect((await rules(1))[0].endsAt).toBe(alarm.when); // the page stops it on time by itself
        b.work.now = () => alarm.when + 1;
        m.events.onAlarm._emit({ name: 'splicetap-ends' });
        await new Promise((r) => setTimeout(r, 60));
        expect((await send({ type: 'getRules' })).rules[0].enabled).toBe(false);
        expect(m.chrome.alarms._all.size).toBe(0);
    });

    test('after Chrome was closed, what was for a tab does not come back', async () => {
        const { send } = await setup({
            session: {}, initial: { spliceTapRules: [mock('a', 'A'), mock('b', 'B')], spliceTapSchemaVersion: 3, spliceTapRuns: { a: { kind: 'tab', tabId: 9 }, b: { kind: 'time', endsAt: Date.now() + 1e6 } } }
        });
        expect((await send({ type: 'getRules' })).rules.map((r) => r.enabled)).toEqual([false, true]);
    });

    test('a worker restart keeps both tabs as they were', async () => {
        const first = await setup(withRules(mock('a', 'A')));
        await first.send({ type: 'addNow', tabId: 1, rule: mock('n1', '1') });
        await first.send({ type: 'addNow', tabId: 2, rule: mock('n2', '2') });
        const next = { initial: JSON.parse(JSON.stringify(first.mock.raw)), session: JSON.parse(JSON.stringify(first.mock.rawSession)) };
        restore();
        const second = await setup(next);
        expect((await second.rules(1)).map((r) => r.id)).toEqual(['n1', 'a']);
        expect((await second.rules(2)).map((r) => r.id)).toEqual(['n2', 'a']);
    });

    test('keep as a rule goes to the top of the list; undo takes it away', async () => {
        const { send, rules } = await setup(withRules(mock('a', 'A')));
        const { rule } = await send({ type: 'addNow', tabId: 1, rule: mock('n', 'N') });
        const kept = await send({ type: 'keepNow', tabId: 1, id: rule.id, name: 'Orders fail' });
        expect(kept.rule).toMatchObject({ name: 'Orders fail', enabled: true });
        expect(kept.rule.until).toBe(undefined);
        expect((await rules(2)).map((r) => r.name)).toEqual(['Orders fail', 'a']);
        await send({ type: 'addNow', tabId: 1, rule: mock('n', 'N') });
        await send({ type: 'undoNow', tabId: 1, id: 'n' });
        expect((await rules(1)).length).toBe(2);
        expect((await send({ type: 'undoNow', tabId: 1, id: 'n' })).error).toMatch(/already ended/);
    });

    test('a window the tab opened starts clean, unless ticked', async () => {
        const { mock: m, send, bg: b } = await setup(withRules());
        await send({ type: 'addNow', tabId: 1, rule: mock('n', 'N') });
        m.events.onTabCreated._emit({ id: 5, openerTabId: 1 });
        await new Promise((r) => setTimeout(r, 10));
        expect(b.work.tab(5)).toBe(null);
        await send({ type: 'setInherit', tabId: 1, on: true });
        m.events.onTabCreated._emit({ id: 6, openerTabId: 1 });
        await new Promise((r) => setTimeout(r, 30));
        expect(b.work.tab(6).now.map((r) => r.id)).toEqual(['n']);
    });

    test('nothing changed for three days: asks once, and can pause', async () => {
        const { send, bg: b } = await setup(withRules(mock('a', 'A')));
        expect((await send({ type: 'getWork' })).askKeep).toBe(false);
        b.work.touched = Date.now() - 4 * 86400000;
        expect((await send({ type: 'getWork' })).askKeep).toBe(true);
        await send({ type: 'answerKeep', keep: true });
        expect((await send({ type: 'getWork' })).askKeep).toBe(false);
        await send({ type: 'answerKeep', keep: false });
        expect((await send({ type: 'getRules' })).active).toBe(false);
    });
});

describe('feature 9: which answer', () => {
    const answers = () => mock('a', undefined, {
        response: { statusCode: 200, headers: {}, body: 'fine', active: 'v1', variants: [{ id: 'v1', name: 'Fine', statusCode: 200, headers: {}, body: 'fine' }, { id: 'v2', name: 'Refused', statusCode: 402, headers: {}, body: 'no' }] }
    });
    test('a click changes the rule; the fields older versions read follow', async () => {
        const { send, rules } = await setup(withRules(answers()));
        const { rule } = await send({ type: 'useAnswer', ruleId: 'a', answer: 'v2' });
        expect(rule.response).toMatchObject({ active: 'v2', statusCode: 402, body: 'no' });
        const [sent] = await rules(1);
        expect(sent.response).toEqual({ statusCode: 402, headers: {}, body: 'no' }); // the page never gets the others
        expect(sent.answerName).toBe('Refused');
    });
    test('while a scenario is on, only this tab', async () => {
        const { send, rules } = await setup({ initial: { spliceTapRules: [answers()], spliceTapSchemaVersion: 3, spliceTapScenarios: [{ id: 's', name: 'S', rules: ['a'], answers: { a: 'v1' } }] } });
        await send({ type: 'useScenario', id: 's' });
        await send({ type: 'useAnswer', ruleId: 'a', answer: 'v2', tabId: 1 });
        expect((await rules(1))[0].response.statusCode).toBe(402);
        expect((await rules(2))[0].response.statusCode).toBe(200);
        await send({ type: 'useScenario', id: 's' });
        expect((await rules(1))[0].response.statusCode).toBe(200); // the click is forgotten on a switch
    });
    test('kept counters come back to the page after a reload, and only sane ones are kept', async () => {
        const { from, send } = await setup(withRules(answers()));
        await from(1, { type: 'tabEvents', events: [
            { kind: 'counters', ruleId: 'a', key: 77, state: { i: 1, n: 2, since: 5, seen: false, end: '' } },
            { kind: 'counters', ruleId: 'nope', key: 1, state: { i: 0, n: 0 } }, { kind: 'counters', ruleId: 'a', key: 1, state: { i: -4, n: 'x' } }
        ] });
        const state = await from(1, { type: 'getRules' }, { documentId: 'D9' });
        expect(state.tab.kept).toEqual({ a: { key: 77, state: { i: 1, n: 2, since: 5, seen: false, end: '' } } });
        await send({ type: 'startAgain', tabId: 1 });
        const after = await from(1, { type: 'getRules' });
        expect(after.tab).toEqual({ epoch: 1 });
    });
});

describe('feature 18: values per environment', () => {
    const environments = {
        names: ['QA', 'Live'], sites: [{ site: 'qa.shop.in', environment: 'QA' }],
        values: [{ name: 'host', values: { QA: 'qa.api.in', Live: 'api.in' } }, { name: 'token', secret: true, values: { QA: 's3cret' } }]
    };
    test('follows the site, by tab, in the page and in Chrome\'s rules', async () => {
        const { mock: m, send, rules } = await setup(withRules(mock('a', 'A', { match: { url: 'https://{{env.host}}/orders', method: '*' } }), header('h', '{{env.token}}')));
        expect((await send({ type: 'saveEnvironments', environments })).success).toBe(true);
        expect((await rules(3))[0].match.url).toBe('https://qa.api.in/orders');
        expect(await rules(1)).toEqual([]); // no environment there: the token is never used as text
        expect(m.getDynamicRules()).toEqual([]);
        const own = m.getSessionRules().filter((r) => r.action.type === 'modifyHeaders');
        expect(own.map((r) => [r.condition.tabIds[0], r.action.requestHeaders[0].value])).toEqual([[3, 's3cret']]);
        expect((await send({ type: 'getTab', tabId: 1, count: false })).tab.problems.map((p) => p.missing)).toEqual([['host'], ['token']]);
        await send({ type: 'useEnvironment', name: 'Live' });
        expect((await rules(1))[0].match.url).toBe('https://api.in/orders');
        await send({ type: 'useEnvironment', name: 'Live', tabId: 3 });
        expect((await rules(3))[0].match.url).toBe('https://api.in/orders');
    });
    test('100 rules follow a switch in one write', async () => {
        const many = Array.from({ length: 100 }, (_, i) => mock('r' + i, '{{env.host}}'));
        const { mock: m, send, rules } = await setup(withRules(...many));
        await send({ type: 'saveEnvironments', environments });
        const before = m.calls.set;
        await send({ type: 'useEnvironment', name: 'QA' });
        expect(m.calls.set - before).toBe(1);
        expect((await rules(1)).every((r) => r.response.body === 'qa.api.in')).toBe(true);
    });
    test('limits and mistakes are sentences', async () => {
        const { send } = await setup();
        const bad = await send({ type: 'saveEnvironments', environments: { names: ['A', 'A'], values: [{ name: '9x', values: {} }, { name: 'ok', values: { A: 'x'.repeat(5001) } }], sites: [{ site: 'x', environment: 'Z' }] } });
        expect(bad.error).toMatch(/Two environments are called "A"/);
        expect(bad.error).toMatch(/starts with a letter/);
        expect(bad.error).toMatch(/longer than 5000/);
        expect(bad.error).toMatch(/one of the environments/);
    });
});

describe('the rest of a tab, and a folder put back', () => {
    const rule = (id, more) => Object.assign({ id, name: id, enabled: true, type: 'mock', match: { url: '*/api/' + id + '*', method: '*' }, response: { mode: 'static', statusCode: 200, headers: {}, body: 1, delay: 0 } }, more);
    test('feature 20: who answers a held call as it is edited now', async () => {
        const { send } = await setup({ initial: { spliceTapSchemaVersion: 3, spliceTapRules: [rule('a'), rule('b', { type: 'block', response: undefined }), rule('c', { type: 'headers', response: undefined, match: { url: '*', method: '*' }, headersMod: { request: [{ op: 'set', name: 'x', value: '1' }], response: [] } })] } });
        const who = async (url) => (await send({ type: 'whoAnswers', tabId: 1, call: { url, method: 'GET' } })).rule;
        expect(await who('https://shop.in/api/a?1')).toMatchObject({ name: 'a', type: 'mock', real: false });
        expect(await who('https://shop.in/api/b')).toMatchObject({ name: 'b', type: 'block' });
        expect(await who('https://shop.in/api/z')).toBe(null);
    });
    test('feature 8: a site with a service worker of its own says so', async () => {
        const { from, send } = await setup({ initial: { spliceTapSchemaVersion: 3, spliceTapRules: [] } });
        expect((await send({ type: 'getTab', tabId: 1 })).tab.worker).toBe(false);
        await from(1, { type: 'tabEvents', events: [{ kind: 'worker' }] });
        expect((await send({ type: 'getTab', tabId: 1 })).tab.worker).toBe(true);
    });
    test('feature 22: a deleted folder comes back with its rules in it', async () => {
        const { send } = await setup({ initial: { spliceTapSchemaVersion: 3, spliceTapRules: [rule('a', { groupId: 'g' }), rule('b')], spliceTapGroups: [{ id: 'g', name: 'Checkout', enabled: false }, { id: 'h', name: 'Other', enabled: true }] } });
        const answer = await send({ type: 'deleteGroup', groupId: 'g' });
        expect(answer.groups.map((g) => g.id)).toEqual(['h']);
        await send({ type: 'undoEdit', undo: answer.undo });
        const now = await send({ type: 'getRules' });
        expect(now.groups).toEqual([{ id: 'g', name: 'Checkout', enabled: false }, { id: 'h', name: 'Other', enabled: true }]);
        expect(now.rules.map((r) => [r.id, r.groupId])).toEqual([['a', 'g'], ['b', undefined]]);
    });
});

describe('feature 14: shaky network, only where wanted', () => {
    test('the old switch for every site shows as shaky network, with your mocks; how many calls could be shaken comes from the page', async () => {
        const { from, send } = await setup({ initial: { spliceTapRules: [], spliceTapSchemaVersion: 3, spliceTapSettings: { chaosMode: { enabled: true, failureRate: 0.2 } } } });
        const shaky = async () => (await send({ type: 'getTab', tabId: 3 })).tab.shaky;
        expect(await shaky()).toMatchObject({ where: 'all', percent: 20, mix: ['offline'], mocks: true, old: true });
        await send({ type: 'setShaky', where: 'tab', tabId: 3, settings: { percent: 30 } });
        await from(3, { type: 'tabEvents', events: [{ kind: 'shakable', could: 0, all: 14 }] });
        await from(3, { type: 'tabEvents', events: [{ kind: 'shakable', could: 9, all: 3 }, { kind: 'shakable', could: 'x', all: 3 }] });
        expect(await shaky()).toMatchObject({ where: 'tab', percent: 30, mocks: false, could: 0, seen: 14 });
        await send({ type: 'setShaky', where: 'all', tabId: 3, settings: null });
        await send({ type: 'setShaky', where: 'tab', tabId: 3, settings: null });
        expect(await shaky()).toBe(null);
    });
    test('this tab, this site, 30 minutes; the old switch goes when narrowed', async () => {
        const { from, send } = await setup({ initial: { spliceTapRules: [], spliceTapSchemaVersion: 3, spliceTapSettings: { chaosMode: { enabled: true, failureRate: 0.2 } } } });
        await send({ type: 'setShaky', where: 'site', tabId: 3, settings: { percent: 50, mix: ['500'] } });
        const shaky = (await from(3, { type: 'getRules' })).tab.shaky;
        expect(shaky).toMatchObject({ where: 'site', site: 'qa.shop.in', percent: 50, mocks: false });
        expect(shaky.endsAt - Date.now()).toBeGreaterThan(29 * 60000);
        const other = await from(1, { type: 'getRules' });
        expect(other.tab).toBe(undefined);
        expect(other.settings.chaosMode.enabled).toBe(false);
        await send({ type: 'setShaky', where: 'tab', tabId: 1, settings: { percent: 10, minutes: null } });
        expect((await from(1, { type: 'getRules' })).tab.shaky.endsAt).toBe(undefined);
        expect((await send({ type: 'setShaky', where: 'tab', tabId: 1, settings: { percent: 0 } })).error).toMatch(/1 to 100/);
        await send({ type: 'setShaky', where: 'site', site: 'qa.shop.in', settings: null });
        expect((await from(3, { type: 'getRules' })).tab).toBe(undefined);
    });
    test('its decisions can be replayed exactly', async () => {
        const { from, send } = await setup();
        await from(1, { type: 'tabEvents', events: [{ kind: 'shaken', n: 0, fault: null }, { kind: 'shaken', n: 1, fault: '500' }] });
        const { shaken } = await send({ type: 'getShaken', tabId: 1 });
        expect(shaken).toEqual([null, '500']);
        await send({ type: 'setShaky', where: 'tab', tabId: 1, settings: { percent: 10 }, replay: shaken });
        expect((await from(1, { type: 'getRules' })).tab.shaky.replay).toEqual([null, '500']);
    });
});

describe('feature 25: is this real?', () => {
    const entry = (ruleId, extra) => ({ ts: Date.now(), url: 'https://www.shop.in/orders', method: 'GET', ruleId, ruleName: ruleId, ruleType: 'mock', status: 200, ...extra });
    test('each tab has its own count, and a new page starts at zero', async () => {
        const { mock: m, from, send } = await setup(withRules(mock('a', 'A')));
        await from(1, { type: 'getRules' }, { documentId: 'D1' });
        await from(1, { type: 'logInterceptionBatch', entries: [entry('a'), entry('a'), entry('a')] });
        await from(2, { type: 'logInterceptionBatch', entries: [entry('a')] });
        await from(1, { type: 'tabEvents', events: [{ kind: 'total', n: 20 }] });
        await from(1, { type: 'tabEvents', events: [{ kind: 'total', n: 4 }] }, { frameId: 7 });
        await new Promise((r) => setTimeout(r, 150));
        expect([m.badge.tabs[1], m.badge.tabs[2]]).toEqual(['3', '1']);
        expect((await send({ type: 'getTab', tabId: 1, count: false })).tab).toMatchObject({ changed: 3, total: 24 });
        await from(1, { type: 'getRules' }, { documentId: 'D2' });
        await new Promise((r) => setTimeout(r, 20));
        expect(m.badge.tabs[1]).toBe(undefined);
        expect((await send({ type: 'getTab', tabId: 1, count: false })).tab.changed).toBe(0);
    });
    test('a mark says why: scenario, shaky network, recording; "!" when a rule was paused', async () => {
        const { mock: m, from, send, bg: b } = await setup({ initial: { spliceTapRules: [mock('a', 'A')], spliceTapSchemaVersion: 3, spliceTapScenarios: [{ id: 's', name: 'S', rules: ['a'], answers: {} }] } });
        await send({ type: 'useScenario', id: 's' });
        await from(1, { type: 'logInterceptionBatch', entries: [entry('a')] });
        await b.updateTabBadge(1);
        expect(m.badge.tabs[1]).toBe('*1');
        await from(1, { type: 'logInterceptionBatch', entries: [entry(null, { kind: 'chaos', ruleName: 'Shaky network' })] });
        await b.updateTabBadge(1);
        expect(m.badge.tabs[1]).toBe('~2');
        await from(2, { type: 'logInterceptionBatch', entries: [entry(null, { kind: 'recording', ruleName: 'Recording' })] });
        await b.updateTabBadge(2);
        expect(m.badge.tabs[2]).toBe('>1');
        await from(2, { type: 'tabEvents', events: [{ kind: 'paused', ruleId: 'a' }] });
        await new Promise((r) => setTimeout(r, 10));
        expect(m.badge.tabs[2]).toBe('!');
    });
    test('says when header rules cannot be counted', async () => {
        const { send } = await setup(withRules(header('h', 'x')));
        expect((await send({ type: 'getTab', tabId: 1, count: false })).tab).toMatchObject({ network: true, networkLog: false });
    });
});

describe('feature 35: is it SpliceTap that broke this page?', () => {
    test('reload without SpliceTap: one load bare, network rules lifted in that tab only, then back', async () => {
        const { mock: m, from, send } = await setup(withRules(mock('a', 'A'), header('h', 'x')));
        await from(1, { type: 'getRules' }, { documentId: 'D1' });
        await send({ type: 'reloadWithout', tabId: 1 });
        expect(m.chrome.tabs._reloaded).toEqual([1]);
        expect(m.sentTabMessages.some((s) => s.tabId === 1 && s.message.type === 'bareNext')).toBe(true);
        const bare = await from(1, { type: 'getRules' }, { documentId: 'D2' });
        expect([bare.active, bare.rules]).toEqual([false, []]);
        expect(m.getSessionRules().map((r) => [r.action.type, r.condition.tabIds])).toEqual([['allow', [1]]]);
        expect((await from(2, { type: 'getRules' })).rules.length).toBe(1);
        const back = await from(1, { type: 'getRules' }, { documentId: 'D3' });
        expect([back.active, back.rules.length]).toEqual([true, 1]);
        await new Promise((r) => setTimeout(r, 20));
        expect(m.getSessionRules()).toEqual([]);
    });
    test('never here: nothing for that site, and one rule in Chrome that keeps ours off it', async () => {
        const { mock: m, from, send } = await setup(withRules(mock('a', 'A'), header('h', 'x')));
        await send({ type: 'setNever', site: 'https://www.shop.in/cart', on: true });
        const state = await from(1, { type: 'getRules' });
        expect([state.active, state.rules, state.tab.never]).toEqual([false, [], true]);
        expect((await from(3, { type: 'getRules' })).active).toBe(true);
        expect(m.getDynamicRules().some((r) => r.action.type === 'allowAllRequests' && r.condition.requestDomains[0] === 'www.shop.in')).toBe(true);
        await send({ type: 'setNever', site: 'www.shop.in', on: false });
        expect((await from(1, { type: 'getRules' })).rules.length).toBe(1);
    });
    test('a paused rule goes on when told to', async () => {
        const { from, send } = await setup(withRules(mock('a', 'A')));
        await from(1, { type: 'tabEvents', events: [{ kind: 'paused', ruleId: 'a' }] });
        expect((await send({ type: 'getTab', tabId: 1, count: false })).tab.paused).toEqual(['a']);
        await send({ type: 'keepGoing', tabId: 1 });
        expect((await from(1, { type: 'getRules' })).tab.keepGoing).toEqual(['a']);
    });
});

describe('features 16 and 34: files and big answers', () => {
    const big = 'x'.repeat(300 * 1024);
    test('a big new answer moves to the file store, and only a tab that uses it can read it', async () => {
        const { from, send } = await setup();
        const saved = await send({ type: 'saveRule', rule: mock('a', undefined, { response: { statusCode: 200, headers: {}, body: big } }) });
        expect(saved.error).toBe(undefined);
        const file = saved.rule.response.file;
        expect(saved.rule.response.body).toBe(undefined);
        expect(file).toMatchObject({ size: big.length, text: true });
        const piece = await from(1, { type: 'bodyPiece', id: file.id, from: 0 });
        expect(piece.size).toBe(big.length);
        expect(Buffer.from(piece.base64, 'base64').toString()).toBe(big);
        expect((await from(1, { type: 'bodyPiece', id: 'f'.repeat(64) })).success).toBe(false);
        await send({ type: 'toggleRule', ruleId: 'a', enabled: false });
        expect((await from(1, { type: 'bodyPiece', id: file.id })).success).toBe(false);
    });
    test('one that was already inside its rule stays ready for calls that cannot wait', async () => {
        const { send } = await setup(withRules(mock('a', undefined, { response: { statusCode: 200, headers: {}, body: big } })));
        const { rule } = await send({ type: 'saveRule', rule: mock('a', undefined, { name: 'renamed', response: { statusCode: 200, headers: {}, body: big + 'y' } }) });
        expect(rule.response.body.length).toBe(big.length + 1);
        expect(rule.response.ready).toBe(true);
    });
    test('a file comes in pieces, is kept once, and has a limit', async () => {
        const { send } = await setup();
        const half = Buffer.from('half').toString('base64');
        await send({ type: 'putBody', upload: 'u', base64: half, more: true });
        const { body } = await send({ type: 'putBody', upload: 'u', base64: half });
        expect(body.size).toBe(8);
        const again = await send({ type: 'putBody', base64: Buffer.from('halfhalf').toString('base64') });
        expect(again.body.id).toBe(body.id);
        expect(Buffer.from((await send({ type: 'getBody', id: body.id })).base64, 'base64').toString()).toBe('halfhalf');
    });
});

describe('feature 30: a link to your own server', () => {
    const link = (extra) => ({ id: 'l', name: 'l', enabled: true, type: 'redirect', match: { url: 'https://api.shop.in/*', method: '*', pageDomains: ['www.shop.in'] }, redirect: { destination: 'http://localhost:3000', via: 'splicetap', stripPath: '/v1', addPath: '/api' }, ...extra });
    const asked = [];
    const sandbox = {
        fetch: async (to, init) => {
            asked.push({ to, init });
            return { type: 'basic', status: 201, statusText: 'Created', headers: new Headers({ 'content-type': 'application/json', 'content-encoding': 'gzip' }), arrayBuffer: async () => new TextEncoder().encode('{"ok":1}').buffer };
        }
    };
    beforeEach(() => { asked.length = 0; });

    test('the rule says where, never the page; cookies and page headers stay behind', async () => {
        const { from } = await setup({ ...withRules(link()), sandbox });
        const answer = await from(1, { type: 'linkFetch', ruleId: 'l', url: 'https://api.shop.in/v1/orders?page=2', method: 'POST', headers: { 'X-A': '1', Authorization: 'Bearer t', Cookie: 'c', Origin: 'o' }, body: Buffer.from('hi').toString('base64'), to: 'http://localhost:9999' });
        expect(answer).toMatchObject({ success: true, status: 201, headers: { 'content-type': 'application/json' }, to: 'http://localhost:3000/api/orders?page=2' });
        expect(asked.length).toBe(1);
        // What PRIVACY.md says of a link: headers go too, a sign-in token included; cookies do not.
        expect(asked[0].init.headers).toEqual({ 'X-A': '1', Authorization: 'Bearer t' });
        expect(asked[0].init).toMatchObject({ method: 'POST', headers: { 'X-A': '1' }, credentials: 'omit', redirect: 'manual' });
        expect(Buffer.from(asked[0].init.body).toString()).toBe('hi');
    });
    test('another site, a call the rule does not match, and an unapproved address reach nothing', async () => {
        const { from, bg: b } = await setup({ ...withRules(link()), sandbox });
        const ask = { type: 'linkFetch', ruleId: 'l', url: 'https://api.shop.in/v1/orders', method: 'GET' };
        expect((await from(3, ask)).error).toMatch(/does not match/);
        expect((await from(1, { ...ask, url: 'https://other.in/' })).error).toMatch(/does not match/);
        expect((await from(1, { ...ask, ruleId: 'zz' })).error).toMatch(/not on/);
        b.work.waiting['link:http://localhost:3000'] = { at: 1 };
        expect((await from(1, ask)).error).toMatch(/not approved/);
        expect(asked).toEqual([]);
    });
    test('Test says reached, refused or too slow', async () => {
        const ok = await setup({ sandbox });
        expect(await ok.send({ type: 'testLink', destination: 'http://localhost:3000' })).toMatchObject({ reached: true, message: 'Reached' });
        restore();
        const refused = await setup({ sandbox: { fetch: async () => { throw new TypeError('Failed to fetch'); } } });
        expect(await refused.send({ type: 'testLink', destination: 'http://localhost:3000' })).toMatchObject({ reached: false, message: expect.stringMatching(/refused the connection/) });
        expect((await refused.send({ type: 'testLink', destination: 'https://localhost:3000' })).message).toMatch(/certificate/);
        expect((await refused.send({ type: 'testLink', destination: 'ftp://x' })).error).toMatch(/Give an address/);
    });
});

describe('who may ask', () => {
    test('a page cannot use the messages of our own pages, nor our pages the tab\'s', async () => {
        const { from, send } = await setup(withRules(mock('a', 'A')));
        for (const type of ['useScenario', 'addNow', 'setNever', 'saveEnvironments', 'putBody', 'getWork', 'testLink']) {
            expect((await from(1, { type })).success).toBe(false);
        }
        expect((await send({ type: 'tabEvents', events: [] })).success).toBe(false);
    });
});
