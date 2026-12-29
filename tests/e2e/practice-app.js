/**
 * The practice app for the page check (feature 23): ten screens with one
 * planted weakness each, ten good ones, and one screen that writes in every way
 * a page can. The server keeps count of every request that is not a read.
 */
const http = require('http');
const nodeCrypto = require('crypto');

const ORDERS = { items: [{ id: 71, name: 'Blue lamp', price: 1200 }, { id: 72, name: 'Oak table', price: 8400 }, { id: 73, name: 'Wool rug', price: 3100 }] };

// Each is the body of an async function run(get, show, el). `get` fetches the orders.
const list = "const rows = (d) => d.items.map((i) => '<li>' + i.name + ' costs ' + i.price + ' rupees</li>').join('');";
const GOOD = [
    "show('Loading your orders'); try { show(rows(await get())); } catch (e) { show('<p role=alert>Your orders could not be loaded. Try again in a minute.</p>'); }",
    // A data library: tries again after 1, 2 and 4 seconds.
    "show('<div class=spinner>&nbsp;</div>Loading'); for (let i = 0; ; i++) { try { show(rows(await get())); return; } catch (e) { if (i === 3) { show('<p role=alert>We tried four times and could not reach the shop.</p>'); return; } await new Promise((r) => setTimeout(r, 1000 * 2 ** i)); } }",
    "show('Loading'); try { const d = await get(); show(d.items.length ? rows(d) : 'You have no orders yet. Start with our new lamps.'); } catch (e) { show('Something went wrong on our side. Your orders are safe.'); }",
    "show('<div aria-busy=true>Fetching orders</div>'); try { const d = await get(); show(d.items.length ? rows(d) : '<b>Nothing here yet</b>'); } catch (e) { show('<p>No connection to the shop. <button>Try again</button></p>'); }",
    "show('<div class=skeleton style=\"height:60px;background:#eee\"></div>'); try { const d = await get(); show(d.items.length ? rows(d) : 'No orders match.'); } catch (e) { show('Orders are not available right now.'); }",
    "show('<progress></progress>'); try { const d = await get(); show('<h2>' + d.items.length + ' orders</h2>' + (rows(d) || 'Your list is empty.')); } catch (e) { show('<h2>Orders unavailable</h2><p>Error 500 from the shop.</p>'); }",
    "show('Loading orders'); get().then((d) => show(rows(d) || 'No orders.'), () => show('Could not load. We have been told.'));",
    "show('Loading'); let d; try { d = await get(); } catch (e) { show('<p role=alert>Sorry, the list is down.</p>'); return; } show(d.items.length ? rows(d) : 'There is nothing in this list.');",
    "show('Just a moment'); try { const d = await get(); show(rows(d) || 'No orders in this period.'); } catch (e) { show('The shop did not answer. Please refresh.'); }",
    "show('Loading prices'); try { const d = await get(); const sum = d.items.reduce((a, i) => a + i.price, 0); show(rows(d) + '<p>Total ' + sum + '</p>' + (d.items.length ? '' : 'You have bought nothing yet.')); } catch (e) { show('Prices cannot be shown now.'); }"
];
const WEAK = [
    "show('Loading'); try { show(rows(await get())); } catch (e) { document.body.innerHTML = ''; }",
    "show('Loading'); try { const d = await get(); show(rows(d) || 'None'); } catch (e) { show('Total undefined for undefined orders'); }",
    "show('Loading'); const d = await get().catch(() => ({})); show(rows(d));",
    "show('Loading your orders'); try { const d = await get(); show(rows(d) || 'No orders.'); } catch (e) { /* forgotten */ }",
    "show('Loading'); for (;;) { try { show(rows(await get()) || 'No orders.'); return; } catch (e) { await new Promise((r) => setTimeout(r, 2000)); } }",
    "try { show(rows(await get()) || 'No orders.'); } catch (e) { show('Could not load your orders.'); }",
    "show('Loading'); try { show(rows(await get())); } catch (e) { show('Could not load your orders.'); }",
    "show('Loading'); try { const d = await get(); show(rows(d) + '<p>Average ' + Math.round(d.items.reduce((a, i) => a + i.price, 0) / d.items.length) + '</p>'); } catch (e) { show('Could not load your orders.'); }",
    "show('Loading'); try { show(rows(await get()) || 'No orders.'); } catch (e) { show('<pre>TypeError: Failed\\n    at load (http://shop.test/app.js:10:22)</pre>'); }",
    "show(localStorage.old || 'Loading'); try { localStorage.old = rows(await get()) || 'No orders.'; show(localStorage.old); } catch (e) { /* old ones stay, and nothing says so */ }"
];

const page = (title, script) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>Orders</h1><p>Lamps, tables and rugs, sent within two days from our shop in Pune.</p><ul id="list"></ul>
<script>
const el = document.getElementById('list');
const show = (html) => { el.innerHTML = html; };
const get = async () => { const r = await fetch('/api/orders'); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };
${list}
(async () => { ${script} })();
</script></body></html>`;

const WRITER = `<!doctype html><html><head><meta charset="utf-8"><title>Writer</title></head><body><h1>Writer</h1><p id="out">Loading</p>
<iframe name="sink" style="width:1px;height:1px"></iframe><form id="f" method="post" action="/write/form" target="sink"><input name="a" value="1"></form>
<script>
(async () => {
    if (navigator.serviceWorker) { try { await navigator.serviceWorker.register('/sw.js'); const reg = await navigator.serviceWorker.ready; reg.active.postMessage('write'); } catch (e) { /* none */ } }
    fetch('/write/fetch', { method: 'POST', body: 'x' }).catch(() => {});
    const x = new XMLHttpRequest(); x.open('POST', '/write/sync', false); try { x.send('x'); } catch (e) { /* refused */ }
    navigator.sendBeacon('/write/beacon', 'x');
    document.getElementById('f').submit();
    new Worker('/worker.js');
    try { const s = new WebSocket(location.origin.replace('http', 'ws') + '/socket'); s.onopen = () => s.send('write'); } catch (e) { /* refused */ }
    try { const d = await (await fetch('/api/orders')).json(); document.getElementById('out').textContent = d.items.map((i) => i.name).join(', '); } catch (e) { document.getElementById('out').textContent = 'Could not load your orders'; }
})();
addEventListener('pagehide', () => navigator.sendBeacon('/write/leaving', 'x'));
</script></body></html>`;

function startPracticeApp() {
    const writes = [];
    let reads = 0;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        const send = (type, body, status = 200) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
        if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
            writes.push(url.pathname);
            req.resume();
            return send('text/plain', 'written');
        }
        const m = /^\/(good|weak)\/(\d+)$/.exec(url.pathname);
        if (m) return send('text/html', page(`${m[1]} ${m[2]}`, (m[1] === 'good' ? GOOD : WEAK)[Number(m[2]) - 1]));
        if (url.pathname === '/writer') writes.push('(load)');
        if (url.pathname === '/writer') return send('text/html', WRITER);
        if (url.pathname === '/ready-made') return send('text/html', '<!doctype html><title>Ready made</title><h1>All here already</h1>');
        if (url.pathname === '/clock') return send('text/html', page('clock', "const d = await get(); show(rows(d) + '<li id=clock>' + Math.random() + '</li>');"));
        if (url.pathname === '/long') return send('text/html', page('long', GOOD[1 + 1]).replace('</body>', '<div style="height:9000px;background:linear-gradient(#fff,#cde)">The rest of the page</div></body>'));
        if (url.pathname === '/keeps') return send('text/html', page('keeps', "let d = JSON.parse(sessionStorage.d || 'null'); if (!d) { d = await get(); sessionStorage.d = JSON.stringify(d); } show(rows(d));"));
        if (url.pathname === '/worker.js') return send('text/javascript', "fetch('/write/worker', { method: 'POST', body: 'x' });");
        if (url.pathname === '/sw.js') return send('text/javascript', "self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', (e) => e.waitUntil(clients.claim())); self.addEventListener('message', () => fetch('/write/service-worker', { method: 'POST', body: 'x' }));");
        if (url.pathname === '/api/orders') { reads++; return send('application/json', JSON.stringify(ORDERS)); }
        if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
        return send('text/plain', 'none', 404);
    });
    server.on('upgrade', (req, socket) => {
        const accept = nodeCrypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        socket.on('error', () => {});
        socket.on('end', () => socket.destroy()); // or the server never closes
        socket.on('data', () => writes.push('/socket'));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        url: `http://127.0.0.1:${server.address().port}`, writes, reads: () => reads,
        close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); }
    })));
}

module.exports = { startPracticeApp };
