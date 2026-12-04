/**
 * SWS-1 (fifth pass), pinned: a page that learns a frame's channel nonce
 * must learn nothing about the user's rules beyond what it could learn by
 * making requests itself.
 *
 * The attack, as found: the parent page frames a same-origin URL whose server
 * sends the headers at once and the body later. The child's new Document is
 * committed — and reachable from the parent — before Chrome runs the child's
 * document_start content scripts, so the parent subscribes to the relay's
 * bootstrap event on it first, reads the nonce, and listens on the nonced
 * state channel. That channel used to carry every enabled interceptor rule
 * for every site.
 *
 * Since the fix the rules stay in the relay's isolated world: the state event
 * carries a summary, and the relay answers one question per request, for the
 * frame's own host whatever host a query names.
 */

const http = require('http');
const { launch, sleep } = require('./harness');

const SECRET = 'SECRET-TOKEN-5678';

const PARENT = `<!doctype html><html><body><script>
window.__x = { nonce: null, states: [], answers: [], notes: [] };
const f = document.createElement('iframe');
document.body.appendChild(f);
const initial = f.contentDocument;
f.src = '/slow-child';
function arm(doc) {
  doc.addEventListener('__splicetap_bootstrap__', (e) => {
    const nonce = e.detail && e.detail.nonce;
    if (!nonce || window.__x.nonce) return;
    window.__x.nonce = nonce;
    window.__x.doc = doc;
    doc.addEventListener('__splicetap_sync_state__:' + nonce, (ev) => {
      window.__x.states.push(JSON.stringify(ev.detail));
    }, true);
    doc.addEventListener('__splicetap_answer__:' + nonce, (ev) => {
      window.__x.answers.push(JSON.stringify(ev.detail));
    }, true);
  }, true);
}
const ch = new MessageChannel();
let polls = 0;
ch.port1.onmessage = () => {
  polls++;
  let d = null;
  try { d = f.contentDocument; } catch (e) {}
  if (d && d !== initial) { arm(d); return; }
  if (polls < 2000000) ch.port2.postMessage(0);
};
ch.port2.postMessage(0);
// With the nonce: forge queries naming another site's page.
window.__forge = (url, pageHost) => {
  const x = window.__x;
  if (!x.nonce) return 'no-nonce';
  x.doc.dispatchEvent(new CustomEvent('__splicetap_query__:' + x.nonce, {
    detail: { seq: 1e9, kind: 'match', url, altUrl: url, method: 'GET', headers: {}, bodyText: '', pageHost, counted: false }
  }));
  return x.answers.length ? x.answers[x.answers.length - 1] : 'no-answer';
};
</script></body></html>`;

function startAttackServer() {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        if (url.pathname === '/parent') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(PARENT);
            return;
        }
        if (url.pathname === '/slow-child') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.flushHeaders();
            setTimeout(() => res.end('<!doctype html><html><head></head><body>child</body></html>'), 1500);
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"real":true}');
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
        resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
    }));
}

describe('SWS-1: the rule channel discloses no rules to the page', () => {
    let h;
    let attack;

    beforeAll(async () => {
        h = await launch();
        attack = await startAttackServer();
        await h.reset();
        // Scoped to another site's pages: the attacker's own fetches never
        // reach it, so nothing about it may reach the attacker.
        await h.saveRule({
            id: 'payroll', name: 'Payroll API token', type: 'mock', enabled: true,
            match: { url: '*://payroll.internal.example/api/*', method: '*', pageDomains: ['payroll.internal.example'] },
            response: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: { accessToken: SECRET }, delay: 0, mode: 'static' }
        });
        await h.saveRule({
            id: 'redirect', name: 'Internal redirect', type: 'redirect', enabled: true,
            match: { url: '*://internal-admin.example/*', method: '*', pageDomains: ['internal-admin.example'] },
            redirect: { destination: 'https://staging-admin.internal.example/' }
        });
    });
    afterAll(async () => {
        if (h) await h.close();
        if (attack) attack.server.close();
    });

    test('a parent that pre-subscribes on a slow same-origin child reads no rule data', async () => {
        let nonceSeen = 0;
        for (let i = 0; i < 3; i++) {
            const page = await h.browser.newPage();
            try {
                await page.goto(attack.origin + '/parent', { waitUntil: 'domcontentloaded' });
                await sleep(2500);
                const x = await page.evaluate(() => ({ nonce: window.__x.nonce, states: window.__x.states }));
                if (x.nonce) nonceSeen++;
                const leaked = x.states.join('\n');
                expect(leaked).not.toContain(SECRET);
                expect(leaked).not.toContain('payroll');
                expect(leaked).not.toContain('staging-admin');
                for (const state of x.states) {
                    expect(Object.keys(JSON.parse(state)).sort()).toEqual(
                        ['active', 'hasRedirect', 'hasRequestBody', 'hasRules', 'settings', 'usesGraphQL', 'usesHeaders', 'usesPayload']
                    );
                }

                // With the nonce, forged queries naming the other site's page
                // get no rule: the relay answers for the child's own host.
                if (x.nonce) {
                    const answer = await page.evaluate(() => window.__forge('https://payroll.internal.example/api/me', 'payroll.internal.example'));
                    expect(answer).not.toContain(SECRET);
                    expect(JSON.parse(answer).result).toBeNull();
                    const redirect = await page.evaluate(() => window.__forge('https://internal-admin.example/x', 'internal-admin.example'));
                    expect(redirect).not.toContain('staging-admin');
                }
            } finally {
                await page.close();
            }
        }
        // The attack itself (learning the nonce) still works in this Chrome;
        // the point is that it no longer buys anything. Logged, not asserted,
        // so a Chrome that closes the window does not fail the suite.
        console.log(`SWS-1 pin: attacker learned the nonce in ${nonceSeen}/3 trials; no rule data disclosed`);
    }, 60000);
});
