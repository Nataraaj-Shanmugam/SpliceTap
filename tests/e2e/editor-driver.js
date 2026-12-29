/**
 * Drive the SpliceTap rule editor from a test, wherever it is mounted.
 *
 * The editor lives in a shadow root. One that is CLOSED is hidden from
 * Puppeteer's selectors, which go through `element.shadowRoot`. The Chrome DevTools Protocol is not limited that
 * way: DOM.getDocument with pierce:true returns closed shadow roots too, so
 * this driver resolves the root through CDP and runs queries against it.
 *
 * Input is real input. Save ignores untrusted clicks (`!e.isTrusted`, the S-1
 * defence in depth), so clicks are issued as mouse events at the control's
 * on-screen position and text is typed through the keyboard — exactly the
 * path a user's input takes, which is the point of an end-to-end test.
 */

const HOST_ID = 'splicetap-rule-editor-host';

/**
 * Feature 21: the editor is on the manager's page or in the side panel. A web
 * page whose panel is open (harness.openInPanel) stands for that panel here.
 */
const where = (page) => (page.panel && !page.panel.isClosed() ? page.panel : page);
/** Chrome may refuse a test the side panel; the same page then opens in a tab beside it. */
async function findPanel(page) {
    if (page.panel && !page.panel.isClosed()) return page.panel;
    // The editor in a tab of its own holds the form itself.
    if (/\/options\/options\.html/.test(page.url())) return null;
    const pages = await page.browser().pages();
    const panel = pages.find((p) => p !== page && /\/panel\/panel\.html\?tab=/.test(p.url())) || null;
    if (panel) {
        page.panel = panel;
        page.once('close', () => { if (!panel.isClosed()) panel.close().catch(() => {}); });
    }
    return panel;
}
const editorFrame = (page) => where(page).mainFrame();

async function findShadowRoot(given) {
    const page = where(given);
    const frame = editorFrame(page);
    // A frame being taken down can leave an evaluation unanswered: give up
    // on it after a moment rather than hang the test.
    let timer;
    const open = await Promise.race([
        frame.evaluate((id) => {
            const host = document.getElementById(id);
            return !!(host && host.shadowRoot && host.isConnected);
        }, HOST_ID).catch(() => false),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2000); })
    ]);
    clearTimeout(timer);
    if (open) return { frame };
    // A closed root (a host that mounts the editor in one) is reachable
    // through CDP: DOM.getDocument with pierce:true returns closed roots too.
    const client = await page.createCDPSession();
    try {
        const { root } = await client.send('DOM.getDocument', { depth: -1, pierce: true });
        const stack = [root];
        while (stack.length) {
            const node = stack.pop();
            const attrs = node.attributes || [];
            for (let i = 0; i < attrs.length; i += 2) {
                if (attrs[i] === 'id' && attrs[i + 1] === HOST_ID && node.shadowRoots && node.shadowRoots[0]) {
                    const { object } = await client.send('DOM.resolveNode', { backendNodeId: node.shadowRoots[0].backendNodeId });
                    return { client, objectId: object.objectId };
                }
            }
            for (const child of node.children || []) stack.push(child);
            for (const sr of node.shadowRoots || []) stack.push(sr);
            if (node.contentDocument) stack.push(node.contentDocument);
        }
    } catch (error) {
        await client.detach().catch(() => {});
        throw error;
    }
    await client.detach().catch(() => {});
    return null;
}

/** Run fn(shadowRoot, ...args) where the editor is and return its (JSON) result. */
async function inShadow(page, fn, ...args) {
    const found = await findShadowRoot(page);
    if (!found) throw new Error('editor is not open (no #' + HOST_ID + ' shadow root)');
    if (found.frame) {
        // A source string, evaluated through the protocol: the extension
        // page's CSP forbids building a function from text in the page.
        return found.frame.evaluate(`(${fn.toString()})(document.getElementById(${JSON.stringify(HOST_ID)}).shadowRoot, ...${JSON.stringify(args)})`);
    }
    try {
        // callFunctionOn binds the target object as `this`, not as an
        // argument, so wrap fn to receive the shadow root first.
        const { result, exceptionDetails } = await found.client.send('Runtime.callFunctionOn', {
            objectId: found.objectId,
            functionDeclaration: `function (...args) { return (${fn.toString()})(this, ...args); }`,
            arguments: args.map((value) => ({ value })),
            returnByValue: true,
            awaitPromise: true
        });
        if (exceptionDetails) {
            throw new Error('in-shadow evaluation failed: ' + (exceptionDetails.exception && exceptionDetails.exception.description || exceptionDetails.text));
        }
        return result.value;
    } finally {
        await found.client.detach().catch(() => {});
    }
}

async function isOpen(page) {
    return !!(await findShadowRoot(page).then(async (f) => {
        if (f && f.client) await f.client.detach().catch(() => {});
        return f;
    }));
}

/** Click a control inside the editor with a real (trusted) mouse event. */
async function click(page, id) {
    const point = await inShadow(page, (root, elId) => {
        const el = root.getElementById(elId);
        if (!el) return null;
        // "More conditions" and the like, as a person would open them.
        for (let d = el.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) if (!el.closest('summary')) d.open = true;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, id);
    if (!point) throw new Error('no #' + id + ' in the editor');
    await where(page).mouse.click(point.x, point.y);
}

/**
 * Set a field. Selects and checkboxes are set directly (with the events a
 * user's change fires); text fields are cleared and then typed into.
 */
async function fill(page, id, value) {
    // PER-64: a header/query list is rows; its JSON text is behind the "JSON"
    // toggle, so filling the text means switching to that view first.
    await inShadow(page, (root, elId) => {
        const el = root.getElementById(elId);
        if (el && el.hasAttribute('data-kv-json') && el.hidden) root.getElementById(elId + 'Json').click();
    }, id);
    const kind = await inShadow(page, (root, elId, v) => {
        const el = root.getElementById(elId);
        if (!el) return 'missing';
        for (let d = el.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true;
        if (el.tagName === 'SELECT') {
            el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return 'select';
        }
        if (el.type === 'checkbox') {
            if (el.checked !== !!v) el.click();
            return 'checkbox';
        }
        el.focus();
        el.select && el.select();
        return 'text';
    }, id, value);
    if (kind === 'missing') throw new Error('no #' + id + ' in the editor');
    if (kind === 'text') {
        await where(page).keyboard.press('Backspace');
        // Long JSON is pasted in one go rather than typed key by key: the
        // editor is not what is under test there, and typing it is slow.
        if (String(value).length > 40) {
            await inShadow(page, (root, elId, v) => {
                const el = root.getElementById(elId);
                el.value = v;
                el.dispatchEvent(new Event('input', { bubbles: true }));
            }, id, String(value));
        } else {
            await where(page).keyboard.type(String(value));
        }
    }
}

async function value(page, id) {
    return inShadow(page, (root, elId) => {
        const el = root.getElementById(elId);
        if (!el) return undefined;
        return el.type === 'checkbox' ? el.checked : el.value;
    }, id);
}

async function errorText(page) {
    return inShadow(page, (root) => {
        const box = root.getElementById('tmError');
        return box && box.classList.contains('tm-show') ? box.textContent : '';
    });
}

/** Which type-scoped fields can be reached right now, the folded parts unfolded. */
async function visibleFieldIds(page) {
    await inShadow(page, (root) => { for (const id of ['tmMore', 'tmWorks']) if (root.getElementById(id)) root.getElementById(id).open = true; });
    return inShadow(page, (root) => Array.from(root.querySelectorAll('input, select, textarea'))
        .filter((el) => el.offsetParent !== null)
        .map((el) => el.id)
        .filter(Boolean));
}

async function activeElementId(page) {
    return inShadow(page, (root) => (root.activeElement && root.activeElement.id) || null);
}

/** Runs in the panel's page ahead of its scripts, at every later opening too. */
async function stubEditorFrame(page, source) { page.panelBefore = source; }

/** Evaluate an expression in the page that holds the editor. */
async function inEditorFrame(page, expression) {
    return editorFrame(page).evaluate(expression);
}

module.exports = { where, findPanel, stubEditorFrame, inEditorFrame, inShadow, isOpen, click, fill, value, errorText, visibleFieldIds, activeElementId, editorFrame, HOST_ID };
