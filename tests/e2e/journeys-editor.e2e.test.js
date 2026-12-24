/**
 * Journeys through the rule editor over a page (tests/e2e/JOURNEYS.md, EDT and
 * TPL): dismissing it, its first-time tip, keeping the keyboard and the scroll
 * to itself, and templates saved and then seen at work by the test server.
 */

const { launch, pageFetch, waitFor } = require('./harness');
const ed = require('./editor-driver');
const { editorOpen, editorClosed, press, storedRules } = require('./journeys-driver');

// The Patch Response template takes `data` out of the real response.
const WITH_DATA = '/rt/api/text?type=application/json&body=' + encodeURIComponent('{"data":1,"kept":2}');

const OUTSIDE = { x: 4, y: 4 };

describe('journeys: the rule editor over a page', () => {
    let h;
    let page;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => {
        await h.reset();
        page = await h.openPage();
        await page.bringToFront();
    });
    afterEach(async () => { if (page && !page.isClosed()) await page.close(); });

    const openEditor = async () => {
        await h.openOverlay(page);
        await editorOpen(page);
        await waitFor(() => ed.activeElementId(page), { label: 'the editor to take the focus' });
    };
    const save = async (name) => {
        await ed.fill(page, 'tmName', name);
        await press(page, 'tmSave');
        await editorClosed(page);
        const [rule] = await storedRules(h);
        // Header rules are Chrome's to apply; the page never holds them.
        if (rule.type !== 'headers') await h.waitForRulesInPage(page, rule.id);
        return rule;
    };
    const tipShown = () => ed.inShadow(page, (root) => root.getElementById('tmHintBar').getClientRects().length > 0);

    test('EDT-22: a click outside the form asks before dropping unsaved changes; a second one drops them', async () => {
        await openEditor();
        await ed.fill(page, 'tmName', 'Half-written');
        await press(page, OUTSIDE);
        await waitFor(async () => /unsaved changes/i.test(await ed.errorText(page)), { label: 'the question' });
        expect(await ed.value(page, 'tmName')).toBe('Half-written');
        await press(page, OUTSIDE);
        await editorClosed(page);
        expect(await storedRules(h)).toEqual([]);
    });

    test('EDT-22: with nothing changed, a click outside just closes it', async () => {
        await openEditor();
        await press(page, OUTSIDE);
        await editorClosed(page);
    });

    test('EDT-25: the first-time tip shows until it is dismissed, and then never again', async () => {
        await h.extensionEval(() => chrome.storage.local.remove('tmOverlayHintSeen'));
        await openEditor();
        await waitFor(tipShown, { label: 'the tip' });
        await press(page, 'tmCancel');
        await editorClosed(page);

        await openEditor(); // not dismissed yet, so it is back
        await waitFor(tipShown, { label: 'the tip again' });
        await press(page, 'tmHintClose');
        await waitFor(async () => !(await tipShown()), { label: 'the tip to go' });
        await press(page, 'tmCancel');
        await editorClosed(page);

        await openEditor();
        await new Promise((r) => setTimeout(r, 500));
        expect(await tipShown()).toBe(false);
    });

    test('EDT-28: Tab goes round inside the editor, and the page behind does not scroll until it closes', async () => {
        await page.evaluate(() => {
            document.body.insertAdjacentHTML('beforeend', '<button id="behind">Behind</button><div style="height:5000px"></div>');
        });
        const scrolled = () => page.evaluate(() => window.scrollY);
        await page.mouse.move(4, 300);
        await page.mouse.wheel({ deltaY: 200 });
        await waitFor(async () => (await scrolled()) === 200, { label: 'the wheel to scroll the page' });

        await openEditor();
        const seen = [];
        for (let i = 0; i < 70; i++) {
            await page.keyboard.press('Tab');
            seen.push(await ed.activeElementId(page));
            expect(await page.evaluate(() => document.activeElement && document.activeElement.id)).not.toBe('behind');
        }
        expect(seen.filter((id) => id === 'tmName').length).toBeGreaterThan(1); // it came round

        await page.mouse.move(5, 300);
        // Not awaited: Chrome may never report back on a turn that scrolls nothing.
        page.mouse.wheel({ deltaY: 200 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 700));
        expect(await scrolled()).toBe(200);

        await page.keyboard.press('Escape');
        await editorClosed(page);
        await page.keyboard.press('End');
        await waitFor(async () => (await scrolled()) > 1000, { label: 'the page to scroll again' });
    });

    // ---- templates -----------------------------------------------------------

    test.each([
        ['TPL-08', 'User-Agent: iPhone (Safari)', /^Mozilla\/5\.0 \(iPhone; CPU iPhone OS .* Safari\//],
        ['TPL-09', 'User-Agent: Android (Chrome)', /^Mozilla\/5\.0 \(Linux; Android .* Chrome\/.* Mobile Safari\//],
        ['TPL-10', 'User-Agent: Googlebot', /compatible; Googlebot\/2\.1/]
    ])('%s: the template "%s": the server sees that browser', async (id, label, agent) => {
        await openEditor();
        const option = await ed.inShadow(page, (root, text) => [...root.getElementById('tmTemplate').options].find((o) => o.textContent === text).value, label);
        await ed.fill(page, 'tmTemplate', option);
        await save(id);
        const seen = await waitFor(async () => {
            const ua = (await pageFetch(page, '/echo')).body.headers['user-agent'];
            return agent.test(ua) ? ua : null;
        }, { label: 'the User-Agent to change' });
        expect(seen).toMatch(agent);
    });

    test('TPL-11: the template "Modify request body (JSON patch)": the server gets the merged body', async () => {
        await openEditor();
        await ed.fill(page, 'tmTemplate', 'modifyRequestBody');
        await save('Body');
        const r = await pageFetch(page, '/rt/api/echo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":7}' });
        expect(JSON.parse(r.body.body)).toEqual({ id: 7, debug: true });
    });

    test('EDT-30 (the first half): each template alone does what it says', async () => {
        await openEditor();
        await ed.fill(page, 'tmTemplate', 'customUserAgent');
        const rule = await save('Agent');
        expect(rule.headersMod.response || []).toEqual([]);
        await h.reset();

        await openEditor();
        await ed.fill(page, 'tmTemplate', 'patchResponse');
        await save('Patch');
        expect((await pageFetch(page, WITH_DATA)).body).toEqual({ kept: 2 });
    });

    // Bug 2 in JOURNEYS.md: a field the second template does not name keeps the first one's value.
    test.failing('EDT-30: CORS Unblock, then Custom User-Agent: the CORS headers are gone', async () => {
        await openEditor();
        await ed.fill(page, 'tmTemplate', 'corsUnblock');
        await ed.fill(page, 'tmTemplate', 'customUserAgent');
        const rule = await save('Agent');
        expect(rule.headersMod.response || []).toEqual([]);
    });

    test.failing('EDT-30: GraphQL Mock, then Patch Response: the patch applies', async () => {
        await openEditor();
        await ed.fill(page, 'tmTemplate', 'graphqlMock');
        await ed.fill(page, 'tmTemplate', 'patchResponse');
        await save('Patch');
        expect((await pageFetch(page, WITH_DATA)).body).toEqual({ kept: 2 });
    });

    test('ran without errors', () => {
        expect(h.allErrors).toEqual([]);
    });
});
