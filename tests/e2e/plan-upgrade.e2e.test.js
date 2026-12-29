/**
 * Features 33 and 34, with the real versions that came before, taken out of
 * this repository's history: a profile of 0.0.1 and one of 0.1.0 opened by
 * this version, and a file of this version opened in 0.1.0.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch, waitFor, pageFetch, sleep, EXTENSION_PATH } = require('./harness');
const Format = require('../../src/format');

jest.setTimeout(180000);

// The commit the store's 0.0.1 was built from, and 0.1.0 as it was merged.
const OLD = { '0.0.1': '80f4c12b992d3ddef8d3ea9d3f2428141680897b', '0.1.0': 'ecc1c0784339cb18d941281a7126d532e00e3dfb' };

/** An earlier version's files, in `dir`. */
function takeOut(version, dir) {
    const git = (...args) => execFileSync('git', args, { cwd: EXTENSION_PATH, maxBuffer: 200 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const sha = OLD[version];
    // A shallow checkout, as in CI, has not got it yet.
    try { git('cat-file', '-e', sha + '^{commit}'); } catch (e) { git('fetch', '--depth=1', 'origin', sha); }
    const tar = path.join(dir, '..', `${version}.tar`);
    fs.writeFileSync(tar, git('archive', sha));
    execFileSync('tar', ['-xf', tar, '-C', dir]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).version).toBe(version);
}
/** This version in its place: the same folder is the same extension. */
function putInPlace(dir) {
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true });
    for (const name of ['manifest.json', 'content', 'service_worker', 'src', 'popup', 'panel', 'options', 'devtools', 'ui', 'assets', 'vendor']) fs.cpSync(path.join(EXTENSION_PATH, name), path.join(dir, name), { recursive: true });
}

const BIG = JSON.stringify({ rows: 'r'.repeat(3.2 * 1024 * 1024) });
const at = (url, method = '*') => ({ url, method });
const answer = (body, extra) => ({ statusCode: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body, delay: 0, ...extra });
const RULES = [
    { id: 'r-mock', name: 'A mock', enabled: true, type: 'mock', match: at('*/api/up-mock*'), response: answer({ from: 'old', long: 1 }) },
    { id: 'r-post', name: 'Only POST', enabled: true, type: 'mock', match: at('*/api/up-post', 'POST'), response: answer({ posted: true }, { statusCode: 201, statusText: 'Created' }) },
    { id: 'r-first', name: 'Wins over the next', enabled: true, type: 'mock', match: at('*/api/up-two'), response: answer({ n: 1 }) },
    { id: 'r-second', name: 'Never reached', enabled: true, type: 'mock', match: at('*/api/up-two'), response: answer({ n: 2 }) },
    { id: 'r-off', name: 'Switched off', enabled: false, type: 'mock', match: at('*/api/up-off'), response: answer({ off: true }) },
    { id: 'r-block', name: 'A block', enabled: true, type: 'block', match: at('*/api/up-block') },
    { id: 'r-headers', name: 'A header', enabled: true, type: 'headers', match: at('*/echo*'), headersMod: { request: [{ op: 'set', name: 'X-Up', value: 'yes' }], response: [] } },
    { id: 'r-big', name: 'A large one', enabled: true, type: 'mock', match: at('*/api/up-big'), response: answer(BIG) }
];
/** What a page sees of all of them. */
async function seen(page) {
    const out = {};
    for (const url of ['/api/up-mock?x=1', '/api/up-two', '/api/up-off', '/api/up-block']) {
        const r = await pageFetch(page, url);
        out[url] = [r.status, r.error ? 'failed' : r.body && (r.body.from || r.body.n || r.body.off || r.body.path || 'real')];
    }
    out.post = (await pageFetch(page, '/api/up-post', { method: 'POST', body: '{}' })).status;
    out.header = (await pageFetch(page, '/echo')).body.headers['x-up'];
    out.sync = await page.evaluate(() => { const x = new XMLHttpRequest(); x.open('GET', '/api/up-big', false); x.send(); return [x.status, x.responseText.length]; });
    return out;
}
const live = async (h) => {
    const page = await h.openPage();
    await waitFor(async () => (await pageFetch(page, '/api/up-mock')).marker === 'true', { label: 'the rules to act' });
    await waitFor(async () => (await pageFetch(page, '/echo')).body.headers['x-up'] === 'yes', { label: 'the header rule to act' });
    return page;
};

describe.each(Object.keys(OLD))('a profile of %s', (version) => {
    let home;
    let h;
    beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-upgrade-')); fs.mkdirSync(path.join(home, 'extension')); });
    afterEach(async () => { if (h) await h.close(); h = null; fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

    test('every rule is there and does the same; the 3.2 MB answer still answers a synchronous XHR; a backup is made', async () => {
        const dir = path.join(home, 'extension');
        const open = () => launch({ extensionPath: dir, args: [`--user-data-dir=${path.join(home, 'profile')}`], userScripts: false });
        takeOut(version, dir);
        h = await open();
        for (const rule of RULES.slice().reverse()) await h.saveRule(rule); // the newest is at the top
        const had = (await h.bg({ type: 'getRules' })).rules;
        const before = await seen(await live(h));
        const id = h.extensionId;
        await sleep(700); // counters are written a moment later

        // New files under the running extension, and it starts again: what an update does.
        putInPlace(dir);
        // Current Chrome keeps an extension from a folder off after a restart of it, unless Developer mode is on.
        const ext = await h.browser.newPage();
        await ext.goto('chrome://extensions', { waitUntil: 'load' });
        await ext.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
        await ext.close();
        await h.control.evaluate(() => chrome.runtime.reload()).catch(() => {});
        const look = await h.browser.newPage();
        await waitFor(async () => {
            try {
                await look.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
                return await look.evaluate(async () => { const r = await chrome.runtime.sendMessage({ type: 'listBackups' }); return !!(r && r.backups && r.backups.length > 0); });
            } catch (e) { return false; }
        }, { timeout: 30000, label: 'the new version to be at work, and its backup' });
        await h.close();

        h = await open();
        expect(h.extensionId).toBe(id);
        const has = await waitFor(async () => { const r = await h.bg({ type: 'getRules' }); return r && r.rules && r.rules.length > 0 ? r.rules : null; }, { label: 'the rules to be read' });
        const heart = (r) => [r.id, r.name, r.enabled, r.type || 'mock', r.match.url, r.match.method, r.response ? [r.response.statusCode, typeof r.response.body === 'string' ? r.response.body.length : r.response.body] : null, r.headersMod || null];
        expect(has.map(heart)).toEqual(had.map(heart));
        expect(await seen(await live(h))).toEqual(before);
        expect(before.sync).toEqual([200, BIG.length]);
        const { backups } = await h.bg({ type: 'listBackups' });
        expect(backups.map((b) => b.rules)).toEqual([RULES.length]);
        expect(h.startupErrors).toEqual([]);
    });
});

test('a file of this version, opened in 0.1.0: simple mocks work, the rest is refused by name and never half applied', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'splicetap-back-'));
    const dir = path.join(home, 'extension');
    fs.mkdirSync(dir);
    takeOut('0.1.0', dir);
    const h = await launch({ extensionPath: dir, userScripts: false });
    try {
        const newer = {
            answers: { ...answer({ n: 1 }), mode: 'static', variants: [{ id: 'a', name: 'A', mode: 'static', ...answer({ n: 1 }) }, { id: 'b', name: 'B', mode: 'static', ...answer({ n: 2 }) }], active: 'a', steps: { list: [{ variant: 'a', until: { kind: 'calls', n: 1 } }, { variant: 'b' }] } }
        };
        const rules = [
            { id: 'n-plain', name: 'Plain', enabled: true, type: 'mock', match: at('*/api/back-plain'), response: { mode: 'static', ...answer({ plain: 1 }) } },
            { id: 'n-steps', name: 'In order', enabled: true, type: 'mock', match: at('*/api/back-steps'), response: newer.answers },
            { id: 'n-slow', name: 'Slow, then the next', enabled: true, type: 'delay', match: at('*/api/back-*'), delayMs: 3000, then: 'continue' },
            { id: 'n-host', name: 'One host only', enabled: true, type: 'block', match: { url: '*', method: '*', parts: { host: { op: 'equals', value: 'other.example' } } } },
            { id: 'n-env', name: 'With a value', enabled: true, type: 'block', match: at('{{env.base}}/api/back-*') }
        ];
        const text = Format.write({ pack: null, groups: [], rules, scenarios: [], environments: { names: ['QA'], values: [{ name: 'base', values: { QA: 'https://a.in' } }], sites: [] }, recordings: [], files: [], watches: [] }, { app: '0.2.0' });
        await h.control.evaluate((file) => {
            const box = document.getElementById('importJson');
            document.getElementById('tabData').click();
            document.getElementById('importToggleBtn').click();
            box.value = file;
            box.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('importMerge').checked = true;
        }, text);
        await sleep(400);
        await h.control.evaluate(() => document.getElementById('importConfirmBtn').click());
        const stored = await waitFor(async () => { const r = (await h.bg({ type: 'getRules' })).rules; return r.length > 0 ? r : null; }, { label: 'the import' });
        expect(stored.map((r) => r.name)).toEqual(['Plain']);
        const page = await h.openPage();
        await waitFor(async () => { const r = await pageFetch(page, '/api/back-plain'); return r.body && r.body.plain === 1 && r.ms < 1500; }, { label: 'the plain mock, at once' });
        expect((await pageFetch(page, '/api/back-steps')).marker).toBe(null);
        expect((await pageFetch(page, '/echo')).status).toBe(200);
        const said = await h.control.evaluate(() => document.body.innerText);
        for (const name of ['In order', 'Slow, then the next', 'One host only', 'With a value']) expect(said).toContain(name);
    } finally {
        await h.close();
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
});
