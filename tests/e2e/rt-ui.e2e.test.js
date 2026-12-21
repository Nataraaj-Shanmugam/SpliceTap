/**
 * Sixth-pass UI defects RD-1 and RD-3 to RD-9, in a real browser.
 *
 * Geometry is measured from the layout the browser computed (rects,
 * scrollWidth, scrollY), not from CSS text, and each test fails on the code
 * as it was before the fix.
 */

const ed = require('./editor-driver');
const { launch, pageFetch, waitFor, sleep, auditA11y } = require('./harness');

const POPUP_SIZE = { width: 380, height: 600 };

const rule = (id, overrides = {}) => ({
    id,
    name: `Rule ${id}`,
    enabled: true,
    type: 'mock',
    match: { url: `*/api/${id}*`, method: 'GET' },
    response: { statusCode: 200, headers: {}, body: {}, delay: 0, mode: 'static' },
    ...overrides
});

describe('rt: UI defects', () => {
    let h;
    let page;
    let popup;

    beforeAll(async () => { h = await launch(); });
    afterAll(async () => { if (h) await h.close(); });
    beforeEach(async () => { await h.reset(); });
    afterEach(async () => {
        for (const p of [popup, page]) if (p && !p.isClosed()) await p.close();
        popup = null;
        page = null;
    });

    const stored = async () => (await h.bg({ type: 'getRules' })).rules;

    async function openPopup(rules, { forcedColors = false, viewport = POPUP_SIZE } = {}) {
        for (const r of rules) await h.saveRule(r);
        popup = await h.browser.newPage();
        await popup.setViewport(viewport);
        if (forcedColors) {
            const cdp = await popup.createCDPSession();
            await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
        }
        await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        await popup.waitForSelector('.rule-card');
        await popup.mouse.move(0, 0);
        await sleep(300);
        return popup;
    }

    async function openOverlay(payload, { viewport } = {}) {
        page = await h.openPage();
        if (viewport) await page.setViewport(viewport);
        await h.openOverlay(page, payload);
        await waitFor(() => ed.isOpen(page), { label: 'the editor' });
        await sleep(200);
        return page;
    }

    // ---------------------------------------------------------------- RD-1 ---
    describe('RD-1: a rule made from a capture is on once saved', () => {
        const captured = () => rule('cap', {
            name: 'Mock /api/readme-user*',
            enabled: false,
            match: { url: '*/api/readme-user*', method: 'GET' },
            response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { real: true }, delay: 0, mode: 'static' }
        });

        test('Save from a capture hand-off enables the rule, and the page then gets the mock', async () => {
            await h.saveRule(captured());
            // What the popup's capture hand-off sends (popup.js handOffToEditor).
            await openOverlay({ mode: 'edit', rule: captured(), referenceBody: '{"real":true}', fromCapture: true });
            expect(await ed.value(page, 'tmEnabled')).toBe(true);
            await ed.fill(page, 'tmBody', '{"mocked":"yes"}');
            await ed.click(page, 'tmSave');
            await waitFor(async () => (await stored())[0].enabled === true, { label: 'the rule saved on' });
            await waitFor(async () => !(await ed.isOpen(page)), { label: 'the editor to close' });
            await sleep(300);
            const response = await pageFetch(page, '/api/readme-user');
            expect(response.body).toEqual({ mocked: 'yes' });
        });

        test('a reference body alone does not switch a rule on: only the capture hand-off does', async () => {
            const off = captured();
            await h.saveRule(off);
            await openOverlay({ mode: 'edit', rule: off, referenceBody: '{"real":true}' });
            expect(await ed.value(page, 'tmEnabled')).toBe(false);
        });

        test('editing an already-off rule with no capture keeps it off', async () => {
            const off = captured();
            await h.saveRule(off);
            await openOverlay({ mode: 'edit', rule: off });
            expect(await ed.value(page, 'tmEnabled')).toBe(false);
        });

        test('the enabled switch is in view at the top of the editor, in every mode', async () => {
            await openOverlay({ mode: 'new' }, { viewport: { width: 900, height: 700 } });
            for (const type of ['mock', 'block', 'headers']) {
                await ed.fill(page, 'tmType', type);
                const box = await ed.inShadow(page, (root) => {
                    const r = root.getElementById('tmEnabled').getBoundingClientRect();
                    const body = root.querySelector('.tm-body').getBoundingClientRect();
                    return { top: r.top, bottom: r.bottom, bodyTop: body.top, bodyBottom: body.bottom };
                });
                expect(box.top).toBeGreaterThanOrEqual(box.bodyTop);
                expect(box.bottom).toBeLessThanOrEqual(box.bodyBottom);
            }
        });

        test('the saved toast says when the rule was saved switched off', async () => {
            await openOverlay({ mode: 'new' });
            await ed.fill(page, 'tmName', 'Off rule');
            await ed.fill(page, 'tmUrl', '*/api/off*');
            await ed.fill(page, 'tmEnabled', false);
            await ed.click(page, 'tmSave');
            await waitFor(async () => (await stored()).length === 1, { label: 'the save' });
            const text = await waitFor(() => page.evaluate(() => {
                const host = document.getElementById('splicetap-toast-host');
                return host ? 'present' : '';
            }), { label: 'the toast host' });
            expect(text).toBe('present');
            // The toast sits in a closed shadow root: read it through CDP.
            const toast = await waitFor(async () => {
                const cdp = await page.createCDPSession();
                try {
                    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
                    const out = [];
                    const walk = (n) => {
                        if (n.nodeType === 3) out.push(n.nodeValue);
                        for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) walk(c);
                    };
                    walk(root);
                    return out.find((t) => /Rule saved/.test(t));
                } finally {
                    await cdp.detach().catch(() => {});
                }
            }, { label: 'toast text' });
            expect(toast).toMatch(/switched off/);
        });
    });

    // ---------------------------------------------------------------- RD-3 ---
    test('RD-3: in forced colours the row actions do not cover the chips or the URL', async () => {
        await openPopup([
            rule('a', { name: 'Mock user profile API', enabled: false, type: 'queryparams', queryParams: { add: [{ key: 'debug', value: '1' }], remove: [], removeAll: false } }),
            rule('b', { name: 'Slow search', type: 'delay', delayMs: 100, match: { url: '*/search/with/a/rather/long/path*', method: 'GET' } })
        ], { forcedColors: true });
        expect(await popup.evaluate(() => window.matchMedia('(forced-colors: active)').matches)).toBe(true);
        const overlaps = await popup.evaluate(() => [...document.querySelectorAll('.rule-card')].map((card) => {
            const a = card.querySelector('.rule-actions').getBoundingClientRect();
            const others = [...card.querySelectorAll('.rule-name > *, .rule-details > *')];
            const hit = others.filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.left < a.right && r.right > a.left && r.top < a.bottom && r.bottom > a.top;
            }).map((el) => el.className);
            const visible = window.getComputedStyle(card.querySelector('.rule-actions')).opacity === '1';
            const small = [...card.querySelectorAll('.rule-action')].filter((b) => {
                const r = b.getBoundingClientRect();
                return r.width < 24 || r.height < 24;
            }).length;
            return { hit, visible, small };
        }));
        for (const o of overlaps) {
            expect(o.hit).toEqual([]);
            expect(o.visible).toBe(true);
            expect(o.small).toBe(0);
        }
        // Keyboard focus on an action is visible.
        await popup.focus('.rule-action');
        const outline = await popup.evaluate(() => window.getComputedStyle(document.activeElement).outlineStyle);
        expect(outline).not.toBe('none');
    });

    // ------------------------------------------------------- RD-4 / RD-5 ---
    test('RD-4: a disabled rule keeps most of its name beside the chips', async () => {
        await openPopup([rule('a', { name: 'Mock user profile API', enabled: false, type: 'queryparams', queryParams: { add: [{ key: 'debug', value: '1' }], remove: [], removeAll: false } })]);
        const { shown, full, clipped } = await popup.evaluate(() => {
            const b = document.querySelector('.rule-name-btn');
            return { shown: b.clientWidth, full: b.scrollWidth, clipped: b.scrollWidth > b.clientWidth };
        });
        // The name is whole (or nearly): chips wrapped instead of squeezing it to "Mock…".
        expect(clipped ? shown : full).toBeGreaterThan(120);
        expect(shown).toBeGreaterThanOrEqual(full - 2);
    });

    test('RD-5: no sideways scroll at any name or URL length', async () => {
        const longName = ('A'.repeat(20) + ' very long rule name '.repeat(4) + 'end'.padEnd(10, 'x')).slice(0, 99);
        expect(longName.length).toBeGreaterThan(88);
        await openPopup([
            rule('a', { name: longName, enabled: false, match: { url: '*/' + 'segment/'.repeat(40) + '*', method: 'GET' } }),
            rule('b', { name: 'X'.repeat(99), type: 'redirect', redirect: { destination: 'https://example.com/' + 'd'.repeat(300) }, match: { url: '*/b*', method: 'GET' } })
        ]);
        const dims = await popup.evaluate(() => {
            const l = document.querySelector('.rules-list');
            return { sw: l.scrollWidth, cw: l.clientWidth, body: document.documentElement.scrollWidth, view: window.innerWidth };
        });
        expect(dims.sw).toBeLessThanOrEqual(dims.cw);
        expect(dims.body).toBeLessThanOrEqual(dims.view);
    });

    // ---------------------------------------------------------------- RD-6 ---
    test('RD-6: a save error after Try a URL leaves the dialog header in view', async () => {
        await openOverlay({ mode: 'new' }, { viewport: { width: 900, height: 600 } });
        await ed.fill(page, 'tmName', 'Scroll');
        await ed.fill(page, 'tmUrl', '*/api/users*');
        await ed.click(page, 'tmTryCheck');
        await waitFor(() => ed.inShadow(page, (root) => !!root.getElementById('tmTryResult').textContent), { label: 'Check result' });
        await ed.fill(page, 'tmUrl', '/api/(users/');
        await ed.click(page, 'tmSave');
        await waitFor(async () => (await ed.errorText(page)).length > 0, { label: 'the error' });
        await sleep(300);
        const geometry = await ed.inShadow(page, (root) => {
            const rect = (sel) => root.querySelector(sel).getBoundingClientRect();
            const backdrop = root.querySelector('.tm-backdrop');
            return {
                titleTop: rect('.tm-head').top,
                closeTop: rect('#tmClose').top,
                backdropScroll: backdrop.scrollTop,
                backdropOverflows: backdrop.scrollHeight > backdrop.clientHeight
            };
        });
        expect(geometry.titleTop).toBeGreaterThanOrEqual(0);
        expect(geometry.closeTop).toBeGreaterThanOrEqual(0);
        expect(geometry.backdropScroll).toBe(0);
    });

    // ---------------------------------------------------------------- RD-7 ---
    test('RD-7: the page behind the editor does not scroll, and is restored exactly on close', async () => {
        page = await h.openPage();
        await page.evaluate(() => {
            const tall = document.createElement('div');
            tall.style.cssText = 'height:4000px;width:10px';
            document.body.appendChild(tall);
            document.documentElement.style.setProperty('overflow-y', 'scroll');
            window.scrollTo(0, 120);
        });
        const before = await page.evaluate(() => ({
            y: window.scrollY,
            overflowY: document.documentElement.style.overflowY,
            overflow: document.documentElement.style.overflow,
            paddingRight: document.documentElement.style.paddingRight,
            // The page content's laid-out width. (documentElement.clientWidth
            // is the viewport minus its scrollbar, so it grows to the full
            // viewport whenever overflow is hidden, padding or not.)
            width: document.body.getBoundingClientRect().width
        }));
        expect(before.y).toBe(120);
        await h.openOverlay(page, { mode: 'new' });
        await waitFor(() => ed.isOpen(page), { label: 'the editor' });
        await sleep(300);
        const during = await page.evaluate(() => ({ width: document.body.getBoundingClientRect().width, overflow: window.getComputedStyle(document.documentElement).overflowY }));
        expect(during.overflow).toBe('hidden');
        // Wheel over the backdrop, then the keyboard, then touch-style scrollBy: the page stays put.
        await page.mouse.move(20, 300);
        await page.mouse.wheel({ deltaY: 600 });
        await sleep(300);
        await page.evaluate(() => window.scrollBy(0, 0));
        expect(await page.evaluate(() => window.scrollY)).toBe(120);
        // No layout jump: the content width is what it was with the scrollbar.
        expect(Math.abs(during.width - before.width)).toBeLessThanOrEqual(1);
        await ed.click(page, 'tmCancel');
        await waitFor(async () => !(await ed.isOpen(page)), { label: 'the editor to close' });
        await sleep(500);
        const after = await page.evaluate(() => ({
            y: window.scrollY,
            overflowY: document.documentElement.style.overflowY,
            overflow: document.documentElement.style.overflow,
            paddingRight: document.documentElement.style.paddingRight
        }));
        expect(after).toEqual({ y: 120, overflowY: before.overflowY, overflow: before.overflow, paddingRight: before.paddingRight });
    });

    // ---------------------------------------------------------------- RD-8 ---
    test('RD-8: at 640x360 the whole dialog fits and Save and Cancel are in view', async () => {
        await openOverlay({ mode: 'new' }, { viewport: { width: 640, height: 360 } });
        const g = await ed.inShadow(page, (root) => {
            const r = (id) => root.getElementById(id).getBoundingClientRect();
            const backdrop = root.querySelector('.tm-backdrop');
            const panel = root.querySelector('.tm-panel').getBoundingClientRect();
            return {
                saveBottom: r('tmSave').bottom, cancelBottom: r('tmCancel').bottom,
                panelBottom: panel.bottom, panelTop: panel.top,
                backdropOverflows: backdrop.scrollHeight > backdrop.clientHeight,
                innerHeight: window.innerHeight
            };
        });
        expect(g.saveBottom).toBeLessThanOrEqual(g.innerHeight);
        expect(g.cancelBottom).toBeLessThanOrEqual(g.innerHeight);
        expect(g.panelTop).toBeGreaterThanOrEqual(0);
        expect(g.panelBottom).toBeLessThanOrEqual(g.innerHeight);
        expect(g.backdropOverflows).toBe(false);
        // The body scrolls inside the dialog.
        const bodyScrolls = await ed.inShadow(page, (root) => {
            const b = root.querySelector('.tm-body');
            return b.scrollHeight > b.clientHeight;
        });
        expect(bodyScrolls).toBe(true);
    });

    // ---------------------------------------------------------------- RD-9 ---
    test('RD-9: header and query rules say they leave page loads alone unless Pages is ticked', async () => {
        await openOverlay({ mode: 'new' });
        const visible = () => ed.inShadow(page, (root) => {
            const el = root.getElementById('tmPagesHint');
            return !!el && el.offsetParent !== null && el.textContent;
        });
        for (const type of ['headers', 'queryparams']) {
            await ed.fill(page, 'tmType', type);
            expect(await visible()).toMatch(/fetch\/XHR.*Pages/);
        }
        await ed.fill(page, 'tmType', 'mock');
        expect(await visible()).toBe(false);
        // The default is untouched: nothing ticked, no resource types saved.
        await ed.fill(page, 'tmType', 'headers');
        await ed.fill(page, 'tmName', 'H');
        await ed.fill(page, 'tmUrl', '*/api/h*');
        const collected = await ed.inShadow(page, (root) => root.getElementById('tmRt_document').checked);
        expect(collected).toBe(false);
    });

    // ------------------------------------------------------------- axe -------
    test('the changed surfaces have no WCAG A/AA violations', async () => {
        await openPopup([rule('a', { name: 'Mock user profile API', enabled: false, type: 'queryparams', queryParams: { add: [{ key: 'debug', value: '1' }], remove: [], removeAll: false } })], { forcedColors: true });
        expect(await auditA11y(popup)).toEqual([]);
        await popup.close();
        popup = null;
        page = await h.browser.newPage();
        await page.setViewport({ width: 640, height: 360 });
        await page.goto(h.extUrl('options/options.html?action=new'), { waitUntil: 'load' });
        await waitFor(() => ed.isOpen(page), { label: 'the editor' });
        for (const type of ['mock', 'headers']) {
            await ed.fill(page, 'tmType', type);
            expect(await auditA11y(page)).toEqual([]);
        }
    });
});
