/**
 * Writes what SpliceTap exports for 15 rules, for the tools themselves to run
 * unedited (feature 31): node tests/runner/exports.js <folder>
 *
 * Also starts the site they talk to when asked: node tests/runner/exports.js --serve
 */
const fs = require('fs');
const path = require('path');
const { exportCode } = require('../../src/exporters/code');
const { exportHar } = require('../../src/exporters/har');

const PORT = 4173;
const BASE = `http://127.0.0.1:${PORT}`;
const list = { items: [{ id: 1, name: 'Lamp', price: 1200 }, { id: 2, name: 'Table', price: 8400 }], total: 2 };
const rule = (n, type, match, more) => ({ id: 'r' + n, name: 'Rule ' + n, enabled: true, type, match: { method: '*', url: n === 1 ? '*/api/1' : `*/api/${n}*`, ...match }, ...more });
const reply = (response) => ({ response: { mode: 'static', statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: '', ...response } });
const named = (id, body) => ({ id, name: id, mode: 'static', statusCode: 200, headers: {}, body });

// 15 rules, and what a page that calls /api/1 to /api/15 gets.
const RULES = [
    rule(1, 'mock', {}, reply({ statusCode: 500, body: { message: 'no' } })),
    rule(2, 'mock', { method: 'POST' }, reply({ body: 'posted' })),
    rule(3, 'mock', { graphql: { operationName: 'GetCart' } }, reply({ graphql: { data: { cart: 3 } } })),
    rule(4, 'mock', {}, { response: { mode: 'patch', patch: { total: 9 } } }),
    rule(5, 'mock', {}, { response: { mode: 'patch', patch: {}, ops: [{ op: 'emptyLists' }] } }),
    rule(6, 'block', {}, {}),
    rule(7, 'delay', {}, { delayMs: 200 }),
    rule(8, 'redirect', {}, { redirect: { destination: `${BASE}/api/other` } }),
    rule(9, 'requestBody', {}, { requestBody: { mode: 'patch', patch: { added: 1 } } }),
    rule(10, 'mock', {}, reply({ body: 'a', variants: [named('a', 'first'), named('b', 'then')], active: 'a', steps: { list: [{ variant: 'a', until: { kind: 'calls', n: 1 } }, { variant: 'b' }], end: 'stay' } })),
    rule(11, 'headers', {}, { headersMod: { request: [{ op: 'set', name: 'X-Set', value: 'yes' }], response: [{ op: 'set', name: 'X-Back', value: 'here' }] } }),
    rule(12, 'queryparams', {}, { queryParams: { add: [{ key: 'lang', value: 'ta' }], remove: ['debug'] } }),
    rule(13, 'mock', { headerRules: [{ name: 'X-Env', op: 'equals', value: 'dev' }] }, reply({ body: 'dev' })),
    rule(14, 'mock', {}, { response: { mode: 'code', code: 'return { status: 201, body: { twice: JSON.parse(request.body).n * 2 } };' } }),
    rule(15, 'mock', {}, { response: { mode: 'patch', patch: {}, replace: [{ find: 'Lamp', with: 'Light' }] } })
];
const WANT = {
    1: [500, '{"message":"no"}'], 2: [200, 'posted'], 3: [200, '{"data":{"cart":3}}'], 4: [200, JSON.stringify({ ...list, total: 9 })], 5: [200, '{"items":[],"total":2}'], 6: ['failed'],
    7: [200, JSON.stringify(list)], 8: [200, '{"other":true}'], 9: [200, '{"path":"/api/9/echo","body":"{\\"n\\":9,\\"added\\":1}","set":null}'], 10: [200, 'first then'], 11: [200, '{"path":"/api/11/echo","body":"","set":"yes"} here'],
    12: [200, '{"path":"/api/12/echo?a=1&lang=ta","body":"","set":null}'], 13: [200, 'dev'], 14: [201, '{"twice":28}'], 15: [200, JSON.stringify(list).replace('Lamp', 'Light')]
};

/** Calls /api/1 to /api/15 as a page would; also the text of the page's own script. */
async function callAll(base) {
    const out = {};
    const one = async (n, way, init) => {
        try {
            const r = await fetch(base + way, init);
            out[n] = [r.status, (out[n] ? out[n][1] + ' ' : '') + await r.text() + (r.headers.get('x-back') ? ' ' + r.headers.get('x-back') : '')];
        } catch (e) { out[n] = ['failed']; }
    };
    const post = (body) => ({ method: 'POST', body: JSON.stringify(body) });
    await one(1, '/api/1');
    await one(2, '/api/2', { method: 'POST' });
    await one(3, '/api/3/gql', post({ operationName: 'GetCart', query: 'query GetCart { cart }' }));
    for (const n of [4, 5, 6, 7, 8]) await one(n, '/api/' + n);
    await one(9, '/api/9/echo', post({ n: 9 }));
    await one(10, '/api/10');
    await one(10, '/api/10');
    await one(11, '/api/11/echo');
    await one(12, '/api/12/echo?debug=1&a=1');
    await one(13, '/api/13', { headers: { 'X-Env': 'dev' } });
    await one(14, '/api/14', post({ n: 14 }));
    await one(15, '/api/15');
    return out;
}

function serve() {
    const http = require('http');
    return http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            const send = (type, text) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(text); };
            if (/\/echo/.test(req.url)) return send('application/json', JSON.stringify({ path: req.url, body, set: req.headers['x-set'] || null }));
            // A page that pays as often as its address says (feature 24).
            const pays = /^\/pay\?times=(\d)/.exec(req.url);
            if (pays) return send('text/html', `<!doctype html><title>Pay</title><script>for (let i = 0; i < ${pays[1]}; i++) setTimeout(() => fetch('/api/pay', { method: 'POST', body: '{"amount":499}' }), 50 + i * 41);</script>`);
            if (req.url === '/api/other') return send('application/json', '{"other":true}');
            if (req.url.startsWith('/api/')) return send('application/json', JSON.stringify(list));
            // The page checks itself: a tool that ran the file unedited only has to look at the title.
            return send('text/html', `<!doctype html><title>Working</title><pre id="out"></pre><script>
(${callAll})('').then((got) => {
    const want = ${JSON.stringify(WANT)};
    const wrong = Object.keys(want).filter((n) => JSON.stringify(got[n]) !== JSON.stringify(want[n]));
    document.getElementById('out').textContent = JSON.stringify(got, null, 1);
    document.title = wrong.length ? 'Wrong: ' + wrong.map((n) => n + ' ' + JSON.stringify(got[n])).join() : 'All 15 right';
});
</script>`);
        });
    }).listen(PORT, '127.0.0.1');
}

function write(folder) {
    fs.mkdirSync(folder, { recursive: true });
    for (const tool of ['playwright', 'msw', 'cypress']) {
        const { name, text, cannot } = exportCode({ tool, title: 'Fifteen rules', rules: RULES, start: BASE + '/' });
        if (cannot.length > 0) throw new Error(`${tool}: ${JSON.stringify(cannot)}`);
        fs.writeFileSync(path.join(folder, name), text);
        console.log(path.join(folder, name));
    }
    const recording = { name: 'Shop', calls: [{ method: 'GET', url: BASE + '/recorded', at: 1, ms: 5, status: 200, response: { statusCode: 200, headers: { 'Content-Type': 'text/plain' }, body: 'from the HAR file', raw: true } }] };
    fs.writeFileSync(path.join(folder, 'shop.har'), exportHar({ recording, app: '0.2.0' }).text);
}

module.exports = { RULES, WANT, BASE, callAll, serve, write };

if (require.main === module) {
    if (process.argv[2] === '--serve') serve();
    else write(process.argv[2] || 'exports');
}
