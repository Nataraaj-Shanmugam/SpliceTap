# SpliceTap vs Requestly — feature parity, gaps and bugs

**Compared:** SpliceTap 0.1.0 against Requestly's browser extension, as
documented in its current interceptor docs (sources at the end), on
10 October 2026. For *how* Requestly implements these features — read from
its open-source code, with the security and design differences that follow —
see [REQUESTLY-ANALYSIS.md](REQUESTLY-ANALYSIS.md).

**How SpliceTap was tested:** headlessly, in Chrome for Testing 148, with the
real unpacked extension, driving real pages and reading what actually reached
the network from the test server's side. Every ✅ below is backed by a test in
`tests/e2e/` — 870 headless tests in total — not by reading the code. The
limits that will remain are pinned in `tests/e2e/parity-limits.e2e.test.js`, so
it fails, and forces this page to be updated, if one ever stops being true:
mock and patch change only fetch, XHR and EventSource bodies (never a script,
stylesheet or image), delay does not hold back a script or an image, Insert
Script is not a rule type, and Map Local and `file://` destinations are
refused. The other "cannot" claims are planned work, listed under
[Planned](#planned) and not pinned, because the work will lift them.

Requestly was **not** run; its column comes from its documentation.

---

## Verdict

For **mocking and shaping API calls a page makes with `fetch` or
`XMLHttpRequest`** — the core of what both products are used for — SpliceTap
is at parity, and ahead in places: chaos mode, capture-to-mock, declarative
JSON-merge patching, request-header match conditions, delays beyond
Requestly's 5-second extension cap, and no account or telemetry at all.

It is **not** a full Requestly replacement. The largest gaps:

1. **Reach.** *Closed for block and redirect (15 October 2026):* with "all
   requests" ticked — the default for new rules — they reach scripts,
   stylesheets, images and page navigations through declarativeNetRequest, so
   "point the production bundle at my local build" works. Delay and mock still
   act only on `fetch`, XHR and EventSource; Requestly delays other resources by routing them
   through its own server, which SpliceTap deliberately does not do.
2. **Migration.** *Closed for Requestly (16 October 2026) and the other three importers:* paste a Requestly export into
   Import and SpliceTap converts it, with a report of what was skipped and
   why (Insert Script, local files, code request bodies, compressed bodies)
   and what was approximated. ModHeader, Charles and Resource Override
   exports convert on import too (Charles: Rewrite, Map Remote, Block List).
3. **Targeting.** *Closed (16 October 2026):* "only on these sites" (page domains), a
   resource-type filter, and a request-payload (key/value) filter.
4. **Programmability.** *Closed (15 October 2026):* a **Modify request body**
   rule (static or JSON merge patch) and opt-in **code responses** (your
   JavaScript, run as a user script through `chrome.userScripts`, outside the
   page; off until enabled in Settings, and they need Chrome's "Allow User
   Scripts" switch for SpliceTap — Developer mode before Chrome 138). As with
   Requestly's code transforms, code can also read the *real* response
   (`codeInput: 'response'`): the request is sent first and the code
   transforms what came back; patch mode still covers "change a few fields of
   the real response" without code.
5. **The surrounding platform** — team sync, session recording, an API client,
   hosted mocks — is out of scope by design: SpliceTap is local-only.

## Planned

These gaps are not pinned by a test, because the planned parity work will lift
them (see FINDINGS.md, sixth pass, P6-1 to P6-8). Until then they hold:

- **Full User-Agent.** A User-Agent rule changes the header only, through a
  headers rule; `navigator.userAgent` and `Sec-CH-UA*` are untouched (P6-8).

---

## Rule types

| Requestly | SpliceTap | Notes |
|---|---|---|
| Modify API Response — static | ✅ | `mock` rule. Status, headers, body, delay; served without the network. Verified for 10 status codes, Unicode, 1 MB bodies, every fetch/XHR body reader. |
| Modify API Response — dynamic (JavaScript) | ✅ | `mock` with `response.mode: 'code'`: the body of an async function gets `request` (url, method, headers, body, json) and returns a body or `{status, headers, body}`. Opt-in in Settings. Runs as a user script (`chrome.userScripts`, the USER_SCRIPT world), outside the page and not subject to the page's CSP, and the page never holds the code. Needs "Allow User Scripts" for SpliceTap in Chrome (Developer mode before Chrome 138); until then the request passes through, logged, with a note saying what to turn on. With `response.codeInput: 'response'` ("Code receives: the request and the real response") the request is sent first and the code also gets `response` (url, status, statusText, lower-case headers, body as text, json); a bare return value is the new body with the real status and headers, `{status, headers, body}` changes only the fields given, and undefined keeps the real response. A body that is not text, is over 1 MiB, or has not ended 30 s after its headers passes through unchanged with a log note. Fetch and XHR; a server-sent event stream (and so any EventSource) never ends, so it passes through at once, unread. |
| Modify API Response — status override, keep real body | ✅ | `patch` mode with `response.patchStatus`: the real body (patched) with the status you choose, over fetch and XHR. |
| Modify API Response — GraphQL operation | ✅ | `match.graphql.operationName`, over fetch, XHR and `Request` bodies. |
| Modify Request Body | ✅ | `requestBody` rule: replace the body (text, JSON, placeholders) or JSON-merge-patch it, over fetch and XHR. The modified request is what later rules match and what a redirect sends. |
| Modify Headers | ✅ | Set and remove on requests and responses, and append on responses (Chrome 120 cannot append request headers), applied by declarativeNetRequest and verified on the wire. fetch/XHR by default; with `match.resourceTypes` they reach documents, scripts, images and other subresources too. |
| Cancel Request | ✅ | `block`. With "all requests" (default for new rules) it also blocks scripts, stylesheets, images and page navigations via declarativeNetRequest; unticked, fetch/XHR only. |
| Modify Query Params | ✅ | Add, replace, remove and remove all, on the wire. |
| Modify User Agent | ◑ | Via a headers rule (and the *Custom User-Agent* template); the header changes, `navigator.userAgent` does not. Presets for iPhone (Safari), Android (Chrome) and Googlebot ship as templates. |
| Redirect / Map Remote | ✅ | `redirect`, with `$1`–`$9` from a regex; keeps method, body and headers, including `fetch(Request)` with a body. With "all requests" (default for new rules, needs a full destination URL) it also redirects scripts, stylesheets, images and page navigations — the "production bundle → local build" workflow. |
| Replace String (in URL) | ✅ | `redirect.mode: 'replace'` (P6-7): the first `from` in the URL becomes `to`, plain text or a regex with `$1`–`$9` and `$&`, case-insensitive unless *Case sensitive*. fetch, XHR and EventSource in the page; with "all requests", scripts, styles, images and pages through Chrome's `regexSubstitution` (URL pattern `*`, a regex Chrome can run). Imported from Requestly as such. |
| Delay | ✅ ★ | fetch/XHR up to 30 s (verified at 6 s); Requestly's extension caps fetch/XHR at 5 s. Not applicable to other resources. |
| Insert Script (JS/CSS) | ✗ | Not planned: arbitrary page injection is a Web Store review risk and overlaps userscript managers. |
| Map Local (local file) | ✗ | A Requestly desktop-app feature. |

## Matching

| Requestly | SpliceTap | Notes |
|---|---|---|
| Source on URL | ✅ | Full URL, case-insensitive unless *Case sensitive* is ticked (`match.caseSensitive`), for every operator. |
| Source on Host / Path | ✅ | `match.urlKey` (P6-5): the host without its port (Requestly's host keeps a non-default port), or the path without the query string. On header, query-parameter and all-request rules a Host or Path condition becomes an anchored `regexFilter` (Host Equals also `requestDomains`); a Host or Path *regex* is refused there, because Chrome runs a regex on the whole URL only. |
| Contains / Wildcard / Regex | ✅ | `match.urlOperator`, or inferred from the pattern (Auto): substring, anchored wildcard, regex — 21 matching tests, plus the operator table in `tests/px-url-operators.test.js`. |
| Equals | ✅ | `match.urlOperator: 'equals'`: the whole canonical URL, host or path. |
| Filter: request method | ✅ | Including `*`. |
| Filter: page domain | ✅ | `match.pageDomains`: the page or frame that makes the request (a domain also covers its subdomains). For network rules this is Chrome's initiator, so a navigation typed in the address bar has none. |
| Filter: resource type | ✅ | `match.resourceTypes` on all-request block/redirect and on header/query rules: fetch/XHR, document, subdocument, script, stylesheet, image, font, media, websocket, ping, other. |
| Filter: payload key/value | ✅ | `match.payload` (a JSON path, equals or contains) for rules handled in the page, plus GraphQL `operationName`. |
| Request **header** conditions | ★ | `match.headers`, case-insensitive name, substring value, all must match — no Requestly equivalent in its documented filters. |
| Cross-origin APIs | ✅ | Mocks answer a third-party URL whose server sends no CORS headers. |

## Workflow and platform

| Requestly | SpliceTap | Notes |
|---|---|---|
| Enable/disable rules, master switch | ✅ | Plus toggle-all; badge shows count / OFF / REC. |
| Per-tab badge, "rules fired on this tab" | ✅ | The badge on each tab counts the distinct rules that fired there since its last navigation, with a tooltip giving rules and requests; CHAOS, REC and OFF still win on every tab. The popup's "This tab" line opens the list of those rules with hit counts and the last (redacted) URL. No extra permission. |
| Rule order / precedence | ✅ | First match wins; reordering changes the winner. |
| Rule groups | ✅ | Named groups switched on and off as a unit, with a filter and "Move to group"; imported from Requestly. Precedence still follows the full list order. |
| Scenario switching | ✅ | Named scenarios (P6-9) record which rules and groups are on, and the popup's **Scenario** selector applies one in a single storage write, so the network rules sync once. A switch by hand shows "Custom". A "Switch to the next scenario" keyboard command (no default key) cycles them, and the toolbar tooltip names the one in force. Scenarios travel in exports, and importing remaps their rule ids. |
| "Test" a rule | ✅ | The editor's **Try a URL** box checks a URL (and optionally method, page and body) against the rule, condition by condition, says whether Chrome's network layer would handle it, and warns when an earlier rule takes precedence. Rows show "Shadowed by …" chips and live hit counts. From a real request, the DevTools panel's **Why not matched?** names the rule that handled it, or the three closest rules that are switched on, each with the condition it fails (URL, method, header, GraphQL, payload, page domain, resource type, call filter, or "applied by Chrome" for network-layer rules). Requestly instead opens a page and reports whether the rule applied. |
| Templates | ✅ | Eleven (Modify request body and three User-Agent presets added), each verified for its stated purpose. Two were broken (see bugs); the persona review found two more gaps — Redirect to localhost on absolute URLs, CORS Unblock on PUT/DELETE — now fixed (PER-9, PER-24). |
| Export / import own rules | ✅ | Including v1 files and replace-vs-merge. Paste into the popup, or choose or drop a file on the options page (P6-6); both go through the same preview, confirmation and report. |
| No storage ceiling | ✅ | `unlimitedStorage` (P6-10), which Requestly also holds: `chrome.storage.local`'s 10 MB default no longer caps rules and mock bodies (verified: 12 MB saved, read back and served). It adds no install warning — Chrome's own warning list for the manifest is the same with and without it. The popup's Data tab and the options page show "Storage: 1.2 MB used", split into rules, rule history and other keys. |
| Import from Requestly / ModHeader / Charles / Resource Override | ✅ | All four convert on import (Charles: Rewrite, Map Remote, Block List), each with a report of skipped and approximated rules. |
| Execution visibility | ✅ | DevTools panel log (redacted) of every mock, block, delay, redirect and request-body rule — with the final status for delays and redirects — plus chaos failures and skipped patches; per-rule hit counts; a "Not applied" marker for rules Chrome refused. Header, query-param and all-request rules appear too once you switch on the opt-in network observer (optional `webRequest` permission), marked "Seen on the network" — like Requestly, SpliceTap infers these by matching the request itself, because Chrome does not report which network rule fired. |
| Rule from a request seen in DevTools | ✅ | The DevTools panel's **All requests** view lists every request the inspected tab finished (from DevTools' own network API, no extra permission). Any row becomes a Mock (status, `Content-Type` and body), Patch (JSON objects), Block or Delay rule, opened pre-filled in the editor over the page. Credential headers are never copied and the URL is redacted. **Mock selected** turns many rows into one mock per method and URL, in a new group created switched off. The group and its mocks are added in one write that leaves existing rules untouched. |
| Session recording / HAR | ◑ | **HAR export** of the interception log from the DevTools panel, with response bodies from Capture where one matches. **HAR import** (options page) turns a HAR's fetch and XHR calls into mocks — one per method and URL, the last response winning, credentials never copied, URLs redacted, at most 500 — in a new group named after the file, switched off. The All requests view lists the tab's real traffic while DevTools is open. No session recording. |
| Team sync, sharing, workspaces | ✗ | Not planned: SpliceTap stores nothing off-device. |
| API client, hosted mock server, file server | ✗ | Separate products; out of scope. |
| Browsers | ◑ | Chrome 120+, tested. Requestly lists Chrome, Firefox, Edge, Brave, Arc, Vivaldi and Opera. |

## SpliceTap-only (★)

- **Chaos mode** — fail a chosen percentage of all requests (verified at 100 % and ~50 %).
- **Capture → mock** — record a real response and turn it into a mock or a patch, locally.
- **JSON Merge Patch** — edit part of a real response without code.
- **Dynamic placeholders** — 14, verified for format.
- **Request-header match conditions.**
- **Delays beyond 5 s** for fetch/XHR.
- **Local-only** — no account, no backend, no telemetry; unminified, auditable source.

---

## Bugs found by this pass — all fixed

Each has a test that was shown failing on the code before the fix.

| # | Severity | Bug |
|---|---|---|
| P-1 | **High** | A page that was loading while rules changed ended up running an **older** rule set — in 29 of 30 trials. The load-complete push sent a snapshot captured 500 ms earlier, and broadcast retries resent their first attempt's snapshot. States now carry a version; the relay discards anything older, and delayed sends build the current state. |
| P-2 | **High** | The **CORS Unblock** and **Custom User-Agent** templates matched `*://localhost/*`, which needs `localhost/` literally — so neither worked for a local API on a port (`localhost:3000`), their main use. Now a regex for `localhost`/`127.0.0.1` with any port, which still refuses `localhost.attacker.com`. Rules already created from the old templates keep the old pattern. |
| P-3 | Medium | The documented **Alt+Shift+N** shortcut was never assigned: Chrome refuses it as a conflict, leaving "new rule" with no shortcut. Now **Alt+Shift+E**, verified assigned. |
| P-4 | Medium | **Capture from a relative URL** built a rule from the raw path — query string included — and a path like `/api/` became the regex `/api/`, mocking every URL containing "api". Logs and captures now record absolute URLs, and captured patterns are always `*<path>*`. |
| P-5 | Medium | A mock header `content-type: text/html` (lowercase) was **joined** with the default, serving `application/json, text/html`. |
| P-6 | Low | `{{randomString:20}}` returned 11 characters; `{{randomString}}` was occasionally shorter than 10. |
| P-7 | Low | `{{randomInt:max}}` never returned `max`, though documented as 0–max. |
| P-8 | Low | Mocked XHRs never fired `loadstart`. |
| P-9 | Low | A mocked XHR's `responseURL` was empty. |
| P-10 | Low | The DevTools log recorded relative URLs, losing the origin. |
| P-11 | Low | A Requestly export was reported as "skipped N invalid". |
| P-12 | Low | The editor showed a Status Code field in patch mode, where it has no effect. |

**Known limitation (not fixed):** a *delayed* XHR fires `loadstart` when the
request leaves after the delay, not immediately. Announcing it early as well
would deliver it twice, and the native one cannot be suppressed — on an XHR,
listeners run in registration order even when ours is capture-phase (verified
in Chrome). `fetch` is unaffected.

---

## Closing the gaps — recommended order

| | Gap | Effort | Recommendation |
|---|---|---|---|
| 1 | **Import Requestly rules** — convert Redirect, Cancel, Delay, Headers, QueryParam, static Response and UserAgent; name the rest as unconvertible | Small–medium | **Done** (16 Oct 2026), including Replace, Request body and code Response. |
| 2 | **Page-domain filter** — "only on these sites" | Medium | **Done** (16 Oct 2026), with resource-type and payload filters. |
| 3 | **Reach scripts, styles, images** for redirect and block | Medium | **Done** (15 Oct 2026): both halves, via declarativeNetRequest. |
| 4 | **Real Test** — try a URL against a rule, live, in the editor | Small | **Done** (16 Oct 2026): Try a URL, with shadowing warnings. |
| 5 | **Status override in patch mode** | Small | **Done** (16 Oct 2026). |
| 6 | **HAR export** of the interception log and captures | Small | **Done** (15 Oct 2026). |
| 7 | Query param *Remove All*, header *Append* | Small | **Done** (16 Oct 2026); append is response-side only. |
| 8 | Modify request body (static, merge patch) | Medium | **Done** (15 Oct 2026). |
| 9 | Rule groups | Medium | **Done** (18 Oct 2026). |
| 10 | JavaScript response transforms | — | **Done, opt-in** (15 Oct 2026): off by default; runs as a user script outside the page, so page CSP does not apply; until "Allow User Scripts" is on (Developer mode before Chrome 138) the request passes through and the log says so. Code can also transform the real response (`codeInput: 'response'`, P6-1). |
| 11 | Insert Script | — | Not recommended: Web Store review risk. |
| 12 | Sync, sharing, recording, API client, hosted mocks | — | Not recommended: contradicts local-only, and each is a product of its own. |

---

## Sources (Requestly)

- [HTTP rule types](https://interceptor-docs.requestly.com/http-rules/rule-types)
- [Rules API schema](https://interceptor-docs.requestly.com/public-apis/create-rule)
- [Modify API Response](https://interceptor-docs.requestly.com/http-rules/rule-types/modify-response-body)
- [Delay Network Requests](https://interceptor-docs.requestly.com/http-rules/rule-types/delay-network-requests)
- [Advanced filters](https://interceptor-docs.requestly.com/http-rules/advanced-usage/advance-filters.md)
- [Modify Request Body](https://docs.requestly.com/general/rule-types/modify-request-body)
- [Import from ModHeader](https://docs.requestly.com/general/imports/modheader), [Resource Override](https://docs.requestly.com/general/imports/resource-override), [Charles](https://requestly.com/blog/how-to-migrate-from-charles-proxy/)
- [Product overview](https://requestly.com)
