/**
 * Batch 3, group G5 (editor), end to end, in both hosts of the one editor (the
 * in-page overlay: CLOSED shadow root driven through CDP; the options page:
 * OPEN root): PER-64 row editors, PER-61 whole-site Save guard, the Group
 * select, PER-65 Versions. Real trusted input throughout. The pure mapping and
 * the DOM behaviour are in tests/b3-editor.test.js.
 */

const { launch, waitFor, sleep, auditA11y } = require('./harness');
const ed = require('./editor-driver');

const HOSTS = ['overlay', 'options'];

// The background's group and history messages (getRules groups, getRuleHistory,
// restoreRuleVersion) are G2's and are not in this tree: they are stubbed in the
// world the editor runs in. A test that can only pass against the real
// background is marked with this; it must FAIL here (test.failing passes when
// it does) and the coordinator flips it to a plain `test` after the merge.
const afterMerge = test; // flipped after the batch-3 merge

const STUB_SOURCE = `(() => {
    if (globalThis.__b3Stub) return 'already';
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    const stub = globalThis.__b3Stub = { calls: [], canned: {} };
    chrome.runtime.sendMessage = (message, ...rest) => {
        const type = message && message.type;
        stub.calls.push(JSON.parse(JSON.stringify(message)));
        if (type && stub.canned[type] !== undefined) return Promise.resolve(stub.canned[type]);
        if (type === 'getRules' && stub.groups) {
            return real(message, ...rest).then((state) => Object.assign({}, state, { groups: stub.groups }));
        }
        return real(message, ...rest);
    };
    return 'installed';
})()`;

const setupStub = (stub) => `${STUB_SOURCE}; Object.assign(globalThis.__b3Stub, ${JSON.stringify(stub)});`;

async function inEditorWorld(page, hostKind, extensionId, expression) {
    if (hostKind === 'options') return page.evaluate(expression);
    const client = await page.createCDPSession();
    try {
        const contexts = [];
        client.on('Runtime.executionContextCreated', (e) => contexts.push(e.context));
        await client.send('Runtime.enable');
        const ctx = contexts.find((c) => c.auxData && c.auxData.type === 'isolated'
            && String(c.origin).startsWith('chrome-extension://' + extensionId));
        if (!ctx) throw new Error('no content-script world on the page');
        const { result, exceptionDetails } = await client.send('Runtime.evaluate', {
            contextId: ctx.id, expression, awaitPromise: true, returnByValue: true
        });
        if (exceptionDetails) throw new Error('evaluation in the content script failed: ' + (exceptionDetails.exception && exceptionDetails.exception.description || exceptionDetails.text));
        return result.value;
    } finally {
        await client.detach().catch(() => {});
    }
}

describe.each(HOSTS)('B3 editor — %s host', (hostKind) => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await h.reset(); });
    afterEach(async () => {
        if (page && !page.isClosed()) await page.close({ runBeforeUnload: false });
        page = null;
    });

    const inWorld = (expression) => inEditorWorld(page, hostKind, h.extensionId, expression);
    const stubCalls = async () => JSON.parse(await inWorld('JSON.stringify(globalThis.__b3Stub.calls)'));

    async function openEditor(rule, { stub } = {}) {
        if (rule) await h.saveRule(rule);
        if (hostKind === 'overlay') {
            page = await h.openPage();
            if (stub) await inWorld(setupStub(stub));
            await h.openOverlay(page, rule ? { mode: 'edit', rule } : { mode: 'new' });
        } else {
            page = await h.browser.newPage();
            await page.setViewport({ width: 1100, height: 900 });
            if (stub) await page.evaluateOnNewDocument(setupStub(stub));
            const query = rule ? `?editRule=${encodeURIComponent(rule.id)}` : '?action=new';
            await page.goto(h.extUrl('options/options.html' + query), { waitUntil: 'load' });
        }
        await waitFor(() => ed.isOpen(page), { label: 'the editor to open' });
        await sleep(200);
        return page;
    }

    const stored = async () => (await h.bg({ type: 'getRules' })).rules;
    async function saveAndWait(predicate, label) {
        await ed.click(page, 'tmSave');
        return waitFor(async () => {
            const rules = await stored();
            return predicate(rules) ? rules : null;
        }, { label });
    }

    /** Click anything in the editor that has no id (a row's Remove, a Restore) with a real mouse. */
    async function clickSelector(selector) {
        const point = await ed.inShadow(page, (root, sel) => {
            const el = root.querySelector(sel);
            if (!el) return null;
            el.scrollIntoView({ block: 'center' });
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }, selector);
        if (!point) throw new Error('nothing matches ' + selector);
        await page.mouse.click(point.x, point.y);
    }

    /** Type into one cell of a row, the way a person does: focus it, then the keyboard. */
    async function typeCell(key, n, field, text) {
        const ok = await ed.inShadow(page, (root, k, row, f) => {
            const el = root.querySelector(`#${k}_${row} [data-field="${f}"]`);
            if (!el) return false;
            el.focus();
            el.select && el.select();
            return true;
        }, key, n, field);
        if (!ok) throw new Error(`no ${field} in ${key} row ${n}`);
        await page.keyboard.press('Backspace');
        await page.keyboard.type(text);
    }

    const focusedLabel = () => ed.inShadow(page, (root) => (root.activeElement && root.activeElement.getAttribute('aria-label')) || null);
    const seed = (over = {}) => ({
        id: 'seed-1', name: 'Seed', enabled: true, hitCount: 0, created: '2026-01-02T03:04:05.000Z', ...over
    });

    // ---- PER-64 ---------------------------------------------------------------

    test('PER-64: a headers rule built from rows with real typing and a real Save', async () => {
        await openEditor();
        await ed.fill(page, 'tmType', 'headers');
        await ed.fill(page, 'tmName', 'Rows rule');
        await ed.fill(page, 'tmUrl', '*/api/rows/*');
        await ed.click(page, 'tmHdrResAdd');
        await typeCell('tmHdrRes', 1, 'name', 'X-Rows');
        await typeCell('tmHdrRes', 1, 'value', 'yes');
        await ed.click(page, 'tmHdrResAdd');
        await typeCell('tmHdrRes', 2, 'name', 'X-Multi');
        await typeCell('tmHdrRes', 2, 'value', 'a=1');
        await ed.inShadow(page, (root) => {
            const op = root.querySelector('#tmHdrRes_2 [data-field="op"]');
            op.value = 'append';
            op.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await ed.click(page, 'tmHdrReqAdd');
        await typeCell('tmHdrReq', 1, 'name', 'X-Drop');
        await ed.inShadow(page, (root) => {
            const op = root.querySelector('#tmHdrReq_1 [data-field="op"]');
            op.value = 'remove';
            op.dispatchEvent(new Event('change', { bubbles: true }));
        });
        const rules = await saveAndWait((r) => r.length === 1, 'the rule to save');
        expect(rules[0].headersMod).toEqual({
            request: [{ op: 'remove', name: 'X-Drop' }],
            response: [{ op: 'set', name: 'X-Rows', value: 'yes' }, { op: 'append', name: 'X-Multi', value: 'a=1' }]
        });
    });

    test('PER-64: an existing rule opens as rows, a Remove press drops its row, and the rest save unchanged', async () => {
        await openEditor(seed({
            type: 'queryparams', match: { url: '*/api/*', method: '*' },
            queryParams: { add: [{ key: 'a', value: '1' }, { key: 'b', value: '2' }], remove: ['token'] }
        }));
        expect(await ed.inShadow(page, (root) => Array.from(root.querySelectorAll('#tmQpAddRows .tm-kv-row')).map((r) => r.id))).toEqual(['tmQpAdd_1', 'tmQpAdd_2']);
        await clickSelector('#tmQpAdd_1 .tm-kv-remove');
        const rules = await saveAndWait((r) => r[0] && r[0].queryParams.add.length === 1, 'the edited rule to save');
        expect(rules[0].queryParams).toEqual({ add: [{ key: 'b', value: '2' }], remove: ['token'] });
    });

    test('PER-64: a bad header name on row 2 marks and focuses row 2 on a real Save', async () => {
        await openEditor(seed({
            type: 'mock', match: { url: '*/api/*', method: '*' },
            response: { statusCode: 200, headers: { 'X-Ok': '1' }, body: '', delay: 0, mode: 'static' }
        }));
        await ed.click(page, 'tmResHeadersAdd');
        await typeCell('tmResHeaders', 2, 'name', 'bad name');
        await typeCell('tmResHeaders', 2, 'value', 'v');
        await ed.click(page, 'tmSave');
        await waitFor(async () => /bad name/.test(await ed.errorText(page)), { label: 'the error' });
        const state = await ed.inShadow(page, (root) => {
            const row = root.getElementById('tmResHeaders_2');
            const input = row.querySelector('[data-field="name"]');
            return {
                invalid: input.getAttribute('aria-invalid'),
                described: input.getAttribute('aria-describedby'),
                focused: root.activeElement === input,
                firstOk: !root.querySelector('#tmResHeaders_1 [aria-invalid]')
            };
        });
        expect(state).toMatchObject({ invalid: 'true', focused: true, firstOk: true });
        expect(state.described).toContain('tmResHeaders_2Err');
        expect(await focusedLabel()).toBe('Header 2 name');
        expect(await stored()).toEqual([seed({
            type: 'mock', match: { url: '*/api/*', method: '*' },
            response: { statusCode: 200, headers: { 'X-Ok': '1' }, body: '', delay: 0, mode: 'static' }
        })].map((r) => expect.objectContaining({ id: r.id })));
    });

    test('PER-64: the JSON toggle shows the same data, and invalid JSON blocks the switch back', async () => {
        await openEditor();
        await ed.click(page, 'tmResHeadersJson');
        expect(JSON.parse(await ed.value(page, 'tmResHeaders'))).toEqual({ 'Content-Type': 'application/json' });
        await ed.fill(page, 'tmResHeaders', '{"X-Json": "1"');
        await ed.click(page, 'tmResHeadersJson');
        const blocked = await ed.inShadow(page, (root) => ({
            checked: root.getElementById('tmResHeadersJson').checked,
            msg: root.getElementById('tmResHeadersMsg').textContent,
            focused: root.activeElement && root.activeElement.id
        }));
        expect(blocked.checked).toBe(true);
        expect(blocked.msg).toMatch(/Fix the JSON before switching back/);
        expect(blocked.focused).toBe('tmResHeaders');

        await ed.fill(page, 'tmResHeaders', '{"X-Json": "1"}');
        await ed.click(page, 'tmResHeadersJson');
        expect(await ed.inShadow(page, (root) => Array.from(root.querySelectorAll('#tmResHeadersRows .tm-kv-row [data-field]')).map((e) => e.value)))
            .toEqual(['X-Json', '1']);
    });

    // ---- PER-61 ---------------------------------------------------------------

    test('PER-61: a whole-site mock is held with a warning on the first Save and saved on the second', async () => {
        await openEditor();
        await ed.fill(page, 'tmName', 'Everything');
        await ed.fill(page, 'tmUrl', '*example.com/*');
        await ed.click(page, 'tmSave');
        await waitFor(async () => (await ed.inShadow(page, (root) => !root.getElementById('tmWholeSite').hidden)), { label: 'the warning' });
        expect(await ed.inShadow(page, (root) => root.getElementById('tmWholeSite').textContent))
            .toBe('This rule answers every request on example.com. Narrow the URL pattern, or press Save again to keep it.');
        expect(await ed.activeElementId(page)).toBe('tmUrl');
        expect(await stored()).toEqual([]);

        await ed.click(page, 'tmSave');
        const rules = await waitFor(async () => { const r = await stored(); return r.length === 1 ? r : null; }, { label: 'the second Save' });
        expect(rules[0].match.url).toBe('*example.com/*');
    });

    test('PER-61: editing the pattern withdraws the warning', async () => {
        await openEditor();
        await ed.fill(page, 'tmName', 'Everything');
        await ed.fill(page, 'tmUrl', '*');
        await ed.click(page, 'tmSave');
        await waitFor(async () => (await ed.inShadow(page, (root) => !root.getElementById('tmWholeSite').hidden)), { label: 'the warning' });
        await ed.fill(page, 'tmUrl', '*/api/narrow/*');
        expect(await ed.inShadow(page, (root) => root.getElementById('tmWholeSite').hidden)).toBe(true);
        await saveAndWait((r) => r.length === 1, 'the narrowed rule to save');
    });

    // ---- Group ------------------------------------------------------------------

    test('B3-GROUPS: the select lists the groups and a chosen one is sent as groupId', async () => {
        await openEditor(null, { stub: {
            groups: [{ id: 'g1', name: 'Checkout', enabled: true }, { id: 'g2', name: 'Admin', enabled: false }],
            canned: { saveRule: { success: true } }
        } });
        const options = await ed.inShadow(page, (root) => Array.from(root.getElementById('tmGroup').options).map((o) => [o.value, o.textContent]));
        expect(options).toEqual([['', 'No group'], ['g1', 'Checkout'], ['g2', 'Admin (off)']]);
        await ed.fill(page, 'tmName', 'Grouped');
        await ed.fill(page, 'tmUrl', '*/api/grouped/*');
        await ed.fill(page, 'tmGroup', 'g1');
        await ed.click(page, 'tmSave');
        const sent = await waitFor(async () => (await stubCalls()).find((m) => m.type === 'saveRule'), { label: 'saveRule' });
        expect(sent.rule.groupId).toBe('g1');
    });

    afterMerge('B3-GROUPS: with the real background a grouped rule is stored with its groupId', async () => {
        // The group must exist before the editor opens, so its select lists it.
        await h.bg({ type: 'saveGroup', group: { id: 'g1', name: 'Checkout', enabled: true } });
        await openEditor(null);
        await ed.fill(page, 'tmName', 'Grouped');
        await ed.fill(page, 'tmUrl', '*/api/grouped/*');
        await ed.fill(page, 'tmGroup', 'g1');
        await ed.click(page, 'tmSave');
        const rules = await waitFor(async () => { const r = await stored(); return r.length === 1 ? r : null; }, { label: 'the rule' });
        expect(rules[0].groupId).toBe('g1');
    });

    // ---- PER-65 -----------------------------------------------------------------

    const versionsStub = (rule) => ({
        canned: {
            getRuleHistory: { success: true, versions: [{ savedAt: '2026-03-02T10:00:00.000Z', rule: { ...rule, name: 'Earlier name' } }] },
            restoreRuleVersion: { success: true, rule: { ...rule, name: 'Earlier name' } }
        }
    });

    test('PER-65: opening Versions lists an earlier version; Restore reloads the form from the returned rule', async () => {
        const rule = seed({ type: 'mock', match: { url: '*/api/v/*', method: '*' }, response: { statusCode: 200, headers: {}, body: '', delay: 0, mode: 'static' } });
        await openEditor(rule, { stub: versionsStub(rule) });
        expect(await ed.inShadow(page, (root) => root.getElementById('tmVersions').hidden)).toBe(false);
        await clickSelector('#tmVersionsSummary');
        await waitFor(async () => (await ed.inShadow(page, (root) => root.querySelectorAll('#tmVersionsList li').length)) === 1, { label: 'the version list' });
        const row = await ed.inShadow(page, (root) => root.querySelector('#tmVersionsList li').textContent);
        expect(row).toContain('Differs: name');
        expect(row).toContain('Restore');

        await clickSelector('#tmVersionsList button');
        await waitFor(async () => (await ed.value(page, 'tmName')) === 'Earlier name', { label: 'the form to reload' });
        const calls = await stubCalls();
        expect(calls.find((m) => m.type === 'restoreRuleVersion')).toEqual({ type: 'restoreRuleVersion', ruleId: 'seed-1', savedAt: '2026-03-02T10:00:00.000Z' });
        expect(await ed.isOpen(page)).toBe(true);
    });

    test('PER-65: a new rule has no Versions disclosure', async () => {
        await openEditor();
        expect(await ed.inShadow(page, (root) => root.getElementById('tmVersions').hidden)).toBe(true);
    });
});

describe('B3 editor — accessibility on the options host', () => {
    let h;
    let page;
    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    afterEach(async () => { if (page && !page.isClosed()) await page.close(); page = null; });

    const rule = {
        id: 'seed-1', name: 'Seed', enabled: true, hitCount: 0, created: '2026-01-02T03:04:05.000Z',
        type: 'headers', match: { url: '*/api/*', method: '*' },
        headersMod: { request: [{ op: 'set', name: 'X-A', value: '1' }, { op: 'remove', name: 'X-B' }], response: [{ op: 'append', name: 'X-Multi', value: 'a=1' }] }
    };

    async function openOnOptionsPage(theme) {
        await h.reset();
        await h.bg({ type: 'settingsUpdated', settings: { theme } });
        await h.saveRule(rule);
        page = await h.browser.newPage();
        await page.setViewport({ width: 1100, height: 900 });
        await page.evaluateOnNewDocument(setupStub({
            groups: [{ id: 'g1', name: 'Checkout', enabled: true }],
            canned: {
                getRuleHistory: { success: true, versions: [{ savedAt: '2026-03-02T10:00:00.000Z', rule: { ...rule, name: 'Earlier name' } }] }
            }
        }));
        await page.goto(h.extUrl('options/options.html?editRule=seed-1'), { waitUntil: 'load' });
        await waitFor(() => ed.isOpen(page), { label: 'the editor to open' });
        await sleep(300);
    }

    const audit = async (label, violations) => {
        for (const v of await auditA11y(page)) violations.push({ state: label, ...v });
    };

    test.each(['dark', 'light'])('rows, JSON view, row error, whole-site warning and Versions have no WCAG A/AA violations (%s)', async (theme) => {
        await openOnOptionsPage(theme);
        const violations = [];
        await audit('rows', violations);

        await ed.click(page, 'tmHdrReqJson');
        await audit('JSON view', violations);
        await ed.click(page, 'tmHdrReqJson');

        await ed.inShadow(page, (root) => { root.getElementById('tmVersions').open = true; });
        await waitFor(async () => (await ed.inShadow(page, (root) => root.querySelectorAll('#tmVersionsList li').length)) === 1, { label: 'the versions' });
        await audit('versions open', violations);

        await ed.fill(page, 'tmType', 'mock');
        await ed.fill(page, 'tmUrl', '*');
        await ed.click(page, 'tmSave');
        await waitFor(async () => (await ed.inShadow(page, (root) => !root.getElementById('tmWholeSite').hidden)), { label: 'the warning' });
        await audit('whole-site warning', violations);

        await ed.fill(page, 'tmType', 'headers');
        await ed.inShadow(page, (root) => {
            const input = root.querySelector('#tmHdrReq_1 [data-field="name"]');
            input.value = 'bad name';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await ed.fill(page, 'tmUrl', '*/api/*');
        await ed.click(page, 'tmSave');
        await waitFor(async () => /bad name/.test(await ed.errorText(page)), { label: 'the row error' });
        await audit('row error', violations);

        expect(violations).toEqual([]);
    });
});
