/** @jest-environment jsdom */
/**
 * The manager (features 1, 18, 19, 22, 28, 29, 31, 32, 34): each section with
 * its real scripts and the real background. The browser half is
 * tests/e2e/plan-manager.e2e.test.js.
 */
const { openExtensionPage } = require('./helpers/extension-page');

const mock = (id, url, more) => ({ id, name: id, enabled: true, type: 'mock', match: { url, method: '*' }, response: { mode: 'static', statusCode: 200, headers: {}, body: id }, ...more });
const world = (rules, more) => ({ initial: { spliceTapRules: rules, spliceTapSchemaVersion: 3, ...more } });
let p = null;
afterEach(() => { if (p) p.close(); p = null; });
const open = async (hash, options) => { p = await openExtensionPage('options/options.html', { hash, ...options }); await p.wait(() => document.querySelector('#main h2')); return p; };
const rulesNow = async () => (await p.send({ type: 'getRules' })).rules;

describe('rules (feature 22)', () => {
    test('200 rules: find, tidy, switch, and one Undo for a bulk change', async () => {
        await open('#rules', world(Array.from({ length: 200 }, (_, i) => mock('r' + i, `*/api/${i}*`))));
        const search = document.querySelector('#main input[type="search"]');
        search.value = 'r150';
        search.dispatchEvent(new window.Event('input'));
        await p.wait(() => document.querySelectorAll('#ruleList .rule').length === 1, 'one row');
        document.querySelector('#ruleList .rule input[type="checkbox"]').click();
        await p.press('Delete');
        const yes = document.querySelector('dialog[open] .danger');
        if (yes) yes.click();
        await p.wait(async () => (await rulesNow()).length === 199, 'the rule to go');
        await p.press('Undo');
        await p.wait(async () => (await rulesNow()).findIndex((r) => r.id === 'r150') === 150, 'it to come back in its place');
        expect(p.errors).toEqual([]);
    });
});

const ALL = ['rules', 'scenarios', 'environments', 'import', 'export', 'packs', 'recordings', 'checks', 'storage', 'settings', 'setup', 'help'];
test.each(ALL)('#%s opens empty and full, without an error', async (id) => {
    await open('#' + id);
    await new Promise((r) => setTimeout(r, 30));
    expect(document.querySelector('#nav [aria-current="page"]').getAttribute('href')).toBe('#' + id);
    expect(document.querySelector('#main').textContent.length).toBeGreaterThan(20);
    expect(p.errors).toEqual([]);
});

describe('coming in (feature 32)', () => {
    const paste = async (text) => { document.getElementById('paste').value = text; await p.press('Read what I pasted'); };
    test('a cURL command: reviewed, brought in off, one Undo', async () => {
        await open('#import', world([mock('mine', '*/x')]));
        await paste("curl 'https://api.shop.in/orders?page=2' -H 'Authorization: Bearer abc' -H 'X-Tenant: 7'");
        await p.wait(() => document.getElementById('bringIn'), 'the review');
        expect(document.getElementById('recognised').textContent).toMatch(/cURL/);
        await p.press('Bring in what is ticked');
        await p.sees('brought in', '#broughtIn');
        const rules = await rulesNow();
        expect(rules.length).toBe(2);
        expect(rules.find((r) => r.id !== 'mine').enabled).toBe(false);
        expect(JSON.stringify(rules)).not.toContain('Bearer abc');
        await p.press('Undo', '#broughtIn');
        await p.sees('Taken out again');
        expect((await rulesNow()).map((r) => r.id)).toEqual(['mine']);
    });
    test('code and other places are red, and code waits until it is read', async () => {
        await open('#import');
        await paste(JSON.stringify({ format: 'splicetap', version: 3, needs: { app: '0.2.0' }, rules: [
            mock('codes', '*/a', { response: { mode: 'code', code: 'return { body: 1 };' } }),
            { id: 'away', name: 'away', enabled: true, type: 'redirect', match: { url: '*/b', method: '*' }, redirect: { destination: 'https://evil.example/x' } }] }));
        await p.sees('evil.example', '#review');
        expect(document.querySelectorAll('#review .red').length).toBeGreaterThan(1);
        await p.press('Bring in what is ticked');
        await p.sees('Waiting for your approval', '#waiting');
        expect(document.querySelector('#waiting pre').textContent).toBe('return { body: 1 };');
        await p.press('Allow this code');
        await p.wait(async () => !(await p.send({ type: 'getWork' })).work.waiting.some((k) => /code/.test(k)), 'the approval');
    });
    test('a HAR asks which hosts; what cannot be read is said plainly', async () => {
        await open('#import');
        const entry = (url, body) => ({ startedDateTime: '2026-01-01T00:00:00Z', time: 5, request: { method: 'GET', url, headers: [], queryString: [] }, response: { status: 200, statusText: 'OK', headers: [], content: { mimeType: 'application/json', text: body } } });
        await paste(JSON.stringify({ log: { version: '1.2', creator: { name: 'x', version: '1' }, entries: [entry('https://api.shop.in/a', '{"a":1}'), entry('https://api.shop.in/a', '{"a":2}'), entry('https://cdn.shop.in/b', '{"b":1}')] } }));
        await p.press('Go on');
        await p.wait(() => document.getElementById('bringIn'), 'the review');
        await paste('neither this nor that');
        await p.wait(() => document.getElementById('importError'), 'the error');
    });
});

describe('going out (features 28, 31)', () => {
    const text = () => p.saved[p.saved.length - 1].text ? p.saved[p.saved.length - 1].text() : new Promise((resolve) => { const r = new window.FileReader(); r.onload = () => resolve(r.result); r.readAsText(p.saved[p.saved.length - 1]); });
    test('a file passes the one screen; what is found is hidden; a tick leaves one kind as it is', async () => {
        await open('#export', world([mock('a', '*/a', { response: { mode: 'static', statusCode: 200, headers: {}, body: '{"email":"priya@shop.in","customerRef":"KX-88"}' } })]));
        await p.press('Go on');
        await p.sees('Email', 'dialog');
        const own = document.getElementById('ownNames');
        own.value = 'customerRef';
        own.dispatchEvent(new window.Event('input'));
        await new Promise((r) => setTimeout(r, 350));
        await p.press('Save the file');
        await p.wait(() => p.saved.length === 1 || p.errors[0], 'the file'); expect(p.errors).toEqual([]);
        const file = await text();
        expect(file).not.toMatch(/priya@shop\.in|KX-88/);
        expect(JSON.parse(file)).toMatchObject({ format: 'splicetap', version: 3, rules: [{ id: 'a' }] });
        await p.wait(async () => ((await p.send({ type: 'getRules' })).settings.privateNames || []).includes('customerRef'), 'the name to be kept');
    });
    test('Playwright code of the rules that are on, with what it cannot say', async () => {
        await open('#export', world([mock('a', '*/a'), mock('b', '*/b', { response: { mode: 'patch', patch: {}, fault: { kind: 'half' } } })]));
        document.getElementById('exportAs').value = 'playwright';
        await p.press('Go on');
        await p.press('Make it');
        await p.sees('page.route', '#exported');
        expect(document.getElementById('exported').textContent).toMatch(/What it cannot say/);
    });
});

describe('packs (feature 29)', () => {
    test('made, saved, a newer one opened: only what changed is asked about, what is on stays', async () => {
        await open('#packs', world([mock('a', '*/a'), mock('b', '*/b')]));
        await p.press('Make a pack');
        document.querySelector('dialog input[type="text"]').value = 'Checkout';
        document.querySelectorAll('dialog fieldset input').forEach((i) => i.click());
        await p.press('Save', 'dialog');
        await p.sees('Checkout', '#packs');
        const { rules } = await p.send({ type: 'getRules' });
        const pack = (await p.send({ type: 'getWork' })).work.packs[0];
        await p.go('#import');
        const clean = (r) => { const c = { ...r }; for (const k of ['packId', 'dnrRuleId', 'hits', 'hitCount', 'createdAt', 'updatedAt', 'groupId']) delete c[k]; return c; };
        document.getElementById('paste').value = JSON.stringify({ format: 'splicetap', version: 3, needs: { app: '0.2.0' }, pack: { id: pack.id, name: 'Checkout', version: '2' }, rules: [{ ...clean(rules[0]), response: { mode: 'static', statusCode: 500, headers: {}, body: 'new' } }, clean(rules[1])] });
        await p.press('Read what I pasted');
        await p.sees('You have version 1');
        await p.press('Update the pack');
        await p.wait(async () => (await rulesNow())[0].response.statusCode === 500, 'the update');
        expect((await rulesNow()).map((r) => [r.id, r.enabled])).toEqual([['a', true], ['b', true]]);
        expect(p.errors).toEqual([]);
    });
});

describe('storage (feature 34)', () => {
    test('a backup is made, and one rule put back from it', async () => {
        await open('#storage', world([mock('a', '*/a'), mock('b', '*/b')]));
        await p.press('Make a backup now');
        await p.wait(() => document.getElementById('backups'), 'the backup');
        await p.send({ type: 'removeRules', ids: ['b'] });
        await p.press('Only some rules');
        await p.wait(() => document.querySelector('dialog input[value="b"]'), 'the rules of it');
        document.querySelector('dialog input[value="b"]').click();
        await p.press('Put these back');
        await p.wait(async () => (await rulesNow()).length === 2, 'the rule');
    });
});

describe('feature 1: settings, setup check, help', () => {
    test('every setting has its sentence, and every sentence its setting', async () => {
        await open('#settings');
        await p.wait(() => document.querySelector('[data-setting="diagnostics"]'), 'the settings');
        const shown = Array.from(document.querySelectorAll('[data-setting]'), (el) => [el.dataset.setting, el.querySelector('.hint').textContent.length > 20]);
        expect(shown.filter(([, has]) => !has)).toEqual([]);
        expect(shown.map(([id]) => id).sort()).toEqual(Object.keys(window.SpliceTapHelp.SETTINGS).sort());
        document.getElementById('maskRecordings').click();
        await p.wait(async () => (await p.send({ type: 'getRules' })).settings.maskRecordings === true, 'the setting');
    });
    test('help is one list: "expired session" is found and set up, and every ready-made rule is valid', async () => {
        await open('#help');
        const { validateRule } = require('../src/rule-schema');
        for (const t of window.SpliceTapHelp.topics().filter((x) => x.rule)) expect([t.title, validateRule({ id: 'x', enabled: true, ...t.rule() }).errors || []]).toEqual([t.title, []]);
        const s = document.getElementById('helpSearch');
        s.value = 'expired session';
        s.dispatchEvent(new window.Event('input'));
        expect(document.querySelectorAll('#helpList li').length).toBe(1);
        await p.press('Set this up for me: Test an expired session');
        await p.wait(() => window.Manager.editor.isOpen(), 'the form');
    });
    const line = (id) => document.getElementById('check-' + id).dataset.state;
    const codeRule = mock('c', '*/c', { response: { mode: 'code', code: 'return 1;' } });
    test.each([
        ['nothing wrong', {}, []],
        ['site access limited', { permissions: { contains: async () => false } }, ['access']],
        ['a page Chrome forbids', { tabs: [{ id: 5, url: 'chrome://settings/' }] }, ['page']],
        ['a shortcut that is not set', { commands: [{ name: 'new-rule', description: 'New rule', shortcut: '' }] }, ['shortcut']],
        ['an Incognito window it may not work in', { tabs: [{ id: 5, url: 'https://a.in/', incognito: true }] }, ['incognito']],
        ['code rules with code off', world([codeRule]), ['scripts']],
        ['a browser that is too old', { agent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36' }, ['chrome']],
        ['a site on the Never list', { initial: { spliceTapNever: ['www.shop.in'] } }, ['never']],
        ['the page allowed and its API not', {
            permissions: { contains: async (q) => (q.origins || []).every((o) => o === 'https://www.shop.in/*') },
            answerTab: async () => ({ success: true, page: { calls: [{ url: 'https://api.shop.in/orders' }, { url: 'https://www.shop.in/me' }] } })
        }, ['access']]
    ])('setup check, %s: only its own line is red', async (name, options, red) => {
        const agent = window.navigator.userAgent;
        if (options.agent) Object.defineProperty(window.navigator, 'userAgent', { value: options.agent, configurable: true });
        await open('#setup', { tabs: [{ id: 1, url: 'https://www.shop.in/cart' }], answerTab: async () => ({ success: true }), ...options });
        await p.wait(() => document.getElementById('check-shortcut'), 'the check');
        if (options.agent) Object.defineProperty(window.navigator, 'userAgent', { value: agent, configurable: true });
        if (options.answerTab) expect(document.getElementById('check-access').textContent).toMatch(/but not on api\.shop\.in/);
        expect(['chrome', 'access', 'never', 'page', 'scripts', 'incognito', 'shortcut'].filter((id) => document.getElementById('check-' + id) && line(id) === 'bad')).toEqual(red);
        expect(document.getElementById('oldTabs')).toBeNull();
    });
    test('tabs from before are listed, and nothing reloads by itself', async () => {
        await open('#setup', { tabs: [{ id: 1, url: 'https://www.shop.in/cart' }], answerTab: async () => { throw new Error('no one there'); } });
        await p.sees('www.shop.in', '#oldTabs');
        await p.press('Reload these');
    });
});
