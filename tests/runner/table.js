/**
 * Feature 31's shared table: 100 cases that have to come out the same in the
 * extension (tests/e2e/plan-table.e2e.test.js) and in the test helper
 * (tests/runner/helper.pw.test.js).
 *
 * A case is { name, rules, calls | run, want, live }. `calls` are made one
 * after the other by the page and each gives { status, text, ... } or
 * { error }; `run` is a function of its own, run in the page. `want` is what
 * each has to contain. A case's rules see only that case's addresses.
 */
const http = require('http');
const nodeCrypto = require('crypto');
const { FAULTS, makeResponse } = require('../../src/faults');

const LIST = { items: [{ id: 1, name: 'Lamp', price: 1200 }, { id: 2, name: 'Table', price: 8400 }], total: 2, next: null };
const JSON_TYPE = { 'Content-Type': 'application/json' };

const cases = [];
const add = (name, rules, what) => {
    const n = cases.length + 1;
    // {c} is the case's own part of an address.
    const own = (v) => JSON.parse(JSON.stringify(v).replace(/\{c\}/g, 'c' + n));
    cases.push({ name, ...own({ ...what, run: undefined }), run: what.run, id: 'c' + n, rules: own(rules).map((r, i) => ({ id: `c${n}-${i}`, name: `c${n}-${i}`, enabled: true, ...r, match: { method: '*', url: '*', ...r.match } })) });
};
const at = (path = 'list', more = {}) => ({ url: `*/api/{c}/${path}*`, ...more });
const mock = (response, match = at()) => ({ type: 'mock', match, response: { mode: 'static', statusCode: 200, headers: JSON_TYPE, body: '', ...response } });
const get = (path = 'list', more = {}) => ({ path: `/api/{c}/${path}`, ...more });
const says = (text, status = 200) => ({ status, text });

// --- Every failure and wait of the menu, by fetch: 25 ----------------------------
for (const fault of FAULTS) {
    const response = makeResponse(fault.id, { ms: 400 });
    const call = fault.graphql ? get('gql', { method: 'POST', body: JSON.stringify({ query: 'query Cart { cart { id } }', operationName: 'Cart' }) }) : get('list', { timeout: fault.id === 'never' ? 700 : 0 });
    const error = { offline: 'TypeError', never: 'timeout', half: 'TypeError' }[fault.id];
    add(`menu: ${fault.label}`, [mock(response, at(fault.graphql ? 'gql' : 'list'))], { calls: [call], want: [error ? { error } : { status: response.mode === 'patch' ? 200 : response.statusCode }], slowest: ['slow', 'trickle'].includes(fault.id) ? 350 : 0 });
}
// --- The same by XMLHttpRequest, where it can differ: 5 ----------------------------
for (const id of ['500', 'offline', 'half', 'trickle', '204']) add(`xhr: ${id}`, [mock(makeResponse(id, { ms: 300 }))], { calls: [get('list', { as: 'xhr' })], want: [{ offline: { error: 'error' }, half: { error: 'error' } }[id] || { status: id === 'trickle' ? 200 : Number(id) }] });

// --- Which calls: 22 --------------------------------------------------------------------
const hit = mock({ body: { hit: true } });
const hitOn = (match) => [{ ...hit, match }];
const YES = { status: 200, text: '{"hit":true}' };
const both = (name, match, yes, no) => add(`match: ${name}`, hitOn(match), { calls: [yes, no], want: [YES, { status: 200, not: '{"hit":true}' }] });
both('contains', { url: '/api/{c}/a' }, get('a'), get('b'));
both('wildcard', { url: '*/api/{c}/*/end' }, get('x/end'), get('x/en'));
both('regex', { url: '/\\/api\\/{c}\\/[0-9]+$/' }, get('42'), get('4x'));
both('method', at('m', { method: 'POST' }), get('m', { method: 'POST' }), get('m'));
both('several methods', at('m', { methods: ['PUT', 'PATCH'] }), get('m', { method: 'PATCH' }), get('m'));
both('exact path', { parts: { path: { op: 'equals', value: '/api/{c}/p' } } }, get('p?x=1'), get('p/q'));
both('path starts', { parts: { path: { op: 'starts', value: '/api/{c}/p' } } }, get('p/q'), get('q/p'));
both('path as a regex', { parts: { path: { op: 'regex', value: '^/api/{c}/v[12]$' } } }, get('v2'), get('v3'));
both('query value', { parts: { path: { op: 'contains', value: '{c}/' }, query: [{ name: 'page', op: 'equals', value: '2' }] } }, get('q?a=1&page=2'), get('q?page=3'));
both('query present', { parts: { path: { op: 'contains', value: '{c}/' }, query: [{ name: 'page', op: 'present' }] } }, get('q?page='), get('q'));
both('query absent', { parts: { path: { op: 'contains', value: '{c}/' }, query: [{ name: 'page', op: 'absent' }] } }, get('q'), get('q?page=1'));
both('upper case counts', { url: '*/api/{c}/Ab*', caseSensitive: true }, get('Ab'), get('ab'));
both('upper case does not count', { url: '*/api/{c}/Ab' }, get('ab'), get('cb'));
both('an exception', at('n', { not: [{ url: '*skip*' }] }), get('n/1'), get('n/skip'));
both('an exception with a method', at('n', { not: [{ url: '*', methods: ['DELETE'] }] }), get('n'), get('n', { method: 'DELETE' }));
both('a header', at('h', { headers: { 'X-Env': 'dev' } }), get('h', { headers: { 'X-Env': 'my-dev' } }), get('h'));
both('a header is absent', at('h', { headerRules: [{ name: 'X-Env', op: 'absent' }] }), get('h'), get('h', { headers: { 'X-Env': 'a' } }));
both('a header equals', at('h', { headerRules: [{ name: 'X-Env', op: 'equals', value: 'dev' }] }), get('h', { headers: { 'x-env': 'dev' } }), get('h', { headers: { 'x-env': 'dev2' } }));
const gql = (name, more) => get('gql', { method: 'POST', body: JSON.stringify({ query: `query ${name} { a }`, operationName: name, ...more }) });
both('graphql operation', at('gql', { graphql: { operationName: 'GetCart' } }), gql('GetCart'), gql('GetUser'));
both('graphql variable', at('gql', { graphql: { variables: [{ path: 'id', operator: 'equals', value: '7' }] } }), gql('A', { variables: { id: 7 } }), gql('A', { variables: { id: 8 } }));
both('graphql persisted query', at('gql', { graphql: { hash: 'abc' } }), get('gql', { method: 'POST', body: '{"extensions":{"persistedQuery":{"sha256Hash":"abc"}}}' }), get('gql', { method: 'POST', body: '{"extensions":{"persistedQuery":{"sha256Hash":"abd"}}}' }));
add('match: the first rule wins', [mock({ body: 'one', headers: { 'Content-Type': 'text/plain' } }), mock({ body: 'two' })], { calls: [get()], want: [says('one')] });

// --- What comes back: 22 ------------------------------------------------------------------------
add('answer: status, reason and headers', [mock({ statusCode: 418, statusText: 'Kettle', headers: { 'X-A': 'b', 'Content-Type': 'text/x' }, body: 'tea' })], { calls: [get()], want: [{ status: 418, statusText: 'Kettle', type: 'text/x', text: 'tea' }] });
add('answer: the text is kept as written', [mock({ body: JSON.parse('{ "big": 12345678901234567890, "f": 1.0 }'), bodyText: '{ "big": 12345678901234567890, "f": 1.0 }' })], { calls: [get()], want: [says('{ "big": 12345678901234567890, "f": 1.0 }')] });
add('answer: values filled in', [mock({ body: { id: '{{request.query.id}}', m: '{{request.method}}' } })], { calls: [get('list?id=5')], want: [says('{"id":"5","m":"GET"}')] });
add('answer: random values with a seed', [mock({ body: { a: '{{uuid}}', n: '{{randomInt:1000}}' }, seed: 'x' })], { calls: [get()], want: [{ status: 200 }] });
add('answer: request body in the answer', [mock({ body: { you: '{{request.body.name}}' } })], { calls: [get('list', { method: 'POST', body: '{"name":"Asha"}' })], want: [says('{"you":"Asha"}')] });
add('answer: later', [mock({ body: 'x', delay: 300 })], { calls: [get()], want: [{ status: 200 }], slowest: 250 });
const change = (ops, more) => [{ type: 'mock', match: at(), response: { mode: 'patch', patch: {}, ops, ...more } }];
const patched = (name, ops, want, more) => add('change: ' + name, change(ops, more), { calls: [get()], want: [{ status: 200, ...want }] });
patched('merge', [], { json: { ...LIST, total: 9 } }, { patch: { total: 9 } });
patched('set in every row', [{ op: 'set', path: 'items[*].price', value: 1 }], { json: { ...LIST, items: LIST.items.map((i) => ({ ...i, price: 1 })) } });
patched('remove', [{ op: 'remove', path: 'items[0].name' }], { json: { ...LIST, items: [{ id: 1, price: 1200 }, LIST.items[1]] } });
patched('rename', [{ op: 'rename', path: 'total', to: 'count' }], {});
patched('first', [{ op: 'first', path: 'items', n: 1 }], { json: { ...LIST, items: [LIST.items[0]] } });
patched('repeat', [{ op: 'repeat', path: 'items', n: 5 }], {});
patched('shuffle', [{ op: 'shuffle', path: 'items', seed: 'a' }], {});
patched('negate', [{ op: 'negate', path: 'items[*].price' }], { json: { ...LIST, items: LIST.items.map((i) => ({ ...i, price: -i.price })) } });
patched('find and replace', [], { json: { ...LIST, items: [{ ...LIST.items[0], name: 'Light' }, LIST.items[1]] } }, { replace: [{ find: 'Lamp', with: 'Light' }] });
patched('status', [], { status: 500 }, { patchStatus: 500 });
add('change: the server got it, the answer is lost', [mock({ ...makeResponse('offline'), sent: 'lost' })], { calls: [get('list', { method: 'POST', body: 'x' }), { path: '/count/{c}/list' }], want: [{ error: 'TypeError' }, says('1')] });
add('change: the server never got it', [mock(makeResponse('offline'))], { calls: [get('list', { method: 'POST', body: 'x' }), { path: '/count/{c}/list' }], want: [{ error: 'TypeError' }, says('0')] });
add('answer: a file', [mock({ headers: {}, file: { id: 'FILE', name: 'a.bin', type: 'application/pdf', size: 5 } })], { calls: [get('list', { as: 'bytes' })], want: [{ status: 200, type: 'application/pdf', text: '0,1,2,254,255' }] });
add('answer: graphql', [mock({ graphql: { data: { a: 1 }, errors: [{ message: 'no' }] } }, at('gql'))], { calls: [gql('A')], want: [{ status: 200, json: { data: { a: 1 }, errors: [{ message: 'no' }] } }] });
const batchBody = JSON.stringify([{ operationName: 'A', query: 'query A { a }' }, { operationName: 'B', query: 'query B { b }' }]);
add('answer: one of a graphql batch', [mock({ graphql: { data: { b: 2 } } }, at('gql', { graphql: { operationName: 'B' } }))], { calls: [get('gql', { method: 'POST', body: batchBody })], want: [{ status: 200, json: [{ data: { op: 'A' } }, { data: { b: 2 } }] }] });
add('answer: code', [mock({ mode: 'code', code: 'return { status: 201, body: { m: request.method, twice: JSON.parse(request.body).n * 2 } };' })], { calls: [get('list', { method: 'POST', body: '{"n":21}' })], want: [{ status: 201, json: { m: 'POST', twice: 42 } }] });

// --- One after the other: 6 ----------------------------------------------------------------------------
const named = (id, body, status = 200) => ({ id, name: id, mode: 'static', statusCode: status, headers: { 'Content-Type': 'text/plain' }, body, delay: 0 });
const steps = (list, end, more) => [mock({ body: 'a', variants: [named('a', 'a'), named('b', 'b', 201), named('c', 'c')], active: 'a', steps: { list, end }, ...more })];
const n = (variant, calls) => ({ variant, until: { kind: 'calls', n: calls } });
add('steps: then stay', steps([n('a', 1), { variant: 'b' }], 'stay'), { calls: [get(), get(), get()], want: [says('a'), says('b', 201), says('b', 201)] });
add('steps: again', steps([n('a', 1), n('b', 1)], 'again'), { calls: [get(), get(), get()], want: [says('a'), says('b', 201), says('a')] });
add('steps: then the real answer', steps([n('a', 2)], 'real'), { calls: [get(), get(), get()], want: [says('a'), says('a'), { json: LIST }] });
add('steps: until another call', steps([{ variant: 'a', until: { kind: 'after', method: 'POST', url: '*/{c}/save' } }, { variant: 'b' }], 'stay'), { calls: [get(), get('save', { method: 'POST' }), get()], want: [says('a'), {}, says('b', 201)] });
add('steps: a named answer in use', [mock({ body: 'b', headers: { 'Content-Type': 'text/plain' }, variants: [named('a', 'a'), named('b', 'b')], active: 'b' })], { calls: [get()], want: [says('b')] });
add('steps: only the second call', [mock({ body: 'x' }, at('list', { callFilter: { mode: 'after', n: 1 } }))], { calls: [get(), get()], want: [{ json: LIST }, says('x')] });

// --- The other types: 11 -----------------------------------------------------------------------------------
add('block', [{ type: 'block', match: at() }], { calls: [get()], want: [{ error: 'TypeError' }] });
add('delay', [{ type: 'delay', match: at(), delayMs: 300 }], { calls: [get()], want: [{ json: LIST }], slowest: 250 });
add('delay, then the next rule', [{ type: 'delay', match: at(), delayMs: 300, then: 'continue' }, mock({ body: 'x' })], { calls: [get()], want: [says('x')], slowest: 250 });
add('redirect', [{ type: 'redirect', match: at(), redirect: { destination: '{base}/api/other/echo' } }], { calls: [get()], want: [{ json: { method: 'GET', path: '/api/other/echo', body: '' } }] });
add('redirect: find and replace', [{ type: 'redirect', match: at(), redirect: { replace: [{ find: '/list', with: '/echo' }] } }], { calls: [get('list?a=1')], want: [{ json: { method: 'GET', path: '/api/{c}/echo?a=1', body: '' } }] });
add('link to your own server', [{ type: 'redirect', match: at('list', { pageDomains: ['127.0.0.1', 'localhost'] }), redirect: { destination: '{local}', via: 'splicetap', stripPath: '/api/{c}', addPath: '/v2' } }], { calls: [get('list?a=1', { method: 'POST', body: 'hi' })], want: [{ json: { local: true, method: 'POST', path: '/v2/list?a=1', body: 'hi' } }] });
add('what is sent: replaced', [{ type: 'requestBody', match: at('echo'), requestBody: { mode: 'static', body: { a: 1 } } }], { calls: [get('echo', { method: 'POST', body: '{"b":2}' })], want: [{ json: { method: 'POST', path: '/api/{c}/echo', body: '{"a":1}' } }] });
add('what is sent: merged', [{ type: 'requestBody', match: at('echo'), requestBody: { mode: 'patch', patch: { a: 1 } } }], { calls: [get('echo', { method: 'POST', body: '{"b":2}' })], want: [{ json: { method: 'POST', path: '/api/{c}/echo', body: '{"b":2,"a":1}' } }] });
add('network: request headers', [{ type: 'headers', match: at('headers'), headersMod: { request: [{ op: 'set', name: 'X-Set', value: 'yes' }, { op: 'remove', name: 'X-Gone' }], response: [] } }], { calls: [get('headers', { headers: { 'X-Gone': '1', 'X-Kept': '2' } })], want: [{ json: { set: 'yes', gone: null, kept: '2' } }] });
add('network: answer headers', [{ type: 'headers', match: at(), headersMod: { request: [], response: [{ op: 'set', name: 'X-Shown', value: 'here' }] } }], { calls: [get()], want: [{ shown: 'here', json: LIST }] });
add('network: query', [{ type: 'queryparams', match: at('echo'), queryParams: { add: [{ key: 'lang', value: 'ta' }], remove: ['debug'] } }], { calls: [get('echo?debug=1&a=2')], want: [{ json: { method: 'GET', path: '/api/{c}/echo?a=2&lang=ta', body: '' } }] });

// --- Anything the page loads, streams and sockets: 9 -------------------------------------------------------------
/* global EventSource, WebSocket, Image, location */
const loads = async (path, tag) => new Promise((resolve) => {
    const el = tag === 'img' ? new Image() : document.createElement('script');
    el.onload = () => resolve([window.fromScript || 'loaded']);
    el.onerror = () => resolve(['error']);
    el.src = path;
    if (tag !== 'img') document.head.append(el);
});
add('network: an image blocked', [{ type: 'block', match: at('pic'), appliesTo: 'all' }], { run: loads, args: ['/api/{c}/pic', 'img'], want: ['error'] });
add('network: a script from elsewhere', [{ type: 'redirect', match: at('one.js'), appliesTo: 'all', redirect: { destination: '{base}/api/x/two.js' } }], { run: loads, args: ['/api/{c}/one.js', 'script'], want: ['two'] });
const sse = [{ wait: 20, event: 'price', id: '1', data: '10' }, { wait: 20, event: 'price', id: '2', data: '11' }];
const events = (path) => new Promise((resolve) => {
    const out = [];
    const source = new EventSource(path);
    source.onopen = () => out.push('open');
    source.addEventListener('price', (e) => { out.push(e.lastEventId + ':' + e.data); if (out.length === 3) { source.close(); resolve(out); } });
    setTimeout(() => resolve(out), 3000);
});
add('stream: events by EventSource', [mock({ headers: { 'Content-Type': 'text/event-stream' }, stream: { kind: 'sse', items: sse, end: 'open' } })], { run: events, args: ['/api/{c}/list'], want: ['open', '1:10', '2:11'] });
const reads = async (path) => {
    const out = [];
    try {
        const reader = (await fetch(path)).body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) { out.push('end'); break; }
            out.push(new TextDecoder().decode(value));
        }
    } catch (e) { out.push(e.name); }
    return out;
};
const pieces = [{ wait: 30, data: 'one ' }, { wait: 30, data: 'two ' }, { wait: 30, data: 'three' }];
add('stream: text in pieces', [mock({ stream: { kind: 'text', items: pieces, end: 'close' } })], { run: reads, args: ['/api/{c}/list'], want: ['one ', 'two ', 'three', 'end'] });
add('stream: breaks off', [mock({ stream: { kind: 'text', items: pieces, end: 'break' } })], { run: reads, args: ['/api/{c}/list'], want: ['one ', 'two ', 'three', 'TypeError'] });
const talks = (path) => new Promise((resolve) => {
    const out = [];
    const s = new WebSocket(location.origin.replace('http', 'ws') + path);
    s.onopen = () => { out.push('open'); s.send('hi'); };
    s.onmessage = (e) => { out.push(e.data); if (e.data === 'last') s.close(1000); };
    s.onclose = (e) => { out.push('close ' + e.code); resolve(out); };
    setTimeout(() => resolve(out.concat('late')), 4000);
});
const socket = (what) => [{ type: 'socket', match: { url: '*/ws/{c}*' }, socket: what }];
add('socket: refused', socket({ do: 'refuse' }), { live: true, run: talks, args: ['/ws/{c}'], want: ['close 1006'] });
add('socket: a script', socket({ do: 'script', items: [{ when: 'hi', send: 'one' }, { wait: 60, send: 'two' }, { wait: 30, send: 'last' }] }), { live: true, run: talks, args: ['/ws/{c}'], want: ['open', 'one', 'two', 'last', 'close 1000'] });
add('socket: messages changed', socket({ do: 'change', from: 'server', find: 'echo:hi', with: 'last' }), { live: true, run: talks, args: ['/ws/{c}'], want: ['open', 'last', 'close 1000'] });
add('nothing matches: the page is as it was', [mock({ body: 'x' }, at('elsewhere'))], { calls: [get(), get('echo', { method: 'POST', body: 'b' })], want: [{ json: LIST, status: 200 }, { json: { method: 'POST', path: '/api/{c}/echo', body: 'b' } }] });

/** The page's side of `calls`. */
async function makeCalls(calls) {
    const out = [];
    for (const c of calls) {
        const started = performance.now();
        const one = {};
        try {
            if (c.as === 'xhr') {
                await new Promise((resolve) => {
                    const x = new XMLHttpRequest();
                    x.open(c.method || 'GET', c.path);
                    x.onload = () => { Object.assign(one, { status: x.status, statusText: x.statusText, text: x.responseText, type: x.getResponseHeader('content-type') }); resolve(); };
                    x.onerror = () => { one.error = 'error'; resolve(); };
                    x.send(c.body);
                });
            } else {
                const stop = new AbortController();
                const timer = c.timeout ? setTimeout(() => stop.abort(), c.timeout) : 0;
                const r = await fetch(c.path, { method: c.method, headers: c.headers, body: c.body, signal: stop.signal });
                Object.assign(one, { status: r.status, statusText: r.statusText, type: r.headers.get('content-type'), shown: r.headers.get('x-shown') });
                one.text = c.as === 'bytes' ? Array.from(new Uint8Array(await r.arrayBuffer())).join() : await r.text();
                clearTimeout(timer);
            }
        } catch (e) {
            for (const key of Object.keys(one)) delete one[key];
            one.error = e.name === 'AbortError' ? 'timeout' : e.name;
        }
        one.ms = performance.now() - started;
        out.push(one);
    }
    return out;
}

/** What a case gave, checked against its `want`; the times are looked at and taken out. */
function verdict(c, got) {
    const wrong = [];
    if (c.run) {
        if (JSON.stringify(got) !== JSON.stringify(c.want)) wrong.push(`gave ${JSON.stringify(got)}, not ${JSON.stringify(c.want)}`);
        return { wrong, plain: got };
    }
    c.want.forEach((want, i) => {
        const one = got[i];
        for (const [key, value] of Object.entries(want)) {
            const real = key === 'json' ? (() => { try { return JSON.parse(one.text); } catch (e) { return one; } })() : key === 'not' ? null : one[key];
            const same = key === 'not' ? one.text !== value : JSON.stringify(real) === JSON.stringify(value);
            if (!same) wrong.push(`call ${i + 1}: ${key} was ${JSON.stringify(real)}, not ${JSON.stringify(value)}`);
        }
    });
    if (c.slowest && Math.max(...got.map((g) => g.ms)) < c.slowest) wrong.push(`took ${Math.round(got[0].ms)} ms, not ${c.slowest} or more`);
    return { wrong, plain: got.map((g) => ({ ...g, ms: undefined })) };
}

/** The site, and "your own server" on another port. */
async function startSites() {
    const counts = {};
    const listen = (handler) => new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (d) => { body += d; });
            req.on('end', () => handler(req, res, body));
        });
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
    const send = (res, type, body, status = 200) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
    const site = await listen((req, res, body) => {
        const path = req.url.split('?')[0];
        const last = path.split('/').pop();
        if (path.startsWith('/api/')) counts[path] = (counts[path] || 0) + 1;
        if (path.startsWith('/count/')) return send(res, 'text/plain', String(counts[path.replace('/count/', '/api/')] || 0));
        if (last === 'echo') return send(res, 'application/json', JSON.stringify({ method: req.method, path: req.url, body }));
        if (last === 'headers') return send(res, 'application/json', JSON.stringify({ set: req.headers['x-set'] || null, gone: req.headers['x-gone'] || null, kept: req.headers['x-kept'] || null }));
        if (last === 'gql') {
            const one = (o) => ({ data: { op: o.operationName || null } });
            let ask = {};
            try { ask = JSON.parse(body); } catch (e) { /* none */ }
            return send(res, 'application/json', JSON.stringify(Array.isArray(ask) ? ask.map(one) : one(ask)));
        }
        if (last === 'pic') return send(res, 'image/gif', Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64'));
        if (/\.js$/.test(last)) return send(res, 'text/javascript', `window.fromScript = '${last.slice(0, -3)}';`);
        if (path.startsWith('/api/')) return send(res, 'application/json', JSON.stringify(LIST));
        return send(res, 'text/html', '<!doctype html><title>Table</title><h1>Table</h1>');
    });
    site.on('upgrade', (req, socket) => {
        const accept = nodeCrypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        socket.on('error', () => {});
        socket.on('end', () => socket.destroy()); // or the server never closes
        socket.on('data', (d) => {
            const op = d[0] & 15;
            const length = d[1] & 127;
            const payload = Buffer.from(d.subarray(6, 6 + length).map((b, i) => b ^ d[2 + (i % 4)]));
            if (op === 8) { socket.end(Buffer.concat([Buffer.from([0x88, payload.length]), payload])); return; }
            const text = Buffer.concat([Buffer.from('echo:'), payload]);
            socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
        });
    });
    const local = await listen((req, res, body) => send(res, 'application/json', JSON.stringify({ local: true, method: req.method, path: req.url, body })));
    const base = `http://127.0.0.1:${site.address().port}`;
    const mine = `http://localhost:${local.address().port}`;
    return {
        base,
        fill: (v) => JSON.parse(JSON.stringify(v).replace(/\{base\}/g, base).replace(/\{local\}/g, mine)),
        close: () => Promise.all([site, local].map((s) => { s.closeAllConnections(); return new Promise((done) => s.close(done)); }))
    };
}

const FILE_BYTES = Buffer.from([0, 1, 2, 254, 255]);
const FILE_ID = nodeCrypto.createHash('sha256').update(FILE_BYTES).digest('hex');
/** All the rules as one SpliceTap file. */
function tableFile(sites) {
    const rules = sites.fill([].concat(...cases.map((c) => c.rules)));
    for (const r of rules) if (r.response && r.response.file) r.response.file.id = FILE_ID;
    return { format: 'splicetap', version: 3, needs: { app: '0.2.0' }, rules, files: [{ id: FILE_ID, name: 'a.bin', type: 'application/pdf', size: 5, base64: FILE_BYTES.toString('base64') }] };
}

module.exports = { cases, makeCalls, verdict, startSites, tableFile, LIST };
