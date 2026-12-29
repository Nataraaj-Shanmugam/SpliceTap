/**
 * Which rule wins: section K of the plan. Its seventeen worked rows, the
 * environment table (feature 18) and what a scenario does with a person's
 * clicks (features 8 and 19). src/setup.js decides the tab's rules, then
 * src/tab-plan.js decides the call, exactly as they do in the browser.
 */
const M = require('../src/matcher');
const F = require('../src/faults');
const T = require('../src/tab-plan');
const Setup = require('../src/setup');

const ORDERS = 'https://api.shop.in/orders';
const at = (url = '*/orders*') => ({ url, method: '*' });
const variant = (id, statusCode) => ({ id, name: id, mode: 'static', statusCode, body: id });
const mock = (id, extra = {}) => ({ id, name: id, enabled: false, type: 'mock', match: at(), response: { mode: 'static', statusCode: 200, body: id }, ...extra });
const withAnswers = (id, extra) => mock(id, { response: { ...variant('ok', 200), variants: [variant('ok', 200), variant('declined', 402)], active: 'ok', ...extra } });
const slow = (id, ms, extra) => ({ id, name: id, enabled: false, type: 'delay', match: at(), delayMs: ms, ...extra });

/** A tab over a world: rules, scenarios...; ask it what happens to a call. */
function tabOf(world) {
    const state = { rules: [], groups: [], scenarios: [], environments: null, browser: {}, tab: {}, runs: {}, tabId: 1, host: 'www.shop.in', ...world };
    const plan = T.createTabPlan({ matcher: M, faults: F, now: () => state.now || Date.now() });
    const sync = () => {
        const setup = Setup.tabSetup(state);
        plan.setTab({ epoch: state.tab.epoch, shaky: setup.shaky, check: state.check, playback: state.playback });
        plan.setRules(setup.rules);
        return setup;
    };
    return {
        state,
        sync,
        change(next) { Object.assign(state, next); return sync(); },
        call(url = ORDERS, method = 'GET') {
            sync();
            const r = plan.decide({ url, method, headers: {}, bodyText: null, resourceType: 'fetch-xhr' }, true);
            if (!r) return 'server';
            const wait = r.also && r.also.wait ? '+' + r.also.wait.delayMs : '';
            const what = r.shaky ? 'shaky' : r.type === 'mock' && r.response ? (r.answerName || r.response.body) : r.id;
            return what + wait;
        }
    };
}

describe('the seventeen worked rows of "Which rule wins"', () => {
    const scenario = (id, rules, extra) => ({ id, name: id, rules, answers: {}, ...extra });

    test('1: browser scenario A, tab scenario B: B only, plus always-on', () => {
        const t = tabOf({
            rules: [mock('a'), mock('b', { match: at('*/cart*') }), mock('on', { match: at('*/me*'), always: true, enabled: true })],
            scenarios: [scenario('A', ['a']), scenario('B', ['b'])], browser: { scenario: 'A' }, tab: { scenario: 'B' }
        });
        expect([t.call(), t.call('https://x/cart'), t.call('https://x/me')]).toEqual(['server', 'b', 'on']);
        t.change({ tab: {} });
        expect([t.call(), t.call('https://x/cart'), t.call('https://x/me')]).toEqual(['a', 'server', 'on']);
    });
    test('2 and 3: a click on another answer holds until a switch, then the scenario is as saved', () => {
        const t = tabOf({
            rules: [withAnswers('pay')], scenarios: [scenario('Declined', ['pay'], { answers: { pay: 'declined' } }), scenario('C', ['pay'], { answers: { pay: 'declined' } })],
            browser: { scenario: 'Declined' }
        });
        expect(t.call()).toBe('declined');
        t.change({ tab: { answers: { pay: 'ok' } } });
        expect(t.call()).toBe('ok');
        expect(t.sync().changes).toBe(1);
        t.change({ browser: { scenario: 'C' }, tab: Setup.switchScenario(t.state.tab, 'C') });
        expect(t.call()).toBe('declined');
        expect(t.sync().changes).toBe(0);
    });
    test('4 and 5: just for now, a failure wins over the mock; a wait leaves the mock to answer', () => {
        const world = { rules: [mock('orders')], scenarios: [scenario('S', ['orders'])], browser: { scenario: 'S' } };
        expect(tabOf({ ...world, tab: { now: [mock('500', { response: { mode: 'static', statusCode: 500, body: '500' } })] } }).call()).toBe('500');
        expect(tabOf({ ...world, tab: { now: [slow('8s', 8000)] } }).call()).toBe('orders+8000');
    });
    test('6 and 7: an always-on delay below is not reached; above, with the tick, the mock is delayed', () => {
        const make = (rules) => tabOf({ rules, scenarios: [scenario('S', ['orders'])], browser: { scenario: 'S' } });
        const wait = (extra) => slow('wait', 50, { always: true, enabled: true, ...extra });
        expect(make([mock('orders'), wait()]).call()).toBe('orders');
        expect(make([wait({ then: 'continue' }), mock('orders')]).call()).toBe('orders+50');
    });
    test('8 and 9: shaky at 100%: a mock is left alone, or fails when mocks are shaken too', () => {
        const shaky = { where: 'all', percent: 100, mix: ['offline'], seed: 's' };
        const make = (mocks) => tabOf({ rules: [mock('orders', { enabled: true })], browser: { shaky: [{ ...shaky, mocks }] } });
        expect(make(false).call()).toBe('orders');
        expect(make(true).call()).toBe('shaky');
    });
    // Row 10 (a held call, edited, then mocked) is in plan-pipeline.test.js, feature 20.
    test('11 and 17: the scenario\'s environment over the site\'s; a hand pick only until a scenario is turned on', () => {
        const environments = { names: ['QA', 'Staging', 'Local'], values: [], sites: [{ site: 'shop.in', environment: 'Staging' }] };
        const t = tabOf({ environments, scenarios: [scenario('S', [], { environment: 'QA' }), scenario('S2', [], { environment: 'Staging' })], browser: { scenario: 'S' } });
        expect(t.sync().environment).toEqual({ name: 'QA', why: 'scenario' });
        t.change({ browser: {}, tab: { environment: 'QA' } });
        expect(t.sync().environment).toEqual({ name: 'QA', why: 'hand' });
        t.change({ browser: { scenario: 'S2' }, tab: Setup.switchScenario(t.state.tab, 'S2') });
        expect(t.sync().environment).toEqual({ name: 'Staging', why: 'scenario' });
    });
    test('12: a rule in order starts at 1 after switching away and back', () => {
        const rule = withAnswers('pay', { steps: { list: [{ variant: 'ok', until: { kind: 'calls', n: 1 } }, { variant: 'declined' }] } });
        const t = tabOf({ rules: [rule], scenarios: [scenario('S', ['pay']), scenario('O', [])], browser: { scenario: 'S' } });
        expect([t.call(), t.call(), t.call()]).toEqual(['ok', 'declined', 'declined']);
        t.change({ browser: { scenario: 'O' }, tab: Setup.switchScenario(t.state.tab, 'O') });
        expect(t.call()).toBe('server');
        t.change({ browser: { scenario: 'S' }, tab: Setup.switchScenario(t.state.tab, 'S') });
        expect(t.call()).toBe('ok');
    });
    test('13: a header rule is no answer: the mock stands and the call never leaves', () => {
        const header = { id: 'h', name: 'h', enabled: true, type: 'headers', match: at(), headersMod: { request: [{ op: 'set', name: 'X-A', value: '1' }] } };
        expect(tabOf({ rules: [header, mock('orders', { enabled: true })] }).call()).toBe('orders');
    });
    test('14: in a check window, from load 2: the case, the recording, or a refusal, whatever the rules say', () => {
        const recorded = (url, body) => ({ key: T.callKey('GET', url), path: T.pathKey('GET', url), url, method: 'GET', response: { mode: 'static', statusCode: 200, body } });
        const recording = { id: 'r', calls: [recorded(ORDERS, 'recorded'), recorded('https://x/me', 'me')] };
        const check = { load: 3, recording, caseKey: T.callKey('GET', ORDERS), response: { mode: 'static', statusCode: 500, body: 'case' } };
        const t = tabOf({ rules: [mock('orders', { enabled: true })], tab: { now: [mock('now')] }, check });
        // On every attempt, retries included.
        expect([t.call(), t.call(), t.call('https://x/me'), t.call('https://x/new'), t.call(ORDERS, 'POST')]).toEqual(['case', 'case', 'me', 'check-refused', 'check-refused']);
    });
    test('15: a rule switched on joins at its own place, never above; the same after Save to scenario', () => {
        const rules = [mock('r1'), mock('r3'), mock('r9')];
        const t = tabOf({ rules, scenarios: [scenario('S', ['r3'])], browser: { scenario: 'S' }, tab: { enabled: { r9: true } } });
        expect(t.call()).toBe('r3');
        const saved = Setup.saveChanges(t.state.scenarios[0], t.state.tab, rules);
        expect(saved.rules).toEqual(['r3', 'r9']);
        t.change({ scenarios: [saved], tab: {} });
        expect(t.call()).toBe('r3');
        t.change({ tab: { enabled: { r1: true } } });
        expect(t.call()).toBe('r1');
    });
    test('16: "send to localhost" just for now wins over the scenario\'s mock', () => {
        const send = { id: 'local', name: 'local', type: 'redirect', match: at(), redirect: { destination: 'http://localhost:3000/' } };
        expect(tabOf({ rules: [mock('orders')], scenarios: [scenario('S', ['orders'])], browser: { scenario: 'S' }, tab: { now: [send] } }).call()).toBe('local');
    });
});

describe('feature 18: values per environment', () => {
    const environments = {
        names: ['QA', 'Staging'],
        values: [{ name: 'host', values: { QA: 'qa.shop.in', Staging: 'st.shop.in' } }, { name: 'token', secret: true, values: { QA: 't"1' } }],
        sites: [{ site: 'qa.shop.in', environment: 'QA' }, { site: '*.st.shop.in', environment: 'Staging' }]
    };
    test.each([
        // hand, scenario, site, browser -> environment, why
        ['QA', 'Staging', 'st.shop.in', 'Staging', 'QA', 'hand'], ['QA', null, null, null, 'QA', 'hand'], ['QA', 'Staging', null, null, 'QA', 'hand'], ['Gone', 'Staging', null, 'QA', 'Staging', 'scenario'],
        [null, 'QA', 'x.st.shop.in', 'Staging', 'QA', 'scenario'], [null, 'QA', null, null, 'QA', 'scenario'], [null, 'Gone', 'qa.shop.in', 'Staging', 'QA', 'site'], [null, null, 'qa.shop.in', 'Staging', 'QA', 'site'],
        [null, null, 'x.st.shop.in', 'QA', 'Staging', 'site'], [null, null, 'other.in', 'QA', 'QA', 'browser'], [null, null, null, 'Staging', 'Staging', 'browser'], [null, null, 'other.in', null, null, 'none']
    ])('hand %s, scenario %s, on %s, browser %s: %s', (hand, scenario, host, browser, name, why) => {
        expect(Setup.environmentFor({ environments, tab: hand ? { environment: hand } : {}, scenario: scenario ? { environment: scenario } : null, browser: { environment: browser }, host })).toEqual({ name, why });
    });
    test('filled in patterns, targets, headers, query and bodies; escaped in a regex and in JSON text', () => {
        const values = Setup.valuesOf(environments, 'QA');
        const rule = {
            id: 'x', type: 'mock', match: { url: '*{{env.host}}*', method: '*', parts: { host: { op: 'regex', value: '^{{env.host}}$' } } },
            response: { headers: { 'X-T': '{{env.token}}' }, body: { t: '{{env.token}}' }, bodyText: '{"t":"{{env.token}}"}' }
        };
        const { rule: out, missing } = Setup.fillRule(rule, values);
        expect(missing).toEqual([]);
        expect(out.match).toEqual({ url: '*qa.shop.in*', method: '*', parts: { host: { op: 'regex', value: '^qa\\.shop\\.in$' } } });
        expect(out.response).toEqual({ headers: { 'X-T': 't"1' }, body: { t: 't"1' }, bodyText: '{"t":"t\\"1"}' });
        expect(Setup.fillRule({ match: { url: '/{{env.host}}/' } }, values).rule.match.url).toBe('/qa\\.shop\\.in/');
        expect(rule.match.url).toBe('*{{env.host}}*');
    });
    test('a value with nothing in this environment turns the rule off, with the reason', () => {
        const rule = mock('m', { enabled: true, response: { statusCode: 200, body: '{{env.token}}' } });
        const setup = Setup.tabSetup({ rules: [rule], environments, browser: { environment: 'Staging' } });
        expect(setup.rules).toEqual([]);
        expect(setup.problems).toEqual([{ ruleId: 'm', kind: 'value', missing: ['token'], environment: 'Staging' }]);
        expect(Setup.tabSetup({ rules: [rule], environments, browser: { environment: 'QA' } }).rules[0].response.body).toBe('t"1');
    });
});

describe('features 8 and 19: where, how long, and what is on', () => {
    test('with nothing new in use the list is the person\'s own switches and groups', () => {
        const rules = [mock('a', { enabled: true }), mock('b'), mock('c', { enabled: true, groupId: 'g' }), mock('d', { enabled: true, groupId: 'h' })];
        const setup = Setup.tabSetup({ rules, groups: [{ id: 'g', enabled: false }, { id: 'h', enabled: true }] });
        expect(setup.rules).toEqual([rules[0], rules[3]]);
        expect(setup).toMatchObject({ scenario: null, shaky: null, problems: [], acts: true });
        expect(Setup.tabSetup({ rules, browser: { active: false } }).acts).toBe(false);
        expect(Setup.tabSetup({ rules, tab: { off: true } }).rules).toEqual([]);
    });
    test('this tab only, a time that ends, next use only', () => {
        const rules = [mock('a', { enabled: true }), mock('b', { enabled: true }), mock('c', { enabled: true })];
        const runs = { a: { tabId: 2 }, b: { endsAt: 1000 }, c: { once: true } };
        const of = (tabId, now) => Setup.tabSetup({ rules, runs, tabId, now }).rules.map((r) => r.id + (r.once ? ' once' : ''));
        expect([of(1, 500), of(2, 500), of(1, 1000)]).toEqual([['b', 'c once'], ['a', 'b', 'c once'], ['c once']]);
    });
    test('how long: a time, the end of today, next use, or an event', () => {
        const noon = new Date(2027, 1, 3, 12, 0).getTime();
        expect(Setup.endOf({ kind: 'time', minutes: 30 }, noon)).toEqual({ endsAt: noon + 1800000 });
        expect(Setup.endOf('day', noon)).toEqual({ endsAt: new Date(2027, 1, 4).getTime() });
        expect([Setup.endOf('next', 0), Setup.endOf('tab', 0), Setup.endOf(undefined, 0)]).toEqual([{ once: true }, {}, {}]);
    });
    test('the earliest end wins, and a tab\'s scenario that has ended gives way to the browser\'s', () => {
        const world = { rules: [mock('a'), mock('b')], scenarios: [{ id: 'T', rules: ['a'] }, { id: 'B', rules: ['b'] }], browser: { scenario: 'B' }, tab: { scenario: 'T', scenarioEndsAt: 1000 }, runs: { a: { endsAt: 700 } } };
        expect(Setup.tabSetup({ ...world, now: 1 }).rules).toMatchObject([{ id: 'a', endsAt: 700 }]);
        expect(Setup.tabSetup({ ...world, now: 800 }).rules).toEqual([]);
        expect(Setup.tabSetup({ ...world, now: 1000 }).rules.map((r) => r.id)).toEqual(['b']);
    });
    test('just for now: newest first, each marked, above everything', () => {
        const setup = Setup.tabSetup({ rules: [mock('a', { enabled: true })], tab: { now: [mock('n2'), mock('n1', { endsAt: 5 })] }, now: 10 });
        expect(setup.rules.map((r) => [r.id, r.now, r.enabled])).toEqual([['n2', true, true], ['a', undefined, true]]);
    });
    test('what is on now becomes a scenario that does the same; a deleted rule is told', () => {
        const rules = [withAnswers('pay', undefined), mock('x', { enabled: true }), mock('all', { enabled: true, always: true })];
        rules[0].enabled = true;
        const before = Setup.tabSetup({ rules });
        const made = Setup.scenarioFromNow(before, {}, rules, 'Now', 's1');
        expect(made).toMatchObject({ rules: ['pay', 'x'], answers: { pay: 'ok' } });
        const off = rules.map((r) => (r.always ? r : { ...r, enabled: false }));
        expect(Setup.tabSetup({ rules: off, scenarios: [made], browser: { scenario: 's1' } }).rules).toEqual(before.rules);
        expect(Setup.tabSetup({ rules: off.slice(1), scenarios: [made], browser: { scenario: 's1' } }).problems).toEqual([{ kind: 'missing', count: 1, scenario: 's1' }]);
    });
    test('which shaky settings: the tab\'s, the scenario\'s, this site\'s, every site\'s', () => {
        const all = { where: 'all', percent: 1 };
        const site = { where: 'site', site: 'shop.in', percent: 2 };
        const world = { host: 'www.shop.in', scenarios: [{ id: 'S', rules: [], shaky: { percent: 3 } }] };
        const percent = (more) => (Setup.tabSetup({ ...world, ...more }).shaky || {}).percent;
        expect(percent({ browser: { shaky: [all, site] } })).toBe(2);
        expect(percent({ browser: { shaky: [all, site] }, host: 'other.in' })).toBe(1);
        expect(percent({ browser: { shaky: [all, site], scenario: 'S' } })).toBe(3);
        expect(percent({ browser: { shaky: [all, site], scenario: 'S' }, tab: { shaky: { percent: 4 } } })).toBe(4);
        expect(percent({ browser: { shaky: [all] }, tab: { shaky: { percent: 4, endsAt: 1 } } })).toBe(1);
    });
    test('200 rules switch in well under 150 ms', () => {
        const rules = Array.from({ length: 200 }, (_, i) => withAnswers('r' + i));
        const world = { rules, scenarios: [{ id: 'S', rules: rules.map((r) => r.id), answers: Object.fromEntries(rules.map((r) => [r.id, 'declined'])) }], browser: { scenario: 'S' } };
        const started = Date.now();
        for (let i = 0; i < 10; i++) Setup.tabSetup(world);
        expect((Date.now() - started) / 10).toBeLessThan(50);
    });
});
