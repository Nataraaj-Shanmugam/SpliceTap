#!/usr/bin/env node
/**
 * Generates the Chrome Web Store listing assets in store/ from the real
 * extension, headlessly (Puppeteer + Chrome for Testing, via the e2e harness).
 *
 *   node scripts/store-assets.js
 *
 * Output (all at deviceScaleFactor 1, so the pixel size is exact):
 *   store/screenshot-1-popup.png         1280x800  popup rule list
 *   store/screenshot-2-panel.png         1280x800  the side panel beside a demo page
 *   store/screenshot-3-devtools.png      1280x800  DevTools panel with intercepted requests
 *   store/promo-tile-440x280.png          440x280  small promo tile
 *
 * The popup is a fixed-width column, so its screenshot is the real popup
 * rendered at 2x and composed onto a 1280x800 stage page; the side panel is put
 * next to its page the same way; the DevTools panel is captured at 1280x800.
 *
 * Chrome writes PNGs with an alpha channel; the store wants 24-bit PNGs, so
 * the files are flattened to RGB afterwards when Python's PIL is available.
 */

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { launch, waitFor, pageFetch } = require('../tests/e2e/harness');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'store');
const W = 1280;
const H = 800;

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- demo site ------------------------------------------------------------

const DEMO_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Northwind Shop</title>
<style>
  body { margin: 0; font: 15px/1.5 ${FONT}; background: #f4f6fa; color: #1b2433; }
  header { background: #fff; border-bottom: 1px solid #e2e7ef; padding: 16px 40px; display: flex; gap: 28px; align-items: center; }
  header b { font-size: 20px; color: #1e63f5; }
  header span { color: #5b6678; }
  main { padding: 36px 40px; max-width: 760px; }
  h1 { font-size: 26px; margin: 0 0 6px; }
  .card { background: #fff; border: 1px solid #e2e7ef; border-radius: 10px; padding: 16px 20px; margin: 14px 0; display: flex; justify-content: space-between; }
  .muted { color: #5b6678; }
  button { background: #1e63f5; color: #fff; border: 0; border-radius: 8px; padding: 10px 18px; font: inherit; }
</style></head><body>
<header><b>Northwind</b><span>Shop</span><span>Orders</span><span>Account</span></header>
<main><h1>Your orders</h1><p class="muted">Loading from /api/orders ...</p>
<div class="card"><div><b>Order #1042</b><div class="muted">2 items</div></div><div>$84.00</div></div>
<div class="card"><div><b>Order #1041</b><div class="muted">1 item</div></div><div>$19.50</div></div>
<button>Checkout</button></main></body></html>`;

function startDemoServer() {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(DEMO_HTML);
        } else if (url.pathname === '/favicon.ico') {
            res.writeHead(204);
            res.end();
        } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, path: url.pathname }));
        }
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
        resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    }));
}

// ---- demo rules -------------------------------------------------------------

const mock = (id, name, url, body, extra = {}) => ({
    id, name, enabled: true, type: 'mock',
    match: { url, method: 'GET' },
    response: { statusCode: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body, delay: 0, mode: 'static' },
    ...extra
});

function demoRules(groupId) {
    return [
        mock('r-orders', 'Orders: two recent orders', '*/api/orders*', {
            orders: [{ id: 1042, total: 84.0, status: 'shipped' }, { id: 1041, total: 19.5, status: 'delivered' }]
        }, { groupId }),
        mock('r-user', 'Signed-in user (Pro plan)', '*/api/user', { id: 7, name: 'Ada Lovelace', plan: 'pro' }, { groupId }),
        { id: 'r-cart', name: 'Slow cart: 2.5 s', enabled: true, type: 'delay', delayMs: 2500, match: { url: '*/api/cart*', method: 'GET' }, groupId },
        { id: 'r-promo', name: 'Promo service is down', enabled: true, type: 'block', appliesTo: 'page', match: { url: '*/api/promo*', method: '*' } },
        {
            id: 'r-cors', name: 'CORS unblock for localhost', enabled: true, type: 'headers',
            match: { url: '/^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?\\//', method: '*' },
            headersMod: { request: [], response: [{ op: 'set', name: 'Access-Control-Allow-Origin', value: '*' }] }
        },
        {
            id: 'r-body', name: 'Checkout: force debug flag', enabled: false, type: 'requestBody',
            match: { url: '*/api/checkout', method: 'POST' },
            requestBody: { mode: 'patch', patch: { debug: true } }
        },
        { id: 'r-redirect', name: 'Prod API to localhost:3000', enabled: false, type: 'redirect', appliesTo: 'page', match: { url: '/^https?:\\/\\/[^/]+\\/(v2\\/.*)/', method: '*' }, redirect: { destination: 'http://localhost:3000/$1' } }
    ];
}

// ---- composition helpers ----------------------------------------------------

const dataUri = (buf) => 'data:image/png;base64,' + buf.toString('base64');

function iconDataUri() {
    return dataUri(fs.readFileSync(path.join(ROOT, 'assets', 'icons', 'icon-128.png')));
}

function stageHtml({ title, text, image, imageWidth }) {
    return `<!doctype html><html><head><meta charset="utf-8"><style>
      html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; }
      body { font-family: ${FONT}; color: #fff; background: linear-gradient(135deg, #1e63f5 0%, #1257c9 45%, #0e7490 100%); display: flex; align-items: center; }
      .copy { width: 640px; padding: 0 0 0 96px; }
      .copy img { width: 72px; height: 72px; margin-bottom: 28px; }
      h1 { font-size: 52px; line-height: 1.1; margin: 0 0 20px; letter-spacing: -0.02em; }
      p { font-size: 24px; line-height: 1.45; margin: 0; opacity: 0.92; }
      .shot { flex: 1; display: flex; justify-content: center; }
      .shot img { width: ${imageWidth}px; border-radius: 14px; box-shadow: 0 30px 70px rgba(5, 15, 50, 0.45); }
    </style></head><body>
      <div class="copy"><img src="${iconDataUri()}" alt=""><h1>${title}</h1><p>${text}</p></div>
      <div class="shot"><img src="${image}" alt=""></div>
    </body></html>`;
}

function tileHtml() {
    return `<!doctype html><html><head><meta charset="utf-8"><style>
      html, body { margin: 0; width: 440px; height: 280px; overflow: hidden; }
      body { font-family: ${FONT}; color: #fff; background: linear-gradient(135deg, #1e63f5 0%, #1257c9 45%, #0e7490 100%);
             display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
      img { width: 96px; height: 96px; margin-bottom: 14px; }
      h1 { font-size: 40px; margin: 0 0 6px; letter-spacing: -0.02em; }
      p { font-size: 17px; margin: 0; opacity: 0.92; }
    </style></head><body>
      <img src="${iconDataUri()}" alt=""><h1>SpliceTap</h1><p>Mock any API, right in your browser</p>
    </body></html>`;
}

/** Flatten alpha (Chrome PNGs are RGBA; the store wants 24-bit PNG). Needs PIL. */
function flatten(files) {
    const code = [
        'import sys',
        'from PIL import Image',
        'for f in sys.argv[1:]:',
        '    im = Image.open(f)',
        '    if im.mode != "RGB":',
        '        bg = Image.new("RGB", im.size, (255, 255, 255))',
        '        bg.paste(im, mask=im.getchannel("A") if "A" in im.getbands() else None)',
        '        bg.save(f, "PNG", optimize=True)'
    ].join('\n');
    const run = spawnSync('python3', ['-c', code, ...files], { encoding: 'utf8' });
    if (run.status !== 0) {
        console.warn('Could not flatten PNGs to RGB (is Python PIL installed?):', (run.stderr || '').trim());
    }
}

// ---- main -------------------------------------------------------------------

async function main() {
    fs.mkdirSync(OUT, { recursive: true });
    const { server, base } = await startDemoServer();
    const h = await launch();
    const out = (name) => path.join(OUT, name);
    const written = [];

    try {
        await h.reset();
        const saved = await h.bg({ type: 'saveGroup', group: { name: 'Checkout flow' } });
        const groupId = saved && saved.group && saved.group.id;
        for (const rule of demoRules(groupId)) await h.saveRule(rule);

        // 1. Popup rule list --------------------------------------------------
        const popup = await h.browser.newPage();
        await popup.setViewport({ width: 400, height: 600, deviceScaleFactor: 2 });
        await popup.goto(h.extUrl('popup/popup.html'), { waitUntil: 'load' });
        await popup.waitForSelector('.rule-card[data-rule-id]');
        await sleep(400);
        const popupPng = await popup.screenshot({ type: 'png' });
        await popup.close();

        const stage = await h.browser.newPage();
        await stage.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
        await stage.setContent(stageHtml({
            title: 'Every rule in one place',
            text: 'Mock, block, delay, redirect and rewrite requests. Group rules, switch them on and off, and see hit counts live.',
            image: dataUri(popupPng),
            imageWidth: 400
        }));
        await sleep(200);
        await stage.screenshot({ path: out('screenshot-1-popup.png'), type: 'png' });
        written.push('screenshot-1-popup.png');

        // 2. The side panel beside a demo page ---------------------------------
        const page = await h.browser.newPage();
        await page.setViewport({ width: W - 400, height: H, deviceScaleFactor: 1 });
        await page.goto(base + '/', { waitUntil: 'load' });
        const tab = await h.extensionEval(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url).id, base + '/');
        const side = await h.browser.newPage();
        await side.setViewport({ width: 400, height: H, deviceScaleFactor: 1 });
        await side.goto(h.extUrl(`panel/panel.html?tab=${tab}`), { waitUntil: 'load' });
        await side.waitForFunction(() => window.SpliceTapPanel && window.SpliceTapPanel.feed.connected);
        await waitFor(async () => (await pageFetch(page, '/api/user')).marker === 'true', { label: 'rules active on the demo page' });
        for (const url of ['/api/orders?page=1', '/api/cart', '/api/promo']) await pageFetch(page, url).catch(() => undefined);
        await sleep(900);
        const shots = [await page.screenshot({ type: 'png', encoding: 'base64' }), await side.screenshot({ type: 'png', encoding: 'base64' })];
        const both = await h.browser.newPage();
        await both.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
        await both.setContent(`<body style="margin:0;display:flex;background:#fff">${shots.map((x) => `<img src="data:image/png;base64,${x}" alt="">`).join('')}</body>`, { waitUntil: 'load' });
        await both.screenshot({ path: out('screenshot-2-panel.png'), type: 'png' });
        written.push('screenshot-2-panel.png');
        for (const p of [both, side, page]) await p.close();

        // 3. DevTools panel with intercepted requests -------------------------
        await h.bg({ type: 'clearInterceptionLog' });
        const traffic = await h.browser.newPage();
        await traffic.goto(base + '/', { waitUntil: 'load' });
        await waitFor(async () => (await pageFetch(traffic, '/api/user')).marker === 'true', { label: 'mock active' });
        for (const url of ['/api/orders?page=1', '/api/orders?page=2', '/api/cart', '/api/promo']) {
            await pageFetch(traffic, url).catch(() => undefined);
            await sleep(120);
        }
        await h.saveRule({ ...demoRules(groupId)[5], enabled: true });
        await sleep(300);
        await traffic.evaluate(() => fetch('/api/checkout', { method: 'POST', body: JSON.stringify({ cart: 3 }), headers: { 'Content-Type': 'application/json' } }).catch(() => undefined));

        const panel = await h.browser.newPage();
        await panel.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
        await panel.goto(h.extUrl('devtools/panel.html'), { waitUntil: 'load' });
        await waitFor(async () => (await panel.$$('#requestItems [role="row"]')).length >= 5, { label: 'panel rows', timeout: 10000 });
        await sleep(400);
        await panel.screenshot({ path: out('screenshot-3-devtools.png'), type: 'png' });
        written.push('screenshot-3-devtools.png');
        await panel.close();
        await traffic.close();

        // 4. Promo tile -------------------------------------------------------
        const tile = await h.browser.newPage();
        await tile.setViewport({ width: 440, height: 280, deviceScaleFactor: 1 });
        await tile.setContent(tileHtml());
        await sleep(200);
        await tile.screenshot({ path: out('promo-tile-440x280.png'), type: 'png' });
        written.push('promo-tile-440x280.png');
        await tile.close();
        await stage.close();
    } finally {
        await h.close();
        await new Promise((resolve) => server.close(resolve));
    }

    flatten(written.map(out));
    for (const name of written) console.log('wrote store/' + name);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
